-- Malmun (korean-srs) schema. The reviews table is the append-only source of truth; the cards
-- columns are a cache that can always be rebuilt by replaying a card's events.

CREATE TABLE words (
  lemma TEXT PRIMARY KEY,
  english TEXT NOT NULL,
  origin TEXT,
  deck TEXT,
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'active', 'suspended')),
  reason TEXT,                 -- why suspended: 'ignored' (suspend) or 'known' (I know this word)
  introduced_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE cards (
  id TEXT PRIMARY KEY,         -- lemma || ':' || kind
  lemma TEXT NOT NULL REFERENCES words (lemma),
  kind TEXT NOT NULL CHECK (kind IN ('spelling', 'listening')),
  fsrs_json TEXT,
  due INTEGER,
  stability REAL NOT NULL DEFAULT 0,
  state INTEGER NOT NULL DEFAULT 0,   -- ts-fsrs State: 0 new, 1 learning, 2 review, 3 relearning
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  last_review INTEGER,
  first_review_at INTEGER,     -- first non-cancelled review (new-card limit counts by this)
  buried_day TEXT
);
CREATE INDEX cards_lemma ON cards (lemma);
CREATE INDEX cards_due ON cards (state, due);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,         -- client UUID (idempotency key)
  card_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'passive', 'undo')),
  rating INTEGER CHECK (rating IN (1, 3)),
  at INTEGER NOT NULL,
  undoes TEXT,
  device TEXT,
  sentence_id TEXT,
  typed TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX reviews_card ON reviews (card_id, at);
CREATE INDEX reviews_undoes ON reviews (undoes);
CREATE INDEX reviews_at ON reviews (at);

CREATE TABLE sentences (
  id TEXT PRIMARY KEY,
  lemma TEXT NOT NULL,
  ko TEXT NOT NULL,
  en TEXT NOT NULL,
  lemmas TEXT NOT NULL,        -- JSON array of every lemma in the sentence
  extras TEXT NOT NULL DEFAULT '[]',   -- JSON array, at most 1 word allowed to be outside the known set
  audio_key TEXT,
  voice TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'bad')),
  created_at INTEGER NOT NULL
);
CREATE INDEX sentences_lemma ON sentences (lemma, status);

CREATE TABLE sentence_seen (
  lemma TEXT NOT NULL,
  sentence_id TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX sentence_seen_lemma ON sentence_seen (lemma, cycle);

CREATE TABLE vocab_cache (
  lemma TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  via TEXT,
  updated_at INTEGER
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE status_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lemma TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  force INTEGER NOT NULL DEFAULT 0,   -- explicit user action (unsuspend) may replace 'ignored'
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  dry INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX outbox_pending ON status_outbox (sent_at);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE extra_new (day TEXT PRIMARY KEY, n INTEGER NOT NULL);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
