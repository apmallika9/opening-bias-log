import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import dotenv from "dotenv";
import { FEED_PATH, ROOT } from "./feed-store.js";
import { runNightlyPrep } from "./nightly-prep.js";
import { runPreOpenMovers } from "./preopen-movers.js";
import { runUpdateFeed } from "./update-feed.js";

dotenv.config();

const INDEX_PATH = path.join(ROOT, "index.html");
const PORT = Number(process.env.PORT) || 3000;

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
  "/trigger": () => runJob("update-feed", () => runUpdateFeed({ dryRun: false })),
  "/nightly-prep": () => runJob("nightly-prep", () => runNightlyPrep({ dryRun: false })),
  "/preopen-movers": ({ force }) => runJob("preopen-movers", () => runPreOpenMovers({ dryRun: false, force })),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    send(res, 204, "");
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = fs.readFileSync(INDEX_PATH, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(html);
    } catch {
      send(res, 500, { ok: false, error: "index.html unavailable" });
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

  if (req.method === "POST" && JOBS[url.pathname]) {
    const secret = process.env.TRIGGER_SECRET;
    if (!secret || req.headers["x-trigger-secret"] !== secret) {
      send(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      const result = await JOBS[url.pathname]({ force: url.searchParams.get("force") === "1" });
      send(res, 200, { ok: true, result });
    } catch (err) {
      send(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  send(res, 404, { ok: false, error: "not found" });
});

server.listen(PORT, () => {
  console.log(`opening-bias-log server listening on ${PORT}`);
});
