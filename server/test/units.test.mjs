import test from "node:test";
import assert from "node:assert/strict";
import { replay, preview, sortEvents } from "../src/fsrs.js";
import { confusable, hintFor, isUnambiguous, seededRng, glossTokens } from "../src/hints.js";
import { decide } from "../src/known.js";
import { validateForServe, pick, checkShape, checkWords } from "../src/sentences.js";
import { stateOf } from "../src/vocab.js";
import { wordsPrompt } from "../src/store.js";
import { buildQueue, dayKey, nextDayStart, dayStart } from "../src/queue.js";
import { DEFAULTS } from "../src/settings.js";

const S = DEFAULTS;
const ev = (id, at, rating = 3, extra = {}) => ({ id, at, rating, kind: "review", received_at: at, ...extra });
const undo = (id, at, undoes) => ({ id, at, kind: "undo", undoes, received_at: at });
const T0 = Date.UTC(2026, 0, 5, 0, 0, 0);
const MIN = 60_000, DAY = 86_400_000;

test("learning steps: Good on new -> 10 min, Again -> 1 min", () => {
  const p = preview({ fsrs_json: null }, T0, S);
  assert.equal(p.good.due - T0, 10 * MIN);
  assert.equal(p.again.due - T0, 1 * MIN);
  const r = replay([ev("a", T0, 1)], S);
  assert.equal(r.due - T0, MIN);
  assert.equal(r.state, 1);
});

test("replay is independent of arrival order and duplicates are the caller's business", () => {
  const evs = [ev("a", T0), ev("b", T0 + 11 * MIN), ev("c", T0 + 2 * DAY), ev("d", T0 + 9 * DAY, 1)];
  const inOrder = replay(evs, S);
  const shuffled = replay([evs[3], evs[1], evs[0], evs[2]], S);
  assert.equal(JSON.stringify(shuffled.fsrs_json), JSON.stringify(inOrder.fsrs_json));
  assert.equal(inOrder.lapses, 1);
  // ties on `at` break by received_at then id, deterministically
  const tie = [ev("x", T0, 3, { received_at: 5 }), ev("w", T0, 1, { received_at: 9 })];
  assert.equal(sortEvents(tie)[0].id, "x");
});

test("multi-step undo: 3 reviews, 3 undos -> back to new", () => {
  const evs = [ev("a", T0), ev("b", T0 + 11 * MIN), ev("c", T0 + 2 * DAY)];
  const undos = [undo("u3", T0 + 3 * DAY, "c"), undo("u2", T0 + 3 * DAY + 1, "b"), undo("u1", T0 + 3 * DAY + 2, "a")];
  const one = replay([...evs, undos[0]], S);
  assert.equal(one.reps, 2);
  const none = replay([...evs, ...undos], S);
  assert.equal(none.state, 0);
  assert.equal(none.introduced, false);
  assert.equal(none.fsrs_json, null);
  assert.equal(none.first_review_at, null);
});

test("offline undo: an undo that arrives before its target still cancels it; undo of an undo is ignored", () => {
  const u = undo("u", T0 + 5, "a");
  assert.equal(replay([u], S).introduced, false);
  assert.equal(replay([u, ev("a", T0)], S).introduced, false);
  const uu = undo("uu", T0 + 9, "u"); // rejected: cancels nothing, so 'a' stays cancelled by u
  assert.equal(replay([ev("a", T0), u, uu], S).introduced, false);
});

test("passive events count for scheduling but never introduce a card", () => {
  const passive = { id: "p", at: T0, kind: "passive", rating: 3, received_at: T0 };
  const r = replay([passive], S);
  assert.equal(r.first_review_at, null);
});

test("confusable glosses", () => {
  assert.ok(confusable("shovel", "to dig (a hole)") === false);
  assert.ok(confusable("to choose", "choose / pick"));
  assert.ok(confusable("big, large", "large"));
  assert.ok(!confusable("apple", "banana"));
  assert.ok(confusable("to walk", "walking"));
  assert.ok(glossTokens("to be happy; glad").has("happy"));
});

