// /api/search — 입력한 종목명·티커·6자리 코드를 실제 종목으로 바꿔 줍니다.
//   GET /api/search?q=삼성전자
//   -> { ok: true, query: "삼성전자", items: [
//        { code: "005930", name: "삼성전자", market: "코스피", nation: "KOR",
//          currency: "KRW", reutersCode: "005930",
//          naverUrl: "https://m.stock.naver.com/domestic/stock/005930/total" } ] }
//
// 네이버 증권 자동완성(ac.stock.naver.com)을 먼저 쓰고, 결과가 없으면 Yahoo Finance 검색으로
// 티커를 찾습니다. 네이버가 돌려주는 url 을 그대로 쓰므로 종목 페이지·차트 링크가 항상 유효합니다.
import { jsonResponse, preflightResponse } from "./_lib.js";

const NAVER_AC = "https://ac.stock.naver.com/ac";
const YAHOO_SEARCH = "https://query1.finance.yahoo.com/v1/finance/search";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const NAVER_BASE = "https://m.stock.naver.com";
const MEMO_TTL_MS = 6 * 60 * 60 * 1000; // 6시간
const MAX_ITEMS = 8;

// 같은 isolate 안에서 되풀이되는 검색을 줄입니다. (네이버 쪽 부담·응답 지연 모두 줄어듭니다)
const memo = new Map();

// 한글 ETF 브랜드 표기를 네이버 증권이 알아듣는 표기로 바꿔 줍니다. (예: 코덱스 은행 -> KODEX 은행)
const BRAND_ALIASES = [
  ["코덱스", "KODEX"],
  ["타이거", "TIGER"],
  ["아리랑", "ARIRANG"],
  ["케이베스트", "KBSTAR"],
  ["히어로즈", "HEROES"],
  ["마이다스", "MIDAS"],
  ["에셋플러스", "ASSETPLUS"],
  ["타임폴리오", "TIMEFOLIO"],
];

function normQuery(raw) {
  return String(raw == null ? "" : raw)
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 40);
}

function applyAliases(q) {
  let out = q;
  for (let i = 0; i < BRAND_ALIASES.length; i++) {
    const ko = BRAND_ALIASES[i][0];
    const en = BRAND_ALIASES[i][1];
    if (out.startsWith(ko)) {
      out = en + out.slice(ko.length);
      break;
    }
  }
  return out;
}

function absoluteNaverUrl(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  if (/^https?:\/\//i.test(u)) return u;
  return NAVER_BASE + (u.charAt(0) === "/" ? u : "/" + u);
}

function toItem(it) {
  if (!it || !it.code) return null;
  const nation = String(it.nationCode || "").toUpperCase();
  const domestic = nation === "KOR";
  const code = String(it.code).trim().toUpperCase();
  if (!code) return null;
  let naverUrl = absoluteNaverUrl(it.url);
  if (!naverUrl) {
    naverUrl = domestic
      ? `${NAVER_BASE}/domestic/stock/${encodeURIComponent(code)}/total`
      : `${NAVER_BASE}/search?query=${encodeURIComponent(code)}`;
  }
  return {
    code,
    name: String(it.name || code).trim() || code,
    market: String(it.typeName || it.typeCode || "").trim(),
    nation,
    currency: domestic ? "KRW" : "USD",
    reutersCode: String(it.reutersCode || code).trim(),
    naverUrl,
  };
}

async function naverAutocomplete(q) {
  if (!q) return [];
  const url = `${NAVER_AC}?q=${encodeURIComponent(q)}&target=stock`;
  try {
    const r = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        Referer: `${NAVER_BASE}/`,
      },
    });
    if (!r.ok) return [];
    const data = await r.json();
    const items = (data && Array.isArray(data.items) && data.items) || [];
    return items.map(toItem).filter(Boolean);
  } catch (e) {
    return [];
  }
}

