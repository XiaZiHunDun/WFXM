# Phase 9 — 管家层与任务层收敛 M3–M5 实施规格

> 依据：[ADR-0002 管家层与任务层收敛（路径 C）](../../../adr/2026-12-01-butler-task-layer-convergence.md)
> 范围：M3 子代理归属任务层、M4 影子对比与入口切换、M5 清理旧路径。
> 前置状态：M1 已提交（`b115b085`）；M2 已实现、未提交（314 通过 / 1 跳过）。
> 本文不含实现，批准后按 `tasks.md` 执行。

## 1. 目标与不变量

目标：

- 子代理只在任务层内部创建；管家层不再产生 `ChildRunCreated`。
- 影子期不产生写副作用；差异可查、可度量；回滚只改配置。
- 旧路径删除后只有一条管家运行时与一条任务执行链。

不变量：

1. 管家层只经 `ButlerTaskPort` 派发工作，不直接调用 `delegate()` / 不建 child run。
2. 任务层不得回调管家循环；`runButlerLoop` 仅作为 M5 前的回滚开关。
3. 审批、呈现、通知复用 M1/M2 的统一出口，不另起一套。
4. 影子模式只读：不写会话、不建任务、不投递、不写 outbox。
5. 每个里程碑结束必须 `pnpm typecheck` + 改动文件 eslint + 全量 `pnpm test` 通过。

## 2. M3 — 子代理归属任务层

### 2.1 数据契约

`packages/ports/src/core/pi-task-session.ts`：

- `PiTaskSessionSnapshot` 新增可选字段：
  - `parentTaskId?: string` — 父任务 id；存在即表示这是任务层内部子任务。
  - `capabilities?: readonly string[]` — 子任务允许的能力白名单（跨重启保留）。
- 落在 `snapshot` JSON 列，**不新增表、不做迁移**。

`packages/runtime/src/execution/pi-task-runner.ts`：

- `PiTaskOpenInput` 新增 `parentTaskId?`、`capabilities?`；`open()` 写入 `snapshot`。
- 新增导出类型：

```ts
export interface PiTaskDelegationInput {
  readonly parent: PiTaskSessionRecord
  readonly task: string
  readonly role?: string
  readonly capabilities?: readonly string[]
}
export type PiTaskDelegationHandler = (
  input: PiTaskDelegationInput,
) => Promise<{ readonly taskId: string; readonly output: string }>
```

- 新增 `setDelegationHandler(handler: PiTaskDelegationHandler | null): void` 与私有字段；未注入时不出现 delegate 工具。

### 2.2 能力白名单与角色默认

在 `pi-task-runner.ts` 内实现（与 `apps/api/src/delegate-capabilities.ts` 语义对齐，不跨包引用 apps）：

- `DELEGATE_EXEC_ROLES = {developer, dev, exec, executor, engineer, coder}`。
- `defaultCapabilitiesForDelegateRole(role)`：执行角色 → `["read_file","edit_file","write_file","run_command"]`；否则 `["general"]`。
- `PI_TOOLS_BY_CAPABILITY`：
  - `read_file` → `read, grep, find, ls`
  - `write_file` → `write`
  - `edit_file` → `edit`
  - `run_command` → `bash`
  - `general` → `read, grep, find, ls`
- `normalizeDelegateCapabilities(caps)`：过滤 `ALLOWED_CAPABILITIES` 之外的值并返回非法项，用于拒绝而不是静默裁剪。
- 能力 → pi 工具集合；空集合表示“无工具”（仅语言回复）。

### 2.3 任务层 delegate 工具

`PiTaskRunner.toolsFor(cwd, record)` 调整（原 `toolsFor(cwd)`）：

1. 基础工具 = `options.tools ?? createPiNativeTools({ cwd })`。
2. 若 `record.snapshot.capabilities !== undefined`，按 2.2 映射过滤基础工具。
3. 若 `record.snapshot.parentTaskId === undefined` 且已注入 handler，追加 `delegate_to_subagent`（沿用兼容名）。
4. 子任务不出现 delegate 工具（避免递归）。

