import dotenv from "dotenv";

dotenv.config();

const baseUrl = process.env.FEED_SERVER_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "");
const secret = process.env.TRIGGER_SECRET;

if (!baseUrl || !secret) {
  console.error("FEED_SERVER_URL and TRIGGER_SECRET must be set");
  process.exit(1);
}

const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/trigger`, {
  method: "POST",
  headers: { "x-trigger-secret": secret },
});
const body = await res.text();
console.log(res.status, body);
if (!res.ok) process.exitCode = 1;
