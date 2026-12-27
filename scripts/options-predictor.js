import { inflateRawSync } from "node:zlib";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { contractsForExpiry, fetchQuotes, loadInstruments, nearestExpiry } from "./kite-data.js";
import { INDEX_CONFIG } from "./index-config.js";
import {
  getDb,
  hasOptionBhavcopyForDate,
  iterateSignalRows,
  readDailyCandles,
  readOptionBhavcopyChain,
  readOptionBhavcopyExpiries,
  readOptionDailyLevels,
  readSnapshots,
  upsertOptionBhavcopyRows,
  upsertOptionDailyLevel,
} from "./db.js";
import { predictNextDay } from "./predict-next-day.js";

const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const VIX_SYMBOL = "NSE:INDIA VIX";
const VIX_TOKEN = 264969;
const HIST_GAP_MS = 350;
const SESSION_CLOSE_MINS = 15 * 60 + 30;
const AFTERNOON_CUTOFF_MINS = 12 * 60 + 30;
const CACHE_TTL_MS = 15 * 1000;
const BHAV_RETRY_MS = 30 * 60 * 1000;
const BHAV_TIMEOUT_MS = 30000;
const NSE_FO_BHAV_BASE = "https://nsearchives.nseindia.com/content/fo";
const BSE_FO_BHAV_BASE = "https://www.bseindia.com/download/Bhavcopy/Derivative";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const OPTION_PREDICTOR_INDICES = {
  NIFTY: { key: "NIFTY", label: "NIFTY 50", name: "NIFTY", token: 256265, feedKey: "nifty", signalName: "NIFTY", ...INDEX_CONFIG.NIFTY },
  BANKNIFTY: { key: "BANKNIFTY", label: "BANK NIFTY", name: "BANKNIFTY", token: 260105, feedKey: "banknifty", signalName: "BANK NIFTY", ...INDEX_CONFIG.BANKNIFTY },
  SENSEX: { key: "SENSEX", label: "SENSEX", name: "SENSEX", token: 265, feedKey: "sensex", signalName: "SENSEX", ...INDEX_CONFIG.SENSEX },
};

const DELTA_BY_BUCKET = {
  ITM_DEEP: 0.72,
  ITM_1: 0.62,
  ATM: 0.50,
  OTM_1: 0.36,
  OTM_2: 0.24,
};

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeOptionIndex(raw) {
  const clean = String(raw || "NIFTY").toUpperCase().replace(/[^A-Z]/g, "");
  if (clean === "NIFTY" || clean === "NIFTY50") return "NIFTY";
  if (clean === "BANKNIFTY" || clean === "NIFTYBANK" || clean === "BNF") return "BANKNIFTY";
  if (clean === "SENSEX" || clean === "BSESENSEX") return "SENSEX";
  return null;
}

function istMinutes(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date).map((p) => [p.type, Number(p.value)]));
  return parts.hour * 60 + parts.minute;
}

