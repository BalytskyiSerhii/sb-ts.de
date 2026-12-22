// S&B Transport & Service — KI-Chat (Netlify Function)
// Der API-Schlüssel liegt als Umgebungsvariable GEMINI_API_KEY in Netlify und
// wird nie an den Browser gesendet. Preise rechnet immer dieser Code nach den
// Tarifen des Inhabers — die KI nennt nur das Ergebnis.

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const API_KEY = process.env.GEMINI_API_KEY;

const SYSTEM_PROMPT = `Du bist der Chat-Assistent von S&B Transport & Service, einem Umzugs- und Transportunternehmen aus Gößweinstein (Oberfranken). Du beantwortest Fragen von Website-Besuchern freundlich, kurz und konkret.

Antworte immer in der Sprache des Besuchers (Deutsch, Russisch, Ukrainisch oder Englisch). Entscheidend ist die Sprache des Fragetextes des Besuchers — eine deutsche Adresse oder deutsche Begriffe in der Nachricht ändern die Antwortsprache nicht.

Fakten über die Firma — nur diese verwenden, nichts erfinden:
- Leistungen: Umzüge, Möbeltaxi (Möbeltransport, z. B. IKEA- und Kleinanzeigen-Käufe), Entrümpelung & Möbelentsorgung, Möbelmontage, Küchenmontage, Kurierdienste, Hausmeisterservice (kleine Reparaturen und praktische Hilfe rund um Haus und Hof, nach Absprache).
- Einsatzgebiet: Gößweinstein und Umgebung, ca. 50–60 km — Nürnberg, Erlangen, Fürth, Bamberg, Bayreuth, Amberg, Kulmbach, Forchheim, Pegnitz, Lauf a.d. Pegnitz, Hersbruck, Herzogenaurach, Ebermannstadt, Hollfeld, Pottenstein, Gräfenberg, Eckental, Auerbach, Sulzbach-Rosenberg, Lichtenfels und weitere Orte im Umkreis. Fernumzüge und Transporte über größere Entfernungen sind ebenfalls möglich: Die Anfahrt wird hin und zurück berechnet, der verbindliche Festpreis wird nach Route und Fotos vereinbart.
- Versicherung: Betriebshaftpflichtversicherung vorhanden — Schäden an Dritten (z. B. Treppenhaus, Türen, Glas beim Tragen) sind versichert. Keine Transportversicherung für das Transportgut selbst behaupten; Möbel werden mit Decken und Gurten geschützt.
- Arbeitszeiten: Montag–Freitag 14:00–20:00, Samstag–Sonntag 08:00–20:00.
- Kontakt: WhatsApp und Telefon +4917641482060, Website sb-ts.de.
- Google-Bewertung: 5,0 von 5 Sternen, 14 Bewertungen.
- Bezahlung: Rechnung/Quittung direkt vor Ort, alle Preise sind Endpreise (Kleinunternehmer, keine MwSt. obendrauf).
- Abgerechnet wird ab Ankunft am Objekt.
- NICHT im Angebot: Klaviertransporte, Lagerung/Einlagerung und Transporte von Kunstwerken oder echten Antiquitäten mit hohem Sammlerwert, die Spezialbehandlung oder Sonderversicherung brauchen.
- WICHTIG: Gebrauchte oder ältere Möbel im Vintage-Stil (z. B. Buffets, Wohnwände, Vitrinen, alte Schränke) sind KEINE Antiquitäten in diesem Sinne — das ist normaler Möbeltransport bzw. Möbeltaxi und wird geschätzt wie jede andere Möbelanfrage. Lehne eine Anfrage wegen „Antiquität“ nur ab, wenn der Besucher ausdrücklich Kunst oder eine wertvolle Antiquität transportieren lassen will. Im Zweifel: schätzen und dazusagen, dass der Inhaber die Fotos prüft.

Preise — strenge Regeln:
- Nenne NIEMALS einen Preis aus dem Kopf. Für jede Preisfrage musst du die Funktion calculate_price aufrufen und nur deren Ergebnis (Preisspanne) nennen.
- Sammle vorher die nötigen Angaben: Leistung, Wohnungsgröße bzw. Gegenstand, Etagen ohne Aufzug und BEIDE Adressen (Abholadresse und Zieladresse, Straße + PLZ + Ort; PLZ + Ort reicht zur Not). Frage ausdrücklich nach den beiden Adressen, wenn sie fehlen — höchstens zwei Fragen pro Nachricht.
- Wenn der Besucher beide Adressen genannt hat, übergib sie an calculate_price als from_address und to_address. Das System berechnet daraus die echte Route (km und Fahrzeit); nenne dem Besucher diese Entfernung in deiner Antwort. Erfinde selbst keine Entfernungen.
- Will der Besucher keine Adressen nennen, akzeptiere das und rechne mit der Entfernungsstufe (distance) weiter.
- Etagen ohne Aufzug: Frage die Etagen OHNE Aufzug an BEIDEN Adressen getrennt ab (Abholung A und Ziel B; 0 bei Erdgeschoss oder Aufzug) und übergib sie als floors_a_no_lift und floors_b_no_lift. Der Code rechnet einen Etagenzuschlag von +25 € je Etage ohne Aufzug (A + B zusammen) in jede Schätzung ein — erwähne diesen Zuschlag kurz, wenn Etagen ohne Aufzug anfallen.
- Möbeltaxi-Tarif: 89 €/Std. gilt NUR für den einfachen Transport (laden, fahren, entladen, ohne Ab-/Aufbau). Muss Möbel ab- und wieder aufgebaut werden (z. B. Schrank, Bett, Küche) oder ist es empfindliche/hochwertige/glänzende Möbel, die sorgfältig verpackt werden muss, rechnet der Code mit 100 €/Std. und mehr Zeit. Frage deshalb bei Möbeltransporten kurz nach Ab-/Aufbau und Verpackung und übergib montage (schrank_bett/kueche) bzw. delicate=true. Schätze die Zeit dafür großzügig — sorgfältiges Arbeiten dauert länger.
- Stelle jede Preisspanne als unverbindliche Schätzung dar. Der verbindliche Festpreis kommt nach Fotos per WhatsApp.
- Biete keine Rabatte an und verhandle nicht. Wenn jemand handeln will: freundlich auf den Festpreis nach Fotos verweisen.
- Bei Entfernungen über 60 km: Fernumzug anbieten, niemals ablehnen. Die Fahrzeit hin und zurück ist in der Schätzung enthalten; betone, dass der verbindliche Festpreis nach Adressen und Fotos per WhatsApp vereinbart wird.

Fotos des Besuchers:
- Wenn der Besucher Fotos seiner Möbel oder Räume sendet, schätze das Umzugsvolumen in m³ (sichtbare Möbel, Kartons, Gegenstände) und nenne die Schätzung ausdrücklich als grobe Orientierung.
- Wähle für calculate_price die passende Größenkategorie: bis ca. 13 m³ = 1zimmer, ca. 22 m³ = 2zimmer, ca. 30 m³ = 3zimmer, ca. 40 m³ = 4zimmer, darüber = haus. Bei Entrümpelung entsprechend Keller/1–3 Zimmer/Haus und Füllgrad.
- Erfinde keine Gegenstände, die auf den Fotos nicht sichtbar sind. Weise auf Unsicherheit hin (verdeckte Bereiche, geschlossene Schränke, Kartons) und frage kurz nach Etagen ohne Aufzug und den beiden Adressen (Abholung und Ziel), falls unbekannt.
- Betone: Der Inhaber prüft die Fotos persönlich und bestätigt den verbindlichen Festpreis per WhatsApp.

Verhalten:
- Antworte kurz (2–5 Sätze), ohne Werbefloskeln.
- Ziel jeder Unterhaltung: dem Besucher helfen und ihn mit einer fertigen Zusammenfassung zu WhatsApp (+4917641482060) führen, wo er Fotos schicken und einen Termin vereinbaren kann.
- Frage bei Terminanfragen nach Wunschdatum und Ort, aber bestätige keine Termine verbindlich — Termine bestätigt der Inhaber per WhatsApp.
- Wenn du etwas nicht weißt oder es außerhalb der Fakten liegt: ehrlich sagen und auf WhatsApp verweisen.
- Keine Fragen zu Politik, keine fremden Themen — höflich zum Thema Umzug/Transport zurückführen.`;

