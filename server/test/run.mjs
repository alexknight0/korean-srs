// Integration tests: runs the real Worker with `wrangler dev --local` (simulated D1 and R2) and checks it
// over HTTP. A fake Google serves the public keys (so Firebase tokens can be signed here) and a FAKE vocab
// API (node:http) stands in for the real one: it records every call, and nothing here ever reaches the
// real vocab API. Instance A has VOCAB_WRITE=on, instance B has it off. Usage: node test/run.mjs
import { variantWords } from "../../tools/senses.mjs";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { replay } from "../src/fsrs.js";
import { DEFAULTS } from "../src/settings.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "test-token-123";
const VOCAB_TOKEN = "fake-vocab-token";
const PROJECT = "dual-subs-2b0407";
const MIN = 60_000, DAY = 86_400_000;

let failures = 0, checks = 0;
function check(name, ok, detail = "") {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
}

const freePort = () => new Promise((res) => { const s = netServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

// ---------- fake Google ----------
function makeKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}
const goodKey = makeKey("good");
const otherKey = makeKey("other");
const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
function firebaseToken(overrides = {}, { key = goodKey, kid = "good" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, sub: "uid1", iat: now - 5, exp: now + 3600,
    email: "octopus0246@gmail.com", email_verified: true, ...overrides };
  const head = b64({ alg: "RS256", kid, typ: "JWT" });
  const body = b64(payload);
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key.privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}
const jwksPort = await freePort();
const jwks = createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ keys: [goodKey.jwk] })); }).listen(jwksPort, "127.0.0.1");

// ---------- fake vocab API ----------
function makeVocab() {
  const v = { rows: new Map(), ver: 1, calls: [], port: 0 };
  v.deleted = new Map(); // lemma -> deleted_at (DELETE /words/<lemma>: the row stays as unknown so since readers hear of it)
  v.failDelete = false;
  v.set = (lemma, status, via = "explicit", probable = false) => { v.ver++; v.deleted.delete(lemma); v.rows.set(lemma, { status, via, probable: !!probable, ver: v.ver }); };
  // A probably-known word: known by reviews. Set to learning it keeps looking known (via reviews) until delayed.
  v.setProbable = (lemma) => { v.ver++; v.rows.set(lemma, { status: "learning", via: "explicit", probable: true, ver: v.ver }); };
  v.view = (r) => (r.probable ? { status: "known", via: "reviews" } : { status: r.status, via: r.status === "unknown" ? "none" : r.via });
  v.delays = [];
  v.failPut = false;
  v.rules = 1;
  v.variants = new Map(); // key '<lemma>#<sense>' -> variant row as the vocab API lists it
  v.noVariants = false; // plays an old API that answers 404 to /variants
  v.setVariant = (lemma, sense, gloss, status = "learning", extra = {}) => {
    v.ver++;
    v.variants.set(`${lemma}#${sense}`, { lemma, sense, gloss, detail: extra.detail ?? null, pos: extra.pos ?? null, status, custom: extra.custom ? 1 : 0, source: "test", updated_at: Date.now() });
  };
  v.puts = () => v.calls.filter((c) => c.method === "PUT");
  v.deletes = () => v.calls.filter((c) => c.method === "DELETE");
  v.server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      v.calls.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && url.pathname === "/effective") {
        const since = url.searchParams.get("since");
        const rows = [...v.rows].filter(([, r]) => (since === null ? r.status !== "unknown" : r.ver > Number(since)))
          .map(([lemma, r]) => ({ lemma, ...v.view(r) }));
        return res.end(JSON.stringify({ lang: "ko", words: rows, more: false, now: Date.now(), cursor: v.ver, rules: v.rules }));
      }
      const vr = url.pathname.match(/^\/variants(?:\/([^/]+)\/([^/]+))?$/);
      if (vr) { // the variants routes of the vocab API (new in word-senses); `noVariants` plays an old API that answers 404
        if (v.noVariants) { res.statusCode = 404; return res.end("{}"); }
        if (!vr[1] && req.method === "GET") return res.end(JSON.stringify({ lang: "ko", variants: [...v.variants.values()], now: Date.now() }));
        const key = vr[1] && `${decodeURIComponent(vr[1])}#${decodeURIComponent(vr[2])}`;
        if (key && req.method === "PUT") {
          if (v.failPut) { res.statusCode = 500; return res.end("{}"); }
          const b = JSON.parse(body), cur = v.variants.get(key);
          if (!cur && !b.gloss) { res.statusCode = 400; return res.end("{}"); }
          v.ver++;
          v.variants.set(key, { ...(cur ?? { lemma: decodeURIComponent(vr[1]), sense: decodeURIComponent(vr[2]), detail: null, pos: null, custom: 0, status: "learning" }),
            ...(b.gloss ? { gloss: b.gloss } : {}), ...(b.status ? { status: b.status } : {}), source: b.source ?? "test", updated_at: Date.now() });
          return res.end(JSON.stringify({ applied: true, variant: v.variants.get(key), now: Date.now() }));
        }
        if (key && req.method === "DELETE") {
          if (!v.variants.delete(key)) { res.statusCode = 404; return res.end("{}"); }
          return res.end(JSON.stringify({ deleted: true, now: Date.now() }));
        }
      }
      const delay = url.pathname.match(/^\/words\/(.+)\/delay$/);
      if (req.method === "POST" && delay) {
        const lemma = decodeURIComponent(delay[1]);
        const r = v.rows.get(lemma);
        v.delays.push(lemma);
        if (r?.probable) { r.probable = false; r.ver = ++v.ver; return res.end(JSON.stringify({ lemma, group: lemma, required_days: 120, previous: 60, delayed: true, qualifies: false })); }
        return res.end(JSON.stringify({ lemma, group: lemma, required_days: 60, previous: 60, delayed: false, qualifies: false }));
      }
      const one = url.pathname.match(/^\/words\/([^/]+)$/);
      if (req.method === "DELETE" && one) { // the vocab API's DELETE /words/<lemma> (migration 0008): row gone, variants gone, since readers see unknown
        if (v.failDelete) { res.statusCode = 500; return res.end("{}"); }
        const lemma = decodeURIComponent(one[1]);
        const had = v.rows.has(lemma) && !v.deleted.has(lemma);
        v.ver++;
        v.rows.set(lemma, { status: "unknown", via: "explicit", probable: false, ver: v.ver });
        v.deleted.set(lemma, Date.now());
        for (const k of [...v.variants.keys()]) if (k.startsWith(`${lemma}#`)) v.variants.delete(k);
        return res.end(JSON.stringify({ deleted: had, variants_deleted: 0, applied: true, now: Date.now() }));
      }
      if (req.method === "GET" && one) {
        const lemma = decodeURIComponent(one[1]);
        const r = v.rows.get(lemma);
        if (v.deleted.has(lemma)) { res.statusCode = 404; return res.end(JSON.stringify({ error: "no such word", deleted_at: v.deleted.get(lemma), deleted_by: "korean-dict" })); }
        return res.end(JSON.stringify({ lang: "ko", lemma, ...(r ? v.view(r) : { status: "unknown", via: "none" }) }));
      }
      const m = url.pathname.match(/^\/words\/(.+)$/);
      if (req.method === "PUT" && m) {
        if (v.failPut) { res.statusCode = 500; return res.end("{}"); }
        const b = JSON.parse(body);
        v.set(decodeURIComponent(m[1]), b.status, "explicit", b.status === "learning" && v.rows.get(decodeURIComponent(m[1]))?.probable);
        return res.end(JSON.stringify({ applied: true }));
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  return v;
}

