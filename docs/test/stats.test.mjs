import { test } from "node:test";
import assert from "node:assert/strict";
import { addArrays, sumKinds, addCounts, dayTotals, addDays, lastDays, futureRange, heatLevel, barScale, fmtDuration, fmtPct, binLabels,
  avgMemory, trueRetention, timeNote, answerButtons, hourlyFor } from "../stats.js";

const day = (d, s, l) => ({ day: d, spelling: s, listening: l });
const kind = (o = {}) => ({ learning: [0, 0], young: [0, 0], mature: [0, 0], relearning: [0, 0], ms: 0, timed: 0, added: 0, ...o });

test("Both adds the kinds", () => {
  assert.deepEqual(addArrays([[1, 2], [3], undefined]), [4, 2]);
  assert.deepEqual(sumKinds({ spelling: [1, 1], listening: [2, 0] }, "both"), [3, 1]);
  assert.deepEqual(sumKinds({ spelling: [1, 1], listening: [2, 0] }, "listening"), [2, 0]);
  assert.deepEqual(addCounts({ spelling: { new: 2, mature: 1 }, listening: { new: 3 } }, "both"), { new: 5, mature: 1 });
  const d = day("2026-01-02", kind({ young: [3, 1], ms: 5000, timed: 4, added: 2 }), kind({ young: [1, 0], learning: [2, 2], ms: 1000, timed: 1 }));
  const t = dayTotals(d, "both");
  assert.deepEqual(t.types.young, [4, 1]);
  assert.equal(t.reviews, 9); assert.equal(t.again, 3); assert.equal(t.ms, 6000); assert.equal(t.timed, 5); assert.equal(t.added, 2);
  assert.equal(dayTotals(d, "spelling").reviews, 4);
});

test("days and ranges", () => {
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
  const ld = lastDays([day("2026-01-02", kind({ young: [1, 0] }), kind())], "2026-01-03", 3, "both");
  assert.deepEqual(ld.map((d) => [d.day, d.reviews]), [["2026-01-01", 0], ["2026-01-02", 1], ["2026-01-03", 0]]);
  const f = futureRange({ spelling: [5, 1, 0], listening: [1, 1] }, "1m", "both");
  assert.equal(f.length, 30); assert.deepEqual(f.slice(0, 4), [6, 2, 0, 0]);
  assert.equal(futureRange({ spelling: [] }, "1y", "both").length, 365);
});

test("heat levels and scales", () => {
  assert.equal(heatLevel(0, 10), 0); assert.equal(heatLevel(1, 10), 1); assert.equal(heatLevel(10, 10), 4); assert.equal(heatLevel(5, 0), 0);
  assert.deepEqual(barScale(0), { max: 1, ticks: [0, 1] });
  const s = barScale(37);
  assert.ok(s.max >= 37 && s.ticks.length <= 6 && s.ticks[0] === 0 && s.ticks.at(-1) === s.max);
  assert.equal(barScale(100).max, 100);
});

test("formatting", () => {
  assert.equal(fmtDuration(0), "0s"); assert.equal(fmtDuration(35000), "35s"); assert.equal(fmtDuration(260000), "4m 20s");
  assert.equal(fmtDuration(3900000), "1h 5m"); assert.equal(fmtDuration(7200000), "2h");
  assert.equal(fmtPct(7, 8), "88%"); assert.equal(fmtPct(0, 0), "–");
  assert.deepEqual(binLabels([1, 2, 4, 8]), ["1", "2-3", "4-7", "8+"]);
  assert.equal(timeNote(null, "Australia/Brisbane"), "Not recorded yet");
  assert.equal(timeNote(Date.UTC(2026, 11, 22, 20), "Australia/Brisbane"), "Not recorded before 2026-12-23");
});

test("memory, retention, buttons, hourly", () => {
  const m = avgMemory({ spelling: { n: 1, difficulty: 2, stability: 10, retrievability: 90 }, listening: { n: 3, difficulty: 6, stability: 20, retrievability: 80 } }, "both");
  assert.deepEqual(m, { n: 4, difficulty: 5, stability: 17.5, retrievability: 82.5 });
  assert.equal(avgMemory({ spelling: { n: 0 } }, "both"), null);
  const tr = trueRetention({ spelling: { week: { young: [3, 1], mature: [5, 0] } }, listening: { week: { young: [1, 1], mature: [0, 0] } } }, "week", "both");
  assert.deepEqual(tr, { young: [4, 2], mature: [5, 0], all: [9, 2] });
  const ab = answerButtons([day("a", kind({ learning: [2, 1] }), kind({ mature: [1, 1] }))], "both");
  assert.deepEqual(ab, { again: 2, good: 3 });
  const h = hourlyFor({ spelling: { reviews: [1, 2], good: [1, 1] }, listening: { reviews: [0, 1], good: [0, 1] } }, "both");
  assert.deepEqual(h, { reviews: [1, 3], good: [1, 2] });
});
