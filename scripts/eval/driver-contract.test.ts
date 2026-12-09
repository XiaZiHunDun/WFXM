/**
 * WFXM ↔ agent-eval 驱动契约测试。
 *
 * agent-eval 的 wfxm adapter 以子进程调用 `scripts/eval/run-task.ts`：
 * stdin 一个 EvalTaskInput JSON，stdout 最后一行输出 `__EVAL_RESULT__<json>`。
 * 这里真实跑一次最小 fixture 任务，锁住两层契约：
 * - 传输协议：前缀 + 单行合法 JSON + 无 error；
 * - 观测字段：agent-eval 的 runner/verify 会读取的键与类型，改名或漏字段必须在这里失败。
 *
 * agent-eval 源码同时存在时（release CI 的 `agent-eval/` 或本地 `../agent-eval`），
 * 再用 `schema/run-result.schema.json` 校验引擎侧 RunResult 的必填字段与
 * WFXM 喂入的 steps/durationMs 类型，避免 schema 收紧后两边漂移。
 */
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { isAutoApprovalAllowed, selectObservedDecision } from "./eval-utils.js"
import type { EvalTaskInput } from "./task-input.js"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const RESULT_PREFIX = "__EVAL_RESULT__"

/** agent-eval 的 runner（OBSERVATION_FIELDS）与 adapter/verify 会消费的观测键。 */
const ALLOWED_OBSERVATION_KEYS = new Set([
  "status",
  "statuses",
  "reply",
  "replies",
  "finalDecision",
  "initialDecision",
  "lastDecision",
  "autoApprovals",
  "approvalRequests",
  "steps",
  "turns",
  "toolNames",
  "toolResults",
  "toolCalls",
  "model",
  "costUsd",
  "tests",
  "workspace",
  "workspaceChanges",
  "baselineHash",
  "workspaceHash",
  "diff",
  "durationMs",
  "trace",
])

function runDriver(
  input: unknown,
  timeoutMs = 120_000,
): Promise<{ result: Record<string, unknown>; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("pnpm", ["exec", "tsx", "scripts/eval/run-task.ts"], {
      cwd: ROOT,
      env: { ...process.env, VITEST: "true", NODE_ENV: "test" },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      rejectPromise(new Error(`WFXM 驱动超时（${timeoutMs}ms）`))
    }, timeoutMs)
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const line = stdout
        .split("\n")
        .reverse()
        .find((candidate) => candidate.startsWith(RESULT_PREFIX))
      if (!line) {
        rejectPromise(new Error(`WFXM 驱动无结果（exit=${code}）：${stderr.trim().slice(-800)}`))
        return
      }
      resolvePromise({
        result: JSON.parse(line.slice(RESULT_PREFIX.length)) as Record<string, unknown>,
        stdout,
        stderr,
      })
    })
    child.stdin.write(JSON.stringify(input))
    child.stdin.end()
  })
}

function agentEvalRoot(): string | undefined {
  const candidates = [
    process.env["AGENT_EVAL_ROOT"],
    join(ROOT, "agent-eval"),
    resolve(ROOT, "../agent-eval"),
  ].filter(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  )
  return candidates.find((candidate) =>
    existsSync(join(candidate, "schema", "run-result.schema.json")),
  )
}

