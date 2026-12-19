// Small HTTP helpers shared by the routes (same style as vocab-api).

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ALLOWED_ORIGINS = ["https://alexknight0.github.io"];

export function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const ok = ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  } : { Vary: "Origin" };
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });
}

export async function readJson(request, max = 1_000_000) {
  if (Number(request.headers.get("Content-Length")) > max) throw new HttpError(413, "body too large");
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new HttpError(400, "body must be a JSON object");
  }
}

export function decodeLemma(raw) {
  let s;
  try { s = decodeURIComponent(raw).normalize("NFC").trim(); } catch { throw new HttpError(400, "bad lemma"); }
  if (!s || s.length > 100 || /[\u0000-\u001f\u007f]/.test(s)) throw new HttpError(400, "bad lemma");
  return s;
}
