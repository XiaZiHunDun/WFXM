-- M5: structured durable memory fields (memoryKind, canonicalKey, payload).
ALTER TABLE durable_memories
  ADD COLUMN IF NOT EXISTS memory_kind text NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS canonical_key text,
  ADD COLUMN IF NOT EXISTS payload jsonb;

CREATE INDEX IF NOT EXISTS durable_memories_subject_canonical_idx
  ON durable_memories (subject, canonical_key)
  WHERE canonical_key IS NOT NULL;