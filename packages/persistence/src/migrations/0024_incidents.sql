-- Phase 1 手机端异常定位：用户可见失败的结构化记录。
-- incident_id 是面向用户的 IN-XXXXXX 编号；detail 只存脱敏 allowlist。
-- 保留 30 天，由 IncidentStore.prune 清理。
CREATE TABLE IF NOT EXISTS incidents (
  incident_id text PRIMARY KEY NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  occurrence_count integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'open',
  stage text NOT NULL,
  error_code text NOT NULL,
  turn_id text,
  message_id text,
  conversation_id text,
  subject text NOT NULL DEFAULT '',
  project_id text,
  task_id text,
  run_id text,
  step_id text,
  tool_name text,
  summary text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  app_version text
);

CREATE INDEX IF NOT EXISTS incidents_subject_created_idx
  ON incidents (subject, created_at);

CREATE INDEX IF NOT EXISTS incidents_conversation_created_idx
  ON incidents (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS incidents_turn_idx
  ON incidents (turn_id);

CREATE INDEX IF NOT EXISTS incidents_status_created_idx
  ON incidents (status, created_at);

-- 去重键：同一轮 / 同一条入站消息的同类失败只累加计数。
CREATE UNIQUE INDEX IF NOT EXISTS incidents_turn_dedupe
  ON incidents (turn_id, stage, error_code)
  WHERE turn_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS incidents_message_dedupe
  ON incidents (message_id, stage, error_code)
  WHERE message_id IS NOT NULL;
