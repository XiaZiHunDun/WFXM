/**
 * Personal agent 记忆 v1 终局签字 — 证据收集（离线 vitest + 可选 eval:gate×3）。
 *
 *   pnpm memory:v1-signoff
 *   MINIMAX_CN_API_KEY=... pnpm memory:v1-signoff -- --require-eval
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { detectEvalModelKeyName } from "../../tests/eval/gate.js"
import { runDoctor } from "../../cli/src/deploy-ops.js"

const REPO_ROOT = join(import.meta.dirname, "../..")

const VITEST_TARGETS = [
  "tests/eval/scenarios/memory-recall-regression.test.ts",
  "packages/domain/src/knowledge/memory-recall-invariants.test.ts",
  "packages/domain/src/knowledge/profile-slot-extraction.test.ts",
  "packages/domain/src/knowledge/memory-llm-intake.test.ts",
  "packages/domain/src/knowledge/memory-consolidation.test.ts",
  "apps/api/src/memory/memory-consolidation-sweeper.test.ts",
] as const

interface StepResult {
  readonly name: string
  readonly ok: boolean
  readonly status: number
  readonly detail?: string
  readonly reportDir?: string
}

interface SignoffArgs {
  readonly help: boolean
  readonly requireEval: boolean
  readonly evalRounds: number
  readonly outRoot: string
}

const HELP = `memory:v1-signoff — 记忆 v1 签字证据（vitest + 可选 eval:gate strict×N）

用法：pnpm memory:v1-signoff -- [选项]

选项：
  --require-eval     未配置 LLM key 时退出 1（默认跳过 eval 仅跑 vitest）
  --eval-rounds <n>  strict eval:gate 轮数（默认 3）
  --out <dir>        输出根目录（默认 .scratch/memory-v1-signoff）
  -h, --help         显示本帮助

文档：docs/plans/decisions/v5-memory-v1-signoff-checklist-2026-12.md
`

function parseArgs(argv: readonly string[]): SignoffArgs {
  const tokens = argv.filter((a) => a !== "--")
  let help = false
  let requireEval = false
  let evalRounds = 3
  let outRoot = join(REPO_ROOT, ".scratch/memory-v1-signoff")
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i]
    if (arg === "-h" || arg === "--help") help = true
    else if (arg === "--require-eval") requireEval = true
    else if (arg === "--eval-rounds") {
      const n = Number.parseInt(tokens[i + 1] ?? "", 10)
      if (Number.isFinite(n) && n >= 1) evalRounds = n
      i += 1
    } else if (arg === "--out") {
      const path = tokens[i + 1]
      if (path) outRoot = path.startsWith("/") ? path : join(REPO_ROOT, path)
      i += 1
    }
  }
  return { help, requireEval, evalRounds, outRoot }
}

function runCommand(name: string, command: string, args: readonly string[]): StepResult {
  const result = spawnSync(command, [...args], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  const status = result.status ?? 1
  const tail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join("\n")
  return {
    name,
    ok: status === 0,
    status,
    ...(tail.length > 0 ? { detail: tail } : {}),
  }
}

function renderSignoffRecord(input: {
  readonly runDir: string
  readonly steps: readonly StepResult[]
  readonly modelKey: string | null
  readonly generatedAt: string
}): string {
  const lines = [
    "# Memory v1 sign-off record (generated)",
    "",
    `- generatedAt: ${input.generatedAt}`,
    `- runDir: \`${input.runDir}\``,
    `- evalModelKey: ${input.modelKey ?? "(none — eval skipped)"}`,
    "",
    "## Automated steps",
    "",
    "| Step | OK | Exit | Notes |",
    "|------|----|------|-------|",
  ]
  for (const step of input.steps) {
    const notes = step.reportDir ?? step.detail ?? ""
    lines.push(
      `| ${step.name} | ${step.ok ? "yes" : "no"} | ${step.status} | ${notes.replace(/\|/g, "\\|")} |`,
    )
  }
  lines.push(
    "",
    "## Owner attestation (fill manually)",
    "",
    "| Field | Value |",
    "|-------|-------|",
    "| Owner | |",
    "| Date | |",
    "| Git ref | |",
    "| Notes | |",
    "",
    "Checklist: docs/plans/decisions/v5-memory-v1-signoff-checklist-2026-12.md",
    "",
  )
  return `${lines.join("\n")}\n`
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(HELP)
    return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const runDir = join(args.outRoot, `run-${stamp}`)
  mkdirSync(runDir, { recursive: true })

  const steps: StepResult[] = []
  const vitest = runCommand("vitest-memory-pack", "pnpm", [
    "exec",
    "vitest",
    "run",
    ...VITEST_TARGETS,
  ])
  steps.push(vitest)

  try {
    const doctor = await runDoctor({ cwd: REPO_ROOT, env: process.env })
    const failed = doctor.checks.filter((c) => c.status === "fail")
    steps.push({
      name: "wfxm-doctor",
      ok: doctor.ok,
      status: doctor.ok ? 0 : 1,
      detail:
        failed.length > 0
          ? failed.map((c) => `${c.id}: ${c.detail}`).join("; ")
          : `checks=${doctor.checks.length}`,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    steps.push({ name: "wfxm-doctor", ok: false, status: 1, detail: message })
  }

  const modelKey = detectEvalModelKeyName(process.env)
  if (modelKey === null) {
    steps.push({
      name: "eval-gate-strict-x3",
      ok: !args.requireEval,
      status: args.requireEval ? 1 : 0,
      detail: args.requireEval
        ? "no LLM key (--require-eval)"
        : "skipped (advisory; use --require-eval with key)",
    })
  } else {
    let evalFailed = false
    for (let round = 1; round <= args.evalRounds; round += 1) {
      const roundOut = join(runDir, `eval-round-${round}`)
      const step = runCommand(`eval-gate-strict-round-${round}`, "pnpm", [
        "eval:gate",
        "--",
        "--strict",
        "--out",
        roundOut,
      ])
      steps.push({ ...step, reportDir: roundOut })
      if (!step.ok) evalFailed = true
    }
    if (evalFailed) {
      process.stdout.write("[memory-v1-signoff] eval:gate strict round failed\n")
    }
  }

  const generatedAt = new Date().toISOString()
  const allOk = steps.every((s) => s.ok)
  const manifest = {
    generatedAt,
    runDir,
    requireEval: args.requireEval,
    evalRounds: args.evalRounds,
    modelKey,
    pass: allOk,
    steps: steps.map((s) => ({
      name: s.name,
      ok: s.ok,
      status: s.status,
      reportDir: s.reportDir,
      detail: s.detail,
    })),
  }
  writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  writeFileSync(
    join(runDir, "SIGNOFF_RECORD.md"),
    renderSignoffRecord({ runDir, steps, modelKey, generatedAt }),
    "utf8",
  )

  process.stdout.write(`[memory-v1-signoff] pass=${allOk} artifacts=${runDir}\n`)
  if (!allOk) process.exitCode = 1
}

main().catch((err) => {
  console.error("[memory-v1-signoff] fatal:", err)
  process.exit(1)
})
