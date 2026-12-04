import fs from "node:fs";
import path from "node:path";

const RSS_FEEDS = [
  {
    tag: "India / GIFT",
    url: "https://news.google.com/rss/search?q=Nifty+Sensex+GIFT+Nifty+market+today&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Macro / Rates",
    url: "https://news.google.com/rss/search?q=RBI+Rupee+inflation+FII+DII+India+markets&hl=en-IN&gl=IN&ceid=IN:en",
  },
  {
    tag: "Global / Crude",
    url: "https://news.google.com/rss/search?q=US+markets+crude+oil+Fed+overnight&hl=en-IN&gl=IN&ceid=IN:en",
  },
];

function decodeEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function parseRssItems(xml, tag, cutoffMs) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
    const pubDateMatch = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block);
    if (!titleMatch) continue;

    const rawTitle = decodeEntities(titleMatch[1]);
    // Google News RSS titles often end with " - Source Name"
    const cleanedTitle = rawTitle.replace(/\s+-\s+[^-]+$/, "").trim();
    const pubMs = pubDateMatch ? Date.parse(decodeEntities(pubDateMatch[1])) : Date.now();

    if (!Number.isNaN(pubMs) && pubMs < cutoffMs) continue;
    if (cleanedTitle) {
      items.push({ tag, text: cleanedTitle, pubMs: Number.isNaN(pubMs) ? Date.now() : pubMs });
    }
  }
  return items;
}

async function run() {
  const now = Date.now();
  // ~18 hours back covers previous afternoon/evening post-market through early morning IST
  const cutoffMs = now - 18 * 60 * 60 * 1000;
  const collected = [];

  for (const feed of RSS_FEEDS) {
    try {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MarketPreOpenBot/1.0)" },
      });
      if (!res.ok) continue;
      const xml = await res.text();
      collected.push(...parseRssItems(xml, feed.tag, cutoffMs));
    } catch {
      // Keep running even if one feed temporarily fails
    }
  }

  // Deduplicate by normalized headline text and keep newest first
  const seen = new Set();
  const news = collected
    .sort((a, b) => b.pubMs - a.pubMs)
    .filter((item) => {
      const key = item.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8)
    .map(({ tag, text }) => ({ tag, text }));

  const todayStr = new Date().toISOString().slice(0, 10);
  const seedPath = path.resolve("events-seed.json");
  let events = [];
  if (fs.existsSync(seedPath)) {
    const seeded = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    if (Array.isArray(seeded)) {
      events = seeded
        .filter((ev) => !ev.date || ev.date >= todayStr)
        .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    }
  }

  const output = {
    updatedAt: new Date().toISOString(),
    news,
    events,
  };

  fs.writeFileSync(path.resolve("market-feed.json"), JSON.stringify(output, null, 2) + "\n");
}

run();