`delegate_to_subagent` 工具（`pi-task-runner.ts` 内部构造函数）：

- 参数：`task`（必填）、`role?`、`capabilities?[]`。
- 校验：`task` 非空；能力必须 ⊆ `ALLOWED_CAPABILITIES`，否则返回错误结果、不创建子任务。
- 调用 handler，返回 `output`；工具调用本身不等待子任务完成。

### 2.4 适配器委派与通知

`packages/runtime/src/butler/pi-task-adapter.ts`：

- 构造时 `runner.setDelegationHandler(...)`，实现：
  - 父任务必须无 `parentTaskId`（只允许一层）。
  - `childId = \`${parent.taskId}-sub-${randomUUID().slice(0,8)}\``。
  - `runner.open({ taskId: childId, projectId: parent.projectId, cwd: parent.cwd, summary: task, conversationId: parent.snapshot.conversationId, parentTaskId: parent.taskId, capabilities, systemPrompt })`。
  - `systemPrompt` = 适配器 `systemPrompt ?? DEFAULT_PI_TASK_SYSTEM_PROMPT` + 仓库地图 + 子任务说明。
  - `const run = runner.start(childId, task, turnOptions)`，随后 `void track(childId, run, true)`。
  - 返回 `{ taskId: childId, output: "已委派子任务 <id>，完成后会通知你。" }`。
- 子任务 `conversationId` 继承父任务，`onSettled` 即可按既有 owner 映射投递完成/审批通知。

### 2.5 管家层 delegate 改为创建任务

`packages/runtime/src/butler/butler-runtime.ts`：

- `toolSpecs()`：存在 `options.tasks` 时提供 `delegate_to_subagent`（描述为“交给任务层子任务执行”）；仅当无 tasks 且存在 subagent 时保留旧语义。
- `executeTool("delegate_to_subagent")`：优先 `tasks.start({ projectId, goal: task, conversationId })`，返回 `任务 <id>（状态）`；未绑定项目返回明确错误。只有 `tasks` 缺失时才回退 `subagent.delegate`。
- 结果中的 `taskId` 继续回填到 turn 结果。

`apps/api/src/butler-runtime-provider.ts`：

- 始终向 assembly 传 `onTaskSettled: notifier`（不再受 `BUTLER_V5_DETACHED_TASKS` 限制；非 detached 调用 `track(..., false)` 不触发）。
- 默认不再创建 `createButlerSubagentPort`：仅当显式 `options.subagent` 注入时才传 subagent，保证 C 路径不产生 `ChildRunCreated`。

### 2.6 M3 测试

- `packages/runtime/src/butler/pi-task-adapter.test.ts`：
  - 根任务启用 delegate；子任务不启用。
  - delegate 创建的子任务带 `parentTaskId`、`capabilities`、继承 `conversationId`。
  - 子任务结束触发一次 `onSettled`。
  - 非法能力被拒绝且不建子任务。
  - 能力过滤：`["read_file"]` 只得到 `read/grep/find/ls`。
- `packages/runtime/src/butler/butler-runtime.test.ts`：`delegate_to_subagent` 调用 `tasks.start`，不调用 `subagent.delegate`。
- `packages/runtime/src/execution/pi-task-runner` 现有测试：补齐 `open()` 快照字段与 `toolsFor` 过滤断言。

### 2.7 M3 验收

- C 管家执行 delegate 时无 `ChildRunCreated`、无 outbox。
- 子任务完成通知经 `onSettled` → `createTaskSettledNotifier` → 统一呈现出口。
- 全量测试全绿。

## 3. M4 — 影子对比 + 入口切换

### 3.1 只读影子契约

`packages/runtime/src/butler/butler-runtime.ts`：

- `ButlerTurnInput` 新增 `dryRun?: boolean`。
- `handle()` 在 `dryRun` 时：
  - 不调用 `store.save`（`safePersist` 直接返回）。
  - `applyRule` 对会改状态的规则（`start_task`/`approve`/`retry`/`quality`）返回 `[dry-run] 将执行：<rule>`，不调用任务端口。
  - `executeTool` 对 `start_task`/`delegate_to_subagent` 返回 `[dry-run] ...`，不调用任务端口；`list/status` 等只读工具允许真实读取。
