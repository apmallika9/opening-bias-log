import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { fetchQuotes, loadNfoInstruments, nearestExpiry } from "./kite-data.js";
import {
  deleteConditionalOrder,
  deleteInactiveConditionalOrders,
  loadConditionalOrders,
  upsertConditionalOrder,
} from "./db.js";
import {
  cancelStagedOrder,
  executeConditionalEntry,
  getExecutorConfig,
  getExecutorStatus,
  notifyExecutorListeners,
  setConditionalHooks,
  setConditionalStatusProvider,
  submitKiteOrder,
} from "./order-executor.js";
import { syncPositions } from "./position-watcher.js";
import { addTickListener, isTickerConnected, setConditionalTokens } from "./ws-watcher.js";

const UNDERLYING = "NIFTY";
const STRIKE_STEP = 50;
const HARD_MAX_LOTS = 5;
const MAX_ARMED_RULES = 5;
const MAX_RULES_IN_MEMORY = 40;
const ORDER_WINDOW_START_MINS = 9 * 60 + 15;
const ORDER_WINDOW_END_MINS = 15 * 60 + 15;
const EOD_LIVE_EXIT_MINS = 15 * 60 + 20;
const SESSION_END_MINS = 15 * 60 + 25;
const FALLBACK_POLL_MS = 3000;
const STALE_TICK_MS = 6000;
const LIVE_EXIT_SETTLE_MS = 2000;
const EXIT_LIMIT_PCT = 2;
const EXIT_PRICE_STEP = 0.05;
const EXIT_TAG = "obl-cond-exit";
const POSITIONS_URL = "https://api.kite.trade/portfolio/positions";
const BROADCAST_GAP_MS = 1000;
const DEFAULT_HOLD_SECONDS = 12;
const MAX_HOLD_SECONDS = 60;
const DEFAULT_SL_HOLD_SECONDS = 5;
const MAX_SL_HOLD_SECONDS = 30;
const SL_EMERGENCY_BUFFER_PCT = 10;
const MAX_CHASE_GAP_PCT = 15;
const ACTIVE_STATUSES = new Set(["ARMED", "MONITORING_EXIT", "STAGED", "TRIGGERING", "EXITING", "EXIT_FAILED"]);

let rules = [];
let started = false;
let pollBusy = false;
let lastBroadcastMs = 0;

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
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  return {
    dateIst: `${p.year}-${p.month}-${p.day}`,
    hms: `${p.hour}:${p.minute}:${p.second}`,
    weekend: p.weekday === "Sat" || p.weekday === "Sun",
    minutes,
  };
}

// Mon–Fri before 15:15 IST -> today; after 15:15 IST or weekend -> next weekday IST date.
function nextSessionDateIst(now = new Date()) {
  const cur = istParts(now);
  if (!cur.weekend && cur.minutes < ORDER_WINDOW_END_MINS) return cur.dateIst;
  const cursor = new Date(now.getTime());
  for (let i = 1; i <= 7; i += 1) {
    cursor.setTime(now.getTime() + i * 86_400_000);
    const p = istParts(cursor);
    if (!p.weekend) return p.dateIst;
  }
  return cur.dateIst;
}

function inOrderWindow(now = new Date()) {
  const p = istParts(now);
  return !p.weekend && p.minutes >= ORDER_WINDOW_START_MINS && p.minutes < ORDER_WINDOW_END_MINS;
}

function inMonitorWindow(now = new Date()) {
  const p = istParts(now);
  return !p.weekend && p.minutes >= ORDER_WINDOW_START_MINS && p.minutes <= SESSION_END_MINS;
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const roundToTick = (price, tick = 0.05) => Math.round(Number(price) / tick) * tick;
const roundToStep = (price, step, up) => Number(((up ? Math.ceil(price / step) : Math.floor(price / step)) * step).toFixed(2));
const fmtNum = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toFixed(d) : "—");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const signedRupees = (n) => `${n >= 0 ? "+" : "−"}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;

async function telegram(lines) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || token === "local-disabled") return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join("\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
  } catch (err) {
    console.warn(`Conditional order telegram failed: ${err.message}`);
  }
}

function persistRule(rule) {
  rule.updatedAtIst = istParts().hms;
  rule.updatedAt = new Date().toISOString();
  try { upsertConditionalOrder(rule); } catch (err) { console.warn(`Conditional order save failed: ${err.message}`); }
}

function syncSubscribedTokens() {
  const tokens = rules
    .filter((r) => (r.status === "ARMED" || r.status === "MONITORING_EXIT") && r.instrumentToken > 0)
    .map((r) => r.instrumentToken);
  setConditionalTokens(tokens);
}

function notifyNow() {
  lastBroadcastMs = Date.now();
  notifyExecutorListeners();
}

function maybeNotify() {
  if (Date.now() - lastBroadcastMs >= BROADCAST_GAP_MS) {
    notifyNow();
  }
}

function computeRuleLivePnl(rule, ltp) {
  if (!(rule.entryPrice > 0) || !(ltp > 0) || !(rule.quantity > 0)) return null;
  const pts = rule.side === "SELL" ? rule.entryPrice - ltp : ltp - rule.entryPrice;
  return {
    ltp: round2(ltp),
    points: round2(pts),
    pnlPct: round2((pts / rule.entryPrice) * 100),
    grossPnl: round2(pts * rule.quantity),
  };
}

function validateLevels(side, refPrice, stopLossRaw, targetRaw, tickSize = 0.05) {
  const parseOpt = (raw, label) => {
    if (raw === undefined || raw === null || raw === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive price or blank`);
    return round2(Math.max(tickSize, roundToTick(n, tickSize)));
  };
  const stopLoss = parseOpt(stopLossRaw, "Stop-loss");
  const target = parseOpt(targetRaw, "Target");
  if (side === "BUY") {
    if (stopLoss !== null && stopLoss >= refPrice) {
      throw new Error(`BUY stop-loss (₹${fmtNum(stopLoss, 1)}) must be below reference price (₹${fmtNum(refPrice, 1)})`);
    }
    if (target !== null && target <= refPrice) {
      throw new Error(`BUY target (₹${fmtNum(target, 1)}) must be above reference price (₹${fmtNum(refPrice, 1)})`);
    }
  } else {
    if (stopLoss !== null && stopLoss <= refPrice) {
      throw new Error(`SELL stop-loss (₹${fmtNum(stopLoss, 1)}) must be above reference price (₹${fmtNum(refPrice, 1)})`);
    }
    if (target !== null && target >= refPrice) {
      throw new Error(`SELL target (₹${fmtNum(target, 1)}) must be below reference price (₹${fmtNum(refPrice, 1)})`);
    }
  }
  return { stopLoss, target };
}

