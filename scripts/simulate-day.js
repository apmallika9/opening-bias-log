// Replays one IST day of stored intraday bars through the ENTRY -> CONTINUE HOLDING -> EXIT state machine,
// entirely in memory (live bias_signals rows are never touched).
//
//   npm run simulate -- --date=2026-12-24 --index=ALL --minStrength=3
//
// Bar sources, in order: SQLite intraday_snapshots, intraday-history.json, oi-history-<date>.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT } from "./feed-store.js";
import { fmtStrike } from "./format.js";
import { istDateString } from "./kite-auth.js";
import { readSnapshotRowsForDate } from "./db.js";
import {
  MILESTONE_THRESHOLDS,
  SCALP_THRESHOLDS,
  formatContinueLine,
  formatEntryLine,
  formatExitLine,
} from "./signal-tracker.js";
import { INDEX_CONFIG } from "./update-feed.js";

const DATA_DIR = "/data";
const SESSION_START_MINS = 9 * 60 + 15;
const SESSION_END_MINS = 15 * 60 + 30;
const EOD_MINS = 15 * 60 + 25;
const OI_HISTORY_NEAR_WINDOW = 250;

const INDICES = [
  { key: "nifty", label: "NIFTY", cfg: "NIFTY" },
  { key: "banknifty", label: "BANK NIFTY", cfg: "BANKNIFTY" },
  { key: "sensex", label: "SENSEX", cfg: "SENSEX" },
];

const round1 = (v) => Math.round(v * 10) / 10;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

// Accepts "24 Dec 2026, 01:05 pm IST", "01:05 pm", "13:05" and "09:15". Old "00:46 pm" labels read as 12:46.
export function parseTimeMinutes(label) {
  const m = String(label || "").match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  return h * 60 + min;
}

export function resolveIndices(value) {
  const key = String(value || "ALL").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!key || key === "all") return INDICES;
  const hit = INDICES.find((ix) => ix.key === key);
  return hit ? [hit] : null;
}

/* ---------- Bar loading ---------- */

function snapshotIndex(rec) {
  if (!rec) return null;
  return {
    spot: num(rec.spot),
    bull: Number(rec.score?.bull) || 0,
    bear: Number(rec.score?.bear) || 0,
    pinning: Boolean(rec.edges?.pinning),
    storedSide: rec.bias || null,
    suggestedStrike: rec.suggestedStrike || null,
    suggestedPremium: num(rec.suggestedPremium),
    nearR: num(rec.nearR),
    nearS: num(rec.nearS),
    entryTrigger: num(rec.entryTrigger),
    hardStopLoss: num(rec.hardStopLoss),
    premium: null,
  };
}

function barsFromSnapshots(entries) {
  const seen = new Set();
  return entries
    .map((e, order) => ({ e, order, minute: parseTimeMinutes(e?.timestampIst) }))
    .filter(({ minute }) => minute !== null && minute >= SESSION_START_MINS && minute <= SESSION_END_MINS)
    .sort((a, b) => a.minute - b.minute || a.order - b.order)
    .filter(({ minute }) => (seen.has(minute) ? false : seen.add(minute)))
    .map(({ e, minute }) => ({
      minute,
      timeIst: hhmm(minute),
      indices: Object.fromEntries(INDICES.map((ix) => [ix.label, snapshotIndex(e[ix.key])])),
    }));
}

