import { getKiteSession } from "./kite-auth.js";
import { fetchQuotes } from "./kite-data.js";
import {
  loadPredictorPaperTrades,
  readMeta,
  readSnapshotsAfter,
  setMeta,
  upsertPredictorPaperTrade,
} from "./db.js";
import { getOptionsPredictorData } from "./options-predictor.js";
import { FLOW_REASON_TEXT, FLOW_RULES, createFlowState, entryGate, flowRead, holdCheck, ingestSnapshot } from "./oi-flow.js";
import { PAGE_URL, compactOi, esc, fmtNum, sendTelegramMessages } from "./format.js";
import { addTickListener, isTickerConnected, setPaperTokens } from "./ws-watcher.js";

/*
 * Automatic Options-Predictor Paper Trading Logger (100% PAPER ONLY — never sends Kite orders).
 *
 * Daily lifecycle (Mon–Fri IST):
 *   1. ~09:16 IST (or immediately on boot during market hours):
 *      Loads options-predictor top picks for NIFTY, BANKNIFTY, and SENSEX.
 *      For each Directional setup (|Score| >= 25), creates a WATCHING paper trade in SQLite
 *      (`predictor_paper_trades`) and sends one Morning Paper Watchlist Telegram message.
 *   2. 09:15–15:15 IST (tick-level via ws-watcher + 10s quote fallback):
 *      - Triggers paper entry when LTP >= Option PDH + 1 holds for 12s (with > +15% gap-chase
 *        guard + anti-falling-knife latch).
 *      - Tracks live intraday peak, trough, and milestones while OPEN:
 *          * +30%  -> trails SL to breakeven (entryPrice) + Telegram milestone alert
 *          * +50%  -> Telegram milestone alert
 *          * +100% -> trails SL to +50% + Telegram 2x Double alert
 *          * +200% -> auto-exits at TARGET_3X + Telegram alert
 *      - Exits on SL_HIT (5s hold) / SL_EMERGENCY (10% past SL) / TRAIL_SL_HIT / EOD_EXIT (15:25 IST).
 *   3. 15:26 IST: closes any remaining WATCHING setups as NO_TRIGGER or GAP_SKIPPED.
 *   4. 15:32 IST: sends one Post-Market EOD Paper Summary Telegram message with daily + all-time stats.
 *
 * Each setup runs twice for comparison: BASE (rules above) and OI (same rules plus live OI-flow checks from
 * oi-flow.js). OI waits for flow confirmation before entering, tightens the stop when flow weakens, and exits
 * on a confirmed OI reversal.
 */

const TRACKED_INDICES = ["NIFTY", "BANKNIFTY", "SENSEX"];
const DEFAULT_LOT_SIZES = { NIFTY: 65, BANKNIFTY: 30, SENSEX: 20 };
const APLUS_ENTRY_CAPS = { NIFTY: 260, BANKNIFTY: 650, SENSEX: 700 };

const MIN_DIRECTIONAL_SCORE = 25;
const STRONG_SCORE = 50;
const MAX_CHASE_GAP_PCT = 15;
const BREAKOUT_HOLD_SECONDS = 12;
const INITIAL_SL_PCT = 25;
const SL_HOLD_SECONDS = 5;
const SL_EMERGENCY_BUFFER_PCT = 10;
const TARGET_3X_PCT = 200;
const CHARGES_PER_LOT = 55;

const SYNC_START_MINS = 9 * 60 + 16;
const ENTRY_CUTOFF_MINS = 15 * 60 + 15;
const EOD_EXIT_MINS = 15 * 60 + 25;
const NO_TRIGGER_CLOSE_MINS = 15 * 60 + 26;
const EOD_SUMMARY_MINS = 15 * 60 + 32;

const POLL_INTERVAL_MS = 10000;
const STALE_TICK_MS = 12000;
const PERSIST_HEARTBEAT_MS = 30000;

const META_MORNING_SENT = "paper_tracker_morning_sent_date";
const META_EOD_SENT = "paper_tracker_eod_sent_date";

let started = false;
let syncBusy = false;
let pollBusy = false;
let todayTrades = [];
const lastPersistAtMs = new Map();
let flowState = null;
let flowLastSnapshotId = 0;
let flowCache = {};

const strategyOf = (t) => (t?.strategy === "OI" ? "OI" : "BASE");
const isOi = (t) => strategyOf(t) === "OI";
const strategyLabel = (t) => (isOi(t) ? "OI-ADJUSTED" : "BASE");
const UNTRIGGERED = new Set(["NO_TRIGGER", "GAP_SKIPPED", "FLOW_SKIPPED"]);

function istParts(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  const minute = Number(p.minute);
  return {
    dateIst: `${p.year}-${p.month}-${p.day}`,
    hms: `${String(hour).padStart(2, "0")}:${p.minute}:${p.second}`,
    weekend: p.weekday === "Sat" || p.weekday === "Sun",
    minutes: hour * 60 + minute,
  };
}

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const roundTick = (n) => Math.max(0.05, Math.round(Number(n) * 20) / 20);
const signedRs = (n) => `${Number(n) >= 0 ? "+" : "−"}₹${Math.abs(Math.round(Number(n) || 0)).toLocaleString("en-IN")}`;
const signedPct = (n) => `${Number(n) >= 0 ? "+" : ""}${round1(Number(n) || 0).toFixed(1)}%`;

function predictorPageUrl() {
  const base = (PAGE_URL || "").replace(/\/+$/, "");
  return base ? `${base}/options-predictor` : "";
}

async function telegram(lines) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || token === "local-disabled") return;
  try {
    await sendTelegramMessages([lines.join("\n")]);
  } catch (err) {
    console.warn(`Paper tracker telegram failed: ${err.message}`);
  }
}

function persistTrade(t, force = true) {
  if (!t?.id) return;
  const nowMs = Date.now();
  const prevMs = lastPersistAtMs.get(t.id) || 0;
  if (!force && nowMs - prevMs < PERSIST_HEARTBEAT_MS) return;
  t.updatedAt = new Date().toISOString();
  t.updatedAtIst = istParts().hms;
  try {
    upsertPredictorPaperTrade(t);
    lastPersistAtMs.set(t.id, nowMs);
  } catch (err) {
    console.warn(`Paper trade DB save failed (${t.id}): ${err.message}`);
  }
}

