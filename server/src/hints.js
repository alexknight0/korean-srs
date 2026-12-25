// Spelling hints. A word is shown as a pattern such as `_ 삽 _`: one (or a few) of its syllables
// are revealed, chosen so that no similar-meaning word could also fit what is shown.

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "onto", "one", "your", "you", "its", "not", "has", "have", "are", "was", "out", "off", "something", "someone", "etc"]);

const stem = (w) => {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s")) return w.slice(0, -1);
  return w;
};

/** Head gloss: the text before ' (' lower-cased, e.g. "Shovel (tool)" -> "shovel". */
export function headGloss(english) {
  return String(english).split(" (")[0].toLowerCase().trim();
}

/** Content tokens of the head gloss; leading 'to', stopwords and words under 3 letters are dropped. */
export function glossTokens(english) {
  const tokens = new Set();
  for (const part of headGloss(english).split(/[,;/]| or /)) {
    const words = part.replace(/[^a-z0-9' -]/g, " ").split(/\s+/).filter(Boolean);
    if (words[0] === "to") words.shift();
    for (const w of words) if (w.length >= 3 && !STOP.has(w)) tokens.add(stem(w));
  }
  return tokens;
}

/** Two words are confusable when their head glosses share a content token or one contains the other.
 *  Over-inclusive on purpose: an extra hint costs little. */
export function confusable(a, b) {
  const ha = headGloss(a), hb = headGloss(b);
  if (!ha || !hb) return false;
  if (ha.includes(hb) || hb.includes(ha)) return true;
  const ta = glossTokens(a);
  for (const t of glossTokens(b)) if (ta.has(t)) return true;
  return false;
}

export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Deterministic rng (mulberry32) so every client and every refresh agrees. */
export function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const syllables = (w) => [...String(w).replace(/\s+/g, "")];

function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

const INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";

/** The initial consonant (jamo) of a Hangul syllable, or null for anything else (Latin letters, digits, bare jamo). */
export function initialOf(ch) {
  const c = ch.codePointAt(0) - 0xac00;
  return c >= 0 && c < 11172 ? INITIALS[Math.floor(c / 588)] : null;
}

// Vowels whose small tick (ㅓ ㅔ ㅕ ㅖ) is drawn into the consonant's own columns in common fonts, so the initial cannot be cut cleanly
// out of the syllable on a client (docs/hint-glyph.js). Such syllables are never shown as an initial only; the hint shows them whole or hides them.
const TICK_VOWELS = new Set([4, 5, 6, 7]);
const canDrawInitial = (ch) => initialOf(ch) !== null && !TICK_VOWELS.has(Math.floor(((ch.codePointAt(0) - 0xac00) % 588) / 28));

// How much of a syllable a hint shows: nothing, only its initial consonant, or the whole syllable.
const HIDDEN = 0, INITIAL = 1, FULL = 2;

/** True when `other` could still be the answer given what is shown. The pattern also shows how many syllables the
 *  word has, so a rival of another length is already ruled out (a longer word that starts with the answer, such as
 *  도전하다 for 도전, never needs a syllable revealed to be told apart). */
const matchesAll = (word, other, levels) => other.length === word.length && levels.every((lv, i) => lv === HIDDEN
  || (lv === FULL ? other[i] === word[i] : initialOf(other[i]) !== null && initialOf(other[i]) === initialOf(word[i])));

/** hintFor(word, confusableWords, rng, { partial }) -> { pattern, shown, initials? } or null when nothing is confusable
 *  (or nothing can be shown without giving the whole word away).
 *  `shown` = revealed whole syllables, `initials` (only with `partial`) = syllables of which just the initial consonant is
 *  shown, written `ㄱ_` in the pattern; `glyphs` = those whole syllables in the same order, so a client can draw the initial
 *  exactly where it sits in the real syllable without the vowel and final (see docs/hint-glyph.js). Prefers the least revealing hint that no confusable word fits: one initial (only
 *  with `partial`), one syllable, two initials, two syllables; else positions are added greedily until none fit. The hint
 *  never shows every syllable in full: when a rival still fits after that, the English prompt has to tell them apart. */
export function hintFor(word, confusableWords, rng = Math.random, { partial = false } = {}) {
  const w = syllables(word);
  const others = confusableWords.map(syllables).filter((o) => o.join("") !== w.join(""));
  if (!confusableWords.length) return null;
  const canInitial = (i) => partial && canDrawInitial(w[i]);
  const all = w.map((_, i) => i);
  const levelsOf = (items) => { const lv = w.map(() => HIDDEN); for (const [i, l] of items) lv[i] = l; return lv; };
  const ok = (items) => !others.some((o) => matchesAll(w, o, levelsOf(items)));
  const result = (items) => {
    const lv = levelsOf(items);
    if (lv.every((l) => l === HIDDEN)) return null;
    const pattern = w.map((c, i) => (lv[i] === FULL ? c : lv[i] === INITIAL ? `${initialOf(c)}_` : "_")).join(" ");
    const initials = all.filter((i) => lv[i] === INITIAL);
    return { pattern, shown: all.filter((i) => lv[i] === FULL), ...(initials.length ? { initials, glyphs: initials.map((i) => w[i]) } : {}) };
  };
  // At most this many syllables in full, so the answer is never handed over.
  const maxFull = w.length - 1;

  const kinds = partial ? [[INITIAL, 1], [FULL, 1], [INITIAL, 2], [FULL, 2]] : [[FULL, 1], [FULL, 2]];
  for (const [level, n] of kinds) {
    if (n > w.length || (level === FULL && n > maxFull)) continue;
    const spots = all.filter((i) => level === FULL || canInitial(i));
    const combos = n === 1 ? spots.map((i) => [i]) : spots.flatMap((i) => spots.filter((j) => j > i).map((j) => [i, j]));
    for (const c of shuffle(combos, rng)) if (ok(c.map((i) => [i, level]))) return result(c.map((i) => [i, level]));
  }

  // Greedy: keep adding the position (initial, or an initial upgraded to the whole syllable) that removes the most
  // remaining matches, until none remain or nothing more can be added.
  const items = new Map();
  let remaining = others;
  while (remaining.length) {
    let best = null, bestLeft = remaining.length;
    for (const i of shuffle(all, rng)) {
      const cur = items.get(i) ?? HIDDEN;
      const fulls = [...items.values()].filter((l) => l === FULL).length;
      for (const l of [INITIAL, FULL]) {
        if (l <= cur || (l === INITIAL && !canInitial(i)) || (l === FULL && fulls >= maxFull)) continue;
        const left = remaining.filter((o) => matchesAll(w, o, levelsOf([[i, l]]))).length;
        if (left < bestLeft) { best = [i, l]; bestLeft = left; }
      }
    }
    if (!best) break;
    items.set(best[0], best[1]);
    remaining = remaining.filter((o) => matchesAll(w, o, levelsOf([best])));
  }
  return result([...items]);
}

/** True when no confusable word fits what the hint shows (`initials` = syllables of which only the initial is shown). */
export function isUnambiguous(word, confusableWords, shown, initials = []) {
  const w = syllables(word);
  const levels = w.map((_, i) => (shown.includes(i) ? FULL : initials.includes(i) ? INITIAL : HIDDEN));
  return !confusableWords.map(syllables).some((o) => o.join("") !== w.join("") && matchesAll(w, o, levels));
}
