import {
  countOpenSignals,
  findOpenSignal,
  listOpenSignals,
  insertSignal,
  iterateSignalRows,
  latestSignals,
  openSignalIndices,
  readMeta,
  SIGNAL_DB_COLUMNS,
  signalSummaryByIndex,
  signalSummaryRow,
  updateSignal,
} from "./db.js";

const INDEX_LABELS = {
  nifty: "NIFTY",
  banknifty: "BANK NIFTY",
  sensex: "SENSEX",
};

const SCALP_THRESHOLDS = {
  NIFTY: 25,
  "BANK NIFTY": 60,
  SENSEX: 80,
};

const MILESTONE_THRESHOLDS = {
  NIFTY: { breakevenPts: 20, targetPts: 35 },
  "BANK NIFTY": { breakevenPts: 50, targetPts: 90 },
  SENSEX: { breakevenPts: 65, targetPts: 120 },
};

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

export function hasOpenSignals() {
  return countOpenSignals() > 0;
}

export function getOpenSignals() {
  return listOpenSignals();
}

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
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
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
  };

  return insertSignal(entry) ? entry : null;
}

export function updateOpenSignalTick({
  indexName,
  index,
  timeIst = "",
  spot,
  currentOptionPrice = null,
  edgeAligned = false,
}) {
  const idx = normalizeIndex(indexName || index);
  const sp = numOrNull(spot);
  if (!sp) return null;

  const open = findOpenSignal(idx);
  if (!open) return null;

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

  let milestone = null;
  if (open.triggerActivated) {
    const baseSpot = open.activatedSpot ?? open.spotAtAlert;
    const liveIndexPts = open.bias === "CE" ? round1(sp - baseSpot) : round1(baseSpot - sp);
    const { breakevenPts, targetPts } = MILESTONE_THRESHOLDS[idx] || MILESTONE_THRESHOLDS.NIFTY;

    if (!open.targetAlertSent && liveIndexPts >= targetPts) {
      open.targetAlertSent = true;
      open.breakevenAlertSent = true;
      changed = true;
      milestone = {
        milestone: "TARGET_BOOK_PARTIAL",
        message: `🎯 TARGET ZONE HIT (${idx} ${open.strike}): +${liveIndexPts} Index Pts secured! Book 50%–75% profits now and trail stop tightly on any runner.`,
      };
    } else if (!open.breakevenAlertSent && edgeAligned === true && liveIndexPts >= breakevenPts) {
      open.breakevenAlertSent = true;
      changed = true;
      milestone = {
        milestone: "TRAIL_BREAKEVEN",
        message: `🛡️ CONTINUE HOLDING (${idx} ${open.strike}): +${liveIndexPts} Index Pts in profit & 4-Edge still aligned! Move SL to Cost (${baseSpot}) and hold for ${open.targetZone || "target"}.`,
      };
    }
  }

  if (changed) updateSignal(open);
  return milestone;
}

export function onFiveMinTick(args) {
  return updateOpenSignalTick(args);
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

export function formatClosedSignalLine(s) {
  if (!s) return "";
  const sign = (v) => (v > 0 ? `+${v}` : `${v}`);
  const opt = s.capturedOptionPts !== null ? ` · Opt ${sign(s.capturedOptionPts)} pts` : "";
  const scalp = s.hit25PtScalp ? " ✅ Scalp Hit" : "";
  return `📊 Signal Closed (${s.index} ${s.strike}): Secured ${sign(s.capturedIndexPts)} pts (Peak ${sign(s.peakIndexPts)} pts${opt})${scalp}`;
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
