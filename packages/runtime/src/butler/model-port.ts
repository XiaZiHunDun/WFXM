/**
 * Butler-layer model port.
 *
 * Deliberately narrower than the task-layer pi Agent: the butler runtime owns
 * its own loop, so the model only needs a chat-completion-shaped call. This
 * keeps the runtime testable without a provider and lets the app inject either
 * the existing LLM adapters or a pi-backed bridge later.
 */
import type { ButlerMessage, ButlerToolCall } from "@butler/ports/core/butler-session.js"
import { DEFAULT_BUTLER_CONTRACT, DEFAULT_BUTLER_IDENTITY } from "./prompt-builder.js"

export interface ButlerTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  /** P14-E：prompt cache 命中读取的 token 数（provider 支持时才有）。 */
  readonly cacheReadTokens?: number
  /** P14-E：本轮写入 prompt cache 的 token 数。 */
  readonly cacheCreationTokens?: number
}

export interface ButlerToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: {
    readonly type: "object"
    readonly properties?: Readonly<Record<string, unknown>>
    readonly required?: readonly string[]
  }
}

export interface ButlerModelReply {
  readonly content: string
  readonly toolCalls?: readonly ButlerToolCall[]
  readonly usage?: ButlerTokenUsage
}

export interface ButlerModelPort {
  complete(request: {
    readonly messages: readonly ButlerMessage[]
    readonly tools?: readonly ButlerToolSpec[]
    /** 可观测性上下文：模型调用会写入 step/llm_call trace。 */
    readonly context?: {
      readonly conversationId: string
      readonly turnId?: string | null
      readonly runId?: string | null
      readonly subject?: string
    }
  }): Promise<ButlerModelReply>
}

export const ZERO_USAGE: ButlerTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
}

/**
 * 兼容出口：整段默认提示词 = S0 身份 + S5 行为契约。
 * 真实组装在 `prompt-builder.ts`；这里只保证旧的引用方拿到同样的文本。
 */
export const DEFAULT_BUTLER_SYSTEM_PROMPT = `${DEFAULT_BUTLER_IDENTITY}\n${DEFAULT_BUTLER_CONTRACT}`
