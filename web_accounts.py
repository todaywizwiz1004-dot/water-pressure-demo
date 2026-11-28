"""관제 계정, 세션 및 기기별 푸시 구독."""
import base64
from hashlib import pbkdf2_hmac, sha256
from hmac import compare_digest
from http.cookies import CookieError, SimpleCookie
import json
import os
import re
from secrets import token_bytes, token_urlsafe
from sqlite3 import IntegrityError
from time import time
from urllib.parse import urlsplit

SESSION_AGE = 7 * 24 * 3600
COOKIE = "water_session"
ROUNDS = 600_000
PUSH_HOSTS = {"fcm.googleapis.com", "updates.push.services.mozilla.com",
              "web.push.apple.com", "notify.windows.com"}
KEY = re.compile(r"[A-Za-z0-9_-]+")


def init_accounts(conn):
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS web_users (
            id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL,
            salt BLOB NOT NULL, password_hash BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS web_admins (
            user_id INTEGER PRIMARY KEY REFERENCES web_users(id)
        );
        CREATE TABLE IF NOT EXISTS web_sessions (
            digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS web_push (
            endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
            subscription TEXT NOT NULL, event_cursor INTEGER NOT NULL
        );
    """)


def account_input(body):
    username, password = body.get("username"), body.get("password")
    if not isinstance(username, str) or not re.fullmatch("[A-Za-z0-9_]{3,32}", username):
        raise ValueError("아이디는 영문, 숫자, 밑줄로 3~32자 입력해 주세요.")
    if not isinstance(password, str) or not 8 <= len(password) <= 128:
        raise ValueError("비밀번호는 8~128자여야 합니다.")
    return username.lower(), password


def password_digest(password, salt):
    return pbkdf2_hmac("sha256", password.encode(), salt, ROUNDS)


def register(conn, body):
    username, password = account_input(body)
    salt = token_bytes(16)
    try:
        with conn:
            return conn.execute(
                "INSERT INTO web_users(username,salt,password_hash) VALUES (?,?,?)",
                (username, salt, password_digest(password, salt)),
            ).lastrowid
    except IntegrityError as error:
        raise ValueError("이미 사용 중인 아이디예요.") from error


def login(conn, body):
    username, password = account_input(body)
    user = conn.execute("SELECT id,salt,password_hash FROM web_users WHERE username=?", (username,)).fetchone()
    actual = password_digest(password, user[1] if user else bytes(16))
    if not compare_digest(actual, user[2] if user else bytes(32)) or user is None:
        raise PermissionError("아이디 또는 비밀번호를 확인해 주세요.")
    return user[0]


def cookie_token(header):
    jar = SimpleCookie()
    try:
        jar.load(header or "")
    except CookieError:
        return ""
    return jar[COOKIE].value if COOKIE in jar else ""


def token_digest(token):
    return sha256(token.encode()).hexdigest()


def start_session(conn, user_id, old_token):
    token = token_urlsafe(32)
    with conn:
        conn.execute("DELETE FROM web_sessions WHERE expires <= ? OR digest=?", (int(time()), token_digest(old_token)))
        conn.execute("INSERT INTO web_sessions VALUES (?,?,?)", (token_digest(token), user_id, int(time()) + SESSION_AGE))
    return token


def current_user(conn, token):
    if not token:
        return None
    return conn.execute(
        """SELECT u.id,u.username FROM web_sessions s JOIN web_users u ON u.id=s.user_id
           WHERE s.digest=? AND s.expires>?""",
        (token_digest(token), int(time())),
    ).fetchone()


def end_session(conn, token):
    with conn:
        conn.execute("DELETE FROM web_sessions WHERE digest=?", (token_digest(token),))


def push_public_key():
    return os.getenv("WATER_VAPID_PUBLIC", "") if (
        os.getenv("WATER_VAPID_PRIVATE") and os.getenv("WATER_VAPID_SUBJECT")
    ) else ""


def validate_subscription(body):
    endpoint, keys = body.get("endpoint"), body.get("keys")
    if not isinstance(endpoint, str) or not 1 <= len(endpoint) <= 2048 or not isinstance(keys, dict):
        raise ValueError("이 기기의 알림 구독 정보를 확인해 주세요.")
    url = urlsplit(endpoint)
    hostname = url.hostname or ""
    supported = hostname in PUSH_HOSTS or hostname.endswith(".push.apple.com") or hostname.endswith(".notify.windows.com")
    if url.scheme != "https" or not supported or url.port not in (None, 443) or url.username or url.password or url.fragment:
        raise ValueError("지원되는 브라우저 알림 주소가 아니에요.")
    valid_keys = {}
    for name, expected_length in (("p256dh", 65), ("auth", 16)):
        value = keys.get(name)
        if not isinstance(value, str) or len(value) > 100 or not KEY.fullmatch(value):
            raise ValueError("이 기기의 알림 키가 올바르지 않아요.")
        decoded = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
        if len(decoded) != expected_length or (name == "p256dh" and decoded[0] != 4):
            raise ValueError("이 기기의 알림 키가 올바르지 않아요.")
        valid_keys[name] = value
    return {"endpoint": endpoint, "keys": valid_keys}


def save_subscription(conn, user_id, body):
    subscription = validate_subscription(body)
    with conn:
        conn.execute("""
            INSERT INTO web_push(endpoint,user_id,subscription,event_cursor)
            VALUES (?,?,?,(SELECT COALESCE(MAX(id),0) FROM events))
            ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,
                subscription=excluded.subscription,
                event_cursor=CASE WHEN web_push.user_id=excluded.user_id THEN web_push.event_cursor ELSE excluded.event_cursor END
        """, (subscription["endpoint"], user_id, json.dumps(subscription)))


def remove_subscription(conn, user_id, endpoint):
    if isinstance(endpoint, str):
        with conn:
            conn.execute("DELETE FROM web_push WHERE endpoint=? AND user_id=?", (endpoint, user_id))

def is_admin(conn, user_id):
    return conn.execute("SELECT 1 FROM web_admins WHERE user_id=?", (user_id,)).fetchone() is not None


def grant_admin(conn, username):
    user = conn.execute("SELECT id FROM web_users WHERE username=?", (username.strip().lower(),)).fetchone()
    if not user:
        raise ValueError("이미 가입한 계정의 아이디를 입력해 주세요.")
    with conn:
        conn.execute("INSERT OR IGNORE INTO web_admins(user_id) VALUES (?)", (user[0],))
