# Personal Agent 记忆机制与嵌入式存储终局

> **状态**：**Implemented**（2026-12-25）— M1–M8 与 Phase S 代码、`wfxm doctor` / `eval:gate` 线束已落地；§13.2 **Owner 终局签字** 已完成（2026-12-28，含严格 `eval:gate` 连续 3 轮全绿，记录见 [`v5-memory-v1-signoff-checklist-2026-12.md`](v5-memory-v1-signoff-checklist-2026-12.md)）。路线图指针见 [`ROADMAP.md`](../../ROADMAP.md) §7。  
> **日期**：2026-12-25（§14 Memory Lifecycle 同日增补）  
> **读者**：Owner、实现 Agent  
> **前提**：单 Owner personal agent；不部署独立 PostgreSQL 服务；性能非首要目标；**记忆为产品核心，允许为终局效果支付工程代价**。  
> **交付分两截**：**M1–M3 / Phase S** = 存储与接线地基（单 SoR、分层边界）；**M5–M8** = 记忆生命周期与召回终局（识别→遗忘全链路）。**做完 M3 ≠ 记忆产品完成。**  
> **关联**：[`DESIGN.md`](../../../DESIGN.md) §12 · [`v5-product-boundaries-2026-08.md`](v5-product-boundaries-2026-08.md) Durable/PK MVP · [`phase8-agent-rag-2026-11-30/spec.md`](../active/phase8-agent-rag-2026-11-30/spec.md) · [`ENV.md`](../../ENV.md) §9 记忆

---

## 1. 裁决摘要

| 议题 | 裁决 |
|------|------|
| 产品形态 | Personal agent：单 `owner`，单进程写库，无多租户设计 |
| 嵌入式存储终局 | **SQLite** 单文件 SoR（WAL）；不依赖独立 Postgres 进程 |
| 过渡期存储 | 现有 **PGlite** 与 SQLite **同一关系模型**；先统一记忆语义，再迁引擎 |
| 记忆真相 | **禁止** `memory.json` 与 `durable_memories` 并行主路径；Loop 与工具同源 |
| 托管开发项目 | **Project Knowledge（C 层）** + 工作区路径；**不**合并被管应用内部业务库 |
| agent-rag | **可选** HTTP 叠加层（`auto`/`http`）；默认 embedded，非第四套 SoR；终局须二选一语义主脑（§14.6）。**2026-12-28 Owner 决策：本项目暂不接入 agent-rag，采用模式 A（embedded 为唯一语义主脑）** |
| 记忆产品终局 | **§14 Memory Lifecycle**（M5–M8）：识别、结构化、归并、更新、压缩、版本、遗忘、冲突、统一召回 |

---

## 2. 范围与边界

### 2.1 在范围内

- WFXM 进程内持久化：Transcript、Durable Memory、Project Knowledge、Task/Run 执行态、审计与 outbox（与管家/任务层相关的部分）。
- `SharedMemoryPorts`（Loop 写摘要/任务回调）与 `DurableMemoryStore`（表 + Owner API + `recall_durable_memory`）的对齐。
- 评测 / live-dialog / human-sim 的**隔离数据目录**（PGlite 或 sqlite 文件），不再默认隔离 `memory.json`。
- **Documents ingest**（`documents` + `recall_document` + promote）：与 B/C 衔接，SoR 仍在嵌入式库，不走 JSON。

### 2.2 不在范围内

- 被管仓库（如灵文）内部的 SQLite/ORM — 仅通过 **读文件 / 跑命令** 在任务中访问。
- 多用户、RLS、远程 Postgres 托管（`BUTLER_V5_DB=postgres` 保留为可选进阶，非 personal 默认）。
- 灵文或任意产品的「写作域记忆」产品设计。

---

## 3. 嵌入式存储选型（SQLite vs PGlite，无沉没成本假设）

在 **仅嵌入式、单用户、功能优先** 前提下：

| 维度 | SQLite | PGlite |
|------|--------|--------|
| 运维 | 单文件 + WAL，备份直观 | 数据目录，备份拷目录 |
| 对话检索 | **FTS5** 原生，利于 `session_search` | 需自建全文或应用层检索 |
| 任务大 JSON | 应用层整包读写即可 | 同左；SQL 层 `jsonb` 合并更顺手 |
| 个人 agent 惯例 | 极常见 | 可行但运行时更重（WASM） |

**终局默认**：SQLite。  
**当前仓库事实**：`packages/persistence` 已实现 PGlite（及可选 postgres），**未**实现 SQLite 后端 — 见 §8。

---

## 4. 记忆分层（逻辑模型）

五层职责固定；**单层内不混语义**。

```text
  A. Transcript     messages（+ 工具轨迹 via run/step）
  B. Durable        durable_memories（owner 个人事实，candidate/confirmed）
  C. Project Know.  project_knowledge_items（按 project_id，托管开发 repo）
  D. Execution      task_sessions.snapshot、runs/steps（高 churn，可过期）
  E. Retrieval      session 检索投影（`butler_sessions` FTS / tsvector 等，可重建）
  F. Documents*     documents 表 + ingest；可 promote → B candidate 或进入 C（*旁路，非第五层人格记忆）
```

