// S&B Tracker 1.7.13: push владельцу о завтрашнем заказе вечером
// накануне (Сергей, 2026-12-26: «И пуш уведомление должно приходить»).
//
// Деплоится в Netlify Functions сайта sb-ts.de рядом с lead.js и
// helper-reminder.js — там уже настроены SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, VAPID-ключи и зависимость web-push.
// Расписание: 17:00 UTC = 18:00 зимой / 19:00 летом в Europe/Berlin.
// Scheduled functions Netlify запускает только на production-деплое
// сайта sb-ts.de; до этого деплоя функция не работает.
//
// Одно уведомление на заказ в день накануне: claim-строка в
// order_push_log (lead_id, push_date) вставляется до отправки,
// повторный запуск дубль не шлёт. Тап открывает карточку заказа
// (https://app.sb-ts.de/?lead=<id>). Только push + колокольчик,
// без email.
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(
    "mailto:balytskyiserhii@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);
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

// Дата завтра в Europe/Berlin независимо от часового пояса сервера.
function berlinTomorrow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const d = new Date(Date.UTC(get("year"), get("month") - 1, get("day") + 1));
  return d.toISOString().slice(0, 10);
}
function berlinToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}
function fmtDay(iso) {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

exports.config = { schedule: "0 17 * * *" };

exports.handler = async () => {
  if (!SUPABASE_URL || !SERVICE_KEY || !VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.error("tomorrow-order-push: push not configured");
    return { statusCode: 500, body: "push not configured" };
  }
  const tomorrow = berlinTomorrow();
  const today = berlinToday();
  const res = await sbFetch(
    "leads?job_date=eq." + tomorrow +
    "&status=in.(booked,done)" +
    "&select=id,tenant_id,name,service,job_time,from_addr,to_addr" +
    "&order=job_time.asc&limit=200");
  const orders = await res.json().catch(() => []);
  if (!Array.isArray(orders)) {
    console.error("tomorrow-order-push: leads read failed", res.status);
    return { statusCode: 502, body: "leads read failed" };
  }
  let sentOrders = 0;
  for (const lead of orders) {
    // Claim до отправки: уникальность (lead_id, push_date) в базе —
    // повторный запуск/передеплой второй push по заказу не шлёт.
    const claim = await sbFetch("order_push_log", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify({ lead_id: lead.id, push_date: today }),
    });
    const claimed = await claim.json().catch(() => []);
    if (!claim.ok || !Array.isArray(claimed) || !claimed.length) continue;

    const title = "Завтра " + fmtDay(tomorrow) +
      (lead.job_time ? " в " + lead.job_time : "") + " — заказ";
    const body = [lead.name, lead.service,
      [lead.from_addr, lead.to_addr].filter(Boolean).join(" → ")]
      .filter(Boolean).join(" · ").slice(0, 300);

    await sbFetch("notifications", {
      method: "POST",
      body: JSON.stringify({
        tenant_id: lead.tenant_id,
        type: "tomorrow_order",
        title,
        body,
        lead_id: lead.id,
      }),
    }).catch(() => {});

    const subsRes = await sbFetch(
      "push_subscriptions?tenant_id=eq." + lead.tenant_id +
      "&helper_id=is.null&select=*");
    const subs = await subsRes.json().catch(() => []);
    if (!Array.isArray(subs)) continue;
    const payload = JSON.stringify({
      title,
      body,
      url: "https://app.sb-ts.de/?lead=" + lead.id,
    });
    let sent = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload);
        sent += 1;
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await sbFetch("push_subscriptions?id=eq." + sub.id,
            { method: "DELETE" }).catch(() => {});
        }
      }
    }
    if (sent) sentOrders += 1;
  }
  return {
    statusCode: 200,
    body: JSON.stringify({ ok: true, tomorrow, orders: orders.length,
                           pushed: sentOrders }),
  };
};
