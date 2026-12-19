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

export const KIWI_ROOT = process.env.KIWI_ROOT || path.join(os.homedir(), 'projects/netflix-dual-subs');

let loading = null;
function load() {
  if (!loading) {
    loading = (async () => {
      const { nodeAnalyser } = await import(path.join(KIWI_ROOT, 'scripts/node-analyser.mjs'));
      const lib = createRequire(import.meta.url)(path.join(KIWI_ROOT, 'src/lib.js'));
      return { analyser: await nodeAnalyser(), lib };
    })();
  }
  return loading;
}

/** Counted dictionary-form words of each text, in order (repeats kept): string[][]. */
export async function lemmasOfMany(texts) {
  const { analyser, lib } = await load();
  return analyser.analyse(texts).map((tokens, i) =>
    lib.wordSegments(texts[i], tokens).filter((s) => s.kind === 'word').map((s) => s.lemma));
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

export async function checkSentence({ text, target, known, ignored = new Set(), extras = [] }) {
  return judge(await lemmasOf(text), { target, known, ignored, extras });
}

// `node kiwi-check.mjs 문장 ...` prints the lemma list of each text.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const texts = process.argv.slice(2);
  (await lemmasOfMany(texts)).forEach((l, i) => console.log(texts[i], '->', l.join(' ')));
}
