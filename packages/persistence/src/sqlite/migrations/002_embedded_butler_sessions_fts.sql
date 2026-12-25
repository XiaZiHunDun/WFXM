-- Embedded full-db: FTS5 + triggers (replaces PG 0019 generated tsvector).
CREATE VIRTUAL TABLE IF NOT EXISTS butler_sessions_fts USING fts5(
  conversation_id UNINDEXED,
  user_id UNINDEXED,
  project_id UNINDEXED,
  body
);

CREATE TRIGGER IF NOT EXISTS butler_sessions_ai_fts
AFTER INSERT ON butler_sessions
BEGIN
  INSERT INTO butler_sessions_fts (conversation_id, user_id, project_id, body)
  VALUES (
    NEW.conversation_id,
    NEW.user_id,
    coalesce(NEW.project_id, ''),
    coalesce(NEW.messages, '') || ' ' || coalesce(NEW.summary, '')
  );
END;

CREATE TRIGGER IF NOT EXISTS butler_sessions_au_fts
AFTER UPDATE ON butler_sessions
BEGIN
  DELETE FROM butler_sessions_fts WHERE conversation_id = OLD.conversation_id;
  INSERT INTO butler_sessions_fts (conversation_id, user_id, project_id, body)
  VALUES (
    NEW.conversation_id,
    NEW.user_id,
    coalesce(NEW.project_id, ''),
    coalesce(NEW.messages, '') || ' ' || coalesce(NEW.summary, '')
  );
END;

CREATE TRIGGER IF NOT EXISTS butler_sessions_ad_fts
AFTER DELETE ON butler_sessions
BEGIN
  DELETE FROM butler_sessions_fts WHERE conversation_id = OLD.conversation_id;
END;