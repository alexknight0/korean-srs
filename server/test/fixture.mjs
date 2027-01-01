// Starts a local Malmun Worker (wrangler dev --local) with a FAKE vocab API and fake Google keys, seeds
// 6 words, their sentences and tiny silent mp3s, then prints one line `READY {json}` and keeps running.
// Used by docs/tests/test_site.py (Playwright). Nothing here ever reaches the real vocab API or Anki.
// A small control server (JSON over HTTP) lets the test read the fake vocab API's calls: GET /vocab-calls,
// POST /vocab-reset, /vocab-probable/<lemma> (known by reviews), /vocab-set/<lemma>/<status>, /vocab-fail-delete/on|off, /vocab-priority/<lemma>/<1-10>[/auto] (a learning word's priority; bumps the feed), /vocab-no-priority/on|off (an old API without priorities), /vocab-fail-put/on|off (every vocab PUT answers 500: a failed Learn this meaning / state change), /vocab-default/<lemma>/<n>, GET /vocab-delays, GET /gemini-calls,
// POST /gemini-throttle, /gemini-slow (the first piece of each answer comes after 4 s), /gemini-reset. Usage: node test/fixture.mjs <path-to-silent.mp3>
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { entryShardName } from "../src/wordinfo.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "fixture-api-token";
const PROJECT = "dual-subs-2b0407";
const DAY = 86_400_000, MIN = 60_000;
const mp3 = readFileSync(process.argv[2]);

const freePort = () => new Promise((res) => { const s = netServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "good", alg: "RS256", use: "sig" };
function firebaseToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", kid: "good", typ: "JWT" });
  const body = b64({ aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, sub: "uid1", iat: now - 5, exp: now + 6 * 3600, email: "octopus0246@gmail.com", email_verified: true });
  return `${head}.${body}.${createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey).toString("base64url")}`;
}

const jwksPort = await freePort();
const jwks = createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); }).listen(jwksPort, "127.0.0.1");

// Fake vocab API: status per lemma, records every call.
const vocab = { rows: new Map(), ver: 1, calls: [] };
vocab.deleted = new Map(); // lemma -> deleted_at (DELETE /words/<lemma>: the row stays as unknown so since readers hear of it)
vocab.failDelete = false;
vocab.set = (lemma, status, via = "explicit", probable = false, pri = {}) => {
  vocab.ver++; vocab.deleted.delete(lemma);
  const keep = vocab.rows.get(lemma);
  // (a word keeps its stored priority while it stays learning; a new priority from the write is the user's)
  const kept = status === "learning" && keep?.status === "learning" ? { priority: keep.priority, priority_source: keep.priority_source } : {};
  vocab.rows.set(lemma, { lemma, status, via, probable: !!probable, ver: vocab.ver, ...kept, ...(pri.priority ? { priority: pri.priority, priority_source: "user" } : {}) });
};
  // A probably-known word: known by reviews. Set to learning it keeps looking known (via reviews) until delayed.
vocab.setProbable = (lemma) => { vocab.ver++; vocab.rows.set(lemma, { status: "learning", via: "explicit", probable: true, ver: vocab.ver }); };
// Priorities (the vocab API's learning priority): a learning word carries priority + priority_source ("auto" = the default,
// "user" = chosen). `noPriority` plays an old API: no fields, 404 on the priority routes. `defaults` overrides the default (5) per lemma.
vocab.noPriority = false;
vocab.defaults = new Map();
vocab.defaultFor = (lemma) => vocab.defaults.get(lemma) ?? 5;
vocab.view = (r) => (r.probable ? { status: "known", via: "reviews" } : { status: r.status, via: r.status === "unknown" ? "none" : r.via,
  ...(!vocab.noPriority && r.status === "learning" ? { priority: r.priority ?? vocab.defaultFor(r.lemma), priority_source: r.priority_source ?? "auto" } : {}) });
