import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";
import { commitFeedToGithub, readFeed, writeFeed } from "./feed-store.js";
import { PAGE_URL, esc, fmtNum, istTimeLabel, round2, sendTelegramMessages, signedPct } from "./format.js";
import { quoteDate } from "./preopen-movers.js";

dotenv.config();

const CLOSE_MINS = 15 * 60 + 30;
// A move smaller than this after 9:11 counts as flat rather than held or faded.
const MOVE_THRESHOLD_PCT = 0.5;
const MIN_FRESH_SHARE = 0.5;

function istMinutesNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "0";
  return (Number(get("hour")) % 24) * 60 + Number(get("minute"));
}

// What the 9:11 tag predicted: strong tags expect the gap to hold, fade-risk expects it to reverse.
// Moderate has no call, so it is reported but never scored.
function expectationFor(tag) {
  if (!tag) return null;
  if (tag.includes("Thin")) return "FADED";
  if (tag.includes("High Conviction") || tag.includes("Heavy Supply")) return "HELD";
  return null;
}

function reviewRow(pick, quote) {
  const preOpen = Number(pick.price);
  const close = Number(quote?.last_price);
  const prevClose = Number(quote?.ohlc?.close);
  const dayHigh = Number(quote?.ohlc?.high);
  const dayLow = Number(quote?.ohlc?.low);
  const base = {
    symbol: pick.symbol,
    side: pick.side,
    expectedGapPct: pick.gapPct,
    strengthTag: pick.strengthTag || null,
    preOpenPrice: round2(preOpen),
  };
  if (!(close > 0) || !(prevClose > 0) || !(preOpen > 0)) {
    return { ...base, verdict: "SKIPPED", reason: "no close quote" };
  }

  const dayPct = round2(((close - prevClose) / prevClose) * 100);
  const sincePreOpenPct = round2(((close - preOpen) / preOpen) * 100);
  const gapDir = Math.sign(pick.gapPct);
  const moveDir = Math.abs(sincePreOpenPct) >= MOVE_THRESHOLD_PCT ? Math.sign(sincePreOpenPct) : 0;
  const outcome = moveDir === 0 ? "FLAT" : moveDir === gapDir ? "HELD" : "FADED";
  const expected = expectationFor(pick.strengthTag);
  let verdict;
  if (!expected) verdict = "NO_CALL";
  else if (outcome === "FLAT") verdict = "FLAT";
  else verdict = outcome === expected ? "CONFIRMED" : "MISSED";

  return {
    ...base,
    closePrice: round2(close),
    prevClose: round2(prevClose),
    dayOpen: round2(Number(quote?.ohlc?.open)),
    dayHigh: round2(dayHigh),
    dayLow: round2(dayLow),
    dayPct,
    sincePreOpenPct,
    closeInRangePct: dayHigh > dayLow ? round2(((close - dayLow) / (dayHigh - dayLow)) * 100) : null,
    outcome,
    expected,
    verdict,
  };
}

