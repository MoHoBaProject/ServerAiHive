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

// text -> base64 of its UTF-8 bytes (in chunks, so big files do not overflow the call stack)
function utf8ToB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function aesKey(env) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.GH_KEY));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// The user id is bound to the ciphertext, so a row cannot be moved to another user
const aad = (userId) => new TextEncoder().encode(String(userId));

// The user's own token, or null when GitHub is not connected
async function userToken(env, user) {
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

const github = (token, path) =>
  fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, "user-agent": "AiHive", accept: "application/vnd.github+json" },
  });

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

  const res = await github(token, "/user");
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

// Calls GitHub with the user's token and turns errors into our error codes
async function asUser(env, user, path) {
  const token = await userToken(env, user);
  if (!token) return { error: json({ ok: false, error: "github_not_connected" }, 400) };
  const res = await github(token, path);
  if (res.status === 401) return { error: json({ ok: false, error: "bad_token" }, 400) };
  if (res.status === 404) return { error: json({ ok: false, error: "not_found" }, 404) };
  if (!res.ok) return { error: json({ ok: false, error: "github_error" }, 502) };
  return { data: await res.json() };
}

const goodRepo = (repo) => /^[\w-]+\/[\w.-]+$/.test(repo) && !repo.endsWith("/..") && !repo.endsWith("/.");

// GET /api/github/repos
async function getRepos(request, env, user) {
  const { data, error } = await asUser(env, user, "/user/repos?per_page=100&sort=pushed");
  if (error) return error;
  return json({ ok: true, repos: data.map((r) => ({ name: r.full_name, private: r.private })) });
}

// GET /api/github/files?repo=owner/name&path=dir
async function getFiles(request, env, user) {
  const query = new URL(request.url).searchParams;
  const repo = query.get("repo") || "";
  const parts = (query.get("path") || "").split("/").filter(Boolean);
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || repo.endsWith("/..") || repo.endsWith("/.") || parts.some((p) => p === "." || p === ".."))
    return json({ ok: false, error: "bad_path" }, 400);

  const { data, error } = await asUser(env, user, `/repos/${repo}/contents/${parts.map(encodeURIComponent).join("/")}`);
  if (error) return error;
  if (!Array.isArray(data)) return json({ ok: false, error: "not_a_folder" }, 400);
  return json({ ok: true, files: data.map((f) => ({ name: f.name, path: f.path, dir: f.type === "dir", size: f.size })) });
}

// GET /api/github/file?repo=owner/name&path=TODO.md[&ref=branch]  -> {ok, text}  (one text file, up to 200 KB)
async function getFile(request, env, user) {
  const query = new URL(request.url).searchParams;
  const repo = query.get("repo") || "";
  const ref = query.get("ref") || "";
  const parts = (query.get("path") || "").split("/").filter(Boolean);
  if (
    !/^[\w-]+\/[\w.-]+$/.test(repo) ||
    repo.endsWith("/..") ||
    repo.endsWith("/.") ||
    !parts.length ||
    parts.some((p) => p === "." || p === "..") ||
    !/^[\w./-]{0,100}$/.test(ref)
  )
    return json({ ok: false, error: "bad_path" }, 400);

  const url = `/repos/${repo}/contents/${parts.map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`;
  const { data, error } = await asUser(env, user, url);
  if (error) return error;
  if (Array.isArray(data) || data.type !== "file" || typeof data.content !== "string") return json({ ok: false, error: "not_a_file" }, 400);
  if (data.size > 200000) return json({ ok: false, error: "file_too_big" }, 400);
  const bytes = Uint8Array.from(atob(data.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  return json({ ok: true, text: new TextDecoder().decode(bytes) });
}

// GET /api/github/branches?repo=owner/name  -> {ok, default, branches: [name]}  (first 100 branches)
async function getBranches(request, env, user) {
  const repo = new URL(request.url).searchParams.get("repo") || "";
  if (!goodRepo(repo)) return json({ ok: false, error: "bad_path" }, 400);
  const info = await asUser(env, user, `/repos/${repo}`);
  if (info.error) return info.error;
  const list = await asUser(env, user, `/repos/${repo}/branches?per_page=100`);
  if (list.error) return list.error;
  return json({
    ok: true,
    default: typeof info.data.default_branch === "string" ? info.data.default_branch : "",
    branches: list.data.map((b) => b.name),
  });
}

// GET /api/github/tree?repo=owner/name&ref=branch  -> {ok, truncated, tree: [{path, sha, size}]}  (files only, whole repo)
async function getTree(request, env, user) {
  const query = new URL(request.url).searchParams;
  const repo = query.get("repo") || "";
  const ref = query.get("ref") || "";
  if (!goodRepo(repo) || !/^[\w./-]{1,100}$/.test(ref)) return json({ ok: false, error: "bad_path" }, 400);
  const { data, error } = await asUser(env, user, `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  if (error) return error;
  const tree = (Array.isArray(data.tree) ? data.tree : [])
    .filter((t) => t.type === "blob")
    .map((t) => ({ path: t.path, sha: t.sha, size: t.size || 0 }));
  return json({ ok: true, truncated: !!data.truncated, tree });
}

// POST /api/github/push  body: {repo, branch, path, content, message, sha?}  -> {ok, sha}
// One commit for one text file. `sha` = the blob sha of the file that is replaced (leave it out for a new file).
async function postPush(request, env, user) {
  let body = null;
  try {
    body = await request.json();
  } catch {}
  const text = (k) => (body && typeof body[k] === "string" ? body[k] : "");
  const repo = text("repo");
  const branch = text("branch");
  const filePath = text("path");
  const message = text("message").trim();
  const sha = text("sha");
  const content = body && typeof body.content === "string" ? body.content : null;
  const parts = filePath.split("/");
  if (
    !goodRepo(repo) ||
    !/^[\w./-]{1,100}$/.test(branch) ||
    !filePath ||
    parts.some((p) => !p || p === "." || p === "..") ||
    content === null ||
    content.length > 1000000 ||
    !message ||
    message.length > 300 ||
    (sha && !/^[0-9a-f]{40}$/.test(sha))
  )
    return json({ ok: false, error: "bad_input" }, 400);

  const token = await userToken(env, user);
  if (!token) return json({ ok: false, error: "github_not_connected" }, 400);
  const payload = { message, content: utf8ToB64(content), branch };
  if (sha) payload.sha = sha;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${parts.map(encodeURIComponent).join("/")}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "user-agent": "AiHive",
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (res.status === 401) return json({ ok: false, error: "bad_token" }, 400);
  if (res.status === 403) return json({ ok: false, error: "forbidden" }, 403);
  if (res.status === 404) return json({ ok: false, error: "not_found" }, 404);
  if (res.status === 409 || res.status === 422) return json({ ok: false, error: "conflict" }, 409);
  if (!res.ok) return json({ ok: false, error: "github_error" }, 502);
  const data = await res.json();
  return json({ ok: true, sha: data && data.content && typeof data.content.sha === "string" ? data.content.sha : "" });
}

export const githubRoutes = {
  "GET /api/github": getLink,
  "PUT /api/github": putLink,
  "DELETE /api/github": deleteLink,
  "GET /api/github/repos": getRepos,
  "GET /api/github/files": getFiles,
  "GET /api/github/file": getFile,
  "GET /api/github/branches": getBranches,
  "GET /api/github/tree": getTree,
  "POST /api/github/push": postPush,
};
