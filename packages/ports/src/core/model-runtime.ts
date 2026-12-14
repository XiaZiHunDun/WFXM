/**
 * 运行期模型视图（配置层的只读投影）。
 *
 * config.yaml 在启动时被投影成一个 JSON 环境变量 `BUTLER_V5_MODEL_CONFIG`，
 * 这样 model-port / model-router / 媒体适配器都只读这一份数据，不需要各自
 * 解析 YAML，也不需要认识具体厂商。
 *
 * 放在 ports 是为了守住依赖方向：domain ← ports ← adapters/runtime/cli，
 * 而配置文件的读取/校验留在 cli 层。
 */
export const MODEL_RUNTIME_ENV = "BUTLER_V5_MODEL_CONFIG"

/** 只支持两种通用协议：OpenAI 兼容（chat/completions）与 Anthropic 兼容。 */
export type ProviderApi = "openai" | "anthropic"

export type ModelInput = "text" | "image"

export type PlanVisionInputMode = "auto" | "on" | "off"

export interface ProviderModelSpec {
  readonly id: string
  /** 模型输入能力；缺省按文本处理（图片能力需显式声明或由内置目录判定）。 */
  readonly input?: readonly ModelInput[]
  readonly contextWindow?: number
  readonly maxTokens?: number
}

/** 角色模型引用：provider 来自配置里的 providers 中的 id。 */
export interface ModelRef {
  readonly provider: string
  readonly model: string
}

export interface ResolvedProviderRuntime {
  readonly api: ProviderApi
  readonly baseUrl?: string
  readonly apiKey: string
  readonly models: readonly ProviderModelSpec[]
}

export interface ModelRuntime {
  readonly providers: Readonly<Record<string, ResolvedProviderRuntime>>
  readonly roles: {
    readonly plan?: ModelRef
    readonly exec?: ModelRef
    readonly intake?: ModelRef
  }
  readonly vision?: ModelRef
  readonly image?: ModelRef
  readonly planVisionInput: PlanVisionInputMode
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined
  const provider = typeof value["provider"] === "string" ? value["provider"].trim() : ""
  const model = typeof value["model"] === "string" ? value["model"].trim() : ""
  return provider === "" || model === "" ? undefined : { provider, model }
}

function readModelInput(value: unknown): readonly ModelInput[] | undefined {
  if (!Array.isArray(value)) return undefined
  const inputs = value.filter((item): item is ModelInput => item === "text" || item === "image")
  return inputs.length === 0 ? undefined : inputs
}

function readProvider(value: unknown): ResolvedProviderRuntime | undefined {
  if (!isRecord(value)) return undefined
  const api = value["api"] === "anthropic" ? "anthropic" : "openai"
  const baseUrl =
    typeof value["baseUrl"] === "string" && value["baseUrl"].trim() !== ""
      ? value["baseUrl"].trim()
      : undefined
  const apiKey = typeof value["apiKey"] === "string" ? value["apiKey"].trim() : ""
  const models: ProviderModelSpec[] = []
  if (Array.isArray(value["models"])) {
    for (const item of value["models"]) {
      if (!isRecord(item)) continue
      const id = typeof item["id"] === "string" ? item["id"].trim() : ""
      if (id === "") continue
      const input = readModelInput(item["input"])
      const contextWindow =
        typeof item["contextWindow"] === "number" ? item["contextWindow"] : undefined
      const maxTokens = typeof item["maxTokens"] === "number" ? item["maxTokens"] : undefined
      models.push({
        id,
        ...(input === undefined ? {} : { input }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
      })
    }
  }
  return {
    api,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    apiKey,
    models,
  }
}

/** 解析投影后的运行期模型视图；未投影或格式非法时返回 undefined。 */
export function parseModelRuntime(
  env: Readonly<Record<string, string | undefined>>,
): ModelRuntime | undefined {
  const raw = (env[MODEL_RUNTIME_ENV] ?? "").trim()
  if (raw === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const providers: Record<string, ResolvedProviderRuntime> = {}
  if (isRecord(parsed["providers"])) {
    for (const [id, value] of Object.entries(parsed["providers"])) {
      const provider = readProvider(value)
      if (provider !== undefined) providers[id] = provider
    }
  }
  const rolesRaw = isRecord(parsed["roles"]) ? parsed["roles"] : {}
  const plan = readRef(rolesRaw["plan"])
  const exec = readRef(rolesRaw["exec"])
  const intake = readRef(rolesRaw["intake"])
  const vision = readRef(parsed["vision"])
  const image = readRef(parsed["image"])
  const mode = parsed["planVisionInput"]
  return {
    providers,
    roles: {
      ...(plan === undefined ? {} : { plan }),
      ...(exec === undefined ? {} : { exec }),
      ...(intake === undefined ? {} : { intake }),
    },
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
    planVisionInput: mode === "on" || mode === "off" ? mode : "auto",
  }
}

export function providerRuntime(
  runtime: ModelRuntime | undefined,
  providerId: string,
): ResolvedProviderRuntime | undefined {
  return runtime?.providers[providerId]
}

/**
 * 模型输入能力：配置里的 models[].input 优先，其次由调用方提供的目录回退。
 * 返回 undefined 表示「未知」，不表示「不支持」。
 */
export function configuredModelInputs(
  runtime: ModelRuntime | undefined,
  providerId: string,
  modelId: string,
): readonly ModelInput[] | undefined {
  const provider = runtime?.providers[providerId]
  if (provider === undefined) return undefined
  const target = modelId.trim().toLowerCase()
  const exact = provider.models.find((item) => item.id.toLowerCase() === target)
  if (exact?.input !== undefined) return exact.input
  const prefixed = [...provider.models]
    .sort((a, b) => b.id.length - a.id.length)
    .find((item) => target.startsWith(item.id.toLowerCase()))
  return prefixed?.input
}
