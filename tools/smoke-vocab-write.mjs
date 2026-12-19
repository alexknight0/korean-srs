#!/usr/bin/env node
// Reversible smoke test against the REAL vocab API: picks one real learning word, PUTs the SAME status
// (source korean-srs) and expects applied:false (nothing changes). Then asks the deployed Worker to refresh
// its vocab cache, which proves the Worker's read path (service binding + secret) works in production.
// Tokens are read from files and never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VOCAB = process.env.VOCAB_API || 'https://vocab-api.alexknight0.workers.dev';
const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const read = (p) => fs.readFileSync(p, 'utf8').trim();
const vocabToken = read(process.env.VOCAB_TOKEN_FILE || path.join(os.homedir(), '.config/vocab-api/api-token'));
const srsToken = read(process.env.KOREAN_SRS_TOKEN_FILE || path.join(os.homedir(), '.config/korean-srs/api-token'));

async function call(base, token, method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const list = await call(VOCAB, vocabToken, 'GET', '/words?lang=ko&status=learning');
// The vocab API counts a change as applied when status, source, inferred OR the time differ (src/words.js
// UPSERT), so a true no-op must repeat the stored source, inferred flag and updated_at as `at`. Only a word
// whose row already has source korean-srs qualifies (sending source korean-srs for another word rewrites it).
const word = (list.words ?? list).find((w) => w.source === 'korean-srs');
if (!word) throw new Error('no learning word with source korean-srs: refusing to PUT (it would change the row)');
console.log('word:', word.lemma, 'current status:', word.status);

const put = await call(VOCAB, vocabToken, 'PUT', `/words/${encodeURIComponent(word.lemma)}?lang=ko`, { status: word.status, source: 'korean-srs', inferred: !!word.inferred, at: word.updated_at });
console.log('PUT same status ->', JSON.stringify(put));
if (put.applied !== false) throw new Error('expected applied:false, the real vocab API may have been changed');

// The Worker route is POST /admin/vocab-refresh (the FEAT text said GET).
const refresh = await call(BASE, srsToken, 'POST', '/admin/vocab-refresh');
console.log('deployed /admin/vocab-refresh ->', JSON.stringify(refresh));
