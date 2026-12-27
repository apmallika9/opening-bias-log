import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { contractsForExpiry, fetchQuotes, loadNfoInstruments, nearestExpiry } from "./kite-data.js";
import { getRepoFile, putRepoFile } from "./feed-store.js";
import { loadTrades, upsertTrades } from "./db.js";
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
// Kite caps order placement at 10 per second; one second between entries keeps us far below it.
const MIN_ORDER_GAP_MS = 1000;
// Every Kite order (entries and auto-exits) passes this sliding window: at most 5 per rolling second.
const OPS_LIMIT = 5;
const OPS_WINDOW_MS = 1000;
const EXECUTION_STYLES = ["AUTO", "CONFIRM"];
// AUTO entries pay up to the best ask + 3 so a fast-moving premium still fills.
const AUTO_ASK_BUFFER = 3;
// Skip an AUTO entry when the ask sits this far above LTP (thin book / bad print).
const AUTO_MAX_SPREAD_PCT = 10;
const MAX_PNL_THRESHOLD = 1000000;
const ORDER_WINDOW_START_MINS = 9 * 60 + 15;
const ORDER_WINDOW_END_MINS = 15 * 60 + 15;
const SESSION_END_MINS = 15 * 60 + 30;
const EOD_EXIT_MINS = 15 * 60 + 25;
const ORDER_TAG = "oblwatch";

const PAPER_FILE = "paper-trades.json";
const DATA_DIR = "/data";
const PAPER_BRANCH = (process.env.PAPER_TRADES_BRANCH || "paper-trades").trim();
const ENTRY_ASK_BUFFER = 1.5;
const EXIT_SLIPPAGE = 0.5;
// A short's target is a fall in premium; capping it keeps the target above zero.
const TARGET_CAP_PCT = 95;
const CHARGES_PER_LOT = 55;
const MONITOR_INTERVAL_MS = 3000;
const PAPER_TRADES_IN_STATUS = 30;
const DEFAULT_SL_HOLD_SECONDS = 5;
const SL_EMERGENCY_BUFFER_PCT = 10;

const listeners = new Set();
let queue = Promise.resolve();
let proxyFetchPromise = null;
let afterLiveOrderHook = null;
let positionStatusProvider = null;
let conditionalStatusProvider = null;
let conditionalHooks = { onLiveConfirmed: null, onStagedDismissed: null };

function defaultState() {
  return {
    mode: "PAPER",
    // LIVE + AUTO places level-cross orders immediately; CONFIRM stages them for a click.
    executionStyle: "AUTO",
    // Combined Kite P&L auto-exit thresholds in rupees; null means off.
    combinedTargetRupees: null,
    combinedMaxLossRupees: null,
    dateIst: istDateString(),
    ordersPlacedToday: 0,
    maxOrdersPerDay: 4,
    defaultLots: 1,
    stopLossPct: 25,
    targetPct: 50,
    // What a level break buys: CE, PE, or OFF (no order, alert only).
    levelActions: { above: "CE", below: "PE" },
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
  const merged = { ...defaultState(), ...saved };
  if (!EXECUTION_STYLES.includes(merged.executionStyle)) merged.executionStyle = "AUTO";
  // Boot is always PAPER; LIVE only via the authenticated toggle.
  return { ...merged, mode: "PAPER", stagedOrder: null };
}

let state = loadState();
rollDay();
saveState();

let paper = { trades: [] };
const paperMeta = { source: "empty", lastSyncAt: null, lastSyncError: null, lastMonitorError: null };
let monitorTimer = null;
let monitorBusy = false;
let syncQueue = Promise.resolve();

function saveState() {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn(`Order state save failed: ${err.message}`);
  }
}

function emit() {
  for (const fn of listeners) {
    try { fn(); } catch { /* listener errors must not break execution */ }
  }
}

function notify() {
  saveState();
  emit();
}

