// Client for the Malmun Worker (server/, contract in ../shared/api-contract.md).
// Everything this site stores in localStorage starts with "korean-srs:" (the origin is shared by all of Alex's sites).
export const DEFAULT_API = "https://korean-srs.alexknight0.workers.dev";
const PREFIX = "korean-srs:";

/** The Worker URL. Tests may point it at a local Worker with localStorage korean-srs:api; any other value is ignored. */
export function apiBase() {
  try {
    const o = localStorage.getItem(PREFIX + "api");
    if (o && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o)) return o;
  } catch {}
  return DEFAULT_API;
}

/** kind: network | unauthorized | forbidden | notfound | bad | server */
export class ApiError extends Error {
  constructor(kind, status, message, extra = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    /** A short code the Worker adds to some failures (d1_limit: Cloudflare's daily database limit) and, for that one, when it resets (ms). */
    this.code = extra.code ?? null;
    this.resetsAt = extra.resets_at ?? null;
  }
}

let tokenSource = async () => { throw new Error("no token source"); };
export function setTokenSource(fn) { tokenSource = fn; }

const KINDS = { 400: "bad", 401: "unauthorized", 403: "forbidden", 404: "notfound" };

/** Calls the Worker with the signed-in user's Firebase ID token, retrying once with a fresh token on 401. Returns JSON, or the Response if raw. */
export async function request(path, { method = "GET", body, raw = false, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      const token = await tokenSource(attempt > 0);
      res = await fetch(apiBase() + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch {
      throw new ApiError("network", 0, "Can't reach the server.");
    }
    if (res.status === 401 && attempt === 0) continue; // once more with a fresh token
    if (!res.ok) {
      let message = `The server answered ${res.status}.`;
      let extra = {};
      try { const body = await res.json(); message = body.error || message; extra = { code: typeof body.code === "string" ? body.code : null, resets_at: Number.isFinite(body.resets_at) ? body.resets_at : null }; } catch {}
      throw new ApiError(KINDS[res.status] || "server", res.status, message, extra);
    }
    return raw ? res : await res.json();
  }
}

const q = encodeURIComponent;
export const getBatch = (limit = 30, kind = null) => request(`/sync/batch?limit=${limit}&device=web${kind ? `&kind=${kind}` : ""}`);
export const postReviews = (events) => request("/sync/reviews", { method: "POST", body: { device: "web", events } });
export const extraNew = (n) => request("/cards/extra-new", { method: "POST", body: n ? { n } : {} });
export const wordAction = (lemma, action) => request(`/words/${q(lemma)}/${action}`, { method: "POST" });
/** Turns the spelling card of a word off (`off` true) or back on: POST /words/:lemma/spelling. Resolves {lemma, spelling_off}. */
export const spellingOff = (lemma, off) => request(`/words/${q(lemma)}/spelling`, { method: "POST", body: { off: !!off } });
/** Saves the corrected split of one chunk of a sentence (POST /split-fixes); `segs` null resets (name the chunk in `extra`: {at: [a, b]} or {chunk}). Resolves {chunk, chunks, sentences}. */
export const splitFix = (sentenceId, segs, extra = {}) => request("/split-fixes", { method: "POST", body: { sentenceId, segs, ...extra } });
/** Sets a word to known | learning | unknown in the vocab API (through the Worker). Resolves {lemma, status, applied, state, delay}. */
export const setWordState = (lemma, status, at) => request(`/words/${q(lemma)}/state`, { method: "POST", body: at ? { status, at } : { status } });
/** Sets a learning word's priority 1..10 (PUT /words/:lemma/priority). Resolves {lemma, priority, priority_source: "user", applied}; 502 = the vocab API has no priorities. */
export const setPriority = (lemma, priority) => request(`/words/${q(lemma)}/priority`, { method: "PUT", body: { priority } });
/** Back to the automatic priority (DELETE /words/:lemma/priority). Resolves {lemma, priority, priority_source: "auto", applied}. */
export const resetPriority = (lemma) => request(`/words/${q(lemma)}/priority`, { method: "DELETE" });
/** The automatic priority of a lemma, `{lemma, priority}`; a 404 (kind "notfound") means the vocab API has no priorities: hide the control. */
export const priorityDefault = (lemma) => request(`/priority-default?lemma=${q(lemma)}`);
/** What deleting a word removes (for the confirm step): {lemma, english, base, sense_gloss, in_malmun, in_vocab, cards, reviews, sentences, audio, variants: [{key, gloss}]}. */
export const deleteInfo = (lemma) => request(`/words/${q(lemma)}/delete-info`);
/** Deletes a word everywhere (vocab API, cards, reviews, sentences, audio); a base word takes its variants. 404 = already gone. */
export const deleteWord = (lemma) => request(`/words/${q(lemma)}`, { method: "DELETE" });
/** Word data (segs + words) of sentences, `{ [id]: {segs, words} }`: the batch only has it for each card's first sentence. */
export const getSentenceWords = (ids) => request("/sentences/words", { method: "POST", body: { ids } }).then((r) => r.sentences);
/** Ask AI (POST /chat): the Response, whose body is the event stream (read it with chat.js readChatStream). */
export const chatRaw = (body, signal) => request("/chat", { method: "POST", body, raw: true, signal });
export const markBad = (id) => request(`/sentences/${q(id)}/bad`, { method: "POST" });
export const getSettings = () => request("/settings");
export const putSettings = (settings) => request("/settings", { method: "PUT", body: settings });
export const getStats = () => request("/stats");
export const getOverview = () => request("/overview");
export const getWords = () => request("/words");
/** "Run now": asks the Worker to start the sentence/audio generation run. 409 already running, 503 not set up. */
export const runSync = () => request("/sync/run", { method: "POST" });
/** What the word popup shows for a word by lemma (GET /words/:lemma/info): {found, source, en, hanja, meanings:[{g,p?,d?,h?,variant?}], state, priority, priority_source, variants}. */
export const getWordInfo = (lemma) => request(`/words/${q(lemma)}/info`);
/** "Learn this meaning" (POST /words/:base/variants): makes the variant in the vocab API. Resolves {lemma, sense, status, applied, priority, priority_source, variant}. */
export const learnMeaning = (base, gloss, pos, detail) => request(`/words/${q(base)}/variants`, { method: "POST", body: { gloss, ...(pos ? { pos } : {}), ...(detail ? { detail } : {}) } });
/** Moves a word to the front of the new-card queue. Resolves {lemma, priority}. */
export const wordFront = (lemma) => request(`/words/${q(lemma)}/front`, { method: "POST" });
export const createDevice = (label) => request("/devices", { method: "POST", body: { label } });
export const listDevices = () => request("/devices");
export const revokeDevice = (id) => request(`/devices/${q(id)}`, { method: "DELETE" });

// ---------------------------------------------------------------- small local prefs
export function getPref(name, fallback) {
  try { return localStorage.getItem(PREFIX + name) ?? fallback; } catch { return fallback; }
}
export function setPref(name, value) {
  try { localStorage.setItem(PREFIX + name, value); } catch {}
}
