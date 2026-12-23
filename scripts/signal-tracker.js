import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./feed-store.js";

const DATA_DIR = "/data";
const FILE_NAME = "signal-performance.json";
const MAX_SIGNALS = 200;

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

function storagePath() {
  return fs.existsSync(DATA_DIR) ? path.join(DATA_DIR, FILE_NAME) : path.join(ROOT, FILE_NAME);
}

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

function computeSummary(signals) {
  const closed = signals.filter((s) => s.status === "CLOSED");
  if (!closed.length) return emptySummary();
  const wins = closed.filter((s) => Number(s.capturedIndexPts) > 0).length;
  const totalIndexPts = round1(closed.reduce((acc, s) => acc + (Number(s.capturedIndexPts) || 0), 0));
  const optClosed = closed.filter((s) => s.capturedOptionPts !== null && s.capturedOptionPts !== undefined);
  const totalOptionPts = round1(optClosed.reduce((acc, s) => acc + (Number(s.capturedOptionPts) || 0), 0));
  const scalpHits = closed.filter((s) => s.hit25PtScalp).length;
  return {
    totalClosed: closed.length,
    wins,
    winRatePct: round1((wins / closed.length) * 100),
    totalIndexPts,
    totalOptionPts,
    target25PlusHitRatePct: round1((scalpHits / closed.length) * 100),
  };
}

function loadStore() {
  const p = storagePath();
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      const signals = Array.isArray(parsed?.signals) ? parsed.signals : [];
      return { updatedAt: parsed?.updatedAt || null, signals, summary: computeSummary(signals) };
    }
  } catch (err) {
    console.warn(`Signal performance read failed: ${err.message}`);
  }
  return { updatedAt: null, signals: [], summary: emptySummary() };
}

function saveStore(store) {
  const trimmed = store.signals.slice(0, MAX_SIGNALS);
  const out = {
    updatedAt: new Date().toISOString(),
    summary: computeSummary(trimmed),
    signals: trimmed,
  };
  try {
    fs.writeFileSync(storagePath(), `${JSON.stringify(out, null, 2)}\n`);
  } catch (err) {
    console.warn(`Signal performance write failed: ${err.message}`);
  }
  return out;
}

function findOpenSignal(signals, indexLabel) {
  return signals.find((s) => s.status === "OPEN" && s.index === indexLabel) || null;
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

  const store = loadStore();
  const existing = findOpenSignal(store.signals, idx);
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

  store.signals.unshift(entry);
  saveStore(store);
  return entry;
}

export function onFiveMinTick({ index, timeIst = "", spot, currentOptionPrice = null }) {
  const idx = normalizeIndex(index);
  const sp = numOrNull(spot);
  if (!sp) return null;

  const store = loadStore();
  const open = findOpenSignal(store.signals, idx);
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

  if (changed) saveStore(store);
  return open;
}

export function onSignalClosed({ index, timeIst = "", exitReason = "CLOSED", exitSpot, exitOptionPrice = null }) {
  const idx = normalizeIndex(index);
  const store = loadStore();
  const open = findOpenSignal(store.signals, idx);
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

  saveStore(store);
  return open;
}

export function closeOpenSignalsAtEod({ timeIst = "", spotsByIndex = {}, optionPricesByIndex = {} }) {
  const store = loadStore();
  const openIndices = store.signals.filter((s) => s.status === "OPEN").map((s) => s.index);
  const closed = [];
  for (const idx of openIndices) {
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
  const store = loadStore();
  return {
    updatedAt: store.updatedAt,
    summary: store.summary,
    signals: store.signals.slice(0, limit),
  };
}