/* ---------- Arming, cancelling & editing rules ---------- */

function parseHoldSeconds(raw, fallback = DEFAULT_HOLD_SECONDS) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 0 || n > MAX_HOLD_SECONDS) {
    throw new Error(`Hold seconds must be 0–${MAX_HOLD_SECONDS}`);
  }
  return n;
}

function parseSlHoldSeconds(raw, fallback = DEFAULT_SL_HOLD_SECONDS) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 0 || n > MAX_SL_HOLD_SECONDS) {
    throw new Error(`SL hold seconds must be 0–${MAX_SL_HOLD_SECONDS}`);
  }
  return n;
}

export async function armConditionalOrder({
  side = "BUY",
  optionType,
  strike,
  lots = 1,
  operator = ">=",
  triggerPrice,
  stopLoss = null,
  target = null,
  holdSeconds = DEFAULT_HOLD_SECONDS,
  slHoldSeconds = DEFAULT_SL_HOLD_SECONDS,
  allowImmediate = false,
  source = "options-predictor",
}) {
  const action = String(side || "BUY").toUpperCase();
  if (action !== "BUY" && action !== "SELL") throw new Error("Side must be BUY or SELL");
  const type = String(optionType || "").toUpperCase();
  if (type !== "CE" && type !== "PE") throw new Error("Option type must be CE or PE");
  const k = Number(strike);
  if (!(k > 0) || k % STRIKE_STEP !== 0) throw new Error(`NIFTY strike must be a multiple of ${STRIKE_STEP}`);
  const qtyLots = Math.round(Number(lots));
  if (!(qtyLots >= 1 && qtyLots <= HARD_MAX_LOTS)) throw new Error(`Lots must be 1–${HARD_MAX_LOTS}`);
  const op = operator === "<=" ? "<=" : operator === ">=" ? ">=" : null;
  if (!op) throw new Error("Condition operator must be >= or <=");
  const trig = Number(triggerPrice);
  if (!Number.isFinite(trig) || trig <= 0) throw new Error("Trigger price must be greater than 0");

  const armedCount = rules.filter((r) => r.status === "ARMED").length;
  if (armedCount >= MAX_ARMED_RULES) {
    throw new Error(`Maximum ${MAX_ARMED_RULES} conditional orders can be armed at once; cancel one first`);
  }

  const session = await getKiteSession();
  const instruments = await loadNfoInstruments(session);
  const expiry = nearestExpiry(instruments, UNDERLYING, istDateString());
  if (!expiry) throw new Error("No NIFTY weekly expiry found");
  const contract = instruments.find((row) => (
    row.name === UNDERLYING
    && row.expiry === expiry
    && row.instrument_type === type
    && Number(row.strike) === k
  ));
  if (!contract) throw new Error(`No NIFTY ${k} ${type} contract found for ${expiry}`);

  const instrumentKey = `NFO:${contract.tradingsymbol}`;
  const quote = (await fetchQuotes(session, [instrumentKey]))[instrumentKey];
  const ltp = Number(quote?.last_price);
  if (!(ltp > 0)) throw new Error(`No LTP quote for ${contract.tradingsymbol}`);
  const lotSize = Number(contract.lot_size) || 0;
  if (!lotSize) throw new Error(`No lot size for ${contract.tradingsymbol}`);
  const tickSize = Number(contract.tick_size) || 0.05;

  const cleanTrigger = round2(Math.max(tickSize, roundToTick(trig, tickSize)));
  const { stopLoss: cleanSl, target: cleanTarget } = validateLevels(action, cleanTrigger, stopLoss, target, tickSize);
  const cleanHoldSec = parseHoldSeconds(holdSeconds, DEFAULT_HOLD_SECONDS);
  const cleanSlHoldSec = parseSlHoldSeconds(slHoldSeconds, DEFAULT_SL_HOLD_SECONDS);

  const alreadyMet = op === ">=" ? ltp >= cleanTrigger : ltp <= cleanTrigger;
  if (alreadyMet && inOrderWindow() && !allowImmediate) {
    const dirWord = op === ">=" ? "above" : "below";
    throw new Error(
      `NIFTY ${k} ${type} is already ₹${fmtNum(ltp, 1)} (${dirWord} trigger ₹${fmtNum(cleanTrigger, 1)}). Adjust trigger price or use ${action} Now.`,
    );
  }

  const cfg = getExecutorConfig();
  const now = istParts();
  const sessionDateIst = nextSessionDateIst();
  const rule = {
    id: `cond-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    underlying: UNDERLYING,
    exchange: "NFO",
    side: action,
    optionType: type,
    strike: k,
    expiry,
    tradingsymbol: contract.tradingsymbol,
    instrumentKey,
    instrumentToken: Number(contract.instrument_token) || 0,
    lots: qtyLots,
    lotSize,
    tickSize,
    quantity: qtyLots * lotSize,
    operator: op,
    triggerPrice: cleanTrigger,
    holdSeconds: cleanHoldSec,
    holdSinceMs: null,
    fakeoutsFiltered: 0,
    gapBlocked: false,
    slHoldSeconds: cleanSlHoldSec,
    slHoldSinceMs: null,
    slShakeoutsSurvived: 0,
    stopLoss: cleanSl,
    target: cleanTarget,
    armedAtLtp: round2(ltp),
    lastLtp: round2(ltp),
    lastTickAtMs: Date.now(),
    lastTickIst: now.hms,
    modeArmed: cfg.mode,
    styleArmed: cfg.executionStyle,
    sessionDateIst,
    dateIst: now.dateIst,
    createdAtIst: now.hms,
    createdAt: new Date().toISOString(),
    source,
    status: "ARMED",
    note: alreadyMet ? `Armed outside market hours while last LTP ₹${fmtNum(ltp, 1)} was already ${op} trigger` : null,
    entryOrderId: null,
    entryPrice: null,
    entryPlacedAtMs: null,
    stagedOrderId: null,
    paperTradeId: null,
    exitOrderId: null,
    exitPrice: null,
    exitReason: null,
    lastError: null,
    live: null,
  };

  rules.unshift(rule);
  if (rules.length > MAX_RULES_IN_MEMORY) rules.length = MAX_RULES_IN_MEMORY;
  persistRule(rule);
  syncSubscribedTokens();
  notifyNow();

  const opWord = op === ">=" ? "≥" : "≤";
  const holdText = cleanHoldSec > 0 ? ` (hold ${cleanHoldSec}s)` : " (instant)";
  const slHoldText = cleanSl && cleanSlHoldSec > 0 ? ` (${cleanSlHoldSec}s hold, −${SL_EMERGENCY_BUFFER_PCT}% instant floor)` : "";
  await telegram([
    `<b>🎯 CONDITIONAL ORDER ARMED (${esc(cfg.mode)}${cfg.mode === "LIVE" ? ` · ${esc(cfg.executionStyle)}` : ""})</b>`,
    `${action} ${qtyLots}L (${rule.quantity}) NIFTY ${k} ${type} (${esc(rule.tradingsymbol)})`,
    `Trigger: <b>LTP ${opWord} ₹${fmtNum(cleanTrigger, 1)}${holdText}</b> (Now ₹${fmtNum(ltp, 1)})`,
    `SL ${cleanSl ? `₹${fmtNum(cleanSl, 1)}${slHoldText}` : "default"} · Target ${cleanTarget ? `₹${fmtNum(cleanTarget, 1)}` : "default"} · Session ${sessionDateIst}`,
  ]);

  return getConditionalStatus();
}

export function cancelConditionalOrder(id) {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new Error("Conditional order not found");
  rule.holdSinceMs = null;
  rule.slHoldSinceMs = null;
  if (rule.status === "ARMED") {
    rule.status = "CANCELLED";
    rule.note = "Cancelled by user";
  } else if (rule.status === "STAGED") {
    const staged = getExecutorStatus().stagedOrder;
    if (staged && staged.conditionalRuleId === rule.id) {
      cancelStagedOrder();
    }
    rule.status = "CANCELLED";
    rule.note = "Staged conditional order discarded";
  } else if (rule.status === "MONITORING_EXIT") {
    rule.status = "DISARMED";
    rule.note = "Auto-exit watch disarmed by user (open Kite position left untouched)";
  } else {
    throw new Error(`Cannot cancel rule in ${rule.status} state`);
  }
  persistRule(rule);
  syncSubscribedTokens();
  notifyNow();
  return getConditionalStatus();
}

export function clearConditionalHistory(id = null) {
  if (id) {
    const idx = rules.findIndex((r) => r.id === id);
    if (idx === -1) throw new Error("Conditional order not found");
    if (ACTIVE_STATUSES.has(rules[idx].status)) {
      throw new Error(`Cannot clear active rule (${rules[idx].status}) — cancel or exit it first`);
    }
    rules.splice(idx, 1);
    try { deleteConditionalOrder(id); } catch (err) { console.warn(`Conditional order delete failed: ${err.message}`); }
  } else {
    rules = rules.filter((r) => ACTIVE_STATUSES.has(r.status));
    try { deleteInactiveConditionalOrders([...ACTIVE_STATUSES]); } catch (err) { console.warn(`Conditional history clear failed: ${err.message}`); }
  }
  notifyNow();
  return getConditionalStatus();
}

export function updateConditionalExitLevels(id, { stopLoss, target, holdSeconds, slHoldSeconds }) {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new Error("Conditional order not found");
  if (rule.status !== "ARMED" && rule.status !== "MONITORING_EXIT") {
    throw new Error(`Can only edit SL/Target when ARMED or MONITORING_EXIT (currently ${rule.status})`);
  }
  const ref = rule.status === "MONITORING_EXIT"
    ? (rule.lastLtp || rule.entryPrice || rule.triggerPrice)
    : rule.triggerPrice;
  const { stopLoss: cleanSl, target: cleanTarget } = validateLevels(rule.side, ref, stopLoss, target, rule.tickSize);
  rule.stopLoss = cleanSl;
  rule.target = cleanTarget;
  rule.slHoldSinceMs = null;
  if (rule.status === "ARMED" && holdSeconds !== undefined) {
    rule.holdSeconds = parseHoldSeconds(holdSeconds, rule.holdSeconds ?? DEFAULT_HOLD_SECONDS);
    rule.holdSinceMs = null;
  }
  if (slHoldSeconds !== undefined) {
    rule.slHoldSeconds = parseSlHoldSeconds(slHoldSeconds, rule.slHoldSeconds ?? DEFAULT_SL_HOLD_SECONDS);
  }
  persistRule(rule);
  notifyNow();
  return getConditionalStatus();
}

/* ---------- Trigger execution & LIVE auto-exit ---------- */

async function triggerArmedRule(rule, ltp) {
  // Synchronous latch already set to TRIGGERING by caller.
  rule.triggeredAtIst = istParts().hms;
  rule.triggeredLtp = round2(ltp);
  persistRule(rule);
  notifyNow();

  const res = await executeConditionalEntry({
    side: rule.side,
    optionType: rule.optionType,
    strike: rule.strike,
    lots: rule.lots,
    stopLoss: rule.stopLoss,
    target: rule.target,
    slHoldSeconds: rule.slHoldSeconds ?? DEFAULT_SL_HOLD_SECONDS,
    triggerPrice: rule.triggerPrice,
    operator: rule.operator,
    ltpAtTrigger: ltp,
    ruleId: rule.id,
  });

  if (res.outcome === "PAPER_OPEN") {
    rule.status = "FILLED_PAPER";
    rule.paperTradeId = res.trade?.id || null;
    rule.entryPrice = res.trade?.entryFillPrice || ltp;
    rule.stopLoss = res.trade?.stopLoss ?? rule.stopLoss;
    rule.target = res.trade?.target ?? rule.target;
    rule.note = `Paper filled @ ₹${fmtNum(rule.entryPrice, 2)} · Paper monitor handling SL/Target`;
  } else if (res.outcome === "PAPER_MISSED") {
    rule.status = "MISSED";
    rule.lastError = res.missReason || "Paper fill missed";
  } else if (res.outcome === "STAGED") {
    rule.status = "STAGED";
    rule.stagedOrderId = res.stagedOrderId || null;
    rule.note = "Staged in LIVE CONFIRM mode — click Confirm to send to Kite";
  } else if (res.outcome === "LIVE_PLACED") {
    rule.entryOrderId = res.orderId;
    rule.entryPrice = round2(res.fillEstimate || ltp);
    rule.entryPlacedAtMs = Date.now();
    rule.live = computeRuleLivePnl(rule, ltp);
    if (rule.stopLoss || rule.target) {
      rule.status = "MONITORING_EXIT";
      rule.note = `Live entry #${res.orderId} placed · watching SL/Target`;
    } else {
      rule.status = "FILLED_LIVE";
      rule.note = `Live entry #${res.orderId} placed (no SL/Target set)`;
    }
  } else if (res.outcome === "AUTO_SKIPPED" || res.outcome === "SKIPPED") {
    rule.status = "SKIPPED";
    rule.lastError = res.error || "Skipped by executor guard";
  } else {
    rule.status = "FAILED";
    rule.lastError = res.error || "Order placement failed";
  }

  persistRule(rule);
  syncSubscribedTokens();
  notifyNow();
}

