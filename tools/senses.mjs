// Word senses (plan D3/D4): which senses a sentence batch should cover, how a variant's sentences are told apart
// from the base word's other senses, and how variants from the vocab snapshot become Malmun words. Pure functions
// (no network, no Kiwi), so they are tested with fake data.

/** A variant's Malmun key is `<base>#<sense>` (server/src/words.js baseOf). */
export const baseOf = (lemma) => (lemma.includes('#') ? lemma.slice(0, lemma.indexOf('#')) : lemma);

const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const detailText = (d) => (Array.isArray(d) ? d[0] : d) || '';

/** How many sentences of each sense a batch of `need` should have: every sentence goes to the sense with the fewest
 *  active sentences so far (ties: dictionary order, so the commonest sense first). senses: [{g}], counts: {gloss: n}.
 *  -> number[] (one wanted count per sense, summing to `need`). */
export function assignSenses(senses, counts, need) {
  const have = senses.map((s) => counts[s.g] ?? 0);
  const want = senses.map(() => 0);
  for (let k = 0; k < need; k++) {
    let best = 0;
    for (let i = 1; i < senses.length; i++) if (have[i] < have[best]) best = i;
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
