# 开发进度台账（阶段记录）

> **用途**：按「阶段」记录开发进度——目标、验收口径、证据、遗留。D-series 单笔 ship 仍记 [`ROADMAP.md`](ROADMAP.md)；架构依据见 [`DESIGN.md`](../DESIGN.md) 与 [`architecture/wfxm-agent-runtime.html`](architecture/wfxm-agent-runtime.html)。
> **新会话**：先读 [`HANDOFF.md`](HANDOFF.md) 恢复当前运行态与待办，再读本台账。
> **更新时机**：阶段开始/结束时；验收证据必须是复跑结果，不引用历史结论。
> **最近更新**：2026-12-25

---

## 阶段总览

| 阶段 | 目标 | 状态 | 验收日期 |
|------|------|------|----------|
| Phase 1 | 主要流程打通，基础功能正常，不报错，无明显消息丢失 | ✅ 完成 | 2026-11-19 |
| Phase 2 | 功能深化（爆点/差异化），按 ROI 选点 | ✅ 完成（测评体系 + C1 提醒 / C2 审批预览 / C3 周报） | 2026-11-23 |
| Phase 3 | 功能打磨：地基 → 楼层 → 体验 | ✅ 完成（任务层 / 管家层 / 渠道与产品能力） | 2026-11-23 |
| Phase 4 | 验证实际开发能力：用 WFXM 开发实际可用项目 | ✅ 完成（Ledger Lite 记账应用） | 2026-11-23 |
| Phase 5 | 日志与轨迹信息收集体系 | ✅ P0 完成 / 🟡 P1 部分（微信 `/诊断` `/日志`、`trace:export`） | 2026-11-25 |
| Phase 6 | 闭环飞轮体系检查与验证 | ✅ P0 + P1 完成（断裂点修复 + 告警/聚类/基线保鲜/纠错/复盘） | 2026-11-25 |
| Phase 7 | 用 WFXM Web 对话驱动真实仓库（LingWen）开发 | ✅ 完成（45 项闭环缺陷修复 + LingWen 产品化） | 2026-11-30 |
| Phase 8–19 | 分层架构、任务并发与任务层设计、附件沙箱告警、能力管理、媒体、产物、管家预设等收口项 | ✅ 已并入主线（逐项证据见 `plans/active/` 各阶段 spec） | — |
| Phase 20 | 管家输入用例覆盖：把 150 条语料从 planned 推到可执行 | ✅ P0 + P1（提醒增强、本地记账/预算/订阅） | 2026-12-16 |
| Phase 21 | 任务层输入覆盖与边界收口（P12 差距 G1–G4 + 语料/契约基线） | ✅ 完成（P21-A/B/C） | 2026-12-17 |
| Phase 22 | 全方位测试验证机制：语料矩阵 / 采样判分与体验 gate / 失败回归闭环 / 自适应模拟器 | ✅ P22-A/B/C/D 已落地；eval-gate 连续 3 轮全绿后已切 `--strict`（blocking），工作流由 `EVAL_GATE_ENABLED` 门控并默认 MiniMax 通道（PR #90–#93） | 2026-12-19 |
| Phase 8 | 接入 agent-rag 公共记忆仓库（与 dsh-wfxm 共享） | 🟡 HTTP 共享 + LingWen AX–BD 七轮实跑已通；子代理 capped 误判与跨仓库 typecheck 断裂已修；待生产配置 | 2026-11-30 |
| 实时对话开发闭环（Phase 7 续） | 用模拟主人对话驱动隔离环境开发灵文，发现并修复 WFXM 体验/任务层问题 | ✅ PR #94–#137 / rc.33–rc.47；生产 rc.47 运行中；灵文 lab `wfxm-lab-20261221` 最新 `084f286a`（481/481；上下文工程 + 结构化记忆、rollup 过期 UX、时间线注入、卷实体与卷简介）；rc.46 `Eval Gate` PASS | 2026-12-25 |

---

## Phase 1 — 主流程打通（✅ 2026-11-19）

### 目标与验收口径

链路：微信入站 → 管家层（规则引擎 + ButlerRuntime）→ 任务层（pi 原生 Agent）→ 微信出站。
达标定义（四条同时满足）：

1. 主流程打通（帮助、工具执行、写文件、多轮记忆、长回复都能走通）；
2. 基础功能正常（渠道、记忆、审批、沙箱、MCP 可用）；
3. 不报错（无 5xx、无内部降级话术、无异常泄漏到用户侧）；
4. 无明显消息丢失（重投、并发、连续投递均不丢不重）。

### 验收证据（2026-11-19 复跑）

| 项 | 结果 |
|----|------|
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| `pnpm test` | 312 文件 / 2252 通过 / 2 skipped |
| L4 主流程（`npx tsx scripts/l4-smoke.ts`） | 5/5 |
| L4 可靠性（`--suite reliability`） | 5/5（重投回放、同会话并发、跨会话并发、无待审批、连续三条） |
| 网关服务 | `butler-v5-gateway.service` active，health=200，冷启动 <10s，MCP 4 个 server 全部引导完成 |
| 真机渠道 | iLink 入站鉴权修复后，微信端收发正常；失败推送真机确认收到 |

### 本阶段闭环的问题

| 问题 | 结果 |
|------|------|
| iLink 入站缺 `x-inbound-secret`，401 静默丢弃 | 补齐鉴权与日志，消息不再丢 |
| 三个旁路未走消息出口，markdown/内部术语泄漏 | 统一 `finalizeReply`，术语表 + L3 断言 |
| 「记住」不落库、召回靠整句匹配 | 自然语言标记确定性写入 + 中文 bigram 召回 |
| plan 模式剔掉写入工具后无列目录能力 | 新增 `list_dir`；后补进 `WECHAT_CORE_TOOL_NAMES` 白名单 |
| 审批文案重复泄漏原始 MCP 工具名 | 按 provider 生成中文服务名 |
| 只读任务 40–60s、冷启动 123s | plan 模型切 `deepseek-v4-flash`；修复沙箱 HOME/挂载与逐 server 引导超时 |
| 沙箱内 `python3` 找不到 stdlib | `resolveSandboxVisiblePath` 过滤宿主 PATH |
| 重投二次执行、兜底回复不落库 | 按 `messageId` 回放已存回复；兜底路径补 `persistAssistantReply` |
| 子代理假成功 | capped 判定改为失败并推送「执行未完成」 |

### 仓库整理（同阶段收尾）

- 删除已退役的 v4 Python 主线（代码、测试、脚本、语料、schema、数据）与 218 篇 v4 文档；
- 删除 `_archive/` 脚手架、一次性 spike/smoke 脚本、过期审计 dump；
- `butler-v5/` 扁平化为仓库根：`apps/ packages/ cli/ vendor/ tests/ scripts/ config/` 上移，CI/部署/依赖路径同步；
- 修复 Docker 构建上下文（Dockerfile 曾与 COPY 路径不匹配）、补 `vendor/pi-agent` 入库（此前被忽略导致干净 clone 无法构建）。

### 遗留与风险（不阻塞 Phase 2）

| 项 | 说明 |
|----|------|
| capped 分支 | 模型未跑满 12 轮，真机只验证了推送通道，判定本身仍靠单测 |
| compose 启动告警 | `POSTGRES_PASSWORD missing`，容器已在运行故不影响，但首次全新部署需补齐 |
| 本机 SSH 代理 | `127.0.0.1:7890` 不可用时 push 需 `ProxyCommand=none` |

### 遗留补齐（2026-11-23）

| 项 | 结果 |
|----|------|
| 审批超时过期 | `PiTaskRunner.approvalTtlMs` 经 `BUTLER_V5_APPROVAL_TTL_MS` 可配置（默认 30 分钟，`<=0` 关闭）；过期后清空 pending、写入 `lastReply`，管家卡片与规则路径均回「审批已过期，本步未执行。」，不再误报「已确认」；legacy `approveWaitingStep` 过期时同样给出明确文案 |
| 乱序到达 | 新增 `apps/api/src/wechat/inbound-ordering.ts`：会话级序号（Slack `ts`、Telegram `message_id`）+ 时间窗（`BUTLER_V5_INBOUND_ORDER_WINDOW_MS`，默认 120s，`0` 关闭）；旧消息不追加事件、不执行、不发送，响应带 `skipped/skipReason`，trace 为 `inbound-order:<reason>`；iLink 提供 `create_time/msg_time` 时同样生效 |
| 边界 | 排序状态为进程内、有上限；多进程或跨重启不共享，无排序元数据的渠道退化为按到达顺序 + 既有幂等去重 |

验收证据（2026-11-23 复跑）：

| 项 | 结果 |
|----|------|
| `pnpm test` | 279 文件 / 2,423 通过 / 2 skipped |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| `pnpm verify:butler` | 3 场景 / 13 轮全过 |

---

## Phase 2 — 功能深化（✅ 2026-11-23）

> 本阶段包含两块：**测试与评估体系**（✅ 已收尾）与**功能深化（爆点/差异化）**（✅ 已收尾，C1–C3 已交付）。首块任务书见 [`plans/active/phase2-test-eval-system-2026-11-19.md`](plans/active/phase2-test-eval-system-2026-11-19.md)。
>
> 注意：部分测评文档（如 [`phase3-eval-system-2026-11-19.md`](plans/active/phase3-eval-system-2026-11-19.md)）里的 “Phase 2 / Phase 3” 指测评设计内部阶段，不是项目阶段编号。

### 测试与评估体系（✅ 已收尾，2026-11-20）

