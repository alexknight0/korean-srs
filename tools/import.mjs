#!/usr/bin/env node
// Posts out/anki-words.json (from import_anki.py) to the Worker's /admin/words.
// Dry run unless --apply. Writes only to OUR Worker (own D1), never to the vocab API or Anki.
//   --include-known    also import words the vocab API says are known (skipped by default)
//   --include-phrases  also import entries with spaces or / (skipped: they are not single dictionary words)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const TOKEN_FILE = process.env.KOREAN_SRS_TOKEN_FILE || path.join(os.homedir(), '.config/korean-srs/api-token');
const IN = path.join(path.dirname(new URL(import.meta.url).pathname), 'out/anki-words.json');
const CHUNK = 200;

/** Splits Anki words into what to import and what to skip (with the reason). Pure, for tests. */
export function plan(words, known, { includeKnown = false, includePhrases = false } = {}) {
  const send = [];
  const skipped = { known: [], phrase: [], invalid: [] };
  for (const w of words) {
    const lemma = (w.korean || '').normalize('NFC').trim();
    if (!lemma || !w.english || lemma.includes(':') || lemma.length > 100) skipped.invalid.push(lemma);
    else if (!includePhrases && /[\s/,]/.test(lemma)) skipped.phrase.push(lemma);
    else if (!includeKnown && known.has(lemma)) skipped.known.push(lemma);
    else send.push({ lemma, english: w.english, origin: w.origin || null, deck: w.deck || null });
  }
  return { send, skipped };
}

async function main() {
  const { values: opt } = parseArgs({ options: { apply: { type: 'boolean', default: false }, 'include-known': { type: 'boolean', default: false }, 'include-phrases': { type: 'boolean', default: false } } });
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const call = async (method, route, body) => {
    const res = await fetch(BASE + route, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body });
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  const words = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const snapshot = await call('GET', '/admin/vocab-snapshot');
  const { send, skipped } = plan(words, new Set(snapshot.known), { includeKnown: opt['include-known'], includePhrases: opt['include-phrases'] });
  console.log(`${words.length} Anki words: ${send.length} to import, ${skipped.known.length} skipped (vocab API says known), ${skipped.phrase.length} skipped (phrases), ${skipped.invalid.length} invalid`);
  if (skipped.known.length) console.log('known:', skipped.known.join(' '));
  if (skipped.phrase.length) console.log('phrases:', skipped.phrase.join(' | '));
  if (!opt.apply) { console.log('dry run: nothing written (use --apply)'); return; }
  for (let i = 0; i < send.length; i += CHUNK) {
    const r = await call('POST', '/admin/words', JSON.stringify({ words: send.slice(i, i + CHUNK) }));
    console.log(`posted ${i + r.words}/${send.length}`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) await main();
