// Malmun: spelling and listening reviews against the Worker in ../server (contract: ../shared/api-contract.md).
// api.js = Worker client, offline.js = local queue / undo / sync queue / audio cache, typein.js = grading,
// auth.js = Google sign-in (loaded lazily so a Firebase outage shows a message instead of a blank page).
import { VERSION } from "./version.js";
import * as api from "./api.js";
import * as off from "./offline.js";
import { grade, diff, normalize, renderDiff } from "./typein.js";
import { KINDS, addCounts, dayTotals, addDays, lastDays, futureRange, heatLevel, barScale, fmtDuration, fmtPct, binLabels, binsFor, avgMemory, trueRetention, timeNote, timeAvailable, hourlyFor } from "./stats.js";
import { SEGMENTS, segmentCounts, filterRows, donutArcs, whereText, wordsFailureNote, CHANGE_FILTERS, changeArrow, agoText, canRevert, estimateText, evidenceText, mergeChanges } from "./words-view.js";
import { renderMarkdown, chatTurns, readChatStream, chatChips, packChats, unpackChats } from "./chat.js";

const $ = (id) => document.getElementById(id);
/** Tiny DOM builder; null/undefined/false children are skipped (never rendered as the text "null"). */
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}

let auth = null; // auth.js module
let user = null;
let toastTimer = 0;
const R = { asking: null, marks: {}, card: null, phase: "ask", typed: "", correct: false, token: 0, played: false, loading: true, offlineEmpty: false, audioErr: "" };
const player = $("player");

// ------------------------------------------------------------------ small helpers
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function setBanner(msg) {
  $("banner").hidden = !msg;
  $("banner").textContent = msg || "";
}

function confirmDialog(msg) {
  return new Promise((resolve) => {
    const d = $("confirm");
    $("confirm-msg").textContent = msg;
    d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true });
    d.returnValue = "cancel";
    d.showModal();
  });
}

/** "10m", "5h", "3d" for a time span in ms (button labels). */
function span(ms) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

const settings = () => off.S.meta?.settings ?? {};
const slowOn = () => api.getPref("slow", "0") === "1";

// ------------------------------------------------------------------ gate (signed out, refused, unreachable)
function showGate(title, msg, { signin = false, retry = false, signout = false } = {}) {
  $("boot").hidden = true;
  $("app").hidden = true;
  $("back").hidden = true;
  $("gate").hidden = false;
  $("gate-title").textContent = title;
  $("gate-msg").textContent = msg;
  $("signin").hidden = !signin;
  $("gate-retry").hidden = !retry;
  $("gate-signout").hidden = !signout;
}

function showApp() {
  $("boot").hidden = true;
  $("gate").hidden = true;
  $("app").hidden = false;
}

/** 401 (after the retry) and 403 end up here from anywhere. */
function authProblem(e) {
  if (e.kind === "forbidden") showGate("Not allowed", `${user?.email ?? "This account"} can't use Malmun. Sign out and use another account.`, { signout: true });
  else showGate("Sign in again", "Your sign-in expired or was refused.", { signin: true, signout: true });
}

// ------------------------------------------------------------------ syncing
let refilling = null;

/** Sends what is pending and updates the banner. Never throws; auth problems show the gate. */
async function syncNow() {
  let r;
  try { r = await off.flush(); } catch (e) { authProblem(e); return false; }
  const n = off.pendingCount();
  if (!r.ok) setBanner(`Can't reach the server. Your ${n} unsent answer${n === 1 ? "" : "s"} will sync when you're back online.`);
  else setBanner(null);
  updateCounts();
  return r.ok;
}

/** Flush, then replace the queue with a fresh batch. */
function refill() {
  refilling ??= (async () => {
    try {
      const r = await off.refill();
      if (!r.ok) {
        setBanner(r.error?.kind === "network" || !r.error ? "Can't reach the server. Working from the saved cards." : r.error.message);
        R.offlineEmpty = !off.S.queue.length;
      } else {
        setBanner(null);
        R.offlineEmpty = false;
      }
      return r.ok;
    } catch (e) { authProblem(e); return false; }
  })().finally(() => { refilling = null; });
  return refilling;
}

// ------------------------------------------------------------------ review screen
function updateCounts() {
  const c = off.counts();
  $("c-new").textContent = c.new;
  $("c-learn").textContent = c.learning;
  $("c-review").textContent = c.review;
  const n = off.pendingCount();
  $("c-sync").textContent = n ? `${n} to sync` : "Synced";
  $("undo").disabled = !off.S.history.length;
  $("bad").hidden = R.card?.kind !== "listening";
  const none = !R.card;
  $("suspend").disabled = none;
  $("know").disabled = none;
}

function showCurrent() {
  closeChat();
  stopAudio();
  R.card = off.nextCard();
  if (R.card) R.emptyChecked = false;
  else if (!R.emptyChecked && !R.loading) { onRefresh(); return; } // queue ran dry: ask the server once for what is due now
  R.phase = "ask";
  R.asking = null; // the "What tripped you up?" step belongs to one card
  R.marks = {}; // words re-marked in the popup while this card is on screen (lemma -> status)
  R.shownAt = performance.now(); // answer time starts when the card is shown
  R.typed = "";
  R.correct = false;
  R.played = false;
  R.audioErr = "";
  R.token++;
  renderReview();
  if (R.card?.kind === "listening" && route() === "review") startListening(R.card, R.token); // no sound behind the home screen
}

function renderReview() {
  const card = R.card;
  const area = $("card");
  const dock = $("dock");
  closePopup();
  area.replaceChildren();
  dock.replaceChildren();
  updateCounts();
  if (R.loading) { area.append(el("p", { class: "muted", text: "Loading cards…" })); return; }
  if (!card) { renderDone(area, dock); return; }
  if (card.kind === "spelling") renderSpelling(card, area, dock);
  else renderListening(card, area, dock);
}

function renderDone(area, dock) {
  const m = off.S.meta;
  if (!m) {
    area.append(el("div", { class: "done" }, el("h2", { text: "No cards yet" }),
      el("p", { class: "muted", text: R.offlineEmpty ? "Can't reach the server and nothing is saved on this device." : "Nothing to study right now." })));
    dock.append(el("button", { id: "refresh", type: "button", onclick: onRefresh, text: "Try again" }));
    return;
  }
  const c = m.counts ?? {};
  const step = m.settings?.extra_new_step ?? 10;
  const lines = [];
  if (c.new_left === 0 || c.new_left === undefined) lines.push("You've done today's new cards.");
  if (c.needs_sentences) lines.push(`${c.needs_sentences} listening card${c.needs_sentences === 1 ? " is" : "s are"} waiting for sentences.`);
  area.append(el("div", { class: "done" }, el("h2", { text: "All done for now" }),
    el("p", { class: "muted", text: lines.join(" ") || "Come back when more cards are due." }),
    el("p", { class: "muted", text: `Due later: ${c.review ?? 0} review, ${c.learning ?? 0} learning.` })));
  dock.append(
    el("button", { id: "extra", type: "button", class: "primary", onclick: onExtra, text: `Study ${step} more new cards` }),
    el("button", { id: "refresh", type: "button", onclick: onRefresh, text: "Check for more" }),
  );
}

/** Study all / spelling only / listening only (chosen on the home screen). The queue is refetched for that kind
 *  when online; offline the saved cards are just filtered. */
async function onMode(m) {
  if (m === off.mode()) return showCurrent();
  off.setMode(m);
  R.emptyChecked = false;
  R.loading = true; renderReview();
  await refill();
  R.loading = false;
  showCurrent();
}

async function onRefresh() {
  R.emptyChecked = true; // one check per empty queue, so a server with nothing for us cannot loop
  R.loading = true; renderReview();
  await refill();
  R.loading = false;
  showCurrent();
}

async function onExtra() {
  try {
    if (!(await syncNow())) throw new api.ApiError("network", 0, "Can't reach the server.");
    await api.extraNew();
  } catch (e) {
    if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
    return toast(e.kind === "network" ? "You need to be online to add new cards." : e.message);
  }
  await onRefresh();
}

function ratingRow(card, suggested) {
  const now = Date.now();
  const btn = (id, label, rating, key) => {
    const p = card.preview?.[key];
    const when = p ? span(Math.max(0, p.in ?? p.due - now)) : null; // `in` = the wait when the batch was made (does not shrink while the card is open)
    const hotkey = rating === 1 ? "1" : "2"; // keyboard: 1 = Again, 2 = Good
    return el("button", { id, type: "button", title: `${label} (key ${hotkey})`, class: "rate" + (suggested === rating ? " suggested" : ""), onclick: () => rate(rating) },
      label, when && el("small", { text: when }));
  };
  return el("div", { class: "row" }, btn("again", "Again", 1, "again"), btn("good", "Good", 3, "good"));
}

function renderSpelling(card, area, dock) {
  const p = card.prompt;
  area.append(el("div", { class: "kind", text: "Spelling" }), el("div", { class: "prompt-en", id: "prompt-en", text: p.english }));
  if (p.hint?.pattern) area.append(el("div", { class: "hint", id: "hint", "aria-label": "Hint", text: p.hint.pattern }));
  if (R.phase === "ask") {
    const input = el("input", {
      id: "typed", type: "text", lang: "ko", autocomplete: "off", autocapitalize: "off", spellcheck: "false", enterkeyhint: "done", "aria-label": "Type the Korean word",
      onkeydown: (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); checkSpelling(); } },
    });
    dock.append(input, el("button", { id: "check", type: "button", class: "primary", onclick: checkSpelling, onpointerdown: (e) => e.preventDefault(), text: "Check" }));
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
  } else {
    area.append(answerPanel(R.typed, p.ko, R.correct));
    if (p.origin) area.append(originView(p.origin));
    dock.append(ratingRow(card, R.correct ? 3 : 1));
  }
}

/** The checked answer, as in Anki's type-in cards but tidier: right = the word in green with a tick; wrong = what you
 *  typed (wrong letters struck through) above the answer (missing letters marked); nothing typed = just the answer. */
function answerPanel(typed, answer, correct) {
  const d = renderDiff(diff(typed, answer));
  d.typed.id = "diff-typed"; d.answer.id = "diff-answer";
  if (correct) {
    return el("div", { class: "answer-panel ok", id: "answer-panel" },
      el("div", { class: "ap-verdict", id: "verdict", text: "✓ Correct" }), d.answer);
  }
  const row = (label, node) => el("div", { class: "ap-row" }, el("span", { class: "ap-label", text: label }), node);
  return el("div", { class: "answer-panel" + (typed ? " bad" : ""), id: "answer-panel" },
    el("div", { class: "ap-verdict", id: "verdict", text: typed ? "✗ Not quite" : "Answer" }),
    typed ? row("You typed", d.typed) : null,
    row(typed ? "Answer" : "", d.answer));
}

/** A word's origin note (e.g. "금 (金): Gold"), every hanja character a link to its page in Alex's dictionary,
 *  as on his Anki cards. */
function originView(text) {
  const box = el("div", { class: "origin", id: "origin" });
  let plain = "";
  for (const ch of text) {
    if (/\p{Script=Han}/u.test(ch)) {
      if (plain) { box.append(plain); plain = ""; }
      box.append(extLink("hanja-link", hanjaLink(ch), ch, `Words written with ${ch}`));
    } else plain += ch;
  }
  if (plain) box.append(plain);
  return box;
}

function checkSpelling() {
  if (R.phase !== "ask" || !R.card) return;
  const input = $("typed");
  R.typed = normalize(input?.value ?? "");
  R.correct = grade(R.typed, R.card.prompt.ko);
  R.phase = "answered";
  renderReview();
}

function playButtons() {
  return el("div", { class: "audio-row" },
    el("button", { id: "play", type: "button", class: "play" + (R.played ? "" : " attention"), onclick: replay, text: "▶ Play" }),
    el("button", { id: "slow", type: "button", class: "slow", "aria-pressed": String(slowOn()), onclick: toggleSlow, title: "Slow replay", text: "Slow" }));
}

function renderListening(card, area, dock) {
  const p = card.prompt;
  if (R.asking) { renderBlameStep(card, area, dock); return; }
  area.append(el("div", { class: "kind", text: "Listening" }), playButtons());
  if (R.audioErr) area.append(el("div", { class: "muted", id: "audio-err", text: R.audioErr }));
  if (R.phase === "ask") {
    area.append(el("div", { class: "muted", text: "Listen, then show the answer." }));
    dock.append(el("button", { id: "show", type: "button", class: "primary", onclick: showAnswer, text: "Show answer" }));
  } else {
    area.append(el("div", { class: "ans-card" }, el("div", { class: "lbl", text: "KOREAN" }), koBig(p), el("div", { class: "lbl", text: "ENGLISH" }), el("div", { class: "en-line", id: "ans-en", text: p.en })),
      el("div", { class: "word-box" }, el("div", { class: "lbl", text: "WORD" }), el("div", { class: "en-line", id: "ans-word", text: `${baseOf(p.lemma)} · ${p.word}` }),
        p.sense ? el("div", { class: "muted", id: "ans-sense", text: `Meaning here: ${p.sense}` }) : null));
    if (p.sentenceId) area.append(el("button", { type: "button", id: "ask-sentence", class: "ask-sentence", onclick: () => openChat(null), text: "✦ Ask about the whole sentence" }));
    if (p.origin) area.append(originView(p.origin));
    dock.append(el("button", { id: "hide", type: "button", class: "hide-btn", title: "Hide the sentence again (key h)", onclick: hideAnswer, text: "Hide sentence" }), ratingRow(card, null));
  }
}

