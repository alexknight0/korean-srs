// Ask AI helpers: Gemini's Markdown answer as DOM (never innerHTML: the text is the model's), and the Worker's answer
// stream (POST /chat, SSE `data: {json}` events, see ../shared/api-contract.md). Pure functions, tested with node.

/**
 * The answer as lines, like Android's chatMarkdown: headings (#), bullets (- * +), numbered items, and inside a line
 * **bold**, *italic* / _italic_ and `code`. A line is {marker, level, heading, gap, parts: [{text, style}]}; gap = a
 * blank line came before it. Anything else stays as written.
 */
export function parseMarkdown(text) {
  const out = [];
  let gap = false;
  for (const raw of String(text).replace(/\r/g, "").split("\n")) {
    if (!raw.trim()) { gap = out.length > 0; continue; }
    const level = Math.floor((raw.match(/^ */)[0].length) / 2);
    const line = raw.trim();
    let m;
    if ((m = /^#{1,6}\s+(.*)$/.exec(line))) out.push({ marker: "", level: 0, heading: true, gap, parts: inline(m[1]) });
    else if ((m = /^[-*+]\s+(.*)$/.exec(line))) out.push({ marker: "•", level, heading: false, gap, parts: inline(m[1]) });
    else if ((m = /^(\d+[.)])\s+(.*)$/.exec(line))) out.push({ marker: m[1], level, heading: false, gap, parts: inline(m[2]) });
    else out.push({ marker: "", level: 0, heading: false, gap, parts: inline(line) });
    gap = false;
  }
  return out;
}

/** **bold**, *italic*, _italic_ and `code` inside one line (nesting allowed); an unmatched marker stays as text. */
export function inline(s, style = null) {
  const parts = [];
  let plain = "";
  const flush = () => { if (plain) { parts.push({ text: plain, style }); plain = ""; } };
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m = null, st = null, nested = true;
    if (rest.startsWith("**")) { m = /^\*\*(.+?)\*\*/.exec(rest); st = "b"; }
    else if (rest.startsWith("`")) { m = /^`([^`]+)`/.exec(rest); st = "c"; nested = false; }
    else if (rest.startsWith("*")) { m = /^\*([^*\s][^*]*?)\*/.exec(rest); st = "i"; }
    else if (rest.startsWith("_") && (i === 0 || !/[\p{L}\p{N}]/u.test(s[i - 1]))) { m = /^_([^_\s][^_]*?)_(?![\p{L}\p{N}])/u.exec(rest); st = "i"; }
    if (m) {
      flush();
      if (nested) parts.push(...inline(m[1], st)); else parts.push({ text: m[1], style: st });
      i += m[0].length;
    } else {
      plain += s[i]; i++;
    }
  }
  flush();
  return parts;
}

const TAGS = { b: "strong", i: "em", c: "code" };

/** The answer as a DocumentFragment of .md-line divs (text nodes only, so the model's text can never become markup). */
export function renderMarkdown(text, doc = document) {
  const frag = doc.createDocumentFragment();
  for (const b of parseMarkdown(text)) {
    const line = doc.createElement("div");
    line.className = "md-line" + (b.heading ? " md-heading" : "") + (b.gap ? " md-gap" : "");
    if (b.level) line.style.marginLeft = `${b.level * 1.2}rem`;
    if (b.marker) {
      const mk = doc.createElement("span");
      mk.className = "md-marker";
      mk.textContent = b.marker;
      line.append(mk);
    }
    const body = doc.createElement("span");
    body.className = "md-text";
    for (const p of b.parts) {
      if (!p.style) { body.append(doc.createTextNode(p.text)); continue; }
      const t = doc.createElement(TAGS[p.style]);
      t.textContent = p.text;
      body.append(t);
    }
    line.append(body);
    frag.append(line);
  }
  return frag;
}

/** The messages to send: the conversation without error notes and empty answers. */
export const chatTurns = (messages) => messages.filter((m) => !m.error && m.text.trim()).map((m) => ({ role: m.role, text: m.text }));

/**
 * Reads the Worker's event stream. Calls onEvent({d}) for text pieces and returns {done: true, model} or
 * {error, code}; a stream that ends with neither was cut off.
 */
export async function readChatStream(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const handle = (block) => {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (typeof ev.d === "string") onEvent(ev);
      else if (ev.done) return { done: true, model: ev.model };
      else if (ev.error) return { error: String(ev.error), code: ev.code };
    }
    return null;
  };
  for (;;) {
    const { value, done } = await reader.read();
    buf += dec.decode(value ?? new Uint8Array(), { stream: !done });
    let at;
    while ((at = buf.search(/\r?\n\r?\n/)) >= 0) {
      const end = buf.slice(at).match(/^\r?\n\r?\n/)[0].length;
      const r = handle(buf.slice(0, at));
      buf = buf.slice(at + end);
      if (r) { reader.cancel().catch(() => {}); return r; }
    }
    if (done) break;
  }
  return buf.trim() ? handle(buf) ?? { error: "The answer was cut off.", code: "FAILED" } : { error: "The answer was cut off.", code: "FAILED" };
}

/**
 * Suggested follow-up questions: a fixed list (no Gemini call, so they cost no quota and show at once). Word chats
 * and whole-sentence chats have their own lists; Android has the same ones (ChatSheet).
 */
export function chatChips(whole) {
  return whole
    ? ["Break it down word by word", "More examples with this grammar", "Say it more casually", "Say it more formally"]
    : ["Why this particle / ending?", "More examples", "Similar words?", "Say it more casually"];
}

/** Chats kept in localStorage: the newest `cap` with an answer, as a list (errors and unfinished answers are not kept). */
export function packChats(convs, cap = 40) {
  return [...convs.values()]
    .map((c) => ({ ...c, messages: chatTurns(c.messages.filter((m) => !m.error)) }))
    .filter((c) => c.messages.some((m) => m.role === "model"))
    .sort((a, b) => (b.t ?? 0) - (a.t ?? 0))
    .slice(0, cap)
    .map((c) => ({ key: c.key, sentenceId: c.sentenceId, start: c.start, end: c.end, lemma: c.lemma, ko: c.ko, en: c.en, t: c.t, messages: c.messages }));
}

/** The saved list back as chats (anything malformed is skipped). */
export function unpackChats(json) {
  const map = new Map();
  let list = [];
  try { list = JSON.parse(json || "[]"); } catch {}
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c.key !== "string" || typeof c.sentenceId !== "string" || typeof c.ko !== "string" || !Array.isArray(c.messages)) continue;
    const messages = c.messages.filter((m) => m && (m.role === "user" || m.role === "model") && typeof m.text === "string");
    if (messages.length) map.set(c.key, { ...c, en: c.en ?? "", messages, streaming: false, ctrl: null });
  }
  return map;
}
