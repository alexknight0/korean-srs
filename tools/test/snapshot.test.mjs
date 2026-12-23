// The payload sync-learning sends, and the skipped note (a deleted word must not be re-added by an older snapshot).
import test from 'node:test';
import assert from 'node:assert/strict';
import { wordsBody, skippedNote } from '../snapshot.mjs';

test('wordsBody carries the snapshot time', () => {
  assert.deepEqual(JSON.parse(wordsBody([{ lemma: '삽', english: 'shovel' }], { now: 1_800_000_000_000, learning: [] })),
    { words: [{ lemma: '삽', english: 'shovel' }], snapshot_at: 1_800_000_000_000 });
});

test('wordsBody leaves snapshot_at out when the snapshot has no time (the Worker then skips any deleted word)', () => {
  assert.deepEqual(JSON.parse(wordsBody([{ lemma: 'a', english: 'b' }], {})), { words: [{ lemma: 'a', english: 'b' }] });
  assert.deepEqual(JSON.parse(wordsBody([], undefined)), { words: [] });
});

test('skippedNote shows a count only when something was skipped, never a word', () => {
  assert.equal(skippedNote({ words: 2, skipped: 0 }), '');
  assert.equal(skippedNote({ words: 2 }), '');
  assert.equal(skippedNote({ words: 1, skipped: 3 }), ' (3 skipped: deleted since the snapshot)');
});
