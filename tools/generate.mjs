#!/usr/bin/env node
// Fills the sentence pool: for each word with too few unseen valid sentences, Gemini writes candidates,
// Kiwi checks that every other word is known, accepted sentences get Chirp audio and go to the Worker.
//
//   node generate.mjs --words 삽,숯 [--per-word 12] [--dry-run]
//   node generate.mjs --all-learning [--max-words 5] [--skip-failed]
//
// Reads the vocab API only through the Worker (GET /admin/vocab-snapshot); nothing here writes to the vocab API.
// Idempotent: sentence ids come from lemma+text, and only words below the target are topped up.
import crypto from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { lemmasOfMany, judgeWithForm, cutForm, segmentsOfMany, mergePhrase } from './kiwi-check.mjs';
import { openDict } from './dict.mjs';
import { buildWords } from './segments.mjs';
import { generate } from './gemini.mjs';
import { synthesize, trimSilence, DEFAULT_VOICE } from './tts.mjs';
import { allTimeTotals, runTotals } from './usage.mjs';
import { workerToken } from './env.mjs';
import { info, say, isQuiet, httpError, statusOf, errText } from './quiet.mjs';
import { startRun, stage as reportStage, finishRun } from './progress.mjs';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const MAX_POOL = 20; // never keep more than this many unseen sentences for a word
const MAX_ROUNDS = 4;

const { values: opt } = parseArgs({
  options: {
    words: { type: 'string' },
    'all-learning': { type: 'boolean', default: false },
    'per-word': { type: 'string', default: '12' },
    'max-words': { type: 'string' },
    'skip-failed': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    voices: { type: 'string', default: DEFAULT_VOICE },
    'known-sample': { type: 'string', default: '3000' }, // how many known words the prompt offers (a small number forces rejects, to see the retry rounds)
  },
});
const perWord = Math.min(Math.max(parseInt(opt['per-word'], 10) || 12, 1), MAX_POOL);
const voices = opt.voices.split(',').map((v) => v.trim()).filter(Boolean);

const token = workerToken();
async function api(method, route, body, headers = {}) {
  // A dropped connection (ECONNRESET) on a long run is retried a few times instead of ending the run.
  let res;
  for (let attempt = 0; ; attempt++) {
    try { res = await fetch(BASE + route, { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body }); break; }
    catch (err) { if (attempt >= 4) throw err; console.error(`  ${method} ${route.split('?')[0]}: ${err.cause?.code || (isQuiet() ? err.name : err.message)}, retrying`); await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); }
  }
  const text = await res.text();
  if (!res.ok) throw httpError(`${method} ${route.split('?')[0]}`, res.status, text);
  return text ? JSON.parse(text) : null;
}
const getJson = (route) => api('GET', route);
const postJson = (route, obj) => api('POST', route, JSON.stringify(obj), { 'Content-Type': 'application/json' });

