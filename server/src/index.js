// Malmun (korean-srs) server: the review log, scheduling, sentence serving and the link to Alex's
// vocab API. Free tier only. See ../../shared/api-contract.md for every route.

import { AuthError, DEVICE_PREFIX, authenticate, sha256Hex } from "./auth.js";
import { HttpError, corsHeaders, decodeLemma, json, readJson } from "./http.js";
import { getSettings, putSettings } from "./settings.js";
import { checkShape, checkWords } from "./sentences.js";
import {
  addExtraNew, buildBatch, markBad, moveToFront, wordsPage, poolForGenerator, stats, submitEvents, suspendWord, unsuspendWord, upsertWords,
  overview, sentenceWords, setSpellingOff, saveSplitFix,
} from "./store.js";
import { WORD_STATUSES, flushOutbox, learnVariant, loadVocab, priorityDefaults, refreshCache, setWordPriority, setWordState } from "./vocab.js";
import { wordInfo } from "./wordinfo.js";
import { hashString } from "./hints.js";
import { customSense } from "./words.js";
import { createRun, patchRun, putWords } from "./syncruns.js";
import { TOMBSTONE_KEEP_MS, deleteInfo, deleteWord, tombstonedWithoutWord, tombstones } from "./delete.js";
import { autoDispatch, maybeDispatch } from "./dispatch.js";
import { withStats } from "./d1stats.js";
import { pruneLogs } from "./cache.js";
import { chatContents, chatResponse, checkChatBody } from "./chat.js";
import { D1_LIMIT_MESSAGE, d1ResetAt, isD1Limit } from "./failures.js";
export { GeminiRelay } from "./chat.js";

async function handle(request, env, cors) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const url = new URL(request.url);
  if (url.pathname === "/health") return json({ ok: true }, 200, cors);
  const identity = await authenticate(request, env);
  return await route(request, env, url, cors, identity);
}

export default {
  async fetch(request, rawEnv) {
    const cors = corsHeaders(request);
    const { env, done } = withStats(rawEnv, request);
    try {
      return done(await handle(request, env, cors));
    } catch (err) {
      if (err instanceof HttpError || err instanceof AuthError) return done(json({ error: err.message }, err.status, cors));
      console.error(err);
      // D1's daily allowance used up: say so (code d1_limit, and when it resets) instead of a bare "server error".
      if (isD1Limit(err)) return done(json({ error: D1_LIMIT_MESSAGE, code: "d1_limit", resets_at: d1ResetAt() }, 503, cors));
      return done(json({ error: "server error" }, 500, cors));
    }
  },

  // Every 30 minutes: refresh the vocab cache and retry pending status writes.
  async scheduled(event, env) {
    await refreshCache(env, { force: true });
    await flushOutbox(env);
    await autoDispatch(env); // a new learning word starts the cloud sentence run (once per 30 min; no-op without the token)
    try {
      await env.DB.prepare("DELETE FROM deleted_words WHERE deleted_at < ?1").bind(Date.now() - TOMBSTONE_KEEP_MS).run();
    } catch (err) { console.error("tombstone prune failed", err); }
    try { await pruneLogs(env.DB); } catch (err) { console.error("change log prune failed", err); }
  },
};

// A device token (the Android app) reaches only what studying needs.
const DEVICE_ROUTES = [
  ["GET", /^\/sync\/batch$/], ["POST", /^\/sync\/reviews$/], ["POST", /^\/cards\/extra-new$/], ["GET", /^\/stats$/], ["GET", /^\/overview$/],
  ["GET", /^\/settings$/], ["PUT", /^\/settings$/], ["GET", /^\/audio\/[^/]+$/], ["POST", /^\/sentences\/[^/]+\/bad$/],
  ["POST", /^\/words\/[^/]+\/(suspend|unsuspend|known)$/], ["POST", /^\/words\/[^/]+\/spelling$/], ["POST", /^\/split-fixes$/], ["POST", /^\/words\/[^/]+\/state$/], ["PUT", /^\/words\/[^/]+\/priority$/], ["DELETE", /^\/words\/[^/]+\/priority$/], ["GET", /^\/priority-default$/], ["POST", /^\/priority-defaults$/], ["GET", /^\/words$/], ["DELETE", /^\/words\/[^/]+$/], ["GET", /^\/words\/[^/]+\/delete-info$/], ["GET", /^\/words\/[^/]+\/info$/], ["POST", /^\/words\/[^/]+\/variants$/], ["POST", /^\/words\/[^/]+\/front$/], ["POST", /^\/chat$/], ["POST", /^\/sync\/run$/], ["POST", /^\/sentences\/words$/],
];

