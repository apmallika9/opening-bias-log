import { KiteTicker } from "kiteconnect";
import { getKiteSession } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";
import { readFeed } from "./feed-store.js";
import { getExecutorStatus, onLevelCross, startExecutor, subscribeExecutor } from "./order-executor.js";
import { getGiftNifty, startGiftNifty } from "./gift-nifty.js";
import { PAGE_URL, compactOi, esc, fmtNum, round2, sendTelegramMessages, signed, signedPct } from "./format.js";
import { formatExitLine, getOpenSignals, onSignalClosed, updateOpenSignalTick } from "./signal-tracker.js";
import { isFeedRunning, istTimeLabel, lastFeedRunAt, runUpdateFeed } from "./update-feed.js";

const NIFTY_KEY = "NSE:NIFTY 50";
const NIFTY_TOKEN = 256265;
const SENSEX_KEY = "BSE:SENSEX";
const SENSEX_TOKEN = 265;
const BANKNIFTY_TOKEN = 260105;
const SIGNAL_TOKENS = { [NIFTY_TOKEN]: "nifty", [BANKNIFTY_TOKEN]: "banknifty", [SENSEX_TOKEN]: "sensex" };
const SIGNAL_LABELS = { nifty: "NIFTY", banknifty: "BANK NIFTY", sensex: "SENSEX" };
const IN_TRADE_INTERVAL_MS = 60 * 1000;
const IN_TRADE_START_MINS = 9 * 60 + 15;
const IN_TRADE_END_MINS = 15 * 60 + 30;
// Skip a 1-minute run when the cron (or another run) finished this recently.
const IN_TRADE_MIN_GAP_MS = 45 * 1000;
const TICK_EVAL_MS = 1000;
const OPEN_SIGNAL_CACHE_MS = 5 * 1000;
const FEED_BIAS_CACHE_MS = 30 * 1000;
const NEAR_WALL_WINDOW_PTS = { nifty: 250, sensex: 700 };
const SESSION_START_MINS = 8 * 60 + 59;
const SESSION_END_MINS = 15 * 60 + 50;
const PROXIMITY_PTS = 10;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const SCHEDULER_INTERVAL_MS = 30 * 1000;
const FEED_LEVELS_TTL_MS = 60 * 1000;
const SSE_HEARTBEAT_MS = 25 * 1000;
const OFFHOURS_QUOTE_MS = 5 * 60 * 1000;
const state = {
  enabled: process.env.WS_WATCHER_ENABLED !== "false",
  connected: false,
  status: "idle",
  lastError: null,
  prevClose: { nifty: null, sensex: null },
  liveTicks: { nifty: null, sensex: null },
  customLevels: { nifty: { above: null, below: null } },
  lastAlerts: [],
  inTrade: { active: false, lastRunAt: null, lastResult: null },
};

let ticker = null;
let connecting = false;
let disconnectedSinceMs = 0;
let lastPrice = null;
const STUCK_CONNECT_MS = 60 * 1000;
let feedLevelsCache = { at: 0, nifty: null, sensex: null };
const cooldowns = new Map();
const sseClients = new Set();

function istClock(date = new Date()) {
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
    weekday: get("weekday"),
    minutes: hour * 60 + Number(get("minute")),
    hms: `${String(hour).padStart(2, "0")}:${get("minute")}:${get("second")} IST`,
  };
}

