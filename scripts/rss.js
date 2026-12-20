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
    // Google News RSS titles end with " - Source Name"
    const cleanedTitle = rawTitle.replace(/\s+-\s+[^-]+$/, "").trim();
    const pubMs = pubDateMatch ? Date.parse(decodeEntities(pubDateMatch[1])) : Date.now();

    if (!Number.isNaN(pubMs) && pubMs < cutoffMs) continue;
    if (cleanedTitle) {
      items.push({ tag, text: cleanedTitle, pubMs: Number.isNaN(pubMs) ? Date.now() : pubMs });
    }
  }
  return items;
}

export async function fetchRssHeadlines(feeds, { cutoffMs, limit }) {
  const collected = [];
  for (const feed of feeds) {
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

  const seen = new Set();
  return collected
    .sort((a, b) => b.pubMs - a.pubMs)
    .filter((item) => {
      const key = item.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit)
    .map(({ tag, text }) => ({ tag, text }));
}
