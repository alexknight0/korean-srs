// Dictionary rivals: found in a tiny fake korean-dict (en/ and e/ shards in a temp dir, a fake lib; no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDict } from '../dict.mjs';
import { fakeDictDir } from './fake-dict.mjs';
import { findRivals } from '../rivals.mjs';
import { meaningTerms } from '../../server/src/meanings.js';

const dict = openDict({ dir: fakeDictDir(), fetchFn: async () => ({ status: 404 }), lib: {} });

test('englishRows skips 우리말샘-only rows; a missing shard is []; level reads krdict', async () => {
  assert.deepEqual((await dict.englishRows('analysis')).map((r) => r.key), ['분석', '정밀검사', '해석']);
  assert.deepEqual(await dict.englishRows('zzzzzz'), []);
  assert.equal(await dict.level('분석'), 2);
  assert.equal(await dict.level('정밀검사'), 3);
  assert.equal(await dict.level('없는말'), 0);
});

test('해석 [interpretation, analysis]: 분석 found via analysis; 우리말샘-only and implausible 고급 words left out', async () => {
  const terms = meaningTerms('interpretation; comprehension; explanation', [{ g: 'interpretation; comprehension; explanation' }, { g: 'interpretation; analysis' }]);
  assert.deepEqual(terms.slice(0, 2), ['interpretation', 'analysis']);
  const r = await findRivals({ lemma: '해석', terms, dict, liked: new Set() });
  assert.equal(r.for, terms.join('|'));
  assert.deepEqual(r.r, [{ k: '분석', t: [1] }]); // (not itself, not 해부학적분석 (우리말샘), not 정밀검사 (고급, unknown), not 통역 (고급))
  const liked = await findRivals({ lemma: '해석', terms, dict, liked: new Set(['정밀검사', '통역']) });
  assert.deepEqual(liked.r.map((x) => x.k), ['통역', '정밀검사', '분석'], 'words Alex knows come first and are always plausible');
});

test('a key overlapping several terms lists every term index; limit caps the list', async () => {
  const r = await findRivals({ lemma: '해석', terms: ['analysis', 'analysis of data'], dict, liked: new Set(['정밀검사', '분석']) });
  assert.deepEqual(r.r.find((x) => x.k === '분석').t, [0, 1]);
  assert.equal(r.r[0].k, '분석', 'more overlapping terms first');
  assert.equal((await findRivals({ lemma: '해석', terms: ['analysis'], dict, liked: new Set(['정밀검사', '분석']), limit: 1 })).r.length, 1);
});

test('staleness string is the joined terms', async () => {
  assert.equal((await findRivals({ lemma: '삽', terms: ['shovel', 'spade'], dict })).for, 'shovel|spade');
});
