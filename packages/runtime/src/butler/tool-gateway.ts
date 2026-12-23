/**
 * Phase 19-D：工具网关。
 *
 * 所有工具调用（内置、渠道扩展、MCP、媒体）都从这里过一遍：
 *   裁剪（写工作区工具一律拒绝）→ 参数校验 → 单轮/单工具预算 → 超时
 *   → 输出截断（头 + 尾 + 省略中段）。
 *
 * 网关不执行 IO：executor 由调用方注入，因此可以单测、可以换实现。
 */
import type { ButlerToolDescriptor } from "./tool-descriptor.js"
import { descriptorOf, isForbiddenButlerTool } from "./tool-descriptor.js"

export interface ToolCallInput {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

export interface ToolCallOutcome {
  readonly output: string
  readonly failed?: boolean
  readonly truncated?: boolean
}

const DEFAULT_OUTPUT_BUDGET_CHARS = 4_000
const DEFAULT_TOOL_TIMEOUT_MS = 30_000

/** 参数签名：键排序后序列化，用于识别“同名同参”的重复调用。 */
export function stableToolArgs(args: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(args, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    )
    return Object.fromEntries(entries)
  })
}

/** 单轮同名工具调用计数：超限直接拒绝，避免模型空转。 */
export class ToolCallLedger {
  private readonly counts = new Map<string, number>()

  consume(name: string, max: number | undefined): boolean {
    const used = this.counts.get(name) ?? 0
    if (max !== undefined && used >= max) return false
    this.counts.set(name, used + 1)
    return true
  }

  used(name: string): number {
    return this.counts.get(name) ?? 0
  }
}

/** 输出截断：保留头尾，省略中段，避免一次 read_file 吃掉整个上下文预算。 */
export function boundToolOutput(
  output: string,
  budget: number,
): { readonly text: string; readonly truncated: boolean } {
  if (budget <= 0 || output.length <= budget) return { text: output, truncated: false }
  // 预留省略标记的位置，保证 text 与 budget 同量级。
  const head = Math.max(1, Math.floor(budget * 0.6) - 8)
  const tail = Math.max(1, budget - head - 24)
  const omitted = output.length - head - tail
  const text = `${output.slice(0, head)}\n…（省略 ${omitted} 字符）…\n${output.slice(output.length - tail)}`
  return { text, truncated: true }
}

function typeMatches(expected: unknown, value: unknown): boolean {
  if (Array.isArray(expected)) return expected.some((item) => typeMatches(item, value))
  switch (expected) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "boolean":
      return typeof value === "boolean"
    case "array":
      return Array.isArray(value)
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value)
    default:
      return true
  }
}

function describeExpected(expected: unknown): string {
  return Array.isArray(expected) ? expected.map(String).join(" 或 ") : String(expected)
}

/**
 * 参数校验：只校验必填与基础类型。
 * 校验失败不重试，把可读原因回灌给模型，由它自己纠正。
 */
export function validateToolArgs(
  descriptor: ButlerToolDescriptor,
  args: Readonly<Record<string, unknown>>,
): string | null {
  const required = descriptor.parameters.required ?? []
  for (const key of required) {
    const value = args[key]
    if (value === undefined || value === null || value === "") {
      return `缺少必填参数 ${key}。`
    }
  }
  const properties = descriptor.parameters.properties ?? {}
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    const property = properties[key]
    if (property === undefined || typeof property !== "object" || property === null) continue
    const expected = (property as { type?: unknown }).type
    if (!typeMatches(expected, value)) {
      return `参数 ${key} 类型不对，需要 ${describeExpected(expected)}。`
    }
  }
  return null
}

export interface ToolGatewayOptions {
  readonly maxCallsPerTurn?: number
  readonly timeoutMs?: number
  readonly outputBudgetChars?: number
}

/**
 * 网关的纯判定部分：拒绝清单 + 参数 + 预算。
 * 超时与输出截断在 `run` 中完成。
 */
export class ToolGateway {
  constructor(private readonly options: ToolGatewayOptions = {}) {}

  descriptor(name: string): ButlerToolDescriptor {
    const descriptor = descriptorOf(name)
    return {
      ...descriptor,
      timeoutMs: this.options.timeoutMs ?? descriptor.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      outputBudgetChars:
        this.options.outputBudgetChars ??
        descriptor.outputBudgetChars ??
        DEFAULT_OUTPUT_BUDGET_CHARS,
    }
  }

  /** 返回拒绝原因；null 表示可以执行。 */
  authorize(
    call: ToolCallInput,
    ledger: ToolCallLedger,
  ): { readonly descriptor: ButlerToolDescriptor; readonly reason: string | null } {
    const descriptor = this.descriptor(call.name)
    if (isForbiddenButlerTool(call.name)) {
      return { descriptor, reason: `管家层不提供写工作区工具：${call.name}。请交给任务层。` }
    }
    const invalid = validateToolArgs(descriptor, call.args)
    if (invalid !== null) return { descriptor, reason: invalid }
    const max = descriptor.maxCallsPerTurn ?? this.options.maxCallsPerTurn
    if (!ledger.consume(call.name, max)) {
      return {
        descriptor,
        reason:
          max === 1
            ? `本轮 ${call.name} 调用次数已达上限（单轮仅限 1 次），不要再调用该工具，请直接基于已执行的结果回复用户（如需再次操作请等下一轮，不要当作系统故障）。`
            : `本轮 ${call.name} 调用次数已达上限（单轮上限 ${max} 次），不要再调用该工具，请直接用已完成操作和未完成部分给出结论。`,
      }
    }
    return { descriptor, reason: null }
  }

  async run(
    call: ToolCallInput,
    execute: (signal: AbortSignal) => Promise<ToolCallOutcome>,
  ): Promise<ToolCallOutcome & { readonly timedOut?: boolean }> {
    const descriptor = this.descriptor(call.name)
    const timeoutMs = descriptor.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
    const budget = descriptor.outputBudgetChars ?? DEFAULT_OUTPUT_BUDGET_CHARS
    const controller = new AbortController()
    let result: ToolCallOutcome
    try {
      result = await withTimeout(execute(controller.signal), timeoutMs, () => controller.abort())
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        return {
          output: `工具 ${call.name} 执行超时（${timeoutMs}ms），已中止。`,
          failed: true,
          timedOut: true,
        }
      }
      throw error
    }
    const bounded = boundToolOutput(result.output, budget)
    return bounded.truncated ? { ...result, output: bounded.text, truncated: true } : result
  }
}

class ToolTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`tool timed out after ${timeoutMs}ms`)
    this.name = "ToolTimeoutError"
  }
}

function withTimeout<T>(run: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  if (timeoutMs <= 0) return run
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new ToolTimeoutError(timeoutMs))
    }, timeoutMs)
  })
  return Promise.race([run, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  }) as Promise<T>
}

export function createToolGateway(options: ToolGatewayOptions = {}): ToolGateway {
  return new ToolGateway(options)
}
