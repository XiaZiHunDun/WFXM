/**
 * 旧 .env → config.yaml / credentials.yaml 的一次性迁移。
 *
 * 只迁移「用户实际需要维护」的键：服务、provider、角色模型、微信、路径。
 * 其余 BUTLER_V5_* 调优开关留在 env（或用 runtime.env 承接），迁移时打印
 * 未映射清单，避免静默丢失。
 */
import {
  PROVIDER_PRESETS,
  inferProviderForModel,
  presetApiKey,
  presetBaseUrl,
} from "@butler/ports/core/model-presets.js"
import {
  normalizeConfig,
  type Credentials,
  type ModelRef,
  type WfxmConfig,
} from "@butler/adapters/config.js"

export interface MigrateResult {
  readonly config: WfxmConfig
  readonly credentials: Credentials
  /** 已迁移的旧键。 */
  readonly applied: readonly string[]
  /** 未映射但看起来属于本项目的键（建议保留在 env 或 runtime.env）。 */
  readonly unmapped: readonly string[]
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase())
}

function trim(value: string | undefined): string {
  return (value ?? "").trim()
}

function splitList(value: string | undefined): string[] {
  return trim(value)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
}

const MANAGED_PREFIXES = [
  "BUTLER_V5_",
  "BUTLER_OWNER_",
  "WECHAT_",
  "DEEPSEEK_",
  "ANTHROPIC_",
  "MINIMAX_",
  "DASHSCOPE_",
  "OPENAI_",
  "OPENROUTER_",
  "MOONSHOT_",
  "ZHIPU_",
  "GEMINI_",
  "GOOGLE_",
  "XAI_",
  "GROQ_",
  "SILICONFLOW_",
  "DATABASE_URL",
  "PORT",
  "WS_PORT",
  "HOST",
  "WS_HOST",
]

/**
 * 把 legacy env 转成新配置。
 *
 * @param envName 迁移来源文件名，仅用于提示
 */
