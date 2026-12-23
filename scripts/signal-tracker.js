import {
  findOpenSignal,
  insertSignal,
  latestSignals,
  openSignalIndices,
  readMeta,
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

function emptySummary() {
  return {
    totalClosed: 0,
    wins: 0,
    winRatePct: 0,
    totalIndexPts: 0,
    totalOptionPts: 0,
    target25PlusHitRatePct: 0,
  };
}

function computeSummary() {
  const row = signalSummaryRow();
  if (!row?.totalClosed) return emptySummary();
  return {
    totalClosed: row.totalClosed,
    wins: row.wins,
    winRatePct: round1((row.wins / row.totalClosed) * 100),
    totalIndexPts: round1(row.totalIndexPts),
    totalOptionPts: round1(row.totalOptionPts),
    target25PlusHitRatePct: round1((row.scalpHits / row.totalClosed) * 100),
  };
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
  };

  return insertSignal(entry) ? entry : null;
}

export function onFiveMinTick({ index, timeIst = "", spot, currentOptionPrice = null }) {
  const idx = normalizeIndex(index);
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

  if (changed) updateSignal(open);
  return open;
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

export function getSignalPerformance(limit = 50) {
  return {
    updatedAt: readMeta("signals_updated_at"),
    summary: computeSummary(),
    signals: latestSignals(limit),
  };
}
