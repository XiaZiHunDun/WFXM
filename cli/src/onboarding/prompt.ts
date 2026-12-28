/**
 * `wfxm init` 交互向导（参考 pi / opencode / hermes 的做法）：
 * 微信 → 管家层（服务商/凭据/模型）→ 任务层 → 图片理解 → 图片生成 → 自检。
 *
 * 三个原则：
 * 1. 每个角色（管家/任务/视觉/图片）都能独立选择服务商，允许混搭。
 * 2. 选定服务商后先列目录里已适配的模型，用户可输序号，也可直接写模型名。
 * 3. 微信放在第一步：扫码可以立刻完成，模型允许跳过稍后编辑 config.yaml。
 *
 * 纯构建函数 `buildInitConfig` 与提示流程分离，便于单测。
 */
import {
  findPreset,
  modelNameSupportsImage,
  presetModelInput,
} from "@butler/ports/core/model-presets.js"
import type { ProviderModelSpec } from "@butler/ports/core/model-runtime.js"
import { normalizeConfig, type Credentials, type WfxmConfig } from "../config/index.js"

/** `wfxm init` 写入 config.runtime.env；裸进程未加载配置时仍为代码默认 0。 */
export const PERSONAL_INIT_DURABLE_MEMORY = "1"
export const PERSONAL_INIT_MEMORY_LLM_INTAKE = "1"

export function applyPersonalInitRuntimeDefaults(
  config: WfxmConfig,
  env: NodeJS.ProcessEnv,
): WfxmConfig {
  const nextEnv = { ...config.runtime.env }
  let changed = false
  const ensureDefault = (key: string, value: string): void => {
    const fromEnv = (env[key] ?? "").trim()
    const fromConfig = (nextEnv[key] ?? "").trim()
    if (fromEnv !== "" || fromConfig !== "") return
    nextEnv[key] = value
    changed = true
  }
  ensureDefault("BUTLER_V5_DURABLE_MEMORY", PERSONAL_INIT_DURABLE_MEMORY)
  ensureDefault("BUTLER_V5_MEMORY_LLM_INTAKE", PERSONAL_INIT_MEMORY_LLM_INTAKE)
  if (!changed) return config
  return {
    ...config,
    runtime: {
      env: nextEnv,
    },
  }
}
import { ask, askHidden } from "./prompt-io.js"
import { scanWechatQr } from "./wechat-qr.js"

export interface WizardIo {
  readonly ask: (question: string) => Promise<string>
  readonly askHidden: (question: string) => Promise<string>
  readonly print: (line: string) => void
}

/** 一个角色选定的服务商 + 模型。 */
export interface RoleSelection {
  readonly providerId: string
  readonly model: string
}

/** 向导里用到的一个服务商（同 id 只保留一份，凭据合并）。 */
export interface ProviderSelection {
  readonly id: string
  readonly apiKey?: string
  readonly baseUrl?: string
}

export interface InitSelection {
  readonly providers: readonly ProviderSelection[]
  readonly plan?: RoleSelection
  readonly exec?: RoleSelection
  readonly vision?: RoleSelection
  readonly image?: RoleSelection
  readonly enableWechat: boolean
  readonly wechatToken?: string
  readonly wechatOwnerId?: string
}

export interface InitBase {
  readonly dataDir: string
  readonly port: number
  readonly wsPort: number
  readonly inboundSecret: string
}

/** 扫码结果：成功带 token/账号/主人 ID，失败带原因。 */
export interface WechatScanOutcome {
  readonly ok: boolean
  readonly token?: string
  readonly accountId?: string
  readonly ownerId?: string
  readonly reason?: string
}

export interface WizardHooks {
  /** 真正执行二维码登录；不注入时按「当前环境不能扫码」处理。 */
  readonly scanWechat?: () => Promise<WechatScanOutcome>
}

/** 向导展示顺序：把常用的放前面，其余仍可通过「其他兼容网关」接入。 */
export const WIZARD_PROVIDERS: readonly string[] = [
  "deepseek",
  "minimax",
  "minimax-intl",
  "anthropic",
  "openai",
  "dashscope",
  "moonshot",
  "zhipu",
  "google",
  "xai",
  "groq",
  "openrouter",
  "siliconflow",
  "ollama",
]

