// Word senses: spread assignment, the sense-aware prompt, the two variant gates, variants from the snapshot.
// Fake dictionary shards and a fake Gemini client; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDict, entryShardName, MAX_SPREAD_SENSES } from '../dict.mjs';
import { buildPrompt, generate, verifySenses, estimateShares, SHARE_BATCH, SHARES_MODEL, MODEL, setClientForTests } from '../gemini.mjs';
import { assignSenses, variantSenseList, variantGate, reportedGloss, renameTarget, variantWords, sensesFor, joinedEnglish, baseOf, normaliseShares, coveredSenses, needsShares, hasShares, MIN_SHARE } from '../senses.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'senses-'));
const put = (key, entry) => {
  const name = entryShardName(key);
  const f = path.join(dir, 'e', `${name}.json.gz`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const cur = fs.existsSync(f) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(f))) : {};
  fs.writeFileSync(f, zlib.gzipSync(JSON.stringify({ ...cur, [key]: entry })));
};
const kr = (w, level, ...glosses) => ({ w, pos: '명사', level, origin: '', senses: glosses.map(([en, def]) => ({ en: [[en, def]] })) });
put('사과', { kr: [kr('사과', '초급', ['apple', 'a fruit']), kr('사과', '중급', ['apology', 'saying sorry'], ['apple', 'again, the fruit'])], od: [] });
put('나무', { kr: [kr('나무', '초급', ['tree', 'a plant'])], od: [] });
put('다섯', { kr: [kr('다섯', '초급', ['one', 'a'], ['two', 'b'], ['three', 'c'], ['four', 'd'], ['five', 'e'], ['six', 'f'])], od: [] });
const dict = openDict({ dir, fetchFn: async () => ({ status: 404 }) });

test('spreadSenses: distinct glosses in dictionary order, capped; a single-sense word is not spread', async () => {
  const s = await dict.spreadSenses('사과');
  assert.deepEqual(s.map((x) => x.g), ['apple', 'apology']);
  assert.equal(s[0].d, 'a fruit');
  assert.deepEqual(await dict.spreadSenses('나무'), []);
  assert.deepEqual(await dict.spreadSenses('없는말'), []);
  assert.equal((await dict.spreadSenses('다섯')).length, MAX_SPREAD_SENSES);
});

test('notes, phrases and Gemini glosses are not spread', async () => {
  assert.equal((await sensesFor('dictionary', '사과', dict)).length, 2);
  assert.deepEqual(await sensesFor('your note', '사과', dict), []);
  assert.deepEqual(await sensesFor('Gemini', '사과', dict), []);
  assert.deepEqual(await sensesFor('dictionary', '자체 휴강', dict), []);
  assert.equal(joinedEnglish([{ g: 'apple' }, { g: 'apology' }]), 'apple; apology');
});

test('assignSenses balances the batch over the least covered senses', () => {
  const s = [{ g: 'a' }, { g: 'b' }, { g: 'c' }];
  assert.deepEqual(assignSenses(s, {}, 6), [2, 2, 2]);
  assert.deepEqual(assignSenses(s, {}, 4), [2, 1, 1]);
  assert.deepEqual(assignSenses(s, { a: 5, b: 0, c: 1 }, 4), [0, 3, 1]);
  assert.deepEqual(assignSenses(s, { a: 3, b: 3, c: 3 }, 2), [1, 1, 0]);
  assert.equal(assignSenses(s, {}, 0).reduce((x, y) => x + y), 0);
});

const base = { target: '사과', gloss: 'apology', known: ['나', '먹다'], n: 5, avoid: [], allowExtra: null, feedback: [] };

test('a single-sense prompt has no sense text (as before)', () => {
  const p = buildPrompt(base);
  assert.ok(!/meanings, numbered|`sense`/.test(p));
  assert.ok(p.includes('target word 사과 (meaning: apology)'));
});

test('a variant prompt names the sense and forbids the base word\'s other senses', () => {
  const list = variantSenseList({ gloss: 'apology', detail: 'saying sorry' }, [{ g: 'apple', d: ['a fruit'] }, { g: 'apology' }]);
  assert.deepEqual(list.map((x) => x.g), ['apology', 'apple', 'any other meaning of the word']);
  const p = buildPrompt({ ...base, senses: list, variant: true });
  assert.ok(p.includes('ONLY in meaning 1 (apology)'));
  assert.ok(p.includes('1. apology (saying sorry)') && p.includes('2. apple (a fruit)') && p.includes('3. any other meaning'));
  assert.ok(p.includes('`sense`'));
});

