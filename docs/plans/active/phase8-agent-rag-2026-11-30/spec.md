# Phase 8 — 接入 agent-rag 作为公共记忆仓库（Spec）

> 目标：把 WFXM 的长期记忆从「进程内 JSON」升级为「共享 agent-rag 服务」，与 dsh-wfxm 读写同一份用户/项目记忆。
> 约束：agent-rag 与 dsh-wfxm 正在并行开发；本阶段只在 WFXM 侧新增 HTTP 适配，不修改 agent-rag 的存储/协议，避免冲突。

## 1. 现状

- WFXM 已有 embedded 模式：`BUTLER_V5_MEMORY_PATH` + `BUTLER_V5_OWNER_ID`，用 `@agent-rag/adapters` 把会话摘要投影到本地 JSON 文件。
- 该文件只属于当前进程/工作区，和 dsh-wfxm 的 `agent-rag.service`（`serve` + `mcp --remote`）互不可见。
- agent-rag 已提供 HTTP 客户端（`@agent-rag/client` 的 `AgentRagHttpClient`）与 `/v1/context`、`/v1/recall`、`/v1/remember`、`/v1/tasks/report`、`/v1/sessions/report`、`/v1/projects/resolve`。

## 2. 方案

```
WFXM (butler runtime) ──HTTP──┐
                              ├── agent-rag serve :8787 ── data dir
dsh-wfxm (MCP remote/HTTP) ───┘
```

- 新增 `apps/api/src/butler-memory-http.ts`：用 `AgentRagHttpClient` 实现 WFXM 的两个端口。
  - `ButlerMemoryPort`：会话摘要 → `/v1/sessions/report`；`recallUserMemory` → 用户 scope +（已解析项目时）项目 scope 合并；`rememberUserMemory` → `/v1/remember`。
  - `TaskMemoryPort`：任务结束 → `/v1/tasks/report`，携带 `projectId` 或 `project` 定位符。
- `createButlerMemoryFromEnv` 增加选择逻辑：
  - `BUTLER_V5_MEMORY_URL` 存在且 owner 有效 → HTTP 模式（优先）。
  - 否则保留原 `BUTLER_V5_MEMORY_PATH` 本地模式。
  - 两者都无 → 关闭记忆（现有行为）。
- 启动时 `resolveProject` 解析项目（`localPath` 优先），失败不阻塞启动：仍可召回用户记忆，任务上报继续携带定位符由服务端解析。
- 记忆上下文提示语从「已知用户信息」改为「已知长期记忆（用户与项目）」，避免把项目约定误标成用户画像。

## 3. 配置

| 变量 | 必填 | 说明 |
|------|------|------|
| `BUTLER_V5_MEMORY_URL` | HTTP 模式必填 | 例 `http://127.0.0.1:8787` |
| `BUTLER_V5_OWNER_ID` | 是 | 两侧共用同一 owner，才能共享记忆 |
| `BUTLER_V5_MEMORY_TOKEN` | 否 | 服务端开启 token 时必填；回退 `AGENT_RAG_TOKEN` |
| `BUTLER_V5_MEMORY_CLIENT` | 否 | 写入来源标识，默认 `wfxm` |
| `BUTLER_V5_MEMORY_PROJECT_PATH` | 建议 | 工作区绝对路径，用于项目解析（如 `/home/ailearn/projects/LingWen`） |
| `BUTLER_V5_MEMORY_PROJECT_REMOTE` | 否 | 无本地路径时用 git remote 解析 |
| `BUTLER_V5_MEMORY_TIMEOUT_MS` | 否 | 请求超时，默认 15000 |

优先级：`BUTLER_V5_MEMORY_URL` > `BUTLER_V5_MEMORY_PATH`；项目定位：`_PROJECT_PATH` > `_PROJECT_REMOTE` > `BUTLER_V5_WORKSPACE_ROOT` > `BUTLER_V5_DEMO_WORKSPACE`。

共享模式是单 owner 模型：WFXM 内部的微信 openid / demo 用户名统一映射到 `BUTLER_V5_OWNER_ID`，不按每个微信用户拆 owner。

## 4. 验收

