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
  $(id).replaceChildren(...values.map(([label, value, alert]) => {
    const group = element("div", null, alert ? "alert" : "");
    group.append(element("dt", label), element("dd", value));
    return group;
  }));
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
  metrics("metrics", [["전체 센서", sensors.length], ...labels.map((label, i) => [label, counts[i], i > 0 && counts[i]])]);
  const total = sensors.length || 1;
  const normal = counts[0] / total * 100;
  const warn = normal + counts[1] / total * 100;
  $("donut").style.background = sensors.length ? `conic-gradient(${colors[0]} 0 ${normal}%,${colors[1]} ${normal}% ${warn}%,${colors[2]} ${warn}% 100%)` : "";
  $("ratio").textContent = `${counts[0]}/${sensors.length}`;
  $("legend").replaceChildren(...labels.map((label, i) => {
    const span = element("span"); const dot = element("i"); dot.style.background = colors[i];
    span.append(dot, document.createTextNode(`${label} ${counts[i]}`)); return span;
  }));
  const ordered = [...sensors].sort((a,b) => statusIndex(b.status)-statusIndex(a.status));
  $("sensors").replaceChildren(...ordered.map((item) => {
    const li = element("li"); const name = element("div"); const value = element("div", null, "reading");
    name.append(element("strong", item.name), element("small", [item.sensor_id, item.detail].filter(Boolean).join(" · ")));
    value.append(element("strong", item.last_pressure == null ? "—" : `${item.last_pressure.toFixed(2)} ${unit}`),
      element("small", `${item.status} · ${time(item.last_received)}`));
    li.append(name, value); return li;
  }));
  renderSensorMap(sensors);
  eventTable("events", events);
  liveChart();
}

let sensorMap;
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
    sensorMap.fitBounds(sensors.map((sensor) => [sensor.lat, sensor.lon]), {padding: [30, 30], maxZoom: 14});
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

async function refresh() {
  try {
    if (!snapshot || isLive()) {
      snapshot = await api("/api/dashboard");
      setupSensors(snapshot.sensors);
      renderLive();
      $("notice").hidden = true;
    }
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
    metrics("surge-metrics", [["추정 위치", `${r.estimated_m.toFixed(1)} m`],
      ["감지 시간차", `${Math.abs(r.arrival_a_ms-r.arrival_b_ms)} ms`],
      ["모의 위치와 차이", `${Math.abs(r.source-r.estimated_m).toFixed(1)} m`]]);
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
  if (page === "surge") showSurge();
  if (page === "live") {
    liveChart();
    sensorMap?.invalidateSize({pan: false});
    if (snapshot) renderSensorMap(snapshot.sensors);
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
