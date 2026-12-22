// Sentence writing with Gemini (structured JSON output through the Interactions API).
// The key is read from ~/Documents/gemini-api-key.txt when first needed and never logged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { logUsage } from './usage.mjs';

export const MODEL = 'gemini-3.1-flash-lite';
const KEY_FILE = path.join(os.homedir(), 'Documents/gemini-api-key.txt');

let client = null;
function getClient() {
  if (!client) client = new GoogleGenAI({ apiKey: fs.readFileSync(KEY_FILE, 'utf8').trim() });
  return client;
}

// `extra` is "" when the sentence uses no word outside the known list besides the target.
const SCHEMA = {
  type: 'object',
  properties: {
    sentences: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ko: { type: 'string' }, en: { type: 'string' }, form: { type: 'string' }, extra: { type: 'string' } },
        required: ['ko', 'en', 'form', 'extra'],
      },
    },
  },
  required: ['sentences'],
};

export function buildPrompt({ target, gloss, known, n, avoid, allowExtra, feedback }) {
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

/** generate(target, gloss, knownSample, n, avoid, allowExtra, feedback) -> [{ ko, en, extra? }]
 *  knownSample: known lemmas to offer (up to 3000). avoid: Korean sentences already made.
 *  allowExtra: a word outside the known list that may be used (or null).
 *  feedback: lemmas the previous round used that were not allowed. */
export async function generate(target, gloss, knownSample, n = 10, avoid = [], allowExtra = null, feedback = []) {
  const known = knownSample.slice(0, 3000);
  const input = buildPrompt({ target, gloss, known, n, avoid, allowExtra, feedback });
  // A dropped connection on a long run is retried a few times instead of ending it.
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await getClient().interactions.create({
    model: MODEL,
    input,
    store: false,
    response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
  });
      break;
    } catch (err) {
      if (attempt >= 4 || err?.status) throw err; // (an HTTP error from Gemini is not a dropped connection)
      console.error(`  Gemini ${err.cause?.code || err.message}, retrying`);
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  const u = res.usage || {};
  logUsage({
    kind: 'gemini', model: MODEL, target,
    input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0,
    output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0,
  });
  const parsed = JSON.parse(res.output_text);
  return (parsed.sentences || [])
    .filter((s) => s && typeof s.ko === 'string' && typeof s.en === 'string' && s.ko.trim() && s.en.trim())
    .map((s) => ({ ko: s.ko.trim(), en: s.en.trim(), form: typeof s.form === 'string' ? s.form.trim() : '', ...(s.extra && s.extra.trim() ? { extra: s.extra.trim() } : {}) }));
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
