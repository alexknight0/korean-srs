// Offline-first study state: the downloaded batch, the local queue, answers waiting to sync and the
// undo history. Pure logic over localStorage (key korean-srs:state) plus the audio cache; the DOM
// lives in app.js. Everything is applied locally first and sent to the Worker afterwards, so
// studying never waits for the network.
import * as api from "./api.js";

const KEY = "korean-srs:state";
// "-2": the sentence audio was re-uploaded with its silence trimmed (2026-12-22); the old cache is deleted on load.
const AUDIO_CACHE = "korean-srs-audio-2";
if (typeof caches !== "undefined") caches.delete("korean-srs-audio").catch(() => {});
const LEARN_AHEAD = 20 * 60_000; // same window as the server's learning cards
const MAX_HISTORY = 100;

export const S = {
  uid: null,
  meta: null, // {now, day, settings, counts} of the last batch
  queue: [], // cards still to study, in order; learning cards carry localDue (ms) until they are due
  events: [], // review/undo events not yet accepted by the server
  ops: [], // word/sentence actions not yet accepted: {type: bad|suspend|known|state, sentenceId|lemma, status (state)}
  history: [], // answered cards, newest last: {eventId, card} (the card as it was before the answer)
  rejected: 0, // events the server refused (shown nowhere but kept for debugging)
};

export function load(uid) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY) || "null"); } catch {}
  if (saved && saved.uid === uid) Object.assign(S, saved);
  else Object.assign(S, { uid, meta: null, queue: [], events: [], ops: [], history: [], rejected: 0 });
}

export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} // quota: the session still works in memory
}

export function reset() {
  Object.assign(S, { uid: null, meta: null, queue: [], events: [], ops: [], history: [], rejected: 0 });
  try { localStorage.removeItem(KEY); } catch {}
}

/** Set by the page: called with the server's answer to a queued word state change. */
export const hooks = { onWordState: null, onBlame: null };

export const pendingCount = () => S.events.length + S.ops.length;

/** Which cards to study: "all", "spelling" or "listening". Remembered on this device. */
export const MODES = ["all", "spelling", "listening"];
export function mode() {
  const m = api.getPref("mode", "all");
  return MODES.includes(m) ? m : "all";
}
export function setMode(m) { if (MODES.includes(m)) api.setPref("mode", m); }
const inMode = (c) => mode() === "all" || c.kind === mode();

/** The card to show now: the first queued card of the chosen kind that is ready, else (learn-ahead) the soonest waiting one. */
export function nextCard(now = Date.now()) {
  const queue = S.queue.filter(inMode);
  const ready = queue.find((c) => !c.localDue || c.localDue <= now);
  if (ready) return ready;
  return queue.reduce((best, c) => (!best || c.localDue < best.localDue ? c : best), null);
}

/** Counts for the header: new / learning / review cards left in the queue. */
export function counts() {
  const c = { new: 0, learning: 0, review: 0 };
  for (const card of S.queue.filter(inMode)) {
    if (card.isNew) c.new++;
    else if (card.state === 2) c.review++;
    else c.learning++;
  }
  return c;
}

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

/**
 * Records an answer (rating 1 Again or 3 Good) for `card`, which must be the current card. The card leaves
 * the queue, or comes back at its learning-step time if the server preview says it is learning within 20 min.
 * `extra` is merged into the event (typed / sentenceId / ms, and for a listening Again `blame` = what tripped you up, and
 * `marks` = the words re-marked in the popup around this answer; the server decides Hard or Again from them).
 */
export function answer(card, rating, extra = {}, now = Date.now()) {
  const ev = { id: uuid(), cardId: card.id, rating, at: now, ...extra };
  S.events.push(ev);
  S.history.push({ eventId: ev.id, card: structuredClone(card), ms: ev.ms });
  if (S.history.length > MAX_HISTORY) S.history.shift();
  S.queue = S.queue.filter((c) => c.id !== card.id);
  // A listening Again that blames another word (a tap, or a word just re-marked) or speed / grammar becomes Hard on the server (no lapse).
  const hard = rating === 1 && card.preview?.hard && extra.blame?.kind !== "target" && (extra.blame?.kind === "word" || extra.blame?.kind === "speed" || extra.marks?.some((m) => m.during && m.status !== "known"));
  const p = card.preview?.[rating === 3 ? "good" : hard ? "hard" : "again"];
  if (p) {
    if ((p.state === 1 || p.state === 3) && p.due - now <= LEARN_AHEAD) {
      // Learning step: back into the queue at its due time. The preview of the step after this one is not
      // known until the server answers (applyServerCards fills it in), so it is cleared.
      S.queue.push({ ...nextSentence(card), state: p.state, due: p.due, stability: p.stability, isNew: false, reps: card.reps + 1, preview: null, localDue: p.due });
    }
  } else if (rating === 1) {
    S.queue.push({ ...nextSentence(card), isNew: false, preview: null, localDue: now + 60_000 }); // no preview offline: retry in a minute
  }
  save();
  return ev;
}

