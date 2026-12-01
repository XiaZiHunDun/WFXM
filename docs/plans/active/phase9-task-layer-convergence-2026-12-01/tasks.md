# M3–M5 任务清单

> 门禁：每阶段结束后 `pnpm typecheck` + 改动文件 eslint + 全量 `pnpm test`。
> 基线：M2 后 314 通过 / 1 跳过。

## M3 — 子代理归属任务层

- [x] M3.1 `packages/ports/src/core/pi-task-session.ts`：`PiTaskSessionSnapshot` 增加 `parentTaskId?`、`capabilities?`。
- [x] M3.2 `packages/runtime/src/execution/pi-task-runner.ts`：`PiTaskOpenInput` 增加同名字段并写入快照。
- [x] M3.3 `pi-task-runner.ts`：新增 `PiTaskDelegationHandler`、`setDelegationHandler`。
- [x] M3.4 `pi-task-runner.ts`：能力映射（`PI_TOOLS_BY_CAPABILITY`）、角色默认、合法性校验。
- [x] M3.5 `pi-task-runner.ts`：`toolsFor(cwd, record)` 支持能力过滤；根任务追加 `delegate_to_subagent`，子任务不追加。
- [x] M3.6 `pi-task-runner.ts`：实现 `delegate_to_subagent` 工具（校验 + 调用 handler）。
- [x] M3.7 `packages/runtime/src/butler/pi-task-adapter.ts`：注入 delegation handler；子任务 open/start/track(notify=true)；继承 conversationId。
- [x] M3.8 `packages/runtime/src/butler/butler-runtime.ts`：`delegate_to_subagent` 优先 `tasks.start`，无 tasks 才回退 subagent。
- [x] M3.9 `apps/api/src/butler-runtime-provider.ts`：始终注入 `onTaskSettled`；默认不创建 subagent port。
- [x] M3.10 测试：adapter 委派/能力过滤/通知；butler delegate 走任务端口；runner 快照与工具过滤。
- [x] M3.11 门禁：typecheck + lint + 全量测试。

## M4 — 影子对比 + 入口切换

- [x] M4.1 `butler-runtime.ts`：`ButlerTurnInput.dryRun`；dryRun 不落库、不建任务、不改状态。
- [x] M4.2 新增 `apps/api/src/shadow-compare.ts`：归一化、`compareShadow`、`classifyDiff`。
- [x] M4.3 新增 `apps/api/src/shadow-metrics.ts`：`recordShadow`/`shadowSnapshot`/`resetShadowForTests`。
- [x] M4.4 `apps/api/src/routes/inbound.ts`：A 回复后按 `BUTLER_V5_SHADOW` 异步跑 C dryRun，5s 超时，差异不落正文。
- [x] M4.5 `apps/api/src/diagnostics.ts`：报告附加影子计数。
- [x] M4.6 `docs/ENV.md`：新增 `BUTLER_V5_SHADOW`。
- [x] M4.7 测试：shadow-compare 分类、metrics、dryRun 无副作用、inbound 影子不影响响应。
- [x] M4.8 门禁：typecheck + lint + 全量测试；记录回滚演练。

## M5 — 清理旧路径（Owner 决策：立即执行）

> 决策见 `spec.md` §4.0：微信入口收敛到 C；保留用户可见能力（斜杠命令、意图短路、digest/snapshot、呈现 audit、MCP、发送文件）；A 循环只保留给 cli/channel/schedule 与测试夹具。
> 每步结束跑 `pnpm typecheck` + 相关测试；最后跑全量门禁。

- [x] M5.1 `routes/butler.ts` 导出 `handleButlerInboundHttp(c, deps)`；`/v1/wechat/butler/inbound` 改用它。
- [x] M5.2 `routes/inbound.ts`：`/v1/wechat/inbound` 改为薄转发 C；保留鉴权/body/斜杠命令/shortcut/digest/snapshot/present+audit；响应保持 `{conversationId,turnId,reply,meta}`；删除 shadow 与 `runButlerLoop`/`routeWechatIntake` 分支。
- [x] M5.3 `wechat-intake.ts` 抽出 `resolveWechatShortcut`；`routeWechatIntake`/`resolveIntakeLoopOptions` 仅保留给 legacy 测试路由。
- [x] M5.4 删除 shadow：`shadow-compare.ts`、`shadow-metrics.ts`、`routes/inbound-shadow.test.ts`、`diagnostics.ts` 的 shadow 字段、ENV `BUTLER_V5_SHADOW`。
- [x] M5.5 C 能力补齐：`ButlerRuntime` 新增 `extraTools`；新增 `apps/api/src/butler-extra-tools.ts`（MCP + `send_wechat_file`）；assembly/provider 注入；删除 `subagent` 选项。
- [x] M5.6 `task-run.ts` 删除 legacy 分支与 `BUTLER_V5_TASK_LEGACY_LOOP`；`schedule-run.ts` 标注 M2b 保留。
- [x] M5.7 删除子代理旧链（worker/payload/rejection/stub/config/delegation-dedupe/delegate-capabilities/butler-subagent-port/wechat-subagent-commands/delegate-runtime/butler-subagent port）、`index.ts` worker+WS 接线、`tools.ts` delegate 工具、`wechat-inbound-commands.ts` 的 `/委派`。
- [x] M5.8 测试：删除子代理专属用例；新增 C 入口回归 `routes/inbound-c.test.ts`、`extraTools` 用例；`tests/acceptance/harness.ts` 改指向 legacy 路由（`BUTLER_V5_LEGACY_INBOUND=1`）并补 C smoke；更新受影响用例。
- [x] M5.9 文档：ADR M5 状态与遗留项、`API_ENDPOINTS.md`、`ENV.md`。
- [x] M5.10 门禁：typecheck + 改动文件 eslint + 全量 `pnpm test`；`rg` 死代码核对。