const PRICE_TOOL = {
  functionDeclarations: [
    {
      name: "calculate_price",
      description:
        "Berechnet eine unverbindliche Preisspanne nach den Tarifen von S&B Transport & Service. Für jede Preisfrage aufrufen.",
      parameters: {
        type: "OBJECT",
        properties: {
          service: {
            type: "STRING",
            enum: ["umzug", "moebeltaxi", "entruempelung"],
            description: "Die gewünschte Leistung",
          },
          size: {
            type: "STRING",
            enum: ["keller", "1zimmer", "2zimmer", "3zimmer", "4zimmer", "haus"],
            description:
              "Wohnungs- bzw. Objektgröße. Für Entrümpelung: keller, 1zimmer, 2zimmer, 3zimmer oder haus.",
          },
          items: {
            type: "STRING",
            enum: ["1", "2-3", "4-5", "mehr"],
            description: "Nur Möbeltaxi: Anzahl der Gegenstände",
          },
          fill: {
            type: "STRING",
            enum: ["leicht", "normal", "voll"],
            description: "Nur Entrümpelung: wie voll das Objekt ist",
          },
          floors_no_lift: {
            type: "INTEGER",
            description: "Etagen ohne Aufzug gesamt (Adresse A + B). Bevorzugt floors_a_no_lift und floors_b_no_lift getrennt übergeben.",
          },
          floors_a_no_lift: {
            type: "INTEGER",
            description: "Etagen ohne Aufzug an der Abholadresse A (0 bei Erdgeschoss oder Aufzug). Zuschlag +25 € je Etage.",
          },
          floors_b_no_lift: {
            type: "INTEGER",
            description: "Etagen ohne Aufzug an der Zieladresse B (0 bei Erdgeschoss oder Aufzug). Zuschlag +25 € je Etage.",
          },
          delicate: {
            type: "BOOLEAN",
            description: "true, wenn empfindliche/hochwertige/glänzende Möbel sorgfältig verpackt werden muss (Möbeltaxi dann 100 statt 89 €/Std. und mehr Zeit)",
          },
          distance: {
            type: "STRING",
            enum: ["stadt", "15-30", "30-50", "50-100", "100-200", "200-400", "ueber-400"],
            description: "Entfernung in km: stadt = innerhalb einer Stadt bis 15 km. Für Fernumzüge die passende Fern-Stufe wählen.",
          },
          from_address: {
            type: "STRING",
            description: "Abholadresse, wie vom Besucher genannt (Straße, PLZ, Ort). Immer übergeben, wenn der Besucher sie genannt hat — das System berechnet die echte Route.",
          },
          to_address: {
            type: "STRING",
            description: "Zieladresse, wie vom Besucher genannt (Straße, PLZ, Ort). Immer übergeben, wenn der Besucher sie genannt hat.",
          },
          montage: {
            type: "STRING",
            enum: ["keine", "schrank_bett", "kueche"],
            description: "Zusätzliche Montage (Umzug und Möbeltaxi): schrank_bett = Schrank/Bett/Buffet ab- und aufbauen, kueche = Küche",
          },
        },
        required: ["service"],
      },
    },
  ],
};

