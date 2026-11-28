"""수압데모 웹 서버. 실행: python web_server.py"""
import argparse
from contextlib import closing
from dataclasses import asdict
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Lock, Thread
from time import monotonic
from urllib.parse import parse_qs, urlsplit

import config
import db
import rules
import simulator
import web_accounts as accounts
from web_voice_admin import get_voice_job, start_voice_job
from surge_demo import PIPE_LENGTH_M, SAMPLE_RATE_HZ, WAVE_SPEED_MPS, locate_surge

WEB = Path(__file__).with_name("web")
FILES = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
         "/style.css": ("style.css", "text/css"),
         "/guide-mascot.webp": ("guide-mascot.webp", "image/webp"),
         "/account.js": ("account.js", "text/javascript"), "/cloud-account-config.js": ("cloud-account-config.js", "text/javascript"), "/alert_audio.js": ("alert_audio.js", "text/javascript"),
         "/sw.js": ("sw.js", "text/javascript"), "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
         "/icon-192.png": ("icon-192.png", "image/png"), "/icon-512.png": ("icon-512.png", "image/png")}
SENSOR_IDS = {sensor["sensor_id"] for sensor in config.SENSORS}
AUDIO_FILES = {f"/audio/{sensor}-{kind}.mp3" for sensor in SENSOR_IDS for kind in ("hammer", "outage", "pressure")}
AUDIO_FILES.add("/audio/preview.mp3")
_action_limits = {}
_action_lock = Lock()


def limited_action(group, peer):
    now = monotonic()
    with _action_lock:
        if len(_action_limits) >= 1024:
            expired = [key for key, (until, _) in _action_limits.items() if until <= now]
            for key in expired:
                del _action_limits[key]
            if len(_action_limits) >= 1024 and (group, peer) not in _action_limits:
                return True
        until, count = _action_limits.get((group, peer), (0, 0))
        if until <= now:
            until, count = now + 60, 0
        if count >= 12:
            return True
        _action_limits[group, peer] = (until, count + 1)
        return False


def records(frame):
    return json.loads(frame.to_json(orient="records", date_format="iso"))


def dashboard(conn):
    now = config.now()
    start = now - timedelta(minutes=config.LIVE_WINDOW_MIN)
    raw = db.read_readings(conn, start, now)
    recent = raw[raw.measured_at >= now - timedelta(seconds=config.WARNING_HOLD_SEC + 2)]
    status = rules.compute_status(db.read_latest(conn), recent, now)
    marked = rules.mark_anomalies(raw)
    changes = marked.groupby("sensor_id")["pressure"].diff().abs()
    active = marked["hammer"] & (marked["measured_at"] >= now - timedelta(seconds=config.WARNING_HOLD_SEC))
    peaks = changes[active].groupby(marked.loc[active, "sensor_id"]).max()
    status["hammer_delta"] = status["sensor_id"].map(peaks).where(status["status"] == rules.ST_WARNING)
    return {
        "now": now.isoformat(), "start": start.isoformat(), "sensors": records(status),
        "readings": records(marked),
        "events": records(db.read_events(conn, limit=config.ALERT_LIST_SIZE)),
        "refresh": config.REFRESH_SEC, "gap": config.GAP_SEC,
        "normal": [config.NORMAL_MIN, config.NORMAL_MAX], "unit": config.PRESSURE_UNIT,
        "hammerThreshold": config.HAMMER_DELTA,
    }


def request_data(path, body=None):
    if not isinstance(path, str) or len(path) > 1024:
        raise ValueError("요청 주소를 확인해 주세요.")
    url = urlsplit(path)
    query = parse_qs(url.query)
    if url.path == "/api/dashboard":
        with closing(db.connect()) as conn:
            return dashboard(conn)
    if url.path == "/api/surge":
        source = int(query.get("source", ["350"])[0])
        return {**asdict(locate_surge(source)), "source": source,
                "length": PIPE_LENGTH_M, "speed": WAVE_SPEED_MPS, "rate": SAMPLE_RATE_HZ}
    if url.path == "/api/history":
        return history(query)
    if url.path == "/api/command":
        if not isinstance(body, dict):
            raise ValueError("센서와 시연 종류를 확인해 주세요.")
        sensor, command = body.get("sensor"), body.get("command")
        if not isinstance(sensor, str) or sensor not in SENSOR_IDS or command not in ("hammer", "outage"):
            raise ValueError("센서와 시연 종류를 확인해 주세요.")
        with closing(db.connect()) as conn:
            db.add_command(conn, sensor, command)
        return {"queued": True}
    raise LookupError("페이지를 찾을 수 없습니다.")


