# Phase 21 — 任务层输入覆盖与边界收口

> 日期：2026-12-17
> 范围：任务层（`PiTaskRunner` + `ButlerTaskPort` + `pi-native-tools`）对派发输入、审批决策、工具调用、生命周期操作与异常恢复的覆盖盘点
> 前置：
> - [`phase12 任务层需求与功能设计`](../phase12-task-layer-design-2026-12-01/spec.md)（任务层设计 SSOT，§9 决策已定）
> - [`phase11 并发与 detached`](../phase11-task-concurrency-detached-2026-12-01/spec.md)
> - [`phase20 管家输入覆盖`](../phase20-butler-input-coverage-2026-12-16/spec.md)（同款方法论：语料 + 契约测试 + 缺口晋升）
> - [`ADR-0002 管家/任务收敛`](../../adr/2026-12-01-butler-task-layer-convergence.md)
> 语料：`tests/eval/corpus/task-layer-cases.ts`（**已落地（P21-C）**，44 条纯数据语料）
> 验收：`tests/eval/scenarios/24-task-layer-coverage.test.ts`（**已落地（P21-C）**）

## 1. 目标

1. 回答三个问题：任务层的「输入」有哪些类别？每类输入当前能否正确处理？处理不了的卡在哪个门（准入 / 审批 / 门禁 / 恢复）？
2. 把「任务层设计 vs 当前实现」的差距收敛成一份**可枚举的缺口清单**（P12 已设计但未落地的项），逐条判定「要修 / 不修 / 设计内边界」。
3. 为任务层建立与 P20 同款的可执行覆盖基线：一份纯数据语料 + 一份契约测试，锁住任务层的行为契约，后续实现据此晋升为运行时断言。

## 2. 现状结论（2026-12-17）

### 2.1 任务层范围

任务层是**唯一执行者**，物理上分两块：

- **执行引擎** `packages/runtime/src/execution/`：`pi-task-runner.ts`（会话生命周期 / 审批闸门 / 并发准入 / 崩溃恢复 / 子代理）、`pi-engine.ts` / `conversation-loop.ts`（两种循环引擎，默认原生）、`pi-native-tools.ts`（7 个原生工具）、`pi-approval-policy.ts`（审批门禁）、`repo-map.ts`、`write-verify.ts`、`pi-snapshot.ts`、`pi-run-recovery.ts`。
- **宿主侧装配** `apps/api/src/task/`：`layer.ts`（端口注册表）、`run.ts`（`TaskRecord` + `Procedure` 待办执行与步骤推进）、`run-background.ts`、`approval-*`、`delegation-grants.ts`、`exec-audit.ts`。

管家层经 `ButlerTaskPort`（`packages/ports/src/core/butler-task.ts`）派发，由 `pi-task-adapter.ts` 承接 pi 细节；管家层**永远看不到 pi 内部**，写工作区（`write_file` / `edit_file` / `run_command`）在管家层是 `BUTLER_FORBIDDEN_TOOLS`，全部归任务层。

### 2.2 已核实差距（P12 设计 vs 当前实现）

| P12 设计项 | 设计出处 | 当前实现 | 判定 |
| --- | --- | --- | --- |
| `lastTrace[]`（≤40 条，供 `/status` 排障） | §4.4 / D9 | **已落地（P21-A）**：`snapshot.lastTrace` 落盘 + `task_log` 优先 trace | ✅ |
| `tests` 报告字段（`command/passed/summary`） | §4.9 / TR9 / D8 | **已落地（P21-A）**：`snapshot.tests` + `ButlerTaskRef.tests` 透传 | ✅ |
| 子代理数量上限（每父任务 ≤3） | §4.11 / D10 / Q4 | **已落地（P21-B）**：`setDelegationHandler` 计数，超额抛「已达上限」 | ✅ |
| `cancel` 语义（中止本轮回 `idle`、保留转录、`outcome=dropped`、可继续） | §4.10 / D2 | **已落地（P21-B）**：新增 `runner.cancel()` 回 `idle` + `lastTurn=cancelled`，`close` 仍为管理性删除 | ✅ |
| 审批预览接入任务层 | §1 差距表 | 任务层 `pendingStep` 无预览；预览由管家 `buildApprovalPreview` 生成 | 部分（管家已生成，任务层不重复，见 §9） |
| bash 沙箱跟随宿主 + fail-closed | §4.8 / D12 / Q1 | **已落地**（`resolveTaskBashSandbox` + `bashSandbox` 注入，缺 bwrap fail-closed） | ✅ |
| 资源限制 env（`BUTLER_V5_TASK_*`） | §4.8 | **已落地**（`MAX_TOOL_CALLS` / `CONTEXT_MAX_CHARS` / `TIMEOUT_MS`） | ✅ |
| 路径安全 / 二进制 / 超大文件 fail-closed | §4.5 | 已落地（`resolveInsideWorkspace` + `\0` 拒绝 + 大小上限） | ✅ |
| 并发准入 / detached / 审批恰好一次 / 崩溃恢复 | §4.3 / §4.7 / §4.12 | 已落地 | ✅ |

