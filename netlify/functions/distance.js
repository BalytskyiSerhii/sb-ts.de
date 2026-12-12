// S&B Tracker: distance/time between two addresses via Google Maps Distance Matrix.
// POST {from, to} -> {km, minutes, from_resolved, to_resolved} or {error}.
// Key stays server-side in Netlify env GOOGLE_MAPS_KEY.
exports.handler = async (event) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: cors, body: "POST only" };
  const KEY = process.env.GOOGLE_MAPS_KEY;
  if (!KEY) return { statusCode: 503, headers: cors, body: JSON.stringify({ error: "GOOGLE_MAPS_KEY not set" }) };
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "bad json" }) }; }
  const from = String(body.from || "").slice(0, 300).trim();
  const to = String(body.to || "").slice(0, 300).trim();
  if (!from || !to) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "from and to required" }) };
  const url = "https://maps.googleapis.com/maps/api/distancematrix/json?units=metric&mode=driving&language=de"
    + "&origins=" + encodeURIComponent(from) + "&destinations=" + encodeURIComponent(to) + "&key=" + KEY;
  try {
    const res = await fetch(url);
    const data = await res.json();
    const el = data?.rows?.[0]?.elements?.[0];
    if (data.status !== "OK" || !el || el.status !== "OK") {
      return { statusCode: 200, headers: cors, body: JSON.stringify({ error: "no route", detail: data.status || el?.status || "unknown" }) };
    }
    return {
      statusCode: 200, headers: { ...cors, "Content-Type": "application/json" },
      body: JSON.stringify({
        km: Math.round(el.distance.value / 100) / 10,
        minutes: Math.round(el.duration.value / 60),
        from_resolved: data.origin_addresses?.[0] || from,
        to_resolved: data.destination_addresses?.[0] || to,
      }),
    };
  } catch (e) {
    return { statusCode: 502, headers: cors, body: JSON.stringify({ error: "maps fetch failed" }) };
  }
};
