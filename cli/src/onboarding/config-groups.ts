/**
 * 安装引导的配置注册表与 env 模板。
 *
 * 这里只覆盖"装完能启动、能对话、可按需开启微信和图片能力"所需的变量；
 * 完整变量清单仍以 docs/ENV.md 为准。模板与 doctor 共用同一份分组，
 * 避免引导、模板和文档各自漂移。
 */

export type ModelProviderId = "deepseek" | "minimax-cn" | "minimax-intl" | "anthropic"

export interface InitPreferences {
  readonly modelProvider?: ModelProviderId
  readonly apiKey?: string
  readonly enableWechat?: boolean
  readonly enableMedia?: boolean
}

export interface EnvTemplateValues {
  readonly dataDir: string
  readonly port: string
  readonly wsPort: string
  readonly inboundSecret: string
  readonly preferences?: InitPreferences
}

export interface OnboardingGroup {
  readonly id: string
  readonly title: string
  readonly keys: readonly string[]
}

/** 引导相关变量的分组清单；测试用它校验模板没有漏项。 */
export const ONBOARDING_GROUPS: readonly OnboardingGroup[] = [
  {
    id: "runtime",
    title: "运行",
    keys: ["BUTLER_V5_DB", "BUTLER_V5_PGLITE_DATA_DIR", "PORT", "WS_PORT"],
  },
  {
    id: "security",
    title: "安全",
    keys: ["BUTLER_V5_INBOUND_SHARED_SECRET"],
  },
  {
    id: "models",
    title: "模型",
    keys: [
      "DEEPSEEK_API_KEY",
      "ANTHROPIC_API_KEY",
      "MINIMAX_CN_API_KEY",
      "MINIMAX_API_KEY",
      "DASHSCOPE_API_KEY",
      "BUTLER_V5_MODEL_PLAN",
      "BUTLER_V5_MODEL_EXEC",
      "BUTLER_V5_MODEL_INTAKE",
    ],
  },
  {
    id: "media",
    title: "图片能力",
    keys: [
      "MINIMAX_VISION_MODEL",
      "MINIMAX_IMAGE_MODEL",
      "MINIMAX_IMAGE_ENDPOINT",
      "BUTLER_V5_VISION_PROVIDER",
      "DEEPSEEK_VISION_MODEL",
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES",
      "BUTLER_V5_OCR_ENABLED",
    ],
  },
  {
    id: "wechat",
    title: "微信",
    keys: [
      "BUTLER_V5_ILINK_ENABLED",
      "WECHAT_TOKEN",
      "WECHAT_DM_POLICY",
      "WECHAT_ALLOWED_USERS",
      "BUTLER_OWNER_WECHAT_ID",
    ],
  },
  {
    id: "paths",
    title: "路径",
    keys: ["BUTLER_V5_MEMORY_PATH", "BUTLER_V5_ATTACHMENTS_DIR", "BUTLER_V5_ILINK_SYNC_BUF_PATH"],
  },
]

function modelSection(preferences: InitPreferences): string[] {
  const provider = preferences.modelProvider ?? "deepseek"
  const key = preferences.apiKey ?? ""
  const lines: string[] = []

  if (provider === "anthropic") {
    lines.push(
      "# 使用 Anthropic 时由 ANTHROPIC_MODEL 选择模型；取消下一行可覆盖默认值。",
      "# ANTHROPIC_MODEL=claude-sonnet-4-20250514",
      `ANTHROPIC_API_KEY=${key}`,
      "# DEEPSEEK_API_KEY=",
      "# MINIMAX_CN_API_KEY=",
      "# MINIMAX_API_KEY=",
      "# DASHSCOPE_API_KEY=",
    )
    return lines
  }

  const activeKey =
    provider === "minimax-cn"
      ? "MINIMAX_CN_API_KEY"
      : provider === "minimax-intl"
        ? "MINIMAX_API_KEY"
        : "DEEPSEEK_API_KEY"
  const providerKeys = [
    "DEEPSEEK_API_KEY",
    "ANTHROPIC_API_KEY",
    "MINIMAX_CN_API_KEY",
    "MINIMAX_API_KEY",
    "DASHSCOPE_API_KEY",
  ]
  for (const name of providerKeys) {
    lines.push(name === activeKey ? `${name}=${key}` : `# ${name}=`)
  }
  const model = provider === "deepseek" ? "deepseek-flash" : "MiniMax-M3.1-Flash"
  lines.push(
    `BUTLER_V5_MODEL_PLAN=${model}`,
    `BUTLER_V5_MODEL_EXEC=${model}`,
    `BUTLER_V5_MODEL_INTAKE=${model}`,
  )
  return lines
}

