// Which sentences may be served for a word, and which one comes next.

import { MIN_SHARE, baseOf } from "./words.js";

export const MAX_EXTRAS = 1;

/** A sentence is servable when every lemma except its target word and its extras is known
 *  (effective known incl. probably-known, family and loanword rules) or ignored. */
export function validateForServe(sentence, knownSet) {
  const extras = new Set(sentence.extras ?? []);
  const target = baseOf(sentence.lemma); // a variant's sentence is made of its base word
  for (const l of sentence.lemmas) {
    if (l === sentence.lemma || l === target || extras.has(l)) continue;
    if (!knownSet.has(l)) return false;
  }
  return true;
}

/** Checks the shape of a sentence sent by the generator; returns an error string or null. */
export function checkShape(s) {
  if (!s || typeof s !== "object") return "sentence must be an object";
  for (const k of ["lemma", "ko", "en"]) if (typeof s[k] !== "string" || !s[k].trim()) return `${k} must be a non-empty string`;
  if (!Array.isArray(s.lemmas) || !s.lemmas.length || !s.lemmas.every((x) => typeof x === "string" && x)) return "lemmas must be an array of strings";
  if (!s.lemmas.includes(baseOf(s.lemma))) return "lemmas must contain the target lemma";
  if (s.sense !== undefined && s.sense !== null && (typeof s.sense !== "string" || !s.sense.trim() || s.sense.length > 120)) return "sense must be a string of at most 120 characters";
  if (s.extras !== undefined) {
    if (!Array.isArray(s.extras) || !s.extras.every((x) => typeof x === "string" && x)) return "extras must be an array of strings";
    if (s.extras.length > MAX_EXTRAS) return `extras may hold at most ${MAX_EXTRAS} word`;
    if (!s.extras.every((x) => s.lemmas.includes(x))) return "extras must also appear in lemmas";
  }
  if (s.words !== undefined && s.words !== null) {
    const err = checkWords(s.words, s.ko);
    if (err) return err;
  }
  return null;
}

export const MAX_WORDS_BYTES = 20000;

/** Checks the optional `words` of a sentence: {segs: [[a, b, lemma], ...], glosses: {lemma: {en, base?, hanja?, meanings?: [{g, p?, d?, h?}]}}}.
 *  a and b are UTF-16 offsets into `ko` (b exclusive). Returns an error string or null. */
export function checkWords(w, ko) {
  if (!w || typeof w !== "object" || Array.isArray(w)) return "words must be an object";
  if (!Array.isArray(w.segs)) return "words.segs must be an array";
  for (const g of w.segs) {
    if (!Array.isArray(g) || g.length !== 3 || !Number.isInteger(g[0]) || !Number.isInteger(g[1]) || typeof g[2] !== "string" || !g[2]) return "words.segs entries must be [start, end, lemma]";
    if (g[0] < 0 || g[1] <= g[0] || g[1] > ko.length) return "words.segs offsets must lie inside ko";
  }
  if (!w.glosses || typeof w.glosses !== "object" || Array.isArray(w.glosses)) return "words.glosses must be an object";
  for (const [lemma, g] of Object.entries(w.glosses)) {
    if (!g || typeof g !== "object" || typeof g.en !== "string") return `words.glosses.${lemma}.en must be a string`;
    if (g.base !== undefined && typeof g.base !== "string") return `words.glosses.${lemma}.base must be a string`;
    if (g.hanja !== undefined && !Array.isArray(g.hanja)) return `words.glosses.${lemma}.hanja must be an array`;
    if (g.meanings !== undefined) {
      if (!Array.isArray(g.meanings) || g.meanings.length > 12) return `words.glosses.${lemma}.meanings must be a list of at most 12`;
      for (const m of g.meanings) {
        if (!m || typeof m !== "object" || typeof m.g !== "string" || !m.g) return `words.glosses.${lemma}.meanings need a gloss g`;
        if ((m.p !== undefined && typeof m.p !== "string") || (m.h !== undefined && typeof m.h !== "string")) return `words.glosses.${lemma}.meanings p and h must be strings`;
        if (m.d !== undefined && (!Array.isArray(m.d) || m.d.length > 4 || m.d.some((d) => typeof d !== "string"))) return `words.glosses.${lemma}.meanings d must be a list of strings`;
      }
    }
  }
  if (JSON.stringify(w).length > MAX_WORDS_BYTES) return `words is over ${MAX_WORDS_BYTES} bytes`;
  return null;
}

/** One sentence of `list`, chosen at random with the weight share(sense) / (sentences of that sense in the list); a sentence
 *  without a known sense counts as 100 / the number of senses. undefined for an empty list. */
function weightedFirst(list, shares, rng) {
  if (!list.length) return undefined;
  const per = new Map();
  for (const s of list) per.set(s.sense ?? null, (per.get(s.sense ?? null) ?? 0) + 1);
  const mean = [...shares.values()].reduce((a, b) => a + b, 0) / shares.size;
  const w = list.map((s) => Math.max(shares.get(s.sense) ?? mean, 0.5) / per.get(s.sense ?? null));
  let r = rng() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < list.length; i++) { r -= w[i]; if (r < 0) return list[i]; }
  return list[list.length - 1];
}

/** pick(candidates, seen, lastId, rng): `candidates` are the active sentences of one word (any order);
 *  `seen` is the Set of sentence ids already used in the current cycle; `knownSet` filters them.
 *  Takes the first unseen valid sentence in random order; when none is left it starts a new cycle
 *  (so `seen` is treated as empty), never repeating the previous sentence if it can help it.
 *  `lastSense` (optional): the sense of the previous sentence; an unseen sentence of a different sense is preferred.
 *  Returns { sentence, newCycle } or null when the pool has no valid sentence. */
export function pick(candidates, knownSet, seen, lastId, rng = Math.random, lastSense = null, shares = null) {
  let valid = candidates.filter((s) => validateForServe(s, knownSet));
  if (!valid.length) return null;
  // With the word's usage shares (Map gloss -> percent): a sense under MIN_SHARE is only played when nothing else is left, and
  // the choice among the unseen ones is weighted by the share of each sentence's sense (split over that sense's sentences).
  if (shares) {
    const common = valid.filter((s) => !s.sense || !shares.has(s.sense) || shares.get(s.sense) >= MIN_SHARE);
    if (common.length) valid = common;
  }
  const shuffled = [...valid].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
  const differs = shares ? (list) => weightedFirst(list, shares, rng) : (list) => (lastSense && list.find((s) => s.sense && s.sense !== lastSense)) || list[0];
  const unseen = differs(shuffled.filter((s) => !seen.has(s.id) && s.id !== lastId));
  if (unseen) return { sentence: unseen, newCycle: false };
  // Everything valid was used this cycle (or only the last one is unseen): begin a new cycle.
  const fresh = differs(shuffled.filter((s) => s.id !== lastId)) ?? shuffled[0];
  return { sentence: fresh, newCycle: true };
}
