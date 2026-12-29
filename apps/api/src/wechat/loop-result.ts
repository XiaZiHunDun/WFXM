/**
 * 通道命令共用的单轮执行结果与日志接口。
 *
 * 这些类型原本定义在 legacy `inbound-butler.ts` 里；legacy 骨架删除后，
 * 渠道命令只依赖这层类型，避免重新绑回某个具体执行实现。
 */
import type { ConversationLoopResult } from "@butler/runtime/execution/index.js"

/** 单轮管家执行结果，等价于执行层会话循环结果。 */
export type ButlerLoopResult = ConversationLoopResult & {
  /** `/忘记` 时要求 runtime 清除当前会话历史中的对应记忆痕迹。 */
  readonly memoryRedaction?: {
    readonly memoryId: string
    readonly content: string
  }
}

/** 供运维排查的执行日志接口。 */
export interface ButlerLoopLogger {
  warn: (message: string, extra?: unknown) => void
  error: (message: string, error: unknown) => void
}
