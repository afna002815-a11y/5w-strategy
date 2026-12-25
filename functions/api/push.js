// /api/push — 웹 푸시 구독 정보와 알림 설정을 저장합니다. (이메일 수집·발송 없음)
//
// 브라우저가 만든 PushSubscription(endpoint + p256dh/auth)과 사용자가 켜 둔 감시 조건을
// Supabase `ma5_push_subscriptions` 한 줄로 저장하고, 끄면 그 줄을 지웁니다.
// 실제 알림 발송은 GitHub Actions(.github/workflows/push-check.yml → scripts/push_check.py)이
// 15분마다 조건을 계산해 pywebpush 로 보냅니다. 이 엔드포인트는 발송하지 않습니다.
//
//   GET  ?action=publickey                       → { ok, publicKey }
//   GET  ?action=stats                           → { ok, count }
//   GET  ?action=status&endpoint=...             → { ok, subscribed, settings }
//   POST { action: "subscribe", subscription: { endpoint, keys: { p256dh, auth } }, settings }
//   POST { action: "settings",  endpoint, settings }
//   POST { action: "unsubscribe", endpoint }
import { jsonResponse, preflightResponse, readJsonBody, verifyToken, bearerToken, b64urlDecode } from "./_lib.js";

const TABLE = "ma5_push_subscriptions";

// 공개키는 공개되어도 되는 값입니다. 개인키는 GitHub Actions 시크릿(VAPID_PRIVATE_KEY)에만 있습니다.
const VAPID_PUBLIC_KEY =
  "BF6vY7rh6kXfzzGpla7H4maB73mG_pRYt3dVrwkUiDdGXB003TZPiHZAzzZROWGnuZgT1W3MnOw_6NI_L6gfvx8";

const DEFAULT_SETTINGS = {
  cross: true,
  vix: { on: true, th: 30 },
  vix20: { on: true, th: 20 },
  vix16: { on: true, th: 16 },
  fg: { on: true, th: 20 },
  rsi: { on: true, th: 30 },
  watch: [],
};

function clamp(n, lo, hi, fb) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fb;
  return Math.min(hi, Math.max(lo, v));
}

