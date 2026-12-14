// Cloudflare Pages Functions용 공용 헬퍼.
// web-5w-strategy/api/_store.py 의 동작(검증 규칙, 해시 형식, 토큰 형식, Supabase REST 호출)을
// Workers 런타임(fetch, Web Crypto)으로 그대로 옮긴 것입니다.

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30일
// PBKDF2 반복 횟수: Cloudflare Workers 무료 플랜은 요청당 CPU 시간이 10ms로 제한되므로,
// PBKDF2-SHA256 한 번이 그 안에 들어오도록 32,000회로 잡았습니다.
// 형식(pbkdf2_sha256$<iters>$<salt>$<hash>)에 반복 횟수가 함께 저장되므로
// Python 백엔드(api/_store.py)로 옮겨도 같은 계정으로 로그인됩니다.
const PBKDF2_ITERATIONS = 32000;

const encoder = new TextEncoder();

export function normalizeUsername(raw) {
  return String(raw == null ? "" : raw).trim().toLowerCase();
}

export function validateUsername(raw) {
  const u = normalizeUsername(raw);
  if (u.length < 2 || u.length > 24) {
    return [null, "아이디는 2~24자로 입력해 주세요."];
  }
  if (!/^[a-z0-9가-힣._-]+$/.test(u)) {
    return [null, "아이디는 영문, 숫자, 한글, 마침표(.), 밑줄(_), 하이픈(-)만 사용할 수 있어요."];
  }
  return [u, null];
}

export function validatePassword(raw) {
  const p = String(raw == null ? "" : raw);
  if (p.length < 4 || p.length > 64) {
    return [null, "비밀번호는 4자 이상 입력해 주세요."];
  }
  return [p, null];
}

// ---------- base64url / hex ----------

function bytesToBinary(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return bin;
}

export function b64urlEncode(bytes) {
  return btoa(bytesToBinary(bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob((str + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, "0");
  return s;
}

function randomHex(byteLength) {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

// 타이밍 공격 방지를 위한 상수 시간 문자열 비교
function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// ---------- 비밀번호 ----------

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: encoder.encode(salt), iterations, hash: "SHA-256" },
    key,
    256
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  // Python: salt = secrets.token_hex(16) -> 32자 hex 문자열을 그대로 salt 바이트로 사용
  const salt = randomHex(16);
  const dk = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${toHex(dk)}`;
}

export async function verifyPassword(password, stored) {
  try {
    const parts = String(stored == null ? "" : stored).split("$");
    if (parts.length !== 4) return false;
    const [alg, iters, salt, digest] = parts;
    if (alg !== "pbkdf2_sha256") return false;
    const n = parseInt(iters, 10);
    if (!Number.isFinite(n) || n <= 0) return false;
    const dk = await pbkdf2(password, salt, n);
    return safeEqual(toHex(dk), digest.toLowerCase());
  } catch (e) {
    return false;
  }
}

// ---------- 토큰 (HMAC-SHA256) ----------

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export function authSecret(env) {
  return String((env && env.AUTH_SECRET) || "") || String((env && env.SUPABASE_SERVICE_ROLE_KEY) || "") || "local-dev-secret-change-in-prod";
}

export async function issueToken(username, env) {
  const payload = { u: username, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS };
  const raw = b64urlEncode(encoder.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(authSecret(env)), encoder.encode(raw));
  return `${raw}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function verifyToken(token, env) {
  try {
    if (!token || token.indexOf(".") === -1) return null;
    const idx = token.indexOf(".");
    const raw = token.slice(0, idx);
    const sig = token.slice(idx + 1);
    const ok = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(authSecret(env)),
      b64urlDecode(sig),
      encoder.encode(raw)
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(raw)));
    if (!payload || typeof payload.exp !== "number") return null;
    if (Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload.u || null;
  } catch (e) {
    return null;
  }
}

export function bearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

// ---------- 응답 ----------

export function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function preflightResponse() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    },
  });
}

export async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    const obj = JSON.parse(text);
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};
  }
}

// ---------- Supabase REST ----------

function sbConfig(env) {
  const url = String((env && env.SUPABASE_URL) || "").replace(/\/+$/, "");
  const key = String((env && env.SUPABASE_SERVICE_ROLE_KEY) || "");
  return { url, key };
}

function sbHeaders(key, extra) {
  const h = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  return Object.assign(h, extra || {});
}

function assertConfig(env) {
  const { url, key } = sbConfig(env);
  if (!url || !key) {
    throw new Error("데이터베이스 설정(SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)이 없습니다.");
  }
  return { url, key };
}

async function sbFail(r) {
  let body = "";
  try {
    body = await r.text();
  } catch (e) {
    body = "";
  }
  throw new Error(`Supabase ${r.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
}

export async function getUser(env, username) {
  const { url, key } = assertConfig(env);
  const q = encodeURIComponent(username);
  const r = await fetch(`${url}/rest/v1/ma5_users?username=eq.${q}&select=username,pw_hash`, {
    headers: sbHeaders(key),
  });
  if (!r.ok) await sbFail(r);
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function createUser(env, username, pwHash) {
  const { url, key } = assertConfig(env);
  const r = await fetch(`${url}/rest/v1/ma5_users`, {
    method: "POST",
    headers: sbHeaders(key, { Prefer: "return=representation" }),
    body: JSON.stringify({ username, pw_hash: pwHash }),
  });
  if (r.status === 409) return false;
  if (!r.ok) await sbFail(r);
  return true;
}

export async function getPortfolio(env, username) {
  const { url, key } = assertConfig(env);
  const q = encodeURIComponent(username);
  const r = await fetch(`${url}/rest/v1/ma5_portfolios?username=eq.${q}&select=data,updated_at`, {
    headers: sbHeaders(key),
  });
  if (!r.ok) await sbFail(r);
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0].data : null;
}

export async function savePortfolio(env, username, data) {
  const { url, key } = assertConfig(env);
  const r = await fetch(`${url}/rest/v1/ma5_portfolios?on_conflict=username`, {
    method: "POST",
    headers: sbHeaders(key, { Prefer: "resolution=merge-duplicates,return=representation" }),
    body: JSON.stringify({ username, data }),
  });
  if (!r.ok) await sbFail(r);
  return true;
}
