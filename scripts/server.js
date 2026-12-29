import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import dotenv from "dotenv";
import { FEED_PATH, ROOT } from "./feed-store.js";
import { runNightlyPrep } from "./nightly-prep.js";
import { runPreOpenMovers } from "./preopen-movers.js";
import { runPreOpenReview } from "./preopen-review.js";
import {
  ALERT_WINDOW_LABEL,
  isWithinAlertWindow,
  istTimeLabel,
  readIntradayHistory,
  runUpdateFeed,
} from "./update-feed.js";
import {
  addSseClient,
  getWatcherStatus,
  resetLevels,
  setEnabled,
  setLevels,
  startWsWatcher,
} from "./ws-watcher.js";
import {
  cancelStagedOrder,
  closePaperTradeNow,
  confirmStagedOrder,
  getExecutorStatus,
  getOptionChain,
  placeManualOrder,
  setExecutorSettings,
  setMode,
} from "./order-executor.js";
import { startPositionWatcher } from "./position-watcher.js";
import {
  armConditionalOrder,
  cancelConditionalOrder,
  clearConditionalHistory,
  exitConditionalPositionNow,
  getConditionalStatus,
  startConditionalWatcher,
  updateConditionalExitLevels,
} from "./conditional-orders.js";
import { getSignalPerformance, normalizeIndexFilter, signalCsvLines } from "./signal-tracker.js";
import { deleteJournal, getDb, getDbStats, listJournal, upsertJournal } from "./db.js";
import { simulateDay } from "./simulate-day.js";
import { addLadderSseClient, getLadderSnapshot, normalizeIndex, startOptionLadders } from "./option-ladder.js";
import { addNiftyStrikeSseClient, getNiftyStrikeSnapshot, normalizeSupportIndex, startNiftyStrikes } from "./nifty-strikes.js";
import { getAplusStocksData } from "./aplus-stocks.js";
import { predictNextDay } from "./predict-next-day.js";
import { getOptionsPredictorBacktest, getOptionsPredictorData, normalizeOptionIndex } from "./options-predictor.js";
import {
  closePredictorPaperTradeNow,
  getPaperTrackerReport,
  paperTradesCsvLines,
  sendDailyPaperSummary,
  startPaperTracker,
  syncTodayPaperSetups,
} from "./paper-tracker.js";

dotenv.config();

const PAGES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/watch": "watch.html",
  "/watch.html": "watch.html",
  "/performance": "performance.html",
  "/performance.html": "performance.html",
  "/simulator": "simulator.html",
  "/simulator.html": "simulator.html",
  "/nifty": "option-ladder.html",
  "/nifty.html": "option-ladder.html",
  "/banknifty": "option-ladder.html",
  "/banknifty.html": "option-ladder.html",
  "/sensex": "option-ladder.html",
  "/sensex.html": "option-ladder.html",
  "/predictor": "predictor.html",
  "/predictor.html": "predictor.html",
  "/options-predictor": "options-predictor.html",
  "/options-predictor.html": "options-predictor.html",
  "/support-strikes": "support-strikes.html",
  "/support-strikes.html": "support-strikes.html",
  "/nifty-strikes": "support-strikes.html",
  "/nifty-strikes.html": "support-strikes.html",
  "/aplus-stocks": "aplus-stocks.html",
  "/aplus-stocks.html": "aplus-stocks.html",
};
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY_BYTES = 10 * 1024;

// Both jobs rewrite market-feed.json, so they run one at a time; repeat calls join the in-flight run.
const inFlight = new Map();
let jobQueue = Promise.resolve();

