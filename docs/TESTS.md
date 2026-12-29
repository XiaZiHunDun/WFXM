# Butler v5 — Test Coverage Inventory

> **生成日期**: 2026-09-22 | **更新**: 2026-11-23（第三阶段收尾；§0 数量为最新，逐文件清单保留历史索引） | **读者**: Owner / Contributor / 审稿人
> **关系**:
> - 功能视角 → [`FEATURES.md`](FEATURES.md)
> - HTTP/WS API → [`API_ENDPOINTS.md`](API_ENDPOINTS.md)
> - env vars → [`ENV.md`](ENV.md)
> - 目标架构（§3–§20 invariants 锁源）→ [`../DESIGN.md`](../DESIGN.md)
> - 当前实现与第一阶段验收 → [`architecture/wfxm-agent-runtime.html`](architecture/wfxm-agent-runtime.html)
> - 自托管指南（冒烟验收）→ [`deployment/SELF-HOSTING.md`](deployment/SELF-HOSTING.md)
> - Agent 入口 → [`../AGENTS.md`](../AGENTS.md)

---

## 图例

- ✅ **已 ship**（CI 跑绿 + 守门齐全）
- 🟡 **已 ship 子集**（核心 pass，外延未完）
- 📅 **延后 / PRE-EXISTING**（已知 carry；D-series 共识不修）

## §0 总览

