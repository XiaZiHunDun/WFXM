/**
 * 把 config.yaml 投影为现有实现读取的进程环境变量。
 *
 * 这一层是「新配置为唯一用户入口、内部继续用 env 消费」的适配器：
 *   - 结构化字段映射为 BUTLER_V5_* 等既有键（实现细节，不再要求用户填写）；
 *   - provider/角色/能力打包成 `BUTLER_V5_MODEL_CONFIG`（JSON），模型层只读它；
 *   - runtime.env 透传高级开关。
 *
 * 只填充「当前为空」的键，显式注入的 env（CI / 覆盖）仍然优先。
 */
import {
  findPreset,
  inferProviderForModel,
  modelNameSupportsImage,
  presetApi,
  presetApiKey,
  presetBaseUrl,
} from "@butler/ports/core/model-presets.js"
import {
  MODEL_RUNTIME_ENV,
  type ModelRuntime,
  type ResolvedProviderRuntime,
} from "@butler/ports/core/model-runtime.js"
import type { ModelRef, ProviderModelSpec, WfxmConfig } from "./types.js"

export interface ProjectOptions {
  /** 用于读取显式 env 覆盖；默认 process.env。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** 是否解析 `~`；默认 true。 */
  readonly expandPaths?: boolean
  readonly homedir?: string
}

export interface ProjectionResult {
  /** 需要写入进程环境的值（只包含非空项）。 */
  readonly values: Readonly<Record<string, string>>
  /** 实际使用的运行期模型视图。 */
  readonly runtime: ModelRuntime
}

function expandTilde(path: string, home: string): string {
  if (path === "~") return home
  if (path.startsWith("~/")) return `${home}/${path.slice(2)}`
  return path
}

function enabledFlag(enabled: boolean): string {
  return enabled ? "1" : "0"
}

function mergeModels(
  providerId: string,
  configured: readonly ProviderModelSpec[] | undefined,
): readonly ProviderModelSpec[] {
  const preset = findPreset(providerId)
  const merged = new Map<string, ProviderModelSpec>()
  for (const model of preset?.models ?? []) merged.set(model.id.toLowerCase(), model)
  for (const model of configured ?? []) merged.set(model.id.toLowerCase(), model)
  return [...merged.values()]
}

function buildProviders(
  config: WfxmConfig,
  legacyEnv: Readonly<Record<string, string | undefined>>,
): Record<string, ResolvedProviderRuntime> {
  const providers: Record<string, ResolvedProviderRuntime> = {}
  for (const [id, spec] of Object.entries(config.providers)) {
    const preset = findPreset(id)
    const apiKey = (spec.apiKey ?? "").trim() || presetApiKey(id, legacyEnv)
    providers[id] = {
      api: spec.api ?? preset?.api ?? presetApi(id),
      ...(spec.baseUrl !== undefined
        ? { baseUrl: spec.baseUrl }
        : presetBaseUrl(id) !== undefined
          ? { baseUrl: presetBaseUrl(id) as string }
          : {}),
      apiKey,
      models: mergeModels(id, spec.models),
    }
  }
  return providers
}

function inferRef(
  model: string,
  providerHint: string,
  providers: Readonly<Record<string, ResolvedProviderRuntime>>,
): ModelRef | undefined {
  const trimmed = model.trim()
  if (trimmed === "") return undefined
  const candidates = Object.keys(providers)
  const provider =
    providerHint !== "" && candidates.includes(providerHint)
      ? providerHint
      : inferProviderForModel(trimmed, candidates)
  return provider === undefined ? undefined : { provider, model: trimmed }
}

/** 显式 BUTLER_V5_MODEL_* 覆盖：兼容 CI 与旧 env 用户，且与 JSON 视图保持一致。 */
function applyLegacyRoleOverrides(
  role: ModelRef | undefined,
  envKey: string,
  providerEnvKey: string,
  providers: Readonly<Record<string, ResolvedProviderRuntime>>,
  env: Readonly<Record<string, string | undefined>>,
): ModelRef | undefined {
  const raw = (env[envKey] ?? "").trim()
  if (raw === "") return role
  const providerHint = (env[providerEnvKey] ?? "").trim()
  const inferred = inferRef(raw, providerHint, providers)
  if (inferred === undefined) return role
  // 旧 env 显式指定的模型名，若 provider 尚未声明则补一个空声明，避免丢配置。
  return inferred
}

