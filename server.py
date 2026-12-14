"""5주선 전략 - 단일 파일 웹 서버 (Koyeb / 로컬 공용).

- /api/auth, /api/portfolio, /api/dashboard 요청을 api/ 아래 핸들러 로직으로 넘긴다.
- 나머지 경로는 public/ 정적 파일을 서빙하고, 없는 경로는 public/index.html 로 돌린다.
"""

import json
import mimetypes
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
API_DIR = os.path.join(BASE_DIR, "api")
PUBLIC_DIR = os.path.join(BASE_DIR, "public")

sys.path.insert(0, API_DIR)
import auth as auth_api  # noqa: E402
import dashboard as dashboard_api  # noqa: E402
import portfolio as portfolio_api  # noqa: E402

INDEX_FILE = os.path.join(PUBLIC_DIR, "index.html")
DEFAULT_PORT = 8000

mimetypes.add_type("image/png", ".png")
mimetypes.add_type("image/svg+xml", ".svg")


def _read_json(req):
    try:
        length = int(req.headers.get("Content-Length") or 0)
    except (TypeError, ValueError):
        length = 0
    if length <= 0:
        return {}
    raw = req.rfile.read(length)
    try:
        body = json.loads(raw.decode("utf-8"))
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


def _send_json(req, status, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    req.send_response(status)
    req.send_header("Content-Type", "application/json; charset=utf-8")
    req.send_header("Content-Length", str(len(body)))
    req.send_header("Cache-Control", "no-store")
    req.end_headers()
    if getattr(req, "command", "") != "HEAD":
        req.wfile.write(body)


def _send_file(req, path):
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError:
        return False
    ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
    if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
        ctype += "; charset=utf-8"
    req.send_response(200)
    req.send_header("Content-Type", ctype)
    req.send_header("Content-Length", str(len(data)))
    if path.endswith(".html"):
        req.send_header("Cache-Control", "no-cache")
    else:
        req.send_header("Cache-Control", "public, max-age=3600")
    req.end_headers()
    if getattr(req, "command", "") != "HEAD":
        req.wfile.write(data)
    return True


def _api_route(route):
    """'/api/auth' -> 'auth' 등. API 경로가 아니면 None."""
    if route == "/api" or route.startswith("/api/"):
        return route[len("/api/"):].strip("/") if route != "/api" else ""
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "ma5-web/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # --- 내부 디스패치 -------------------------------------------------
    def _handle_api(self, route, query, method):
        if route == "auth":
            if method == "GET":
                return auth_api.handle_get(query, self.headers)
            if method == "POST":
                return auth_api.handle_post(_read_json(self))
            return 405, {"ok": False, "error": "지원하지 않는 메서드입니다."}
        if route == "portfolio":
            if method == "GET":
                return portfolio_api.handle_get(self.headers)
            if method == "POST":
                return portfolio_api.handle_post(self.headers, _read_json(self))
            return 405, {"ok": False, "error": "지원하지 않는 메서드입니다."}
        if route == "dashboard":
            if method == "POST":
                return 200, dashboard_api.compute_dashboard(_read_json(self))
            if method == "GET":
                return 200, dashboard_api.compute_dashboard({})
            return 405, {"ok": False, "error": "지원하지 않는 메서드입니다."}
        if route == "health":
            return 200, {"ok": True, "service": "5w-strategy"}
        return 404, {"ok": False, "error": "없는 API 경로입니다."}

    def _serve(self, method):
        parsed = urllib.parse.urlsplit(self.path)
        route = urllib.parse.unquote(parsed.path or "/")

        api_name = _api_route(route)
        if api_name is not None:
            try:
                status, obj = self._handle_api(api_name, parsed.query, method)
            except Exception as e:  # 핸들러 내부 오류는 JSON 으로 돌려준다
                status, obj = 500, {"ok": False, "error": str(e)}
            _send_json(self, status, obj)
            return

        # 정적 파일
        rel = route.lstrip("/")
        if rel in ("", "index.html"):
            _send_file(self, INDEX_FILE)
            return

        target = os.path.normpath(os.path.join(PUBLIC_DIR, rel))
        if not target.startswith(PUBLIC_DIR + os.sep):
            _send_json(self, 403, {"ok": False, "error": "접근할 수 없습니다."})
            return
        if os.path.isfile(target) and _send_file(self, target):
            return
        # SPA 스타일: 모르는 경로는 index 로
        _send_file(self, INDEX_FILE)

    # --- HTTP 메서드 ---------------------------------------------------
    def do_GET(self):
        self._serve("GET")

    def do_HEAD(self):
        self._serve("HEAD")

    def do_POST(self):
        self._serve("POST")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Allow", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()


def main():
    port = int(os.environ.get("PORT", str(DEFAULT_PORT)))
    host = os.environ.get("HOST", "0.0.0.0")
    ThreadingHTTPServer.allow_reuse_address = True
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    print(f"5주선 전략 서버 시작: http://{host}:{port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