vocab.delays = [];
vocab.failPut = false;
vocab.variants = new Map(); // key '<lemma>#<sense>' -> variant row as the vocab API lists it
vocab.noVariants = false;
vocab.setVariant = (lemma, sense, gloss, status = "learning", extra = {}) => {
  vocab.ver++;
  vocab.variants.set(`${lemma}#${sense}`, { lemma, sense, gloss, detail: extra.detail ?? null, pos: extra.pos ?? null, status, custom: extra.custom ? 1 : 0, source: "test", updated_at: Date.now(),
    ...(extra.priority ? { priority: extra.priority, priority_source: "user" } : {}) });
};
// A variant's priority as the API lists it: a learning variant carries one (its own, else the base word's default, source auto).
vocab.variantView = (r) => { const { priority, priority_source, ...rest } = r;
  return { ...rest, ...(!vocab.noPriority && r.status === "learning" ? { priority: priority ?? vocab.defaultFor(r.lemma), priority_source: priority_source ?? "auto" } : {}) }; };
const vocabPort = await freePort();
createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    vocab.calls.push({ method: req.method, path: decodeURIComponent(url.pathname), body: body ? JSON.parse(body) : null });
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && url.pathname === "/effective") {
      const since = url.searchParams.get("since");
      const rows = [...vocab.rows].filter(([, r]) => (since === null ? r.status !== "unknown" : r.ver > Number(since)))
        .map(([lemma, r]) => ({ lemma, ...vocab.view({ ...r, lemma }) }));
      return res.end(JSON.stringify({ lang: "ko", words: rows, more: false, now: Date.now(), cursor: vocab.ver, rules: 1 }));
    }
    const vr = url.pathname.match(/^\/variants(?:\/([^/]+)\/([^/]+))?$/);
    if (vr) { // the variants routes of the vocab API (new in word-senses); `noVariants` plays an old API that answers 404
      if (vocab.noVariants) { res.statusCode = 404; return res.end("{}"); }
      if (!vr[1] && req.method === "GET") return res.end(JSON.stringify({ lang: "ko", variants: [...vocab.variants.values()].map(vocab.variantView), now: Date.now() }));
      const key = vr[1] && `${decodeURIComponent(vr[1])}#${decodeURIComponent(vr[2])}`;
      if (key && req.method === "PUT") {
        if (vocab.failPut) { res.statusCode = 500; return res.end("{}"); }
        const b = JSON.parse(body), cur = vocab.variants.get(key);
        if (!cur && !b.gloss) { res.statusCode = 400; return res.end("{}"); }
        vocab.ver++;
        vocab.variants.set(key, { ...(cur ?? { lemma: decodeURIComponent(vr[1]), sense: decodeURIComponent(vr[2]), detail: null, pos: null, custom: 0, status: "learning" }),
          ...(b.gloss ? { gloss: b.gloss } : {}), ...(b.status ? { status: b.status } : {}), ...(b.custom !== undefined ? { custom: b.custom } : {}),
          ...(b.detail ? { detail: b.detail } : {}), ...(b.pos ? { pos: b.pos } : {}),
          ...(Number.isInteger(b.priority) ? { priority: b.priority, priority_source: "user" } : {}), source: b.source ?? "test", updated_at: Date.now() });
        return res.end(JSON.stringify({ applied: true, variant: vocab.variantView(vocab.variants.get(key)), now: Date.now() }));
      }
      if (key && req.method === "DELETE") {
        if (!vocab.variants.delete(key)) { res.statusCode = 404; return res.end("{}"); }
        return res.end(JSON.stringify({ deleted: true, now: Date.now() }));
      }
    }
    const delay = url.pathname.match(/^\/words\/(.+)\/delay$/);
    if (req.method === "POST" && delay) {
      const lemma = decodeURIComponent(delay[1]);
      const r = vocab.rows.get(lemma);
      vocab.delays.push(lemma);
      if (r?.probable) { r.probable = false; r.ver = ++vocab.ver; return res.end(JSON.stringify({ lemma, group: lemma, required_days: 120, previous: 60, delayed: true, qualifies: false })); }
      return res.end(JSON.stringify({ lemma, group: lemma, required_days: 60, previous: 60, delayed: false, qualifies: false }));
    }
    const one = url.pathname.match(/^\/words\/([^/]+)$/);
    if (req.method === "DELETE" && one) { // the vocab API's DELETE /words/<lemma>: row gone, variants gone, since readers see unknown
      if (vocab.failDelete) { res.statusCode = 500; return res.end("{}"); }
      const lemma = decodeURIComponent(one[1]);
      const had = vocab.rows.has(lemma) && !vocab.deleted.has(lemma);
      vocab.ver++;
      vocab.rows.set(lemma, { status: "unknown", via: "explicit", probable: false, ver: vocab.ver });
      vocab.deleted.set(lemma, Date.now());
      for (const k of [...vocab.variants.keys()]) if (k.startsWith(`${lemma}#`)) vocab.variants.delete(k);
      return res.end(JSON.stringify({ deleted: had, variants_deleted: 0, applied: true, now: Date.now() }));
    }
    if (req.method === "GET" && one) {
      const lemma = decodeURIComponent(one[1]);
      const r = vocab.rows.get(lemma);
      if (vocab.deleted.has(lemma)) { res.statusCode = 404; return res.end(JSON.stringify({ error: "no such word", deleted_at: vocab.deleted.get(lemma), deleted_by: "korean-dict" })); }
      return res.end(JSON.stringify({ lang: "ko", lemma, ...(r ? vocab.view({ ...r, lemma }) : { status: "unknown", via: "none" }) }));
    }
    // The priority routes (an API without priorities, `noPriority`, answers 404 to all of them).
    const pr = url.pathname.match(/^\/words\/([^/]+)\/priority$/);
    if (vocab.noPriority && (pr || url.pathname === "/priority-default" || url.pathname === "/priority-defaults")) { res.statusCode = 404; return res.end("{}"); }
    if (pr && (req.method === "PUT" || req.method === "DELETE")) {
      if (vocab.failPut) { res.statusCode = 500; return res.end("{}"); }
      const lemma = decodeURIComponent(pr[1]), b = body ? JSON.parse(body) : {}, cur = vocab.rows.get(lemma);
      if (req.method === "PUT" && !(Number.isInteger(b.priority) && b.priority >= 1 && b.priority <= 10)) { res.statusCode = 400; return res.end("{}"); }
      if (!cur || cur.status !== "learning") { res.statusCode = 404; return res.end("{}"); }
      vocab.ver++; cur.ver = vocab.ver;
      if (req.method === "PUT") { cur.priority = b.priority; cur.priority_source = "user"; } else { cur.priority = vocab.defaultFor(lemma); cur.priority_source = "auto"; }
      return res.end(JSON.stringify({ lemma, priority: cur.priority, priority_source: cur.priority_source }));
    }
    if (req.method === "GET" && url.pathname === "/priority-default") { const lemma = url.searchParams.get("lemma"); return res.end(JSON.stringify({ lemma, priority: vocab.defaultFor(lemma) })); }
    if (req.method === "POST" && url.pathname === "/priority-defaults") { return res.end(JSON.stringify({ defaults: Object.fromEntries(JSON.parse(body).lemmas.map((l) => [l, vocab.defaultFor(l)])) })); }
    const m = url.pathname.match(/^\/words\/(.+)$/);
    if (req.method === "PUT" && m) {
      if (vocab.failPut) { res.statusCode = 500; return res.end("{}"); }
      const b = JSON.parse(body), lemma = decodeURIComponent(m[1]);
      if (b.priority !== undefined && !(b.status === "learning" && Number.isInteger(b.priority) && b.priority >= 1 && b.priority <= 10)) { res.statusCode = 400; return res.end("{}"); }
      vocab.set(lemma, b.status, "explicit", b.status === "learning" && vocab.rows.get(lemma)?.probable, { priority: vocab.noPriority ? undefined : b.priority });
      const r = vocab.rows.get(lemma);
      return res.end(JSON.stringify({ applied: true, ...(vocab.noPriority || b.status !== "learning" ? {} : { priority: r.priority ?? vocab.defaultFor(lemma), priority_source: r.priority_source ?? "auto" }) }));
    }
    res.statusCode = 404; res.end("{}");
  });
}).listen(vocabPort, "127.0.0.1");

