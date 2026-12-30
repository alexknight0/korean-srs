// Failure reasons for the Words page: each class of failure (Gemini daily / per-minute / refused, text to speech quota / sign-in,
// Cloudflare database limit, server unreachable, Kiwi, GitHub run, stale run) is simulated with fake fetch / a fake Gemini and
// Worker server, and must come out as ONE fixed plain-English sentence that never carries the error body, a lemma or a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REASONS, classify, classifiedError, geminiQuota, noteFailure, readFailure, tagSource } from '../failures.mjs';
import { httpError } from '../quiet.mjs';
import { reportFailure } from '../report-failure.mjs';

const TOOLS = new URL('..', import.meta.url).pathname;
const SECRET_BITS = ['AIzaSySecretKey', '삽날', 'quota_value_500'];

// ---- Gemini's real error shapes (Interactions API, 429 RESOURCE_EXHAUSTED) ----
const quotaBody = (quotaId, retryDelay, message) => ({
  error: {
    code: 429, message, status: 'RESOURCE_EXHAUSTED',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId, quotaValue: 'quota_value_500' }] },
      ...(retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] : []),
    ],
  },
});
const DAILY = quotaBody('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '6827s', 'You exceeded your current quota, please check your plan and billing details. Please retry in 1h53m47.3s.');
const PER_MINUTE = quotaBody('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '34s', 'You exceeded your current quota, please check your plan and billing details. Please retry in 34.2s.');
const BARE_DAILY = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota). Please retry in 5h12m.' } };
const BARE_MINUTE = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota). Please retry in 21s.' } };
const LOCATION = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } };
const BAD_KEY = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'API key not valid. Please pass a valid API key.' } };
const OVERLOADED = { error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded. Please try again later.' } };

async function fakeGemini(status, body) {
  const server = http.createServer((req, res) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('retry-after-ms', '1'); /* (the SDK's own retries of 429/5xx then wait 1 ms, not seconds) */ res.end(JSON.stringify(body)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Runs the real Gemini SDK call (tools/gemini.mjs generate) against the fake and returns what the tools would say. */
async function geminiSays(status, body) {
  const f = await fakeGemini(status, body);
  try {
    const out = await new Promise((resolve, reject) => {
      const code = `process.env.GOOGLE_GEMINI_BASE_URL=${JSON.stringify(f.url)};process.env.GEMINI_API_KEY='AIzaSySecretKey';
        const { generate } = await import(${JSON.stringify(TOOLS + 'gemini.mjs')}); const { classify } = await import(${JSON.stringify(TOOLS + 'failures.mjs')});
        try { await generate('삽날','spade',[],3); console.log('NO ERROR'); } catch (e) { console.log(JSON.stringify(classify(e))); }`;
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, GITHUB_ACTIONS: 'true' } });
      let o = '';
      p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d));
      p.on('close', () => resolve(o)); p.on('error', reject);
    });
    return JSON.parse(out.trim().split('\n').pop());
  } finally { f.close(); }
}

test('Gemini: daily limit vs per-minute limit are told apart, from the real SDK error', async () => {
  assert.equal((await geminiSays(429, DAILY)).code, 'gemini_daily');
  assert.equal((await geminiSays(429, PER_MINUTE)).code, 'gemini_busy');
  assert.equal((await geminiSays(429, BARE_DAILY)).code, 'gemini_daily', 'no quota id: a wait of hours means the daily limit');
  assert.equal((await geminiSays(429, BARE_MINUTE)).code, 'gemini_busy');
  const d = await geminiSays(429, DAILY);
  assert.equal(d.text, "Gemini's free daily limit reached, resumes tomorrow");
  assert.equal((await geminiSays(429, PER_MINUTE)).text, 'Gemini busy, will retry');
});

test('Gemini: refused (location, key, bad request) and overloaded', async () => {
  const refused = 'Gemini refused the request (location, key or bad request)';
  assert.equal((await geminiSays(400, LOCATION)).text, refused);
  assert.equal((await geminiSays(403, BAD_KEY)).text, refused);
  assert.equal((await geminiSays(404, { error: { code: 404, message: 'model not found' } })).text, refused);
  assert.equal((await geminiSays(503, OVERLOADED)).text, 'Gemini busy, will retry');
});

