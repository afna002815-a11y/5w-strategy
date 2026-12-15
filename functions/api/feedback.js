// /api/feedback — "요청사항 · 건의해요" 보관함.
//
// 새 테이블을 만들지 않고, 이미 있는 ma5_users / ma5_portfolios 의 예약 계정
// "__feedback__" 한 줄(data = { items: [...] })에 최근 100개까지 담습니다.
//   GET                                  → { ok, items: [...], count }
//   POST { author, message }             → 새 의견 저장 후 { ok, item, items, count }
//   POST { action: "delete", id, key }   → 글을 남길 때 받은 key 로 한 건 삭제(정리·스팸 대응)
//
// "__feedback__" 계정은 로그인용이 아니며 /api/auth 에서 가입·로그인이 막혀 있습니다.
import {
  jsonResponse,
  preflightResponse,
  readJsonBody,
  getUser,
  createUser,
  getPortfolio,
  savePortfolio,
} from "./_lib.js";

const SYS_USER = "__feedback__";
// 실제 pbkdf2 해시가 아닌 값이라 어떤 비밀번호로도 로그인되지 않습니다.
const SYS_PW_HASH = "system_reserved_no_login";
const MAX_ITEMS = 100;
const LIST_LIMIT = 50; // 목록 응답에 담아 보내는 최대 개수
const MAX_MESSAGE = 300;
const MAX_AUTHOR = 20;
const DEFAULT_AUTHOR = "익명";
const DUP_WINDOW_MS = 20 * 1000; // 실수로 두 번 눌렀을 때 중복 저장 방지

function randomHex(byteLength) {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  let s = "";
  for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, "0");
  return s;
}

// 제어문자 제거 + 앞뒤 공백 정리 (줄바꿈은 살립니다)
function cleanText(raw) {
  return String(raw == null ? "" : raw)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function cleanAuthor(raw) {
  const s = cleanText(raw).replace(/[ \t]+/g, " ");
  if (!s) return DEFAULT_AUTHOR;
  return Array.from(s).slice(0, MAX_AUTHOR).join("");
}

function normalizeItem(it) {
  if (!it || typeof it !== "object") return null;
  const message = typeof it.message === "string" ? it.message : "";
  if (!message) return null;
  return {
    id: String(it.id || ""),
    author: String(it.author || DEFAULT_AUTHOR),
    message,
    createdAt: String(it.createdAt || ""),
    key: String(it.key || ""),
  };
}

async function loadItems(env) {
  const data = await getPortfolio(env, SYS_USER);
  const raw = data && Array.isArray(data.items) ? data.items : [];
  return raw.map(normalizeItem).filter(Boolean);
}

// 목록에 내보낼 형태 (삭제 키는 내보내지 않습니다)
function publicItems(items) {
  return items.slice(0, LIST_LIMIT).map((it) => ({
    id: it.id,
    author: it.author,
    message: it.message,
    createdAt: it.createdAt,
  }));
}

async function ensureStore(env) {
  const user = await getUser(env, SYS_USER);
  if (user) return;
  // 동시에 여러 명이 처음 보내도 409 는 "이미 있음"으로 처리됩니다.
  await createUser(env, SYS_USER, SYS_PW_HASH);
}

async function saveItems(env, items) {
  await savePortfolio(env, SYS_USER, { items: items.slice(0, MAX_ITEMS) });
}

async function handleGet(env) {
  const items = await loadItems(env);
  return jsonResponse(200, { ok: true, items: publicItems(items), count: items.length });
}

async function handleDelete(env, body) {
  const id = cleanText(body.id);
  const key = cleanText(body.key);
  if (!id || !key) return jsonResponse(400, { ok: false, error: "삭제할 의견을 찾을 수 없어요." });
  const items = await loadItems(env);
  const target = items.find((it) => it.id === id);
  if (!target || !target.key || target.key !== key) {
    return jsonResponse(404, { ok: false, error: "삭제할 의견을 찾을 수 없어요." });
  }
  const next = items.filter((it) => it.id !== id);
  await saveItems(env, next);
  return jsonResponse(200, { ok: true, items: publicItems(next), count: next.length });
}

async function handlePost(env, body) {
  if (body && body.action === "delete") return handleDelete(env, body);

  const message = cleanText(body.message);
  const messageChars = Array.from(message).length;
  if (messageChars < 2) {
    return jsonResponse(400, { ok: false, error: "내용을 2자 이상 적어 주세요." });
  }
  if (messageChars > MAX_MESSAGE) {
    return jsonResponse(400, { ok: false, error: `내용은 ${MAX_MESSAGE}자까지 남길 수 있어요.` });
  }
  const author = cleanAuthor(body.author);

  await ensureStore(env);
  const items = await loadItems(env);

  const top = items[0];
  if (
    top &&
    top.message === message &&
    top.author === author &&
    Date.now() - Date.parse(top.createdAt || 0) < DUP_WINDOW_MS
  ) {
    return jsonResponse(200, { ok: true, duplicate: true, items: publicItems(items), count: items.length });
  }

  const item = {
    id: `${Date.now().toString(36)}${randomHex(2)}`,
    key: randomHex(8),
    author,
    message,
    createdAt: new Date().toISOString(),
  };
  const next = [item, ...items].slice(0, MAX_ITEMS);
  await saveItems(env, next);
  return jsonResponse(200, {
    ok: true,
    item: { id: item.id, author: item.author, message: item.message, createdAt: item.createdAt, key: item.key },
    items: publicItems(next),
    count: next.length,
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  try {
    if (method === "OPTIONS") return preflightResponse();
    if (method === "GET") return await handleGet(env);
    if (method === "POST") return await handlePost(env, await readJsonBody(request));
    return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });
  } catch (e) {
    return jsonResponse(500, { ok: false, error: String((e && e.message) || e) });
  }
}
