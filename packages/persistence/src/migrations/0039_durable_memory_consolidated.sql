-- M7: archive sources merged by consolidation job.
ALTER TABLE durable_memories
  ADD COLUMN IF NOT EXISTS consolidated_into_memory_id uuid;

CREATE INDEX IF NOT EXISTS durable_memories_consolidated_into_idx
  ON durable_memories (consolidated_into_memory_id)
  WHERE consolidated_into_memory_id IS NOT NULL;