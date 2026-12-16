// S&B Tracker: онлайн-бронь даты с сайта (версия 1.3.0, 2026-12-16).
// GET  ?tenant_slug=sb-transport  -> только свободные слоты, без личных данных.
// POST {tenant_slug, job_date, job_time, name, phone, service, from_addr,
//       to_addr, note, consent, website(honeypot)}
//      -> лид со статусом booking_pending. Это НЕ подтверждённая бронь:
//         слот удерживается, подтверждает только владелец в трекере.
// Часы работы: Mo–Fr 14:00–20:00, Sa–So 08:00–20:00 (Europe/Berlin).
// Занятость считается по заказам booked/done/review_asked и уже
// ожидающим подтверждения броням, с длительностью и буфером из настроек.
"use strict";
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails("mailto:balytskyiserhii@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);
}

const ALLOWED_ORIGINS = [
  "https://sb-ts.de", "https://www.sb-ts.de", "https://app.sb-ts.de",
];
function corsHeaders(event) {
  const origin = (event.headers && (event.headers.origin || event.headers.Origin)) || "";
  return {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : "https://sb-ts.de",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  };
}
function reply(event, statusCode, obj) {
  return { statusCode, headers: corsHeaders(event), body: JSON.stringify(obj) };
}

async function sbFetch(path, opts) {
  opts = opts || {};
  return fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: opts.method || "GET",
    headers: Object.assign({
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
    }, opts.headers || {}),
    body: opts.body,
  });
}

async function getTenant(slug) {
  const res = await sbFetch(
    "tenants?slug=eq." + encodeURIComponent(slug) + "&select=id,name,settings,active");
  const rows = await res.json().catch(() => []);
  const t = Array.isArray(rows) && rows[0];
  return t && t.active !== false ? t : null;
}

function bookingCfg(tenant) {
  const b = (tenant.settings && tenant.settings.booking) || {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: b.enabled !== false,
    daysAhead: Math.round(num(b.days_ahead, 14, 1, 60)),
    durationHours: num(b.duration_hours, 3, 1, 10),
    bufferHours: num(b.buffer_hours, 1, 0, 4),
    minNoticeHours: num(b.min_notice_hours, 12, 0, 168),
    slotStepHours: num(b.slot_step_hours, 2, 1, 6),
  };
}

// Сегодня и текущее время именно в Europe/Berlin, а не в UTC сервера.
function berlinNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return {
    date: get("year") + "-" + get("month") + "-" + get("day"),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}
function addDays(iso, days) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function weekday(iso) { // 0=вс … 6=сб, дата календарная, TZ не влияет
  return new Date(iso + "T12:00:00Z").getUTCDay();
}
function workHours(iso) {
  const wd = weekday(iso);
  return (wd === 0 || wd === 6) ? { open: 8, close: 20 } : { open: 14, close: 20 };
}
function parseTime(t) {
  const m = String(t || "").match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function fmtTime(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2, "0") + ":" +
    String(minutes % 60).padStart(2, "0");
}

// Все старты дня по часам работы; последний старт так, чтобы работа
// успевала закончиться к закрытию.
function dayStarts(iso, cfg) {
  const h = workHours(iso);
  const starts = [];
  for (let t = h.open * 60; t + cfg.durationHours * 60 <= h.close * 60;
       t += cfg.slotStepHours * 60) {
    starts.push(t);
  }
  return starts;
}

// Слот свободен, если интервал [старт, старт+длительность+буфер) не
// пересекается с таким же интервалом существующего заказа/брони.
function slotFree(startMin, busy, cfg) {
  const span = (cfg.durationHours + cfg.bufferHours) * 60;
  return busy.every((b) => startMin + span <= b || b + span <= startMin);
}

async function busyByDate(tenantId, fromDate, toDate) {
  const res = await sbFetch(
    "leads?tenant_id=eq." + tenantId +
    "&job_date=gte." + fromDate + "&job_date=lte." + toDate +
    "&status=in.(booked,done,review_asked,booking_pending)" +
    "&select=job_date,job_time");
  const rows = await res.json().catch(() => []);
  const map = {};
  (Array.isArray(rows) ? rows : []).forEach((r) => {
    const mins = parseTime(r.job_time);
    if (mins === null) { // заказ без времени блокирует весь день
      map[r.job_date] = map[r.job_date] || [];
      for (let t = 0; t < 24 * 60; t += 30) map[r.job_date].push(t);
      return;
    }
    (map[r.job_date] = map[r.job_date] || []).push(mins);
  });
  return map;
}

