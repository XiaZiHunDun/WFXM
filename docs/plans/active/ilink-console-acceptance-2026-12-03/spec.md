# 验收缺陷修复规格（D1/D2/D3/D4/F2）

来源：`report-2026-12-03T14-58-22-443Z.md` 与 `validation-plan.md` 第 9 节。
范围：仅修复 P0 缺陷 + 用户批准的推荐语义（A）。不 push、不 commit。

## 语义决定

1. **任务锁定启动项目**：任务创建时以当时会话项目落库，之后切换项目不改变任务归属。
2. **跨项目可确认**：同一 owner（`userId`）在任一项目会话里回复「确认/拒绝」，都能找回自己暂停的任务。
3. **序号审批**：多个待确认任务时支持 `确认 1` / `拒绝 2`；裸「确认」给出编号列表。
4. **失败可见**：媒体外发失败必须把可读错误回给用户，禁止模型输出「已发送」假成功。
5. **记忆严格隔离**：`/记忆` 只显示当前项目的已确认记忆，无匹配显示空。
6. **产物归属**：生成类产物（图/语音/视频）保存时写入当前 `projectId`。

## 变更清单

### D1 + F2：任务归属与审批

**`packages/ports/src/core/butler-task.ts`**
- `ButlerTaskRef` 增加 `readonly userId?: string`（owner id，用于跨项目审批鉴权）。
- `ButlerTaskPort.start` 入参增加 `readonly userId?: string`。

**`packages/ports/src/core/pi-task-session.ts`**
- `PiTaskSessionSnapshot` 增加 `readonly userId?: string`（JSON snapshot，无需 DB 迁移）。

**`packages/runtime/src/execution/pi-task-runner.ts`**
- `PiTaskOpenInput` 增加 `readonly userId?: string`。
- `open()` 写 snapshot 时 `...(input.userId === undefined ? {} : { userId: input.userId })`。
- `options.extraTools` 回调入参增加 `projectId?: string`，`toolsFor` 调用处补 `projectId: record.projectId`（供 D4）。

**`packages/runtime/src/butler/pi-task-adapter.ts`**
- `start()` 调 `runner.open` 时传 `userId: input.userId`。
- `toRef()` 从 `record.snapshot.userId` 回填 `userId`。
- 子任务 `runner.open` 继承 `parent.snapshot.userId`。

**`packages/runtime/src/butler/rule-router.ts`**
- `matchApprovalWord` 返回 `{ approved: boolean; index?: number }`：
  - 保留原有精确词。
  - 新增 `^(确认|同意|通过|approve)\s*(\d{1,2})$` / `^(拒绝|不同意|reject)\s*(\d{1,2})$`，`index` 为 1-based。
- `approve` 动作类型增加 `readonly index?: number`；`matchButlerRule` 透传。

**`packages/runtime/src/butler/butler-runtime.ts`**
- `handle`：`preTurn` 结果若带 `activeProjectId`，先更新 `session.projectId` 再持久化（修复 `/切换` 后会话项目陈旧）。
- `ButlerTurnResult` 增加内部字段 `readonly activeProjectId?: string`。
- `loadSession` 保持「会话项目优先」不变。
- `resolveApprovalRule`：
  - candidates = 暂停任务中 `conversationId === input.conversationId` **或** `userId === input.userId` 的任务。
  - 无匹配时保留旧回退（`conversationId===undefined && projectId` 匹配）。
  - `>1` 且 `index` 未提供：返回编号列表（每条含序号、taskId、项目、目标摘要），提示 `确认 N` / `拒绝 N`。
  - `index` 提供：越界回「没有第 N 个待确认任务」，否则选中 `candidates[index-1]`。
- `forwardTaskApproval` 入参增加 `userId?`，传给归属校验。
- `taskBelongsToConversation` 增加 `userId?` 参数：`task.userId === userId` 也视为归属。
- `start_task`（agent 工具与 rule 路径）与 `quality` 启动任务时传 `userId: input.userId`。
- `handleApprovalCallback` 传 `userId`。

**`apps/api/src/butler/runtime-provider.ts`**
- `preTurn` 执行完命令/快捷路径后读取 `getWechatActiveProjectId(input.userId, env)`；若与 `input.projectId` 不同，返回 `{ ...loopToTurn(...), activeProjectId }`。
- `extraTaskTools` 回调透传 `projectId`。

**`apps/api/src/wechat/task-approval.ts`**（legacy 路径兜底）
- `port.list("task")` → `port.list()`，暂停任务按 `conversationId` 或 `ref.userId === fromUserId` 过滤；后续 `taskStore.get` 的 subject 校验保留。

### D2：`/记忆` 项目隔离

**`apps/api/src/wechat/memory-commands.ts`**
- `/记忆` 分支删除 `scoped.length > 0 ? scoped : confirmed` 回退。
- 过滤改为 token 精确匹配：`(item.provenance.note ?? "").split(";").map(trim).includes(\`project:${active}\`)`。
- 空结果文案保留「暂无已确认记忆」语义，并带上项目标签。

### D3：外发失败可见

**`packages/runtime/src/butler/butler-runtime.ts`**
- `executeTool` 的 extra tool 分支：输出以 `[error]` 开头时返回 `failed: true`。
- `runAgent` 记录最近一次 `send_wechat_file` 的结果；若为失败，循环结束后用可读错误覆盖最终回复（`发送失败：<reason>，请稍后重试。`），并打 trace `agent:delivery-failed`。
- 成功不覆盖；模型未调用该工具时不伪造。

### D4：产物 projectId

**`apps/api/src/media/image-tools.ts` / `speech-tools.ts` / `video-tools.ts`**
- `BudgetScope` 增加 `projectId?: string | null`。
- `butlerTools` 传 `projectId: input.projectId`；`taskTools` 入参增加 `projectId` 并传入 scope。
- `artifactService.save` 增加 `projectId: scope.projectId ?? null`。

**`apps/api/src/butler/assembly.ts`**
- `extraTaskTools` 回调入参类型增加 `projectId?: string`，调用时把 runner 的 `record.projectId` 透传。

## 验证

1. 单测：
   - `packages/runtime/src/butler/butler-runtime.test.ts`：跨项目暂停任务可确认；多任务裸确认给编号、`确认 1` 命中；send 失败覆盖回复。
   - `packages/runtime/src/butler/pi-task-adapter.test.ts`：`userId` 落 ref。
   - `apps/api/src/wechat/memory-commands` 相关测试：无本项目管理记忆时为空。
   - `apps/api/src/media/image-tools.test.ts` 等：save 收到 projectId。
2. 定向验收：`--only S6`、`--only S9,S10`、`--only M1,M3,M5,M6,M7,M8`、`--only F2`。
3. 全量：37 场景复跑并更新 `validation-plan.md` 第 9 节。
4. 质量门禁：`pnpm test`、`@butler/runtime` 与 `@butler/api` typecheck、改动文件 ESLint。

## 风险与边界

- 旧任务 snapshot 无 `userId`：仅能按 `conversationId` 精确匹配；新任务才支持跨项目确认。
- 不改变 per-project conversationId 策略，不改变 `/切换` 的「新会话」文案。
- 不改 ilink 协议层；失败原因沿用现有 `{ok:false, reason}`。
