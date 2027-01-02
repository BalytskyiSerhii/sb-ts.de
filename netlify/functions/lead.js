// S&B auto-leads: receives website calculator/chat inquiries, stores them in Supabase,
// sends web-push notifications (email duplicates of leads are OFF by default,
// decision 2026-12-16). Runs as a Netlify Function on sb-ts.de.
const webpush = require("web-push");
const crypto = require("crypto");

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

function escHtml(v){return String(v==null?"":v).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
async function sendEmail(lead, toEmails) {
  if (!EMAIL_LEAD_NOTIFICATIONS || !RESEND_KEY) return; // см. флаг выше
  const subject = `Новый лид: ${lead.service || "Заявка"}${lead.price ? " · " + lead.price : ""}`;
  const lines = [
    `<b>Услуга:</b> ${escHtml(lead.service || "—")}`,
    lead.from_addr ? `<b>Маршрут:</b> ${escHtml(lead.from_addr)}${lead.to_addr ? " → " + escHtml(lead.to_addr) : ""}` : "",
    lead.price ? `<b>Оценка:</b> ${escHtml(lead.price)}` : "",
    lead.phone ? `<b>Телефон:</b> ${escHtml(lead.phone)}` : "",
    lead.note ? `<b>Детали:</b> ${escHtml(lead.note)}` : "",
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
  const res = await sbFetch(`push_subscriptions?tenant_id=eq.${tenantId}&helper_id=is.null&select=*`);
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


// Push владельцу о запросе Lohnabrechnung из кабинета помощника.
// Авторизация — токен кабинета: проверяем SHA-256 хэш, срок и сам запрос
// в базе, иначе любой мог спамить push владельцу.
async function handleHelperPayslipNotify(body, headers) {
  const helperToken = String(body.helper_token || "").trim();
  const requestId = String(body.request_id || "").trim();
  if (helperToken.length < 32 || helperToken.length > 512 ||
      !/^[0-9a-f-]{36}$/i.test(requestId)) {
    return { statusCode: 401, headers, body: "{}" };
  }
  const hash = crypto.createHash("sha256").update(helperToken, "utf8").digest("hex");
  const nowIso = new Date().toISOString();
  const tokRes = await sbFetch(
    `helper_access_tokens?token_hash=eq.${hash}&revoked_at=is.null` +
    `&expires_at=gt.${encodeURIComponent(nowIso)}&select=tenant_id,helper_id&limit=1`);
  const tokRows = await tokRes.json().catch(() => []);
  const access = Array.isArray(tokRows) ? tokRows[0] : null;
  if (!access) return { statusCode: 401, headers, body: "{}" };
  const reqRes = await sbFetch(
    `helper_payslip_requests?id=eq.${encodeURIComponent(requestId)}` +
    `&tenant_id=eq.${encodeURIComponent(access.tenant_id)}` +
    `&helper_id=eq.${encodeURIComponent(access.helper_id)}` +
    `&status=eq.pending&select=id,period_month,note,requested_at&limit=1`);
  const reqRows = await reqRes.json().catch(() => []);
  const req = Array.isArray(reqRows) ? reqRows[0] : null;
  if (!req) return { statusCode: 404, headers, body: "{}" };
  const helperRes = await sbFetch(
    `helpers?id=eq.${encodeURIComponent(access.helper_id)}` +
    `&tenant_id=eq.${encodeURIComponent(access.tenant_id)}&select=name&limit=1`);
  const helperRows = await helperRes.json().catch(() => []);
  const helperName = (Array.isArray(helperRows) && helperRows[0] && helperRows[0].name) || "Помощник";
  const period = String(req.period_month || "").slice(0, 7);
  await sendPush(access.tenant_id, {
    service: "Запрос выписки по зарплате",
    from_addr: `${helperName} · Lohnabrechnung за ${period}`,
    price: null,
  });
  return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
}

// Предложение клиенту на email прямо из трекера (Сергей 2026-12-31):
// письмо через тот же Resend, что автопочта лидов, PDF Angebot
// вложен файлом, в тексте краткое вступление и ссылка на подпись.
// Только для вошедшего пользователя трекера и только своей фирмы:
// токен проверяем через Supabase Auth, профиль должен принадлежать
// тенанту из slug — иначе любой мог слать письма от чужой фирмы.
async function handleOfferEmail(body, headers) {
  const token = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const to = String(body.to || "").trim().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: "bad_email" }) };
  }
  if (!RESEND_KEY) {
    return { statusCode: 503, headers, body: JSON.stringify({ ok: false, error: "resend_not_configured" }) };
  }
  const slug = typeof body.tenant_slug === "string" ? body.tenant_slug.trim().toLowerCase().slice(0, 60) : "";
  const tenant = await getTenant(slug);
  if (!tenant) return { statusCode: 404, headers, body: JSON.stringify({ ok: false, error: "tenant_not_found" }) };
  let authed = false;
  if (token) {
    try {
      const ur = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` },
      });
      const user = ur.ok ? await ur.json().catch(() => null) : null;
      if (user && user.id) {
        const pr = await sbFetch(`profiles?id=eq.${encodeURIComponent(user.id)}&tenant_id=eq.${tenant.id}&active=eq.true&select=id`);
        const rows = await pr.json().catch(() => []);
        authed = Array.isArray(rows) && rows.length > 0;
      }
    } catch (e) {}
  }
  if (!authed) return { statusCode: 401, headers, body: JSON.stringify({ ok: false, error: "unauthorized" }) };
  const pdfBase64 = String(body.pdf_base64 || "");
  // PDF предложения — единицы КБ; 5 МБ base64 с запасом, больше не шлём.
  if (!pdfBase64 || pdfBase64.length > 5 * 1024 * 1024 ||
      !/^[A-Za-z0-9+/=\s]+$/.test(pdfBase64)) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: "bad_pdf" }) };
  }
  const firm = String(body.firm_name || tenant.name || "S&B Tracker")
    .replace(/[<>"\r\n]/g, "").slice(0, 80) || "S&B Tracker";
  const replyTo = String(body.reply_to || "").trim().slice(0, 200);
  const text = String(body.text || "").slice(0, 4000);
  const payload = {
    from: `${firm} <leads@sb-ts.de>`,
    to: [to],
    subject: String(body.subject || "Angebot").slice(0, 200),
    text,
    html: escHtml(text).replace(/\n/g, "<br>"),
    attachments: [{
      filename: String(body.pdf_name || "Angebot.pdf")
        .replace(/[^\w.\- ]+/g, "").slice(0, 100) || "Angebot.pdf",
      content: pdfBase64,
    }],
  };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(replyTo)) payload.reply_to = replyTo;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    console.error("offer email resend failed", res.status,
      (await res.text()).slice(0, 300));
    return { statusCode: 502, headers, body: JSON.stringify({ ok: false, error: "resend_failed" }) };
  }
  return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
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
  const kind = body.kind === "chat" ? "chat" : body.kind === "callback" ? "callback" : body.kind === "form" ? "form" : body.kind === "notify" ? "notify" : body.kind === "helper_payslip_notify" ? "helper_payslip_notify" : body.kind === "offer_email" ? "offer_email" : "calculator";
  const tenantSlug = typeof body.tenant_slug === "string" ? body.tenant_slug.trim().toLowerCase().slice(0, 60) : "";
  const summary = String(body.summary || "").slice(0, 600);
  if (kind === "helper_payslip_notify") {
    try { return await handleHelperPayslipNotify(body, headers); }
    catch (e) {
      console.error("helper payslip notify error", e && e.message);
      return { statusCode: 500, headers, body: "{}" };
    }
  }
  if (kind === "offer_email") {
    try { return await handleOfferEmail(body, headers); }
    catch (e) {
      console.error("offer email error", e && e.message);
      return { statusCode: 500, headers, body: JSON.stringify({ ok: false, error: "server" }) };
    }
  }
  if (!summary) return { statusCode: 400, headers, body: "{}" };

  try {
    const tenant = await getTenant(tenantSlug);
    const tenantId = tenant ? tenant.id : null;
    // BUG-16: несуществующий slug публичной формы — чистая 404, не 500.
    if (!tenantId) { return { statusCode: 404, headers, body: JSON.stringify({ ok: false, error: "tenant_not_found" }) }; }
    if (kind === "notify") {
      // Push-уведомление партнёру — только для вошедшего пользователя трекера,
      // иначе любой мог спамить push любому тенанту по slug.
      const token = typeof body.access_token === "string" ? body.access_token : "";
      let authed = false;
      if (token) {
        try {
          const ur = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` },
          });
          const user = ur.ok ? await ur.json().catch(() => null) : null;
          if (user && user.id) {
            const pr = await sbFetch(`profiles?id=eq.${encodeURIComponent(user.id)}&active=eq.true&select=id`);
            const rows = await pr.json().catch(() => []);
            authed = Array.isArray(rows) && rows.length > 0;
          }
        } catch (e) {}
      }
      if (!authed) return { statusCode: 401, headers, body: "{}" };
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
      source_url: typeof body.page_url === "string" && /^https:\/\//i.test(body.page_url) ? body.page_url.slice(0, 300) : null,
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
