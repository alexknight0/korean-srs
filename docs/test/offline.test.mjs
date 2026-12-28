// nextSentence (offline.js): a listening card that comes back plays the word's next sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextSentence, fillAltWords, queueWordState, setWordState, hasPendingState, flush, hooks, S } from '../offline.js';
import { setTokenSource } from '../api.js';

test('a returning listening card rotates through its sentences', () => {
  const p = (id) => ({ sentenceId: id, audioUrl: `/audio/${id}`, ko: id });
  let card = { id: '가:listening', kind: 'listening', prompt: { ...p('s1'), alts: [p('s2'), p('s3')] } };
  const heard = [];
  for (let i = 0; i < 4; i++) { heard.push(card.prompt.sentenceId); card = nextSentence(card); }
  assert.deepEqual(heard, ['s1', 's2', 's3', 's1']);
  assert.equal(card.prompt.alts.length, 2);
  const spelling = { id: '가:spelling', kind: 'spelling', prompt: { ko: '가' } };
  assert.equal(nextSentence(spelling), spelling);
  const lone = { id: '나:listening', kind: 'listening', prompt: p('s9') };
  assert.equal(nextSentence(lone), lone, 'no alts: the same sentence');
});

test('fillAltWords gives the other sentences their word data, leaves the first one and keeps going offline', async () => {
  const p = (id, extra = {}) => ({ sentenceId: id, audioUrl: `/audio/${id}`, ko: id, ...extra });
  const first = p('s1', { segs: [[0, 2, 'x']], words: { x: { en: 'ex', state: 'known' } } });
  Object.assign(S, { queue: [{ id: '가:listening', kind: 'listening', prompt: { ...first, alts: [p('s2'), p('s3')] } },
    { id: '나:spelling', kind: 'spelling', prompt: { ko: '나' } }], history: [] });
  const asked = [];
  setTokenSource(async () => 't');
  globalThis.fetch = async (url, init) => {
    asked.push(JSON.parse(init.body).ids);
    return { ok: true, status: 200, json: async () => ({ sentences: { s2: { segs: [[0, 1, 'y']], words: { y: { en: 'why', state: 'learning' } } } } }) };
  };
  await fillAltWords();
  assert.deepEqual(asked, [['s2', 's3']]);
  const c = S.queue[0];
  assert.equal(c.prompt.segs[0][2], 'x');
  assert.equal(c.prompt.alts[0].words.y.state, 'learning');
  assert.equal(c.prompt.alts[1].segs, undefined, 'a sentence without word data stays as it was');
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  await fillAltWords(); // does not throw, changes nothing
  assert.equal(c.prompt.alts[0].words.y.en, 'why');
});

test('queueWordState applies at once, keeps one op per word, sends in flush and reports the answer; a failure keeps the op', async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const p = (id) => ({ sentenceId: id, ko: id, words: { x: { en: 'ex', state: 'unknown' } } });
  Object.assign(S, { queue: [{ id: '가:listening', kind: 'listening', prompt: { ...p('s1'), alts: [p('s2')] } }], history: [], events: [], ops: [] });
  queueWordState('x', 'learning');
  queueWordState('x', 'known');
  queueWordState('y', 'learning');
  assert.equal(S.queue[0].prompt.words.x.state, 'known');
  assert.equal(S.queue[0].prompt.alts[0].words.x.state, 'known');
  assert.deepEqual(S.ops.map(({ at, ...o }) => o), [{ type: 'state', lemma: 'x', status: 'known' }, { type: 'state', lemma: 'y', status: 'learning' }]);
  assert.ok(S.ops.every((o) => Number.isInteger(o.at)));
  assert.ok(hasPendingState('x'));
  setTokenSource(async () => 't');
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  assert.equal((await flush()).ok, false);
  assert.equal(S.ops.length, 2, 'kept for the next try');
  const sent = [], answers = [];
  hooks.onWordState = (r) => answers.push(r);
  globalThis.fetch = async (url, init) => {
    const lemma = decodeURIComponent(url.split('/words/')[1].split('/')[0]);
    sent.push([lemma, JSON.parse(init.body).status]);
    if (lemma === 'y') return { ok: false, status: 404, json: async () => ({ error: 'no' }), text: async () => '' };
    return { ok: true, status: 200, json: async () => ({ lemma, status: 'known', applied: true, state: 'known', delay: null }) };
  };
  assert.equal((await flush()).ok, true);
  assert.deepEqual(sent, [['x', 'known'], ['y', 'learning']]);
  assert.equal(S.ops.length, 0, 'a word the server does not know is dropped');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].lemma, 'x');
});