export function projectConfig(config: WfxmConfig, options: ProjectOptions = {}): ProjectionResult {
  const env = options.env ?? process.env
  const home = options.homedir ?? process.env["HOME"] ?? ""
  const expand = (value: string): string =>
    options.expandPaths === false ? value : expandTilde(value, home)

  const values: Record<string, string> = {}
  const set = (key: string, value: string | undefined): void => {
    if (value === undefined) return
    const trimmed = value.trim()
    if (trimmed !== "") values[key] = trimmed
  }

  // 1. 高级开关先写入，结构化字段覆盖同名项。
  for (const [key, value] of Object.entries(config.runtime.env)) {
    if ((env[key] ?? "").trim() === "") set(key, value)
  }

  // 2. 服务
  set("BUTLER_V5_DB", config.server.database)
  if (config.server.database === "pglite") {
    set("BUTLER_V5_PGLITE_DATA_DIR", expand(config.server.dataDir))
  }
  if (config.server.database === "sqlite") {
    set("BUTLER_V5_SQLITE_PATH", expand(config.server.sqlitePath ?? "~/.butler/v5.sqlite"))
  }
  set("DATABASE_URL", config.server.databaseUrl)
  set("HOST", config.server.host)
  set("PORT", String(config.server.port))
  set("WS_HOST", config.server.wsHost)
  set("WS_PORT", String(config.server.wsPort))
  set("BUTLER_V5_INBOUND_SHARED_SECRET", config.server.inboundSecret)

  // 3. 模型
  const providers = buildProviders(config, env)
  const plan = applyLegacyRoleOverrides(
    config.model.plan,
    "BUTLER_V5_MODEL_PLAN",
    "BUTLER_V5_MODEL_PLAN_PROVIDER",
    providers,
    env,
  )
  const exec = applyLegacyRoleOverrides(
    config.model.exec ?? plan,
    "BUTLER_V5_MODEL_EXEC",
    "BUTLER_V5_MODEL_EXEC_PROVIDER",
    providers,
    env,
  )
  const intake = applyLegacyRoleOverrides(
    config.model.intake ?? plan,
    "BUTLER_V5_MODEL_INTAKE",
    "BUTLER_V5_MODEL_INTAKE_PROVIDER",
    providers,
    env,
  )
  const runtime: ModelRuntime = {
    providers,
    roles: {
      ...(plan === undefined ? {} : { plan }),
      ...(exec === undefined ? {} : { exec }),
      ...(intake === undefined ? {} : { intake }),
    },
    ...(config.model.vision === undefined ? {} : { vision: config.model.vision }),
    ...(config.model.image === undefined ? {} : { image: config.model.image }),
    planVisionInput: config.model.planVisionInput,
  }
  if (Object.keys(runtime.roles).length > 0) {
    set(MODEL_RUNTIME_ENV, JSON.stringify(runtime))
  }

  if (plan !== undefined) {
    set("BUTLER_V5_MODEL_PLAN", plan.model)
    set("BUTLER_V5_MODEL_PLAN_PROVIDER", plan.provider)
  }
  if (exec !== undefined) {
    set("BUTLER_V5_MODEL_EXEC", exec.model)
    set("BUTLER_V5_MODEL_EXEC_PROVIDER", exec.provider)
  }
  if (intake !== undefined) {
    set("BUTLER_V5_MODEL_INTAKE", intake.model)
    set("BUTLER_V5_MODEL_INTAKE_PROVIDER", intake.provider)
  }
  set("BUTLER_V5_PLAN_VISION_INPUT", config.model.planVisionInput)
  if (config.model.vision !== undefined) {
    set("BUTLER_V5_VISION_PROVIDER", config.model.vision.provider)
    set("BUTLER_V5_VISION_MODEL", config.model.vision.model)
  }
  if (config.model.image !== undefined) {
    set("BUTLER_V5_IMAGE_PROVIDER", config.model.image.provider)
    set("BUTLER_V5_IMAGE_MODEL", config.model.image.model)
  }

  // 4. 只给「角色实际用到」的内置 provider 投影旧 key，避免多 key 互相串道。
  const usedProviders = new Set<string>()
  for (const ref of [plan, exec, intake, config.model.vision, config.model.image]) {
    if (ref !== undefined) usedProviders.add(ref.provider)
  }
  for (const id of usedProviders) {
    const provider = providers[id]
    if (provider === undefined || provider.apiKey === "") continue
    const preset = findPreset(id)
    const envKey = preset?.apiKeyEnv[0]
    if (envKey === undefined) continue
    set(envKey, provider.apiKey)
  }

  // 5. 微信
  set("BUTLER_V5_ILINK_ENABLED", enabledFlag(config.wechat.enabled))
  set("WECHAT_TOKEN", config.wechat.token)
  set("WECHAT_ACCOUNT_ID", config.wechat.accountId)
  set("WECHAT_BASE_URL", config.wechat.baseUrl)
  set("WECHAT_DM_POLICY", config.wechat.dmPolicy)
  set("WECHAT_GROUP_POLICY", config.wechat.groupPolicy)
  set("BUTLER_OWNER_WECHAT_ID", config.wechat.ownerId)
  set("WECHAT_ALLOWED_USERS", config.wechat.allowedUsers.join(","))

  // 6. 路径
  set(
    "BUTLER_V5_MEMORY_PATH",
    config.paths.memory === undefined ? undefined : expand(config.paths.memory),
  )
  set(
    "BUTLER_V5_ATTACHMENTS_DIR",
    config.paths.attachments === undefined ? undefined : expand(config.paths.attachments),
  )
  set(
    "BUTLER_V5_ILINK_SYNC_BUF_PATH",
    config.paths.ilinkSync === undefined ? undefined : expand(config.paths.ilinkSync),
  )

  // 7. 邮箱（只读 + 草稿）：结构化字段投影为 BUTLER_V5_MAIL_*
  if (config.mail !== undefined) {
    set("BUTLER_V5_MAIL_HOST", config.mail.host)
    set(
      "BUTLER_V5_MAIL_PORT",
      config.mail.port === undefined ? undefined : String(config.mail.port),
    )
    if (config.mail.secure !== undefined) {
      set("BUTLER_V5_MAIL_SECURE", enabledFlag(config.mail.secure))
    }
    set("BUTLER_V5_MAIL_USER", config.mail.user)
    set("BUTLER_V5_MAIL_PASSWORD", config.mail.password)
    set("BUTLER_V5_MAIL_DRAFT_FOLDER", config.mail.draftFolder)
    set("BUTLER_V5_MAIL_SMTP_HOST", config.mail.smtpHost)
    set(
      "BUTLER_V5_MAIL_SMTP_PORT",
      config.mail.smtpPort === undefined ? undefined : String(config.mail.smtpPort),
    )
    if (config.mail.smtpSecure !== undefined) {
      set("BUTLER_V5_MAIL_SMTP_SECURE", enabledFlag(config.mail.smtpSecure))
    }
  }

  return { values, runtime }
}

/**
 * 仅用于 doctor / 展示：模型是否支持图片输入。
 * 配置声明优先，其次内置目录，最后名称推断。
 */
export function modelSupportsImageInputFromConfig(
  runtime: ModelRuntime | undefined,
  providerId: string,
  modelId: string,
): boolean {
  const configured = runtime?.providers[providerId]?.models.find(
    (item) => item.id.toLowerCase() === modelId.trim().toLowerCase(),
  )
  if (configured?.input !== undefined) {
    return configured.input.includes("image")
  }
  const preset = findPreset(providerId)?.models.find(
    (item) => item.id.toLowerCase() === modelId.trim().toLowerCase(),
  )
  if (preset?.input !== undefined) return preset.input.includes("image")
  return modelNameSupportsImage(modelId) === true
}
