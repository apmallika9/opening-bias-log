import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes, loadNfoInstruments } from "./kite-data.js";
import { fetchRssHeadlines } from "./rss.js";
import { commitFeedToGithub, readFeed, writeFeed } from "./feed-store.js";
import { PAGE_URL, esc, fmtNum, istTimeLabel, round2, sendTelegramMessages, signedPct, signedPts } from "./format.js";
import { buildPriceStructure, priceStructureLines } from "./price-structure.js";
import { countAplusTargetDates, lastSnapshotPayloadForDate, upsertEodFactors } from "./db.js";
import { backfillAplusHistory, buildAplusStocks } from "./aplus-stocks.js";

dotenv.config();

const INDEX_NAMES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"]);
const LIQUID_UNIVERSE = 120;
const TOP_N = 5;

const NEWS_FEEDS = [
  {
    tag: "Stocks in News",
    url: "https://news.google.com/rss/search?q=stocks+in+news+today+India+NSE&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Stocks in News",
    url: "https://news.google.com/rss/search?q=stocks+to+watch+tomorrow+India&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Stocks in News",
    url: "https://news.google.com/rss/search?q=shares+in+focus+order+win+results+NSE&hl=en-IN&gl=IN&ceid=IN:en",
  },
];

function stockFuturePairs(instruments, today) {
  const byName = new Map();
  for (const row of instruments) {
    if (row.instrument_type !== "FUT" || INDEX_NAMES.has(row.name) || row.expiry < today) continue;
    if (!byName.has(row.name)) byName.set(row.name, []);
    byName.get(row.name).push(row);
  }
  const pairs = [];
  for (const list of byName.values()) {
    list.sort((a, b) => a.expiry.localeCompare(b.expiry));
    pairs.push({ curr: list[0], next: list[1] || null });
  }
  return pairs;
}

