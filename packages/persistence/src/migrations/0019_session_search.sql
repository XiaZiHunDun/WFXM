-- P14-B: 会话历史检索。
--
-- 检索目标选 butler_sessions 而不是 messages：只有 butler_sessions 同时带有
-- user_id / project_id，能满足“不能跨 owner 召回”的隔离要求；messages 表
-- 通过 conversations 也拿不到 owner。
--
-- search_vector 把转录（messages）与滚动摘要（summary）合成一个 tsvector，
-- 供 GIN 索引加速英文/词级检索。中文没有内置分词器，查询层会同时用 ILIKE
-- 子串匹配兜底，所以这里不追求分词质量。
ALTER TABLE butler_sessions
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      coalesce(messages::text, '') || ' ' || coalesce(summary, '')
    )
  ) STORED;

CREATE INDEX IF NOT EXISTS butler_sessions_search_idx
  ON butler_sessions USING gin (search_vector);

-- 降级到 ILIKE 时按 owner + 时间取最近会话，避免全表排序。
CREATE INDEX IF NOT EXISTS butler_sessions_user_updated_idx
  ON butler_sessions (user_id, updated_at DESC);