function inSession(date = new Date()) {
  const { weekday, minutes } = istClock(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= SESSION_START_MINS && minutes <= SESSION_END_MINS;
}

function inTradeWindow(date = new Date()) {
  const { weekday, minutes } = istClock(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= IN_TRADE_START_MINS && minutes <= IN_TRADE_END_MINS;
}

/* ---------- 1-minute market-hours loop: feed runs + per-tick stop-loss / milestone checks ---------- */

let inTradeRunning = false;
let openSignalCache = { at: 0, list: [] };
let feedBiasCache = { at: 0, sides: {} };
const lastTickEvalMs = {};

function openSignalsCached() {
  if (Date.now() - openSignalCache.at > OPEN_SIGNAL_CACHE_MS) {
    let list = [];
    try { list = getOpenSignals(); } catch (err) { console.warn(`Open signal lookup failed: ${err.message}`); }
    openSignalCache = { at: Date.now(), list };
  }
  return openSignalCache.list;
}

// Latest bias side and group counts per index, from the feed (refreshed at most every 30 s).
function feedBiasSides() {
  if (Date.now() - feedBiasCache.at > FEED_BIAS_CACHE_MS) {
    const alert = readFeed()?.fnoAlert || {};
    const sides = {};
    for (const key of Object.keys(SIGNAL_LABELS)) {
      const b = alert[key]?.bias || {};
      sides[key] = { side: b.side || "NEUTRAL", bull: b.score?.bull ?? 0, bear: b.score?.bear ?? 0 };
    }
    feedBiasCache = { at: Date.now(), sides };
  }
  return feedBiasCache.sides;
}

const strengthOf = (bias, sideInfo) => (bias === "CE" ? sideInfo?.bull : sideInfo?.bear) ?? 0;

// Every market minute while enabled: full option chain + 4-Edge evaluation, signal events, SQLite snapshot.
async function inTradeLoop() {
  const active = state.enabled && inTradeWindow();
  state.inTrade.active = active;
  if (!active || inTradeRunning) return;
  if (isFeedRunning() || Date.now() - lastFeedRunAt() < IN_TRADE_MIN_GAP_MS) return;
  inTradeRunning = true;
  try {
    const { result } = await runUpdateFeed({ reason: "IN_TRADE_1M" });
    state.inTrade.lastRunAt = new Date().toISOString();
    state.inTrade.lastResult = result?.skipped ? result.reason : (result?.fnoError ? `FNO_ERROR: ${result.fnoError}` : "OK");
    openSignalCache.at = 0;
    feedBiasCache.at = 0;
  } catch (err) {
    state.inTrade.lastResult = `ERROR: ${err.message}`;
    console.warn(`IN_TRADE_1M feed run failed: ${err.message}`);
  } finally {
    inTradeRunning = false;
  }
}

function exitOnTickStopLoss(key, sig, price) {
  const closed = onSignalClosed({ index: key, timeIst: istTimeLabel(), exitReason: "HARD_SL_BREACHED", exitSpot: price });
  openSignalCache.at = 0;
  if (!closed) return;
  const line = formatExitLine({
    index: sig.index,
    prevBias: sig.bias,
    strength: strengthOf(sig.bias, feedBiasSides()[key]),
    reason: "HARD_SL_BREACHED",
    capturedPts: closed.capturedIndexPts,
  });
  sendTelegramMessages([esc(line)]).catch((err) => console.warn(`Tick SL Telegram failed: ${err.message}`));
}

function evaluateSignalTicks(ticks) {
  if (!inTradeWindow()) return;
  const open = openSignalsCached();
  if (!open.length) return;
  const sides = feedBiasSides();
  for (const t of ticks) {
    const key = SIGNAL_TOKENS[t.instrument_token];
    const price = Number(t.last_price);
    if (!key || !(price > 0)) continue;
    const sig = open.find((s) => s.index === SIGNAL_LABELS[key]);
    if (!sig) continue;
    const now = Date.now();
    if (now - (lastTickEvalMs[key] || 0) < TICK_EVAL_MS) continue;
    lastTickEvalMs[key] = now;

    const sl = Number(sig.hardStopLoss);
    if (sl > 0 && ((sig.bias === "CE" && price < sl) || (sig.bias === "PE" && price > sl))) {
      exitOnTickStopLoss(key, sig, price);
      continue;
    }
    const feed = sides[key] || {};
    const milestone = updateOpenSignalTick({
      indexName: key,
      timeIst: istTimeLabel(),
      spot: price,
      edgeAligned: feed.side === sig.bias,
      strength: strengthOf(sig.bias, feed),
    });
    if (milestone?.message) {
      openSignalCache.at = 0;
      sendTelegramMessages([esc(milestone.message)])
        .catch((err) => console.warn(`Tick milestone Telegram failed: ${err.message}`));
    }
  }
}

function nearWallFromOiMap(oiMap, spot, side, windowPts) {
  if (!oiMap || !(spot > 0)) return null;
  let best = null;
  for (const [k, row] of Object.entries(oiMap)) {
    const strike = Number(k);
    if (!Number.isFinite(strike)) continue;
    const inRange = side === "CE"
      ? strike >= spot && strike <= spot + windowPts
      : strike >= spot - windowPts && strike <= spot;
    if (!inRange) continue;
    const oi = Number(side === "CE" ? row?.ce : row?.pe) || 0;
    if (oi > 0 && (!best || oi > best.oi)) best = { strike, oi };
  }
  return best;
}

function defaultLevelsFor(idxData, windowPts) {
  const spot = Number(idxData?.spot) || 0;
  const nearAbove = idxData?.nearCallWall?.strike ? idxData.nearCallWall : nearWallFromOiMap(idxData?.oiMap, spot, "CE", windowPts);
  const nearBelow = idxData?.nearPutWall?.strike ? idxData.nearPutWall : nearWallFromOiMap(idxData?.oiMap, spot, "PE", windowPts);
  const aboveWall = nearAbove || idxData?.callWall || null;
  const belowWall = nearBelow || idxData?.putWall || null;
  return {
    above: aboveWall?.strike ?? null,
    below: belowWall?.strike ?? null,
    aboveOi: aboveWall?.oi ? compactOi(aboveWall.oi) : null,
    belowOi: belowWall?.oi ? compactOi(belowWall.oi) : null,
    aboveIsNear: Boolean(nearAbove),
    belowIsNear: Boolean(nearBelow),
  };
}

function getDefaultLevels() {
  if (Date.now() - feedLevelsCache.at < FEED_LEVELS_TTL_MS && feedLevelsCache.nifty) return feedLevelsCache;
  const fno = readFeed().fnoAlert;
  feedLevelsCache = {
    at: Date.now(),
    nifty: defaultLevelsFor(fno?.nifty, NEAR_WALL_WINDOW_PTS.nifty),
    sensex: defaultLevelsFor(fno?.sensex, NEAR_WALL_WINDOW_PTS.sensex),
  };
  return feedLevelsCache;
}

function effectiveLevels() {
  const custom = state.customLevels.nifty;
  const { nifty: oi, sensex: sx } = getDefaultLevels();
  return {
    nifty: {
      above: custom.above ?? oi.above,
      below: custom.below ?? oi.below,
      source: {
        above: custom.above !== null ? "custom" : (oi.aboveIsNear ? "near-oi-wall" : "oi-wall"),
        below: custom.below !== null ? "custom" : (oi.belowIsNear ? "near-oi-wall" : "oi-wall"),
      },
      oiWalls: {
        above: oi.above,
        below: oi.below,
        aboveOi: oi.aboveOi,
        belowOi: oi.belowOi,
      },
    },
    sensex: {
      above: sx.above,
      below: sx.below,
      source: {
        above: sx.aboveIsNear ? "near-oi-wall" : "oi-wall",
        below: sx.belowIsNear ? "near-oi-wall" : "oi-wall",
      },
      oiWalls: {
        above: sx.above,
        below: sx.below,
        aboveOi: sx.aboveOi,
        belowOi: sx.belowOi,
      },
    },
  };
}

export function getWatcherStatus() {
  seedLastTickFromFeed();
  return {
    enabled: state.enabled,
    connected: state.connected,
    inSession: inSession(),
    status: state.status,
    lastError: state.lastError,
    liveTicks: { ...state.liveTicks, giftNifty: getGiftNifty() },
    customLevels: state.customLevels,
    effectiveLevels: effectiveLevels(),
    proximityPts: PROXIMITY_PTS,
    lastAlerts: state.lastAlerts,
    executor: getExecutorStatus(),
    serverTimeIst: istClock().hms,
  };
}

function broadcast() {
  if (!sseClients.size) return;
  const payload = `data: ${JSON.stringify(getWatcherStatus())}\n\n`;
  for (const res of sseClients) res.write(payload);
}

export function addSseClient(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(`data: ${JSON.stringify(getWatcherStatus())}\n\n`);
  sseClients.add(res);
  // Railway's proxy closes idle connections, so keep the stream warm between ticks.
  const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
}

function parseLevel(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? round2(n) : undefined;
}

function buildTickSnapshot(key, price, prevClose, tickTimeIst) {
  const { above, below } = effectiveLevels()[key] || {};
  const change = prevClose ? round2(price - prevClose) : null;
  return {
    lastPrice: round2(price),
    prevClose,
    change,
    changePct: prevClose ? round2((change / prevClose) * 100) : null,
    tickTimeIst,
    distanceToAbove: above ? round2(above - price) : null,
    distanceToBelow: below ? round2(price - below) : null,
  };
}

function refreshTickDistances() {
  for (const key of ["nifty", "sensex"]) {
    const cur = state.liveTicks[key];
    if (!cur || !(cur.lastPrice > 0)) continue;
    const snap = buildTickSnapshot(key, cur.lastPrice, cur.prevClose, cur.tickTimeIst);
    snap.fromFeed = cur.fromFeed;
    state.liveTicks[key] = snap;
  }
}

// Shows the last feed spot while no live tick exists. Re-reads the feed whenever
// the current value is itself a feed seed, so a refreshed feed replaces stale data.
function seedLastTickFromFeed() {
  const fno = readFeed().fnoAlert;
  for (const key of ["nifty", "sensex"]) {
    const cur = state.liveTicks[key];
    if (cur && !cur.fromFeed) continue;
    const spot = Number(fno?.[key]?.spot);
    if (!(spot > 0)) continue;
    const stamp = fno?.istTime || "Last feed";
    if (cur && cur.fromFeed && cur.tickTimeIst === stamp && cur.lastPrice === round2(spot)) continue;
    const snap = buildTickSnapshot(key, spot, state.prevClose[key], stamp);
    snap.fromFeed = true;
    state.liveTicks[key] = snap;
  }
}

// Kite sends last_trade_time as IST wall-clock ("2026-12-22 15:29:59").
function formatTradeTime(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const date = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? new Date(raw) : new Date(`${raw.replace(" ", "T")}+05:30`);
  if (Number.isNaN(date.getTime())) return null;
  return `${new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(date).replace(" at ", ", ")} IST`;
}

// Outside the session the ticker is off, so ask Kite REST for the real last trade
// instead of falling back to whatever spot the (possibly redeploy-reset) feed file holds.
let offHoursQuoteAt = 0;
let offHoursQuoteBusy = false;
async function refreshOffHoursQuote(force = false) {
  if (ticker || connecting || offHoursQuoteBusy) return;
  if (!force && Date.now() - offHoursQuoteAt < OFFHOURS_QUOTE_MS) return;
  offHoursQuoteBusy = true;
  offHoursQuoteAt = Date.now();
  try {
    const session = await getKiteSession();
    const quotes = await fetchQuotes(session, [NIFTY_KEY, SENSEX_KEY]);
    let updated = false;
    for (const [key, qKey] of [["nifty", NIFTY_KEY], ["sensex", SENSEX_KEY]]) {
      const q = quotes[qKey];
      const price = Number(q?.last_price);
      if (!(price > 0)) continue;
      const prevClose = Number(q?.ohlc?.close) || state.prevClose[key];
      state.prevClose[key] = prevClose || null;
      const stamp = formatTradeTime(q?.last_trade_time || q?.timestamp) || "Last Kite quote";
      state.liveTicks[key] = { ...buildTickSnapshot(key, price, state.prevClose[key], stamp), fromQuote: true };
      updated = true;
    }
    if (updated) broadcast();
  } catch (err) {
    console.warn(`Off-hours quote failed: ${err.message}`);
  } finally {
    offHoursQuoteBusy = false;
  }
}

export function setLevels({ above, below }) {
  const a = parseLevel(above);
  const b = parseLevel(below);
  if (a === undefined || b === undefined) throw new Error("Levels must be positive numbers");
  if (a !== null && b !== null && a <= b) throw new Error("Watch Above must be higher than Watch Below");
  state.customLevels.nifty = { above: a, below: b };
  refreshTickDistances();
  broadcast();
  return getWatcherStatus();
}

export function resetLevels() {
  state.customLevels.nifty = { above: null, below: null };
  feedLevelsCache.at = 0;
  refreshTickDistances();
  broadcast();
  return getWatcherStatus();
}

export function setEnabled(enabled) {
  state.enabled = Boolean(enabled);
  if (!state.enabled) stopTicker("disabled");
  else reconcile();
  broadcast();
  return getWatcherStatus();
}

/* ---------- Level proximity alerts ---------- */

function proximityEvent(price, prev, level, side) {
  if (!level) return null;
  const crossed = prev !== null && (
    side === "above" ? prev < level && price >= level : prev > level && price <= level
  );
  if (crossed) return "crossed";
  return Math.abs(price - level) <= PROXIMITY_PTS ? "near" : null;
}

async function sendLevelAlert(side, level, event) {
  const label = side === "above" ? "Watch Above (Resistance)" : "Watch Below (Support)";
  try {
    const session = await getKiteSession();
    const quote = (await fetchQuotes(session, [NIFTY_KEY]))[NIFTY_KEY] || {};
    const spot = Number(quote.last_price) || lastPrice;
    const prevClose = Number(quote.ohlc?.close) || state.prevClose.nifty;
    const change = prevClose ? spot - prevClose : null;
    const distance = round2(Math.abs(spot - level));
    const action = event === "crossed"
      ? `crossed ${side === "above" ? "above" : "below"}`
      : `is ${fmtNum(distance, 1)} pts from`;
    const watchUrl = new URL("watch.html", PAGE_URL.endsWith("/") ? PAGE_URL : `${PAGE_URL}/`).toString();
    const lines = [
      `<b>🎯 NIFTY 50 LEVEL ${event === "crossed" ? "CROSSED" : "WATCH"}</b>`,
      `Spot <b>${fmtNum(spot)}</b> ${action} ${esc(label)} <b>${fmtNum(level, 0)}</b>`,
      `Change ${signed(change)} (${signedPct(prevClose ? (change / prevClose) * 100 : null)}) · ${istClock().hms}`,
    ];
    if (quote.ohlc?.high && quote.ohlc?.low) {
      lines.push(`Day range ${fmtNum(quote.ohlc.low)} – ${fmtNum(quote.ohlc.high)}`);
    }
    lines.push(`🔗 <a href="${esc(watchUrl)}">Open Live Watch</a>`);
    await sendTelegramMessages([lines.join("\n")]);
    state.lastAlerts = [
      { side, level, event, spot: round2(spot), timeIst: istClock().hms, at: new Date().toISOString() },
      ...state.lastAlerts,
    ].slice(0, 10);
    broadcast();
  } catch (err) {
    state.lastError = `Level alert failed: ${err.message}`;
    console.warn(state.lastError);
  }
}

function checkLevels(price, prev) {
  const { above, below } = effectiveLevels().nifty;
  for (const [side, level] of [["above", above], ["below", below]]) {
    const event = proximityEvent(price, prev, level, side);
    if (!event) continue;
    const key = `${side}:${level}`;
    if (Date.now() - (cooldowns.get(key) || 0) < ALERT_COOLDOWN_MS) continue;
    // Claim the cooldown before the async alert so a burst of ticks can't double-send.
    cooldowns.set(key, Date.now());
    sendLevelAlert(side, level, event);
    if (event === "crossed") {
      onLevelCross({ side, level, spot: price }).catch((err) => {
        state.lastError = `Order executor failed: ${err.message}`;
        broadcast();
      });
    }
  }
}

/* ---------- Ticker lifecycle ---------- */

/* ---------- Extra tokens (open Kite positions) ---------- */

const extraTokens = new Set();
// Conditional option trigger tokens (conditional-orders.js): armed & exit-monitored option strikes.
const conditionalTokens = new Set();
// Auto paper-trade tracker tokens (paper-tracker.js): daily watched & open options-predictor strikes.
const paperTokens = new Set();
// Option ladder tokens (option-ladder.js): spots + 3 PE / 3 CE per index, streamed in full mode for OHLC,
// depth and buy/sell quantity. A token in more than one set stays in full mode.
const ladderTokens = new Set();
// Support Strikes page tokens (nifty-strikes.js): NIFTY spot plus the watched PE/CE strikes, also full mode.
const strikeTokens = new Set();
const BASE_TOKENS = new Set([NIFTY_TOKEN, SENSEX_TOKEN, BANKNIFTY_TOKEN]);
const wantsFullMode = (t) => ladderTokens.has(t) || strikeTokens.has(t);
const tickListeners = new Set();

export const LADDER_INDICES = {
  NIFTY: { key: "NIFTY", label: "NIFTY 50", spotSymbol: "NSE:NIFTY 50", spotToken: NIFTY_TOKEN, exchange: "NFO", name: "NIFTY", bracketStep: 100 },
  BANKNIFTY: { key: "BANKNIFTY", label: "BANK NIFTY", spotSymbol: "NSE:NIFTY BANK", spotToken: BANKNIFTY_TOKEN, exchange: "NFO", name: "BANKNIFTY", bracketStep: 500 },
  SENSEX: { key: "SENSEX", label: "SENSEX", spotSymbol: "BSE:SENSEX", spotToken: SENSEX_TOKEN, exchange: "BFO", name: "SENSEX", bracketStep: 500 },
};

// position-watcher keeps open NFO/BFO position tokens on the same socket for tick-level P&L.
export function setExtraTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0 && !BASE_TOKENS.has(t)));
  const added = [...next].filter((t) => !extraTokens.has(t));
  const removed = [...extraTokens].filter((t) => !next.has(t) && !wantsFullMode(t) && !conditionalTokens.has(t) && !paperTokens.has(t));
  extraTokens.clear();
  for (const t of next) extraTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      const ltpOnly = added.filter((t) => !wantsFullMode(t));
      if (ltpOnly.length) ticker.setMode(ticker.modeLTP, ltpOnly);
    }
    if (removed.length) ticker.unsubscribe(removed);
  } catch (err) {
    state.lastError = `Position token subscribe failed: ${err.message}`;
  }
}

