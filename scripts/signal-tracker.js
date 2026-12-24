import {
  findOpenSignal,
  insertSignal,
  iterateSignalRows,
  latestSignals,
  listOpenSignals,
  openSignalIndices,
  readMeta,
  SIGNAL_DB_COLUMNS,
  signalSummaryByIndex,
  signalSummaryRow,
  updateSignal,
} from "./db.js";
import { INDEX_CONFIG } from "./index-config.js";

const INDEX_LABELS = {
  nifty: "NIFTY",
  banknifty: "BANK NIFTY",
  sensex: "SENSEX",
};

export const SCALP_THRESHOLDS = {
  NIFTY: 25,
  "BANK NIFTY": 60,
  SENSEX: 80,
};

// Profit milestones (index points from the alert or trigger spot) that trigger a CONTINUE HOLDING line.
export const MILESTONE_THRESHOLDS = {
  NIFTY: { breakevenPts: INDEX_CONFIG.NIFTY.trailPts, targetPts: INDEX_CONFIG.NIFTY.targetMinPts },
  "BANK NIFTY": { breakevenPts: INDEX_CONFIG.BANKNIFTY.trailPts, targetPts: INDEX_CONFIG.BANKNIFTY.targetMinPts },
  SENSEX: { breakevenPts: INDEX_CONFIG.SENSEX.trailPts, targetPts: INDEX_CONFIG.SENSEX.targetMinPts },
};

// While a signal stays OPEN and aligned, a CONTINUE HOLDING line is repeated at most this often.
const CONTINUE_REMINDER_MS = 15 * 60 * 1000;
const MIN_ENTRY_STRENGTH = 3;
const BIAS_EMOJI = { CE: "🟢", PE: "🔴" };