test('geminiQuota: both quotas named, the daily one wins; hours of waiting means daily', () => {
  assert.equal(geminiQuota(JSON.stringify(DAILY)), 'daily');
  assert.equal(geminiQuota(JSON.stringify(PER_MINUTE)), 'rate');
  assert.equal(geminiQuota('GenerateRequestsPerMinute... GenerateRequestsPerDay...'), 'daily');
  assert.equal(geminiQuota('Please retry in 59s'), 'rate');
  assert.equal(geminiQuota('"retryDelay":"7200s"'), 'daily');
  assert.equal(geminiQuota('"retryDelay":"30s"'), 'rate');
  assert.equal(geminiQuota(''), 'rate');
});

test('Gemini: a dropped connection is "will retry", not a quota', () => {
  const err = tagSource(Object.assign(new Error('Connection error.'), { cause: { code: 'ECONNRESET' } }), 'gemini');
  assert.equal(classify(err).code, 'gemini_network');
});

// ---- text to speech ----
async function ttsSays({ status, body, throwFetch, noLogin }) {
  const code = `
    const real = globalThis.fetch; let calls = 0;
    globalThis.fetch = async () => { calls++; ${throwFetch ? "throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });" : `return new Response(${JSON.stringify(JSON.stringify(body ?? {}))}, { status: ${status} });`} };
    const tts = await import(${JSON.stringify(TOOLS + 'tts.mjs')}); const { classify } = await import(${JSON.stringify(TOOLS + 'failures.mjs')});
    tts.retry.networkMs = 1; tts.retry.statusMs = 1;
    try { await tts.synthesize('테스트 문장 ' + Math.random(), 'Leda'); console.log('NO ERROR'); } catch (e) { console.log(JSON.stringify({ ...classify(e), calls })); }`;
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GOOGLE_OAUTH_ACCESS_TOKEN: noLogin ? '' : 'fake-token', ...(noLogin ? { PATH: '/nonexistent' } : {}) };
  return await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env });
    let o = '';
    p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d));
    p.on('close', () => resolve(JSON.parse(o.trim().split('\n').pop()))); p.on('error', reject);
  });
}

test('text to speech: quota used up (429 after every retry) vs sign-in failed (403, no login) vs down vs unreachable', async () => {
  const quota = await ttsSays({ status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric' } } });
  assert.equal(quota.text, 'Text-to-speech quota used up');
  assert.equal(quota.calls, 10, '429 is tried 10 times first (per-minute quotas clear by themselves)');
  assert.equal((await ttsSays({ status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'USER_PROJECT_DENIED' } } })).text, 'Text-to-speech sign-in failed');
  assert.equal((await ttsSays({ status: 401, body: {} })).text, 'Text-to-speech sign-in failed');
  const noLogin = await ttsSays({ status: 200, noLogin: true });
  assert.equal(noLogin.text, 'Text-to-speech sign-in failed');
  assert.equal(noLogin.calls, 0, 'no login: no request, and not retried as if the connection dropped');
  assert.equal((await ttsSays({ status: 500, body: {} })).text, 'Text-to-speech unavailable, will retry');
  assert.equal((await ttsSays({ throwFetch: true })).text, "Couldn't reach text-to-speech, will retry");
});

// ---- Cloudflare / the Worker ----
test('Worker: D1 limit (503 d1_limit), request limit (429), refused token, server error, unreachable', () => {
  const w = (status, body) => tagSource(httpError('POST /admin/sync/runs', status, JSON.stringify(body)), 'worker');
  assert.equal(classify(w(503, { error: "Cloudflare's daily database limit is reached", code: 'd1_limit', resets_at: 1 })).text, 'Cloudflare database daily limit reached');
  assert.equal(classify(w(429, { error: 'x' })).text, "Cloudflare's daily request limit reached");
  assert.equal(classify(w(401, { error: 'bad token' })).text, "Malmun's server refused the token");
  assert.equal(classify(w(500, { error: 'server error' })).text, "Malmun's server had an error");
  assert.equal(classify(tagSource(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'worker')).text, "Malmun's server unreachable");
});

