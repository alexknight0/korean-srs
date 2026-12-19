// Kiwi checker tests. The lemma lists are real Kiwi output (checked with `node kiwi-check.mjs 문장`);
// the lemmasOf cases need the Kiwi model at KIWI_ROOT (default ~/projects/netflix-dual-subs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { lemmasOf, checkSentence, judge, cutForm, judgeWithForm } from '../kiwi-check.mjs';

const known = new Set(['나', '땅', '집', '있다']);

test('lemmasOf reads dictionary forms, counted tags only', async () => {
  assert.deepEqual(await lemmasOf('나는 삽으로 땅을 파요'), ['나', '삽', '땅', '파다']);
  assert.deepEqual(await lemmasOf('저는 공부하고 있어요'), ['저', '공부하다']); // 하다 verb kept whole, 고 있다 is grammar
  assert.deepEqual(await lemmasOf('여름에는 집이 불붙을 수도 있어요'), ['여름', '집', '불붙다', '수', '있다']);
});

test('accepts a sentence of known words plus the target', async () => {
  const r = await checkSentence({ text: '집에 삽이 있어요', target: '삽', known });
  assert.equal(r.ok, true);
  assert.deepEqual(r.lemmas, ['집', '삽', '있다']);
  assert.deepEqual(r.disallowed, []);
  assert.equal(r.extra, null);
});

test('rejects a sentence with a second unknown word', async () => {
  const r = await checkSentence({ text: '나는 삽으로 땅을 파요', target: '삽', known });
  assert.equal(r.ok, false);
  assert.deepEqual(r.disallowed, ['파다']);
  assert.match(r.reason, /not known: 파다/);
});

test('rejects when the target is absent', async () => {
  const r = await checkSentence({ text: '나는 땅이 있어요', target: '삽', known });
  assert.equal(r.ok, false);
  assert.match(r.reason, /target 삽 not found/);
});

test('accepts an extra word only when it is listed', async () => {
  const text = '나는 삽으로 땅을 파요';
  const without = await checkSentence({ text, target: '삽', known, extras: [] });
  assert.equal(without.ok, false);
  const wrong = await checkSentence({ text, target: '삽', known, extras: ['심다'] });
  assert.equal(wrong.ok, false);
  const listed = await checkSentence({ text, target: '삽', known, extras: ['파다'] });
  assert.equal(listed.ok, true);
  assert.equal(listed.extra, '파다');
});

test('ignored words count as allowed', async () => {
  const r = await checkSentence({ text: '나는 삽으로 땅을 파요', target: '삽', known, ignored: new Set(['파다']) });
  assert.equal(r.ok, true);
});

test('judge: at most one extra, target exactly once', () => {
  const k = new Set(['나']);
  assert.equal(judge(['나', '삽', '파다', '심다'], { target: '삽', known: k, extras: ['파다', '심다'] }).ok, false);
  assert.match(judge(['삽', '삽', '나'], { target: '삽', known: k }).reason, /2 times/);
  assert.equal(judge(['나', '삽', '파다'], { target: '삽', known: k, extras: ['파다'] }).ok, true);
});

// Words Kiwi does not know (slang): the generator reports the target's form, it is cut out and the rest is checked.
test('cutForm accepts only a form that occurs once and starts like the target', () => {
  assert.equal(cutForm('그 청바지가 정말 간지나요.', '간지나', '간지나다'), '그 청바지가 정말  요.');
  assert.equal(cutForm('그 청바지가 정말 간지나요.', '', '간지나다'), null);
  assert.equal(cutForm('그 청바지가 정말 간지나요.', '멋져', '간지나다'), null, 'a different word is not accepted');
  assert.equal(cutForm('그 청바지가 정말 예뻐요.', '간지나', '간지나다'), null, 'a form that is not in the text');
  assert.equal(cutForm('간지나 간지나요', '간지나', '간지나다'), null, 'twice in the text');
  assert.equal(cutForm('날씨가 추워요', '추워', '춥다'), '날씨가  요', 'irregular verbs share the first syllable sound');
});

test('judgeWithForm falls back to the cut text only when Kiwi misses the target', async () => {
  const slang = new Set(['그', '청바지', '정말', '스타일']);
  const text = '그 청바지가 정말 간지나요.';
  const full = await lemmasOf(text);
  const cut = await lemmasOf(cutForm(text, '간지나', '간지나다'));
  const ok = judgeWithForm(full, cut, { target: '간지나다', known: slang });
  assert.equal(ok.ok, true);
  assert.equal(ok.viaForm, true);
  assert.deepEqual(ok.lemmas, ['간지나다', '그', '청바지', '정말']);
  // every other word is still checked
  const bad = judgeWithForm(full, cut, { target: '간지나다', known: new Set(['그', '정말']) });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /not known: 청바지/);
  // no form reported: still rejected as before
  assert.equal(judgeWithForm(full, null, { target: '간지나다', known: slang }).ok, false);
  // Kiwi finds the target itself: the normal strict path is used
  const direct = judgeWithForm(['나', '삽', '땅'], null, { target: '삽', known: new Set(['나', '땅']) });
  assert.equal(direct.ok, true);
  assert.equal(direct.viaForm, undefined);
});
