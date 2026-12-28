// Split fixes: a corrected split of one space-delimited chunk of a sentence (발 + 밑 -> 발밑), kept per chunk text so it
// applies to every sentence that contains the chunk. Pure logic (no D1). Offsets are UTF-16 offsets, b exclusive.

import { HttpError } from "./http.js";

/** Same punctuation as tools/segments.mjs: stripped from both ends of a chunk. */
const PUNCT = /[\s.,!?'"~…·:;()“”‘’]/;
const SPACE = /\s/;
export const MAX_FIX_SEGS = 20;
export const MAX_LEMMA = 40;

/** The chunk of `ko` (a run without whitespace, edge punctuation stripped) that contains [a, b): { start, end, core } with
 *  core = ko.slice(start, end); null when [a, b) is not inside one run or the run has no text left after stripping. */
export function chunkAt(ko, a, b) {
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > ko.length) return null;
  let s = a;
  while (s > 0 && !SPACE.test(ko[s - 1])) s--;
  let e = a;
  while (e < ko.length && !SPACE.test(ko[e])) e++;
  if (b > e) return null; // crosses whitespace
  while (s < e && PUNCT.test(ko[s])) s++;
  while (e > s && PUNCT.test(ko[e - 1])) e--;
  return e > s ? { start: s, end: e, core: ko.slice(s, e) } : null;
}

const bad = (msg) => new HttpError(400, msg);

/** Checks the segs of a fix for `ko` ([[a, b, lemma], ...], sorted, not overlapping, all inside one chunk). Returns
 *  { start, end, core, rel } (rel = segs with offsets relative to the chunk start); throws an HttpError 400 otherwise. */
export function validateFix(ko, segs) {
  if (!Array.isArray(segs) || !segs.length) throw bad("segs must be a non-empty list");
  if (segs.length > MAX_FIX_SEGS) throw bad(`segs may hold at most ${MAX_FIX_SEGS} entries`);
  let prev = 0;
  for (const g of segs) {
    if (!Array.isArray(g) || g.length !== 3 || !Number.isInteger(g[0]) || !Number.isInteger(g[1]) || typeof g[2] !== "string") throw bad("segs entries must be [start, end, lemma]");
    if (g[0] < 0 || g[1] <= g[0] || g[1] > ko.length) throw bad("segs offsets must lie inside the sentence");
    if (!g[2] || g[2].length > MAX_LEMMA || /\s/.test(g[2])) throw bad(`a lemma must be 1 to ${MAX_LEMMA} characters without spaces`);
    if (g[0] < prev) throw bad("segs must be sorted and must not overlap");
    prev = g[1];
  }
  const chunk = chunkAt(ko, segs[0][0], segs[segs.length - 1][1]);
  if (!chunk || segs[0][0] < chunk.start || segs[segs.length - 1][1] > chunk.end) throw bad("segs must lie inside one space-delimited chunk of the sentence");
  return { ...chunk, rel: segs.map(([a, b, l]) => [a - chunk.start, b - chunk.start, l]) };
}

/** The chunks of `ko`: [{ start, end, core }] (runs without whitespace, edge punctuation stripped, empty ones left out). */
export function chunksOf(ko) {
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(ko))) {
    const c = chunkAt(ko, m.index, m.index + m[0].length);
    if (c) out.push(c);
  }
  return out;
}

/** The segs of a sentence with the fixes applied. fixes: Map(chunk core -> [[a, b, lemma], ...] relative to the chunk start).
 *  For every chunk of `ko` with a fix, the sentence's own segs overlapping the chunk are dropped and the fix's segs (moved to
 *  the chunk's place) take over; a fix whose segs do not fit inside the chunk is ignored. Result sorted by start. */
export function applyFixes(ko, segs, fixes) {
  if (!fixes?.size || typeof ko !== "string") return segs;
  let out = segs;
  for (const c of chunksOf(ko)) {
    const fix = fixes.get(c.core);
    if (!fix || !fixFits(fix, c.end - c.start)) continue;
    out = out.filter((g) => g[1] <= c.start || g[0] >= c.end);
    for (const [a, b, l] of fix) out.push([a + c.start, b + c.start, l]);
  }
  return out === segs ? segs : out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function fixFits(fix, len) {
  if (!Array.isArray(fix) || !fix.length) return false;
  let prev = 0;
  for (const g of fix) {
    if (!Array.isArray(g) || g.length !== 3 || !Number.isInteger(g[0]) || !Number.isInteger(g[1]) || typeof g[2] !== "string" || !g[2]) return false;
    if (g[0] < prev || g[1] <= g[0] || g[1] > len) return false;
    prev = g[1];
  }
  return true;
}
