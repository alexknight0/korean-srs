// The reporter never throws or blocks a run, and batches its requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createReporter, FLUSH_MS } from '../progress.mjs';

async function fake(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const hit = { url: req.url, at: Date.now(), body: body ? JSON.parse(body) : null, auth: req.headers.authorization };
      hits.push(hit);
      const [status, out] = handler(hit);
      res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, r));
  return { hits, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const ok = (hit) => [200, hit.url === '/admin/sync/runs' ? { id: 'run1' } : { ok: true }];
const env = { GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'a/b', GITHUB_RUN_ID: '42' };

test('run lifecycle: source cloud, run url, batched stages, finish', async () => {
  const f = await fake(ok);
  try {
    const r = createReporter({ base: f.base, token: 'tok', env, retryMs: 1 });
    assert.equal(await r.startRun({ planned: 3 }), 'run1');
    assert.deepEqual(f.hits[0].body, { source: 'cloud', run_url: 'https://github.com/a/b/actions/runs/42', planned: 3 });
    assert.equal(f.hits[0].auth, 'Bearer tok');
    for (let i = 0; i < 12; i++) r.stage(`w${i}`, 'sentences', i, 12);
    r.stage('w0', 'done');
    await r.finishRun('done');
    const words = f.hits.filter((h) => h.url === '/admin/sync/words');
    assert.ok(words.length <= 3, `got ${words.length} batches`);
    const sent = new Map(words.flatMap((h) => h.body.words).map((w) => [w.lemma, w]));
    assert.equal(sent.size, 12);
    assert.equal(sent.get('w0').stage, 'done');
    assert.equal(words[0].body.run_id, 'run1');
    const fin = f.hits.at(-1);
    assert.equal(fin.url, '/admin/sync/runs/run1');
    assert.equal(fin.body.state, 'done');
  } finally { f.close(); }
});

test('at most one batch request per FLUSH_MS', async () => {
  const f = await fake(ok);
  try {
    const r = createReporter({ base: f.base, token: 't', env: {}, retryMs: 1 });
    await r.startRun({});
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) { r.stage(`w${i}`, 'audio', i, 40); await new Promise((x) => setTimeout(x, 100)); }
    await r.finishRun('done');
    const times = f.hits.filter((h) => h.url === '/admin/sync/words').map((h) => h.at);
    for (let i = 1; i < times.length - 1; i++) assert.ok(times[i] - times[i - 1] >= FLUSH_MS - 150, 'batches closer than 3 s');
    assert.ok(times.length <= Math.ceil((Date.now() - t0) / FLUSH_MS) + 2);
  } finally { f.close(); }
});

test('connection refused and 500 never throw', async () => {
  const dead = createReporter({ base: 'http://127.0.0.1:1', token: 't', env: {} });
  assert.equal(await dead.startRun({}), null);
  dead.stage('x', 'queued');
  await dead.finishRun('failed', { error: 'x' });

  const f = await fake(() => [500, { error: 'boom' }]);
  try {
    const r = createReporter({ base: f.base, token: 't', env: { MALMUN_RUN_ID: 'r' }, retryMs: 1 });
    r.stage('x', 'queued'); r.stage('x', 'done');
    await r.finishRun('done');
  } finally { f.close(); }
});

test('404 (old Worker) disables the reporter; MALMUN_PROGRESS=off sends nothing', async () => {
  const f = await fake(() => [404, {}]);
  try {
    const r = createReporter({ base: f.base, token: 't', env: {}, retryMs: 1 });
    assert.equal(await r.startRun({}), null);
    r.stage('x', 'queued');
    await r.finishRun('done');
    assert.equal(f.hits.length, 1);
    const off = createReporter({ base: f.base, token: 't', env: { MALMUN_PROGRESS: 'off' } });
    assert.equal(await off.startRun({}), null);
    assert.equal(f.hits.length, 1);
  } finally { f.close(); }
});

test('a child process using MALMUN_RUN_ID reports into it and does not close it', async () => {
  const f = await fake(ok);
  try {
    const r = createReporter({ base: f.base, token: 't', env: { MALMUN_RUN_ID: 'parent' }, retryMs: 1 });
    assert.equal(await r.startRun({}), 'parent');
    r.stage('w', 'done');
    await r.finishRun('done');
    assert.deepEqual(f.hits.map((h) => h.url), ['/admin/sync/words']);
  } finally { f.close(); }
});

test('a dropped connection (EPIPE) is tried again, so the finish still arrives', async () => {
  const f = await fake(ok);
  let drops = 2;
  const flaky = (url, init) => (drops-- > 0 ? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'EPIPE' } })) : fetch(url, init));
  try {
    const r = createReporter({ base: f.base, token: 'tok', env, fetchFn: flaky, retryMs: 1 });
    assert.equal(await r.startRun({ planned: 1 }), 'run1');
    drops = 1;
    r.stage('w', 'done');
    drops = 1;
    await r.finishRun('done');
    assert.ok(f.hits.some((h) => h.url === '/admin/sync/runs/run1' && h.body.state === 'done'), JSON.stringify(f.hits.map((h) => h.url)));
    assert.ok(f.hits.some((h) => h.url === '/admin/sync/words' && h.body.words[0].stage === 'done'));
  } finally { f.close(); }
});

test('setPlanned corrects the planned count of a run made by the parent', async () => {
  const f = await fake(ok);
  try {
    const r = createReporter({ base: f.base, token: 'tok', env: { ...env, MALMUN_RUN_ID: 'runP' }, retryMs: 1 });
    await r.setPlanned(20);
    assert.deepEqual(f.hits.map((h) => [h.url, h.body]), [['/admin/sync/runs/runP', { planned: 20 }]]);
  } finally { f.close(); }
});

test('a Worker that cannot write because of the database limit is named once, and the run carries on', async () => {
  const f = await fake(() => [503, { error: "Cloudflare's daily database limit is reached", code: 'd1_limit' }]);
  const seen = [];
  const orig = console.error;
  console.error = (...a) => seen.push(a.join(' '));
  try {
    const r = createReporter({ base: f.base, token: 't', env: {}, retryMs: 1 });
    assert.equal(await r.startRun({}), null);
    await r.finishRun('failed', { error: 'x' }); // (never throws)
  } finally { console.error = orig; f.close(); }
  assert.deepEqual(seen, ['progress: 503 d1_limit']);
});