function syncTokens() {
  const tokens = todayTrades
    .filter((t) => (t.status === "WATCHING" || t.status === "OPEN") && Number(t.instrumentToken) > 0)
    .map((t) => Number(t.instrumentToken));
  setPaperTokens([...new Set(tokens)]);
}

function loadTodayFromDb(dateIst = istParts().dateIst) {
  todayTrades = loadPredictorPaperTrades({ date: dateIst, limit: 20 });
  syncTokens();
  return todayTrades;
}

/* ---------- Live OI flow ---------- */

function refreshFlow(dateIst = istParts().dateIst) {
  if (!flowState || flowState.dateIst !== dateIst) {
    flowState = createFlowState(dateIst);
    flowLastSnapshotId = 0;
    flowCache = {};
  }
  let fresh = false;
  try {
    for (const row of readSnapshotsAfter(dateIst, flowLastSnapshotId)) {
      flowLastSnapshotId = row.id;
      if (row.payload) {
        ingestSnapshot(flowState, row.payload);
        fresh = true;
      }
    }
  } catch (err) {
    console.warn(`Paper tracker OI flow read failed: ${err.message}`);
  }
  const nowMs = Date.now();
  for (const idx of TRACKED_INDICES) flowCache[idx] = flowRead(flowState, idx, nowMs);
  return fresh;
}

function currentFlow(t) {
  const f = flowCache[t.indexName];
  if (!f || flowState?.dateIst !== t.dateIst) return null;
  return { ...f, stale: Date.now() - f.atMs > FLOW_RULES.staleMins * 60000 };
}

function flowRecord(f) {
  if (!f) return null;
  const { stale, warmedUp, ...rest } = f;
  return { ...rest, stale: Boolean(stale), timeIst: istParts(new Date(f.atMs)).hms };
}

function flowLine(f) {
  if (!f) return "Live OI: unavailable";
  const pcr = f.pcr !== null ? `PCR ${fmtNum(f.pcrBase, 2)}→${fmtNum(f.pcr, 2)}` : "PCR n/a";
  const straddle = f.straddleFromOpenPct !== null ? `Straddle ${signedPct(f.straddleFromOpenPct)}` : "Straddle n/a";
  const vwap = f.aboveVwap === null ? "" : ` · VWAP ${f.aboveVwap ? "▲" : "▼"}`;
  return `OI flow <b>${f.flowBias}</b> (${f.flowBalance >= 0 ? "+" : ""}${fmtNum(f.flowBalance, 2)}, 15m ${f.recentFlowBalance >= 0 ? "+" : ""}${fmtNum(f.recentFlowBalance, 2)})`
    + ` · PE ${compactOi(f.putOiChange, { signed: true })} / CE ${compactOi(f.callOiChange, { signed: true })}`
    + ` · ${pcr} · ${straddle}${vwap}${f.stale ? " · stale" : ""}`;
}

function oiTwin(base) {
  return {
    ...base,
    id: `paper-oi-${base.dateIst}-${base.indexName}`,
    strategy: "OI",
    milestones: { p30: false, p50: false, p100: false },
    flowBlocked: null,
    everFlowBlocked: false,
    flowBlockNotified: false,
    flowTightened: false,
    flowWeakSinceMs: null,
    flowReverseSinceMs: null,
    flowEvents: [],
  };
}

function logFlowEvent(t, type, now, detail = {}) {
  t.flowEvents = [...(t.flowEvents || []), { type, timeIst: now.hms, ltp: t.lastLtp, ...detail }].slice(-20);
}

function isItmMoneyness(moneyness = "") {
  return String(moneyness).toUpperCase().includes("ITM");
}

function tierTag(t) {
  if (t.isAPlus) return "🔥 A+";
  if (Math.abs(Number(t.regimeScore) || 0) >= STRONG_SCORE) return "STRONG";
  if (Math.abs(Number(t.regimeScore) || 0) >= MIN_DIRECTIONAL_SCORE) return "DIR";
  return "NEUTRAL";
}

function calcPnl(t, price) {
  const entry = Number(t.entryPrice) || 0;
  const qty = Number(t.quantity) || 0;
  if (!(entry > 0) || !(price > 0) || !(qty > 0)) return { grossPnl: 0, netPnl: 0, pnlPct: 0 };
  const pts = price - entry;
  const grossPnl = round2(pts * qty);
  const charges = Number(t.charges) || (Number(t.lots || 1) * CHARGES_PER_LOT);
  const netPnl = round2(grossPnl - charges);
  const pnlPct = round1((pts / entry) * 100);
  return { grossPnl, netPnl, pnlPct };
}

// Pairs any still-watching BASE setup that has no OI twin (e.g. after a deploy during the session).
function ensureOiTwins() {
  let added = false;
  for (const base of todayTrades.filter((t) => !isOi(t) && t.status === "WATCHING")) {
    if (todayTrades.some((t) => isOi(t) && t.indexName === base.indexName)) continue;
    const twin = oiTwin({ ...base, holdSinceMs: null });
    persistTrade(twin, true);
    todayTrades.push(twin);
    added = true;
  }
  if (added) syncTokens();
}

/* ---------- Daily Auto-Sync (09:16 IST) ---------- */

