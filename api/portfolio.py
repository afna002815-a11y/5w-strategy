import json
import os
import sys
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


def _send_json(req, status, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    req.send_response(status)
    req.send_header("Content-Type", "application/json; charset=utf-8")
    req.send_header("Cache-Control", "no-store")
    req.end_headers()
    req.wfile.write(body)


def _auth_user(headers):
    auth = headers.get("Authorization") or ""
    token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    uname = _store.verify_token(token)
    if not uname:
        return None
    if not _store.get_user(uname):
        return None
    return uname


def handle_get(headers):
    uname = _auth_user(headers)
    if not uname:
        return 401, {"ok": False, "error": "로그인이 필요합니다."}
    data = _store.get_portfolio(uname)
    return 200, {"ok": True, "username": uname, "portfolio": data}


def handle_post(headers, body):
    uname = _auth_user(headers)
    if not uname:
        return 401, {"ok": False, "error": "로그인이 필요합니다."}
    portfolio = body.get("portfolio")
    if not isinstance(portfolio, dict):
        return 400, {"ok": False, "error": "저장할 데이터가 올바르지 않습니다."}
    _store.save_portfolio(uname, portfolio)
    return 200, {"ok": True, "username": uname}


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            status, obj = handle_get(self.headers)
            _send_json(self, status, obj)
        except Exception as e:
            _send_json(self, 500, {"ok": False, "error": str(e)})

    def do_POST(self):
        try:
            body = _read_json(self)
            status, obj = handle_post(self.headers, body)
            _send_json(self, status, obj)
        except Exception as e:
            _send_json(self, 500, {"ok": False, "error": str(e)})