const SKIP_MODEL_CHOICE = "0"

interface ProviderDraft {
  readonly id: string
  apiKey?: string
  baseUrl?: string
  keyAsked?: boolean
}

function providerLabel(id: string): string {
  const preset = findPreset(id)
  return preset === undefined ? id : `${preset.label}（${id}）`
}

function modelChoices(
  providerId: string,
  options: { imageOnly?: boolean } = {},
): readonly ProviderModelSpec[] {
  const preset = findPreset(providerId)
  if (preset === undefined) return []
  if (options.imageOnly === true) return preset.models.filter((m) => m.input?.includes("image"))
  return preset.models
}

function imageGenerationChoices(providerId: string): readonly string[] {
  return findPreset(providerId)?.imageModels ?? []
}

function modelTag(spec: ProviderModelSpec): string {
  return spec.input?.includes("image") === true ? "（支持图片）" : ""
}

/** 把「序号 / 模型名 / 空」解析成模型 id。 */
function resolveModelAnswer(
  answer: string,
  choices: readonly { readonly id: string }[],
  fallback: string,
): string {
  const value = answer.trim()
  if (value === "") return fallback
  const index = Number(value)
  if (/^\d+$/.test(value) && Number.isInteger(index) && choices[index - 1] !== undefined) {
    return choices[index - 1]!.id
  }
  return value
}

async function askWechat(
  io: WizardIo,
  hooks: WizardHooks,
): Promise<{
  enableWechat: boolean
  wechatToken?: string
  wechatOwnerId?: string
}> {
  io.print("[1/5] 微信 iLink")
  io.print("  1) 暂不启用")
  io.print("  2) 扫码登录（推荐，选完立刻出二维码）")
  io.print("  3) 填入已有 token")
  const choice = ((await io.ask("  选择 [1-3，默认 2]：")) || "2").trim()
  if (choice === "3") {
    const token = (await io.askHidden("  WECHAT token（输入不回显，回车跳过）：")).trim()
    if (token === "") {
      io.print("  未输入 token，暂不启用微信。")
      return { enableWechat: false }
    }
    io.print("  主人微信 ID 用于 allowlist：不填则所有私聊消息都会被拒绝。")
    const ownerId = (await io.ask("  主人微信 ID（回车跳过，稍后可编辑 config.yaml）：")).trim()
    return {
      enableWechat: true,
      wechatToken: token,
      ...(ownerId === "" ? {} : { wechatOwnerId: ownerId }),
    }
  }
  if (choice === "2") {
    if (hooks.scanWechat === undefined) {
      io.print("  当前环境无法扫码：可重新运行并选 3 填入 token，或安装后运行 butler setup。")
      return { enableWechat: false }
    }
    io.print("  请使用微信扫描下面的二维码完成登录…")
    const scan = await hooks.scanWechat()
    if (!scan.ok) {
      io.print(`  微信扫码未完成（${scan.reason ?? "未知原因"}），本次先不启用微信。`)
      return { enableWechat: false }
    }
    io.print(`  微信登录成功${(scan.accountId ?? "") === "" ? "" : `（账号 ${scan.accountId}）`}`)
    const scannedOwner = (scan.ownerId ?? "").trim()
    if (scannedOwner !== "") {
      // iLink 扫码结果已带主人 id，直接用它做 allowlist，不再追问。
      io.print(`  主人微信 ID（allowlist 放行）：${scannedOwner}`)
      return {
        enableWechat: true,
        ...((scan.token ?? "") === "" ? {} : { wechatToken: scan.token }),
        wechatOwnerId: scannedOwner,
      }
    }
    io.print("  主人微信 ID 用于 allowlist：不填则所有私聊消息都会被拒绝。")
    const owner = (await io.ask("  主人微信 ID（回车跳过，稍后可编辑 config.yaml）：")).trim()
    if (owner === "") {
      io.print(
        "  未填主人微信 ID：微信会拒绝所有私聊消息，稍后可在 config.yaml 的 wechat.ownerId 补上。",
      )
    }
    return {
      enableWechat: true,
      ...((scan.token ?? "") === "" ? {} : { wechatToken: scan.token }),
      ...(owner === "" ? {} : { wechatOwnerId: owner }),
    }
  }
  return { enableWechat: false }
}

