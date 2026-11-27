"""
상수도 관망 압력 관제 화면 (Streamlit)
=====================================
실행:  streamlit run app.py
먼저 다른 창에서 simulator.py 를 켜 두어야 데이터가 들어옵니다.
"""
import os
import threading
import traceback
from html import escape
from inspect import signature
from datetime import datetime, timedelta

import pandas as pd
import plotly.graph_objects as go
import streamlit as st

import config
import db
import rules
import simulator
from surge_demo import PIPE_LENGTH_M, SAMPLE_RATE_HZ, WAVE_SPEED_MPS, locate_surge

# 상태별 색깔 (정상 초록, 경고 빨강, 통신 두절 회색)
STATUS_COLOR = {
    rules.ST_NORMAL: "#147965",
    rules.ST_WARNING: "#BB3947",
    rules.ST_OFFLINE: "#667587",
}

st.set_page_config(page_title="상수도 관망 압력 관제 데모", layout="wide", initial_sidebar_state="collapsed")



# ═══════════════ 시뮬레이터 함께 돌리기 (인터넷 배포용) ═══════════════
# Streamlit Cloud 같은 인터넷 서버에서는 이 화면(app.py)만 실행되므로,
# 따로 켜진 시뮬레이터가 없으면 화면 안에서 시뮬레이터를 백그라운드로 돌립니다.
# run.bat 으로 켤 때는 시뮬레이터가 별도 창에서 돌기 때문에 이 기능을 끕니다.
@st.cache_resource  # 서버 전체에서 딱 한 번만 실행 (접속자가 여러 명이어도 시뮬레이터는 1개)
def start_embedded_simulator():
    backfill = 0 if simulator.has_any_data() else 30  # 처음이면 지난 30분 데이터를 채워 둠

    def worker():
        try:
            simulator.run(backfill_min=backfill)
        except Exception:
            traceback.print_exc()

    thread = threading.Thread(target=worker, daemon=True, name="embedded-simulator")
    thread.start()
    return thread


if os.environ.get("WATER_DEMO_EXTERNAL_SIM") != "1" and not simulator.is_already_running():
    start_embedded_simulator()

# 지도 중심은 고정값 (매번 계산하면 미세하게 달라져 지도가 다시 그려질 수 있음)
MAP_CENTER = dict(
    lat=round(sum(s["lat"] for s in config.SENSORS) / len(config.SENSORS), 4),
    lon=round(sum(s["lon"] for s in config.SENSORS) / len(config.SENSORS), 4),
)

st.markdown(
    """
    <style>
    .stale-element, [data-stale="true"] { opacity: 1 !important; transition: none !important; }
    .block-container { max-width: 1280px; padding-top: 2.35rem; }
    .block-container h1 {
        font-size: clamp(1.6rem, 3vw, 2.25rem); letter-spacing: -.045em; padding: 0;
    }
    .block-container h3 { font-size: 1.1rem; letter-spacing: -.025em; }
    [class*="st-key-panel_"] {
        background: #ffffff;
        border-radius: 12px;
        box-shadow: 0 3px 12px rgba(38, 53, 104, .07);
    }
    [data-testid="stTabs"] [role="tab"] { font-weight: 650; }
    .network-summary {
        display: flex; align-items: center; justify-content: space-between; gap: .7rem 1.4rem;
        flex-wrap: wrap; padding: .15rem 0 .85rem; border-bottom: 1px solid #dce4eb;
    }
    .network-summary h2 {
        display: flex; align-items: center; gap: .5rem; margin: 0; padding: 0;
        font-size: .96rem; font-weight: 700;
    }
    .network-summary h2::before {
        content: ""; width: .52rem; height: .52rem; background: #167462; border-radius: 50%;
    }
    .network-summary h2.attention::before { background: #b33546; }
    .network-summary small { color: #526579; font-size: .76rem; }
    .network-counts { display: flex; flex-wrap: wrap; gap: .35rem 1.1rem; margin: 0; }
    .network-counts div { display: flex; align-items: baseline; gap: .35rem; }
    .network-counts dt { font-size: .78rem; color: #526579; }
    .network-counts dd { margin: 0; font-size: .92rem; font-weight: 700; font-variant-numeric: tabular-nums; }
    .network-counts .warning { color: #b33546; }
    @media (max-width: 700px) {
        .block-container { padding-top: 2rem; }
        .network-summary { gap: .55rem; }
        .network-counts { flex-basis: 100%; }
    }
    .sensor-list { display: grid; margin: 0; padding: 0; list-style: none; }
    .sensor-row {
        display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
        gap: .65rem; padding: .8rem 0; border-bottom: 1px solid #dce5ea;
    }
    .sensor-row:last-child { border-bottom: 0; }
    .sensor-meta { display: block; font-size: .8rem; color: #526579; overflow-wrap: anywhere; }
    .sensor-reading { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    </style>
    """,
    unsafe_allow_html=True,
)