function rollDay() {
  const today = istDateString();
  if (state.dateIst === today) return;
  state.dateIst = today;
  state.ordersPlacedToday = 0;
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
  const weekday = get("weekday");
  return {
    weekday,
    weekend: weekday === "Sat" || weekday === "Sun",
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
}

function inOrderWindow() {
  const { weekend, minutes } = istMinutes();
  return !weekend && minutes >= ORDER_WINDOW_START_MINS && minutes <= ORDER_WINDOW_END_MINS;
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

function round2(n) {
  return +Number(n).toFixed(2);
}

function roundUpToTick(price, tick) {
  const t = tick > 0 ? tick : 0.05;
  return Number((Math.ceil(price / t) * t).toFixed(2));
}

function roundToTick(price, tick) {
  const t = tick > 0 ? tick : 0.05;
  return Number((Math.round(price / t) * t).toFixed(2));
}

function roundDownToTick(price, tick) {
  const t = tick > 0 ? tick : 0.05;
  // The small epsilon stops e.g. 0.3 / 0.05 = 5.999… from dropping a whole tick.
  return Number((Math.max(t, Math.floor(price / t + 1e-9) * t)).toFixed(2));
}

// BUY limits sit slightly above LTP so they fill; SELL limits sit slightly below.
function liveLimitPrice(side, ltp, tick) {
  return side === "SELL"
    ? roundDownToTick(ltp * (1 - LIMIT_BUFFER_PCT / 100), tick)
    : roundUpToTick(ltp * (1 + LIMIT_BUFFER_PCT / 100), tick);
}

function signedRupees(n) {
  const v = Number(n) || 0;
  return `${v >= 0 ? "+" : "−"}₹${fmtNum(Math.abs(v))}`;
}

function watchUrl() {
  return new URL("watch.html", PAGE_URL.endsWith("/") ? PAGE_URL : `${PAGE_URL}/`).toString();
}

function pushHistory(entry) {
  state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
  if (entry.status === "LIVE_PLACED" || entry.status === "LIVE_REJECTED") {
    saveTradesToDb([{
      ...entry,
      id: `live-${entry.orderId || entry.id || Date.now()}`,
      mode: "LIVE",
      dateIst: istDateString(),
      indexName: UNDERLYING,
    }]);
  }
}

function orderLine(o) {
  return `${o.side || "BUY"} ${o.quantity} × <b>${esc(o.tradingsymbol)}</b> (${o.lots} lot${o.lots > 1 ? "s" : ""})`;
}

async function telegram(lines) {
  try {
    await sendTelegramMessages([lines.join("\n")]);
  } catch (err) {
    console.warn(`Order Telegram failed: ${err.message}`);
  }
}

/* ---------- Paper trade persistence ---------- */

function serializePaper() {
  return `${JSON.stringify({ updatedAt: new Date().toISOString(), trades: paper.trades }, null, 2)}\n`;
}

function saveTradesToDb(trades) {
  try {
    upsertTrades(trades);
  } catch (err) {
    console.warn(`Trades SQLite write failed: ${err.message}`);
  }
}

function persistPaper(message) {
  saveTradesToDb(paper.trades.map((t) => ({ ...t, mode: "PAPER" })));
  if (!process.env.GITHUB_TOKEN) return;
  const json = serializePaper();
  // Synced to a non-deploy branch so trade logs never trigger a Railway redeploy mid-session.
  syncQueue = syncQueue
    .catch(() => {})
    .then(() => putRepoFile(PAPER_FILE, json, message, PAPER_BRANCH))
    .then(() => {
      paperMeta.lastSyncAt = new Date().toISOString();
      paperMeta.lastSyncError = null;
    })
    .catch((err) => {
      paperMeta.lastSyncError = err.message;
      console.warn(`Paper trades GitHub sync failed: ${err.message}`);
    })
    .finally(emit);
}

async function loadPaperTrades() {
  let stored = null;
  try {
    stored = loadTrades("PAPER");
  } catch (err) {
    console.warn(`Trades SQLite read failed: ${err.message}`);
  }
  if (stored?.length) {
    paper = { trades: stored };
    paperMeta.source = "sqlite";
    return;
  }
  if (!process.env.GITHUB_TOKEN) return;
  try {
    const remote = await getRepoFile(PAPER_FILE, PAPER_BRANCH);
    const parsed = remote ? JSON.parse(remote.content) : null;
    if (Array.isArray(parsed?.trades)) {
      paper = { trades: parsed.trades };
      paperMeta.source = "github";
      saveTradesToDb(paper.trades.map((t) => ({ ...t, mode: "PAPER" })));
    }
  } catch (err) {
    paperMeta.lastSyncError = `Restore from GitHub failed: ${err.message}`;
    console.warn(paperMeta.lastSyncError);
  }
}

function openPaperTrade() {
  return paper.trades.find((t) => t.status === "OPEN") || null;
}

function paperFillsToday() {
  const today = istDateString();
  return paper.trades.filter((t) => t.dateIst === today && (t.status === "OPEN" || t.status === "CLOSED")).length;
}

function paperStats() {
  const today = istDateString();
  const closed = paper.trades.filter((t) => t.status === "CLOSED");
  const wins = closed.filter((t) => Number(t.netPnl) > 0).length;
  const sum = (list) => round2(list.reduce((acc, t) => acc + (Number(t.netPnl) || 0), 0));
  return {
    totalTrades: closed.length,
    wins,
    losses: closed.length - wins,
    winRatePct: closed.length ? round2((wins / closed.length) * 100) : null,
    todayNetPnl: sum(closed.filter((t) => t.dateIst === today)),
    allTimeNetPnl: sum(closed),
    missedOrders: paper.trades.filter((t) => t.status === "UNFILLED_MISSED").length,
  };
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

/* ---------- OPS guard: at most OPS_LIMIT orders in any rolling OPS_WINDOW_MS ---------- */

let recentOrderTimes = [];
let opsChain = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneOrderTimes(now = Date.now()) {
  recentOrderTimes = recentOrderTimes.filter((t) => now - t < OPS_WINDOW_MS);
}

// Callers queue here, so concurrent orders are released one slot at a time.
export function enforceOpsLimit() {
  const run = opsChain.then(async () => {
    for (;;) {
      const now = Date.now();
      pruneOrderTimes(now);
      if (recentOrderTimes.length < OPS_LIMIT) {
        recentOrderTimes.push(now);
        return;
      }
      await sleep(OPS_WINDOW_MS - (now - recentOrderTimes[0]) + 5);
    }
  });
  opsChain = run.catch(() => {});
  return run;
}

function opsGuardStatus() {
  pruneOrderTimes();
  return { limitPerSec: OPS_LIMIT, windowMs: OPS_WINDOW_MS, lastSecond: recentOrderTimes.length };
}

async function placeKiteOrder(session, order) {
  const body = new URLSearchParams({
    tradingsymbol: order.tradingsymbol,
    exchange: order.exchange || "NFO",
    transaction_type: order.side === "SELL" ? "SELL" : "BUY",
    order_type: "LIMIT",
    quantity: String(order.quantity),
    product: order.product || "MIS",
    validity: "DAY",
    price: String(order.limitPrice),
    tag: order.tag || ORDER_TAG,
  });
  await enforceOpsLimit();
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

// Used by position-watcher for exits: same OPS guard and static-IP transport as entries.
export async function submitKiteOrder(order) {
  const session = await getKiteSession();
  return placeKiteOrder(session, order);
}

/* ---------- Contract selection & quotes ---------- */

function topOfBook(quote) {
  return {
    bestAsk: Number(quote?.depth?.sell?.[0]?.price) || 0,
    bestAskQty: Number(quote?.depth?.sell?.[0]?.quantity) || 0,
    bestBid: Number(quote?.depth?.buy?.[0]?.price) || 0,
    ltp: Number(quote?.last_price) || 0,
  };
}

async function quoteFor(instrumentKey) {
  const session = await getKiteSession();
  return (await fetchQuotes(session, [instrumentKey]))[instrumentKey] || null;
}

// Builds an order for one NIFTY option contract on the nearest weekly expiry.
async function buildContractOrder({
  side = "BUY",
  optionType,
  strike,
  lots,
  trigger,
  customStopLoss = null,
  customTarget = null,
  slHoldSeconds = DEFAULT_SL_HOLD_SECONDS,
  conditionalRuleId = null,
}) {
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const expiry = nearestExpiry(instruments, UNDERLYING, istDateString());
  if (!expiry) throw new Error("No NIFTY weekly expiry found");
  const contract = instruments.find((row) => (
    row.name === UNDERLYING
    && row.expiry === expiry
    && row.instrument_type === optionType
    && Number(row.strike) === strike
  ));
  if (!contract) throw new Error(`No ${UNDERLYING} ${strike} ${optionType} contract for ${expiry}`);
  const key = `NFO:${contract.tradingsymbol}`;
  const quote = (await fetchQuotes(session, [key]))[key];
  const ltp = Number(quote?.last_price);
  if (!(ltp > 0)) throw new Error(`No LTP for ${contract.tradingsymbol}`);
  const lotSize = Number(contract.lot_size) || 0;
  if (!lotSize) throw new Error(`No lot size for ${contract.tradingsymbol}`);
  const tickSize = Number(contract.tick_size) || 0.05;
  const slNum = Number(customStopLoss);
  const tgtNum = Number(customTarget);
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    side,
    trigger,
    tradingsymbol: contract.tradingsymbol,
    instrumentKey: key,
    instrumentToken: Number(contract.instrument_token) || 0,
    optionType,
    strike,
    expiry,
    lots,
    lotSize,
    tickSize,
    quantity: lots * lotSize,
    ltp,
    limitPrice: liveLimitPrice(side, ltp, tickSize),
    book: topOfBook(quote),
    customStopLoss: Number.isFinite(slNum) && slNum > 0 ? roundToTick(slNum, tickSize) : null,
    customTarget: Number.isFinite(tgtNum) && tgtNum > 0 ? roundToTick(tgtNum, tickSize) : null,
    slHoldSeconds: Number.isFinite(Number(slHoldSeconds)) ? Math.max(0, Math.min(30, Math.round(Number(slHoldSeconds)))) : DEFAULT_SL_HOLD_SECONDS,
    conditionalRuleId: conditionalRuleId || null,
    createdAtMs: Date.now(),
    createdIst: istTime(),
  };
}

function buildOrder(side, level, spot, optionType, fixedStrike = null) {
  return buildContractOrder({
    optionType,
    strike: fixedStrike || Math.round(spot / STRIKE_STEP) * STRIKE_STEP,
    lots: state.defaultLots,
    trigger: { side, level, spot, event: "crossed" },
  });
}

/* ---------- Option chain for the manual order picker ---------- */

const CHAIN_CACHE_MS = 8000;
let chainCache = { at: 0, atm: 0, data: null };

// Five strikes per side: ATM and two steps either side of spot, so the lists stay balanced.
export async function getOptionChain(spot) {
  if (!(spot > 0)) throw new Error("No NIFTY spot yet");
  const atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
  if (chainCache.data && chainCache.atm === atm && Date.now() - chainCache.at < CHAIN_CACHE_MS) {
    return { ...chainCache.data, spot: round2(spot) };
  }
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const expiry = nearestExpiry(instruments, UNDERLYING, istDateString());
  if (!expiry) throw new Error("No NIFTY weekly expiry found");
  const rows = contractsForExpiry(instruments, UNDERLYING, expiry);
  const picked = [];
  for (const optionType of ["CE", "PE"]) {
    for (const k of [-2, -1, 0, 1, 2]) {
      const strike = atm + k * STRIKE_STEP;
      const row = rows.find((r) => r.instrument_type === optionType && Number(r.strike) === strike);
      if (row) picked.push({ optionType, strike, row });
    }
  }
  const keys = picked.map((p) => `NFO:${p.row.tradingsymbol}`);
  const quotes = keys.length ? await fetchQuotes(session, keys) : {};
  const legs = picked.map(({ optionType, strike, row }) => {
    const top = topOfBook(quotes[`NFO:${row.tradingsymbol}`]);
    return {
      optionType,
      strike,
      tradingsymbol: row.tradingsymbol,
      instrumentKey: `NFO:${row.tradingsymbol}`,
      lotSize: Number(row.lot_size) || 0,
      ltp: top.ltp || null,
      ask: top.bestAsk || null,
      bid: top.bestBid || null,
      atm: strike === atm,
    };
  });
  const data = {
    spot: round2(spot),
    atm,
    expiry,
    ce: legs.filter((l) => l.optionType === "CE").sort((a, b) => a.strike - b.strike),
    pe: legs.filter((l) => l.optionType === "PE").sort((a, b) => a.strike - b.strike),
    fetchedAt: istTime(),
  };
  chainCache = { at: Date.now(), atm, data };
  return data;
}

/* ---------- Paper fills, live P&L and exits ---------- */

const isShort = (trade) => trade?.side === "SELL";

// Points gained on the position: price rise for a long, price fall for a short.
function pointsMove(trade, price) {
  return isShort(trade) ? trade.entryFillPrice - price : price - trade.entryFillPrice;
}

// Marks a position at its exit side: bid for longs, ask for shorts.
function livePnl(trade, markPrice) {
  const grossPnl = round2(pointsMove(trade, markPrice) * trade.quantity);
  return {
    markPrice,
    grossPnl,
    netPnl: round2(grossPnl - trade.estimatedCharges),
    pnlPct: round2((pointsMove(trade, markPrice) / trade.entryFillPrice) * 100),
    updatedIst: istTime(),
  };
}

// Limit comes from the ask at signal time; the fill is checked against a fresh ask
// one quote later (~1 s), so a premium that runs away is recorded as missed.
async function simulatePaperEntry(order, why) {
  const { book } = order;
  const base = {
    id: order.id,
    mode: "PAPER",
    dateIst: istDateString(),
    trigger: order.trigger,
    tradingsymbol: order.tradingsymbol,
    instrumentKey: order.instrumentKey,
    optionType: order.optionType,
    strike: order.strike,
    expiry: order.expiry,
    lots: order.lots,
    lotSize: order.lotSize,
    tickSize: order.tickSize,
    quantity: order.quantity,
    side: order.side || "BUY",
    signalAsk: book.bestAsk,
    signalAskQty: book.bestAskQty,
    signalBid: book.bestBid,
    signalLtp: book.ltp,
    // BUY pays the ask (limit above it); SELL receives the bid (limit below it).
    limitEntryPrice: isShort(order)
      ? (book.bestBid > 0 ? round2(Math.max(0.05, book.bestBid - ENTRY_ASK_BUFFER)) : null)
      : (book.bestAsk > 0 ? round2(book.bestAsk + ENTRY_ASK_BUFFER) : null),
    estimatedCharges: CHARGES_PER_LOT * order.lots,
    openedAtIst: istTime(),
    openedAt: new Date().toISOString(),
  };

  const short = isShort(order);
  const sideLabel = short ? "bid" : "ask";
  let fillPrice = 0;
  let missReason = null;
  if (!((short ? book.bestBid : book.bestAsk) > 0)) {
    missReason = `No ${sideLabel} in the order book at signal time`;
  } else {
    try {
      const fresh = topOfBook(await quoteFor(order.instrumentKey));
      fillPrice = short ? fresh.bestBid : fresh.bestAsk;
    } catch (err) {
      missReason = `Fill check quote failed: ${err.message}`;
    }
    if (!missReason && !(fillPrice > 0)) missReason = `${sideLabel === "bid" ? "Bid" : "Ask"} disappeared before the fill`;
    else if (!missReason && !short && fillPrice > base.limitEntryPrice) {
      missReason = `Ask ${fmtNum(fillPrice)} ran above limit ${fmtNum(base.limitEntryPrice)}`;
    } else if (!missReason && short && fillPrice < base.limitEntryPrice) {
      missReason = `Bid ${fmtNum(fillPrice)} fell below limit ${fmtNum(base.limitEntryPrice)}`;
    }
  }

  if (missReason) {
    paper.trades.unshift({ ...base, status: "UNFILLED_MISSED", fillCheckPrice: fillPrice || null, missReason });
    persistPaper(`paper: missed ${order.tradingsymbol}`);
    emit();
    await telegram([
      "<b>📝 PAPER ORDER MISSED</b>",
      why,
      `${orderLine(order)} · limit ${fmtNum(base.limitEntryPrice)}`,
      esc(missReason),
    ]);
    return { outcome: "PAPER_MISSED", missReason };
  }

  const entryFillPrice = round2(fillPrice);
  // Stop and target are expressed on the mark price: a long exits when the bid moves
  // down to the stop or up to the target; a short exits when the ask moves up to the stop or down to the target.
  const defaultSl = short
    ? roundToTick(entryFillPrice * (1 + state.stopLossPct / 100), order.tickSize)
    : Math.max(0.05, roundToTick(entryFillPrice * (1 - state.stopLossPct / 100), order.tickSize));
  const defaultTarget = short
    ? Math.max(0.05, roundToTick(entryFillPrice * (1 - Math.min(state.targetPct, TARGET_CAP_PCT) / 100), order.tickSize))
    : roundToTick(entryFillPrice * (1 + state.targetPct / 100), order.tickSize);
  const validCustomSl = order.customStopLoss > 0
    && (short ? order.customStopLoss > entryFillPrice : order.customStopLoss < entryFillPrice);
  const validCustomTarget = order.customTarget > 0
    && (short ? order.customTarget < entryFillPrice : order.customTarget > entryFillPrice);
  const stopLoss = validCustomSl ? order.customStopLoss : defaultSl;
  const target = validCustomTarget ? order.customTarget : defaultTarget;
  const trade = {
    ...base,
    status: "OPEN",
    entryFillPrice,
    stopLossPct: state.stopLossPct,
    targetPct: state.targetPct,
    stopLoss,
    target,
    slHoldSeconds: Number.isFinite(Number(order.slHoldSeconds)) ? Number(order.slHoldSeconds) : DEFAULT_SL_HOLD_SECONDS,
    slHoldSinceMs: null,
    slShakeoutsSurvived: 0,
    conditionalRuleId: order.conditionalRuleId || null,
  };
  trade.live = livePnl(trade, short ? (book.bestAsk || entryFillPrice) : (book.bestBid || entryFillPrice));
  paper.trades.unshift(trade);
  persistPaper(`paper: open ${trade.tradingsymbol}`);
  ensureMonitor();
  emit();
  await telegram([
    "<b>📝 PAPER TRADE OPEN</b>",
    why,
    `${orderLine(order)} filled at ${sideLabel} ${fmtNum(entryFillPrice)} (limit ${fmtNum(trade.limitEntryPrice)})`,
    `SL ${fmtNum(trade.stopLoss)} · Target ${fmtNum(trade.target)} · est. charges ₹${fmtNum(trade.estimatedCharges, 0)}`,
    `Paper fills today: ${paperFillsToday()}/${state.maxOrdersPerDay}`,
  ]);
  return { outcome: "PAPER_OPEN", trade };
}

// `mark` is the bid for a long and the ask for a short; exits slip against us by EXIT_SLIPPAGE.
async function closePaperTrade(id, reason, mark) {
  const trade = paper.trades.find((t) => t.id === id);
  if (!trade || trade.status !== "OPEN") return null;
  const marketPrice = mark > 0 ? mark : (trade.live?.markPrice || trade.entryFillPrice);
  const exitPrice = round2(isShort(trade)
    ? marketPrice + EXIT_SLIPPAGE
    : Math.max(0.05, marketPrice - EXIT_SLIPPAGE));
  const grossPnl = round2(pointsMove(trade, exitPrice) * trade.quantity);
  Object.assign(trade, {
    status: "CLOSED",
    exitReason: reason,
    exitMark: round2(marketPrice),
    exitPrice,
    grossPnl,
    netPnl: round2(grossPnl - trade.estimatedCharges),
    pnlPct: round2((pointsMove(trade, exitPrice) / trade.entryFillPrice) * 100),
    closedAtIst: istTime(),
    closedAt: new Date().toISOString(),
    live: null,
  });
  persistPaper(`paper: ${reason} ${trade.tradingsymbol}`);
  emit();
  const stats = paperStats();
  await telegram([
    `<b>🏁 PAPER EXIT [${reason}]</b>: ${esc(trade.tradingsymbol)} ${fmtNum(trade.entryFillPrice)} → ${fmtNum(exitPrice)} | Net P&amp;L: <b>${signedRupees(trade.netPnl)}</b>`,
    `Gross ${signedRupees(grossPnl)} · charges ₹${fmtNum(trade.estimatedCharges, 0)} · ${trade.pnlPct >= 0 ? "+" : ""}${fmtNum(trade.pnlPct)}%`,
    `Today ${signedRupees(stats.todayNetPnl)} · All-time ${signedRupees(stats.allTimeNetPnl)} · Win rate ${stats.winRatePct ?? 0}% (${stats.wins}/${stats.totalTrades})`,
  ]);
  return trade;
}

// Current mark for the trade's exit side: bid for longs, ask for shorts.
async function currentMarkFor(trade) {
  const { bestBid, bestAsk, ltp } = topOfBook(await quoteFor(trade.instrumentKey));
  return isShort(trade) ? (bestAsk || ltp) : (bestBid || ltp);
}

async function monitorTick() {
  if (monitorBusy) return;
  const trade = openPaperTrade();
  if (!trade) {
    stopMonitor();
    return;
  }
  monitorBusy = true;
  try {
    const { weekend, minutes } = istMinutes();
    const stale = trade.dateIst !== istDateString();
    const inSession = !weekend && minutes >= ORDER_WINDOW_START_MINS && minutes <= SESSION_END_MINS;
    if (stale || (!weekend && minutes >= EOD_EXIT_MINS)) {
      const mark = inSession && !stale ? await currentMarkFor(trade).catch(() => 0) : 0;
      await serial(() => closePaperTrade(trade.id, "EOD_TIME_EXIT", mark));
      return;
    }
    if (!inSession) return;
    const mark = await currentMarkFor(trade);
    if (!(mark > 0)) return;
    trade.live = livePnl(trade, mark);
    paperMeta.lastMonitorError = null;
    const short = isShort(trade);
    const hitTarget = short ? mark <= trade.target : mark >= trade.target;
    const hitStop = short ? mark >= trade.stopLoss : mark <= trade.stopLoss;
    const emergencyLevel = trade.stopLoss > 0
      ? (short ? trade.stopLoss * (1 + SL_EMERGENCY_BUFFER_PCT / 100) : trade.stopLoss * (1 - SL_EMERGENCY_BUFFER_PCT / 100))
      : 0;
    const hitEmergency = emergencyLevel > 0 && (short ? mark >= emergencyLevel : mark <= emergencyLevel);
    if (hitTarget) {
      trade.slHoldSinceMs = null;
      await serial(() => closePaperTrade(trade.id, "TARGET_HIT", mark));
    } else if (hitEmergency) {
      trade.slHoldSinceMs = null;
      await serial(() => closePaperTrade(trade.id, "SL_EMERGENCY", mark));
    } else if (hitStop) {
      const holdSec = Number.isFinite(Number(trade.slHoldSeconds)) ? Math.max(0, Number(trade.slHoldSeconds)) : DEFAULT_SL_HOLD_SECONDS;
      if (holdSec > 0) {
        if (!trade.slHoldSinceMs) {
          trade.slHoldSinceMs = Date.now();
          emit();
          return;
        }
        if (Date.now() - trade.slHoldSinceMs < holdSec * 1000) {
          emit();
          return;
        }
      }
      trade.slHoldSinceMs = null;
      await serial(() => closePaperTrade(trade.id, "SL_HIT", mark));
    } else {
      if (trade.slHoldSinceMs) {
        trade.slHoldSinceMs = null;
        trade.slShakeoutsSurvived = (trade.slShakeoutsSurvived || 0) + 1;
      }
      emit();
    }
  } catch (err) {
    paperMeta.lastMonitorError = err.message;
    emit();
  } finally {
    monitorBusy = false;
  }
}

function ensureMonitor() {
  if (monitorTimer || !openPaperTrade()) return;
  monitorTimer = setInterval(monitorTick, MONITOR_INTERVAL_MS);
  monitorTick();
}

function stopMonitor() {
  clearInterval(monitorTimer);
  monitorTimer = null;
}

/* ---------- Public API ---------- */

export function subscribeExecutor(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let started = null;
export function startExecutor() {
  if (!started) {
    started = loadPaperTrades()
      .catch((err) => console.warn(`Paper trades load failed: ${err.message}`))
      .finally(() => {
        ensureMonitor();
        emit();
      });
    queue = started;
  }
  return started;
}

export function getExecutorStatus() {
  rollDay();
  const staged = state.stagedOrder && Date.now() > state.stagedOrder.expiresAtMs
    ? { ...state.stagedOrder, status: "EXPIRED" }
    : state.stagedOrder;
  let positions = null;
  try { positions = positionStatusProvider?.() ?? null; } catch { positions = null; }
  let conditional = null;
  try { conditional = conditionalStatusProvider?.() ?? null; } catch { conditional = null; }
  return {
    mode: state.mode,
    executionStyle: state.executionStyle,
    combinedTargetRupees: state.combinedTargetRupees,
    combinedMaxLossRupees: state.combinedMaxLossRupees,
    autoExitOnTargetEnv: process.env.AUTO_EXIT_ON_TARGET === "true",
    opsGuard: opsGuardStatus(),
    positions,
    conditional,
    dateIst: state.dateIst,
    ordersPlacedToday: state.ordersPlacedToday,
    paperOrdersToday: paperFillsToday(),
    maxOrdersPerDay: state.maxOrdersPerDay,
    defaultLots: state.defaultLots,
    stopLossPct: state.stopLossPct,
    targetPct: state.targetPct,
    levelActions: state.levelActions,
    hardLimits: { maxOrdersPerDay: HARD_MAX_ORDERS_PER_DAY, lots: HARD_MAX_LOTS },
    inOrderWindow: inOrderWindow(),
    orderWindowIst: "09:15–15:15",
    proxyConfigured: Boolean(proxyConfig()),
    stagedOrder: staged,
    history: state.history.slice(0, 20),
    paper: {
      openTrade: openPaperTrade(),
      stats: paperStats(),
      trades: paper.trades.slice(0, PAPER_TRADES_IN_STATUS),
      chargesPerLot: CHARGES_PER_LOT,
      entryAskBuffer: ENTRY_ASK_BUFFER,
      exitSlippage: EXIT_SLIPPAGE,
      eodExitIst: "15:25",
      persistence: {
        source: paperMeta.source,
        dataVolume: fs.existsSync(DATA_DIR),
        githubSync: Boolean(process.env.GITHUB_TOKEN),
        githubBranch: PAPER_BRANCH,
        lastSyncAt: paperMeta.lastSyncAt,
        lastSyncError: paperMeta.lastSyncError,
      },
      lastMonitorError: paperMeta.lastMonitorError,
    },
  };
}

const isBlank = (v) => v === undefined || v === null || v === "";

// Mode and execution style are set independently; either may be omitted.
export function setMode(mode, confirm, executionStyle) {
  if (isBlank(mode) && isBlank(executionStyle)) throw new Error("Send mode and/or executionStyle");
  let nextStyle = state.executionStyle;
  if (!isBlank(executionStyle)) {
    nextStyle = String(executionStyle).toUpperCase();
    if (!EXECUTION_STYLES.includes(nextStyle)) throw new Error("executionStyle must be AUTO or CONFIRM");
    if (nextStyle === "AUTO" && state.executionStyle !== "AUTO" && confirm !== "AUTO" && confirm !== "LIVE") {
      throw new Error("Switching to Auto-Fire requires confirm: \"AUTO\"");
    }
  }
  let nextMode = state.mode;
  if (!isBlank(mode)) {
    nextMode = String(mode).toUpperCase();
    if (nextMode !== "PAPER" && nextMode !== "LIVE") throw new Error("Mode must be PAPER or LIVE");
    if (nextMode === "LIVE" && state.mode !== "LIVE" && confirm !== "LIVE") {
      throw new Error("Switching to LIVE requires confirm: \"LIVE\"");
    }
  }
  const at = new Date().toISOString();
  if (state.executionStyle !== nextStyle) {
    state.executionStyle = nextStyle;
    pushHistory({ type: "STYLE", executionStyle: nextStyle, timeIst: istTime(), at });
  }
  if (state.mode !== nextMode) {
    state.mode = nextMode;
    state.stagedOrder = null;
    pushHistory({ type: "MODE", mode: nextMode, executionStyle: state.executionStyle, timeIst: istTime(), at });
  }
  notify();
  return getExecutorStatus();
}

// Rupee threshold: blank / 0 / null turns it off.
function rupeeSetting(value, current, label) {
  if (value === undefined) return current;
  if (value === null || value === "" || Number(value) === 0) return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > MAX_PNL_THRESHOLD) throw new Error(`${label} must be ₹1–₹${MAX_PNL_THRESHOLD}, or blank for off`);
  return n;
}

export function getExecutorConfig() {
  rollDay();
  return {
    mode: state.mode,
    executionStyle: state.executionStyle,
    combinedTargetRupees: state.combinedTargetRupees,
    combinedMaxLossRupees: state.combinedMaxLossRupees,
  };
}

export function setAfterLiveOrderHook(fn) {
  afterLiveOrderHook = fn;
}

export function setPositionStatusProvider(fn) {
  positionStatusProvider = fn;
}

export function setConditionalStatusProvider(fn) {
  conditionalStatusProvider = fn;
}

export function setConditionalHooks(hooks) {
  conditionalHooks = { ...conditionalHooks, ...(hooks || {}) };
}

export function notifyExecutorListeners() {
  emit();
}

function afterLiveOrder() {
  try { afterLiveOrderHook?.(); } catch (err) { console.warn(`Position sync hook failed: ${err.message}`); }
}

function intSetting(value, current, min, max, label) {
  const n = value === undefined || value === null || value === "" ? current : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be ${min}–${max}`);
  return n;
}

const LEVEL_ACTIONS = ["CE", "PE", "OFF"];

function parseLevelAction(value) {
  const v = String(value || "").toUpperCase().trim();
  if (v === "OFF") return { off: true };
  if (v === "CE" || v === "PE") return { off: false, optionType: v, strike: null };
  const m = v.match(/^(CE|PE):(\d+)$/);
  if (m) {
    const strike = Number(m[2]);
    if (strike > 0 && strike % STRIKE_STEP === 0) return { off: false, optionType: m[1], strike };
  }
  return null;
}

function levelActionSetting(value, current, label) {
  if (value === undefined || value === null || value === "") return current;
  const v = String(value).toUpperCase().trim();
  if (!parseLevelAction(v)) throw new Error(`${label} must be CE, PE, OFF, or CE/PE:strike`);
  return v;
}

export function setExecutorSettings({
  maxOrdersPerDay, defaultLots, stopLossPct, targetPct, levelActions, combinedTargetRupees, combinedMaxLossRupees,
}) {
  const next = {
    combinedTargetRupees: rupeeSetting(combinedTargetRupees, state.combinedTargetRupees, "Combined profit target"),
    combinedMaxLossRupees: rupeeSetting(combinedMaxLossRupees, state.combinedMaxLossRupees, "Combined max loss"),
    maxOrdersPerDay: intSetting(maxOrdersPerDay, state.maxOrdersPerDay, 1, HARD_MAX_ORDERS_PER_DAY, "Max orders per day"),
    defaultLots: intSetting(defaultLots, state.defaultLots, 1, HARD_MAX_LOTS, "Lots"),
    stopLossPct: intSetting(stopLossPct, state.stopLossPct, 5, 90, "Stop-loss %"),
    targetPct: intSetting(targetPct, state.targetPct, 5, 500, "Target %"),
    levelActions: {
      above: levelActionSetting(levelActions?.above, state.levelActions.above, "Break-above action"),
      below: levelActionSetting(levelActions?.below, state.levelActions.below, "Break-below action"),
    },
  };
  Object.assign(state, next);
  notify();
  return getExecutorStatus();
}

export function cancelStagedOrder() {
  const prev = state.stagedOrder;
  if (prev) {
    pushHistory({ ...prev, status: "DISCARDED", timeIst: istTime(), at: new Date().toISOString() });
    state.stagedOrder = null;
    try { conditionalHooks.onStagedDismissed?.({ staged: prev, reason: "DISCARDED" }); } catch { /* ignore */ }
  }
  notify();
  return getExecutorStatus();
}

export function closePaperTradeNow() {
  return serial(async () => {
    const trade = openPaperTrade();
    if (!trade) throw new Error("No open paper trade");
    const { weekend, minutes } = istMinutes();
    const inSession = !weekend && minutes >= ORDER_WINDOW_START_MINS && minutes <= SESSION_END_MINS;
    const mark = inSession ? await currentMarkFor(trade).catch(() => 0) : 0;
    await closePaperTrade(trade.id, "MANUAL_EXIT", mark);
    return getExecutorStatus();
  });
}

// Called by ws-watcher on a confirmed level cross. PAPER simulates a depth-based fill;
// LIVE + AUTO places the order immediately; LIVE + CONFIRM only stages it.
export function onLevelCross({ side, level, spot }) {
  return serial(async () => {
    rollDay();
    const rawAction = state.levelActions?.[side] || (side === "above" ? "CE" : "PE");
    const parsed = parseLevelAction(rawAction) || { off: false, optionType: side === "above" ? "CE" : "PE", strike: null };
    if (parsed.off) return;
    if (!inOrderWindow()) return;
    const isLive = state.mode === "LIVE";
    if (isLive) {
      if (state.ordersPlacedToday >= state.maxOrdersPerDay) return;
      if (state.stagedOrder && Date.now() <= state.stagedOrder.expiresAtMs) return;
    } else {
      if (openPaperTrade() || paperFillsToday() >= state.maxOrdersPerDay) return;
    }

    let order;
    try {
      order = await buildOrder(side, level, spot, parsed.optionType, parsed.strike);
    } catch (err) {
      pushHistory({ type: "ERROR", mode: state.mode, error: err.message, timeIst: istTime(), at: new Date().toISOString() });
      notify();
      return;
    }
    const targetLabel = parsed.strike ? `${parsed.strike} ${parsed.optionType}` : `ATM ${parsed.optionType}`;
    const why = `NIFTY crossed ${side === "above" ? "above Watch Above" : "below Watch Below"} ${fmtNum(level, 0)} (spot ${fmtNum(spot)}) → buy ${targetLabel}`;

    if (!isLive) {
      await simulatePaperEntry(order, why);
      return;
    }

    if (state.executionStyle === "AUTO") {
      await fireAutoLiveEntry(order, why);
      return;
    }

    const { book, ...liveOrder } = order;
    state.stagedOrder = { ...liveOrder, mode: "LIVE", status: "STAGED_AWAITING_CONFIRM", expiresAtMs: Date.now() + STAGE_TTL_MS };
    notify();
    await telegram([
      "<b>⚠️ LIVE ORDER STAGED — AWAITING YOUR CONFIRM</b>",
      why,
      `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} (LTP ${fmtNum(order.ltp)})`,
      `Expires in ${STAGE_TTL_MS / 60000} min. Nothing is sent to Kite until you confirm.`,
      `🔗 <a href="${esc(watchUrl())}">Review &amp; Confirm</a>`,
    ]);
  });
}

// LIVE + AUTO: MIS LIMIT at best ask + 3 (BUY) or best bid - 3 (SELL), through the OPS guard and static-IP proxy.
// Runs inside serial(); daily limit and order window were checked by the caller.
async function fireAutoLiveEntry(order, why) {
  const { book, ...liveOrder } = order;
  const side = order.side === "SELL" ? "SELL" : "BUY";
  const isSell = side === "SELL";
  const at = () => new Date().toISOString();
  const skip = async (reason) => {
    pushHistory({ ...liveOrder, side, status: "AUTO_SKIPPED", error: reason, timeIst: istTime(), at: at() });
    notify();
    await telegram(["<b>⏭️ AUTO ENTRY SKIPPED</b>", why, orderLine(order), esc(reason)]);
    return { outcome: "AUTO_SKIPPED", error: reason };
  };
  const refPrice = isSell ? (Number(book?.bestBid) || 0) : (Number(book?.bestAsk) || 0);
  const bookLabel = isSell ? "best bid" : "best ask";
  if (!(refPrice > 0)) return skip(`No ${bookLabel} in the order book; not firing blind`);
  const spreadPct = order.ltp > 0
    ? ((isSell ? order.ltp - refPrice : refPrice - order.ltp) / order.ltp) * 100
    : 0;
  if (spreadPct > AUTO_MAX_SPREAD_PCT) {
    return skip(`${bookLabel} ${fmtNum(refPrice)} is ${spreadPct.toFixed(1)}% off LTP ${fmtNum(order.ltp)}; book too thin`);
  }
  const gap = Date.now() - state.lastOrderAtMs;
  if (gap < MIN_ORDER_GAP_MS) await sleep(MIN_ORDER_GAP_MS - gap);

  const limitPrice = isSell
    ? Math.max(order.tickSize, roundToTick(refPrice - AUTO_ASK_BUFFER, order.tickSize))
    : roundUpToTick(refPrice + AUTO_ASK_BUFFER, order.tickSize);
  const live = { ...liveOrder, side, bestAsk: book?.bestAsk || 0, bestBid: book?.bestBid || 0, limitPrice };
  state.lastOrderAtMs = Date.now();
  try {
    const session = await getKiteSession();
    const orderId = await placeKiteOrder(session, live);
    state.ordersPlacedToday += 1;
    pushHistory({ ...live, status: "LIVE_PLACED", executionStyle: "AUTO", orderId, timeIst: istTime(), at: at() });
    notify();
    afterLiveOrder();
    console.log(`AUTO live entry placed: ${side} ${live.tradingsymbol} x${live.quantity} @ ${live.limitPrice} · order ${orderId}`);
    await telegram([
      `<b>🤖 AUTO LIVE ENTRY EXECUTED: ${side} ${esc(live.tradingsymbol)} @ ₹${fmtNum(live.limitPrice)} | Order ID #${esc(orderId)}</b>`,
      why,
      `${orderLine(live)} · MIS LIMIT ${fmtNum(live.limitPrice)} (${isSell ? `bid ${fmtNum(refPrice)} − ${AUTO_ASK_BUFFER}` : `ask ${fmtNum(refPrice)} + ${AUTO_ASK_BUFFER}`})`,
      ...(live.customStopLoss || live.customTarget
        ? [`Auto-Exit Watch: SL ${live.customStopLoss ? `₹${fmtNum(live.customStopLoss)}` : "off"} · Target ${live.customTarget ? `₹${fmtNum(live.customTarget)}` : "off"}`]
        : []),
      `Static IP proxy: ${proxyConfig() ? "on" : "off"} · Live orders today: ${state.ordersPlacedToday}/${state.maxOrdersPerDay}`,
      `🔗 <a href="${esc(watchUrl())}">Live Watch</a>`,
    ]);
    return { outcome: "LIVE_PLACED", orderId, order: live, fillEstimate: refPrice };
  } catch (err) {
    pushHistory({ ...live, status: "LIVE_REJECTED", executionStyle: "AUTO", error: err.message, timeIst: istTime(), at: at() });
    notify();
    await telegram(["<b>❌ AUTO LIVE ENTRY FAILED</b>", why, orderLine(live), esc(err.message)]);
    return { outcome: "LIVE_REJECTED", error: err.message };
  }
}