/** A listening card that comes back (Again, a learning step) plays the word's next sentence: the first of
 *  prompt.alts becomes the prompt and the one just played goes to the end (same as the Android app). */
export function nextSentence(card) {
  const alts = card.prompt?.alts;
  if (card.kind !== "listening" || !alts?.length) return card;
  const { alts: _drop, ...played } = card.prompt;
  return { ...card, prompt: { ...alts[0], alts: [...alts.slice(1), played] } };
}

/** Undoes the most recent answer: the card goes back to the front and an `undo` event is queued. Works offline, repeatedly. */
export function undo(now = Date.now()) {
  const h = S.history.pop();
  if (!h) return null;
  S.queue = S.queue.filter((c) => c.id !== h.card.id);
  const card = { ...h.card };
  delete card.localDue;
  S.queue.unshift(card);
  const ev = { id: uuid(), cardId: h.card.id, kind: "undo", undoes: h.eventId, at: now };
  S.events.push(ev);
  save();
  return ev;
}

/** Local effect of a bad sentence: the card leaves the queue; the server stops serving that sentence. */
export function badSentence(card) {
  S.queue = S.queue.filter((c) => c.id !== card.id);
  S.ops.push({ type: "bad", sentenceId: card.prompt.sentenceId });
  save();
}

/** Local effect of suspend / I know this word: both cards of the lemma leave the queue. */
export function wordAction(lemma, type) {
  S.queue = S.queue.filter((c) => c.lemma !== lemma);
  S.ops.push({ type, lemma });
  save();
}

/** Known / Learning / Unknown from the word popup: applied here at once and sent later with the rest (one pending change
 *  per word: a newer tap replaces an unsent one). */
export function queueWordState(lemma, status) {
  setWordState(lemma, status);
  S.ops = S.ops.filter((o) => !(o.type === "state" && o.lemma === lemma));
  S.ops.push({ type: "state", lemma, status, at: Date.now() }); // `at`: a word deleted since then is not brought back by this change
  save();
}

/** A word was deleted: its cards leave the queue and the undo history, and no queued answer or change for it (or, for a base
 *  word, its separate meanings) is sent any more (the server would refuse them: unknown card / 404). */
export function forgetWord(lemma) {
  const mine = (l) => l === lemma || (!lemma.includes("#") && String(l).startsWith(`${lemma}#`));
  const lemmaOf = (cardId) => cardId.slice(0, cardId.lastIndexOf(":"));
  S.queue = S.queue.filter((c) => !mine(c.lemma));
  S.history = S.history.filter((h) => !mine(h.card.lemma));
  S.events = S.events.filter((e) => !mine(lemmaOf(e.cardId)));
  S.ops = S.ops.filter((o) => !(o.lemma !== undefined && mine(o.lemma)));
  save();
}

/** A word change is still waiting to be sent. */
export const hasPendingState = (lemma) => S.ops.some((o) => o.type === "state" && o.lemma === lemma);

/** After a word's state changed: every saved card (queue and undo history) whose sentence has that lemma shows the new state. */
export function setWordState(lemma, state) {
  for (const c of [...S.queue, ...S.history.map((h) => h.card)]) {
    for (const p of [c.prompt, ...(c.prompt?.alts ?? [])]) {
      const w = p?.words?.[lemma];
      if (w) w.state = state;
    }
  }
  save();
}

/** Cards the server reports as changed: refresh the not-yet-answered copies (state, due and the button previews). */
function applyServerCards(cards) {
  for (const sc of cards ?? []) {
    if (S.events.some((e) => e.cardId === sc.id)) continue; // newer local answers: the server copy is stale
    const c = S.queue.find((q) => q.id === sc.id);
    if (!c) continue;
    Object.assign(c, { state: sc.state, due: sc.due, stability: sc.stability, reps: sc.reps, lapses: sc.lapses, preview: sc.preview, isNew: sc.state === 0 });
  }
}

let flushing = null;

/**
 * Sends pending events (200 at a time), then pending word/sentence actions. Resolves {ok, error}:
 * a network failure keeps everything for the next try; 401/403 are rethrown so the page can show the gate.
 */
export function flush() {
  flushing ??= doFlush().finally(() => { flushing = null; });
  return flushing;
}