| # | 项 | 判定 |
|---|----|------|
| A1 | HTTP 端口映射正确 | 单测断言 session/task/recall/remember 的请求体与 owner/project 字段 |
| A2 | 真实服务可读写 | 本地起 `agent-rag serve`（独立端口 + `/tmp` 数据目录），WFXM 端口写入后另一客户端可召回 |
| A3 | 项目解析失败可降级 | 服务不可达/项目非法时返回 null 或跳过项目召回，进程不崩、日志可诊断 |
| A4 | 不泄密 | 日志不回显 token；请求头只在客户端内部使用 |
| A5 | 回归 | typecheck + 全量测试通过；本地 embedded 模式测试保持绿 |

## 5. 边界与风险

- 不迁移历史本地 JSON：需要时用 agent-rag `import` 或后续补一次导入脚本。
- 生产 `agent-rag.service` 的 token/owner 属于 root 配置，本阶段只在开发端口联调；上线需 owner 更新服务环境变量。
- dsh-wfxm 正在改 agent-rag：本阶段不新增/修改其 API；若接口漂移，以 `pnpm typecheck` 与联调脚本暴露。
- 微信网关可能同时处理多个工作区；`BUTLER_V5_MEMORY_PROJECT_PATH` 是单工作区配置，多项目路由留待后续按任务 workspace 动态解析。

## 6. 实测（2026-11-30）

本地 `agent-rag serve`（8790，`/tmp/agent-rag-p8`，token）联调：

| 步骤 | 结果 |
|------|------|
| WFXM bootstrap | `mode=http`，项目解析 `prj_d1e1655f0d775110`（LingWen git remote） |
| WFXM 写用户记忆 | 会话摘要 + 事实「提交前跑 pnpm typecheck」 |
| WFXM 写任务结果 | `/v1/tasks/report` 落项目 scope，含 changedFiles/tests |
| 第二客户端（模拟 dsh-wfxm）写项目约定 | 「LingWen 使用 pnpm，提交前跑 typecheck」 |
| WFXM 召回 | `["门禁","用户画像","LingWen 门禁","任务：接入共享记忆"]`，用户+项目均命中 |
| 第二客户端召回 | 能看到 WFXM 写入的「门禁」，`stats.total=4` |

单测：`butler-memory-http.test.ts` 5 条 + bootstrap/consistency 3 条 = 8 passed；typecheck 全包通过。
全量回归：303 文件通过 / 1 skipped，**2652 passed / 5 skipped**（含新增 6 条用例）。

## 7. 真实开发轮次验证（LingWen AX/AY，2026-11-30）

用 4522 驱动两轮真实开发，同时观察 agent-rag 读写：

| 轮次 | 内容 | LingWen 结果 | 记忆侧 |
|------|------|--------------|--------|
| AX | 章节目录卷级统计（N 章 · M 字，未分卷置后） | 226→230 tests、typecheck、clean build 通过；1440/390 UI 通过 | 旧 4522 未接 intake，未写入 |
| AY | EPUB nav 按卷两级嵌套 | 230 tests、typecheck、clean build 通过；EPUB 解包验证嵌套与转义 | `/v1/tasks/report` 写入 project scope；`stats.total` 2→3 |

### 7.1 暴露并修复的问题

| # | 问题 | 根因 | 修复 |
|---|------|------|------|
| 1 | 主微信/ Demo intake 路径完全不读不写 agent-rag | `routeWechatIntake` 直接调 `runButlerLoop`，绕开 `ButlerAssembly`；`memory` 只传给了 `/v1/butler` | `runButlerLoop` 增加可选 `memory`，轮首召回用户+项目记忆并注入，轮末（有工具调用时）上报 `recordTaskOutcome`；`routes → inbound → intake → loop` 全链路透传 |
| 2 | 召回始终为空（任务写入正常） | 召回用 WFXM 内部 subject（demo 的 `u-owner` / 微信 openid），而写入任务用 `BUTLER_V5_OWNER_ID`，两边 scope 不同 | HTTP 端口统一使用配置的 agent-rag owner；新增单测用不同内部 userId 断言请求体 owner 仍是配置值 |
| 3 | Demo Console 无法验证记忆 | 验收 harness 不装配 memory | `buildHonoApp`/`makeAcceptanceApp` 增加可选 `memory`；`demo-server` 从 env 初始化并打印 mode/target/project |
| 4 | 子代理完成却回「执行未完成（达到步数上限）」 | `capped` 用请求轮次 20 判定，但 loop 会把上限抬到 `maxToolCalls + 1 = 41`；实际 31 轮正常收敛也被判失败 | 已修（见 §7.3.1 #6）：按有效上限判定 + 轮次预算 env 化 |
| 5 | 只读问答也写任务记忆 | 初版用 `toolCalls > 0` 判断，`recall_history` 也算 | 改为按 traces 过滤：只有 `write_file` / `edit_file` / `run_command` / `delegate_to_subagent` 才上报；纯问答不落项目记忆 |