// conditional-orders keeps armed & live-exit option tokens on the same socket for tick-level triggers.
export function setConditionalTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0 && !BASE_TOKENS.has(t)));
  const added = [...next].filter((t) => !conditionalTokens.has(t));
  const removed = [...conditionalTokens].filter((t) => !next.has(t) && !wantsFullMode(t) && !extraTokens.has(t) && !paperTokens.has(t));
  conditionalTokens.clear();
  for (const t of next) conditionalTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      const ltpOnly = added.filter((t) => !wantsFullMode(t));
      if (ltpOnly.length) ticker.setMode(ticker.modeLTP, ltpOnly);
    }
    if (removed.length) ticker.unsubscribe(removed);
  } catch (err) {
    state.lastError = `Conditional token subscribe failed: ${err.message}`;
  }
}

// paper-tracker keeps auto-watched & open paper option tokens on the same socket for tick-level tracking.
export function setPaperTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0 && !BASE_TOKENS.has(t)));
  const added = [...next].filter((t) => !paperTokens.has(t));
  const removed = [...paperTokens].filter((t) => !next.has(t) && !wantsFullMode(t) && !extraTokens.has(t) && !conditionalTokens.has(t));
  paperTokens.clear();
  for (const t of next) paperTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      const ltpOnly = added.filter((t) => !wantsFullMode(t));
      if (ltpOnly.length) ticker.setMode(ticker.modeLTP, ltpOnly);
    }
    if (removed.length) ticker.unsubscribe(removed);
  } catch (err) {
    state.lastError = `Paper token subscribe failed: ${err.message}`;
  }
}

