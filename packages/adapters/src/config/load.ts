/**
 * 加载并合并配置：/etc → ~/.config → ./wfxm.yaml → 显式路径。
 * 凭据与配置分离，读取后合入 `config.providers[].apiKey` 等字段（内存中）。
 */
import { existsSync, readFileSync } from "node:fs"
import { parse as parseYaml } from "yaml"
import { resolveConfigLocation, type ConfigLocation } from "./paths.js"
import { deepMerge, normalizeConfig, normalizeCredentials } from "./schema.js"
import { findPreset, presetApiKey } from "@butler/ports/core/model-presets.js"
import type { ConfigIssue, Credentials, LoadedConfig, WfxmConfig } from "./types.js"

export interface LoadConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
  /** 显式配置路径（--config）；优先级最高。 */
  readonly configPath?: string
}

export interface LoadedConfigResult extends LoadedConfig {
  readonly location: ConfigLocation
  /** 是否真的读到了配置文件；没有时调用方应保持旧 env 行为。 */
  readonly found: boolean
}

function readYamlObject(
  path: string,
  issues: ConfigIssue[],
  label: string,
): Record<string, unknown> {
  try {
    const parsed: unknown = parseYaml(readFileSync(path, "utf8"))
    if (parsed === null || parsed === undefined) return {}
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push({ level: "error", path: label, message: `${path} 根节点必须是对象` })
      return {}
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    issues.push({
      level: "error",
      path: label,
      message: `${path} 解析失败：${error instanceof Error ? error.message : String(error)}`,
    })
    return {}
  }
}

/** 把 credentials 合入配置（credentials 优先于 config.yaml 内的明文 key）。 */
function mergeCredentials(config: WfxmConfig, credentials: Credentials): WfxmConfig {
  const providers = { ...config.providers }
  for (const [id, entry] of Object.entries(credentials.providers)) {
    providers[id] = { ...providers[id], apiKey: entry.apiKey }
  }
  const mail =
    credentials.mail?.password === undefined
      ? config.mail
      : { ...(config.mail ?? {}), password: credentials.mail.password }
  return {
    ...config,
    providers,
    server: {
      ...config.server,
      ...(credentials.server?.inboundSecret === undefined
        ? {}
        : { inboundSecret: credentials.server.inboundSecret }),
    },
    wechat: {
      ...config.wechat,
      ...(credentials.wechat?.token === undefined ? {} : { token: credentials.wechat.token }),
    },
    ...(mail === undefined ? {} : { mail }),
  }
}

/** 配置里没写 key 时，允许用内置 provider 的传统环境变量兜底（CI / 迁移期）。 */
function applyLegacyKeys(
  config: WfxmConfig,
  env: Readonly<Record<string, string | undefined>>,
): WfxmConfig {
  let changed = false
  const providers = { ...config.providers }
  for (const [id, spec] of Object.entries(providers)) {
    if ((spec.apiKey ?? "").trim() !== "") continue
    const legacy = presetApiKey(id, env)
    if (legacy === "") continue
    providers[id] = { ...spec, apiKey: legacy }
    changed = true
  }
  return changed ? { ...config, providers } : config
}

function providerEnvId(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, "_")
}

