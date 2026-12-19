// Who may call the API (copied from vocab-api, plus device tokens). Three kinds of caller, all need an Authorization: Bearer header:
//   - the Android app: a device token ("mlm_..."), created from the signed-in web Settings page,
//     stored only as a SHA-256 hash and revocable; index.js limits it to a few routes;
//   - scripts (Anki sync, curl): the API_TOKEN secret, compared in constant time;
//   - Alex's web apps and the Chrome extension: a Firebase ID token for project FIREBASE_PROJECT,
//     checked here against Google's public keys. Only emails in ALLOWED_EMAILS get in, because
//     the Firebase project accepts sign-ins from any Google account.

const DEFAULT_JWKS_URL = "https://www.googleapis.com/robot/v1/metadata/jwk/securetoken@system.gserviceaccount.com";
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_RETRY_MS = 60 * 1000; // an unknown key id refetches at most this often
const CLOCK_SKEW_S = 60;

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

let jwksCache = { keys: new Map(), fetchedAt: 0, url: "" };

/** Returns { kind: "token" }, { kind: "firebase", email } or { kind: "device", id }. Throws AuthError. */
export async function authenticate(request, env, now = Date.now()) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer (\S+)$/);
  if (!m) throw new AuthError("sign in first");
  const token = m[1];

  if (token.startsWith(DEVICE_PREFIX)) return await verifyDevice(token, env);
  if (env.API_TOKEN && await safeEqual(token, env.API_TOKEN)) return { kind: "token" };
  if (token.split(".").length === 3) return await verifyFirebase(token, env, now);
  throw new AuthError("bad token");
}

export const DEVICE_PREFIX = "mlm_";

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The database holds only the hash of a device token, so the lookup is by hash (no timing leak on the secret).
async function verifyDevice(token, env) {
  const row = await env.DB.prepare("SELECT id, revoked_at FROM devices WHERE token_hash = ?1").bind(await sha256Hex(token)).first();
  if (!row || row.revoked_at) throw new AuthError("bad token");
  return { kind: "device", id: row.id };
}

async function safeEqual(a, b) {
  // Hash both sides first so the comparison takes the same time whatever the lengths are.
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function parseJsonPart(s) {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
  } catch {
    throw new AuthError("bad token");
  }
}

async function getKey(kid, env, now) {
  const url = env.JWKS_URL || DEFAULT_JWKS_URL;
  const fresh = jwksCache.url === url && now - jwksCache.fetchedAt < JWKS_TTL_MS;
  if (fresh && jwksCache.keys.has(kid)) return jwksCache.keys.get(kid);
  // Refetch when the cache is old, or when a key we don't know shows up (Google rotates keys),
  // but not more than once a minute so a forged kid can't make us hammer Google.
  if (jwksCache.url === url && now - jwksCache.fetchedAt < JWKS_RETRY_MS) return null;

  const res = await fetch(url);
  if (!res.ok) throw new AuthError("could not check the sign-in");
  const { keys = [] } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    map.set(jwk.kid, await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  jwksCache = { keys: map, fetchedAt: now, url };
  return map.get(kid) || null;
}

async function verifyFirebase(token, env, now) {
  const [h, p, s] = token.split(".");
  const header = parseJsonPart(h);
  const payload = parseJsonPart(p);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new AuthError("bad token");

  const key = await getKey(header.kid, env, now);
  if (!key) throw new AuthError("bad token");
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new AuthError("bad token");

  const project = env.FIREBASE_PROJECT;
  const nowS = Math.floor(now / 1000);
  if (!project || payload.aud !== project || payload.iss !== `https://securetoken.google.com/${project}`) {
    throw new AuthError("wrong project");
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowS) throw new AuthError("token expired");
  if (typeof payload.iat !== "number" || payload.iat > nowS + CLOCK_SKEW_S) throw new AuthError("bad token");
  if (typeof payload.sub !== "string" || !payload.sub) throw new AuthError("bad token");

  const email = String(payload.email || "").toLowerCase();
  const allowed = String(env.ALLOWED_EMAILS || "").toLowerCase().split(",").map((e) => e.trim()).filter(Boolean);
  if (payload.email_verified !== true || !email || !allowed.includes(email)) {
    throw new AuthError("this account may not use the API", 403);
  }
  return { kind: "firebase", email };
}
