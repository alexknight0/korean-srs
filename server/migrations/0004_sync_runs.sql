-- Progress of sentence/card generation runs (GitHub Actions or the Mac) for the Words page.
-- sync_runs: one row per run, newest 20 kept. sync_words: only the LATEST stage of each word (bounded by word count).
CREATE TABLE sync_runs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,              -- 'cloud' | 'mac'
  state TEXT NOT NULL,               -- 'running' | 'done' | 'failed'
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  planned INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  run_url TEXT,
  error TEXT
);
CREATE INDEX sync_runs_started ON sync_runs (started_at);

CREATE TABLE sync_words (
  lemma TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,               -- queued | sentences | audio | uploading | done | failed
  n INTEGER,
  total INTEGER,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX sync_words_run ON sync_words (run_id);