结论：P12 的骨架（并发、审批、恢复、沙箱、资源、路径）已落地；「报告可观测性」（`lastTrace`/`tests`）于 P21-A 落地，「子代理边界」（数量上限 G3）与「取消语义」（D2 对齐 G4）于 P21-B 落地，**P12 设计 vs 实现的差距已全部收敛**。

## 3. 边界逐条确认（6 条）

| # | 边界 | 判定 | 理由与去向 |
| --- | --- | --- | --- |
| 1 | `task_log` 只显示 `lastReply` 尾巴，非真日志 | **已修（P21-A）** | `snapshot.lastTrace` 落盘 + `task_log` 优先 trace（见 §6 G1 / §10） |
| 2 | cron `schedule-run` 不走任务层（走 `runButlerLoop` 只读白名单） | **不修** | schedule 非 `TaskRecord`、需 `quietSuccess` / 工具白名单，属渠道/调度层设计（生产架构 §6.0、ADR M2 边界）；非任务层缺陷。记录为已知边界 |
| 3 | 子代理限制（禁止递归 ✅ / 数量上限 ✅ / 能力只有工具名粒度） | **已修** | 「禁止递归」与「每父任务 ≤3」均落地（§6 G3）；「能力只有工具名范围、无路径/域名/次数/预算/指纹租约」是生产架构 §4 已知限制，属后续能力租约立项，**本 phase 不做** |
| 4 | 审批双轨（legacy ScopedGrant vs pi pending）并行 | **不修** | ADR M2 明确的迁移期现状，靠「legacy waiting step 优先」避免互抢；架构收敛遗留，另行立项 |
| 5 | Procedure 无 DAG / 无并行 / 无 WorkflowRun | **不修** | 生产架构 §6.0e 明确产品边界；线性模板 + 步骤推进是既定形态 |
| 6 | 渠道入口承载斜杠命令 / 意图短路 | **不修** | §9 P0 偏差，属渠道/管家层，不在任务层；另行立项 |

## 4. 任务层输入场景模型

任务层的「输入」不是用户自然语言，而是五类结构化触发。用一份纯数据语料枚举，锁住每类输入期望的行为契约。