function cleanSymbols(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const s = String(item == null ? "" : item).trim().toUpperCase();
    if (!s || s.length > 12) continue;
    if (!/^[A-Z0-9.\-]{1,12}$/.test(s) && !/^\d{6}$/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

// 프론트가 보낸 설정을 알려진 키만 남기고 범위를 잘라 저장합니다.
export function sanitizeSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const rule = (v, lo, hi, fb) => {
    if (v === false) return { on: false, th: fb };
    if (v && typeof v === "object") return { on: v.on !== false, th: clamp(v.th, lo, hi, fb) };
    return { on: true, th: fb };
  };
  return {
    cross: s.cross !== false,
    vix: rule(s.vix, 10, 80, DEFAULT_SETTINGS.vix.th),
    vix20: rule(s.vix20, 10, 40, DEFAULT_SETTINGS.vix20.th),
    vix16: rule(s.vix16, 10, 40, DEFAULT_SETTINGS.vix16.th),
    fg: rule(s.fg, 1, 100, DEFAULT_SETTINGS.fg.th),
    rsi: rule(s.rsi, 1, 70, DEFAULT_SETTINGS.rsi.th),
    watch: cleanSymbols(s.watch),
  };
}

function supabaseConfig(env) {
  const url = String((env && env.SUPABASE_URL) || "").replace(/\/+$/, "");
  const key = String((env && env.SUPABASE_SERVICE_ROLE_KEY) || "");
  return { url, key };
}

async function sb(env, path, init) {
  const { url, key } = supabaseConfig(env);
  if (!url || !key) throw new Error("데이터베이스 설정이 없습니다.");
  const headers = Object.assign(
    {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    (init && init.headers) || {}
  );
  const r = await fetch(`${url}/rest/v1/${path}`, Object.assign({}, init, { headers }));
  if (!r.ok) {
    let body = "";
    try {
      body = await r.text();
    } catch (e) {
      body = "";
    }
    throw new Error(`Supabase ${r.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
  const text = await r.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function validEndpoint(value) {
  const ep = String(value == null ? "" : value).trim();
  if (ep.length < 20 || ep.length > 1200) return "";
  if (!/^https:\/\/[^\s]+$/.test(ep)) return "";
  return ep;
}

async function currentUsername(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  return verifyToken(token, env);
}

// GitHub Actions 점검 스크립트가 보내는 짧은 토큰(ES256, VAPID 개인키로 서명)을 공개키로 확인합니다.
// 이렇게 하면 Supabase service_role 키를 GitHub 쪽에 두지 않아도 됩니다.
async function verifyTickToken(request, env) {
  const raw = bearerToken(request);
  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    if (!header || header.alg !== "ES256") return false;
    const pub = String((env && env.VAPID_PUBLIC_KEY) || "") || VAPID_PUBLIC_KEY;
    const key = await crypto.subtle.importKey(
      "raw",
      b64urlDecode(pub),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64urlDecode(parts[2]), signed);
    if (!ok) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload || payload.aud !== "ma5-push-tick") return false;
    if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return false;
    return true;
  } catch (e) {
    return false;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  try {
    if (method === "OPTIONS") return preflightResponse();

    if (method === "GET") {
      const action = url.searchParams.get("action") || "";
      if (action === "publickey") {
        return jsonResponse(200, { ok: true, publicKey: String(env.VAPID_PUBLIC_KEY || "") || VAPID_PUBLIC_KEY });
      }
      if (action === "stats") {
        const r = await fetch(`${supabaseConfig(env).url}/rest/v1/${TABLE}?select=endpoint`, {
          headers: {
            apikey: supabaseConfig(env).key,
            Authorization: `Bearer ${supabaseConfig(env).key}`,
            Prefer: "count=exact",
            Range: "0-0",
          },
        });
        const cr = r.headers.get("content-range") || "";
        const total = cr.includes("/") ? Number(cr.split("/")[1]) : NaN;
        return jsonResponse(200, { ok: true, count: Number.isFinite(total) ? total : null });
      }
      if (action === "status") {
        const ep = validEndpoint(url.searchParams.get("endpoint"));
        if (!ep) return jsonResponse(400, { ok: false, error: "endpoint 가 필요합니다." });
        const rows = await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(ep)}&select=endpoint,settings`);
        const row = Array.isArray(rows) && rows.length ? rows[0] : null;
        return jsonResponse(200, { ok: true, subscribed: !!row, settings: row ? row.settings : null });
      }
      return jsonResponse(400, { ok: false, error: "알 수 없는 action 입니다." });
    }

    if (method !== "POST") return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });

    const body = await readJsonBody(request);
    const action = String(body.action || "");
    const username = await currentUsername(request, env);

    if (action === "tick") {
      // 점검 스크립트용: 구독 목록(설정·마지막 발송기록 포함)을 돌려줍니다.
      if (!(await verifyTickToken(request, env))) {
        return jsonResponse(401, { ok: false, error: "인증 실패" });
      }
      const rows = await sb(
        env,
        `${TABLE}?select=endpoint,p256dh,auth,username,settings,last_sent`
      );
      return jsonResponse(200, { ok: true, subscriptions: Array.isArray(rows) ? rows : [] });
    }

    if (action === "report") {
      // 점검 스크립트가 계산 결과를 돌려보내는 곳: 발송기록 저장 + 죽은 구독 정리
      if (!(await verifyTickToken(request, env))) {
        return jsonResponse(401, { ok: false, error: "인증 실패" });
      }
      const updates = Array.isArray(body.updates) ? body.updates.slice(0, 500) : [];
      const deletes = Array.isArray(body.deletes) ? body.deletes.slice(0, 500) : [];
      let updated = 0;
      let deleted = 0;
      for (const item of updates) {
        const ep = validEndpoint(item && item.endpoint);
        if (!ep) continue;
        const lastSent = item && item.last_sent && typeof item.last_sent === "object" ? item.last_sent : {};
        await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(ep)}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ last_sent: lastSent, updated_at: new Date().toISOString() }),
        });
        updated += 1;
      }
      for (const raw of deletes) {
        const ep = validEndpoint(raw);
        if (!ep) continue;
        await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(ep)}`, {
          method: "DELETE",
          headers: { Prefer: "return=minimal" },
        });
        deleted += 1;
      }
      return jsonResponse(200, { ok: true, updated, deleted });
    }

    if (action === "subscribe") {
      const sub = body.subscription && typeof body.subscription === "object" ? body.subscription : {};
      const endpoint = validEndpoint(sub.endpoint);
      const keys = sub.keys && typeof sub.keys === "object" ? sub.keys : {};
      const p256dh = String(keys.p256dh || "");
      const auth = String(keys.auth || "");
      if (!endpoint || !p256dh || !auth) {
        return jsonResponse(400, { ok: false, error: "구독 정보가 올바르지 않습니다." });
      }
      const settings = sanitizeSettings(body.settings);
      await sb(env, `${TABLE}?on_conflict=endpoint`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          endpoint,
          p256dh,
          auth,
          username: username || null,
          settings,
          updated_at: new Date().toISOString(),
        }),
      });
      return jsonResponse(200, { ok: true, subscribed: true, settings });
    }

    if (action === "settings") {
      const endpoint = validEndpoint(body.endpoint);
      if (!endpoint) return jsonResponse(400, { ok: false, error: "endpoint 가 필요합니다." });
      const settings = sanitizeSettings(body.settings);
      const rows = await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(endpoint)}&select=endpoint`, {
        method: "GET",
      });
      if (!Array.isArray(rows) || !rows.length) {
        return jsonResponse(200, { ok: true, subscribed: false, settings });
      }
      await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(endpoint)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ settings, username: username || null, updated_at: new Date().toISOString() }),
      });
      return jsonResponse(200, { ok: true, subscribed: true, settings });
    }

    if (action === "unsubscribe") {
      const endpoint = validEndpoint(body.endpoint);
      if (!endpoint) return jsonResponse(400, { ok: false, error: "endpoint 가 필요합니다." });
      await sb(env, `${TABLE}?endpoint=eq.${encodeURIComponent(endpoint)}`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
      return jsonResponse(200, { ok: true, subscribed: false });
    }

    return jsonResponse(400, { ok: false, error: "알 수 없는 action 입니다." });
  } catch (e) {
    return jsonResponse(500, { ok: false, error: String((e && e.message) || e) });
  }
}
