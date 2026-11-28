(() => {
  const embedded = window.parent !== window;
  const cloud = embedded ? window.WATER_ACCOUNT_ORIGIN : "";
  if (embedded && !cloud) return;
  const tokenKey = "water-demo:cloud-session";
  let token = "";
  try { token = cloud ? sessionStorage.getItem(tokenKey) || "" : ""; } catch {}
  function saveToken(value) {
    token = value || "";
    if (cloud) {
      try { sessionStorage.setItem(tokenKey, token); } catch {}
    }
  }

  const get = (id) => document.getElementById(id);
  const dialog = get("account");
  const form = get("account-form");
  const settings = get("account-settings");
  const pushButton = get("push-toggle");
  const accountButton = get("account-open");
  const submit = form.querySelector("button:not([type])");
  const message = get("account-message");
  const changeForm = get("account-change-password");
  let account = {};
  let registration;
  let subscription = null;
  let registering = false;
  const adminOpen = get("admin-open");
  const adminForm = get("admin-voice-form");
  const adminStatus = get("admin-voice-status");
  const adminSubmit = adminForm.querySelector('button[type="submit"]');
  let voicePoll = 0;

  async function request(path, body) {
    const headers = {};
    if (token && cloud) headers.Authorization = `Bearer ${token}`;
    if (body) headers["Content-Type"] = "application/json";
    const response = await fetch(`${cloud}/api/account${path}`, {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "요청을 처리하지 못했어요.");
    if (data.token) saveToken(data.token);
    return data;
  }
  async function updateAccount() {
    account = await request("");
    setAdminState(account.admin);
    form.hidden = Boolean(account.username);
    changeForm.hidden = !account.mustChange;
    settings.hidden = !account.username || account.mustChange;
    accountButton.textContent = account.username ? "계정 · 알림" : "로그인";
    get("account-name").textContent = account.username ? `${account.username} 계정으로 로그인했어요.` : "";
    if (!account.username || account.mustChange) return;
    if (embedded) {
      pushButton.hidden = true;
      get("push-summary").hidden = true;
      return;
    }
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!supported || !account.applicationServerKey) {
      pushButton.disabled = true;
      message.textContent = supported ? "이 서버에는 알림 발송 설정이 필요해요." : "이 브라우저에서는 알림을 사용할 수 없어요.";
      return;
    }
    registration = await navigator.serviceWorker.register("/sw.js");
    if (!registration.active) registration = await navigator.serviceWorker.ready;
    subscription = await registration.pushManager.getSubscription();
    pushButton.textContent = subscription ? "이 기기 알림 끄기" : "이 기기 알림 켜기";
    pushButton.disabled = false;
  }

  function setMode(value) {
    registering = value;
    submit.textContent = value ? "가입하고 로그인" : "로그인";
    get("account-mode").textContent = value ? "로그인으로 돌아가기" : "회원가입";
    form.elements.password.autocomplete = value ? "new-password" : "current-password";
    message.textContent = "";
  }

  get("account-mode").onclick = () => setMode(!registering);
  accountButton.onclick = async () => {
    message.textContent = "";
    dialog.showModal();
    try { await updateAccount(); }
    catch (error) { message.textContent = error.message; }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const body = Object.fromEntries(new FormData(form));
    try {
      await request(registering ? "/register" : "/login", body);
      form.reset();
      setMode(false);
      await updateAccount();
    } catch (error) { message.textContent = error.message; }
    finally { submit.disabled = false; }
  };

  pushButton.onclick = async () => {
    pushButton.disabled = true;
    try {
      if (subscription) {
        await request("/push/disable", {endpoint: subscription.endpoint});
        await subscription.unsubscribe();
      } else {
        const key = account.applicationServerKey.replace(/-/g, "+").replace(/_/g, "/");
        const raw = atob(key.padEnd(Math.ceil(key.length / 4) * 4, "="));
        const newSubscription = await registration.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0))
        });
        try { await request("/push/enable", newSubscription.toJSON()); }
        catch (error) { await newSubscription.unsubscribe(); throw error; }
      }
      await updateAccount();
      message.textContent = subscription ? "이 기기에서 알림을 받을 수 있어요." : "이 기기의 알림을 껐어요.";
    } catch (error) {
      message.textContent = Notification.permission === "denied" ? "브라우저 설정에서 알림을 허용해 주세요." : error.message;
    } finally { pushButton.disabled = false; }
  };

  get("account-logout").onclick = async () => {
    try {
      await request("/logout", {endpoint: subscription?.endpoint});
      if (subscription) await subscription.unsubscribe().catch(() => {});
      subscription = null;
      saveToken("");
      message.textContent = "로그아웃했어요.";
      await updateAccount();
    } catch (error) { message.textContent = error.message; }
  };

  changeForm.onsubmit = async (event) => {
    event.preventDefault();
    const button = changeForm.querySelector("button");
    button.disabled = true;
    try {
      await request("/change-password", {password: changeForm.elements.password.value});
      changeForm.reset();
      await updateAccount();
      message.textContent = "비밀번호를 변경했습니다. 관리자 페이지를 열 수 있습니다.";
    } catch (error) {
      message.textContent = error.message;
    } finally { button.disabled = false; }
  };

  function setAdminState(allowed) {
    document.body.dataset.admin = String(Boolean(allowed));
    adminOpen.hidden = !allowed;
    if (!allowed && location.hash === "#admin") location.hash = "#live";
  }

  async function refreshVoiceJob() {
    clearTimeout(voicePoll);
    if (cloud || !account.admin || location.hash !== "#admin") return;
    try {
      const job = await request("/admin/voice");
      adminSubmit.disabled = job.state === "running";
      if (job.state === "running") {
        adminStatus.textContent = `음성 생성 중 · ${job.done}/${job.total}`;
        voicePoll = setTimeout(refreshVoiceJob, 1500);
      } else if (job.state === "complete") {
        adminStatus.textContent = `안내 음성 ${job.done}개를 준비했습니다.`;
        document.dispatchEvent(new Event("alert-voices-updated"));
      } else if (job.state === "error") {
        adminStatus.textContent = job.error;
      }
    } catch {
      adminSubmit.disabled = false;
      adminStatus.textContent = "음성 생성 상태를 가져오지 못했습니다.";
    }
  }

  adminOpen.onclick = () => {
    dialog.close();
    if (embedded) navigate("admin");
    else location.hash = "#admin";
  };
  window.addEventListener("hashchange", refreshVoiceJob);
  get("admin-back").onclick = (event) => {
    if (!embedded) return;
    event.preventDefault();
    navigate("live");
  };
  adminForm.onsubmit = async (event) => {
    event.preventDefault();
    adminSubmit.disabled = true;
    const {apiKey, voiceId, replace} = adminForm.elements;
    const body = {apiKey: apiKey.value, voiceId: voiceId.value.trim(), replace: replace.checked};
    apiKey.value = "";
    adminStatus.textContent = "음성 생성을 시작합니다.";
    try {
      if (cloud) {
        const kinds = ["hammer", "outage", "pressure"];
        const clips = [...Array.from({length: 6}, (_, i) => kinds.map((kind) => `S0${i + 1}-${kind}`)).flat(), "preview"];
        for (const [index, name] of clips.entries()) {
          adminStatus.textContent = `음성 생성 중 · ${index}/${clips.length}`;
          await request("/admin/voice", {...body, name});
        }
        adminStatus.textContent = `음성 ${clips.length}개를 준비했습니다.`;
        document.dispatchEvent(new Event("alert-voices-updated"));
        adminSubmit.disabled = false;
      } else {
        await request("/admin/voice", body);
        await refreshVoiceJob();
      }
    } catch (error) {
      adminStatus.textContent = error.message;
      adminSubmit.disabled = false;
    } finally {
      body.apiKey = "";
    }
  };

  accountButton.hidden = false;
  request("").then((state) => {
    account = state;
    setAdminState(state.admin);
    accountButton.textContent = state.username ? "계정 · 알림" : "로그인";
    if (state.admin && location.hash === "#admin") {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }).catch(() => {});
})();