async function askProvider(
  io: WizardIo,
  question: string,
  options: { allowSkip?: boolean; defaultId?: string } = {},
): Promise<string> {
  io.print(question)
  WIZARD_PROVIDERS.forEach((id, index) => {
    io.print(`  ${index + 1}) ${providerLabel(id)}`)
  })
  io.print(`  ${WIZARD_PROVIDERS.length + 1}) 其他 OpenAI 兼容网关`)
  if (options.allowSkip === true)
    io.print(`  ${SKIP_MODEL_CHOICE}) 跳过模型配置（稍后编辑 config.yaml）`)
  const fallbackIndex =
    options.defaultId === undefined
      ? "1"
      : String(Math.max(1, WIZARD_PROVIDERS.indexOf(options.defaultId) + 1))
  const answer = ((await io.ask(`  选择 [默认 ${fallbackIndex}]：`)) || fallbackIndex).trim()
  if (options.allowSkip === true && answer === SKIP_MODEL_CHOICE) return ""
  const index = Number(answer) - 1
  if (WIZARD_PROVIDERS[index] !== undefined) return WIZARD_PROVIDERS[index]!
  if (index === WIZARD_PROVIDERS.length) {
    return (
      (await io.ask("  自定义 provider id（如 company-gateway，回车用 gateway）：")).trim() ||
      "gateway"
    )
  }
  return options.defaultId ?? WIZARD_PROVIDERS[0]!
}

async function ensureProvider(
  io: WizardIo,
  drafts: Map<string, ProviderDraft>,
  providerId: string,
): Promise<void> {
  const existing = drafts.get(providerId)
  if (existing?.keyAsked === true) return
  const preset = findPreset(providerId)
  if (preset?.keyless === true) {
    drafts.set(providerId, { ...existing, id: providerId, keyAsked: true })
    return
  }
  const baseUrl =
    preset === undefined
      ? (await io.ask("  兼容端点 baseUrl（如 https://gw.example.com/v1）：")).trim()
      : ""
  const apiKey = (
    await io.askHidden("  API key（输入不回显，可留空稍后写入 credentials.yaml）：")
  ).trim()
  drafts.set(providerId, {
    id: providerId,
    ...(apiKey === "" ? {} : { apiKey }),
    ...(baseUrl === "" ? {} : { baseUrl }),
    keyAsked: true,
  })
}

async function askModel(
  io: WizardIo,
  providerId: string,
  options: { imageOnly?: boolean; defaultModel?: string } = {},
): Promise<string> {
  const choices = modelChoices(providerId, options)
  const fallback =
    options.defaultModel ?? choices[0]?.id ?? (options.imageOnly === true ? "" : "gpt-4o-mini")
  if (choices.length === 0) {
    return (
      (await io.ask(`  模型名${fallback === "" ? "" : ` [默认 ${fallback}]`}：`)).trim() || fallback
    )
  }
  io.print("  已适配的模型：")
  choices.forEach((spec, index) => {
    io.print(`    ${index + 1}) ${spec.id}${modelTag(spec)}`)
  })
  const tip = options.imageOnly === true ? "（只列出可读图模型）" : ""
  const answer = await io.ask(`  选择序号或输入模型名${tip} [默认 ${fallback}]：`)
  const resolved = resolveModelAnswer(answer, choices, fallback)
  if (!choices.some((item) => item.id === resolved)) {
    io.print(`  「${resolved}」不在已适配列表，将按自定义模型名写入。`)
  }
  return resolved
}

async function askImageModel(io: WizardIo, providerId: string): Promise<string> {
  const choices = imageGenerationChoices(providerId)
  const fallback = choices[0] ?? "gpt-image-1"
  if (choices.length === 0) {
    return (await io.ask(`  图片生成模型 [默认 ${fallback}]：`)).trim() || fallback
  }
  io.print("  已适配的图片生成模型：")
  choices.forEach((id, index) => {
    io.print(`    ${index + 1}) ${id}`)
  })
  const answer = await io.ask(`  选择序号或输入模型名 [默认 ${fallback}]：`)
  const resolved = resolveModelAnswer(
    answer,
    choices.map((id) => ({ id })),
    fallback,
  )
  if (!choices.includes(resolved)) {
    io.print(`  「${resolved}」不在已适配列表，将按自定义模型名写入。`)
  }
  return resolved
}

