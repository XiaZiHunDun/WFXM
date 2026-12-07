import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { LLMAdapter, LLMAssistantResponse, LLMMessage, LLMTool } from "./llm-provider.js"

type FixtureEntry = {
  readonly content?: string
  readonly toolCalls?: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[]
  readonly stopReason?: LLMAssistantResponse["stopReason"]
  /**
   * 可选：让该次调用失败，用于确定性验证 LLM 失败信封 / incident 链路。
   * 非空字符串时直接 `Effect.fail(new Error(error))`，不返回内容。
   */
  readonly error?: string
  /**
   * 可选延迟：只用于评估场景注入慢 LLM / 超时行为。
   * Effect.timeout 会中断 sleep，因此仍能验证调用侧的超时守卫。
   */
  readonly latencyMs?: number
  /**
   * D23: optional `usage` so scripted-LLM fixtures and recorded traces
   * can carry token counts through the boundary and exercise the trace
   * event first-class field. Most fixtures omit this and the field
   * stays `undefined`.
   */
  readonly usage?: LLMAssistantResponse["usage"]
}

type FixtureFile = {
  readonly responses?: readonly FixtureEntry[]
}

const counters = new Map<string, number>()

function fixtureKey(dir: string, role: string): string {
  return `${dir}::${role}`
}

/** Reset per-role call counters (tests only). */
export function resetFixtureLLMCounters(): void {
  counters.clear()
}

export function fixtureLLMPath(fixtureDir: string, role: string): string {
  return join(fixtureDir, `${role}.json`)
}

export function makeFixtureLLMAdapter(args: {
  readonly fixtureDir: string
  readonly role: string
}): LLMAdapter {
  const path = fixtureLLMPath(args.fixtureDir, args.role)
  let responses: readonly FixtureEntry[] = []
  if (existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as FixtureFile
    responses = parsed.responses ?? []
  }
  const key = fixtureKey(args.fixtureDir, args.role)
  return {
    complete: (
      _messages: readonly LLMMessage[],
      _opts?: { readonly tools?: readonly LLMTool[] },
    ) => {
      const index = counters.get(key) ?? 0
      counters.set(key, index + 1)
      const entry = responses[index] ?? {
        content: `[fixture exhausted: ${args.role}#${index}]`,
        toolCalls: [],
        stopReason: "end_turn" as const,
      }
      if (entry.error !== undefined && entry.error !== "") {
        return Effect.fail(new Error(entry.error))
      }
      const response = {
        content: entry.content ?? "",
        toolCalls: entry.toolCalls ?? [],
        stopReason: entry.stopReason ?? "end_turn",
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
      }
      if (entry.latencyMs !== undefined && entry.latencyMs > 0) {
        return Effect.sleep(entry.latencyMs).pipe(Effect.map(() => response))
      }
      return Effect.succeed(response)
    },
  }
}

export function pickLLMFixtureDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env["BUTLER_V5_LLM_FIXTURE_DIR"] ?? "").trim()
  return raw || undefined
}