// Fake Gemini for Ask AI (POST /chat): streams a short answer in pieces and records each request. The first model
// answers 429 when gemini.throttleFirst is set (POST /gemini-throttle on the control server), to check the fallback.
// With MALMUN_REAL_GEMINI=1 the Worker uses the real Gemini API with ~/Documents/gemini-api-key.txt instead.
// Like the real Gemini it refuses a conversation that does not take turns (user, model, user, ...) with a 400.
const gemini = { calls: [], throttleFirst: false, slow: false };
const geminiPort = await freePort();
createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const model = (req.url.match(/models\/([^:]+):/) || [])[1];
    gemini.calls.push({ model, key: req.headers["x-goog-api-key"], body: body ? JSON.parse(body) : null });
    if (gemini.throttleFirst && model === "gemini-3.5-flash-lite") { res.statusCode = 429; return res.end("{}"); }
    const turns = JSON.parse(body).contents;
    if (turns.some((c, i) => c.role !== (i % 2 === 0 ? "user" : "model"))) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { code: 400, message: "Please ensure that multiturn requests alternate between user and model.", status: "INVALID_ARGUMENT" } }));
    }
    res.setHeader("Content-Type", "text/event-stream");
    const piece = (t) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }], role: "model" } }] })}\r\n\r\n`;
    const n = turns.length;
    const pieces = n === 1 ? ["1. **Meaning here**: the word ", "means *this* here.\n\n2. **Its job**:\n- object of the verb"] : ["A follow-up answer (", `${n} messages so far).`];
    let i = 0;
    const next = () => { if (i < pieces.length) { res.write(piece(pieces[i++])); setTimeout(next, 150); } else res.end(); };
    setTimeout(next, gemini.slow ? 4000 : 0);
  });
}).listen(geminiPort, "127.0.0.1");
const realGemini = process.env.MALMUN_REAL_GEMINI === "1";
const geminiVars = realGemini
  ? ["--var", `GEMINI_API_KEY:${readFileSync(join(process.env.HOME, "Documents/gemini-api-key.txt"), "utf8").trim()}`]
  : ["--var", "GEMINI_API_KEY:fake-gemini-key", "--var", `GEMINI_URL:http://127.0.0.1:${geminiPort}`];

