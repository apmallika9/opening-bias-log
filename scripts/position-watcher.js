import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { esc, fmtNum, sendTelegramMessages } from "./format.js";
import {
  getExecutorConfig,
  notifyExecutorListeners,
  setAfterLiveOrderHook,
  setPositionStatusProvider,
  submitKiteOrder,
  subscribeExecutor,
} from "./order-executor.js";
import { addTickListener, setExtraTokens } from "./ws-watcher.js";

const POSITIONS_URL = "https://api.kite.trade/portfolio/positions";
const EXCHANGES = new Set(["NFO", "BFO"]);
const SYNC_INTERVAL_MS = 10_000;
const OFFHOURS_SYNC_MS = 60_000;
const EXIT_SPACING_MS = 200;
// Exit limits sit 3% through LTP so they fill like market orders without being MARKET orders.
const EXIT_LIMIT_PCT = 3;
// 0.10 is a multiple of both the 0.05 and 0.10 F&O tick sizes, so the price is valid either way.
const EXIT_PRICE_STEP = 0.1;
const EXIT_TAG = "oblexit";
const SYNC_START_MINS = 9 * 60;
const SYNC_END_MINS = 15 * 60 + 35;
const EXIT_START_MINS = 9 * 60 + 15;
const EXIT_END_MINS = 15 * 60 + 30;
const BROADCAST_GAP_MS = 1000;

const pstate = {
  positions: [],
  combinedPnl: 0,
  lastSyncAtMs: 0,
  lastSyncIst: null,
  syncError: null,
  exiting: false,
  // Signature of the (date, target, max loss) that already fired; changing a threshold re-arms.
  firedFor: null,
  lastExit: null,
};
const ltps = new Map();
let syncing = null;
let lastBroadcastMs = 0;
let started = false;

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const hour = Number(get("hour")) % 24;
  return {
    weekend: ["Sat", "Sun"].includes(get("weekday")),
    minutes: hour * 60 + Number(get("minute")),
    hms: `${String(hour).padStart(2, "0")}:${get("minute")}:${get("second")} IST`,
  };
}

function inWindow(start, end) {
  const { weekend, minutes } = istParts();
  return !weekend && minutes >= start && minutes <= end;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundToStep(price, step, up) {
  const units = up ? Math.ceil(price / step - 1e-9) : Math.floor(price / step + 1e-9);
  return Number((units * step).toFixed(2));
}

function signedRupees(n) {
  const v = Number(n) || 0;
  return `${v >= 0 ? "+" : "−"}₹${fmtNum(Math.abs(v))}`;
}

async function telegram(lines) {
  try {
    await sendTelegramMessages([lines.join("\n")]);
  } catch (err) {
    console.warn(`Position Telegram failed: ${err.message}`);
  }
}

/* ---------- Positions & P&L ---------- */

function openPositions() {
  return pstate.positions.filter((p) => p.quantity !== 0);
}

function markOf(p) {
  return ltps.get(p.instrumentToken) ?? p.lastPrice;
}

// Kite's own formula: realised + unrealised = (sell − buy) + qty × LTP × multiplier.
function recomputePnl() {
  pstate.combinedPnl = Number(pstate.positions.reduce(
    (sum, p) => sum + (p.sellValue - p.buyValue) + p.quantity * markOf(p) * p.multiplier,
    0,
  ).toFixed(2));
}

async function fetchKitePositions() {
  const session = await getKiteSession();
  const res = await fetch(POSITIONS_URL, { headers: getKiteAuthHeaders(session) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.status !== "success") {
    throw new Error(json?.message || `Positions fetch failed (${res.status})`);
  }
  return (json.data?.net || [])
    .filter((p) => EXCHANGES.has(p.exchange))
    .map((p) => ({
      tradingsymbol: p.tradingsymbol,
      exchange: p.exchange,
      product: p.product,
      instrumentToken: Number(p.instrument_token) || 0,
      quantity: Number(p.quantity) || 0,
      buyValue: Number(p.buy_value) || 0,
      sellValue: Number(p.sell_value) || 0,
      multiplier: Number(p.multiplier) || 1,
      averagePrice: Number(p.average_price) || 0,
      lastPrice: Number(p.last_price) || 0,
    }));
}

export function syncPositions() {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      pstate.positions = await fetchKitePositions();
      for (const p of pstate.positions) {
        if (!ltps.has(p.instrumentToken) && p.lastPrice > 0) ltps.set(p.instrumentToken, p.lastPrice);
      }
      setExtraTokens(inWindow(SYNC_START_MINS, SYNC_END_MINS) ? openPositions().map((p) => p.instrumentToken) : []);
      pstate.lastSyncAtMs = Date.now();
      pstate.lastSyncIst = istParts().hms;
      pstate.syncError = null;
      recomputePnl();
      checkThresholds();
    } catch (err) {
      pstate.syncError = err.message;
    } finally {
      syncing = null;
      notifyExecutorListeners();
    }
  })();
  return syncing;
}