function average(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  return nums.length ? round2(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
}

function summarize(rows) {
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const confirmed = count("CONFIRMED");
  const missed = count("MISSED");
  const scored = confirmed + missed;
  const side = (s) => {
    const list = rows.filter((r) => r.side === s && r.verdict !== "SKIPPED");
    return { avgDayPct: average(list.map((r) => r.dayPct)), avgSincePreOpenPct: average(list.map((r) => r.sincePreOpenPct)) };
  };
  return {
    confirmed,
    missed,
    flat: count("FLAT"),
    noCall: count("NO_CALL"),
    skipped: count("SKIPPED"),
    hitRatePct: scored ? round2((confirmed / scored) * 100) : null,
    gainers: side("gainer"),
    losers: side("loser"),
  };
}

const VERDICT_LABEL = {
  CONFIRMED: "✅ as expected",
  MISSED: "❌ missed",
  FLAT: "➖ flat",
  NO_CALL: "· no call",
  SKIPPED: "· skipped",
};

function reviewLine(row, idx) {
  if (row.verdict === "SKIPPED") return `${idx + 1}. <b>${esc(row.symbol)}</b> · ${esc(row.reason)}`;
  const tag = row.strengthTag ? ` (${esc(row.strengthTag)})` : "";
  return `${idx + 1}. <b>${esc(row.symbol)}</b> 9:11 ${signedPct(row.expectedGapPct)}${tag} → day ${signedPct(row.dayPct)} · vs 9:11 ${signedPct(row.sincePreOpenPct)} · ${VERDICT_LABEL[row.verdict]}`;
}

export function buildPreOpenReviewHtml(review) {
  const s = review.summary;
  const hit = s.hitRatePct === null ? "n/a" : `${fmtNum(s.hitRatePct, 0)}% (${s.confirmed}/${s.confirmed + s.missed})`;
  return [
    "<b>🔍 PRE-OPEN vs CLOSE REVIEW</b>",
    esc(review.istTime),
    "",
    "<b>📈 Gainers</b>",
    ...(review.gainers.length ? review.gainers.map(reviewLine) : ["—"]),
    "",
    "<b>📉 Losers</b>",
    ...(review.losers.length ? review.losers.map(reviewLine) : ["—"]),
    "",
    `<b>Hit rate</b> ${hit} · Avg day move: gainers ${signedPct(s.gainers.avgDayPct)}, losers ${signedPct(s.losers.avgDayPct)}`,
    `🔗 <a href="${esc(PAGE_URL)}">Open Bias Log</a>`,
  ].join("\n");
}

export async function runPreOpenReview(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const existing = readFeed();
  const pre = existing.fnoAlert?.preOpenMovers;
  const today = istDateString();
  const result = { dryRun, skipped: null, rows: 0, telegram: null, github: null };

  if (!pre?.date) {
    result.skipped = "no 9:11 pre-open snapshot stored";
    return { review: null, result };
  }
  if (pre.date !== today && !force) {
    result.skipped = `pre-open snapshot is for ${pre.date}, not today`;
    return { review: null, result };
  }
  if (istMinutesNow() < CLOSE_MINS && !force) {
    result.skipped = "market has not closed yet (runs after 15:30 IST)";
    return { review: null, result };
  }

  const picks = [
    ...(pre.gainers ?? []).map((r) => ({ ...r, side: "gainer" })),
    ...(pre.losers ?? []).map((r) => ({ ...r, side: "loser" })),
  ];
  if (!picks.length) {
    result.skipped = "pre-open snapshot has no movers";
    return { review: null, result };
  }

  const session = await getKiteSession();
  const quotes = await fetchQuotes(session, picks.map((p) => `NSE:${p.symbol}`));
  const freshShare = picks.filter((p) => quoteDate(quotes[`NSE:${p.symbol}`]) === today).length / picks.length;
  if (freshShare < MIN_FRESH_SHARE && !force) {
    result.skipped = "close quotes are not from today's session yet";
    return { review: null, result };
  }

  const rows = picks.map((p) => reviewRow(p, quotes[`NSE:${p.symbol}`]));
  const now = new Date();
  const review = {
    date: today,
    istTime: istTimeLabel(now),
    capturedAt: now.toISOString(),
    preOpenCapturedAt: pre.capturedAt,
    fresh: freshShare >= MIN_FRESH_SHARE,
    gainers: rows.filter((r) => r.side === "gainer"),
    losers: rows.filter((r) => r.side === "loser"),
    summary: summarize(rows),
  };
  result.rows = rows.length;

  if (dryRun) return { review, result };

  const feedJson = writeFeed({
    ...existing,
    fnoAlert: { ...(existing.fnoAlert || {}), preOpenReview: review },
  });

  try {
    result.telegram = await sendTelegramMessages([buildPreOpenReviewHtml(review)]);
  } catch (err) {
    result.telegram = { error: err.message };
    console.warn(`Telegram review alert failed: ${err.message}`);
  }

  if (process.env.GITHUB_ACTIONS !== "true") {
    try {
      result.github = await commitFeedToGithub(feedJson, "chore: pre-open vs close review");
    } catch (err) {
      result.github = { error: err.message };
      console.warn(`GitHub sync failed: ${err.message}`);
    }
  }

  return { review, result };
}

async function triggerRemote(baseUrl, force) {
  const secret = process.env.TRIGGER_SECRET;
  if (!secret) throw new Error("TRIGGER_SECRET must be set to call the web service");
  const url = `${baseUrl.replace(/\/+$/, "")}/preopen-review${force ? "?force=1" : ""}`;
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
    : runPreOpenReview({ dryRun, force }).then(({ review, result }) => {
      if (dryRun && review) {
        console.log("--- Telegram review preview (not sent) ---");
        console.log(buildPreOpenReviewHtml(review));
        console.log("------------------------------------------");
      }
      console.log(JSON.stringify(result, null, 2));
    });

  run.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
