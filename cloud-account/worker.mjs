const UI = "https://water-pressure-demo.streamlit.app";
const SESSION_SECONDS = 12 * 60 * 60;
const encoder = new TextEncoder();
const names = {
  S01: "중동 배수지 출구", S02: "상동 호수공원", S03: "송내역 인근",
  S04: "역곡역 인근", S05: "오정동 산업단지", S06: "원미산 가압장",
};
const phrases = {
  hammer: (name) => `${name}에서 수충격이 의심됩니다.`,
  outage: (name) => `${name} 센서의 통신이 끊겼습니다.`,
  pressure: (name) => `${name}에서 압력 이상이 감지됐습니다.`,
};
const voiceIds = ["preview", ...Object.keys(names).flatMap((id) => Object.keys(phrases).map((kind) => `${id}-${kind}`))];
const cors = {
  "Access-Control-Allow-Origin": UI, "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type", "Vary": "Origin",
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
};
const now = () => Math.floor(Date.now() / 1000);
const bytes = (value) => encoder.encode(value);
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const random = (size) => hex(crypto.getRandomValues(new Uint8Array(size)));
const sha = async (value) => hex(await crypto.subtle.digest("SHA-256", bytes(value)));
const json = (body, status = 200) => Response.json(body, {status, headers: cors});
const fail = (message, status = 400) => json({error: message}, status);

async function passwordHash(password, salt, pepper) {
  const secret = await crypto.subtle.importKey("raw", bytes(pepper), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const mixed = await crypto.subtle.sign("HMAC", secret, bytes(password));
  const derived = await crypto.subtle.importKey("raw", mixed, "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({name: "PBKDF2", hash: "SHA-256", salt: bytes(salt), iterations: 100000}, derived, 256));
}

async function matches(expected, supplied) {
  const a = bytes(expected), b = bytes(supplied);
  if (a.length !== b.length) return false;
  if (typeof crypto.subtle.timingSafeEqual === "function") return crypto.subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a[index] ^ b[index];
  return diff === 0;
}

async function limited(db, key) {
  const window = Math.floor(now() / 60);
  const bucket = await sha(`${window}:${key}`);
  const expires = (window + 2) * 60;
  const result = await db.prepare(`
    INSERT INTO auth_attempts (bucket, expires, attempts) VALUES (?, ?, 1)
    ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts<8
    RETURNING attempts
  `).bind(bucket, expires).first();
  return !result;
}

async function session(db, request) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) return null;
  const digest = await sha(token);
  return db.prepare(`
    SELECT a.username, a.salt, a.password_hash, a.admin, a.must_change, s.digest
    FROM account_sessions s JOIN accounts a ON a.username=s.username WHERE s.digest=? AND s.expires>?
  `).bind(digest, now()).first();
}

async function startSession(db, username, passwordHash) {
  const token = random(32);
  const result = await db.prepare(`
    INSERT INTO account_sessions SELECT ?,username,? FROM accounts WHERE username=? AND password_hash=?
  `).bind(await sha(token), now() + SESSION_SECONDS, username, passwordHash).run();
  return result.meta.changes ? token : null;
}

async function auth(request, env, body, register) {
  const name = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const password = body.password;
  if (!/^[a-z0-9_]{3,32}$/.test(name) || typeof password !== "string" || password.length < 8 || password.length > 128) {
    return fail("아이디와 비밀번호 형식을 확인해 주세요.");
  }
  const peer = request.headers.get("CF-Connecting-IP") || "local";
  if (await limited(env.DB, `ip:${peer}`) || await limited(env.DB, `account:${name}`)) {
    return fail("로그인 요청이 많아요. 잠시 뒤 다시 시도해 주세요.", 429);
  }
  let user = await env.DB.prepare("SELECT * FROM accounts WHERE username=?").bind(name).first();
  if (register) {
    if (user || name === "admin") return fail("사용할 수 없는 아이디입니다.", 409);
    if (password.length < 12) return fail("비밀번호를 12자 이상 입력해 주세요.");
    const salt = random(16);
    const hash = await passwordHash(password, salt, env.PASSWORD_PEPPER);
    const result = await env.DB.prepare("INSERT OR IGNORE INTO accounts(username,salt,password_hash) VALUES (?,?,?)").bind(name, salt, hash).run();
    if (!result.meta.changes) return fail("사용할 수 없는 아이디입니다.", 409);
    return json({token: await startSession(env.DB, name, hash)}, 201);
  }
  if (!user && name === "admin" && env.ADMIN_BOOTSTRAP_HASH) {
    if (await matches(env.ADMIN_BOOTSTRAP_HASH.trim(), await sha(password))) {
      const salt = random(16);
      const hash = await passwordHash(password, salt, env.PASSWORD_PEPPER);
      await env.DB.prepare("INSERT OR IGNORE INTO accounts VALUES (?,?,?,1,1)").bind(name, salt, hash).run();
      user = await env.DB.prepare("SELECT * FROM accounts WHERE username=?").bind(name).first();
    }
  }
  const candidate = await passwordHash(password, user?.salt || "missing-account", env.PASSWORD_PEPPER);
  if (!(await matches(user?.password_hash || "0".repeat(64), candidate)) || !user) return fail("아이디 또는 비밀번호를 확인해 주세요.", 401);
  const token = await startSession(env.DB, name, user.password_hash);
  return token ? json({token}) : fail("다시 로그인해 주세요.", 401);
}