// ------------------------------------------------------------------ word popup (listening card, answer showing)
const STATE_LABEL = { known: "Known", probable: "Probably known (reviews)", learning: "Learning", unknown: "Unknown", ignored: "Ignored" };
let popup = null; // {lemma, node, anchor, delay}
let popupCloseTimer = 0;
let lastPointer = "mouse";

/** The sentence. With p.segs (and p.words) each word, with its particle or ending, is a coloured .w span; the text stays exactly p.ko. */
function koBig(p) {
  const box = el("div", { class: "ko-big", id: "ans-ko" });
  const segs = (p.segs ?? []).filter((s) => Array.isArray(s) && s[0] >= 0 && s[1] > s[0] && s[1] <= p.ko.length).sort((a, b) => a[0] - b[0]);
  if (!segs.length || !p.words) { box.textContent = p.ko; return box; }
  let at = 0;
  for (const [a, b, lemma] of segs) {
    if (a < at) continue; // overlapping span: ignore
    if (a > at) box.append(p.ko.slice(at, a));
    const w = p.words[lemma];
    box.append(el("span", { class: w ? `w w-${w.state}` : "", "data-lemma": w ? lemma : null, "data-target": w && lemma === p.lemma ? "" : null, "data-start": w ? a : null, "data-end": w ? b : null, text: p.ko.slice(a, b) }));
    at = b;
  }
  if (at < p.ko.length) box.append(p.ko.slice(at));
  return box;
}

function closePopup() {
  clearTimeout(popupCloseTimer);
  if (popup) delete popup.anchor.dataset.open;
  popup?.node.remove();
  popup = null;
}

function wordSpans(lemma) {
  return [...document.querySelectorAll("#ans-ko .w")].filter((n) => n.dataset.lemma === lemma);
}

function positionPopup() {
  if (!popup) return;
  const r = popup.anchor.getBoundingClientRect();
  const n = popup.node;
  const w = n.offsetWidth;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
  // Always below the word (above it would cover the sentence): when there is not enough room the card gets the
  // space that is left and scrolls, as in the extension.
  const MIN_H = 120;
  const top = Math.min(r.bottom + 6, innerHeight - 8 - MIN_H);
  n.style.maxHeight = `${Math.max(MIN_H, innerHeight - top - 8)}px`;
  n.style.left = `${left}px`;
  n.style.top = `${top}px`;
}

// Links into Alex's dictionary site (the same ones the Smarter Subtitles extension uses).
const DICT_URL = "https://alexknight0.github.io/korean-dict/";
/** A word's real spelling: a variant (one meaning of a word, learned on its own) is keyed "<word>#<sense>". */
const baseOf = (lemma) => String(lemma ?? "").split("#")[0];
const dictLink = (lemma) => `${DICT_URL}#w=${encodeURIComponent(baseOf(lemma).normalize("NFC").replace(/[\s^-]/g, ""))}`;
const hanjaLink = (c) => `${DICT_URL}#h=${encodeURIComponent(c)}`;
const extLink = (cls, href, text, title) => el("a", { class: cls, href, target: "_blank", rel: "noopener", title, text });

/** The dictionary's meanings as one numbered list (like the Android popup): the gloss, its part of speech, its English
 *  definitions and the homonym's hanja, every meaning expanded. Without a list, the short gloss. */
const POS_NAMES = { "n.": "noun", "pron.": "pronoun", "v.": "verb", "adj.": "adjective", "adv.": "adverb", "aux. v.": "auxiliary verb", "aux. adj.": "auxiliary adjective",
  "det.": "determiner", "num.": "numeral", "interj.": "interjection", "conj.": "conjunction", "part.": "particle", "suf.": "suffix", "pref.": "prefix" };

function meaningsView(info) {
  const ms = info.meanings ?? [];
  if (!ms.length) return el("div", { class: "wc-en", text: info.en || "No meaning found" });
  return el("ol", { class: "wc-meanings" }, ms.map((m) => el("li", { class: "wc-meaning" },
    el("div", { class: "wc-mtop" },
      el("span", { class: "wc-mg", text: m.g }),
      m.p ? el("span", { class: "wc-mp", text: m.p, title: POS_NAMES[m.p] ?? m.p }) : null),
    (m.d ?? []).length || m.h ? el("div", { class: "wc-mbody" },
      (m.d ?? []).length ? el("ul", { class: "wc-mdefs" }, m.d.map((d) => el("li", { text: d }))) : null,
      m.h ? hanjaOfMeaning(m.h, info.hanja ?? []) : null) : null)));
}

/** The hanja of one meaning: its spelling and a row per character; a spelling with no character details (a loanword's
 *  origin such as "solo") is shown as plain text. */
function hanjaOfMeaning(spelling, details) {
  const d = details.find((x) => x.sp === spelling);
  return d ? hanjaView(d) : el("div", { class: "wc-hanja" }, el("div", { class: "wc-hanja-word", text: spelling }));
}

/** One hanja spelling: the spelling, then a row per character: the character (a link to its dictionary page), its reading, its meaning. */
function hanjaView(h) {
  const rows = (h.ch ?? []).flatMap(([c, reading, meaning]) => [
    extLink("wc-hanja-char", hanjaLink(c), c, `Words written with ${c}`),
    el("span", { class: "wc-hanja-reading", text: reading }),
    el("span", { class: "wc-hanja-meaning", text: meaning }),
  ]);
  return el("div", { class: "wc-hanja" }, el("div", { class: "wc-hanja-word", text: h.sp }), rows.length ? el("div", { class: "wc-hanja-rows" }, rows) : null);
}

function renderPopup() {
  if (!popup || !R.card) return;
  const info = R.card.prompt.words?.[popup.lemma];
  if (!info) return closePopup();
  const online = navigator.onLine !== false;
  const btn = (status, label) => el("button", {
    type: "button", "data-status": status, "aria-pressed": String(info.state === status),
    onclick: () => changeWord(popup.lemma, status),
  }, label);
  // replaceChildren turns a null into the text "null", so the lists are filtered first.
  // Fixed at the top: the word and the Dictionary link (the sentence stays visible above the card). Only the meanings
  // scroll. Fixed at the bottom: the state buttons, Ask AI and notes.
  const head = el("div", { class: "wc-head" },
    el("div", { class: "wc-title" },
      el("div", { class: "wc-lemma", text: baseOf(popup.lemma) }),
      info.base && info.en ? el("div", { class: "muted wc-sense", text: `separate meaning: ${info.en}` }) : null),
    extLink("wc-dict", dictLink(popup.lemma), "Dictionary ↗", `Open ${baseOf(popup.lemma)} in the dictionary`));
  const body = el("div", { class: "wc-body" }, ...[
    meaningsView(info),
    ...((info.meanings ?? []).length ? [] : (info.hanja ?? []).map(hanjaView)), // with a meaning list the hanja are inside the meanings
  ].filter(Boolean));
  const foot = el("div", { class: "wc-foot" }, ...[
    // The pressed Known / Learning / Unknown button already says the state; only probably known and ignored have none.
    info.state === "probable" || info.state === "ignored" ? el("div", { class: `wc-state w-${info.state}`, text: STATE_LABEL[info.state] ?? info.state }) : null,
    el("div", { class: "wc-buttons" }, btn("known", "Known"), btn("learning", "Learning"), btn("unknown", "Unknown")),
    R.card.prompt.sentenceId ? el("button", { type: "button", class: "wc-ask", disabled: online ? null : true, onclick: () => openChat(popup.anchor) }, "✦ Ask AI") : null,
    popup.delay ? el("div", { class: "wc-note wc-delay", text: popup.delay }) : null,
  ].filter(Boolean));
  const scrolled = popup.node.querySelector(".wc-body")?.scrollTop ?? 0; // a re-render (a state change) must not jump back to the top
  popup.node.replaceChildren(head, body, foot);
  positionPopup();
  body.scrollTop = scrolled;
}

function openPopup(anchor) {
  const lemma = anchor.dataset.lemma;
  if (popup?.lemma === lemma && popup.anchor === anchor) return;
  const delay = popup?.lemma === lemma ? popup.delay : null;
  closePopup();
  const node = el("div", { id: "word-card", class: "word-card", role: "dialog", "aria-label": "Word" });
  // Clicking inside never moves keyboard focus, so 1 / 2 / Space / r keep working.
  node.addEventListener("pointerdown", (e) => e.preventDefault());
  node.addEventListener("pointerenter", () => clearTimeout(popupCloseTimer));
  node.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") scheduleClose(); });
  document.body.append(node);
  popup = { lemma, node, anchor, delay };
  anchor.dataset.open = "";
  renderPopup();
}

function scheduleClose() {
  clearTimeout(popupCloseTimer);
  popupCloseTimer = setTimeout(closePopup, 250);
}

/** Known / Learning / Unknown: shown at once (spans, popup, saved cards) and sent in the background, also offline. */
function changeWord(lemma, status) {
  off.queueWordState(lemma, status);
  if (R.card?.kind === "listening") R.marks[baseOf(lemma)] = status;
  for (const n of wordSpans(lemma)) n.className = `w w-${status}`;
  if (popup?.lemma === lemma) { popup.delay = null; renderPopup(); }
  syncNow();
}

/** What the server made of listening answers (called from the flush): Hard instead of Again, who took the blame, words set to learning. */
off.hooks.onBlame = (list) => {
  const parts = [];
  for (const b of list) {
    if (b.result === "good") continue;
    const names = (b.culprits ?? []).filter((c) => c.share >= 0.2).slice(0, 3).map((c) => baseOf(c.lemma));
    let t = b.result === "hard" ? "Counted as Hard, not Again" : "Counted as Again";
    if (names.length) t += `. Tripped you up: ${names.join(", ")}`;
    if (b.demoted?.length) t += `. Set to learning: ${b.demoted.map(baseOf).join(", ")}`;
    parts.push(t);
  }
  if (parts.length) toast(parts.at(-1));
};

/** The server's answer for a queued word change (called from the flush): a newer tap for the same word wins over it. */
off.hooks.onWordState = (r) => {
  if (r.applied === false) { toast("The server has word changes switched off."); return; }
  if (!off.hasPendingState(r.lemma)) {
    off.setWordState(r.lemma, r.state);
    if (R.card) for (const p of [R.card.prompt, ...(R.card.prompt.alts ?? [])]) if (p.words?.[r.lemma]) p.words[r.lemma].state = r.state;
    for (const n of wordSpans(r.lemma)) n.className = `w w-${r.state}`;
  }
  if (popup?.lemma === r.lemma) {
    popup.delay = r.delay?.delayed ? `Pushed back: needs ${r.delay.required_days} days (was ${r.delay.previous})` : null;
    renderPopup();
  }
};

// Mouse: hover opens, leaving closes (unless the pointer moved onto the card). Touch: tap toggles, a tap elsewhere closes.
const answerWord = (t) => (t instanceof Element ? t.closest("#ans-ko .w") : null);
document.addEventListener("pointerover", (e) => {
  const w = answerWord(e.target);
  if (w && e.pointerType === "mouse") { clearTimeout(popupCloseTimer); openPopup(w); }
});
document.addEventListener("pointerout", (e) => {
  if (answerWord(e.target) && e.pointerType === "mouse") scheduleClose();
});
document.addEventListener("pointerdown", (e) => {
  lastPointer = e.pointerType;
  if (popup && !answerWord(e.target) && !popup.node.contains(e.target)) closePopup();
});
document.addEventListener("click", (e) => {
  const w = answerWord(e.target);
  if (!w || lastPointer === "mouse") return;
  if (popup?.anchor === w) closePopup(); else openPopup(w);
});
window.addEventListener("resize", positionPopup);
window.addEventListener("online", renderPopup);
window.addEventListener("offline", renderPopup);

// ------------------------------------------------------------------ Ask AI (a streamed Gemini chat about a word of the sentence)
// Like Android's ChatSheet: the sentence with the word marked stays on top, the answer streams in below (Markdown as
// DOM nodes, never innerHTML), follow-ups go in the box at the bottom. Chats are kept per word (or per sentence, for "Ask
// about the whole sentence") so reopening shows them again, and are saved in localStorage (the newest 40) so they survive
// closing the page.
const CHATS_KEY = "chats";
const convs = unpackChats(api.getPref(CHATS_KEY, "[]")); // key -> {key, sentenceId, start, end, lemma, ko, en, t, messages: [{role, text, error?, stopped?}], streaming, ctrl}; a whole-sentence chat has no start/end/lemma
const saveChats = () => api.setPref(CHATS_KEY, JSON.stringify(packChats(convs)));
let chat = null; // {conv, node, list, input, send, again, stick}

const chatOpen = () => !!chat;

