# P18-3 视频生成：任务清单

状态：已完成  
日期：2026-12-03

## 任务

- [x] T1 `packages/ports/core/video.ts`：`VideoGenerationPort`（提交、轮询、等待、下载）。
- [x] T2 `packages/adapters/media/minimax-video.ts`：MiniMax 异步视频链路，支持首帧/尾帧 data URL、超时与 AbortSignal 取消。
- [x] T3 `apps/api/media/video-tools.ts`：`video_generate` 任务层工具；管家层通过子任务委派，不阻塞本轮。
- [x] T4 视频写入 `outputs/videos` 并保存到统一产物库（`source: generated`），返回路径与 artifactId。
- [x] T5 超过 `WECHAT_MEDIA_MAX_BYTES` 时在结果中明确提示。
- [x] T6 env：`BUTLER_V5_VIDEO_ENABLED`、`MINIMAX_VIDEO_MODEL`、`MINIMAX_VIDEO_RESOLUTION`、`MINIMAX_VIDEO_DURATION`、`MINIMAX_VIDEO_POLL_INTERVAL_MS`、`MINIMAX_VIDEO_TIMEOUT_MS`、`MINIMAX_VIDEO_MAX_BYTES`、`BUTLER_V5_VIDEO_OUTPUT_DIR`、`BUTLER_V5_VIDEO_MAX_IMAGE_BYTES`。
- [x] T7 单测：提交、轮询成功、失败、超时、取消、下载与大小上限。
- [x] T8 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。

## 说明

管家层不暴露同步 `video_generate`：视频生成耗时分钟级，统一由任务层执行，
任务结束通过既有任务完成通知回传，避免阻塞管家对话。
