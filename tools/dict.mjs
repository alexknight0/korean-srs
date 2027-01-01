// Dictionary lookups for the word popup: an English gloss and the hanja of a lemma, read from the korean-dict
// site's data (see the korean-dict skill). DICT_DATA is a local copy of its data/ (default ~/projects/korean-dict/data);
// when a shard is not there it is fetched from the published site. Clients never fetch dictionary data: the result
// goes into the sentence's `words`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { getLib } from './kiwi-check.mjs';

export const DICT_DATA = process.env.DICT_DATA || path.join(os.homedir(), 'projects/korean-dict/data');
export const DICT_URL = 'https://alexknight0.github.io/korean-dict/data/';
const ENTRY_SHARDS = 4096, HANJA_SHARDS = 32;
const MAX_MEANINGS = 8, MAX_DEFS = 2, MAX_DEF = 400, MAX_MEANING_SPELLINGS = 4;
export { MAX_MEANING_SPELLINGS };
export const MAX_SPREAD_SENSES = 4;
const EN_STOPWORDS = new Set('a an the of to in on at by for from with and or as be is are was it its one\'s someone something somebody sb sth'.split(' '));
const LEVELS = { 초급: 1, 중급: 2, 고급: 3 };
const HAN = /\p{Script=Han}/u;
const MAX_HANJA_SPELLINGS = 2, MAX_HANJA_CHARS = 8, MAX_MEANING = 60, MAX_GLOSS = 120;

/** FNV-1a over UTF-16 code units, as data.js and build.py of korean-dict. */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}
export const dictKey = (s) => s.normalize('NFC').replace(/[\s^\-]/g, '');
export const entryShardName = (key) => (fnv1a(key) % ENTRY_SHARDS).toString(16).padStart(3, '0');
export const hanjaShardName = (c) => (c.codePointAt(0) % HANJA_SHARDS).toString(16).padStart(2, '0');

