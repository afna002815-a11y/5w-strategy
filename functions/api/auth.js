// /api/auth — web-5w-strategy/api/auth.py 와 동일한 요청/응답 규격.
//   GET  ?action=check&username=...   아이디 사용 가능 여부
//   GET  ?action=me                    (Authorization: Bearer <token>) 내 정보 + 포트폴리오
//   POST {action:"register"|"signup", username, password, portfolio}
//   POST {action:"login", username, password}
import {
  jsonResponse,
  preflightResponse,
  readJsonBody,
  bearerToken,
  validateUsername,
  validatePassword,
  hashPassword,
  verifyPassword,
  issueToken,
  verifyToken,
  getUser,
  createUser,
  getPortfolio,
  savePortfolio,
} from "./_lib.js";

// "__" 로 시작하는 아이디는 시스템 예약(예: 건의함 저장용 "__feedback__")입니다.
// 가입·로그인·중복확인 어디에서도 쓸 수 없게 막습니다.
function isReservedUsername(username) {
  return String(username == null ? "" : username).trim().startsWith("__");
}

const RESERVED_REASON = "사용할 수 없는 아이디예요. 다른 아이디를 입력해 주세요.";

async function handleGet(url, request, env) {
  const action = url.searchParams.get("action") || "";

  if (action === "check") {
    const rawUser = url.searchParams.get("username") || "";
    const [uname, err] = validateUsername(rawUser);
    if (err) return jsonResponse(200, { ok: true, available: false, reason: err });
    if (isReservedUsername(uname)) {
      return jsonResponse(200, { ok: true, available: false, username: uname, reason: RESERVED_REASON });
    }
    const existing = await getUser(env, uname);
    return jsonResponse(200, {
      ok: true,
      available: existing === null,
      username: uname,
      reason: existing === null ? "" : "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요.",
    });
  }

  if (action === "me") {
    const uname = await verifyToken(bearerToken(request), env);
    if (!uname) return jsonResponse(401, { ok: false, error: "인증이 만료되었거나 유효하지 않아요." });
    const user = await getUser(env, uname);
    if (!user) return jsonResponse(401, { ok: false, error: "계정을 찾을 수 없어요." });
    const portfolio = await getPortfolio(env, uname);
    return jsonResponse(200, { ok: true, username: uname, portfolio });
  }

  return jsonResponse(400, { ok: false, error: "잘못된 요청입니다." });
}

async function handlePost(request, env) {
  const body = await readJsonBody(request);
  const action = body.action;

  if (action === "register" || action === "signup") {
    const [uname, uErr] = validateUsername(body.username);
    if (uErr) return jsonResponse(400, { ok: false, error: uErr });
    if (isReservedUsername(uname)) return jsonResponse(400, { ok: false, error: RESERVED_REASON });
    const [pw, pErr] = validatePassword(body.password);
    if (pErr) return jsonResponse(400, { ok: false, error: pErr });

    const existing = await getUser(env, uname);
    if (existing !== null) {
      return jsonResponse(409, { ok: false, error: "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요." });
    }

    const pwHash = await hashPassword(pw);
    const created = await createUser(env, uname, pwHash);
    if (!created) {
      return jsonResponse(409, { ok: false, error: "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요." });
    }

    const portfolio = body.portfolio && typeof body.portfolio === "object" && !Array.isArray(body.portfolio) ? body.portfolio : {};
    await savePortfolio(env, uname, portfolio);
    const token = await issueToken(uname, env);
    return jsonResponse(200, { ok: true, username: uname, token, portfolio });
  }

  if (action === "login") {
    const [uname, uErr] = validateUsername(body.username);
    if (uErr) return jsonResponse(400, { ok: false, error: "아이디 또는 비밀번호를 확인해 주세요." });
    if (isReservedUsername(uname)) {
      return jsonResponse(401, { ok: false, error: "아이디 또는 비밀번호가 맞지 않아요." });
    }
    const pw = String(body.password == null ? "" : body.password);
    const user = await getUser(env, uname);
    if (!user || !(await verifyPassword(pw, user.pw_hash))) {
      return jsonResponse(401, { ok: false, error: "아이디 또는 비밀번호가 맞지 않아요." });
    }
    const portfolio = await getPortfolio(env, uname);
    const token = await issueToken(uname, env);
    return jsonResponse(200, { ok: true, username: uname, token, portfolio });
  }

  return jsonResponse(400, { ok: false, error: "지원하지 않는 요청입니다." });
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  try {
    if (method === "OPTIONS") return preflightResponse();
    const url = new URL(request.url);
    if (method === "GET") return await handleGet(url, request, env);
    if (method === "POST") return await handlePost(request, env);
    return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });
  } catch (e) {
    return jsonResponse(500, { ok: false, error: String((e && e.message) || e) });
  }
}
