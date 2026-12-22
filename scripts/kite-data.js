import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKiteAuthHeaders, istDateString } from "./kite-auth.js";

// Kite /quote accepts up to 500 instruments per call and is rate limited to ~1 request/second.
const QUOTE_BATCH = 400;
const QUOTE_MIN_INTERVAL_MS = 1100;

let lastQuoteAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

// Daily instruments dump per derivatives exchange: NFO (NIFTY, BANKNIFTY) or BFO (SENSEX).
export async function loadInstruments(session, exchange) {
  const cachePath = path.join(os.tmpdir(), `kite-${exchange.toLowerCase()}-instruments-${istDateString()}.csv`);
  if (fs.existsSync(cachePath)) {
    return parseCsv(fs.readFileSync(cachePath, "utf8"));
  }
  const res = await fetch(`https://api.kite.trade/instruments/${exchange}`, {
    headers: getKiteAuthHeaders(session),
  });
  if (!res.ok) {
    throw new Error(`${exchange} instruments download failed (${res.status})`);
  }
  const csv = await res.text();
  fs.writeFileSync(cachePath, csv);
  return parseCsv(csv);
}

export function loadNfoInstruments(session) {
  return loadInstruments(session, "NFO");
}

export function loadBfoInstruments(session) {
  return loadInstruments(session, "BFO");
}

export function nearestExpiry(instruments, name, today) {
  const expiries = [...new Set(
    instruments
      .filter((row) => row.name === name && (row.instrument_type === "CE" || row.instrument_type === "PE") && row.expiry)
      .map((row) => row.expiry),
  )].filter((expiry) => expiry >= today).sort();
  return expiries[0] || null;
}

export function contractsForExpiry(instruments, name, expiry) {
  return instruments.filter((row) => (
    row.name === name
    && row.expiry === expiry
    && (row.instrument_type === "CE" || row.instrument_type === "PE")
  ));
}

export function nearestFuture(instruments, name, today) {
  return instruments
    .filter((row) => row.name === name && row.instrument_type === "FUT" && row.expiry >= today)
    .sort((a, b) => a.expiry.localeCompare(b.expiry))[0] || null;
}

export async function fetchQuotes(session, instruments) {
  const quotes = {};
  for (let i = 0; i < instruments.length; i += QUOTE_BATCH) {
    const wait = lastQuoteAt + QUOTE_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastQuoteAt = Date.now();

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
