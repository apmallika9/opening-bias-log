import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getKiteSession, istDateString } from "./kite-auth.js";
import {
  contractsForExpiry,
  fetchQuotes,
  loadBfoInstruments,
  loadNfoInstruments,
  nearestExpiry,
  nearestFuture,
} from "./kite-data.js";
import { fetchRssHeadlines } from "./rss.js";
import { quoteDate } from "./preopen-movers.js";
import { ROOT, commitFeedToGithub, getRepoFile, putRepoFile, readFeed, writeFeed } from "./feed-store.js";
import {
  closeOpenSignalsAtEod,
  formatClosedSignalLine,
  onSignalClosed,
  onSignalTriggered,
  updateOpenSignalTick,
} from "./signal-tracker.js";
import { insertSnapshot, readSnapshots } from "./db.js";
import {
  PAGE_URL,
  compactOi,
  esc,
  fmtExpiry,
  fmtNum,
  fmtStrike,
  istTimeLabel,
  round2,
  sendTelegramMessages,
  signed,
  signedPct,
  signedPts,
} from "./format.js";

export { istTimeLabel };

dotenv.config();

const EVENTS_SEED_PATH = path.join(ROOT, "events-seed.json");
const NEAR_WALL_RATIO = 0.5;
const STRADDLE_CRUSH_PCT = -6;
const VOLUME_HISTORY_LEN = 8;
const IV_SKEW_STEPS = 2;

const RSS_FEEDS = [
  {
    tag: "India / GIFT",
    url: "https://news.google.com/rss/search?q=Nifty+Sensex+GIFT+Nifty+market+today&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Macro / Rates",
    url: "https://news.google.com/rss/search?q=RBI+Rupee+inflation+FII+DII+India+markets&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Global / Crude",
    url: "https://news.google.com/rss/search?q=US+markets+crude+oil+Fed+overnight&hl=en-IN&gl=IN&ceid=IN:en",
  },
];

const VIX_QUOTE = "NSE:INDIA VIX";

// strikeWindow: chain scan around spot; nearWindow: near-wall band; unwindSteps: strikes each side of ATM
// checked for OI unwinding. SENSEX sets entryBuffer/targetPts so entry, target and SL are fixed offsets
// from the near wall; the NSE indices keep wall-based targets.
const INDEX_CONFIG = {
  NIFTY: {
    title: "NIFTY", spotKey: "NSE:NIFTY 50", exchange: "NFO", strikeStep: 50,
    strikeWindow: 1000, nearWindow: 250, unwindSteps: 3, slOffset: 80,
  },
  BANKNIFTY: {
    title: "BANK NIFTY", spotKey: "NSE:NIFTY BANK", exchange: "NFO", strikeStep: 100,
    strikeWindow: 1000, nearWindow: 250, unwindSteps: 3, slOffset: 200,
  },
  SENSEX: {
    title: "SENSEX", spotKey: "BSE:SENSEX", exchange: "BFO", strikeStep: 100,
    strikeWindow: 2500, nearWindow: 700, unwindSteps: 7, slOffset: 250, entryBuffer: 30, targetPts: [150, 250],
  },
};

const HEAVYWEIGHTS = [
  { key: "NSE:HDFCBANK", short: "HDFC" },
  { key: "NSE:ICICIBANK", short: "ICICI" },
  { key: "NSE:RELIANCE", short: "RIL" },
  { key: "NSE:INFY", short: "INFY" },
  { key: "NSE:TCS", short: "TCS" },
  { key: "NSE:BHARTIARTL", short: "AIRTEL" },
];

async function fetchNews() {
  return fetchRssHeadlines(RSS_FEEDS, { cutoffMs: Date.now() - 18 * 60 * 60 * 1000, limit: 8 });
}

function loadEvents() {
  const todayStr = new Date().toISOString().slice(0, 10);
  if (!fs.existsSync(EVENTS_SEED_PATH)) return [];
  const seeded = JSON.parse(fs.readFileSync(EVENTS_SEED_PATH, "utf8"));
  if (!Array.isArray(seeded)) return [];
  return seeded
    .filter((ev) => !ev.date || ev.date >= todayStr)
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}

function istMinutes(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false,
  }).format(date));
  const minute = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    minute: "2-digit",
  }).format(date));
  return (hour % 24) * 60 + minute;
}

// The 5-minute cron (1,6,…,56 3-10 UTC) fires 08:31–16:26 IST; runs outside 09:00–15:50 exit early.
const WINDOW_START_MINS = 9 * 60;
const INTRADAY_START_MINS = 9 * 60 + 15;
const POST_MARKET_START_MINS = 15 * 60 + 36;
const WINDOW_END_MINS = 15 * 60 + 50;
export const ALERT_WINDOW_LABEL = "09:00–15:50 IST";

export function isWithinAlertWindow(now = new Date()) {
  const mins = istMinutes(now);
  return mins >= WINDOW_START_MINS && mins <= WINDOW_END_MINS;
}

function resolvePhase(now = new Date()) {
  const forced = String(process.env.ALERT_PHASE || "").toUpperCase();
  if (forced === "INTRADAY_15M") return "INTRADAY_5M";
  if (["PRE_MARKET", "INTRADAY_5M", "POST_MARKET"].includes(forced)) {
    return forced;
  }
  const mins = istMinutes(now);
  if (mins < INTRADAY_START_MINS) return "PRE_MARKET";
  if (mins >= POST_MARKET_START_MINS) return "POST_MARKET";
  return "INTRADAY_5M";
}

function phaseLabel(phase) {
  if (phase === "PRE_MARKET") return "Pre-Market Check";
  if (phase === "POST_MARKET") return "Post-Market EOD Wrap";
  return "5-Min F&O Pulse";
}

/* ---------- Option chain core ---------- */

function nearestStrike(strikes, spot) {
  return strikes.reduce((best, strike) => (
    Math.abs(strike - spot) < Math.abs(best - spot) ? strike : best
  ), strikes[0]);
}

function computeMaxPain(strikes, chain) {
  let bestStrike = strikes[0];
  let bestPain = Number.POSITIVE_INFINITY;
  for (const settle of strikes) {
    let pain = 0;
    for (const strike of strikes) {
      const row = chain.get(strike);
      pain += Math.max(0, settle - strike) * (row?.ceOi || 0);
      pain += Math.max(0, strike - settle) * (row?.peOi || 0);
    }
    if (pain < bestPain) {
      bestPain = pain;
      bestStrike = settle;
    }
  }
  return bestStrike;
}

function oiChangeFor(priorMap, strike, side, oi) {
  if (!priorMap) return null;
  return oi - (priorMap[String(strike)]?.[side === "CE" ? "ce" : "pe"] || 0);
}

function wallFrom(strikes, chain, side, priorMap) {
  let best = null;
  for (const strike of strikes) {
    const row = chain.get(strike);
    const oi = side === "CE" ? row.ceOi : row.peOi;
    if (!best || oi > best.oi) {
      best = { strike, oi, oiChange: oiChangeFor(priorMap, strike, side, oi) };
    }
  }
  return best;
}

// Highest-OI wall strictly within the index's near window of spot; falls back to outer wall if none exist.
function nearWallFrom(strikes, chain, spot, side, priorMap, outerWall, windowPts) {
  const candidates = side === "CE"
    ? strikes.filter((s) => s >= spot && s <= spot + windowPts)
    : strikes.filter((s) => s >= spot - windowPts && s <= spot);
  let best = null;
  for (const strike of candidates) {
    const row = chain.get(strike);
    const oi = side === "CE" ? row.ceOi : row.peOi;
    if (oi > 0 && (!best || oi > best.oi)) {
      best = { strike, oi, oiChange: oiChangeFor(priorMap, strike, side, oi) };
    }
  }
  return best || outerWall;
}

