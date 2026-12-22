import dotenv from "dotenv";
import { ALERT_WINDOW_LABEL, isWithinAlertWindow, istTimeLabel } from "./update-feed.js";

dotenv.config();

const force = process.argv.includes("--force");
if (!force && !isWithinAlertWindow()) {
  console.log(`Outside ${ALERT_WINDOW_LABEL} alert window (${istTimeLabel()}); skipping. Use --force to run anyway.`);
  process.exit(0);
}

const baseUrl = process.env.FEED_SERVER_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "");
const secret = process.env.TRIGGER_SECRET;

if (!baseUrl || !secret) {
  console.error("FEED_SERVER_URL and TRIGGER_SECRET must be set");
  process.exit(1);
}

const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/trigger${force ? "?force=1" : ""}`, {
  method: "POST",
  headers: { "x-trigger-secret": secret },
});
const body = await res.text();
console.log(res.status, body);
if (!res.ok) process.exitCode = 1;