### 7.2 修复后复验

- 直接按 project scope 召回：能命中 AY 任务记录与「LingWen 交付约定」。
- 4522 问「根据长期记忆，LingWen 交付约定有哪些」：回答完整列出「不改 book1/book2、API 写 JSDoc、跑 test/typecheck/clean build、临时书用完删除」。
- 4522 启动日志：`mode=http owner=user_xiazihundun target=http://127.0.0.1:8791 project=prj_…`；无 token 泄露、无记忆错误日志。

## 7.3 后续轮次（AZ/BA/BB/BC/BD，2026-11-30）

均通过 4522 Web 对话驱动子代理产出；执行方只读复核，并独立跑门禁与接口/UI 验证。

| 轮次 | 内容 | 独立复核结果 |
|------|------|--------------|
| AZ | 人物卡后端：`characters` 表 + 5 个 repo 方法 + 两套 API + 7 tests | 237 tests、typecheck、clean build；16 项 curl（含级联） |
| BA | 人物卡前端：列表/新增/编辑/删除 + `character-form` 纯函数 | 244 tests；20 项 Playwright（1440/390、别名归一、二次确认） |
| BB | 人物关系后端：`character_relations` + 自指/跨书校验 + 8 tests | 252 tests；21 项 curl |
| BC | 人物关系前端：列表/新增/编辑/删除 + 端点人物过滤 | 259 tests；18 项 Playwright（删人物后关系同步消失） |
| BD | 时间线后端：`timeline_events`，删章节 `chapter_id` 置 NULL + 9 tests | 268 tests；24 项 curl |

每轮向 agent-rag project scope 写入 1 条任务记录（`stats.total` 由 5 增至 9）。

### 7.3.1 新暴露并修复的问题

| # | 问题 | 根因 | 修复 |
|---|------|------|------|
| 6 | 连续 4 轮子代理产物完整、门禁全绿，通知却以「执行未完成（达到步数上限）」开头 | `capped: iterations >= 20` 用了请求轮次；`runConversationLoop` 实际按 `maxToolCalls + 1 = 41` 执行（BC 用 31 轮正常收敛） | 新增 `isChildRunCapped()` 按有效上限判定；轮次预算 env 化（`BUTLER_V5_MAX_CHILD_ITERATIONS`，默认 30）；补 5 条单测；BD 复验通知已无失败前缀 |
| 7 | WFXM typecheck 被 agent-rag 并行开发打断：`Cannot find module 'node:sqlite'` | dsh-wfxm 新增 SQLite 原型并由 store-text index 无条件 re-export；WFXM 以 `@types/node` 20 编译链接源码 | store-text 增加 `./json` 子路径导出；WFXM 改从 `@agent-rag/store-text/json` 导入 `JsonTextStore`，不再编译 SQLite 原型 |

全量回归出现一次并行 collect 抖动（5 个套件报 `Failed to load url sqlite`，单独/成组重跑均通过）；修复后二次全量 **2658 passed / 5 skipped**，typecheck 全包通过。

## 8. 记忆所有权（2026-11-30）

跨助手契约见 dsh-wfxm `docs/15-数据与契约.md` §十七，WFXM 侧的落点：

