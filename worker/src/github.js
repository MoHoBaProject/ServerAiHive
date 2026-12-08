// Per-user GitHub link: /api/github
// The token is stored encrypted (AES-GCM). The key comes from the Worker secret GH_KEY.

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export const GITHUB_SCHEMA = `CREATE TABLE IF NOT EXISTS github_links (
  user_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  iv TEXT NOT NULL,
  token TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function aesKey(env) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.GH_KEY));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// The user id is bound to the ciphertext, so a row cannot be moved to another user
const aad = (userId) => new TextEncoder().encode(String(userId));

// The user's own token, or null when GitHub is not connected
export async function userToken(env, user) {
  if (!env.GH_KEY) return null;
  const row = await env.DB.prepare("SELECT iv, token FROM github_links WHERE user_id = ?").bind(user.id).first();
  if (!row) return null;
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64(row.iv), additionalData: aad(user.id) },
    await aesKey(env),
    fromB64(row.token)
  );
  return new TextDecoder().decode(plain);
}

async function getLink(request, env, user) {
  const row = await env.DB.prepare("SELECT login FROM github_links WHERE user_id = ?").bind(user.id).first();
  return json({ ok: true, connected: !!row, login: row ? row.login : "" });
}

// body: {token}
async function putLink(request, env, user) {
  if (!env.GH_KEY) return json({ ok: false, error: "github_not_configured" }, 500);
  let body = null;
  try {
    body = await request.json();
  } catch {}
  const token = body && typeof body.token === "string" ? body.token.trim() : "";
  if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) return json({ ok: false, error: "bad_token" }, 400);

  const res = await fetch("https://api.github.com/user", {
    headers: { authorization: `Bearer ${token}`, "user-agent": "AiHive", accept: "application/vnd.github+json" },
  });
  if (res.status === 401) return json({ ok: false, error: "bad_token" }, 400);
  if (!res.ok) return json({ ok: false, error: "github_error" }, 502);
  const { login } = await res.json();

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(user.id) },
    await aesKey(env),
    new TextEncoder().encode(token)
  );
  await env.DB.prepare(
    `INSERT INTO github_links (user_id, login, iv, token, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       login = excluded.login, iv = excluded.iv, token = excluded.token, updated_at = excluded.updated_at`
  )
    .bind(user.id, login, toB64(iv), toB64(secret), Math.floor(Date.now() / 1000))
    .run();
  return json({ ok: true, connected: true, login });
}

async function deleteLink(request, env, user) {
  await env.DB.prepare("DELETE FROM github_links WHERE user_id = ?").bind(user.id).run();
  return json({ ok: true, connected: false, login: "" });
}

export const githubRoutes = {
  "GET /api/github": getLink,
  "PUT /api/github": putLink,
  "DELETE /api/github": deleteLink,
};
