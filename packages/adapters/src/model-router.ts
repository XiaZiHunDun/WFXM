import {
  configuredModelInputs,
  parseModelRuntime,
  type ModelRuntime,
} from "@butler/ports/core/model-runtime.js"
import {
  findPreset,
  modelNameSupportsImage,
  presetApiKey,
  presetBaseUrl,
  presetChatPath,
  presetModelInput,
  stripV1,
} from "@butler/ports/core/model-presets.js"
import { makeOpenAICompatibleAdapter } from "./llm/openai-compatible.js"
import { buildDeepSeekRequestExtras } from "./llm/deepseek-request.js"
import { makeAnthropicAdapter } from "./llm/anthropic.js"
import type { LLMAdapter } from "./llm-provider.js"
import { makeFixtureLLMAdapter, pickLLMFixtureDir } from "./llm-fixture.js"
import {
  resolveMiniMaxConnection,
  resolveModelForRole,
  type ResolvedModel,
} from "@butler/ports/core/model-port.js"

/** Model routing role: plan (main loop), exec (subagent/dev), intake (classification). */
export type ModelRole = "plan" | "exec" | "intake"

function envTrim(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function openAiCompatibleBaseUrl(raw: string): string {
  return stripV1(raw)
}

function runtimeOf(env: NodeJS.ProcessEnv): ModelRuntime | undefined {
  return parseModelRuntime(env)
}

/**
 * 配置里的 provider 优先：只要启动时投影过 `BUTLER_V5_MODEL_CONFIG`，
 * 就按其中的 api / baseUrl / apiKey 构造适配器，不要求 provider 是内置厂商。
 */
function buildFromRuntime(
  r: ResolvedModel,
  runtime: ModelRuntime | undefined,
  env: NodeJS.ProcessEnv,
): LLMAdapter | undefined {
  const spec = runtime?.providers[r.provider]
  if (spec === undefined) return undefined
  const baseUrl = (spec.baseUrl ?? presetBaseUrl(r.provider) ?? "").trim()
  if (spec.api === "anthropic") {
    return makeAnthropicAdapter({
      apiKey: spec.apiKey,
      model: r.model,
      ...(baseUrl === "" ? {} : { baseUrl: openAiCompatibleBaseUrl(baseUrl) }),
    })
  }
  // 只有 DeepSeek 需要 thinking 之类的请求扩展；自定义网关不加厂商私有字段。
  const requestExtras =
    r.provider === "deepseek" ? buildDeepSeekRequestExtras(env, r.model) : undefined
  const chatPath = presetChatPath(r.provider)
  return makeOpenAICompatibleAdapter({
    apiKey: spec.apiKey,
    baseUrl: openAiCompatibleBaseUrl(baseUrl),
    model: r.model,
    ...(requestExtras !== undefined ? { requestExtras } : {}),
    ...(chatPath === undefined ? {} : { chatPath }),
  })
}

/**
 * Build an LLMAdapter from a Model Port-resolved provider + model.
 * The resolver guarantees the matching API key is present, so we can
 * construct the adapter without re-checking availability.
 */
function buildAdapter(r: ResolvedModel, env: NodeJS.ProcessEnv): LLMAdapter | undefined {
  const fromConfig = buildFromRuntime(r, runtimeOf(env), env)
  if (fromConfig !== undefined) return fromConfig
  switch (r.provider) {
    case "anthropic":
      // P2 2026-09-04: honor ANTHROPIC_BASE_URL so providers offering
      // Anthropic-compatible endpoints (e.g. minimax via
      // https://api.minimax.cn/anthropic) can be used with a single
      // ANTHROPIC_API_KEY. Falls back to api.anthropic.com default.
      return makeAnthropicAdapter({
        apiKey: envTrim(env, "ANTHROPIC_API_KEY"),
        model: r.model,
        ...(envTrim(env, "ANTHROPIC_BASE_URL")
          ? { baseUrl: envTrim(env, "ANTHROPIC_BASE_URL") }
          : {}),
      })
    case "deepseek": {
      const requestExtras = buildDeepSeekRequestExtras(env, r.model)
      // D82 T3: honor DEEPSEEK_BASE_URL, matching the ANTHROPIC_BASE_URL
      // escape hatch above. Without it the DeepSeek endpoint is baked in,
      // so a self-hosted relay, a regional endpoint, or a compliance
      // gateway cannot be reached without patching source.
      const baseUrl = envTrim(env, "DEEPSEEK_BASE_URL") || "https://api.deepseek.com"
      return makeOpenAICompatibleAdapter({
        apiKey: envTrim(env, "DEEPSEEK_API_KEY"),
        baseUrl: openAiCompatibleBaseUrl(baseUrl),
        model: r.model,
        ...(requestExtras !== undefined ? { requestExtras } : {}),
      })
    }
    case "minimax": {
      const connection = resolveMiniMaxConnection(env)
      const baseUrl = openAiCompatibleBaseUrl(connection.baseUrl)
      return makeOpenAICompatibleAdapter({
        apiKey: connection.apiKey,
        baseUrl,
        model: r.model,
      })
    }
    case "dashscope":
      return makeOpenAICompatibleAdapter({
        apiKey: envTrim(env, "DASHSCOPE_API_KEY"),
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: r.model,
      })
  }
  // 旧 env 路径下的其他内置 provider：按预设地址 + 传统 key 构造。
  const preset = findPreset(r.provider)
  const apiKey = presetApiKey(r.provider, env)
  const baseUrl = presetBaseUrl(r.provider)
  if (preset === undefined || baseUrl === undefined || apiKey === "") return undefined
  if (preset.api === "anthropic") {
    return makeAnthropicAdapter({
      apiKey,
      model: r.model,
      baseUrl: openAiCompatibleBaseUrl(baseUrl),
    })
  }
  const chatPath = presetChatPath(r.provider)
  return makeOpenAICompatibleAdapter({
    apiKey,
    baseUrl: openAiCompatibleBaseUrl(baseUrl),
    model: r.model,
    ...(chatPath === undefined ? {} : { chatPath }),
  })
}

/**
 * Resolve the active provider + model for a role via the Model Port
 * (D44). Exposed so apps-api (e.g. llm-pricing accounting) can resolve
 * the same model the execution path uses — single source of truth.
 */
export function resolveLLMModel(
  env: NodeJS.ProcessEnv = process.env,
  role: ModelRole = "plan",
): ResolvedModel | undefined {
  return resolveModelForRole(env, role)
}

/**
 * Plan model: fast reasoning for main WeChat loop (default DeepSeek Flash).
 */
export function pickPlanLLM(env: NodeJS.ProcessEnv = process.env): LLMAdapter | undefined {
  const r = resolveModelForRole(env, "plan")
  return r ? buildAdapter(r, env) : undefined
}

/**
 * Exec model: code/tool-heavy subagent runs. 默认跟随 plan（DeepSeek Flash），
 * 无 DeepSeek key 时回落 MiniMax。
 */
export function execModelTrace(env: NodeJS.ProcessEnv = process.env): string {
  const resolved = resolveModelForRole(env, "exec")
  if (!resolved) return "exec-fallback:plan"
  return `exec:${resolved.model}`
}

export function pickExecLLM(env: NodeJS.ProcessEnv = process.env): LLMAdapter | undefined {
  const r = resolveModelForRole(env, "exec")
  return r ? buildAdapter(r, env) : undefined
}

/**
 * Intake model: lightweight intent classification (default DeepSeek Flash).
 */
export function pickIntakeLLM(env: NodeJS.ProcessEnv = process.env): LLMAdapter | undefined {
  const r = resolveModelForRole(env, "intake")
  return r ? buildAdapter(r, env) : undefined
}

/** 管家层图片直通开关：auto=按模型名判断，on/off=强制开关。 */
export type PlanVisionInputMode = "auto" | "on" | "off"

export function planVisionInputMode(env: NodeJS.ProcessEnv = process.env): PlanVisionInputMode {
  const raw = envTrim(env, "BUTLER_V5_PLAN_VISION_INPUT").toLowerCase()
  if (raw === "on" || raw === "true" || raw === "1") return "on"
  if (raw === "off" || raw === "false" || raw === "0") return "off"
  // 未显式设置时读取配置投影（config.yaml 的 model.planVisionInput）。
  return runtimeOf(env)?.planVisionInput ?? "auto"
}

/**
 * 已知模型是否原生支持图片输入。
 *
 * 判定顺序：config.yaml 的 `models[].input` → 内置 provider 目录 →
 * 常见命名规则。未知模型一律按不支持处理，可通过
 * `model.planVisionInput: on`（env: BUTLER_V5_PLAN_VISION_INPUT）覆盖。
 */
export function modelSupportsImageInput(
  provider: ResolvedModel["provider"],
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = configuredModelInputs(runtimeOf(env), provider, model)
  if (configured !== undefined) return configured.includes("image")
  const preset = presetModelInput(provider, model)
  if (preset !== undefined) return preset.includes("image")
  return modelNameSupportsImage(model) === true
}

/**
 * 管家层（plan）主模型能否直接读取图片。
 *
 * 优先读 `BUTLER_V5_PLAN_VISION_INPUT`（on/off），未设置时按模型名判断。
 * 能直读时入站图片以多模态块直接发给主模型，不再绕 `image_understand`；
 * 不能直读时仍走图片工具，任务层始终保留该工具。
 */
export function planModelSupportsImages(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = planVisionInputMode(env)
  if (mode === "on") return true
  if (mode === "off") return false
  const resolved = resolveModelForRole(env, "plan")
  return resolved === undefined
    ? false
    : modelSupportsImageInput(resolved.provider, resolved.model, env)
}

export function pickLLMForRole(
  env: NodeJS.ProcessEnv = process.env,
  role: ModelRole = "plan",
): LLMAdapter | undefined {
  const fixtureDir = pickLLMFixtureDir(env)
  if (fixtureDir) {
    return makeFixtureLLMAdapter({ fixtureDir, role })
  }
  switch (role) {
    case "exec":
      return pickExecLLM(env)
    case "intake":
      return pickIntakeLLM(env)
    case "plan":
    default:
      return pickPlanLLM(env)
  }
}
