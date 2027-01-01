#!/usr/bin/env node
// Brings words and phrases Alex marked "learning" in his vocab API (Smarter Subtitles, korean-dict, vocab-site...)
// into Malmun, then makes their sentences and audio. Alex runs it by hand with `malmun-sync` (tools/malmun-sync,
// linked into ~/.local/bin; logs in ~/Library/Logs/malmun-sync/); safe to run any time.
//
//   node sync-learning.mjs [--max 20] [--dry-run] [--check]
// --check only says whether there is work (a new learning word, or a learning word below 15 sentences): it prints
// work=yes|no and appends it to $GITHUB_OUTPUT; the cloud workflow uses it to stop early and cheaply.
//
// Newest marks first, at most --max new words a run (sentence generation costs a little). English prompt: the
// note you gave the word in the vocab API (korean-dict asks for one when you add a word it doesn't have), else the
// dictionary's meaning (tools/dict.mjs), else a short one from Gemini (phrases such as 자체 휴강). Hanja origin lines
// as on the Anki cards when the word has one clear hanja spelling. Learning variants (one meaning of a word that
// is studied as a word of its own, vocab API /variants, key 사과#kr15830.1) become Malmun words with the meaning as
// the English prompt; a dictionary word with several common senses is "spread" over them (words.senses, plan D3). Reads the vocab API through Malmun's Worker
// (/admin/vocab-snapshot) and directly (GET /words, for when each word was marked); never writes to it. A word Alex deleted
// in Malmun is not added back by a run whose snapshot is older than the delete (POST /admin/words takes snapshot_at).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { openDict } from './dict.mjs';
import { variantWords, joinedEnglish, sensesFor, needsShares } from './senses.mjs';
import { englishFor } from './gemini.mjs';
import { workerToken, vocabToken } from './env.mjs';
import { info, infoErr, say, errText, httpError, isQuiet, sayErr } from './quiet.mjs';
import { startRun, finishRun, currentRunId, stage as reportStage } from './progress.mjs';
import { classify, classifiedError, tagSource, noteFailure, readFailure } from './failures.mjs';
import { wordsBody, skippedNote } from './snapshot.mjs';
import { byPriority } from './priority.mjs';
import { meaningTerms } from '../server/src/meanings.js';
import { findRivals } from './rivals.mjs';

const RETRY_MS = Number(process.env.MALMUN_RETRY_MS) || 3000; // (wait before trying a dropped connection again; the tests set it to 1)
const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const VOCAB = process.env.VOCAB_API_URL || 'https://vocab-api.alexknight0.workers.dev';
const { values: opt } = parseArgs({ options: { max: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, check: { type: 'boolean', default: false } } });
const explicitMax = opt.max !== undefined; // (the Mac default of 20 limits new words only; --max-words is for the cloud or an explicit --max)
const max = Math.max(0, parseInt(opt.max ?? '20', 10) || 0);
// In the cloud, a word that failed in the previous run (Kiwi never reads it, no sentence accepted...) sits out one run
// so it cannot use a slot and a Gemini call every 2 hours. By hand (the Mac) every word is tried as before.
const backOff = !!process.env.GITHUB_ACTIONS;
const needsSentences = (w) => w.status === 'learning' && w.unseen < PER_WORD && !(backOff && w.failed);
const wants = (w) => needsSentences(w) || (w.status === 'learning' && needsShares(w) && !(backOff && w.failed)); // (a spread word without usage shares also needs a run: generate.mjs estimates them)
const PER_WORD = 15;
// The reason of a failure, for the Words page and the workflow's failure step. The workflow names the file (MALMUN_FAILURE_FILE);
// otherwise it is a temp file that only this run and its child (generate.mjs) share.
const FAILURE_FILE = process.env.MALMUN_FAILURE_FILE || path.join(os.tmpdir(), `malmun-failure-${process.pid}.json`);
// A word in Malmun that was never checked for senses (the pool says senses null); variants and '#' keys have none.
const needsUpgrade = (w) => w.senses === null && !w.base && !w.lemma.includes('#') && !w.lemma.includes(':');
// Stored dictionary rivals of a word (words.rivals) that are missing or were made for other terms than the word's current ones
// (its English or senses changed); variants and '#'/':' keys have none.
const termsOf = (w) => meaningTerms(w.english, w.senses, { variant: !!w.base });
const needsRivals = (w) => !w.base && !w.lemma.includes('#') && !w.lemma.includes(':') && (!w.rivals || w.rivals.for !== termsOf(w).join('|'));
const MAX_RIVALS_PER_RUN = 150;

async function call(url, tok, init = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tok}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      if (!res.ok) throw tagSource(httpError(`${init.method || 'GET'} ${new URL(url).pathname}`, res.status, await res.text()), url.startsWith(VOCAB) ? 'vocab' : 'worker');
      return res.json();
    } catch (err) {
      if (!err.cause || attempt >= 4) throw tagSource(err, url.startsWith(VOCAB) ? 'vocab' : 'worker'); // (only dropped connections are retried)
      await new Promise((r) => setTimeout(r, RETRY_MS * (attempt + 1)));
    }
  }
}