```ts
type TaskTrigger =
  | "dispatch"   // 管家/宿主派发：goal + mode + constraints + idempotencyKey + procedureAdvance
  | "approval"   // 审批决策：approve/deny（含过期/重复/越权）
  | "lifecycle"  // continue / retry / cancel
  | "tool_call"  // 任务模型发起的工具调用（受门禁）：read/write/edit/bash/grep/find/ls/delegate
  | "recovery"   // 异常：崩溃恢复 / 快照损坏 / 超时 / stuck-loop

interface TaskLayerCase {
  readonly id: number
  readonly group: TaskGroup            // dispatch / gate / approval / lifecycle / recovery
  readonly trigger: TaskTrigger
  readonly input: string               // 场景描述（goal 文本 / 工具名+参数特征 / 决策）
  readonly tool?: string               // tool_call 时的工具名
  readonly expect: TaskExpect          // 期望行为
  readonly risk?: TaskRisk             // R0_read / R1_local_write / R2_destructive / R3_integrity
  readonly gap?: TaskGapId             // 未落地的 P12 设计项；有值即 planned
  readonly note?: string
}

type TaskExpect =
  | "admit"            // 准入通过，开始执行
  | "admit_reject"     // 准入拒绝（project-busy / global-limit）
  | "allow"            // 直接放行（read/grep/find/ls）
  | "approve_required" // 需要审批（write/edit/破坏性 bash/浏览器写动作）
  | "blocked"          // 完整性 blocked（测试篡改，不可批）
  | "deny_close"       // 拒绝后终态 close，不重试该调用
  | "expired"          // 审批过期，本步未执行
  | "duplicate"        // 审批重复（decidedAt 已认领），不二次执行
  | "forbidden"        // 越权（不属会话/项目）
  | "resume"           // 批准后 resume 同一 Run 继续
  | "cancel_idle"      // cancel 回 idle、保留转录、可 continue（P12 D2）
  | "recover_interrupted" // 孤儿 running 标记中断，不自动重放工具
  | "fail"             // 失败（快照损坏/超时/stuck-loop/planOnly）

type TaskRisk = "R0_read" | "R1_local_write" | "R2_destructive" | "R3_integrity"

type TaskGapId = "lastTrace" | "tests_report" | "subagent_limit" | "cancel_idle"
```

断言口径（对齐 P20）：

- **不比对文案**：比对 `trigger + tool + expect + risk + gap`。
- **失败是成功用例**：超时/快照损坏/越权/过期/重复的期望就是 `fail` / `expired` / `duplicate` / `forbidden`。
- **审批确定性优先**：`write`/`edit` 永远 `approve_required`；破坏性 `bash`（`rm/mv/dd/tee/sed -i/重定向`）永远 `approve_required`；测试篡改永远 `blocked`。
- **外部依赖可注入**：审批策略、`PiTaskSessionStore`、沙箱、模型都可 fake；不依赖真实 LLM。

## 5. 覆盖矩阵（目标）

| 组 | id | 触发 | 目标行为 | 当前状态 |
| --- | --- | --- | --- | --- |
| 派发 dispatch | 1-6 | `dispatch` | goal 派发、`plan`/`read_only` 收窄工具、constraints 注入、idempotencyKey 去重、procedureAdvance 推进、未知项目拒绝 | 可用 |
| 准入 gate | 7-10 | `dispatch` | 同项目串行、全局上限 2、`project-busy`/`global-limit` 明确拒绝、结束释放槽位 | 可用 |
| 工具门禁 gate | 11-24 | `tool_call` | read/grep/find/ls 放行；write/edit 必审；破坏性 bash 必审；非破坏 bash 放行；测试篡改 blocked；路径逃逸/符号链接/二进制/超大文件/超输出 fail | 可用（`lastTrace` 缺口不阻塞行为） |
| 审批 approval | 25-32 | `approval` | 批准恰好一次、拒绝终态、过期、重复、越权、TTL、`decidedAt` 防重 | 可用 |
| 生命周期 lifecycle | 33-38 | `lifecycle` | continue 合并 constraints、retry 复用 goal、cancel 回 idle（outcome `dropped`）、暂停必须先审批 | 可用 |
| 恢复 recovery | 39-44 | `recovery` | 孤儿 running 中断、decidedAt 已认领结算、TTL 过期结算、快照损坏报错、超时、stuck-loop、planOnly 判失败 | 可用 |

目标基线（实施后）：**supported = 全部 44 条、planned = 0**（先把 P12 未落地 4 项补上，见 §6）。语料里的 `gap` 字段即 P12 未落地项的占位，实现后删除 `gap` 并把期望从「当前行为」改为「目标行为」。

## 6. 缺口清单（待修）

