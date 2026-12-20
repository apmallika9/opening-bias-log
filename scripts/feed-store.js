import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FEED_PATH = path.join(ROOT, "market-feed.json");

export function readFeed() {
  try {
    if (!fs.existsSync(FEED_PATH)) return {};
    return JSON.parse(fs.readFileSync(FEED_PATH, "utf8"));
  } catch {
    return {};
  }
}

export function writeFeed(feed) {
  const feedJson = `${JSON.stringify(feed, null, 2)}\n`;
  fs.writeFileSync(FEED_PATH, feedJson);
  return feedJson;
}

async function githubRequest(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "opening-bias-log",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { message: text }; }
  return { res, json };
}

export async function commitFeedToGithub(feedJson, message = "chore: update live market feed and F&O alert") {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "apmallika9/opening-bias-log";
  if (!token) {
    return { skipped: true, reason: "GITHUB_TOKEN not set" };
  }

  const contentsUrl = `https://api.github.com/repos/${repo}/contents/market-feed.json`;
  const current = await githubRequest(`${contentsUrl}?ref=main`, token);
  const payload = {
    message,
    content: Buffer.from(feedJson, "utf8").toString("base64"),
    branch: "main",
  };
  if (current.json?.sha) payload.sha = current.json.sha;

  const put = await githubRequest(contentsUrl, token, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!put.res.ok) {
    throw new Error(put.json?.message || `GitHub contents update failed (${put.res.status})`);
  }
  return put.json;
}
