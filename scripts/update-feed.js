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

function resolvePhase(now = new Date()) {
  const forced = String(process.env.ALERT_PHASE || "").toUpperCase();
  if (["PRE_MARKET", "INTRADAY_30M", "POST_MARKET"].includes(forced)) {
    return forced;
  }
  const { hour24, minute } = istParts(now);
  const mins = hour24 * 60 + minute;
  if (mins < 9 * 60 + 15) return "PRE_MARKET";
  if (mins >= 15 * 60 + 30) return "POST_MARKET";
  return "INTRADAY_30M";
}

function phaseLabel(phase) {
  if (phase === "PRE_MARKET") return "Pre-Market Alert";
  if (phase === "POST_MARKET") return "Post-Market Alert";
  return "Intraday 30-Min Alert";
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

function wallFrom(strikes, chain, side, priorMap) {
  let best = null;
  for (const strike of strikes) {
    const row = chain.get(strike);
    const oi = side === "CE" ? row.ceOi : row.peOi;
    if (!best || oi > best.oi) {
      const priorOi = priorMap?.[String(strike)]?.[side === "CE" ? "ce" : "pe"] || 0;
      best = {
        strike,
        oi,
        oiChange: oi - priorOi,
      };
    }
  }
  return best;
}

function detectUnwinding(strikes, chain, spot, priorMap) {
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
      note: `${unwinding.strike} ${unwinding.type} OI down ${Math.abs(unwinding.oiChange).toLocaleString("en-IN")} — short covering / unwinding`,
    };
  }
  const writing = candidates.sort((a, b) => b.oiChange - a.oiChange)[0];
  if (!writing) return null;
  return {
    ...writing,
    signal: writing.oiChange > 0 ? "WRITING" : "FLAT",
    note: writing.oiChange > 0
      ? `${writing.strike} ${writing.type} OI up ${writing.oiChange.toLocaleString("en-IN")} — fresh writing`
      : "No material ATM/near-OTM OI change versus the prior snapshot",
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

  return {
    expiry,
    spot: round2(spot),
    pcr,
    pcrDelta,
    maxPain: computeMaxPain(strikes, chain),
    callWall: wallFrom(strikes, chain, "CE", priorMap),
    putWall: wallFrom(strikes, chain, "PE", priorMap),
    unwinding: detectUnwinding(strikes, chain, spot, priorMap),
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

function fmtOi(n) {
  if (!Number.isFinite(Number(n))) return "—";
  return Number(n).toLocaleString("en-IN");
}

function signed(n) {
  const value = Number(n) || 0;
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${fmtNum(value)}`;
}

function wallText(wall) {
  if (!wall) return "—";
  return `${wall.strike} (OI ${fmtOi(wall.oi)}, Δ ${wall.oiChange > 0 ? "+" : ""}${fmtOi(wall.oiChange)})`;
}

function indexTelegramBlock(title, data) {
  if (!data) return `<b>${title}</b>\nData unavailable`;
  return [
    `<b>${title}</b>  Exp ${data.expiry}`,
    `Spot <b>${fmtNum(data.spot)}</b>  |  Max Pain <b>${data.maxPain}</b>`,
    `PCR <b>${fmtNum(data.pcr)}</b>  (30m Δ ${signed(data.pcrDelta)})`,
    `Call Wall / Resistance: ${wallText(data.callWall)}`,
    `Put Wall / Support: ${wallText(data.putWall)}`,
    `OI signal: ${data.unwinding?.note || "—"}`,
  ].join("\n");
}

function giftCues(news) {
  return (news || [])
    .filter((item) => item.tag === "India / GIFT")
    .slice(0, 3)
    .map((item) => `• ${item.text}`)
    .join("\n");
}

function buildTelegramHtml(feed) {
  const alert = feed.fnoAlert || {};
  const phase = alert.phase;
  const lines = [
    `<b>${alert.phaseLabel || "F&O Alert"}</b>`,
    `${alert.istTime || ""}`,
    `India VIX: <b>${fmtNum(alert.indiaVix)}</b>`,
    "",
    indexTelegramBlock("NIFTY", alert.nifty),
    "",
    indexTelegramBlock("BANK NIFTY", alert.banknifty),
    "",
  ];

  if (phase === "PRE_MARKET") {
    const cues = giftCues(feed.news);
    if (cues) {
      lines.push("<b>Prior EOD / GIFT cues</b>", cues, "");
    }
    lines.push(
      "<b>Guardrail</b>",
      "Follow the 5-Minute Opening Rule. Mark trap zones before the open and do not chase the first candle into an unbroken Call/Put wall.",
    );
  } else if (phase === "POST_MARKET") {
    lines.push(
      "<b>EOD settlement vs Max Pain</b>",
      `Nifty spot ${fmtNum(alert.nifty?.spot)} vs Max Pain ${alert.nifty?.maxPain ?? "—"}`,
      `Bank Nifty spot ${fmtNum(alert.banknifty?.spot)} vs Max Pain ${alert.banknifty?.maxPain ?? "—"}`,
      `Final PCR — Nifty ${fmtNum(alert.nifty?.pcr)} | Bank Nifty ${fmtNum(alert.banknifty?.pcr)}`,
      "",
      "Log today's observation, thesis, and lessons in the Opening Bias Log.",
    );
  } else {
    lines.push(
      "<b>Guardrail</b>",
      "Do not chase price into an unbroken Call Wall (resistance) or Put Wall (support). Wait for acceptance beyond the wall or a confirmed OI unwind.",
    );
  }

  lines.push("", `<a href="${PAGE_URL}">Open Opening Bias Log</a>`);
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
  runUpdateFeed({ dryRun })
    .then(({ result }) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}