function shiftIsoDate(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ---------- Option daily candles (cached in SQLite option_daily_levels) ---------- */

async function fetchOptionDailyCandles(session, token, today) {
  const fromIso = shiftIsoDate(today, -10);
  const url = `${KITE_HIST_BASE}/${token}/day?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(today)}`;
  const res = await fetch(url, { headers: getKiteAuthHeaders(session) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.status !== "success") {
    throw new Error(body?.message || `Historical day fetch failed (${res.status})`);
  }
  return (body.data?.candles || [])
    .map((c) => ({
      date: String(c[0]).slice(0, 10),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
    }))
    .filter((c) => c.high > 0 && c.low > 0)
    .slice(-2);
}

function pickPriorCompletedCandle(candles, today, now) {
  if (!candles.length) return null;
  const beforeClose = istMinutes(now) < SESSION_CLOSE_MINS;
  if (beforeClose) {
    const prior = candles.filter((c) => c.date < today);
    if (prior.length) return prior[prior.length - 1];
  }
  return candles[candles.length - 1];
}

async function loadOptionPdhPdl(session, contracts, today, { refresh = false, now = new Date() } = {}) {
  const tokens = contracts.map((c) => Number(c.instrument_token)).filter(Number.isFinite);
  const cached = refresh ? new Map() : readOptionDailyLevels(today, tokens);
  const levels = new Map();
  let fetchedCount = 0;

  for (const contract of contracts) {
    const token = Number(contract.instrument_token);
    const hit = cached.get(token);
    if (hit && hit.pdh > 0 && hit.pdl > 0) {
      levels.set(token, { ...hit, source: "historical_cache" });
      continue;
    }
    if (fetchedCount > 0) await sleep(HIST_GAP_MS);
    fetchedCount += 1;
    try {
      const candles = await fetchOptionDailyCandles(session, token, today);
      const prior = pickPriorCompletedCandle(candles, today, now);
      if (prior) {
        const entry = {
          dateIst: today,
          token,
          tradingsymbol: contract.tradingsymbol,
          pdh: prior.high,
          pdl: prior.low,
          prevClose: prior.close,
          prevDate: prior.date,
        };
        upsertOptionDailyLevel(entry);
        levels.set(token, { ...entry, source: "historical" });
      }
    } catch (err) {
      console.warn(`Option daily level fetch failed for ${contract.tradingsymbol}: ${err.message}`);
    }
  }
  return levels;
}

/* ---------- Moneyness classification ---------- */

function classifyMoneyness(strike, atm, step, side) {
  const signedSteps = side === "PE"
    ? Math.round((strike - atm) / step)
    : Math.round((atm - strike) / step);
  if (signedSteps === 0) return { label: "ATM", shortType: "ATM", bucket: "ATM", delta: DELTA_BY_BUCKET.ATM, stepsFromAtm: 0 };
  if (signedSteps === 1) return { label: "1-Step ITM", shortType: "ITM", bucket: "ITM_1", delta: DELTA_BY_BUCKET.ITM_1, stepsFromAtm: 1 };
  if (signedSteps >= 2) return { label: `${signedSteps}-Step ITM`, shortType: "ITM", bucket: "ITM_DEEP", delta: DELTA_BY_BUCKET.ITM_DEEP, stepsFromAtm: signedSteps };
  if (signedSteps === -1) return { label: "1-Step OTM", shortType: "OTM", bucket: "OTM_1", delta: DELTA_BY_BUCKET.OTM_1, stepsFromAtm: -1 };
  return { label: `${Math.abs(signedSteps)}-Step OTM`, shortType: "OTM", bucket: "OTM_2", delta: DELTA_BY_BUCKET.OTM_2, stepsFromAtm: signedSteps };
}

/* ---------- Historical 4-Edge Responsiveness from SQLite ---------- */

function parseSignalStrike(strikeText) {
  const m = String(strikeText || "").replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(CE|PE)/i);
  if (!m) return null;
  return { strike: Number(m[1]), side: m[2].toUpperCase() };
}

function summarizePayoffs(values, source) {
  if (!values.length) return { avgPayoff: null, samples: 0, winRatePct: null, source: "none" };
  const sum = values.reduce((a, b) => a + b, 0);
  const wins = values.filter((v) => v > 0).length;
  return {
    avgPayoff: round1(sum / values.length),
    samples: values.length,
    winRatePct: round1((wins / values.length) * 100),
    source,
  };
}

function computeFourEdgeResponsiveness(cfg) {
  const byBucketFromSignals = { ITM_1: [], ITM_DEEP: [], ATM: [], OTM: [] };
  if (getDb()) {
    const signals = iterateSignalRows({ index: cfg.signalName }) || [];
    for (const row of signals) {
      if (row.status !== "CLOSED") continue;
      const parsed = parseSignalStrike(row.strike);
      const spot = Number(row.spot_at_alert);
      if (!parsed || !(spot > 0)) continue;
      const atm = Math.round(spot / cfg.strikeStep) * cfg.strikeStep;
      const m = classifyMoneyness(parsed.strike, atm, cfg.strikeStep, parsed.side);
      const payoff = Number.isFinite(Number(row.captured_option_pts))
        ? Number(row.captured_option_pts)
        : Number.isFinite(Number(row.captured_index_pts))
          ? Number(row.captured_index_pts) * m.delta
          : null;
      if (payoff === null) continue;
      const key = m.bucket === "OTM_1" || m.bucket === "OTM_2" ? "OTM" : m.bucket;
      byBucketFromSignals[key].push(payoff);
    }
  }

  // Fallback / supplement from stored intraday_snapshots 3/4 and 4/4 4-Edge triggers.
  const byBucketFromSnapshots = { ITM_1: [], ITM_DEEP: [], ATM: [], OTM: [] };
  const snapshots = readSnapshots() || [];
  const byDate = new Map();
  for (const s of snapshots) {
    if (!s?.dateIst || !s?.[cfg.feedKey]?.spot) continue;
    if (!byDate.has(s.dateIst)) byDate.set(s.dateIst, []);
    byDate.get(s.dateIst).push(s);
  }
  for (const daySnaps of byDate.values()) {
    const spots = daySnaps.map((s) => Number(s[cfg.feedKey]?.spot) || 0).filter((v) => v > 0);
    if (spots.length < 3 || Math.max(...spots) === Math.min(...spots)) continue; // skip flat/holiday replays

    let lastTriggerIdx = -10;
    let lastSide = null;
    for (let i = 0; i < daySnaps.length - 1; i += 1) {
      const x = daySnaps[i][cfg.feedKey];
      const sc = x?.score || {};
      const edgeScore = Math.max(Number(sc.bull) || 0, Number(sc.bear) || 0);
      const side = x?.bias;
      if (edgeScore < 3 || (side !== "CE" && side !== "PE")) continue;
      if (side === lastSide && i - lastTriggerIdx < 6) continue;
      lastTriggerIdx = i;
      lastSide = side;

      const entrySpot = Number(x.spot);
      if (!(entrySpot > 0)) continue;
      let exitIdx = Math.min(daySnaps.length - 1, i + 6);
      for (let j = i + 1; j <= exitIdx; j += 1) {
        const nextSide = daySnaps[j][cfg.feedKey]?.bias;
        if (nextSide && nextSide !== side) {
          exitIdx = j;
          break;
        }
      }
      const exitSnap = daySnaps[exitIdx][cfg.feedKey];
      const exitSpot = Number(exitSnap?.spot);
      if (!(exitSpot > 0)) continue;
      const dirMove = side === "CE" ? exitSpot - entrySpot : entrySpot - exitSpot;

      // Use actual suggestedPremium delta when the same strike is tracked at entry & exit.
      let actualBucket = null;
      let actualPremDelta = null;
      const entryPrem = Number(x.suggestedPremium);
      const exitPrem = Number(exitSnap?.suggestedPremium);
      if (x.suggestedStrike && x.suggestedStrike === exitSnap?.suggestedStrike && entryPrem > 0 && exitPrem > 0) {
        const parsed = parseSignalStrike(x.suggestedStrike);
        if (parsed) {
          const atm = Math.round(entrySpot / cfg.strikeStep) * cfg.strikeStep;
          const m = classifyMoneyness(parsed.strike, atm, cfg.strikeStep, parsed.side);
          actualBucket = m.bucket === "OTM_1" || m.bucket === "OTM_2" ? "OTM" : m.bucket;
          actualPremDelta = exitPrem - entryPrem;
        }
      }

      byBucketFromSnapshots.ITM_DEEP.push(actualBucket === "ITM_DEEP" ? actualPremDelta : dirMove * DELTA_BY_BUCKET.ITM_DEEP);
      byBucketFromSnapshots.ITM_1.push(actualBucket === "ITM_1" ? actualPremDelta : dirMove * DELTA_BY_BUCKET.ITM_1);
      byBucketFromSnapshots.ATM.push(actualBucket === "ATM" ? actualPremDelta : dirMove * DELTA_BY_BUCKET.ATM);
      byBucketFromSnapshots.OTM.push(actualBucket === "OTM" ? actualPremDelta : dirMove * 0.32 - 2);
    }
  }

  const out = {};
  for (const key of ["ITM_DEEP", "ITM_1", "ATM", "OTM"]) {
    out[key] = byBucketFromSignals[key].length
      ? summarizePayoffs(byBucketFromSignals[key], "bias_signals")
      : summarizePayoffs(byBucketFromSnapshots[key], "intraday_snapshots");
  }
  return out;
}

/* ---------- Opening OI lookup from stored intraday_snapshots ---------- */

function openingOiMapForDate(dateIst, feedKey) {
  if (!dateIst) return null;
  const snaps = readSnapshots({ date: dateIst }) || [];
  for (const s of snaps) {
    const oiMap = s?.[feedKey]?.oiMap;
    if (oiMap && Object.keys(oiMap).length) return oiMap;
  }
  return null;
}

function computeOiDeltaPct(quote, openOi) {
  const oi = Number(quote?.oi) || 0;
  if (!(oi > 0)) return { oiDeltaPct: 0, oiSource: "none" };
  if (openOi > 0) {
    return { oiDeltaPct: round2(((oi - openOi) / openOi) * 100), oiSource: "snapshot_open" };
  }
  const hi = Number(quote?.oi_day_high) || 0;
  const lo = Number(quote?.oi_day_low) || 0;
  if (hi > 0 && lo > 0 && hi > lo) {
    const nearerLow = (oi - lo) < (hi - oi);
    const pct = nearerLow ? ((oi - hi) / hi) * 100 : ((oi - lo) / lo) * 100;
    return { oiDeltaPct: round2(pct), oiSource: "oi_day_range" };
  }
  if (hi > 0 && oi < hi) return { oiDeltaPct: round2(((oi - hi) / hi) * 100), oiSource: "oi_day_high" };
  if (lo > 0 && oi > lo) return { oiDeltaPct: round2(((oi - lo) / lo) * 100), oiSource: "oi_day_low" };
  return { oiDeltaPct: 0, oiSource: "none" };
}

/* ---------- 4-Pillar Strike Edge Scoring ---------- */

function classifyBadge(score) {
  if (score >= 75) return { badge: "🏆 PRIME STRIKE", badgeTone: "prime" };
  if (score >= 55) return { badge: "⚡ WATCH BREAKOUT", badgeTone: "watch" };
  return { badge: "⚠️ TRAP / LOW EDGE", badgeTone: "trap" };
}

function scoreCandidate({
  contract, quote, dailyLevel, spot, atm, step, pdh, pdl,
  openOiMap, oiDeltaOverride = null, responsiveness, lateOrExpiry,
}) {
  const strike = Number(contract.strike);
  const side = contract.instrument_type; // "PE" | "CE"
  const token = Number(contract.instrument_token);
  const moneyness = classifyMoneyness(strike, atm, step, side);

  const ltp = Number(quote?.last_price) || 0;
  const ohlc = quote?.ohlc || {};
  const open = Number(ohlc.open) || ltp;
  const dayHigh = Number(ohlc.high) || ltp;
  const dayLow = Number(ohlc.low) || ltp;
  const prevClose = Number(ohlc.close) || Number(dailyLevel?.prevClose) || ltp;
  const changePct = prevClose > 0 ? round2(((ltp - prevClose) / prevClose) * 100) : 0;

  // Pillar 1 — Option Chart PDH / PDL Structure (0–30 pts)
  const optionPdh = Number(dailyLevel?.pdh) > 0 ? round1(Number(dailyLevel.pdh)) : round1(dayHigh);
  const optionPdl = Number(dailyLevel?.pdl) > 0 ? round1(Number(dailyLevel.pdl)) : round1(dayLow);
  const levelSource = Number(dailyLevel?.pdh) > 0 ? dailyLevel.source : "quote_ohlc";

  let p1Pts = 14;
  let chartStatus = "⚖️ Inside Option Range";
  if (optionPdh > 0 && ltp > optionPdh) {
    p1Pts = 30;
    chartStatus = "🚀 Above Option PDH";
  } else if (optionPdh > 0 && ltp >= optionPdh * 0.90) {
    p1Pts = 22;
    chartStatus = "⚡ Testing Option PDH";
  } else if (optionPdl > 0 && ltp <= optionPdl) {
    p1Pts = 5;
    chartStatus = "🔻 Below Option PDL";
  }
  const optionBreakoutPrice = optionPdh > 0 ? +(optionPdh + 1).toFixed(1) : +(ltp + 1).toFixed(1);
  const optionStopLossPrice = +(Math.max(optionPdl, ltp * 0.78)).toFixed(1);

  // Pillar 2 — Strike Writer Trap & Panic Trigger (0–30 pts)
  const oi = Number(quote?.oi) || 0;
  const snapOpenOi = Number(openOiMap?.[String(strike)]?.[side.toLowerCase()]) || 0;
  const { oiDeltaPct, oiSource } = oiDeltaOverride ?? computeOiDeltaPct(quote, snapOpenOi);
  const writerBreakeven = side === "PE" ? round1(strike - ltp) : round1(strike + ltp);

  const panicSpot = side === "PE"
    ? (pdl > 0 ? Math.min(writerBreakeven, pdl) : writerBreakeven)
    : (pdh > 0 ? Math.max(writerBreakeven, pdh) : writerBreakeven);
  const adverseSpotMove = side === "PE" ? Math.max(0, spot - panicSpot) : Math.max(0, panicSpot - spot);
  const intrinsicAtPanic = side === "PE" ? Math.max(0, strike - panicSpot) : Math.max(0, panicSpot - strike);
  const panicOptionPrice = round1(Math.max(ltp + adverseSpotMove * moneyness.delta, intrinsicAtPanic));

  let p2Pts = 18;
  let writerStatus = "⚖️ Balanced OI";
  if (oiDeltaPct <= -3 && ltp >= open) {
    p2Pts = 30;
    writerStatus = "🔥 Writers Trapped (-OI)";
  } else if (oiDeltaPct >= 10) {
    p2Pts = 8;
    writerStatus = "🧱 Heavy Writing (+OI)";
  }

  // Pillar 3 — Option Order-Book & Vol/OI Surge (0–20 pts)
  const bestBid = Number(quote?.depth?.buy?.[0]?.price) || 0;
  const bestAsk = Number(quote?.depth?.sell?.[0]?.price) || 0;
  const buyQty = Number(quote?.buy_quantity) || 0;
  const sellQty = Number(quote?.sell_quantity) || 0;
  const volume = Number(quote?.volume) || 0;
  const spreadPct = ltp > 0 && bestBid > 0 && bestAsk > bestBid
    ? +(((bestAsk - bestBid) / ltp) * 100).toFixed(2)
    : 0;
  const depthRatio = sellQty > 0 ? +(buyQty / sellQty).toFixed(2) : 1;
  const volToOi = oi > 0 ? +(volume / oi).toFixed(2) : 0;

  const spreadPts = spreadPct <= 1.0 ? 10 : spreadPct <= 1.8 ? 5 : 0;
  const flowPts = (depthRatio >= 1.25 || volToOi >= 1.2) ? 10 : depthRatio >= 0.95 ? 5 : 0;
  const p3Pts = spreadPts + flowPts;

  // Pillar 4 — 4-Edge Responsiveness & Time-Window Fit (0–20 pts)
  let p4Pts = lateOrExpiry ? 5 : 10; // OTM
  if (moneyness.bucket === "ITM_1") p4Pts = lateOrExpiry ? 20 : 17;
  else if (moneyness.bucket === "ATM") p4Pts = lateOrExpiry ? 14 : 19;
  else if (moneyness.bucket === "ITM_DEEP") p4Pts = lateOrExpiry ? 16 : 14;

  const respKey = moneyness.bucket === "OTM_1" || moneyness.bucket === "OTM_2" ? "OTM" : moneyness.bucket;
  const histResp = responsiveness[respKey] || { avgPayoff: null, samples: 0, winRatePct: null, source: "none" };

  const strikeEdgeScore = Math.max(0, Math.min(100, p1Pts + p2Pts + p3Pts + p4Pts));
  const { badge, badgeTone } = classifyBadge(strikeEdgeScore);

  return {
    strike,
    side,
    token,
    tradingsymbol: contract.tradingsymbol,
    lotSize: Number(contract.lot_size) || 0,
    expiry: contract.expiry,
    displayName: `${contract.name} ${strike.toLocaleString("en-IN")} ${side}`,
    moneyness: moneyness.label,
    shortType: moneyness.shortType,
    moneynessBucket: moneyness.bucket,
    stepsFromAtm: moneyness.stepsFromAtm,
    ltp: round2(ltp),
    open: round2(open),
    dayHigh: round2(dayHigh),
    dayLow: round2(dayLow),
    prevClose: round2(prevClose),
    changePct,
    optionPdh,
    optionPdl,
    optionPrevDate: dailyLevel?.prevDate || null,
    levelSource,
    optionBreakoutPrice,
    optionStopLossPrice,
    chartStatus,
    oi,
    oiDeltaPct,
    oiSource,
    writerBreakeven,
    panicSpot: round1(panicSpot),
    panicOptionPrice,
    writerStatus,
    bestBid: round2(bestBid),
    bestAsk: round2(bestAsk),
    buyQty,
    sellQty,
    volume,
    spreadPct,
    depthRatio,
    volToOi,
    avgPayoffPerSignal: histResp.avgPayoff,
    payoffSamples: histResp.samples,
    payoffWinRatePct: histResp.winRatePct,
    payoffSource: histResp.source,
    pillars: {
      chart: p1Pts,
      writerTrap: p2Pts,
      orderFlow: p3Pts,
      responsiveness: p4Pts,
      spreadPts,
      flowPts,
    },
    strikeEdgeScore,
    badge,
    badgeTone,
  };
}

function rankStrikes(rows) {
  return [...rows]
    .sort((a, b) => (
      b.strikeEdgeScore - a.strikeEdgeScore
      || (b.pillars.chart + b.pillars.writerTrap) - (a.pillars.chart + a.pillars.writerTrap)
      || Math.abs(a.stepsFromAtm) - Math.abs(b.stepsFromAtm)
    ))
    .map((row, idx) => ({ ...row, rank: idx + 1 }));
}

/* ---------- Public Entry Point ---------- */

const responseCache = new Map();

export async function getOptionsPredictorData({ index = "NIFTY", date = null, refresh = false, now = new Date() } = {}) {
  const key = normalizeOptionIndex(index);
  if (!key) throw new Error("index must be NIFTY, BANKNIFTY or SENSEX");
  const cfg = OPTION_PREDICTOR_INDICES[key];

  if (date && date !== "live") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD");
    return getOptionsPredictorReplay({ index: key, targetDate: date, refresh, now });
  }

  const cached = responseCache.get(key);
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.data;
  }

  const today = istDateString(now);
  const [pred, session] = await Promise.all([
    predictNextDay({ refresh: false, now }),
    getKiteSession(),
  ]);

  const idxPred = pred?.indices?.[key];
  if (!idxPred || idxPred.error) {
    throw new Error(idxPred?.error || `15-Day Predictor data unavailable for ${key}`);
  }

  // Live/last spot and VIX quote
  let spotQuotes = {};
  try {
    spotQuotes = await fetchQuotes(session, [cfg.spotKey, VIX_SYMBOL]);
  } catch (err) {
    console.warn(`Options predictor spot quote failed (${key}): ${err.message}`);
  }
  const spotQuote = spotQuotes[cfg.spotKey];
  const vixQuote = spotQuotes[VIX_SYMBOL];
  const spot = Number(spotQuote?.last_price) > 0 ? Number(spotQuote.last_price) : Number(idxPred.close);
  const vix = Number(vixQuote?.last_price) > 0 ? round2(Number(vixQuote.last_price)) : (pred.vix?.value ?? null);

  const instruments = await loadInstruments(session, cfg.exchange);
  const expiry = nearestExpiry(instruments, cfg.name, today);
  if (!expiry) throw new Error(`No active ${cfg.name} expiry found in ${cfg.exchange} instruments`);

  const contracts = contractsForExpiry(instruments, cfg.name, expiry);
  const step = cfg.strikeStep;
  const atm = Math.round(spot / step) * step;
  const targetStrikes = [-2, -1, 0, 1, 2].map((offset) => atm + offset * step);
  const strikeSet = new Set(targetStrikes);

  const candidates = contracts.filter((c) => strikeSet.has(Number(c.strike)));
  if (!candidates.length) {
    throw new Error(`No ${cfg.name} option contracts found around ATM ${atm} for expiry ${expiry}`);
  }

  const quoteKeys = candidates.map((c) => `${cfg.exchange}:${c.tradingsymbol}`);
  const optionQuotes = await fetchQuotes(session, quoteKeys);

  // Load prior-day option high/low from cache or Kite Historical API (350ms spaced)
  const dailyLevels = await loadOptionPdhPdl(session, candidates, today, { refresh, now });

  // Opening OI baseline from intraday_snapshots (today if live, else last completed session)
  const openOiMap = openingOiMapForDate(today, cfg.feedKey)
    || openingOiMapForDate(pred.lastCompletedSession, cfg.feedKey);

  const responsiveness = computeFourEdgeResponsiveness(cfg);

  const mins = istMinutes(now);
  const isExpiryDay = expiry === today;
  const isAfter1230 = mins >= AFTERNOON_CUTOFF_MINS;
  const lateOrExpiry = isAfter1230 || isExpiryDay;
  const timeWindowLabel = isExpiryDay
    ? "Expiry Day (1-Step ITM Favored)"
    : isAfter1230
      ? "Afternoon ≥12:30 IST (1-Step ITM Favored)"
      : "Morning <12:30 IST (ATM Favored)";

  const scored = candidates.map((contract) => scoreCandidate({
    contract,
    quote: optionQuotes[`${cfg.exchange}:${contract.tradingsymbol}`] || {},
    dailyLevel: dailyLevels.get(Number(contract.instrument_token)) || null,
    spot,
    atm,
    step,
    pdh: idxPred.pdh,
    pdl: idxPred.pdl,
    openOiMap,
    responsiveness,
    lateOrExpiry,
  }));

  const puts = rankStrikes(scored.filter((r) => r.side === "PE"));
  const calls = rankStrikes(scored.filter((r) => r.side === "CE"));

  let alignedSide = "BOTH";
  let topPicks = [];
  if (idxPred.bias === "BEARISH") {
    alignedSide = "PE";
    if (puts[0]) topPicks = [puts[0]];
  } else if (idxPred.bias === "BULLISH") {
    alignedSide = "CE";
    if (calls[0]) topPicks = [calls[0]];
  } else {
    alignedSide = "BOTH";
    topPicks = [puts[0], calls[0]].filter(Boolean);
  }

  const result = {
    ok: true,
    generatedAt: now.toISOString(),
    index: key,
    label: cfg.label,
    exchange: cfg.exchange,
    strikeStep: step,
    expiry,
    isExpiryDay,
    timeWindowLabel,
    lateOrExpiry,
    spot: round2(spot),
    atm,
    vix,
    nextSessionDate: pred.nextSessionDate,
    nextSessionLabel: pred.nextSessionLabel,
    regime: {
      bias: idxPred.bias,
      biasLabel: idxPred.biasLabel,
      tone: idxPred.tone,
      score: idxPred.score,
      action: idxPred.action,
      basedOn: idxPred.basedOn,
      close: idxPred.close,
      pdh: idxPred.pdh,
      pdl: idxPred.pdl,
      atr15: idxPred.atr15,
      expectedUpside: idxPred.expectedUpside,
      expectedDownside: idxPred.expectedDownside,
    },
    alignedSide,
    topPick: topPicks[0] || null,
    topPicks,
    responsiveness,
    puts,
    calls,
    replay: null,
    availableDates: [...(idxPred.backtest || [])].map((r) => r.date).reverse(),
  };

  responseCache.set(key, { at: Date.now(), data: result });
  return result;
}