- 不改变正常路径行为。

### 3.2 影子比较与日志

新增 `apps/api/src/shadow-compare.ts`（纯函数，可测）：

- `compareShadow(a: ShadowTurn, c: ShadowTurn): ShadowDiff`
  - 归一化：去首尾空白、压缩空白、去 Markdown 标记。
  - 字段：`sameReply`、`routeA/routeC`、`replyLengthDelta`、`ruleA/ruleC`、`bothHaveTask`。
  - `classifyDiff(diff)` → `"match" | "reply-diff" | "route-diff" | "task-diff"`。
- 不记录正文到日志。

新增 `apps/api/src/shadow-metrics.ts`：

- `recordShadow(diff)`、`shadowSnapshot()`（`total/match/reply-diff/route-diff/task-diff`，进程内）、`resetShadowForTests()`。
- `apps/api/src/diagnostics.ts` 在报告中附加 `shadow` 计数（只读，不改健康判定）。

`apps/api/src/routes/inbound.ts`：

- A 路径成功产出回复后，若 `BUTLER_V5_SHADOW` 为真：`void runShadowCompare(...)`。
- 影子调用 `(await provider.assembly()).butler.handle({ ..., dryRun: true })`，硬超时 5s；任何异常只记 warn，不影响 A 的响应。
- 差异写 `recordShadow` + 结构化 warn（含 conversationId、classify、长度差，不含正文）。

### 3.3 灰度与回滚

- 灰度沿用部署层 `V5_INBOUND_URL` 指向 `/v1/wechat/butler/inbound`；应用代码不新增比例分流。
- 回滚 = 把 `V5_INBOUND_URL` 改回 `/v1/wechat/inbound`，无需改代码、无需重启数据迁移。
- 新增 env 文档：`BUTLER_V5_SHADOW`（默认关）。
- 回滚演练：在测试或本地用同一 fixture 分别请求两个入口，确认结果与通知一致。

### 3.4 M4 测试

- `shadow-compare.test.ts`：相同/回复差/路由差/任务差四类分类。
- `shadow-metrics.test.ts`：计数与重置。
- `butler-runtime.test.ts`：`dryRun` 不落库、不建任务；只读工具仍可查。
- `routes/inbound` 测试：影子开启时 A 响应不变，warn/指标被记录；影子抛错不影响响应。

### 3.5 M4 验收

- 影子差异率可从 `/healthz` 诊断读到；日志不含正文。
- 两个入口共用呈现/通知出口。
- 回滚演练通过并记录在 ADR M4 状态。

## 4. M5 — 清理旧路径

### 4.0 执行决策（Owner 2026-12-01）

不再等待影子观察期/阈值确认，立即执行 M5。决策依据与边界：

1. **最终形态是 C**：ADR 已确认管家层不再双轨，延迟只会重复接线成本。
2. **不丢用户能力**：入口切换前，把 A 入口当前承担的 5 项能力全部接到 C：
   - 斜杠命令（`/任务`、`/项目`、`/周报`、`/记忆`、`/门禁`、`/观测`、`/回放`、`/详情`、`/撤销`）；
   - 意图短路（`dev_session` / `switch_project` / `task_digest`）；
   - session-open digest + session snapshot；
   - 呈现 profile（`x-presentation-profile`）与 audit 出口；
   - MCP 工具与 `send_wechat_file`（见 4.3）。
3. **媒体 intake 不在本入口**：`/v1/wechat/inbound` 请求体无媒体字段；媒体入站在 `/v1/channel/inbound`（`channel-inbound.ts`），本次不动。
4. **A 循环不删，只退出微信主入口**：`runButlerLoop` 仍被 `cli-run.ts`、`channel-inbound.ts`（Slack/Telegram/generic）、`schedule-run.ts` 使用，属其他通道/M2b，不在本次删除范围。
5. **测试夹具例外**：`tests/acceptance` 的 11 个文件依赖 A 语义。为不丢覆盖，保留一个**仅测试启用**的 legacy 路由 `/v1/wechat/legacy/inbound`（`BUTLER_V5_LEGACY_INBOUND=1` 时才注册），生产默认不存在。子代理专属用例（`dev-delegate-approval`、`subagent-multiturn`）改为 C 任务端口断言或删除，不保留旧子代理链。

