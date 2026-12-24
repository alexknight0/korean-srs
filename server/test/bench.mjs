// Rows-read benchmark: starts the Worker (wrangler dev --local, D1_STATS=1), fills D1 with a production-sized fixture
// (about 1000 words, 2000 cards, 8000 sentences (4000 servable), 3800 vocab_cache rows, 3000 reviews), calls the main routes and prints the
// D1 rows read per request (header x-d1-rows-read, see src/d1stats.js). Usage: node test/bench.mjs [label]
// Nothing here reaches the real vocab API (VOCAB_API points at a dead local port and the cache is kept fresh).
import { spawn, execFileSync } from "node:child_process";
import { createServer as netServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "bench-token";
const freePort = () => new Promise((res) => { const s = netServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const state = mkdtempSync(join(tmpdir(), "korean-srs-bench-"));
const now = Date.now();
const N = 1000;

const sql = [];
const esc = (s) => `'${String(s).replace(/'/g, "''")}'`;
const lem = (i) => `단어${i}`;
for (let i = 0; i < N; i++) {
  const st = i < 150 ? "new" : "active";
  sql.push(`INSERT INTO words (lemma, english, origin, state, created_at, priority) VALUES (${esc(lem(i))}, ${esc("word " + i)}, NULL, '${st}', ${now - (N - i) * 60000}, 0);`);
  for (const kind of ["spelling", "listening"]) {
    const act = i >= 150;
    sql.push(`INSERT INTO cards (id, lemma, kind, state, due, stability, reps, first_review_at) VALUES (${esc(lem(i) + ":" + kind)}, ${esc(lem(i))}, '${kind}', ${act ? 2 : 0}, ${act ? now + ((i % 20) - 8) * 3600_000 : "NULL"}, ${act ? 5 : 0}, ${act ? 3 : 0}, ${act ? now - 5 * 86400_000 : "NULL"});`);
  }
  // 8 sentences a word: 4 active with audio (the last 2 of a second sense), 1 active without audio, 3 bad
  for (let k = 0; k < 8; k++) {
    const status = k >= 5 ? "bad" : "active";
    const audio = k >= 4 ? "NULL" : esc(`audio/${i}-${k}.mp3`);
    sql.push(`INSERT INTO sentences (id, lemma, ko, en, lemmas, extras, audio_key, status, created_at, sense) VALUES (${esc(`s${i}-${k}`)}, ${esc(lem(i))}, ${esc("문장 " + i + " " + k)}, ${esc("sentence")}, ${esc(JSON.stringify([lem(i), `단어${(i + 1) % 2800 + 1000}`, `단어${(i + 7) % 2800 + 1000}`]))}, '[]', ${audio}, '${status}', ${now}, ${k >= 2 ? "'second meaning'" : "'first meaning'"});`);
  }
}
for (let i = 0; i < 3800; i++) {
  const l = i < N ? lem(i) : `단어${i}`;
  sql.push(`INSERT INTO vocab_cache (lemma, status, via, updated_at) VALUES (${esc(l)}, ${i < N ? "'learning'" : "'known'"}, 'explicit', ${now});`);
}
for (let i = 0; i < 3000; i++) {
  const c = `${lem(150 + (i % 850))}:${i % 2 ? "spelling" : "listening"}`;
  sql.push(`INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('r${i}', ${esc(c)}, 'review', 3, ${now - Math.floor(i / 100) * 86400_000 - i * 1000}, ${now});`);
}
for (let i = 0; i < 2500; i++) sql.push(`INSERT INTO sentence_seen (lemma, sentence_id, cycle, at) VALUES (${esc(lem(150 + (i % 850)))}, ${esc(`s${150 + (i % 850)}-${i % 4}`)}, 1, ${now - i * 1000});`);
// an 8-word sentence for the blame answer below (7 known words without cards plus the target)
sql.push(`INSERT INTO sentences (id, lemma, ko, en, lemmas, extras, audio_key, status, created_at) VALUES ('bench8', ${esc(lem(200))}, '여덟 단어 문장', 'eight words', ${esc(JSON.stringify([lem(200), ...Array.from({ length: 7 }, (_, k) => `단어${1100 + k}`)]))}, '[]', 'audio/b8.mp3', 'active', ${now});`);
sql.push(`INSERT INTO sync_runs (id, source, state, started_at, updated_at, finished_at, planned, done) VALUES ('run1', 'cloud', 'done', ${now - 3600_000}, ${now - 3000_000}, ${now - 3000_000}, 20, 20);`);
for (let i = 0; i < 20; i++) sql.push(`INSERT INTO sync_words (lemma, run_id, stage, n, total, updated_at) VALUES (${esc(lem(i))}, 'run1', 'done', 5, 5, ${now});`);
// the vocab cache counts as just refreshed, for a long time, so no request reaches the (absent) vocab API
sql.push(`INSERT OR REPLACE INTO meta (key, value) VALUES ('vocab_fetched_at', '${now + 6 * 3600_000}'), ('vocab_cursor', '1'), ('vocab_rules', '1');`);
writeFileSync(join(state, "seed.sql"), sql.join("\n"));

execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "korean-srs", "--local", "--persist-to", state], { cwd: root, stdio: "pipe" });
execFileSync("npx", ["wrangler", "d1", "execute", "korean-srs", "--local", "--persist-to", state, "--file", join(state, "seed.sql")], { cwd: root, stdio: "pipe", maxBuffer: 1 << 28 });

const port = await freePort();
const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state,
  "--var", `API_TOKEN:${TOKEN}`, "--var", "VOCAB_API_TOKEN:x", "--var", "VOCAB_API:http://127.0.0.1:9", "--var", "VOCAB_WRITE:off", "--var", "VOCAB_VIA:fetch", "--var", "D1_STATS:1"],
{ cwd: root, stdio: "ignore", detached: true });
const base = `http://127.0.0.1:${port}`;
const stop = () => { try { process.kill(-dev.pid, "SIGKILL"); } catch { /* gone */ } rmSync(state, { recursive: true, force: true }); };
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* not yet */ }
    if (i > 120) throw new Error("Worker did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
  const call = async (method, path, body, extra = {}) => {
    const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
    await res.arrayBuffer();
    return { status: res.status, read: Number(res.headers.get("x-d1-rows-read")), written: Number(res.headers.get("x-d1-rows-written")), queries: Number(res.headers.get("x-d1-queries")) };
  };
  const label = process.argv[2] ?? "run";
  const routes = [["GET", "/sync/batch"], ["GET", "/overview"], ["GET", "/words"], ["GET", "/stats"], ["GET", "/admin/pool"], ["GET", "/admin/vocab-snapshot"]];
  const out = {};
  for (const [m, p] of routes) {
    await call(m, p); // (the first call fills any cache)
    const r = await call(m, p);
    out[p] = r;
    console.log(`${label}  ${m} ${p}  status ${r.status}  rows read ${r.read}  written ${r.written}  queries ${r.queries}`);
  }
  // a review answer, then the batch again (the caches that a review invalidates are read again)
  const batch = await (await fetch(`${base}/sync/batch?limit=5`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const c = batch.cards[0];
  const rv = await call("POST", "/sync/reviews", { events: [{ id: `b${Date.now()}`, cardId: c.id, at: Date.now(), rating: 3 }] });
  console.log(`${label}  POST /sync/reviews  status ${rv.status}  rows read ${rv.read}  written ${rv.written}  queries ${rv.queries}`);
  // a listening Again of an 8-word sentence: evidence (about 8 rows read), blame, evidence rows written (the step-1 numbers of the blame build)
  const ba = await call("POST", "/sync/reviews", { events: [{ id: `ba${Date.now()}`, cardId: `${lem(200)}:listening`, at: Date.now(), rating: 1, sentenceId: "bench8" }] });
  console.log(`${label}  POST /sync/reviews (listening Again, 8-word sentence, blame)  status ${ba.status}  rows read ${ba.read}  written ${ba.written}  queries ${ba.queries}`);
  const bg = await call("POST", "/sync/reviews", { events: [{ id: `bg${Date.now()}`, cardId: `${lem(200)}:listening`, at: Date.now() + 1, rating: 3, sentenceId: "bench8" }] });
  console.log(`${label}  POST /sync/reviews (listening Good, 8-word sentence, blame)  status ${bg.status}  rows read ${bg.read}  written ${bg.written}  queries ${bg.queries}`);
  const after = await call("GET", "/sync/batch");
  console.log(`${label}  GET /sync/batch (after a review)  rows read ${after.read}`);
  const chat = await call("POST", "/chat", { sentence: "s0-0", whole: true, messages: [] });
  console.log(`${label}  POST /chat  status ${chat.status}  rows read ${chat.read}`);
  // a new isolate (copies dropped: starts from the stored snapshots, if this build has them; x-d1-cold is ignored otherwise)
  for (const [m, p] of routes) {
    const r = await call(m, p, undefined, { "x-d1-cold": "1" });
    console.log(`${label}  ${m} ${p} (new isolate)  rows read ${r.read}  written ${r.written}`);
  }
  // a sentence uploaded with audio (what a cloud run does), then the Words page poll
  await call("POST", "/admin/sentences", { sentences: [{ id: "bench-new", lemma: lem(5), ko: "새 문장", en: "new", lemmas: [lem(5)], voice: "Leda" }] });
  const w = await call("GET", "/words");
  console.log(`${label}  GET /words (after a new sentence)  rows read ${w.read}`);
} finally { stop(); }
