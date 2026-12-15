/**
 * `wfxm model` 子命令的纯逻辑：角色模型查询与切换。
 *
 * 切换只改 `config.yaml` 的 `model.<role>`（必要时补 `providers.<id>` 声明），
 * 不碰微信与凭据；是否重启由命令层决定。
 */
import { findPreset } from "@butler/ports/core/model-presets.js"
import { normalizeConfig } from "./schema.js"
import type { ModelRef, WfxmConfig } from "./types.js"

/** 可通过命令切换的角色（与 config.model 的键一致）。 */
export const MODEL_ROLES = ["plan", "exec", "intake", "vision", "image"] as const

export type ModelRoleName = (typeof MODEL_ROLES)[number]

export function isModelRole(value: string): value is ModelRoleName {
  return (MODEL_ROLES as readonly string[]).includes(value)
}

/**
 * 解析 `<provider>/<model>`。
 *
 * 只按第一个 `/` 切分，OpenRouter 这类带斜杠的模型名（`meta-llama/llama-3`）也能用。
 */
export function parseModelRefInput(
  input: string,
): { readonly provider: string; readonly model: string } | undefined {
  const trimmed = input.trim()
  const index = trimmed.indexOf("/")
  if (index <= 0 || index === trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, index).trim(), model: trimmed.slice(index + 1).trim() }
}

export interface ApplyModelRefResult {
  readonly config: WfxmConfig
  /** 需要提示用户的点（自动补了 provider 声明等）。 */
  readonly warnings: readonly string[]
}

/** 某 provider 可用（已适配）的模型名；配置里声明过就以配置为准。 */
export function availableModels(config: WfxmConfig, providerId: string): readonly string[] {
  const declared = config.providers[providerId]?.models?.map((item) => item.id) ?? []
  if (declared.length > 0) return declared
  return findPreset(providerId)?.models.map((item) => item.id) ?? []
}

/**
 * 把一个角色的模型切到 `provider/model`。
 *
 * - provider 未在 `providers` 声明时：内置 provider 自动按预设补全；
 *   未知 provider 直接报错（需要用户自己给出 baseUrl）。
 * - 同一 provider 内换模型：默认要求模型在已适配列表里，写错会列出候选并拒绝；
 *   `forceModel` 可强制写入私有模型名。
 */
export function applyModelRef(
  config: WfxmConfig,
  role: ModelRoleName,
  ref: { readonly provider: string; readonly model: string },
  options: { readonly forceModel?: boolean } = {},
): ApplyModelRefResult {
  const warnings: string[] = []
  const raw = JSON.parse(JSON.stringify(config)) as Record<string, unknown>
  const providers = (raw["providers"] ?? {}) as Record<string, Record<string, unknown>>
  const declared = providers[ref.provider]
  if (declared === undefined) {
    const preset = findPreset(ref.provider)
    if (preset === undefined) {
      throw new Error(
        `未知 provider「${ref.provider}」：请先在 config.yaml 的 providers 下声明它的 api / baseUrl / models`,
      )
    }
    providers[ref.provider] = {
      api: preset.api,
      ...(preset.baseUrl === "" ? {} : { baseUrl: preset.baseUrl }),
      ...(preset.models.length === 0
        ? {}
        : {
            models: preset.models.map((item) => ({
              id: item.id,
              ...(item.input === undefined ? {} : { input: [...item.input] }),
            })),
          }),
    }
    warnings.push(`已按预设补上 provider「${ref.provider}」声明（api=${preset.api}）`)
  }
  const known = availableModels(config, ref.provider)
  if (known.length > 0 && !known.includes(ref.model) && options.forceModel !== true) {
    throw new Error(
      `「${ref.model}」不在 ${ref.provider} 的已适配列表：${known.join(", ")}\n` +
        "确认要用私有模型名时加 --force；或运行 wfxm model list <provider> 查看目录",
    )
  }
  if (known.length > 0 && !known.includes(ref.model)) {
    warnings.push(`「${ref.model}」不在目录，已按自定义模型名写入（--force）`)
  }
  raw["providers"] = providers
  const model = { ...((raw["model"] ?? {}) as Record<string, unknown>) }
  model[role] = { provider: ref.provider, model: ref.model } satisfies ModelRef
  raw["model"] = model
  const normalized = normalizeConfig(raw)
  for (const issue of normalized.issues) {
    if (issue.level === "error") warnings.push(`${issue.path}: ${issue.message}`)
  }
  return { config: normalized.config, warnings }
}

/** 当前各角色模型（用于 `model show`）。 */
export function describeModelRoles(
  config: WfxmConfig,
): readonly { readonly role: ModelRoleName; readonly ref?: ModelRef }[] {
  return MODEL_ROLES.map((role) => ({
    role,
    ...(config.model[role] === undefined ? {} : { ref: config.model[role] }),
  }))
}
