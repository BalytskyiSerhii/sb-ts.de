// Partner lead monitoring: receives candidate posts (Kleinanzeigen etc.) from the
// scanner, classifies them with Gemini against the tenant's monitoring settings,
// inserts qualified leads, charges credits via RPC, sends push
// (email duplicates of leads are OFF by default, decision 2026-12-16).
// Runs as a Netlify Function on sb-ts.de (shares env with lead.js and chat.js).
const webpush = require("web-push");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND_KEY = process.env.RESEND_API_KEY;
// Email-дубли лидов отключены решением Сергея 2026-12-16: уведомления
// только push в приложение. Вернуть: EMAIL_LEAD_NOTIFICATIONS=true в Netlify.
const EMAIL_LEAD_NOTIFICATIONS = process.env.EMAIL_LEAD_NOTIFICATIONS === "true";
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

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

async function getConfig() {
  const cfg = { monitoring_price: 2, monitoring_free: 5, monitoring_threshold: 70 };
  try {
    const res = await sbFetch("app_config?select=key,value");
    const rows = await res.json();
    if (Array.isArray(rows)) for (const r of rows) if (r.key in cfg) cfg[r.key] = Number(r.value) || cfg[r.key];
  } catch (e) {}
  return cfg;
}

async function getTenant(slug) {
  const res = await sbFetch(`tenants?slug=eq.${encodeURIComponent(slug)}&select=id,name,settings,active,credits`);
  const rows = await res.json().catch(() => []);
  if (Array.isArray(rows) && rows[0] && rows[0].active !== false) return rows[0];
  return null;
}

async function getNotifyEmails(tenantId) {
  try {
    const res = await sbFetch(`profiles?tenant_id=eq.${tenantId}&select=email`);
    const rows = await res.json();
    const emails = (Array.isArray(rows) ? rows : []).map(r => r.email).filter(Boolean).slice(0, 5);
    return emails.length ? emails : ["balytskyiserhii@gmail.com"];
  } catch { return ["balytskyiserhii@gmail.com"]; }
}

async function classify(post, mon, companyName) {
  const services = (mon.services || []).join(", ") || "Umzug, Möbeltaxi, Entrümpelung, Möbelmontage, Küchenmontage, Hausmeisterservice, Kurierdienste";
  const langs = (mon.langs || ["DE"]).join(", ");
  const sys = `Du bist ein Lead-Klassifikator für die Firma "${companyName}" (Transport- und Montagedienstleistungen in Deutschland).
Die Firma bietet diese Leistungen an: ${services}.
Einsatzgebiet: Basis ${mon.base_city || "Deutschland"}, Radius ca. ${mon.radius_km || 60} km. Fernaufträge außerhalb des Radius sind ebenfalls relevant (sie können an Partner weitergegeben werden), aber etwas niedriger bewerten.
Akzeptierte Kundensprachen: ${langs}. Zusätzliche Schlüsselwörter des Partners: ${mon.keywords || "—"}.

Bewerte die folgende Anzeige:
- relevant=true nur, wenn eine Privatperson oder Firma einen AUSFÜHRENDEN für eine der angebotenen Leistungen SUCHT (Umzugshilfe, Möbeltransport, Montage, Entrümpelung, Kurier usw.).
- relevant=false, wenn die Anzeige selbst eine Leistung ANBIETET (Werbung eines Anbieters), etwas verkauft, verschenkt, eine Wohnung/einen Job anbietet oder thematisch nicht passt.
- Bietet die Firma "Webdesign / Website" an, sind auch Anfragen nach Website-Erstellung, Homepage, Landingpage, Online-Shop, Website-Relaunch oder Webdesign relevant — unabhängig vom Ort (Remote-Arbeit, Radius gilt hier nicht). Relevant ist, wer eine Website für sich/seine Firma erstellen lassen will; nicht relevant sind Agenturen/Freelancer, die Webdesign ANBIETEN, und Jobangebote für Festanstellung.
- Die Firma verkauft professionelle Teams (2+ Personen mit Transporter, Stundensätze ab 89 €), KEINE einzelnen privaten Helfer. Sucht jemand nur 1 Helfer gegen geringe Barzahlung (z. B. bis ca. 25 €/Stunde, "Bezahlung Verhandlungsbasis" für eine Person, Helfer ohne Fahrzeug/Team), ist das kein passender Lead: relevant=false oder score unter 40. Sucht der Kunde dagegen ein Team, eine Firma, Transporter mit Fahrer/Team oder nennt ein Budget ab ca. 150 € für eine Leistung, ist es relevant.
- score: 0-100, wie sicher und passend der Lead ist (Leistung passt, Ort im Gebiet, Anfrage konkret und aktuell).
Antworte NUR mit JSON, ohne Markdown:
{"relevant":true/false,"score":0-100,"service":"kurze Leistungsbezeichnung auf Deutsch","city":"Ort oder leer","lang":"DE/RU/UK/EN","summary":"1-2 Sätze auf Russisch, was der Kunde braucht","draft_reply":"kurze höfliche Antwort an den Kunden in seiner Sprache (max 4 Sätze), mit Angebot und Bitte um Details/Fotos; keine Preise erfinden, nur 'faire Preise' oder Preisspanne nach Details"}`;
  const user = `Titel: ${post.title || ""}\nOrt: ${post.location || ""}\nText: ${String(post.text || "").slice(0, 1500)}`;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 500 },
    }),
  });
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  const v = JSON.parse(m[0]);
  return {
    relevant: !!v.relevant,
    score: Math.max(0, Math.min(100, Number(v.score) || 0)),
    service: String(v.service || "").slice(0, 120),
    city: String(v.city || "").slice(0, 120),
    lang: String(v.lang || "DE").slice(0, 4),
    summary: String(v.summary || "").slice(0, 500),
    draft_reply: String(v.draft_reply || "").slice(0, 1200),
  };
}