/** Opens the chat about a word of the sentence (anchor = its .w span), or about the whole sentence (no anchor). */
function openChat(anchor) {
  const p = R.card?.prompt;
  const start = anchor ? Number(anchor.dataset.start) : undefined, end = anchor ? Number(anchor.dataset.end) : undefined;
  if (!p?.sentenceId || (anchor && (!Number.isInteger(start) || !Number.isInteger(end)))) return;
  const lemma = anchor?.dataset.lemma;
  const key = anchor ? `${p.sentenceId}:${start}:${lemma}` : `${p.sentenceId}:all`;
  let conv = convs.get(key);
  if (!conv) { conv = { key, sentenceId: p.sentenceId, start, end, lemma, ko: p.ko, en: p.en ?? "", messages: [], streaming: false, ctrl: null }; convs.set(key, conv); }
  conv.t = Date.now();
  closePopup();
  closeChat();
  const ko = el("div", { class: "chat-ko" }, ...(anchor ? [conv.ko.slice(0, start), el("mark", { text: conv.ko.slice(start, end) }), conv.ko.slice(end)] : [conv.ko]));
  const list = el("div", { class: "chat-messages", id: "chat-messages" });
  const input = el("input", { type: "text", id: "chat-input", class: "chat-input", placeholder: "Ask a follow-up question", autocomplete: "off", enterkeyhint: "send" });
  const send = el("button", { type: "button", id: "chat-send", class: "primary", onclick: () => (conv.streaming ? stopChat() : sendChat()) });
  const again = el("button", { type: "button", id: "chat-again", class: "chat-icon", title: "Ask again", "aria-label": "Ask again", onclick: askAgain, text: "↻" });
  const node = el("div", { id: "chat", class: "chat", role: "dialog", "aria-label": "Ask AI" },
    el("div", { class: "chat-panel" },
      el("div", { class: "chat-head" },
        el("span", { class: "chat-spark", text: "✦" }),
        el("div", { class: "chat-title" }, el("div", { text: "Ask AI" }), el("div", { class: "chat-lemma", id: "chat-lemma", text: lemma ?? "Whole sentence" })),
        again,
        el("button", { type: "button", id: "chat-close", class: "chat-icon", title: "Close", "aria-label": "Close", onclick: closeChat, text: "✕" })),
      el("div", { class: "chat-context" }, ko, conv.en ? el("div", { class: "chat-en", text: conv.en }) : null),
      list,
      el("form", { class: "chat-form", onsubmit: (e) => { e.preventDefault(); if (!conv.streaming) sendChat(); } }, input, send)));
  list.addEventListener("scroll", () => { if (chat) chat.stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40; });
  node.addEventListener("pointerdown", (e) => { if (e.target === node) closeChat(); }); // the dim area outside the panel
  document.body.append(node);
  chat = { conv, node, list, input, send, again, stick: true };
  renderChat();
  if (!conv.messages.length && !conv.streaming) askChat(conv);
}

function closeChat() {
  if (!chat) return;
  chat.node.remove();
  chat = null; // an answer still coming in is kept for when the chat is opened again
}

/** Redraws the messages and the buttons of the open chat (the input box is left alone, so typing is never lost). */
function renderChat() {
  if (!chat) return;
  const { conv, list } = chat;
  const waiting = conv.streaming && conv.messages.at(-1)?.role !== "model";
  const last = conv.messages.length - 1;
  list.replaceChildren(...conv.messages.map((m, i) => {
    if (m.role === "user") return el("div", { class: "chat-msg chat-user", text: m.text });
    const body = el("div", { class: "chat-msg chat-model" }, el("div", { class: "chat-who", text: "Gemini" }));
    if (m.error) {
      body.append(el("div", { class: "chat-error", id: "chat-error", text: m.text }),
        el("button", { type: "button", id: "chat-retry", onclick: retryChat, text: "Try again" }));
    } else {
      const md = el("div", { class: "chat-md" });
      md.append(renderMarkdown(m.text));
      body.append(md);
      if (m.stopped) body.append(el("div", { class: "chat-stopped", text: "(stopped)" }));
      if (conv.streaming && i === last) md.classList.add("writing");
    }
    return body;
  }), ...(waiting ? [el("div", { class: "chat-thinking", id: "chat-thinking", text: "Thinking" })] : [])); // (a null child would show as the text "null")
  if (chat.stick) list.scrollTop = list.scrollHeight;
  const blocked = conv.messages.at(-1)?.error || !conv.messages.length;
  chat.input.disabled = conv.streaming || !!blocked;
  chat.send.textContent = conv.streaming ? "Stop" : "Send";
  chat.send.disabled = !conv.streaming && !!blocked;
  chat.again.disabled = conv.streaming || !conv.messages.length;
  // Suggested follow-ups under the last finished answer (a fixed list, see chat.js chatChips).
  const lastMsg = conv.messages.at(-1);
  if (!conv.streaming && lastMsg?.role === "model" && !lastMsg.error && lastMsg.text.trim()) {
    list.append(el("div", { class: "chat-chips", id: "chat-chips" }, ...chatChips(conv.lemma == null).map((q) =>
      el("button", { type: "button", class: "chat-chip", onclick: () => askChip(q), text: q }))));
    if (chat.stick) list.scrollTop = list.scrollHeight;
  }
}

/** A suggested question works like typing it into the box. */
function askChip(q) {
  const conv = chat?.conv;
  if (!conv || conv.streaming) return;
  chat.stick = true;
  askChat(conv, [...conv.messages.filter((m) => !m.error), { role: "user", text: q }]);
}

function sendChat() {
  const conv = chat?.conv;
  const t = chat?.input.value.trim();
  if (!conv || !t || conv.streaming) return;
  chat.input.value = "";
  chat.stick = true;
  askChat(conv, [...conv.messages.filter((m) => !m.error), { role: "user", text: t }]);
}

/** Asks the first question again from scratch (a new answer; the follow-ups are dropped). */
function askAgain() {
  const conv = chat?.conv;
  if (!conv || conv.streaming) return;
  chat.stick = true;
  askChat(conv, []);
}

/** Retries after a failed answer. */
function retryChat() {
  const conv = chat?.conv;
  if (!conv || conv.streaming) return;
  let msgs = conv.messages.filter((m) => !m.error);
  while (msgs.length && msgs.at(-1).role === "model") msgs = msgs.slice(0, -1);
  askChat(conv, msgs);
}

function stopChat() {
  const conv = chat?.conv;
  if (!conv?.streaming) return;
  conv.ctrl?.abort();
  conv.streaming = false;
  const last = conv.messages.at(-1);
  if (last?.role === "model") last.stopped = true;
  conv.messages = conv.messages.filter((m) => m.role !== "model" || m.text.trim());
  saveChats();
  renderChat();
}

async function askChat(conv, messages = conv.messages) {
  conv.ctrl?.abort();
  const ctrl = new AbortController();
  conv.ctrl = ctrl;
  conv.messages = messages;
  conv.streaming = true;
  renderChat();
  const live = () => conv.ctrl === ctrl && !ctrl.signal.aborted; // not stopped, and not replaced by a newer question
  const fail = (text) => {
    if (!live()) return;
    const last = conv.messages.at(-1);
    if (last?.role === "model" && !last.error) conv.messages = [...conv.messages.slice(0, -1), ...(last.text.trim() ? [{ ...last, stopped: true }] : [])];
    conv.messages = [...conv.messages, { role: "model", text, error: true }];
    conv.streaming = false;
    saveChats();
    renderChat();
  };
  try {
    const word = conv.lemma == null ? {} : { start: conv.start, end: conv.end, lemma: conv.lemma }; // no word = the whole sentence
    const res = await api.chatRaw({ sentence: conv.sentenceId, ...word, messages: chatTurns(messages) }, ctrl.signal);
    const end = await readChatStream(res, (ev) => {
      if (!live()) return;
      const last = conv.messages.at(-1);
      conv.messages = last?.role === "model" && !last.error ? [...conv.messages.slice(0, -1), { ...last, text: last.text + ev.d }] : [...conv.messages, { role: "model", text: ev.d }];
      renderChat();
    });
    if (!live()) return;
    if (end.error) return fail(end.error);
    conv.streaming = false;
    saveChats();
    renderChat();
  } catch (e) {
    if (!live()) return;
    if (e.kind === "unauthorized" || e.kind === "forbidden") authProblem(e);
    fail(e.kind === "network" || !e.kind ? "Can't reach the server." : e.message);
  }
}

/** Hide the sentence again after revealing it by accident (listening cards; the audio and the 1 / 2 keys still work). */
function hideAnswer() {
  if (R.phase !== "answered" || R.card?.kind !== "listening") return;
  closePopup();
  R.phase = "ask";
  renderReview();
}

function showAnswer() {
  if (R.phase !== "ask") return;
  R.phase = "answered";
  renderReview(); // the audio keeps playing and Play still works
}

// ------------------------------------------------------------------ audio
function stopAudio() {
  try { player.pause(); } catch {}
}

function applyRate() {
  player.playbackRate = slowOn() ? Number(settings().slow_replay_rate) || 0.7 : 1;
}

async function startListening(card, token) {
  try {
    const url = await off.audioUrl(card);
    if (token !== R.token) return; // moved on to another card
    if (player.dataset.url) URL.revokeObjectURL(player.dataset.url);
    player.dataset.url = url;
    player.src = url;
  } catch (e) {
    if (token !== R.token) return;
    R.audioErr = e.kind === "network" ? "Audio isn't saved on this device and you're offline." : "Couldn't load the audio.";
    renderReview();
    return;
  }
  applyRate();
  try {
    await player.play(); // autoplay once on open
    if (token === R.token) { R.played = true; $("play")?.classList.remove("attention"); }
  } catch {
    if (token === R.token) $("play")?.classList.add("attention"); // blocked by the autoplay policy: ask for a tap
  }
}

async function replay() {
  if (!player.src) { toast(R.audioErr || "Audio isn't ready yet."); return; }
  applyRate();
  try { player.currentTime = 0; } catch {}
  try { await player.play(); R.played = true; $("play")?.classList.remove("attention"); } catch { toast("Couldn't play the audio."); }
}

function toggleSlow() {
  api.setPref("slow", slowOn() ? "0" : "1");
  $("slow").setAttribute("aria-pressed", String(slowOn()));
  applyRate();
}

// ------------------------------------------------------------------ answering and the other actions
/** Keys 1 / 2 rate a listening card straight away (before or after Show answer); a spelling card once it is checked. */
function canRateNow() {
  return !!R.card && !R.loading && (R.card.kind === "listening" || R.phase === "answered");
}

/** The words the user set in the popup that the server should know about with this answer: `during` = made while this card was
 *  on screen, otherwise a change still waiting in the offline queue from an earlier card. Both override the state the batch had. */
function currentMarks(card) {
  const bases = new Set(Object.keys(card.prompt.words ?? {}).map(baseOf));
  const out = [];
  for (const [lemma, status] of Object.entries(R.marks)) if (bases.has(lemma)) out.push({ lemma, status, during: true });
  for (const o of off.S.ops) {
    const b = o.type === "state" ? baseOf(o.lemma) : null;
    if (b && bases.has(b) && !(b in R.marks) && ["known", "learning", "unknown"].includes(o.status)) out.push({ lemma: b, status: o.status, during: false });
  }
  return out.slice(0, 12);
}

/** The sentence's words other than the target, in order (surface form shown, base lemma sent), for the "What tripped you up?" step. */
function culpritChoices(card) {
  const p = card.prompt;
  const target = baseOf(p.lemma ?? card.lemma);
  const seen = new Set();
  const out = [];
  const segs = (p.segs ?? []).filter((s) => Array.isArray(s) && s[1] > s[0] && s[1] <= p.ko.length).sort((a, b) => a[0] - b[0]);
  for (const [a, b, lemma] of segs) {
    const w = p.words?.[lemma];
    const base = baseOf(lemma);
    if (!w || w.state === "ignored" || base === target || seen.has(base)) continue;
    seen.add(base);
    out.push({ lemma: base, text: p.ko.slice(a, b), state: R.marks[base] ?? w.state });
  }
  return out;
}

function rate(rating, blame) {
  const card = R.card;
  if (!card || !canRateNow()) return;
  const redo = R.redoMs?.cardId === card.id ? R.redoMs.ms : null; // after an undo the answer keeps its first time
  R.redoMs = null;
  const ms = redo ?? Math.min(60000, Math.max(0, Math.round(performance.now() - (R.shownAt ?? performance.now()))));
  if (card.kind === "listening" && card.prompt.sentenceId) {
    const marks = currentMarks(card);
    // After an Again on a listening card: ask what tripped you up. Not when a word was just re-marked as learning/unknown (that is the
    // answer already) or the sentence has no word data (old sentences); Enter / Space / Esc skip it.
    const remarked = marks.some((m) => m.during && m.status !== "known");
    if (rating === 1 && blame === undefined && !remarked && culpritChoices(card).length) {
      R.asking = { ms };
      closePopup();
      renderReview();
      return;
    }
    R.asking = null;
    off.answer(card, rating, { sentenceId: card.prompt.sentenceId, ms, ...(blame ? { blame } : {}), ...(marks.length ? { marks } : {}) });
  } else {
    off.answer(card, rating, { ...(card.kind === "spelling" ? { typed: R.typed } : { sentenceId: card.prompt.sentenceId }), ms });
  }
  showCurrent();
  syncNow();
}

/** The optional step after Again on a listening card: tap the word (or the cause) that tripped you up, or skip. Keys: 1-9 a word,
 *  t the word itself, s speed / grammar, Enter / Space / Esc skip, z goes back to the card. */
