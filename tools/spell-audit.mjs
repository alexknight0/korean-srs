#!/usr/bin/env node
// Read-only audit of what spelling prompts show: for every learning word, how many meanings the stored English lists (BEFORE) and
// how many the prompt now shows (AFTER, server/src/spellprompt.js), with the hint and the rivals considered. Sends GET requests only
// (/admin/pool and /admin/vocab-snapshot of KOREAN_SRS_URL, default the real Worker); never writes anything.
//   node tools/spell-audit.mjs
import { pathToFileURL } from 'node:url';
import { openDict } from './dict.mjs';
import { findRivals } from './rivals.mjs';
import { workerToken } from './env.mjs';
import { meaningTerms, splitMeanings } from '../server/src/meanings.js';
import { spellingPrompt } from '../server/src/spellprompt.js';
import { hashString } from '../server/src/hints.js';

const DEFAULT_URL = 'https://korean-srs.alexknight0.workers.dev';
const get = async (base, token, p) => {
  const res = await fetch(`${base}${p}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET ${p} -> ${res.status}`);
  return res.json();
};

const patternOf = (hint) => (hint ? hint.pattern : '(none)');
const shownCount = (english) => splitMeanings(english.replace(/\s*\(not [^)]*\)$/, '')).length;

/** -> the report as an array of lines. `dict`: openDict(...) result. */
export async function audit({ base = process.env.KOREAN_SRS_URL || DEFAULT_URL, token = workerToken(), dict = openDict() } = {}) {
  const [pool, snap] = await Promise.all([get(base, token, '/admin/pool'), get(base, token, '/admin/vocab-snapshot')]);
  const liked = new Set([...snap.learning, ...(snap.known ?? []), ...pool.words.map((w) => w.lemma)]);
  const inPool = pool.words.filter((w) => w.status === 'learning' || w.status === 'known');
  const rows = [];
  for (const w of pool.words.filter((x) => x.status === 'learning' && !x.base && !x.lemma.includes('#') && !x.lemma.includes(':'))) {
    const terms = meaningTerms(w.english, w.senses, { variant: false });
    const rivals = await findRivals({ lemma: w.lemma, terms, dict, liked }); // (computed here, as malmun-sync would store them)
    const p = spellingPrompt({ id: w.lemma, lemma: w.lemma, english: w.english, senses: w.senses, base: w.base, rivals }, inPool, hashString(`${w.lemma}#0`), {});
    const considered = p.rivals.map((k) => {
      const hit = rivals.r.find((r) => r.k === k);
      return `${k}${hit ? ` (${hit.t.map((i) => terms[i]).join('/')})` : ' (pool)'}`;
    });
    rows.push({ lemma: w.lemma, before: terms.length, after: shownCount(p.english), prompt: p.english, hint: patternOf(p.hint), considered, unresolved: p.unresolved });
  }
  const line = (r) => `${r.lemma} | ${r.prompt} | ${r.hint} | ${r.considered.join(', ') || '-'}`;
  const out = [];
  out.push(`learning non-variant words: ${rows.length}`);
  out.push(`cards with more than 2 meanings BEFORE: ${rows.filter((r) => r.before > 2).length}`);
  out.push(`cards with more than 2 meanings AFTER: ${rows.filter((r) => r.after > 2).length}`);
  out.push(`cards with a 3rd meaning shown as a last resort: ${rows.filter((r) => r.after > 2 && r.before > 2).length}`);
  out.push('', 'sample: lemma | prompt | hint pattern | rivals considered (overlapping term)');
  const sample = [...rows.filter((r) => r.lemma === '해석'), ...[...rows.filter((r) => r.lemma !== '해석')].sort((a, b) => b.considered.length - a.considered.length).slice(0, 9)];
  for (const r of sample) out.push(line(r));
  out.push('', `unresolved (a rival the hint cannot separate): ${rows.filter((r) => r.unresolved).length}`);
  for (const r of rows.filter((x) => x.unresolved)) out.push(line(r));
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const l of await audit()) console.log(l);
}
