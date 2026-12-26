#!/usr/bin/env node
// Cuts the silence off the start and end of every stored sentence clip that still has some (trim.mjs), and uploads it
// again. Runs by itself: daily in the malmun-sync GitHub workflow, and `malmun-sync` on the Mac runs it after a sync.
//
//   node trim-audio.mjs [--dry-run] [--limit N] [--from N] [--checked FILE] [--minutes M] [--via wrangler]
//
// Safe to rerun: a clip is cut only when it measures as having silence beyond the padding (trim.mjs), and a cut clip
// measures clean, so nothing is ever cut twice. The Worker route PUT /admin/audio-trimmed/<id> stores the audio a clip
// had as audio-orig/<id>-<etag>.mp3 in R2 before it replaces it (never overwritten; nothing serves that prefix), and an
// older Worker without the route answers 404, so a clip is never replaced without its original being kept.
// Restore: download audio-orig/<...> (wrangler r2 object get) and PUT it to /admin/audio/<sentence id>.
// `--via wrangler` does the same with the Cloudflare login on this Mac (wrangler r2 object put --remote), for the
// first run before the Worker route is deployed. Only Malmun's own Worker/R2 is touched; nothing goes to the vocab API.
// Prints counts only (public Actions logs). `--checked FILE` lists the sentence ids already looked at (clean or cut, one
// per line): they are skipped and new ones appended, so the daily run downloads only clips it has not seen (the
// workflow keeps the file in the Actions cache; without it, every clip is looked at again, which is also safe).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { trimClip } from './trim.mjs';
import { workerToken } from './env.mjs';
import { info, infoErr, errText } from './quiet.mjs';

const BASE = process.env.KOREAN_SRS_URL || 'https://korean-srs.alexknight0.workers.dev';
const CONCURRENCY = Number(process.env.TRIM_CONCURRENCY) || 4;

const WRANGLER_DIR = fileURLToPath(new URL('../server/', import.meta.url));
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

/** fetch that tries again after a dropped connection (a long run meets a few). */
async function get(url, init) {
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, init); } catch (err) { if (attempt >= 3) throw err; await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); }
  }
}

/** Every active sentence id, paged. */
async function listIds(auth) {
  const ids = [];
  for (let after = ''; ;) {
    const res = await get(`${BASE}/admin/sentences?missing=all&limit=500&after=${encodeURIComponent(after)}`, { headers: auth });
    if (!res.ok) throw new Error(`list -> ${res.status}`);
    const page = (await res.json()).sentences;
    if (!page.length) return ids;
    ids.push(...page.map((s) => s.id));
    after = page.at(-1).id;
  }
}

/** Stores `audio` as the clip, keeping `orig` first. */
async function replace(auth, id, orig, audio, via) {
  if (via === 'wrangler') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-up-'));
    try {
      const put = (key, buf) => {
        const file = path.join(dir, 'f.mp3');
        fs.writeFileSync(file, buf);
        execFileSync('npx', ['wrangler', 'r2', 'object', 'put', `korean-srs-audio/${key}`, '--remote', '--file', file, '--content-type', 'audio/mpeg'], { cwd: WRANGLER_DIR, stdio: 'pipe' });
      };
      put(`audio-orig/${id}-${md5(orig).slice(0, 8)}.mp3`, orig); // the original first: if this fails, nothing was replaced
      put(`audio/${id}.mp3`, audio);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return;
  }
  const res = await get(`${BASE}/admin/audio-trimmed/${encodeURIComponent(id)}`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'audio/mpeg' }, body: audio });
  if (!res.ok) throw new Error(`replace -> ${res.status}`);
}

/** Looks at one stored clip and cuts it when needed. Returns 'clean' | 'cut' | 'no audio' | 'would cut' (dry run). */
export async function trimStored(auth, id, { dryRun = false, via = 'worker' } = {}) {
  const a = await get(`${BASE}/audio/${encodeURIComponent(id)}`, { headers: auth });
  if (a.status === 404) return { status: 'no audio' };
  if (!a.ok) throw new Error(`audio -> ${a.status}`);
  const orig = Buffer.from(await a.arrayBuffer());
  const r = trimClip(orig);
  if (!r.changed) return { status: 'clean', before: r.before };
  if (dryRun) return { status: 'would cut', before: r.before, after: r.after, bytes: [orig.length, r.audio.length] };
  await replace(auth, id, orig, r.audio, via);
  return { status: 'cut', before: r.before, after: r.after, bytes: [orig.length, r.audio.length] };
}

async function main() {
  const { values: opt } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, limit: { type: 'string' }, from: { type: 'string' }, checked: { type: 'string' }, minutes: { type: 'string', default: '25' }, via: { type: 'string', default: 'worker' } } });
  const auth = { Authorization: `Bearer ${workerToken()}` };
  let ids = await listIds(auth);
  const seen = new Set(opt.checked && fs.existsSync(opt.checked) ? fs.readFileSync(opt.checked, 'utf8').split('\n').filter(Boolean) : []);
  const total = ids.length;
  ids = ids.filter((id) => !seen.has(id));
  const already = total - ids.length;
  if (opt.from) ids = ids.slice(parseInt(opt.from, 10)); // (to run a second copy over the back half of a long first run)
  if (opt.limit) ids = ids.slice(0, parseInt(opt.limit, 10));
  const deadline = Date.now() + parseFloat(opt.minutes) * 60_000;
  const n = { clean: 0, cut: 0, 'would cut': 0, 'no audio': 0, failed: 0, left: 0 };
  let removedMs = 0, next = 0;
  async function worker() {
    while (next < ids.length) {
      if (Date.now() > deadline) return;
      const id = ids[next++];
      try {
        const r = await trimStored(auth, id, { dryRun: opt['dry-run'], via: opt.via });
        n[r.status]++;
        if (opt.checked && !opt['dry-run'] && (r.status === 'clean' || r.status === 'cut')) fs.appendFileSync(opt.checked, `${id}\n`);
        if (r.after) removedMs += r.before.durMs - r.after.durMs;
      } catch (err) { n.failed++; infoErr(`clip ${ids.indexOf(id) + 1}/${ids.length}: ${errText(err)}`); }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  n.left = ids.length - next;
  info(`trim-audio${opt['dry-run'] ? ' (dry run, nothing uploaded)' : ''}: ${ids.length} clips${already ? ` (+${already} checked before)` : ''}; clean ${n.clean}, cut ${n.cut + n['would cut']}${n['would cut'] ? ' (would)' : ''}, no audio ${n['no audio']}, failed ${n.failed}, not reached ${n.left}; ${Math.round(removedMs / 1000)} s of silence removed`);
  if (n.failed) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
