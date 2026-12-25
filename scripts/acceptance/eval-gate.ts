/**
 * P22-B 采样判分 + 体验指标 gate（owner 显式触发；默认 advisory，`--strict` 阻塞）。
 *
 * 用法:
 *   MINIMAX_CN_API_KEY=... pnpm eval:gate
 *   MINIMAX_CN_API_KEY=... pnpm eval:gate -- --strict
 *   DEEPSEEK_API_KEY=... pnpm eval:gate -- --sample-per-group 2 --config gate.json
 *
 * 行为:
 *   1. 复用 tests/eval/sampling.ts 的分层抽样（supported butler_tool 用例 + 表面变体）；
 *   2. 走 makeAcceptanceApp({ noFixture: true }) 真实 LLM + 真实入站路由；
 *   3. 每条样本采集：工具选择判分（P22-A）+ 体验指标（耗时/冗长/迭代/重复工具）；
 *   4. 用 evaluateEvalGate 按阈值判定，写 .scratch/eval-gate/<stamp>/report.{json,md}；
 *   5. 默认 advisory（violations 不改变退出码），`--strict` 有违例时退出码 2。
 *
 * 约束:
 *   - 必须有真实模型 key；无 key 时 advisory 跳过（退出 0），`--strict` 退出 1
 *   - 不落 key，不进默认 pnpm test
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { selectSamples, type EvalSample } from "../../tests/eval/sampling.js"
import { summarizeExperience, type ExperienceMetrics } from "../../tests/eval/experience-metrics.js"
import {
  scoreToolSelection,
  summarizeToolSelection,
  type ToolSelectionScore,
} from "../../tests/eval/tool-selection.js"
import {
  detectEvalModelKeyName,
  evaluateEvalGate,
  DEFAULT_EVAL_GATE_THRESHOLDS,
  type EvalGateThresholds,
} from "../../tests/eval/gate.js"
import { sendWechatMessage, type AcceptanceApp } from "../../tests/acceptance/harness.js"
import { createEvalAppEnvironment } from "./eval-environment.js"

interface GateArgs {
  readonly help: boolean
  readonly samplePerGroup: number
  readonly variantsOnly: boolean
  readonly casesOnly: boolean
  readonly strict: boolean
  readonly outDir: string
  readonly configPath: string | null
}

const HELP = `eval:gate — P22-B 采样判分 + 体验指标 gate（真实 LLM；默认 advisory）

用法：pnpm eval:gate -- [选项]

选项：
  --sample-per-group <n>   每个 group 抽样最多 n 条 supported butler_tool 用例（默认 1）
  --variants-only          只跑表面变体
  --cases-only             只跑主语料（不跑变体）
  --strict                 严格模式：有违例退出码 2（默认 advisory 仅告警）
  --config <json>          阈值配置文件（EvalGateThresholds 的 JSON 子集）
  --out <dir>              报告输出目录（默认 .scratch/eval-gate）
  -h, --help               显示本帮助

阈值键（均可在 --config 覆盖）：
  minRecall / minPrecision / minExactRate / maxReplyLength / maxTurnMs /
  maxIterations / maxRepeatedToolCalls / maxTotalTokens
默认值见 tests/eval/gate.ts DEFAULT_EVAL_GATE_THRESHOLDS。

评测环境：
  自动注入 fixture 工作区（含 README）与 MCP 只读 stub（open_meteo / github），
  让文件类用例与 weather_forecast / git_list_issues 等能力别名可见；不联网、不落 key。

模型 key（至少一个，空串忽略）：
  MINIMAX_CN_API_KEY / MINIMAX_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY
`

function parseArgs(rawArgv: readonly string[]): GateArgs {
  const argv = rawArgv.filter((arg) => arg !== "--")
  let help = false
  let samplePerGroup = 1
  let variantsOnly = false
  let casesOnly = false
  let strict = false
  let outDir = join(process.cwd(), ".scratch/eval-gate")
  let configPath: string | null = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") help = true
    else if (arg === "--variants-only") variantsOnly = true
    else if (arg === "--cases-only") casesOnly = true
    else if (arg === "--strict") strict = true
    else if (arg === "--sample-per-group") {
      const value = Number(argv[i + 1] ?? "")
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--sample-per-group 需要正整数")
      }
      samplePerGroup = value
      i += 1
    } else if (arg === "--config") {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) throw new Error("--config 需要文件路径")
      configPath = value
      i += 1
    } else if (arg === "--out") {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) throw new Error("--out 需要目录参数")
      outDir = value
      i += 1
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { help, samplePerGroup, variantsOnly, casesOnly, strict, outDir, configPath }
}

interface GateSampleResult {
  readonly id: string
  readonly source: "case" | "variant"
  readonly kind: string
  readonly group: string
  readonly input: string
  readonly expected: readonly string[]
  readonly actual: readonly string[]
  readonly score: ToolSelectionScore
  readonly experience: ExperienceMetrics
  readonly reply: string
}

async function runSample(app: AcceptanceApp, sample: EvalSample): Promise<GateSampleResult> {
  const conversationId = `c-eval-gate-${sample.id}-${Date.now()}`
  const collectedTools = new Set<string>()
  let toolCallTraceCount = 0
  let maxIterations = 0
  let maxRepeatedToolCalls = 0
  let replyLength = 0
  let lastReply = ""
  const startedAt = performance.now()
  for (const turn of sample.turns) {
    const res = await sendWechatMessage(app, { content: turn, conversationId })
    const turnTools = res.toolNames ?? []
    for (const name of turnTools) collectedTools.add(name)
    const turnCalls = res.toolCalls ?? 0
    toolCallTraceCount += turnCalls
    // 阈值是「单轮」口径：多轮样本取各轮最大值，避免把两轮的迭代/重复调用相加后误判。
    maxIterations = Math.max(maxIterations, res.iterations ?? 0)
    // 重复调用按运行时同名同参去重口径（`tool:<name>:duplicate`）；同工具不同参数的多段查询不算重复。
    maxRepeatedToolCalls = Math.max(maxRepeatedToolCalls, res.duplicateToolCalls ?? 0)
    replyLength += (res.reply ?? "").length
    lastReply = res.reply ?? ""
  }
  // 评测固定时钟会接管 Date.now()，耗时必须用单调时钟 performance.now() 测真实耗时。
  const turnMs = Math.round(performance.now() - startedAt)
  const actual = [...collectedTools].sort()
  const score = scoreToolSelection(
    sample.expectedTools,
    actual,
    sample.allowExtra === undefined ? {} : { allowExtra: sample.allowExtra },
  )
  const experience: ExperienceMetrics = {
    firstResponseMs: null,
    turnMs,
    replyLength,
    iterations: maxIterations,
    toolCallCount: toolCallTraceCount,
    repeatedToolCalls: maxRepeatedToolCalls,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  }
  return {
    id: sample.id,
    source: sample.source,
    kind: sample.kind,
    group: sample.group,
    input: sample.input,
    expected: sample.expectedTools,
    actual,
    score,
    experience,
    reply: lastReply,
  }
}

function renderMarkdown(args: {
  readonly generatedAt: string
  readonly modelPlan: string
  readonly modelExec: string
  readonly results: readonly GateSampleResult[]
  readonly thresholds: EvalGateThresholds
  readonly verdict: { readonly pass: boolean; readonly violations: readonly string[] }
}): string {
  const toolSummary = summarizeToolSelection(args.results.map((item) => item.score))
  const expSummary = summarizeExperience(
    args.results.map((item) => item.experience),
    {
      maxTurnMs: args.thresholds.maxTurnMs,
      maxReplyLength: args.thresholds.maxReplyLength,
      maxIterations: args.thresholds.maxIterations,
      maxRepeatedToolCalls: args.thresholds.maxRepeatedToolCalls,
      maxTotalTokens: args.thresholds.maxTotalTokens,
    },
  )
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`
  const lines: string[] = []
  lines.push("# P22-B 评测 Gate 报告")
  lines.push("")
  lines.push(`- 生成时间: ${args.generatedAt}`)
  lines.push(`- 模型: plan=${args.modelPlan} exec=${args.modelExec}`)
  lines.push(`- 结论: ${args.verdict.pass ? "PASS" : "FAIL (advisory 或 strict)"}`)
  lines.push(`- 样本数: ${toolSummary.cases}`)
  lines.push(
    `- 工具 recall=${pct(toolSummary.recall)} precision=${pct(toolSummary.precision)} exactRate=${pct(toolSummary.exactRate)} strictExactRate=${pct(toolSummary.strictExactRate)}`,
  )
  lines.push(
    `- 耗时 turnP50=${expSummary.turnP50}ms turnP95=${expSummary.turnP95}ms；平均回复=${Math.round(expSummary.avgReplyLength)} 字；平均迭代=${expSummary.avgIterations.toFixed(1)}；最大重复工具=${expSummary.maxRepeatedToolCalls}`,
  )
  lines.push("")
  lines.push("## 阈值")
  lines.push("")
  lines.push("```json")
  lines.push(JSON.stringify(args.thresholds, null, 2))
  lines.push("```")
  lines.push("")
  lines.push("## 违例")
  lines.push("")
  if (args.verdict.violations.length === 0) {
    lines.push("无")
  } else {
    for (const violation of args.verdict.violations) lines.push(`- ${violation}`)
  }
  lines.push("")
  lines.push(
    "| ID | 来源 | 类型 | 期望 | 实际 | recall | exact | strictExact | turnMs | 回复长度 |",
  )
  lines.push("|---|---|---|---|---|---|---|---|---|---|")
  for (const item of args.results) {
    lines.push(
      `| ${item.id} | ${item.source} | ${item.kind} | ${item.expected.join(",")} | ${item.actual.join(",") || "—"} | ${pct(item.score.recall)} | ${item.score.exact ? "✓" : "✗"} | ${item.score.strictExact ? "✓" : "✗"} | ${item.experience.turnMs} | ${item.experience.replyLength} |`,
    )
  }
  return `${lines.join("\n")}\n`
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(HELP)
    return
  }

  const modelKeyName = detectEvalModelKeyName(process.env)
  if (modelKeyName === null) {
    const message =
      "[eval-gate] 未配置真实模型 key（MINIMAX_CN_API_KEY / MINIMAX_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY），跳过。"
    if (args.strict) {
      console.error(message)
      process.exit(1)
    }
    process.stdout.write(`${message}（advisory 模式退出 0）\n`)
    return
  }

  const config: Partial<EvalGateThresholds> =
    args.configPath === null
      ? {}
      : (JSON.parse(readFileSync(args.configPath, "utf8")) as Partial<EvalGateThresholds>)
  const thresholds: EvalGateThresholds = { ...DEFAULT_EVAL_GATE_THRESHOLDS, ...config }

  process.env["BUTLER_V5_INTAKE_ENABLED"] = "0"
  delete process.env["BUTLER_V5_LLM_FIXTURE_DIR"]

  const samples = selectSamples({
    samplePerGroup: args.samplePerGroup,
    variantsOnly: args.variantsOnly,
    casesOnly: args.casesOnly,
  })
  if (samples.length === 0) {
    console.error("[eval-gate] 没有可评测的样本")
    process.exitCode = 1
    return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const outDir = join(args.outDir, `run-${stamp}`)
  mkdirSync(outDir, { recursive: true })

  const results: GateSampleResult[] = []
  const errors: string[] = []
  for (const sample of samples) {
    process.stdout.write(`  running ${sample.id} … `)
    // 每个样本独立环境（全新 DB/待办/提醒/日历/工作区），避免跨样本状态泄漏。
    let environment: Awaited<ReturnType<typeof createEvalAppEnvironment>> | null = null
    try {
      environment = await createEvalAppEnvironment()
      const result = await runSample(environment.app, sample)
      results.push(result)
      process.stdout.write(
        `recall=${(result.score.recall * 100).toFixed(0)}% turn=${result.experience.turnMs}ms\n`,
      )
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      errors.push(`${sample.id}: ${detail}`)
      process.stdout.write(`ERROR ${detail}\n`)
    } finally {
      if (environment !== null) await environment.close()
    }
  }

  const toolSelection = summarizeToolSelection(results.map((item) => item.score))
  const experiences = results.map((item) => item.experience)
  const { evaluateBuiltinMemoryRecallInvariants } = await import("@butler/domain")
  const memoryInvariants = evaluateBuiltinMemoryRecallInvariants()
  const verdictBase = evaluateEvalGate(
    { toolSelection, experiences, memoryInvariants },
    thresholds,
  )
  const violations = [...verdictBase.violations, ...errors.map((e) => `error: ${e}`)]
  const verdict = { pass: violations.length === 0, violations }

  const generatedAt = new Date().toISOString()
  const modelPlan =
    process.env["BUTLER_V5_MODEL_PLAN"] ??
    process.env["DEEPSEEK_MODEL"] ??
    process.env["ANTHROPIC_MODEL"] ??
    process.env["MINIMAX_MODEL"] ??
    "(default)"
  const modelExec = process.env["BUTLER_V5_MODEL_EXEC"] ?? modelPlan
  const reportJson = {
    generatedAt,
    model: { plan: modelPlan, exec: modelExec },
    thresholds,
    verdict,
    toolSelection,
    experience: summarizeExperience(experiences, {
      maxTurnMs: thresholds.maxTurnMs,
      maxReplyLength: thresholds.maxReplyLength,
      maxIterations: thresholds.maxIterations,
      maxRepeatedToolCalls: thresholds.maxRepeatedToolCalls,
      maxTotalTokens: thresholds.maxTotalTokens,
    }),
    results,
  }
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(reportJson, null, 2)}\n`, "utf8")
  writeFileSync(
    join(outDir, "report.md"),
    renderMarkdown({
      generatedAt,
      modelPlan,
      modelExec,
      results,
      thresholds,
      verdict,
    }),
    "utf8",
  )

  process.stdout.write(
    `\n[eval-gate] cases=${toolSelection.cases} recall=${(toolSelection.recall * 100).toFixed(1)}% precision=${(toolSelection.precision * 100).toFixed(1)}% exactRate=${(toolSelection.exactRate * 100).toFixed(1)}% strictExactRate=${(toolSelection.strictExactRate * 100).toFixed(1)}% verdict=${verdict.pass ? "PASS" : "FAIL"}\n`,
  )
  if (!verdict.pass) {
    for (const violation of verdict.violations) process.stdout.write(`  ! ${violation}\n`)
  }
  process.stdout.write(`[eval-gate] report: ${outDir}\n`)
  if (!verdict.pass && args.strict) process.exitCode = 2
}

main().catch((err) => {
  console.error("[eval-gate] fatal:", err)
  process.exit(1)
})