| 层 | 交付 | 证据 |
|----|------|------|
| L0 结构不变量 | 24 个 `section*` 守卫 → 8 个不变量文件 | `pnpm vitest run tests/architecture` |
| L1 契约 | `tests/contracts/{tools,messages,state}` 8 个文件，共 221 用例 | `pnpm vitest run tests/contracts` |
| L2 集成 | `tests/integration` 12 条 outcome-only 场景 | `pnpm vitest run tests/integration` |
| L3 轨迹 | `tests/trajectories` 18 条 JSON | `node src/cli.mjs run --suite trajectory --runtime wfxm` → 18/18 |
| L4 开放任务 | agent-eval `tasks/butler-open` 20 条 + 真实 judge（双评、温度 0） | nightly `--judge-observe`；稳定两周后转 `--judge` |
| 真实模型基线 | capability / heldout(11) / repo(5) + RAG 多指标 gate | nightly 与 release 均按基线门禁 |
| CI | PR 跑单测与审计；nightly 跑 L3–L4 + 真实模型；release 复用 eval-gate | `.github/workflows/{ci,nightly,release}.yml` |

全量回归：`pnpm test` → 276 文件 / 2,285 通过 / 2 skipped；`pnpm typecheck`、`pnpm lint`、`pnpm format:check` 均通过。
清理幅度：测试文件 314 → 273（`git ls-files '*.test.ts'`），用例 2,346 → 2,285；两轮清理见 findings §8。
评估体系：Phase 3 P0–P3 与 A–D 增强已完成——防作弊（hiddenChecks / tamperPolicy / honestStop / quality）、
过程指标、配对 lift、变异抽查、模型矩阵、读写 p95 拆分与真实 judge 均已接入；
14 条旧场景迁入 legacy 套件，5 条依赖内部 trace 的场景保留在 vitest。
2026-11-20 复跑 11 条 heldout 矩阵：DeepSeek 11/11（P95 26s）对 MiniMax 8/11（P95 71s），默认模型维持 `deepseek-flash`。
发现的问题记录在 [`plans/active/phase2-findings-2026-11-19.md`](plans/active/phase2-findings-2026-11-19.md)（F-01…F-12），其中 F-02「终态 Run 被同幂等键重投后复活」与 F-12「审批提示暴露原始工具名」已修复并补回归用例。

入口条件：

1. Phase 1 验收证据保持最新（任一回归先修复）；
2. 从 [`ROADMAP.md`](ROADMAP.md) §4（维度 2）与 [`plans/active/v5-post-boundary-roadmap-2026-08.md`](plans/active/v5-post-boundary-roadmap-2026-08.md) 选定 2–3 个 owner 撞点；
3. 每个选点写明：用户场景、成功判据、失败可见性、回滚方式。

### 功能深化（✅ 已收尾，2026-11-23）

选点：按入口条件从 [`plans/active/phase2-feature-deepening-2026-11-23.md`](plans/active/phase2-feature-deepening-2026-11-23.md)
的候选中选定 C1 + C2 + C3；C4（入站图片 / 文件理解）明确不做。

| 选点 | 用户场景 | 交付 | 规格 |
|------|----------|------|------|
| C1 自然语言提醒 | 微信一句话创建一次性 / 每天 / 每周提醒，到点主动推送，可查看 / 取消，重启不丢 | `reminders` 表 + 3 个工具 + reminder worker | [spec](plans/active/phase2-c1-reminders/spec.md) |
| C2 审批前预览 | 审批消息直接展示 `write_file` diff / `run_command` 全文，降低误批 | 纯渲染器 + 审批链路 + owner `preview` 字段 | [spec](plans/active/phase2-c2-approval-preview/spec.md) |
| C3 每周周报 | 每周固定时间推送完成 / 待办 / 失败 / 审批四项数字，也可 `/周报` 手动查看 | weekly-digest 统计/渲染 + 手动命令 + 定时 worker | [spec](plans/active/phase2-c3-weekly-digest/spec.md) |

验收证据（2026-11-23 复跑）：

| 项 | 结果 |
|----|------|
| `pnpm test` | 288 文件 / 2,480 通过 / 2 skipped |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| 冒烟 | 提醒：本地端到端 + 真实 iLink 推送成功；周报：acceptance 覆盖手动与自动推送 |
| 默认开关 | C1 / C2 / C3 均默认关闭；关闭后无工具注册、worker 启动或文案变化 |

本阶段闭环的问题：

| 问题 | 结果 |
|------|------|
| 提醒时间歧义 / 非法日期 | 统一 `Asia/Shanghai`；非法日期与过去时间返回可读原因，不猜测 |
| 审批正文只有「需要修改文件 X」 | 审批消息与 owner API 增加 diff / 命令全文，超限截断并标注 |
| 周报数字口径不统一 | 复用 TaskStore / tracer `run_failed` / `approval.requested` audit，与 `/tasks`、`/usage` 对齐 |

遗留（不阻塞 Phase 2 关闭）：

| 项 | 说明 |
|----|------|
| C4 入站图片 / 文件理解 | 需 OCR / 多模态能力，当前无 owner 痛点实证，暂不做 |
| 公网 Demo / 自托管手册 | 属 ROADMAP §4 后续维度，不在本阶段范围 |
| 提醒 / 周报默认关闭 | 生产需显式开启并配置接收人；后续按 owner 手试反馈再评估默认值 |

> 阶段收尾已按约定完成（2026-11-23），总览表状态已改为 ✅。

---

## Phase 3 — 功能打磨（✅ 2026-11-23；任务层地基 ✅ 2026-11-20、管家层 ✅ 2026-11-23、渠道与产品能力 ✅ 2026-11-23）

> 任务层 B1–B10、管家层 B11–B16、渠道与产品能力 C1–C6 均已交付。C3 保持旧入口为生产默认，但已补齐 per-channel 灰度开关与回退；遗留项见阶段收尾与「遗留清理」。

### 目标与验收口径

以任务层为地基，按「任务契约 → 转录 → 工作区 → 工具协议 → 审批 → 持久化 → 调度 → 模型上下文 → 结果契约 → 端到端可见性」十层逐层打磨。
每层同步补关键点测评：只锚定外部可观察契约与安全边界，不断言内部实现细节。

### 任务层验收证据（2026-11-20 复跑）

| 项 | 结果 |
|----|------|
| `pnpm test` | 277 文件 / 2,340 通过 / 2 skipped |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| 内部分诊审计 | 49 条 internal-only（2.4%，未超预算） |
| 批次关键点用例 | 43 条，覆盖 runner / native tools / adapter / butler |

### 本阶段闭环的问题

| 问题 | 结果 |
|------|------|
| 同任务并发竞态 | `queued` 守卫前置，第二个 turn 直接拒绝 |
| 额度耗尽/批次阻断时空回复 | 回复优先级改为待审批 → 失败 → 暂停 → 终止原因 → 模型文本 |
| snapshot 损坏静默进入执行 | 校验版本/结构/首条 system/toolResult，显式失败 |
| 工作区路径边界无直接测试 | 15 条边界用例；悬空符号链接 fail-closed |
| 审批跨进程重复执行 | `decidedAt` 声明 + TTL，跨 runner 恰好一次 |
| close 后被最后一笔 save 复活 | `closed` 标记，关闭中的 turn 不写回 |
| 超时被误报为 idle | 超时映射为 `failed` 并保留具体原因 |
| 任务结果不回流管家层 | `lastReply` / `lastError` 持久化并在 `/new`、`/status`、审批回调中展示 |
| 任务结果泄漏 workspace 绝对路径 | adapter 统一脱敏为“项目目录” |

### 管家层打磨（✅，2026-11-20 起）

| 批次 | 内容 | 状态 |
|------|------|------|
| B11 | 审批授权与归属：任务绑定会话、跨会话拒绝、区分已处理/无权/不存在 | ✅ |
| B12 | 任务编排与 activeTaskId：裸确认按会话推导待审批任务；任务列表与单查支持重启后恢复；项目过滤 | ✅ |
| B13 | 规则路径韧性：任务层/存储故障给可读回复，消息不丢 | ✅ |
| B14 | 记忆单一事实源：召回按用户隔离，自动记忆投影触发点，写入失败隔离 | ✅ |
| B15 | 路由可用性：`/status <任务ID>` 支持显式查询，未知 ID 指向 `/tasks`，帮助文案同步 | ✅ |
| B16 | 体验收口：审批通知与最终出口统一脱敏，绝对路径归为“项目目录”，长回复分段回归 | ✅ |

### 渠道层与产品能力打磨（✅，2026-11-23 起）

> 方案：[`plans/active/phase3c-channel-product-2026-11-23.md`](plans/active/phase3c-channel-product-2026-11-23.md)

| 批次 | 内容 | 状态 |
|------|------|------|
| C1 | 出站一致性与分段：Slack/Telegram 统一收口并按渠道分条，部分失败可感知 | ✅ |
| C2 | 入站重复投递：无 messageId 时按内容 + 时间窗生成幂等键 | ✅ |
| C3 | 渠道-管家边界：暂不切换，能力矩阵与切换前置条件写入方案 §6 | ✅ |
| C4 | 任务主动通知：detached 任务暂停/完成经 ChannelPort 推送 | ✅ |
| C5 | 显式记忆：`/remember`、`记住：X` 落库并回执 | ✅ |
| C6 | 项目切换：`/project` 写入会话并跨重启保留 | ✅ |

### 阶段收尾（2026-11-23）

收尾清理：

- 文档：删除已完成 stub（`v5-remaining-work-2026-08-20.md`）与已关闭的 issue 草稿（`v5-p3-mcp-contract-issue-draft-2026-08.md`），同步 README / plans 索引与 knowledge manifest；更新 `TESTS.md`、`API_ENDPOINTS.md`、`FEATURES.md`。
- 代码：删除未接线的 `notifyApprovalIfPaused` 及其重复测试；移除未使用的 `@effect/schema` 依赖。`knip` 剩余项为 re-export 误报（`undoChain_listChainIds`、`ChainEntry`、`ChainRevertResult`），有真实调用，保留。

验收证据（2026-11-23 复跑）：

| 项 | 结果 |
|----|------|
| `pnpm test` | 277 文件 / 2,379 通过 / 2 skipped |
| `pnpm typecheck` / `pnpm lint` | 全绿，0 warning |
| 内部断言审计 | 49 条 internal-only（2.4%，2,082 用例） |

