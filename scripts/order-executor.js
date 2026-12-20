import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes, loadNfoInstruments, nearestExpiry } from "./kite-data.js";
import { PAGE_URL, esc, fmtNum, sendTelegramMessages } from "./format.js";

const STATE_PATH = path.join(os.tmpdir(), "order-exec-state.json");
const KITE_ORDER_URL = "https://api.kite.trade/orders/regular";
const UNDERLYING = "NIFTY";
const STRIKE_STEP = 50;
const HARD_MAX_ORDERS_PER_DAY = 5;
const HARD_MAX_LOTS = 5;
const HISTORY_LIMIT = 50;
const STAGE_TTL_MS = 3 * 60 * 1000;
const LIMIT_BUFFER_PCT = 1;
const MAX_CONFIRM_DRIFT_PCT = 5;
// Kite caps order placement at 10 per second; one second between orders keeps us far below it.
const MIN_ORDER_GAP_MS = 1000;
const ORDER_WINDOW_START_MINS = 9 * 60 + 15;
const ORDER_WINDOW_END_MINS = 15 * 60 + 15;
const ORDER_TAG = "oblwatch";

const listeners = new Set();
let queue = Promise.resolve();
let proxyFetchPromise = null;

function defaultState() {
  return {
    mode: "PAPER",
    dateIst: istDateString(),
    ordersPlacedToday: 0,
    paperOrdersToday: 0,
    maxOrdersPerDay: 2,
    defaultLots: 1,
    lastOrderAtMs: 0,
    stagedOrder: null,
    history: [],
  };
}

function loadState() {
  let saved = {};
  try {
    if (fs.existsSync(STATE_PATH)) saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    saved = {};
  }
  // Boot is always PAPER; LIVE only via the authenticated toggle.
  return { ...defaultState(), ...saved, mode: "PAPER", stagedOrder: null };
}

let state = loadState();
rollDay();
saveState();

function saveState() {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn(`Order state save failed: ${err.message}`);
  }
}

function notify() {
  saveState();
  for (const fn of listeners) {
    try { fn(); } catch { /* listener errors must not break execution */ }
  }
}

function rollDay() {
  const today = istDateString();
  if (state.dateIst === today) return;
  state.dateIst = today;
  state.ordersPlacedToday = 0;
  state.paperOrdersToday = 0;
  state.stagedOrder = null;
}

function serial(fn) {
  const run = queue.catch(() => {}).then(fn);
  queue = run;
  return run;
}

function istMinutes(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { weekday: get("weekday"), minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}

function inOrderWindow() {
  const { weekday, minutes } = istMinutes();
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= ORDER_WINDOW_START_MINS && minutes <= ORDER_WINDOW_END_MINS;
}

function istTime() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date()) + " IST";
}

function roundUpToTick(price, tick) {
  const t = tick > 0 ? tick : 0.05;
  return Number((Math.ceil(price / t) * t).toFixed(2));
}

function watchUrl() {
  return new URL("watch.html", PAGE_URL.endsWith("/") ? PAGE_URL : `${PAGE_URL}/`).toString();
}

function pushHistory(entry) {
  state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
}

function orderLine(o) {
  return `BUY ${o.quantity} × <b>${esc(o.tradingsymbol)}</b> (${o.lots} lot${o.lots > 1 ? "s" : ""})`;
}

async function telegram(lines) {
  try {
    await sendTelegramMessages([lines.join("\n")]);
  } catch (err) {
    console.warn(`Order Telegram failed: ${err.message}`);
  }
}

/* ---------- Outbound order transport (optional static-IP proxy) ---------- */

function proxyConfig() {
  const zeroIpKey = (process.env.ZERO_IP_API_KEY || "").trim();
  if (zeroIpKey) {
    const uri = (process.env.ZERO_IP_PROXY_URL || "https://zeroip.snipy.in:8443").trim();
    const ipv6 = (process.env.ZERO_IP_IPV6 || "").trim();
    return {
      uri,
      token: `Bearer ${zeroIpKey}`,
      ...(ipv6 ? { headers: { "X-Snipy-Proxy-IPv6": ipv6 } } : {}),
    };
  }
  const proxyUrl = (process.env.OUTBOUND_PROXY_URL || "").trim();
  return proxyUrl ? { uri: proxyUrl } : null;
}

async function orderFetch(url, options) {
  const cfg = proxyConfig();
  if (!cfg) return fetch(url, options);
  if (!proxyFetchPromise) {
    proxyFetchPromise = import("undici").then(({ ProxyAgent, fetch: undiciFetch }) => {
      const dispatcher = new ProxyAgent(cfg);
      return (u, o) => undiciFetch(u, { ...o, dispatcher });
    });
  }
  return (await proxyFetchPromise)(url, options);
}

