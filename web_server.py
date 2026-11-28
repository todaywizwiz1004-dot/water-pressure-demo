"""수압데모 웹 서버. 실행: python web_server.py"""
import argparse
from contextlib import closing
from dataclasses import asdict
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import config
import db
import rules
import simulator
from surge_demo import PIPE_LENGTH_M, SAMPLE_RATE_HZ, WAVE_SPEED_MPS, locate_surge

WEB = Path(__file__).with_name("web")
FILES = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
         "/style.css": ("style.css", "text/css"),
         "/guide-mascot.webp": ("guide-mascot.webp", "image/webp")}
SENSOR_IDS = {sensor["sensor_id"] for sensor in config.SENSORS}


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
    def send_data(self, body, content_type, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type if content_type.startswith("image/") else f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, value, status=200):
        self.send_data(json.dumps(value, ensure_ascii=False).encode(), "application/json", status)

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
        else:
            self.serve_api(self.path)

    def do_POST(self):
        if self.path != "/api/command":
            self.send_json({"error": "페이지를 찾을 수 없습니다."}, 404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 512 or self.headers.get_content_type() != "application/json":
                raise ValueError
            data = json.loads(self.rfile.read(size))
        except (ValueError, UnicodeError):
            self.send_json({"error": "센서와 시연 종류를 확인해 주세요."}, 400)
            return
        self.serve_api(self.path, data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8502)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        with closing(db.connect()) as conn:
            db.init_db(conn)
        if not simulator.is_already_running():
            backfill = 0 if simulator.has_any_data() else 30
            Thread(target=simulator.run, kwargs={"backfill_min": backfill}, daemon=True).start()
        print(f"수압데모 웹: http://127.0.0.1:{args.port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