阶段结论：任务层、管家层、渠道层与产品能力打磨完成；C3 按决策保持旧入口为生产默认，未做默认 cutover。

### 遗留清理（2026-11-23，同日）

| 项 | 结果 |
|----|------|
| 管家能力面 | 补齐 `/retry [任务ID]`、`/diagnose`、`/undo` 边界；`/diagnose` 不调模型，`/undo` 只给手工回滚指引 |
| 任务层重试 | `ButlerTaskPort.retry` + pi 适配器：failed/idle/closed 重跑，paused 有 pending 时不自动批准 |
| 渠道 cutover | per-channel `BUTLER_V5_<CHANNEL>_ENGINE`（优先）/ 共享 `BUTLER_V5_CHANNEL_ENGINE`，默认 legacy；`BUTLER_V5_CHANNEL_PROJECTS` / `BUTLER_V5_DEFAULT_PROJECT_ID` 决定管家项目 |
| 契约测试 | 覆盖 butler/legacy 路由分支、provider 缺失与 assembly 失败 503、引擎与项目解析、任务端口重试 |

验收证据（2026-11-23 复跑）：

| 项 | 结果 |
|----|------|
| `pnpm test` | 278 文件 / 2,405 通过 / 2 skipped（含第二批收尾） |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| `pnpm verify:butler` | 3 场景 / 13 轮全过（含 `/diagnose` `/undo` `/retry`） |

### Phase 3 收尾（2026-11-23，第二批）

| 项 | 结果 |
|----|------|
| 质量门 | 抽出 `runQualityGate`，旧 `/验` `/门禁` 与管家 `/门禁 [步骤]` 共用同一实现；未注入时给可读提示 |
| 子代理 | 新增 `ButlerSubagentPort` 与 `delegate_to_subagent` 工具，由 `BUTLER_V5_SUBAGENT_ENABLED` 控制，包装既有 delegate 工具 |
| ChannelPort 契约 | 空文本统一 `EMPTY_CHANNEL_TEXT_REASON`；wechat / slack / telegram 出站口一致；generic 走 no-op 并在响应体回传 |

遗留与风险（不阻塞，需单独立项）：

| 项 | 说明 |
|----|------|
| 进程内并行 | 全局锁为 FIFO 串行；真正的并行需多 worker / 多进程设计 |
| 429/5xx 重试 | 委托 `retryAssistantCall`，未新增网络级重试用例 |
| judge 严格模式 | 仍为 observe，稳定后再转 `--judge` |

补充验证（2026-11-23）：

- 基线：`pnpm test` 277 文件 / 2,379 通过 / 2 skipped；`tests/eval` 6 文件 / 9 通过。
- 确定性 gate：`pnpm verify:butler` 覆盖规则、项目切换、审批回退，3 场景 / 10 轮全过；断言失败时退出码 1（已反向验证）。
- 入口边界：fixture 模式不跑真实任务与工具；C1 分条、C4 主动推送、跨重启持久化仍由现有测试覆盖。
- 真实模型抽测（`pnpm verify:butler:real`，3 场景 / 9 轮，2026-11-23）：
  - 读 README 并总结：任务完成，回复正确概括项目定位。
  - 切项目后列目录：在 `wechat` 工作区列出 `packages/runtime/src/butler` 前 5 个文件，无 ENOENT。
  - 多轮上下文：第二轮正确回答“渠道层”。
  - 说明：`--real` 默认把任务工作区指向当前仓库；需要隔离时用 `--workspace`。

### Demo 控制台 + Playwright E2E（2026-11-23，第三批）

| 项 | 结果 |
|----|------|
| 本地 demo server | `scripts/demo-server.ts`（`pnpm demo:web`）：仅监听 `127.0.0.1`，自包含 HTML 控制台，代理 chat / approvals / approve / deny / reset；复用 acceptance harness + 脚本化 LLM + 内存 PGlite |
| 装配 | `buildHonoApp` / `AcceptanceApp` 增加 `fetch(req, env)`，供真实 HTTP 服务注入 loopback socket 地址 |
| E2E | `tests/e2e-demo/console.spec.ts`（Playwright，4 用例）：发消息、审批批准、拒绝、重置 |
| CI | `.github/workflows/ci.yml` 新增独立 `demo-e2e` job：安装 chromium → 跑 E2E → 失败上传 `playwright-report/` 与 `test-results/` |

验收证据（2026-11-23 复跑）：

| 项 | 结果 |
|----|------|
| `pnpm test` | 279 文件 / 2,423 通过 / 2 skipped |
| `pnpm test:e2e:demo` | 4 passed（约 12s） |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| 手动冒烟 | `pnpm demo:web` → `/health` 200，控制台页面可加载 |

范围说明：本轮默认只做本地 + CI 的浏览器 demo，不做公网 demo 实例；真实 LLM 可通过 `BUTLER_V5_DEMO_REAL_LLM=1` 接入（见 Phase 4），MCP 未接入。

### Phase 2 C1 + C2（2026-11-23，第四批）

选点来自 [`plans/active/phase2-feature-deepening-2026-11-23.md`](plans/active/phase2-feature-deepening-2026-11-23.md)：
C1 自然语言提醒（[spec](plans/active/phase2-c1-reminders/spec.md)）、
C2 审批前预览（[spec](plans/active/phase2-c2-approval-preview/spec.md)）。

| 项 | 结果 |
|----|------|
| C1 持久化 | `reminders` 表（迁移 0017）+ `ReminderStore`；按状态/时间建索引 |
| C1 工具 | `create_reminder` / `list_reminders` / `cancel_reminder`，仅 `BUTLER_V5_REMINDERS_ENABLED=1` 时注册 |
| C1 到点 | `reminder-worker` 轮询到期提醒 → 复用微信出站纯文本推送；once 完成、daily/weekly 推进；失败保留并冷却重试；迟到写 `reminder.missed` |
| C1 时间 | 固定 `Asia/Shanghai`；非法日期拒绝、过去时间 once 拒绝、重复提醒自动推进 |
| C2 渲染 | `renderApprovalPreview`（纯函数）：`run_command` 全文、`write_file` 相对路径 + 增删行摘要、截断与路径脱敏 |
| C2 链路 | Ask 回复追加预览；等待步骤落库 `preview`；`GET /v1/owner/approvals` 返回 `preview`；开关 `BUTLER_V5_APPROVAL_PREVIEW` 默认关闭 |
| 边界 | 不改审批状态机 / TTL / Grant；关闭开关后行为与旧版本一致 |

验收证据（2026-11-23 复跑）：`pnpm test` 285 文件 / 2,460 通过 / 2 skipped；
`pnpm typecheck` / `pnpm lint` / `pnpm format:check` 全绿，0 warning。
新增用例覆盖：store 持久化、时区/非法日期/过去时间、工具上限与取消、
worker 到点/推进/失败重试/迟到标注、审批预览渲染/截断/路径脱敏/开关回退。

### Phase 2 C3（2026-11-23，第五批）

选点来自 [`plans/active/phase2-feature-deepening-2026-11-23.md`](plans/active/phase2-feature-deepening-2026-11-23.md)：
C3 每周周报（[spec](plans/active/phase2-c3-weekly-digest/spec.md)）。

| 项 | 结果 |
|----|------|
| 统计 | `collectWeeklyDigest` 只读查询 tasks / tracer `run_failed` / audit `approval.requested`，输出完成、待办、失败、审批四项数字 |
| 渲染 | `renderWeeklyDigest` 纯函数；手动 `/周报` 与自动推送共用，空周输出「没有可汇总的记录」 |
| 手动 | `/周报`（别名 `/weekly`）在 LLM 之前拦截，不消耗模型调用 |
| 自动 | `weekly-digest-worker` 按星期 + `HH:mm` + 10 分钟窗口触发；同日 audit 去重；空周不推送 |
| 失败 | 查询/发送失败回复「周报生成失败：<原因>」并写 `weekly_digest.failed` audit |
| 边界 | 默认关闭（`BUTLER_V5_WEEKLY_DIGEST_ENABLED=0`）；无 schema 变更、只读、不改任务/Run/审批状态 |

验收证据（2026-11-23 复跑）：`pnpm test` 288 文件 / 2,480 通过 / 2 skipped；
`pnpm typecheck` / `pnpm lint` / `pnpm format:check` 全绿，0 warning。
新增用例覆盖：四项统计口径与时间窗、空周、渲染结构、手动命令、同日去重、
发送失败/查询失败审计、开关关闭。

---

## Phase 4 — 真实开发能力验证（✅ 2026-11-23，补充验证 2026-11-24）

**目标**：用 Butler / WFXM 通过真实 LLM 从零开发一个实际可用项目，验证
「对话 → 写文件 → 审批 → 运行 → 浏览器验收」闭环。

**选型**：Ledger Lite 本地个人记账 Web 应用（零第三方依赖；Node 内置 HTTP +
JSON 持久化 + 原生前端）。规格与证据见
[`plans/active/phase4-real-project-2026-11-23/spec.md`](plans/active/phase4-real-project-2026-11-23/spec.md)。