export function setLadderTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0));
  const added = [...next].filter((t) => !ladderTokens.has(t));
  const removed = [...ladderTokens].filter((t) => !next.has(t));
  ladderTokens.clear();
  for (const t of next) ladderTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      ticker.setMode(ticker.modeFull, added);
    }
    const stillFull = (t) => strikeTokens.has(t);
    const stillLtp = (t) => extraTokens.has(t) || conditionalTokens.has(t) || paperTokens.has(t) || BASE_TOKENS.has(t);
    const drop = removed.filter((t) => !stillFull(t) && !stillLtp(t));
    if (drop.length) ticker.unsubscribe(drop);
    const backToLtp = removed.filter((t) => !stillFull(t) && stillLtp(t));
    if (backToLtp.length) ticker.setMode(ticker.modeLTP, backToLtp);
  } catch (err) {
    state.lastError = `Option ladder subscribe failed: ${err.message}`;
  }
}

export function setNiftyStrikeTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0));
  const added = [...next].filter((t) => !strikeTokens.has(t));
  const removed = [...strikeTokens].filter((t) => !next.has(t));
  strikeTokens.clear();
  for (const t of next) strikeTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      ticker.setMode(ticker.modeFull, added);
    }
    const stillFull = (t) => ladderTokens.has(t);
    const stillLtp = (t) => extraTokens.has(t) || conditionalTokens.has(t) || paperTokens.has(t) || BASE_TOKENS.has(t);
    const drop = removed.filter((t) => !stillFull(t) && !stillLtp(t));
    if (drop.length) ticker.unsubscribe(drop);
    const backToLtp = removed.filter((t) => !stillFull(t) && stillLtp(t));
    if (backToLtp.length) ticker.setMode(ticker.modeLTP, backToLtp);
  } catch (err) {
    state.lastError = `NIFTY strike subscribe failed: ${err.message}`;
  }
}

