// Draws a spelling hint such as `_ ㅅ_ _ _` where the shown consonant sits exactly where it sits in the real syllable.
// A Hangul syllable block places its initial consonant by the vowel (beside a vertical vowel, above a horizontal one,
// top left of a mixed one) and by whether there is a final, so a lone jamo character cannot be placed. Instead the
// whole syllable is drawn in the page font and everything except the initial's corner is cleared. Where to cut is read
// from the drawn pixels (the emptiest column or row near the usual place), so it follows whatever font the device uses.
// The same algorithm is implemented again in the Android app (ui/HintGlyph.kt), so keep them identical.

const VERTICAL = "ㅏㅐㅑㅒㅓㅔㅕㅖㅣ";
const HORIZONTAL = "ㅗㅛㅜㅠㅡ";
const VOWELS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";

/** "v" (beside the initial), "h" (below it) or "m" (both: ㅘ ㅙ ㅚ ㅝ ㅞ ㅟ ㅢ), or null when `ch` is not a Hangul syllable. */
export function vowelClass(ch) {
  const c = ch.codePointAt(0) - 0xac00;
  if (!(c >= 0 && c < 11172)) return null;
  const v = VOWELS[Math.floor((c % 588) / 28)];
  return VERTICAL.includes(v) ? "v" : HORIZONTAL.includes(v) ? "h" : "m";
}

export const hasFinal = (ch) => (ch.codePointAt(0) - 0xac00) % 28 !== 0;

// Where each cut is looked for, as fractions of the extent being cut. The cut goes through the emptiest line in the window.
const FINAL_ROWS = [0.5, 0.8], SIDE_COLS = [0.3, 0.8], BELOW_ROWS = [0.3, 0.75];

/** Index after the emptiest line in [lo, hi) of `counts` (ink per line): the middle of the first run of that minimum (or of the last run of nearly empty lines with `last`). */
function emptiest(counts, from, to, [lo, hi], last = false) {
  const a = Math.max(from, Math.floor(from + (to - from) * lo)), b = Math.min(to, Math.ceil(from + (to - from) * hi));
  let min = Infinity;
  for (let i = a; i < b; i++) min = Math.min(min, counts[i]);
  // With `last`, the last empty run wins (the gap above a final consonant, not one higher up); a line with at most 2 inked pixels counts as empty.
  const limit = last ? Math.max(min, 2) : min;
  let s = last ? b - 1 : a;
  if (last) { while (counts[s] > limit) s--; } else { while (counts[s] !== min) s++; }
  let e = s;
  if (last) { while (s - 1 >= a && counts[s - 1] <= limit) s--; } else { while (e + 1 < b && counts[e + 1] === min) e++; }
  return Math.floor((s + e) / 2) + 1; // first line that is cut away
}

/** Top row of the last horizontal bar (a row nearly as wide as the widest one) in rows [from, to): the bar of ㅗ ㅜ ㅡ. Consonants
 *  may touch it, so the emptiest row cannot be relied on; whatever of the vowel pokes above it (the stub of ㅗ) is handled by
 *  initialMask. Falls back to the emptiest row. */
function barTop(counts, from, to) {
  let max = 0;
  for (let i = from; i < to; i++) max = Math.max(max, counts[i]);
  let top = -1;
  for (let i = to - 1; i >= from; i--) {
    if (counts[i] >= max * 0.9) top = i; else if (top >= 0) break;
  }
  return top > from ? top : emptiest(counts, from, to, BELOW_ROWS);
}

/** Top row of the band holding the widest row of all: for ㅗ ㅜ ㅡ (and ㅛ ㅠ) that is the vowel's bar, whatever consonant is above it and
 *  whatever final is below (a final cannot be found by looking for an empty row when the stub of ㅜ touches it). */
function widestBarTop(counts, from, to) {
  let at = from;
  for (let i = from; i < to; i++) if (counts[i] > counts[at]) at = i;
  while (at - 1 >= from && counts[at - 1] >= counts[at] * 0.9) at--;
  return at;
}

/** First column of the first vowel stem (a column inked nearly the whole height `zone`) at or after the window, or -1. A stem is where
 *  the vowel starts even when the small stroke beside it (the tick of ㅓ ㅔ) overlaps the consonant's columns so that no column is empty. */