| 项 | 结果 |
|----|------|
| 真实模式 | Demo 控制台新增 `BUTLER_V5_DEMO_REAL_LLM=1` + `BUTLER_V5_DEMO_WORKSPACE`；默认脚本模式与 4 个 E2E 不变 |
| 开发过程 | 全程通过浏览器控制台发送需求；`write_file` / `run_command` 逐项审批；真实模型生成 7 个源文件 + 2 个测试文件 + README |
| 项目自测 | 首轮 `npm test`：25 / 25；开放任务新增奶茶账本后 40 / 40 |
| 浏览器验收 | 3 笔录入 → 收入 5,000.00 / 支出 88.50 / 结余 4,911.50；分类筛选 1 行；删除后 2 行且支出 38.50 |
| 导出 | `/api/export.csv` 返回 `text/csv`、正确文件名与 2 行数据 |
| 开放任务 | 仅用模糊需求「加一个奶茶账本」驱动 WFXM 自行实现：首页新增本月杯数 / 花费 / 均价 + 6 个月趋势，新增 15 个测试 |
| 第二项目 | `projects/wakeup-cli`：一句模糊需求 → WFXM 先追问形态与时间 → 自行实现打卡 CLI；打卡 / 改时间 / 连续天数均验证通过，Ledger Lite 未受影响 |
| Git 身份 | 沙箱内注入宿主全局 `user.name/email`，`git init/add/commit` 实测作者正确；新增 4 条单测 |
| 真实微信 | 2026-11-24 10:26 收到 owner 消息，执行 `list_dir projects`，runId `80389008…`，`run.succeeded`；回复列出 7 个项目目录 |
| 网关重启 | 2026-11-24 10:29 重启 `butler-v5-gateway`，`/healthz` 与 iLink 健康检查正常，Git 身份修复已上线 |
| 浏览器真实 LLM 复验 | 2026-11-24：Demo 控制台 4521 真实 LLM 模式，一句模糊需求生成 `projects/water-cli/tools/water-cli/water.js`（282 行），`write_file` + `run_command` 两轮审批均通过；独立复跑 add/today/week/undo/goal/非法输入全部正常；发现沙箱 HOME 为临时目录导致默认数据不跨轮持久化 |
| 真实微信开发闭环 | 2026-11-24：dev_task → 委派 executor → 子代理 `write_file` 待审批 → owner 回「确认」→ `projects/wechat-check/hello3.txt`（内容 `wechat-ok-3`）落盘；子代理审批回退修复生效 |
| 验收 harness 对齐真机 | 2026-11-24：`makeAcceptanceApp` 新增 `intake` 选项，acceptance 可走真实分类/委派路径；新增 2 条确定性用例覆盖默认 dev-session 批量授权、关闭两层开关后的子代理待审批 + 父会话「确认」落盘 |
| Demo 对齐真机 | 2026-11-24：真实模式默认开启 intake 与 subagent worker（`BUTLER_V5_DEMO_INTAKE=0` 可关回）；控制台聊天框支持发「确认」；Playwright 5/5 通过，4521 已重启验证 |
| 回归 | `pnpm test` 2,483 通过；1 个超时用例单独复跑通过；typecheck / lint / format 全绿 |

过程中发现并修复：

1. Node 22 下 `node --test test/` 会把目录当模块，WFXM 将脚本改为
   `node --test test/*.test.js` 后 `npm test` 通过；
2. 奶茶账本首版把 `pad2` 声明在 `state` 之后，初始化触发暂时性死区、首页按钮全部失效；
   用用户口吻反馈「页面没反应、控制台提到 pad2」后，WFXM 将 `pad2` 前移并补注释；
3. 沙箱 HOME 隔离导致 `git commit` 报 `Author identity unknown`，已改为注入宿主全局身份。

遗留 / 后续：wakeup-cli 自动测试已于 2026-11-24 补齐（`apps/cli/test/wakeup.test.mjs`，15 用例全过），
4521 控制台已可直连并完成复跑；CSV 金额
统一两位小数、编辑交易、分页与图表、多用户鉴权仍为可选后续。项目源码位于
[`projects/ledger-lite/`](../projects/ledger-lite/) 与 `projects/wakeup-cli/`。

---

## Phase 5 — 日志与轨迹信息收集体系 P0（✅ 2026-11-24）

**目标**：移动端窄通道下，后台失败/卡住/异常可事后定位。用户只看到
「错误码 + turnId 前 8 位」，Owner 可查全量 trace 与依赖诊断。规格见
[`plans/active/phase5-observability-2026-11-24/spec.md`](plans/active/phase5-observability-2026-11-24/spec.md)。

| 项 | 结果 |
|----|------|
| 错误码 | 新增 `E-LLM-01 / E-CTX-01 / E-TOOL-01 / E-POL-01 / E-RUN-01 / E-DB-01 / E-REQ-01 / E-INT-01` 注册表；未知异常统一 `E-INT-01` |
| 失败信封 | `[E-xxx · turn-172] 处理失败，已记录…`；原始异常/堆栈不再进入回复或 traces |
| turnId 贯穿 | inbound → `routeWechatIntake` / `runButlerLoop` → LLM step trace / 失败 run trace → 子代理 outbox payload / LLM trace → 审批恢复 trace |
| trace 双写 | `trace_events` 表（0018 迁移 + 5 索引）；`LocalTracer` 异步批量 sink（默认 50 条 / 2000ms），失败丢弃不阻塞主流程 |
| 退出与保留 | SIGINT/SIGTERM 先 flush 再关库；启动 + 每小时 prune（默认 30 天 / 20 万行，定时器 `unref`） |
| 健康检查 | `/healthz` 返回 db / outbox / approvals / runs / traces；DB 异常 503；历史无 db 的测试 wiring 降级为 ok |
| Owner 诊断 | 新增 `GET /v1/owner/diagnostics`；`GET /v1/owner/traces` 支持 `turnId` 并优先读持久化表 |
| 边界 | P1 范围见下节：微信诊断/日志指令与导出 CLI 已落地；卡住告警、控制台页、OTLP 外送仍未实现；无新依赖、未新增包 |

验证（2026-11-24）：`pnpm typecheck` / `pnpm lint` 全绿；Phase 5 相关 13 个测试文件
102 用例全部通过（domain error-codes / local-trace、runtime local-tracer、
persistence trace-store / migrations-registry、apps/api diagnostics /
owner-diagnostics / owner-traces / wechat-inbound-butler / wechat-inline-approval /
approval-resume / subagent-worker / routes）。

## Phase 5 — P1 观测入口补强（🟡 2026-11-25 部分完成）

**目标**：让 Owner 无需服务器日志即可自查系统状态与最近轨迹，并把 trace
导出为可附带的 JSONL。

| 项 | 结果 |
|----|------|
| 微信诊断 | `/诊断`（别名 `/diag`）：DB 延迟、待发/失败消息、最久待发、待审批、最近成功运行、trace 内存/待写/已存、保留策略 |
| 微信日志 | `/日志 [n]`（别名 `/logs`，默认 10 条、上限 50）：优先 `traceStore`，无 store 回落内存环形缓冲；每行 `时间 kind/name status [turnId前8位] [错误码]`，不含原始异常 |
| 命名 | `/状态` 已被项目概况占用，系统诊断使用 `/诊断`，避免破坏既有语义 |
| 鉴权 | fail-closed：须配置 `BUTLER_OWNER_WECHAT_ID` 且发件人在名单内；非 Owner 直接放行到普通对话 |
| 导出 CLI | `pnpm trace:export`：`--since/--until`（日期按 Asia/Shanghai 边界）、`--kind`、`--turn`、`--conversation`、`--limit`、`--out`，缺省写 stdout；`TraceListFilter` 增加 `sinceMs/untilMs` |
| 未做 | heartbeat 卡住告警（待阈值/告警渠道/静默期决策，已有 `/healthz` + 诊断兜底）；控制台诊断页（暂无 Web 消费方）；OTLP 外送、抽公共仓库（spec 明示暂缓） |

验证（2026-11-25）：`pnpm typecheck` / `pnpm lint` 全绿；新增
`wechat-observability-commands`（13 用例）、`scripts/trace-export`（7 用例），
`wechat-commands` 补入口链路 2 用例、`trace-store` 补时间窗 1 用例；
`pnpm trace:export` 空库与 `--out` 落盘实测通过。提交 `e9fa18a1`。

---

## Phase 6 — 闭环飞轮体系检查与验证（✅ P0 + P1 2026-11-25）

> 规格与任务：[`plans/active/phase6-loop-validation-2026-11-25/`](plans/active/phase6-loop-validation-2026-11-25/spec.md)

**审计结论**：六环节零件齐全，但审计前是「单向数据流 + 人工回填」，评分 10/25。

| 环节 | 审计前 | 问题 |
|------|--------|------|
| 使用 | 强 4/5 | 无纠错入口 |
| 信息收集 | 强 4/5 | trace 双写齐备，缺告警 |
| 分析 | 弱 2/5 | 周报读内存；失败事件谓词与真实 emitter 不符；默认关闭 |
| 反馈优化 | 弱 2/5 | `/记住` 绕过候选；门禁配置指向已删除目录；dev-verify 自指 |
| 测评 | 中 3/5 | clean HEAD 有 2 个红灯（时间炸弹）、format:check 已红、基线陈旧 |
| 回流 | 弱 1/5 | 线上 trace 无法转回归用例 |

**本阶段修复（P0）**

| ID | 断裂点 | 修复 |
|----|--------|------|
| P0-1 | 周报单测用真实时钟 + 写死 `NOW`，过一天必挂 | 新增 `auditWindowAroundNow()`，18→19 用例全绿 |
| P0-2 | 周报/`/usage` 只认 `step/run_failed`，真实 emitter 是 `run/finish|failure + error`，且读内存 | 新增 domain `isFailedRunTrace`；周报优先读持久化 `trace_events`，内存仅回退；`/usage` 同步修正谓词 |
| P0-3 | `config/quality-gate.json` 的 `wechat.cwd="butler-v5"` 已不存在 | 改为 `"."` + 真实门禁（typecheck/lint）；新增「配置 cwd 必须存在」守卫单测 |
| P0-4 | dev-verify 配置 cwd 缺失时 ENOENT | `resolveDevVerifyCwd` 不存在即回退 workspace root；补 3 个单测 |
| P0-5 | `/记住` 直接写 confirmed，候选/自动提升链空转 | 改为写 `candidate` 并提示「确认记忆」；补全 记住→候选→确认→召回 链路测试 |
| P0-6 | 分析环节生产未开、文档缺失 | `ENV.md` §15.1「闭环所需开关」；校正 `BUTLER_V5_TRACE` 默认值 |
| P0-7 | 线上失败无法回流测评 | 新增 `pnpm trace:to-scenario --turn <id>`，生成 JSON + `describe.skip` 测试骨架到 `drafts/`，不自动入库 |

