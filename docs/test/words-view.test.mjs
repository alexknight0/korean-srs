import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { segmentOf, segmentCounts, normalize, matchWord, searchRank, flatList, filterRows, donutArcs, arcAt, whereText, resetText, wordsFailureNote } from "../words-view.js";

const fx = JSON.parse(readFileSync(new URL("../../shared/words-segments.json", import.meta.url), "utf8"));
const d = fx.data;
const rows = Object.fromEntries(["studying", "next", "waiting", "problems"].flatMap((g) => d[g].map((r) => [r.lemma, r])));

test("segment of every fixture row", () => {
  for (const c of fx.segments) assert.equal(segmentOf(rows[c.lemma], c.group), c.segment, c.lemma);
});
test("segment counts and the flat order", () => {
  assert.deepEqual(segmentCounts(d), fx.counts);
  assert.deepEqual(flatList(d).map((e) => e.row.lemma), fx.flat);
});
test("search and filter cases (a search ignores the chip)", () => {
  for (const c of fx.search) {
    const got = filterRows(d, { segment: c.segment, q: c.q }).map((e) => e.row.lemma);
    if (c.expect === null) assert.equal(got.length, fx.counts.total);
    else assert.deepEqual(got, c.expect, JSON.stringify(c));
  }
});
test("Korean matches with or without spaces, NFC and case do not matter", () => {
  assert.equal(normalize(" 자체 휴강 "), "자체휴강");
  assert.equal(normalize("Hello  World"), "helloworld");
  assert.ok(matchWord(rows["자체 휴강"], "자체휴강") && matchWord(rows["자체 휴강"], "자 체휴 강"));
  assert.ok(!matchWord(rows["학습중"], "자체"));
  assert.ok(matchWord(rows["사과"], "apology"), "a sense gloss finds the base word");
});
test("rank: exact before prefix before substring before english", () => {
  const r = (l, q) => searchRank(rows[l], q);
  assert.equal(r("사과", "사과"), 0);
  assert.equal(r("자체 휴강", "자체"), 1);
  assert.equal(r("자체 휴강", "휴강"), 2);
  assert.equal(r("복습", "review"), 3);
  assert.equal(r("복습", "revi"), 4);
  assert.equal(r("복습", "zzz"), 5);
});
test("donut arcs cover the circle in order and hit-test by angle", () => {
  const arcs = donutArcs([{ seg: "a", n: 3 }, { seg: "b", n: 0 }, { seg: "c", n: 1 }]);
  assert.deepEqual(arcs.map((a) => a.seg), ["a", "c"]);
  assert.ok(Math.abs(arcs[0].end - 1.5 * Math.PI) < 1e-9 && Math.abs(arcs[1].end - 2 * Math.PI) < 1e-9);
  assert.equal(arcAt(arcs, 0.1), "a");
  assert.equal(arcAt(arcs, 1.6 * Math.PI), "c");
  assert.equal(arcAt(arcs, -0.1), "c");
  assert.deepEqual(donutArcs([{ seg: "a", n: 0 }]), []);
});
test("where it is text", () => {
  const helpers = { cardStates: ["New", "Learning", "Review", "Relearning"], dueText: (due) => `due in ${(due - fx.data.now) / 60000} min`, genText: (g) => `gen ${g.stage}` };
  const e = flatList(d).find((x) => x.row.lemma === "대기");
  assert.equal(whereText(e, d.now, helpers), "New (cards not created) · S New, L New · queue position 3 · gen sentences");
  const s = flatList(d).find((x) => x.row.lemma === "학습중");
  assert.equal(whereText(s, d.now, helpers), "Learning · S Learning, L Review · due in 1 min");
});

test("resetText: today, tomorrow, later (viewer's time zone)", () => {
  const now = new Date(2026, 11, 26, 9, 0).getTime();
  assert.equal(resetText(new Date(2026, 11, 26, 10, 0).getTime(), now), "10:00 am");
  assert.equal(resetText(new Date(2026, 11, 26, 23, 5).getTime(), now), "11:05 pm");
  assert.equal(resetText(new Date(2026, 11, 27, 10, 0).getTime(), now), "10:00 am tomorrow");
  assert.match(resetText(new Date(2026, 11, 29, 10, 0).getTime(), now), /^10:00 am Tue,? 29 Dec$/);
});

test("wordsFailureNote: D1's daily limit names the reset time; other failures keep their wording", () => {
  const now = new Date(2026, 11, 26, 9, 0).getTime();
  const d1 = { kind: "server", status: 503, code: "d1_limit", resetsAt: new Date(2026, 11, 26, 10, 0).getTime(), message: "Cloudflare's daily database limit is reached" };
  assert.equal(wordsFailureNote(d1, true, now), "Cloudflare's daily database limit is reached; Malmun works again after 10:00 am. This is the last copy.");
  assert.equal(wordsFailureNote(d1, false, now), "Cloudflare's daily database limit is reached; Malmun works again after 10:00 am.");
  assert.equal(wordsFailureNote({ ...d1, resetsAt: null }, false, now), "Cloudflare's daily database limit is reached; Malmun works again tomorrow.");
  assert.equal(wordsFailureNote({ kind: "network", message: "x" }, true), "Can't reach the server. This is the last copy.");
  assert.equal(wordsFailureNote({ kind: "network", message: "x" }, false), "Can't reach the server. The word list needs a connection.");
  assert.equal(wordsFailureNote({ kind: "server", status: 500, message: "server error" }, true), "server error. This is the last copy.");
});

import { changeArrow, agoText, canRevert, estimateText, evidenceText, mergeChanges } from "../words-view.js";
test("changes: arrow, ago, revert rule, merge", () => {
  assert.equal(changeArrow({ from: "known", to: "learning" }), "known → learning");
  assert.equal(changeArrow({ from: null, to: "known" }), "unknown → known");
  const now = 1_000_000_000_000;
  assert.equal(agoText(now - 20_000, now), "just now");
  assert.equal(agoText(now - 5 * 60_000, now), "5 min ago");
  assert.equal(agoText(now - 3 * 3600_000, now), "3 h ago");
  assert.equal(agoText(now - 2 * 86400_000, now), "2 d ago");
  assert.ok(canRevert({ undoneAt: null, source: "blame" }));
  assert.ok(!canRevert({ undoneAt: 5, source: "blame" }) && !canRevert({ undoneAt: null, source: "revert" }));
  assert.deepEqual(mergeChanges([{ id: 3 }, { id: 2 }], [{ id: 2 }, { id: 1 }]).map((c) => c.id), [3, 2, 1]);
});
test("evidence: estimate and event text", () => {
  assert.equal(estimateText({ estimate: 0.83, source: "card", card: "listening" }), "83% sure you know it (from its listening card)");
  assert.equal(estimateText({ estimate: 0.85, source: "prior", priorVia: "guess" }), "85% sure you know it (from the base list)");
  assert.equal(estimateText({ estimate: 0.97, source: "prior", priorVia: "explicit" }), "97% sure you know it (you marked it known)");
  assert.equal(evidenceText({ outcome: "good" }), "Understood");
  assert.equal(evidenceText({ outcome: "blamed", share: 0.4 }), "Blamed 40%");
  assert.equal(evidenceText({ outcome: "tapped", undone: true }), "You blamed it (undone)");
});
