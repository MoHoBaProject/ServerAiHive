// احراز هویت AiHive
// POST /auth/register  POST /auth/login  POST /auth/logout  GET /auth/me  POST /auth/password  POST /auth/delete
// دیتابیس: D1 با binding به نام DB (جدول‌ها اولین بار خودکار ساخته می‌شن)

const ITERATIONS = 100000; // سقف PBKDF2 در Workers
const SESSION_SECONDS = 30 * 24 * 3600;
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const MIN_PASS = 8;
const MAX_PASS = 128;
const DUMMY_SALT = "00000000000000000000000000000000";

// جدول‌هایی که داده‌ی شخصی نیستن؛ بقیه‌ی جدول‌هایی که ستون user_id دارن با حذف حساب خودکار پاک می‌شن
const SYSTEM_TABLES = ["users", "sessions", "attempts"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS attempts (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
];

let schemaReady = false;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function randomHex(bytes) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(saltHex), iterations: ITERATIONS },
    key,
    256
  );
  return toHex(bits);
}

function safeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

// ---- محدودیت تلاش (rate limit) ----
async function isBlocked(env, key, max) {
  const row = await env.DB.prepare("SELECT count, reset_at FROM attempts WHERE key = ?")
    .bind(key)
    .first();
  return !!(row && row.reset_at > nowSec() && row.count >= max);
}

async function bump(env, key, windowSec) {
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO attempts (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
       reset_at = CASE WHEN reset_at <= ? THEN ? ELSE reset_at END`
  )
    .bind(key, now + windowSec, now, now, now + windowSec)
    .run();
}

// ---- نشست‌ها ----
async function createSession(env, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, userId, nowSec() + SESSION_SECONDS)
    .run();
  return token;
}

function bearer(request) {
  const auth = request.headers.get("authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

// برای مسیرهای بعدی (پروفایل، پرسونا و ...): کاربر لاگین‌شده یا null
export async function requireUser(request, env) {
  const token = bearer(request);
  if (!token || token.length > 128) return null;
  await ensureSchema(env);
  const row = await env.DB.prepare(
    `SELECT u.id AS id, u.username AS username, u.created_at AS created_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(await sha256Hex(token), nowSec())
    .first();
  return row || null;
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function normUsername(v) {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

// ---- مسیرها ----
async function register(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const regKey = `reg:${ip}`;
  if (await isBlocked(env, regKey, 10)) return json({ ok: false, error: "too_many_requests" }, 429);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);

  const username = normUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";
  if (!USERNAME_RE.test(username)) return json({ ok: false, error: "bad_username" }, 400);
  if (password.length < MIN_PASS || password.length > MAX_PASS) {
    return json({ ok: false, error: "bad_password" }, 400);
  }

  const exists = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
  if (exists) return json({ ok: false, error: "username_taken" }, 409);

  const salt = randomHex(16);
  const hash = await hashPassword(password, salt);
  let res;
  try {
    res = await env.DB.prepare(
      "INSERT INTO users (username, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)"
    )
      .bind(username, hash, salt, nowSec())
      .run();
  } catch {
    return json({ ok: false, error: "username_taken" }, 409);
  }

  const userId = res.meta.last_row_id;
  await bump(env, regKey, 3600);
  const token = await createSession(env, userId);
  return json({ ok: true, token, user: { id: userId, username } }, 201);
}

async function login(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const body = await readBody(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);

  const username = normUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";
  if (!username || username.length > 20 || password.length > MAX_PASS) {
    return json({ ok: false, error: "invalid_credentials" }, 401);
  }

  const loginKey = `login:${ip}:${username}`;
  if (await isBlocked(env, loginKey, 5)) return json({ ok: false, error: "too_many_requests" }, 429);

  const user = await env.DB.prepare("SELECT id, username, pass_hash, salt FROM users WHERE username = ?")
    .bind(username)
    .first();

  // حتی اگر کاربر نباشه هش حساب می‌شه تا زمان پاسخ چیزی لو نده
  const hash = await hashPassword(password, user ? user.salt : DUMMY_SALT);
  if (!user || !safeEqualHex(hash, user.pass_hash)) {
    await bump(env, loginKey, 900);
    return json({ ok: false, error: "invalid_credentials" }, 401);
  }

  await env.DB.prepare("DELETE FROM attempts WHERE key = ?").bind(loginKey).run();
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowSec()).run();
  const token = await createSession(env, user.id);
  return json({ ok: true, token, user: { id: user.id, username: user.username } });
}

async function logout(request, env) {
  const token = bearer(request);
  if (token && token.length <= 128) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
  return json({ ok: true });
}

async function me(request, env) {
  const user = await requireUser(request, env);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  return json({ ok: true, user: { id: user.id, username: user.username, created_at: user.created_at } });
}

// رمز فعلی رو چک می‌کنه؛ true یعنی درسته، وگرنه جواب خطا برمی‌گردونه (برای تغییر رمز و حذف حساب)
async function checkPassword(env, user, password, key) {
  if (await isBlocked(env, key, 5)) return json({ ok: false, error: "too_many_requests" }, 429);
  const row = await env.DB.prepare("SELECT pass_hash, salt FROM users WHERE id = ?").bind(user.id).first();
  if (!row) return json({ ok: false, error: "unauthorized" }, 401);
  const hash = await hashPassword(password.slice(0, MAX_PASS), row.salt);
  if (!safeEqualHex(hash, row.pass_hash)) {
    await bump(env, key, 900);
    return json({ ok: false, error: "invalid_credentials" }, 401);
  }
  return true;
}

// تغییر رمز: رمز قدیمی لازمه؛ بقیه‌ی نشست‌های این کاربر بسته می‌شن (نشست فعلی می‌مونه)
async function changePassword(request, env) {
  const user = await requireUser(request, env);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);

  const oldPass = typeof body.old_password === "string" ? body.old_password : "";
  const newPass = typeof body.new_password === "string" ? body.new_password : "";
  if (newPass.length < MIN_PASS || newPass.length > MAX_PASS) {
    return json({ ok: false, error: "bad_password" }, 400);
  }

  const key = `pw:${user.id}`;
  const check = await checkPassword(env, user, oldPass, key);
  if (check !== true) return check;

  const salt = randomHex(16);
  const hash = await hashPassword(newPass, salt);
  await env.DB.prepare("UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?").bind(hash, salt, user.id).run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
    .bind(user.id, await sha256Hex(bearer(request)))
    .run();
  await env.DB.prepare("DELETE FROM attempts WHERE key = ?").bind(key).run();
  return json({ ok: true });
}

