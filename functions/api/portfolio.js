// /api/portfolio — web-5w-strategy/api/portfolio.py 와 동일한 요청/응답 규격.
//   GET  (Authorization: Bearer <token>)  저장된 포트폴리오
//   POST {portfolio: {...}}                포트폴리오 저장
import {
  jsonResponse,
  preflightResponse,
  readJsonBody,
  bearerToken,
  verifyToken,
  getUser,
  getPortfolio,
  savePortfolio,
} from "./_lib.js";

async function authUser(request, env) {
  const uname = await verifyToken(bearerToken(request), env);
  if (!uname) return null;
  const user = await getUser(env, uname);
  return user ? uname : null;
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  try {
    if (method === "OPTIONS") return preflightResponse();

    if (method === "GET") {
      const uname = await authUser(request, env);
      if (!uname) return jsonResponse(401, { ok: false, error: "로그인이 필요합니다." });
      const data = await getPortfolio(env, uname);
      return jsonResponse(200, { ok: true, username: uname, portfolio: data });
    }

    if (method === "POST") {
      const uname = await authUser(request, env);
      if (!uname) return jsonResponse(401, { ok: false, error: "로그인이 필요합니다." });
      const body = await readJsonBody(request);
      const portfolio = body.portfolio;
      if (!portfolio || typeof portfolio !== "object" || Array.isArray(portfolio)) {
        return jsonResponse(400, { ok: false, error: "저장할 데이터가 올바르지 않습니다." });
      }
      await savePortfolio(env, uname, portfolio);
      return jsonResponse(200, { ok: true, username: uname });
    }

    return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });
  } catch (e) {
    return jsonResponse(500, { ok: false, error: String((e && e.message) || e) });
  }
}