export function isTickerConnected() {
  return Boolean(ticker && state.connected);
}

export function addTickListener(fn) {
  tickListeners.add(fn);
  return () => tickListeners.delete(fn);
}

function onTicks(ticks) {
  for (const fn of tickListeners) {
    try { fn(ticks); } catch (err) { console.warn(`Tick listener failed: ${err.message}`); }
  }
  try { evaluateSignalTicks(ticks); } catch (err) { console.warn(`Signal tick check failed: ${err.message}`); }
  let updated = false;
  const nowIst = istClock().hms;

  const niftyTick = ticks.find((t) => t.instrument_token === NIFTY_TOKEN);
  const niftyPrice = Number(niftyTick?.last_price);
  if (niftyPrice > 0) {
    state.liveTicks.nifty = buildTickSnapshot("nifty", niftyPrice, state.prevClose.nifty, nowIst);
    const prev = lastPrice;
    lastPrice = niftyPrice;
    checkLevels(niftyPrice, prev);
    updated = true;
  }

  const sensexTick = ticks.find((t) => t.instrument_token === SENSEX_TOKEN);
  const sensexPrice = Number(sensexTick?.last_price);
  if (sensexPrice > 0) {
    state.liveTicks.sensex = buildTickSnapshot("sensex", sensexPrice, state.prevClose.sensex, nowIst);
    updated = true;
  }

  if (updated) broadcast();
}

