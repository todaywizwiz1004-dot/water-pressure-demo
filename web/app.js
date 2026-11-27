const $ = (id) => document.getElementById(id);
const colors = ["#54d9d1", "#ffb56a", "#8494aa"];
const plots = new Map();
const pending = new Map();
const bridge = window.parent !== window;
let nextId = 0;
let onBridgeReady;
const bridgeReady = new Promise((resolve) => { onBridgeReady = resolve; });
let snapshot, surgeRequest;

function send(type, data = {}) {
  window.parent.postMessage({isStreamlitMessage: true, type, ...data}, "*");
}
if (bridge) {
  window.addEventListener("message", ({source, data}) => {
    if (source !== window.parent || data?.type !== "streamlit:render") return;
    onBridgeReady();
    const reply = data.args?.reply;
    const request = pending.get(reply?.id);
    if (request) {
      pending.delete(reply.id);
      clearTimeout(request.timer);
      if (reply.error) request.reject(new Error(reply.error));
      else request.resolve(reply.body);
    }
  });
  send("streamlit:componentReady", {apiVersion: 1});
  const main = document.querySelector("main");
  let frameHeight = 0;
  new ResizeObserver(() => {
    const height = Math.ceil(main.getBoundingClientRect().bottom + window.scrollY);
    if (height === frameHeight) return;
    frameHeight = height;
    send("streamlit:setFrameHeight", {height});
  }).observe(main);
}