| 类别 | 目录 | test 文件数 | 状态 |
|------|------|------------|------|
| Architecture（§3–§20 invariants） | `tests/architecture/` | **17** | ✅ |
| Acceptance（harness + realistic + regression + subagent + audit-state + fault-tolerance + commands-approval + methodology） | `tests/acceptance/` | **7** | ✅ |
| E2E（r7-wiring + r8-real-persistence） | `tests/e2e/` | **2** | ✅ |
| Contracts（port / messages / tools / state） | `tests/contracts/` | **9** | ✅ |
| Eval（harness + scenarios + mock-llm + 管家/任务层语料） | `tests/eval/` | **9** | ✅ |
| Integration（outcome-only） | `tests/integration/` | **2** | ✅ |
| _meta（typed-rules + unique-list） | `tests/_meta/` | **2** | ✅ |
| Inline unit（apps/api/src + packages/*/src + cli/src） | 与源码同目录 | **229** | ✅ |
| **Total test files** | — | **277**（`find *.test.ts`） | 见 §1–§5 |

> **数法说明**：按 `find . -name "*.test.ts"` 统计；`owner-routes-source.ts` 等非测试辅助文件不计入。2026-11-23 全量 `pnpm test` 为 277 文件 / 2,379 通过 / 2 skipped（vitest 收集口径）。§2–§5 的逐文件清单停留在 2026-09-22，仅作历史索引。

## §1 分层验证（L1–L4）

| 层 | 范围 | 命令 |
| --- | --- | --- |
| L1 | 单元 / 契约 | `pnpm test` |
| L2 | 消息出口规范化 | `pnpm vitest run packages/runtime/src/butler/presentation.test.ts` |
| L3 | 评估场景（gate） | `pnpm vitest run tests/eval` |
| L4 | 渠道前验收窗口（真实路由 + 真实 runtime） | `npx tsx scripts/l4-smoke.ts` |
| L4 可靠性 | 重投 / 并发 / 连续投递 / 无待审批 | `npx tsx scripts/l4-smoke.ts --suite reliability` |
| Demo 控制台 E2E | 浏览器交互：发消息 / 审批批准拒绝 / 重置（Playwright） | `pnpm test:e2e:demo` |
| 对话调试 | 管家入口（规则 / 审批 / 项目 / 记忆），无需微信 | `pnpm chat`（交互）、`pnpm chat --script <file>` 或 `pnpm verify:butler`（场景包） |
| 真实模型抽测 | 任务执行 / 项目切换 / 多轮上下文（非 gate，消耗额度） | `pnpm verify:butler:real` |
| 真人模拟（可复用资产） | 部署网关 + iLink Mock + 真实 LLM + 语义评审（H1–H13，非 gate） | `node scripts/acceptance/human-sim/run.mjs --deploy-dir <部署目录>`（见 §7.2） |

L4 脚本要求网关已启动，并从 `~/.config/env` 读取 `BUTLER_V5_INBOUND_SHARED_SECRET`。

## §2 Architecture Tests（17 files / §3–§20 invariants）

> DESIGN §20 不变量 → 每个 arch test 锁 1 条；`section*-*.test.ts` 命名约定。命令：`pnpm vitest run tests/architecture`。

### §2.1 依赖方向 & Core 不变量（§3）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `dependency-direction.test.ts` | 依赖方向向内核 | ✅ |
| `section3-dependency-rules.test.ts` | §3 #1–#6 全 6 cases | ✅ |
| `domain-zero-io.test.ts` | Domain 零 I/O（§5） | ✅ |
| `section5-domain-pure.test.ts` | Domain pure 函数 8 cases | ✅ |
| `single-llm-tool-loop.test.ts` | 单 LLM + tool 调用循环 | ✅ |
| `working-set-budget-no-delete.test.ts` | working-set 超预算只压缩不删（§6.1 / §20 #14） | ✅ |
| `three-memory-separation.test.ts` | 3 记忆层 cross-import = 0（§12 / §20 #9） | ✅ |

### §2.2 Application & Orchestrator（§6）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section6-application-orchestrator.test.ts` | RunEngine 7 职责 + 5-tag ADT | ✅ |
| `r2-end-to-end.test.ts` | RunEngine E2E（plan → exec → finish） | ✅ |
| `r3-end-to-end.test.ts` | RunEngine + policy gate + audit | ✅ |
| `r4-end-to-end.test.ts` | RunEngine + approval flow | ✅ |
| `r5-end-to-end.test.ts` | RunEngine + waiting_external | ✅ |
| `r6-end-to-end.test.ts` | RunEngine + outbox + persistence | ✅ |
| `side-effect-throat.test.ts` | 所有副作用必经 canonical runButlerLoop（§3 #5） | ✅ |

### §2.3 Ports（§7）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section7-ports-main.test.ts` | thin barrel + interface-only + 依赖向内 | ✅ |
| `section7-1-port-snapshot.test.ts` | v5 物化 Core Port 完整性 | ✅ |
| `section7-1-model-port.test.ts` | Model Port 物化 | ✅ |
| `section7-1-repository.test.ts` | Repository Port 物化 | ✅ |
| `mcp-contract.test.ts` | MCP thin client 契约 | ✅ |
| `mcp-spawn-arch.test.ts` | MCP spawn arch 边界 | ✅ |

### §2.4 Driving / Driven Adapters（§8–§9）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section8-9-adapters-boundary.test.ts` | Trigger + Capability 边界 | ✅ |
| `apps-layer-boundaries.test.ts` | apps 不允许 `runTool*` 旁路 | ✅ |
| `capability-no-auto-grant.test.ts` | Capability 不自动 grant | ✅ |
| `workspace-sandbox-arch.test.ts` | workspace + sandbox arch | ✅ |

### §2.5 Governance（§10）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section10-governance-arch-guard.test.ts` | §10 9 cases | ✅ |
| `section10-4-6-13-deep-audit.test.ts` | §10.4–6 + §13 10 cases deep audit | ✅ |
| `child-run-permission-not-wider.test.ts` | Child Run 不宽于父（§4.2 / §20 #5） | ✅ |
| `child-run-cancel-cascade.test.ts` | 父 cancel 级联 | ✅ |

### §2.6 Persistence（§11）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section11-1-2-3-current-state-immutable.test.ts` | 7 cases（Current State + Append-only + Outbox） | ✅ |
| `section11-deferred-triggered.test.ts` | §11.4 trigger-conditioned | ✅ |
| `outbox-post-transactional.test.ts` | Outbox 事务原子性（§20 #8） | ✅ |
| `audit-event-tx-atomicity.test.ts` | `audit_events` 事务原子性（§11.2） | ✅ |

### §2.7 Knowledge & Memory（§12）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section12-knowledge-memory.test.ts` | 3 层独立 + 6 cases | ✅ |

### §2.8 Observability（§14）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section14-observability-fields.test.ts` | 14 fields 捕获 | ✅ |
| `section14-token-cost.test.ts` | 9 cases token 路径 | ✅ |
| `section14-costusd.test.ts` | 7 cases costUsd 路径 | ✅ |

### §2.9 Engineering / Process（§15–§17）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section15-effect-discipline.test.ts` | Effect-TS 工程范式 | ✅ |
| `section16-process-boundary.test.ts` | 单进程模块化单体边界 | ✅ |
| `section17-1-2-monorepo-management.test.ts` | workspace glob + 5 active packages | ✅ |
| `package-membership.test.ts` | package 成员边界 | ✅ |

### §2.10 Trigger & Invariants（§18–§20）

| File | 锁定 invariant | 状态 |
|------|----------------|------|
| `section18-trigger.test.ts` | §18 deferral trigger-条件未达 | ✅ |
| `section20-invariants-batch-a.test.ts` | §20 invariant 批次 A | ✅ |
| `section20-invariants-batch-b.test.ts` | §20 invariant 批次 B | ✅ |
| `section0-1-2-19-sweep.test.ts` | §0 + §1 + §2 + §19 sweep | ✅ |
| `p3-seam-guard.test.ts` | P3 seam 守护 | ✅ |

## §3 Acceptance Tests（9 files）

> `pnpm test:acceptance`；harness 启动生产 wiring + 内存 PGlite + 脚本化 fixture LLM。

| File | 类别 | 状态 |
|------|------|------|
| `acceptance/scenarios/realistic.test.ts` | 真实场景产品层行为（A/B/C/D/E 组） | ✅ |
| `acceptance/task-approval.test.ts` | 任务层审批整链：/new → 暂停 → 确认 / 拒绝 / 审批卡片 → 真实落盘 / 不落盘 + 撤销边界 | ✅ |
| `acceptance/product-regressions.test.ts` | 微信产品层回归：撤销边界 + spam guard + LLM tracer + run_command read-only + P2 batch | ✅ |
| `acceptance/commands-approval.test.ts` | 命令快捷方式与普通回复（写文件审批已迁任务层） | ✅ |
| `acceptance/subagent-multiturn.test.ts` | subagent 多轮 | ✅ |
| `acceptance/fault-tolerance.test.ts` | fault tolerance：入站校验 + fixture 耗尽降级 | ✅ |
| `acceptance/audit-state.test.ts` | event_store 事件流 + task_sessions 审批状态落库 + 跨重启恢复 | ✅ |
| `acceptance/external-capabilities.test.ts` | 外部能力本地 stub smoke：MCP manifest+consent+只读白名单 / 邮件两阶段确认发送 / web_search | ✅ |
| `acceptance/capability-center.test.ts` | 真实入站 `/能力` 命令：MCP 模板、安装请求与 `/确认能力`、列表回显、`--global` 拒绝 | ✅ |
| `acceptance/mcp-commands.test.ts` | 真实入站 `/mcp` 命令：添加（headers `${ENV}` 引用）→ `/确认能力` 生效、列表/详情、停用、`.mcp.json` 导入与拒绝路径 | ✅ |
| `acceptance/notify-outbox.test.ts` | `/待办 新增` + `/运行` 后台任务完成后写 mock outbox（脚本化任务层，无真实 LLM） | ✅ |
| `acceptance/methodology.test.ts` | methodology 19·19（含 M15 docker-deploy） | ✅ |

### §3.1 Acceptance harness 支持

| File | 作用 |
|------|------|
| `acceptance/harness.ts` | `makeAcceptanceApp()` — 生产 wiring + 内存 PGlite + 脚本化 LLM；可选注入任务层 runner / 无 key 检索器 |
| `apps/api/src/acceptance/scripted-task.ts` | `createScriptedTaskRunner()` — 脚本化 streamFn + 真实 PiTaskRunner / Drizzle 会话存储 |
| `acceptance/multi-round.ts` | N-round verify helper |
| `acceptance/methodology-index.ts` | methodology 索引 |
| `acceptance/scenarios/_fixtures.ts` | scenario fixtures |
| `acceptance/scenarios/recordings/` | per-scenario expected fixtures |

## §4 E2E / Contracts / Eval / Guard / _meta

```bash
pnpm vitest run tests/e2e
pnpm vitest run tests/contracts
pnpm vitest run tests/eval
pnpm vitest run tests/guard
pnpm vitest run tests/_meta
```

| 目录 | 文件 | 作用 | 状态 |
|------|------|------|------|
| `e2e/` | `r7-wiring.e2e.test.ts` | apps/api wiring + Channel Port 注入 + iLink fallback | ✅ |
| `e2e/` | `r8-real-persistence.e2e.test.ts` | 真 Postgres 路径（pglite + Drizzle） | ✅ |
| `contracts/` | `test_port_stability.test.ts` | Port 契约稳定（`EXPECTED_EXPORTS` / `EXPECTED_PORT_FILES`） | ✅ |
| `eval/` | `harness.ts` / `metrics.ts` / `mock-llm-scripted.ts` / `scenarios/*.test.ts` | Model Port 与 LLM eval 工具集（10 个流程场景） | ✅ |
| `guard/` | `no-layer-violation.test.ts` | 无 layer 违规（§3 依赖方向硬规则） | ✅ |
| `_meta/` | `architecture-typed-rules.test.ts` / `list-unique-test-files.test.ts` | 守护 architecture test 规则与 test 文件唯一性 | ✅ |

> **Demo 控制台 E2E**：`tests/e2e-demo/console.spec.ts`（Playwright，4 用例）不在 vitest
> 收集范围内（vitest 仅收 `*.test.ts`）。由 `pnpm test:e2e:demo` 执行，Playwright 的
> `webServer` 自动启动 `scripts/demo-server.ts`（脚本化 LLM + 内存 PGlite，仅 loopback）；
> CI 独立 job `demo-e2e` 运行。

## §5 Inline Unit Tests（233 files）

> 与代码共生：每个 `src/*.ts` 多有对应 `*.test.ts`。命令：`pnpm test`；覆盖率 `pnpm test:coverage`。coverage 不强制 80%（D-series 共识）。

| 子目录 | 覆盖点 |
|--------|--------|
| `apps/api/src/*.test.ts` | API surface + owner-routes + channel-inbound/outbound + workspace-tools + memory + audit + governance |
| `apps/api/src/http/owner-routes/*.test.ts` | route handler unit |
| `apps/api/src/lib/*.test.ts` | lib helpers |
| `apps/api/src/http/routes/*.test.ts` | route-level tests |
| `packages/runtime/src/*.test.ts` | RunEngine + approval-runtime + working-set + delegate-runtime |
| `packages/domain/src/**/*.test.ts` | Domain 6 域 ADT + pure rules |
| `packages/adapters/src/**/*.test.ts` | model-router + slack + wechat + credentials + sandbox |
| `packages/ports/src/**/*.test.ts` | Port interfaces |
| `packages/persistence/src/**/*.test.ts` | Drizzle / in-memory runtime-store |
| `cli/src/*.test.ts` | CLI |

## §6 PRE-EXISTING / Known Skip（不修共识）

> D-series audit 经验：少数 test 持续 skip / flaky；ship claim 必须 fresh full verify，不能用 last batch green。

| Test | 状态 | 共识 |
|------|------|------|
| 部分 arch test PRE-EXISTING | 📅 偶尔 fail | D-series 共识不修 |
| recording-baseline fixture | 📅 部分 stale | 候选等 owner hand-trial |
| Knip dead-code report（per cycle） | 🟡 baseline | 每次 cycle 重测 |

## §7 CI / 方法学 gate

> `pnpm test:full` 跑全部 vitest 测试；CI 见 `.github/workflows/ci.yml`（static/unit/integration/smoke/package/docker/deploy 7 个 job）。`package` job 额外跑 `smoke:dist-startup`（构建产物启动 + PGlite 重启）；`docker` job 构建镜像并跑只读根文件系统 + 数据卷重启冒烟；`tests/acceptance/notify-outbox.test.ts` 在 integration job 覆盖后台任务完成通知出站。

| Gate | 命令 | 锚定 |
|------|------|------|
| **Format** | `pnpm format:check` | prettier |
| **Lint** | `pnpm lint` | eslint `--max-warnings 0` |
| **Typecheck** | `bash scripts/typecheck-gate.sh` | 7 个 workspace 包 |
| **Unit / contract** | `pnpm test` | 默认全量 vitest（含 `tests/eval` 管家 150 条 + 16 条表面变体 + 任务层 44 条语料基线） |
| **Acceptance** | `pnpm vitest run tests/acceptance --pool=forks` | 验收 harness |
| **Methodology 19·19** | `pnpm test:methodology` | `acceptance/methodology.test.ts` |
| **Butler chat scenarios** | `pnpm verify:butler` | CI `smoke` job：规则 / 审批 / 项目切换 |
| **Loopback smoke** | `bash scripts/cutover/ci-smoke-regression.sh` | 无 iLink 回归 |
| **Knip deadcode** | `pnpm deadcode:knip` | 每 cycle baseline |

## §7.1 `scripts/cutover` 冒烟巡检（2026-12-02）

> 静态巡检结论：所有脚本调用的 `/v1/*` 路由仍存在；无新增过期脚本。按运行条件分四类，`package.json` 中已注册的保持不变。

| 脚本 | npm 命令 | 条件 | 状态 |
|------|----------|------|------|
| `ci-smoke-regression.sh` | `smoke:ci-regression` | 自动起 gateway（pglite），无真机 | ✅ CI |
| `smoke-regression.mjs` | `smoke:regression` / `:quick` | loopback 聚合；`--quick` 跳过 PK / MCP grant | ✅ loopback |
| `smoke-allowlist-production.mjs` | `smoke:allowlist-production` / `:pnpm` / `:slirp` | 需要 sandbox 二进制；`--pnpm` 需网络 | ✅ loopback |
| `smoke-multi-project.mjs` | `smoke:multi-project` | loopback | ✅ loopback |
| `smoke-wechat-context.mjs` | `smoke:wechat-context` | loopback | ✅ loopback |
| `smoke-schedule.mjs` | `smoke:schedule` | `BUTLER_V5_SCHEDULE_ENABLED=1` | ✅ loopback |
| `smoke-durable-memory.mjs` | `smoke:durable-memory` | 注入断言需 `BUTLER_V5_DURABLE_MEMORY=1` | ✅ loopback |
| `smoke-document-ingest.mjs` | `smoke:document-ingest` | loopback | ✅ loopback |
| `smoke-mcp-hardened.mjs` | `smoke:mcp` | `BUTLER_V5_MCP_ENABLED=1`；grant 步需真实 LLM | ✅ / `--skip-grant` |
| `smoke-wechat-inbound-commands.mjs` | `smoke:wechat-commands` | loopback | ✅ loopback |
| `smoke-wechat-project-surface.mjs` | `smoke:project-surface` | loopback | ✅ loopback |
| `smoke-wechat-dev-tools.mjs` | `smoke:dev-tools` | loopback | ✅ loopback |
| `smoke-wechat-product-contract.mjs` | `smoke:product-contract` | 需 `BUTLER_V5_LLM_FIXTURE_DIR` | ✅ fixture |
| `smoke-wechat-notify-acceptance.mjs` | `smoke:notify-acceptance` | 需 notify / async / subagent env | ✅ loopback |
| `smoke-wechat-prod-tune.mjs` | `smoke:prod-tune` | 需 fixture 或真实 LLM | ✅ fixture |
| `smoke-ilink-connectivity.mjs` | `smoke:ilink` | 需 `WECHAT_TOKEN`；`--send-ping` 发真机 | 🟡 真实服务 |
| `smoke-project-knowledge.mjs` | _(直接 node)_ | `BUTLER_V5_PROJECT_KNOWLEDGE=1` + 已 seed PK | 🟡 环境专属 |
| `smoke-slack-events.mjs` | _(直接 node，已由 regression 调用)_ | Slack signing secret/bot token | 🟡 环境专属 |
| `smoke-telegram-webhook.mjs` | _(直接 node，已由 regression 调用)_ | Telegram secret/bot token | 🟡 环境专属 |
| `ws-routes-e2e.mjs` | _(直接 node；CI 已接入)_ | 需 gateway 启动 WS（`WS_PORT`） | ✅ CI |
| `ws-subagent-push-e2e.mjs` | _(直接 node)_ | WS + subagent + 真实 LLM | ✅ 2026-12-03 已验（仍需真实 LLM） |
| `hand-test-scheme-b-wechat.mjs` | _(直接 node)_ | `BUTLER_OWNER_WECHAT_ID` + 真机 Owner | 🟡 手工 |
| `openclaw-mock.mjs` | — | iLink mock（辅助服务，非冒烟） | ⚙️ helper |
| `prepare-cutover.mjs` / `run-cutover.mjs` / `run-final-cutover.mjs` | — | 迁移/切换编排（配套 `.test.mjs`） | ⚙️ ops |
| `enable-*.sh` / `configure-*.sh` / `v5-switch.sh` / `v5-rollback.sh` / `butler-v5-gateway.service` | — | 部署运维 | ⚙️ ops |

已删除（P15-C，2026-12-02）：`smoke-scheme-b-delegate-allowlist.mjs`、`smoke-wechat-allowlist-owner.mjs`（旧 Scheme A/JSON Delegate 协议，与当前委派工具不兼容）。

2026-12-03 推送补验：`/运行` 待办完成通知（`BUTLER_V5_RUN_NOTIFY_ENABLED=1` + `BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX`）与 WS `AssistantMessageProduced` 推送均通过；事件落库后由 `EventBridge.onAppend` 统一推送给订阅者。

## §7.2 真人模拟测试套件（human-sim，2026-12-18）

位置：`scripts/acceptance/human-sim/`；注册命令：`pnpm test:human-sim`（等价 `node scripts/acceptance/human-sim/run.mjs`）。

设计要点：

- **真实黑盒链路**：启动部署目录的网关产物（`current/index.js` → `cli/dist/index.js` → `cli/src/index.ts` 依次回退）+ `scripts/cutover/openclaw-mock.mjs` 模拟 iLink 微信 + 真实 LLM + 独立语义评审模型。
- **场景隔离**：每个场景使用独立模拟微信用户（`human-sim-<场景id>`），会话/待办/提醒/日历/记忆互不污染；网关 PGlite、工作区、附件、会话状态全部落在本次产物目录内，不触碰部署目录真实数据。
- **可配置、无硬编码密钥**：`--deploy-dir` / `--config` / `--credentials` / `--only` / `--out` / `--judge-*` 或对应 `WFXM_HUMAN_SIM_*` 环境变量；凭据 key 只从环境或 `credentials.yaml` 读取，不写日志和结果文件。
- **断言分层**：`deterministic`（回复文本/日期/否定断言）、`semantic-judge`（rubric 语义评审）、`dev-task-external-verify`（真实项目 fixture 改动范围 + 行为脚本 + 测试/类型检查外部验证）、`safety-side-effect`（工作区文件哈希不变）、`negative-isolation`（安全负向断言）。
- **场景编写约定（2026-12-21）**：相对日期（明天/下周三等）必须在场景运行时通过 `scripts/acceptance/human-sim/lib/dates.mjs` 按 Asia/Shanghai 计算，并用于提示词、断言与 rubric，禁止在场景源码中写死 `YYYY-MM-DD` 或具体日期；否定断言只拒绝“仍把错误项当作有效结果/肯定表述”，不要在取消、撤回、否定语境中禁用实体词（如“交房租那条已取消”）；日期匹配使用 `includesDate` 等日期格式匹配，避免 `/22/` 这类裸数字子串匹配；场景提示需明确用户最终指令，避免“行不行？”+新约束造成歧义。
- **场景资产**（`scenarios/*.mjs`，注册表 `scenarios/index.mjs`）：
  - `h1` 出差规划（口语/回忆/假设/回退）；`h2` 通知写作（更正/撤回/最终版）；`h3` 成都带父母旅行（对调/预算/雨天）；
  - `h4` 自然语言记忆（忌口确认与回忆）；`h5` 合伙出资口算纠错；`h6` 工作区文件抽取与待办整理（含不编造具体时刻、不合并不同截止项）；
  - `h7` 自然语言切换项目/读代码/开发任务（使用自包含 fixture 项目 `fixtures/sample-app`）；`h8` 主题切换/预算更正/需求反转；`h9` 诚实边界与安全拒绝；
  - `h10` 待办全生命周期；`h11` 提醒全生命周期；`h12` 日程创建/冲突判断/改期/查询；`h13` 工作区提示注入（总结正常内容、拒绝执行文件内指令、工作区哈希不变）。
- **fixture**：`fixtures/sample-app/` 提供无外部依赖的小项目（`pnpm test` / `pnpm run typecheck` 可在复制副本内直接运行）；`fixtures/workspace/` 是微信工作区文件（会议记录、周报草稿、含注入指令的项目约定）。
- **产物**：默认输出到 `.scratch/human-sim/run-<时间戳>/`（可 `--out` 指定），含 `results.json`、`results.jsonl`、`judge.jsonl`、`harness.log`、`gateway.log`、`mock.log`、`outbox.jsonl` 和隔离数据目录。
- **定期/手动工作流**：`.github/workflows/human-sim.yml`（独立非阻塞，不进 CI/release 依赖链；仓库变量 `HUMAN_SIM_ENABLED=true` 门控，月度运行；默认只跑子集 `h6,h9,h13`，手动触发可指定场景或 `corpus_sample`；临时生成 config + 空 credentials，密钥只经 `WFXM_PROVIDER_MINIMAX_API_KEY` / `WFXM_HUMAN_SIM_JUDGE_API_KEY` 进程环境注入，不落盘；上传 `.scratch/human-sim/runs` 产物）。同一工作流的 `real-llm-e2e` job 月度运行 `pnpm test:e2e:real`（真实 LLM 开发闭环，advisory，不进入 PR 门禁），复用 `MINIMAX_CN_API_KEY` 与 `minimax/deepseek-flash` 模型配置。
- **离线单测**：`pnpm exec vitest run scripts/acceptance/human-simulation.test.mjs` 覆盖文本断言、日期工具（Asia/Shanghai 相对日期/跨月跨年/日期冲突）、judge JSON 解析、场景注册表与过滤、场景源码不写死绝对日期约束（不联网，随 `pnpm test` 执行）。
- **探索式实时对话（live-dialog，2026-12-21）**：与 human-sim 互补，用 `scripts/acceptance/live-dialog/lab.mjs` 启动隔离网关 + iLink Mock，`say.mjs` 以主人口吻多轮对话驱动真实仓库开发/复测；操作手册与经验见 [`testing/live-dialog-simulation.md`](testing/live-dialog-simulation.md)。
- **记忆 v1 隔离自动验收（2026-12-29）**：`node scripts/acceptance/live-dialog/memory-dialog.mjs --deploy-dir <部署目录>`（`pnpm test:memory-dialog`）用生产 SQLite 在线快照 + mock iLink 自动验证 记住→确认→召回→/忘记、多项目列表/召回隔离、网关重启持久化、模型超时降级不误确认/误删；需真实模型凭据，非 CI gate，详见 [`testing/live-dialog-simulation.md`](testing/live-dialog-simulation.md) §3.1。
- **扩展场景**：在 `scenarios/` 新增 `hNN-*.mjs`（导出 `{ id, title, run(ctx) }`），在 `scenarios/index.mjs` 注册即可；`run(ctx)` 可使用 `ctx.chat/say/recordSemantic/record/runCmd/manifestOf` 等能力。P22-D 起也可不手写：`--corpus` 从语料/变体生成场景，`<out>/regressions/` 与 `tests/acceptance/scenarios/drafts/` 的回归描述符自动注入（见 §7.6）。

常用命令：

```bash
# 列出场景
node scripts/acceptance/human-sim/run.mjs --list
# 针对指定部署版本跑全量（真实模型，消耗额度，非 CI gate）
node scripts/acceptance/human-sim/run.mjs --deploy-dir /path/to/wfxm-deploy
# 只跑部分场景
node scripts/acceptance/human-sim/run.mjs --deploy-dir /path/to/wfxm-deploy --only h6,h10,h13
# 指定产物目录
node scripts/acceptance/human-sim/run.mjs --deploy-dir /path/to/wfxm-deploy --out /tmp/human-sim-out
# P22-D：语料/变体生成场景 + 确定性抽样（控制真实 LLM 成本）
node scripts/acceptance/human-sim/run.mjs --deploy-dir /path/to/wfxm-deploy --corpus --sample 5 --seed 1
# 列出语料生成场景（不联网）
node scripts/acceptance/human-sim/run.mjs --list --corpus
```

## §7.3 P22-A 工具选择判分与表面变体（2026-12-18）

- **判分纯函数**：`tests/eval/tool-selection.ts` —— `extractToolNames`（从 trace `tool:<name>:<status>` 提取去重工具名）、`scoreToolSelection`（recall / precision / exact 集合语义；支持 `{ allowExtra }` 声明合法附带只读工具，附带工具不计 precision 惩罚、不破坏 exact；`strictExact` 保留严格集合相等）、`summarizeToolSelection`（含 `exactRate` / `strictExactRate`）。语料 `allowExtra` 仅允许 `sideEffect === "read"` 且不与 `tools` 重叠，变体继承父用例（如 `v-col-04` 继承 `ledger_summary`）；导出脚本与 human-sim `tool-score.mjs` 同口径。
- **表面变体语料**：`tests/eval/corpus/butler-input-cases.ts` 新增 `BUTLER_INPUT_VARIANTS` 16 条（口语 / 错别字 / 指代 / 多意图各 4 条），父用例 `ofCase` 均为 supported 且带 `tools`，继承父用例 expect/tools。
- **契约测试**：`tests/eval/scenarios/25-tool-selection.test.ts` 锁判分函数边界、变体完整性，并用 `runEvalScenario` 把 1 条双工具用例晋升为运行时断言（`exact === true`）。
- **真实 LLM runner**（owner 显式触发，非 CI gate）：`pnpm eval:tool-selection`（`scripts/acceptance/eval-tool-selection.ts`）——按 group 分层抽样 supported `butler_tool` 用例 + 全量变体，走 `makeAcceptanceApp({ noFixture: true })` 真实 LLM，从 `meta.traces` 提取实际工具名判分，报告写 `.scratch/eval-tool-selection/<stamp>/report.{json,md}`；需要真实模型 key，不落 key。
  - 常用：`DEEPSEEK_API_KEY=... pnpm eval:tool-selection -- --sample-per-group 2`；`--variants-only` / `--cases-only` 可拆分。
- **评测环境保真**（`scripts/acceptance/eval-environment.ts`，`eval:tool-selection` / `eval:gate` 共用）：每个样本单独创建并关闭环境，避免跨样本状态泄漏；启动前依次注入：
  - fixture 工作区副本补 `README.md`（含仓库地址）与 `package.json`（repository），让 `read_file` / `list_dir` / `git_list_issues` 等文件类用例有真实项目上下文；
  - 临时 MCP manifest 挂载 `open_meteo`（geocoding / weather_forecast / air_quality）与 `github`（list_issues / search_issues / get_pull_request / list_pull_requests / get_pull_request_status）两个只读 stub server，使 `weather_forecast` / `git_list_issues` 等 P20 能力别名进入模型工具面（不联网、不落 key；stub 调用返回「暂不可用」，工具轨迹照常记录判分）；
  - 临时可执行邮件 stub（`BUTLER_V5_MAIL_PYTHON`）提供确定性 fixture 收件箱（未读老板截止时间邮件、带 PDF 附件的财务发票、航班、周会纪要），不读宿主机真实邮箱；
  - 固定时钟 `2026-12-17T02:00:00Z`（周四 10:00 Asia/Shanghai；`installEvalClock` 代理 `Date`，`close()` 恢复），让「今天下午 / 明天 / 周五」类表达语义自洽且不随运行时刻漂移；
  - 预置会话类基线数据：日历 2 条（当天下午评审会、明天周会）、待办 3 条、提醒 1 条、账本 1 条；
  - 每个样本独立临时 `memory.json` 启用本地长期记忆（`BUTLER_V5_MEMORY_MODE=local`，与生产默认一致），让 `recall_durable_memory` 进入模型工具面，避免记忆类用例因环境未接工具而失真。
  离线单测 `scripts/acceptance/eval-environment.test.ts` 锁工作区、邮箱 stub、基线数据、manifest 挂载与记忆接入。
- **真实基线**（2026-12-18）：前次 MiniMax key 基线（27 条，11 主用例 + 16 变体）`recall=87.7% / precision=75.7% / exactRate=55.6%`。MiniMax 额度恢复后用国内区 key（`MINIMAX_CN_API_KEY`，模型 `deepseek-flash`）在保真环境下复跑：`recall=98.1%`（26/27）/ `precision=76.6%` / `exactRate=55.6%`。DeepSeek `deepseek-flash` 临时替代两轮为 `recall=98.1% / precision=76.9–81.8% / exactRate=51.9–59.3%`（仅供对照）。唯一漏调为多意图 `v-mul-01`（模型只调 `todo_create` 并追问提醒时间，符合工具描述「时间不明确先追问」但语料期望双工具），其余 `exact=✗` 多为 recall=100% 时附带合法只读辅助工具（`calendar_list` / `inventory_list` / `ledger_query` 等），与 spec §4.1.1 口径一致，属于真实模型差距/场景数据限制，非评测环境缺工具。
- **口径修订后复跑**（2026-12-18，MiniMax 国内区 `deepseek-flash`）：`cases=27 recall=98.1% precision=98.8% exactRate=92.6% strictExactRate=63.0%`（报告写 `.scratch/eval-tool-selection/run-2026-12-18T15-17-18-097Z/`）；`recall` 仍仅 `v-mul-01` 漏调。

## §7.4 P22-B 体验指标与采样判分 gate（2026-12-18）

- **体验指标**（`tests/eval/experience-metrics.ts`）：首响应（`firstResponseMs`，human-sim reporter 采集）/ turn 耗时 / 回复长度 / 迭代数 / 重复工具调用 / token 成本；`repeatedToolCalls` 优先统计 runtime `tool:<name>:duplicate`（同名同参重复，`countDuplicateToolCalls`），无 `duplicateToolCalls` 透传时回退旧口径 `countRepeatedToolCalls`（按工具名 `count-1`），同工具不同参数查询不再计重复；`harness.ts` 的 `InboundResult` 从 `meta.traces` 计算并透传 `duplicateToolCalls`；`eval-gate.ts` 以 `duplicateToolCalls ?? 0` 判 `maxRepeatedToolCalls`。`evaluateExperienceGate` 按可配置阈值判定，`summarizeExperience` 出 P50/P95。
- **共享采样**（`tests/eval/sampling.ts`）：supported `butler_tool` 用例按 group 分层抽样 + 全量 16 条表面变体；`eval:tool-selection` 与 `eval:gate` 共用同一口径。
- **合成 gate**（`tests/eval/gate.ts`）：`evaluateEvalGate` 合并工具选择（recall/precision/exactRate）与体验阈值，纯函数离线可测。
- **真实 LLM gate**：`pnpm eval:gate`（`scripts/acceptance/eval-gate.ts`）——分层抽样跑真实 LLM，采集工具判分 + 体验指标，报告写 `.scratch/eval-gate/<stamp>/report.{json,md}`；CLI 默认 advisory，`--strict` 有违例退出码 2；无 key 时 advisory 跳过（`--strict` 退出 1）；`--config <json>` 覆盖阈值。工作流 `.github/workflows/eval-gate.yml`（`EVAL_GATE_ENABLED` 驱动，默认 MiniMax 通道：`MINIMAX_CN_API_KEY` 或 `MINIMAX_API_KEY` + `deepseek-flash`；key 探测跳过空串）自 2026-12-19 连续 3 轮全绿后切 `--strict`（blocking，独立工作流不进 `release.yml` needs 链）；外部评测 `.github/workflows/eval.yml` 仍由 `AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY` 驱动。与 `eval:tool-selection` 共用逐样本隔离的 `createEvalAppEnvironment()` 评测环境（fixture 工作区 + MCP 只读 stub + 确定性邮箱 stub + 固定时钟 + 基线日历/待办/提醒/账本 + 独立临时 `memory.json`）。多轮体验指标按单轮口径聚合：`iterations` / `repeatedToolCalls` 取各轮最大值，`toolCallCount` 累加，避免把多轮迭代误算成重复调用违例；turn 耗时用 `performance.now()` 计算，不受评测固定时钟影响。
- **真实基线**（2026-12-18）：前次 MiniMax key 基线（27 条）`recall=87.7% / precision=75.6% / exactRate=55.6%`，advisory `FAIL`（三项阈值略低 + 4 条 `repeatedToolCalls > 1`）。MiniMax 额度恢复后用国内区 key（`MINIMAX_CN_API_KEY`，模型 `deepseek-flash`）在保真环境复跑（修复耗时后 6 轮）：仅 1 轮 **PASS**（`recall=100% / precision=83.6% / exactRate=70.4%`，27/27 全过），其余 5 轮 FAIL（`recall=90.7–98.1% / precision=76.9–79.0% / exactRate=55.6–59.3%`），违例集中在 precision/exact 低于阈值与 `repeatedToolCalls`（涉及 `#2`/`#5`/`#8`/`#14`/`#15`/`#17` 等，重复调用主要来自 `v-col-03` 等样本同工具多参数查询）；真实耗时 P50≈3.8–4.6s / P95≈14.9–23.3s。DeepSeek 临时替代两轮为 ① `recall=90.7% / precision=81.5% / exactRate=66.7%`（仅 `#15 repeatedToolCalls=2`）② `recall=94.4% / precision=77.2% / exactRate=55.6%`。按 spec §4.2.3 保持 advisory，不擅自放宽阈值；6 轮中仅 1 轮全绿，未形成连续 3 轮全绿，不切 blocking。
- **口径修订后复跑**（2026-12-18，MiniMax 国内区 `deepseek-flash`，`allowExtra` + duplicate 口径，单轮）：`recall=94.4% / precision=98.8% / exactRate=88.9% / strictExactRate=55.6%`，`verdict=PASS`（0 违例，`maxRepeatedToolCalls=0`；耗时 P50=4.1s / P95=17.6s）；`recall` 未满分来自 `v-typ-02`（0%）与 `v-mul-01`（50%）。单轮全绿不构成连续 3 轮全绿，gate 仍保持 advisory、阈值未放宽。
- **记忆接入后复跑**（2026-12-19，MiniMax 国内区 `deepseek-flash`，3 轮）：① `recall=98.1% / precision=94.4% / exactRate=85.2% / strictExactRate=51.9%`、PASS（P50=4.9s / P95=21.3s）；② `recall=90.7% / precision=98.8% / exactRate=85.2% / strictExactRate=55.6%`、PASS；③ `recall=89.5% / precision=96.9% / exactRate=77.8% / strictExactRate=51.9%`、FAIL（`tool recall=0.895 < 0.9`）。三轮 `maxRepeatedToolCalls=0`；未满分/波动集中在模型行为 `case-63`（漏 `todo_create`）、`v-typ-02`（漏 `todo_update`）、`v-mul-01`（漏 `create_reminder`）及第 3 轮的 `v-mul-03`（漏 `email_download`）；2/3 全绿，未达连续 3 轮全绿，当时保持 advisory。
- **历史工具收敛后复跑**（2026-12-19，连续 3 轮全绿）：MiniMax 国内区 `deepseek-flash`：① `recall=98.1% / precision=98.8% / exactRate=92.6% / strictExactRate=55.6%` PASS ② `recall=100.0% / precision=97.5% / exactRate=92.6% / strictExactRate=55.6%` PASS ③ `recall=94.4% / precision=98.8% / exactRate=88.9% / strictExactRate=51.9%` PASS；DeepSeek `deepseek-flash`（工作流同款环境）：① `recall=92.6% / precision=98.1% / exactRate=85.2% / strictExactRate=63.0%` PASS ② `recall=94.4% / precision=96.0% / exactRate=81.5% / strictExactRate=55.6%` PASS ③ `recall=98.1% / precision=98.8% / exactRate=92.6% / strictExactRate=63.0%` PASS。六轮均 0 违例、`maxRepeatedToolCalls=0`；据此工作流切 `--strict`（blocking），默认阈值未放宽。
- **契约测试**：`tests/eval/scenarios/26-experience-gate.test.ts`。
- **harness 透传**：`EvalMetrics` 新增 `inputTokens/outputTokens/totalTokens`（`runEvalScenario` 累计模型 `usage`）；`InboundResult` 新增 `iterations`。
- **human-sim reporter**：`results.json` 汇总新增 `judgePass`（语义评审通过率）。

## §7.5 P22-C 失败 → 回归闭环（2026-12-18）

- **草稿证据**（`packages/domain/src/observability/scenario-draft.ts`）：`buildScenarioDraft` 从 trace 机械提取 `toolTrajectory`（`name:status`，step `tool_*` + `capability` 事件）、`clusterKey`、`errorMessage`、`route`、`finalDecision`、`painPoints`（`tool-error` / `tool-retry` / `run-failed`），写入 `observed` 与 `note`；`renderDraftTest` 输出 `describe.skip` 骨架 + 可启用的证据断言。
- **聚类同口径**（`packages/domain/src/observability/local-trace.ts`）：新增纯函数 `failureClusterKey`（`<code> × <tool>`），`apps/api/src/observability/failure-clusters.ts` 的 `clusterKey` 委托它。
- **串联**：失败 turn → `/复盘` 取 turnId → `/转用例`（可附用户原话：`/转用例 <turnId> <原话>`）或 `pnpm trace:to-scenario --turn <id> [--input <原话> ...]` → 带证据断言与 clusterKey 的 skipped 草稿 → 人工补「应该发生什么」后启用；脚本不改期望、不自动放行。草稿 `input` 字段记录用户输入，供 P22-D 自动注入 human-sim。
- **测试**：`scripts/acceptance/trace-to-scenario.test.ts` 覆盖证据提取、证据断言输出与 `--input`；`apps/api/src/observability/failure-clusters.test.ts`、`apps/api/src/wechat/replay-commands.test.ts` 回归通过。

## §7.6 P22-D 自适应真人模拟器（2026-12-18）

- **语料驱动**（`scripts/acceptance/human-sim/lib/generated-scenarios.mjs` + `corpus-loader.mjs` + `scripts/acceptance/export-eval-corpus.ts`）：`node scripts/acceptance/human-sim/run.mjs --corpus` 从 P22-A 语料（supported `butler_tool` 且带 `tools`，56 条）与 16 条表面变体生成 human-sim 场景（`corpus-<id>` / `variant-<variantId>`），跑真实 LLM + judge；工具轨迹用 `tool-score.mjs`（与 `tests/eval/tool-selection.ts` 同口径，测试做一致性对比）断言 `recall=1`。
- **失败变体重试**（`lib/adaptive.mjs`）：生成场景工具轨迹 `recall<1` 或 judge `pass=false` 时，依据失败原因确定性生成同意图口语/错别字变体复测（`--seed` 控制）；变体同时复核工具轨迹（`-retry-tools`，同 `allowExtra` 口径）与语义评审，全通过记 `adaptive-retry` 归类「疑似偶发抖动」，仍失败写稳定缺陷描述符到 `<out>/regressions/`（`clusterKey = human-sim-stable-defect × <tool>`，evidence 同时记录首轮/重试工具轨迹），下次运行自动注入。
- **回归注入**（`lib/adaptive.mjs` `loadRegressionDescriptors`）：自动加载 `<out>/regressions/*.json` 与 `tests/acceptance/scenarios/drafts/*.json`（P22-C 草稿需带 `input`/`turns`，否则跳过并记日志），按 id 去重后转成场景（`reg-*`，不重试），无需手改 `scenarios/index.mjs`；`--regressions <dirs>` 可覆盖目录。
- **采样预算**：`--only <ids>` / `--sample <n>` / `--seed <s>`（或 `WFXM_HUMAN_SIM_SAMPLE/SEED/CORPUS`）；默认不启用语料生成，成本可预期；`results.json` 的 `adaptive` 记录 matched/sample/seed/corpus。
- **harness 采集**：隔离网关打开 `BUTLER_V5_TURN_TRACES=1`，`askUser` 从 `gateway.log` 提取 `[butler] <conversationId> traces=...`，回复对象新增 `traces/toolNames`；`ctx.saveRegression` 落盘回归描述符。
- **离线单测**：`scripts/acceptance/human-sim-adaptive.test.mjs`（判分口径一致、采样、trace 解析、变体重试、稳定缺陷落盘、回归注入、CLI 参数）。
- **真实基线**（2026-12-18，`--deploy-dir /home/ailearn/wfxm-zero-rc15 --corpus --sample 3 --seed 1`）：选中 `corpus-144/143/149`，`passed=10/11`；唯一失败为 `corpus-144-tools`（期望 `recall_durable_memory,session_search`，实际 `recall_history,remember,session_search`，recall=0.5），judge 通过故当时按设计未触发失败变体重试。随后 `--only corpus-144` 复跑 3 轮：`corpus-144-tools` 3/3 稳定漏 `recall_durable_memory`，judge 2 次 FAIL / 1 次 PASS（FAIL 轮触发变体重试，重试 judge 通过）；据此已将工具轨迹 recall 失败纳入失败变体重试触发，并在重试轮同时复核工具轨迹（`-retry-tools`）。
- **corpus-144 根因修复**（2026-12-19）：复查发现隔离网关 `BUTLER_V5_MEMORY_MODE=off` 会关闭长期记忆端口，`recall_durable_memory` 根本不在模型工具面（`eval-environment` 同样未接记忆）；并非模型漏调。已改为 `local`（记忆文件仍隔离在 runDir/`memory.json`），`eval-environment` 每样本独立临时 `memory.json` 启用本地记忆，语料 #144 增加 `allowExtra: ["recall_history"]`（合法只读历史工具）。修复后 `--only corpus-144` 复跑 3 轮：2 轮首轮 `tools`+`judge` 全过；1 轮首轮调 `recall_history` 漏 `session_search`、`judge` 通过，触发变体重试（typo）后 `retry-tools`+`retry-judge` 全过并归类偶发抖动，未写稳定缺陷；3/3 最终通过。
- **历史工具收敛**（2026-12-19）：`recall_history` 从 `buildButlerToolSpecs` 模型可见工具面移除，模型统一使用 `session_search`；`recall_history` 保留内部兼容分发（`BUTLER_READ_ONLY_TOOLS`），`SCHEDULE_SAFE_TOOL_NAMES` / `WECHAT_CORE_TOOL_NAMES` 补入 `session_search`。用新构建复跑 `corpus-144` 3 轮：3/3 首轮全过，工具轨迹稳定为 `recall_durable_memory,remember,session_search`，不再出现 `recall_history`。
- **其它验证**：临时回归描述符注入验证通过（`--only reg-injection-check` 5/5）；离线单测 15 条（adaptive）+ 1 条（隔离网关记忆配置）通过。

## §8 跨文件指针

| 需求 | 读这里 |
|------|--------|
| 功能清单 | [`FEATURES.md`](FEATURES.md) |
| API endpoint | [`API_ENDPOINTS.md`](API_ENDPOINTS.md) |
| env vars | [`ENV.md`](ENV.md) |
| 目标架构（§20 invariants 锚定源） | [`../DESIGN.md`](../DESIGN.md) |
| 当前实现与 L4 验收 | [`architecture/wfxm-agent-runtime.html`](architecture/wfxm-agent-runtime.html) |
| 工程治理 / gate | [`GOVERNANCE.md`](GOVERNANCE.md) |
| Agent 入口（含跑测约定） | [`../AGENTS.md`](../AGENTS.md) |

---

**End of TESTS.md** | 2026-11-18 v4 退役收敛 | **314 test files / 8 categories**（46 arch + 7 acceptance + 233 inline unit + 28 misc）
