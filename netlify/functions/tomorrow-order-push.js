// S&B Tracker 1.7.13/1.7.15: push о завтрашнем заказе вечером
// накануне (Сергей, 2026-12-26: «И пуш уведомление должно приходить»;
// 16:55: «Вовке напоминание будет приходить? За день до заказа?
// И цену он не должен видеть, никто не должен видеть кроме меня»).
// Владелец получает напоминание с ценой клиента, подтвердившие
// помощники/субподрядчики — без цены клиента и без прибыли:
// только дата, время, услуга и адреса. Приглашённый, ещё не
// подтвердивший, напоминание не получает.
//
// Деплоится в Netlify Functions сайта sb-ts.de рядом с lead.js и
// helper-reminder.js — там уже настроены SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, VAPID-ключи и зависимость web-push.
// Расписание: 17:00 UTC = 18:00 зимой / 19:00 летом в Europe/Berlin,
// задаётся ТОЛЬКО в netlify.toml сайта sb-ts.de:
//   [functions."tomorrow-order-push"]
//     schedule = "0 17 * * *"
// (шаблон — monitor-function/site-netlify.toml, слить с существующим
// netlify.toml сайта, если он есть). Inline `exports.config` в этой
// legacy CommonJS-функции НЕ используется: документация Netlify
// описывает inline-конфиг только для нового формата
// (export default + export const config), и 2026-12-26 вечерний
// запуск с exports.config не состоялся — расписание, по всей
// видимости, не зарегистрировалось. netlify.toml работает для
// любого формата функции. Scheduled functions Netlify запускает
// только на production-деплое сайта sb-ts.de.
//
// Одно уведомление на человека на заказ в день накануне:
// владелец — claim в order_push_log (lead_id, push_date),
// помощник — claim в order_push_recipient_log
// (lead_id, push_date, tenant_id), миграция
// 2026-12-26-tomorrow-push-helpers.sql. Таблицы журнала ещё нет —
// функция не падает, шлёт без claim (дубль возможен только при
// повторном запуске в тот же вечер). Тап открывает карточку
// заказа (https://app.sb-ts.de/?lead=<id>). Push + колокольчик
// всегда: нет push-подписки — колокольчик всё равно. Без email.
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

// Получатели-помощники: подтвердившие исполнители заказа.
// lead_assignments status='assigned' (фирма/частное лицо приняло),
// смены сотрудника response_status='accepted' или null (старые
// смены до согласия). Pending/declined/removed — не получают.
function helperRecipients(lead, assignments, shifts, helpersById) {
  const out = new Map();
  for (const a of assignments || []) {
    if (a.status !== "assigned" || a.active === false) continue;
    const tid = a.assignee_tenant_id;
    if (!tid || tid === lead.tenant_id) continue;
    if (!out.has(tid)) out.set(tid, { tenant_id: tid, helper_ids: [] });
  }
  for (const sh of shifts || []) {
    if (sh.response_status && sh.response_status !== "accepted") continue;
    const h = (helpersById || {})[sh.helper_id];
    const tid = h && h.member_tenant_id;
    if (!tid || tid === lead.tenant_id) continue;
    if (!out.has(tid)) out.set(tid, { tenant_id: tid, helper_ids: [] });
    if (sh.helper_id && !out.get(tid).helper_ids.includes(sh.helper_id)) {
      out.get(tid).helper_ids.push(sh.helper_id);
    }
  }
  return [...out.values()];
}
function ownerBody(lead) {
  return [lead.name, lead.service,
    [lead.from_addr, lead.to_addr].filter(Boolean).join(" → "),
    lead.price ? "Цена: " + lead.price : ""]
    .filter(Boolean).join(" · ").slice(0, 300);
}
function helperBody(lead) {
  // Без цены клиента, без прибыли, без имени клиента.
  return [lead.service || "Заказ",
    lead.from_addr ? "адрес A: " + lead.from_addr : "",
    lead.to_addr ? "адрес B: " + lead.to_addr : ""]
    .filter(Boolean).join(" · ").slice(0, 300);
}
async function claim(table, row) {
  const res = await sbFetch(table, {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify(row),
  }).catch(() => null);
  if (!res) {
    console.error("tomorrow-order-push: claim request failed", table);
    return true; // сеть/таблица недоступна: не теряем напоминание
  }
  const rows = await res.json().catch(() => []);
  if (!res.ok) {
    console.error("tomorrow-order-push: claim rejected", table,
      res.status, "(migration missing? sending without journal)");
    return true; // миграции ещё нет: шлём без журнала
  }
  return Array.isArray(rows) && rows.length > 0;
}
const PUSH_CONFIGURED = Boolean(VAPID_PUBLIC && VAPID_PRIVATE);

