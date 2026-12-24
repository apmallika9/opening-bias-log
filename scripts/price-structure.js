import { getKiteAuthHeaders, istDateString } from "./kite-auth.js";
import { INDEX_CONFIG } from "./index-config.js";

const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const SPOT_TOKENS = { NIFTY: 256265, BANKNIFTY: 260105, SENSEX: 265 };
// Enough calendar days to cover weekends and holiday runs for 3 completed sessions.
const LOOKBACK_DAYS = 12;
const SESSION_CLOSE_MINS = 15 * 60 + 30;
const INSIDE_MOVE_PCT = 0.6;

const round2 = (n) => Math.round(n * 100) / 100;

function istMinutes(date = new Date()) {
  const [h, m] = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date).split(":").map(Number);
  return (h % 24) * 60 + m;
}

function shiftIsoDate(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function fetchDailyCandles(session, token, fromIso, toIso) {
  const q = new URLSearchParams({ from: `${fromIso} 00:00:00`, to: `${toIso} 23:59:59` });
  const res = await fetch(`${KITE_HIST_BASE}/${token}/day?${q}`, { headers: getKiteAuthHeaders(session) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Kite historical HTTP ${res.status} (token ${token}): ${body?.message || res.statusText}`);
  return (Array.isArray(body?.data?.candles) ? body.data.candles : []).map((c) => ({
    date: String(c[0]).slice(0, 10),
    open: Number(c[1]),
    high: Number(c[2]),
    low: Number(c[3]),
    close: Number(c[4]),
  }));
}

const STRUCTURE_NOTES = {
  BEARISH_INSIDE_CONTINUATION: "⚠️ Bearish Inside-Day Structure (Failed to reclaim prior high) — Avoid early CE below PDH; watch breakdown below PDL",
  BULLISH_INSIDE_CONTINUATION: "🟢 Bullish Inside-Day Structure (Held above prior low) — Avoid early PE above PDL; watch breakout above PDH",
  DOWNTREND_LH_LL: "🔴 Lower-High / Lower-Low Downtrend — Favor PE below VWAP/PDL; require PDH reclaim for CE",
  UPTREND_HH_HL: "🟢 Higher-High / Higher-Low Uptrend — Favor CE above VWAP/PDH; require PDL break for PE",
};

// Inside-day patterns are checked first: they are the narrower case of the trend rules below.
export function classifyStructure({ pdh, pdl, prev2High, prev2Low, prev2ChangePct }) {
  let tag = "NONE";
  if (prev2ChangePct !== null && prev2ChangePct <= -INSIDE_MOVE_PCT && pdh < prev2High && pdl >= prev2Low) {
    tag = "BEARISH_INSIDE_CONTINUATION";
  } else if (prev2ChangePct !== null && prev2ChangePct >= INSIDE_MOVE_PCT && pdl > prev2Low && pdh <= prev2High) {
    tag = "BULLISH_INSIDE_CONTINUATION";
  } else if (pdh < prev2High && pdl < prev2Low) {
    tag = "DOWNTREND_LH_LL";
  } else if (pdh > prev2High && pdl > prev2Low) {
    tag = "UPTREND_HH_HL";
  }
  return { structureTag: tag, guardrailNote: STRUCTURE_NOTES[tag] || null };
}

// A daily candle counts only once its session has closed, so today's bar is excluded before 15:30 IST.
export function structureFromCandles(candles, now = new Date()) {
  const today = istDateString(now);
  const afterClose = istMinutes(now) >= SESSION_CLOSE_MINS;
  const done = candles
    .filter((c) => c.date < today || (c.date === today && afterClose))
    .filter((c) => c.high > 0 && c.low > 0 && c.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (done.length < 2) return null;
  const pd = done[done.length - 1];
  const p2 = done[done.length - 2];
  const p3 = done.length >= 3 ? done[done.length - 3] : null;
  const prev2ChangePct = p3?.close > 0 ? round2(((p2.close - p3.close) / p3.close) * 100) : null;
  const levels = {
    pdDate: pd.date,
    pdh: round2(pd.high),
    pdl: round2(pd.low),
    pdc: round2(pd.close),
    prev2High: round2(p2.high),
    prev2Low: round2(p2.low),
    prev2ChangePct,
  };
  return { ...levels, ...classifyStructure(levels) };
}

export async function buildPriceStructure(session, now = new Date()) {
  const toIso = istDateString(now);
  const fromIso = shiftIsoDate(toIso, -LOOKBACK_DAYS);
  const indices = {};
  const errors = {};
  for (const [name, token] of Object.entries(SPOT_TOKENS)) {
    try {
      indices[name] = structureFromCandles(await fetchDailyCandles(session, token, fromIso, toIso), now);
    } catch (err) {
      indices[name] = null;
      errors[name] = err.message;
    }
  }
  return {
    generatedAt: now.toISOString(),
    computedOn: toIso,
    computedAfterClose: istMinutes(now) >= SESSION_CLOSE_MINS,
    indices,
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

const FAILED_RETRY_MS = 30 * 60 * 1000;

// Daily candles change at most twice a day (morning, and after the close), so reuse a fresh copy.
// A fully failed fetch (e.g. no historical-data permission) is retried every 30 minutes, not every run.
export function isPriceStructureFresh(ps, now = new Date()) {
  if (!ps?.indices || ps.computedOn !== istDateString(now)) return false;
  if (!ps.computedAfterClose && istMinutes(now) >= SESSION_CLOSE_MINS) return false;
  if (Object.values(ps.indices).some(Boolean)) return true;
  return now.getTime() - Date.parse(ps.generatedAt || 0) < FAILED_RETRY_MS;
}

export function priceStructureLines(ps, { esc = (s) => s, fmt = (n) => String(n) } = {}) {
  if (!ps?.indices) return [];
  const lines = [];
  for (const name of Object.keys(SPOT_TOKENS)) {
    const s = ps.indices[name];
    if (!s) continue;
    const title = INDEX_CONFIG[name]?.title || name;
    lines.push(`<b>${esc(title)}</b> PDH ${fmt(s.pdh)} · PDL ${fmt(s.pdl)} · PDC ${fmt(s.pdc)}`);
    if (s.guardrailNote) lines.push(`↳ ${esc(s.guardrailNote)}`);
  }
  return lines;
}
