/**
 * Detects task replies that claim delivery without tool use or file changes.
 *
 * Complements `isPlanOnlyReply` (short plan sentences): models often emit long
 * multi-line “【任务完成】式” narratives with zero write/read/bash calls.
 */

const READ_ONLY_GOAL =
  /只读|不要改|不改代码|不要修改|仅分析|不要运行写|不落库|不修改任何文件|不要改代码/i

/** Completion / verification claims in owner-facing Chinese (and a few git tokens). */
const DELIVERY_CLAIM =
  /已完成|已确认|已修复|已修改|已更新|已创建|已写入|已运行|已通过|已提交|已实现|已删除|已新增|已同步|已验收|执行完毕|全部通过|测试通过|修改完成|实现完成|全绿|落库|完成.{0,12}事|git\s+log|# pass|commit\s*[:：]|push|现在我来查看/u

export interface HollowDeliveryInput {
  readonly reply: string
  readonly toolCallsCount: number
  readonly changedFilesCount: number
  readonly goalContext: string
}

/** Owner explicitly asked for read-only / no-write work. */
export function isReadOnlyTaskGoal(goalContext: string): boolean {
  const value = goalContext.trim()
  if (value.length === 0) return false
  return READ_ONLY_GOAL.test(value)
}

/**
 * True when the model claims success but nothing ran and nothing changed.
 * Read-only tasks are exempt so “读完并总结” can still complete.
 */
export function isHollowDeliveryReply(input: HollowDeliveryInput): boolean {
  const { reply, toolCallsCount, changedFilesCount, goalContext } = input
  if (toolCallsCount > 0 || changedFilesCount > 0) return false
  if (isReadOnlyTaskGoal(goalContext)) return false
  const value = reply.trim()
  if (value.length === 0) return false
  return DELIVERY_CLAIM.test(value)
}

export const HOLLOW_DELIVERY_FAILURE_MESSAGE =
  "模型声称已完成但未检测到任何工具调用或文件改动；请重试、拆小任务，或要求附带 git log / pnpm test 证据。"
