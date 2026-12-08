-- Durable inbound delivery receipts for the WeChat/C turn pipeline.
-- response_json intentionally contains the owner-visible reply so a retry can
-- replay the first HTTP response. Treat it as business data: protect database
-- backups/exports with the same controls as chat history. It never contains
-- the raw inbound message or provider credentials.
CREATE TABLE IF NOT EXISTS inbound_receipts (
  channel text NOT NULL,
  message_id text NOT NULL,
  conversation_id text,
  status text NOT NULL,
  request_hash text,
  response_status integer,
  response_json jsonb,
  response_hash text,
  route text,
  lease_owner text,
  lease_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  completed_at timestamptz,
  PRIMARY KEY (channel, message_id),
  CONSTRAINT inbound_receipts_status_check
    CHECK (status IN ('processing', 'completed', 'failed'))
);

CREATE INDEX IF NOT EXISTS inbound_receipts_status_lease_idx
  ON inbound_receipts (status, lease_until);

CREATE INDEX IF NOT EXISTS inbound_receipts_conversation_idx
  ON inbound_receipts (conversation_id, created_at);