export async function syncTodayPaperSetups({ force = false, notify = true } = {}) {
  if (syncBusy) return { skipped: true, reason: "sync already in progress", trades: todayTrades };
  const now = istParts();
  if (!force && now.weekend) return { skipped: true, reason: "weekend", trades: todayTrades };

  syncBusy = true;
  try {
    loadTodayFromDb(now.dateIst);
    const existingByIndex = new Map(todayTrades.filter((t) => !isOi(t)).map((t) => [t.indexName, t]));
    const created = [];
    const skipped = [];

    for (const idx of TRACKED_INDICES) {
      if (existingByIndex.has(idx) && !force) continue;
      // Never overwrite an already OPEN or CLOSED trade even on force sync
      const existing = existingByIndex.get(idx);
      if (existing && (existing.status === "OPEN" || existing.status === "CLOSED")) continue;

      let predData;
      try {
        predData = await getOptionsPredictorData({ index: idx, refresh: false });
      } catch (err) {
        skipped.push({ index: idx, reason: err.message });
        continue;
      }

      const regime = predData?.regime || {};
      const score = Number(regime.score) || 0;
      const absScore = Math.abs(score);
      const pick = predData?.topPick;
      if (!pick || !(pick.optionBreakoutPrice > 0)) {
        skipped.push({ index: idx, reason: "no top pick" });
        continue;
      }
      if (absScore < MIN_DIRECTIONAL_SCORE) {
        skipped.push({ index: idx, reason: `Neutral regime (score ${score})` });
        continue;
      }

      const lotSize = Number(pick.lotSize) > 0 ? Number(pick.lotSize) : (DEFAULT_LOT_SIZES[idx] || 1);
      const isItm = isItmMoneyness(pick.moneyness);
      const aPlusCap = APLUS_ENTRY_CAPS[idx] || 300;
      const isAPlus = absScore >= STRONG_SCORE && isItm && pick.optionBreakoutPrice <= aPlusCap;
      const triggerPrice = round2(pick.optionBreakoutPrice);
      const openPrice = Number(pick.open) > 0 ? round2(pick.open) : (Number(pick.ltp) > 0 ? round2(pick.ltp) : null);
      const ltp = Number(pick.ltp) > 0 ? round2(pick.ltp) : openPrice;
      const gapPct = openPrice > 0 && triggerPrice > 0 ? round1(((openPrice - triggerPrice) / triggerPrice) * 100) : 0;
      const initialGapBlocked = Boolean(ltp > 0 && ltp > triggerPrice * (1 + MAX_CHASE_GAP_PCT / 100));

      const trade = {
        id: `paper-${now.dateIst}-${idx}`,
        strategy: "BASE",
        dateIst: now.dateIst,
        indexName: idx,
        exchange: predData.exchange || (idx === "SENSEX" ? "BFO" : "NFO"),
        instrumentToken: Number(pick.token) || 0,
        instrumentKey: `${predData.exchange || (idx === "SENSEX" ? "BFO" : "NFO")}:${pick.tradingsymbol}`,
        tradingsymbol: pick.tradingsymbol,
        displayName: pick.displayName || `${idx} ${pick.strike} ${pick.side}`,
        expiry: predData.expiry || pick.expiry || null,
        isExpiryDay: Boolean(predData.isExpiryDay),
        side: pick.side,
        strike: Number(pick.strike),
        moneyness: pick.moneyness || "",
        isItm,
        regimeBias: regime.bias || (score >= 0 ? "BULLISH" : "BEARISH"),
        regimeScore: score,
        isAPlus,
        lotSize,
        lots: 1,
        quantity: lotSize,
        triggerPrice,
        openPrice,
        gapPct,
        gapBlocked: initialGapBlocked,
        everGapBlocked: initialGapBlocked,
        status: "WATCHING",
        entryPrice: null,
        entryTimeIst: null,
        initialStopLoss: roundTick(triggerPrice * (1 - INITIAL_SL_PCT / 100)),
        stopLoss: roundTick(triggerPrice * (1 - INITIAL_SL_PCT / 100)),
        targetPrice: roundTick(triggerPrice * (1 + TARGET_3X_PCT / 100)),
        exitPrice: null,
        exitTimeIst: null,
        exitReason: null,
        peakPrice: null,
        peakTimeIst: null,
        peakGainPct: null,
        minPrice: null,
        maxDrawdownPct: null,
        milestones: { p30: false, p50: false, p100: false },
        trailStage: 0,
        lastLtp: ltp,
        lastTickAtMs: Date.now(),
        holdSinceMs: null,
        slHoldSinceMs: null,
        grossPnl: null,
        charges: CHARGES_PER_LOT,
        netPnl: null,
        pnlPct: null,
        eodClosePrice: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedAtIst: now.hms,
      };

      persistTrade(trade, true);
      if (existing) {
        const i = todayTrades.findIndex((x) => x.id === trade.id);
        if (i >= 0) todayTrades[i] = trade;
      } else {
        todayTrades.push(trade);
      }
      created.push(trade);

      const twin = oiTwin(trade);
      const twinIdx = todayTrades.findIndex((x) => x.id === twin.id);
      const prevTwin = twinIdx >= 0 ? todayTrades[twinIdx] : null;
      if (!prevTwin || (prevTwin.status !== "OPEN" && prevTwin.status !== "CLOSED")) {
        persistTrade(twin, true);
        if (twinIdx >= 0) todayTrades[twinIdx] = twin;
        else todayTrades.push(twin);
      }
    }

    ensureOiTwins();
    syncTokens();

    const baseTrades = todayTrades.filter((t) => !isOi(t));
    const alreadySent = readMeta(META_MORNING_SENT) === now.dateIst;
    if (notify && baseTrades.length > 0 && (!alreadySent || force)) {
      const lines = [
        `<b>📝 PAPER WATCHLIST — ${esc(now.dateIst)}</b>`,
        `Auto-tracking ${baseTrades.length} Directional setup${baseTrades.length > 1 ? "s" : ""} (1 lot each · Paper Only · BASE and OI-ADJUSTED side by side):`,
      ];
      for (const t of baseTrades) {
        const scoreStr = `${t.regimeScore >= 0 ? "+" : ""}${t.regimeScore}`;
        const expTag = t.isExpiryDay ? " · 0DTE" : "";
        const gapWarn = t.gapBlocked ? ` · ⚠️ GAP ${signedPct(t.gapPct)} (wait pullback)` : "";
        lines.push(
          `• <b>${esc(t.displayName)}</b> (${esc(t.moneyness)}${expTag}) · ${tierTag(t)} (${scoreStr})\n`
          + `  Trigger ≥ ₹${fmtNum(t.triggerPrice, 1)} · Est SL ₹${fmtNum(t.initialStopLoss, 1)} (-${INITIAL_SL_PCT}%)${gapWarn}`
        );
      }
      const url = predictorPageUrl();
      if (url) lines.push(`🔗 <a href="${esc(url)}">Open Options Predictor</a>`);
      setMeta(META_MORNING_SENT, now.dateIst);
      await telegram(lines);
    }

    return { ok: true, dateIst: now.dateIst, created: created.length, watching: baseTrades.length, skipped, trades: todayTrades };
  } finally {
    syncBusy = false;
  }
}

/* ---------- Live Tick Evaluation (WATCHING -> OPEN -> CLOSED) ---------- */

