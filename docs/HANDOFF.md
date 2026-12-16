# 会话交接（新对话先读本文）

> 更新：**2026-12-16** | 适用：WFXM / Butler v5 主线
> 用途：新对话没有历史聊天记录时，用本文在 5 分钟内恢复上下文。
> 配套：[`PROGRESS.md`](PROGRESS.md)（阶段台账）、[`FEATURES.md`](FEATURES.md)（能力清单）、
> [`ENV.md`](ENV.md)（环境变量）。

## 0. 一句话现状

`main` 干净（`329f32b3`）。Phase 1–7 已完成；Phase 18–20 依次落地了任务/管家层的收口项。
**Phase 20（管家输入覆盖）**：P0 六个个人事务插件 + P1 提醒增强（`weekdays` / `monthly`）+
P1 本地记账/预算/订阅已合并，语料基线 **supported=103 / planned=47**（场景 23 锚定）。
P1 剩余全部是外部数据类（天气/地图/POI/搜索/邮件/交通/Git），按产品决策走 **MCP 接入**，
需要先选 MCP server 再动代码；健康档案与条件触发仍在暂缓清单。

## 1. 新对话先读顺序

1. 本文；
2. [`PROGRESS.md`](PROGRESS.md) 的 Phase 20 小节；
3. [`plans/active/phase20-butler-input-coverage-2026-12-16/spec.md`](plans/active/phase20-butler-input-coverage-2026-12-16/spec.md)
   （第 9–12 节是已落地项、产品决策与已知边界）；
4. 需要改代码时再读 [`../AGENTS.md`](../AGENTS.md) 与对应 spec。

## 2. 运行态（本机开发，2026-12-16 核对）

| 组件 | 状态 | 检查方式 |
|------|------|----------|
| 仓库 | `/home/ailearn/projects/WFXM`，`main` = `329f32b3` | `git log --oneline -3` |
| Demo 控制台 | 按需启动（`pnpm demo:real`），端口默认 4521/4522 | `curl -s http://127.0.0.1:4522/demo/api/status` |
| 微信网关 | 本阶段未操作；使用前需重新核对 | `systemctl --user status butler-v5-gateway.service` |
| CI | GitHub Actions 6 个 job（static/unit/integration/package/smoke/deploy） | `gh pr checks <n> --watch` |

## 3. 关键提交（主仓库，近三代）

| 提交 | 内容 |
|------|------|
| `329f32b3` | P20 P1：本地记账 / 预算 / 订阅（PR #46） |
| `8e5eeee2` | P20 P1：提醒支持工作日与每月重复（PR #45） |
| `0260f34d` | P20 P0：管家个人事务插件与能力缺口信封（PR #44） |

## 4. 能力开关（默认开启，`=0` 关闭）