test('old saved cards without sense/base fields and variant cards keep their data through nextSentence and setWordState', () => {
  const key = '사과#kr15830.1';
  const old = { id: '사과:listening', kind: 'listening', lemma: '사과', prompt: { sentenceId: 's1', ko: '사과', lemma: '사과', words: { 사과: { en: 'apple', state: 'learning' } }, alts: [{ sentenceId: 's2', ko: '사과' }] } };
  const variant = { id: key + ':listening', kind: 'listening', lemma: key, prompt: { sentenceId: 'v1', ko: '사과', lemma: key, sense: 'apology', words: { [key]: { en: 'apology', base: '사과', state: 'learning' } },
    alts: [{ sentenceId: 'v2', ko: '사과', sense: 'apology' }] } };
  Object.assign(S, { queue: [old, variant], history: [], events: [], ops: [] });
  const next = nextSentence(variant);
  assert.equal(next.prompt.sentenceId, 'v2');
  assert.equal(next.prompt.sense, 'apology');
  assert.equal(nextSentence(old).prompt.sense, undefined);
  setWordState(key, 'known');
  assert.equal(S.queue[1].prompt.words[key].state, 'known');
  assert.equal(S.queue[1].prompt.words[key].base, '사과');
  assert.equal(S.queue[0].prompt.words['사과'].state, 'learning', 'the base word is a different word');
});

test('queueWordState stamps the change with a time and the flush sends it', async () => {
  Object.assign(S, { queue: [], history: [], events: [], ops: [] });
  const before = Date.now();
  queueWordState('책', 'known');
  assert.equal(S.ops.length, 1);
  assert.ok(S.ops[0].at >= before && S.ops[0].at <= Date.now());
  const sent = [];
  setTokenSource(async () => 't');
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ lemma: '책', status: 'known', applied: true }) }; };
  await flush();
  assert.deepEqual(sent, [{ status: 'known', at: S.ops.length ? 0 : sent[0].at }]);
  assert.equal(typeof sent[0].at, 'number');
});

test('forgetWord drops the cards, history, answers and queued changes of a word and of its separate meanings, and nothing else', async () => {
  const { forgetWord } = await import('../offline.js');
  const card = (lemma, kind = 'spelling') => ({ id: `${lemma}:${kind}`, lemma, kind, prompt: {} });
  Object.assign(S, {
    queue: [card('사과'), card('사과#kr1.1'), card('사과', 'listening'), card('사과나무'), card('배')],
    history: [{ eventId: 'e1', card: card('사과') }, { eventId: 'e2', card: card('배') }],
    events: [{ id: 'e1', cardId: '사과:spelling' }, { id: 'e3', cardId: '사과#kr1.1:spelling' }, { id: 'e2', cardId: '배:spelling' }],
    ops: [{ type: 'state', lemma: '사과', status: 'learning', at: 1 }, { type: 'suspend', lemma: '사과#kr1.1' }, { type: 'bad', sentenceId: 'x' }, { type: 'state', lemma: '사과나무', status: 'known', at: 1 }],
  });
  forgetWord('사과');
  assert.deepEqual(S.queue.map((c) => c.id), ['사과나무:spelling', '배:spelling'], 'a lemma that merely starts with the word stays');
  assert.deepEqual(S.history.map((h) => h.eventId), ['e2']);
  assert.deepEqual(S.events.map((e) => e.id), ['e2']);
  assert.deepEqual(S.ops.map((o) => o.type + ':' + (o.lemma ?? o.sentenceId)), ['bad:x', 'state:사과나무']);
  // a variant key removes only itself
  Object.assign(S, { queue: [card('사과'), card('사과#kr1.1')], history: [], events: [], ops: [] });
  forgetWord('사과#kr1.1');
  assert.deepEqual(S.queue.map((c) => c.id), ['사과:spelling']);
});

const resp = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const reset = () => Object.assign(S, { queue: [], history: [], events: [], ops: [], meta: null, rejected: 0 });