let bridgeQueue = bridgeReady;
function api(path, body) {
  if (bridge) {
    const job = bridgeQueue.then(() => new Promise((resolve, reject) => {
      const id = `${Date.now()}-${++nextId}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("서버 응답을 기다리는 중입니다."));
      }, 12000);
      pending.set(id, {resolve, reject, timer});
      send("streamlit:setComponentValue", {value: {id, path, body}, dataType: "json"});
    }));
    bridgeQueue = job.catch(() => {});
    return job;
  }
  return fetch(path, body ? {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
  } : undefined).then(async (response) => {
    const data = await (response.headers.get("Content-Type")?.includes("text/csv") ? response.text() : response.json());
    if (!response.ok) throw new Error(data.error || "요청을 처리하지 못했습니다.");
    return data;
  });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function metrics(id, values) {
  const list = $(id);
  if (!list.children.length) {
    for (const [label, , , guide] of values) {
      const group = element("div");
      group.append(element("dt", label), element("dd"));
      if (guide) { group.dataset.guide = guide; group.tabIndex = 0; }
      list.append(group);
    }
  }
  values.forEach(([, value, alert], index) => {
    const group = list.children[index];
    group.classList.toggle("alert", Boolean(alert));
    group.lastElementChild.textContent = value;
  });
}
const time = (value) => value?.slice(11, 19) || "—";
const seconds = (value) => Date.parse(value + "+09:00") / 1000;
const statusIndex = (status) => ["정상", "경고", "통신 두절"].indexOf(status);
const isLive = () => !$("live").hidden;

function graph(id, series, limits, options = {}) {
  plots.set(id, () => {
    const canvas = $(id);
    if (!canvas.getBoundingClientRect().width) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const density = window.devicePixelRatio || 1;
    canvas.width = width * density;
    canvas.height = height * density;
    const ctx = canvas.getContext("2d");
    ctx.scale(density, density);
    const [t0, t1, low, high] = limits;
    const left = 39, right = width - 12, top = 10, bottom = height - 27;
    const x = (v) => left + (v - t0) / (t1 - t0) * (right - left);
    const y = (v) => bottom - (v - low) / (high - low) * (bottom - top);
    ctx.font = "11px system-ui";
    ctx.fillStyle = "#a4b6c9";
    if (options.band) {
      ctx.fillStyle = "#15353c";
      ctx.fillRect(left, y(options.band[1]), right-left, y(options.band[0])-y(options.band[1]));
    }
    for (let i = 0; i < 5; i++) {
      const v = low + (high - low) * i / 4;
      ctx.strokeStyle = "#26384a";
      ctx.beginPath(); ctx.moveTo(left, y(v)); ctx.lineTo(right, y(v)); ctx.stroke();
      ctx.fillStyle = "#a4b6c9";
      ctx.fillText(Number(v.toFixed(1)), 4, y(v) + 4);
    }
    const divisions = width < 450 ? 3 : 5;
    for (let i = 0; i <= divisions; i++) {
      const t = t0 + (t1 - t0) * i / divisions;
      const label = options.time ? new Date(t * 1000).toLocaleTimeString("ko-KR", {
        timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false
      }) : `${Math.round(t)} ms`;
      ctx.fillText(label, Math.min(x(t), width - ctx.measureText(label).width), height - 6);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(left, top, right-left, bottom-top); ctx.clip();
    for (const {points, color} of series) {
      ctx.strokeStyle = color; ctx.lineWidth = 1.7; ctx.beginPath();
      let previous = null;
      for (const [t, v] of points) {
        if (v == null) { previous = null; continue; }
        if (previous == null || t - previous > (options.gap ?? Infinity)) ctx.moveTo(x(t), y(v));
        else ctx.lineTo(x(t), y(v));
        previous = t;
      }
      ctx.stroke();
      for (const [t, v, flagged] of points) {
        if (!flagged || v == null) continue;
        ctx.fillStyle = "#ff8794"; ctx.beginPath(); ctx.arc(x(t), y(v), 3, 0, 2*Math.PI); ctx.fill();
      }
    }
    ctx.restore();
  });
  plots.get(id)();
}

function liveChart() {
  if (!snapshot) return;
  const selected = $("sensor").value;
  const points = snapshot.readings.filter((r) => r.sensor_id === selected)
    .map((r) => [seconds(r.measured_at), r.pressure, r.out_of_range || r.hammer]);
  $("pressure-caption").textContent = `최근 ${Math.round((seconds(snapshot.now)-seconds(snapshot.start))/60)}분 · ${snapshot.unit}`;
  graph("pressure", [{points, color: colors[0]}], [seconds(snapshot.start), seconds(snapshot.now), 0, 8],
    {band: snapshot.normal, time: true, gap: snapshot.gap});
}

function eventTable(id, events) {
  const target = $(id);
  if (!events.length) { target.replaceChildren(element("p", "표시할 알림이 없습니다.")); return; }
  const table = element("table");
  const head = table.createTHead().insertRow();
  for (const label of ["발생 시각", "구분", "센서", "내용", "수신 시각"]) {
    head.append(element("th", label));
  }
  const body = table.createTBody();
  for (const event of events) {
    const row = body.insertRow();
    for (const value of [time(event.event_time), event.event_type, event.name, event.message, time(event.detected_at)]) {
      row.append(element("td", value));
    }
  }
  const wrapper = element("div", null, "table");
  wrapper.append(table);
  target.replaceChildren(wrapper);
}

function setupSensors(sensors) {
  for (const id of ["sensor", "history-sensor", "demo-sensor"]) {
    if ($(id).options.length) continue;
    if (id === "history-sensor") $(id).add(new Option("전체 센서", ""));
    for (const item of sensors) $(id).add(new Option(`${item.sensor_id} · ${item.name}`, item.sensor_id));
  }
  const form = $("history-form");
  if (!form.elements.end.value) {
    form.elements.start.value = new Date(Date.parse(snapshot.now + "Z") - 1800000).toISOString().slice(0,16);
    form.elements.end.value = snapshot.now.slice(0,16);
  }
}

function renderLive() {
  const {sensors, now, events, unit} = snapshot;
  $("clock").textContent = `${time(now)} 갱신 · 한국 시각`;
  const counts = [0,0,0];
  sensors.forEach((item) => { const i = statusIndex(item.status); if (i >= 0) counts[i]++; });
  const labels = ["정상", "경고", "통신 두절"];
  metrics("metrics", [["전체 센서", sensors.length, false, "total"], ...labels.map((label, i) => [label, counts[i], i > 0 && counts[i], ["normal", "warning", "offline"][i]])]);
  const total = sensors.length || 1;
  const normal = counts[0] / total * 100;
  const warn = normal + counts[1] / total * 100;
  $("donut").style.background = sensors.length ? `conic-gradient(${colors[0]} 0 ${normal}%,${colors[1]} ${normal}% ${warn}%,${colors[2]} ${warn}% 100%)` : "";
  $("ratio").textContent = `${counts[0]}/${sensors.length}`;
  $("legend").replaceChildren(...labels.map((label, i) => {
    const span = element("span"); const dot = element("i"); dot.style.background = colors[i];
    span.append(dot, document.createTextNode(`${label} ${counts[i]}`)); return span;
  }));
  renderSensorRows(sensors, unit);
  if ($("sensor-detail").open) renderSensorDetail();
  renderSensorMap(sensors);
  eventTable("events", events);
  liveChart();
}

const sensorRows = new Map();
let detailSensorId;

function renderSensorRows(sensors, unit) {
  const list = $("sensors");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const ordered = [...sensors].sort((a, b) => statusIndex(b.status) - statusIndex(a.status));
  ordered.forEach((sensor, index) => {
    let row = sensorRows.get(sensor.sensor_id);
    if (!row) {
      row = element("li");
      const button = element("button", null, "sensor-detail-button");
      button.type = "button";
      button.dataset.guide = "sensorDetail";
      button.dataset.sensorId = sensor.sensor_id;
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-label", `${sensor.name} 센서 상세 보기`);
      const name = element("span");
      name.append(element("strong", sensor.name), element("small"));
      const reading = element("span", null, "reading");
      reading.append(element("strong"), element("small"));
      button.append(name, reading, element("span", "›", "sensor-chevron"));
      button.lastElementChild.setAttribute("aria-hidden", "true");
      button.onclick = () => {
        detailSensorId = sensor.sensor_id;
        renderSensorDetail();
        $("sensor-detail").showModal();
      };
      row.append(button);
      sensorRows.set(sensor.sensor_id, row);
    }
    const [name, reading] = row.firstElementChild.children;
    name.lastElementChild.textContent = [sensor.sensor_id, sensor.detail].filter(Boolean).join(" · ");
    reading.firstElementChild.textContent = formatPressure(sensor.last_pressure, unit);
    reading.lastElementChild.textContent = `${sensor.status} · ${time(sensor.last_received)}`;
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
  if (focused && document.activeElement !== focused) focused.focus({preventScroll: true});
}

function formatPressure(value, unit) {
  return value == null ? "—" : `${value.toFixed(2)} ${unit}`;
}

function detailFields(id, values) {
  const list = $(id);
  if (!list.children.length) {
    for (const [label, , guide] of values) {
      const field = element("div");
      field.append(element("dt", label), element("dd"));
      field.dataset.guide = guide;
      field.tabIndex = 0;
      list.append(field);
    }
  }
  values.forEach(([, value], index) => {
    list.children[index].lastElementChild.textContent = value;
  });
}

function renderSensorDetail() {
  const sensor = snapshot.sensors.find((item) => item.sensor_id === detailSensorId);
  if (!sensor) return;
  const unit = snapshot.unit;
  const dateTime = (value) => value ? value.slice(0, 19).replace("T", " ") : "기록 없음";
  const measurements = snapshot.readings.filter((item) => item.sensor_id === sensor.sensor_id);
  const pressures = measurements.map((item) => item.pressure).filter(Number.isFinite);
  const recentMinutes = Math.round((seconds(snapshot.now) - seconds(snapshot.start)) / 60);
  $("detail-title").textContent = sensor.name;
  $("detail-subtitle").textContent = [sensor.sensor_id, sensor.status, sensor.detail].filter(Boolean).join(" · ");
  $("detail-window").textContent = `최근 ${recentMinutes}분 압력`;
  detailFields("detail-readings", [
    ["마지막 압력", formatPressure(sensor.last_pressure, unit), "lastPressure"],
    ["정상 범위", `${snapshot.normal.join(" ~ ")} ${unit}`, "normalRange"],
    ["마지막 측정 (한국 시각)", dateTime(sensor.last_measured), "measured"],
    ["마지막 수신 (한국 시각)", dateTime(sensor.last_received), "received"]
  ]);
  detailFields("detail-summary", [
    ["최저", formatPressure(pressures.length ? Math.min(...pressures) : null, unit), "minimum"],
    ["최고", formatPressure(pressures.length ? Math.max(...pressures) : null, unit), "maximum"],
    ["저장된 측정값", `${pressures.length}건`, "sampleCount"]
  ]);
  eventTable("detail-events", snapshot.events.filter((event) => event.sensor_id === sensor.sensor_id).slice(0, 5));
}

$("detail-chart").onclick = () => {
  $("sensor-detail").close();
  $("sensor").value = detailSensorId;
  liveChart();
  $("pressure").scrollIntoView({block: "center"});
};

let sensorMap;
let alertMapPending = false;
const mapPins = new Map();
function renderSensorMap(sensors) {
  if (!isLive() || !sensors.length) return;
  const leaflet = window.L;
  const message = $("map-status");
  if (!leaflet) {
    message.textContent = "지도를 불러오지 못했습니다. 오른쪽 목록에서 센서 상태를 확인할 수 있습니다.";
    message.hidden = false;
    return;
  }
  if (!sensorMap) {
    sensorMap = leaflet.map("map", {
      scrollWheelZoom: false,
      dragging: !window.matchMedia("(pointer: coarse)").matches,
      touchZoom: false,
      tapHold: false
    });
    const tiles = leaflet.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      referrerPolicy: "strict-origin-when-cross-origin",
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    });
    tiles.on("tileerror", () => {
      message.textContent = "일부 지도 배경을 불러오지 못했습니다. 센서 위치는 지도에 표시됩니다.";
      message.hidden = false;
    });
    tiles.on("loading", () => { message.hidden = true; });
    tiles.addTo(sensorMap);
    fitSensorMap(sensors);
  }
  for (const sensor of sensors) {
    let pin = mapPins.get(sensor.sensor_id);
    if (!pin) {
      const tag = element("span", sensor.sensor_id, "site-pin");
      const label = element("span", sensor.name);
      pin = leaflet.marker([sensor.lat, sensor.lon], {
        icon: leaflet.divIcon({html: tag, className: "sensor-icon", iconSize: [42, 25], iconAnchor: [21, 12]}),
        title: `${sensor.name} 압력 추이 보기`
      }).bindTooltip(label).addTo(sensorMap);
      pin.getElement().dataset.guide = "mapPin";
      pin.getElement().dataset.sensorId = sensor.sensor_id;
      pin.getElement().setAttribute("aria-label", `${sensor.name} 압력 추이 보기`);
      const selectSensor = () => {
        $("sensor").value = sensor.sensor_id;
        liveChart();
        $("pressure").scrollIntoView({block: "nearest"});
      };
      pin.on("click", selectSensor);
      pin.getElement().addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        selectSensor();
      });
      mapPins.set(sensor.sensor_id, pin);
    }
    pin.getElement().style.setProperty("--pin-color", colors[statusIndex(sensor.status)] ?? colors[2]);
  }
}

function fitSensorMap(sensors, {focusAlert = false} = {}) {
  if (!sensorMap || !sensors.length) return;
  const size = sensorMap.getSize();
  const floating = $("live").dataset.layout === "map" && window.matchMedia("(min-width: 1001px)").matches;
  const padding = floating ? {
    paddingTopLeft: [Math.min(200, size.x * .25), 70],
    paddingBottomRight: [Math.min(330, size.x * .34), Math.min(275, size.y * .38)]
  } : {padding: [30, 30]};
  sensorMap.fitBounds(sensors.map((sensor) => [sensor.lat, sensor.lon]), {
    ...padding,
    maxZoom: focusAlert && sensors.length === 1 ? 15 : 14,
    animate: focusAlert && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  });
}

function focusAlertMap() {
  if (!alertMapPending || !isLive() || !sensorMap) return;
  alertMapPending = false;
  const affected = snapshot.sensors.filter((sensor) => ["경고", "통신 두절"].includes(sensor.status));
  fitSensorMap(affected, {focusAlert: true});
}

for (const button of document.querySelectorAll("[data-layout-option]")) {
  button.addEventListener("click", () => {
    const layout = button.dataset.layoutOption;
    if ($("live").dataset.layout === layout) return;
    $("live").dataset.layout = layout;
    for (const option of document.querySelectorAll("[data-layout-option]")) {
      option.setAttribute("aria-pressed", String(option === button));
    }
    requestAnimationFrame(() => {
      sensorMap?.invalidateSize({pan: false});
      if (snapshot) fitSensorMap(snapshot.sensors);
      liveChart();
    });
  });
}

async function refresh() {
  try {
    const previous = snapshot;
    snapshot = await api("/api/dashboard");
    setupSensors(snapshot.sensors);
    if (isLive()) renderLive();
    if (previous) {
      const changed = snapshot.sensors.filter((sensor) => {
        const before = previous.sensors.find((item) => item.sensor_id === sensor.sensor_id);
        return before && before.status !== sensor.status && ["경고", "통신 두절"].includes(sensor.status);
      });
      if (changed.length) {
        alertMapPending = true;
        document.dispatchEvent(new CustomEvent("sensor-alert", {detail: changed}));
      }
    }
    focusAlertMap();
    $("notice").hidden = true;
  } catch (error) {
    $("notice").textContent = error.message;
    $("notice").hidden = false;
  } finally { setTimeout(refresh, (snapshot?.refresh || 3) * 1000); }
}

async function showSurge() {
  const source = Number($("source").value);
  const current = Symbol();
  surgeRequest = current;
  $("source-value").textContent = `${source} m`;
  try {
    const r = await api(`/api/surge?source=${source}`);
    if (surgeRequest !== current) return;
    metrics("surge-metrics", [["추정 위치", `${r.estimated_m.toFixed(1)} m`, false, "estimated"],
      ["감지 시간차", `${Math.abs(r.arrival_a_ms-r.arrival_b_ms)} ms`, false, "delay"],
      ["모의 위치와 차이", `${Math.abs(r.source-r.estimated_m).toFixed(1)} m`, false, "error"]]);
    $("pipe").querySelector("i").style.left = `${r.estimated_m/r.length*100}%`;
    $("pipe").querySelector("b").style.left = `${r.source/r.length*100}%`;
    $("surge-description").textContent = `A ${r.arrival_a_ms} ms · B ${r.arrival_b_ms} ms · ${r.rate} Hz, ${r.speed} m/s 가정. 단일 가상 관로 결과입니다.`;
    graph("waves", [{color:"#54d9d1", points:r.time_ms.map((t,i) => [t,r.pressure_a[i],t === r.arrival_a_ms])},
      {color:"#85b9ff", points:r.time_ms.map((t,i) => [t,r.pressure_b[i],t === r.arrival_b_ms])}],
      [0,r.time_ms.at(-1),2,6]);
  } catch (error) { $("surge-description").textContent = error.message; }
}

function navigate(requested = location.hash.slice(1)) {
  const page = ["live","surge","history"].includes(requested) ? requested : "live";
  for (const node of document.querySelectorAll(".page")) node.hidden = node.id !== page;
  for (const link of document.querySelectorAll(".rail a:not(.brand)")) {
    if (link.hash === `#${page}`) link.setAttribute("aria-current","page");
    else link.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
  if (bridge) {
    // 웹 화면을 감싸는 관제 페이지의 스크롤도 처음으로 돌립니다.
    window.frameElement?.closest('[data-testid="stMain"]')?.scrollTo(0, 0);
  }
  if (page === "surge") showSurge();
  if (page === "live") {
    liveChart();
    sensorMap?.invalidateSize({pan: false});
    if (snapshot) renderSensorMap(snapshot.sensors);
    focusAlertMap();
  }
  if (page === "history") plots.get("history-chart")?.();
}
let timer;
$("source").addEventListener("input", () => {
  $("source-value").textContent = `${$("source").value} m`;
  clearTimeout(timer); timer = setTimeout(showSurge, 120);
});
$("sensor").addEventListener("change", liveChart);
$("demo-open").onclick = () => $("demo").showModal();
for (const button of document.querySelectorAll("[data-command]")) {
  button.onclick = async () => {
    button.disabled = true;
    try {
      await api("/api/command", {sensor:$("demo-sensor").value, command:button.dataset.command});
      $("command-result").textContent = "시연 명령을 보냈습니다.";
    } catch (error) { $("command-result").textContent = error.message; }
    finally { button.disabled = false; }
  };
}

$("history-form").onsubmit = async (event) => {
  event.preventDefault();
  if (!snapshot) return;
  const form = event.currentTarget;
  const query = new URLSearchParams({start:form.elements.start.value, end:form.elements.end.value});
  for (const sensor of (form.elements.sensor.value ? [form.elements.sensor.value] : snapshot.sensors.map((item)=>item.sensor_id))) query.append("sensor",sensor);
  $("csv").hidden = true; $("history-chart").hidden = true;
  $("history-events").replaceChildren();
  $("history-message").textContent = "조회 중입니다.";
  try {
    const result = await api(`/api/history?${query}`);
    $("history-message").textContent = result.series.length ? `압력 단위 ${snapshot.unit}${result.bucket > 1 ? ` · ${result.bucket}초 평균` : ""}` : "선택한 기간에 측정값이 없습니다.";
    eventTable("history-events", result.events);
    $("history-chart").hidden = !result.series.length;
    graph("history-chart", result.series.map((item, i) => ({
      points:item.data.map((r) => [seconds(r.measured_at),r.pressure]),
      color:["#54d9d1","#85b9ff","#ffb56a","#a8e784","#f9a5cf","#bf9aff"][i]
    })), [seconds(query.get("start")),seconds(query.get("end")),0,8],
    {time:true,gap:Math.max(snapshot.gap,result.bucket+1)});
    $("csv").hidden = !result.series.length;
    $("csv").onclick = async () => {
      $("csv").disabled = true;
      try {
        query.set("format","csv");
        const data = await api(`/api/history?${query}`);
        const url = URL.createObjectURL(new Blob([data.startsWith("\ufeff") ? data : "\ufeff"+data],{type:"text/csv;charset=utf-8"}));
        const link = element("a"); link.href=url; link.download="pressure.csv"; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (error) { $("history-message").textContent = error.message; }
      finally { $("csv").disabled = false; }
    };
  } catch (error) { $("history-message").textContent = error.message; }
};
for (const link of document.querySelectorAll(".rail a")) {
  link.addEventListener("click", (event) => {
    if (!bridge) return;
    event.preventDefault();
    navigate(link.hash.slice(1));
  });
}
window.addEventListener("hashchange", () => navigate());
window.addEventListener("resize", () => plots.forEach((draw) => draw()));
navigate();
refresh();

const guideContent = {
  dashboardLayout: ["대시보드형", "압력 그래프, 지도, 센서 상태를 기존 카드 배치로 봐요."],
  mapLayout: ["지도형", "지도를 배경으로 두고 센서 상태와 압력 그래프를 함께 봐요."],
  live: ["실시간 관제", "가상 센서의 현재 압력과 통신 상태를 보는 화면이에요."],
  surge: ["수충격 위치 추정", "두 센서에 압력파가 도착한 시각을 비교해서 충격이 시작된 위치를 추정해요."],
  history: ["기록 조회", "과거 압력 변화와 그때 발생한 알림을 찾아볼 수 있어요."],
  clock: ["화면 갱신 시각", "서버에서 관제 데이터를 읽어 온 한국 시각이에요. 센서가 마지막으로 데이터를 보낸 시각은 센서별 상태에서 확인해 주세요."],
  total: ["전체 센서", "이 화면에서 감시하는 가상 압력 센서의 수예요."],
  normal: ["정상", "최근 데이터가 들어오고, 현재 적용되는 압력 경고가 없는 센서예요."],
  warning: ["경고", "압력이 정상 범위를 벗어났거나, 짧은 시간에 크게 변한 센서예요."],
  offline: ["통신 두절", "정해진 시간 동안 데이터가 들어오지 않은 센서예요. 화면에 남은 압력은 마지막 측정값이에요."],
  pressure: ["압력 추이", "선은 시간에 따른 압력이고, 청록색 영역은 정상 범위예요. 붉은 점은 이상 측정값, 끊어진 구간은 빠진 데이터예요."],
  sensor: ["그래프에서 볼 센서", "측정 지점을 고르면 그 센서의 최근 압력만 그래프에 표시돼요."],
  distribution: ["센서 상태 분포", "원 가운데 숫자는 전체 중 정상인 센서 수예요. 범례에서 경고와 통신 두절 건수를 확인할 수 있어요."],
  map: ["부천시 센서 지도", "부천시 지도에 시연용 센서를 표시했어요. 마커를 선택하면 해당 센서의 압력 그래프로 이동해요."],
  mapPin: ["지도 센서 마커", "색은 현재 상태를 뜻해요. 청록은 정상, 주황은 경고, 회색은 통신 두절이에요. 선택하면 해당 센서의 압력을 볼 수 있어요."],
  sensorDetail: ["센서 상세 보기", "센서를 선택하면 마지막 측정값, 최근 압력 범위와 이 센서의 알림을 볼 수 있어요."],
  sensors: ["센서별 상태", "센서마다 마지막 압력과 수신 시각을 보여줘요. 통신이 끊겼거나 경고가 있는 센서가 위에 나와요."],
  events: ["알림 내역", "발생 시각은 이상이 생긴 때, 수신 시각은 서버가 확인한 때예요. 통신 복구 후 밀린 데이터가 들어오면 두 시각이 다를 수 있어요."],
  source: ["발생 위치", "가상 관로에서 수충격이 시작될 곳을 정해요. 숫자는 센서 A에서부터의 거리예요."],
  estimated: ["추정 위치", "두 센서의 감지 시간차와 가정한 압력파 속도로 계산한 위치예요. 센서 A에서부터 잰 거리예요."],
  delay: ["감지 시간차", "센서 A와 B가 같은 압력파를 감지한 시각의 차이예요. 1,000ms는 1초예요."],
  error: ["모의 위치와 차이", "직접 설정한 발생 위치와 계산한 추정 위치가 몇 미터 차이 나는지 보여줘요."],
  pipe: ["가상 관로", "선 양 끝에 센서 A와 B가 있어요. 채운 점은 추정 위치, 테두리만 있는 원은 직접 설정한 발생 위치예요."],
  waves: ["센서별 모의 압력파", "청록색은 센서 A, 파란색은 센서 B의 파형이에요. 각 파형의 점은 센서에서 압력 변화를 처음 감지한 시각이에요."],
  start: ["시작 시각", "이 한국 시각부터 측정값과 알림을 찾아요."],
  end: ["종료 시각", "이 한국 시각까지 기록을 찾아요. 시작 시각보다 뒤로 설정해 주세요."],
  historySensor: ["조회할 센서", "한 지점만 골라 보거나 전체 센서의 기록을 비교할 수 있어요."],
  search: ["기록 조회 실행", "선택한 기간과 센서에 맞춰 압력 그래프와 해당 기간의 알림을 불러와요."],
  csv: ["CSV 다운로드", "조회한 센서의 원본 측정값을 엑셀에서 열 수 있는 CSV 파일로 받아요."],
  historyChart: ["과거 압력 추이", "선택한 기간의 압력을 시간순으로 볼 수 있어요. 긴 기간은 화면이 읽기 쉽도록 일정 간격으로 평균을 내요."],
  lastPressure: ["마지막 압력", "센서가 마지막으로 잰 물의 압력이에요."],
  normalRange: ["정상 범위", "이 시연에서 압력이 보통으로 판단되는 구간이에요."],
  measured: ["마지막 측정 시각", "센서가 현장에서 마지막으로 압력을 잰 시각이에요."],
  received: ["마지막 수신 시각", "서버가 이 센서의 데이터를 마지막으로 받은 시각이에요."],
  minimum: ["최근 최저 압력", "최근 그래프에서 가장 낮았던 압력이에요."],
  maximum: ["최근 최고 압력", "최근 그래프에서 가장 높았던 압력이에요."],
  sampleCount: ["저장된 측정값", "최근 그래프에 사용할 수 있는 측정 기록 수예요."],
  demo: ["시연 도구", "가상 센서에서 수충격이나 통신 두절을 일으켜 관제 화면이 어떻게 반응하는지 볼 수 있어요."],
  demoSensor: ["시연 대상 센서", "상황을 재현할 가상 센서를 한 곳 선택해요."],
  hammer: ["수충격 시연", "선택한 가상 센서에서 급격한 압력 변화를 만들어 그래프와 경고를 확인해요."],
  outage: ["통신 두절 시연", "선택한 가상 센서가 잠시 데이터를 보내지 않게 해요. 화면에서 두절과 복구를 확인할 수 있어요."]
};

function guideReading(key, target) {
  const shown = target?.querySelector("dd")?.textContent;
  if (key === "estimated" && shown) return `센서 A에서 ${shown} 떨어진 곳에서 충격이 시작된 것으로 계산했어요.`;
  if (key === "delay" && shown) return `두 센서가 같은 압력파를 ${shown} 간격으로 감지했어요. 1,000ms가 1초예요.`;
  if (key === "error" && shown) return `직접 정해 둔 시작 위치와 계산한 위치의 차이가 ${shown}예요. 이 숫자는 가상 관로에서 나온 값이에요.`;
  if (key === "source") return `센서 A에서 ${$("source").value}m 떨어진 곳에서 수충격을 일으키는 시나리오예요.`;
  const detail = {
    lastPressure: (v) => v === "—" ? "아직 이 센서가 잰 압력 기록이 없어요." : `센서가 마지막으로 잰 압력이 ${v}예요. 통신이 끊긴 상태라면 이전에 잰 값이에요.`,
    normalRange: (v) => `이 시연의 정상 압력 범위는 ${v}예요. 범위를 벗어나면 압력 이상 경고가 나올 수 있어요.`,
    measured: (v) => v === "기록 없음" ? "아직 센서가 잰 기록이 없어요." : `센서가 마지막으로 물의 압력을 잰 때는 ${v}이에요.`,
    received: (v) => v === "기록 없음" ? "아직 서버에 도착한 기록이 없어요." : `서버가 이 센서의 데이터를 마지막으로 받은 때는 ${v}이에요. 통신 복구 뒤 밀린 값이 도착하면 측정 시각보다 늦을 수 있어요.`,
    minimum: (v) => v === "—" ? "최근 구간에 비교할 압력 기록이 없어요." : `최근 구간에서 가장 낮았던 압력은 ${v}예요.`,
    maximum: (v) => v === "—" ? "최근 구간에 비교할 압력 기록이 없어요." : `최근 구간에서 가장 높았던 압력은 ${v}예요.`,
    sampleCount: (v) => `최근 구간에 압력 측정값 ${v}이 들어 있어요. 통신 두절 등으로 기록이 빠지면 건수가 줄어들어요.`,
  };
  if (shown && detail[key]) return detail[key](shown);
  if (!snapshot) return "";
  const {sensors, normal, unit} = snapshot;
  const count = (status) => sensors.filter((sensor) => sensor.status === status).length;
  switch (key) {
    case "clock":
      return `화면에 보이는 데이터는 한국 시각 ${time(snapshot.now)}에 읽어 왔어요. 각 센서의 측정 시각은 다를 수 있어요.`;
    case "total":
      return `가상 센서 ${sensors.length}곳을 감시 중이에요. 지도에서 각 센서 위치를 볼 수 있어요.`;
    case "normal":
      return `전체 ${sensors.length}곳 중 ${count("정상")}곳은 최근 데이터가 들어오고, 현재 압력 경고가 없어요.`;
    case "warning":
      return `현재 경고 센서는 ${count("경고")}곳이에요. 압력이 정상 범위를 벗어났거나 짧은 시간에 크게 변했을 때 경고가 표시돼요.`;
    case "offline":
      return `현재 ${count("통신 두절")}곳에서 일정 시간 동안 데이터가 들어오지 않았어요. 화면에 남은 압력은 이전 측정값이에요.`;
    case "distribution":
      return `가운데 숫자는 전체 ${sensors.length}곳 중 ${count("정상")}곳이 정상이라는 뜻이에요. 경고는 ${count("경고")}곳, 통신 두절은 ${count("통신 두절")}곳이에요.`;
    case "pressure": {
      const sensor = sensors.find((item) => item.sensor_id === $("sensor").value);
      const reading = sensor?.last_pressure == null ? "" : `${sensor.name}의 마지막 압력은 ${formatPressure(sensor.last_pressure, unit)}예요. `;
      return `${reading}압력은 물이 관 안쪽을 미는 힘의 세기예요. 청록색 배경은 이 시연의 정상 범위(${normal.join("~")} ${unit})를 뜻해요. 빨간 점은 이상 값이고, 선이 끊긴 곳은 데이터가 빠진 구간이에요.`;
    }
    case "sensorDetail":
    case "mapPin": {
      const sensor = sensors.find((item) => item.sensor_id === target?.dataset.sensorId);
      if (!sensor) return "";
      const reading = sensor.last_pressure == null ? "아직 압력 기록이 없어요." : `마지막으로 잰 압력은 ${formatPressure(sensor.last_pressure, unit)}예요.`;
      return `${sensor.name}의 현재 상태는 ‘${sensor.status}’이에요. ${reading} ${key === "mapPin" ? "누르면 압력 그래프가 바뀌어요." : "누르면 측정 시각과 최근 알림을 볼 수 있어요."}`;
    }
    default:
      return "";
  }
}

function setupGuide() {
  const avatar = $("guide-toggle");
  const guide = $("guide");
  if (bridge && location.hostname.endsWith(".streamlit.app")) guide.classList.add("guide-hosted");
  const bubble = $("guide-bubble");
  const dialog = $("demo");
  const sensorDialog = $("sensor-detail");
  const controls = $("guide-controls");
  const restore = $("guide-restore");
  const preferenceKey = "water-demo:guide-minimized";
  const main = document.querySelector("main");
  const idle = $("guide-idle");
  new ResizeObserver(() => {
    if (guide.parentElement !== main) return;
    const height = Math.ceil(guide.getBoundingClientRect().height);
    main.style.setProperty("--guide-clearance", `${height + 16}px`);
  }).observe(guide);
  let preference = null;
  let minimized = true;
  let alertTimer = 0;
  let alertActive = false;

  try { preference = localStorage.getItem(preferenceKey); }
  catch { /* 저장소 없이도 현재 화면의 숨기기는 적용됩니다. */ }

  function setMinimized(value, focus = false) {
    minimized = value;
    hide();
    if (!focus) return;
    preference = String(value);
    try { localStorage.setItem(preferenceKey, preference); }
    catch { /* 브라우저가 설정 저장을 제한할 수 있습니다. */ }
    (value ? restore : avatar).focus({preventScroll: true});
  }

  $("guide-minimize").addEventListener("click", () => setMinimized(true, true));
  restore.addEventListener("click", () => {
    setMinimized(false, true);
    showCurrentPage();

  });
  setMinimized(preference === "true");

  function syncGuide() {
    const visible = !minimized || alertActive;
    controls.hidden = !visible;
    restore.hidden = visible;
    guide.classList.toggle("guide-shown", visible);
    guide.classList.toggle("guide-alert", alertActive);
  }

  function show(key, target) {
    if (minimized || alertActive) return;
    const content = guideContent[key];
    if (!content) return;
    const [title, fallback] = content;
    displayMessage(title, guideReading(key, target) || fallback);
  }

  function displayMessage(title, body) {
    if (bubble.hidden || $("guide-title").textContent !== title || $("guide-text").textContent !== body) {
      $("guide-title").textContent = title;
      $("guide-text").textContent = body;
      avatar.classList.remove("is-speaking");
      void avatar.offsetWidth;
      avatar.classList.add("is-speaking");
    }
    bubble.hidden = false;
    idle.hidden = true;
    avatar.setAttribute("aria-expanded", "true");
  }
  function hide() {
    clearTimeout(alertTimer);
    alertActive = false;
    syncGuide();
    bubble.hidden = true;
    idle.hidden = minimized;
    avatar.classList.remove("is-speaking");
    avatar.setAttribute("aria-expanded", "false");
  }
  document.addEventListener("sensor-alert", ({detail: sensors}) => {
    clearTimeout(alertTimer);
    alertActive = true;
    syncGuide();
    const title = sensors.some((sensor) => sensor.status === "통신 두절") ? "센서 통신 두절" : "센서 경고";
    const message = sensors.map((sensor) => {
      if (sensor.status === "통신 두절") {
        const received = sensor.last_received ? `마지막 수신 시각은 ${time(sensor.last_received)}예요.` : "아직 수신 기록이 없어요.";
        return `${sensor.name}에서 데이터가 들어오지 않아요. ${received}`;
      }
      return `${sensor.name}에서 ${sensor.detail || "압력 이상"} 경고가 발생했어요.`;
    }).join(" ");
    displayMessage(title, message);
    alertTimer = setTimeout(hide, 12000);
  });
  for (const type of ["pointerover", "focusin"]) {
    document.addEventListener(type, (event) => {
      const target = event.target.closest("[data-guide]");
      if (!target) return;
      if (type === "pointerover" && (event.pointerType === "touch" || event.relatedTarget?.closest?.("[data-guide]") === target)) return;
      show(target.dataset.guide, target);
    });
  }
  document.querySelectorAll(".rail a").forEach((link) => {
    link.addEventListener("click", () => show(link.dataset.guide || "live"));
  });
  $("source").addEventListener("change", () => show("source", $("source")));
  avatar.addEventListener("animationend", () => avatar.classList.remove("is-speaking"));
  function showCurrentPage() {
    if (sensorDialog.open) { show("lastPressure", $("detail-readings").firstElementChild); return; }
    show(dialog.open ? "demo" : document.querySelector(".page:not([hidden])").id);
  }
  avatar.addEventListener("click", () => {
    if (!bubble.hidden) { hide(); return; }
    showCurrentPage();
  });
  $("guide-close").addEventListener("click", () => { hide(); (minimized ? restore : avatar).focus({preventScroll: true}); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !dialog.open && !sensorDialog.open) hide();
  });
  $("demo-open").addEventListener("click", () => { dialog.append(guide); show("demo"); });
  dialog.addEventListener("close", () => { main.append(guide); hide(); });
  $("sensors").addEventListener("click", () => {
    if (!sensorDialog.open) return;
    sensorDialog.append(guide);
    show("lastPressure", $("detail-readings").firstElementChild);
  });
  sensorDialog.addEventListener("close", () => { main.append(guide); hide(); });

  // Streamlit 바깥 프레임이 스크롤될 때 메뉴와 하단 안내를 보이는 영역에 맞춥니다.
  function positionRail() {
    let owner = window;
    let top = 0;
    let visibleTop = 0;
    let bottom = window.innerHeight;
    try {
      while (owner !== owner.parent && owner.frameElement) {
        top += owner.frameElement.getBoundingClientRect().top;
        owner = owner.parent;
        const header = owner.document.querySelector('[data-testid="stHeader"]');
        visibleTop = Math.max(visibleTop, (header?.getBoundingClientRect().bottom ?? 0) - top);
        bottom = Math.min(bottom, owner.innerHeight - top);
      }
    } catch { /* 접근할 수 없는 부모 프레임은 브라우저가 정한 범위를 사용합니다. */ }
    document.documentElement.style.setProperty("--rail-top", `${visibleTop}px`);
    document.documentElement.style.setProperty("--rail-height", `${Math.max(0, bottom - visibleTop)}px`);
    guide.style.setProperty("--guide-bottom", `${Math.max(0, window.innerHeight - bottom)}px`);
  }

  let frame = 0;
  function requestPosition() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; positionRail(); });
  }
  let owner = window;
  try {
    for (;;) {
      owner.addEventListener("scroll", requestPosition, {capture: true, passive: true});
      owner.addEventListener("resize", requestPosition);
      if (owner === owner.parent || !owner.frameElement) break;
      owner = owner.parent;
    }
  } catch { /* 다른 출처의 프레임에는 이벤트를 연결할 수 없습니다. */ }
  requestPosition();
}

setupGuide();