async function fetchNetPositionFor(tradingsymbol, exchange = "NFO") {
  const session = await getKiteSession();
  const res = await fetch(POSITIONS_URL, { headers: getKiteAuthHeaders(session) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.status !== "success") {
    throw new Error(json?.message || `Positions check failed (${res.status})`);
  }
  const rows = (json.data?.net || []).filter((p) => p.tradingsymbol === tradingsymbol && p.exchange === exchange);
  return rows.find((p) => Number(p.quantity) !== 0) || null;
}

async function executeLiveExit(rule, reason, markPrice) {
  // Synchronous latch already set to EXITING by caller.
  persistRule(rule);
  notifyNow();

  try {
    const pos = await fetchNetPositionFor(rule.tradingsymbol, rule.exchange || "NFO");
    const netQty = Number(pos?.quantity) || 0;
    const expectedSign = rule.side === "SELL" ? -1 : 1;
    const matchingQty = netQty * expectedSign > 0 ? Math.abs(netQty) : 0;

    if (!(matchingQty > 0)) {
      rule.status = "CLOSED_EXTERNAL";
      rule.exitReason = reason;
      rule.note = "No open Kite position left to exit (already closed or entry unfilled)";
      persistRule(rule);
      syncSubscribedTokens();
      notifyNow();
      await telegram([
        `<b>ℹ️ AUTO-EXIT SKIPPED [${esc(reason)}]</b>`,
        `${esc(rule.tradingsymbol)} had 0 matching open qty on Kite — no opposite order sent.`,
      ]);
      return rule;
    }

    const exitSide = rule.side === "SELL" ? "BUY" : "SELL";
    const exitQty = Math.min(rule.quantity, matchingQty);
    let mark = Number(markPrice) || Number(pos.last_price) || Number(rule.lastLtp) || 0;
    if (!(mark > 0)) {
      const session = await getKiteSession();
      mark = Number((await fetchQuotes(session, [rule.instrumentKey]))[rule.instrumentKey]?.last_price) || 0;
    }
    if (!(mark > 0)) throw new Error(`No LTP available to price exit for ${rule.tradingsymbol}`);

    const limitPrice = exitSide === "SELL"
      ? Math.max(EXIT_PRICE_STEP, roundToStep(mark * (1 - EXIT_LIMIT_PCT / 100), EXIT_PRICE_STEP, false))
      : roundToStep(mark * (1 + EXIT_LIMIT_PCT / 100), EXIT_PRICE_STEP, true);

    const orderId = await submitKiteOrder({
      tradingsymbol: rule.tradingsymbol,
      exchange: rule.exchange || "NFO",
      product: pos.product || "MIS",
      side: exitSide,
      quantity: exitQty,
      limitPrice,
      tag: EXIT_TAG,
    });

    rule.status = (reason === "SL_HIT" || reason === "SL_EMERGENCY")
      ? "EXITED_SL"
      : reason === "TARGET_HIT"
        ? "EXITED_TARGET"
        : reason === "EOD_EXIT"
          ? "EXITED_EOD"
          : "EXITED_MANUAL";
    rule.exitOrderId = orderId;
    rule.exitReason = reason;
    rule.exitPrice = round2(mark);
    rule.exitLimitPrice = limitPrice;
    rule.exitedAtIst = istParts().hms;
    const avgEntry = Number(pos.average_price) > 0 ? Number(pos.average_price) : rule.entryPrice;
    if (avgEntry > 0) rule.entryPrice = round2(avgEntry);
    rule.live = computeRuleLivePnl(rule, mark);
    rule.note = `Exit #${orderId} (${exitSide} ${exitQty} @ LIMIT ₹${fmtNum(limitPrice, 2)})`;

    persistRule(rule);
    syncSubscribedTokens();
    notifyNow();
    setTimeout(() => { syncPositions(); }, 1500);

    const icon = reason === "TARGET_HIT" ? "💰" : reason === "SL_HIT" ? "🛡️" : "🏁";
    const estPnlStr = rule.live ? ` · Est. P&amp;L <b>${signedRupees(rule.live.grossPnl)}</b> (${rule.live.pnlPct >= 0 ? "+" : ""}${fmtNum(rule.live.pnlPct, 1)}%)` : "";
    await telegram([
      `<b>${icon} LIVE AUTO-EXIT [${esc(reason)}]: ${esc(rule.tradingsymbol)}</b>`,
      `${exitSide} ${exitQty} × ${esc(rule.tradingsymbol)} · LIMIT ₹${fmtNum(limitPrice, 2)} (mark ₹${fmtNum(mark, 2)}) | Order ID #${esc(orderId)}`,
      `Entry ₹${fmtNum(rule.entryPrice, 2)} → Mark ₹${fmtNum(mark, 2)}${estPnlStr}`,
    ]);
    return rule;
  } catch (err) {
    // Keep MONITORING_EXIT only if manual retry is possible? No: mark EXIT_FAILED so we never spam Kite in a tick loop!
    rule.status = "EXIT_FAILED";
    rule.exitReason = reason;
    rule.lastError = err.message;
    rule.note = `Exit failed on ${reason}: ${err.message} — close manually on Kite!`;
    persistRule(rule);
    syncSubscribedTokens();
    notifyNow();
    await telegram([
      `<b>🚨 LIVE AUTO-EXIT FAILED [${esc(reason)}]: ${esc(rule.tradingsymbol)}</b>`,
      esc(err.message),
      "Check Kite positions immediately and exit manually if still open.",
    ]);
    throw err;
  }
}

export async function exitConditionalPositionNow(id) {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new Error("Rule not found");
  if (rule.status !== "MONITORING_EXIT" && rule.status !== "EXIT_FAILED") {
    throw new Error(`Rule is not actively monitoring a live exit (status: ${rule.status})`);
  }
  rule.status = "EXITING";
  await executeLiveExit(rule, "MANUAL_EXIT", rule.lastLtp || 0);
  return getConditionalStatus();
}

/* ---------- Tick evaluation & fallback loop ---------- */

function evaluatePriceForRule(rule, ltp, now) {
  if (!(ltp > 0)) return false;
  rule.lastLtp = round2(ltp);
  rule.lastTickAtMs = Date.now();
  rule.lastTickIst = now.hms;

  if (rule.status === "ARMED") {
    if (now.dateIst !== rule.sessionDateIst) return true;
    if (now.weekend || now.minutes < ORDER_WINDOW_START_MINS || now.minutes >= ORDER_WINDOW_END_MINS) {
      if (rule.holdSinceMs) rule.holdSinceMs = null;
      return true;
    }
    const met = rule.operator === ">=" ? ltp >= rule.triggerPrice : ltp <= rule.triggerPrice;
    const holdSec = Number.isFinite(Number(rule.holdSeconds)) ? Math.max(0, Number(rule.holdSeconds)) : DEFAULT_HOLD_SECONDS;
    if (!met) {
      let changed = false;
      if (rule.holdSinceMs) {
        rule.holdSinceMs = null;
        rule.fakeoutsFiltered = (rule.fakeoutsFiltered || 0) + 1;
        changed = true;
      }
      if (rule.gapBlocked) {
        rule.gapBlocked = false;
        rule.note = null;
        changed = true;
      }
      if (changed) {
        persistRule(rule);
        notifyNow();
      }
      return true;
    }

    // Silent gap-chase guard: never chase a BUY >= breakout > +15% above trigger (or SELL <= > -15% below).
    const chaseCeil = round2(rule.triggerPrice * (1 + MAX_CHASE_GAP_PCT / 100));
    const chaseFloor = round2(rule.triggerPrice * (1 - MAX_CHASE_GAP_PCT / 100));
    const isGapChase = (rule.side === "BUY" && rule.operator === ">=" && ltp > chaseCeil)
      || (rule.side === "SELL" && rule.operator === "<=" && ltp < chaseFloor);
    if (isGapChase) {
      const gapPct = Math.round((Math.abs(ltp - rule.triggerPrice) / rule.triggerPrice) * 100);
      const needsSave = !rule.gapBlocked || Boolean(rule.holdSinceMs);
      rule.holdSinceMs = null;
      rule.gapBlocked = true;
      const resetWord = rule.operator === ">=" ? "below" : "above";
      rule.note = `⚠️ Gap ${rule.side === "BUY" ? "+" : "-"}${gapPct}% past trigger ₹${fmtNum(rule.triggerPrice, 1)} (max ${MAX_CHASE_GAP_PCT}%) — waiting for reset ${resetWord} ₹${fmtNum(rule.triggerPrice, 1)} & fresh reclaim`;
      if (needsSave) {
        persistRule(rule);
        notifyNow();
      }
      return true;
    }
    // Anti-falling-knife latch: once a >15% gap occurs, never trigger while falling back through [trigger, ±15%].
    // gapBlocked clears in `!met` only after price crosses back past triggerPrice so re-entry requires fresh momentum.
    if (rule.gapBlocked) {
      if (rule.holdSinceMs) {
        rule.holdSinceMs = null;
        persistRule(rule);
        notifyNow();
      }
      return true;
    }
    if (holdSec > 0) {
      const nowMs = Date.now();
      if (!rule.holdSinceMs) {
        rule.holdSinceMs = nowMs;
        notifyNow();
        return true;
      }
      if (nowMs - rule.holdSinceMs < holdSec * 1000) {
        return true;
      }
    }
    // Hold confirmed (or holdSec === 0): synchronous latch BEFORE async call so burst ticks can never double-fire.
    rule.holdSinceMs = null;
    rule.status = "TRIGGERING";
    triggerArmedRule(rule, ltp).catch((err) => {
      rule.status = "FAILED";
      rule.lastError = err.message;
      persistRule(rule);
      syncSubscribedTokens();
      notifyNow();
    });
    return true;
  }

  if (rule.status === "MONITORING_EXIT") {
    rule.live = computeRuleLivePnl(rule, ltp);
    if (now.weekend || now.minutes < ORDER_WINDOW_START_MINS || now.minutes > SESSION_END_MINS) {
      if (rule.slHoldSinceMs) rule.slHoldSinceMs = null;
      return true;
    }
    if (rule.entryPlacedAtMs && Date.now() - rule.entryPlacedAtMs < LIVE_EXIT_SETTLE_MS) return true;

    const isSell = rule.side === "SELL";
    const hitTarget = rule.target > 0 && (isSell ? ltp <= rule.target : ltp >= rule.target);
    const hitEod = now.minutes >= EOD_LIVE_EXIT_MINS;
    const hitSl = rule.stopLoss > 0 && (isSell ? ltp >= rule.stopLoss : ltp <= rule.stopLoss);
    const emergencyLevel = rule.stopLoss > 0
      ? (isSell ? rule.stopLoss * (1 + SL_EMERGENCY_BUFFER_PCT / 100) : rule.stopLoss * (1 - SL_EMERGENCY_BUFFER_PCT / 100))
      : 0;
    const hitEmergencySl = emergencyLevel > 0 && (isSell ? ltp >= emergencyLevel : ltp <= emergencyLevel);

    let reason = null;
    if (hitTarget) {
      reason = "TARGET_HIT";
    } else if (hitEod) {
      reason = "EOD_EXIT";
    } else if (hitEmergencySl) {
      // Flash crash beyond -10% emergency floor: bypass SL hold and exit immediately!
      reason = "SL_EMERGENCY";
    } else if (hitSl) {
      const slHoldSec = Number.isFinite(Number(rule.slHoldSeconds))
        ? Math.max(0, Number(rule.slHoldSeconds))
        : DEFAULT_SL_HOLD_SECONDS;
      if (slHoldSec > 0) {
        const nowMs = Date.now();
        if (!rule.slHoldSinceMs) {
          rule.slHoldSinceMs = nowMs;
          notifyNow();
          return true;
        }
        if (nowMs - rule.slHoldSinceMs < slHoldSec * 1000) {
          return true;
        }
      }
      reason = "SL_HIT";
    } else if (rule.slHoldSinceMs) {
      // Price snapped back above SL before slHoldSeconds elapsed: shakeout survived!
      rule.slHoldSinceMs = null;
      rule.slShakeoutsSurvived = (rule.slShakeoutsSurvived || 0) + 1;
      persistRule(rule);
      notifyNow();
      return true;
    }

    if (!reason) return true;

    // Synchronous latch BEFORE async Kite position check & exit order.
    rule.slHoldSinceMs = null;
    rule.status = "EXITING";
    executeLiveExit(rule, reason, ltp).catch((err) => {
      console.warn(`Live auto-exit error for ${rule.tradingsymbol}: ${err.message}`);
    });
    return true;
  }

  return false;
}

function onTicks(ticks) {
  const active = rules.filter((r) => r.status === "ARMED" || r.status === "MONITORING_EXIT");
  if (!active.length) return;
  const byToken = new Map();
  for (const r of active) {
    if (!r.instrumentToken) continue;
    if (!byToken.has(r.instrumentToken)) byToken.set(r.instrumentToken, []);
    byToken.get(r.instrumentToken).push(r);
  }
  const now = istParts();
  let changed = false;
  for (const t of ticks) {
    const list = byToken.get(Number(t.instrument_token));
    if (!list) continue;
    const price = Number(t.last_price);
    if (!(price > 0)) continue;
    for (const r of list) {
      if (evaluatePriceForRule(r, price, now)) changed = true;
    }
  }
  if (changed) maybeNotify();
}

function expireStaleRules(now) {
  let changed = false;
  for (const r of rules) {
    if (r.status === "ARMED") {
      const pastDate = now.dateIst > r.sessionDateIst;
      const pastCutoff = now.dateIst === r.sessionDateIst && !now.weekend && now.minutes >= ORDER_WINDOW_END_MINS;
      if (pastDate || pastCutoff) {
        r.status = "EXPIRED";
        r.note = `Expired at 15:15 IST (${r.sessionDateIst}) without triggering`;
        persistRule(r);
        changed = true;
      }
    } else if (r.status === "MONITORING_EXIT" && r.sessionDateIst && now.dateIst > r.sessionDateIst) {
      r.status = "CLOSED_EXTERNAL";
      r.note = "Prior session MIS exit watch ended";
      persistRule(r);
      changed = true;
    }
  }
  if (changed) {
    syncSubscribedTokens();
    notifyNow();
  }
}

async function fallbackPoll() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const now = istParts();
    expireStaleRules(now);

    const active = rules.filter((r) => r.status === "ARMED" || r.status === "MONITORING_EXIT");
    if (!active.length || !inMonitorWindow()) return;

    // Force EOD exit check for MONITORING_EXIT even if ticks stopped at 15:20.
    for (const r of active) {
      if (r.status === "MONITORING_EXIT" && now.minutes >= EOD_LIVE_EXIT_MINS) {
        r.status = "EXITING";
        executeLiveExit(r, "EOD_EXIT", r.lastLtp || 0).catch(() => {});
      }
    }

    const needQuote = active.filter((r) => {
      if (r.status !== "ARMED" && r.status !== "MONITORING_EXIT") return false;
      const holdSec = Number.isFinite(Number(r.holdSeconds)) ? Math.max(0, Number(r.holdSeconds)) : DEFAULT_HOLD_SECONDS;
      const holdReady = r.status === "ARMED" && r.holdSinceMs && holdSec > 0 && Date.now() - r.holdSinceMs >= holdSec * 1000;
      const slHoldSec = Number.isFinite(Number(r.slHoldSeconds)) ? Math.max(0, Number(r.slHoldSeconds)) : DEFAULT_SL_HOLD_SECONDS;
      const slHoldReady = r.status === "MONITORING_EXIT" && r.slHoldSinceMs && slHoldSec > 0 && Date.now() - r.slHoldSinceMs >= slHoldSec * 1000;
      return holdReady || slHoldReady || !isTickerConnected() || !r.lastTickAtMs || Date.now() - r.lastTickAtMs > STALE_TICK_MS;
    });
    if (!needQuote.length) {
      if (active.some((r) => (r.status === "ARMED" && r.holdSinceMs) || (r.status === "MONITORING_EXIT" && r.slHoldSinceMs))) maybeNotify();
      return;
    }

    const keys = [...new Set(needQuote.map((r) => r.instrumentKey))];
    const session = await getKiteSession();
    const quotes = await fetchQuotes(session, keys);
    let changed = false;
    for (const r of needQuote) {
      const price = Number(quotes[r.instrumentKey]?.last_price);
      if (price > 0 && evaluatePriceForRule(r, price, now)) changed = true;
    }
    if (changed) notifyNow();
  } catch (err) {
    console.warn(`Conditional fallback poll warning: ${err.message}`);
  } finally {
    pollBusy = false;
  }
}