async function startTicker() {
  if (ticker || connecting) return;
  connecting = true;
  disconnectedSinceMs = Date.now();
  state.status = "connecting";
  broadcast();
  try {
    const session = await getKiteSession();
    const quotes = await fetchQuotes(session, [NIFTY_KEY, SENSEX_KEY]);
    const niftyQ = quotes[NIFTY_KEY];
    const sensexQ = quotes[SENSEX_KEY];
    state.prevClose.nifty = Number(niftyQ?.ohlc?.close) || null;
    state.prevClose.sensex = Number(sensexQ?.ohlc?.close) || null;
    const nowIst = istClock().hms;
    if (Number(niftyQ?.last_price) > 0) {
      state.liveTicks.nifty = buildTickSnapshot("nifty", Number(niftyQ.last_price), state.prevClose.nifty, nowIst);
    }
    if (Number(sensexQ?.last_price) > 0) {
      state.liveTicks.sensex = buildTickSnapshot("sensex", Number(sensexQ.last_price), state.prevClose.sensex, nowIst);
    }
    broadcast();

    const tokens = [NIFTY_TOKEN, SENSEX_TOKEN, BANKNIFTY_TOKEN];
    ticker = new KiteTicker({ api_key: session.apiKey, access_token: session.accessToken });
    ticker.autoReconnect(true, 50, 5);
    ticker.on("connect", () => {
      state.connected = true;
      disconnectedSinceMs = 0;
      state.status = "live";
      state.lastError = null;
      const full = [...new Set([...ladderTokens, ...strikeTokens])];
      const ltp = [...new Set([...tokens, ...extraTokens, ...conditionalTokens, ...paperTokens])].filter((t) => !wantsFullMode(t));
      ticker.subscribe([...ltp, ...full]);
      ticker.setMode(ticker.modeLTP, ltp);
      if (full.length) ticker.setMode(ticker.modeFull, full);
      broadcast();
    });
    ticker.on("ticks", onTicks);
    ticker.on("reconnect", () => {
      state.connected = false;
      if (!disconnectedSinceMs) disconnectedSinceMs = Date.now();
      state.status = "reconnecting";
      broadcast();
    });
    ticker.on("disconnect", () => {
      state.connected = false;
      if (!disconnectedSinceMs) disconnectedSinceMs = Date.now();
      broadcast();
    });
    ticker.on("close", () => {
      state.connected = false;
      if (!disconnectedSinceMs) disconnectedSinceMs = Date.now();
      broadcast();
    });
    ticker.on("error", (err) => {
      state.lastError = `Ticker error: ${err?.message || err}`;
      broadcast();
    });
    ticker.on("noreconnect", () => {
      state.lastError = "Ticker gave up reconnecting; scheduler will retry";
      stopTicker("error");
    });
    ticker.connect();
  } catch (err) {
    state.lastError = `Ticker start failed: ${err.message}`;
    state.status = "error";
    ticker = null;
    broadcast();
  } finally {
    connecting = false;
  }
}