def open_db():
    """화면이 새로고침될 때마다 DB에 새로 연결합니다 (읽기 전용 용도)."""
    conn = db.connect()
    db.init_db(conn)  # 시뮬레이터보다 화면을 먼저 켜도 오류가 나지 않도록 표를 준비
    return conn


def load_current_status(conn, now: datetime):
    """지금 시각 기준 센서별 상태 표"""
    latest = db.read_latest(conn)
    recent = db.read_readings(conn, now - timedelta(seconds=config.WARNING_HOLD_SEC + 2), now)
    return rules.compute_status(latest, recent, now)


# ═══════════════ 2단계: 상태 카드 ═══════════════
def draw_network_summary(status_df, now):
    counts = status_df["status"].value_counts()
    normal = counts.get(rules.ST_NORMAL, 0)
    warning = counts.get(rules.ST_WARNING, 0)
    offline = counts.get(rules.ST_OFFLINE, 0)
    heading = f"{warning + offline}개 센서 확인 필요" if warning or offline else "모든 센서 정상"
    heading_class = ' class="attention"' if warning or offline else ""
    warning_class = ' class="warning"' if warning else ""
    offline_class = ' class="warning"' if offline else ""
    st.markdown(
        f"""
        <section class="network-summary" aria-label="관망 상태 요약">
          <div>
            <h2{heading_class}>{heading}</h2>
            <small>{now:%H:%M:%S} 갱신 · 한국 시각</small>
          </div>
          <dl class="network-counts">
            <div><dt>전체</dt><dd>{len(status_df)}</dd></div>
            <div><dt>정상</dt><dd>{normal}</dd></div>
            <div><dt>경고</dt><dd{warning_class}>{warning}</dd></div>
            <div><dt>통신 두절</dt><dd{offline_class}>{offline}</dd></div>
          </dl>
        </section>
        """,
        unsafe_allow_html=True,
    )


def dashboard_panel(key):
    """이름을 지원하는 Streamlit에서는 패널 전용 스타일을 적용합니다."""
    options = {"key": key} if "key" in signature(st.container).parameters else {}
    return st.container(border=True, **options)


def draw_sensor_distribution(status_df):
    counts = status_df["status"].value_counts()
    statuses = [rules.ST_NORMAL, rules.ST_WARNING, rules.ST_OFFLINE]
    values = [int(counts.get(status, 0)) for status in statuses]
    if not sum(values):
        st.info("표시할 센서가 없습니다.")
        return
    figure = go.Figure(go.Pie(
        labels=statuses, values=values, hole=.72, sort=False, textinfo="none",
        marker=dict(colors=["#2947DD", "#C44456", "#8896B3"], line=dict(color="white", width=2)),
        hovertemplate="%{label} · %{value}개<extra></extra>",
    ))
    figure.add_annotation(
        x=.5, y=.5, xref="paper", yref="paper", showarrow=False,
        text=f"<b>{values[0]}/{sum(values)}</b><br><span style='font-size:12px'>정상</span>",
        font=dict(size=25, color="#192548"),
    )
    figure.update_layout(
        height=304, margin=dict(l=12, r=12, t=8, b=8),
        paper_bgcolor="#ffffff", font=dict(color="#354164"),
        legend=dict(orientation="h", x=.5, xanchor="center", y=-.05, yanchor="top"),
    )
    st.plotly_chart(figure, key="sensor_distribution", config={"displayModeBar": False})


