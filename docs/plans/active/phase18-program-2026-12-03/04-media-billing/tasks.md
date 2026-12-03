# P18-4 媒体计费与预算：任务清单

状态：已完成  
日期：2026-12-03

## 任务

- [x] T1 `packages/domain/media/media-usage.ts`：媒体类型、单位、定价表、费用估算；未知模型 `costUsd=null`。
- [x] T2 定价表可通过 `BUTLER_V5_MEDIA_PRICING_JSON` 覆盖，非法 JSON 回落默认表。
- [x] T3 `apps/api/media/media-budget.ts`：单任务/单日预算闸门，超预算返回明确原因且不发上游请求。
- [x] T4 图片、语音合成、视频生成接入预算检查；图片/语音/视频成功后记录 `step/media_call` trace（视频提交成功即记录）。
- [x] T5 `/v1/owner/usage` 聚合媒体调用次数、用量与估算费用，支持 `runId` 与 `date` 过滤。
- [x] T6 env：`BUTLER_V5_MEDIA_BUDGET_USD_PER_RUN`、`BUTLER_V5_MEDIA_BUDGET_USD_PER_DAY`、`BUTLER_V5_MEDIA_PRICING_JSON`。
- [x] T7 单测：定价与覆盖、超预算拒绝、未知模型不崩、usage 聚合、工具层不发请求。
- [x] T8 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。

## 说明

- 默认预算为 0 表示不限；只有配置了正数预算才启用闸门。
- 内置定价为估算值，用于预算保护；真实账单以供应商为准。
