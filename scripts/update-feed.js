import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";

dotenv.config();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FEED_PATH = path.join(ROOT, "market-feed.json");
const EVENTS_SEED_PATH = path.join(ROOT, "events-seed.json");
const PAGE_URL = process.env.PUBLIC_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/` : "https://railway.app");
const STRIKE_WINDOW = 1000;
const QUOTE_BATCH = 400;
const NEAR_WALL_RATIO = 0.5;

const RSS_FEEDS = [
  {
    tag: "India / GIFT",
    url: "https://news.google.com/rss/search?q=Nifty+Sensex+GIFT+Nifty+market+today&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Macro / Rates",
    url: "https://news.google.com/rss/search?q=RBI+Rupee+inflation+FII+DII+India+markets&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Global / Crude",
    url: "https://news.google.com/rss/search?q=US+markets+crude+oil+Fed+overnight&hl=en-IN&gl=IN&ceid=IN:en",
  },
];

const INDEX_QUOTES = {
  nifty: "NSE:NIFTY 50",
  banknifty: "NSE:NIFTY BANK",
  vix: "NSE:INDIA VIX",
};

function decodeEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function parseRssItems(xml, tag, cutoffMs) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
    const pubDateMatch = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block);
    if (!titleMatch) continue;

    const rawTitle = decodeEntities(titleMatch[1]);
    const cleanedTitle = rawTitle.replace(/\s+-\s+[^-]+$/, "").trim();
    const pubMs = pubDateMatch ? Date.parse(decodeEntities(pubDateMatch[1])) : Date.now();

    if (!Number.isNaN(pubMs) && pubMs < cutoffMs) continue;
    if (cleanedTitle) {
      items.push({ tag, text: cleanedTitle, pubMs: Number.isNaN(pubMs) ? Date.now() : pubMs });
    }
  }
  return items;
}

async function fetchNews() {
  const now = Date.now();
  const cutoffMs = now - 18 * 60 * 60 * 1000;
  const collected = [];

  for (const feed of RSS_FEEDS) {
    try {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MarketPreOpenBot/1.0)" },
      });
      if (!res.ok) continue;
      const xml = await res.text();
      collected.push(...parseRssItems(xml, feed.tag, cutoffMs));
    } catch {
      // Keep running even if one feed temporarily fails
    }
  }

  const seen = new Set();
  return collected
    .sort((a, b) => b.pubMs - a.pubMs)
    .filter((item) => {
      const key = item.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8)
    .map(({ tag, text }) => ({ tag, text }));
}

function loadEvents() {
  const todayStr = new Date().toISOString().slice(0, 10);
  if (!fs.existsSync(EVENTS_SEED_PATH)) return [];
  const seeded = JSON.parse(fs.readFileSync(EVENTS_SEED_PATH, "utf8"));
  if (!Array.isArray(seeded)) return [];
  return seeded
    .filter((ev) => !ev.date || ev.date >= todayStr)
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}

function readExistingFeed() {
  try {
    if (!fs.existsSync(FEED_PATH)) return {};
    return JSON.parse(fs.readFileSync(FEED_PATH, "utf8"));
  } catch {
    return {};
  }
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const hour24 = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false,
  }).format(date));
  const minute = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    minute: "2-digit",
  }).format(date));
  return {
    weekday: get("weekday"),
    hour24,
    minute,
    label: `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ${get("dayPeriod")} IST`,
  };
}

const WINDOW_START_MINS = 9 * 60;
const INTRADAY_START_MINS = 9 * 60 + 15;
const POST_MARKET_START_MINS = 15 * 60 + 36;
const WINDOW_END_MINS = 15 * 60 + 52;

function istMinutes(now = new Date()) {
  const { hour24, minute } = istParts(now);
  return hour24 * 60 + minute;
}

export function isWithinAlertWindow(now = new Date()) {
  const mins = istMinutes(now);
  return mins >= WINDOW_START_MINS && mins <= WINDOW_END_MINS;
}

export function istTimeLabel(now = new Date()) {
  return istParts(now).label;
}

function resolvePhase(now = new Date()) {
  const forced = String(process.env.ALERT_PHASE || "").toUpperCase();
  if (["PRE_MARKET", "INTRADAY_15M", "POST_MARKET"].includes(forced)) {
    return forced;
  }
  const mins = istMinutes(now);
  if (mins < INTRADAY_START_MINS) return "PRE_MARKET";
  if (mins >= POST_MARKET_START_MINS) return "POST_MARKET";
  return "INTRADAY_15M";
}

function phaseLabel(phase) {
  if (phase === "PRE_MARKET") return "Pre-Market Check";
  if (phase === "POST_MARKET") return "Post-Market EOD Wrap";
  return "15-Min F&O Pulse";
}

function parseCsvLine(line) {
  const cols = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current.trim());
  return cols;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cols = parseCsvLine(line);
    const row = {};
    headers.forEach((header, idx) => {
      row[header] = (cols[idx] || "").trim();
    });
    return row;
  });
}

async function loadNfoInstruments(session) {
  const cachePath = path.join(os.tmpdir(), `kite-nfo-instruments-${istDateString()}.csv`);
  if (fs.existsSync(cachePath)) {
    return parseCsv(fs.readFileSync(cachePath, "utf8"));
  }
  const res = await fetch("https://api.kite.trade/instruments/NFO", {
    headers: getKiteAuthHeaders(session),
  });
  if (!res.ok) {
    throw new Error(`NFO instruments download failed (${res.status})`);
  }
  const csv = await res.text();
  fs.writeFileSync(cachePath, csv);
  return parseCsv(csv);
}

function nearestExpiry(instruments, name, today) {
  const expiries = [...new Set(
    instruments
      .filter((row) => row.name === name && (row.instrument_type === "CE" || row.instrument_type === "PE") && row.expiry)
      .map((row) => row.expiry),
  )].filter((expiry) => expiry >= today).sort();
  return expiries[0] || null;
}

function contractsForExpiry(instruments, name, expiry) {
  return instruments.filter((row) => (
    row.name === name
    && row.expiry === expiry
    && (row.instrument_type === "CE" || row.instrument_type === "PE")
  ));
}

async function fetchQuotes(session, instruments) {
  const quotes = {};
  for (let i = 0; i < instruments.length; i += QUOTE_BATCH) {
    const batch = instruments.slice(i, i + QUOTE_BATCH);
    const params = new URLSearchParams();
    for (const key of batch) params.append("i", key);
    const res = await fetch(`https://api.kite.trade/quote?${params.toString()}`, {
      headers: getKiteAuthHeaders(session),
    });
    const body = await res.json();
    if (!res.ok || body?.status !== "success") {
      throw new Error(body?.message || `Quote fetch failed (${res.status})`);
    }
    Object.assign(quotes, body.data || {});
  }
  return quotes;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function nearestStrike(strikes, spot) {
  return strikes.reduce((best, strike) => (
    Math.abs(strike - spot) < Math.abs(best - spot) ? strike : best
  ), strikes[0]);
}