async function askVision(
  io: WizardIo,
  drafts: Map<string, ProviderDraft>,
  plan: RoleSelection | undefined,
): Promise<RoleSelection | undefined> {
  if (plan === undefined) return undefined
  io.print("[4/5] 图片理解（视觉输入）")
  io.print("  1) 不启用")
  io.print(`  2) 复用管家模型（${plan.providerId}/${plan.model}）`)
  io.print("  3) 指定视觉模型")
  const choice = ((await io.ask("  选择 [1-3，默认 1]：")) || "1").trim()
  if (choice === "1") return undefined
  if (choice === "2") {
    if (modelNameSupportsImage(plan.model) === false) {
      io.print(`  ${plan.model} 通常不支持图片输入，请选择 3 指定可读图的模型。`)
      return await askVisionExplicit(io, drafts, plan)
    }
    return plan
  }
  return await askVisionExplicit(io, drafts, plan)
}

async function askVisionExplicit(
  io: WizardIo,
  drafts: Map<string, ProviderDraft>,
  plan: RoleSelection,
): Promise<RoleSelection | undefined> {
  const providerId = await askProvider(io, "  视觉模型服务商：", { defaultId: plan.providerId })
  await ensureProvider(io, drafts, providerId)
  const model = await askModel(io, providerId, { imageOnly: true })
  if (model === "") {
    io.print("  没有可用的视觉模型，已关闭图片理解。")
    return undefined
  }
  return { providerId, model }
}

async function askImage(
  io: WizardIo,
  drafts: Map<string, ProviderDraft>,
  fallbackProviderId: string | undefined,
): Promise<RoleSelection | undefined> {
  io.print("[5/5] 图片生成")
  io.print("  1) 不启用")
  io.print("  2) 选择服务商与模型")
  const choice = ((await io.ask("  选择 [1-2，默认 1]：")) || "1").trim()
  if (choice !== "2") return undefined
  const providerId = await askProvider(io, "  图片生成服务商：", {
    ...(fallbackProviderId === undefined ? {} : { defaultId: fallbackProviderId }),
  })
  await ensureProvider(io, drafts, providerId)
  const model = await askImageModel(io, providerId)
  return { providerId, model }
}

export async function promptInitSelection(): Promise<InitSelection> {
  const io: WizardIo = {
    ask,
    askHidden,
    print: (line) => process.stdout.write(`${line}\n`),
  }
  return collectInitSelection(io, {
    scanWechat: async () => {
      const scan = await scanWechatQr()
      return scan.ok
        ? {
            ok: true,
            token: scan.token,
            accountId: scan.accountId,
            ownerId: scan.ownerId,
          }
        : { ok: false, reason: scan.reason }
    },
  })
}

/** 可注入 IO / 扫码实现的向导主体（测试使用）。 */
export async function collectInitSelection(
  io: WizardIo,
  hooks: WizardHooks = {},
): Promise<InitSelection> {
  io.print("欢迎使用 WFXM 配置向导。每一步回车即采用默认值，模型部分可跳过稍后补。")
  io.print("")

  const wechat = await askWechat(io, hooks)
  io.print("")

  const drafts = new Map<string, ProviderDraft>()
  const planProvider = await askProvider(io, "[2/5] 管家层（plan）服务商：", { allowSkip: true })
  if (planProvider === "") {
    io.print("  已跳过模型配置：安装完成后编辑 config.yaml 的 providers / model 即可。")
    return { ...wechat, providers: [] }
  }
  await ensureProvider(io, drafts, planProvider)
  const plan: RoleSelection = {
    providerId: planProvider,
    model: await askModel(io, planProvider),
  }

  io.print("")
  io.print("[3/5] 任务层（exec）模型")
  io.print(`  1) 跟随管家层（${plan.providerId}/${plan.model}）`)
  io.print("  2) 选择其他服务商/模型")
  const execChoice = ((await io.ask("  选择 [1-2，默认 1]：")) || "1").trim()
  let exec: RoleSelection = plan
  if (execChoice === "2") {
    const execProvider = await askProvider(io, "  任务层服务商：", { defaultId: plan.providerId })
    await ensureProvider(io, drafts, execProvider)
    exec = { providerId: execProvider, model: await askModel(io, execProvider) }
  }

  io.print("")
  const vision = await askVision(io, drafts, plan)
  io.print("")
  const image = await askImage(io, drafts, vision?.providerId ?? plan.providerId)

  return {
    ...wechat,
    providers: [...drafts.values()].map((draft) => ({
      id: draft.id,
      ...(draft.apiKey === undefined ? {} : { apiKey: draft.apiKey }),
      ...(draft.baseUrl === undefined ? {} : { baseUrl: draft.baseUrl }),
    })),
    plan,
    exec,
    ...(vision === undefined ? {} : { vision }),
    ...(image === undefined ? {} : { image }),
  }
}

