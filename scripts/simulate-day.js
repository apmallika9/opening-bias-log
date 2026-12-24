// Replays one IST day of stored intraday bars through the ENTRY -> CONTINUE HOLDING -> EXIT state machine,
// entirely in memory (live bias_signals rows are never touched).
//
//   npm run simulate -- --date=2026-12-24 --index=ALL --minStrength=3 --slPts=80 --trailPts=20
//
// Bar sources, in order: SQLite intraday_snapshots, intraday-history.json, oi-history-<date>.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT } from "./feed-store.js";
import { getKiteSession, istDateString } from "./kite-auth.js";
import { loadBfoInstruments, loadNfoInstruments, nearestFuture } from "./kite-data.js";
import { fmtStrike } from "./format.js";
import { insertSnapshot, listSnapshotDates, readSnapshotRowsForDate } from "./db.js";
import {
  MILESTONE_THRESHOLDS,
  SCALP_THRESHOLDS,
  formatContinueLine,
  formatEntryLine,
  formatExitLine,
} from "./signal-tracker.js";
import { INDEX_CONFIG } from "./index-config.js";

export function parseTimeMinutes(label) {
  const m = String(label || "").match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  return h * 60 + min;
}

const DATA_DIR = "/data";
const SESSION_START_MINS = 9 * 60 + 15;
const SESSION_END_MINS = 15 * 60 + 30;
const EOD_MINS = 15 * 60 + 25;
const OI_HISTORY_NEAR_WINDOW = INDEX_CONFIG.NIFTY.nearWallRange;
const DEFAULT_SL_PTS = INDEX_CONFIG.NIFTY.slPts;
const DEFAULT_SL_MULTIPLIER = 1.0;
const DEFAULT_TRAIL_PTS = INDEX_CONFIG.NIFTY.trailPts;
const MORNING_BACKFILL_CUTOFF_MINS = 9 * 60 + 20;
const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const SPOT_TOKENS = { NIFTY: 256265, BANKNIFTY: 260105, SENSEX: 265 };

// code: the API name; label: the name used in Telegram-style messages; cfg: key in INDEX_CONFIG.
const INDICES = [
  { key: "nifty", code: "NIFTY", label: "NIFTY", cfg: "NIFTY" },
  { key: "banknifty", code: "BANKNIFTY", label: "BANK NIFTY", cfg: "BANKNIFTY" },
  { key: "sensex", code: "SENSEX", label: "SENSEX", cfg: "SENSEX" },
];

const round1 = (v) => Math.round(v * 10) / 10;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Accepts "24 Dec 2026, 01:05 pm IST", "01:05 pm", "13:05" and "09:15". Old "00:46 pm" labels read as 12:46.
export function resolveIndices(value) {
  const key = String(value || "ALL").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!key || key === "all") return INDICES;
  const hit = INDICES.find((ix) => ix.key === key);
  return hit ? [hit] : null;
}

/* ---------- Sources ---------- */

function readJson(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  } catch (err) {
    console.warn(`Could not read ${file}: ${err.message}`);
    return null;
  }
}

// Entries of the first intraday-history.json that has any.
function readHistoryEntries() {
  for (const file of [path.join(ROOT, "intraday-history.json"), path.join(DATA_DIR, "intraday-history.json")]) {
    const entries = readJson(file)?.entries;
    if (Array.isArray(entries) && entries.length) return entries;
  }
  return [];
}

// date -> file path for oi-history-<date>.json, preferring the persistent volume.
function oiHistoryFiles() {
  const out = new Map();
  for (const dir of [DATA_DIR, ROOT]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = name.match(/^oi-history-(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && !out.has(m[1])) out.set(m[1], path.join(dir, name));
    }
  }
  return out;
}