/** 通用 env 覆盖：WFXM_PROVIDER_<ID>_API_KEY / _BASE_URL、WFXM_MODEL_* 等。 */
function applyGenericEnvOverrides(
  raw: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, unknown> {
  const result = { ...raw }
  const read = (key: string): string | undefined => {
    const value = (env[key] ?? "").trim()
    return value === "" ? undefined : value
  }

  const providersRaw =
    typeof result["providers"] === "object" && result["providers"] !== null
      ? (result["providers"] as Record<string, unknown>)
      : {}
  const providers: Record<string, unknown> = { ...providersRaw }
  const knownIds = new Set<string>(Object.keys(providers))
  const modelRaw =
    typeof result["model"] === "object" && result["model"] !== null
      ? (result["model"] as Record<string, unknown>)
      : {}
  for (const role of ["plan", "exec", "intake", "vision", "image"] as const) {
    const ref = modelRaw[role]
    if (typeof ref === "object" && ref !== null) {
      const provider = (ref as Record<string, unknown>)["provider"]
      if (typeof provider === "string" && provider.trim() !== "") knownIds.add(provider.trim())
    }
  }
  for (const id of knownIds) {
    const prefix = `WFXM_PROVIDER_${providerEnvId(id)}`
    const apiKey = read(`${prefix}_API_KEY`)
    const baseUrl = read(`${prefix}_BASE_URL`)
    if (apiKey === undefined && baseUrl === undefined) continue
    const current =
      typeof providers[id] === "object" && providers[id] !== null
        ? (providers[id] as Record<string, unknown>)
        : {}
    providers[id] = {
      ...current,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
    }
  }
  if (Object.keys(providers).length > 0) result["providers"] = providers

  const server =
    typeof result["server"] === "object" && result["server"] !== null
      ? { ...(result["server"] as Record<string, unknown>) }
      : {}
  const envServer: readonly (readonly [string, string])[] = [
    ["WFXM_SERVER_HOST", "host"],
    ["WFXM_SERVER_PORT", "port"],
    ["WFXM_SERVER_WS_PORT", "wsPort"],
    ["WFXM_SERVER_DATA_DIR", "dataDir"],
    ["WFXM_DATABASE_URL", "databaseUrl"],
    ["WFXM_INBOUND_SECRET", "inboundSecret"],
  ]
  for (const [envKey, field] of envServer) {
    const value = read(envKey)
    if (value !== undefined) server[field] = value
  }
  if (Object.keys(server).length > 0) result["server"] = server

  const model = { ...modelRaw }
  for (const role of ["plan", "exec", "intake"] as const) {
    const value = read(`WFXM_MODEL_${role.toUpperCase()}`)
    if (value === undefined) continue
    const provider = read(`WFXM_MODEL_${role.toUpperCase()}_PROVIDER`)
    model[role] =
      provider === undefined ? value : { provider, model: value.replace(`${provider}/`, "") }
  }
  const mode = read("WFXM_PLAN_VISION_INPUT")
  if (mode !== undefined) model["planVisionInput"] = mode
  if (Object.keys(model).length > 0) result["model"] = model

  return result
}

/**
 * 读取配置。没有配置文件时返回默认配置并标记 `found=false`，
 * 调用方（CLI）据此决定是否保持旧 env 行为。
 */
export function loadConfig(options: LoadConfigOptions = {}): LoadedConfigResult {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const location = resolveConfigLocation(env, cwd, options.configPath)
  const issues: ConfigIssue[] = []

  if (location.explicitMissing) {
    issues.push({
      level: "error",
      path: "config",
      message: `指定的配置文件不存在：${location.primaryConfig}`,
    })
  }

  let merged: Record<string, unknown> = {}
  for (const file of location.configFiles) {
    merged = deepMerge(merged, readYamlObject(file, issues, "config"))
  }

  let providerKeys: Record<string, { apiKey: string }> = {}
  let wechatToken: string | undefined
  let inboundSecret: string | undefined
  let mailPassword: string | undefined
  for (const file of location.credentialsFiles) {
    const parsed = normalizeCredentials(readYamlObject(file, issues, "credentials"))
    issues.push(...parsed.issues)
    providerKeys = { ...providerKeys, ...parsed.credentials.providers }
    if (parsed.credentials.wechat?.token !== undefined) {
      wechatToken = parsed.credentials.wechat.token
    }
    if (parsed.credentials.server?.inboundSecret !== undefined) {
      inboundSecret = parsed.credentials.server.inboundSecret
    }
    if (parsed.credentials.mail?.password !== undefined) {
      mailPassword = parsed.credentials.mail.password
    }
  }
  const credentials: Credentials = {
    providers: providerKeys,
    ...(wechatToken === undefined ? {} : { wechat: { token: wechatToken } }),
    ...(inboundSecret === undefined ? {} : { server: { inboundSecret } }),
    ...(mailPassword === undefined ? {} : { mail: { password: mailPassword } }),
  }

  merged = applyGenericEnvOverrides(merged, env)
  const normalized = normalizeConfig(merged, { env })
  issues.push(...normalized.issues)

  let config = mergeCredentials(normalized.config, credentials)
  config = applyLegacyKeys(config, env)

  if (location.configFiles.length === 0 && !location.explicitMissing) {
    issues.push({
      level: "warning",
      path: "config",
      message: `未找到配置文件（已查找 ${location.primaryConfig}）；运行 wfxm init 生成`,
    })
  }

  return {
    config,
    configFiles: location.configFiles,
    credentialsFiles: location.credentialsFiles,
    issues,
    location,
    found: location.configFiles.length > 0,
  }
}

/** 校验单个配置文件（供 CI / doctor 使用），不读取其它层。 */
export function validateConfigFile(path: string): readonly ConfigIssue[] {
  if (!existsSync(path)) {
    return [{ level: "error", path: "config", message: `文件不存在：${path}` }]
  }
  const issues: ConfigIssue[] = []
  const raw = readYamlObject(path, issues, "config")
  const normalized = normalizeConfig(raw, { env: process.env })
  return [...issues, ...normalized.issues]
}

export function describeProviders(config: WfxmConfig): readonly string[] {
  return Object.keys(config.providers).map((id) => {
    const preset = findPreset(id)
    return preset === undefined ? id : `${id}（${preset.label}）`
  })
}
