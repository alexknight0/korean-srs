// Word senses: spread assignment, the sense-aware prompt, the two variant gates, variants from the snapshot.
// Fake dictionary shards and a fake Gemini client; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDict, entryShardName, MAX_SPREAD_SENSES } from '../dict.mjs';
import { buildPrompt, generate, verifySenses, setClientForTests } from '../gemini.mjs';
import { assignSenses, variantSenseList, variantGate, reportedGloss, renameTarget, variantWords, sensesFor, joinedEnglish, baseOf } from '../senses.mjs';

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
