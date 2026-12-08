// Linked Claude / ChatGPT accounts per user: /api/linked (name and status only, never a password)

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export const LINKED_SCHEMA = `CREATE TABLE IF NOT EXISTS linked_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

const MAX_ACCOUNTS = 100;
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function list(env, user) {
  const { results } = await env.DB.prepare("SELECT provider, name, status FROM linked_accounts WHERE user_id = ? ORDER BY id")
    .bind(user.id)
    .all();
  return json({ ok: true, accounts: results });
}

const getLinked = (request, env, user) => list(env, user);

// body: {accounts: [{provider, name, status}]} replaces the user's whole list
async function putLinked(request, env, user) {
  let body = null;
  try {
    body = await request.json();
  } catch {}
  const accounts = body && body.accounts;
  if (!Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) return json({ ok: false, error: "bad_accounts" }, 400);

  const now = Math.floor(Date.now() / 1000);
  const insert = env.DB.prepare(
    "INSERT INTO linked_accounts (user_id, provider, name, status, updated_at) VALUES (?, ?, ?, ?, ?)"
  );
  const rows = accounts
    .map((a) => [text(a?.provider, 20), text(a?.name, 80), text(a?.status, 20)])
    .filter(([, name]) => name)
    .map(([provider, name, status]) => insert.bind(user.id, provider, name, status, now));

  await env.DB.batch([env.DB.prepare("DELETE FROM linked_accounts WHERE user_id = ?").bind(user.id), ...rows]);
  return list(env, user);
}

export const linkedRoutes = {
  "GET /api/linked": getLinked,
  "PUT /api/linked": putLinked,
};
