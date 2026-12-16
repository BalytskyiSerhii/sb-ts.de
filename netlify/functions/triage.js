// AI lead triage: scores active leads for fit against the tenant's services, rates
// and policies. Clear junk (score < reject threshold) is auto-closed as lost with a
// reason (monitoring credits refunded); dubious leads get a warning badge; good
// leads get a fit badge. Runs as a Netlify Function on sb-ts.de.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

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

async function classifyLead(lead, tenant) {
  const s = tenant.settings || {};
  const mon = s.monitoring || {};
  const services = (mon.services && mon.services.length ? mon.services : ["Umzug", "Möbeltaxi", "Entrümpelung", "Möbelmontage", "Küchenmontage", "Hausmeisterservice", "Kurierdienste"]).join(", ");
  const r2 = s.rate_team2 || 100, r3 = s.rate_team3 || 130, rm = s.rate_moebeltaxi || 89;
  const sys = `Du bist ein Lead-Triage-Assistent für die Firma "${s.company_name || tenant.name}" (Transport- und Montagedienstleistungen, Deutschland).
Leistungen: ${services}. Basis: ${mon.base_city || "Gößweinstein"}, Kerngebiet ca. ${mon.radius_km || 60} km. Fernaufträge jeder Distanz werden angenommen (Fahrt hin und zurück, Festpreis nach Fotos) — Distanz allein ist KEIN Ablehnungsgrund.
Preise der Firma: Team 2 Personen + Transporter ${r2} €/Std, Team 3 Personen ${r3} €/Std, Möbeltaxi ${rm} €/Std (mind. 2 Std). Abrechnung ab Ankunft.
NICHT angeboten: Klavier-/Flügeltransport, Antiquitäten/Kunsttransporte, Lagerung/Einlagerung.
Ausnahme Webdesign: Anfragen nach Website-Erstellung/Homepage/Online-Shop sind gültige Leads für den Inhaber (Remote-Arbeit, Ort egal, typisches Budget 300-3.000 €). Solche Leads nach Konkretheit und Budget bewerten, nicht nach Transport-Preisen; fehlende Details sind hier ebenfalls nur "dubious", kein "junk".

Bewerte den Lead:
- score 70-100 ("good"): passt zu Leistungen und Preisen, konkreter Bedarf, realistisches Budget oder Budget offen.
- score 30-69 ("dubious"): möglich, aber Zweifel — Budget deutlich unter Firmenpreisen, sehr unkonkret, nur 1 Helfer gesucht, Datum lange vorbei, Anfrage wirkt wie Preisvergleich ohne Ernsthaftigkeit. WICHTIG: Wenige Informationen sind KEIN Ablehnungsgrund. Sucht eine Person erkennbar einen Dienstleister für eine angebotene Leistung (z. B. Möbelmontage, Transport, Umzugshilfe), ist der Lead mindestens "dubious" (40-69), auch wenn Details wie Datum, Budget oder Adresse fehlen — die Firma klärt Details per Nachricht. Fernaufträge, die die Firma an Partner weitergeben kann, sind ebenfalls mindestens "dubious".
- score 0-29 ("junk"): NUR bei klarem Ausschlussgrund — einzelner Helfer gegen geringe Barzahlung (bis ca. 25 €/Std), Verkauf/Verschenken, Werbung eines Anbieters, Klavier/Antiquitäten/Lagerung, Spam, Test, Leistung wird nicht angeboten, Anfrage ist eindeutig kein Kundenbedarf. Ohne einen solchen klaren Grund niemals unter 30 bewerten.
Antworte NUR mit JSON, ohne Markdown:
{"score":0-100,"verdict":"good/dubious/junk","reason":"1 kurzer Satz auf Russisch, warum"}`;
  const user = `Name: ${lead.name || ""}\nLeistung: ${lead.service || ""}\nVon: ${lead.from_addr || ""} Nach: ${lead.to_addr || ""}\nDatum: ${lead.job_date || ""}\nPreis/Budget: ${lead.price || ""}\nQuelle: ${lead.source || ""}\nNotiz: ${String(lead.note || "").slice(0, 1200)}`;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 300 },
    }),
  });
  if (!res.ok) throw new Error("Gemini " + res.status);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  const v = JSON.parse(m[0]);
  const score = Math.max(0, Math.min(100, Number(v.score) || 0));
  return {
    score,
    verdict: ["good", "dubious", "junk"].includes(v.verdict) ? v.verdict : score >= 70 ? "good" : score >= 30 ? "dubious" : "junk",
    reason: String(v.reason || "").slice(0, 300),
  };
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
  if (!slug) return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_request" }) };
  const bearer = String(event.headers.authorization || event.headers.Authorization || "").replace(/^Bearer\s+/i, "");
  if (!hasMonitorSecret(event) && !(await verifyTenantUser(String(body.access_token || bearer), slug))) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: "unauthorized" }) };
  }
  const onlyIds = Array.isArray(body.lead_ids) ? body.lead_ids.filter(x => Number.isInteger(x)).slice(0, 30) : null;

  try {
    const tRes = await sbFetch(`tenants?slug=eq.${encodeURIComponent(slug)}&select=id,name,settings,active`);
    const tRows = await tRes.json().catch(() => []);
    const tenant = Array.isArray(tRows) && tRows[0] && tRows[0].active !== false ? tRows[0] : null;
    if (!tenant) return { statusCode: 404, headers, body: JSON.stringify({ error: "tenant_not_found" }) };
    const tri = tenant.settings?.triage || {};
    if (tri.enabled === false) return { statusCode: 200, headers, body: JSON.stringify({ ok: true, skipped: "triage_disabled", results: [] }) };
    const rejectBelow = Number(tri.reject_below) || 30;

    let q = `leads?tenant_id=eq.${tenant.id}&status=in.(new,waiting_photos,quote_sent)&select=*&order=created_at.asc&limit=15`;
    if (onlyIds && onlyIds.length) q = `leads?tenant_id=eq.${tenant.id}&id=in.(${onlyIds.join(",")})&select=*`;
    else q += `&ai_score=is.null`;
    const lRes = await sbFetch(q);
    const leads = await lRes.json().catch(() => []);
    if (!Array.isArray(leads) || !leads.length) return { statusCode: 200, headers, body: JSON.stringify({ ok: true, results: [], remaining: 0 }) };

    const results = [];
    for (const lead of leads) {
      let v;
      try { v = await classifyLead(lead, tenant); }
      catch (e) { results.push({ lead_id: lead.id, verdict: "error" }); continue; }
      const patch = { ai_score: v.score, ai_verdict: v.verdict, ai_reason: v.reason };
      let action = "scored";
      if (v.score < rejectBelow && ["new", "waiting_photos", "quote_sent"].includes(lead.status)) {
        patch.status = "lost";
        patch.note = `${lead.note ? lead.note + "\n" : ""}🤖 ИИ-чистка: закрыт как неподходящий (${v.score}/100). ${v.reason}`;
        action = "auto_lost";
        if (Number(lead.mon_charge || 0) > 0 && !lead.mon_refunded) {
          await sbFetch("rpc/monitoring_refund_service", { method: "POST", body: JSON.stringify({ p_lead_id: lead.id }) }).catch(() => {});
          action = "auto_lost_refunded";
        }
      }
      await sbFetch(`leads?id=eq.${lead.id}`, { method: "PATCH", body: JSON.stringify(patch) }).catch(() => {});
      results.push({ lead_id: lead.id, name: lead.name, score: v.score, verdict: v.verdict, action, reason: v.reason });
    }
    const rRes = await sbFetch(`leads?tenant_id=eq.${tenant.id}&status=in.(new,waiting_photos,quote_sent)&ai_score=is.null&select=id`);
    const rRows = await rRes.json().catch(() => []);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, results, remaining: Array.isArray(rRows) ? rRows.length : 0 }) };
  } catch (e) {
    console.error("triage error", e && e.message);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "server" }) };
  }
};