// oi-history files hold NIFTY 5-min OHLC + option-chain OI only, with no 4-group scores. Strength is a proxy from
// four groups the file can support: OI flow, PCR trend, futures vs VWAP with basis, and spot momentum.
function barsFromOiHistory(payload) {
  const bars = Array.isArray(payload?.bars) ? payload.bars : [];
  let cumPv = 0;
  let cumVol = 0;
  let prev = null;
  const out = [];
  for (const b of bars) {
    const minute = parseTimeMinutes(b.timeIst);
    const spot = num(b.spot?.close);
    if (minute === null || !spot || minute < SESSION_START_MINS || minute > SESSION_END_MINS) continue;
    const fut = b.futures;
    let vwap = null;
    if (fut?.volume > 0) {
      cumPv += ((fut.high + fut.low + fut.close) / 3) * fut.volume;
      cumVol += fut.volume;
      vwap = cumPv / cumVol;
    }
    const basis = fut?.close ? fut.close - spot : null;
    const groups = { oiFlow: 0, pcr: 0, futures: 0, momentum: 0 };
    if (prev) {
      const dPut = (b.totalPutOi || 0) - (prev.totalPutOi || 0);
      const dCall = (b.totalCallOi || 0) - (prev.totalCallOi || 0);
      if (dPut > dCall && dPut > 0) groups.oiFlow = 1;
      else if (dCall > dPut && dCall > 0) groups.oiFlow = -1;
      if (b.pcr != null && prev.pcr != null) {
        if (b.pcr > prev.pcr && b.pcr >= 1) groups.pcr = 1;
        else if (b.pcr < prev.pcr && b.pcr < 1) groups.pcr = -1;
      }
      if (vwap && basis !== null && prev.basis !== null) {
        if (fut.close > vwap && basis > prev.basis) groups.futures = 1;
        else if (fut.close < vwap && basis < prev.basis) groups.futures = -1;
      }
      if (spot > b.spot.open && spot > prev.spot) groups.momentum = 1;
      else if (spot < b.spot.open && spot < prev.spot) groups.momentum = -1;
    }
    const strikes = b.strikes || {};
    let nearR = null;
    let nearS = null;
    let maxCe = -1;
    let maxPe = -1;
    for (const [k, v] of Object.entries(strikes)) {
      const strike = Number(k);
      if (strike >= spot && strike - spot <= OI_HISTORY_NEAR_WINDOW && (v?.ce?.oi ?? -1) > maxCe) { maxCe = v.ce.oi; nearR = strike; }
      if (strike <= spot && spot - strike <= OI_HISTORY_NEAR_WINDOW && (v?.pe?.oi ?? -1) > maxPe) { maxPe = v.pe.oi; nearS = strike; }
    }
    const votes = Object.values(groups);
    out.push({
      minute,
      timeIst: hhmm(minute),
      indices: {
        NIFTY: {
          spot,
          bull: votes.filter((v) => v === 1).length,
          bear: votes.filter((v) => v === -1).length,
          pinning: false,
          storedSide: null,
          suggestedStrike: null,
          suggestedPremium: null,
          nearR,
          nearS,
          entryTrigger: null,
          hardStopLoss: null,
          premium: (strike, side) => num(strikes[String(strike)]?.[side === "CE" ? "ce" : "pe"]?.close),
        },
      },
    });
    prev = { totalPutOi: b.totalPutOi, totalCallOi: b.totalCallOi, pcr: b.pcr, basis, spot };
  }
  return out;
}

function readJson(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  } catch (err) {
    console.warn(`Could not read ${file}: ${err.message}`);
    return null;
  }
}

export function loadDayBars(dateIst) {
  let rows = null;
  try {
    rows = readSnapshotRowsForDate(dateIst);
  } catch (err) {
    console.warn(`SQLite snapshot read failed: ${err.message}`);
  }
  if (rows?.length) {
    const entries = rows.map((r) => ({ ...(r.payload || {}), timestampIst: r.payload?.timestampIst || r.timeIst }));
    return { source: "sqlite", bars: barsFromSnapshots(entries) };
  }

  for (const file of [path.join(ROOT, "intraday-history.json"), path.join(DATA_DIR, "intraday-history.json")]) {
    const entries = (readJson(file)?.entries || []).filter((e) => e?.dateIst === dateIst);
    if (entries.length) return { source: "intraday-history.json", bars: barsFromSnapshots(entries) };
  }

  for (const file of [path.join(DATA_DIR, `oi-history-${dateIst}.json`), path.join(ROOT, `oi-history-${dateIst}.json`)]) {
    const payload = readJson(file);
    if (payload?.bars?.length) {
      return {
        source: `oi-history-${dateIst}.json`,
        note: "NIFTY only; strength is a proxy (OI flow, PCR trend, futures vs VWAP, momentum), not the live 4-group score.",
        bars: barsFromOiHistory(payload),
      };
    }
  }
  return { source: "none", bars: [] };
}

/* ---------- State machine ---------- */

function sideFor(d, minStrength) {
  if (d.pinning) return "NEUTRAL";
  if (d.bull >= minStrength && d.bull > d.bear) return "CE";
  if (d.bear >= minStrength && d.bear > d.bull) return "PE";
  return "NEUTRAL";
}

