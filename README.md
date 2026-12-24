# opening-bias-log

Pre-market and end-of-day opening-bias log, overnight RSS cues, and a live F&O option-chain guardrail.

The whole app runs on Railway at [https://railway.app](https://railway.app) (your service's generated domain). One Railway web service serves the UI (`/`), the live feed (`/market-feed.json`), and Telegram links all from the same domain. GitHub Pages and `GITHUB_TOKEN` syncing are optional.

## Local setup

```bash
npm install
copy .env.example .env
```

Fill `.env` with your own values. Never commit `.env`.

```bash
npm run test-alert
npm start
```

`npm run test-alert` rebuilds `market-feed.json` without pushing to GitHub or sending Telegram. `npm start` serves:

- `GET /` and `GET /index.html` (the app)
- `GET /health`
- `GET /market-feed.json`
- `GET /intraday-history?date=YYYY-MM-DD` (the intraday snapshot log; omit `date` for all kept days)
- `GET /simulate?date=YYYY-MM-DD&index=ALL&minStrength=3&slPts=80&trailPts=20` (replays a stored day; see below)
- `GET /simulator` or `/simulator.html` (interactive replay UI, linked from the top nav of every page)
- `POST /trigger` with header `x-trigger-secret: <TRIGGER_SECRET>` (add `?force=1` to bypass the time window)
- `POST /nightly-prep` with the same header

`npm run nightly-prep -- --dry-run` previews the nightly wrap locally without sending Telegram.

## Railway ($5 Hobby Plan)

1. Create a Railway project from this GitHub repo.
2. On the web service, set **Custom Start Command** to `npm start` and **Healthcheck Path** to `/health` in the dashboard (`railway.toml` does not set them, so the cron service isn't affected).
3. Add the environment variables below.
4. Generate a public domain for the web service and open it. That URL is the app.
5. Create a cron service (for example `fno-cron-worker`) from the same repo with start command `npm run trigger` and the 15-minute schedule below. Give it `FEED_SERVER_URL` (the web service URL) and `TRIGGER_SECRET`.
6. Create a second cron service (for example `nightly-prep-worker`) with start command `npm run nightly-prep`, schedule `32 15 * * 1-5` (9:02 PM IST), and the same `FEED_SERVER_URL` and `TRIGGER_SECRET`. Railway allows one schedule per service, which is why it is separate.
7. Create a third cron service (for example `preopen-movers-worker`) with start command `npm run preopen-movers`, schedule `41 3 * * 1-5` (9:11 AM IST), and the same `FEED_SERVER_URL` and `TRIGGER_SECRET`.
8. Create a fourth cron service (for example `preopen-review-worker`) with start command `npm run preopen-review`, schedule `10 10 * * 1-5` (3:40 PM IST), and the same `FEED_SERVER_URL` and `TRIGGER_SECRET`.

Cron services must call the web service (`/trigger`, `/nightly-prep`) and never write the feed themselves. Each Railway service has its own disk, so a feed written by the cron container would never reach the web service that serves the page.

### Cron schedule

Use one Railway cron expression (UTC, Monday–Friday):

```text
*/15 3-10 * * 1-5
```

It fires every 15 minutes, at IST :00, :15, :30 and :45, as a fallback. During market hours the 1-minute loop inside the web service (see [Intraday alerts](#intraday-alerts-one-line-each)) does the intraday work, so the cron mainly covers the pre-market and post-market summaries and recovery after an outage. Runs before 09:00 or after 15:50 IST exit cleanly without doing anything (both `npm run trigger` and `POST /trigger` check), so the effective cron runs are **9:00 AM through 3:45 PM IST**. Pass `--force` to `npm run trigger` or `npm run update-feed` to bypass the window for a manual test. `--dry-run` always runs, never sends Telegram, and doesn't write the history. The page's manual "Live F&O" button always forces.

| IST time | Phase | Telegram |
| --- | --- | --- |
| 09:00–09:14 | `PRE_MARKET` | 🌅 PRE-MARKET CHECK, every run |
| 09:15–15:35 | `INTRADAY_5M` | 🚀 / 🛡️ / 🏁 one-line events per index, only when a signal event happens |
| 15:36–15:50 | `POST_MARKET` | 🏁 POST-MARKET EOD WRAP, every run |

`ALERT_PHASE=INTRADAY_15M` is still accepted and treated as `INTRADAY_5M`.

### Intraday alerts (one line each)

The 1-minute loop runs the full feed (option chains, 4-Edge, signal events) every 60 seconds between 09:15 and 15:30 IST, but only while the ticker is enabled. A run is skipped if another run is in progress or one finished in the last 45 seconds. Each run's signal events go to Telegram as one line per event per index. There are no snapshot or trade-plan messages intraday:

- `🚀 ENTRY · NIFTY · Bias CE 🟢 · 24000 CE · Strength 3/4`: a signal opens when the bias side has at least 3 of 4 groups agreeing. It is not opened if the spot is already beyond the stop.
- `🛡️ CONTINUE HOLDING · NIFTY · Bias CE 🟢 · Strength 3/4 (+20 pts)`: fires at a profit milestone (NIFTY +20 / +35, BANK NIFTY +50 / +90, SENSEX +65 / +120 points) or at most once every 15 minutes while the signal stays open. Milestones are measured from the activation spot when the entry trigger fired, otherwise from the spot when the signal opened.
- `🏁 EXIT · NIFTY · Bias CE 🟢 · Strength 0/4 (REVERSAL_CE_TO_PE | +30 pts)`: fires on a reversal (`REVERSAL_{old}_TO_{new}`), on weakening below 3/4 (`MOMENTUM_LOST_NEUTRAL`), on a hard stop-loss breach (`HARD_SL_BREACHED`, checked on every KiteTicker tick and every feed run), or at the 15:25 IST close (`EOD_SESSION_CLOSE`).

Every signal line is stored in SQLite (see below), so the detailed entry trigger, target zone, hard stop-loss, VWAP, basis, heavyweights, and MFE can be viewed on `performance.html` without any extra Telegram traffic.

`PRE_MARKET` and `POST_MARKET` summaries are still sent on their cron runs (09:00–09:14 and 15:36–15:50 IST). The old `telegram-gate-state.json` file in the OS temp directory is no longer used for intraday alerts.

### Intraday history (SQLite + `intraday-history.json`)

Every non-dry run, including each 1-minute run, writes one row to the `intraday_snapshots` table in `trading.db` (`/data/trading.db` on Railway). The row holds the spot, Max Pain, PCR, walls, 4-Edge metrics, bias side and strength for each of NIFTY, BANKNIFTY and SENSEX, plus `telegramSent` and `skipReason`. Two rows with the same IST timestamp are stored once. Signal lifecycle rows go to `bias_signals` with the entry trigger, target zone, hard stop-loss, the context in `details_json` (VWAP, basis, heavyweights, PCR, Max Pain, 4-Edge summary), and the milestone flags. SQLite keeps snapshots for 30 days.

The JSON file below is written by cron runs only, so the 1-minute runs don't rewrite it. It keeps the last 7 trading days of entries in the repo root: `timestampIst`, `dateIst`, `phase`, `vix`, heavyweights green/total, and for each index the spot, Max Pain, PCR and its change, near and outer walls, bias side, score, group votes, and 4-edge metrics (basis, basis change and trend, future vs VWAP, depth ratio, straddle value and % change, pinning). Each entry also records `telegramSent` and `skipReason` (`NEUTRAL`, `FNO_ERROR: …`, or `TELEGRAM_ERROR: …`).

When `GITHUB_TOKEN` is set, the file is synced after every cron run (not the 1-minute runs) through the GitHub Contents API to the `intraday-history` branch (override with `INTRADAY_HISTORY_BRANCH`). Keeping it off `main` avoids a commit to the deploy branch on every run. After a redeploy wipes the disk, the file is restored from that branch on the next run or read.

Read it with `GET /intraday-history?date=2026-12-22` (one IST day) or `GET /intraday-history` (all kept days). The response is `{ ok, date, count, entries }`.

### Day replay & signal simulator (`scripts/simulate-day.js`)

`npm run simulate -- --date=2026-12-24 --index=ALL --minStrength=3` replays one IST day (default: today) through the ENTRY → CONTINUE HOLDING → EXIT state machine in memory. It never touches the live `bias_signals` rows. It prints the event timeline, a trade log, and a summary (total trades, win rate, net index points secured, total peak points available). Add `--json` for the raw result. `GET /simulate` takes `date`, `index` (`NIFTY`, `BANKNIFTY`, `SENSEX` or `ALL`), `minStrength` (3 or 4), `slPts` (fixed stop scale: NIFTY's stop distance in points, default 80; BANK NIFTY and SENSEX scale proportionally, `0` disables) and `trailPts` (trail milestone in points, default 20, `0` disables). It returns `{ ok, date, availableDates, bars, events, trades, summary, byIndex, indices, slPts, trailPts, source, barCount, ... }`, where `availableDates` lists every stored day (newest first) and `bars` is the per-minute spot and side for each index.

The browser UI at `/simulator` loads the same endpoint. Its Run Full Day, Play (300 ms per bar) and Step controls reveal the alert stream and trade scorecard up to the cursor. Open trades show the peak and secured points known so far, never future values. A trade's stop follows the rules above; the trail rule is: once the trade's profit reaches `trailPts`, its stop moves to the entry spot, but never looser than the fixed stop. `slPts` scales the fixed stop for every index: the stop distance is `INDEX_CONFIG[index].slPts × slPts / 80`, so the default `80` gives NIFTY 80, BANK NIFTY 200 and SENSEX 260 points. Setting both to `0` reproduces the earlier results from before these parameters existed.

- **Bars:** the SQLite `intraday_snapshots` rows for the date, in insertion order; otherwise `intraday-history.json`; otherwise `oi-history-<date>.json`. Only 09:15–15:30 IST bars are used, one per minute.
- **Rules:** a trade opens when one side has at least `minStrength` groups and more than the other side (and the straddle isn't pinning). Its stop is always `entrySpot ∓ INDEX_CONFIG[index].slPts × slMultiplier` (NIFTY 80, BANK NIFTY 200, SENSEX 260; `slMultiplier` defaults to `slPts / 80`), never the stop stored in the snapshot. It records milestones at NIFTY +20 / +35, BANK NIFTY +50 / +90, SENSEX +65 / +120 points from the entry spot. It closes on `HARD_SL_BREACHED`, `TREND_REVERSAL`, `TREND_WEAKENED_NEUTRAL` (immediately at 1/4 or less, or after two consecutive bars at 2/4), or `EOD_SESSION_CLOSE` (15:25 IST or the last bar), checked in that order. A reversal opens the new side on the same bar. When a day's first stored bar is after 09:20, `/simulate` backfills the missing morning 5-minute bars from Kite historical candles into `intraday_snapshots` (needs a working Kite session).
- **Levels:** snapshots saved from now on carry the exact entry trigger, hard stop-loss and premium. Older snapshots rebuild them from the stored near walls with the live formula (`levelsSource: "walls"`). Option points are only available when the entry strike's premium exists at entry and exit (always for `oi-history` files, rarely for older snapshots).
- **oi-history files** cover NIFTY only and have no 4-group score, so strength is a proxy from OI flow, PCR trend, futures vs VWAP with basis, and spot momentum.

### What each run pulls and sends

Each run quotes the nearest-expiry Nifty and Bank Nifty option chains (±1000 points) from the NFO instruments dump, the nearest-expiry SENSEX option chain (±2,500 points, 100-point strikes) from the BFO dump, India VIX, the current-month NIFTY, BANKNIFTY (NFO) and SENSEX (BFO) futures, and six heavyweights (HDFCBANK, ICICIBANK, RELIANCE, INFY, TCS, BHARTIARTL). The 5-minute changes compare against the previous snapshot from the same day.

| Signal | What it measures |
| --- | --- |
| Option chain | Max Pain and its distance, PCR with its 5m change, near and outer OI walls (Lakhs/Crores), largest ATM OI unwind or writing |
| Futures basis | `future − spot` and its 5m change. Expanding with the future above VWAP suggests long buildup; expanding below VWAP is a cash-led drop (futures lagging); compressing warns of a trap rally |
| Heavyweights | How many of the six are green versus yesterday's close |
| ATM straddle | ATM CE + PE premium and its 5m % change (the plain premium when the ATM strike shifted). A drop of 6% or more flags pinning/premium crush. Also shows put-minus-call IV skew two strikes out (Black-76) |
| Futures VWAP and depth | Future versus its VWAP, the buy/sell depth ratio, and the 5m volume compared with its recent average |

The bias needs 3 of 4 groups to agree, otherwise it is `NEUTRAL / NO TRADE`. A 6% or bigger straddle crush always forces `NEUTRAL / NO TRADE`.

| Group | CE (bullish) | PE (bearish) |
| --- | --- | --- |
| OI flow | PCR ≥ 1.05, PCR 5m change ≥ +0.04, or near call OI unwinding | PCR ≤ 0.78, PCR 5m change ≤ −0.04, or near put OI unwinding |
| Max Pain | Spot above Max Pain | Spot below Max Pain |
| Futures | Basis expanding and future above VWAP | Basis compressing and future below VWAP |
| Breadth | At least 4/6 heavyweights green and buy depth > sell depth | At most 2/6 green and sell depth > buy depth |

PRE_MARKET and POST_MARKET runs send two Telegram messages back to back. Intraday runs send only the one-line events above. The first is the snapshot: VIX, heavyweights, and each index's option chain plus edge lines. The second is the trade plan, starting with `🎯 BIAS: CE` / `PE` / `NEUTRAL / NO TRADE`, and shows the suggested strike, entry trigger, target zone, hard stop-loss, and a one-line 4-edge summary. CE suggests the ITM strike just below spot and PE the strike just above (50-point steps for Nifty, 100 for Bank Nifty and Sensex). Nifty and Bank Nifty enter on a 5-min close beyond the near wall and target the next strikes toward the outer wall, with the hard stop-loss 80 / 200 points back from the trigger. SENSEX uses a ±700-point near-wall band and fixed offsets: entry at near call wall + 30 (CE) or near put wall − 30 (PE), target 150–250 points beyond entry, hard stop-loss 250 points back from entry. If the BFO download or SENSEX quotes fail, the SENSEX block shows as unavailable (`fnoAlert.sensexError`) and NIFTY / BANKNIFTY still go out. NEUTRAL says "NONE — Stay Flat" and lists the breakout and breakdown strikes.

### NIFTY 50 live watch (`/watch.html`)

The web service holds one Kite WebSocket (`KiteTicker`, LTP mode) for `NSE:NIFTY 50` (token `256265`) from 08:59 to 15:50 IST on weekdays. It connects and disconnects on its own and needs no cron. The page streams ticks over `GET /ws-watcher/stream` (Server-Sent Events) and falls back to polling `GET /ws-watcher/status`.

Watch Above defaults to the Nifty near call wall (or the outer call wall) and Watch Below to the near put wall (or the outer put wall). You can override both on the page; overrides live in server memory and reset to the OI walls on redeploy. When spot comes within ±10 points of a level, or crosses it, the server confirms with a REST quote and sends a Telegram alert, at most once per level every 15 minutes.

Saving levels (`POST /ws-watcher/levels`), resetting them (`POST /ws-watcher/levels/reset`), and pausing the ticker (`POST /ws-watcher/enabled`) need the `x-trigger-secret` header. Set `WS_WATCHER_ENABLED=false` to keep the ticker off by default.

### Paper & live order execution (`scripts/order-executor.js`)

A confirmed NIFTY level cross (not a "near" alert) creates a trade idea: BUY the ATM weekly NIFTY option, CE on a cross above Watch Above, PE on a cross below Watch Below. The order is LIMIT at option LTP + 1% (rounded up to the tick), product MIS. Ideas are only taken between 09:15 and 15:15 IST, and only up to the daily limit.

- **PAPER** (the default, and what the server always boots into): the limit is the best ask + 1.5 at signal time. One quote later the fresh ask is checked against that limit: the trade fills at the ask (`OPEN`), or is logged as `UNFILLED_MISSED` if the ask ran above the limit or the book was empty. While a trade is open, a 3-second monitor reads the best bid and tracks live P&L net of ₹55 per lot in charges. It exits at bid − 0.5 on `TARGET_HIT` (default +50%), `SL_HIT` (default −25%), `EOD_TIME_EXIT` (15:25 IST), or `MANUAL_EXIT` (the **⏹ Close Paper Trade Now** button, `POST /orders/close-paper`). Only one paper trade is open at a time.
- **Paper persistence:** trades are written to `paper-trades.json` in the repo root, and also to `/data/paper-trades.json` when a Railway volume is mounted at `/data`. With `GITHUB_TOKEN` set, every open and close also syncs to the `PAPER_TRADES_BRANCH` branch (default `paper-trades`), which is restored on boot when the local disk is empty. That branch is separate from `main`, so trade syncs never trigger a Railway redeploy.
- **LIVE + ⚡ Auto-Fire** (`executionStyle: "AUTO"`, the default style): a level cross places a MIS LIMIT buy at the best ask + 3 immediately, with no confirmation. It is skipped (`AUTO_SKIPPED`) when the book has no ask or the ask is more than 10% above LTP. Telegram gets "🤖 AUTO LIVE ENTRY EXECUTED … | Order ID #…", and positions are re-synced at once.
- **LIVE + 👆 1-Click Confirm** (`executionStyle: "CONFIRM"`): the trade is only staged (`STAGED_AWAITING_CONFIRM`) for 3 minutes, and Telegram gets a "⚠️ LIVE ORDER STAGED" message. Nothing is sent to Kite until you click **✅ Confirm & Place Live Order** on `watch.html`. On confirm, the server re-quotes the option. If the premium moved more than 5%, it re-prices the order and asks you to confirm again; otherwise it places `POST /orders/regular`. Manual dashboard orders always use this staged flow.
- **OPS guard:** every Kite order (entries and auto-exits) passes `enforceOpsLimit()`, a sliding window of at most 5 orders per rolling second, half of Kite's 10/sec cap. Entries are also at least 1 second apart.

Limits: max orders per day (default 4, hard cap 5) and lots per order (default 1, hard cap 5), counted separately for paper and live. The daily cap applies to entries only, never to exits. Daily state (including the execution style and auto-exit amounts) lives in `os.tmpdir()/order-exec-state.json` and resets each IST day; mode always boots PAPER.

#### Combined P&L auto-exit (`scripts/position-watcher.js`)

While LIVE, Kite positions (`GET /portfolio/positions`, NFO and BFO) sync every 10 seconds and right after every live entry. Open position tokens are added to the live ticker, so the combined P&L (`(sell − buy) + qty × LTP × multiplier`, summed) updates on every tick. Set the **Combined profit target (+₹)** and/or **Combined max loss (−₹)** on `watch.html`; both are off until set. When LIVE + Auto-Fire (or LIVE with `AUTO_EXIT_ON_TARGET=true`) and the combined P&L crosses either amount between 09:15 and 15:30 IST, `exitAllKitePositions()` closes every open NFO/BFO position with LIMIT orders 3% through LTP, 200 ms apart, through the OPS guard and static-IP proxy. Telegram gets "💰 AUTO TARGET LOCKED (+₹…)" or "🛡️ AUTO LOSS CAPPED (−₹…)". This also closes positions opened outside this app. It fires once per day; changing an amount re-arms it.

Kite only accepts orders from the static IP registered in your Kite Connect app. On Railway, set `ZERO_IP_PROXY_URL` (`https://zeroip.snipy.in:8443`), `ZERO_IP_API_KEY`, and optionally `ZERO_IP_IPV6` (or `OUTBOUND_PROXY_URL` for a generic `http://user:pass@host:port` proxy). Only live order POSTs go through it, using `undici` `ProxyAgent`.

Authenticated routes (`x-trigger-secret`):
- `POST /orders/mode` with `{mode: "LIVE", confirm: "LIVE"}`, `{mode: "PAPER"}`, `{executionStyle: "AUTO", confirm: "AUTO"}` or `{executionStyle: "CONFIRM"}`
- `POST /orders/settings` with `{maxOrdersPerDay, defaultLots, stopLossPct, targetPct, combinedTargetRupees, combinedMaxLossRupees}` (send `null` for a rupee amount to turn it off)
- `POST /orders/close-paper`
- `POST /orders/confirm` with `{id}`
- `POST /orders/cancel`

Executor status is included in `/ws-watcher/status` and the SSE stream, and is also available on its own at `GET /orders/status`.

### Pre-open movers (9:11 AM IST)

`npm run preopen-movers` runs once on weekdays at 9:11 AM IST, after NSE's pre-open session has settled and before the 9:15 bell. It quotes the same liquid stock futures' cash lines (`NSE:SYMBOL`), ranks the Top 5 gainers and losers by gap versus the previous close, tags each with last night's OI buildup, and saves the result as `fnoAlert.preOpenMovers`. It then sends a short 🌅 Telegram message.

If the quotes don't carry today's trade date (pre-open not published yet, or a market holiday), the job skips without saving or sending. Pass `--force` to override. Each run keeps today's pre-open movers and drops yesterday's. `--dry-run` previews without saving or sending.

### Pre-open vs close review (3:40 PM IST)

`npm run preopen-review` runs once on weekdays after the close. It reads today's 9:11 Top 5 gainers and losers, quotes the same cash lines after the close, and compares what the 9:11 signal expected with what happened:

- **Expected:** the 9:11 gap and strength tag. High Conviction and Heavy Supply expect the gap to hold. Thin / Fade Risk expects it to reverse. Moderate makes no call.
- **Happened:** the day move versus the previous close, and the move since 9:11 (the 9:11 price to the close). A move under 0.5% counts as flat.
- **Verdict:** ✅ as expected, ❌ missed, ➖ flat, or no call.

It saves the result as `fnoAlert.preOpenReview`, shows it in the Movers card, and sends a 🔍 Telegram summary with the hit rate. It skips before 3:30 PM IST, if the stored snapshot isn't from today, or if the close quotes aren't from today's session. Pass `--force` to override. `--dry-run` previews without saving or sending.

### Nightly prep (9:02 PM IST)

`npm run nightly-prep` quotes the current-month futures of every F&O stock, keeps the 120 most liquid, and ranks the top 5 gainers and losers versus the previous close. Each mover is tagged Long Buildup · CE, Short Covering · CE, Short Buildup · PE, or Long Unwinding · PE. The tags compare against the previous night's stored OI. On the first night, which has no stored OI yet, they are estimated from the day's OI range. "Stocks in News" headlines are added from Google News RSS, the result is saved as `nightlyPrep` in `market-feed.json`, and the wrap is sent to Telegram. When `FEED_SERVER_URL` is set the script calls the web service's `/nightly-prep`; pass `--local` to run it in-process instead.

### Prior-day high / low and price structure (`scripts/price-structure.js`)

Nightly prep and the feed update read the last completed daily candles for NIFTY 50 (`256265`), NIFTY BANK (`260105`) and SENSEX (`265`) from Kite Historical (`day` interval; needs the historical-data add-on). Today's candle counts only after 15:30 IST. For each index, `market-feed.json` gets `priceStructure.indices.<NAME>` with `pdh`, `pdl`, `pdc`, the session before it (`prev2High`, `prev2Low`, `prev2ChangePct`), a `structureTag`, and a `guardrailNote`. The rules are checked in this order:

- `BEARISH_INSIDE_CONTINUATION`: the session before fell at least 0.6%, and the prior day was inside it (`pdh < prev2High`, `pdl >= prev2Low`).
- `BULLISH_INSIDE_CONTINUATION`: the session before rose at least 0.6%, and the prior day held inside it (`pdl > prev2Low`, `pdh <= prev2High`).
- `DOWNTREND_LH_LL`: lower high and lower low.
- `UPTREND_HH_HL`: higher high and higher low.
- `NONE`: anything else (no guardrail note).

The feed update recomputes it once in the morning and once after the close, and a failed fetch is retried every 30 minutes. The notes are added to the 9:02 PM nightly prep and the pre-market Telegram summary. `index.html` and `watch.html` show the notes in a banner before 09:30 IST, and show PDH / PDL in every index card (`index.html`) or in a strip under the header (`watch.html`).

### Environment variables

| Name | Purpose |
| --- | --- |
| `KITE_API_KEY` | Zerodha Kite Connect API key |
| `KITE_API_SECRET` | Zerodha Kite Connect API secret |
| `KITE_USER_ID` | Zerodha client ID |
| `KITE_PASSWORD` | Zerodha password for the automated morning login |
| `KITE_TOTP_SECRET` | Base32 TOTP secret from Kite 2FA setup |
| `KITE_ACCESS_TOKEN` | Optional. Used directly when it is still valid for today's IST date |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `TELEGRAM_CHAT_ID` | `6030555886` |
| `GITHUB_TOKEN` | Optional. PAT with `contents:write`; omit it to skip GitHub commits entirely |
| `GITHUB_REPO` | Optional. `apmallika9/opening-bias-log` |
| `INTRADAY_HISTORY_BRANCH` | Optional. Branch that `intraday-history.json` syncs to; defaults to `intraday-history` |
| `TRIGGER_SECRET` | Shared secret for `POST /trigger` and `POST /nightly-prep` (web service and both cron services) |
| `PUBLIC_URL` | Optional. Link used in Telegram alerts; defaults to the Railway public domain |
| `FEED_SERVER_URL` | Cron services only. Web service URL that `npm run trigger` and `npm run nightly-prep` call |
| `PORT` | Set automatically by Railway |

Kite access tokens are cached in the OS temp directory as `kite-session.json` and reused for the rest of the IST trading day. The NFO instruments CSV is cached the same way.

## UI

Open the Railway URL and enable audio/desktop alerts. The page loads `./market-feed.json` from the same domain by default. The URL box is only an optional override, for example when you open the page from GitHub Pages. The banner polls every 60 seconds and shows a stale-data badge if the snapshot is more than 20 minutes old during 9:15 AM – 3:30 PM IST. Each index card shows the same bias badge as Telegram with its score, suggested strike, entry, target and stop-loss, plus the futures basis, VWAP/depth/volume, and straddle/IV-skew lines. The page is served with `Cache-Control: no-cache`, so a redeploy shows up on the next reload.

The existing GitHub Action still refreshes overnight RSS news and `events-seed.json` at 7:45 AM IST on weekdays.
