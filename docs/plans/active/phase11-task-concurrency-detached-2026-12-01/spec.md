# Phase 11 — 任务并发模型与 detached 默认

> 状态：Approved（2026-12-01，Owner 已批准方案要点）
> 日期：2026-12-01
> 目标：让「项目 A 的任务在跑」不再阻塞「给项目 B 布置新任务」，并让长任务默认后台执行、完成后主动推送结果。
> 前置：[`../phase10-layered-architecture-anchoring-2026-12-01/spec.md`](../phase10-layered-architecture-anchoring-2026-12-01/spec.md)（管家只路由、任务层唯一执行）

---

## 0. 一句话结论

Phase 10 的「单会话单活跃任务 + 全局 FIFO」在真实使用中会有两个体验问题：

1. 一个项目任务执行很久时，用户无法给另一个项目布置任务；
2. 任务不 detached 时，管家轮次被任务轮次拖住，用户只能等。

Phase 11 把并发口径从「全局串行」改为 **按项目串行 + 全局并发上限（默认 2）**，准入失败明确拒绝；任务默认 detached，完成/失败/待审批主动推送，并在通知中带上项目、任务标识与改动文件清单。

---

## 1. 范围与决策

### 1.1 决策（D1–D6）

| ID | 决策 | 说明 |
| --- | --- | --- |
| D1 | 任务默认 detached | `BUTLER_V5_DETACHED_TASKS` 缺省为开；`0/false/no/off` 关闭。`start` 立即回执 `running`，结束时经 `onTaskSettled` 推送。 |
| D2 | 按项目串行 + 全局并发上限 | 并发上限 `BUTLER_V5_MAX_CONCURRENT_TASKS` 默认 `2`；同一项目同时只允许一个活跃任务。 |
| D3 | 超限明确拒绝，不静默排队 | 准入在 `PiTaskPortAdapter` 内同步完成；`project-busy` / `global-limit` 抛 `ButlerTaskAdmissionError`，管家转成明确中文提示。 |
| D4 | 准入覆盖 detached 全生命周期 | 准入槽在 `start` 时占用，任务轮次结束（含 detached）时释放；`continue/retry/approve` 触发的轮次同样准入。 |
| D5 | 管家准入按项目 | 管家 `runningTask` 由「按 conversationId」改为「按 projectId」；A 项目 running 不阻止 B 项目建任务。 |
| D6 | 完成通知带项目、任务与改动文件 | 快照持久化 `changedFiles`（从 `write/edit` 工具 `args.path` 提取），`ButlerTaskRef` 暴露，通知展示相对路径清单。 |

### 1.2 不做

- 不做每任务独立 worktree（同 Phase 10 结论：用户需要直接看到项目根目录改动）。
- 不做同项目并行（同项目串行是产品约束，不是性能限制）。
- 不持久化「排队」状态：超出上限直接拒绝，重启不丢语义。
- 不引入跨进程调度器：进程内准入 + 任务快照已足够。

---

## 2. 并发模型

### 2.1 两层职责

| 层 | 位置 | 职责 | 超限行为 |
| --- | --- | --- | --- |
| 准入层（用户可见） | `PiTaskPortAdapter` | 同步检查项目占用与全局计数，决定是否创建/执行任务 | 立即抛 `ButlerTaskAdmissionError`，管家回明确提示 |
| 执行层（内部正确性） | `PiTaskRunner` 的调度锁 | 同项目轮次 FIFO；跨项目最多 N 个轮次并行 | 排队（仅内部子代理/旁路会触发；用户任务已在准入层拒绝） |

执行层保留排队是为了不破坏任务层委派：子任务与父任务同项目，必须在父轮次释放后执行。

### 2.2 状态与释放

`PiTaskPortAdapter` 维护：

- `activeProjects: Map<projectId, taskId>`：项目当前活跃任务；
- `reservations: Map<taskId, projectId>`：已占用准入槽的任务，用于幂等与释放；
- `maxConcurrent`：默认 2。

`admit(projectId, taskId)` 同步执行：

1. `reservations.has(taskId)` → 返回「已占用」（重复消息 / 近同时重复 start）；
2. `activeProjects.get(projectId)` 存在且不是本任务 → 抛 `project-busy`；
3. `reservations.size >= maxConcurrent` → 抛 `global-limit`；
4. 写入两个 Map，返回「新占用」。

