import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { contractsForExpiry, fetchQuotes, loadInstruments, nearestExpiry } from "./kite-data.js";
import { LADDER_INDICES, addTickListener, isTickerConnected, setLadderTokens } from "./ws-watcher.js";
import { addGiftNiftyListener, getGiftNifty } from "./gift-nifty.js";

// Live 3 PE + 3 CE option ladder per index (NIFTY, BANKNIFTY, SENSEX): PE strikes at/below spot and CE strikes
// above it on the nearest expiry, streamed in full mode on the shared KiteTicker, with a Kite REST quote
// fallback outside market hours.

const LADDER_DEPTH = 3;
const MARKET_OPEN_MINS = 9 * 60 + 15;
const MARKET_CLOSE_MINS = 15 * 60 + 30;
const QUOTE_TTL_CLOSED_MS = 5 * 60 * 1000;
const QUOTE_TTL_OPEN_MS = 30 * 1000;
const MIN_RESOLVE_GAP_MS = 5 * 1000;
const BROADCAST_THROTTLE_MS = 250;
const SSE_HEARTBEAT_MS = 25 * 1000;
const MAINTENANCE_MS = 60 * 1000;
const LIVE_TICK_WINDOW_MS = 2 * 60 * 1000;

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const fmtStrike = (n) => Number(n).toLocaleString("en-IN");

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const hour = Number(get("hour")) % 24;
  return {
    weekday: get("weekday"),
    minutes: hour * 60 + Number(get("minute")),
    hms: `${String(hour).padStart(2, "0")}:${get("minute")}:${get("second")} IST`,
  };
}

