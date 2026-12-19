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
2. Set the start command to `npm start` (`railway.toml` already points the health check at `/health`).
3. Add the environment variables below.
4. Generate a public domain for the web service and open it. That URL is the app.
5. Create a cron service (for example `fno-cron-worker`) from the same repo with start command `npm run trigger` and the schedules below. Give it `FEED_SERVER_URL` (the web service URL) and `TRIGGER_SECRET`.

The cron service must call the web service's `/trigger` and not run `npm run update-feed` itself. Each Railway service has its own disk, so a feed written by the cron container would never reach the web service that serves the page.

### Cron schedules (IST → UTC)

| Alert | IST | Railway Cron (UTC, Mon–Fri) |
| --- | --- | --- |
| Pre-Market | 8:55 AM | `25 3 * * 1-5` |
| Intraday 9:30 AM | 9:30 AM | `0 4 * * 1-5` |
| Intraday every 30 min | 10:00 AM – 3:00 PM | `0,30 4-9 * * 1-5` |
| Intraday 3:00 PM | 3:00 PM | `30 9 * * 1-5` |
| Post-Market | 3:45 PM | `15 10 * * 1-5` |

The 9:30 AM slot is covered by `0 4 * * 1-5`. The 3:00 PM slot is covered by `30 9 * * 1-5`. Together with `0,30 4-9 * * 1-5`, that is every 30 minutes from 9:30 AM through 3:00 PM IST.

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

Open the Railway URL and enable audio/desktop alerts. The page loads `./market-feed.json` from the same domain by default. The URL box is only an optional override, for example when you open the page from GitHub Pages. The banner polls every 60 seconds and shows a stale-data badge if the snapshot is more than 35 minutes old during 9:15 AM – 3:30 PM IST.

The existing GitHub Action still refreshes overnight RSS news and `events-seed.json` at 7:45 AM IST on weekdays.