`release(taskId)` 在 `track()` 的 `finally` 中调用，确保 detached / inline / 失败 / 暂停都释放。

### 2.3 近同时 start 的竞态

两个 `start_task` 几乎同时到达时，二者都可能在 `await runner.load()` 后看到「无任务」。准入检查在 `runner.open()` 之前同步执行，因此：

- 同项目不同任务：一个成功，另一个 `project-busy`；
- 同一条消息（同 `idempotencyKey` → 同 taskId）：一个成功，另一个返回同一任务的 `running` 引用，不重复创建、不重复执行。

---

## 3. 逐文件改动

### 3.1 `packages/ports/src/core/butler-task.ts`

- `ButlerTaskRef` 增加 `readonly changedFiles?: readonly string[]`。
- 新增：

```ts
export type ButlerTaskAdmissionReason = "project-busy" | "global-limit"

export class ButlerTaskAdmissionError extends Error {
  readonly code = "task-admission"
  constructor(
    readonly reason: ButlerTaskAdmissionReason,
    readonly projectId: string,
    readonly runningTaskId?: string,
  ) { super(`task admission rejected: ${reason} (${projectId})`) }
}
```

- `ButlerTaskPort.start` 注释补充：准入失败抛 `ButlerTaskAdmissionError`。

### 3.2 `packages/ports/src/core/pi-task-session.ts`

- `PiTaskSessionSnapshot` 增加 `readonly changedFiles?: readonly string[]`（跨轮次累计）。

### 3.3 `packages/runtime/src/execution/pi-task-runner.ts`

- `GlobalAgentLock`：
  - 构造签名 `constructor(name = "pi-agent-global", maxConcurrent = 1)`；
  - `run<T>(taskId, fn, projectId = "")`：先按 `projectId` FIFO 取得项目轮次，再取得全局槽位（`maxConcurrent`）；
  - 释放时归还全局槽位并推进项目队列；队列清空后清理 Map；
  - 保留 `activeTaskId` / `queueLength` 只读属性。
- `PiTaskRunnerOptions` 增加 `maxConcurrentTasks?: number`。
- 构造函数默认锁：`new GlobalAgentLock("pi-agent-global", options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS)`；`DEFAULT_MAX_CONCURRENT_TASKS = 2` 导出。
- `runExclusive` 调用 `this.lock.run(taskId, fn, session.record.projectId)`。
- `runTurn` 结束写快照时，将 `changedFilesOf(toolCalls)` 与快照已有 `changedFiles` 合并去重后持久化；失败轮次也保留已成功产生的文件改动。

### 3.4 `packages/runtime/src/butler/pi-task-adapter.ts`

- `PiTaskPortAdapterOptions` 增加 `maxConcurrentTasks?: number`（默认 2）。
- 新增准入状态与 `admit` / `release`（§2.2）。
- `start`：
  - 入口先处理「本任务已有 reservation」→ 返回 `running` 状态，不重复准入；
  - existing 分支在 paused/closed 早退后准入；
  - 新任务分支在 `runner.open` 前准入；
  - 任一后续步骤抛错时释放 reservation。
- `continue` / `retry` / `approve`：在真正启动轮次前准入；失败释放。
- `track()` 的 `finally` 调用 `release(taskId)`。
- `toRef` 暴露 `changedFiles`：将绝对路径转为相对 `cwd` 的路径，去重，空数组省略。
- 新增内部 `relativeChangedFiles(files, cwd)` helper。

### 3.5 `packages/runtime/src/butler/butler-runtime.ts`

- `runningTask(tasks, projectId)`：过滤 `task.projectId === projectId && task.status === "running"`。
- 规则通道 `start_task` 与 Agent 通道 `start_task`：调用 `runningTask(tasks, projectId)`。
- 新增 `describeTaskAdmissionError(error)`：
  - `project-busy` → `项目 <id> 已有任务 <前8位> 在执行，等它完成或切换到其他项目再创建。`
  - `global-limit` → `当前并行任务已达上限，先等已有任务完成再创建。`