const strikeNumber = (strike) => Number(String(strike).replace(/,/g, "").match(/\d+/)?.[0]);
const strengthOf = (bias, d) => (bias === "CE" ? d?.bull : d?.bear) ?? 0;
const pointsFor = (bias, from, to) => round1(bias === "CE" ? to - from : from - to);
const slBreached = (bias, sl, spot) => Boolean(sl) && (bias === "CE" ? spot < sl : spot > sl);

// Prefers the levels stored with the snapshot; older snapshots fall back to the live formula on the stored walls.
function planFor(d, side, ix) {
  const cfg = INDEX_CONFIG[ix.cfg];
  const stored = d.storedSide === side;
  const step = cfg.strikeStep;
  const strikeNum = side === "CE" ? Math.floor(d.spot / step) * step : Math.ceil(d.spot / step) * step;
  const strike = stored && d.suggestedStrike ? d.suggestedStrike : `${fmtStrike(strikeNum)} ${side}`;

  let entryTrigger = stored ? d.entryTrigger : null;
  let hardStopLoss = stored ? d.hardStopLoss : null;
  let levelsSource = "stored";
  if (!hardStopLoss) {
    const buf = cfg.entryBuffer || 0;
    levelsSource = "walls";
    if (side === "CE") {
      entryTrigger = d.nearR ? d.nearR + buf : null;
      hardStopLoss = entryTrigger ? entryTrigger - cfg.slOffset : d.nearS;
    } else {
      entryTrigger = d.nearS ? d.nearS - buf : null;
      hardStopLoss = entryTrigger ? entryTrigger + cfg.slOffset : d.nearR;
    }
    if (!hardStopLoss) levelsSource = "none";
  }

  let optionPrice = null;
  if (d.premium) optionPrice = d.premium(strikeNumber(strike), side);
  else if (stored && d.suggestedStrike === strike) optionPrice = d.suggestedPremium;
  return { strike, entryTrigger: entryTrigger ?? null, hardStopLoss: hardStopLoss ?? null, levelsSource, optionPrice };
}

// Option price for an open trade's strike on this bar (oi-history: any strike; snapshots: only while still suggested).
function optionPriceFor(trade, d) {
  if (d.premium) return d.premium(strikeNumber(trade.strike), trade.bias);
  if (d.storedSide === trade.bias && d.suggestedStrike === trade.strike) return d.suggestedPremium;
  return null;
}

