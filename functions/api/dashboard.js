// /api/dashboard — web-5w-strategy/api/dashboard.py 의 계산/응답 규격을 그대로 옮긴 것.
// Yahoo Finance 주봉 종가로 5주 이동평균, 일봉 종가로 14일 RSI, CNN 공포·탐욕 지수를 계산해
// public/index.html 이 기대하는 JSON 그대로 돌려줍니다.
//   POST {watch: [...], holdings: [...]}   (index.html 이 사용)
//   GET  ?watch=QQQ,SOXX&holdings=...      (같은 결과)
import { jsonResponse, preflightResponse, readJsonBody } from "./_lib.js";

const YAHOO_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Accept: "application/json,text/plain,*/*",
};

const LEV_MAP = {
  QQQ: ["TQQQ", "나스닥 100"],
  SOXX: ["SOXL", "반도체"],
  SPY: ["UPRO", "S&P 500"],
  "069500": ["122630", "코스피 200"],
  "229200": ["233740", "코스닥 150"],
  QLD: ["", "나스닥 2배"],
  TQQQ: ["", "나스닥 3배"],
  SOXL: ["", "반도체 3배"],
  SCHD: ["", "미국 배당"],
};

// Cloudflare Workers 무료 플랜은 요청당 서브요청 50개까지라 여유를 두고 제한합니다.
const MAX_SUBREQUESTS = 45;

function makeBudget(max) {
  let used = 0;
  return {
    take() {
      if (used >= max) return false;
      used += 1;
      return true;
    },
  };
}

// Python round() 는 .5 를 짝수로 반올림합니다. 값이 거의 같아지도록 맞춰 둡니다.
function pyRound(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const f = Math.pow(10, digits);
  const scaled = value * f;
  const lower = Math.floor(scaled);
  const diff = scaled - lower;
  let n;
  if (Math.abs(diff - 0.5) < 1e-9) {
    n = lower % 2 === 0 ? lower : lower + 1;
  } else {
    n = Math.round(scaled);
  }
  return n / f;
}

// 국내 종목 코드는 6자리 숫자(예: 005930) 또는 숫자 4자리 + 영숫자 2자리(예: 0162Z0)입니다.
const KRX_CODE_RE = /^(\d{6}|\d{4}[0-9A-Z]{2})$/;

export function isKrxCode(raw) {
  return KRX_CODE_RE.test(String(raw == null ? "" : raw).trim().toUpperCase());
}

export function resolveYahooSym(raw) {
  const s = String(raw == null ? "" : raw).trim().toUpperCase();
  if (KRX_CODE_RE.test(s)) return `${s}.KS`;
  return s;
}

export function calcRsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  const gains = [];
  const losses = [];
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains.push(Math.max(diff, 0));
    losses.push(Math.max(-diff, 0));
  }
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < gains.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
  }
  if (avgLoss === 0) return 100.0;
  const rs = avgGain / avgLoss;
  return pyRound(100.0 - 100.0 / (1.0 + rs), 1);
}