/* ---------- Hooks from order-executor (CONFIRM mode & manual SL/Target) ---------- */

function onLiveConfirmed({ order, orderId, fillEstimate }) {
  const existing = order.conditionalRuleId ? rules.find((r) => r.id === order.conditionalRuleId) : null;
  if (existing) {
    existing.entryOrderId = orderId;
    existing.entryPrice = round2(fillEstimate || order.ltp);
    existing.entryPlacedAtMs = Date.now();
    existing.live = computeRuleLivePnl(existing, fillEstimate || order.ltp);
    if (existing.stopLoss || existing.target) {
      existing.status = "MONITORING_EXIT";
      existing.note = `Confirmed live entry #${orderId} · watching SL/Target`;
    } else {
      existing.status = "FILLED_LIVE";
      existing.note = `Confirmed live entry #${orderId}`;
    }
    persistRule(existing);
    syncSubscribedTokens();
    return;
  }

  // Also arm automatic exit monitoring if a manual LIVE order was placed with SL or Target!
  if (order.customStopLoss || order.customTarget) {
    const now = istParts();
    const rule = {
      id: `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      underlying: UNDERLYING,
      exchange: "NFO",
      side: order.side || "BUY",
      optionType: order.optionType,
      strike: order.strike,
      expiry: order.expiry,
      tradingsymbol: order.tradingsymbol,
      instrumentKey: order.instrumentKey,
      instrumentToken: Number(order.instrumentToken) || 0,
      lots: order.lots,
      lotSize: order.lotSize,
      tickSize: order.tickSize || 0.05,
      quantity: order.quantity,
      operator: "NOW",
      triggerPrice: round2(fillEstimate || order.ltp),
      holdSeconds: 0,
      holdSinceMs: null,
      fakeoutsFiltered: 0,
      slHoldSeconds: Number.isFinite(Number(order.slHoldSeconds)) ? Number(order.slHoldSeconds) : DEFAULT_SL_HOLD_SECONDS,
      slHoldSinceMs: null,
      slShakeoutsSurvived: 0,
      stopLoss: order.customStopLoss || null,
      target: order.customTarget || null,
      armedAtLtp: round2(order.ltp),
      lastLtp: round2(fillEstimate || order.ltp),
      lastTickAtMs: Date.now(),
      lastTickIst: now.hms,
      modeArmed: "LIVE",
      styleArmed: "MANUAL",
      sessionDateIst: now.dateIst,
      dateIst: now.dateIst,
      createdAtIst: now.hms,
      createdAt: new Date().toISOString(),
      source: "manual-live",
      status: "MONITORING_EXIT",
      note: `Manual live entry #${orderId} · watching SL/Target`,
      entryOrderId: orderId,
      entryPrice: round2(fillEstimate || order.ltp),
      entryPlacedAtMs: Date.now(),
      stagedOrderId: order.id,
      paperTradeId: null,
      exitOrderId: null,
      exitPrice: null,
      exitReason: null,
      lastError: null,
      live: computeRuleLivePnl({ side: order.side || "BUY", entryPrice: fillEstimate || order.ltp, quantity: order.quantity }, fillEstimate || order.ltp),
    };
    rules.unshift(rule);
    if (rules.length > MAX_RULES_IN_MEMORY) rules.length = MAX_RULES_IN_MEMORY;
    persistRule(rule);
    syncSubscribedTokens();
  }
}

