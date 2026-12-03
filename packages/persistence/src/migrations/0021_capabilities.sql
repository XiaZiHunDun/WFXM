-- Phase 15: capability installs + approval requests.
-- Idempotent: safe to re-run on existing databases.

CREATE TABLE IF NOT EXISTS capability_installs (
  id text PRIMARY KEY,
  kind text NOT NULL,
  name text NOT NULL,
  version text NOT NULL,
  scope_kind text NOT NULL,
  project_id text NOT NULL DEFAULT '',
  source jsonb NOT NULL,
  manifest jsonb NOT NULL,
  digest text NOT NULL,
  status text NOT NULL,
  exposure text NOT NULL,
  installed_by text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_error text
);

CREATE UNIQUE INDEX IF NOT EXISTS capability_installs_scope_uniq
  ON capability_installs (kind, name, scope_kind, project_id);

CREATE INDEX IF NOT EXISTS capability_installs_status_idx
  ON capability_installs (status, updated_at);

CREATE TABLE IF NOT EXISTS capability_requests (
  request_id text PRIMARY KEY,
  action text NOT NULL,
  capability_id text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  scope_kind text NOT NULL,
  project_id text NOT NULL DEFAULT '',
  payload jsonb NOT NULL,
  status text NOT NULL,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by text,
  reason text
);

CREATE INDEX IF NOT EXISTS capability_requests_pending_idx
  ON capability_requests (status, created_at);