test('httpError keeps only a short code from the body, never the free text, and the message hides the body when quiet', () => {
  process.env.GITHUB_ACTIONS = 'true';
  try {
    const e = httpError('GET /x', 503, JSON.stringify({ error: 'lemma 삽날 failed', code: 'd1_limit' }));
    assert.equal(e.code, 'd1_limit');
    assert.equal(e.status, 503);
    assert.ok(!e.message.includes('삽날'));
    assert.equal(httpError('GET /x', 500, JSON.stringify({ code: 'Has Spaces And 삽날' })).code, undefined);
    assert.equal(httpError('GET /x', 500, 'not json').code, undefined);
  } finally { delete process.env.GITHUB_ACTIONS; }
});

test('vocab API, Kiwi, GitHub and stale reasons', async () => {
  assert.equal(classify(tagSource(new Error('x'), 'kiwi')).text, "Kiwi couldn't check the sentences");
  assert.equal(classify(tagSource(httpError('GET /words', 500, ''), 'vocab')).text, 'The vocab API had an error');
  assert.equal(classify(tagSource(new Error('fetch failed'), 'vocab')).text, "Couldn't reach the vocab API");
  assert.equal(REASONS.github, 'GitHub run failed or was cancelled: see log');
  assert.equal(REASONS.stale, 'Run stopped reporting (no progress for 20 min)');
  assert.equal(classify(new Error('who knows')).text, 'Failed unexpectedly: see log');
  assert.equal(classify(classifiedError('gemini_daily')).text, "Gemini's free daily limit reached, resumes tomorrow");
});

test('Kiwi: a missing or broken model is reported as Kiwi failing (real kiwi-check code)', async () => {
  const code = `process.env.KIWI_ROOT='/nonexistent-kiwi-root';
    const k = await import(${JSON.stringify(TOOLS + 'kiwi-check.mjs')}); const { classify } = await import(${JSON.stringify(TOOLS + 'failures.mjs')});
    try { await k.lemmasOfMany(['삽날']); console.log('NO ERROR'); } catch (e) { console.log(JSON.stringify(classify(e))); }`;
  const out = await new Promise((resolve) => { const p = spawn(process.execPath, ['--input-type=module', '-e', code]); let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('close', () => resolve(o)); });
  assert.equal(JSON.parse(out.trim().split('\n').pop()).text, "Kiwi couldn't check the sentences");
});

test('every reason is short, a fixed sentence, and classify never copies the error text', () => {
  for (const [code, text] of Object.entries(REASONS)) assert.ok(text.length > 5 && text.length <= 120, `${code}: ${text.length}`);
  const leaky = Object.assign(new Error(`Bad: ${SECRET_BITS.join(' ')}`), { status: 400, body: `{"error":{"message":"${SECRET_BITS.join(' ')}"}}`, error: { message: SECRET_BITS.join(' ') } });
  for (const source of ['gemini', 'tts', 'kiwi', 'worker', 'vocab', undefined]) {
    const f = classify(tagSource(Object.assign(Object.create(Object.getPrototypeOf(leaky)), leaky, { source: undefined }), source));
    for (const bit of SECRET_BITS) assert.ok(!f.text.includes(bit), `${source}: leaked ${bit}`);
    assert.equal(f.text, REASONS[f.code]);
  }
});

test('failure file: merged, tolerant, and a run id survives the reason', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-')), 'f.json');
  assert.equal(readFailure(file), null);
  noteFailure(file, { runId: 'r1' });
  noteFailure(file, { code: 'gemini_daily', text: REASONS.gemini_daily });
  assert.deepEqual(readFailure(file), { runId: 'r1', code: 'gemini_daily', text: REASONS.gemini_daily });
  noteFailure(null, { x: 1 }); // (no file: nothing happens)
});

// ---- the workflow's failure step ----
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const call = { route: new URL(url).pathname, body: JSON.parse(init.body), auth: init.headers.Authorization };
    calls.push(call);
    const r = handler(call, calls.length);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r[1]), { status: r[0] });
  };
  return { fn, calls };
}
const tmpFile = (obj) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rf-')), 'f.json'); if (obj) fs.writeFileSync(f, JSON.stringify(obj)); return f; };
const noSleep = async () => {};