// Last N weekday dates (Mon-Fri) up to fromDateIst, newest first.
export function recentWeekdays(count = 10, fromDateIst = istDateString()) {
  const out = [];
  const d = new Date(`${fromDateIst}T12:00:00Z`);
  while (out.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}

function isWeekdayNotFuture(dateIst) {
  if (!DATE_RE.test(dateIst)) return false;
  if (dateIst > istDateString()) return false;
  const dow = new Date(`${dateIst}T12:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6;
}

// Every IST day with stored data plus the last 10 weekdays, newest first.
export function listAvailableDates() {
  const dates = new Set(recentWeekdays(10));
  try {
    for (const d of listSnapshotDates() || []) dates.add(d);
  } catch (err) {
    console.warn(`Snapshot date lookup failed: ${err.message}`);
  }
  for (const e of readHistoryEntries()) if (e?.dateIst) dates.add(e.dateIst);
  for (const d of oiHistoryFiles().keys()) dates.add(d);
  return [...dates].filter((d) => DATE_RE.test(d)).sort().reverse();
}

/* ---------- Bar loading ---------- */

function snapshotIndex(rec) {
  if (!rec) return null;
  return {
    spot: num(rec.spot),
    bull: Number(rec.score?.bull) || 0,
    bear: Number(rec.score?.bear) || 0,
    pinning: Boolean(rec.edges?.pinning),
    storedSide: rec.bias || null,
    suggestedStrike: rec.suggestedStrike || null,
    suggestedPremium: num(rec.suggestedPremium),
    nearR: num(rec.nearR),
    nearS: num(rec.nearS),
    entryTrigger: num(rec.entryTrigger),
    hardStopLoss: num(rec.hardStopLoss),
    premium: null,
  };
}

function barsFromSnapshots(entries) {
  const seen = new Set();
  return entries
    .map((e, order) => ({ e, order, minute: parseTimeMinutes(e?.timestampIst) }))
    .filter(({ minute }) => minute !== null && minute >= SESSION_START_MINS && minute <= SESSION_END_MINS)
    .sort((a, b) => a.minute - b.minute || a.order - b.order)
    .filter(({ minute }) => (seen.has(minute) ? false : seen.add(minute)))
    .map(({ e, minute }) => ({
      minute,
      timeIst: hhmm(minute),
      indices: Object.fromEntries(INDICES.map((ix) => [ix.code, snapshotIndex(e[ix.key])])),
    }));
}

// oi-history files hold NIFTY 5-min OHLC + option-chain OI only, with no 4-group scores. Strength is a proxy from
// four groups the file can support: OI flow, PCR trend, futures vs VWAP with basis, and spot momentum.
function barsFromOiHistory(payload) {
  const bars = Array.isArray(payload?.bars) ? payload.bars : [];
  let cumPv = 0;
  let cumVol = 0;
  let prev = null;
  const out = [];
  for (const b of bars) {
    const minute = parseTimeMinutes(b.timeIst);
    const spot = num(b.spot?.close);
    if (minute === null || !spot || minute < SESSION_START_MINS || minute > SESSION_END_MINS) continue;
    const fut = b.futures;
    let vwap = null;
    if (fut?.volume > 0) {
      cumPv += ((fut.high + fut.low + fut.close) / 3) * fut.volume;
      cumVol += fut.volume;
      vwap = cumPv / cumVol;
    }
    const basis = fut?.close ? fut.close - spot : null;
    const groups = { oiFlow: 0, pcr: 0, futures: 0, momentum: 0 };
    if (prev) {
      const dPut = (b.totalPutOi || 0) - (prev.totalPutOi || 0);
      const dCall = (b.totalCallOi || 0) - (prev.totalCallOi || 0);
      if (dPut > dCall && dPut > 0) groups.oiFlow = 1;
      else if (dCall > dPut && dCall > 0) groups.oiFlow = -1;
      if (b.pcr != null && prev.pcr != null) {
        if (b.pcr > prev.pcr && b.pcr >= 1) groups.pcr = 1;
        else if (b.pcr < prev.pcr && b.pcr < 1) groups.pcr = -1;
      }
      if (vwap && basis !== null && prev.basis !== null) {
        if (fut.close > vwap && basis > prev.basis) groups.futures = 1;
        else if (fut.close < vwap && basis < prev.basis) groups.futures = -1;
      }
      if (spot > b.spot.open && spot > prev.spot) groups.momentum = 1;
      else if (spot < b.spot.open && spot < prev.spot) groups.momentum = -1;
    }
    const strikes = b.strikes || {};
    let nearR = null;
    let nearS = null;
    let maxCe = -1;
    let maxPe = -1;
    for (const [k, v] of Object.entries(strikes)) {
      const strike = Number(k);
      if (strike >= spot && strike - spot <= OI_HISTORY_NEAR_WINDOW && (v?.ce?.oi ?? -1) > maxCe) { maxCe = v.ce.oi; nearR = strike; }
      if (strike <= spot && spot - strike <= OI_HISTORY_NEAR_WINDOW && (v?.pe?.oi ?? -1) > maxPe) { maxPe = v.pe.oi; nearS = strike; }
    }
    const votes = Object.values(groups);
    out.push({
      minute,
      timeIst: hhmm(minute),
      indices: {
        NIFTY: {
          spot,
          bull: votes.filter((v) => v === 1).length,
          bear: votes.filter((v) => v === -1).length,
          pinning: false,
          storedSide: null,
          suggestedStrike: null,
          suggestedPremium: null,
          nearR,
          nearS,
          entryTrigger: null,
          hardStopLoss: null,
          premium: (strike, side) => num(strikes[String(strike)]?.[side === "CE" ? "ce" : "pe"]?.close),
        },
      },
    });
    prev = { totalPutOi: b.totalPutOi, totalCallOi: b.totalCallOi, pcr: b.pcr, basis, spot };
  }
  return out;
}

export function loadDayBars(dateIst) {
  let rows = null;
  try {
    rows = readSnapshotRowsForDate(dateIst);
  } catch (err) {
    console.warn(`SQLite snapshot read failed: ${err.message}`);
  }
  if (rows?.length) {
    const entries = rows.map((r) => ({ ...(r.payload || {}), timestampIst: r.payload?.timestampIst || r.timeIst }));
    return { source: "sqlite", bars: barsFromSnapshots(entries) };
  }

  const entries = readHistoryEntries().filter((e) => e?.dateIst === dateIst);
  if (entries.length) return { source: "intraday-history.json", bars: barsFromSnapshots(entries) };

  const payload = readJson(oiHistoryFiles().get(dateIst) || "");
  if (payload?.bars?.length) {
    return {
      source: `oi-history-${dateIst}.json`,
      note: "NIFTY only; strength is a proxy (OI flow, PCR trend, futures vs VWAP, momentum), not the live 4-group score.",
      bars: barsFromOiHistory(payload),
    };
  }
  return { source: "none", bars: [] };
}

/* ---------- State machine ---------- */

function sideFor(d, minStrength) {
  if (d.pinning) return "NEUTRAL";
  if (d.bull >= minStrength && d.bull > d.bear) return "CE";
  if (d.bear >= minStrength && d.bear > d.bull) return "PE";
  return "NEUTRAL";
}

const strikeNumber = (strike) => Number(String(strike).replace(/,/g, "").match(/\d+/)?.[0]);
const strengthOf = (bias, d) => (bias === "CE" ? d?.bull : d?.bear) ?? 0;
const pointsFor = (bias, from, to) => round1(bias === "CE" ? to - from : from - to);
const slBreached = (bias, sl, spot) => Boolean(sl) && (bias === "CE" ? spot < sl : spot > sl);

// Stop in force for a trade. Once trailed, the stop moves to the entry spot (never loosens past the fixed stop).
function effectiveStop(t) {
  if (!t.trailed) return t.hardStopLoss;
  if (!t.hardStopLoss) return t.entrySpot;
  return t.bias === "CE" ? Math.max(t.hardStopLoss, t.entrySpot) : Math.min(t.hardStopLoss, t.entrySpot);
}

// Dynamic stop-loss at entry time: always computed from entrySpot and INDEX_CONFIG[index].slPts * slMultiplier,
// ignoring any old stored hardStopLoss inside intraday_snapshots.
function planFor(d, side, ix, slMultiplier) {
  const cfg = INDEX_CONFIG[ix.cfg];
  const stored = d.storedSide === side;
  const step = cfg.strikeStep;
  const strikeNum = side === "CE" ? Math.floor(d.spot / step) * step : Math.ceil(d.spot / step) * step;
  const strike = stored && d.suggestedStrike ? d.suggestedStrike : `${fmtStrike(strikeNum)} ${side}`;

  const buf = cfg.triggerBuffer || 0;
  const entryTrigger = side === "CE"
    ? (d.nearR ? d.nearR + buf : null)
    : (d.nearS ? d.nearS - buf : null);

  let hardStopLoss = null;
  let levelsSource = "none";
  if (slMultiplier > 0) {
    const slDist = round1(cfg.slPts * slMultiplier);
    hardStopLoss = round1(side === "CE" ? d.spot - slDist : d.spot + slDist);
    levelsSource = "dynamic";
  }

  let optionPrice = null;
  if (d.premium) optionPrice = d.premium(strikeNumber(strike), side);
  else if (stored && d.suggestedStrike === strike) optionPrice = d.suggestedPremium;
  return { strike, entryTrigger: entryTrigger ?? null, hardStopLoss, levelsSource, optionPrice };
}

// Option price for an open trade's strike on this bar (oi-history: any strike; snapshots: only while still suggested).
function optionPriceFor(trade, d) {
  if (d.premium) return d.premium(strikeNumber(trade.strike), trade.bias);
  if (d.storedSide === trade.bias && d.suggestedStrike === trade.strike) return d.suggestedPremium;
  return null;
}

export function replayBars(bars, { indices = INDICES, minStrength = 3, slMultiplier = DEFAULT_SL_MULTIPLIER, trailPts = DEFAULT_TRAIL_PTS } = {}) {
  const events = [];
  const trades = [];
  const open = {};
  const lastIdx = bars.length - 1;

  const closeTrade = (ix, t, bar, spot, reason, d) => {
    const exitOpt = (d ? optionPriceFor(t, d) : null) ?? t.lastOptionPrice;
    const exitStrength = strengthOf(t.bias, d);
    const capturedIndexPts = pointsFor(t.bias, t.entrySpot, round1(spot));
    Object.assign(t, {
      status: "CLOSED",
      exitTimeIst: bar.timeIst,
      exitSpot: round1(spot),
      exitReason: reason,
      exitStrength,
      exitOptionPrice: exitOpt ?? null,
      capturedIndexPts,
      peakIndexPts: pointsFor(t.bias, t.entrySpot, t.bestSpot),
      capturedOptionPts: t.entryOptionPrice && exitOpt ? round1(exitOpt - t.entryOptionPrice) : null,
    });
    t.hitScalpTarget = t.peakIndexPts >= (SCALP_THRESHOLDS[ix.label] || 25);
    delete open[ix.code];
    events.push({
      timeIst: bar.timeIst,
      type: "EXIT",
      index: ix.code,
      bias: t.bias,
      strength: exitStrength,
      spot: t.exitSpot,
      points: capturedIndexPts,
      reason,
      message: formatExitLine({ index: ix.label, prevBias: t.bias, strength: exitStrength, reason, capturedPts: capturedIndexPts }),
    });
  };

  bars.forEach((bar, i) => {
    const eod = bar.minute >= EOD_MINS || i === lastIdx;
    for (const ix of indices) {
      const d = bar.indices[ix.code];
      const t = open[ix.code];
      const spot = d?.spot;

      if (!spot) {
        // Missing data never moves a trade, except the final close at the last known spot.
        if (t && eod) closeTrade(ix, t, bar, t.lastSpot, "EOD_SESSION_CLOSE", null);
        continue;
      }

      if (t) {
        t.lastSpot = spot;
        if (t.bias === "CE" ? spot > t.bestSpot : spot < t.bestSpot) t.bestSpot = round1(spot);
        const opt = optionPriceFor(t, d);
        if (opt) t.lastOptionPrice = opt;

        const side = sideFor(d, minStrength);
        const activeCount = strengthOf(t.bias, d);
        const stop = effectiveStop(t);

        // 2-bar hysteresis on weakened strength: ignore stored bias === "NEUTRAL" and track numeric count.
        if (activeCount >= minStrength) {
          t.weakBarsCount = 0;
        } else if (activeCount === 2) {
          t.weakBarsCount = (t.weakBarsCount || 0) + 1;
        }

        let reason = null;
        if (slBreached(t.bias, stop, spot)) reason = t.trailed ? "TRAIL_STOP_BREACHED" : "HARD_SL_BREACHED";
        else if (side !== "NEUTRAL" && side !== t.bias) reason = "TREND_REVERSAL";
        else if (activeCount <= 1 || (activeCount === 2 && t.weakBarsCount >= 2)) reason = "TREND_WEAKENED_NEUTRAL";
        else if (eod) reason = "EOD_SESSION_CLOSE";

        if (reason) {
          closeTrade(ix, t, bar, spot, reason, d);
          // A reversal may open the new side on this bar; a stop-out or the close may not.
          if (reason !== "TREND_REVERSAL") continue;
        } else {
          const live = pointsFor(t.bias, t.entrySpot, spot);
          const { breakevenPts, targetPts } = MILESTONE_THRESHOLDS[ix.label] || MILESTONE_THRESHOLDS.NIFTY;
          for (const [key, pts] of [["breakeven", breakevenPts], ["target", targetPts]]) {
            if (t.milestones.some((m) => m.key === key) || live < pts) continue;
            t.milestones.push({ key, thresholdPts: pts, timeIst: bar.timeIst, livePts: live });
            events.push({
              timeIst: bar.timeIst,
              type: "CONTINUE_HOLDING",
              index: ix.code,
              bias: t.bias,
              strength: activeCount,
              spot: round1(spot),
              points: live,
              reason: null,
              message: formatContinueLine({ index: ix.label, bias: t.bias, strength: activeCount, livePts: live }),
            });
          }
          // Trail: once profit reaches the index's scaled trailPts, stop moves to the entry spot. Applies from the next bar.
          const cfg = INDEX_CONFIG[ix.cfg];
          const idxTrailPts = trailPts > 0 ? Math.round((trailPts / DEFAULT_TRAIL_PTS) * cfg.trailPts) : 0;
          if (idxTrailPts > 0 && !t.trailed && live >= idxTrailPts) t.trailed = true;
          continue;
        }
      }

      if (eod) continue;
      const side = sideFor(d, minStrength);
      if (side === "NEUTRAL") continue;
      const plan = planFor(d, side, ix, slMultiplier);
      // Same guard as live: never open a trade that is already beyond its own stop.
      if (slBreached(side, plan.hardStopLoss, spot)) continue;
      const strength = strengthOf(side, d);
      const trade = {
        index: ix.code,
        label: ix.label,
        bias: side,
        status: "OPEN",
        strike: plan.strike,
        entryTimeIst: bar.timeIst,
        entrySpot: round1(spot),
        entryStrength: strength,
        entryTrigger: plan.entryTrigger,
        hardStopLoss: plan.hardStopLoss,
        levelsSource: plan.levelsSource,
        trailed: false,
        weakBarsCount: 0,
        entryOptionPrice: plan.optionPrice ?? null,
        bestSpot: round1(spot),
        lastSpot: spot,
        lastOptionPrice: plan.optionPrice ?? null,
        milestones: [],
      };
      open[ix.code] = trade;
      trades.push(trade);
      events.push({
        timeIst: bar.timeIst,
        type: "ENTRY",
        index: ix.code,
        bias: side,
        strength,
        spot: trade.entrySpot,
        points: null,
        reason: null,
        message: formatEntryLine({ index: ix.label, bias: side, strike: trade.strike, strength }),
      });
    }
  });

  for (const t of trades) {
    delete t.lastSpot;
    delete t.lastOptionPrice;
  }
  return { events, trades };
}

export function summarizeTrades(trades) {
  const closed = trades.filter((t) => t.status === "CLOSED");
  const wins = closed.filter((t) => t.capturedIndexPts > 0).length;
  const sum = (list, key) => round1(list.reduce((acc, t) => acc + (Number(t[key]) || 0), 0));
  const withOpt = closed.filter((t) => t.capturedOptionPts !== null && t.capturedOptionPts !== undefined);
  const scalpHits = closed.filter((t) => t.hitScalpTarget).length;
  const exitReasons = {};
  for (const t of closed) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
  return {
    totalTrades: trades.length,
    closedTrades: closed.length,
    wins,
    losses: closed.length - wins,
    winRatePct: closed.length ? round1((wins / closed.length) * 100) : 0,
    netIndexPts: sum(closed, "capturedIndexPts"),
    totalPeakPts: sum(closed, "peakIndexPts"),
    netOptionPts: withOpt.length ? sum(withOpt, "capturedOptionPts") : null,
    optionPricedTrades: withOpt.length,
    scalpHits,
    scalpHitRatePct: closed.length ? round1((scalpHits / closed.length) * 100) : 0,
    exitReasons,
  };
}

function serializeTrade(t) {
  return {
    index: t.index,
    bias: t.bias,
    strike: t.strike,
    status: t.status,
    entryTimeIst: t.entryTimeIst,
    exitTimeIst: t.exitTimeIst ?? null,
    entrySpot: t.entrySpot,
    exitSpot: t.exitSpot ?? null,
    entryStrength: t.entryStrength,
    exitStrength: t.exitStrength ?? null,
    entryTrigger: t.entryTrigger,
    hardStopLoss: t.hardStopLoss,
    levelsSource: t.levelsSource,
    trailed: t.trailed,
    entryOptionPrice: t.entryOptionPrice,
    exitOptionPrice: t.exitOptionPrice ?? null,
    capturedIndexPts: t.capturedIndexPts ?? null,
    peakIndexPts: t.peakIndexPts ?? null,
    capturedOptionPts: t.capturedOptionPts ?? null,
    hitScalpTarget: Boolean(t.hitScalpTarget),
    exitReason: t.exitReason ?? null,
    milestones: t.milestones,
  };
}

// Bars for the UI: spot, bull/bear group counts and the side each index would take at this minStrength.
function serializeBars(bars, minStrength) {
  return bars.map((b) => ({
    timeIst: b.timeIst,
    indices: Object.fromEntries(INDICES.map((ix) => {
      const d = b.indices[ix.code];
      return [ix.code, d ? { spot: d.spot, bull: d.bull, bear: d.bear, side: sideFor(d, minStrength) } : null];
    })),
  }));
}

function parseNonNegative(value, fallback, name) {
  if (value === undefined || value === null || value === "") return { value: fallback };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return { error: `${name} must be a number ≥ 0 (0 disables)` };
  return { value: n };
}

/* ---------- Morning backfill via Kite Historical Candles ---------- */

async function fetchKiteCandles5m(headers, token, dateIst, toTimeIst) {
  const q = new URLSearchParams({
    from: `${dateIst} 09:15:00`,
    to: `${dateIst} ${toTimeIst}:00`,
  });
  const res = await fetch(`${KITE_HIST_BASE}/${token}/5minute?${q}`, { headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Kite historical HTTP ${res.status} (token ${token}): ${body?.message || res.statusText}`);
  return Array.isArray(body?.data?.candles) ? body.data.candles : [];
}

function indexCandlesByHhmm(candles) {
  const map = new Map();
  for (const c of candles) {
    const m = String(c?.[0] || "").match(/T(\d{2}:\d{2})/);
    if (!m) continue;
    map.set(m[1], {
      open: Number(c[1]) || 0,
      high: Number(c[2]) || 0,
      low: Number(c[3]) || 0,
      close: Number(c[4]) || 0,
      volume: Number(c[5]) || 0,
    });
  }
  return map;
}

const MIN_FULL_DAY_BARS = 70;

export async function backfillDayBars(dateIst, toTimeIst = "15:30") {
  const cutoffMins = parseTimeMinutes(toTimeIst);
  if (cutoffMins === null || cutoffMins <= SESSION_START_MINS) return { inserted: 0, warning: null };

  let session;
  try {
    session = await getKiteSession();
  } catch (err) {
    return { inserted: 0, warning: `Backfill skipped for ${dateIst}: ${err.message}` };
  }
  const headers = {
    "X-Kite-Version": "3",
    Authorization: `token ${session.apiKey}:${session.accessToken}`,
  };

  // Fetch spot 5m candles for NIFTY (256265), BANKNIFTY (260105), SENSEX (265).
  const spotMaps = {};
  let saw403 = false;
  let lastErr = null;
  for (const [code, token] of Object.entries(SPOT_TOKENS)) {
    try {
      spotMaps[code] = indexCandlesByHhmm(await fetchKiteCandles5m(headers, token, dateIst, toTimeIst));
    } catch (err) {
      if (String(err.message).includes("HTTP 403")) saw403 = true;
      lastErr = err.message;
      console.warn(`Backfill spot ${code} (${dateIst}) skipped: ${err.message}`);
      spotMaps[code] = new Map();
    }
  }

  // Best-effort current-month futures for VWAP & basis.
  const futMaps = { NIFTY: new Map(), BANKNIFTY: new Map(), SENSEX: new Map() };
  try {
    const nfo = await loadNfoInstruments(session);
    for (const code of ["NIFTY", "BANKNIFTY"]) {
      const row = nearestFuture(nfo, code, dateIst);
      if (row?.instrument_token) {
        futMaps[code] = indexCandlesByHhmm(await fetchKiteCandles5m(headers, row.instrument_token, dateIst, toTimeIst));
      }
    }
  } catch (err) {
    console.warn(`Backfill NFO futures (${dateIst}) skipped: ${err.message}`);
  }
  try {
    const bfo = await loadBfoInstruments(session);
    const row = nearestFuture(bfo, "SENSEX", dateIst);
    if (row?.instrument_token) {
      futMaps.SENSEX = indexCandlesByHhmm(await fetchKiteCandles5m(headers, row.instrument_token, dateIst, toTimeIst));
    }
  } catch (err) {
    console.warn(`Backfill BFO futures (${dateIst}) skipped: ${err.message}`);
  }

  const inclusive = toTimeIst === "15:30";
  const allTimes = [...new Set(Object.values(spotMaps).flatMap((m) => [...m.keys()]))]
    .filter((t) => {
      const mins = parseTimeMinutes(t);
      return mins !== null && mins >= SESSION_START_MINS && (inclusive ? mins <= cutoffMins : mins < cutoffMins);
    })
    .sort();
  if (!allTimes.length) {
    const warning = saw403
      ? `Kite Historical API returned 403 for ${dateIst} (historical data add-on permission required).`
      : lastErr
        ? `Historical backfill failed for ${dateIst}: ${lastErr}`
        : `No historical candles returned for ${dateIst} (likely an NSE market holiday or no data).`;
    return { inserted: 0, warning };
  }

  const state = Object.fromEntries(INDICES.map((ix) => [ix.code, { openSpot: null, prevSpot: null, prevBasis: null, cumPv: 0, cumVol: 0 }]));
  let inserted = 0;

  for (const timeIst of allTimes) {
    const payload = { dateIst, timestampIst: timeIst, phase: "INTRADAY_5M", vix: null, backfilled: true };
    for (const ix of INDICES) {
      const sc = spotMaps[ix.code]?.get(timeIst);
      if (!sc || !(sc.close > 0)) continue;
      const st = state[ix.code];
      if (!st.openSpot) st.openSpot = sc.open || sc.close;
      const fc = futMaps[ix.code]?.get(timeIst);
      let vwap = null;
      if (fc && fc.volume > 0) {
        st.cumPv += ((fc.high + fc.low + fc.close) / 3) * fc.volume;
        st.cumVol += fc.volume;
        vwap = st.cumPv / st.cumVol;
      }
      const basis = fc?.close ? round1(fc.close - sc.close) : null;
      const basisDelta = basis !== null && st.prevBasis !== null ? round1(basis - st.prevBasis) : null;
      const noise = INDEX_CONFIG[ix.cfg].basisNoisePts;

      let bull = 0;
      let bear = 0;
      if (sc.close > sc.open) bull += 1;
      else if (sc.close < sc.open) bear += 1;
      if (sc.close > st.openSpot) bull += 1;
      else if (sc.close < st.openSpot) bear += 1;
      if (st.prevSpot !== null) {
        if (sc.close > st.prevSpot) bull += 1;
        else if (sc.close < st.prevSpot) bear += 1;
      }
      if (vwap && fc?.close) {
        if (fc.close > vwap && (basisDelta === null || basisDelta > -noise)) bull += 1;
        else if (fc.close < vwap && (basisDelta === null || basisDelta < noise)) bear += 1;
      } else if (sc.close > sc.open && sc.close > st.openSpot) {
        bull += 1;
      } else if (sc.close < sc.open && sc.close < st.openSpot) {
        bear += 1;
      }

      const bias = bull >= 3 && bull > bear ? "CE" : bear >= 3 && bear > bull ? "PE" : "NEUTRAL";
      payload[ix.key] = {
        spot: round1(sc.close),
        bias,
        score: { bull, bear },
        edges: {
          pinning: false,
          basis,
          basisDelta,
          aboveVwap: vwap && fc?.close ? fc.close > vwap : null,
        },
      };
      st.prevSpot = sc.close;
      if (basis !== null) st.prevBasis = basis;
    }

    if (insertSnapshot(payload)?.ok) inserted += 1;
  }

  return { inserted, warning: null };
}

export async function backfillMorningBars(dateIst, beforeTimeIst) {
  const { inserted } = await backfillDayBars(dateIst, beforeTimeIst);
  return inserted;
}

export async function simulateDay({ date, index = "ALL", minStrength = 3, slPts, slMultiplier, trailPts } = {}) {
  const dateIst = date || istDateString();
  if (!DATE_RE.test(dateIst)) return { ok: false, error: "date must be YYYY-MM-DD" };
  const indices = resolveIndices(index);
  if (!indices) return { ok: false, error: "index must be NIFTY, BANKNIFTY, SENSEX, or ALL" };
  const min = Number(minStrength);
  if (!Number.isInteger(min) || min < 1 || min > 4) return { ok: false, error: "minStrength must be an integer 1-4" };
  const sl = parseNonNegative(slPts, DEFAULT_SL_PTS, "slPts");
  if (sl.error) return { ok: false, error: sl.error };
  const mult = slMultiplier !== undefined && slMultiplier !== null && slMultiplier !== ""
    ? parseNonNegative(slMultiplier, DEFAULT_SL_MULTIPLIER, "slMultiplier")
    : { value: round1(sl.value / DEFAULT_SL_PTS) };
  if (mult.error) return { ok: false, error: mult.error };
  const trail = parseNonNegative(trailPts, DEFAULT_TRAIL_PTS, "trailPts");
  if (trail.error) return { ok: false, error: trail.error };

  let loaded = loadDayBars(dateIst);
  let backfilledBars = 0;
  let warning = null;
  const needsFullBackfill = loaded.bars.length < MIN_FULL_DAY_BARS && isWeekdayNotFuture(dateIst);
  const needsMorningBackfill = loaded.bars.length > 0 && parseTimeMinutes(loaded.bars[0].timeIst) > MORNING_BACKFILL_CUTOFF_MINS && isWeekdayNotFuture(dateIst);
  if (needsFullBackfill || needsMorningBackfill) {
    const toTime = needsFullBackfill ? "15:30" : loaded.bars[0].timeIst;
    const bf = await backfillDayBars(dateIst, toTime);
    backfilledBars = bf.inserted;
    warning = bf.warning;
    if (backfilledBars > 0) loaded = loadDayBars(dateIst);
  }

  const { source, note, bars } = loaded;
  const { events, trades } = replayBars(bars, {
    indices,
    minStrength: min,
    slMultiplier: mult.value,
    trailPts: trail.value,
  });
  const byIndex = Object.fromEntries(indices.map((ix) => [ix.code, summarizeTrades(trades.filter((t) => t.index === ix.code))]));
  return {
    ok: true,
    date: dateIst,
    availableDates: listAvailableDates(),
    source,
    note: note || null,
    warning,
    backfilledBars,
    minStrength: min,
    slPts: sl.value,
    slMultiplier: mult.value,
    trailPts: trail.value,
    indexConfig: INDEX_CONFIG,
    indices: indices.map((ix) => ix.code),
    barCount: bars.length,
    firstBarIst: bars[0]?.timeIst || null,
    lastBarIst: bars[bars.length - 1]?.timeIst || null,
    bars: serializeBars(bars, min),
    events,
    trades: trades.map(serializeTrade),
    summary: summarizeTrades(trades),
    byIndex,
  };
}

/* ---------- CLI ---------- */

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([A-Za-z]+)(?:=(.*))?$/);
    if (!m) continue;
    opts[m[1]] = m[2] !== undefined ? m[2] : argv[i + 1]?.startsWith("--") ? "" : argv[++i];
  }
  return opts;
}

