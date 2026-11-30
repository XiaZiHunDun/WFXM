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
