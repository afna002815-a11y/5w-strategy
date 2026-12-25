#!/usr/bin/env python3
"""5주선 전략 — 조건 점검 & 웹 푸시 발송기

GitHub Actions(.github/workflows/push-check.yml)가 15분마다 실행합니다.
- Yahoo Finance 주봉으로 '주봉 5주선 돌파/이탈'을, 일봉으로 RSI(14)를 계산합니다.
- ^VIX(현재·전일 종가) 와 CNN 공포·탐욕 지수를 읽습니다. VIX 20 돌파(공포 선진입)와
  VIX 16 하회(현금 30% 확보)는 전일 종가 대비 '새로 넘어선 순간'에만 알립니다.
- 구독자 목록과 알림 설정은 사이트의 /api/push 에서 받아 옵니다. 이 요청은 VAPID 개인키로
  서명한 짧은 토큰(ES256)으로 인증하므로, Supabase service_role 키는 GitHub 에 두지 않습니다.
- 조건이 맞은 구독자에게만 pywebpush 로 알림을 보냅니다. (이메일은 쓰지 않습니다.)
- 같은 조건을 짧은 시간에 반복 발송하지 않도록 발송 시각(last_sent)을 되돌려 저장해 쿨다운을 둡니다.
- 푸시 서비스가 404/410 을 주면(브라우저에서 구독 해제) 그 구독을 지우도록 보고합니다.

환경 변수
  VAPID_PRIVATE_KEY, VAPID_SUBJECT : 웹 푸시 서명 + API 인증 (VAPID_SUBJECT 기본 https://5w-strategy.pages.dev)
  PUSH_API_URL                     : 기본 https://5w-strategy.pages.dev/api/push
  TEST_MODE=1                      : 조건과 무관하게 테스트 알림 발송 (수동 실행용)
  DRY_RUN=1                        : 계산만 하고 발송/저장하지 않음
  COOLDOWN_CROSS_H / COOLDOWN_H    : 쿨다운 시간 (기본 72h / 12h)
"""

from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone

try:
    import jwt
    import requests
except ImportError:  # pragma: no cover
    print("requests, pyjwt 가 필요합니다: pip install pywebpush pyjwt", file=sys.stderr)
    raise

YAHOO_HOSTS = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
SITE_URL = "https://5w-strategy.pages.dev/"
PUSH_API_URL = os.environ.get("PUSH_API_URL", "").strip() or "https://5w-strategy.pages.dev/api/push"

DEFAULT_WATCH = ["QQQ", "SOXX", "SPY", "069500"]
DEFAULT_SETTINGS = {
    "cross": True,
    "vix": {"on": True, "th": 30},
    "vix20": {"on": True, "th": 20},
    "vix16": {"on": True, "th": 16},
    "fg": {"on": True, "th": 20},
    "rsi": {"on": True, "th": 30},
    "watch": [],
}

COOLDOWN_H = float(os.environ.get("COOLDOWN_H", "12"))
COOLDOWN_CROSS_H = float(os.environ.get("COOLDOWN_CROSS_H", "72"))
TEST_MODE = os.environ.get("TEST_MODE", "").strip().lower() in ("1", "true", "yes", "on")
DRY_RUN = os.environ.get("DRY_RUN", "").strip().lower() in ("1", "true", "yes", "on")

VAPID_PRIVATE_KEY = os.environ.get("VAPID_PRIVATE_KEY", "")
# py_vapid 는 sub 에 끝 슬래시가 있으면 거부합니다. (https://5w-strategy.pages.dev 까지만)
VAPID_SUBJECT = os.environ.get("VAPID_SUBJECT", "").strip() or "https://5w-strategy.pages.dev"

_VAPID = None


def vapid():
    """PEM 개인키로 만든 Vapid 객체(서명 + JWT 용)."""
    global _VAPID
    if _VAPID is None:
        from py_vapid import Vapid

        _VAPID = Vapid.from_pem(VAPID_PRIVATE_KEY.encode())
    return _VAPID


# ---------------------------------------------------------------- 공용 유틸
def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def rnd(value, digits=2):
    if value is None:
        return None
    try:
        return round(float(value), digits)
    except (TypeError, ValueError):
        return None


def resolve_yahoo_sym(sym: str) -> str:
    s = str(sym or "").strip().upper()
    if len(s) == 6 and s.isdigit():
        return f"{s}.KS"
    return s