### 4.1 A — Transcript

- 追加为主；**不是**偏好与 confirmed 事实的存放处。
- 召回：`session_search`（及兼容 `recall_history`）。
- **实现事实**：滚动会话与摘要落在 **`butler_sessions`**（`messages` JSON + `summary`），检索用 PG `tsvector`（[`0019_session_search.sql`](../../../packages/persistence/src/migrations/0019_session_search.sql)）+ ILIKE 中文兜底 — 与 `messages` 表并列存在，**A 层对外检索以 butler_sessions 为准**。
- 终局（SQLite）：**E 层 FTS5** 须复刻同一隔离语义（`user_id` / `project_id`），不是简单给 `messages` 表加索引（§14.5）。

### 4.2 B — Durable Memory

- 对齐 DESIGN §12：`sourceKind`、`confidence`、`expiresAt`、`status`（candidate/confirmed/rejected/expired）。
- G1–G4 治理（过期、sweeper、dedup、auto-promote）**继续**走表 + domain，不迁移到 JSON；现有 env 见 §8.1 / [`ENV.md`](../../ENV.md) §9。
- **写入默认 candidate**（含 `/记住`、`/纠错`、摘要 facts、promote）；**confirmed** 仅经 Owner **`/确认记忆`**、Owner API confirm、或（若显式开启且符合规则的）G4 sweeper。
- **读出**：`recall_durable_memory` 与 working-set 注入仅 **confirmed**（与 [`durable-memory-inject.ts`](../../../apps/api/src/memory/durable-memory-inject.ts) 一致）。

### 4.3 C — Project Knowledge（托管开发项目）

- `BUTLER_V5_PROJECT_ROOTS` / `BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP` 绑定 `project_id` ↔ 工作区根。
- 表为权威；文件（STATUS、HANDOFF、watch 源）为 **同步来源**。
- 工具：`recall_project_knowledge`；注入受 `BUTLER_V5_PROJECT_KNOWLEDGE` 控制（已有）。

### 4.4 D — Execution（任务层）

- 续跑、审批、报告依赖 `task_sessions` + transcript；**默认不升格为 B**。
- 任务证据：commit、测试结果、`changedFiles` 留在 **D + A**；Owner 显式 `/记住` 才进 B。

### 4.5 E — Retrieval

- 由 A/B/C 构建；换 embedding/分词策略时可丢弃重建，不写回 B/C。

---

## 5. 每轮上下文注入栈（管家 Turn）

优先级自上而下（均可配置上限字符/条数）：

1. 当前对话 **project_id** 的 PK 摘要（`BUTLER_V5_PROJECT_KNOWLEDGE=1` 时）
2. **Confirmed** durable 前缀（`BUTLER_V5_DURABLE_MEMORY=1` 时，[`loadDurableMemorySystemPrefix`](../../../apps/api/src/memory/durable-memory-inject.ts)）
3. Working set 内近期 **Transcript**
4. **仅任务子 Loop**：当前 task 的 snapshot 片段（来自 D，不读 B 的 task 伪事实）

任务层 PI runner 使用同一 `SharedMemoryPorts` 契约，但 **task 分支遵守 §6.2**。

---

## 6. 写入权限矩阵

| 来源 | B（Durable） | C（PK） | A/D |
|------|--------------|---------|-----|
| Owner `/记住`、`/纠错` → `/确认记忆`；Owner API confirm | candidate→confirmed | — | audit/transcript |
| `recordSessionSummary` / 压缩 facts | **candidate**，`sourceKind=message` | — | transcript |
| Document promote | candidate | 可写 PK | — |
| PK watch / 同步 | — | 是 | — |
| 任务 `recordTaskOutcome` | **默认禁止**；见 §6.2 | — | snapshot + transcript |
| 模型自发总结 | **禁止** direct confirmed | — | 可选 candidate（若启用且带来源） |

### 6.1 Loop 端口与表对齐（核心改造）

**目标**：`SharedMemoryPorts` 生产路径 **唯一** 实现为对 `DurableMemoryStore` 的适配（现有 [`createDurableMemoryAdapter`](../../../apps/api/src/memory/local-memory.ts)），而非 [`createLocalMemoryPorts`](../../../apps/api/src/memory/local-memory-store.ts)（JSON）。

| 方法 | 目标行为 |
|------|----------|
| `recordSessionSummary` | → B **candidate**，`sourceKind=message` |
| `rememberUserMemory` | → B **candidate**，`sourceKind=owner`（与微信 `/记住` Phase 6 一致；**不**直写 confirmed） |
| `recallUserMemory` | → 与 `recall_durable_memory` 相同选择逻辑 |
| `recordTaskOutcome` | → **默认 no-op**（§6.2） |

### 6.2 任务层记忆（修正当前偏差）

