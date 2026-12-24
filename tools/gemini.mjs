// Sentence writing with Gemini (structured JSON output through the Interactions API).
// The key comes from GEMINI_API_KEY, else ~/Documents/gemini-api-key.txt, when first needed, and is never logged.
import { GoogleGenAI } from '@google/genai';
import { logUsage } from './usage.mjs';
import { geminiKey } from './env.mjs';
import { isQuiet, errText } from './quiet.mjs';
import { normaliseShares } from './senses.mjs';
import { tagSource } from './failures.mjs';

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
  } else if (senses && senses.length === 1) {
    lines.push(
      `- Use ${target} ONLY in this meaning, and report its number in \`sense\`:`,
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
      if (attempt >= 4 || err?.status) throw tagSource(err, 'gemini'); // (tagged so the Words page can say why: failures.mjs)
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
  }).catch((err) => { throw tagSource(err, 'gemini'); });
  const u = res.usage || {};
  logUsage({ kind: 'gemini', model: MODEL, target: lemma, input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0, output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0 });
  return String(JSON.parse(res.output_text).english || '').trim();
}

/** Words per request when estimating how often each sense is used. */
export const SHARE_BATCH = 25;
/** The share estimate uses a newer model (its own free quota; MODEL gave 요정 "fairy" 20-95% depending on the batch, this one
 *  90-95% every time); MODEL is the fallback when it is missing (404) or out of quota (429). */
export const SHARES_MODEL = 'gemini-3.5-flash-lite';

/** The usage share of each sense (plan: weight senses by real use), ONE request for all `items`:
 *  [{ lemma, senses: [{g, d?}] }] -> Map lemma -> whole-number percentages (sum 100, same order as the senses). A word
 *  Gemini does not answer properly is left out of the map (tried again next run). */
export async function estimateShares(items) {
  const out = new Map();
  for (let i = 0; i < items.length; i += SHARE_BATCH) {
    const part = items.slice(i, i + SHARE_BATCH);
    const input = [
      'For each Korean word below, estimate how often each of its numbered senses comes up in everyday Korean. Picture 100 random occurrences of the word in modern Korean (conversation, drama and video subtitles, news, web text, books) and count how many are each sense. The counts of one word must add up to 100.',
      'Judge real use by native speakers today, not the order of the dictionary and not how long or detailed a definition is. A sense that is rare, dated, literary, technical, historical or obsolete gets a small count (even 1 or 2). The meaning most people think of when they hear the word on its own gets the large share.',
      'For each word write a short `why` first (one sentence: which sense people mean in daily use and which senses are rare), then one entry per sense with its number `sense` and its count `percent`.',
      '',
      ...part.flatMap((w, k) => [`${k + 1}. ${w.lemma}`, ...senseLines(w.senses).map((l) => `   ${l}`)]),
    ].join('\n');
    const ask = (model) => withRetry(() => getClient().interactions.create({
      model,
      input,
      store: false,
      generation_config: { temperature: 0 },
      response_format: { type: 'text', mime_type: 'application/json', schema: {
        type: 'object',
        properties: { words: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, why: { type: 'string' }, senses: { type: 'array', items: { type: 'object', properties: { sense: { type: 'integer' }, percent: { type: 'number' } }, required: ['sense', 'percent'] } } }, required: ['i', 'why', 'senses'] } } },
        required: ['words'],
      } },
    }));
    let model = SHARES_MODEL, res;
    try { res = await ask(model); } catch (err) { if (![404, 429].includes(err?.status)) throw err; model = MODEL; res = await ask(model); }
    const u = res.usage || {};
    logUsage({ kind: 'gemini', model, target: `shares x${part.length}`, input_tokens: u.total_input_tokens ?? u.input_tokens ?? 0, output_tokens: u.total_output_tokens ?? u.output_tokens ?? 0 });
    for (const a of JSON.parse(res.output_text).words || []) {
      const w = Number.isInteger(a?.i) ? part[a.i - 1] : null;
      const raw = w && Array.isArray(a.senses) ? w.senses.map((_, k) => a.senses.find((x) => x?.sense === k + 1)?.percent) : null; // (by sense number, not by position)
      const shares = raw && raw.every((x) => typeof x === 'number') ? normaliseShares(raw, w.senses.length) : null;
      if (shares) out.set(w.lemma, shares);
    }
  }
  return out;
}
