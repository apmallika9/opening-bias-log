import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ROOT } from "./feed-store.js";

const DATA_DIR = "/data";
const DB_FILE = "trading.db";
const SNAPSHOT_KEEP_DAYS = 30;
const require = createRequire(import.meta.url);

export const DB_PATH = fs.existsSync(DATA_DIR) ? path.join(DATA_DIR, DB_FILE) : path.join(ROOT, DB_FILE);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS bias_signals (
  id TEXT PRIMARY KEY,
  date_ist TEXT,
  triggered_at_ist TEXT,
  index_name TEXT,
  bias TEXT,
  strike TEXT,
  entry_option_price REAL,
  spot_at_alert REAL,
  entry_trigger REAL,
  target_zone TEXT,
  hard_stop_loss REAL,
  activated_at_ist TEXT,
  activated_spot REAL,
  best_spot REAL,
  best_option_price REAL,
  status TEXT,
  closed_at_ist TEXT,
  exit_reason TEXT,
  exit_spot REAL,
  exit_option_price REAL,
  captured_index_pts REAL,
  peak_index_pts REAL,
  captured_option_pts REAL,
  hit_25pt_scalp INTEGER DEFAULT 0,
  breakeven_alert_sent INTEGER DEFAULT 0,
  target_alert_sent INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bias_signals_open ON bias_signals (status, index_name);

CREATE TABLE IF NOT EXISTS intraday_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_ist TEXT,
  time_ist TEXT,
  phase TEXT,
  vix REAL,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_intraday_snapshots_date ON intraday_snapshots (date_ist);

CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  date_ist TEXT,
  mode TEXT,
  index_name TEXT,
  tradingsymbol TEXT,
  quantity INTEGER,
  entry_price REAL,
  exit_price REAL,
  stop_loss REAL,
  target REAL,
  charges REAL,
  net_pnl REAL,
  status TEXT,
  exit_reason TEXT,
  opened_at_ist TEXT,
  closed_at_ist TEXT,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_trades_date ON trades (date_ist);

CREATE TABLE IF NOT EXISTS journal_logs (
  id TEXT PRIMARY KEY,
  session_date TEXT,
  index_watch TEXT,
  observation TEXT,
  next_thesis TEXT,
  upside_trap TEXT,
  downside_trap TEXT,
  invalidation TEXT,
  discipline_tag TEXT,
  lesson TEXT,
  updated_at_ist TEXT
);

CREATE TABLE IF NOT EXISTS daily_candles (
  token INTEGER NOT NULL,
  date_ist TEXT NOT NULL,
  open REAL,
  high REAL,
  low REAL,
  close REAL,
  volume REAL,
  PRIMARY KEY (token, date_ist)
);

CREATE TABLE IF NOT EXISTS eod_factors (
  date_ist TEXT PRIMARY KEY,
  fii_net_futures REAL,
  nifty_pcr REAL,
  nifty_max_pain REAL,
  bnf_pcr REAL,
  bnf_max_pain REAL,
  sensex_pcr REAL,
  sensex_max_pain REAL,
  updated_at_ist TEXT
);

CREATE TABLE IF NOT EXISTS option_daily_levels (
  date_ist TEXT NOT NULL,
  token INTEGER NOT NULL,
  tradingsymbol TEXT,
  pdh REAL,
  pdl REAL,
  prev_close REAL,
  prev_date_ist TEXT,
  updated_at_ist TEXT,
  PRIMARY KEY (date_ist, token)
);

CREATE TABLE IF NOT EXISTS option_bhavcopy (
  date_ist TEXT NOT NULL,
  symbol TEXT NOT NULL,
  expiry TEXT NOT NULL,
  strike REAL NOT NULL,
  opt_type TEXT NOT NULL,
  tradingsymbol TEXT,
  open REAL,
  high REAL,
  low REAL,
  close REAL,
  prev_close REAL,
  underlying REAL,
  oi REAL,
  oi_change REAL,
  volume REAL,
  PRIMARY KEY (date_ist, symbol, expiry, strike, opt_type)
);
CREATE INDEX IF NOT EXISTS idx_option_bhavcopy_lookup ON option_bhavcopy (date_ist, symbol, expiry);

CREATE TABLE IF NOT EXISTS conditional_orders (
  id TEXT PRIMARY KEY,
  date_ist TEXT,
  status TEXT,
  mode_armed TEXT,
  payload_json TEXT,
  updated_at_ist TEXT
);
CREATE INDEX IF NOT EXISTS idx_conditional_orders_date ON conditional_orders (date_ist, status);

CREATE TABLE IF NOT EXISTS predictor_paper_trades (
  id TEXT PRIMARY KEY,
  date_ist TEXT NOT NULL,
  index_name TEXT NOT NULL,
  exchange TEXT,
  instrument_token INTEGER,
  tradingsymbol TEXT,
  expiry TEXT,
  is_expiry_day INTEGER DEFAULT 0,
  side TEXT,
  strike REAL,
  moneyness TEXT,
  is_itm INTEGER DEFAULT 0,
  regime_bias TEXT,
  regime_score REAL,
  is_a_plus INTEGER DEFAULT 0,
  lot_size INTEGER,
  lots INTEGER DEFAULT 1,
  quantity INTEGER,
  trigger_price REAL,
  open_price REAL,
  gap_pct REAL,
  gap_blocked INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  entry_price REAL,
  entry_time_ist TEXT,
  initial_stop_loss REAL,
  stop_loss REAL,
  target_price REAL,
  exit_price REAL,
  exit_time_ist TEXT,
  exit_reason TEXT,
  peak_price REAL,
  peak_time_ist TEXT,
  peak_gain_pct REAL,
  min_price REAL,
  max_drawdown_pct REAL,
  gross_pnl REAL,
  charges REAL,
  net_pnl REAL,
  pnl_pct REAL,
  eod_close_price REAL,
  payload_json TEXT,
  updated_at_ist TEXT,
  strategy TEXT DEFAULT 'BASE'
);
CREATE INDEX IF NOT EXISTS idx_predictor_paper_date ON predictor_paper_trades (date_ist, index_name);
CREATE INDEX IF NOT EXISTS idx_predictor_paper_status ON predictor_paper_trades (status);

CREATE TABLE IF NOT EXISTS aplus_stocks (
  date_ist TEXT PRIMARY KEY,
  target_session_ist TEXT,
  fii_net_futures REAL,
  fii_net_change REAL,
  fii_regime_label TEXT,
  payload_json TEXT,
  updated_at_ist TEXT
);

CREATE TABLE IF NOT EXISTS aplus_stock_picks (
  id TEXT PRIMARY KEY,
  source_date_ist TEXT NOT NULL,
  target_session_date TEXT NOT NULL,
  direction TEXT NOT NULL,
  rank_num INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  prior_close REAL NOT NULL,
  prior_pct_change REAL,
  fut_oi_change_pct REAL,
  clv_pct REAL,
  aplus_score INTEGER,
  fii_opt_badge TEXT,
  entry_trigger REAL NOT NULL,
  stop_loss REAL NOT NULL,
  session_open REAL,
  session_high REAL,
  session_low REAL,
  session_close REAL,
  trigger_activated INTEGER DEFAULT 0,
  peak_move_from_trigger_pct REAL,
  close_move_from_trigger_pct REAL,
  close_move_from_prior_pct REAL,
  verdict TEXT DEFAULT 'PENDING',
  updated_at_ist TEXT
);
CREATE INDEX IF NOT EXISTS idx_aplus_target_date ON aplus_stock_picks(target_session_date);
`;

let db = null;
let openError = null;

export function istStamp(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function getMeta(key) {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
}

export function setMeta(key, value) {
  getDb()?.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value === null || value === undefined ? null : String(value));
}

export function readMeta(key) {
  return getDb() ? getMeta(key) : null;
}

function readLegacyJson(fileName, candidates) {
  for (const dir of candidates) {
    const p = path.join(dir, fileName);
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (err) {
      console.warn(`Legacy ${fileName} read failed (${p}): ${err.message}`);
    }
  }
  return null;
}

function legacyDirs() {
  return fs.existsSync(DATA_DIR) ? [DATA_DIR, ROOT] : [ROOT];
}

function importLegacySignals() {
  const parsed = readLegacyJson("signal-performance.json", legacyDirs());
  const signals = Array.isArray(parsed?.signals) ? parsed.signals : [];
  // Stored newest-first; insert oldest-first so rowid order matches trigger order.
  for (const s of [...signals].reverse()) insertSignalRow(s, { ignoreExisting: true });
  if (parsed?.updatedAt) setMeta("signals_updated_at", parsed.updatedAt);
  return signals.length;
}

function importLegacyTrades() {
  const parsed = readLegacyJson("paper-trades.json", legacyDirs());
  const trades = Array.isArray(parsed?.trades) ? parsed.trades : [];
  for (const t of [...trades].reverse()) upsertTradeRow({ mode: "PAPER", ...t });
  return trades.length;
}

function importLegacySnapshots() {
  const parsed = readLegacyJson("intraday-history.json", [ROOT]);
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  for (const e of entries) insertSnapshotRow(e);
  return entries.length;
}

function runLegacyImport() {
  if (getMeta("legacy_import_done")) return;
  const counts = db.transaction(() => ({
    signals: importLegacySignals(),
    trades: importLegacyTrades(),
    snapshots: importLegacySnapshots(),
  }))();
  setMeta("legacy_import_done", new Date().toISOString());
  console.log(`SQLite legacy import: ${counts.signals} signals, ${counts.trades} trades, ${counts.snapshots} snapshots`);
}

const MIGRATED_COLUMNS = [
  ["bias_signals", "breakeven_alert_sent", "INTEGER DEFAULT 0"],
  ["bias_signals", "target_alert_sent", "INTEGER DEFAULT 0"],
  ["bias_signals", "last_continue_ms", "INTEGER DEFAULT 0"],
  ["bias_signals", "details_json", "TEXT"],
  ["predictor_paper_trades", "strategy", "TEXT DEFAULT 'BASE'"],
];

function migrateSchema() {
  for (const table of ["bias_signals", "predictor_paper_trades"]) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [t, col, type] of MIGRATED_COLUMNS) {
      if (t === table && !cols.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }
}

function parseJsonOrNull(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// Returns null (and logs once) when better-sqlite3 can't load, so callers degrade instead of crashing the server.
export function getDb() {
  if (db) return db;
  if (openError) return null;
  try {
    const Database = require("better-sqlite3");
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.exec(SCHEMA);
    migrateSchema();
    runLegacyImport();
    console.log(`SQLite ready at ${DB_PATH}`);
  } catch (err) {
    openError = err;
    db = null;
    console.warn(`SQLite unavailable (${DB_PATH}): ${err.message}`);
  }
  return db;
}

/* ---------- bias_signals ---------- */

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const str = (v) => (v === null || v === undefined ? null : String(v));

function signalParams(s) {
  return {
    id: s.id,
    date_ist: str(s.dateIst),
    triggered_at_ist: str(s.triggeredAtIst),
    index_name: str(s.index),
    bias: str(s.bias),
    strike: str(s.strike),
    entry_option_price: num(s.entryOptionPrice),
    spot_at_alert: num(s.spotAtAlert),
    entry_trigger: num(s.entryTrigger),
    target_zone: str(s.targetZone),
    hard_stop_loss: num(s.hardStopLoss),
    activated_at_ist: str(s.activatedAtIst),
    activated_spot: num(s.activatedSpot),
    best_spot: num(s.bestSpot),
    best_option_price: num(s.bestOptionPrice),
    status: str(s.status),
    closed_at_ist: str(s.closedAtIst),
    exit_reason: str(s.exitReason),
    exit_spot: num(s.exitSpot),
    exit_option_price: num(s.exitOptionPrice),
    captured_index_pts: num(s.capturedIndexPts),
    peak_index_pts: num(s.peakIndexPts),
    captured_option_pts: num(s.capturedOptionPts),
    hit_25pt_scalp: s.hit25PtScalp ? 1 : 0,
    breakeven_alert_sent: s.breakevenAlertSent ? 1 : 0,
    target_alert_sent: s.targetAlertSent ? 1 : 0,
    last_continue_ms: num(s.lastContinueMs) ?? 0,
    details_json: s.details ? JSON.stringify(s.details) : null,
  };
}

const SIGNAL_COLUMNS = Object.keys(signalParams({ id: "" }));

function insertSignalRow(s, { ignoreExisting = false } = {}) {
  const sql = `INSERT ${ignoreExisting ? "OR IGNORE " : ""}INTO bias_signals (${SIGNAL_COLUMNS.join(", ")})
    VALUES (${SIGNAL_COLUMNS.map((c) => `@${c}`).join(", ")})`;
  db.prepare(sql).run(signalParams(s));
}

export function rowToSignal(r) {
  if (!r) return null;
  return {
    id: r.id,
    dateIst: r.date_ist,
    triggeredAtIst: r.triggered_at_ist,
    index: r.index_name,
    bias: r.bias,
    strike: r.strike,
    entryOptionPrice: r.entry_option_price,
    spotAtAlert: r.spot_at_alert,
    entryTrigger: r.entry_trigger,
    targetZone: r.target_zone,
    hardStopLoss: r.hard_stop_loss,
    triggerActivated: r.activated_spot !== null,
    activatedAtIst: r.activated_at_ist,
    activatedSpot: r.activated_spot,
    bestSpot: r.best_spot,
    bestOptionPrice: r.best_option_price,
    status: r.status,
    closedAtIst: r.closed_at_ist,
    exitReason: r.exit_reason,
    exitSpot: r.exit_spot,
    exitOptionPrice: r.exit_option_price,
    capturedIndexPts: r.captured_index_pts,
    peakIndexPts: r.peak_index_pts,
    capturedOptionPts: r.captured_option_pts,
    hit25PtScalp: Boolean(r.hit_25pt_scalp),
    breakevenAlertSent: Boolean(r.breakeven_alert_sent),
    targetAlertSent: Boolean(r.target_alert_sent),
    lastContinueMs: Number(r.last_continue_ms) || 0,
    details: parseJsonOrNull(r.details_json),
  };
}

export function insertSignal(s) {
  if (!getDb()) return false;
  insertSignalRow(s);
  setMeta("signals_updated_at", new Date().toISOString());
  return true;
}

export function updateSignal(s) {
  if (!getDb()) return false;
  const sets = SIGNAL_COLUMNS.filter((c) => c !== "id").map((c) => `${c} = @${c}`).join(", ");
  db.prepare(`UPDATE bias_signals SET ${sets} WHERE id = @id`).run(signalParams(s));
  setMeta("signals_updated_at", new Date().toISOString());
  return true;
}

export function findOpenSignal(indexLabel) {
  if (!getDb()) return null;
  return rowToSignal(db.prepare(
    "SELECT * FROM bias_signals WHERE status = 'OPEN' AND index_name = ? ORDER BY rowid DESC LIMIT 1",
  ).get(indexLabel));
}

export function countOpenSignals() {
  if (!getDb()) return 0;
  return db.prepare("SELECT COUNT(*) AS cnt FROM bias_signals WHERE status = 'OPEN'").get().cnt;
}

export function listOpenSignals() {
  if (!getDb()) return [];
  return db.prepare("SELECT * FROM bias_signals WHERE status = 'OPEN' ORDER BY rowid DESC").all().map(rowToSignal);
}

export function openSignalIndices() {
  if (!getDb()) return [];
  return db.prepare("SELECT DISTINCT index_name FROM bias_signals WHERE status = 'OPEN'").all().map((r) => r.index_name);
}

// Filters: { index: "NIFTY" | "BANK NIFTY" | "SENSEX", from/to: "YYYY-MM-DD", status: "OPEN" | "CLOSED" }.
function signalWhere({ index, from, to, status } = {}) {
  const clauses = [];
  const params = [];
  if (index) { clauses.push("index_name = ?"); params.push(index); }
  if (from) { clauses.push("date_ist >= ?"); params.push(from); }
  if (to) { clauses.push("date_ist <= ?"); params.push(to); }
  if (status) { clauses.push("status = ?"); params.push(status); }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function latestSignals(limit = 50, filters = {}) {
  if (!getDb()) return [];
  const { where, params } = signalWhere(filters);
  return db.prepare(`SELECT * FROM bias_signals ${where} ORDER BY rowid DESC LIMIT ?`)
    .all(...params, limit).map(rowToSignal);
}

export function* iterateSignalRows(filters = {}) {
  if (!getDb()) return;
  const { where, params } = signalWhere(filters);
  yield* db.prepare(`SELECT * FROM bias_signals ${where} ORDER BY rowid DESC`).iterate(...params);
}

export const SIGNAL_DB_COLUMNS = SIGNAL_COLUMNS;

const SUMMARY_SELECT = `
  COUNT(*) AS totalSignals,
  COALESCE(SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END), 0) AS openCount,
  COALESCE(SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END), 0) AS totalClosed,
  COALESCE(SUM(CASE WHEN status = 'CLOSED' AND captured_index_pts > 0 THEN 1 ELSE 0 END), 0) AS wins,
  COALESCE(SUM(CASE WHEN status = 'CLOSED' THEN captured_index_pts END), 0) AS totalIndexPts,
  COALESCE(SUM(CASE WHEN status = 'CLOSED' THEN captured_option_pts END), 0) AS totalOptionPts,
  AVG(CASE WHEN status = 'CLOSED' THEN peak_index_pts END) AS avgPeakPts,
  COALESCE(SUM(CASE WHEN status = 'CLOSED' THEN hit_25pt_scalp END), 0) AS scalpHits`;

export function signalSummaryRow(filters = {}) {
  if (!getDb()) return null;
  const { where, params } = signalWhere(filters);
  return db.prepare(`SELECT ${SUMMARY_SELECT} FROM bias_signals ${where}`).get(...params);
}

export function signalSummaryByIndex(filters = {}) {
  if (!getDb()) return [];
  const { where, params } = signalWhere(filters);
  return db.prepare(`SELECT index_name AS indexName, ${SUMMARY_SELECT} FROM bias_signals ${where} GROUP BY index_name`)
    .all(...params);
}

/* ---------- trades ---------- */

function upsertTradeRow(t) {
  db.prepare(`
    INSERT INTO trades (id, date_ist, mode, index_name, tradingsymbol, quantity, entry_price, exit_price,
      stop_loss, target, charges, net_pnl, status, exit_reason, opened_at_ist, closed_at_ist, payload_json)
    VALUES (@id, @date_ist, @mode, @index_name, @tradingsymbol, @quantity, @entry_price, @exit_price,
      @stop_loss, @target, @charges, @net_pnl, @status, @exit_reason, @opened_at_ist, @closed_at_ist, @payload_json)
    ON CONFLICT(id) DO UPDATE SET
      date_ist = excluded.date_ist, mode = excluded.mode, index_name = excluded.index_name,
      tradingsymbol = excluded.tradingsymbol, quantity = excluded.quantity, entry_price = excluded.entry_price,
      exit_price = excluded.exit_price, stop_loss = excluded.stop_loss, target = excluded.target,
      charges = excluded.charges, net_pnl = excluded.net_pnl, status = excluded.status,
      exit_reason = excluded.exit_reason, opened_at_ist = excluded.opened_at_ist,
      closed_at_ist = excluded.closed_at_ist, payload_json = excluded.payload_json
  `).run({
    id: String(t.id),
    date_ist: str(t.dateIst),
    mode: str(t.mode || "PAPER"),
    index_name: str(t.indexName || t.underlying || "NIFTY"),
    tradingsymbol: str(t.tradingsymbol),
    quantity: num(t.quantity),
    entry_price: num(t.entryFillPrice ?? t.limitPrice ?? t.limitEntryPrice),
    exit_price: num(t.exitPrice),
    stop_loss: num(t.stopLoss),
    target: num(t.target),
    charges: num(t.estimatedCharges ?? t.charges),
    net_pnl: num(t.netPnl),
    status: str(t.status),
    exit_reason: str(t.exitReason ?? t.missReason ?? t.error),
    opened_at_ist: str(t.openedAtIst ?? t.timeIst),
    closed_at_ist: str(t.closedAtIst),
    payload_json: JSON.stringify(t),
  });
}

export function upsertTrades(list) {
  if (!getDb() || !list?.length) return false;
  db.transaction((rows) => { for (const t of rows) upsertTradeRow(t); })(list);
  return true;
}

export function loadTrades(mode) {
  if (!getDb()) return null;
  return db.prepare("SELECT payload_json FROM trades WHERE mode = ? ORDER BY rowid DESC").all(mode)
    .map((r) => { try { return JSON.parse(r.payload_json); } catch { return null; } })
    .filter(Boolean);
}

/* ---------- intraday_snapshots ---------- */

function insertSnapshotRow(e) {
  db.prepare(`INSERT INTO intraday_snapshots (date_ist, time_ist, phase, vix, payload_json)
    VALUES (?, ?, ?, ?, ?)`).run(
    str(e.dateIst),
    str(e.timestampIst),
    str(e.phase),
    num(e.vix),
    JSON.stringify(e),
  );
}

function pruneCutoffDate() {
  return istStamp(new Date(Date.now() - SNAPSHOT_KEEP_DAYS * 86400000)).slice(0, 10);
}

export function insertSnapshot(record) {
  if (!getDb()) return null;
  return db.transaction(() => {
    // 1-minute runs and the 5-minute cron can land on the same minute; keep one row per IST timestamp.
    const exists = db.prepare("SELECT 1 FROM intraday_snapshots WHERE time_ist = ? AND date_ist = ? LIMIT 1")
      .get(str(record.timestampIst), str(record.dateIst));
    if (exists) return { ok: true, duplicate: true, pruned: 0 };
    insertSnapshotRow(record);
    const pruned = db.prepare("DELETE FROM intraday_snapshots WHERE date_ist < ?").run(pruneCutoffDate()).changes;
    return { ok: true, pruned };
  })();
}

export function readSnapshots({ date } = {}) {
  if (!getDb()) return null;
  const rows = date
    ? db.prepare("SELECT payload_json FROM intraday_snapshots WHERE date_ist = ? ORDER BY id").all(date)
    : db.prepare("SELECT payload_json FROM intraday_snapshots ORDER BY id").all();
  return rows.map((r) => { try { return JSON.parse(r.payload_json); } catch { return null; } }).filter(Boolean);
}

// Full rows for one IST day in insertion order. time_ist is a 12-hour label ("01:05 pm"), so it can't be sorted as text.
export function readSnapshotRowsForDate(date) {
  if (!getDb()) return null;
  return db.prepare("SELECT * FROM intraday_snapshots WHERE date_ist = ? ORDER BY id ASC").all(date).map((r) => ({
    id: r.id,
    dateIst: r.date_ist,
    timeIst: r.time_ist,
    phase: r.phase,
    vix: r.vix,
    payload: parseJsonOrNull(r.payload_json),
  }));
}

// Snapshots for one IST day stored after afterId, oldest first, for incremental consumers.
export function readSnapshotsAfter(date, afterId = 0) {
  if (!getDb()) return [];
  return db.prepare("SELECT id, payload_json FROM intraday_snapshots WHERE date_ist = ? AND id > ? ORDER BY id ASC")
    .all(date, afterId)
    .map((r) => ({ id: r.id, payload: parseJsonOrNull(r.payload_json) }));
}

// Distinct IST days that have stored snapshots, newest first.
export function listSnapshotDates() {
  if (!getDb()) return null;
  return db.prepare("SELECT DISTINCT date_ist AS d FROM intraday_snapshots WHERE date_ist IS NOT NULL AND date_ist <> '' ORDER BY d DESC")
    .all()
    .map((r) => r.d);
}

// Latest stored snapshot payload for one IST day (the closest thing to an EOD option-chain snapshot).
export function lastSnapshotPayloadForDate(date) {
  if (!getDb()) return null;
  const row = db.prepare("SELECT payload_json FROM intraday_snapshots WHERE date_ist = ? ORDER BY id DESC LIMIT 1").get(date);
  return parseJsonOrNull(row?.payload_json);
}

/* ---------- daily_candles ---------- */

export function upsertDailyCandles(token, candles) {
  if (!getDb() || !candles?.length) return 0;
  const stmt = db.prepare(`INSERT INTO daily_candles (token, date_ist, open, high, low, close, volume)
    VALUES (@token, @date, @open, @high, @low, @close, @volume)
    ON CONFLICT(token, date_ist) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume`);
  db.transaction(() => {
    for (const c of candles) stmt.run({ token: Number(token), volume: 0, ...c });
  })();
  return candles.length;
}

export function readDailyCandles(token, fromDate = "0000-00-00") {
  if (!getDb()) return null;
  return db.prepare(`SELECT date_ist AS date, open, high, low, close, volume FROM daily_candles
    WHERE token = ? AND date_ist >= ? ORDER BY date_ist ASC`).all(Number(token), fromDate);
}

/* ---------- eod_factors ---------- */

const EOD_FACTOR_COLUMNS = [
  "fii_net_futures", "nifty_pcr", "nifty_max_pain", "bnf_pcr", "bnf_max_pain", "sensex_pcr", "sensex_max_pain",
];

// Partial upsert: null/missing fields keep their stored value, so FII and option-chain writers can run separately.
export function upsertEodFactors(dateIst, fields) {
  if (!getDb() || !dateIst) return false;
  const params = { date_ist: String(dateIst), updated_at_ist: istStamp() };
  for (const c of EOD_FACTOR_COLUMNS) params[c] = num(fields?.[c]);
  if (EOD_FACTOR_COLUMNS.every((c) => params[c] === null)) return false;
  db.prepare(`INSERT INTO eod_factors (date_ist, ${EOD_FACTOR_COLUMNS.join(", ")}, updated_at_ist)
    VALUES (@date_ist, ${EOD_FACTOR_COLUMNS.map((c) => `@${c}`).join(", ")}, @updated_at_ist)
    ON CONFLICT(date_ist) DO UPDATE SET
      ${EOD_FACTOR_COLUMNS.map((c) => `${c} = COALESCE(excluded.${c}, ${c})`).join(",\n      ")},
      updated_at_ist = excluded.updated_at_ist`).run(params);
  return true;
}

export function readEodFactors(dateIst) {
  if (!getDb()) return null;
  return db.prepare("SELECT * FROM eod_factors WHERE date_ist = ?").get(String(dateIst)) || null;
}

/* ---------- option_daily_levels ---------- */

export function upsertOptionDailyLevel(entry) {
  if (!getDb() || !entry?.dateIst || !Number.isFinite(Number(entry.token))) return false;
  db.prepare(`INSERT INTO option_daily_levels
      (date_ist, token, tradingsymbol, pdh, pdl, prev_close, prev_date_ist, updated_at_ist)
    VALUES (@date_ist, @token, @tradingsymbol, @pdh, @pdl, @prev_close, @prev_date_ist, @updated_at_ist)
    ON CONFLICT(date_ist, token) DO UPDATE SET
      tradingsymbol = excluded.tradingsymbol,
      pdh = excluded.pdh,
      pdl = excluded.pdl,
      prev_close = excluded.prev_close,
      prev_date_ist = excluded.prev_date_ist,
      updated_at_ist = excluded.updated_at_ist`).run({
    date_ist: String(entry.dateIst),
    token: Number(entry.token),
    tradingsymbol: str(entry.tradingsymbol),
    pdh: num(entry.pdh),
    pdl: num(entry.pdl),
    prev_close: num(entry.prevClose),
    prev_date_ist: str(entry.prevDate),
    updated_at_ist: istStamp(),
  });
  return true;
}

export function readOptionDailyLevels(dateIst, tokens = []) {
  if (!getDb() || !dateIst) return new Map();
  const list = tokens.map(Number).filter(Number.isFinite);
  const rows = list.length
    ? db.prepare(`SELECT token, tradingsymbol, pdh, pdl, prev_close AS prevClose, prev_date_ist AS prevDate, updated_at_ist AS updatedAtIst
        FROM option_daily_levels WHERE date_ist = ? AND token IN (${list.map(() => "?").join(",")})`).all(String(dateIst), ...list)
    : db.prepare(`SELECT token, tradingsymbol, pdh, pdl, prev_close AS prevClose, prev_date_ist AS prevDate, updated_at_ist AS updatedAtIst
        FROM option_daily_levels WHERE date_ist = ?`).all(String(dateIst));
  return new Map(rows.map((r) => [Number(r.token), r]));
}

/* ---------- option_bhavcopy ---------- */

export function upsertOptionBhavcopyRows(rows) {
  if (!getDb() || !rows?.length) return 0;
  const stmt = db.prepare(`INSERT INTO option_bhavcopy
      (date_ist, symbol, expiry, strike, opt_type, tradingsymbol, open, high, low, close, prev_close, underlying, oi, oi_change, volume)
    VALUES (@date_ist, @symbol, @expiry, @strike, @opt_type, @tradingsymbol, @open, @high, @low, @close, @prev_close, @underlying, @oi, @oi_change, @volume)
    ON CONFLICT(date_ist, symbol, expiry, strike, opt_type) DO UPDATE SET
      tradingsymbol = excluded.tradingsymbol, open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, prev_close = excluded.prev_close, underlying = excluded.underlying,
      oi = excluded.oi, oi_change = excluded.oi_change, volume = excluded.volume`);
  db.transaction((list) => {
    for (const r of list) {
      stmt.run({
        date_ist: String(r.dateIst),
        symbol: String(r.symbol),
        expiry: String(r.expiry),
        strike: Number(r.strike),
        opt_type: String(r.optType),
        tradingsymbol: str(r.tradingsymbol),
        open: num(r.open) ?? 0,
        high: num(r.high) ?? 0,
        low: num(r.low) ?? 0,
        close: num(r.close) ?? 0,
        prev_close: num(r.prevClose) ?? 0,
        underlying: num(r.underlying) ?? 0,
        oi: num(r.oi) ?? 0,
        oi_change: num(r.oiChange) ?? 0,
        volume: num(r.volume) ?? 0,
      });
    }
  })(rows);
  return rows.length;
}

export function hasOptionBhavcopyForDate(dateIst, symbol) {
  if (!getDb() || !dateIst || !symbol) return false;
  const row = db.prepare("SELECT 1 FROM option_bhavcopy WHERE date_ist = ? AND symbol = ? LIMIT 1").get(String(dateIst), String(symbol));
  return Boolean(row);
}

export function readOptionBhavcopyExpiries(dateIst, symbol, minExpiry) {
  if (!getDb()) return [];
  return db.prepare(`SELECT DISTINCT expiry FROM option_bhavcopy
    WHERE date_ist = ? AND symbol = ? AND expiry >= ? ORDER BY expiry ASC`)
    .all(String(dateIst), String(symbol), String(minExpiry || dateIst))
    .map((r) => r.expiry);
}

export function readOptionBhavcopyChain(dateIst, symbol, expiry, strikes = []) {
  if (!getDb()) return [];
  const list = strikes.map(Number).filter(Number.isFinite);
  if (list.length) {
    return db.prepare(`SELECT date_ist AS dateIst, symbol, expiry, strike, opt_type AS optType, tradingsymbol,
        open, high, low, close, prev_close AS prevClose, underlying, oi, oi_change AS oiChange, volume
      FROM option_bhavcopy
      WHERE date_ist = ? AND symbol = ? AND expiry = ? AND strike IN (${list.map(() => "?").join(",")})
      ORDER BY strike ASC, opt_type ASC`)
      .all(String(dateIst), String(symbol), String(expiry), ...list);
  }
  return db.prepare(`SELECT date_ist AS dateIst, symbol, expiry, strike, opt_type AS optType, tradingsymbol,
      open, high, low, close, prev_close AS prevClose, underlying, oi, oi_change AS oiChange, volume
    FROM option_bhavcopy
    WHERE date_ist = ? AND symbol = ? AND expiry = ?
    ORDER BY strike ASC, opt_type ASC`)
    .all(String(dateIst), String(symbol), String(expiry));
}

/* ---------- journal_logs ---------- */

function rowToJournal(r) {
  return {
    id: r.id,
    date: r.session_date,
    instrument: r.index_watch || "",
    observation: r.observation || "",
    thesis: r.next_thesis || "",
    trapUp: r.upside_trap || "",
    trapDown: r.downside_trap || "",
    invalidation: r.invalidation || "",
    biasCheck: r.discipline_tag || "",
    lesson: r.lesson || "",
    updatedAtIst: r.updated_at_ist,
    updatedAt: r.updated_at_ist ? Date.parse(`${r.updated_at_ist.replace(" ", "T")}+05:30`) || 0 : 0,
  };
}

export function listJournal() {
  if (!getDb()) return null;
  return db.prepare("SELECT * FROM journal_logs ORDER BY session_date DESC, updated_at_ist DESC").all().map(rowToJournal);
}

export function upsertJournal(entry) {
  if (!getDb()) return null;
  const clip = (v, max = 2000) => String(v ?? "").slice(0, max);
  const row = {
    id: clip(entry.id, 64),
    session_date: clip(entry.date, 10),
    index_watch: clip(entry.instrument, 200),
    observation: clip(entry.observation),
    next_thesis: clip(entry.thesis),
    upside_trap: clip(entry.trapUp, 500),
    downside_trap: clip(entry.trapDown, 500),
    invalidation: clip(entry.invalidation, 1000),
    discipline_tag: clip(entry.biasCheck, 200),
    lesson: clip(entry.lesson, 1000),
    updated_at_ist: istStamp(entry.updatedAt ? new Date(Number(entry.updatedAt)) : new Date()),
  };
  db.prepare(`
    INSERT INTO journal_logs (id, session_date, index_watch, observation, next_thesis, upside_trap, downside_trap,
      invalidation, discipline_tag, lesson, updated_at_ist)
    VALUES (@id, @session_date, @index_watch, @observation, @next_thesis, @upside_trap, @downside_trap,
      @invalidation, @discipline_tag, @lesson, @updated_at_ist)
    ON CONFLICT(id) DO UPDATE SET
      session_date = excluded.session_date, index_watch = excluded.index_watch, observation = excluded.observation,
      next_thesis = excluded.next_thesis, upside_trap = excluded.upside_trap, downside_trap = excluded.downside_trap,
      invalidation = excluded.invalidation, discipline_tag = excluded.discipline_tag, lesson = excluded.lesson,
      updated_at_ist = excluded.updated_at_ist
  `).run(row);
  return rowToJournal(row);
}

export function deleteJournal(id) {
  if (!getDb()) return null;
  return db.prepare("DELETE FROM journal_logs WHERE id = ?").run(String(id)).changes;
}

/* ---------- conditional_orders ---------- */

export function upsertConditionalOrder(rule) {
  if (!getDb() || !rule?.id) return false;
  db.prepare(`
    INSERT INTO conditional_orders (id, date_ist, status, mode_armed, payload_json, updated_at_ist)
    VALUES (@id, @date_ist, @status, @mode_armed, @payload_json, @updated_at_ist)
    ON CONFLICT(id) DO UPDATE SET
      date_ist = excluded.date_ist,
      status = excluded.status,
      mode_armed = excluded.mode_armed,
      payload_json = excluded.payload_json,
      updated_at_ist = excluded.updated_at_ist
  `).run({
    id: String(rule.id),
    date_ist: String(rule.sessionDateIst || rule.dateIst || ""),
    status: String(rule.status || "ARMED"),
    mode_armed: String(rule.modeArmed || "PAPER"),
    payload_json: JSON.stringify(rule),
    updated_at_ist: istStamp(),
  });
  return true;
}

export function loadConditionalOrders(limit = 50) {
  if (!getDb()) return [];
  const rows = db.prepare(`
    SELECT payload_json FROM conditional_orders
    ORDER BY updated_at_ist DESC
    LIMIT ?
  `).all(Number(limit) || 50);
  const out = [];
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.payload_json);
      if (parsed && parsed.id) out.push(parsed);
    } catch { /* skip corrupt row */ }
  }
  return out;
}

export function deleteConditionalOrder(id) {
  if (!getDb() || !id) return 0;
  return db.prepare("DELETE FROM conditional_orders WHERE id = ?").run(String(id)).changes;
}

export function deleteInactiveConditionalOrders(activeStatuses = []) {
  if (!getDb() || !activeStatuses.length) return 0;
  const placeholders = activeStatuses.map(() => "?").join(", ");
  return db
    .prepare(`DELETE FROM conditional_orders WHERE status NOT IN (${placeholders})`)
    .run(...activeStatuses.map(String)).changes;
}

/* ---------- predictor_paper_trades ---------- */

export function upsertPredictorPaperTrade(t) {
  if (!getDb() || !t?.id) return false;
  db.prepare(`
    INSERT INTO predictor_paper_trades (
      id, date_ist, index_name, exchange, instrument_token, tradingsymbol, expiry, is_expiry_day,
      side, strike, moneyness, is_itm, regime_bias, regime_score, is_a_plus,
      lot_size, lots, quantity, trigger_price, open_price, gap_pct, gap_blocked,
      status, entry_price, entry_time_ist, initial_stop_loss, stop_loss, target_price,
      exit_price, exit_time_ist, exit_reason, peak_price, peak_time_ist, peak_gain_pct,
      min_price, max_drawdown_pct, gross_pnl, charges, net_pnl, pnl_pct, eod_close_price,
      payload_json, updated_at_ist, strategy
    ) VALUES (
      @id, @date_ist, @index_name, @exchange, @instrument_token, @tradingsymbol, @expiry, @is_expiry_day,
      @side, @strike, @moneyness, @is_itm, @regime_bias, @regime_score, @is_a_plus,
      @lot_size, @lots, @quantity, @trigger_price, @open_price, @gap_pct, @gap_blocked,
      @status, @entry_price, @entry_time_ist, @initial_stop_loss, @stop_loss, @target_price,
      @exit_price, @exit_time_ist, @exit_reason, @peak_price, @peak_time_ist, @peak_gain_pct,
      @min_price, @max_drawdown_pct, @gross_pnl, @charges, @net_pnl, @pnl_pct, @eod_close_price,
      @payload_json, @updated_at_ist, @strategy
    )
    ON CONFLICT(id) DO UPDATE SET
      exchange = excluded.exchange,
      instrument_token = excluded.instrument_token,
      tradingsymbol = excluded.tradingsymbol,
      expiry = excluded.expiry,
      is_expiry_day = excluded.is_expiry_day,
      side = excluded.side,
      strike = excluded.strike,
      moneyness = excluded.moneyness,
      is_itm = excluded.is_itm,
      regime_bias = excluded.regime_bias,
      regime_score = excluded.regime_score,
      is_a_plus = excluded.is_a_plus,
      lot_size = excluded.lot_size,
      lots = excluded.lots,
      quantity = excluded.quantity,
      trigger_price = excluded.trigger_price,
      open_price = excluded.open_price,
      gap_pct = excluded.gap_pct,
      gap_blocked = excluded.gap_blocked,
      status = excluded.status,
      entry_price = excluded.entry_price,
      entry_time_ist = excluded.entry_time_ist,
      initial_stop_loss = excluded.initial_stop_loss,
      stop_loss = excluded.stop_loss,
      target_price = excluded.target_price,
      exit_price = excluded.exit_price,
      exit_time_ist = excluded.exit_time_ist,
      exit_reason = excluded.exit_reason,
      peak_price = excluded.peak_price,
      peak_time_ist = excluded.peak_time_ist,
      peak_gain_pct = excluded.peak_gain_pct,
      min_price = excluded.min_price,
      max_drawdown_pct = excluded.max_drawdown_pct,
      gross_pnl = excluded.gross_pnl,
      charges = excluded.charges,
      net_pnl = excluded.net_pnl,
      pnl_pct = excluded.pnl_pct,
      eod_close_price = excluded.eod_close_price,
      payload_json = excluded.payload_json,
      updated_at_ist = excluded.updated_at_ist,
      strategy = excluded.strategy
  `).run({
    strategy: t.strategy === "OI" ? "OI" : "BASE",
    id: String(t.id),
    date_ist: str(t.dateIst),
    index_name: str(t.indexName),
    exchange: str(t.exchange),
    instrument_token: num(t.instrumentToken),
    tradingsymbol: str(t.tradingsymbol),
    expiry: str(t.expiry),
    is_expiry_day: t.isExpiryDay ? 1 : 0,
    side: str(t.side),
    strike: num(t.strike),
    moneyness: str(t.moneyness),
    is_itm: t.isItm ? 1 : 0,
    regime_bias: str(t.regimeBias),
    regime_score: num(t.regimeScore),
    is_a_plus: t.isAPlus ? 1 : 0,
    lot_size: num(t.lotSize),
    lots: num(t.lots ?? 1),
    quantity: num(t.quantity),
    trigger_price: num(t.triggerPrice),
    open_price: num(t.openPrice),
    gap_pct: num(t.gapPct),
    gap_blocked: t.gapBlocked ? 1 : 0,
    status: str(t.status || "WATCHING"),
    entry_price: num(t.entryPrice),
    entry_time_ist: str(t.entryTimeIst),
    initial_stop_loss: num(t.initialStopLoss),
    stop_loss: num(t.stopLoss),
    target_price: num(t.targetPrice),
    exit_price: num(t.exitPrice),
    exit_time_ist: str(t.exitTimeIst),
    exit_reason: str(t.exitReason),
    peak_price: num(t.peakPrice),
    peak_time_ist: str(t.peakTimeIst),
    peak_gain_pct: num(t.peakGainPct),
    min_price: num(t.minPrice),
    max_drawdown_pct: num(t.maxDrawdownPct),
    gross_pnl: num(t.grossPnl),
    charges: num(t.charges),
    net_pnl: num(t.netPnl),
    pnl_pct: num(t.pnlPct),
    eod_close_price: num(t.eodClosePrice),
    payload_json: JSON.stringify(t),
    updated_at_ist: istStamp(),
  });
  return true;
}

export function loadPredictorPaperTrades({ date = null, index = null, status = null, strategy = null, limit = 250 } = {}) {
  if (!getDb()) return [];
  const where = [];
  const params = [];
  if (strategy) { where.push("COALESCE(strategy, 'BASE') = ?"); params.push(String(strategy).toUpperCase()); }
  if (date) { where.push("date_ist = ?"); params.push(String(date)); }
  if (index) { where.push("index_name = ?"); params.push(String(index).toUpperCase()); }
  if (status) { where.push("status = ?"); params.push(String(status).toUpperCase()); }
  const sql = `
    SELECT payload_json FROM predictor_paper_trades
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY date_ist DESC, updated_at_ist DESC
    LIMIT ?
  `;
  params.push(Math.min(Math.max(Number(limit) || 250, 1), 5000));
  const out = [];
  for (const r of db.prepare(sql).all(...params)) {
    try {
      const parsed = JSON.parse(r.payload_json);
      if (parsed && parsed.id) out.push(parsed);
    } catch { /* skip corrupt row */ }
  }
  return out;
}

/* ---------- aplus_stocks ---------- */

export function upsertAplusStocks(payload) {
  if (!getDb() || !payload?.dateIst) return false;
  db.prepare(`INSERT INTO aplus_stocks
      (date_ist, target_session_ist, fii_net_futures, fii_net_change, fii_regime_label, payload_json, updated_at_ist)
    VALUES (@date_ist, @target_session_ist, @fii_net_futures, @fii_net_change, @fii_regime_label, @payload_json, @updated_at_ist)
    ON CONFLICT(date_ist) DO UPDATE SET
      target_session_ist = excluded.target_session_ist,
      fii_net_futures = excluded.fii_net_futures,
      fii_net_change = excluded.fii_net_change,
      fii_regime_label = excluded.fii_regime_label,
      payload_json = excluded.payload_json,
      updated_at_ist = excluded.updated_at_ist`).run({
    date_ist: String(payload.dateIst),
    target_session_ist: payload.targetSessionIst || null,
    fii_net_futures: num(payload.fiiNetFutures),
    fii_net_change: num(payload.fiiNetChange),
    fii_regime_label: payload.fiiRegimeLabel || null,
    payload_json: JSON.stringify(payload),
    updated_at_ist: istStamp(),
  });
  return true;
}

export function readAplusStocks(dateIst = null) {
  if (!getDb()) return null;
  const row = dateIst
    ? db.prepare("SELECT payload_json FROM aplus_stocks WHERE date_ist = ?").get(String(dateIst))
    : db.prepare("SELECT payload_json FROM aplus_stocks ORDER BY date_ist DESC LIMIT 1").get();
  if (!row?.payload_json) return null;
  try { return JSON.parse(row.payload_json); } catch { return null; }
}

export function upsertAplusStockPick(row) {
  if (!getDb() || !row?.id) return false;
  db.prepare(`INSERT INTO aplus_stock_picks (
      id, source_date_ist, target_session_date, direction, rank_num, symbol, prior_close, prior_pct_change,
      fut_oi_change_pct, clv_pct, aplus_score, fii_opt_badge, entry_trigger, stop_loss, session_open, session_high,
      session_low, session_close, trigger_activated, peak_move_from_trigger_pct, close_move_from_trigger_pct,
      close_move_from_prior_pct, verdict, updated_at_ist
    ) VALUES (
      @id, @source_date_ist, @target_session_date, @direction, @rank_num, @symbol, @prior_close, @prior_pct_change,
      @fut_oi_change_pct, @clv_pct, @aplus_score, @fii_opt_badge, @entry_trigger, @stop_loss, @session_open, @session_high,
      @session_low, @session_close, @trigger_activated, @peak_move_from_trigger_pct, @close_move_from_trigger_pct,
      @close_move_from_prior_pct, @verdict, @updated_at_ist
    )
    ON CONFLICT(id) DO UPDATE SET
      source_date_ist = excluded.source_date_ist,
      target_session_date = excluded.target_session_date,
      direction = excluded.direction,
      rank_num = excluded.rank_num,
      symbol = excluded.symbol,
      prior_close = excluded.prior_close,
      prior_pct_change = excluded.prior_pct_change,
      fut_oi_change_pct = excluded.fut_oi_change_pct,
      clv_pct = excluded.clv_pct,
      aplus_score = excluded.aplus_score,
      fii_opt_badge = excluded.fii_opt_badge,
      entry_trigger = excluded.entry_trigger,
      stop_loss = excluded.stop_loss,
      session_open = COALESCE(excluded.session_open, session_open),
      session_high = COALESCE(excluded.session_high, session_high),
      session_low = COALESCE(excluded.session_low, session_low),
      session_close = COALESCE(excluded.session_close, session_close),
      trigger_activated = CASE WHEN excluded.session_close IS NULL THEN trigger_activated ELSE excluded.trigger_activated END,
      peak_move_from_trigger_pct = COALESCE(excluded.peak_move_from_trigger_pct, peak_move_from_trigger_pct),
      close_move_from_trigger_pct = COALESCE(excluded.close_move_from_trigger_pct, close_move_from_trigger_pct),
      close_move_from_prior_pct = COALESCE(excluded.close_move_from_prior_pct, close_move_from_prior_pct),
      verdict = CASE WHEN excluded.verdict IS NULL OR excluded.verdict = 'PENDING' THEN verdict ELSE excluded.verdict END,
      updated_at_ist = excluded.updated_at_ist`).run({
    id: String(row.id),
    source_date_ist: String(row.source_date_ist),
    target_session_date: String(row.target_session_date),
    direction: String(row.direction),
    rank_num: Number(row.rank_num),
    symbol: String(row.symbol),
    prior_close: Number(row.prior_close),
    prior_pct_change: num(row.prior_pct_change),
    fut_oi_change_pct: num(row.fut_oi_change_pct),
    clv_pct: num(row.clv_pct),
    aplus_score: Number.isFinite(Number(row.aplus_score)) ? Math.round(Number(row.aplus_score)) : null,
    fii_opt_badge: row.fii_opt_badge || null,
    entry_trigger: Number(row.entry_trigger),
    stop_loss: Number(row.stop_loss),
    session_open: num(row.session_open),
    session_high: num(row.session_high),
    session_low: num(row.session_low),
    session_close: num(row.session_close),
    trigger_activated: row.trigger_activated ? 1 : 0,
    peak_move_from_trigger_pct: num(row.peak_move_from_trigger_pct),
    close_move_from_trigger_pct: num(row.close_move_from_trigger_pct),
    close_move_from_prior_pct: num(row.close_move_from_prior_pct),
    verdict: row.verdict || "PENDING",
    updated_at_ist: istStamp(),
  });
  return true;
}

export function updateAplusStockPickGrade(row) {
  if (!getDb() || !row?.id) return false;
  db.prepare(`UPDATE aplus_stock_picks SET
      session_open = @session_open,
      session_high = @session_high,
      session_low = @session_low,
      session_close = @session_close,
      trigger_activated = @trigger_activated,
      peak_move_from_trigger_pct = @peak_move_from_trigger_pct,
      close_move_from_trigger_pct = @close_move_from_trigger_pct,
      close_move_from_prior_pct = @close_move_from_prior_pct,
      verdict = @verdict,
      updated_at_ist = @updated_at_ist
    WHERE id = @id`).run({
    id: String(row.id),
    session_open: num(row.session_open),
    session_high: num(row.session_high),
    session_low: num(row.session_low),
    session_close: num(row.session_close),
    trigger_activated: row.trigger_activated ? 1 : 0,
    peak_move_from_trigger_pct: num(row.peak_move_from_trigger_pct),
    close_move_from_trigger_pct: num(row.close_move_from_trigger_pct),
    close_move_from_prior_pct: num(row.close_move_from_prior_pct),
    verdict: row.verdict || "PENDING",
    updated_at_ist: istStamp(),
  });
  return true;
}

export function deleteAplusStockPicks(targetSessionDate) {
  if (!getDb() || !targetSessionDate) return false;
  db.prepare("DELETE FROM aplus_stock_picks WHERE target_session_date = ?").run(String(targetSessionDate));
  return true;
}

export function listAplusStockPicks(targetSessionDate = null) {
  if (!getDb()) return [];
  if (targetSessionDate) {
    return db.prepare("SELECT * FROM aplus_stock_picks WHERE target_session_date = ? ORDER BY direction, rank_num").all(String(targetSessionDate));
  }
  return db.prepare("SELECT * FROM aplus_stock_picks ORDER BY target_session_date DESC, direction, rank_num").all();
}

export function listAplusTargetDates() {
  if (!getDb()) return [];
  return db.prepare("SELECT DISTINCT target_session_date AS date FROM aplus_stock_picks ORDER BY target_session_date DESC").all().map((row) => row.date);
}

export function countAplusTargetDates() {
  if (!getDb()) return 0;
  return db.prepare("SELECT COUNT(DISTINCT target_session_date) AS n FROM aplus_stock_picks").get().n;
}

/* ---------- stats ---------- */

export function getDbStats() {
  if (!getDb()) return { ok: false, path: DB_PATH, error: openError?.message || "SQLite unavailable" };
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  let sizeBytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try { sizeBytes += fs.statSync(`${DB_PATH}${suffix}`).size; } catch { /* file not created yet */ }
  }
  return {
    ok: true,
    path: DB_PATH,
    onVolume: DB_PATH.startsWith(DATA_DIR),
    sizeKb: Math.round((sizeBytes / 1024) * 10) / 10,
    tables: {
      bias_signals: count("bias_signals"),
      intraday_snapshots: count("intraday_snapshots"),
      trades: count("trades"),
      journal_logs: count("journal_logs"),
      daily_candles: count("daily_candles"),
      eod_factors: count("eod_factors"),
      option_daily_levels: count("option_daily_levels"),
      option_bhavcopy: count("option_bhavcopy"),
      conditional_orders: count("conditional_orders"),
      predictor_paper_trades: count("predictor_paper_trades"),
      aplus_stocks: count("aplus_stocks"),
      aplus_stock_picks: count("aplus_stock_picks"),
    },
    legacyImportAt: getMeta("legacy_import_done"),
  };
}
