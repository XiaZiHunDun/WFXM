import type { Context } from "hono"

/**
 * E3（P13-E）：控制面列表统一分页。
 *
 * 所有 owner 列表接口共用同一套 limit/offset 解析与默认上限，避免某些
 * 端点固定返回 100 条、某些端点无限返回。非法参数返回 400，而不是
 * 静默回退，便于 owner/脚本发现调用错误。
 */
export interface OwnerPageQuery {
  readonly limit: number
  readonly offset: number
}

export type OwnerPageParseResult =
  | { readonly ok: true; readonly page: OwnerPageQuery }
  | { readonly ok: false; readonly reason: string }

export function parseOwnerPage(
  c: Context,
  opts: { readonly defaultLimit: number; readonly maxLimit: number },
): OwnerPageParseResult {
  const limitRaw = c.req.query("limit")
  const limit =
    limitRaw === undefined || limitRaw.trim() === ""
      ? opts.defaultLimit
      : Number.parseInt(limitRaw, 10)
  if (!Number.isFinite(limit) || limit < 1 || limit > opts.maxLimit) {
    return {
      ok: false,
      reason: `limit 参数超出范围（1-${opts.maxLimit}，默认 ${opts.defaultLimit}）`,
    }
  }
  const offsetRaw = c.req.query("offset")
  const offset =
    offsetRaw === undefined || offsetRaw.trim() === "" ? 0 : Number.parseInt(offsetRaw, 10)
  if (!Number.isFinite(offset) || offset < 0) {
    return { ok: false, reason: "offset 参数无效（>=0，默认 0）" }
  }
  return { ok: true, page: { limit, offset } }
}

/** 对内存中已取出的列表做分页（适用于无 store offset 能力的端口）。 */
export function sliceOwnerPage<T>(items: readonly T[], page: OwnerPageQuery): readonly T[] {
  return items.slice(page.offset, page.offset + page.limit)
}
