-- Phase 2 手机端异常定位：用户主动反馈。ticket_id 是面向用户的 FB-XXXXXX。
-- note 只存用户补充说明（脱敏截断）；已关闭反馈保留 30 天。
CREATE TABLE IF NOT EXISTS support_tickets (
  ticket_id text PRIMARY KEY NOT NULL,
  incident_id text,
  subject text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL,
  closed_at timestamptz
);

CREATE INDEX IF NOT EXISTS support_tickets_incident_idx
  ON support_tickets (incident_id);

CREATE INDEX IF NOT EXISTS support_tickets_subject_created_idx
  ON support_tickets (subject, created_at);

CREATE INDEX IF NOT EXISTS support_tickets_status_created_idx
  ON support_tickets (status, created_at);
