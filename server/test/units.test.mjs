import test from "node:test";
import assert from "node:assert/strict";
import { replay, replayTimeline, preview, sortEvents } from "../src/fsrs.js";
import { confusable, hintFor, initialOf, isUnambiguous, seededRng, glossTokens } from "../src/hints.js";
import { decide } from "../src/known.js";
import { validateForServe, pick, checkShape, checkWords } from "../src/sentences.js";
import { senseShares, customSense, glossMatches } from "../src/words.js";
import { dictMeanings, entryShardName, dictKey } from "../src/wordinfo.js";
import { stateOf } from "../src/vocab.js";
import { chunkAt, validateFix, applyFixes } from "../src/split.js";
import { spellingPrompt } from "../src/spellprompt.js";
import { MAX_SHOWN, MAX_SHOWN_HARD, splitMeanings, meaningTerms, shownText } from "../src/meanings.js";
import { baseOf, interleaveSenses, spellingRivals, wordsPrompt } from "../src/store.js";
import { buildQueue, dayKey, nextDayStart, dayStart, learnPriority, NEUTRAL_PRIORITY } from "../src/queue.js";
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

test("hint never gives the whole word away (regression: 도전 with the rival 도전하다 showed 도 전)", () => {
  // A longer rival that starts with the answer is already told apart by the number of blanks.
  assert.deepEqual(hintFor("도전", ["도전하다"], seededRng(1)), { pattern: "도 _", shown: [0] });
  // 대사: 대식가 is longer, 행사 shares the second syllable; one syllable is enough.
  const h = hintFor("대사", ["대식가", "심지어", "수입하다", "행사"], seededRng(1));
  assert.deepEqual(h.shown, [0]);
  // One-syllable words and words every syllable of which is also a rival's: never all syllables in full.
  assert.equal(hintFor("빚", ["협조", "협조하다"], seededRng(1)), null);
  assert.equal(hintFor("및", ["알려지다", "소문나다"], seededRng(1)), null);
  const two = hintFor("가나", ["가다", "라나"], seededRng(1));
  assert.ok(two === null || two.shown.length < 2, JSON.stringify(two));
});

test("hint property: shown syllables never match any confusable word, and the word is never shown in full", () => {
  for (const partial of [false, true]) {
    const rng = seededRng(42);
    const syl = ["가", "나", "다", "라", "마", "각", "난"];
    const rw = (n) => Array.from({ length: n }, () => syl[Math.floor(rng() * syl.length)]).join("");
    for (let t = 0; t < 3000; t++) {
      const word = rw(1 + Math.floor(rng() * 4));
      const others = Array.from({ length: Math.floor(rng() * 6) }, () => rw(1 + Math.floor(rng() * 4))).filter((o) => o !== word);
      const h = hintFor(word, others, rng, { partial });
      if (!others.length) { assert.equal(h, null); continue; }
      if (!h) continue;
      const n = [...word].length;
      assert.ok(h.shown.length < n, `${word} vs ${others}: whole word shown`);
      assert.ok(partial || !h.initials, "initials only with partial");
      // Ambiguity is only left when the cap on shown syllables was reached.
      if (!isUnambiguous(word, others, h.shown, h.initials)) assert.ok(h.shown.length === n - 1, `${word} vs ${others} shown ${h.shown} ${h.initials}`);
      assert.equal(h.pattern.split(" ").length, n);
    }
  }
});

