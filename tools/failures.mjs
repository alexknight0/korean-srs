// Why a run or a word failed, in plain English for the Words page. Errors are classified where they happen (Gemini, text to
// speech, Kiwi, the Worker, the vocab API) into a short fixed sentence. The text NEVER contains the error message, a
// lemma, a sentence or a note: the logs and the Words page are public-safe by construction (the repo's logs are public).
import fs from 'node:fs';

/** code -> the sentence shown on the Words page (max 120 characters: a word's `reason`). */
export const REASONS = {
  gemini_daily: "Gemini's free daily limit reached, resumes tomorrow",
  gemini_busy: 'Gemini busy, will retry',
  gemini_refused: 'Gemini refused the request (location, key or bad request)',
  gemini_network: "Couldn't reach Gemini, will retry",
  tts_quota: 'Text-to-speech quota used up',
  tts_auth: 'Text-to-speech sign-in failed',
  tts_down: 'Text-to-speech unavailable, will retry',
  tts_network: "Couldn't reach text-to-speech, will retry",
  d1_limit: 'Cloudflare database daily limit reached',
  worker_limit: "Cloudflare's daily request limit reached",
  worker_refused: "Malmun's server refused the token",
  worker_error: "Malmun's server had an error",
  worker_unreachable: "Malmun's server unreachable",
  vocab_unreachable: "Couldn't reach the vocab API",
  vocab_error: 'The vocab API had an error',
  kiwi: "Kiwi couldn't check the sentences",
  github: 'GitHub run failed or was cancelled: see log',
  stale: 'Run stopped reporting (no progress for 20 min)',
  unknown: 'Failed unexpectedly: see log',
};

const make = (code) => ({ code, text: REASONS[code] });

/** Marks where an error came from ('gemini' | 'tts' | 'kiwi' | 'worker' | 'vocab'), once; returns the error. */
export function tagSource(err, source) {
  if (err && typeof err === 'object' && !err.source) err.source = source;
  return err;
}

const bodyOf = (err) => {
  const parts = [];
  for (const v of [err?.body, err?.error, err?.responseBody]) {
    if (typeof v === 'string') parts.push(v);
    else if (v && typeof v === 'object') { try { parts.push(JSON.stringify(v)); } catch { /* ignore */ } }
  }
  parts.push(String(err?.message ?? ''));
  return parts.join('\n');
};

/** Seconds from a retry hint: details[].retryDelay "6827s" or the text "Please retry in 1h53m20s" / "retry in 34.5s". */
function retrySeconds(text) {
  const m = text.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  if (m) return Number(m[1]);
  const t = text.match(/retry in ((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/i);
  if (!t || !t[1]) return null;
  const h = /(\d+)h/.exec(t[1]), mi = /(\d+)m/.exec(t[1]), s = /(\d+(?:\.\d+)?)s/.exec(t[1]);
  return (h ? Number(h[1]) * 3600 : 0) + (mi ? Number(mi[1]) * 60 : 0) + (s ? Number(s[1]) : 0);
}

/** A Gemini 429 is a DAILY limit (stops until tomorrow) or a per-minute rate limit (retry soon). Google's body names the quota
 *  that was hit: `quotaId` "GenerateRequestsPerDayPerProjectPerModel-FreeTier" vs "...PerMinute...", and gives `retryDelay`.
 *  Order: the quota id, then the wording, then how long Google says to wait (over 10 minutes can only be the daily one). */
export function geminiQuota(text) {
  if (/PerDay|per[ _-]?day|daily|requests_per_day/i.test(text)) return 'daily';
  if (/PerMinute|per[ _-]?minute|requests_per_minute/i.test(text)) return 'rate';
  const s = retrySeconds(text);
  return s !== null && s > 600 ? 'daily' : 'rate';
}

function classifyGemini(err) {
  const status = Number(err?.status) || null;
  const text = bodyOf(err);
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(text)) return make(geminiQuota(text) === 'daily' ? 'gemini_daily' : 'gemini_busy');
  if (status === 500 || status === 502 || status === 503 || status === 504 || /UNAVAILABLE|overloaded/i.test(text)) return make('gemini_busy');
  if (status) return make('gemini_refused'); // 400 (location not supported, bad request), 401/403 (key), 404 (model)
  return make('gemini_network');
}

function classifyTts(err) {
  const status = Number(err?.status) || null;
  if (err?.ttsAuth || status === 401 || status === 403) return make('tts_auth');
  if (status === 429) return make('tts_quota');
  if (status) return make('tts_down');
  return make('tts_network');
}

function classifyWorker(err) {
  const status = Number(err?.status) || null;
  if (err?.code === 'd1_limit') return make('d1_limit');
  if (status === 429) return make('worker_limit');
  if (status === 401 || status === 403) return make('worker_refused');
  if (status) return make('worker_error');
  return make('worker_unreachable');
}

/** err -> { code, text }. An error with `classified` already set (see classifiedError) keeps it. Never reads `err.message` into the text. */
export function classify(err) {
  if (err?.classified?.code in REASONS) return make(err.classified.code);
  switch (err?.source) {
    case 'gemini': return classifyGemini(err);
    case 'tts': return classifyTts(err);
    case 'kiwi': return make('kiwi');
    case 'worker': return classifyWorker(err);
    case 'vocab': return err?.status ? make('vocab_error') : make('vocab_unreachable');
    default: return make('unknown');
  }
}

/** An Error that carries a ready classification (a failure found by a check rather than thrown by a library). */
export function classifiedError(code, message = REASONS[code]) {
  const e = new Error(message);
  e.classified = { code };
  return e;
}

// ---- the failure file: how a failing child process or a step of the workflow tells the next one the reason ----
/** Merges `patch` into the JSON file (never throws). The parent of a run writes {runId} once the run exists; whoever fails writes {code, text}. */
export function noteFailure(file, patch) {
  if (!file) return;
  try {
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
    fs.writeFileSync(file, JSON.stringify({ ...cur, ...patch }));
  } catch { /* never throws */ }
}
export function readFailure(file) {
  try { return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch { return null; }
}