async function sendPush(tenantId, lead) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const res = await sbFetch(`push_subscriptions?tenant_id=eq.${tenantId}&select=*`);
  const subs = await res.json().catch(() => []);
  if (!Array.isArray(subs)) return;
  const payload = JSON.stringify({
    title: `🔎 Новый лид из мониторинга: ${lead.service || "Заявка"}`,
    body: [lead.from_addr, lead.note ? String(lead.note).slice(0, 80) : ""].filter(Boolean).join(" · ") || "Откройте трекер",
    url: "https://app.sb-ts.de",
  });
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await sbFetch(`push_subscriptions?id=eq.${s.id}`, { method: "DELETE" }).catch(() => {});
      }
    }
  }
}

async function sendEmail(lead, toEmails, charged) {
  if (!EMAIL_LEAD_NOTIFICATIONS || !RESEND_KEY) return; // см. флаг выше
  const lines = [
    `<b>Источник:</b> ${lead.source}`,
    `<b>Услуга:</b> ${lead.service || "—"}`,
    lead.from_addr ? `<b>Город:</b> ${lead.from_addr}` : "",
    lead.note ? `<b>Детали:</b> ${lead.note}` : "",
    lead.source_url ? `<b>Объявление:</b> <a href="${lead.source_url}">${lead.source_url}</a>` : "",
    charged > 0 ? `<b>Списано кредитов:</b> ${charged}` : "<b>Бесплатный лид</b> (пробный период мониторинга)",
    `<br><a href="https://app.sb-ts.de">Открыть S&B Tracker</a>`,
  ].filter(Boolean);
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "S&B Tracker <leads@sb-ts.de>",
      to: toEmails,
      subject: `🔎 Лид из мониторинга: ${lead.service || "Заявка"}${lead.from_addr ? " · " + lead.from_addr : ""}`,
      html: lines.join("<br>"),
    }),
  }).catch(() => {});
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
function hasMonitorSecret(event) {
  const expected = process.env.MONITOR_SECRET || "";
  const got = String((event.headers || {})["x-monitor-secret"] || (event.headers || {})["X-Monitor-Secret"] || "");
  if (!expected || expected.length < 24 || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

exports.handler = async (event) => {
  const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "https://app.sb-ts.de", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Monitor-Secret" };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: "{}" };
  if (!API_KEY || !SUPABASE_URL || !SERVICE_KEY) return { statusCode: 503, headers, body: JSON.stringify({ error: "not_configured" }) };
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return { statusCode: 400, headers, body: "{}" }; }
  const slug = String(body.tenant_slug || "").trim().toLowerCase().slice(0, 60);
  const posts = Array.isArray(body.posts) ? body.posts.slice(0, 20) : [];
  if (!slug || !posts.length) return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_request" }) };
  const bearer = String(event.headers.authorization || event.headers.Authorization || "").replace(/^Bearer\s+/i, "");
  if (!hasMonitorSecret(event) && !(await verifyTenantUser(String(body.access_token || bearer), slug))) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
  }

  try {
    const tenant = await getTenant(slug);
    if (!tenant) return { statusCode: 404, headers, body: JSON.stringify({ error: "tenant_not_found" }) };
    const mon = tenant.settings?.monitoring || {};
    if (!mon.enabled) return { statusCode: 200, headers, body: JSON.stringify({ ok: true, skipped: "monitoring_disabled", results: [] }) };
    const cfg = await getConfig();
    const companyName = tenant.settings?.company_name || tenant.name || "Firma";
    const results = [];

    for (const post of posts) {
      const source = String(post.source || "Kleinanzeigen").slice(0, 40);
      const externalId = String(post.external_id || post.url || "").slice(0, 300);
      if (!externalId) { results.push({ external_id: "", verdict: "no_id" }); continue; }
      // dedup
      const dupRes = await sbFetch(`monitored_posts?tenant_id=eq.${tenant.id}&source=eq.${encodeURIComponent(source)}&external_id=eq.${encodeURIComponent(externalId)}&select=id`);
      const dup = await dupRes.json().catch(() => []);
      if (Array.isArray(dup) && dup.length) { results.push({ external_id: externalId, verdict: "duplicate" }); continue; }

      let v;
      try { v = await classify(post, mon, companyName); }
      catch (e) { results.push({ external_id: externalId, verdict: "classify_error" }); continue; }

      let leadId = null, verdict = "rejected", charged = 0;
      if (v.relevant && v.score >= cfg.monitoring_threshold) {
        // free quota / balance check
        const cntRes = await sbFetch(`leads?tenant_id=eq.${tenant.id}&source=like.${encodeURIComponent("Мониторинг*")}&select=id`);
        const cntRows = await cntRes.json().catch(() => []);
        const monCount = Array.isArray(cntRows) ? cntRows.length : 0;
        const balRes = await sbFetch(`tenants?id=eq.${tenant.id}&select=credits`);
        const balRows = await balRes.json().catch(() => []);
        const balance = balRows?.[0] ? Number(balRows[0].credits) || 0 : 0;
        if (monCount >= cfg.monitoring_free && balance < cfg.monitoring_price) {
          verdict = "paused_no_credits";
        } else {
          const lead = {
            tenant_id: tenant.id,
            name: String(post.author || "").slice(0, 120) || "Kleinanzeigen",
            service: v.service || "Заявка из мониторинга",
            from_addr: v.city || String(post.location || "").slice(0, 120),
            note: [v.summary, v.draft_reply ? "Черновик ответа: " + v.draft_reply : ""].filter(Boolean).join("\n"),
            source: `Мониторинг: ${source}`,
            source_url: String(post.url || "").slice(0, 500),
            status: "new",
          };
          const insRes = await sbFetch("leads", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify(lead),
          });
          const insRows = await insRes.json().catch(() => []);
          if (Array.isArray(insRows) && insRows[0]) {
            leadId = insRows[0].id;
            verdict = "lead_created";
            const chRes = await sbFetch("rpc/monitoring_charge", {
              method: "POST",
              body: JSON.stringify({ p_lead_id: leadId }),
            });
            const chVal = await chRes.json().catch(() => 0);
            charged = Number(chVal) || 0;
            await sendPush(tenant.id, lead);
            if (EMAIL_LEAD_NOTIFICATIONS) await sendEmail(lead, await getNotifyEmails(tenant.id), charged);
          } else {
            verdict = "insert_error";
          }
        }
      }
      await sbFetch("monitored_posts", {
        method: "POST",
        body: JSON.stringify({
          tenant_id: tenant.id, source, external_id: externalId,
          url: String(post.url || "").slice(0, 500), title: String(post.title || "").slice(0, 300),
          score: v.score, verdict, lead_id: leadId,
        }),
      }).catch(() => {});
      results.push({ external_id: externalId, verdict, score: v.score, lead_id: leadId, charged });
    }
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, results }) };
  } catch (e) {
    console.error("monitor error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};