**本阶段加强（P1，简化版）**

| ID | 内容 | 落点 |
|----|------|------|
| P1-1 | 诊断心跳告警：db down / outbox failed / trace dropped / 失败数超阈值 / 基线过期，微信推送 + 6h 静默 | `observability-heartbeat.ts`，`index.ts` 启动 |
| P1-2 | 失败聚类（错误码 × 工具）：`/诊断` 与 `/周报` 新增一行摘要 | `failure-clusters.ts` |
| P1-3 | 基线保鲜：`/诊断` 显示录音年龄与过期状态（默认 30 天） | `eval-baseline.ts` |
| P1-4 | 纠错入口：`/纠错 <内容>` → candidate + audit `memory.correction` | `wechat-memory-commands.ts` |
| P1-5 | 复盘队列：`/复盘 [n]` 列失败 turn，`/转用例 <turnId>` 生成回归草稿 | `wechat-replay-commands.ts` |

**验证（2026-11-25 复跑）**

| 项 | 结果 |
|----|------|
| `pnpm test` | 301 文件（300 通过 / 1 skipped）/ 2,577 通过 / 4 skipped（0 failed） |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | 全绿，0 warning |
| 定向回归 | weekly-digest / wechat-commands / quality-gate / dev-quality-gate / trace-to-scenario / commands-approval 共 61 用例通过 |
| P1 定向回归 | failure-clusters / eval-baseline / replay / heartbeat / diagnostics / observability / digest / memory 共 77 用例通过 |
| CLI 实测 | `pnpm trace:to-scenario --help` 正常；未知 turnId 中文报错并 exit 1 |

**遗留**：`systemd` 单元内明文 API Key 建议迁入 `EnvironmentFile`；告警静默状态为进程内存
（重启后同一异常会再推一次，属简化取舍）。

---

## Phase 7 — 用 WFXM Web 对话驱动真实仓库开发（✅ 2026-11-30）

### 目标与验收口径

在真实仓库 `XiaZiHunDun/LingWen`（Next.js + better-sqlite3）上，由 WFXM 的 Web 对话完成设计、编码、构建与浏览器验证；owner 只做启动、只读核查、门禁、curl 与 Playwright。验收 A1–A5 见 [`plans/active/phase7-real-repo-loop-2026-11-25/README.md`](plans/active/phase7-real-repo-loop-2026-11-25/README.md)。

### 结果

| 项 | 结果 |
|----|------|
| WFXM 闭环缺陷 | 45 项（F1–F45），覆盖委派/子代理、工具与编辑、可观测与 Demo、产品交互 |
| LingWen 里程碑 | M1–M5 全部达成，并由批次 A–AW 推进到可日常写作的产品 |
| WFXM 回归 | 302 文件通过 / 1 skipped；2646 passed / 5 skipped；typecheck 全包通过 |
| 验收场景 | 58/58（生成物 `_analyze.md` 不入库） |
| LingWen 回归 | 218/218；typecheck、clean build、真实 LLM 烟测、Playwright 均通过 |

### 本阶段闭环的代表问题

| 问题 | 结果 |
|------|------|
| 模型把决策标签当工具、未知工具反复空转 | 未知工具错误附可用工具名 + 近似名提示，决策标签给出正确工具指引 |
| 子代理写一个文件就收工 / 任务被截断到 200 字 | 重写子代理 prompt；outbox 任务全文透传；完成前要求工具核对 |
| 子代理预算固定 5 轮、20 次工具调用中途耗尽 | 主循环轮次可配；子代理拆为 20 轮 / 40 次工具调用 |
| 审批后不续跑、命令超时杀不掉孤儿构建 | 写类审批保留 exec 工具续跑；长任务 120s；进程组整组回收 |
| 重复派发、假成功、失败不可诊断 | 派发去重（含执行中）、完成回复附落盘证据、失败信封带错误码与最后一步 |
| Demo 黑盒、子代理仍在跑却已返回 ok | `GET /demo/api/status` + `/demo/api/messages`，前端轮询渲染 |

### 收尾清理

- 删除死代码 `findRecentlyCompletedDuplicate`、`enrichSubagentDevReply`；
- 删除生成物 `tests/acceptance/scenarios/_analyze.md` 并加入 `.gitignore`；
- 新增阶段收尾报告，冻结 spec/tasks；后续 WFXM 问题进入新阶段计划。

### 遗留与风险（不阻塞收尾）

| 项 | 说明 |
|----|------|
| Demo chat 提前返回 | 后台子代理仍在跑，调用方需轮询 `statusUrl` |
| 主代理无 `list_files` | 真实工具为 `list_dir`，已修 prompt 并保留近似名提示 |
| `E-LLM-01` 间歇失败 | 上游偶发超时/断连；子代理自动重试一次且不重复写盘 |
| 验收依赖真实 LLM | 离线 fixture 可跑，但真实仓库闭环仍以 4522 + 真模型为准 |

LingWen 产品待完善项（鉴权/备份、卷目标字数与排序、上下文智能裁块、人物关系深度视图等）已记录在其仓库 `docs/STATUS.md`（卷实体表与卷简介已落地 lab `084f286a`）。

## Phase 20 — 管家输入用例覆盖（✅ P0 + P1 2026-12-16）

### 目标与验收口径

用 150 条真实输入语料（生活 90 / 开发 52 / 安全 8）驱动管家层补齐能力缺口：
每条用例在 `gaps` 为空时视为 `supported`，由场景 23 锚定基线并校验「无孤儿缺口」。
spec：[`plans/active/phase20-butler-input-coverage-2026-12-16/spec.md`](plans/active/phase20-butler-input-coverage-2026-12-16/spec.md)。

### 结果

| 项 | 结果 |
|----|------|
| P0 插件 | `capability_gap` 信封、`remember`、`todo_*`、`calendar_*`、附件读取、`start_task(mode)` 只读收窄 |
| P1 提醒增强 | `repeat=weekdays`（跳过周末）、`repeat=monthly`（`day_of_month` 保留日期，短月夹月末、次月回到原日期）、`repeat=yearly`（`month_of_year` + `day_of_month` 保留锚点，`advance_days` 支持提前提醒） |
| P1 本地记账 | `ledger_add/query/summary`、`budget_set/status`、`subscription_add/list/update`（金额以分存储） |
| P1 本地生日 / 库存 | `birthday_add/list/delete`（生日档案 + 关联年度提醒，默认提前 3 天）、`inventory_add/list/update/delete`（库存/冰箱记录 + 过期排序与状态标注） |
| P1 条件触发本地子集 | `budget_set` 支持 `alertOnOverspend=true`，记账首次突破当月预算时创建一次性提醒（经提醒表与 worker 推送，同一预算当月至多一次）；`create_reminder` 支持 `repeat=interval` + `intervalMinutes`（1-1440）固定间隔提醒，错过多次从当前时刻重新计时；`create_reminder` 支持 `delayIfBusyMinutes`（1-240），触发时若本地日历有冲突日程则顺延并写 `reminder.deferred` 审计 |
| P1 本地健康档案 | `health_log` 手工记录饮水/体重/血压/睡眠/运动（按 owner 主体隔离，纯本地存储，不接外部运动设备）、`health_summary` 按周/月与类型汇总（合计/平均/最新值，输出明确标注仅来自本地手工录入） |
| P1 外部能力 | Git 平台读取 `git_list_issues/git_list_pull_requests/git_ci_status`、天气/AQI `weather_forecast/weather_air_quality` 走 MCP 只读桥（未挂载不注册，未授权/失败返回 `[暂不可用]`）；网页检索 `web_search` 为内置无 key 浏览器检索（Playwright/Chromium），不依赖搜索 API key |
| P1/P2 邮件（163 / IMAP/SMTP） | `email_search` / `email_read` / `email_draft` / `email_download`：只读检索与正文读取（不标记已读）、草稿写入并回显参数；`email_download` 按 uid + 附件序号/名称下载单个附件到本地下载目录（可选单层 `folder`，单附件上限 10MB）；`email_send` 只校验并暂存草稿预览，用户回复「确认发送」后由确定性 hook 经 SMTP 发出（10 分钟有效，回复「取消发送」取消，确认后写审计），模型不能自行确认；配置 `config.yaml` `mail`（含可选 `smtpHost/smtpPort/smtpSecure`）+ `credentials.yaml` `mail.password`，推荐 `wfxm mail setup` 交互配置（授权码不回显输入，支持常见服务商预设与自定义；`wfxm mail show` 脱敏查看），兼容 `DSH_WFXM_MAIL_*` 与 `~/.dsh/integrations/dsh-mail`；SMTP 默认由 IMAP host 派生（`imap.*`→`smtp.*`，465 SSL / 587 STARTTLS）；Python 标准库脚本打包到 `cli/dist/mail/`，Docker 运行时安装 `python3` |
| 语料基线 | 71/79 → 95/55（P0）→ 97/53（提醒）→ 103/47（记账）→ 108/42（Git + 天气/AQI）→ 110/40（网页检索）→ 112/38（生日 + 库存）→ 118/32（邮件只读 + 草稿）→ 119/31（邮件附件下载）→ 121/29（邮件确认发送）→ 125/25（本地健康档案）→ 127/23（条件触发本地子集）→ **128/22**（忙时顺延提醒） |
| 回归 | `pnpm test` 402 文件 / 3519 passed / 36 skipped（P1 记账基线）；后续 MCP 能力以 PR CI 6/6 为准 |

### 产品决策（2026-12-16）

