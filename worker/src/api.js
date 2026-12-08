// مسیرهای داده‌ی شخصی AiHive:  /api/*
// همه‌ی مسیرها اول requireUser رو رد می‌کنن؛ بدون توکن معتبر جواب 401 می‌گیرن.
// هر هندلر (request, env, user) می‌گیره و فقط باید با user.id سراغ دیتابیس بره.

import { requireUser } from "./auth.js";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// جدول مسیرها: "METHOD /api/path" -> هندلر. مسیرهای بعدی (profile، personas، ...) اینجا اضافه می‌شن.
const routes = {
  "GET /api/ping": async (request, env, user) => json({ ok: true, user_id: user.id }),
};

export async function handleApi(request, env, url) {
  if (!env.DB) return json({ ok: false, error: "db_not_configured" }, 500);
  try {
    const user = await requireUser(request, env);
    if (!user) return json({ ok: false, error: "unauthorized" }, 401);
    const handler = routes[`${request.method} ${url.pathname}`];
    if (!handler) return json({ ok: false, error: "not_found" }, 404);
    return await handler(request, env, user);
  } catch {
    return json({ ok: false, error: "server_error" }, 500);
  }
}
