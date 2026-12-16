/**
 * Model Port — 角色级模型选择（DESIGN §6.2 模型/记账接缝）。
 *
 * P5 Model Port 物化（D44）：让"对某角色选哪个 provider + model"成为单一真相源，
 * 被两侧消费：
 *   - `packages/adapters/src/model-router.ts`：按 ResolvedModel 构建 LLMAdapter。
 *   - `apps/api/src/llm-pricing.ts`：按同一 ResolvedModel 做模型记账 lookup
 *     （此前 `resolveCurrentLlmModel` 独立复刻选择逻辑，与执行侧 drift——MiniMax
 *     与 `BUTLER_V5_MODEL_*` 覆盖未进记账）。
 *
 * 形态是纯函数集（"实现即接口"）：Model 选择由 env 驱动、确定性、无副作用、
 * 无第二实现需求，故不建 DI 接口 + Composition Root 注入，避免休眠接口
 * （DESIGN §7 line 294）。Model Port 只承载中性 `{ provider, model }`，
 * 不承载 api-protocol 适配器面（`LLMAdapter` 仍属 `@butler/adapters`）。
 *
 * 仅依赖 TypeScript 内置类型 + `NodeJS.ProcessEnv`；0 class / 0 fetch / 0 db /
 * 0 adapters import（满足 D31 §7 thin-barrel + interface-only + 依赖方向向内）。
 */
import { parseModelRuntime } from "./model-runtime.js"

export type ModelRole = "plan" | "exec" | "intake"

/**
 * provider id。内置预设（deepseek / minimax / anthropic / dashscope / openai …）
 * 与用户在 config.yaml 里自定义的任意网关 id 都走同一个字符串类型。
 */
export type LlmProviderId = string

export interface ResolvedModel {
  readonly provider: LlmProviderId
  readonly model: string
}

/**
 * 配置投影优先：config.yaml → `BUTLER_V5_MODEL_CONFIG` → 角色 provider/model。
 *
 * 这是新配置入口的解析路径：只要 provider 在该视图里声明过就采用它，
 * 不再按厂商 key 猜；这样任意 OpenAI/Anthropic 兼容网关都能工作。
 */
function resolveFromRuntime(
  env: Readonly<NodeJS.ProcessEnv>,
  role: ModelRole,
): ResolvedModel | undefined {
  const runtime = parseModelRuntime(env)
  if (runtime === undefined) return undefined
  const ref = runtime.roles[role]
  if (ref === undefined) return undefined
  if (runtime.providers[ref.provider] === undefined) return undefined
  return { provider: ref.provider, model: ref.model }
}

function envTrim(env: Readonly<NodeJS.ProcessEnv>, key: string): string {
  return (env[key] ?? "").trim()
}

/** True for DeepSeek model ids（deepseek-chat / deepseek-v4-* 等）。 */
export function isDeepSeekModelName(model: string): boolean {
  return model.trim().toLowerCase().startsWith("deepseek")
}

/**
 * 按模型名判定归属 provider。用于避免把某家的模型名发给另一家（如
 * `BUTLER_V5_MODEL_PLAN=deepseek-v4-flash` 却因为存在 MINIMAX key 而走
 * MiniMax 通道 → 400 unknown model）。未知名称返回 undefined，交回原有
 * 的「key 优先级」逻辑。
 */
function providerForModelName(model: string): LlmProviderId | undefined {
  const normalized = model.trim().toLowerCase()
  if (normalized.startsWith("deepseek")) return "deepseek"
  if (normalized.startsWith("minimax") || normalized.startsWith("abab")) return "minimax"
  return undefined
}

function hasDeepSeekKey(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return envTrim(env, "DEEPSEEK_API_KEY") !== ""
}

function hasMiniMaxKey(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return envTrim(env, "MINIMAX_API_KEY") !== "" || envTrim(env, "MINIMAX_CN_API_KEY") !== ""
}