function stemLeft(counts, from, to, zone, [lo]) {
  for (let i = Math.floor(from + (to - from) * lo); i < to; i++) if (counts[i] >= zone * 0.9) return i;
  return -1;
}

/** Where to cut a drawn syllable so that only its initial consonant is left. `ink(x, y)` says whether a pixel is inked, `w`×`h` is
 *  the bitmap. Returns `{ x, y }`: keep pixels with column < x and row < y (Infinity = no cut in that direction). */
export function initialCut(ink, w, h, cls, final) {
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) return { x: Infinity, y: Infinity, box: { x0: 0, x1: 0, y0: 0, y1: 0 } };
  x1++; y1++;
  const rowInk = (xa, xb) => { const r = new Array(h).fill(0); for (let y = y0; y < y1; y++) for (let x = xa; x < xb; x++) if (ink(x, y)) r[y]++; return r; };
  const colInk = (ya, yb) => { const c = new Array(w).fill(0); for (let x = x0; x < x1; x++) for (let y = ya; y < yb; y++) if (ink(x, y)) c[x]++; return c; };
  let x = x1, y = y1;
  if (cls === "h") return { x: Infinity, y: widestBarTop(rowInk(x0, x1), y0, y1), box: { x0, x1, y0, y1 } };
  if (final) y = emptiest(rowInk(x0, x1), y0, y1, FINAL_ROWS, true);
  if (cls !== "h") {
    const cols = colInk(y0, y), stem = stemLeft(cols, x0, x1, y - y0, SIDE_COLS);
    x = stem >= 0 ? stem : emptiest(cols, x0, x1, SIDE_COLS);
  }
  if (cls !== "v") y = barTop(rowInk(x0, x), y0, y);
  return { x: cls === "h" ? Infinity : x, y: cls === "v" && !final ? Infinity : y, box: { x0, x1, y0, y1 } };
}

const INK = 60;

/** Which pixels of a drawn syllable (`alpha`, w×h bytes) belong to the initial consonant: 1 = keep. The cut (initialCut) says roughly
 *  where the initial ends, but a vowel's small stroke (the tick of ㅓ, the stub of ㅗ) can poke across it, so a connected piece of ink
 *  is kept only when most of it lies inside the cut; a piece cut in two is judged as a whole. Faint edge pixels follow the ink they touch. */
export function initialMask(alpha, w, h, cls, final) {
  const cut = initialCut((x, y) => alpha[y * w + x] > INK, w, h, cls, final);
  const inside = (x, y) => x < cut.x && y < cut.y;
  const label = new Int32Array(w * h).fill(-1), total = [], inn = [], bb = [];
  for (let i = 0; i < w * h; i++) {
    if (alpha[i] <= INK || label[i] >= 0) continue;
    const id = total.length; total.push(0); inn.push(0); bb.push([w, -1, h, -1]);
    const stack = [i]; label[i] = id;
    while (stack.length) {
      const j = stack.pop(), x = j % w, y = (j - x) / w;
      total[id]++; if (inside(x, y)) inn[id]++;
      const b = bb[id]; b[0] = Math.min(b[0], x); b[1] = Math.max(b[1], x); b[2] = Math.min(b[2], y); b[3] = Math.max(b[3], y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const k = ny * w + nx;
        if (alpha[k] > INK && label[k] < 0) { label[k] = id; stack.push(k); }
      }
    }
  }
  // A piece that touches its vowel (ㄱ above the bar of ㅜ) is mostly outside too, but then it is the bulk of what is inside.
  const insideAll = inn.reduce((a, b) => a + b, 0);
  const keepId = total.map((t, id) => inn[id] * 2 > t || inn[id] * 3 > insideAll);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (alpha[i] === 0 || !inside(x, y)) continue;
    let id = label[i];
    for (let dy = -1; id < 0 && dy <= 1; dy++) for (let dx = -1; id < 0 && dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < w && ny < h) id = label[ny * w + nx];
    }
    if (id >= 0 && keepId[id]) mask[i] = 1;
  }
  // The little tick that ㅓ ㅔ ㅕ ㅖ put against their first stem can touch the consonant's columns. A short run of ink that ends at
  // the stem is the tick (or the tick plus a wall of the consonant), so the tick's length is taken off the stem's side in every row.
  if (cls !== "h" && cut.x < Infinity) {
    const bw = cut.box.x1 - cut.box.x0, maxRun = bw * 0.3, tickLen = Math.round(bw * 0.2);
    for (let y = 0; y < Math.min(h, cut.y); y++) {
      if (alpha[y * w + cut.x] <= INK || alpha[y * w + cut.x - 1] <= INK) continue;
      let x = cut.x - 1;
      while (x > 0 && alpha[y * w + x - 1] > INK) x--;
      if (cut.x - x <= maxRun) for (let k = Math.max(0, Math.max(x, cut.x - tickLen) - 1); k < cut.x; k++) mask[y * w + k] = 0;
    }
  }
  return mask;
}