def http_get(url: str, **kwargs):
    headers = kwargs.pop("headers", {}) or {}
    headers.setdefault("User-Agent", UA)
    try:
        return requests.get(url, headers=headers, timeout=20, **kwargs)
    except requests.RequestException as exc:
        print(f"  ! 요청 실패 {url} :: {exc}", file=sys.stderr)
        return None


# ---------------------------------------------------------------- 시세/지표
def fetch_yahoo_closes(symbol: str, range_str: str, interval: str):
    """(closes, price, currency, name) 또는 실패 시 None."""
    import urllib.parse

    q = urllib.parse.quote(symbol, safe="")
    for host in YAHOO_HOSTS:
        url = f"{host}/v8/finance/chart/{q}?range={range_str}&interval={interval}"
        r = http_get(url, headers={"Accept": "application/json,text/plain,*/*"})
        if r is None:
            continue
        if r.status_code != 200:
            print(f"  ! Yahoo {r.status_code} {symbol} {interval}")
            time.sleep(0.5)
            continue
        try:
            data = r.json()
        except ValueError:
            continue
        result = ((data or {}).get("chart") or {}).get("result") or []
        if not result:
            continue
        res = result[0]
        meta = res.get("meta") or {}
        quotes = ((res.get("indicators") or {}).get("quote") or [{}])[0]
        closes = [float(c) for c in (quotes.get("close") or []) if c is not None]
        price = meta.get("regularMarketPrice")
        if price is None and closes:
            price = closes[-1]
        return {
            "closes": closes,
            "price": None if price is None else float(price),
            "currency": meta.get("currency") or "USD",
            "name": meta.get("shortName") or symbol,
        }
    return None


def fetch_stooq_closes(symbol: str, interval: str):
    """Yahoo 가 막힐 때 쓰는 보조 소스(미국 티커만). interval: 'w' 또는 'd'."""
    base = symbol.lower()
    if not base or base.endswith(".ks") or base.endswith(".kq") or base.startswith("^"):
        return None
    url = f"https://stooq.com/q/d/l/?s={base}.us&i={interval}&d1=20240101&d2=20301231"
    r = http_get(url)
    if r is None or r.status_code != 200 or "Date" not in (r.text or "")[:200]:
        return None
    closes = []
    for line in r.text.strip().splitlines()[1:]:
        parts = line.split(",")
        if len(parts) >= 5:
            try:
                closes.append(float(parts[4]))
            except ValueError:
                continue
    if len(closes) < 6:
        return None
    return {"closes": closes, "price": closes[-1], "currency": "USD", "name": symbol}


def calc_rsi(closes, period: int = 14):
    """dashboard.js 와 같은 Wilder 방식 RSI(14)."""
    if not closes or len(closes) < period + 1:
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
    return round(100.0 - 100.0 / (1.0 + rs), 1)


def symbol_state(sym: str):
    """주봉 5주선/돌파 여부 + 일봉 RSI(14)."""
    ysym = resolve_yahoo_sym(sym)
    weekly = fetch_yahoo_closes(ysym, "6mo", "1wk")
    used = ysym
    if weekly is None and len(str(sym)) == 6 and str(sym).isdigit():
        used = f"{sym}.KQ"
        weekly = fetch_yahoo_closes(used, "6mo", "1wk")
    if weekly is None:
        weekly = fetch_stooq_closes(ysym, "w")
    if weekly is None:
        return None

    closes_w = weekly["closes"]
    cur = weekly["price"]
    ma5 = sum(closes_w[-5:]) / 5.0 if len(closes_w) >= 5 else None
    diff_pct = ((cur / ma5 - 1.0) * 100.0) if (cur and ma5) else None

    cross = None
    prev_ma5 = None
    if len(closes_w) >= 6 and ma5 is not None and cur is not None:
        prev_close = closes_w[-2]
        prev_ma5 = sum(closes_w[-6:-1]) / 5.0
        if prev_close <= prev_ma5 and cur > ma5:
            cross = "up"
        elif prev_close >= prev_ma5 and cur < ma5:
            cross = "down"

    daily = fetch_yahoo_closes(used, "6mo", "1d")
    if daily is None:
        daily = fetch_stooq_closes(used, "d")
    rsi = calc_rsi(daily["closes"]) if daily else None

    return {
        "sym": sym,
        "price": rnd(cur),
        "ma5": rnd(ma5),
        "diff_pct": rnd(diff_pct),
        "prev_ma5": rnd(prev_ma5),
        "cross": cross,
        "rsi": rsi,
        "currency": weekly["currency"],
    }