function detectUnwinding(strikes, chain, spot, priorMap, steps) {
  if (!priorMap) {
    return {
      strike: null,
      type: null,
      oi: null,
      oiChange: null,
      signal: "BASELINE",
      note: "First snapshot today — OI change tracking starts next run",
    };
  }
  const atm = nearestStrike(strikes, spot);
  const atmIdx = strikes.indexOf(atm);

  // 1. ATM Straddle Writing (Pinning): both CE and PE add >= 15% OI within ±1 strike of spot.
  const atmBand = strikes.slice(Math.max(0, atmIdx - 1), atmIdx + 2);
  const straddlePin = atmBand
    .map((strike) => {
      const row = chain.get(strike);
      const prior = priorMap?.[String(strike)] || { ce: 0, pe: 0 };
      const ceDelta = row.ceOi - (prior.ce || 0);
      const peDelta = row.peOi - (prior.pe || 0);
      const cePct = prior.ce > 0 ? ceDelta / prior.ce : 0;
      const pePct = prior.pe > 0 ? peDelta / prior.pe : 0;
      return { strike, ceDelta, peDelta, cePct, pePct, totalDelta: ceDelta + peDelta };
    })
    .filter((s) => s.cePct >= 0.15 && s.pePct >= 0.15)
    .sort((a, b) => b.totalDelta - a.totalDelta)[0];
  if (straddlePin) {
    return {
      strike: straddlePin.strike,
      type: "STRADDLE",
      oi: null,
      oiChange: straddlePin.totalDelta,
      signal: "STRADDLE_WRITING",
      note: "ATM Straddle Writing (Range Pinning) → Stay Flat 🟡",
    };
  }

  const nearby = strikes.slice(Math.max(0, atmIdx - steps), atmIdx + steps + 1);
  const candidates = [];
  for (const strike of nearby) {
    const row = chain.get(strike);
    const prior = priorMap?.[String(strike)] || { ce: 0, pe: 0 };
    candidates.push({ strike, type: "CE", oi: row.ceOi, oiChange: row.ceOi - (prior.ce || 0) });
    candidates.push({ strike, type: "PE", oi: row.peOi, oiChange: row.peOi - (prior.pe || 0) });
  }
  const unwinding = candidates
    .filter((c) => c.oiChange < 0)
    .sort((a, b) => a.oiChange - b.oiChange)[0];
  if (unwinding) {
    const fmtDelta = compactOi(unwinding.oiChange, { signed: true });
    if (unwinding.type === "CE") {
      const rollUp = candidates.some((c) => c.type === "CE" && c.strike > unwinding.strike && c.oiChange > 0);
      const note = `${fmtStrike(unwinding.strike)} CE ${fmtDelta} — Call Short Covering${rollUp ? " · Roll-Up" : ""} → Watch CE 🟢`;
      return { ...unwinding, signal: "UNWINDING", note };
    }
    const rollDown = candidates.some((c) => c.type === "PE" && c.strike < unwinding.strike && c.oiChange > 0);
    const note = `${fmtStrike(unwinding.strike)} PE ${fmtDelta} — Put Unwinding (Support Break)${rollDown ? " · Roll-Down" : ""} → Watch PE 🔴`;
    return { ...unwinding, signal: "UNWINDING", note };
  }
  const directionalWrites = candidates.filter((c) => (
    c.oiChange > 0 && ((c.type === "PE" && c.strike <= spot) || (c.type === "CE" && c.strike >= spot))
  ));
  const writing = (directionalWrites.length ? directionalWrites : candidates)
    .sort((a, b) => b.oiChange - a.oiChange)[0];
  if (!writing) return null;
  if (writing.oiChange > 0) {
    const fmtDelta = compactOi(writing.oiChange, { signed: true });
    const note = writing.type === "PE"
      ? `${fmtStrike(writing.strike)} PE ${fmtDelta} — Fresh Put Writing (Support) → Watch CE 🟢`
      : `${fmtStrike(writing.strike)} CE ${fmtDelta} — Fresh Call Writing (Resistance) → Watch PE 🔴`;
    return { ...writing, signal: "WRITING", note };
  }
  return { ...writing, signal: "FLAT", note: "No material ATM OI change" };
}

/* ---------- Edge 1 + 4: futures basis, VWAP, depth, volume velocity ---------- */

function futuresSignal(futRow, futQuote, spot, priorFutures) {
  const price = Number(futQuote?.last_price);
  if (!futRow || !(price > 0)) return null;

  const vwap = Number(futQuote.average_price) || 0;
  const buyQty = Number(futQuote.buy_quantity) || 0;
  const sellQty = Number(futQuote.sell_quantity) || 0;
  const volume = Number(futQuote.volume) || 0;
  const basis = round2(price - spot);

  // Only compare against the same contract so the month-end roll doesn't fake a basis jump.
  const prior = priorFutures?.symbol === futRow.tradingsymbol ? priorFutures : null;
  const basisDelta = prior && Number.isFinite(prior.basis) ? round2(basis - prior.basis) : null;
  let basisTrend = "baseline";
  if (basisDelta !== null) {
    basisTrend = basisDelta > 0 ? "expanding" : basisDelta < 0 ? "compressing" : "flat";
  }

  const history = Array.isArray(prior?.volumeHistory) ? prior.volumeHistory.slice(-VOLUME_HISTORY_LEN) : [];
  const volumeDelta = prior && Number.isFinite(prior.volume) && volume >= prior.volume
    ? volume - prior.volume
    : null;
  const avgDelta = history.length ? history.reduce((sum, v) => sum + v, 0) / history.length : null;
  const volumeVelocity = volumeDelta !== null && avgDelta > 0 ? round2(volumeDelta / avgDelta) : null;

  return {
    symbol: futRow.tradingsymbol,
    expiry: futRow.expiry,
    price: round2(price),
    vwap: round2(vwap),
    aboveVwap: vwap > 0 ? price > vwap : null,
    basis,
    basisDelta,
    basisTrend,
    buyQty,
    sellQty,
    depthRatio: sellQty > 0 ? round2(buyQty / sellQty) : null,
    volume,
    volumeDelta,
    volumeVelocity,
    volumeHistory: volumeDelta !== null ? [...history, volumeDelta].slice(-VOLUME_HISTORY_LEN) : history,
  };
}

/* ---------- Edge 2: heavyweight breadth ---------- */

function heavyweightBreadth(quotes) {
  const stocks = HEAVYWEIGHTS.map(({ key, short }) => {
    const last = Number(quotes[key]?.last_price);
    const close = Number(quotes[key]?.ohlc?.close);
    const changePct = last > 0 && close > 0 ? round2(((last - close) / close) * 100) : null;
    return { symbol: key.replace("NSE:", ""), short, changePct };
  });
  const priced = stocks.filter((s) => s.changePct !== null);
  return {
    green: priced.filter((s) => s.changePct > 0).length,
    total: priced.length,
    stocks,
  };
}

/* ---------- Edge 3: ATM straddle velocity + IV skew (Black-76) ---------- */

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function black76(forward, strike, years, sigma, type) {
  const sq = sigma * Math.sqrt(years);
  const d1 = (Math.log(forward / strike) + 0.5 * sigma * sigma * years) / sq;
  const d2 = d1 - sq;
  return type === "CE"
    ? forward * normCdf(d1) - strike * normCdf(d2)
    : strike * normCdf(-d2) - forward * normCdf(-d1);
}

function impliedVol(price, forward, strike, years, type) {
  if (!(price > 0) || !(forward > 0) || !(strike > 0) || !(years > 0)) return null;
  const intrinsic = type === "CE" ? Math.max(0, forward - strike) : Math.max(0, strike - forward);
  if (price <= intrinsic) return null;
  let lo = 0.005;
  let hi = 3;
  if (black76(forward, strike, years, hi, type) < price) return null;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (black76(forward, strike, years, mid, type) > price) hi = mid;
    else lo = mid;
  }
  return round2(((lo + hi) / 2) * 100);
}

function yearsToExpiry(expiry, now = new Date()) {
  const expiryMs = Date.parse(`${expiry}T15:30:00+05:30`);
  // Floor at 30 minutes so expiry-day IV doesn't blow up near the close.
  const ms = Math.max(expiryMs - now.getTime(), 30 * 60 * 1000);
  return ms / (365 * 24 * 60 * 60 * 1000);
}

function straddleSignal(strikes, chain, spot, expiry, priorStraddle) {
  const atm = nearestStrike(strikes, spot);
  const row = chain.get(atm);
  if (!(row?.ceLtp > 0) || !(row?.peLtp > 0)) return null;

  const value = round2(row.ceLtp + row.peLtp);
  const comparable = priorStraddle?.strike === atm && priorStraddle?.value > 0;
  const changePct = comparable ? round2(((value - priorStraddle.value) / priorStraddle.value) * 100) : null;

  const step = strikes.length > 1 ? strikes[1] - strikes[0] : 50;
  const forward = atm + row.ceLtp - row.peLtp;
  const years = yearsToExpiry(expiry);
  const callStrike = atm + IV_SKEW_STEPS * step;
  const putStrike = atm - IV_SKEW_STEPS * step;
  const callIv = impliedVol(chain.get(callStrike)?.ceLtp, forward, callStrike, years, "CE");
  const putIv = impliedVol(chain.get(putStrike)?.peLtp, forward, putStrike, years, "PE");

  return {
    strike: atm,
    ceLtp: round2(row.ceLtp),
    peLtp: round2(row.peLtp),
    value,
    changePct,
    pinning: changePct !== null && changePct <= STRADDLE_CRUSH_PCT,
    atmIv: impliedVol(row.ceLtp, forward, atm, years, "CE"),
    callIv,
    putIv,
    callIvStrike: callStrike,
    putIvStrike: putStrike,
    ivSkew: callIv !== null && putIv !== null ? round2(putIv - callIv) : null,
  };
}