function openPaperPosition(t, ltp, now) {
  const entry = round2(ltp);
  const initialSl = roundTick(entry * (1 - INITIAL_SL_PCT / 100));
  const target3x = roundTick(entry * (1 + TARGET_3X_PCT / 100));
  const gapAtEntry = t.triggerPrice > 0 ? round1(((entry - t.triggerPrice) / t.triggerPrice) * 100) : 0;

  t.status = "OPEN";
  t.entryPrice = entry;
  t.entryTimeIst = now.hms;
  t.initialStopLoss = initialSl;
  t.stopLoss = initialSl;
  t.targetPrice = target3x;
  t.peakPrice = entry;
  t.peakTimeIst = now.hms;
  t.peakGainPct = 0;
  t.minPrice = entry;
  t.maxDrawdownPct = 0;
  t.holdSinceMs = null;
  t.slHoldSinceMs = null;
  t.trailStage = 0;
  t.milestones = { p30: false, p50: false, p100: false };
  t.lastLtp = entry;
  t.grossPnl = 0;
  t.netPnl = -t.charges;
  t.pnlPct = 0;
  const flow = currentFlow(t);
  t.entryFlow = flowRecord(flow);
  if (isOi(t)) {
    t.flowBlocked = null;
    t.entryGate = entryGate(flow, t.side, { isExpiryDay: t.isExpiryDay }).reason;
  }

  persistTrade(t, true);

  const scoreStr = `${t.regimeScore >= 0 ? "+" : ""}${t.regimeScore}`;
  const expTag = t.isExpiryDay ? " · 0DTE Expiry" : "";
  const lotCost = Math.round(entry * t.quantity);
  telegram([
    `<b>📝 PAPER ENTRY · ${strategyLabel(t)} [${tierTag(t)}]: ${esc(t.displayName)}</b>`,
    `${esc(t.moneyness)}${expTag} · Regime ${esc(t.regimeBias)} (${scoreStr})`,
    `Entry <b>₹${fmtNum(entry, 2)}</b> (Trigger ₹${fmtNum(t.triggerPrice, 1)}${gapAtEntry > 0.5 ? ` · +${gapAtEntry}%` : ""}) · ${t.quantity} qty (1 lot ≈ ₹${lotCost.toLocaleString("en-IN")})`,
    `Hard SL <b>₹${fmtNum(initialSl, 1)}</b> (-${INITIAL_SL_PCT}%) · Auto-Trail: +30%→Cost, +100%→+50% · Cap 3x ₹${fmtNum(target3x, 1)}`,
    flowLine(flow),
  ]);
}

function closePaperPosition(t, exitPrice, reason, now) {
  const px = round2(exitPrice > 0 ? exitPrice : (t.lastLtp || t.entryPrice));
  const { grossPnl, netPnl, pnlPct } = calcPnl(t, px);

  t.status = "CLOSED";
  t.exitPrice = px;
  t.exitTimeIst = now.hms;
  t.exitReason = reason;
  t.eodClosePrice = px;
  t.grossPnl = grossPnl;
  t.netPnl = netPnl;
  t.pnlPct = pnlPct;
  t.slHoldSinceMs = null;
  const flow = currentFlow(t);
  t.exitFlow = flowRecord(flow);

  persistTrade(t, true);
  syncTokens();

  const icon = reason === "TARGET_3X" ? "🚀" : netPnl >= 0 ? "✅" : "🛡️";
  const todayClosed = todayTrades.filter((x) => x.status === "CLOSED" && strategyOf(x) === strategyOf(t));
  const todayNet = todayClosed.reduce((s, x) => s + (Number(x.netPnl) || 0), 0);

  telegram([
    `<b>${icon} PAPER EXIT · ${strategyLabel(t)} [${esc(reason)}]: ${esc(t.displayName)}</b>`,
    `₹${fmtNum(t.entryPrice, 2)} → <b>₹${fmtNum(px, 2)}</b> (${signedPct(pnlPct)}) · Peak <b>+${round1(t.peakGainPct || 0).toFixed(1)}%</b> (₹${fmtNum(t.peakPrice, 1)})`,
    `1-Lot Net P&amp;L: <b>${signedRs(netPnl)}</b> (Gross ${signedRs(grossPnl)}, charges ₹${t.charges}) · Today ${strategyLabel(t)}: <b>${signedRs(todayNet)}</b>`,
    flowLine(flow),
  ]);
}

function flowAllowsEntry(t, now) {
  const flow = currentFlow(t);
  const gate = entryGate(flow, t.side, { isExpiryDay: t.isExpiryDay });
  if (gate.ok) return true;
  if (t.flowBlocked !== gate.reason) {
    t.flowBlocked = gate.reason;
    t.everFlowBlocked = true;
    t.blockedFlow = flowRecord(flow);
    logFlowEvent(t, "BLOCKED", now, { reason: gate.reason, flowBalance: flow?.flowBalance ?? null });
    if (!t.flowBlockNotified && gate.reason !== "FLOW_WARMUP") {
      t.flowBlockNotified = true;
      telegram([
        `<b>⏸️ OI-ADJUSTED ENTRY HELD: ${esc(t.displayName)}</b>`,
        `Breakout at ₹${fmtNum(t.lastLtp, 2)} (Trigger ₹${fmtNum(t.triggerPrice, 1)}) · ${esc(FLOW_REASON_TEXT[gate.reason] || gate.reason)}`,
        flowLine(flow),
        "Will enter once OI flow confirms and price is still in the entry zone.",
      ]);
    }
    persistTrade(t, true);
  }
  return false;
}

