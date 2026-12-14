import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(__file__))
import _store


def _read_json(req):
    length = int(req.headers.get("Content-Length") or 0)
    if length <= 0:
        return {}
    raw = req.rfile.read(length)
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return {}


def _bearer_token(req):
    auth = req.headers.get("Authorization") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return ""


def _send_json(req, status, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    req.send_response(status)
    req.send_header("Content-Type", "application/json; charset=utf-8")
    req.send_header("Cache-Control", "no-store")
    req.end_headers()
    req.wfile.write(body)


def handle_get(query_str, headers):
    qs = urllib.parse.parse_qs(query_str or "")
    action = (qs.get("action") or [""])[0]

    if action == "check":
        raw_user = (qs.get("username") or [""])[0]
        uname, err = _store.validate_username(raw_user)
        if err:
            return 200, {"ok": True, "available": False, "reason": err}
        existing = _store.get_user(uname)
        return 200, {
            "ok": True,
            "available": existing is None,
            "username": uname,
            "reason": "" if existing is None else "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요.",
        }

    if action == "me":
        auth = headers.get("Authorization") or ""
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        uname = _store.verify_token(token)
        if not uname:
            return 401, {"ok": False, "error": "인증이 만료되었거나 유효하지 않아요."}
        user = _store.get_user(uname)
        if not user:
            return 401, {"ok": False, "error": "계정을 찾을 수 없어요."}
        portfolio = _store.get_portfolio(uname)
        return 200, {"ok": True, "username": uname, "portfolio": portfolio}

    return 400, {"ok": False, "error": "잘못된 요청입니다."}


def handle_post(body):
    action = body.get("action")

    if action == "register":
        uname, err = _store.validate_username(body.get("username"))
        if err:
            return 400, {"ok": False, "error": err}
        pw, err = _store.validate_password(body.get("password"))
        if err:
            return 400, {"ok": False, "error": err}

        if _store.get_user(uname) is not None:
            return 409, {"ok": False, "error": "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요."}

        pw_hash = _store.hash_password(pw)
        created = _store.create_user(uname, pw_hash)
        if not created:
            return 409, {"ok": False, "error": "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요."}

        portfolio = body.get("portfolio") if isinstance(body.get("portfolio"), dict) else {}
        _store.save_portfolio(uname, portfolio)
        token = _store.issue_token(uname)
        return 200, {"ok": True, "username": uname, "token": token, "portfolio": portfolio}

    if action == "login":
        uname, err = _store.validate_username(body.get("username"))
        if err:
            return 400, {"ok": False, "error": "아이디 또는 비밀번호를 확인해 주세요."}
        pw = str(body.get("password") or "")
        user = _store.get_user(uname)
        if not user or not _store.verify_password(pw, user["pw_hash"]):
            return 401, {"ok": False, "error": "아이디 또는 비밀번호가 맞지 않아요."}
        portfolio = _store.get_portfolio(uname)
        token = _store.issue_token(uname)
        return 200, {"ok": True, "username": uname, "token": token, "portfolio": portfolio}

    return 400, {"ok": False, "error": "지원하지 않는 요청입니다."}


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            parsed = urllib.parse.urlsplit(self.path)
            status, obj = handle_get(parsed.query, self.headers)
            _send_json(self, status, obj)
        except Exception as e:
            _send_json(self, 500, {"ok": False, "error": str(e)})

    def do_POST(self):
        try:
            body = _read_json(self)
            status, obj = handle_post(body)
            _send_json(self, status, obj)
        except Exception as e:
            _send_json(self, 500, {"ok": False, "error": str(e)})