def fetch_vix():
    """(현재 VIX, 전일 종가) — 조회 실패 시 (None, None).

    Yahoo 일봉의 마지막 종가는 장중에 현재가로 계속 갱신되므로,
    마지막 값이 현재가와 같으면 그 전 값(closes[-2])이 전일 종가입니다.
    """
    d = fetch_yahoo_closes("^VIX", "5d", "1d")
    if d is None:
        return None, None
    price = rnd(d["price"])
    closes = d.get("closes") or []
    prev = None
    if closes:
        last = rnd(closes[-1])
        if price is not None and last is not None and abs(last - price) / max(abs(price), 0.01) < 0.001:
            prev = rnd(closes[-2]) if len(closes) >= 2 else None
        else:
            prev = last
    return price, prev


def fetch_fear_greed():
    url = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata"
    r = http_get(
        url,
        headers={
            "Accept": "application/json, text/plain, */*",
            "Referer": "https://edition.cnn.com/",
            "Origin": "https://edition.cnn.com",
        },
    )
    if r is None or r.status_code != 200:
        return None
    try:
        data = r.json()
    except ValueError:
        return None
    fg = (data or {}).get("fear_and_greed") or {}
    score = fg.get("score")
    if score is None:
        return None
    return {"score": rnd(score, 1), "rating": fg.get("rating") or ""}


def fg_label(score):
    if score is None:
        return ""
    if score <= 25:
        return "극도공포"
    if score <= 45:
        return "공포"
    if score <= 55:
        return "중립"
    if score <= 75:
        return "탐욕"
    return "극도탐욕"


# ---------------------------------------------------------------- 사이트 API
def tick_token() -> str:
    """VAPID 개인키로 서명한 짧은 수명의 토큰. /api/push 가 공개키로 검증합니다."""
    payload = {
        "aud": "ma5-push-tick",
        "iat": int(now_utc().timestamp()),
        "exp": int((now_utc() + timedelta(minutes=10)).timestamp()),
    }
    return jwt.encode(payload, vapid().private_key, algorithm="ES256")


def api_post(body: dict) -> dict:
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {tick_token()}"}
    r = requests.post(PUSH_API_URL, headers=headers, data=json.dumps(body), timeout=30)
    if r.status_code != 200:
        raise SystemExit(f"/api/push {body.get('action')} 실패 (HTTP {r.status_code}) {r.text[:200]}")
    try:
        return r.json()
    except ValueError:
        raise SystemExit("/api/push 응답을 읽지 못했습니다.")


def load_subscriptions():
    data = api_post({"action": "tick"})
    rows = data.get("subscriptions") if isinstance(data, dict) else None
    return rows if isinstance(rows, list) else []


def flush_report(updates: list, deletes: list):
    if DRY_RUN or not (updates or deletes):
        return
    api_post({"action": "report", "updates": updates, "deletes": deletes})
    print(f"  · 사이트에 결과 반영 — 발송기록 {len(updates)}건 · 구독정리 {len(deletes)}건")


# ---------------------------------------------------------------- 알림 판정
def merge_settings(raw) -> dict:
    s = raw if isinstance(raw, dict) else {}
    out = {"cross": s.get("cross", True) is not False, "watch": s.get("watch") or []}
    for key, default in (
        ("vix", DEFAULT_SETTINGS["vix"]),
        ("vix20", DEFAULT_SETTINGS["vix20"]),
        ("vix16", DEFAULT_SETTINGS["vix16"]),
        ("fg", DEFAULT_SETTINGS["fg"]),
        ("rsi", DEFAULT_SETTINGS["rsi"]),
    ):
        val = s.get(key)
        if isinstance(val, dict):
            out[key] = {"on": val.get("on") is not False, "th": val.get("th", default["th"])}
        elif val is False:
            out[key] = {"on": False, "th": default["th"]}
        else:
            out[key] = dict(default)
    return out


def cooling(last_sent: dict, key: str, hours: float) -> bool:
    ts = last_sent.get(key)
    if not ts:
        return False
    try:
        when = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return False
    return now_utc() - when < timedelta(hours=hours)


def fmt_price(value, currency="USD"):
    if value is None:
        return "-"
    try:
        v = float(value)
    except (TypeError, ValueError):
        return str(value)
    return f"{v:,.0f}원" if currency == "KRW" else f"${v:,.2f}"


