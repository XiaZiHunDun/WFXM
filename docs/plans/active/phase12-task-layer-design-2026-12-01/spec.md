# Phase 12 — 任务层需求与功能设计

> 状态：Draft（2026-12-01；§9 决策已定，待实施）
> 日期：2026-12-01
> 定位：把任务层从「实现已存在、契约散落」收敛为一份完整的需求与功能设计。
> 前置：
> - [`phase10 §4 任务层需求与设计（契约级）`](../phase10-layered-architecture-anchoring-2026-12-01/spec.md#L301-L404)
> - [`phase11 并发与 detached`](../phase11-task-concurrency-detached-2026-12-01/spec.md)
> - [`phase9 管家/任务收敛`](../phase9-task-layer-convergence-2026-12-01/spec.md)
> - [`phase3 任务层地基`](../phase3-task-layer-foundation-2026-11-20.md)

---

## 0. 一句话结论

任务层是**唯一执行者**：一个任务 = 一个会话 + 一个工作目录 + 一条可恢复转录 + 一条审批闸门 + 一份结构化报告。

Phase 10/11 已经落地了骨架（`PiTaskRunner`、`ButlerTaskPort`、审批、恢复、按项目并发、detached），但还没有一份完整设计回答：**工具面到底有多大、权限如何收窄、bash 如何隔离、报告与交付物如何定义、失败/取消/重试的边界是什么、子代理能走多远、如何观测与验收**。

本 spec 给出这些决策，并标出与现状的差距。实现另开 `tasks.md`，不在本文直接改代码。

---

## 1. 现状事实与差距

| 领域 | 现状（已核实） | 差距 |
| --- | --- | --- |
| 任务模型 | `PiTaskSessionRecord`：`taskId/projectId/cwd/status/snapshot/pendingStep/createdAt/updatedAt` | 缺少 `tests`、最近一轮 trace 等报告字段 |
| 生命周期 | `idle/running/paused/failed/closed`；`running` 不落库 | 没有「取消当前轮次」语义；取消只能靠 `close` 删会话 |
| 会话持久化 | `task_sessions` 表；snapshot v1；跨进程可恢复 | snapshot 字段无版本迁移策略说明 |
| 工作目录 | 项目根目录，`open()` 时 `realpath` | 无每任务 worktree（有意）；无任务级目录配额 |
| 路径安全 | `resolveInsideWorkspace`：realpath + 符号链接逃逸拒绝 + 悬空链接 fail-closed | `bash` 只继承 cwd/env，未接 bwrap 沙箱 |
| 工具面 | 7 个原生工具：`read/write/edit/bash/grep/find/ls` | 无 MCP；能力模型只用于子代理 |
| 审批 | `write/edit` 必审；危险 `bash` 必审；TTL 默认 30 分钟；`decidedAt` 保证恰好一次 | 审批策略无任务级覆盖；审批预览未接入任务层 |
| 资源限制 | 工具调用 24 次；轮次 30 分钟；bash 60s（可到 300s）；读/写 64KB；输出 32KB | 多数是硬编码，缺少环境变量入口 |
| 并发 | 同项目串行 + 全局上限 2；超限明确拒绝；detached 默认开 | 无「取消后释放槽位」的显式契约 |
| 报告 | `outcome`：progress/waiting/ready/blocked/failed/dropped；`changedFiles` | 无 `tests` 摘要；无附件交付 |
| 跟进 | `continue`、`retry`；暂停任务必须先审批 | 无 `cancel` |
| 子代理 | 任务层内部 `delegate_to_subagent`，禁止递归，能力白名单 | 无每个父任务的子任务数量上限 |
| 恢复 | 启动时结算已认领/过期审批；快照校验失败即报错 | 无「boot 时 running 记录」的防御性处理 |
| 记忆 | `TaskMemoryPort.recordTaskOutcome`；失败不影响任务 | 无任务级 trace 落库 |

---

## 2. 定位与非职责

### 2.1 定位

- 接收管家经 `ButlerTaskPort` 派发的**已授权目标**；
- 在自己的工作目录内规划、调用工具、验证结果；
- 需要副作用时走任务内审批闸门；
- 用结构化报告把结果交回管家；
- 可被跟進、重试、取消、恢复。

### 2.2 非职责

- 不判断用户意图、不决定是否接单；
- 不直接给用户发消息、不拥有渠道；
- 不修改管家会话；
- 不持有第二套呈现/记忆/审计出口；
- 不自行扩大授权范围（能力、目录、命令）。

---

## 3. 需求清单

### 3.1 功能需求

| ID | 需求 | 优先级 |
| --- | --- | --- |
| TR1 | 任务身份与作用域：`taskId + projectId + cwd + conversationId(+constraints)`，cwd 在 open 时固定 | P0 |
| TR2 | 生命周期：`idle/running/paused/failed/closed`；新增「取消当前轮次」语义 | P0 |
| TR3 | 准入：同项目串行 + 全局上限；拒绝可区分；取消/结束释放槽位 | P0 |
| TR4 | 会话持久化：快照跨进程可恢复，版本不兼容必须报错 | P0 |
| TR5 | 工作区：项目根目录；文件工具不得逃逸；bash 必须可沙箱化 | P0 |
| TR6 | 工具面：7 个原生工具；根任务可用全部；子任务按能力收窄 | P0 |
| TR7 | 审批：写/改/危险命令必审；批准恰好一次；拒绝/过期明确 | P0 |
| TR8 | 资源限制：工具调用、轮次、单命令、读写/输出大小有界且可配置 | P1 |
| TR9 | 结构化报告：`outcome + changedFiles + tests + lastReply/error` 可交付 | P0 |
| TR10 | 跟进/重试/取消：暂停必须先审批；重试不重复副作用 | P1 |
| TR11 | 子代理：仅一层、同工作区、能力不放大、数量有界 | P1 |
| TR12 | 恢复/记忆/观测：启动结算、记忆只读投影、任务级 trace 可查 | P1 |

### 3.2 非功能需求

- **安全**：路径逃逸、符号链接、二进制、超大文件、危险命令、密钥泄露都要 fail-closed。
- **确定性**：同一任务并发 `start` 不交错；同一审批不执行两次。
- **可恢复**：进程崩溃后 transcript 合法（单 system、toolCall/toolResult 配对）。
- **可观测**：每轮有 trace（工具名/结果/耗时），失败原因可定位。
- **可测试**：以上每条都有单元或集成测试，不依赖真实 LLM。

---

## 4. 功能设计

### 4.1 决策总览

| ID | 决策 | 说明 |
| --- | --- | --- |
| D1 | 任务作用域固定 | `open()` 时 `cwd = realpath(projectRoot)`；后续不可改目录；不做每任务 worktree |
| D2 | 生命周期不新增状态 | 取消 = 中止当前轮次，回到 `idle`，`outcome=dropped`，回复「已取消当前轮次」；`closed` 仍为管理性终止 |
| D3 | 准入沿用 Phase 11 | 同项目串行、全局上限 2、超限拒绝；取消/结束在 `track` 的 `finally` 释放槽位 |
| D4 | 快照版本严格校验 | `version !== 1` 直接失败；新增字段必须可选且有默认语义 |
| D5 | 根任务全工具，子任务按能力 | 根任务：7 工具 + delegate；子任务：`capabilities` 映射工具，且不得含 delegate |
| D6 | 任务层不接 MCP | 只读 MCP 留在管家白名单；任务层副作用只经原生工具 |
| D7 | 审批策略按任务继承 | 任务创建时读取 `BUTLER_V5_PI_APPROVAL`；不提供任务级覆盖，避免两套口径 |
| D8 | 报告不引入附件 | 用 `changedFiles` + `tests` 表达交付；附件投递等真实需求再开 |
| D9 | trace 只留最近一轮 | snapshot 新增 `lastTrace[]`（≤40 条），供 `/status` 排障；完整审计仍走日志/RuntimeStore |
| D10 | 子代理一层且数量有界 | 禁止递归；每个父任务最多 3 个已完成/在跑子任务；超额返回错误结果 |
| D11 | 记忆只做派生投影 | 只发任务结果摘要与改动/测试；原文转录不离开任务层 |
| D12 | bash 沙箱按宿主配置 | 复用 `BUTLER_V5_SANDBOX=bubblewrap`；未配置时进程内执行但打 warn；配置了但缺 bwrap 时 fail-closed |

### 4.2 任务模型与生命周期

```text
idle ──start──▶ running ──turn 结束──▶ idle
                  │                      │
                  ├─审批阻塞──▶ paused ──approve/resume──▶ running
                  ├─失败──────▶ failed ──retry──▶ running
                  ├─cancel────▶ idle（本轮中止，outcome=dropped）
                  └─close─────▶ closed（删除会话）
```

规则：

1. `running` 是进程内事实，不落库；`statusOf` 用 `inFlight` 覆盖为 `running`。
2. `paused` 必须带 `pendingStep`；没有待审批步骤的暂停是软暂停，可直接 continue。
3. `cancel` 只在 `running/paused` 可用：中止 Agent、保留转录、写 `lastReply="已取消当前轮次。"`、清空 pending、状态 `idle`。
4. `close` 只做管理性删除（`runner.close`），不暴露给管家日常调用。
5. 取消或结束后，准入槽位必须释放；释放发生在轮次 settle 的 `finally`。

### 4.3 准入与并发

沿用 Phase 11：

- `admit(projectId, taskId)` 同步检查：同项目已有其他任务 → `project-busy`；全局已满 → `global-limit`。
- 用户可见任务超限**立即拒绝**，不排队。
- 执行层 `GlobalAgentLock` 仍保留同项目 FIFO，用于子代理等内部调用。
- `cancel` 后不得再占用项目槽位；若取消发生在 detached 运行中，`onSettled` 仍应发「已取消」通知（按 outcome=dropped 静默或按规则推送）。

### 4.4 会话与持久化

`PiTaskSessionSnapshot` 目标字段：

```ts
interface PiTaskSessionSnapshot {
  version: 1
  systemPrompt: string
  summary?: string
  messages: readonly unknown[]
  lastReply?: string
  lastError?: string
  conversationId?: string
  parentTaskId?: string
  capabilities?: readonly string[]
  constraints?: readonly string[]
  changedFiles?: readonly string[]
  tests?: { command: string; passed: boolean; summary?: string }
  lastTrace?: readonly string[]
}
```

规则：

- `messages` 必须满足：首条 system、最多一条 system、toolResult 必须有 `toolCallId`。
- 快照损坏或版本不支持 → 任务失败并明确报错，不静默重置（避免重复副作用）。
- `changedFiles` 跨轮次累计并去重；任务层存原始路径，适配器转项目相对路径。
- `lastTrace` 只保留最近一轮，最多 40 条，条目形如 `tool:read:ok`、`approval:required:write`。

### 4.5 工作区与路径安全

- 工作目录 = 项目根目录（`projects[projectId]`），`open()` 时 `realpath` 并校验是目录。
- 文件工具统一走 `resolveInsideWorkspace`：
  - 绝对/相对路径都先落成绝对路径；
  - 已存在目标用 `realpath` 校验；
  - 新文件向上找到最近存在祖先再校验；
  - 悬空符号链接、权限错误 → fail-closed。
- 扫描类工具跳过 `node_modules/.git/dist/.turbo/coverage`，条目上限 20,000，结果上限 200。
- 文件工具不允许二进制：读取含 `\0` 拒绝；写入含 `\0` 拒绝。

### 4.6 工具面与能力

| 工具 | 作用 | 默认审批 | 主要限制 |
| --- | --- | --- | --- |
| `read` | 带行号读文本 | 否 | 单文件 ≤64KB，≤2000 行 |
| `write` | 创建/覆盖文件 | 是 | 内容 ≤64KB，路径在 workspace 内 |
| `edit` | 精确替换 | 是 | 文件 ≤64KB，多匹配需 `replaceAll` |
| `bash` | 执行命令 | 破坏性命令必审 | 默认 60s（可到 300s），输出 ≤32KB，env 白名单 |
| `grep` | 正则搜索 | 否 | 200 命中，单文件 ≤1MB |
| `find` | glob 找文件 | 否 | 200 命中 |
| `ls` | 列目录 | 否 | 仅 workspace 内 |
| `delegate_to_subagent` | 委派子任务 | 否 | 仅根任务；禁止递归；数量有界 |

能力映射（子任务）：

| capability | 工具 |
| --- | --- |
| `read_file` | `read/grep/find/ls` |
| `write_file` | `write` |
| `edit_file` | `edit` |
| `run_command` | `bash` |
| `general` | `read/grep/find/ls` |

### 4.7 审批与授权

- 默认策略：`write`/`edit` 必审；`bash` 命中破坏性模式必审（`rm/mv/dd/tee/sed -i/重定向` 等）。
- `BUTLER_V5_PI_APPROVAL=never` 全部放行；`always` 全部必审；仅用于开发/测试。
- 审批步骤持久化为 `pendingStep`；批准前写 `decidedAt` 认领，保证跨进程恰好一次。
- `BUTLER_V5_APPROVAL_TTL_MS` 同时作用于 legacy 与任务审批：默认 30 分钟，`<=0` 关闭过期；预览受 `BUTLER_V5_APPROVAL_PREVIEW` 控制。
- 拒绝：写入拒绝结果、清空 pending、不重试该调用；过期：明确「审批已过期，本步未执行」。
- 同一 assistant 消息里审批阻塞后的后续调用不得执行，统一补「等待审批，本步未执行」。

### 4.8 沙箱与资源限制

现状：任务 `bash` 直接 `spawn("bash", ["-lc", ...])`，只做 cwd/env 白名单，没有 bwrap。

目标：

1. 任务 `bash` 通过 `TaskShellPort` 执行；默认真实实现 `spawn`，生产可注入 bwrap 实现。
2. 宿主 `BUTLER_V5_SANDBOX=bubblewrap` 时，任务 `bash` 必须走 `packages/adapters/src/sandbox/bubblewrap-runner` 的隔离参数；缺 bwrap → fail-closed（返回错误结果，不降级执行）。
3. 宿主未配置沙箱时，任务 `bash` 仍可执行，但装配时打一次 warn：`[task] bash runs without sandbox`。
4. 资源上限：
   - 工具调用：默认 24，`BUTLER_V5_TASK_MAX_TOOL_CALLS` 可配；
   - 轮次超时：`BUTLER_V5_TASK_TIMEOUT_MS`（默认 30 分钟）；
   - 单命令：默认 60s，单次可请求到 300s，`BUTLER_V5_TASK_BASH_TIMEOUT_MS` 改默认；
   - 输出/读写字节：保持常量为默认，后续按需开放。
5. 环境变量只透传白名单：`PATH/HOME/LANG/LC_ALL/NODE_ENV/TERM/TMPDIR`；显式传入的 env 覆盖。

### 4.9 结构化报告与交付

`ButlerTaskOutcome` 判定：

| 条件 | outcome |
| --- | --- |
| 轮次运行中 | `progress` |
| `paused` | `blocked` |
| `failed` | `failed` |
| `closed` / 取消 | `dropped` |
| `idle` 且有 `lastReply` | `ready` |
| 其他 `idle` | `waiting` |

`ButlerTaskRef` 目标字段：

```ts
interface ButlerTaskRef {
  taskId: string
  projectId: string
  conversationId?: string
  status: "idle" | "running" | "paused" | "failed" | "closed"
  outcome?: "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped"
  summary?: string
  pending?: { toolName: string; reason: string; requestedAt?: string }
  lastReply?: string
  error?: string
  changedFiles?: readonly string[]
  tests?: { command: string; passed: boolean; summary?: string }
  approvalOutcome?: "approved" | "denied" | "expired" | "duplicate"
}
```

- 完成通知：项目 + 任务前 8 位 + 标题 + 改动文件 + 结果；失败附原因。
- `progress/dropped` 默认静默，除非规则显式要求。
- 附件交付（`attachments`）不在本 phase；`changedFiles` 已能让用户定位产物。

### 4.10 跟进、重试、取消

| 操作 | 允许状态 | 规则 |
| --- | --- | --- |
| `continue` | `idle/failed` | 合并 constraints；复用同一 taskId；暂停任务拒绝 |
| `retry` | `failed`；软暂停（无 pending） | 复用原 goal 与 constraints；带 pending 的暂停不自动批准 |
| `approve` | `paused + pending` | 批准/拒绝恰好一次；过期/重复可区分 |
| `cancel` | `running/paused` | 中止本轮、保留转录、回到 idle、释放槽位 |

取消不删除任务；用户仍可 `/status` 查看、`/continue` 继续或 `retry`。

### 4.11 子代理

- 只在任务层创建；父任务带 `delegate_to_subagent`，子任务不带。
- 子任务 `parentTaskId` 非空；`projectId/cwd` 继承父任务。
- 能力白名单 ⊆ 父任务；非法能力直接拒绝，不创建会话。
- 数量：每个父任务最多 3 个子任务（含已完成）；超额返回「子任务数量已达上限」。
- 并发：子任务不占项目准入门槛，但占执行层全局槽位，同项目与父任务 FIFO。
- 结果：子任务结束时经 `onSettled` 通知父会话 owner；父任务可通过 `list` 查看。

### 4.12 恢复与崩溃一致性

- 启动扫描 `paused` 任务：
  - `pendingStep.decidedAt` 已认领 → 结算为「该审批已处理，未重复执行」；
  - 超过 TTL → 结算为「审批已过期，本步未执行」；
  - 未过期 → 保持等待。
- 防御性处理：若从存储读到 `status=running`（历史/异常），视为上次中断，改为 `failed`，`lastError="上次执行被中断，请重试。"`。
- 中断的 tool batch 在下一轮开始前补齐「未执行」结果，保证 transcript 合法。
- `queued` 不落库：重启后不存在跨进程排队。

### 4.13 记忆与可观测

- 记忆：每轮成功/失败后调用 `TaskMemoryPort.recordTaskOutcome`，只传摘要、改动文件、测试结果；失败仅打日志。
- trace：`PiTaskTurnResult.traces` 返回调用方；最近一轮写入 `snapshot.lastTrace`，供 `/status`/诊断使用。
- 日志：任务 id、项目、轮次、工具名、耗时、失败原因；不打印文件内容与密钥。
- 审计：沿用现有 `RuntimeStore`/日志出口，不新增表。

---

## 5. 端口契约（目标终态）

```ts
interface ButlerTaskPort {
  start(input: {
    projectId: string
    goal: string
    conversationId?: string
    taskId?: string
    idempotencyKey?: string
    constraints?: readonly string[]
    detached?: boolean
    notify?: boolean
  }): Promise<ButlerTaskRef>

  status(taskId: string): Promise<ButlerTaskRef | null>
  list(projectId?: string): Promise<readonly ButlerTaskRef[]>
  continue?(taskId: string, goal: string, constraints?: readonly string[]): Promise<ButlerTaskRef | null>
  approve?(taskId: string, approved: boolean): Promise<ButlerTaskRef | null>
  retry?(taskId: string): Promise<ButlerTaskRef | null>
  cancel?(taskId: string): Promise<ButlerTaskRef | null>
}
```

`start` 在准入门槛失败时抛 `ButlerTaskAdmissionError`；`cancel` 对未知/已结束任务返回 `null` 或当前 ref（不抛错）。

---

## 6. 验收标准

1. 同项目第二个任务被明确拒绝；不同项目可并行（上限 2）；取消后槽位可复用。
2. 拒绝审批后文件不变；批准后恰好执行一次；过期/重复/跨会话审批可区分。
3. 跨进程恢复后 transcript 合法；已认领/过期审批不重跑；损坏快照明确失败。
4. `ready/blocked/failed/dropped` 均能映射到用户可见结果；`progress` 不打扰。
5. 路径逃逸、符号链接、悬空链接、二进制、超大文件全部被拒。
6. 任务 `bash` 在 `BUTLER_V5_SANDBOX=bubblewrap` 下走 bwrap；缺 bwrap 时 fail-closed，不静默降级。
7. 子代理不能递归、不能扩权、不能超过数量上限。
8. 取消运行中的任务后状态为 `idle`、转录保留、可按 `continue` 继续。
9. 任务层 import 图不包含管家循环与渠道入口（架构测试锁定）。
10. `pnpm typecheck`、改动文件 eslint、全量 `pnpm test` 全绿。

---

## 7. 实施批次（批准后拆 tasks.md）

| 批次 | 内容 | 主要文件 |
| --- | --- | --- |
| P12-A | 契约补齐：`cancel`、`tests`、`lastTrace`；工具调用/bash 超时 env | `butler-task.ts`、`pi-task-session.ts`、`pi-task-runner.ts`、`pi-task-adapter.ts`、`butler-runtime.ts` |
| P12-B | 任务 `bash` 沙箱化与 fail-closed；资源限制配置 | `pi-native-tools.ts`、`butler-assembly.ts`、`sandbox` 适配 |
| P12-C | 报告/通知补 `tests`；子代理数量上限；取消后释放与通知 | `pi-task-adapter.ts`、`butler-inbound.ts`、`butler-runtime.ts` |
| P12-D | 恢复防御（running 记录）、架构守卫、测试矩阵与 ENV 文档 | 测试、`docs/ENV.md`、`tests/architecture/` |

---

## 8. 明确不做

- 每任务 worktree / 每任务独立目录（用户需要直接看到项目根目录改动）。
- 同项目并行（产品约束：同项目一次只做一个任务）。
- 附件投递（`attachments`）；用 `changedFiles` 代替。
- 任务层直连 MCP 副作用工具。
- 跨进程任务调度器/持久化排队。
- 任务级独立模型路由（沿用当前 task 模型配置）。

---

## 9. 已定决策（Owner 授权自行裁定，2026-12-01）

| ID | 决策 | 理由 |
| --- | --- | --- |
| Q1 | 任务 `bash` 跟随宿主 `BUTLER_V5_SANDBOX`：值为 `bubblewrap` 时必须走 bwrap，缺 bwrap 直接 fail-closed；未设置时在进程内执行，并在装配时打一次 `[task] bash runs without sandbox` warn。不在任务层新增独立沙箱开关。 | 与 `docs/ENV.md §10` 的宿主口径一致，避免任务层与宿主出现两套隔离配置；生产安全由宿主统一负责。 |
| Q2 | 本 phase 不做附件交付。任务报告用 `changedFiles` + `tests` 表达交付；附件投递等真实渠道文件需求再立项。 | 当前用户可直接在项目根目录取文件；主动推送附件涉及渠道协议、大小、脱敏与失败重试，收益不足。 |
| Q3 | 任务层不接 MCP（含只读）。只读 MCP 留在管家层白名单；任务层副作用只经 7 个原生工具。 | 保持任务层工具面可枚举、可审批、可测试；避免 MCP 工具绕过任务审批闸门。 |
| Q4 | 每个父任务最多 3 个子任务（含已完成与在跑）；先硬编码，等真实需要再配置化。 | 子代理用于拆并行子问题，3 个足够覆盖常见场景；防止任务树失控。 |