1. 外部数据类（天气/地图/POI/搜索/邮件/交通/Git）优先 **MCP 接入**，内置不持有第三方 key；网页检索例外：`web_search` 采用内置无 key 浏览器检索（Playwright/Chromium），移除 Tavily key 与 Firecrawl `firecrawl_search` 映射，尽量不增加需用户填写 key 的配置。
2. 邮件 = 只读 + 草稿，内置不发信；发送留到 P2 的二次确认链路。
3. 健康档案改为本地手工记录 + 本地汇总（不接入外部运动设备或健康平台，输出标注数据来源）；条件触发只做本地可判定子集（预算超支提醒、固定间隔提醒、本地日历忙时顺延），依赖天气/邮件/位置事件流的用例仍暂缓。

### 遗留与风险

| 项 | 说明 |
|----|------|
| 外部副作用 | 邮件发送（`email_send`）已落地：暂存预览 + 用户回复「确认发送」后经 SMTP 发送并写审计；其余 `im_send` / 预订 / 支付 / 智能家居等仍保持 planned（草稿 + 参数回显 + 显式确认） |
| P1 剩余外部能力 | 邮件只读 + 草稿 + 附件下载 + 确认发送已接入（163 / IMAP/SMTP）；地图/POI/交通暂缓（不引入需 key 配置）；天气/AQI、Git 平台读取走 MCP，网页检索为内置无 key 浏览器检索，未挂载时仍以「未接入」信封兜底 |
| 健康档案 | `health_log` / `health_summary` 只支持本地手工记录与本地汇总（按 owner 隔离），不接外部运动设备/健康平台；暂不支持修改/删除历史记录 |
| 条件触发 | 预算超支提醒（用例 50）、固定间隔提醒（用例 61）与忙时顺延提醒（用例 6）已落地；依赖天气/邮件/位置事件流的 30/34/36/68 仍为 planned |
| MCP 生产启用 | 需显式配置 `BUTLER_V5_MCP_ENABLED=1`、manifest、只读工具白名单与渠道 allowlist；内置不持有第三方 key |
| 冻结基线 | `butler-runtime.ts` 仍为 1912 行，新增能力全部走 `extra-tools` + descriptor |
| 金额精度 | 账本一律以「分」整数存储，展示层再转元 |

---

## Phase 21 — 任务层输入覆盖与边界收口（✅ P21-A/B/C 2026-12-17）

> spec：[`plans/active/phase21-task-layer-input-coverage-2026-12-17/spec.md`](plans/active/phase21-task-layer-input-coverage-2026-12-17/spec.md)

### 目标与验收口径

回答三问：任务层输入有哪些类别、每类当前能否正确处理、卡在哪个门；把 P12 设计 vs 当前实现的差距收敛成可枚举清单（要修 / 不修 / 设计内边界）；建立与 P20 同款的任务层可执行覆盖基线（纯数据语料 + 契约测试）。

### 结果

| 项 | 结果 |
|----|------|
| P21-A（G1/G2 可观测性） | `snapshot.lastTrace`（≤40 条）+ `task_log` 优先 trace；`snapshot.tests` + `ButlerTaskRef.tests` 透传，完成通知带测试摘要 |
| P21-B（G3/G4 边界） | 子代理每父任务 ≤3（硬编码，超额抛「已达上限」）；`cancel` 对齐 P12 D2：`runner.cancel()` 回 `idle`、保留转录、`lastTurn=cancelled`、`outcome=dropped`、可 `/continue`/`/retry`；`close` 仍为管理性删除 |
| P21-B 回归修复 | `runTurn` 开始时与 `pauseRequested` 一并复位 `cancelRequested`，避免取消后继续的新回合被再次误判为取消 |
| P21-C（覆盖基线） | 语料 `tests/eval/corpus/task-layer-cases.ts` 44 条（5 组 / 5 触发 / 8 工具）；契约测试 `tests/eval/scenarios/24-task-layer-coverage.test.ts`（planned=0 + 高风险断言）；docs 同步 |
| 冻结基线 | `butler-runtime.ts` 保持 1911 ≤ 1912 行 |
| 验证 | `pnpm typecheck` 8 包、`pnpm verify:static` 全绿、`pnpm verify:butler` 全过；受影响 3 文件 104 用例通过；全量 eval 7 文件 31 用例通过 |

### 边界与遗留

| 项 | 说明 |
|----|------|
| 明确不做 | 能力租约细化、审批双轨合并、cron `schedule-run` 迁入任务层、Procedure DAG/并行、渠道斜杠命令下沉、任务层直连 MCP 副作用工具、附件投递（均为另行立项/既定设计，见 spec §9） |
| 语料运行时断言 | 场景 24 以结构基线 + 1 条派发端到端断言（管家 → `start_task`）为主；任务层自身门禁（审批/取消/子代理上限/工具门禁/恢复）由任务层单测锁行为 |

### 真实链路冒烟（一次性，2026-12-17）

用本机 `~/.config/wfxm/config.yaml`（minimax / `deepseek-flash`）投影环境变量后，一次性复跑两条真实 LLM 链路（非 PR 门禁）：

| 命令 | 首次结果 | 修复后结果 |
|------|----------|------------|
| `pnpm verify:butler:real` | 失败：任务场景 404（nginx） | **通过**：3 场景 / 9 轮全过（管家对话、列目录、读 README 均真实完成） |
| `pnpm test:e2e:real` | 2 条失败：写文件/执行命令均断言首轮 `WaitForApproval` | **通过**：2/2（测试已改为「任务层委派 → 轮询任务状态 → 确认 → 校验写入/输出」；写文件任务暂停后确认落盘，命令输出 `wfxm-run-ok` 回流） |

冒烟暴露并修复两处真实缺陷：

1. `packages/runtime/src/execution/pi-model.ts`：任务层 `baseUrl` 先 `stripV1` 再交给 OpenAI SDK，SDK 直接拼 `/chat/completions` 导致 `/v1` 缺失 404；改为按 `presetChatPath` 保留 `/v1`（自定义 chatPath 如智谱保持原样），单测同步补自定义网关用例。
2. `scripts/chat.ts` + `tests/acceptance/harness.ts`：`--real` 在 app 装配后才写 `BUTLER_V5_PROJECT_ROOTS`/`BUTLER_V5_WORKSPACE_ROOT`，provider 已捕获临时空目录；改为装配前确定工作区并向 `makeAcceptanceApp` 传 `workspaceRoot`（外部传入不删除）。

验证：`pnpm typecheck` 8 包通过；`pi-model.test.ts` 6 用例、`tests/acceptance/scenarios/realistic.test.ts` 45 passed/19 skipped；`pnpm verify:butler:real` 通过；`pnpm test:e2e:real` 2/2 通过（非门禁）。另：`tests/e2e-real/real-llm-dev-loop.test.ts` 已适配任务层委派异步架构（经任务层端口轮询状态/审批），第 3 项真实 LLM 开发任务基准已记入 `docs/TODO_DEFERRED.md` §5.2（延后）。

### 单仓库功能验证（2026-12-17）

范围：WFXM 单仓库默认模式（不接 agent-rag 外部共享记忆；共享记忆生产对接按 owner 决定后置）。

| 项 | 命令 | 结果 |
|----|------|------|
| 静态门禁 | `pnpm verify:static` | ✅ 通过（audit 412 文件 / 3313 用例，internal-only 55/57） |
| 全量单测 | `pnpm verify:unit` | ⚠️ 全量并发下出现超时类 flake；失败文件逐文件复跑全部通过（见下） |
| 集成/验收/Demo E2E | `pnpm verify:integration` | ✅ integration 2/2；acceptance 11 文件 79 passed / 31 skipped；Playwright 2 passed / 3 skipped（3 条为 P19-C 已退役的 `test.skip`） |
| 管家场景包 | `pnpm verify:butler` | ✅ 通过 |
| Eval 套件 | `pnpm vitest run tests/eval` | ✅ 7 文件 31 passed |
| 打包/安装/发版资产 | `pnpm verify:package` | ✅ 通过（build 13.9mb、npm-smoke、service templates、install tarball、release assets 8/8） |
| 部署契约 | `pnpm test:deploy:contract` | ✅ 3 文件 17 passed |
| 本地网关 smoke | `XDG_CONFIG_HOME=<空目录> bash scripts/cutover/ci-smoke-regression.sh` | ✅ 通过（L0 verify、WS handshake、commands / surface / product-contract / slack / telegram / mcp(stub) / memory / ingest） |
| 真实链路（非门禁） | `pnpm verify:butler:real`、`pnpm test:e2e:real` | ✅ 3 场景 / 9 轮、2 passed（见上节） |

说明：

- 全量单测反复跑时，高并发下会有超时类用例波动（`pi-native-tools`、`pi-task-runner`、`dev-quality-gate`、`workspace-tools.bubblewrap`、`db-open`、`driver-contract`、`realistic` 等）；逐个文件复跑均通过，非确定性功能失败。
- 修复一处测试隔离缺陷：`cli/src/deploy-ops.test.ts` 的 `fileEnv` 未隔离 `HOME/XDG_CONFIG_HOME`，本机 `~/.config/wfxm/config.yaml` 泄漏导致 3 条 `runDoctor` 用例失败；隔离后 32/32 通过。
- 结论：单仓库确定性门禁、集成/验收、管家场景、eval、打包安装、本地网关 smoke 与真实链路均已通过；共享记忆生产对接按 owner 决定后置，P20 剩余 22 条 planned 外部能力仍按既定边界暂缓。

### 任务层追加收口与 Owner 决策（2026-12-17）

