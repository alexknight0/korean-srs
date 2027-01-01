// Dictionary rivals of a word: other Korean words whose English could also fit what a spelling prompt shows, found in the
// korean-dict English -> Korean index. Stored with the word (words.rivals, see shared/api-contract.md) so the Worker needs no dictionary;
// it only uses them while `for` still equals its own terms.join('|') (server/src/spellprompt.js).
import { confusable } from '../server/src/hints.js';
import { baseOf } from './senses.mjs';

const MAX_TERMS = 8, MAX_CANDIDATES = 40;
// Words that start or fill many glosses ("being awake", "make a fire") and say nothing about the meaning: taken out of a term before
// comparing, so "being awake" is compared as "awake" and does not match every "being ..." word. A term left empty has no rivals.
const GENERIC = /\b(being|making|make|becoming|become|having|have|doing|state|act|thing|things|person|people|way|kind|type|something|someone|somebody)\b/g;
const core = (t) => t.toLowerCase().replace(GENERIC, ' ').replace(/\s+/g, ' ').trim();

/** findRivals({lemma, terms, dict, liked, limit}) -> { for, r: [{ k, t: [term indexes] }] }.
 *  terms: meaningTerms(english, senses, {variant}) (import it from ../server/src/meanings.js so both sides order terms alike).
 *  liked: Set of words Alex knows, learns or has in Malmun: always plausible; any other word only when its level is 초급/중급. */
export async function findRivals({ lemma, terms, dict, liked = new Set(), limit = 12 }) {
  const own = baseOf(lemma);
  const found = new Map(); // key -> { t:Set, order, known, level }
  let order = 0;
  for (const [i, term] of terms.slice(0, MAX_TERMS).entries()) {
    const c = core(term);
    if (!c) continue;
    let looked = 0;
    for (const { en, key } of await dict.englishRows(c)) {
      if (looked >= MAX_CANDIDATES) break;
      if (!confusable(c, core(en))) continue;
      looked++; // (only real candidates count towards the cap: the shard also holds every other word of the same 3 letters)
      if (key === own || key === lemma || /[#:]/.test(key) || key.length > 100) continue;
      let f = found.get(key);
      if (f) { f.t.add(i); continue; }
      const known = liked.has(key);
      const level = known ? 0 : await dict.level(key);
      if (!known && level !== 1 && level !== 2) continue; // (implausible: an uncommon word Alex has never met)
      found.set(key, { t: new Set([i]), order: order++, known, level });
    }
  }
  const r = [...found].sort(([, a], [, b]) => Number(b.known) - Number(a.known) || b.t.size - a.t.size || a.level - b.level || a.order - b.order)
    .slice(0, limit).map(([k, f]) => ({ k, t: [...f.t].sort((x, y) => x - y) }));
  return { for: terms.join('|'), r };
}