function onTicks(ticks) {
  if (!pstate.positions.length) return;
  const tracked = new Set(pstate.positions.map((p) => p.instrumentToken));
  let changed = false;
  for (const t of ticks) {
    const price = Number(t.last_price);
    if (tracked.has(t.instrument_token) && price > 0) {
      ltps.set(t.instrument_token, price);
      changed = true;
    }
  }
  if (!changed) return;
  recomputePnl();
  checkThresholds();
  if (Date.now() - lastBroadcastMs >= BROADCAST_GAP_MS) {
    lastBroadcastMs = Date.now();
    notifyExecutorListeners();
  }
}

/* ---------- Auto-exit ---------- */

function armState() {
  const cfg = getExecutorConfig();
  const enabled = cfg.mode === "LIVE"
    && (cfg.executionStyle === "AUTO" || process.env.AUTO_EXIT_ON_TARGET === "true");
  const target = cfg.combinedTargetRupees;
  const maxLoss = cfg.combinedMaxLossRupees;
  const signature = `${istDateString()}|${target ?? ""}|${maxLoss ?? ""}`;
  return { enabled, target, maxLoss, signature, latched: pstate.firedFor === signature };
}

function checkThresholds() {
  if (pstate.exiting) return;
  const arm = armState();
  if (!arm.enabled || arm.latched || (!arm.target && !arm.maxLoss)) return;
  if (!openPositions().length || !inWindow(EXIT_START_MINS, EXIT_END_MINS)) return;
  const pnl = pstate.combinedPnl;
  let kind = null;
  if (arm.target && pnl >= arm.target) kind = "TARGET";
  else if (arm.maxLoss && pnl <= -arm.maxLoss) kind = "LOSS";
  if (!kind) return;

  // Latch synchronously so the next tick can't fire a second flatten.
  pstate.firedFor = arm.signature;
  pstate.exiting = true;
  notifyExecutorListeners();
  runAutoExit(kind, pnl, kind === "TARGET" ? arm.target : arm.maxLoss).catch((err) => {
    console.warn(`Auto-exit failed: ${err.message}`);
  });
}

async function runAutoExit(kind, pnlAtTrigger, threshold) {
  let result;
  try {
    result = await exitAllKitePositions(kind === "TARGET" ? "AUTO_TARGET" : "AUTO_MAX_LOSS");
  } catch (err) {
    result = { orders: [], error: err.message };
  }
  pstate.lastExit = { kind, pnlAtTrigger, threshold, atIst: istParts().hms, ...result };
  pstate.exiting = false;
  notifyExecutorListeners();

  const header = kind === "TARGET"
    ? `<b>💰 AUTO TARGET LOCKED (${signedRupees(pnlAtTrigger)})</b>`
    : `<b>🛡️ AUTO LOSS CAPPED (${signedRupees(pnlAtTrigger)})</b>`;
  const lines = [
    header,
    kind === "TARGET"
      ? `Combined P&amp;L crossed the +₹${fmtNum(threshold, 0)} profit target`
      : `Combined P&amp;L crossed the −₹${fmtNum(threshold, 0)} max loss`,
    ...result.orders.map((o) => (o.orderId
      ? `✅ ${o.side} ${o.quantity} × ${esc(o.tradingsymbol)} (${o.exchange}) LIMIT ${fmtNum(o.limitPrice)} | Order ID #${esc(o.orderId)}`
      : `❌ ${o.side} ${o.quantity} × ${esc(o.tradingsymbol)} (${o.exchange}): ${esc(o.error)}`)),
  ];
  if (result.error) lines.push(`❌ ${esc(result.error)}`);
  if (!result.orders.length && !result.error) lines.push("No open NFO/BFO positions were left to close.");
  lines.push("Auto-exit is now latched for today; change a threshold on Live Watch to re-arm.");
  await telegram(lines);
}