// همه‌ی جدول‌های شخصی (ستون user_id دارن، غیر از SYSTEM_TABLES) رو برای این کاربر خالی می‌کنه
async function deleteUserData(env, userId) {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
  ).all();
  for (const t of tables.results || []) {
    const name = t.name;
    if (SYSTEM_TABLES.includes(name) || !/^[a-z0-9_]+$/.test(name)) continue;
    try {
      const cols = await env.DB.prepare(`PRAGMA table_info(${name})`).all();
      if ((cols.results || []).some((c) => c.name === "user_id")) {
        await env.DB.prepare(`DELETE FROM ${name} WHERE user_id = ?`).bind(userId).run();
      }
    } catch {
      // این جدول رد می‌شه
    }
  }
}

// حذف حساب: رمز لازمه؛ همه‌ی داده‌های کاربر و نشست‌ها و خود کاربر پاک می‌شن
async function deleteAccount(request, env) {
  const user = await requireUser(request, env);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);
  const password = typeof body.password === "string" ? body.password : "";

  const key = `del:${user.id}`;
  const check = await checkPassword(env, user, password, key);
  if (check !== true) return check;

  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
  await deleteUserData(env, user.id);
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
  await env.DB.prepare("DELETE FROM attempts WHERE key IN (?, ?)").bind(key, `pw:${user.id}`).run();
  return json({ ok: true });
}

export async function handleAuth(request, env, url) {
  if (!env.DB) return json({ ok: false, error: "db_not_configured" }, 500);
  try {
    await ensureSchema(env);
    const route = `${request.method} ${url.pathname}`;
    if (route === "POST /auth/register") return await register(request, env);
    if (route === "POST /auth/login") return await login(request, env);
    if (route === "POST /auth/logout") return await logout(request, env);
    if (route === "GET /auth/me") return await me(request, env);
    if (route === "POST /auth/password") return await changePassword(request, env);
    if (route === "POST /auth/delete") return await deleteAccount(request, env);
    return json({ ok: false, error: "not_found" }, 404);
  } catch {
    return json({ ok: false, error: "server_error" }, 500);
  }
}
