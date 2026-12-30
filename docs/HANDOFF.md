# 会话交接（新对话先读本文）

> 更新：**2026-12-30** | 适用：WFXM / Butler v5 主线
> 用途：新对话没有历史聊天记录时，用本文在 5 分钟内恢复上下文。
> 配套：[`PROGRESS.md`](PROGRESS.md)（阶段台账）、[`FEATURES.md`](FEATURES.md)（能力清单）、
> [`ENV.md`](ENV.md)（环境变量）、[`testing/live-dialog-simulation.md`](testing/live-dialog-simulation.md)（实时对话隔离测试手册）。

## 0. 一句话现状

`main` 干净（最新合并见 `git log --oneline -1`，含 PR #49–#187 与依赖维护 #101/#103/#104：Vitest 5 / Vite 8 / ESLint 10 扁平配置迁移）。Phase 1–7 已完成；Phase 18–22 依次落地了任务/管家层的收口项与测试验证机制。**当前线上版本 `0.1.0-rc.67`**（`/home/ailearn/wfxm-zero-rc15/current -> versions/0.1.0-rc.67`，生产网关 3010 端口运行中；数据库已切为 SQLite `/home/ailearn/wfxm-zero-rc15/data/v5.sqlite`，运行时 Node v22.23.2；由 systemd user service `wfxm.service` 守护）。
**Phase 20（管家输入覆盖）**：P0 六个个人事务插件 + P1 提醒增强（`weekdays` / `monthly` / `yearly`）+ P1 本地记账/预算/订阅 +
P1 本地生日档案与库存过期记录 + P1 本地健康档案（`health_log` / `health_summary`，手工记录 + 本地汇总，不接外部运动设备）+ P1 条件触发本地子集（预算超支提醒 `alertOnOverspend`、固定间隔提醒 `repeat=interval` 与本地日历忙时顺延 `delayIfBusyMinutes`）+ P1 外部能力（Git 平台读取、天气/AQI MCP；网页检索 `web_search` 走内置无 key 浏览器检索；
邮件 `email_search` / `email_read` / `email_download` / `email_draft` / `email_send` 走内置 163/IMAP/SMTP 适配器，发送需用户显式回复「确认发送」）已落地，
语料基线 **supported=128 / planned=22**（场景 23 锚定）。
P1 剩余外部数据类中，地图/POI/交通按产品决策暂缓。
条件触发仅剩依赖天气/邮件/位置事件流的用例（30/34/36/68）在暂缓清单。

**Phase 21（任务层输入覆盖与边界收口，P21-A/B/C 已落地）**：P12 设计 vs 实现的 4 项差距已全部收敛——`lastTrace`（≤40 条，`task_log` 优先 trace）、`tests` 报告字段（完成通知带测试摘要）、子代理每父任务 ≤3（超额抛「已达上限」）、`cancel` 对齐 P12 D2（`runner.cancel()` 回 `idle`、保留转录、`lastTurn=cancelled`、`outcome=dropped`、可 `/continue`/`/retry`；`close` 仍为管理性删除）。任务层输入覆盖基线：语料 `tests/eval/corpus/task-layer-cases.ts` 44 条（5 组 / 5 触发 / 8 工具）+ 契约测试场景 24（`planned=0`）。2026-12-17 一次性真实链路冒烟：修复任务层 `pi-model.ts` baseUrl 缺 `/v1`（404）与 `scripts/chat.ts --real` 工作区注入时机后，`pnpm verify:butler:real` 3 场景 / 9 轮通过，`pnpm test:e2e:real` 2/2 通过（测试已适配任务层委派 + 轮询审批/完成；非门禁）。真实 LLM 开发任务基准已记入 `docs/TODO_DEFERRED.md` §5.2 延后。2026-12-17 单仓库功能验证（不接 agent-rag 外部共享记忆）：`verify:static`、`verify:integration`、`verify:butler`、eval、`verify:package`、`test:deploy:contract`、本地 `ci-smoke-regression.sh` 及真实链路均通过；全量 `verify:unit` 在本机高并发下有超时 flake，失败文件逐文件复跑全绿；修复 `deploy-ops.test.ts` 宿主配置泄漏（`HOME/XDG_CONFIG_HOME` 隔离）。2026-12-17 任务层追加收口（审批软暂停提示、`approve` 并发准入核对与测试、gateway `/api/v1` 路径测试）已提交至分支 `fix/task-layer-verification-hardening`（PR #69，已合并）。Owner 2026-12-17 决策：P20 剩余 22 条 planned、P2 其余外部副作用、Phase 8 共享记忆生产对接、Phase 15 三项均先不做（见 `docs/TODO_DEFERRED.md` §5.3）。

**Phase 22（全方位测试验证机制，P22-A/B/C/D 已落地，PR #80–#93）**：P22-A 工具选择判分（`tests/eval/tool-selection.ts`）+ 16 条表面变体 + `pnpm eval:tool-selection`；P22-B 体验指标 + 共享采样 + `tests/eval/gate.ts` + `pnpm eval:gate` + `.github/workflows/eval-gate.yml`；P22-C 失败→回归闭环证据断言草稿（`trace-to-scenario` + `/复盘` → `/转用例`）；P22-D 自适应真人模拟器（`--corpus` 语料驱动、失败变体重试、回归注入）。评测环境保真（PR #85–#87）：每样本独立环境，fixture 工作区（README/package.json）+ MCP 只读 stub（`open_meteo`/`github`）+ 确定性邮件 stub + 固定时钟 `2026-12-17T02:00:00Z`（周四 10:00 Asia/Shanghai）+ 基线日历/待办/提醒/账本；`eval-gate` 多轮体验指标取单轮最大值、耗时用 `performance.now()`。收敛（PR #90–#93）：判分口径 `allowExtra` + duplicate + human-sim 工具轨迹失败触发变体重试；评测环境与 human-sim 网关接回本地记忆（`BUTLER_V5_MEMORY_MODE=local` + 每样本独立 `memory.json`）；模型可见工具面隐藏 `recall_history` 统一用 `session_search`；`eval-gate` 连续 3 轮 MiniMax + 3 轮 DeepSeek 全绿（0 违例、`maxRepeatedToolCalls=0`）后切 `pnpm eval:gate -- --strict`（blocking），默认阈值未放宽；工作流改用独立仓库变量 `EVAL_GATE_ENABLED=true` 门控，默认 MiniMax 通道（`MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY`，模型 `deepseek-flash`），每周一 UTC 03:00 定时 + 手动触发；外部 `eval.yml` 保持 `AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY`（暂未启用）。