test("partial hint: a single initial consonant (ㄱ_) when that alone tells the rivals apart", () => {
  assert.equal(initialOf("각"), "ㄱ");
  assert.equal(initialOf("a"), null);
  // 가나 vs 다나 / 라나: the initials of the first syllable differ, so ㄱ_ is enough; without partial a whole syllable shows.
  assert.deepEqual(hintFor("가나", ["다나", "라나"], seededRng(1), { partial: true }), { pattern: "ㄱ_ _", shown: [], initials: [0], glyphs: ["가"] });
  assert.deepEqual(hintFor("가나", ["다나", "라나"], seededRng(1), { partial: false }), { pattern: "가 _", shown: [0] });
  // Rivals that share the initial (가 / 각) force the whole syllable, or another syllable's initial.
  const h = hintFor("가나", ["각나", "가마"], seededRng(1), { partial: true });
  assert.ok(isUnambiguous("가나", ["각나", "가마"], h.shown, h.initials ?? []), JSON.stringify(h));
  assert.ok(h.pattern !== "ㄱ_ _");
  // A one-syllable word can only get an initial.
  assert.deepEqual(hintFor("빚", ["협"], seededRng(1), { partial: true }), { pattern: "ㅂ_", shown: [], initials: [0], glyphs: ["빚"] });
  assert.equal(hintFor("빚", ["협"], seededRng(1)), null);
  // A syllable whose vowel tick is drawn into the consonant (ㅓ ㅔ ㅕ ㅖ) is never an initial-only slot, whatever the seed.
  for (let seed = 1; seed < 20; seed++) {
    const t = hintFor("너나", ["다나", "라나"], seededRng(seed), { partial: true });
    assert.ok(!t || !(t.initials ?? []).includes(0), JSON.stringify(t));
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

test("queue: new cards go by learning priority (high first), move to front wins, a missing priority counts as 5, ties keep the order", () => {
  const now = Date.UTC(2026, 0, 5, 6, 0, 0);
  const mk = (lemma, order, learn, front = 0, o = {}) => ({ id: `${lemma}:spelling`, lemma, kind: "spelling", state: 0, due: null, first_review_at: null, word_state: "new", order, learn_priority: learn, front, ...o });
  const cards = [mk("a", 0, 3), mk("b", 1, 9), mk("c", 2, null), mk("d", 3, 9), mk("e", 4, 10), mk("f", 5, 5), mk("g", 6, 1, 1)];
  const q = buildQueue({ cards, now, settings: { ...S, new_per_day: 20 }, reviewedToday: new Map(), introducedToday: 0, hasSentence: () => true });
  assert.deepEqual(q.fresh.map((c) => c.lemma), ["g", "e", "b", "d", "c", "f", "a"]);
  // a word already started (its other card was introduced) still comes before any new word, whatever the priorities
  const started = [mk("x", 0, 1, 0, { kind: "listening", id: "x:listening" }), { ...mk("x", 0, 1), id: "x:spelling", state: 2, due: now + 5 * DAY }, mk("y", 1, 10)];
  const q2 = buildQueue({ cards: started, now, settings: S, reviewedToday: new Map(), introducedToday: 0, hasSentence: () => true });
  assert.deepEqual(q2.fresh.map((c) => c.id), ["x:listening", "y:spelling"]);
  // the limit cuts the lowest priorities, not the oldest
  const q3 = buildQueue({ cards, now, settings: { ...S, new_per_day: 3 }, reviewedToday: new Map(), introducedToday: 0, hasSentence: () => true });
  assert.deepEqual(q3.fresh.map((c) => c.lemma), ["g", "e", "b"]);
  assert.equal(learnPriority({ vocab_priority: 7 }), 7);
  assert.equal(learnPriority({ learn_priority: 2 }), 2);
  assert.equal(learnPriority({ vocab_priority: null }), NEUTRAL_PRIORITY);
  assert.equal(learnPriority({}), 5);
});

test("words page: rows carry learn_priority / priority_source; queue positions follow front rank, then priority, then age", () => {
  const w = (lemma, o = {}) => ({ lemma, english: lemma, state: "new", reason: null, priority: 0, vocab_priority: null, created_at: 1, base: null, sense_gloss: null, senses: null, ...o });
  const card = (lemma, kind) => ({ lemma, kind, state: 0, due: 0, reps: 0, lapses: 0, suspended: 0 });
  const words = [w("a", { vocab_priority: 3 }), w("b", { vocab_priority: 9 }), w("c"), w("d", { vocab_priority: 9, created_at: 0 }), w("f", { vocab_priority: 1, priority: 2 })];
  const cards = words.flatMap((x) => [card(x.lemma, "spelling"), card(x.lemma, "listening")]);
  const sentences = new Map(words.map((x) => [x.lemma, { servable: 5, with_audio: 5, without_audio: 0, bad: 0 }]));
  const priorities = new Map([["a", { priority: 3, priority_source: "auto" }], ["b", { priority: 9, priority_source: "user" }], ["z", { priority: 7, priority_source: "auto" }]]);
  const g = groupWords({ learning: new Set(["a", "b", "c", "d", "f", "z"]), words, cards, sentences, now: Date.UTC(2026, 0, 5, 6), settings: S, newLeft: 10, priorities });
  const rows = [...g.next, ...g.waiting];
  const pos = (l) => rows.find((r) => r.lemma === l);
  assert.deepEqual(["f", "d", "b", "c", "a"].map((l) => pos(l).queue_position), [1, 2, 3, 4, 5]);
  assert.deepEqual([pos("a").learn_priority, pos("a").priority_source, pos("b").learn_priority, pos("b").priority_source], [3, "auto", 9, "user"]);
  assert.deepEqual([pos("c").learn_priority, pos("c").priority_source], [null, null]);
  assert.deepEqual([pos("z").learn_priority, pos("z").in_malmun], [7, false], "a learning word Malmun has no row for still shows its priority");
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

// ---------- Words page grouping ----------
import { groupWords, FEW_SENTENCES } from "../src/words.js";

const wd = (lemma, extra = {}) => ({ lemma, english: `${lemma}-en`, state: "new", reason: null, priority: 0, created_at: 1, ...extra });
const cd = (lemma, spelling, listening, due = T0 + DAY) => [
  { lemma, kind: "spelling", state: spelling, due, reps: 1, lapses: 0 }, { lemma, kind: "listening", state: listening, due, reps: 0, lapses: 0 },
];
const sn = (servable, extra = {}) => ({ servable, with_audio: servable, without_audio: 0, bad: 0, ...extra });
const gw = (o) => groupWords({ learning: new Set(), words: [], cards: [], sentences: new Map(), now: T0, settings: S, newLeft: 10, ...o });

test("words: each grouping rule, first match wins", () => {
  const g = gw({
    learning: new Set(["sus", "none", "study", "studyNo", "studyFew", "studyFail", "fail", "nosent", "few", "next"]),
    words: [wd("sus", { state: "suspended", reason: "known" }), wd("study", { state: "active" }), wd("studyNo", { state: "active" }), wd("studyFew", { state: "active" }),
      wd("studyFail", { state: "active" }), wd("fail"), wd("nosent"), wd("few"), wd("next"), wd("other", { state: "suspended" })],
    cards: ["sus", "study", "studyNo", "studyFew", "studyFail"].flatMap((l) => cd(l, 2, 0)).concat(["fail", "nosent", "few", "next", "other"].flatMap((l) => cd(l, 0, 0))),
    sentences: new Map([["study", sn(5)], ["studyFew", sn(FEW_SENTENCES - 1)], ["studyFail", sn(0, { bad: 2 })], ["fail", sn(0, { without_audio: 1 })], ["few", sn(1)], ["next", sn(FEW_SENTENCES)], ["sus", sn(9)]]),
  });
  const find = (l) => ["studying", "next", "waiting", "problems"].map((k) => g[k].find((x) => x.lemma === l)).find(Boolean);
  const where = (l) => ["studying", "next", "waiting", "problems"].find((k) => g[k].some((x) => x.lemma === l));
  assert.deepEqual([where("sus"), find("sus").issue], ["problems", "suspended"]);
  assert.deepEqual([where("none"), find("none").issue, find("none").in_malmun, find("none").cards], ["waiting", "no_cards", false, []]);
  assert.deepEqual([where("study"), find("study").issue], ["studying", null]);
  assert.deepEqual([where("studyNo"), find("studyNo").issue], ["studying", "no_sentences"]);
  assert.deepEqual([where("studyFew"), find("studyFew").issue], ["studying", "few_sentences"]);
  assert.deepEqual([where("studyFail"), find("studyFail").issue], ["studying", "sentences_failed"]);
  assert.deepEqual([where("fail"), find("fail").issue], ["problems", "sentences_failed"]);
  assert.deepEqual([where("nosent"), find("nosent").issue], ["waiting", "no_sentences"]);
  assert.deepEqual([where("few"), find("few").issue], ["problems", "few_sentences"]);
  assert.deepEqual([where("next"), find("next").issue], ["next", null]);
  assert.equal(where("other"), "problems"); // suspended Malmun words are listed even when the vocab API does not say learning
  assert.deepEqual(g.counts, { studying: 4, next: 1, waiting: 2, problems: 4, creating: 0, learning_in_vocab: 10 });
  assert.ok(find("nosent").queue_position >= 1 && find("fail").queue_position >= 1 && find("few").queue_position >= 1);
  assert.equal(find("study").queue_position, null);
  assert.equal(find("study").cards[0].kind, "spelling");
  assert.equal(find("next").cards[0].due, null);
});

test("words: sorting", () => {
  const g = gw({
    learning: new Set(["b", "a", "c", "p1", "p2", "p3"]),
    words: [wd("a", { state: "active" }), wd("b", { state: "active" }), wd("c", { state: "active" }), wd("p1", { state: "suspended" }), wd("p2"), wd("p3")],
    cards: [...cd("a", 2, 2, T0 + 3 * DAY), ...cd("b", 2, 2, T0 + DAY), ...cd("c", 1, 0, T0 + DAY), ...cd("p1", 2, 2), ...cd("p2", 0, 0), ...cd("p3", 0, 0)],
    sentences: new Map([["a", sn(5)], ["b", sn(5)], ["c", sn(5)], ["p2", sn(1)], ["p3", sn(0, { bad: 1 })]]),
  });
  assert.deepEqual(g.studying.map((x) => x.lemma), ["b", "c", "a"]); // earliest due first, ties by lemma
  assert.deepEqual(g.problems.map((x) => x.lemma), ["p1", "p3", "p2"]); // suspended, sentences_failed, few_sentences
});

test("words: queue position follows priority, creation time, lemma; moved words come first", () => {
  const words = [wd("x", { created_at: 1 }), wd("y", { created_at: 2 }), wd("z", { created_at: 2 }), wd("m", { created_at: 9, priority: 2 }), wd("n", { created_at: 9, priority: 1 })];
  const g = gw({ learning: new Set(words.map((w) => w.lemma)), words, cards: words.flatMap((w) => cd(w.lemma, 0, 0)), sentences: new Map(words.map((w) => [w.lemma, sn(4)])) });
  assert.deepEqual(g.next.map((x) => [x.lemma, x.queue_position]), [["m", 1], ["n", 2], ["x", 3], ["y", 4], ["z", 5]]);
});

test("words: eta counts cards ahead (2 per word, started words' cards first) against what is left today", () => {
  const words = ["a", "b", "c", "d", "e", "f"].map((l, i) => wd(l, { created_at: i }));
  const run = (newLeft, extra = {}) => gw({ learning: new Set(words.map((w) => w.lemma)), words, cards: words.flatMap((w) => cd(w.lemma, 0, 0)), sentences: new Map(words.map((w) => [w.lemma, sn(4)])), newLeft, ...extra });
  let g = run(4); // a: 0 ahead, b: 2, c: 4 (== newLeft -> tomorrow), d: 6, e: 8 (4 + 4 -> day 2 with 10 a day? 1 + floor(4/10) = 1)
  assert.deepEqual(g.next.map((x) => x.eta_days), [0, 0, 1, 1, 1, 1]);
  assert.equal(g.next[2].eta_day, dayKey(T0 + DAY, S));
  g = run(0);
  assert.deepEqual(g.next.map((x) => x.eta_days), [1, 1, 1, 1, 1, 1].map((x, i) => (i * 2 >= 10 ? 2 : x)));
  g = run(4, { settings: { ...S, new_per_day: 0 } });
  assert.ok(g.next.every((x) => x.eta_days === null && x.eta_day === null && x.queue_position >= 1));
  // a started word with one card still new is served first and takes a slot
  const w2 = [wd("s", { state: "active", created_at: 0 }), wd("t", { created_at: 1 })];
  g = gw({ learning: new Set(["s", "t"]), words: w2, cards: [...cd("s", 2, 0), ...cd("t", 0, 0)], sentences: new Map([["s", sn(4)], ["t", sn(4)]]), newLeft: 1 });
  assert.equal(g.next[0].lemma, "t");
  assert.equal(g.next[0].eta_days, 1); // 1 card ahead (s's listening), newLeft 1 -> tomorrow
});

test("words: a word without servable sentences takes only one slot ahead of the others", () => {
  const words = [wd("a", { created_at: 1 }), wd("b", { created_at: 2 }), wd("c", { created_at: 3 })];
  const g = gw({ learning: new Set(["a", "b", "c"]), words, cards: words.flatMap((w) => cd(w.lemma, 0, 0)), sentences: new Map([["b", sn(4)], ["c", sn(4)]]), newLeft: 3 });
  const c = [...g.next, ...g.waiting].find((x) => x.lemma === "c");
  assert.equal(c.queue_position, 3);
  assert.equal(c.eta_days, 1); // ahead: a (1 card) + b (2) = 3 == newLeft
});

// ---------- sync runs and dispatch ----------
import { runView, isRunning, STALE_MS } from "../src/syncruns.js";
import { maybeDispatch, AUTO_THROTTLE_MS } from "../src/dispatch.js";

test("runView: a running run with no update for 20 minutes is reported as failed and not running", () => {
  const row = { id: "r", source: "cloud", state: "running", started_at: 0, updated_at: 1000, finished_at: null, planned: 3, done: 1, run_url: null, error: null };
  assert.equal(runView(row, 1000 + STALE_MS).state, "running");
  assert.equal(isRunning(row, 1000 + STALE_MS), true);
  const stale = runView(row, 1001 + STALE_MS);
  assert.equal(stale.state, "failed");
  assert.equal(stale.error, "Run stopped reporting (no progress for 20 min)");
  assert.equal(isRunning(row, 1001 + STALE_MS), false);
  assert.equal(runView(null, 5), null);
  assert.equal(isRunning({ ...row, state: "done" }, 1000), false);
});

test("groupWords adds gen from the newest run's stages, null otherwise", () => {
  const base = { learning: new Set(["삽", "숯"]), words: [], cards: [], sentences: new Map(), now: 0, settings: { new_per_day: 10, day_start_hour: 4, timezone: "UTC" }, newLeft: 5 };
  const g = groupWords({ ...base, gen: new Map([["삽", { stage: "audio", n: 3, total: 15, reason: null }]]) });
  const rows = Object.fromEntries(g.waiting.map((r) => [r.lemma, r]));
  assert.deepEqual(rows["삽"].gen, { stage: "audio", n: 3, total: 15, reason: null });
  assert.equal(rows["숯"].gen, null);
  assert.equal(groupWords(base).waiting[0].gen, null);
});

// A tiny D1 stand-in: answers by SQL text.
function fakeDb({ run = null, meta = {} } = {}) {
  const writes = [];
  return {
    writes,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (/FROM sync_runs/.test(sql)) return run;
          if (/FROM meta/.test(sql)) return meta[args[0]] === undefined ? null : { value: meta[args[0]] };
          return null;
        },
        async run() { if (/INTO meta/.test(sql)) writes.push([args[0], args[1]]); return {}; },
      };
      return stmt;
    },
  };
}
const runningRow = (now) => ({ id: "r", source: "cloud", state: "running", started_at: now, updated_at: now, finished_at: null, planned: 1, done: 0, run_url: null, error: null });

test("maybeDispatch: missing secret, running run, throttle, force, GitHub refusal, success", async () => {
  const realFetch = globalThis.fetch;
  const sent = [];
  let status = 204;
  globalThis.fetch = async (url, init) => { sent.push({ url, init }); return new Response(null, { status }); };
  try {
    const env = (db, extra = {}) => ({ DB: db, GITHUB_DISPATCH_TOKEN: "tok", ...extra });
    assert.deepEqual(await maybeDispatch({ DB: fakeDb() }), { dispatched: false, reason: "not configured" });
    assert.equal(sent.length, 0);
    assert.equal((await maybeDispatch(env(fakeDb({ run: runningRow(Date.now()) })), { force: true })).reason, "already running");
    assert.equal(sent.length, 0);
    // a stale running row does not block
    assert.equal((await maybeDispatch(env(fakeDb({ run: runningRow(Date.now() - STALE_MS - 5000) })), { force: true })).dispatched, true);
    sent.length = 0;
    const recent = fakeDb({ meta: { sync_dispatch_at: String(Date.now() - AUTO_THROTTLE_MS + 60_000) } });
    assert.equal((await maybeDispatch(env(recent))).reason, "throttled");
    assert.equal(sent.length, 0);
    assert.equal((await maybeDispatch(env(recent), { force: true })).dispatched, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://api.github.com/repos/alexknight0/korean-srs/dispatches");
    assert.equal(sent[0].init.headers.Authorization, "Bearer tok");
    assert.deepEqual(JSON.parse(sent[0].init.body), { event_type: "new-learning-words" });
    assert.equal(recent.writes.at(-1)[0], "sync_dispatch_at");
    const old = fakeDb({ meta: { sync_dispatch_at: String(Date.now() - AUTO_THROTTLE_MS - 1000) } });
    assert.equal((await maybeDispatch(env(old, { GITHUB_API: "http://gh.test" }))).dispatched, true);
    assert.equal(sent.at(-1).url, "http://gh.test/repos/alexknight0/korean-srs/dispatches");
    status = 403;
    const refused = fakeDb();
    assert.deepEqual(await maybeDispatch(env(refused), { force: true }), { dispatched: false, reason: "github refused", status: 403 });
    assert.equal(refused.writes.length, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("replayTimeline: card type before each answer (learning, young, mature, relearning), undone answers skipped", () => {
  const cid = { card_id: "삽:spelling" };
  const e = (id, at, rating = 3, extra = {}) => ({ ...ev(id, at, rating, extra), ...cid });
  const evs = [e("a", T0), e("b", T0 + 11 * MIN), e("c", T0 + 2 * DAY)];
  let t = replayTimeline(evs, S);
  assert.deepEqual(t.map((x) => x.type), ["learning", "learning", "young"]);
  // grow the interval past 21 days with Good answers on due dates
  let at = T0 + 2 * DAY, card = replay(evs, S).card;
  const more = [];
  for (let i = 0; i < 6; i++) {
    at = card.due.getTime();
    const x = e(`m${i}`, at);
    more.push(x);
    card = replay([...evs, ...more], S).card;
  }
  t = replayTimeline([...evs, ...more], S);
  assert.ok(t.some((x) => x.type === "mature"), t.map((x) => x.type).join());
  const lapse = e("lapse", card.due.getTime(), 1);
  const after = e("after", card.due.getTime() + MIN, 3);
  t = replayTimeline([...evs, ...more, lapse, after], S);
  assert.equal(t.at(-2).type, "mature");
  assert.equal(t.at(-1).type, "relearning");
  const u = { ...undo("u", lapse.at + 1, "lapse"), ...cid };
  t = replayTimeline([...evs, ...more, lapse, after, u], S);
  assert.ok(!t.some((x) => x.id === "lapse") && !t.some((x) => x.id === "u"));
  assert.equal(t.at(-1).type, "mature");
  assert.equal(replayTimeline([e("ms1", T0, 3, { ms: 1234 })], S)[0].ms, 1234);
});

test("baseOf: a variant key is '<base>#<sense>', anything else is its own base", () => {
  assert.equal(baseOf("사과#kr15830.1"), "사과");
  assert.equal(baseOf("사과"), "사과");
});

test("spelling rivals (D5): a word and its variants share a spelling and are never rivals; others compare on base strings", () => {
  const pool = [
    { lemma: "사과", english: "apple; apology" }, { lemma: "사과#kr1.1", english: "apology" }, { lemma: "사과#od1", english: "apple (fruit)" },
    { lemma: "능금", english: "apple (crab)" }, { lemma: "배", english: "pear" },
  ];
  const card = (lemma) => ({ lemma, english: pool.find((p) => p.lemma === lemma).english });
  assert.deepEqual(spellingRivals(card("사과#od1"), pool), ["능금"]); // 사과 and 사과#kr1.1 are the same base: not rivals
  assert.deepEqual(spellingRivals(card("사과"), pool), ["능금"]);
  assert.deepEqual(spellingRivals(card("사과#kr1.1"), pool), []); // 'apology' only matches the base word's joined glosses
  assert.deepEqual(spellingRivals(card("능금"), pool), ["사과", "사과"]); // the variants count as their base string
  assert.deepEqual(spellingRivals(card("배"), pool), []);
  assert.equal(hintFor("사과", spellingRivals(card("사과#kr1.1"), pool), seededRng(1)), null);
});

test("validateForServe and checkShape treat a variant's target as its base word", () => {
  const s = { lemma: "사과#kr1.1", lemmas: ["사과", "먹다"], extras: [] };
  assert.equal(validateForServe(s, new Set(["먹다"])), true);
  assert.equal(validateForServe(s, new Set()), false);
  assert.equal(checkShape({ lemma: "사과#kr1.1", ko: "사과를 먹어요", en: "x", lemmas: ["사과", "먹다"], sense: "apology" }), null);
  assert.match(checkShape({ lemma: "사과#kr1.1", ko: "k", en: "x", lemmas: ["먹다"] }), /target/);
  assert.match(checkShape({ lemma: "사과", ko: "k", en: "x", lemmas: ["사과"], sense: 3 }), /sense/);
});

test("pick prefers an unseen sentence of a different sense than the last one", () => {
  const known = new Set(["먹다"]);
  const mk = (id, sense) => ({ id, lemma: "사과", lemmas: ["사과", "먹다"], extras: [], sense });
  const cands = [mk("a1", "apple"), mk("a2", "apple"), mk("b1", "apology")];
  for (let seed = 1; seed <= 20; seed++) {
    const p = pick(cands, known, new Set(), "a1", seededRng(seed), "apple");
    assert.equal(p.sentence.id, "b1");
    assert.equal(p.newCycle, false);
  }
  // nothing of another sense left unseen: falls back to any unseen one
  assert.equal(pick(cands, known, new Set(["b1"]), "a1", seededRng(3), "apple").sentence.id, "a2");
  // without lastSense nothing changes
  assert.ok(pick(cands, known, new Set(), null, seededRng(3)).sentence);
});

test("interleaveSenses alternates senses and keeps each sense's order", () => {
  const l = [{ id: 1, sense: "a" }, { id: 2, sense: "a" }, { id: 3, sense: "a" }, { id: 4, sense: "b" }, { id: 5, sense: "b" }, { id: 6, sense: null }];
  assert.deepEqual(interleaveSenses(l).map((x) => x.id), [1, 4, 6, 2, 5, 3]);
  assert.deepEqual(interleaveSenses([]), []);
});

test("senseShares needs a whole-number share on every sense", () => {
  assert.deepEqual([...senseShares(JSON.stringify([{ g: "a", share: 90 }, { g: "b", share: 10 }]))], [["a", 90], ["b", 10]]);
  assert.equal(senseShares(JSON.stringify([{ g: "a", share: 90 }, { g: "b" }])), null);
  assert.equal(senseShares(JSON.stringify([{ g: "a", share: 100 }])), null);
  assert.equal(senseShares(null), null);
  assert.equal(senseShares("not json"), null);
});

test("interleaveSenses with shares: weighted round-robin, senses under 10% last", () => {
  const mk = (sense, n) => Array.from({ length: n }, (_, i) => ({ id: `${sense}${i}`, sense }));
  const shares = new Map([["a", 75], ["b", 20], ["r", 5]]);
  const out = interleaveSenses([...mk("a", 6), ...mk("b", 3), ...mk("r", 2)], shares).map((x) => x.id);
  assert.equal(out.length, 11);
  assert.deepEqual(out.slice(-2), ["r0", "r1"]);
  // a comes up about 3.75x as often as b: in the first 8 there are 6 a and 2 b, and each sense keeps its own order
  assert.equal(out.slice(0, 8).filter((x) => x[0] === "a").length, 6);
  assert.deepEqual(out.filter((x) => x[0] === "a"), ["a0", "a1", "a2", "a3", "a4", "a5"]);
  assert.deepEqual(interleaveSenses([], shares), []);
});

test("pick with shares: a sense under 10% is only played when nothing else is left; the others are weighted", () => {
  const known = new Set(["나"]);
  const mk = (id, sense) => ({ id, lemma: "요정", lemmas: ["요정", "나"], extras: [], sense });
  const shares = new Map([["fairy", 90], ["restaurant", 4], ["other", 6]]);
  const cands = [mk("f1", "fairy"), mk("f2", "fairy"), mk("r1", "restaurant"), mk("o1", "other")];
  const seen = new Set(), counts = { fairy: 0, restaurant: 0, other: 0 };
  for (let i = 0; i < 200; i++) counts[pick(cands, known, seen, null, seededRng(i + 1), null, shares).sentence.sense]++;
  assert.equal(counts.restaurant, 0);
  assert.equal(counts.other, 0);
  // only rare senses left: they are served rather than nothing
  assert.equal(pick([mk("r1", "restaurant")], known, new Set(), null, seededRng(1), null, shares).sentence.id, "r1");
  // two common senses 80/20, one sentence each: drawn about 4:1
  const two = [mk("a", "x"), mk("b", "y")], sh = new Map([["x", 80], ["y", 20]]);
  let a = 0;
  for (let i = 0; i < 400; i++) if (pick(two, known, new Set(), null, seededRng(i + 7), null, sh).sentence.id === "a") a++;
  assert.ok(a > 270 && a < 360, `a was drawn ${a} of 400`);
});

test("wordsPrompt gives a variant key's base word and keeps ordinary words unchanged", () => {
  const raw = JSON.stringify({ segs: [[0, 3, "사과#kr1.1"], [4, 6, "먹다"]], glosses: { "사과#kr1.1": { en: "apology", base: "사과", meanings: [{ g: "apology" }] }, 먹다: { en: "to eat" } } });
  const vocab = new Map([["사과#kr1.1", { status: "learning", via: "variant" }], ["먹다", { status: "known", via: "explicit" }]]);
  const p = wordsPrompt(raw, vocab);
  assert.equal(p.words["사과#kr1.1"].base, "사과");
  assert.equal(p.words["사과#kr1.1"].state, "learning");
  assert.equal(p.words["사과#kr1.1"].en, "apology");
  assert.ok(!("base" in p.words["먹다"]));
  assert.equal(checkWords({ segs: [[0, 3, "사과#kr1.1"]], glosses: { "사과#kr1.1": { en: "a", base: 3 } } }, "사과를 먹어요"), "words.glosses.사과#kr1.1.base must be a string");
});

test("cmpText orders text like SQLite's BINARY collation (UTF-8 bytes = code points)", async () => {
  const { cmpText } = await import("../src/reads.js");
  assert.equal(cmpText("가", "나"), -1);
  assert.equal(cmpText("a", "a"), 0);
  assert.equal(cmpText("ab", "a"), 1);
  assert.equal(cmpText("\u{1F600}", "\uFF5E"), 1); // (UTF-16 order would put the emoji first)
});


import { d1ResetAt, isD1Limit } from "../src/failures.js";

test("isD1Limit: D1's used-up allowance is told apart from other errors", () => {
  for (const m of [
    "D1_ERROR: Exceeded free tier daily row limit",
    "D1_ERROR: Your account has exceeded D1's free tier limits.",
    "D1 DB reached its daily rows read quota",
    "Error: D1_ERROR: too many requests, rate limited",
  ]) assert.equal(isD1Limit(new Error(m)), true, m);
  assert.equal(isD1Limit(Object.assign(new Error("D1_ERROR: failed"), { cause: new Error("Exceeded the free tier limit") })), true, "cause chain");
  for (const m of ["D1_ERROR: no such table: words", "TypeError: x is not a function", "Network connection lost", "Exceeded the call stack limit"]) assert.equal(isD1Limit(new Error(m)), false, m);
  assert.equal(isD1Limit(null), false);
});

test("d1ResetAt: the next 00:00 UTC", () => {
  assert.equal(d1ResetAt(Date.UTC(2026, 11, 26, 5, 30)), Date.UTC(2026, 11, 27));
  assert.equal(d1ResetAt(Date.UTC(2026, 11, 31, 23, 59, 59)), Date.UTC(2027, 0, 1));
  assert.equal(d1ResetAt(Date.UTC(2026, 11, 27)), Date.UTC(2026, 11, 28));
});

// ---------- spelling off (cards.suspended) and split fixes ----------

test("buildQueue: a spelling card switched off is skipped, listening opens first and nothing is buried", () => {
  const now = Date.UTC(2026, 0, 5, 6, 0, 0);
  const mk = (lemma, kind, o = {}) => ({ id: `${lemma}:${kind}`, lemma, kind, state: 0, due: null, first_review_at: null, word_state: "new", order: 0, suspended: 0, ...o });
  const base = { now, settings: S, reviewedToday: new Map(), introducedToday: 0, hasSentence: () => true };
  const fresh = [mk("n", "spelling", { suspended: 1 }), mk("n", "listening")];
  assert.deepEqual(buildQueue({ ...base, cards: fresh }).fresh.map((c) => c.id), ["n:listening"], "listening of a new word is served although spelling is new");
  // without the flag a new word starts with spelling only
  assert.deepEqual(buildQueue({ ...base, cards: fresh.map((c) => ({ ...c, suspended: 0 })) }).fresh.map((c) => c.id), ["n:spelling"]);
  // a due spelling card that is off is not served either; the sibling is not buried by its review today
  const due = [mk("a", "spelling", { state: 2, due: now - 1000, suspended: 1 }), mk("a", "listening", { state: 2, due: now - 1000 })];
  assert.deepEqual(buildQueue({ ...base, cards: due, reviewedToday: new Map([["a", new Set(["spelling"])]]) }).review.map((c) => c.id), ["a:listening"]);
  // the order key `started` ignores the card that is off
  const mixed = [mk("x", "spelling", { suspended: 1, state: 2, due: now + 9e9 }), mk("x", "listening", { order: 1 }), mk("y", "spelling", { order: 0 }), mk("y", "listening", { order: 0 })];
  assert.deepEqual(buildQueue({ ...base, cards: mixed }).fresh.map((c) => c.id), ["y:spelling", "x:listening"]);
});

test("decide: the remaining card decides alone when one kind is left out", () => {
  const one = (stability) => ({ listening: { introduced: true, stability } });
  assert.equal(decide(one(25), "learning", S), "known");
  assert.equal(decide(one(10), "learning", S), null);
  assert.equal(decide(one(10), "unknown", S), "learning");
  assert.equal(decide(one(5), "known", S), "learning");
  assert.equal(decide(one(17), "known", S), null);
  assert.equal(decide({ listening: { introduced: false, stability: 0 } }, "unknown", S), null);
});

test("groupWords: spelling off shows on the row, the card is not part of the word's cards", () => {
  const g = gw({
    learning: new Set(["off", "std"]),
    words: [wd("off"), wd("std", { state: "active" })],
    cards: [{ lemma: "off", kind: "spelling", state: 0, due: T0, reps: 0, lapses: 0, suspended: 1 }, { lemma: "off", kind: "listening", state: 0, due: T0, reps: 0, lapses: 0, suspended: 0 }]
      .concat([{ lemma: "std", kind: "spelling", state: 2, due: T0 + 1, reps: 3, lapses: 0, suspended: 1 }, { lemma: "std", kind: "listening", state: 3, due: T0 + DAY, reps: 3, lapses: 0, suspended: 0 }]),
    sentences: new Map([["off", sn(5)], ["std", sn(5)]]),
  });
  const off = g.next.find((r) => r.lemma === "off");
  assert.deepEqual([off.spelling_off, off.cards.map((c) => [c.kind, c.suspended])], [true, [["spelling", true], ["listening", false]]]);
  const std = g.studying.find((r) => r.lemma === "std");
  assert.equal(std.spelling_off, true);
  assert.equal(std.segment, "learning");
  assert.equal(gw({ learning: new Set(["a"]), words: [wd("a")], cards: cd("a", 0, 0), sentences: new Map([["a", sn(5)]]) }).next[0].spelling_off, false);
  // listening-only word counts one card ahead of the next word
  const q = gw({ learning: new Set(["off", "b"]), words: [wd("off", { priority: 5 }), wd("b")], newLeft: 1,
    cards: [{ lemma: "off", kind: "spelling", state: 0, due: T0, reps: 0, lapses: 0, suspended: 1 }, { lemma: "off", kind: "listening", state: 0, due: T0, reps: 0, lapses: 0 }, ...cd("b", 0, 0)],
    sentences: new Map([["off", sn(5)], ["b", sn(5)]]) });
  assert.equal(q.next.find((r) => r.lemma === "b").eta_days, 1, "b is behind one card of off and the limit is 1");
});

test("chunkAt: the space-delimited chunk around a range, edge punctuation stripped", () => {
  const ko = "그는 발밑에 있는 돌을 봤다.";
  assert.deepEqual(chunkAt(ko, 3, 5), { start: 3, end: 6, core: "발밑에" });
  assert.deepEqual(chunkAt(ko, 13, 15), { start: 13, end: 15, core: "봤다" }, "trailing period stripped");
  assert.equal(chunkAt(ko, 1, 4), null, "a range across a space is not inside one chunk");
  assert.deepEqual(chunkAt('"어서!" 가', 1, 3), { start: 1, end: 3, core: "어서" });
  assert.equal(chunkAt("a ... b", 2, 5), null, "only punctuation");
  assert.equal(chunkAt(ko, 5, 3), null);
});

test("validateFix: sorted, non-overlapping, inside one chunk, at most 20, plain lemmas", () => {
  const ko = "그는 발밑에 있다";
  assert.deepEqual(validateFix(ko, [[3, 5, "발밑"], [5, 6, "에"]]), { start: 3, end: 6, core: "발밑에", rel: [[0, 2, "발밑"], [2, 3, "에"]] });
  const bad = (segs, re) => assert.throws(() => validateFix(ko, segs), (e) => e.status === 400 && re.test(e.message), JSON.stringify(segs));
  bad([], /non-empty/);
  bad("x", /non-empty/);
  bad([[3, 5]], /entries/);
  bad([[3, 5, "발밑"], [4, 6, "에"]], /sorted/);
  bad([[5, 6, "에"], [3, 5, "발밑"]], /sorted/);
  bad([[3, 99, "발밑"]], /inside the sentence/);
  bad([[1, 4, "는발"]], /one space/);
  bad([[3, 5, "발 밑"]], /lemma/);
  bad([[3, 5, ""]], /lemma/);
  bad([[3, 5, "가".repeat(41)]], /lemma/);
  bad(Array.from({ length: 21 }, () => [3, 4, "발"]), /at most 20/);
});

test("applyFixes: merge, split, punctuation edge, repeated chunk, a fix that does not fit, a sentence without the chunk", () => {
  const ko = "그는 발밑에 있다";
  const merge = new Map([["발밑에", [[0, 2, "발밑"], [2, 3, "에"]]]]);
  assert.deepEqual(applyFixes(ko, [[0, 2, "그"], [3, 4, "발"], [4, 5, "밑"], [5, 6, "에"], [7, 9, "있다"]], merge), [[0, 2, "그"], [3, 5, "발밑"], [5, 6, "에"], [7, 9, "있다"]]);
  // the same chunk elsewhere in another sentence, with punctuation next to it
  assert.deepEqual(applyFixes("발밑에, 돌이 있다.", [[0, 1, "발"], [1, 2, "밑"], [2, 3, "에"]], merge), [[0, 2, "발밑"], [2, 3, "에"]]);
  // twice in one sentence: both places
  assert.deepEqual(applyFixes("발밑에 발밑에", [[0, 3, "x"], [4, 7, "x"]], merge), [[0, 2, "발밑"], [2, 3, "에"], [4, 6, "발밑"], [6, 7, "에"]]);
  // split: one seg becomes two
  assert.deepEqual(applyFixes("발밑에 있다", [[0, 3, "발밑"], [4, 6, "있다"]], new Map([["발밑에", [[0, 1, "발"], [1, 3, "밑에"]]]])), [[0, 1, "발"], [1, 3, "밑에"], [4, 6, "있다"]]);
  // a fix longer than the chunk is ignored, as is one with overlapping parts
  const segs = [[0, 3, "발밑"]];
  assert.equal(applyFixes("발밑에", segs, new Map([["발밑에", [[0, 9, "발밑"]]]])), segs);
  assert.equal(applyFixes("발밑에", segs, new Map([["발밑에", [[0, 2, "a"], [1, 3, "b"]]]])), segs);
  // a sentence without the chunk is untouched (same array); so is one with no fixes
  assert.equal(applyFixes("돌이 있다", [[0, 2, "돌"]], merge).length, 1);
  assert.equal(applyFixes("돌이 있다", segs, merge), segs);
  assert.equal(applyFixes("발밑에", segs, new Map()), segs);
  // a chunk is only matched whole: 발밑에서 is another chunk
  assert.equal(applyFixes("발밑에서", segs, merge), segs);
});

test("wordsPrompt applies split fixes and takes the gloss of a fixed lemma from the fix", () => {
  const raw = JSON.stringify({ segs: [[0, 1, "발"], [1, 2, "밑"], [2, 3, "에"]], glosses: { 발: { en: "foot" }, 밑: { en: "underneath" }, 에: { en: "at" } } });
  const fixes = { segs: new Map([["발밑에", [[0, 2, "발밑"], [2, 3, "에"]]]]), glosses: { 발밑: { en: "underfoot", hanja: [] } } };
  const p = wordsPrompt(raw, new Map([["발밑", { status: "known", via: "explicit" }]]), fixes, "발밑에");
  assert.deepEqual(p.segs, [[0, 2, "발밑"], [2, 3, "에"]]);
  assert.deepEqual([p.words["발밑"].en, p.words["발밑"].state, p.words["에"].en], ["underfoot", "known", "at"]);
  assert.equal(wordsPrompt(raw, new Map(), fixes, "발밑에").words["발밑"].state, "unknown", "state comes from the vocab data at serve time");
  assert.deepEqual(wordsPrompt(raw, new Map()).segs, [[0, 1, "발"], [1, 2, "밑"], [2, 3, "에"]], "no fixes: unchanged");
  assert.deepEqual(wordsPrompt(null, new Map(), fixes, "x"), {});
});

test("customSense is korean-dict's id of a meaning of your own (FNV-1a of the NFC, trimmed UTF-8 text, base 36)", () => {
  assert.match(customSense("apology"), /^c[0-9a-z]{1,7}$/);
  assert.equal(customSense("apology"), customSense("  apology "));
  assert.equal(customSense("가"), customSense("가".normalize("NFD")), "NFC first");
  assert.notEqual(customSense("apology"), customSense("Apology"));
  assert.equal(customSense(""), "c" + (0x811c9dc5).toString(36), "empty text = the FNV offset basis");
  assert.match(customSense("apology"), /^[a-z0-9._-]{1,40}$/, "a valid sense id for the vocab API");
});

test("glossMatches: equal ignoring case, or one is a ;-part of the other", () => {
  assert.ok(glossMatches("Apple", "apple"));
  assert.ok(glossMatches("pocket; money", "pocket"));
  assert.ok(glossMatches("pocket", "pocket; money"));
  assert.ok(!glossMatches("pocket", "pock"));
  assert.ok(!glossMatches("", ""));
  assert.ok(!glossMatches("to eat", "eat"));
});

test("dictMeanings: one meaning per English gloss with pos, definition and origin; senses with no English are skipped", () => {
  const entry = { kr: [{ pos: "명사", origin: "史家", senses: [{ en: [["historian", "A writer of history."]] }, { def: "no english" }, { en: [["historian", "dup"]] }] },
    { pos: "동사", senses: [{ en: [["to run", "Go fast."]] }] }] };
  assert.deepEqual(dictMeanings(entry), [{ g: "historian", p: "명사", d: ["A writer of history."], h: "史家" }, { g: "to run", p: "동사", d: ["Go fast."] }]);
  assert.deepEqual(dictMeanings(null), []);
  assert.deepEqual(dictMeanings({ od: [] }), []);
  assert.equal(dictMeanings({ kr: [{ senses: Array.from({ length: 12 }, (_, i) => ({ en: [[`g${i}`]] })) }] }).length, 8);
});

test("entryShardName matches tools/dict.mjs (same FNV-1a, 4096 shards)", async () => {
  const tools = await import("../../tools/dict.mjs");
  for (const w of ["사가", "주머니", "사과", "a b"]) assert.equal(entryShardName(dictKey(w)), tools.entryShardName(tools.dictKey(w)));
});

// ---------- spelling prompt: which meanings are shown, and a hint that is unambiguous for them ----------

test("해석-style ambiguity: a rival only the dictionary knows (stored rivals, not in Malmun's pool) still gets a separating hint", () => {
  const terms = ["interpretation", "translation"];
  const card = { id: "해석:spelling", reps: 0, lemma: "해석", english: "interpretation, translation", senses: null, base: null,
    rivals: JSON.stringify({ for: terms.join("|"), r: [{ k: "번역", t: [1] }] }) };
  const pool = [{ lemma: "해석", english: "interpretation, translation" }]; // 번역 is NOT in Malmun
  const p = spellingPrompt(card, pool, 1, { partial: true });
  assert.deepEqual(p.rivals, ["번역"]);
  assert.ok(p.hint, "a hint is needed: 해석 and 번역 share a syllable count and the gloss 'translation'");
  assert.equal(isUnambiguous("해석", ["번역"], p.hint.shown, p.hint.initials ?? []), true);
  assert.equal(p.unresolved, false);
});

test("meaningTerms / shownText: the shortlist of a word's meanings", () => {
  assert.equal(MAX_SHOWN, 2); assert.equal(MAX_SHOWN_HARD, 3);
  assert.deepEqual(splitMeanings("apple (red, green); pear / plum, Pear"), ["apple (red, green)", "pear", "plum"]);
  const four = "interpretation; comprehension; explanation; analysis";
  const t4 = meaningTerms(four, null);
  assert.equal(shownText(t4, 2, four), "interpretation; comprehension");
  assert.equal(shownText(meaningTerms("interpretation, translation", null), 2, "interpretation, translation"), "interpretation, translation"); // kept as stored
  assert.equal(shownText(meaningTerms("Shovel (tool)", null), 2, "Shovel (tool)"), "Shovel (tool)");
  assert.equal(shownText(meaningTerms("be broken; be smashed; be broken; be violated", null), 2, "x"), "be broken; be smashed");
  // 해석: one term per sense first
  const senses = [{ g: "interpretation; comprehension; explanation" }, { g: "interpretation; analysis" }];
  assert.deepEqual(meaningTerms("interpretation; comprehension; explanation; analysis", senses).slice(0, 2), ["interpretation", "analysis"]);
  // shares: biggest sense first, a sense under 10 last
  const shared = [{ g: "rare one", share: 5 }, { g: "small", share: 30 }, { g: "big", share: 65 }];
  assert.deepEqual(meaningTerms("rare one; small; big", shared), ["big", "small", "rare one"]);
  assert.deepEqual(meaningTerms("a; b", [{ g: "a", share: 50 }, { g: "b" }]), ["a", "b"]); // a missing share: dictionary order
  assert.deepEqual(meaningTerms("apple (fruit)", null, { variant: true }), ["apple (fruit)"]);
  assert.deepEqual(meaningTerms("apple; pear", null, { variant: true }), ["apple; pear"]);
});

test("spelling prompt: shown meanings decide the rivals, and a hint that cannot separate widens the prompt", () => {
  const mk = (over) => ({ id: "c:spelling", reps: 0, lemma: "가나", english: "alpha; beta; gamma; delta", senses: null, base: null, rivals: null, ...over });
  // (c) shown vs hidden: a pool word that matches only a hidden meaning is no rival
  const hidden = spellingPrompt(mk(), [{ lemma: "다라", english: "delta" }], 1);
  assert.deepEqual(hidden.rivals, []); assert.equal(hidden.english, "alpha; beta");
  const shown = spellingPrompt(mk(), [{ lemma: "다라", english: "beta" }], 1);
  assert.deepEqual(shown.rivals, ["다라"]); assert.ok(shown.hint);
  // stored rivals only count while they overlap a shown term
  const stale = (t) => JSON.stringify({ for: "alpha|beta|gamma|delta", r: [{ k: "마바", t }] });
  assert.deepEqual(spellingPrompt(mk({ rivals: stale([3]) }), [], 1).rivals, []);
  assert.deepEqual(spellingPrompt(mk({ rivals: stale([1]) }), [], 1).rivals, ["마바"]);
  // (e) rivals made for other terms are ignored
  assert.deepEqual(spellingPrompt(mk({ rivals: JSON.stringify({ for: "old", r: [{ k: "마바", t: [0] }] }) }), [], 1).rivals, []);
  // (d) one syllable: rival 고 shares the initial (partial) and a whole syllable may not be shown, so the text has to separate
  const one = { id: "g:spelling", reps: 0, lemma: "가", english: "alpha; beta", senses: null, base: null, rivals: null };
  const none = spellingPrompt(one, [{ lemma: "고", english: "alpha" }], 1, { partial: true });
  assert.equal(none.hint, null); assert.equal(none.english, "alpha; beta (not 고)"); assert.equal(none.unresolved, false);
  // an alternate pair avoids the rival: 가 vs 고 (alpha only): pair beta+gamma has no rival
  const pair = spellingPrompt({ ...one, english: "alpha; beta; gamma" }, [{ lemma: "고", english: "alpha" }], 1, { partial: true });
  assert.equal(pair.english, "beta; gamma"); assert.deepEqual(pair.rivals, []);
  // the third meaning is shown when every pair has the rival
  const third = spellingPrompt({ ...one, english: "alpha; beta; gamma" }, [{ lemma: "고", english: "alpha" }, { lemma: "구", english: "beta" }, { lemma: "기", english: "beta" }], 1, { partial: true });
  assert.equal(third.unresolved, true); // three rivals left, even all three meanings cannot separate them: flagged, still served
  assert.equal(third.english, "alpha; beta");
  // a variant's gloss stays verbatim even when it cannot be separated
  const v = spellingPrompt({ ...one, base: "가", lemma: "가#x1", english: "alpha" }, [{ lemma: "고", english: "alpha" }], 1, { partial: true });
  assert.equal(v.english, "alpha"); assert.equal(v.unresolved, true);
  // a card with two or fewer terms keeps its English verbatim
  assert.equal(spellingPrompt({ ...one, english: "Shovel (tool)" }, [], 1).english, "Shovel (tool)");
});
