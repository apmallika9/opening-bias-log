import { INDEX_CONFIG } from "./index-config.js";

/*
 * Live intraday OI-flow read built from the stored intraday snapshots (scripts/update-feed.js indexRecord).
 *
 * Flow is measured on the strikes present in both snapshots, so a shift of the tracked strike window cannot fake
 * a change. Balance is (put change - call change) / (|put change| + |call change|): +1 is all put writing or call
 * covering (bullish), -1 is all call writing or put covering (bearish).
 */

export const FLOW_RULES = {
  warmupMins: 9 * 60 + 20,
  recentWindowMins: 15,
  alignBalance: 0.2,
  strongBalance: 0.5,
  reversalBalance: 0.6,
  minActivityPct: 0.5,
  straddleCrushPct: 8,
  nearExpiryStraddleCrushPct: 12,
  expiryStraddleCrushPct: 25,
  staleMins: 8,
  confirmMins: 3,
  tightenSlPct: 15,
};

const FEED_KEYS = { NIFTY: "nifty", BANKNIFTY: "banknifty", SENSEX: "sensex" };
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;

function snapshotMs(e) {
  const ms = Date.parse(e?.at || "");
  return Number.isFinite(ms) ? ms : null;
}

function istMins(ms) {
  const d = new Date(ms + 330 * 60000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function hasChain(x) {
  return Boolean(x?.oiMap && Object.keys(x.oiMap).length >= 10 && x.spot > 0);
}

export function oiChange(fromMap, toMap) {
  let call = 0, put = 0, callFrom = 0, putFrom = 0, callTo = 0, putTo = 0;
  for (const strike of Object.keys(toMap || {})) {
    const a = fromMap?.[strike];
    const b = toMap[strike];
    if (!a || !b) continue;
    const ac = Number(a.ce) || 0, ap = Number(a.pe) || 0, bc = Number(b.ce) || 0, bp = Number(b.pe) || 0;
    // A zero on either end is usually a missing quote rather than a real change.
    if ((ac > 0) !== (bc > 0) || (ap > 0) !== (bp > 0)) continue;
    callFrom += ac; putFrom += ap; callTo += bc; putTo += bp;
    call += bc - ac; put += bp - ap;
  }
  const moved = Math.abs(call) + Math.abs(put);
  const total = callFrom + putFrom;
  return {
    call,
    put,
    balance: moved > 0 ? (put - call) / moved : 0,
    activityPct: total > 0 ? (moved / total) * 100 : 0,
    pcrFrom: callFrom > 0 ? putFrom / callFrom : null,
    pcrTo: callTo > 0 ? putTo / callTo : null,
  };
}

// Accumulates one day's snapshots and exposes the latest flow read per index.
export function createFlowState(dateIst) {
  return { dateIst, indices: {} };
}

export function ingestSnapshot(state, entry) {
  const ms = snapshotMs(entry);
  if (ms === null || entry.dateIst !== state.dateIst) return;
  const mins = istMins(ms);
  if (entry.phase === "POST_MARKET" || mins > 15 * 60 + 30) return;
  for (const [index, key] of Object.entries(FEED_KEYS)) {
    const x = entry[key];
    if (!hasChain(x)) continue;
    let s = state.indices[index];
    if (!s || s.expiry !== x.expiry) {
      s = state.indices[index] = { expiry: x.expiry, base: null, openStraddle: null, recent: [], lastMs: 0 };
    }
    if (ms <= s.lastMs) continue;
    s.lastMs = ms;
    const snap = {
      ms, mins, spot: x.spot, oiMap: x.oiMap, pcr: x.pcr,
      straddle: Number(x.edges?.straddle) || 0,
      futPrice: Number(x.edges?.futPrice) || 0,
      vwap: Number(x.edges?.vwap) || 0,
    };
    if (!s.base) s.base = snap;
    const live = entry.phase !== "PRE_MARKET" && mins >= 9 * 60 + 15;
    if (!live) {
      // The last pre-open snapshot is the cleanest baseline for the day's change.
      s.base = snap;
      continue;
    }
    if (!s.openStraddle && snap.straddle > 0 && mins <= 9 * 60 + 25) s.openStraddle = snap.straddle;
    s.recent.push(snap);
    const cutoff = ms - (FLOW_RULES.recentWindowMins + 10) * 60000;
    while (s.recent.length > 2 && s.recent[0].ms < cutoff) s.recent.shift();
  }
}

export function flowRead(state, index, nowMs = Date.now()) {
  const s = state?.indices?.[index];
  const cur = s?.recent?.at(-1);
  if (!cur) return null;
  const day = oiChange(s.base.oiMap, cur.oiMap);
  const target = cur.ms - FLOW_RULES.recentWindowMins * 60000;
  let ref = s.recent[0];
  for (const snap of s.recent) {
    if (snap.ms <= target) ref = snap; else break;
  }
  const recent = oiChange(ref.oiMap, cur.oiMap);
  const recentSpanMins = Math.round((cur.ms - ref.ms) / 60000);
  const step = INDEX_CONFIG[index]?.strikeStep || 50;
  const balance = day.activityPct >= FLOW_RULES.minActivityPct ? day.balance : 0;
  const recentBalance = recentSpanMins >= 8 && recent.activityPct >= FLOW_RULES.minActivityPct ? recent.balance : 0;
  const bias = balance >= FLOW_RULES.alignBalance ? "BULLISH" : balance <= -FLOW_RULES.alignBalance ? "BEARISH" : "MIXED";
  // The ATM strike hops between snapshots, so use the median of the last few straddles.
  const straddles = s.recent.slice(-3).map((x) => x.straddle).filter((v) => v > 0).sort((a, b) => a - b);
  const straddle = straddles.length ? straddles[Math.floor(straddles.length / 2)] : 0;
  const dte = s.expiry ? Math.round((Date.parse(s.expiry) - Date.parse(state.dateIst)) / 86400000) : null;
  return {
    index,
    atMs: cur.ms,
    mins: cur.mins,
    stale: nowMs - cur.ms > FLOW_RULES.staleMins * 60000,
    warmedUp: cur.mins >= FLOW_RULES.warmupMins,
    expiry: s.expiry,
    daysToExpiry: Number.isFinite(dte) ? dte : null,
    spot: cur.spot,
    callOiChange: Math.round(day.call),
    putOiChange: Math.round(day.put),
    flowBalance: r2(balance),
    flowBias: bias,
    recentCallOiChange: Math.round(recent.call),
    recentPutOiChange: Math.round(recent.put),
    recentFlowBalance: r2(recentBalance),
    recentSpanMins,
    recentSpotMove: r2(cur.spot - ref.spot),
    recentSpotSteps: r1((cur.spot - ref.spot) / step),
    pcr: day.pcrTo ? r2(day.pcrTo) : null,
    pcrBase: day.pcrFrom ? r2(day.pcrFrom) : null,
    pcrChange: day.pcrTo && day.pcrFrom ? r2(day.pcrTo - day.pcrFrom) : null,
    straddle: straddle || null,
    openStraddle: s.openStraddle || null,
    straddleFromOpenPct: s.openStraddle && straddle ? r1(((straddle - s.openStraddle) / s.openStraddle) * 100) : null,
    futPrice: cur.futPrice || null,
    vwap: cur.vwap || null,
    aboveVwap: cur.futPrice > 0 && cur.vwap > 0 ? cur.futPrice > cur.vwap : null,
  };
}

const dirOf = (side) => (side === "CE" ? 1 : -1);

function vwapAgainst(flow, side) {
  if (flow.aboveVwap === null) return false;
  return side === "CE" ? !flow.aboveVwap : flow.aboveVwap;
}

function crushLimit(flow, isExpiryDay) {
  if (isExpiryDay || flow.daysToExpiry === 0) return FLOW_RULES.expiryStraddleCrushPct;
  if (flow.daysToExpiry !== null && flow.daysToExpiry <= 1) return FLOW_RULES.nearExpiryStraddleCrushPct;
  return FLOW_RULES.straddleCrushPct;
}

// Returns { ok, reason } for entering a CE/PE breakout under the current flow.
export function entryGate(flow, side, { isExpiryDay = false } = {}) {
  if (!flow || flow.stale) return { ok: true, reason: "NO_FLOW_DATA" };
  if (!flow.warmedUp) return { ok: false, reason: "FLOW_WARMUP" };
  const dir = dirOf(side);
  const day = flow.flowBalance * dir;
  const recent = flow.recentFlowBalance * dir;
  if (day <= -FLOW_RULES.alignBalance) return { ok: false, reason: "OI_AGAINST" };
  if (day < FLOW_RULES.alignBalance) return { ok: false, reason: "OI_UNCONFIRMED" };
  if (recent <= -FLOW_RULES.reversalBalance) return { ok: false, reason: "OI_TURNING" };
  if (vwapAgainst(flow, side)) return { ok: false, reason: "VWAP_AGAINST" };
  if (flow.straddleFromOpenPct !== null && flow.straddleFromOpenPct <= -crushLimit(flow, isExpiryDay)
    && day < FLOW_RULES.strongBalance) {
    return { ok: false, reason: "PREMIUM_DECAY" };
  }
  return { ok: true, reason: "FLOW_OK" };
}

// Returns "OK", "WEAKENING" or "REVERSED" for an open CE/PE position.
export function holdCheck(flow, side) {
  if (!flow || flow.stale) return "OK";
  const dir = dirOf(side);
  const day = flow.flowBalance * dir;
  const recent = flow.recentFlowBalance * dir;
  const against = vwapAgainst(flow, side);
  if (against && day <= -FLOW_RULES.alignBalance) return "REVERSED";
  if (against && recent <= -FLOW_RULES.reversalBalance && day < FLOW_RULES.alignBalance) return "REVERSED";
  if ((against && recent < 0) || (recent <= -FLOW_RULES.reversalBalance && day < FLOW_RULES.strongBalance)) return "WEAKENING";
  return "OK";
}

export const FLOW_REASON_TEXT = {
  NO_FLOW_DATA: "Live OI data unavailable",
  FLOW_WARMUP: "Waiting for OI flow to settle (09:20)",
  OI_AGAINST: "OI flow is against this trade",
  OI_UNCONFIRMED: "OI flow is not confirming this trade",
  OI_TURNING: "OI flow is turning against this trade",
  PREMIUM_DECAY: "Premiums are decaying",
  VWAP_AGAINST: "Futures are on the wrong side of VWAP",
  FLOW_OK: "OI flow supports this trade",
};
