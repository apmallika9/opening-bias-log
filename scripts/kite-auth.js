import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

const SESSION_PATH = path.join(os.tmpdir(), "kite-session.json");
const KITE_LOGIN_URL = "https://kite.zerodha.com/connect/login";
const KITE_API_LOGIN = "https://kite.zerodha.com/api/login";
const KITE_API_TWOFA = "https://kite.zerodha.com/api/twofa";
const KITE_SESSION_TOKEN = "https://api.kite.trade/session/token";
const KITE_PROFILE = "https://api.kite.trade/user/profile";

export function istDateString(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function readSessionCache() {
  try {
    if (!fs.existsSync(SESSION_PATH)) return null;
    return JSON.parse(fs.readFileSync(SESSION_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeSessionCache(accessToken) {
  const payload = {
    date: istDateString(),
    accessToken,
    cachedAt: new Date().toISOString(),
  };
  fs.writeFileSync(SESSION_PATH, JSON.stringify(payload, null, 2));
  return payload;
}

function kiteHeaders(apiKey, accessToken) {
  return {
    "X-Kite-Version": "3",
    Authorization: `token ${apiKey}:${accessToken}`,
  };
}

async function isAccessTokenValid(apiKey, accessToken) {
  if (!apiKey || !accessToken) return false;
  try {
    const res = await fetch(KITE_PROFILE, { headers: kiteHeaders(apiKey, accessToken) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.status === "success";
  } catch {
    return false;
  }
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  storeFrom(response) {
    const raw = typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
    for (const cookie of raw) {
      const pair = cookie.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function kiteFetch(url, jar, options = {}) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (compatible; OpeningBiasLog/1.0)",
    ...(options.headers || {}),
  };
  const cookie = jar.header();
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(url, { ...options, headers, redirect: "manual" });
  jar.storeFrom(res);
  return res;
}

async function followForRequestToken(startUrl, jar) {
  let url = startUrl;
  for (let hop = 0; hop < 8; hop += 1) {
    const res = await kiteFetch(url, jar, { method: "GET" });
    const location = res.headers.get("location");
    const candidate = location || url;
    const tokenMatch = /[?&]request_token=([^&]+)/.exec(candidate);
    if (tokenMatch) return decodeURIComponent(tokenMatch[1]);
    if (!location) {
      const body = await res.text();
      const bodyMatch = /request_token=([A-Za-z0-9]+)/.exec(body);
      if (bodyMatch) return bodyMatch[1];
      break;
    }
    url = new URL(location, url).toString();
  }
  return null;
}

async function generateTotp(secret) {
  const OTPAuth = await import("otpauth");
  const totp = new OTPAuth.TOTP({
    issuer: "Zerodha",
    label: "Kite",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(String(secret || "").replace(/\s+/g, "")),
  });
  return totp.generate();
}

async function loginWithTotp() {
  const apiKey = process.env.KITE_API_KEY;
  const apiSecret = process.env.KITE_API_SECRET;
  const userId = process.env.KITE_USER_ID;
  const password = process.env.KITE_PASSWORD;
  const totpSecret = process.env.KITE_TOTP_SECRET;

  const missing = [
    ["KITE_API_KEY", apiKey],
    ["KITE_API_SECRET", apiSecret],
    ["KITE_USER_ID", userId],
    ["KITE_PASSWORD", password],
    ["KITE_TOTP_SECRET", totpSecret],
  ].filter(([, value]) => !value).map(([name]) => name);

  if (missing.length) {
    throw new Error(`Kite login missing env: ${missing.join(", ")}`);
  }

  const jar = new CookieJar();
  const loginUrl = `${KITE_LOGIN_URL}?v=3&api_key=${encodeURIComponent(apiKey)}`;
  await kiteFetch(loginUrl, jar, { method: "GET" });

  const loginRes = await kiteFetch(KITE_API_LOGIN, jar, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user_id: userId, password }),
  });
  const loginBody = await loginRes.json();
  if (loginBody?.status !== "success" || !loginBody?.data?.request_id) {
    throw new Error(loginBody?.message || "Kite password login failed");
  }

  const twofaRes = await kiteFetch(KITE_API_TWOFA, jar, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_id: userId,
      request_id: loginBody.data.request_id,
      twofa_value: await generateTotp(totpSecret),
      twofa_type: "totp",
      skip_session: "true",
    }),
  });
  const twofaBody = await twofaRes.json();
  if (twofaBody?.status !== "success") {
    throw new Error(twofaBody?.message || "Kite TOTP verification failed");
  }

  const requestToken = await followForRequestToken(`${loginUrl}&skip_session=true`, jar);
  if (!requestToken) {
    throw new Error("Kite login completed but request_token was not returned");
  }

  const checksum = crypto
    .createHash("sha256")
    .update(`${apiKey}${requestToken}${apiSecret}`)
    .digest("hex");

  const sessionRes = await fetch(KITE_SESSION_TOKEN, {
    method: "POST",
    headers: {
      "X-Kite-Version": "3",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      api_key: apiKey,
      request_token: requestToken,
      checksum,
    }),
  });
  const sessionBody = await sessionRes.json();
  const accessToken = sessionBody?.data?.access_token;
  if (!sessionRes.ok || !accessToken) {
    throw new Error(sessionBody?.message || "Kite session token exchange failed");
  }
  return accessToken;
}

let sessionInFlight = null;

export function getKiteSession() {
  if (!sessionInFlight) {
    sessionInFlight = resolveKiteSession().finally(() => {
      sessionInFlight = null;
    });
  }
  return sessionInFlight;
}

async function resolveKiteSession() {
  const apiKey = process.env.KITE_API_KEY;
  if (!apiKey) {
    throw new Error("KITE_API_KEY is not set");
  }

  const today = istDateString();
  const cached = readSessionCache();
  if (cached?.date === today && cached?.accessToken) {
    if (await isAccessTokenValid(apiKey, cached.accessToken)) {
      return { apiKey, accessToken: cached.accessToken, source: "cache" };
    }
  }

  const envToken = process.env.KITE_ACCESS_TOKEN;
  if (envToken && (await isAccessTokenValid(apiKey, envToken))) {
    writeSessionCache(envToken);
    return { apiKey, accessToken: envToken, source: "env" };
  }

  const accessToken = await loginWithTotp();
  writeSessionCache(accessToken);
  return { apiKey, accessToken, source: "totp" };
}

export function getKiteAuthHeaders(session) {
  return kiteHeaders(session.apiKey, session.accessToken);
}