test('report-failure: the tools\' reason goes to the run they made', async () => {
  const f = fakeFetch(() => [200, { ok: true }]);
  const r = await reportFailure({ file: tmpFile({ runId: 'run7', code: 'gemini_daily', text: REASONS.gemini_daily }), runUrl: 'https://github.com/a/b/actions/runs/1', token: 't', fetchFn: f.fn, sleep: noSleep });
  assert.deepEqual(r, { reason: REASONS.gemini_daily, reported: true });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].route, '/admin/sync/runs/run7');
  assert.deepEqual(f.calls[0].body, { state: 'failed', error: REASONS.gemini_daily });
});

test('report-failure: a step outside the tools failed or the job was cancelled -> generic reason, only closes a running run', async () => {
  const f = fakeFetch(() => [200, { ok: true }]);
  const r = await reportFailure({ file: tmpFile({ runId: 'run8' }), token: 't', fetchFn: f.fn, sleep: noSleep });
  assert.equal(r.reason, 'GitHub run failed or was cancelled: see log');
  assert.deepEqual(f.calls[0].body, { state: 'failed', error: 'GitHub run failed or was cancelled: see log', if_running: true });
});

test('report-failure: no run was made yet -> it makes one with the log link, then fails it', async () => {
  const f = fakeFetch((c) => [200, c.route === '/admin/sync/runs' ? { id: 'new1' } : { ok: true }]);
  const url = 'https://github.com/a/b/actions/runs/55';
  const r = await reportFailure({ file: tmpFile(null), runUrl: url, token: 't', fetchFn: f.fn, sleep: noSleep });
  assert.equal(r.reported, true);
  assert.deepEqual(f.calls[0].body, { source: 'cloud', run_url: url });
  assert.equal(f.calls[1].route, '/admin/sync/runs/new1');
  assert.equal(f.calls[1].body.state, 'failed');
});

test('report-failure: Cloudflare database limit -> not reported (the issue is the record), says why, no retries', async () => {
  const f = fakeFetch(() => [503, { error: "Cloudflare's daily database limit is reached", code: 'd1_limit', resets_at: 1 }]);
  const r = await reportFailure({ file: tmpFile({ runId: 'run9', code: 'd1_limit', text: REASONS.d1_limit }), token: 't', fetchFn: f.fn, sleep: noSleep });
  assert.equal(r.reported, false);
  assert.equal(r.reason, 'Cloudflare database daily limit reached');
  assert.equal(r.why, 'Cloudflare database daily limit reached');
  assert.equal(f.calls.length, 1);
});

test('report-failure: server unreachable -> tried 3 times, then says so and does not throw', async () => {
  const f = fakeFetch(() => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
  const r = await reportFailure({ file: tmpFile(null), token: 't', fetchFn: f.fn, sleep: noSleep });
  assert.equal(r.reported, false);
  assert.equal(r.why, "Malmun's server unreachable");
  assert.equal(f.calls.length, 3);
});

// ---- the tools end to end against a fake Worker and a fake Gemini (nothing real is touched) ----
async function fakeWorker({ pool, snapshot, failAll }) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      hits.push({ method: req.method, route: url.pathname, body: b && b.startsWith('{') ? JSON.parse(b) : null });
      res.setHeader('content-type', 'application/json');
      if (failAll) { res.statusCode = 503; return res.end(JSON.stringify({ error: "Cloudflare's daily database limit is reached", code: 'd1_limit', resets_at: Date.now() + 3600e3 })); }
      if (url.pathname === '/admin/vocab-snapshot') return res.end(JSON.stringify(snapshot));
      if (url.pathname === '/admin/pool') return res.end(JSON.stringify(pool));
      if (url.pathname === '/admin/sync/runs') return res.end(JSON.stringify({ id: 'runX' }));
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { hits, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const runTool = (script, args, env) => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(TOOLS, script), ...args], { env: { ...process.env, GITHUB_ACTIONS: 'true', KOREAN_SRS_TOKEN: 'tok', VOCAB_API_TOKEN: 'vtok', MALMUN_PROGRESS: 'on', MALMUN_RETRY_MS: '1', ...env }, cwd: TOOLS });
  let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => resolve({ code, out }));
});
const snapshot = { known: [], learning: ['삽날'], ignored: [], variants: [], now: Date.now() };
const poolOf = (senses) => ({ words: [{ lemma: '삽날', english: 'spade', status: 'learning', unseen: 0, valid: 0, senses, sense_counts: {}, failed: false }] });

