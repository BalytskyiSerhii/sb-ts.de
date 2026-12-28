// ИИ-варианты ответа клиенту (решение Сергея 2026-12-27): никаких
// готовых/устаревших шаблонов в карточке. Текст создаётся только когда
// владелец сам нажал кнопку в трекере: функция получает актуальные
// данные карточки и цель сообщения, возвращает 3 немецких варианта
// с русским переводом для владельца. Ничего не отправляет и не сохраняет.
// Работает как Netlify Function на sb-ts.de рядом с extract-lead:
// GEMINI_API_KEY и Supabase уже настроены там. Запрос обязан нести
// access_token вошедшего пользователя трекера своего тенанта.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const PURPOSES = {
  first_reply: "Erste Antwort auf die Anfrage: Interesse wecken, kurz und freundlich, Fotos der Möbel/Wohnung und genaue Adressen (Etagen, Aufzug) für einen verbindlichen Festpreis erbitten. KEINEN Preis nennen.",
  ask_photos: "Fotos der Möbel/Wohnung und fehlende Angaben (genaue Adressen, Etagen, Aufzug, Termin) erbitten, damit ein verbindlicher Festpreis möglich ist. KEINEN Preis nennen.",
  price_offer: "Preisangebot machen. NUR den übergebenen Preis exakt so nennen, keinen anderen und keinen geschätzten. Ist kein Preis übergeben, stattdessen Fotos/Adressen für den Festpreis erbitten und keinen Preis erfinden.",
  booking_confirm: "Termin verbindlich bestätigen mit übergebenem Datum/Uhrzeit und Adresse, falls vorhanden. Preis nur nennen, wenn er übergeben wurde.",
  reminder: "Freundliche Erinnerung an den bevorstehenden Termin mit übergebenem Datum/Uhrzeit. Zugang frei halten, Wertsachen separat packen.",
  review_request: "Nach erledigtem Auftrag um eine kurze Google-Bewertung bitten. Link nur verwenden, wenn er übergeben wurde.",
  custom: "Die zusätzliche Anweisung des Inhabers (custom) ausführen, sonst alle Regeln einhalten.",
};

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

const SYSTEM = `Du schreibst Antwortvarianten für eine kleine Transport- und Montagefirma in Deutschland an einen Kunden.
Du bekommst die aktuellen Daten der Auftragskarte und das Ziel der Nachricht. Erstelle genau 3 Varianten auf Deutsch:
1) kurz und direkt, 2) warm und persönlich, 3) sachlich und vollständig.
Regeln, ohne Ausnahme:
- Nur Fakten aus den übergebenen Daten. Nichts erfinden: keinen Preis, kein Datum, keine Adresse, keine Leistung, die nicht übergeben wurde.
- Preis: nur wenn im Feld price ein Wert steht UND das Ziel es erlaubt, exakt diesen Wert übernehmen. Sonst keinen Preis und keine Preisspanne nennen.
- Keine Kontaktdaten (Telefon, E-Mail, Website, WhatsApp-Nummer) in den Text, außer wenn ausdrücklich übergeben und das Ziel es verlangt. Bei Portal-Anfragen (MyHammer u. ä.) niemals Kontaktdaten.
- Keine Versicherungsversprechen, keine Garantien, keine Rabatte erfinden.
- Anrede mit dem Kundennamen, wenn vorhanden (Frau/Herr nur, wenn aus dem Namen eindeutig). Unterschrift: nur der übergebene Firmenname.
- Jede Variante eigenständig versendbar, 40 bis 130 Wörter.
- ru ist die russische Übersetzung derselben Variante für den Inhaber, nichts hinzufügen.
- title_ru: kurze russische Bezeichnung der Variante, z. B. "Короткий", "Тёплый", "Деловой".
Antworte NUR mit JSON, ohne Markdown:
{"variants":[{"title_ru":"","de":"","ru":""},{"title_ru":"","de":"","ru":""},{"title_ru":"","de":"","ru":""}]}`;

