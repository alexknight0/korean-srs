#!/usr/bin/env node
// Fills the sentence pool: for each word with too few unseen valid sentences, Gemini writes candidates,
// Kiwi checks that every other word is known, accepted sentences get Chirp audio and go to the Worker.
//
//   node generate.mjs --words 삽,숯 [--per-word 12] [--dry-run]
//   node generate.mjs --all-learning [--max-words 5] [--skip-failed]
//   node generate.mjs --dry-run --adhoc-variant 사과=apology   (real Gemini trial of a variant, writes nothing)
//
// Reads the vocab API only through the Worker (GET /admin/vocab-snapshot); nothing here writes to the vocab API.
// Idempotent: sentence ids come from lemma+text, and only words below the target are topped up.
import crypto from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { lemmasOfMany, judgeWithForm, cutForm, segmentsOfMany, mergePhrase } from './kiwi-check.mjs';
import { openDict } from './dict.mjs';
import { buildWords } from './segments.mjs';
import { generate, verifySenses, estimateShares } from './gemini.mjs';
import { assignSenses, variantSenseList, variantGate, reportedGloss, renameTarget, needsShares, coveredSenses, joinedEnglish } from './senses.mjs';
import { wordsBody } from './snapshot.mjs';
import { byPriority } from './priority.mjs';
import { synthesize, trimSilence, DEFAULT_VOICE } from './tts.mjs';
import { allTimeTotals, runTotals } from './usage.mjs';
import { workerToken } from './env.mjs';
import { info, say, isQuiet, httpError, errText } from './quiet.mjs';
import { startRun, stage as reportStage, finishRun, setPlanned } from './progress.mjs';
import { classify, tagSource, noteFailure } from './failures.mjs';

const FAILURE_FILE = process.env.MALMUN_FAILURE_FILE || null; // where the reason of a failure is left for the parent process / the workflow

// Anything not caught per word below (the first reads, Kiwi, a report): classify it, leave the reason for the parent, close
// the run when this process made it, and stop. (The text never has the error message: the logs are public.)
process.on('uncaughtException', async (err) => {
  const f = classify(err);
  noteFailure(FAILURE_FILE, f);
  if (isQuiet()) console.error(`failed: ${f.text} (${errText(err)})`); else console.error(err);
  try { await finishRun('failed', { error: f.text }); } catch { /* never throws */ }
  process.exit(1);
});

const RETRY_MS = Number(process.env.MALMUN_RETRY_MS) || 3000; // (wait before trying a dropped connection again; the tests set it to 1)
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
    'adhoc-variant': { type: 'string' }, // base=gloss: a variant that is not in Malmun, dry run only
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
    catch (err) { if (attempt >= 4) throw tagSource(err, 'worker'); console.error(`  ${method} ${route.split('?')[0]}: ${err.cause?.code || (isQuiet() ? err.name : err.message)}, retrying`); await new Promise((r) => setTimeout(r, RETRY_MS * (attempt + 1))); }
  }
  const text = await res.text();
  if (!res.ok) throw tagSource(httpError(`${method} ${route.split('?')[0]}`, res.status, text), 'worker');
  return text ? JSON.parse(text) : null;
}
const getJson = (route) => api('GET', route);
const postJson = (route, obj) => api('POST', route, JSON.stringify(obj), { 'Content-Type': 'application/json' });

