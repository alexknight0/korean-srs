// Learning-word priority in the tools: highest first, the neutral 5 for a word with none, stable among equals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NEUTRAL, byPriority, priorityOf } from '../priority.mjs';

test('priorityOf: 1..10 as given, anything else counts as the neutral 5', () => {
  assert.equal(priorityOf(10), 10);
  assert.equal(priorityOf(1), 1);
  for (const bad of [undefined, null, 0, 11, 7.5, '8', NaN]) assert.equal(priorityOf(bad), NEUTRAL);
});

test('byPriority: highest first, equal priorities keep their order, a missing priority sorts as 5, the input is not changed', () => {
  const words = [{ l: 'a', p: 3 }, { l: 'b', p: 9 }, { l: 'c' }, { l: 'd', p: 9 }, { l: 'e', p: 5 }, { l: 'f', p: 10 }, { l: 'g', p: 1 }];
  const out = byPriority(words, (w) => w.p);
  assert.deepEqual(out.map((w) => w.l), ['f', 'b', 'd', 'c', 'e', 'a', 'g']);
  assert.deepEqual(words.map((w) => w.l), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
});

test('a cap that takes the first N of the ordered list never leaves a priority 8-10 word behind a lower one', () => {
  const words = Array.from({ length: 30 }, (_, i) => ({ l: `w${i}`, p: (i % 10) + 1 })); // three words of every priority
  const taken = byPriority(words, (w) => w.p).slice(0, 9);
  assert.deepEqual(taken.map((w) => w.p), [10, 10, 10, 9, 9, 9, 8, 8, 8]);
});
