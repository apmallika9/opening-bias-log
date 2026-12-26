import { inflateRawSync } from "node:zlib";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import {
  getDb, lastSnapshotPayloadForDate, readDailyCandles, readEodFactors, readMeta, setMeta, upsertDailyCandles, upsertEodFactors,
} from "./db.js";
import { readFeed } from "./feed-store.js";
import { parseParticipantOiCsv } from "./nightly-prep.js";

// Next-day bias model: a -100..+100 composite of 15-day trend/structure, close location, FII index futures and the
// EOD option chain, plus an ATR-15 expected range and a rolling walk-forward backtest that only uses prior days.

const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const VIX_TOKEN = 264969;
const INDICES = [
  { key: "NIFTY", feedKey: "nifty", label: "NIFTY 50", token: 256265 },
  { key: "BANKNIFTY", feedKey: "banknifty", label: "BANK NIFTY", token: 260105 },
  { key: "SENSEX", feedKey: "sensex", label: "SENSEX", token: 265 },
];
const WINDOW_SESSIONS = 15;
const BACKTEST_TRANSITIONS = 60;
// 60 backtest sessions plus EMA-15 / ATR-15 warmup need ~90 trading days (~165 calendar days across holidays).
const FETCH_CALENDAR_DAYS = 165;
const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SESSION_CLOSE_MINS = 15 * 60 + 30;
const CANDLE_SETTLE_MINS = 15 * 60 + 35;
const HOLIDAY_DETECT_MINS = 9 * 60 + 30;
const HIST_GAP_MS = 350;
const BIAS_THRESHOLD = 25;
const REGIME_GUARD_CAP = 15;
const DEAD_CAT_PTS = 20;
const PULLBACK_PTS = 15;
const EXHAUSTION_RET2D_PCT = 1.35;
const EXHAUSTION_PTS = 25;
const REVERSAL_WICK_FRACTION = 0.5;
const FII_DELTA_FULL = 5000;
const MIN_DIRECTIONAL_MOVE_PCT = 0.2;
const NEUTRAL_MAX_MOVE_PCT = 0.35;
const ATR_RANGE_MULT = 0.65;
const META_FETCHED_AT = "predictor_candles_fetched_at";

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function istMinutes(date = new Date()) {
  const [h, m] = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date).split(":").map(Number);
  return (h % 24) * 60 + m;
}

function shiftIsoDate(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const weekdayOf = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();
const isWeekend = (iso) => [0, 6].includes(weekdayOf(iso));

function nextWeekday(iso) {
  let d = shiftIsoDate(iso, 1);
  while (isWeekend(d)) d = shiftIsoDate(d, 1);
  return d;
}

function longDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "long", month: "short", day: "numeric", year: "numeric",
  });
}

/* ---------- Candles: Kite historical with a SQLite cache ---------- */