function renderBlameStep(card, area, dock) {
  const p = card.prompt;
  const choices = culpritChoices(card);
  const pick = (blame) => rate(1, blame);
  area.append(el("div", { class: "kind", text: "Listening" }),
    el("div", { class: "blame-step", id: "blame-step" },
      el("h2", { class: "blame-title", text: "What tripped you up?" }),
      el("div", { class: "blame-sentence ko", id: "blame-ko", text: p.ko }),
      el("div", { class: "blame-words", id: "blame-words" }, ...choices.slice(0, 9).map((c, i) =>
        el("button", { type: "button", class: `blame-chip w-${c.state}`, "data-lemma": c.lemma, title: `Key ${i + 1}`, onclick: () => pick({ kind: "word", lemma: c.lemma }) },
          el("small", { text: String(i + 1) }), c.text))),
      el("div", { class: "blame-other" },
        el("button", { type: "button", id: "blame-target", onclick: () => pick({ kind: "target" }), title: "Key t" }, `The word itself: ${baseOf(p.lemma ?? card.lemma)}`),
        el("button", { type: "button", id: "blame-speed", onclick: () => pick({ kind: "speed" }), title: "Key s" }, "Speed or grammar"))));
  dock.append(el("button", { type: "button", id: "blame-skip", class: "primary", onclick: () => pick(null), text: "Skip" }));
}

/** Back from the step to the card (nothing was answered). */
function cancelBlameStep() {
  R.asking = null;
  renderReview();
}

function onUndo() {
  if (R.asking) { cancelBlameStep(); return; }
  const last = off.S.history.at(-1);
  if (!off.undo()) return;
  R.redoMs = last?.ms !== undefined ? { cardId: last.card.id, ms: last.ms } : null; // the redo answer keeps this time
  showCurrent();
  toast("Undid the last answer");
  syncNow();
}

async function onWordAction(type) {
  const card = R.card;
  if (!card) return;
  const ok = await confirmDialog(type === "known"
    ? `Mark ${baseOf(card.lemma)} as known? Both its cards are removed from your reviews.`
    : `Suspend ${baseOf(card.lemma)}? It stops appearing and is marked ignored.`);
  if (!ok || R.card !== card) return;
  off.wordAction(card.lemma, type);
  showCurrent();
  syncNow();
}

function onBad() {
  const card = R.card;
  if (card?.kind !== "listening") return;
  off.badSentence(card);
  showCurrent();
  toast("Sentence removed");
  syncNow();
}

$("undo").addEventListener("click", onUndo);
$("bad").addEventListener("click", onBad);
$("suspend").addEventListener("click", () => onWordAction("suspend"));
$("know").addEventListener("click", () => onWordAction("known"));

document.addEventListener("keydown", (e) => {
  if (chat && e.key === "Escape") { closeChat(); return; }
  if (e.repeat || e.metaKey || e.altKey || $("app").hidden || route() !== "review" || $("confirm").open || chat) return;
  const inInput = e.target instanceof HTMLInputElement;
  if (R.asking && !e.ctrlKey && !inInput) {
    const k = e.key.toLowerCase();
    const choices = culpritChoices(R.card);
    if (/^[1-9]$/.test(k) && choices[Number(k) - 1]) rate(1, { kind: "word", lemma: choices[Number(k) - 1].lemma });
    else if (k === "t") rate(1, { kind: "target" });
    else if (k === "s") rate(1, { kind: "speed" });
    else if (k === "z") cancelBlameStep();
    else if (k === "enter" || k === " " || k === "escape") rate(1, null);
    else return;
    e.preventDefault();
    return;
  }
  if ((e.ctrlKey && e.key === "z") || (!inInput && e.key === "z")) { e.preventDefault(); onUndo(); return; }
  if (inInput || e.ctrlKey || !R.card) return;
  if (R.card.kind === "listening" && (e.key === "r" || e.key === "R")) { replay(); return; }
  if (R.card.kind === "listening" && (e.key === "h" || e.key === "H")) { hideAnswer(); return; }
  if (e.key === "Enter" || e.key === " ") {
    if (e.target instanceof HTMLButtonElement) return; // let a focused button do its own thing
    e.preventDefault();
    if (R.phase === "ask") { if (R.card.kind === "listening") showAnswer(); }
    else rate(R.card.kind === "spelling" && !R.correct ? 1 : 3);
  } else if (e.key === "1" && canRateNow()) rate(1);
  else if (e.key === "2" && canRateNow()) rate(3);
});

// ------------------------------------------------------------------ home
const MODE_ICON = { all: "✦", spelling: "가", listening: "♪" };
const MODE_INFO = [
  ["all", "Mixed", "Spelling and listening cards together"],
  ["spelling", "Spelling", "See the English, type the Korean"],
  ["listening", "Listening", "Hear sentences, check you understood"],
];

/** The home screen, like Anki's deck list: one row per way of studying with its new / learning / review counts,
 *  then today's numbers and the way to stats and options. Counts come from GET /overview (the last answer is kept
 *  for offline use). */
async function renderHome() {
  const box = $("screen-home");
  const draw = (ov, note) => {
    const m = ov?.modes;
    const n = (x) => (m ? String(x) : "–");
    const done = ov?.reviews_done_today ?? 0;
    const total = done + (ov?.remaining_today ?? 0);
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const rate = ov?.retention_30d?.rate;
    const streak = ov?.streak_days;
    const chip = (value, label, id) => el("div", { class: "chip", id }, el("b", { text: value }), el("span", { text: label }));
    box.replaceChildren(
      el("div", { class: "home" },
        el("div", { class: "home-title" }, el("b", { text: "Malmun" }), el("span", { class: "ko", text: "말문" }),
          streak ? el("span", { class: "streak", id: "home-streak", text: `${streak}-day streak` }) : null),
        ov ? el("div", { class: "today-card", id: "today-card" },
          el("div", { class: "tc-top" }, el("span", {}, el("b", { text: String(done) }), ` of ${total} done today`), el("span", { text: total > done ? `~${ov.minutes_left ?? 0} min left` : "all done" })),
          el("div", { class: "tc-track" }, el("i", { style: `width:${pct}%` }))) : null,
        el("div", { class: "home-modes", id: "home-modes" }, MODE_INFO.map(([key, title, sub]) => {
          const c = m?.[key] ?? {};
          return el("button", { type: "button", class: "mode-row" + (off.mode() === key ? " last" : ""), "data-mode": key, onclick: () => startMode(key) },
            el("span", { class: `mr-icon mr-icon-${key}`, "aria-hidden": "true", text: MODE_ICON[key] }),
            el("span", { class: "mr-text" }, el("span", { class: "mr-title", text: title }), el("span", { class: "mr-sub", text: sub })),
            el("span", { class: "mr-counts" },
              el("b", { class: "c-new", title: "New", text: n(c.new ?? 0) }),
              el("b", { class: "c-learn", title: "Learning", text: n(c.learning ?? 0) }),
              el("b", { class: "c-review", title: "Review", text: n(c.review ?? 0) })));
        })),
        el("div", { class: "home-legend muted" }, el("span", { class: "c-new", text: "New" }), " · ", el("span", { class: "c-learn", text: "Learning" }), " · ", el("span", { class: "c-review", text: "Review" })),
        note ? el("p", { class: "muted", text: note }) : null,
        ov ? el("div", { class: "home-today" },
          chip(String(ov.known ?? 0), "known words"),
          chip(`${ov.introduced_today ?? 0}/${ov.new_limit ?? 0}`, "new today"),
          chip(rate == null ? "–" : `${Math.round(rate * 100)}%`, "retention")) : null,
        el("div", { class: "home-links" },
          el("a", { href: "#words", class: "btn", text: "Words" }),
          el("a", { href: "#stats", class: "btn", text: "Stats" }),
          el("a", { href: "#settings", class: "btn", text: "Options" }),
          el("a", { href: "#devices", class: "btn", text: "Phone" }))));
  };
  let cached = null;
  try { cached = JSON.parse(api.getPref("overview", "null")); } catch {}
  draw(cached, cached ? null : "Loading…");
  let ov;
  try {
    await syncNow();
    ov = await api.getOverview();
  } catch (e) {
    if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
    if (route() === "home") draw(cached, "Can't reach the server. These counts may be old.");
    return;
  }
  api.setPref("overview", JSON.stringify(ov));
  if (route() === "home") draw(ov, null);
}

/** A row on the home screen: study that way. */
function startMode(m) {
  const switching = m !== off.mode();
  location.hash = "#review"; // showRoute shows the card on screen…
  if (switching) onMode(m); // …and a new kind refetches the queue
}

// ------------------------------------------------------------------ words
const WORD_GROUPS = [["studying", "Studying now"], ["next", "Up next"], ["waiting", "Waiting for sentences"], ["problems", "Problems"]];
const CARD_STATES = ["New", "Learning", "Review", "Relearning"];
const CARD_CLASS = ["c-new", "c-learn", "c-review", "c-learn"]; // Anki colours: relearning is red like learning

function dueText(due, now) {
  if (due == null) return "";
  const ms = due - now;
  if (ms <= 0) return "due now";
  if (ms < 3600e3) return `due in ${Math.max(1, Math.round(ms / 60e3))} min`;
  if (ms < 86400e3) return `due in ${Math.round(ms / 3600e3)} h`;
  return `due in ${Math.round(ms / 86400e3)} d`;
}

function etaText(w) {
  if (w.queue_position == null) return "";
  const when = w.eta_days == null ? "" : w.eta_days === 0 ? "today" : w.eta_days === 1 ? "tomorrow"
    : new Date(`${w.eta_day}T12:00:00`).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" });
  return `#${w.queue_position}${when ? ` · about ${when}` : ""}`;
}

function issueText(w) {
  switch (w.issue) {
    case "suspended": return `Suspended${w.reason ? ` (${w.reason})` : ""}`;
    case "no_cards": return "Not in Malmun yet, run malmun-sync";
    case "no_sentences": return "Needs sentences, run malmun-sync";
    case "few_sentences": return `Only ${w.sentences.servable} sentence${w.sentences.servable === 1 ? "" : "s"}`;
    case "sentences_failed": return "Sentences failed or invalid";
    default: return "";
  }
}

/** "Writing sentences 8/15" and so on: the stage line of a word in the newest generation run (`gen` of GET /words). */
function genText(g) {
  const frac = g.n != null && g.total ? ` ${g.n}/${g.total}` : "";
  switch (g.stage) {
    case "queued": return "Queued";
    case "sentences": return `Writing sentences${frac}`;
    case "audio": return `Making audio${frac}`;
    case "uploading": return "Uploading";
    case "done": return "Done";
    case "failed": return `Failed${g.reason ? `: ${g.reason}` : ""}`;
    default: return g.stage;
  }
}

function durationText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** The lines of a delete confirm: what will be lost (from GET /words/:lemma/delete-info). */
function deleteLines(info) {
  const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const out = [];
  const parts = [];
  if (info.cards) parts.push(n(info.cards, "card"));
  if (info.reviews) parts.push(n(info.reviews, "review"));
  if (info.sentences) parts.push(`${n(info.sentences, "sentence")}${info.audio ? " with audio" : ""}`);
  out.push(parts.length ? `You will lose ${parts.join(", ")}, and the review history and stats for it.` : "It has no cards or reviews in Malmun yet.");
  if (info.variants?.length) out.push(`Its separate ${info.variants.length === 1 ? "meaning goes" : "meanings go"} too: ${info.variants.map((v) => v.gloss).join(", ")}.`);
  if (info.in_vocab) out.push("It is also removed from your vocabulary, so Smarter Subtitles and the dictionary stop marking it.");
  out.push("This can't be undone.");
  return out;
}

/** Filter and search state of the Words page: kept while the page redraws (the poll, the cached copy, an action). */
const WORDS_UI = { segment: null, q: "", open: new Set(), last: null, evidence: new Map() };
const CARD_SHORT = ["", "Lrn", "Rev", "Rel"];

/** The short text at the end of a row: the nearest due ("3d", "now"), the queue place or a reason. */
function shortWhere(w, now) {
  if (w.issue === "suspended") return "paused";
  const due = w.cards.filter((c) => c.state !== 0 && c.due != null).map((c) => c.due);
  if (due.length) {
    const ms = Math.min(...due) - now;
    return ms <= 0 ? "now" : ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))}m` : ms < 86400e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;
  }
  if (w.issue === "no_cards") return "no cards";
  if (w.queue_position) return `#${w.queue_position}`;
  return "";
}

/** The donut: one SVG path per non-empty segment (click = filter), the total in the middle. */
function donutSvg(arcs, total, selected, onPick) {
  const R = 46, r = 30, C = 50;
  const pt = (rad, rr) => `${(C + rr * Math.sin(rad)).toFixed(2)} ${(C - rr * Math.cos(rad)).toFixed(2)}`;
  const kids = [];
  if (!arcs.length) kids.push(svg("circle", { cx: C, cy: C, r: (R + r) / 2, fill: "none", "stroke-width": R - r, class: "words-slice-empty" }));
  for (const a of arcs) {
    const full = a.end - a.start > 2 * Math.PI - 1e-6;
    const gap = arcs.length > 1 ? 0.012 : 0;
    const s0 = a.start + gap, e0 = Math.max(s0 + 0.001, a.end - gap), large = e0 - s0 > Math.PI ? 1 : 0;
    const d = full
      ? `M ${pt(0, R)} A ${R} ${R} 0 1 1 ${pt(Math.PI, R)} A ${R} ${R} 0 1 1 ${pt(0, R)} M ${pt(0, r)} A ${r} ${r} 0 1 0 ${pt(Math.PI, r)} A ${r} ${r} 0 1 0 ${pt(0, r)}`
      : `M ${pt(s0, R)} A ${R} ${R} 0 ${large} 1 ${pt(e0, R)} L ${pt(e0, r)} A ${r} ${r} 0 ${large} 0 ${pt(s0, r)} Z`;
    const p = svg("path", { d, class: `words-slice${selected === a.seg ? " selected" : ""}${selected && selected !== a.seg ? " dim" : ""}`, "data-seg": a.seg, "data-n": a.n,
      "fill-rule": "evenodd", tabindex: 0, role: "button", "aria-label": `${SEGMENTS.find((x) => x.id === a.seg).label}: ${a.n}` });
    p.addEventListener("click", () => onPick(a.seg));
    p.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); onPick(a.seg); } });
    kids.push(p);
  }
  const sel = selected ? arcs.find((a) => a.seg === selected) : null;
  kids.push(svg("text", { x: C, y: C - 1, class: "words-donut-n", "text-anchor": "middle" }, document.createTextNode(String(sel ? sel.n : total))));
  kids.push(svg("text", { x: C, y: C + 10, class: "words-donut-l", "text-anchor": "middle" }, document.createTextNode(sel ? SEGMENTS.find((x) => x.id === selected).label.toLowerCase() : "words")));
  return svg("svg", { id: "words-donut", viewBox: "0 0 100 100", class: "words-donut", role: "img", "aria-label": `${total} learning words by group` }, kids);
}

