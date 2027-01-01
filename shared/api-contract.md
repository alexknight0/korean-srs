# Malmun server API contract

Base URL: `https://korean-srs.alexknight0.workers.dev`. Everything is JSON unless noted. Errors are
`{"error": "message"}` with status 400 (bad input), 401 (no/bad/revoked token, expired sign-in), 403 (wrong account
or route not allowed for this token), 404, 413, 500. CORS allows `https://alexknight0.github.io` and `http://localhost:*`.
All times are milliseconds since the epoch (UTC). `GET /health` needs no sign-in and answers `{"ok":true}`.

## Authentication

Send `Authorization: Bearer <token>` on everything except `/health`. Three kinds of token:

| Token | Used by | Routes |
| --- | --- | --- |
| Firebase ID token (project `dual-subs-2b0407`, email `octopus0246@gmail.com`, verified) | the website | everything except `/admin/*` |
| Device token `mlm_...` | the Android app | only the routes marked **device** below |
| `API_TOKEN` secret | scripts (generator, import) | everything including `/admin/*` |

A device token is made by `POST /devices` from the website, shown once, stored hashed, revocable (`DELETE /devices/:id`).

## Ids

* Card id: `<lemma>:spelling` or `<lemma>:listening` (split at the **last** colon; lemmas never contain `:`).
* Variant key (word senses): a variant is one specific meaning of a word, studied as a separate word. Its Malmun key is `<base lemma>#<sense>` (e.g. `사과#kr15830.1`; `sense` = `^[a-z0-9._-]{1,40}$`, the id the vocab API stores it under). The key is used everywhere a lemma is: `words.lemma`, card ids (`사과#kr15830.1:spelling`, still split at the last colon), sentence `lemma`, route `:lemma` (URL-encode the `#`), `GET /words` rows, `status_outbox`. Ordinary lemmas never contain `#` or `:`. The real Korean word of a key is the part before `#` (type-in answer, dictionary link, Kiwi target).
* Event id: a client UUID, 1-80 chars of `A-Za-z0-9._:-` (no `~`). Submitting the same id twice changes nothing.
* Sentence id: string made by the generator (`^[A-Za-z0-9_-]{1,80}$`).

## Review events and sync

### `GET /sync/batch?limit=30&device=<label>&kind=<spelling|listening>` (device)
`kind` is optional. With it the batch holds only that kind of card (400 for any other value) and a word's sibling card is **not** buried, since the other kind is not being studied; without it both kinds are served with sibling burying.

The cards to study now, in order: learning (due within 20 min, learn-ahead), review (due before the app day ends),
then new cards up to the day's limit. `limit` 1-200 (default 30). Words whose spelling card was reviewed today have
their listening card buried; a new word starts with spelling, listening opens once spelling is introduced; listening
cards without a servable sentence are skipped (counted in `needs_sentences`). New cards: words already started first, then by `words.priority` (highest first, set by `POST /words/:lemma/front`), then creation time, then lemma.

