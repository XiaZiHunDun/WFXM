# 会话交接（新对话先读本文）

> 更新：**2026-12-16** | 适用：WFXM / Butler v5 主线
> 用途：新对话没有历史聊天记录时，用本文在 5 分钟内恢复上下文。
> 配套：[`PROGRESS.md`](PROGRESS.md)（阶段台账）、[`FEATURES.md`](FEATURES.md)（能力清单）、
> [`ENV.md`](ENV.md)（环境变量）。

## 0. 一句话现状

`main` 干净（`95651c17`，含 PR #49/#50）。Phase 1–7 已完成；Phase 18–20 依次落地了任务/管家层的收口项。
**Phase 20（管家输入覆盖）**：P0 六个个人事务插件 + P1 提醒增强（`weekdays` / `monthly`）+
P1 本地记账/预算/订阅 + P1 外部能力 MCP（Git 平台读取、天气/AQI、网页检索）已落地，
语料基线 **supported=110 / planned=40**（场景 23 锚定）。
P1 剩余全部是外部数据类（地图/POI/邮箱/交通），按产品决策走 **MCP 接入**；
健康档案与条件触发仍在暂缓清单。

## 1. 新对话先读顺序

1. 本文；
2. [`PROGRESS.md`](PROGRESS.md) 的 Phase 20 小节；
3. [`plans/active/phase20-butler-input-coverage-2026-12-16/spec.md`](plans/active/phase20-butler-input-coverage-2026-12-16/spec.md)
   （第 9–12 节是已落地项、产品决策与已知边界）；
4. 需要改代码时再读 [`../AGENTS.md`](../AGENTS.md) 与对应 spec。

## 2. 运行态（本机开发，2026-12-16 核对）

| 组件 | 状态 | 检查方式 |
|------|------|----------|
| 仓库 | `/home/ailearn/projects/WFXM`，`main` = `95651c17` | `git log --oneline -3` |
| Demo 控制台 | 按需启动（`pnpm demo:real`），端口默认 4521/4522 | `curl -s http://127.0.0.1:4522/demo/api/status` |
| 微信网关 | 本阶段未操作；使用前需重新核对 | `systemctl --user status butler-v5-gateway.service` |
| CI | GitHub Actions 6 个 job（static/unit/integration/package/smoke/deploy） | `gh pr checks <n> --watch` |

## 3. 关键提交（主仓库，近三代）

| 提交 | 内容 |
|------|------|
| `95651c17` | P20 P1：天气/AQI 走 Open-Meteo MCP（PR #50） |
| `838dd51e` | P20 P1：Git 平台读取走 MCP（PR #49） |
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
| MCP 只读外部能力 | `BUTLER_V5_MCP_ENABLED=1` + `BUTLER_V5_MCP_MANIFEST_PATH=config/mcp-manifest.json` + `BUTLER_V5_MCP_READONLY_TOOLS` | 关闭（需显式配置 manifest、只读工具与渠道 allowlist） |

关闭时对应工具 / worker / 命令不注册，已有数据保留。

## 5. 重要文件地图（Phase 20）

| 主题 | 文件 |
|------|------|
| 管家工具描述符（权限/副作用/预算/超时） | `packages/runtime/src/butler/tool-descriptor.ts` |
| 能力缺口信封与未接入目录 | `packages/runtime/src/butler/capability-gap.ts` |
| MCP 只读能力桥（Git / 天气 / 网页检索） | `apps/api/src/butler/mcp-capability-tools.ts`、`config/mcp-manifest.example.json`、`config/wechat-tool-allowlist.example.json` |
| 个人待办 | `migrations/0027_todos.sql`、`packages/persistence/src/todo-store.ts`、`apps/api/src/butler/todo-tools.ts` |
| 本地日程 | `migrations/0028_calendar_events.sql`、`calendar-store.ts`、`butler/calendar-tools.ts` |
| 提醒（含 weekdays/monthly） | `migrations/0029_reminder_day_of_month.sql`、`reminder-store.ts`、`butler/reminder-tools.ts`、`reminder-time.ts`、`reminder-worker.ts` |
| 记账 / 预算 / 订阅 | `migrations/0030_ledger.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` |
| 工具注入 | `apps/api/src/butler/extra-tools.ts`（`wiring.*Store` 判空 → `descriptors.get` → `stringifyOutput`） |
| Store 接线 | `apps/api/src/bootstrap/wiring.ts`、`bootstrap-wiring.ts` |
| 输入语料与覆盖基线 | `tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` |
| 冻结文件 | `packages/runtime/src/butler/butler-runtime.ts`（基线 1912 行，非必要不改） |

## 6. 未完成 / 下一步

1. **P1 剩余外部能力（MCP 优先）**：地图、POI、交通、邮件（只读 + 草稿）。
   已落地：Git 平台读取、天气/AQI（Open-Meteo）、网页检索（Firecrawl，search/scrape 支持 keyless，生产可配 `FIRECRAWL_API_KEY`）。
   下一步优先评估高德地图/POI（需 key）；邮件需先确定邮箱类型（IMAP 或 Microsoft Graph）。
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
pnpm test                    # 全量单测；高负载时个别文件可能 10s 超时，单跑复验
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
- Firecrawl MCP 的 `firecrawl_search` / `firecrawl_scrape` 无 key 也能运行（按 IP 限速）；生产启用网页检索需把 `mcp_firecrawl_firecrawl_search` 加入只读白名单与渠道 allowlist。

## 9. 新对话开场白（可直接复制）

> 你在 WFXM / Butler v5 仓库接手后续开发，工作目录 `/home/ailearn/projects/WFXM`。
>
> 第一步：按顺序读 `docs/HANDOFF.md`（本文）→ `docs/PROGRESS.md` 的 Phase 20 小节 →
> `docs/plans/active/phase20-butler-input-coverage-2026-12-16/spec.md` 第 9–13 节 → `AGENTS.md`。
>
> 现状：Phase 20 已完成 P0 与 P1 提醒/记账/本地个人事务，以及外部能力 MCP 的 Git 平台读取、
> 天气/AQI（Open-Meteo）与网页检索（Firecrawl），语料基线锚定 `supported=110 / planned=40`
> （`tests/eval/scenarios/23-input-coverage.test.ts`）。
>
> 下一步：P1 剩余外部数据类（地图/POI/交通/邮件只读+草稿）按决策走 MCP 接入，
> 动手前先和我确认要挂哪些 MCP server；健康档案与条件触发仍暂缓。
>
> 约定：中文回复与注释；不新建 `*.md`（阶段文档除外）；`butler-runtime.ts` 冻结 1912 行；
> `main` 受保护（分支 → PR → CI 6/6 → squash）；**不要自动提交或推送**，完成一步先汇报，
> 提交/PR 前等我确认。门禁命令见本文 §7，已知坑见 §8。
