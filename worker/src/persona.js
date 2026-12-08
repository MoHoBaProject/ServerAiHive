// One persona text per user (no name): GET / PUT /api/persona
// Every query is limited to user.id. The table has a user_id column, so deleting the account clears it too.

export const PERSONA_SCHEMA = `CREATE TABLE IF NOT EXISTS persona (
  user_id INTEGER PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

const MAX_TEXT = 8000;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// No row yet: use the newest text of the old persona list (table personas), so nobody loses a persona.
async function getPersona(request, env, user) {
  const row = await env.DB.prepare("SELECT content FROM persona WHERE user_id = ?").bind(user.id).first();
  if (row) return json({ ok: true, content: row.content });
  const old = await env.DB.prepare("SELECT content FROM personas WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
    .bind(user.id)
    .first();
  return json({ ok: true, content: old ? old.content : "" });
}

// body: {content}
async function putPersona(request, env, user) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  if (!body || typeof body.content !== "string") return json({ ok: false, error: "bad_content" }, 400);
  if (body.content.length > MAX_TEXT) return json({ ok: false, error: "bad_content" }, 400);

  await env.DB.prepare(
    `INSERT INTO persona (user_id, content, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
  )
    .bind(user.id, body.content, Math.floor(Date.now() / 1000))
    .run();
  return json({ ok: true, content: body.content });
}

export const personaRoutes = {
  "GET /api/persona": getPersona,
  "PUT /api/persona": putPersona,
};
