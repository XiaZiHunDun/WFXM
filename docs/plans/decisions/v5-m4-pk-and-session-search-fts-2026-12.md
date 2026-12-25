# M4 — Project Knowledge 一致性与 `session_search` SQLite FTS 设计

> **状态**：设计稿（2026-12-25）· **依赖**：[`v5-personal-agent-memory-storage-2026-12.md`](v5-personal-agent-memory-storage-2026-12.md) M1–M3 已落地 · **实施归属**：PK 文档/漏网路径随小 PR；**FTS5 实现归属 Phase S**（`BUTLER_V5_DB=sqlite`）

---

## 1. 目标

| 子项 | 目标 |
|------|------|
| **PK 一致** | 同一 Owner 在「切换项目 / 渠道 / 注入 / 工具召回」时，`projectId` 与 PK store 键一致；watch 同步不丢项目边界 |
| **FTS 设计** | Phase S 在 `butler_sessions` 等价行上接 FTS5，与现 PG `tsvector` + ILIKE 查询 **行为 parity**（隔离、排序、降级） |

PGlite 阶段 **不改动** [`butler-session-store.ts`](../../../packages/persistence/src/butler-session-store.ts) 检索逻辑；本文供 SQLite 迁移与 cross-impl 测试用例编写。

---

## 2. Project Knowledge — 职责矩阵

| 场景 | `inbound projectId` 来源 | PK store `projectId` | 实现入口 |
|------|--------------------------|----------------------|----------|
| 微信对话 Loop | 会话元数据 + `getWechatActiveProjectId` 切换 | `resolveProjectKnowledgeInboundProjectId(inbound, env)` | [`knowledge-inject.ts`](../../../apps/api/src/project/knowledge-inject.ts)、[`tools.ts`](../../../apps/api/src/project/tools.ts) `recall_project_knowledge` |
| 微信 `/状态`、项目列表 | 同上 | 同上 | [`project-surface.ts`](../../../apps/api/src/wechat/project-surface.ts) |
| CLI `butler run` | 固定 `projectId: "cli"`（无 catalog 切换） | 映射后 id（默认无 `cli:` 映射则即 `cli`） | [`cli-run.ts`](../../../apps/api/src/bootstrap/cli-run.ts) |
| Watch worker 全量 sync | manifest 内 **显式** `projectId` 字段 | manifest 所列 id，不经 inbound 映射 | [`knowledge-sync.ts`](../../../apps/api/src/project/knowledge-sync.ts) |
| Owner API PK CRUD | 请求体 `projectId` | 直写 store | [`owner-routes/project-knowledge.ts`](../../../apps/api/src/http/owner-routes/project-knowledge.ts) |

**Inbound 映射（单用户）**：`BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP`，默认 `wechat:WFXM`。微信默认 inbound `wechat` → PK 命名空间 `WFXM`；多托管项目应在 catalog + manifest 中对齐 **同一字符串** 或显式配置映射对。

---

## 3. PK 一致性行为契约

1. **切换项目只改 working set，不迁 PK 行**  
   `setWechatActiveProjectId` 仅更新 per-user active id（[`active-project.ts`](../../../apps/api/src/wechat/active-project.ts)）。下一轮 inject / `recall_project_knowledge`（无 `projectId` 参数）自动跟随 **新 active** 经 `resolveProjectKnowledgeInboundProjectId` 解析。

2. **跨项目召回是显式 opt-in**  
   `recall_project_knowledge` 的 `projectId` / `projects` / `*` 参数故意绕过「当前项目」默认；结果带 `[projectId]` 标签（已有）。与 C 层「按 project 隔离」不矛盾。

3. **Watch 不按 active 过滤**  
   `knowledge-watch-worker` 按 env manifest **扫描全部配置项目**；避免「未激活项目文档永远不 sync」。与对话侧「只注入当前项目」并存。

4. **漏网路径（已知，M4 文档化；代码可选增强）**

   | 路径 | 风险 | 缓解 |
   |------|------|------|
   | 切换项目后立刻问文档，watch tick 未跑 | 短时 PK 陈旧 | 依赖 periodic tick；可选后续：切换成功后 `runProjectKnowledgeWatchTick` 一次（须防重入） |
   | CLI `projectId=cli` 与微信 `WFXM` 混用 | 两套 PK 命名空间 | 自托管文档：CLI 托管项目应在 manifest 含 `cli` 或专用映射 |
   | manifest `projectId` 与 `INBOUND_MAP` 目标不一致 | 微信看到 0 条 | `wfxm doctor` 未来对比 catalog ↔ manifest ↔ map（M8 指标） |

5. **会话 `projectId` 与 PK**  
   `butler_sessions.project_id` 在保存时来自 Loop 上下文；`session_search` 可按 `projectId` 过滤（[`butler-session-store.ts`](../../../packages/persistence/src/butler-session-store.ts)）。**不**用 PK store 反写 session；切换项目后旧会话仍保留原 `project_id`（历史检索按会话创建时项目隔离，符合 A 层语义）。

---

## 4. 现网 `session_search`（PGlite）摘要

实现：[`0019_session_search.sql`](../../../packages/persistence/src/migrations/0019_session_search.sql) + `ButlerSessionStore.search`。

- **检索面**：`messages` JSON 文本 + `summary` → `search_vector`（`simple` 配置）。
- **查询**：`plainto_tsquery('simple', $q)` **或** `messages::text ILIKE` **或** `summary ILIKE`。
- **隔离**：`user_id` 必填；可选 `project_id`、`conversation_id`。
- **排序**：`ts_rank` DESC，其次 `updated_at` DESC；FTS 失败整查询 catch → 纯 ILIKE 路径。
- **索引**：GIN(`search_vector`)；`(user_id, updated_at DESC)` 支撑 ILIKE 降级。