/* ---------- Bias engine: 3 of 4 groups, straddle crush forces NO TRADE ---------- */

function edgeSummary({ futures, heavyweights, straddle }) {
  const basis = futures
    ? `Basis ${futures.basisTrend}${futures.basisDelta !== null ? ` ${signed(futures.basisDelta, 1)}` : ""}`
    : "Basis n/a";
  const hw = heavyweights?.total ? `HW ${heavyweights.green}/${heavyweights.total}` : "HW n/a";
  const strad = straddle
    ? (straddle.changePct !== null && straddle.changePct !== undefined
      ? `Straddle ${signedPct(straddle.changePct)}`
      : `Straddle ₹${fmtNum(straddle.value, 1)}`)
    : "Straddle n/a";
  let vwap = "VWAP n/a";
  if (futures?.aboveVwap !== null && futures?.aboveVwap !== undefined) {
    const depth = futures.depthRatio !== null ? ` · Depth ${fmtNum(futures.depthRatio)}x` : "";
    vwap = `VWAP ${futures.aboveVwap ? "▲" : "▼"}${depth}`;
  }
  return `${basis} · ${hw} · ${strad} · ${vwap}`;
}

function computeBias({ name, spot, maxPain, pcr, pcrDelta, unwinding, callWall, putWall, nearCallWall, nearPutWall, futures, heavyweights, straddle, chain }) {
  const { strikeStep, slOffset, entryBuffer = 0, targetPts } = INDEX_CONFIG[name];
  const callUnwinding = unwinding?.signal === "UNWINDING" && unwinding.type === "CE";
  const putUnwinding = unwinding?.signal === "UNWINDING" && unwinding.type === "PE";
  const delta = Number(pcrDelta) || 0;
  const hwGreen = heavyweights?.total ? heavyweights.green : null;

  const groups = {
    oiFlow: {
      bull: pcr >= 1.05 || delta >= 0.04 || callUnwinding,
      bear: pcr <= 0.78 || delta <= -0.04 || putUnwinding,
    },
    maxPain: { bull: spot > maxPain, bear: spot < maxPain },
    futures: {
      bull: futures?.basisDelta > 0 && futures?.aboveVwap === true,
      bear: futures?.basisDelta < 0 && futures?.aboveVwap === false,
    },
    breadth: {
      bull: hwGreen !== null && hwGreen >= 4 && futures?.buyQty > futures?.sellQty,
      bear: hwGreen !== null && hwGreen <= 2 && futures?.sellQty > futures?.buyQty,
    },
  };
  const bullCount = Object.values(groups).filter((g) => g.bull).length;
  const bearCount = Object.values(groups).filter((g) => g.bear).length;
  const pinning = Boolean(straddle?.pinning);

  let side = "NEUTRAL";
  if (!pinning && bullCount >= 3 && bullCount > bearCount) side = "CE";
  else if (!pinning && bearCount >= 3 && bearCount > bullCount) side = "PE";

  const nearR = nearCallWall?.strike;
  const nearS = nearPutWall?.strike;
  const ceEntry = nearR ? nearR + entryBuffer : nearR;
  const peEntry = nearS ? nearS - entryBuffer : nearS;
  const trigger = `CE above ${fmtStrike(ceEntry)} | PE below ${fmtStrike(peEntry)}`;
  const base = {
    side,
    score: { bull: bullCount, bear: bearCount },
    groups: Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, g.bull ? "bull" : g.bear ? "bear" : "none"])),
    pinning,
    trigger,
    edgeSummary: edgeSummary({ futures, heavyweights, straddle }),
  };

  if (side === "CE") {
    const strike = Math.floor(spot / strikeStep) * strikeStep;
    const [t1, t2] = targetPts
      ? [ceEntry + targetPts[0], ceEntry + targetPts[1]]
      : [nearR + strikeStep, Math.max(callWall?.strike || 0, nearR + 2 * strikeStep)];
    const slLevel = ceEntry ? ceEntry - slOffset : nearS;
    return {
      ...base,
      label: "CE",
      suggestedStrike: `${fmtStrike(strike)} CE`,
      suggestedPremium: chain.get(strike)?.ceLtp ? round2(chain.get(strike).ceLtp) : null,
      entryTrigger: `5-min close above ${fmtStrike(ceEntry)}`,
      targetZone: `${fmtStrike(t1)}–${fmtStrike(t2)}`,
      stopLoss: `Index 5-min close below ${fmtStrike(slLevel)}`,
    };
  }
  if (side === "PE") {
    const strike = Math.ceil(spot / strikeStep) * strikeStep;
    const [t1, t2] = targetPts
      ? [peEntry - targetPts[0], peEntry - targetPts[1]]
      : [nearS - strikeStep, Math.min(putWall?.strike || Infinity, nearS - 2 * strikeStep)];
    const slLevel = peEntry ? peEntry + slOffset : nearR;
    return {
      ...base,
      label: "PE",
      suggestedStrike: `${fmtStrike(strike)} PE`,
      suggestedPremium: chain.get(strike)?.peLtp ? round2(chain.get(strike).peLtp) : null,
      entryTrigger: `5-min close below ${fmtStrike(peEntry)}`,
      targetZone: `${fmtStrike(t1)}–${fmtStrike(t2)}`,
      stopLoss: `Index 5-min close above ${fmtStrike(slLevel)}`,
    };
  }
  const ceBreakout = Math.floor(spot / strikeStep) * strikeStep;
  const peBreakdown = Math.ceil(spot / strikeStep) * strikeStep;
  return {
    ...base,
    label: "NEUTRAL / NO TRADE",
    suggestedStrike: "NONE — Stay Flat",
    suggestedPremium: null,
    breakoutStrike: `${fmtStrike(ceBreakout)} CE`,
    breakdownStrike: `${fmtStrike(peBreakdown)} PE`,
    entryTrigger: `${fmtStrike(ceBreakout)} CE only above ${fmtStrike(ceEntry)} | ${fmtStrike(peBreakdown)} PE only below ${fmtStrike(peEntry)}`,
    targetZone: `Range ${fmtStrike(nearS)}–${fmtStrike(nearR)}`,
    stopLoss: "N/A (flat)",
    reason: pinning
      ? `ATM straddle ${signedPct(straddle.changePct)} in 5m — sellers pinning / premium crush`
      : `Only ${Math.max(bullCount, bearCount)}/4 groups aligned (need 3)`,
  };
}

/* ---------- Per-index snapshot ---------- */

function buildIndexAlert({ name, instruments, quotes, spot, futRow, prior, heavyweights, today }) {
  const { exchange, strikeWindow, nearWindow, unwindSteps } = INDEX_CONFIG[name];
  const expiry = nearestExpiry(instruments, name, today);
  if (!expiry) throw new Error(`No active ${name} expiry found`);
  const contracts = contractsForExpiry(instruments, name, expiry)
    .filter((row) => Math.abs(Number(row.strike) - spot) <= strikeWindow);

  const chain = new Map();
  for (const row of contracts) {
    const strike = Number(row.strike);
    if (!chain.has(strike)) chain.set(strike, { ceOi: 0, peOi: 0, ceLtp: 0, peLtp: 0 });
    const entry = chain.get(strike);
    const q = quotes[`${exchange}:${row.tradingsymbol}`];
    const oi = Number(q?.oi || 0);
    const ltp = Number(q?.last_price || 0);
    if (row.instrument_type === "CE") {
      entry.ceOi = oi;
      entry.ceLtp = ltp;
    } else {
      entry.peOi = oi;
      entry.peLtp = ltp;
    }
  }

  const strikes = [...chain.keys()].sort((a, b) => a - b);
  if (!strikes.length) throw new Error(`No ${name} strikes within ±${strikeWindow} of spot`);

  let callOi = 0;
  let putOi = 0;
  const oiMap = {};
  for (const strike of strikes) {
    const row = chain.get(strike);
    callOi += row.ceOi;
    putOi += row.peOi;
    oiMap[String(strike)] = { ce: row.ceOi, pe: row.peOi };
  }

  const sameDay = prior?.snapshotDate === today;
  const priorMap = sameDay ? prior?.oiMap : null;
  const pcr = callOi > 0 ? round2(putOi / callOi) : 0;
  const priorPcr = Number(prior?.pcr);
  const pcrDelta = sameDay && Number.isFinite(priorPcr) ? round2(pcr - priorPcr) : 0;

  const maxPain = computeMaxPain(strikes, chain);
  const callWall = wallFrom(strikes, chain, "CE", priorMap);
  const putWall = wallFrom(strikes, chain, "PE", priorMap);
  const nearCallWall = nearWallFrom(strikes, chain, spot, "CE", priorMap, callWall, nearWindow);
  const nearPutWall = nearWallFrom(strikes, chain, spot, "PE", priorMap, putWall, nearWindow);
  const unwinding = detectUnwinding(strikes, chain, spot, priorMap, unwindSteps);
  const futures = futuresSignal(futRow, quotes[`${exchange}:${futRow?.tradingsymbol}`], spot, sameDay ? prior?.futures : null);
  const straddle = straddleSignal(strikes, chain, spot, expiry, sameDay ? prior?.straddle : null);

  return {
    expiry,
    spot: round2(spot),
    pcr,
    pcrDelta,
    maxPain,
    maxPainDistance: round2(spot - maxPain),
    callWall,
    putWall,
    nearCallWall,
    nearPutWall,
    unwinding,
    oiActivity: unwinding?.note || null,
    futures,
    straddle,
    bias: computeBias({
      name, spot, maxPain, pcr, pcrDelta, unwinding, callWall, putWall, nearCallWall, nearPutWall,
      futures, heavyweights, straddle, chain,
    }),
    snapshotDate: today,
    oiMap,
  };
}

