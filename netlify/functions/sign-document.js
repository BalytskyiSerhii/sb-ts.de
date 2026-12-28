// S&B Tracker: подпись клиента по ссылке (2026-12-19, пакет 1.4.0).
// Деплоится в Netlify Functions сайта sb-ts.de рядом с helper-doc.js:
// там уже настроены SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY.
//
// Клиент без аккаунта открывает app/sign.html#t=<токен> и подписывает
// договор/протокол пальцем. Токен в базе — только SHA-256 хэш
// (signed_documents.token_hash), срок expires_at, ссылка одноразовая:
// после подписи status='signed' и повторное открытие отклоняется.
// Anon прямого доступа к таблице не имеет (RLS, миграция
// 2026-12-19-client-signing.sql): клиент видит только свой документ,
// который эта функция отдаёт по токену. Аудит: время, IP, user-agent,
// хэш подписанного текста.
"use strict";
const crypto = require("crypto");

let webpush = null;
try { webpush = require("web-push"); } catch (e) { /* push необязателен */ }

const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
if (webpush && VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails("mailto:balytskyiserhii@gmail.com", VAPID_PUBLIC, VAPID_PRIVATE);
}

const ALLOWED_ORIGINS = ["https://app.sb-ts.de", "https://sb-ts.de", "https://www.sb-ts.de"];
function corsHeaders(event) {
  const origin = (event.headers && (event.headers.origin || event.headers.Origin)) || "";
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : "https://app.sb-ts.de",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  };
}
function reply(event, statusCode, obj) {
  return { statusCode, headers: corsHeaders(event), body: JSON.stringify(obj) };
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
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
async function sbRows(path) {
  const res = await sbFetch(path);
  if (!res.ok) throw new Error("Supabase REST " + res.status);
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) throw new Error("Supabase REST: unexpected response");
  return rows;
}

const DOC_SELECT =
  "id,tenant_id,lead_id,protocol_id,doc_type,number,title,body_text,body_hash," +
  "snapshot,status,expires_at,client_name,signer_name,signed_at,created_at";

async function findByToken(token) {
  const rows = await sbRows(
    "signed_documents?token_hash=eq." + sha256Hex(token) +
    "&select=" + DOC_SELECT + "&limit=1");
  return rows[0] || null;
}

// Состояние ссылки для клиента: pending / signed / revoked / expired / invalid.
function docState(doc, now) {
  if (!doc) return "invalid";
  if (doc.status === "signed") return "signed";
  if (doc.status === "revoked") return "revoked";
  if (new Date(doc.expires_at).getTime() <= now.getTime()) return "expired";
  return "pending";
}

function publicDoc(doc) {
  // Клиенту — только его документ: текст, номер, срок. Никаких чужих
  // данных, внутренних id тенанта и аудита в ответ не кладём.
  return {
    doc_type: doc.doc_type,
    number: doc.number,
    title: doc.title,
    body_text: doc.body_text,
    client_name: doc.client_name || "",
    expires_at: doc.expires_at,
    company: (doc.snapshot && doc.snapshot.company) || {},
    requires_early_consent: !!(doc.snapshot && doc.snapshot.requires_early_consent),
  };
}

function clientIp(event) {
  const h = event.headers || {};
  const fwd = h["x-forwarded-for"] || h["X-Forwarded-For"] || "";
  const first = String(fwd).split(",")[0].trim();
  return (first || h["x-nf-client-connection-ip"] || h["client-ip"] || "")
    .slice(0, 64) || null;
}

function validSignatureImage(s) {
  return typeof s === "string" &&
    /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s) &&
    s.length >= 500 && s.length <= 400000;
}

