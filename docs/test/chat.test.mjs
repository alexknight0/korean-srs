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