// ---- fake korean-dict data: GET /words/:lemma/info falls back to its shards for a word no sentence has meanings for ----
// 삽 (two meanings: the Learn this meaning buttons), 삼 and 삽질 (real words a wrong answer can be: the typed text is tappable); anything else is 404 (not a word).
const DICT = {
  삽: { kr: [{ id: 1, w: "삽", hom: 1, pos: "명사", origin: "鍤", senses: [{ def: "땅을 파는 도구.", en: [["shovel", "A tool for digging."]] }] },
    { id: 2, w: "삽", hom: 2, pos: "의존 명사", senses: [{ def: "삽으로 한 번 뜬 분량.", en: [["shovelful", "An amount picked up in one go with a shovel."]] }] }] },
  삼: { kr: [{ id: 3, w: "삼", hom: 1, pos: "수사", origin: "三", senses: [{ def: "둘에 하나를 더한 수.", en: [["three", "The number after two."]] }] }] },
  삽질: { kr: [{ id: 4, w: "삽질", hom: 1, pos: "명사", senses: [{ def: "삽으로 땅을 파는 일.", en: [["digging", "The act of digging with a shovel."]] }] }] },
};
const dictShards = new Map();
for (const [w, e] of Object.entries(DICT)) { const n = entryShardName(w); dictShards.set(n, { ...(dictShards.get(n) ?? {}), [w]: e }); }
const dictPort = await freePort();
const dictServer = createServer((req, res) => {
  const m = req.url.match(/^\/e\/([0-9a-f]{3})\.json\.gz$/), data = m && dictShards.get(m[1]);
  if (!data) { res.statusCode = 404; return res.end("no"); }
  res.end(gzipSync(Buffer.from(JSON.stringify(data))));
}).listen(dictPort, "127.0.0.1");

