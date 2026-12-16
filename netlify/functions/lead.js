// S&B auto-leads: receives website calculator/chat inquiries, stores them in Supabase,
// sends web-push notifications (email duplicates of leads are OFF by default,
// decision 2026-12-16). Runs as a Netlify Function on sb-ts.de.
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TENANT_NAME = "S&B Transport & Service";
const NOTIFY_EMAIL = process.env.LEAD_NOTIFY_EMAIL || "balytskyiserhii@gmail.com";
const RESEND_KEY = process.env.RESEND_API_KEY;
// Email-дубли лидов отключены решением Сергея 2026-12-16: уведомления
// приходят только push-ом в приложение, почту не засыпаем. Чтобы вернуть
// письма о лидах, задайте в Netlify переменную EMAIL_LEAD_NOTIFICATIONS=true.
const EMAIL_LEAD_NOTIFICATIONS = process.env.EMAIL_LEAD_NOTIFICATIONS === "true";
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails("mailto:balytskyiserhii@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);
}

let tenantIdCache = null;

async function sbFetch(path, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  return res;
}

async function getTenant(slug) {
  const q = slug
    ? `tenants?slug=eq.${encodeURIComponent(slug)}&select=id,name,settings,active`
    : `tenants?name=eq.${encodeURIComponent(TENANT_NAME)}&select=id,name,settings,active`;
  const res = await sbFetch(q);
  const text = await res.text();
  let rows = null;
  try { rows = JSON.parse(text); } catch (e) {}
  if (rows && rows[0] && rows[0].active !== false) return rows[0];
  return null;
}
async function getNotifyEmails(tenantId) {
  try {
    const res = await sbFetch(`profiles?tenant_id=eq.${tenantId}&select=email`);
    const rows = await res.json();
    const emails = (Array.isArray(rows) ? rows : []).map(r => r.email).filter(Boolean).slice(0, 5);
    return emails.length ? emails : [NOTIFY_EMAIL];
  } catch { return [NOTIFY_EMAIL]; }
}

function cleanPhone(p) {
  if (!p || typeof p !== "string") return null;
  const digits = p.replace(/[^\d+]/g, "");
  return digits.length >= 6 && digits.length <= 20 ? digits : null;
}

async function alreadyRecent(tenantId, phone) {
  if (!phone) return false;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const res = await sbFetch(
    `leads?tenant_id=eq.${tenantId}&phone=eq.${encodeURIComponent(phone)}&created_at=gte.${since}&select=id`
  );
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function sendEmail(lead, toEmails) {
  if (!EMAIL_LEAD_NOTIFICATIONS || !RESEND_KEY) return; // см. флаг выше
  const subject = `Новый лид: ${lead.service || "Заявка"}${lead.price ? " · " + lead.price : ""}`;
  const lines = [
    `<b>Услуга:</b> ${lead.service || "—"}`,
    lead.from_addr ? `<b>Маршрут:</b> ${lead.from_addr}${lead.to_addr ? " → " + lead.to_addr : ""}` : "",
    lead.price ? `<b>Оценка:</b> ${lead.price}` : "",
    lead.phone ? `<b>Телефон:</b> ${lead.phone}` : "",
    lead.note ? `<b>Детали:</b> ${lead.note}` : "",
    `<br><a href="https://app.sb-ts.de">Открыть S&B Tracker</a>`,
  ].filter(Boolean);
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "S&B Tracker <leads@sb-ts.de>",
      to: (toEmails && toEmails.length ? toEmails : [NOTIFY_EMAIL]),
      subject,
      html: lines.join("<br>"),
    }),
  }).catch(() => {});
}

async function sendPush(tenantId, lead) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const res = await sbFetch(`push_subscriptions?tenant_id=eq.${tenantId}&select=*`);
  const subs = await res.json().catch(() => []);
  if (!Array.isArray(subs)) return;
  const payload = JSON.stringify({
    title: `Новый лид: ${lead.service || "Заявка с сайта"}`,
    body: [lead.from_addr, lead.price].filter(Boolean).join(" · ") || "Откройте трекер для деталей",
    url: "https://app.sb-ts.de",
  });
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        payload
      );
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await sbFetch(`push_subscriptions?id=eq.${s.id}`, { method: "DELETE" }).catch(() => {});
      }
    }
  }
}

exports.handler = async (event) => {
  const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: "{}" };
  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, headers, body: "{}" };
  }
  const kind = body.kind === "chat" ? "chat" : body.kind === "callback" ? "callback" : body.kind === "form" ? "form" : body.kind === "notify" ? "notify" : "calculator";
  const tenantSlug = typeof body.tenant_slug === "string" ? body.tenant_slug.trim().toLowerCase().slice(0, 60) : "";
  const summary = String(body.summary || "").slice(0, 600);
  if (!summary) return { statusCode: 400, headers, body: "{}" };

  try {
    console.log("env check", { url: !!SUPABASE_URL, key: !!SERVICE_KEY, keyLen: SERVICE_KEY ? SERVICE_KEY.length : 0, keyPrefix: SERVICE_KEY ? SERVICE_KEY.slice(0, 12) : null, resend: !!RESEND_KEY, vapid: !!(VAPID_PUBLIC && VAPID_PRIVATE) });
    const tenant = await getTenant(tenantSlug);
    const tenantId = tenant ? tenant.id : null;
    if (!tenantId) { console.error("tenant not found"); return { statusCode: 500, headers, body: "{}" }; }
    if (kind === "notify") {
      const nLead = { service: String(body.service || "Переданный лид").slice(0, 80), from_addr: body.from_addr ? String(body.from_addr).slice(0, 120) : null, to_addr: body.to_addr ? String(body.to_addr).slice(0, 120) : null, price: body.price ? String(body.price).slice(0, 80) : null, phone: cleanPhone(body.phone), note: summary };
      await Promise.allSettled([sendPush(tenantId, nLead), ...(EMAIL_LEAD_NOTIFICATIONS ? [sendEmail(nLead, await getNotifyEmails(tenantId))] : [])]);
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
    }
    const phone = cleanPhone(body.phone);
    if (await alreadyRecent(tenantId, phone)) {
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true, deduped: true }) };
    }
    const lead = {
      tenant_id: tenantId,
      name: String(body.name || "Заявка с сайта").slice(0, 80),
      phone,
      service: String(body.service || (kind === "chat" ? "Заявка из чата" : kind === "callback" ? "Обратный звонок" : "Заявка с калькулятора")).slice(0, 80),
      from_addr: body.from_addr ? String(body.from_addr).slice(0, 120) : null,
      to_addr: body.to_addr ? String(body.to_addr).slice(0, 120) : null,
      price: body.price ? String(body.price).slice(0, 80) : null,
      status: "new",
      source: kind === "chat" ? "ИИ-чат сайта" : kind === "callback" ? "Обратный звонок с сайта" : kind === "form" ? "Форма заявки" : "Калькулятор сайта",
      source_url: typeof body.page_url === "string" ? body.page_url.slice(0, 300) : null,
      note: summary,
    };
    const res = await sbFetch("leads", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(lead),
    });
    if (!res.ok) { console.error("insert failed", res.status, (await res.text()).slice(0, 300)); return { statusCode: 502, headers, body: "{}" }; }
    await Promise.allSettled([sendPush(tenantId, lead), ...(EMAIL_LEAD_NOTIFICATIONS ? [sendEmail(lead, await getNotifyEmails(tenantId))] : [])]);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  } catch (e) {
    console.error("lead handler error", e && e.message, e && e.stack);
    return { statusCode: 500, headers, body: "{}" };
  }
};
