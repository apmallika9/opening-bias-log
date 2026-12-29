import { inflateRawSync } from "node:zlib";
import { getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";
import { readFeed, writeFeed } from "./feed-store.js";
import {
  countAplusTargetDates,
  deleteAplusStockPicks,
  listAplusStockPicks,
  listAplusTargetDates,
  readAplusStocks,
  updateAplusStockPickGrade,
  upsertAplusStockPick,
  upsertAplusStocks,
} from "./db.js";
import { round2 } from "./format.js";

const INDEX_NAMES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"]);
const NSE_FO_BHAV_BASE = "https://nsearchives.nseindia.com/content/fo";
const NSE_CM_BHAV_BASE = "https://nsearchives.nseindia.com/content/cm";
const NSE_PARTICIPANT_OI_BASE = "https://nsearchives.nseindia.com/content/nsccl";
const NSE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/csv,application/zip,*/*",
  Referer: "https://www.nseindia.com/",
};
const MARKET_OPEN_MINS = 9 * 60 + 15;
const MARKET_CLOSE_MINS = 15 * 60 + 30;
const POST_MARKET_VERDICT_MINS = 15 * 60 + 35;
const POST_MARKET_QUOTE_END_MINS = 15 * 60 + 50;
const MIN_TURNOVER_CR = 25;
const TOP_N = 10;

const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const foCache = new Map();
const cmCache = new Map();
const fiiCache = new Map();
let backfillInFlight = null;

function subtractDaysIso(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function nextWeekdayIst(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const hour = Number(get("hour")) % 24;
  return { weekday: get("weekday"), minutes: hour * 60 + Number(get("minute")) };
}

function inMarketHours(date = new Date()) {
  const { weekday, minutes } = istParts(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= MARKET_OPEN_MINS && minutes <= MARKET_CLOSE_MINS;
}

function inLiveGradeWindow(date = new Date()) {
  const { weekday, minutes } = istParts(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return (minutes >= MARKET_OPEN_MINS && minutes <= MARKET_CLOSE_MINS)
    || (minutes >= 15 * 60 + 36 && minutes <= POST_MARKET_QUOTE_END_MINS);
}

function postMarketVerdict(date = new Date()) {
  const { minutes } = istParts(date);
  return minutes >= POST_MARKET_VERDICT_MINS;
}

function unzipFirstCsv(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!name.toLowerCase().endsWith(".csv")) continue;
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) return data.toString("utf8");
    if (method === 8) return inflateRawSync(data).toString("utf8");
    throw new Error(`unsupported zip compression method ${method}`);
  }
  throw new Error("no CSV inside bhavcopy zip");
}

function parseCsv(csv) {
  const lines = csv.split(/\r?\n/);
  const header = lines[0].replace(/^\uFEFF/, "").split(",").map((h) => h.trim());
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  return { lines, col };
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function fetchZipCsv(url) {
  const res = await fetch(url, { headers: NSE_HEADERS, signal: AbortSignal.timeout(30000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`NSE download ${url}: HTTP ${res.status}`);
  return unzipFirstCsv(Buffer.from(await res.arrayBuffer()));
}

async function fetchFoBhavcopy(dateIst) {
  if (foCache.has(dateIst)) return foCache.get(dateIst);
  const ymd = dateIst.replaceAll("-", "");
  const csv = await fetchZipCsv(`${NSE_FO_BHAV_BASE}/BhavCopy_NSE_FO_0_0_0_${ymd}_F_0000.csv.zip`);
  foCache.set(dateIst, csv);
  return csv;
}

async function fetchCmBhavcopy(dateIst) {
  if (cmCache.has(dateIst)) return cmCache.get(dateIst);
  const ymd = dateIst.replaceAll("-", "");
  try {
    const csv = await fetchZipCsv(`${NSE_CM_BHAV_BASE}/BhavCopy_NSE_CM_0_0_0_${ymd}_F_0000.csv.zip`);
    cmCache.set(dateIst, csv);
    return csv;
  } catch {
    cmCache.set(dateIst, null);
    return null;
  }
}

async function loadLatestBhavcopy(today) {
  for (let back = 0; back <= 4; back += 1) {
    const dateIst = subtractDaysIso(today, back);
    const csv = await fetchFoBhavcopy(dateIst);
    if (csv) return { dateIst, csv };
  }
  throw new Error("NSE F&O bhavcopy unavailable for the last 5 sessions");
}

function nearestExpiryRows(rows, minExpiry) {
  const expiries = [...new Set(rows.map((r) => r.expiry).filter((expiry) => expiry && expiry >= minExpiry))].sort();
  const expiry = expiries[0] || null;
  return { expiry, rows: expiry ? rows.filter((r) => r.expiry === expiry) : [] };
}

function rowsForExpiry(rows, expiry) {
  return expiry ? rows.filter((r) => r.expiry === expiry) : [];
}

// Front-month OI collapses into expiry, so a next-session scan rolls forward once fresh OI adds dry up.
function resolveSessionExpiry(futures, targetSessionIst) {
  const expiries = [...new Set([...futures.values()].flatMap((rows) => rows.map((r) => r.expiry)).filter((expiry) => expiry && expiry >= targetSessionIst))].sort();
  for (let i = 0; i < expiries.length; i += 1) {
    const expiry = expiries[i];
    let liquid = 0;
    let oiAdds = 0;
    for (const rows of futures.values()) {
      const fut = rows.find((r) => r.expiry === expiry);
      if (!fut || !(fut.close > 0) || !(fut.prevClose > 0)) continue;
      const shareVolume = fut.lot > 0 ? fut.volume * fut.lot : fut.volume;
      const turnoverCr = fut.tradedValue > 0 ? fut.tradedValue / 10000000 : (fut.close * shareVolume) / 10000000;
      if (turnoverCr < MIN_TURNOVER_CR) continue;
      liquid += 1;
      const oiChangePct = fut.oi > fut.oiChange ? (fut.oiChange / (fut.oi - fut.oiChange)) * 100 : 0;
      if (oiChangePct >= 1.5) oiAdds += 1;
    }
    if (oiAdds >= Math.max(15, liquid * 0.2) || i === expiries.length - 1) return expiry;
  }
  return expiries[0] || null;
}

function parseStockBooks(csv, dateIst) {
  const { lines, col } = parseCsv(csv);
  for (const name of ["FinInstrmTp", "TckrSymb", "XpryDt", "ClsPric", "PrvsClsgPric", "HghPric", "LwPric", "OpnIntrst", "ChngInOpnIntrst", "TtlTradgVol", "TtlTrfVal", "NewBrdLotQty"]) {
    if (col[name] === undefined) throw new Error(`UDiFF bhavcopy missing column ${name}`);
  }
  const futures = new Map();
  const options = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const f = lines[i].split(",");
    const type = f[col.FinInstrmTp];
    const symbol = f[col.TckrSymb];
    if (!symbol || INDEX_NAMES.has(symbol)) continue;
    const expiry = f[col.XpryDt];
    if (!expiry || expiry < dateIst) continue;
    if (type === "STF") {
      if (!futures.has(symbol)) futures.set(symbol, []);
      futures.get(symbol).push({
        symbol,
        expiry,
        tradingsymbol: f[col.FinInstrmNm] || null,
        open: col.OpnPric === undefined ? 0 : num(f[col.OpnPric]),
        close: num(f[col.ClsPric]),
        prevClose: num(f[col.PrvsClsgPric]),
        high: num(f[col.HghPric]),
        low: num(f[col.LwPric]),
        oi: num(f[col.OpnIntrst]),
        oiChange: num(f[col.ChngInOpnIntrst]),
        volume: num(f[col.TtlTradgVol]),
        tradedValue: num(f[col.TtlTrfVal]),
        lot: num(f[col.NewBrdLotQty]),
      });
    } else if (type === "STO") {
      const optType = f[col.OptnTp];
      if (optType !== "CE" && optType !== "PE") continue;
      if (!options.has(symbol)) options.set(symbol, []);
      options.get(symbol).push({
        symbol,
        expiry,
        optType,
        oiChange: num(f[col.ChngInOpnIntrst]),
      });
    }
  }
  return { futures, options };
}

function parseCashBars(csv) {
  const { lines, col } = parseCsv(csv);
  const symbolKey = col.TckrSymb !== undefined ? "TckrSymb" : col.SYMBOL !== undefined ? "SYMBOL" : null;
  const openKey = col.OpnPric !== undefined ? "OpnPric" : col.OPEN !== undefined ? "OPEN" : null;
  const highKey = col.HghPric !== undefined ? "HghPric" : col.HIGH !== undefined ? "HIGH" : null;
  const lowKey = col.LwPric !== undefined ? "LwPric" : col.LOW !== undefined ? "LOW" : null;
  const closeKey = col.ClsPric !== undefined ? "ClsPric" : col.CLOSE !== undefined ? "CLOSE" : null;
  if (!symbolKey || !openKey || !highKey || !lowKey || !closeKey) return new Map();
  const seriesKey = col.SctySrs !== undefined ? "SctySrs" : col.SERIES !== undefined ? "SERIES" : null;
  const out = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const f = lines[i].split(",");
    const symbol = f[col[symbolKey]];
    if (!symbol || INDEX_NAMES.has(symbol)) continue;
    if (seriesKey && f[col[seriesKey]] && f[col[seriesKey]] !== "EQ") continue;
    const close = num(f[col[closeKey]]);
    const high = num(f[col[highKey]]);
    const low = num(f[col[lowKey]]);
    const open = num(f[col[openKey]]);
    if (!(close > 0) || !(high > 0) || !(low > 0)) continue;
    out.set(symbol, { open: open > 0 ? open : close, high, low, close });
  }
  return out;
}

function parseFuturesBars(csv, dateIst) {
  const books = parseStockBooks(csv, dateIst);
  const out = new Map();
  for (const [symbol, rows] of books.futures) {
    const fut = nearestExpiryRows(rows, dateIst).rows[0];
    if (!fut || !(fut.close > 0) || !(fut.high > 0) || !(fut.low > 0)) continue;
    out.set(symbol, {
      open: fut.open > 0 ? fut.open : fut.close,
      high: fut.high,
      low: fut.low,
      close: fut.close,
    });
  }
  return out;
}

async function sessionBarsForDate(dateIst) {
  const cashCsv = await fetchCmBhavcopy(dateIst);
  if (cashCsv) {
    const cash = parseCashBars(cashCsv);
    if (cash.size) return cash;
  }
  const foCsv = await fetchFoBhavcopy(dateIst);
  if (!foCsv) throw new Error(`NSE bhavcopy unavailable for ${dateIst}`);
  return parseFuturesBars(foCsv, dateIst);
}

function optionOiBySymbol(options, expiryOrDate) {
  const out = new Map();
  for (const [symbol, rows] of options) {
    const exact = rowsForExpiry(rows, expiryOrDate);
    const near = exact.length ? exact : nearestExpiryRows(rows, expiryOrDate).rows;
    let netPutOiAdded = 0;
    let netCallOiAdded = 0;
    for (const row of near) {
      if (row.optType === "PE") netPutOiAdded += row.oiChange;
      else netCallOiAdded += row.oiChange;
    }
    out.set(symbol, { netPutOiAdded, netCallOiAdded });
  }
  return out;
}

function fiiRegime(fiiNetFutures) {
  if (!Number.isFinite(fiiNetFutures)) return { label: "FII Neutral", bull: 0, bear: 0, bullTag: "FII Neutral", bearTag: "FII Neutral" };
  if (fiiNetFutures <= -75000) {
    return { label: "Heavy FII Short", bull: -10, bear: 15, bullTag: "Counter-FII", bearTag: "FII Tailwind" };
  }
  if (fiiNetFutures >= 10000) {
    return { label: "FII Net Long", bull: 15, bear: -10, bullTag: "FII Tailwind", bearTag: "Counter-FII" };
  }
  return { label: "FII Neutral", bull: 0, bear: 0, bullTag: "FII Neutral", bearTag: "FII Neutral" };
}

function futuresScore(side, pctChange, oiChangePct) {
  const impulse = side === "bull" ? Math.max(0, pctChange) : Math.max(0, -pctChange);
  const oiAdd = Math.max(0, oiChangePct);
  const pricePts = Math.min(20, (impulse / 1.25) * 20);
  const oiPts = Math.min(20, (oiAdd / 2.5) * 20);
  const buildup = side === "bull" ? pctChange > 0 && oiChangePct > 0 : pctChange < 0 && oiChangePct > 0;
  return round2(buildup ? pricePts + oiPts : pricePts * 0.35);
}

function clvScore(side, clv) {
  if (side === "bull") {
    if (clv >= 0.78) return 30;
    if (clv >= 0.7) return round2(18 + ((clv - 0.7) / 0.08) * 12);
    return round2(Math.max(0, clv) * 18);
  }
  if (clv <= 0.22) return 30;
  if (clv <= 0.3) return round2(18 + ((0.3 - clv) / 0.08) * 12);
  return round2(Math.max(0, 1 - clv) * 18);
}

function optionScore(side, opt) {
  if (!opt) return { pts: 0, label: "Opt OI: n/a" };
  if (side === "bull" && opt.netPutOiAdded > opt.netCallOiAdded) return { pts: 15, label: "Opt OI: PE Writing" };
  if (side === "bear" && opt.netCallOiAdded > opt.netPutOiAdded) return { pts: 15, label: "Opt OI: CE Writing" };
  return { pts: 0, label: "Opt OI: Mixed" };
}

function passes(row, side, pctMin, oiMin, clvCut) {
  if (row.oiChangePct < oiMin) return false;
  if (side === "bull") return row.pctChange >= pctMin && row.clv >= clvCut;
  return row.pctChange <= pctMin && row.clv <= clvCut;
}

function pickTop(rows, side) {
  const strict = side === "bull"
    ? { pct: 1.25, oi: 2.5, clv: 0.78 }
    : { pct: -1.25, oi: 2.5, clv: 0.22 };
  const relaxed = side === "bull"
    ? { pct: 0.85, oi: 1.5, clv: 0.7 }
    : { pct: -0.85, oi: 1.5, clv: 0.3 };
  const rank = (picked) => [...picked].sort((a, b) => b.aplusScore - a.aplusScore || Math.abs(b.pctChange) - Math.abs(a.pctChange));
  const take = (picked, filter) => {
    const ranked = rank(picked);
    if (ranked.length >= TOP_N) return { filter, rows: ranked.slice(0, TOP_N) };
    const have = new Set(ranked.map((row) => row.symbol));
    const filled = ranked.concat(rank(rows.filter((row) => !have.has(row.symbol)))).slice(0, TOP_N);
    return { filter: filled.length > ranked.length ? `${filter}+fill` : filter, rows: filled };
  };
  let picked = rows.filter((row) => passes(row, side, strict.pct, strict.oi, strict.clv));
  if (picked.length >= TOP_N) return take(picked, "strict");
  const steps = 5;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const pct = strict.pct + (relaxed.pct - strict.pct) * t;
    const oi = strict.oi + (relaxed.oi - strict.oi) * t;
    const clv = strict.clv + (relaxed.clv - strict.clv) * t;
    picked = rows.filter((row) => passes(row, side, pct, oi, clv));
    if (picked.length >= TOP_N) return take(picked, i === steps ? "relaxed" : "eased");
  }
  return take(picked, "relaxed");
}

function scoreRow(base, side, regime) {
  const opt = optionScore(side, base.opt);
  const fiiPts = side === "bull" ? regime.bull : regime.bear;
  const fiiTag = side === "bull" ? regime.bullTag : regime.bearTag;
  const aplusScore = clamp(round2(
    futuresScore(side, base.pctChange, base.oiChangePct) + clvScore(side, base.clv) + opt.pts + fiiPts,
  ), 0, 100);
  const bull = side === "bull";
  return {
    symbol: base.symbol,
    tradingsymbol: base.tradingsymbol,
    close: base.close,
    pctChange: base.pctChange,
    oiChangePct: base.oiChangePct,
    clv: base.clv,
    clvPct: round2(base.clv * 100),
    turnoverCr: base.turnoverCr,
    pdh: base.pdh,
    pdl: base.pdl,
    netPutOiAdded: base.opt?.netPutOiAdded ?? null,
    netCallOiAdded: base.opt?.netCallOiAdded ?? null,
    optOiLabel: opt.label,
    fiiLabel: fiiTag,
    fiiPts,
    aplusScore,
    setup: bull ? "A+ Long Buildup · Watch CE" : "A+ Short Buildup · Watch PE",
    breakoutTrigger: bull ? base.pdh : null,
    breakdownTrigger: bull ? null : base.pdl,
    stopLoss: bull ? base.pdl : base.pdh,
    entryTrigger: bull ? base.pdh : base.pdl,
  };
}

async function fetchParticipantSnapshot(today, prior) {
  if (fiiCache.has(today) && !prior) return fiiCache.get(today);
  for (let back = 0; back <= 3; back += 1) {
    const tradeDate = subtractDaysIso(today, back);
    const [y, m, d] = tradeDate.split("-");
    const url = `${NSE_PARTICIPANT_OI_BASE}/fao_participant_oi_${d}${m}${y}.csv`;
    try {
      const res = await fetch(url, { headers: NSE_HEADERS, signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const csv = await res.text();
      const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const headerIdx = lines.findIndex((l) => l.startsWith("Client Type,"));
      if (headerIdx === -1) continue;
      const headers = lines[headerIdx].split(",").map((h) => h.trim());
      const longIdx = headers.indexOf("Future Index Long");
      const shortIdx = headers.indexOf("Future Index Short");
      if (longIdx < 0 || shortIdx < 0) continue;
      let fiiNetFutures = null;
      for (const line of lines.slice(headerIdx + 1)) {
        const cols = line.split(",").map((c) => c.trim());
        if (cols[0] !== "FII") continue;
        fiiNetFutures = (Number(cols[longIdx]) || 0) - (Number(cols[shortIdx]) || 0);
      }
      if (!Number.isFinite(fiiNetFutures)) continue;
      const priorNet = prior?.tradeDate && prior.tradeDate < tradeDate
        ? prior?.participants?.FII?.indexFuturesNet
        : prior?.fiiNetFutures;
      const fiiNetChange = Number.isFinite(Number(priorNet)) ? fiiNetFutures - Number(priorNet) : (prior?.deltas?.FII?.indexFuturesNet ?? prior?.fiiNetChange ?? null);
      const snap = { tradeDate, fiiNetFutures, fiiNetChange };
      if (!prior) fiiCache.set(today, snap);
      return snap;
    } catch {
      // Try the previous calendar day.
    }
  }
  return null;
}

function badgeFor(row) {
  return [row.fiiLabel, row.optOiLabel].filter(Boolean).join(" · ");
}

function persistPicks(payload) {
  const writeSide = (rows, direction) => {
    for (const row of rows || []) {
      const rank = Number(row.rank);
      upsertAplusStockPick({
        id: `${payload.targetSessionIst}|${direction}|${rank}`,
        source_date_ist: payload.dateIst,
        target_session_date: payload.targetSessionIst,
        direction,
        rank_num: rank,
        symbol: row.symbol,
        prior_close: row.close,
        prior_pct_change: row.pctChange,
        fut_oi_change_pct: row.oiChangePct,
        clv_pct: row.clvPct,
        aplus_score: Math.round(Number(row.aplusScore) || 0),
        fii_opt_badge: badgeFor(row),
        entry_trigger: row.entryTrigger,
        stop_loss: row.stopLoss,
        verdict: "PENDING",
      });
    }
  };
  deleteAplusStockPicks(payload.targetSessionIst);
  writeSide(payload.bullishTop10, "BULLISH");
  writeSide(payload.bearishTop10, "BEARISH");
}

function gradeFromBars(pick, bar, { final }) {
  const bull = pick.direction === "BULLISH";
  const entry = Number(pick.entry_trigger);
  const prior = Number(pick.prior_close);
  const open = Number(bar.open);
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  const activated = bull ? high > entry : low < entry;
  const peak = bull
    ? round2(((high - entry) / entry) * 100)
    : round2(((entry - low) / entry) * 100);
  const closeFromTrigger = bull
    ? round2(((close - entry) / entry) * 100)
    : round2(((entry - close) / entry) * 100);
  const closeFromPrior = bull
    ? round2(((close - prior) / prior) * 100)
    : round2(((prior - close) / prior) * 100);
  let verdict = "PENDING";
  if (!final) {
    if (activated) verdict = closeFromTrigger < -0.8 ? "SL / Reversed" : `ACTIVE (Peak +${round2(Math.max(0, peak))}%)`;
    else verdict = "Waiting for Trigger";
  } else if (!activated) {
    verdict = "Skipped (No Trigger)";
  } else if (peak >= 0.75 || closeFromTrigger >= 0.3) {
    verdict = `Won (Peak +${round2(peak)}% · Close ${signedPlain(closeFromTrigger)}%)`;
  } else {
    verdict = `Failed (Close ${signedPlain(closeFromTrigger)}%)`;
  }
  return {
    id: pick.id,
    session_open: round2(open),
    session_high: round2(high),
    session_low: round2(low),
    session_close: round2(close),
    trigger_activated: activated ? 1 : 0,
    peak_move_from_trigger_pct: peak,
    close_move_from_trigger_pct: closeFromTrigger,
    close_move_from_prior_pct: closeFromPrior,
    verdict,
  };
}

function signedPlain(n) {
  const v = round2(n);
  return `${v > 0 ? "+" : ""}${v}`;
}

function applyGrade(pick, bar, opts) {
  if (!bar || !(Number(bar.close) > 0) || !(Number(bar.high) > 0) || !(Number(bar.low) > 0)) return false;
  updateAplusStockPickGrade(gradeFromBars(pick, bar, opts));
  return true;
}

function rowToUi(row) {
  const badge = String(row.fii_opt_badge || "");
  const [fiiLabel, optOiLabel] = badge.includes(" · ") ? badge.split(" · ") : [badge || null, null];
  const bull = row.direction === "BULLISH";
  return {
    rank: row.rank_num,
    symbol: row.symbol,
    close: row.prior_close,
    pctChange: row.prior_pct_change,
    oiChangePct: row.fut_oi_change_pct,
    clvPct: row.clv_pct,
    aplusScore: row.aplus_score,
    fiiLabel,
    optOiLabel,
    fiiOptBadge: row.fii_opt_badge,
    entryTrigger: row.entry_trigger,
    breakoutTrigger: bull ? row.entry_trigger : null,
    breakdownTrigger: bull ? null : row.entry_trigger,
    stopLoss: row.stop_loss,
    sessionOpen: row.session_open,
    sessionHigh: row.session_high,
    sessionLow: row.session_low,
    sessionClose: row.session_close,
    triggerActivated: Boolean(row.trigger_activated),
    peakMoveFromTriggerPct: row.peak_move_from_trigger_pct,
    closeMoveFromTriggerPct: row.close_move_from_trigger_pct,
    closeMoveFromPriorPct: row.close_move_from_prior_pct,
    verdict: row.verdict || "PENDING",
    direction: row.direction,
  };
}

function isWin(verdict) {
  return String(verdict || "").startsWith("Won");
}

function isSkipped(verdict) {
  return String(verdict || "").startsWith("Skipped");
}

function summaryFromRows(rows) {
  const graded = rows.filter((row) => row.verdict && row.verdict !== "PENDING");
  const triggered = graded.filter((row) => Number(row.trigger_activated) === 1);
  const wins = triggered.filter((row) => isWin(row.verdict));
  const skippedCount = graded.filter((row) => isSkipped(row.verdict)).length;
  const peaks = triggered.map((row) => Number(row.peak_move_from_trigger_pct)).filter((n) => Number.isFinite(n));
  return {
    triggeredCount: triggered.length,
    triggeredWinRatePct: triggered.length ? round2((wins.length / triggered.length) * 100) : null,
    avgPeakGainPct: peaks.length ? round2(peaks.reduce((a, b) => a + b, 0) / peaks.length) : null,
    skippedCount,
    overallTriggeredWins: wins.length,
    overallTriggeredTotal: triggered.length,
  };
}

export function validationSummaryFor(targetSessionDate = null) {
  const selected = targetSessionDate ? listAplusStockPicks(targetSessionDate) : [];
  const all = listAplusStockPicks();
  const session = summaryFromRows(selected);
  const overall = summaryFromRows(all);
  return {
    ...session,
    overallTriggeredWins: overall.overallTriggeredWins,
    overallTriggeredTotal: overall.overallTriggeredTotal,
  };
}

export async function buildAplusStocks({
  today = istDateString(),
  sourceDateIst = null,
  targetSessionIst = null,
  participantOi = null,
} = {}) {
  const feed = readFeed();
  const bhav = sourceDateIst
    ? { dateIst: sourceDateIst, csv: await fetchFoBhavcopy(sourceDateIst) }
    : await loadLatestBhavcopy(today);
  if (!bhav.csv) throw new Error(`NSE F&O bhavcopy unavailable for ${bhav.dateIst}`);
  const target = targetSessionIst || nextWeekdayIst(bhav.dateIst);
  const books = parseStockBooks(bhav.csv, bhav.dateIst);
  const sessionExpiry = resolveSessionExpiry(books.futures, target);
  const optMap = optionOiBySymbol(books.options, sessionExpiry || target);
  const fii = participantOi?.participants?.FII && !sourceDateIst
    ? {
      tradeDate: participantOi.tradeDate,
      fiiNetFutures: participantOi.participants.FII.indexFuturesNet,
      fiiNetChange: participantOi.deltas?.FII?.indexFuturesNet ?? null,
    }
    : await fetchParticipantSnapshot(bhav.dateIst, feed.nightlyPrep?.participantOi || feed.aplusStocks || null);
  const regime = fiiRegime(fii?.fiiNetFutures);
  const scored = [];
  for (const [symbol, rows] of books.futures) {
    const fut = rowsForExpiry(rows, sessionExpiry)[0] || nearestExpiryRows(rows, target).rows[0];
    if (!fut || !(fut.close > 0) || !(fut.prevClose > 0) || !(fut.high > 0) || !(fut.low > 0)) continue;
    // NSE UDiFF TtlTradgVol is contracts, so share turnover uses the board lot. TtlTrfVal is the fallback rupee value.
    const shareVolume = fut.lot > 0 ? fut.volume * fut.lot : fut.volume;
    const turnoverCr = round2(fut.tradedValue > 0 ? fut.tradedValue / 10000000 : (fut.close * shareVolume) / 10000000);
    if (turnoverCr < MIN_TURNOVER_CR) continue;
    const pctChange = round2(((fut.close - fut.prevClose) / fut.prevClose) * 100);
    const oiChangePct = fut.oi > fut.oiChange ? round2((fut.oiChange / (fut.oi - fut.oiChange)) * 100) : 0;
    const clv = round4((fut.close - fut.low) / Math.max(0.05, fut.high - fut.low));
    scored.push({
      symbol,
      tradingsymbol: fut.tradingsymbol,
      close: round2(fut.close),
      prevClose: round2(fut.prevClose),
      pctChange,
      oiChangePct,
      clv,
      turnoverCr,
      pdh: round2(fut.high),
      pdl: round2(fut.low),
      opt: optMap.get(symbol) || null,
    });
  }

  const bullPool = scored.filter((row) => row.pctChange > 0).map((row) => scoreRow(row, "bull", regime));
  const bearPool = scored.filter((row) => row.pctChange < 0).map((row) => scoreRow(row, "bear", regime));
  const bullish = pickTop(bullPool, "bull");
  const bearish = pickTop(bearPool, "bear");
  const payload = {
    dateIst: bhav.dateIst,
    targetSessionIst: target,
    generatedAt: new Date().toISOString(),
    fiiNetFutures: fii?.fiiNetFutures ?? null,
    fiiNetChange: fii?.fiiNetChange ?? null,
    fiiTradeDate: fii?.tradeDate ?? null,
    fiiRegimeLabel: regime.label,
    universe: scored.length,
    bullishFilter: bullish.filter,
    bearishFilter: bearish.filter,
    bullishTop10: bullish.rows.map((row, i) => ({ rank: i + 1, ...row })),
    bearishTop10: bearish.rows.map((row, i) => ({ rank: i + 1, ...row })),
  };
  upsertAplusStocks(payload);
  persistPicks(payload);
  return payload;
}

async function listCompletedTradingDates(today, need) {
  const dates = [];
  const { weekday, minutes } = istParts();
  const todayClosed = weekday !== "Sat" && weekday !== "Sun" && minutes >= MARKET_CLOSE_MINS;
  for (let back = 0; back <= 28 && dates.length < need; back += 1) {
    const dateIst = subtractDaysIso(today, back);
    const wd = new Date(`${dateIst}T00:00:00Z`).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    if (dateIst === today && !todayClosed) continue;
    const csv = await fetchFoBhavcopy(dateIst);
    if (csv) dates.push(dateIst);
  }
  return dates;
}

export async function backfillAplusHistory(days = 10) {
  if (backfillInFlight) return backfillInFlight;
  backfillInFlight = (async () => {
    const today = istDateString();
    const completed = await listCompletedTradingDates(today, days + 1);
    const targets = completed.slice(0, days);
    const graded = [];
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      const source = completed[i + 1];
      if (!source) break;
      const payload = await buildAplusStocks({
        today: source,
        sourceDateIst: source,
        targetSessionIst: target,
      });
      const bars = await sessionBarsForDate(target);
      const picks = listAplusStockPicks(target);
      let gradedCount = 0;
      for (const pick of picks) {
        if (applyGrade(pick, bars.get(pick.symbol), { final: true })) gradedCount += 1;
      }
      graded.push({
        sourceDateIst: source,
        targetSessionDate: target,
        bullish: payload.bullishTop10.length,
        bearish: payload.bearishTop10.length,
        graded: gradedCount,
      });
    }
    return { ok: true, days: graded.length, sessions: graded };
  })().finally(() => {
    backfillInFlight = null;
  });
  return backfillInFlight;
}

export async function gradeAplusLivePicks({ today = istDateString(), forceFinal = false } = {}) {
  const picks = listAplusStockPicks(today);
  if (!picks.length) return { ok: true, graded: 0 };
  if (!forceFinal && !inLiveGradeWindow()) return { ok: true, graded: 0, skipped: "outside grading window" };
  const symbols = [...new Set(picks.map((row) => `NSE:${row.symbol}`))];
  const session = await getKiteSession();
  const quotes = await fetchQuotes(session, symbols);
  const final = forceFinal || postMarketVerdict();
  let graded = 0;
  for (const pick of picks) {
    const q = quotes[`NSE:${pick.symbol}`];
    const last = Number(q?.last_price);
    const open = Number(q?.ohlc?.open);
    const high = Number(q?.ohlc?.high);
    const low = Number(q?.ohlc?.low);
    if (!(last > 0) || !(high > 0) || !(low > 0)) continue;
    if (applyGrade(pick, { open: open > 0 ? open : last, high, low, close: last }, { final })) graded += 1;
  }
  return { ok: true, graded, final };
}

function storedAplusStocks() {
  const feed = readFeed();
  if (feed.aplusStocks?.bullishTop10 || feed.aplusStocks?.bearishTop10) return feed.aplusStocks;
  return readAplusStocks();
}

export async function refreshAplusStocks(options = {}) {
  const payload = await buildAplusStocks(options);
  const feed = readFeed();
  writeFeed({ ...feed, aplusStocks: payload });
  return payload;
}

function metaForDate(targetSessionDate, picks) {
  const stored = readAplusStocks(picks[0]?.source_date_ist) || storedAplusStocks();
  if (stored?.targetSessionIst === targetSessionDate) return stored;
  if (stored?.dateIst === picks[0]?.source_date_ist) return stored;
  return stored || {};
}

function packSession(targetSessionDate) {
  const picks = targetSessionDate ? listAplusStockPicks(targetSessionDate) : [];
  const meta = metaForDate(targetSessionDate, picks);
  const mapRow = (row) => {
    const ui = rowToUi(row);
    ui.liveStatus = ui.verdict && ui.verdict !== "PENDING" ? ui.verdict : "Watching";
    return ui;
  };
  return {
    targetSessionDate,
    sourceDateIst: picks[0]?.source_date_ist || meta.dateIst || null,
    fiiNetFutures: meta.fiiNetFutures ?? null,
    fiiNetChange: meta.fiiNetChange ?? null,
    fiiTradeDate: meta.fiiTradeDate ?? null,
    fiiRegimeLabel: meta.fiiRegimeLabel || "FII Neutral",
    universe: meta.universe ?? null,
    bullishTop10: picks.filter((row) => row.direction === "BULLISH").map(mapRow),
    bearishTop10: picks.filter((row) => row.direction === "BEARISH").map(mapRow),
  };
}

function overallAuditSummary() {
  const graded = listAplusStockPicks().filter((row) => row.verdict && row.verdict !== "PENDING");
  const summary = summaryFromRows(graded);
  return {
    totalTriggered: summary.triggeredCount,
    totalWins: summary.overallTriggeredWins,
    overallWinRatePct: summary.triggeredWinRatePct,
    overallAvgPeakPct: summary.avgPeakGainPct,
  };
}

export async function getAplusStocksData({ auditDate = null, refresh = false, backfill = false } = {}) {
  let backfillResult = null;
  if (backfill || countAplusTargetDates() < 3) {
    backfillResult = await backfillAplusHistory(10);
  }
  const today = istDateString();
  const existingDates = listAplusTargetDates();
  const latestExisting = existingDates[0] || null;
  const latestPicks = latestExisting ? listAplusStockPicks(latestExisting) : [];
  const latestGraded = latestPicks.length > 0 && latestPicks.every((row) => row.verdict && row.verdict !== "PENDING");
  if (refresh || !existingDates.length || (latestExisting && latestExisting <= today && latestGraded) || !readAplusStocks()) {
    await refreshAplusStocks();
  }
  const dates = listAplusTargetDates();
  const activeDate = dates[0] || null;
  if (activeDate === today && inLiveGradeWindow()) {
    try {
      await gradeAplusLivePicks({ today });
    } catch {
      // Keep the stored watchlist if live quotes are unavailable.
    }
  }
  const { minutes } = istParts();
  const nextDayPlanReady = Boolean(activeDate && activeDate > today);
  const completedDates = dates.filter((date) => activeDate && date < activeDate);
  if (!nextDayPlanReady && minutes >= POST_MARKET_VERDICT_MINS && dates.includes(today) && !completedDates.includes(today)) {
    completedDates.unshift(today);
  }
  const selectedAuditDate = auditDate && completedDates.includes(auditDate) ? auditDate : (completedDates[0] || null);
  const activePlan = packSession(activeDate);
  const auditPack = packSession(selectedAuditDate);
  const sessionSummary = summaryFromRows(selectedAuditDate ? listAplusStockPicks(selectedAuditDate) : []);
  return {
    ok: true,
    todayIst: today,
    marketOpen: inMarketHours(),
    activePlan: {
      ...activePlan,
      live: activeDate === today && inMarketHours(),
    },
    completedDates,
    selectedAuditDate,
    auditSession: selectedAuditDate ? {
      targetSessionDate: selectedAuditDate,
      sourceDateIst: auditPack.sourceDateIst,
      bullishTop10: auditPack.bullishTop10,
      bearishTop10: auditPack.bearishTop10,
      summary: {
        triggeredCount: sessionSummary.triggeredCount,
        triggeredWinRatePct: sessionSummary.triggeredWinRatePct,
        avgPeakGainPct: sessionSummary.avgPeakGainPct,
        skippedCount: sessionSummary.skippedCount,
      },
      overallSummary: overallAuditSummary(),
    } : null,
    backfill: backfillResult,
  };
}
