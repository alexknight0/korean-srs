// Starts a local Malmun Worker (wrangler dev --local) with a FAKE vocab API and fake Google keys, seeds
// 6 words, their sentences and tiny silent mp3s, then prints one line `READY {json}` and keeps running.
// Used by docs/tests/test_site.py (Playwright). Nothing here ever reaches the real vocab API or Anki.
// A small control server (JSON over HTTP) lets the test read the fake vocab API's calls: GET /vocab-calls,
// POST /vocab-reset. Usage: node test/fixture.mjs <path-to-silent.mp3>
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { generateKeyPairSync, createSign } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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
const setVocab = (lemma, status) => { vocab.ver++; vocab.rows.set(lemma, { status, ver: vocab.ver }); };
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
      const rows = [...vocab.rows].filter(([, r]) => (since === null ? r.status !== "unknown" : r.ver > Number(since))).map(([lemma, r]) => ({ lemma, status: r.status, via: "explicit" }));
      return res.end(JSON.stringify({ lang: "ko", words: rows, more: false, now: Date.now(), cursor: vocab.ver, rules: 1 }));
    }
    const m = url.pathname.match(/^\/words\/(.+)$/);
    if (req.method === "PUT" && m) { setVocab(decodeURIComponent(m[1]), JSON.parse(body).status); return res.end(JSON.stringify({ applied: true })); }
    res.statusCode = 404; res.end("{}");
  });
}).listen(vocabPort, "127.0.0.1");

const state = mkdtempSync(join(tmpdir(), "korean-srs-fixture-"));
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "korean-srs", "--local", "--persist-to", state], { cwd: root, stdio: "pipe" });
const port = await freePort();
const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state,
  "--var", `API_TOKEN:${TOKEN}`, "--var", `JWKS_URL:http://127.0.0.1:${jwksPort}/`, "--var", "VOCAB_API_TOKEN:fake-vocab-token",
  "--var", `VOCAB_API:http://127.0.0.1:${vocabPort}`, "--var", "VOCAB_WRITE:on", "--var", "VOCAB_VIA:fetch"],
{ cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
function cleanup() {
  try { process.kill(-dev.pid, "SIGKILL"); } catch {}
  jwks.close();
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
for (const w of known) setVocab(w, "known");
for (const [w] of words.slice(0, 6)) setVocab(w, "learning");
await call("POST", "/admin/words", { words: words.map(([lemma, english]) => ({ lemma, english, origin: `${lemma} 어원`, deck: "fixture" })) });
const sent = (id, lemma, others) => ({ id, lemma, ko: `${lemma} 문장 ${id}`, en: `sentence ${id}`, lemmas: [lemma, ...others], voice: "Leda" });
const sentences = [
  sent("sa1", "삽", ["나", "책"]), sent("sa2", "삽", ["나", "물"]), sent("sa3", "삽", ["집", "가다"]),
  sent("sp1", "파다", ["나", "물"]), sent("sp2", "파다", ["집", "책"]), sent("sp3", "파다", ["먹다"]),
  sent("sg1", "고르다", ["나", "있다"]), sent("sg2", "고르다", ["책", "좋다"]), sent("sg3", "고르다", ["물"]),
  sent("ss1", "선택하다", ["나"]), sent("sn1", "사과", ["먹다"]), sent("sb1", "배", ["먹다"]),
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
  if (req.url === "/vocab-reset") { vocab.calls.length = 0; return res.end("{}"); }
  if (req.url === "/token") return res.end(JSON.stringify({ token: firebaseToken() }));
  res.statusCode = 404; res.end("{}");
});
const ctlPort = await freePort();
ctl.listen(ctlPort, "127.0.0.1");
console.log("READY " + JSON.stringify({ api: base, ctl: `http://127.0.0.1:${ctlPort}`, apiToken: TOKEN, token: firebaseToken() }));