test("hint example: _ 삽 _", () => {
  // rivals share the first and last syllable with the word, so only the middle one tells them apart
  const h = hintFor("가삽나", ["가곡나", "가나다"], () => 0.5);
  assert.deepEqual(h.shown, [1]);
  assert.equal(h.pattern, "_ 삽 _");
});

test("hint property: shown syllables never match any confusable word at every shown position", () => {
  const rng = seededRng(42);
  const syl = ["가", "나", "다", "라", "마"];
  const rw = (n) => Array.from({ length: n }, () => syl[Math.floor(rng() * syl.length)]).join("");
  for (let t = 0; t < 2000; t++) {
    const word = rw(1 + Math.floor(rng() * 4));
    const others = Array.from({ length: Math.floor(rng() * 6) }, () => rw(1 + Math.floor(rng() * 4))).filter((o) => o !== word);
    const h = hintFor(word, others, rng);
    if (!others.length) { assert.equal(h, null); continue; }
    const fullyShown = h.shown.length === [...word].length;
    // An unavoidable ambiguity (a confusable word that is a prefix-compatible superset) can only happen when
    // every syllable is shown and still some rival matches at all of them.
    if (!isUnambiguous(word, others, h.shown)) {
      assert.ok(fullyShown, `${word} vs ${others} shown ${h.shown}`);
      assert.ok(others.some((o) => [...o].length >= [...word].length && [...word].every((c, i) => o[i] === c)));
    }
    // shorter confusables never conflict at an index they do not have
    assert.equal(h.pattern.split(" ").length, [...word].length);
  }
});

test("hint is stable for a seed", () => {
  const a = hintFor("가나다", ["가라다", "마나다"], seededRng(7));
  const b = hintFor("가나다", ["가라다", "마나다"], seededRng(7));
  assert.deepEqual(a, b);
});

test("known/learning hysteresis", () => {
  const cards = (s, l, si = true, li = true) => ({ spelling: { introduced: si, stability: s }, listening: { introduced: li, stability: l } });
  assert.equal(decide(cards(21, 25), "learning", S), "known");
  assert.equal(decide(cards(21, 20.9), "learning", S), null);
  assert.equal(decide(cards(17, 17), "known", S), null, "between 14 and 21 a known word stays known");
  assert.equal(decide(cards(17, 17), "learning", S), null, "between 14 and 21 a learning word stays learning");
  assert.equal(decide(cards(30, 13.9), "known", S), "learning");
  assert.equal(decide(cards(30, 30), "ignored", S), null);
  assert.equal(decide(cards(30, 0, true, false), "learning", S), null, "never promote with only one card introduced");
  assert.equal(decide(cards(5, 0, true, false), "unknown", S), "learning");
  assert.equal(decide(cards(0, 0, false, false), "unknown", S), null);
  assert.equal(decide(cards(5, 0, true, false), "known", S), null, "no demotion until both cards exist");
});

test("sentence validation, extras and shape", () => {
  const known = new Set(["a", "b"]);
  const s = { id: "1", lemma: "t", lemmas: ["t", "a", "b"], extras: [] };
  assert.ok(validateForServe(s, known));
  assert.ok(!validateForServe({ ...s, lemmas: ["t", "a", "x"] }, known));
  assert.ok(validateForServe({ ...s, lemmas: ["t", "a", "x"], extras: ["x"] }, known));
  assert.equal(checkShape({ lemma: "t", ko: "k", en: "e", lemmas: ["t"], extras: ["x", "y"] }) !== null, true);
  assert.equal(checkShape({ lemma: "t", ko: "k", en: "e", lemmas: ["a"] }) !== null, true);
  assert.equal(checkShape({ lemma: "t", ko: "k", en: "e", lemmas: ["t", "a"], extras: ["a"] }), null);
});

