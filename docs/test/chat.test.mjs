import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown, inline, chatTurns, readChatStream } from "../chat.js";

const plain = (parts) => parts.map((p) => (p.style ? `<${p.style}>${p.text}</${p.style}>` : p.text)).join("");

test("inline styles and unmatched markers", () => {
  assert.equal(plain(inline("a **bold** and *it* and _it2_ and `co` end")), "a <b>bold</b> and <i>it</i> and <i>it2</i> and <c>co</c> end");
  assert.equal(plain(inline("2 * 3 and snake_case_name and **open")), "2 * 3 and snake_case_name and **open");
  assert.equal(plain(inline("`**x**`")), "<c>**x**</c>");
});

test("lines: headings, bullets, numbers, nesting, gaps", () => {
  const b = parseMarkdown("# Title\n\n1. **Meaning**: here\n- one\n  - two\n* three\nplain\r\n");
  assert.deepEqual(b.map((x) => [x.marker, x.level, x.heading, x.gap]), [["", 0, true, false], ["1.", 0, false, true], ["•", 0, false, false], ["•", 1, false, false], ["•", 0, false, false], ["", 0, false, false]]);
  assert.equal(plain(b[1].parts), "<b>Meaning</b>: here");
});

test("markup in the model's text stays text (the DOM builder only makes text nodes)", () => {
  const b = parseMarkdown("<img src=x onerror=alert(1)> **<b>x</b>**");
  assert.equal(plain(b[0].parts), "<img src=x onerror=alert(1)> <b><b>x</b></b>");
  assert.ok(b[0].parts.every((p) => typeof p.text === "string"));
});

test("chatTurns drops errors and empty answers", () => {
  assert.deepEqual(chatTurns([{ role: "model", text: "a" }, { role: "user", text: "q" }, { role: "model", text: "boom", error: true }, { role: "model", text: " " }]),
    [{ role: "model", text: "a" }, { role: "user", text: "q" }]);
});

function stream(chunks) {
  const enc = new TextEncoder();
  return { body: new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } }) };
}

test("readChatStream: pieces split across chunks, then done", async () => {
  const got = [];
  const end = await readChatStream(stream(['data: {"d":"안', '녕"}\n\ndata: {"d":" you"}\r\n\r\nda', 'ta: {"done":true,"model":"m1"}\n\n']), (e) => got.push(e.d));
  assert.deepEqual(got, ["안녕", " you"]);
  assert.deepEqual(end, { done: true, model: "m1" });
});

test("readChatStream: an error event, and a stream cut off", async () => {
  assert.deepEqual(await readChatStream(stream(['data: {"error":"busy","code":"THROTTLED"}\n\n']), () => {}), { error: "busy", code: "THROTTLED" });
  const end = await readChatStream(stream(['data: {"d":"half"}\n\n']), () => {});
  assert.equal(end.code, "FAILED");
});

import { packChats, unpackChats } from "../chat.js";

// Regression: stopping before any answer text arrived left the question unanswered; the next question made two user
// turns in a row and the Worker/Gemini refused ("messages must take turns").
test("turns: a question stopped before any answer is not sent with the next one", () => {
  const sent = chatTurns([{ role: "model", text: "answer" }, { role: "user", text: "stopped at once" }, { role: "user", text: "second question" }]);
  assert.deepEqual(sent, [{ role: "model", text: "answer" }, { role: "user", text: "second question" }]);
  const partial = chatTurns([{ role: "model", text: "answer" }, { role: "user", text: "q1" }, { role: "model", text: "half", stopped: true }, { role: "user", text: "q2" }]);
  assert.deepEqual(partial.map((m) => m.role), ["model", "user", "model", "user"]);
});

test("saved chats: newest first, capped, no errors or answerless chats, and they load back", () => {
  const c = (key, t, messages) => [key, { key, sentenceId: "s1", start: 0, end: 2, lemma: "책", ko: "책을", en: "", t, messages, streaming: true, ctrl: {} }];
  const convs = new Map([
    c("a", 1, [{ role: "model", text: "A" }]),
    c("b", 3, [{ role: "model", text: "B" }, { role: "user", text: "q" }, { role: "model", text: "boom", error: true }]),
    c("c", 2, []),
    c("d", 4, [{ role: "user", text: "x" }]),
    c("e", 5, [{ role: "model", text: "E" }]),
  ]);
  const packed = packChats(convs, 2);
  assert.deepEqual(packed.map((x) => x.key), ["e", "b"]);
  assert.deepEqual(packed[1].messages, [{ role: "model", text: "B" }, { role: "user", text: "q" }]);
  assert.equal(packed[0].ctrl, undefined);
  const back = unpackChats(JSON.stringify(packed));
  assert.deepEqual([...back.keys()], ["e", "b"]);
  assert.equal(back.get("b").streaming, false);
  assert.equal(unpackChats("not json").size, 0);
  assert.equal(unpackChats('[{"key":1},null,{"key":"k","sentenceId":"s","ko":"x","messages":[{"role":"bot","text":"y"}]}]').size, 0);
});
