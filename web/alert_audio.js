(() => {
  const button = document.getElementById("voice-toggle");
  const status = document.getElementById("voice-status");
  const audioRoot = new URL("audio/", window.parent !== window && window.WATER_ACCOUNT_ORIGIN ? `${window.WATER_ACCOUNT_ORIGIN}/` : document.baseURI);
  const player = new Audio();
  const queued = new Set();
  let available = new Set();
  let enabled = false;
  let current = "";

  function stop() {
    player.pause();
    player.removeAttribute("src");
    current = "";
    queued.clear();
  }

  function playNext() {
    if (!enabled || document.hidden || current || !queued.size) return;
    const clip = queued.values().next().value;
    queued.delete(clip);
    current = clip;
    player.src = new URL(`${clip}.mp3`, audioRoot).href;
    player.play().catch(() => {
      stop();
      enabled = false;
      button.setAttribute("aria-pressed", "false");
      status.textContent = "음성을 재생할 수 없어요. 버튼을 눌러 다시 켜 주세요.";
    });
  }

  player.addEventListener("ended", () => { current = ""; playNext(); });
  button.addEventListener("click", () => {
    enabled = !enabled;
    button.setAttribute("aria-pressed", String(enabled));
    status.textContent = enabled ? "음성 알림을 켰어요." : "음성 알림을 껐어요.";
    if (!enabled) { stop(); return; }
    // 사용자의 클릭에서 바로 재생해 브라우저의 소리 재생 권한을 확인합니다.
    queued.add("preview");
    playNext();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  document.addEventListener("sensor-alert", ({detail: sensors}) => {
    if (!enabled || document.hidden) return;
    for (const sensor of sensors) {
      const kind = sensor.status === "통신 두절" ? "outage"
        : sensor.detail?.includes("수충격") ? "hammer" : "pressure";
      const clip = `${sensor.sensor_id}-${kind}`;
      if (clip !== current && available.has(clip)) queued.add(clip);
    }
    playNext();
  });

  function loadVoices() {
    fetch(new URL("voices.json", audioRoot), {cache: "no-store"}).then((response) => {
      if (!response.ok) throw new Error("No voice assets");
      return response.json();
    }).then((clips) => {
      available = new Set(clips);
      button.disabled = !available.has("preview");
      button.title = "이 화면에서 센서 이상을 음성으로 안내합니다.";
    }).catch(() => {
      button.title = "ElevenLabs 안내 음성 파일이 아직 준비되지 않았어요.";
    });
  }

  document.addEventListener("alert-voices-updated", loadVoices);
  loadVoices();
})();