# ═══════════════ 2단계: 센서 위치 지도 ═══════════════
def draw_map(status_df):
    fig = go.Figure()
    # 상태별로 점을 따로 그려야 범례(색깔 설명)가 생깁니다
    # 깜박임 방지: 지도에는 '상태가 바뀔 때만 달라지는 내용'만 넣습니다.
    # (매초 바뀌는 압력 숫자·경과 시간은 옆 표에 표시) → 상태가 그대로면 지도를 다시 그리지 않음
    for status, color in STATUS_COLOR.items():
        part = status_df[status_df["status"] == status]  # 비어 있어도 그려서 범례를 항상 3색으로 유지
        hover = [
            f"<b>{r['name']}</b> ({r['sensor_id']})<br>상태: {r['status']}"
            + (f" - {r['detail']}" if r["status"] == rules.ST_WARNING else "")
            for _, r in part.iterrows()
        ]
        fig.add_trace(go.Scattermap(
            lat=part["lat"].tolist(), lon=part["lon"].tolist(), mode="markers", name=status,
            marker=dict(size=16, color=color, opacity=0.9),
            hovertext=hover, hoverinfo="text",
        ))
    fig.update_layout(
        map=dict(style="carto-positron", zoom=12, center=MAP_CENTER),
        uirevision="sensor_map",  # 새로고침돼도 사용자가 옮긴 지도 위치·확대를 유지
        height=400, margin=dict(l=0, r=0, t=0, b=0),
        legend=dict(orientation="h", yanchor="bottom", y=0.01, xanchor="left", x=0.01,
                    bgcolor="rgba(255,255,255,0.8)"),
    )
    st.plotly_chart(fig, key="sensor_map", config={"displayModeBar": False, "scrollZoom": False})


def draw_sensor_table(status_df):
    """이상이 있는 센서부터 마지막 측정값과 수신 시각을 보여줍니다."""
    order = {rules.ST_OFFLINE: 0, rules.ST_WARNING: 1, rules.ST_NORMAL: 2}
    sensors = status_df.sort_values("status", key=lambda status: status.map(order), kind="stable")
    rows = []
    for sensor in sensors.itertuples(index=False):
        received = f"{sensor.last_received:%H:%M:%S}" if pd.notna(sensor.last_received) else "수신 전"
        pressure = (
            f"{sensor.last_pressure:.2f} {escape(config.PRESSURE_UNIT)}"
            if pd.notna(sensor.last_pressure) else "—"
        )
        detail = f" · {escape(str(sensor.detail))}" if sensor.detail and sensor.status != rules.ST_NORMAL else ""
        rows.append(
            f'<li class="sensor-row"><div><strong>{escape(sensor.name)}</strong>'
            f'<span class="sensor-meta">{escape(sensor.sensor_id)}{detail}</span></div>'
            f'<div class="sensor-reading"><strong>{pressure}</strong>'
            f'<span class="sensor-meta"><b style="color:{STATUS_COLOR[sensor.status]}">'
            f'{escape(sensor.status)}</b> · {received}</span></div></li>'
        )
    st.markdown('<ul class="sensor-list">' + "".join(rows) + '</ul>', unsafe_allow_html=True)


# ═══════════════ 3단계: 압력 그래프 (실시간·기록 조회 공용) ═══════════════
LINE_COLORS = ["#2947DD", "#9D5C18", "#147965", "#7154A4", "#A24770", "#087B97"]