**现状（需改）**：`createDurableMemoryAdapter.recordTaskOutcome` 写入 **confirmed** + `provenance.messageId=taskId`（[`local-memory.ts`](../../../apps/api/src/memory/local-memory.ts)）。

**目标**：

- 默认 **`BUTLER_V5_TASK_MEMORY=0`**：`recordTaskOutcome` 不碰 B。
- 若 **`BUTLER_V5_TASK_MEMORY=1`**（显式 opt-in）：仅允许 **candidate**，`sourceKind=message`，`provenance.note` 含 `task`，**禁止 confirmed**。
- 与 [`task-delivery-gate`](../../../packages/runtime/src/execution/task-delivery-gate.ts) 一致：delivery 失败不得写入 B。

**现状（需改）**：默认 `BUTLER_V5_MEMORY_MODE=local` 时 Loop 写 **[`memory.json`](../../../apps/api/src/memory/local-memory-store.ts)**，与微信/Owner 写的 **`durable_memories`** 分裂；`recall_durable_memory` 只读表。

---

## 7. 装配与模式（`memory-bootstrap`）

### 7.1 目标模式枚举

| 模式 | 含义 |
|------|------|
| `embedded`（新默认） | `SharedMemoryPorts` → `DurableMemoryStore` 适配器；无 JSON SoR |
| `auto` | HTTP agent-rag 主链 + **embedded** 兜底（非 JSON） |
| `http` | 仅 agent-rag |
| `off` | 关闭 |
| `legacy-json`（过渡） | 现 `local` + `memory.json`；废弃警告，仅评测兼容至 M3 完成 |

**别名（M1）**：`BUTLER_V5_MEMORY_MODE=local` 解析为 `embedded`（若已装配 `durableMemoryStore`），否则回退 `legacy-json`；至少保留一版兼容后再删 `local`。

生产入口 [`apps/api/src/index.ts`](../../../apps/api/src/index.ts) 已向 `createButlerMemoryFromEnv` 传入 `durableMemoryStore`；**M1** 须在 `embedded` 下实际使用，而非忽略。

### 7.2 agent-rag 关系

- Phase 8 HTTP 共享记忆：**叠加**在 embedded 之上；共享不可用时回落 **embedded 表**，不回落 JSON。
- 共享写入失败时，现有 chain 已可把副本写入 durable 表 — 保持该语义，但副本遵守 candidate 规则。

---

## 8. 当前实现快照（2026-12-25 代码事实）

| 组件 | 事实 |
|------|------|
| DB 默认 | `BUTLER_V5_DB=pglite`，目录 `BUTLER_V5_PGLITE_DATA_DIR` |
| SQLite 后端 | **未实现** |
| `durable_memories` | 已存在；Owner/微信/API + `recall_durable_memory` |
| Loop 默认记忆 | `MEMORY_MODE=local` → **memory.json** |
| `durable` 适配器 | 已实现；**仅** `auto`+HTTP 时作 fallback |
| 任务写 durable | 适配器路径写 **confirmed**（违背 §6.2） |
| PK | 表 + watch + `BUTLER_V5_PROJECT_KNOWLEDGE` 注入 |
| 注入开关 | `BUTLER_V5_DURABLE_MEMORY` 默认 **0**（[`ENV.md`](../../ENV.md)） |
| 微信记住 | `/记住` → **candidate**；**`/确认记忆`** → confirmed（[`memory-commands.ts`](../../../apps/api/src/wechat/memory-commands.ts)） |

### 8.1 已 ship 的治理 env（M5–M8 在此基础上扩展，非重做）

| 链路 | 变量（节选） | 默认 |
|------|--------------|------|
| G1 candidate 过期 | `BUTLER_V5_CANDIDATE_EXPIRES_*` | sweeper 默认关 |
| G2 写入 dedup | `BUTLER_V5_MEMORY_DEDUP_THRESHOLD` | `0.85` |
| G4 auto-promote | `BUTLER_V5_AUTO_PROMOTE_ENABLED` 等 | **关**；M6 要求 personal 发行保持关除非 Owner 开 |
| 注入 | `BUTLER_V5_DURABLE_MEMORY` | `0` |

---

## 9. 改造阶段与验收

### 9.0 路线图总览

```text
  地基（必须先做）                    记忆产品终局（§14）
  ─────────────────                  ────────────────────
  M1  Loop 单 SoR          ──┐
  M2  任务不写 B / 门禁       ├──►  M5  Intake + 结构化
  M3  JSON 迁移退役          ──┘       M6  更新 / 取代 / 冲突
  M4  PK 一致 + FTS 设计              M7  压缩 / 巩固 / 遗忘
  Phase S  SQLite 嵌入式              M8  召回编排 + 观测

  说明：M4 / Phase S 可与 M5 设计并行，但 M5+ 实现应建在 M1–M2 之上。
```