// Runs once per new OI snapshot for open OI-adjusted positions.
function manageWithFlow(t, now) {
  const flow = currentFlow(t);
  const state = holdCheck(flow, t.side);
  const nowMs = Date.now();
  const confirmMs = FLOW_RULES.confirmMins * 60000;
  t.flowState = state;
  t.flowWeakSinceMs = state === "OK" ? null : (t.flowWeakSinceMs || nowMs);
  t.flowReverseSinceMs = state === "REVERSED" ? (t.flowReverseSinceMs || nowMs) : null;
  const ltp = Number(t.lastLtp) || 0;
  if (!(ltp > 0)) return;

  if (t.flowReverseSinceMs && nowMs - t.flowReverseSinceMs >= confirmMs) {
    logFlowEvent(t, "REVERSAL_EXIT", now, { flowBalance: flow.flowBalance });
    closePaperPosition(t, ltp, "OI_REVERSAL", now);
    return;
  }
  if (!t.flowTightened && t.flowWeakSinceMs && nowMs - t.flowWeakSinceMs >= confirmMs) {
    t.flowTightened = true;
    const tighter = roundTick(ltp * (1 - FLOW_RULES.tightenSlPct / 100));
    if (tighter > (Number(t.stopLoss) || 0)) {
      const prev = t.stopLoss;
      t.stopLoss = tighter;
      logFlowEvent(t, "SL_TIGHTENED", now, { from: prev, to: tighter, flowBalance: flow.flowBalance });
      telegram([
        `<b>🔒 OI-ADJUSTED SL TIGHTENED: ${esc(t.displayName)}</b>`,
        `OI flow weakening · SL ₹${fmtNum(prev, 1)} → <b>₹${fmtNum(tighter, 1)}</b> · LTP ₹${fmtNum(ltp, 2)} (${signedPct(t.pnlPct)})`,
        flowLine(flow),
      ]);
    }
    persistTrade(t, true);
  }
}

function evaluateTradePrice(t, ltp, now) {
  if (!(ltp > 0)) return;
  t.lastLtp = round2(ltp);
  t.lastTickAtMs = Date.now();
  if (!(t.openPrice > 0)) {
    t.openPrice = round2(ltp);
    t.gapPct = t.triggerPrice > 0 ? round1(((t.openPrice - t.triggerPrice) / t.triggerPrice) * 100) : 0;
  }

  if (t.status === "WATCHING") {
    if (now.minutes < 9 * 60 + 15 || now.minutes >= ENTRY_CUTOFF_MINS) return;
    const met = ltp >= t.triggerPrice;
    const chaseLimit = t.triggerPrice * (1 + MAX_CHASE_GAP_PCT / 100);
    if (met && ltp > chaseLimit) {
      t.gapBlocked = true;
      t.everGapBlocked = true;
      t.holdSinceMs = null;
      persistTrade(t, false);
      return;
    }
    if (met && t.gapBlocked) {
      // Anti-falling-knife latch: stay paused until price pulls back below triggerPrice first.
      t.holdSinceMs = null;
      return;
    }
    if (!met) {
      if (t.gapBlocked || t.flowBlocked) {
        t.gapBlocked = false;
        if (t.flowBlocked) t.flowBlocked = null;
        persistTrade(t, true);
      }
      t.holdSinceMs = null;
      return;
    }
    if (!t.holdSinceMs) {
      t.holdSinceMs = Date.now();
      return;
    }
    if (Date.now() - t.holdSinceMs >= BREAKOUT_HOLD_SECONDS * 1000) {
      if (isOi(t) && !flowAllowsEntry(t, now)) return;
      openPaperPosition(t, ltp, now);
    }
    return;
  }

  if (t.status === "OPEN") {
    const entry = Number(t.entryPrice) || 0;
    if (!(entry > 0)) return;
    let significantChange = false;

    if (!(t.peakPrice > 0) || ltp > t.peakPrice) {
      const prevPeakPct = Number(t.peakGainPct) || 0;
      t.peakPrice = round2(ltp);
      t.peakTimeIst = now.hms;
      t.peakGainPct = round1(((t.peakPrice - entry) / entry) * 100);
      if (t.peakGainPct - prevPeakPct >= 5) significantChange = true;
    }
    if (!(t.minPrice > 0) || ltp < t.minPrice) {
      t.minPrice = round2(ltp);
      t.maxDrawdownPct = round1(((t.minPrice - entry) / entry) * 100);
    }

    const { grossPnl, netPnl, pnlPct } = calcPnl(t, ltp);
    t.grossPnl = grossPnl;
    t.netPnl = netPnl;
    t.pnlPct = pnlPct;

    // 1. Auto-exit at 3x (+200%) cap
    if (pnlPct >= TARGET_3X_PCT) {
      closePaperPosition(t, ltp, "TARGET_3X", now);
      return;
    }

    // 2. One-time profit milestones & automatic trailing stop upgrades
    t.milestones = t.milestones || { p30: false, p50: false, p100: false };
    if (!t.milestones.p30 && pnlPct >= 30) {
      t.milestones.p30 = true;
      t.trailStage = Math.max(t.trailStage || 0, 1);
      t.stopLoss = Math.max(Number(t.stopLoss) || 0, roundTick(entry));
      significantChange = true;
      telegram([
        `<b>🎯 PAPER +30% MILESTONE · ${strategyLabel(t)}: ${esc(t.displayName)}</b>`,
        `LTP <b>₹${fmtNum(ltp, 2)}</b> (${signedPct(pnlPct)}) · Unrealized 1L: <b>${signedRs(netPnl)}</b>`,
        `Auto-Trail: SL moved up to breakeven <b>₹${fmtNum(t.stopLoss, 1)}</b>`,
      ]);
    }
    if (!t.milestones.p50 && pnlPct >= 50) {
      t.milestones.p50 = true;
      significantChange = true;
      telegram([
        `<b>🚀 PAPER +50% BIG MOVE · ${strategyLabel(t)}: ${esc(t.displayName)}</b>`,
        `LTP <b>₹${fmtNum(ltp, 2)}</b> (${signedPct(pnlPct)}) · Unrealized 1L: <b>${signedRs(netPnl)}</b>`,
      ]);
    }
    if (!t.milestones.p100 && pnlPct >= 100) {
      t.milestones.p100 = true;
      t.trailStage = Math.max(t.trailStage || 0, 2);
      t.stopLoss = Math.max(Number(t.stopLoss) || 0, roundTick(entry * 1.5));
      significantChange = true;
      telegram([
        `<b>🔥 PAPER 2x DOUBLE (+100%) · ${strategyLabel(t)}: ${esc(t.displayName)}</b>`,
        `LTP <b>₹${fmtNum(ltp, 2)}</b> (${signedPct(pnlPct)}) · Unrealized 1L: <b>${signedRs(netPnl)}</b>`,
        `Auto-Trail: SL locked at +50% <b>₹${fmtNum(t.stopLoss, 1)}</b> · Next cap: 3x ₹${fmtNum(t.targetPrice, 1)}`,
      ]);
    }

    // 3. Stop-loss / Trailing-SL checks (with 5s hold + 10% emergency bypass)
    const sl = Number(t.stopLoss) || 0;
    if (sl > 0 && ltp <= sl) {
      const emergencyPx = sl * (1 - SL_EMERGENCY_BUFFER_PCT / 100);
      const tightened = t.flowTightened && sl > (Number(t.initialStopLoss) || 0);
      const reason = t.trailStage > 0 ? "TRAIL_SL_HIT" : tightened ? "OI_TIGHT_SL" : (ltp <= emergencyPx ? "SL_EMERGENCY" : "SL_HIT");
      if (ltp <= emergencyPx) {
        closePaperPosition(t, ltp, reason, now);
        return;
      }
      if (!t.slHoldSinceMs) {
        t.slHoldSinceMs = Date.now();
        return;
      }
      if (Date.now() - t.slHoldSinceMs >= SL_HOLD_SECONDS * 1000) {
        closePaperPosition(t, ltp, reason, now);
        return;
      }
    } else if (t.slHoldSinceMs) {
      t.slHoldSinceMs = null;
    }

    persistTrade(t, significantChange);
  }
}

