/**
 * Phase 19-C：管家 Hook 通道。
 *
 * 目标：把「固定 7 个回调」变成一条有顺序、有超时、有失败策略的通道，
 * 让垃圾检测、审批疲劳、工具裁剪、出站改写都通过同一套机制生效。
 *
 * 失败策略（spec §8-Q2 已决）：
 *   - 默认 `open`：hook 自身出错不阻断本轮；
 *   - 门禁类（`beforeTool` 且工具副作用是 write/external）默认 `closed`：
 *     hook 出错即拒绝该工具调用，并给出可读原因。
 * 每个 hook 可以显式覆盖 `failPolicy`；每次生效都写 trace（`hook:<name>:...`）。
 */

export type ButlerSideEffect = "none" | "read" | "write" | "external"

export type HookFailPolicy = "open" | "closed"

export interface ButlerHookContext {
  readonly conversationId: string
  readonly userId: string
  readonly projectId?: string
  readonly content: string
  readonly messageId?: string
  /** 原始轮次输入（渠道命令等内置 hook 需要完整字段）。 */
  readonly input?: unknown
  /** 本轮 trace 缓冲；hook 可以追加自己的观测点。 */
  readonly traces: string[]
}

export interface ButlerToolCallView {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  /** 由工具描述符提供；缺省按只读处理。 */
  readonly sideEffect?: ButlerSideEffect
}

export interface ButlerToolResultView {
  readonly output: string
  readonly failed?: boolean
  readonly taskId?: string
}

export interface ButlerModelRequestView {
  readonly toolNames: readonly string[]
}

export interface ButlerRouteView {
  readonly route: "rule" | "agent"
  readonly rule?: string
}

export interface ButlerSessionMemoryRedaction {
  readonly memoryId: string
  readonly content: string
}

/** `beforeTurn` 的短路结果：直接出站，不再进 rule / agent。 */
export interface ButlerTurnVeto {
  readonly reply: string
  readonly traces?: readonly string[]
  /** 命中的 hook 名，写进 `result.rule` 便于归因。 */
  readonly rule?: string
  /** `/忘记` 等命令要求从当前会话历史中清除已忘记记忆的痕迹。 */
  readonly memoryRedaction?: ButlerSessionMemoryRedaction
}

/** `beforeTool` 的拒绝结果：模型会收到原因，工具不执行。 */
export interface ButlerToolVeto {
  readonly reason: string
  readonly traces?: readonly string[]
}

export interface ButlerHook {
  readonly name: string
  readonly failPolicy?: HookFailPolicy
  readonly timeoutMs?: number
  beforeTurn?(ctx: ButlerHookContext): Promise<ButlerTurnVeto | null | void>
  afterRoute?(ctx: ButlerHookContext, route: ButlerRouteView): Promise<void>
  beforeModel?(ctx: ButlerHookContext, request: ButlerModelRequestView): Promise<void>
  beforeTool?(
    ctx: ButlerHookContext,
    call: ButlerToolCallView,
  ): Promise<ButlerToolVeto | null | void>
  afterTool?(
    ctx: ButlerHookContext,
    call: ButlerToolCallView,
    result: ButlerToolResultView,
  ): Promise<ButlerToolResultView | void>
  afterTurn?(
    ctx: ButlerHookContext,
    result: { readonly reply: string },
  ): Promise<{ readonly reply: string } | void>
  onError?(ctx: ButlerHookContext, error: { readonly message: string }): Promise<void>
}

type HookPhase = keyof Pick<
  ButlerHook,
  "beforeTurn" | "afterRoute" | "beforeModel" | "beforeTool" | "afterTool" | "afterTurn" | "onError"
>

/** 门禁类判定：写/外发工具的前置 hook 出错必须 fail-closed。 */
export function isGateHook(phase: HookPhase, call?: ButlerToolCallView): boolean {
  return phase === "beforeTool" && (call?.sideEffect === "write" || call?.sideEffect === "external")
}

export function resolveFailPolicy(
  hook: ButlerHook,
  phase: HookPhase,
  call?: ButlerToolCallView,
): HookFailPolicy {
  if (hook.failPolicy !== undefined) return hook.failPolicy
  return isGateHook(phase, call) ? "closed" : "open"
}

const DEFAULT_HOOK_TIMEOUT_MS = 2_000

class HookTimeoutError extends Error {
  constructor(name: string, timeoutMs: number) {
    super(`hook ${name} timed out after ${timeoutMs}ms`)
    this.name = "HookTimeoutError"
  }
}