| 阶段 | 性质 | 完成标志（一句话） |
|------|------|-------------------|
| M1–M3 | **地基** | Loop、工具、微信、Owner API 同一 `durable_memories` |
| M2 | **地基** | 任务假完成不污染 confirmed |
| M4, S | **基础设施** | 检索可迁 SQLite；备份单文件 |
| M5–M8 | **记忆 OS** | 个人助手「记准、更准、忘得掉、召得回」可观测 |

### Phase M1 — Loop 记忆单真相（P0）

- 默认 `embedded`：`createButlerMemoryFromEnv` 使用 `createDurableMemoryAdapter`（需 `durableMemoryStore`）。
- human-sim / eval-environment：隔离 **DB 目录或 sqlite 文件**，去掉默认 per-sample `memory.json`。
- **验收**：`recordSessionSummary` → Owner 可见 candidate；`/记住` 与 `recall_durable_memory` 同库；无新写入 `memory.json`。

### Phase M2 — 任务层与门禁（P0）

- 实现 §6.2；delivery gate 失败不写 B。
- **验收**：失败任务后 confirmed durable 计数不变；eval 记忆类用例仍绿。

### Phase M3 — legacy JSON 迁移（P1）

- 一次性 `import-legacy-memory.json` → `durable_memories`（无 status → **candidate**；仅带明确 owner 确认标记的 → confirmed；**不**假设与微信编号兼容）。
- `memory.json` 仅 export/import；删除生产主路径。
- **验收**：迁移后关闭 `legacy-json` 仍可召回原内容。

### Phase M4 — PK 与 FTS（P2）

- PK：文件 watch 与对话 project 切换一致性（已有 worker，补文档与漏网路径）。
- SQLite 落地后：在 **`butler_sessions` 等价结构**上接 FTS5（§4.1、§14.5），`session_search` 行为与 PG `tsvector`+ILIKE parity；PGlite 阶段保留现实现。

### Phase S — SQLite 默认嵌入式（P1，可与 M 并行设计）

- `openButlerDatabase` 增加 `sqlite`；Drizzle schema 方言映射（uuid/jsonb/timestamptz）。
- `wfxm backup` / doctor：单文件 + 附件；`wfxm migrate-pglite-to-sqlite`（PGlite → SQLite，可选合并 hybrid 会话侧车 + `--write-config`）。
- 自托管文档默认改为 sqlite；PGlite 暂留兼容至数据迁移工具就绪。
- **验收**：`pnpm test` + smoke；PGlite 与 sqlite parity 套件（比照现有 [`runtime-store.cross-impl.test.ts`](../../../packages/persistence/src/runtime-store.cross-impl.test.ts) 思路）。

### Phase M5 — Memory Intake + 结构化（P0，记忆终局）

- 统一 **MemoryProposal** 入口（domain ADT）：显式 `/记住|/纠错`、隐式 `recordSessionSummary` facts、document promote — 全部 **candidate**，带 `evidence`（messageId/sessionId/documentId）。
- Durable 扩展（迁移）：`memoryKind`（preference / fact / convention / person / commitment 等）、可选 `payload` JSON、`canonicalKey`（同 subject+key 仅一条 **active confirmed**）。
- 摘要 `profile` / facts：**结构化落库**，禁止只压进一条 `content` 文本。
- 与 domain 对齐：`createDurableMemoryRecord` 默认 **不再** owner→confirmed（与微信 Phase 6 一致）。
- **验收**：新 fact 必有 provenance；Owner profile 可 API 读出结构化字段；eval 记忆用例覆盖「隐式摘要→candidate」。

### Phase M6 — 更新、取代、冲突（P0，记忆终局）

- **Supersession**：confirm 纠错或对已有 key 写入时，支持 `supersedesMemoryId`；被取代条目标为 `superseded`（或 reject），不再参与召回。
- **冲突提示**：confirm 前除 G2 dedup 外，对 **active confirmed** 跑轻量矛盾检测（规则 + 可选 LLM）；微信/API 返回「与已有记忆 #xxx 可能矛盾」。
- **auto-promote（G4）**：personal 发行 **默认关闭**；若开启仅 `sourceKind=owner` 且排除 `provenance.note` 含 `task|session-summary|correction` 的候选（与 M2 联动）。
- **验收**：纠错确认后旧条不再出现在 `recall_durable_memory`；开启 auto-promote 的集成测试证明 task/session 不会静默升格。

### Phase M7 — 压缩、巩固、遗忘（P1，记忆终局）

- **会话压缩**（已有）：`foldTurnsForBudget` / rolling summary — 仅影响 working set 与 `butler_sessions`，**不**自动写 confirmed（保持）。
- **库级巩固（新）**：低频 **Consolidation** job（opt-in）：合并近义 confirmed（>G2 阈值）、生成/更新 **Owner profile** 摘要行；原条归档为 `consolidated_into`。
- **遗忘**：Owner `/忘记` 或 API `forget`（按 id / canonicalKey / 子串）；`reject` + 可选 `expiresAt`；transcript **归档策略**（A 层 TTL / 冷存储）写入配置，默认保守（长期保留，可手动 prune）。
- **验收**：consolidation 前后召回基准用例不退化；forget 后 inject + recall 均不可见。

