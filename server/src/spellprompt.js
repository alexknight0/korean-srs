// The prompt of a spelling card: which meanings to show, and a hint that tells the answer apart from every similar word
// that could fit the SHOWN meanings. Similar words come from two places: the dictionary rivals stored with the word (`words.rivals`,
// set by tools/sync-learning.mjs; only used while they still match the word's current terms) and the words in Malmun's pool.
import { confusable, hintFor, isUnambiguous, seededRng } from "./hints.js";
import { MAX_SHOWN, MAX_SHOWN_HARD, meaningTerms } from "./meanings.js";
import { baseOf } from "./words.js";

const syllableCount = (w) => [...String(w).replace(/\s+/g, "")].length;

/** The stored rivals [{k, t}] of a card, or [] when absent, malformed or made for other terms than the current ones. */
function storedRivals(raw, terms) {
  let v = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return []; } }
  if (!v || v.for !== terms.join("|") || !Array.isArray(v.r)) return [];
  return v.r.filter((x) => x && typeof x.k === "string" && Array.isArray(x.t));
}

/** Other words (base strings) a prompt showing the terms at `idx` could also mean: stored rivals overlapping a shown term, plus pool
 *  words whose English is confusable with the SHOWN text (a pool word matching only a hidden meaning is no rival). */
function rivalsFor(card, terms, idx, shown, stored, pool) {
  const ko = baseOf(card.lemma);
  const out = new Set();
  for (const r of stored) if (r.t.some((i) => idx.includes(i))) out.add(baseOf(r.k));
  for (const p of pool) if (baseOf(p.lemma) !== ko && confusable(shown, p.english)) out.add(baseOf(p.lemma));
  out.delete(ko);
  return [...out];
}

/** True when the hint (or the lack of a need for one) leaves no same-length rival: a rival of another length is told apart by the pattern. */
function separates(ko, rivals, hint) {
  const same = rivals.filter((r) => syllableCount(r) === syllableCount(ko));
  if (!same.length) return true;
  return !!hint && isUnambiguous(ko, rivals, hint.shown, hint.initials ?? []);
}

/** spellingPrompt(card, pool, seed, { partial }) -> { english, hint, rivals, unresolved }.
 *  card: {id, lemma, english, senses, base, rivals}; pool: rows {lemma, english}. Candidates in order: the first two terms; another pair of the
 *  first three (fewest rivals first); the first three terms; the first two plus a contrast clue "(not X)" (not for a variant, whose gloss stays
 *  verbatim). The first candidate whose hint separates wins; when none does the first two terms are served and `unresolved` is true. */
export function spellingPrompt(card, pool, seed, { partial = false } = {}) {
  const ko = baseOf(card.lemma);
  const terms = meaningTerms(card.english, card.senses, { variant: !!card.base });
  const stored = storedRivals(card.rivals, terms);
  const make = (idx) => {
    const shown = idx.length >= terms.length ? String(card.english) : idx.map((i) => terms[i]).join("; ");
    const rivals = rivalsFor(card, terms, idx, shown, stored, pool);
    return { english: shown, rivals, hint: hintFor(ko, rivals, seededRng(seed), { partial }) };
  };
  const upTo = (n) => Array.from({ length: Math.min(n, terms.length) }, (_, i) => i);
  const first = make(upTo(MAX_SHOWN));
  if (separates(ko, first.rivals, first.hint)) return { ...first, unresolved: false };
  const tries = [];
  if (terms.length > MAX_SHOWN) {
    const pairs = [[0, 2], [1, 2]].filter(([, b]) => b < terms.length).map((p) => make(p)).sort((a, b) => a.rivals.length - b.rivals.length);
    tries.push(...pairs, make(upTo(MAX_SHOWN_HARD)));
  }
  for (const c of tries) if (separates(ko, c.rivals, c.hint)) return { ...c, unresolved: false };
  // Contrast clue: the first candidate's text plus the rivals its hint leaves, named inside the English.
  const left = first.rivals.filter((r) => syllableCount(r) === syllableCount(ko) && !(first.hint && isUnambiguous(ko, [r], first.hint.shown, first.hint.initials ?? [])));
  if (!card.base && left.length && left.length <= 2) return { ...first, english: `${first.english} (not ${left.join(", ")})`, unresolved: false };
  return { ...first, unresolved: true };
}