test('generate.mjs: Gemini out of daily quota -> the word and the run say so, the failure file has the reason, the log stays clean', async () => {
  const gem = await fakeGemini(429, DAILY);
  const wk = await fakeWorker({ pool: poolOf(null), snapshot });
  const file = tmpFile(null);
  try {
    const r = await runTool('generate.mjs', ['--all-learning', '--per-word', '5'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'AIzaSySecretKey', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: file });
    assert.notEqual(r.code, 0);
    const stages = wk.hits.filter((h) => h.route === '/admin/sync/words').flatMap((h) => h.body.words);
    const failed = stages.find((s) => s.stage === 'failed');
    assert.equal(failed?.reason, "Gemini's free daily limit reached, resumes tomorrow");
    assert.equal(readFailure(file).code, 'gemini_daily');
    for (const bit of ['AIzaSySecretKey', '삽날', 'spade', 'quota_value_500', 'GenerateRequests']) assert.ok(!r.out.includes(bit), `public log leaked ${bit}`);
  } finally { gem.close(); wk.close(); }
});

test('generate.mjs: Gemini\'s per-minute limit is waited out once per word, then the run stops with that reason', async () => {
  const gem = await fakeGemini(429, PER_MINUTE);
  const wk = await fakeWorker({ pool: poolOf(null), snapshot });
  const file = tmpFile(null);
  try {
    const r = await runTool('generate.mjs', ['--all-learning', '--per-word', '5'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: file, MALMUN_BUSY_WAIT_MS: '1' });
    assert.equal((r.out.match(/trying it again in a minute/g) || []).length, 1, 'one wait per word');
    assert.notEqual(r.code, 0);
    assert.equal(readFailure(file).code, 'gemini_busy');
  } finally { gem.close(); wk.close(); }
});

test('generate.mjs: an unexpected failure in one word fails that word only; the run goes on and ends well', async () => {
  const gem = await fakeGemini(200, {}); // (an answer with no output: the sentence JSON cannot be read, which is not a Gemini/TTS/Worker error)
  const two = { words: [...poolOf(null).words, { lemma: '도토리', english: 'acorn', status: 'learning', unseen: 0, valid: 0, senses: null, sense_counts: {}, failed: false }] };
  const wk = await fakeWorker({ pool: two, snapshot: { ...snapshot, learning: ['삽날', '도토리'] } });
  const file = tmpFile(null);
  try {
    const r = await runTool('generate.mjs', ['--all-learning', '--per-word', '5'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: file });
    assert.equal(r.code, 0, r.out);
    const failed = wk.hits.filter((h) => h.route === '/admin/sync/words').flatMap((h) => h.body.words).filter((s) => s.stage === 'failed');
    assert.deepEqual(failed.map((s) => s.reason), ['Failed unexpectedly: see log (sentences)', 'Failed unexpectedly: see log (sentences)']);
    assert.match(r.out, /2 failed \(shown on the Words page\)/);
    assert.ok(!r.out.includes('삽날') && !r.out.includes('도토리'));
    assert.equal(readFailure(file)?.code, undefined, 'the run did not fail');
  } finally { gem.close(); wk.close(); }
});

test('generate.mjs: Gemini refused (location) is reported as refused, not as a quota', async () => {
  const gem = await fakeGemini(400, LOCATION);
  const wk = await fakeWorker({ pool: poolOf(null), snapshot });
  try {
    await runTool('generate.mjs', ['--all-learning', '--per-word', '5'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: tmpFile(null) });
    const failed = wk.hits.filter((h) => h.route === '/admin/sync/words').flatMap((h) => h.body.words).find((s) => s.stage === 'failed');
    assert.equal(failed?.reason, 'Gemini refused the request (location, key or bad request)');
  } finally { gem.close(); wk.close(); }
});