const state = mkdtempSync(join(tmpdir(), "korean-srs-fixture-"));
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "korean-srs", "--local", "--persist-to", state], { cwd: root, stdio: "pipe" });
const port = await freePort();
const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state,
  "--var", `API_TOKEN:${TOKEN}`, "--var", `JWKS_URL:http://127.0.0.1:${jwksPort}/`, "--var", "VOCAB_API_TOKEN:fake-vocab-token",
  "--var", `VOCAB_API:http://127.0.0.1:${vocabPort}`, "--var", "VOCAB_WRITE:on", "--var", "VOCAB_VIA:fetch", "--var", `DICT_URL:http://127.0.0.1:${dictPort}/`, ...geminiVars,
  // FIXTURE_D1_FAIL=1: the Worker obeys the test-only header x-d1-fail (see src/d1stats.js); failproxy.mjs sets it for screenshots of the D1 limit.
  ...(process.env.FIXTURE_D1_FAIL === "1" ? ["--var", "D1_STATS:1"] : [])],
{ cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
function cleanup() {
  try { process.kill(-dev.pid, "SIGKILL"); } catch {}
  jwks.close();
  dictServer.close();
  rmSync(state, { recursive: true, force: true });
}
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);

const base = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
  try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
  if (i > 120) { console.error("Worker did not start:\n" + log); process.exit(1); }
  await new Promise((r) => setTimeout(r, 500));
}
const call = async (method, path, body, raw) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};

// ---- seed ----
const known = ["나", "있다", "좋다", "책", "집", "물", "가다", "먹다"];
const words = [["삽", "shovel"], ["파다", "to dig"], ["고르다", "to choose, pick"], ["선택하다", "to choose (formal)"], ["사과", "apple"], ["배", "pear"],
  ["달", "moon"], ["별", "star"], ["책상", "desk"], ["의자", "chair"]]; // the last four only have new spelling cards
for (const w of known) vocab.set(w, "known");
for (const [w] of words.slice(0, 6)) vocab.set(w, "learning");
await call("POST", "/admin/words", { words: words.map(([lemma, english]) => ({ lemma, english, origin: `${lemma} 어원`, deck: "fixture" })) });
const sent = (id, lemma, others, extra = {}) => ({ id, lemma, ko: `${lemma} 문장 ${id}`, en: `sentence ${id}`, lemmas: [lemma, ...others], voice: "Leda", ...extra });
// Word data for two sentences only (the rest have none, like old rows): 책을 = lemma 책 with its particle; 선택하다 has hanja.
const WORDS_SG2 = { segs: [[0, 2, "책"], [3, 6, "고르다"]], glosses: { 책: { en: "book", hanja: [{ sp: "冊", ch: [["冊", "책", "book"]] }] }, 고르다: { en: "to choose; to pick" } } };
const WORDS_SS1 = { segs: [[0, 4, "선택하다"]], glosses: { 선택하다: { en: "to choose", hanja: [{ sp: "選擇", ch: [["選", "선", "choose"], ["擇", "택", "pick"]] }] } } };
const sentences = [
  sent("sa1", "삽", ["나", "책"]), sent("sa2", "삽", ["나", "물"]), sent("sa3", "삽", ["집", "가다"]),
  sent("sp1", "파다", ["나", "물"]), sent("sp2", "파다", ["집", "책"]), sent("sp3", "파다", ["먹다"]),
  sent("sg1", "고르다", ["나", "있다"]), sent("sg2", "고르다", ["책", "좋다"], { ko: "책을 고르다 문장 sg2", words: WORDS_SG2 }), sent("sg3", "고르다", ["물"]),
  sent("ss1", "선택하다", ["나"], { words: WORDS_SS1 }), sent("sn1", "사과", ["먹다"]), sent("sb1", "배", ["먹다"]),
];
await call("POST", "/admin/sentences", { sentences });
for (const s of sentences) await call("PUT", `/admin/audio/${s.id}`, null, mp3);
await call("POST", "/admin/vocab-refresh");
await call("PUT", "/settings", { new_per_day: 3, extra_new_step: 3 });
// Spelling cards of 삽, 파다, 고르다 were learned two days ago (two Goods), so their listening cards are new today.
const rev = (cardId, at, id) => ({ id, cardId, at, rating: 3 });
const events = [];
for (const [i, w] of ["삽", "파다", "고르다"].entries()) {
  events.push(rev(`${w}:spelling`, Date.now() - 2 * DAY, `seed-${i}-a`), rev(`${w}:spelling`, Date.now() - 2 * DAY + 11 * MIN, `seed-${i}-b`));
}
await call("POST", "/sync/reviews", { events });
vocab.calls.length = 0;