export function replayBars(bars, { indices = INDICES, minStrength = 3 } = {}) {
  const events = [];
  const trades = [];
  const open = {};
  const lastIdx = bars.length - 1;

  const closeTrade = (ix, t, bar, spot, reason, d) => {
    const exitOpt = (d ? optionPriceFor(t, d) : null) ?? t.lastOptionPrice;
    Object.assign(t, {
      status: "CLOSED",
      exitTimeIst: bar.timeIst,
      exitSpot: round1(spot),
      exitReason: reason,
      exitStrength: strengthOf(t.bias, d),
      exitOptionPrice: exitOpt ?? null,
      capturedIndexPts: pointsFor(t.bias, t.entrySpot, round1(spot)),
      peakIndexPts: pointsFor(t.bias, t.entrySpot, t.bestSpot),
      capturedOptionPts: t.entryOptionPrice && exitOpt ? round1(exitOpt - t.entryOptionPrice) : null,
    });
    t.hitScalpTarget = t.peakIndexPts >= (SCALP_THRESHOLDS[ix.label] || 25);
    delete open[ix.label];
    events.push({
      timeIst: bar.timeIst,
      type: "EXIT",
      index: ix.label,
      bias: t.bias,
      strength: t.exitStrength,
      spot: t.exitSpot,
      reason,
      capturedIndexPts: t.capturedIndexPts,
      peakIndexPts: t.peakIndexPts,
      line: formatExitLine({ index: ix.label, prevBias: t.bias, strength: t.exitStrength, reason, capturedPts: t.capturedIndexPts }),
    });
  };

  bars.forEach((bar, i) => {
    const eod = bar.minute >= EOD_MINS || i === lastIdx;
    for (const ix of indices) {
      const d = bar.indices[ix.label];
      const t = open[ix.label];
      const spot = d?.spot;

      if (!spot) {
        // Missing data never moves a trade, except the final close at the last known spot.
        if (t && eod) closeTrade(ix, t, bar, t.lastSpot, "EOD_SESSION_CLOSE", null);
        continue;
      }

      if (t) {
        t.lastSpot = spot;
        if (t.bias === "CE" ? spot > t.bestSpot : spot < t.bestSpot) t.bestSpot = round1(spot);
        const opt = optionPriceFor(t, d);
        if (opt) t.lastOptionPrice = opt;

        const side = sideFor(d, minStrength);
        const strength = strengthOf(t.bias, d);
        let reason = null;
        if (slBreached(t.bias, t.hardStopLoss, spot)) reason = "HARD_SL_BREACHED";
        else if (side !== "NEUTRAL" && side !== t.bias) reason = "TREND_REVERSAL";
        else if (strength < minStrength) reason = "TREND_WEAKENED_NEUTRAL";
        else if (eod) reason = "EOD_SESSION_CLOSE";

        if (reason) {
          closeTrade(ix, t, bar, spot, reason, d);
          // A reversal may open the new side on this bar; a stop-out or the close may not.
          if (reason !== "TREND_REVERSAL") continue;
        } else {
          const live = pointsFor(t.bias, t.entrySpot, spot);
          const { breakevenPts, targetPts } = MILESTONE_THRESHOLDS[ix.label] || MILESTONE_THRESHOLDS.NIFTY;
          for (const [key, pts] of [["breakeven", breakevenPts], ["target", targetPts]]) {
            if (t.milestones.some((m) => m.key === key) || live < pts) continue;
            t.milestones.push({ key, thresholdPts: pts, timeIst: bar.timeIst, livePts: live });
            events.push({
              timeIst: bar.timeIst,
              type: "CONTINUE_HOLDING",
              index: ix.label,
              bias: t.bias,
              strength,
              spot: round1(spot),
              milestone: `+${pts}`,
              livePts: live,
              line: formatContinueLine({ index: ix.label, bias: t.bias, strength, livePts: live }),
            });
          }
          continue;
        }
      }

      if (eod) continue;
      const side = sideFor(d, minStrength);
      if (side === "NEUTRAL") continue;
      const plan = planFor(d, side, ix);
      // Same guard as live: never open a trade that is already beyond its own stop.
      if (slBreached(side, plan.hardStopLoss, spot)) continue;
      const strength = strengthOf(side, d);
      const trade = {
        index: ix.label,
        bias: side,
        status: "OPEN",
        strike: plan.strike,
        entryTimeIst: bar.timeIst,
        entrySpot: round1(spot),
        entryStrength: strength,
        entryTrigger: plan.entryTrigger,
        hardStopLoss: plan.hardStopLoss,
        levelsSource: plan.levelsSource,
        entryOptionPrice: plan.optionPrice ?? null,
        bestSpot: round1(spot),
        lastSpot: spot,
        lastOptionPrice: plan.optionPrice ?? null,
        milestones: [],
      };
      open[ix.label] = trade;
      trades.push(trade);
      events.push({
        timeIst: bar.timeIst,
        type: "ENTRY",
        index: ix.label,
        bias: side,
        strength,
        spot: trade.entrySpot,
        strike: trade.strike,
        hardStopLoss: trade.hardStopLoss,
        line: formatEntryLine({ index: ix.label, bias: side, strike: trade.strike, strength }),
      });
    }
  });

  for (const t of trades) {
    delete t.lastSpot;
    delete t.lastOptionPrice;
  }
  return { events, trades };
}

export function summarizeTrades(trades) {
  const closed = trades.filter((t) => t.status === "CLOSED");
  const wins = closed.filter((t) => t.capturedIndexPts > 0).length;
  const sum = (list, key) => round1(list.reduce((acc, t) => acc + (Number(t[key]) || 0), 0));
  const withOpt = closed.filter((t) => t.capturedOptionPts !== null);
  const exitReasons = {};
  for (const t of closed) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
  return {
    totalTrades: trades.length,
    closedTrades: closed.length,
    wins,
    losses: closed.length - wins,
    winRatePct: closed.length ? round1((wins / closed.length) * 100) : 0,
    netIndexPts: sum(closed, "capturedIndexPts"),
    totalPeakPts: sum(closed, "peakIndexPts"),
    netOptionPts: withOpt.length ? sum(withOpt, "capturedOptionPts") : null,
    optionPricedTrades: withOpt.length,
    scalpHits: closed.filter((t) => t.hitScalpTarget).length,
    exitReasons,
  };
}