### Phase M8 — 召回编排与观测（P1，记忆终局）

- **RetrievalOrchestrator**（application 层）：按 turn 意图分配预算 — `{ session_search, durable, pk, document }`；统一 citation meta（延续现有 tool `meta.retrieval`）。
- **注入**：personal 默认小预算 confirmed + 当前 project PK；与 orchestrator 共用选择逻辑，避免 inject 与 tool 两套分数。
- **观测**：`wfxm doctor` / 周报指标 — candidate 积压数、confirm 率、recall 空结果率、supersede 次数、contradiction 告警数。
- **验收**：固定 corpus 回放，recall@k / 错误注入率可回归；doctor 输出指标非空。

---

## 10. 目标环境变量（实施后）

| 变量 | Personal 目标默认 | 说明 |
|------|-------------------|------|
| `BUTLER_V5_DB` | `sqlite`（终局）/ 过渡期 `pglite` | 嵌入式 only |
| `BUTLER_V5_MEMORY_MODE` | `embedded`（`local` 别名见 §7.1） | 非 JSON SoR |
| `BUTLER_V5_DURABLE_MEMORY` | `1`（`wfxm init`）；代码默认可暂 `0` | confirmed 注入 |
| `BUTLER_V5_TASK_MEMORY` | `0` | **新变量**（M2）；任务不写 B |
| `BUTLER_V5_PROJECT_KNOWLEDGE` | `1`（有托管项目时） | 与现网 live-dialog 一致 |
| `BUTLER_V5_MEMORY_PATH` | — | **仅** import/export，非 SoR |
| `BUTLER_V5_AUTO_PROMOTE_ENABLED` | `0` | 已有变量；G4，见 §14.4 |
| `BUTLER_V5_CANDIDATE_EXPIRES_ENABLED` | `1`（可选） | 已有 G1；防 candidate 堆积 |
| `BUTLER_V5_MEMORY_CONSOLIDATION` | `0` | **新变量**（M7）巩固 job |
| `BUTLER_V5_TRANSCRIPT_RETENTION_DAYS` | `0`（0=不自动删） | **新变量**（M7）A 层 TTL |

实施前以 [`ENV.md`](../../ENV.md) §9 与 `.env.example` 为准；上表为 **终局 personal 推荐**（含规划中新变量），落地时同步更新 ENV 清单。

---

## 11. 风险与缓解

| 风险 | 缓解 |
|------|------|
| M1 后 eval 依赖 JSON | 过渡期 `legacy-json` + 明确截止时间 M3 |
| auto-promote 把 task candidate 升格 | TASK_MEMORY 默认 off；若开启仅 candidate |
| SQLite 与 PGlite 双实现漂移 | 共享 domain + cross-impl 测试；单 schema 源 |
| FTS 重建成本 | E 层可丢；夜间 job 重建 |
| M5 schema 扩展 | 迁移 + 回填；旧条 `memoryKind=legacy` |
| Consolidation 误合并 | 仅 opt-in；合并结果.new 为 candidate |
| agent-rag 与 embedded 语义分叉 | 模式 A（§14.6）；降级仅 candidate；契约测试 |
| candidate 队列积压 | G1 expire + Owner `/确认记忆`；doctor 暴露 M8 指标 |

---

## 12. 与 DESIGN / 产品边界的一致性

- §12 三层记忆（Transcript / Durable / PK）**不变**；§14 在 **同一 B 层表** 上增加生命周期与结构化字段，不新增与 PK 混义的「第四知识层」。
- 产品边界已立项：Durable MVP、`recall_durable_memory`、注入 opt-in — M5–M8 属 **同一 MVP 的自然加长**（治理、召回、Owner 确认闭环），非新立项 MCP/多租户类能力。
- DESIGN 图「PostgreSQL」在 personal 部署上映射为 **SQLite/PGlite 嵌入式**，不强迫独立服务。
- §18 trigger-conditioned（如独立 `memory_records`、embed 默认）保持：**M8 召回可含可选 embedding rerank**，须单独 env trigger，不推翻 D30 embed-free 默认锁。

---

## 13. 实施检查清单（Owner / Agent）

### 13.1 地基（M1–M3 / S）

- [x] M1：`memory-bootstrap` 默认 embedded（有 store 时）+ 测试 / eval / human-sim 更新（2026-12-25）
- [x] M2：`recordTaskOutcome` 默认关闭 + `BUTLER_V5_TASK_MEMORY` + 失败回合不写 memory port（2026-12-25）
- [x] M3：`memory-import-legacy` CLI + `importLegacyMemoryFile`（2026-12-25）；`MEMORY_PATH` 仅 legacy-json 路径
- [x] M4：PK 一致矩阵 + [`v5-m4-pk-and-session-search-fts-2026-12.md`](v5-m4-pk-and-session-search-fts-2026-12.md)（FTS5 附 Phase S；PGlite 保持现实现）
- [x] Phase S（2026-12-25）：`SessionSearchBackend` + `SqliteButlerSessionStore`（FTS5）+ `openSqliteSessionStore`；全库 `openButlerDatabase(sqlite)` + PG→SQLite 嵌入式迁移适配
- [x] Phase S 工具链（2026-12-25）：`wfxm migrate-pglite-to-sqlite`（侧车合并 + `--write-config`）+ `wfxm backup`/`restore` SQLite 单文件

