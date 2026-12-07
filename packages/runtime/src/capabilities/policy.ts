/**
 * Phase 15：能力安装/曝光策略。
 *
 * 读取顺序：项目 `.butler/capabilities.json` > `BUTLER_V5_CAPABILITY_POLICY_PATH`
 * > 单项 ENV > 默认值。任何解析失败都回落默认值（fail-closed），绝不因为
 * 文件写错而放宽限制。
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { isCapabilityKind, type CapabilityKind } from "@butler/domain/capability.js"

export type CapabilityInstallSourceKind = "local" | "attachment" | "inline" | "registry"

export interface CapabilityPolicy {
  readonly version: 1
  readonly enabledKinds: readonly CapabilityKind[]
  readonly install: {
    readonly allowSources: readonly CapabilityInstallSourceKind[]
    readonly requireApproval: boolean
    readonly maxInstalled: number
  }
  readonly mcp: { readonly allowStdio: boolean; readonly hostAllowlist: readonly string[] }
  readonly skills: { readonly maxBytes: number }
  readonly plugins: { readonly enabled: boolean; readonly allowCodeExecution: boolean }
  readonly exposure: { readonly maxTaskTools: number; readonly maxButlerTools: number }
}

export const DEFAULT_CAPABILITY_POLICY: CapabilityPolicy = {
  version: 1,
  enabledKinds: ["skill", "mcp", "tool"],
  install: {
    allowSources: ["local", "attachment", "inline"],
    requireApproval: true,
    maxInstalled: 50,
  },
  mcp: { allowStdio: false, hostAllowlist: [] },
  skills: { maxBytes: 64 * 1024 },
  plugins: { enabled: false, allowCodeExecution: false },
  exposure: { maxTaskTools: 32, maxButlerTools: 16 },
}

const SOURCE_KINDS: readonly CapabilityInstallSourceKind[] = [
  "local",
  "attachment",
  "inline",
  "registry",
]

export interface LoadCapabilityPolicyResult {
  readonly policy: CapabilityPolicy
  readonly warnings: readonly string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseKinds(value: unknown): readonly CapabilityKind[] | null {
  if (!Array.isArray(value)) return null
  const kinds: CapabilityKind[] = []
  for (const entry of value) {
    if (!isCapabilityKind(entry)) return null
    if (!kinds.includes(entry)) kinds.push(entry)
  }
  return kinds
}

function parseSources(value: unknown): readonly CapabilityInstallSourceKind[] | null {
  if (!Array.isArray(value)) return null
  const sources: CapabilityInstallSourceKind[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || !SOURCE_KINDS.includes(entry as CapabilityInstallSourceKind)) {
      return null
    }
    const source = entry as CapabilityInstallSourceKind
    if (!sources.includes(source)) sources.push(source)
  }
  return sources
}

function parseStringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) return null
    out.push(entry.trim())
  }
  return out
}

function positiveInt(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
}

function readPolicyFile(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return null
  }
}

/**
 * 把任意 JSON 归一化到 CapabilityPolicy。
 * 返回 warnings 供控制台展示；调用方不要因为 warning 中止启动。
 */
export function normalizeCapabilityPolicy(
  raw: unknown,
  base: CapabilityPolicy = DEFAULT_CAPABILITY_POLICY,
): LoadCapabilityPolicyResult {
  const warnings: string[] = []
  const record = asRecord(raw)
  if (!record) {
    return { policy: base, warnings: ["capability policy root must be an object; using defaults"] }
  }
  if (record["version"] !== undefined && record["version"] !== 1) {
    warnings.push("capability policy version must be 1; using defaults")
    return { policy: base, warnings }
  }

  const enabledKinds = record["enabledKinds"]
  const parsedKinds = enabledKinds === undefined ? base.enabledKinds : parseKinds(enabledKinds)
  if (parsedKinds === null) warnings.push("enabledKinds is invalid; keeping default")

  const installRaw = record["install"]
  let install = base.install
  if (installRaw !== undefined) {
    const obj = asRecord(installRaw)
    if (!obj) {
      warnings.push("install must be an object; keeping default")
    } else {
      const sources = obj["allowSources"]
      const parsedSources = sources === undefined ? install.allowSources : parseSources(sources)
      if (parsedSources === null) warnings.push("install.allowSources is invalid; keeping default")
      const requireApproval = obj["requireApproval"]
      if (requireApproval !== undefined && typeof requireApproval !== "boolean") {
        warnings.push("install.requireApproval must be boolean; keeping default")
      }
      const maxInstalled = obj["maxInstalled"]
      const parsedMax =
        maxInstalled === undefined ? install.maxInstalled : positiveInt(maxInstalled)
      if (parsedMax === null) warnings.push("install.maxInstalled must be a positive integer")
      install = {
        allowSources: parsedSources ?? install.allowSources,
        requireApproval:
          typeof requireApproval === "boolean" ? requireApproval : install.requireApproval,
        maxInstalled: parsedMax ?? install.maxInstalled,
      }
    }
  }

  const mcpRaw = record["mcp"]
  let mcp = base.mcp
  if (mcpRaw !== undefined) {
    const obj = asRecord(mcpRaw)
    if (!obj) {
      warnings.push("mcp must be an object; keeping default")
    } else {
      const allowStdio = obj["allowStdio"]
      const allowlist = obj["hostAllowlist"]
      const parsedAllowlist =
        allowlist === undefined ? mcp.hostAllowlist : parseStringList(allowlist)
      if (allowlist !== undefined && parsedAllowlist === null) {
        warnings.push("mcp.hostAllowlist must be a string array; keeping default")
      }
      mcp = {
        allowStdio: typeof allowStdio === "boolean" ? allowStdio : mcp.allowStdio,
        hostAllowlist: parsedAllowlist ?? mcp.hostAllowlist,
      }
    }
  }

  const skillsRaw = record["skills"]
  let skills = base.skills
  if (skillsRaw !== undefined) {
    const obj = asRecord(skillsRaw)
    const maxBytes = obj ? positiveInt(obj["maxBytes"]) : null
    if (maxBytes === null) warnings.push("skills.maxBytes must be a positive integer")
    skills = { maxBytes: maxBytes ?? skills.maxBytes }
  }

  const pluginsRaw = record["plugins"]
  let plugins = base.plugins
  if (pluginsRaw !== undefined) {
    const obj = asRecord(pluginsRaw)
    if (!obj) {
      warnings.push("plugins must be an object; keeping default")
    } else {
      const enabled = obj["enabled"]
      const allowCodeExecution = obj["allowCodeExecution"]
      plugins = {
        enabled: typeof enabled === "boolean" ? enabled : plugins.enabled,
        allowCodeExecution:
          typeof allowCodeExecution === "boolean" ? allowCodeExecution : plugins.allowCodeExecution,
      }
    }
  }

  const exposureRaw = record["exposure"]
  let exposure = base.exposure
  if (exposureRaw !== undefined) {
    const obj = asRecord(exposureRaw)
    const maxTaskTools = obj ? positiveInt(obj["maxTaskTools"]) : null
    const maxButlerTools = obj ? positiveInt(obj["maxButlerTools"]) : null
    if (maxTaskTools === null && obj?.["maxTaskTools"] !== undefined) {
      warnings.push("exposure.maxTaskTools must be a positive integer")
    }
    if (maxButlerTools === null && obj?.["maxButlerTools"] !== undefined) {
      warnings.push("exposure.maxButlerTools must be a positive integer")
    }
    exposure = {
      maxTaskTools: maxTaskTools ?? exposure.maxTaskTools,
      maxButlerTools: maxButlerTools ?? exposure.maxButlerTools,
    }
  }

  return {
    policy: {
      version: 1,
      enabledKinds: parsedKinds ?? base.enabledKinds,
      install,
      mcp,
      skills,
      plugins,
      exposure,
    },
    warnings,
  }
}