| 能力 | 变量 | 默认 |
|------|------|------|
| 自然语言提醒 | `BUTLER_V5_REMINDERS_ENABLED` | 开启（`0` 关闭） |
| 审批前预览 | `BUTLER_V5_APPROVAL_PREVIEW` | `0` |
| 每周周报 | `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | `0` |
| 周报接收人 | `BUTLER_V5_WEEKLY_DIGEST_TO` | 空 |

关闭时对应工具 / worker / 命令不注册，已有数据保留。

## 5. 重要文件地图（Phase 20）

| 主题 | 文件 |
|------|------|
| 管家工具描述符（权限/副作用/预算/超时） | `packages/runtime/src/butler/tool-descriptor.ts` |
| 能力缺口信封与未接入目录 | `packages/runtime/src/butler/capability-gap.ts` |
| 个人待办 | `migrations/0027_todos.sql`、`packages/persistence/src/todo-store.ts`、`apps/api/src/butler/todo-tools.ts` |
| 本地日程 | `migrations/0028_calendar_events.sql`、`calendar-store.ts`、`butler/calendar-tools.ts` |
| 提醒（含 weekdays/monthly） | `migrations/0029_reminder_day_of_month.sql`、`reminder-store.ts`、`butler/reminder-tools.ts`、`reminder-time.ts`、`reminder-worker.ts` |
| 记账 / 预算 / 订阅 | `migrations/0030_ledger.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` |
| 工具注入 | `apps/api/src/butler/extra-tools.ts`（`wiring.*Store` 判空 → `descriptors.get` → `stringifyOutput`） |
| Store 接线 | `apps/api/src/bootstrap/wiring.ts`、`bootstrap-wiring.ts` |
| 输入语料与覆盖基线 | `tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` |
| 冻结文件 | `packages/runtime/src/butler/butler-runtime.ts`（基线 1912 行，非必要不改） |

## 6. 未完成 / 下一步

1. **P1 外部能力（MCP 优先）**：天气、地图、POI、网页检索、邮件（只读 + 草稿）、交通、Git 平台。
   先确定要挂哪些 MCP server，再决定是否需要在 `PLANNED_CAPABILITIES` 里补"已挂载"提示。
2. **暂缓**：健康档案（需外部运动数据）、条件触发（「会议中顺延」「超支自动提醒」）。
3. **P2 外部副作用**：发信 / 发消息 / 预订 / 支付，一律"草稿 + 参数回显 + 显式确认"。
4. 每个插件落地后：从 `PLUGIN_GAPS` 与 `PLANNED_CAPABILITIES` 移除对应项，摘掉语料 `gaps`，
   补运行时测试，并更新场景 23 的 supported/planned 锚点。

## 7. 验证命令（提交前全跑）

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm typecheck:scripts
bash scripts/typecheck-gate.sh
pnpm audit:tests:ci          # internal-only 预算 57
pnpm test                    # 2026-12-16 基线：402 文件 / 3519 passed / 36 skipped
pnpm vitest run tests/integration
pnpm test:acceptance
pnpm test:e2e:demo
bash scripts/cutover/ci-smoke-regression.sh
```

单文件复跑：

```bash
pnpm exec vitest run apps/api/src/butler/ledger-tools.test.ts
```

改了 `packages/persistence/src/migrations/*` 后 pre-commit 会提示补跑：

```bash
pnpm exec vitest run packages/persistence/src/runtime-schema.test.ts
```

## 8. 约束与已知坑

- 所有文档 / 回复用中文；代码注释沿用中文。
- **不自动提交、不自动推送**；提交需 owner 明确指令。`main` 受保护：分支 → PR → CI 6/6 绿 → squash 合并。
- 受保护文件（见 `AGENTS.md`）修改后提交需在 message 加 `[MANUAL-OVERRIDE]` 并写明理由。
- `pnpm test` 在负载高时，`apps/api/src/project/tool-boundary-helpers.test.ts` 可能超时；先单跑复验再判断回归。
- 全量测试可能生成 `tests/acceptance/scenarios/_analyze.md`，会让 `format:check` 失败，提交前先格式化或删除。
- 金额一律以「分」整数存储（`ledger_*`），工具入参用「元」，避免浮点误差。
- 提醒/日程/待办/账本都按 owner 主体隔离；`weekdays` 不识别法定节假日与调休，`monthly` 短月夹到月末。

## 9. 新对话开场白（可直接复制）

> 你在 WFXM / Butler v5 仓库接手后续开发，工作目录 `/home/ailearn/projects/WFXM`。
>
> 第一步：按顺序读 `docs/HANDOFF.md`（本文）→ `docs/PROGRESS.md` 的 Phase 20 小节 →
> `docs/plans/active/phase20-butler-input-coverage-2026-12-16/spec.md` 第 9–12 节 → `AGENTS.md`。
>
> 现状：Phase 20 已完成 P0 与 P1 前两项（提醒 `weekdays`/`monthly`、本地记账/预算/订阅），
> 语料基线锚定 `supported=103 / planned=47`（`tests/eval/scenarios/23-input-coverage.test.ts`）。
>
> 下一步：外部数据类能力（天气/地图/POI/搜索/邮件/交通/Git）按决策走 MCP 接入，
> 动手前先和我确认要挂哪些 MCP server；健康档案与条件触发仍暂缓。
>
> 约定：中文回复与注释；不新建 `*.md`（阶段文档除外）；`butler-runtime.ts` 冻结 1912 行；
> `main` 受保护（分支 → PR → CI 6/6 → squash）；**不要自动提交或推送**，完成一步先汇报，
> 提交/PR 前等我确认。门禁命令见本文 §7，已知坑见 §8。
