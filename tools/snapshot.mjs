// The body sync-learning sends to POST /admin/words. `snapshot_at` is the time of the vocab snapshot the words came
// from (/admin/vocab-snapshot `now`): the Worker skips a word deleted in Malmun at or after that time, so a run that
// read the vocab API before a delete cannot add the word back. A snapshot taken after a real re-add is newer than the
// delete, so the word is accepted.
export const wordsBody = (words, snap) => JSON.stringify({ words, ...(Number.isInteger(snap?.now) ? { snapshot_at: snap.now } : {}) });

/** "(3 skipped: deleted since the snapshot)" for a log line; counts only (the repo's logs are public). */
export const skippedNote = (res) => (res?.skipped > 0 ? ` (${res.skipped} skipped: deleted since the snapshot)` : '');
