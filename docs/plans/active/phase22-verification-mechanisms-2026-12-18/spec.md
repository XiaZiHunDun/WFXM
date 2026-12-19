# Phase 22 — 全方位测试验证机制

> 日期：2026-12-18
> 范围：在没有真人规模化使用反馈的前提下，用「语料矩阵 + 采样判分 + 失败闭环 + 自适应模拟」四件套，把 bug / 体验 / 命令理解与工具选择正确性这三类问题，前置到可重复、可度量的验证里。
> 前置：
> - [`phase20 管家输入覆盖`](../phase20-butler-input-coverage-2026-12-16/spec.md)（150 条语料 + 场景 23，`tools`/`expect`/`gaps` 字段与方法论）
> - [`phase21 任务层输入覆盖`](../phase21-task-layer-input-coverage-2026-12-17/spec.md)（同款方法论：语料 + 契约测试 + 缺口晋升）
> - [`phase6 loop 验证`](../phase6-loop-validation-2026-11-25/spec.md)（`trace-to-scenario`、`failure-clusters` 的出处）
> - [`v5-real-llm-v8-iteration-2026-09.md`](../v5-real-llm-v8-iteration-2026-09.md)（真实 LLM recording / diff 的出处）

## 1. 目标

项目功能已基本就绪，但缺少规模化真人使用反馈，单靠开发自测抓不到三类问题：

1. **理解正确性**：真实用户的自然语言（口语、错别字、指代、多意图）是否被正确路由、是否选对工具；
2. **体验问题**：首响应、冗余啰嗦、token 成本、答案质量这些「能用但不好用」的维度；
3. **偶发/边缘缺陷**：多轮状态、失败恢复、副作用确认这些真人才能踩出来的 bug。

本 phase 用四件可复用、可度量、可进 CI 的机制，把上述问题在无人反馈下也能持续暴露并回灌成回归用例：

| 子批 | 机制 | 回答的问题 |
| --- | --- | --- |
| P22-A | 意图语料矩阵（意图 → 工具 → 多轮状态） | 真实 LLM 下工具选择是否选对（recall/precision/exact） |
| P22-B | 采样判分 + 体验指标 gate | 首响应/冗余/token/质量是否达标，能否挡发版 |
| P22-C | 失败 → 回归闭环 | 线上/真人模拟一次失败，是否自动变成可运行的回归场景 |
| P22-D | 自适应真人模拟器 | 模拟真人能否自动进化（语料驱动 + 失败变体 + 回归注入） |

## 2. 现状结论（2026-12-18）

### 2.1 已有资产（无需重建）

| 资产 | 位置 | 现状 |
| --- | --- | --- |
| 管家输入语料 | `tests/eval/corpus/butler-input-cases.ts` | 150 条（life 90 / dev 52 / safety 8，16 组）；`ButlerInputCase` 已含 `tools`/`expect`/`clarifyAbout`/`gaps`/`risk`/`state` 字段；`BUTLER_TOOL_CATALOG` 68 工具、`PLUGIN_GAPS` 12 缺口；supported 128 / planned 22 |
| 语料契约测试 | `tests/eval/scenarios/23-input-coverage.test.ts` | 只锁结构与基线（150/分布/工具引用/缺口无孤儿/风险门），另选 2 条 supported 用例走 scripted `runEvalScenario` |
| eval harness | `tests/eval/harness.ts` `runEvalScenario` | scripted adapter 驱动 `ButlerRuntime`，产出 `metrics.traces`（含 `tool:<name>:ok/error`）、`capabilityCalls`、`finalDecision` |
| 过程痛感探测 | `tests/eval/metrics.ts` `detectPainPoints` | loop-exhausted / tool-retry / decode-fail / stuck-loop / slow-loop / errors |
| 真实 LLM 录音/对比 | `scripts/acceptance/record-real-llm.ts` `diff-real-llm.ts` | recording + fixture diff（decision/approval/tool-count 三项），无体验指标 |
| 失败转场景 | `scripts/acceptance/trace-to-scenario.ts` | 失败 turn → draft JSON + `describe.skip` 骨架，**断言需人工补** |
| 失败聚类 | `apps/api/src/observability/failure-clusters.ts` | `error code × tool` 聚类，喂 `/诊断` 与周报 |
| 真人模拟套件 | `scripts/acceptance/human-sim/`（H1–H13） | 五类断言（deterministic / semantic-judge / dev-task-external-verify / safety-side-effect / negative-isolation），每场景独立微信用户；未接入任何 workflow |
| 外部评测 | `.github/workflows/eval.yml` | advisory，外部 `agent-eval` 仓库 + `AGENT_EVAL_ENABLED`，不参与 release needs |

