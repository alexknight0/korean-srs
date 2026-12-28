// split-fix.js: the logic of the "Fix word split" dialog (same rules as the Worker's split.js and Android's SplitEdit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chunksOf, SplitEdit, editsFor } from '../split-fix.js';

const KO = '발 밑에 고르다.';

test('chunks are space-delimited runs with edge punctuation stripped', () => {
  assert.deepEqual(chunksOf(KO), [{ start: 0, end: 1, core: '발' }, { start: 2, end: 4, core: '밑에' }, { start: 5, end: 8, core: '고르다' }]);
  assert.deepEqual(chunksOf('"안녕!" ... 좋아.').map((c) => c.core), ['안녕', '좋아']);
});

test('the initial split follows the segs; toggling joins 발 + 밑 into one word named 발밑', () => {
  const ko = '발밑에 고르다';
  const segs = [[0, 1, '발'], [1, 2, '밑'], [2, 3, '에'], [4, 7, '고르다']];
  const e = editsFor(ko, segs).find((x) => x.chunk.core === '발밑에');
  assert.deepEqual(e.runs().map((r) => [r.a, r.b, r.lemma, r.edited]), [[0, 1, '발', false], [1, 2, '밑', false], [2, 3, '에', false]]);
  assert.equal(e.dirty, false);
  e.toggle(0);
  assert.equal(e.isJoined(0), true);
  assert.deepEqual(e.runs().map((r) => [r.a, r.b, r.lemma, r.edited]), [[0, 2, '발밑', true], [2, 3, '에', false]]);
  assert.deepEqual(e.toSegs(), [[0, 2, '발밑'], [2, 3, '에']], 'offsets are in the sentence, the particle is kept');
  assert.equal(e.dirty, true);
  e.setLemma(e.runs()[0], '발밑');
  e.setLemma(e.runs()[0], '발바닥');
  assert.deepEqual(e.toSegs()[0], [0, 2, '발바닥']);
  assert.equal(e.problem(), null);
});

test('offsets are moved by the chunk start; words of other chunks are not part of the fix', () => {
  const ko = '나는 발밑을 봐';
  const e = editsFor(ko, [[0, 2, '나'], [3, 4, '발'], [4, 5, '밑'], [5, 6, '을'], [7, 8, '보다']]).find((x) => x.chunk.core === '발밑을');
  assert.equal(e.chunk.start, 3);
  e.toggle(0);
  assert.deepEqual(e.toSegs(), [[3, 5, '발밑'], [5, 6, '을']]);
});

test('reset goes back to the original split and drops typed words; problems are reported', () => {
  const e = new SplitEdit({ start: 0, end: 3, core: '발밑에' }, [[0, 1, '발'], [1, 2, '밑'], [2, 3, '에']]);
  e.toggle(0); e.toggle(1);
  e.setLemma(e.runs()[0], 'x');
  e.reset();
  assert.equal(e.dirty, false);
  assert.deepEqual(e.runs().map((r) => r.lemma), ['발', '밑', '에']);
  e.toggle(0); e.toggle(1);
  e.setLemma(e.runs()[0], '');
  assert.equal(e.problem(), 'Keep at least one word.');
  e.setLemma(e.runs()[0], 'a b');
  assert.match(e.problem(), /without spaces/);
  e.setLemma(e.runs()[0], 'x'.repeat(41));
  assert.match(e.problem(), /1 to 40/);
});

test('a word that is cut keeps its own text as the default, an untouched non-word makes no word', () => {
  const e = new SplitEdit({ start: 0, end: 4, core: '고르다요' }, [[0, 3, '고르다']]);
  assert.deepEqual(e.runs().map((r) => [r.a, r.b, r.lemma]), [[0, 3, '고르다'], [3, 4, '']]);
  e.toggle(0); // split 고 | 르다 inside the word
  assert.deepEqual(e.runs().map((r) => [r.lemma, r.edited]), [['고', true], ['르다', true], ['', false]]);
  assert.deepEqual(e.toSegs().map((g) => g[2]), ['고', '르다']);
});
