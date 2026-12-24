import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { getKiteAuthHeaders, getKiteSession, istDateString } from "./kite-auth.js";
import { contractsForExpiry, loadNfoInstruments, nearestExpiry, nearestFuture } from "./kite-data.js";
import { ROOT } from "./feed-store.js";

dotenv.config();

const NIFTY_SPOT_TOKEN = 256265;
const KITE_HIST_BASE = "https://api.kite.trade/instruments/historical";
const RATE_DELAY_MS = 350;
const DATA_DIR = "/data";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const fmt = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-IN"));
const signed = (v) => (v > 0 ? `+${fmt(v)}` : fmt(v));

function parseArgs(argv) {
  let dateIst = istDateString();
  let minStrike = 25200;
  let maxStrike = 25700;
  for (const arg of argv) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) dateIst = arg;
    else if (arg.startsWith("--min=")) minStrike = Number(arg.slice(6)) || minStrike;
    else if (arg.startsWith("--max=")) maxStrike = Number(arg.slice(6)) || maxStrike;
  }
  return { dateIst, minStrike, maxStrike };
}

function barTimeIst(ts) {
  // Kite timestamps look like "2026-12-24T09:15:00+0530"
  const m = String(ts).match(/T(\d{2}:\d{2})/);
  return m ? m[1] : String(ts);
}

async function fetchCandles(headers, token, dateIst) {
  const url = `${KITE_HIST_BASE}/${token}/5minute?from=${dateIst}+09:15:00&to=${dateIst}+15:30:00&oi=1`;
  const res = await fetch(url, { headers });
  const body = await res.json().catch(() => ({}));
  if (res.status === 403 || body?.error_type === "PermissionException") {
    const err = new Error(body?.message || "Insufficient permission for historical data");
    err.isHistoricalPermission = true;
    throw err;
  }
  if (!res.ok || body?.status !== "success") {
    throw new Error(`Kite historical HTTP ${res.status} (token ${token}): ${body?.message || res.statusText}`);
  }
  return Array.isArray(body?.data?.candles) ? body.data.candles : [];
}

function indexCandlesByTime(candles) {
  const map = new Map();
  let prevOi = null;
  for (const c of candles) {
    // [timestamp, open, high, low, close, volume, oi]
    const [ts, open, high, low, close, volume = 0, oi = 0] = c;
    const timeIst = barTimeIst(ts);
    const deltaOi = prevOi === null ? 0 : oi - prevOi;
    prevOi = oi;
    map.set(timeIst, { ts, timeIst, open, high, low, close, volume, oi, deltaOi });
  }
  return map;
}

