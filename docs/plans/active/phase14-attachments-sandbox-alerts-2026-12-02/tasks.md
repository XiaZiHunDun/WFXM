# Phase 14 收尾任务清单

对应规格：[spec.md](./spec.md)

状态图例：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 完成

## A. 任务层 bash 接 bubblewrap 沙箱

- [x] A1 `packages/runtime/src/execution/pi-native-tools.ts`
  - `PiNativeToolOptions` 增加 `bashSandbox`；
  - `createPiNativeTools` 透传；
  - `makeBashTool` 支持 `{ command, args }` / `{ error }`；
  - details 增加 `sandboxed`。
- [x] A2 `packages/runtime/src/execution/pi-task-runner.ts`
  - `PiTaskRunnerOptions` 增加 `bashSandbox` 并透传给 `createPiNativeTools`。
- [x] A3 `apps/api/src/butler-assembly.ts`
  - 新增 `resolveTaskBashSandbox(env)`；
  - 装配 `PiTaskRunner` 时注入；
  - 仅在 `BUTLER_V5_SANDBOX=bubblewrap` 生效。
- [x] A4 新增 `packages/runtime/src/execution/pi-native-tools.sandbox.test.ts`
  - 成功注入、fail-closed、未注入保持原行为。
- [x] A5 新增/追加 `apps/api/src/butler-assembly.sandbox.test.ts`
  - ENV 开关与 bwrap 参数断言。
- [x] A6 验证
  - `pnpm typecheck`
  - `pnpm eslint packages/runtime/src/execution/pi-native-tools.ts packages/runtime/src/execution/pi-task-runner.ts apps/api/src/butler-assembly.ts`
  - `pnpm vitest run packages/runtime/src/execution/pi-native-tools.sandbox.test.ts apps/api/src/butler-assembly.sandbox.test.ts`

## B. 卡住任务告警

- [x] B1 `apps/api/src/diagnostics.ts`
  - `runs` 增加 `oldest_running_age_ms`、`oldest_running_run_id`；
  - 查询 running 任务按 `updatedAt` 最旧一条。
- [x] B2 `apps/api/src/observability-heartbeat.ts`
  - `AlertConfig.runStuckMs`（ENV `BUTLER_V5_ALERT_RUN_STUCK_MS`，默认 30 分钟）；
  - `evaluateAlertSignals` 增加 `run_stuck:<runId>` 信号；
  - 调用处传阈值。
- [x] B3 更新测试
  - `apps/api/src/diagnostics.test.ts`
  - `apps/api/src/observability-heartbeat.test.ts`（含 mock 报告字段）
- [x] B4 验证
  - `pnpm typecheck`
  - `pnpm eslint apps/api/src/diagnostics.ts apps/api/src/observability-heartbeat.ts`
  - `pnpm vitest run apps/api/src/diagnostics.test.ts apps/api/src/observability-heartbeat.test.ts`

## C. 浏览器风险动作审批

- [x] C1 `packages/runtime/src/execution/pi-task-runner.ts`
  - `RISKY_BROWSER_TOOLS`；
  - `BUTLER_V5_BROWSER_APPROVAL=off|risky|always`，默认 `risky`；
  - 在 `createDefaultApprovalPolicy` 中生效，`BUTLER_V5_PI_APPROVAL` 优先。
- [x] C2 `packages/runtime/src/execution/pi-task-runner.test.ts`
  - 默认/off/always/never 四组断言；只读工具不审批。
- [x] C3 验证
  - `pnpm typecheck`
  - `pnpm eslint packages/runtime/src/execution/pi-task-runner.ts`
  - `pnpm vitest run packages/runtime/src/execution/pi-task-runner.test.ts`

## D. 附件上传 / 解析 / 存储一期

### D1 domain

- [x] `packages/domain/src/knowledge/attachment.ts`
  - 类型、`resolveAttachmentKind`、`resolveAttachmentLimits`、`isAllowedAttachmentMime`、`sanitizeAttachmentFilename`。
- [x] `packages/domain/src/knowledge/attachment.test.ts`

### D2 adapters

- [x] `packages/adapters/package.json` 增加 `pdf-parse`、`mammoth`、`exceljs`、`jszip`，执行镜像安装。
- [x] `packages/adapters/src/attachments/attachment-parser.ts`
  - `parseAttachment`：txt/md/csv/json/html、pdf、docx、xlsx、pptx；图片 metadata_only；统一截断与降级。
- [x] `packages/adapters/src/index.ts` 导出。
- [x] `packages/adapters/src/attachments/attachment-parser.test.ts`

### D3 persistence

- [x] `packages/persistence/src/schema.ts` 新增 `attachments` 表与索引。
- [x] `packages/persistence/src/migrations/0020_attachments.sql`
- [x] `packages/persistence/src/migrations/run-migrations.ts` 登记迁移。
- [x] `packages/persistence/src/migrations/migrations-registry.test.ts` 同步期望。
- [x] `packages/persistence/src/attachment-store.ts` + 导出。
- [x] `packages/persistence/src/attachment-store.test.ts`

### D4 apps/api 服务与路由

- [x] `apps/api/src/attachment-service.ts`
  - `createAttachmentService`、落盘、解析、删除、限制、清理。
- [x] `apps/api/src/attachment-service.test.ts`
- [x] `apps/api/src/owner-routes/attachments.ts`
  - POST multipart / GET list / GET detail / GET content / DELETE + 审计。
- [x] `apps/api/src/owner-routes.ts`（或等价入口）挂载。
- [x] `apps/api/src/wiring.ts` 与 `apps/api/src/bootstrap-wiring.ts` 注入。
- [x] `apps/api/src/owner-routes/attachments.test.ts`

### D5 频道入站

- [x] `apps/api/src/ilink-poller.ts`
  - 媒体下载成功后调用 `attachmentService.ingest`；
  - 解析文本按 `BUTLER_V5_ATTACHMENT_INLINE_CHARS` 注入消息；
  - 失败只 warn。
- [x] `apps/api/src/ilink-poller.test.ts`（等价覆盖：`packages/adapters/src/wechat/ilink-media.test.ts`）

### D6 验证

- [x] `pnpm typecheck`
- [x] `pnpm eslint` 覆盖 D 改动文件
- [x] `pnpm vitest run packages/domain/src/knowledge/attachment.test.ts packages/adapters/src/attachments/attachment-parser.test.ts packages/persistence/src/attachment-store.test.ts apps/api/src/attachment-service.test.ts apps/api/src/owner-routes/attachments.test.ts apps/api/src/ilink-poller.test.ts packages/adapters/src/wechat/ilink-media.test.ts`

## E. 文档与全量验证

- [x] E1 `docs/ENV.md`、`.env.example` 增加 6 个新 ENV。
- [x] E2 `docs/FEATURES.md` 增加能力与边界说明。
- [x] E3 全量 `pnpm typecheck`。
- [x] E4 全量 `pnpm test`（328 files / 2895 tests passed，5 skipped）。
- [x] E5 不提交；汇总改动与验证结果给用户。