function hasKeyForProvider(provider: LlmProviderId, env: Readonly<NodeJS.ProcessEnv>): boolean {
  switch (provider) {
    case "anthropic":
      return envTrim(env, "ANTHROPIC_API_KEY") !== ""
    case "deepseek":
      return hasDeepSeekKey(env)
    case "minimax":
    case "minimax-intl":
      return hasMiniMaxKey(env)
    case "dashscope":
      return envTrim(env, "DASHSCOPE_API_KEY") !== ""
    default:
      return false
  }
}

function resolvePlan(env: Readonly<NodeJS.ProcessEnv>): ResolvedModel | undefined {
  const explicitProvider = envTrim(env, "BUTLER_V5_MODEL_PLAN_PROVIDER")
  const planModel = envTrim(env, "BUTLER_V5_MODEL_PLAN")
  // 显式 provider 优先于模型名前缀：同一模型名（如 MiniMax 的 deepseek-flash）
  // 在两个 key 共存时可指定走 MiniMax 通道。
  if (explicitProvider !== "" && planModel !== "" && hasKeyForProvider(explicitProvider, env)) {
    return { provider: explicitProvider, model: planModel }
  }
  if (envTrim(env, "ANTHROPIC_API_KEY")) {
    return {
      provider: "anthropic",
      model: envTrim(env, "ANTHROPIC_MODEL") || "claude-sonnet-4-20250514",
    }
  }
  // 模型名归属优先于 key 存在性：多 provider key 共存时，显式指定的模型名
  // 决定通道，避免跨家发送模型名。
  const planModelProvider = planModel ? providerForModelName(planModel) : undefined
  if (planModelProvider === "deepseek" && hasDeepSeekKey(env)) {
    return { provider: "deepseek", model: planModel }
  }
  if (planModelProvider === "minimax" && hasMiniMaxKey(env)) {
    return { provider: "minimax", model: planModel }
  }
  // 未显式指定时优先 DeepSeek：2026-11-19 heldout 评估 6/6、P95 28s，
  // MiniMax-M3.1-Flash 为 5/6、P95 142s（弱项集中在歧义需求）。
  if (!planModel) {
    if (hasDeepSeekKey(env)) {
      return {
        provider: "deepseek",
        model: envTrim(env, "DEEPSEEK_MODEL") || "deepseek-flash",
      }
    }
    if (hasMiniMaxKey(env)) {
      const model = envTrim(env, "MINIMAX_MODEL") || "MiniMax-M3.1-Flash"
      return { provider: "minimax", model }
    }
  } else if (hasMiniMaxKey(env)) {
    // 未知别名保持旧行为：优先进 MiniMax，避免把未知模型名发给 DeepSeek。
    return { provider: "minimax", model: planModel }
  } else if (hasDeepSeekKey(env)) {
    return { provider: "deepseek", model: planModel }
  }
  if (envTrim(env, "DASHSCOPE_API_KEY")) {
    return { provider: "dashscope", model: "qwen-turbo" }
  }
  return undefined
}

function resolveExec(env: Readonly<NodeJS.ProcessEnv>): ResolvedModel | undefined {
  // exec 未显式指定时跟随 plan：默认 DeepSeek，MiniMax 仅作为无 DeepSeek key 时的回落。
  const explicit =
    envTrim(env, "BUTLER_V5_MODEL_EXEC") || envTrim(env, "BUTLER_SMOKE_MINIMAX_MODEL")
  if (explicit) {
    const explicitProvider = envTrim(env, "BUTLER_V5_MODEL_EXEC_PROVIDER")
    if (explicitProvider !== "" && hasKeyForProvider(explicitProvider, env)) {
      return { provider: explicitProvider, model: explicit }
    }
    const provider = providerForModelName(explicit)
    if (provider === "deepseek") {
      return hasDeepSeekKey(env) ? { provider: "deepseek", model: explicit } : resolvePlan(env)
    }
    if (provider === "minimax") {
      return hasMiniMaxKey(env) ? { provider: "minimax", model: explicit } : resolvePlan(env)
    }
    // 未知别名沿用旧的 key 优先级：MiniMax 在前。
    if (hasMiniMaxKey(env)) return { provider: "minimax", model: explicit }
    if (hasDeepSeekKey(env)) return { provider: "deepseek", model: explicit }
  }
  return resolvePlan(env)
}

