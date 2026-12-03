-- Rounds, swipes, claims, OAuth sessions, and publication fencing for the GitHub open beta.
-- 0001_waitlist.sql stays untouched: it holds real visitors' personal data.
-- Multi-host IDs (`gh:<repo_id>`, `gh:<user_id>`) leave room for GitLab CI later without a migration.

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  token_expires_at INTEGER,
  refresh_lease_until INTEGER,
  session_expires_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_sessions_expires_at ON sessions (session_expires_at);

CREATE TABLE claims (
  project_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  run_id TEXT NOT NULL,
  workflow_run_id TEXT,
  claimed_at INTEGER NOT NULL,
  ask_comment_id INTEGER,
  ended_at INTEGER,
  round_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, pr_number, head_sha)
);

CREATE INDEX idx_claims_project_claimed_at ON claims (project_id, claimed_at DESC);

CREATE TABLE rounds (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  round_json TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  learn_ask_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- Covering index for last-50 questions/evidence, per-repo daily round count, and daily byte budget.
CREATE INDEX idx_rounds_project_created ON rounds (project_id, created_at DESC, byte_size);

CREATE TABLE swipes (
  round_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  verdicts_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, user_id),
  FOREIGN KEY (round_id) REFERENCES rounds(id) ON DELETE CASCADE
);

-- Single-row global round-payload counter updated strictly by the AFTER INSERT trigger so retried
-- or rejected batches can never double-count bytes.
CREATE TABLE storage_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes INTEGER NOT NULL DEFAULT 0
);

INSERT INTO storage_stats (id, total_bytes) VALUES (1, 0);

CREATE TRIGGER trg_rounds_after_insert
AFTER INSERT ON rounds
BEGIN
  UPDATE storage_stats
  SET total_bytes = total_bytes + NEW.byte_size
  WHERE id = 1;
END;

CREATE TRIGGER trg_rounds_after_delete
AFTER DELETE ON rounds
BEGIN
  UPDATE storage_stats
  SET total_bytes = MAX(0, total_bytes - OLD.byte_size)
  WHERE id = 1;
END;

-- Fences GitHub proposal/comment publication per (round, ask, kind) so retries are idempotent.
CREATE TABLE publications (
  round_id TEXT NOT NULL,
  ask_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, ask_id, kind),
  FOREIGN KEY (round_id) REFERENCES rounds(id) ON DELETE CASCADE
);