async function fetchChart(symbol, rangeStr, interval, budget) {
  if (!budget.take()) throw new Error("시세 조회 요청 한도를 넘었습니다.");
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${rangeStr}&interval=${interval}`;
  const r = await fetch(url, { headers: YAHOO_HEADERS });
  if (!r.ok) throw new Error(`Yahoo ${r.status}`);
  const data = await r.json();
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  if (!result) throw new Error("Yahoo 응답에 결과가 없습니다.");
  const meta = result.meta || {};
  const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
  const rawCloses = (quote && quote.close) || [];
  const closes = rawCloses.filter((c) => c !== null && c !== undefined).map((c) => Number(c));
  let price = meta.regularMarketPrice;
  if (price === null || price === undefined) price = closes.length ? closes[closes.length - 1] : null;
  return {
    price: price === null || price === undefined ? null : Number(price),
    closes,
    currency: meta.currency || "USD",
    name: meta.shortName || symbol,
  };
}

async function fetchFearGreed(budget) {
  if (!budget.take()) throw new Error("시세 조회 요청 한도를 넘었습니다.");
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    Referer: "https://edition.cnn.com/",
    Origin: "https://edition.cnn.com",
  };
  const r = await fetch("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", { headers });
  if (!r.ok) throw new Error(`CNN ${r.status}`);
  const data = await r.json();
  const fg = (data && data.fear_and_greed) || {};
  return {
    score: fg.score === null || fg.score === undefined ? null : pyRound(Number(fg.score), 1),
    rating: fg.rating || "",
  };
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = new Array(Math.min(limit, list.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function computeDashboard(body) {
  const budget = makeBudget(MAX_SUBREQUESTS);
  const rawWatch = Array.isArray(body.watch) ? body.watch : [];
  const watchList = rawWatch.length ? rawWatch : ["QQQ", "SOXX", "SPY", "069500"];
  const rawHoldings = Array.isArray(body.holdings) ? body.holdings : [];
  const holdingsSyms = rawHoldings;

  const watchInputs = watchList
    .slice(0, 16)
    .map((raw) => String(raw == null ? "" : raw).trim().toUpperCase())
    .filter((s) => s.length > 0);

  // 지표 6개와 종목 조회를 함께 진행 (종목 조회가 먼저 자리를 잡도록 지표는 뒤에 시작)
  const indicatorsPromise = (async () => {
    const [vix, tnx, fxRate, rsiQqq, rsiSoxx, fg] = await Promise.all([
      fetchChart("^VIX", "5d", "1d", budget).then((d) => pyRound(d.price, 2)).catch(() => null),
      fetchChart("^TNX", "5d", "1d", budget).then((d) => pyRound(d.price, 2)).catch(() => null),
      fetchChart("KRW=X", "5d", "1d", budget).then((d) => pyRound(d.price, 2)).catch(() => 1325.0),
      fetchChart("QQQ", "3mo", "1d", budget).then((d) => calcRsi(d.closes, 14)).catch(() => null),
      fetchChart("SOXX", "3mo", "1d", budget).then((d) => calcRsi(d.closes, 14)).catch(() => null),
      fetchFearGreed(budget).catch(() => ({ score: null, rating: "" })),
    ]);
    return { vix, tnx, fx_rate: fxRate, rsi_qqq: rsiQqq, rsi_soxx: rsiSoxx, fear_greed: fg };
  })();

  const items = await mapLimit(watchInputs, 4, async (base) => {
    const ys = resolveYahooSym(base);
    const levPair = LEV_MAP[base];
    const levSym = levPair ? levPair[0] : "";
    const label = levPair ? levPair[1] : base;
    try {
      let used = ys;
      const krx = isKrxCode(base);
      let wk;
      try {
        wk = await fetchChart(ys, "3mo", "1wk", budget);
      } catch (e) {
        // 코스피(.KS)로 안 되면 코스닥(.KQ)으로 한 번 더 (국내 코드만)
        if (!krx) throw e;
        used = `${base}.KQ`;
        wk = await fetchChart(used, "3mo", "1wk", budget);
      }
      if (wk.price === null && krx && used !== `${base}.KQ`) {
        used = `${base}.KQ`;
        wk = await fetchChart(used, "3mo", "1wk", budget);
      }
      const closesW = wk.closes;
      const cur = wk.price;
      const ma5 = closesW.length >= 5 ? closesW.slice(-5).reduce((a, b) => a + b, 0) / 5.0 : null;
      const diffPct = cur && ma5 ? (cur / ma5 - 1.0) * 100.0 : 0.0;

      // 주봉 5주선 돌파/이탈: 지난주 종가 vs 그 시점 5주선, 이번 주 현재가 vs 이번 5주선
      let cross = null;
      let prevMa5 = null;
      if (closesW.length >= 6 && ma5 !== null && cur !== null) {
        const prevClose = closesW[closesW.length - 2];
        prevMa5 = closesW.slice(-6, -1).reduce((a, b) => a + b, 0) / 5.0;
        if (prevClose <= prevMa5 && cur > ma5) cross = "up";
        else if (prevClose >= prevMa5 && cur < ma5) cross = "down";
      }

      // 일봉 RSI(14)
      let rsi = null;
      try {
        const daily = await fetchChart(used, "6mo", "1d", budget);
        rsi = calcRsi(daily.closes, 14);
      } catch (e) {
        rsi = null;
      }
      let levPrice = null;
      if (levSym) {
        try {
          const lev = await fetchChart(resolveYahooSym(levSym), "5d", "1d", budget);
          levPrice = pyRound(lev.price, 2);
        } catch (e) {
          levPrice = null;
        }
      }
      return {
        base,
        lev: levSym,
        label: label !== base ? label : wk.name || base,
        currency: wk.currency,
        price: cur ? pyRound(cur, 2) : null,
        ma5: ma5 ? pyRound(ma5, 2) : null,
        diff_pct: pyRound(diffPct, 2),
        prev_ma5: prevMa5 ? pyRound(prevMa5, 2) : null,
        cross: cross,
        rsi: rsi,
        lev_price: levPrice,
      };
    } catch (e) {
      return { base, lev: levSym, label, error: String((e && e.message) || e) };
    }
  });

  const quoteInputs = holdingsSyms
    .slice(0, 30)
    .map((raw) => String(raw == null ? "" : raw).trim().toUpperCase())
    .filter((s) => s.length > 0);

  const quotePairs = await mapLimit(quoteInputs, 4, async (sym) => {
    const cands = isKrxCode(sym) ? [`${sym}.KS`, `${sym}.KQ`] : [sym];
    for (const cand of cands) {
      try {
        const d = await fetchChart(cand, "5d", "1d", budget);
        if (d.price !== null && d.price !== undefined) {
          return [sym, { price: pyRound(d.price, 2), currency: d.currency }];
        }
      } catch (e) {
        continue;
      }
    }
    return null;
  });

  const quotes = {};
  quotePairs.forEach((p) => {
    if (p) quotes[p[0]] = p[1];
  });

  const ind = await indicatorsPromise;

  return {
    ok: true,
    fx_rate: ind.fx_rate,
    items,
    quotes,
    indicators: {
      vix: ind.vix,
      tnx: ind.tnx,
      fear_greed: ind.fear_greed,
      rsi_qqq: ind.rsi_qqq,
      rsi_soxx: ind.rsi_soxx,
    },
  };
}

function parseList(value) {
  if (!value) return [];
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function onRequest(context) {
  const { request } = context;
  const method = request.method.toUpperCase();
  try {
    if (method === "OPTIONS") return preflightResponse();

    let body = {};
    if (method === "POST") {
      body = await readJsonBody(request);
    } else if (method === "GET") {
      const url = new URL(request.url);
      body = { watch: parseList(url.searchParams.get("watch")), holdings: parseList(url.searchParams.get("holdings")) };
    } else {
      return jsonResponse(405, { ok: false, error: "지원하지 않는 요청입니다." });
    }

    const res = await computeDashboard(body);
    return jsonResponse(200, res);
  } catch (e) {
    return jsonResponse(500, { ok: false, error: String((e && e.message) || e) });
  }
}