async function availableSlots(tenant, cfg) {
  const now = berlinNow();
  const from = now.date;
  const to = addDays(from, cfg.daysAhead - 1);
  const busy = await busyByDate(tenant.id, from, to);
  const days = [];
  for (let i = 0; i < cfg.daysAhead; i++) {
    const date = addDays(from, i);
    const slots = dayStarts(date, cfg).filter((start) => {
      // Минимальное предупреждение: сегодня и ближайшие часы не отдаём.
      const noticeMin = i * 24 * 60 + start - now.minutes;
      if (noticeMin < cfg.minNoticeHours * 60) return false;
      return slotFree(start, busy[date] || [], cfg);
    }).map(fmtTime);
    days.push({ date, weekday: weekday(date), slots });
  }
  return days;
}

function cleanPhone(p) {
  const digits = String(p || "").replace(/[^\d+]/g, "");
  return digits.length >= 7 && digits.length <= 20 ? digits : null;
}
function cleanText(v, max) {
  const s = String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
}

// Цена считает код по ставкам тенанта, не модель и не клиент.
function estimatePrice(tenant, cfg, service) {
  const s = tenant.settings || {};
  const svc = String(service || "").toLowerCase();
  let rate = Number(s.rate_team2) || 100;
  if (/möbeltaxi|moebeltaxi/.test(svc)) rate = Number(s.rate_moebeltaxi) || 89;
  if (/3\s*(personen|чел)/.test(svc)) rate = Number(s.rate_team3) || 130;
  const hours = Math.max(cfg.durationHours, /möbeltaxi|moebeltaxi/.test(svc) ? 2 : 0);
  const mid = rate * hours;
  const round10 = (n) => Math.max(10, Math.round(n / 10) * 10);
  return round10(mid * 0.85) + "–" + round10(mid * 1.15) + " €";
}

function replyDrafts(lead, price) {
  const dateDe = lead.job_date.split("-").reverse().join(".");
  const de =
    "Hallo " + lead.name + ", vielen Dank für Ihre Terminanfrage bei " +
    "S&B Transport & Service! Ihr Wunschtermin: " + dateDe + " um " +
    lead.job_time + " Uhr (" + (lead.service || "Umzug") + "). " +
    "Unsere unverbindliche Schätzung: " + price + ". " +
    "Bitte senden Sie uns ein paar Fotos der Möbel per WhatsApp, dann " +
    "bestätigen wir den Termin und den verbindlichen Festpreis. " +
    "Viele Grüße, S&B Transport & Service";
  const ru =
    "Здравствуйте, " + lead.name + "! Спасибо за запрос термина в " +
    "S&B Transport & Service. Желаемая дата: " + dateDe + " в " +
    lead.job_time + " (" + (lead.service || "переезд") + "). " +
    "Наша предварительная оценка: " + price + ". Пришлите, пожалуйста, " +
    "несколько фото мебели в WhatsApp — тогда подтвердим термин и " +
    "окончательную фиксированную цену. С уважением, S&B Transport & Service";
  return { de, ru };
}