### 4.1 入口收敛（C 为微信唯一入口）

`apps/api/src/routes/butler.ts`：

- 新增导出 `handleButlerInboundHttp(c, deps)`，`deps = { wiring, provider, env, presentationProfile? }`。
- 该函数负责：shared-secret 校验 → body 解析（`apiVersion/fromUserId/content?/messageId/projectId/conversationId/activeTaskId?/approvalPayload?`，`budget` 仅为兼容保留）→ `normalizeWechatInbound` → `provider.assembly()`（失败 503）→ `provider.rememberOwner` → `handleButlerInbound`（`butler-inbound.ts` 现有函数）→ 返回结果。
- 现有 `/v1/wechat/butler/inbound` 改为调用该函数；`/v1/wechat/inbound` 也调用它。

`apps/api/src/routes/inbound.ts` 的 `POST /v1/wechat/inbound`：

1. shared-secret + body 解析 + `resolvePresentationProfile`。
2. `tryWechatInboundCommand`（斜杠命令；移除 `/委派`）命中 → 现有 present/audit/snapshot → 返回旧响应形状。
3. `normalizeWechatInbound` + `ConversationStarted` 事件（保持不变）。
4. `resolveWechatShortcut`（4.2 新增）命中 → present/audit/snapshot → 返回。
5. 否则走 `handleButlerInboundHttp` 的 C 执行段（assembly + butler.handle / `handleApprovalCallback`）。
6. C 结果后：失败信封跳过 digest，其余 `maybePrependSessionDigest`；`captureWechatSessionSnapshot`（用 traces + 映射后的 finalDecision）；`present` + audit。
7. 响应保持旧形状：`{conversationId, turnId, reply, meta:{iterations, toolCalls, finalDecision, traces}}`，HTTP 201。
   - 映射：`iterations = max(1, traces.filter(t => t.startsWith("agent:iteration:")).length)`；`toolCalls = traces.filter(t => t.startsWith("tool:")).length`；`finalDecision = result.rule ? "Finish" : "Respond"`；`traces = [...result.traces, "entry:c"]`；`turnId = value.turnId`。
8. 删除 `runButlerLoop` / `routeWechatIntake` / `isWechatIntakeEnabled` / shadow 分支与相关 import、`runShadowCompare` 导出。

`apps/api/src/routes/inbound.ts` 末尾：

- 保留 A 实现为 `registerLegacyWechatInboundRoute(app, wiring, options)`，仅当 `envTruthy(env["BUTLER_V5_LEGACY_INBOUND"])` 时注册 `POST /v1/wechat/legacy/inbound`，行为/响应与当前 A 完全一致（含 shadow 删除后的精简）。文件头注释标注 “test fixture, not registered in production”。

影子删除：

- 删除 `apps/api/src/shadow-compare.ts`、`apps/api/src/shadow-metrics.ts`、`apps/api/src/routes/inbound-shadow.test.ts`；
- `apps/api/src/diagnostics.ts` 删除 `shadow` 字段；`docs/ENV.md` 删除 `BUTLER_V5_SHADOW`。

### 4.2 意图短路抽取

`apps/api/src/wechat-intake.ts`：

- 新增导出 `resolveWechatShortcut(args): Promise<ButlerLoopResult | null>`，只处理 `dev_session` / `switch_project` / `task_digest`，内部复用 `ensureDevSessionGrants`、`resolveWechatProjectAlias`、`formatTaskDigestReply`。
- `classifyWechatIntent`、`isDevSessionPhrase`、`TASK_DIGEST_RE` 等纯分类逻辑保留并继续导出（测试依赖）。
- 删除 `routeWechatIntake`、`resolveIntakeLoopOptions`、`enrichDelegateAsyncNotice`、`runButlerLoop` import；`isWechatIntakeEnabled` 若无调用方一并删除（ENV `BUTLER_V5_INTAKE_ENABLED` 只在 legacy 路由保留）。

