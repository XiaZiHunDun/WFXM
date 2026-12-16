-- Phase 20 P0：本地日程。冲突检测与增删改都在本地完成，不接外部日历。
-- `source` 预留给后续接入的外部日历（local / external），当前恒为 local。
CREATE TABLE IF NOT EXISTS calendar_events (
  event_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  title text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  location text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  status text NOT NULL,
  source text NOT NULL DEFAULT 'local',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS calendar_events_subject_range_idx
  ON calendar_events (subject, starts_at);

CREATE INDEX IF NOT EXISTS calendar_events_subject_status_idx
  ON calendar_events (subject, status, starts_at);