function publicIndexAlert(alert) {
  if (!alert) return null;
  const { snapshotDate, oiMap, ...rest } = alert;
  return rest;
}

async function buildFnoAlert(existingFeed) {
  const session = await getKiteSession();
  const nfo = await loadNfoInstruments(session);
  const today = istDateString();

  // SENSEX is best-effort: a BFO failure must never block the NIFTY / BANKNIFTY alert.
  let sensexError = null;
  let bfo = null;
  try {
    bfo = await loadBfoInstruments(session);
  } catch (err) {
    sensexError = err.message;
    console.warn(`SENSEX skipped: ${err.message}`);
  }
  const instrumentsFor = { NIFTY: nfo, BANKNIFTY: nfo, SENSEX: bfo };
  const names = bfo ? ["NIFTY", "BANKNIFTY", "SENSEX"] : ["NIFTY", "BANKNIFTY"];
  const quoteKey = (name, row) => `${INDEX_CONFIG[name].exchange}:${row.tradingsymbol}`;

  const futRows = Object.fromEntries(names.map((name) => [name, nearestFuture(instrumentsFor[name], name, today)]));
  const underlyingKeys = [
    ...names.map((name) => INDEX_CONFIG[name].spotKey),
    VIX_QUOTE,
    ...HEAVYWEIGHTS.map((h) => h.key),
    ...names.filter((name) => futRows[name]).map((name) => quoteKey(name, futRows[name])),
  ];
  const underlying = await fetchQuotes(session, underlyingKeys);

  const spots = Object.fromEntries(names.map((name) => [name, Number(underlying[INDEX_CONFIG[name].spotKey]?.last_price)]));
  if (!spots.NIFTY || !spots.BANKNIFTY) {
    throw new Error("Live NIFTY / BANKNIFTY spot quotes unavailable");
  }

  const optionKeys = [];
  for (const name of names) {
    const instruments = instrumentsFor[name];
    const expiry = nearestExpiry(instruments, name, today);
    if (!expiry || !spots[name]) {
      if (name !== "SENSEX") throw new Error(`Could not resolve nearest ${name} expiry`);
      sensexError = !spots[name] ? "Live SENSEX spot quote unavailable" : "No active SENSEX expiry in BFO";
      continue;
    }
    const { strikeWindow } = INDEX_CONFIG[name];
    for (const row of contractsForExpiry(instruments, name, expiry)) {
      if (Math.abs(Number(row.strike) - spots[name]) <= strikeWindow) optionKeys.push(quoteKey(name, row));
    }
  }
  const quotes = { ...underlying, ...(await fetchQuotes(session, optionKeys)) };

  const heavyweights = heavyweightBreadth(quotes);
  const prior = existingFeed?.fnoAlert || {};
  const build = (name, priorIndex) => buildIndexAlert({
    name,
    instruments: instrumentsFor[name],
    quotes,
    spot: spots[name],
    futRow: futRows[name],
    prior: priorIndex,
    heavyweights,
    today,
  });
  const nifty = build("NIFTY", prior.niftyInternal || prior.nifty);
  const banknifty = build("BANKNIFTY", prior.bankniftyInternal || prior.banknifty);
  let sensex = null;
  if (!sensexError) {
    try {
      sensex = build("SENSEX", prior.sensexInternal || prior.sensex);
    } catch (err) {
      sensexError = err.message;
      console.warn(`SENSEX skipped: ${err.message}`);
    }
  }
  const phase = resolvePhase();

  return {
    phase,
    phaseLabel: phaseLabel(phase),
    istTime: istTimeLabel(),
    indiaVix: round2(Number(underlying[VIX_QUOTE]?.last_price)),
    heavyweights,
    nifty: publicIndexAlert(nifty),
    banknifty: publicIndexAlert(banknifty),
    sensex: publicIndexAlert(sensex),
    ...(sensexError ? { sensexError } : {}),
    niftyInternal: nifty,
    bankniftyInternal: banknifty,
    sensexInternal: sensex,
  };
}

/* ---------- Telegram ---------- */

function wallShort(wall) {
  if (!wall) return "—";
  const change = wall.oiChange === null || wall.oiChange === undefined
    ? ""
    : `, ${compactOi(wall.oiChange, { signed: true })}`;
  return `${fmtStrike(wall.strike)} (${compactOi(wall.oi)}${change})`;
}

const BIAS_EMOJI = { CE: "🟢", PE: "🔴", NEUTRAL: "🟡" };

const PHASE_HEADERS = {
  PRE_MARKET: "🌅 PRE-MARKET CHECK",
  INTRADAY_5M: "📊 5-MIN F&O PULSE",
  POST_MARKET: "🏁 POST-MARKET EOD WRAP",
};

const PHASE_GUARDRAILS = {
  PRE_MARKET: "5-min rule: no entry until the first 5-min candle closes; respect your trap zones.",
  INTRADAY_5M: "Don't chase into unbroken walls; act only on a 5-min close beyond the near zone.",
  POST_MARKET: "Log today's observation, thesis & lessons before tomorrow's open.",
};

function basisLine(f) {
  if (!f) return "📈 Futures data unavailable";
  let read = "baseline — 5m change from next run";
  if (f.basisTrend === "expanding") {
    const label = f.aboveVwap === true
      ? "expanding → Long Buildup → Watch CE 🟢"
      : f.aboveVwap === false
        ? "expanding → Cash-Led Drop → Watch PE 🔴"
        : "expanding";
    read = `5m ${signed(f.basisDelta, 1)}, ${label}`;
  }
  else if (f.basisTrend === "compressing") read = `5m ${signed(f.basisDelta, 1)}, compressing → trap-rally risk`;
  else if (f.basisTrend === "flat") read = "5m flat";
  return `📈 Basis ${signed(f.basis, 1)} (${read})`;
}

function vwapLine(f) {
  if (!f) return null;
  const vwap = f.vwap > 0 ? ` vs VWAP ${fmtNum(f.vwap, 1)}${f.aboveVwap ? " ▲" : " ▼"}` : " (VWAP n/a)";
  const depth = f.depthRatio !== null ? ` · Depth B/S ${fmtNum(f.depthRatio)}x` : "";
  const vol = f.volumeVelocity !== null
    ? ` · Vol ${fmtNum(f.volumeVelocity, 1)}x avg`
    : f.volumeDelta > 0 ? ` · Vol +${compactOi(f.volumeDelta)}` : "";
  return `⚖️ Fut ${fmtNum(f.price, 1)}${vwap}${depth}${vol}`;
}

function straddleLine(s) {
  if (!s) return "🎚 ATM straddle unavailable";
  const change = s.changePct !== null ? ` (5m ${signedPct(s.changePct)})` : "";
  const pin = s.pinning ? " ⚠️ pinning" : "";
  const skew = s.ivSkew !== null ? ` · Skew ${signed(s.ivSkew, 1)} vol${s.ivSkew > 0 ? " (puts rich)" : s.ivSkew < 0 ? " (calls rich)" : ""}` : "";
  return `🎚 ATM ${fmtStrike(s.strike)} straddle ₹${fmtNum(s.value, 1)}${change}${pin}${skew}`;
}