function onTicks(ticks) {
  const now = istParts();
  if (now.weekend || now.minutes < 9 * 60 + 15 || now.minutes > 15 * 60 + 30) return;
  const active = todayTrades.filter((t) => t.status === "WATCHING" || t.status === "OPEN");
  if (!active.length) return;
  for (const tick of ticks || []) {
    const token = Number(tick.instrument_token);
    const ltp = Number(tick.last_price);
    if (!(token > 0) || !(ltp > 0)) continue;
    for (const t of active) {
      if (Number(t.instrumentToken) === token) {
        evaluateTradePrice(t, ltp, now);
      }
    }
  }
}

/* ---------- Post-Market EOD Summary ---------- */

export async function sendDailyPaperSummary({ date = null, force = false } = {}) {
  const targetDate = date || istParts().dateIst;
  if (!force && readMeta(META_EOD_SENT) === targetDate) {
    return { skipped: true, reason: `EOD summary already sent for ${targetDate}` };
  }
  const dayRows = loadPredictorPaperTrades({ date: targetDate, strategy: "BASE", limit: 20 });
  if (!dayRows.length) return { skipped: true, reason: `No paper setups logged for ${targetDate}` };
  const oiRows = loadPredictorPaperTrades({ date: targetDate, strategy: "OI", limit: 20 });

  const closed = dayRows.filter((r) => r.status === "CLOSED");
  const noTrig = dayRows.filter((r) => UNTRIGGERED.has(r.status));
  const dayNet = closed.reduce((s, r) => s + (Number(r.netPnl) || 0), 0);
  const dayWins = closed.filter((r) => (Number(r.netPnl) || 0) > 0).length;

  const allRows = loadPredictorPaperTrades({ strategy: "BASE", limit: 5000 }).filter((r) => r.status === "CLOSED");
  const allNet = allRows.reduce((s, r) => s + (Number(r.netPnl) || 0), 0);
  const allWins = allRows.filter((r) => (Number(r.netPnl) || 0) > 0).length;
  const allWr = allRows.length ? round1((allWins / allRows.length) * 100) : 0;

  const lines = [
    `<b>📊 EOD PAPER TRADE SUMMARY — ${esc(targetDate)}</b>`,
    `Triggered: <b>${closed.length}/${dayRows.length}</b> · Day Net (1L): <b>${signedRs(dayNet)}</b> (${dayWins}W/${closed.length - dayWins}L)`,
  ];

  for (const r of dayRows) {
    const tag = tierTag(r);
    if (r.status === "CLOSED") {
      const icon = (Number(r.netPnl) || 0) >= 0 ? "✅" : "❌";
      lines.push(
        `${icon} <b>${esc(r.displayName)}</b> [${tag}] · ₹${fmtNum(r.entryPrice, 1)} → ₹${fmtNum(r.exitPrice, 1)} (${signedPct(r.pnlPct)})\n`
        + `   Peak +${round1(r.peakGainPct || 0).toFixed(1)}% · Exit ${esc(r.exitReason)} · Net <b>${signedRs(r.netPnl)}</b>`
      );
    } else {
      lines.push(
        `⏸️ <b>${esc(r.displayName)}</b> [${tag}] · ${esc(r.status)} (Trigger ₹${fmtNum(r.triggerPrice, 1)}${r.eodClosePrice ? ` · Close ₹${fmtNum(r.eodClosePrice, 1)}` : ""})`
      );
    }
  }

  if (oiRows.length) {
    const oiDay = summarizeRows(oiRows);
    lines.push(`<b>🧭 OI-ADJUSTED</b> · Triggered: <b>${oiDay.closedTrades}/${oiRows.length}</b> · Day Net (1L): <b>${signedRs(oiDay.netPnl)}</b> vs BASE ${signedRs(dayNet)}`);
    for (const r of oiRows) {
      if (r.status === "CLOSED") {
        lines.push(`${(Number(r.netPnl) || 0) >= 0 ? "✅" : "❌"} <b>${esc(r.displayName)}</b> · ₹${fmtNum(r.entryPrice, 1)} → ₹${fmtNum(r.exitPrice, 1)} (${signedPct(r.pnlPct)}) · ${esc(r.exitReason)} · Net <b>${signedRs(r.netPnl)}</b>`);
      } else {
        const why = r.status === "FLOW_SKIPPED" ? (FLOW_REASON_TEXT[r.flowEvents?.filter((e) => e.type === "BLOCKED").at(-1)?.reason] || "OI flow") : r.status;
        lines.push(`⏸️ <b>${esc(r.displayName)}</b> · ${esc(why)}`);
      }
    }
    const cmp = compareStrategies(loadPredictorPaperTrades({ limit: 5000 }));
    lines.push(`⚖️ Paired to date (${cmp.days} day${cmp.days === 1 ? "" : "s"}): OI-ADJUSTED <b>${signedRs(cmp.oi.netPnl)}</b> · BASE <b>${signedRs(cmp.base.netPnl)}</b>`);
  }

  lines.push(
    `📈 All-Time BASE Paper (1L): <b>${signedRs(allNet)}</b> · ${allRows.length} closed · Win Rate ${allWr}% (${allWins}/${allRows.length})`
  );
  const url = predictorPageUrl();
  if (url) lines.push(`🔗 <a href="${esc(url)}">Analyze Full Paper Log</a>`);

  setMeta(META_EOD_SENT, targetDate);
  await telegram(lines);
  return {
    ok: true, dateIst: targetDate, count: dayRows.length, closed: closed.length, noTrigger: noTrig.length, dayNet,
    oiDayNet: summarizeRows(oiRows).netPnl,
  };
}