/** `dir`: local data directory or null; `fetchFn`: injectable for tests. Shards are cached in memory. */
export function openDict({ dir = DICT_DATA, fetchFn = fetch, lib = getLib() } = {}) {
  const cache = new Map();
  async function shard(kind, name) {
    const id = `${kind}/${name}`;
    if (!cache.has(id)) {
      cache.set(id, (async () => {
        const file = dir && path.join(dir, `${id}.json.gz`);
        if (file && fs.existsSync(file)) return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
        const res = await fetchFn(`${DICT_URL}${id}.json.gz`);
        if (res.status === 404) return {}; // no such shard: the word has no entry
        if (!res.ok) throw new Error(`dictionary shard ${id}: HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        return JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8'));
      })());
    }
    return cache.get(id);
  }
  const lookup = async (lemma) => { const key = dictKey(lemma); return (await shard('e', entryShardName(key)))[key] ?? null; };

  /** English gloss of a lemma: the first sense of each 기초사전 homonym (up to 3; lib.dictEntries drops romanised
   *  and empty glosses), joined with "; "; else 우리말샘's English; else `fallback` (e.g. Malmun's own english
   *  of the target); else "". */
  async function gloss(lemma, fallback = '') {
    const { main } = lib.dictEntries(await lookup(lemma), { word: lemma });
    const parts = [];
    for (const h of main) {
      const en = h.senses.find((s) => s.en)?.en;
      if (en && !parts.includes(en)) parts.push(en);
    }
    const en = parts.slice(0, 3).join('; ') || fallback;
    return en.length > MAX_GLOSS ? `${en.slice(0, MAX_GLOSS - 1)}…` : en;
  }

  /** Hanja spellings of a lemma (max 2), each with its characters: [{sp, ch: [[char, reading, meaning], ...]}].
   *  Only spellings of the homonyms whose meaning the gloss shows count (not every 우리말샘 homonym: 나무 is not 南無);
   *  when the gloss comes from 우리말샘 alone, all spellings of the entry do. The reading is the syllable of the lemma when the spelling lines up with it, else every reading of the character. */
  async function hanja(lemma) {
    const entry = await lookup(lemma);
    const { main } = lib.dictEntries(entry, { word: lemma });
    const shown = new Set(main.filter((h) => h.senses.some((s) => s.en)).slice(0, 3).map((h) => h.word));
    const own = (entry?.kr ?? []).filter((e) => shown.has(e.w)).flatMap((e) => lib.hanjaSpellings({ kr: [e] }, lemma));
    return hanjaOf([...new Set(shown.size ? own : lib.hanjaSpellings(entry, lemma))].slice(0, MAX_HANJA_SPELLINGS), lemma);
  }

  /** The characters of the given hanja spellings: [{sp, ch: [[char, reading, meaning], ...]}] (spellings with no hanja
   *  character are left out). The reading is the syllable of the lemma when the spelling lines up with it. Used for the
   *  spellings of a word's meanings (`meanings[].h`), which the popup shows inside each meaning. */
  async function hanjaOf(spellings, lemma) {
    const out = [];
    let left = MAX_HANJA_CHARS;
    for (const sp of spellings) {
      const chars = Array.from(sp), syl = Array.from(lemma), aligned = chars.length === syl.length;
      const ch = [];
      for (const [i, c] of chars.entries()) {
        if (!HAN.test(c) || left <= 0) continue;
        const [readings = '', meaning = ''] = (await shard('h', hanjaShardName(c)).catch(() => ({})))[c] ?? [];
        ch.push([c, aligned ? syl[i] : readings, meaning.length > MAX_MEANING ? `${meaning.slice(0, MAX_MEANING - 1)}…` : meaning]);
        left--;
      }
      if (ch.length) out.push({ sp, ch });
    }
    return out;
  }

  /** Every English meaning of a lemma as a flat list, like the Smarter Subtitles popup (lib.meaningList): a gloss, its
   *  part of speech, the English definitions and the homonym's hanja spelling (or the origin of a loanword).
   *  `pos`: the dictionary parts of speech Kiwi read the word as (lib.posForTag), which come first.
   *  -> [{ g: gloss, p?: 'n.', d?: [definition, ...], h?: '可視' }], at most MAX_MEANINGS. A meaning with no English
   *  word uses its description as the gloss. */
  async function meanings(lemma, { pos = [] } = {}) {
    const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
    const out = [];
    for (const r of lib.meaningList(await lookup(lemma), { pos, word: lemma })) {
      const heading = r.gloss || r.defs[0] || '';
      if (!heading) continue;
      const defs = (r.gloss ? r.defs : r.defs.slice(1)).slice(0, MAX_DEFS).map((d) => cut(d, MAX_DEF));
      out.push({ g: cut(heading, MAX_GLOSS), ...(r.pos ? { p: r.pos } : {}), ...(defs.length ? { d: defs } : {}), ...(r.hanja ? { h: r.hanja } : {}) });
      if (out.length >= MAX_MEANINGS) break;
    }
    return out;
  }
  /** The senses a dictionary-derived word spreads its sentences over (plan D3): the rows of lib.meaningList that have a
   *  real English gloss (not the description fallback), one per gloss, dictionary order (commoner homonyms first), at
   *  most MAX_SPREAD_SENSES. Fewer than 2 -> [] (a single-sense word is not spread). -> [{ g, d? }] */
  async function spreadSenses(lemma) {
    const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
    const out = [];
    for (const r of lib.meaningList(await lookup(lemma), { word: lemma })) {
      if (!r.gloss) continue;
      const g = cut(r.gloss, MAX_GLOSS);
      if (out.some((o) => o.g === g)) continue;
      out.push({ g, ...(r.defs[0] ? { d: cut(r.defs[0], 300) } : {}) });
      if (out.length >= MAX_SPREAD_SENSES) break;
    }
    return out.length >= 2 ? out : [];
  }
  /** English -> Korean, as korean-dict data.js english(): the rows [english part, key, display] of the shard en/<first 3 letters of the
   *  longest content token of `term`> (a missing shard -> []), 기초사전 rows only (a 4th element marks 우리말샘), best first.
   *  -> [{ en, key }]. Used to find other words a prompt's meaning could also mean (tools/rivals.mjs). */
  async function englishRows(term) {
    const tokens = (String(term).toLowerCase().match(/[a-z]+/g) || []).filter((t) => t.length >= 2 && !EN_STOPWORDS.has(t));
    if (!tokens.length) return [];
    const longest = tokens.reduce((a, b) => (b.length > a.length ? b : a));
    const rows = await shard('en', longest.slice(0, 3)).catch(() => []);
    return (Array.isArray(rows) ? rows : []).filter((r) => !r[3]).map((r) => ({ en: r[0], key: r[1] }));
  }
  /** Learner level of a dictionary key: 1 초급, 2 중급, 3 고급, 0 none (the lowest level over its entries). */
  async function level(key) {
    const lv = ((await lookup(key))?.kr ?? []).map((e) => LEVELS[e.level] ?? 0).filter(Boolean);
    return lv.length ? Math.min(...lv) : 0;
  }
  return { lookup, gloss, hanja, hanjaOf, meanings, spreadSenses, englishRows, level, posForTag: (tag) => lib.posForTag(tag) };
}
