/**
 * 每轮 turn traces 的调试日志开关。
 *
 * 线上排查「轮次用满 / 工具反复调用」时，只靠日志看不到 traces，
 * 打开 `BUTLER_V5_TURN_TRACES=1` 后每轮把 traces 打到进程日志。
 */
export interface TurnTraceLogger {
  info?(message: string): void
  warn(message: string, extra?: unknown): void
}

const TRUTHY = new Set(["1", "true", "yes", "on"])

export function isTurnTraceLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env["BUTLER_V5_TURN_TRACES"] ?? "").trim().toLowerCase())
}

export function formatTurnTraces(conversationId: string, traces: readonly string[]): string {
  return `[butler] ${conversationId} traces=${traces.join(" ")}`
}

/** 开关打开时写一条 traces 日志；logger 没有 info 时退回 warn。 */
export function logTurnTraces(
  logger: TurnTraceLogger,
  conversationId: string,
  traces: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isTurnTraceLogEnabled(env)) return
  const line = formatTurnTraces(conversationId, traces)
  if (logger.info !== undefined) logger.info(line)
  else logger.warn(line)
}
