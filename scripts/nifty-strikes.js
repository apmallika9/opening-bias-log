import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { contractsForExpiry, fetchQuotes, loadInstruments, nearestExpiry } from "./kite-data.js";
import { addTickListener, isTickerConnected, setNiftyStrikeTokens } from "./ws-watcher.js";
import { esc, fmtNum, sendTelegramMessages } from "./format.js";

const MARKET_OPEN_MINS = 9 * 60 + 15;
const MARKET_CLOSE_MINS = 15 * 60 + 30;
const QUOTE_TTL_CLOSED_MS = 5 * 60 * 1000;
const QUOTE_TTL_OPEN_MS = 30 * 1000;
const MIN_RESOLVE_GAP_MS = 5 * 1000;
const BROADCAST_THROTTLE_MS = 250;
const SSE_HEARTBEAT_MS = 25 * 1000;
const MAINTENANCE_MS = 60 * 1000;
const LIVE_TICK_WINDOW_MS = 2 * 60 * 1000;
const SUPPORT_HOLD_MS = 30 * 1000;
const SUPPORT_CHECK_MS = 5 * 1000;
const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const HIST_GAP_MS = 350;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let histChain = Promise.resolve();
let lastHistAt = 0;
const DEPTH = 4;
const CE_DEPTH = 8;
const NEAR_DEPTH = 3;

const INDEXES = {
  NIFTY: {
    key: "NIFTY",
    label: "NIFTY",
    spotSymbol: "NSE:NIFTY 50",
    spotToken: 256265,
    exchange: "NFO",
    name: "NIFTY",
    step: 50,
    supportLow: 10,
    supportHigh: 11,
  },
  SENSEX: {
    key: "SENSEX",
    label: "SENSEX",
    spotSymbol: "BSE:SENSEX",
    spotToken: 265,
    exchange: "BFO",
    name: "SENSEX",
    step: 500,
    supportLow: 20,
    supportHigh: 40,
    ladderDepth: 3,
  },
};

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

function newBook(cfg) {
  return {
    cfg,
    state: {
      spot: null, prevClose: null, change: null, changePct: null, atm: null, expiry: null,
      puts: [], calls: [], source: "none", resolvedOn: null, updatedAtIst: null, error: null,
    },
    clients: new Set(),
    byToken: new Map(),
    resolving: null,
    lastResolveAt: 0,
    quoteAt: 0,
    quoteBusy: null,
    lastTickAt: 0,
    broadcastTimer: null,
    supportDate: null,
    supportByKey: new Map(),
    supportAlerts: [],
    supportTiming: new Map(),
    timingBusy: null,
  };
}

const books = {
  NIFTY: newBook(INDEXES.NIFTY),
  SENSEX: newBook(INDEXES.SENSEX),
};
const instrumentsCache = new Map();

export function normalizeSupportIndex(value) {
  const key = String(value || "NIFTY").toUpperCase().replace(/[\s_-]/g, "");
  if (key === "SENSEX") return "SENSEX";
  if (key === "NIFTY" || key === "NIFTY50") return "NIFTY";
  return null;
}

export function niftyStrikeLadder(spot, step = 50) {
  const atm = Math.round(Number(spot) / step) * step;
  const otmPe = Array.from({ length: DEPTH }, (_, i) => atm - (i + 1) * step);
  const otmCe = Array.from({ length: CE_DEPTH }, (_, i) => atm + (i + 1) * step);
  const near = Array.from({ length: NEAR_DEPTH + 1 }, (_, i) => atm + i * step);
  const uniq = (strikes) => [...new Set(strikes)];
  return {
    atm,
    pe: uniq([...near, ...otmPe]).sort((a, b) => b - a),
    ce: uniq([...near, ...otmCe]).sort((a, b) => a - b),
  };
}

