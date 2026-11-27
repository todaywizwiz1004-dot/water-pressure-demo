"""공개 Streamlit 주소와 사용자 정의 웹 화면을 연결합니다."""
from contextlib import closing
import logging
import os
from threading import Thread

import streamlit as st
from streamlit.components.v1 import declare_component

import db
import simulator
from web_server import WEB, request_data

st.set_page_config(page_title="상수도 압력 관제", layout="wide")
st.markdown(
    """<style>
    .block-container { max-width: none; padding: 2.2rem 0 0; }
    iframe[title$=".water_dashboard"] {
        display: block; width: 100%; height: calc(100dvh - 2.2rem) !important; border: 0;
    }
    </style>""",
    unsafe_allow_html=True,
)


@st.cache_resource
def prepare_data():
    with closing(db.connect()) as conn:
        db.init_db(conn)
    if os.environ.get("WATER_DEMO_EXTERNAL_SIM") != "1" and not simulator.is_already_running():
        backfill = 0 if simulator.has_any_data() else 30
        Thread(target=simulator.run, kwargs={"backfill_min": backfill}, daemon=True).start()
    return True


prepare_data()
dashboard = declare_component("water_dashboard", path=str(WEB))
request = dashboard(key="water_dashboard", reply=st.session_state.get("web_reply"))
if isinstance(request, dict) and isinstance(request.get("id"), str):
    request_id = request["id"]
    previous = st.session_state.get("web_reply")
    if previous is None or previous["id"] != request_id:
        try:
            reply = {"id": request_id, "body": request_data(request.get("path"), request.get("body"))}
        except (ValueError, LookupError, OverflowError):
            reply = {"id": request_id, "error": "요청을 처리할 수 없습니다. 입력값을 확인해 주세요."}
        except Exception:
            logging.exception("웹 화면 요청 처리 실패")
            reply = {"id": request_id, "error": "서버에서 요청을 처리하지 못했습니다."}
        st.session_state.web_reply = reply
        st.rerun()
