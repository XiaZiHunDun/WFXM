-- M6: link confirmed replacement to prior memory row.
ALTER TABLE durable_memories
  ADD COLUMN IF NOT EXISTS supersedes_memory_id uuid;

CREATE INDEX IF NOT EXISTS durable_memories_supersedes_idx
  ON durable_memories (supersedes_memory_id)
  WHERE supersedes_memory_id IS NOT NULL;