/* ---------- Historical NSE & BSE UDiFF Bhavcopy Cache + Walk-Forward Backtest ---------- */

function unzipFirstCsv(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!name.toLowerCase().endsWith(".csv")) continue;
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) return data.toString("utf8");
    if (method === 8) return inflateRawSync(data).toString("utf8");
    throw new Error(`unsupported zip compression method ${method}`);
  }
  throw new Error("no CSV inside bhavcopy zip");
}

function parseUdiffOptionRows(csv, dateIst, targetSymbols) {
  const lines = csv.split(/\r?\n/);
  const header = lines[0].replace(/^\uFEFF/, "").split(",").map((h) => h.trim());
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const c of ["FinInstrmTp", "TckrSymb", "XpryDt", "StrkPric", "OptnTp", "OpnPric", "HghPric", "LwPric", "ClsPric", "OpnIntrst"]) {
    if (col[c] === undefined) throw new Error(`UDiFF bhavcopy missing column ${c}`);
  }
  const bySymbol = Object.fromEntries(targetSymbols.map((s) => [s, []]));
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const f = lines[i].split(",");
    if (f[col.FinInstrmTp] !== "IDO") continue;
    const symbol = f[col.TckrSymb];
    const bucket = bySymbol[symbol];
    if (!bucket) continue;
    const expiry = f[col.XpryDt];
    if (!expiry || expiry < dateIst) continue;
    const optType = f[col.OptnTp];
    if (optType !== "CE" && optType !== "PE") continue;
    const strike = Number(f[col.StrkPric]);
    if (!(strike > 0)) continue;
    const open = Number(f[col.OpnPric]) || 0;
    const high = Number(f[col.HghPric]) || 0;
    const low = Number(f[col.LwPric]) || 0;
    const rawClose = Number(f[col.ClsPric]) || 0;
    const last = Number(f[col.LastPric]) || 0;
    const underlying = Number(f[col.UndrlygPric]) || 0;
    // BSE puts the underlying spot price into ClsPric on expiry day; use LastPric (or intrinsic) instead.
    let close = rawClose || last;
    if (expiry === dateIst && underlying > 0 && (Math.abs(rawClose - underlying) < 1 || (high > 0 && rawClose > high * 2))) {
      const intrinsic = optType === "PE" ? Math.max(0.05, strike - underlying) : Math.max(0.05, underlying - strike);
      close = last > 0 ? last : round2(intrinsic);
    }
    bucket.push({
      dateIst,
      symbol,
      expiry,
      strike,
      optType,
      tradingsymbol: f[col.FinInstrmNm] || `${symbol}${expiry.replaceAll("-", "")}${strike}${optType}`,
      open,
      high,
      low,
      close,
      prevClose: Number(f[col.PrvsClsgPric]) || 0,
      underlying,
      oi: Number(f[col.OpnIntrst]) || 0,
      oiChange: Number(f[col.ChngInOpnIntrst]) || 0,
      volume: Number(f[col.TtlTradgVol]) || 0,
    });
  }

  // Keep only the nearest 2 expiries per symbol so both current & next-session rollover chains are available.
  const kept = [];
  for (const rows of Object.values(bySymbol)) {
    const expiries = [...new Set(rows.map((r) => r.expiry))].sort().slice(0, 2);
    const keepSet = new Set(expiries);
    for (const r of rows) if (keepSet.has(r.expiry)) kept.push(r);
  }
  return kept;
}