test('a spread prompt asks for the share of each sense', () => {
  const p = buildPrompt({ ...base, senses: [{ g: 'apple' }, { g: 'apology' }], wants: [3, 2] });
  assert.ok(p.includes('1. apple -> write 3 sentences') && p.includes('2. apology -> write 2 sentences'));
});

const fake = (answers) => { const calls = []; setClientForTests({ interactions: { create: async (r) => { calls.push(r); return { output_text: JSON.stringify(answers.shift()), usage: {} }; } } }); return calls; };

test('generate asks for sense only with a sense list and returns the reported number', async () => {
  let calls = fake([{ sentences: [{ ko: '사과해요.', en: 'I apologise.', form: '사과', extra: '', sense: 1 }, { ko: '사과 먹어요.', en: 'I eat an apple.', form: '사과', extra: '', sense: 2 }] }]);
  const out = await generate('사과', 'apology', ['나'], 2, [], null, [], { senses: [{ g: 'apology' }, { g: 'apple' }, { g: 'other' }], variant: true });
  assert.deepEqual(out.map((o) => o.sense), [1, 2]);
  assert.ok(calls[0].response_format.schema.properties.sentences.items.required.includes('sense'));
  calls = fake([{ sentences: [{ ko: '사과해요.', en: 'x', form: '사과', extra: '' }] }]);
  const plain = await generate('사과', 'apology', ['나'], 1, [], null, []);
  assert.ok(!('sense' in plain[0]));
  assert.ok(!calls[0].response_format.schema.properties.sentences.items.properties.sense);
});

test('verifySenses: one batched request for all sentences, unreadable answers are 0', async () => {
  const calls = fake([{ answers: [{ i: 1, sense: 1 }, { i: 2, sense: 2 }, { i: 9, sense: 1 }] }]);
  const v = await verifySenses('사과', [{ g: 'apology' }, { g: 'apple' }], ['사과했어요.', '사과를 먹어요.', '세번째']);
  assert.deepEqual(v, [1, 2, 0]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].input.includes('3. 세번째'));
  assert.deepEqual(await verifySenses('사과', [{ g: 'x' }], []), []);
});

test('variant sentences are rejected when the reported or the verified sense differs', () => {
  assert.equal(variantGate(1, 1), null);
  assert.match(variantGate(2, 1), /reports sense 2/);
  assert.match(variantGate(null, 1), /reports sense none/);
  assert.match(variantGate(1, 2), /check reads sense 2/);
  assert.match(variantGate(1, 0), /check reads sense 0/);
  assert.match(variantGate(1, undefined), /check reads sense none/);
});

test('reportedGloss maps the reported number to a gloss', () => {
  const s = [{ g: 'apple' }, { g: 'apology' }];
  assert.equal(reportedGloss(s, 2), 'apology');
  assert.equal(reportedGloss(s, 0), null);
  assert.equal(reportedGloss(s, 3), null);
  assert.equal(reportedGloss(s, null), null);
});

test('renameTarget moves the target seg and gloss to the variant key', () => {
  const words = { segs: [[0, 3, '사과'], [4, 6, '먹다']], glosses: { 사과: { en: 'apple; apology', hanja: [{ sp: '沙果' }], meanings: [{ g: 'apple' }] }, 먹다: { en: 'to eat' } } };
  renameTarget(words, '사과', '사과#kr1.2', 'apology', ['saying sorry'], [{ sp: '謝過', ch: [] }]);
  assert.deepEqual(words.segs, [[0, 3, '사과#kr1.2'], [4, 6, '먹다']]);
  assert.ok(!words.glosses['사과']);
  assert.deepEqual(words.glosses['사과#kr1.2'], { en: 'apology', base: '사과', hanja: [{ sp: '謝過', ch: [] }], meanings: [{ g: 'apology', d: ['saying sorry'] }] });
  assert.equal(baseOf('사과#kr1.2'), '사과');
});

