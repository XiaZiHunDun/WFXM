/**
 * P22-A 真实 LLM 工具轨迹正确率评测（owner 跑）。
 *
 * 用法:
 *   DEEPSEEK_API_KEY=... pnpm eval:tool-selection
 *   DEEPSEEK_API_KEY=... pnpm eval:tool-selection -- --sample-per-group 2
 *   DEEPSEEK_API_KEY=... pnpm eval:tool-selection -- --variants-only
 *   DEEPSEEK_API_KEY=... pnpm eval:tool-selection -- --cases-only
 *
 * 行为:
 *   1. 从 tests/eval/corpus/butler-input-cases.ts 取 supported 且
 *      expect === "butler_tool" 且带 tools 的用例，按 group 分层抽样；
 *   2. 取全量表面变体（口语/错别字/指代/多意图），继承父用例 tools；
 *   3. 用 makeAcceptanceApp({ noFixture: true }) 走真实 LLM + 真实入站路由；
 *   4. 从 meta.traces 提取实际工具名，用 scoreToolSelection 判分；
 *   5. 写 .scratch/eval-tool-selection/<stamp>/report.json + report.md。
 *
 * 约束:
 *   - 必须有真实模型 key（DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / MINIMAX_*）
 *   - 不改 production code，不落 key，不进默认 pnpm test
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  BUTLER_INPUT_CASES,
  BUTLER_INPUT_VARIANTS,
  caseStatus,
  variantParent,
  type ButlerInputCase,
} from "../../tests/eval/corpus/butler-input-cases.js"
import {
  scoreToolSelection,
  summarizeToolSelection,
  type ToolSelectionScore,
} from "../../tests/eval/tool-selection.js"
import {
  makeAcceptanceApp,
  sendWechatMessage,
  type AcceptanceApp,
} from "../../tests/acceptance/harness.js"

interface EvalArgs {
  readonly help: boolean
  readonly samplePerGroup: number
  readonly variantsOnly: boolean
  readonly casesOnly: boolean
  readonly outDir: string
}

const HELP = `eval:tool-selection — 真实 LLM 工具轨迹正确率评测（P22-A）

用法：pnpm eval:tool-selection -- [选项]

选项：
  --sample-per-group <n>   每个 group 抽样最多 n 条 supported butler_tool 用例（默认 1）
  --variants-only          只跑表面变体
  --cases-only             只跑主语料（不跑变体）
  --out <dir>              报告输出目录（默认 .scratch/eval-tool-selection）
  -h, --help               显示本帮助

环境变量（任一存在即可）：
  DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / MINIMAX_API_KEY / MINIMAX_CN_API_KEY
  模型可用 BUTLER_V5_MODEL_PLAN / BUTLER_V5_MODEL_EXEC 覆盖
`

function parseArgs(rawArgv: readonly string[]): EvalArgs {
  const argv = rawArgv.filter((arg) => arg !== "--")
  let help = false
  let samplePerGroup = 1
  let variantsOnly = false
  let casesOnly = false
  let outDir = join(process.cwd(), ".scratch/eval-tool-selection")
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") {
      help = true
    } else if (arg === "--variants-only") {
      variantsOnly = true
    } else if (arg === "--cases-only") {
      casesOnly = true
    } else if (arg === "--sample-per-group") {
      const value = Number(argv[i + 1] ?? "")
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--sample-per-group 需要正整数")
      }
      samplePerGroup = value
      i += 1
    } else if (arg === "--out") {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--out 需要目录参数")
      }
      outDir = value
      i += 1
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { help, samplePerGroup, variantsOnly, casesOnly, outDir }
}

interface Sample {
  readonly id: string
  readonly source: "case" | "variant"
  readonly kind: string
  readonly group: string
  readonly input: string
  readonly turns: readonly string[]
  readonly expectedTools: readonly string[]
}

function selectCaseSamples(samplePerGroup: number): readonly Sample[] {
  const byGroup = new Map<string, ButlerInputCase[]>()
  for (const input of BUTLER_INPUT_CASES) {
    if (caseStatus(input) !== "supported") continue
    if (input.expect !== "butler_tool") continue
    if ((input.tools?.length ?? 0) === 0) continue
    const list = byGroup.get(input.group) ?? []
    list.push(input)
    byGroup.set(input.group, list)
  }
  const out: Sample[] = []
  for (const group of [...byGroup.keys()].sort()) {
    for (const input of (byGroup.get(group) ?? []).slice(0, samplePerGroup)) {
      out.push({
        id: `case-${input.id}`,
        source: "case",
        kind: input.group,
        group: input.group,
        input: input.turns.join(" / "),
        turns: input.turns,
        expectedTools: [...(input.tools ?? [])],
      })
    }
  }
  return out
}

function selectVariantSamples(): readonly Sample[] {
  const out: Sample[] = []
  for (const variant of BUTLER_INPUT_VARIANTS) {
    const parent = variantParent(variant)
    if (!parent?.tools || parent.tools.length === 0) continue
    out.push({
      id: variant.id,
      source: "variant",
      kind: variant.kind,
      group: parent.group,
      input: variant.turns.join(" / "),
      turns: variant.turns,
      expectedTools: [...parent.tools],
    })
  }
  return out
}

interface SampleResult {
  readonly id: string
  readonly source: "case" | "variant"
  readonly kind: string
  readonly group: string
  readonly input: string
  readonly expected: readonly string[]
  readonly actual: readonly string[]
  readonly score: ToolSelectionScore
  readonly reply: string
}

async function runSample(app: AcceptanceApp, sample: Sample): Promise<SampleResult> {
  const conversationId = `c-eval-tool-${sample.id}-${Date.now()}`
  const collected: string[] = []
  let lastReply = ""
  for (const turn of sample.turns) {
    const res = await sendWechatMessage(app, { content: turn, conversationId })
    for (const name of res.toolNames ?? []) collected.push(name)
    lastReply = res.reply ?? ""
  }
  const actual = [...new Set(collected)].sort()
  const score = scoreToolSelection(sample.expectedTools, actual)
  return {
    id: sample.id,
    source: sample.source,
    kind: sample.kind,
    group: sample.group,
    input: sample.input,
    expected: sample.expectedTools,
    actual,
    score,
    reply: lastReply,
  }
}

function renderMarkdown(args: {
  readonly generatedAt: string
  readonly modelPlan: string
  readonly modelExec: string
  readonly results: readonly SampleResult[]
}): string {
  const summary = summarizeToolSelection(args.results.map((item) => item.score))
  const recallPct = (n: number) => `${(n * 100).toFixed(1)}%`
  const lines: string[] = []
  lines.push("# P22-A 工具轨迹正确率评测报告")
  lines.push("")
  lines.push(`- 生成时间: ${args.generatedAt}`)
  lines.push(`- 模型: plan=${args.modelPlan} exec=${args.modelExec}`)
  lines.push(`- 样本数: ${summary.cases}`)
  lines.push(
    `- recall(均值): ${recallPct(summary.recall)}；recallFull=${summary.recallFull}/${summary.cases}`,
  )
  lines.push(`- precision(均值): ${recallPct(summary.precision)}`)
  lines.push(`- exact: ${summary.exactFull}/${summary.cases} (${recallPct(summary.exactRate)})`)
  lines.push("")
  lines.push("| ID | 来源 | 类型 | 期望 | 实际 | recall | precision | exact |")
  lines.push("|---|---|---|---|---|---|---|---|")
  for (const item of args.results) {
    lines.push(
      `| ${item.id} | ${item.source} | ${item.kind} | ${item.expected.join(",")} | ${item.actual.join(",") || "—"} | ${recallPct(item.score.recall)} | ${recallPct(item.score.precision)} | ${item.score.exact ? "✓" : "✗"} |`,
    )
  }
  lines.push("")
  const missed = args.results.filter((item) => item.score.missing.length > 0)
  lines.push("## 漏调（recall < 1）")
  lines.push("")
  if (missed.length === 0) {
    lines.push("无")
  } else {
    for (const item of missed) {
      lines.push(`- ${item.id}: 漏 ${item.score.missing.join(",")}（输入：${item.input}）`)
    }
  }
  return `${lines.join("\n")}\n`
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(HELP)
    return
  }

  const apiKey =
    process.env["DEEPSEEK_API_KEY"] ??
    process.env["ANTHROPIC_API_KEY"] ??
    process.env["MINIMAX_API_KEY"] ??
    process.env["MINIMAX_CN_API_KEY"] ??
    ""
  if (!apiKey.trim()) {
    console.error(
      "[eval-tool-selection] 需要真实模型 key：DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / MINIMAX_API_KEY / MINIMAX_CN_API_KEY",
    )
    process.exit(1)
  }

  process.env["BUTLER_V5_INTAKE_ENABLED"] = "0"
  delete process.env["BUTLER_V5_LLM_FIXTURE_DIR"]

  const modelPlan =
    process.env["BUTLER_V5_MODEL_PLAN"] ??
    process.env["DEEPSEEK_MODEL"] ??
    process.env["ANTHROPIC_MODEL"] ??
    process.env["MINIMAX_MODEL"] ??
    "(default)"
  const modelExec = process.env["BUTLER_V5_MODEL_EXEC"] ?? modelPlan

  const samples: Sample[] = []
  if (!args.variantsOnly) samples.push(...selectCaseSamples(args.samplePerGroup))
  if (!args.casesOnly) samples.push(...selectVariantSamples())
  if (samples.length === 0) {
    console.error("[eval-tool-selection] 没有可评测的样本")
    process.exit(1)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const outDir = join(args.outDir, `run-${stamp}`)
  mkdirSync(outDir, { recursive: true })

  const app = await makeAcceptanceApp({ noFixture: true })
  const results: SampleResult[] = []
  try {
    for (const sample of samples) {
      process.stdout.write(`  running ${sample.id} … `)
      try {
        const result = await runSample(app, sample)
        results.push(result)
        process.stdout.write(
          `recall=${(result.score.recall * 100).toFixed(0)}% exact=${result.score.exact ? "✓" : "✗"}\n`,
        )
      } catch (err) {
        process.stdout.write(`ERROR ${err instanceof Error ? err.message : String(err)}\n`)
      }
    }
  } finally {
    await app.close()
  }

  const generatedAt = new Date().toISOString()
  const summary = summarizeToolSelection(results.map((item) => item.score))
  const reportJson = {
    generatedAt,
    model: { plan: modelPlan, exec: modelExec },
    summary,
    results,
  }
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(reportJson, null, 2)}\n`, "utf8")
  writeFileSync(
    join(outDir, "report.md"),
    renderMarkdown({ generatedAt, modelPlan, modelExec, results }),
    "utf8",
  )

  process.stdout.write(
    `\n[eval-tool-selection] cases=${summary.cases} recall=${(summary.recall * 100).toFixed(1)}% precision=${(summary.precision * 100).toFixed(1)}% exactRate=${(summary.exactRate * 100).toFixed(1)}%\n`,
  )
  process.stdout.write(`[eval-tool-selection] report: ${outDir}\n`)
}

main().catch((err) => {
  console.error("[eval-tool-selection] fatal:", err)
  process.exit(1)
})