function inMarketHours(date = new Date()) {
  const { weekday, minutes } = istParts(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= MARKET_OPEN_MINS && minutes <= MARKET_CLOSE_MINS;
}

export function ladderStrikes(spot, step) {
  const basePe = Math.floor(spot / step) * step;
  const baseCe = basePe + step;
  return {
    basePe,
    pe: Array.from({ length: LADDER_DEPTH }, (_, i) => basePe - i * step),
    ce: Array.from({ length: LADDER_DEPTH }, (_, i) => baseCe + i * step),
  };
}

export function strikeStrength({
  price, open, high, low, oiChangePct = 0, bestBid = 0, bestAsk = 0, buyQty = 0, sellQty = 0, volume = 0,
}) {
  let score = 0;
  const rising = price > open;
  if (rising && oiChangePct < 0) score += Math.round(Math.min(25, Math.abs(oiChangePct) * 2.5));
  if (rising && oiChangePct > 15) score -= 10;
  const range = high - low;
  if (rising && range > 0) score += Math.round(Math.min(1, Math.max(0, (price - low) / range)) * 25);
  const openGainPct = open > 0 ? ((price - open) / open) * 100 : 0;
  if (openGainPct > 0) score += Math.round(Math.min(1, openGainPct / 20) * 20);
  const spreadPct = price > 0 && bestAsk > bestBid ? ((bestAsk - bestBid) / price) * 100 : 0;
  score += spreadPct <= 1.2 ? 15 : spreadPct <= 2.5 ? 8 : 0;
  if (buyQty > 0 && sellQty > 0) {
    score += buyQty >= sellQty * 1.15 && volume > 0 ? 15 : buyQty >= sellQty * 0.9 ? 8 : 0;
  }
  score = Math.max(0, Math.min(100, score));
  return {
    strengthScore: score,
    strengthLabel: score >= 75 ? "🔥 STRONG" : score >= 45 ? "⚡ BUILDING" : "❄️ WEAK",
    spreadPct: round2(spreadPct),
    openGainPct: round2(openGainPct),
  };
}

export function oiTagFor(oiChangePct, price, open) {
  if (oiChangePct <= -5 && price > open) return "🔥 Writers Trapped (-OI)";
  if (oiChangePct >= 10) return "🧱 Fresh Writing (+OI)";
  return "Neutral OI";
}

/* ---------- Session opening OI ---------- */

// Kite quotes carry no opening OI, so when the first tick of a session is missed (late start, closed market)
// the 09:15 one-minute candle's OI is used, fetched once per token per session.
const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const HIST_GAP_MS = 350;
const OPEN_OI_LIVE_CUTOFF_MINS = MARKET_OPEN_MINS + 1;
const openOiCache = new Map();
const openOiPending = new Set();
const bookByRow = new WeakMap();
let histChain = Promise.resolve();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionDateOf(src) {
  const ts = src.last_trade_time || src.exchange_timestamp;
  if (typeof ts === "string" && /^\d{4}-\d{2}-\d{2}/.test(ts)) return ts.slice(0, 10);
  const d = ts ? new Date(ts) : null;
  return d && Number.isFinite(d.getTime()) ? istDateString(d) : istDateString();
}

async function fetchOpeningOi(token, date) {
  const session = await getKiteSession();
  const url = `${KITE_HIST_BASE}/${token}/minute?from=${date}+09:15:00&to=${date}+09:20:00&oi=1`;
  const res = await fetch(url, { headers: getKiteAuthHeaders(session) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.status !== "success") throw new Error(body?.message || `HTTP ${res.status}`);
  const first = body?.data?.candles?.[0];
  return num(first?.[6]);
}

function requestOpeningOi(token, date, onSeed) {
  const key = `${token}:${date}`;
  if (openOiCache.has(key) || openOiPending.has(key)) return;
  openOiPending.add(key);
  histChain = histChain
    .then(() => fetchOpeningOi(token, date))
    .then((oi) => {
      openOiCache.set(key, oi);
      if (oi) onSeed(oi);
    })
    .catch((err) => {
      openOiCache.set(key, null);
      console.warn(`Opening OI fetch failed for ${token} on ${date}: ${err.message}`);
    })
    .then(() => sleep(HIST_GAP_MS))
    .finally(() => openOiPending.delete(key));
}

function recomputeStrength(row) {
  if (!row.price) return;
  row.oiChangePct = row.openOi > 0 && row.oi > 0 ? Number((((row.oi - row.openOi) / row.openOi) * 100).toFixed(1)) : 0;
  row.oiTag = row.oi ? oiTagFor(row.oiChangePct, row.price, row.open || 0) : null;
  const book = bookByRow.get(row) || {};
  Object.assign(row, strikeStrength({
    price: row.price,
    open: row.open || 0,
    high: row.high || 0,
    low: row.low || 0,
    oiChangePct: row.oiChangePct,
    ...book,
  }));
}

function trackOpenOi(row, src, onSeed) {
  const oi = num(src.oi);
  if (!oi) return;
  row.oi = oi;
  row.oiDayHigh = num(src.oi_day_high) ?? row.oiDayHigh ?? null;
  row.oiDayLow = num(src.oi_day_low) ?? row.oiDayLow ?? null;
  const date = sessionDateOf(src);
  if (row.openOiDate === date && row.openOi) return;
  const key = `${row.instrumentToken}:${date}`;
  if (openOiCache.get(key)) {
    row.openOi = openOiCache.get(key);
  } else if (isFreshTick(src) && date === istDateString() && istParts().minutes <= OPEN_OI_LIVE_CUTOFF_MINS) {
    row.openOi = oi;
    openOiCache.set(key, oi);
  } else {
    row.openOi = null;
    requestOpeningOi(row.instrumentToken, date, (seeded) => {
      if (row.openOiDate !== date) return;
      row.openOi = seeded;
      recomputeStrength(row);
      onSeed();
    });
  }
  row.openOiDate = date;
}

/* ---------- Rolling 3-minute stability ---------- */

const TICK_WINDOW_MS = 180 * 1000;
const MIN_WINDOW_TICKS = 4;
const tickWindows = new WeakMap();

export function classifyStability({ spreadPct = 0, swing3mPct = 0, efficiency = 1 }) {
  if (spreadPct > 1.8 || (swing3mPct >= 12 && efficiency < 0.25)) return { stabilityLabel: "⚠️ ERRATIC", stabilityTone: "danger" };
  if (swing3mPct >= 10 && efficiency >= 0.25) return { stabilityLabel: "⚡ VOLATILE", stabilityTone: "warn" };
  return { stabilityLabel: "🟢 STABLE", stabilityTone: "ok" };
}

export function windowStats(prices, lastPrice) {
  const min3m = Math.min(...prices);
  const max3m = Math.max(...prices);
  const swing3mPct = lastPrice > 0 ? Number((((max3m - min3m) / lastPrice) * 100).toFixed(1)) : 0;
  const netMove = Math.abs(prices[prices.length - 1] - prices[0]);
  let totalPath = 0;
  for (let i = 1; i < prices.length; i++) totalPath += Math.abs(prices[i] - prices[i - 1]);
  const efficiency = totalPath > 0 ? Number((netMove / totalPath).toFixed(2)) : 1;
  return { swing3mPct, efficiency };
}

// Live ticks only; the REST fallback has no tick sequence, so rows stay unclassified until 4 ticks arrive.
function updateStability(row, price, nowMs = Date.now()) {
  if (!price) return;
  let win = tickWindows.get(row);
  if (!win) {
    win = [];
    tickWindows.set(row, win);
  }
  while (win.length && nowMs - win[0].tsMs > TICK_WINDOW_MS) win.shift();
  win.push({ tsMs: nowMs, price });
  row.ticks3m = win.length;
  if (win.length < MIN_WINDOW_TICKS) return;
  const { swing3mPct, efficiency } = windowStats(win.map((w) => w.price), price);
  Object.assign(row, { swing3mPct, efficiency }, classifyStability({ spreadPct: row.spreadPct || 0, swing3mPct, efficiency }));
}

// Accepts a KiteTicker full-mode tick or a Kite REST quote; both carry ohlc, oi, depth and buy/sell quantity.
function applyPrice(row, src, onSeed = () => {}) {
  const price = num(src.last_price);
  const open = num(src.ohlc?.open);
  const high = num(src.ohlc?.high);
  const low = num(src.ohlc?.low);
  const close = num(src.ohlc?.close);
  if (price) row.price = round2(price);
  if (open) row.open = round2(open);
  if (high) row.high = round2(high);
  if (low) row.low = round2(low);
  if (close) row.close = round2(close);
  row.changePct = row.price && row.close ? round2(((row.price - row.close) / row.close) * 100) : null;
  bookByRow.set(row, {
    bestBid: Number(src.depth?.buy?.[0]?.price) || 0,
    bestAsk: Number(src.depth?.sell?.[0]?.price) || 0,
    buyQty: Number(src.buy_quantity) || 0,
    sellQty: Number(src.sell_quantity) || 0,
    volume: Number(src.volume_traded ?? src.volume) || 0,
  });
  if (row.instrumentToken) trackOpenOi(row, src, onSeed);
  recomputeStrength(row);
}

function newLadder(cfg) {
  return {
    cfg,
    state: {
      index: cfg.key,
      label: cfg.label,
      exchange: cfg.exchange,
      bracketStep: cfg.bracketStep,
      spot: null,
      prevClose: null,
      change: null,
      changePct: null,
      expiry: null,
      basePe: null,
      resolvedOn: null,
      updatedAtIst: null,
      source: "none",
      error: null,
      peStrikes: [],
      ceStrikes: [],
    },
    clients: new Set(),
    byToken: new Map(),
    resolving: null,
    lastResolveAt: 0,
    quoteAt: 0,
    quoteBusy: null,
    broadcastTimer: null,
    lastTickAt: 0,
  };
}

const ladders = Object.fromEntries(Object.values(LADDER_INDICES).map((cfg) => [cfg.key, newLadder(cfg)]));
const spotOwners = new Map(Object.values(ladders).map((l) => [l.cfg.spotToken, l]));
const instrumentsCache = new Map();

export function normalizeIndex(value) {
  const key = String(value || "SENSEX").toUpperCase().replace(/[\s_-]/g, "");
  if (key === "NIFTY50") return "NIFTY";
  if (key === "NIFTYBANK" || key === "BANK") return "BANKNIFTY";
  return ladders[key] ? key : null;
}

function syncTickerTokens() {
  const tokens = [];
  for (const l of Object.values(ladders)) tokens.push(l.cfg.spotToken, ...l.byToken.keys());
  setLadderTokens(tokens);
}

function setSpot(l, price, prevClose) {
  const s = l.state;
  s.spot = round2(price);
  if (prevClose) s.prevClose = prevClose;
  s.change = s.prevClose ? round2(price - s.prevClose) : null;
  s.changePct = s.prevClose ? round2(((price - s.prevClose) / s.prevClose) * 100) : null;
}

async function instrumentsFor(session, exchange) {
  const today = istDateString();
  const cached = instrumentsCache.get(exchange);
  if (cached?.date === today && cached.rows) return cached.rows;
  const rows = await loadInstruments(session, exchange);
  instrumentsCache.set(exchange, { date: today, rows });
  return rows;
}

async function resolveLadder(l, spot) {
  const { cfg, state } = l;
  const session = await getKiteSession();
  const instruments = await instrumentsFor(session, cfg.exchange);
  const today = istDateString();
  const expiry = nearestExpiry(instruments, cfg.name, today);
  if (!expiry) throw new Error(`No active ${cfg.name} expiry in ${cfg.exchange} instruments`);
  const contracts = contractsForExpiry(instruments, cfg.name, expiry);
  const { basePe, pe, ce } = ladderStrikes(spot, cfg.bracketStep);
  const prior = new Map([...state.peStrikes, ...state.ceStrikes].map((r) => [r.instrumentToken, r]));

  const build = (strike, type) => {
    const row = contracts.find((r) => Number(r.strike) === strike && r.instrument_type === type);
    const token = row ? Number(row.instrument_token) : null;
    const keep = token ? prior.get(token) : null;
    return keep || {
      strike,
      label: `${fmtStrike(strike)} ${type}`,
      type,
      tradingsymbol: row?.tradingsymbol || null,
      instrumentToken: token,
      price: null, open: null, high: null, low: null, close: null, changePct: null,
      strengthScore: null, strengthLabel: null, spreadPct: null, openGainPct: null,
      oi: null, openOi: null, openOiDate: null, oiChangePct: null, oiTag: null, oiDayHigh: null, oiDayLow: null,
      stabilityLabel: null, stabilityTone: null, swing3mPct: null, efficiency: null, ticks3m: 0,
    };
  };

  state.peStrikes = pe.map((s) => build(s, "PE"));
  state.ceStrikes = ce.map((s) => build(s, "CE"));
  state.expiry = expiry;
  state.basePe = basePe;
  state.resolvedOn = today;
  l.byToken.clear();
  for (const r of [...state.peStrikes, ...state.ceStrikes]) if (r.instrumentToken) l.byToken.set(r.instrumentToken, r);
  syncTickerTokens();
}

function resolveOnce(l, spot) {
  if (l.resolving) return l.resolving;
  l.lastResolveAt = Date.now();
  l.resolving = resolveLadder(l, spot)
    .then(() => { l.state.error = null; scheduleBroadcast(l); })
    .catch((err) => {
      l.state.error = `${l.cfg.key} ladder resolve failed: ${err.message}`;
      console.warn(l.state.error);
    })
    .finally(() => { l.resolving = null; });
  return l.resolving;
}

// Kite REST quote for spot + ladder: seeds the ladder at startup and keeps last-session OHLC when the ticker is off.
function refreshFromQuote(l) {
  if (l.quoteBusy) return l.quoteBusy;
  const { cfg, state } = l;
  l.quoteBusy = (async () => {
    const session = await getKiteSession();
    const spotQ = (await fetchQuotes(session, [cfg.spotSymbol]))[cfg.spotSymbol];
    const spot = num(spotQ?.last_price);
    if (!spot) throw new Error(`${cfg.spotSymbol} quote unavailable`);
    setSpot(l, spot, num(spotQ?.ohlc?.close));
    const needsResolve = !state.resolvedOn || state.resolvedOn !== istDateString()
      || ladderStrikes(spot, cfg.bracketStep).basePe !== state.basePe;
    if (needsResolve) await resolveOnce(l, spot);
    const rows = [...state.peStrikes, ...state.ceStrikes].filter((r) => r.tradingsymbol);
    if (rows.length) {
      const quotes = await fetchQuotes(session, rows.map((r) => `${cfg.exchange}:${r.tradingsymbol}`));
      for (const r of rows) {
        const q = quotes[`${cfg.exchange}:${r.tradingsymbol}`];
        if (q) applyPrice(r, q, () => scheduleBroadcast(l));
      }
    }
    state.source = "quote";
    state.updatedAtIst = istParts().hms;
    l.quoteAt = Date.now();
    state.error = null;
    scheduleBroadcast(l);
  })()
    .catch((err) => {
      state.error = `${cfg.key} quote failed: ${err.message}`;
      console.warn(state.error);
    })
    .finally(() => { l.quoteBusy = null; });
  return l.quoteBusy;
}

// The ticker stays connected on exchange holidays, so LIVE also needs a recent tick for this index.
function isLive(l) {
  return isTickerConnected() && inMarketHours() && Date.now() - l.lastTickAt < LIVE_TICK_WINDOW_MS;
}

// Kite replays the last traded tick on subscribe, even on holidays; only exchange-fresh ticks count as live.
function isFreshTick(t) {
  const ts = new Date(t.exchange_timestamp || t.last_trade_time || 0).getTime();
  return Number.isFinite(ts) && ts > 0 && Math.abs(Date.now() - ts) < LIVE_TICK_WINDOW_MS;
}

function onTicks(ticks) {
  const touched = new Set();
  for (const t of ticks) {
    const token = Number(t.instrument_token);
    const spotLadder = spotOwners.get(token);
    if (spotLadder) {
      const price = num(t.last_price);
      if (!price) continue;
      setSpot(spotLadder, price, num(t.ohlc?.close));
      touched.add(spotLadder);
      if (isFreshTick(t)) spotLadder.lastTickAt = Date.now();
      const { state, cfg } = spotLadder;
      if (state.basePe !== null && ladderStrikes(price, cfg.bracketStep).basePe !== state.basePe
        && Date.now() - spotLadder.lastResolveAt > MIN_RESOLVE_GAP_MS) {
        resolveOnce(spotLadder, price);
      }
      continue;
    }
    for (const l of Object.values(ladders)) {
      const row = l.byToken.get(token);
      if (!row) continue;
      applyPrice(row, t, () => scheduleBroadcast(l));
      updateStability(row, num(t.last_price));
      touched.add(l);
      if (isFreshTick(t)) l.lastTickAt = Date.now();
    }
  }
  const hms = touched.size ? istParts().hms : null;
  for (const l of touched) {
    l.state.source = "ticks";
    l.state.updatedAtIst = hms;
    scheduleBroadcast(l);
  }
}

function snapshot(l) {
  const live = isLive(l);
  return {
    ok: true,
    ...l.state,
    status: live ? "LIVE" : "CLOSED",
    statusLabel: live ? "🟢 LIVE TICKS" : "⏸ MARKET CLOSED — LAST CLOSE",
    marketOpen: inMarketHours(),
    tickerConnected: isTickerConnected(),
    serverTimeIst: istParts().hms,
    ...(l.cfg.key === "NIFTY" ? { giftNifty: getGiftNifty() } : {}),
  };
}

function scheduleBroadcast(l) {
  if (l.broadcastTimer || !l.clients.size) return;
  l.broadcastTimer = setTimeout(() => {
    l.broadcastTimer = null;
    const payload = `data: ${JSON.stringify(snapshot(l))}\n\n`;
    for (const res of l.clients) res.write(payload);
  }, BROADCAST_THROTTLE_MS);
}

function quoteIsStale(l) {
  const ttl = inMarketHours() ? QUOTE_TTL_OPEN_MS : QUOTE_TTL_CLOSED_MS;
  return Date.now() - l.quoteAt > ttl;
}

function ladderFor(index) {
  const key = normalizeIndex(index);
  if (!key) throw new Error(`Unknown index "${index}". Use NIFTY, BANKNIFTY or SENSEX.`);
  return ladders[key];
}

// Live ticks are served as-is; otherwise refresh from Kite REST when the cached quote is stale.
export async function getLadderSnapshot(index) {
  const l = ladderFor(index);
  const needsQuote = !l.state.spot || !l.state.resolvedOn || (!isLive(l) && quoteIsStale(l));
  if (needsQuote) await refreshFromQuote(l);
  return snapshot(l);
}

export function addLadderSseClient(index, req, res) {
  const l = ladderFor(index);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(`data: ${JSON.stringify(snapshot(l))}\n\n`);
  l.clients.add(res);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
  req.on("close", () => {
    clearInterval(heartbeat);
    l.clients.delete(res);
  });
  if (!isLive(l) && quoteIsStale(l)) refreshFromQuote(l);
}

async function maintain() {
  const today = istDateString();
  for (const l of Object.values(ladders)) {
    const stale = !l.state.resolvedOn || l.state.resolvedOn !== today || (!isLive(l) && l.clients.size && quoteIsStale(l));
    if (stale) await refreshFromQuote(l);
  }
}

export function startOptionLadders() {
  addTickListener(onTicks);
  addGiftNiftyListener(() => scheduleBroadcast(ladders.NIFTY));
  syncTickerTokens();
  maintain();
  setInterval(maintain, MAINTENANCE_MS);
}