/* ---------- Scheduler & Fallback Poller ---------- */

async function pollStep() {
  if (pollBusy) return;
  const now = istParts();
  if (now.weekend) return;

  pollBusy = true;
  try {
    // Roll over to a fresh IST day cleanly
    if (todayTrades.length && todayTrades[0].dateIst !== now.dateIst) {
      loadTodayFromDb(now.dateIst);
    }

    // 1. Morning auto-sync at >= 09:16 IST (until 15:10 IST if server booted late)
    if (now.minutes >= SYNC_START_MINS && now.minutes < ENTRY_CUTOFF_MINS && !todayTrades.length) {
      if (readMeta(META_MORNING_SENT) !== now.dateIst) {
        await syncTodayPaperSetups({ force: false, notify: true });
      } else {
        loadTodayFromDb(now.dateIst);
      }
    }

    // 2. Refresh live OI flow from the latest intraday snapshots
    if (now.minutes >= 9 * 60 && now.minutes <= 15 * 60 + 35) {
      const fresh = refreshFlow(now.dateIst);
      if (now.minutes >= SYNC_START_MINS && now.minutes < ENTRY_CUTOFF_MINS) ensureOiTwins();
      if (fresh) {
        for (const t of todayTrades) {
          if (isOi(t) && t.status === "OPEN" && now.minutes < EOD_EXIT_MINS) manageWithFlow(t, now);
        }
      }
    }

    // 3. Fallback REST quotes for WATCHING / OPEN trades when ticks are absent or stale
    const active = todayTrades.filter((t) => t.status === "WATCHING" || t.status === "OPEN");
    if (active.length && now.minutes >= 9 * 60 + 15 && now.minutes <= 15 * 60 + 30) {
      const needPoll = !isTickerConnected()
        || active.some((t) => Date.now() - (t.lastTickAtMs || 0) >= STALE_TICK_MS)
        || now.minutes >= EOD_EXIT_MINS;
      if (needPoll) {
        try {
          const session = await getKiteSession();
          const keys = [...new Set(active.map((t) => t.instrumentKey).filter(Boolean))];
          const quotes = keys.length ? await fetchQuotes(session, keys) : {};
          for (const t of active) {
            const q = quotes[t.instrumentKey];
            const ltp = Number(q?.last_price);
            if (ltp > 0) evaluateTradePrice(t, ltp, now);
          }
        } catch (err) {
          console.warn(`Paper tracker quote poll failed: ${err.message}`);
        }
      }
    }

    // 3. EOD square-off at 15:25 IST for any still-OPEN paper trades
    if (now.minutes >= EOD_EXIT_MINS) {
      for (const t of todayTrades) {
        if (t.status === "OPEN") {
          closePaperPosition(t, t.lastLtp || t.entryPrice, "EOD_EXIT", now);
        }
      }
    }

    // 4. Mark untriggered WATCHING setups as NO_TRIGGER / GAP_SKIPPED at 15:26 IST
    if (now.minutes >= NO_TRIGGER_CLOSE_MINS) {
      let changed = false;
      for (const t of todayTrades) {
        if (t.status === "WATCHING") {
          t.status = t.everFlowBlocked ? "FLOW_SKIPPED" : t.everGapBlocked ? "GAP_SKIPPED" : "NO_TRIGGER";
          if (t.flowBlocked) t.flowBlocked = null;
          t.eodClosePrice = t.lastLtp || null;
          t.exitTimeIst = now.hms;
          t.exitReason = t.status;
          persistTrade(t, true);
          changed = true;
        }
      }
      if (changed) syncTokens();
    }

    // 5. Post-market EOD Telegram summary at 15:32 IST
    if (now.minutes >= EOD_SUMMARY_MINS && readMeta(META_EOD_SENT) !== now.dateIst && todayTrades.length > 0) {
      await sendDailyPaperSummary({ date: now.dateIst, force: false });
    }
  } finally {
    pollBusy = false;
  }
}

export function startPaperTracker() {
  if (started) return;
  started = true;
  loadTodayFromDb();
  addTickListener(onTicks);
  setInterval(pollStep, POLL_INTERVAL_MS);
  setTimeout(pollStep, 5000);
}

export function closePredictorPaperTradeNow(id) {
  const t = todayTrades.find((x) => x.id === id);
  if (!t) throw new Error("Paper trade not found in today's session");
  if (t.status !== "OPEN") throw new Error(`Paper trade is ${t.status}, not OPEN`);
  closePaperPosition(t, t.lastLtp || t.entryPrice, "MANUAL_EXIT", istParts());
  return t;
}

/* ---------- Post-Market Analysis Report & CSV Export ---------- */

function summarizeRows(rows) {
  const closed = rows.filter((r) => r.status === "CLOSED");
  const n = closed.length;
  const wins = closed.filter((r) => (Number(r.netPnl) || 0) > 0).length;
  const big50 = closed.filter((r) => (Number(r.peakGainPct) || 0) >= 50).length;
  const dbl100 = closed.filter((r) => (Number(r.peakGainPct) || 0) >= 100).length;
  const avgPeakPct = n ? round1(closed.reduce((s, r) => s + (Number(r.peakGainPct) || 0), 0) / n) : 0;
  const netPnl = round2(closed.reduce((s, r) => s + (Number(r.netPnl) || 0), 0));
  const grossPnl = round2(closed.reduce((s, r) => s + (Number(r.grossPnl) || 0), 0));
  const charges = round2(closed.reduce((s, r) => s + (Number(r.charges) || 0), 0));
  let gw = 0, gl = 0;
  for (const r of closed) {
    const v = Number(r.netPnl) || 0;
    if (v > 0) gw += v; else gl += Math.abs(v);
  }
  return {
    totalLogged: rows.length,
    closedTrades: n,
    openTrades: rows.filter((r) => r.status === "OPEN").length,
    watchingTrades: rows.filter((r) => r.status === "WATCHING").length,
    noTrigger: rows.filter((r) => UNTRIGGERED.has(r.status)).length,
    flowSkipped: rows.filter((r) => r.status === "FLOW_SKIPPED").length,
    wins,
    losses: n - wins,
    winRatePct: n ? round1((wins / n) * 100) : null,
    big50,
    dbl100,
    avgPeakPct,
    grossPnl,
    charges,
    netPnl,
    profitFactor: gl > 0 ? round2(gw / gl) : (gw > 0 ? 99 : null),
  };
}