### 2.2 缺口结论（本 phase 要补的）

1. **语料有 `tools` 字段但没有「真实 LLM 工具选择正确率」的 runner 与报告**——场景 23 只证明「机制能跑」，没证明「模型真选对」；也没有口语/错别字/指代/多意图的表面变体。
2. **体验维度基本空白**——`detectPainPoints` 只抓「过程痛感」，没有首响应阈值、冗余/token 成本、分项 rubric。
3. **失败闭环工具已存在但未串联**——`trace-to-scenario` 产出空断言草稿、`failure-clusters` 只出聚类文字，三者（trace / cluster / scenario）没有形成「一次失败 → 一条回归」的闭环。
4. **真人模拟器是静态的**——H1–H13 手写 mjs，失败后不会自我调整，也不会从语料/失败自动生成新场景。

## 3. 边界逐条确认（5 条）

| # | 边界 | 判定 | 理由与去向 |
| --- | --- | --- | --- |
| 1 | 真实 LLM 判分不进默认 `pnpm test` | **不默认** | 真实 LLM 有成本与网络波动，判分 runner 走 owner 显式触发（`record:real-llm` 同款），离线判分函数与契约测试进 CI |
| 2 | 语义质量 rubric 必须用 judge，不做无监督打分 | **确认** | 复用 human-sim 的 `judge.mjs`（OpenAI-compatible + `{pass,reason}` JSON），只做有监督判定 |
| 3 | 失败闭环「自动产出断言」≠「自动放行」 | **确认** | 证据断言由 trace 机械生成，最终期望仍需人工确认后从 `skipped` 转 `enabled`，避免把模型偶发抖动固化成错误基线 |
| 4 | 体验指标不重造 telemetry | **确认** | 复用 harness 已埋的 `firstResponseMs`/`elapsedMs` 与 `usage` 字段，不接 OTEL 管线 |
| 5 | 自适应模拟器不接真实微信/宿主 | **确认** | 沿用 human-sim 的隔离部署产物 + iLink mock，永不触碰真实渠道 |

## 4. 四机制设计

### 4.1 P22-A：意图语料矩阵（意图 → 工具 → 多轮状态）

把语料从「结构基线」升级为「真实 LLM 工具轨迹正确率」。

**4.1.1 工具判分纯函数**（`tests/eval/tool-selection.ts`，新增，离线可测）：

```ts
// 从 trace 提取去重工具名：/^tool:([a-z][a-z_0-9]*):(?:ok|error|duplicate)$/
function extractToolNames(traces: readonly string[]): readonly string[]

interface ToolSelectionScore {
  expected: readonly string[]   // 语料 tools
  actual: readonly string[]     // 实际调用（去重）
  matched / missing / extra
  allowedExtra: readonly string[] // allowExtra 声明且实际调用到的只读附带工具
  recall: number      // |matched| / |expected|（漏没漏关键工具）
  precision: number   // |matched| / (|matched| + |extra|)（合法附带只读工具不惩罚）
  exact: boolean      // 无 missing 且无 extra（allowExtra 口径）
  strictExact: boolean // 严格集合相等（exact 且无 allowedExtra），仅报告观察
}
function scoreToolSelection(expected, actual, options?: { allowExtra?: readonly string[] }): ToolSelectionScore
function summarizeToolSelection(scores): ToolSelectionReport  // cases / recall / precision / exactRate / strictExactRate
```

口径：**集合语义**，忽略调用次数与顺序；`exactRate` 为 gate 口径，语料可用 `allowExtra` 声明合法附带只读工具（必须 `sideEffect === "read"` 且不与 `tools` 重叠，变体继承父用例），这些工具不计 precision 惩罚也不破坏 exact；`strictExact`/`strictExactRate` 保留严格集合相等用于报告观察，不放宽 gate 阈值。

**4.1.2 表面变体语料**（`butler-input-cases.ts` 新增 `BUTLER_INPUT_VARIANTS`）：

