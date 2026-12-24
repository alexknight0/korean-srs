// Cloudflare limits seen from inside the Worker. The free plan's D1 allowance (5M rows read and 100k written a day for the
// account) resets at 00:00 UTC; once it is used up every D1 call throws. Those errors are answered as 503 with a short `code`
// the clients and tools understand, instead of a generic 500 "server error".

export const D1_LIMIT_MESSAGE = "Cloudflare's daily database limit is reached";

/** Free plan resets at 00:00 UTC: the next one after `now` (ms). */
export function d1ResetAt(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** True for a D1 error that means the plan's allowance (rows read or written, storage, request rate) is used up. D1 words it
 *  several ways ("D1_ERROR: ... exceeded ... limit", "Exceeded free tier", "too many requests", "quota", "rate limit"),
 *  so this reads the message and the `cause` chain loosely: it must be a D1 error AND say limit, quota, exceeded or similar. */
export function isD1Limit(err) {
  const texts = [];
  for (let e = err, i = 0; e && i < 4; e = e.cause, i++) texts.push(`${e?.name ?? ""} ${e?.message ?? e}`);
  const t = texts.join("\n");
  return /D1[_ ]|d1 db|database/i.test(t) && /limit|quota|exceed|free tier|too many|rate/i.test(t);
}
