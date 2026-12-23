// nextSentence (offline.js): a listening card that comes back plays the word's next sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextSentence, fillAltWords, queueWordState, hasPendingState, flush, hooks, S } from '../offline.js';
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
  assert.deepEqual(S.ops, [{ type: 'state', lemma: 'x', status: 'known' }, { type: 'state', lemma: 'y', status: 'learning' }]);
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
