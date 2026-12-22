// Word spans, gloss and hanja for the popup. Uses fake dictionary shards written to a temp dir and canned
// word segments (the shape lib.wordSegments returns), so Kiwi's model is not needed (lib.js is, as in kiwi-check tests).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDict, dictKey, entryShardName, hanjaShardName } from '../dict.mjs';
import { judge } from '../kiwi-check.mjs';
import { spansOf, withTargetSpan, buildWords, MAX_WORDS_CHARS } from '../segments.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-'));
const put = (kind, name, obj) => { fs.mkdirSync(path.join(dir, kind), { recursive: true }); fs.writeFileSync(path.join(dir, kind, `${name}.json.gz`), zlib.gzipSync(JSON.stringify(obj))); };
const entries = {
  나무: { kr: [{ w: '나무', pos: '명사', level: '초급', origin: '', senses: [{ en: [['tree', 'a plant']] }] }], od: [] },
  선택: { kr: [{ w: '선택', pos: '명사', level: '중급', origin: '選擇', senses: [{ en: [['choice', 'choosing']] }] }], od: [] },
  새: { kr: [], od: [{ w: '새', senses: [{ def: '날짐승', tl: [['영어', 'bird']] }] }] },
};
for (const [key, e] of Object.entries(entries)) {
  const name = entryShardName(key);
  const cur = fs.existsSync(path.join(dir, 'e', `${name}.json.gz`)) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'e', `${name}.json.gz`)))) : {};
  put('e', name, { ...cur, [key]: e });
}
const hanja = { 選: ['선', 'choose, select'], 擇: ['택', 'select, choose, pick out'] };
for (const c of Object.keys(hanja)) {
  const name = hanjaShardName(c);
  const f = path.join(dir, 'h', `${name}.json.gz`);
  put('h', name, { ...(fs.existsSync(f) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(f))) : {}), [c]: hanja[c] });
}
const dict = openDict({ dir, fetchFn: async () => ({ ok: false, status: 404 }) });

const seg = (text, lemma) => (lemma ? { text, lemma, kind: 'word' } : { text });
const SENT = '나무에 새가 앉아 있어요.';
const segments = [seg('나무에', '나무'), seg(' '), seg('새가', '새'), seg(' '), seg('앉아 있어요', '앉다'), seg('.')];

test('dictKey and shard names match korean-dict (FNV-1a % 4096, hex of 3)', () => {
  assert.equal(dictKey('-가^나'), '가나');
  assert.match(entryShardName('나무'), /^[0-9a-f]{3}$/);
  assert.match(hanjaShardName('選'), /^[0-9a-f]{2}$/);
});

test('spansOf: a word with its particle is one span (나무에 -> 나무); spaces, punctuation and names are not words', () => {
  const spans = spansOf(SENT, segments);
  assert.deepEqual(spans, [[0, 3, '나무'], [4, 6, '새'], [7, 13, '앉다']]);
  assert.equal(SENT.slice(0, 3), '나무에');
  assert.deepEqual(spansOf('수지가 와요', [{ text: '수지가', lemma: '수지', kind: 'name' }, { text: ' ' }, seg('와요', '오다')]), [[4, 6, '오다']]);
  assert.throws(() => spansOf('다른 문장', segments), /join back/);
});

test('offsets are UTF-16 code units (an emoji counts 2)', () => {
  const t = '😀 나무에';
  assert.deepEqual(spansOf(t, [seg('😀'), seg(' '), seg('나무에', '나무')]), [[3, 6, '나무']]);
});

test('withTargetSpan: untouched when Kiwi found the target', () => {
  const spans = spansOf(SENT, segments);
  assert.deepEqual(withTargetSpan(SENT, spans, '새', '새').spans, spans);
});

test('withTargetSpan: a word Kiwi splits gets the span of the reported form, extended over its ending', () => {
  const text = '간지나요 정말';
  const spans = spansOf(text, [seg('간', '간'), seg('지나요', '지다'), seg(' '), seg('정말', '정말')]);
  const r = withTargetSpan(text, spans, '간지나다', '간지나');
  assert.equal(r.viaForm, true);
  assert.deepEqual(r.spans, [[0, 4, '간지나다'], [5, 7, '정말']]);
});