```json
{
  "now": 1797675815921,
  "day": "2026-12-19",
  "settings": { "learning_steps": ["1m","10m"], "new_per_day": 10, "extra_new_step": 10, "desired_retention": 0.9,
    "known_threshold": 21, "revert_threshold": 14, "day_start_hour": 4, "timezone": "Australia/Brisbane",
    "slow_replay_rate": 0.7, "partial_hints": true },
  "counts": { "learning": 2, "review": 7, "new_available": 4, "new_left": 8, "new_limit": 10,
    "introduced_today": 2, "extra_new_today": 0, "needs_sentences": 1 },
  "cards": [
    { "id": "삽:spelling", "lemma": "삽", "kind": "spelling", "state": 0, "due": null, "stability": 0, "reps": 0, "lapses": 0,
      "isNew": true, "english": "shovel", "origin": null,
      "preview": { "good": { "due": 1797676415921, "state": 1, "stability": 2.3 }, "again": { "due": 1797675875921, "state": 1, "stability": 0.2 } },
      "prompt": { "english": "shovel", "ko": "삽", "origin": null, "hint": { "pattern": "_ 삽 _", "shown": [1] } } },
    { "id": "삽:listening", "lemma": "삽", "kind": "listening", "state": 2, "due": 1797600000000, "stability": 9.4, "reps": 3, "lapses": 0,
      "isNew": false, "english": "shovel", "origin": null,
      "preview": { "good": { "due": 1799000000000, "state": 2, "stability": 20.1 }, "again": { "due": 1797676415921, "state": 3, "stability": 3.1 } },
      "prompt": { "sentenceId": "sa1", "audioUrl": "/audio/sa1", "ko": "나는 삽이 있다", "en": "I have a shovel",
        "lemma": "삽", "word": "shovel", "origin": null } }
  ]
}
```
* `state`: 0 new, 1 learning, 2 review, 3 relearning (ts-fsrs). `due` is null for a new card. `origin` is the word's origin/etymology text or null.
* A listening `prompt` also has `alts`: the word's other servable sentences (up to 20, unseen first), each a listening prompt without `alts` and without `segs`/`words` (those come from `POST /sentences/words`, fetched in the background after a batch arrives; the card's own first sentence has them in the batch); a card that comes back in the same session (Again, a learning step) plays the next one, and its review event names that sentence.
* A listening prompt (and each of its `alts`) has an optional `sense` (English gloss, max 120 chars) when the sentence was written for one sense: always for a variant, and for ordinary words that spread over several senses. Clients show "Meaning here: <sense>" after the answer; absent = nothing to show. `alts` interleave the senses, and a card prefers an unseen sentence of a different sense than the last one served. For a variant, `lemma` is the variant key and `word` its gloss; a variant's card only ever gets sentences written for that variant.
* A spelling prompt for a variant has `english` = the variant's gloss and `ko` = the **base** lemma (the answer to type; `shared/typein-cases.json` is unchanged). A word and its variants share one spelling, so they are never rivals for the hint (`hint` is computed on base strings; another word's confusability against a variant uses the variant's gloss).
* A spelling card's `prompt.english` is a **shortlist** of the word's meanings (at most 2 terms; 3 only when nothing shorter can be told apart; a trailing `(not X)` names a similar word the hint cannot separate). The card's own `english` stays the full list, and the answer page must show that. A word with 2 or fewer terms and every variant (`base` set) keep their English verbatim. Chosen on every batch from `english`, `senses` and `rivals`, nothing stored.
* `prompt.hint` is `null` when no similar word exists. `pattern` joins the syllables with spaces, `_` hides a syllable; `shown` lists the revealed 0-based syllable indexes (spaces in the word are ignored). With the setting `partial_hints` a hint may instead reveal only the initial consonant of a syllable, written `ㄱ_` in the pattern (e.g. `ㄱ_ _`); those syllable indexes are in the optional `initials` list (absent when empty, and `shown` then lacks them). `glyphs` (present with `initials`, same order) holds the whole syllable of each of those, so a client can draw only its initial consonant exactly where it sits in the real syllable (website `docs/hint-glyph.js`, Android `ui/HintGlyph.kt`: render the syllable, clip away the vowel and final). It is data for drawing only: show it as a picture, never as text, a label or selectable text. A client that ignores `glyphs` just shows `pattern`. Intended trade-off: `glyphs` puts the hidden syllable in the API JSON (and the client's memory), because an exact glyph cannot be drawn without it; it is only kept out of what the page or app shows. A syllable whose vowel is ㅓ ㅔ ㅕ ㅖ is never an initial-only slot (its tick is drawn into the consonant and cannot be cut out cleanly); it is shown whole or hidden instead. The cut is shared by both clients and checked against `shared/hint-glyph-fixtures.json`. The pattern also gives the number of syllables, so a longer or shorter similar word is never a reason to reveal more, and the hint never shows every syllable in full (a one-syllable word gets at most its initial, or `hint: null`). The hint is deterministic per card and review count.
* `preview.good/again` are what the card becomes after each button, for offline play and the button labels.
* Spelling answers are checked on the client against `prompt.ko`.
* `audioUrl` is relative to the base URL and needs the Authorization header.
* Listening prompts whose sentence has word data also carry (additive; absent otherwise, old clients ignore them):
  `prompt.segs` = `[[a, b, "lemma"], ...]` (UTF-16 offsets into `prompt.ko`, `b` exclusive, the span includes particle/ending;
  gaps are plain text) and `prompt.words` = `{ lemma: { "en": "tree" (may be ""), "hanja": [{ "sp": "選擇", "ch": [["選","선","choose"], ...] }] ([] when none), "meanings": [{ "g": "tree", "p": "n.", "d": ["definition", ...], "h": "木" }] (optional, up to 8; p, d, h optional),
  "base": "사과" (only for a variant key: the real word, shown with `en` as the meaning), "state": "known|probable|learning|unknown|ignored" } }`. In a variant's sentence the target's segment lemma is the variant key (`사과#kr15830.1`, `en` = the gloss, one `meanings` entry), so the popup's state buttons (`POST /words/:key/state`) act on the variant, not on the base word. Spelling prompts never carry them. Adds roughly 550 bytes per listening card.

### `POST /sentences/words` (device)
Body `{ "ids": ["sa1", ...] }` (a list of up to 300 sentence ids, else 400). Answers `{ "sentences": { "<id>": { "segs": [...], "words": {...} } } }`: the same `segs` and `words` a batch prompt carries (states are the current ones from the vocab cache). Sentences that do not exist or have no word data are left out. Clients send the `alts` ids of their cards (100 per call) after each batch.

### `POST /split-fixes` (device)
Corrects the split of one space-delimited chunk of a sentence (발 + 밑 -> 발밑), like the split fixes of the Netflix extension. Body `{ "sentenceId": "p1", "segs": [[0, 2, "발밑"], [2, 3, "에"]] }`: `segs` are `[start, end, lemma]` with UTF-16 offsets into that sentence's `ko` (end exclusive), sorted, not overlapping, at most 20, all inside **one** chunk (a run without whitespace; the chunk is derived from the extent of `segs`); a lemma is 1 to 40 characters without spaces. 400 otherwise, 404 `no such sentence`. The fix is stored in `split_fixes` keyed by the chunk text without edge punctuation (`발밑에`) with the segs relative to the chunk start, so it applies to **every** sentence that contains the chunk (also with punctuation around it, and each occurrence in a sentence). Saving a fix for a chunk replaces the earlier one. Glosses: a lemma the sentence already has keeps that sentence's own gloss; a new lemma (the merged word) gets one best-effort short English gloss from Gemini (the Worker's key, at most 6 words); if that fails (no key, quota) the gloss is the glosses of the replaced parts joined with `" + "` (`"foot + underneath"`). Gemini failing is not an error. The merged word's state is not stored: it comes from the vocab cache at serve time like every word.

`segs: null` (or `[]`) removes a fix, back to Kiwi's split. Name the chunk with `"at": [a, b]` (offsets inside the chunk, in this sentence) or `"chunk": "발밑에"`; with neither, every fix whose chunk occurs in the sentence is removed. Answer `{ "chunk": "발밑에" | null, "chunks": ["발밑에"], "sentences": { "p1": { "segs": [...], "words": {...} } } }` (`chunk` is null unless exactly one chunk was meant; `sentences` has the given sentence with the fixed `segs`/`words` as a batch prompt carries them, `{ "segs": [], "words": {} }` when the sentence has no word data). Other sentences containing the chunk are refreshed by clients with `POST /sentences/words`. `GET /sync/batch` and `POST /sentences/words` return the fixed `segs`/`words` for every sentence with the chunk. `split_fixes` is read whole once per batch / `POST /sentences/words` (a few rows; expected to stay under a few hundred).

### `POST /sync/reviews` (device)
Body: `{ "device": "pixel-1", "events": [ ... ] }` (1-200 events; `device` is ignored for device tokens, which use their own id).

Event shapes:
```json
{ "id": "uuid-1", "cardId": "삽:spelling", "rating": 3, "at": 1797675800000, "typed": "삽", "ms": 4200 }
{ "id": "uuid-2", "cardId": "삽:listening", "rating": 1, "at": 1797675810000, "sentenceId": "sa1" }
{ "id": "uuid-3", "cardId": "삽:listening", "kind": "undo", "undoes": "uuid-2", "at": 1797675820000 }
```
`kind` is `review` (default) or `undo`. `rating` is `1` (Again) or `3` (Good). `at` is when it happened on the device (clamped to now+5 min);
events may arrive in any order and are replayed by `(at, arrival, id)`. An undo may arrive before the review it cancels. An undo of an undo is rejected.
`ms` (optional, reviews only) is the time in ms from showing the card to answering; clients cap it at 60000. The server stores it (column `reviews.ms`) and clamps it to 300000;
anything that is not a non-negative integer is ignored (stored NULL, never an error), so old clients and bad values still sync. An undo-redo re-answer sends the original `ms`.
A listening review with `sentenceId` records the sentence as used. A review only ever changes the card it names (as in Anki):
the other words in the sentence get no credit and no penalty.

Response:
```json
{
  "applied": ["uuid-1"], "duplicate": ["uuid-0"], "rejected": [{ "id": "uuid-9", "reason": "unknown card" }],
  "cards": [ { "id": "삽:spelling", "lemma": "삽", "kind": "spelling", "state": 1, "due": 1797676400000, "stability": 2.3, "reps": 1, "lapses": 0,
              "preview": { "good": { "due": 0, "state": 2, "stability": 0 }, "again": { "due": 0, "state": 1, "stability": 0 } } } ],
  "statusChanges": [ { "lemma": "삽", "status": "learning" } ],
  "now": 1797675815921
}
```
`cards` holds every card whose state changed (the cards the events name). `statusChanges` are the known/learning writes decided
for the vocab API (real when `VOCAB_WRITE=on`, otherwise recorded as dry rows). `rejected.reason` is one of `unknown card`,
`cannot undo an undo`, `undo names another card's event`.

### `POST /cards/extra-new` (device)
Body `{ "n": 10 }` (1-200; default = setting `extra_new_step`). Adds to today's new-card limit. Response `{ "day": "2026-12-19", "extra": 10 }`
(`extra` is today's total extra).

## Words and sentences

### `POST /words/:lemma/suspend`, `POST /words/:lemma/known`, `POST /words/:lemma/unsuspend` (device)
`:lemma` is URL-encoded (a variant key works too; its status write goes to `PUT /variants/<base>/<sense>` of the vocab API, never to `/words`). No body. `suspend` stops studying and writes `ignored` to the vocab API; `known` ("I know this word") writes `known` and suspends
both cards without adding any review events; `unsuspend` makes the word study-able again and writes `learning` (the only call that may replace `ignored`). 404 for a word that is not in Malmun.
```json
{ "lemma": "파다", "state": "suspended", "reason": "ignored", "status": "ignored" }
{ "lemma": "파다", "state": "active", "status": "learning", "was": "suspended" }
```

### `GET /words` (device)
The Words page: every word the vocab API has as `learning` (the Worker's `vocab_cache`) plus every suspended Malmun word, each in exactly one group. Read only (no outbox flush, no writes). D1 reads: the vocab cache, `words`, `cards`, the listed words' sentences (one query for the servable ones, one grouped count), today's reviews.
```json
{ "now": 1797872968140, "day": "2026-12-24", "new_per_day": 10, "new_limit": 10, "new_left": 4,
  "counts": { "studying": 12, "next": 30, "waiting": 5, "problems": 2, "creating": 3, "learning_in_vocab": 49 },
  "studying": [Word], "next": [Word], "waiting": [Word], "problems": [Word] }
```
`Word`:
```json
{ "lemma": "삽", "base": null, "sense_gloss": null, "english": "shovel", "in_malmun": true, "vocab_status": "learning",
  "state": "new", "reason": null, "priority": 0,
  "cards": [ { "kind": "spelling", "state": 2, "due": 1797900000000, "reps": 5, "lapses": 1, "suspended": false },
             { "kind": "listening", "state": 0, "due": null, "reps": 0, "lapses": 0, "suspended": false } ], "spelling_off": false,
  "sentences": { "servable": 14, "with_audio": 15, "without_audio": 0, "bad": 1 },
  "issue": null, "queue_position": null, "eta_day": null, "eta_days": null, "segment": "next" }
```
* `segment` (additive, computed by the Worker so both clients agree): `learning | review | next | creating | waiting | problems | suspended`. The group rule is `studying` -> `learning` (any card in state 1 or 3) or `review`; `problems` -> `problems` or `suspended` (issue `suspended`); `next` -> `next`; `waiting` -> `waiting`. Then a word becomes `creating` when the newest run is **running** (`sync.running`), its `gen.stage` is `queued|sentences|audio|uploading`, and it is not suspended and not in group `studying` (no card introduced yet). `done` therefore leaves `creating` for `next` (group `next` once it has 3 servable sentences); `failed` (or a run that finished or went stale) falls back to the group/issue rules above (`waiting`/`no_sentences`, `waiting`/`no_cards` or `problems`), so `creating` never hides an issue for longer than the run. The `group` arrays are unchanged (a creating word stays in `next`, `waiting` or `problems`). `counts.creating` = number of rows with `segment` `creating` (a subset of those three groups; `counts.next/waiting/problems` still count the arrays). Clients fall back to the group rule when `segment` is absent (older Worker).
* `base` / `sense_gloss` (additive): null for ordinary words; for a variant the base lemma and the variant's gloss (`lemma` is the variant key, `english` the gloss). A variant the vocab API has as `learning` is listed like any learning word; a variant deleted in the API is a suspended word with `reason` `"variant removed"` (it comes back by itself if the same key returns).
* `senses` (additive, per-sense numbers for the word's detail): for an ordinary word that has a senses list, `{ "items": [ { "gloss": "apple", "n": 3, "audio": 3, "share": 92 } ], "unassigned": { "n": 1, "audio": 1 } }` = active sentences written for each sense gloss (`n`, of which with audio `audio`; `share` = whole percent of the word's everyday use that sense accounts for, estimated by Gemini and stored with the senses, `null` before it was estimated or for a gloss that only sentences carry; a gloss that only sentences carry is added to `items`) and those with no sense (older sentences). `null` for a variant, a word with no senses list and a word not in Malmun. It comes from the same grouped sentence count as `sentences` (the query only gains a `sense` column), so no extra D1 read. Clients that do not know it ignore it.
* `cards` is `[]` and `english` `""`, `state`/`reason` null when the word is not in Malmun. Card `state` is 0 new, 1 learning, 2 review, 3 relearning (introduced = not 0); `due` (ms) is null for state 0. `state` of the word is `new|active|suspended`.
* `sentences.servable` = active sentences with audio that pass the serve-time check (what makes a listening card servable); `with_audio` = active with audio; `without_audio` = active without; `bad` = marked bad.
* `cards[].suspended` and `spelling_off` (additive): a card switched off with `POST /words/:lemma/spelling`; `spelling_off` is true when the word's spelling card is. A card that is off is not one of the word's cards for the grouping (a word with spelling off and a new listening card is `next`; `studying` needs another card introduced), for `segment` (`learning`) and for the queue estimate (a word with spelling off counts 1 card, its listening card).
* `issue`: `null | "suspended" | "no_cards" | "no_sentences" | "few_sentences" | "sentences_failed"`. Fewer than 3 servable sentences is "few".
* Groups, first match wins: (1) suspended word: `problems`/`suspended`; (2) not in Malmun: `waiting`/`no_cards` (needs `malmun-sync`); (3) any card introduced: `studying` (issue is only a badge: `no_sentences` or `sentences_failed` at 0 servable, `few_sentences` below 3); (4) not introduced, 0 servable: `problems`/`sentences_failed` when any sentence row exists, else `waiting`/`no_sentences`; (5) not introduced, 1-2 servable: `problems`/`few_sentences`; (6) otherwise `next`.
* Order: `studying` by earliest due of its introduced cards; `next` and `waiting` by `queue_position`; `problems` by issue, then lemma.
* `queue_position` (1-based) is the word's place among all non-suspended Malmun words with no introduced card, ordered like the study queue (`priority` desc, creation time, lemma); null for other words. `eta_days` (0 = today) and `eta_day` (app day) are an estimate: new cards ahead (cards still new of started words, then 2 per word ahead, 1 if it has no servable sentence) against `new_left`, then `new_per_day` per day; null when `new_per_day` is 0.

`sync` (newest generation run, see "Sentence runs" below) and `gen` per word are added to `GET /words`:
```json
{ "sync": { "run": { "id": "uuid", "source": "cloud", "state": "running", "started_at": 1797872000000, "updated_at": 1797872060000, "finished_at": null,
                     "planned": 12, "done": 3, "run_url": "https://github.com/alexknight0/korean-srs/actions/runs/123", "error": null },
            "running": true, "can_dispatch": true } }
```
and every `Word` has `"gen": { "stage": "sentences", "n": 8, "total": 15, "reason": null }` or `null`. `run` is null before any run. `state` is `running|done|failed`; a running run with no update for 20 minutes is shown as `failed` (`error` "Run stopped reporting (no progress for 20 min)") and `running` is false. `source` is `cloud` (GitHub Actions) or `mac`. `can_dispatch` is false when the Worker has no `GITHUB_DISPATCH_TOKEN` (Run now would answer 503). `gen` is set only for words of the newest run (older runs' stages are ignored); `stage` is `queued|sentences|audio|uploading|done|failed`; `n`/`total` are accepted sentences (`sentences`), sentences with audio so far (`audio`) or null; `reason` (max 120 chars, no vocab text) is set on `failed`. Two extra D1 reads. Older Workers have no `sync`/`gen`: clients treat them as absent.

**Words page segments.** The page shows each row of `GET /words` in one segment: the row's `segment` (above), else computed from the group (the array it came in) and the row: `learning` = group `studying` with any card in state 1 or 3; `review` = `studying` otherwise; labelled New (cards created) = `next` (group `next`); New (cards under creation) = `creating` (a running sync run is working on the word, see `segment`); New (cards not created) = `waiting` (learning in the vocab API but no cards yet, or waiting for sentences, and no running run working on it); `problems` = group `problems` with issue not `suspended`; `suspended` = issue `suspended`. The donut slices, legend, chips and row dots use these. Search matches the word (`base` for a variant, else `lemma`), `english`, `sense_gloss` and the `senses.items[].gloss`, ignoring case and whitespace (Korean with or without spaces), and ignores the chip. Ranking: exact word, word prefix, word contains, an English word equals the query, other English match. The display order of the segments is Learning, Review, New (cards created), New (cards under creation), New (cards not created), Problems, Suspended. The list order is studying (by due), the three New groups (by queue position), problems, then suspended. Cases for both clients: `shared/words-segments.json` (tested by `docs/test/words-view.test.mjs` and `WordsMathTest.kt`). `GET /words` has only the additive `senses`, `segment` and `counts.creating` fields above.

### `POST /words/:lemma/spelling` (device)
Body `{ "off": true|false }` (else 400). Switches the **spelling card** of the word off (`cards.suspended = 1`, "I practise this word's spelling elsewhere") or on again. `:lemma` is URL-encoded. Answers `{ "lemma": "삽", "spelling_off": true }`. Idempotent; 404 `no such word` (not in Malmun) or `no such card`; no vocab API call, no review events. Effects of a card that is off: `GET /sync/batch` never serves it (whatever `kind`), it counts as absent for its sibling, so a new word may open with its listening card and a review of the off card never buries the listening card; the known/learning rule uses only the remaining card (it alone must reach `known_threshold` to promote and fall below `revert_threshold` to demote); `GET /stats` and `GET /overview` count the card like a suspended word's card (`card_counts.<kind>.suspended`, not new/due). Client ops: `{type: "spelling_off" | "spelling_on", lemma}`.

### `POST /words/:lemma/front` (device)
`:lemma` is URL-encoded. No body. Moves a Malmun word to the front of the new-card queue: its `words.priority` becomes one above the highest priority of any word, so the next `GET /sync/batch` introduces it before the other not-yet-started words (words already half started still come first). Allowed for any Malmun word; no visible effect on a started or suspended word. 404 `no such word` when it is not in Malmun. One small D1 write.
```json
{ "lemma": "삽", "priority": 3 }
```

### `GET /words/:lemma/delete-info`, `DELETE /words/:lemma` (device)
`:lemma` is URL-encoded (a variant key `사과#kr15830.1` has its `#` as `%23`). Deleting removes the word everywhere it was tracked: the vocab API row and note (`DELETE /words/<lemma>?lang=ko` with `{source: "korean-srs", at}`; for a variant key `DELETE /variants/<base>/<sense>?lang=ko`; the API removes a base word's variants itself), and in Malmun the word, its cards, review events (so stats replay without it), sentences and their audio in R2, seen records, generation progress, pending status writes, cached vocab rows and the cached stats. Deleting a base word also deletes its variants. A tombstone (`deleted_words`, 30 days) stays so an older sync run cannot add it back (see `snapshot_at` below).
`GET .../delete-info` is the confirm step's data, read only: 404 `no such word` when Malmun has nothing under that name (no word row, cached vocab row or cached variant).
```json
{ "lemma": "사과", "english": "apple; apology", "base": null, "sense_gloss": null, "in_malmun": true, "in_vocab": true,
  "cards": 6, "reviews": 31, "sentences": 12, "audio": 12, "variants": [ { "key": "사과#kr15830.1", "gloss": "apology" } ] }
```
`cards` / `reviews` (answers, not undos) / `sentences` / `audio` count the word and, for a base word, its variants. `in_vocab` = the vocab API holds it (learning, known or ignored).
`DELETE` answers `{ "lemma", "deleted": true, "removed": { "words": 3, "cards": 6, "reviews": 31, "sentences": 12, "audio": 12 } }`. The vocab API is called first: when it fails the answer is 502 `vocab API: delete failed` and nothing changed (a 404 from it counts as already gone). 404 `no such word` as above. With `VOCAB_WRITE` off nothing is sent or changed: `{ "lemma", "deleted": false, "dry": true }`. Clients drop their own queued ops, events and cards for the word after a 200.
A delete made outside Malmun (korean-dict's Remove) is mirrored: when the cache refresh sees a learning word stop being learning, Malmun asks the vocab API `GET /words/<lemma>`; only a 404 with `deleted_at` (the API's tombstone) purges the word here (no call back to the API). A variant that disappears from the API's variant list is purged the same way after `GET /variants?lemma=<base>` confirms. A status change (200), an old API without `deleted_at` or any failure leaves the word alone.

### `POST /words/:lemma/state` (device)
Word popup: body `{ "status": "known" | "learning" | "unknown", "at": <ms, optional> }` (400 otherwise, or `at` not a positive integer; `at` is when the user made the change, queued clients send it, it goes to the vocab API write and is clamped to now). A word deleted in Malmun (tombstone) answers 404 `no such word` unless `at` is newer than the delete (a real re-add: it is applied and clears the tombstone); clients already drop 404 ops from their offline queue (400 otherwise, or for a lemma over 60 chars / with control characters; 502 when the vocab API fails, cache unchanged).
Writes the status to the vocab API (`unknown` is a PUT of status `unknown`, not a DELETE; for a variant key `<base>#<sense>` the write is `PUT /variants/<base>/<sense>?lang=ko` with `{status, source}` and there is no delay push-back), deletes a pending outbox row for the lemma, and updates the cache. When the word was known through reviews and
the new status is `learning`, the Worker also calls the vocab API's delay (push back how long until it counts as probably known) and re-reads the effective state, so `state` may be `probable`.
```json
{ "lemma": "달", "status": "learning", "applied": true, "state": "learning", "delay": { "required_days": 120, "previous": 60, "delayed": true } }
```
`delay` is `null` when nothing was pushed back (a failed delay after a successful write also gives `null`). With `VOCAB_WRITE` off: `{ "lemma", "status", "applied": false, "dry": true, "state": <current>, "delay": null }` and nothing changes.

### `GET /words/:lemma/info` (device)
What the word popup shows for a word looked up by lemma (`:lemma` URL-encoded, at most 60 characters; a variant key `사과#c1a2b` works). Always 200:
```json
{ "lemma": "사가", "base": null, "found": true, "source": "sentence" | "dictionary" | null, "en": "historian; private house", "hanja": [],
  "meanings": [{ "g": "historian", "p": "명사", "d": ["A person who writes history."], "h": "史家",
                 "variant": { "key": "사가#c1a2b", "sense": "c1a2b", "status": "learning", "priority": 5, "priority_source": "auto" } }],
  "state": "known", "priority": null, "priority_source": null,
  "variants": [{ "key": "사가#c1a2b", "sense": "c1a2b", "gloss": "historian", "status": "learning", "priority": 5, "priority_source": "auto", "custom": true }] }
```
Data order: the glosses (`words.glosses[lemma]`) of the newest active sentence made for that lemma (`source: "sentence"`); else the korean-dict data shard (`DICT_URL`, public static data; each 국어 homonym sense with an English gloss becomes a meaning: `g` first English word, `p` part of speech, `d` English definition, `h` origin; `source: "dictionary"`; a shard that cannot be fetched counts as no entry, never a 5xx). `found` is false when there are no meanings, no English and no vocab row (clients then show plain text). `state` and `priority` come from one `vocab_cache` row (priority only for a learning word). A meaning carries `variant` when a variant of the base has the same gloss (case-insensitive, or one is a `;`-part of the other); a variant with status `unknown` means "stopped, not studied". For a variant key the answer has `base`, and `meanings` is that one meaning. `variants` lists every variant of the base. Only indexed single-row reads on D1 (never the whole vocab table).

### `POST /words/:base/variants` (device)
"I want to learn this meaning". Body `{ "gloss": "news" (1-120), "detail"?: (<= 300), "pos"?: (<= 20), "priority"?: 1..10, "at"?: <ms> }` (400 otherwise, or a `base` with `#` / over 60 characters). The sense id is korean-dict's id of a meaning of your own, `c<fnv1a(gloss NFC trimmed) base 36>` (made only here), so korean-dict lists and can remove it. A variant of the base with a matching gloss (also `kr<id>.<n>` ones made in korean-dict) is reused, not duplicated. Calls the vocab API like korean-dict's addVariant: `PUT /variants/<base>/<sense>?lang=ko {status:"learning", gloss, custom:1, source:"korean-srs", detail?, pos?, priority?, at?}` (a reused variant gets no gloss). Synchronous: the vocab API failing is 502 with nothing changed; a deleted word/meaning (tombstone) is 404 unless `at` is newer (then the tombstone is cleared); `VOCAB_WRITE` off is `{applied:false, dry:true}`. On success `variant_cache` and `vocab_cache` follow the answer and the workflow is dispatched like for a new learning word; cards and sentences come from the normal sync.
```json
{ "lemma": "사가#c1a2b", "sense": "c1a2b", "status": "learning", "applied": true, "priority": 5, "priority_source": "auto",
  "variant": { "key": "사가#c1a2b", "sense": "c1a2b", "gloss": "news", "status": "learning", "priority": 5, "priority_source": "auto", "custom": true } }
```
Stopping a meaning is `POST /words/<variant key>/state {"status":"unknown"}` (the variant stays in the vocab API with status unknown; cards, sentences and reviews are kept; learning it again re-activates it).

### Variant priority
A variant keeps a priority of its own in the vocab API (`GET /variants` rows carry `priority`, `priority_source`); the Worker caches it in `vocab_cache` and the new-card queue sorts by it. `PUT /words/<variant key>/priority {priority}` is sent as `PUT /variants/<base>/<sense>?lang=ko {priority, source, at?}`; `DELETE /words/<variant key>/priority` is 400 (`a meaning has no automatic reset`).

### `POST /sentences/:id/bad` (device)
Removes a sentence from serving. Response `{ "id": "sa1", "status": "bad" }`; 404 if unknown.

### `GET /audio/:sentenceId` (device)
`audio/mpeg` from R2, `Cache-Control: private`, `Accept-Ranges: bytes`; supports `Range: bytes=a-b`, `bytes=a-`, `bytes=-n` (206 with `Content-Range`). 404 without audio.

### `POST /chat` (device)
Ask AI about a word of a listening sentence (Gemini, key in the Worker secret `GEMINI_API_KEY`; `GEMINI_URL` overrides
the API base in tests). Body `{sentence, start, end, lemma, messages}`: `start`/`end` = the word's seg in `ko` (UTF-16),
`messages` = the follow-ups so far `[{role: "model"|"user", text}]`, taking turns from the model's first answer and ending
with a user question (empty = ask the opening question). The Worker builds the opening question from the sentence
(word marked 【】, its dictionary meanings, the sentence's other known / learning words), so it is never sent.
Answer `text/event-stream`: `data: {"d": "text"}` pieces, then `data: {"done": true, "model"}` or
`data: {"error", "code": "THROTTLED"|"SLOW"|"FAILED"}`. Models: gemini-3.5-flash-lite, gemini-flash-lite-latest,
gemini-3.1-flash-lite (a 429/503/404/timeout before any text tries the next). 400 for a bad body, 404 for no sentence.
**Whole sentence:** leave out `start`, `end` and `lemma` (all three) and the chat is about the whole sentence: the opening
question asks for its meaning, how it is built and its tone (the sentence's known / learning words are still sent). Giving only
some of the three is a 400. Follow-ups work the same way.
The website calls it too (Firebase ID token, any allowed identity): the stream carries the CORS headers and the preflight
allows `Authorization` + `Content-Type`; the page reads it with `fetch` + `ReadableStream` (docs/chat.js `readChatStream`).

## Sentence runs (progress and Run now)

Sentence and audio generation runs on GitHub Actions (workflow `malmun-sync.yml`) or on the Mac (`malmun-sync`); either reports progress to the admin routes below, and `GET /words` shows it (`sync`, `gen`). Tables `sync_runs` (newest 20 runs) and `sync_words` (latest stage of each word) from migration 0004.

### `POST /sync/run` (device)
No body. "Run now": asks GitHub to start the workflow (`repository_dispatch` event `new-learning-words` to `alexknight0/korean-srs`). `200 {"dispatched": true}`; `409 already running` when the newest run is running (not stale); `503 dispatch not configured` when the Worker secret `GITHUB_DISPATCH_TOKEN` is missing; `502` when GitHub refuses (the message has GitHub's status). It ignores the 30 minute throttle of the automatic trigger.

The Worker also dispatches by itself, at most once per 30 minutes (`meta` key `sync_dispatch_at`) and never while a run is running: after the cron refresh and after a word is set to `learning` through `POST /words/:lemma/state`, when the vocab cache has a learning word (no `:`, at most 100 chars) that Malmun does not have yet. Dispatch errors never fail the request that triggered them.

Worker configuration: secret `GITHUB_DISPATCH_TOKEN` (fine-grained token, only that repository, Contents: read and write) enables dispatch; plain variable `GITHUB_API` (default `https://api.github.com`) is for tests.

### Admin (API token): reporting
* `POST /admin/sync/runs` body `{ "source": "cloud|mac", "run_url": "https://..." (optional), "planned": 12 (optional) }` returns `{ "id": "uuid" }` and keeps only the newest 20 runs (and the stages of kept runs).
* `POST /admin/sync/runs/:id` body any of `{ "state": "running|done|failed", "planned", "done", "error" (max 200 chars), "if_running": true (only change the run while it is still running: the workflow's failure step uses it so it never replaces a reason a finished run already has) }` (`finished_at` is set for done/failed). 404 for an unknown or pruned run.
* `POST /admin/sync/words` body `{ "run_id", "words": [ { "lemma", "stage", "n", "total", "reason" } ] }` (1-100): upserts the latest stage of each word and sets the run's `done` to the number of its words in stage `done`. `stage` is one of `queued|sentences|audio|uploading|done|failed` (else 400).

## Settings and stats

### `GET /settings` (device), `PUT /settings`
`{ "settings": { ...all keys as in the batch example... } }`. PUT takes a partial object, validates every key (400 on unknown keys or bad values), and returns all settings.
Keys: `learning_steps` (list like `"1m"`, `"10m"`, `"1h"`, `"1d"`), `new_per_day` 0-500, `extra_new_step` 1-200, `desired_retention` 0.7-0.99, `known_threshold` days,
`revert_threshold` days, `day_start_hour` 0-12, `timezone` (IANA), `slow_replay_rate` 0.3-1, `partial_hints` boolean (default true).

### `GET /overview` (device)
The home screen (like Anki's deck list): what each way of studying has now, with the same rules as `/sync/batch`
(`all` buries siblings, a single kind does not, so the numbers do not add up).
```json
{ "now": 1797872968140, "day": "2026-12-21",
  "modes": { "all": { "new": 4, "learning": 0, "review": 0 }, "spelling": { ... }, "listening": { ... } },
  "new_limit": 8, "new_left": 5, "new_available": 4, "extra_new_today": 3, "introduced_today": 3,
  "words_reviewed_today": 6, "known": 0, "needs_sentences": 0,
  "reviews_done_today": 9, "remaining_today": 14, "seconds_per_card": 20, "pace_measured": false, "minutes_left": 5,
  "streak_days": 4, "retention_30d": { "reviews": 40, "good": 36, "rate": 0.9 } }
```
`known` counts Malmun's own words that the vocab API has as known; `words_reviewed_today` counts word+kind pairs answered today.
Home-screen numbers (all in the app day, i.e. the `timezone` and `day_start_hour` settings; undone answers never count):
* `reviews_done_today`: answers given today (every Good/Again, so a card answered twice counts twice; same as today's `reviews` in `/stats`).
* `remaining_today`: cards still to answer today in the `all` queue = `modes.all.new + learning + review` (new cards respect the daily limit; review cards due later today are included).
* `minutes_left` = ceil(`remaining_today` x `seconds_per_card` / 60). `seconds_per_card` is the measured pace when `pace_measured` is true: the mean gap between consecutive answers
  of the last 14 days, counting only gaps of 2 minutes or less, needs at least 20 such gaps. The log has no answer durations, so otherwise (`pace_measured` false) it is a fixed 20 s per card.
* `streak_days`: consecutive app days with at least one answer, ending today, or ending yesterday when there is none yet today (so the streak does not read 0 in the morning). 0 when neither has one.
* `retention_30d`: `{ reviews, good, rate }` over the last 30 days; an answer counts as a review-card answer by the same rule as `/stats` `retention` (card last answered a day or more before), `rate` = good / reviews, `null` with no reviews.
Cost: three extra indexed reads on `reviews`, run in parallel with the queue reads.

### `GET /stats` (device)
```json
{ "now": 1797675815921,
  "reviews_per_day": [ { "day": "2026-11-20", "reviews": 0, "again": 0 }, "... 30 entries, oldest first, last is today" ],
  "retention": { "spelling": { "reviews": 40, "good": 36, "rate": 0.9 }, "listening": { "reviews": 0, "good": 0, "rate": null } },
  "most_again": [ { "lemma": "삽", "english": "shovel", "again": 5, "spelling": 3, "listening": 2 } ],
  "due": { "now": 3, "today": 9 },
  "known": 12, "learning": 5,
  "sentence_pool": [ { "lemma": "삽", "sentences": 14 } ],
  "needs_sentences": 2,
  "totals": { "words": 400, "vocab_cache": 9800 } }
```
`known`/`learning` count Malmun words by their current vocab status. `sentence_pool` lists learning words and their servable sentence count. `needs_sentences` counts
words that are active or learning but have no servable sentence.
The last 30 days (plus one) of answers feed `again` (per day), `retention` and `most_again`, all from one query on `reviews` (undone answers left out). `retention` counts an answer
as a review-card answer when the same card was last answered a day or more earlier (the log does not store the card state; learning steps are minutes), `rate` = good / reviews, `null` with no
reviews. `most_again` is the 10 words with most Again answers (both kinds added up, most first, ties by lemma).

Anki-style fields (all additive; the fields above are unchanged). Every section has `spelling` and `listening` separately; clients add them for "Both".
Card type of an answer = the card's state BEFORE it, from an FSRS replay of the card's live log: `learning` (new or in learning steps), `relearning`, `young` (review card with
scheduled interval < 21 d), `mature` (>= 21 d). Day = app day (`tz`, `day_start_hour`).
```json
{ "tz": "Australia/Brisbane", "day_start_hour": 4,
  "time_recorded_since": 1798000000000,
  "today": { "day": "2026-12-23",
    "spelling": { "cards": 8, "reviews": 12, "again": 2, "ms": 91000, "timed": 12, "learning": 7, "young": 3, "mature": 1, "relearning": 1 },
    "listening": { "...": "same" } },
  "daily": [ { "day": "2026-12-23",
    "spelling": { "learning": [5, 2], "young": [3, 0], "mature": [1, 0], "relearning": [1, 0], "ms": 91000, "timed": 12, "added": 4 },
    "listening": { "...": "same" } } ],
  "true_retention": { "spelling": { "today": { "young": [9, 1], "mature": [3, 0] }, "yesterday": {}, "week": {}, "month": {}, "year": {}, "all": {} }, "listening": {} },
  "future_due": { "days": 366, "spelling": [4, 0, 2, "... 366 counts"], "listening": [] },
  "card_counts": { "spelling": { "new": 5, "learning": 3, "relearning": 1, "young": 20, "mature": 9, "suspended": 2 }, "listening": {} },
  "intervals": { "edges": [1,2,3,4,5,6,7,8,11,15,22,31,61,91,181,366], "spelling": [0, 3, "... 16 counts"], "listening": [] },
  "memory": { "difficulty": { "edges": [1,2,3,4,5,6,7,8,9,10], "spelling": ["10 counts"], "listening": [] },
              "stability": { "edges": [1,2,3,4,5,6,7,8,11,15,22,31,61,91,181,366], "spelling": ["16 counts"], "listening": [] },
              "retrievability": { "edges": [0,10,20,30,40,50,60,70,80,90,100], "spelling": ["10 counts"], "listening": [] },
              "avg": { "spelling": { "n": 30, "difficulty": 5.1, "stability": 12.4, "retrievability": 91.2 }, "listening": {} } },
  "hourly": { "spelling": { "reviews": ["24 counts"], "good": ["24 counts"] }, "listening": {} },
  "agg": { "cached": true } }
```
* `today.<kind>`: `cards` distinct cards answered, `reviews` live answers (= sum of the four card types), `again` Again answers, `ms`/`timed` answer time summed over the `timed` answers that carry `ms`.
* `daily` is sparse (days with an answer or a new card), oldest first; each type is `[good, again]`; `added` = cards whose first live answer was that day ("new cards started"; undone first answers do not count).
* `time_recorded_since`: earliest `at` of a live answer that has `ms`, `null` before any. Answer times before it are not recorded; clients show "Not recorded before <date>".
* `true_retention`: young/mature `[good, again]` over today, yesterday, last 7, 30, 365 days and all time (review cards only).
* `future_due[kind]`: index 0 = overdue + due today, then one entry per app day to 365 days ahead; cards of suspended words and new cards are left out.
* `card_counts`: `suspended` = cards of suspended words; the other counts are of non-suspended cards (`new` = never answered).
* `intervals[kind]`: review-state cards binned by scheduled interval in days (bin i = `edges[i]` <= days < `edges[i+1]`, last bin open). `memory`: introduced non-suspended cards binned by FSRS difficulty (1-10),
  stability (days, same edges as intervals) and current retrievability (%); `avg` holds the means (`retrievability` in %).
* `hourly`: all-time answers and Good answers by clock hour (0-23) in `tz` (not shifted by `day_start_hour`).
* `agg.cached`: whether the log-derived part (`today`, `daily` bar the `added` counts, `true_retention`, `hourly`, `time_recorded_since`) came from the cache.
  Cost: the aggregate is cached in D1 `meta` (`stats_agg`) keyed by the newest `reviews` rowid and the timezone/day-start/learning-steps/retention settings, so a hit reads one `reviews` row plus the cache row;
  a miss (after any new answer or undo) reads the whole `reviews` table once and writes one row. Card-state sections read `cards` live on every call.

## Devices (website / API token only)

* `POST /devices` body `{ "label": "Pixel 9a" }` returns `{ "id": "uuid", "label": "Pixel 9a", "token": "mlm_..." }`. The token is shown only here.
* `GET /devices` returns `{ "devices": [ { "id", "label", "created_at", "revoked_at" } ] }`.
* `DELETE /devices/:id` returns `{ "id": "...", "revoked": true }`; the token then gets 401.

## Admin (API token only)

* `POST /admin/words` body `{ "words": [ { "lemma": "삽", "english": "shovel", "origin": "text", "deck": "Friends", "senses": [ { "g": "apple", "d": "optional definition", "share": 92 } ] } ] }` (1-500). Upserts the word text and creates both cards as new (existing state is kept). Returns `{ "words": 1, "skipped": 0 }`. Optional `snapshot_at` (ms, the `now` of the `/admin/vocab-snapshot` the words came from): a word deleted in Malmun at or after that time is skipped (`skipped` counts them), so a sync run that read the vocab API before a delete cannot add the word back; without `snapshot_at` any word with a delete tombstone is skipped. Upserting a word that is not skipped clears its tombstone. Additive fields: `senses` (ordinary words only: null or up to 8 `{g (<=120), d? (<=300), share? (whole number 0-100)}`, the senses the word's sentences spread over; `share` = percent of the word's everyday use, additive: senses without it count as equal, and a sense under 10 gets no new sentences and is rarely played; omitted = unchanged, null clears; `/admin/pool` returns the list as stored, shares included) `rivals` (additive; null or `{ for, r: [ { k, t } ] }`: `for` = the word's meaning terms joined with `|`, up to 16 rivals `k` (a Korean word, no `#` or `:`, <=100) each with `t` = up to 8 indexes 0-15 of the word's own terms it shares a meaning with; the Worker ignores rivals whose `for` differs from its own current terms; omitted = unchanged, null clears) and, for a variant, `base`, `sense`, `sense_gloss` (<=120, required), `sense_detail` (<=300): then `lemma` must be exactly `<base>#<sense>` and `english` is the gloss. 400 for an ordinary lemma containing `#` or `:`, a malformed variant or a `senses` list on a variant.
* `POST /admin/sentences` body `{ "sentences": [ { "id": "optional", "lemma": "삽", "ko": "...", "en": "...", "lemmas": ["삽","나"], "extras": ["x"], "voice": "Leda", "sense": "apology" } ] }` (1-200). `sense` is optional (string, <=120: the gloss of the sense the sentence uses; replaced on every upsert). For a variant `lemma` is the variant key and `lemmas` must contain the base lemma (it is the target for Kiwi and for the serve-time check). `lemmas` must be strings and contain `lemma`; `extras` at most 1 and a subset of `lemmas` (a word allowed to be outside the known set). An existing id is updated but keeps its status. Returns `{ "stored": 1, "ids": ["..."], "skipped": 0 }` (`ids` are the stored ones; sentences of a deleted word that has a tombstone and no word row are skipped, and `PUT /admin/audio` for them is 404). A sentence is served only after audio exists.
* `PUT /admin/audio/:sentenceId` raw mp3 body (up to 5 MB). Stores it in R2 as `audio/<id>.mp3` and returns `{ "id", "key", "bytes" }`.
* `GET /admin/sentences?missing=words|all&limit=&after=<id>` returns `{ "sentences": [ { "id", "lemma", "ko", "lemmas", "extras" } ] }` (for backfilling word data) and `POST /admin/sentence-words` body `{ "items": [ { "id", "words" } ] }` (<= 200) stores it. `POST /admin/sentences` also accepts an optional `words` (offsets must lie inside `ko`, at most 4096 chars).
* `GET /admin/pool` returns `{ "words": [ { "lemma", "english", "deck", "state": "new|active", "status": "known|learning|ignored|unknown", "valid": 14, "unseen": 6, "failed": false, "base": null, "sense": null, "sense_gloss": null, "sense_detail": null, "senses": null, "sense_counts": { "apple": 3 } } ] }` (servable sentences and those not yet used this cycle). The last six fields are additive: `base`/`sense`/`sense_gloss`/`sense_detail` are set for variants, `senses` (`[{g, d?}]` or null) for spread ordinary words, and `sense_counts` maps a sense gloss to the number of active sentences stored for it. `rivals` (additive) is the stored rivals object or null.
* `GET /admin/vocab-snapshot` returns `{ "known": [...], "learning": [...], "ignored": [...], "variants": [ { "key": "사과#kr15830.1", "base": "사과", "sense": "kr15830.1", "gloss": "apology", "detail": "to say sorry" | null, "pos": null, "custom": false, "status": "learning" } ], "now": ... }` from the cached effective status (with probably-known). `known`/`learning`/`ignored` never contain variant keys; `variants` (additive, `[]` with no variants or an API that has none) is the list last fetched from the vocab API (`GET /variants?lang=ko`), every status including `unknown`.
* `POST /admin/vocab-refresh` forces a cache refresh: `{ "refreshed": true, "full": false, "rows": 3, "variants": { "variants": 2 } }` (`variants` is `{ "skipped": 404 }` or `{ "skipped": "<error>" }` when the vocab API has no variants route or fails: the cached variants stay and no word is purged; `purged: n` appears when variant words removed in the API were purged here) (or `{ "refreshed": false, "error": "..." }`).
* `GET /admin/outbox` returns the latest status writes `{ "outbox": [ { "id", "lemma", "status", "reason", "force", "created_at", "sent_at", "dry", "error" } ] }`.

## Rules the server applies

* Both cards need stability >= `known_threshold` (21 d) to promote a word to `known`; a known word drops to `learning` only when either card is below `revert_threshold` (14 d) and both cards have been introduced. `ignored` is never overwritten except by `unsuspend`. Introducing a word writes `learning` only if the vocab API has no status for it.
* A review changes only the card it names. The other words in a listening sentence get no credit and no penalty (the Anki model).
* A sentence is served only when every lemma except its target and extras is known or ignored in the vocab API's effective status (probably-known included), checked at serve time. Sentences do not repeat until the word's pool is used up, then a new cycle starts; the same sentence is never served twice in a row.
* A variant is cached from the vocab API's `GET /variants?lang=ko` after each normal refresh: rows go to `variant_cache` and to `vocab_cache` (`via = 'variant'`, so every status lookup by key works; a variant with status `unknown` is not cached), unchanged rows are not rewritten. A variant that disappears suspends its word (`reason` `variant removed`, nothing written back).
* The vocab cache refreshes lazily (older than 2 min on batch/review/admin calls) and every 30 minutes by cron.

## Failure reasons (Cloudflare limits and run failures)

`run.error` and a word's `gen.reason` are short fixed plain-English sentences chosen where the failure happened (tools/failures.mjs `REASONS`; never an error body, lemma or key): "Gemini's free daily limit reached, resumes tomorrow" (429 with a per-day quota, or a retry wait over 10 min), "Gemini busy, will retry" (per-minute 429, 5xx), "Gemini refused the request (location, key or bad request)", "Text-to-speech quota used up" (429 after 10 tries), "Text-to-speech sign-in failed" (401/403, no login), "Cloudflare database daily limit reached", "Cloudflare's daily request limit reached", "Malmun's server unreachable", "Kiwi couldn't check the sentences", "GitHub run failed or was cancelled: see log", "Run stopped reporting (no progress for 20 min)" (Worker, for a silent running run).

**D1 limit.** When D1's daily allowance is used up (resets 00:00 UTC) any route answers `503 {"error":"Cloudflare's daily database limit is reached","code":"d1_limit","resets_at":<ms>}` instead of `500 server error`; other errors stay 500 without `code`. `/health` needs no D1. The website (`ApiError.code/resetsAt`) and the app (`ApiError.isD1Limit/resetsAt`) show "Cloudflare's daily database limit is reached; Malmun works again after <local time>." over the last saved Words copy (its run panel keeps the last known reason and Log link).

**Run failure step.** `.github/workflows/malmun-sync.yml` sets `MALMUN_FAILURE_FILE`; the tools write `{runId, code, text}` there. The step `tools/report-failure.mjs` (on failure or cancel) patches the run to `failed` with that reason (or the generic GitHub one, with `if_running`), creating a run with the Log link when none exists; if the Worker cannot take it (D1 limit, unreachable) it only says so and the issue step, which also gets the reason, is the record.