```ts
type VariantKind = "colloquial" | "typo" | "reference" | "multi_intent"
interface ButlerInputVariant {
  id: string          // v-col-01 / v-typ-01 / v-ref-01 / v-mul-01 …
  ofCase: number      // 引用 BUTLER_INPUT_CASES 的 id；expect/tools 继承
  kind: VariantKind
  turns: readonly string[]  // 指代类为多轮（后续轮用代词回指）
  note?: string
}
```

四类变体各 ≥4 条、父用例均为 supported 且 `expect === "butler_tool"`，锁同一意图在口语化输入下的鲁棒性。

**4.1.3 契约测试**（`tests/eval/scenarios/25-tool-selection.test.ts`，新增）：

- 锁变体完整性：id 唯一、`ofCase` 引用存在且父用例 supported、kind 合法、turns 非空；
- 锁判分函数正确性：合成 trace 验证 `extractToolNames` 去重/忽略状态、`scoreToolSelection` 的 recall/precision/exact 边界（空期望、空实际、全命中、乱调）；
- 运行时晋升：选 2–3 条 supported `butler_tool` 用例 + 1 条变体，用 scripted adapter 按 `tools` 发 tool call，断言 `scoreToolSelection` 全命中（`exact === true`）。

**4.1.4 真实 LLM 工具轨迹正确率 runner**（`scripts/acceptance/eval-tool-selection.ts`，新增）：

- 复用 `record-real-llm.ts` 的 `makeAcceptanceApp({ noFixture: true })` 模式（本进程内走真实 LLM，`BUTLER_V5_LLM_FIXTURE_DIR` 不设）；
- 从 `sendWechatMessage` 的 `meta.traces` 提取 `tool:<name>:ok/error`（需在 `tests/acceptance/harness.ts` 的 `InboundResult` 补 `toolNames` 字段）；
- 抽样策略：supported 且 `expect === "butler_tool"` 且带 `tools` 的用例，按 16 组分层抽样（每 group 1–2 条）+ 全量变体；
- 产出：每用例的 `scoreToolSelection` + 汇总报告（recall / precision / exactRate），写 `.scratch/eval-tool-selection/`（JSON + markdown），不落仓库、key 不落盘。

### 4.2 P22-B：采样判分 + 体验指标 gate

**4.2.1 体验指标**（新增到 eval 层，复用现有埋点）：

| 维度 | 指标 | 来源 |
| --- | --- | --- |
| 首响应 | first-response P50/P95（ms） | human-sim `reporter.addTiming` 已埋 `firstResponseMs` |
| 冗余 | reply 长度、重复 tool 调用、loop 轮数 | `metrics.ts` + `capabilitiesByName`；`repeatedToolCalls` 以 runtime `tool:<name>:duplicate`（同名同参重复）为准，无 trace 时回退按工具名旧口径 |
| 成本 | 每 turn 的 input/output token | harness `usage` 透传（真实 LLM 才有效） |
| 质量 | 分项 rubric 判分（pass rate） | human-sim `judge.mjs` |

**4.2.2 采样判分**：真实 LLM 全量 150 条成本高且受网络抖动影响，改为**分层抽样**——`domain（life/dev/safety）× risk（R0–R3）× 关键工具族`，每格 ≤N 条，得到可复现的判分基线（`--seed` 固定采样）。阈值做成可配置：`recall ≥ 0.9`、`exactRate ≥ 0.7`、`first-response P95 ≤ 40s`、`judge passRate ≥ 0.8`。

**4.2.3 gate 渐进**：先以 advisory 报告形式接入（失败不阻塞），连续 3 轮全绿后升级为 release needs 里的 blocking 步骤（独立 workflow，不塞进主 `release.yml` 的 needs 链，避免真人模拟波动挡发版）。（2026-12-19 已达成 3 轮全绿并切 `--strict`，见 §10。）

### 4.3 P22-C：失败 → 回归闭环

串联三件已存在但孤立的事，形成「一次失败 → 一条回归」。

```
失败 turn trace
  → failure-clusters.clusterKey（error code × tool）   # 归因
  → trace-to-scenario（增强：自动证据断言）            # 出草稿
  → draft（skipped + 证据断言）                        # 人工补期望
  → 晋升为 regression 场景（enabled）                  # 进 human-sim / eval
```

