// ИИ-заполнение протокола вещей: перечень мебели клиента текстом
// и/или фото квартиры/мебели превращаются в позиции протокола.
// Работает как Netlify Function на sb-ts.de — там уже настроены
// GEMINI_API_KEY и доступ к Supabase, как у extract-lead.js.
// Трекер (app.sb-ts.de) вызывает её кросс-доменно, поэтому CORS открыт,
// но запрос обязан нести access_token вошедшего пользователя трекера
// и активный tenant_slug: случайный посетитель квоту Gemini не сожжёт.
// Цены функция НЕ выдумывает и вообще не возвращает.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const MAX_TEXT = 20000;
const MAX_FILES = 8;
const MAX_FILE_B64 = 1_400_000; // одно сжатое фото ~1 МБ
const MAX_TOTAL_B64 = 5_600_000; // тело Netlify Function ограничено ~6 МБ
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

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

const SYSTEM = `Du bist ein Assistent, der ein Übergabeprotokoll (Transportgut-Liste) für eine Transport- und Montagefirma in Deutschland vorbereitet.
Die Eingabe ist eine Möbelliste des Kunden als Text (Deutsch, Russisch, Ukrainisch oder Englisch) und/oder Fotos der Wohnung bzw. der Möbel.
Extrahiere jede einzelne Position: Gegenstand, Anzahl, Zustand.
WICHTIG: Alle Ausgabefelder (name, condition, damage_before, note) müssen
ausschließlich auf Deutsch sein, unabhängig von der Sprache der Eingabe.
Russische, ukrainische oder englische Bezeichnungen immer ins Deutsche
übersetzen, z. B. "диван" -> "Sofa", "шкаф" -> "Kleiderschrank",
"царапина слева" -> "Kratzer an der linken Seite". Keine kyrillischen
Zeichen in der Ausgabe. Eigennamen von Marken dürfen bleiben.
name: kurze deutsche Bezeichnung, z. B. "Kleiderschrank 3-türig", "Sofa 3-Sitzer", "Waschmaschine", "Umzugskarton". Maße nur übernehmen, wenn sie genannt oder klar erkennbar sind.
qty: Anzahl als Zahl; wenn nicht genannt, 1. Kartons und Kleinteile sinnvoll zusammenfassen, z. B. "Umzugskarton" mit der genannten Anzahl.
condition: kurzer deutscher Zustand NUR, wenn er genannt oder auf dem Foto klar sichtbar ist, z. B. "ohne sichtbare Schäden", "Gebrauchsspuren". Sonst leerer String.
damage_before: konkrete Vorschäden NUR, wenn genannt oder klar sichtbar, z. B. "Kratzer an der linken Seite". Nichts erfinden. Sonst leerer String.
note: kurze deutsche Bemerkung, z. B. "zerlegt transportieren", "Glasfront, Vorsicht". Sonst leerer String.
Keine Preise, keine Schätzungen, keine Positionen erfinden, die nicht in Text oder Foto vorkommen.
Antworte NUR mit JSON, ohne Markdown:
{"items":[{"name":"","qty":1,"condition":"","damage_before":"","note":""}]}`;

function cleanItems(v) {
  // Dokumente sind immer Deutsch: kyrillische Reste der KI verwerfen,
  // statt sie in ein deutsches Übergabeprotokoll zu übernehmen.
  const s = (x, n) => {
    const t = String(x ?? "").trim().slice(0, n);
    return /[\u0400-\u04FF]/.test(t) ? "" : t;
  };
  const list = v && Array.isArray(v.items) ? v.items : [];
  return list
    .map((it) => {
      const qty = Number(it && it.qty);
      return {
        name: s(it && it.name, 160),
        qty: Number.isFinite(qty) && qty > 0 ? Math.min(qty, 999) : 1,
        condition: s(it && it.condition, 200),
        damage_before: s(it && it.damage_before, 300),
        note: s(it && it.note, 300),
      };
    })
    .filter((it) => it.name)
    .slice(0, 120);
}

async function extract(text, files) {
  const parts = [{
    text: text
      ? `Möbelliste des Kunden:\n${text}`
      : "(kein Text, siehe Fotos der Wohnung / Möbel)",
  }];
  for (const f of files) parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 3000 },
      }),
    }
  );
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  return cleanItems(JSON.parse(m[0]));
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
  const rawFiles = Array.isArray(body.files) ? body.files.slice(0, MAX_FILES) : [];
  const files = [];
  let total = 0;
  for (const f of rawFiles) {
    const mime = String((f && f.mime) || "");
    const data = String((f && f.data) || "");
    if (!data) continue;
    if (!ALLOWED_MIME.includes(mime)) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_file_type" }) };
    }
    if (data.length > MAX_FILE_B64) {
      return { statusCode: 413, headers, body: JSON.stringify({ error: "file_too_large" }) };
    }
    total += data.length;
    files.push({ mime, data });
  }
  if (total > MAX_TOTAL_B64) {
    return { statusCode: 413, headers, body: JSON.stringify({ error: "files_too_large" }) };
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

    const items = await extract(text, files);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, items }) };
  } catch (e) {
    console.error("extract-inventory error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};

// Для локальных тестов чистой логики.
exports._cleanItems = cleanItems;