/** Parses a hint into slots: `{ blank: true }`, `{ glyph }` (initial only, the whole syllable to cut) or `{ text }` (shown whole).
 *  An initial slot without its syllable (an old Worker) falls back to the jamo as text. */
export function hintSlots(hint) {
  const initials = hint.initials ?? [], glyphs = hint.glyphs ?? [];
  return String(hint.pattern).split(" ").map((tok, i) => {
    if (tok === "_") return { blank: true };
    const k = initials.indexOf(i);
    return k >= 0 && glyphs[k] && vowelClass(glyphs[k]) ? { glyph: glyphs[k], jamo: tok.slice(0, -1) } : { text: tok };
  });
}

/** Draws the initial consonant of syllable `ch` into `ctx` at (x, baseline) with the font and fill already set on `ctx`.
 *  `scratch` is a canvas of the same scale used to draw the whole syllable first. */
export function drawInitial(ctx, scratch, ch, x, baseline, size, dpr, color) {
  const w = Math.ceil(size * 1.6 * dpr), h = Math.ceil(size * 1.6 * dpr);
  scratch.width = w; scratch.height = h;
  const s = scratch.getContext("2d", { willReadFrequently: true });
  s.scale(dpr, dpr);
  s.font = ctx.font; s.fillStyle = "#000"; s.textBaseline = "alphabetic";
  const ox = size * 0.3, oy = size * 1.2;
  s.fillText(ch, ox, oy);
  const px = s.getImageData(0, 0, w, h).data;
  const alpha = new Uint8Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = px[i * 4 + 3];
  const mask = initialMask(alpha, w, h, vowelClass(ch), hasFinal(ch));
  const out = s.createImageData(w, h);
  for (let i = 0; i < mask.length; i++) if (mask[i]) out.data[i * 4 + 3] = alpha[i];
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.putImageData(out, 0, 0);
  // Pixels are kept (not re-rendered), so the consonant is the very one the whole syllable has; only the colour is applied.
  s.globalCompositeOperation = "source-in"; s.fillStyle = color; s.fillRect(0, 0, w, h);
  ctx.drawImage(scratch, 0, 0, w, h, x - ox, baseline - oy, w / dpr, h / dpr);
}

/** Renders `hint` ({ pattern, initials?, glyphs? }) into a new canvas. Slots are one syllable wide, so the slot count is the
 *  syllable count. The canvas is a picture only: the pattern is its aria-label, the syllable itself is never text in the page. */
export function hintCanvas(hint, size, color, family) {
  const dpr = window.devicePixelRatio || 1;
  const slots = hintSlots(hint);
  const cell = size * 1.05, gap = size * 0.3, height = Math.ceil(size * 1.5), baseline = size * 1.2;
  const c = document.createElement("canvas");
  const width = Math.ceil(slots.length * cell + (slots.length - 1) * gap);
  c.width = Math.ceil(width * dpr); c.height = Math.ceil(height * dpr);
  c.style.width = `${width}px`; c.style.height = `${height}px`;
  const ctx = c.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.font = `${size}px ${family}`; ctx.fillStyle = color; ctx.textBaseline = "alphabetic"; ctx.textAlign = "center";
  const scratch = document.createElement("canvas");
  slots.forEach((s, i) => {
    const x = i * (cell + gap);
    if (s.blank) ctx.fillRect(x + cell * 0.12, baseline + size * 0.06, cell * 0.76, Math.max(2, size * 0.07));
    else if (s.glyph) drawInitial(ctx, scratch, s.glyph, x + (cell - size) / 2, baseline, size, dpr, color);
    else ctx.fillText(s.text, x + cell / 2, baseline);
  });
  return c;
}
