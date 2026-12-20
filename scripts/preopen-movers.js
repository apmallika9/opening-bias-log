import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes, loadNfoInstruments } from "./kite-data.js";
import { commitFeedToGithub, readFeed, writeFeed } from "./feed-store.js";
import { PAGE_URL, esc, fmtNum, istTimeLabel, round2, sendTelegramMessages, signedPct } from "./format.js";

dotenv.config();

const INDEX_NAMES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"]);
const TOP_N = 5;
const KNOWN_BUILDUPS = ["Long Buildup", "Short Covering", "Short Buildup", "Long Unwinding"];
// Share of quotes that must carry today's trade date before we treat the pre-open as published.
const MIN_FRESH_SHARE = 0.5;

function istDateOf(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function quoteDate(quote) {
  const raw = quote?.last_trade_time || quote?.timestamp;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : istDateOf(d);
}

// Same liquid universe the nightly prep ranked (when available), else every stock future.
function stockNames(instruments, today, liquidSymbols) {
  const names = new Set();
  for (const row of instruments) {
    if (row.instrument_type === "FUT" && row.expiry >= today && !INDEX_NAMES.has(row.name)) {
      names.add(row.name);
    }
  }
  if (!liquidSymbols?.length) return [...names];
  const liquid = new Set(liquidSymbols);
  return [...names].filter((n) => liquid.has(n));
}

export async function runPreOpenMovers(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const existing = readFeed();
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const today = istDateString();
  const names = stockNames(instruments, today, existing.nightlyPrep?.liquidSymbols);
  const quotes = await fetchQuotes(session, names.map((n) => `NSE:${n}`));

  const rows = [];
  let fresh = 0;
  for (const name of names) {
    const q = quotes[`NSE:${name}`];
    const last = Number(q?.last_price);
    const close = Number(q?.ohlc?.close);
    if (!(last > 0) || !(close > 0)) continue;
    if (quoteDate(q) === today) fresh += 1;
    const tag = existing.nightlyPrep?.buildups?.[name];
    rows.push({
      symbol: name,
      price: round2(last),
      gapPct: round2(((last - close) / close) * 100),
      buildup: KNOWN_BUILDUPS.includes(tag) ? tag : null,
    });
  }

  const freshShare = rows.length ? round2(fresh / rows.length) : 0;
  const isFresh = rows.length > 0 && freshShare >= MIN_FRESH_SHARE;
  const result = {
    dryRun,
    universe: rows.length,
    freshShare,
    gainers: 0,
    losers: 0,
    skipped: null,
    telegram: null,
    github: null,
  };

  // Outside the pre-open, Kite still returns Friday's close, which would show 0% gaps everywhere.
  if (!isFresh && !force) {
    result.skipped = "quotes are not from today's session yet (pre-open not published, or market closed / holiday)";
    return { movers: null, result };
  }

  const gainers = rows
    .filter((r) => r.gapPct > 0)
    .sort((a, b) => b.gapPct - a.gapPct)
    .slice(0, TOP_N);
  const losers = rows
    .filter((r) => r.gapPct < 0)
    .sort((a, b) => a.gapPct - b.gapPct)
    .slice(0, TOP_N);

  const now = new Date();
  const movers = {
    date: today,
    istTime: istTimeLabel(now),
    capturedAt: now.toISOString(),
    universe: rows.length,
    fresh: isFresh,
    gainers,
    losers,
  };
  result.gainers = gainers.length;
  result.losers = losers.length;

  if (dryRun) return { movers, result };

  const feedJson = writeFeed({
    ...existing,
    fnoAlert: { ...(existing.fnoAlert || {}), preOpenMovers: movers },
  });

  try {
    result.telegram = await sendTelegramMessages([buildPreOpenHtml(movers)]);
  } catch (err) {
    result.telegram = { error: err.message };
    console.warn(`Telegram pre-open alert failed: ${err.message}`);
  }

  if (process.env.GITHUB_ACTIONS !== "true") {
    try {
      result.github = await commitFeedToGithub(feedJson, "chore: pre-open F&O movers");
    } catch (err) {
      result.github = { error: err.message };
      console.warn(`GitHub sync failed: ${err.message}`);
    }
  }

  return { movers, result };
}

function moverLine(row, idx) {
  const tag = row.buildup ? ` · ${esc(row.buildup)}` : "";
  return `${idx + 1}. <b>${esc(row.symbol)}</b> ${signedPct(row.gapPct)} · ₹${fmtNum(row.price, 1)}${tag}`;
}

export function buildPreOpenHtml(m) {
  return [
    "<b>🌅 PRE-OPEN F&amp;O MOVERS</b>",
    esc(m.istTime),
    "",
    "<b>📈 Top 5 Gainers (pre-open gap)</b>",
    ...(m.gainers.length ? m.gainers.map(moverLine) : ["—"]),
    "",
    "<b>📉 Top 5 Losers (pre-open gap)</b>",
    ...(m.losers.length ? m.losers.map(moverLine) : ["—"]),
    "",
    `🔗 <a href="${esc(PAGE_URL)}">Open Bias Log</a>`,
  ].join("\n");
}

async function triggerRemote(baseUrl, force) {
  const secret = process.env.TRIGGER_SECRET;
  if (!secret) throw new Error("TRIGGER_SECRET must be set to call the web service");
  const url = `${baseUrl.replace(/\/+$/, "")}/preopen-movers${force ? "?force=1" : ""}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "x-trigger-secret": secret },
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exitCode = 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dryRun = process.argv.includes("--dry-run");
  const force = process.argv.includes("--force");
  const local = process.argv.includes("--local");
  const remoteUrl = process.env.FEED_SERVER_URL;

  const run = remoteUrl && !local && !dryRun
    ? triggerRemote(remoteUrl, force)
    : runPreOpenMovers({ dryRun, force }).then(({ movers, result }) => {
      if (dryRun && movers) {
        console.log("--- Telegram pre-open preview (not sent) ---");
        console.log(buildPreOpenHtml(movers));
        console.log("--------------------------------------------");
      }
      console.log(JSON.stringify(result, null, 2));
    });

  run.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