**4.3.1 自动证据断言**：增强 `trace-to-scenario.ts` 的草稿生成——从该 turn 的 trace 机械提取 `tool:<name>:ok/error`（期望工具轨迹）、`route`（rule/agent）、`finalDecision`、`painPoints`（`detectPainPoints`），写成「证据断言」而非空骨架；语义期望（这条回复对不对）仍留人工。

**4.3.2 追溯回填**：`clusterKey` 与失败编号写进 draft 的 `note`/文件头，使回归用例可反查线上失败。

**4.3.3 闭环判定**：一条失败 → 一条 `skipped` 回归（带证据断言）→ 人工填期望后 `enabled`。度量闭环健康度 = `已晋升场景数 / 失败聚类数`。

### 4.4 P22-D：自适应真人模拟器

把 human-sim 从「静态手写场景」升级为「能自我进化的模拟器」，三个闭环：

1. **语料驱动**：从 P22-A 的语料/变体自动生成 human-sim 场景（替代手写 mjs），跑真实 LLM + judge，工具轨迹用 P22-A 判分断言；
2. **失败变体重试**：某场景 judge 判 `pass=false` 时，用 `reason` 生成同意图的口语/错别字变体二次验证——区分「模型偶发抖动」（变体通过）与「稳定缺陷」（变体也失败，进 P22-C 闭环）；
3. **回归注入**：P22-C 产出的新场景自动进入 human-sim 套件，无需手改 `scenarios/index.mjs`。

**4.4.1 采样预算**：控制真实 LLM 调用量（judge + 管家两路），支持 `--only` / `--sample N` / `--seed`，保证每次运行成本可预期。

## 5. 覆盖矩阵（目标）

| 子批 | 交付物 | 目标状态 |
| --- | --- | --- |
| P22-A | `tool-selection.ts` 判分 + `25-tool-selection.test.ts` 契约 + 变体语料 | 离线全绿，变体 ≥16 条（四类各 ≥4） |
| P22-A | `eval-tool-selection.ts` runner + 报告 | owner 可跑，产出 recall/precision/exactRate |
| P22-B | 体验指标采集 + 分层采样判分 + 阈值 gate | 指标可度量，gate 可配置，先 advisory |
| P22-C | `trace-to-scenario` 证据断言 + 闭环串联 | 一次失败 → 一条 `skipped` 回归（带证据） |
| P22-D | human-sim 语料驱动 + 失败变体重试 + 回归注入 | H 场景可由语料生成，失败自动变体复测 |

## 6. 缺口清单

| ID | 缺口 | 目标行为 | 主要文件 | 优先级 |
| --- | --- | --- | --- | --- |
| G1 | 工具判分函数 + 契约测试 | `extractToolNames`/`scoreToolSelection`/`summarizeToolSelection` 纯函数 + 场景 25 | `tests/eval/tool-selection.ts`、`tests/eval/scenarios/25-tool-selection.test.ts` | P0 |
| G2 | 表面变体语料 | 口语/错别字/指代/多意图四类变体，继承父用例 expect/tools | `tests/eval/corpus/butler-input-cases.ts` | P0 |
| G3 | 真实 LLM 工具轨迹正确率 runner | 抽样跑真实 LLM，判分 + 报告 | `scripts/acceptance/eval-tool-selection.ts`、`tests/acceptance/harness.ts`（补 `toolNames`） | P0 |
| G4 | 体验指标采集 | 首响应/冗余/token/rubric 四维 | `tests/eval/metrics.ts` 或新模块、human-sim `reporter.mjs` | P1 |
| G5 | 分层采样判分 + gate | 分层抽样 + 可配置阈值 + advisory→blocking | `scripts/acceptance/`、`.github/workflows/` | P1 |
| G6 | 失败闭环证据断言 + 串联 | `trace-to-scenario` 自动出证据断言，回填 `clusterKey` | `scripts/acceptance/trace-to-scenario.ts`、`failure-clusters.ts` | P1 |
| G7 | 自适应模拟器三闭环 | 语料驱动 / 失败变体重试 / 回归注入 | `scripts/acceptance/human-sim/` | P2 |