### 13.2 记忆终局（M5–M8）

- [x] M5（2026-12-25）：`MemoryProposal` + `0037` + `GET /v1/owner/memories/profile` + 会话 profile_slot intake + local-memory 测试
- [x] M6（2026-12-25）：supersede 全链路 + G4 过滤 session/task/correction + `applyMemoryConfirm` + 微信确认自动取代
- [x] M7（2026-12-25）：`BUTLER_V5_MEMORY_CONSOLIDATION` sweeper + `consolidated` 归档 + transcript TTL sweeper；`BUTLER_V5_MEMORY_CONSOLIDATION_PROFILE=1` 时 `planProfileSlotExtractions` 自动 rollup `preference` → `profile_slot` candidate
- [x] M8（2026-12-25 首包）：`retrieval-orchestrator` 共用 inject / `recall_durable_memory` / `session_search` 预算；`wfxm doctor` `memory` 指标
- [x] M8 续（2026-12-25）：PK/document 预算 + recall 采样 + `GET /v1/owner/memories/metrics`
- [x] M8 终（2026-12-25）：`memory-recall-invariants` + `eval:gate` 挂接 + doctor `project-knowledge`（manifest ↔ roots ↔ inbound）与 `butler-session-sqlite`
- [x] 记忆 v1 终局签字（2026-12-28）：13.2 代码项已绿；`pnpm memory:v1-signoff -- --require-eval` 通过（`MINIMAX_CN_API_KEY` / `deepseek-flash`，严格 `eval:gate` 连续 3 轮 0 违例，precision 0.8519 / 0.8148 / 0.9074）— 检查表与证据 [`v5-memory-v1-signoff-checklist-2026-12.md`](v5-memory-v1-signoff-checklist-2026-12.md)，产物 `.scratch/memory-v1-signoff/run-2026-12-28T13-59-15-728Z/`

### 13.3 文档

- [x] 地基 ship 后：§13.1 勾选（2026-12-25）
- [x] M8 验收后：本文状态 **Implemented** 并链到 [`ROADMAP.md`](../../ROADMAP.md) §7（2026-12-25）

---

## 14. Memory Lifecycle（个人助手记忆职责终局）

> **本章定位**：§4–§6 解决「记在哪、谁有权写」；本章解决「记什么、怎么演化、怎么召回、怎么控质」。**不计代价求效果**时，M5–M8 与 M1–M2 **同等优先**（M2 完成后即可启动 M5 设计与并行实现）。

### 14.1 职责矩阵

| 职责 | 终局行为 | 主要落点 | 阶段 |
|------|----------|----------|------|
| **识别** | 显式指令 + 可控隐式摘要；任务/模型自述默认不升格 | Intake → MemoryProposal | M5 |
| **写入** | 单 SoR；proposal 仅 candidate | embedded + store | M1 |
| **结构化** | kind + payload + canonicalKey | `durable_memories` 扩展 | M5 |
| **归并** | 写入 dedup（G2）+ 周期 consolidate 近义 confirmed | domain + M7 job | M5–M7 |
| **更新** | supersede 链；非无限追加平行 confirmed | confirm API / 微信 | M6 |
| **压缩** | 会话内 rolling（已有）+ 库级 profile 提炼（新） | runtime + M7 | M7 |
| **版本** | superseded / consolidated_into；PK 仍用 mtime+条目 | B + C | M6–M7 |
| **遗忘** | reject / expire / forget API；A 层可选 TTL | API + sweeper | M7 |
| **冲突消解** | dedup + contradict hint + confirm 时取代 | Owner 回路 | M6 |
| **召回** | Orchestrator 统一 tool + inject | application | M8 |
| **审计** | provenance + supersession + audit_events | 已有 + M6 | M6 |

**残余缺口（2026-12-28 更新）**：`BUTLER_V5_MEMORY_LLM_INTAKE=1` 时会话投影走结构化 proposal；`wfxm init` 自 2026-12-28 起默认写入 `1`（裸进程代码默认仍为 `0`，旧版摘要 JSON + 规则通道保留为回退）。Owner 终局签字已完成（§13.2）。Phase S 下 `session_search` 已对齐 SQLite FTS5；PGlite 仍用 tsvector。

### 14.2 Memory Intake（识别与入口）

```text
  对话/文档/Owner 指令
        │
        ▼
  classifyIntent (显式 / 隐式 / 拒绝)
        │
        ├── 拒绝 ──► 仅 Transcript / Task snapshot（D、A）
        │
        └── 接受 ──► MemoryProposal
                    ├─ memoryKind, canonicalKey?, payload?
                    ├─ content（人类可读一行）
                    ├─ sourceKind + provenance（强制 evidence）
                    └─ status = candidate（无例外直写 confirmed）
```

