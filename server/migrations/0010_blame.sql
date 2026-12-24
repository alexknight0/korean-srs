-- Per-word evidence and blame for listening answers, and a log of automatic status changes.
-- reviews.eff: the effective rating the scheduler used (1 again, 2 hard, 3 good); NULL = the pressed `rating`. `rating` keeps the
-- pressed button (its CHECK allows only 1 and 3), so stats keep counting what Alex pressed.
ALTER TABLE reviews ADD COLUMN eff INTEGER;
-- A card brought forward by blame (no lapse): replay's due is capped by bring_due until a later review of the card (last_review >= bring_at).
ALTER TABLE cards ADD COLUMN bring_due INTEGER;
ALTER TABLE cards ADD COLUMN bring_event TEXT;
ALTER TABLE cards ADD COLUMN bring_at INTEGER;

-- Observed evidence per word (the prior is NOT stored: it follows the word's current vocab status).
-- a = understood in a sentence, b = blame taken (a share of 1 per sentence at most).
CREATE TABLE word_evidence (
  lemma TEXT PRIMARY KEY,
  a REAL NOT NULL DEFAULT 0,
  b REAL NOT NULL DEFAULT 0,
  n_good INTEGER NOT NULL DEFAULT 0,
  n_blamed INTEGER NOT NULL DEFAULT 0,   -- sentences that blamed the word with a share of at least 0.2
  updated_at INTEGER NOT NULL
);

-- Append-only evidence events (bounded by the cron). outcome: good | blamed | tapped | marked
CREATE TABLE evidence (
  id INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL,
  lemma TEXT NOT NULL,
  sentence_id TEXT,
  at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  share REAL,
  da REAL NOT NULL,
  db REAL NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX evidence_lemma ON evidence (lemma, id);
CREATE INDEX evidence_event ON evidence (event_id);

-- One row per blame-processed listening answer (what happened, so an undo can reverse it).
-- detail = JSON {shares, demoted, brought, ...}
CREATE TABLE answer_blame (
  event_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  result TEXT NOT NULL,
  tap TEXT,
  detail TEXT
);
CREATE INDEX answer_blame_at ON answer_blame (at);

-- Automatic status changes (demotion / promotion) and their reverts. kind: to learning/unknown = demotion, to known = promotion.
-- source: blame | review | probable | revert
CREATE TABLE status_changes (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  lemma TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('demotion', 'promotion')),
  source TEXT NOT NULL,
  why TEXT NOT NULL,
  detail TEXT,
  event_id TEXT,
  undone_at INTEGER
);
CREATE INDEX status_changes_kind ON status_changes (kind, id);
CREATE INDEX status_changes_event ON status_changes (event_id);

-- undo and enqueueStatus look pending writes up by word
CREATE INDEX status_outbox_lemma ON status_outbox (lemma);