const ctl = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/vocab-calls") return res.end(JSON.stringify(vocab.calls));
  if (req.url.startsWith("/vocab-probable/")) { vocab.setProbable(decodeURIComponent(req.url.slice(16))); return res.end("{}"); } // known by reviews
  if (req.url.startsWith("/vocab-variant/")) { const [l, se, g] = req.url.slice(15).split("/").map(decodeURIComponent); vocab.setVariant(l, se, g); return res.end("{}"); } // /vocab-variant/<lemma>/<sense>/<gloss>
  if (req.url.startsWith("/vocab-set/")) { const [l, st] = req.url.slice(11).split("/").map(decodeURIComponent); vocab.set(l, st); return res.end("{}"); } // /vocab-set/<lemma>/<status>
  if (req.url.startsWith("/vocab-priority/")) { // /vocab-priority/<lemma>/<n>[/auto]: the word's priority at the (fake) vocab API, as if set in the vocab site
    const [l, n, src] = req.url.slice(16).split("/").map(decodeURIComponent), r = vocab.rows.get(l);
    if (r) { Object.assign(r, { priority: Number(n), priority_source: src === "auto" ? "auto" : "user", ver: ++vocab.ver }); }
    return res.end("{}");
  }
  if (req.url.startsWith("/vocab-no-priority/")) { vocab.noPriority = req.url.endsWith("/on"); return res.end("{}"); } // an API without priorities (404 on its routes, no fields)
  if (req.url.startsWith("/vocab-default/")) { const [l, n] = req.url.slice(15).split("/").map(decodeURIComponent); vocab.defaults.set(l, Number(n)); return res.end("{}"); }
  if (req.url.startsWith("/vocab-fail-put/")) { vocab.failPut = req.url.endsWith("/on"); return res.end("{}"); } // every vocab PUT answers 500 (on) or works (off)
  if (req.url.startsWith("/vocab-fail-delete/")) { vocab.failDelete = req.url.endsWith("/on"); return res.end("{}"); } // the vocab API's DELETE answers 500 (on) or works (off)
  if (req.url === "/vocab-delays") return res.end(JSON.stringify(vocab.delays));
  if (req.url === "/vocab-reset") { vocab.calls.length = 0; vocab.delays.length = 0; return res.end("{}"); }
  if (req.url === "/gemini-calls") return res.end(JSON.stringify(gemini.calls));
  if (req.url === "/gemini-throttle") { gemini.throttleFirst = true; return res.end("{}"); }
  if (req.url === "/gemini-slow") { gemini.slow = true; return res.end("{}"); }
  if (req.url === "/gemini-reset") { gemini.calls.length = 0; gemini.throttleFirst = false; gemini.slow = false; return res.end("{}"); }
  if (req.url === "/token") return res.end(JSON.stringify({ token: firebaseToken() }));
  res.statusCode = 404; res.end("{}");
});
const ctlPort = await freePort();
ctl.listen(ctlPort, "127.0.0.1");
console.log("READY " + JSON.stringify({ api: base, ctl: `http://127.0.0.1:${ctlPort}`, apiToken: TOKEN, token: firebaseToken() }));
