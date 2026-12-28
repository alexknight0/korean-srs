# Malmun (말문)

A spaced-repetition app for Korean vocabulary, built around Alex's vocabulary API
(https://vocab-api.alexknight0.workers.dev, the single source of truth for which words are known, learning or
ignored). Every word has two cards:

* **Spelling**: the English prompt, type the Korean (like the Anki type-in cards of the Friends and Don't Starve
  decks), with a hint when another word in the pool has a similar English meaning (one slot per syllable; a shown initial is drawn exactly where it sits in the real syllable).
* **Listening**: a Korean sentence plays once on open; replay as often as you like (also after Show answer, normal
  or slow), then Show answer (Korean + English) and Good or Again. Each review uses a different sentence where
  possible, and every other word in the sentence is already known.

Clients: an Android app (Kotlin + Jetpack Compose, phone is the main device) and a website (static PWA on GitHub
Pages, https://alexknight0.github.io/korean-srs/). Both talk to one Cloudflare Worker,
https://korean-srs.alexknight0.workers.dev.

## Architecture

```
          Android app (Compose)                    Website (docs/, GitHub Pages PWA)
          device token mlm_...                     Firebase Google sign-in (ID token)
          offline queue in filesDir                offline queue in localStorage
                    \                                  /
                     \  GET /sync/batch, POST /sync/reviews, /audio/:id, /stats, /settings
                      v                              v
               Cloudflare Worker  korean-srs  (server/, plain ES modules + ts-fsrs)
               D1 korean-srs: words, cards, reviews (log), sentences, sentence_seen,
                              vocab_cache, status_outbox, settings, extra_new, devices
               R2 korean-srs-audio: sentence mp3s          cron */30: vocab refresh + outbox
                      |  service binding VOCAB_SVC
                      v
               vocab-api Worker (known / learning / ignored; read /effective, write PUT /words/<lemma>)
                      ^
                      |  GET /admin/vocab-snapshot, POST /admin/sentences, PUT /admin/audio/:id (API_TOKEN)
          tools/ on the Mac: generate.mjs = Gemini (sentences) -> Kiwi (lemma check) -> Chirp 3 HD (audio)
                             import_anki.py + import.mjs = words from a copy of the Anki collection
```

## Repo layout

| Path | What |
| --- | --- |
| `server/` | Worker: `src/index.js` routes, `auth.js` (Firebase / device / API token), `fsrs.js` (replay of the review log), `queue.js` (what to study now), `known.js` (known/learning rule), `hints.js` (confusability + hint), `sentences.js` (serve-time check, rotation), `vocab.js` (vocab API cache and outbox), `settings.js`, `store.js`; `migrations/`; `test/` (unit tests + `run.mjs` integration runner + `fixture.mjs` local Worker with fakes) |
| `tools/` | `generate.mjs`, `gemini.mjs`, `kiwi-check.mjs`, `tts.mjs`, `usage.mjs`, `import_anki.py`, `import.mjs`, `smoke-vocab-write.mjs`, `make_icons.py`, `pre-commit` (stamps `docs/version.js`), `test/` |
| `docs/` | the website (no build step): `index.html app.js api.js auth.js offline.js split-fix.js typein.js sw.js style.css manifest.webmanifest icons/ version.js`, tests in `docs/test` (node) and `docs/tests/test_site.py` (Playwright) |
| `android/` | Gradle project, package `io.github.alexknight0.koreansrs`, label Malmun; `run.sh` builds, installs and starts it |
| `shared/` | `api-contract.md` (every route and rule, written from the code), `typein-cases.json` (answer-checking cases shared by web and Android tests) |
| `scripts/test-all.sh` | every test suite |

## Setup

* **Node 25** (has `node:sqlite`, used by tests). `cd server && npm install`, `cd tools && npm install`.
* **Wrangler**: installed per project (`server/node_modules`). `npx wrangler login` once (Alex only); check with
  `npx wrangler whoami`.
* **Cloudflare resources** (already created; to recreate): `npx wrangler d1 create korean-srs` (put the id in
  `server/wrangler.toml`), `npx wrangler d1 migrations apply korean-srs --remote`, `npx wrangler r2 bucket create korean-srs-audio`.
* **Secrets** (never in git): `npx wrangler secret put API_TOKEN` (scripts; a copy lives in
  `~/.config/korean-srs/api-token`, chmod 600) and `npx wrangler secret put VOCAB_API_TOKEN` (the vocab API token
  from `~/.config/vocab-api/api-token`). The tools read the Gemini key from `~/Documents/gemini-api-key.txt` and
  get a Chirp token from `gcloud auth print-access-token` (project `alex-tts-261208`) at run time.
* **Kiwi** model: not copied; `KIWI_ROOT` defaults to `~/projects/netflix-dual-subs/vendor/kiwi-model`.
* **Android**: SDK at `/opt/homebrew/share/android-commandlinetools` (put `sdk.dir=` in `android/local.properties`,
  gitignored), JDK 21. adb is `$SDK/platform-tools/adb` (not on PATH). Emulator AVD `dsv`.
* **Playwright**: `~/projects/ai-tool-venv/bin/python` (has playwright and chromium).
* **Pre-commit hook**: `ln -sf ../../tools/pre-commit .git/hooks/pre-commit` (writes `docs/version.js`; never edit it by hand).

## Design decisions (Alex's)

* **Two cards per word**, spelling and listening, scheduled separately with **FSRS** (ts-fsrs). Only two buttons:
  **Good** and **Again**. No self-rated or Hard/Easy buttons; spelling practice is the typing card.
* **Hint rule**: when another word in the active pool has a confusable English prompt, the spelling card shows one
  syllable of the answer, chosen at random among the positions that make the answer unambiguous against those
  similar words (the Anki decks always showed the first character instead).
* **Listening rule**: audio plays once on open; Play replays at will, before and after Show answer; Slow replays
  at `slow_replay_rate` (0.7). Show answer reveals Korean, English, the lemma and its origin notes.
* **Sentence rules**: every lemma of a sentence except the target is known (grammar is treated as fully known).
  At most one extra not-known word is allowed when the target is hard to use naturally without it (the 삽 / 파다
  case); the extra is not stored as a collocation, it is only a note to the LLM, and the sentence's lemma list
  records it. Many sentences per word, served without repeats until the pool is used up.
* **No shared credit**: as in Anki, a review only changes the card it was made for. The other words in a listening
  sentence get no credit and no penalty (passive credit and the `lose_credit_for_all_words` setting were removed;
  generated sentences have one learning word, so little is lost).
* **Known/learning with hysteresis**: a word becomes `known` in the vocab API when both cards have stability
  >= 21 days (`known_threshold`); it goes back to `learning` only when either card drops below 14 days
  (`revert_threshold`). Introducing a word writes `learning` only when the vocab API has no status for it.
  `ignored` is never overwritten (except by Unsuspend).
* **Review log is the source of truth**: clients send events (review or undo, with a client UUID and device time);
  the server stores them in `reviews` and replays them in `(at, arrival, id)` order through FSRS to get each
  card's state. Resending is harmless (same id = duplicate). This makes offline use, several devices and **undo**
  simple: undo is an event that cancels an earlier one.
* **Sync protocol**: `GET /sync/batch` returns the cards to study now (learning within a 20 min learn-ahead,
  reviews due before the app day ends, then new cards up to the limit) with button previews; the client answers
  locally, queues events and posts them in order to `POST /sync/reviews`; a new batch replaces the local queue
  only after everything pending was sent. Full contract in `shared/api-contract.md`.
* **Other Anki-like features**: undo (several steps, also offline), suspend word, "I know this" (marks known,
  suspends), bad sentence (drops it from the pool), extra new cards, stats, settings.
* **Choose what to study**: All / Spelling / Listening on the review screen (website and Android), remembered per
  device. The batch is requested with `kind=` for the chosen kind, and siblings are not buried in a single-kind
  session. Offline, the saved cards are just filtered.
* **Slang words Kiwi cannot segment** (e.g. 간지나다): when Kiwi does not find the target as a lemma, the generator
  uses the `form` Gemini reports for the target, cuts it out of the sentence and checks every other word with Kiwi
  (`cutForm`/`judgeWithForm` in `tools/kiwi-check.mjs`).
* **Getting round the new-card limit**: the **Extra new cards** button adds `extra_new_step` (+10) to today's limit
  per press.

## Open-point decisions (made during the build, with reasons)

* **Confusability**: overlap of English gloss tokens, computed on the server (lower-case, head gloss before " (",
  split on `, ; /` and " or ", drop "to ", stopwords and short words, strip s/es/ing/ed; confusable when they share
  a token or one head gloss contains the other). Over-inclusive on purpose, since an extra hint costs little.
  Embeddings or a per-request LLM check were rejected: infrastructure, latency and cost for a pool of a few hundred
  words. Compared only within the active pool (introduced words, or learning/known in the vocab cache), so the first
  word of a similar pair gets no hint until the second is introduced.
* **Hint shape (2026-12-25)**: the pattern already shows the syllable count, so a rival of another length never needs a revealed syllable, and a hint never shows every syllable in full (one-syllable words get at most the first consonant, else no hint). With the setting `partial_hints` (default on) a hint may show only a syllable's first consonant as `ㄱ_`; it is tried before a whole syllable.
* **Learning steps** 1m, 10m (Anki's default); **new cards per day** 10; **extra** +10 per press; desired
  retention 0.9; day starts at 04:00 Australia/Brisbane; FSRS fuzz off so every device agrees.
* **Import**: `tools/import_anki.py` reads a *copy* of the Anki collection read-only, decks Friends (text/audio)
  and Don't Starve (text/audio), dedupes by Korean. `tools/import.mjs` posts the words to `POST /admin/words`
  (dry run unless `--apply`), skipping words the vocab API says are known and phrase entries. **Scheduling history
  is not imported**: every word starts as new (Anki's history belongs to different cards and sentences).
* **App name** Malmun (말문, "the opening of speech"); repo and package stay korean-srs.
* **Android auth is a device token, not Firebase**: registering an Android Firebase client needs a SHA-1 and console
  steps, and Google sign-in cannot be tested on an emulator. Instead the signed-in website (Settings, Devices) makes
  a random 32-byte token `mlm_...`, shown once as a `korean-srs://pair?...` link, stored hashed in D1, revocable,
  and valid only for the study routes.
* **Kiwi runs in `tools/`, not in the Worker** (the 93 MB model cannot run in a free Worker: size and CPU limits).
  Sentence generation runs in the cloud on GitHub Actions (`.github/workflows/malmun-sync.yml`: every 2 hours, on
  demand, or when a new learning word appears if `GITHUB_DISPATCH_TOKEN` is set), or on the Mac with `malmun-sync`.
  Both report progress to the Worker, so the Words page shows the run and each word's stage. The repo and its
  Actions logs are public, so in CI the tools print only counts, never words or sentences.
  Each sentence is stored with its Kiwi lemma list, and **serve-time revalidation** checks that stored list
  against the current vocab cache (a word Alex stops knowing removes its sentences from rotation).
* **Worker to vocab-api through a service binding**: a Worker cannot fetch another Worker of the same account over
  the public workers.dev URL (404).
* Lemmas follow the Smarter Subtitles extension's `lib.wordSegments` (grammar patterns merged, 하다 verbs whole),
  so the same word means the same thing everywhere.

## Word popup (listening answer)

After "Show answer" on a listening card each word of the sentence is coloured by its state and tappable (website: hover or tap;
Android: tap, a particle maps to its word). A popup/bottom sheet shows the lemma, English meaning, hanja per character, the state and
Known / Learning / Unknown buttons. Data comes with the card (`prompt.segs`/`prompt.words`, see `shared/api-contract.md`); a change calls
`POST /words/:lemma/state`, recolours every saved card showing the word, and shows "Pushed back: needs N days (was M)" when a known-by-reviews word was set to learning.

Decisions:
* **Colours** (same hues as the website): unknown amber, learning green with an underline, probably known underlined plain, ignored muted, known plain.
  Android uses darker variants of amber and green on a light theme.
* **Probable look**: dashed underline on the web, plain underline on Android (no dashed text decoration in Compose); label "Probably known (reviews)". No button is pressed for probable or ignored.
* **Button wording**: Known, Learning, Unknown.
* **Card placement**: the card is always below the word (above it covered the sentence); in a short window it takes the space that is left and scrolls (min 120 px; opening a meaning keeps the scroll position).
* **Meanings**: one meaning is open at a time; the opened meaning shows its English definitions and its own hanja (spelling, then a row per character with links). The state is not repeated above the Known / Learning / Unknown buttons (the pressed one says it); only "Probably known (reviews)" and "Ignored", which press no button, are written out. `glosses.<lemma>.hanja` holds the character details of the spellings of the meanings (up to 4).
* **Android UI overhaul reverted (2026-12-21)**: Alex found the phone app "broken and weird" after it (black strip at the very top, nothing matched), so `android/` is back to the state of `ed26a96`. The overhaul is in git history (`6c37c11` .. `fe40382`) and can be re-applied piece by piece: word-joiner line breaks, nearest-word tap targets, dialog popup, huge Play button, the reload fix (`keepIfSame`), green Correct, persistent text field, top navigation.
* **Website equivalents**: the answer sentence and diff use `word-break: keep-all` with a larger line height; a correct spelling shows a large green "✓ Correct", green answer text and a green-tinted answer area; "Not quite" is in the error colour.
* **Home screen** (2026-12-21, Alex: "more like Anki"): the app and the website open on a home screen with Mixed / Spelling / Listening rows and their new / learning / review counts (`GET /overview`), today's numbers, and Stats / Options. Choosing a row starts studying that way; Back (or "‹ Home" / "‹ Study") returns. The Android bottom navigation bar and the website's tabs are gone. Nothing plays behind the home screen. On Android a refill that brings back the card on screen leaves it and its audio alone (`sameCard`).
* **Answer sentence (Android)**: words never break across lines (U+2060 word joiners between the letters of each space-separated chunk, `WordJoin.kt`, offsets mapped back for taps), 1.6x line height; a tap goes to the nearest word within 24 dp (`nearestWord`), and a tap near no word replays. Tapping a word opens a centred popup (Dialog, rest dimmed) instead of the bottom sheet.
* **Big Play (Android, like the Anki audio cards)**: before the answer, nearly the whole screen is the Play button (Slow is a small chip above it; Show answer is a tall full-width button). After it, a tap on any empty part of the answer area replays (words still open their card, links still open) and a wide 72 dp Play button sits above Hide sentence / Again / Good.
* **Review screen (Android, 2026-12-22)**: one header line: back arrow, the counts in Anki colours with the current card's kind underlined and named (as in the extension's review panel), a quiet cloud symbol for sync (done / uploading with a count / offline; tapping it still syncs), undo, menu. No card-type or deck label. No Slow button: holding Play (or the answer area) plays slowly. While the first autoplay loads, the big Play button shows a spinner and ignores taps. The answer is centred under small headings (Korean, English, Word, Origin) with Rehide next to Replay. The word popup starts with the sentence (the word marked, tap another word to switch), and every meaning is shown open with its definitions and hanja (definitions no longer cut at 90 characters: `MAX_DEF` 400 in tools/dict.mjs, all sentences backfilled).
* **Speed and prefetch (2026-12-22)**: `/sync/batch` picks every listening card's sentence with two queries in total (was two per card) and runs its independent reads together; `/stats` too (batch ~1.3 s -> ~0.6 s, stats ~0.7 s -> ~0.45 s, from Korea). The app fetches the other modes' batches and their audio in the background when it opens (`prefetchModes`), so choosing a mode on the home screen shows a card at once; a fresh batch then replaces the queue behind the card on screen (`keepFront`).
* **Better stats** (2026-12-23): the Stats screen (app and website) shows Again answers in red inside each day's bar, retention (share of Good on review cards, spelling and listening apart; a review-card answer is one a day or more after the card's last answer) and the 10 words answered Again most often in the last 30 days. `/stats` gets them from the reviews query it already ran.
* **Anki-style stats** (2026-12-23): the Stats screen (app and website) has a Both / Spelling / Listening filter and the sections Anki shows: Today, Future due (1 month / 3 months / 1 year), Calendar heatmap with streak, Reviews per day by card type (learning / young / mature / relearning, as count or as time), Card counts, Intervals, Card memory (difficulty, stability, retrievability and their averages), Hourly breakdown, Answer buttons, Added (new cards per day) and True retention (today to all time, young and mature). The app and website send how long each answer took (`ms`, from showing the card to answering, capped at 60 s); older reviews have no time, so the Time view says "Not recorded before <date>". `GET /stats` adds these fields next to the old ones (per kind; the filter is applied on the device, so changing it never reloads) and caches the aggregate over the review log until a new review arrives. Fields are in `shared/api-contract.md`.
* **Playback (Android)**: tap = from the start; press and hold = what is playing slows down where it is (or starts slowly), back to normal speed on release, once per hold. While it plays the Play symbol is a restart arrow, and a thin bar (not interactive) shows how far along it is. Only the Play / Replay buttons play: blank space on the answer does nothing. Undo (back arrow) sits left of Show answer, as Rehide (back arrow) sits left of Replay; the header has a home icon, and its undo icon only on spelling cards.
* **Undo banner, layout (2026-12-22)**: after Undo a slim banner just below the header says "Undid 삽 · Good" with Redo (gives the same answer again; swipe sideways or wait 8 s to dismiss); no snackbar over the buttons. Hidden answer: Undo sits in the big Play button's bottom-left corner and the button curves around it (`NotchedShape`), Show answer has the bottom row. Answer shown: Rehide in exactly Undo's place and size, Replay to its right at the same height, Again / Good in the bottom row. Replay shows as soon as the playback clock reaches the end. The bottom row is 88 dp tall. The playback bar starts when the player first reports a position and corrects drift by speeding up or slowing down for half a second (never stopping).
* **Trimmed audio (2026-12-22, redone 2026-12-26)**: every sentence's mp3 has the silence at its start and end cut off so the sound starts with playback and the progress bar matches what is heard. 2026-12-26 measurement: ~10% of clips opened with 0.3 to 0.7 s of faint hiss (about -40 dBFS) that the old fixed -45 dB cut missed, and ~35% ended with more than 160 ms of quiet tail. `tools/trim.mjs` finds the voice with a threshold that follows the clip's loudest 10 ms window (peak - 30 dB, limited to -45...-32 dBFS) and keeps 40 ms before and 120 ms after it; a clip within 40 ms of that padding is left alone, so cutting is idempotent (a cut clip measures clean; same bytes back, never re-encoded). **New clips**: `generate.mjs` cuts every clip it synthesizes (Mac `malmun-sync` and the GitHub run alike; a test checks no tool calls `synthesize` without it). **Existing clips**: `tools/trim-audio.mjs` measures every stored clip and replaces the ones that need it through Worker route `PUT /admin/audio-trimmed/:id`, which first copies the old audio to R2 `audio-orig/<id>-<etag8>.mp3` (never overwritten, never served; an older Worker without the route answers 404, so nothing is replaced without a backup). It is a manual tool now (no scheduled job: generation already cuts every new clip); run it only after changing the cutting rule, with the Worker route deployed. Undo one clip: `wrangler r2 object get korean-srs-audio/audio-orig/<...> --remote --file x.mp3`, then `PUT /admin/audio/<id>`. The app's audio cache folder (`audio-3`) and the website's Cache API name (`korean-srs-audio-3`) changed so old copies are not used; bump them again if the cutting rule ever changes.
* **Phrases (2026-12-22)**: a phrase (자체 휴강) is an entry like a word in the vocab API (lemma whitespace runs become one space there) and in Malmun. The generator reads the phrase's parts with Kiwi (자체 + 휴강) and merges them back into the phrase wherever they come one after another (`kiwi-check mergePhrase`), so the target is found and its parts are not words that must be known; the popup gets one span for the phrase (`segments mergePhraseSpans`) and, when the dictionary lacks it, its parts' meanings. Spelling: a phrase is right with or without its space (typein grade on both platforms, `shared/typein-cases.json`).
* **Adding learning words: `malmun-sync`** (Alex runs it when he wants new words; no daily job, the launchd agent was removed): adds what the vocab API has as learning but Malmun lacks (newest marks first, `--max 20` by default; English from the dictionary, else Gemini `englishFor`; hanja origin only with one clear dictionary spelling), then `generate.mjs --all-learning --per-word 15` (also fills words that became learning when first studied). `--dry-run` shows what would be added. Every run logs to `~/Library/Logs/malmun-sync/<date-time>.log` (`latest.log` = newest). Script `tools/malmun-sync` (zsh, linked into `~/.local/bin`) around `tools/sync-learning.mjs`.
* **Listening-only new cards**: studying Listening only, a new word can start with its listening card (it needs sentences); Mixed still starts with spelling.
* **Word state changes are instant (Android, 2026-12-22)**: Known / Learning / Unknown in the popup recolours at once and is queued as an `Op("state")` (one pending change per word), sent with the review queue (offline too); the server's answer sets the final state and any push-back note (`Controller.onWordState`). The popup keeps the sentence, word and Dictionary link fixed at the top and the buttons fixed at the bottom; only the meanings scroll; at most 72% of the screen tall. Spelling cards have the same small centred headings (English, Hint, Korean, Origin).
* **A different sentence each time (2026-12-22)**: a listening card carries all its word's other valid sentences (`prompt.alts`, unseen first, up to 20); when it comes back in a session (Again, a learning step) the next one plays (`nextSentence` on both clients), and the audio of the next two is downloaded ahead. A sentence repeats only once every sentence of the word has been heard. Alts carry no word data (it made the batch 3x slower): clients fetch segs/words for them with `POST /sentences/words` after each batch.
* **Checked spelling answer**: one panel. Right: "✓ Correct" and the word, all green. Wrong: "✗ Not quite", "You typed" (wrong letters red, struck through) above "Answer" (missed letters amber). Origin notes link every hanja character to its korean-dict page, as on the Anki cards.
* **Website: spelling off, Hide answer, ⋮ menu, reviewing-ahead banner, Fix word split** (2026-12, same behaviour as Android): on a spelling question, Undo (left) and "No spelling" sit in a row above the input (`POST /words/:lemma/spelling`, ops `spelling_off`/`spelling_on` in `offline.js`; Undo right after drops the unsent op or sends `spelling_on`; any answer or other card action ends that undo). On a checked spelling answer the top-left button is "Hide answer" (key `h`): back to the input with the typed text kept. The ⋮ button in the counts row opens "Add N new cards" (works any time, keeps the card on screen) and, on a listening answer, "Fix word split" (dialog in `split-fix.js`/`app.js`: join/split toggles per chunk, word field for a joined run, Reset to default; saved by `POST /split-fixes`, other saved sentences with the chunk are refreshed with `POST /sentences/words`). A banner "Reviewing ahead: due in 8 min. Click to study 10 more new cards." shows for a not-yet-due card when no new card is left; a click adds N. The Words page shows `S off` and a Turn spelling on/off button (online only).
* **Hide sentence**: a small button above Again and Good (website key `h`, Android button) hides a revealed listening sentence again; audio and the 1 / 2 keys still work.
* **Website word popup parity (2026-12-23)**: Known / Learning / Unknown on the website apply at once and are queued like on Android (`offline.js queueWordState`, op `state`, one per word; works offline; the server's answer and push-back note arrive through `hooks.onWordState`). The card is a fixed head (word + Dictionary link), a scrolling body with every meaning expanded (definitions + hanja, nothing to click open) and a fixed foot (buttons, Ask AI, notes); the sentence stays visible above it. A returning listening card plays the next `prompt.alts` sentence (Playwright `test_listening_rotation`).
* **Meanings list** (like the Smarter Subtitles popup, `lib.meaningList`): each word carries up to 8 dictionary meanings `meanings: [{g gloss, p part of speech, d English definitions (max 2), h the homonym's hanja or a loanword's origin}]`, ordered with the parts of speech Kiwi read the word as first. The popup shows them as a numbered list; tapping a meaning with definitions opens them. `en` (short gloss) is the fallback for older sentences. Per-meaning hanja fixes homonym mix-ups (왜 "Japan" has 倭, "why" has none). Built by `tools/dict.mjs` `meanings()` at generation/backfill time (`node backfill-words.mjs --all` redoes every sentence).
* **Payload size**: about 2 KB per listening card with meanings; stored in D1 (`sentences.words`, limit 20000 chars; `tools/segments.mjs` shortens the lists of the other words first when a sentence is too big).
* **Spelling card excluded**: the answer is the word itself, so there is nothing to look up.
* **Offline**: changes need the server; offline the buttons are disabled with "Connect to change" and nothing is changed or queued. Already saved cards show the data they were fetched with, recoloured after any change made on the device.
* **Server writes**: the route writes to the vocab API only when `VOCAB_WRITE=on`; tests use the fake vocab API in `server/test/fixture.mjs` only.

## Word senses and variants

A word can be studied by one specific meaning. Decisions:

* **D1, identity in the vocab API.** Table `variants`, primary key `(lang, lemma, sense)`, with `sense` = `kr<entryId>.<n>` (기초사전), `od<target>` (우리말샘) or `c<base36 fnv1a>` (custom meaning). Routes `GET/PUT/DELETE /variants`. Variants are not in `/words`, `/effective` or `/export`, so the Smarter Subtitles extension is unaffected.
* **D2, identity in Malmun.** A variant is a word of its own keyed `<base>#<sense>` (e.g. `사과#kr15830.1`) in every table and card id (`<key>:<kind>`, split at the last `:`). Its reviews never touch the base word. The real Korean word is `baseOf(key)` (the part before `#`).
* **D3, spread rule.** An ordinary dictionary-derived word (no note, not a phrase, not Gemini-glossed) with 2 or more distinct glossed senses (at most 4, dictionary order) has its sentences spread over them, least-covered sense first. Its spelling prompt English becomes the glosses joined with `; `.
* **Usage shares (weighted spread).** Senses are not equal: Gemini estimates what percent of everyday use each sense accounts for (`estimateShares`, `tools/gemini.mjs`: ONE request for all words that lack shares, 25 words per request, temperature 0, run by `generate.mjs` before any sentence is written; a word whose estimate fails sits out the run). Shares are stored with the senses (`words.senses` `[{g, d?, share}]`, `POST /admin/words`). Sentences are allocated in proportion to the shares (`assignSenses`: every covered sense at least 1, then the sense furthest below its share; existing sentences are kept and top-ups follow the shares); a sense under 10% is dropped from the spread (it can still be learnt as a variant), the spelling prompt lists only the covered senses, most common first, and the listening rotation (`pick`, `interleaveSenses`) favours common senses and plays a rare sense only when nothing else is left. Existing spread words get shares on their next sync. The Words detail shows each sense's share beside its sentence count.
* **D4, keeping a variant's sentences on its sense.** The prompt names the sense and the other senses to avoid; each candidate reports the sense number (gate 1) and one batched Gemini call per round re-checks every sentence (gate 2). Both must say the variant's sense.
* **D5, hints.** A variant's spelling card shows its gloss; the answer is the base word. A word and its variants share one spelling, so they are never each other's rivals.
* **D6, other rules.** Variant status writes go to `PUT /variants/<base>/<sense>`. A variant deleted in the API (korean-dict's Remove) is purged from Malmun once `GET /variants?lemma=<base>` confirms it is gone (earlier versions suspended it as `variant removed`; such rows still come back if the key returns). A word or variant can also be deleted in Malmun (see Deleting a word). Clients strip `#...` for the dictionary link and show the base word with "separate meaning: <gloss>". Listening answers show "Meaning here: <sense>" when the prompt has `sense`.

Clients (website and Android): the Words row shows the base word, the gloss and a "separate meaning: ..." line; the answer panel shows "Meaning here: ..."; the popup title is the base word with the meaning and its dictionary link has no `#sense`. The new fields are optional with defaults, so old saved cards and old Workers still load (tests: `docs/test/offline.test.mjs`, `ApiContractTest`).

Tests: `./scripts/test-all.sh`. A variant is created in the vocab API only by korean-dict (its entry page) or by hand; the tests use fake APIs and never touch the real account.

## The Words page (condensed)

A summary card at the top: a donut of the learning words by segment (Learning and Review cards of studied words, Up next, Not new yet = learning in the vocab API but no cards or no sentences yet, Problems, Suspended) with a legend of counts. Tapping a slice, a legend entry or a chip filters the list to that segment; tapping again clears it. A search box matches the word, its English, a separate meaning's gloss and sense glosses (Korean with or without spaces) and shows where each match is (segment, card states, next due, queue position, generation stage). The list is one compact line per word (segment dot, word, English, S and L card badges, nearest due or queue place); tapping a row opens card states, sentences, the stage, a small Senses block (sentences per sense, separate meanings, link to the base word) and Move to front / Suspend / Delete. The run panel is one row. Segments, search and order are the same on the website (`docs/words-view.js`) and Android (`ui/WordsMath.kt`), tested from `shared/words-segments.json`. `GET /words` only gained the per-word `senses` counts.

## Spelling off and split fixes (migration 0011)

* **Spelling off** (`cards.suspended`, `POST /words/:lemma/spelling`): for a word whose spelling Alex practises elsewhere. One card flag, not a word state: the word stays `learning`, the vocab API is not touched, the card is never served and counts as suspended in stats. The listening card may open first (as in listening-only mode), is not buried by the off card, and alone decides known/learning.
* **Split fixes** (`split_fixes`, `POST /split-fixes`, `src/split.js`): a corrected split of a space-delimited chunk of a sentence (발 + 밑 -> 발밑), keyed by the chunk text without edge punctuation and stored relative to the chunk start, so one fix corrects every sentence containing the chunk. Applied when the word data is served (`wordsPrompt`), so the stored sentences are never rewritten and resetting a fix (`segs: null`) restores Kiwi's split. A merged word's gloss is one short Gemini answer (fallback: the replaced parts' glosses joined with " + "); its known/unknown state is read from the vocab data at serve time. The table is read whole once per batch (a few rows; expected to stay under a few hundred, if it grows move it into a `syncedCopy`).
* Migration number: production already has `0010_blame` (from the experimental branch) that main lacks, so this one is `0011`.

## Deleting a word

Alex: "What if the user accidentally adds a word and wants to delete it?" Delete removes a word everywhere it was tracked: the vocab API row and note, and in Malmun the word, its cards, review events (stats replay without it), sentences and their audio in R2, generation progress and pending status writes; a base word takes its variants with it. Hard delete in D1 and R2 (D1 Time Travel keeps 30 days), because the review log is the source of truth and a soft delete would keep the history Alex asked to remove. Routes `GET /words/:lemma/delete-info` (counts for the confirm dialog) and `DELETE /words/:lemma` (see shared/api-contract.md). The vocab API is called first, so a failure changes nothing and a `learning` row never survives to be added back by `sync-learning`. **Races:** a 30-day tombstone table (`deleted_words`) makes `POST /admin/words` skip a word deleted at or after the snapshot a sync run read (`snapshot_at`, sent by tools/sync-learning.mjs), `POST /admin/sentences` and `/admin/sync/words` skip a tombstoned word that has no word row, and `POST /words/:lemma/state` answers 404 to a queued op without an `at` newer than the delete; a later real re-add (newer snapshot or state op) clears it. Review events sent offline for a deleted card are rejected as `unknown card`. A delete made in the vocab API (korean-dict Remove) is mirrored here (see the contract). Website and Android: Delete in the word's detail on the Words page with a confirm dialog that names the counts; offline it is disabled.

## Operations

* **Generate sentences**: `cd tools && node generate.mjs --all-learning` (or `--words 삽,숯`, `--per-word 12`,
  `--max-words N`, `--dry-run`). Idempotent: only words below the target get new sentences. A listening card is
  shown only when its word has a sentence with audio. To schedule it, a launchd agent running that command daily
  works (not set up).
* **Word popup data** (`sentences.words`, migration 0002): `generate.mjs` stores each new sentence with word spans
  (`segs`: UTF-16 offsets, a word with its particle is one span), an English gloss and hanja per lemma (from the
  korean-dict data, `DICT_DATA`, default `~/projects/korean-dict/data`). `cd tools && node backfill-words.mjs`
  (`--dry-run`, `--limit N`, `--all` to redo every sentence) fills older sentences; it only writes Malmun's D1.
  Word state (known / probable / learning / unknown) is never stored: the Worker adds it when it serves a batch.
  Known limit: a word's hanja come from the 기초사전 homonyms whose meaning is in the gloss, so a homonym can show a
  hanja that fits another meaning (왜 shows 倭). Real example (production): `나무에 핀 꽃 가시를 조심하세요.` has
  segs `[[0,3,"나무"],[4,5,"피다"],[6,7,"꽃"],[8,11,"가시"],[12,17,"조심하다"]]`, 가시 = "needle; visibility" `可視`.
* **Import words**: `cd tools && python3 import_anki.py` (Anki closed or not, it copies the file) then
  `node import.mjs` (dry run) and `node import.mjs --apply`.
* **Deploy the Worker**: `cd server && npx wrangler deploy`. Logs: `npx wrangler tail`. Migrations:
  `npx wrangler d1 migrations apply korean-srs --remote`.
* **Deploy the site**: commit (the hook stamps `docs/version.js`) and `git push origin main`; Pages serves `/docs`.
  Check https://alexknight0.github.io/korean-srs/version.js.
* **Pair a phone**: sign in on the website, Settings, Devices, Pair, open the link on the phone. Revoke there too.
* **Install the Android app**: `cd android && ./run.sh [serial]` with the phone on USB debugging.
* **Backups**: `cd server && npx wrangler d1 export korean-srs --remote --output malmun.sql` (the review log is
  everything; card states are recomputed from it). D1 Time Travel keeps 30 days. Audio can be regenerated.
* **Dry-run writes**: `VOCAB_WRITE = "on"` in `server/wrangler.toml` sends known/learning to the vocab API; set any
  other value and redeploy to record them only (`GET /admin/outbox` shows both).
* **Smoke test**: `node tools/smoke-vocab-write.mjs` makes one no-op PUT on the real vocab API (same status,
  source, inferred and time, expects `applied:false`) and one `POST /admin/vocab-refresh` on the deployed Worker.
* **Costs** (all inside free tiers): Workers free plan 100k requests/day; D1 free 5M row reads and 100k row writes
  per day, 5 GB; R2 free 10 GB and 1M writes/month, downloads free; Chirp 3 HD free tier 1M characters/month; Gemini
  `gemini-3.1-flash-lite` costs a fraction of a cent per word. Usage so far (`tools/out/usage.jsonl`): Gemini 12
  requests, ~91.6k input and ~6.1k output tokens; TTS 61 requests, 1,176 characters. One word costs ~10k input
  tokens and ~10 TTS requests of about 20 characters each. The vocab refresh re-reads ~4k cached rows every 30 min
  (reads only).

## Testing

`./scripts/test-all.sh` runs: server unit tests and the integration runner (two `wrangler dev --local` instances
with a fake vocab API and fake Google keys), tools tests, web type-in tests, the Playwright end-to-end suite (local
Worker, fake Firebase, site served at `/korean-srs/`) and the Android JVM unit tests plus a debug APK build.
Nothing in the tests touches the real vocab API, Anki or production.

## Limitations, verified and not verified

Verified:
* All test suites (`scripts/test-all.sh`) pass.
* Deployed Worker: `GET /health` answers `{"ok":true}`; authenticated `/stats`; `POST /admin/vocab-refresh` reads
  the real vocab API through the service binding with the deployed secret.
* One no-op PUT on the real vocab API answered `applied:false`.
* Generation on 6 real learning words (60 sentences with audio in prod); the mp3 downloads from the Worker.
* Website deployed on Pages, version.js matches the pushed commit; Playwright covers review, hints, undo, offline
  queue, settings, stats, pairing against a local Worker.
* Android on the emulator against a local Worker: pairing link, spelling card with hint, undo, listening autoplay
  and replay, offline answer then sync after airplane mode. Word popup on the emulator (local fixture Worker and fake
  vocab API): coloured answer sentence, tap 책을 opens the sheet with meaning and hanja, Unknown sent one PUT to the fake vocab API and recoloured the word.

Not verified:
* Word popup: the push-back message on Android (only unit-decoded; the website test covers the delay flow), real touch use on a phone, and any write to the production vocab API.
* Real Google sign-in on the website (headless tests use fake Firebase) and the website calling the production
  Worker cross-origin (CORS is in the code, not exercised).
* The Android app on a real phone, against the production Worker, pairing from a real website session, and a release build.
* Sound on real hardware (the emulator ran without audio; web tests spy on `play()`); Korean IME typing on Android.
* A real review on production, so no real known/learning write from the app to the vocab API yet (the first review
  that introduces a word will PUT `learning` if the vocab API has no status for it).
* Cloudflare free-tier limits under real daily use.

Known limitations:
* Words need sentences before their listening card appears; run `generate.mjs --all-learning` when words become learning. Until then their listening cards are
  skipped (`needs_sentences` in the batch).
* A permanently rejected event batch (HTTP 400) would block a client's queue.
* Suspend, I know and Bad sentence need the network (they are queued offline) and are not undoable.
* On Android, after Undo of a spelling card the text field keeps the previous text.
* The first smoke-test run (before the script repeated `at`) rewrote the vocab API row of 구라: status stayed
  `learning`, but `source` changed from `smarter-subs` to `korean-srs` and `updated_at` moved (2 history events).
