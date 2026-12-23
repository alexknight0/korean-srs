// Sentence writing with Gemini (structured JSON output through the Interactions API).
// The key comes from GEMINI_API_KEY, else ~/Documents/gemini-api-key.txt, when first needed, and is never logged.
import { GoogleGenAI } from '@google/genai';
import { logUsage } from './usage.mjs';
import { geminiKey } from './env.mjs';
import { isQuiet, errText } from './quiet.mjs';

export const MODEL = 'gemini-3.1-flash-lite';

let client = null;
function getClient() {
  if (!client) client = new GoogleGenAI({ apiKey: geminiKey() });
  return client;
}

// `sense` (only asked for when the prompt has a numbered sense list) is the number of the sense the sentence uses.
// `extra` is "" when the sentence uses no word outside the known list besides the target.
const schemaFor = (numbered) => ({
  type: 'object',
  properties: {
    sentences: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ko: { type: 'string' }, en: { type: 'string' }, form: { type: 'string' }, extra: { type: 'string' }, ...(numbered ? { sense: { type: 'integer' } } : {}) },
        required: ['ko', 'en', 'form', 'extra', ...(numbered ? ['sense'] : [])],
      },
    },
  },
  required: ['sentences'],
});

/** For tests: a fake client with `interactions.create`. */
export function setClientForTests(c) { client = c; }

const senseLines = (senses) => senses.map((s, i) => `${i + 1}. ${s.g}${s.d ? ` (${s.d})` : ''}`);

/** `senses`: numbered sense list [{g, d?}] (plan D3/D4). With `variant`, sense 1 is the only one to use and the others
 *  (the word's other meanings) are forbidden; else `wants` (a count per sense) says how many sentences each sense gets. */
export function buildPrompt({ target, gloss, known, n, avoid, allowExtra, feedback, senses = null, wants = null, variant = false }) {
  const lines = [
    `Write ${n} different Korean sentences for a learner. Each sentence must contain the target word ${target} (meaning: ${gloss}) exactly once, in any conjugation or particle form.`,
    '',
    'Rules:',
    '- Grammar is assumed fully known: use any grammar, endings and particles. Only VOCABULARY is limited.',
    `- Every other word (noun, verb, adjective, adverb, pronoun) must come from this list of words the learner knows: ${known.join(', ')}.`,
    '- Do not use any other vocabulary, and no proper names (people, places, brands).',
    '- Natural, short, everyday sentences (4 to 10 words) that make the meaning of the target word clear from context.',
    '- Use polite 요 endings (해요체) or 합쇼체 (-ㅂ니다). Never 반말: the text-to-speech reads 반말 as a question.',
    '- Each sentence must be a different situation; vary subject, tense, and sentence type.',
    '- Give a natural English translation in `en`.',
    `- In \`form\` write the target word exactly as it appears in the sentence, copied character for character, without particles or sentence endings where possible (for example 간지나 for 간지나요, 삽 for 삽이). It must occur exactly once in \`ko\`.`,
  ];
  if (senses && variant) {
    lines.push(
      `- ${target} has several meanings, numbered below. Use it ONLY in meaning 1 (${gloss}), never in any other meaning, and in each sentence report the number of the meaning you used in \`sense\`.`,
      ...senseLines(senses).map((l) => `  ${l}`),
    );
  } else if (senses) {
    lines.push(
      `- ${target} has several meanings, numbered below. Spread the sentences over them as asked and report the number of the meaning each sentence uses in \`sense\`.`,
      ...senseLines(senses).map((l, i) => `  ${l}${wants ? ` -> write ${wants[i]} sentence${wants[i] === 1 ? '' : 's'}` : ''}`),
    );
  }
  if (allowExtra) {
    lines.push(`- This one word outside the list is allowed because ${target} is almost always used with it: ${allowExtra}. Put it in \`extra\` when you use it; otherwise \`extra\` is "".`);
  } else {
    lines.push('- Only if the target cannot be used naturally without one more word that is not in the list (for example 삽 needs 파다), you may use that single word and report it in `extra`. Otherwise `extra` must be "".');
  }
  if (avoid.length) lines.push('', 'Sentences already written (do not repeat or closely imitate them):', ...avoid.map((s) => `- ${s}`));
  if (feedback.length) {
    lines.push('', `Previous attempt failed: the sentences used words that are not in the list: ${feedback.join(', ')}. Do not use these words, or any similar word that is not in the list. Use only listed words.`);
  }
  return lines.join('\n');
}