function normalizeIndex(index) {
  const raw = String(index || "").trim();
  return INDEX_LABELS[raw.toLowerCase()] || raw.toUpperCase();
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

const signed = (v) => (v > 0 ? `+${v}` : `${v}`);

function summarize(row) {
  const closed = Number(row?.totalClosed) || 0;
  const pct = (n) => (closed ? round1((n / closed) * 100) : 0);
  return {
    totalSignals: Number(row?.totalSignals) || 0,
    openCount: Number(row?.openCount) || 0,
    totalClosed: closed,
    wins: Number(row?.wins) || 0,
    losses: closed - (Number(row?.wins) || 0),
    winRatePct: pct(Number(row?.wins) || 0),
    totalIndexPts: round1(Number(row?.totalIndexPts) || 0),
    totalOptionPts: round1(Number(row?.totalOptionPts) || 0),
    avgPeakPts: row?.avgPeakPts === null || row?.avgPeakPts === undefined ? 0 : round1(row.avgPeakPts),
    target25PlusHitRatePct: pct(Number(row?.scalpHits) || 0),
  };
}

export function normalizeIndexFilter(value) {
  if (!value) return null;
  const key = String(value).trim().toLowerCase().replace(/[\s_-]+/g, "");
  return INDEX_LABELS[key] || null;
}

export function getOpenSignals() {
  return listOpenSignals();
}

/* ---------- One-line Telegram formats ---------- */

export function formatEntryLine({ index, bias, strike, strength }) {
  return `🚀 ENTRY · ${index} · Bias ${bias} ${BIAS_EMOJI[bias]} · ${strike} · Strength ${strength}/4`;
}

export function formatContinueLine({ index, bias, strength, livePts }) {
  return `🛡️ CONTINUE HOLDING · ${index} · Bias ${bias} ${BIAS_EMOJI[bias]} · Strength ${strength}/4 (${signed(livePts)} pts)`;
}

export function formatExitLine({ index, prevBias, strength, reason, capturedPts }) {
  return `🏁 EXIT · ${index} · Bias ${prevBias} ${BIAS_EMOJI[prevBias]} · Strength ${strength}/4 (${reason} | ${signed(capturedPts ?? 0)} pts)`;
}

/* ---------- Signal lifecycle ---------- */

export function onSignalTriggered({
  dateIst,
  timeIst,
  index,
  bias,
  strike,
  entryOptionPrice = null,
  spot,
  entryTrigger = null,
  targetZone = null,
  hardStopLoss = null,
  details = null,
  nowMs = Date.now(),
}) {
  const idx = normalizeIndex(index);
  const side = String(bias || "").toUpperCase();
  const sp = numOrNull(spot);
  if ((side !== "CE" && side !== "PE") || !sp) return null;

  const existing = findOpenSignal(idx);
  if (existing && existing.bias === side) {
    return existing;
  }

  const trig = numOrNull(entryTrigger);
  const optPrice = numOrNull(entryOptionPrice);
  const activated = trig ? (side === "CE" ? sp >= trig : sp <= trig) : true;
  const entry = {
    id: `${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    dateIst: dateIst || "",
    triggeredAtIst: timeIst || "",
    index: idx,
    bias: side,
    strike: strike || `${side}`,
    entryOptionPrice: optPrice,
    spotAtAlert: round1(sp),
    entryTrigger: trig,
    targetZone: targetZone || null,
    hardStopLoss: numOrNull(hardStopLoss),
    triggerActivated: activated,
    activatedAtIst: activated ? (timeIst || "") : null,
    activatedSpot: activated ? round1(sp) : null,
    bestSpot: round1(sp),
    bestOptionPrice: optPrice,
    status: "OPEN",
    closedAtIst: null,
    exitReason: null,
    exitSpot: null,
    exitOptionPrice: null,
    capturedIndexPts: null,
    peakIndexPts: null,
    capturedOptionPts: null,
    hit25PtScalp: false,
    breakevenAlertSent: false,
    targetAlertSent: false,
    // Starts the 15-minute CONTINUE HOLDING clock from entry.
    lastContinueMs: nowMs,
    details: details || null,
  };

  return insertSignal(entry) ? entry : null;
}

// Tracks MFE and trigger activation on an open signal. Returns true when the row changed.
function trackOpenSignal(open, sp, timeIst, currentOptionPrice) {
  let changed = false;
  if (!open.triggerActivated && open.entryTrigger) {
    const crossed = open.bias === "CE" ? sp >= open.entryTrigger : sp <= open.entryTrigger;
    if (crossed) {
      open.triggerActivated = true;
      open.activatedAtIst = timeIst || "";
      open.activatedSpot = round1(sp);
      changed = true;
    }
  }
  if (open.bias === "CE" && sp > open.bestSpot) {
    open.bestSpot = round1(sp);
    changed = true;
  } else if (open.bias === "PE" && sp < open.bestSpot) {
    open.bestSpot = round1(sp);
    changed = true;
  }
  const opt = numOrNull(currentOptionPrice);
  if (opt && (!open.bestOptionPrice || opt > open.bestOptionPrice)) {
    open.bestOptionPrice = round1(opt);
    changed = true;
  }
  if (changed) updateSignal(open);
  return changed;
}

// Returns a CONTINUE HOLDING line when a profit milestone is first reached, or (with reminder) every 15 minutes.
// Milestones are measured from the activation spot when the trigger fired, otherwise from the alert spot.
function checkContinue(open, sp, nowMs, { reminder, strength }) {
  const base = open.activatedSpot ?? open.spotAtAlert;
  const livePts = round1(open.bias === "CE" ? sp - base : base - sp);
  const { breakevenPts, targetPts } = MILESTONE_THRESHOLDS[open.index] || MILESTONE_THRESHOLDS.NIFTY;
  let fire = false;

  if (!open.targetAlertSent && livePts >= targetPts) {
    open.targetAlertSent = true;
    open.breakevenAlertSent = true;
    fire = true;
  } else if (!open.breakevenAlertSent && livePts >= breakevenPts) {
    open.breakevenAlertSent = true;
    fire = true;
  } else if (reminder) {
    // A signal with no stored clock starts one now instead of firing immediately.
    if (!open.lastContinueMs) open.lastContinueMs = nowMs;
    else if (nowMs - open.lastContinueMs >= CONTINUE_REMINDER_MS) fire = true;
  }

  if (!fire) {
    updateSignal(open);
    return null;
  }
  open.lastContinueMs = nowMs;
  updateSignal(open);
  return { line: formatContinueLine({ index: open.index, bias: open.bias, strength, livePts }), livePts };
}

function slBreached(open, sp) {
  const sl = Number(open.hardStopLoss);
  if (!(sl > 0) || !sp) return false;
  return (open.bias === "PE" && sp > sl) || (open.bias === "CE" && sp < sl);
}

const strengthFor = (bias, row) => (bias === "CE" ? row?.bullCount : row?.bearCount) ?? 0;

/**
 * Applies one evaluation of every index to the open signals and returns the one-line Telegram events.
 * rows: [{ index, side, bullCount, bearCount, spot, strike, entryTrigger, targetZone, hardStopLoss, details }]
 * eod: close every open signal (15:25 IST) and open nothing new.
 */
export function evaluateIntradaySignals(rows, { timeIst = "", nowMs = Date.now(), dateIst = "", eod = false } = {}) {
  const lines = [];
  const byIndex = new Map(rows.map((r) => [normalizeIndex(r.index), r]));

  if (eod) {
    for (const open of listOpenSignals()) {
      const r = byIndex.get(open.index);
      const closed = onSignalClosed({
        index: open.index,
        timeIst,
        exitReason: "EOD_SESSION_CLOSE",
        exitSpot: r?.spot ?? null,
      });
      if (closed) {
        lines.push(formatExitLine({
          index: closed.index,
          prevBias: closed.bias,
          strength: strengthFor(closed.bias, r),
          reason: "EOD_SESSION_CLOSE",
          capturedPts: closed.capturedIndexPts,
        }));
      }
    }
    return lines;
  }

  for (const r of rows) {
    const idx = normalizeIndex(r.index);
    const side = r.side === "CE" || r.side === "PE" ? r.side : "NEUTRAL";
    const sp = numOrNull(r.spot);
    const open = findOpenSignal(idx);

    if (open) {
      const breached = slBreached(open, sp);
      if (breached || side !== open.bias) {
        const reason = breached
          ? "HARD_SL_BREACHED"
          : side === "NEUTRAL" ? "MOMENTUM_LOST_NEUTRAL" : `REVERSAL_${open.bias}_TO_${side}`;
        const closed = onSignalClosed({ index: idx, timeIst, exitReason: reason, exitSpot: sp });
        if (closed) {
          lines.push(formatExitLine({
            index: idx,
            prevBias: open.bias,
            strength: strengthFor(open.bias, r),
            reason,
            capturedPts: closed.capturedIndexPts,
          }));
        }
        // No re-entry on the same minute after a hard stop; a reversal may open the new side below.
        if (breached) continue;
      } else {
        // Still aligned: track MFE and check milestones / 15-minute reminder.
        trackOpenSignal(open, sp, timeIst, null);
        const cont = checkContinue(open, sp, nowMs, { reminder: true, strength: strengthFor(open.bias, r) });
        if (cont) lines.push(cont.line);
        continue;
      }
    }

    const strength = strengthFor(side, r);
    // Never open a signal that is already beyond its own stop (prevents enter/stop-out churn every minute).
    if (slBreached({ bias: side, hardStopLoss: r.hardStopLoss }, sp)) continue;
    if ((side === "CE" || side === "PE") && strength >= MIN_ENTRY_STRENGTH) {
      const entry = onSignalTriggered({
        dateIst,
        timeIst,
        index: idx,
        bias: side,
        strike: r.strike,
        spot: sp,
        entryTrigger: r.entryTrigger,
        targetZone: r.targetZone,
        hardStopLoss: r.hardStopLoss,
        details: r.details,
        nowMs,
      });
      if (entry) {
        lines.push(formatEntryLine({ index: idx, bias: side, strike: r.strike || side, strength }));
      }
    }
  }
  return lines;
}

/**
 * Live-tick path (called per KiteTicker tick by ws-watcher): updates MFE and returns a CONTINUE HOLDING
 * line on a first-time milestone. Never sends reminders, so ticks can't spam.
 */
export function updateOpenSignalTick({ indexName, index, timeIst = "", spot, currentOptionPrice = null, edgeAligned = false, strength = null }) {
  const idx = normalizeIndex(indexName || index);
  const sp = numOrNull(spot);
  if (!sp) return null;

  const open = findOpenSignal(idx);
  if (!open) return null;
  trackOpenSignal(open, sp, timeIst, currentOptionPrice);
  if (!edgeAligned) return null;

  const cont = checkContinue(open, sp, Date.now(), { reminder: false, strength: strength ?? 0 });
  return cont ? { milestone: "CONTINUE_HOLDING", message: cont.line } : null;
}

export function onSignalClosed({ index, timeIst = "", exitReason = "CLOSED", exitSpot, exitOptionPrice = null }) {
  const idx = normalizeIndex(index);
  const open = findOpenSignal(idx);
  if (!open) return null;

  const exSpot = numOrNull(exitSpot) ?? open.bestSpot ?? open.spotAtAlert;
  const exOpt = numOrNull(exitOptionPrice);
  const baseSpot = open.activatedSpot ?? open.spotAtAlert;

  // Update MFE one last time with exit tick before finalizing
  if (open.bias === "CE" && exSpot > open.bestSpot) open.bestSpot = round1(exSpot);
  if (open.bias === "PE" && exSpot < open.bestSpot) open.bestSpot = round1(exSpot);
  if (exOpt && (!open.bestOptionPrice || exOpt > open.bestOptionPrice)) open.bestOptionPrice = round1(exOpt);

  const capturedIndexPts = open.bias === "CE"
    ? round1(exSpot - baseSpot)
    : round1(baseSpot - exSpot);
  const peakIndexPts = open.bias === "CE"
    ? round1(open.bestSpot - baseSpot)
    : round1(baseSpot - open.bestSpot);
  const capturedOptionPts = (open.entryOptionPrice && exOpt)
    ? round1(exOpt - open.entryOptionPrice)
    : null;
  const scalpTarget = SCALP_THRESHOLDS[idx] || 25;

  open.status = "CLOSED";
  open.closedAtIst = timeIst || "";
  open.exitReason = exitReason;
  open.exitSpot = round1(exSpot);
  open.exitOptionPrice = exOpt;
  open.capturedIndexPts = capturedIndexPts;
  open.peakIndexPts = peakIndexPts;
  open.capturedOptionPts = capturedOptionPts;
  open.hit25PtScalp = peakIndexPts >= scalpTarget;

  updateSignal(open);
  return open;
}

export function closeOpenSignalsAtEod({ timeIst = "", spotsByIndex = {}, optionPricesByIndex = {} }) {
  const closed = [];
  for (const idx of openSignalIndices()) {
    const res = onSignalClosed({
      index: idx,
      timeIst,
      exitReason: "EOD_SESSION_CLOSE",
      exitSpot: spotsByIndex[idx] ?? null,
      exitOptionPrice: optionPricesByIndex[idx] ?? null,
    });
    if (res) closed.push(res);
  }
  return closed;
}

export function getSignalPerformance(options = 50) {
  const { limit = 50, ...filters } = typeof options === "number" ? { limit: options } : options;
  const { index: _index, ...comparisonFilters } = filters;
  const byIndexRows = new Map(signalSummaryByIndex(comparisonFilters).map((r) => [r.indexName, r]));
  return {
    updatedAt: readMeta("signals_updated_at"),
    filters,
    summary: summarize(signalSummaryRow(filters)),
    byIndex: Object.values(INDEX_LABELS).map((index) => ({ index, ...summarize(byIndexRows.get(index)) })),
    signals: latestSignals(limit, filters),
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function* signalCsvLines(filters = {}) {
  yield `${SIGNAL_DB_COLUMNS.join(",")}\r\n`;
  for (const row of iterateSignalRows(filters)) {
    yield `${SIGNAL_DB_COLUMNS.map((c) => csvCell(row[c])).join(",")}\r\n`;
  }
}
