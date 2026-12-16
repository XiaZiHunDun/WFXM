/**
 * 内置 provider 预设目录（纯数据，无 IO）。
 *
 * 这里只是「开箱即用的默认值」：用户可以在 config.yaml 的 `providers` 里覆盖
 * 任意字段，也可以新增任意 OpenAI / Anthropic 兼容网关（自建中转、公司网关、
 * 区域端点）。不在目录里的 provider 一律按 OpenAI 兼容协议处理。
 */
import type { ModelInput, ProviderApi, ProviderModelSpec } from "./model-runtime.js"

export interface ProviderPreset {
  readonly id: string
  readonly label: string
  readonly api: ProviderApi
  readonly baseUrl: string
  /** 兼容的 key 环境变量名；按顺序取第一个非空值。 */
  readonly apiKeyEnv: readonly string[]
  /** 本地服务允许没有 key。 */
  readonly keyless?: boolean
  readonly models: readonly ProviderModelSpec[]
  /** 该 provider 的图片生成模型（用于 doctor 与模板示例）。 */
  readonly imageModels?: readonly string[]
  /**
   * OpenAI 兼容 chat 路径后缀，默认 `/v1/chat/completions`。
   *
   * 少数厂商的兼容端点不在 `/v1` 下（Gemini 在 `/v1beta/openai`、
   * 智谱在 `/api/paas/v4`），硬拼 `/v1` 会 404，所以这里按 provider 声明。
   */
  readonly chatPath?: string
  /** OpenAI 兼容图片路径后缀，默认 `/v1/images/generations`。 */
  readonly imagePath?: string
}

const TEXT: readonly ModelInput[] = ["text"]
const TEXT_IMAGE: readonly ModelInput[] = ["text", "image"]

