// Kiwi validation of generated sentences: which dictionary-form words does a sentence contain,
// and are they all words Alex knows (plus the target word, plus at most one allowed extra)?
//
// Tokens become lemmas exactly as in the Smarter Subtitles extension (lib.wordSegments from
// ~/projects/netflix-dual-subs): counted tags only, verbs/adjectives get 다, names and
// interjections are ignored, and grammar patterns (-고 싶다) are merged into the word they follow.
// The Kiwi code and model are used in place via KIWI_ROOT, never copied.
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { say } from './quiet.mjs';
import { tagSource } from './failures.mjs';

export const KIWI_ROOT = process.env.KIWI_ROOT || path.join(os.homedir(), 'projects/netflix-dual-subs');

let loading = null;
function load() {
  if (!loading) {
    loading = (async () => {
      const { nodeAnalyser } = await import(path.join(KIWI_ROOT, 'scripts/node-analyser.mjs'));
      const lib = createRequire(import.meta.url)(path.join(KIWI_ROOT, 'src/lib.js'));
      return { analyser: await nodeAnalyser(), lib };
    })();
    loading.catch(() => {}); // (reported through the callers below)
  }
  return loading.catch((err) => { throw tagSource(err, 'kiwi'); }); // (tagged: the Words page says "Kiwi couldn't check the sentences")
}

/** The extension's lib.js (pure code, no model): dictKey, dictSummary, hanjaSpellings, wordSegments... */
export const getLib = () => createRequire(import.meta.url)(path.join(KIWI_ROOT, 'src/lib.js'));

/** Word segments of each text as lib.wordSegments makes them: [{text, lemma, kind, ...} | {text}]. The texts of
 *  the segments join back to the input, so offsets can be summed up (see segments.mjs). */
export async function segmentsOfMany(texts) {
  const { analyser, lib } = await load();
  try { return analyser.analyse(texts).map((tokens, i) => lib.wordSegments(texts[i], tokens)); } catch (err) { throw tagSource(err, 'kiwi'); }
}

/** Counted dictionary-form words of each text, in order (repeats kept): string[][]. */
export async function lemmasOfMany(texts) {
  const { analyser, lib } = await load();
  try {
    return analyser.analyse(texts).map((tokens, i) =>
      lib.wordSegments(texts[i], tokens).filter((s) => s.kind === 'word').map((s) => s.lemma));
  } catch (err) { throw tagSource(err, 'kiwi'); }
}

export async function lemmasOf(text) {
  return (await lemmasOfMany([text]))[0];
}

/** Pure part of the check, given the lemma list (so it is testable without Kiwi).
 *  known / ignored: Set of lemmas. extras: lemmas that may appear as the one allowed non-known word.
 *  -> { ok, lemmas, disallowed: [...], extra: lemma|null, reason } */
export function judge(lemmas, { target, known, ignored = new Set(), extras = [] }) {
  const hits = lemmas.filter((l) => l === target).length;
  const allowed = new Set(extras);
  const outside = [...new Set(lemmas.filter((l) => l !== target && !known.has(l) && !ignored.has(l)))];
  const usedExtras = outside.filter((l) => allowed.has(l));
  const disallowed = outside.filter((l) => !allowed.has(l));
  let reason = null;
  if (hits === 0) reason = `target ${target} not found (Kiwi read: ${lemmas.join(' ')})`;
  else if (hits > 1) reason = `target ${target} appears ${hits} times`;
  else if (disallowed.length) reason = `not known: ${disallowed.join(', ')}`;
  else if (usedExtras.length > 1) reason = `more than one extra word: ${usedExtras.join(', ')}`;
  return {
    ok: reason === null,
    lemmas: [...new Set(lemmas)],
    disallowed: usedExtras.length > 1 ? [...disallowed, ...usedExtras] : disallowed,
    extra: reason === null && usedExtras.length === 1 ? usedExtras[0] : null,
    reason,
  };
}

// Kiwi does not know every word (slang, game terms such as 간지나다), and then it splits the target into
// other lemmas so it is never found. For that case the generator reports `form`, the target exactly as written
// in the sentence (e.g. 간지나 in 간지나요). The form is cut out of the text and Kiwi reads the rest, so every
// OTHER word is still checked. Ending fragments Kiwi leaves behind after the cut are not words.
const FRAGMENTS = new Set(['요', '니다', '습니다', '게', '네요']);
const lead = (w) => [...w.normalize('NFD')].slice(0, 2).join('');

/** The text with the reported form cut out, or null when the form is not a plausible spelling of the target:
 *  it must occur exactly once in the text and start with the same first syllable (consonant + vowel) as the target. */
export function cutForm(text, form, target) {
  if (!form || form.length < 2 || !text.includes(form) || text.indexOf(form) !== text.lastIndexOf(form)) return null;
  if (lead(form) !== lead(target)) return null;
  return text.replace(form, ' ');
}

/** Judges a sentence. fullLemmas: Kiwi's lemmas of the whole text. cutLemmas: Kiwi's lemmas of the text with
 *  the target's form cut out (or null). The normal check is used whenever Kiwi finds the target itself. */
export function judgeWithForm(fullLemmas, cutLemmas, opts) {
  const direct = judge(fullLemmas, opts);
  if (fullLemmas.includes(opts.target) || !cutLemmas) return direct;
  const rest = cutLemmas.filter((l) => !FRAGMENTS.has(l) && l !== opts.target);
  const viaForm = judge([opts.target, ...rest], opts);
  return { ...viaForm, viaForm: true };
}

/** Phrases (자체 휴강, 마음에 들다) are entries like words, but Kiwi reads them as their parts. [parts] is Kiwi's
 *  reading of the phrase itself (lemmasOf("자체 휴강") = 자체, 휴강): wherever those lemmas come one after another in a
 *  sentence's lemma list, they become the one phrase lemma, so the target is found and its parts are not words
 *  that have to be known. Without parts (a single word) the list is returned as it was. */
export function mergePhrase(lemmas, phrase, parts) {
  if (!parts || parts.length < 2) return lemmas;
  const out = [];
  for (let i = 0; i < lemmas.length; ) {
    if (parts.every((p, k) => lemmas[i + k] === p)) { out.push(phrase); i += parts.length; }
    else out.push(lemmas[i++]);
  }
  return out;
}

export async function checkSentence({ text, target, known, ignored = new Set(), extras = [] }) {
  return judge(await lemmasOf(text), { target, known, ignored, extras });
}

// `node kiwi-check.mjs 문장 ...` prints the lemma list of each text.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const texts = process.argv.slice(2);
  (await lemmasOfMany(texts)).forEach((l, i) => say(texts[i], '->', l.join(' ')));
}
