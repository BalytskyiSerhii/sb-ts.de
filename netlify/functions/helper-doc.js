// S&B Tracker: документ из личного кабинета помощника (2026-12-16)
// Деплоится в Netlify Functions сайта sb-ts.de рядом с extract-lead.js:
// там уже настроены SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY.
//
// Зачем серверная функция: кабинет помощника работает по токен-ссылке без
// входа в Supabase Auth. Прямой createSignedUrl из браузера зависел от
// кастомного заголовка x-helper-token и Storage-политик, а мобильный
// браузер открывал пустую about:blank. Здесь токен проверяется по
// SHA-256 хэшу в базе, документ обязан принадлежать этому помощнику и
// быть отмечен visible_to_helper, signed URL создаёт service role.
const crypto = require("crypto");

const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DOC_BUCKET = "helper-documents";
const SIGNED_URL_TTL = 3600;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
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

async function sbRows(path) {
  const res = await sbFetch(path);
  if (!res.ok) throw new Error(`Supabase REST ${res.status}`);
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) throw new Error("Supabase REST: unexpected response");
  return rows;
}

function encodeStoragePath(path) {
  return String(path || "")
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

// Storage API возвращает signedURL относительным путём вида
// /object/sign/helper-documents/...?token=... . Приводим к абсолютному URL
// и при скачивании добавляем download=<имя файла>.
function absoluteSignedUrl(payload, downloadName) {
  const raw = payload && (payload.signedURL || payload.signedUrl || payload.url);
  if (!raw || typeof raw !== "string") return "";
  let url;
  if (/^https?:\/\//i.test(raw)) {
    url = new URL(raw);
  } else if (raw.startsWith("/storage/v1/")) {
    url = new URL(SUPABASE_URL + raw);
  } else if (raw.startsWith("/object/")) {
    url = new URL(`${SUPABASE_URL}/storage/v1${raw}`);
  } else {
    url = new URL(`${SUPABASE_URL}/storage/v1/${raw.replace(/^\/+/, "")}`);
  }
  if (downloadName) url.searchParams.set("download", downloadName);
  return url.toString();
}

async function createSignedUrl(storagePath, downloadName) {
  const encodedPath = encodeStoragePath(storagePath);
  if (!encodedPath) throw new Error("empty storage path");
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/sign/${DOC_BUCKET}/${encodedPath}`,
    {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expiresIn: SIGNED_URL_TTL }),
    }
  );
  if (!res.ok) throw new Error(`Supabase Storage sign ${res.status}`);
  const payload = await res.json().catch(() => null);
  const url = absoluteSignedUrl(payload, downloadName);
  if (!url) throw new Error("Supabase Storage: signed URL missing");
  return url;
}

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "https://app.sb-ts.de",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  };
  const reply = (statusCode, body) => ({
    statusCode,
    headers,
    body: JSON.stringify(body),
  });

  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "POST") {
    return reply(405, { ok: false, error: "method", message: "Метод не поддерживается." });
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return reply(503, {
      ok: false,
      error: "not_configured",
      message: "Сервер документов ещё не настроен. Сообщи владельцу.",
    });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return reply(400, { ok: false, error: "bad_json", message: "Некорректный запрос." });
  }

  const token = String(body.token || "").trim();
  const documentId = String(body.document_id || "").trim();
  const download = body.download === true;
  if (token.length < 32 || token.length > 512 || !UUID_RE.test(documentId)) {
    return reply(401, {
      ok: false,
      error: "invalid_link",
      message: "Ссылка кабинета недействительна. Попроси владельца прислать новую.",
    });
  }

  try {
    const nowIso = new Date().toISOString();
    const tokenRows = await sbRows(
      "helper_access_tokens" +
        `?token_hash=eq.${sha256Hex(token)}` +
        "&revoked_at=is.null" +
        `&expires_at=gt.${encodeURIComponent(nowIso)}` +
        "&select=id,tenant_id,helper_id,expires_at&limit=1"
    );
    const access = tokenRows[0];
    if (!access) {
      return reply(401, {
        ok: false,
        error: "invalid_link",
        message: "Ссылка кабинета недействительна или срок истёк. Попроси владельца прислать новую.",
      });
    }

    const helperRows = await sbRows(
      `helpers?id=eq.${encodeURIComponent(access.helper_id)}` +
        `&tenant_id=eq.${encodeURIComponent(access.tenant_id)}` +
        "&active=eq.true&select=id&limit=1"
    );
    if (!helperRows[0]) {
      return reply(403, {
        ok: false,
        error: "helper_inactive",
        message: "Доступ помощника отключён. Обратись к владельцу.",
      });
    }

    const docRows = await sbRows(
      `helper_documents?id=eq.${encodeURIComponent(documentId)}` +
        `&tenant_id=eq.${encodeURIComponent(access.tenant_id)}` +
        `&helper_id=eq.${encodeURIComponent(access.helper_id)}` +
        "&visible_to_helper=eq.true" +
        "&select=id,file_name,storage_path,mime_type,size_bytes&limit=1"
    );
    const doc = docRows[0];
    if (!doc || !doc.storage_path) {
      return reply(404, {
        ok: false,
        error: "document_not_found",
        message: "Документ не найден или владелец закрыл к нему доступ.",
      });
    }

    const url = await createSignedUrl(
      doc.storage_path,
      download ? String(doc.file_name || "document") : ""
    );

    // Не критично для выдачи документа: отметка последнего использования.
    sbFetch(`helper_access_tokens?id=eq.${encodeURIComponent(access.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ last_used_at: nowIso }),
    }).catch(() => {});

    return reply(200, {
      ok: true,
      url,
      file_name: doc.file_name || "document",
      mime_type: doc.mime_type || null,
      size_bytes: doc.size_bytes || null,
      expires_in: SIGNED_URL_TTL,
    });
  } catch (e) {
    console.error("helper-doc error", e && e.message);
    return reply(500, {
      ok: false,
      error: "server",
      message: "Не удалось подготовить документ. Попробуй ещё раз или сообщи владельцу.",
    });
  }
};

// Для локальных тестов чистой логики.
exports._sha256Hex = sha256Hex;
exports._encodeStoragePath = encodeStoragePath;
exports._absoluteSignedUrl = absoluteSignedUrl;