async function sendPush(tenantId, lead, price) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const res = await sbFetch("push_subscriptions?tenant_id=eq." + tenantId + "&select=*");
  const subs = await res.json().catch(() => []);
  if (!Array.isArray(subs)) return;
  const payload = JSON.stringify({
    title: "📅 Онлайн-бронь: " + lead.job_date + " " + lead.job_time,
    body: [lead.name, lead.service, price].filter(Boolean).join(" · ") +
      " — подтвердите в трекере",
    url: "https://app.sb-ts.de",
  });
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await sbFetch("push_subscriptions?id=eq." + s.id, { method: "DELETE" }).catch(() => {});
      }
    }
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders(event), body: "" };
  }
  if (!SUPABASE_URL || !SERVICE_KEY) return reply(event, 500, { ok: false, error: "server" });
  try {
    if (event.httpMethod === "GET") {
      const slug = String((event.queryStringParameters || {}).tenant_slug || "sb-transport")
        .trim().toLowerCase().slice(0, 60);
      const tenant = await getTenant(slug);
      if (!tenant) return reply(event, 404, { ok: false, error: "tenant_not_found" });
      const cfg = bookingCfg(tenant);
      if (!cfg.enabled) return reply(event, 200, { ok: true, enabled: false, days: [] });
      const days = await availableSlots(tenant, cfg);
      // Клиенту — только даты и свободное время. Имена, адреса и прочие
      // личные данные заказов в ответ не попадают принципиально.
      return reply(event, 200, {
        ok: true, enabled: true,
        hours: { weekday: "14:00–20:00", weekend: "08:00–20:00" },
        duration_hours: cfg.durationHours, days,
      });
    }
    if (event.httpMethod !== "POST") return reply(event, 405, { ok: false });

    let body;
    try { body = JSON.parse(event.body || "{}"); }
    catch (e) { return reply(event, 400, { ok: false, error: "bad_json" }); }
    if (body.website) return reply(event, 200, { ok: true }); // honeypot для ботов
    if (body.consent !== true) return reply(event, 400, { ok: false, error: "consent_required" });

    const slug = String(body.tenant_slug || "sb-transport").trim().toLowerCase().slice(0, 60);
    const tenant = await getTenant(slug);
    if (!tenant) return reply(event, 404, { ok: false, error: "tenant_not_found" });
    const cfg = bookingCfg(tenant);
    if (!cfg.enabled) return reply(event, 403, { ok: false, error: "booking_disabled" });

    const name = cleanText(body.name, 80);
    const phone = cleanPhone(body.phone);
    const jobDate = String(body.job_date || "");
    const jobTime = String(body.job_time || "");
    if (!name || !phone) return reply(event, 400, { ok: false, error: "name_phone_required" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(jobDate) || parseTime(jobTime) === null) {
      return reply(event, 400, { ok: false, error: "slot_required" });
    }

    // Повторная проверка слота на сервере: клиентский список мог устареть.
    const days = await availableSlots(tenant, cfg);
    const day = days.find((d) => d.date === jobDate);
    if (!day || !day.slots.includes(fmtTime(parseTime(jobTime)))) {
      return reply(event, 409, { ok: false, error: "slot_taken", days });
    }

    // Дедуп: тот же телефон на тот же слот второй раз не создаём.
    const dupRes = await sbFetch(
      "leads?tenant_id=eq." + tenant.id + "&phone=eq." + encodeURIComponent(phone) +
      "&job_date=eq." + jobDate + "&job_time=eq." + encodeURIComponent(fmtTime(parseTime(jobTime))) +
      "&status=neq.lost&select=id");
    const dups = await dupRes.json().catch(() => []);
    if (Array.isArray(dups) && dups.length) {
      return reply(event, 200, { ok: true, deduped: true, status: "booking_pending" });
    }

    const service = cleanText(body.service, 80) || "Umzug";
    const price = estimatePrice(tenant, cfg, service);
    const lead = {
      tenant_id: tenant.id,
      name, phone, service,
      from_addr: cleanText(body.from_addr, 160),
      to_addr: cleanText(body.to_addr, 160),
      job_date: jobDate,
      job_time: fmtTime(parseTime(jobTime)),
      status: "booking_pending",
      price,
      source: "📅 Онлайн-бронь сайта",
      source_url: typeof body.page_url === "string" && /^https:\/\//i.test(body.page_url)
        ? body.page_url.slice(0, 300) : null,
      note: cleanText(body.note, 600),
    };
    const drafts = replyDrafts(lead, price);
    const full = Object.assign({}, lead, {
      booking_status: "pending",
      booking_requested_at: new Date().toISOString(),
      recommended_price: price,
      reply_draft_de: drafts.de,
      reply_draft_ru: drafts.ru,
      auto_reply_status: "draft_ready",
    });
    let res = await sbFetch("leads", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(full),
    });
    if (!res.ok) {
      // Миграция 1.3.0 ещё не применена: бронь не теряем, пишем базовые поля.
      const errText = await res.text();
      if (!/booking_|recommended_price|reply_draft|auto_reply/.test(errText)) {
        console.error("booking insert failed", res.status, errText.slice(0, 300));
        return reply(event, 502, { ok: false, error: "insert_failed" });
      }
      res = await sbFetch("leads", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(lead),
      });
      if (!res.ok) return reply(event, 502, { ok: false, error: "insert_failed" });
    }
    await sendPush(tenant.id, lead, price).catch(() => {});
    return reply(event, 200, {
      ok: true, status: "booking_pending", estimated_price: price,
      message_de: "Vielen Dank! Ihre Terminanfrage ist eingegangen. " +
        "Wir bestätigen den Termin persönlich per WhatsApp oder Telefon.",
    });
  } catch (e) {
    console.error("booking error", e && e.message);
    return reply(event, 500, { ok: false, error: "server" });
  }
};

// Для локальных тестов логики слотов.
exports.__test = { dayStarts, slotFree, workHours, estimatePrice, bookingCfg, fmtTime };