- 在 `start_task`（规则 + Agent）、`quality`、`continue`、`retry`、`approve` 中捕获 `ButlerTaskAdmissionError`，返回上述明确文案，而不是落入 `rule:error` 的通用兜底。

### 3.6 `apps/api/src/butler-assembly.ts`

- 新增 `resolveMaxConcurrentTasks(env, logger?)`：读取 `BUTLER_V5_MAX_CONCURRENT_TASKS`，非正整数回退 2 并 warn。
- `DEFAULT_MAX_CONCURRENT_TASKS = 2`。
- 构造 runner 时传 `maxConcurrentTasks`；构造 adapter 时传同一值。

### 3.7 `apps/api/src/butler-runtime-provider.ts`

- `const detached = parseBooleanFlag(env["BUTLER_V5_DETACHED_TASKS"], true)`，替代 `envTruthy(...)`（旧默认 false）。

### 3.8 `apps/api/src/env-util.ts`

- 新增 `parseBooleanFlag(raw, fallback)`：缺省/空白回退 `fallback`，否则按 `envTruthy` 解析。

### 3.9 `apps/api/src/butler-inbound.ts`

- `formatTaskSettledNotice(ref)` 新格式：

```text
【任务完成】项目 <projectId> · 任务 <taskId 前8位> <summary>
改动：src/a.ts、src/b.ts（最多 8 个，其余显示「等 N 个文件」）
结果：<lastReply>
```

失败时首行 `【任务失败】`、末行 `原因：<error>`；`paused/running` 仍返回空串。

### 3.10 文档

- `docs/ENV.md` §11 增加：
  - `BUTLER_V5_DETACHED_TASKS` bool 默认 `1`；
  - `BUTLER_V5_MAX_CONCURRENT_TASKS` int 默认 `2`。
- `docs/plans/README.md` 增加本 spec 索引。

---

## 4. 测试

| 文件 | 用例 |
| --- | --- |
| `pi-task-adapter.test.ts` | 同项目第二个 start 抛 `project-busy`；不同项目可同时 running；第三个项目抛 `global-limit`；近同时同消息只建一个任务；任务结束释放槽位；`changedFiles` 以相对路径暴露 |
| `pi-task-runner.test.ts` | 不同项目在 `maxConcurrentTasks=2` 时可并行；同项目仍串行；默认上限为 2 |
| `butler-runtime.test.ts` | A 项目 running 时可为 B 项目建任务；同项目 running 时返回明确拒绝文案；`ButlerTaskAdmissionError` 被转成中文提示而非通用失败 |
| `butler-inbound.test.ts` | 通知包含项目、任务标识、改动文件；失败通知包含原因 |
| `butler-assembly.test.ts` | `resolveMaxConcurrentTasks` 默认 2、合法值解析、非法值回退并 warn |
| `env-util.test.ts` | `parseBooleanFlag` 缺省回退、`0/false/off` 关闭、`1/true/yes/on` 开启 |

---

## 5. 验收（2026-12-02 回填：tasks.md 已全部 Done，对应测试覆盖见 §4）

- [x] 不同项目任务可并行（默认上限 2），同项目第二个任务被明确拒绝。
- [x] detached 默认开启；`BUTLER_V5_DETACHED_TASKS=0` 可恢复同步等待。
- [x] 近同时 `start_task` 不会双双通过准入，也不会重复创建任务。
- [x] 完成/失败通知含项目、任务标识、改动文件清单。
- [x] 任务层委派子代理不被并发限制破坏（同项目 FIFO 仍生效）。
- [x] `pnpm typecheck`、改动文件 eslint（`--max-warnings 0`）、`pnpm test` 全绿。

---

## 6. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 项目级准入过严导致合法跟进被拒 | `continue/retry/approve` 只在项目已有**另一**活跃任务时拒绝；同任务重复调用返回现状 |
| 执行层全局上限排队造成「看似卡住」 | 用户任务在准入层已拒绝，不会进入执行层排队；仅内部子代理排队 |
| 通知格式变化影响旧测试 | 同步更新 `butler-inbound.test.ts`；文案保留任务前 8 位标识 |
| detached 默认开启改变同步调用方语义 | 通过 `BUTLER_V5_DETACHED_TASKS=0` 一键回退；`butler-assembly.test.ts` 覆盖显式传参路径 |