const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const normKo = (s) => s.replace(/[\s.,!?'"~…]/g, '');
const sentenceId = (lemma, ko) => 'g' + crypto.createHash('sha1').update(lemma + '\n' + ko).digest('hex').slice(0, 20);

if (opt['adhoc-variant'] && (!opt['dry-run'] || !/^[^=#]+=.+$/.test(opt['adhoc-variant']))) { console.error('--adhoc-variant base=gloss needs --dry-run'); process.exit(2); }
const [snapshot, pool] = await Promise.all([getJson('/admin/vocab-snapshot'), opt['adhoc-variant'] ? { words: [] } : getJson('/admin/pool')]);
const known = new Set(snapshot.known);
const ignored = new Set(snapshot.ignored);
info(`vocab: ${known.size} known (effective), ${snapshot.learning.length} learning, ${ignored.size} ignored; pool has ${pool.words.length} words`);

let dict = null;
let todo;
if (opt['adhoc-variant']) {
  const [b, g] = opt['adhoc-variant'].split('=');
  const d = (await (dict ??= openDict()).meanings(b)).find((m) => m.g === g)?.d?.[0];
  todo = [{ lemma: `${b}#adhoc`, base: b, sense: 'adhoc', sense_gloss: g, sense_detail: d ?? null, english: g, status: 'learning', unseen: 0, valid: 0, sense_counts: {} }];
} else if (opt.words) {
  const want = opt.words.split(',').map((w) => w.trim()).filter(Boolean);
  todo = want.map((l) => pool.words.find((w) => w.lemma === l) || (() => { throw new Error(`${l} is not a word in Malmun (import it first)`); })());
} else if (opt['all-learning']) {
  todo = pool.words.filter((w) => w.status === 'learning' && !(opt['skip-failed'] && w.failed && Math.min(perWord, MAX_POOL) - w.unseen > 0)); // (--skip-failed: words that failed in the previous run sit out this one)
} else {
  console.error('give --words a,b or --all-learning');
  process.exit(2);
}
// Highest priority first (equal priorities keep the pool's order), so the cap below never leaves a priority 8-10 word behind a lower one.
// (--words keeps the order given.)
if (!opt.words) todo = byPriority(todo, (w) => w.learn_priority);
if (opt['max-words']) { // (words that already have enough sentences don't count towards the limit)
  let left = parseInt(opt['max-words'], 10);
  todo = todo.filter((w) => Math.min(perWord, MAX_POOL) - w.unseen <= 0 || left-- > 0);
}

// Usage shares (plan: weight senses by how the word is really used): every spread word without shares gets them from ONE
// batched Gemini request (up to SHARE_BATCH words each) before any sentence is written. The shares are stored with the
// word's senses and its English prompt lists only the senses that are covered, most common first. A word whose
// estimate fails sits out this run (tried again next time) so nothing is written with equal shares by mistake.
let sharesFailure = null;
const sitOut = []; // words left out of this run because their shares could not be estimated (they are reported failed with the reason)
const noShares = todo.filter((w) => w.status === 'learning' && needsShares(w));
if (noShares.length) {
  info(`estimating how often each sense is used for ${noShares.length} word${noShares.length === 1 ? '' : 's'}`);
  let est = new Map();
  try { est = await estimateShares(noShares.map((w) => ({ lemma: w.lemma, senses: w.senses }))); } catch (err) {
    info(`sense shares: Gemini ${isQuiet() ? errText(err) : err.message}`);
    sharesFailure = classify(err); // (these words sit out this run; each one is shown as failed with the reason, below)
  }
  const stored = [];
  for (const w of noShares) {
    const sh = est.get(w.lemma);
    if (!sh) { todo = todo.filter((x) => x !== w); sitOut.push(w); info('  one word has no shares this run, skipped'); continue; }
    w.senses = w.senses.map((x, i) => ({ ...x, share: sh[i] }));
    w.english = joinedEnglish(coveredSenses(w.senses)) || w.english;
    say(`  ${w.lemma}: ${w.senses.map((x) => `${x.g} ${x.share}%`).join(' | ')}`);
    stored.push({ lemma: w.lemma, english: w.english, senses: w.senses });
  }
  if (stored.length && !opt['dry-run']) await postJson('/admin/words', JSON.parse(wordsBody(stored, snapshot)));
}

// Progress for the Words page (stages per word). A dry run reports nothing: it writes nothing anywhere.
const report = !opt['dry-run'];
const stage = (...a) => { if (report) reportStage(...a); };
const needOf = (w) => Math.min(perWord, MAX_POOL) - w.unseen;
const queue = todo.filter((w) => needOf(w) > 0);
if (report && (queue.length || sitOut.length)) {
  // (a no-op when sync-learning already made the run, MALMUN_RUN_ID; then its count is corrected to the words this run
  // really does: sync-learning counted every word that needs sentences, which --max-words may cut, e.g. 67 -> 20)
  if (process.env.MALMUN_RUN_ID) await setPlanned(queue.length); else await startRun({ planned: queue.length });
  for (const w of queue) stage(w.lemma, 'queued');
  for (const w of sitOut) stage(w.lemma, 'failed', null, null, (sharesFailure ?? { text: 'No usage estimate this run, will retry' }).text);
}
// Why a word failed, for the page: a short plain-English reason without vocabulary text (failures.mjs).
const failReason = (err) => classify(err).text;

const summary = [];
let wordNo = 0;
let uploadedTotal = 0;
// A failure that only concerns one word (Kiwi, or something unexpected while making its data) fails that word and the run
// goes on with the others; limits and outages that would fail every word stop the run as before. Gemini's per-minute
// limit is waited out once (the word goes again a minute later). `where` names the step, for the (public) log.
const WORD_ONLY = new Set(['unknown', 'kiwi']);
const retried = new Set();
let wordsFailed = 0;
let where = 'sentences';
for (const w of todo) {
  const need = needOf(w);
  say(`\n=== ${w.lemma} (${w.english}) status=${w.status} unseen=${w.unseen} valid=${w.valid} -> need ${Math.max(need, 0)}`);
  if (need <= 0) { summary.push({ lemma: w.lemma, added: 0, skipped: true }); continue; }
  wordNo++;
  where = 'sentences';
  try {
  stage(w.lemma, 'sentences', 0, need);

  // A variant (사과#kr15830.1) is a separate meaning of a base word: Kiwi, the judge and the popup work on the base word.
  const base = w.base ?? w.lemma;
  const isVariant = Boolean(w.base);
  const spread = !isVariant && Array.isArray(w.senses) && w.senses.length >= 2 ? coveredSenses(w.senses) : null; // a dictionary word with several common senses (plan D3), only those with a real share of its use
  let senseList = null, ownHanja = [];
  if (isVariant) {
    const baseMeanings = await (dict ??= openDict()).meanings(base);
    senseList = variantSenseList({ gloss: w.sense_gloss, detail: w.sense_detail }, baseMeanings);
    const h = baseMeanings.find((m) => m.g === w.sense_gloss)?.h;
    if (h) ownHanja = await dict.hanjaOf([h], base);
    say(`   variant of ${base}: sense 1 = ${w.sense_gloss}; others: ${senseList.slice(1).map((s) => s.g).join(' | ')}`);
  } else if (spread) say(`   spread over: ${spread.map((s) => `${s.g}${s.share != null ? ` ${s.share}%` : ''} (${w.sense_counts?.[s.g] ?? 0} so far)`).join(' | ')}`);
  const quota = spread ? assignSenses(spread, w.sense_counts ?? {}, need) : null;

  // A phrase (자체 휴강): Kiwi's reading of its parts, merged back into the phrase in every sentence below.
  const parts = /\s/.test(base) ? (await lemmasOfMany([base]))[0] : null;
  if (parts) say(`   phrase parts (Kiwi): ${parts.join(' + ')}`);
  const knownSample = shuffle([...known].filter((l) => l !== base && !/\s/.test(l))).slice(0, Math.min(parseInt(opt['known-sample'], 10) || 3000, 3000));
  const accepted = []; // { ko, en, lemmas, extra, verdict }
  const seenKo = new Set();
  let feedback = [];
  let lockedExtra = null;
  let everFoundTarget = false;
  let kiwiGaveUp = false;

  for (let round = 1; round <= MAX_ROUNDS && accepted.length < need; round++) {
    const ask = Math.min(need - accepted.length + 3, MAX_POOL);
    const got = {};
    for (const a of accepted) if (a.sense) got[a.sense] = (got[a.sense] ?? 0) + 1;
    const wants = spread ? assignSenses(spread, Object.fromEntries(spread.map((s) => [s.g, (w.sense_counts?.[s.g] ?? 0) + (got[s.g] ?? 0)])), ask) : null;
    const sensing = isVariant ? { senses: senseList, variant: true } : spread ? { senses: spread, wants } : {};
    const cands = await generate(base, isVariant ? w.sense_gloss : w.english, knownSample, ask, accepted.map((a) => a.ko), lockedExtra, feedback, sensing);
    // Variant: the independent sense check, one request for the round's candidates that report the variant's sense (plan D4).
    const verified = cands.map(() => 0);
    if (isVariant) {
      const idx = cands.map((c, i) => (c.sense === 1 ? i : -1)).filter((i) => i >= 0);
      (await verifySenses(base, senseList, idx.map((i) => cands[i].ko))).forEach((v, k) => { verified[idx[k]] = v; });
    }
    const lemmaLists = (await lemmasOfMany(cands.map((c) => c.ko))).map((l) => mergePhrase(l, base, parts));
    // Second reading with the reported form of the target cut out, for words Kiwi does not know (see kiwi-check.mjs).
    const cuts = cands.map((c) => cutForm(c.ko, c.form, base));
    const cutLists = await lemmasOfMany(cuts.map((t) => t ?? ''));
    const disallowedNow = new Set();
    info(`-- round ${round}: asked ${ask}, got ${cands.length}`);
    cands.forEach((c, i) => {
      const key = normKo(c.ko);
      let verdict;
      if (seenKo.has(key)) verdict = { ok: false, lemmas: lemmaLists[i], disallowed: [], reason: 'duplicate' };
      else {
        const extras = c.extra && (!lockedExtra || lockedExtra === c.extra) ? [c.extra] : [];
        verdict = judgeWithForm(lemmaLists[i], cuts[i] ? cutLists[i] : null, { target: base, known, ignored, extras });
        if (verdict.ok && c.extra && !verdict.extra && !extras.length) verdict = { ...verdict, ok: false, reason: `second extra word ${c.extra}` };
        if (verdict.ok && c.ko.length > 120) verdict = { ...verdict, ok: false, reason: 'too long' };
        const gate = verdict.ok && isVariant ? variantGate(c.sense, verified[i]) : null;
        if (gate) verdict = { ...verdict, ok: false, reason: `wrong sense: ${gate}` };
        if (verdict.ok && spread && round < MAX_ROUNDS) { // (the last round takes any sense, to fill the batch)
          const k = spread.findIndex((s) => s.g === reportedGloss(spread, c.sense));
          if (k >= 0 && (got[spread[k].g] ?? 0) >= quota[k]) verdict = { ...verdict, ok: false, reason: 'sense already has its share' };
        }
      }
      seenKo.add(key);
      if (verdict.ok && accepted.length < need) {
        const sense = isVariant ? w.sense_gloss : spread ? reportedGloss(spread, c.sense) : null;
        if (sense && !isVariant) got[sense] = (got[sense] ?? 0) + 1;
        accepted.push({ ko: c.ko, en: c.en, form: c.form, lemmas: verdict.lemmas, extra: verdict.extra, ...(sense ? { sense } : {}) });
        if (verdict.extra) lockedExtra = verdict.extra;
      } else if (verdict.ok) verdict = { ...verdict, ok: false, reason: 'valid but surplus (pool is full)' };
      if (verdict.lemmas.includes(base) || verdict.viaForm) everFoundTarget = true;
      verdict.disallowed.forEach((d) => disallowedNow.add(d));
      say(`${verdict.ok ? '  OK  ' : ' REJECT'} ${c.ko} | ${c.en}${senseList || spread ? ` [sense ${c.sense ?? '?'}${isVariant ? `, check ${verified[i]}` : ''}]` : ''}${c.extra ? ` [extra ${c.extra}]` : ''}${verdict.viaForm ? ` [target form ${c.form}]` : ''}`);
      say(`         lemmas: ${verdict.lemmas.join(' ')}${verdict.ok ? '' : `  <- ${verdict.reason}`}`);
    });
    feedback = [...disallowedNow];
    stage(w.lemma, 'sentences', accepted.length, need);
    if (isQuiet()) info(`word ${wordNo}/${queue.length}: sentences ${accepted.length}/${need}`);
    if (round === 1 && !everFoundTarget && cands.length >= 3) {
      say(`!! Kiwi never reads ${base} as a lemma of these sentences; giving up on this word`);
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
    where = 'word data';
    dict ??= openDict();
    const segLists = await segmentsOfMany(accepted.map((a) => a.ko));
    for (const [i, a] of accepted.entries()) {
      a.words = (await buildWords({ text: a.ko, segments: segLists[i], target: base, form: a.form, targetEnglish: isVariant ? w.sense_gloss : w.english, dict, parts })).words;
      if (isVariant) renameTarget(a.words, base, w.lemma, w.sense_gloss, w.sense_detail, ownHanja);
      say(`   words: ${a.ko}`);
      say(`     segs  ${a.words.segs.map(([x, y, l]) => `${a.ko.slice(x, y)}→${l}`).join('  ')}`);
      for (const [l, g] of Object.entries(a.words.glosses)) say(`     ${l}: ${g.en || '(no gloss)'}${g.hanja ? `  [${g.hanja.map((h) => h.sp).join(' / ')}]` : ''}`);
    }
  }

  if (!opt['dry-run'] && accepted.length) {
    const rows = [];
    where = 'audio';
    for (const [i, a] of accepted.entries()) {
      const voice = voices[i % voices.length];
      stage(w.lemma, 'audio', i, accepted.length);
      rows.push({ id: sentenceId(w.lemma, a.ko), lemma: w.lemma, ko: a.ko, en: a.en, lemmas: a.lemmas, ...(a.sense ? { sense: a.sense } : {}), ...(a.extra ? { extras: [a.extra] } : {}), voice, words: a.words, audio: trimSilence(await synthesize(a.ko, voice)) });
    }
    stage(w.lemma, 'uploading');
    where = 'upload';
    const posted = await postJson('/admin/sentences', { sentences: rows.map(({ audio, ...s }) => s) });
    // A word deleted since the run began has its sentences skipped (posted.ids lists the stored ones); one deleted
    // between the two calls answers 404 to its audio. Neither is a failure of the run.
    const stored = Array.isArray(posted?.ids) ? new Set(posted.ids) : null;
    let uploaded = 0;
    for (const r of rows) {
      if (stored && !stored.has(r.id)) continue;
      try { await api('PUT', `/admin/audio/${encodeURIComponent(r.id)}`, r.audio, { 'Content-Type': 'audio/mpeg' }); uploaded++; }
      catch (err) { if (!/-> 404/.test(err.message)) throw err; }
    }
    info(`   uploaded ${uploaded} sentences with audio${uploaded < rows.length ? ` (${rows.length - uploaded} skipped: word deleted meanwhile)` : ''}`);
    uploadedTotal += uploaded;
    stage(w.lemma, 'done', uploaded, rows.length);
  }
  summary.push({ lemma: w.lemma, added: accepted.length, wanted: need });
  } catch (err) {
    const c = classify(err);
    if (c.code === 'gemini_busy' && !retried.has(w.lemma)) {
      retried.add(w.lemma);
      info(`word ${wordNo}: Gemini's per-minute limit, trying it again in a minute`);
      stage(w.lemma, 'queued');
      await new Promise((r) => setTimeout(r, Number(process.env.MALMUN_BUSY_WAIT_MS ?? 60_000)));
      todo.push(w); // (for...of over an array also visits what is pushed during the loop)
      wordNo--;
      continue;
    }
    if (WORD_ONLY.has(c.code)) {
      wordsFailed++;
      info(`word ${wordNo}: failed at ${where} (${errText(err)}), going on with the next word`);
      if (!isQuiet()) console.error(err);
      stage(w.lemma, 'failed', null, null, `${c.text} (${where})`);
      summary.push({ lemma: w.lemma, added: 0, wanted: need, failed: true });
      continue;
    }
    stage(w.lemma, 'failed', null, null, failReason(err));
    noteFailure(FAILURE_FILE, c);
    await finishRun('failed', { error: failReason(err) });
    const out = isQuiet() ? new Error(errText(err)) : err; // (an SDK error message may quote the prompt: public log)
    out.classified = classify(err);
    throw out;
  }
}

if (sharesFailure) { // some words could not get usage shares: the run did not do everything it should have, so it is a failure with the reason
  noteFailure(FAILURE_FILE, sharesFailure);
  info(`failed: ${sharesFailure.text}`);
  await finishRun('failed', { error: sharesFailure.text });
  process.exit(1);
}
info('\n=== summary');
if (isQuiet()) info(`${summary.filter((s) => !s.skipped).length} words worked on, ${summary.filter((s) => s.skipped).length} already full, ${uploadedTotal} sentences uploaded${wordsFailed ? `, ${wordsFailed} failed (shown on the Words page)` : ''}`);
else for (const s of summary) console.log(`${s.lemma}\t${s.skipped ? 'already full' : s.failed ? 'failed' : `${s.added}/${s.wanted}${opt['dry-run'] ? ' (dry run, nothing uploaded)' : ' uploaded'}`}`);
info('this run :', JSON.stringify(runTotals()));
info('all runs :', JSON.stringify(allTimeTotals()));
await finishRun('done');