function onStagedDismissed({ staged, reason, error }) {
  if (!staged?.conditionalRuleId) return;
  const rule = rules.find((r) => r.id === staged.conditionalRuleId);
  if (!rule || rule.status !== "STAGED") return;
  rule.status = reason === "EXPIRED" ? "EXPIRED" : reason === "FAILED" ? "FAILED" : "CANCELLED";
  rule.lastError = error || null;
  rule.note = reason === "EXPIRED"
    ? "Staged live order expired before confirm"
    : reason === "FAILED"
      ? `Live order rejected: ${error}`
      : "Staged live order discarded";
  persistRule(rule);
  syncSubscribedTokens();
}

/* ---------- Public status & startup ---------- */

export function getConditionalStatus() {
  const armedCount = rules.filter((r) => r.status === "ARMED").length;
  const monitoringCount = rules.filter((r) => r.status === "MONITORING_EXIT").length;
  return {
    underlying: UNDERLYING,
    maxArmed: MAX_ARMED_RULES,
    defaultHoldSeconds: DEFAULT_HOLD_SECONDS,
    defaultSlHoldSeconds: DEFAULT_SL_HOLD_SECONDS,
    slEmergencyBufferPct: SL_EMERGENCY_BUFFER_PCT,
    maxChaseGapPct: MAX_CHASE_GAP_PCT,
    armedCount,
    monitoringCount,
    eodExitIst: "15:20",
    nextSessionDateIst: nextSessionDateIst(),
    inOrderWindow: inOrderWindow(),
    rules: rules.slice(0, 25),
  };
}