const signedPts = (v) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v}`);

function printTable(rows, columns) {
  const widths = columns.map(([label, get]) => Math.max(label.length, ...rows.map((r) => String(get(r)).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ");
  console.log(line(columns.map(([label]) => label)));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(columns.map(([, get]) => get(r))));
}

function printReport(r) {
  console.log(`\nSimulated day ${r.date} · ${r.indices.join(", ")} · minStrength ${r.minStrength}/4 · SL ${r.slPts} pts · trail ${r.trailPts} pts`);
  console.log(`Source: ${r.source} · ${r.barCount} bars${r.barCount ? ` (${r.firstBarIst}–${r.lastBarIst} IST)` : ""}`);
  if (r.note) console.log(`Note: ${r.note}`);
  if (!r.barCount) {
    console.log("No intraday bars stored for this date.");
    return;
  }

  console.log("\nTimeline");
  if (!r.events.length) console.log("  (no ENTRY / CONTINUE HOLDING / EXIT events)");
  for (const e of r.events) console.log(`  ${e.timeIst}  ${e.message}`);

  if (r.trades.length) {
    console.log("\nTrades");
    printTable(r.trades, [
      ["Index", (t) => t.index],
      ["Bias", (t) => t.bias],
      ["Strike", (t) => t.strike],
      ["Entry", (t) => `${t.entryTimeIst} @ ${t.entrySpot}`],
      ["Stop", (t) => (t.hardStopLoss ? `${t.hardStopLoss} (${t.levelsSource})` : "—")],
      ["Exit", (t) => `${t.exitTimeIst} @ ${t.exitSpot}`],
      ["Reason", (t) => t.exitReason],
      ["Captured", (t) => signedPts(t.capturedIndexPts)],
      ["Peak", (t) => signedPts(t.peakIndexPts)],
      ["Opt Pts", (t) => signedPts(t.capturedOptionPts)],
      ["Scalp", (t) => (t.hitScalpTarget ? "yes" : "no")],
    ]);
  }

  const s = r.summary;
  console.log("\nSummary");
  printTable([
    ...Object.entries(r.byIndex).filter(([, v]) => v.totalTrades).map(([index, v]) => ({ index, ...v })),
    { index: "ALL", ...s },
  ], [
    ["Index", (x) => x.index],
    ["Total Trades", (x) => x.totalTrades],
    ["Win Rate %", (x) => x.winRatePct],
    ["Net Index Points Secured", (x) => signedPts(x.netIndexPts)],
    ["Total Peak Points Available", (x) => signedPts(x.totalPeakPts)],
    ["Scalp Hit %", (x) => x.scalpHitRatePct],
  ]);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  const result = await simulateDay({
    date: args.date,
    index: args.index || "ALL",
    minStrength: args.minStrength ?? 3,
    slPts: args.slPts,
    slMultiplier: args.slMultiplier,
    trailPts: args.trailPts,
  });
  if (!result.ok) {
    console.error(result.error);
    process.exit(1);
  }
  if ("json" in args) console.log(JSON.stringify(result, null, 2));
  else printReport(result);
}
