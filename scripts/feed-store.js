import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_FEED_PATH = path.join(ROOT, "market-feed.json");
const DATA_DIR = "/data";
const VOLUME_FEED_PATH = path.join(DATA_DIR, "market-feed.json");

// With a Railway volume mounted at /data the feed lives there, so it survives redeploys.
// Without one, it stays in the repo folder as before.
export const FEED_ON_VOLUME = fs.existsSync(DATA_DIR);
export const FEED_PATH = FEED_ON_VOLUME ? VOLUME_FEED_PATH : REPO_FEED_PATH;

function feedUpdatedAt(file) {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(file, "utf8")).updatedAt) || 0;
  } catch {
    return 0;
  }
}

// Seed the volume from the repo copy on boot, and again after any deploy that ships a newer repo
// feed (for example the GitHub Actions pre-market job), so repo-side updates still reach the server.
if (FEED_ON_VOLUME && fs.existsSync(REPO_FEED_PATH)) {
  const repoAt = feedUpdatedAt(REPO_FEED_PATH);
  const volumeAt = fs.existsSync(VOLUME_FEED_PATH) ? feedUpdatedAt(VOLUME_FEED_PATH) : -1;
  if (repoAt > volumeAt) {
    fs.copyFileSync(REPO_FEED_PATH, VOLUME_FEED_PATH);
    console.log(`Feed seeded to ${VOLUME_FEED_PATH} from repo copy`);
  }
}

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

function githubRepoConfig() {
  return {
    token: process.env.GITHUB_TOKEN,
    repo: process.env.GITHUB_REPO || "apmallika9/opening-bias-log",
  };
}

export async function getRepoFile(filePath, branch) {
  const { token, repo } = githubRepoConfig();
  if (!token) return null;
  const { res, json } = await githubRequest(
    `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`,
    token,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(json?.message || `GitHub read failed (${res.status})`);
  return { content: Buffer.from(json.content || "", "base64").toString("utf8"), sha: json.sha };
}

async function ensureBranch(repo, token, branch) {
  const base = `https://api.github.com/repos/${repo}/git`;
  const existing = await githubRequest(`${base}/ref/heads/${branch}`, token);
  if (existing.res.ok) return;
  const main = await githubRequest(`${base}/ref/heads/main`, token);
  if (!main.res.ok) throw new Error(main.json?.message || `GitHub main ref lookup failed (${main.res.status})`);
  const created = await githubRequest(`${base}/refs`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: main.json.object.sha }),
  });
  // 422 means another writer created it first.
  if (!created.res.ok && created.res.status !== 422) {
    throw new Error(created.json?.message || `GitHub branch create failed (${created.res.status})`);
  }
}

export async function putRepoFile(filePath, content, message, branch) {
  const { token, repo } = githubRepoConfig();
  if (!token) return { skipped: true, reason: "GITHUB_TOKEN not set" };
  await ensureBranch(repo, token, branch);
  const current = await getRepoFile(filePath, branch);
  const payload = {
    message,
    content: Buffer.from(content, "utf8").toString("base64"),
    branch,
    ...(current?.sha ? { sha: current.sha } : {}),
  };
  const put = await githubRequest(`https://api.github.com/repos/${repo}/contents/${filePath}`, token, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!put.res.ok) throw new Error(put.json?.message || `GitHub contents update failed (${put.res.status})`);
  return put.json;
}

export async function commitFeedToGithub(feedJson, message = "chore: update live market feed and F&O alert") {
  // Each commit to main redeploys the service and boots it back into PAPER, so the volume copy is the source.
  if (FEED_ON_VOLUME) return { skipped: true, reason: "feed stored on /data volume; not committed to main" };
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