// Compares BASE and OI only on setups where both ran.
function compareStrategies(rows) {
  const key = (r) => `${r.dateIst}|${r.indexName}`;
  const oiKeys = new Set(rows.filter(isOi).map(key));
  const baseKeys = new Set(rows.filter((r) => !isOi(r)).map(key));
  const paired = rows.filter((r) => oiKeys.has(key(r)) && baseKeys.has(key(r)));
  const base = summarizeRows(paired.filter((r) => !isOi(r)));
  const oi = summarizeRows(paired.filter(isOi));
  return {
    days: new Set(paired.map((r) => r.dateIst)).size,
    setups: base.totalLogged,
    base,
    oi,
    netDiff: round2(oi.netPnl - base.netPnl),
  };
}

export function getPaperTrackerReport({ date = null, index = null, status = null, strategy = null, limit = 250 } = {}) {
  const today = istParts().dateIst;
  const rows = loadPredictorPaperTrades({ date, index, status, strategy, limit });
  // Overlay live in-memory LTP/peak for today's active rows
  const liveById = new Map(todayTrades.map((t) => [t.id, t]));
  const merged = rows.map((r) => {
    const row = liveById.get(r.id) || r;
    return row.strategy ? row : { ...row, strategy: "BASE" };
  });
  const base = merged.filter((r) => !isOi(r));
  const oi = merged.filter(isOi);

  const byIndex = {};
  for (const idx of TRACKED_INDICES) {
    byIndex[idx] = summarizeRows(base.filter((r) => r.indexName === idx));
  }
  const byTier = {
    aPlus: summarizeRows(base.filter((r) => r.isAPlus)),
    strong: summarizeRows(base.filter((r) => Math.abs(Number(r.regimeScore) || 0) >= STRONG_SCORE)),
    directional: summarizeRows(base.filter((r) => Math.abs(Number(r.regimeScore) || 0) >= MIN_DIRECTIONAL_SCORE)),
    pe: summarizeRows(base.filter((r) => r.side === "PE")),
    ce: summarizeRows(base.filter((r) => r.side === "CE")),
    expiry: summarizeRows(base.filter((r) => r.isExpiryDay)),
  };

  if (!flowState || flowState.dateIst !== today) refreshFlow(today);
  const liveFlow = {};
  for (const idx of TRACKED_INDICES) {
    const f = flowRead(flowState, idx);
    if (f) liveFlow[idx] = flowRecord(f);
  }

  return {
    ok: true,
    todayDate: today,
    paperOnly: true,
    summary: summarizeRows(base),
    todaySummary: summarizeRows(base.filter((r) => r.dateIst === today)),
    oiSummary: summarizeRows(oi),
    oiTodaySummary: summarizeRows(oi.filter((r) => r.dateIst === today)),
    comparison: compareStrategies(merged),
    liveFlow,
    flowRules: FLOW_RULES,
    flowReasons: FLOW_REASON_TEXT,
    byIndex,
    byTier,
    trades: merged,
  };
}

function csvCell(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function paperTradesCsvLines({ date = null, index = null, strategy = null } = {}) {
  const rows = loadPredictorPaperTrades({ date, index, strategy, limit: 5000 });
  const header = [
    "date_ist", "index", "tradingsymbol", "expiry", "is_expiry_day", "side", "strike", "moneyness",
    "regime_bias", "regime_score", "is_a_plus", "quantity", "trigger_price", "open_price", "gap_pct",
    "gap_blocked", "status", "entry_price", "entry_time_ist", "initial_sl", "final_sl", "target_3x",
    "peak_price", "peak_time_ist", "peak_gain_pct", "min_price", "max_drawdown_pct",
    "exit_price", "exit_time_ist", "exit_reason", "gross_pnl", "charges", "net_pnl", "pnl_pct",
    "strategy", "entry_gate", "flow_blocked", "flow_sl_tightened",
    "entry_flow_balance", "entry_recent_flow", "entry_call_oi_chg", "entry_put_oi_chg", "entry_pcr", "entry_pcr_chg",
    "entry_straddle_chg_pct", "entry_above_vwap", "exit_flow_balance", "exit_recent_flow", "exit_pcr", "exit_straddle_chg_pct",
  ];
  const lines = [header.join(",") + "\n"];
  for (const r of rows) {
    lines.push([
      r.dateIst, r.indexName, r.tradingsymbol, r.expiry, r.isExpiryDay ? 1 : 0, r.side, r.strike, r.moneyness,
      r.regimeBias, r.regimeScore, r.isAPlus ? 1 : 0, r.quantity, r.triggerPrice, r.openPrice, r.gapPct,
      r.everGapBlocked ? 1 : 0, r.status, r.entryPrice, r.entryTimeIst, r.initialStopLoss, r.stopLoss, r.targetPrice,
      r.peakPrice, r.peakTimeIst, r.peakGainPct, r.minPrice, r.maxDrawdownPct,
      r.exitPrice, r.exitTimeIst, r.exitReason, r.grossPnl, r.charges, r.netPnl, r.pnlPct,
      strategyOf(r), r.entryGate, r.everFlowBlocked ? 1 : 0, r.flowTightened ? 1 : 0,
      r.entryFlow?.flowBalance, r.entryFlow?.recentFlowBalance, r.entryFlow?.callOiChange, r.entryFlow?.putOiChange,
      r.entryFlow?.pcr, r.entryFlow?.pcrChange, r.entryFlow?.straddleFromOpenPct,
      r.entryFlow?.aboveVwap === null || r.entryFlow?.aboveVwap === undefined ? "" : (r.entryFlow.aboveVwap ? 1 : 0),
      r.exitFlow?.flowBalance, r.exitFlow?.recentFlowBalance, r.exitFlow?.pcr, r.exitFlow?.straddleFromOpenPct,
    ].map(csvCell).join(",") + "\n");
  }
  return lines;
}