> G1–G3 属 P22-A（基础），G4–G5 属 P22-B，G6 属 P22-C，G7 属 P22-D。所有改动不触碰 `packages/runtime/src/butler/butler-runtime.ts` 的冻结基线，不引入新状态值，不做模型调用副作用咽喉之外的新入口。

## 7. 与 eval 套件接入

- 语料/变体：`tests/eval/corpus/butler-input-cases.ts`（150 条主语料 + 变体，纯数据不执行）
- 契约测试：`tests/eval/scenarios/23-input-coverage.test.ts`（既有）+ `25-tool-selection.test.ts`（新增）
- 判分函数：`tests/eval/tool-selection.ts`（纯函数，`scoreToolSelection` 被 runner 与 human-sim 轨迹断言复用）
- 真实 LLM：`scripts/acceptance/eval-tool-selection.ts`（新增，`pnpm eval:tool-selection`），不进默认 `pnpm test`
- 失败闭环：`trace-to-scenario.ts`（增强）→ 产出 draft → 人工晋升
- 自适应模拟：`scripts/acceptance/human-sim/`（增强，`pnpm test:human-sim` 不变）
- 文档同步：`docs/TESTS.md` §7 与 `docs/ENV.md`（如需新增 env）在落地后回填

## 8. 实施顺序

1. **P22-A（P0）**：G1 判分函数 + 契约测试 → G2 变体语料 → G3 真实 LLM runner；离线单测 + 静态检查全绿后走分支 → PR → CI。
2. **P22-B（P1）**：G4 体验指标 + G5 采样判分 gate（依赖 A 的 runner 与 human-sim timing）。
3. **P22-C（P1）**：G6 失败闭环证据断言 + 串联（依赖 A 的判分做证据里的工具轨迹）。
4. **P22-D（P2）**：G7 自适应模拟器三闭环（依赖 A 语料驱动 + C 回归注入）。

每批完成一项，从语料/场景摘对应占位并新增运行时断言；runner 与 human-sim 的产物统一落 `.scratch/`，不进仓库。

## 9. 明确不做

- 真实 LLM 判分进默认 `pnpm test` / 主 release needs——成本与波动不可控，走 owner 显式触发 + advisory 渐进。
- 无监督语义打分——质量 rubric 必须由 judge 判定，不做规则模拟。
- 失败闭环「自动放行」——证据断言机械生成，最终期望仍需人工确认后才 `enabled`。
- 接真实微信 / 宿主 / LingWen 原仓库——真人模拟只用隔离部署产物 + iLink mock。
- 体验指标接入 OTEL 管线——复用已有埋点，不重造 telemetry。
- 全量 150 条真实 LLM 判分——只做分层抽样 + 全量变体，成本可预期。
- 共享记忆生产对接（Phase 8）与真实 LLM 开发基准（TODO_DEFERRED §5.2/§5.3）——不随本 phase 重启，需 owner 另开批次。

## 10. 实施进展

P22-A（G1–G3，2026-12-18，PR #80）已落地：

- G1 判分纯函数 `tests/eval/tool-selection.ts`（`extractToolNames`/`scoreToolSelection`/`summarizeToolSelection`）+ 契约测试 `tests/eval/scenarios/25-tool-selection.test.ts`（判分边界 + 运行时晋升断言）。
- G2 表面变体语料 `BUTLER_INPUT_VARIANTS` 16 条（口语/错别字/指代/多意图各 4 条），父用例 supported 且带 `tools`。
- G3 真实 LLM runner `scripts/acceptance/eval-tool-selection.ts`（`pnpm eval:tool-selection`）；`tests/acceptance/harness.ts` 的 `InboundResult` 新增 `toolNames`（从 `meta.traces` 提取）。

P22-B（G4–G5，2026-12-18）已落地：

- G4 体验指标 `tests/eval/experience-metrics.ts` + `EvalMetrics` 透传 token（`runEvalScenario` 累计 `usage`）+ `InboundResult.iterations`；human-sim reporter 新增 `judgePass`。
- G5 共享采样 `tests/eval/sampling.ts`、合成 gate `tests/eval/gate.ts`、真实 LLM gate `scripts/acceptance/eval-gate.ts`（`pnpm eval:gate`，advisory 默认 + `--strict`）、工作流 `.github/workflows/eval-gate.yml`；契约测试 `tests/eval/scenarios/26-experience-gate.test.ts`。