export function simulateDay({ date, index = "ALL", minStrength = 3 } = {}) {
  const dateIst = date || istDateString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIst)) return { ok: false, error: "date must be YYYY-MM-DD" };
  const indices = resolveIndices(index);
  if (!indices) return { ok: false, error: "index must be NIFTY, BANKNIFTY, SENSEX, or ALL" };
  const min = Number(minStrength);
  if (!Number.isInteger(min) || min < 1 || min > 4) return { ok: false, error: "minStrength must be an integer 1-4" };

  const { source, note, bars } = loadDayBars(dateIst);
  const { events, trades } = replayBars(bars, { indices, minStrength: min });
  const byIndex = Object.fromEntries(indices.map((ix) => [ix.label, summarizeTrades(trades.filter((t) => t.index === ix.label))]));
  return {
    ok: true,
    date: dateIst,
    source,
    note: note || null,
    minStrength: min,
    indices: indices.map((ix) => ix.label),
    barCount: bars.length,
    firstBarIst: bars[0]?.timeIst || null,
    lastBarIst: bars[bars.length - 1]?.timeIst || null,
    events,
    trades,
    summary: summarizeTrades(trades),
    byIndex,
  };
}

/* ---------- CLI ---------- */

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([A-Za-z]+)(?:=(.*))?$/);
    if (!m) continue;
    opts[m[1]] = m[2] !== undefined ? m[2] : argv[i + 1]?.startsWith("--") ? "" : argv[++i];
  }
  return opts;
}

const signedPts = (v) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v}`);

function printTable(rows, columns) {
  const widths = columns.map(([label, get]) => Math.max(label.length, ...rows.map((r) => String(get(r)).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ");
  console.log(line(columns.map(([label]) => label)));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(columns.map(([, get]) => get(r))));
}

function printReport(r) {
  console.log(`\nSimulated day ${r.date} · ${r.indices.join(", ")} · minStrength ${r.minStrength}/4`);
  console.log(`Source: ${r.source} · ${r.barCount} bars${r.barCount ? ` (${r.firstBarIst}–${r.lastBarIst} IST)` : ""}`);
  if (r.note) console.log(`Note: ${r.note}`);
  if (!r.barCount) {
    console.log("No intraday bars stored for this date.");
    return;
  }

  console.log("\nTimeline");
  if (!r.events.length) console.log("  (no ENTRY / CONTINUE HOLDING / EXIT events)");
  for (const e of r.events) console.log(`  ${e.timeIst}  ${e.line}`);

  if (r.trades.length) {
    console.log("\nTrades");
    printTable(r.trades, [
      ["Index", (t) => t.index],
      ["Bias", (t) => t.bias],
      ["Strike", (t) => t.strike],
      ["Entry", (t) => `${t.entryTimeIst} @ ${t.entrySpot}`],
      ["Stop", (t) => (t.hardStopLoss ? `${t.hardStopLoss} (${t.levelsSource})` : "—")],
      ["Exit", (t) => `${t.exitTimeIst} @ ${t.exitSpot}`],
      ["Reason", (t) => t.exitReason],
      ["Captured", (t) => signedPts(t.capturedIndexPts)],
      ["Peak", (t) => signedPts(t.peakIndexPts)],
      ["Opt Pts", (t) => signedPts(t.capturedOptionPts)],
      ["Scalp", (t) => (t.hitScalpTarget ? "yes" : "no")],
    ]);
  }

  const s = r.summary;
  console.log("\nSummary");
  printTable([
    ...Object.entries(r.byIndex).filter(([, v]) => v.totalTrades).map(([index, v]) => ({ index, ...v })),
    { index: "ALL", ...s },
  ], [
    ["Index", (x) => x.index],
    ["Total Trades", (x) => x.totalTrades],
    ["Win Rate %", (x) => x.winRatePct],
    ["Net Index Points Secured", (x) => signedPts(x.netIndexPts)],
    ["Total Peak Points Available", (x) => signedPts(x.totalPeakPts)],
    ["Scalp Hits", (x) => x.scalpHits],
  ]);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  const result = simulateDay({ date: args.date, index: args.index || "ALL", minStrength: args.minStrength ?? 3 });
  if (!result.ok) {
    console.error(result.error);
    process.exit(1);
  }
  if ("json" in args) console.log(JSON.stringify(result, null, 2));
  else printReport(result);
}