async function main() {
  const { dateIst, minStrike, maxStrike } = parseArgs(process.argv.slice(2));
  console.log(`Fetching 5-min OI history for ${dateIst} (strikes ${minStrike}–${maxStrike})…`);

  const session = await getKiteSession();
  const headers = getKiteAuthHeaders(session);
  const instruments = await loadNfoInstruments(session);

  const fut = nearestFuture(instruments, "NIFTY", dateIst);
  const expiry = nearestExpiry(instruments, "NIFTY", dateIst);
  if (!expiry) throw new Error(`No active NIFTY expiry found on/after ${dateIst}`);

  const chain = contractsForExpiry(instruments, "NIFTY", expiry)
    .filter((c) => (c.type === "CE" || c.type === "PE") && c.strike >= minStrike && c.strike <= maxStrike && c.strike % 50 === 0)
    .sort((a, b) => a.strike - b.strike || a.type.localeCompare(b.type));

  const targets = [
    { kind: "spot", label: "NSE:NIFTY 50", token: NIFTY_SPOT_TOKEN },
    ...(fut ? [{ kind: "futures", label: fut.tradingsymbol, token: Number(fut.token) }] : []),
    ...chain.map((c) => ({ kind: "option", label: c.tradingsymbol, token: Number(c.token), strike: c.strike, type: c.type })),
  ];

  console.log(`Resolved ${targets.length} tokens: NIFTY 50 + ${fut?.tradingsymbol || "no fut"} + ${chain.length} options (expiry ${expiry})`);

  const series = new Map();
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    try {
      const candles = await fetchCandles(headers, t.token, dateIst);
      series.set(t.label, { meta: t, byTime: indexCandlesByTime(candles) });
    } catch (err) {
      if (err.isHistoricalPermission) {
        console.error(
          "\nKite Historical Data API returned 403 / PermissionException.\n"
          + `Message: ${err.message}\n`
          + "Enable the Kite Connect Historical Data add-on for this API key in the Zerodha Developer Console, then re-run.",
        );
        process.exitCode = 1;
        return;
      }
      console.warn(`  [warn] ${t.label} (${t.token}): ${err.message}`);
    }
    if (i < targets.length - 1) await sleep(RATE_DELAY_MS);
  }

  const spotSeries = series.get("NSE:NIFTY 50")?.byTime || new Map();
  const futSeries = fut ? (series.get(fut.tradingsymbol)?.byTime || new Map()) : new Map();
  const times = [...spotSeries.keys()].sort();

  const strikes = [...new Set(chain.map((c) => c.strike))].sort((a, b) => a - b);
  const bars = [];
  const allSpikes = [];

  for (const timeIst of times) {
    const sp = spotSeries.get(timeIst);
    const fu = futSeries.get(timeIst) || null;
    let totalCallOi = 0;
    let totalPutOi = 0;
    const strikeMap = {};

    for (const strike of strikes) {
      const ceRec = chain.find((c) => c.strike === strike && c.type === "CE");
      const peRec = chain.find((c) => c.strike === strike && c.type === "PE");
      const ceBar = ceRec ? series.get(ceRec.tradingsymbol)?.byTime.get(timeIst) : null;
      const peBar = peRec ? series.get(peRec.tradingsymbol)?.byTime.get(timeIst) : null;

      if (ceBar) {
        totalCallOi += ceBar.oi;
        if (ceBar.deltaOi !== 0) {
          allSpikes.push({ timeIst, strike, type: "CE", deltaOi: ceBar.deltaOi, oi: ceBar.oi, spotClose: sp.close });
        }
      }
      if (peBar) {
        totalPutOi += peBar.oi;
        if (peBar.deltaOi !== 0) {
          allSpikes.push({ timeIst, strike, type: "PE", deltaOi: peBar.deltaOi, oi: peBar.oi, spotClose: sp.close });
        }
      }
      strikeMap[strike] = {
        ce: ceBar ? { close: ceBar.close, volume: ceBar.volume, oi: ceBar.oi, deltaOi: ceBar.deltaOi } : null,
        pe: peBar ? { close: peBar.close, volume: peBar.volume, oi: peBar.oi, deltaOi: peBar.deltaOi } : null,
      };
    }

    bars.push({
      timeIst,
      ts: sp.ts,
      spot: { open: sp.open, high: sp.high, low: sp.low, close: sp.close },
      futures: fu ? { open: fu.open, high: fu.high, low: fu.low, close: fu.close, volume: fu.volume, oi: fu.oi, deltaOi: fu.deltaOi } : null,
      totalCallOi,
      totalPutOi,
      pcr: totalCallOi > 0 ? round2(totalPutOi / totalCallOi) : null,
      strikes: strikeMap,
    });
  }

  const outDir = fs.existsSync(DATA_DIR) ? DATA_DIR : ROOT;
  const outPath = path.join(outDir, `oi-history-${dateIst}.json`);
  const payload = {
    dateIst,
    generatedAt: new Date().toISOString(),
    expiry,
    futuresSymbol: fut?.tradingsymbol || null,
    strikeRange: { min: minStrike, max: maxStrike, step: 50 },
    barCount: bars.length,
    bars,
  };
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);

  console.log(`\nSaved ${bars.length} aligned 5-min bars to ${outPath}`);
  if (!bars.length) {
    console.log("No intraday candles returned (market holiday or date before session open).");
    return;
  }

  const sessionLowBar = bars.reduce((best, b) => (b.spot.low < best.spot.low ? b : best), bars[0]);
  const sessionHighBar = bars.reduce((best, b) => (b.spot.high > best.spot.high ? b : best), bars[0]);
  console.log(
    `NIFTY Spot: Open ${fmt(bars[0].spot.open)} · High ${fmt(sessionHighBar.spot.high)} (${sessionHighBar.timeIst}) `
    + `· Low ${fmt(sessionLowBar.spot.low)} (${sessionLowBar.timeIst}) · Close ${fmt(bars[bars.length - 1].spot.close)}`,
  );

  const topSpikes = allSpikes.sort((a, b) => Math.abs(b.deltaOi) - Math.abs(a.deltaOi)).slice(0, 5);
  console.log("\nTop 5 5-Minute OI Unwinding / Fresh Writing Spikes:");
  for (const s of topSpikes) {
    const kind = s.deltaOi > 0 ? "Fresh Writing" : "OI Unwinding";
    console.log(`  ${s.timeIst} IST · ${s.strike} ${s.type} · ${signed(s.deltaOi)} (${kind}, OI ${fmt(s.oi)}) · Spot ${fmt(s.spotClose)}`);
  }

  console.log(`\nSession Low Candle Breakdown (${sessionLowBar.timeIst} IST · Low ${fmt(sessionLowBar.spot.low)}):`);
  console.log(
    `  Spot O/H/L/C: ${fmt(sessionLowBar.spot.open)} / ${fmt(sessionLowBar.spot.high)} / ${fmt(sessionLowBar.spot.low)} / ${fmt(sessionLowBar.spot.close)}`
    + ` · PCR ${sessionLowBar.pcr ?? "—"}`
    + (sessionLowBar.futures ? ` · Fut ${fmt(sessionLowBar.futures.close)} (OI Δ ${signed(sessionLowBar.futures.deltaOi)})` : ""),
  );
  const lowMoves = [];
  for (const [k, v] of Object.entries(sessionLowBar.strikes)) {
    if (v.ce?.deltaOi) lowMoves.push({ label: `${k} CE`, deltaOi: v.ce.deltaOi, oi: v.ce.oi });
    if (v.pe?.deltaOi) lowMoves.push({ label: `${k} PE`, deltaOi: v.pe.deltaOi, oi: v.pe.oi });
  }
  lowMoves.sort((a, b) => Math.abs(b.deltaOi) - Math.abs(a.deltaOi));
  for (const m of lowMoves.slice(0, 6)) {
    console.log(`  ${m.label.padEnd(9)} ΔOI ${signed(m.deltaOi)} (OI ${fmt(m.oi)})`);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