function readFeedFromDisk() {
  try {
    if (!fs.existsSync(FEED_PATH)) return { updatedAt: null, news: [], events: [] };
    return JSON.parse(fs.readFileSync(FEED_PATH, "utf8"));
  } catch {
    return { updatedAt: null, news: [], events: [] };
  }
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-trigger-secret",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function authorized(req) {
  const secret = process.env.TRIGGER_SECRET;
  return Boolean(secret) && req.headers["x-trigger-secret"] === secret;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function runJob(name, job) {
  if (inFlight.has(name)) return inFlight.get(name);
  const run = jobQueue
    .catch(() => {})
    .then(job)
    .then(({ result }) => result)
    .finally(() => inFlight.delete(name));
  jobQueue = run;
  inFlight.set(name, run);
  return run;
}

const JOBS = {
  "/trigger": ({ force }) => (!force && !isWithinAlertWindow()
    ? Promise.resolve({ skipped: true, reason: `Outside ${ALERT_WINDOW_LABEL} alert window (${istTimeLabel()})` })
    : runJob("update-feed", () => runUpdateFeed({ dryRun: false, force }))),
  "/nightly-prep": () => runJob("nightly-prep", () => runNightlyPrep({ dryRun: false })),
  "/preopen-movers": ({ force }) => runJob("preopen-movers", () => runPreOpenMovers({ dryRun: false, force })),
  "/preopen-review": ({ force }) => runJob("preopen-review", () => runPreOpenReview({ dryRun: false, force })),
};

const WATCHER_ACTIONS = {
  "/ws-watcher/levels": (body) => setLevels(body),
  "/ws-watcher/levels/reset": () => resetLevels(),
  "/ws-watcher/enabled": (body) => setEnabled(body.enabled),
  "/orders/mode": (body) => { setMode(body.mode, body.confirm, body.executionStyle); return getWatcherStatus(); },
  "/orders/settings": (body) => { setExecutorSettings(body); return getWatcherStatus(); },
  "/orders/confirm": async (body) => { await confirmStagedOrder(body.id); return getWatcherStatus(); },
  "/orders/cancel": () => { cancelStagedOrder(); return getWatcherStatus(); },
  "/orders/close-paper": async () => { await closePaperTradeNow(); return getWatcherStatus(); },
  "/orders/manual": async (body) => { await placeManualOrder(body); return getWatcherStatus(); },
  "/orders/conditional/arm": async (body) => { await armConditionalOrder(body); return getWatcherStatus(); },
  "/orders/conditional/cancel": (body) => { cancelConditionalOrder(body.id); return getWatcherStatus(); },
  "/orders/conditional/clear": (body) => { clearConditionalHistory(body.id || null); return getWatcherStatus(); },
  "/orders/conditional/update": (body) => { updateConditionalExitLevels(body.id, body); return getWatcherStatus(); },
  "/orders/conditional/exit": async (body) => { await exitConditionalPositionNow(body.id); return getWatcherStatus(); },
  "/paper-trades/sync": async (body) => syncTodayPaperSetups({ force: Boolean(body?.force), notify: body?.notify !== false }),
  "/paper-trades/summary": async (body) => sendDailyPaperSummary({ date: body?.date || null, force: Boolean(body?.force) }),
  "/paper-trades/close": (body) => closePredictorPaperTradeNow(body?.id),
};

// Spot for the option picker: the live tick when present, otherwise the last feed spot.
function currentNiftySpot() {
  const live = Number(getWatcherStatus().liveTicks?.nifty?.lastPrice);
  if (live > 0) return live;
  return Number(readFeedFromDisk().fnoAlert?.nifty?.spot) || 0;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    send(res, 204, "");
    return;
  }

  if (req.method === "GET" && PAGES[url.pathname]) {
    try {
      const html = fs.readFileSync(path.join(ROOT, PAGES[url.pathname]), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(html);
    } catch {
      send(res, 500, { ok: false, error: `${PAGES[url.pathname]} unavailable` });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && url.pathname === "/market-feed.json") {
    send(res, 200, readFeedFromDisk());
    return;
  }

  if (req.method === "GET" && url.pathname === "/ws-watcher/status") {
    send(res, 200, getWatcherStatus());
    return;
  }

  if (req.method === "GET" && url.pathname === "/orders/status") {
    send(res, 200, getExecutorStatus());
    return;
  }

  if (req.method === "GET" && url.pathname === "/orders/conditional") {
    send(res, 200, getConditionalStatus());
    return;
  }

  if (req.method === "GET" && url.pathname === "/paper-trades") {
    const q = url.searchParams;
    const date = q.get("date") || null;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      send(res, 400, { ok: false, error: "date must be YYYY-MM-DD" });
      return;
    }
    const index = q.get("index") ? normalizeOptionIndex(q.get("index")) : null;
    if (q.get("index") && !index) {
      send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY or SENSEX" });
      return;
    }
    const strategy = q.get("strategy") ? q.get("strategy").toUpperCase() : null;
    if (strategy && strategy !== "BASE" && strategy !== "OI") {
      send(res, 400, { ok: false, error: "strategy must be BASE or OI" });
      return;
    }
    if ((q.get("format") || "").toLowerCase() === "csv") {
      const stamp = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="paper-trades-${stamp}.csv"`,
        "Cache-Control": "no-store",
      });
      for (const line of paperTradesCsvLines({ date, index, strategy })) res.write(line);
      res.end();
      return;
    }
    const status = q.get("status") || null;
    const limit = Math.min(Math.max(Number(q.get("limit")) || 250, 1), 5000);
    send(res, 200, getPaperTrackerReport({ date, index, status, strategy, limit }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/signal-performance") {
    const q = url.searchParams;
    const filters = {};
    if (q.get("index")) {
      filters.index = normalizeIndexFilter(q.get("index"));
      if (!filters.index) {
        send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY, or SENSEX" });
        return;
      }
    }
    for (const key of ["from", "to"]) {
      const v = q.get(key);
      if (!v) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
        send(res, 400, { ok: false, error: `${key} must be YYYY-MM-DD` });
        return;
      }
      filters[key] = v;
    }
    const status = String(q.get("status") || "").toUpperCase();
    if (status === "OPEN" || status === "CLOSED") filters.status = status;

    if (q.get("format") === "csv") {
      const stamp = [filters.index?.replace(" ", ""), filters.from, filters.to].filter(Boolean).join("_") || "all";
      res.writeHead(200, {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="bias-signals-${stamp}.csv"`,
        "Cache-Control": "no-store",
      });
      for (const line of signalCsvLines(filters)) res.write(line);
      res.end();
      return;
    }

    const limit = Math.min(Math.max(Number(q.get("limit")) || 50, 1), 5000);
    send(res, 200, getSignalPerformance({ limit, ...filters }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/simulate") {
    const q = url.searchParams;
    try {
      const result = await simulateDay({
        date: q.get("date") || undefined,
        index: q.get("index") || "ALL",
        minStrength: q.get("minStrength") ?? 3,
        slPts: q.get("slPts") ?? undefined,
        slMultiplier: q.get("slMultiplier") ?? undefined,
        trailPts: q.get("trailPts") ?? undefined,
      });
      send(res, result.ok ? 200 : 400, result);
    } catch (err) {
      send(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/db/stats") {
    const stats = getDbStats();
    send(res, stats.ok ? 200 : 503, stats);
    return;
  }

  if (url.pathname === "/journal" && (req.method === "GET" || req.method === "POST")) {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (body.deleteId) {
          if (deleteJournal(body.deleteId) === null) throw new Error("SQLite unavailable");
        } else {
          const entry = body.entry || body;
          if (!entry.id || !/^\d{4}-\d{2}-\d{2}$/.test(String(entry.date || ""))) {
            send(res, 400, { ok: false, error: "entry needs an id and a YYYY-MM-DD date" });
            return;
          }
          if (!upsertJournal(entry)) throw new Error("SQLite unavailable");
        }
      }
      const entries = listJournal();
      if (!entries) throw new Error("SQLite unavailable");
      send(res, 200, { ok: true, entries });
    } catch (err) {
      send(res, err.message === "SQLite unavailable" ? 503 : 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/orders/chain") {
    try {
      send(res, 200, await getOptionChain(currentNiftySpot()));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/intraday-history") {
    const date = url.searchParams.get("date");
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      send(res, 400, { ok: false, error: "date must be YYYY-MM-DD" });
      return;
    }
    const entries = await readIntradayHistory({ date });
    send(res, 200, { ok: true, date: date || null, count: entries.length, entries });
    return;
  }

  if (req.method === "GET" && url.pathname === "/ws-watcher/stream") {
    addSseClient(req, res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/predict-next-day") {
    try {
      send(res, 200, await predictNextDay({ refresh: url.searchParams.get("refresh") === "1" }));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/options-predictor/data") {
    const index = normalizeOptionIndex(url.searchParams.get("index") || "NIFTY");
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY or SENSEX" });
      return;
    }
    const date = url.searchParams.get("date") || null;
    if (date && date !== "live" && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      send(res, 400, { ok: false, error: "date must be YYYY-MM-DD or live" });
      return;
    }
    try {
      send(res, 200, await getOptionsPredictorData({
        index,
        date: date === "live" ? null : date,
        refresh: url.searchParams.get("refresh") === "1",
      }));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/options-predictor/backtest") {
    const index = normalizeOptionIndex(url.searchParams.get("index") || "NIFTY");
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY or SENSEX" });
      return;
    }
    try {
      send(res, 200, await getOptionsPredictorBacktest({ index, refresh: url.searchParams.get("refresh") === "1" }));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/aplus-stocks/data") {
    try {
      send(res, 200, await getAplusStocksData({
        auditDate: url.searchParams.get("auditDate"),
        refresh: url.searchParams.get("refresh") === "1",
        backfill: url.searchParams.get("backfill") === "1",
      }));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/nifty-strikes/data") {
    const index = normalizeSupportIndex(url.searchParams.get("index"));
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY or SENSEX" });
      return;
    }
    try {
      send(res, 200, await getNiftyStrikeSnapshot(index));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/nifty-strikes/stream") {
    const index = normalizeSupportIndex(url.searchParams.get("index"));
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY or SENSEX" });
      return;
    }
    addNiftyStrikeSseClient(req, res, index);
    return;
  }

  if (req.method === "GET" && (url.pathname === "/ticker/snapshot" || url.pathname === "/sensex/snapshot")) {
    const index = url.pathname === "/sensex/snapshot" ? "SENSEX" : normalizeIndex(url.searchParams.get("index"));
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY or SENSEX" });
      return;
    }
    try {
      send(res, 200, await getLadderSnapshot(index));
    } catch (err) {
      send(res, 503, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && (url.pathname === "/ticker/stream" || url.pathname === "/sensex/stream")) {
    const index = url.pathname === "/sensex/stream" ? "SENSEX" : normalizeIndex(url.searchParams.get("index"));
    if (!index) {
      send(res, 400, { ok: false, error: "index must be NIFTY, BANKNIFTY or SENSEX" });
      return;
    }
    addLadderSseClient(index, req, res);
    return;
  }

  if (req.method === "POST" && (JOBS[url.pathname] || WATCHER_ACTIONS[url.pathname])) {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      if (WATCHER_ACTIONS[url.pathname]) {
        const status = await WATCHER_ACTIONS[url.pathname](await readJsonBody(req));
        send(res, 200, { ok: true, status });
        return;
      }
      const result = await JOBS[url.pathname]({ force: url.searchParams.get("force") === "1" });
      send(res, 200, { ok: true, result });
    } catch (err) {
      send(res, WATCHER_ACTIONS[url.pathname] ? 400 : 500, { ok: false, error: err.message });
    }
    return;
  }

  send(res, 404, { ok: false, error: "not found" });
});

server.listen(PORT, () => {
  console.log(`opening-bias-log server listening on ${PORT}`);
  getDb();
  startWsWatcher();
  startPositionWatcher();
  startConditionalWatcher();
  startPaperTracker();
  startOptionLadders();
  startNiftyStrikes();
});
