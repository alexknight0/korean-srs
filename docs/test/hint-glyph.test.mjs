import test from "node:test";
import assert from "node:assert/strict";
import { vowelClass, hasFinal, hintSlots, initialMask } from "../hint-glyph.js";

test("vowel class and final", () => {
  assert.deepEqual(["삽", "소", "과", "시", "서", "A"].map(vowelClass), ["v", "h", "m", "v", "v", null]);
  assert.deepEqual(["삽", "사"].map(hasFinal), [true, false]);
});

test("hint slots: blank, initial with its syllable, whole syllable; an old Worker without glyphs falls back to text", () => {
  assert.deepEqual(hintSlots({ pattern: "_ ㅅ_ 가", initials: [1], glyphs: ["삽"] }), [{ blank: true }, { glyph: "삽", jamo: "ㅅ" }, { text: "가" }]);
  assert.deepEqual(hintSlots({ pattern: "ㅅ_ _", initials: [0] }), [{ text: "ㅅ_" }, { blank: true }]);
});

// A fake vertical-vowel syllable: a consonant block on the left, a tall stem on the right, a one-pixel tick poking from the stem.
test("only the consonant of a vertical-vowel syllable is kept", () => {
  const w = 40, h = 40, a = new Uint8Array(w * h);
  const rect = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) a[y * w + x] = 255; };
  rect(4, 8, 18, 30); rect(28, 4, 33, 36); rect(33, 18, 37, 21);
  const m = initialMask(a, w, h, "v", false);
  assert.equal(m[20 * w + 10], 1);
  assert.equal(m[20 * w + 30], 0);
  assert.equal(m[19 * w + 35], 0);
});

// shared/hint-glyph-fixtures.json is also run by the Android HintGlyphTest, so both copies of the cut agree.
import { readFileSync } from "node:fs";
const fixtures = JSON.parse(readFileSync(new URL("../../shared/hint-glyph-fixtures.json", import.meta.url), "utf8"));
for (const f of fixtures.cases) {
  test(`shared fixture: ${f.name}`, () => {
    const a = new Uint8Array(f.w * f.h);
    for (const [x0, y0, x1, y1] of f.rects) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) a[y * f.w + x] = 255;
    const m = initialMask(a, f.w, f.h, f.cls, f.final);
    for (const [x, y] of f.kept) assert.equal(m[y * f.w + x], 1, `kept ${x},${y}`);
    for (const [x, y] of f.removed) assert.equal(m[y * f.w + x], 0, `removed ${x},${y}`);
  });
}