function mediaSection(preferences: InitPreferences): string[] {
  const provider = preferences.modelProvider ?? "deepseek"
  const enabled = preferences.enableMedia === true
  if (!enabled) {
    return [
      "# 图片能力默认关闭。启用图片理解需要 MiniMax 或 DeepSeek key；",
      "# 图片生成目前只支持 MiniMax（MINIMAX_CN_API_KEY 或 MINIMAX_API_KEY）。",
      "# MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash",
      "# MINIMAX_IMAGE_MODEL=image-01",
      "# MINIMAX_IMAGE_ENDPOINT=legacy",
      "# BUTLER_V5_VISION_PROVIDER=minimax",
      "# DEEPSEEK_VISION_MODEL=deepseek-flash",
      "# BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  if (provider === "minimax-cn" || provider === "minimax-intl") {
    return [
      "# 已启用 MiniMax 图片理解与生成。",
      "MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash",
      "MINIMAX_IMAGE_MODEL=image-01",
      "MINIMAX_IMAGE_ENDPOINT=legacy",
      "BUTLER_V5_VISION_PROVIDER=minimax",
      "# DEEPSEEK_VISION_MODEL=deepseek-flash",
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  if (provider === "deepseek") {
    return [
      "# 当前使用 DeepSeek：已启用图片理解，图片生成仍需 MiniMax key。",
      "BUTLER_V5_VISION_PROVIDER=deepseek",
      "DEEPSEEK_VISION_MODEL=deepseek-flash",
      "# MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash",
      "# MINIMAX_IMAGE_MODEL=image-01",
      "# MINIMAX_IMAGE_ENDPOINT=legacy",
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  return [
    "# 当前使用 Anthropic；图片能力需要额外的 MiniMax 或 DeepSeek key，暂不启用。",
    "# MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash",
    "# MINIMAX_IMAGE_MODEL=image-01",
    "# MINIMAX_IMAGE_ENDPOINT=legacy",
    "# BUTLER_V5_VISION_PROVIDER=minimax",
    "# DEEPSEEK_VISION_MODEL=deepseek-flash",
    "# BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
    "# BUTLER_V5_OCR_ENABLED=0",
  ]
}

function wechatSection(preferences: InitPreferences): string[] {
  if (preferences.enableWechat !== true) {
    return [
      "# 微信默认关闭。启用后运行 wfxm wechat-login 扫码，写入 token 与 owner。",
      "# BUTLER_V5_ILINK_ENABLED=1",
      "# WECHAT_TOKEN=",
      "# WECHAT_DM_POLICY=allowlist",
      "# WECHAT_ALLOWED_USERS=",
      "# BUTLER_OWNER_WECHAT_ID=",
    ]
  }
  return [
    "# 已启用微信 iLink。下一步运行：wfxm wechat-login --env <此文件>",
    "BUTLER_V5_ILINK_ENABLED=1",
    "WECHAT_TOKEN=",
    "WECHAT_DM_POLICY=allowlist",
    "WECHAT_ALLOWED_USERS=",
    "BUTLER_OWNER_WECHAT_ID=",
  ]
}

export function renderEnvTemplate(values: EnvTemplateValues): string {
  const preferences = values.preferences ?? {}
  const lines = [
    "# Butler v5 配置（由 wfxm init 生成）",
    "# 完整变量说明见 docs/ENV.md；修改后重启服务生效。",
    "",
    "# ── 1. 运行（默认即可） ─────────────────────────────",
    "BUTLER_V5_DB=pglite",
    `BUTLER_V5_PGLITE_DATA_DIR=${values.dataDir}`,
    `PORT=${values.port}`,
    `WS_PORT=${values.wsPort}`,
    "",
    "# ── 2. 安全 ─────────────────────────────────────────",
    "# 入站/WS 共享 secret；wfxm init 已自动生成，请勿提交到版本库。",
    `BUTLER_V5_INBOUND_SHARED_SECRET=${values.inboundSecret}`,
    "",
    "# ── 3. 模型（至少配置一个 provider） ────────────────",
    "# 模型名按前缀路由到对应 provider，避免把某家的模型名发给另一家。",
    ...modelSection(preferences),
    "",
    "# ── 4. 图片能力（可选） ─────────────────────────────",
    ...mediaSection(preferences),
    "",
    "# ── 5. 微信（可选） ─────────────────────────────────",
    ...wechatSection(preferences),
    "",
    "# ── 6. 路径（默认派生自数据目录） ───────────────────",
    "# BUTLER_V5_MEMORY_PATH=",
    "# BUTLER_V5_ATTACHMENTS_DIR=",
    "# BUTLER_V5_ILINK_SYNC_BUF_PATH=",
    "",
  ]
  return lines.join("\n")
}
