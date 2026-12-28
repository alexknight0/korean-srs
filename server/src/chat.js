// "Ask AI" about a word of a listening sentence: a chat with Gemini, streamed to the client (Alex, 2026-12-22,
// like the Smarter Subtitles extension's word chat). The client sends the sentence id, the word (its segment) and
// the follow-up messages so far; the Worker builds the opening question from the sentence it has, so the website
// and the app ask the same thing, and the Gemini key never leaves the Worker (secret GEMINI_API_KEY).
//
// Answer: text/event-stream, one `data: {json}` per event: {"d": "text"} pieces, then {"done": true, "model"} or
// {"error": "...", "code": "THROTTLED" | "SLOW" | "FAILED"}.

import { HttpError } from "./http.js";
import { loadStatuses } from "./vocab.js";

// Flash-Lite models, in order; a 429 / 503 / 404 / timeout before any text moves on to the next.
export const CHAT_MODELS = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.1-flash-lite"];
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
const FIRST_TEXT_MS = 20_000; // waiting for the first piece of an answer
const MAX_MESSAGES = 30;
const MAX_TEXT = 4000;
const LOCATION_TRIES = 6;

export const CHAT_SYSTEM =
  "You are a friendly Korean tutor for an English speaker who studies Korean with listening flashcards: a Korean sentence " +
  "is played, then shown with its English translation. Answer briefly in plain English, using Korean only for the forms " +
  "themselves. Use **bold** for Korean forms and short bullet lists where they help. No preamble.";

/**
 * Checks the request body: { sentence, start, end, lemma, messages: [{role: user|model, text}] }.
 * Without start, end and lemma (all three missing) the chat is about the whole sentence.
 */
export function checkChatBody(body) {
  const { sentence, start, end, lemma, messages = [] } = body ?? {};
  if (typeof sentence !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(sentence)) throw new HttpError(400, "sentence must be a sentence id");
  const whole = start == null && end == null && lemma == null;
  if (!whole) {
    if (typeof lemma !== "string" || !lemma.trim() || lemma.length > 60) throw new HttpError(400, "lemma must be the word's dictionary form");
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) throw new HttpError(400, "start and end must be the word's place in the sentence");
  }
  if (!Array.isArray(messages) || messages.length > MAX_MESSAGES) throw new HttpError(400, `messages must be a list of at most ${MAX_MESSAGES}`);
  for (const [i, m] of messages.entries()) {
    if (!m || (m.role !== "user" && m.role !== "model") || typeof m.text !== "string" || !m.text.trim() || m.text.length > MAX_TEXT) {
      throw new HttpError(400, "each message needs a role (user or model) and some text");
    }
    // The opening question (from the Worker) is a user turn, so the follow-ups go model, user, model, user, ...
    if (m.role !== (i % 2 === 0 ? "model" : "user")) throw new HttpError(400, "messages must take turns, starting with the model's answer");
  }
  if (messages.length && messages.at(-1).role !== "user") throw new HttpError(400, "the last message must be a question");
  return whole ? { sentence, whole: true, messages } : { sentence, start, end, lemma: lemma.trim(), messages };
}

/** The opening question for the whole sentence: how it is built and what it means. */
export function sentencePrompt({ ko, en, known = [], learning = [] }) {
  const list = (words) => (words.length ? words.join(", ") : "(none)");
  return [
    "Tell me about this whole sentence.",
    "Give:",
    "1. **Meaning**: a natural English rendering and, if it differs, what the Korean literally says, in a line or two.",
    "2. **How it is built**: the parts in order (subject, object, verb, modifiers, ...), with each particle and ending as it appears here and what it adds, one bullet each.",
    "3. **Tone**: the speech level and any nuance, and anything a learner would likely trip over, in a line or two.",
    "Keep it short and plain, written for a learner. I may ask follow-up questions afterwards; answer them like a friendly tutor, briefly.",
    "",
    `Words I know: ${list(known)}`,
    `Words I am learning: ${list(learning)}`,
    "",
    `Sentence: ${ko}`,
    `English: ${en ?? ""}`,
  ].join("\n");
}