| 数据 | 正本 | WFXM 行为 |
|------|------|-----------|
| 用户画像 / 偏好 / 承诺 | agent-rag user scope | `reportSession` 投影画像；会话推断的 `facts[]` 默认 `candidate`，owner 确认后同 session + 同标题、`status=confirmed` 再报一次原地转正 |
| 项目约定 / 决策 / 任务结论 | agent-rag project scope | `reportTask` / `reportSession` 写入；不在本地再存一份当正本 |
| 文档 / 代码快照 / ADR | `project_knowledge` + git | 本地正本，不受上述迁移影响 |
| owner 手动记忆 | agent-rag（跨助手） + 本地 `durable_memories`（复核队列） | `/记住` 仍落本地候选；注入时 **agent-rag 优先**，本地 durable 只在共享记忆无命中时兜底，避免两套记忆同轮冲突 |

注入优先级实现见 `apps/api/src/wechat-inbound-butler.ts`（先召回共享记忆，`recallUserMemory` 有命中就跳过
`loadDurableMemorySystemPrefix`），测试覆盖「共享命中时不注入 durable」与「共享为空时回落 durable」。

## 9. 记忆适配器链（组合根，2026-11-30 设计）

### 9.1 结论

- **不**把记忆做成 pi 扩展 / MCP 工具。pi 的扩展与 hook 面用于工具、决策与命令，记忆是每轮必走的
  热路径；走扩展会让「记忆不可用」变成新的故障源。
- WFXM 已有的等价机制是**组合根端口注入**：`runButlerLoop` 只依赖 `SharedMemoryPorts`
  （`apps/api/src/wechat-inbound-butler.ts` 轮首召回 `:601`、轮末上报 `:902/:923`）。适配器在
  `createButlerMemoryFromEnv` 组装，loop 零改动。
- 适配器链固定为 `http(agent-rag) → durable(本地 durable_memories) → off(不生效)`：
  - 读：共享记忆有命中用共享；为空、抛错或超时用本地 durable（现有行为，见 §8）。
  - 写：共享写失败/超时/熔断时写本地 durable，标记 `degraded`，仅作本机召回与人工复核。
  - `off`：不装配端口，loop 走无记忆路径（与历史默认一致）。

### 9.2 现状与缺口

| 能力 | 现状 | 缺口 |
|------|------|------|
| 读兜底 | `runButlerLoop` 内联：`sharedMemoryHits === 0` 时读 durable | 逻辑散在 loop；无统一超时/熔断；无健康状态 |
| 写兜底 | HTTP 端口 catch 后仅 warn，写入丢失 | 共享不可用时任务/会话记忆直接丢失 |
| 模式 | 只按 `BUTLER_V5_MEMORY_URL` / `_PATH` 二选一 | 无法显式强制 `http` / `local` / `off`，排障只能改 URL |
| 诊断 | 仅错误 warn | 无法一眼看出当前链、是否降级、熔断是否打开 |

### 9.3 设计（精确落点）

**新增 `apps/api/src/local-memory.ts`**

```ts
export interface DurableMemoryAdapterOptions {
  readonly store: DurableMemoryStore
  readonly ownerId: string
  /** Test seam; defaults to Date.now. */
  readonly now?: () => number
}

export function createDurableMemoryAdapter(
  options: DurableMemoryAdapterOptions,
): SharedMemoryPorts
```

- `butler.recordSessionSummary(event)`：`sourceKind="message"`、`status="candidate"`、
  `provenance.messageId=event.sessionId`；`event.summary` 落一条，`event.facts[]` 逐条落，
  `provenance.note` 记 `kind/tags`。
- `butler.rememberUserMemory({fact})`：`sourceKind="owner"`、`status="confirmed"`，
  `content = "${title}\n${text}"`；按 `content` 去重（同 subject 已存在同 content 则跳过）。
- `task.recordTaskOutcome(event)`：`sourceKind="message"`、`status="confirmed"`、
  `provenance.messageId=event.taskId`，`content` 含 goal/summary/status/changedFiles/tests；
  同 `messageId` 已存在则跳过。
- 复用现有表与领域函数，不新建表/迁移：
  `createDurableMemoryRecord`、`selectDurableMemoriesForWorkingSet`、`matchDurableMemoryQuery`
  （`packages/domain/src/knowledge/durable-memory.ts`），`DurableMemoryStore.create/listBySubject`
  （`packages/persistence/src/durable-memory-store.ts:148`）。`subject = ownerId`。
- 校验失败（空 content、超 4000 字、非法 sourceKind）与存储异常一律 `warn` 后返回，不抛。