test('F3/F4: typed is cut to 200 characters; a refused event or op is dropped and the rest is still sent', async () => {
  const { answer } = await import('../offline.js');
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  reset();
  setTokenSource(async () => 't');
  const card = (id) => ({ id, kind: 'spelling', lemma: id, prompt: {}, reps: 0 });
  const a = answer(card('a:spelling'), 3, { typed: 'x'.repeat(500) });
  assert.equal(a.typed.length, 200);
  answer(card('b:spelling'), 3, { typed: 'ok' });
  answer(card('c:spelling'), 3, { typed: 'ok' });
  const posted = [];
  globalThis.fetch = async (url, init) => {
    const ids = JSON.parse(init.body).events.map((e) => e.cardId);
    posted.push(ids);
    if (ids.length > 1 || ids[0] === 'b:spelling') return resp({ error: 'bad' }, 400); // b can never be sent
    return resp({ applied: ids, duplicate: [], rejected: [], cards: [] });
  };
  assert.equal((await flush()).ok, true);
  assert.equal(S.events.length, 0, 'the refused event is gone, the others were accepted');
  assert.deepEqual(posted.slice(1), [['a:spelling'], ['b:spelling'], ['c:spelling']]);
  // events the server lists in `rejected` are dropped too
  answer(card('d:spelling'), 3);
  globalThis.fetch = async () => resp({ applied: [], duplicate: [], rejected: [{ id: S.events[0].id, reason: 'x' }], cards: [] });
  await flush();
  assert.equal(S.events.length, 0);
  // ops: a 400 drops that op only, and ops go by identity
  S.ops = [{ type: 'bad', sentenceId: 's1' }, { type: 'bad', sentenceId: 's2' }];
  const sent = [];
  globalThis.fetch = async (url) => { sent.push(url); return url.includes('s1') ? resp({}, 400) : resp({ ok: true }); };
  assert.equal((await flush()).ok, true);
  assert.equal(sent.length, 2);
  assert.equal(S.ops.length, 0);
});

test('F7: an op added while another is being sent is not lost', async () => {
  reset();
  S.ops = [{ type: 'bad', sentenceId: 's1' }];
  setTokenSource(async () => 't');
  let first = true; const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); if (first) { first = false; S.ops.unshift({ type: 'bad', sentenceId: 'new' }); } return resp({ ok: true }); };
  await flush();
  assert.equal(S.ops.length, 0, 'both were sent and each dropped by identity (shift() would have dropped the new one unsent)');
  assert.ok(urls[0].includes('s1') && urls[1].includes('new'), 'each op sent once');
});

test('F8: the learning wait after an answer is now + step, not the server clock due', async () => {
  const { answer } = await import('../offline.js');
  reset();
  const now = 1_000_000;
  S.meta = { now: now + 3_600_000 }; // the server clock is an hour ahead of this device
  const card = { id: 'a:spelling', kind: 'spelling', lemma: 'a', reps: 0, prompt: {}, preview: { good: { state: 1, due: now + 3_600_000 + 600_000, in: 600_000, stability: 1 }, again: { state: 1, due: now + 3_600_000 + 60_000, in: 60_000, stability: 1 } } };
  S.queue = [card];
  answer(card, 3, {}, now);
  assert.equal(S.queue[0].localDue, now + 600_000);
  // no `in` (old preview): due minus the batch's server time
  const c2 = { ...card, id: 'b:spelling', preview: { good: { state: 1, due: now + 3_600_000 + 300_000, stability: 1 } } };
  answer(c2, 3, {}, now);
  assert.equal(S.queue.find((c) => c.id === 'b:spelling').localDue, now + 300_000);
});

test('F2 + F6: learning cards due later wait after a refill; a batch fetched across an answer is dropped and fetched again', async () => {
  const { refill, answer } = await import('../offline.js');
  reset();
  setTokenSource(async () => 't');
  const sNow = 5_000_000_000;
  const batch = () => ({ now: sNow, day: 1, settings: {}, counts: {}, cards: [
    { id: 'l:spelling', kind: 'spelling', lemma: 'l', state: 1, due: sNow + 300_000, prompt: {} },
    { id: 'r:spelling', kind: 'spelling', lemma: 'r', state: 2, due: sNow - 1, prompt: {} },
    { id: 'o:spelling', kind: 'spelling', lemma: 'o', state: 3, due: sNow - 5, prompt: {} }] });
  let gets = 0;
  const live = { id: 'x:spelling', kind: 'spelling', lemma: 'x', reps: 0, prompt: {} };
  globalThis.fetch = async (url, init) => {
    if (url.includes('/sync/batch')) {
      gets++;
      if (gets === 1) { S.queue = [live]; answer(live, 3); } // answered while the batch was on its way, page then sent it
      return resp(batch());
    }
    S.events = []; // the answer reaches the server
    return resp({ applied: [], duplicate: [], rejected: [], cards: [] });
  };
  const before = Date.now();
  const r = await refill();
  assert.equal(r.ok, true);
  assert.equal(gets, 2, 'the first batch was stale');
  const byId = Object.fromEntries(S.queue.map((c) => [c.id, c]));
  assert.ok(byId['l:spelling'].localDue >= before + 300_000 && byId['l:spelling'].localDue <= Date.now() + 300_000);
  assert.equal(byId['r:spelling'].localDue, undefined);
  assert.equal(byId['o:spelling'].localDue, undefined, 'already due');
});