async function yahooTickerSearch(q) {
  if (!q) return [];
  const url = `${YAHOO_SEARCH}?q=${encodeURIComponent(q)}&quotesCount=6&newsCount=0&listsCount=0`;
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
    if (!r.ok) return [];
    const data = await r.json();
    const quotes = (data && Array.isArray(data.quotes) && data.quotes) || [];
    const out = [];
    for (let i = 0; i < quotes.length; i++) {
      const qt = quotes[i];
      if (!qt || !qt.symbol) continue;
      const type = String(qt.quoteType || "").toUpperCase();
      if (type && ["EQUITY", "ETF", "MUTUALFUND", "INDEX"].indexOf(type) === -1) continue;
      const symbol = String(qt.symbol).trim().toUpperCase();
      if (!symbol) continue;
      out.push({
        code: symbol,
        name: String(qt.shortname || qt.longname || symbol).trim() || symbol,
        market: String(qt.exchDisp || qt.exchange || "").trim(),
        nation: "USA",
        currency: "USD",
        reutersCode: symbol,
        naverUrl: `${NAVER_BASE}/search?query=${encodeURIComponent(symbol)}`,
      });
    }
    return out;
  } catch (e) {
    return [];
  }
}

function dedupe(items) {
  const seen = {};
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || seen[it.code]) continue;
    seen[it.code] = true;
    out.push(it);
  }
  return out;
}

async function resolve(qRaw) {
  const q = normQuery(qRaw);
  if (!q) return [];

  const key = q.toLowerCase();
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_TTL_MS) return hit.items;

  const upper = q.toUpperCase();
  const compact = q.replace(/\s+/g, "");
  const bare = upper.replace(/\.(KS|KQ|US|O|N|K|A|P)$/, "");

  // 시도할 검색어 순서: 입력 그대로 -> 공백 제거 -> 브랜드 표기 변환 -> 첫 단어
  const candidates = [];
  const push = (s) => {
    const v = String(s || "").trim();
    if (!v) return;
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i].toLowerCase() === v.toLowerCase()) return;
    }
    candidates.push(v);
  };
  push(bare);
  push(q);
  push(compact);
  const alias = applyAliases(q);
  push(alias);
  push(alias ? alias.replace(/\s+/g, "") : "");
  const firstToken = q.split(" ")[0];
  push(firstToken);
  const aliasFirst = alias ? alias.split(" ")[0] : "";
  push(aliasFirst);

  let found = [];
  for (let i = 0; i < candidates.length; i++) {
    const items = await naverAutocomplete(candidates[i]);
    if (items.length) {
      found = items;
      break;
    }
  }

  // 네이버에 없으면 영문 티커로 보고 Yahoo 검색까지 시도합니다.
  if (!found.length && /^[A-Z0-9][A-Z0-9.\-]{0,9}$/.test(upper)) {
    found = await yahooTickerSearch(bare);
  }

  let out = dedupe(found || []);
  // 입력이 코드/티커와 똑같으면 그 종목을 맨 앞으로 (예: AVGO -> AVGO)
  for (let i = 0; i < out.length; i++) {
    if (out[i].code === bare || out[i].code === upper) {
      if (i > 0) {
        const pick = out.splice(i, 1)[0];
        out.unshift(pick);
      }
      break;
    }
  }
  out = out.slice(0, MAX_ITEMS);

  // 빈 결과는 저장하지 않습니다. (네이버가 잠시 응답하지 못한 경우까지 6시간 묶이지 않도록)
  if (out.length) {
    memo.set(key, { at: Date.now(), items: out });
    if (memo.size > 300) memo.clear();
  }
  return out;
}

export async function onRequest(context) {
  const { request } = context;
  const method = request.method.toUpperCase();
  try {
    if (method === "OPTIONS") return preflightResponse();
    if (method !== "GET" && method !== "POST") {
      return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });
    }

    let q = "";
    if (method === "GET") {
      q = new URL(request.url).searchParams.get("q") || "";
    } else {
      let body = {};
      try {
        body = await request.json();
      } catch (e) {
        body = {};
      }
      q = (body && body.q) || "";
    }

    const query = normQuery(q);
    if (!query) {
      return jsonResponse(200, { ok: true, query: "", items: [] });
    }

    const items = await resolve(query);
    return jsonResponse(200, {
      ok: true,
      query,
      source: items.length ? "naver" : "none",
      items,
    });
  } catch (e) {
    return jsonResponse(200, { ok: false, query: "", items: [], error: String((e && e.message) || e) });
  }
}