async function placeKiteOrder(session, order) {
  const body = new URLSearchParams({
    tradingsymbol: order.tradingsymbol,
    exchange: "NFO",
    transaction_type: "BUY",
    order_type: "LIMIT",
    quantity: String(order.quantity),
    product: "MIS",
    validity: "DAY",
    price: String(order.limitPrice),
    tag: ORDER_TAG,
  });
  const res = await orderFetch(KITE_ORDER_URL, {
    method: "POST",
    headers: { ...getKiteAuthHeaders(session), "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.status !== "success" || !json?.data?.order_id) {
    throw new Error(json?.message || `Order placement failed (${res.status})`);
  }
  return json.data.order_id;
}

/* ---------- Contract selection ---------- */

async function buildOrder(side, level, spot) {
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const expiry = nearestExpiry(instruments, UNDERLYING, istDateString());
  if (!expiry) throw new Error("No NIFTY weekly expiry found");
  const optionType = side === "above" ? "CE" : "PE";
  const strike = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
  const contract = instruments.find((row) => (
    row.name === UNDERLYING
    && row.expiry === expiry
    && row.instrument_type === optionType
    && Number(row.strike) === strike
  ));
  if (!contract) throw new Error(`No ${UNDERLYING} ${strike} ${optionType} contract for ${expiry}`);
  const key = `NFO:${contract.tradingsymbol}`;
  const ltp = Number((await fetchQuotes(session, [key]))[key]?.last_price);
  if (!(ltp > 0)) throw new Error(`No LTP for ${contract.tradingsymbol}`);
  const lotSize = Number(contract.lot_size) || 0;
  if (!lotSize) throw new Error(`No lot size for ${contract.tradingsymbol}`);
  const tickSize = Number(contract.tick_size) || 0.05;
  const lots = state.defaultLots;
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    trigger: { side, level, spot, event: "crossed" },
    tradingsymbol: contract.tradingsymbol,
    instrumentKey: key,
    optionType,
    strike,
    expiry,
    lots,
    lotSize,
    tickSize,
    quantity: lots * lotSize,
    ltp,
    limitPrice: roundUpToTick(ltp * (1 + LIMIT_BUFFER_PCT / 100), tickSize),
    createdAtMs: Date.now(),
    createdIst: istTime(),
  };
}

/* ---------- Public API ---------- */

export function subscribeExecutor(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getExecutorStatus() {
  rollDay();
  const staged = state.stagedOrder && Date.now() > state.stagedOrder.expiresAtMs
    ? { ...state.stagedOrder, status: "EXPIRED" }
    : state.stagedOrder;
  return {
    mode: state.mode,
    dateIst: state.dateIst,
    ordersPlacedToday: state.ordersPlacedToday,
    paperOrdersToday: state.paperOrdersToday,
    maxOrdersPerDay: state.maxOrdersPerDay,
    defaultLots: state.defaultLots,
    hardLimits: { maxOrdersPerDay: HARD_MAX_ORDERS_PER_DAY, lots: HARD_MAX_LOTS },
    inOrderWindow: inOrderWindow(),
    orderWindowIst: "09:15–15:15",
    proxyConfigured: Boolean(proxyConfig()),
    stagedOrder: staged,
    history: state.history.slice(0, 20),
  };
}

export function setMode(mode, confirm) {
  const next = String(mode || "").toUpperCase();
  if (next !== "PAPER" && next !== "LIVE") throw new Error("Mode must be PAPER or LIVE");
  if (next === "LIVE" && confirm !== "LIVE") throw new Error("Switching to LIVE requires confirm: \"LIVE\"");
  if (state.mode !== next) {
    state.mode = next;
    state.stagedOrder = null;
    pushHistory({ type: "MODE", mode: next, timeIst: istTime(), at: new Date().toISOString() });
  }
  notify();
  return getExecutorStatus();
}

export function setExecutorSettings({ maxOrdersPerDay, defaultLots }) {
  const max = maxOrdersPerDay === undefined ? state.maxOrdersPerDay : Number(maxOrdersPerDay);
  const lots = defaultLots === undefined ? state.defaultLots : Number(defaultLots);
  if (!Number.isInteger(max) || max < 1 || max > HARD_MAX_ORDERS_PER_DAY) {
    throw new Error(`Max orders per day must be 1–${HARD_MAX_ORDERS_PER_DAY}`);
  }
  if (!Number.isInteger(lots) || lots < 1 || lots > HARD_MAX_LOTS) {
    throw new Error(`Lots must be 1–${HARD_MAX_LOTS}`);
  }
  state.maxOrdersPerDay = max;
  state.defaultLots = lots;
  notify();
  return getExecutorStatus();
}

export function cancelStagedOrder() {
  if (state.stagedOrder) {
    pushHistory({ ...state.stagedOrder, status: "DISCARDED", timeIst: istTime(), at: new Date().toISOString() });
    state.stagedOrder = null;
  }
  notify();
  return getExecutorStatus();
}

// Called by ws-watcher on a confirmed level cross. PAPER fills instantly; LIVE only stages.
export function onLevelCross({ side, level, spot }) {
  return serial(async () => {
    rollDay();
    if (!inOrderWindow()) return;
    const isLive = state.mode === "LIVE";
    const used = isLive ? state.ordersPlacedToday : state.paperOrdersToday;
    if (used >= state.maxOrdersPerDay) return;
    if (isLive && state.stagedOrder && Date.now() <= state.stagedOrder.expiresAtMs) return;

    let order;
    try {
      order = await buildOrder(side, level, spot);
    } catch (err) {
      pushHistory({ type: "ERROR", mode: state.mode, error: err.message, timeIst: istTime(), at: new Date().toISOString() });
      notify();
      return;
    }
    const why = `NIFTY crossed ${side === "above" ? "above Watch Above" : "below Watch Below"} ${fmtNum(level, 0)} (spot ${fmtNum(spot)})`;

    if (!isLive) {
      state.paperOrdersToday += 1;
      pushHistory({
        ...order,
        mode: "PAPER",
        status: "PAPER_FILLED",
        fillPrice: order.ltp,
        timeIst: istTime(),
        at: new Date().toISOString(),
      });
      notify();
      await telegram([
        "<b>📝 PAPER TRADE FILLED</b>",
        why,
        `${orderLine(order)} @ ${fmtNum(order.ltp)}`,
        `Paper orders today: ${state.paperOrdersToday}/${state.maxOrdersPerDay}`,
      ]);
      return;
    }

    state.stagedOrder = { ...order, mode: "LIVE", status: "STAGED_AWAITING_CONFIRM", expiresAtMs: Date.now() + STAGE_TTL_MS };
    notify();
    await telegram([
      "<b>⚠️ LIVE ORDER STAGED — AWAITING YOUR CONFIRM</b>",
      why,
      `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} (LTP ${fmtNum(order.ltp)})`,
      `Expires in ${STAGE_TTL_MS / 60000} min. Nothing is sent to Kite until you confirm.`,
      `🔗 <a href="${esc(watchUrl())}">Review & Confirm</a>`,
    ]);
  });
}

export function confirmStagedOrder(id) {
  return serial(async () => {
    rollDay();
    const staged = state.stagedOrder;
    if (state.mode !== "LIVE") throw new Error("Executor is in PAPER mode");
    if (!staged || staged.status !== "STAGED_AWAITING_CONFIRM") throw new Error("No staged order to confirm");
    if (id && staged.id !== id) throw new Error("Staged order changed; review the current one");
    if (Date.now() > staged.expiresAtMs) {
      pushHistory({ ...staged, status: "EXPIRED", timeIst: istTime(), at: new Date().toISOString() });
      state.stagedOrder = null;
      notify();
      throw new Error("Staged order expired");
    }
    if (!inOrderWindow()) throw new Error("Outside the 09:15–15:15 IST order window");
    if (state.ordersPlacedToday >= state.maxOrdersPerDay) throw new Error("Daily live order limit reached");
    const gap = Date.now() - state.lastOrderAtMs;
    if (gap < MIN_ORDER_GAP_MS) throw new Error("Orders are rate limited; try again in a second");

    const session = await getKiteSession();
    const ltp = Number((await fetchQuotes(session, [staged.instrumentKey]))[staged.instrumentKey]?.last_price);
    if (!(ltp > 0)) throw new Error(`No LTP for ${staged.tradingsymbol}`);
    const drift = Math.abs(ltp - staged.ltp) / staged.ltp * 100;
    if (drift > MAX_CONFIRM_DRIFT_PCT) {
      state.stagedOrder = {
        ...staged,
        ltp,
        limitPrice: roundUpToTick(ltp * (1 + LIMIT_BUFFER_PCT / 100), staged.tickSize),
        expiresAtMs: Date.now() + STAGE_TTL_MS,
      };
      notify();
      throw new Error(`Premium moved ${drift.toFixed(1)}% since staging; review the new limit and confirm again`);
    }

    const order = { ...staged, ltp, limitPrice: roundUpToTick(ltp * (1 + LIMIT_BUFFER_PCT / 100), staged.tickSize) };
    state.lastOrderAtMs = Date.now();
    state.stagedOrder = null;
    try {
      const orderId = await placeKiteOrder(session, order);
      state.ordersPlacedToday += 1;
      pushHistory({ ...order, status: "LIVE_PLACED", orderId, timeIst: istTime(), at: new Date().toISOString() });
      notify();
      await telegram([
        "<b>✅ LIVE ORDER PLACED</b>",
        `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} · MIS`,
        `Kite order id ${esc(orderId)}`,
        `Live orders today: ${state.ordersPlacedToday}/${state.maxOrdersPerDay}`,
      ]);
      return getExecutorStatus();
    } catch (err) {
      pushHistory({ ...order, status: "LIVE_REJECTED", error: err.message, timeIst: istTime(), at: new Date().toISOString() });
      notify();
      await telegram(["<b>❌ LIVE ORDER FAILED</b>", orderLine(order), esc(err.message)]);
      throw err;
    }
  });
}