/** generate(target, gloss, knownSample, n, avoid, allowExtra, feedback, { senses, wants, variant }) -> [{ ko, en, form, extra?, sense? }]
 *  (sense: the reported number, only when `senses` is given)
 *  knownSample: known lemmas to offer (up to 3000). avoid: Korean sentences already made.
 *  allowExtra: a word outside the known list that may be used (or null).
 *  feedback: lemmas the previous round used that were not allowed. */
/** A dropped connection on a long run is retried a few times instead of ending it (an HTTP error from Gemini is not
 *  a dropped connection, so it is thrown at once). */
async function withRetry(call) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= 4 || err?.status) throw err;
      console.error(`  Gemini ${isQuiet() ? errText(err) : err.cause?.code || err.message}, retrying`);
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
}

export async function generate(target, gloss, knownSample, n = 10, avoid = [], allowExtra = null, feedback = [], sensing = {}) {
  const known = knownSample.slice(0, 3000);
  const input = buildPrompt({ target, gloss, known, n, avoid, allowExtra, feedback, ...sensing });
  const res = await withRetry(() => getClient().interactions.create({
    model: MODEL,
    input,
    store: false,
    response_format: { type: 'text', mime_type: 'application/json', schema: schemaFor(!!sensing.senses) },
  }));
  const u = res.usage || {};
  logUsage({
    kind: 'gemini', model: MODEL, target,
    input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0,
    output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0,
  });
  const parsed = JSON.parse(res.output_text);
  return (parsed.sentences || [])
    .filter((s) => s && typeof s.ko === 'string' && typeof s.en === 'string' && s.ko.trim() && s.en.trim())
    .map((s) => ({ ko: s.ko.trim(), en: s.en.trim(), form: typeof s.form === 'string' ? s.form.trim() : '', ...(s.extra && s.extra.trim() ? { extra: s.extra.trim() } : {}), ...(sensing.senses ? { sense: Number.isInteger(s.sense) ? s.sense : null } : {}) }));
}

/** The independent sense check (plan D4): given only the sentences, the base word and its numbered senses, which sense
 *  does the word have in each? One request for all the sentences. -> number[] (0 = none of them / unreadable), one per sentence. */
export async function verifySenses(base, senses, sentences) {
  if (!sentences.length) return [];
  const input = [
    `Korean word: ${base}. Its meanings:`,
    ...senseLines(senses),
    '',
    `For each numbered sentence below, say which meaning (by number) the word ${base} has in that sentence. Judge only from the sentence. Answer 0 if it is none of the listed meanings or the word is not in the sentence.`,
    ...sentences.map((s, i) => `${i + 1}. ${s}`),
  ].join('\n');
  const res = await withRetry(() => getClient().interactions.create({
    model: MODEL, input, store: false,
    response_format: { type: 'text', mime_type: 'application/json', schema: { type: 'object', properties: { answers: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, sense: { type: 'integer' } }, required: ['i', 'sense'] } } }, required: ['answers'] } },
  }));
  const u = res.usage || {};
  logUsage({ kind: 'gemini', model: MODEL, target: base, input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0, output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0 });
  const out = sentences.map(() => 0);
  for (const a of JSON.parse(res.output_text).answers || []) if (Number.isInteger(a?.i) && a.i >= 1 && a.i <= out.length && Number.isInteger(a.sense)) out[a.i - 1] = a.sense;
  return out;
}

/** A short English prompt for a word or phrase the dictionary does not have (자체 휴강 -> "class cancelled by the school
 *  itself"), for the spelling card. One small request. */
export async function englishFor(lemma) {
  const input = `Give a short English meaning (2 to 8 words) for the Korean ${/\s/.test(lemma) ? 'phrase' : 'word'} "${lemma}", ` +
    'as a flashcard prompt for a learner who must type the Korean from it. Be specific enough that it points to this ' +
    'expression and not a common synonym. Answer with the meaning only.';
  const res = await getClient().interactions.create({
    model: MODEL, input, store: false,
    response_format: { type: 'text', mime_type: 'application/json', schema: { type: 'object', properties: { english: { type: 'string' } }, required: ['english'] } },
  });
  const u = res.usage || {};
  logUsage({ kind: 'gemini', model: MODEL, target: lemma, input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0, output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0 });
  return String(JSON.parse(res.output_text).english || '').trim();
}