function resolveIntake(env: Readonly<NodeJS.ProcessEnv>): ResolvedModel | undefined {
  const explicitIntake = envTrim(env, "BUTLER_V5_MODEL_INTAKE")
  const planModel = envTrim(env, "BUTLER_V5_MODEL_PLAN")
  const model = explicitIntake || planModel || envTrim(env, "DEEPSEEK_MODEL") || "deepseek-flash"
  // 显式 provider 优先于模型名前缀；intake 缺省时沿用 plan 的 provider。
  const providerHint =
    envTrim(env, "BUTLER_V5_MODEL_INTAKE_PROVIDER") ||
    (explicitIntake === "" ? envTrim(env, "BUTLER_V5_MODEL_PLAN_PROVIDER") : "")
  if (providerHint !== "" && hasKeyForProvider(providerHint, env)) {
    return { provider: providerHint, model }
  }
  // 同 resolvePlan：模型名归属优先，避免 MiniMax 模型名被发到 DeepSeek 通道。
  const modelProvider = providerForModelName(model)
  if (modelProvider === "deepseek" && hasDeepSeekKey(env)) {
    return { provider: "deepseek", model }
  }
  if (modelProvider === "minimax" && hasMiniMaxKey(env)) {
    return { provider: "minimax", model }
  }
  if (hasDeepSeekKey(env)) {
    return { provider: "deepseek", model }
  }
  return resolvePlan(env)
}

/**
 * 按角色解析当前 provider + model（env 驱动；纯函数无副作用）。
 *
 * 显式 provider（`BUTLER_V5_MODEL_<ROLE>_PROVIDER`）优先于模型名前缀；
 * 否则模型名前缀（deepseek-* / minimax-* / abab*）优先决定 provider，其次才按
 * key 存在性回退，避免多 key 共存时把某家的模型名发给另一家（400）。
 *
 * - plan：Anthropic → 模型名归属（deepseek / minimax）→ DeepSeek（默认）→ MiniMax → DashScope。
 * - exec：显式名归属 → 未指定时跟随 plan（默认 DeepSeek）。
 * - intake：模型名归属 → DeepSeek → 回退 plan。
 *
 * 返回 `undefined` 表示无任何 provider 配置（调用方回退 stub/fixture）。
 */
export interface MiniMaxConnection {
  readonly apiKey: string
  readonly baseUrl: string
  readonly region: "cn" | "international"
}

/** Resolve MiniMax region and credentials as one unit. */
export function resolveMiniMaxConnection(env: Readonly<NodeJS.ProcessEnv>): MiniMaxConnection {
  const cnKey = envTrim(env, "MINIMAX_CN_API_KEY")
  const intlKey = envTrim(env, "MINIMAX_API_KEY")
  const explicit =
    envTrim(env, "MINIMAX_BASE_URL") || envTrim(env, "BUTLER_WECHAT_MINIMAX_API_HOST")
  const region: "cn" | "international" = /minimaxi\.com/i.test(explicit)
    ? "cn"
    : /minimax\.io/i.test(explicit)
      ? "international"
      : explicit
        ? "international"
        : cnKey && !intlKey
          ? "cn"
          : "international"
  const baseUrl =
    explicit || (region === "cn" ? "https://api.minimaxi.com" : "https://api.minimax.io")
  return {
    apiKey: region === "cn" ? cnKey || intlKey : intlKey || cnKey,
    baseUrl,
    region,
  }
}

export function resolveModelForRole(
  env: Readonly<NodeJS.ProcessEnv>,
  role: ModelRole = "plan",
): ResolvedModel | undefined {
  const fromConfig = resolveFromRuntime(env, role)
  if (fromConfig !== undefined) return fromConfig
  switch (role) {
    case "exec":
      return resolveExec(env)
    case "intake":
      return resolveIntake(env)
    case "plan":
    default:
      return resolvePlan(env)
  }
}