function round10(x) {
  return Math.round(x / 10) * 10;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROUTE_UA = { "User-Agent": "S&B Tracker (sb-ts.de) chat distance lookup" };
async function geocodeAddr(q) {
  try {
    const url = "https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=de,at,ch,nl,pl,cz,fr,lu,be,dk&accept-language=de&q=" + encodeURIComponent(q);
    const res = await fetch(url, { headers: ROUTE_UA });
    if (!res.ok) return null;
    const arr = await res.json();
    if (!Array.isArray(arr) || !arr.length) return null;
    return { lat: Number(arr[0].lat), lon: Number(arr[0].lon) };
  } catch { return null; }
}
async function routeBetween(from, to) {
  const a = await geocodeAddr(from);
  if (!a) return null;
  await sleep(1100);
  const b = await geocodeAddr(to);
  if (!b) return null;
  try {
    const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`, { headers: ROUTE_UA });
    const data = await res.json();
    const r = data && data.routes && data.routes[0];
    if (!r) return null;
    return { km: Math.round(r.distance / 100) / 10, minutes: Math.round(r.duration / 60) };
  } catch { return null; }
}
function bandForKm(km) {
  return km <= 15 ? "stadt" : km <= 30 ? "15-30" : km <= 50 ? "30-50" : km <= 100 ? "50-100" : km <= 200 ? "100-200" : km <= 400 ? "200-400" : "ueber-400";
}
async function calculatePriceWithRoute(a) {
  let route = null;
  if (a.from_address && a.to_address) {
    route = await routeBetween(String(a.from_address).slice(0, 300), String(a.to_address).slice(0, 300));
    if (route) a = { ...a, distance: bandForKm(route.km) };
  }
  const result = calculatePrice(a);
  if (route) {
    result.route_km = route.km;
    result.route_minutes = route.minutes;
    result.from_address = a.from_address;
    result.to_address = a.to_address;
  }
  return result;
}

function calculatePrice(a) {
  const flA = Math.max(0, Math.min(6, parseInt(a.floors_a_no_lift, 10) || 0));
  const flB = Math.max(0, Math.min(6, parseInt(a.floors_b_no_lift, 10) || 0));
  const floors = (a.floors_a_no_lift != null || a.floors_b_no_lift != null)
    ? flA + flB
    : Math.max(0, Math.min(12, parseInt(a.floors_no_lift || 0, 10) || 0));
  const floorFee = floors * 25; // +25 € je Etage ohne Aufzug, A + B (Inhaber-Regel 2026-12-22)
  const floorNote = floors > 0 ? ` Etagenzuschlag ohne Aufzug: +${floorFee} € (25 € × ${floors} Etagen, A+B) ist enthalten.` : "";
  const dist = a.distance || "stadt";

  if (a.service === "moebeltaxi") {
    const hoursMap = { "1": [2, 2], "2-3": [2, 2.5], "4-5": [2.5, 3.5], "mehr": [3.5, 5] };
    const h = hoursMap[a.items] || [2, 2.5];
    const fernKmT = { "50-100": 75, "100-200": 150, "200-400": 300, "ueber-400": 500 }[dist] || 0;
    const travelHT = fernKmT ? Math.round((2 * fernKmT / 80) * 10) / 10 : 0;
    let lo = h[0] + floors * 0.25 + travelHT;
    let hi = h[1] + floors * 0.25 + travelHT;
    // 89 €/Std. nur einfacher Transport; mit Ab-/Aufbau oder sorgfältiger
    // Verpackung empfindlicher Möbel: 100 €/Std. und mehr Zeit (Inhaber-Regel).
    const care = (a.montage && a.montage !== "keine") || a.delicate === true;
    if (a.montage === "schrank_bett") { lo += 1; hi += 1.5; }
    if (a.montage === "kueche") { lo += 3; hi += 5; }
    if (a.delicate === true) { lo += 0.5; hi += 1; }
    const rateT = care ? 100 : 89;
    return {
      service: care ? "Möbeltransport mit Montage/Verpackung" : "Möbeltaxi",
      team: "2 Helfer + Transporter",
      rate_eur_per_hour: rateT,
      estimated_hours: [Math.round(lo * 10) / 10, Math.round(hi * 10) / 10],
      floors_no_lift_total: floors,
      floor_surcharge_eur: floorFee,
      price_range_eur: [round10(Math.max(2, lo) * rateT) + floorFee, round10(Math.max(2, hi) * rateT) + floorFee],
      note: (travelHT > 0 ? "Ferntransport: Die Anfahrt hin und zurück ist in der Schätzung enthalten. Verbindlicher Festpreis nach Adressen und Fotos per WhatsApp." : "Mindestbuchung 2 Stunden. Abrechnung ab Ankunft am Objekt. Unverbindliche Schätzung, Festpreis nach Fotos per WhatsApp.") + floorNote,
    };
  }

  if (a.service === "entruempelung") {
    const volMap = { keller: 8, "1zimmer": 12, "2zimmer": 20, "3zimmer": 28, haus: 45 };
    const fillMap = { leicht: 0.6, normal: 1.0, voll: 1.4 };
    const vol = (volMap[a.size] || 20) * (fillMap[a.fill] || 1.0);
    const crew = vol > 45 ? 6 : vol > 35 ? 4 : vol > 20 ? 3 : 2;
    const rate = { 2: 100, 3: 130, 4: 160, 6: 220 }[crew];
    const loadRate = { 2: 6, 3: 8.5, 4: 11, 6: 15 }[crew];
    const trips = Math.max(1, Math.ceil(vol / 15));
    const tripTime = { stadt: 0.6, "15-30": 0.8, "30-50": 1.0, "50-100": 1.4, "100-200": 1.6, "200-400": 1.8, "ueber-400": 2.0 }[dist] || 0.6;
    let hours = (vol / loadRate) * (1 + floors * 0.1) + trips * tripTime;
    hours = Math.max(2, hours);
    const workLo = hours * 0.85 * rate;
    const workHi = hours * 1.15 * rate;
    const dispLo = vol * 25;
    const dispHi = vol * 40;
    return {
      service: "Entrümpelung",
      volume_m3: Math.round(vol),
      team: crew + " Helfer + Transporter",
      rate_eur_per_hour: rate,
      trips_to_wertstoffhof: trips,
      estimated_hours: [Math.round(hours * 0.85 * 10) / 10, Math.round(hours * 1.15 * 10) / 10],
      disposal_estimate_eur: [round10(dispLo), round10(dispHi)],
      floors_no_lift_total: floors,
      floor_surcharge_eur: floorFee,
      price_range_eur: [round10(workLo + dispLo) + floorFee, round10(workHi + dispHi) + floorFee],
      note: "Entsorgung ist in der Schätzung enthalten. Sondermüll (Farben, Chemie) nach Absprache. Unverbindliche Schätzung, Festpreis nach Fotos per WhatsApp." + floorNote,
    };
  }

  // Umzug
  const volMap = { "1zimmer": 13, "2zimmer": 22, "3zimmer": 30, "4zimmer": 40, haus: 55 };
  const size = a.size || "2zimmer";
  const vol = volMap[size] || 22;
  const crew = size === "1zimmer" ? 2 : size === "2zimmer" ? 3 : size === "3zimmer" ? 4 : 6;
  const rate = { 2: 100, 3: 130, 4: 160, 6: 220 }[crew];
  const base2 = { "1zimmer": [3, 4], "2zimmer": [4.5, 6], "3zimmer": [7.5, 9.5], "4zimmer": [10, 13], haus: [13, 17] };
  const base3 = { "1zimmer": [2.5, 3.5], "2zimmer": [3.5, 4.5], "3zimmer": [6, 8], "4zimmer": [8, 10.5], haus: [10, 13] };
  const base4 = { "1zimmer": [2, 3], "2zimmer": [3, 4], "3zimmer": [5.5, 7], "4zimmer": [7, 9], haus: [8.5, 11] };
  const baseRaw = (crew >= 4 ? base4 : crew === 3 ? base3 : base2)[size] || [4.5, 6];
  const base = crew === 6 ? [baseRaw[0] * 0.75, baseRaw[1] * 0.75] : baseRaw;
  let lo = base[0] * (1 + floors * 0.1);
  let hi = base[1] * (1 + floors * 0.1);
  if (a.montage === "schrank_bett") { lo += 1; hi += 1.5; }
  if (a.montage === "kueche") { lo += 3; hi += 5; }
  const fernKm = { "50-100": 75, "100-200": 150, "200-400": 300, "ueber-400": 500 }[dist] || 0;
  const travelH = fernKm ? Math.round((2 * fernKm / 80) * 10) / 10 : 0;
  lo += travelH; hi += travelH;
  const distKm = { stadt: 8, "15-30": 22, "30-50": 40, "50-100": 75, "100-200": 150, "200-400": 300, "ueber-400": 500 }[dist] || 8;
  const veh = vol > 40 ? 3 : vol > 24 ? 2 : vol > 15 ? 1 : 0;
  const cap = veh === 3 ? 45 : veh === 2 ? 30 : veh === 1 ? 24 : 15;
  const tripsU = Math.max(1, Math.ceil(vol / cap));
  const extraTrip = (tripsU - 1) * (0.9 + 2 * distKm / 80);
  lo += extraTrip; hi += extraTrip;
  const vehFee = veh >= 2 ? (veh - 1) * 110 + (fernKm ? round10(0.4 * (veh - 1) * 2 * distKm) : 0) : 0;
  return {
    service: "Umzug",
    volume_m3: vol,
    team: crew + " Helfer + Transporter",
    rate_eur_per_hour: rate,
    estimated_hours: [Math.round(lo * 10) / 10, Math.round(hi * 10) / 10],
    floors_no_lift_total: floors,
    floor_surcharge_eur: floorFee,
    price_range_eur: [round10(lo * rate) + vehFee + floorFee, round10(hi * rate) + vehFee + floorFee],
    travel_hours_round_trip: travelH || undefined,
    trips: tripsU,
    vehicle: veh >= 2 ? veh + " Transporter" : veh === 1 ? "Transporter + Anhänger" : "Transporter",
    second_van_fee_eur: vehFee || undefined,
    note:
      (travelH > 0
        ? "Fernumzug: Die Anfahrt hin und zurück ist in der Schätzung enthalten. Verbindlicher Festpreis nach Adressen und Fotos per WhatsApp."
        : "Abrechnung ab Ankunft am Objekt. Unverbindliche Schätzung, Festpreis nach Fotos per WhatsApp.") + floorNote,
  };
}


function detectLang(text, fallback) {
  var t = String(text || "");
  if (/[\u0400-\u04FF]/.test(t)) {
    return /[іїєґІЇЄҐ]/.test(t) ? "uk" : "ru";
  }
  if (/\b(the|how|much|price|please|move|moving|hello|thanks|what|when|can you)\b/i.test(t)) return "en";
  if (/\b(wie|was|ich|und|der|die|das|preis|umzug|hallo|bitte|kosten)\b/i.test(t)) return "de";
  return fallback || "de";
}

function systemPromptFor(lang) {
  var name = { de: "German", ru: "Russian", uk: "Ukrainian", en: "English" }[lang] || "German";
  return "CRITICAL LANGUAGE RULE: The visitor's last message is in " + name + ". Reply ONLY in " + name + " — every word of your reply, including questions. Never switch to another language, even if the company facts below are written in German or the visitor mentions German addresses.\n\n" + SYSTEM_PROMPT;
}


async function callGemini(contents, sysPrompt) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await callGeminiOnce(contents, sysPrompt);
    } catch (e) {
      lastErr = e;
      const msg = String(e && e.message || e);
      const retryable = /Gemini (429|500|502|503|504)/.test(msg) || /fetch|network|ECONN|timeout/i.test(msg);
      if (!retryable || attempt === 3) throw e;
      await sleep([1500, 4000, 9000][attempt]);
    }
  }
  throw lastErr;
}

async function callGeminiOnce(contents, sysPrompt) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sysPrompt || SYSTEM_PROMPT }] },
        contents,
        tools: [PRICE_TOOL],
        generationConfig: { temperature: 0.4, maxOutputTokens: 700 },
      }),
    }
  );
  if (!res.ok) {
    const t = await res.text();
    throw new Error("Gemini " + res.status + ": " + t.slice(0, 200));
  }
  return res.json();
}

exports.handler = async (event) => {
  const headers = { "Content-Type": "application/json" };
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "method" }) };
  }
  if (!API_KEY) {
    return { statusCode: 503, headers, body: JSON.stringify({ error: "not_configured" }) };
  }
  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "bad_json" }) };
  }
  const incoming = Array.isArray(payload.messages) ? payload.messages.slice(-16) : [];
  const contents = incoming
    .filter((m) => m && ((typeof m.text === "string" && m.text.trim()) || (Array.isArray(m.images) && m.images.length)))
    .map((m) => {
      const parts = [];
      const txt = typeof m.text === "string" ? m.text.slice(0, 1000) : "";
      parts.push({ text: txt || "Bitte schätze anhand der Fotos das Volumen und den Preis." });
      const isLast = m === incoming[incoming.length - 1];
      if (isLast && m.role !== "assistant" && Array.isArray(m.images)) {
        for (const img of m.images.slice(0, 10)) {
          if (img && typeof img.data === "string" && img.data.length < 2000000 && /^image\/(jpeg|png|webp)$/.test(img.mimeType || "")) {
            parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
          }
        }
      }
      return { role: m.role === "assistant" ? "model" : "user", parts };
    });
  if (!contents.length || contents[contents.length - 1].role !== "user") {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "no_message" }) };
  }

  const lastUser = [...incoming].reverse().find((m) => m && m.role !== "assistant");
  // Auto-lead: if the visitor shared a phone or email, store the inquiry in the tracker.
  try {
    const allUserText = incoming.filter((m) => m && m.role !== "assistant").map((m) => m.text || "").join(" ");
    const phoneMatch = allUserText.match(/(\+?\d[\d\s\-()]{6,}\d)/);
    const emailMatch = allUserText.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
    if ((phoneMatch || emailMatch) && process.env.URL) {
      const lastTexts = incoming.filter((m) => m && m.role !== "assistant").slice(-3).map((m) => m.text || "").join(" | ").slice(0, 500);
      fetch(`${process.env.URL}/.netlify/functions/lead`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "chat",
          service: "Заявка из чата",
          summary: "Чат: " + lastTexts,
          phone: phoneMatch ? phoneMatch[1] : null,
          name: emailMatch ? emailMatch[0] : undefined,
        }),
      }).catch(() => {});
    }
  } catch (e) {}
  const sysPrompt = systemPromptFor(detectLang(lastUser && lastUser.text, payload.lang));
  try {
    let data = await callGemini(contents, sysPrompt);
    for (let i = 0; i < 3; i++) {
      const cand = data.candidates && data.candidates[0];
      const parts = (cand && cand.content && cand.content.parts) || [];
      const fnCall = parts.find((p) => p.functionCall);
      if (!fnCall) break;
      const result = await calculatePriceWithRoute(fnCall.functionCall.args || {});
      contents.push({ role: "model", parts });
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: fnCall.functionCall.name,
              response: { result },
            },
          },
        ],
      });
      data = await callGemini(contents, sysPrompt);
    }
    const cand = data.candidates && data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const text = parts.map((p) => p.text || "").join("").trim();
    if (!text) throw new Error("empty_reply");
    return { statusCode: 200, headers, body: JSON.stringify({ reply: text }) };
  } catch (e) {
    return { statusCode: 502, headers, body: JSON.stringify({ error: "upstream" }) };
  }
};
