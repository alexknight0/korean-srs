// Public-log safety: in GITHUB_ACTIONS / MALMUN_QUIET mode no lemma, sentence or error body is printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isQuiet, say, info, errText, httpError, statusOf } from '../quiet.mjs';

const run = promisify(execFile);
const HERE = new URL('..', import.meta.url).pathname;

function capture(fn) {
  const out = [];
  const orig = [console.log, console.error];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  try { fn(); } finally { [console.log, console.error] = orig; }
  return out.join('\n');
}

test('say is silent and info prints when GITHUB_ACTIONS is set', () => {
  process.env.GITHUB_ACTIONS = 'true';
  try {
    assert.ok(isQuiet());
    const out = capture(() => { say('  삽 | shovel [dictionary]'); info('uploaded 15 sentences'); });
    assert.ok(!out.includes('삽') && !out.includes('shovel'));
    assert.match(out, /uploaded 15 sentences/);
  } finally { delete process.env.GITHUB_ACTIONS; }
});

test('MALMUN_QUIET=1 is quiet too; not quiet by default (Mac output unchanged)', () => {
  assert.ok(!isQuiet());
  assert.match(capture(() => say('삽')), /삽/);
  process.env.MALMUN_QUIET = '1';
  try { assert.ok(isQuiet()); assert.equal(capture(() => say('삽')), ''); } finally { delete process.env.MALMUN_QUIET; }
});

test('error text carries class and status only when quiet', () => {
  const err = httpError('POST /admin/words', 400, 'bad lemma 삽 note secret');
  assert.match(err.message, /삽/); // Mac: full detail
  process.env.GITHUB_ACTIONS = 'true';
  try {
    const q = httpError('POST /admin/words', 400, 'bad lemma 삽 note secret');
    assert.equal(q.message, 'POST /admin/words -> 400');
    assert.equal(errText(q), 'Error 400');
    assert.equal(errText(Object.assign(new Error('prompt about 삽'), { status: 429 })), 'Error 429');
    assert.ok(!errText(new Error('prompt about 삽')).includes('삽'));
  } finally { delete process.env.GITHUB_ACTIONS; }
  assert.equal(statusOf(new Error('TTS HTTP 403: x')), '403');
});

test('sync-learning in CI mode prints no lemma (early exit, fake Worker and vocab API)', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/admin/vocab-snapshot')) res.end(JSON.stringify({ known: [], learning: ['숯불갈비'], ignored: [] }));
    else if (req.url.startsWith('/admin/pool')) res.end(JSON.stringify({ words: [] }));
    else if (req.url.startsWith('/words')) res.end(JSON.stringify({ words: [{ lemma: '숯불갈비', updated_at: 1, note: 'charcoal ribs' }], more: false }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const { stdout, stderr } = await run(process.execPath, ['sync-learning.mjs', '--max', '0'], {
      cwd: HERE, env: { ...process.env, GITHUB_ACTIONS: 'true', KOREAN_SRS_URL: url, VOCAB_API_URL: url, KOREAN_SRS_TOKEN: 't', VOCAB_API_TOKEN: 'v' },
    });
    const all = stdout + stderr;
    assert.match(all, /not in Malmun 1/);
    assert.ok(!all.includes('숯불갈비') && !all.includes('charcoal'));
  } finally { server.close(); }
});