def pressure_figure(raw, sensor_names: dict, x_range, height=380, note=None, bucket_sec=1):
    """
    압력 그래프 1장 만들기
      - 하늘색 영역 = 정상 범위
      - 빨간 점 = 압력 이상 / 수충격 의심 값 (항상 원본 1초 데이터 기준)
      - 데이터가 빠진 구간은 선을 끊어서 빈칸으로 표시
    raw: 측정값 표(여러 센서 가능), x_range: (시작, 끝)
    bucket_sec: 1보다 크면 선을 그 초 단위 평균으로 줄여서 그림 (긴 기간 조회용)
    """
    fig = go.Figure()
    # 정상 범위 배경
    fig.add_hrect(y0=config.NORMAL_MIN, y1=config.NORMAL_MAX, fillcolor="#2FC0DD",
                  opacity=0.12, line_width=0, layer="below")

    marked = rules.mark_anomalies(raw) if not raw.empty else raw
    for i, (sid, part) in enumerate(marked.groupby("sensor_id") if not raw.empty else []):
        if bucket_sec > 1:
            line = rules.downsample(part, bucket_sec)   # 평균으로 줄이기 (빈 칸은 NaN → 선이 끊김)
        else:
            line = rules.insert_gaps(part, config.GAP_SEC)  # 빈 구간에 NaN 넣기 → 선이 끊김
        fig.add_trace(go.Scatter(
            x=line["measured_at"], y=line["pressure"], mode="lines",
            name=sensor_names.get(sid, sid), connectgaps=False,
            line=dict(width=2, color=LINE_COLORS[i % len(LINE_COLORS)]),
            hovertemplate="%{x|%H:%M:%S}<br>%{y:.2f} " + config.PRESSURE_UNIT + "<extra>" + sensor_names.get(sid, sid) + "</extra>",
        ))
        bad = part[part["out_of_range"] | part["hammer"]]
        if not bad.empty:
            kinds = [", ".join(k for k, f in ((rules.EV_PRESSURE, o), (rules.EV_HAMMER, h)) if f)
                     for o, h in zip(bad["out_of_range"], bad["hammer"])]
            fig.add_trace(go.Scatter(
                x=bad["measured_at"], y=bad["pressure"], mode="markers",
                name=f"{sensor_names.get(sid, sid)} 이상", showlegend=False,
                marker=dict(color=STATUS_COLOR[rules.ST_WARNING], size=7, symbol="circle"),
                text=kinds, hovertemplate="%{x|%H:%M:%S}<br>%{y:.2f} " + config.PRESSURE_UNIT + "<br>%{text}<extra></extra>",
            ))

    fig.update_layout(
        height=height, paper_bgcolor="#ffffff", plot_bgcolor="#ffffff",
        font=dict(color="#30465b", family="Malgun Gothic, sans-serif"),
        margin=dict(l=10, r=10, t=30 if note else 10, b=10),
        xaxis_title="측정 시각", yaxis_title=f"압력 ({config.PRESSURE_UNIT})",
        legend=dict(orientation="h", yanchor="bottom", y=1.02, xanchor="right", x=1),
        hovermode="closest", title=dict(text=note, font=dict(size=13)) if note else None,
    )
    fig.update_xaxes(range=list(x_range), showgrid=False, tickformat="%H:%M")
    fig.update_yaxes(range=[0, 8], gridcolor="#e4ebf0", zeroline=False)
    return fig


def draw_live_chart(conn, status_df, now):
    names = dict(zip(status_df["sensor_id"], status_df["name"]))
    # 센서 선택 (새로고침되어도 선택이 유지되도록 key 지정)
    sid = st.selectbox("센서 선택", list(names), format_func=lambda s: f"{s} · {names[s]}", key="live_sensor")
    start = now - timedelta(minutes=config.LIVE_WINDOW_MIN)
    raw = db.read_readings(conn, start, now, [sid])
    fig = pressure_figure(raw, names, (start, now), height=310)

    # 통신 두절 중이면 마지막 데이터 이후 구간을 회색으로 칠해 표시
    row = status_df.set_index("sensor_id").loc[sid]
    if row["status"] == rules.ST_OFFLINE:
        last = row["last_measured"] if pd.notna(row["last_measured"]) else start
        x0 = max(pd.Timestamp(last), pd.Timestamp(start))
        fig.add_vrect(x0=x0, x1=now, fillcolor=STATUS_COLOR[rules.ST_OFFLINE], opacity=0.25,
                      line_width=0, layer="below")
        fig.add_annotation(x=x0, y=7.6, text="통신 두절 중", showarrow=False, xanchor="left",
                           font=dict(color="#555"))
    st.plotly_chart(fig, key="live_chart")
    st.caption(f"최근 {config.LIVE_WINDOW_MIN}분 · 하늘색 영역 = 정상 범위({config.NORMAL_MIN}~{config.NORMAL_MAX}) · "
               f"빨간 점 = 이상 값 · 선이 끊긴 곳 = 데이터 없음")