/** The Words page refreshes this often while a run is running and the page is visible (each refresh reads D1: the free plan's daily read budget). */
const WORDS_POLL_MS = 10_000;
let wordsRunning = false; // the last Words answer said a run is running
let wordsTimer = 0; // the auto refresh of the Words page while a run is running (one at a time)

/** The Words page: every word the vocab API has as learning, in groups (GET /words). The last answer is kept for offline use. */
async function renderWords() {
  const box = $("screen-words");
  clearTimeout(wordsTimer);
  /** The run panel: state, source, start, duration, done/planned, Log link, error, Run now. Absent when the Worker is older. */
  const runPanel = (d) => {
    const s = d.sync;
    if (!s) return null;
    const r = s.run;
    const state = r ? r.state : null;
    const end = r ? (state === "running" ? Date.now() : r.finished_at ?? r.updated_at) : 0;
    const btn = el("button", { type: "button", id: "words-run-now", class: "words-run-now", text: "Run now", disabled: !!s.running, onclick: async () => {
      btn.disabled = true;
      try { await api.runSync(); toast("Started"); }
      catch (e) {
        if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
        toast(e.status === 503 ? "Not set up yet" : e.status === 409 ? "Already running" : e.kind === "network" ? "You need to be online to start a run." : e.message);
      }
      if (route() === "words") renderWords();
    } });
    return el("section", { class: "words-run", id: "words-run", "data-state": state || "none" },
      el("div", { class: "words-run-top" },
        el("span", { class: "words-run-chip", id: "words-run-state", text: !r ? "No runs yet" : state === "running" ? "Running" : state === "done" ? "Done" : "Failed" }),
        r ? el("span", { class: "muted", text: r.source === "cloud" ? "Cloud" : "Mac" }) : null,
        r?.run_url ? el("a", { class: "words-run-log", href: r.run_url, target: "_blank", rel: "noopener", text: "Log" }) : null,
        btn),
      r ? el("p", { class: "muted words-run-info", id: "words-run-info",
        text: `Started ${new Date(r.started_at).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" })} · ${durationText(end - r.started_at)} · ${r.done}/${r.planned} words` }) : null,
      state === "failed" ? el("p", { class: "words-run-error", id: "words-run-error", text: r.error || (r.run_url ? "Failed: see the log" : "Failed") }) : null);
  };
  /** One word: a one-line row (state dot, word, english, S and L card badges, short due) and a detail (opened by a tap). */
  const row = (e, d, searching) => {
    const w = e.row;
    const started = w.cards.some((c) => c.state !== 0);
    const canFront = w.in_malmun && w.cards.length > 0 && !started && w.state !== "suspended";
    const issue = issueText(w);
    const eta = etaText(w);
    const ui = WORDS_UI;
    const li = el("li", { class: `word-row${w.base ? " word-variant" : ""}${ui.open.has(w.lemma) ? " open" : ""}`, "data-lemma": w.lemma, "data-seg": e.segment },
      el("button", { type: "button", class: "word-main", "aria-expanded": ui.open.has(w.lemma) ? "true" : "false", onclick: () => {
        const open = li.classList.toggle("open");
        li.querySelector(".word-detail").hidden = !open;
        li.querySelector(".word-main").setAttribute("aria-expanded", String(open));
        if (open) { ui.open.add(w.lemma); loadEvidence(w.lemma, li.querySelector(".word-evidence")); } else ui.open.delete(w.lemma);
      } },
        el("span", { class: "word-top" },
          el("i", { class: "word-dot", title: SEGMENTS.find((x) => x.id === e.segment).label }),
          el("span", { class: "word-lemma", text: w.base ?? w.lemma }),
          el("span", { class: "muted word-en", text: w.base ? `(${w.sense_gloss ?? w.english})` : w.english }),
          w.cards.map((c) => el("span", { class: `word-badge ${CARD_CLASS[c.state]}`, "data-kind": c.kind, title: `${c.kind}: ${CARD_STATES[c.state]}`, text: `${c.kind === "spelling" ? "S" : "L"}${c.state === 0 ? "" : ` ${CARD_SHORT[c.state]}`}` })),
          el("span", { class: "word-short muted", text: shortWhere(w, d.now) })),
        searching ? el("span", { class: "word-where muted", text: whereText(e, d.now, { cardStates: CARD_STATES, dueText, genText }) }) : null,
        // A word the newest run failed on says why right in the list (without opening it): "Failed: Gemini's free daily limit reached, resumes tomorrow".
        w.gen?.stage === "failed" && w.gen.reason ? el("span", { class: "word-fail", "data-stage": "failed", text: genText(w.gen) }) : null),
      el("div", { class: "word-detail", hidden: !ui.open.has(w.lemma) },
        el("div", { class: "word-info" },
          w.base ? el("span", { class: "muted word-sense" }, "separate meaning of ", el("a", { href: "#words", class: "word-base-link", onclick: (ev) => { ev.preventDefault(); jumpTo(w.base); } }, w.base), `: ${w.sense_gloss ?? w.english}`) : null,
          w.cards.length ? el("span", { class: "word-cards" }, w.cards.map((c) =>
            el("span", { class: "word-card-chip", "data-kind": c.kind },
              el("b", { text: c.kind === "spelling" ? "S" : "L" }), " ",
              el("span", { class: CARD_CLASS[c.state], text: CARD_STATES[c.state] }),
              c.due != null ? el("span", { class: "muted", text: ` ${dueText(c.due, d.now)}` }) : null))) : null,
          el("span", { class: "word-n muted", title: "sentences with audio", text: `${w.sentences.servable} sent.` }),
          eta ? el("span", { class: "muted word-eta", text: eta }) : null,
          w.gen ? el("span", { class: "word-gen", "data-stage": w.gen.stage, text: genText(w.gen) }) : null,
          issue ? el("span", { class: "word-issue", text: issue }) : null,
          sensesBlock(w, d),
          w.in_malmun ? evidenceBlock(w.lemma) : null),
        el("div", { class: "word-actions" },
          canFront ? el("button", { type: "button", class: "word-front", onclick: () => wordAct(w.lemma, "front") }, "Move to front") : null,
          w.in_malmun && w.state !== "suspended" ? el("button", { type: "button", class: "word-suspend", onclick: () => wordAct(w.lemma, "suspend") }, "Suspend") : null,
          w.state === "suspended" ? el("button", { type: "button", class: "word-unsuspend", onclick: () => wordAct(w.lemma, "unsuspend") }, "Unsuspend") : null,
          el("button", { type: "button", class: "word-delete", onclick: () => askDelete(w, li) }, "Delete"),
          !w.in_malmun ? el("span", { class: "muted", text: "Nothing else to do until it has cards." }) : null)));
    return li;
  };
  /** The estimate and the last evidence events of a word (GET /words/:lemma/evidence, loaded when the row opens; never polled). */
  const evidenceBlock = (lemma) => {
    const b = el("div", { class: "word-evidence", "data-lemma": lemma });
    if (WORDS_UI.open.has(lemma)) queueMicrotask(() => loadEvidence(lemma, b));
    return b;
  };
  const loadEvidence = async (lemma, b) => {
    if (!b) return;
    const paint = (e) => b.replaceChildren(
      el("span", { class: "muted word-senses-title", text: "Evidence" }),
      el("span", { class: "word-estimate", text: estimateText(e) }),
      e.events.length ? el("ul", { class: "word-events" }, e.events.map((ev) => el("li", { class: `word-event ev-${ev.outcome}${ev.undone ? " undone" : ""}`, "data-outcome": ev.outcome },
        el("b", { text: evidenceText(ev) }), ev.ko ? el("span", { class: "muted", text: ` · ${ev.ko}` }) : null))) : el("span", { class: "muted", text: "No answers about this word yet." }));
    const had = WORDS_UI.evidence.get(lemma);
    if (had) paint(had);
    else b.replaceChildren(el("span", { class: "muted", text: "Loading evidence…" }));
    try {
      const e = await api.getEvidence(lemma);
      WORDS_UI.evidence.set(lemma, e);
      if (b.isConnected) paint(e);
    } catch (e) {
      if (!had && b.isConnected) b.replaceChildren(el("span", { class: "muted", text: e.kind === "network" ? "Evidence needs a connection." : "No evidence available." }));
    }
  };
  /** " · 92% of use" after a sense's sentence count; a sense under 10% is not written for any more (the Worker and tools use the same 10). */
  const shareNote = (share) => (share == null ? "" : ` · ${share}% of use${share < 10 ? ", no new sentences" : ""}`);
  /** Secondary "Senses" block of a word's detail: sentences per sense of a spread word, or the separate meanings (variants) of a base word. */
  const sensesBlock = (w, d) => {
    const variants = w.base ? [] : allRows(d).filter((r) => r.base === w.lemma);
    if (!w.senses && !variants.length) return null;
    return el("div", { class: "word-senses" },
      el("span", { class: "muted word-senses-title", text: "Senses" }),
      w.senses ? el("ul", {}, [
        ...w.senses.items.map((i) => el("li", { class: "word-sense-line", "data-gloss": i.gloss, text: `${i.gloss}: ${i.n} sentence${i.n === 1 ? "" : "s"}, ${i.audio} with audio${shareNote(i.share)}` })),
        w.senses.unassigned.n ? el("li", { class: "word-sense-line", "data-gloss": "", text: `unassigned (older sentences): ${w.senses.unassigned.n}, ${w.senses.unassigned.audio} with audio` }) : null]) : null,
      variants.length ? el("ul", {}, variants.map((v) => el("li", { class: "word-sense-line word-sense-variant", "data-gloss": v.sense_gloss ?? v.english },
        el("a", { href: "#words", onclick: (ev) => { ev.preventDefault(); jumpTo(v.lemma); } }, `separate: ${v.sense_gloss ?? v.english}`),
        ` · ${v.cards.map((c) => `${c.kind === "spelling" ? "S" : "L"} ${CARD_STATES[c.state]}`).join(", ") || "no cards"} · ${v.sentences.servable} sent.`))) : null);
  };
  const allRows = (d) => WORD_GROUPS.flatMap(([k]) => d[k]);
  /** The search box and chip are cleared, then the word's row is opened and scrolled to. */
  const jumpTo = (lemma) => {
    WORDS_UI.segment = null; WORDS_UI.q = "";
    WORDS_UI.open.add(lemma);
    if (WORDS_UI.last) draw(WORDS_UI.last.d, WORDS_UI.last.note);
    const li = [...box.querySelectorAll(".word-row")].find((r) => r.dataset.lemma === lemma);
    li?.scrollIntoView?.({ block: "center" });
  };
  /** Words page, drawn from a GET /words answer. The donut, chips and search only redraw the list part (filter state is in WORDS_UI). */
  const draw = (d, note) => {
    WORDS_UI.last = { d, note };
    const ui = WORDS_UI;
    const c = d?.counts;
    if (!d) return;
    const counts = segmentCounts(d);
    const toggleSeg = (seg) => { ui.segment = ui.segment === seg ? null : seg; ui.q = ""; refresh(); const s = $("words-search"); if (s) s.value = ""; };
    const searchBox = el("input", { type: "search", id: "words-search", class: "words-search", placeholder: "Search a word, meaning or English", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Search words", value: ui.q,
      oninput: (ev) => { ui.q = ev.target.value; refresh(); } });
    searchBox.value = ui.q;
    const clear = el("button", { type: "button", id: "words-search-clear", class: "words-search-clear", "aria-label": "Clear search", text: "✕", hidden: !ui.q, onclick: () => { ui.q = ""; searchBox.value = ""; refresh(); searchBox.focus(); } });
    const donutBox = el("div", { class: "words-donut-box" });
    const legend = el("ul", { class: "words-legend", id: "words-legend" }, SEGMENTS.map((sg) =>
      el("li", {}, el("button", { type: "button", class: "words-legend-item", "data-seg": sg.id, onclick: () => toggleSeg(sg.id) },
        el("i", { class: "seg-dot", "data-seg": sg.id }), el("span", { class: "words-legend-label", text: sg.label }), el("b", { class: "words-legend-n", text: String(counts[sg.id]) })))));
    const chips = el("div", { class: "words-chips", id: "words-chips" }, [{ id: "all", label: "All" }, ...SEGMENTS].map((sg) =>
      el("button", { type: "button", class: "words-chip", "data-seg": sg.id, onclick: () => (sg.id === "all" ? (ui.segment = null, ui.q = "", refresh(), searchBox.value = "") : toggleSeg(sg.id)) },
        sg.label, el("b", { text: ` ${sg.id === "all" ? counts.total : counts[sg.id]}` }))));
    const list = el("ul", { class: "words", id: "words-list" });
    const count = el("p", { class: "muted", id: "words-count" });
    /** Redraws what depends on the filter: the donut, legend and chips highlight, and the list. */
    function refresh() {
      const searching = ui.q.trim() !== "";
      const arcs = donutArcs(SEGMENTS.map((sg) => ({ seg: sg.id, n: counts[sg.id] })));
      donutBox.replaceChildren(donutSvg(arcs, counts.total, searching ? null : ui.segment, toggleSeg));
      for (const b of legend.querySelectorAll(".words-legend-item")) b.setAttribute("aria-pressed", String(!searching && ui.segment === b.dataset.seg));
      for (const b of chips.querySelectorAll(".words-chip")) b.setAttribute("aria-pressed", String(!searching && (b.dataset.seg === "all" ? !ui.segment : ui.segment === b.dataset.seg)));
      clear.hidden = !ui.q;
      const rows = filterRows(d, { segment: ui.segment, q: ui.q });
      count.textContent = searching ? `${rows.length} match${rows.length === 1 ? "" : "es"} for “${ui.q.trim()}”` : ui.segment ? `${rows.length} ${SEGMENTS.find((x) => x.id === ui.segment).label.toLowerCase()}` : `${rows.length} words`;
      list.replaceChildren(...(rows.length ? rows.map((e) => row(e, d, searching)) : [el("li", { class: "words-empty muted", id: "words-empty", text: searching ? `No word matches “${ui.q.trim()}”. It may not be learning in your vocab yet.` : "Nothing here." })]));
    }
    const hadFocus = document.activeElement?.id === "words-search";
    const caret = hadFocus ? document.activeElement.selectionStart : null;
    box.replaceChildren(...[
      el("div", { class: "words-head" }, el("h2", { text: "Words" }), el("a", { href: "#changes", class: "btn words-changes-link", id: "words-changes-link", text: "Changes" })),
      el("p", { class: "muted", id: "words-summary", text: `${c.learning_in_vocab} learning in your vocab · ${c.studying} studying · ${counts.next} new (cards created) · ${counts.creating} under creation · ${counts.waiting} not created · ${counts.problems} problems · ${d.new_left} new cards left today` }),
      d.sync ? runPanel(d) : null,
      note ? el("p", { class: "banner", id: "words-note", text: note }) : null,
      el("section", { class: "words-top", id: "words-top" }, donutBox, legend),
      chips,
      el("div", { class: "words-searchbar" }, searchBox, clear),
      count, list,
    ].filter(Boolean));
    refresh();
    if (hadFocus) { searchBox.focus(); try { searchBox.setSelectionRange(caret, caret); } catch {} }
  };
  /** Move to front / suspend / unsuspend, online only. Then the batch is refreshed when nothing is waiting to be sent. */
  const wordAct = async (lemma, action) => {
    try {
      if (action === "front") await api.wordFront(lemma); else await api.wordAction(lemma, action);
    } catch (e) {
      if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
      return toast(e.kind === "network" ? "You need to be online to change words." : e.message);
    }
    WORDS_UI.open.delete(lemma);
    toast(action === "front" ? "Moved to the front" : action === "suspend" ? "Suspended" : "Unsuspended");
    if (off.pendingCount() === 0) await refill();
    if (route() === "words") renderWords();
  };
  /** Delete: asks the Worker what would be lost, shows it in an inline confirm, and only then deletes (online only). */
  const askDelete = async (w, li) => {
    document.getElementById("word-delete-confirm")?.remove();
    let info;
    try { info = await api.deleteInfo(w.lemma); } catch (e) {
      if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
      if (e.kind === "notfound") { toast("Already gone"); return route() === "words" && renderWords(); }
      return toast(e.kind === "network" ? "You need to be online to delete words." : e.message);
    }
    const no = el("button", { type: "button", id: "word-delete-no", class: "word-delete-no", onclick: () => panel.remove() }, "Cancel");
    const yes = el("button", { type: "button", id: "word-delete-yes", class: "word-delete-yes", onclick: async () => {
      yes.disabled = no.disabled = true;
      try { await api.deleteWord(w.lemma); } catch (e) {
        if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
        if (e.kind !== "notfound") {
          yes.disabled = no.disabled = false;
          return toast(e.kind === "network" ? "You need to be online to delete words." : e.message);
        }
      }
      off.forgetWord(w.lemma);
      try {
        const cachedNow = JSON.parse(api.getPref("words", "null"));
        if (cachedNow) {
          const mine = (r) => r.lemma === w.lemma || (!w.lemma.includes("#") && r.lemma.startsWith(`${w.lemma}#`));
          for (const [k] of WORD_GROUPS) cachedNow[k] = cachedNow[k].filter((r) => !mine(r));
          api.setPref("words", JSON.stringify(cachedNow));
        }
      } catch {}
      toast("Deleted");
      if (off.pendingCount() === 0) await refill();
      if (route() === "words") renderWords();
    } }, "Delete");
    const panel = el("div", { class: "word-delete-confirm", id: "word-delete-confirm", role: "alertdialog" },
      el("p", { class: "wdc-title", text: `Delete “${info.base ?? info.lemma}”${info.base ? ` (separate meaning: ${info.sense_gloss ?? info.english})` : ""}?` }),
      ...deleteLines(info).map((t) => el("p", { class: "wdc-line", text: t })),
      el("div", { class: "wdc-buttons" }, no, yes));
    li.append(panel);
    panel.scrollIntoView?.({ block: "nearest" });
  };
  let cached = null;
  try { cached = JSON.parse(api.getPref("words", "null")); } catch {}
  if (cached && !box.querySelector("#words-top")) draw(cached, null);
  else if (!cached) box.replaceChildren(el("h2", { text: "Words" }), el("p", { class: "muted", text: "Loading…" }));
  let d;
  try { d = await api.getWords(); } catch (e) {
    if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
    if (route() !== "words") return;
    // The cause in plain words (Cloudflare's daily database limit names its reset time); the last copy, with its run panel and Log link, stays.
    const note = wordsFailureNote(e, !!cached);
    if (cached) draw(cached, note);
    else box.replaceChildren(el("h2", { text: "Words" }), el("p", { class: "banner", id: "words-note", text: note }));
    return;
  }
  api.setPref("words", JSON.stringify(d));
  if (route() === "words") draw(d, null);
  wordsRunning = !!d.sync?.running;
  if (d.sync?.running && route() === "words" && !document.hidden) wordsTimer = setTimeout(() => { if (route() === "words" && !document.hidden) renderWords(); }, WORDS_POLL_MS);
}

