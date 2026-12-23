#!/usr/bin/env node
// Brings words and phrases Alex marked "learning" in his vocab API (Smarter Subtitles, korean-dict, vocab-site...)
// into Malmun, then makes their sentences and audio. Alex runs it by hand with `malmun-sync` (tools/malmun-sync,
// linked into ~/.local/bin; logs in ~/Library/Logs/malmun-sync/); safe to run any time.
//
//   node sync-learning.mjs [--max 20] [--dry-run]
//
// Newest marks first, at most --max new words a run (sentence generation costs a little). English prompt: the
// note you gave the word in the vocab API (korean-dict asks for one when you add a word it doesn't have), else the
// dictionary's meaning (tools/dict.mjs), else a short one from Gemini (phrases such as 자체 휴강). Hanja origin lines
// as on the Anki cards when the word has one clear hanja spelling. Reads the vocab API through Malmun's Worker
// (/admin/vocab-snapshot) and directly (GET /words, for when each word was marked); never writes to it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { openDict } from './dict.mjs';
import { englishFor } from './gemini.mjs';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const VOCAB = 'https://vocab-api.alexknight0.workers.dev';
const home = os.homedir();
const token = fs.readFileSync(process.env.KOREAN_SRS_TOKEN_FILE || path.join(home, '.config/korean-srs/api-token'), 'utf8').trim();
const vtoken = fs.readFileSync(path.join(home, '.config/vocab-api/api-token'), 'utf8').trim();
const { values: opt } = parseArgs({ options: { max: { type: 'string', default: '20' }, 'dry-run': { type: 'boolean', default: false } } });
const max = Math.max(0, parseInt(opt.max, 10) || 0);

async function call(url, tok, init = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tok}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      if (!res.ok) throw new Error(`${init.method || 'GET'} ${url} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
      return res.json();
    } catch (err) {
      if (!err.cause || attempt >= 4) throw err; // (only dropped connections are retried)
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
}

console.log(new Date().toISOString(), 'sync-learning');
const [snap, pool] = await Promise.all([call(`${BASE}/admin/vocab-snapshot`, token), call(`${BASE}/admin/pool`, token)]);
const inMalmun = new Set(pool.words.map((w) => w.lemma));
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
const todo = snap.learning.filter((l) => !inMalmun.has(l) && !l.includes(':') && l.length <= 100)
  .sort((a, b) => (markedAt.get(b) ?? 0) - (markedAt.get(a) ?? 0));
console.log(`learning ${snap.learning.length}, not in Malmun ${todo.length}, taking up to ${max}`);

const dict = openDict();
const words = [];
for (const lemma of todo) {
  if (words.length >= max) break;
  // Your own note first (you wrote it knowing what you meant: slang the dictionary lacks isn't a typo for a word it has),
  // then the dictionary, then Gemini.
  let english = noteOf.get(lemma) || await dict.gloss(lemma);
  let via = noteOf.has(lemma) ? 'your note' : 'dictionary';
  if (!english) {
    english = opt['dry-run'] ? '' : await englishFor(lemma).catch((e) => { console.error(`  ${lemma}: Gemini ${e.message}`); return ''; });
    via = 'Gemini';
  }
  if (!english && !opt['dry-run']) { console.log(`  skip ${lemma}: no English`); continue; }
  // (Only with a dictionary meaning: when it had none, its hanja would be another word's, e.g. 구라 "lie" is not 九羅.)
  const hs = via === 'dictionary' ? await dict.hanja(lemma) : [];
  const h = hs.length === 1 ? hs[0] : null; // several homonyms: the hanja may not be the meaning meant
  const origin = h ? h.ch.map(([c, r, m]) => `${r} (${c}): ${m.split(/[;,]/)[0].trim().replace(/^./, (x) => x.toUpperCase())}`).join('\n') : null;
  words.push({ lemma, english: english || '(dry run)', origin, deck: 'vocab-api learning' });
  console.log(`  ${lemma} | ${english || '(Gemini, not asked in a dry run)'} [${via}]${origin ? ` | ${origin.replace(/\n/g, ' / ')}` : ''}`);
}
if (opt['dry-run']) { console.log(`dry run: ${words.length} would be added`); process.exit(0); }
if (words.length) {
  await call(`${BASE}/admin/words`, token, { method: 'POST', body: JSON.stringify({ words }) });
  console.log(`added ${words.length} to Malmun`);
} else console.log('no new words');
// Sentences for every learning word in Malmun that has fewer than 15 (new ones, and words that became learning when
// their spelling card was first studied); words already full are skipped quickly.
console.log('making sentences for learning words that need them');
execFileSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'generate.mjs'), '--all-learning', '--per-word', '15'], { stdio: 'inherit' });
