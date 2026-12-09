// Email details per user: one email address and one "AI password" (not the app password): GET / PUT /api/mail
// Both are stored encrypted (AES-GCM) as one JSON text. The key comes from the Worker secret GH_KEY (the same secret as the GitHub token).
// The table has a user_id column, so deleting the account clears it too.

export const MAIL_SCHEMA = `CREATE TABLE IF NOT EXISTS email_details (
  user_id INTEGER PRIMARY KEY,
  iv TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

const MAX_EMAIL = 120;
const MAX_PASSWORD = 100;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function aesKey(env) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.GH_KEY));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// The user id is bound to the ciphertext, so a row cannot be moved to another user
const aad = (userId) => new TextEncoder().encode(`mail:${userId}`);

async function getMail(request, env, user) {
  const empty = json({ ok: true, email: "", password: "" });
  if (!env.GH_KEY) return empty;
  const row = await env.DB.prepare("SELECT iv, data FROM email_details WHERE user_id = ?").bind(user.id).first();
  if (!row) return empty;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(row.iv), additionalData: aad(user.id) },
      await aesKey(env),
      fromB64(row.data)
    );
    const v = JSON.parse(new TextDecoder().decode(plain));
    return json({ ok: true, email: String(v.email || ""), password: String(v.password || "") });
  } catch {
    return empty;
  }
}

// body: {email, password}  (both empty = clear)
// The email may be only the name part (for example aihive.vibemaster); the domain is added later when the account is created.
async function putMail(request, env, user) {
  if (!env.GH_KEY) return json({ ok: false, error: "key_not_configured" }, 500);
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const email = body && typeof body.email === "string" ? body.email.trim() : null;
  const password = body && typeof body.password === "string" ? body.password : null;
  if (email === null || password === null) return json({ ok: false, error: "bad_body" }, 400);
  if (email.length > MAX_EMAIL || /\s/.test(email)) return json({ ok: false, error: "bad_email" }, 400);
  if (password.length > MAX_PASSWORD) return json({ ok: false, error: "bad_password" }, 400);

  if (!email && !password) {
    await env.DB.prepare("DELETE FROM email_details WHERE user_id = ?").bind(user.id).run();
    return json({ ok: true });
  }

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(user.id) },
    await aesKey(env),
    new TextEncoder().encode(JSON.stringify({ email, password }))
  );
  await env.DB.prepare(
    `INSERT INTO email_details (user_id, iv, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET iv = excluded.iv, data = excluded.data, updated_at = excluded.updated_at`
  )
    .bind(user.id, toB64(iv), toB64(secret), Math.floor(Date.now() / 1000))
    .run();
  return json({ ok: true });
}

export const mailRoutes = {
  "GET /api/mail": getMail,
  "PUT /api/mail": putMail,
};
