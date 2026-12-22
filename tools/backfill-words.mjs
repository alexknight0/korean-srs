#!/usr/bin/env node
// Gives existing sentences their `words` (word spans, English gloss, hanja) for the popup on the listening card.
//
//   node backfill-words.mjs [--dry-run] [--limit 50] [--batch 50] [--all]
//
// Reads GET /admin/sentences?missing=words and writes POST /admin/sentence-words, both on Malmun's own Worker.
// Never touches the vocab API. --dry-run prints the spans and glosses and writes nothing. Re-runnable: only
// sentences without `words` are listed (--all redoes every active sentence, e.g. after the dictionary rules changed). The target's English falls back to the Malmun word's own english.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { segmentsOfMany, lemmasOfMany } from './kiwi-check.mjs';
import { openDict } from './dict.mjs';
import { buildWords } from './segments.mjs';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const TOKEN_FILE = process.env.KOREAN_SRS_TOKEN_FILE || path.join(os.homedir(), '.config/korean-srs/api-token');
const { values: opt } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, all: { type: 'boolean', default: false }, limit: { type: 'string' }, batch: { type: 'string', default: '50' } } });
const batch = Math.min(Math.max(parseInt(opt.batch, 10) || 50, 1), 200);
const limit = opt.limit ? parseInt(opt.limit, 10) : Infinity;

const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
async function api(method, route, obj) {
  const res = await fetch(BASE + route, { method, headers: { Authorization: `Bearer ${token}`, ...(obj ? { 'Content-Type': 'application/json' } : {}) }, body: obj ? JSON.stringify(obj) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const english = new Map((await api('GET', '/admin/pool')).words.map((w) => [w.lemma, w.english]));
const dict = openDict();
let after = '';
let done = 0, noTarget = 0, bytes = 0, skipped = 0;
const seenIds = new Set();
while (done + skipped < limit) {
  const { sentences } = await api('GET', `/admin/sentences?missing=${opt.all ? `all&after=${encodeURIComponent(after)}` : 'words'}&limit=${Math.min(batch, 500)}`);
  if (sentences.length) after = sentences.at(-1).id;
  const todo = sentences.filter((s) => !seenIds.has(s.id)).slice(0, limit - done - skipped);
  if (!todo.length) break;
  const segLists = await segmentsOfMany(todo.map((s) => s.ko));
  const items = [];
  for (const [i, s] of todo.entries()) {
    seenIds.add(s.id);
    try {
      const parts = /\s/.test(s.lemma) ? (await lemmasOfMany([s.lemma]))[0] : null; // a phrase target (see generate.mjs)
      const { words } = await buildWords({ text: s.ko, segments: segLists[i], target: s.lemma, targetEnglish: english.get(s.lemma) ?? '', dict, parts });
      if (!words.segs.some((g) => g[2] === s.lemma)) noTarget++;
      items.push({ id: s.id, words });
      bytes += JSON.stringify(words).length;
      if (opt['dry-run']) {
        console.log(`${s.id}  ${s.ko}  (${s.lemma})`);
        console.log(`   segs  ${words.segs.map(([a, b, l]) => `${s.ko.slice(a, b)}→${l}`).join('  ')}`);
        for (const [l, g] of Object.entries(words.glosses)) console.log(`   ${l}: ${g.en || '(no gloss)'}${g.hanja ? `  [${g.hanja.map((h) => `${h.sp} ${h.ch.map((c) => c.join(':')).join(' ')}`).join(' / ')}]` : ''}`);
      }
    } catch (err) { skipped++; console.error(`skip ${s.id}: ${err.message}`); }
  }
  if (opt['dry-run']) { done += items.length; break; } // dry run: one batch, nothing written
  if (items.length) await api('POST', '/admin/sentence-words', { items });
  done += items.length;
  console.log(`stored ${done}`);
  if (!items.length) break;
}
console.log(`\n${opt['dry-run'] ? 'dry run (nothing written): ' : ''}${done} sentences, ${skipped} skipped, ${noTarget} without a span for their target word, avg ${done ? Math.round(bytes / done) : 0} chars of words JSON`);