function envList(env: NodeJS.ProcessEnv, key: string): readonly string[] | undefined {
  const raw = (env[key] ?? "").trim()
  if (!raw) return undefined
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/** 单项 ENV 覆盖；只覆盖合法值，非法值忽略并保留文件/默认值。 */
export function applyCapabilityPolicyEnv(
  policy: CapabilityPolicy,
  env: NodeJS.ProcessEnv,
): { readonly policy: CapabilityPolicy; readonly warnings: readonly string[] } {
  const warnings: string[] = []
  let next = policy

  const kindsRaw = envList(env, "BUTLER_V5_CAPABILITY_KINDS")
  if (kindsRaw) {
    const kinds = parseKinds(kindsRaw)
    if (kinds === null) warnings.push("BUTLER_V5_CAPABILITY_KINDS 非法；已忽略")
    else next = { ...next, enabledKinds: kinds }
  }

  const sourcesRaw = envList(env, "BUTLER_V5_CAPABILITY_ALLOW_SOURCES")
  if (sourcesRaw) {
    const sources = parseSources(sourcesRaw)
    if (sources === null) warnings.push("BUTLER_V5_CAPABILITY_ALLOW_SOURCES 非法；已忽略")
    else next = { ...next, install: { ...next.install, allowSources: sources } }
  }

  const maxInstalled = positiveInt(env["BUTLER_V5_CAPABILITY_MAX_INSTALLED"])
  if (env["BUTLER_V5_CAPABILITY_MAX_INSTALLED"] !== undefined) {
    if (maxInstalled === null) warnings.push("BUTLER_V5_CAPABILITY_MAX_INSTALLED 非法；已忽略")
    else next = { ...next, install: { ...next.install, maxInstalled } }
  }

  const allowStdio = (env["BUTLER_V5_MCP_ALLOW_STDIO"] ?? "").trim().toLowerCase()
  if (allowStdio) {
    next = {
      ...next,
      mcp: { ...next.mcp, allowStdio: allowStdio === "1" || allowStdio === "true" },
    }
  }

  const pluginExecution = (env["BUTLER_V5_PLUGIN_EXECUTION"] ?? "").trim().toLowerCase()
  if (pluginExecution) {
    const enabled =
      pluginExecution === "1" || pluginExecution === "true" || pluginExecution === "on"
    next = {
      ...next,
      plugins: { enabled, allowCodeExecution: enabled },
    }
  }

  return { policy: next, warnings }
}

export function loadCapabilityPolicy(input: {
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}): LoadCapabilityPolicyResult {
  const { cwd, env } = input
  const warnings: string[] = []
  const projectPath = join(cwd, ".butler", "capabilities.json")
  const envPathRaw = (env["BUTLER_V5_CAPABILITY_POLICY_PATH"] ?? "").trim()
  const envPath = envPathRaw ? resolve(envPathRaw) : null

  let policy = DEFAULT_CAPABILITY_POLICY
  let loadedPath: string | null = null
  for (const path of [projectPath, envPath]) {
    if (!path) continue
    const raw = readPolicyFile(path)
    if (raw === null) continue
    const normalized = normalizeCapabilityPolicy(raw, policy)
    policy = normalized.policy
    warnings.push(...normalized.warnings)
    loadedPath = path
    break
  }
  if (loadedPath === null) {
    // 文件不存在是常态；显式给出路径却读失败才值得提示。
    if (envPathRaw) warnings.push(`capability policy not readable: ${envPathRaw}`)
  }

  const applied = applyCapabilityPolicyEnv(policy, env)
  warnings.push(...applied.warnings)
  return { policy: applied.policy, warnings }
}