// ------------------------------------------------------------------ stats
// Anki-style statistics. The Worker sends each section per kind; ST.filter (both / spelling / listening) is applied
// here (docs/stats.js), so the chips, ranges and toggles redraw from the last answer without asking the server again.
const ST = { filter: "both", range: "1m", mode: "count", data: null };
const SVGNS = "http://www.w3.org/2000/svg";
let svgId = 0;
function svg(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const c of kids.flat()) if (c) n.append(c);
  return n;
}
const TYPE_NAMES = { learning: "Learning", young: "Young", mature: "Mature", relearning: "Relearning" };
const COUNT_NAMES = { new: "New", learning: "Learning", relearning: "Relearning", young: "Young", mature: "Mature", suspended: "Suspended" };
const cVar = (name) => (name === "new" ? "--c-new" : name === "suspended" ? "--c-susp" : `--t-${name}`);

/** Vertical stacked bars. cols = [{ segs: [v, ...], title, label? }]; segKeys name the colour of each segment. */
function barsChart(cols, segKeys, { height = 120, ticks = null, hi = null, labels = [] } = {}) {
  const W = 340, L = 30, B = 16, T = 6, H = height;
  const totals = cols.map((c) => c.segs.reduce((a, b) => a + b, 0));
  const sc = ticks ?? barScale(Math.max(0, ...totals));
  const n = cols.length, slot = (W - L) / Math.max(1, n), bw = Math.max(1, slot * (n > 100 ? 0.9 : 0.72));
  const y = (v) => T + (H - T - B) * (1 - v / sc.max);
  const ids = segKeys.map((k) => `g${++svgId}`);
  const defs = svg("defs", {}, segKeys.map((k, i) => svg("linearGradient", { id: ids[i], x1: 0, y1: 0, x2: 0, y2: 1 },
    svg("stop", { offset: "0%", style: `stop-color:var(${cVar(k)});stop-opacity:1` }), svg("stop", { offset: "100%", style: `stop-color:var(${cVar(k)});stop-opacity:.6` }))));
  const out = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "st-chart", role: "img" }, defs);
  for (const t of sc.ticks) {
    out.append(svg("line", { x1: L, x2: W, y1: y(t), y2: y(t), class: "st-grid" }));
    const tx = svg("text", { x: L - 4, y: y(t) + 3, class: "st-tick", "text-anchor": "end" }); tx.textContent = String(Math.round(t * 10) / 10); out.append(tx);
  }
  cols.forEach((c, i) => {
    let acc = 0;
    const x = L + i * slot + (slot - bw) / 2;
    const g = svg("g", { class: i === hi ? "st-hi" : "" });
    const tt = svg("title"); tt.textContent = c.title ?? ""; g.append(tt);
    c.segs.forEach((v, j) => {
      if (v <= 0) return;
      g.append(svg("rect", { x, width: bw, y: y(acc + v), height: Math.max(0.5, y(acc) - y(acc + v)), fill: `url(#${ids[j]})`, rx: Math.min(2, bw / 3) }));
      acc += v;
    });
    out.append(g);
  });
  for (const [i, text] of labels) {
    const tx = svg("text", { x: L + i * slot + slot / 2, y: H - 3, class: "st-tick", "text-anchor": i === 0 ? "start" : i >= n - 1 ? "end" : "middle" }); tx.textContent = text; out.append(tx);
  }
  return out;
}

/** Calendar heatmap: columns are weeks (Sunday first), rows weekdays, the last 53 weeks ending today. */
function heatmap(days, endDay) {
  const by = new Map(days.map((d) => [d.day, d.reviews]));
  const wd = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
  const weeks = 53, cell = 10, gap = 2, step = cell + gap, left = 0;
  const start = addDays(endDay, -(weeks - 1) * 7 - wd(endDay));
  const max = Math.max(0, ...[...by.values()]);
  const out = svg("svg", { viewBox: `0 0 ${weeks * step} ${7 * step + 12}`, class: "st-chart st-heat", role: "img", id: "st-heat" });
  let lastMonth = "";
  for (let w = 0; w < weeks; w++) {
    for (let d = 0; d < 7; d++) {
      const day = addDays(start, w * 7 + d);
      if (day > endDay) continue;
      const n = by.get(day) ?? 0;
      const r = svg("rect", { x: left + w * step, y: d * step + 12, width: cell, height: cell, rx: 2.5, class: `st-h${heatLevel(n, max)}` });
      const tt = svg("title"); tt.textContent = `${day}: ${n} review${n === 1 ? "" : "s"}`; r.append(tt);
      out.append(r);
      if (d === 0 && day.slice(5, 7) !== lastMonth && day.slice(8) <= "07") {
        lastMonth = day.slice(5, 7);
        const t = svg("text", { x: w * step, y: 8, class: "st-tick" }); t.textContent = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+lastMonth - 1]; out.append(t);
      }
    }
  }
  return out;
}

function donut(parts) {
  const total = parts.reduce((a, p) => a + p.n, 0);
  const R = 42, C = 2 * Math.PI * R;
  const out = svg("svg", { viewBox: "0 0 120 120", class: "st-donut", role: "img" });
  out.append(svg("circle", { cx: 60, cy: 60, r: R, fill: "none", class: "st-donut-bg", "stroke-width": 16 }));
  let off = 0;
  if (total) for (const p of parts) {
    if (!p.n) continue;
    const len = (p.n / total) * C;
    out.append(svg("circle", { cx: 60, cy: 60, r: R, fill: "none", "stroke-width": 16, style: `stroke:var(${cVar(p.key)})`, "stroke-dasharray": `${Math.max(0, len - 1)} ${C - Math.max(0, len - 1)}`, "stroke-dashoffset": -off, transform: "rotate(-90 60 60)" }));
    off += len;
  }
  const t = svg("text", { x: 60, y: 64, "text-anchor": "middle", class: "st-donut-n" }); t.textContent = String(total); out.append(t);
  return out;
}

function legend(items) {
  return el("div", { class: "st-legend" }, items.map(([key, text]) => el("span", {}, el("i", { style: `background:var(${cVar(key)})` }), text)));
}

function chipRow(options, current, onPick, id) {
  return el("div", { class: "st-chips", id }, options.map(([val, label, disabled]) => {
    const b = el("button", { class: "st-chip", type: "button", "data-val": val, "aria-pressed": String(val === current), text: label });
    if (disabled) b.disabled = true;
    b.addEventListener("click", () => onPick(val));
    return b;
  }));
}

async function renderStats() {
  const box = $("screen-stats");
  if (!ST.data) box.replaceChildren(el("p", { class: "muted", text: "Loading…" }));
  let s;
  try { s = await api.getStats(); } catch (e) { return screenError(box, e); }
  ST.data = s;
  if (route() === "stats") drawStats(box, s);
}