async function notifyRecipient(lead, tenantId, helperIds, title, body, type) {
  const bell = await sbFetch("notifications", {
    method: "POST",
    body: JSON.stringify({
      tenant_id: tenantId, type, title, body, lead_id: lead.id,
      from_tenant: type === "tomorrow_order" ? null : lead.tenant_id,
    }),
  }).catch((e) => {
    console.error("tomorrow-order-push: bell insert failed",
      lead.id, tenantId, e && e.message);
    return null;
  });
  if (bell && !bell.ok) {
    console.error("tomorrow-order-push: bell insert rejected",
      lead.id, tenantId, bell.status);
  }
  if (!PUSH_CONFIGURED) {
    console.error("tomorrow-order-push: VAPID keys missing on site,",
      "bell only, lead", lead.id);
    return { sent: 0, failed: 0, subs: 0 };
  }
  const queries = [
    "push_subscriptions?tenant_id=eq." + tenantId + "&select=*",
  ];
  for (const hid of helperIds || []) {
    queries.push("push_subscriptions?helper_id=eq." + hid + "&select=*");
  }
  const subsByEndpoint = new Map();
  for (const q of queries) {
    const r = await sbFetch(q).catch(() => null);
    const rows = r ? await r.json().catch(() => []) : [];
    if (Array.isArray(rows)) {
      for (const sub of rows) subsByEndpoint.set(sub.endpoint, sub);
    }
  }
  const payload = JSON.stringify({
    title, body, url: "https://app.sb-ts.de/?lead=" + lead.id,
  });
  let sent = 0;
  let failed = 0;
  for (const sub of subsByEndpoint.values()) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload);
      sent += 1;
    } catch (e) {
      failed += 1;
      console.error("tomorrow-order-push: push send failed",
        lead.id, tenantId, e && e.statusCode,
        e && e.message ? String(e.message).slice(0, 200) : "");
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await sbFetch("push_subscriptions?id=eq." + sub.id,
          { method: "DELETE" }).catch(() => {});
      }
    }
  }
  if (!subsByEndpoint.size) {
    console.log("tomorrow-order-push: no push subscriptions for",
      tenantId, "lead", lead.id, "(bell written)");
  }
  return { sent, failed, subs: subsByEndpoint.size };
}

// Расписание — только netlify.toml сайта, см. шапку файла.
exports._test = { helperRecipients, ownerBody, helperBody };

exports.handler = async () => {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.error("tomorrow-order-push: SUPABASE_URL or",
      "SUPABASE_SERVICE_ROLE_KEY missing on site");
    return { statusCode: 500, body: "supabase not configured" };
  }
  if (!PUSH_CONFIGURED) {
    // Колокольчик всё равно пишем: напоминание не теряется молча.
    console.error("tomorrow-order-push: VAPID_PUBLIC_KEY or",
      "VAPID_PRIVATE_KEY missing on site, bell only");
  }
  const tomorrow = berlinTomorrow();
  const today = berlinToday();
  const res = await sbFetch(
    "leads?job_date=eq." + tomorrow +
    "&status=in.(booked,done)" +
    "&select=id,tenant_id,name,service,job_time,from_addr,to_addr,price" +
    "&order=job_time.asc&limit=200");
  const orders = await res.json().catch(() => []);
  if (!Array.isArray(orders)) {
    console.error("tomorrow-order-push: leads read failed", res.status);
    return { statusCode: 502, body: "leads read failed" };
  }
  console.log("tomorrow-order-push: run", today, "tomorrow", tomorrow,
    "orders", orders.length,
    orders.map((o) => o.id).join(","));
  let sentOrders = 0;
  let sentHelpers = 0;
  for (const lead of orders) {
    const title = "Завтра " + fmtDay(tomorrow) +
      (lead.job_time ? " в " + lead.job_time : "") + " — заказ";

    // Владелец: с ценой клиента, как в его карточке.
    if (await claim("order_push_log",
        { lead_id: lead.id, push_date: today })) {
      const r = await notifyRecipient(
        lead, lead.tenant_id, [], title, ownerBody(lead),
        "tomorrow_order");
      if (r.sent) sentOrders += 1;
      console.log("tomorrow-order-push: owner lead", lead.id,
        "subs", r.subs, "sent", r.sent, "failed", r.failed);
    } else {
      console.log("tomorrow-order-push: owner lead", lead.id,
        "already claimed for", today, "skipped");
    }

    // Подтвердившие помощники/субподрядчики: без цены клиента.
    const [assignRes, shiftRes] = await Promise.all([
      sbFetch("lead_assignments?lead_id=eq." + lead.id +
        "&status=eq.assigned&active=eq.true" +
        "&select=assignee_tenant_id,status,active").catch(() => null),
      sbFetch("helper_shifts?lead_id=eq." + lead.id +
        "&select=helper_id,response_status").catch(() => null),
    ]);
    const assignments = assignRes
      ? await assignRes.json().catch(() => []) : [];
    const shifts = shiftRes ? await shiftRes.json().catch(() => []) : [];
    let helpersById = {};
    const helperIds = (Array.isArray(shifts) ? shifts : [])
      .map((sh) => sh.helper_id).filter(Boolean);
    if (helperIds.length) {
      const hRes = await sbFetch(
        "helpers?id=in.(" + helperIds.join(",") + ")" +
        "&select=id,member_tenant_id").catch(() => null);
      const helpers = hRes ? await hRes.json().catch(() => []) : [];
      if (Array.isArray(helpers)) {
        helpersById = Object.fromEntries(
          helpers.map((h) => [h.id, h]));
      }
    }
    const recipients = helperRecipients(
      lead,
      Array.isArray(assignments) ? assignments : [],
      Array.isArray(shifts) ? shifts : [],
      helpersById);
    for (const r of recipients) {
      if (!(await claim("order_push_recipient_log", {
        lead_id: lead.id, push_date: today, tenant_id: r.tenant_id,
      }))) {
        console.log("tomorrow-order-push: helper lead", lead.id,
          r.tenant_id, "already claimed for", today, "skipped");
        continue;
      }
      const res2 = await notifyRecipient(
        lead, r.tenant_id, r.helper_ids, title, helperBody(lead),
        "tomorrow_order_helper");
      console.log("tomorrow-order-push: helper lead", lead.id,
        r.tenant_id, "subs", res2.subs, "sent", res2.sent,
        "failed", res2.failed);
      sentHelpers += 1;
    }
  }
  console.log("tomorrow-order-push: done orders", orders.length,
    "owner pushed", sentOrders, "helpers notified", sentHelpers);
  return {
    statusCode: 200,
    body: JSON.stringify({ ok: true, tomorrow, orders: orders.length,
                           pushed: sentOrders, helpers: sentHelpers }),
  };
};
