// spell-audit.mjs against a fake Worker: it must send only GET requests and print the before/after report.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDict } from '../dict.mjs';
import { audit } from '../spell-audit.mjs';
import { fakeDictDir } from './fake-dict.mjs';

test('audit: GET only; counts, the 해석 line and the unresolved list', async () => {
  const methods = [];
  const word = (lemma, english, extra = {}) => ({ lemma, english, status: 'learning', base: null, senses: null, rivals: null, ...extra });
  const pool = { words: [word('해석', 'interpretation, analysis'), word('풀이', 'a; b; c; d'), word('사과#1', 'apple', { base: '사과' })] };
  const server = http.createServer((req, res) => {
    methods.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/admin/pool' ? pool : { known: ['분석'], learning: ['해석', '풀이'], ignored: [], variants: [] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const dict = openDict({ dir: fakeDictDir(), fetchFn: async () => ({ status: 404 }), lib: {} });
    const lines = await audit({ base: `http://127.0.0.1:${server.address().port}`, token: 't', dict });
    const text = lines.join('\n');
    assert.match(text, /learning non-variant words: 2/);
    assert.match(text, /more than 2 meanings BEFORE: 1/);
    assert.match(text, /more than 2 meanings AFTER: 0/);
    assert.match(text, /^해석 \| interpretation, analysis \| .*분석 \(analysis\)/m);
    assert.match(text, /unresolved .*: \d+/);
    assert.ok(methods.length >= 2 && methods.every((m) => m.startsWith('GET ')), methods.join());
  } finally { server.close(); }
});