| ID | 缺口 | 目标行为 | 主要文件 | 优先级 |
| --- | --- | --- | --- | --- |
| G1 | `lastTrace` + `task_log` 结构化 | `snapshot.lastTrace[]`（≤40 条，`tool:read:ok` / `approval:required:write` 形）；`task_log` 返回最近一轮 trace，非 `lastReply` 尾巴 | `pi-task-session.ts`、`pi-task-runner.ts`、`pi-task-adapter.ts`、`butler-runtime.ts` | P0 |
| G2 | `tests` 报告字段 | `ButlerTaskRef.tests` + `PiTaskSessionSnapshot.tests`；write/edit 批次后 `write-verify` 结果落 `tests`，完成通知带测试摘要 | `butler-task.ts`、`pi-task-session.ts`、`pi-task-runner.ts`、`pi-task-adapter.ts` | P0 |
| G3 | 子代理数量上限 | 每父任务 ≤3（含已完成/在跑）；超额返回「子任务数量已达上限」；先硬编码（P12 Q4） | `pi-task-adapter.ts`（`setDelegationHandler`） | P1 |
| G4 | `cancel` 语义对齐 D2 | 中止本轮、保留转录、`status=idle`、`outcome=dropped`、可 `continue`/`retry`；`close` 仍为管理性删除（`runner.close`） | `pi-task-runner.ts`、`pi-task-adapter.ts`、`butler-runtime.ts` | P1 |

> G1–G4 全部落在 P12 已定决策范围内，不引入新设计、不新增状态值。**G1/G2 于 P21-A 落地，G3/G4 于 P21-B 落地**（2026-12-17），`butler-runtime.ts` 保持 ≤1912 行（当前 1911）。

## 7. 与 eval 套件接入

- 语料：`tests/eval/corpus/task-layer-cases.ts`（纯数据，不执行；44 条）
- 契约测试：`tests/eval/scenarios/24-task-layer-coverage.test.ts`
  - 校验 44 条、id 连续唯一、5 组分布；
  - 校验 `tool` 引用的工具都存在（`TASK_TOOL_CATALOG`：7 原生工具 + delegate），`gap` 引用的缺口都存在且无孤儿；
  - 锚定 `supported / planned` 基线，G1–G4 落地后 `planned=0`；
  - 高风险断言：`write`/`edit` 不可直接放行（`approve_required` 或 fail-closed），测试篡改必为 `blocked`，R2/R3 不可放行；
  - 选 1 条 `supported` 派发用例走 `runEvalScenario`（管家 → `start_task`），证明语料可晋升为端到端运行时断言；任务层自身门禁（审批恰好一次 / 取消回 idle / 子代理上限 / 工具门禁 / 崩溃恢复）已在单测落地为运行时断言。
- 晋升规则：G1–G4 每落地一项，把语料里对应 `gap` 删掉、期望改为目标行为，场景从静态断言变运行时断言。

## 8. 实施顺序

1. P21-A（P0）：G1 `lastTrace` + G2 `tests` 报告字段 → 更新场景 24 基线。
2. P21-B（P1）：G3 子代理数量上限 + G4 `cancel` 语义对齐 → 更新场景 24 基线。
3. P21-C：契约测试 `24-task-layer-coverage.test.ts` 全量 + 语料缺口清空（`planned=0`）+ `docs/TESTS.md` / `docs/ENV.md`（如需）同步。

每批完成一个缺口，从语料摘对应 `gap` 并新增运行时断言；不动 `packages/runtime/src/butler/butler-runtime.ts` 的冻结基线（≤1912 行）。

## 9. 明确不做

- 能力租约细化（子代理的路径/域名/次数/预算/批准指纹）——生产架构 §4 已知限制，另行立项。
- 审批双轨合并（legacy ScopedGrant × pi pending）——架构收敛遗留，另行立项。
- cron `schedule-run` 迁入任务层——schedule 非 `TaskRecord`，走只读白名单是既定设计。
- Procedure DAG / 并行 / WorkflowRun——产品边界明确不做。
- 渠道入口斜杠命令/意图短路下沉——渠道/管家层架构偏差，另行立项。
- 任务层直连 MCP 副作用工具——P12 Q3 已定，保持 7 个原生工具可枚举。
- 附件投递——P12 Q2 已定，用 `changedFiles` + `tests` 表达交付。

## 10. 实施进展（2026-12-17，P21-A / P21-B / P21-C 已落地）

G1 `lastTrace` 与 G2 `tests` 报告字段（P21-A）已落地：

