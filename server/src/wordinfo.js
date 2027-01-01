// GET /words/:lemma/info: what the word popup shows for a word, looked up by lemma (the per-sentence word data of a listening
// card has the same shape). Order: the glosses of the newest active sentence made for this lemma; else the korean-dict data shard
// (public static data on GitHub Pages, DICT_URL). Also the word's state and priority (one vocab_cache row) and its variants.
// Only indexed single-row reads on D1 (never loadVocab, which reads the whole table).

import { stateOf } from "./vocab.js";
import { baseOf, glossMatches, isVariantKey } from "./words.js";

const DEFAULT_DICT_URL = "https://alexknight0.github.io/korean-dict/data/";
const ENTRY_SHARDS = 4096, MAX_MEANINGS = 8, MAX_DEFS = 2, MAX_GLOSS = 120, SHARD_CACHE = 20;

/** FNV-1a over UTF-16 code units, as tools/dict.mjs (which copies data.js and build.py of korean-dict). */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}
export const dictKey = (s) => s.normalize("NFC").replace(/[\s^-]/g, "");
export const entryShardName = (key) => (fnv1a(key) % ENTRY_SHARDS).toString(16).padStart(3, "0");

const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** The meanings of a korean-dict entry: each sense of each 국어 homonym that has an English gloss, as {g, p?, d?, h?}
 *  (g = its first English word, p = part of speech, d = its English definition, h = the origin: hanja or loanword source). */
export function dictMeanings(entry) {
  const out = [];
  for (const h of entry?.kr ?? []) {
    for (const s of h.senses ?? []) {
      const [gloss, def] = Array.isArray(s.en?.[0]) ? s.en[0] : [];
      if (!gloss) continue;
      const g = cut(String(gloss).trim(), MAX_GLOSS);
      if (out.some((m) => m.g === g)) continue;
      out.push({ g, ...(h.pos ? { p: h.pos } : {}), ...(def ? { d: [cut(String(def).trim(), 400)].slice(0, MAX_DEFS) } : {}), ...(h.origin ? { h: h.origin } : {}) });
      if (out.length >= MAX_MEANINGS) return out;
    }
  }
  return out;
}

const shards = new Map(); // per isolate: shard name -> entries object (a few, oldest dropped)

async function shard(env, name) {
  if (shards.has(name)) return shards.get(name);
  let data = {};
  try {
    const res = await fetch(`${env.DICT_URL || DEFAULT_DICT_URL}e/${name}.json.gz`);
    if (res.status === 404) data = {};
    else if (!res.ok) return {}; // (not cached: try again next time)
    else {
      const buf = new Uint8Array(await res.arrayBuffer());
      const text = buf[0] === 0x1f && buf[1] === 0x8b
        ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text() : new TextDecoder().decode(buf);
      data = JSON.parse(text);
    }
  } catch (err) { console.error(`dictionary shard ${name} failed`, err); return {}; }
  if (shards.size >= SHARD_CACHE) shards.delete(shards.keys().next().value);
  shards.set(name, data);
  return data;
}

async function dictEntry(env, word) {
  const key = dictKey(word);
  return key ? (await shard(env, entryShardName(key)))[key] ?? null : null;
}

/** -> {lemma, base, found, source, en, hanja, meanings:[{g,p?,d?,h?,variant?}], state, priority, priority_source, variants} */
export async function wordInfo(env, lemma) {
  const db = env.DB;
  const variantKey = isVariantKey(lemma);
  const base = baseOf(lemma);
  const [cached, sent, varRows] = await Promise.all([
    db.prepare("SELECT status, via, priority, priority_source FROM vocab_cache WHERE lemma = ?1").bind(lemma).first(),
    db.prepare("SELECT words FROM sentences WHERE lemma = ?1 AND status = 'active' AND words IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(lemma).first(),
    db.prepare(`SELECT v.key, v.sense, v.gloss, v.detail, v.pos, v.status, v.custom, c.priority, c.priority_source FROM variant_cache v
      LEFT JOIN vocab_cache c ON c.lemma = v.key WHERE v.base = ?1 ORDER BY v.key`).bind(base).all(),
  ]);
  const variants = varRows.results.map((v) => ({ key: v.key, sense: v.sense, gloss: v.gloss, status: v.status, custom: v.custom === 1,
    priority: v.status === "learning" ? v.priority ?? null : null, priority_source: v.status === "learning" ? v.priority_source ?? null : null }));
  let en = "", hanja = [], meanings = [], source = null;
  if (sent) {
    let g = null;
    try { g = JSON.parse(sent.words)?.glosses?.[base] ?? null; } catch { /* a broken row: fall through to the dictionary */ }
    if (g) { en = g.en ?? ""; hanja = g.hanja ?? []; meanings = g.meanings ?? []; source = "sentence"; }
  }
  if (!source) {
    const entry = await dictEntry(env, base);
    const m = dictMeanings(entry);
    if (m.length) {
      meanings = m; source = "dictionary";
      en = [...new Set(m.map((x) => x.g))].slice(0, 3).join("; ");
    }
  }
  if (variantKey) {
    // A meaning's own popup: the one meaning it is (its gloss and details), not the whole list.
    const own = variants.find((v) => v.key === lemma);
    const row = varRows.results.find((v) => v.key === lemma);
    if (own && row) meanings = [{ g: row.gloss, ...(row.pos ? { p: row.pos } : {}), ...(row.detail ? { d: [row.detail] } : {}) }];
  }
  // Which meaning is already a variant (a learning one wins over a stopped one).
  meanings = meanings.map((m) => {
    const hits = variants.filter((v) => (variantKey ? v.key === lemma : glossMatches(m.g, v.gloss)));
    const v = hits.find((x) => x.status === "learning") ?? hits[0];
    return v ? { ...m, variant: { key: v.key, sense: v.sense, status: v.status, priority: v.priority, priority_source: v.priority_source } } : m;
  });
  const state = stateOf(cached ?? undefined);
  const learning = state === "learning" && Number.isInteger(cached?.priority);
  return { lemma, base: variantKey ? base : null, found: meanings.length > 0 || !!en || !!cached, source, en, hanja, meanings, state,
    priority: learning ? cached.priority : null, priority_source: learning ? cached.priority_source ?? null : null, variants };
}
