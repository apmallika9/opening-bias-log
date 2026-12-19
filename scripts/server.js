import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { runUpdateFeed } from "./update-feed.js";

dotenv.config();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FEED_PATH = path.join(ROOT, "market-feed.json");
const INDEX_PATH = path.join(ROOT, "index.html");
const PORT = Number(process.env.PORT) || 3000;

let memoryFeed = readFeedFromDisk();
let updateInFlight = null;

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

async function triggerUpdate() {
  if (updateInFlight) return updateInFlight;
  updateInFlight = runUpdateFeed({ dryRun: false })
    .then(({ feed, result }) => {
      memoryFeed = feed;
      return result;
    })
    .finally(() => {
      updateInFlight = null;
    });
  return updateInFlight;
}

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
        "Cache-Control": "no-store",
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
    memoryFeed = readFeedFromDisk();
    send(res, 200, memoryFeed);
    return;
  }

  if (req.method === "POST" && url.pathname === "/trigger") {
    const secret = process.env.TRIGGER_SECRET;
    const provided = req.headers["x-trigger-secret"];
    if (!secret || provided !== secret) {
      send(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      const result = await triggerUpdate();
      send(res, 200, { ok: true, result });
    } catch (err) {
      send(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  send(res, 404, { ok: false, error: "not found" });
});

server.listen(PORT, () => {
  memoryFeed = readFeedFromDisk();
  console.log(`opening-bias-log server listening on ${PORT}`);
});
