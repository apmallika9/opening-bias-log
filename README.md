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
- `POST /trigger` with header `x-trigger-secret: <TRIGGER_SECRET>`

## Railway ($5 Hobby Plan)

1. Create a Railway project from this GitHub repo.
2. On the web service, set **Custom Start Command** to `npm start` and **Healthcheck Path** to `/health` in the dashboard (`railway.toml` does not set them, so the cron service isn't affected).
3. Add the environment variables below.
4. Generate a public domain for the web service and open it. That URL is the app.
5. Create a cron service (for example `fno-cron-worker`) from the same repo with start command `npm run trigger` and the cron schedule below. Give it `FEED_SERVER_URL` (the web service URL) and `TRIGGER_SECRET`.

The cron service must call the web service's `/trigger` and not run `npm run update-feed` itself. Each Railway service has its own disk, so a feed written by the cron container would never reach the web service that serves the page.

### Cron schedule

Use one Railway cron expression (UTC, Monday–Friday):

```text
2,17,32,47 3-10 * * 1-5
```

It fires every 15 minutes at `:02`, `:17`, `:32`, and `:47` IST. The script skips any run outside 09:00–15:52 IST, so the effective alerts run from **9:02 AM through 3:47 PM IST**. Pass `--force` to `npm run trigger` or `npm run update-feed` to bypass the window for a manual test. `--dry-run` always runs and never sends Telegram.

| IST time | Phase | Telegram header |
| --- | --- | --- |
| 09:00–09:14 | `PRE_MARKET` | 🌅 PRE-MARKET CHECK |
| 09:15–15:35 | `INTRADAY_15M` | 📊 15-MIN F&O PULSE |
| 15:36–15:52 | `POST_MARKET` | 🏁 POST-MARKET EOD WRAP |

Each alert shows a `CE`, `PE`, or `NEUTRAL / RANGE` bias per index, PCR with its 15-minute change, Max Pain distance, near-spot and outer OI walls in Lakhs/Crores, and one guardrail line.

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
| `TRIGGER_SECRET` | Shared secret for `POST /trigger` (web service and cron service) |
| `PUBLIC_URL` | Optional. Link used in Telegram alerts; defaults to the Railway public domain |
| `FEED_SERVER_URL` | Cron service only. Web service URL that `npm run trigger` calls |
| `PORT` | Set automatically by Railway |

Kite access tokens are cached in the OS temp directory as `kite-session.json` and reused for the rest of the IST trading day. The NFO instruments CSV is cached the same way.

## UI

Open the Railway URL and enable audio/desktop alerts. The page loads `./market-feed.json` from the same domain by default. The URL box is only an optional override, for example when you open the page from GitHub Pages. The banner polls every 60 seconds and shows a stale-data badge if the snapshot is more than 20 minutes old during 9:15 AM – 3:30 PM IST. Each index card shows the same `CE` / `PE` / `NEUTRAL` bias badge as Telegram.

The existing GitHub Action still refreshes overnight RSS news and `events-seed.json` at 7:45 AM IST on weekdays.