- 契约（`packages/ports/src/core/`）：`PiTaskSessionSnapshot` / `ButlerTaskRef` 新增 `lastTrace?: readonly string[]` 与 `tests?: TaskMemoryTestResult`（复用 `task-memory.ts` 的 `TaskMemoryTestResult`，无类型漂移）。
- 运行时（`packages/runtime/src/execution/pi-task-runner.ts`）：`runTurn` 结束把 `traces.slice(-40)` 写入 `snapshot.lastTrace`，`testResultOf(toolCalls)` 写入 `snapshot.tests`。
- 适配器（`packages/runtime/src/butler/pi-task-adapter.ts`）：`toRef` 透传 `lastTrace`（空数组不展开）与 `tests` 到 `ButlerTaskRef`。
- 消费端（`packages/runtime/src/butler/butler-runtime.ts`）：`task_log` 优先显示 `lastTrace`，无 trace 时回退 `lastReply` 尾巴。

G3 子代理数量上限 与 G4 `cancel` 语义对齐（P21-B）已落地：

- G3（`packages/runtime/src/butler/pi-task-adapter.ts`）：`setDelegationHandler` 顶部 `MAX_SUBAGENTS_PER_PARENT = 3`，`runner.listStored()` 过滤 `parentTaskId` 计数，超额抛「子任务数量已达上限（最多 3 个）」；先硬编码（P12 Q4）。
- G4（`packages/runtime/src/execution/pi-task-runner.ts`）：新增 `runner.cancel()`，设置 `cancelRequested`、abort、清 `pendingStep`、落 `status=idle`、`lastReply="已取消当前轮次，可继续。"`、`lastTurn="cancelled"`；`runTurn` 尾部按 `cancelled` 分支收尾且不投影 memory；`pause()` 回归纯软暂停（移除 `close:true` 分支），`close()` 仍为管理性删除。
- G4 持久信号（`packages/ports/src/core/pi-task-session.ts`）：`lastTurn` 联合新增 `"cancelled"`；`pi-task-adapter.ts` 的 `outcomeOf` 把 `lastTurn === "cancelled"` 映射 `dropped`（否则 idle 会被判 `ready`），`cancel()` 改调 `runner.cancel()`。
- 消费端（`packages/runtime/src/butler/butler-runtime.ts`）：`cancel_task` 文案改为「本轮已中止，可 /continue 继续或 /retry 重试」；文件保持 ≤1912 行（当前 1911）。
- 测试：`pi-task-runner.test.ts`（取消运行中回合回 idle、保留转录、`lastTurn=cancelled`）、`pi-task-adapter.test.ts`（`cancel` 回 idle 且 `outcome=dropped`、父任务第 4 个子代理被拒）各 +1/+2。
- 回归修复：`runTurn` 开始时与 `pauseRequested` 一并复位 `cancelRequested = false`，避免取消后 `/continue` 的新回合被再次误判为取消（补 runner 与 adapter 各 1 条回归断言）；受影响 3 文件 104 用例通过，`pnpm verify:static` 全绿。

P21-C（语料 + 契约测试 + docs 同步）已落地：

- 语料（`tests/eval/corpus/task-layer-cases.ts`）：44 条、5 组（dispatch 6 / gate 18 / approval 8 / lifecycle 6 / recovery 6）、五类触发（dispatch 10 / tool_call 14 / approval 8 / lifecycle 6 / recovery 6）；`TASK_TOOL_CATALOG` 8 工具（7 原生 + delegate）；`TASK_GAPS` 为空（G1–G4 全部落地），`planned=0`。
- 契约测试（`tests/eval/scenarios/24-task-layer-coverage.test.ts`）：锁 44 条 id 连续唯一、5 组/触发分布、8 工具全被覆盖且缺口无孤儿、supported/planned=44/0、高风险断言（write/edit 不可直接放行、测试篡改 blocked、R2/R3 不可放行）；另选 1 条派发用例走 `runEvalScenario`（管家 → `start_task`）证明语料可晋升为运行时断言。
- docs：`docs/TESTS.md` §0 Eval 计数 6→7、Total 274→275、§7 门禁说明补任务层 44 条语料；`docs/ENV.md` 无新增 env（G3 上限为硬编码常量），无需改动。

至此 P21 全部三批（P21-A/B/C）完成：P12 设计 vs 实现的 4 项差距（`lastTrace`/`tests`/子代理上限/`cancel` 语义）已收敛，语料与契约测试锁住任务层输入覆盖基线。