async function sendPush(tenantId, doc) {
  if (!webpush || !VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const subs = await sbRows(
    "push_subscriptions?tenant_id=eq." + tenantId + "&helper_id=is.null&select=*").catch(() => []);
  const payload = JSON.stringify({
    title: "✍️ Клиент подписал: " + doc.number,
    body: [doc.client_name, doc.title].filter(Boolean).join(" · ") +
      " — документ сохранён в трекере",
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
  if (event.httpMethod !== "POST") return reply(event, 405, { ok: false, error: "method" });
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return reply(event, 503, { ok: false, error: "not_configured",
      message_de: "Der Signaturdienst ist noch nicht eingerichtet. Bitte melden Sie sich bei uns." });
  }
  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch (e) { return reply(event, 400, { ok: false, error: "bad_json" }); }

  const token = String(body.token || "").trim();
  if (token.length < 32 || token.length > 512) {
    return reply(event, 401, { ok: false, error: "invalid_link",
      message_de: "Dieser Link ist ungültig. Bitte fordern Sie einen neuen Link an." });
  }

  try {
    const now = new Date();
    const doc = await findByToken(token);
    const state = docState(doc, now);

    if (body.action === "get") {
      if (state !== "pending") {
        return reply(event, state === "invalid" ? 401 : 410, {
          ok: false, error: state,
          message_de: state === "signed"
            ? "Dieses Dokument wurde bereits unterschrieben. Der Link ist geschlossen."
            : state === "expired"
              ? "Dieser Link ist abgelaufen. Bitte fordern Sie einen neuen Link an."
              : "Dieser Link ist nicht mehr gültig. Bitte fordern Sie einen neuen Link an.",
        });
      }
      return reply(event, 200, { ok: true, state, document: publicDoc(doc) });
    }

    if (body.action !== "sign") return reply(event, 400, { ok: false, error: "bad_action" });
    if (state !== "pending") {
      return reply(event, state === "invalid" ? 401 : 410, {
        ok: false, error: state,
        message_de: state === "signed"
          ? "Dieses Dokument wurde bereits unterschrieben. Der Link ist geschlossen."
          : "Dieser Link ist nicht mehr gültig. Bitte fordern Sie einen neuen Link an.",
      });
    }

    const signerName = String(body.signer_name || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (signerName.length < 2) {
      return reply(event, 400, { ok: false, error: "name_required",
        message_de: "Bitte geben Sie Ihren vollständigen Namen ein." });
    }
    if (body.consent !== true) {
      return reply(event, 400, { ok: false, error: "consent_required",
        message_de: "Bitte bestätigen Sie, dass Sie das Dokument gelesen haben und zustimmen." });
    }
    if (doc.snapshot && doc.snapshot.requires_early_consent &&
        body.early_consent !== true) {
      return reply(event, 400, { ok: false, error: "early_consent_required",
        message_de: "Bitte bestätigen Sie gesondert, dass die Leistung " +
          "vor Ablauf der Widerrufsfrist beginnen soll." });
    }
    if (!validSignatureImage(body.signature_image) || Number(body.stroke_points) < 8) {
      return reply(event, 400, { ok: false, error: "signature_empty",
        message_de: "Bitte unterschreiben Sie mit dem Finger im Feld unten." });
    }
    // Подписывается ровно тот текст, который создан владельцем:
    // хэш пересчитываем на сервере и сверяем с сохранённым.
    const bodyHash = sha256Hex(doc.body_text);
    if (bodyHash !== doc.body_hash) {
      console.error("sign-document body hash mismatch", doc.id);
      return reply(event, 500, { ok: false, error: "document_changed",
        message_de: "Das Dokument konnte nicht geprüft werden. Bitte melden Sie sich bei uns." });
    }

    const signedAt = now.toISOString();
    // Атомарно: обновляем только pending и не истёкшую ссылку.
    // Второй параллельный запрос получит пустой результат.
    const patch = await sbFetch(
      "signed_documents?id=eq." + doc.id +
      "&status=eq.pending&expires_at=gt." + encodeURIComponent(signedAt),
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          status: "signed",
          signer_name: signerName,
          signature_image: body.signature_image,
          consent_at: signedAt,
          early_consent_at: body.early_consent === true ? signedAt : null,
          signed_at: signedAt,
          signed_ip: clientIp(event),
          signed_user_agent: String(
            (event.headers && (event.headers["user-agent"] || event.headers["User-Agent"])) || ""
          ).slice(0, 400) || null,
          signed_body_hash: bodyHash,
        }),
      });
    const updated = patch.ok ? await patch.json().catch(() => []) : [];
    if (!Array.isArray(updated) || !updated.length) {
      return reply(event, 410, { ok: false, error: "signed",
        message_de: "Dieses Dokument wurde bereits unterschrieben. Der Link ist geschlossen." });
    }

    // Протокол: подпись клиента ложится и в сам Übergabeprotokoll.
    if (doc.doc_type === "protocol" && doc.protocol_id) {
      const protos = await sbRows(
        "protocols?id=eq." + doc.protocol_id +
        "&tenant_id=eq." + doc.tenant_id +
        "&select=id,signature_team&limit=1").catch(() => []);
      const row = { signature_client: body.signature_image };
      if (protos[0] && protos[0].signature_team) {
        row.status = "signed";
        row.signed_at = signedAt;
      }
      await sbFetch("protocols?id=eq." + doc.protocol_id + "&tenant_id=eq." + doc.tenant_id,
        { method: "PATCH", body: JSON.stringify(row) }).catch(() => {});
    }
    // Предложение подписано по ссылке = принято клиентом: подпись и
    // статус accepted в само предложение, заказ в booked, если дата
    // есть и он ещё не выполнен/потерян (как подпись на экране).
    const snap = doc.snapshot || {};
    if (doc.doc_type === "offer" && snap.offer_id) {
      await sbFetch(
        "offers?id=eq." + encodeURIComponent(snap.offer_id) +
        "&tenant_id=eq." + doc.tenant_id,
        { method: "PATCH", body: JSON.stringify({
          signature_client: body.signature_image,
          signer_name: signerName, signed_at: signedAt, status: "accepted",
        }) }).catch(() => {});
      if (doc.lead_id) {
        await sbFetch(
          "leads?id=eq." + doc.lead_id + "&tenant_id=eq." + doc.tenant_id +
          "&status=in.(new,quote_sent,booking_pending)",
          { method: "PATCH", body: JSON.stringify({ status: "booked" }) }
        ).catch(() => {});
      }
    }
    // Счёт подписан по ссылке: подпись под счёт, печатается в PDF.
    // Колонки подписи счёта — миграция 2026-12-27-invoice-client-
    // signature.sql; без неё PATCH тихо не пройдёт, но подписанный
    // документ с подписью всё равно сохранён в signed_documents.
    if (doc.doc_type === "invoice" && snap.invoice_id) {
      await sbFetch(
        "invoices?id=eq." + encodeURIComponent(snap.invoice_id) +
        "&tenant_id=eq." + doc.tenant_id,
        { method: "PATCH", body: JSON.stringify({
          signature_client: body.signature_image,
          signer_name: signerName, signed_at: signedAt,
        }) }).catch(() => {});
    }
    // Договор подписан — бронь подтверждена клиентом: заказ в booked,
    // если он ещё не выполнен/потерян.
    if (doc.doc_type === "contract" && doc.lead_id) {
      await sbFetch(
        "leads?id=eq." + doc.lead_id + "&tenant_id=eq." + doc.tenant_id +
        "&status=not.in.(done,review_asked,lost)",
        { method: "PATCH", body: JSON.stringify({ status: "booked" }) }
      ).catch(() => {});
    }
    await sendPush(doc.tenant_id, doc).catch(() => {});

    return reply(event, 200, {
      ok: true, state: "signed", number: doc.number, signed_at: signedAt,
      message_de: "Vielen Dank! Ihre Unterschrift wurde gespeichert. " +
        "Sie erhalten eine Kopie von uns per WhatsApp oder E-Mail.",
    });
  } catch (e) {
    console.error("sign-document error", e && e.message);
    return reply(event, 500, { ok: false, error: "server",
      message_de: "Die Unterschrift konnte nicht gespeichert werden. Bitte versuchen Sie es erneut." });
  }
};

// Для локальных тестов чистой логики на стабах.
exports.__test = { sha256Hex, docState, publicDoc, validSignatureImage, clientIp };