async function changePassword(env, user, body) {
  const password = body.password;
  if (typeof password !== "string" || password.length < 12 || password.length > 128) {
    return fail("새 비밀번호는 12~128자로 입력해 주세요.");
  }
  if (env.ADMIN_BOOTSTRAP_HASH && await matches(env.ADMIN_BOOTSTRAP_HASH.trim(), await sha(password))) {
    return fail("임시 비밀번호와 다른 비밀번호를 입력해 주세요.");
  }
  const salt = random(16);
  const hash = await passwordHash(password, salt, env.PASSWORD_PEPPER);
  const [updated] = await env.DB.batch([
    env.DB.prepare("UPDATE accounts SET salt=?,password_hash=?,must_change=0 WHERE username=? AND must_change=1")
      .bind(salt, hash, user.username),
    env.DB.prepare("DELETE FROM account_sessions WHERE username=? AND changes()=1").bind(user.username),
  ]);
  if (!updated.meta.changes) return fail("이미 변경된 계정입니다. 다시 로그인해 주세요.", 409);
  return json({token: await startSession(env.DB, user.username, hash)});
}

async function voice(env, body) {
  const {name, apiKey, replace} = body;
  if (!voiceIds.includes(name) || typeof apiKey !== "string" || !/^[A-Za-z0-9_-]{8,300}$/.test(apiKey)) return fail("음성 생성 입력값을 확인해 주세요.");
  const voiceId = body.voiceId || "JBFqnCBsd6RMkjVDRZzb";
  if (typeof voiceId !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(voiceId)) return fail("목소리 ID를 확인해 주세요.");
  if (!replace && await env.DB.prepare("SELECT name FROM voice_clips WHERE name=?").bind(name).first()) return json({ready: true});
  const [id, kind] = name.split("-");
  const text = name === "preview" ? "음성 알림을 켰어요. 이상 상황이 생기면 알려드릴게요." : phrases[kind](names[id]);
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_64`, {
    method: "POST", headers: {"xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg"},
    body: JSON.stringify({text, model_id: "eleven_multilingual_v2"}), redirect: "error",
  });
  if (!response.ok) return fail(`ElevenLabs 음성 생성 실패 (HTTP ${response.status}).`, 502);
  const audio = await response.arrayBuffer();
  if (audio.byteLength < 256 || audio.byteLength > 1048576) return fail("ElevenLabs 음성 파일 크기를 확인해 주세요.", 502);
  await env.DB.prepare("INSERT OR REPLACE INTO voice_clips VALUES (?,?)").bind(name, audio).run();
  return json({ready: true});
}

async function route(request, env) {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get("Origin");
  if (origin && origin !== UI) return fail("허용되지 않은 사이트입니다.", 403);
  if (request.method === "OPTIONS") return new Response(null, {status: 204, headers: cors});
  if (request.method === "GET" && path === "/audio/voices.json") {
    const {results} = await env.DB.prepare("SELECT name FROM voice_clips").all();
    return json(results.map((row) => row.name));
  }
  if (request.method === "GET" && path.startsWith("/audio/")) {
    const clip = path.slice(7, -4);
    if (!path.endsWith(".mp3") || !voiceIds.includes(clip)) return fail("음성이 없습니다.", 404);
    const row = await env.DB.prepare("SELECT audio FROM voice_clips WHERE name=?").bind(clip).first();
    return row ? new Response(new Uint8Array(row.audio), {headers: {...cors, "Content-Type": "audio/mpeg"}}) : fail("음성이 없습니다.", 404);
  }
  if (origin !== UI) return fail("수압데모에서 다시 시도해 주세요.", 403);
  if (request.method === "GET" && path === "/api/account") {
    const user = await session(env.DB, request);
    return json({username: user?.username || null, admin: Boolean(user?.admin && !user.must_change),
      mustChange: Boolean(user?.must_change), applicationServerKey: ""});
  }
  if (request.method !== "POST" || !request.headers.get("Content-Type")?.startsWith("application/json")) {
    return fail("지원하지 않는 요청입니다.", 405);
  }
  const raw = await request.text();
  if (raw.length > 4096) return fail("요청 크기를 확인해 주세요.", 413);
  const body = JSON.parse(raw);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("요청 내용을 확인해 주세요.");
  if (["/api/account/login", "/api/account/register"].includes(path)) {
    if (!env.PASSWORD_PEPPER) return fail("인증 설정을 준비 중입니다.", 503);
    return auth(request, env, body, path.endsWith("/register"));
  }
  const user = await session(env.DB, request);
  if (!user) return fail("먼저 로그인해 주세요.", 401);
  if (path === "/api/account/logout") {
    await env.DB.prepare("DELETE FROM account_sessions WHERE digest=?").bind(user.digest).run();
    return json({ok: true});
  }
  if (user.must_change) {
    if (path !== "/api/account/change-password") return fail("먼저 임시 비밀번호를 변경해 주세요.", 403);
    return changePassword(env, user, body);
  }
  if (path === "/api/account/admin/voice") return user.admin ? voice(env, body) : fail("관리자 전용 기능입니다.", 403);
  return fail("페이지를 찾을 수 없습니다.", 404);
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); }
    catch (error) {
      if (error instanceof SyntaxError) return fail("요청 내용을 확인해 주세요.");
      return fail("서버에서 요청을 처리하지 못했습니다.", 500);
    }
  },
  async scheduled(_event, env) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM account_sessions WHERE expires<=?").bind(now()),
      env.DB.prepare("DELETE FROM auth_attempts WHERE expires<=?").bind(now()),
    ]);
  },
};