### 4.3 C 能力补齐（MCP + 发送文件）

`packages/runtime/src/butler/butler-runtime.ts`：

- `ButlerRuntimeOptions` 新增 `extraTools?: (input: ButlerTurnInput) => readonly ButlerExtraTool[]`。
- 新增导出：

```ts
export interface ButlerExtraTool {
  readonly spec: ButlerToolSpec
  execute(args: Readonly<Record<string, unknown>>, input: ButlerTurnInput): Promise<string>
}
```

- `toolSpecs()` 追加 `extraTools(input).map(t => t.spec)`；`executeTool` 在未知工具分支前按 name 分派 `extraTools(input)`（dryRun 仍不执行写类工具，由各 executor 自己判断）。

`apps/api/src/butler-extra-tools.ts`（新增）：

- `createButlerExtraTools(args: { wiring, env, projects }): (input) => ButlerExtraTool[]`。
- MCP：`runtimeTools` 提供 `name/run(args)`，`loadMcpLlmTools(env, ...)` 提供 `description/parameters`；按 `resolveWechatAllowedToolNames({ projectId, env, mcpBundle: wiring.mcp })` 过滤；执行 `tool.run(args)`，`ok` 转文本、失败转 `[error] reason`。
- `send_wechat_file`：`makeSendWechatFileTool({ workspaceRoot: projects[projectId], wechatUserId: input.userId, env })`；spec 的 `parameters` 为 `{ path: string, caption?: string }`。
- 无项目绑定或工具未启用时返回空数组。

`apps/api/src/butler-assembly.ts` / `butler-runtime-provider.ts`：

- 删除 `subagent` 选项；`provider` 把 `createButlerExtraTools` 结果注入 assembly → `ButlerRuntime({ extraTools })`。

### 4.4 任务兼容 shim 删除

- `apps/api/src/task-run.ts`：删除 `runButlerLoop` 回退分支与 `BUTLER_V5_TASK_LEGACY_LOOP` 读取，只保留 `resolveTaskLayerPort()` 路径；端口缺失时抛 “任务层未接入”。
- `docs/ENV.md` 删除 `BUTLER_V5_TASK_LEGACY_LOOP`。
- `apps/api/src/schedule-run.ts`：保持 legacy 循环（M2b），在文件头标注 “M2b 待迁移”；不读 `BUTLER_V5_TASK_LEGACY_LOOP`。

### 4.5 子代理旧链删除

确认无生产调用方后删除：

- `apps/api/src/subagent-worker.ts`、`subagent-worker-payload.ts`、`subagent-worker-rejection.ts`、`subagent-worker-stub.ts` 及测试；
- `apps/api/src/subagent-config.ts`、`delegation-dedupe.ts`、`delegate-capabilities.ts`、`butler-subagent-port.ts`、`wechat-subagent-commands.ts` 及测试；
- `packages/runtime/src/delegate-runtime.ts` 及测试；`packages/ports/src/core/butler-subagent.ts`；
- `apps/api/src/index.ts`：删除 `runSubagentWorker`、`isSubagentEnabled`、WS 启动与 shutdown 接线（C 通知走 proactive push）；
- `apps/api/src/tools.ts`：删除 `makeDelegateToSubagentTool`、其注册、`delegate`/`findRecentDuplicate`/`writeSubagentAudit`/`recordChildRunDelegated`/`defaultCapabilitiesForRole` import；保留其他工具；
- `apps/api/src/wechat-inbound-commands.ts`：删除 `tryWechatSubagentCommand`；
- `packages/runtime/src/butler/butler-runtime.ts` / `butler-assembly.ts`：删除 `subagent` 回退分支（delegate 只允许 tasks.start）；
- `outbox` 中 `Delegate` 消息类型与消费、`ChildRunCreated` 写入按引用清理；`wechat-run-notify.ts` 只删 A 专用适配（保留 `confirm`/`result`）。

