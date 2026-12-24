// Per-isolate copies of the big, rarely changing reads (the vocab cache, the sentences, the words and cards), so a request
// costs one 1-row read of a version in `meta` instead of thousands of rows (D1's free plan: 5M rows read a day).
// The version rows (ver_vocab, ver_sentences, ver_deck) are replaced by triggers on every change of the tables a copy is
// made from (migration 0008), whichever code or script wrote it; an isolate keeps its copy only while the stored version
// is the one it loaded under. The version is read BEFORE the data: a change in between only makes the copy look stale
// (it is loaded again next time), never fresh.
// Callers get the shared copy and must not change it.

const copies = new Map(); // name -> { ver, value }

async function versionOf(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first())?.value ?? null;
}

/** The copy `name`, loaded with `load()` unless this isolate holds one made under the current value of meta row `verKey`.
 *  A missing version row (no migration yet) means no caching. */
export async function cached(db, name, verKey, load) {
  const ver = await versionOf(db, verKey);
  if (ver === null) return await load();
  const have = copies.get(name);
  if (have && have.ver === ver) return have.value;
  const value = await load(); // (no sharing of a load between requests: a Worker request must not await another request's I/O)
  copies.set(name, { ver, value });
  return value;
}

/** For tests of the cache itself. */
export const dropCopies = () => copies.clear();