async function fetchDailyCandles(session, token, fromIso, toIso) {
  const q = new URLSearchParams({ from: `${fromIso} 00:00:00`, to: `${toIso} 23:59:59` });
  const res = await fetch(`${KITE_HIST_BASE}/${token}/day?${q}`, { headers: getKiteAuthHeaders(session) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Kite historical HTTP ${res.status} (token ${token}): ${body?.message || res.statusText}`);
  return (Array.isArray(body?.data?.candles) ? body.data.candles : []).map((c) => ({
    date: String(c[0]).slice(0, 10),
    open: Number(c[1]),
    high: Number(c[2]),
    low: Number(c[3]),
    close: Number(c[4]),
    volume: Number(c[5]) || 0,
  }));
}

function cacheIsFresh(now = new Date()) {
  const fetchedAt = Date.parse(readMeta(META_FETCHED_AT) || "");
  if (!Number.isFinite(fetchedAt)) return false;
  if (now.getTime() - fetchedAt > CACHE_MAX_AGE_MS) return false;
  // After the close, a fetch made before the day's candle settled is stale.
  const today = istDateString(now);
  if (!isWeekend(today) && istMinutes(now) >= CANDLE_SETTLE_MINS) {
    const fetchedIst = new Date(fetchedAt);
    if (istDateString(fetchedIst) !== today || istMinutes(fetchedIst) < CANDLE_SETTLE_MINS) return false;
  }
  return true;
}

async function refreshCandles(now = new Date()) {
  const session = await getKiteSession();
  const to = istDateString(now);
  const from = shiftIsoDate(to, -FETCH_CALENDAR_DAYS);
  const tokens = [...INDICES.map((i) => i.token), VIX_TOKEN];
  for (let i = 0; i < tokens.length; i++) {
    if (i) await sleep(HIST_GAP_MS);
    upsertDailyCandles(tokens[i], await fetchDailyCandles(session, tokens[i], from, to));
  }
  setMeta(META_FETCHED_AT, now.toISOString());
}

// Today's bar is partial until the close, so it is only used once the session has ended.
function completedCandles(token, now = new Date()) {
  const today = istDateString(now);
  const afterClose = istMinutes(now) >= SESSION_CLOSE_MINS;
  return (readDailyCandles(token, shiftIsoDate(today, -FETCH_CALENDAR_DAYS)) || [])
    .filter((c) => c.date < today || (c.date === today && afterClose))
    .filter((c) => c.high > 0 && c.low > 0 && c.close > 0);
}

/* ---------- Indicators ---------- */

function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function atr(candles, period) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  const recent = trs.slice(-period);
  return recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
}

/* ---------- Factors ---------- */

// Factor 1 (-50..+45): trend regime from EMA-5 / EMA-15 of daily closes. Below EMA-15 a green day that still closes
// under EMA-15 and the prior high is a dead-cat bounce and adds to the bearish read instead of offsetting it.
function regimeFactor(hist) {
  const pd = hist[hist.length - 1];
  const p2 = hist[hist.length - 2];
  const closes = hist.slice(-WINDOW_SESSIONS * 2).map((c) => c.close);
  const ema5 = ema(closes, 5);
  const ema15 = ema(closes, 15);
  const base = { ema5: round2(ema5), ema15: round2(ema15), prev2High: round2(p2.high), prev2Low: round2(p2.low) };
  if (pd.close < ema15) {
    const stacked = pd.close < ema5 && ema5 < ema15;
    const deadCat = pd.close > pd.open && pd.close < p2.high;
    return {
      ...base,
      regime: "DOWNTREND",
      stacked,
      pattern: deadCat ? "DEAD_CAT_BOUNCE" : null,
      pts: (stacked ? -30 : -20) + (deadCat ? -DEAD_CAT_PTS : 0),
    };
  }
  if (pd.close > ema15) {
    const stacked = pd.close > ema5 && ema5 > ema15;
    const pullback = pd.close < pd.open && pd.low > p2.low;
    return {
      ...base,
      regime: "UPTREND",
      stacked,
      pattern: pullback ? "BULLISH_PULLBACK" : null,
      pts: (stacked ? 30 : 20) + (pullback ? PULLBACK_PTS : 0),
    };
  }
  return { ...base, regime: "FLAT", stacked: false, pattern: null, pts: 0 };
}

// Factor 2 (±25): a sharp 2-day move that closes at the extreme of the day is stretched; lean against chasing it.
function exhaustionFactor(hist) {
  const pd = hist[hist.length - 1];
  const p3 = hist[hist.length - 3];
  const clv = (pd.close - pd.low) / Math.max(1, pd.high - pd.low);
  const ret2dPct = p3?.close > 0 ? ((pd.close - p3.close) / p3.close) * 100 : null;
  let pts = 0;
  let guard = null;
  // Hammer / shooting star: the 2-day move reached the threshold intraday but was rejected, leaving a wick of at
  // least half the day's range (Dec 22: NIFTY tagged 25,247, -1.9% from two closes back, then closed mid-range).
  const range = Math.max(1, pd.high - pd.low);
  const lowerWick = (Math.min(pd.open, pd.close) - pd.low) / range;
  const upperWick = (pd.high - Math.max(pd.open, pd.close)) / range;
  const low2dPct = p3?.close > 0 ? ((pd.low - p3.close) / p3.close) * 100 : null;
  const high2dPct = p3?.close > 0 ? ((pd.high - p3.close) / p3.close) * 100 : null;
  if (ret2dPct !== null && ret2dPct <= -EXHAUSTION_RET2D_PCT && clv <= 0.25) {
    pts = EXHAUSTION_PTS;
    guard = "OVERSOLD_RELIEF";
  } else if (ret2dPct !== null && ret2dPct >= EXHAUSTION_RET2D_PCT && clv >= 0.75) {
    pts = -EXHAUSTION_PTS;
    guard = "OVERBOUGHT_PULLBACK";
  } else if (low2dPct !== null && low2dPct <= -EXHAUSTION_RET2D_PCT && lowerWick >= REVERSAL_WICK_FRACTION) {
    pts = EXHAUSTION_PTS;
    guard = "HAMMER_REVERSAL";
  } else if (high2dPct !== null && high2dPct >= EXHAUSTION_RET2D_PCT && upperWick >= REVERSAL_WICK_FRACTION) {
    pts = -EXHAUSTION_PTS;
    guard = "SHOOTING_STAR_REVERSAL";
  }
  return {
    pts,
    guard,
    ret2dPct: ret2dPct === null ? null : round2(ret2dPct),
    low2dPct: low2dPct === null ? null : round2(low2dPct),
    high2dPct: high2dPct === null ? null : round2(high2dPct),
    lowerWick: round2(lowerWick),
    upperWick: round2(upperWick),
    clv: round2(clv),
  };
}

// Factor 3 (±25): day-over-day change in FII net index futures. Adding shorts (Δ ≤ -5,000) is fully bearish, covering
// (Δ ≥ +5,000) fully bullish, linear between; the absolute level sat below -75k every day and carried no daily signal.
function fiiFactor(fii) {
  if (!fii || !Number.isFinite(fii.delta)) return { pts: 0, available: false };
  const pts = Math.round((clamp(fii.delta, -FII_DELTA_FULL, FII_DELTA_FULL) / FII_DELTA_FULL) * 25);
  return {
    pts,
    available: true,
    indexFuturesNet: fii.indexFuturesNet,
    priorNet: fii.priorNet,
    delta: fii.delta,
    tradeDate: fii.tradeDate,
    priorDate: fii.priorDate,
  };
}

// Factor 4 (±25): EOD PCR ±12 and close vs max pain ±13.
function optionChainFactor(oc, close) {
  if (!oc || !(oc.pcr > 0) || !(oc.maxPain > 0)) return { pts: 0, available: false };
  const pcrPts = oc.pcr < 0.75 ? -12 : oc.pcr > 1.1 ? 12 : 0;
  const mpPts = close < oc.maxPain ? -13 : close > oc.maxPain ? 13 : 0;
  return {
    pts: pcrPts + mpPts,
    pcrPts,
    mpPts,
    available: true,
    pcr: oc.pcr,
    maxPain: oc.maxPain,
    callWall: oc.callWall ?? null,
    putWall: oc.putWall ?? null,
    snapshotDate: oc.date,
    source: oc.source ?? null,
  };
}

function classifyBias(score) {
  if (score <= -BIAS_THRESHOLD) {
    return { bias: "BEARISH", biasLabel: "BEARISH · PE 🔴", tone: "bear", action: "Favor PE below PDL/VWAP · Avoid early CE below PDH" };
  }
  if (score >= BIAS_THRESHOLD) {
    return { bias: "BULLISH", biasLabel: "BULLISH · CE 🟢", tone: "bull", action: "Favor CE above PDH/VWAP · Avoid early PE above PDL" };
  }
  return { bias: "NEUTRAL", biasLabel: "NEUTRAL / RANGE · WAIT 🟡", tone: "neutral", action: "Wait for 15-min ORB breakout/breakdown" };
}

// Points are summed as-is (no rescaling for missing factors), then the regime guard keeps the call on the EMA-15 side:
// never BULLISH below EMA-15 (cap +15), never BEARISH above it (floor -15).
function predictFrom(hist, { fii = null, oc = null, vix = null } = {}) {
  const pd = hist[hist.length - 1];
  const regime = regimeFactor(hist);
  const exhaustion = exhaustionFactor(hist);
  const fiiF = fiiFactor(fii);
  const ocF = optionChainFactor(oc, pd.close);
  const rawPoints = regime.pts + exhaustion.pts + fiiF.pts + ocF.pts;
  let score = clamp(rawPoints, -100, 100);
  let regimeGuard = null;
  if (regime.regime === "DOWNTREND" && score > REGIME_GUARD_CAP) {
    score = REGIME_GUARD_CAP;
    regimeGuard = "CAPPED_BELOW_EMA15";
  } else if (regime.regime === "UPTREND" && score < -REGIME_GUARD_CAP) {
    score = -REGIME_GUARD_CAP;
    regimeGuard = "FLOORED_ABOVE_EMA15";
  }
  const atr15 = atr(hist.slice(-(WINDOW_SESSIONS + 1)), WINDOW_SESSIONS);
  const vixRange = vix > 0 ? (pd.close * vix) / 100 / Math.sqrt(252) : null;
  return {
    basedOn: pd.date,
    close: round2(pd.close),
    score,
    rawPoints,
    regimeGuard,
    ...classifyBias(score),
    pdh: round2(pd.high),
    pdl: round2(pd.low),
    atr15: atr15 ? round2(atr15) : null,
    expectedUpside: atr15 ? round2(pd.close + ATR_RANGE_MULT * atr15) : null,
    expectedDownside: atr15 ? round2(pd.close - ATR_RANGE_MULT * atr15) : null,
    vixExpectedMove: vixRange ? round2(vixRange) : null,
    factors: { regime, exhaustion, fii: fiiF, optionChain: ocF },
  };
}

/* ---------- Supporting data: EOD option chain and FII positioning ---------- */

const EOD_OC_COLUMNS = {
  nifty: ["nifty_pcr", "nifty_max_pain"],
  banknifty: ["bnf_pcr", "bnf_max_pain"],
  sensex: ["sensex_pcr", "sensex_max_pain"],
};

/* ---------- NSE F&O UDiFF bhavcopy: exact EOD PCR / max pain for past dates ---------- */

const NSE_FO_BHAV_BASE = "https://nsearchives.nseindia.com/content/fo";
const NSE_PARTICIPANT_OI_BASE = "https://nsearchives.nseindia.com/content/nsccl";
const NSE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/zip,*/*",
  Referer: "https://www.nseindia.com/",
};
const BHAV_SYMBOLS = { NIFTY: ["nifty_pcr", "nifty_max_pain"], BANKNIFTY: ["bnf_pcr", "bnf_max_pain"] };
const BHAV_GAP_MS = 400;
const BHAV_RETRY_MS = 30 * 60 * 1000;
const BHAV_TIMEOUT_MS = 30000;
const bhavMetaKey = (dateIst) => `nse_fo_bhav_oc:${dateIst}`;

// Minimal reader for the single-CSV bhavcopy zip, via the central directory (local headers may defer sizes).
function unzipFirstCsv(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n++) {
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

// Strike where option writers pay the least intrinsic value at expiry, across every open CE and PE.
function maxPainStrike(ceOi, peOi) {
  const strikes = [...new Set([...ceOi.keys(), ...peOi.keys()])].sort((a, b) => a - b);
  let best = null;
  let bestPain = Number.POSITIVE_INFINITY;
  for (const settle of strikes) {
    let pain = 0;
    for (const [k, oi] of ceOi) if (settle > k) pain += (settle - k) * oi;
    for (const [k, oi] of peOi) if (k > settle) pain += (k - settle) * oi;
    if (pain < bestPain) { bestPain = pain; best = settle; }
  }
  return best;
}

function chainStatsFromBhavcopy(csv, dateIst) {
  const lines = csv.split(/\r?\n/);
  const header = lines[0].replace(/^\uFEFF/, "").split(",").map((h) => h.trim());
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  for (const c of ["FinInstrmTp", "TckrSymb", "XpryDt", "StrkPric", "OptnTp", "OpnIntrst"]) {
    if (col[c] === undefined) throw new Error(`bhavcopy missing column ${c}`);
  }
  const rowsBySymbol = Object.fromEntries(Object.keys(BHAV_SYMBOLS).map((s) => [s, []]));
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(",");
    if (f[col.FinInstrmTp] !== "IDO") continue;
    const rows = rowsBySymbol[f[col.TckrSymb]];
    const expiry = f[col.XpryDt];
    if (!rows || !expiry || expiry < dateIst) continue;
    const type = f[col.OptnTp];
    if (type !== "CE" && type !== "PE") continue;
    rows.push({ expiry, type, strike: Number(f[col.StrkPric]), oi: Number(f[col.OpnIntrst]) || 0 });
  }
  const stats = {};
  for (const [symbol, rows] of Object.entries(rowsBySymbol)) {
    if (!rows.length) continue;
    const expiry = rows.reduce((min, r) => (r.expiry < min ? r.expiry : min), rows[0].expiry);
    const ceOi = new Map();
    const peOi = new Map();
    for (const r of rows) {
      if (r.expiry !== expiry || !(r.oi > 0)) continue;
      const m = r.type === "CE" ? ceOi : peOi;
      m.set(r.strike, (m.get(r.strike) || 0) + r.oi);
    }
    const callOi = [...ceOi.values()].reduce((a, b) => a + b, 0);
    const putOi = [...peOi.values()].reduce((a, b) => a + b, 0);
    if (!(callOi > 0)) continue;
    stats[symbol] = { expiry, pcr: round2(putOi / callOi), maxPain: maxPainStrike(ceOi, peOi), callOi, putOi };
  }
  return stats;
}

// Downloads the UDiFF F&O bhavcopy for dateIst and stores NIFTY / BANKNIFTY nearest-expiry PCR and max pain in
// eod_factors (overriding intraday-snapshot values). Returns null when NSE has no file (holiday / not yet published).
export async function fetchNseEodOptionChain(dateIst) {
  const ymd = String(dateIst).replaceAll("-", "");
  const res = await fetch(`${NSE_FO_BHAV_BASE}/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip`, {
    headers: NSE_HEADERS,
    signal: AbortSignal.timeout(BHAV_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`NSE F&O bhavcopy ${dateIst}: HTTP ${res.status}`);
  const stats = chainStatsFromBhavcopy(unzipFirstCsv(Buffer.from(await res.arrayBuffer())), dateIst);
  if (!Object.keys(stats).length) throw new Error(`NSE F&O bhavcopy ${dateIst}: no NIFTY/BANKNIFTY option rows`);
  const fields = {};
  for (const [symbol, [pcrCol, mpCol]] of Object.entries(BHAV_SYMBOLS)) {
    if (!stats[symbol]) continue;
    fields[pcrCol] = stats[symbol].pcr;
    fields[mpCol] = stats[symbol].maxPain;
  }
  upsertEodFactors(dateIst, fields);
  setMeta(bhavMetaKey(dateIst), JSON.stringify({ fetchedAt: new Date().toISOString(), ...stats }));
  return { date: dateIst, nifty: stats.NIFTY ?? null, banknifty: stats.BANKNIFTY ?? null };
}

// FII net index futures (long - short contracts) from NSE's participant-wise OI file for dateIst.
export async function fetchNseFiiFutures(dateIst) {
  const [y, m, d] = String(dateIst).split("-");
  const res = await fetch(`${NSE_PARTICIPANT_OI_BASE}/fao_participant_oi_${d}${m}${y}.csv`, {
    headers: { ...NSE_HEADERS, Accept: "text/csv,*/*" },
    signal: AbortSignal.timeout(BHAV_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`NSE participant OI ${dateIst}: HTTP ${res.status}`);
  const participants = parseParticipantOiCsv(await res.text());
  if (!participants) throw new Error(`NSE participant OI ${dateIst}: unrecognised CSV`);
  upsertEodFactors(dateIst, { fii_net_futures: participants.FII.indexFuturesNet });
  return { date: dateIst, fiiNetFutures: participants.FII.indexFuturesNet };
}

const BACKFILL_SOURCES = [
  {
    key: "optionChain",
    needs: (d) => !readMeta(bhavMetaKey(d)),
    fetch: fetchNseEodOptionChain,
  },
  {
    key: "fii",
    needs: (d) => !Number.isFinite(readEodFactors(d)?.fii_net_futures),
    fetch: fetchNseFiiFutures,
  },
];
const backfillMisses = new Map();
let backfilling = null;

// Fetches each date once per source (stored in SQLite); misses retry after 30 min since today's files appear in the evening.
async function backfillNseArchives(dates) {
  const result = {};
  let calls = 0;
  for (const src of BACKFILL_SOURCES) {
    const r = { fetched: [], missing: [], errors: [] };
    result[src.key] = r;
    for (const d of dates) {
      const missKey = `${src.key}:${d}`;
      if (!src.needs(d) || Date.now() - (backfillMisses.get(missKey) || 0) <= BHAV_RETRY_MS) continue;
      if (calls++) await sleep(BHAV_GAP_MS);
      try {
        if (await src.fetch(d)) r.fetched.push(d);
        else {
          backfillMisses.set(missKey, Date.now());
          r.missing.push(d);
        }
      } catch (err) {
        backfillMisses.set(missKey, Date.now());
        r.errors.push(`${d}: ${err.message}`);
      }
    }
    if (r.errors.length) console.warn(`NSE ${src.key} backfill: ${r.errors.join("; ")}`);
  }
  return result;
}

// eod_factors first (NSE bhavcopy or nightly prep), then the day's last intraday snapshot (copied into eod_factors,
// since snapshots are pruned after 30 days), then the live feed for today.
function eodOptionChain(feedKey, date, feed) {
  const [pcrCol, mpCol] = EOD_OC_COLUMNS[feedKey];
  const row = readEodFactors(date);
  const payload = lastSnapshotPayloadForDate(date);
  const d = payload?.[feedKey];
  if (row?.[pcrCol] > 0 && row?.[mpCol] > 0) {
    const bhav = feedKey !== "sensex" && readMeta(bhavMetaKey(date));
    return {
      date, pcr: row[pcrCol], maxPain: row[mpCol], callWall: d?.callWall ?? null, putWall: d?.putWall ?? null,
      source: bhav ? "nse_bhavcopy" : "eod_factors",
    };
  }
  if (d?.pcr > 0 && d?.maxPain > 0) {
    upsertEodFactors(date, { [pcrCol]: d.pcr, [mpCol]: d.maxPain });
    return { date, pcr: d.pcr, maxPain: d.maxPain, callWall: d.callWall ?? null, putWall: d.putWall ?? null, source: "snapshot" };
  }
  const live = feed?.fnoAlert?.[feedKey];
  const liveDate = feed?.fnoAlert?.dateIst || String(feed?.updatedAt || "").slice(0, 10);
  if (live?.pcr > 0 && live?.maxPain > 0 && liveDate === date) {
    return { date, pcr: live.pcr, maxPain: live.maxPain, callWall: live.callWall?.strike ?? null, putWall: live.putWall?.strike ?? null, source: "feed" };
  }
  return null;
}

// eod_factors keeps one FII row per NSE trade date; the feed only has the latest, used as a fallback for that date.
// priorDate is the session before, whose net is needed for the day-over-day change the factor scores.
function fiiFor(date, priorDate, feed) {
  const netOn = (d) => {
    const stored = readEodFactors(d)?.fii_net_futures;
    if (Number.isFinite(stored)) return stored;
    const p = feed?.nightlyPrep?.participantOi;
    const fii = p?.participants?.FII;
    if (!fii || p.tradeDate !== d || !Number.isFinite(Number(fii.indexFuturesNet))) return null;
    upsertEodFactors(d, { fii_net_futures: fii.indexFuturesNet });
    return Number(fii.indexFuturesNet);
  };
  const net = netOn(date);
  const priorNet = priorDate ? netOn(priorDate) : null;
  if (!Number.isFinite(net)) return null;
  return {
    indexFuturesNet: net,
    tradeDate: date,
    priorNet: Number.isFinite(priorNet) ? priorNet : null,
    priorDate: priorDate ?? null,
    delta: Number.isFinite(priorNet) ? net - priorNet : null,
  };
}

/* ---------- Walk-forward backtest ---------- */

// A directional call needs a real move (≥0.20%) to count; flat scratches are misses. NEUTRAL wins inside ±0.35%.
function gradeMove(bias, movePct) {
  if (bias === "BULLISH") return movePct >= MIN_DIRECTIONAL_MOVE_PCT;
  if (bias === "BEARISH") return movePct <= -MIN_DIRECTIONAL_MOVE_PCT;
  return Math.abs(movePct) < NEUTRAL_MAX_MOVE_PCT;
}

function backtest(candles, feedKey, feed, vixByDate) {
  const rows = [];
  const start = Math.max(WINDOW_SESSIONS + 1, candles.length - BACKTEST_TRANSITIONS);
  for (let t = start; t < candles.length; t++) {
    const hist = candles.slice(0, t);
    const prior = hist[hist.length - 1];
    const p = predictFrom(hist, {
      fii: fiiFor(prior.date, hist[hist.length - 2]?.date, feed),
      oc: eodOptionChain(feedKey, prior.date, feed),
      vix: vixByDate.get(prior.date) ?? null,
    });
    const actual = candles[t];
    const movePts = actual.close - prior.close;
    rows.push({
      date: actual.date,
      priorDate: prior.date,
      priorClose: round2(prior.close),
      score: p.score,
      bias: p.bias,
      biasLabel: p.biasLabel,
      pattern: p.factors.regime.pattern,
      exhaustion: p.factors.exhaustion.guard,
      regimeGuard: p.regimeGuard,
      tone: p.tone,
      actualClose: round2(actual.close),
      movePts: round2(movePts),
      movePct: round2((movePts / prior.close) * 100),
      hit: gradeMove(p.bias, (movePts / prior.close) * 100),
    });
  }
  const hits = rows.filter((r) => r.hit).length;
  const directional = rows.filter((r) => r.bias !== "NEUTRAL");
  const directionalHits = directional.filter((r) => r.hit).length;
  return {
    rows,
    backtestAccuracyPct: rows.length ? round1((hits / rows.length) * 100) : null,
    directionalAccuracyPct: directional.length ? round1((directionalHits / directional.length) * 100) : null,
    directionalCalls: directional.length,
  };
}

/* ---------- Public entry point ---------- */

function nextSessionDate(lastCompleted, now = new Date()) {
  const today = istDateString(now);
  const mins = istMinutes(now);
  if (!isWeekend(today) && today > lastCompleted) {
    const todayHasCandle = (readDailyCandles(INDICES[0].token, today) || []).some((c) => c.date === today);
    // Before the close today is still ahead; past 09:30 with no candle for today, today is an exchange holiday.
    if (mins < SESSION_CLOSE_MINS && (todayHasCandle || mins < HOLIDAY_DETECT_MINS)) return today;
    return nextWeekday(today);
  }
  return nextWeekday(lastCompleted > today ? lastCompleted : today);
}

let refreshing = null;

// Candles come from SQLite (refetched from Kite at most every 6 h or after the close); scoring is cheap and reruns per call.
export async function predictNextDay({ refresh = false, now = new Date() } = {}) {
  if (!getDb()) throw new Error("SQLite unavailable; the predictor caches daily candles in trading.db");
  let fetchError = null;
  if (refresh || !cacheIsFresh(now)) {
    try {
      refreshing ||= refreshCandles(now).finally(() => { refreshing = null; });
      await refreshing;
    } catch (err) {
      fetchError = err.message;
      console.warn(`Predictor candle refresh failed: ${err.message}`);
    }
  }
  // The live prediction plus every backtest row reads the prior session's chain: the last BACKTEST_TRANSITIONS + 1 dates.
  // One extra prior date so the oldest backtest row can compute its FII day-over-day change.
  const ocDates = completedCandles(INDICES[0].token, now).slice(-(BACKTEST_TRANSITIONS + 2)).map((c) => c.date);
  backfilling ||= backfillNseArchives(ocDates).finally(() => { backfilling = null; });
  const nseBackfill = await backfilling;

  const feed = readFeed();
  const vixCandles = completedCandles(VIX_TOKEN, now);
  const vixByDate = new Map(vixCandles.map((c) => [c.date, c.close]));
  const latestVix = vixCandles[vixCandles.length - 1] || null;

  const indices = {};
  let lastCompleted = null;
  for (const idx of INDICES) {
    const candles = completedCandles(idx.token, now);
    if (candles.length < WINDOW_SESSIONS + 2) {
      indices[idx.key] = { key: idx.key, label: idx.label, error: `Only ${candles.length} completed sessions cached` };
      continue;
    }
    const last = candles[candles.length - 1];
    if (!lastCompleted || last.date > lastCompleted) lastCompleted = last.date;
    const prediction = predictFrom(candles, {
      fii: fiiFor(last.date, candles[candles.length - 2]?.date, feed),
      oc: eodOptionChain(idx.feedKey, last.date, feed),
      vix: vixByDate.get(last.date) ?? null,
    });
    const bt = backtest(candles, idx.feedKey, feed, vixByDate);
    indices[idx.key] = {
      key: idx.key,
      label: idx.label,
      ...prediction,
      backtestAccuracyPct: bt.backtestAccuracyPct,
      directionalAccuracyPct: bt.directionalAccuracyPct,
      directionalCalls: bt.directionalCalls,
      backtest: bt.rows,
      sessions: candles.slice(-WINDOW_SESSIONS).map((c) => ({ date: c.date, close: round2(c.close) })),
    };
  }

  const nextSession = lastCompleted ? nextSessionDate(lastCompleted, now) : null;
  return {
    ok: true,
    generatedAt: now.toISOString(),
    candlesFetchedAt: readMeta(META_FETCHED_AT),
    lastCompletedSession: lastCompleted,
    nextSessionDate: nextSession,
    nextSessionLabel: nextSession ? longDate(nextSession) : null,
    vix: latestVix ? { value: round2(latestVix.close), date: latestVix.date } : null,
    model: {
      windowSessions: WINDOW_SESSIONS,
      backtestTransitions: BACKTEST_TRANSITIONS,
      biasThreshold: BIAS_THRESHOLD,
      minDirectionalMovePct: MIN_DIRECTIONAL_MOVE_PCT,
      neutralMaxMovePct: NEUTRAL_MAX_MOVE_PCT,
      regimeGuardCap: REGIME_GUARD_CAP,
      exhaustionRet2dPct: EXHAUSTION_RET2D_PCT,
      fiiDeltaFull: FII_DELTA_FULL,
    },
    indices,
    fetchError,
    nseBackfill,
  };
}
