import { KiteTicker } from "kiteconnect";
import { getKiteSession } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";
import { readFeed } from "./feed-store.js";
import { getExecutorStatus, onLevelCross, startExecutor, subscribeExecutor } from "./order-executor.js";
import { PAGE_URL, compactOi, esc, fmtNum, round2, sendTelegramMessages, signed, signedPct } from "./format.js";

const NIFTY_KEY = "NSE:NIFTY 50";
const NIFTY_TOKEN = 256265;
const SENSEX_KEY = "BSE:SENSEX";
const SENSEX_TOKEN = 265;
const NEAR_WALL_WINDOW_PTS = { nifty: 250, sensex: 700 };
const SESSION_START_MINS = 8 * 60 + 59;
const SESSION_END_MINS = 15 * 60 + 50;
const PROXIMITY_PTS = 10;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const SCHEDULER_INTERVAL_MS = 30 * 1000;
const FEED_LEVELS_TTL_MS = 60 * 1000;
const SSE_HEARTBEAT_MS = 25 * 1000;
const OFFHOURS_QUOTE_MS = 5 * 60 * 1000;
const GIFT_NIFTY_URL = "https://appfeeds.moneycontrol.com/jsonapi/market/indices&ind_id=in%3Bgsx";
const GIFT_POLL_MS = 15 * 1000;

const state = {
  enabled: process.env.WS_WATCHER_ENABLED !== "false",
  connected: false,
  status: "idle",
  lastError: null,
  prevClose: { nifty: null, sensex: null },
  liveTicks: { nifty: null, sensex: null, giftNifty: null },
  customLevels: { nifty: { above: null, below: null } },
  lastAlerts: [],
};

let ticker = null;
let connecting = false;
let lastPrice = null;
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
    liveTicks: state.liveTicks,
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
const tickListeners = new Set();

// position-watcher keeps open NFO/BFO position tokens on the same socket for tick-level P&L.
export function setExtraTokens(tokens) {
  const next = new Set((tokens || []).map(Number).filter((t) => t > 0 && t !== NIFTY_TOKEN && t !== SENSEX_TOKEN));
  const added = [...next].filter((t) => !extraTokens.has(t));
  const removed = [...extraTokens].filter((t) => !next.has(t));
  extraTokens.clear();
  for (const t of next) extraTokens.add(t);
  if (!ticker || !state.connected) return;
  try {
    if (added.length) {
      ticker.subscribe(added);
      ticker.setMode(ticker.modeLTP, added);
    }
    if (removed.length) ticker.unsubscribe(removed);
  } catch (err) {
    state.lastError = `Position token subscribe failed: ${err.message}`;
  }
}

export function addTickListener(fn) {
  tickListeners.add(fn);
  return () => tickListeners.delete(fn);
}

function onTicks(ticks) {
  for (const fn of tickListeners) {
    try { fn(ticks); } catch (err) { console.warn(`Tick listener failed: ${err.message}`); }
  }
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

    const tokens = [NIFTY_TOKEN, SENSEX_TOKEN];
    ticker = new KiteTicker({ api_key: session.apiKey, access_token: session.accessToken });
    ticker.autoReconnect(true, 50, 5);
    ticker.on("connect", () => {
      state.connected = true;
      state.status = "live";
      state.lastError = null;
      const all = [...tokens, ...extraTokens];
      ticker.subscribe(all);
      ticker.setMode(ticker.modeLTP, all);
      broadcast();
    });
    ticker.on("ticks", onTicks);
    ticker.on("reconnect", () => {
      state.connected = false;
      state.status = "reconnecting";
      broadcast();
    });
    ticker.on("disconnect", () => {
      state.connected = false;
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
  if (shouldRun && !ticker) startTicker();
  else if (!shouldRun && ticker) stopTicker(state.enabled ? "outside-session" : "disabled");
  else if (!shouldRun && state.status !== "outside-session" && state.status !== "disabled") {
    state.status = state.enabled ? "outside-session" : "disabled";
    broadcast();
  }
  if (!shouldRun) refreshOffHoursQuote();
}

function parseCommaNum(v) {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

let giftBusy = false;
async function refreshGiftNifty() {
  if (giftBusy) return;
  giftBusy = true;
  try {
    const res = await fetch(GIFT_NIFTY_URL, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return;
    const idx = (await res.json())?.indices;
    const price = parseCommaNum(idx?.lastprice);
    if (!(price > 0)) return;
    const prevClose = parseCommaNum(idx?.prevclose);
    const change = parseCommaNum(idx?.change) ?? (prevClose ? round2(price - prevClose) : null);
    const changePct = parseCommaNum(idx?.percentchange) ?? (prevClose ? round2((change / prevClose) * 100) : null);
    const tickTimeIst = idx?.lastupdated ? `${idx.lastupdated} IST` : istClock().hms;
    const next = {
      lastPrice: round2(price),
      prevClose,
      change: change !== null ? round2(change) : null,
      changePct: changePct !== null ? round2(changePct) : null,
      open: parseCommaNum(idx?.open),
      high: parseCommaNum(idx?.high),
      low: parseCommaNum(idx?.low),
      marketState: String(idx?.market_state || "").toUpperCase() || null,
      tickTimeIst,
    };
    const prev = state.liveTicks.giftNifty;
    state.liveTicks.giftNifty = next;
    if (!prev || prev.lastPrice !== next.lastPrice || prev.tickTimeIst !== next.tickTimeIst || prev.marketState !== next.marketState) {
      broadcast();
    }
  } catch (err) {
    console.warn(`GIFT NIFTY poll failed: ${err.message}`);
  } finally {
    giftBusy = false;
  }
}

export function startWsWatcher() {
  subscribeExecutor(broadcast);
  startExecutor();
  seedLastTickFromFeed();
  reconcile();
  setInterval(reconcile, SCHEDULER_INTERVAL_MS);
  refreshGiftNifty();
  setInterval(refreshGiftNifty, GIFT_POLL_MS);
}
