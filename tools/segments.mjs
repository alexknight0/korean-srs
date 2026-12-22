// Turns Kiwi word segments into the `words` JSON stored with a sentence (see plan: server migration 0002):
//   {"segs": [[a, b, "lemma"], ...], "glosses": {"lemma": {"en": "...", "hanja": [{"sp": "木", "ch": [["木","목","tree"]]}]}}}
// a, b are UTF-16 offsets into the sentence (b exclusive). A word's span includes its particle or ending
// (나무에 -> one span, lemma 나무); grammar is never a word.

export const MAX_WORDS_CHARS = 19000; // the Worker rejects more than 20000

/** Spans of the counted words. `segments` are lib.wordSegments' output; their texts join back to `text`. */
export function spansOf(text, segments) {
  if (segments.map((s) => s.text).join('') !== text) throw new Error('segments do not join back to the text');
  const spans = [];
  let at = 0;
  for (const s of segments) {
    const end = at + s.text.length;
    if (s.kind === 'word' && s.lemma) spans.push([at, end, s.lemma]);
    at = end;
  }
  return spans;
}

const PUNCT = /[\s.,!?'"~…·:;()“”‘’]/;

/** Makes sure `target` has a span. Kiwi may split a word it does not know (간지나요 -> 간 + 지다). The span is
 *  then the reported `form` (as written in the sentence), or the target without its final 다 when no form is known,
 *  extended to the end of its space-separated chunk (the ending stays part of the word); overlapping spans go.
 *  Returns {spans, viaForm}. */
export function withTargetSpan(text, spans, target, form) {
  if (spans.some((s) => s[2] === target)) return { spans, viaForm: false };
  const stem = target.endsWith('다') && target.length > 1 ? target.slice(0, -1) : target;
  const useForm = Boolean(form && text.includes(form));
  const needle = useForm ? form : stem;
  const a = text.indexOf(needle);
  if (a < 0 || (!useForm && text.indexOf(needle, a + 1) >= 0)) return { spans, viaForm: false };
  let b = a + needle.length;
  while (b < text.length && !PUNCT.test(text[b])) b++;
  const kept = spans.filter(([x, y]) => y <= a || x >= b);
  return { spans: [...kept, [a, b, target]].sort((p, q) => p[0] - q[0]), viaForm: true };
}

/** A phrase target (parts = Kiwi's lemmas of it, see kiwi-check mergePhrase): consecutive spans of its parts become
 *  one span, from the first part's start to the last part's end, with the phrase as its lemma (one tap target). */
export function mergePhraseSpans(spans, phrase, parts) {
  if (!parts || parts.length < 2) return spans;
  const out = [];
  for (let i = 0; i < spans.length; ) {
    if (parts.every((p, k) => spans[i + k]?.[2] === p)) { out.push([spans[i][0], spans[i + parts.length - 1][1], phrase]); i += parts.length; }
    else out.push(spans[i++]);
  }
  return out;
}

/** Builds the words object: one gloss per distinct lemma (target's falls back to `targetEnglish`), with the list of
 *  meanings (glosses.<lemma>.meanings, see dict.meanings; parts of speech first that Kiwi read the word as).
 *  `dict` = { gloss(lemma, fallback), hanja(lemma), meanings?(lemma, {pos}), posForTag?(tag) } from dict.mjs.
 *  Shrinks to fit the Worker's size limit. */
export async function buildWords({ text, segments, target, form, targetEnglish = '', dict, parts = null }) {
  const { spans, viaForm } = withTargetSpan(text, mergePhraseSpans(spansOf(text, segments), target, parts), target, form);
  const glosses = {};
  const tagOf = new Map(segments.filter((s) => s.kind === 'word' && s.lemma && s.tag).map((s) => [s.lemma, s.tag]));
  for (const lemma of new Set(spans.map((s) => s[2]))) {
    const pos = dict.posForTag && tagOf.has(lemma) ? dict.posForTag(tagOf.get(lemma)) : [];
    let meanings = dict.meanings ? await dict.meanings(lemma, { pos }) : [];
    // A phrase the dictionary does not have: its parts' meanings, one row each (자체: oneself · 휴강: cancellation of class).
    if (!meanings.length && parts && lemma === target) {
      meanings = (await Promise.all(parts.map(async (p) => ({ g: `${p}: ${(await dict.gloss(p)) || '?'}` })))).filter((m) => !m.g.endsWith(': ?'));
    }
    // The popup shows the hanja inside each meaning (its `h` spelling): details for those spellings, else the word's own.
    const spellings = [...new Set(meanings.map((m) => m.h).filter((h) => /\p{Script=Han}/u.test(h)))].slice(0, 4);
    const hanja = meanings.length && dict.hanjaOf ? await dict.hanjaOf(spellings, lemma) : await dict.hanja(lemma);
    glosses[lemma] = { en: await dict.gloss(lemma, lemma === target ? targetEnglish : ''), ...(hanja.length ? { hanja } : {}), ...(meanings.length ? { meanings } : {}) };
  }
  const words = { segs: spans, glosses };
  // Too big: shorten the meaning lists of the other words (definitions, then all but 3 meanings), then the target's,
  // then drop hanja of non-target words, then of all, then cut the glosses.
  const size = () => JSON.stringify(words).length;
  const others = (f) => { for (const [lemma, g] of Object.entries(glosses)) if (size() > MAX_WORDS_CHARS && lemma !== target && g.meanings) f(g); };
  others((g) => g.meanings.forEach((m) => delete m.d));
  others((g) => { g.meanings = g.meanings.slice(0, 3); });
  if (size() > MAX_WORDS_CHARS && glosses[target]?.meanings) glosses[target].meanings.forEach((m) => delete m.d);
  for (const only of [(l) => l !== target, () => true]) {
    for (const [lemma, g] of Object.entries(glosses)) if (size() > MAX_WORDS_CHARS && only(lemma)) delete g.hanja;
  }
  for (const g of Object.values(glosses)) if (size() > MAX_WORDS_CHARS) g.en = g.en.slice(0, 40);
  return { words, viaForm };
}