async function doFlush() {
  try {
    while (S.events.length) {
      const chunk = S.events.slice(0, 200);
      const r = await api.postReviews(chunk);
      const done = new Set(chunk.map((e) => e.id));
      S.events = S.events.filter((e) => !done.has(e.id));
      S.rejected += r.rejected?.length ?? 0;
      applyServerCards(r.cards);
      save();
      if (r.blame?.length) hooks.onBlame?.(r.blame);
    }
    while (S.ops.length) {
      const op = S.ops[0];
      try {
        if (op.type === "bad") await api.markBad(op.sentenceId);
        else if (op.type === "state") {
          const r = await api.setWordState(op.lemma, op.status, op.at);
          S.ops = S.ops.filter((x) => x !== op); // (a tap meanwhile replaced it with a newer op: that one stays)
          save();
          hooks.onWordState?.(r);
          continue;
        } else await api.wordAction(op.lemma, op.type === "known" ? "known" : "suspend");
      } catch (e) {
        if (e.kind !== "notfound") throw e; // a word or sentence the server does not know is dropped
      }
      S.ops.shift();
      save();
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof api.ApiError && (e.kind === "unauthorized" || e.kind === "forbidden")) throw e;
    save();
    return { ok: false, error: e };
  }
}

/** Replaces the queue with a fresh batch. Only after everything pending was sent, so the server's view is current. */
export async function refill(limit = 30) {
  const f = await flush();
  if (!f.ok || pendingCount()) return { ok: false, error: f.error };
  try {
    const b = await api.getBatch(limit, mode() === "all" ? null : mode());
    S.meta = { now: b.now, day: b.day, settings: b.settings, counts: b.counts };
    S.queue = b.cards;
    save();
    prefetchAudio().catch(() => {});
    fillAltWords().catch(() => {});
    return { ok: true };
  } catch (e) {
    if (e instanceof api.ApiError && (e.kind === "unauthorized" || e.kind === "forbidden")) throw e;
    return { ok: false, error: e };
  }
}

/** The batch gives only each listening card's first sentence its word data (segs/words, for the tap popup); the
 *  other sentences (prompt.alts) get theirs here, in the background, so a card that comes back has its popup too.
 *  Offline or on error nothing changes: those sentences just have no popup until the next batch. */
export async function fillAltWords() {
  const lacking = (p) => p && p.sentenceId && !p.segs;
  const cards = () => [...S.queue, ...S.history.map((h) => h.card)].filter((c) => c.kind === "listening");
  const ids = [...new Set(cards().flatMap((c) => (c.prompt.alts ?? []).filter(lacking).map((a) => a.sentenceId)))];
  for (let i = 0; i < ids.length; i += 100) {
    let got;
    try { got = await api.getSentenceWords(ids.slice(i, i + 100)); } catch { return; }
    for (const c of cards()) for (const a of c.prompt.alts ?? []) if (lacking(a) && got[a.sentenceId]) Object.assign(a, got[a.sentenceId]);
    save();
  }
}

// ---------------------------------------------------------------- audio (Cache API 'korean-srs-audio')
const audioKey = (card) => api.apiBase() + card.prompt.audioUrl;
const hasCaches = () => typeof caches !== "undefined";

/** An object URL for the card's sentence audio: from the cache if there, else downloaded with the token and cached. */
export async function audioUrl(card) {
  const key = audioKey(card);
  let cache = null;
  if (hasCaches()) {
    cache = await caches.open(AUDIO_CACHE);
    const hit = await cache.match(key);
    if (hit) return URL.createObjectURL(await hit.blob());
  }
  const res = await api.request(card.prompt.audioUrl, { raw: true });
  if (cache) { try { await cache.put(key, res.clone()); } catch {} }
  return URL.createObjectURL(await res.blob());
}

/** Downloads the audio of every queued listening card (3 at a time) and drops cached audio nobody needs any more. */
export async function prefetchAudio() {
  if (!hasCaches()) return;
  const cache = await caches.open(AUDIO_CACHE);
  const listening = [...S.queue, ...S.history.map((h) => h.card)].filter((c) => c.kind === "listening" && c.prompt?.audioUrl);
  // Each card's sentence and the next two it would play if it comes back; the rest of its sentences are kept if saved.
  const cards = listening.flatMap((c) => { const n1 = nextSentence(c), n2 = nextSentence(n1); return [c, n1, n2]; });
  const wanted = new Set([...cards.map(audioKey), ...listening.flatMap((c) => (c.prompt.alts ?? []).map((a) => api.apiBase() + a.audioUrl))]);
  for (const req of await cache.keys()) if (!wanted.has(req.url)) await cache.delete(req);
  const todo = [];
  const keys = new Set();
  for (const c of cards) if (!keys.has(audioKey(c)) && keys.add(audioKey(c)) && !(await cache.match(audioKey(c)))) todo.push(c);
  const worker = async () => {
    for (let c; (c = todo.shift());) {
      try {
        const res = await api.request(c.prompt.audioUrl, { raw: true });
        await cache.put(audioKey(c), res);
      } catch (e) {
        if (e instanceof api.ApiError && e.kind === "network") return; // offline: try again next time
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}
