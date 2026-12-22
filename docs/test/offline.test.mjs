// nextSentence (offline.js): a listening card that comes back plays the word's next sentence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextSentence } from '../offline.js';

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