function indexSnapshotBlock(title, d) {
  if (!d) return `<b>${title}</b>\nData unavailable`;
  return [
    `<b>${title}</b> ${fmtNum(d.spot)} · Exp ${esc(fmtExpiry(d.expiry))}`,
    `Max Pain ${fmtStrike(d.maxPain)} (${signedPts(d.maxPainDistance)} pts) · PCR ${fmtNum(d.pcr)} (5m Δ ${signed(d.pcrDelta)})`,
    `Near: R ${fmtStrike(d.nearCallWall?.strike)} · S ${fmtStrike(d.nearPutWall?.strike)}`,
    `Walls: R ${wallShort(d.callWall)} · S ${wallShort(d.putWall)}`,
    `OI: ${esc(d.unwinding?.note || "—")}`,
    esc(basisLine(d.futures)),
    vwapLine(d.futures) ? esc(vwapLine(d.futures)) : null,
    esc(straddleLine(d.straddle)),
  ].filter(Boolean).join("\n");
}

function heavyweightLine(hw) {
  if (!hw?.total) return "🏋 Heavyweights unavailable";
  const parts = hw.stocks
    .filter((s) => s.changePct !== null)
    .map((s) => `${s.short} ${signed(s.changePct, 1)}`);
  return `🏋 Heavyweights <b>${hw.green}/${hw.total}</b> green: ${esc(parts.join(" · "))}`;
}

function giftCues(news) {
  return (news || [])
    .filter((item) => item.tag === "India / GIFT")
    .slice(0, 2)
    .map((item) => {
      const text = item.text.length > 90 ? `${item.text.slice(0, 87)}…` : item.text;
      return `• ${esc(text)}`;
    })
    .join("\n");
}

function buildSnapshotHtml(feed) {
  const alert = feed.fnoAlert || {};
  const phase = PHASE_HEADERS[alert.phase] ? alert.phase : "INTRADAY_5M";
  const lines = [
    `<b>${esc(PHASE_HEADERS[phase])}</b>`,
    `${esc(alert.istTime || "")} · VIX <b>${fmtNum(alert.indiaVix)}</b>`,
    heavyweightLine(alert.heavyweights),
    "",
    indexSnapshotBlock("NIFTY", alert.nifty),
    "",
    indexSnapshotBlock("BANK NIFTY", alert.banknifty),
    "",
    indexSnapshotBlock("SENSEX", alert.sensex),
    "",
  ];
  if (phase === "PRE_MARKET") {
    const preOpen = alert.preOpenMovers;
    if (preOpen?.gainers?.length || preOpen?.losers?.length) {
      const fmtMover = (r, i) => {
        const val = Number.isFinite(r.preOpenValueCr) ? ` · Val: ₹${fmtNum(r.preOpenValueCr, 2)} Cr` : "";
        const imb = Number.isFinite(r.imbalanceRatio) ? ` · ${r.imbalanceLabel || "Ratio"} ${r.imbalanceRatio.toFixed(1)}x` : "";
        const tag = r.strengthTag ? ` · ${esc(r.strengthTag)}` : "";
        const prior = r.priorBuildup ? ` · Prior: ${esc(r.priorBuildup)}` : "";
        return `${i + 1}. <b>${esc(r.symbol)}</b> ${signedPct(r.gapPct)} · ₹${fmtNum(r.price, 1)}${val}${imb}${tag}${prior}`;
      };
      if (preOpen.gainers?.length) {
        lines.push("📈 <b>Pre-Open Top 5 Gainers</b>", ...preOpen.gainers.map(fmtMover), "");
      }
      if (preOpen.losers?.length) {
        lines.push("📉 <b>Pre-Open Top 5 Losers</b>", ...preOpen.losers.map(fmtMover), "");
      }
    }
    const cues = giftCues(feed.news);
    if (cues) lines.push("🌐 <b>Cues</b>", cues, "");
  }
  if (phase === "POST_MARKET" && alert.preOpenMovers?.scorecard) {
    lines.push(...preOpenScorecardLines(alert.preOpenMovers), "");
  }
  lines.push(`🛡 <b>Guardrail:</b> ${esc(PHASE_GUARDRAILS[phase])}`);
  return lines.join("\n");
}

function indexBiasBlock(title, d) {
  const bias = d?.bias;
  if (!bias) return `<b>🎯 BIAS: NEUTRAL</b> · ${title}\nData unavailable`;
  const premium = bias.suggestedPremium ? ` (₹${fmtNum(bias.suggestedPremium, 1)})` : "";
  const lines = [
    `<b>🎯 BIAS: ${esc(bias.label)}</b> ${BIAS_EMOJI[bias.side] || "🟡"} · ${title} (bull ${bias.score.bull}/4 · bear ${bias.score.bear}/4)`,
    `Suggested Strike: <b>${esc(bias.suggestedStrike)}</b>${premium}`,
    `Entry Trigger: ${esc(bias.entryTrigger)}`,
    `Target Zone: ${esc(bias.targetZone)}`,
    `Hard Stop-Loss: ${esc(bias.stopLoss)}`,
    `4-Edge: ${esc(bias.edgeSummary)}`,
  ];
  if (bias.reason) lines.push(`↳ ${esc(bias.reason)}`);
  return lines.join("\n");
}

function buildBiasHtml(feed) {
  const alert = feed.fnoAlert || {};
  return [
    indexBiasBlock("NIFTY", alert.nifty),
    "",
    indexBiasBlock("BANK NIFTY", alert.banknifty),
    "",
    indexBiasBlock("SENSEX", alert.sensex),
    "",
    `🔗 <a href="${esc(PAGE_URL)}">Open Bias Log</a>`,
  ].join("\n");
}

export function buildTelegramMessages(feed, banners = []) {
  const prefix = banners?.length ? `${banners.join("\n")}\n\n` : "";
  return [`${prefix}${buildSnapshotHtml(feed)}`, buildBiasHtml(feed)];
}

/* ---------- 5-minute snapshot archive (intraday-history.json) ---------- */

const HISTORY_FILE = "intraday-history.json";
const HISTORY_PATH = path.join(ROOT, HISTORY_FILE);
const HISTORY_BRANCH = process.env.INTRADAY_HISTORY_BRANCH || "intraday-history";
const HISTORY_KEEP_DAYS = 7;

function parseHistory(text) {
  try {
    const json = JSON.parse(text);
    return Array.isArray(json?.entries) ? json.entries : [];
  } catch {
    return [];
  }
}

function readLocalHistory() {
  if (!fs.existsSync(HISTORY_PATH)) return [];
  return parseHistory(fs.readFileSync(HISTORY_PATH, "utf8"));
}

// A redeploy wipes the local file, so restore it from the GitHub copy when it's missing.
async function loadHistory() {
  const local = readLocalHistory();
  if (local.length || !process.env.GITHUB_TOKEN) return local;
  try {
    const remote = await getRepoFile(HISTORY_FILE, HISTORY_BRANCH);
    if (!remote?.content) return local;
    fs.writeFileSync(HISTORY_PATH, remote.content);
    return parseHistory(remote.content);
  } catch (err) {
    console.warn(`Intraday history restore failed: ${err.message}`);
    return local;
  }
}

export async function readIntradayHistory({ date } = {}) {
  try {
    const stored = readSnapshots({ date });
    if (stored?.length) return stored;
  } catch (err) {
    console.warn(`Intraday snapshots SQLite read failed: ${err.message}`);
  }
  const entries = await loadHistory();
  return date ? entries.filter((e) => e.dateIst === date) : entries;
}

function keepLastTradingDays(entries, days) {
  const keep = new Set([...new Set(entries.map((e) => e.dateIst))].sort().slice(-days));
  return entries.filter((e) => keep.has(e.dateIst));
}

// One entry per line keeps the file diffable and well under the 1 MB Contents API read limit.
function serializeHistory(entries) {
  return `{"updatedAt":${JSON.stringify(new Date().toISOString())},"entries":[\n${entries.map((e) => JSON.stringify(e)).join(",\n")}\n]}\n`;
}

async function appendIntradayHistory(record) {
  let sqlite = null;
  try {
    sqlite = insertSnapshot(record) || { skipped: "SQLite unavailable" };
  } catch (err) {
    sqlite = { error: err.message };
    console.warn(`Intraday snapshot SQLite insert failed: ${err.message}`);
  }
  const entries = keepLastTradingDays([...(await loadHistory()), record], HISTORY_KEEP_DAYS);
  const content = serializeHistory(entries);
  fs.writeFileSync(HISTORY_PATH, content);
  let github = null;
  if (process.env.GITHUB_ACTIONS !== "true") {
    try {
      const put = await putRepoFile(HISTORY_FILE, content, `chore: intraday snapshot ${record.timestampIst}`, HISTORY_BRANCH);
      github = put?.skipped ? put : { ok: true, branch: HISTORY_BRANCH };
    } catch (err) {
      github = { error: err.message };
      console.warn(`Intraday history sync failed: ${err.message}`);
    }
  }
  return { entries: entries.length, sqlite, github };
}

