// S&B Tracker: push-напоминание помощнику о завтрашнем заказе (2026-12-16)
// Деплоится в Netlify Functions сайта sb-ts.de рядом с lead.js, потому что
// там уже настроены SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY и VAPID-ключи.
// Запрос обязан нести access_token владельца трекера: функция проверяет
// пользователя и его тенант, чужому помощнику push не отправить.
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails("mailto:balytskyiserhii@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);
}

async function sbFetch(path, opts = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
}

async function ownerTenant(accessToken, tenantSlug) {
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) return null;
  const user = await userRes.json().catch(() => null);
  if (!user || !user.id) return null;

  const profRes = await sbFetch(
    `profiles?id=eq.${encodeURIComponent(user.id)}&select=tenant_id,active,tenants(slug,active)`
  );
  const profiles = await profRes.json().catch(() => []);
  const profile = Array.isArray(profiles) ? profiles[0] : null;
  if (!profile || profile.active === false) return null;
  const tenant = profile.tenants || {};
  if (tenant.active === false) return null;
  if (tenantSlug && tenant.slug !== tenantSlug) return null;
  return profile.tenant_id;
}

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "https://app.sb-ts.de",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
  const reply = (statusCode, body) => ({
    statusCode, headers, body: JSON.stringify(body),
  });
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "method" });
  if (!SUPABASE_URL || !SERVICE_KEY || !VAPID_PUBLIC || !VAPID_PRIVATE) {
    return reply(500, { ok: false, error: "push not configured" });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return reply(400, { ok: false, error: "bad json" });
  }
  const auth = String(event.headers.authorization || event.headers.Authorization || "");
  const accessToken = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const helperId = String(body.helper_id || "");
  if (!accessToken || !/^[0-9a-f-]{36}$/i.test(helperId)) {
    return reply(401, { ok: false, error: "unauthorized" });
  }

  try {
    const tenantId = await ownerTenant(
      accessToken, String(body.tenant_slug || "").trim().toLowerCase()
    );
    if (!tenantId) return reply(403, { ok: false, error: "forbidden" });

    // Помощник обязан принадлежать тенанту владельца.
    const helperRes = await sbFetch(
      `helpers?id=eq.${encodeURIComponent(helperId)}&tenant_id=eq.${tenantId}&select=id,name,active`
    );
    const helpers = await helperRes.json().catch(() => []);
    if (!Array.isArray(helpers) || !helpers[0] || helpers[0].active === false) {
      return reply(404, { ok: false, error: "helper not found" });
    }

    const subsRes = await sbFetch(
      `push_subscriptions?tenant_id=eq.${tenantId}&helper_id=eq.${encodeURIComponent(helperId)}&select=*`
    );
    const subs = await subsRes.json().catch(() => []);
    if (!Array.isArray(subs) || !subs.length) {
      return reply(200, { ok: true, sent: 0 });
    }

    const payload = JSON.stringify({
      title: String(body.title || "Завтра заказ").slice(0, 120),
      body: String(body.body || "Откройте личный кабинет для деталей").slice(0, 300),
      url: "https://app.sb-ts.de/helper.html",
    });
    let sent = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload
        );
        sent += 1;
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await sbFetch(`push_subscriptions?id=eq.${sub.id}`, { method: "DELETE" })
            .catch(() => {});
        }
      }
    }
    return reply(200, { ok: true, sent });
  } catch (e) {
    console.error("helper-reminder error", e && e.message);
    return reply(500, { ok: false, error: "server" });
  }
};
