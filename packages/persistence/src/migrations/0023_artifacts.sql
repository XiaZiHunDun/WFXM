-- 统一产物库：用户上传 / Agent 生成 / 频道缓存。
CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id uuid PRIMARY KEY NOT NULL,
  source text NOT NULL,
  subject text NOT NULL DEFAULT '',
  conversation_id text,
  run_id text,
  project_id text,
  filename text NOT NULL,
  mime_type text NOT NULL,
  byte_size integer NOT NULL,
  sha256 text NOT NULL,
  storage_path text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  expires_at timestamptz
);

CREATE INDEX IF NOT EXISTS artifacts_source_created_idx
  ON artifacts (source, created_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_subject_created_idx
  ON artifacts (subject, created_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_expires_idx
  ON artifacts (expires_at);