// Called by conditional-orders.js when an armed NIFTY option price condition crosses during 09:15–15:15 IST.
export function executeConditionalEntry({
  side = "BUY",
  optionType,
  strike,
  lots,
  stopLoss = null,
  target = null,
  slHoldSeconds = DEFAULT_SL_HOLD_SECONDS,
  triggerPrice,
  operator = ">=",
  ltpAtTrigger,
  ruleId,
}) {
  return serial(async () => {
    rollDay();
    if (!inOrderWindow()) return { outcome: "SKIPPED", error: "Outside 09:15–15:15 IST order window" };
    const action = String(side || "BUY").toUpperCase();
    const type = String(optionType || "").toUpperCase();
    const k = Number(strike);
    const qty = Math.round(Number(lots ?? state.defaultLots));
    if (action !== "BUY" && action !== "SELL") return { outcome: "SKIPPED", error: "Invalid side" };
    if (type !== "CE" && type !== "PE") return { outcome: "SKIPPED", error: "Invalid optionType" };
    if (!(k > 0) || k % STRIKE_STEP !== 0) return { outcome: "SKIPPED", error: "Invalid NIFTY strike" };
    if (!(qty >= 1 && qty <= HARD_MAX_LOTS)) return { outcome: "SKIPPED", error: `Lots must be 1–${HARD_MAX_LOTS}` };

    const isLive = state.mode === "LIVE";
    if (isLive) {
      if (state.ordersPlacedToday >= state.maxOrdersPerDay) {
        return { outcome: "SKIPPED", error: `Daily live order limit reached (${state.ordersPlacedToday}/${state.maxOrdersPerDay})` };
      }
      if (state.executionStyle !== "AUTO" && state.stagedOrder && Date.now() <= state.stagedOrder.expiresAtMs) {
        return { outcome: "SKIPPED", error: "Another live order is already staged awaiting confirm" };
      }
    } else {
      if (openPaperTrade()) return { outcome: "SKIPPED", error: "A paper trade is already open; close it first" };
      if (paperFillsToday() >= state.maxOrdersPerDay) {
        return { outcome: "SKIPPED", error: `Daily paper order limit reached (${paperFillsToday()}/${state.maxOrdersPerDay})` };
      }
    }

    let order;
    try {
      order = await buildContractOrder({
        side: action,
        optionType: type,
        strike: k,
        lots: qty,
        customStopLoss: stopLoss,
        customTarget: target,
        slHoldSeconds,
        conditionalRuleId: ruleId,
        trigger: { side: "CONDITIONAL", operator, level: triggerPrice, ltpAtTrigger, event: "option_price_trigger", ruleId },
      });
    } catch (err) {
      pushHistory({ type: "ERROR", mode: state.mode, error: err.message, timeIst: istTime(), at: new Date().toISOString() });
      notify();
      return { outcome: "FAILED", error: err.message };
    }

    const opWord = operator === "<=" ? "≤" : "≥";
    const why = `Conditional ${action} triggered: NIFTY ${k} ${type} LTP ₹${fmtNum(ltpAtTrigger || order.ltp)} ${opWord} ₹${fmtNum(triggerPrice)}`;

    if (!isLive) {
      const res = await simulatePaperEntry(order, why);
      return { ...res, mode: "PAPER", order };
    }

    if (state.executionStyle === "AUTO") {
      const res = await fireAutoLiveEntry(order, why);
      return { ...res, mode: "LIVE", executionStyle: "AUTO" };
    }

    const { book, ...liveOrder } = order;
    state.stagedOrder = { ...liveOrder, mode: "LIVE", status: "STAGED_AWAITING_CONFIRM", expiresAtMs: Date.now() + STAGE_TTL_MS };
    notify();
    await telegram([
      "<b>🎯 CONDITIONAL LIVE ORDER STAGED — AWAITING CONFIRM</b>",
      why,
      `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} (LTP ${fmtNum(order.ltp)})`,
      ...(order.customStopLoss || order.customTarget
        ? [`Planned Exit Watch: SL ${order.customStopLoss ? `₹${fmtNum(order.customStopLoss)}` : "off"} · Target ${order.customTarget ? `₹${fmtNum(order.customTarget)}` : "off"}`]
        : []),
      `Expires in ${STAGE_TTL_MS / 60000} min. Nothing is sent to Kite until you confirm.`,
      `🔗 <a href="${esc(watchUrl())}">Review &amp; Confirm</a>`,
    ]);
    return { outcome: "STAGED", mode: "LIVE", executionStyle: "CONFIRM", stagedOrderId: liveOrder.id, order: liveOrder };
  });
}

