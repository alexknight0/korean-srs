// Turns Kiwi word segments into the `words` JSON stored with a sentence (see plan: server migration 0002):
//   {"segs": [[a, b, "lemma"], ...], "glosses": {"lemma": {"en": "...", "hanja": [{"sp": "木", "ch": [["木","목","tree"]]}]}}}
// a, b are UTF-16 offsets into the sentence (b exclusive). A word's span includes its particle or ending
// (나무에 -> one span, lemma 나무); grammar is never a word.

export const MAX_WORDS_CHARS = 3900; // the Worker rejects more than 4096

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

/** Builds the words object: one gloss per distinct lemma (target's falls back to `targetEnglish`).
 *  `dict` = { gloss(lemma, fallback), hanja(lemma) } from dict.mjs. Shrinks to fit the Worker's size limit. */
export async function buildWords({ text, segments, target, form, targetEnglish = '', dict }) {
  const { spans, viaForm } = withTargetSpan(text, spansOf(text, segments), target, form);
  const glosses = {};
  for (const lemma of new Set(spans.map((s) => s[2]))) {
    const hanja = await dict.hanja(lemma);
    glosses[lemma] = { en: await dict.gloss(lemma, lemma === target ? targetEnglish : ''), ...(hanja.length ? { hanja } : {}) };
  }
  const words = { segs: spans, glosses };
  // Too big: drop hanja of non-target words first, then of all, then cut the glosses.
  const size = () => JSON.stringify(words).length;
  for (const only of [(l) => l !== target, () => true]) {
    for (const [lemma, g] of Object.entries(glosses)) if (size() > MAX_WORDS_CHARS && only(lemma)) delete g.hanja;
  }
  for (const g of Object.values(glosses)) if (size() > MAX_WORDS_CHARS) g.en = g.en.slice(0, 40);
  return { words, viaForm };
}
