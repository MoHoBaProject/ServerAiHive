// مسیرهای داده‌ی شخصی AiHive:  /api/*
// همه‌ی مسیرها اول requireUser رو رد می‌کنن؛ بدون توکن معتبر جواب 401 می‌گیرن.
// هر هندلر (request, env, user) می‌گیره و فقط باید با user.id سراغ دیتابیس بره.
// هر جدول شخصی جدید حتماً ستون user_id داشته باشه؛ با حذف حساب خودکار پاک می‌شه (auth.js).

import { requireUser } from "./auth.js";
import { GITHUB_SCHEMA, githubRoutes } from "./github.js";
import { LINKED_SCHEMA, linkedRoutes } from "./linked.js";
import { ACTIVITY_SCHEMA, activityRoutes } from "./activity.js";
import { PERSONA_SCHEMA, personaRoutes } from "./persona.js";
import { MAIL_SCHEMA, mailRoutes } from "./mailinfo.js";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// ---- جدول‌های داده‌ی شخصی (اولین بار خودکار ساخته می‌شن) ----
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS profiles (
    user_id INTEGER PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    user_id INTEGER PRIMARY KEY,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS personas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS personas_user ON personas (user_id)`,
  PERSONA_SCHEMA,
  MAIL_SCHEMA,
  GITHUB_SCHEMA,
  LINKED_SCHEMA,
  ...ACTIVITY_SCHEMA,
];

let apiSchemaReady = false;

async function ensureApiSchema(env) {
  if (apiSchemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  apiSchemaReady = true;
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

const MAX_NAME = 40;
const MAX_BIO = 300;
const MAX_SETTINGS = 20000; // بایت (طول متن JSON)
const MAX_PERSONAS = 20;
const MAX_PERSONA_TEXT = 8000;

async function loadProfile(env, user) {
  const row = await env.DB.prepare("SELECT display_name, bio FROM profiles WHERE user_id = ?")
    .bind(user.id)
    .first();
  return {
    username: user.username,
    display_name: row ? row.display_name : "",
    bio: row ? row.bio : "",
  };
}

async function getProfile(request, env, user) {
  return json({ ok: true, profile: await loadProfile(env, user) });
}

async function putProfile(request, env, user) {
  const body = await readBody(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);

  const current = await loadProfile(env, user);
  const name = typeof body.display_name === "string" ? body.display_name.trim() : current.display_name;
  const bio = typeof body.bio === "string" ? body.bio.trim() : current.bio;
  if (name.length > MAX_NAME) return json({ ok: false, error: "bad_display_name" }, 400);
  if (bio.length > MAX_BIO) return json({ ok: false, error: "bad_bio" }, 400);

  await env.DB.prepare(
    `INSERT INTO profiles (user_id, display_name, bio, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       display_name = excluded.display_name,
       bio = excluded.bio,
       updated_at = excluded.updated_at`
  )
    .bind(user.id, name, bio, Math.floor(Date.now() / 1000))
    .run();

  return json({ ok: true, profile: { username: user.username, display_name: name, bio } });
}

// تنظیمات: یک آبجکت JSON آزاد برای هر کاربر ({"settings": {...}})
async function getSettings(request, env, user) {
  const row = await env.DB.prepare("SELECT data FROM settings WHERE user_id = ?").bind(user.id).first();
  let settings = {};
  try {
    if (row) settings = JSON.parse(row.data);
  } catch {
    settings = {};
  }
  return json({ ok: true, settings });
}

async function putSettings(request, env, user) {
  const body = await readBody(request);
  const s = body && body.settings;
  if (!s || typeof s !== "object" || Array.isArray(s)) return json({ ok: false, error: "bad_settings" }, 400);

  const text = JSON.stringify(s);
  if (text.length > MAX_SETTINGS) return json({ ok: false, error: "settings_too_big" }, 400);

  await env.DB.prepare(
    `INSERT INTO settings (user_id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  )
    .bind(user.id, text, Math.floor(Date.now() / 1000))
    .run();

  return json({ ok: true, settings: s });
}

// Personas: every query is limited to user.id
function personaFields(body) {
  const name = body && typeof body.name === "string" ? body.name.trim() : "";
  const content = body && typeof body.content === "string" ? body.content : "";
  if (!name || name.length > MAX_NAME) return { error: "bad_name" };
  if (content.length > MAX_PERSONA_TEXT) return { error: "bad_content" };
  return { name, content };
}

async function getPersonas(request, env, user) {
  const { results } = await env.DB.prepare("SELECT id, name, content FROM personas WHERE user_id = ? ORDER BY id")
    .bind(user.id)
    .all();
  return json({ ok: true, personas: results });
}

async function postPersona(request, env, user) {
  const f = personaFields(await readBody(request));
  if (f.error) return json({ ok: false, error: f.error }, 400);

  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM personas WHERE user_id = ?").bind(user.id).first();
  if (count.n >= MAX_PERSONAS) return json({ ok: false, error: "too_many_personas" }, 400);

  const r = await env.DB.prepare("INSERT INTO personas (user_id, name, content, updated_at) VALUES (?, ?, ?, ?)")
    .bind(user.id, f.name, f.content, Math.floor(Date.now() / 1000))
    .run();
  return json({ ok: true, persona: { id: r.meta.last_row_id, name: f.name, content: f.content } });
}

// body: {id, name, content}
async function putPersonaOld(request, env, user) {
  const body = await readBody(request);
  const f = personaFields(body);
  if (f.error) return json({ ok: false, error: f.error }, 400);

  const id = Number(body.id);
  const r = await env.DB.prepare("UPDATE personas SET name = ?, content = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(f.name, f.content, Math.floor(Date.now() / 1000), id, user.id)
    .run();
  if (!r.meta.changes) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: true, persona: { id, name: f.name, content: f.content } });
}

// DELETE /api/personas?id=1
async function deletePersona(request, env, user) {
  const id = Number(new URL(request.url).searchParams.get("id"));
  const r = await env.DB.prepare("DELETE FROM personas WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  if (!r.meta.changes) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: true });
}

// جدول مسیرها: "METHOD /api/path" -> هندلر. مسیرهای بعدی اینجا اضافه می‌شن.
const routes = {
  "GET /api/ping": async (request, env, user) => json({ ok: true, user_id: user.id }),
  "GET /api/profile": getProfile,
  "PUT /api/profile": putProfile,
  "GET /api/settings": getSettings,
  "PUT /api/settings": putSettings,
  "GET /api/personas": getPersonas,
  "POST /api/personas": postPersona,
  "PUT /api/personas": putPersonaOld,
  "DELETE /api/personas": deletePersona,
  ...personaRoutes,
  ...mailRoutes,
  ...githubRoutes,
  ...linkedRoutes,
  ...activityRoutes,
};

export async function handleApi(request, env, url) {
  if (!env.DB) return json({ ok: false, error: "db_not_configured" }, 500);
  try {
    const user = await requireUser(request, env);
    if (!user) return json({ ok: false, error: "unauthorized" }, 401);
    await ensureApiSchema(env);
    const handler = routes[`${request.method} ${url.pathname}`];
    if (!handler) return json({ ok: false, error: "not_found" }, 404);
    return await handler(request, env, user);
  } catch {
    return json({ ok: false, error: "server_error" }, 500);
  }
}
