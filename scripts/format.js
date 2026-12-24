export const PAGE_URL = process.env.PUBLIC_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/` : "https://railway.app");

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isMissing(n) {
  return n === null || n === undefined || !Number.isFinite(Number(n));
}

export function compactOi(n, { signed = false } = {}) {
  if (isMissing(n)) return "—";
  const v = Number(n);
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : (signed && v > 0 ? "+" : "");
  let body;
  if (abs >= 1e7) body = `${(abs / 1e7).toFixed(2)} Cr`;
  else if (abs >= 1e5) body = `${(abs / 1e5).toFixed(1)}L`;
  else if (abs >= 1e3) body = `${(abs / 1e3).toFixed(1)}K`;
  else body = String(Math.round(abs));
  return `${sign}${body}`;
}

export function fmtNum(n, digits = 2) {
  if (isMissing(n)) return "—";
  return Number(n).toLocaleString("en-IN", { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

export function fmtStrike(n) {
  if (isMissing(n)) return "—";
  return Number(n).toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

export function signed(n, digits = 2) {
  if (isMissing(n)) return "n/a";
  const value = Number(n);
  return `${value > 0 ? "+" : ""}${fmtNum(value, digits)}`;
}

export function signedPts(n) {
  if (isMissing(n)) return "n/a";
  const value = Math.round(Number(n));
  return `${value > 0 ? "+" : ""}${value.toLocaleString("en-IN")}`;
}

export function signedPct(n) {
  if (isMissing(n)) return "n/a";
  const value = Number(n);
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function fmtExpiry(expiry) {
  const date = new Date(`${expiry}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return expiry || "—";
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
}

export function istTimeLabel(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    // hour12: true renders 12:xx as "00" in en-GB; hourCycle h12 gives "12".
    hourCycle: "h12",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ${get("dayPeriod")} IST`;
}

export async function sendTelegramMessages(messages) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID || "6030555886";
  if (!token) {
    console.warn("TELEGRAM_BOT_TOKEN not set; skipping Telegram alert");
    return { skipped: true };
  }
  const sent = [];
  for (const text of messages) {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      throw new Error(body?.description || `Telegram send failed (${res.status})`);
    }
    sent.push(body.result?.message_id ?? null);
  }
  return { ok: true, messageIds: sent };
}
