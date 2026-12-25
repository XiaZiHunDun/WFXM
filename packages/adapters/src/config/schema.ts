/**
 * config.yaml 的规范化与校验（不依赖第三方 schema 库）。
 *
 * 输入是不可信的 YAML 对象；输出是补全默认值后的 `WfxmConfig`，并把所有
 * 问题收集为 `ConfigIssue`（error 阻断启动，warning 只提示）。
 */
import { findPreset } from "@butler/ports/core/model-presets.js"
import type {
  ConfigIssue,
  Credentials,
  DatabaseKind,
  MailConfig,
  ModelConfig,
  ModelInput,
  ModelRef,
  PathsConfig,
  PlanVisionInputMode,
  ProviderApi,
  ProviderSpec,
  ServerConfig,
  WfxmConfig,
  WechatConfig,
  WechatDmPolicy,
} from "./types.js"

export interface NormalizeResult {
  readonly config: WfxmConfig
  readonly issues: readonly ConfigIssue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return undefined
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase()
    if (["1", "true", "yes", "on"].includes(raw)) return true
    if (["0", "false", "no", "off"].includes(raw)) return false
  }
  return undefined
}

function stringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter((item) => item !== "")
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
  }
  return undefined
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const raw = str(value)?.toLowerCase()
  return allowed.find((item) => item === raw)
}

/**
 * 展开 `${VAR}` 形式的引用（从进程环境取值）。
 * 不支持的 `$VAR` / `!cmd` 保持字面量，避免隐式执行命令。
 */
export function expandEnvRefs(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  issues?: ConfigIssue[],
  path = "",
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
    const resolved = (env[name] ?? "").trim()
    if (resolved === "") {
      issues?.push({
        level: "warning",
        path,
        message: `引用的环境变量 ${name} 未设置，保留字面量 ${match}`,
      })
      return match
    }
    return resolved
  })
}

function normalizeModelRef(
  value: unknown,
  path: string,
  issues: ConfigIssue[],
): ModelRef | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") {
    // 兼容 `provider/model` 简写。
    const slash = value.indexOf("/")
    if (slash > 0) {
      const provider = value.slice(0, slash).trim()
      const model = value.slice(slash + 1).trim()
      if (provider !== "" && model !== "") return { provider, model }
    }
    issues.push({
      level: "error",
      path,
      message: "模型引用需写成 { provider, model } 或 provider/model",
    })
    return undefined
  }
  if (!isRecord(value)) {
    issues.push({ level: "error", path, message: "模型引用必须是对象 { provider, model }" })
    return undefined
  }
  const provider = str(value["provider"]) ?? ""
  const model = str(value["model"]) ?? ""
  if (provider === "" || model === "") {
    issues.push({ level: "error", path, message: "模型引用缺少 provider 或 model" })
    return undefined
  }
  return { provider, model }
}