function indexRecord(d) {
  if (!d) return null;
  const f = d.futures || {};
  const s = d.straddle || {};
  const b = d.bias || {};
  return {
    spot: d.spot ?? null,
    expiry: d.expiry ?? null,
    maxPain: d.maxPain ?? null,
    pcr: d.pcr ?? null,
    pcrDelta: d.pcrDelta ?? null,
    nearR: d.nearCallWall?.strike ?? null,
    nearS: d.nearPutWall?.strike ?? null,
    callWall: d.callWall?.strike ?? null,
    putWall: d.putWall?.strike ?? null,
    oiActivity: d.oiActivity || d.unwinding?.note || null,
    bias: b.side ?? null,
    score: b.score ?? null,
    groups: b.groups ?? null,
    suggestedStrike: b.suggestedStrike ?? null,
    edges: {
      basis: f.basis ?? null,
      basisDelta: f.basisDelta ?? null,
      basisTrend: f.basisTrend ?? null,
      futPrice: f.price ?? null,
      vwap: f.vwap ?? null,
      aboveVwap: f.aboveVwap ?? null,
      depthRatio: f.depthRatio ?? null,
      straddle: s.value ?? null,
      straddleChangePct: s.changePct ?? null,
      pinning: Boolean(s.pinning),
    },
  };
}

/* ---------- Intraday Telegram gate: alert only on clear CE / PE activity ---------- */

const GATE_PATH = path.join(os.tmpdir(), "telegram-gate-state.json");
const GATE_COOLDOWN_MS = 15 * 60 * 1000;
const GATE_INDICES = [
  ["nifty", "NIFTY"],
  ["banknifty", "BANK NIFTY"],
  ["sensex", "SENSEX"],
];

function emptyGateEntry() {
  return { lastBias: null, activeSignal: null, lastSentAtMs: 0 };
}

function readGate(today) {
  try {
    const saved = JSON.parse(fs.readFileSync(GATE_PATH, "utf8"));
    if (saved?.dateIst === today) {
      for (const [key] of GATE_INDICES) {
        saved[key] = { ...emptyGateEntry(), ...(saved[key] || {}) };
      }
      return saved;
    }
  } catch {
    /* missing or unreadable: start fresh for the day */
  }
  return {
    dateIst: today,
    nifty: emptyGateEntry(),
    banknifty: emptyGateEntry(),
    sensex: emptyGateEntry(),
  };
}

function writeGate(gate) {
  try {
    fs.writeFileSync(GATE_PATH, JSON.stringify(gate, null, 2));
  } catch (err) {
    console.warn(`Telegram gate state save failed: ${err.message}`);
  }
}

// A live-tick exit closes the signal outside the 5-minute gate; clear it here so the next run
// doesn't repeat the exit banner. lastBias keeps the old side so the same bias doesn't re-enter at once.
export function markGateSignalClosed(key, bias) {
  const apply = () => {
    const gate = readGate(istDateString());
    gate[key] = { lastBias: bias || "NEUTRAL", activeSignal: null, lastSentAtMs: Date.now() };
    writeGate(gate);
  };
  // An in-flight run writes the gate when it finishes, so apply after it to avoid being overwritten.
  if (feedRunning) feedRunChain.catch(() => {}).then(apply);
  else apply();
}