**新增 `apps/api/src/memory-runtime.ts`**

```ts
export type MemoryAdapterId = "http" | "durable" | "off"
export interface MemoryAdapter { readonly id: MemoryAdapterId; readonly ports: SharedMemoryPorts }
export interface MemoryChainState {
  readonly chain: string            // "http>durable" | "http" | "durable" | "off"
  readonly breakerOpen: boolean
  readonly consecutiveFailures: number
  readonly lastError?: string
}
export interface MemoryChainOptions {
  readonly primary?: MemoryAdapter
  readonly fallback?: MemoryAdapter
  readonly readTimeoutMs?: number   // 默认 800
  readonly writeTimeoutMs?: number  // 默认 1500
  readonly failureThreshold?: number // 默认 3
  readonly cooldownMs?: number       // 默认 30_000
  readonly now?: () => number
  readonly trace?: (event: string, detail?: Record<string, unknown>) => void
}
export function createMemoryChain(options: MemoryChainOptions): {
  readonly ports: SharedMemoryPorts
  readonly state: () => MemoryChainState
}
```

- 每次调用经 `Promise.race` 加超时；主适配器超时/抛错 → 记失败并按写/读分别降级。
- 连续失败 `failureThreshold` 次打开熔断 `cooldownMs`；打开期间跳过主适配器直接走 fallback。
  成功一次清零。
- 写方法（`recordSessionSummary` / `rememberUserMemory` / `recordTaskOutcome`）：
  主失败 → 调 fallback 同名方法；fallback 也失败 → `warn` 后返回，绝不抛。
- 读方法（`recallUserMemory`）：主返回非空 → 原样返回；主返回空/失败 → fallback 召回；
  两者皆空 → `[]`。
- `state()` 供启动日志与 `/demo/api/status` 展示（不包含 token）。
- `off` 不实现任何方法，装配层直接返回 `null`（与现状「未配置即关闭」一致）。

**改 `apps/api/src/butler-memory-bootstrap.ts`**

- `ButlerMemoryBootstrapDeps` 增加 `durableMemoryStore?: DurableMemoryStore`。
- `BUTLER_V5_MEMORY_MODE`：`auto`（默认）| `http` | `local` | `off`。
  | 模式 | 行为 |
  |------|------|
  | `auto` | 有 URL → `http>durable`（传入 store 时）否则 `http`；无 URL 有 PATH → `local`；都无 → `null` |
  | `http` | 必须 URL，否则启动即 `null` 并 warn；不启用 durable 兜底 |
  | `local` | 只走 `BUTLER_V5_MEMORY_PATH` embedded；忽略 URL |
  | `off` | 直接返回 `null` |
- 返回结构新增 `fallback?: "durable"` 与 `chain: string`，保持 `ports/ownerId/mode/target/projectId` 兼容，
  `mode` 增加 `"http+durable"` 取值。
- 旧变量 `BUTLER_V5_MEMORY_URL/PATH/TOKEN/OWNER_ID/CLIENT/TIMEOUT_MS/PROJECT_*` 语义不变。

**改 `tests/acceptance/harness.ts`**

- `makeAcceptanceApp` 选项增加 `memoryFactory?: (wiring: Wiring) => Promise<RoutesOptions["memory"] | undefined>`；
  wiring 建好后调用，`opts.memory` 仍优先。原因：demo 的 `loadMemoryOption()` 在 app 构建前执行，
  拿不到 `wiring.durableMemoryStore`（`apps/api/src/wiring.ts:46`）。

**改 `scripts/demo-server.ts`**

- 用 `memoryFactory` 传入 `wiring.durableMemoryStore`，启动打印 `memory chain=...`（不打印 token）。

### 9.4 验收