function normalizeProviderModels(
  value: unknown,
  path: string,
  issues: ConfigIssue[],
): ProviderSpec["models"] {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push({ level: "error", path, message: "models 必须是数组" })
    return undefined
  }
  const models: {
    id: string
    input?: readonly ModelInput[]
    contextWindow?: number
    maxTokens?: number
  }[] = []
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`
    if (typeof item === "string") {
      const id = item.trim()
      if (id === "") {
        issues.push({ level: "error", path: itemPath, message: "模型 id 不能为空" })
        return
      }
      models.push({ id })
      return
    }
    if (!isRecord(item)) {
      issues.push({ level: "error", path: itemPath, message: "模型项必须是字符串或对象" })
      return
    }
    const id = str(item["id"]) ?? ""
    if (id === "") {
      issues.push({ level: "error", path: itemPath, message: "模型项缺少 id" })
      return
    }
    const rawInput = stringList(item["input"])
    const input = rawInput?.filter(
      (entry): entry is ModelInput => entry === "text" || entry === "image",
    )
    if (rawInput !== undefined && input !== undefined && input.length !== rawInput.length) {
      issues.push({
        level: "warning",
        path: `${itemPath}.input`,
        message: "input 只支持 text / image，已忽略其他值",
      })
    }
    const contextWindow = num(item["contextWindow"])
    const maxTokens = num(item["maxTokens"])
    models.push({
      id,
      ...(input === undefined || input.length === 0 ? {} : { input }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  })
  return models
}

function normalizeProviders(value: unknown, issues: ConfigIssue[]): Record<string, ProviderSpec> {
  if (value === undefined) return {}
  if (!isRecord(value)) {
    issues.push({ level: "error", path: "providers", message: "providers 必须是对象" })
    return {}
  }
  const providers: Record<string, ProviderSpec> = {}
  for (const [rawId, rawSpec] of Object.entries(value)) {
    const id = rawId.trim()
    const path = `providers.${rawId}`
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      issues.push({
        level: "error",
        path,
        message: "provider id 只能包含字母、数字、点、下划线和连字符",
      })
      continue
    }
    if (rawSpec === undefined || rawSpec === null || rawSpec === true) {
      providers[id] = {}
      continue
    }
    if (!isRecord(rawSpec)) {
      issues.push({ level: "error", path, message: "provider 配置必须是对象" })
      continue
    }
    const api = pickEnum<ProviderApi>(rawSpec["api"], ["openai", "anthropic"])
    if (rawSpec["api"] !== undefined && api === undefined) {
      issues.push({
        level: "warning",
        path: `${path}.api`,
        message: "api 只支持 openai / anthropic",
      })
    }
    const models = normalizeProviderModels(rawSpec["models"], `${path}.models`, issues)
    providers[id] = {
      ...(api === undefined ? {} : { api }),
      ...(str(rawSpec["baseUrl"]) === undefined ? {} : { baseUrl: str(rawSpec["baseUrl"]) }),
      ...(str(rawSpec["apiKey"]) === undefined ? {} : { apiKey: str(rawSpec["apiKey"]) }),
      ...(models === undefined ? {} : { models }),
    }
  }
  return providers
}

function normalizeServer(raw: unknown, issues: ConfigIssue[]): ServerConfig {
  const input = isRecord(raw) ? raw : {}
  const port = num(input["port"])
  const wsPort = num(input["wsPort"])
  const database = pickEnum<DatabaseKind>(input["database"], ["pglite", "postgres", "sqlite"])
  if (input["database"] !== undefined && database === undefined) {
    issues.push({
      level: "warning",
      path: "server.database",
      message: "database 只支持 pglite / postgres / sqlite",
    })
  }
  if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
    issues.push({ level: "error", path: "server.port", message: "端口必须是 1-65535 的整数" })
  }
  if (wsPort !== undefined && (!Number.isInteger(wsPort) || wsPort <= 0 || wsPort > 65535)) {
    issues.push({ level: "error", path: "server.wsPort", message: "端口必须是 1-65535 的整数" })
  }
  if (port !== undefined && wsPort !== undefined && port === wsPort) {
    issues.push({ level: "error", path: "server.wsPort", message: "port 与 wsPort 不能相同" })
  }
  return {
    host: str(input["host"]) ?? "127.0.0.1",
    port: port ?? 3000,
    wsHost: str(input["wsHost"]) ?? str(input["host"]) ?? "127.0.0.1",
    wsPort: wsPort ?? 3001,
    dataDir: str(input["dataDir"]) ?? "~/.butler/v5-data",
    database: database ?? "pglite",
    ...(str(input["sqlitePath"]) === undefined ? {} : { sqlitePath: str(input["sqlitePath"]) }),
    ...(str(input["databaseUrl"]) === undefined ? {} : { databaseUrl: str(input["databaseUrl"]) }),
    ...(str(input["inboundSecret"]) === undefined
      ? {}
      : { inboundSecret: str(input["inboundSecret"]) }),
  }
}

function normalizeModel(raw: unknown, issues: ConfigIssue[]): ModelConfig {
  const input = isRecord(raw) ? raw : {}
  const mode = pickEnum<PlanVisionInputMode>(input["planVisionInput"], ["auto", "on", "off"])
  if (input["planVisionInput"] !== undefined && mode === undefined) {
    issues.push({
      level: "warning",
      path: "model.planVisionInput",
      message: "planVisionInput 只支持 auto / on / off",
    })
  }
  const ref = (key: string): ModelRef | undefined =>
    normalizeModelRef(input[key], `model.${key}`, issues)
  const plan = ref("plan")
  const exec = ref("exec")
  const intake = ref("intake")
  const vision = ref("vision")
  const image = ref("image")
  return {
    ...(plan === undefined ? {} : { plan }),
    ...(exec === undefined ? {} : { exec }),
    ...(intake === undefined ? {} : { intake }),
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
    planVisionInput: mode ?? "auto",
  }
}

function normalizeWechat(raw: unknown, issues: ConfigIssue[]): WechatConfig {
  const input = isRecord(raw) ? raw : {}
  const dmPolicy = pickEnum<WechatDmPolicy>(input["dmPolicy"], ["allowlist", "open", "disabled"])
  if (input["dmPolicy"] !== undefined && dmPolicy === undefined) {
    issues.push({
      level: "warning",
      path: "wechat.dmPolicy",
      message: "dmPolicy 只支持 allowlist / open / disabled",
    })
  }
  const enabled = bool(input["enabled"])
  return {
    enabled: enabled ?? false,
    ...(str(input["token"]) === undefined ? {} : { token: str(input["token"]) }),
    ...(str(input["accountId"]) === undefined ? {} : { accountId: str(input["accountId"]) }),
    baseUrl: str(input["baseUrl"]) ?? "https://ilinkai.weixin.qq.com",
    dmPolicy: dmPolicy ?? "allowlist",
    groupPolicy: pickEnum(input["groupPolicy"], ["disabled", "enabled"] as const) ?? "disabled",
    ...(str(input["ownerId"]) === undefined ? {} : { ownerId: str(input["ownerId"]) }),
    allowedUsers: stringList(input["allowedUsers"]) ?? [],
  }
}

function normalizePaths(raw: unknown): PathsConfig {
  const input = isRecord(raw) ? raw : {}
  return {
    ...(str(input["memory"]) === undefined ? {} : { memory: str(input["memory"]) }),
    ...(str(input["attachments"]) === undefined ? {} : { attachments: str(input["attachments"]) }),
    ...(str(input["ilinkSync"]) === undefined ? {} : { ilinkSync: str(input["ilinkSync"]) }),
  }
}

function normalizeMail(raw: unknown, issues: ConfigIssue[]): MailConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    issues.push({ level: "error", path: "mail", message: "mail 必须是对象" })
    return undefined
  }
  const host = str(raw["host"])
  const user = str(raw["user"])
  const password = typeof raw["password"] === "string" ? raw["password"] : undefined
  const draftFolder = str(raw["draftFolder"])
  const port = num(raw["port"])
  const smtpHost = str(raw["smtpHost"])
  const smtpPort = num(raw["smtpPort"])
  const smtpSecure = bool(raw["smtpSecure"])
  if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
    issues.push({ level: "error", path: "mail.port", message: "mail.port 必须是 1-65535 的整数" })
  }
  if (
    smtpPort !== undefined &&
    (!Number.isInteger(smtpPort) || smtpPort <= 0 || smtpPort > 65535)
  ) {
    issues.push({
      level: "error",
      path: "mail.smtpPort",
      message: "mail.smtpPort 必须是 1-65535 的整数",
    })
  }
  if (host !== undefined && user === undefined) {
    issues.push({
      level: "warning",
      path: "mail.user",
      message: "配置了 mail.host 但缺少 mail.user，邮件工具不会启用",
    })
  }
  if (user !== undefined && host === undefined) {
    issues.push({
      level: "warning",
      path: "mail.host",
      message: "配置了 mail.user 但缺少 mail.host，邮件工具不会启用",
    })
  }
  const secure = bool(raw["secure"])
  if (
    host === undefined &&
    user === undefined &&
    password === undefined &&
    port === undefined &&
    secure === undefined &&
    draftFolder === undefined &&
    smtpHost === undefined &&
    smtpPort === undefined &&
    smtpSecure === undefined
  ) {
    return undefined
  }
  return {
    ...(host !== undefined && host !== "" ? { host } : {}),
    ...(port === undefined ? {} : { port }),
    ...(secure === undefined ? {} : { secure }),
    ...(user !== undefined && user !== "" ? { user } : {}),
    ...(password === undefined || password === "" ? {} : { password }),
    ...(draftFolder !== undefined && draftFolder !== "" ? { draftFolder } : {}),
    ...(smtpHost !== undefined && smtpHost !== "" ? { smtpHost } : {}),
    ...(smtpPort === undefined ? {} : { smtpPort }),
    ...(smtpSecure === undefined ? {} : { smtpSecure }),
  }
}

function normalizeRuntimeEnv(raw: unknown, issues: ConfigIssue[]): Record<string, string> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    issues.push({ level: "error", path: "runtime.env", message: "runtime.env 必须是对象" })
    return {}
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      issues.push({ level: "warning", path: `runtime.env.${key}`, message: "非法环境变量名" })
      continue
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      env[key] = String(value)
    }
  }
  return env
}

/**
 * 规范化配置：补默认值、校验类型、把「引用到但未声明」的内置 provider 补全。
 */
export function normalizeConfig(
  raw: unknown,
  options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): NormalizeResult {
  const env = options.env ?? {}
  const issues: ConfigIssue[] = []
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    issues.push({ level: "error", path: "", message: "配置文件根节点必须是对象" })
    return {
      config: normalizeConfig({}).config,
      issues,
    }
  }
  const input = isRecord(raw) ? raw : {}
  const versionRaw = num(input["version"])
  if (versionRaw !== undefined && versionRaw !== 1) {
    issues.push({
      level: "error",
      path: "version",
      message: `不支持的 version=${versionRaw}（当前只支持 1）`,
    })
  }
  const providers = normalizeProviders(input["providers"], issues)
  const model = normalizeModel(input["model"], issues)

  // 角色引用了内置 provider 但没声明时，按预设补全，省掉重复配置。
  for (const [role, ref] of Object.entries(model)) {
    if (role === "planVisionInput" || ref === undefined) continue
    const target = ref as ModelRef
    if (providers[target.provider] !== undefined) continue
    if (findPreset(target.provider) === undefined) continue
    providers[target.provider] = {}
  }

  const runtime = isRecord(input["runtime"]) ? input["runtime"] : {}
  const expand = (value: string, path: string): string => expandEnvRefs(value, env, issues, path)
  const server = normalizeServer(input["server"], issues)
  const wechat = normalizeWechat(input["wechat"], issues)
  const paths = normalizePaths(input["paths"])
  const mail = normalizeMail(input["mail"], issues)

  const config: WfxmConfig = {
    version: 1,
    server: {
      ...server,
      ...(server.dataDir === "" ? { dataDir: "~/.butler/v5-data" } : {}),
      ...(server.inboundSecret === undefined
        ? {}
        : { inboundSecret: expand(server.inboundSecret, "server.inboundSecret") }),
      ...(server.databaseUrl === undefined
        ? {}
        : { databaseUrl: expand(server.databaseUrl, "server.databaseUrl") }),
      ...(server.sqlitePath === undefined
        ? {}
        : { sqlitePath: expand(server.sqlitePath, "server.sqlitePath") }),
    },
    providers: Object.fromEntries(
      Object.entries(providers).map(([id, spec]) => [
        id,
        {
          ...spec,
          ...(spec.baseUrl === undefined
            ? {}
            : { baseUrl: expand(spec.baseUrl, `providers.${id}.baseUrl`) }),
          ...(spec.apiKey === undefined
            ? {}
            : { apiKey: expand(spec.apiKey, `providers.${id}.apiKey`) }),
        },
      ]),
    ),
    model,
    wechat: {
      ...wechat,
      ...(wechat.token === undefined ? {} : { token: expand(wechat.token, "wechat.token") }),
    },
    paths: {
      ...(paths.memory === undefined ? {} : { memory: expand(paths.memory, "paths.memory") }),
      ...(paths.attachments === undefined
        ? {}
        : { attachments: expand(paths.attachments, "paths.attachments") }),
      ...(paths.ilinkSync === undefined
        ? {}
        : { ilinkSync: expand(paths.ilinkSync, "paths.ilinkSync") }),
    },
    ...(mail === undefined
      ? {}
      : {
          mail: {
            ...mail,
            ...(mail.password === undefined
              ? {}
              : { password: expand(mail.password, "mail.password") }),
          },
        }),
    runtime: { env: normalizeRuntimeEnv(runtime["env"], issues) },
  }

  for (const [role, ref] of Object.entries(config.model)) {
    if (role === "planVisionInput" || ref === undefined) continue
    const target = ref as ModelRef
    if (config.providers[target.provider] === undefined) {
      issues.push({
        level: "warning",
        path: `model.${role}`,
        message: `provider「${target.provider}」未在 providers 中声明，也不会被内置预设识别`,
      })
    }
  }

  if (config.server.database === "postgres" && (config.server.databaseUrl ?? "") === "") {
    issues.push({
      level: "error",
      path: "server.databaseUrl",
      message: "database=postgres 时必须提供 databaseUrl",
    })
  }

  return { config, issues }
}

/** 规范化 credentials.yaml；结构错误只产生 error，不做自动补全。 */
export function normalizeCredentials(raw: unknown): {
  readonly credentials: Credentials
  readonly issues: readonly ConfigIssue[]
} {
  const issues: ConfigIssue[] = []
  if (raw === undefined || raw === null) return { credentials: { providers: {} }, issues }
  if (!isRecord(raw)) {
    issues.push({ level: "error", path: "", message: "credentials 根节点必须是对象" })
    return { credentials: { providers: {} }, issues }
  }
  const providers: Record<string, { apiKey: string }> = {}
  const rawProviders = raw["providers"]
  if (isRecord(rawProviders)) {
    for (const [id, spec] of Object.entries(rawProviders)) {
      if (typeof spec === "string") {
        const apiKey = spec.trim()
        if (apiKey !== "") providers[id] = { apiKey }
        continue
      }
      if (!isRecord(spec)) continue
      const apiKey = str(spec["apiKey"]) ?? ""
      if (apiKey !== "") providers[id] = { apiKey }
    }
  }
  const wechatRaw = isRecord(raw["wechat"]) ? raw["wechat"] : undefined
  const token = str(wechatRaw?.["token"]) ?? ""
  const serverRaw = isRecord(raw["server"]) ? raw["server"] : undefined
  const inboundSecret = str(serverRaw?.["inboundSecret"]) ?? ""
  const mailRaw = isRecord(raw["mail"]) ? raw["mail"] : undefined
  const mailPassword = str(mailRaw?.["password"]) ?? ""
  return {
    credentials: {
      providers,
      ...(token === "" ? {} : { wechat: { token } }),
      ...(inboundSecret === "" ? {} : { server: { inboundSecret } }),
      ...(mailPassword === "" ? {} : { mail: { password: mailPassword } }),
    },
    issues,
  }
}

/** 深度合并 YAML 对象：对象递归合并，数组与标量后者覆盖。 */
export function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const previous = merged[key]
    merged[key] = isRecord(previous) && isRecord(value) ? deepMerge(previous, value) : value
  }
  return merged
}