test('generate.mjs: the sense-share estimate out of quota -> the word is shown failed with the reason and the run fails (exit 1)', async () => {
  const gem = await fakeGemini(429, DAILY);
  const wk = await fakeWorker({ pool: poolOf([{ g: 'spade' }, { g: 'blade' }]), snapshot });
  const file = tmpFile(null);
  try {
    const r = await runTool('generate.mjs', ['--all-learning', '--per-word', '5'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: file });
    assert.equal(r.code, 1);
    const stages = wk.hits.filter((h) => h.route === '/admin/sync/words').flatMap((h) => h.body.words);
    assert.equal(stages.find((s) => s.stage === 'failed')?.reason, "Gemini's free daily limit reached, resumes tomorrow");
    assert.equal(readFailure(file).code, 'gemini_daily');
    assert.ok(!r.out.includes('삽날'));
  } finally { gem.close(); wk.close(); }
});

test('generate.mjs: the Worker cannot read because Cloudflare\'s database limit is reached -> exit 1 with that reason', async () => {
  const wk = await fakeWorker({ failAll: true });
  const file = tmpFile(null);
  try {
    const r = await runTool('generate.mjs', ['--all-learning'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', MALMUN_FAILURE_FILE: file });
    assert.equal(r.code, 1);
    assert.equal(readFailure(file).text, 'Cloudflare database daily limit reached');
    assert.match(r.out, /failed: Cloudflare database daily limit reached/);
  } finally { wk.close(); }
});

test('sync-learning --check: server unreachable and database limit leave the right reason for the failure step', async () => {
  const file = tmpFile(null);
  const down = await runTool('sync-learning.mjs', ['--check'], { KOREAN_SRS_URL: 'http://127.0.0.1:9', MALMUN_FAILURE_FILE: file });
  assert.equal(down.code, 1);
  assert.equal(readFailure(file).text, "Malmun's server unreachable");
  assert.match(down.out, /sync-learning failed: Malmun's server unreachable/);
  const wk = await fakeWorker({ failAll: true });
  const file2 = tmpFile(null);
  try {
    const lim = await runTool('sync-learning.mjs', ['--check'], { KOREAN_SRS_URL: wk.url, MALMUN_FAILURE_FILE: file2 });
    assert.equal(lim.code, 1);
    assert.equal(readFailure(file2).text, 'Cloudflare database daily limit reached');
  } finally { wk.close(); }
});

test('generate.mjs --max-words: words that need sentences go highest priority first, so the cap keeps priority 8-10 words and drops the low ones', async () => {
  const gem = await fakeGemini(429, DAILY); // (the run stops at its first word; what matters is which words were queued)
  const word = (lemma, p) => ({ lemma, english: lemma, status: 'learning', unseen: 0, valid: 0, senses: null, sense_counts: {}, failed: false, learn_priority: p });
  // pool order is the old queue order (oldest first): the priorities are mixed, one word has none (an old Worker)
  const pool = { words: [word('가', 3), word('나', 9), word('다', 5), word('라', 10), word('마', 1), { ...word('바', 5), learn_priority: undefined }, word('사', 8)] };
  const wk = await fakeWorker({ pool, snapshot: { ...snapshot, learning: pool.words.map((w) => w.lemma) } });
  try {
    await runTool('generate.mjs', ['--all-learning', '--per-word', '5', '--max-words', '4'], { KOREAN_SRS_URL: wk.url, GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: gem.url, MALMUN_FAILURE_FILE: tmpFile(null) });
    const queued = wk.hits.filter((h) => h.route === '/admin/sync/words').flatMap((h) => h.body.words).filter((s) => s.stage === 'queued').map((s) => s.lemma);
    assert.deepEqual(queued, ['라', '나', '사', '다'], 'priority 10, 9, 8, then the first of the 5s (pool order: 다 before 바)');
  } finally { gem.close(); wk.close(); }
});