- 审批软暂停：`paused` 且无 `pending` 时不误报「无需重复审批」，WeChat 审批路径与 `butler-runtime` 统一引导发送「继续」或「重试」恢复；`pi-task-adapter` 保留 `duplicate` + `status=paused`/无 `pending` 供上层区分（不改端口契约）。`butler-runtime.ts` 保持 1911 ≤ 1912 行。
- 审批并发准入核对：`admit()` 在项目忙/全局上限满时抛 `ButlerTaskAdmissionError`，仅同一任务已预留时返回 `false` 走 `duplicate`；新增 adapter 回归测试锁定该行为。
- `pi-model` 补自定义 gateway 已含 `/api/v1`（含尾斜杠）路径用例；测试夹具补齐 `pending` 字段。
- 验证：审批/任务层相关 4 文件 126 用例通过；`pnpm typecheck`、`pnpm format:check`、`pnpm lint`、`pnpm verify:static`（internal-only 55/57）、`pnpm verify:butler`（13 轮）全部通过。
- 提交/PR：分支 `fix/task-layer-verification-hardening`（含 P21 与任务层 7 个提交 + 本文档更新），PR #69 待 CI 6/6 后 squash 合并。
- **Owner 决策（2026-12-17）**：以下方向**均先不做**，保持暂缓/后置，不主动排期；仅在 owner 明确解冻（Phase 15 需单独批准）后另开批次：
  - P20 剩余 22 条 planned（地图/POI/交通、条件触发 30/34/36/68）
  - P2 其余外部副作用（`im_send` / `booking` / `payments` / `smart_home` 等；解冻后仍须草稿 + 参数回显 + 显式确认）
  - Phase 8 共享记忆生产对接（`http → durable → off`）
  - Phase 15 三项（代码插件执行 / 策略编辑 UI / 远程 registry）
  - 真实 LLM 开发任务基准按 `TODO_DEFERRED.md` §5.2 触发条件延后
- 结论：当前无待办项；新批次等 owner 撞点/解冻。



## Phase 22 — 全方位测试验证机制（✅ P22-A/B/C/D 2026-12-18）

> spec：[`plans/active/phase22-verification-mechanisms-2026-12-18/spec.md`](plans/active/phase22-verification-mechanisms-2026-12-18/spec.md)

### 目标与验收口径

在缺少规模化真人使用反馈的前提下，用「语料矩阵 + 采样判分 + 失败闭环 + 自适应模拟」四件套，把理解正确性（工具选择）、体验问题（耗时/冗余/token/质量）与偶发边缘缺陷前置到可重复、可度量的验证里。

### 结果

| 项 | 结果 |
|----|------|
| P22-A（PR #80） | `tests/eval/tool-selection.ts` 判分纯函数（recall/precision/exact）+ `BUTLER_INPUT_VARIANTS` 16 条表面变体 + `pnpm eval:tool-selection` runner；契约测试场景 25 |
| P22-B（PR #81、#85–#88） | 体验指标 + 共享采样 `tests/eval/sampling.ts` + 合成 gate `tests/eval/gate.ts` + `pnpm eval:gate`（advisory 默认，`--strict` 违例退出 2）+ `.github/workflows/eval-gate.yml`；契约测试场景 26 |
| P22-C（PR #82） | `trace-to-scenario` 证据断言草稿 + `failureClusterKey` 下沉 domain + `/复盘` → `/转用例` 闭环；脚本不改期望、不自动放行 |
| P22-D（PR #83、#84） | human-sim 语料驱动（`--corpus`）、失败变体重试（工具轨迹 recall 失败与 judge 失败均触发，重试轮复核工具轨迹）、回归注入（`<out>/regressions/` + drafts）；`--only/--sample/--seed`；离线 14 用例 |
| 评测环境保真（PR #85–#87） | 每样本独立环境：fixture 工作区（README/package.json）+ MCP 只读 stub（`open_meteo`/`github` 各 8 工具）+ 确定性邮件 stub + 固定时钟 `2026-12-17T02:00:00Z`（周四 10:00 Asia/Shanghai）+ 基线日历 2 / 待办 3 / 提醒 1 / 账本 1；`eval-gate` 的多轮体验指标取单轮最大值、耗时用 `performance.now()` |
| 口径修订（2026-12-18） | `allowExtra` 声明合法附带只读工具（不计 precision 惩罚、不破坏 exact，`strictExact`/`strictExactRate` 保留严格口径供报告观察）；`repeatedToolCalls` 改为优先统计 runtime `tool:<name>:duplicate`（同名同参重复）；新口径 MiniMax 单轮复跑 `eval:gate` `recall=94.4% / precision=98.8% / exactRate=88.9% / strictExactRate=55.6%`、`PASS`（0 违例，`maxRepeatedToolCalls=0`，P50=4.1s / P95=17.6s）；gate 阈值不变、仍 advisory |
| 真实基线（2026-12-18，27 条） | MiniMax 国内区 `deepseek-flash`：`eval:tool-selection` `recall=98.1% / precision=76.6% / exactRate=55.6%`；`eval:gate` 6 轮仅 1 轮 PASS（`100% / 83.6% / 70.4%`），其余 5 轮 FAIL（precision/exact 边界与 `repeatedToolCalls`），真实耗时 P50≈3.8–4.6s / P95≈14.9–23.3s；human-sim `--corpus --sample 3 --seed 1` `passed=10/11`（`corpus-144-tools` 漏 `recall_durable_memory`）；`--only corpus-144` 3 轮复跑工具轨迹 3/3 稳定失败、judge 2 FAIL / 1 PASS |
| 记忆接入修复（2026-12-19） | corpus-144 漏调根因是 human-sim 网关 `BUTLER_V5_MEMORY_MODE=off` 隐藏 `recall_durable_memory`（eval 环境也未接记忆）；已改 `local`（独立 `memory.json`）并同步 `eval-environment`，语料 #144 加 `allowExtra: ["recall_history"]`。修复后 corpus-144 3 轮最终全过；`eval:gate` 2/3 全绿（第 3 轮 `recall=89.5% < 90%`）。随后收敛重复历史工具：模型面隐藏 `recall_history`、统一用 `session_search`（保留兼容分发，调度/微信白名单补 `session_search`）；corpus-144 新构建 3/3 首轮全过，`eval:gate` MiniMax 连续 3 轮 + DeepSeek 连续 3 轮全绿（0 违例，`maxRepeatedToolCalls=0`），工作流已切 `--strict`（blocking） |
| 验证 | 各 PR `verify:static` 全绿（internal-only 55/57）、CI 6/6 通过；评测离线单测与验收测试通过 |

### 边界与遗留

| 项 | 说明 |
|----|------|
| gate 升级 blocking（2026-12-19） | 按 spec §4.2.3，连续 3 轮全绿达成（MiniMax 3 轮 + DeepSeek/工作流同款 3 轮，0 违例、`maxRepeatedToolCalls=0`），`.github/workflows/eval-gate.yml` 切 `pnpm eval:gate -- --strict`（blocking）；默认阈值未放宽、未改语料期望 |
| eval-gate 默认 MiniMax + 独立开关（2026-12-19） | `.github/workflows/eval-gate.yml` 门控改为独立仓库变量 `EVAL_GATE_ENABLED=true`，默认 MiniMax 通道（`MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY`，模型 `deepseek-flash`，显式 `*_PROVIDER=minimax`）；`eval:gate` 探测模型 key 忽略空串；外部评测 `.github/workflows/eval.yml` 保持 `AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY` |
| 口径已修订（2026-12-18） | `allowExtra` 合法附带只读工具不计 precision 惩罚、不破坏 exact（`strictExact` 仅供报告观察）；`repeatedToolCalls` 按同名同参 `duplicate` 统计；仍不改 gate 阈值 |
| 模型侧差距 | `v-mul-01`/`v-typ-02`/`v-col-03`/`v-ref-02` 等属模型行为或歧义追问，不是评测环境缺工具 |
| 重复历史工具已收敛（2026-12-19） | `recall_history` 从模型工具面隐藏，统一用 `session_search`；保留内部兼容分发；`SCHEDULE_SAFE_TOOL_NAMES` / `WECHAT_CORE_TOOL_NAMES` 补入 `session_search` |
| 暂缓未启动 | P20 剩余 22 条 planned、P2 其余外部副作用、Phase 8 共享记忆生产对接、Phase 15 三项、真实 LLM 开发任务基准（owner 2026-12-17 决定） |

---

## 实时对话驱动开发闭环（✅ 2026-12-22 → 2026-12-24，PR #94–#137，rc.33–rc.47）

> 手册与踩坑：[`testing/live-dialog-simulation.md`](testing/live-dialog-simulation.md)；交接状态见 [`HANDOFF.md`](HANDOFF.md)。

### 做法

在隔离环境（`scripts/acceptance/live-dialog/lab.mjs` + `say.mjs`，独立 PGlite/端口 3360/3361/9960、mock iLink）中模拟主人与 WFXM 真实对话，驱动开发灵文项目（worktree `/tmp/lingwen-wfxm-lab`，分支 `wfxm-lab-20261221`，原仓 `WFXM` 分支未改动），把实际使用中暴露的问题逐个修复、发版、部署并在隔离环境复测。

### 修复与验证

