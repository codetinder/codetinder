-- Agent credentials moved from symmetric keys to per-repo X25519 sealed boxes in CLI 0.4.0.
DELETE FROM agent_auth;
DELETE FROM agent_auth_requests;
