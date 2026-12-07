/**
 * 远程能力 registry 的拉取与摘要校验。
 *
 * 只做索引发现与 pinned digest 校验，不执行任何远程代码。
 * 安全约束：
 * - 只允许 https；
 * - host 必须在 `BUTLER_V5_CAPABILITY_REGISTRY_HOSTS` 白名单内；
 * - 响应体大小与超时受限；
 * - 摘要不匹配的条目进入 rejected，不参与安装。
 */
import { capabilityDigest } from "./digest.js"

export interface RegistryEntryInput {
  readonly kind?: unknown
  readonly name?: unknown
  readonly digest?: unknown
  readonly manifest?: unknown
  readonly source?: unknown
}

export interface VerifiedRegistryEntry {
  readonly name: string
  readonly digest: string
  readonly manifest: unknown
  readonly source?: string
}

export interface RegistryRejection {
  readonly name: string
  readonly reason: string
}

export interface RegistryVerification {
  readonly entries: readonly VerifiedRegistryEntry[]
  readonly rejected: readonly RegistryRejection[]
}

export interface FetchRegistryOptions {
  readonly url: string
  readonly allowHosts: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly maxBytes?: number
}

export type FetchRegistryResult =
  ({ readonly ok: true } & RegistryVerification) | { readonly ok: false; readonly reason: string }

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BYTES = 1024 * 1024

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 校验 registry 索引内容；调用方仍需对每个条目做安装授权。 */
export function verifyRegistryIndex(raw: unknown): RegistryVerification {
  const entries: VerifiedRegistryEntry[] = []
  const rejected: RegistryRejection[] = []
  const root = asRecord(raw)
  const list = root?.["entries"]
  if (!Array.isArray(list)) {
    return { entries, rejected: [{ name: "(index)", reason: "entries 必须是数组" }] }
  }
  for (const item of list) {
    const record = asRecord(item) as RegistryEntryInput | null
    const name = typeof record?.name === "string" ? record.name : ""
    const digest = typeof record?.digest === "string" ? record.digest : ""
    if (record === null || name === "" || digest === "" || record.manifest === undefined) {
      rejected.push({ name: name || "(unknown)", reason: "缺少 name/digest/manifest" })
      continue
    }
    const actual = capabilityDigest(record.manifest)
    if (actual !== digest) {
      rejected.push({ name, reason: "摘要不匹配" })
      continue
    }
    entries.push({
      name,
      digest,
      manifest: record.manifest,
      ...(typeof record.source === "string" ? { source: record.source } : {}),
    })
  }
  return { entries, rejected }
}

export async function fetchRegistryIndex(
  options: FetchRegistryOptions,
): Promise<FetchRegistryResult> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(options.url)
  } catch {
    return { ok: false, reason: "registry URL 非法" }
  }
  if (parsedUrl.protocol !== "https:") {
    return { ok: false, reason: "registry 只允许 https" }
  }
  const host = parsedUrl.hostname.toLowerCase()
  const allow = options.allowHosts.map((item) => item.trim().toLowerCase()).filter(Boolean)
  if (allow.length === 0 || !allow.includes(host)) {
    return { ok: false, reason: `registry host 未授权：${host}` }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const res = await (options.fetchImpl ?? fetch)(parsedUrl.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
    if (!res.ok) return { ok: false, reason: `registry 请求失败：HTTP ${res.status}` }
    const text = await res.text()
    if (new TextEncoder().encode(text).byteLength > (options.maxBytes ?? DEFAULT_MAX_BYTES)) {
      return { ok: false, reason: "registry 索引超过大小上限" }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return { ok: false, reason: "registry 返回非法 JSON" }
    }
    const root = asRecord(raw)
    if (root?.["version"] !== 1) return { ok: false, reason: "registry 索引 version 必须为 1" }
    return { ok: true, ...verifyRegistryIndex(raw) }
  } catch (error) {
    const message =
      error instanceof Error && error.name === "AbortError"
        ? "registry 请求超时"
        : `registry 请求失败：${error instanceof Error ? error.message : String(error)}`
    return { ok: false, reason: message }
  } finally {
    clearTimeout(timer)
  }
}