test("pick: no repeat until the pool is exhausted, then a new cycle, never the same twice in a row", () => {
  const known = new Set(["a"]);
  const cands = ["s1", "s2", "s3"].map((id) => ({ id, lemma: "t", lemmas: ["t", "a"], extras: [] }));
  const seen = new Set();
  let last = null;
  const order = [];
  for (let i = 0; i < 3; i++) { const p = pick(cands, known, seen, last, Math.random); assert.equal(p.newCycle, false); seen.add(p.sentence.id); last = p.sentence.id; order.push(last); }
  assert.equal(new Set(order).size, 3);
  const p = pick(cands, known, seen, last, Math.random);
  assert.equal(p.newCycle, true);
  assert.notEqual(p.sentence.id, last);
  assert.equal(pick([{ ...cands[0], lemmas: ["t", "zz"] }], known, new Set(), null), null);
});

test("app day boundaries (04:00 Brisbane)", () => {
  const t = Date.UTC(2026, 0, 5, 17, 59, 0); // 03:59 Jan 6 in Brisbane (UTC+10) -> still Jan 5
  assert.equal(dayKey(t, S), "2026-01-05");
  assert.equal(dayKey(t + 2 * MIN, S), "2026-01-06");
  assert.equal(Math.abs(nextDayStart(t, S) - (t + MIN)) <= 1000, true);
  assert.equal(Math.abs(dayStart(t + 2 * MIN, S) - (t + MIN)) <= 1000, true);
});

test("queue: new limit, extra-new, burying, sentences", () => {
  const now = Date.UTC(2026, 0, 5, 6, 0, 0);
  const mk = (lemma, kind, o = {}) => ({ id: `${lemma}:${kind}`, lemma, kind, state: 0, due: null, first_review_at: null, word_state: "new", order: 0, ...o });
  const words = Array.from({ length: 12 }, (_, i) => `w${i}`);
  const cards = words.flatMap((w, i) => [mk(w, "spelling", { order: i }), mk(w, "listening", { order: i })]);
  const base = { cards, now, settings: S, reviewedToday: new Map(), introducedToday: 0, hasSentence: () => true };
  let q = buildQueue(base);
  assert.equal(q.fresh.length, 10);
  assert.ok(q.fresh.every((c) => c.kind === "spelling"), "new words start with spelling only");
  q = buildQueue({ ...base, extraNew: 10 });
  assert.equal(q.fresh.length, 12);
  q = buildQueue({ ...base, introducedToday: 8 });
  assert.equal(q.fresh.length, 2);

  // spelling introduced today -> its listening card is buried today; yesterday's spelling lets listening start
  const st = (o) => ({ state: 2, due: now - 1000, ...o });
  const c2 = [mk("a", "spelling", st({})), mk("a", "listening", st({})), mk("b", "spelling", { state: 2, due: now - 5 }), mk("b", "listening")];
  q = buildQueue({ ...base, cards: c2, reviewedToday: new Map([["a", new Set(["spelling"])]]) });
  assert.deepEqual(q.review.map((c) => c.id).sort(), ["a:spelling", "b:spelling"]);
  assert.deepEqual(q.fresh.map((c) => c.id), ["b:listening"]);
  q = buildQueue({ ...base, cards: c2, hasSentence: () => false });
  assert.equal(q.fresh.length, 0);
  assert.deepEqual(q.needsSentences.sort(), ["a", "b"]);
});

test("queue: a kind filter keeps only that kind and does not bury siblings", () => {
  const now = Date.UTC(2026, 0, 5, 6, 0, 0);
  const mk = (lemma, kind, o = {}) => ({ id: `${lemma}:${kind}`, lemma, kind, state: 2, due: now - 1000, first_review_at: null, word_state: "new", order: 0, ...o });
  const cards = [mk("a", "spelling"), mk("a", "listening"), mk("b", "spelling"), mk("b", "listening")];
  const base = { cards, now, settings: S, reviewedToday: new Map([["a", new Set(["spelling"])]]), introducedToday: 0, hasSentence: () => true };
  // spelling of "a" was reviewed today, which buries its listening card only when both kinds are studied
  assert.deepEqual(buildQueue(base).review.map((c) => c.id).sort(), ["a:spelling", "b:listening", "b:spelling"]);
  const l = buildQueue({ ...base, kind: "listening" });
  assert.deepEqual(l.review.map((c) => c.id).sort(), ["a:listening", "b:listening"]);
  // listening only: a new word may start with its listening card (spelling not introduced yet)
  const fresh = [mk("n", "spelling", { state: 0, due: null }), mk("n", "listening", { state: 0, due: null })];
  assert.deepEqual(buildQueue({ ...base, cards: fresh, kind: "listening" }).fresh.map((c) => c.id), ["n:listening"]);
  assert.deepEqual(buildQueue({ ...base, cards: fresh }).fresh.map((c) => c.id), ["n:spelling"], "mixed: spelling first");
  const s = buildQueue({ ...base, kind: "spelling" });
  assert.deepEqual(s.review.map((c) => c.id).sort(), ["a:spelling", "b:spelling"]);
});