function stopTicker(status) {
  if (ticker) {
    try { ticker.disconnect(); } catch { /* already closed */ }
  }
  ticker = null;
  lastPrice = null;
  state.connected = false;
  state.status = status;
  broadcast();
}

function reconcile() {
  const shouldRun = state.enabled && inSession();
  if (shouldRun && ticker && !state.connected && !connecting && disconnectedSinceMs && Date.now() - disconnectedSinceMs > STUCK_CONNECT_MS) {
    console.warn("NIFTY/SENSEX ticker stuck disconnected; restarting with a fresh Kite session");
    stopTicker("reconnecting");
  }
  if (shouldRun && !ticker) startTicker();
  else if (!shouldRun && ticker) stopTicker(state.enabled ? "outside-session" : "disabled");
  else if (!shouldRun && state.status !== "outside-session" && state.status !== "disabled") {
    state.status = state.enabled ? "outside-session" : "disabled";
    broadcast();
  }
  if (!shouldRun) refreshOffHoursQuote();
}

export function startWsWatcher() {
  subscribeExecutor(broadcast);
  startExecutor();
  seedLastTickFromFeed();
  reconcile();
  setInterval(reconcile, SCHEDULER_INTERVAL_MS);
  setInterval(inTradeLoop, IN_TRADE_INTERVAL_MS);
  startGiftNifty(broadcast);
}
