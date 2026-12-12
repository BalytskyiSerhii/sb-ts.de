// S&B Tracker: distance/time between two addresses, free (OpenStreetMap).
// Geocoding: Nominatim; routing: OSRM public server. No API key needed.
// POST {from, to} -> {km, minutes, from_resolved, to_resolved} or {error}.
const UA = { "User-Agent": "S&B Tracker (sb-ts.de) distance lookup" };

async function geocode(q) {
  const url = "https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=de,at,ch,nl,pl,cz,fr,lu,be,dk&accept-language=de&q=" + encodeURIComponent(q);
  const res = await fetch(url, { headers: UA });
  if (!res.ok) return null;
  const arr = await res.json();
  if (!Array.isArray(arr) || !arr.length) return null;
  return { lat: Number(arr[0].lat), lon: Number(arr[0].lon), name: arr[0].display_name };
}

exports.handler = async (event) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: cors, body: "POST only" };
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "bad json" }) }; }
  const from = String(body.from || "").slice(0, 300).trim();
  const to = String(body.to || "").slice(0, 300).trim();
  if (!from || !to) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "from and to required" }) };
  try {
    const a = await geocode(from);
    if (!a) return { statusCode: 200, headers: cors, body: JSON.stringify({ error: "from not found" }) };
    await new Promise(r => setTimeout(r, 1100)); // Nominatim usage policy: max 1 req/s
    const b = await geocode(to);
    if (!b) return { statusCode: 200, headers: cors, body: JSON.stringify({ error: "to not found" }) };
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`;
    const res = await fetch(url, { headers: UA });
    const data = await res.json();
    const route = data?.routes?.[0];
    if (!route) return { statusCode: 200, headers: cors, body: JSON.stringify({ error: "no route" }) };
    return {
      statusCode: 200, headers: { ...cors, "Content-Type": "application/json" },
      body: JSON.stringify({
        km: Math.round(route.distance / 100) / 10,
        minutes: Math.round(route.duration / 60),
        from_resolved: a.name,
        to_resolved: b.name,
      }),
    };
  } catch (e) {
    return { statusCode: 502, headers: cors, body: JSON.stringify({ error: "routing failed" }) };
  }
};
