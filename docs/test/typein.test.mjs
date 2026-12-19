import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalize, grade, diff } from "../typein.js";

const cases = JSON.parse(readFileSync(new URL("../../shared/typein-cases.json", import.meta.url), "utf8"));

test("normalize", () => {
  for (const c of cases.normalize) assert.equal(normalize(c.input), c.expected, JSON.stringify(c.input));
});

test("grade and diff match the shared cases", () => {
  for (const c of cases.cases) {
    assert.equal(grade(c.input, c.answer), c.grade, `grade ${JSON.stringify(c.input)}`);
    assert.deepEqual(diff(c.input, c.answer), c.ops, `diff ${JSON.stringify(c.input)} vs ${c.answer}`);
  }
});