**实时对话驱动开发闭环（2026-12-19 → 2026-12-25，PR #94–#137，rc.33–rc.47）**：用模拟主人的方式在隔离环境（`scripts/acceptance/live-dialog/`）与 WFXM 对话，真实开发灵文项目（LingWen worktree，分支 `wfxm-lab-20261221`，最新 `084f286a`，已推 `origin/wfxm-lab-20261221`，481/481 通过；含筛选族、MD 导出包、编辑器预览、FTS5、上下文置顶/排除、注入预算、本书 FTS 召回、超预算自动裁块、全书/卷滚动摘要与全书·本卷 LLM 浓缩缓存、结构化记忆块、浓缩缓存过期提示、时间线注入、卷实体表与卷简介编辑），发现并修复：审批预览默认开启与只读提示/重复完成通知（#105）、中文计划句与继续任务反馈/审批误判/完成通知格式（#107）、继续/重试任务后台通知与任务诊断（#112）、大文件 read 分页/edit 小片段与 16MB 硬上限/预算提醒/补丁审批预览（#114）、上下文压缩保留原始任务目标与用户补充要求（#116）、文件名含 `-delete` 误触发 bash 审批（#118）、同文件多处修改合并为一次 `edit` 原子替换（#121）、压缩摘要合并重复审批续跑句（#123）、未配白名单工具计数/idle 状态文案/单轮限次提示（#124）、`/详情` 长文分条下发与边界感知截断（#126）、legacy 入站响应分段拼接入行修复表格粘连（#128）、默认任务上下文预算由 48_000 提升至 96_000（#132）、detached 模式下确认审批改为后台异步续跑消除长任务 HTTP 超时丢通知（#136）。已逐项发版部署到 rc.47，并在隔离环境复测通过。实时对话手册与踩坑记录见 [`testing/live-dialog-simulation.md`](testing/live-dialog-simulation.md)。

**Personal agent 记忆 v1 + Phase S（2026-12-25，PR #146 已 squash 合并 `dabead9d`）**：M1–M8 与嵌入式 SQLite 地基已合入 main。决策 SSOT：[`plans/decisions/v5-personal-agent-memory-storage-2026-12.md`](plans/decisions/v5-personal-agent-memory-storage-2026-12.md)（状态 **Implemented**，§13.2 **Owner 终局签字**已完成 2026-12-28：严格 `eval:gate` 连续 3 轮 0 违例）。验收：`pnpm memory:v1-signoff`（vitest 记忆包 + `wfxm doctor`）；严格 eval 需 key：`pnpm memory:v1-signoff -- --require-eval`。签名检查表：[`plans/decisions/v5-memory-v1-signoff-checklist-2026-12.md`](plans/decisions/v5-memory-v1-signoff-checklist-2026-12.md)。关键 env：`BUTLER_V5_MEMORY_MODE=embedded`（有 store）、`BUTLER_V5_DURABLE_MEMORY`（`wfxm init` 默认写 `runtime.env=1`）、`BUTLER_V5_MEMORY_LLM_INTAKE`（结构化会话 proposal；`wfxm init` 默认写 1，裸进程代码默认 0）、`BUTLER_V5_MEMORY_CONSOLIDATION*` / `_PROFILE`、Phase S：`wfxm migrate-pglite-to-sqlite`。PK 切项目会按项目触发一次 watch tick。agent-rag 暂不接入（2026-12-28 Owner 决策，embedded 模式 A 为唯一语义主脑）。

## 1. 新对话先读顺序

1. 本文；
2. [`PROGRESS.md`](PROGRESS.md) 的 Phase 22 小节（背景见 Phase 20/21）；
3. [`plans/active/phase22-verification-mechanisms-2026-12-18/spec.md`](plans/active/phase22-verification-mechanisms-2026-12-18/spec.md)
   （§10 实施进展与真实基线；需要管家/任务层细节再读 Phase 20/21 spec）；
4. 需要改代码时再读 [`../AGENTS.md`](../AGENTS.md) 与对应 spec。

## 2. 运行态（本机开发，2026-12-30 核对）