function uniqueModels(
  providerId: string,
  roles: readonly RoleSelection[],
): readonly ProviderModelSpec[] {
  const ids = [...new Set(roles.filter((r) => r.providerId === providerId).map((r) => r.model))]
  return ids.map((id) => {
    const input = presetModelInput(providerId, id)
    if (input !== undefined) return { id, input }
    const inferred = modelNameSupportsImage(id)
    return inferred === true ? { id, input: ["text", "image"] as const } : { id }
  })
}

/** 由向导答案构造 config + credentials（纯函数）。 */
export function buildInitConfig(
  selection: InitSelection,
  base: InitBase,
): { readonly config: WfxmConfig; readonly credentials: Credentials } {
  const roles = [selection.plan, selection.exec, selection.vision, selection.image].filter(
    (role): role is RoleSelection => role !== undefined,
  )
  const providers: Record<string, Record<string, unknown>> = {}
  for (const use of selection.providers) {
    const preset = findPreset(use.id)
    const baseUrl = (use.baseUrl ?? "").trim() || preset?.baseUrl
    const models =
      preset !== undefined && preset.models.length > 0
        ? preset.models.map((model) => ({
            id: model.id,
            ...(model.input === undefined ? {} : { input: [...model.input] }),
          }))
        : uniqueModels(use.id, roles)
    providers[use.id] = {
      api: preset?.api ?? "openai",
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(models.length === 0 ? {} : { models }),
    }
  }

  const toRef = (
    role: RoleSelection | undefined,
  ): { provider: string; model: string } | undefined =>
    role === undefined ? undefined : { provider: role.providerId, model: role.model }
  const planRef = toRef(selection.plan)
  const execRef = toRef(selection.exec)
  const visionRef = toRef(selection.vision)
  const imageRef = toRef(selection.image)

  const raw = {
    version: 1,
    server: {
      host: "127.0.0.1",
      port: base.port,
      wsHost: "127.0.0.1",
      wsPort: base.wsPort,
      dataDir: base.dataDir,
      database: "pglite",
    },
    providers,
    model: {
      ...(planRef === undefined ? {} : { plan: planRef }),
      ...(execRef === undefined ? {} : { exec: execRef }),
      ...(visionRef === undefined ? {} : { vision: visionRef }),
      ...(imageRef === undefined ? {} : { image: imageRef }),
      planVisionInput: "auto",
    },
    wechat: {
      enabled: selection.enableWechat,
      token: selection.wechatToken,
      baseUrl: "https://ilinkai.weixin.qq.com",
      dmPolicy: "allowlist",
      groupPolicy: "disabled",
      ownerId: selection.wechatOwnerId,
      allowedUsers: [],
    },
    paths: {},
    runtime: {
      env: {
        BUTLER_V5_DURABLE_MEMORY: PERSONAL_INIT_DURABLE_MEMORY,
        BUTLER_V5_MEMORY_LLM_INTAKE: PERSONAL_INIT_MEMORY_LLM_INTAKE,
      },
    },
  }
  const normalized = normalizeConfig(raw)

  const credentialsProviders: Record<string, { apiKey: string }> = {}
  for (const use of selection.providers) {
    if (use.apiKey !== undefined && use.apiKey.trim() !== "") {
      credentialsProviders[use.id] = { apiKey: use.apiKey.trim() }
    }
  }
  const credentials: Credentials = {
    providers: credentialsProviders,
    ...(selection.wechatToken === undefined || selection.wechatToken.trim() === ""
      ? {}
      : { wechat: { token: selection.wechatToken.trim() } }),
    server: { inboundSecret: base.inboundSecret },
  }
  return { config: normalized.config, credentials }
}
