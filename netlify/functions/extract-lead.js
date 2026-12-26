// ИИ-приём лида: распознаёт заявку клиента из текста и/или файла
// (фото, скриншот переписки, PDF) в поля лида трекера.
// Работает как Netlify Function на sb-ts.de — там уже настроены
// GEMINI_API_KEY и доступ к Supabase, как у monitor.js и triage.js.
// Трекер (app.sb-ts.de) вызывает её кросс-доменно, поэтому CORS открыт,
// но запрос обязан нести access_token вошедшего пользователя трекера:
// токен проверяется через Supabase Auth, случайный посетитель функцию
// не дёрнет и квоту Gemini не сожжёт.
// Цену функция НЕ выдумывает: переносит только явно названную в заявке.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const MAX_TEXT = 20000;
const MAX_FILE_B64 = 6_500_000; // один файл, обратная совместимость
const MAX_FILES = 10;
const MAX_TOTAL_B64 = 5_800_000; // суммарно все файлы; тело Netlify Function ~6 МБ
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"];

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

// Проверка, что запрос пришёл от вошедшего пользователя трекера.
async function verifyUser(accessToken) {
  if (!accessToken) return false;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return false;
    const user = await res.json().catch(() => null);
    return !!(user && user.id);
  } catch {
    return false;
  }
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

const SYSTEM = `Du bist ein Assistent, der Kundenanfragen für eine Transport- und Montagefirma in Deutschland in strukturierte Lead-Daten verwandelt.
Die Anfrage kann als Text vorliegen und/oder als Bild/PDF (Screenshot eines Chats, Foto, Dokument). Sprachen: Deutsch, Russisch, Ukrainisch, Englisch.
Extrahiere NUR, was wirklich in der Anfrage steht. Erfinde nichts: fehlende Felder als leeren String lassen.
Preis: NUR übernehmen, wenn der Kunde selbst einen Preis oder ein Budget nennt. Niemals einen Preis schätzen oder erfinden.
Datum als YYYY-MM-DD, wenn erkennbar (heutiges Datum steht in der Anfrage-Nachricht); sonst leer. Uhrzeit als HH:MM oder leer.
Telefon im internationalen Format mit +49, wenn erkennbar.
service: kurze deutsche Bezeichnung, immer auf Deutsch übersetzen, z. B. "Umzug", "Möbeltaxi", "Entrümpelung", "Möbelmontage", "Küchenmontage", "Hausmeisterservice", "Kurierdienst", "Webdesign / Website".
source: NUR einer dieser Kanäle: "WhatsApp", "Kleinanzeigen", "MyHammer", "Facebook Gruppe", "E-Mail", sonst "🤖 ИИ-приём". NIEMALS eine E-Mail-Adresse, Telefonnummer oder einen Namen als source eintragen.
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
Antworte NUR mit JSON, ohne Markdown:
{"name":"","phone":"","email":"","service":"","from_addr":"","to_addr":"","job_date":"","job_time":"","price":"","source":"","floors":"","floors_ru":"","furniture":"","furniture_ru":"","language":"","note":""}`;


function normalizeSource(raw) {
  const s = String(raw || "").trim(), low = s.toLowerCase();
  if (low.includes("myhammer")) return "MyHammer";
  if (low.includes("whatsapp")) return "WhatsApp";
  if (low.includes("kleinanzeigen")) return "Kleinanzeigen";
  if (low.includes("facebook")) return "Facebook Gruppe";
  if (low.includes("e-mail") || low.includes("email") || s.includes("@")) return "E-Mail";
  return "🤖 ИИ-приём";
}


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

function cleanLead(v) {
  const s = (x, n) => String(x ?? "").trim().slice(0, n);
  const de = (x, n) => {
    const t = s(x, n);
    return /[\u0400-\u04FF]/.test(t) ? "" : t;
  };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(s(v.job_date, 10)) ? s(v.job_date, 10) : "";
  const time = /^\d{1,2}:\d{2}$/.test(s(v.job_time, 5)) ? s(v.job_time, 5) : "";
  return {
    name: s(v.name, 120),
    phone: s(v.phone, 40),
    email: s(v.email, 120),
    service: de(v.service, 120),
    from_addr: s(v.from_addr, 250),
    to_addr: s(v.to_addr, 250),
    job_date: date,
    job_time: time,
    price: s(v.price, 120),
    source: normalizeSource(v.source),
    floors: de(v.floors, 200),
    floors_ru: s(v.floors_ru, 200),
    furniture: cleanFurnitureList(de(v.furniture, 800)),
    furniture_ru: s(v.furniture_ru, 800),
    language: s(v.language, 40),
    note: s(v.note, 1500),
  };
}

async function extract(text, files) {
  const today = new Date().toISOString().slice(0, 10);
  const parts = [{ text: `Heutiges Datum: ${today}\n\nAnfrage:\n${text || "(kein Text, siehe Dateien)"}` }];
  for (const file of files || []) {
    parts.push({ inlineData: { mimeType: file.mime, data: file.data } });
  }
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 1800 },
      }),
    }
  );
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  return cleanLead(JSON.parse(m[0]));
}

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "https://app.sb-ts.de",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: "{}" };
  if (!API_KEY || !SUPABASE_URL || !SERVICE_KEY) {
    return { statusCode: 503, headers, body: JSON.stringify({ error: "not_configured" }) };
  }
  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_json" }) }; }

  const slug = String(body.tenant_slug || "").trim().toLowerCase().slice(0, 60);
  const text = String(body.text || "").trim().slice(0, MAX_TEXT);
  // Несколько фото/скриншотов сразу (до 10); старый одиночный file тоже принимаем.
  const rawFiles = Array.isArray(body.files) && body.files.length
    ? body.files
    : (body.file && body.file.data ? [body.file] : []);
  if (rawFiles.length > MAX_FILES) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "too_many_files" }) };
  }
  const files = [];
  let totalB64 = 0;
  for (const raw of rawFiles) {
    const mime = String((raw && raw.mime) || "");
    const data = String((raw && raw.data) || "");
    if (!data) continue;
    if (!ALLOWED_MIME.includes(mime)) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_file_type" }) };
    }
    if (data.length > MAX_FILE_B64) {
      return { statusCode: 413, headers, body: JSON.stringify({ error: "file_too_large" }) };
    }
    totalB64 += data.length;
    if (totalB64 > MAX_TOTAL_B64) {
      return { statusCode: 413, headers, body: JSON.stringify({ error: "files_too_large" }) };
    }
    files.push({ mime, data });
  }
  if (!slug || (!text && !files.length)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_request" }) };
  }

  try {
    if (!(await verifyTenantUser(String(body.access_token || ""), slug))) {
      return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
    }
    const tRes = await sbFetch(`tenants?slug=eq.${encodeURIComponent(slug)}&select=id,active`);
    const tRows = await tRes.json().catch(() => []);
    const tenant = Array.isArray(tRows) && tRows[0] && tRows[0].active !== false ? tRows[0] : null;
    if (!tenant) return { statusCode: 404, headers, body: JSON.stringify({ error: "tenant_not_found" }) };

    const lead = await extract(text, files);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, lead }) };
  } catch (e) {
    console.error("extract-lead error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};

// Для локальных тестов чистой логики.
exports._cleanLead = cleanLead;
exports._cleanFurnitureList = cleanFurnitureList;