export function startConditionalWatcher() {
  if (started) return;
  started = true;
  try {
    const loaded = loadConditionalOrders(MAX_RULES_IN_MEMORY);
    rules = loaded.map((r) => {
      // Recover safely if process restarted mid-transition: never re-fire blindly!
      if (r.status === "TRIGGERING") return { ...r, holdSinceMs: null, slHoldSinceMs: null, status: "FAILED", note: "Interrupted during restart — verify Kite before re-arming" };
      if (r.status === "EXITING") return { ...r, holdSinceMs: null, slHoldSinceMs: null, status: "EXIT_FAILED", note: "Interrupted during exit — verify Kite position" };
      return {
        ...r,
        holdSeconds: Number.isFinite(Number(r.holdSeconds)) ? Number(r.holdSeconds) : DEFAULT_HOLD_SECONDS,
        holdSinceMs: null,
        fakeoutsFiltered: Number(r.fakeoutsFiltered) || 0,
        slHoldSeconds: Number.isFinite(Number(r.slHoldSeconds)) ? Number(r.slHoldSeconds) : DEFAULT_SL_HOLD_SECONDS,
        slHoldSinceMs: null,
        slShakeoutsSurvived: Number(r.slShakeoutsSurvived) || 0,
      };
    });
    expireStaleRules(istParts());
  } catch (err) {
    console.warn(`Conditional orders load failed: ${err.message}`);
    rules = [];
  }
  setConditionalStatusProvider(getConditionalStatus);
  setConditionalHooks({ onLiveConfirmed, onStagedDismissed });
  syncSubscribedTokens();
  addTickListener(onTicks);
  setInterval(fallbackPoll, FALLBACK_POLL_MS);
}
