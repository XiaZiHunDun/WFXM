/**
 * Cron execution.
 *
 * 定时任务走与渠道入口同一条 `ButlerRuntime` 路径：会话、记忆投影、hook 与
 * 问题上报都由运行时统一处理，只通过 `allowedTools` 收窄到只读工具白名单。
 */
import {
  SCHEDULE_SAFE_TOOL_NAMES,
  SCHEDULE_SUBJECT,
  buildScheduleRunTrigger,
  isQuietScheduleReply,
  validateRunTrigger,
  type ScheduleJobSpec,
} from "@butler/domain/runtime.js"
import type { ButlerRuntime } from "@butler/runtime/butler/butler-runtime.js"
import { createButlerRuntimeProvider } from "./runtime-provider.js"
import type { Wiring } from "../bootstrap/wiring.js"

/** 只依赖装配里的管家本体，便于测试注入假运行时。 */
export interface ScheduleRuntimeProvider {
  assembly(): Promise<{ readonly butler: ButlerRuntime }>
}

export interface ScheduleFireInput {
  readonly wiring: Wiring
  readonly job: ScheduleJobSpec
  readonly conversationId: string
  readonly idempotencyKey: string
  readonly deadline: Date | null
  readonly env?: NodeJS.ProcessEnv
  /** 测试接缝：注入假装配，避免真实模型调用。 */
  readonly provider?: ScheduleRuntimeProvider
}

export interface ScheduleFireResult {
  readonly reply: string
  readonly route: "rule" | "agent"
  readonly traces: readonly string[]
  readonly quiet: boolean
}

/**
 * 执行一个 Schedule 任务：RunTrigger 只做前置校验，实际执行交给管家运行时。
 * 只读白名单由运行时的 per-run `allowedTools` 强制执行。
 */
export async function runScheduleJob(input: ScheduleFireInput): Promise<ScheduleFireResult> {
  const env = input.env ?? process.env
  const trigger = buildScheduleRunTrigger({
    jobId: input.job.id,
    goal: input.job.goal,
    conversationId: input.conversationId,
    idempotencyKey: input.idempotencyKey,
    everyMs: input.job.everyMs,
    quietSuccess: input.job.quietSuccess,
  })
  const validated = validateRunTrigger(trigger)
  if (!validated.ok) {
    throw new Error(`invalid Schedule RunTrigger: ${validated.reason}`)
  }

  const provider = input.provider ?? createButlerRuntimeProvider(input.wiring, { env })
  const assembly = await provider.assembly()
  const result = await assembly.butler.handle({
    conversationId: input.conversationId,
    userId: SCHEDULE_SUBJECT,
    projectId: "schedule",
    content: input.job.goal,
    messageId: input.idempotencyKey,
    allowedTools: SCHEDULE_SAFE_TOOL_NAMES,
  })

  return {
    reply: result.reply,
    route: result.route,
    traces: result.traces,
    quiet: isQuietScheduleReply(result.reply, input.job.quietSuccess),
  }
}
