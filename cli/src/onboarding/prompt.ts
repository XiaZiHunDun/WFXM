/**
 * `wfxm init` 交互向导（参考 pi / opencode / hermes 的做法）：
 * 服务商 → 凭据 → 管家模型 → 任务层模型 → 图片能力 → 微信 → 自检。
 *
 * 只问「必须由人决定」的几项，其余写默认值；凭据单独写入 credentials.yaml。
 * 纯构建函数 `buildInitConfig` 与提示流程分离，便于单测。
 */
import { findPreset, modelNameSupportsImage } from "@butler/ports/core/model-presets.js"
import type { ProviderModelSpec } from "@butler/ports/core/model-runtime.js"
import { normalizeConfig, type Credentials, type WfxmConfig } from "../config/index.js"
import { ask, askHidden } from "./prompt-io.js"

export interface WizardIo {
  readonly ask: (question: string) => Promise<string>
  readonly askHidden: (question: string) => Promise<string>
  readonly print: (line: string) => void
}

export type VisionMode = "off" | "reuse-plan" | "explicit"

export interface InitSelection {
  readonly providerId: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly planModel: string
  readonly execModel?: string
  readonly visionMode: VisionMode
  readonly visionModel?: string
  /** 空表示不启用图片生成。 */
  readonly imageModel?: string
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

/** 向导里展示的常用服务商（其余可通过「其他兼容网关」接入）。 */
export const WIZARD_PROVIDERS: readonly string[] = ["deepseek", "minimax", "anthropic", "openai"]

function providerModels(providerId: string, planModel: string): readonly ProviderModelSpec[] {
  const preset = findPreset(providerId)
  if (preset !== undefined && preset.models.length > 0) return preset.models
  return [
    {
      id: planModel,
      input: modelNameSupportsImage(planModel) === true ? ["text", "image"] : ["text"],
    },
  ]
}

/** 由向导答案构造 config + credentials（纯函数）。 */
export function buildInitConfig(
  selection: InitSelection,
  base: InitBase,
): { readonly config: WfxmConfig; readonly credentials: Credentials } {
  const preset = findPreset(selection.providerId)
  const providerId = selection.providerId.trim()
  const baseUrl = (selection.baseUrl ?? "").trim() || preset?.baseUrl
  const plan = { provider: providerId, model: selection.planModel.trim() }
  const execModel = (selection.execModel ?? "").trim()
  const exec = execModel === "" ? plan : { provider: providerId, model: execModel }
  const vision =
    selection.visionMode === "off"
      ? undefined
      : selection.visionMode === "reuse-plan"
        ? plan
        : { provider: providerId, model: (selection.visionModel ?? "").trim() || plan.model }
  const imageModel = (selection.imageModel ?? "").trim()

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
    providers: {
      [providerId]: {
        ...(preset === undefined ? { api: "openai" } : { api: preset.api }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        models: providerModels(providerId, plan.model).map((model) =>
          model.input === undefined ? { id: model.id } : { id: model.id, input: [...model.input] },
        ),
      },
    },
    model: {
      plan,
      exec,
      ...(vision === undefined ? {} : { vision }),
      ...(imageModel === "" ? {} : { image: { provider: providerId, model: imageModel } }),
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
  }
  const normalized = normalizeConfig(raw)

  const apiKey = (selection.apiKey ?? "").trim()
  const credentials: Credentials = {
    providers: apiKey === "" ? {} : { [providerId]: { apiKey } },
    ...(selection.wechatToken === undefined || selection.wechatToken.trim() === ""
      ? {}
      : { wechat: { token: selection.wechatToken.trim() } }),
    server: { inboundSecret: base.inboundSecret },
  }
  return { config: normalized.config, credentials }
}

function labelledProviders(): string[] {
  return WIZARD_PROVIDERS.map((id) => {
    const preset = findPreset(id)
    return preset === undefined ? id : `${preset.label}（${id}）`
  })
}

async function askChoice(io: WizardIo, question: string, fallback: string): Promise<string> {
  const answer = (await io.ask(question)) || fallback
  return answer.trim() || fallback
}

export async function promptInitSelection(): Promise<InitSelection> {
  const io: WizardIo = {
    ask,
    askHidden,
    print: (line) => process.stdout.write(`${line}\n`),
  }
  return collectInitSelection(io)
}

/** 可注入 IO 的向导主体（测试使用）。 */
export async function collectInitSelection(io: WizardIo): Promise<InitSelection> {
  const providers = WIZARD_PROVIDERS
  io.print("欢迎使用 WFXM 配置向导。每一步回车即采用默认值。")
  io.print("")
  io.print("[1/6] 模型服务商")
  labelledProviders().forEach((label, index) => {
    io.print(`  ${index + 1}) ${label}`)
  })
  io.print(`  ${providers.length + 1}) 其他 OpenAI 兼容网关`)
  const choice = await askChoice(io, `  选择 [1-${providers.length + 1}，默认 1]：`, "1")
  const index = Number(choice) - 1
  let providerId = providers[index] ?? "deepseek"
  let baseUrl = ""
  if (index === providers.length) {
    providerId =
      (await io.ask("  自定义 provider id（如 company-gateway，回车用 gateway）：")).trim() ||
      "gateway"
    baseUrl = (await io.ask("  兼容端点 baseUrl（如 https://gw.example.com/v1）：")).trim()
  }

  io.print("")
  io.print("[2/6] API Key")
  const apiKey = await io.askHidden("  API key（输入不回显，可留空稍后写入 credentials.yaml）：")

  const preset = findPreset(providerId)
  const defaultModel = preset?.models[0]?.id ?? "gpt-4o-mini"
  io.print("")
  io.print("[3/6] 管家模型")
  const planModel = (await io.ask(`  模型名 [默认 ${defaultModel}]：`)).trim() || defaultModel

  io.print("")
  io.print("[4/6] 任务层模型")
  const execModel = (await io.ask("  模型名（回车跟随管家模型）：")).trim()

  io.print("")
  io.print("[5/6] 图片能力")
  io.print("  1) 不启用")
  io.print("  2) 图片理解（复用管家模型）")
  io.print("  3) 图片理解 + 图片生成")
  const mediaChoice = await askChoice(io, "  选择 [1-3，默认 1]：", "1")
  let visionMode: VisionMode = "off"
  let visionModel: string | undefined
  let imageModel: string | undefined
  if (mediaChoice === "2" || mediaChoice === "3") {
    visionMode = "reuse-plan"
    if (modelNameSupportsImage(planModel) !== true) {
      const explicit = (await io.ask("  管家模型不会读图；视觉模型名（回车关闭图片理解）：")).trim()
      if (explicit !== "") {
        visionMode = "explicit"
        visionModel = explicit
      } else {
        visionMode = "off"
        io.print("  未提供可读图的视觉模型，已关闭图片理解。")
      }
    }
  }
  if (mediaChoice === "3") {
    const defaultImage = preset?.imageModels?.[0] ?? "gpt-image-1"
    imageModel = (await io.ask(`  图片生成模型 [默认 ${defaultImage}]：`)).trim() || defaultImage
  }

  io.print("")
  io.print("[6/6] 微信 iLink")
  io.print("  1) 暂不启用")
  io.print("  2) 稍后扫码（安装后运行 wfxm setup）")
  io.print("  3) 填入已有 token")
  const wechatChoice = await askChoice(io, "  选择 [1-3，默认 1]：", "1")
  let enableWechat = false
  let wechatToken: string | undefined
  let wechatOwnerId: string | undefined
  if (wechatChoice === "2") {
    enableWechat = true
    io.print("  已启用；安装完成后运行 wfxm setup 扫码写入 token。")
  } else if (wechatChoice === "3") {
    const token = (await io.askHidden("  WECHAT token（输入不回显）：")).trim()
    if (token !== "") {
      enableWechat = true
      wechatToken = token
      wechatOwnerId = (await io.ask("  主人微信 ID（allowlist 必填）：")).trim() || undefined
    }
  }

  return {
    providerId,
    ...(baseUrl === "" ? {} : { baseUrl }),
    ...(apiKey === "" ? {} : { apiKey }),
    planModel,
    ...(execModel === "" ? {} : { execModel }),
    visionMode,
    ...(visionModel === undefined ? {} : { visionModel }),
    ...(imageModel === undefined ? {} : { imageModel }),
    enableWechat,
    ...(wechatToken === undefined ? {} : { wechatToken }),
    ...(wechatOwnerId === undefined ? {} : { wechatOwnerId }),
  }
}