test("stateOf: ignored, known, probable (known via reviews), learning, unknown", () => {
  assert.equal(stateOf(undefined), "unknown");
  assert.equal(stateOf({ status: "ignored", via: "explicit" }), "ignored");
  assert.equal(stateOf({ status: "known", via: "explicit" }), "known");
  assert.equal(stateOf({ status: "known", via: "family" }), "known");
  assert.equal(stateOf({ status: "known", via: "reviews" }), "probable");
  assert.equal(stateOf({ status: "learning", via: "explicit" }), "learning");
});

test("checkWords: offsets must lie inside ko; shape and size are checked", () => {
  const ok = { segs: [[0, 2, "책"]], glosses: { 책: { en: "book" } } };
  assert.equal(checkWords(ok, "책을 보다"), null);
  assert.match(checkWords({ ...ok, segs: [[0, 9, "책"]] }, "책을"), /inside ko/);
  assert.match(checkWords({ ...ok, segs: [[2, 2, "책"]] }, "책을 보다"), /inside ko/);
  assert.match(checkWords({ ...ok, segs: [[0, 2]] }, "책을 보다"), /entries/);
  assert.match(checkWords({ segs: [], glosses: { x: { en: "y".repeat(21000) } } }, "책"), /bytes/);
  assert.match(checkWords({ segs: [] }, "책"), /glosses/);
  const m = (meanings) => checkWords({ segs: [], glosses: { 책: { en: "", meanings } } }, "책");
  assert.equal(m([{ g: "book", p: "n.", d: ["a thing"], h: "冊" }, { g: "x" }]), null);
  assert.match(m([{ p: "n." }]), /gloss/);
  assert.match(m([{ g: "a", d: "not a list" }]), /list of strings/);
  assert.match(m(Array.from({ length: 13 }, () => ({ g: "a" }))), /at most 12/);
  assert.equal(checkShape({ lemma: "책", ko: "책을 보다", en: "x", lemmas: ["책"], words: ok }), null);
  assert.match(checkShape({ lemma: "책", ko: "책", en: "x", lemmas: ["책"], words: { segs: [[0, 5, "책"]], glosses: {} } }), /inside ko/);
});

test("wordsPrompt adds segs and per-word state, and nothing for sentences without words", () => {
  const raw = JSON.stringify({ segs: [[0, 2, "책"], [3, 5, "보다"]], glosses: { 책: { en: "book", hanja: [{ sp: "冊", ch: [] }] } } });
  const vocab = new Map([["책", { status: "known", via: "reviews" }], ["보다", { status: "learning", via: "explicit" }]]);
  const p = wordsPrompt(raw, vocab);
  assert.deepEqual(p.segs, [[0, 2, "책"], [3, 5, "보다"]]);
  assert.equal(p.words["책"].state, "probable");
  assert.equal(p.words["책"].hanja[0].sp, "冊");
  assert.equal(p.words["보다"].state, "learning");
  assert.equal(p.words["보다"].en, "");
  assert.deepEqual(wordsPrompt(null, vocab), {});
  assert.deepEqual(wordsPrompt("not json", vocab), {});
  assert.equal(wordsPrompt(raw, new Map()).words["책"].state, "unknown");
});