async function main() {
const token = workerToken();
const vtoken = vocabToken();
info(new Date().toISOString(), 'sync-learning');
const [snap, pool] = await Promise.all([call(`${BASE}/admin/vocab-snapshot`, token), call(`${BASE}/admin/pool`, token)]);
if (opt.check) {
  const inM = new Set(pool.words.map((w) => w.lemma));
  const newWords = snap.learning.some((l) => !inM.has(l) && !l.includes(':') && !l.includes('#') && l.length <= 100)
    || variantWords(snap.variants, inM).length > 0;
  const work = max > 0 && (newWords || pool.words.some(wants)) ? 'yes' : 'no';
  info(`work=${work}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `work=${work}\n`);
  return;
}
const inMalmun = new Set(pool.words.map((w) => w.lemma));
// Words a dictionary rival is plausible for without being looked up in the level list: what Alex learns or knows, and Malmun's words.
let liked = null;
const likedWords = () => (liked ??= new Set([...snap.learning, ...(snap.known ?? []), ...inMalmun]));
// When each word was marked (newest first); the snapshot alone has no times. Also the user's own note on a word
// (vocab API `note`, written by korean-dict's "Add word / phrase"): what it means, e.g. 텅장 "empty bank account, slang".
const markedAt = new Map();
const noteOf = new Map();
for (let since = '', page = 0; page < 50; page++) {
  const d = await call(`${VOCAB}/words?lang=ko&since=${encodeURIComponent(since)}`, vtoken);
  for (const w of d.words || []) {
    markedAt.set(w.lemma, w.updated_at ?? 0);
    if (w.note) noteOf.set(w.lemma, w.note); else noteOf.delete(w.lemma);
  }
  if (!d.more || !(d.words || []).length) break;
  since = d.cursor;
}
// Newest marked first, then (stable) highest priority first: a priority 8-10 word is never left behind by a lower one when max cuts the list.
const todo = byPriority(snap.learning.filter((l) => !inMalmun.has(l) && !l.includes(':') && !l.includes('#') && l.length <= 100)
  .sort((a, b) => (markedAt.get(b) ?? 0) - (markedAt.get(a) ?? 0)), (l) => snap.priorities?.[l]);
// Learning words already in Malmun with fewer than PER_WORD unseen sentences (generate.mjs tops them up).
const needSentences = pool.words.filter(needsSentences).length;
const needShares = pool.words.some((w) => w.status === 'learning' && needsShares(w));
const newVariants = variantWords(snap.variants, inMalmun);
info(`learning ${snap.learning.length}, not in Malmun ${todo.length}, learning variants not in Malmun ${newVariants.length}, taking up to ${max}`);
// Cheap exit: nothing to add and no learning word below PER_WORD sentences needs neither the dictionary nor Kiwi.
if (!opt['dry-run'] && (max === 0 || (!todo.length && !newVariants.length)) && !needSentences && !needShares && !pool.words.some(needsUpgrade) && !pool.words.some((w) => needsRivals(w) && !needsUpgrade(w))) { info('no new words'); return; }

if (!opt['dry-run']) { await startRun({ planned: Math.min(todo.length + newVariants.length, max) + needSentences }); noteFailure(FAILURE_FILE, { runId: currentRunId() }); }
let softFailure = null; // a failure that did not stop the run (Gemini could not give a word its English): the run still ends as failed, with this reason
let dict = null;
const words = [];
// Variants first: choosing a meaning to learn separately is an explicit act.
for (const v of newVariants) {
  if (words.length >= max) break;
  words.push(v);
  say(`  ${v.lemma} | ${v.english} [variant]`);
}
for (const lemma of todo) {
  if (words.length >= max) break;
  dict ??= openDict();
  // Your own note first (you wrote it knowing what you meant: slang the dictionary lacks isn't a typo for a word it has),
  // then the dictionary, then Gemini.
  let english = noteOf.get(lemma) || await dict.gloss(lemma);
  let via = noteOf.has(lemma) ? 'your note' : 'dictionary';
  if (!english) {
    english = opt['dry-run'] ? '' : await englishFor(lemma).catch((e) => {
      sayErr(`  ${lemma}: Gemini ${e.message}`); if (isQuiet()) infoErr(`  Gemini ${errText(e)}`);
      softFailure = classify(e);
      reportStage(lemma, 'failed', null, null, softFailure.text);
      return '';
    });
    via = 'Gemini';
  }
  if (!english && !opt['dry-run']) { say(`  skip ${lemma}: no English`); continue; }
  // (Only with a dictionary meaning: when it had none, its hanja would be another word's, e.g. 구라 "lie" is not 九羅.)
  const hs = via === 'dictionary' ? await dict.hanja(lemma) : [];
  const h = hs.length === 1 ? hs[0] : null; // several homonyms: the hanja may not be the meaning meant
  const origin = h ? h.ch.map(([c, r, m]) => `${r} (${c}): ${m.split(/[;,]/)[0].trim().replace(/^./, (x) => x.toUpperCase())}`).join('\n') : null;
  // A dictionary word with several common senses is spread over them: its English prompt lists them (plan D3).
  const senses = await sensesFor(via, lemma, dict);
  if (senses.length) english = joinedEnglish(senses);
  // `english` stays the FULL list (answer page, popup, Words page); the prompt's shortlist of meanings is chosen at serve time (server/src/meanings.js).
  const w = { lemma, english: english || '(dry run)', origin, deck: 'vocab-api learning', senses };
  if (!opt['dry-run']) w.rivals = await findRivals({ lemma, terms: termsOf(w), dict, liked: likedWords() });
  words.push(w);
  say(`  ${lemma} | ${english || '(Gemini, not asked in a dry run)'} [${via}${senses.length ? `, ${senses.length} senses` : ''}]${origin ? ` | ${origin.replace(/\n/g, ' / ')}` : ''}`);
}
// One-off: words already in Malmun that were never checked for senses (senses null). A word this tool added from the
// vocab API (deck 'vocab-api learning') whose English is exactly the dictionary's (no note) and that has several common
// senses gets them and the joined English; every other word (note, phrase, Gemini English, and every Anki-imported
// word even when its English matches the dictionary's) is marked "no senses" ([]) and keeps its English.
const upgrades = [];
for (const w of pool.words.filter(needsUpgrade)) {
  if (opt['dry-run'] || upgrades.length >= 200) break;
  dict ??= openDict();
  const own = w.deck === 'vocab-api learning' && !noteOf.has(w.lemma) && !/\s/.test(w.lemma) && w.english === await dict.gloss(w.lemma);
  const senses = own ? await dict.spreadSenses(w.lemma) : [];
  upgrades.push({ lemma: w.lemma, english: senses.length ? joinedEnglish(senses) : w.english, senses });
  if (senses.length) say(`  ${w.lemma}: now spread over ${senses.map((s) => s.g).join(' | ')}`);
}
if (upgrades.length) {
  const res = await call(`${BASE}/admin/words`, token, { method: 'POST', body: wordsBody(upgrades, snap) });
  info(`checked ${upgrades.length} existing words for senses, ${upgrades.filter((u) => u.senses.length).length} spread${skippedNote(res)}`);
}
// One-off: words already in Malmun whose dictionary rivals are missing or stale (at most MAX_RIVALS_PER_RUN a run). Only `rivals`
// is sent with the word's current english and senses, so nothing else about the word changes.
const rivalWords = [];
for (const w of pool.words.filter((x) => needsRivals(x) && !needsUpgrade(x))) { // (a word still to be checked for senses waits: the upgrade above changes its english)
  if (opt['dry-run'] || rivalWords.length >= MAX_RIVALS_PER_RUN) break;
  dict ??= openDict();
  rivalWords.push({ lemma: w.lemma, english: w.english, ...(w.senses ? { senses: w.senses } : {}), rivals: await findRivals({ lemma: w.lemma, terms: termsOf(w), dict, liked: likedWords() }) });
}
if (rivalWords.length) {
  const res = await call(`${BASE}/admin/words`, token, { method: 'POST', body: wordsBody(rivalWords, snap) });
  info(`stored dictionary rivals for ${rivalWords.length} existing words${skippedNote(res)}`);
}
if (opt['dry-run']) { info(`dry run: ${words.length} would be added`); return; }
if (words.length) {
  // snapshot_at: a word deleted in Malmun after the snapshot was read is skipped, not added back (see tools/snapshot.mjs).
  const res = await call(`${BASE}/admin/words`, token, { method: 'POST', body: wordsBody(words, snap) });
  info(`added ${res?.words ?? words.length} to Malmun${skippedNote(res)}`);
} else info('no new words');
// Sentences for every learning word in Malmun that has fewer than 15 (new ones, and words that became learning when
// their spelling card was first studied); words already full are skipped quickly.
info('making sentences for learning words that need them');
const runId = currentRunId();
execFileSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'generate.mjs'), '--all-learning', '--per-word', String(PER_WORD), ...(explicitMax ? ['--max-words', String(max)] : []), ...(backOff ? ['--skip-failed'] : [])],
  { stdio: 'inherit', env: { ...process.env, MALMUN_FAILURE_FILE: FAILURE_FILE, ...(runId ? { MALMUN_RUN_ID: runId } : {}) } });
if (softFailure) throw classifiedError(softFailure.code);
}

try {
  await main();
  await finishRun('done');
} catch (err) {
  // The child (generate.mjs) leaves its own, better reason in the failure file; otherwise classify what was thrown here.
  const f = err?.classified ? classify(err) : (readFailure(FAILURE_FILE)?.code ? readFailure(FAILURE_FILE) : classify(err));
  noteFailure(FAILURE_FILE, { code: f.code, text: f.text });
  if (isQuiet()) infoErr(`sync-learning failed: ${f.text} (${errText(err)})`); else { console.error(err); infoErr(`sync-learning failed: ${f.text}`); }
  await finishRun('failed', { error: f.text });
  process.exitCode = 1;
}
if (!process.env.MALMUN_FAILURE_FILE) fs.rmSync(FAILURE_FILE, { force: true }); // (the workflow keeps its file for its failure step)