function computeMaxPain(strikes, chain) {
  let bestStrike = strikes[0];
  let bestPain = Number.POSITIVE_INFINITY;
  for (const settle of strikes) {
    let pain = 0;
    for (const strike of strikes) {
      const row = chain.get(strike);
      pain += Math.max(0, settle - strike) * (row?.ceOi || 0);
      pain += Math.max(0, strike - settle) * (row?.peOi || 0);
    }
    if (pain < bestPain) {
      bestPain = pain;
      bestStrike = settle;
    }
  }
  return bestStrike;
}

function compactOi(n, { signed = false } = {}) {
  const v = Number(n);
  if (n === null || n === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : (signed && v > 0 ? "+" : "");
  let body;
  if (abs >= 1e7) body = `${(abs / 1e7).toFixed(2)} Cr`;
  else if (abs >= 1e5) body = `${(abs / 1e5).toFixed(1)}L`;
  else if (abs >= 1e3) body = `${(abs / 1e3).toFixed(1)}K`;
  else body = String(Math.round(abs));
  return `${sign}${body}`;
}

function oiChangeFor(priorMap, strike, side, oi) {
  if (!priorMap) return null;
  return oi - (priorMap[String(strike)]?.[side === "CE" ? "ce" : "pe"] || 0);
}

function wallFrom(strikes, chain, side, priorMap) {
  let best = null;
  for (const strike of strikes) {
    const row = chain.get(strike);
    const oi = side === "CE" ? row.ceOi : row.peOi;
    if (!best || oi > best.oi) {
      best = { strike, oi, oiChange: oiChangeFor(priorMap, strike, side, oi) };
    }
  }
  return best;
}

// "Heavy" = at least NEAR_WALL_RATIO of the outer wall's OI, so thin strikes next to spot are skipped.
function nearWallFrom(strikes, chain, spot, side, priorMap, outerWall) {
  const threshold = (outerWall?.oi || 0) * NEAR_WALL_RATIO;
  const candidates = side === "CE"
    ? strikes.filter((s) => s >= spot)
    : strikes.filter((s) => s <= spot).reverse();
  for (const strike of candidates) {
    const row = chain.get(strike);
    const oi = side === "CE" ? row.ceOi : row.peOi;
    if (oi > 0 && oi >= threshold) {
      return { strike, oi, oiChange: oiChangeFor(priorMap, strike, side, oi) };
    }
  }
  return outerWall;
}

function computeBias({ spot, maxPain, pcr, pcrDelta, unwinding, nearCallWall, nearPutWall }) {
  const callUnwinding = unwinding?.signal === "UNWINDING" && unwinding.type === "CE";
  const putUnwinding = unwinding?.signal === "UNWINDING" && unwinding.type === "PE";
  const bullish = (pcr >= 1.05 || pcrDelta >= 0.05) && (spot > maxPain || callUnwinding);
  const bearish = (pcr <= 0.75 || pcrDelta <= -0.05) && (spot < maxPain || putUnwinding);
  const trigger = `Lean CE above ${fmtStrike(nearCallWall?.strike)} | PE below ${fmtStrike(nearPutWall?.strike)}`;

  if (bullish && !bearish) {
    return { side: "CE", label: "CE (Buy Dips / Breakout)", trigger };
  }
  if (bearish && !bullish) {
    return { side: "PE", label: "PE (Sell Rallies / Breakdown)", trigger };
  }
  return { side: "NEUTRAL", label: "NEUTRAL / RANGE", trigger };
}

function detectUnwinding(strikes, chain, spot, priorMap) {
  if (!priorMap) {
    return {
      strike: null,
      type: null,
      oi: null,
      oiChange: null,
      signal: "BASELINE",
      note: "First snapshot today — OI change tracking starts next run",
    };
  }
  const atm = nearestStrike(strikes, spot);
  const atmIdx = strikes.indexOf(atm);
  const nearby = strikes.slice(Math.max(0, atmIdx - 3), atmIdx + 4);
  const candidates = [];
  for (const strike of nearby) {
    const row = chain.get(strike);
    const prior = priorMap?.[String(strike)] || { ce: 0, pe: 0 };
    candidates.push({
      strike,
      type: "CE",
      oi: row.ceOi,
      oiChange: row.ceOi - (prior.ce || 0),
    });
    candidates.push({
      strike,
      type: "PE",
      oi: row.peOi,
      oiChange: row.peOi - (prior.pe || 0),
    });
  }
  const unwinding = candidates
    .filter((c) => c.oiChange < 0)
    .sort((a, b) => a.oiChange - b.oiChange)[0];
  if (unwinding) {
    return {
      ...unwinding,
      signal: "UNWINDING",
      note: `${fmtStrike(unwinding.strike)} ${unwinding.type} ${compactOi(unwinding.oiChange, { signed: true })} — unwinding / short covering`,
    };
  }
  const writing = candidates.sort((a, b) => b.oiChange - a.oiChange)[0];
  if (!writing) return null;
  return {
    ...writing,
    signal: writing.oiChange > 0 ? "WRITING" : "FLAT",
    note: writing.oiChange > 0
      ? `${fmtStrike(writing.strike)} ${writing.type} ${compactOi(writing.oiChange, { signed: true })} — fresh writing`
      : "No material ATM OI change",
  };
}

function buildIndexAlert(name, instruments, quotes, spot, priorIndex, today) {
  const expiry = nearestExpiry(instruments, name, today);
  if (!expiry) throw new Error(`No active ${name} expiry found`);
  const contracts = contractsForExpiry(instruments, name, expiry)
    .filter((row) => Math.abs(Number(row.strike) - spot) <= STRIKE_WINDOW);

  const chain = new Map();
  for (const row of contracts) {
    const strike = Number(row.strike);
    if (!chain.has(strike)) chain.set(strike, { ceOi: 0, peOi: 0, ceKey: null, peKey: null });
    const entry = chain.get(strike);
    const key = `NFO:${row.tradingsymbol}`;
    const oi = Number(quotes[key]?.oi || 0);
    if (row.instrument_type === "CE") {
      entry.ceOi = oi;
      entry.ceKey = key;
    } else {
      entry.peOi = oi;
      entry.peKey = key;
    }
  }

  const strikes = [...chain.keys()].sort((a, b) => a - b);
  if (!strikes.length) throw new Error(`No ${name} strikes within ±${STRIKE_WINDOW} of spot`);

  let callOi = 0;
  let putOi = 0;
  const oiMap = {};
  for (const strike of strikes) {
    const row = chain.get(strike);
    callOi += row.ceOi;
    putOi += row.peOi;
    oiMap[String(strike)] = { ce: row.ceOi, pe: row.peOi };
  }

  const pcr = callOi > 0 ? round2(putOi / callOi) : 0;
  const priorPcr = Number(priorIndex?.pcr);
  const sameDay = priorIndex?.snapshotDate === today;
  const priorMap = sameDay ? priorIndex?.oiMap : null;
  const pcrDelta = sameDay && Number.isFinite(priorPcr) ? round2(pcr - priorPcr) : 0;

  const maxPain = computeMaxPain(strikes, chain);
  const callWall = wallFrom(strikes, chain, "CE", priorMap);
  const putWall = wallFrom(strikes, chain, "PE", priorMap);
  const nearCallWall = nearWallFrom(strikes, chain, spot, "CE", priorMap, callWall);
  const nearPutWall = nearWallFrom(strikes, chain, spot, "PE", priorMap, putWall);
  const unwinding = detectUnwinding(strikes, chain, spot, priorMap);

  return {
    expiry,
    spot: round2(spot),
    pcr,
    pcrDelta,
    maxPain,
    maxPainDistance: round2(spot - maxPain),
    callWall,
    putWall,
    nearCallWall,
    nearPutWall,
    unwinding,
    bias: computeBias({ spot, maxPain, pcr, pcrDelta, unwinding, nearCallWall, nearPutWall }),
    snapshotDate: today,
    oiMap,
  };
}

function publicIndexAlert(alert) {
  if (!alert) return null;
  const { snapshotDate, oiMap, ...rest } = alert;
  return rest;
}

async function buildFnoAlert(existingFeed) {
  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const today = istDateString();
  const niftyExpiry = nearestExpiry(instruments, "NIFTY", today);
  const bankExpiry = nearestExpiry(instruments, "BANKNIFTY", today);
  if (!niftyExpiry || !bankExpiry) {
    throw new Error("Could not resolve nearest NIFTY/BANKNIFTY expiry");
  }

  const indexKeys = Object.values(INDEX_QUOTES);
  const indexQuotes = await fetchQuotes(session, indexKeys);
  const niftySpot = Number(indexQuotes[INDEX_QUOTES.nifty]?.last_price);
  const bankSpot = Number(indexQuotes[INDEX_QUOTES.banknifty]?.last_price);
  const indiaVix = Number(indexQuotes[INDEX_QUOTES.vix]?.last_price);
  if (!niftySpot || !bankSpot) {
    throw new Error("Live NIFTY / BANKNIFTY spot quotes unavailable");
  }

  const optionKeys = [];
  for (const [name, expiry, spot] of [
    ["NIFTY", niftyExpiry, niftySpot],
    ["BANKNIFTY", bankExpiry, bankSpot],
  ]) {
    for (const row of contractsForExpiry(instruments, name, expiry)) {
      if (Math.abs(Number(row.strike) - spot) <= STRIKE_WINDOW) {
        optionKeys.push(`NFO:${row.tradingsymbol}`);
      }
    }
  }

  const optionQuotes = await fetchQuotes(session, optionKeys);
  const prior = existingFeed?.fnoAlert || {};
  const nifty = buildIndexAlert("NIFTY", instruments, optionQuotes, niftySpot, prior.niftyInternal || prior.nifty, today);
  const banknifty = buildIndexAlert("BANKNIFTY", instruments, optionQuotes, bankSpot, prior.bankniftyInternal || prior.banknifty, today);
  const phase = resolvePhase();

  return {
    phase,
    phaseLabel: phaseLabel(phase),
    istTime: istParts().label,
    indiaVix: round2(indiaVix),
    nifty: publicIndexAlert(nifty),
    banknifty: publicIndexAlert(banknifty),
    niftyInternal: nifty,
    bankniftyInternal: banknifty,
  };
}

function fmtNum(n, digits = 2) {
  if (!Number.isFinite(Number(n))) return "—";
  return Number(n).toLocaleString("en-IN", { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function fmtStrike(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
  return Number(n).toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

function signed(n) {
  const value = Number(n) || 0;
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${fmtNum(value)}`;
}

function signedPts(n) {
  const value = Math.round(Number(n) || 0);
  return `${value > 0 ? "+" : ""}${value.toLocaleString("en-IN")}`;
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtExpiry(expiry) {
  const date = new Date(`${expiry}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return expiry || "—";
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
}

function wallShort(wall) {
  if (!wall) return "—";
  const change = wall.oiChange === null || wall.oiChange === undefined
    ? ""
    : `, ${compactOi(wall.oiChange, { signed: true })}`;
  return `${fmtStrike(wall.strike)} (${compactOi(wall.oi)}${change})`;
}

const BIAS_EMOJI = { CE: "🟢", PE: "🔴", NEUTRAL: "🟡" };

const PHASE_HEADERS = {
  PRE_MARKET: "🌅 PRE-MARKET CHECK",
  INTRADAY_15M: "📊 15-MIN F&O PULSE",
  POST_MARKET: "🏁 POST-MARKET EOD WRAP",
};

const PHASE_GUARDRAILS = {
  PRE_MARKET: "5-min rule: no entry until the first 5-min candle closes; respect your trap zones.",
  INTRADAY_15M: "Don't chase into unbroken walls; act only on a 5-min close beyond the near zone.",
  POST_MARKET: "Log today's observation, thesis & lessons before tomorrow's open.",
};

function indexTelegramBlock(title, d) {
  if (!d) return `<b>${title}</b>\nData unavailable`;
  const bias = d.bias || { side: "NEUTRAL", label: "NEUTRAL / RANGE" };
  const lines = [
    `<b>${title}</b> ${fmtNum(d.spot)} · Exp ${esc(fmtExpiry(d.expiry))}`,
    `${BIAS_EMOJI[bias.side] || "🟡"} Bias: <b>${esc(bias.label)}</b>`,
  ];
  if (bias.side === "NEUTRAL" && bias.trigger) lines.push(`↳ ${esc(bias.trigger)}`);
  lines.push(
    `Max Pain ${fmtStrike(d.maxPain)} (${signedPts(d.maxPainDistance)} pts)`,
    `PCR ${fmtNum(d.pcr)} (15m Δ ${signed(d.pcrDelta)})`,
    `Near: R ${fmtStrike(d.nearCallWall?.strike)} · S ${fmtStrike(d.nearPutWall?.strike)}`,
    `Walls: R ${wallShort(d.callWall)} · S ${wallShort(d.putWall)}`,
    `OI: ${esc(d.unwinding?.note || "—")}`,
  );
  return lines.join("\n");
}

function giftCues(news) {
  return (news || [])
    .filter((item) => item.tag === "India / GIFT")
    .slice(0, 2)
    .map((item) => {
      const text = item.text.length > 90 ? `${item.text.slice(0, 87)}…` : item.text;
      return `• ${esc(text)}`;
    })
    .join("\n");
}

function buildTelegramHtml(feed) {
  const alert = feed.fnoAlert || {};
  const phase = PHASE_HEADERS[alert.phase] ? alert.phase : "INTRADAY_15M";
  const lines = [
    `<b>${esc(PHASE_HEADERS[phase])}</b>`,
    `${esc(alert.istTime || "")} · VIX <b>${fmtNum(alert.indiaVix)}</b>`,
    "",
    indexTelegramBlock("NIFTY", alert.nifty),
    "",
    indexTelegramBlock("BANK NIFTY", alert.banknifty),
    "",
  ];

  if (phase === "PRE_MARKET") {
    const cues = giftCues(feed.news);
    if (cues) lines.push("🌐 <b>Cues</b>", cues, "");
  }

  lines.push(
    `🛡 <b>Guardrail:</b> ${esc(PHASE_GUARDRAILS[phase])}`,
    `🔗 <a href="${esc(PAGE_URL)}">Open Bias Log</a>`,
  );
  return lines.join("\n");
}

async function sendTelegram(feed) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID || "6030555886";
  if (!token) {
    console.warn("TELEGRAM_BOT_TOKEN not set; skipping Telegram alert");
    return { skipped: true };
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: buildTelegramHtml(feed),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.ok) {
    throw new Error(body?.description || `Telegram send failed (${res.status})`);
  }
  return body;
}

async function githubRequest(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "opening-bias-log",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { message: text }; }
  return { res, json };
}

async function commitFeedToGithub(feedJson) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "apmallika9/opening-bias-log";
  if (!token) {
    return { skipped: true, reason: "GITHUB_TOKEN not set" };
  }

  const contentsUrl = `https://api.github.com/repos/${repo}/contents/market-feed.json`;
  const current = await githubRequest(`${contentsUrl}?ref=main`, token);
  const sha = current.json?.sha;
  const payload = {
    message: "chore: update live market feed and F&O alert",
    content: Buffer.from(feedJson, "utf8").toString("base64"),
    branch: "main",
  };
  if (sha) payload.sha = sha;

  const put = await githubRequest(contentsUrl, token, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!put.res.ok) {
    throw new Error(put.json?.message || `GitHub contents update failed (${put.res.status})`);
  }
  return put.json;
}

function stripInternal(alert) {
  if (!alert) return alert;
  const { niftyInternal, bankniftyInternal, ...rest } = alert;
  return {
    ...rest,
    nifty: niftyInternal || rest.nifty,
    banknifty: bankniftyInternal || rest.banknifty,
  };
}

export async function runUpdateFeed(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const existing = readExistingFeed();
  const news = await fetchNews();
  const events = loadEvents();

  let fnoAlert = existing.fnoAlert || null;
  let fnoError = null;
  try {
    fnoAlert = await buildFnoAlert(existing);
  } catch (err) {
    fnoError = err;
    console.warn(`F&O snapshot skipped: ${err.message}`);
  }

  const output = {
    updatedAt: new Date().toISOString(),
    news: news.length ? news : (existing.news || []),
    events,
    fnoAlert: stripInternal(fnoAlert),
  };

  const feedJson = `${JSON.stringify(output, null, 2)}\n`;
  fs.writeFileSync(FEED_PATH, feedJson);

  const result = {
    dryRun,
    updatedAt: output.updatedAt,
    newsCount: output.news.length,
    eventsCount: output.events.length,
    fno: Boolean(output.fnoAlert?.nifty),
    fnoError: fnoError ? fnoError.message : null,
    github: null,
    telegram: null,
  };

  const freshFno = Boolean(!fnoError && output.fnoAlert?.nifty);
  if (!dryRun && freshFno) {
    try {
      result.telegram = await sendTelegram(output);
    } catch (err) {
      result.telegram = { error: err.message };
      console.warn(`Telegram alert failed: ${err.message}`);
    }
  }

  if (!dryRun && process.env.GITHUB_ACTIONS !== "true") {
    try {
      result.github = await commitFeedToGithub(feedJson);
    } catch (err) {
      result.github = { error: err.message };
      console.warn(`GitHub sync failed: ${err.message}`);
    }
  }

  return { feed: output, result };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dryRun = process.argv.includes("--dry-run");
  const force = process.argv.includes("--force");
  if (!dryRun && !force && !isWithinAlertWindow()) {
    console.log(`Outside 09:00–15:52 IST alert window (${istTimeLabel()}); skipping. Use --force to run anyway.`);
    process.exit(0);
  }
  runUpdateFeed({ dryRun })
    .then(({ feed, result }) => {
      if (dryRun && result.fno) {
        console.log("--- Telegram preview (not sent) ---");
        console.log(buildTelegramHtml(feed));
        console.log("-----------------------------------");
      }
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}