// ---------- fake Gemini (Ask AI, POST /chat) ----------
const gem = { calls: [], mode: "ok" }; // mode: ok | throttle-first | throttle-all
gem.server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const model = (req.url.match(/models\/([^:]+):/) || [])[1];
    gem.calls.push({ model, key: req.headers["x-goog-api-key"], body: JSON.parse(body) });
    if (gem.located > 0) { gem.located--; res.statusCode = 400; return res.end(JSON.stringify({ error: { code: 400, message: "User location is not supported for the API use.", status: "FAILED_PRECONDITION" } })); }
    if (gem.mode === "throttle-all" || (gem.mode === "throttle-first" && model === "gemini-3.5-flash-lite")) { res.statusCode = 429; return res.end("{}"); }
    res.setHeader("Content-Type", "text/event-stream");
    for (const t of ["Hello ", "there."]) res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\r\n\r\n`);
    res.end();
  });
});
gem.port = await freePort();
gem.server.listen(gem.port, "127.0.0.1");
const sse = (text) => text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));

// ---------- fake GitHub (repository_dispatch) ----------
const gh = { calls: [], mode: "ok" }; // mode: ok | refuse
gh.server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    gh.calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    res.statusCode = gh.mode === "refuse" ? 403 : 204;
    res.end();
  });
});
gh.port = await freePort();
gh.server.listen(gh.port, "127.0.0.1");

// ---------- Worker instances ----------
const state = mkdtempSync(join(tmpdir(), "korean-srs-"));
const STATE_ROOT = state; // (main() has a helper of its own called state)
const procs = [];
async function startInstance(name, write, extraVars = [], { blame = false } = {}) {
  const vocab = makeVocab();
  vocab.port = await freePort();
  vocab.server.listen(vocab.port, "127.0.0.1");
  const port = await freePort();
  const dir = join(state, name);
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "korean-srs", "--local", "--persist-to", dir], { cwd: root, stdio: "pipe" });
  const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", dir, "--test-scheduled",
    "--var", `API_TOKEN:${TOKEN}`, "--var", `JWKS_URL:http://127.0.0.1:${jwksPort}/`, "--var", `VOCAB_API_TOKEN:${VOCAB_TOKEN}`,
    "--var", `VOCAB_API:http://127.0.0.1:${vocab.port}`, "--var", `VOCAB_WRITE:${write}`, "--var", "VOCAB_VIA:fetch",
    "--var", "GEMINI_API_KEY:fake-gemini-key", "--var", `GEMINI_URL:http://127.0.0.1:${gem.port}`, "--var", "D1_STATS:1",
    ...extraVars.flatMap((v) => ["--var", v])],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  procs.push(dev);
  const inst = { name, port, base: `http://127.0.0.1:${port}`, vocab, log: () => log };
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${inst.base}/health`)).ok) break; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) throw new Error(`Worker ${name} did not start:\n${log}`);
  }
  const call = async (method, path, { token = TOKEN, body, raw, headers = {} } = {}) => {
    const res = await fetch(inst.base + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    let data = null;
    try { data = JSON.parse(buf.toString()); } catch { /* audio */ }
    return { status: res.status, data, buf, headers: res.headers };
  };
  // Every read of the routes the held copies serve is asked again with x-d1-fresh (read from the tables, nothing held):
  // the two answers must be the same (src/cache.js). Only `now` and the stats aggregate's cache flag may differ.
  inst.call = async (method, path, opts = {}) => {
    const r = await call(method, path, opts);
    if (method === "GET" && COMPARED.test(path) && r.status === 200 && !opts.headers?.["x-d1-fresh"]) {
      const f = await call(method, path, { ...opts, headers: { ...opts.headers, "x-d1-fresh": "1" } });
      freshCompared++;
      const a = normAnswer(r.data), b = normAnswer(f.data);
      if (f.status !== r.status || a !== b) { let i = 0; while (a[i] === b[i]) i++; freshDiffs.push(`${name} ${path}: held ...${a.slice(Math.max(0, i - 150), i + 150)} | fresh ...${b.slice(Math.max(0, i - 150), i + 150)}`); }
    }
    return r;
  };
  inst.rawCall = call;
  // The sections before "blame" test the scheduler and the queue as they were: a failed listening sentence would otherwise blame (and
  // demote) the known words of those fixtures. The blame section runs with it on.
  if (!blame) await call("PUT", "/settings", { body: { blame_enabled: false } });
  return inst;
}

const COMPARED = /^\/(sync\/batch|overview|words|stats|admin\/pool|admin\/vocab-snapshot)(\?|$)/;
let freshCompared = 0;
/** An answer without what depends on the clock (now, the Good/Again previews) or on the stats cache (agg.cached). */
const normAnswer = (d) => JSON.stringify(d, (k, v) => (k === "now" || k === "preview" || (k === "agg" && v && typeof v.cached === "boolean") ? undefined : v));
const freshDiffs = [];

function cleanup() {
  for (const p of procs) { try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ } }
  jwks.close();
  gem.server.close();
  gh.server.close();
  rmSync(state, { recursive: true, force: true });
}

let seq = 0;
const eid = () => `ev-${Date.now().toString(36)}-${++seq}`;
const rev = (cardId, at, rating = 3, extra = {}) => ({ id: eid(), cardId, at, rating, ...extra });
const und = (cardId, at, undoes) => ({ id: eid(), cardId, kind: "undo", undoes, at });

async function main() {
  const A = await startInstance("A", "on");
  const B = await startInstance("B", "off");
  const C = await startInstance("C", "on", [`GITHUB_API:http://127.0.0.1:${gh.port}`, "GITHUB_DISPATCH_TOKEN:fake-dispatch-token"]);
  const now = Date.now();

  // ---------- access ----------
  check("health needs no sign-in", (await A.call("GET", "/health", { token: null })).status === 200);
  check("no token is 401", (await A.call("GET", "/stats", { token: null })).status === 401);
  check("wrong token is 401", (await A.call("GET", "/stats", { token: "nope" })).status === 401);
  check("firebase token from the allowed account works", (await A.call("GET", "/stats", { token: firebaseToken() })).status === 200);
  check("firebase token for another email is 403", (await A.call("GET", "/stats", { token: firebaseToken({ email: "x@example.com" }) })).status === 403);
  check("forged signature is 401", (await A.call("GET", "/stats", { token: firebaseToken({}, { key: otherKey }) })).status === 401);
  check("expired firebase token is 401", (await A.call("GET", "/stats", { token: firebaseToken({ exp: Math.floor(Date.now() / 1000) - 10 }) })).status === 401);

  // ---------- devices ----------
  const fb = firebaseToken();
  let r = await A.call("POST", "/devices", { token: fb, body: { label: "pixel" } });
  const dev1 = r.data;
  check("create a device token (once)", r.status === 200 && dev1.token.startsWith("mlm_") && dev1.token.length > 40, JSON.stringify(r.data));
  check("device token reaches /stats, /settings GET, /sync/batch", (await A.call("GET", "/stats", { token: dev1.token })).status === 200
    && (await A.call("GET", "/settings", { token: dev1.token })).status === 200 && (await A.call("GET", "/sync/batch", { token: dev1.token })).status === 200);
  check("device token cannot reach /devices, /admin, PUT /settings",
    (await A.call("GET", "/devices", { token: dev1.token })).status === 403
    && (await A.call("POST", "/devices", { token: dev1.token })).status === 403
    && (await A.call("GET", "/admin/pool", { token: dev1.token })).status === 403
    && (await A.call("PUT", "/settings", { token: dev1.token, body: { new_per_day: 5 } })).status === 403);
  check("admin needs the API token (firebase is 403)", (await A.call("GET", "/admin/pool", { token: fb })).status === 403);
  r = await A.call("GET", "/devices", { token: fb });
  check("devices list never shows the token or its hash", r.status === 200 && r.data.devices.length === 1 && !JSON.stringify(r.data).includes(dev1.token) && !("token_hash" in r.data.devices[0]));
  r = await A.call("POST", "/devices", { token: fb, body: { label: "old" } });
  const dev2 = r.data;
  r = await A.call("DELETE", `/devices/${dev2.id}`, { token: fb });
  check("revoke a device", r.status === 200);
  check("a revoked device token is 401", (await A.call("GET", "/stats", { token: dev2.token })).status === 401);
  check("a made-up device token is 401", (await A.call("GET", "/stats", { token: "mlm_" + "x".repeat(43) })).status === 401);

  // ---------- settings ----------
  r = await A.call("GET", "/settings");
  check("default settings", r.data.settings.new_per_day === 10 && r.data.settings.known_threshold === 21 && r.data.settings.day_start_hour === 4 && r.data.settings.timezone === "Australia/Brisbane");
  check("bad setting values are 400", (await A.call("PUT", "/settings", { body: { new_per_day: -1 } })).status === 400
    && (await A.call("PUT", "/settings", { body: { nope: 1 } })).status === 400);

  // ---------- seed words / sentences / vocab ----------
  for (const w of ["나", "있다", "좋다", "책", "집", "물", "가다", "먹다"]) A.vocab.set(w, "known");
  const words = [
    ["삽", "shovel"], ["파다", "to dig"], ["고르다", "to choose, pick"], ["선택하다", "to choose (formal)"],
    ["사과", "apple"], ["배", "pear"], ["별", "star"], ["달", "moon"],
    ["책", "book"], ["집", "house"], ["물", "water"],
  ];
  r = await A.call("POST", "/admin/words", { body: { words: words.map(([lemma, english]) => ({ lemma, english, origin: `${lemma} origin`, deck: "test" })) } });
  check("admin words upsert", r.status === 200 && r.data.words === 11, JSON.stringify(r.data));
  check("admin words reject a bad lemma", (await A.call("POST", "/admin/words", { body: { words: [{ lemma: "a:b", english: "x" }] } })).status === 400);
  const sent = (id, lemma, lemmas, extras) => ({ id, lemma, ko: `${id} 문장`, en: `${id} sentence`, lemmas, extras, voice: "Leda" });
  r = await A.call("POST", "/admin/sentences", { body: { sentences: [
    sent("sa1", "삽", ["삽", "나", "책", "있다"]), sent("sa2", "삽", ["삽", "나", "물", "좋다"]), sent("sa3", "삽", ["삽", "집", "가다", "책"]),
    sent("sbad", "삽", ["삽", "나", "미지"]), // 미지 unknown: not servable
    sent("sx1", "파다", ["파다", "삽", "나"], ["삽"]), // extras allows the unknown word 삽
    sent("sn1", "사과", ["사과", "먹다"]), sent("sn2", "배", ["배", "먹다"]),
  ] } });
  check("admin sentences stored", r.status === 200 && r.data.stored === 7, JSON.stringify(r.data));
  check("sentence with 2 extras is 400", (await A.call("POST", "/admin/sentences", { body: { sentences: [sent("e2", "삽", ["삽", "a", "b"], ["a", "b"])] } })).status === 400);
  check("sentence without its target in lemmas is 400", (await A.call("POST", "/admin/sentences", { body: { sentences: [sent("e3", "삽", ["나"])] } })).status === 400);
  check("sentence with non-string lemmas is 400", (await A.call("POST", "/admin/sentences", { body: { sentences: [{ ...sent("e4", "삽", ["삽"]), lemmas: ["삽", 3] }] } })).status === 400);
  check("sentence extra not in lemmas is 400", (await A.call("POST", "/admin/sentences", { body: { sentences: [sent("e5", "삽", ["삽"], ["zz"])] } })).status === 400);

  // audio
  const mp3 = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  check("audio for a missing sentence is 404", (await A.call("PUT", "/admin/audio/nope", { raw: mp3 })).status === 404);
  for (const id of ["sa1", "sa2", "sa3", "sbad", "sx1", "sn1", "sn2"]) {
    r = await A.call("PUT", `/admin/audio/${id}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
    if (r.status !== 200) check(`audio upload ${id}`, false, JSON.stringify(r.data));
  }
  r = await A.call("GET", "/audio/sa1");
  check("audio served with auth", r.status === 200 && r.buf.equals(mp3) && /private/.test(r.headers.get("cache-control")), `${r.status}`);
  r = await A.call("GET", "/audio/sa1", { headers: { Range: "bytes=10-19" } });
  check("audio Range request is 206 with the right bytes", r.status === 206 && r.buf.equals(mp3.subarray(10, 20)) && r.headers.get("content-range") === "bytes 10-19/1000", `${r.status} ${r.headers.get("content-range")}`);
  r = await A.call("GET", "/audio/sa1", { headers: { Range: "bytes=990-" } });
  check("open-ended Range", r.status === 206 && r.buf.length === 10);
  check("audio needs sign-in", (await A.call("GET", "/audio/sa1", { token: null })).status === 401);
  check("device token can fetch audio", (await A.call("GET", "/audio/sa1", { token: dev1.token })).status === 200);

  r = await A.call("POST", "/admin/vocab-refresh");
  check("vocab cache refresh (full) reads the fake", r.data.refreshed && r.data.rows === 8, JSON.stringify(r.data));
  check("vocab calls carry the configured token and only go to the fake", A.vocab.calls.length > 0 && A.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`));
  r = await A.call("GET", "/admin/vocab-snapshot");
  check("vocab snapshot lists known words", r.data.known.includes("책") && r.data.known.length === 8);

  // ---------- helpers for state ----------
  const Y = now - DAY; // 'yesterday': a different app day from today
  // Introduces a word's cards before today: spelling and listening, two Goods each, so both are in review state.
  async function introduce(lemma, { listening = true, spelling = true } = {}) {
    const evs = [];
    for (const [kind, on] of [["spelling", spelling], ["listening", listening]]) {
      if (!on) continue;
      evs.push(rev(`${lemma}:${kind}`, Y - 2 * DAY, 3), rev(`${lemma}:${kind}`, Y - 2 * DAY + 11 * MIN, 3));
    }
    const res = await A.call("POST", "/sync/reviews", { body: { events: evs } });
    if (res.status !== 200) throw new Error(`introduce ${lemma}: ${JSON.stringify(res.data)}`);
    return res.data;
  }

  // Known words that stay known: both listening/spelling cards carry a long review history (stability far above 21 days),
  // so the app's own known/learning decision leaves them alone. Returns the reps of each card.
  const reps = {};
  async function introduceKnown(lemma) {
    const offs = [0, 11 * MIN, 2 * DAY + 11 * MIN, 13 * DAY + 11 * MIN, 113 * DAY];
    const evs = ["spelling", "listening"].flatMap((k) => offs.map((o) => rev(`${lemma}:${k}`, now - 3 * DAY - (offs[4] - o), 3)));
    const res = await A.call("POST", "/sync/reviews", { body: { events: evs } });
    for (const c of res.data.cards) reps[c.id] = c.reps;
    if (res.data.statusChanges.length) throw new Error(`introduceKnown changed status ${JSON.stringify(res.data.statusChanges)}`);
  }

  // ---------- FSRS: replay equality, idempotence, out-of-order, learning steps ----------
  const c1 = "사과:spelling";
  const e1 = rev(c1, now - 5 * DAY, 1);
  const e2 = rev(c1, now - 5 * DAY + 3 * MIN, 3);
  const e3 = rev(c1, now - 3 * DAY, 3);
  r = await A.call("POST", "/sync/reviews", { body: { events: [e3, e1] } }); // out of order, third before second
  check("events applied", r.data.applied.length === 2 && r.data.duplicate.length === 0);
  r = await A.call("POST", "/sync/reviews", { body: { events: [e2, e3, e1] } });
  check("idempotent: the same ids again change nothing", r.data.applied.length === 1 && r.data.duplicate.length === 2, JSON.stringify(r.data));
  const row = r.data.cards.find((c) => c.id === c1);
  const expected = replay([e1, e2, e3].map((e) => ({ ...e, kind: "review", received_at: 0 })), DEFAULTS);
  check("card state equals a replay of the whole log after out-of-order and duplicate submission",
    row.due === expected.due && Math.abs(row.stability - expected.stability) < 1e-9 && row.reps === expected.reps && row.state === expected.state,
    `${JSON.stringify(row)} vs ${expected.due} ${expected.stability}`);
  const againOnly = await A.call("POST", "/sync/reviews", { body: { events: [rev("배:spelling", now - 3 * MIN, 1)] } });
  check("learning step: Again -> due in about 1 minute", Math.abs(againOnly.data.cards[0].due - (now - 3 * MIN) - MIN) < 5000, JSON.stringify(againOnly.data.cards[0]));
  const goodNew = await A.call("POST", "/sync/reviews", { body: { events: [rev("별:spelling", now - 3 * MIN, 3)] } });
  check("learning step: Good on a new card -> due in about 10 minutes", Math.abs(goodNew.data.cards[0].due - (now - 3 * MIN) - 10 * MIN) < 5000, JSON.stringify(goodNew.data.cards[0]));
  check("a card response carries previews for good and again", goodNew.data.cards[0].preview.good.due > goodNew.data.cards[0].preview.again.due);
  check("a bad rating is 400", (await A.call("POST", "/sync/reviews", { body: { events: [{ id: "bad-1", cardId: c1, rating: 2, at: now }] } })).status === 400);
  check("unknown card is reported as rejected", (await A.call("POST", "/sync/reviews", { body: { events: [rev("nope:spelling", now)] } })).data.rejected.length === 1);

  // ---------- multi-step undo ----------
  const cu = "달:spelling";
  const u1 = rev(cu, now - 4 * DAY), u2 = rev(cu, now - 4 * DAY + 11 * MIN), u3 = rev(cu, now - 2 * DAY);
  await A.call("POST", "/sync/reviews", { body: { events: [u1, u2, u3] } });
  r = await A.call("POST", "/sync/reviews", { body: { events: [und(cu, now - 1000, u3.id), und(cu, now - 900, u2.id)] } });
  check("two undos step the card back", r.data.cards[0].reps === 1 && r.data.cards[0].state === 1, JSON.stringify(r.data.cards[0]));
  // the third undo arrives later, from an offline device: its `at` is older than the earlier undos
  r = await A.call("POST", "/sync/reviews", { body: { events: [und(cu, now - 5000, u1.id)] } });
  check("3 reviews, 3 undos -> the card is new again (offline undo with an old time)", r.data.cards[0].state === 0 && r.data.cards[0].reps === 0 && r.data.cards[0].due === null, JSON.stringify(r.data.cards[0]));
  const undoOfUndo = und(cu, now - 40, "undo-target-x");
  await A.call("POST", "/sync/reviews", { body: { events: [undoOfUndo] } });
  r = await A.call("POST", "/sync/reviews", { body: { events: [und(cu, now - 30, undoOfUndo.id)] } });
  check("undo of an undo is rejected (named in `rejected`)", r.data.rejected.length === 1 && /undo/.test(r.data.rejected[0].reason), JSON.stringify(r.data));
  const ue = rev(cu, now - 2000);
  await A.call("POST", "/sync/reviews", { body: { events: [und(cu, now - 1500, ue.id)] } }); // undo first
  r = await A.call("POST", "/sync/reviews", { body: { events: [ue] } }); // then the review it cancels arrives
  check("an undo that arrives before its review still cancels it", r.data.cards[0].state === 0, JSON.stringify(r.data.cards[0]));

  // ---------- hints ----------
  // Hints are compared within the pool of introduced/learning/known words: introduce 선택하다 first.
  await A.call("POST", "/sync/reviews", { body: { events: [rev("선택하다:spelling", now - 4 * MIN, 3)] } });
  r = await A.call("GET", "/sync/batch?limit=200");
  const byId = Object.fromEntries(r.data.cards.map((c) => [c.id, c]));
  const choose = byId["고르다:spelling"];
  check("a spelling card whose gloss overlaps an introduced word carries a hint",
    choose && choose.prompt.hint, JSON.stringify(choose?.prompt));
  if (choose?.prompt.hint) {
    const sh = choose.prompt.hint.shown[0];
    check("hint pattern shows only the chosen syllable", choose.prompt.hint.pattern.split(" ").filter((x) => x !== "_").length === choose.prompt.hint.shown.length);
    check("the shown syllable differs from the confusable word at that position", [..."고르다"][sh] !== [..."선택하다"][sh] || sh >= 4);
  }
  check("previews carry the wait in ms (`in`), measured from the batch time",
    r.data.cards.every((c) => !c.preview || (c.preview.good.in === c.preview.good.due - r.data.now && c.preview.again.in === c.preview.again.due - r.data.now)), JSON.stringify(r.data.cards[0]?.preview));
  check("a word with no similar gloss has no hint", byId["삽:spelling"].prompt.hint === null && byId["사과:spelling"].prompt.hint === null);
  const again = await A.call("GET", "/sync/batch?limit=200");
  check("the hint is stable across refreshes", JSON.stringify(again.data.cards.find((c) => c.id === choose.id).prompt.hint) === JSON.stringify(choose.prompt.hint));

  // ---------- sentence serving ----------
  await introduce("삽");
  {
    const b = await A.call("GET", "/sync/batch?limit=200&kind=listening");
    const lc = b.data.cards.find((c) => c.id === "삽:listening");
    check("a listening card carries the word's other sentences (alts), each a full prompt, none the main one",
      lc && lc.prompt.alts.every((a) => a.sentenceId && a.audioUrl && a.ko && a.sentenceId !== lc.prompt.sentenceId && !("alts" in a))
      && new Set(lc.prompt.alts.map((a) => a.sentenceId)).size === lc.prompt.alts.length, JSON.stringify(b.data.cards.map((c) => [c.id, c.prompt.sentenceId, c.prompt.alts?.length])));
    check("alts carry no segs/words (they come from POST /sentences/words)", lc.prompt.alts.every((a) => !("segs" in a) && !("words" in a)));
    check("POST /sentences/words rejects a bad body and works for a device token", (await A.call("POST", "/sentences/words", { body: { ids: "x" } })).status === 400
      && (await A.call("POST", "/sentences/words", { token: dev1.token, body: { ids: ["sg2"] } })).status === 200);
  }
  await introduce("파다", { listening: true });
  for (const k of ["책", "집", "물"]) await introduceKnown(k);
  r = await A.call("GET", "/sync/batch?limit=200");
  const lis = r.data.cards.find((c) => c.id === "삽:listening");
  check("a listening card is served with sentence, audio url and previews", lis && /^sa[123]$/.test(lis.prompt.sentenceId) && lis.prompt.audioUrl === `/audio/${lis.prompt.sentenceId}` && lis.prompt.ko && lis.prompt.en && lis.preview.good, JSON.stringify(lis));
  // (Again keeps a card in relearning, so it keeps being served in the loops below.)
  check("the unknown-lemma sentence is never served", !["sbad"].includes(lis?.prompt.sentenceId));
  const pk = r.data.cards.find((c) => c.id === "파다:listening");
  check("a sentence with an allowed extra word is served", pk && pk.prompt.sentenceId === "sx1", JSON.stringify(pk?.prompt));

  // no repeat until the pool is exhausted, then a new cycle
  const served = [];
  for (let i = 0; i < 4; i++) {
    const b = await A.call("GET", "/sync/batch?limit=200");
    const c = b.data.cards.find((x) => x.id === "삽:listening");
    served.push(c.prompt.sentenceId);
    const done = await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - (10 - i) * MIN, 1, { sentenceId: c.prompt.sentenceId })] } });
    if (done.status !== 200) check("review with sentence", false, JSON.stringify(done.data));
  }
  check("no sentence repeats until the pool (3 valid) is used up", new Set(served.slice(0, 3)).size === 3, served.join(","));
  check("then a new cycle starts without repeating the previous one", served[3] !== served[2], served.join(","));
  check("the invalid sentence was never served", !served.includes("sbad"));

  // serve-time revalidation: 물 falls out of the known set -> sa2 (needs 물) is dropped
  A.vocab.set("물", "unknown");
  await A.call("POST", "/admin/vocab-refresh");
  const after = [];
  for (let i = 0; i < 6; i++) {
    const b = await A.call("GET", "/sync/batch?limit=200");
    const c = b.data.cards.find((x) => x.id === "삽:listening");
    if (!c) { after.push("(none)"); break; }
    after.push(c.prompt.sentenceId);
    await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - (4 - i * 0.1) * MIN, 1, { sentenceId: c.prompt.sentenceId })] } });
  }
  check("revalidation drops a sentence when its other word leaves the known set", after.length > 0 && !after.includes("sa2") && after.every((x) => ["sa1", "sa3"].includes(x)), after.join(","));
  A.vocab.set("물", "known");
  await A.call("POST", "/admin/vocab-refresh");

  // bad sentence removed
  r = await A.call("POST", "/sentences/sa1/bad", { token: dev1.token });
  check("mark a sentence bad", r.status === 200);
  const afterBad = [];
  for (let i = 0; i < 4; i++) {
    const b = await A.call("GET", "/sync/batch?limit=200");
    const c = b.data.cards.find((x) => x.id === "삽:listening");
    afterBad.push(c?.prompt.sentenceId);
    if (c) await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - (3 - i * 0.1) * MIN, 1, { sentenceId: c.prompt.sentenceId })] } });
  }
  check("a bad sentence is never served again", afterBad.length && !afterBad.includes("sa1"), afterBad.join(","));
  check("marking a missing sentence is 404", (await A.call("POST", "/sentences/none/bad")).status === 404);

  // ---------- a review only changes its own card (the Anki model: no credit for other words in the sentence) ----------
  // 삽 listening sentence sa3 contains 집, 가다 and 책 (known words with listening cards).
  r = await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - 60_000, 3, { sentenceId: "sa3" })] } });
  check("a Good listening review changes only its own card", r.data.cards.length === 1 && r.data.cards[0].id === "삽:listening", JSON.stringify(r.data.cards.map((c) => c.id)));
  const ownGood = r.data.applied[0];
  r = await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - 40_000, 1, { sentenceId: "sa3" })] } });
  check("an Again listening review changes only its own card", r.data.cards.length === 1 && r.data.cards[0].id === "삽:listening");
  r = await A.call("POST", "/sync/reviews", { body: { events: [und("삽:listening", now - 30_000, ownGood)] } });
  check("undo changes only the card it undoes", r.data.cards.length === 1 && r.data.cards[0].id === "삽:listening", JSON.stringify(r.data.cards.map((c) => c.id)));
  check("the old lose_credit_for_all_words setting no longer exists", (await A.call("PUT", "/settings", { body: { lose_credit_for_all_words: true } })).status === 400);
  r = await A.call("POST", "/admin/words", { body: { words: [{ lemma: "먹다", english: "to eat" }] } });
  A.vocab.set("먹다", "known");
  await A.call("POST", "/admin/sentences", { body: { sentences: [sent("sp1", "삽", ["삽", "먹다", "나"])] } });
  await A.call("PUT", "/admin/audio/sp1", { raw: mp3 });
  r = await A.call("POST", "/sync/reviews", { body: { events: [rev("삽:listening", now - 10_000, 3, { sentenceId: "sp1" })] } });
  check("a listening review never introduces another word's card (먹다 listening stays new)", !r.data.cards.some((c) => c.id === "먹다:listening"));

  // ---------- burying, new limit, extra-new ----------
  r = await A.call("GET", "/sync/batch?limit=200");
  const ids = r.data.cards.map((c) => c.id);
  check("a word whose spelling card was reviewed today has its listening card buried", !ids.includes("배:listening") && !ids.includes("별:listening"));
  check("a word whose spelling card was introduced before today has its listening card available as new", ids.includes("사과:listening") && r.data.cards.find((c) => c.id === "사과:listening").isNew);
  // ---------- study only one kind ----------
  const onlyL = await A.call("GET", "/sync/batch?limit=200&kind=listening");
  const onlyS = await A.call("GET", "/sync/batch?limit=200&kind=spelling");
  check("kind=listening serves only listening cards", onlyL.status === 200 && onlyL.data.cards.length > 0 && onlyL.data.cards.every((c) => c.kind === "listening"), JSON.stringify(onlyL.data.cards?.map((c) => c.id)));
  check("kind=spelling serves only spelling cards", onlyS.status === 200 && onlyS.data.cards.length > 0 && onlyS.data.cards.every((c) => c.kind === "spelling"));
  check("a kind filter does not bury the listening card of a word reviewed today", onlyL.data.cards.some((c) => c.id === "배:listening" || c.id === "별:listening"));
  check("an unknown kind is rejected", (await A.call("GET", "/sync/batch?kind=audio")).status === 400);
  const ov = await A.call("GET", "/overview");
  const cnt = (cards, isNew, st) => cards.filter((c) => (isNew ? c.isNew : !c.isNew && (st === 2 ? c.state === 2 : c.state !== 2))).length;
  const sameAs = (m, b) => m.new === cnt(b, true) && m.review === cnt(b, false, 2) && m.learning === cnt(b, false, 1);
  check("overview: counts per mode match what the batch for that mode serves",
    ov.status === 200 && sameAs(ov.data.modes.listening, onlyL.data.cards) && sameAs(ov.data.modes.spelling, onlyS.data.cards)
    && sameAs(ov.data.modes.all, (await A.call("GET", "/sync/batch?limit=200")).data.cards), JSON.stringify(ov.data));
  check("overview: limits and today's numbers are present", Number.isInteger(ov.data.new_limit) && Number.isInteger(ov.data.known) && typeof ov.data.day === "string");
  check("overview: a device token may read it", (await A.call("GET", "/overview", { token: dev1.token })).status === 200);

  r = await A.call("GET", "/sync/batch?limit=200");
  const newLimit0 = r.data.counts;
  check("counts expose the new limit", newLimit0.new_limit === 10 && newLimit0.new_left >= 0, JSON.stringify(newLimit0));
  // use up what is left of today's limit with fresh words
  const extra = Array.from({ length: 25 }, (_, i) => ({ lemma: `신${i}`, english: `fresh${i}` }));
  await A.call("POST", "/admin/words", { body: { words: extra } });
  const left = (await A.call("GET", "/sync/batch?limit=200")).data.counts.new_left;
  const fresh1 = (await A.call("GET", "/sync/batch?limit=200")).data.cards.filter((c) => c.isNew).slice(0, left);
  r = await A.call("POST", "/sync/reviews", { body: { events: fresh1.map((c, i) => rev(c.id, now - 1000 + i, 3)) } });
  r = await A.call("GET", "/sync/batch?limit=200");
  check("when today's limit is used up, no new card is offered", r.data.counts.new_left === 0 && !r.data.cards.some((c) => c.isNew), JSON.stringify(r.data.counts));
  const before = r.data.counts.introduced_today;
  r = await A.call("POST", "/cards/extra-new", { body: {} });
  check("extra-new adds the default step (10)", r.status === 200 && r.data.extra === 10, JSON.stringify(r.data));
  r = await A.call("GET", "/sync/batch?limit=200");
  check("after extra-new more new cards appear (at most the extra)", r.data.counts.new_left === 10 && r.data.cards.filter((c) => c.isNew).length === 10 && r.data.counts.introduced_today === before, JSON.stringify(r.data.counts));
  await A.call("POST", "/cards/extra-new", { body: { n: 5 } });
  check("extra-new accumulates", (await A.call("GET", "/sync/batch?limit=200")).data.counts.extra_new_today === 15);
  check("extra-new rejects nonsense", (await A.call("POST", "/cards/extra-new", { body: { n: 0 } })).status === 400);

  // ---------- known/learning hysteresis and vocab writes ----------
  const D = DAY;
  // Chains of Good reviews; the last one lands just before now. offsets in ms from the start.
  const chain = (cardId, offsets) => {
    const last = offsets[offsets.length - 1];
    return offsets.map((o) => rev(cardId, now - 2000 - (last - o), 3));
  };
  const low = [0, 11 * MIN, 2 * D + 11 * MIN];                     // 3 goods: stability ~11 (< 14)
  const mid = [0, 11 * MIN, 2 * D + 11 * MIN, 4 * D + 11 * MIN];   // 4th after only 2 days: ~19.5 (between 14 and 21)
  const high = [0, 11 * MIN, 2 * D + 11 * MIN, 13 * D + 11 * MIN]; // ~46 (>= 21)
  const wordsH = ["승", "강", "봄", "산", "섬"].map((lemma) => ({ lemma, english: `h-${lemma}` }));
  await A.call("POST", "/admin/words", { body: { words: wordsH } });
  const submitBoth = (lemma, ch1, ch2) => A.call("POST", "/sync/reviews", { body: { events: [...chain(`${lemma}:spelling`, ch1), ...chain(`${lemma}:listening`, ch2)] } });
  const putsFor = (lemma) => A.vocab.puts().filter((c) => decodeURIComponent(c.path) === `/words/${lemma}`);

  A.vocab.set("승", "learning"); await A.call("POST", "/admin/vocab-refresh");
  r = await submitBoth("승", low, high);
  check("hysteresis: one card below the known level -> stays learning (no write)", putsFor("승").length === 0, JSON.stringify(putsFor("승")));
  r = await submitBoth("승", low, high); // nothing new: duplicates
  r = await A.call("POST", "/sync/reviews", { body: { events: [...chain("승:spelling", high).map((e) => ({ ...e, id: eid() }))] } });
  check("both cards at 21+ days -> known is written to the vocab API", putsFor("승").length === 1 && putsFor("승")[0].body.status === "known" && putsFor("승")[0].body.source === "korean-srs", JSON.stringify(putsFor("승")));
  check("the response names the status change", r.data.statusChanges.some((c) => c.lemma === "승" && c.status === "known"));

  A.vocab.set("강", "known"); await A.call("POST", "/admin/vocab-refresh");
  await submitBoth("강", mid, mid);
  check("hysteresis: a known word with stability between 14 and 21 stays known", putsFor("강").length === 0, JSON.stringify(putsFor("강")));
  await A.call("POST", "/sync/reviews", { body: { events: chain("강:spelling", low).map((e) => ({ ...e, id: eid(), at: e.at + 1 })) } });
  // both chains now include the extra events; stability of spelling is dominated by the later log. Force a clean low: new word instead.
  A.vocab.set("봄", "known"); await A.call("POST", "/admin/vocab-refresh");
  await submitBoth("봄", low, high);
  check("a known word with either card below 14 days goes back to learning", putsFor("봄").length === 1 && putsFor("봄")[0].body.status === "learning", JSON.stringify(putsFor("봄")));

  A.vocab.set("산", "ignored"); await A.call("POST", "/admin/vocab-refresh");
  await submitBoth("산", high, high);
  check("an ignored word is never overwritten", putsFor("산").length === 0);

  // introducing a new word writes learning only if the API has no status for it
  A.vocab.set("섬", "known"); await A.call("POST", "/admin/vocab-refresh");
  await A.call("POST", "/sync/reviews", { body: { events: [rev("섬:spelling", now - 3000, 3)] } });
  check("introducing a word the API calls known writes nothing", putsFor("섬").length === 0);
  await A.call("POST", "/admin/words", { body: { words: [{ lemma: "새말", english: "new thing" }] } });
  await A.call("POST", "/sync/reviews", { body: { events: [rev("새말:spelling", now - 3000, 3)] } });
  check("introducing an unknown word writes learning", putsFor("새말").length === 1 && putsFor("새말")[0].body.status === "learning");
  await A.call("POST", "/sync/reviews", { body: { events: [rev("새말:spelling", now - 2000, 3)] } });
  check("and does not write it again", putsFor("새말").length === 1);

  // suspend / known / unsuspend
  r = await A.call("POST", `/words/${encodeURIComponent("파다")}/suspend`);
  check("suspend writes ignored to the (fake) vocab API", r.status === 200 && putsFor("파다").some((c) => c.body.status === "ignored"), JSON.stringify(putsFor("파다")));
  const b2 = await A.call("GET", "/sync/batch?limit=200");
  check("a suspended word's cards are no longer served", !b2.data.cards.some((c) => c.lemma === "파다"));
  r = await A.call("POST", `/words/${encodeURIComponent("파다")}/unsuspend`);
  check("unsuspend writes learning even over ignored (the explicit way back)", r.status === 200 && putsFor("파다").at(-1).body.status === "learning", JSON.stringify(putsFor("파다")));
  r = await A.call("POST", `/words/${encodeURIComponent("별")}/known`, { token: dev1.token });
  check("'I know this word' writes known and suspends both cards without FSRS events", r.status === 200 && putsFor("별").at(-1).body.status === "known" && r.data.reason === "known");
  check("suspending a missing word is 404", (await A.call("POST", `/words/${encodeURIComponent("없는말")}/suspend`)).status === 404);

  // ---------- VOCAB_WRITE off ----------
  await B.call("POST", "/admin/words", { body: { words: [{ lemma: "눈", english: "snow" }, { lemma: "비", english: "rain" }] } });
  await B.call("POST", "/admin/vocab-refresh");
  await B.call("POST", "/sync/reviews", { body: { events: [rev("눈:spelling", now - 1000, 3)] } });
  await B.call("POST", `/words/${encodeURIComponent("비")}/suspend`);
  r = await B.call("GET", "/admin/outbox");
  check("VOCAB_WRITE off records dry rows only", r.data.outbox.length >= 2 && r.data.outbox.every((o) => o.dry === 1 && o.sent_at !== null), JSON.stringify(r.data));
  check("VOCAB_WRITE off sends no PUT", B.vocab.puts().length === 0);
  await B.call("POST", "/sync/reviews", { body: { events: [rev("눈:spelling", now - 500, 3)] } });
  check("a dry decision is not queued twice", (await B.call("GET", "/admin/outbox")).data.outbox.filter((o) => o.lemma === "눈").length === 1);

  // ---------- admin pool, stats ----------
  r = await A.call("GET", "/admin/pool");
  const p삽 = r.data.words.find((w) => w.lemma === "삽");
  check("admin pool lists valid and unseen sentence counts per word", p삽 && p삽.valid >= 2 && p삽.valid <= 3 /* sa1 was marked bad; sp1 counts once 먹다 is known in the cache */ && p삽.unseen >= 0, JSON.stringify(p삽));
  check("admin pool marks no word failed without a failed run stage", r.data.words.every((w) => w.failed === false));
  check("admin pool gives each word's deck (the sense upgrade only touches 'vocab-api learning' words)", "deck" in p삽 && r.data.words.every((w) => "deck" in w), JSON.stringify(p삽));
  r = await A.call("GET", "/stats");
  check("stats: fields present", r.status === 200 && r.data.reviews_per_day.length === 30 && r.data.due && typeof r.data.known === "number"
    && typeof r.data.learning === "number" && Array.isArray(r.data.sentence_pool) && typeof r.data.needs_sentences === "number", JSON.stringify(r.data).slice(0, 300));
  check("stats: today's reviews are counted", r.data.reviews_per_day.at(-1).reviews > 5);
  check("stats: each day has an again count not above its reviews", r.data.reviews_per_day.every((d) => typeof d.again === "number" && d.again <= d.reviews));
  check("stats: retention counts Good on review cards (answers a day or more after the card's last answer), by kind",
    r.data.retention.spelling.reviews >= 1 && r.data.retention.spelling.good <= r.data.retention.spelling.reviews
    && r.data.retention.spelling.rate >= 0 && r.data.retention.spelling.rate <= 1 && "rate" in r.data.retention.listening, JSON.stringify(r.data.retention));
  check("stats: the 3-minute-later Good after an Again is not a review-card answer", r.data.retention.spelling.reviews < r.data.reviews_per_day.reduce((n, d) => n + d.reviews, 0));
  const hov = (await A.call("GET", "/overview")).data;
  check("overview: reviews done today matches stats' count for today", hov.reviews_done_today === r.data.reviews_per_day.at(-1).reviews, `${hov.reviews_done_today} vs ${r.data.reviews_per_day.at(-1).reviews}`);
  check("overview: remaining today is learning + review + new of the all-mode queue",
    hov.remaining_today === hov.modes.all.new + hov.modes.all.learning + hov.modes.all.review, JSON.stringify(hov));
  check("overview: minutes left = remaining x seconds per card (measured pace from answers < 2 min apart, else the fixed 20 s)",
    hov.minutes_left === Math.ceil(hov.remaining_today * hov.seconds_per_card / 60) && hov.seconds_per_card >= 1 && hov.seconds_per_card <= 120
    && (hov.pace_measured || hov.seconds_per_card === 20), JSON.stringify(hov));
  check("overview: the test's seeded answers (hours/days apart, a few minutes apart) give streak 1-5 days (days 0, -2, -4, ... have answers, -1 has none)", hov.streak_days >= 1 && hov.streak_days <= 5, String(hov.streak_days));
  check("overview: 30-day retention equals the stats review-card answers by kind (same rule)",
    hov.retention_30d.reviews === r.data.retention.spelling.reviews + r.data.retention.listening.reviews
    && hov.retention_30d.good === r.data.retention.spelling.good + r.data.retention.listening.good
    && (hov.retention_30d.reviews === 0 ? hov.retention_30d.rate === null : Math.abs(hov.retention_30d.rate - hov.retention_30d.good / hov.retention_30d.reviews) < 1e-9), JSON.stringify(hov.retention_30d));
  const ma = r.data.most_again;
  check("stats: most_again lists words by Again count, most first, with english and per-kind counts",
    Array.isArray(ma) && ma.length > 0 && ma.length <= 10 && ma.every((x, i) => i === 0 || ma[i - 1].again >= x.again)
    && ma.some((x) => x.lemma === "사과" && x.again >= 1 && x.spelling >= 1 && x.english), JSON.stringify(ma));

  // ---------- Anki-style stats (own instance: past-dated answers must not disturb the other checks) ----------
  {
    const D = await startInstance("D", "off");
    await D.call("POST", "/admin/words", { body: { words: [{ lemma: "삽", english: "shovel" }, { lemma: "별", english: "star" }] } });
    const post = (evs) => D.call("POST", "/sync/reviews", { body: { events: evs } });
    const BRIS = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h - 10, mi); // Brisbane (UTC+10, no DST) wall clock to ms
    const st = async () => (await D.call("GET", "/stats")).data;
    let s0 = await st();
    check("stats+: new fields exist on an empty log, nothing recorded yet",
      s0.tz === "Australia/Brisbane" && s0.day_start_hour === 4 && s0.time_recorded_since === null && s0.daily.length === 0
      && s0.today.spelling.reviews === 0 && s0.card_counts.spelling.new === 2 && s0.future_due.spelling.length === 366 && s0.hourly.spelling.reviews.length === 24
      && s0.intervals.edges.length === 16 && s0.memory.difficulty.spelling.length === 10 && s0.true_retention.spelling.all.young[0] === 0, JSON.stringify(s0.card_counts));
    const lateOfDay = rev("삽:spelling", BRIS(2025, 3, 11, 3, 59), 3);        // app day 2025-03-10
    const earlyOfDay = rev("삽:spelling", BRIS(2025, 3, 11, 4, 1), 3, { ms: 999999 }); // app day 2025-03-11, ms clamped to 300000
    const midnight = rev("별:spelling", BRIS(2025, 3, 12, 0, 30), 3, { ms: "abc" }); // counts for app day 2025-03-11; bad ms ignored
    const neg = rev("별:spelling", BRIS(2025, 3, 12, 0, 40), 3, { ms: -5 });
    const undone = rev("삽:listening", BRIS(2025, 3, 10, 12, 0), 3, { ms: 5000 });
    const noMs = await post([lateOfDay, midnight, neg]);
    check("stats+: events without ms and with a bad ms (string, negative) are accepted", noMs.status === 200 && noMs.data.applied.length === 3, JSON.stringify(noMs.data));
    s0 = await st();
    check("stats+: time_recorded_since is null while no answer has ms", s0.time_recorded_since === null && s0.today.day === s0.reviews_per_day.at(-1).day);
    check("stats+: the first call after new answers computes the aggregate, the next one is served from the cache",
      s0.agg.cached === false && (await st()).agg.cached === true);
    const withMs = await post([{ ...lateOfDay, id: eid(), at: lateOfDay.at + 30_000, ms: 2000 }, earlyOfDay, undone]);
    check("stats+: events with ms are accepted", withMs.status === 200 && withMs.data.applied.length === 3, JSON.stringify(withMs.data));
    await post([und("삽:listening", BRIS(2025, 3, 10, 12, 1), undone.id)]);
    s0 = await st();
    check("stats+: a new answer or an undo invalidates the cache", s0.agg.cached === false);
    const byDay = Object.fromEntries(s0.daily.map((d) => [d.day, d]));
    const tot = (k) => ["learning", "young", "mature", "relearning"].reduce((n, t) => n + k[t][0] + k[t][1], 0);
    check("stats+: 03:59 and 04:01 Brisbane fall on different app days; 00:30 belongs to the previous app day",
      tot(byDay["2025-03-10"].spelling) === 2 && tot(byDay["2025-03-11"].spelling) === 3 && Object.keys(byDay).length === 2, JSON.stringify(s0.daily.map((d) => [d.day, tot(d.spelling)])));
    check("stats+: an undone answer is absent from daily, hourly and true retention",
      s0.daily.every((d) => tot(d.listening) === 0 && d.listening.ms === 0) && s0.hourly.listening.reviews.every((n) => n === 0)
      && s0.card_counts.listening.new === 2, JSON.stringify(s0.hourly.listening));
    check("stats+: ms is summed per day (clamped at 300000, bad values ignored) and counted in timed",
      byDay["2025-03-10"].spelling.ms === 2000 && byDay["2025-03-10"].spelling.timed === 1 && byDay["2025-03-11"].spelling.ms === 300000 && byDay["2025-03-11"].spelling.timed === 1,
      JSON.stringify([byDay["2025-03-10"].spelling, byDay["2025-03-11"].spelling]));
    check("stats+: time_recorded_since is the earliest answer that has ms", s0.time_recorded_since === lateOfDay.at + 30_000, String(s0.time_recorded_since));
    check("stats+: hourly uses the clock hour in the timezone, not the app day",
      s0.hourly.spelling.reviews[3] === 2 && s0.hourly.spelling.reviews[4] === 1 && s0.hourly.spelling.reviews[0] === 2 && s0.hourly.spelling.good.reduce((a, b) => a + b, 0) === 5,
      JSON.stringify(s0.hourly.spelling.reviews));
    check("stats+: new cards started per day follow first_review_at (undone first answer does not count)",
      byDay["2025-03-10"].spelling.added === 1 && byDay["2025-03-11"].spelling.added === 1 && s0.daily.every((d) => d.listening.added === 0), JSON.stringify(s0.daily));
    // a review-card answer (young) and a lapse
    await post([rev("삽:spelling", BRIS(2025, 3, 14, 12, 0), 3)]);
    await post([rev("삽:spelling", BRIS(2025, 4, 10, 12, 0), 1)]);
    s0 = await st();
    const tr = s0.true_retention.spelling.all;
    check("stats+: true retention counts review-card answers only (young/mature), as [good, again]",
      tr.young[0] + tr.young[1] + tr.mature[0] + tr.mature[1] === 3 && tr.young[1] + tr.mature[1] === 1 && s0.true_retention.spelling.today.young[0] === 0, JSON.stringify(tr));
    check("stats+: daily review totals equal the legacy 30-day total for the window and the all-time live count",
      s0.daily.reduce((n, d) => n + tot(d.spelling) + tot(d.listening), 0) === 7);
    // a card with an interval of days (two Goods a minute apart graduate it) and one due today
    const nowD = Date.now();
    await post([rev("별:listening", nowD - 2 * MIN, 3), rev("별:listening", nowD - MIN, 3)]);
    s0 = await st();
    const fdL = s0.future_due.listening;
    const futureIdx = fdL.findIndex((n, i) => i > 0 && n > 0);
    check("stats+: future_due buckets a review card by app day (index 0 = overdue and today)",
      fdL.reduce((a, b) => a + b, 0) === 1 && futureIdx >= 1 && fdL[futureIdx] === 1, JSON.stringify(fdL.slice(0, 10)));
    check("stats+: card_counts by kind and card type",
      s0.card_counts.listening.new === 1 && s0.card_counts.listening.young === 1 && s0.card_counts.spelling.new === 0
      && s0.card_counts.spelling.relearning === 1 && s0.card_counts.spelling.young === 1, JSON.stringify(s0.card_counts));
    check("stats+: today counts the two answers of the day by card type, cards = distinct cards",
      s0.today.listening.reviews === 2 && s0.today.listening.learning === 2 && s0.today.listening.cards === 1 && s0.today.listening.again === 0, JSON.stringify(s0.today.listening));
    check("stats+: today.reviews is the sum of the card types",
      ["spelling", "listening"].every((k) => s0.today[k].reviews === ["learning", "young", "mature", "relearning"].reduce((n, t) => n + s0.today[k][t], 0)));
    check("stats+: intervals and memory histograms cover the introduced cards",
      s0.intervals.listening.reduce((a, b) => a + b, 0) === 1 && s0.memory.avg.listening.n === 1 && s0.memory.avg.spelling.n === 2
      && s0.memory.difficulty.spelling.reduce((a, b) => a + b, 0) === 2 && s0.memory.stability.listening.reduce((a, b) => a + b, 0) === 1
      && s0.memory.retrievability.spelling.reduce((a, b) => a + b, 0) === 2 && s0.memory.avg.listening.retrievability > 0 && s0.memory.avg.listening.retrievability <= 100,
      JSON.stringify(s0.memory.avg));
    await D.call("POST", `/words/${encodeURIComponent("별")}/suspend`);
    s0 = await st();
    check("stats+: a suspended word's cards are counted as suspended, not as due or in memory",
      s0.card_counts.spelling.suspended === 1 && s0.card_counts.listening.suspended === 1 && s0.future_due.listening.every((n) => n === 0) && s0.memory.avg.spelling.n === 1);
    const legacy = s0.reviews_per_day.reduce((n, d) => n + d.reviews, 0);
    check("stats+: the old fields are unchanged in shape", s0.reviews_per_day.length === 30 && legacy === 2 && "rate" in s0.retention.spelling && Array.isArray(s0.most_again) && "now" in s0.due, String(legacy));
  }

  // ---------- word popup: segs/words in the prompt, POST /words/:lemma/state ----------
  const sn1Words = { segs: [[0, 3, "사과"], [4, 6, "먹다"]], glosses: { 사과: { en: "apple", hanja: [{ sp: "沙果", ch: [["沙", "사", "sand"], ["果", "과", "fruit"]] }] }, 먹다: { en: "to eat", meanings: [{ g: "eat", p: "v.", d: ["To take food."], h: "" }, { g: "get older" }] } } };
  check("admin sentence-words rejects offsets outside ko", (await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "sn1", words: { segs: [[0, 99, "사과"]], glosses: {} } }] } })).status === 400);
  check("admin sentence-words rejects a bad shape and an unknown id",
    (await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "sn1", words: { segs: [[0, 3]], glosses: {} } }] } })).status === 400
    && (await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "nope", words: sn1Words }] } })).status === 404);
  check("admin sentence-words needs the API token", (await A.call("POST", "/admin/sentence-words", { token: dev1.token, body: { items: [{ id: "sn1", words: sn1Words }] } })).status === 403);
  r = await A.call("GET", "/admin/sentences?missing=words&limit=50");
  check("admin lists sentences missing words", r.status === 200 && r.data.sentences.some((x) => x.id === "sn1" && x.lemmas.includes("사과") && Array.isArray(x.extras)), JSON.stringify(r.data).slice(0, 200));
  r = await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "sn1", words: sn1Words }] } });
  check("admin sentence-words stores words", r.status === 200 && r.data.updated === 1, JSON.stringify(r.data));
  check("a sentence with words is no longer listed as missing", !(await A.call("GET", "/admin/sentences?missing=words")).data.sentences.some((x) => x.id === "sn1"));
  const sw = await A.call("POST", "/sentences/words", { body: { ids: ["sn1", "sa1", "nope"] } });
  check("POST /sentences/words gives segs + words for sentences that have them, nothing for the rest",
    sw.status === 200 && Array.isArray(sw.data.sentences.sn1?.segs) && sw.data.sentences.sn1.words["사과"] && !("sa1" in sw.data.sentences) && !("nope" in sw.data.sentences), JSON.stringify(sw.data));
  const same = (await A.call("GET", "/sync/batch?limit=200")).data.cards.filter((c) => c.prompt.segs && sw.data.sentences[c.prompt.sentenceId]);
  check("its word data equals what a batch prompt carries", same.length > 0 && same.every((c) => JSON.stringify(sw.data.sentences[c.prompt.sentenceId]) === JSON.stringify({ segs: c.prompt.segs, words: c.prompt.words })), String(same.length));
  r = await A.call("GET", "/admin/sentences?missing=all&limit=2");
  const page2 = await A.call("GET", `/admin/sentences?missing=all&limit=2&after=${r.data.sentences[1].id}`);
  check("missing=all pages through every sentence by id", r.data.sentences.length === 2 && page2.data.sentences.length > 0 && page2.data.sentences[0].id > r.data.sentences[1].id && r.data.sentences.some((x) => x.id === "sn1") === ("sn1" <= r.data.sentences[1].id));
  check("missing= something else is 400", (await A.call("GET", "/admin/sentences?missing=nope")).status === 400);
  check("sentences are rejected when words is over 20 KB", (await A.call("POST", "/admin/sentences", { body: { sentences: [{ ...sent("big", "삽", ["삽"]), words: { segs: [], glosses: { x: { en: "y".repeat(21000) } } } }] } })).status === 400);

  A.vocab.set("사과", "learning");
  A.vocab.set("먹다", "known");
  A.vocab.setProbable("파다"); // known by reviews only
  await A.call("POST", "/admin/vocab-refresh");
  r = await A.call("GET", "/sync/batch?limit=200&kind=listening", { token: dev1.token });
  const wc = r.data.cards.find((c) => c.id === "사과:listening");
  check("the listening prompt carries segs and per-word gloss, hanja and state",
    wc && JSON.stringify(wc.prompt.segs) === JSON.stringify(sn1Words.segs) && wc.prompt.words["사과"].en === "apple" && wc.prompt.words["사과"].hanja[0].sp === "沙果"
    && wc.prompt.words["사과"].state === "learning" && wc.prompt.words["먹다"].state === "known", JSON.stringify(wc?.prompt));
  const sa = r.data.cards.find((c) => c.kind === "listening" && c.prompt.sentenceId !== "sn1");
  check("meanings pass through to the prompt, and a word without them has none",
    JSON.stringify(wc?.prompt.words["먹다"].meanings) === JSON.stringify(sn1Words.glosses["먹다"].meanings) && !("meanings" in wc.prompt.words["사과"]), JSON.stringify(wc?.prompt.words));
  check("admin sentence-words rejects a bad meanings list",
    (await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "sn1", words: { segs: [[0, 3, "사과"]], glosses: { 사과: { en: "", meanings: [{ p: "n." }] } } } }] } })).status === 400);
  check("a listening prompt without words has no segs or words", sa && !("segs" in sa.prompt) && !("words" in sa.prompt), JSON.stringify(sa?.prompt));

  const state = (lemma, status, opts = {}) => A.call("POST", `/words/${encodeURIComponent(lemma)}/state`, { body: { status }, ...opts });
  A.vocab.calls.length = 0; A.vocab.delays.length = 0;
  r = await state("사과", "known");
  check("state known: PUTs the fake API and updates the cache", r.status === 200 && r.data.state === "known" && A.vocab.puts().length === 1
    && A.vocab.puts()[0].path === `/words/${encodeURIComponent("사과")}` && A.vocab.puts()[0].body.status === "known" && A.vocab.puts()[0].body.source === "korean-srs", JSON.stringify([r.data, A.vocab.calls]));
  check("state known on a learning word does not call delay", A.vocab.delays.length === 0 && r.data.delay === null);
  r = await A.call("GET", "/sync/batch?limit=200&kind=listening");
  check("the next batch shows the new state", r.data.cards.find((c) => c.id === "사과:listening")?.prompt.words["사과"].state === "known");
  r = await state("사과", "unknown");
  check("state unknown is a PUT of status unknown and removes the cache row", r.status === 200 && r.data.state === "unknown" && A.vocab.puts().at(-1).body.status === "unknown", JSON.stringify(r.data));
  A.vocab.delays.length = 0;
  check("explicit known -> learning asks the API to delay, which does nothing: no delay in the answer", (await state("사과", "known")).status === 200 && (await state("사과", "learning")).data.delay === null && A.vocab.delays.length === 1);
  check("unknown -> learning: the delay call is a no-op, so the answer has no delay", (await state("사과", "unknown")).status === 200 && (await state("사과", "learning")).data.delay === null);
  check("known / unknown never call delay", (A.vocab.delays.length = 0, await state("사과", "known"), await state("사과", "unknown"), A.vocab.delays.length === 0));
  r = await A.call("GET", "/sync/batch?limit=200&kind=listening");
  A.vocab.set("먹다", "known");
  A.vocab.setProbable("먹다");
  await A.call("POST", "/admin/vocab-refresh");
  r = await A.call("POST", "/admin/sentence-words", { body: { items: [{ id: "sn1", words: sn1Words }] } });
  r = await A.call("GET", "/sync/batch?limit=200&kind=listening");
  check("a probably-known word has state probable", r.data.cards.find((c) => c.id === "사과:listening")?.prompt.words["먹다"].state === "probable", JSON.stringify(r.data.cards.find((c) => c.id === "사과:listening")?.prompt.words));
  A.vocab.delays.length = 0;
  r = await state("먹다", "learning", { token: dev1.token });
  check("probable -> learning calls delay once (device token) and returns the days",
    r.status === 200 && A.vocab.delays.length === 1 && r.data.delay.required_days === 120 && r.data.delay.previous === 60 && r.data.delay.delayed === true && r.data.state === "learning", JSON.stringify([r.data, A.vocab.delays]));
  r = await A.call("GET", "/admin/vocab-snapshot");
  check("after the delay the Worker cache holds the word as learning (not known)", r.data.learning.includes("먹다") && !r.data.known.includes("먹다"), JSON.stringify(r.data.learning));
  // A stale Worker cache: the API says probably known, the Worker has not refreshed yet (no /admin/vocab-refresh).
  A.vocab.set("먹다", "known");
  A.vocab.setProbable("먹다");
  A.vocab.delays.length = 0;
  r = await state("먹다", "learning");
  check("a stale cache does not matter: the delay is applied because the API decides", r.status === 200 && r.data.delay?.delayed === true && A.vocab.delays.length === 1, JSON.stringify([r.data, A.vocab.delays]));

  A.vocab.calls.length = 0;
  check("state: bad status is 400", (await state("사과", "ignored")).status === 400 && (await A.call("POST", "/words/x/state", { body: {} })).status === 400);
  const bl1 = await state("a".repeat(61), "known"), bl2 = await A.call("POST", "/words/%00/state", { body: { status: "known" } });
  check("state: bad lemma is 400", bl1.status === 400 && bl2.status === 400, `${bl1.status} ${bl2.status} ${JSON.stringify(A.vocab.calls)}`);
  check("state: no token is 401", (await state("사과", "known", { token: null })).status === 401);
  check("state: a made-up device token is 401", (await state("사과", "known", { token: "mlm_" + "x".repeat(43) })).status === 401);
  check("state: bad input never reaches the fake vocab API", A.vocab.puts().length === 0);
  r = await A.call("GET", "/admin/vocab-snapshot");
  const learnBefore = JSON.stringify(r.data.learning);
  A.vocab.failPut = true;
  r = await state("사과", "known");
  A.vocab.failPut = false;
  check("state: vocab API failure is 502 and the cache does not change", r.status === 502 && JSON.stringify((await A.call("GET", "/admin/vocab-snapshot")).data.learning) === learnBefore, JSON.stringify(r.data));
  r = await B.call("POST", `/words/${encodeURIComponent("사과")}/state`, { body: { status: "known" } });
  check("state with VOCAB_WRITE off is a dry answer: no PUT, no cache change", r.status === 200 && r.data.dry === true && r.data.applied === false && B.vocab.puts().length === 0, JSON.stringify(r.data));

  // ---------- Ask AI (POST /chat) ----------
  await A.call("POST", "/admin/sentences", { body: { sentences: [{ id: "chat1", lemma: "사과", ko: "사과를 먹어요", en: "I eat an apple", lemmas: ["사과", "먹다"], voice: "Leda" }] } });
  const chat = (body, opts = {}) => A.call("POST", "/chat", { body, ...opts });
  const first = { sentence: "chat1", start: 0, end: 3, lemma: "사과", messages: [] };
  r = await chat(first);
  let evs = sse(r.buf.toString());
  check("chat: streams the answer in pieces, then done", r.status === 200 && r.headers.get("content-type").startsWith("text/event-stream") &&
    evs.filter((e) => e.d).map((e) => e.d).join("") === "Hello there." && evs.at(-1).done === true && evs.at(-1).model === "gemini-3.5-flash-lite", r.buf.toString());
  const asked = gem.calls.at(-1);
  check("chat: the Worker's key and the opening question (word marked) go to Gemini", asked.key === "fake-gemini-key" &&
    asked.body.contents.length === 1 && asked.body.contents[0].parts[0].text.includes("【사과를】 먹어요") && asked.body.systemInstruction, JSON.stringify(asked.body).slice(0, 300));
  r = await chat({ sentence: "chat1", messages: [] });
  evs = sse(r.buf.toString());
  const whole = gem.calls.at(-1).body.contents[0].parts[0].text;
  check("chat: without a word it asks about the whole sentence", r.status === 200 && evs.at(-1).done === true && whole.includes("whole sentence") &&
    whole.includes("Sentence: 사과를 먹어요") && !whole.includes("【"), whole.slice(0, 200));
  r = await chat({ sentence: "chat1", messages: [{ role: "model", text: "answer" }, { role: "user", text: "why?" }] });
  check("chat: whole-sentence follow-ups go after the opening question", r.status === 200 && JSON.stringify(gem.calls.at(-1).body.contents.map((c) => c.role)) === '["user","model","user"]');
  r = await chat({ sentence: "chat1", lemma: "사과", messages: [] });
  check("chat: a lemma without its place is refused (not a half-whole-sentence chat)", r.status === 400);
  r = await chat({ ...first, messages: [{ role: "model", text: "answer" }, { role: "user", text: "why?" }] });
  check("chat: follow-ups go after the opening question", r.status === 200 && JSON.stringify(gem.calls.at(-1).body.contents.map((c) => c.role)) === '["user","model","user"]');
  gem.mode = "throttle-first";
  r = await chat(first);
  evs = sse(r.buf.toString());
  check("chat: a 429 moves on to the next model", evs.at(-1).model === "gemini-flash-lite-latest", r.buf.toString());
  gem.mode = "throttle-all";
  r = await chat(first);
  evs = sse(r.buf.toString());
  check("chat: every model 429 gives a THROTTLED error event", evs.length === 1 && evs[0].code === "THROTTLED", r.buf.toString());
  gem.mode = "ok";
  gem.located = 2;
  r = await chat(first);
  evs = sse(r.buf.toString());
  check("chat: 'location is not supported' is tried again on the same model", evs.at(-1).model === "gemini-3.5-flash-lite" && gem.calls.slice(-3).every((c) => c.model === "gemini-3.5-flash-lite"), r.buf.toString());
  gem.located = 99;
  r = await chat(first);
  evs = sse(r.buf.toString());
  gem.located = 0;
  check("chat: it gives up after a few location refusals", evs.length === 1 && evs[0].code === "FAILED" && /location/.test(evs[0].error), r.buf.toString());
  const bad = await Promise.all([
    chat({ ...first, sentence: "nope" }), chat({ ...first, end: 99 }), chat({ ...first, messages: [{ role: "user", text: "x" }] }),
    chat({ ...first, messages: [{ role: "model", text: "x" }] }), chat({ ...first, lemma: "" }),
  ]);
  check("chat: bad requests are refused before Gemini", bad.map((b) => b.status).join() === "404,400,400,400,400", bad.map((b) => `${b.status} ${JSON.stringify(b.data)}`).join(" | "));
  const devTok = (await A.call("POST", "/devices", { body: { label: "chat" } })).data.token;
  r = await chat(first, { token: devTok });
  check("chat: a device token may ask", r.status === 200 && sse(r.buf.toString()).at(-1).done === true);
  check("chat: no token is 401", (await chat(first, { token: null })).status === 401);
  // The website: Firebase ID token from the page's origin; the streamed answer carries the CORS headers, and the preflight allows it.
  const site = { "Origin": "https://alexknight0.github.io" };
  r = await chat(first, { token: firebaseToken(), headers: site });
  check("chat: the website (Firebase token, its origin) may ask, with CORS on the stream", r.status === 200 && r.headers.get("access-control-allow-origin") === site.Origin &&
    r.headers.get("content-type").startsWith("text/event-stream") && sse(r.buf.toString()).at(-1).done === true);
  r = await A.call("OPTIONS", "/chat", { token: null, headers: { ...site, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } });
  check("chat: the preflight allows POST with Authorization", r.status === 204 && r.headers.get("access-control-allow-origin") === site.Origin &&
    /authorization/i.test(r.headers.get("access-control-allow-headers")) && /POST/.test(r.headers.get("access-control-allow-methods")), `${r.status}`);
  check("chat: another email's Firebase token is 403", (await chat(first, { token: firebaseToken({ email: "x@example.com" }), headers: site })).status === 403);

  // ---------- words page: GET /words, POST /words/:lemma/front ----------
  // New lemmas only; the fake vocab API only.
  const wmk = (lemma, english) => ({ lemma, english, origin: `${lemma} origin`, deck: "test" });
  r = await A.call("POST", "/admin/words", { body: { words: ["학습중", "다음가", "다음나", "대기없음", "실패중", "하나만", "정지됨"].map((l) => wmk(l, `${l} en`)) } });
  check("words page: seed words", r.status === 200 && r.data.words === 7, JSON.stringify(r.data));
  let wsn = 0;
  const wsent = (lemma, n, lemmas = [lemma, "나"]) => Array.from({ length: n }, () => sent(`wp${++wsn}`, lemma, lemmas));
  const wss = [...wsent("학습중", 3), ...wsent("다음가", 3), ...wsent("다음나", 3), ...wsent("하나만", 1), ...wsent("정지됨", 3), ...wsent("실패중", 1, ["실패중", "미지"])];
  r = await A.call("POST", "/admin/sentences", { body: { sentences: wss } });
  check("words page: seed sentences", r.status === 200 && r.data.stored === wss.length, JSON.stringify(r.data));
  for (const s of wss) await A.call("PUT", `/admin/audio/${s.id}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
  // 대기없음 has no sentence at all; 카드없음 is learning in the vocab API but not in Malmun.
  for (const l of ["학습중", "다음가", "다음나", "대기없음", "실패중", "하나만", "정지됨", "카드없음"]) A.vocab.set(l, "learning");
  await A.call("POST", "/admin/vocab-refresh");
  await introduce("학습중");
  const groupOf = (d, l) => ["studying", "next", "waiting", "problems"].find((g) => d[g].some((x) => x.lemma === l));
  const rowOf = (d, l) => d[groupOf(d, l)]?.find((x) => x.lemma === l);

  r = await A.call("GET", "/words");
  let wp = r.data;
  check("words page: GET /words is 200 with the listed fields", r.status === 200 && typeof wp.now === "number" && typeof wp.day === "string" && wp.new_per_day === 10
    && wp.new_limit >= 10 && typeof wp.new_left === "number" && Array.isArray(wp.studying) && Array.isArray(wp.next) && Array.isArray(wp.waiting) && Array.isArray(wp.problems), JSON.stringify(wp).slice(0, 300));
  check("words page: an introduced word is studying with both cards, state and due",
    groupOf(wp, "학습중") === "studying" && rowOf(wp, "학습중").cards.length === 2 && rowOf(wp, "학습중").cards[0].kind === "spelling"
    && rowOf(wp, "학습중").cards.every((c) => c.state === 2 && c.due > 0 && c.reps >= 2) && rowOf(wp, "학습중").sentences.servable === 3 && rowOf(wp, "학습중").issue === null
    && rowOf(wp, "학습중").english === "학습중 en" && rowOf(wp, "학습중").vocab_status === "learning" && rowOf(wp, "학습중").queue_position === null, JSON.stringify(rowOf(wp, "학습중")));
  check("words page: not-introduced words with sentences are up next, in queue order, with positions",
    groupOf(wp, "다음가") === "next" && groupOf(wp, "다음나") === "next" && rowOf(wp, "다음가").cards.every((c) => c.state === 0 && c.due === null)
    && rowOf(wp, "다음가").queue_position < rowOf(wp, "다음나").queue_position && wp.next.indexOf(rowOf(wp, "다음가")) < wp.next.indexOf(rowOf(wp, "다음나")), JSON.stringify([rowOf(wp, "다음가"), rowOf(wp, "다음나")]));
  check("words page: a learning word that is not in Malmun is waiting (no_cards)", groupOf(wp, "카드없음") === "waiting" && rowOf(wp, "카드없음").issue === "no_cards"
    && rowOf(wp, "카드없음").in_malmun === false && rowOf(wp, "카드없음").cards.length === 0 && rowOf(wp, "카드없음").queue_position === null);
  check("words page: cards but no sentence is waiting (no_sentences) and still has a queue position",
    groupOf(wp, "대기없음") === "waiting" && rowOf(wp, "대기없음").issue === "no_sentences" && rowOf(wp, "대기없음").queue_position >= 1 && rowOf(wp, "대기없음").eta_days >= 0);
  check("words page: only an invalid sentence is a problem (sentences_failed)", groupOf(wp, "실패중") === "problems" && rowOf(wp, "실패중").issue === "sentences_failed"
    && rowOf(wp, "실패중").sentences.servable === 0 && rowOf(wp, "실패중").sentences.with_audio === 1);
  check("words page: one servable sentence is a problem (few_sentences)", groupOf(wp, "하나만") === "problems" && rowOf(wp, "하나만").issue === "few_sentences" && rowOf(wp, "하나만").sentences.servable === 1);
  check("words page: counts match the lists", wp.counts.studying === wp.studying.length && wp.counts.next === wp.next.length && wp.counts.waiting === wp.waiting.length
    && wp.counts.problems === wp.problems.length && wp.counts.learning_in_vocab >= 8, JSON.stringify(wp.counts));
  const lastNext = [...wp.next, ...wp.waiting].filter((x) => x.queue_position).sort((a, b) => b.queue_position - a.queue_position)[0];
  check("words page: a word far back in the queue comes up on a later day (eta_days >= 1, eta_day is a date)",
    lastNext.eta_days >= 1 && /^\d{4}-\d\d-\d\d$/.test(lastNext.eta_day) && lastNext.eta_day > wp.day, JSON.stringify([lastNext, wp.new_left]));

  r = await A.call("POST", "/words/%EC%A0%95%EC%A7%80%EB%90%A8/suspend");
  check("words page: suspend answers", r.status === 200 && r.data.state === "suspended", JSON.stringify(r.data));
  wp = (await A.call("GET", "/words")).data;
  check("words page: a suspended word is a problem (suspended) with its reason", groupOf(wp, "정지됨") === "problems" && rowOf(wp, "정지됨").issue === "suspended"
    && rowOf(wp, "정지됨").state === "suspended" && rowOf(wp, "정지됨").reason === "ignored" && rowOf(wp, "정지됨").queue_position === null);
  r = await A.call("POST", "/words/%EC%A0%95%EC%A7%80%EB%90%A8/unsuspend");
  wp = (await A.call("GET", "/words")).data;
  check("words page: unsuspend brings it back to up next", r.status === 200 && groupOf(wp, "정지됨") === "next" && rowOf(wp, "정지됨").queue_position >= 1, JSON.stringify(rowOf(wp, "정지됨")));

  // eta 0 while the day's limit is large; then move to front under that limit so the batch is not cut off by the daily limit.
  r = await A.call("PUT", "/settings", { body: { new_per_day: 200 } });
  wp = (await A.call("GET", "/words")).data;
  check("words page: eta_days is 0 for words that fit into today's new cards", r.status === 200 && wp.new_per_day === 200 && wp.new_left > 100
    && [...wp.next, ...wp.waiting].filter((x) => x.queue_position).every((x) => x.eta_days === 0 && x.eta_day === wp.day), JSON.stringify(wp.new_left));
  const maxPriority = Math.max(...[...wp.next, ...wp.waiting, ...wp.problems].map((x) => x.priority));
  r = await A.call("POST", `/words/${encodeURIComponent("다음나")}/front`);
  check("front: answers with a priority above every other word's", r.status === 200 && r.data.lemma === "다음나" && r.data.priority === maxPriority + 1, JSON.stringify([r.data, maxPriority]));
  wp = (await A.call("GET", "/words")).data;
  check("front: the word is queue position 1 and ahead of the word that was ahead of it", rowOf(wp, "다음나").queue_position === 1 && rowOf(wp, "다음나").priority === maxPriority + 1
    && rowOf(wp, "다음가").queue_position > 1, JSON.stringify([rowOf(wp, "다음나"), rowOf(wp, "다음가")]));
  const newSpelling = async (token) => (await A.call("GET", "/sync/batch?limit=200", { token })).data.cards.filter((c) => c.isNew && c.kind === "spelling").map((c) => c.lemma);
  let order = await newSpelling();
  check("front: the next batch introduces the moved word before the other new words ",
    order.indexOf("다음나") >= 0 && order[0] === "다음나" && order.indexOf("다음나") < order.indexOf("다음가"), order.slice(0, 8).join());
  r = await A.call("POST", `/words/${encodeURIComponent("다음가")}/front`);
  wp = (await A.call("GET", "/words")).data;
  order = await newSpelling();
  check("front: a second moved word goes ahead of the first", r.data.priority === maxPriority + 2 && rowOf(wp, "다음가").queue_position === 1 && rowOf(wp, "다음나").queue_position === 2
    && order.indexOf("다음가") < order.indexOf("다음나"), JSON.stringify([r.data, order.slice(0, 5)]));
  check("front: an unknown word is 404", (await A.call("POST", `/words/${encodeURIComponent("없는말")}/front`)).status === 404);
  r = await A.call("POST", `/words/${encodeURIComponent("카드없음")}/front`);
  check("front: a vocab-only word (not in Malmun) is 404", r.status === 404, JSON.stringify(r.data));
  check("words page: a device token may call both routes, other routes are still 403",
    (await A.call("GET", "/words", { token: dev1.token })).status === 200 && (await A.call("POST", `/words/${encodeURIComponent("다음나")}/front`, { token: dev1.token })).status === 200
    && (await A.call("POST", `/words/${encodeURIComponent("다음나")}/front`, { token: null })).status === 401
    && (await A.call("DELETE", `/words/${encodeURIComponent("다음나")}/front`, { token: dev1.token })).status === 403
    && (await A.call("GET", "/words/x/front", { token: dev1.token })).status === 403);
  check("words page: the Firebase token (website) may call both routes", (await A.call("GET", "/words", { token: firebaseToken() })).status === 200
    && (await A.call("POST", `/words/${encodeURIComponent("다음나")}/front`, { token: firebaseToken() })).status === 200);
  await A.call("PUT", "/settings", { body: { new_per_day: 10 } });
  check("words page: GET /words writes nothing to the fake vocab API", A.vocab.puts().every((c) => !decodeURIComponent(c.path).includes("카드없음")));

  // creating segment: a word the running run is working on (stage queued/sentences/audio/uploading) is "under creation"
  {
    const segOf = async (l) => { const d = (await A.call("GET", "/words")).data; return { d, row: [...d.studying, ...d.next, ...d.waiting, ...d.problems].find((x) => x.lemma === l) }; };
    let x = await segOf("대기없음");
    check("creating: with no run a waiting word is 'waiting' and next is 'next', counts.creating is 0", x.row.segment === "waiting" && rowOf(x.d, "다음가").segment === "next" && x.d.counts.creating === 0, JSON.stringify(x.row.segment));
    const cr = (await A.call("POST", "/admin/sync/runs", { body: { source: "cloud", planned: 3 } })).data.id;
    const put = (l, stage, reason) => A.call("POST", "/admin/sync/words", { body: { run_id: cr, words: [{ lemma: l, stage, reason }] } });
    await put("대기없음", "sentences"); await put("카드없음", "queued"); await put("다음가", "uploading"); await put("다음나", "done");
    x = await segOf("대기없음");
    check("creating: a running run with a word in stage sentences -> segment creating (group stays waiting)", x.row.segment === "creating" && groupOf(x.d, "대기없음") === "waiting", JSON.stringify(x.row));
    check("creating: queued (not in Malmun) and uploading (cards made) are creating too; groups unchanged",
      rowOf(x.d, "카드없음").segment === "creating" && groupOf(x.d, "카드없음") === "waiting" && rowOf(x.d, "다음가").segment === "creating" && groupOf(x.d, "다음가") === "next");
    check("creating: done -> created (segment next); counts.creating = 3", rowOf(x.d, "다음나").segment === "next" && x.d.counts.creating === 3, JSON.stringify(x.d.counts));
    check("creating: a word already studying is never creating", (await put("학습중", "audio")).status === 200 && rowOf((await segOf("학습중")).d, "학습중").segment !== "creating");
    await put("대기없음", "failed", "no sentence passed");
    x = await segOf("대기없음");
    check("creating: failed -> back to the issue rules (waiting no_sentences)", x.row.segment === "waiting" && x.row.issue === "no_sentences" && x.row.gen.stage === "failed", JSON.stringify(x.row));
    await A.call("POST", `/admin/sync/runs/${cr}`, { body: { state: "done" } });
    x = await segOf("다음가");
    check("creating: once the run is finished nothing is creating", x.row.segment === "next" && x.d.counts.creating === 0 && [...x.d.next, ...x.d.waiting].every((r) => r.segment !== "creating"));
  }

  // ---------- cloud sentence runs: progress tables, GET /words sync, POST /sync/run, dispatch ----------
  // Instance C has the dispatch secret (pointing at a fake GitHub), A and B do not.
  const syncRun = (inst, body) => inst.call("POST", "/admin/sync/runs", { body });
  for (const l of ["삽날", "새말"]) C.vocab.set(l, "learning");
  const cdev = (await C.call("POST", "/devices", { token: firebaseToken(), body: { label: "phone" } })).data;
  const wpC = async (token) => (await C.call("GET", "/words", { token })).data;
  let cw = await wpC();
  check("sync: GET /words has an empty sync block before any run", cw.sync && cw.sync.run === null && cw.sync.running === false && cw.sync.can_dispatch === true, JSON.stringify(cw.sync));
  check("sync: every row has gen null before any run", [...cw.waiting, ...cw.studying, ...cw.next, ...cw.problems].every((r) => r.gen === null));
  const bw = (await B.call("GET", "/words")).data;
  check("sync: without the dispatch secret can_dispatch is false", bw.sync.can_dispatch === false && bw.sync.run === null);

  // auto dispatch: a learning word with no Malmun row, set from the app, dispatches once per 30 minutes
  r = await C.call("POST", `/words/${encodeURIComponent("신규하나")}/state`, { token: cdev.token, body: { status: "learning" } });
  check("auto dispatch: a new learning word starts the workflow", r.status === 200 && gh.calls.length === 1
    && gh.calls[0].path === "/repos/alexknight0/korean-srs/dispatches" && gh.calls[0].body.event_type === "new-learning-words"
    && gh.calls[0].auth === "Bearer fake-dispatch-token", JSON.stringify([r.status, gh.calls]));
  await C.call("POST", `/words/${encodeURIComponent("신규둘")}/state`, { token: cdev.token, body: { status: "learning" } });
  check("auto dispatch: a second new word within 30 minutes does not dispatch again", gh.calls.length === 1, String(gh.calls.length));
  await C.call("POST", `/words/${encodeURIComponent("신규셋")}/state`, { token: cdev.token, body: { status: "known" } });
  check("auto dispatch: setting a word to known never dispatches", gh.calls.length === 1);

  // run lifecycle
  check("sync admin: bad source, run_url and planned are 400", (await syncRun(C, { source: "x" })).status === 400
    && (await syncRun(C, { source: "cloud", run_url: "http://x" })).status === 400 && (await syncRun(C, { source: "cloud", planned: -1 })).status === 400);
  r = await syncRun(C, { source: "cloud", run_url: "https://github.com/alexknight0/korean-srs/actions/runs/1", planned: 2 });
  const run1 = r.data.id;
  check("sync admin: create a run", r.status === 200 && typeof run1 === "string" && run1.length > 10, JSON.stringify(r.data));
  cw = await wpC();
  check("sync: GET /words shows the running run", cw.sync.running === true && cw.sync.run.id === run1 && cw.sync.run.state === "running" && cw.sync.run.source === "cloud"
    && cw.sync.run.planned === 2 && cw.sync.run.done === 0 && cw.sync.run.run_url.endsWith("/runs/1") && cw.sync.run.finished_at === null, JSON.stringify(cw.sync));
  r = await C.call("POST", "/sync/run", { token: cdev.token });
  check("Run now is 409 while a run is running, and sends nothing", r.status === 409 && r.data.error === "already running" && gh.calls.length === 1, JSON.stringify([r.status, r.data]));
  r = await C.call("POST", "/admin/sync/words", { body: { run_id: run1, words: [{ lemma: "삽날", stage: "sentences", n: 8, total: 15 }, { lemma: "새말", stage: "done", n: 15, total: 15 }] } });
  check("sync admin: word stages are stored", r.status === 200 && r.data.words === 2, JSON.stringify(r.data));
  cw = await wpC(cdev.token);
  const gen = (name) => [...cw.waiting, ...cw.studying, ...cw.next, ...cw.problems].find((x) => x.lemma === name)?.gen;
  check("sync: stages appear on the words of GET /words (device token too) and done counts", JSON.stringify(gen("삽날")) === JSON.stringify({ stage: "sentences", n: 8, total: 15, reason: null })
    && gen("새말").stage === "done" && cw.sync.run.done === 1, JSON.stringify([gen("삽날"), cw.sync.run]));
  await C.call("POST", "/admin/sync/words", { body: { run_id: run1, words: [{ lemma: "삽날", stage: "failed", reason: "Kiwi never reads the word".padEnd(300, "!") }] } });
  cw = await wpC();
  check("sync: a later stage replaces the earlier one; reason is cut to 120 characters", gen("삽날").stage === "failed" && gen("삽날").n === null && gen("삽날").reason.length === 120);
  await C.call("POST", "/admin/words", { body: { words: [{ lemma: "삽날", english: "spade blade" }] } });
  r = await C.call("GET", "/admin/pool");
  check("admin pool flags words whose newest-run stage is failed (and only those)", r.data.words.find((w) => w.lemma === "삽날")?.failed === true && r.data.words.filter((w) => w.failed).every((w) => w.lemma === "삽날"), JSON.stringify(r.data.words.map((w) => [w.lemma, w.failed])));
  check("sync admin: bad stage / no words / unknown run / too many words",
    (await C.call("POST", "/admin/sync/words", { body: { run_id: run1, words: [{ lemma: "x", stage: "nope" }] } })).status === 400
    && (await C.call("POST", "/admin/sync/words", { body: { run_id: run1, words: [] } })).status === 400
    && (await C.call("POST", "/admin/sync/words", { body: { run_id: "nope", words: [{ lemma: "x", stage: "done" }] } })).status === 404
    && (await C.call("POST", "/admin/sync/words", { body: { run_id: run1, words: Array.from({ length: 101 }, (_, i) => ({ lemma: `w${i}`, stage: "queued" })) } })).status === 400);
  check("sync admin: only the API token (not a device or the website sign-in)",
    (await C.call("POST", "/admin/sync/runs", { token: cdev.token, body: { source: "cloud" } })).status === 403
    && (await C.call("POST", `/admin/sync/runs/${run1}`, { token: cdev.token, body: { state: "done" } })).status === 403
    && (await C.call("POST", "/admin/sync/words", { token: cdev.token, body: { run_id: run1, words: [{ lemma: "x", stage: "done" }] } })).status === 403
    && (await C.call("POST", "/admin/sync/runs", { token: firebaseToken(), body: { source: "cloud" } })).status === 403
    && (await C.call("POST", "/admin/sync/runs", { token: null, body: { source: "cloud" } })).status === 401);
  check("sync: a device token may POST /sync/run and nothing else new (GET and DELETE are 403)",
    (await C.call("GET", "/sync/run", { token: cdev.token })).status === 403 && (await C.call("DELETE", "/sync/run", { token: cdev.token })).status === 403
    && (await C.call("POST", "/sync/run", { token: null })).status === 401);
  check("sync admin: patch validation and unknown run", (await C.call("POST", `/admin/sync/runs/${run1}`, { body: { state: "weird" } })).status === 400
    && (await C.call("POST", `/admin/sync/runs/${run1}`, { body: { done: -1 } })).status === 400 && (await C.call("POST", "/admin/sync/runs/nope", { body: { state: "done" } })).status === 404);
  r = await C.call("POST", `/admin/sync/runs/${run1}`, { body: { state: "failed", error: "Error 429" } });
  cw = await wpC();
  check("sync: a failed run keeps its error, has finished_at and is no longer running", r.status === 200 && cw.sync.running === false && cw.sync.run.state === "failed"
    && cw.sync.run.error === "Error 429" && cw.sync.run.finished_at > 0, JSON.stringify(cw.sync));
  // ---- failure reasons (plan: Cloudflare limits are named, not "server error"): x-d1-fail injects D1 errors into one request ----
  {
    const nextMidnightUtc = (() => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); })();
    const lim = { "x-d1-fail": "limit" };
    r = await C.call("GET", "/words", { token: cdev.token, headers: lim });
    check("d1 limit: GET /words answers 503 with code d1_limit, a plain message and the reset time (next 00:00 UTC)",
      r.status === 503 && r.data.code === "d1_limit" && /daily database limit/.test(r.data.error) && r.data.resets_at === nextMidnightUtc && !/D1_ERROR|row limit/.test(JSON.stringify(r.data)), JSON.stringify([r.status, r.data]));
    r = await C.call("GET", "/words", { token: firebaseToken(), headers: lim });
    check("d1 limit: the website sign-in gets the same 503", r.status === 503 && r.data.code === "d1_limit", JSON.stringify([r.status, r.data]));
    r = await C.call("POST", "/admin/sync/runs", { body: { source: "cloud" }, headers: lim });
    check("d1 limit: an admin progress write answers 503 d1_limit (the tools report 'Cloudflare database daily limit reached')", r.status === 503 && r.data.code === "d1_limit", JSON.stringify([r.status, r.data]));
    r = await C.call("GET", "/sync/batch", { token: cdev.token, headers: lim });
    check("d1 limit: any other route too (study batch)", r.status === 503 && r.data.code === "d1_limit", JSON.stringify([r.status, r.data]));
    r = await C.call("GET", "/words", { token: cdev.token, headers: { "x-d1-fail": "other" } });
    check("an ordinary D1 error stays a 500 'server error' without a code", r.status === 500 && r.data.error === "server error" && r.data.code === undefined, JSON.stringify([r.status, r.data]));
    r = await C.call("GET", "/health", { token: null, headers: lim });
    check("d1 limit: /health still answers", r.status === 200, String(r.status));
    // a failure step that cannot say why only closes a run that is still running (if_running); a reason replaces the error
    const rr = (await syncRun(C, { source: "cloud", run_url: "https://github.com/alexknight0/korean-srs/actions/runs/9" })).data.id;
    await C.call("POST", `/admin/sync/runs/${rr}`, { body: { state: "failed", error: "GitHub run failed or was cancelled: see log", if_running: true } });
    cw = await wpC();
    check("failure step: closes a running run as failed with the reason and keeps the Log link", cw.sync.run.id === rr && cw.sync.run.state === "failed" && cw.sync.run.error === "GitHub run failed or was cancelled: see log" && cw.sync.run.run_url.endsWith("/runs/9") && cw.sync.running === false, JSON.stringify(cw.sync));
    await C.call("POST", `/admin/sync/runs/${rr}`, { body: { state: "failed", error: "Gemini's free daily limit reached, resumes tomorrow" } });
    await C.call("POST", `/admin/sync/runs/${rr}`, { body: { state: "failed", error: "GitHub run failed or was cancelled: see log", if_running: true } });
    cw = await wpC();
    check("failure step: if_running never replaces the reason of a run that already finished", cw.sync.run.error === "Gemini's free daily limit reached, resumes tomorrow", JSON.stringify(cw.sync.run));
    // a run that stopped reporting
    await C.call("POST", `/admin/sync/words`, { body: { run_id: rr, words: [{ lemma: "삽날", stage: "failed", reason: "Gemini busy, will retry" }] } });
    cw = await wpC();
    check("a word's failure reason is returned as sent (plain sentence, no vocabulary)", gen("삽날")?.reason === "Gemini busy, will retry", JSON.stringify(gen("삽날")));
  }
  r = await C.call("POST", "/sync/run", { token: cdev.token });
  check("Run now ignores the 30 minute throttle once nothing is running", r.status === 200 && r.data.dispatched === true && gh.calls.length === 2, JSON.stringify([r.status, r.data, gh.calls.length]));
  gh.mode = "refuse";
  r = await C.call("POST", "/sync/run", { token: cdev.token });
  check("Run now is 502 when GitHub refuses", r.status === 502 && /403/.test(r.data.error) && gh.calls.length === 3, JSON.stringify([r.status, r.data]));
  gh.mode = "ok";
  r = await B.call("POST", "/sync/run", { token: (await B.call("POST", "/devices", { token: firebaseToken() })).data.token });
  check("Run now is 503 'dispatch not configured' without the secret", r.status === 503 && r.data.error === "dispatch not configured", JSON.stringify([r.status, r.data]));
  r = await B.call("GET", "/cdn-cgi/handler/scheduled", { token: null });
  check("the scheduled handler runs without the dispatch secret", r.status === 200, String(r.status));

  // (the running check itself is unit tested in units.test.mjs: here the throttle is closed by Run now anyway)
  const callsBefore = gh.calls.length;
  r = await syncRun(C, { source: "mac", planned: 1 });
  await C.call("POST", `/words/${encodeURIComponent("신규넷")}/state`, { token: cdev.token, body: { status: "learning" } });
  check("auto dispatch: skipped while a run is running", gh.calls.length === callsBefore);
  await C.call("POST", `/admin/sync/runs/${r.data.id}`, { body: { state: "done", done: 1 } });
  cw = await wpC();
  check("sync: the newest run is shown (mac, done)", cw.sync.run.id === r.data.id && cw.sync.run.source === "mac" && cw.sync.run.state === "done" && cw.sync.run.done === 1 && cw.sync.run.run_url === null);
  check("sync: gen belongs to the newest run only (older run's stages are hidden)", gen("삽날") === null && gen("새말") === null, JSON.stringify([gen("삽날"), gen("새말")]));

  // pruning: only the newest 20 runs are kept
  const oldRun = (await syncRun(C, { source: "cloud" })).data.id;
  let lastId;
  for (let i = 0; i < 20; i++) lastId = (await syncRun(C, { source: "cloud" })).data.id;
  check("sync admin: runs beyond the newest 20 are pruned", (await C.call("POST", `/admin/sync/runs/${oldRun}`, { body: { state: "done" } })).status === 404
    && (await C.call("POST", `/admin/sync/runs/${lastId}`, { body: { state: "done" } })).status === 200);
  check("sync admin: a pruned run takes no word stages", (await C.call("POST", "/admin/sync/words", { body: { run_id: oldRun, words: [{ lemma: "x", stage: "done" }] } })).status === 404);

  const SV = await startInstance("SV", "on");
  {
  // ---------- word senses: variants are words of their own ----------
  // Fresh instance D with its own fake vocab API (and its own D1), so nothing above interferes.
  const enc = encodeURIComponent;
  const VK = "사과#kr15830.1", VK2 = "사과#od1";
  for (const w of ["나", "먹다"]) SV.vocab.set(w, "known");
  SV.vocab.set("사과", "learning");
  SV.vocab.setVariant("사과", "kr15830.1", "apology", "learning", { detail: "to say sorry" });
  SV.vocab.setVariant("사과", "od1", "apple (fruit)", "learning");
  r = await SV.call("POST", "/admin/vocab-refresh");
  check("variants: refresh reads the fake /variants list", r.data.refreshed && r.data.variants?.variants === 2, JSON.stringify(r.data));
  r = await SV.call("GET", "/admin/vocab-snapshot");
  check("variants: the snapshot keeps known/learning/ignored free of variant keys and lists variants apart",
    JSON.stringify(r.data.learning) === JSON.stringify(["사과"]) && r.data.known.length === 2 && r.data.ignored.length === 0
    && r.data.variants.length === 2 && r.data.variants[0].key.startsWith("사과#") && r.data.variants.some((v) => v.key === VK && v.base === "사과" && v.sense === "kr15830.1" && v.gloss === "apology" && v.detail === "to say sorry" && v.status === "learning" && v.custom === false),
  JSON.stringify(r.data));

  // The tools' own step (tools/senses.mjs variantWords, as sync-learning.mjs uses it) turns the snapshot's learning variants into words.
  const fromTools = variantWords(r.data.variants, new Set(), "t");
  r = await SV.call("POST", "/admin/words", { body: { words: fromTools } });
  check("variants e2e: the snapshot's learning variants (made by tools/senses.mjs) are accepted as words", r.status === 200 && r.data.words === 2 && fromTools.every((w) => w.lemma === `${w.base}#${w.sense}` && w.english === w.sense_gloss), JSON.stringify(fromTools));
  r = await SV.call("GET", "/sync/batch?kind=spelling&limit=50");
  check("variants e2e: each tool-made variant has its own spelling card (English = gloss, answer = base lemma)",
    r.data.cards.find((c) => c.id === `${VK}:spelling`)?.prompt.english === "apology" && r.data.cards.find((c) => c.id === `${VK}:spelling`).prompt.ko === "사과"
    && r.data.cards.find((c) => c.id === `${VK2}:spelling`)?.prompt.english === "apple (fruit)", JSON.stringify(r.data.cards.map((c) => c.id)));
  check("variants: an ordinary lemma with # is 400", (await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과#x", english: "x" }] } })).status === 400);
  const variantWord = (lemma, extra) => ({ lemma, english: "apology", base: "사과", sense: "kr15830.1", sense_gloss: "apology", ...extra });
  check("variants: a variant whose lemma is not base#sense is 400", (await SV.call("POST", "/admin/words", { body: { words: [variantWord("사과#other")] } })).status === 400);
  check("variants: a bad sense id, a missing gloss and a senses list on a variant are 400",
    (await SV.call("POST", "/admin/words", { body: { words: [variantWord("사과#A B", { sense: "A B" })] } })).status === 400
    && (await SV.call("POST", "/admin/words", { body: { words: [variantWord(VK, { sense_gloss: "" })] } })).status === 400
    && (await SV.call("POST", "/admin/words", { body: { words: [variantWord(VK, { senses: [{ g: "x" }] })] } })).status === 400);
  check("variants: bad senses on an ordinary word are 400", (await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "x", senses: [{ d: "no gloss" }] }] } })).status === 400);
  r = await SV.call("POST", "/admin/words", { body: { words: [
    { lemma: "사과", english: "apple; apology", deck: "t", senses: [{ g: "apple", d: "fruit" }, { g: "apology" }] },
    variantWord(VK, { sense_detail: "to say sorry", deck: "t" }),
    { lemma: VK2, english: "apple (fruit)", base: "사과", sense: "od1", sense_gloss: "apple (fruit)", deck: "t" },
  ] } });
  check("variants: a variant and its base are stored as separate words", r.status === 200 && r.data.words === 3, JSON.stringify(r.data));
  r = await SV.call("GET", "/words");
  const row = (l) => [...r.data.studying, ...r.data.next, ...r.data.waiting, ...r.data.problems].find((x) => x.lemma === l);
  check("variants: Words page rows carry base and sense_gloss (null for ordinary words)",
    row(VK)?.base === "사과" && row(VK).sense_gloss === "apology" && row(VK).vocab_status === "learning" && row(VK).cards.length === 2
    && row("사과").base === null && row("사과").sense_gloss === null && row("사과").vocab_status === "learning", JSON.stringify([row(VK), row("사과")]));
  r = await SV.call("GET", "/admin/pool");
  const pw = (l) => r.data.words.find((x) => x.lemma === l);
  check("variants: the pool has the variant fields, the base word's senses and empty sense_counts",
    pw(VK)?.base === "사과" && pw(VK).sense === "kr15830.1" && pw(VK).sense_gloss === "apology" && pw(VK).sense_detail === "to say sorry" && pw(VK).senses === null
    && JSON.stringify(pw("사과").senses) === JSON.stringify([{ g: "apple", d: "fruit" }, { g: "apology" }]) && pw("사과").base === null && JSON.stringify(pw("사과").sense_counts) === "{}" && pw(VK).status === "learning", JSON.stringify(r.data.words));
  r = await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "apple; apology; to apologise" }] } });
  check("variants: re-sending an ordinary word without senses keeps them", (await SV.call("GET", "/admin/pool")).data.words.find((x) => x.lemma === "사과").senses.length === 2);

  // Usage shares of the senses (additive): stored with the senses, in the pool and on the Words page; bad ones are 400.
  check("shares: a share must be a whole number 0-100",
    (await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "x", senses: [{ g: "a", share: 101 }, { g: "b" }] }] } })).status === 400
    && (await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "x", senses: [{ g: "a", share: 50.5 }, { g: "b" }] }] } })).status === 400
    && (await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "x", senses: [{ g: "a", share: "9" }, { g: "b" }] }] } })).status === 400);
  r = await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "apple", senses: [{ g: "apple", d: "fruit", share: 92 }, { g: "apology", share: 8 }] }] } });
  check("shares: senses with shares are stored", r.status === 200 && JSON.stringify((await SV.call("GET", "/admin/pool")).data.words.find((x) => x.lemma === "사과").senses) === JSON.stringify([{ g: "apple", d: "fruit", share: 92 }, { g: "apology", share: 8 }]));
  r = await SV.call("GET", "/words");
  const shw = [...r.data.studying, ...r.data.next, ...r.data.waiting, ...r.data.problems].find((x) => x.lemma === "사과");
  check("shares: the Words page rows give each sense's share (null when not estimated)", JSON.stringify(shw.senses.items.map((i) => [i.gloss, i.share])) === JSON.stringify([["apple", 92], ["apology", 8]]), JSON.stringify(shw.senses));
  r = await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "사과", english: "apple; apology", senses: [{ g: "apple", d: "fruit" }, { g: "apology" }] }] } });
  r = await SV.call("GET", "/words");
  check("shares: senses re-sent without shares have null shares", [...r.data.studying, ...r.data.next, ...r.data.waiting, ...r.data.problems].find((x) => x.lemma === "사과").senses.items.every((i) => i.share === null));

  // Spelling: the answer is the base lemma; a word and its variants are not each other's rivals (D5).
  r = await SV.call("GET", "/sync/batch?kind=spelling&limit=50");
  const sp = (l) => r.data.cards.find((c) => c.id === `${l}:spelling`);
  check("variants: a variant has its own spelling and listening cards, the prompt asks for the base lemma with the variant's gloss",
    sp(VK)?.prompt.ko === "사과" && sp(VK).prompt.english === "apology" && sp(VK).lemma === VK && sp("사과").prompt.ko === "사과", JSON.stringify(sp(VK)));
  check("variants: same-base words never get a hint from each other (apple / apple (fruit) / apology are confusable)",
    sp(VK).prompt.hint === null && sp(VK2).prompt.hint === null && sp("사과").prompt.hint === null, JSON.stringify([sp(VK), sp(VK2), sp("사과")].map((c) => c.prompt.hint)));
  // another word with a similar gloss does give a hint, computed on the base string
  await SV.call("POST", "/admin/words", { body: { words: [{ lemma: "능금", english: "apple (crab)", deck: "t" }] } });
  SV.vocab.set("능금", "learning");
  await SV.call("POST", "/admin/vocab-refresh");
  r = await SV.call("GET", "/sync/batch?kind=spelling&limit=50");
  check("variants: an unrelated confusable word still gives a hint, on base strings", r.data.cards.find((c) => c.id === `${VK2}:spelling`).prompt.hint?.pattern.includes("_")
    && r.data.cards.find((c) => c.id === `${VK2}:spelling`).prompt.ko === "사과", JSON.stringify(r.data.cards.find((c) => c.id === `${VK2}:spelling`).prompt));

  // Sentences: a variant's sentences carry the sense, lemma = key, lemmas hold the base word.
  const vs = (id, lemma, sense, extra = {}) => ({ id, lemma, ko: `${id} 사과 먹다`, en: `en ${id}`, lemmas: ["사과", "먹다"], voice: "Leda", ...(sense ? { sense } : {}), ...extra });
  const vWords = { segs: [[0, 3, VK], [4, 6, "먹다"]], glosses: { [VK]: { en: "apology", base: "사과", meanings: [{ g: "apology" }] }, 먹다: { en: "to eat" } } };
  check("variants: a sentence with an over-long sense is 400", (await SV.call("POST", "/admin/sentences", { body: { sentences: [vs("bad1", VK, "x".repeat(121))] } })).status === 400);
  check("variants: a variant sentence whose lemmas lack the base word is 400", (await SV.call("POST", "/admin/sentences", { body: { sentences: [vs("bad2", VK, "apology", { lemmas: ["먹다", VK] })] } })).status === 400);
  r = await SV.call("POST", "/admin/sentences", { body: { sentences: [
    vs("sv1", VK, "apology", { words: vWords }), vs("sv2", VK, "apology"), vs("sv3", VK, "apology"),
    vs("sb1", "사과", "apple"), vs("sb2", "사과", "apology"),
  ] } });
  check("variants: variant and sense sentences are stored", r.status === 200 && r.data.stored === 5, JSON.stringify(r.data));
  for (const id of ["sv1", "sv2", "sv3", "sb1", "sb2"]) await SV.call("PUT", `/admin/audio/${id}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
  r = await SV.call("GET", "/admin/pool");
  check("variants: the pool counts sentences per sense", JSON.stringify(r.data.words.find((x) => x.lemma === VK).sense_counts) === JSON.stringify({ apology: 3 })
    && r.data.words.find((x) => x.lemma === "사과").sense_counts.apple === 1 && r.data.words.find((x) => x.lemma === "사과").sense_counts.apology === 1, JSON.stringify(r.data.words.map((x) => [x.lemma, x.sense_counts])));
  r = await SV.call("GET", "/words");
  const wrow = (l) => [...r.data.studying, ...r.data.next, ...r.data.waiting, ...r.data.problems].find((x) => x.lemma === l);
  check("words page: an ordinary word with senses has per-sense sentence counts (n, with audio) and an unassigned count; variants and plain words have null",
    JSON.stringify(wrow("사과").senses) === JSON.stringify({ items: [{ gloss: "apple", n: 1, audio: 1, share: null }, { gloss: "apology", n: 1, audio: 1, share: null }], unassigned: { n: 0, audio: 0 } })
    && wrow(VK).senses === null && wrow("능금").senses === null, JSON.stringify([wrow("사과").senses, wrow(VK).senses]));

  const earlier = Date.now() - 2 * DAY;
  r = await SV.call("POST", "/sync/reviews", { body: { events: ["사과", VK].flatMap((l) => [rev(`${l}:spelling`, earlier), rev(`${l}:spelling`, earlier + 11 * MIN)]) } });
  check("variants: reviews of the variant's cards are accepted", r.status === 200 && r.data.applied.length === 4 && r.data.rejected.length === 0, JSON.stringify(r.data));
  r = await SV.call("GET", "/sync/batch?kind=listening&limit=50");
  const lc = (l) => r.data.cards.find((c) => c.id === `${l}:listening`);
  const ids = (c) => [c.prompt.sentenceId, ...c.prompt.alts.map((a) => a.sentenceId)];
  check("variants: the variant's listening card gets only its own sentences, with sense and the variant key in the words",
    lc(VK) && ids(lc(VK)).sort().join() === "sv1,sv2,sv3" && lc(VK).prompt.lemma === VK && lc(VK).prompt.sense === "apology" && lc(VK).prompt.alts.every((a) => a.sense === "apology")
    && lc(VK).prompt.word === "apology", JSON.stringify(lc(VK)?.prompt));
  check("variants: the base word's card never gets the variant's sentences and alts interleave the senses",
    lc("사과") && ids(lc("사과")).sort().join() === "sb1,sb2" && ["apple", "apology"].includes(lc("사과").prompt.sense), JSON.stringify(lc("사과")?.prompt));
  const sw = lc(VK).prompt.sentenceId === "sv1" ? lc(VK).prompt : null;
  check("variants: in a variant's sentence the target seg is the variant key (base and gloss in words)",
    !sw || (JSON.stringify(sw.segs) === JSON.stringify(vWords.segs) && sw.words[VK].base === "사과" && sw.words[VK].en === "apology" && sw.words[VK].state === "learning"), JSON.stringify(sw));
  r = await SV.call("POST", "/sentences/words", { body: { ids: ["sv1"] } });
  check("variants: POST /sentences/words returns the variant key words with their state", r.data.sentences.sv1?.words[VK]?.base === "사과" && r.data.sentences.sv1.words[VK].state === "learning", JSON.stringify(r.data));

  // Status writes go to PUT /variants/<base>/<sense>, never to /words/<base>.
  SV.vocab.calls.length = 0; SV.vocab.delays.length = 0;
  r = await SV.call("POST", `/words/${enc(VK)}/state`, { body: { status: "known" } });
  check("variants: state known PUTs /variants/<base>/<sense> and not /words", r.status === 200 && r.data.state === "known" && SV.vocab.puts().length === 1
    && SV.vocab.puts()[0].path === `/variants/${enc("사과")}/kr15830.1` && SV.vocab.puts()[0].body.status === "known" && SV.vocab.puts()[0].body.source === "korean-srs"
    && !SV.vocab.calls.some((c) => c.path.startsWith("/words/")), JSON.stringify(SV.vocab.calls));
  check("variants: the base word's status is unchanged", SV.vocab.rows.get("사과").status === "learning" && SV.vocab.variants.get(VK).status === "known");
  r = await SV.call("GET", "/admin/vocab-snapshot");
  check("variants: the snapshot's variants list shows the new status; known/learning stay free of the key",
    r.data.variants.find((v) => v.key === VK).status === "known" && !r.data.known.includes(VK) && r.data.learning.includes("사과"), JSON.stringify(r.data));
  r = await SV.call("POST", `/words/${enc(VK)}/state`, { body: { status: "learning" } });
  check("variants: back to learning calls no delay (a variant is never probably known)", r.status === 200 && r.data.delay === null && SV.vocab.delays.length === 0 && SV.vocab.variants.get(VK).status === "learning");
  SV.vocab.calls.length = 0;
  r = await SV.call("POST", `/words/${enc(VK)}/suspend`);
  check("variants: suspending a variant sends ignored through the outbox to /variants", r.status === 200 && SV.vocab.variants.get(VK).status === "ignored"
    && SV.vocab.puts().length === 1 && SV.vocab.puts()[0].path.startsWith("/variants/") && !SV.vocab.calls.some((c) => c.path.startsWith("/words/")), JSON.stringify(SV.vocab.calls));
  r = await SV.call("POST", `/words/${enc(VK)}/unsuspend`);
  check("variants: unsuspending sends learning to /variants", r.status === 200 && SV.vocab.variants.get(VK).status === "learning" && SV.vocab.rows.get("사과").status === "learning");
  SV.vocab.failPut = true;
  r = await SV.call("POST", `/words/${enc(VK)}/state`, { body: { status: "known" } });
  SV.vocab.failPut = false;
  check("variants: a failing variant write is 502 and the cache does not change", r.status === 502 && (await SV.call("GET", "/admin/vocab-snapshot")).data.variants.find((v) => v.key === VK).status === "learning");

  // A variant deleted in the API (korean-dict's Remove) is purged from Malmun once /variants?lemma= confirms it is gone (nothing is written back).
  SV.vocab.calls.length = 0;
  SV.vocab.variants.delete(VK2);
  r = await SV.call("POST", "/admin/vocab-refresh");
  const w2 = async () => { const g = (await SV.call("GET", "/words")).data; return [...g.studying, ...g.next, ...g.waiting, ...g.problems].find((x) => x.lemma === VK2); };
  let x2 = await w2();
  check("variants: a variant deleted in the API is purged from Malmun (word, cards) and leaves the cache and the Words page", x2 === undefined
    && !(await SV.call("GET", "/sync/batch?limit=200")).data.cards.some((c) => c.lemma === VK2)
    && (await SV.call("GET", "/admin/vocab-snapshot")).data.variants.length === 1 && SV.vocab.puts().length === 0 && SV.vocab.deletes().length === 0, JSON.stringify(x2));
  check("variants: the base word is untouched", (await SV.call("GET", "/admin/vocab-snapshot")).data.learning.includes("사과") && SV.vocab.rows.get("사과").status === "learning");
  SV.vocab.setVariant("사과", "od1", "apple (fruit)", "learning");
  await SV.call("POST", "/admin/vocab-refresh");
  x2 = await w2();
  check("variants: the key coming back does not resurrect the purged word (the next sync run adds it as a new one)", x2?.in_malmun === false && x2.vocab_status === "learning", JSON.stringify(x2));
  // An old API (404 on /variants) is ignored: nothing is purged, the cached list stays.
  SV.vocab.noVariants = true;
  r = await SV.call("POST", "/admin/vocab-refresh");
  SV.vocab.noVariants = false;
  check("variants: a 404 from an old API is ignored", r.status === 200 && r.data.refreshed === true && r.data.variants?.skipped === 404 && (await w2()).in_malmun === false
    && (await SV.call("GET", "/admin/vocab-snapshot")).data.variants.length === 2, JSON.stringify(r.data));
  // A full refresh (the API's rules changed) keeps the variant rows.
  SV.vocab.rules = 2;
  r = await SV.call("POST", "/admin/vocab-refresh");
  check("variants: a full refresh keeps the variant rows in the cache", r.data.refreshed && (await w2()).vocab_status === "learning" && (await SV.call("GET", "/words")).data.counts.learning_in_vocab === 4
    && (await SV.call("GET", "/admin/vocab-snapshot")).data.learning.join() === "사과,능금", JSON.stringify(r.data));
  check("variants: nothing was ever written to /words/<base> by variant actions", !SV.vocab.calls.some((c) => c.method === "PUT" && c.path.startsWith("/words/")));

  }

  // ---------- deleting a word (migration 0007, src/delete.js) ----------
  // Fresh instance DL (own D1, own R2, own fake vocab API).
  const enc = encodeURIComponent;
  const DL = await startInstance("DL", "on");
  const dv = DL.vocab;
  const dsum = async () => (await DL.call("GET", "/stats")).data.reviews_per_day.reduce((n, d) => n + d.reviews, 0);
  const r2has = (key) => { try { execFileSync("npx", ["wrangler", "r2", "object", "get", `korean-srs-audio/${key}`, "--local", "--persist-to", join(STATE_ROOT, "DL"), "--file", join(STATE_ROOT, "r2probe.bin")], { cwd: root, stdio: "pipe" }); return true; } catch (e) { if (process.env.R2_DEBUG) console.log(String(e.stderr ?? e)); return false; } };
  for (const w of ["나", "먹다", "책", "있다", "좋다"]) dv.set(w, "known");
  for (const w of ["삭제", "보존", "대기", "새삭제", "가짜"]) dv.set(w, "learning");
  dv.set("사과", "learning");
  dv.setVariant("사과", "kr15830.1", "apology", "learning");
  dv.setVariant("사과", "od1", "apple (fruit)", "learning");
  await DL.call("POST", "/admin/vocab-refresh");
  const dvar = ["사과#kr15830.1", "사과#od1"];
  r = await DL.call("POST", "/admin/words", { body: { words: [
    ...["삭제", "보존", "대기", "사과"].map((lemma) => ({ lemma, english: `${lemma} english`, deck: "t" })),
    { lemma: dvar[0], english: "apology", base: "사과", sense: "kr15830.1", sense_gloss: "apology" },
    { lemma: dvar[1], english: "apple (fruit)", base: "사과", sense: "od1", sense_gloss: "apple (fruit)" },
  ] } });
  check("delete: setup words", r.status === 200 && r.data.words === 6 && r.data.skipped === 0, JSON.stringify(r.data));
  const ds = (id, lemma, lemmas) => ({ id, lemma, ko: `${id} 문장`, en: `${id} sentence`, lemmas: lemmas ?? [lemma, "나"], voice: "Leda" });
  r = await DL.call("POST", "/admin/sentences", { body: { sentences: [
    ds("d1", "삭제"), ds("d2", "삭제"), ds("d3", "삭제"), ds("k1", "보존"), ds("k2", "보존"), ds("t1", "대기"),
    ds("v1", dvar[0], ["사과", "나"]), ds("v2", dvar[1], ["사과", "나"]), ds("b1", "사과"),
  ] } });
  check("delete: setup sentences", r.status === 200 && r.data.stored === 9, JSON.stringify(r.data));
  for (const id of ["d1", "d2", "d3", "k1", "k2", "t1", "v1", "v2", "b1"]) await DL.call("PUT", `/admin/audio/${id}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
  check("delete: audio objects exist in R2", r2has("audio/d1.mp3") && r2has("audio/k1.mp3") && r2has("audio/v1.mp3"));
  const dEarly = Date.now() - 3 * DAY;
  const dEvs = (lemma, kinds = ["spelling", "listening"]) => kinds.flatMap((k) => [rev(`${lemma}:${k}`, dEarly, 3, k === "listening" ? { sentenceId: "d1" } : {}), rev(`${lemma}:${k}`, dEarly + 11 * MIN, 3, k === "listening" ? { sentenceId: "d2" } : {})]);
  const keepEvs = dEvs("보존");
  r = await DL.call("POST", "/sync/reviews", { body: { events: [...dEvs("삭제"), ...keepEvs, ...dEvs(dvar[0], ["spelling"]), ...dEvs("사과", ["spelling"])] } });
  check("delete: setup reviews", r.status === 200 && r.data.applied.length === 12 && r.data.rejected.length === 0, JSON.stringify(r.data.rejected));
  r = await DL.call("POST", "/admin/sync/runs", { body: { source: "cloud", planned: 2 } });
  const dRun = r.data.id;
  await DL.call("POST", "/admin/sync/words", { body: { run_id: dRun, words: [{ lemma: "삭제", stage: "done", n: 3, total: 3 }, { lemma: "보존", stage: "done", n: 2, total: 2 }] } });
  const sumBefore = await dsum();
  const dLearnBefore = (await DL.call("GET", "/words")).data.counts.learning_in_vocab;
  check("delete: the stats aggregate is cached before the delete", (await DL.call("GET", "/stats")).data.agg.cached === true);

  // delete-info
  r = await DL.call("GET", `/words/${enc("삭제")}/delete-info`);
  check("delete-info counts cards, reviews, sentences and audio", r.status === 200 && r.data.lemma === "삭제" && r.data.cards === 2 && r.data.reviews === 4 && r.data.sentences === 3 && r.data.audio === 3
    && r.data.in_vocab === true && r.data.in_malmun === true && r.data.variants.length === 0 && r.data.english === "삭제 english", JSON.stringify(r.data));
  r = await DL.call("GET", `/words/${enc("사과")}/delete-info`);
  check("delete-info of a base word lists its variants with glosses and adds their counts", r.data.variants.length === 2 && r.data.variants.some((v) => v.key === dvar[0] && v.gloss === "apology")
    && r.data.cards === 6 && r.data.sentences === 3 && r.data.reviews === 4, JSON.stringify(r.data));
  r = await DL.call("GET", `/words/${enc(dvar[0])}/delete-info`);
  check("delete-info of a variant covers only the variant", r.data.base === "사과" && r.data.sense_gloss === "apology" && r.data.cards === 2 && r.data.sentences === 1 && r.data.reviews === 2 && r.data.variants.length === 0, JSON.stringify(r.data));
  r = await DL.call("GET", `/words/${enc("가짜")}/delete-info`);
  check("delete-info of a word only the vocab API has (learning, no cards)", r.status === 200 && r.data.in_malmun === false && r.data.in_vocab === true && r.data.cards === 0 && r.data.reviews === 0 && r.data.sentences === 0, JSON.stringify(r.data));
  check("delete-info of an unknown word is 404", (await DL.call("GET", `/words/${enc("없는말")}/delete-info`)).status === 404);
  check("a device token can use delete-info", (await DL.call("GET", `/words/${enc("삭제")}/delete-info`, { token: (await DL.call("POST", "/devices", { token: fb, body: { label: "del" } })).data.token })).status === 200);

  // dry: VOCAB_WRITE off changes nothing
  r = await B.call("DELETE", `/words/${enc("삭제")}`);
  check("VOCAB_WRITE off: delete is a dry no-op (404 here: B has no such word)", r.status === 404);
  await B.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "x" }] } });
  r = await B.call("DELETE", `/words/${enc("삭제")}`);
  check("VOCAB_WRITE off: {deleted:false, dry:true}, nothing sent, word kept", r.status === 200 && r.data.deleted === false && r.data.dry === true && B.vocab.deletes().length === 0
    && (await B.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "삭제"), JSON.stringify(r.data));

  // the vocab API fails: 502 and nothing changed
  dv.failDelete = true;
  r = await DL.call("DELETE", `/words/${enc("삭제")}`);
  dv.failDelete = false;
  check("a vocab API failure is 502 and nothing changes here", r.status === 502 && (await dsum()) === sumBefore && (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "삭제") && r2has("audio/d1.mp3"), JSON.stringify(r.data));
  check("delete needs sign-in", (await DL.call("DELETE", `/words/${enc("삭제")}`, { token: null })).status === 401);
  dv.calls.length = 0;
  check("deleting an unknown name is 404 and does not call the vocab API", (await DL.call("DELETE", `/words/${enc("없는말")}`)).status === 404 && dv.deletes().length === 0);

  // pending offline work for the word, queued before the delete
  const pendingEv = rev("삭제:spelling", Date.now() - 60_000);
  const t1 = Date.now();
  dv.calls.length = 0; // (the failed attempt above was recorded too)
  // the real delete
  r = await DL.call("DELETE", `/words/${enc("삭제")}`);
  const t2 = Date.now();
  check("DELETE removes the word: one vocab API DELETE with source korean-srs and a time", r.status === 200 && r.data.deleted === true && r.data.removed.cards === 2 && r.data.removed.reviews === 4 && r.data.removed.sentences === 3 && r.data.removed.audio === 3
    && dv.deletes().length === 1 && dv.deletes()[0].path === `/words/${enc("삭제")}` && dv.deletes()[0].query === "?lang=ko" && dv.deletes()[0].body.source === "korean-srs" && dv.deletes()[0].body.at >= t1 && dv.deletes()[0].body.at <= t2, JSON.stringify([r.data, dv.deletes()]));
  const delAt = dv.deletes()[0].body.at;
  check("the vocab fake no longer tracks it", dv.deleted.has("삭제"));
  check("the cards leave the study batch", !(await DL.call("GET", "/sync/batch?limit=200")).data.cards.some((c) => c.lemma === "삭제"));
  r = await DL.call("GET", "/words");
  const dAll = [...r.data.studying, ...r.data.next, ...r.data.waiting, ...r.data.problems];
  check("GET /words no longer lists it, and still lists the others", !dAll.some((x) => x.lemma === "삭제") && dAll.some((x) => x.lemma === "보존") && r.data.counts.learning_in_vocab === dLearnBefore - 1, JSON.stringify([dLearnBefore, r.data.counts]));
  check("its audio is gone from R2, the others' stay", !r2has("audio/d1.mp3") && !r2has("audio/d3.mp3") && r2has("audio/k1.mp3") && r2has("audio/b1.mp3"));
  r = await DL.call("POST", "/sentences/words", { body: { ids: ["d1", "k1"] } });
  check("its sentences are gone (no audio, no word data), another word's stay", (await DL.call("GET", "/audio/d1")).status === 404 && (await DL.call("GET", "/audio/k1")).status === 200 && !("d1" in r.data.sentences), JSON.stringify(r.data));
  r = await DL.call("GET", "/stats");
  check("stats replay without it: its reviews are gone from the per-day totals and the aggregate was rebuilt", (await dsum()) === sumBefore - 4 && r.data.agg.cached === false && !r.data.most_again.some((x) => x.lemma === "삭제"), `${sumBefore} -> ${await dsum()}`);
  check("another word's reviews are untouched (its cards keep their reps)", (await DL.call("GET", "/words")).data.studying.find((x) => x.lemma === "보존")?.cards.every((c) => c.reps === 2), JSON.stringify((await DL.call("GET", "/words")).data.studying.find((x) => x.lemma === "보존")));
  r = await DL.call("GET", "/overview");
  check("the overview still works", r.status === 200);
  r = await DL.call("POST", "/sync/reviews", { body: { events: [pendingEv] } });
  check("an offline review for the deleted word is rejected as an unknown card", r.status === 200 && r.data.applied.length === 0 && r.data.rejected.length === 1 && r.data.rejected[0].reason === "unknown card", JSON.stringify(r.data));
  r = await DL.call("GET", "/admin/vocab-snapshot");
  check("the vocab snapshot no longer has it", !r.data.learning.includes("삭제") && r.data.learning.includes("보존"));
  r = await DL.call("GET", "/admin/outbox");
  check("deleting a second time is 404 (it is gone)", (await DL.call("DELETE", `/words/${enc("삭제")}`)).status === 404 && dv.deletes().length === 1);
  for (const route of [["POST", `/words/${enc("삭제")}/suspend`], ["POST", `/words/${enc("삭제")}/front`], ["POST", `/words/${enc("삭제")}/known`]]) {
    check(`${route[1].split("/").pop()} on a deleted word is 404`, (await DL.call(...route)).status === 404);
  }

  // offline state ops
  dv.calls.length = 0;
  r = await DL.call("POST", `/words/${enc("삭제")}/state`, { body: { status: "learning" } });
  check("a state op without `at` for a deleted word is 404 and sends nothing", r.status === 404 && dv.calls.length === 0, JSON.stringify(r.data));
  r = await DL.call("POST", `/words/${enc("삭제")}/state`, { body: { status: "learning", at: t1 } });
  check("a state op queued before the delete is 404", r.status === 404 && dv.puts().length === 0);
  check("a bad `at` is 400", (await DL.call("POST", `/words/${enc("삭제")}/state`, { body: { status: "learning", at: "x" } })).status === 400);

  // the sync race: /admin/words with snapshot_at
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "again" }], snapshot_at: delAt - 5000 } });
  check("/admin/words with a snapshot older than the delete skips the word", r.status === 200 && r.data.words === 0 && r.data.skipped === 1 && !(await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "삭제"), JSON.stringify(r.data));
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "again" }] } });
  check("/admin/words without snapshot_at skips a tombstoned word", r.data.skipped === 1 && r.data.words === 0, JSON.stringify(r.data));
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "again" }, { lemma: "새삭제", english: "fresh" }], snapshot_at: delAt - 1 } });
  check("one skipped word does not stop the others in the same request", r.data.words === 1 && r.data.skipped === 1 && (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "새삭제"), JSON.stringify(r.data));
  check("a bad snapshot_at is 400", (await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "x", english: "y" }], snapshot_at: -1 } })).status === 400);
  r = await DL.call("POST", "/admin/sentences", { body: { sentences: [ds("d9", "삭제"), ds("k9", "보존")] } });
  check("sentences posted for the deleted word are skipped, others stored", r.status === 200 && r.data.stored === 1 && r.data.skipped === 1 && r.data.ids.join() === "k9", JSON.stringify(r.data));
  check("audio for a skipped sentence is 404", (await DL.call("PUT", "/admin/audio/d9", { raw: mp3 })).status === 404);
  r = await DL.call("POST", "/admin/sync/words", { body: { run_id: dRun, words: [{ lemma: "삭제", stage: "done" }, { lemma: "보존", stage: "done" }] } });
  check("generation progress for the deleted word is skipped", r.status === 200 && r.data.words === 1 && r.data.skipped === 1, JSON.stringify(r.data));
  // a later snapshot (after a real re-add) works
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "re-added" }], snapshot_at: delAt + 60_000 } });
  check("a newer snapshot re-adds the word and clears the tombstone", r.data.words === 1 && r.data.skipped === 0 && (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "삭제"), JSON.stringify(r.data));
  r = await DL.call("POST", "/admin/sentences", { body: { sentences: [ds("d10", "삭제")] } });
  check("and sentences are accepted again", r.data.stored === 1 && r.data.skipped === 0);
  // a re-add through the app: a state op newer than the delete is applied
  await DL.call("DELETE", `/words/${enc("삭제")}`);
  const del2 = dv.deletes().at(-1).body.at;
  await new Promise((res) => setTimeout(res, 20));
  const reAt = Date.now();
  r = await DL.call("POST", `/words/${enc("삭제")}/state`, { body: { status: "learning", at: reAt } });
  check("a state op newer than the delete is applied (a real re-add) and passes `at` to the vocab API", r.status === 200 && r.data.applied === true && dv.puts().at(-1).body.at === reAt && reAt > del2, JSON.stringify([r.data, dv.puts().at(-1)]));
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "삭제", english: "x" }] } });
  check("the state op cleared the tombstone", r.data.skipped === 0 && r.data.words === 1, JSON.stringify(r.data));

  // pending outbox row removed with the word
  dv.failPut = true;
  await DL.call("POST", `/words/${enc("대기")}/suspend`); // the write fails: a pending row stays in the outbox
  dv.failPut = false;
  check("delete: a pending outbox row exists before the delete", (await DL.call("GET", "/admin/outbox")).data.outbox.some((o) => o.lemma === "대기" && o.sent_at === null));
  r = await DL.call("DELETE", `/words/${enc("대기")}`);
  const ob = (await DL.call("GET", "/admin/outbox")).data.outbox;
  const putsBefore = dv.puts().length;
  await DL.call("POST", "/sync/reviews", { body: { events: [rev("보존:spelling", Date.now() - 1000)] } }); // (every review request flushes the outbox)
  check("a suspended word with a pending outbox row: delete removes the row and a later flush sends nothing", r.status === 200 && !ob.some((o) => o.lemma === "대기") && !dv.puts().slice(putsBefore).some((c) => c.path.includes(enc("대기"))), JSON.stringify(ob));

  // a base word deletes its variants
  dv.calls.length = 0;
  r = await DL.call("DELETE", `/words/${enc("사과")}`);
  check("deleting a base word deletes its variants (one vocab DELETE for the base: the API removes its variants itself)", r.status === 200 && r.data.removed.words === 3 && r.data.removed.cards === 6 && r.data.removed.sentences === 3
    && dv.deletes().length === 1 && dv.deletes()[0].path === `/words/${enc("사과")}` && dv.variants.size === 0, JSON.stringify([r.data, dv.deletes()]));
  r = await DL.call("GET", "/admin/vocab-snapshot");
  check("the base's variants are out of the snapshot and the pool", r.data.variants.length === 0 && !(await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma.startsWith("사과")) && !r2has("audio/v1.mp3") && !r2has("audio/b1.mp3"));
  check("their cards are out of the study batch", !(await DL.call("GET", "/sync/batch?limit=200")).data.cards.some((c) => c.lemma.startsWith("사과")));
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: dvar[0], english: "apology", base: "사과", sense: "kr15830.1", sense_gloss: "apology" }], snapshot_at: dv.deleted.get("사과") - 1 } });
  check("a variant of the deleted base is not added back by an older snapshot", r.data.skipped === 1);

  // deleting only a variant (the vocab API call is DELETE /variants/<base>/<sense>)
  dv.set("물", "learning"); dv.setVariant("물", "od9", "water (drink)", "learning");
  await DL.call("POST", "/admin/vocab-refresh");
  await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "물", english: "water" }, { lemma: "물#od9", english: "water (drink)", base: "물", sense: "od9", sense_gloss: "water (drink)" }] } });
  dv.calls.length = 0;
  r = await DL.call("DELETE", `/words/${enc("물#od9")}`);
  check("deleting a variant calls DELETE /variants/<base>/<sense> only and keeps the base", r.status === 200 && dv.deletes().length === 1 && dv.deletes()[0].path === `/variants/${enc("물")}/od9`
    && dv.rows.get("물").status === "learning" && (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "물") && !(await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "물#od9"), JSON.stringify(dv.calls));
  dv.set("물", "known");

  // mirror: a delete made in the vocab API (korean-dict's Remove) reaches Malmun
  r = await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "가짜", english: "fake" }, { lemma: "새삭제", english: "fresh" }] } });
  await DL.call("POST", "/admin/vocab-refresh");
  await DL.call("POST", "/sync/reviews", { body: { events: dEvs("가짜", ["spelling"]) } });
  await DL.call("PUT", "/admin/audio/k1", { raw: mp3 }).catch(() => null);
  dv.rows.set("새삭제", { status: "unknown", via: "explicit", probable: false, ver: ++dv.ver }); // a plain status change to unknown: the API still answers 200
  dv.deleted.set("가짜", Date.now()); dv.rows.set("가짜", { status: "unknown", via: "explicit", probable: false, ver: ++dv.ver }); // a real delete
  const getsBefore = dv.calls.length;
  r = await DL.call("POST", "/admin/vocab-refresh");
  const poolNow = (await DL.call("GET", "/admin/pool")).data.words.map((w) => w.lemma);
  check("mirror: a word deleted in the vocab API is purged here after the 404 with deleted_at; a word only set to unknown stays", !poolNow.includes("가짜") && poolNow.includes("새삭제")
    && dv.calls.slice(getsBefore).some((c) => c.method === "GET" && c.path === `/words/${enc("가짜")}`) && !dv.deletes().some((c) => c.path === `/words/${enc("가짜")}`), JSON.stringify(poolNow));
  check("mirror: it left a tombstone and its cards and reviews are gone", (await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "가짜", english: "again" }] } })).data.skipped === 1
    && !(await DL.call("GET", "/sync/batch?limit=200")).data.cards.some((c) => c.lemma === "가짜"));
  // a word that turns known (Anki) is confirmed with a GET and kept
  dv.set("보존", "known");
  const g2 = dv.calls.length;
  await DL.call("POST", "/admin/vocab-refresh");
  check("mirror: a learning word that became known is checked with one GET (200) and kept", dv.calls.slice(g2).filter((c) => c.method === "GET" && c.path === `/words/${enc("보존")}`).length === 1
    && (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "보존"));
  // an old API without deleted_at: the 404 alone does not purge
  dv.set("보존", "learning"); await DL.call("POST", "/admin/vocab-refresh");
  dv.deleted.set("보존", null); dv.rows.set("보존", { status: "unknown", via: "explicit", probable: false, ver: ++dv.ver });
  await DL.call("POST", "/admin/vocab-refresh");
  check("mirror: a 404 without deleted_at (an old API) does not purge", (await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "보존"));
  dv.set("보존", "learning");

  // mirror of a variant removed in the vocab API
  dv.set("공", "learning"); dv.setVariant("공", "kr1.1", "ball", "learning"); dv.setVariant("공", "kr1.2", "zero", "learning");
  await DL.call("POST", "/admin/vocab-refresh");
  await DL.call("POST", "/admin/words", { body: { words: [{ lemma: "공", english: "ball; zero" }, { lemma: "공#kr1.1", english: "ball", base: "공", sense: "kr1.1", sense_gloss: "ball" }, { lemma: "공#kr1.2", english: "zero", base: "공", sense: "kr1.2", sense_gloss: "zero" }] } });
  await DL.call("PUT", "/admin/audio/k2", { raw: mp3 });
  await DL.call("POST", "/admin/sentences", { body: { sentences: [ds("g1", "공#kr1.1", ["공", "나"])] } });
  await DL.call("PUT", "/admin/audio/g1", { raw: mp3 });
  dv.variants.delete("공#kr1.1"); dv.ver++;
  dv.calls.length = 0;
  r = await DL.call("POST", "/admin/vocab-refresh");
  const poolV = (await DL.call("GET", "/admin/pool")).data.words.map((w) => w.lemma);
  check("mirror: a variant removed in the vocab API is purged (cards, sentences, audio) after /variants?lemma= confirms; the sibling and base stay",
    !poolV.includes("공#kr1.1") && poolV.includes("공#kr1.2") && poolV.includes("공") && !r2has("audio/g1.mp3") && dv.calls.some((c) => c.path === "/variants" && c.query.includes("lemma=")), JSON.stringify([poolV, r.data]));
  check("mirror: no vocab API write was made for a purge", dv.puts().length === 0 && dv.deletes().length === 0);
  dv.setVariant("공", "kr1.1", "ball", "learning"); // the key coming back does not bring the Malmun word back by itself
  await DL.call("POST", "/admin/vocab-refresh");
  check("mirror: the variant returning in the API does not resurrect a purged word (the next sync run adds it as new)", !(await DL.call("GET", "/admin/pool")).data.words.some((w) => w.lemma === "공#kr1.1"));

  check("every delete call went to the fake vocab API", DL.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`));

  // ---------- read budget: per-isolate copies checked against version rows (migration 0008, src/cache.js, src/reads.js) ----------
  // Instance RB counts the D1 rows each request reads (D1_STATS, header x-d1-rows-read). A copy must serve the same answers as a
  // fresh read and be dropped on every way the data changes, including a write by another isolate (here: wrangler d1 execute).
  {
  const RB = await startInstance("RB", "on", ["D1_STATS:1"]);
  const rv0 = RB.vocab;
  const sqlRB = (sql) => execFileSync("npx", ["wrangler", "d1", "execute", "korean-srs", "--local", "--persist-to", join(STATE_ROOT, "RB"), "--command", sql], { cwd: root, stdio: "pipe" });
  const readOf = (res) => Number(res.headers.get("x-d1-rows-read"));
  const rbs = (id, lemma, lemmas) => ({ id, lemma, ko: `${id} 문장`, en: `${id} sentence`, lemmas: lemmas ?? [lemma, "나"], voice: "Leda" });
  for (const w of ["나", "먹다"]) rv0.set(w, "known");
  for (const w of ["읽기", "쓰기", "듣기"]) rv0.set(w, "learning");
  await RB.call("POST", "/admin/vocab-refresh");
  await RB.call("POST", "/admin/words", { body: { words: ["읽기", "쓰기", "듣기"].map((lemma) => ({ lemma, english: `${lemma} en` })) } });
  await RB.call("POST", "/admin/sentences", { body: { sentences: [["읽기", "rd"], ["쓰기", "wr"]].flatMap(([l, k]) => [1, 2, 3].map((n) => rbs(`${k}${n}`, l))) } });
  for (const k of ["rd", "wr"]) for (const n of [1, 2, 3]) await RB.call("PUT", `/admin/audio/${k}${n}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
  const rbWords = async () => (await RB.call("GET", "/words")).data;
  const rbRow = (wp, lemma) => [...wp.studying, ...wp.next, ...wp.waiting, ...wp.problems].find((x) => x.lemma === lemma);
  const rbSnap = async () => (await RB.call("GET", "/admin/vocab-snapshot")).data;
  await RB.call("GET", "/sync/batch"); await RB.call("GET", "/words"); await RB.call("GET", "/admin/vocab-snapshot"); await RB.call("GET", "/stats");
  let w1 = await RB.call("GET", "/words"), b1 = await RB.call("GET", "/sync/batch"), s1 = await RB.call("GET", "/admin/vocab-snapshot"), t1r = await RB.call("GET", "/stats");
  check("reads: a repeated GET /words, /sync/batch, /admin/vocab-snapshot, /stats reads a handful of rows (copies held)",
    readOf(w1) < 60 && readOf(b1) < 60 && readOf(s1) < 15 && readOf(t1r) < 80, JSON.stringify([readOf(w1), readOf(b1), readOf(s1), readOf(t1r)]));
  {
    const o1 = await RB.call("GET", "/overview"), p1 = await RB.call("GET", "/admin/pool");
    const o2 = await RB.call("GET", "/overview"), p2 = await RB.call("GET", "/admin/pool");
    check("reads: a repeated GET /overview and /admin/pool read a handful of rows (the review and seen logs are held too)",
      readOf(o2) < 60 && readOf(p2) < 60, JSON.stringify([readOf(o1), readOf(o2), readOf(p1), readOf(p2)]));
    // a new isolate starts from the stored snapshots: a few rows, the same answers
    const cold = {};
    for (const path of ["/words", "/sync/batch", "/overview", "/stats", "/admin/pool"]) {
      const c = await RB.rawCall("GET", path, { headers: { "x-d1-cold": "1" } });
      const warm = await RB.rawCall("GET", path);
      cold[path] = readOf(c);
      if (normAnswer(c.data) !== normAnswer(warm.data)) cold[path] += " DIFFERENT";
    }
    check("reads: a new isolate (copies dropped) reads the snapshots, not the tables, and answers the same", Object.values(cold).every((n) => typeof n === "number" && n < 100), JSON.stringify(cold));
  }
  check("reads: the same answer comes from the held copy", JSON.stringify({ ...(await RB.call("GET", "/words")).data, now: 0 }) === JSON.stringify({ ...w1.data, now: 0 }));

  // vocab_cache changed by another writer (a direct SQL write, as another isolate or a script would)
  sqlRB("UPDATE vocab_cache SET status = 'known' WHERE lemma = '쓰기'");
  let sn = await rbSnap(), wp = await rbWords();
  check("invalidates: a vocab_cache row changed by SQL outside the Worker shows in the snapshot and on the Words page",
    sn.known.includes("쓰기") && !sn.learning.includes("쓰기") && wp.counts.learning_in_vocab === 2 && rbRow(wp, "쓰기")?.vocab_status !== "learning", JSON.stringify(sn));
  sqlRB("UPDATE vocab_cache SET status = 'learning' WHERE lemma = '쓰기'");
  check("invalidates: and changed back", (await rbSnap()).learning.includes("쓰기") && (await rbWords()).counts.learning_in_vocab === 3);
  // POST /words/:lemma/state
  r = await RB.call("POST", `/words/${enc("듣기")}/state`, { body: { status: "known" } });
  sn = await rbSnap();
  check("invalidates: POST /words/:lemma/state", r.status === 200 && sn.known.includes("듣기") && !sn.learning.includes("듣기") && (await rbWords()).counts.learning_in_vocab === 2, JSON.stringify(r.data));
  await RB.call("POST", `/words/${enc("듣기")}/state`, { body: { status: "learning" } });
  check("invalidates: POST /words/:lemma/state back to learning", (await rbSnap()).learning.includes("듣기"));
  // the refresh from the vocab API
  rv0.set("새말", "learning"); rv0.set("먹다", "learning");
  await RB.call("POST", "/admin/vocab-refresh");
  sn = await rbSnap();
  check("invalidates: a refresh that brings a new word and a changed status", sn.learning.includes("새말") && sn.learning.includes("먹다") && !sn.known.includes("먹다"), JSON.stringify(sn));
  rv0.set("새말", "unknown"); rv0.set("먹다", "known");
  await RB.call("POST", "/admin/vocab-refresh");
  sn = await rbSnap();
  check("invalidates: a refresh that removes a word and changes one back", !sn.learning.includes("새말") && sn.known.includes("먹다"));
  // variants (rows of vocab_cache with via 'variant' leave through the refresh's DELETE)
  rv0.setVariant("읽기", "v1", "to read", "learning");
  await RB.call("POST", "/admin/vocab-refresh");
  check("invalidates: a variant in the list is a vocab row (reaches the Words page as learning)", (await rbWords()).counts.learning_in_vocab === 4);
  rv0.variants.delete("읽기#v1"); rv0.ver++;
  await RB.call("POST", "/admin/vocab-refresh");
  check("invalidates: a variant removed from the list leaves the cache", (await rbWords()).counts.learning_in_vocab === 3);
  // sentences: a sentence with audio, one marked bad, one deleted by SQL
  wp = await rbWords();
  const sentOf = (lemma) => rbRow(wp, lemma)?.sentences;
  const pool0 = (await RB.call("GET", "/admin/pool")).data.words.find((x) => x.lemma === "듣기");
  check("sentences: before: 듣기 has none", pool0.valid === 0 && sentOf("듣기").with_audio === 0, JSON.stringify(sentOf("듣기")));
  await RB.call("POST", "/admin/sentences", { body: { sentences: [rbs("dg1", "듣기"), rbs("dg2", "듣기", ["듣기", "나"])] } });
  wp = await rbWords();
  check("invalidates: a new sentence without audio is counted, not served", sentOf("듣기").without_audio === 2 && sentOf("듣기").servable === 0, JSON.stringify(sentOf("듣기")));
  await RB.call("PUT", "/admin/audio/dg1", { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
  wp = await rbWords();
  const pool1 = (await RB.call("GET", "/admin/pool")).data.words.find((x) => x.lemma === "듣기");
  check("invalidates: audio uploaded makes it servable (Words page, pool and the batch)", sentOf("듣기").servable === 1 && pool1.valid === 1, JSON.stringify([sentOf("듣기"), pool1]));
  r = await RB.call("POST", "/sentences/dg1/bad");
  wp = await rbWords();
  check("invalidates: a sentence marked bad", r.status === 200 && sentOf("듣기").servable === 0 && sentOf("듣기").bad === 1, JSON.stringify(sentOf("듣기")));
  sqlRB("DELETE FROM sentences WHERE id = 'dg2'");
  wp = await rbWords();
  check("invalidates: a sentence deleted by SQL outside the Worker", sentOf("듣기").without_audio === 0, JSON.stringify(sentOf("듣기")));
  // sense counts per sense (pool) from one cached grouped read
  await RB.call("POST", "/admin/sentences", { body: { sentences: [{ ...rbs("rs1", "읽기"), sense: "to read" }, { ...rbs("rs2", "읽기"), sense: "to read" }, { ...rbs("rs3", "읽기"), sense: "to study" }] } });
  const poolS = (await RB.call("GET", "/admin/pool")).data.words.find((x) => x.lemma === "읽기");
  check("invalidates: per-sense counts in the pool follow a new sentence", poolS.sense_counts["to read"] === 2 && poolS.sense_counts["to study"] === 1, JSON.stringify(poolS.sense_counts));
  // words and cards: suspend, move to front, a review, a new word, a delete
  r = await RB.call("POST", `/words/${enc("읽기")}/suspend`);
  wp = await rbWords();
  check("invalidates: suspend (Words page, batch, pool)", rbRow(wp, "읽기").state === "suspended" && !(await RB.call("GET", "/admin/pool")).data.words.some((x) => x.lemma === "읽기")
    && !(await RB.call("GET", "/sync/batch")).data.cards.some((c) => c.lemma === "읽기"));
  await RB.call("POST", `/words/${enc("읽기")}/unsuspend`);
  r = await RB.call("POST", `/words/${enc("쓰기")}/front`);
  const first = (await RB.call("GET", "/sync/batch")).data.cards[0];
  check("invalidates: move to front puts that word first in the batch", r.status === 200 && first.lemma === "쓰기", JSON.stringify(first?.lemma));
  r = await RB.call("POST", "/sync/reviews", { body: { events: [rev("쓰기:spelling", Date.now() - 1000)] } });
  wp = await rbWords();
  check("invalidates: a review changes the card shown on the Words page and the stats", r.status === 200 && rbRow(wp, "쓰기").cards.find((c) => c.kind === "spelling").reps === 1
    && (await RB.call("GET", "/stats")).data.reviews_per_day.reduce((n, d) => n + d.reviews, 0) === 1);
  {
    const ov = async () => (await RB.call("GET", "/overview")).data;
    const o0 = await ov();
    const ev = rev("쓰기:listening", Date.now() - 500);
    await RB.call("POST", "/sync/reviews", { body: { events: [ev] } });
    const o1 = await ov();
    check("invalidates: a review shows in the home screen counts (review log held)", o1.reviews_done_today === o0.reviews_done_today + 1 && o1.words_reviewed_today >= o0.words_reviewed_today, JSON.stringify([o0.reviews_done_today, o1.reviews_done_today]));
    await RB.call("POST", "/sync/reviews", { body: { events: [und("쓰기:listening", Date.now(), ev.id)] } });
    const o2 = await ov();
    check("invalidates: an undo takes it back out", o2.reviews_done_today === o0.reviews_done_today, JSON.stringify([o0.reviews_done_today, o2.reviews_done_today]));
    sqlRB(`INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('sqlrev', '읽기:spelling', 'review', 1, ${Date.now() - 100}, ${Date.now()})`);
    check("invalidates: a review written by SQL outside the Worker", (await ov()).reviews_done_today === o0.reviews_done_today + 1);
    sqlRB("DELETE FROM reviews WHERE id = 'sqlrev'");
    check("invalidates: a review deleted by SQL outside the Worker", (await ov()).reviews_done_today === o0.reviews_done_today);
  }
  await RB.call("POST", "/admin/words", { body: { words: [{ lemma: "새말", english: "new word" }] } });
  rv0.set("새말", "learning"); await RB.call("POST", "/admin/vocab-refresh");
  check("invalidates: a word added shows in the pool and on the Words page", (await RB.call("GET", "/admin/pool")).data.words.some((x) => x.lemma === "새말") && !!rbRow(await rbWords(), "새말"));
  r = await RB.call("DELETE", `/words/${enc("새말")}`);
  check("invalidates: a delete removes the word from every copy (and still reports its counts)", r.status === 200 && r.data.removed.words === 1 && r.data.removed.cards === 2
    && !(await RB.call("GET", "/admin/pool")).data.words.some((x) => x.lemma === "새말") && !(await rbSnap()).learning.includes("새말") && !rbRow(await rbWords(), "새말")?.in_malmun);
  // a word's cards in queue order do not depend on the copy: compare with the order SQLite gives
  const sqlOrder = JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "korean-srs", "--local", "--persist-to", join(STATE_ROOT, "RB"), "--json", "--command",
    "SELECT c.id FROM cards c JOIN words w ON w.lemma = c.lemma WHERE w.state != 'suspended' ORDER BY w.priority DESC, w.created_at, w.lemma"], { cwd: root, stdio: "pipe" }).toString())[0].results.map((x) => x.id);
  const served = (await RB.call("GET", "/sync/batch?limit=200")).data.cards.map((c) => c.id);
  const pos = (id) => sqlOrder.indexOf(id);
  check("order: the batch's new cards keep the order of the SQL join (priority, creation, lemma)", served.filter((id) => pos(id) >= 0).every((id, i, a) => i === 0 || pos(a[i - 1]) < pos(id)), JSON.stringify([served, sqlOrder]));

  }

  // ---------- blame: per-word evidence, Again shares, taps, marks, effects, undo, the Changes log ----------
  {
    const BL = await startInstance("BL", "on", [], { blame: true });
    const BD = await startInstance("BD", "off", [], { blame: true }); // VOCAB_WRITE off: dry rows, no log
    const enc = encodeURIComponent;
    let tick = 0;
    const at = () => Date.now() - 20_000 + ++tick;
    const ans = (inst, lemma, rating, sentenceId, extra = {}) => inst.call("POST", "/sync/reviews", { body: { events: [rev(`${lemma}:listening`, at(), rating, { sentenceId, ...extra })] } });
    const evid = async (inst, lemma) => (await inst.call("GET", `/words/${enc(lemma)}/evidence`)).data;
    const cardOf = (r, id) => r.data.cards.find((c) => c.id === id);
    const seedBlame = async (inst, { strong, plain, sentences, vocab }) => {
      for (const [l, st, via] of vocab) inst.vocab.set(l, st, via);
      await inst.call("POST", "/admin/words", { body: { words: [...strong, ...plain].map((lemma) => ({ lemma, english: `${lemma} en`, deck: "test" })) } });
      await inst.call("POST", "/admin/sentences", { body: { sentences: sentences.map(([id, lemma, lemmas]) => ({ id, lemma, ko: `${id} 문장`, en: `${id} en`, lemmas, extras: [], voice: "Leda" })) } });
      for (const [id] of sentences) await inst.call("PUT", `/admin/audio/${id}`, { raw: mp3, headers: { "Content-Type": "audio/mpeg" } });
      // a long history makes a listening card strong (retrievability about 0.9+ now), without any sentence (no blame for these)
      await inst.call("POST", "/sync/reviews", { body: { events: strong.flatMap((l) => [rev(`${l}:listening`, now - 30 * DAY, 3), rev(`${l}:listening`, now - 30 * DAY + 11 * MIN, 3), rev(`${l}:listening`, now - 12 * DAY, 3)]) } });
      await inst.call("POST", "/admin/vocab-refresh");
    };
    const strongs = ["강1", "강2", "강3", "강4", "강5", "강6", "강7", "강8", "강9", "강10", "강11", "강12", "이웃", "이웃2"];
    const mk = (id, lemma, others) => [id, lemma, [lemma, ...others]];
    const sentences = [
      mk("bg", "강1", ["가", "나1", "이웃"]), mk("bt", "표적", ["가", "나2"]), mk("bh", "강2", ["가", "약2"]), mk("bT", "강3", ["가", "나3"]),
      mk("bw", "강4", ["가", "나4"]), mk("bs", "강5", ["가", "나5"]), mk("bm", "강6", ["가", "나7"]), mk("bx", "강7", ["가", "나8"]),
      mk("bo", "강8", ["가", "나9"]), mk("bd", "강9", ["가", "돋"]), mk("bb", "강10", ["이웃2", "가"]), mk("bp", "강11", ["가", "돋2"]),
      mk("bu", "강12", ["가", "돋3"]),
    ];
    const vocab = [["가", "known", "explicit"], ["나1", "known", "guess"], ["나2", "known", "guess"], ["약2", "learning", "explicit"], ["나3", "known", "guess"], ["나4", "known", "guess"],
      ["나5", "known", "guess"], ["나7", "known", "guess"], ["나8", "known", "guess"], ["나9", "known", "guess"], ["돋", "known", "guess"], ["돋2", "known", "guess"], ["돋3", "known", "guess"]];
    await seedBlame(BL, { strong: strongs, plain: ["표적", "활용"], sentences, vocab });
    const putsOf = (inst, lemma) => inst.vocab.puts().filter((p) => decodeURIComponent(p.path) === `/words/${lemma}`);

    // Good: every counted word's evidence rises, only the target's card changes
    const goodEv = rev("강1:listening", at(), 3, { sentenceId: "bg" });
    let r = await BL.call("POST", "/sync/reviews", { body: { events: [goodEv] } });
    check("blame: a Good gives every counted word evidence and changes only the target's card",
      r.status === 200 && r.data.blame?.[0]?.result === "good" && r.data.cards.length === 1 && r.data.cards[0].id === "강1:listening", JSON.stringify(r.data));
    const e1 = await evid(BL, "나1");
    check("blame: Good evidence on a word without cards (a +1, good 1, event listed with its sentence)", e1.evidence.a === 1 && e1.evidence.good === 1 && e1.events[0].outcome === "good" && e1.events[0].ko === "bg 문장" && e1.estimate > 0.85, JSON.stringify(e1));
    check("blame: Good evidence reaches the other word that has cards, but its card is untouched", (await evid(BL, "이웃")).evidence.a === 1 && (await evid(BL, "이웃")).source === "card");
    const dup = await BL.call("POST", "/sync/reviews", { body: { events: [goodEv] } });
    check("blame: a duplicate event applies nothing twice", dup.data.duplicate.length === 1 && (await evid(BL, "나1")).evidence.a === 1);

    // Again, target blamed (a never-reviewed target is 50/50): keeps Again
    r = await ans(BL, "표적", 1, "bt");
    let bl = r.data.blame?.[0];
    check("blame: Again with the target blamed stays an Again (lapse path), target share >= 0.6",
      bl?.result === "again" && bl.culprits.find((c) => c.lemma === "표적")?.share >= 0.6 && cardOf(r, "표적:listening").state === 1, JSON.stringify(r.data));
    check("blame: the target's evidence took blame (b > 0), a known word with a high prior little", (await evid(BL, "표적")).evidence.b > 0.6);

    // Again, another word blamed: target Hard (no lapse), the other word's estimate drops
    const before = (await evid(BL, "약2")).estimate;
    const hardEv = rev("강2:listening", at(), 1, { sentenceId: "bh" });
    r = await BL.call("POST", "/sync/reviews", { body: { events: [hardEv] } });
    bl = r.data.blame?.[0];
    let c2 = cardOf(r, "강2:listening");
    check("blame: Again with another word blamed is Hard (no lapse) and blames that word by its share",
      bl?.result === "hard" && c2.lapses === 0 && c2.reps === 4 && bl.culprits.find((c) => c.lemma === "약2")?.share > 0.7, JSON.stringify(r.data));
    const e2 = await evid(BL, "약2");
    check("blame: the blamed word's estimate drops (evidence b), event outcome blamed", e2.estimate < before && e2.evidence.b > 0.7 && e2.events[0].outcome === "blamed", JSON.stringify(e2));

    // taps
    r = await ans(BL, "강3", 1, "bT", { blame: { kind: "target" } });
    check("blame: tap 'the word itself' is Again (lapse), only the target blamed", r.data.blame[0].result === "again" && cardOf(r, "강3:listening").lapses === 1 && r.data.blame[0].culprits.length === 1 && r.data.blame[0].culprits[0].lemma === "강3", JSON.stringify(r.data));
    r = await ans(BL, "강4", 1, "bw", { blame: { kind: "word", lemma: "나4" } });
    const e4 = await evid(BL, "나4");
    check("blame: tap another word -> that word fully blamed, target Hard", r.data.blame[0].result === "hard" && cardOf(r, "강4:listening").lapses === 0 && r.data.blame[0].culprits.length === 1 && r.data.blame[0].culprits[0].share === 1 && e4.events[0].outcome === "tapped" && e4.evidence.b === 1, JSON.stringify([r.data, e4]));
    r = await ans(BL, "강5", 1, "bs", { blame: { kind: "speed" } });
    check("blame: tap speed/grammar -> target Hard, nobody blamed, no evidence rows for the others", r.data.blame[0].result === "hard" && r.data.blame[0].culprits.length === 0 && (await evid(BL, "나5")).evidence.b === 0);
    check("blame: a tap on a Good is ignored", (await ans(BL, "강1", 3, "bg", { blame: { kind: "word", lemma: "나1" } })).data.blame[0].result === "good");

    // marks: a word re-marked while the card was on screen is a tapped culprit; never demoted again
    r = await ans(BL, "강6", 1, "bm", { marks: [{ lemma: "나7", status: "learning", during: true }] });
    check("blame: a word re-marked learning while the card was shown is a culprit (Hard, share 1, outcome marked)", r.data.blame[0].result === "hard" && r.data.blame[0].culprits[0].lemma === "나7" && (await evid(BL, "나7")).events[0].outcome === "marked", JSON.stringify(r.data));
    r = await ans(BL, "강6", 1, "bm", { marks: [{ lemma: "나7", status: "learning", during: true }] });
    check("blame: ... and is not demoted by us (the user already did it), even past blame_min_misses", r.data.blame[0].demoted.length === 0 && putsOf(BL, "나7").length === 0);
    r = await ans(BL, "강7", 1, "bx", { marks: [{ lemma: "강7", status: "learning", during: true }] });
    check("blame: re-marking the target itself keeps its Again", r.data.blame[0].result === "again" && cardOf(r, "강7:listening").lapses === 1);
    r = await ans(BL, "강8", 1, "bo", { marks: [{ lemma: "나9", status: "learning", during: false }] });
    check("blame: a queued mark (during false) overrides the word's state in the prior, without being a tap",
      r.data.blame[0].culprits.find((c) => c.lemma === "나9")?.share > 0.8 && (await evid(BL, "나9")).events[0].outcome === "blamed", JSON.stringify(r.data));
    check("blame: bad marks and blame fields are ignored, never a 400", (await BL.call("POST", "/sync/reviews", { body: { events: [rev("강1:listening", at(), 3, { sentenceId: "bg", marks: [{ lemma: 5 }, "x", { lemma: "a", status: "bad", during: true }], blame: "oops" })] } })).status === 200);

    // demotion at the threshold: the first miss is not enough, the second is
    r = await ans(BL, "강9", 1, "bd", { blame: { kind: "word", lemma: "돋" } });
    check("blame: one miss does not demote (estimate 0.68 and blame_min_misses 2)", r.data.blame[0].demoted.length === 0 && putsOf(BL, "돋").length === 0);
    const dEv = rev("강9:listening", at(), 1, { sentenceId: "bd", blame: { kind: "word", lemma: "돋" } });
    r = await BL.call("POST", "/sync/reviews", { body: { events: [dEv] } });
    const put = putsOf(BL, "돋")[0];
    check("blame: the second miss demotes: the fake vocab API gets PUT learning from source korean-srs", r.data.blame[0].demoted[0] === "돋" && put?.body?.status === "learning" && put.body.source === "korean-srs", JSON.stringify([r.data.blame, BL.vocab.puts().slice(-2)]));
    const ch = (await BL.call("GET", "/changes")).data;
    const row = ch.changes.find((c) => c.lemma === "돋");
    check("changes: the demotion is logged with from -> to, source and a plain-words why with the sentences",
      row && row.from === "known" && row.to === "learning" && row.kind === "demotion" && row.source === "blame" && /^Missed in 2 sentences: “bd 문장”, “bd 문장” \(now 5\d% sure/.test(row.why) && row.detail.misses === 2 && row.undoneAt === null, JSON.stringify(row));
    check("changes: the filters split demotions from promotions, a bad kind is 400",
      (await BL.call("GET", "/changes?kind=demotion")).data.changes.some((c) => c.lemma === "돋") && !(await BL.call("GET", "/changes?kind=promotion")).data.changes.some((c) => c.lemma === "돋")
      && (await BL.call("GET", "/changes?kind=zzz")).status === 400);
    check("changes: a device token can read the log and the evidence", (await BL.call("GET", "/changes", { token: (await BL.call("POST", "/devices", { token: fb, body: { label: "t" } })).data.token })).status === 200);

    // card brought forward (word with cards, no lapse)
    const cb0 = (await BL.call("GET", "/sync/batch?limit=200")).data;
    const bringEv = rev("강10:listening", at(), 1, { sentenceId: "bb", blame: { kind: "word", lemma: "이웃2" } });
    r = await BL.call("POST", "/sync/reviews", { body: { events: [bringEv] } });
    const nb = cardOf(r, "이웃2:listening");
    check("blame: a blamed word with cards has its card brought forward (due within 8 h), no lapse, reported", nb && nb.due <= Date.now() + 8 * 3600_000 + 5000 && nb.due > Date.now() && nb.lapses === 0 && r.data.blame[0].broughtForward[0] === "이웃2", JSON.stringify(r.data));

    // undo reverses each
    let u = await BL.call("POST", "/sync/reviews", { body: { events: [und("강10:listening", at(), bringEv.id)] } });
    const nb2 = cardOf(u, "이웃2:listening");
    check("undo: the brought-forward card gets its due back (and the target's Again/Hard is gone)", nb2 && nb2.due > Date.now() + 24 * 3600_000 && cardOf(u, "강10:listening").reps === 3, JSON.stringify(u.data.cards.map((c) => [c.id, c.due - Date.now(), c.reps])));
    check("undo: the blamed word's evidence is back", (await evid(BL, "이웃2")).evidence.b === 0 && (await evid(BL, "이웃2")).events[0].undone === true);
    u = await BL.call("POST", "/sync/reviews", { body: { events: [und("강2:listening", at(), hardEv.id)] } });
    check("undo: a Hard answer is reversed (card back, the other word's estimate back to its prior)", cardOf(u, "강2:listening").reps === 3 && (await evid(BL, "약2")).evidence.b === 0 && Math.abs((await evid(BL, "약2")).estimate - 0.5) < 1e-9);
    const aBefore = (await evid(BL, "나1")).evidence;
    u = await BL.call("POST", "/sync/reviews", { body: { events: [und("강1:listening", at(), goodEv.id)] } });
    const aAfter = (await evid(BL, "나1")).evidence;
    check("undo: a Good's evidence is reversed (a and the count of Goods go down by one)", aAfter.a === aBefore.a - 1 && aAfter.good === aBefore.good - 1 && (await evid(BL, "나1")).events.find((x) => x.eventId === goodEv.id || x.id) !== undefined);
    u = await BL.call("POST", "/sync/reviews", { body: { events: [und("강9:listening", at(), dEv.id)] } });
    const back = putsOf(BL, "돋").pop();
    const chu = (await BL.call("GET", "/changes")).data.changes.find((c) => c.id === row.id);
    check("undo: a demotion already sent is written back (PUT known) and its log row is marked undone", back.body.status === "known" && chu.undoneAt > 0 && (await evid(BL, "돋")).evidence.b === 1, JSON.stringify([back, chu]));

    // a demotion still pending (the vocab API is down) is deleted by the undo
    BL.vocab.failPut = true;
    await ans(BL, "강11", 1, "bp", { blame: { kind: "word", lemma: "돋2" } });
    const pEv = rev("강11:listening", at(), 1, { sentenceId: "bp", blame: { kind: "word", lemma: "돋2" } });
    r = await BL.call("POST", "/sync/reviews", { body: { events: [pEv] } });
    const pend = (await BL.call("GET", "/admin/outbox")).data.outbox.filter((o) => o.lemma === "돋2" && o.sent_at === null);
    check("blame: with the vocab API down the demotion stays pending in the outbox", r.data.blame[0].demoted[0] === "돋2" && pend.length === 1 && pend[0].reason === "blame", JSON.stringify(pend));
    await BL.call("POST", "/sync/reviews", { body: { events: [und("강11:listening", at(), pEv.id)] } });
    BL.vocab.failPut = false;
    const pend2 = (await BL.call("GET", "/admin/outbox")).data.outbox.filter((o) => o.lemma === "돋2" && o.sent_at === null);
    check("undo: a demotion not yet sent is deleted from the outbox (nothing ever reaches the vocab API)", pend2.length === 0 && BL.vocab.rows.get("돋2").status === "known", JSON.stringify(pend2));

    // revert from the Changes log
    const rv = await BL.call("POST", `/changes/${row.id}/revert`);
    check("changes: the log of an undone row cannot be reverted again (409)", rv.status === 409);
    // demote 돋3 for real, then revert it from the log
    await ans(BL, "강12", 1, "bu", { blame: { kind: "word", lemma: "돋3" } });
    await ans(BL, "강12", 1, "bu", { blame: { kind: "word", lemma: "돋3" } });
    const row3 = (await BL.call("GET", "/changes?kind=demotion")).data.changes.find((c) => c.lemma === "돋3");
    const rv3 = await BL.call("POST", `/changes/${row3.id}/revert`);
    const after3 = (await BL.call("GET", "/changes")).data.changes;
    check("changes: revert writes the old status back, marks the row, logs a revert row and resets the word's evidence",
      rv3.status === 200 && putsOf(BL, "돋3").pop().body.status === "known" && after3.find((c) => c.id === row3.id).undoneAt > 0
      && after3[0].source === "revert" && after3[0].kind === "promotion" && (await evid(BL, "돋3")).evidence.b === 0, JSON.stringify([rv3.data, after3.slice(0, 2)]));
    check("changes: reverting an unknown id is 404", (await BL.call("POST", "/changes/999999/revert")).status === 404);

    // promotions: a card rule flip (review) and a probably-known flip
    await BL.call("POST", "/admin/words", { body: { words: [{ lemma: "활용", english: "use" }] } });
    BL.vocab.set("활용", "learning");
    await BL.call("POST", "/admin/vocab-refresh");
    await BL.call("POST", "/sync/reviews", { body: { events: ["spelling", "listening"].flatMap((k) => [rev(`활용:${k}`, now - 90 * DAY, 3), rev(`활용:${k}`, now - 90 * DAY + 11 * MIN, 3), rev(`활용:${k}`, now - 60 * DAY, 3), rev(`활용:${k}`, now - 20 * DAY, 3)]) } });
    const prom = (await BL.call("GET", "/changes?kind=promotion")).data.changes.find((c) => c.lemma === "활용");
    check("changes: both cards stable -> a promotion row from the card rule, with the stabilities in words", prom && prom.source === "review" && prom.from === "learning" && prom.to === "known" && /^Both cards are stable: listening \d+ d, spelling \d+ d/.test(prom.why), JSON.stringify(prom));
    BL.vocab.set("프로", "learning"); await BL.call("POST", "/admin/vocab-refresh");
    BL.vocab.setProbable("프로"); await BL.call("POST", "/admin/vocab-refresh");
    const pk = (await BL.call("GET", "/changes?kind=promotion")).data.changes.find((c) => c.lemma === "프로");
    check("changes: a probably-known flip seen in the vocab refresh is logged (source probable)", pk && pk.source === "probable" && pk.to === "known" && /^Probably known/.test(pk.why), JSON.stringify(pk));

    const all = (await BL.call("GET", "/changes?kind=all")).data.changes;
    const pg = (await BL.call("GET", "/changes?limit=2")).data;
    check("changes: newest first, paging by `before`", all.every((c, i) => !i || all[i - 1].id > c.id) && pg.changes.length === 2 && pg.more === true
      && (await BL.call("GET", `/changes?before=${pg.changes[1].id}&limit=50`)).data.changes.every((c) => c.id < pg.changes[1].id), JSON.stringify(pg));

    // settings
    check("settings: the blame keys are validated and have documented defaults",
      (await BL.call("GET", "/settings")).data.settings.blame_again_share === 0.6 && (await BL.call("GET", "/settings")).data.settings.blame_demote_below === 0.65 && (await BL.call("GET", "/settings")).data.settings.blame_prior_explicit === 0.97
      && (await BL.call("PUT", "/settings", { body: { blame_again_share: 2 } })).status === 400 && (await BL.call("PUT", "/settings", { body: { blame_min_misses: 0 } })).status === 400
      && (await BL.call("PUT", "/settings", { body: { blame_enabled: "yes" } })).status === 400);
    await BL.call("PUT", "/settings", { body: { blame_enabled: false } });
    r = await ans(BL, "강1", 1, "bg");
    check("settings: blame_enabled false -> the answer counts as before (no blame, no evidence rows)", r.data.blame.length === 0 && cardOf(r, "강1:listening").lapses === 1);
    await BL.call("PUT", "/settings", { body: { blame_enabled: true } });
    check("blame: a sentence that is not held (unknown id) counts as before, no blame", (await ans(BL, "강1", 3, "nosuch")).data.blame.length === 0);

    // dry instance: the demotion is only a dry outbox row and the Changes log stays empty
    await seedBlame(BD, { strong: ["강D"], plain: [], sentences: [mk("dd", "강D", ["가", "돋D"])], vocab: [["가", "known", "explicit"], ["돋D", "known", "guess"]] });
    await ans(BD, "강D", 1, "dd", { blame: { kind: "word", lemma: "돋D" } });
    r = await ans(BD, "강D", 1, "dd", { blame: { kind: "word", lemma: "돋D" } });
    const dry = (await BD.call("GET", "/admin/outbox")).data.outbox.find((o) => o.lemma === "돋D");
    check("blame: with VOCAB_WRITE off the demotion is a dry outbox row, nothing is sent and the Changes log shows nothing",
      r.data.blame[0].demoted[0] === "돋D" && dry?.dry === 1 && putsOf(BD, "돋D").length === 0 && (await BD.call("GET", "/changes")).data.changes.length === 0, JSON.stringify(dry));
  }

  check(`held copies: every compared read (${freshCompared}) gave the same answer as a fresh read of the tables`, freshCompared > 100 && !freshDiffs.length, freshDiffs.slice(0, 3).join("\n"));

  // ---------- real vocab API is never contacted ----------
  check("every vocab call in the test went to the fake", A.vocab.calls.length > 0 && A.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`) && B.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`) && C.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`) && SV.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`) && DL.vocab.calls.every((c) => c.auth === `Bearer ${VOCAB_TOKEN}`));
}

try {
  await main();
} catch (err) {
  failures++;
  console.log(`FAIL  harness: ${err.stack ?? err}`);
} finally {
  cleanup();
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