export function migrateLegacyEnv(env: Readonly<Record<string, string | undefined>>): MigrateResult {
  const applied = new Set<string>()
  const providerIds: string[] = []
  const providers: Record<string, Record<string, unknown>> = {}
  const providerKeys: Record<string, { apiKey: string }> = {}

  const claim = (key: string): boolean => {
    if (trim(env[key]) === "") return false
    applied.add(key)
    return true
  }

  // 1. provider key：内置预设逐个检查，避免厂商名硬编码在流程里。
  for (const preset of PROVIDER_PRESETS) {
    const apiKey = presetApiKey(preset.id, env)
    if (apiKey === "") continue
    for (const key of preset.apiKeyEnv) {
      if (trim(env[key]) !== "") applied.add(key)
    }
    // MiniMax 国内/国际两个 key 同时存在时分成两个 provider。
    if (
      preset.id === "minimax" &&
      trim(env["MINIMAX_CN_API_KEY"]) !== "" &&
      trim(env["MINIMAX_API_KEY"]) !== ""
    ) {
      providerIds.push("minimax")
      providers["minimax"] = { api: preset.api, baseUrl: "https://api.minimaxi.com" }
      providerKeys["minimax"] = { apiKey: trim(env["MINIMAX_CN_API_KEY"]) }
      providerIds.push("minimax-intl")
      providers["minimax-intl"] = { api: preset.api, baseUrl: "https://api.minimax.io" }
      providerKeys["minimax-intl"] = { apiKey: trim(env["MINIMAX_API_KEY"]) }
      continue
    }
    if (providerIds.includes(preset.id)) continue
    providerIds.push(preset.id)
    const baseUrl = trim(env[`${preset.id.toUpperCase()}_BASE_URL`]) || presetBaseUrl(preset.id)
    providers[preset.id] = {
      api: preset.api,
      ...(baseUrl === undefined ? {} : { baseUrl }),
    }
    providerKeys[preset.id] = { apiKey }
  }

  const ref = (model: string, hint = ""): ModelRef | undefined => {
    const id = trim(model)
    if (id === "") return undefined
    const provider =
      hint !== "" && providerIds.includes(hint) ? hint : inferProviderForModel(id, providerIds)
    return provider === undefined ? undefined : { provider, model: id }
  }

  const plan = ref(trim(env["BUTLER_V5_MODEL_PLAN"]))
  const exec = ref(trim(env["BUTLER_V5_MODEL_EXEC"]))
  const intake = ref(trim(env["BUTLER_V5_MODEL_INTAKE"]))
  for (const key of ["BUTLER_V5_MODEL_PLAN", "BUTLER_V5_MODEL_EXEC", "BUTLER_V5_MODEL_INTAKE"]) {
    claim(key)
  }

  // 2. 视觉与图片
  const visionHint = trim(env["BUTLER_V5_VISION_PROVIDER"])
  const visionModel =
    trim(env["MINIMAX_VISION_MODEL"]) ||
    (visionHint === "deepseek" ? trim(env["DEEPSEEK_VISION_MODEL"]) : "") ||
    ""
  const vision =
    visionHint === "" && visionModel === ""
      ? undefined
      : visionModel !== ""
        ? ref(visionModel, visionHint)
        : plan !== undefined && visionHint === plan.provider
          ? plan
          : undefined
  for (const key of [
    "BUTLER_V5_VISION_PROVIDER",
    "MINIMAX_VISION_MODEL",
    "DEEPSEEK_VISION_MODEL",
  ]) {
    claim(key)
  }

  const imageModel = trim(env["MINIMAX_IMAGE_MODEL"])
  const imageProvider =
    trim(env["BUTLER_V5_IMAGE_PROVIDER"]) ||
    (providerIds.includes("minimax")
      ? "minimax"
      : providerIds.includes("minimax-intl")
        ? "minimax-intl"
        : "")
  const image =
    imageModel === "" || imageProvider === ""
      ? undefined
      : { provider: imageProvider, model: imageModel }
  for (const key of ["BUTLER_V5_IMAGE_PROVIDER", "BUTLER_V5_IMAGE_MODEL", "MINIMAX_IMAGE_MODEL"]) {
    claim(key)
  }

  const runtimeEnv: Record<string, string> = {}
  for (const key of ["MINIMAX_IMAGE_ENDPOINT"]) {
    if (claim(key)) runtimeEnv[key] = trim(env[key])
  }
  for (const key of ["BUTLER_V5_IMAGE_MAX_INPUT_BYTES", "BUTLER_V5_OCR_ENABLED"]) {
    if (claim(key)) runtimeEnv[key] = trim(env[key])
  }

  const secret = trim(env["BUTLER_V5_INBOUND_SHARED_SECRET"])
  claim("BUTLER_V5_INBOUND_SHARED_SECRET")

  const wechatToken = trim(env["WECHAT_TOKEN"])
  claim("WECHAT_TOKEN")

  const dataDir = trim(env["BUTLER_V5_PGLITE_DATA_DIR"])
  claim("BUTLER_V5_PGLITE_DATA_DIR")
  const dbKind = trim(env["BUTLER_V5_DB"]).toLowerCase()
  const database =
    dbKind === "postgres" ? "postgres" : dbKind === "sqlite" ? "sqlite" : "pglite"
  claim("BUTLER_V5_DB")
  const sqlitePath = trim(env["BUTLER_V5_SQLITE_PATH"])
  claim("BUTLER_V5_SQLITE_PATH")
  const databaseUrl = trim(env["DATABASE_URL"])
  claim("DATABASE_URL")

  for (const key of ["PORT", "WS_PORT", "HOST", "WS_HOST"]) claim(key)
  const numeric = (key: string): number | undefined => {
    const value = trim(env[key])
    return /^\d+$/.test(value) ? Number(value) : undefined
  }

  const enabled = truthy(env["BUTLER_V5_ILINK_ENABLED"])
  claim("BUTLER_V5_ILINK_ENABLED")
  const wechatFields = [
    "WECHAT_ACCOUNT_ID",
    "WECHAT_BASE_URL",
    "WECHAT_DM_POLICY",
    "WECHAT_GROUP_POLICY",
    "WECHAT_ALLOWED_USERS",
    "BUTLER_OWNER_WECHAT_ID",
  ] as const
  for (const key of wechatFields) claim(key)

  const memory = trim(env["BUTLER_V5_MEMORY_PATH"])
  const attachments = trim(env["BUTLER_V5_ATTACHMENTS_DIR"])
  const ilinkSync = trim(env["BUTLER_V5_ILINK_SYNC_BUF_PATH"])
  for (const key of [
    "BUTLER_V5_MEMORY_PATH",
    "BUTLER_V5_ATTACHMENTS_DIR",
    "BUTLER_V5_ILINK_SYNC_BUF_PATH",
  ]) {
    claim(key)
  }

  // 邮箱（只读 + 草稿）：结构化字段进 config.mail，授权码进 credentials.mail.password。
  const mailHost = trim(env["BUTLER_V5_MAIL_HOST"])
  const mailUser = trim(env["BUTLER_V5_MAIL_USER"])
  const mailPassword = trim(env["BUTLER_V5_MAIL_PASSWORD"])
  const mailDraftFolder = trim(env["BUTLER_V5_MAIL_DRAFT_FOLDER"])
  const mailPort = numeric("BUTLER_V5_MAIL_PORT")
  const mailSecureRaw = trim(env["BUTLER_V5_MAIL_SECURE"]).toLowerCase()
  const mailSecure =
    mailSecureRaw === "" ? undefined : !["0", "false", "off", "no"].includes(mailSecureRaw)
  const mailSmtpHost = trim(env["BUTLER_V5_MAIL_SMTP_HOST"])
  const mailSmtpPort = numeric("BUTLER_V5_MAIL_SMTP_PORT")
  const mailSmtpSecureRaw = trim(env["BUTLER_V5_MAIL_SMTP_SECURE"]).toLowerCase()
  const mailSmtpSecure =
    mailSmtpSecureRaw === "" ? undefined : !["0", "false", "off", "no"].includes(mailSmtpSecureRaw)
  const mailConfig =
    mailHost === "" &&
    mailUser === "" &&
    mailPort === undefined &&
    mailDraftFolder === "" &&
    mailSmtpHost === "" &&
    mailSmtpPort === undefined &&
    mailSmtpSecure === undefined
      ? undefined
      : {
          ...(mailHost === "" ? {} : { host: mailHost }),
          ...(mailPort === undefined ? {} : { port: mailPort }),
          ...(mailSecure === undefined ? {} : { secure: mailSecure }),
          ...(mailUser === "" ? {} : { user: mailUser }),
          ...(mailDraftFolder === "" ? {} : { draftFolder: mailDraftFolder }),
          ...(mailSmtpHost === "" ? {} : { smtpHost: mailSmtpHost }),
          ...(mailSmtpPort === undefined ? {} : { smtpPort: mailSmtpPort }),
          ...(mailSmtpSecure === undefined ? {} : { smtpSecure: mailSmtpSecure }),
        }
  for (const key of [
    "BUTLER_V5_MAIL_HOST",
    "BUTLER_V5_MAIL_PORT",
    "BUTLER_V5_MAIL_SECURE",
    "BUTLER_V5_MAIL_USER",
    "BUTLER_V5_MAIL_PASSWORD",
    "BUTLER_V5_MAIL_DRAFT_FOLDER",
    "BUTLER_V5_MAIL_SMTP_HOST",
    "BUTLER_V5_MAIL_SMTP_PORT",
    "BUTLER_V5_MAIL_SMTP_SECURE",
  ]) {
    claim(key)
  }

  const rawConfig: Record<string, unknown> = {
    version: 1,
    server: {
      host: trim(env["HOST"]) || "127.0.0.1",
      ...(numeric("PORT") === undefined ? {} : { port: numeric("PORT") }),
      wsHost: trim(env["WS_HOST"]) || trim(env["HOST"]) || "127.0.0.1",
      ...(numeric("WS_PORT") === undefined ? {} : { wsPort: numeric("WS_PORT") }),
      ...(dataDir === "" ? {} : { dataDir }),
      database,
      ...(sqlitePath === "" ? {} : { sqlitePath }),
      ...(databaseUrl === "" ? {} : { databaseUrl }),
    },
    providers,
    model: {
      ...(plan === undefined ? {} : { plan }),
      ...(exec === undefined ? {} : { exec }),
      ...(intake === undefined ? {} : { intake }),
      ...(vision === undefined ? {} : { vision }),
      ...(image === undefined ? {} : { image }),
      ...(trim(env["BUTLER_V5_PLAN_VISION_INPUT"]) === ""
        ? {}
        : { planVisionInput: trim(env["BUTLER_V5_PLAN_VISION_INPUT"]) }),
    },
    wechat: {
      enabled,
      baseUrl: trim(env["WECHAT_BASE_URL"]) || "https://ilinkai.weixin.qq.com",
      dmPolicy: trim(env["WECHAT_DM_POLICY"]) || "allowlist",
      groupPolicy: trim(env["WECHAT_GROUP_POLICY"]) === "enabled" ? "enabled" : "disabled",
      ...(trim(env["WECHAT_ACCOUNT_ID"]) === ""
        ? {}
        : { accountId: trim(env["WECHAT_ACCOUNT_ID"]) }),
      ...(trim(env["BUTLER_OWNER_WECHAT_ID"]) === ""
        ? {}
        : { ownerId: trim(env["BUTLER_OWNER_WECHAT_ID"]) }),
      allowedUsers: splitList(env["WECHAT_ALLOWED_USERS"]),
    },
    paths: {
      ...(memory === "" ? {} : { memory }),
      ...(attachments === "" ? {} : { attachments }),
      ...(ilinkSync === "" ? {} : { ilinkSync }),
    },
    ...(mailConfig === undefined ? {} : { mail: mailConfig }),
    ...(Object.keys(runtimeEnv).length === 0 ? {} : { runtime: { env: runtimeEnv } }),
  }
  claim("BUTLER_V5_PLAN_VISION_INPUT")

  const normalized = normalizeConfig(rawConfig, { env })
  const credentials: Credentials = {
    providers: providerKeys,
    ...(wechatToken === "" ? {} : { wechat: { token: wechatToken } }),
    ...(secret === "" ? {} : { server: { inboundSecret: secret } }),
    ...(mailPassword === "" ? {} : { mail: { password: mailPassword } }),
  }

  const unmapped = Object.keys(env).filter(
    (key) =>
      !applied.has(key) &&
      MANAGED_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
      trim(env[key]) !== "",
  )

  return {
    config: normalized.config,
    credentials,
    applied: [...applied].sort(),
    unmapped: unmapped.sort(),
  }
}