# ═══════════════ 3단계: 알림 목록 ═══════════════
EVENT_ICON = {rules.EV_PRESSURE: "🔴", rules.EV_HAMMER: "🟠", rules.EV_COMM_LOST: "⚪", rules.EV_COMM_BACK: "🔵"}


def event_table(ev):
    """알림 표를 화면용 한국어 열 이름으로 바꿉니다."""
    out = ev.assign(
        구분=ev["event_type"].map(lambda t: f"{EVENT_ICON.get(t, '')} {t}"),
        발생시각=ev["event_time"].dt.strftime("%m-%d %H:%M:%S"),
        수신시각=ev["detected_at"].dt.strftime("%H:%M:%S"),
    )[["발생시각", "구분", "name", "message", "수신시각"]]
    out.columns = ["발생 시각", "구분", "센서", "내용", "서버 수신"]
    return out


def draw_alerts(conn):
    ev = db.read_events(conn, limit=config.ALERT_LIST_SIZE)
    if ev.empty:
        st.info("아직 알림이 없습니다.")
        return
    st.dataframe(event_table(ev), hide_index=True, height=380)
    st.caption("최신순 · '서버 수신'이 '발생 시각'보다 늦으면 통신 복구 후 한꺼번에 받은 데이터에서 찾은 이상입니다.")


# ═══════════════ 실시간 영역 (몇 초마다 자동 새로고침) ═══════════════
@st.fragment(run_every=config.REFRESH_SEC)
def live_section():
    now = config.now()
    conn = open_db()
    try:
        status_df = load_current_status(conn, now)
        if status_df["last_received"].isna().all() or rules.is_offline(status_df["last_received"].max(), now):
            st.warning("최근 데이터가 없습니다. 시뮬레이터(simulator.py)가 켜져 있는지 확인해 주세요.")

        draw_network_summary(status_df, now)

        left, right = st.columns([2, 1], gap="medium")
        with left, dashboard_panel("panel_pressure"):
            st.subheader("압력 추이")
            draw_live_chart(conn, status_df, now)
        with right, dashboard_panel("panel_distribution"):
            st.subheader("센서 상태 분포")
            draw_sensor_distribution(status_df)

        left, right = st.columns([2, 1], gap="medium")
        with left, dashboard_panel("panel_map"):
            st.subheader("센서 지도")
            draw_map(status_df)
        with right, dashboard_panel("panel_sensors"):
            st.subheader("센서별 상태")
            st.caption("마지막 측정 압력과 수신 시각")
            draw_sensor_table(status_df)

        with dashboard_panel("panel_events"):
            st.subheader("최근 알림")
            draw_alerts(conn)
    finally:
        conn.close()