def build_alerts(settings: dict, states: dict, vix, fg, vix_prev=None) -> list:
    """조건 충족 알림 목록. 각 항목은 {key, kind, label, text} 형태."""
    alerts = []
    watch = settings.get("watch") or []
    if not watch:
        watch = DEFAULT_WATCH

    if settings.get("cross", True):
        for sym in watch:
            st = states.get(sym)
            if not st or not st.get("cross"):
                continue
            cur_txt = fmt_price(st.get("price"), st.get("currency") or "USD")
            ma_txt = fmt_price(st.get("ma5"), st.get("currency") or "USD")
            diff = st.get("diff_pct")
            diff_txt = f"{diff:+.2f}%" if isinstance(diff, (int, float)) else "-"
            if st["cross"] == "up":
                label = f"{sym} 주봉 5주선 돌파 ▲"
            else:
                label = f"{sym} 주봉 5주선 이탈 ▼"
            alerts.append(
                {
                    "key": f"cross:{sym}:{st['cross']}",
                    "kind": st["cross"],
                    "label": label,
                    "text": f"현재 {cur_txt} / 5주선 {ma_txt} ({diff_txt})",
                }
            )

    if settings["vix"]["on"] and vix is not None and vix >= float(settings["vix"]["th"]):
        alerts.append(
            {
                "key": "vix",
                "kind": "danger",
                "label": "VIX 경계",
                "text": f"VIX {vix:.1f} (기준 {settings['vix']['th']} 이상)",
            }
        )

    # VIX 20 돌파(공포 선진입)·16 하회(현금 30% 확보)는 전일 종가 대비 '새로 넘어선 순간'에만 알립니다.
    v20 = settings.get("vix20") or DEFAULT_SETTINGS["vix20"]
    if v20.get("on", True) and vix is not None and vix_prev is not None:
        th20 = float(v20.get("th", 20))
        if vix_prev < th20 <= vix:
            alerts.append(
                {
                    "key": "vix20",
                    "kind": "danger",
                    "label": "VIX 20 돌파 · 공포 선진입 신호",
                    "text": f"VIX {vix:.1f} (전일 {vix_prev:.1f} → {th20:.0f} 돌파) · 5주선 아래라면 절반 분할 매수 구간",
                }
            )

    v16 = settings.get("vix16") or DEFAULT_SETTINGS["vix16"]
    if v16.get("on", True) and vix is not None and vix_prev is not None:
        th16 = float(v16.get("th", 16))
        if vix_prev > th16 >= vix:
            alerts.append(
                {
                    "key": "vix16",
                    "kind": "up",
                    "label": "VIX 16 하회 · 현금 30% 확보 신호",
                    "text": f"VIX {vix:.1f} (전일 {vix_prev:.1f} → {th16:.0f} 하회) · 5주선 위라면 주식 70%·현금 30% 구간",
                }
            )

    if settings["fg"]["on"] and fg and fg.get("score") is not None and fg["score"] <= float(settings["fg"]["th"]):
        alerts.append(
            {
                "key": "fg",
                "kind": "danger",
                "label": "공포·탐욕 지수 낮음",
                "text": f"공탐지수 {fg['score']:.0f} (기준 {settings['fg']['th']} 이하 · {fg_label(fg['score'])})",
            }
        )

    if settings["rsi"]["on"]:
        for sym in watch:
            st = states.get(sym)
            if not st or st.get("rsi") is None:
                continue
            if float(st["rsi"]) <= float(settings["rsi"]["th"]):
                alerts.append(
                    {
                        "key": f"rsi:{sym}",
                        "kind": "rsi",
                        "label": f"{sym} RSI(14) 과매도",
                        "text": f"RSI {st['rsi']} (기준 {settings['rsi']['th']} 이하)",
                    }
                )
    return alerts


def send_push(endpoint: str, p256dh: str, auth: str, payload: dict):
    """성공하면 (True, 상태코드), 구독이 사라졌으면 (False, 404/410), 그 외 (False, 코드)."""
    from pywebpush import WebPushException, webpush

    try:
        resp = webpush(
            subscription_info={"endpoint": endpoint, "keys": {"p256dh": p256dh, "auth": auth}},
            data=json.dumps(payload, ensure_ascii=False),
            vapid_private_key=vapid(),
            vapid_claims={"sub": VAPID_SUBJECT},
            timeout=20,
        )
        return True, getattr(resp, "status_code", 201)
    except WebPushException as exc:
        status = None
        if getattr(exc, "response", None) is not None:
            status = exc.response.status_code
        return False, status
    except Exception as exc:  # noqa: BLE001
        print(f"  ! 발송 예외: {exc}", file=sys.stderr)
        return False, None


