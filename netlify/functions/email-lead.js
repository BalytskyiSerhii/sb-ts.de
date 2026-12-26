// Парсинг почты в лиды (этап 5, версия 1.2.0, 2026-12-16).
// Работает как Netlify Function на sb-ts.de (там GEMINI_API_KEY, Supabase
// и VAPID), деплоится в netlify/functions/email-lead.js.
//
// Три входа:
// 1) Resend Inbound (2026-12-22): webhook email.received несёт только
//    метаданные, тело забираем через Receiving API по data.email_id.
//    Подпись Svix (svix-id/timestamp/signature) проверяем по сырому телу
//    секретом env RESEND_WEBHOOK_SECRET (whsec_...), тело — с
//    env RESEND_API_KEY. Адрес тенанта leads+<slug>@<id>.resend.app.
// 2) Вебхук пересылки почты: любой форвардер шлёт письмо JSON-ом.
//    Запрос обязан нести заголовок X-Email-Secret =
//    env EMAIL_WEBHOOK_SECRET (>= 24 символа), иначе 401. Тенант
//    определяется по адресу получателя или tenant_slug.
// 3) Ручная вставка письма из трекера: access_token вошедшего пользователя
//    и проверка принадлежности тенанту, как у extract-lead.
//
// Gemini классифицирует письмо (заявка / не заявка) и извлекает поля.
// Не заявки и письма ниже порога уверенности НЕ сохраняются вообще:
// чужая почта в базу не попадает. Заявка становится лидом с фактами,
// рекомендованной ценой калькулятора (считает код по ставкам тенанта,
// не модель), немецким шаблоном ответа и русским переводом, push-ом.
// Дедуп: message-id, ссылка портала, телефон за 7 дней.
const crypto = require("crypto");
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const MIN_CONFIDENCE = 60;
const MAX_TEXT = 30000;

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

function secretOk(event) {
  const expected = process.env.EMAIL_WEBHOOK_SECRET || "";
  const h = event.headers || {};
  const got = String(h["x-email-secret"] || h["X-Email-Secret"] || "");
  if (!expected || expected.length < 24 || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

// Подпись Resend/Svix: HMAC-SHA256 от "<svix-id>.<svix-timestamp>.<raw body>",
// секрет whsec_<base64>, заголовок svix-signature вида "v1,<base64> [v1,...]".
// Допуск по времени 5 минут против replay.
function resendSignatureOk(event, rawBody) {
  const secret = process.env.RESEND_WEBHOOK_SECRET || "";
  const h = event.headers || {};
  const id = String(h["svix-id"] || "");
  const ts = String(h["svix-timestamp"] || "");
  const sigHeader = String(h["svix-signature"] || "");
  if (!secret.startsWith("whsec_") || !id || !ts || !sigHeader) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) return false;
  let key;
  try { key = Buffer.from(secret.slice("whsec_".length), "base64"); } catch { return false; }
  if (!key.length) return false;
  const expected = crypto.createHmac("sha256", key)
    .update(`${id}.${ts}.${rawBody}`).digest();
  for (const part of sigHeader.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    let got;
    try { got = Buffer.from(sig, "base64"); } catch { continue; }
    if (got.length === expected.length && crypto.timingSafeEqual(got, expected)) return true;
  }
  return false;
}

// Тело письма Resend в webhook не кладёт — забираем по email_id.
async function fetchResendEmail(emailId) {
  const apiKey = process.env.RESEND_API_KEY || "";
  if (!apiKey || !emailId) return null;
  const res = await fetch(
    `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`,
    { headers: { Authorization: `Bearer ${apiKey}` } }
  );
  if (!res.ok) {
    console.error("resend receiving fetch failed", res.status);
    return null;
  }
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== "object") return null;
  // REST отдаёт объект напрямую, SDK оборачивает в { data }.
  return (data.data && typeof data.data === "object" && (data.data.text || data.data.html))
    ? data.data : data;
}

