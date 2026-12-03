-- Phase 15 P0: keep one previous version snapshot for upgrade/rollback.
-- Idempotent: safe to re-run on existing databases.

ALTER TABLE capability_installs
  ADD COLUMN IF NOT EXISTS previous_manifest jsonb;

ALTER TABLE capability_installs
  ADD COLUMN IF NOT EXISTS previous_digest text;

ALTER TABLE capability_installs
  ADD COLUMN IF NOT EXISTS previous_content text;