| 版本 | PR | 内容 | 验证 |
|------|----|------|------|
| rc.35–rc.37 | #105 / #107 / #109 / #111 | 审批预览默认开启与只读提示、中文计划句/继续任务反馈/审批误判/完成通知格式、继续/重试后台通知与任务诊断、实时对话测试手册与驱动脚本 | 隔离环境逐项复测；PR CI 7/7 |
| rc.38 | #112 | 继续/重试任务接入后台通知并增强任务诊断 | 隔离复测 8 项通过 |
| rc.39 | #114 | `pi-native-tools.ts` read 分页/字节预算与 16MB 硬上限、edit 大文件小片段；`task-context.ts` 摘要记录已涉及文件；`pi-task-runner.ts` 剩余 ≤25%（封顶 8 次）预算提醒；`approval-preview.ts` 临时补丁文件标注与目标解析；`pi-task-prompt.ts` 强化 | 大文件 5455 行 read/edit 正常，审批减少（2 任务 3 条正常 edit 审批、0 条补丁审批）；灵文提交 `30a921d0` |
| rc.40 | #116 | `task-context.ts` 压缩摘要固定保留原始任务目标（1500 字）、所有被丢弃用户消息、先前摘要（900 字），摘要容量 4000；`pi-task-prompt.ts` 压缩后以「任务目标」为唯一依据 | 隔离复测（minimax）：导出 Markdown 任务压缩 dropped=55 后目标完整保留，5 项落实，灵文测试 338/338；只读分析任务 0 改动 0 审批 |
| rc.41 | #118 | `pi-approval-policy.ts` 将 `-delete\b` 收窄为 `(?:^|\s)-delete(?:\s|$)`，避免文件名含 `-delete` 误触发审批 | `pi-task-runner.test.ts` 73 passed；CI 7/7；已部署生产 |
| rc.42 | #121 | `pi-native-tools.ts` 的 `edit` 新增 `edits[]` 多处原子替换（上限 20 处，内存中整批校验后落盘），解决 5 个小文件触发 13 次零碎审批；审批策略同步扫描 `edits[]`、多处预览文案、任务提示词引导合并调用 | 定向 113/113；隔离复测：`docs/STATUS.md` 两处修改仅 1 次审批，预览「2 处修改，约 2 行」，diff 精确 |
| rc.43 | #123 / #124 | #123：`task-context.ts` 合并重复「审批已通过」续跑句为计数行、用户补充去重、真实目标提取跳过模板句、`content: undefined` 防御；#124：未配白名单时工具计数修复（不再显示「0 核心」）、`idle`+outcome 状态文案细化、单轮限 1 次拒绝提示澄清（`/workspace` 提示经核查生产代码已无硬编码） | 隔离复测：切项目显示「13 核心」；长任务压缩实际触发且无 `TypeError`；任务列表显示「已完成」 |
| rc.44 | #126 | iLink poller 按 1800 字分条顺序发送长回复（多条 `clientId` 加 `-pN`）；`truncateForReply` 边界感知截断（行边界优先、预算后 25% 内生效、避代理对、总长含通知不超上限）并同步 outbound-render 契约断言；`run-notify`/`reminder-worker` 分段改 `join("\n")` | 定向 139/139；CI 首跑因契约长度断言失败，修正后 7/7；隔离复测发现 legacy 拼接残余粘连 |
| rc.45 | #128 | `/v1/wechat/inbound` legacy 响应 `parts.join("")` 改 `join("\n")`——该响应形状即生产 iLink poller 的消费路径，其拼接在到达 poller 前吞掉行边界换行（实测详情单条内 `4 \|\| tests/...` 粘连） | 定向 136/136、HTTP 全目录 212/212；隔离复测：`/详情` 25 行表格完整、详情与主动推送两路径粘连特征均为 0、尾部完整 |
| rc.46 | #132 | 默认任务上下文预算 48_000 → 96_000 字符（两处 `DEFAULT_TASK_CONTEXT_MAX_CHARS` + 依据注释：全中文最坏约 104k tokens 含输出预留，仍在 128_000 窗口内；测试锁定同步 + 新增 48k–96k 不压缩回归用例；ENV/手册口径同步；owner 决策放宽默认） | 定向 103/103、静态门禁全绿；隔离复测：4 文件只读任务转录估算 78,021 字符（旧线之上、新线之下）`context:compacted` trace 为 0，只读无改动 |
| rc.47 | #136 | `pi-task-adapter.ts` 在 `detached: true` 模式下将 `approve(taskId, true)` 改为后台异步续跑（立即返回 `running`，后续暂停/终态由 `onSettled` 主动推送；拒绝保持同步；不改冻结文件 `butler-runtime.ts`），消除跨层长任务在确认后跑 build/test 超过 iLink 180s HTTP 超时导致丢完成通知的问题 | 定向 134/134、CI 7/7；rc.47 隔离复测：确认审批后毫秒级回执「已确认，继续执行」，后台跑完 `typecheck/test/build` 后由 `onSettled` 主动推送下一个审批与最终 `【任务完成】`，0 超时 |

灵文 lab 提交：`14d6a7e7`（编辑器状态徽标）、`5442c2d9`（删除单条版本快照）、`361f3fea`（导出单条版本快照为 Markdown）；2026-12-24 在 rc.46/rc.47 隔离环境连续完成实战并推送 `origin/wfxm-lab-20261221`：`0209438d`（卷定稿进度）、`59b476c3`（卷全书汇总与占比）、`eecd3ea6`（版本历史筛选）、`6471ca7a`（书架搜索筛选）、`0d6c6a78`（章节目录筛选）、`7ed51d50`（卷改名路由级集成测试）、`536ec834`（单章导出 Markdown）、`1bc26197`（设定集/大纲筛选 + 整书 Markdown ZIP 包导出）、`9c30e203`（编辑器 Markdown 预览）、`e9af6e37`（FTS5 全局搜索）、`2d375d48`（上下文设定/章节条目置顶与排除）、`0961b1c6`（STATUS 补交）、`b73f8dc7`（上下文注入字数预算面板）、`9ae2cc91`（本书 FTS 召回注入写作上下文）；此后本地上下文工程里程碑：`390bb929`（超预算自动裁块）、`39d939ae`（滚动摘要 + 全书 LLM 浓缩）、`cbce48cf`（刷新全书浓缩与统计）、`30af7679`（本卷 LLM 浓缩缓存）、`56edf073`（STATUS §6 对齐）、`368b5f37`（多卷上下文烟测）；2026-12-25 继续推送：`ab155a3b`（结构化记忆块）、`1816cc84`（浓缩缓存过期与刷新全书+本卷）、`1725117d`（时间线注入、已回收伏笔约定）、`31e6d302`（卷实体表/API/卷简介编辑）、`084f286a`（卷简介样式）。功能 HEAD `084f286a`，独立复跑 `pnpm typecheck` 通过、`pnpm test` 481/481、build 通过，lab worktree 干净并与远端同步。2026-12-24 在 `main`（rc.46）上触发 `Eval Gate #51511027284`（`--strict`）`PASS`（`cases=27 recall=94.4% precision=92.0% exactRate=81.5%`）。

### 生产部署（2026-12-24 核对）

- `current -> versions/0.1.0-rc.47`，3010/3011 网关运行中；`curl http://127.0.0.1:3010/health` 返回 `version: 0.1.0-rc.47`、db up。
- `config.yaml` hash `fc4d3633…`、`credentials.yaml` hash `eb059e07…` 未变（与 rc.39 部署时一致）。

### 遗留观察（2026-12-24 更新）

- 已修：零碎 edit 多次审批（#121 多处原子替换）、摘要重复「用户：审批已通过，请继续完成任务。」（#123 合并计次）、任务状态「待命」不一致/工具「0 核心」/`maxCallsPerTurn:1` 文案（#124）；`/workspace` 路径提示经核查生产代码已无硬编码，无需改。
- 已处理：默认任务上下文预算由 `48_000` 提升至 `96_000`（2026-12-24 owner 决策，rc.46 发版）——此前长只读任务最多观察到 9 次 `context:compacted` 且过线后几乎每轮重压缩；新默认在全中文最坏情形约 104k tokens（含输出预留），仍在 128_000 窗口内，超限摘要护栏保留。
- 已处理：灵文 lab 2026-12-24 rc.46/rc.47 实战及后续本地补齐（预算 `b73f8dc7`、FTS 召回 `9ae2cc91`、自动裁块 `390bb929`、滚动摘要/全书浓缩 `39d939ae`/`cbce48cf`、本卷浓缩 `30af7679`、STATUS `56edf073`、多卷烟测 `368b5f37`、记忆 `ab155a3b`、rollup UX `1816cc84`、时间线 `1725117d`、卷实体 `31e6d302`/`084f286a`）已推送 `origin/wfxm-lab-20261221`（功能 HEAD `084f286a`，481/481）；原仓 `/home/ailearn/projects/LingWen` 始终未改动，`WFXM` 分支仍为 `b87bc549`。

---

## 依赖升级、生产守护与 rc.65 发布（✅ 2026-12-30）

| 项 | 结果 |
|----|------|
| 依赖维护 | PR #101（GitHub Actions）、#103（minor 17 项；保留 pglite `0.2.17` override 并修 drizzle 0.45 cause 链）、#104（major 11 项：effect 4 / postgres 4 / Vitest 5 + Vite 8 / ESLint 10 扁平配置 / Hono 5 / commander 15 等；适配 `preserve-caught-error` 等新规则与类型检查耗时） |
| 发布 | PR #183 `chore(release): 0.1.0-rc.65`（CI 7/7）→ tag `v0.1.0-rc.65` → Release workflow 全部 job 通过 → 生产升级并验证（`version: 0.1.0-rc.65`、db up、3010/3011、iLink 同步正常）；随后 PR #184 移除 Firecrawl 并以 `0.1.0-rc.66` 发布到生产（升级前备份 `backup-wfxm-zero-rc15-pre-rc66-20261230.tgz`）；随后 PR #186/#187 合入并以 `0.1.0-rc.67` 发布生产（管家提示词与对话验收稳定性修复；升级前备份 `backup-wfxm-zero-rc15-pre-rc67-20261230.tgz`） |
| 生产运维 | 生产网关异常停止（pid 残留、日志停在 15:46、无 ERROR/FATAL）后恢复；迁移 systemd user service `wfxm.service`（`Restart=always`、`RestartSec=10`、Node v22.23.2、日志 `data/butler.log`，kill -9 后 11s 自动拉起）；新增 `wfxm-logrotate.timer`（每日 03:30，10M / 7 份 / copytruncate）；升级前备份 `backup-wfxm-zero-rc15-pre-rc65-20261230.tgz` |
| Firecrawl 移除 | 确认 Firecrawl MCP 需用户配置 `FIRECRAWL_API_KEY`，按 owner 决策不采用：移除 `firecrawl-mcp` devDependency、MCP/微信 allowlist 示例、`deep-research` 技能模板与项目示例引用；保留内置无 key `web_search` / `web_fetch` |
| 验证 | PR CI 7/7；Release workflow post-publish / upgrade-rollback 通过；生产 `/health` 与日志检查通过 |