# ---------------------------------------------------------------- 실행
def main() -> int:
    started = time.time()
    subs = load_subscriptions()
    print(f"[1/4] 구독 {len(subs)}건")

    all_watch = set(DEFAULT_WATCH)
    for row in subs:
        s = merge_settings(row.get("settings"))
        for sym in (s.get("watch") or []):
            if sym:
                all_watch.add(str(sym).strip().upper())

    print(f"[2/4] 지표 계산 — 종목 {len(all_watch)}개")
    states = {}
    for sym in sorted(all_watch):
        st = symbol_state(sym)
        if st is None:
            print(f"  - {sym}: 조회 실패")
            continue
        states[sym] = st
        cross_txt = {"up": "돌파▲", "down": "이탈▼", None: "-"}[st["cross"]]
        print(
            f"  - {sym}: 현재 {st['price']} / 5주선 {st['ma5']} "
            f"({st['diff_pct'] if st['diff_pct'] is not None else '-'}%) {cross_txt} / RSI {st['rsi']}"
        )

    vix, vix_prev = fetch_vix()
    fg = fetch_fear_greed()
    print(f"[3/4] VIX {vix} (전일 {vix_prev}) · 공포탐욕 {fg}")

    if not subs:
        print("구독자가 없어 발송할 알림이 없습니다.")
        return 0

    updates = []
    deletes = []
    sent_total = 0

    for row in subs:
        endpoint = row.get("endpoint") or ""
        p256dh = row.get("p256dh") or ""
        auth = row.get("auth") or ""
        if not (endpoint and p256dh and auth):
            continue
        user = row.get("username") or "guest"
        settings = merge_settings(row.get("settings"))
        last_sent = row.get("last_sent") if isinstance(row.get("last_sent"), dict) else {}

        if TEST_MODE:
            qqq = states.get("QQQ") or {}
            payload = {
                "title": "🔔 테스트 알림 (5주선 전략)",
                "body": "웹 푸시가 정상 동작합니다. 알림 설정에서 켜고 끌 수 있어요.",
                "items": [
                    {"label": "VIX", "text": f"{vix}"},
                    {"label": "QQQ RSI(14)", "text": f"{qqq.get('rsi')}"},
                ],
                "url": SITE_URL,
                "tag": "ma5-test",
            }
            ok, status = send_push(endpoint, p256dh, auth, payload)
            print(f"  · [{user}] 테스트 발송 {'성공' if ok else '실패'} (HTTP {status})")
            sent_total += 1 if ok else 0
            if status in (404, 410):
                deletes.append(endpoint)
            continue

        alerts = build_alerts(settings, states, vix, fg, vix_prev)
        fresh = []
        for a in alerts:
            hours = COOLDOWN_CROSS_H if a["key"].startswith("cross:") else COOLDOWN_H
            if cooling(last_sent, a["key"], hours):
                continue
            fresh.append(a)

        if not fresh:
            continue

        payload = {
            "title": "🔔 5주선 전략 알림",
            "body": " · ".join(a["label"] for a in fresh),
            "items": [{"label": a["label"], "text": a["text"]} for a in fresh],
            "url": SITE_URL,
            "tag": f"ma5-{fresh[0]['key'].replace(':', '-')}",
        }
        ok, status = send_push(endpoint, p256dh, auth, payload)
        if ok:
            sent_total += 1
            stamp = now_utc().replace(microsecond=0).isoformat().replace("+00:00", "Z")
            for a in fresh:
                last_sent[a["key"]] = stamp
            updates.append({"endpoint": endpoint, "last_sent": last_sent})
            print(f"  · [{user}] 알림 발송 {len(fresh)}건: " + " · ".join(a["label"] for a in fresh))
        else:
            print(f"  · [{user}] 발송 실패 (HTTP {status})")
            if status in (404, 410):
                deletes.append(endpoint)

    print("[4/4] 결과 반영")
    flush_report(updates, deletes)
    print(f"완료 — 발송 {sent_total}건 · 구독 정리 {len(deletes)}건 · {time.time() - started:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
