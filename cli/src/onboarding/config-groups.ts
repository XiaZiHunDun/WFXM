/**
 * 安装引导的配置注册表与 env 模板。
 *
 * 这里只覆盖"装完能启动、能对话、可按需开启微信和图片能力"所需的变量；
 * 完整变量清单仍以 docs/ENV.md 为准。模板与 doctor 共用同一份分组，
 * 避免引导、模板和文档各自漂移。
 */

import { dirname, join } from "node:path"

export type ModelProviderId = "deepseek" | "minimax-cn" | "minimax-intl" | "anthropic"

export interface InitPreferences {
  readonly modelProvider?: ModelProviderId
  readonly apiKey?: string
  /** 任务层模型；留空时复用管家模型。 */
  readonly execModel?: string
  /** 图片生成用的 MiniMax key；留空时只启用可用的图片理解。 */
  readonly imageApiKey?: string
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

const MODEL_PROVIDERS: ReadonlyArray<{
  readonly id: ModelProviderId
  readonly key: string
  readonly label: string
  readonly example: string
}> = [
  { id: "deepseek", key: "DEEPSEEK_API_KEY", label: "DeepSeek", example: "deepseek-flash" },
  {
    id: "minimax-cn",
    key: "MINIMAX_CN_API_KEY",
    label: "MiniMax 国内",
    example: "MiniMax-M3.1-Flash",
  },
  {
    id: "minimax-intl",
    key: "MINIMAX_API_KEY",
    label: "MiniMax 国际",
    example: "MiniMax-M3.1-Flash",
  },
  {
    id: "anthropic",
    key: "ANTHROPIC_API_KEY",
    label: "Anthropic",
    example: "claude-sonnet-4-20250514",
  },
]

function modelSection(preferences: InitPreferences): string[] {
  const provider = preferences.modelProvider ?? "deepseek"
  const key = preferences.apiKey ?? ""
  const execModel = (preferences.execModel ?? "").trim()
  const activeKey = MODEL_PROVIDERS.find((item) => item.id === provider)?.key ?? "DEEPSEEK_API_KEY"
  const planModel =
    provider === "anthropic"
      ? "claude-sonnet-4-20250514"
      : provider === "deepseek"
        ? "deepseek-flash"
        : "MiniMax-M3.1-Flash"
  const lines: string[] = [
    "# 只填一家即可。模型名按前缀路由，避免把某家的模型名发给另一家：",
    "#   DeepSeek      DEEPSEEK_API_KEY      模型名示例 deepseek-flash",
    "#   MiniMax 国内   MINIMAX_CN_API_KEY   模型名示例 MiniMax-M3.1-Flash",
    "#   MiniMax 国际   MINIMAX_API_KEY      模型名示例 MiniMax-M3.1-Flash",
    "#   Anthropic     ANTHROPIC_API_KEY     模型名示例 claude-sonnet-4-20250514",
    "#   DashScope     DASHSCOPE_API_KEY     模型名示例 qwen-turbo",
    "# 兼容网关：DEEPSEEK_BASE_URL / ANTHROPIC_BASE_URL / MINIMAX_BASE_URL 指向兼容端点。",
    "# 填写后把 BUTLER_V5_MODEL_PLAN 改成同一家的模型名；留空时按 key 自动选默认。",
  ]
  for (const item of MODEL_PROVIDERS) {
    lines.push(item.key === activeKey ? `${item.key}=${key}` : `# ${item.key}=`)
  }
  lines.push("# DASHSCOPE_API_KEY=")
  lines.push("# 管家模型（plan）。", `BUTLER_V5_MODEL_PLAN=${planModel}`)
  lines.push(`BUTLER_V5_MODEL_EXEC=${execModel === "" ? planModel : execModel}`)
  lines.push("# 分类（intake）留空即跟随管家模型。", "# BUTLER_V5_MODEL_INTAKE=")
  return lines
}

function mediaSection(preferences: InitPreferences): string[] {
  const provider = preferences.modelProvider ?? "deepseek"
  const enabled = preferences.enableMedia === true
  const imageKey = (preferences.imageApiKey ?? "").trim()
  const intro = [
    "# 图片能力默认关闭；取消注释并填写即启用。",
    "# 图片理解按模型判断：deepseek-flash / MiniMax / Claude 等支持图片输入，deepseek-v4-pro 等纯文本模型不支持。",
    "# 支持视觉时图片直接作为多模态消息发给主模型；不支持时改用 image_understand 工具（任务层始终用工具）。",
    "# 识别不准可用 BUTLER_V5_PLAN_VISION_INPUT=on/off 强制；VISION_MODEL 不要填纯文本模型。",
    "# 图片生成目前只支持 MiniMax，必须单独配置 MiniMax key；与图片理解可以分开。",
  ]

  if (!enabled) {
    return [
      ...intro,
      "# BUTLER_V5_PLAN_VISION_INPUT=auto",
      "# BUTLER_V5_VISION_PROVIDER=minimax",
      "# MINIMAX_VISION_MODEL=",
      "# DEEPSEEK_VISION_MODEL=deepseek-flash",
      "# MINIMAX_IMAGE_MODEL=image-01",
      "# MINIMAX_IMAGE_ENDPOINT=legacy",
      "# BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  if (provider === "minimax-cn" || provider === "minimax-intl") {
    return [
      ...intro,
      "# 已启用 MiniMax 图片理解与生成：理解复用主模型（VISION_MODEL 留空即跟随），生成复用同一个 key。",
      "# BUTLER_V5_PLAN_VISION_INPUT=auto",
      "BUTLER_V5_VISION_PROVIDER=minimax",
      "# MINIMAX_VISION_MODEL=",
      "MINIMAX_IMAGE_MODEL=image-01",
      "MINIMAX_IMAGE_ENDPOINT=legacy",
      "# DEEPSEEK_VISION_MODEL=deepseek-flash",
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  if (provider === "deepseek") {
    return [
      ...intro,
      "# 当前用 DeepSeek 做图片理解；deepseek-flash 支持图片，deepseek-v4-pro 等纯文本模型不支持。",
      "# 若该端点不接受图片输入，把 VISION_PROVIDER 改成 minimax 并填 MiniMax key。",
      "# BUTLER_V5_PLAN_VISION_INPUT=auto",
      "BUTLER_V5_VISION_PROVIDER=deepseek",
      "DEEPSEEK_VISION_MODEL=deepseek-flash",
      "# MINIMAX_VISION_MODEL=",
      ...(imageKey === ""
        ? [
            "# 图片生成需要额外的 MiniMax key；当前仅启用图片理解。",
            "# MINIMAX_CN_API_KEY=",
            "# MINIMAX_IMAGE_MODEL=image-01",
            "# MINIMAX_IMAGE_ENDPOINT=legacy",
          ]
        : [
            `MINIMAX_CN_API_KEY=${imageKey}`,
            "MINIMAX_IMAGE_MODEL=image-01",
            "MINIMAX_IMAGE_ENDPOINT=legacy",
          ]),
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  if (imageKey !== "") {
    return [
      ...intro,
      "# Anthropic 只负责对话；图片理解与生成都走 MiniMax。",
      `MINIMAX_CN_API_KEY=${imageKey}`,
      "BUTLER_V5_VISION_PROVIDER=minimax",
      "MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash",
      "MINIMAX_IMAGE_MODEL=image-01",
      "MINIMAX_IMAGE_ENDPOINT=legacy",
      "# DEEPSEEK_VISION_MODEL=deepseek-flash",
      "BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
      "# BUTLER_V5_OCR_ENABLED=0",
    ]
  }

  return [
    ...intro,
    "# 当前用 Anthropic 对话；图片能力需要额外的 MiniMax 或 DeepSeek key，暂不启用。",
    "# BUTLER_V5_VISION_PROVIDER=minimax",
    "# MINIMAX_VISION_MODEL=",
    "# DEEPSEEK_VISION_MODEL=deepseek-flash",
    "# MINIMAX_CN_API_KEY=",
    "# MINIMAX_IMAGE_MODEL=image-01",
    "# MINIMAX_IMAGE_ENDPOINT=legacy",
    "# BUTLER_V5_IMAGE_MAX_INPUT_BYTES=10485760",
    "# BUTLER_V5_OCR_ENABLED=0",
  ]
}

function wechatSection(preferences: InitPreferences): string[] {
  const enabled = preferences.enableWechat === true
  return [
    "# 两种配置方式，二选一：",
    "#   A. 扫码（推荐）：butler setup 或 butler wechat-login，自动把凭据写在本段末尾。",
    "#   B. 手动填写：升级 / 迁移时从旧 env 复制下列键，然后取消注释。",
    "# 必填：BUTLER_V5_ILINK_ENABLED=1、WECHAT_TOKEN；",
    "#       WECHAT_DM_POLICY=allowlist（默认）时还需要 BUTLER_OWNER_WECHAT_ID 或 WECHAT_ALLOWED_USERS。",
    "# 扫码会自动写入 WECHAT_ACCOUNT_ID / WECHAT_BASE_URL，手动填写可留空（BASE_URL 默认官方地址）。",
    "# WECHAT_DM_POLICY：allowlist（默认）/ open（仅隔离测试）/ disabled。",
    enabled ? "BUTLER_V5_ILINK_ENABLED=1" : "# BUTLER_V5_ILINK_ENABLED=1",
    "# WECHAT_TOKEN=",
    "# WECHAT_ACCOUNT_ID=",
    "# WECHAT_BASE_URL=https://ilinkai.weixin.qq.com",
    "# BUTLER_OWNER_WECHAT_ID=",
    "# WECHAT_DM_POLICY=allowlist",
    "# WECHAT_ALLOWED_USERS=",
  ]
}

function pathSection(dataDir: string): string[] {
  if (dataDir === ":memory:") {
    return [
      "# 内存数据库模式；以下路径保持运行时默认值，需要时取消注释。",
      "# BUTLER_V5_MEMORY_PATH=",
      "# BUTLER_V5_ATTACHMENTS_DIR=",
      "# BUTLER_V5_ILINK_SYNC_BUF_PATH=",
    ]
  }
  const base = dirname(dataDir)
  return [
    "# 固定为绝对路径，避免服务与 doctor 因工作目录不同而读写不同位置。",
    `BUTLER_V5_MEMORY_PATH=${join(base, "memory", "memory.json")}`,
    `BUTLER_V5_ATTACHMENTS_DIR=${join(base, "attachments")}`,
    `BUTLER_V5_ILINK_SYNC_BUF_PATH=${join(base, "ilink", "ilink-sync.json")}`,
  ]
}

export function renderEnvTemplate(values: EnvTemplateValues): string {
  const preferences = values.preferences ?? {}
  const lines = [
    "# Butler v5 配置（由 wfxm init 生成）",
    "# 每节注释说明了填法；完整变量清单见 docs/ENV.md。修改后重启服务生效。",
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
    "# ── 3. 模型（必填：至少一个 provider key） ─────────",
    ...modelSection(preferences),
    "",
    "# ── 4. 图片能力（可选） ────────────────────────────",
    ...mediaSection(preferences),
    "",
    "# ── 5. 路径（默认派生自数据目录） ──────────────────",
    ...pathSection(values.dataDir),
    "",
    "# ── 6. 微信 iLink（可选；扫码或手填） ──────────────",
    ...wechatSection(preferences),
    "",
  ]
  return lines.join("\n")
}
