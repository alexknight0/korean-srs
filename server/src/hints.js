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

/** True when `other` agrees with `word` at every shown position (so it could still be the answer). */
const matchesAll = (word, other, idx) => idx.every((i) => i < other.length && other[i] === word[i]);

/** hintFor(word, confusableWords, rng) -> { pattern, shown } or null when nothing is confusable.
 *  Prefers one random syllable no confusable word shares at that position; else a random pair no
 *  confusable word matches at both; else positions are added greedily until none match all of them. */
export function hintFor(word, confusableWords, rng = Math.random) {
  const w = syllables(word);
  const others = confusableWords.map(syllables).filter((o) => o.join("") !== w.join(""));
  if (!confusableWords.length) return null;
  const pattern = (shown) => w.map((c, i) => (shown.includes(i) ? c : "_")).join(" ");
  const all = w.map((_, i) => i);
  const ok = (idx) => !others.some((o) => matchesAll(w, o, idx));

  for (const i of shuffle(all, rng)) if (ok([i])) return { pattern: pattern([i]), shown: [i] };
  const pairs = [];
  for (let i = 0; i < w.length; i++) for (let j = i + 1; j < w.length; j++) pairs.push([i, j]);
  for (const p of shuffle(pairs, rng)) if (ok(p)) return { pattern: pattern(p), shown: p };

  // Greedy: keep adding the position that removes the most remaining matches.
  const shown = [];
  let remaining = others;
  while (remaining.length && shown.length < w.length) {
    let best = null, bestLeft = Infinity;
    for (const i of shuffle(all.filter((x) => !shown.includes(x)), rng)) {
      const left = remaining.filter((o) => matchesAll(w, o, [i])).length;
      if (left < bestLeft) { best = i; bestLeft = left; }
    }
    shown.push(best);
    remaining = remaining.filter((o) => matchesAll(w, o, [best]));
  }
  shown.sort((a, b) => a - b);
  return { pattern: pattern(shown), shown };
}

/** True when the hint reveals only syllables no confusable word has (used by the property test). */
export function isUnambiguous(word, confusableWords, shown) {
  const w = syllables(word);
  return !confusableWords.map(syllables).some((o) => o.join("") !== w.join("") && matchesAll(w, o, shown));
}