function model(id: string, input: readonly ModelInput[] = TEXT): ProviderModelSpec {
  return { id, input }
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    api: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: ["OPENAI_API_KEY"],
    models: [
      model("gpt-4.1", TEXT_IMAGE),
      model("gpt-4.1-mini", TEXT_IMAGE),
      model("gpt-4o", TEXT_IMAGE),
      model("gpt-4o-mini", TEXT_IMAGE),
      model("o3"),
      model("o4-mini", TEXT_IMAGE),
    ],
    imageModels: ["gpt-image-1"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    api: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKeyEnv: ["ANTHROPIC_API_KEY"],
    models: [
      model("claude-sonnet-4-20250514", TEXT_IMAGE),
      model("claude-opus-4-20250514", TEXT_IMAGE),
      model("claude-3-5-sonnet-20241022", TEXT_IMAGE),
      model("claude-3-5-haiku-20241022", TEXT_IMAGE),
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    api: "openai",
    baseUrl: "https://api.deepseek.com",
    apiKeyEnv: ["DEEPSEEK_API_KEY"],
    models: [
      model("deepseek-flash", TEXT_IMAGE),
      model("deepseek-v4-flash", TEXT_IMAGE),
      model("deepseek-chat"),
      model("deepseek-reasoner"),
      model("deepseek-v4-pro"),
    ],
  },
  {
    id: "minimax",
    label: "MiniMax 国内",
    api: "openai",
    baseUrl: "https://api.minimaxi.com",
    apiKeyEnv: ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
    models: [
      model("deepseek-flash", TEXT_IMAGE),
      model("MiniMax-M4", TEXT_IMAGE),
      model("MiniMax-M4-Highspeed", TEXT_IMAGE),
      model("MiniMax-Internal-Model", TEXT_IMAGE),
      model("MiniMax-M3.1-Flash", TEXT_IMAGE),
      model("MiniMax-M3", TEXT_IMAGE),
      model("MiniMax-Text-01", TEXT_IMAGE),
      model("abab6.5s-chat"),
    ],
    imageModels: ["image-01", "image-01-live", "MiniMax-H3-Image"],
  },
  {
    id: "minimax-intl",
    label: "MiniMax 国际",
    api: "openai",
    baseUrl: "https://api.minimax.io",
    apiKeyEnv: ["MINIMAX_API_KEY", "MINIMAX_CN_API_KEY"],
    models: [
      model("deepseek-flash", TEXT_IMAGE),
      model("MiniMax-M4", TEXT_IMAGE),
      model("MiniMax-M4-Highspeed", TEXT_IMAGE),
      model("MiniMax-Internal-Model", TEXT_IMAGE),
      model("MiniMax-M3.1-Flash", TEXT_IMAGE),
      model("MiniMax-M3", TEXT_IMAGE),
      model("MiniMax-Text-01", TEXT_IMAGE),
    ],
    imageModels: ["image-01", "image-01-live", "MiniMax-H3-Image"],
  },
  {
    id: "dashscope",
    label: "阿里云百炼 DashScope",
    api: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: ["DASHSCOPE_API_KEY"],
    models: [
      model("qwen-turbo"),
      model("qwen-plus"),
      model("qwen-max"),
      model("qwen-vl-max", TEXT_IMAGE),
      model("qwen-vl-plus", TEXT_IMAGE),
    ],
    imageModels: ["wanx2.1-t2i-turbo"],
  },
  {
    id: "moonshot",
    label: "Moonshot / Kimi",
    api: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    apiKeyEnv: ["MOONSHOT_API_KEY"],
    models: [model("kimi-latest", TEXT_IMAGE), model("moonshot-v1-128k")],
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    api: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    apiKeyEnv: ["ZHIPU_API_KEY"],
    // 智谱兼容端点在 /api/paas/v4 下，没有 /v1 段。
    chatPath: "/chat/completions",
    imagePath: "/images/generations",
    models: [model("glm-4-plus"), model("glm-4v-plus", TEXT_IMAGE), model("glm-4-flash")],
    imageModels: ["cogview-3-flash"],
  },
  {
    id: "google",
    label: "Google Gemini",
    api: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    // Gemini 的 OpenAI 兼容端点是 /v1beta/openai，没有再套一层 /v1。
    chatPath: "/chat/completions",
    models: [model("gemini-2.5-pro", TEXT_IMAGE), model("gemini-2.5-flash", TEXT_IMAGE)],
  },
  {
    id: "xai",
    label: "xAI",
    api: "openai",
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnv: ["XAI_API_KEY"],
    models: [model("grok-3"), model("grok-2-vision-1212", TEXT_IMAGE)],
  },
  {
    id: "groq",
    label: "Groq",
    api: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: ["GROQ_API_KEY"],
    models: [model("llama-3.3-70b-versatile")],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    api: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: ["OPENROUTER_API_KEY"],
    models: [],
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    api: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKeyEnv: ["SILICONFLOW_API_KEY"],
    models: [],
  },
  {
    id: "ollama",
    label: "本地 Ollama",
    api: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKeyEnv: [],
    keyless: true,
    models: [],
  },
]

const PRESET_BY_ID = new Map(PROVIDER_PRESETS.map((preset) => [preset.id, preset]))

export function findPreset(id: string): ProviderPreset | undefined {
  return PRESET_BY_ID.get(id.trim().toLowerCase())
}

export function presetApi(id: string): ProviderApi {
  return findPreset(id)?.api ?? "openai"
}

export function presetBaseUrl(id: string): string | undefined {
  return findPreset(id)?.baseUrl
}

/** 从进程环境读取内置 provider 的 key（用于迁移与兼容）。 */
export function presetApiKey(
  id: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const preset = findPreset(id)
  if (!preset) return ""
  for (const key of preset.apiKeyEnv) {
    const value = (env[key] ?? "").trim()
    if (value !== "") return value
  }
  return ""
}

/**
 * 内置目录里的模型输入能力。
 *
 * 先精确匹配，再按「模型族前缀」匹配（例如 `gpt-4o-2024-11-20` 命中 `gpt-4o`），
 * 都没有则返回 undefined，由调用方按名称推断或按文本处理。
 */
export function presetModelInput(
  providerId: string,
  modelId: string,
): readonly ModelInput[] | undefined {
  const preset = findPreset(providerId)
  if (!preset) return undefined
  const target = modelId.trim().toLowerCase()
  const exact = preset.models.find((item) => item.id.toLowerCase() === target)
  if (exact?.input !== undefined) return exact.input
  const prefixed = [...preset.models]
    .sort((a, b) => b.id.length - a.id.length)
    .find((item) => target.startsWith(item.id.toLowerCase()))
  return prefixed?.input
}

/** 命名兜底：按模型名判断是否支持图片输入（只覆盖常见命名）。 */
export function modelNameSupportsImage(modelId: string): boolean | undefined {
  const id = modelId.trim().toLowerCase()
  if (id === "") return undefined
  if (id.startsWith("minimax") || id.startsWith("abab")) return true
  if (/(^|[-_/])(vision|vl|omni|multimodal)([-_/]|$)/.test(id)) return true
  if (id.includes("gpt-4o") || id.includes("gpt-4.1") || id.includes("o4-mini")) return true
  if (id.includes("claude")) return true
  if (id.includes("gemini")) return true
  if (id.includes("image") || id.includes("dall-e") || id.includes("dalle")) return false
  if (id.includes("flash") && id.includes("deepseek")) return true
  if (id.includes("reasoner") || id.includes("chat") || id.includes("pro")) {
    if (id.startsWith("deepseek") || id.includes("grok-3")) return false
  }
  return undefined
}

/**
 * 迁移/兼容用：按模型名推断最合适的 provider。
 *
 * 只在候选 provider 中挑，避免把某家的模型名发给另一家。
 */
export function inferProviderForModel(
  modelId: string,
  candidates: readonly string[],
): string | undefined {
  const id = modelId.trim().toLowerCase()
  if (id === "") return undefined
  const rules: readonly (readonly [RegExp, readonly string[]])[] = [
    [/^deepseek/, ["deepseek"]],
    [/^(minimax|abab)/, ["minimax", "minimax-intl"]],
    [/^claude/, ["anthropic"]],
    [/^(qwen|wanx)/, ["dashscope"]],
    [/^(gpt-|o[34]-|dall-e|dalle)/, ["openai"]],
    [/^(glm|cogview)/, ["zhipu"]],
    [/^(moonshot|kimi)/, ["moonshot"]],
    [/^gemini/, ["google"]],
    [/^grok/, ["xai"]],
  ]
  for (const [pattern, providers] of rules) {
    if (!pattern.test(id)) continue
    const hit = providers.find((provider) => candidates.includes(provider))
    if (hit !== undefined) return hit
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

/** 把 baseUrl 规范化为「不带 /v1 后缀」的形式，便于拼各路径。 */
export function stripV1(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "")
}

/** provider 的 OpenAI 兼容 chat 路径；未声明时沿用 `/v1/chat/completions`。 */
export function presetChatPath(id: string): string | undefined {
  return PRESET_BY_ID.get(id)?.chatPath
}

/** provider 的 OpenAI 兼容图片路径；未声明时沿用 `/v1/images/generations`。 */
export function presetImagePath(id: string): string | undefined {
  return PRESET_BY_ID.get(id)?.imagePath
}

/** 把 baseUrl 规范化为「以 /v1 结尾」的形式。 */
export function withV1(baseUrl: string): string {
  const stripped = stripV1(baseUrl)
  return stripped === "" ? "" : `${stripped}/v1`
}