function daysUntilExpiry(todayIso, expiryIso) {
  return Math.round((Date.parse(`${expiryIso}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) / 86400000);
}

const PARTICIPANT_TYPES = ["FII", "Pro", "DII", "Client"];
const NSE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/csv,*/*",
  Referer: "https://www.nseindia.com/",
};

function subtractDaysIso(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function isoToDdmmyyyy(isoDate) {
  const [y, m, d] = isoDate.split("-");
  return `${d}${m}${y}`;
}

export function parseParticipantOiCsv(csvText) {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const headerIdx = lines.findIndex((l) => l.startsWith("Client Type,"));
  if (headerIdx === -1) return null;

  const headers = lines[headerIdx].split(",").map((h) => h.trim());
  const col = (name) => headers.indexOf(name);
  const idx = {
    type: col("Client Type"),
    futLong: col("Future Index Long"),
    futShort: col("Future Index Short"),
    callLong: col("Option Index Call Long"),
    callShort: col("Option Index Call Short"),
    putLong: col("Option Index Put Long"),
    putShort: col("Option Index Put Short"),
  };
  if (Object.values(idx).some((i) => i === -1)) return null;

  const participants = {};
  for (const line of lines.slice(headerIdx + 1)) {
    const cols = line.split(",").map((c) => c.trim());
    const type = cols[idx.type];
    if (!PARTICIPANT_TYPES.includes(type)) continue;
    const num = (i) => Number(cols[i]) || 0;
    participants[type] = {
      indexFuturesNet: num(idx.futLong) - num(idx.futShort),
      indexCallsNet: num(idx.callLong) - num(idx.callShort),
      indexPutsNet: num(idx.putLong) - num(idx.putShort),
    };
  }
  return participants.FII && participants.Pro ? participants : null;
}

// Saves the day's FII index futures (keyed by NSE trade date) and EOD option chain (keyed by today) for the
// next-day predictor, which needs a per-day history that market-feed.json does not keep.
function persistEodFactors(today, participantOi, feed) {
  const saved = {};
  try {
    const fiiNet = participantOi?.participants?.FII?.indexFuturesNet;
    if (participantOi?.tradeDate && Number.isFinite(Number(fiiNet))) {
      saved.fii = upsertEodFactors(participantOi.tradeDate, { fii_net_futures: fiiNet }) ? participantOi.tradeDate : null;
    }
    const snap = lastSnapshotPayloadForDate(today) || {};
    const alertDate = feed?.fnoAlert?.dateIst || null;
    const pick = (key) => {
      const s = snap[key];
      if (s?.pcr > 0 && s?.maxPain > 0) return s;
      const live = alertDate === today ? feed?.fnoAlert?.[key] : null;
      return live?.pcr > 0 && live?.maxPain > 0 ? live : null;
    };
    const n = pick("nifty");
    const b = pick("banknifty");
    const s = pick("sensex");
    saved.optionChain = upsertEodFactors(today, {
      nifty_pcr: n?.pcr, nifty_max_pain: n?.maxPain,
      bnf_pcr: b?.pcr, bnf_max_pain: b?.maxPain,
      sensex_pcr: s?.pcr, sensex_max_pain: s?.maxPain,
    }) ? today : null;
  } catch (err) {
    saved.error = err.message;
    console.warn(`EOD factor persist failed: ${err.message}`);
  }
  return saved;
}

function participantGuardrail(participants, deltas) {
  const fiiFut = participants.FII.indexFuturesNet;
  const fiiFutDelta = deltas?.FII?.indexFuturesNet ?? null;
  const fiiCallsDelta = deltas?.FII?.indexCallsNet ?? null;
  const proCallsDelta = deltas?.Pro?.indexCallsNet ?? null;

  if (fiiFut <= -90000) {
    return `⚠️ FII Futures Hedge Heavy (${signedPts(fiiFut)}) — Beware Morning Gap-Up Traps into Call Walls`;
  }
  if (fiiFutDelta !== null && fiiFutDelta > 0
    && ((fiiCallsDelta !== null && fiiCallsDelta > 0) || (proCallsDelta !== null && proCallsDelta > 0))) {
    return "🟢 FII/Pro Covered Calls & Added Bullish Exposure — Dip-Buying Favored";
  }
  return "⚖️ Mixed Institutional F&O Positioning — Wait for First 15-Min VWAP Confirmation";
}

async function fetchNseParticipantOi(todayIso, priorOi) {
  for (let back = 0; back <= 3; back += 1) {
    const tradeDate = subtractDaysIso(todayIso, back);
    const ddmmyyyy = isoToDdmmyyyy(tradeDate);
    const url = `https://nsearchives.nseindia.com/content/nsccl/fao_participant_oi_${ddmmyyyy}.csv`;
    try {
      const res = await fetch(url, { headers: NSE_HEADERS });
      if (!res.ok) continue;
      const csv = await res.text();
      const participants = parseParticipantOiCsv(csv);
      if (!participants) continue;

      let deltas = null;
      if (priorOi?.tradeDate && priorOi.tradeDate < tradeDate && priorOi.participants) {
        deltas = {};
        for (const type of PARTICIPANT_TYPES) {
          const cur = participants[type];
          const prev = priorOi.participants[type];
          if (cur && prev) {
            deltas[type] = {
              indexFuturesNet: cur.indexFuturesNet - prev.indexFuturesNet,
              indexCallsNet: cur.indexCallsNet - prev.indexCallsNet,
              indexPutsNet: cur.indexPutsNet - prev.indexPutsNet,
            };
          }
        }
      } else if (priorOi?.tradeDate === tradeDate && priorOi.deltas) {
        deltas = priorOi.deltas;
      }

      return {
        tradeDate,
        sourceUrl: url,
        participants,
        deltas,
        guardrail: participantGuardrail(participants, deltas),
      };
    } catch {
      // Try previous calendar day; if all fail we return null below.
    }
  }
  return null;
}

function oiChangePctFrom(q, oi, priorOi) {
  if (Number.isFinite(priorOi) && priorOi > 0) {
    return { oiChange: oi - priorOi, oiChangePct: round2(((oi - priorOi) / priorOi) * 100), oiMethod: "previous-night" };
  }
  // Kite quotes don't carry previous-day OI; position within today's OI range is the fallback read.
  const low = Number(q?.oi_day_low) || 0;
  const high = Number(q?.oi_day_high) || 0;
  const mid = high > low ? (low + high) / 2 : 0;
  const oiChangePct = mid > 0 ? round2(((oi - mid) / mid) * 100) : 0;
  return { oiChange: null, oiChangePct, oiMethod: "estimate" };
}

function classifyBuildup(pctChange, oiChangePct, isRollover = false) {
  let label;
  if (Math.abs(pctChange) <= 0.35 && oiChangePct >= 8) label = "OI Accumulation → Stay Flat 🟡";
  else if (pctChange > 0.35 && oiChangePct >= 0) label = "Long Buildup → Watch CE 🟢";
  else if (pctChange > 0.35 && oiChangePct < 0) label = "Short Covering → Watch CE 🟢";
  else if (pctChange < -0.35 && oiChangePct >= 0) label = "Short Buildup → Watch PE 🔴";
  else if (pctChange < -0.35 && oiChangePct < 0) label = "Long Unwinding → Watch PE 🔴";
  else label = pctChange >= 0 ? "Mild Bullish → Watch CE 🟢" : "Mild Bearish → Watch PE 🔴";
  return isRollover ? `${label} (Rollover)` : label;
}

export async function runNightlyPrep(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const today = istDateString();
  const pairs = stockFuturePairs(instruments, today);
  const quoteKeys = [];
  for (const { curr, next } of pairs) {
    quoteKeys.push(`NFO:${curr.tradingsymbol}`);
    if (next && daysUntilExpiry(today, curr.expiry) <= 7) {
      quoteKeys.push(`NFO:${next.tradingsymbol}`);
    }
  }
  const quotes = await fetchQuotes(session, quoteKeys);

  const existing = readFeed();
  const baseline = existing.nightlyPrep?.oiDate && existing.nightlyPrep.oiDate < today
    ? existing.nightlyPrep.oiMap || {}
    : null;

  const rows = [];
  const oiMap = {};
  for (const { curr: row, next } of pairs) {
    const q = quotes[`NFO:${row.tradingsymbol}`];
    const last = Number(q?.last_price);
    const close = Number(q?.ohlc?.close);
    const volume = Number(q?.volume) || 0;
    const oi = Number(q?.oi) || 0;
    if (!(last > 0) || !(close > 0)) continue;
    oiMap[row.tradingsymbol] = oi;

    const pctChange = round2(((last - close) / close) * 100);
    const { oiChange, oiChangePct, oiMethod } = oiChangePctFrom(q, oi, baseline?.[row.tradingsymbol]);

    let isRollover = false;
    if (next && daysUntilExpiry(today, row.expiry) <= 7) {
      const nq = quotes[`NFO:${next.tradingsymbol}`];
      const nextOi = Number(nq?.oi) || 0;
      if (nextOi > 0) {
        oiMap[next.tradingsymbol] = nextOi;
        const nextStats = oiChangePctFrom(nq, nextOi, baseline?.[next.tradingsymbol]);
        isRollover = nextStats.oiChangePct >= 15 && oiChangePct < 0;
      }
    }

    rows.push({
      symbol: row.name,
      tradingsymbol: row.tradingsymbol,
      last: round2(last),
      changePct: pctChange,
      // Kite zeroes volume outside the trading day, so OI value stands in as the liquidity measure.
      liquidity: Math.round((volume || oi) * last),
      oi,
      oiChange,
      oiChangePct,
      oiMethod,
      buildup: classifyBuildup(pctChange, oiChangePct, isRollover),
    });
  }

  const liquid = rows.sort((a, b) => b.liquidity - a.liquidity).slice(0, LIQUID_UNIVERSE);
  const gainers = liquid.filter((r) => r.changePct > 0).sort((a, b) => b.changePct - a.changePct).slice(0, TOP_N);
  const losers = liquid.filter((r) => r.changePct < 0).sort((a, b) => a.changePct - b.changePct).slice(0, TOP_N);
  const [stocksInNews, participantOi] = await Promise.all([
    fetchRssHeadlines(NEWS_FEEDS, {
      cutoffMs: Date.now() - 18 * 60 * 60 * 1000,
      limit: 6,
    }),
    fetchNseParticipantOi(today, existing.nightlyPrep?.participantOi || null),
  ]);

  const nightlyPrep = {
    generatedAt: new Date().toISOString(),
    istTime: istTimeLabel(),
    oiBasis: baseline ? "previous-night" : "estimate",
    universe: liquid.length,
    liquidSymbols: liquid.map((r) => r.symbol),
    buildups: Object.fromEntries(liquid.map((r) => [r.symbol, r.buildup])),
    gainers,
    losers,
    participantOi,
    stocksInNews,
    oiDate: today,
    oiMap,
  };

  const eodFactors = persistEodFactors(today, participantOi, existing);

  let aplusStocks = existing.aplusStocks || null;
  try {
    if (countAplusTargetDates() < 3) await backfillAplusHistory(10);
    aplusStocks = await buildAplusStocks({ today, participantOi });
  } catch (err) {
    console.warn(`A+ stocks scan skipped: ${err.message}`);
  }

  let priceStructure = existing.priceStructure || null;
  try {
    priceStructure = await buildPriceStructure(session);
  } catch (err) {
    console.warn(`Price structure skipped: ${err.message}`);
  }

  const feedJson = writeFeed({ ...existing, nightlyPrep, ...(aplusStocks ? { aplusStocks } : {}), ...(priceStructure ? { priceStructure } : {}) });
  const result = {
    dryRun,
    gainers: gainers.length,
    losers: losers.length,
    participantOi: Boolean(participantOi),
    aplusStocks: aplusStocks ? { bullish: aplusStocks.bullishTop10?.length || 0, bearish: aplusStocks.bearishTop10?.length || 0 } : null,
    eodFactors,
    news: stocksInNews.length,
    priceStructure: priceStructure
      ? Object.fromEntries(Object.entries(priceStructure.indices).map(([k, v]) => [k, v?.structureTag ?? null]))
      : null,
    telegram: null,
    github: null,
  };

  if (!dryRun) {
    try {
      result.telegram = await sendTelegramMessages([buildNightlyHtml(nightlyPrep, priceStructure)]);
    } catch (err) {
      result.telegram = { error: err.message };
      console.warn(`Telegram nightly wrap failed: ${err.message}`);
    }
    try {
      result.github = await commitFeedToGithub(feedJson, "chore: nightly F&O prep");
    } catch (err) {
      result.github = { error: err.message };
      console.warn(`GitHub sync failed: ${err.message}`);
    }
  }

  return { nightlyPrep, priceStructure, result };
}

function moverLine(row, idx) {
  return `${idx + 1}. <b>${esc(row.symbol)}</b> ${signedPct(row.changePct)} · ₹${fmtNum(row.last, 1)} · ${esc(row.buildup)}`;
}

export function buildNightlyHtml(prep, priceStructure = null) {
  const structure = priceStructureLines(priceStructure, { esc, fmt: (n) => fmtNum(n, 1) });
  const lines = [
    "<b>🌙 NIGHTLY F&amp;O PREP</b>",
    esc(prep.istTime),
    "",
    ...(structure.length ? ["<b>🧭 PRICE STRUCTURE (PDH / PDL)</b>", ...structure, ""] : []),
    "<b>🚀 Top 5 F&amp;O Gainers</b>",
    ...(prep.gainers.length ? prep.gainers.map(moverLine) : ["—"]),
    "",
    "<b>🔻 Top 5 F&amp;O Losers</b>",
    ...(prep.losers.length ? prep.losers.map(moverLine) : ["—"]),
  ];
  if (prep.participantOi?.participants?.FII && prep.participantOi?.participants?.Pro) {
    const p = prep.participantOi.participants;
    const d = prep.participantOi.deltas || {};
    const fmtDelta = (val) => (val === null || val === undefined ? "n/a" : signedPts(val));
    lines.push(
      "",
      `<b>🏛 EOD INSTITUTIONAL F&amp;O (NSE)</b> · ${esc(prep.participantOi.tradeDate)}`,
      `FII Index Fut Net: <b>${signedPts(p.FII.indexFuturesNet)}</b> (1d Δ ${fmtDelta(d.FII?.indexFuturesNet)})`,
      `FII Index Calls / Puts Net: <b>${signedPts(p.FII.indexCallsNet)}</b> (${fmtDelta(d.FII?.indexCallsNet)}) / <b>${signedPts(p.FII.indexPutsNet)}</b> (${fmtDelta(d.FII?.indexPutsNet)})`,
      `Pro Index Calls Net: <b>${signedPts(p.Pro.indexCallsNet)}</b> (1d Δ ${fmtDelta(d.Pro?.indexCallsNet)})`,
      `Next-Morning Guardrail: ${esc(prep.participantOi.guardrail)}`,
    );
  }
  if (prep.stocksInNews.length) {
    lines.push("", "<b>📰 Stocks in News</b>");
    for (const item of prep.stocksInNews) {
      const text = item.text.length > 100 ? `${item.text.slice(0, 97)}…` : item.text;
      lines.push(`• ${esc(text)}`);
    }
  }
  lines.push(
    "",
    prep.oiBasis === "previous-night"
      ? `<i>OI tags vs last night's snapshot · top ${prep.universe} liquid stock futures</i>`
      : `<i>OI tags estimated from intraday OI range (baseline builds tonight) · top ${prep.universe} liquid stock futures</i>`,
    `🔗 <a href="${esc(PAGE_URL)}">Open Bias Log</a>`,
  );
  return lines.join("\n");
}

async function triggerRemote(baseUrl) {
  const secret = process.env.TRIGGER_SECRET;
  if (!secret) throw new Error("TRIGGER_SECRET must be set to call the web service");
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/nightly-prep`, {
    method: "POST",
    headers: { "x-trigger-secret": secret },
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exitCode = 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dryRun = process.argv.includes("--dry-run");
  const local = process.argv.includes("--local");
  const remoteUrl = process.env.FEED_SERVER_URL;

  const run = remoteUrl && !local && !dryRun
    ? triggerRemote(remoteUrl)
    : runNightlyPrep({ dryRun }).then(({ nightlyPrep, priceStructure, result }) => {
      if (dryRun) {
        console.log("--- Telegram nightly preview (not sent) ---");
        console.log(buildNightlyHtml(nightlyPrep, priceStructure));
        console.log("-------------------------------------------");
      }
      console.log(JSON.stringify(result, null, 2));
    });

  run.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
