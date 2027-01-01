// sync-learning end to end against a fake Worker and vocab API (nothing real is written): new words and the backfill carry `rivals`.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fakeDictDir } from './fake-dict.mjs';
import { meaningTerms } from '../../server/src/meanings.js';

const run = promisify(execFile);
const HERE = new URL('..', import.meta.url).pathname;

test('new word carries rivals; backfill posts only words with missing or stale rivals, at most 150 a run', async () => {
  const full = (lemma, english, rivals) => ({ lemma, english, status: 'learning', deck: 'Friends', state: 2, valid: 15, unseen: 15, failed: false, base: null, senses: [], rivals, sense_counts: {} });
  const fresh = (lemma, english) => full(lemma, english, { for: meaningTerms(english, []).join('|'), r: [] });
  const many = Array.from({ length: 160 }, (_, i) => full(`낱말${i}`, 'analysis', null));
  const pool = { words: [fresh('삽', 'shovel'), full('풀이', 'analysis', { for: 'old|terms', r: [] }), full('구절#1', 'phrase', null), ...many].map((w) => (w.lemma === '구절#1' ? { ...w, base: '구절' } : w)) };
  const posts = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST') {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => { posts.push({ url: req.url, body: JSON.parse(b || '{}') }); res.end('{"words":1}'); });
      return;
    }
    if (req.url.startsWith('/admin/vocab-snapshot')) res.end(JSON.stringify({ known: ['분석'], learning: ['삽', '해석'], ignored: [], variants: [], now: 1 }));
    else if (req.url.startsWith('/admin/pool')) res.end(JSON.stringify(pool));
    else if (req.url.startsWith('/words')) res.end(JSON.stringify({ words: [{ lemma: '해석', updated_at: 1, note: 'interpretation, analysis' }], more: false }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(process.execPath, ['sync-learning.mjs', '--max', '5'], {
      cwd: HERE, env: { ...process.env, GITHUB_ACTIONS: '', KOREAN_SRS_URL: url, VOCAB_API_URL: url, KOREAN_SRS_TOKEN: 't', VOCAB_API_TOKEN: 'v', DICT_DATA: fakeDictDir(), MALMUN_FAILURE_FILE: '' },
    }).catch((e) => { if (!posts.length) throw e; }); // (the sentence generator afterwards is not under test)
    const adds = posts.filter((p) => p.url === '/admin/words');
    const added = adds.flatMap((p) => p.body.words);
    const newWord = added.find((w) => w.lemma === '해석');
    assert.ok(newWord, 'new word posted');
    assert.equal(newWord.english, 'interpretation, analysis');
    assert.deepEqual(newWord.rivals, { for: 'interpretation|analysis', r: [{ k: '분석', t: [1] }] });
    const backfill = added.filter((w) => w.lemma !== '해석');
    assert.equal(backfill.length, 150, 'capped at 150 per run');
    assert.ok(backfill.every((w) => w.rivals && w.rivals.for === 'analysis' && w.english === 'analysis' && !('origin' in w)));
    const lemmas = backfill.map((w) => w.lemma);
    assert.ok(lemmas.includes('풀이'), 'stale rivals recomputed');
    assert.ok(!lemmas.includes('삽') && !lemmas.includes('구절#1'), 'fresh rivals and variants are left alone');
  } finally { server.close(); }
});