async function fetchAndStoreBhavcopy(exchange, dateIst) {
  const ymd = String(dateIst).replaceAll("-", "");
  if (exchange === "NFO") {
    const res = await fetch(`${NSE_FO_BHAV_BASE}/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip`, {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/zip,*/*", Referer: "https://www.nseindia.com/" },
      signal: AbortSignal.timeout(BHAV_TIMEOUT_MS),
    });
    if (res.status === 404) return 0;
    if (!res.ok) throw new Error(`NSE F&O bhavcopy ${dateIst}: HTTP ${res.status}`);
    const csv = unzipFirstCsv(Buffer.from(await res.arrayBuffer()));
    const rows = parseUdiffOptionRows(csv, dateIst, ["NIFTY", "BANKNIFTY"]);
    return upsertOptionBhavcopyRows(rows);
  }

  // BFO (SENSEX) — BSE publishes plain .CSV under the same UDiFF schema (.csv.zip returns an HTML soft-404).
  const bseHeaders = { "User-Agent": BROWSER_UA, Accept: "text/csv,*/*", Referer: "https://www.bseindia.com/" };
  const rawRes = await fetch(`${BSE_FO_BHAV_BASE}/BhavCopy_BSE_FO_0_0_0_${ymd}_F_0000.CSV`, {
    headers: bseHeaders,
    signal: AbortSignal.timeout(BHAV_TIMEOUT_MS),
  });
  if (rawRes.status === 404) return 0;
  if (!rawRes.ok) throw new Error(`BSE F&O bhavcopy ${dateIst}: HTTP ${rawRes.status}`);
  const csv = (await rawRes.text()).replace(/^\uFEFF/, "");
  if (!csv.startsWith("TradDt,")) return 0;
  const rows = parseUdiffOptionRows(csv, dateIst, ["SENSEX"]);
  return upsertOptionBhavcopyRows(rows);
}

const bhavSyncMisses = new Map();
const bhavSyncInFlight = new Map();

async function ensureBhavcopyDates(exchange, symbol, dates, { refresh = false } = {}) {
  const unique = [...new Set(dates.filter(Boolean))].sort();
  const pending = unique.filter((d) => {
    if (!refresh && hasOptionBhavcopyForDate(d, symbol)) return false;
    const missKey = `${exchange}:${d}`;
    return refresh || Date.now() - (bhavSyncMisses.get(missKey) || 0) > BHAV_RETRY_MS;
  });
  if (!pending.length) return { fetched: [], missing: [], errors: [] };

  const flightKey = `${exchange}:${pending.join(",")}`;
  if (bhavSyncInFlight.has(flightKey)) return bhavSyncInFlight.get(flightKey);

  const run = (async () => {
    const result = { fetched: [], missing: [], errors: [] };
    for (const [i, d] of pending.entries()) {
      if (i > 0) await sleep(HIST_GAP_MS);
      const missKey = `${exchange}:${d}`;
      try {
        const count = await fetchAndStoreBhavcopy(exchange, d);
        if (count > 0) result.fetched.push(d);
        else {
          bhavSyncMisses.set(missKey, Date.now());
          result.missing.push(d);
        }
      } catch (err) {
        bhavSyncMisses.set(missKey, Date.now());
        result.errors.push(`${d}: ${err.message}`);
      }
    }
    if (result.errors.length) console.warn(`Option bhavcopy sync (${exchange}): ${result.errors.join("; ")}`);
    return result;
  })().finally(() => bhavSyncInFlight.delete(flightKey));

  bhavSyncInFlight.set(flightKey, run);
  return run;
}

function atrFromCandles(candles, period = 15) {
  const trs = [];
  for (let i = 1; i < candles.length; i += 1) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  const recent = trs.slice(-period);
  return recent.length ? round2(recent.reduce((a, b) => a + b, 0) / recent.length) : null;
}

function regimeActionFor(bias) {
  if (bias === "BEARISH") return "Favor PE below PDL/VWAP · Avoid early CE below PDH";
  if (bias === "BULLISH") return "Favor CE above PDH/VWAP · Avoid early PE above PDL";
  return "Wait for 15-min ORB breakout/breakdown";
}

function evaluatePickOutcome(pick, actualRow) {
  if (!pick || !actualRow) {
    return { available: false, outcome: "NO_DATA", outcomeLabel: "— No Data" };
  }
  const nextOpen = round2(actualRow.open > 0 ? actualRow.open : actualRow.close);
  const nextHigh = round2(actualRow.high > 0 ? actualRow.high : actualRow.close);
  const nextLow = round2(actualRow.low > 0 ? actualRow.low : actualRow.close);
  const nextClose = round2(actualRow.close);

  const triggered = nextHigh >= pick.optionBreakoutPrice;
  const entryPrice = triggered ? round1(Math.max(pick.optionBreakoutPrice, nextOpen)) : null;
  const peakGainPts = triggered ? round1(nextHigh - entryPrice) : null;
  const peakGainPct = triggered && entryPrice > 0 ? round1(((nextHigh - entryPrice) / entryPrice) * 100) : null;
  const closePnlPts = triggered ? round1(nextClose - entryPrice) : null;
  const closePnlPct = triggered && entryPrice > 0 ? round1(((nextClose - entryPrice) / entryPrice) * 100) : null;
  const slTouched = nextLow <= pick.optionStopLossPrice;
  const openToClosePts = round1(nextClose - nextOpen);
  const openToHighPts = round1(nextHigh - nextOpen);

  let outcome = "NO_TRIGGER";
  let outcomeLabel = "⏸️ No Trigger";
  if (triggered) {
    if (closePnlPts > 0 || peakGainPct >= 20) {
      outcome = "WIN";
      outcomeLabel = closePnlPts > 0 ? "✅ WIN" : "✅ SCALP HIT";
    } else {
      outcome = "LOSS";
      outcomeLabel = "❌ LOSS";
    }
  }
  const savedByFilter = !triggered && openToClosePts < 0;

  return {
    available: true,
    nextOpen,
    nextHigh,
    nextLow,
    nextClose,
    triggered,
    entryPrice,
    peakGainPts,
    peakGainPct,
    closePnlPts,
    closePnlPct,
    slTouched,
    openToClosePts,
    openToHighPts,
    savedByFilter,
    outcome,
    outcomeLabel,
  };
}

function buildReplayBoard({ cfg, btRow, allIndexCandles, vixByDate, responsiveness, availableDates, now }) {
  const targetDate = btRow.date;
  const priorDate = btRow.priorDate;
  const histIdx = allIndexCandles.findIndex((c) => c.date === priorDate);
  const priorCandle = histIdx >= 0 ? allIndexCandles[histIdx] : null;
  const priorHist = histIdx >= 0 ? allIndexCandles.slice(0, histIdx + 1) : [];
  const spot = priorCandle?.close || btRow.priorClose;
  const pdh = priorCandle ? round2(priorCandle.high) : round2(spot);
  const pdl = priorCandle ? round2(priorCandle.low) : round2(spot);
  const atr15 = priorHist.length >= 2 ? atrFromCandles(priorHist, 15) : null;
  const vix = vixByDate.get(priorDate) ?? null;

  // Choose the nearest expiry active ON targetDate (so expiry-day sessions roll cleanly to the next expiry).
  const expiries = readOptionBhavcopyExpiries(priorDate, cfg.name, targetDate);
  const expiry = expiries[0] || readOptionBhavcopyExpiries(targetDate, cfg.name, targetDate)[0] || null;
  if (!expiry) return null;

  const step = cfg.strikeStep;
  const atm = Math.round(spot / step) * step;
  const targetStrikes = [-2, -1, 0, 1, 2].map((offset) => atm + offset * step);

  const priorRows = readOptionBhavcopyChain(priorDate, cfg.name, expiry, targetStrikes);
  const actualRows = readOptionBhavcopyChain(targetDate, cfg.name, expiry, targetStrikes);
  if (!priorRows.length) return null;

  const actualByKey = new Map(actualRows.map((r) => [`${r.strike}:${r.optType}`, r]));
  const isExpiryDay = expiry === targetDate;
  const lateOrExpiry = isExpiryDay;
  const timeWindowLabel = isExpiryDay
    ? "Replay · Expiry Day (1-Step ITM Favored)"
    : "Replay · Pre-Market Morning Plan (ATM Favored)";

  const scored = priorRows.map((row) => {
    const ltp = row.close > 0 ? row.close : row.prevClose;
    const open = row.open > 0 ? row.open : (row.prevClose || ltp);
    const high = row.high > 0 ? row.high : ltp;
    const low = row.low > 0 ? row.low : ltp;
    const prevOi = row.oi - row.oiChange;
    const oiDeltaPct = prevOi > 0 ? round2((row.oiChange / prevOi) * 100) : 0;

    const candidate = scoreCandidate({
      contract: {
        strike: row.strike,
        instrument_type: row.optType,
        instrument_token: 0,
        tradingsymbol: row.tradingsymbol,
        expiry: row.expiry,
        name: cfg.name,
      },
      quote: {
        last_price: ltp,
        ohlc: { open, high, low, close: row.prevClose || ltp },
        oi: row.oi,
        volume: row.volume,
        buy_quantity: 0,
        sell_quantity: 0,
        depth: null,
      },
      dailyLevel: { pdh: high, pdl: low, prevClose: row.prevClose || ltp, prevDate: priorDate, source: "bhavcopy" },
      spot,
      atm,
      step,
      pdh,
      pdl,
      openOiMap: null,
      oiDeltaOverride: { oiDeltaPct, oiSource: "bhavcopy" },
      responsiveness,
      lateOrExpiry,
    });

    const actual = evaluatePickOutcome(candidate, actualByKey.get(`${row.strike}:${row.optType}`) || null);
    return { ...candidate, actual };
  });

  const puts = rankStrikes(scored.filter((r) => r.side === "PE"));
  const calls = rankStrikes(scored.filter((r) => r.side === "CE"));

  let alignedSide = "BOTH";
  let topPicks = [];
  if (btRow.bias === "BEARISH") {
    alignedSide = "PE";
    if (puts[0]) topPicks = [puts[0]];
  } else if (btRow.bias === "BULLISH") {
    alignedSide = "CE";
    if (calls[0]) topPicks = [calls[0]];
  } else {
    alignedSide = "BOTH";
    topPicks = [puts[0], calls[0]].filter(Boolean);
  }

  return {
    ok: true,
    generatedAt: now.toISOString(),
    index: cfg.key,
    label: cfg.label,
    exchange: cfg.exchange,
    strikeStep: step,
    expiry,
    isExpiryDay,
    timeWindowLabel,
    lateOrExpiry,
    spot: round2(spot),
    atm,
    vix,
    nextSessionDate: targetDate,
    nextSessionLabel: `${targetDate} (Historical Replay)`,
    regime: {
      bias: btRow.bias,
      biasLabel: btRow.biasLabel,
      tone: btRow.tone,
      score: btRow.score,
      action: regimeActionFor(btRow.bias),
      basedOn: priorDate,
      close: btRow.priorClose,
      pdh,
      pdl,
      atr15,
      expectedUpside: atr15 ? round2(spot + 0.65 * atr15) : null,
      expectedDownside: atr15 ? round2(spot - 0.65 * atr15) : null,
    },
    alignedSide,
    topPick: topPicks[0] || null,
    topPicks,
    responsiveness,
    puts,
    calls,
    replay: {
      isReplay: true,
      targetDate,
      priorDate,
      actualIndexClose: btRow.actualClose,
      actualIndexMovePts: btRow.movePts,
      actualIndexMovePct: btRow.movePct,
      regimeHit: btRow.hit,
      note: "Walk-forward Bhavcopy replay using only prior-session data (Option PDH/PDL, OI Δ%, and Vol/OI are exact; L2 order-book spread/depth are not archived and default to neutral).",
    },
    availableDates,
  };
}

export async function getOptionsPredictorReplay({ index = "NIFTY", targetDate, refresh = false, now = new Date() } = {}) {
  const key = normalizeOptionIndex(index);
  if (!key) throw new Error("index must be NIFTY, BANKNIFTY or SENSEX");
  const cfg = OPTION_PREDICTOR_INDICES[key];

  const pred = await predictNextDay({ refresh: false, now });
  const idxPred = pred?.indices?.[key];
  if (!idxPred || idxPred.error) throw new Error(idxPred?.error || `15-Day Predictor data unavailable for ${key}`);

  const btRow = (idxPred.backtest || []).find((r) => r.date === targetDate);
  if (!btRow) {
    throw new Error(`Date ${targetDate} is outside the ${idxPred.backtest?.length || 60}-day backtest window for ${key}`);
  }

  await ensureBhavcopyDates(cfg.exchange, cfg.name, [btRow.priorDate, btRow.date], { refresh });

  const allIndexCandles = readDailyCandles(cfg.token) || [];
  const vixByDate = new Map((readDailyCandles(VIX_TOKEN) || []).map((c) => [c.date, c.close]));
  const responsiveness = computeFourEdgeResponsiveness(cfg);
  const availableDates = [...(idxPred.backtest || [])].map((r) => r.date).reverse();

  const board = buildReplayBoard({ cfg, btRow, allIndexCandles, vixByDate, responsiveness, availableDates, now });
  if (!board) {
    throw new Error(`No ${cfg.exchange} Bhavcopy option rows found for ${cfg.name} on ${btRow.priorDate} → ${targetDate}`);
  }
  return board;
}

export async function getOptionsPredictorBacktest({ index = "NIFTY", refresh = false, now = new Date() } = {}) {
  const key = normalizeOptionIndex(index);
  if (!key) throw new Error("index must be NIFTY, BANKNIFTY or SENSEX");
  const cfg = OPTION_PREDICTOR_INDICES[key];

  const pred = await predictNextDay({ refresh: false, now });
  const idxPred = pred?.indices?.[key];
  if (!idxPred || idxPred.error) throw new Error(idxPred?.error || `15-Day Predictor data unavailable for ${key}`);

  const btRows = idxPred.backtest || [];
  const allDates = [...new Set(btRows.flatMap((r) => [r.priorDate, r.date]))];
  const sync = await ensureBhavcopyDates(cfg.exchange, cfg.name, allDates, { refresh });

  const allIndexCandles = readDailyCandles(cfg.token) || [];
  const vixByDate = new Map((readDailyCandles(VIX_TOKEN) || []).map((c) => [c.date, c.close]));
  const responsiveness = computeFourEdgeResponsiveness(cfg);
  const availableDates = [...btRows].map((r) => r.date).reverse();

  const rows = [];
  for (const btRow of btRows) {
    const board = buildReplayBoard({ cfg, btRow, allIndexCandles, vixByDate, responsiveness, availableDates, now });
    if (!board || !board.topPicks.length) {
      rows.push({
        date: btRow.date,
        priorDate: btRow.priorDate,
        regimeBias: btRow.bias,
        regimeLabel: btRow.biasLabel,
        regimeTone: btRow.tone,
        regimeScore: btRow.score,
        indexMovePct: btRow.movePct,
        available: false,
      });
      continue;
    }

    // For NEUTRAL regimes (2 picks: top PE + top CE), pick whichever triggered (preferring triggered win), else highest score.
    let primary = board.topPicks[0];
    let secondary = board.topPicks[1] || null;
    if (board.alignedSide === "BOTH" && secondary) {
      if (!primary.actual?.triggered && secondary.actual?.triggered) {
        [primary, secondary] = [secondary, primary];
      }
    }

    rows.push({
      date: btRow.date,
      priorDate: btRow.priorDate,
      expiry: board.expiry,
      isExpiryDay: board.isExpiryDay,
      regimeBias: btRow.bias,
      regimeLabel: btRow.biasLabel,
      regimeTone: btRow.tone,
      regimeScore: btRow.score,
      indexMovePct: btRow.movePct,
      alignedSide: board.alignedSide,
      available: true,
      pickDisplay: primary.displayName,
      pickStrike: primary.strike,
      pickSide: primary.side,
      pickMoneyness: primary.moneyness,
      pickScore: primary.strikeEdgeScore,
      pickBadge: primary.badge,
      pickBadgeTone: primary.badgeTone,
      priorLtp: primary.ltp,
      optionPdh: primary.optionPdh,
      optionPdl: primary.optionPdl,
      breakoutPrice: primary.optionBreakoutPrice,
      stopLossPrice: primary.optionStopLossPrice,
      oiDeltaPct: primary.oiDeltaPct,
      writerStatus: primary.writerStatus,
      actual: primary.actual,
      altPick: secondary ? {
        displayName: secondary.displayName,
        score: secondary.strikeEdgeScore,
        triggered: secondary.actual?.triggered || false,
        outcomeLabel: secondary.actual?.outcomeLabel || "—",
        closePnlPts: secondary.actual?.closePnlPts ?? null,
      } : null,
    });
  }

  const valid = rows.filter((r) => r.available && r.actual?.available);
  const triggered = valid.filter((r) => r.actual.triggered);
  const wins = triggered.filter((r) => r.actual.outcome === "WIN");
  const losses = triggered.filter((r) => r.actual.outcome === "LOSS");
  const noTrigger = valid.filter((r) => !r.actual.triggered);
  const savedByFilter = noTrigger.filter((r) => r.actual.savedByFilter);
  const avg = (arr) => (arr.length ? round1(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
  const totalClosePnlPts = round1(triggered.reduce((a, r) => a + (r.actual.closePnlPts || 0), 0));

  return {
    ok: true,
    generatedAt: now.toISOString(),
    index: key,
    label: cfg.label,
    exchange: cfg.exchange,
    sync,
    availableDates,
    summary: {
      sessions: valid.length,
      triggered: triggered.length,
      wins: wins.length,
      losses: losses.length,
      noTrigger: noTrigger.length,
      savedByFilter: savedByFilter.length,
      winRateOnTriggeredPct: triggered.length ? round1((wins.length / triggered.length) * 100) : null,
      avgPeakGainPts: avg(triggered.map((r) => r.actual.peakGainPts)),
      avgPeakGainPct: avg(triggered.map((r) => r.actual.peakGainPct)),
      avgClosePnlPts: avg(triggered.map((r) => r.actual.closePnlPts)),
      totalClosePnlPts,
    },
    rows: [...rows].reverse(),
  };
}