function drawStats(box, s) {
  const top = box.scrollTop;
  const f = ST.filter;
  const daily = s.daily ?? [];
  const todayKey = s.today?.day ?? daily.at(-1)?.day ?? new Date().toISOString().slice(0, 10);
  const redraw = () => drawStats(box, s);
  const tile = (label, value) => el("div", { class: "tile" }, el("b", { text: String(value) }), label);
  const section = (title, id, ...kids) => el("section", { class: "st-sec", id }, el("h3", { text: title }), ...kids);
  const sinceNote = timeNote(s.time_recorded_since, s.tz);

  // Reviews per day (30 days). The ids tiles / bars / bars-axis / retention / most-again / pool are the long-standing hooks.
  const last30 = daily.length ? lastDays(daily, todayKey, 30, f) : null;
  const perDay = last30 ? last30.map((d) => ({ day: d.day, reviews: d.reviews, again: d.again })) : s.reviews_per_day;
  const max = Math.max(1, ...perDay.map((d) => d.reviews));
  const parts = [el("h2", { text: "Stats" }),
    chipRow([["both", "Both"], ["spelling", "Spelling"], ["listening", "Listening"]], f, (v) => { ST.filter = v; redraw(); }, "st-filter")];

  parts.push(el("div", { class: "tiles", id: "tiles" }, tile("Due now", s.due.now), tile("Due today", s.due.today), tile("Known words", s.known), tile("Learning words", s.learning),
    tile("Words in Malmun", s.totals.words), tile("Need sentences", s.needs_sentences)));

  if (s.today) {
    const t = addCounts(Object.fromEntries(KINDS.map((k) => [k, s.today[k]])), f);
    const timeTxt = t.timed ? fmtDuration(t.ms) : "–";
    parts.push(section("Today", "st-today",
      el("div", { class: "tiles" },
        tile("Reviews", t.reviews ?? 0), tile("Cards", t.cards ?? 0), tile("Again", t.again ?? 0 ? `${t.again} (${fmtPct(t.again, t.reviews)})` : 0), tile(t.timed ? `Time · ${fmtDuration(t.ms / t.timed)}/card` : "Time (not recorded)", timeTxt)),
      el("div", { class: "muted st-sub" }, ["learning", "young", "mature", "relearning"].map((k) => `${TYPE_NAMES[k]} ${t[k] ?? 0}`).join(" · "))));
  }

  if (s.future_due) {
    const arr = futureRange(s.future_due, ST.range, f);
    const total = arr.reduce((a, b) => a + b, 0), tomorrow = arr[1] ?? 0;
    parts.push(section("Future due", "st-future",
      chipRow([["1m", "1 month"], ["3m", "3 months"], ["1y", "1 year"]], ST.range, (v) => { ST.range = v; redraw(); }, "st-range"),
      barsChart(arr.map((n, i) => ({ segs: [n], title: `${i === 0 ? "Overdue + today" : `In ${i} day${i === 1 ? "" : "s"}`}: ${n}` })), ["young"],
        { labels: [[0, "today"], [arr.length - 1, `+${arr.length - 1}d`]] }),
      el("div", { class: "muted st-sub", id: "st-future-sum", text: `Due now or today ${arr[0]} · tomorrow ${tomorrow} · ${total} in the next ${arr.length} days` })));
  }

  if (daily.length) {
    const year = lastDays(daily, todayKey, 365, f);
    const studied = year.filter((d) => d.reviews > 0).length;
    let streak = 0;
    for (let i = year.length - 1; i >= 0 && (year[i].reviews > 0 || (i === year.length - 1)); i--) if (year[i].reviews > 0) streak++;
    parts.push(section("Calendar", "st-calendar", el("div", { class: "st-heatwrap" }, heatmap(year, todayKey)),
      el("div", { class: "muted st-sub", text: `${studied} days studied in the last year · streak ${streak} day${streak === 1 ? "" : "s"}` }),
      el("div", { class: "st-heat-legend muted" }, "Less", [0, 1, 2, 3, 4].map((l) => el("i", { class: `st-h${l}` })), "More")));

    // Reviews by card type (count or time)
    const timeOk = timeAvailable(s.time_recorded_since);
    const mode = timeOk ? ST.mode : "count";
    const keys = ["learning", "young", "mature", "relearning"];
    const cols = last30.map((d) => {
      const share = (t) => d.types[t][0] + d.types[t][1];
      const segs = mode === "count" ? keys.map(share) : keys.map((t) => (d.reviews ? (d.ms / 60000) * (share(t) / d.reviews) : 0));
      return { segs, title: `${d.day}: ${d.reviews} reviews${d.timed ? `, ${fmtDuration(d.ms)}` : ""}` };
    });
    const totalRev = last30.reduce((a, d) => a + d.reviews, 0), totalMs = last30.reduce((a, d) => a + d.ms, 0), timed = last30.reduce((a, d) => a + d.timed, 0);
    const days = last30.filter((d) => d.reviews > 0).length;
    const firstShown = Date.parse(`${last30[0].day}T00:00:00Z`);
    const partial = timeOk && mode === "time" && s.time_recorded_since > firstShown + 86400000;
    parts.push(section("Reviews", "st-reviews",
      chipRow([["count", "Count"], ["time", "Time", !timeOk]], mode, (v) => { ST.mode = v; redraw(); }, "st-mode"),
      barsChart(cols, keys, { labels: [[0, last30[0].day.slice(5)], [29, "today"]] }),
      legend(keys.map((k) => [k, TYPE_NAMES[k]])),
      el("div", { class: "muted st-sub", id: "st-reviews-sum", text: mode === "count"
        ? `${totalRev} reviews in 30 days · ${days} days studied · ${days ? Math.round(totalRev / days) : 0} per studied day`
        : `${fmtDuration(totalMs)} in 30 days · ${timed ? fmtDuration(totalMs / timed) : "0s"} per card` }),
      !timeOk || partial ? el("div", { class: "muted st-sub", id: "st-time-note", text: sinceNote }) : null));
  }

  if (s.card_counts) {
    const c = addCounts(s.card_counts, f);
    const names = ["new", "learning", "relearning", "young", "mature", "suspended"];
    const total = names.reduce((a, k) => a + (c[k] ?? 0), 0);
    parts.push(section("Card counts", "st-counts",
      el("div", { class: "st-donut-row" }, donut(names.map((k) => ({ key: k, n: c[k] ?? 0 }))),
        el("ul", { class: "st-numbers" }, names.map((k) => el("li", {}, el("i", { style: `background:var(${cVar(k)})` }), el("span", { text: COUNT_NAMES[k] }), el("b", { text: String(c[k] ?? 0) }))))),
      el("div", { class: "muted st-sub", text: `${total} cards` })));
  }

  const hist = (title, id, edges, vals, labelOf, key, note) => section(title, id,
    barsChart(vals.map((n, i) => ({ segs: [n], title: `${labelOf[i]}: ${n} card${n === 1 ? "" : "s"}` })), [key],
      { labels: [[0, labelOf[0]], [Math.floor(vals.length / 2), labelOf[Math.floor(vals.length / 2)]], [vals.length - 1, labelOf[vals.length - 1]]] }), note ? el("div", { class: "muted st-sub", text: note }) : null);
  if (s.intervals) {
    const vals = binsFor(s.intervals, f), lab = binLabels(s.intervals.edges, "d");
    parts.push(hist("Intervals", "st-intervals", s.intervals.edges, vals, lab, "mature", "Review cards by days until they are due again"));
  }
  if (s.memory) {
    const m = s.memory, a = avgMemory(m.avg, f);
    const dl = m.difficulty.edges.map(String);
    const rl = m.retrievability.edges.slice(0, -1).map((e, i) => `${e}-${m.retrievability.edges[i + 1]}%`);
    parts.push(section("Card memory", "st-memory",
      a ? el("div", { class: "tiles", id: "st-avg" }, tile("Average difficulty", a.difficulty.toFixed(1)), tile("Average stability", `${a.stability.toFixed(1)} d`), tile("Average retrievability", `${Math.round(a.retrievability)}%`)) : el("p", { class: "muted", text: "No cards with memory data yet." }),
      el("h4", { text: "Difficulty" }), barsChart(binsFor(m.difficulty, f).map((n, i) => ({ segs: [n], title: `Difficulty ${dl[i]}: ${n}` })), ["relearning"], { height: 100, labels: [[0, "easy"], [9, "hard"]] }),
      el("h4", { text: "Stability" }), barsChart(binsFor(m.stability, f).map((n, i) => ({ segs: [n], title: `${binLabels(m.stability.edges, "d")[i]}: ${n}` })), ["mature"], { height: 100, labels: [[0, "1d"], [15, "1y+"]] }),
      el("h4", { text: "Retrievability" }), barsChart(binsFor(m.retrievability, f).map((n, i) => ({ segs: [n], title: `${rl[i]}: ${n}` })), ["young"], { height: 100, labels: [[0, "0%"], [9, "100%"]] })));
  }
  if (s.hourly) {
    const h = hourlyFor(s.hourly, f);
    parts.push(section("Hourly breakdown", "st-hourly",
      barsChart(h.reviews.map((n, i) => ({ segs: [h.good[i] ?? 0, n - (h.good[i] ?? 0)], title: `${String(i).padStart(2, "0")}:00: ${n} reviews, ${n - (h.good[i] ?? 0)} Again` })), ["young", "relearning"],
        { labels: [[0, "0h"], [6, "6h"], [12, "12h"], [18, "18h"], [23, "23h"]] }),
      legend([["young", "Good"], ["relearning", "Again"]])));
  }
  if (daily.length) {
    const sums = Object.fromEntries(Object.keys(TYPE_NAMES).map((t) => [t, [0, 0]]));
    for (const d of daily) { const t = dayTotals(d, f); for (const k in sums) { sums[k][0] += t.types[k][0]; sums[k][1] += t.types[k][1]; } }
    const row = (k) => { const [g, a] = sums[k]; return el("tr", {}, el("td", { text: TYPE_NAMES[k] }), el("td", { text: String(a) }), el("td", { text: String(g) }), el("td", { text: fmtPct(g, g + a) })); };
    parts.push(section("Answer buttons", "st-buttons",
      el("table", { class: "st-table" }, el("tr", {}, ["Card type", "Again", "Good", "Correct"].map((h) => el("th", { text: h }))), Object.keys(TYPE_NAMES).map(row)),
      el("div", { class: "muted st-sub", text: "All time" })));
    const added = last30.map((d) => ({ segs: [d.added], title: `${d.day}: ${d.added} new` }));
    parts.push(section("Added", "st-added", barsChart(added, ["learning"], { labels: [[0, last30[0].day.slice(5)], [29, "today"]] }),
      el("div", { class: "muted st-sub", text: `New cards started per day · ${last30.reduce((a, d) => a + d.added, 0)} in 30 days` })));
  }
  if (s.true_retention) {
    const wins = [["today", "Today"], ["yesterday", "Yesterday"], ["week", "Last week"], ["month", "Last month"], ["year", "Last year"], ["all", "All time"]];
    const cell = (p) => el("td", { text: p[0] + p[1] ? `${fmtPct(p[0], p[0] + p[1])} (${p[0]}/${p[0] + p[1]})` : "–" });
    parts.push(section("True retention", "st-retention",
      el("table", { class: "st-table" }, el("tr", {}, ["", "Young", "Mature", "Total"].map((h) => el("th", { text: h }))),
        wins.map(([w, label]) => { const r = trueRetention(s.true_retention, w, f); return el("tr", {}, el("td", { text: label }), cell(r.young), cell(r.mature), cell(r.all)); })),
      el("div", { class: "muted st-sub", text: "Share of review answers that were Good (learning cards left out)" })));
  }

  parts.push(
    el("h3", { text: "Reviews per day (30 days)" }),
    el("div", { class: "bars", id: "bars" }, perDay.map((d, i) => {
      const again = d.reviews ? Math.round((d.again / d.reviews) * 100) : 0; // the red part of a bar is the Again share
      return el("div", { class: i === perDay.length - 1 ? "today" : "", title: `${d.day}: ${d.reviews} reviews, ${d.again} Again`,
        style: `height:${Math.max(1, (d.reviews / max) * 100)}%;--again-share:${again}%` });
    })),
    el("div", { class: "bars-axis muted", id: "bars-axis" }, el("span", { text: perDay[0].day.slice(5) }), el("span", { text: `most ${Math.max(...perDay.map((d) => d.reviews))} a day · red = Again` }), el("span", { text: "today" })),
    el("h3", { text: "Retention (Good on review cards, 30 days)" }),
    el("div", { class: "tiles", id: "retention" }, ["spelling", "listening"].map((k) => {
      const r = s.retention[k];
      return el("div", { class: "tile", id: `ret-${k}` }, el("b", { text: r.rate === null ? "–" : `${Math.round(r.rate * 100)}%` }),
        `${k[0].toUpperCase()}${k.slice(1)} · ${r.good} of ${r.reviews}`);
    })),
    el("h3", { text: "Most often Again (30 days)" }),
    s.most_again.length
      ? el("ul", { class: "list", id: "most-again" }, s.most_again.map((w) => el("li", {}, el("span", { text: baseOf(w.lemma) }), el("span", { class: "muted", text: w.english }),
        el("span", { class: "muted again-n", text: `${w.again}× (spelling ${w.spelling}, listening ${w.listening})` }))))
      : el("p", { class: "muted", text: "No Again answers in the last 30 days." }),
    el("h3", { text: "Sentences ready for learning words" }),
    s.sentence_pool.length
      ? el("ul", { class: "list", id: "pool" }, s.sentence_pool.map((p) => el("li", {}, el("span", { text: baseOf(p.lemma) }), el("span", { class: "muted", text: `${p.sentences}` }))))
      : el("p", { class: "muted", text: "No learning words have sentences yet." }),
  );
  box.replaceChildren(...parts);
  box.scrollTop = top;
}