/** The opening question: what the word does in this sentence. */
export function chatPrompt({ ko, en, start, end, lemma, gloss = "", meanings = [], known = [], learning = [] }) {
  const marked = ko.slice(0, start) + "【" + ko.slice(start, end) + "】" + ko.slice(end);
  const list = (words) => (words.length ? words.join(", ") : "(none)");
  const senses = meanings.slice(0, 6).map((m) => m.g).filter(Boolean);
  return [
    `Tell me about the word in 【】 in this sentence: "${ko.slice(start, end)}" (dictionary form ${lemma}` +
      (senses.length ? `; the dictionary gives: ${senses.join("; ")}` : gloss ? `; dictionary gloss: ${gloss}` : "") + ").",
    "Give:",
    "1. **Meaning here**: its dictionary form and what it means in this sentence, in a line or two. If it is part of a set expression, give the whole expression.",
    "2. **Its job in the sentence**: what role it plays (subject, object, verb, modifier, ...), and each particle or ending attached to it as it appears here, one bullet each, saying what it adds.",
    "3. **Why this word**: what it adds to the sentence, and any nuance or register compared with similar words, in a line or two.",
    "Keep it short and plain, written for a learner. I may ask follow-up questions afterwards; answer them like a friendly tutor, briefly.",
    "",
    `Words I know: ${list(known)}`,
    `Words I am learning: ${list(learning)}`,
    "",
    `Sentence: ${marked}`,
    `English: ${en ?? ""}`,
  ].join("\n");
}

/** The Gemini conversation for a request: the opening question, then the follow-ups. */
export async function chatContents(env, req) {
  const row = await env.DB.prepare("SELECT ko, en, lemmas, words FROM sentences WHERE id = ?1").bind(req.sentence).first();
  if (!row) throw new HttpError(404, "no such sentence");
  if (!req.whole && req.end > row.ko.length) throw new HttpError(400, "the word is not in the sentence");
  let glossInfo = {};
  try { glossInfo = req.whole ? {} : JSON.parse(row.words || "{}")?.glosses?.[req.lemma] ?? {}; } catch {}
  const statuses = await loadStatuses(env.DB);
  const known = [], learning = [];
  let lemmas = [];
  try { lemmas = JSON.parse(row.lemmas || "[]"); } catch {}
  for (const l of lemmas) {
    if (!req.whole && l === req.lemma) continue;
    const st = statuses.get(l);
    if (st === "known" || st === "ignored") known.push(l);
    else if (st === "learning") learning.push(l);
  }
  const opening = req.whole ? sentencePrompt({ ko: row.ko, en: row.en, known, learning }) : chatPrompt({ ko: row.ko, en: row.en, start: req.start, end: req.end, lemma: req.lemma,
    gloss: glossInfo.en ?? "", meanings: glossInfo.meanings ?? [], known, learning });
  return [{ role: "user", parts: [{ text: opening }] }, ...req.messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] }))];
}

/**
 * Where the Gemini requests are sent from. Gemini refuses some of Cloudflare's locations ("User location is not
 * supported", a 400: 5 of 15 requests from Australia on 2026-12-22), so the request goes through a Durable Object
 * created in western North America (location hint "wnam"), which makes the call from there and streams the answer back.
 */
export class GeminiRelay {
  constructor(state, env) { this.env = env; }
  async fetch(request) { return fetch(request); }
}

function geminiFetch(env, url, init) {
  if (!env.GEMINI_RELAY) return fetch(url, init);
  const stub = env.GEMINI_RELAY.get(env.GEMINI_RELAY.idFromName("gemini-wnam-1"), { locationHint: "wnam" });
  return stub.fetch(new Request(url, init));
}

/** Pieces of text from one Gemini SSE `data:` payload. */
export function textOf(payload) {
  let j;
  try { j = JSON.parse(payload); } catch { return ""; }
  return (j?.candidates?.[0]?.content?.parts ?? []).map((p) => (p.thought ? "" : p.text ?? "")).join("");
}

/** One short English gloss (at most 6 words) for `lemma` as used in the sentence `ko`, asked of Gemini and read in full (not
 *  streamed to a client). Best effort: null when there is no key, no model answers or the answer is empty. */
