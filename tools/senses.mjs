// Word senses (plan D3/D4): which senses a sentence batch should cover, how a variant's sentences are told apart
// from the base word's other senses, and how variants from the vocab snapshot become Malmun words. Pure functions
// (no network, no Kiwi), so they are tested with fake data.

/** A variant's Malmun key is `<base>#<sense>` (server/src/words.js baseOf). */
export const baseOf = (lemma) => (lemma.includes('#') ? lemma.slice(0, lemma.indexOf('#')) : lemma);

const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const detailText = (d) => (Array.isArray(d) ? d[0] : d) || '';

/** A sense under this share of everyday use is not written for (plan: weight senses by real usage); it stays learnable as a
 *  variant. Same number in server/src/words.js. */
export const MIN_SHARE = 10;

/** Whole-number shares (percentages) of `n` senses from Gemini's estimate: negatives/non-numbers -> 0, scaled to sum 100 by
 *  the largest remainder. null when the list is the wrong length or every value is 0. */
export function normaliseShares(raw, n) {
  if (!Array.isArray(raw) || raw.length !== n) return null;
  const v = raw.map((x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0));
  const total = v.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const exact = v.map((x) => (x * 100) / total);
  const out = exact.map(Math.floor);
  const order = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; k < 100 - out.reduce((a, b) => a + b, 0); k++) out[order[k][1]]++;
  return out;
}

/** True when every sense of the list has a share (a word whose shares were estimated). */
export const hasShares = (senses) => Array.isArray(senses) && senses.length > 0 && senses.every((s) => Number.isInteger(s.share));

/** A spread word that has several senses but no shares yet. */
export const needsShares = (w) => !w.base && Array.isArray(w.senses) && w.senses.length >= 2 && !hasShares(w.senses);

/** The senses a spread word's sentences cover: those with at least MIN_SHARE percent, most common first (ties: dictionary
 *  order). The commonest sense is always kept. Without shares: all senses in their order (older behaviour). */
export function coveredSenses(senses) {
  if (!hasShares(senses)) return senses;
  const sorted = senses.map((s, i) => ({ s, i })).sort((a, b) => b.s.share - a.s.share || a.i - b.i).map((x) => x.s);
  return sorted.filter((s, i) => i === 0 || s.share >= MIN_SHARE);
}

/** How many sentences of each sense a batch of `need` should have. `senses`: [{g, share?}] (the covered ones), counts:
 *  {gloss: active sentences so far}. With shares, the batch tops each sense up towards share% of (sentences so far + need): a
 *  sense with none gets one first (every covered sense at least 1), then each further sentence goes to the sense furthest
 *  below its share (ties: the larger share, then dictionary order). Without shares the least covered sense gets the next one
 *  (ties: dictionary order). -> number[] (one wanted count per sense, summing to `need`). */
export function assignSenses(senses, counts, need) {
  const have = senses.map((s) => counts[s.g] ?? 0);
  const want = senses.map(() => 0);
  const weighted = hasShares(senses);
  const total = have.reduce((a, b) => a + b, 0) + need;
  const deficit = (i) => (senses[i].share * total) / 100 - have[i];
  for (let k = 0; k < need; k++) {
    let best = 0;
    if (weighted) {
      const empty = senses.map((_, i) => i).filter((i) => have[i] === 0);
      const pool = empty.length ? empty : senses.map((_, i) => i);
      best = pool[0];
      for (const i of pool) if (empty.length ? senses[i].share > senses[best].share : deficit(i) > deficit(best) + 1e-9) best = i;
    } else for (let i = 1; i < senses.length; i++) if (have[i] < have[best]) best = i;
    have[best]++; want[best]++;
  }
  return want;
}

/** The numbered sense list for a variant's prompt: 1 = the variant, then the base's other dictionary senses, then
 *  "any other meaning". `others`: dict.meanings(base) rows [{g, d?}]. -> [{g, d?, other?}] */
export function variantSenseList({ gloss, detail }, others) {
  const list = [{ g: gloss, ...(detail ? { d: detail } : {}) }];
  for (const o of others) {
    if (list.length >= 7) break;
    if (o.g === gloss || list.some((x) => x.g === o.g)) continue;
    const d = detailText(o.d);
    list.push({ g: o.g, ...(d ? { d: cut(d, 200) } : {}) });
  }
  list.push({ g: 'any other meaning of the word', other: true });
  return list;
}

/** The two gates for a variant's sentence: it must report sense 1 itself AND the independent check must read it
 *  as sense 1. -> null when it passes, else a reason. */
export function variantGate(reported, verified) {
  if (reported !== 1) return `reports sense ${reported ?? 'none'}, not the variant's`;
  if (verified !== 1) return `check reads sense ${verified ?? 'none'}, not the variant's`;
  return null;
}

/** Gloss of the sense a spread-word candidate reported (1-based number into `senses`), or null when it reported none. */
export function reportedGloss(senses, n) {
  return Number.isInteger(n) && n >= 1 && n <= senses.length ? senses[n - 1].g : null;
}

/** The English prompt of a spread word: its senses' glosses, joined. */
export const joinedEnglish = (senses) => cut(senses.map((s) => s.g).join('; '), 200);

/** Malmun words for the learning variants of the vocab snapshot that Malmun does not have yet.
 *  snapVariants: /admin/vocab-snapshot `variants`; have: Set of lemmas in Malmun. */
export function variantWords(snapVariants, have, deck = 'vocab-api learning') {
  return (snapVariants ?? [])
    .filter((v) => v.status === 'learning' && v.key && v.key.length <= 100 && !have.has(v.key))
    .map((v) => ({ lemma: v.key, english: v.gloss, origin: null, deck, base: v.base, sense: v.sense, sense_gloss: v.gloss, ...(v.detail ? { sense_detail: v.detail } : {}) }));
}

/** In a variant's sentence the target's segment and gloss carry the variant key (plan D6), so the popup's state buttons
 *  act on the variant: segs [a, b, base] -> [a, b, key]; glosses[base] -> glosses[key] = {en: gloss, base, meanings: [that sense]}
 *  (`hanja`: the spelling of this sense's own homonym, not the base word's others). Returns the same object. */
export function renameTarget(words, base, key, gloss, detail = null, hanja = []) {
  for (const s of words.segs) if (s[2] === base) s[2] = key;
  delete words.glosses[base];
  words.glosses[key] = { en: gloss, base, ...(hanja.length ? { hanja } : {}), meanings: [{ g: gloss, ...(detail ? { d: [cut(detailText(detail), 300)] } : {}) }] };
  return words;
}

/** Only a word whose English came from the dictionary is spread (plan D3): a note, a phrase or a Gemini gloss is the
 *  meaning itself. `via`: 'dictionary' | 'your note' | 'Gemini'. -> [{g, d?}] ([] = not spread) */
export async function sensesFor(via, lemma, dict) {
  return via === 'dictionary' && !/\s/.test(lemma) ? dict.spreadSenses(lemma) : [];
}