P22-C（G6，2026-12-18）已落地：

- `buildScenarioDraft` 机械提取证据（`toolTrajectory`/`clusterKey`/`errorMessage`/`route`/`finalDecision`/`painPoints`）并写入 `observed` 与 `note`；`renderDraftTest` 输出 `describe.skip` 骨架 + 证据断言（`expect(evidence...)`）。
- `failureClusterKey` 下沉到 domain（`local-trace.ts`），app 层 `failure-clusters.ts` 的 `clusterKey` 委托同一口径；草稿回填 `clusterKey` 便于追溯（`/复盘` → `/转用例` 或 `pnpm trace:to-scenario`）。
- 人工仍需补「应该发生什么」；脚本不改期望、不自动放行。

P22-D（G7，2026-12-18）已落地：

- **语料驱动**：`scripts/acceptance/human-sim/lib/generated-scenarios.mjs`（`buildCorpusScenarios`）+ `lib/corpus-loader.mjs` + `scripts/acceptance/export-eval-corpus.ts`；`run.mjs --corpus` 从 56 条 supported `butler_tool` 语料与 16 条表面变体生成 `corpus-*` / `variant-*` 场景，跑真实 LLM + judge；工具轨迹用 `lib/tool-score.mjs`（与 `tests/eval/tool-selection.ts` 同口径，支持 `allowExtra`）断言 `recall=1`。
- **失败变体重试**：`lib/adaptive.mjs` `createRetryVariant` 由失败原因确定性生成口语/错别字变体复测；工具轨迹 recall 失败或 judge 失败均触发，重试轮同时复核工具轨迹（`-retry-tools`）与 judge，全通过记「偶发抖动」，仍失败由 `buildRegressionDescriptor` 写稳定缺陷描述符到 `<out>/regressions/`。
- **回归注入**：`loadRegressionDescriptors` 自动加载 `<out>/regressions/*.json` 与 `tests/acceptance/scenarios/drafts/*.json`（P22-C 草稿带 `input`/`turns` 才注入，否则跳过并记日志），去重后由 `buildRegressionScenarios` 转场景，无需手改 `scenarios/index.mjs`；`--regressions <dirs>` 可覆盖。
- **预算与采集**：`--only / --sample N / --seed`（+ `WFXM_HUMAN_SIM_*`）；隔离网关打开 `BUTLER_V5_TURN_TRACES=1`，harness 从 `gateway.log` 解析 turn traces 并给回复附加 `traces/toolNames`；P22-C 草稿新增可选 `input`（`trace:to-scenario --input` / `/转用例 <turnId> <原话>`）。
- **测试**：`scripts/acceptance/human-sim-adaptive.test.mjs`（14 条离线用例，含工具轨迹失败触发重试与重试仍失败落盘）；既有 `human-simulation.test.mjs` / `trace-to-scenario.test.ts` / `replay-commands.test.ts` 回归通过。

### P22 真实基线收尾（2026-12-18）