// Manual order from the dashboard. PAPER fills right away; LIVE only stages, same as a level cross.
// Errors are thrown (not swallowed) so the UI can show them.
export function placeManualOrder({ side, optionType, strike, lots, stopLoss = null, target = null, slHoldSeconds = DEFAULT_SL_HOLD_SECONDS }) {
  return serial(async () => {
    rollDay();
    const action = String(side || "").toUpperCase();
    if (action !== "BUY" && action !== "SELL") throw new Error("Choose BUY or SELL");
    const type = String(optionType || "").toUpperCase();
    if (type !== "CE" && type !== "PE") throw new Error("Option type must be CE or PE");
    const k = Number(strike);
    if (!(k > 0) || k % STRIKE_STEP !== 0) throw new Error(`Strike must be a multiple of ${STRIKE_STEP}`);
    const qty = Math.round(Number(lots ?? state.defaultLots));
    if (!(qty >= 1 && qty <= HARD_MAX_LOTS)) throw new Error(`Qty must be 1–${HARD_MAX_LOTS} lots`);
    if (!inOrderWindow()) throw new Error("Outside the 09:15–15:15 IST order window");

    const isLive = state.mode === "LIVE";
    if (isLive) {
      if (state.ordersPlacedToday >= state.maxOrdersPerDay) throw new Error("Daily live order limit reached");
      if (state.stagedOrder && Date.now() <= state.stagedOrder.expiresAtMs) {
        throw new Error("A live order is already staged; confirm or discard it first");
      }
    } else {
      if (openPaperTrade()) throw new Error("A paper trade is already open; close it first");
      if (paperFillsToday() >= state.maxOrdersPerDay) throw new Error("Daily paper order limit reached");
    }

    const order = await buildContractOrder({
      side: action,
      optionType: type,
      strike: k,
      lots: qty,
      customStopLoss: stopLoss,
      customTarget: target,
      slHoldSeconds,
      trigger: { side: "MANUAL", level: null, spot: null, event: "manual" },
    });
    const why = `Manual ${action} ${type} ${k} from the dashboard`;

    if (!isLive) {
      await simulatePaperEntry(order, why);
      return;
    }

    const { book, ...liveOrder } = order;
    state.stagedOrder = { ...liveOrder, mode: "LIVE", status: "STAGED_AWAITING_CONFIRM", expiresAtMs: Date.now() + STAGE_TTL_MS };
    notify();
    await telegram([
      "<b>⚠️ LIVE ORDER STAGED — AWAITING YOUR CONFIRM</b>",
      why,
      `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} (LTP ${fmtNum(order.ltp)})`,
      ...(order.customStopLoss || order.customTarget
        ? [`Planned Auto-Exit Watch: SL ${order.customStopLoss ? `₹${fmtNum(order.customStopLoss)}` : "off"} · Target ${order.customTarget ? `₹${fmtNum(order.customTarget)}` : "off"}`]
        : []),
      ...(action === "SELL"
        ? ["Short option: loss is not capped. Margin is required."]
        : []),
      `Expires in ${STAGE_TTL_MS / 60000} min. Nothing is sent to Kite until you confirm.`,
      `🔗 <a href="${esc(watchUrl())}">Review &amp; Confirm</a>`,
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
      try { conditionalHooks.onStagedDismissed?.({ staged, reason: "EXPIRED" }); } catch { /* ignore */ }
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
        limitPrice: liveLimitPrice(staged.side, ltp, staged.tickSize),
        expiresAtMs: Date.now() + STAGE_TTL_MS,
      };
      notify();
      throw new Error(`Premium moved ${drift.toFixed(1)}% since staging; review the new limit and confirm again`);
    }

    const order = { ...staged, ltp, limitPrice: liveLimitPrice(staged.side, ltp, staged.tickSize) };
    state.lastOrderAtMs = Date.now();
    state.stagedOrder = null;
    try {
      const orderId = await placeKiteOrder(session, order);
      state.ordersPlacedToday += 1;
      pushHistory({ ...order, status: "LIVE_PLACED", orderId, timeIst: istTime(), at: new Date().toISOString() });
      try {
        conditionalHooks.onLiveConfirmed?.({ order, orderId, fillEstimate: ltp });
      } catch (err) {
        console.warn(`Conditional live fill hook failed: ${err.message}`);
      }
      notify();
      afterLiveOrder();
      await telegram([
        "<b>✅ LIVE ORDER PLACED</b>",
        `${orderLine(order)} · LIMIT ${fmtNum(order.limitPrice)} · MIS`,
        ...(order.customStopLoss || order.customTarget
          ? [`Auto-Exit Watch Armed: SL ${order.customStopLoss ? `₹${fmtNum(order.customStopLoss)}` : "off"} · Target ${order.customTarget ? `₹${fmtNum(order.customTarget)}` : "off"}`]
          : []),
        `Kite order id ${esc(orderId)}`,
        `Live orders today: ${state.ordersPlacedToday}/${state.maxOrdersPerDay}`,
      ]);
      return getExecutorStatus();
    } catch (err) {
      pushHistory({ ...order, status: "LIVE_REJECTED", error: err.message, timeIst: istTime(), at: new Date().toISOString() });
      try { conditionalHooks.onStagedDismissed?.({ staged: order, reason: "FAILED", error: err.message }); } catch { /* ignore */ }
      notify();
      await telegram(["<b>❌ LIVE ORDER FAILED</b>", orderLine(order), esc(err.message)]);
      throw err;
    }
  });
}