export function supportStrikeLadder(spot, cfg = INDEXES.NIFTY) {
  if (cfg.key !== "SENSEX") return niftyStrikeLadder(spot, cfg.step);
  const step = cfg.step;
  const depth = cfg.ladderDepth || 3;
  const basePe = Math.floor(Number(spot) / step) * step;
  return {
    atm: Math.round(Number(spot) / step) * step,
    pe: Array.from({ length: depth }, (_, i) => basePe - i * step),
    ce: Array.from({ length: depth }, (_, i) => basePe + (i + 1) * step),
  };
}

function ladderNeedsResolve(book, spot) {
  const next = supportStrikeLadder(spot, book.cfg);
  const pe = book.state.puts.map((row) => row.strike).join(",");
  const ce = book.state.calls.map((row) => row.strike).join(",");
  return pe !== next.pe.join(",") || ce !== next.ce.join(",");
}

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

function sensexWatchDay(date = new Date()) {
  const { weekday } = istParts(date);
  return weekday === "Wed" || weekday === "Thu";
}

function bookFor(index) {
  const key = normalizeSupportIndex(index);
  if (!key) throw new Error("index must be NIFTY or SENSEX");
  return books[key];
}

async function instrumentsFor(session, exchange) {
  const today = istDateString();
  const cached = instrumentsCache.get(exchange);
  if (cached?.date === today && cached.rows) return cached.rows;
  const rows = await loadInstruments(session, exchange);
  instrumentsCache.set(exchange, { date: today, rows });
  return rows;
}

function emptyRow(strike, type, contract) {
  return {
    strike,
    type,
    label: `${strike.toLocaleString("en-IN")} ${type}`,
    tradingsymbol: contract?.tradingsymbol || null,
    instrumentToken: contract ? Number(contract.instrument_token) : null,
    price: null, open: null, high: null, low: null, close: null, changePct: null,
    volume: 0, oi: 0, bid: null, ask: null, spread: null,
    support: null, supportAtIst: null, supportMinutes: null,
  };
}

function isExpiryDay(book) {
  return Boolean(book.state.expiry && book.state.expiry === istDateString());
}

function supportEnabled(book) {
  if (book.cfg.key === "SENSEX") return sensexWatchDay();
  return isExpiryDay(book);
}

function resetSupportDay(book) {
  const today = istDateString();
  if (book.supportDate === today) return;
  book.supportDate = today;
  book.supportByKey.clear();
  book.supportAlerts.length = 0;
}

function supportKey(row) {
  return `${row.strike}-${row.type}`;
}

function fireSupportAlert(book, row) {
  const { supportLow, supportHigh } = book.cfg;
  const alert = {
    index: book.cfg.key,
    strike: row.strike,
    type: row.type,
    label: `${book.cfg.label} ${row.label}`,
    tradingsymbol: row.tradingsymbol,
    price: row.price,
    low: row.low,
    zoneLow: supportLow,
    zoneHigh: supportHigh,
    expiryDay: isExpiryDay(book),
    atIst: istParts().hms,
  };
  book.supportAlerts.unshift(alert);
  if (book.supportAlerts.length > 12) book.supportAlerts.length = 12;
  const title = `${book.cfg.label} SUPPORT`;
  const text = [
    `<b>${title}</b>`,
    `${esc(alert.label)} held ₹${fmtNum(supportLow, 0)}–₹${fmtNum(supportHigh, 0)}`,
    `LTP ₹${fmtNum(row.price)} · Low ₹${fmtNum(row.low)}`,
    esc(alert.atIst),
  ].join("\n");
  sendTelegramMessages([text]).catch((err) => console.warn(`Strike support Telegram failed: ${err.message}`));
  console.log(`${title}: ${alert.label} at ${row.price}`);
}

function candleMinutes(ts) {
  const hhmm = String(ts || "").slice(11, 16);
  const [hour, minute] = hhmm.split(":").map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { hhmm, minutes: hour * 60 + minute };
}

function supportEndMinutes() {
  return inMarketHours() ? istParts().minutes : MARKET_CLOSE_MINS;
}