**刻意不做**：中文分词；靠 ILIKE 子串兜底（与 Phase 14 P14-B 说明一致）。

---

## 5. Phase S — SQLite FTS5 设计

### 5.1 表结构（与 PG 列对齐）

保留 Drizzle 主表 `butler_sessions`（SQLite 方言）：`conversation_id` PK、`user_id`、`project_id`、`messages` JSON、`summary`、`updated_at`。  
**不**在 PG 上使用 `GENERATED ALWAYS` 的等价物强行统一；SQLite 采用 **FTS5 外部内容表**（content=rowid 关联）或 **触发器维护**，推荐：

```sql
-- 示意（实施迁移时写入 packages/persistence/src/migrations/sqlite/）
CREATE VIRTUAL TABLE butler_sessions_fts USING fts5(
  conversation_id UNINDEXED,
  user_id UNINDEXED,
  project_id UNINDEXED,
  body,
  content='butler_sessions',
  content_rowid='rowid'
);

-- INSERT/UPDATE/DELETE ON butler_sessions → fts 同步（触发器三件套）
```

- **`body`**：`messages` 序列化文本 + `' ' + coalesce(summary,'')`，与 PG `to_tsvector` 输入一致。
- **UNINDEXED 列**：`user_id` / `project_id` / `conversation_id` 仅作 **过滤**，不参与 token 索引（FTS5 `MATCH` 后用 `WHERE user_id=?`）。

**备选（简单但写放大）**：无 content= 关联，应用层 upsert 时同步写 FTS 行；适合首版 parity 测试，后续可换触发器。

### 5.2 查询 parity（`ButlerSessionStore.search` 双实现）

| 步骤 | PostgreSQL（现网） | SQLite（目标） |
|------|-------------------|----------------|
| 空 query | `[]` | 同 |
| 主匹配 | `search_vector @@ plainto_tsquery('simple', q)` | `butler_sessions_fts MATCH ?`（`q` 经 `fts5 quote` / 空格转 AND） |
| 中文/子串兜底 | `messages::text ILIKE` OR `summary ILIKE` | `body LIKE '%'||escape(q)||'%'` 在 **主表** 或 fts `body` 列上（与 PG 相同 OR 语义） |
| 组合谓词 | 上述 OR 包在 AND 隔离子句内 | 同 |
| 排序 | `ts_rank` + `updated_at` | `bm25(butler_sessions_fts)` 或 `rank` + `updated_at`；**验收**：同一固定 corpus 前 N 条 conversation_id 集合与 PG **允许集合相等**（顺序可微弱差异，文档固定为「集合 parity + updated_at 平局」） |
| 失败降级 | catch → `searchWithLike` | 同：FTS 异常 → 仅 ILIKE/LIKE 路径 |

**实现位置**：`ButlerSessionStore` 委托 `SessionSearchBackend` 接口；PG / SQLite 各一文件；`openButlerDatabase` 注入。

### 5.3 迁移与重建

1. 新库：迁移创建 FTS + 触发器；空库无 backfill。
2. PGlite → SQLite 数据迁移：复制 `butler_sessions` 行后 **批量 INSERT INTO fts**（或 `INSERT INTO butler_sessions` 触发器自动填充）。
3. **重建 job**（可选 env）：`BUTLER_V5_SESSION_FTS_REBUILD=1` 夜间 `DELETE FROM fts; INSERT SELECT …`（E 层可丢，与决策文 §11 一致）。

### 5.4 测试（比照 `runtime-store.cross-impl.test.ts`）

新增 `session-search.cross-impl.test.ts`：

- 种子 3–5 会话：不同 `user_id` / `project_id`，含中英文 summary + messages。
- 对同一组 query：`search(userId, projectId?, limit)` 返回 hit 的 `conversationId` 集合在 PGlite vs SQLite **相等**。
- 负例：跨 `user_id` 不得泄漏。
- 降级：模拟 FTS 表损坏或 `MATCH` 语法错误 → 仍返回 ILIKE 命中。

### 5.5 非目标（Phase S 首轮）

- CJK 分词器、拼音归一化。
- 对 `messages` 表检索（已否决，见 `0019` 头注释）。
- M8 RetrievalOrchestrator（另文 M8）。

---

## 6. 验收清单（M4 设计完成）

- [x] PK 矩阵 + 行为契约成文（本文 §2–§3）
- [x] FTS5 结构、查询 parity、测试计划成文（本文 §5）
- [x] `SessionSearchBackend` + `session-search.cross-impl.test.ts`（2026-12-25）
- [x] Phase S 续（2026-12-25）：`openSqliteSessionStore` + 子进程 native 探测；`BUTLER_V5_BUTLER_SESSION_STORE=sqlite` 混合接线（pglite 全库 + SQLite 管家会话）
- [x] Phase S 终（2026-12-25）：全库 `openButlerDatabase(sqlite)`（PG 迁移适配 + embedded FTS 触发器）；cross-impl 仍依赖本机 `better-sqlite3` 探测
- [x] 可选（2026-12-25）：`doctor` `project-knowledge` 交叉校验 manifest ↔ `PROJECT_ROOTS` ↔ `INBOUND_MAP`；manifest glob **0 命中**；`butler-session-sqlite` 路径/native 探测

---

## 7. 交叉引用

- 母文档：[`v5-personal-agent-memory-storage-2026-12.md`](v5-personal-agent-memory-storage-2026-12.md) §4.1（A 层）、§14.5、Phase M4 / Phase S
- 现网 SQL：[`0019_session_search.sql`](../../../packages/persistence/src/migrations/0019_session_search.sql)
- PK domain：[`project-knowledge.ts`](../../../packages/domain/src/knowledge/project-knowledge.ts)