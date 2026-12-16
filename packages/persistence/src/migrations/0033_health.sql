-- Phase 20 P1：本地健康档案（手工记录）。纯本地状态，不接入外部运动设备或健康平台。
-- value1 保存主数值（血压为收缩压）；value2 仅血压的舒张压使用。
CREATE TABLE IF NOT EXISTS health_entries (
  entry_id uuid PRIMARY KEY NOT NULL,
  subject text NOT NULL,
  kind text NOT NULL,
  value1 double precision NOT NULL,
  value2 double precision,
  unit text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS health_entries_subject_occurred_idx
  ON health_entries (subject, occurred_at DESC);

CREATE INDEX IF NOT EXISTS health_entries_subject_kind_occurred_idx
  ON health_entries (subject, kind, occurred_at DESC);