test('variantWords: only new learning variants become Malmun words', () => {
  const snap = [
    { key: '사과#kr1.2', base: '사과', sense: 'kr1.2', gloss: 'apology', detail: 'saying sorry', status: 'learning' },
    { key: '사과#od1', base: '사과', sense: 'od1', gloss: 'apple', detail: null, status: 'known' },
    { key: '배#kr3.1', base: '배', sense: 'kr3.1', gloss: 'pear', detail: null, status: 'learning' },
  ];
  const w = variantWords(snap, new Set(['배#kr3.1']));
  assert.deepEqual(w, [{ lemma: '사과#kr1.2', english: 'apology', origin: null, deck: 'vocab-api learning', base: '사과', sense: 'kr1.2', sense_gloss: 'apology', sense_detail: 'saying sorry' }]);
  assert.deepEqual(variantWords(undefined, new Set()), []);
});

// ---- usage shares: senses weighted by how the word is really used ----

const sh = (...v) => v.map((share, i) => ({ g: `s${i}`, share }));

test('normaliseShares scales to 100 by the largest remainder and rejects unusable answers', () => {
  assert.deepEqual(normaliseShares([90, 10], 2), [90, 10]);
  assert.deepEqual(normaliseShares([1, 1, 1], 3), [34, 33, 33]);
  assert.deepEqual(normaliseShares([0.9, 0.1], 2), [90, 10]);
  assert.deepEqual(normaliseShares([50, 50, -5, 'x'], 4), [50, 50, 0, 0]);
  assert.equal(normaliseShares([60, 40], 3), null);
  assert.equal(normaliseShares([0, 0], 2), null);
  assert.equal(normaliseShares(null, 2), null);
  for (const raw of [[33, 33, 33], [7, 3, 1, 1], [99, 1]]) assert.equal(normaliseShares(raw, raw.length).reduce((a, b) => a + b), 100);
});

test('coveredSenses drops senses under the minimum share, most common first, and keeps the top one', () => {
  assert.equal(MIN_SHARE, 10);
  assert.deepEqual(coveredSenses(sh(30, 60, 10, 0)).map((s) => s.g), ['s1', 's0', 's2']);
  assert.deepEqual(coveredSenses(sh(9, 91)).map((s) => s.g), ['s1']);
  assert.deepEqual(coveredSenses(sh(50, 50)).map((s) => s.g), ['s0', 's1']); // ties keep the dictionary order
  const plain = [{ g: 'a' }, { g: 'b' }];
  assert.equal(coveredSenses(plain), plain); // no shares yet: every sense, as before
  assert.equal(needsShares({ senses: plain }), true);
  assert.equal(needsShares({ senses: sh(60, 40) }), false);
  assert.equal(needsShares({ senses: [{ g: 'a' }] }), false);
  assert.equal(needsShares({ base: '사과', senses: null }), false);
  assert.equal(hasShares([{ g: 'a', share: 60 }, { g: 'b' }]), false);
});

test('assignSenses with shares: counts follow the shares, each covered sense gets at least 1', () => {
  const s = (...v) => v.map((share, i) => ({ g: `s${i}`, share }));
  assert.deepEqual(assignSenses(s(80, 20), {}, 10), [8, 2]);
  assert.deepEqual(assignSenses(s(70, 20, 10), {}, 10), [7, 2, 1]);
  assert.deepEqual(assignSenses(s(90, 10), {}, 5), [4, 1]); // 4.5/0.5 -> the floor of 1 for the small one
  assert.deepEqual(assignSenses(s(95, 5), {}, 3).map((x) => x > 0), [true, true]);
  assert.deepEqual(assignSenses(s(60, 40), {}, 1), [1, 0]); // fewer sentences than senses: the commonest first
  assert.deepEqual(assignSenses(s(60, 30, 10), {}, 2), [1, 1, 0]);
  assert.deepEqual(assignSenses(s(50, 50), {}, 5), [3, 2]); // rounding: the tie goes to the earlier sense
  assert.deepEqual(assignSenses(s(34, 33, 33), {}, 10), [4, 3, 3]);
  assert.equal(assignSenses(s(80, 20), {}, 0).reduce((a, b) => a + b), 0);
  for (const need of [1, 2, 7, 15, 20]) assert.equal(assignSenses(s(55, 30, 15), { s0: 2 }, need).reduce((a, b) => a + b), need);
});

