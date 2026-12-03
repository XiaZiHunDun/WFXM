# P18-8 基础设施补齐：任务清单

状态：已完成（图片 OCR；扫描 PDF 仍标记 unsupported）  
日期：2026-12-03

## OTLP

- [x] T1 `packages/adapters/observability/otlp-trace-sink.ts`：OTLP/HTTP JSON 批量导出，复用 `formatOtelStdoutLine`。
- [x] T2 采样、批次、超时、429/5xx 指数退避重试；4xx 不重试。
- [x] T3 `BUTLER_V5_OTEL_EXPORTER=http|otlp` + `BUTLER_V5_OTEL_ENDPOINT` 启用；失败只记日志，不影响本地 DB trace。
- [x] T4 env：`BUTLER_V5_OTEL_HEADERS`、`BUTLER_V5_OTEL_SAMPLE_RATIO`、`BUTLER_V5_OTEL_BATCH_SIZE`、`BUTLER_V5_OTEL_TIMEOUT_MS`、`BUTLER_V5_OTEL_MAX_RETRIES`、`BUTLER_V5_OTEL_SERVICE_NAME`。
- [x] T5 单测：payload 结构、采样、重试矩阵、env 开关。

## OCR

- [x] T6 附件服务新增可选 `ocr`，图片附件解析后提取文字；结果截断到 `maxChars`。
- [x] T7 OCR 失败不阻塞入库，`parseStatus=failed`；未启用时保持 `metadata_only`。
- [x] T8 env：`BUTLER_V5_OCR_ENABLED`（复用 MiniMax/DeepSeek 视觉通道）。
- [x] T9 单测：OCR 成功、OCR 失败仍入库。
- [ ] 扫描 PDF：需要页面渲染（pdftoppm/poppler），当前环境无该依赖，继续返回 `unsupported` 并明确原因。

## 浏览器共享 session

- [x] T10 `BUTLER_V5_BROWSER_PROFILE_DIR` + `BUTLER_V5_BROWSER_SHARED_PROFILE=1` 共享持久化 profile。
- [x] T11 共享时强制 `maxSessions=1` 且关闭 `--isolated`，多个任务复用同一 MCP 会话。
- [x] T12 默认仍为隔离模式（`BUTLER_V5_BROWSER_ISOLATED` 默认 true），不改变现有行为。
- [x] T13 单测：共享 profile 配置解析。

## 验证

- [x] `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。