| 组件 | 状态 | 检查方式 |
|------|------|----------|
| 仓库 | `/home/ailearn/projects/WFXM`；`main` 与 `origin/main` 同步 | `git log --oneline -5` |
| 生产部署（本机） | `/home/ailearn/wfxm-zero-rc15/current -> versions/0.1.0-rc.67`；网关运行在 3010/3011，由 systemd user service `wfxm.service` 守护（`Restart=always` / `RestartSec=10` / `WantedBy=default.target`，`Linger=yes`，单元文件 `~/.config/systemd/user/wfxm.service`，日志 `data/butler.log`；管理命令 `systemctl --user status/restart/stop wfxm`）；`config.yaml` 已切 `database: sqlite` / `sqlitePath: ~/wfxm-zero-rc15/data/v5.sqlite`，数据文件 `data/v5.sqlite`（权限 600）；运行 Node `v22.23.2`（nvm default 已切）；`runtime.env` 已启用 `BUTLER_V5_BUTLER_SESSION_STORE=drizzle` / `BUTLER_V5_MEMORY_MODE=embedded` / `BUTLER_V5_DURABLE_MEMORY=1` / `BUTLER_V5_MEMORY_LLM_INTAKE=1`；`model.plan/exec=minimax/deepseek-flash`（2026-12-30 owner 确认默认全部使用 minimax key；历史曾因 MiniMax Token Plan 429 临时切 deepseek 官方 key，现已切回），`vision/image` 保留 minimax；配置回滚备份：`/home/ailearn/backup-wfxm-config-pre-minimax-20261230.yaml`；版本回滚备份：`/home/ailearn/backup-wfxm-zero-rc15-pre-rc67-20261230.tgz`（+ `.sha256`）、`/home/ailearn/backup-wfxm-zero-rc15-pre-rc66-20261230.tgz`（+ `.sha256`）、`/home/ailearn/backup-wfxm-zero-rc15-pre-rc65-20261230.tgz`（+ `.sha256`）、`/home/ailearn/backup-wfxm-zero-rc15-pre-rc64-20261230.tgz`（+ `.sha256`）、`/home/ailearn/backup-wfxm-zero-rc15-pre-rc61-20261229.tgz` 及 D1 历史备份 `backup-butler-home-20260825.tgz` / `backup-butler-v4-memory-20260825.tgz`；旧 `data/pglite`、`data/memory/memory.json` 与过期 rc.56–rc.60/旧单次 SQLite 快照均已清理（2026-12-29）；`durable_memories` 0 candidates / 42 rejected（2026-12-29 旧 legacy 候选均为测试/摘要/动态配置噪音，经 owner API 批量清理；真实微信实测新增 1 条 `0a26d0b6` 最终 rejected）均在 owner subject `o9cq805eXvV1P4FmXkllg1UfzrBs@im.wechat`；2026-12-29 SQLite 备份/恢复隔离演练通过（`backup` manifest kind=sqlite、恢复 sha256 一致、`PRAGMA integrity_check` ok、行数一致，运行中备份被拒绝），检查清单见 [`deployment/SELF-HOSTING.md` §6.5](deployment/SELF-HOSTING.md#65-sqlite-切换后生产检查清单phase-s) | `curl -s http://127.0.0.1:3010/health`；**不要停止生产网关** |
| 隔离实时对话环境 | 按需启动 `node scripts/acceptance/live-dialog/lab.mjs --deploy-dir /home/ailearn/wfxm-zero-rc15 --out .scratch/live-dialog --project LingWen1,灵文1号=/tmp/lingwen-wfxm-lab:灵文:docs/STATUS.md`（3360/3361/9960，测试后停 lab 并清理 `.scratch/live-dialog`）；记忆 v1 自动验收：`pnpm test:memory-dialog -- --deploy-dir /home/ailearn/wfxm-zero-rc15` | `curl -s http://127.0.0.1:3360/health` |
| 灵文 lab worktree | `/tmp/lingwen-wfxm-lab` 分支 `wfxm-lab-20261221`，HEAD `084f286a`（`origin/wfxm-lab-20261221`，含筛选族、MD 导出包、编辑器预览、FTS5、上下文工程全套、结构化记忆、rollup 过期 UX、时间线注入、卷实体表与卷简介等；`pnpm typecheck` 通过、`pnpm test` 481/481），worktree 干净并与远端同步；原仓 `/home/ailearn/projects/LingWen` 的 `WFXM` 分支（`b87bc549`）未改动 | `cd /tmp/lingwen-wfxm-lab && git status --short && pnpm test` |
| 微信网关 | 生产 3010 已运行 rc.67（SQLite + 记忆 v1 配置）；由 `systemctl --user status/restart wfxm` 守护；手动排障可用 `/home/ailearn/wfxm-zero-rc15/bin/butler start/stop/status`（`--daemon` 仅用于非 systemd 场景） | `curl -s http://127.0.0.1:3010/health` |
| CI | GitHub Actions 7 个 job（static/unit/integration/package/smoke/deploy/docker） | `gh pr checks <n> --watch` |

## 3. 关键提交（主仓库）

### 3.1 Personal agent 记忆 v1（2026-12-25，待 PR）

| 提交 | 内容 |
|------|------|
| `a4d63fb7` | docs：记忆 v1 决策、签字检查表、ENV/ROADMAP |
| `b3f93b8e` | cli：PGlite→SQLite、`memory:v1-signoff`、init `DURABLE_MEMORY=1` |
| `8e96a0bd` | api/runtime：embedded 接线、sweepers、LLM intake、orchestrator |
| `2577dbc5` | persistence/domain：Phase S SQLite、迁移、M5–M8 domain |

### 3.2 近期 P20–P22（已合入 main）

| 提交 | 内容 |
|------|------|
| `57479538` | 发版 0.1.0-rc.47（PR #137） |
| `c8443499` | detached 模式下确认审批改为后台异步续跑，消除长任务 HTTP 超时丢通知（PR #136） |
| `27a963f6` | 发版 0.1.0-rc.46（PR #133） |
| `b858bf0b` | 默认任务上下文预算由 48_000 提升至 96_000 字符（PR #132） |
| `02090662` | 发版 0.1.0-rc.45（PR #129） |
| `8117959f` | 修复 legacy 入站响应分段拼接吞换行（`/详情` 表格行粘连）（PR #128） |
| `c09c0c24` | 发版 0.1.0-rc.44（PR #127） |
| `fb9df1f0` | 长回复分条下发、边界感知截断、分段拼接不再吞换行（PR #126） |
| `3a20078e` | 发版 0.1.0-rc.43（PR #125） |
| `2f679a20` | 修复未配白名单显示「0 核心」、细化 idle 状态文案、澄清单轮限 1 次提示（PR #124） |
| `72b8c185` | 压缩摘要合并重复审批续跑句并防御空消息内容（PR #123） |
| `1f5ef482` | 发版 0.1.0-rc.42（PR #122） |
| `92861435` | 支持 `edit` 多处原子替换以减少同文件零碎审批（PR #121） |
| `f5de49a8` | 文档：同步 rc.41 交接状态与实时对话测试经验（PR #120） |
| `5d937764` | 发版 0.1.0-rc.41（PR #119） |
| `0740e2ca` | 修复审批误判：文件名含 `-delete` 不再触发 bash 审批（PR #118） |
| `6d3083d1` | 发版 0.1.0-rc.40（PR #117） |
| `64741cfb` | 任务层上下文压缩保留原始任务目标/用户补充要求/先前摘要，摘要容量 4000（PR #116） |
| `c5d6609e` | 发版 0.1.0-rc.39（PR #115） |
| `1aaa2a42` | 大文件 read 分页、edit 小片段、16MB 硬上限、预算提醒、补丁审批预览（PR #114） |
| `abb48e74` | 继续/重试任务接入后台通知并增强任务诊断（PR #112） |
| `a0735543` | 实时对话模拟测试手册与可复用驱动脚本（PR #111） |
| `501fa158` | 修正任务失败原因与后台任务回执（PR #109） |
| `9475fdf7` | 修复中文计划句、继续任务反馈、审批误判与完成通知格式（PR #107） |
| `1cd89c54` | 审批预览默认开启并修正只读模式提示与重复完成通知（PR #105） |
| `791b3493` | 修复 human-sim 场景日期与断言设计（PR #102） |
| `6d9fdd89` | 通用 MCP 配置与 `/mcp` 对话命令（PR #100） |
| `39324c7e` | 补齐能力中心测试与部署冒烟门禁（PR #99） |
| `7c43b0e0` | 移除 Todoist MCP 示例并补充真实 LLM 定时验证（PR #98） |
| `42051459` | human-sim 月度非阻塞子集工作流（PR #97） |
| `3f280b4a` | 补齐外部能力本地 stub smoke（PR #96） |
| `e28b51e6` | 补齐任务层审批整链与重启恢复验收（PR #95） |
| `834327f5` | 依赖维护：GitHub Actions 版本升级（PR #34） |
| `2607aab9` | eval-gate 默认 MiniMax 通道并拆分独立开关 `EVAL_GATE_ENABLED`（PR #93） |
| `30828407` | P22 收敛：隐藏 `recall_history`，eval-gate 升级 blocking（PR #92） |
| `112d2109` | P22 修复：评测环境/human-sim 接入本地记忆，闭合 corpus-144（PR #91） |
| `3c329c06` | P22 判分口径校准（`allowExtra` / duplicate / 工具轨迹重试）（PR #90） |
| `dcefadce` | 文档：收尾 Phase 22 进度台账、deferred 与交接文档（PR #89） |
| `476dfc9f` | P22 文档：回填 MiniMax 恢复后六轮 gate 基线（PR #88） |
| `f1e47f75` | P22 修复：`eval-gate` 耗时改用 `performance.now()` + MiniMax 恢复基线（PR #87） |
| `6a04eb70` | P22 评测环境数据保真：邮件 stub/固定时钟/基线数据/逐样本隔离（PR #86） |
| `3f899d0a` | P22 评测环境保真与真实基线收尾（PR #85） |
| `fa531bed` | P22 验收 harness：human-sim trace 解析与业务 stores 补齐（PR #84） |
| `98fedb0d` | P22-D 自适应真人模拟器（PR #83） |
| `4d4d4071` | P22-C 失败→回归闭环与证据断言草稿（PR #82） |
| `e7bf0519` | P22-B 体验指标、采样判分与 advisory gate（PR #81） |
| `4d9fd9c4` | P22-A 工具选择判分、表面变体与真实 LLM 轨迹评测（PR #80） |
| `36bc8218` | P20 P1：本地健康档案（`health_log` / `health_summary` 手工记录与本地汇总）（PR #59） |
| `ad013506` | P20 配置：邮箱配置向导（`wfxm mail setup/show`）（PR #58） |
| `cf5c3a41` | P20 P2：邮件确认发送（email_send 预览 + 确认）（PR #57） |
| `d7e4dbd9` | P20 P1：邮件附件下载落盘（email_download）（PR #56） |
| `553a9efe` | P20 清理：移除已落地 `inventory` / `birthday_store` 计划项并同步交接文档（PR #55） |
| `4b9954af` | P20 P1：邮件只读与草稿（163/IMAP）（PR #54） |
| `6262a8bd` | P20 P1：本地生日档案与库存过期记录（PR #53） |
| `c47455dd` | P20 P1：网页检索改为无 key 浏览器检索（PR #52） |
| `95651c17` | P20 P1：天气/AQI 走 Open-Meteo MCP（PR #50） |
| `838dd51e` | P20 P1：Git 平台读取走 MCP（PR #49） |
| `329f32b3` | P20 P1：本地记账 / 预算 / 订阅（PR #46） |
| `8e5eeee2` | P20 P1：提醒支持工作日与每月重复（PR #45） |
| `0260f34d` | P20 P0：管家个人事务插件与能力缺口信封（PR #44） |

## 4. 能力开关（默认开启，`=0` 关闭）

| 能力 | 变量 | 默认 |
|------|------|------|
| 自然语言提醒 | `BUTLER_V5_REMINDERS_ENABLED` | 开启（`0` 关闭） |
| 审批前预览 | `BUTLER_V5_APPROVAL_PREVIEW` | 开启（`0` 关闭） |
| 每周周报 | `BUTLER_V5_WEEKLY_DIGEST_ENABLED` | `0` |
| 周报接收人 | `BUTLER_V5_WEEKLY_DIGEST_TO` | 空 |
| MCP 只读外部能力 | `BUTLER_V5_MCP_ENABLED=1` + `BUTLER_V5_MCP_MANIFEST_PATH=config/mcp-manifest.json` + `BUTLER_V5_MCP_READONLY_TOOLS` | 关闭（需显式配置 manifest、只读工具与渠道 allowlist） |

关闭时对应工具 / worker / 命令不注册，已有数据保留。

## 5. 重要文件地图（Phase 20–22）

| 主题 | 文件 |
|------|------|
| 管家工具描述符（权限/副作用/预算/超时） | `packages/runtime/src/butler/tool-descriptor.ts` |
| 能力缺口信封与未接入目录 | `packages/runtime/src/butler/capability-gap.ts` |
| MCP 只读能力桥（Git / 天气） | `apps/api/src/butler/mcp-capability-tools.ts`、`config/mcp-manifest.example.json`、`config/wechat-tool-allowlist.example.json` |
| 无 key 网页检索（`web_search`） | `packages/runtime/src/web/web-search.ts`、`web-tools.ts`、`apps/api/src/butler/web-search-tools.ts`、`extra-tools.ts` |
| 个人待办 | `migrations/0027_todos.sql`、`packages/persistence/src/todo-store.ts`、`apps/api/src/butler/todo-tools.ts` |
| 本地日程 | `migrations/0028_calendar_events.sql`、`calendar-store.ts`、`butler/calendar-tools.ts` |
| 提醒（含 weekdays/monthly/yearly/interval） | `migrations/0029_reminder_day_of_month.sql`、`0031_reminder_yearly.sql`、`reminder-store.ts`、`butler/reminder-tools.ts`、`reminder-time.ts`、`reminder-worker.ts` |
| 记账 / 预算 / 订阅（含超支提醒） | `migrations/0030_ledger.sql`、`0035_budget_alert.sql`、`ledger-store.ts`、`butler/ledger-tools.ts` |
| 生日档案 / 库存过期 | `migrations/0032_birthday_inventory.sql`、`birthday-store.ts`、`inventory-store.ts`、`butler/birthday-tools.ts`、`butler/inventory-tools.ts` |
| 健康档案（手工记录 + 本地汇总） | `migrations/0033_health.sql`、`health-store.ts`、`butler/health-tools.ts`（`health_log` / `health_summary`，不接外部运动设备） |
| 邮件（163 / IMAP/SMTP，只读 + 草稿 + 附件下载 + 确认发送） | `apps/api/src/butler/mail/mail-query.py`、`mail-config.ts`、`mail-query.ts`、`mail-tools.ts`、`mail-send.ts`、`packages/runtime/src/butler/tool-descriptor-mail.ts`；配置 `config.yaml` `mail`（含可选 `smtpHost/smtpPort/smtpSecure`）+ `credentials.yaml` `mail.password`，推荐终端运行 `wfxm mail setup`（`cli/src/mail-setup.ts`，授权码不回显输入；`wfxm mail show` 脱敏查看；`/config` 显示配置状态）；附件默认落在 `<attachments>/mail`（可用 `BUTLER_V5_MAIL_DOWNLOAD_DIR` 覆盖）；发送由 `email_send` 暂存预览，用户回复「确认发送」后 hook 调 SMTP |
| 工具注入 | `apps/api/src/butler/extra-tools.ts`（`wiring.*Store` 判空 → `descriptors.get` → `stringifyOutput`） |
| Store 接线 | `apps/api/src/bootstrap/wiring.ts`、`bootstrap-wiring.ts` |
| 输入语料与覆盖基线 | `tests/eval/corpus/butler-input-cases.ts`、`tests/eval/scenarios/23-input-coverage.test.ts` |
| 任务层输入语料与覆盖基线 | `tests/eval/corpus/task-layer-cases.ts`、`tests/eval/scenarios/24-task-layer-coverage.test.ts` |
| 任务层会话/适配器/取消/子代理 | `packages/runtime/src/execution/pi-task-runner.ts`、`packages/runtime/src/butler/pi-task-adapter.ts`、`packages/ports/src/core/{pi-task-session.ts,butler-task.ts}` |
| 任务层上下文压缩（历史摘要） | `packages/runtime/src/execution/task-context.ts`（固定保留原始任务目标/用户补充要求/先前摘要，摘要容量 4000）、`task-context.test.ts` |
| 任务层只读/编辑工具与大文件处理 | `packages/runtime/src/execution/pi-native-tools.ts`（read 分页/16MB 硬上限、edit 小片段与多处原子替换 `edits[]`）、`pi-task-prompt.ts`（分段读/小片段 edit/汇报核对/历史摘要目标优先级）、`pi-task-runner.ts`（预算提醒剩余 ≤25% 封顶 8 次） |
| 出站呈现与长回复分条 | `packages/runtime/src/butler/presentation.ts`（`truncateForReply` 边界感知截断：行边界优先、避代理对、总长不超上限）、`presentation-pipeline.ts`、`apps/api/src/wechat/ilink-poller.ts`（按 1800 字分条下发）、`apps/api/src/http/routes/butler.ts`（legacy 响应与非 legacy 均为 `parts.join("\n")`） |
| 审批策略与预览 | `packages/runtime/src/execution/pi-approval-policy.ts`（`-delete` 仅匹配独立参数）、`packages/runtime/src/butler/approval-preview.ts`（临时补丁标注与目标解析） |
| 实时对话隔离测试 | `scripts/acceptance/live-dialog/{lab,say}.mjs`、`scripts/acceptance/human-sim/lib/`、`docs/testing/live-dialog-simulation.md` |
| 冻结文件 | `packages/runtime/src/butler/butler-runtime.ts`（基线 1912 行，非必要不改） |
| P22 评测环境（工作区/MCP stub/邮件 stub/固定时钟/基线数据） | `scripts/acceptance/eval-environment.ts`、`scripts/acceptance/eval-environment.test.ts` |
| P22 真实 LLM runner | `scripts/acceptance/eval-tool-selection.ts`、`scripts/acceptance/eval-gate.ts`（`pnpm eval:tool-selection` / `pnpm eval:gate`，默认 MiniMax 国内区 `deepseek-flash`；CI 工作流 `.github/workflows/eval-gate.yml` 由 `EVAL_GATE_ENABLED=true` 门控，每周一 UTC 03:00 + 手动触发，`--strict` blocking） |
| P22 判分/指标/gate 纯函数 | `tests/eval/tool-selection.ts`、`tests/eval/experience-metrics.ts`、`tests/eval/gate.ts`、`tests/eval/sampling.ts` |
| P22 失败闭环与自适应模拟 | `scripts/acceptance/trace-to-scenario.ts`、`scripts/acceptance/human-sim/lib/{adaptive,generated-scenarios,corpus-loader,tool-score}.mjs` |
| Personal agent 记忆 v1 | 决策：`docs/plans/decisions/v5-personal-agent-memory-storage-2026-12.md`；签字：`docs/plans/decisions/v5-memory-v1-signoff-checklist-2026-12.md`；domain：`packages/domain/src/knowledge/memory-*.ts`、`profile-slot-extraction.ts`、`retrieval-orchestrator.ts`；persistence：`packages/persistence/src/sqlite/*`、`session-search-*`；api：`apps/api/src/memory/*`、`owner-routes/memories.ts`；cli：`cli/src/deploy-ops.ts`（migrate）；验收：`scripts/acceptance/memory-v1-signoff.ts` |

## 6. 未完成 / 下一步

> **2026-12-30 生产守护与依赖发布**：生产网关曾于下午异常停止（`/health` 拒绝连接、`butler.pid` 残留、日志停在 `15:46` 且无 ERROR/FATAL），按只读巡检确认后通过 `butler start --daemon` 恢复；随后迁移为 systemd user service `wfxm.service`（`systemctl --user enable --now wfxm`，`Restart=always`、`RestartSec=10`），实测 kill -9 后 11s 自动重启并通过 `/health`。同日完成依赖维护 #101/#103/#104 并发布 `0.1.0-rc.65` 到生产（升级前备份 `backup-wfxm-zero-rc15-pre-rc65-20261230.tgz`）；新增 `wfxm-logrotate.timer`（每日 03:30，`data/butler.log` 10M / 7 份 / copytruncate），并按 owner 决策移除 Firecrawl（需用户配置 `FIRECRAWL_API_KEY`，不采用；保留内置无 key `web_search` / `web_fetch`），随后以 `0.1.0-rc.66` 发布到生产（升级前备份 `backup-wfxm-zero-rc15-pre-rc66-20261230.tgz`），再以 `0.1.0-rc.67` 发布 Vitest `.mts` 配置清理与管家提示词/dev-dialog 稳定性修复（PR #186/#187；升级前备份 `backup-wfxm-zero-rc15-pre-rc67-20261230.tgz`）。2026-12-30 在 rc.67 上以 minimax/deepseek-flash 复验通过：dev-dialog 30 轮/11 项（avg 5030ms、p95 11514ms），long-dialog --scenario mixed 100 轮/33 项（avg 4174ms、p95 10617ms；窗口 userTurns=12、摘要 2000 字、confirmed=2），生产 PID 未变且隔离端口/产物已清理。后续排障优先查 `systemctl --user status wfxm`、`journalctl --user -u wfxm` 与 `data/butler.log`，不要再用随会话退出的临时后台进程跑生产。
>
> **Owner 决策（2026-12-17）**：以下方向都先不做，不主动排期；仅在 owner 明确解冻（Phase 15 需单独批准）后另开批次。P22 验证机制已落地并升级为 blocking（见第 7 条与 `TODO_DEFERRED.md` §5.4）。
> 详细清单见 [`TODO_DEFERRED.md`](TODO_DEFERRED.md) §5.3。

1. **P1 剩余外部能力（先不做）**：地图/POI/交通暂缓（不引入需 key 配置）；邮件只读 + 草稿 + 附件下载 + 确认发送已落地（163 / IMAP/SMTP：`email_search` / `email_read` / `email_download` / `email_draft` / `email_send`，发送需用户显式回复「确认发送」，需 `python3` 与 163 授权码）。
   已落地：Git 平台读取、天气/AQI（Open-Meteo MCP）、网页检索（`web_search` 内置 Playwright/Chromium 无 key 浏览器检索，不依赖搜索 API key；旧 Tavily key 与 Firecrawl 映射已移除，Firecrawl 本身亦已整体移除）、邮件只读 + 草稿 + 附件下载 + 确认发送。
   下一步（**先不做**）：P2 其余外部副作用（`im_send` / `booking` / `payments` / `smart_home` 等），解冻后一律沿用「草稿 + 参数回显 + 显式确认」。
2. **暂缓 / 先不做**：条件触发仅剩依赖天气/邮件/位置事件流的用例（「下雨改室内」「邮件提到合同」「到家前开空调」等，30/34/36/68）；本地可判定的预算超支提醒、固定间隔提醒与会议中顺延提醒已落地。健康档案为本地手工记录 + 本地汇总，不接外部运动设备。
3. **P2 外部副作用（先不做）**：发信 / 发消息 / 预订 / 支付 / 智能家居，解冻后一律「草稿 + 参数回显 + 显式确认」；部分超出当前授权范围。
4. **Phase 8 共享记忆生产对接（暂不接入，2026-12-28 Owner 决策）**：单仓库验证已完成；本项目暂不接入 agent-rag（`http → durable → off` 降级链继续搁置），记忆 v1 采用 embedded 模式 A 为唯一语义主脑，如需重新评估再单独立项。
5. **Phase 15 三项（先不做）**：代码插件执行 / 策略编辑 UI / 远程 registry，需 owner 单独批准并完成安全评审（见 `TODO_DEFERRED.md` §5.1）。
6. 每个插件落地后（若未来解冻）：从 `PLUGIN_GAPS` 与 `PLANNED_CAPABILITIES` 移除对应项，摘掉语料 `gaps`，
   补运行时测试，并更新场景 23 的 supported/planned 锚点。
7. **Personal agent 记忆 v1（PR #146 已合并 `dabead9d`，Owner 签字 2026-12-28）**：CI 与 `memory:v1-signoff -- --require-eval`（3 轮 strict `eval:gate` 全绿）已通过；后续项已完成：`wfxm init` 默认写 `BUTLER_V5_MEMORY_LLM_INTAKE=1`、PK 切项目触发该项目 watch tick。**生产切 SQLite 已完成（2026-12-29）**：停服备份 → 升级 rc.49/rc.50 → PGlite→SQLite 迁移 87 行（`data/v5.sqlite`，`--write-config`）→ `drizzle` session store → rc.51 上线；同步修复发布包 001/002 SQLite 迁移文件缺失、SQLite `db.execute` 兼容、运行时 SQL 方言（`cast`/日期/JSON），doctor 与 observability heartbeat 全部恢复。**记忆管线收口（2026-12-29，rc.52–rc.55）**：统一 durable memory owner subject 到配置的 owner（`BUTLER_V5_OWNER_ID` > `wechat.ownerId` > `owner`），修复 Loop/微信命令/工具召回/session snapshot/doctor/legacy 导入与 Owner HTTP/CLI 默认 subject 的分裂；`recall_document` 保持原 `owner` subject 与 documents 存储一致；生产 `runtime.env` 启用 `BUTLER_V5_MEMORY_MODE=embedded`、`BUTLER_V5_DURABLE_MEMORY=1`、`BUTLER_V5_MEMORY_LLM_INTAKE=1`；旧 `memory.json` 40 条以 `--project wechat` 重导入为唯一 owner subject（provenance 带 `project:wechat`，微信 `/记忆候选` 与 `/记忆` 可见），合计 41 candidates；doctor 显示 `candidates_pending=41`、`oldest_candidate_age_days=14`，启动日志 `owner=o9cq805eXvV1P4FmXkllg1UfzrBs@im.wechat`。rc.55 补齐 session-intake 摘要候选的项目作用域（携带 session.projectId → `project:wechat`）并把指定编号确认的候选查找扩展到 1000 条。2026-12-29 使用隔离 mock iLink lab（复制生产 SQLite 快照）完成人工模拟验证：`记忆候选` 展示旧候选、`确认记忆` 按编号确认旧候选、`帮我记住…` 生成候选、`确认记忆` 确认新候选、`记忆` 展示已确认；自然追问“以后周报我要怎么发来着？”命中已确认记忆（trace `memory:recall:1`，回复“以后周报用表格发，别写长篇。”）。验证期间 MiniMax Token Plan 返回 429，隔离 lab 最终改用 deepseek 配置完成任务；随后按 Owner 指示将生产 `model.plan` / `model.exec` 切换为 `deepseek/deepseek-flash`（deepseek 官方 key，已探测返回 200；`intake` 跟随 plan），`vision` / `image` 暂保留 minimax。**2026-12-29 生产配置复验**：再次用生产配置（rc.55 + deepseek/deepseek-flash）在隔离 mock iLink lab 完整通过 `记忆候选 → 确认记忆 859751a5 → 记忆 → 帮我记住… → 确认记忆 → 记忆 → 自然追问召回`，并验证未确认候选不会被当成已确认记忆；隔离库最终 45 candidates / 2 confirmed（全部 owner subject、全部 `project:wechat`，intake 候选带 `project:wechat`），gateway 无错误；lab 与临时数据副本已清理，生产 DB 保持 41 candidates / 0 confirmed。**2026-12-29 自然对话复验**：无“记住”关键词的偏好表达（“以后周报都用表格发吧，别写长篇。”）经模型 `remember` 工具生成 candidate；模糊“确认吧”未自动确认、引导发送 `/确认记忆`；模糊“不用了，删掉吧”只回复不确认、未删除候选（待决定是否补自然拒绝/删除路径）；自然纠错“刚才那条不对，改成…”生成新候选、旧候选保持 candidate；多主题召回精准（画图风格 / 周报约定分别命中）、无关算术不泄漏；重复显式记住被 100% 相似度去重；LLM intake 一次摘要生成 4 条相似候选（显式写入有 dedup，intake 路径仍有候选噪音，待优化）；单 WFXM 项目 lab 未覆盖跨项目隔离。隔离库 44 candidates / 3 confirmed（47 条全部 `project:wechat`），gateway 无错误；临时数据已清理，生产 DB 保持 41 candidates / 0 confirmed。**2026-12-29 rc.56/rc.57 修复与回归**：新增 `reject_memory` / `confirm_memory` 模型工具与安全确定性别名（`确认这条记忆` / `删掉这条记忆 <id>` 等，模糊口语由模型按上下文带 id 调用）；LLM intake 有结构化 proposals 时不再额外生成 summary/profile 候选并加近似去重与提示词去重规则（隔离复验 4 条相似候选降为 1 条）。rc.57 修复多项目召回泄漏：`memory-runtime` 透传 `projectId` 到各适配器，durable 召回按 provenance note 的 `project:<id>` 过滤；隔离 mock iLink 复验 `记忆候选 → 确认吧 → /切换 LingWen 后不再召回 wechat 记忆 → /切换 WFXM 后恢复召回 → 不用了，删掉吧 丢弃候选` 全部通过，无 gateway 错误；生产 DB 保持 41 candidates / 0 confirmed。**2026-12-29 自然纠错语义 supersede（rc.58）**：`remember` 工具支持 `corrects` / `supersedesId`，召回块展示记忆短编号；确认纠错候选时优先使用显式 `supersedesMemoryId`，无 canonicalKey 且带 `intake:correction` 的候选按同项目词面相似度推断唯一旧已确认记忆并取代；`/确认记忆` 回执展示已取代旧记忆。隔离 mock iLink 复验：确认旧记忆 `6f5abba3` 后自然纠正“刚才那条不对，改成每周五发周报，也用表格。”生成纠错候选 `898422dd` 并带 `supersedes_memory_id=6f5abba3`，确认后旧记忆状态 `superseded`、新记忆 `confirmed`、回复提示已取代旧记忆、召回返回新事实；`/纠错` 生成无显式 id 的候选 `de4a6a0d`，确认时通过语义兜底自动取代 `898422dd`，均无 gateway 错误；生产 DB 保持 41 candidates / 0 confirmed。**2026-12-29 旧候选清理与边界验收**：41 条 legacy 候选均为测试/摘要/动态配置噪音，经 owner API `reject-batch` 标记 rejected（0 candidates / 41 rejected；旧 `data/memory/memory.json` 已在观察期后清理）；新增 `scripts/acceptance/live-dialog/memory-dialog.mjs`（`pnpm test:memory-dialog`）在隔离 SQLite 快照 + mock iLink 上自动验证 记住→确认→召回→/忘记、多项目候选/确认/召回隔离、网关重启持久化、模型超时降级不误确认/误删，2026-12-29 实跑四项全 PASS，临时隔离产物已清理且生产 DB 未改。**2026-12-29 LLM intake 噪音修复（rc.59，PR #169）**：summarize 转录过滤斜杠/记忆控制命令轮次及紧随回执；intake 模式模型异常/解析失败/空 proposals 时不再把 fallback/summary 投影成候选；proposal 入库前剥离命令回执状态括号与提示行，并在同项目内对 candidate/confirmed/rejected/superseded 做规范化 trigram + 双向 bigram 近似去重（已 `/忘记` 的事实不会被 intake 复活）；intake prompt 增加禁止为命令回执/已写入记忆重复出 proposal 的规则。全量 `pnpm test`（452 files / 3959 tests）、typecheck/lint/format 通过；rc.59 部署后隔离验收脚本 5 项全 PASS（含新增 intake 噪音断言），临时产物已清理；生产保持 0 candidates / 41 rejected。**2026-12-29 真实 owner 微信实测与彻底忘记（rc.60/rc.61，PR #171/#172）**：真实 iLink 通道完成 记住→确认→召回→`/忘记`→`/记忆` 全流程，网关无错误、无 intake 噪音候选；实测发现 `/忘记` 只把 durable 记忆标 rejected，当前会话 `butler_sessions` 历史仍含口令，模型会从会话上下文复述（第 6 步明确说明按本会话记录）。按 Owner 方案 1 修复：`/忘记` 通过 preTurn/hook veto 传递 `memoryRedaction`，runtime 删除当前会话中含目标记忆编号或内容连续片段的整轮历史（含改写复述，6 字连续片段匹配）、清空滚动摘要并重算会话 FTS 索引；已 rejected/superseded 记忆重复 `/忘记` 也执行历史清理（回执「该记忆已不可用，已清理相关会话历史。」）。全量 `pnpm test`（452 files / 3962 tests）、typecheck/lint/format 通过；rc.61 部署后隔离验收 5 项全 PASS（新增 SQLite 会话历史脱敏断言），并直接清理生产中旧真实测试残留（10 条消息/摘要清空，校验会话与 FTS 均无 `星云-R59`/`0a26d0b6`），临时产物已清理；生产 DB 0 candidates / 42 rejected。**2026-12-29 观察期后存储清理**：删除旧 `/home/ailearn/wfxm-zero-rc15/data/pglite`（30M）与 `data/memory/memory.json`（旧 40 条已导入 SQLite，运行中无进程句柄引用、服务健康），删除过期 rc.56–rc.60/旧 pre-migration 备份及历史单次 SQLite 快照；保留 D1 历史备份 `backup-butler-home-20260825.tgz` / `backup-butler-v4-memory-20260825.tgz` 与后续版本升级前备份（当前见第 39 行）。当前 `versions` 保留 rc.64/rc.63；更早版本需从 GitHub Release 重装。**2026-12-30 人类对话行为模拟验收（rc.62/rc.63，PR #175/#176）**：扩展隔离 mock iLink 验收新增人类对话场景：自然偏好表达（无“记住”）→ 模糊“确认吧”确认 → 自然纠错取代旧偏好 → 自然召回新偏好 → 自然“不用了，删掉吧”丢弃候选 → 重复自然表达不新增候选 → 自然语言切换灵文再切回 WFXM；并增强 intake 噪音校验：等待会话摘要实际投影完成后再校验、网关重启后再校验一次，覆盖延迟生成摘要候选。验收发现两处 LLM intake 语义改写噪音候选（确认偏好后摘要仍生成“沟通风格：偏好结论先行、简洁分点”等近义候选）：rc.62 增加同项目共享 8 字连续片段词面去重；rc.63 增加 intake 提示词注入同项目已有长期记忆摘要（confirmed/candidate/rejected/superseded），新增 `listExistingMemories` 端口/本地实现与 memory adapter chain 转发；同时将 `butler-runtime` 控制回冻结行数内（抽取 `session-redaction.ts`/`summary-extraction.ts` 辅助）。全量 `pnpm test`（452 files / 3965 tests）、typecheck/lint/format/typecheck-gate 通过；rc.63 生产部署后隔离验收全场景 PASS（基础 4 类 + 人类对话/人类边界/摘要后召回/重启后二次 intake 噪音校验共 9 项断言；覆盖普通聊天与“不用记”不落库、犹豫不确认、自然询问偏好、自然请求忘记已确认偏好给出 `/忘记` 指引后显式清理）；隔离库最终仅保留 2 条测试标记候选、3 条 confirmed、1 条 superseded，无延迟摘要噪音；生产 DB 保持 0 candidates / 42 rejected，临时隔离产物已清理。**2026-12-30 百轮长对话连续性验收（rc.64，PR #179）**：新增 `scripts/acceptance/live-dialog/long-dialog.mjs`（`pnpm test:long-dialog`），在隔离 mock iLink + 生产 SQLite 快照上跑 100 轮真实模型对话，覆盖 2 条 durable 长期锚点（讲方案偏好 + 验收口令）多轮精确召回、窗口内午饭/物品指代/台灯颜色、可变发布会状态 A→B→C、第 49 轮后网关重启续接、PING 精确回复/算术探针/“没说过就说不懂就直说”诚实探针、每轮回复有效性/中文/无内部泄漏/无连续重复退化、最终会话窗口 userTurns≤12、摘要≤2000 字、confirmed 锚点完整、候选 0。首轮发现 LLM intake 会把助手一贯的“结论先行/分点”风格误推断为用户沟通风格候选（`profile_slot`），rc.64 收紧 `MEMORY_LLM_INTAKE_SYSTEM_PROMPT` 禁止从助手回答格式/语气推断用户偏好与画像；全量 `pnpm test`（452 files / 3966 tests）、typecheck/lint/format 通过；rc.64 部署后 100 轮复测全 PASS（100 轮 / 29 项断言，avg 2300ms / p95 3038ms，DB userTurns=12 / messages=24 / summary=2000 字 / confirmed=2 / candidates=0），生产 DB 保持 0 candidates / 42 rejected，临时隔离产物已清理。**2026-12-30 开发任务连续性与跨模型对照（验收脚本 + L1 单测）**：新增 `scripts/acceptance/live-dialog/dev-dialog.mjs`（`pnpm test:dev-dialog`）与 `dev-support.mjs`，在隔离 lab 的 fixture git 仓库验证真实开发任务（slugify 修复：审批确认写入、只改必要文件、`node --test` 真实通过；countWords 新增两个文件；审批拒绝写入不落盘）、网关重启后续接与开发事实/长期约束召回；断言会话窗口 userTurns≤12、摘要≤2000 字、confirmed 锚点存在、candidates=0。`long-dialog.mjs` 增加 `--scenario chat|dev|mixed` 与 `--model-provider/--model-model` 隔离配置覆盖；mixed 模式在 100 轮中插入 slugify 任务与审批拒绝任务。实跑：DeepSeek 直连 dev-dialog 30 轮/11 断言 PASS（avg 4321ms/p95 10116ms）、mixed 100 轮/33 断言 PASS（avg 2814ms/p95 9869ms）；`minimax/deepseek-flash` mixed 100 轮 PASS（avg 4207ms/p95 12139ms）；`minimax/MiniMax-M3.1-Flash` dev-dialog 30 轮/11 断言 PASS（avg 14540ms/p95 34899ms）。MiniMax 探测：`minimax/deepseek-flash`、`MiniMax-M3.1-Flash`、`MiniMax-M4` 均 HTTP 200；`MiniMax-M4-Highspeed` 返回 400 模型不存在；生产模型仍 `deepseek/deepseek-flash`、版本仍 `0.1.0-rc.64`。新增 `context-window.test.ts` 100 轮窗口/摘要/预算不变量单测；测试语料改为中性问句并明确“只改指定文件、不改测试/README”，避免测试场景歧义。**2026-12-30 live-dialog 验收资产整合**：新增 `scripts/acceptance/live-dialog/harness.mjs` 统一 CLI/config/SQLite 快照/HTTP/lab 生命周期/对话驱动/审批识别/记忆轮询/回复校验/延迟统计；`memory-dialog.mjs`、`long-dialog.mjs`、`dev-dialog.mjs`、`say.mjs`、`dev-support.mjs` 迁移为复用共享底座（memory/long 约 650 行、dev 约 360 行，减少重复脚手架），保持原有 CLI 参数与隔离行为；新增 `harness.test.mjs` 7 项纯函数单测。重构后隔离实跑回归全 PASS：`dev-dialog` 30 轮/11 断言（avg 3539ms/p95 8795ms，db userTurns=12/summary=2000/confirmed=1）、`memory-dialog` 全场景 PASS、`long-dialog` 100 轮/29 断言（avg 2947ms/p95 6066ms，db userTurns=12/summary=2000/confirmed=2）；临时隔离产物已清理，生产未变更（仍 rc.64）。
8. **P22 验证机制（已完成，2026-12-19 起 blocking）**：P22-A/B/C/D 已落地（PR #80–#93），`pnpm eval:tool-selection` / `pnpm eval:gate` 为 owner 显式触发；CI 工作流 `.github/workflows/eval-gate.yml` 由仓库变量 `EVAL_GATE_ENABLED=true` 门控、默认 `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` + `deepseek-flash`，周一 UTC 03:00 定时 + 手动触发，已切 `pnpm eval:gate -- --strict`（blocking，违例退出码 2）；连续 3 轮 MiniMax + 3 轮 DeepSeek 全绿（0 违例、`maxRepeatedToolCalls=0`），默认阈值未放宽、语料期望未改。外部 `.github/workflows/eval.yml`（`AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY`）暂未启用。详见 `TODO_DEFERRED.md` §5.4 与 P22 spec §10。
9. **实时对话测试观察项（2026-12-25 更新）**：
   - 已修：同文件零碎 `edit` 多次独立审批——`edit` 新增多处原子替换后一次审批（PR #121，隔离复测两处修改仅 1 次审批）；
   - 已修：摘要重复写入「用户：审批已通过，请继续完成任务。」——合并计次并去重（PR #123）；工具列表「0 核心」、idle 状态误显「待命」、`maxCallsPerTurn:1` 误导文案（PR #124；`/workspace` 路径提示经核查生产代码已无硬编码、无需改）；
   - 已处理：默认任务上下文预算由 `48_000` 提升至 `96_000` 字符（2026-12-24 owner 决策，rc.46 发版）——长只读任务单任务最多观察到 9 次 `context:compacted`，过线后几乎每轮重压缩；96_000 对全中文最坏情形约 96k tokens + 输出预留 8_192 ≈ 104k，仍在代码假定的 128_000 窗口内，超限摘要护栏保留；
   - 灵文 lab 后续功能开发（`wfxm-lab-20261221`，已推远端）已完成：编辑器状态徽标 `14d6a7e7`、删除单条版本快照 `5442c2d9`、导出单条版本快照为 Markdown `361f3fea`；2026-12-24 连续完成 5 轮 rc.46 实战并推送：卷定稿进度 `0209438d`、卷全书汇总与占比 `59b476c3`、版本历史筛选 `eecd3ea6`、书架搜索筛选 `6471ca7a`、章节目录筛选 `0d6c6a78`、卷改名首尾空格路由级集成测试 `7ed51d50`、单章导出 Markdown `536ec834`；2026-12-24 rc.47 隔离实战合并推送 `1bc26197`（设定集/大纲筛选、整书 MD ZIP）、`9c30e203`（编辑器 Markdown 预览）、`e9af6e37`（FTS5 全局搜索）、`2d375d48`（上下文设定/章节条目置顶与排除）、`0961b1c6`（STATUS 补交）、`b73f8dc7`（上下文注入字数预算面板）、`9ae2cc91`（本书 FTS 召回注入写作上下文）；其后本地补齐上下文工程里程碑：`390bb929`（超预算自动裁块）、`39d939ae`（全书/卷滚动摘要 + 全书 LLM 浓缩）、`cbce48cf`（工作台刷新全书浓缩与 rollup 统计）、`30af7679`（本卷 LLM 浓缩缓存，`rollup_meta.volumes`）、`56edf073`（STATUS §6 对齐）、`368b5f37`（多卷上下文烟测 `chapter-context-multivolume-smoke`）；2026-12-25 本地继续推送：`ab155a3b`（结构化记忆块：人物/关系/伏笔）、`1816cc84`（浓缩缓存过期提示与「刷新全书+本卷」）、`1725117d`（时间线注入、已回收伏笔分类约定）、`31e6d302`（`volumes` 实体表与 API、卷管理页卷简介）、`084f286a`（卷简介编辑区样式）；最新功能 HEAD `084f286a`，`pnpm test` 481/481；2026-12-24 在 `main`（rc.46）上触发 `Eval Gate #51511027284`（`--strict`）`PASS`（`cases=27 recall=94.4% precision=92.0% exactRate=81.5%`）。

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
- **不自动提交、不自动推送**；提交需 owner 明确指令。`main` 受保护：分支 → PR → CI 7/7 绿 → squash 合并。
- 受保护文件（见 `AGENTS.md`）修改后提交需在 message 加 `[MANUAL-OVERRIDE]` 并写明理由。
- `pnpm test` 在负载高时，`apps/api/src/project/tool-boundary-helpers.test.ts` 可能超时；先单跑复验再判断回归。
- 全量测试可能生成 `tests/acceptance/scenarios/_analyze.md`，会让 `format:check` 失败，提交前先格式化或删除。
- 金额一律以「分」整数存储（`ledger_*`），工具入参用「元」，避免浮点误差。
- 提醒/日程/待办/账本/生日/库存/健康档案都按 owner 主体隔离；`repeat=interval` 按 `intervalMinutes`（1-1440）固定间隔提醒，错过多次从当前时刻重新计时，不连续补发；预算 `alertOnOverspend=true` 时仅在当月首次突破预算创建一次性提醒；`weekdays` 不识别法定节假日与调休，`monthly` 短月夹到月末，`yearly` 保留锚点月日（2 月 29 日在非闰年夹到 2 月 28 日），`birthday_*` 复用 `yearly` + `advance_days` 创建年度提醒；健康档案只汇总用户手工录入的本地记录，不接外部运动设备/健康平台。
- 网页检索 `web_search` 复用 `@playwright/mcp` + Chromium 打开公开搜索页（Bing 普通页无结果时回退 Bing RSS / DuckDuckGo / Marginalia），不使用任何搜索 API key；部署环境需联网并安装 Chromium。Firecrawl 已整体移除（需要用户配置 `FIRECRAWL_API_KEY`，owner 2026-12-30 决策不采用；旧 `firecrawl_search` 映射与 scrape/map/crawl 示例均不再提供）。

## 9. 新对话开场白（可直接复制）

> 你在 WFXM / Butler v5 仓库接手后续开发，工作目录 `/home/ailearn/projects/WFXM`。
>
> 第一步：按顺序读 `docs/HANDOFF.md`（本文）→ `docs/PROGRESS.md` 的 Phase 22 小节与「实时对话驱动开发闭环（2026-12-19 → 2026-12-25）」小节 → `docs/testing/live-dialog-simulation.md` → `docs/plans/active/phase22-verification-mechanisms-2026-12-18/spec.md` §10 → `AGENTS.md`。
>
> 现状：`main` 最新见 `git log -1`（rc.51 SQLite 切流后），Phase 20/21/22 已落地，P22 `eval-gate -- --strict` 为 blocking；本机生产部署 `/home/ailearn/wfxm-zero-rc15/current -> versions/0.1.0-rc.51`（SQLite `data/v5.sqlite`，Node 22.23.2），3010 网关运行中（不要停）。2026-12-19 → 2026-12-25 用实时对话驱动开发灵文项目，完成 PR #94–#137（含 rc.33–rc.47 发版与隔离复测；审批预览、任务诊断、大文件读写与预算提醒、上下文压缩保留任务目标、`-delete` 审批误判、多处原子 edit、摘要去重、`/详情` 长文分条与拼接换行、默认上下文预算提升至 96_000、detached 确认审批后台异步续跑等修复）。灵文 lab 分支 `origin/wfxm-lab-20261221` 最新 `084f286a`（481/481；含上下文工程全套、结构化记忆、rollup 过期 UX、时间线注入、卷实体表与卷简介编辑），worktree `/tmp/lingwen-wfxm-lab` 已干净并与远端同步；原仓 `/home/ailearn/projects/LingWen` 的 `WFXM` 分支未改。2026-12-24 rc.46 `Eval Gate #51511027284`（`--strict`）PASS。
>
> 下一步：owner 2026-12-17 明确以下均先不做（需 owner 明确解冻）：P20 剩余 22 条 planned（地图/POI/交通、依赖天气/邮件/位置事件流的条件触发）、P2 其余外部副作用（发消息/预订/支付/智能家居等）、Phase 8 共享记忆生产对接、Phase 15 三项（代码插件执行/策略编辑 UI/远程 registry）；真实 LLM 开发任务基准按触发条件延后（见 `TODO_DEFERRED.md` §5.2）。外部 `eval.yml`（`AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY`）暂未启用。近期次要观察项见 §6 第 8 条。
>
> 约定：中文回复与注释；不新建 `*.md`（阶段文档除外）；`butler-runtime.ts` 冻结 1912 行；
> `main` 受保护（分支 → PR → CI 7/7 → squash）；**不要自动提交或推送**，完成一步先汇报，
> 提交/PR 前等我确认。门禁命令见本文 §7，已知坑见 §8。