test('assignSenses with shares tops up what exists towards the shares', () => {
  const s = [{ g: 'a', share: 70 }, { g: 'b', share: 30 }];
  assert.deepEqual(assignSenses(s, { a: 5, b: 5 }, 10), [9, 1]); // 20 in all: a 14, b 6
  assert.deepEqual(assignSenses(s, { a: 10, b: 0 }, 5), [1, 4]); // b has none: it gets most of them until it catches up (15 in all: a 10.5, b 4.5)
  assert.deepEqual(assignSenses(s, { a: 14, b: 0 }, 6), [0, 6]);
  assert.deepEqual(assignSenses(s, { a: 14, b: 6 }, 10), [7, 3]);
  assert.deepEqual(assignSenses(s, { a: 20, b: 6 }, 4).reduce((x, y) => x + y), 4);
});

test('a one-sense prompt (the other senses were dropped) asks for that meaning only', () => {
  const p = buildPrompt({ ...base, senses: [{ g: 'fairy' }], wants: [5] });
  assert.match(p, /ONLY in this meaning/);
  assert.ok(p.includes('1. fairy'));
  assert.ok(!/several meanings/.test(p));
});

test('a spread prompt lists each sense with its wanted count', () => {
  const p = buildPrompt({ ...base, senses: [{ g: 'fairy', share: 90 }, { g: 'restaurant', share: 10 }], wants: [4, 1] });
  assert.ok(p.includes('1. fairy -> write 4 sentences'));
  assert.ok(p.includes('2. restaurant -> write 1 sentence'));
});

test('estimateShares: one request for up to SHARE_BATCH words, normalised, matched by sense number, bad answers left out', async () => {
  const senses = [{ g: 'fairy', d: 'a small magical being' }, { g: 'restaurant' }];
  const e = (...v) => v.map((percent, k) => ({ sense: k + 1, percent }));
  const calls = fake([{ words: [
    { i: 1, why: 'x', senses: e(96, 4) }, { i: 2, why: 'x', senses: [{ sense: 2, percent: 1 }, { sense: 1, percent: 1 }] }, { i: 3, why: 'x', senses: e(50) }, { i: 9, why: 'x', senses: e(50, 50) }] }]);
  const out = await estimateShares([{ lemma: '요정', senses }, { lemma: '시장', senses }, { lemma: '집다', senses }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(out.get('요정'), [96, 4]);
  assert.deepEqual(out.get('시장'), [50, 50]);
  assert.ok(!out.has('집다')); // a sense without a percentage
  assert.ok(calls[0].input.includes('1. 요정') && calls[0].input.includes('2. restaurant') && calls[0].input.includes('3. 집다'));
  assert.ok(calls[0].input.includes('add up to 100'));
  assert.equal(calls[0].generation_config.temperature, 0);
  assert.equal(calls[0].model, SHARES_MODEL);
  assert.equal((await estimateShares([])).size, 0);
});

test('estimateShares splits into several requests only above SHARE_BATCH words', async () => {
  const items = Array.from({ length: SHARE_BATCH + 1 }, (_, i) => ({ lemma: `w${i}`, senses: [{ g: 'a' }, { g: 'b' }] }));
  const calls = fake([{ words: [] }, { words: [{ i: 1, why: 'x', senses: [{ sense: 1, percent: 70 }, { sense: 2, percent: 30 }] }] }]);
  const out = await estimateShares(items);
  assert.equal(calls.length, 2);
  assert.deepEqual([...out.keys()], [`w${SHARE_BATCH}`]);
  assert.ok(calls[0].input.includes(`${SHARE_BATCH}. w${SHARE_BATCH - 1}`));
});

test('estimateShares falls back to the sentence model when the share model is out of quota', async () => {
  const calls = [];
  setClientForTests({ interactions: { create: async (r) => {
    calls.push(r.model);
    if (r.model === SHARES_MODEL) throw Object.assign(new Error('quota'), { status: 429 });
    return { output_text: JSON.stringify({ words: [{ i: 1, why: 'x', senses: [{ sense: 1, percent: 9 }, { sense: 2, percent: 1 }] }] }), usage: {} };
  } } });
  const out = await estimateShares([{ lemma: '요정', senses: [{ g: 'a' }, { g: 'b' }] }]);
  assert.deepEqual(calls, [SHARES_MODEL, MODEL]);
  assert.deepEqual(out.get('요정'), [90, 10]);
});
