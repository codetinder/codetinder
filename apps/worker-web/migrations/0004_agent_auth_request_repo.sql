-- Pending CLI upload requests carry owner/repo so the CLI needs no GitHub API call before
-- encrypting; browser approval resolves owner/repo to the immutable gh:<id> written to agent_auth.
-- The AES-GCM AAD dropped projectId in 0.3.0, so clear any pre-0.3.0 ciphertext rows too.
DELETE FROM agent_auth;

DROP TABLE agent_auth_requests;

CREATE TABLE agent_auth_requests (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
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

CREATE INDEX idx_agent_auth_requests_repo_status
  ON agent_auth_requests (repo_key, status, expires_at);
