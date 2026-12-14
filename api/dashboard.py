import json
import urllib.parse
from http.server import BaseHTTPRequestHandler
import requests

YAHOO_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
}

LEV_MAP = {
    "QQQ": ("TQQQ", "나스닥 100"),
    "SOXX": ("SOXL", "반도체"),
    "SPY": ("UPRO", "S&P 500"),
    "069500": ("122630", "코스피 200"),
    "229200": ("233740", "코스닥 150"),
    "QLD": ("", "나스닥 2배"),
    "TQQQ": ("", "나스닥 3배"),
    "SOXL": ("", "반도체 3배"),
    "SCHD": ("", "미국 배당"),
}


def fetch_chart(symbol: str, range_str: str = "6mo", interval: str = "1wk"):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?range={range_str}&interval={interval}"
    r = requests.get(url, headers=YAHOO_HEADERS, timeout=6)
    r.raise_for_status()
    res = r.json()["chart"]["result"][0]
    meta = res.get("meta", {})
    closes = [c for c in res["indicators"]["quote"][0].get("close", []) if c is not None]
    price = meta.get("regularMarketPrice") or (closes[-1] if closes else None)
    return {
        "price": float(price) if price is not None else None,
        "closes": [float(c) for c in closes],
        "currency": meta.get("currency", "USD"),
        "name": meta.get("shortName") or symbol,
    }


def resolve_yahoo_sym(raw: str):
    s = str(raw).strip().upper()
    if s.isdigit() and len(s) == 6:
        return f"{s}.KS"
    return s


def calc_rsi(closes, period=14):
    if len(closes) < period + 1:
        return None
    gains, losses = [], []
    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    for i in range(period, len(gains)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return round(100.0 - (100.0 / (1.0 + rs)), 1)


def fetch_fear_greed():
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://edition.cnn.com/",
        "Origin": "https://edition.cnn.com",
    }
    r = requests.get("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", headers=headers, timeout=5)
    r.raise_for_status()
    fg = r.json().get("fear_and_greed", {})
    return {
        "score": round(float(fg["score"]), 1) if fg.get("score") is not None else None,
        "rating": fg.get("rating", ""),
    }


def compute_dashboard(body: dict):
    watch_list = body.get("watch") or ["QQQ", "SOXX", "SPY", "069500"]
    holdings_syms = body.get("holdings") or []

    items = []
    for raw in watch_list[:16]:
        base = str(raw).strip().upper()
        if not base:
            continue
        ys = resolve_yahoo_sym(base)
        lev_sym, label = LEV_MAP.get(base, ("", base))
        try:
            wk = fetch_chart(ys, "3mo", "1wk")
            if wk["price"] is None and base.isdigit():
                wk = fetch_chart(f"{base}.KQ", "3mo", "1wk")
            closes_w = wk["closes"]
            cur = wk["price"]
            ma5 = sum(closes_w[-5:]) / 5.0 if len(closes_w) >= 5 else None
            diff_pct = ((cur / ma5) - 1.0) * 100.0 if (cur and ma5) else 0.0
            lev_price = None
            if lev_sym:
                try:
                    lev_price = round(fetch_chart(resolve_yahoo_sym(lev_sym), "5d", "1d")["price"], 2)
                except Exception:
                    pass
            items.append({
                "base": base,
                "lev": lev_sym,
                "label": label if label != base else wk.get("name", base),
                "currency": wk["currency"],
                "price": round(cur, 2) if cur else None,
                "ma5": round(ma5, 2) if ma5 else None,
                "diff_pct": round(diff_pct, 2),
                "lev_price": lev_price,
            })
        except Exception as e:
            items.append({"base": base, "lev": lev_sym, "label": label, "error": str(e)})

    quotes = {}
    for raw in holdings_syms[:30]:
        sym = str(raw).strip().upper()
        if not sym:
            continue
        cands = [f"{sym}.KS", f"{sym}.KQ"] if (sym.isdigit() and len(sym) == 6) else [sym]
        for cand in cands:
            try:
                d = fetch_chart(cand, "5d", "1d")
                if d.get("price") is not None:
                    quotes[sym] = {"price": round(d["price"], 2), "currency": d["currency"]}
                    break
            except Exception:
                continue

    vix = tnx = rsi_qqq = rsi_soxx = None
    fx_rate = 1325.0
    try:
        vix = round(fetch_chart("^VIX", "5d", "1d")["price"], 2)
    except Exception:
        pass
    try:
        tnx = round(fetch_chart("^TNX", "5d", "1d")["price"], 2)
    except Exception:
        pass
    try:
        fx_rate = round(fetch_chart("KRW=X", "5d", "1d")["price"], 2)
    except Exception:
        pass
    try:
        rsi_qqq = calc_rsi(fetch_chart("QQQ", "3mo", "1d")["closes"], 14)
    except Exception:
        pass
    try:
        rsi_soxx = calc_rsi(fetch_chart("SOXX", "3mo", "1d")["closes"], 14)
    except Exception:
        pass
    try:
        fg = fetch_fear_greed()
    except Exception:
        fg = {"score": None, "rating": ""}

    return {
        "ok": True,
        "fx_rate": fx_rate,
        "items": items,
        "quotes": quotes,
        "indicators": {
            "vix": vix,
            "tnx": tnx,
            "fear_greed": fg,
            "rsi_qqq": rsi_qqq,
            "rsi_soxx": rsi_soxx,
        },
    }


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
            res = compute_dashboard(body if isinstance(body, dict) else {})
            data = json.dumps(res, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:
            data = json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.end_headers()
            self.wfile.write(data)
