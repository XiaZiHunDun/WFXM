import { DEFAULT_APPROVAL_TTL_MS } from "@butler/domain/governance/types.js"

/** Shared approval window default; `<= 0` means "never expire". */
export { DEFAULT_APPROVAL_TTL_MS }

/**
 * P13-C：legacy 审批与任务审批共用的 TTL 解析。
 * 缺省/非法值返回 undefined，调用方落到各自默认（30 分钟）；
 * 非正值统一转成 0，表示关闭过期。
 */
export function resolveApprovalTtlMs(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number | undefined {
  const raw = (env["BUTLER_V5_APPROVAL_TTL_MS"] ?? "").trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    logger?.warn(`[approval] invalid BUTLER_V5_APPROVAL_TTL_MS=${raw}; using default`)
    return undefined
  }
  return parsed <= 0 ? 0 : parsed
}
