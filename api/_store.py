import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
import requests

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
AUTH_SECRET = os.environ.get("AUTH_SECRET") or SUPABASE_KEY or "local-dev-secret-change-in-prod"

LOCAL_DB_PATH = os.environ.get("LOCAL_DB_PATH", "/tmp/ma5_web_local_db.json")
_LOCK = threading.Lock()
TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30  # 30 days


def normalize_username(raw: str) -> str:
    return str(raw or "").strip().lower()


def validate_username(raw: str):
    u = normalize_username(raw)
    if len(u) < 2 or len(u) > 24:
        return None, "아이디는 2~24자로 입력해 주세요."
    if not re.match(r"^[a-z0-9가-힣._-]+$", u):
        return None, "아이디는 영문, 숫자, 한글, 마침표(.), 밑줄(_), 하이픈(-)만 사용할 수 있어요."
    return u, None


def validate_password(raw: str):
    p = str(raw or "")
    if len(p) < 4 or len(p) > 64:
        return None, "비밀번호는 4자 이상 입력해 주세요."
    return p, None


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120000)
    return f"pbkdf2_sha256$120000${salt}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        alg, iters, salt, digest_hex = stored.split("$", 3)
        if alg != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), int(iters))
        return hmac.compare_digest(dk.hex(), digest_hex)
    except Exception:
        return False


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode(s + pad)


def issue_token(username: str) -> str:
    payload = {"u": username, "exp": int(time.time()) + TOKEN_TTL_SECONDS}
    raw = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64url_encode(hmac.new(AUTH_SECRET.encode("utf-8"), raw.encode("utf-8"), hashlib.sha256).digest())
    return f"{raw}.{sig}"


def verify_token(token: str):
    try:
        if not token or "." not in token:
            return None
        raw, sig = token.split(".", 1)
        expected = _b64url_encode(hmac.new(AUTH_SECRET.encode("utf-8"), raw.encode("utf-8"), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expected):
            return None
        payload = json.loads(_b64url_decode(raw).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload.get("u")
    except Exception:
        return None


def _use_supabase() -> bool:
    return bool(SUPABASE_URL and SUPABASE_KEY)


def _sb_headers(extra=None):
    h = {
        "apikey": SUPABASE_KEY,
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "Content-Type": "application/json",
    }
    if extra:
        h.update(extra)
    return h


def _local_read():
    if not os.path.exists(LOCAL_DB_PATH):
        return {"users": {}, "portfolios": {}}
    try:
        with open(LOCAL_DB_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"users": {}, "portfolios": {}}


def _local_write(db):
    os.makedirs(os.path.dirname(LOCAL_DB_PATH) or ".", exist_ok=True)
    with open(LOCAL_DB_PATH, "w", encoding="utf-8") as f:
        json.dump(db, f, ensure_ascii=False, indent=2)


def get_user(username: str):
    if _use_supabase():
        q = urllib.parse.quote(username)
        r = requests.get(
            f"{SUPABASE_URL}/rest/v1/ma5_users?username=eq.{q}&select=username,pw_hash",
            headers=_sb_headers(),
            timeout=6,
        )
        r.raise_for_status()
        rows = r.json()
        return rows[0] if rows else None
    with _LOCK:
        db = _local_read()
        u = db["users"].get(username)
        return {"username": username, "pw_hash": u["pw_hash"]} if u else None


def create_user(username: str, pw_hash: str):
    if _use_supabase():
        r = requests.post(
            f"{SUPABASE_URL}/rest/v1/ma5_users",
            headers=_sb_headers({"Prefer": "return=representation"}),
            json={"username": username, "pw_hash": pw_hash},
            timeout=6,
        )
        if r.status_code == 409:
            return False
        r.raise_for_status()
        return True
    with _LOCK:
        db = _local_read()
        if username in db["users"]:
            return False
        db["users"][username] = {"pw_hash": pw_hash, "created_at": int(time.time())}
        _local_write(db)
        return True


def get_portfolio(username: str):
    if _use_supabase():
        q = urllib.parse.quote(username)
        r = requests.get(
            f"{SUPABASE_URL}/rest/v1/ma5_portfolios?username=eq.{q}&select=data,updated_at",
            headers=_sb_headers(),
            timeout=6,
        )
        r.raise_for_status()
        rows = r.json()
        return rows[0]["data"] if rows else None
    with _LOCK:
        db = _local_read()
        row = db["portfolios"].get(username)
        return row["data"] if row else None


def save_portfolio(username: str, data: dict):
    if _use_supabase():
        r = requests.post(
            f"{SUPABASE_URL}/rest/v1/ma5_portfolios?on_conflict=username",
            headers=_sb_headers({"Prefer": "resolution=merge-duplicates,return=representation"}),
            json={"username": username, "data": data},
            timeout=6,
        )
        r.raise_for_status()
        return True
    with _LOCK:
        db = _local_read()
        db["portfolios"][username] = {"data": data, "updated_at": int(time.time())}
        _local_write(db)
        return True
