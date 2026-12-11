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
  return raw.replace(/\/v1\/?$/, "").replace(/\/+$/, "")
}

/**
 * Build an LLMAdapter from a Model Port-resolved provider + model.
 * The resolver guarantees the matching API key is present, so we can
 * construct the adapter without re-checking availability.
 */
function buildAdapter(r: ResolvedModel, env: NodeJS.ProcessEnv): LLMAdapter {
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

/**
 * 管家层（plan）主模型能否直接读取图片。
 *
 * 能直读时，入站图片以多模态块直接发给主模型，不需要再绕
 * `image_understand` 工具；DeepSeek 文本通道仍走工具兜底。
 * 任务层不受此开关影响（仍保留图片工具）。
 */
export function planModelSupportsImages(env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = resolveModelForRole(env, "plan")
  if (!resolved) return false
  const model = resolved.model.toLowerCase()
  switch (resolved.provider) {
    case "minimax":
      return model.startsWith("minimax") || model.startsWith("abab")
    case "anthropic":
      // Anthropic 官方通道默认 claude-*，原生支持 base64 image 块。
      return model.includes("claude")
    case "dashscope":
      return model.includes("vl") || model.includes("omni")
    case "deepseek":
      return false
  }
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