function screenError(box, e) {
  if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
  box.replaceChildren(el("p", { class: "banner", text: e.kind === "network" ? "Can't reach the server. This page needs a connection." : e.message }));
}

// ------------------------------------------------------------------ settings
const FIELDS = [
  ["new_per_day", "New cards per day", "int", "0-500"],
  ["extra_new_step", "Extra new cards per press of \"Study more\"", "int", "1-200"],
  ["learning_steps", "Learning steps", "list", "e.g. 1m, 10m (m minutes, h hours, d days)"],
  ["desired_retention", "Desired retention", "float", "0.7-0.99"],
  ["known_threshold", "Known: both cards need stability of at least (days)", "float", ""],
  ["revert_threshold", "Back to learning: either card below (days)", "float", ""],
  ["day_start_hour", "Day starts at (hour, 0-12)", "int", ""],
  ["timezone", "Time zone", "text", "e.g. Australia/Brisbane"],
  ["slow_replay_rate", "Slow replay speed", "float", "0.3-1"],
];

async function renderSettings() {
  const box = $("screen-settings");
  box.replaceChildren(el("p", { class: "muted", text: "Loading…" }));
  let cur;
  try { cur = (await api.getSettings()).settings; } catch (e) { return screenError(box, e); }
  const form = el("form", { class: "form", id: "settings-form", onsubmit: (e) => { e.preventDefault(); saveSettings(cur); } });
  for (const [key, label, type, hint] of FIELDS) {
    const id = `set-${key}`;
    if (type === "bool") {
      form.append(el("label", { class: "check" }, el("input", { id, type: "checkbox", checked: cur[key] ? true : null }), label), hint && el("div", { class: "hint-text", text: hint }));
      continue;
    }
    const value = type === "list" ? cur[key].join(", ") : String(cur[key]);
    form.append(el("label", {}, label,
      el("input", { id, type: type === "text" || type === "list" ? "text" : "number", step: type === "int" ? "1" : "any", value, autocomplete: "off" }),
      hint && el("span", { class: "hint-text", text: hint })));
  }
  form.append(el("div", { class: "muted", id: "settings-msg", role: "status" }), el("button", { type: "submit", class: "primary", id: "settings-save", text: "Save settings" }));
  box.replaceChildren(el("h2", { text: "Settings" }), form,
    el("h3", { text: "Account" }), el("p", { class: "muted", text: user?.email ?? "" }),
    el("button", { id: "signout", type: "button", onclick: () => auth.signOut(), text: "Sign out" }),
    el("p", { class: "muted", text: `Version ${VERSION}` }));
}

async function saveSettings(cur) {
  const out = {};
  for (const [key, , type] of FIELDS) {
    const node = $(`set-${key}`);
    if (type === "bool") out[key] = node.checked;
    else if (type === "int" || type === "float") out[key] = Number(node.value);
    else if (type === "list") out[key] = node.value.split(",").map((s) => s.trim()).filter(Boolean);
    else out[key] = node.value.trim();
  }
  const msg = $("settings-msg");
  try {
    const r = await api.putSettings(out);
    Object.assign(cur, r.settings);
    if (off.S.meta) { off.S.meta.settings = r.settings; off.save(); }
    msg.textContent = "Saved.";
  } catch (e) {
    if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
    msg.textContent = e.kind === "network" ? "Can't reach the server. Settings need a connection." : e.message;
  }
}

// ------------------------------------------------------------------ devices (pair the Android app)
async function renderDevices() {
  const box = $("screen-devices");
  box.replaceChildren(el("p", { class: "muted", text: "Loading…" }));
  let list;
  try { list = (await api.listDevices()).devices; } catch (e) { return screenError(box, e); }
  const created = el("div", { id: "dev-created" });
  const label = el("input", { id: "dev-label", type: "text", value: "Pixel 9a", maxlength: "60", autocomplete: "off" });
  box.replaceChildren(
    el("h2", { text: "Pair a phone" }),
    el("p", { class: "muted", text: "Make a token for the Android app. It is shown once. Revoke it here if the phone is lost." }),
    el("div", { class: "form" }, el("label", {}, "Name", label),
      el("button", { id: "dev-create", type: "button", class: "primary", onclick: () => createDevice(label.value.trim() || "Phone", created), text: "Create token" }), created),
    el("h3", { text: "Paired devices" }),
    el("ul", { class: "list", id: "dev-list" }, list.length ? list.map((d) => el("li", {},
      el("span", { text: `${d.label || "Device"}${d.revoked_at ? " (revoked)" : ""}` }),
      !d.revoked_at && el("button", { type: "button", class: "revoke", onclick: async () => { await api.revokeDevice(d.id).catch((e) => toast(e.message)); renderDevices(); }, text: "Revoke" }))) : el("li", { class: "muted", text: "None yet." })),
  );
}

async function createDevice(label, box) {
  try {
    const d = await api.createDevice(label);
    const link = `korean-srs://pair?token=${encodeURIComponent(d.token)}&api=${encodeURIComponent(api.apiBase())}`;
    box.replaceChildren(
      el("p", { class: "muted", text: "Token (shown only now):" }), el("code", { class: "token", id: "dev-token", text: d.token }),
      el("p", { class: "muted", text: "Link for the phone:" }), el("code", { class: "token", id: "dev-link", text: link }),
      el("button", { id: "dev-copy", type: "button", text: "Copy link", onclick: async () => {
        try { await navigator.clipboard.writeText(link); toast("Copied"); } catch { toast("Select the link and copy it by hand."); }
      } }));
    const li = $("dev-list");
    if (li) renderDevicesListOnly();
  } catch (e) {
    if (e.kind === "unauthorized" || e.kind === "forbidden") return authProblem(e);
    toast(e.kind === "network" ? "You need to be online to pair a phone." : e.message);
  }
}

/** Refreshes only the device list (keeps the freshly made token on screen). */
async function renderDevicesListOnly() {
  try {
    const list = (await api.listDevices()).devices;
    $("dev-list").replaceChildren(...list.map((d) => el("li", {},
      el("span", { text: `${d.label || "Device"}${d.revoked_at ? " (revoked)" : ""}` }),
      !d.revoked_at && el("button", { type: "button", class: "revoke", onclick: async () => { await api.revokeDevice(d.id).catch((e) => toast(e.message)); renderDevicesListOnly(); }, text: "Revoke" }))));
  } catch {}
}

// ------------------------------------------------------------------ routing
const TABS = ["home", "review", "words", "changes", "stats", "settings", "devices"];
function route() {
  const h = location.hash.slice(1);
  return TABS.includes(h) ? h : "home";
}

function showRoute() {
  const r = route();
  for (const t of TABS) $(`screen-${t}`).hidden = t !== r;
  $("back").hidden = r === "home";
  document.body.dataset.route = r; // the home screen has its own big title, so the header one hides (CSS)
  if (r !== "words") clearTimeout(wordsTimer);
  if (r !== "review") { stopAudio(); closePopup(); }
  if (r === "home") renderHome();
  else if (r === "review") { if (!R.loading) showCurrent(); } // (re)open the card on screen; a listening card plays once
  else if (r === "words") renderWords();
  else if (r === "changes") renderChanges();
  else if (r === "stats") renderStats();
  else if (r === "settings") renderSettings();
  else if (r === "devices") renderDevices();
}
window.addEventListener("hashchange", () => { if (!$("app").hidden) showRoute(); });

// ------------------------------------------------------------------ start
async function onSignedIn(u) {
  user = u;
  api.setTokenSource((force) => auth.getToken(force));
  off.load(u.uid);
  showApp();
  showRoute();
  R.loading = true;
  R.card = null;
  renderReview();
  // Try the network first, but don't make the user wait for it when it hangs: the saved cards are usable.
  await Promise.race([refill(), new Promise((r) => setTimeout(r, 4000))]);
  R.loading = false;
  R.emptyChecked = true; // that refill was the check
  showCurrent();
}

function onSignedOut() {
  user = null;
  off.reset();
  stopAudio();
  showGate("Sign in", "Sign in with Google to study.", { signin: true });
}

async function start() {
  try {
    auth = await import("./auth.js");
  } catch {
    showGate("Can't load sign-in", "Google sign-in didn't load. Check your connection.", { retry: true });
    return;
  }
  auth.onUser((u) => (u ? onSignedIn(u) : onSignedOut()));
}

$("signin").addEventListener("click", async () => {
  try { await auth.signIn(); } catch (e) {
    if (e.code === "auth/popup-closed-by-user" || e.code === "auth/cancelled-popup-request") return;
    $("gate-msg").textContent = "Sign-in failed. Try again.";
  }
});
$("gate-signout").addEventListener("click", () => auth.signOut());
$("gate-retry").addEventListener("click", () => location.reload());

// Answers waiting to sync go out when the connection returns, when the page is shown again, and every 20 s.
window.addEventListener("online", () => { if (user) syncNow().then((ok) => ok && !R.card && onRefresh()); });
document.addEventListener("visibilitychange", () => {
  if (user && document.visibilityState === "visible") syncNow();
  if (user && document.visibilityState === "visible" && route() === "words" && wordsRunning) renderWords(); // (the poll stopped while hidden)
});
setInterval(() => { if (user && off.pendingCount()) syncNow(); }, 20_000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
start();

// The update light is shared by Alex's Pages sites (github.com/alexknight0/pages-common).
// Loaded dynamically so the site still works if jsDelivr is unreachable.
import("https://cdn.jsdelivr.net/gh/alexknight0/pages-common@1.0.0/update.js")
  .then(({ initUpdateLight }) => initUpdateLight({ version: VERSION, buttons: "#version" }))
  .catch((e) => {
    console.warn("update light:", e);
    for (const b of document.querySelectorAll(".version")) {
      b.dataset.state = "unknown";
      b.title = "Couldn't load the update check (offline?).";
    }
  });

// ------------------------------------------------------------------ changes
/** Filter and page state of the Changes page (kept while it redraws). */
const CHANGES_UI = { kind: "all", rows: [], more: false, loading: false };

/** The Changes page: every automatic status change (demotions, promotions) with why, newest first; a Revert button per row. */
async function renderChanges(reset = true) {
  const box = $("screen-changes");
  const ui = CHANGES_UI;
  if (reset) { ui.rows = []; ui.more = false; }
  const note = (msg) => el("p", { class: "banner", id: "changes-note", text: msg });
  const draw = (msg) => {
    const now = Date.now();
    box.replaceChildren(...[
      el("a", { href: "#words", class: "changes-back muted", text: "‹ Words" }),
      el("h2", { text: "Changes" }),
      el("p", { class: "muted", text: "Words Malmun moved between known and learning by itself, and why. Revert puts the old status back." }),
      el("div", { class: "words-chips", id: "changes-chips" }, CHANGE_FILTERS.map((f) =>
        el("button", { type: "button", class: "words-chip", "data-kind": f.id, "aria-pressed": String(ui.kind === f.id), onclick: () => { ui.kind = f.id; renderChanges(); } }, f.label))),
      msg ? note(msg) : null,
      el("ul", { class: "changes", id: "changes-list" }, ui.rows.length ? ui.rows.map((c) => changeRow(c, now)) : [el("li", { class: "muted changes-empty", id: "changes-empty", text: ui.loading ? "Loading…" : "Nothing yet." })]),
      ui.more ? el("button", { type: "button", id: "changes-more", class: "changes-more", onclick: () => renderChanges(false) }, "Show older") : null].filter(Boolean));
  };
  const changeRow = (c, now) => {
    const li = el("li", { class: `change${c.undoneAt ? " reverted" : ""}`, "data-id": String(c.id), "data-kind": c.kind },
      el("div", { class: "change-top" },
        el("b", { class: "change-word", text: c.lemma.split("#")[0] }),
        el("span", { class: `change-arrow ${c.kind}`, text: changeArrow(c) }),
        el("span", { class: "muted change-when", title: new Date(c.at).toLocaleString("en-AU"), text: agoText(c.at, now) })),
      el("p", { class: "change-why", text: c.why }),
      c.undoneAt ? el("span", { class: "muted change-done", text: "Reverted" }) : null,
      canRevert(c) ? el("button", { type: "button", class: "change-revert", onclick: () => revert(c, li) }, "Revert") : null);
    return li;
  };
  const revert = async (c, li) => {
    if (!(await confirmDialog(`Set ${c.lemma.split("#")[0]} back to ${c.from ?? "unknown"}?`))) return;
    try {
      await api.revertChange(c.id);
    } catch (e) {
      if (e.status === 409) { toast("Already reverted"); return renderChanges(); }
      return toast(e.kind === "network" ? "You need to be online to revert." : e.message);
    }
    WORDS_UI.evidence.delete(c.lemma);
    toast("Reverted");
    renderChanges();
  };
  ui.loading = true;
  if (reset) draw(null);
  try {
    const before = !reset && ui.rows.length ? ui.rows[ui.rows.length - 1].id : null;
    const r = await api.getChanges(ui.kind, before);
    if (route() !== "changes") return;
    ui.rows = reset ? r.changes : mergeChanges(ui.rows, r.changes);
    ui.more = !!r.more;
    ui.loading = false;
    draw(null);
  } catch (e) {
    ui.loading = false;
    if (route() !== "changes") return;
    draw(e.kind === "network" ? "Can't reach the server. The Changes page needs a connection." : e.message);
  }
}
