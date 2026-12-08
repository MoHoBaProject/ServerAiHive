// Home activity per user: GET/POST/DELETE /api/activity
// Every query is limited to user.id. The table has a user_id column, so deleting the account removes it too.

export const ACTIVITY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS activity_user ON activity (user_id, id)`,
];

const MAX_KEEP = 50;
const MAX_SHOW = 30;
const MAX_TITLE = 80;
const MAX_REF = 200;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function getActivity(request, env, user) {
  const { results } = await env.DB.prepare(
    "SELECT id, kind, title, ref, created_at FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT ?"
  )
    .bind(user.id, MAX_SHOW)
    .all();
  return json({ ok: true, items: results });
}

// body: {kind, title, ref}
async function postActivity(request, env, user) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object") return json({ ok: false, error: "bad_json" }, 400);

  const kind = typeof body.kind === "string" ? body.kind.trim() : "";
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const ref = typeof body.ref === "string" ? body.ref.trim() : "";
  if (!/^[a-z_]{1,20}$/.test(kind)) return json({ ok: false, error: "bad_kind" }, 400);
  if (!title || title.length > MAX_TITLE) return json({ ok: false, error: "bad_title" }, 400);
  if (ref.length > MAX_REF) return json({ ok: false, error: "bad_ref" }, 400);

  const r = await env.DB.prepare("INSERT INTO activity (user_id, kind, title, ref, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(user.id, kind, title, ref, Math.floor(Date.now() / 1000))
    .run();

  // keep only the newest MAX_KEEP rows of this user
  await env.DB.prepare(
    "DELETE FROM activity WHERE user_id = ? AND id NOT IN (SELECT id FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT ?)"
  )
    .bind(user.id, user.id, MAX_KEEP)
    .run();

  return json({ ok: true, id: r.meta.last_row_id });
}

async function clearActivity(request, env, user) {
  await env.DB.prepare("DELETE FROM activity WHERE user_id = ?").bind(user.id).run();
  return json({ ok: true });
}

export const activityRoutes = {
  "GET /api/activity": getActivity,
  "POST /api/activity": postActivity,
  "DELETE /api/activity": clearActivity,
};