// Flattens every open NFO/BFO position with marketable LIMIT orders, 200 ms apart, through the OPS guard.
export async function exitAllKitePositions(reason = "MANUAL") {
  const fresh = await fetchKitePositions();
  pstate.positions = fresh;
  const open = fresh.filter((p) => p.quantity !== 0);
  const orders = [];
  for (const [i, p] of open.entries()) {
    if (i > 0) await sleep(EXIT_SPACING_MS);
    const side = p.quantity > 0 ? "SELL" : "BUY";
    const quantity = Math.abs(p.quantity);
    const mark = markOf(p);
    const entry = { tradingsymbol: p.tradingsymbol, exchange: p.exchange, product: p.product, side, quantity };
    if (!(mark > 0)) {
      orders.push({ ...entry, error: "No LTP to price the exit" });
      continue;
    }
    const limitPrice = side === "SELL"
      ? Math.max(EXIT_PRICE_STEP, roundToStep(mark * (1 - EXIT_LIMIT_PCT / 100), EXIT_PRICE_STEP, false))
      : roundToStep(mark * (1 + EXIT_LIMIT_PCT / 100), EXIT_PRICE_STEP, true);
    try {
      const orderId = await submitKiteOrder({ ...entry, limitPrice, tag: EXIT_TAG });
      orders.push({ ...entry, limitPrice, orderId });
      console.log(`${reason} exit placed: ${side} ${p.tradingsymbol} x${quantity} @ ${limitPrice} · order ${orderId}`);
    } catch (err) {
      orders.push({ ...entry, limitPrice, error: err.message });
    }
  }
  setTimeout(() => { syncPositions(); }, 1500);
  return { reason, orders };
}

/* ---------- Status & lifecycle ---------- */

function getPositionStatus() {
  const arm = armState();
  return {
    combinedPnl: pstate.combinedPnl,
    openCount: openPositions().length,
    positions: pstate.positions.map((p) => ({
      tradingsymbol: p.tradingsymbol,
      exchange: p.exchange,
      product: p.product,
      quantity: p.quantity,
      averagePrice: p.averagePrice,
      ltp: markOf(p),
      pnl: Number(((p.sellValue - p.buyValue) + p.quantity * markOf(p) * p.multiplier).toFixed(2)),
    })),
    lastSyncIst: pstate.lastSyncIst,
    syncError: pstate.syncError,
    autoExit: {
      enabled: arm.enabled,
      target: arm.target,
      maxLoss: arm.maxLoss,
      armed: arm.enabled && !arm.latched && Boolean(arm.target || arm.maxLoss),
      latched: arm.latched,
      exiting: pstate.exiting,
      lastExit: pstate.lastExit,
    },
  };
}

let lastMode = null;

function tick() {
  const { mode } = getExecutorConfig();
  if (mode !== "LIVE") {
    setExtraTokens([]);
    return;
  }
  const inMarket = inWindow(SYNC_START_MINS, SYNC_END_MINS);
  if (inMarket) {
    syncPositions();
  } else {
    setExtraTokens([]);
    if (Date.now() - pstate.lastSyncAtMs >= OFFHOURS_SYNC_MS) syncPositions();
  }
}

export function startPositionWatcher() {
  if (started) return;
  started = true;
  setPositionStatusProvider(getPositionStatus);
  setAfterLiveOrderHook(() => {
    syncPositions();
    setTimeout(() => { syncPositions(); }, 2000);
  });
  subscribeExecutor(() => {
    const { mode } = getExecutorConfig();
    if (mode === "LIVE" && lastMode !== "LIVE") syncPositions();
    lastMode = mode;
  });
  addTickListener(onTicks);
  setInterval(tick, SYNC_INTERVAL_MS);
}
