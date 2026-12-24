// Starts the GitHub Actions workflow that makes sentences (repository_dispatch). Needs the secret
// GITHUB_DISPATCH_TOKEN (fine-grained token, only this repo, Contents: read and write); without it nothing is sent.

import { getMeta, loadVocab, setMeta } from "./vocab.js";
import { loadDeck } from "./reads.js";
import { runSummary } from "./syncruns.js";

export const AUTO_THROTTLE_MS = 30 * 60_000;
const REPO = "alexknight0/korean-srs";

/** -> { dispatched: true } or { dispatched: false, reason: 'not configured' | 'already running' | 'throttled' | 'github refused', status? }.
 *  `force` (Run now) ignores the 30 minute throttle but never a run in progress. */
export async function maybeDispatch(env, { force = false } = {}) {
  if (!env.GITHUB_DISPATCH_TOKEN) return { dispatched: false, reason: "not configured" };
  const db = env.DB;
  if ((await runSummary(db)).running) return { dispatched: false, reason: "already running" };
  const now = Date.now();
  if (!force && now - Number(await getMeta(db, "sync_dispatch_at") ?? 0) < AUTO_THROTTLE_MS) return { dispatched: false, reason: "throttled" };
  let res;
  try {
    res = await fetch(`${env.GITHUB_API || "https://api.github.com"}/repos/${REPO}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "malmun-worker", "Content-Type": "application/json",
      },
      body: JSON.stringify({ event_type: "new-learning-words" }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.error("dispatch failed", err?.name);
    return { dispatched: false, reason: "github refused", status: 0 };
  }
  if (!res.ok) { console.error("dispatch refused", res.status); return { dispatched: false, reason: "github refused", status: res.status }; }
  await setMeta(db, "sync_dispatch_at", now).run();
  return { dispatched: true };
}

/** True when the vocab cache has a learning word (same filter as tools/sync-learning.mjs: no ':', at most 100 characters) that
 *  Malmun does not have yet. From the held copies (src/cache.js), not a scan of vocab_cache. */
export async function hasNewLearningWord(db) {
  const [vocab, deck] = await Promise.all([loadVocab(db), loadDeck(db)]);
  const have = new Set(deck.words.map((w) => w.lemma));
  for (const [lemma, r] of vocab) if (r.status === "learning" && !lemma.includes(":") && [...lemma].length <= 100 && !have.has(lemma)) return true;
  return false;
}

/** Automatic trigger (cron, a word set to learning). Never throws. */
export async function autoDispatch(env) {
  try {
    if (!env.GITHUB_DISPATCH_TOKEN || !(await hasNewLearningWord(env.DB))) return { dispatched: false, reason: "nothing new" };
    return await maybeDispatch(env);
  } catch (err) {
    console.error("auto dispatch failed", err);
    return { dispatched: false, reason: "error" };
  }
}
