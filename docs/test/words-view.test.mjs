import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { segmentOf, segmentCounts, normalize, matchWord, searchRank, flatList, filterRows, donutArcs, arcAt, whereText, resetText, wordsFailureNote, priorityOf, hasPriorities, PRIORITY_BANDS } from "../words-view.js";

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

// ---- learning priority (learn_priority: 1..10 or null, from the Worker)
const withPrio = (prios) => {
  const copy = JSON.parse(JSON.stringify(d));
  for (const g of ["studying", "next", "waiting", "problems"]) for (const r of copy[g]) if (r.lemma in prios) r.learn_priority = prios[r.lemma];
  return copy;
};
test("priorities: an answer without any hides the feature; non-integers are none", () => {
  assert.equal(hasPriorities(d), false);
  assert.equal(priorityOf({ learn_priority: 7 }), 7);
  assert.equal(priorityOf({ learn_priority: null }), null);
  assert.equal(priorityOf({}), null);
  assert.equal(hasPriorities(withPrio({ 사과: 3 })), true);
});
test("priorities: sort puts the highest first, none last, ties keep the list order", () => {
  const p = withPrio({ 사과: 9, 복습: 9, 학습중: 2 });
  const plain = filterRows(p, {}).map((e) => e.row.lemma);
  const sorted = filterRows(p, { sort: "priority" }).map((e) => e.row.lemma);
  assert.deepEqual(sorted.slice(0, 3), plain.filter((l) => l === "사과" || l === "복습").concat("학습중"));
  assert.equal(sorted.length, plain.length);
  assert.deepEqual(filterRows(p, {}).map((e) => e.row.lemma), plain, "no sort = today's order");
});
test("priorities: bands filter, rows with none are in no band, a search ignores band and sort", () => {
  const p = withPrio({ 사과: 10, 복습: 8, 학습중: 5, "자체 휴강": 1 });
  const band = (b) => filterRows(p, { band: b }).map((e) => e.row.lemma).sort();
  assert.deepEqual(band("high"), ["복습", "사과"].sort());
  assert.deepEqual(band("mid"), ["학습중"]);
  assert.deepEqual(band("low"), ["자체 휴강"]);
  assert.equal(PRIORITY_BANDS.length, 3);
  assert.deepEqual(filterRows(p, { q: "학습", band: "high", sort: "priority" }).map((e) => e.row.lemma), filterRows(p, { q: "학습" }).map((e) => e.row.lemma));
});

import { popupData, glossMatches, variantFor, meaningAction, senseRows, learningLabel, learnMessage, stopConfirmText } from "../words-view.js";

test("popupData: route data wins, the sentence data is the fallback, priority only while learning", () => {
  const remote = { en: "info", hanja: [{ sp: "情報" }], meanings: [{ g: "a" }, { g: "b" }], state: "learning", priority: 7, priority_source: "user" };
  const local = { en: "local", meanings: [{ g: "only local" }], state: "learning" };
  const both = popupData(local, remote);
  assert.deepEqual([both.en, both.meanings.length, both.priority, both.priority_source, both.remote], ["info", 2, 7, "user", true]);
  const off = popupData(local, null);
  assert.deepEqual([off.meanings.map((m) => m.g), off.priority, off.remote], [["only local"], null, false]);
  assert.equal(popupData({ state: "known" }, remote).priority, null);
  assert.equal(popupData(null, null).state, "unknown");
  assert.equal(popupData(null, { ...remote, state: "known" }).state, "known");
});

test("glossMatches is the Worker's rule (case-insensitive, or one is a ;-part of the other)", () => {
  assert.ok(glossMatches("Apple", "apple") && glossMatches("pocket; money", "pocket") && glossMatches("pocket", "pocket; money"));
  assert.ok(!glossMatches("pocket", "pock") && !glossMatches("", "") && !glossMatches("to eat", "eat"));
});

test("variantFor: a learning variant beats a stopped one", () => {
  const vs = [{ key: "a#1", gloss: "news", status: "unknown" }, { key: "a#2", gloss: "News", status: "learning" }];
  assert.equal(variantFor("news", vs).key, "a#2");
  assert.equal(variantFor("news", vs.slice(0, 1)).key, "a#1");
  assert.equal(variantFor("other", vs), null);
});

test("meaningAction: learn, learning, or hidden (offline, a separate meaning's own popup)", () => {
  const learning = { g: "pocket", variant: { key: "인포#kr1.1", status: "learning", priority: 7, priority_source: "user" } };
  assert.deepEqual(meaningAction({ g: "news" }, "인포", true), { kind: "learn" });
  assert.deepEqual(meaningAction(learning, "인포", true), { kind: "learning", key: "인포#kr1.1", priority: 7, source: "user" });
  assert.deepEqual(meaningAction({ g: "old", variant: { key: "x#1", status: "unknown" } }, "인포", true), { kind: "learn" });
  assert.equal(meaningAction({ g: "news" }, "인포", false).kind, "hidden");
  assert.equal(meaningAction(learning, "인포#kr1.1", true).kind, "hidden");
});

test("senseRows and the labels", () => {
  const vs = [{ key: "사과#c1", gloss: "apology", status: "learning", priority: 6, priority_source: "auto" }];
  const rows = senseRows(["apple", "apology"], vs, true);
  assert.deepEqual(rows.map((r) => r.action.kind), ["learn", "learning"]);
  assert.ok(senseRows(["apple"], vs, false).every((r) => r.action.kind === "hidden"));
  assert.equal(learningLabel(6), "Learning · Priority 6"); assert.equal(learningLabel(null), "Learning");
  assert.ok(learnMessage("done").includes("next sync") && learnMessage("failed").includes("nothing changed") && learnMessage("offline").includes("online"));
  assert.equal(learnMessage(undefined), ""); assert.equal(learnMessage("busy"), "");
  assert.ok(stopConfirmText("news").includes("“news”") && stopConfirmText("news").includes("kept"));
});