async function withTimeout<T>(name: string, timeoutMs: number, run: Promise<T>): Promise<T> {
  if (timeoutMs <= 0) return run
  // 超时后原 promise 仍可能 reject；先标记为已处理，避免 unhandled rejection。
  run.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      run,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new HookTimeoutError(name, timeoutMs)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Hook 通道。钩子按声明顺序执行；`beforeTurn` / `beforeTool` 首个 veto 生效。
 *
 * 失败按策略处理：`open` 记 trace 后继续；`closed` 让调用方当作 veto 处理。
 * 这里不做业务判断，只负责顺序、超时、失败与 trace。
 */
export class HookRunner {
  constructor(
    private readonly hooks: readonly ButlerHook[],
    private readonly defaults: { readonly timeoutMs?: number } = {},
  ) {}

  list(): readonly ButlerHook[] {
    return this.hooks
  }

  /** 返回第一个短路结果；没有命中返回 null。 */
  async runBeforeTurn(ctx: ButlerHookContext): Promise<ButlerTurnVeto | null> {
    for (const hook of this.hooks) {
      if (hook.beforeTurn === undefined) continue
      const outcome = await this.invoke(hook, "beforeTurn", ctx, () => hook.beforeTurn?.(ctx))
      if (outcome.ok && outcome.value) return outcome.value
      if (!outcome.ok && this.policyOf(hook, "beforeTurn") === "closed") {
        return { reply: "本轮请求被安全策略拦截，请稍后再试。", rule: `hook:${hook.name}` }
      }
    }
    return null
  }

  /** 工具前置门禁；返回 veto 时调用方不得执行工具。 */
  async runBeforeTool(
    ctx: ButlerHookContext,
    call: ButlerToolCallView,
  ): Promise<ButlerToolVeto | null> {
    for (const hook of this.hooks) {
      if (hook.beforeTool === undefined) continue
      const outcome = await this.invoke(
        hook,
        "beforeTool",
        ctx,
        () => hook.beforeTool?.(ctx, call),
        call,
      )
      if (outcome.ok && outcome.value) return outcome.value
      if (!outcome.ok && this.policyOf(hook, "beforeTool", call) === "closed") {
        return {
          reason: `安全检查暂时不可用，已阻止操作 ${call.name}，请稍后再试。`,
          traces: [`hook:${hook.name}:blocked`],
        }
      }
    }
    return null
  }

  async runAfterTool(
    ctx: ButlerHookContext,
    call: ButlerToolCallView,
    result: ButlerToolResultView,
  ): Promise<ButlerToolResultView> {
    let current = result
    for (const hook of this.hooks) {
      if (hook.afterTool === undefined) continue
      const outcome = await this.invoke(hook, "afterTool", ctx, () =>
        hook.afterTool?.(ctx, call, current),
      )
      if (outcome.ok && outcome.value) current = outcome.value
    }
    return current
  }

  async runAfterTurn(
    ctx: ButlerHookContext,
    result: { readonly reply: string },
  ): Promise<{ readonly reply: string }> {
    let current = result
    for (const hook of this.hooks) {
      if (hook.afterTurn === undefined) continue
      const outcome = await this.invoke(hook, "afterTurn", ctx, () =>
        hook.afterTurn?.(ctx, current),
      )
      if (outcome.ok && outcome.value) current = outcome.value
    }
    return current
  }

  async notifyAfterRoute(ctx: ButlerHookContext, route: ButlerRouteView): Promise<void> {
    for (const hook of this.hooks) {
      if (hook.afterRoute === undefined) continue
      await this.invoke(hook, "afterRoute", ctx, () => hook.afterRoute?.(ctx, route))
    }
  }

  async notifyBeforeModel(ctx: ButlerHookContext, request: ButlerModelRequestView): Promise<void> {
    for (const hook of this.hooks) {
      if (hook.beforeModel === undefined) continue
      await this.invoke(hook, "beforeModel", ctx, () => hook.beforeModel?.(ctx, request))
    }
  }

  async notifyError(ctx: ButlerHookContext, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    for (const hook of this.hooks) {
      if (hook.onError === undefined) continue
      await this.invoke(hook, "onError", ctx, () => hook.onError?.(ctx, { message }))
    }
  }

  private policyOf(hook: ButlerHook, phase: HookPhase, call?: ButlerToolCallView): HookFailPolicy {
    return resolveFailPolicy(hook, phase, call)
  }

  private async invoke<T>(
    hook: ButlerHook,
    phase: HookPhase,
    ctx: ButlerHookContext,
    run: () => Promise<T> | undefined,
    call?: ButlerToolCallView,
  ): Promise<{ ok: true; value: T | undefined } | { ok: false }> {
    const timeoutMs = hook.timeoutMs ?? this.defaults.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS
    try {
      const value = await withTimeout(hook.name, timeoutMs, Promise.resolve(run()))
      return { ok: true, value }
    } catch (error) {
      const reason = error instanceof HookTimeoutError ? "timeout" : "error"
      ctx.traces.push(`hook:${hook.name}:${reason}`)
      if (this.policyOf(hook, phase, call) === "closed") {
        ctx.traces.push(`hook:${hook.name}:closed`)
      }
      return { ok: false }
    }
  }
}

export function createHookRunner(
  hooks: readonly ButlerHook[],
  defaults: { readonly timeoutMs?: number } = {},
): HookRunner {
  return new HookRunner(hooks, defaults)
}

/** preTurn 的返回形状；只取 hook 需要的三个字段，避免 runtime 类型反向依赖。 */
export interface PreTurnOutcomeView {
  readonly reply: string
  readonly traces: readonly string[]
  readonly rule?: string
  readonly memoryRedaction?: ButlerSessionMemoryRedaction
}

export type PreTurnFn = (input: unknown) => Promise<PreTurnOutcomeView | null>

/**
 * C3：把渠道 `preTurn` 包装成内置 `beforeTurn` hook。
 *
 * 失败策略 `open`：渠道命令出错等价于“不命中”，继续走 rule/agent，
 * 不能让一条命令的异常吞掉整轮请求。
 */
export function createPreTurnHook(preTurn: PreTurnFn | undefined): ButlerHook | null {
  if (preTurn === undefined) return null
  return {
    name: "pre-turn",
    failPolicy: "open",
    async beforeTurn(ctx) {
      const result = await preTurn(ctx.input)
      if (result === null) return null
      return {
        reply: result.reply,
        traces: [...result.traces],
        rule: result.rule ?? "pre-turn",
        ...(result.memoryRedaction === undefined
          ? {}
          : { memoryRedaction: result.memoryRedaction }),
      }
    },
  }
}
