# Tasks：图片理解 + 图片生成（P0）

对应规格：`spec.md`。按顺序执行；每步完成即更新 Todo。

## T1 Ports

- [x] 新增 `packages/ports/src/core/media.ts`：`ImageBytes`、`ImageUnderstandingPort`、`ImageGenerationPort`。
- [x] `packages/ports/src/index.ts` 追加导出。
- [x] `packages/ports/package.json` 追加 `./core/media.js` 导出映射。
- 验证：`pnpm typecheck` 不引入 adapters 依赖。

## T2 Adapters

- [x] 新增 `packages/adapters/src/media/minimax-media.ts`：
  - `createMediaAdapters` / `isMediaCapabilityEnabled`。
  - MiniMax 视觉理解（`/v1/chat/completions`，data URL）。
  - DeepSeek 视觉理解可切换。
  - legacy 图片生成（`/v1/image_generation`）。
  - H3 图片生成（`/v1/images/generations`）。
  - 复用 `postJsonWithRetry`，错误结构化。
- [x] `packages/adapters/src/index.ts` 追加导出。
- [x] 新增 `packages/adapters/src/media/minimax-media.test.ts`（mock fetch，覆盖 6 类场景）。
- 验证：`pnpm vitest run packages/adapters/src/media`。

## T3 工具层

- [x] 新增 `apps/api/src/media/image-tools.ts`：
  - `createImageTools` 返回 `butlerTools` + `taskTools`。
  - `image_understand` / `image_generate` 参数校验、来源解析、路径安全、大小/MIME 限制。
  - 生成落盘 `outputs/images/`，返回相对路径。
  - `isImageToolsEnabled`。
- [x] 新增 `apps/api/src/media/image-tools.test.ts`（临时目录 + fake ports + fake attachmentService）。
- 验证：`pnpm vitest run apps/api/src/media`。

## T4 管家层装配

- [x] `apps/api/src/butler/extra-tools.ts`：入参新增 `imageTools`，在 workspace 分支追加。
- [x] `apps/api/src/butler/runtime-provider.ts`：构造 `createMediaAdapters` + `createImageTools`，注入 butler 与 assembly。
- 验证：现有 `apps/api/src/butler/*.test.ts` 通过。

## T5 任务层装配

- [x] `apps/api/src/butler/assembly.ts`：新增 `extraTaskTools` 选项，合并进 `PiTaskRunner.extraTools`；补 `AgentTool` 类型导入。
- [x] 自定义 `taskRunner` 路径不注入，保持兼容。
- 验证：`pnpm vitest run apps/api/src/butler/assembly.test.ts`。

## T6 微信入站元信息与工具广告

- [x] `apps/api/src/wechat/attachment-service.ts`：`formatAttachmentInline` 对无文本图片返回 `[图片] <filename> attachmentId=<id>`。
- [x] `apps/api/src/wechat/inbound-llm.ts`：按开关追加两个工具说明。
- [x] `apps/api/src/wechat/attachment-service.test.ts` 补图片用例。
- 验证：`pnpm vitest run apps/api/src/wechat/attachment-service.test.ts`。

## T7 全量验证

- [x] `pnpm typecheck`
- [x] `pnpm lint`
- [x] `pnpm vitest run tests/architecture`
- [x] `pnpm test`（后台运行，等待完成）
- [x] 检查 git diff，确认无密钥、无越界路径、无无关重构。
- [ ] 提交（如 AI Guard 拦截，commit message 附 `[MANUAL-OVERRIDE]`）。

## 回滚

- 删除新增 `media` 文件与三处装配改动即可回到现状；不改数据库 schema，无迁移。