# ═══════════════ 4단계: 기록 조회 ═══════════════
def history_section():
    st.caption("기간과 센서를 선택해 측정값과 알림을 조회합니다.")
    conn = open_db()
    try:
        sensors = db.read_sensors(conn)
        names = dict(zip(sensors["sensor_id"], sensors["name"]))

        # 입력 칸의 처음 값은 한 번만 정해 둡니다 (화면이 다시 그려져도 입력한 값이 유지되도록)
        if "h_start_date" not in st.session_state:
            now = config.now().replace(second=0)
            st.session_state.h_start_date = (now - timedelta(minutes=30)).date()
            st.session_state.h_start_time = (now - timedelta(minutes=30)).time()
            st.session_state.h_end_date = (now + timedelta(minutes=1)).date()
            st.session_state.h_end_time = (now + timedelta(minutes=1)).time()
            st.session_state.h_sensors = list(names)

        with st.form("history_form"):
            c1, c2, c3, c4 = st.columns(4)
            c1.date_input("시작 날짜", key="h_start_date")
            c2.time_input("시작 시각", key="h_start_time", step=60)
            c3.date_input("끝 날짜", key="h_end_date")
            c4.time_input("끝 시각", key="h_end_time", step=60)
            st.multiselect("센서", list(names), key="h_sensors", format_func=lambda s: f"{s} · {names[s]}")
            submitted = st.form_submit_button("조회", type="primary")

        if submitted:
            st.session_state.h_query = (
                datetime.combine(st.session_state.h_start_date, st.session_state.h_start_time),
                datetime.combine(st.session_state.h_end_date, st.session_state.h_end_time),
                list(st.session_state.h_sensors),
            )
        if "h_query" not in st.session_state:
            st.info("기간과 센서를 고른 뒤 [조회]를 눌러 주세요.")
            return

        start, end, sids = st.session_state.h_query
        if end <= start:
            st.error("끝 시각이 시작 시각보다 뒤여야 합니다.")
            return
        if end - start > timedelta(hours=config.HISTORY_MAX_HOURS):
            st.error(f"한 번에 최대 {config.HISTORY_MAX_HOURS}시간까지 조회할 수 있습니다.")
            return
        if not sids:
            st.error("센서를 1개 이상 골라 주세요.")
            return

        raw = db.read_readings(conn, start, end, sids)
        if raw.empty:
            st.info("이 기간에는 저장된 데이터가 없습니다.")
            return

        # 기간이 길면 점 개수를 약 1,500개로 줄여서 그림 (이상 값 빨간 점은 원본 기준 그대로)
        span = (end - start).total_seconds()
        bucket = max(1, int(span // 1500))
        note = f"{start:%m-%d %H:%M} ~ {end:%m-%d %H:%M}" + (f" · 선은 {bucket}초 평균" if bucket > 1 else "")
        st.plotly_chart(pressure_figure(raw, names, (start, end), height=420, note=note, bucket_sec=bucket),
                        key="history_chart")

        # 센서별 요약: 평균·최소·최대, 수신율(빠진 데이터가 얼마나 되는지)
        expected = int(span) + 1
        marked = rules.mark_anomalies(raw)
        summary = marked.groupby("sensor_id").agg(
            평균=("pressure", "mean"), 최소=("pressure", "min"), 최대=("pressure", "max"),
            건수=("pressure", "size"), 압력이상=("out_of_range", "sum"), 수충격의심=("hammer", "sum"),
        ).round(2).reset_index()
        summary["수신율(%)"] = (summary["건수"] / expected * 100).clip(upper=100).round(1)
        summary.insert(1, "센서", summary["sensor_id"].map(names))
        summary = summary.drop(columns="sensor_id")

        left, right = st.columns([3, 2])
        with left:
            st.markdown("**센서별 요약**")
            st.dataframe(summary, hide_index=True)
            st.download_button("이 기간 데이터 CSV 내려받기",
                               raw.to_csv(index=False).encode("utf-8-sig"),  # 엑셀에서 한글이 깨지지 않도록
                               file_name=f"pressure_{start:%Y%m%d_%H%M}_{end:%H%M}.csv", mime="text/csv")
        with right:
            st.markdown("**이 기간의 알림**")
            ev = db.read_events(conn, limit=500, start=start, end=end)
            ev = ev[ev["sensor_id"].isin(sids)]
            if ev.empty:
                st.caption("알림이 없습니다.")
            else:
                st.dataframe(event_table(ev), hide_index=True, height=260)
    finally:
        conn.close()


# ═══════════════ 왼쪽 메뉴: 시연 도구와 판단 기준 ═══════════════
def sidebar():
    with st.sidebar:
        st.header("시연 도구")
        st.caption("선택한 가상 센서에서 이상 상황을 재현합니다.")
        conn = open_db()
        try:
            sensors = db.read_sensors(conn)
            names = dict(zip(sensors["sensor_id"], sensors["name"]))
            sid = st.selectbox("대상 센서", list(names), format_func=lambda s: f"{s} · {names[s]}", key="demo_sensor")
            if st.button("수충격 시연"):
                db.add_command(conn, sid, "hammer")
                st.success(f"{names[sid]}에 수충격 명령을 보냈습니다.")
            if st.button("통신 두절 시연"):
                db.add_command(conn, sid, "outage")
                st.success(f"{names[sid]}에 통신 두절 명령을 보냈습니다. {config.COMM_TIMEOUT_SEC}초 뒤 '통신 두절'로 바뀝니다.")
        finally:
            conn.close()

        st.divider()
        st.header("판단 기준")
        st.markdown(
            f"- **압력 이상**: {config.NORMAL_MIN} ~ {config.NORMAL_MAX} {config.PRESSURE_UNIT} 벗어남\n"
            f"- **수충격 의심**: 1초 사이 {config.HAMMER_DELTA} 이상 변화\n"
            f"- **통신 두절**: {config.COMM_TIMEOUT_SEC}초 넘게 수신 없음\n"
            f"- 경고 표시 유지: {config.WARNING_HOLD_SEC}초\n\n"
            "기준값은 `config.py`에서 바꿀 수 있습니다."
        )


def surge_section():
    st.subheader("수충격 발생 위치 추정")
    st.caption(
        f"가상 직선 관로 {PIPE_LENGTH_M:,}m · 초당 {SAMPLE_RATE_HZ:,}회 모의 측정 "
        f"· 가정한 압력파 속도 {WAVE_SPEED_MPS:,}m/s"
    )
    source = st.slider("시나리오 발생 위치 (센서 A에서 거리, m)", 0, PIPE_LENGTH_M, 350)
    result = locate_surge(source)
    delta = result.arrival_a_ms - result.arrival_b_ms
    first = "센서 A 먼저" if delta < 0 else "센서 B 먼저" if delta > 0 else "동시 감지"
    left, middle, right = st.columns(3)
    left.metric("추정 위치 · 센서 A 기준", f"{result.estimated_m:,.1f} m")
    middle.metric("감지 시간차", f"{abs(delta)} ms", help=first)
    right.metric("시나리오 위치와의 차이", f"{abs(source - result.estimated_m):.1f} m")
    st.caption(f"{first} · A {result.arrival_a_ms} ms · B {result.arrival_b_ms} ms")

    pipe = go.Figure()
    pipe.add_scatter(x=[0, PIPE_LENGTH_M], y=[0, 0], mode="lines+markers+text",
                     text=["센서 A", "센서 B"], textposition="top center",
                     line=dict(color="#526579", width=4), name="가상 관로", showlegend=False)
    pipe.add_scatter(x=[result.estimated_m], y=[0], mode="markers", name="추정 위치",
                     marker=dict(color="#BB3947", size=14))
    pipe.add_scatter(x=[source], y=[0], mode="markers", name="시나리오 발생 위치",
                     marker=dict(color="#102a39", size=21, symbol="circle-open"))
    pipe.update_layout(height=175, margin=dict(l=25, r=25, t=30, b=20),
                       legend=dict(orientation="h"), yaxis=dict(visible=False, range=[-1, 1]),
                       xaxis=dict(title="센서 A에서 거리 (m)", range=[-85, PIPE_LENGTH_M + 85]))
    st.plotly_chart(pipe, config={"displayModeBar": False})

    st.subheader("센서별 압력파")
    wave = go.Figure()
    for name, pressure, arrival, color in (
        ("센서 A", result.pressure_a, result.arrival_a_ms, "#2947DD"),
        ("센서 B", result.pressure_b, result.arrival_b_ms, "#9D5C18"),
    ):
        wave.add_scatter(x=result.time_ms, y=pressure, mode="lines", name=name, line=dict(color=color))
        wave.add_scatter(x=[arrival], y=[pressure[arrival]], mode="markers", name=f"{name} 감지",
                         marker=dict(color=color, size=9), showlegend=False)
    wave.update_layout(height=340, xaxis_title="시나리오 시작 후 경과 시간 (ms)",
                       yaxis_title=f"압력 ({config.PRESSURE_UNIT})", legend=dict(orientation="h"))
    st.plotly_chart(wave)
    st.caption(
        "두 센서에서 기준값을 처음 넘은 시각을 비교합니다. 단일 관로와 일정한 전파 속도를 "
        "가정한 모의 결과이며, 현장의 반사·분기·계측 오차는 반영하지 않습니다."
    )


# ═══════════════ 화면 구성 ═══════════════
st.title("상수도 압력 관제")
st.caption("부천시 가상 관망 시연")
sidebar()

live_tab, surge_tab, history_tab = st.tabs(["실시간 관제", "수충격 위치 추정", "기록 조회"])
with live_tab:
    live_section()
with surge_tab:
    surge_section()
with history_tab:
    history_section()