function applySupportTiming(row, timing) {
  if (!timing || row.support === "broken" || !row.support || row.support === "in-zone") {
    row.supportAtIst = null;
    row.supportMinutes = null;
    return;
  }
  row.supportAtIst = timing.supportAtIst;
  row.supportMinutes = Math.max(0, supportEndMinutes() - timing.supportAtMins);
}

function supportTimingFromCandles(book, candles) {
  const { supportLow, supportHigh } = book.cfg;
  let seenAbove = false;
  let supportAt = null;
  for (const candle of candles) {
    const stamp = candleMinutes(candle?.[0]);
    const high = Number(candle?.[2]);
    const low = Number(candle?.[3]);
    const close = Number(candle?.[4]);
    if (!stamp || !Number.isFinite(low) || !Number.isFinite(high)) continue;
    if (high > supportHigh || close > supportHigh) seenAbove = true;
    if (!seenAbove) continue;
    if (low < supportLow) return null;
    if (!supportAt && low <= supportHigh && low >= supportLow) supportAt = stamp;
  }
  if (!supportAt) return null;
  return {
    supportAtIst: `${supportAt.hhmm} IST`,
    supportAtMins: supportAt.minutes,
  };
}

async function fetchMinuteCandles(token) {
  const run = histChain.then(async () => {
    const wait = lastHistAt + HIST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastHistAt = Date.now();
    const session = await getKiteSession();
    const date = istDateString();
    const url = `${KITE_HIST_BASE}/${token}/minute?from=${date}+09:15:00&to=${date}+15:30:00`;
    const res = await fetch(url, { headers: getKiteAuthHeaders(session) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.status !== "success") throw new Error(body?.message || `HTTP ${res.status}`);
    return Array.isArray(body?.data?.candles) ? body.data.candles : [];
  });
  histChain = run.catch(() => {});
  return run;
}

function heldSupportRows(book) {
  return [...book.state.puts, ...book.state.calls].filter((row) => (
    row.instrumentToken && (row.support === "held" || row.support === "support" || row.support === "testing")
  ));
}

async function ensureSupportTiming(book) {
  if (book.timingBusy) return book.timingBusy;
  book.timingBusy = (async () => {
    const today = istDateString();
    for (const row of [...book.state.puts, ...book.state.calls]) {
      const cached = row.instrumentToken ? book.supportTiming.get(row.instrumentToken) : null;
      if (cached?.date === today) applySupportTiming(row, cached.timing);
      else applySupportTiming(row, null);
    }
    for (const row of heldSupportRows(book)) {
      const cached = book.supportTiming.get(row.instrumentToken);
      if (cached?.date === today) {
        applySupportTiming(row, cached.timing);
        continue;
      }
      try {
        const timing = supportTimingFromCandles(book, await fetchMinuteCandles(row.instrumentToken));
        book.supportTiming.set(row.instrumentToken, { date: today, timing });
        applySupportTiming(row, timing);
      } catch (err) {
        console.warn(`${book.cfg.key} support timing failed for ${row.tradingsymbol}: ${err.message}`);
      }
    }
    scheduleBroadcast(book);
  })().finally(() => { book.timingBusy = null; });
  return book.timingBusy;
}

function supportFromDayRange(book, row) {
  const { supportLow, supportHigh } = book.cfg;
  const low = num(row.low);
  const high = num(row.high);
  const open = num(row.open);
  if (!low || !high) return null;
  if (low < supportLow) return high >= supportLow ? "broken" : null;
  const tradedAbove = high > supportHigh || open > supportHigh || row.price > supportHigh;
  if (tradedAbove && low <= supportHigh) return "held";
  if (row.price >= supportLow && row.price <= supportHigh) return "in-zone";
  return null;
}

function noteSupport(book, row) {
  resetSupportDay(book);
  if (!supportEnabled(book) || !row?.price) {
    if (row) {
      row.support = null;
      applySupportTiming(row, null);
    }
    return;
  }
  if (!inMarketHours()) {
    row.support = supportFromDayRange(book, row);
    const cached = row.instrumentToken ? book.supportTiming.get(row.instrumentToken) : null;
    applySupportTiming(row, cached?.date === istDateString() ? cached.timing : null);
    return;
  }
  const { supportLow, supportHigh } = book.cfg;
  const key = supportKey(row);
  const track = book.supportByKey.get(key) || { seenAbove: false, holdSince: null, alerted: false };
  if ((row.high && row.high > supportHigh) || row.price > supportHigh) track.seenAbove = true;
  if (row.price < supportLow) {
    track.holdSince = null;
    track.alerted = false;
    row.support = "broken";
    applySupportTiming(row, null);
    book.supportByKey.set(key, track);
    return;
  }
  const inZone = row.price >= supportLow && row.price <= supportHigh;
  if (!inZone || !track.seenAbove) {
    track.holdSince = null;
    row.support = inZone ? "in-zone" : (track.alerted ? "held" : null);
    book.supportByKey.set(key, track);
    return;
  }
  if (!track.holdSince) track.holdSince = Date.now();
  const held = Date.now() - track.holdSince >= SUPPORT_HOLD_MS;
  row.support = held ? "support" : "testing";
  if (held && !track.alerted) {
    track.alerted = true;
    fireSupportAlert(book, row);
  }
  book.supportByKey.set(key, track);
}

function refreshSupportHolds() {
  if (!inMarketHours()) return;
  for (const book of Object.values(books)) {
    if (!supportEnabled(book)) continue;
    for (const row of [...book.state.puts, ...book.state.calls]) noteSupport(book, row);
    ensureSupportTiming(book);
    scheduleBroadcast(book);
  }
}

function applyQuote(book, row, src) {
  const price = num(src?.last_price);
  const close = num(src?.ohlc?.close);
  const bid = num(src?.depth?.buy?.[0]?.price);
  const ask = num(src?.depth?.sell?.[0]?.price);
  if (price) row.price = round2(price);
  if (num(src?.ohlc?.open)) row.open = round2(src.ohlc.open);
  if (num(src?.ohlc?.high)) row.high = round2(src.ohlc.high);
  if (num(src?.ohlc?.low)) row.low = round2(src.ohlc.low);
  if (close) row.close = round2(close);
  row.changePct = row.price && row.close ? round2(((row.price - row.close) / row.close) * 100) : null;
  row.volume = Number(src?.volume_traded ?? src?.volume) || row.volume || 0;
  row.oi = Number(src?.oi) || row.oi || 0;
  row.bid = bid;
  row.ask = ask;
  row.spread = bid && ask && ask >= bid ? round2(ask - bid) : null;
  noteSupport(book, row);
}

function setSpot(book, price, prevClose) {
  const s = book.state;
  s.spot = round2(price);
  if (prevClose) s.prevClose = prevClose;
  s.change = s.prevClose ? round2(price - s.prevClose) : null;
  s.changePct = s.prevClose ? round2(((price - s.prevClose) / s.prevClose) * 100) : null;
}

function syncTokens() {
  const tokens = [];
  for (const book of Object.values(books)) {
    if (book.cfg.key === "SENSEX" && !sensexWatchDay() && !book.byToken.size) continue;
    tokens.push(book.cfg.spotToken, ...book.byToken.keys());
  }
  setNiftyStrikeTokens(tokens);
}

function isLive(book) {
  return isTickerConnected() && inMarketHours() && Date.now() - book.lastTickAt < LIVE_TICK_WINDOW_MS;
}

function isFreshTick(t) {
  const ts = new Date(t.exchange_timestamp || t.last_trade_time || 0).getTime();
  return Number.isFinite(ts) && ts > 0 && Math.abs(Date.now() - ts) < LIVE_TICK_WINDOW_MS;
}

function snapshot(book) {
  const live = isLive(book);
  return {
    ok: true,
    index: book.cfg.key,
    label: book.cfg.label,
    spot: book.state.spot,
    prevClose: book.state.prevClose,
    change: book.state.change,
    changePct: book.state.changePct,
    atm: book.state.atm,
    step: book.cfg.step,
    expiry: book.state.expiry,
    expiryDay: isExpiryDay(book),
    supportActive: supportEnabled(book),
    sensexWatchDay: sensexWatchDay(),
    supportZone: { low: book.cfg.supportLow, high: book.cfg.supportHigh, holdSeconds: SUPPORT_HOLD_MS / 1000 },
    supportAlerts: book.supportAlerts.slice(),
    puts: book.state.puts,
    calls: book.state.calls,
    source: book.state.source,
    status: live ? "LIVE" : "CLOSED",
    statusLabel: live ? "LIVE TICKS" : "MARKET CLOSED — LAST CLOSE",
    marketOpen: inMarketHours(),
    tickerConnected: isTickerConnected(),
    updatedAtIst: book.state.updatedAtIst,
    error: book.state.error,
  };
}

function scheduleBroadcast(book) {
  if (book.broadcastTimer || !book.clients.size) return;
  book.broadcastTimer = setTimeout(() => {
    book.broadcastTimer = null;
    const payload = `data: ${JSON.stringify(snapshot(book))}\n\n`;
    for (const res of book.clients) res.write(payload);
  }, BROADCAST_THROTTLE_MS);
}

async function resolveStrikes(book, spot) {
  const { cfg, state } = book;
  const session = await getKiteSession();
  const instruments = await instrumentsFor(session, cfg.exchange);
  const today = istDateString();
  const expiry = nearestExpiry(instruments, cfg.name, today);
  if (!expiry) throw new Error(`No active ${cfg.name} expiry`);
  const contracts = contractsForExpiry(instruments, cfg.name, expiry);
  const { atm, pe, ce } = supportStrikeLadder(spot, cfg);
  const prior = new Map([...state.puts, ...state.calls].map((r) => [r.instrumentToken, r]));
  const find = (strike, type) => contracts.find((r) => Number(r.strike) === strike && r.instrument_type === type) || null;
  const build = (strike, type) => {
    const contract = find(strike, type);
    const token = contract ? Number(contract.instrument_token) : null;
    return (token && prior.get(token)) || emptyRow(strike, type, contract);
  };
  state.puts = pe.map((strike) => build(strike, "PE"));
  state.calls = ce.map((strike) => build(strike, "CE"));
  state.atm = atm;
  state.expiry = expiry;
  state.resolvedOn = today;
  book.byToken.clear();
  for (const row of [...state.puts, ...state.calls]) if (row.instrumentToken) book.byToken.set(row.instrumentToken, row);
  syncTokens();
}

function resolveOnce(book, spot) {
  if (book.resolving) return book.resolving;
  book.lastResolveAt = Date.now();
  book.resolving = resolveStrikes(book, spot)
    .then(() => { book.state.error = null; scheduleBroadcast(book); })
    .catch((err) => {
      book.state.error = `${book.cfg.key} strike resolve failed: ${err.message}`;
      console.warn(book.state.error);
      throw err;
    })
    .finally(() => { book.resolving = null; });
  return book.resolving;
}

function refreshFromQuote(book) {
  if (book.quoteBusy) return book.quoteBusy;
  const { cfg, state } = book;
  book.quoteBusy = (async () => {
    const session = await getKiteSession();
    const spotQuote = (await fetchQuotes(session, [cfg.spotSymbol]))[cfg.spotSymbol];
    const spot = num(spotQuote?.last_price);
    if (!spot) throw new Error(`${cfg.label} spot quote unavailable`);
    setSpot(book, spot, num(spotQuote?.ohlc?.close));
    const needsResolve = !state.resolvedOn || state.resolvedOn !== istDateString()
      || ladderNeedsResolve(book, spot);
    if (needsResolve) await resolveOnce(book, spot);
    const rows = [...state.puts, ...state.calls].filter((r) => r.tradingsymbol);
    if (rows.length) {
      const quotes = await fetchQuotes(session, rows.map((r) => `${cfg.exchange}:${r.tradingsymbol}`));
      for (const row of rows) {
        const quote = quotes[`${cfg.exchange}:${row.tradingsymbol}`];
        if (quote) applyQuote(book, row, quote);
      }
    }
    state.source = "quote";
    state.updatedAtIst = istParts().hms;
    book.quoteAt = Date.now();
    state.error = null;
    await ensureSupportTiming(book);
    scheduleBroadcast(book);
  })()
    .catch((err) => {
      state.error = `${cfg.key} strike quote failed: ${err.message}`;
      console.warn(state.error);
    })
    .finally(() => { book.quoteBusy = null; });
  return book.quoteBusy;
}

function onTicks(ticks) {
  const touched = new Set();
  for (const t of ticks) {
    const token = Number(t.instrument_token);
    for (const book of Object.values(books)) {
      if (token === book.cfg.spotToken) {
        const price = num(t.last_price);
        if (!price) continue;
        setSpot(book, price, num(t.ohlc?.close));
        touched.add(book);
        if (isFreshTick(t)) book.lastTickAt = Date.now();
        if (book.state.atm !== null && ladderNeedsResolve(book, price)
          && Date.now() - book.lastResolveAt > MIN_RESOLVE_GAP_MS) {
          resolveOnce(book, price)
            .then(() => {
              if ([...book.state.puts, ...book.state.calls].some((row) => row.tradingsymbol && !row.price)) refreshFromQuote(book);
            })
            .catch(() => {});
        }
        continue;
      }
      const row = book.byToken.get(token);
      if (!row) continue;
      applyQuote(book, row, t);
      touched.add(book);
      if (isFreshTick(t)) book.lastTickAt = Date.now();
    }
  }
  const hms = touched.size ? istParts().hms : null;
  for (const book of touched) {
    book.state.source = "ticks";
    book.state.updatedAtIst = hms;
    scheduleBroadcast(book);
  }
}

function quoteIsStale(book) {
  const ttl = inMarketHours() ? QUOTE_TTL_OPEN_MS : QUOTE_TTL_CLOSED_MS;
  return Date.now() - book.quoteAt > ttl;
}

export async function getNiftyStrikeSnapshot(index = "NIFTY") {
  const book = bookFor(index);
  const needsQuote = !book.state.spot || !book.state.resolvedOn || (!isLive(book) && quoteIsStale(book));
  if (needsQuote) await refreshFromQuote(book);
  if (!book.state.spot) throw new Error(book.state.error || `${book.cfg.key} strike snapshot unavailable`);
  await ensureSupportTiming(book);
  return snapshot(book);
}

export function addNiftyStrikeSseClient(req, res, index = "NIFTY") {
  const book = bookFor(index);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(`data: ${JSON.stringify(snapshot(book))}\n\n`);
  book.clients.add(res);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);
  req.on("close", () => {
    clearInterval(heartbeat);
    book.clients.delete(res);
  });
  if (!book.state.spot || (!isLive(book) && quoteIsStale(book))) refreshFromQuote(book);
  else ensureSupportTiming(book);
}

async function maintain() {
  const today = istDateString();
  for (const book of Object.values(books)) {
    if (book.cfg.key === "SENSEX" && !sensexWatchDay()) continue;
    const stale = !book.state.resolvedOn || book.state.resolvedOn !== today || (!isLive(book) && book.clients.size && quoteIsStale(book));
    if (stale || (book.cfg.key === "NIFTY" && !book.state.spot)) await refreshFromQuote(book);
  }
}

export function startNiftyStrikes() {
  addTickListener(onTicks);
  maintain();
  setInterval(maintain, MAINTENANCE_MS);
  setInterval(refreshSupportHolds, SUPPORT_CHECK_MS);
}
