#!/usr/bin/env node
// Cuts the silence off the start and end of every stored sentence's audio (tts.mjs trimSilence) and uploads it again.
//
//   node trim-audio.mjs [--dry-run] [--limit N]
//
// The originals are saved first to out/audio-orig/<id>.mp3 (never overwritten), so this can be undone by uploading
// them again. Only Malmun's own Worker is touched (GET /audio, PUT /admin/audio); nothing goes to the vocab API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { trimSilence } from './tts.mjs';
import { OUT_DIR } from './usage.mjs';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const TOKEN_FILE = process.env.KOREAN_SRS_TOKEN_FILE || path.join(os.homedir(), '.config/korean-srs/api-token');
const { values: opt } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, limit: { type: 'string' } } });
const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const auth = { Authorization: `Bearer ${token}` };
const ORIG = path.join(OUT_DIR, 'audio-orig');
fs.mkdirSync(ORIG, { recursive: true });

const res = await fetch(`${BASE}/admin/sentences?missing=all&limit=500`, { headers: auth });
if (!res.ok) throw new Error(`list -> ${res.status}`);
let ids = (await res.json()).sentences.map((s) => s.id);
if (opt.limit) ids = ids.slice(0, parseInt(opt.limit, 10));
let done = 0, cut = 0;
for (const [i, id] of ids.entries()) {
  const file = path.join(ORIG, `${id}.mp3`);
  if (!fs.existsSync(file)) {
    const a = await fetch(`${BASE}/audio/${encodeURIComponent(id)}`, { headers: auth });
    if (a.status === 404) { console.log(`${i + 1}/${ids.length} ${id}: no audio`); continue; }
    if (!a.ok) throw new Error(`audio ${id} -> ${a.status}`);
    fs.writeFileSync(file, Buffer.from(await a.arrayBuffer()));
  }
  const orig = fs.readFileSync(file);
  const trimmed = trimSilence(orig);
  cut += orig.length - trimmed.length;
  if (!opt['dry-run']) {
    const put = await fetch(`${BASE}/admin/audio/${encodeURIComponent(id)}`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'audio/mpeg' }, body: trimmed });
    if (!put.ok) throw new Error(`upload ${id} -> ${put.status}`);
  }
  done++;
  console.log(`${i + 1}/${ids.length} ${id}: ${orig.length} -> ${trimmed.length} bytes${opt['dry-run'] ? ' (dry run)' : ''}`);
}
console.log(`\n${done} trimmed${opt['dry-run'] ? ' (dry run, nothing uploaded)' : ' and uploaded'}; originals in ${ORIG}`);