export async function shortGloss(env, ko, lemma) {
  if (!env.GEMINI_API_KEY) return null;
  const base = env.GEMINI_URL || GEMINI;
  const contents = [{ role: "user", parts: [{ text: `Give a short English gloss (at most 6 words, no quotes, no explanation) for the Korean word "${lemma}" as it is used in this sentence: ${ko}\nAnswer with the gloss only.` }] }];
  for (const model of CHAT_MODELS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await geminiFetch(env, `${base}/models/${model}:streamGenerateContent?alt=sse`, {
        method: "POST", signal: ctl.signal,
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ contents }),
      });
      if (!res.ok) continue;
      const text = (await res.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => textOf(l.slice(5).trim())).join("");
      const gloss = text.replace(/["\n\r]/g, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, 6).join(" ").slice(0, 60);
      if (gloss) return gloss;
    } catch { /* next model */ } finally { clearTimeout(timer); }
  }
  return null;
}

/** Streams the answer: tries each model until one starts answering, then copies its text through. */
export function chatResponse(env, contents, headers) {
  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const out = writable.getWriter();
  const send = (o) => out.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
  (async () => {
    const base = env.GEMINI_URL || GEMINI;
    let throttled = 0, slow = 0, last = "";
    try {
      if (!env.GEMINI_API_KEY) { await send({ error: "Ask AI is not set up on the server (no Gemini key).", code: "FAILED" }); return; }
      // Gemini refuses some of Cloudflare's outgoing addresses ("User location is not supported", a 400); the next
      // request often leaves from another one, so that error is tried again, up to LOCATION_TRIES times in all.
      let located = 0;
      for (let k = 0; k < CHAT_MODELS.length; k++) {
        const model = CHAT_MODELS[k];
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), FIRST_TEXT_MS);
        let res;
        try {
          res = await geminiFetch(env, `${base}/models/${model}:streamGenerateContent?alt=sse`, {
            method: "POST", signal: ctl.signal,
            headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
            body: JSON.stringify({ systemInstruction: { parts: [{ text: CHAT_SYSTEM }] }, contents }),
          });
        } catch (e) {
          console.log(`chat: ${model} fetch failed: ${e?.message ?? e}`);
          clearTimeout(timer); slow++; last = `${model}: no answer`; continue;
        }
        if (!res.ok) {
          clearTimeout(timer);
          last = `${model}: ${res.status}`;
          if (res.status === 429 || res.status === 503) { throttled++; continue; }
          if (res.status === 404) continue;
          const detail = (await res.text().catch(() => "")).slice(0, 500);
          console.log(`chat: ${model} answered ${res.status}: ${detail}`);
          if (res.status === 400 && /location is not supported/i.test(detail) && ++located < LOCATION_TRIES) { k--; continue; } // (same model again)
          if (res.status === 400 && /location is not supported/i.test(detail)) {
            await send({ error: "Gemini refused the server's location this time. Try again.", code: "FAILED" }); return;
          }
          await send({ error: `Gemini answered ${res.status}.`, code: "FAILED" }); return;
        }
        // Copy the text through as it comes. Once any text is out, a failure ends the answer instead of retrying.
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "", any = false;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line.startsWith("data:")) continue;
              const t = textOf(line.slice(5).trim());
              if (t) { if (!any) clearTimeout(timer); any = true; await send({ d: t }); }
            }
          }
        } catch {
          clearTimeout(timer);
          if (!any) { slow++; last = `${model}: timed out`; continue; }
          await send({ error: "The answer was cut off.", code: "FAILED" }); return;
        }
        clearTimeout(timer);
        if (!any) { last = `${model}: empty answer`; continue; }
        await send({ done: true, model }); return;
      }
      console.log(`chat: no model answered (${last})`);
      await send(throttled && !slow
        ? { error: "Gemini's free quota is used up for now. Try again in a minute.", code: "THROTTLED" }
        : slow ? { error: "Gemini is slow right now. Try again.", code: "SLOW" } : { error: "Gemini didn't answer.", code: "FAILED" });
    } catch (e) {
      console.error(e);
      try { await send({ error: "Something went wrong.", code: "FAILED" }); } catch {}
    } finally {
      try { await out.close(); } catch {}
    }
  })();
  return new Response(readable, { status: 200, headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" } });
}