- **评测环境保真**：新增 `scripts/acceptance/eval-environment.ts`，`eval:tool-selection` / `eval:gate` 每个样本单独创建/关闭环境，启动前注入：临时 fixture 工作区（含 `README.md` 仓库信息与 `package.json`）、临时 MCP manifest 只读 stub（`open_meteo` + `github`，各 8 个工具，使文件类与 `weather_forecast` / `git_list_issues` 等能力别名进入模型工具面，不联网、不落 key）、临时可执行邮件 stub（确定性收件箱：未读老板截止时间邮件、带 PDF 附件财务发票、航班、周会纪要）、固定时钟 `2026-12-17T02:00:00Z`（周四 10:00 Asia/Shanghai，`installEvalClock` 代理 `Date`、`close()` 恢复）以及基线会话数据（日历 2 条 / 待办 3 条 / 提醒 1 条 / 账本 1 条）；离线单测 `scripts/acceptance/eval-environment.test.ts` 锁上述内容。
- **真实模型基线**（2026-12-18，`--sample-per-group 1`，11 主用例 + 16 变体共 27 条）：
  - 首次 MiniMax key 基线（环境保真前）：`eval:tool-selection` `recall=87.7% / precision=75.7% / exactRate=55.6%`；`eval:gate` `recall=87.7% / precision=75.6% / exactRate=55.6%`（advisory `FAIL`：三项阈值略低 + 4 条 `repeatedToolCalls > 1`）。
  - MiniMax 额度恢复后（国内区 `MINIMAX_CN_API_KEY`，模型 `deepseek-flash`，保真环境）：`eval:tool-selection` `recall=98.1% / precision=76.6% / exactRate=55.6%`；`eval:gate` 复跑 6 轮仅 1 轮 **PASS**（`recall=100% / precision=83.6% / exactRate=70.4%`），其余 5 轮 FAIL（`recall=90.7–98.1% / precision=76.9–79.0% / exactRate=55.6–59.3%`），违例集中在 precision/exact 与 `repeatedToolCalls`（涉及 `#2`/`#5`/`#8`/`#14`/`#15`/`#17` 等）；真实耗时 P50≈3.8–4.6s / P95≈14.9–23.3s。gate 耗时改用 `performance.now()`，避免评测固定时钟影响 `Date.now()`。
  - DeepSeek `deepseek-flash` 临时替代对照：`eval:tool-selection` `recall=98.1% / precision=76.9–81.8% / exactRate=51.9–59.3%`；`eval:gate` ① `recall=90.7% / precision=81.5% / exactRate=66.7%`（工具阈值全过，仅 `#15 repeatedToolCalls=2 > 1`）② `recall=94.4% / precision=77.2% / exactRate=55.6%`（体验指标违例清零）。修复 gate 多轮体验指标聚合（`iterations` / `repeatedToolCalls` 取各轮最大值，`toolCallCount` 累加）。
  - 已知差距：`v-mul-01` 只调 `todo_create` 并追问提醒时间（符合工具描述「时间不明确先追问」但语料期望双工具）；`v-typ-02`（“把预约体检改到下州”）模型因待办无截止时间选择追问日期而非直接 `todo_update`；`v-col-03`（“我开了哪些会员订阅？瞅瞅哪些能停”）模型额外调 `ledger_query`/`recall_history` 并多次调 `subscription_list`，`v-col-04` 多次调 `ledger_query` 查不同分类，按现有「同工具名去重」口径计入 `repeatedToolCalls`（轨迹确认均为合法多参数查询，非环境故障；口径修订后按同名同参 duplicate 统计，见下）；`case-63` 偶发选 `inventory_list` 未调 `todo_create`；`v-ref-02` 偶发换用 `list_reminders` 或取消日程；部分 `exact=✗` 为 recall=1 的合法附带只读辅助工具（如 `calendar_list`、`inventory_list`、`ledger_query`），与 §4.1.1 口径一致。
  - 按 §4.2.3 保持 advisory，不放宽阈值；6 轮中仅 1 轮全绿，未达到连续 3 轮全绿，不切 blocking。