- **拒绝路径**：任务 delivery 未过、工具 stdout 自述「我记住了」、无 evidence 的模型 summary — **不得**进 B。
- **隐式路径**：`ButlerSessionSummaryEvent.facts` / `profile` — 每条 fact 一条 proposal，**不得**整块 confirmed。
- **实现衔接**：[`butler-runtime summarize`](../../../packages/runtime/src/butler/butler-runtime.ts) 已产出结构化 event；M5 改 `recordSessionSummary` 消费结构而非压平字符串。

### 14.3 结构化与 canonicalKey

- **memoryKind**（string 列或 ADT；若拆 ADT 须 `readonly _tag` 判别）：`preference` | `fact` | `convention` | `commitment` | `profile_slot` | `legacy`。
- **canonicalKey**：可选稳定键，如 `pref:default_push_branch`、`project:灵文1号:验收`；同一 `subject + canonicalKey` 至多一条 **active confirmed**，新 confirm 走 supersede（§14.4）。
- **payload**：JSON（只读字段），供 inject/ORCH 按需格式化；`content` 保持 Owner 可读摘要（≤4k 约束可保留或按 kind 放宽 — 实施时 domain 校验）。

### 14.4 更新、取代与冲突

- **Supersession**：`confirm` 时可选 `supersedesMemoryId`；旧记录 `status=superseded`（或 `rejected` + reason），`recall` / inject 排除。
- **纠错**：微信 `/纠错` 在 M6 后应支持关联 `replacesMemoryId`（Owner 指明或 dedup 提示后选择）。
- **冲突检测**：confirm 前扫描 active confirmed（同 project 标签、同 canonicalKey、或 trigram 高相似且语义标签矛盾）；**只提示不阻断**（Owner 可 force confirm，与 G2 一致）。
- **G4 auto-promote**：personal **默认关**；开启时 sweeper 排除 `sourceKind=message` 且 `note` 匹配 session-summary / task / correction 的候选（M2/M6 测试锁死）。

### 14.5 压缩与 Transcript 保留

| 机制 | 作用域 | 写入 B？ |
|------|--------|----------|
| `foldTurnsForBudget` / rolling summary | 单会话 working set | 否（facts→candidate 经 Intake） |
| PI task transcript compaction | 任务 D 层 | 否 |
| Consolidation job | 全库 confirmed | 产生新 candidate 或 profile_slot 更新（M7 细则） |
| Transcript TTL | `butler_sessions` / 冷归档 | 否 |

SQLite 迁移时：**session_search** 须在 **`butler_sessions` 等价行**上重建 FTS5，保留 `user_id` + `project_id` 隔离，与 [`0019_session_search.sql`](../../../packages/persistence/src/migrations/0019_session_search.sql) 行为 parity。

### 14.6 agent-rag 与 embedded 主脑（终局二选一）

| 模式 | 语义主脑 | embedded 角色 |
|------|----------|-----------------|
| **A（推荐 personal）** | embedded `durable_memories` | 唯一 confirmed 真相 |
| **B（可选）** | agent-rag HTTP | embedded 仅 evidence + candidate 降级副本 |

`auto` 链路的降级写入 **不得**产生与主脑独立的 confirmed 集；契约测试：同一 owner 在 A 模式下 HTTP 宕机后 recall 结果仅来自 embedded 表。

**Owner 决策（2026-12-28）**：本项目暂不接入 agent-rag（Phase 8 生产对接继续后置）；按 **模式 A** 以 embedded `durable_memories` 作为唯一语义主脑，后续如需重新评估再单独立项。

### 14.7 召回编排（M8）

每轮 turn（或工具调用前）可选调用 Orchestrator：

1. 解析当前 `projectId`、最近 user 消息关键词；
2. 并行候选：`session_search`（A）、`durable`（B confirmed）、`pk`（C）、`document`（若启用）；
3. 预算分配（字符/条数）；去重 citation；
4. 输出注入前缀 + 供模型按需再调 tool 的 hint。

与 §5 注入栈关系：**Orchestrator 是 §5 的实现化、可测试模块**，避免 inject 与 tool 各算各的。

### 14.8 可观测与质量门禁

- **doctor 指标**：`memory.candidates_pending`、`memory.confirmed_active`、`memory.oldest_candidate_age`、`memory.recall_miss_rate`（采样）。
- **eval-gate 扩展**（可选）：记忆类 corpus 增加「错误 fact 不得 inject」「纠错后旧 fact 不可召回」断言。
- **完成定义**：M8 勾选 + 13.2 全过，方可称 personal agent 记忆 **v1 终局**。

---

## 附录 A — 自检记录（文档作者复核，2026-12-25）

> 本节记录落稿后对代码与文档的交叉核对结论，供下一轮实施前审阅。

### A.1 已核对一致