const validPriority = (n) => Number.isInteger(n) && n >= 1 && n <= 10;

function requireToken(identity) {
  if (identity.kind !== "token") throw new HttpError(403, "admin calls need the API token");
}
function requireUser(identity) {
  if (identity.kind === "device") throw new HttpError(403, "a device token cannot do this");
}

async function route(request, env, url, cors, identity) {
  const { pathname } = url;
  const method = request.method;
  const db = env.DB;

  if (identity.kind === "device" && !DEVICE_ROUTES.some(([m, re]) => m === method && re.test(pathname))) {
    throw new HttpError(403, "a device token cannot do this");
  }

  if (pathname === "/sync/batch" && method === "GET") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 30, 1), 200);
    const kind = url.searchParams.get("kind");
    if (kind !== null && kind !== "spelling" && kind !== "listening") throw new HttpError(400, "kind must be spelling or listening");
    return json(await buildBatch(env, await getSettings(db), limit, kind), 200, cors);
  }

  if (pathname === "/sync/reviews" && method === "POST") {
    const body = await readJson(request);
    const device = identity.kind === "device" ? identity.id : String(body.device ?? "").slice(0, 40) || null;
    return json(await submitEvents(env, body.events, device, await getSettings(db)), 200, cors);
  }

  if (pathname === "/cards/extra-new" && method === "POST") {
    const settings = await getSettings(db);
    const body = await readJson(request);
    const n = body.n ?? settings.extra_new_step;
    if (!Number.isInteger(n) || n < 1 || n > 200) throw new HttpError(400, "n must be a whole number from 1 to 200");
    return json(await addExtraNew(db, n, settings), 200, cors);
  }

  if (pathname === "/sentences/words" && method === "POST") {
    const body = await readJson(request);
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length > 300 || ids.some((i) => typeof i !== "string" || i.length > 100)) throw new HttpError(400, "ids must be a list of up to 300 sentence ids");
    return json({ sentences: await sentenceWords(env, ids) }, 200, cors);
  }

  if (pathname === "/split-fixes" && method === "POST") {
    const body = await readJson(request);
    if (body.segs !== null && body.segs !== undefined && !Array.isArray(body.segs)) throw new HttpError(400, "segs must be a list or null");
    return json(await saveSplitFix(env, { sentenceId: body.sentenceId, segs: body.segs ?? null, at: body.at ?? null, chunk: body.chunk ?? null }), 200, cors);
  }

  if (pathname === "/sync/run" && method === "POST") {
    const r = await maybeDispatch(env, { force: true });
    if (r.dispatched) return json({ dispatched: true }, 200, cors);
    if (r.reason === "not configured") throw new HttpError(503, "dispatch not configured");
    if (r.reason === "already running") throw new HttpError(409, "already running");
    throw new HttpError(502, `GitHub refused the dispatch${r.status ? ` (${r.status})` : ""}`);
  }

  if (pathname === "/words" && method === "GET") return json(await wordsPage(env, await getSettings(db)), 200, cors);

  let m;
  if ((m = pathname.match(/^\/sentences\/([^/]+)\/bad$/)) && method === "POST") {
    return json(await markBad(db, decodeURIComponent(m[1])), 200, cors);
  }

  // What the word popup shows for a word, by lemma (a variant key works too). Always 200: found=false when nothing is known.
  if ((m = pathname.match(/^\/words\/([^/]+)\/info$/)) && method === "GET") {
    const lemma = decodeLemma(m[1]);
    if (lemma.length > 60) throw new HttpError(400, "bad lemma");
    return json(await wordInfo(env, lemma), 200, cors);
  }

  // "I want to learn this meaning": makes the variant <base>#<sense> in the vocab API (see learnVariant). Body {gloss, detail?, pos?, priority?, at?}.
  if ((m = pathname.match(/^\/words\/([^/]+)\/variants$/)) && method === "POST") {
    const base = decodeLemma(m[1]);
    if (base.length > 60 || base.includes("#")) throw new HttpError(400, "bad word");
    const body = await readJson(request);
    const text = (v, max, name, required = false) => {
      if (v === undefined || v === null) { if (required) throw new HttpError(400, `${name} is required`); return null; }
      const t = typeof v === "string" ? v.normalize("NFC").trim() : "";
      if ((required && !t) || t.length > max || (typeof v !== "string")) throw new HttpError(400, `${name} must be text of 1-${max} characters`);
      return t || null;
    };
    const gloss = text(body.gloss, 120, "gloss", true), detail = text(body.detail, 300, "detail"), pos = text(body.pos, 20, "pos");
    if (body.priority !== undefined && body.priority !== null && !validPriority(body.priority)) throw new HttpError(400, "priority must be a whole number from 1 to 10");
    if (body.at !== undefined && !(Number.isInteger(body.at) && body.at > 0)) throw new HttpError(400, "at must be a time in ms");
    // Like /state: a deleted word (or meaning) comes back only through a change made after the delete.
    const key = `${base}#${customSense(gloss)}`;
    const gone = await tombstones(db, [base, key]);
    const goneAt = Math.max(0, ...gone.values());
    if (gone.size && !(body.at > goneAt)) throw new HttpError(404, "no such word");
    const result = await learnVariant(env, base, { gloss, detail, pos, priority: body.priority ?? null }, HttpError, body.at === undefined ? null : Math.min(body.at, Date.now()));
    if (gone.size && result.applied) await db.batch([...gone.keys()].map((l) => db.prepare("DELETE FROM deleted_words WHERE lemma = ?1").bind(l)));
    if (result.applied) await autoDispatch(env); // (never throws)
    return json(result, 200, cors);
  }

  if ((m = pathname.match(/^\/words\/([^/]+)\/delete-info$/)) && method === "GET") {
    return json(await deleteInfo(env, decodeLemma(m[1])), 200, cors);
  }

  if ((m = pathname.match(/^\/words\/([^/]+)$/)) && method === "DELETE") {
    return json(await deleteWord(env, decodeLemma(m[1])), 200, cors);
  }

  if ((m = pathname.match(/^\/words\/([^/]+)\/front$/)) && method === "POST") {
    return json(await moveToFront(db, decodeLemma(m[1])), 200, cors);
  }

  if ((m = pathname.match(/^\/words\/([^/]+)\/spelling$/)) && method === "POST") {
    const body = await readJson(request);
    if (typeof body.off !== "boolean") throw new HttpError(400, "off must be true or false");
    return json(await setSpellingOff(env, decodeLemma(m[1]), body.off), 200, cors);
  }
  if ((m = pathname.match(/^\/words\/([^/]+)\/(suspend|unsuspend|known)$/)) && method === "POST") {
    const lemma = decodeLemma(m[1]);
    return json(m[2] === "unsuspend" ? await unsuspendWord(env, lemma) : await suspendWord(env, lemma, m[2] === "known" ? "known" : "ignored"), 200, cors);
  }

  if ((m = pathname.match(/^\/words\/([^/]+)\/state$/)) && method === "POST") {
    const lemma = decodeLemma(m[1]);
    if (lemma.length > 60) throw new HttpError(400, "bad lemma");
    const body = await readJson(request);
    if (!WORD_STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${WORD_STATUSES.join(", ")}`);
    // `at` = when the user made the change (clients queue it offline). A word deleted since then, or a change that names no
    // time, cannot bring a deleted word back: 404, which clients drop from their queue. A newer `at` is a real re-add.
    if (body.at !== undefined && !(Number.isInteger(body.at) && body.at > 0)) throw new HttpError(400, "at must be a time in ms");
    const goneAt = (await tombstones(db, [lemma])).get(lemma);
    if (goneAt !== undefined && !(body.at > goneAt)) throw new HttpError(404, "no such word");
    // `priority` (1..10, optional, only for learning): the user's choice, passed to the vocab API in the same write; without it the API fills its default.
    if (body.priority !== undefined && body.priority !== null && (body.status !== "learning" || !validPriority(body.priority))) throw new HttpError(400, "priority must be a whole number from 1 to 10 and goes with status learning");
    const result = await setWordState(env, lemma, body.status, HttpError, body.at === undefined ? null : Math.min(body.at, Date.now()), body.priority ?? null);
    if (goneAt !== undefined && result.applied) await db.prepare("DELETE FROM deleted_words WHERE lemma = ?1").bind(lemma).run();
    if (body.status === "learning" && result.applied) await autoDispatch(env); // (never throws)
    return json(result, 200, cors);
  }

  // A learning word's priority (the vocab API keeps it): PUT {priority: 1..10, at?} sets it (source user), DELETE resets it to the automatic default.
  if ((m = pathname.match(/^\/words\/([^/]+)\/priority$/)) && (method === "PUT" || method === "DELETE")) {
    const lemma = decodeLemma(m[1]);
    if (lemma.length > 60) throw new HttpError(400, "bad lemma");
    const body = method === "PUT" ? await readJson(request) : Number(request.headers.get("Content-Length")) > 0 ? await readJson(request) : {};
    if (method === "PUT" && !validPriority(body.priority)) throw new HttpError(400, "priority must be a whole number from 1 to 10");
    if (body.at !== undefined && !(Number.isInteger(body.at) && body.at > 0)) throw new HttpError(400, "at must be a time in ms");
    if ((await tombstones(db, [lemma])).has(lemma)) throw new HttpError(404, "no such word"); // (a deleted word is not brought back by a priority edit)
    return json(await setWordPriority(env, lemma, method === "PUT" ? body.priority : null, HttpError, body.at === undefined ? null : Math.min(body.at, Date.now())), 200, cors);
  }
  // The vocab API's default priorities, passed through (404 when it has no priorities: clients then hide the control).
  if (pathname === "/priority-default" && method === "GET") {
    const lemma = url.searchParams.get("lemma");
    if (!lemma || lemma.length > 100) throw new HttpError(400, "lemma is required");
    return json(await priorityDefaults(env, HttpError, { lemma }), 200, cors);
  }
  if (pathname === "/priority-defaults" && method === "POST") {
    const body = await readJson(request);
    if (!Array.isArray(body.lemmas) || !body.lemmas.length || body.lemmas.length > 200 || body.lemmas.some((l) => typeof l !== "string" || !l || l.length > 100)) throw new HttpError(400, "lemmas must be a list of 1-200 words");
    return json(await priorityDefaults(env, HttpError, { lemmas: body.lemmas }), 200, cors);
  }

  if (pathname === "/chat" && method === "POST") {
    return chatResponse(env, await chatContents(env, checkChatBody(await readJson(request, 200_000))), cors);
  }

  if ((m = pathname.match(/^\/audio\/([^/]+)$/)) && method === "GET") {
    return await serveAudio(request, env, decodeURIComponent(m[1]), cors);
  }

  if (pathname === "/settings" && (method === "GET" || method === "PUT")) {
    return json({ settings: method === "PUT" ? await putSettings(db, await readJson(request), HttpError) : await getSettings(db) }, 200, cors);
  }

  if (pathname === "/stats" && method === "GET") return json(await stats(env, await getSettings(db)), 200, cors);
  if (pathname === "/overview" && method === "GET") return json(await overview(env, await getSettings(db)), 200, cors);

  // ----- devices (sign-in or API token only) -----
  if (pathname === "/devices" && method === "POST") {
    requireUser(identity);
    const body = Number(request.headers.get("Content-Length")) > 0 ? await readJson(request) : {};
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = DEVICE_PREFIX + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const id = crypto.randomUUID();
    const label = typeof body.label === "string" ? body.label.slice(0, 60) : null;
    await db.prepare("INSERT INTO devices (id, token_hash, label, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(id, await sha256Hex(token), label, Date.now()).run();
    return json({ id, label, token }, 200, cors); // the only time the token is shown
  }
  if (pathname === "/devices" && method === "GET") {
    requireUser(identity);
    const { results } = await db.prepare("SELECT id, label, created_at, revoked_at FROM devices ORDER BY created_at").all();
    return json({ devices: results }, 200, cors);
  }
  if ((m = pathname.match(/^\/devices\/([^/]+)$/)) && method === "DELETE") {
    requireUser(identity);
    const r = await db.prepare("UPDATE devices SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL").bind(m[1], Date.now()).run();
    if (!r.meta.changes) throw new HttpError(404, "no such device");
    return json({ id: m[1], revoked: true }, 200, cors);
  }

  // ----- admin (API token only: the generator and import scripts) -----
  if (pathname.startsWith("/admin/")) {
    requireToken(identity);
    if (pathname === "/admin/words" && method === "POST") {
      const body = await readJson(request);
      return json(await upsertWords(db, body.words, body.snapshot_at ?? null), 200, cors);
    }
    if (pathname === "/admin/sentences" && method === "GET") {
      // missing=words: sentences without word data; missing=all (with after=<last id> to page): every active sentence, to redo them.
      const missing = url.searchParams.get("missing");
      if (missing !== "words" && missing !== "all") throw new HttpError(400, "missing must be words or all");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
      const after = url.searchParams.get("after") ?? "";
      const { results } = await db.prepare(`SELECT id, lemma, ko, lemmas, extras FROM sentences WHERE ${missing === "words" ? "words IS NULL AND" : ""} status = 'active' AND id > ?2 ORDER BY id LIMIT ?1`).bind(limit, after).all();
      return json({ sentences: results.map((r) => ({ ...r, lemmas: JSON.parse(r.lemmas), extras: JSON.parse(r.extras) })) }, 200, cors);
    }
    if (pathname === "/admin/sentence-words" && method === "POST") {
      return json(await setSentenceWords(db, (await readJson(request, 2_000_000)).items), 200, cors);
    }
    if (pathname === "/admin/sentences" && method === "POST") {
      const body = await readJson(request, 5_000_000);
      return json(await addSentences(db, body.sentences), 200, cors);
    }
    if ((m = pathname.match(/^\/admin\/audio\/([^/]+)$/)) && method === "PUT") {
      return json(await putAudio(request, env, decodeURIComponent(m[1])), 200, cors);
    }
    if ((m = pathname.match(/^\/admin\/audio-trimmed\/([^/]+)$/)) && method === "PUT") {
      return json(await replaceAudioKeepingOriginal(request, env, decodeURIComponent(m[1])), 200, cors);
    }
    if (pathname === "/admin/pool" && method === "GET") {
      await refreshCache(env);
      return json(await poolForGenerator(env, await getSettings(db)), 200, cors);
    }
    if (pathname === "/admin/vocab-snapshot" && method === "GET") {
      await refreshCache(env);
      const vocab = await loadVocab(db);
      // Variants (via 'variant') are not words: they come separately, as the list the vocab API last gave.
      const by = (s) => [...vocab].filter(([, r]) => r.status === s && r.via !== "variant").map(([l]) => l);
      const { results: variants } = await db.prepare("SELECT key, base, sense, gloss, detail, pos, custom, status FROM variant_cache ORDER BY key").all();
      const priorities = Object.fromEntries([...vocab].filter(([, r]) => r.status === "learning" && r.via !== "variant" && r.priority !== null).map(([l, r]) => [l, r.priority]));
      return json({ known: by("known"), learning: by("learning"), priorities, ignored: by("ignored"), variants: variants.map((v) => ({ ...v, custom: !!v.custom })), now: Date.now() }, 200, cors);
    }
    if (pathname === "/admin/sync/runs" && method === "POST") return json(await createRun(db, await readJson(request)), 200, cors);
    if ((m = pathname.match(/^\/admin\/sync\/runs\/([^/]+)$/)) && method === "POST") return json(await patchRun(db, decodeURIComponent(m[1]), await readJson(request)), 200, cors);
    if (pathname === "/admin/sync/words" && method === "POST") return json(await putWords(db, await readJson(request, 200_000)), 200, cors);
    if (pathname === "/admin/outbox" && method === "GET") {
      const { results } = await db.prepare("SELECT id, lemma, status, reason, force, created_at, sent_at, dry, error FROM status_outbox ORDER BY id DESC LIMIT 200").all();
      return json({ outbox: results }, 200, cors);
    }
    if (pathname === "/admin/vocab-refresh" && method === "POST") {
      return json(await refreshCache(env, { force: true }), 200, cors);
    }
  }

  throw new HttpError(404, "not found");
}

/** items: [{id, words}] - bulk set the word data of existing sentences. */
async function setSentenceWords(db, items) {
  if (!Array.isArray(items) || !items.length || items.length > 200) throw new HttpError(400, "items must be a list of 1-200");
  const stmts = [];
  for (const it of items) {
    if (!it || typeof it.id !== "string") throw new HttpError(400, "each item needs an id");
    const row = await db.prepare("SELECT ko FROM sentences WHERE id = ?1").bind(it.id).first();
    if (!row) throw new HttpError(404, `no such sentence ${it.id}`);
    const err = checkWords(it.words, row.ko);
    if (err) throw new HttpError(400, `${it.id}: ${err}`);
    stmts.push(db.prepare("UPDATE sentences SET words = ?2 WHERE id = ?1").bind(it.id, JSON.stringify(it.words)));
  }
  await db.batch(stmts);
  return { updated: stmts.length };
}

async function addSentences(db, list) {
  if (!Array.isArray(list) || !list.length || list.length > 200) throw new HttpError(400, "sentences must be a list of 1-200");
  const now = Date.now();
  const stmts = [];
  const ids = [];
  // Sentences of a deleted word (tombstone and no words row) are not stored: a run that began before the delete must not bring them back.
  const gone = await tombstonedWithoutWord(db, list.map((s) => s?.lemma).filter((l) => typeof l === "string"));
  let skipped = 0;
  for (const s of list) {
    const err = checkShape(s);
    if (err) throw new HttpError(400, err);
    if (gone.has(s.lemma)) { skipped++; continue; }
    const id = typeof s.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(s.id) ? s.id : `s${hashString(s.lemma + s.ko).toString(36)}${hashString(s.ko + s.lemma).toString(36)}`;
    ids.push(id);
    stmts.push(db.prepare(`INSERT INTO sentences (id, lemma, ko, en, lemmas, extras, voice, created_at, words, sense) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT (id) DO UPDATE SET ko = excluded.ko, en = excluded.en, lemmas = excluded.lemmas, extras = excluded.extras, voice = excluded.voice,
        words = excluded.words, sense = excluded.sense`)
      .bind(id, s.lemma, s.ko, s.en, JSON.stringify(s.lemmas), JSON.stringify(s.extras ?? []), s.voice ?? null, now, s.words ? JSON.stringify(s.words) : null, s.sense ?? null));
  }
  if (stmts.length) await db.batch(stmts);
  return { stored: ids.length, ids, skipped };
}

async function putAudio(request, env, id) {
  const s = await env.DB.prepare("SELECT id FROM sentences WHERE id = ?1").bind(id).first();
  if (!s) throw new HttpError(404, "no such sentence");
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > 5_000_000) throw new HttpError(400, "audio must be 1 byte to 5 MB");
  const key = `audio/${id}.mp3`;
  await env.AUDIO.put(key, body, { httpMetadata: { contentType: "audio/mpeg" } });
  await env.DB.prepare("UPDATE sentences SET audio_key = ?2 WHERE id = ?1").bind(id, key).run();
  return { id, key, bytes: body.byteLength };
}

// Replaces a sentence's stored audio (tools/trim-audio.mjs cutting its silence) after keeping the audio it had as
// audio-orig/<id>-<first 8 of its etag>.mp3: never overwritten (the name is the content), so the very first original
// survives any number of replacements, and a retry of the same replacement stores nothing new. Nothing serves audio-orig/.
async function replaceAudioKeepingOriginal(request, env, id) {
  const s = await env.DB.prepare("SELECT audio_key FROM sentences WHERE id = ?1").bind(id).first();
  if (!s?.audio_key) throw new HttpError(404, "no audio to replace");
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > 5_000_000) throw new HttpError(400, "audio must be 1 byte to 5 MB");
  const old = await env.AUDIO.get(s.audio_key);
  if (!old) throw new HttpError(404, "no audio to replace");
  const backup = `audio-orig/${id}-${old.etag.replace(/[^0-9a-f]/gi, "").slice(0, 8)}.mp3`;
  if (!(await env.AUDIO.head(backup))) await env.AUDIO.put(backup, old.body, { httpMetadata: { contentType: "audio/mpeg" } });
  await env.AUDIO.put(s.audio_key, body, { httpMetadata: { contentType: "audio/mpeg" } });
  return { id, key: s.audio_key, backup, bytes: body.byteLength };
}

// Audio from R2 with Range support (the phone seeks and replays).
async function serveAudio(request, env, id, cors) {
  const s = await env.DB.prepare("SELECT audio_key FROM sentences WHERE id = ?1").bind(id).first();
  if (!s?.audio_key) throw new HttpError(404, "no audio");
  const base = { ...cors, "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400" };
  const range = request.headers.get("Range");
  const rm = range && range.match(/^bytes=(\d*)-(\d*)$/);
  if (rm && (rm[1] || rm[2])) {
    const head = await env.AUDIO.head(s.audio_key);
    if (!head) throw new HttpError(404, "no audio");
    const size = head.size;
    let start, end;
    if (!rm[1]) { start = Math.max(0, size - Number(rm[2])); end = size - 1; }
    else { start = Number(rm[1]); end = rm[2] ? Math.min(Number(rm[2]), size - 1) : size - 1; }
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } });
    const obj = await env.AUDIO.get(s.audio_key, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, { status: 206, headers: { ...base, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  const obj = await env.AUDIO.get(s.audio_key);
  if (!obj) throw new HttpError(404, "no audio");
  return new Response(obj.body, { status: 200, headers: { ...base, "Content-Length": String(obj.size) } });
}