### 4.6 测试迁移

- 删除：`apps/api/src/subagent-*.test.ts`、`delegation-dedupe.test.ts`、`delegate-capabilities.test.ts`、`wechat-subagent-commands` 相关、`wechat-dev-delegate.test.ts`、`tests/acceptance/dev-delegate-approval.test.ts`、`tests/acceptance/subagent-multiturn.test.ts`。
- 新增 `apps/api/src/routes/inbound-c.test.ts`：C 入口斜杠命令、digest 短路、approvalPayload、响应 meta 映射、assembly 失败 503、legacy 路由默认未注册。
- 新增 `packages/runtime/src/butler/butler-runtime.test.ts` 用例：`extraTools` 出现在 toolSpecs 且可执行；`delegate_to_subagent` 只走 tasks.start。
- `tests/acceptance/harness.ts`：启动时 `BUTLER_V5_LEGACY_INBOUND=1`，请求地址改为 `/v1/wechat/legacy/inbound`；并新增 C 入口 smoke（同一 fixture 断言 201 + reply 非空）。
- 更新受影响的 `wechat-inbound-commands.test.ts`（移除 /委派）、`wechat-dev-session-chain.test.ts`（改用 `resolveWechatShortcut`）、`routes/butler.test.ts`。

### 4.7 文档

- ADR：M5 状态改为 ✅ 已落地，记录 4.0 决策与遗留项（legacy 测试路由、schedule M2b）。
- `docs/API_ENDPOINTS.md`：`/v1/wechat/inbound` 标注 C 正式入口；`/v1/wechat/butler/inbound` 标注同名转发；新增 `/v1/wechat/legacy/inbound`（仅测试）。
- `docs/ENV.md`：新增 `BUTLER_V5_LEGACY_INBOUND`（仅测试）；删除 `BUTLER_V5_SHADOW`、`BUTLER_V5_TASK_LEGACY_LOOP`、`BUTLER_V5_SUBAGENT_ENABLED`。

### 4.8 M5 验收

- `pnpm typecheck`；改动文件 eslint（`--max-warnings 0`）；全量 `pnpm test` 全绿。
- `rg "runButlerLoop"`：生产仅剩 `cli-run.ts`、`channel-inbound.ts`、`schedule-run.ts`、legacy 测试路由。
- `rg "ChildRunCreated|subagent-worker|butler-subagent"` 无引用。
- 微信入口只有 C 一条；A 仅在 `BUTLER_V5_LEGACY_INBOUND=1` 下作为测试夹具存在。

## 5. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 子任务与父任务同锁排队导致延迟 | 子任务异步排队、完成通知；不阻塞父轮次 |
| 子任务审批与父任务审批混淆 | 通知带 taskId；`/确认` 仍按 paused 唯一任务处理，多个时提示用卡片 |
| 影子调用拖慢 A 响应 | fire-and-forget + 5s 硬超时，异常吞掉 |
| M5 删除范围过大 | parity gate + 分步删除 + 每步全量测试 |
| M2 未提交影响回滚 | M2+M3 一并形成可回滚提交；M4 前打 tag |

## 6. 执行顺序与门禁

1. M3 实现 → typecheck/lint/test 全绿。
2. M4 实现 → typecheck/lint/test 全绿；影子日志与指标可读。
3. M5 在 Owner 确认 parity 后执行 → typecheck/lint/test 全绿 + 文档更新。
4. 任一阶段门禁失败即停，不带病进入下一阶段。

## 7. 待批准决策（默认取推荐项）

1. **子任务结果回传父任务**：默认只经统一通知出口告知 Owner，不向父任务注入新轮次（避免递归与重复通知）。若需要父任务汇总，另立需求。
2. **子任务审批**：沿用父任务的审批策略；多个 paused 时保持现有“请点击卡片或 /status”提示。
3. **M5 入口处理**：`/v1/wechat/inbound` 保留为 C 的薄转发，不直接 410，避免网关旧配置中断。
4. **影子阈值**：建议 `match ≥ 95%` 且 `task-diff = 0` 才进入 M5，具体数值由 Owner 确认。