- **human-sim 真实抽样**：`node scripts/acceptance/human-sim/run.mjs --deploy-dir /home/ailearn/wfxm-zero-rc15 --corpus --sample 3 --seed 1` → `passed=10/11`；`corpus-144-tools` 漏 `recall_durable_memory`（judge 通过）。随后 `--only corpus-144` 复跑 3 轮确认：工具轨迹 3/3 稳定漏 `recall_durable_memory`，judge 2 次 FAIL / 1 次 PASS（FAIL 轮触发变体重试，重试 judge 通过）；据此已把工具轨迹 recall 失败纳入失败变体重试触发，并在重试轮同时复核工具轨迹。
- **记忆接入修复**（2026-12-19）：根因是 human-sim 隔离网关 `BUTLER_V5_MEMORY_MODE=off` 关闭了长期记忆端口，`recall_durable_memory` 不在模型工具面（`eval-environment` 也未接记忆），并非模型漏调。已改网关为 `local`（`memory.json` 隔离在 runDir）、`eval-environment` 每样本独立临时 `memory.json` 启用本地记忆、语料 #144 增加 `allowExtra: ["recall_history"]`。修复后 `--only corpus-144` 3 轮：2 轮首轮全过，1 轮首轮漏 `session_search` 但 judge 通过、变体重试 `retry-tools`+`retry-judge` 全过并归类偶发抖动，3/3 最终通过。`eval:gate` 修复后 3 轮：① `recall=98.1% / precision=94.4% / exactRate=85.2% / strictExactRate=51.9%` PASS ② `recall=90.7% / precision=98.8% / exactRate=85.2% / strictExactRate=55.6%` PASS ③ `recall=89.5% / precision=96.9% / exactRate=77.8% / strictExactRate=51.9%` FAIL（`recall=0.895 < 0.9`）；三轮 `maxRepeatedToolCalls=0`，波动来自模型侧 `case-63`/`v-typ-02`/`v-mul-01`（及第 3 轮 `v-mul-03`）；2/3 全绿，未达连续 3 轮。
- **历史工具收敛**（2026-12-19）：`recall_history` 从 `buildButlerToolSpecs` 模型可见工具面移除，统一用 `session_search`（保留 `BUTLER_READ_ONLY_TOOLS` 兼容分发；`SCHEDULE_SAFE_TOOL_NAMES` / `WECHAT_CORE_TOOL_NAMES` 补入 `session_search`）。新构建复跑 `corpus-144` 3 轮 3/3 首轮全过（工具轨迹稳定 `recall_durable_memory,remember,session_search`）。收敛后 `eval:gate` 连续 3 轮全绿（MiniMax 国内区 `deepseek-flash`）：① `recall=98.1% / precision=98.8% / exactRate=92.6% / strictExactRate=55.6%` PASS ② `recall=100.0% / precision=97.5% / exactRate=92.6% / strictExactRate=55.6%` PASS ③ `recall=94.4% / precision=98.8% / exactRate=88.9% / strictExactRate=51.9%` PASS；DeepSeek `deepseek-flash`（工作流同款）连续 3 轮亦全绿：① `92.6% / 98.1% / 85.2% / 63.0%` ② `94.4% / 96.0% / 81.5% / 55.6%` ③ `98.1% / 98.8% / 92.6% / 63.0%`；六轮均 0 违例、`maxRepeatedToolCalls=0`。按 §4.2.3 与 owner 决策，`.github/workflows/eval-gate.yml` 切 `pnpm eval:gate -- --strict`（blocking，独立工作流不进 `release.yml` needs 链），默认阈值未放宽。同日按 owner 确认：`.github/workflows/eval-gate.yml` 改用独立仓库变量 `EVAL_GATE_ENABLED` 门控并默认 MiniMax 通道（`MINIMAX_CN_API_KEY` 或 `MINIMAX_API_KEY`，模型 `deepseek-flash`）；外部评测 `.github/workflows/eval.yml` 保持 `AGENT_EVAL_ENABLED` + `DEEPSEEK_API_KEY`；`eval:gate` 探测模型 key 时忽略空字符串。
- **其它验证**：临时回归描述符注入验证通过（`--only reg-injection-check` 5/5）；`human-sim-adaptive.test.mjs` 15 条离线用例 + `eval-environment.test.ts` 2 条通过。

### P22 判分口径修订（2026-12-18，owner 确认）

- **`allowExtra`**：语料可声明合法附带只读工具（`sideEffect === "read"` 且不与 `tools` 重叠，变体继承父用例）；`precision = matched/(matched+extra)`、`exact = 无 missing 且无 extra` 为 gate 口径，`strictExact`/`strictExactRate` 单独保留严格集合相等供报告观察；gate 阈值不变（仍 advisory）。
- **`repeatedToolCalls`**：改为优先统计 runtime `tool:<name>:duplicate`（同名同参重复），`harness.ts` 透传 `duplicateToolCalls`；同工具不同参数查询不计重复，无 trace 时回退按工具名旧口径。
- **human-sim 工具轨迹重试**：工具轨迹 recall 失败与 judge 失败同样触发失败变体重试，重试轮同时复核工具轨迹与 judge。
- **新口径复跑**（2026-12-18，MiniMax 国内区 `deepseek-flash`，单轮）：`eval:gate` `recall=94.4% / precision=98.8% / exactRate=88.9% / strictExactRate=55.6%`，`verdict=PASS`（0 违例，`maxRepeatedToolCalls=0`，耗时 P50=4.1s / P95=17.6s）；`eval:tool-selection` `recall=98.1% / precision=98.8% / exactRate=92.6% / strictExactRate=63.0%`；`recall` 未满分来自 `v-typ-02`（gate 当轮 0%）与 `v-mul-01`（漏调）。单轮全绿不构成连续 3 轮全绿，gate 仍 advisory、阈值未放宽。