const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const normKo = (s) => s.replace(/[\s.,!?'"~…]/g, '');
const sentenceId = (lemma, ko) => 'g' + crypto.createHash('sha1').update(lemma + '\n' + ko).digest('hex').slice(0, 20);

const [snapshot, pool] = await Promise.all([getJson('/admin/vocab-snapshot'), getJson('/admin/pool')]);
const known = new Set(snapshot.known);
const ignored = new Set(snapshot.ignored);
info(`vocab: ${known.size} known (effective), ${snapshot.learning.length} learning, ${ignored.size} ignored; pool has ${pool.words.length} words`);

let todo;
if (opt.words) {
  const want = opt.words.split(',').map((w) => w.trim()).filter(Boolean);
  todo = want.map((l) => pool.words.find((w) => w.lemma === l) || (() => { throw new Error(`${l} is not a word in Malmun (import it first)`); })());
} else if (opt['all-learning']) {
  todo = pool.words.filter((w) => w.status === 'learning' && !(opt['skip-failed'] && w.failed && Math.min(perWord, MAX_POOL) - w.unseen > 0)); // (--skip-failed: words that failed in the previous run sit out this one)
} else {
  console.error('give --words a,b or --all-learning');
  process.exit(2);
}
if (opt['max-words']) { // (words that already have enough sentences don't count towards the limit)
  let left = parseInt(opt['max-words'], 10);
  todo = todo.filter((w) => Math.min(perWord, MAX_POOL) - w.unseen <= 0 || left-- > 0);
}

// Progress for the Words page (stages per word). A dry run reports nothing: it writes nothing anywhere.
const report = !opt['dry-run'];
const stage = (...a) => { if (report) reportStage(...a); };
const needOf = (w) => Math.min(perWord, MAX_POOL) - w.unseen;
const queue = todo.filter((w) => needOf(w) > 0);
if (report && queue.length) {
  await startRun({ planned: queue.length }); // (a no-op when sync-learning already made the run: MALMUN_RUN_ID)
  for (const w of queue) stage(w.lemma, 'queued');
}
// Why a word failed, for the page: a short reason without vocabulary text.
const failReason = (err) => `${/^TTS/.test(String(err?.message)) ? 'TTS' : 'Gemini'} error ${statusOf(err) ?? 'unknown'}`;

let dict = null;
const summary = [];
let wordNo = 0;
let uploadedTotal = 0;
for (const w of todo) {
  const need = needOf(w);
  say(`\n=== ${w.lemma} (${w.english}) status=${w.status} unseen=${w.unseen} valid=${w.valid} -> need ${Math.max(need, 0)}`);
  if (need <= 0) { summary.push({ lemma: w.lemma, added: 0, skipped: true }); continue; }
  wordNo++;
  try {
  stage(w.lemma, 'sentences', 0, need);

  // A phrase (자체 휴강): Kiwi's reading of its parts, merged back into the phrase in every sentence below.
  const parts = /\s/.test(w.lemma) ? (await lemmasOfMany([w.lemma]))[0] : null;
  if (parts) say(`   phrase parts (Kiwi): ${parts.join(' + ')}`);
  const knownSample = shuffle([...known].filter((l) => l !== w.lemma && !/\s/.test(l))).slice(0, Math.min(parseInt(opt['known-sample'], 10) || 3000, 3000));
  const accepted = []; // { ko, en, lemmas, extra, verdict }
  const seenKo = new Set();
  let feedback = [];
  let lockedExtra = null;
  let everFoundTarget = false;
  let kiwiGaveUp = false;

  for (let round = 1; round <= MAX_ROUNDS && accepted.length < need; round++) {
    const ask = Math.min(need - accepted.length + 3, MAX_POOL);
    const cands = await generate(w.lemma, w.english, knownSample, ask, accepted.map((a) => a.ko), lockedExtra, feedback);
    const lemmaLists = (await lemmasOfMany(cands.map((c) => c.ko))).map((l) => mergePhrase(l, w.lemma, parts));
    // Second reading with the reported form of the target cut out, for words Kiwi does not know (see kiwi-check.mjs).
    const cuts = cands.map((c) => cutForm(c.ko, c.form, w.lemma));
    const cutLists = await lemmasOfMany(cuts.map((t) => t ?? ''));
    const disallowedNow = new Set();
    info(`-- round ${round}: asked ${ask}, got ${cands.length}`);
    cands.forEach((c, i) => {
      const key = normKo(c.ko);
      let verdict;
      if (seenKo.has(key)) verdict = { ok: false, lemmas: lemmaLists[i], disallowed: [], reason: 'duplicate' };
      else {
        const extras = c.extra && (!lockedExtra || lockedExtra === c.extra) ? [c.extra] : [];
        verdict = judgeWithForm(lemmaLists[i], cuts[i] ? cutLists[i] : null, { target: w.lemma, known, ignored, extras });
        if (verdict.ok && c.extra && !verdict.extra && !extras.length) verdict = { ...verdict, ok: false, reason: `second extra word ${c.extra}` };
        if (verdict.ok && c.ko.length > 120) verdict = { ...verdict, ok: false, reason: 'too long' };
      }
      seenKo.add(key);
      if (verdict.ok && accepted.length < need) {
        accepted.push({ ko: c.ko, en: c.en, form: c.form, lemmas: verdict.lemmas, extra: verdict.extra });
        if (verdict.extra) lockedExtra = verdict.extra;
      } else if (verdict.ok) verdict = { ...verdict, ok: false, reason: 'valid but surplus (pool is full)' };
      if (verdict.lemmas.includes(w.lemma) || verdict.viaForm) everFoundTarget = true;
      verdict.disallowed.forEach((d) => disallowedNow.add(d));
      say(`${verdict.ok ? '  OK  ' : ' REJECT'} ${c.ko} | ${c.en}${c.extra ? ` [extra ${c.extra}]` : ''}${verdict.viaForm ? ` [target form ${c.form}]` : ''}`);
      say(`         lemmas: ${verdict.lemmas.join(' ')}${verdict.ok ? '' : `  <- ${verdict.reason}`}`);
    });
    feedback = [...disallowedNow];
    stage(w.lemma, 'sentences', accepted.length, need);
    if (isQuiet()) info(`word ${wordNo}/${queue.length}: sentences ${accepted.length}/${need}`);
    if (round === 1 && !everFoundTarget && cands.length >= 3) {
      say(`!! Kiwi never reads ${w.lemma} as a lemma of these sentences; giving up on this word`);
      if (isQuiet()) info('!! Kiwi never reads the target word; giving up on this word');
      stage(w.lemma, 'failed', null, null, 'Kiwi never reads the word');
      kiwiGaveUp = true;
      break;
    }
  }
  say(`=> ${w.lemma}: ${accepted.length}/${need} accepted`);
  if (!accepted.length && !kiwiGaveUp) stage(w.lemma, 'failed', null, null, 'no accepted sentences');

  // Word spans, glosses and hanja for the popup on the listening card.
  if (accepted.length) {
    dict ??= openDict();
    const segLists = await segmentsOfMany(accepted.map((a) => a.ko));
    for (const [i, a] of accepted.entries()) {
      a.words = (await buildWords({ text: a.ko, segments: segLists[i], target: w.lemma, form: a.form, targetEnglish: w.english, dict, parts })).words;
      say(`   words: ${a.ko}`);
      say(`     segs  ${a.words.segs.map(([x, y, l]) => `${a.ko.slice(x, y)}→${l}`).join('  ')}`);
      for (const [l, g] of Object.entries(a.words.glosses)) say(`     ${l}: ${g.en || '(no gloss)'}${g.hanja ? `  [${g.hanja.map((h) => h.sp).join(' / ')}]` : ''}`);
    }
  }

  if (!opt['dry-run'] && accepted.length) {
    const rows = [];
    for (const [i, a] of accepted.entries()) {
      const voice = voices[i % voices.length];
      stage(w.lemma, 'audio', i, accepted.length);
      rows.push({ id: sentenceId(w.lemma, a.ko), lemma: w.lemma, ko: a.ko, en: a.en, lemmas: a.lemmas, ...(a.extra ? { extras: [a.extra] } : {}), voice, words: a.words, audio: trimSilence(await synthesize(a.ko, voice)) });
    }
    stage(w.lemma, 'uploading');
    await postJson('/admin/sentences', { sentences: rows.map(({ audio, ...s }) => s) });
    for (const r of rows) await api('PUT', `/admin/audio/${encodeURIComponent(r.id)}`, r.audio, { 'Content-Type': 'audio/mpeg' });
    info(`   uploaded ${rows.length} sentences with audio`);
    uploadedTotal += rows.length;
    stage(w.lemma, 'done', rows.length, rows.length);
  }
  summary.push({ lemma: w.lemma, added: accepted.length, wanted: need });
  } catch (err) {
    stage(w.lemma, 'failed', null, null, failReason(err));
    await finishRun('failed', { error: failReason(err) });
    throw isQuiet() ? new Error(errText(err)) : err; // (an SDK error message may quote the prompt: public log)
  }
}

info('\n=== summary');
if (isQuiet()) info(`${summary.filter((s) => !s.skipped).length} words worked on, ${summary.filter((s) => s.skipped).length} already full, ${uploadedTotal} sentences uploaded`);
else for (const s of summary) console.log(`${s.lemma}\t${s.skipped ? 'already full' : `${s.added}/${s.wanted}${opt['dry-run'] ? ' (dry run, nothing uploaded)' : ' uploaded'}`}`);
info('this run :', JSON.stringify(runTotals()));
info('all runs :', JSON.stringify(allTimeTotals()));
await finishRun('done');