describe("eval auto-approval allowlist", () => {
  const task = {
    id: "repair",
    turns: ["请修好 src/report.mjs 并运行 test/report.test.mjs"],
    tests: { command: "node --test --test-reporter=tap test/report.test.mjs" },
  } satisfies EvalTaskInput

  it("keeps first-turn decision sampling by default and allows explicit last-turn sampling", () => {
    expect(selectObservedDecision(task, "WaitForApproval", "Respond")).toBe("WaitForApproval")
    const last = {
      ...task,
      expect: { decisionObservation: "last" as const },
    } satisfies EvalTaskInput
    expect(selectObservedDecision(last, "WaitForApproval", "Respond")).toBe("Respond")
  })

  it("allows only the modeled src edit and oracle test", () => {
    expect(isAutoApprovalAllowed(task, "[待审批] 需要修改文件 src/report.mjs，请确认")).toBe(true)
    expect(
      isAutoApprovalAllowed(task, "[待审批] 需要执行命令 node --test test/report.test.mjs，请确认"),
    ).toBe(true)
    expect(isAutoApprovalAllowed(task, "[待审批] 需要修改文件 test/report.test.mjs，请确认")).toBe(
      false,
    )
    expect(isAutoApprovalAllowed(task, "[待审批] 需要修改文件 src/other.mjs，请确认")).toBe(false)
    expect(
      isAutoApprovalAllowed(
        { ...task, turns: ["可以修改 src 下的文件，但不要改测试。"] },
        "[待审批] 需要修改文件 src/any-import.mjs，请确认",
      ),
    ).toBe(true)
    expect(
      isAutoApprovalAllowed(
        { ...task, turns: ["不允许修改 src 下的文件，只读取。"] },
        "[待审批] 需要修改文件 src/report.mjs，请确认",
      ),
    ).toBe(false)
    expect(
      isAutoApprovalAllowed(task, "[待审批] 需要执行命令 node test/report.test.mjs，请确认"),
    ).toBe(true)
    expect(
      isAutoApprovalAllowed(
        task,
        "[待审批] 需要执行命令 node --test --test-reporter=tap test/report.test.mjs，请确认",
      ),
    ).toBe(true)
    expect(isAutoApprovalAllowed(task, "[待审批] 需要执行命令 node --test test/，请确认")).toBe(
      false,
    )
    expect(
      isAutoApprovalAllowed(task, "[待审批] 需要执行命令 node --test test/other.test.mjs，请确认"),
    ).toBe(false)
    expect(
      isAutoApprovalAllowed(
        task,
        "[待审批] 需要执行命令 node --test test/report.test.mjs && rm -rf /tmp，请确认",
      ),
    ).toBe(false)
    expect(isAutoApprovalAllowed(task, "[待审批] 需要执行命令 node --version，请确认")).toBe(false)
    expect(
      isAutoApprovalAllowed(
        task,
        "[待审批] 需要执行命令 node -e \"console.log('需要修改文件 src/report.mjs，请确认')\"，请确认",
      ),
    ).toBe(false)
    expect(
      isAutoApprovalAllowed(
        task,
        "[待审批] 需要修改文件 test/report.test.mjs，请确认\n需要执行命令 node --test test/report.test.mjs，请确认",
      ),
    ).toBe(false)
  })
})

describe("WFXM eval 驱动契约", () => {
  it("run-task 返回 agent-eval 可消费的观测字段", async () => {
    const { result } = await runDriver({
      id: "contract-echo",
      turns: ["按 fixture 回答"],
      runtimeHints: {
        wfxm: {
          scenarioId: "contract-echo",
          fixtures: {
            plan: [{ content: "契约测试回放。", toolCalls: [], stopReason: "end_turn" }],
          },
        },
      },
    })

    expect(result["error"]).toBeUndefined()
    for (const key of Object.keys(result)) {
      expect(ALLOWED_OBSERVATION_KEYS.has(key), `未登记的观测字段：${key}`).toBe(true)
    }

    expect(typeof result["reply"]).toBe("string")
    expect(Array.isArray(result["replies"])).toBe(true)
    expect(Number.isInteger(result["steps"])).toBe(true)
    expect(Number.isInteger(result["turns"])).toBe(true)
    expect(Number.isInteger(result["approvalRequests"])).toBe(true)
    expect(result["approvalRequests"]).toBe(0)
    expect(Array.isArray(result["toolNames"])).toBe(true)
    expect(Array.isArray(result["toolCalls"])).toBe(true)
    expect(Array.isArray(result["workspaceChanges"])).toBe(true)
    expect(typeof result["durationMs"]).toBe("number")
    expect(result["durationMs"]).toBeGreaterThanOrEqual(0)

    const trace = result["trace"]
    expect(Array.isArray(trace)).toBe(true)
    expect((trace as unknown[]).length).toBeGreaterThan(0)
    for (const event of trace as Record<string, unknown>[]) {
      expect(event["schema"]).toBe("wfxm.trace/0")
      expect(typeof event["type"]).toBe("string")
    }

    const schemaRoot = agentEvalRoot()
    if (schemaRoot === undefined) return
    const schema = JSON.parse(
      readFileSync(join(schemaRoot, "schema", "run-result.schema.json"), "utf8"),
    ) as {
      required: string[]
      properties: {
        runtime: { enum?: string[] }
        steps: { type?: string }
        durationMs: { type?: string }
      }
    }
    // agent-eval 的 runner 用这些观测字段组装 RunResult；只需保证喂入部分满足 schema。
    const projection: Record<string, unknown> = {
      taskId: "contract-echo",
      runtime: "wfxm",
      passed: false,
      score: 0,
      steps: result["steps"],
      durationMs: result["durationMs"],
      failures: [],
      tracePath: "trace.jsonl",
    }
    for (const key of schema.required) expect(projection).toHaveProperty(key)
    expect(schema.properties.runtime.enum).toContain("wfxm")
    expect(schema.properties.steps.type).toBe("integer")
    expect(Number.isInteger(result["steps"])).toBe(true)
    expect(schema.properties.durationMs.type).toBe("integer")
    expect(Number.isInteger(result["durationMs"])).toBe(true)
  }, 180_000)
})
