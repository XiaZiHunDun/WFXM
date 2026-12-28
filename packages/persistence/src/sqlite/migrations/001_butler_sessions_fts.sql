-- Phase S: embedded session transcript + FTS5 (parity target for session_search).
CREATE TABLE IF NOT EXISTS butler_sessions (
  conversation_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT,
  messages TEXT NOT NULL,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS butler_sessions_user_updated_idx
  ON butler_sessions (user_id, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS butler_sessions_fts USING fts5(
  conversation_id UNINDEXED,
  user_id UNINDEXED,
  project_id UNINDEXED,
  body
);