function cleanVariants(raw, price) {
  const list = raw && Array.isArray(raw.variants) ? raw.variants : [];
  const out = [];
  for (const v of list) {
    const de = String((v && v.de) || "").trim().slice(0, 1600);
    const ru = String((v && v.ru) || "").trim().slice(0, 1600);
    const title = String((v && v.title_ru) || "").trim().slice(0, 40);
    if (!de || de.length < 30) continue;
    if (/[Ѐ-ӿ]/.test(de)) continue; // немецкий текст без кириллицы
    if (!price && /\d[\d.,]*\s*€/.test(de)) continue; // цена не передана — в тексте ей не место
    out.push({ title_ru: title || "Вариант " + (out.length + 1), de, ru });
    if (out.length === 3) break;
  }
  return out;
}

function cleanLeadInput(raw) {
  const s = (x, n) => String(x ?? "").trim().slice(0, n);
  const l = raw && typeof raw === "object" ? raw : {};
  return {
    name: s(l.name, 120),
    service: s(l.service, 160),
    from_addr: s(l.from_addr, 250),
    to_addr: s(l.to_addr, 250),
    job_date: /^\d{4}-\d{2}-\d{2}$/.test(s(l.job_date, 10)) ? s(l.job_date, 10) : "",
    job_time: /^\d{1,2}:\d{2}$/.test(s(l.job_time, 5)) ? s(l.job_time, 5) : "",
    price: s(l.price, 80),
    source: s(l.source, 80),
    status: s(l.status, 40),
    note: s(l.note, 2500),
    company: s(l.company, 120),
    review_link: /^https?:\/\/\S+$/.test(s(l.review_link, 300)) ? s(l.review_link, 300) : "",
  };
}

async function generate(purpose, custom, lead) {
  const facts = [
    "Ziel der Nachricht: " + PURPOSES[purpose],
    custom ? "Zusätzliche Anweisung des Inhabers: " + custom : "",
    "Kunde: " + (lead.name || "(Name unbekannt)"),
    "Leistung: " + (lead.service || "(nicht angegeben)"),
    lead.from_addr ? "Adresse A: " + lead.from_addr : "",
    lead.to_addr ? "Adresse B: " + lead.to_addr : "",
    lead.job_date ? "Datum: " + lead.job_date + (lead.job_time ? " um " + lead.job_time + " Uhr" : "") : "",
    lead.price ? "price: " + lead.price : "price: (kein Preis übergeben)",
    lead.source ? "Quelle der Anfrage: " + lead.source : "",
    lead.review_link ? "Google-Bewertungslink: " + lead.review_link : "",
    "Firma (Unterschrift): " + (lead.company || "S&B Transport & Service"),
    lead.note ? "Notizen zur Anfrage:\n" + lead.note : "",
  ].filter(Boolean).join("\n");
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: facts }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 2200 },
      }),
    }
  );
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  return cleanVariants(JSON.parse(m[0]), lead.price);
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
  const purpose = Object.prototype.hasOwnProperty.call(PURPOSES, body.purpose)
    ? body.purpose : "first_reply";
  const custom = String(body.custom || "").trim().slice(0, 600);
  const lead = cleanLeadInput(body.lead);
  // Цена в текст — только для целей, где она уместна, и только из карточки.
  if (!["price_offer", "booking_confirm"].includes(purpose)) lead.price = "";
  if (purpose !== "review_request") lead.review_link = "";
  if (!slug) return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_request" }) };

  try {
    if (!(await verifyTenantUser(String(body.access_token || ""), slug))) {
      return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
    }
    const variants = await generate(purpose, custom, lead);
    if (!variants.length) {
      return { statusCode: 502, headers, body: JSON.stringify({ error: "no_variants" }) };
    }
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, variants }) };
  } catch (e) {
    console.error("reply-variants error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};

// Для локальных тестов чистой логики.
exports._cleanVariants = cleanVariants;
exports._cleanLeadInput = cleanLeadInput;
exports._PURPOSES = PURPOSES;