def history(query):
    start = datetime.fromisoformat(query.get("start", [""])[0])
    end = datetime.fromisoformat(query.get("end", [""])[0])
    ids = query.get("sensor", [])
    if start.tzinfo or end.tzinfo or not timedelta() < end - start <= timedelta(hours=config.HISTORY_MAX_HOURS):
        raise ValueError(f"한국 시각으로 최대 {config.HISTORY_MAX_HOURS}시간까지 조회할 수 있습니다.")
    if not ids or not set(ids) <= SENSOR_IDS:
        raise ValueError("센서를 선택해 주세요.")
    with closing(db.connect()) as conn:
        raw = db.read_readings(conn, start, end, ids)
        if query.get("format") == ["csv"]:
            return raw.to_csv(index=False)
        bucket = max(1, int((end - start).total_seconds() // 1500))
        series = [
            {"id": sid, "data": records(rules.downsample(part, bucket) if bucket > 1 else part)}
            for sid, part in raw.groupby("sensor_id")
        ]
        events = db.read_events(conn, 500, start, end)
        return {"series": series, "bucket": bucket, "events": records(events[events.sensor_id.isin(ids)])}


class Handler(BaseHTTPRequestHandler):
    def send_data(self, body, content_type, status=200, cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type if content_type.startswith(("image/", "audio/")) else f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, value, status=200, cookie=None):
        self.send_data(json.dumps(value, ensure_ascii=False).encode(), "application/json", status, cookie)

    def serve_api(self, path, body=None):
        try:
            result = request_data(path, body)
        except LookupError as error:
            self.send_json({"error": str(error)}, 404)
        except (ValueError, OverflowError):
            self.send_json({"error": "입력값을 확인해 주세요."}, 400)
        else:
            if isinstance(result, str):
                self.send_data(result.encode("utf-8-sig"), "text/csv")
            else:
                self.send_json(result, 202 if body is not None else 200)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in FILES:
            file, content_type = FILES[path]
            self.send_data((WEB / file).read_bytes(), content_type)
        elif path == "/audio/voices.json" or path in AUDIO_FILES:
            file = config.AUDIO_DIR / path.rsplit("/", 1)[-1]
            if not file.is_file():
                self.send_json({"error": "아직 안내 음성이 없습니다."}, 404)
                return
            content_type = "audio/mpeg" if path in AUDIO_FILES else "application/json"
            self.send_data(file.read_bytes(), content_type)
        elif path == "/api/account":
            with closing(db.connect()) as conn:
                user = accounts.current_user(conn, self.session_token())
                admin = bool(user and accounts.is_admin(conn, user[0]))
            self.send_json({"username": user[1] if user else None, "admin": admin,
                            "applicationServerKey": accounts.push_public_key()})
        elif path == "/api/account/admin/voice":
            with closing(db.connect()) as conn:
                user = accounts.current_user(conn, self.session_token())
                admin = bool(user and accounts.is_admin(conn, user[0]))
            if admin:
                self.send_json(get_voice_job())
            else:
                self.send_json({"error": "관리자 계정만 사용할 수 있습니다."}, 403)
        else:
            self.serve_api(self.path)

    def session_token(self):
        return accounts.cookie_token(self.headers.get("Cookie"))

    def origin(self):
        return os.getenv("WATER_PUBLIC_ORIGIN") or f"http://127.0.0.1:{self.server.server_port}"

    def session_cookie(self, token, max_age):
        secure = "; Secure" if self.origin().startswith("https://") else ""
        return f"{accounts.COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}"

    def account_action(self, path, data):
        token = self.session_token()
        try:
            with closing(db.connect()) as conn:
                if path in ("/api/account/register", "/api/account/login"):
                    action = accounts.register if path.endswith("/register") else accounts.login
                    user_id = action(conn, data)
                    new_token = accounts.start_session(conn, user_id, token)
                    self.send_json({"ok": True}, cookie=self.session_cookie(new_token, accounts.SESSION_AGE))
                    return
                user = accounts.current_user(conn, token)
                if user is None:
                    raise PermissionError("먼저 로그인해 주세요.")
                if path == "/api/account/admin/voice":
                    if not accounts.is_admin(conn, user[0]):
                        self.send_json({"error": "관리자 계정만 사용할 수 있습니다."}, 403)
                        return
                    self.send_json(start_voice_job(data), 202)
                elif path == "/api/account/logout":
                    accounts.remove_subscription(conn, user[0], data.get("endpoint"))
                    accounts.end_session(conn, token)
                    self.send_json({"ok": True}, cookie=self.session_cookie("", 0))
                elif path == "/api/account/push/enable":
                    if not accounts.push_public_key():
                        raise ValueError("서버의 알림 발송 설정이 아직 준비되지 않았어요.")
                    accounts.save_subscription(conn, user[0], data)
                    self.send_json({"ok": True})
                elif path == "/api/account/push/disable":
                    accounts.remove_subscription(conn, user[0], data.get("endpoint"))
                    self.send_json({"ok": True})
                else:
                    self.send_json({"error": "페이지를 찾을 수 없습니다."}, 404)
        except PermissionError as error:
            self.send_json({"error": str(error)}, 401)
        except ValueError as error:
            self.send_json({"error": str(error)}, 400)

    def do_POST(self):
        path = urlsplit(self.path).path
        account_request = path.startswith("/api/account/")
        if path != "/api/command" and not account_request:
            self.send_json({"error": "페이지를 찾을 수 없습니다."}, 404)
            return
        origin = self.headers.get("Origin")
        if origin != self.origin():
            self.send_json({"error": "같은 사이트에서 다시 시도해 주세요."}, 403)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= (4096 if account_request else 512) or self.headers.get_content_type() != "application/json":
                raise ValueError
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, UnicodeError):
            self.send_json({"error": "요청 내용을 확인해 주세요."}, 400)
            return
        public = self.origin().startswith("https://")
        if public:
            if path == "/api/command":
                with closing(db.connect()) as conn:
                    if not accounts.current_user(conn, self.session_token()):
                        self.send_json({"error": "시연 명령을 실행하려면 로그인해 주세요."}, 401)
                        return
            if path in ("/api/command", "/api/account/login", "/api/account/register"):
                peer = self.client_address[0]
                if peer == "127.0.0.1":
                    peer = self.headers.get("CF-Connecting-IP", peer)[:64]
                if limited_action("demo" if path == "/api/command" else "account", peer):
                    self.send_json({"error": "요청이 많습니다. 잠시 뒤 다시 시도해 주세요."}, 429)
                    return
        if account_request:
            self.account_action(path, data)
        else:
            self.serve_api(path, data)



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=os.getenv("PORT", "8502"))
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--grant-admin", metavar="USERNAME", help="가입한 계정에 관리자 권한을 부여합니다.")
    args = parser.parse_args()
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    if args.grant_admin:
        with closing(db.connect()) as conn:
            accounts.init_accounts(conn)
            try:
                accounts.grant_admin(conn, args.grant_admin)
            except ValueError as error:
                parser.error(str(error))
        print("관리자 권한을 부여했습니다.")
        return
    if args.host != "127.0.0.1" and not os.getenv("WATER_PUBLIC_ORIGIN", "").startswith("https://"):
        parser.error("외부에서 접근할 때 WATER_PUBLIC_ORIGIN에 HTTPS 주소를 지정해 주세요.")
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        with closing(db.connect()) as conn:
            db.init_db(conn)
            accounts.init_accounts(conn)
        if accounts.push_public_key():
            from web_push import run
            Thread(target=run, daemon=True).start()
        if not simulator.is_already_running():
            backfill = 0 if simulator.has_any_data() else 30
            Thread(target=simulator.run, kwargs={"backfill_min": backfill}, daemon=True).start()
        origin = os.getenv("WATER_PUBLIC_ORIGIN") or f"http://127.0.0.1:{args.port}"
        print(f"수압데모 웹: {origin}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
