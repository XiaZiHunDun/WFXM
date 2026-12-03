# P18-5 任务可靠性与微信产物体验：任务清单

状态：已完成  
日期：2026-12-03

## 任务

- [x] T1 复核委派硬上限：Phase 7 已落地 `maxDelegationsPerTurn`（`BUTLER_V5_MAX_DELEGATIONS_PER_TURN`，默认 2），超限拒绝并记录 `delegation-cap` trace；本次未重复实现。
- [x] T2 复核命令超时：`toolTimeoutMs` 已按命令类型给 `pnpm build` / `node --test` 等 180s，并支持项目级 env 覆盖；本次未重复实现。
- [x] T3 完成信号与单任务验证：dev-quality-gate 每次运行只调度一次验收，提示词已约束“核对刚完成工作优先自己跑 1-2 条命令”；本次不新增调度器。
- [x] T4 新增 `cache_clean` 任务层工具：只允许 workspace 内缓存路径，拒绝绝对路径、`..`、符号链接、整个 `node_modules`；支持 `BUTLER_V5_CACHE_CLEAN_PATHS`。
- [x] T5 微信发送失败重试一次，最终失败返回“已重试 1 次”可读错误。
- [x] T6 超大文件提示改为中文：“文件大小 X MB，超过微信发送上限 Y MB”。
- [x] T7 可选发送前确认：`BUTLER_V5_SEND_FILE_CONFIRM=1` 时需 `confirm=true`，否则返回待确认提示且不发送。
- [x] T8 单测：重试成功/失败、超大文件、确认闸门、缓存清理范围与越界拒绝。
- [x] T9 `pnpm typecheck`、`pnpm lint`、定向测试、`tests/architecture`、全量 `pnpm test`。