async function verifyTenantUser(accessToken, slug) {
  if (!accessToken || !slug) return false;
  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${accessToken}` },
    });
    if (!userRes.ok) return false;
    const user = await userRes.json().catch(() => null);
    if (!user || !user.id) return false;
    const pRes = await sbFetch(
      `profiles?id=eq.${encodeURIComponent(user.id)}&active=eq.true&select=tenant_id,tenants!inner(slug,active)`
    );
    const rows = await pRes.json().catch(() => []);
    const p = Array.isArray(rows) && rows[0];
    return !!(p && p.tenants && p.tenants.slug === slug && p.tenants.active !== false);
  } catch { return false; }
}

// Нормализация письма из разных форвардеров в один вид.
function normalizeEmail(body) {
  const d = (body && body.data && typeof body.data === "object") ? body.data : body || {};
  const s = (x, n) => String(x ?? "").trim().slice(0, n);
  const addr = (x) => {
    if (!x) return "";
    if (typeof x === "string") return x;
    if (Array.isArray(x)) return addr(x[0]);
    return x.email || x.address || "";
  };
  const html = s(d.html || d.html_body || "", MAX_TEXT);
  let text = s(d.text || d.text_body || d.body || "", MAX_TEXT);
  if (!text && html) {
    text = html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_TEXT);
  }
  const to = addr(d.to || d.recipient || d.envelope_to || body.to);
  // Slug ищем по всем получателям: leads+<slug>@... может быть не первым.
  const allTo = [d.to, d.received_for, d.recipient, d.envelope_to, body.to]
    .flatMap((x) => (Array.isArray(x) ? x : [x]))
    .map((x) => addr(x)).filter(Boolean).join(" ").toLowerCase();
  let slug = s(body.tenant_slug || d.tenant_slug || "", 60).toLowerCase();
  if (!slug) {
    const m = allTo.match(/leads\+([a-z0-9-]+)@/);
    if (m) slug = m[1];
  }
  // Resend-адрес Сергея без +slug в получателях — его тенант.
  if (!slug && allTo.includes("@ioirkiitol.resend.app")) slug = "sb-transport";
  return {
    slug,
    messageId: s(d.message_id || d.messageId || d.id || body.message_id || "", 250),
    from: s(addr(d.from || d.sender || body.from), 200),
    subject: s(d.subject || body.subject || "", 300),
    text,
  };
}

const SYSTEM = `Du bist ein Assistent einer Transport- und Montagefirma in Deutschland.
Du bekommst eine E-Mail (oft eine Portal-Benachrichtigung: MyHammer, CHECK24,
Kleinanzeigen, Umzugsportale, Kontaktformular). Entscheide zuerst:
ist das eine echte Kundenanfrage für Umzug, Möbeltaxi, Entrümpelung,
Möbel-/Küchenmontage, Hausmeisterservice, Kurierdienst oder Webdesign?
Rechnungen, Werbung, Newsletter, Passwort-Mails, Versandbestätigungen und
reine Systemnachrichten sind KEINE Anfrage.
Extrahiere NUR, was wirklich in der E-Mail steht. Erfinde nichts.
Preis/Budget nur übernehmen, wenn der Kunde ihn nennt; niemals schätzen.
Datum YYYY-MM-DD, Uhrzeit HH:MM, Telefon international mit +49.
service und floors immer auf Deutsch (keine kyrillischen Zeichen),
auch wenn die E-Mail Russisch/Ukrainisch/Englisch ist.
from_addr/to_addr: Adresse GENAU so übernehmen, wie der Kunde sie nennt.
Stadt und PLZ NIEMALS erfinden oder aus der Region raten: nennt der
Kunde nur eine Straße ohne Stadt/PLZ, bleibt die Adresse ohne Stadt —
die Prüfung beim Speichern fragt den Inhaber nach der Stadt.
furniture: NUR eine saubere deutsche Möbelliste, Positionen mit Komma
getrennt, Anzahl als Zahl vor der Position (z. B. "3 PAX Schränke, Bett,
Kinderbett, 2 Vitrinenschränke, Couch, Waschmaschine, Umzugskartons,
Balkonmöbel, Kellerinhalt (5 m²)"). Regeln:
- Jede Sache GENAU EINMAL, keine Duplikate und keine Übersetzung derselben
  Sache in einer zweiten Sprache.
- Zahlen in Worten und Dezimalzahlen sind keine Stückzahlen von Möbeln:
  "Umzugskartons für 2,5 Personen" wird zu "Umzugskartons" (ohne Zahl),
  NIEMALS eine Position "Personen". Nur eine ausdrücklich genannte
  Kartonanzahl übernehmen ("20 Kartons" bleibt "20 Umzugskartons").
- Balkonmöbel, Kellerinhalt/Kellerabteil und Abstellraum NICHT verlieren,
  als eigene Position übernehmen.
- Sachen, die NICHT transportiert werden ("Kühlschrank bleibt",
  "nicht mitnehmen"), NICHT in furniture aufnehmen, sondern in note
  als "Nicht transportieren: ..." vermerken.
- Adressen, Etagen, Aufzug, Datum und Sonderbedingungen gehören in ihre
  eigenen Felder bzw. note, nicht in die Möbelliste. Keine Fläche/Volumen
  (m²/m³) als Möbelposition, außer Kellerinhalt mit Fläche.
furniture_ru: russische Übersetzung derselben Liste NUR als Übersetzung,
keine zusätzlichen Positionen und keine Wiederholung in note.
note: interne Zusammenfassung auf Russisch OHNE die Möbelliste zu
wiederholen (keine Möbelpositionen doppelt), dafür Besonderheiten,
"Nicht transportieren"-Vermerke und offene Fragen.

portal: erkennbares Portal, z. B. "MyHammer", "CHECK24 Profis",
"Kleinanzeigen", sonst "E-Mail". portal_url: direkter Link zur Anfrage im
Portal, wenn in der E-Mail vorhanden, sonst leer.
volume_m3, rooms und area_m2: Wohnfläche in m² IMMER als area_m2 übernehmen
(z. B. "Wohnbereiche in m²: 90" oder "90 m²" -> area_m2=90), auch wenn
volume_m3 unbekannt ist. Kartons zählen: 30 Kartons sind viel Volumen.
volume_m3 aus Möbelliste + Kartons schätzen, sonst 0. distance_km nur, wenn genannt, sonst 0.
reply_de: höflicher deutscher Antwortentwurf an den Kunden für das Portal
oder WhatsApp: Dank, kurze Bestätigung der Eckdaten, Preisspanne NUR als
Platzhalter {{PREIS}} (den Preis setzt das System), Bitte um Fotos und
genaue Adressen/Etagen, falls Angaben fehlen, Unterschrift mit Firmenname
{{FIRMA}} und Telefon {{TELEFON}}. Keine Versprechen zur Versicherung der
Transportgüter, keine Pianotransporte, keine Lagerung anbieten.
reply_ru: russische Übersetzung von reply_de für den Inhaber, Platzhalter
{{PREIS}}, {{FIRMA}}, {{TELEFON}} unverändert lassen.
note: interne Zusammenfassung vollständig auf Russisch, ohne die
Möbelliste zu wiederholen; Marken/Modelle/Adressen dürfen bleiben.
confidence: GANZE ZAHL von 0 bis 100 (Prozent), NICHT 0-1 und NICHT 0-10.
Klare Kundenanfrage mit Telefon/Route/Datum: 90-100. Wahrscheinliche
Anfrage mit fehlenden Angaben: 60-89. Unklar: 40-59. Keine Anfrage
(Rechnung, Werbung, Newsletter, Systemmail): 0-20 und is_lead=false.
Antworte NUR mit JSON, ohne Markdown:
{"is_lead":true,"confidence":90,"name":"","phone":"","email":"","service":"","from_addr":"","to_addr":"","job_date":"","job_time":"","price":"","portal":"","portal_url":"","floors":"","floors_ru":"","furniture":"","furniture_ru":"","volume_m3":0,"rooms":0,"area_m2":0,"distance_km":0,"language":"","reply_de":"","reply_ru":"","note":""}`;


// Чистка списка мебели после Gemini (1.7.14): тот же формат, что читает
// протокол — одна немецкая строка без дублей и мусора «Personen».
function cleanFurnitureList(raw) {
  const chunks = String(raw || "")
    .split(/(?<!\d),|,(?!\d)|[;\n•·]+/)
    .map((c) => c.trim()).filter(Boolean);
  const out = [], seen = new Set();
  for (let c of chunks) {
    if (/^\d+(?:[.,]\d+)?\s*(personen|person)\b/i.test(c) || /^(personen|person)\b/i.test(c)) continue;
    if (/(kartons?|kisten)/i.test(c) &&
        /(für|for)\s+[\d.,]+\s*(personen|person)/i.test(c)) c = "Umzugskartons";
    else if (/(keller)/i.test(c)) {
      const area = c.match(/(\d+(?:[.,]\d+)?)\s*(?:m²|m2|qm)/i);
      c = "Kellerinhalt" + (area ? " (" + area[1].replace(".", ",") + " m²)" : "");
    } else if (/(balkon|balcony)/i.test(c) && /(möbel|furniture|lounge)/i.test(c)) {
      c = "Balkonmöbel";
    }
    const key = c.toLowerCase().replace(/^\d+(?:[.,]\d+)?\s+/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.slice(0, 80));
  }
  return out.join(", ").slice(0, 800);
}

function cleanResult(v) {
  const s = (x, n) => String(x ?? "").trim().slice(0, n);
  const de = (x, n) => {
    const t = s(x, n);
    return /[\u0400-\u04FF]/.test(t) ? "" : t;
  };
  const num = (x, max) => {
    const n = Number(String(x ?? "").replace(",", "."));
    return Number.isFinite(n) && n > 0 && n <= max ? n : 0;
  };
  const url = s(v.portal_url, 500);
  // BUG-05 (QA 2026-12-21): модель возвращала confidence 1-10 при
  // пороге 60 — в шаблоне промпта стояло "confidence":0 и шкала не
  // была задана, настоящие заявки отклонялись как not_a_lead.
  // Нормализация: 0<conf<1 — это шкала 0-1, переводим в проценты.
  // conf ровно 1 неоднозначен (1% или максимум шкалы 0-1) — не
  // масштабируем, решает эвристика признаков в isAcceptableLead().
  const rawConf = Number(String(v.confidence ?? "").replace(",", "."));
  const scaledConf = rawConf > 0 && rawConf < 1 ? rawConf * 100 : rawConf;
  return {
    is_lead: v.is_lead === true,
    confidence: Math.max(0, Math.min(100, Math.round(scaledConf || 0))),
    confidence_raw: Number.isFinite(rawConf) ? rawConf : 0,
    name: s(v.name, 120),
    phone: s(v.phone, 40),
    email: s(v.email, 120),
    service: de(v.service, 120),
    from_addr: s(v.from_addr, 250),
    to_addr: s(v.to_addr, 250),
    job_date: (() => {
      const d = s(v.job_date, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return "";
      const dt = new Date(d + "T00:00:00Z");
      return !isNaN(dt) && dt.toISOString().slice(0, 10) === d ? d : "";
    })(),
    job_time: /^\d{1,2}:\d{2}$/.test(s(v.job_time, 5)) ? s(v.job_time, 5) : "",
    price: s(v.price, 120),
    portal: s(v.portal, 80) || "E-Mail",
    portal_url: /^https:\/\//i.test(url) ? url : "",
    floors: de(v.floors, 200),
    floors_ru: s(v.floors_ru, 200),
    furniture: cleanFurnitureList(de(v.furniture, 800)),
    furniture_ru: s(v.furniture_ru, 1000),
    volume_m3: num(v.volume_m3, 200),
    rooms: num(v.rooms, 20),
    area_m2: num(v.area_m2, 1000),
    distance_km: num(v.distance_km, 3000),
    language: s(v.language, 40),
    reply_de: de(v.reply_de, 2500),
    reply_ru: s(v.reply_ru, 2500),
    note: s(v.note, 1500),
  };
}

// BUG-05: признаки настоящей заявки в извлечённых полях. Страховка
// от шкалы confidence: письмо с телефоном, маршрутом и датой —
// заявка, даже если модель поставила confidence 1-10 или is_lead=false.
// Спам/реклама/счета такого набора полей не дают: у них нет пары
// "контакт + маршрут/дата + услуга".
function leadSignals(x) {
  const has = (v) => !!(v && String(v).trim());
  const phone = has(x.phone), from = has(x.from_addr), to = has(x.to_addr);
  const date = has(x.job_date), service = has(x.service);
  const scope = has(x.furniture) || has(x.floors) || x.volume_m3 > 0 ||
    x.rooms > 0 || x.area_m2 > 0;
  const portalUrl = has(x.portal_url);
  let score = 0;
  if (phone) score += 3;
  if (from) score += 2;
  if (to) score += 2;
  if (date) score += 2;
  if (service) score += 1;
  if (scope) score += 1;
  if (portalUrl) score += 2;
  if (has(x.name)) score += 1;
  if (has(x.email)) score += 1;
  const strong =
    (phone && (from || to) && (date || service || scope)) ||
    (portalUrl && service && (from || to || date)) ||
    (from && to && date && service);
  return { score, strong, moderate: score >= 5 };
}

// Решение "создавать ли лид". manual=true — владелец сам вставил
// письмо в «Письмо в лида», т.е. уже отфильтровал глазами: порог ниже.
function isAcceptableLead(x, manual) {
  const sig = leadSignals(x);
  if (sig.strong) return { ok: true, reason: "strong_signals", score: sig.score };
  if (!x.is_lead) return { ok: false, reason: "not_a_lead", score: sig.score };
  if (x.confidence >= MIN_CONFIDENCE) {
    return { ok: true, reason: "confidence", score: sig.score };
  }
  // Шкала 0-10 вместо 0-100 (QA: confidence 10 у настоящей заявки):
  // 6-10 из 10 при умеренных признаках — это уверенная заявка.
  if (x.confidence_raw >= 6 && x.confidence_raw <= 10 && sig.moderate) {
    return { ok: true, reason: "confidence_0_10", score: sig.score };
  }
  // confidence ровно 1: максимум шкалы 0-1 при умеренных признаках.
  if (x.confidence_raw === 1 && sig.moderate) {
    return { ok: true, reason: "confidence_0_1_max", score: sig.score };
  }
  if (manual && x.confidence >= 40 && sig.score >= 3) {
    return { ok: true, reason: "manual", score: sig.score };
  }
  return { ok: false, reason: "low_confidence", score: sig.score };
}

// Рекомендованная цена: считает код по ставкам тенанта, не модель.
// Вилка ±15%, округление до 10 €. Владелец правит вручную в карточке.
function recommendPrice(x, settings) {
  const t = settings || {};
  const rate2 = Number(t.rate_team2) || 100;
  const rate3 = Number(t.rate_team3) || 130;
  const rateTaxi = Number(t.rate_moebeltaxi) || 89;
  const service = (x.service || "").toLowerCase();
  const isTaxi = service.includes("möbeltaxi") || service.includes("moebeltaxi");
  const isClearance = service.includes("entrümpelung") || service.includes("entruempelung");
  // Площадь квартиры — главный признак объёма: 90 м² ≈ 30 м³ вещей.
  const areaVolume = x.area_m2 ? x.area_m2 * 0.33 : 0;
  const volume = Math.max(x.volume_m3 || 0, areaVolume, x.rooms ? x.rooms * 8 : 0);
  let crew = 2;
  if (volume > 18 || x.rooms >= 3) crew = 3;
  if (volume > 32 || x.rooms >= 4) crew = 4;
  const rate = isTaxi ? rateTaxi : crew >= 3 ? rate3 : rate2;
  let hours = volume ? Math.max(2, volume / 3.5) : x.rooms ? 2 + x.rooms * 1.5 : 3;
  const floorsText = (x.floors || "").toLowerCase();
  const floorMatch = floorsText.match(/(\d+)\.\s*(stock|etage|og)/);
  if (floorMatch && !/aufzug|lift/.test(floorsText.replace(/kein aufzug|ohne aufzug/g, ""))) {
    hours += Math.min(2, Number(floorMatch[1]) * 0.4);
  }
  if (isTaxi) hours = Math.max(2, Math.min(hours, 4));
  let total = hours * rate;
  if (isClearance && volume) total += volume * 32; // Entsorgung 25-40 €/m³, середина
  if (x.distance_km > 30) total += (x.distance_km * 2 / 70) * rate; // дорога туда-обратно
  const round10 = (n) => Math.max(50, Math.round(n / 10) * 10);
  const low = round10(total * 0.85);
  const high = round10(total * 1.15);
  return {
    text: low === high ? `${low} €` : `${low}–${high} €`,
    low, high, crew, hours: Math.round(hours * 2) / 2, rate,
  };
}

async function classify(email) {
  const today = new Date().toISOString().slice(0, 10);
  const prompt =
    `Heutiges Datum: ${today}\nVon: ${email.from || "-"}\nBetreff: ${email.subject || "-"}\n\n${email.text}`;
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 2600 },
      }),
    }
  );
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  return cleanResult(JSON.parse(m[0]));
}

async function findDuplicate(tenantId, email, x) {
  const checks = [];
  if (email.messageId) {
    checks.push(`leads?tenant_id=eq.${tenantId}&email_message_id=eq.${encodeURIComponent(email.messageId)}&select=id&limit=1`);
  }
  if (x.portal_url) {
    checks.push(`leads?tenant_id=eq.${tenantId}&source_url=eq.${encodeURIComponent(x.portal_url)}&select=id&limit=1`);
  }
  if (x.phone) {
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    checks.push(`leads?tenant_id=eq.${tenantId}&phone=eq.${encodeURIComponent(x.phone)}&created_at=gte.${since}&select=id&limit=1`);
  }
  for (const q of checks) {
    const res = await sbFetch(q);
    const rows = await res.json().catch(() => []);
    if (Array.isArray(rows) && rows[0]) return rows[0].id;
  }
  return null;
}

async function sendPush(tenantId, lead, priceText) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const res = await sbFetch(`push_subscriptions?tenant_id=eq.${tenantId}&helper_id=is.null&select=*`);
  const subs = await res.json().catch(() => []);
  if (!Array.isArray(subs)) return;
  const payload = JSON.stringify({
    title: `📧 Новый лид из почты: ${lead.service || "Заявка"}`,
    body: [lead.from_addr, priceText].filter(Boolean).join(" · ") || "Откройте трекер: цена и шаблон ответа готовы",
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
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "https://app.sb-ts.de",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Email-Secret",
  };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: "{}" };
  if (!API_KEY || !SUPABASE_URL || !SERVICE_KEY) {
    return { statusCode: 503, headers, body: JSON.stringify({ error: "not_configured" }) };
  }
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event.body || "{}");
  let body;
  try { body = JSON.parse(rawBody); }
  catch { return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_json" }) }; }

  try {
    let email;
    let manual = false;
    if (body.type === "email.received" && body.data && body.data.email_id) {
      // Resend Inbound: сначала подпись по сырому телу, потом тело письма.
      if (!resendSignatureOk(event, rawBody)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
      }
      const fetched = await fetchResendEmail(String(body.data.email_id));
      if (!fetched) {
        // 502 — Resend повторит доставку, письмо не потеряется.
        return { statusCode: 502, headers, body: JSON.stringify({ error: "resend_fetch_failed" }) };
      }
      email = normalizeEmail({ data: {
        ...body.data, ...fetched,
        message_id: fetched.message_id || body.data.message_id,
        to: fetched.to || body.data.to,
        received_for: body.data.received_for,
      } });
    } else {
      email = normalizeEmail(body);
      manual = !!body.access_token;
      const authorized = manual
        ? await verifyTenantUser(String(body.access_token || ""), email.slug)
        : secretOk(event);
      if (!authorized) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
      }
    }
    if (!email.slug || !email.text) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_request" }) };
    }
    const tRes = await sbFetch(`tenants?slug=eq.${encodeURIComponent(email.slug)}&select=id,name,settings,active`);
    const tRows = await tRes.json().catch(() => []);
    const tenant = Array.isArray(tRows) && tRows[0] && tRows[0].active !== false ? tRows[0] : null;
    if (!tenant) return { statusCode: 404, headers, body: JSON.stringify({ error: "tenant_not_found" }) };
    const settings = tenant.settings || {};
    if (!manual && (settings.email_leads || {}).enabled === false) { // ручная вставка работает и при выключенном автопарсинге
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true, ignored: "disabled" }) };
    }

    const x = await classify(email);
    const decision = isAcceptableLead(x, manual);
    if (!decision.ok) {
      // Не заявка: ничего не сохраняем, чужая почта в базу не попадает.
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true, ignored: "not_a_lead", confidence: x.confidence, reason: decision.reason, signals: decision.score }) };
    }

    const dupId = await findDuplicate(tenant.id, email, x);
    if (dupId) {
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true, deduped: true, lead_id: dupId }) };
    }

    const rec = recommendPrice(x, settings);
    const company = settings.company_name || tenant.name || "S&B Transport & Service";
    const phone = settings.phone || "";
    const fill = (tpl) => String(tpl || "")
      .replaceAll("{{PREIS}}", rec.text)
      .replaceAll("{{FIRMA}}", company)
      .replaceAll("{{TELEFON}}", phone);
    const noteLines = [
      x.note,
      x.email ? "Email: " + x.email : "",
      (x.floors_ru || x.floors) ? "Этажи/лифт: " + (x.floors_ru || x.floors) : "",
      (x.furniture || x.furniture_ru) ? "Мебель/объём: " + (x.furniture || x.furniture_ru) : "",
      x.volume_m3 ? "Объём: ~" + x.volume_m3 + " м³" : "",
      x.rooms ? "Комнат: " + x.rooms : "",
      x.distance_km ? "Расстояние: " + x.distance_km + " км" : "",
      x.language ? "Язык клиента: " + x.language : "",
      "Рекомендация калькулятора: " + rec.text +
        " (" + rec.crew + " чел., ~" + rec.hours + " ч × " + rec.rate + " €/ч)",
      email.subject ? "Тема письма: " + email.subject : "",
    ].filter(Boolean);

    const lead = {
      tenant_id: tenant.id,
      name: x.name || x.portal + "-Anfrage",
      phone: x.phone || null,
      service: x.service || null,
      from_addr: x.from_addr || null,
      to_addr: x.to_addr || null,
      job_date: x.job_date || null,
      job_time: x.job_time || null,
      price: x.price || null,
      status: "new",
      source: "📧 Почта · " + x.portal,
      source_url: x.portal_url || null,
      note: noteLines.join("\n"),
      email_message_id: email.messageId || null,
      email_from: email.from || null,
      email_subject: email.subject || null,
      reply_draft_de: fill(x.reply_de) || null,
      reply_draft_ru: fill(x.reply_ru) || null,
      recommended_price: rec.text,
      email_status: "new",
    };
    // Поэтапная вставка, как в booking.js: если миграция email-колонок
    // в живой базе применена не целиком, лид не теряем, а пишем без
    // отсутствующих колонок (шаблоны и цена дублируются в note).
    const insertLead = (payload) => sbFetch("leads", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(payload),
    });
    // 2026-12-17: в живой базе не хватило reply_draft_de/ru и
    // recommended_price (email_* добавили раньше), а старый fallback
    // читал тело ответа повторно: вторая проверка видела пустую строку
    // и базовая вставка никогда не выполнялась -> insert_failed.
    // Теперь ошибку читаем один раз на попытку и по ней срезаем все
    // отсутствующие опциональные колонки, затем финальный basic.
    const OPTIONAL = ["email_message_id", "email_from", "email_subject",
      "email_status", "reply_draft_de", "reply_draft_ru",
      "recommended_price", "source_url"];
    let payload = { ...lead };
    let res = await insertLead(payload);
    for (let attempt = 0; attempt < 3 && !res.ok; attempt++) {
      const errText = await res.text().catch(() => "");
      console.error("email-lead insert failed", res.status, errText.slice(0, 300));
      const missing = OPTIONAL.filter((c) => c in payload && errText.includes(c));
      if (missing.length) {
        payload = { ...payload };
        for (const c of missing) delete payload[c];
        // Шаблоны не теряем: если колонок нет, дублируем в note.
        if ((missing.includes("reply_draft_de") || missing.includes("reply_draft_ru")) &&
            !payload.note.includes("Шаблон ответа (DE):")) {
          payload.note = [payload.note,
            lead.reply_draft_de ? "Шаблон ответа (DE):\n" + lead.reply_draft_de : "",
            lead.reply_draft_ru ? "Перевод шаблона (RU):\n" + lead.reply_draft_ru : "",
          ].filter(Boolean).join("\n\n");
        }
        res = await insertLead(payload);
        continue;
      }
      if (attempt === 2) break;
      // Неизвестная ошибка: последняя попытка только базовыми колонками.
      payload = {
        tenant_id: lead.tenant_id, name: lead.name, phone: lead.phone,
        service: lead.service, from_addr: lead.from_addr, to_addr: lead.to_addr,
        job_date: lead.job_date, job_time: lead.job_time, price: lead.price,
        status: lead.status, source: lead.source,
        note: [lead.note,
          lead.reply_draft_de ? "Шаблон ответа (DE):\n" + lead.reply_draft_de : "",
          lead.reply_draft_ru ? "Перевод шаблона (RU):\n" + lead.reply_draft_ru : "",
        ].filter(Boolean).join("\n\n"),
      };
      res = await insertLead(payload);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.error("email-lead insert final failed", res.status, errText.slice(0, 300));
      return { statusCode: 502, headers, body: JSON.stringify({ error: "insert_failed" }) };
    }
    const rows = await res.json().catch(() => []);
    const saved = Array.isArray(rows) && rows[0] ? rows[0] : lead;
    await sendPush(tenant.id, saved, rec.text).catch(() => {});
    return {
      statusCode: 200, headers,
      body: JSON.stringify({ ok: true, lead_id: saved.id || null, recommended_price: rec.text }),
    };
  } catch (e) {
    console.error("email-lead error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};

// Для локальных тестов чистой логики.
exports._normalizeEmail = normalizeEmail;
exports._cleanResult = cleanResult;
exports._recommendPrice = recommendPrice;
exports._leadSignals = leadSignals;
exports._isAcceptableLead = isAcceptableLead;
exports._resendSignatureOk = resendSignatureOk;