| # | 项 | 判定 |
|---|----|------|
| A1 | durable 适配器读写 | `local-memory.test.ts`（`makeTestDb()`）：remember→recall、task→recall、session fact 为 candidate 不召回、同内容去重、非法输入不抛 |
| A2 | 链降级（读） | `memory-runtime.test.ts`：主超时/抛错 → fallback；主空 → fallback；双空 → `[]` |
| A3 | 链降级（写） | 主写抛错/超时 → fallback 收到同名事件；双失败不抛且 `state().lastError` 有值 |
| A4 | 熔断 | 连续 3 次失败后跳过主；`cooldownMs` 后恢复；成功清零 |
| A5 | 模式与兼容 | `butler-memory-bootstrap.test.ts` 覆盖 `auto/http/local/off` 与旧 env 组合 |
| A6 | 实跑 | 停 8791 后在 4522 发一轮真实任务：turn 正常完成、trace 显示 `memory.fallback.durable`、重启 8791 后恢复 `chain=http>durable` 且共享记忆可召回 |
| A7 | 门禁 | `pnpm typecheck` + 定向测试 + `pnpm test` 全量通过 |

### 9.5 边界

- 不自动回放本地写入到 agent-rag（v1 明确不做，只留 `degraded` 标记供人工复核）。
- 不双写正本：项目结论仍以 agent-rag project scope 为正本，durable 仅存降级副本。
- 不改 `runButlerLoop` / pi 引擎 / agent-rag 协议 / 数据库表结构。
- 降级写入仍受 `durable_memories` 的 4000 字上限与状态机约束；超限截断后如实 warn。
- 4522 / demo 进程需重启才会加载新链；重启前行为不变。

### 9.6 实测（2026-11-30）

`pnpm demo:real`（4522，真实 LLM，`MODE=auto` + `DURABLE_MEMORY=1`），先停 8791：

| 步骤 | 观察 |
|------|------|
| 启动（8791 已停） | `mode=http+durable chain=http>durable`；`project resolve failed: fetch failed` 不阻塞 |
| 轮首召回 | `memory.primary.failed` → `memory.primary.swallowed` → 走 durable |
| 轮末写入 | 连续 3 次失败后 `memory.breaker.open`；`memory.fallback.durable {"operation":"recordTaskOutcome"}` |
| 直接问记忆（8791 仍停） | `memory.primary.skipped reason=breaker` + `memory.fallback.recall count=1`；回答引用刚才的任务 |
| 重启 8791 后再问 | `memory.breaker.closed`；共享 project scope 召回恢复，回答引用 agent-rag 中的交付约定 |

单测 23 条新增（local 6 / runtime 11 / bootstrap 6），定向 30 条通过；
`pnpm typecheck` 全包通过；全量 **305 文件 / 2683 passed / 5 skipped**。

## 10. 实跑复验暴露的问题：记忆项目定位错误（2026-11-30）

重启 4522 后问「根据长期记忆，LingWen 完成了哪些批次」，回答「查不到任何记录」，
但直接 `/v1/recall` 能命中 BD/BB。定位到两个叠加缺陷：

| # | 问题 | 根因 | 修复 |
|---|------|------|------|
| 8 | 启动时 agent-rag 未就绪 → 项目 scope 整进程不可见 | `createHttpMemory` 只在 bootstrap 解析一次 projectId；失败后不重试，只能靠重启进程恢复 | 召回/任务上报前懒重试解析（`BUTLER_V5_MEMORY_PROJECT_RETRY_MS`，默认 5000ms），成功即缓存；补单测 |
| 9 | 解析成功却解析到临时项目 `prj_a77a…`（空 scope） | 验收 harness 把 `BUTLER_V5_WORKSPACE_ROOT` 钉到 `/tmp/wb-accept-ws-*`；demo 在 `makeAcceptanceApp` 之后才改回工作区，记忆 bootstrap 已读到旧值 | `createButlerMemoryFromEnv` 支持显式 `deps.project`（优先于 env）；demo-server 传 `{ localPath: WORKSPACE }`；补单测 |

修复后复验：

- 启动日志 `project resolved: prj_d1e1655f0d775110` / `project=prj_d1e…`（不再是临时项目）；
- 4522 回答列出 AY/BB/BD 批次与完整交付约定（修复前为「查不到」）；
- 只读轮次（`pnpm test`，268 passed）结束后 `stats.total` 9→10、project scope 8→9；
  以「pnpm test 268」召回可命中该任务，且无 `memory.fallback` 日志（主链正常）。

> 遗留：agent-rag 项目表里残留一条空的 `path:/tmp/wb-accept-ws-*` 项目（`prj_a77a…`），
> 无记忆记录、不影响召回；可后续用管理接口清理。
