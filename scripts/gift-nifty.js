import { KiteTicker } from "kiteconnect";
import { getKiteSession } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";

// Kite instrument for GIFT NIFTY (NSEIX, tradingsymbol "GIFT NIFTY"). It trades on NSE IX
// well beyond the NSE session, so this has its own ticker that is always on, separate from the
// NIFTY/SENSEX ticker in ws-watcher, which only runs during market hours.
const GIFT_TOKEN = 291849;
const GIFT_KEY = "NSEIX:GIFT NIFTY";
const LIVE_WINDOW_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;
const SNAPSHOT_MS = 60 * 1000;

let latest = null;
let onUpdate = () => {};
let ticker = null;
let restartTimer = null;
let snapshotTimer = null;
let started = false;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return v === null || v === undefined ? null : Math.round(v * 100) / 100;
}

function istStamp(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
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

// Kite sends last_trade_time as a Date (REST quote), a Date, a number, or an IST wall-clock string.
function toDate(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v);
  const raw = String(v || "").trim();
  if (!raw) return null;
  const hasZone = /[zZ]|[+-]\d\d:?\d\d$/.test(raw);
  const d = new Date(hasZone ? raw : `${raw.replace(" ", "T")}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fromQuote(q, source, receivedAtMs = Date.now()) {
  const price = num(q?.last_price);
  if (!(price > 0)) return null;
  const prevClose = num(q?.ohlc?.close);
  const change = prevClose ? round2(price - prevClose) : null;
  const changePct = prevClose ? round2((change / prevClose) * 100) : null;
  const when = toDate(q?.last_trade_time) || toDate(q?.timestamp);
  return {
    lastPrice: round2(price),
    prevClose: round2(prevClose),
    change,
    changePct,
    open: round2(num(q?.ohlc?.open)),
    high: round2(num(q?.ohlc?.high)),
    low: round2(num(q?.ohlc?.low)),
    // A live tick with no parseable trade time was received just now; a REST quote without one is stale.
    lastTradeAtMs: when ? when.getTime() : (source === "tick" ? receivedAtMs : 0),
    tickTimeIst: istStamp(when) || (source === "tick" ? istStamp(new Date(receivedAtMs)) : "Last Kite quote"),
    source,
  };
}

const listeners = new Set();

export function addGiftNiftyListener(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyAll() {
  try { onUpdate(); } catch { /* broadcast errors must not stop the feed */ }
  for (const fn of listeners) {
    try { fn(); } catch { /* listener errors must not stop the feed */ }
  }
}

function publish(next) {
  const prev = latest;
  latest = next;
  if (!prev || prev.lastPrice !== next.lastPrice || prev.tickTimeIst !== next.tickTimeIst) {
    notifyAll();
  }
}

// Shape consumed by watch.html: `live` is true when Kite sent a trade in the last 5 minutes.
export function getGiftNifty() {
  if (!latest) return null;
  return {
    ...latest,
    live: Date.now() - latest.lastTradeAtMs <= LIVE_WINDOW_MS,
    connected: Boolean(ticker),
  };
}

async function snapshot() {
  try {
    const session = await getKiteSession();
    const q = (await fetchQuotes(session, [GIFT_KEY]))[GIFT_KEY];
    const next = fromQuote(q, "quote");
    // A REST quote only replaces the current value when it is at least as recent (ticks win ties).
    if (next && (!latest || next.lastTradeAtMs > latest.lastTradeAtMs)) publish(next);
  } catch (err) {
    console.warn(`GIFT NIFTY snapshot failed: ${err.message}`);
  }
}

function scheduleRestart(reason) {
  if (restartTimer) return;
  console.warn(`GIFT NIFTY ticker restarting in ${RETRY_MS / 1000}s: ${reason}`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    connect();
  }, RETRY_MS);
}

async function connect() {
  if (ticker) return;
  try {
    const session = await getKiteSession();
    const t = new KiteTicker({ api_key: session.apiKey, access_token: session.accessToken });
    ticker = t;
    t.autoReconnect(true, 50, 5);
    t.on("connect", () => {
      t.subscribe([GIFT_TOKEN]);
      t.setMode(t.modeFull, [GIFT_TOKEN]);
      notifyAll();
    });
    t.on("ticks", (ticks) => {
      const tick = ticks.find((x) => x.instrument_token === GIFT_TOKEN);
      if (!tick) return;
      const next = fromQuote({
        last_price: tick.last_price,
        ohlc: tick.ohlc,
        last_trade_time: tick.last_trade_time || tick.timestamp,
      }, "tick");
      if (next) publish(next);
    });
    t.on("error", (err) => console.warn(`GIFT NIFTY ticker error: ${err?.message || err}`));
    t.on("noreconnect", () => {
      try { t.disconnect(); } catch { /* already closed */ }
      ticker = null;
      scheduleRestart("gave up reconnecting");
    });
    t.on("close", () => {
      ticker = null;
      scheduleRestart("closed");
    });
    t.connect();
  } catch (err) {
    ticker = null;
    console.warn(`GIFT NIFTY ticker start failed: ${err.message}`);
    scheduleRestart(err.message);
  }
}

export function startGiftNifty(notify) {
  if (started) return;
  started = true;
  onUpdate = notify || (() => {});
  snapshot();
  connect();
  snapshotTimer = setInterval(snapshot, SNAPSHOT_MS);
}