test('withTargetSpan: without a form the stem of the target is searched (backfill); an ambiguous stem is not guessed', () => {
  const spans = spansOf('간지나요', [seg('간', '간'), seg('지나요', '지다')]);
  assert.deepEqual(withTargetSpan('간지나요', spans, '간지나다').spans, [[0, 4, '간지나다']]);
  assert.equal(withTargetSpan('간지 간지', [], '간지나다').viaForm, false);
  assert.equal(withTargetSpan('전혀 다른', [], '간지나다').viaForm, false);
});

test('dict: gloss from 기초사전, else 우리말샘 English, else the fallback', async () => {
  assert.equal(await dict.gloss('나무'), 'tree');
  assert.equal(await dict.gloss('새'), 'bird');
  assert.equal(await dict.gloss('없는말', 'fallback'), 'fallback'); // (no shard on the site either: 404 = no entry)
});

test('dict: hanja with per-character reading (aligned to the lemma) and meaning', async () => {
  const h = await dict.hanja('선택');
  assert.deepEqual(h, [{ sp: '選擇', ch: [['選', '선', 'choose, select'], ['擇', '택', 'select, choose, pick out']] }]);
  assert.deepEqual(await dict.hanja('나무'), []); // native word
});

test('dict: a missing local shard is fetched from the site, and a failure is an error', async () => {
  const remote = openDict({ dir: path.join(dir, 'nope'), fetchFn: async (u) => ({ ok: true, arrayBuffer: async () => zlib.gzipSync(JSON.stringify({ [dictKey('나무')]: entries.나무 })) }) });
  assert.equal(await remote.gloss('나무'), 'tree');
  const bad = openDict({ dir: null, fetchFn: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(bad.gloss('나무'), /503/);
});

test('buildWords: segs, glosses and hanja; the target falls back to Malmun english', async () => {
  const { words, viaForm } = await buildWords({ text: SENT, segments, target: '앉다', targetEnglish: 'to sit', dict });
  assert.equal(viaForm, false);
  assert.deepEqual(words.segs, [[0, 3, '나무'], [4, 6, '새'], [7, 13, '앉다']]);
  assert.equal(words.glosses['나무'].en, 'tree');
  assert.equal(words.glosses['앉다'].en, 'to sit');
  assert.equal(words.glosses['나무'].hanja, undefined);
  const w2 = await buildWords({ text: '선택을', segments: [seg('선택을', '선택')], target: '선택', dict });
  assert.equal(w2.words.glosses['선택'].hanja[0].sp, '選擇');
});

test('buildWords stays under the Worker size limit', async () => {
  const fat = { ...dict, gloss: async () => 'x'.repeat(120), hanja: async () => [{ sp: '選擇', ch: Array.from({ length: 8 }, () => ['選', '선', 'm'.repeat(60)]) }] };
  const text = Array.from({ length: 12 }, (_, i) => `단어${i}`).join(' ');
  const segs = text.split(' ').flatMap((t, i) => [...(i ? [seg(' ')] : []), seg(t, t)]);
  const { words } = await buildWords({ text, segments: segs, target: '단어0', dict: fat });
  assert.ok(JSON.stringify(words).length <= MAX_WORDS_CHARS, JSON.stringify(words).length);
});

test('meanings: the dictionary list goes into the gloss; hanja and part of speech come with it', async () => {
  const ms = await dict.meanings('선택');
  assert.equal(ms[0].g, 'choice');
  assert.equal(ms[0].d[0], 'choosing');
  assert.equal(ms[0].h, '選擇');
  assert.ok(ms[0].p, 'part of speech');
  const { words } = await buildWords({ text: SENT, segments, target: '앉다', targetEnglish: 'to sit', dict });
  assert.equal(words.glosses['나무'].meanings[0].g, 'tree');
  assert.equal(words.glosses['앉다'].meanings, undefined, 'a word with no entry has no list');
  assert.deepEqual(await dict.meanings('없는말'), []);
});

test('buildWords trims long meaning lists of the other words to fit the limit', async () => {
  const long = Array.from({ length: 8 }, (_, i) => ({ g: `meaning ${i}`, p: 'n.', d: ['d'.repeat(90), 'e'.repeat(90)] }));
  const fat = { ...dict, meanings: async () => structuredClone(long) };
  const text = Array.from({ length: 14 }, (_, i) => `단어${i}`).join(' ');
  const segs = text.split(' ').flatMap((t, i) => [...(i ? [seg(' ')] : []), seg(t, t)]);
  const { words } = await buildWords({ text, segments: segs, target: '단어0', dict: fat });
  assert.ok(JSON.stringify(words).length <= MAX_WORDS_CHARS, JSON.stringify(words).length);
  assert.equal(words.glosses['단어0'].meanings.length, 8, 'the target keeps its list');
  assert.ok(Object.entries(words.glosses).some(([l, g]) => l !== '단어0' && !g.meanings[0].d), 'the others were shortened first');
  assert.ok(words.glosses['단어0'].meanings[0].d, 'the target keeps its definitions');
});

test('hanjaOf gives the characters of any spelling; buildWords uses the spellings of the meanings', async () => {
  const [one] = await dict.hanjaOf(['選擇'], '선택');
  assert.deepEqual(one.ch.map((c) => c[0]), ['選', '擇']);
  assert.deepEqual(await dict.hanjaOf(['solo'], '솔로'), [], 'a loanword origin has no hanja characters');
  const odd = { ...dict, meanings: async () => [{ g: 'x', h: '選擇' }, { g: 'y', h: 'solo' }, { g: 'z' }], hanja: async () => { throw new Error('not used when meanings exist'); } };
  const { words } = await buildWords({ text: '선택을', segments: [seg('선택을', '선택')], target: '선택', dict: odd });
  assert.deepEqual(words.glosses['선택'].hanja.map((h) => h.sp), ['選擇']);
});

test('phrases: parts merge into the phrase lemma, one span, part meanings when the dictionary lacks the phrase', async () => {
  const { mergePhrase } = await import('../kiwi-check.mjs');
  const { mergePhraseSpans } = await import('../segments.mjs');
  assert.deepEqual(mergePhrase(['학교', '자체', '휴강', '하다'], '자체 휴강', ['자체', '휴강']), ['학교', '자체 휴강', '하다']);
  assert.deepEqual(mergePhrase(['자체', '학교', '휴강'], '자체 휴강', ['자체', '휴강']), ['자체', '학교', '휴강'], 'only consecutive parts');
  assert.deepEqual(mergePhrase(['삽'], '삽', null), ['삽']);
  assert.deepEqual(mergePhraseSpans([[0, 2, '학교'], [4, 6, '자체'], [7, 10, '휴강']], '자체 휴강', ['자체', '휴강']), [[0, 2, '학교'], [4, 10, '자체 휴강']]);
  const text = '나무 새가 있어요';
  const segs2 = [seg('나무', '나무'), seg(' '), seg('새가', '새'), seg(' '), seg('있어요', '있다')];
  const { words } = await buildWords({ text, segments: segs2, target: '나무 새', parts: ['나무', '새'], targetEnglish: 'tree bird', dict });
  assert.deepEqual(words.segs, [[0, 5, '나무 새'], [6, 9, '있다']]);
  assert.equal(words.glosses['나무 새'].en, 'tree bird');
  assert.deepEqual(words.glosses['나무 새'].meanings.map((m) => m.g), ['나무: tree', '새: bird']);
});

test('judge finds a phrase target once its parts are merged', async () => {
  const { mergePhrase } = await import('../kiwi-check.mjs');
  const lemmas = mergePhrase(['학교', '자체', '휴강', '하다'], '자체 휴강', ['자체', '휴강']);
  const v = judge(lemmas, { target: '자체 휴강', known: new Set(['학교', '하다']) });
  assert.equal(v.ok, true, v.reason);
});