function parseHardStopLoss(stopLossText) {
  const matches = String(stopLossText || "").match(/[\d,]+(?:\.\d+)?/g);
  if (!matches?.length) return null;
  const n = Number(matches[matches.length - 1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

const GROUP_LABELS = {
  chain: "Option Chain",
  futures: "Futures/VWAP",
  heavyweights: "Heavyweights",
  straddle: "Straddle/IV",
};

function groupBreakdownNote(d, priorBias) {
  const expected = priorBias === "CE" ? "bull" : "bear";
  const g = d?.bias?.groups || {};
  const lost = Object.entries(GROUP_LABELS)
    .filter(([k]) => g[k] && g[k] !== expected)
    .map(([, label]) => label);
  const parts = [];
  if (lost.length) parts.push(`4-Edge breakdown: ${lost.join(", ")}`);
  if (d?.futures?.vwap > 0) {
    parts.push(`Futures ${d.futures.aboveVwap ? "above" : "below"} VWAP`);
  }
  return parts.join(" · ");
}

// Evaluates the intraday Telegram gate. Active CE/PE signals immediately bypass the
// 15-min cooldown and NEUTRAL silent filter on reversal, momentum loss, or SL breach.
function evaluateGate(alert, gate, nowMs) {
  const reasons = [];
  const banners = [];
  const slBreachedKeys = new Set();
  const exitEvents = [];
  let directional = false;

  for (const [key, label] of GATE_INDICES) {
    const d = alert?.[key];
    const side = d?.bias?.side || "NEUTRAL";
    const isDir = side === "CE" || side === "PE";
    if (isDir) directional = true;
    const prev = gate[key] || emptyGateEntry();
    const active = prev.activeSignal || null;
    const spot = Number(d?.spot);

    if (active) {
      // Case A: Reversal (PE -> CE or CE -> PE)
      if (isDir && side !== active.bias) {
        banners.push(`<b>🔄 TREND REVERSAL: EXIT ${esc(active.strike)} → NEW BIAS: ${side}</b> (${label})`);
        reasons.push(`${label} REVERSAL ${active.bias} → ${side}`);
        exitEvents.push({ key, exitReason: `REVERSAL_${active.bias}_TO_${side}`, spot });
        continue;
      }
      // Case B: Momentum Lost (CE/PE -> NEUTRAL) — bypass silent NEUTRAL filter once
      if (!isDir) {
        const why = groupBreakdownNote(d, active.bias);
        banners.push(
          `<b>⚠️ TREND WEAKENED (EXIT / TRAIL): ${label} ${esc(active.strike)} (${active.bias} → NEUTRAL)</b>`
          + (why ? `\n${esc(why)}` : ""),
        );
        reasons.push(`${label} WEAKENED ${active.bias} → NEUTRAL`);
        exitEvents.push({ key, exitReason: "MOMENTUM_LOST_NEUTRAL", spot });
        continue;
      }
      // Case C: Hard Stop-Loss Level Breached
      const sl = Number(active.hardStopLoss);
      const breached = sl > 0 && spot > 0 && (
        (active.bias === "PE" && spot > sl) || (active.bias === "CE" && spot < sl)
      );
      if (breached) {
        banners.push(
          `<b>🛑 HARD STOP-LOSS BREACHED: EXIT ${esc(active.strike)} (Spot ${fmtNum(spot)} crossed ${fmtStrike(sl)})</b> (${label})`,
        );
        reasons.push(`${label} SL BREACHED (${active.strike})`);
        slBreachedKeys.add(key);
        exitEvents.push({ key, exitReason: "HARD_SL_BREACHED", spot });
        continue;
      }
    }

    if (!isDir) continue;
    if (side !== prev.lastBias) reasons.push(`${label} ${prev.lastBias || "NEUTRAL"} → ${side}`);
    else if (nowMs - (prev.lastSentAtMs || 0) >= GATE_COOLDOWN_MS) reasons.push(`${label} ${side} still active (15m refresh)`);
  }

  if (reasons.length) return { send: true, reason: reasons.join("; "), banners, slBreachedKeys: [...slBreachedKeys], exitEvents };
  return { send: false, reason: directional ? "COOLDOWN" : "NEUTRAL", banners: [], slBreachedKeys: [], exitEvents };
}

function markGateSent(gate, alert, nowMs, decision) {
  const slBreached = new Set(decision?.slBreachedKeys || []);
  for (const [key] of GATE_INDICES) {
    const d = alert?.[key];
    const side = d?.bias?.side || "NEUTRAL";
    const prev = gate[key] || emptyGateEntry();
    if (slBreached.has(key) || (side !== "CE" && side !== "PE")) {
      gate[key] = { lastBias: slBreached.has(key) ? side : "NEUTRAL", activeSignal: null, lastSentAtMs: nowMs };
      continue;
    }
    const strike = d?.bias?.suggestedStrike || `${side}`;
    const keepTime = prev.activeSignal?.bias === side && prev.activeSignal?.strike === strike
      ? prev.activeSignal.firedAtIst
      : (alert?.istTime || istTimeLabel());
    gate[key] = {
      lastBias: side,
      activeSignal: {
        bias: side,
        strike,
        entryTrigger: d?.bias?.entryTrigger || null,
        hardStopLoss: parseHardStopLoss(d?.bias?.stopLoss),
        firedAtIst: keepTime,
      },
      lastSentAtMs: nowMs,
    };
  }
}

/* ---------- 9:11 pre-open picks graded against the close (POST_MARKET) ---------- */

const PREOPEN_MOVE_PCT = 0.5;
const PREOPEN_MIN_FRESH_SHARE = 0.5;

function preOpenDate(movers) {
  return movers?.dateIst || movers?.date || null;
}

function gradePreOpenPick(pick, side, quote) {
  const preOpenPrice = Number(pick.preOpenPrice ?? pick.price);
  const closePrice = Number(quote?.last_price);
  if (!(preOpenPrice > 0) || !(closePrice > 0)) {
    return { ...pick, closePrice: null, postOpenMovePct: null, outcome: "No close quote", outcomeCode: "SKIPPED" };
  }
  const postOpenMovePct = +(((closePrice - preOpenPrice) / preOpenPrice) * 100).toFixed(2);
  const move = signedPct(postOpenMovePct);
  const up = postOpenMovePct >= PREOPEN_MOVE_PCT;
  const down = postOpenMovePct <= -PREOPEN_MOVE_PCT;
  let outcomeCode = "FLAT";
  if (side === "gainer") outcomeCode = up ? "CONTINUED" : down ? "REVERSED" : "FLAT";
  else outcomeCode = down ? "CONTINUED" : up ? "REVERSED" : "FLAT";
  let outcome = `➖ Flat (${move})`;
  if (outcomeCode === "CONTINUED") outcome = `✅ Continued (${move})`;
  else if (outcomeCode === "REVERSED") outcome = side === "gainer" ? `❌ Reversed / Trap (${move})` : `❌ Bounced / Squeeze (${move})`;
  return { ...pick, closePrice: round2(closePrice), postOpenMovePct, outcome, outcomeCode };
}

const PATH_MOVE_PCT = 0.35;
// 09:15–15:50 at one point per 5-minute run.
const PATH_HISTORY_MAX = 78;

function trackPreOpenPick(pick, side, quote, timeIst) {
  const preOpenPrice = Number(pick.preOpenPrice ?? pick.price);
  const livePrice = Number(quote?.last_price);
  if (!(preOpenPrice > 0) || !(livePrice > 0)) return pick;
  const vwap = Number(quote?.average_price) || null;
  const postOpenMovePct = +(((livePrice - preOpenPrice) / preOpenPrice) * 100).toFixed(2);
  const aboveVwap = vwap ? livePrice >= vwap : null;
  const move = signedPct(postOpenMovePct);
  let pathStatus = "CHOPPY";
  let pathBadge = `⚖️ Consolidating (${move})`;
  if (side === "gainer") {
    if (postOpenMovePct >= PATH_MOVE_PCT && aboveVwap === true) {
      pathStatus = "ON_PATH";
      pathBadge = `✅ On Path (${move} · >VWAP)`;
    } else if (postOpenMovePct <= -PATH_MOVE_PCT && aboveVwap === false) {
      pathStatus = "REVERSING";
      pathBadge = `❌ Gap Trap (${move} · <VWAP)`;
    }
  } else if (postOpenMovePct <= -PATH_MOVE_PCT && aboveVwap === false) {
    pathStatus = "ON_PATH";
    pathBadge = `✅ On Path (${move} · <VWAP)`;
  } else if (postOpenMovePct >= PATH_MOVE_PCT && aboveVwap === true) {
    pathStatus = "REVERSING";
    pathBadge = `❌ Reversing (${move} · >VWAP)`;
  }
  const pathHistory = [...(pick.pathHistory || []), { timeIst, postOpenMovePct }].slice(-PATH_HISTORY_MAX);
  return {
    ...pick,
    livePrice: round2(livePrice),
    vwap: vwap ? round2(vwap) : null,
    postOpenMovePct,
    aboveVwap,
    pathStatus,
    pathBadge,
    pathHistory,
  };
}

// Runs on every INTRADAY_5M / POST_MARKET run: live path vs the 9:11 call, plus the closing grade post-market.
async function trackPreOpenMovers(movers, { grade }) {
  const picks = [...(movers.gainers || []), ...(movers.losers || [])];
  if (!picks.length) return movers;
  const session = await getKiteSession();
  const quotes = await fetchQuotes(session, picks.map((p) => `NSE:${p.symbol}`));
  const today = istDateString();
  const fresh = picks.filter((p) => quoteDate(quotes[`NSE:${p.symbol}`]) === today).length / picks.length;
  if (fresh < PREOPEN_MIN_FRESH_SHARE) {
    console.warn("Pre-open path tracking skipped: quotes are not from today's session");
    return movers;
  }
  const timeIst = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date());
  const quoteFor = (p) => quotes[`NSE:${p.symbol}`];
  let gainers = (movers.gainers || []).map((p) => trackPreOpenPick(p, "gainer", quoteFor(p), timeIst));
  let losers = (movers.losers || []).map((p) => trackPreOpenPick(p, "loser", quoteFor(p), timeIst));

  const tracked = [...gainers, ...losers].filter((r) => r.pathStatus);
  const pathCount = (s) => tracked.filter((r) => r.pathStatus === s).length;
  const pathCounts = {
    tracked: tracked.length,
    onPath: pathCount("ON_PATH"),
    reversing: pathCount("REVERSING"),
    choppy: pathCount("CHOPPY"),
  };
  const next = {
    ...movers,
    pathCheckedAt: new Date().toISOString(),
    pathCheckedAtIst: istTimeLabel(),
    pathCounts,
    scorecardSummary: `On Path: ${pathCounts.onPath}/${pathCounts.tracked} · Reversing: ${pathCounts.reversing}/${pathCounts.tracked}`,
  };

  if (grade) {
    gainers = gainers.map((p) => gradePreOpenPick(p, "gainer", quoteFor(p)));
    losers = losers.map((p) => gradePreOpenPick(p, "loser", quoteFor(p)));
    const graded = [...gainers, ...losers].filter((r) => r.outcomeCode !== "SKIPPED");
    const count = (code) => graded.filter((r) => r.outcomeCode === code).length;
    next.gradedAt = next.pathCheckedAt;
    next.gradedAtIst = next.pathCheckedAtIst;
    next.scorecard = { graded: graded.length, continued: count("CONTINUED"), reversed: count("REVERSED"), flat: count("FLAT") };
  }
  return { ...next, gainers, losers };
}

function preOpenScorecardLines(movers) {
  const s = movers.scorecard;
  const line = (r, i) => (r.outcomeCode === "SKIPPED"
    ? `${i + 1}. <b>${esc(r.symbol)}</b> · no close quote`
    : `${i + 1}. <b>${esc(r.symbol)}</b> ₹${fmtNum(r.preOpenPrice ?? r.price, 1)} → ₹${fmtNum(r.closePrice, 1)} · ${esc(r.outcome)}`);
  return [
    `📋 <b>9:11 AM PRE-OPEN SCORECARD</b> · ${s.continued}/${s.graded} continued · ${s.reversed} reversed · ${s.flat} flat`,
    "📈 <b>Gainers · CE 🟢</b>",
    ...(movers.gainers?.length ? movers.gainers.map(line) : ["—"]),
    "📉 <b>Losers · PE 🔴</b>",
    ...(movers.losers?.length ? movers.losers.map(line) : ["—"]),
  ];
}

/* ---------- Feed assembly ---------- */

function stripInternal(alert) {
  if (!alert) return alert;
  const { niftyInternal, bankniftyInternal, sensexInternal, ...rest } = alert;
  return {
    ...rest,
    nifty: niftyInternal || rest.nifty,
    banknifty: bankniftyInternal || rest.banknifty,
    sensex: sensexInternal || rest.sensex || null,
  };
}

// One run at a time: the 5-minute cron waits for an in-flight run, while an IN_TRADE_1M run is skipped
// if anything is already running, so SQLite writes and Kite API calls never overlap.
let feedRunChain = Promise.resolve();
let feedRunning = false;
let lastFeedRunAtMs = 0;

export function isFeedRunning() {
  return feedRunning;
}

export function lastFeedRunAt() {
  return lastFeedRunAtMs;
}

export function runUpdateFeed(options = {}) {
  if (options.reason === "IN_TRADE_1M" && feedRunning) {
    return Promise.resolve({ feed: null, result: { skipped: true, reason: "FEED_RUN_IN_PROGRESS" } });
  }
  const run = feedRunChain
    .catch(() => {})
    .then(async () => {
      feedRunning = true;
      try {
        return await runUpdateFeedOnce(options);
      } finally {
        feedRunning = false;
        lastFeedRunAtMs = Date.now();
      }
    });
  feedRunChain = run;
  return run;
}

async function runUpdateFeedOnce(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  // 1-minute in-trade runs only re-evaluate the option chain and signals; news, pre-open tracking and the
  // GitHub snapshot archive stay on the 5-minute cron.
  const inTrade = options.reason === "IN_TRADE_1M";
  const existing = readFeed();
  const news = inTrade ? (existing.news || []) : await fetchNews();
  const events = loadEvents();

  let fnoAlert = existing.fnoAlert || null;
  let fnoError = null;
  try {
    fnoAlert = await buildFnoAlert(existing);
  } catch (err) {
    fnoError = err;
    console.warn(`F&O snapshot skipped: ${err.message}`);
  }

  // Keep today's pre-open movers (9:11 AM cron) and 3:40 PM review all day; drop yesterday's so they
  // never display as current. Intraday runs track each pick's path; post-market runs also grade the close.
  const today = istDateString();
  let keepPreOpen = preOpenDate(existing.fnoAlert?.preOpenMovers) === today
    ? existing.fnoAlert.preOpenMovers
    : null;
  const runPhase = resolvePhase();
  if (keepPreOpen && !inTrade && (runPhase === "INTRADAY_5M" || runPhase === "POST_MARKET")) {
    try {
      keepPreOpen = await trackPreOpenMovers(keepPreOpen, { grade: runPhase === "POST_MARKET" });
    } catch (err) {
      console.warn(`Pre-open path tracking failed: ${err.message}`);
    }
  }
  const keepReview = existing.fnoAlert?.preOpenReview?.date === today ? existing.fnoAlert.preOpenReview : null;
  const fnoWithPreOpen = fnoAlert ? { ...fnoAlert } : null;
  if (fnoWithPreOpen) {
    if (keepPreOpen) fnoWithPreOpen.preOpenMovers = keepPreOpen;
    else delete fnoWithPreOpen.preOpenMovers;
    if (keepReview) fnoWithPreOpen.preOpenReview = keepReview;
    else delete fnoWithPreOpen.preOpenReview;
  }

  const output = {
    updatedAt: new Date().toISOString(),
    news: news.length ? news : (existing.news || []),
    events,
    fnoAlert: stripInternal(fnoWithPreOpen),
  };
  if (existing.nightlyPrep) output.nightlyPrep = existing.nightlyPrep;

  const feedJson = writeFeed(output);

  const result = {
    dryRun,
    reason: options.reason || null,
    updatedAt: output.updatedAt,
    newsCount: output.news.length,
    eventsCount: output.events.length,
    fno: Boolean(output.fnoAlert?.nifty),
    fnoError: fnoError ? fnoError.message : null,
    github: null,
    telegram: null,
  };

  const freshFno = Boolean(!fnoError && output.fnoAlert?.nifty);
  const phase = freshFno ? output.fnoAlert.phase : resolvePhase();
  let telegramSent = false;
  let skipReason = null;
  if (!freshFno) {
    skipReason = fnoError ? `FNO_ERROR: ${fnoError.message}` : "NO_FNO_DATA";
  } else {
    const nowMs = Date.now();
    const todayIst = istDateString();
    const nowTimeIst = istTimeLabel();
    const gate = readGate(todayIst);
    const decision = phase === "INTRADAY_5M" && !force
      ? evaluateGate(output.fnoAlert, gate, nowMs)
      : { send: true, reason: force ? "FORCED" : phase, banners: [], slBreachedKeys: [], exitEvents: [] };

    if (!dryRun) {
      // 1. Update MFE, entry trigger activation, and milestone alerts for any currently open signals
      const milestoneMessages = [];
      for (const [key] of GATE_INDICES) {
        const d = output.fnoAlert?.[key];
        if (!d?.spot) continue;
        const side = d?.bias?.side;
        const activeBias = gate[key]?.activeSignal?.bias;
        const edgeAligned = Boolean((side === "CE" || side === "PE") && (!activeBias || side === activeBias));
        const milestone = updateOpenSignalTick({
          indexName: key,
          timeIst: nowTimeIst,
          spot: d.spot,
          edgeAligned,
        });
        if (milestone?.message && phase === "INTRADAY_5M") {
          milestoneMessages.push(esc(milestone.message));
        }
      }
      if (milestoneMessages.length) {
        try {
          await sendTelegramMessages(milestoneMessages);
          result.milestoneAlerts = milestoneMessages;
        } catch (err) {
          console.warn(`Milestone Telegram alert failed: ${err.message}`);
        }
      }
      // 2. Close signals triggered by Reversal, Momentum Lost, or Hard SL Breach
      for (const ev of decision.exitEvents || []) {
        const closed = onSignalClosed({ index: ev.key, timeIst: nowTimeIst, exitReason: ev.exitReason, exitSpot: ev.spot });
        if (closed) decision.banners.push(esc(formatClosedSignalLine(closed)));
      }
      // 3. Auto-close any remaining open signals at/after 15:25 IST
      if (istMinutes() >= 15 * 60 + 25) {
        const spotsByIndex = {
          NIFTY: output.fnoAlert?.nifty?.spot,
          "BANK NIFTY": output.fnoAlert?.banknifty?.spot,
          SENSEX: output.fnoAlert?.sensex?.spot,
        };
        const eodClosed = closeOpenSignalsAtEod({ timeIst: nowTimeIst, spotsByIndex });
        for (const c of eodClosed) {
          decision.banners.push(esc(formatClosedSignalLine(c)));
        }
        if (eodClosed.length && !decision.send) {
          decision.send = true;
          decision.reason = "EOD_SESSION_CLOSE";
        }
      } else {
        // 4. Open/track any active CE or PE signals (unless SL just breached)
        const slSet = new Set(decision.slBreachedKeys || []);
        for (const [key] of GATE_INDICES) {
          const d = output.fnoAlert?.[key];
          const side = d?.bias?.side;
          if ((side === "CE" || side === "PE") && !slSet.has(key)) {
            onSignalTriggered({
              dateIst: todayIst,
              timeIst: nowTimeIst,
              index: key,
              bias: side,
              strike: d.bias.suggestedStrike,
              spot: d.spot,
              entryTrigger: parseHardStopLoss(d.bias.entryTrigger),
              targetZone: d.bias.targetZone,
              hardStopLoss: parseHardStopLoss(d.bias.stopLoss),
            });
          }
        }
      }
    }

    result.telegramGate = decision;
    if (dryRun) {
      skipReason = "DRY_RUN";
    } else if (!decision.send) {
      skipReason = decision.reason;
      result.telegram = { skipped: true, reason: decision.reason };
      console.log(`[TELEGRAM SKIPPED: NEUTRAL / COOLDOWN — saved to intraday-history.json] reason=${decision.reason}`);
    } else {
      try {
        result.telegram = await sendTelegramMessages(buildTelegramMessages(output, decision.banners));
        telegramSent = true;
        markGateSent(gate, output.fnoAlert, nowMs, decision);
        writeGate(gate);
      } catch (err) {
        result.telegram = { error: err.message };
        skipReason = `TELEGRAM_ERROR: ${err.message}`;
        console.warn(`Telegram alert failed: ${err.message}`);
      }
    }
  }

  if (!dryRun && !inTrade) {
    const alert = freshFno ? output.fnoAlert : null;
    try {
      result.history = await appendIntradayHistory({
        timestampIst: istTimeLabel(),
        dateIst: istDateString(),
        at: output.updatedAt,
        phase,
        vix: alert?.indiaVix ?? null,
        heavyweights: alert?.heavyweights?.total
          ? { green: alert.heavyweights.green, total: alert.heavyweights.total }
          : null,
        nifty: indexRecord(alert?.nifty),
        banknifty: indexRecord(alert?.banknifty),
        sensex: indexRecord(alert?.sensex),
        telegramSent,
        skipReason,
      });
    } catch (err) {
      result.history = { error: err.message };
      console.warn(`Intraday history save failed: ${err.message}`);
    }
  }

  if (!dryRun && !inTrade && process.env.GITHUB_ACTIONS !== "true") {
    try {
      result.github = await commitFeedToGithub(feedJson);
    } catch (err) {
      result.github = { error: err.message };
      console.warn(`GitHub sync failed: ${err.message}`);
    }
  }

  return { feed: output, result };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dryRun = process.argv.includes("--dry-run");
  const force = process.argv.includes("--force");
  if (!dryRun && !force && !isWithinAlertWindow()) {
    console.log(`Outside ${ALERT_WINDOW_LABEL} alert window (${istTimeLabel()}); skipping. Use --force to run anyway.`);
    process.exit(0);
  }
  runUpdateFeed({ dryRun, force })
    .then(({ feed, result }) => {
      if (dryRun && result.fno) {
        buildTelegramMessages(feed).forEach((msg, idx) => {
          console.log(`--- Telegram message ${idx + 1} preview (not sent) ---`);
          console.log(msg);
        });
        console.log("-----------------------------------");
      }
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
