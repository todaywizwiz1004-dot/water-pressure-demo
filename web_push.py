"""저장된 센서 사건을 구독 기기에 발송하는 서버 작업."""
from contextlib import closing
from datetime import timedelta
import json
import logging
import os
from time import sleep

import config
import db
import rules


def run():
    from pywebpush import WebPushException, webpush

    while True:
        try:
            deliver_pending(webpush, WebPushException)
        except Exception:
            logging.error("푸시 발송 작업에 오류가 발생했습니다.")
        sleep(3)


def deliver_pending(send, push_error):
    cutoff = db.to_text(config.now() - timedelta(minutes=10))
    with closing(db.connect()) as conn:
        subscribers = conn.execute("SELECT endpoint,subscription,event_cursor FROM web_push").fetchall()
        for endpoint, subscription, cursor in subscribers:
            events = conn.execute("""
                SELECT e.id,e.sensor_id,s.name,e.event_type,e.message
                FROM events e JOIN sensors s ON s.sensor_id=e.sensor_id
                WHERE e.id>? AND e.detected_at>=? AND e.event_type IN (?,?)
                ORDER BY e.id LIMIT 10
            """, (cursor, cutoff, rules.EV_HAMMER, rules.EV_COMM_LOST)).fetchall()
            for event_id, sensor, name, kind, message in events:
                try:
                    send(
                        subscription_info=json.loads(subscription),
                        data=json.dumps({"title": f"{name} · {kind}", "body": message,
                                         "sensor": sensor, "tag": f"sensor-{event_id}"}, ensure_ascii=False),
                        vapid_private_key=os.environ["WATER_VAPID_PRIVATE"],
                        vapid_claims={"sub": os.environ["WATER_VAPID_SUBJECT"]},
                        ttl=600, timeout=10,
                    )
                except push_error as error:
                    status = error.response.status_code if error.response is not None else None
                    if status in (404, 410):
                        with conn:
                            conn.execute("DELETE FROM web_push WHERE endpoint=? AND subscription=?", (endpoint, subscription))
                    else:
                        logging.warning("푸시 발송 실패. HTTP 상태 %s", status)
                    break
                with conn:
                    conn.execute("UPDATE web_push SET event_cursor=? WHERE endpoint=? AND subscription=? AND event_cursor<?",
                                 (event_id, endpoint, subscription, event_id))
