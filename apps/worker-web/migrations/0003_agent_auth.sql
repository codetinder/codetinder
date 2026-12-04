-- Agent credentials as ciphertext only: the key stays in the repository's GitHub Actions secrets, so
-- nothing stored here opens one.

CREATE TABLE agent_auth (
  project_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  epoch TEXT NOT NULL,
  generation INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Uploads waiting for someone with write access to approve them in the browser. Anyone may create
-- one, so each is short-lived, and its ciphertext is cleared as soon as it is decided.
CREATE TABLE agent_auth_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  mode TEXT NOT NULL,
  epoch TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  user_code TEXT NOT NULL,
  poll_token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_agent_auth_requests_expires_at ON agent_auth_requests (expires_at);

CREATE INDEX idx_agent_auth_requests_project_status
  ON agent_auth_requests (project_id, status, expires_at);
