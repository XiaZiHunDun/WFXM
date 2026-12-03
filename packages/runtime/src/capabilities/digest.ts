/**
 * Phase 15：稳定序列化 + 内容摘要。
 *
 * 安装请求批准时需要重算 digest，确保批准前文件/manifest 没被替换。
 * 键排序与 policy-gate 的 canonicalJson 保持一致，避免同一对象出现
 * 两个不同摘要。
 */
import { createHash } from "node:crypto"

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
}

export function capabilityDigest(manifest: unknown, payload?: unknown): string {
  const material = canonicalJson({ manifest, payload: payload ?? null })
  return createHash("sha256").update(material, "utf8").digest("hex")
}
