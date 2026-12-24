// Quiet mode for public logs. GitHub Actions logs of this public repo are world-readable, so under GITHUB_ACTIONS
// (or MALMUN_QUIET=1) nothing that comes from Alex's vocabulary may be printed: no lemma, English note, origin, sentence,
// Gemini/Worker error body. `say` is for lines that may contain such text (silent when quiet), `info` for lines that
// are safe in any log (counts, usage totals, status codes). On the Mac (not quiet) both print the same.
export const isQuiet = () => !!process.env.GITHUB_ACTIONS || process.env.MALMUN_QUIET === '1';
export const say = (...a) => { if (!isQuiet()) console.log(...a); };
export const sayErr = (...a) => { if (!isQuiet()) console.error(...a); };
export const info = (...a) => console.log(...a);
export const infoErr = (...a) => console.error(...a);

/** A short description of an error that is safe to print: the class and HTTP status only when quiet, else the message. */
export function errText(err) {
  if (!isQuiet()) return String(err?.message ?? err);
  const status = err?.status ?? err?.cause?.status ?? String(err?.message ?? '').match(/(?:->|HTTP|error)\s+(\d{3})\b/)?.[1];
  return `${err?.name || 'Error'}${status ? ` ${status}` : err?.cause?.code ? ` ${err.cause.code}` : ''}`;
}

/** The HTTP status carried by an error (or null), for progress reasons such as 'Gemini error 429'. */
export const statusOf = (err) => err?.status ?? String(err?.message ?? '').match(/(?:->|HTTP|error)\s+(\d{3})\b/)?.[1] ?? null;

/** Message for a failed Worker/vocab call: the body (which may name lemmas) only when not quiet. The error also carries
 *  `status` and, when the Worker's JSON body has a short `code` such as d1_limit, `code` (safe: never the free text). */
export const httpError = (what, status, body) => {
  const err = new Error(isQuiet() ? `${what} -> ${status}` : `${what} -> ${status} ${String(body).slice(0, 200)}`);
  err.status = Number(status);
  try { const c = JSON.parse(String(body))?.code; if (typeof c === 'string' && /^[a-z0-9_]{1,30}$/.test(c)) err.code = c; } catch { /* not JSON */ }
  return err;
};