- `index.ts` 传入 `durableMemoryStore`，但 `local` 模式忽略 → M1 问题陈述正确。
- `createDurableMemoryAdapter` 与 `createLocalMemoryPorts` 双实现 → 矩阵 §6.1 正确。
- `recall_durable_memory` 仅读 store，不读 JSON → [`tools.ts`](../../../apps/api/src/project/tools.ts) 一致。
- PK 与 `BUTLER_V5_PROJECT_KNOWLEDGE` 已存在 → §4.3 非空想。
- Phase 8 `auto` fallback 设计意图与 §7.2 一致。

### A.2 发现的文档/方案待澄清项

1. **`BUTLER_V5_MEMORY_MODE=local` 改名 `embedded`**：破坏现有 `.env` 与大量测试/fixture。实施时需 **别名兼容**（`local` → `embedded` 至少一版）并在 ENV 标 deprecated，本文 §7.1 应视作「终局名」，非瞬断。
2. **`BUTLER_V5_DURABLE_MEMORY` 默认改 1**：与 2026-08 Owner MVP「注入需显式开启」有张力。**已实施（2026-12-25）**：`wfxm init` 在 `runtime.env` 写 `BUTLER_V5_DURABLE_MEMORY=1`；未 init / 裸进程 **代码默认仍为 0**。
3. **`legacy-json` 与 eval**：[`eval-environment.ts`](../../../scripts/acceptance/eval-environment.ts) 硬编码 `MEMORY_MODE=local` + `memory.json` — M1 必须改此文件，否则文档与评测脱节；自检已纳入 M1 验收。
4. **SQLite（已落地 2026-12-25）**：Phase S 已实现全库 SQLite + `wfxm migrate-pglite-to-sqlite`；**默认 init 仍为 PGlite**，切 SQLite 见 ENV §9 与 `wfxm doctor`。
5. **G4 auto-promote**：task/session candidate 误升格 — §14.4 过滤规则 + §8.1 现有 `BUTLER_V5_AUTO_PROMOTE_ENABLED`；M2/M6 测试锁死。
6. **documents / recall_document**：与 B、C 相关但不在五层简图内；仍走 ingest + promote，**不**并入 JSON — 与 §12 一致，无需第四存储。
7. **日志文案**：`index.ts` 仍打印 `agent-rag memory enabled` — embedded 模式下易误导；M1 应改 observability 字符串（小项，记入 M1）。
8. **Owner 写入 status 分裂**：微信 `/记住` 已写 **candidate**（[`memory-commands.ts`](../../../apps/api/src/wechat/memory-commands.ts) Phase 6），但 `createDurableMemoryAdapter.rememberUserMemory` 仍写 **confirmed** — M1 须改为 candidate，否则 Loop 与通道规则不一致（§6.1 已按 candidate 终局书写）。
9. **M1 无 store 时**：`durableMemoryStore` 在正式 wiring 中通常存在；若 harness 未注入 DB，embedded 模式应 **关闭记忆或 fail-closed**，勿无声回落 JSON（除非显式 `legacy-json`）。

### A.3 结论（地基稿）

方案与当前代码 **主要矛盾点**（JSON vs 表、任务 confirmed、rememberUserMemory vs 微信 candidate）识别正确；**无**与 DESIGN §12 或 ports 分层冲突。实施顺序 **M1→M2→M3** 合理，**M5 宜在 M2 后并行设计**。

### A.4 复核（§14 增补后，2026-12-25）

- §14 与 §4–§6 **无矛盾**：Lifecycle 建立在单 SoR 之上；未引入 PK 与人格混合。
- **butler_sessions vs messages** 已写入 §4.1、§14.5，避免 FTS 实施误指 `messages` 表。
- **新状态 `superseded`**：若与现有 `DurableMemoryStatus` 联合类型冲突，实施 M6 时扩展 union 并锁 arch test — 文档先用语义名，迁移 PR 定字段。
- **M7 consolidation 输出为 candidate**：防止自动合并静默改 confirmed，与「宁缺毋滥」一致；若 Owner 要全自动，须单独 env。
- **README / ROADMAP**：地基 ship 勿宣称「记忆完成」；仅 M8 后更新终局状态。

### A.5 全文复检（2026-12-25，修订后）

| 检查项 | 结果 |
|--------|------|
| `/记住` 全程 candidate，confirmed 仅 `/确认记忆` / API | §4.2、§6、§8 已对齐 |
| FTS 目标表 | 统一为 `butler_sessions`，已去掉误导性 `messages_fts` |
| G4 env 名 | §10 使用 `BUTLER_V5_AUTO_PROMOTE_ENABLED`（与代码一致） |
| Documents 旁路 | §2.1、§4 标注 F，不与人格记忆混层 |
| §10 新变量 | `TASK_MEMORY` / `CONSOLIDATION` / `TRANSCRIPT_RETENTION` 标为 M2/M7 新增 |
| agent-rag 风险 | §11 去重；终局默认模式 A（§14.6） |
| 遗留 | M5 `MemoryProposal` ADT 文件名/包路径实施时再锁；`superseded` status 见 A.4 |