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
  const requestedSensor = new URLSearchParams(location.search).get("sensor");
  if (requestedSensor && sensors.some((sensor) => sensor.sensor_id === requestedSensor)
      && !$("sensor").dataset.notificationHandled) {
    $("sensor").value = requestedSensor;
    $("sensor").dataset.notificationHandled = "true";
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
    const marker = pin.getElement();
    marker.style.setProperty("--pin-color", colors[statusIndex(sensor.status)] ?? colors[2]);
    const delta = sensor.hammer_delta;
    const hasImpact = Number.isFinite(delta);
    marker.classList.toggle("sensor-impact", hasImpact);
    let tooltip = sensor.name;
    if (hasImpact) {
      const severity = Math.min(1, Math.max(0, (delta / snapshot.hammerThreshold - 1) / 3));
      marker.style.setProperty("--impact-size", `${Math.round(41 + 33 * severity)}px`);
      marker.style.setProperty("--impact-color", `hsl(${Math.round(38 - 36 * severity)} 96% 62%)`);
      tooltip += ` · 수충격 의심 / 압력 변화 ${formatPressure(delta, snapshot.unit)}`;
    }
    if (marker.dataset.impactTooltip !== tooltip) {
      pin.setTooltipContent(element("span", tooltip));
      marker.dataset.impactTooltip = tooltip;
    }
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

const isMapAlert = (sensor) => ["경고", "통신 두절"].includes(sensor.status);

function focusAlertMap() {
  if (!alertMapPending || !isLive() || !sensorMap) return;
  alertMapPending = false;
  const affected = snapshot.sensors.filter(isMapAlert);
  fitSensorMap(affected.length ? affected : snapshot.sensors, {focusAlert: affected.length > 0});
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
        return before && before.status !== sensor.status && (isMapAlert(before) || isMapAlert(sensor));
      });
      if (changed.length) alertMapPending = true;
      const newAlerts = changed.filter(isMapAlert);
      if (newAlerts.length) document.dispatchEvent(new CustomEvent("sensor-alert", {detail: newAlerts}));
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
  const canOpenAdmin = requested === "admin" && document.body.dataset.admin === "true";
  const page = canOpenAdmin || ["live", "surge", "history"].includes(requested) ? requested : "live";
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
  const minimize = $("guide-minimize");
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
    (value ? restore : minimize).focus({preventScroll: true});
  }

  minimize.addEventListener("click", () => setMinimized(true, true));
  restore.addEventListener("click", () => setMinimized(false, true));
  setMinimized(preference === "true");

  function syncGuide() {
    const visible = !minimized || alertActive;
    controls.hidden = !visible;
    restore.hidden = visible;
    guide.classList.toggle("guide-shown", visible);
    guide.classList.toggle("guide-alert", alertActive);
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
  }
  function hide() {
    clearTimeout(alertTimer);
    alertActive = false;
    syncGuide();
    bubble.hidden = true;
    avatar.classList.remove("is-speaking");
  }
  document.addEventListener("sensor-alert", ({detail: sensors}) => {
    clearTimeout(alertTimer);
    alertActive = true;
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog) openDialog.append(guide);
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
  avatar.addEventListener("animationend", () => avatar.classList.remove("is-speaking"));
  $("guide-close").addEventListener("click", () => {
    hide();
    (minimized ? restore : minimize).focus({preventScroll: true});
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !dialog.open && !sensorDialog.open) hide();
  });
  for (const modal of [dialog, sensorDialog]) {
    modal.addEventListener("close", () => main.append(guide));
  }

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
