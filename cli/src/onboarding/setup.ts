/**
 * `butler setup`：把首次配置拆成四组必要操作。
 *
 *   1. 微信：保持 / 扫码 / 填入已有 token / 关闭
 *   2. 管家模型（plan）
 *   3. 任务层模型（exec，默认复用管家模型）
 *   4. 图片能力：关闭 / 图片理解 / 理解 + 生成
 *
 * 已有 env 作为默认值，回车即保留；重复运行只需改变化的项。
 * 纯映射函数与提示流程分离，便于单元测试。
 */
import type { ModelProviderId } from "./config-groups.js"
import { ask, askHidden } from "./prompt-io.js"

export interface SetupIo {
  readonly ask: (question: string) => Promise<string>
  readonly askHidden: (question: string) => Promise<string>
  readonly print: (line: string) => void
}

export function createSetupIo(): SetupIo {
  return {
    ask,
    askHidden,
    print: (line) => process.stdout.write(`${line}\n`),
  }
}

export type SetupWechatMode = "keep" | "off" | "qr" | "token"
export type SetupMediaMode = "keep" | "off" | "vision" | "generation"

export interface SetupAnswers {
  readonly wechatMode: SetupWechatMode
  readonly wechatToken: string
  readonly wechatOwner: string
  readonly managerProvider: ModelProviderId | "keep"
  readonly managerApiKey: string
  /** 空串保留；"-" 表示跟随管家模型；否则为模型名。 */
  readonly execInput: string
  readonly mediaMode: SetupMediaMode
  readonly visionProvider: "minimax" | "deepseek"
  /** 图片理解的 key（仅当所选 provider 还没有 key 时录入）。 */
  readonly visionKey: string
  /** 图片生成用的 MiniMax key（仅当还没有 MiniMax key 时录入）。 */
  readonly minimaxKey: string
}

const PROVIDER_CHOICES: Readonly<Record<string, ModelProviderId>> = {
  "1": "deepseek",
  "2": "minimax-cn",
  "3": "minimax-intl",
  "4": "anthropic",
}

export const PROVIDER_LABEL: Readonly<Record<ModelProviderId, string>> = {
  deepseek: "DeepSeek",
  "minimax-cn": "MiniMax 国内",
  "minimax-intl": "MiniMax 国际",
  anthropic: "Anthropic",
}

export const PROVIDER_KEY: Readonly<Record<ModelProviderId, string>> = {
  deepseek: "DEEPSEEK_API_KEY",
  "minimax-cn": "MINIMAX_CN_API_KEY",
  "minimax-intl": "MINIMAX_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
}

export const DEFAULT_PLAN_MODEL: Readonly<Record<ModelProviderId, string>> = {
  deepseek: "deepseek-flash",
  "minimax-cn": "MiniMax-M3.1-Flash",
  "minimax-intl": "MiniMax-M3.1-Flash",
  anthropic: "claude-sonnet-4-20250514",
}

function envTrim(value: string | undefined): string {
  return (value ?? "").trim()
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(envTrim(value).toLowerCase())
}

export function detectManagerProvider(
  current: Readonly<Record<string, string>>,
): ModelProviderId | undefined {
  if (envTrim(current["ANTHROPIC_API_KEY"]) !== "") return "anthropic"
  const plan = envTrim(current["BUTLER_V5_MODEL_PLAN"]).toLowerCase()
  if (plan.startsWith("minimax") || plan.startsWith("abab")) {
    return envTrim(current["MINIMAX_CN_API_KEY"]) !== "" ? "minimax-cn" : "minimax-intl"
  }
  if (plan.startsWith("deepseek")) return "deepseek"
  if (envTrim(current["DEEPSEEK_API_KEY"]) !== "") return "deepseek"
  if (envTrim(current["MINIMAX_CN_API_KEY"]) !== "") return "minimax-cn"
  if (envTrim(current["MINIMAX_API_KEY"]) !== "") return "minimax-intl"
  return undefined
}

function currentMinimaxKey(current: Readonly<Record<string, string>>): string {
  return envTrim(current["MINIMAX_CN_API_KEY"]) || envTrim(current["MINIMAX_API_KEY"])
}

function minimaxKeyName(current: Readonly<Record<string, string>>): string {
  return envTrim(current["MINIMAX_API_KEY"]) !== "" && envTrim(current["MINIMAX_CN_API_KEY"]) === ""
    ? "MINIMAX_API_KEY"
    : "MINIMAX_CN_API_KEY"
}

export async function collectSetupAnswers(
  io: SetupIo,
  current: Readonly<Record<string, string>>,
): Promise<SetupAnswers> {
  io.print("配置向导：每一步回车都可以保留当前值。")

  // ── 1. 微信 ─────────────────────────────────────────
  const wechatEnabled = truthy(current["BUTLER_V5_ILINK_ENABLED"])
  const hasToken = envTrim(current["WECHAT_TOKEN"]) !== ""
  io.print("")
  io.print("[1/4] 微信")
  io.print(
    `  当前：${wechatEnabled ? (hasToken ? "已启用，已保存 token" : "已启用，但缺少 token") : "未启用"}`,
  )
  io.print("  1) 保持现状")
  io.print("  2) 扫码登录（首次配置推荐）")
  io.print("  3) 填入已有 token（升级 / 迁移）")
  io.print("  4) 关闭微信")
  const wechatChoice = (await io.ask("  选择 [1-4，默认 1]：")) || "1"
  let wechatMode: SetupWechatMode = "keep"
  let wechatToken = ""
  let wechatOwner = ""
  if (wechatChoice === "2") {
    wechatMode = "qr"
  } else if (wechatChoice === "3") {
    wechatToken = await io.askHidden("  WECHAT_TOKEN（输入不回显，回车跳过）：")
    if (wechatToken === "") {
      io.print("  未输入 token，保持现状。")
    } else {
      wechatMode = "token"
      wechatOwner = (
        await io.ask(
          `  主人微信 ID（回车保留${envTrim(current["BUTLER_OWNER_WECHAT_ID"]) === "" ? "，当前未设置" : ""}）：`,
        )
      ).trim()
    }
  } else if (wechatChoice === "4") {
    wechatMode = "off"
  }

  // ── 2. 管家模型 ─────────────────────────────────────
  const currentProvider = detectManagerProvider(current)
  const currentKeyName = currentProvider === undefined ? "" : PROVIDER_KEY[currentProvider]
  const hasManagerKey = currentKeyName !== "" && envTrim(current[currentKeyName]) !== ""
  const currentPlan = envTrim(current["BUTLER_V5_MODEL_PLAN"])
  io.print("")
  io.print("[2/4] 管家模型")
  io.print(
    `  当前：${
      currentProvider === undefined
        ? "未配置"
        : `${PROVIDER_LABEL[currentProvider]}，模型 ${currentPlan || "默认"}${hasManagerKey ? "" : "（缺少 API key）"}`
    }`,
  )
  io.print("  1) DeepSeek  2) MiniMax 国内  3) MiniMax 国际  4) Anthropic；回车保持当前")
  const providerDefault = hasManagerKey ? "" : "1"
  const providerChoice =
    (await io.ask(`  选择 [1-4，默认 ${providerDefault || "保持"}]: `)) || providerDefault
  const managerProvider = PROVIDER_CHOICES[providerChoice] ?? "keep"
  let managerApiKey = ""
  if (managerProvider !== "keep") {
    if (managerProvider !== currentProvider) {
      io.print("  切换 provider 会清空其他 provider 的模型 key，图片能力可在第 4 步重新配置。")
    }
    const existing = envTrim(current[PROVIDER_KEY[managerProvider]])
    io.print(existing === "" ? "  需要该 provider 的 API key。" : "  已有 key，回车可保留。")
    managerApiKey = await io.askHidden("  API key（输入不回显）：")
  } else if (!hasManagerKey) {
    managerApiKey = await io.askHidden("  API key（输入不回显，可留空稍后配置）：")
  }

  // ── 3. 任务层模型 ───────────────────────────────────
  const finalManager = managerProvider === "keep" ? currentProvider : managerProvider
  const finalPlan =
    (managerProvider === "keep"
      ? currentPlan
      : DEFAULT_PLAN_MODEL[managerProvider as ModelProviderId]) ||
    (finalManager === undefined ? "" : DEFAULT_PLAN_MODEL[finalManager])
  io.print("")
  io.print("[3/4] 任务层模型")
  const currentExec = envTrim(current["BUTLER_V5_MODEL_EXEC"])
  const keepLabel = currentExec || "未单独配置（复用管家模型）"
  io.print(
    managerProvider !== "keep" && finalPlan !== "" && finalPlan !== currentExec
      ? `  当前：${keepLabel}；回车将改为 ${finalPlan}`
      : `  当前：${keepLabel}`,
  )
  io.print(
    `  回车保留；输入 - 跟随管家模型${finalPlan === "" ? "" : `（${finalPlan}）`}；或直接输入模型名`,
  )
  const execInput = (await io.ask("  任务层模型： ")).trim()

  // ── 4. 图片能力 ─────────────────────────────────────
  const explicitVision = envTrim(current["BUTLER_V5_VISION_PROVIDER"]).toLowerCase()
  const hasMinimax = currentMinimaxKey(current) !== ""
  const hasDeepseek = envTrim(current["DEEPSEEK_API_KEY"]) !== ""
  const detectedVision =
    explicitVision === "minimax" || explicitVision === "deepseek"
      ? explicitVision
      : hasMinimax
        ? "minimax"
        : hasDeepseek
          ? "deepseek"
          : ""
  const imageOn =
    envTrim(current["MINIMAX_IMAGE_MODEL"]) !== "" ||
    envTrim(current["MINIMAX_IMAGE_ENDPOINT"]) !== ""
  io.print("")
  io.print("[4/4] 图片能力")
  io.print(
    `  当前：${
      detectedVision === "" ? "未启用" : `${imageOn ? "理解 + 生成" : "理解"}（${detectedVision}）`
    }`,
  )
  io.print("  1) 保持现状  2) 关闭  3) 图片理解  4) 图片理解 + 图片生成")
  const mediaChoice = (await io.ask("  选择 [1-4，默认 1]：")) || "1"
  let mediaMode: SetupMediaMode = "keep"
  let visionProvider: "minimax" | "deepseek" =
    detectedVision === "deepseek" ? "deepseek" : "minimax"
  let visionKey = ""
  let minimaxKey = ""

  if (mediaChoice === "2") {
    mediaMode = "off"
  } else if (mediaChoice === "3" || mediaChoice === "4") {
    mediaMode = mediaChoice === "3" ? "vision" : "generation"
    if (finalManager === "deepseek") {
      visionProvider = "deepseek"
    } else if (finalManager === "minimax-cn" || finalManager === "minimax-intl") {
      visionProvider = "minimax"
    } else {
      const pick = (await io.ask("  图片理解使用：[1] MiniMax [2] DeepSeek（默认 1）：")) || "1"
      visionProvider = pick === "2" ? "deepseek" : "minimax"
    }
    const enteredManagerKey = managerApiKey.trim()
    const hasMiniNow =
      hasMinimax ||
      ((finalManager === "minimax-cn" || finalManager === "minimax-intl") &&
        enteredManagerKey !== "")
    const hasDeepseekNow = hasDeepseek || (finalManager === "deepseek" && enteredManagerKey !== "")

    if (visionProvider === "minimax" && !hasMiniNow) {
      visionKey = await io.askHidden(
        "  MiniMax key（理解 / 生成共用，输入不回显；留空跳过图片能力）：",
      )
      if (visionKey === "") {
        mediaMode = "off"
        io.print("  未提供 key，图片能力保持关闭。")
      }
    } else if (visionProvider === "deepseek" && !hasDeepseekNow) {
      visionKey = await io.askHidden("  DeepSeek key（输入不回显；留空跳过图片能力）：")
      if (visionKey === "") {
        mediaMode = "off"
        io.print("  未提供 key，图片能力保持关闭。")
      }
    }

    if (mediaMode === "generation") {
      const hasMiniForImage = hasMiniNow || (visionProvider === "minimax" && visionKey !== "")
      if (!hasMiniForImage) {
        minimaxKey = await io.askHidden(
          "  MiniMax key（图片生成必需，输入不回显；留空仅启用理解）：",
        )
        if (minimaxKey === "") {
          mediaMode = "vision"
          io.print("  未提供 MiniMax key，改为仅启用图片理解。")
        }
      } else {
        io.print("  图片生成复用已配置的 MiniMax key。")
      }
    }
  }

  return {
    wechatMode,
    wechatToken,
    wechatOwner,
    managerProvider,
    managerApiKey,
    execInput,
    mediaMode,
    visionProvider,
    visionKey,
    minimaxKey,
  }
}

/** 把向导答案映射为 env 键值；只包含需要写入的键。 */
export function setupEnvUpdates(
  answers: SetupAnswers,
  current: Readonly<Record<string, string>>,
): Record<string, string> {
  const updates: Record<string, string> = {}

  if (answers.wechatMode === "off") {
    updates["BUTLER_V5_ILINK_ENABLED"] = "0"
  } else if (answers.wechatMode === "qr") {
    updates["BUTLER_V5_ILINK_ENABLED"] = "1"
  } else if (answers.wechatMode === "token") {
    updates["BUTLER_V5_ILINK_ENABLED"] = "1"
    updates["WECHAT_TOKEN"] = answers.wechatToken
    updates["WECHAT_DM_POLICY"] = "allowlist"
    if (answers.wechatOwner !== "") updates["BUTLER_OWNER_WECHAT_ID"] = answers.wechatOwner
  }

  const currentProvider = detectManagerProvider(current)
  let effectiveProvider = currentProvider
  let planModel = envTrim(current["BUTLER_V5_MODEL_PLAN"])

  if (answers.managerProvider !== "keep") {
    effectiveProvider = answers.managerProvider
    for (const [provider, key] of Object.entries(PROVIDER_KEY)) {
      if (provider !== answers.managerProvider) updates[key] = ""
    }
    const chosenKey = PROVIDER_KEY[answers.managerProvider]
    const entered = answers.managerApiKey.trim()
    updates[chosenKey] = entered === "" ? envTrim(current[chosenKey]) : entered
    planModel = DEFAULT_PLAN_MODEL[answers.managerProvider]
    updates["BUTLER_V5_MODEL_PLAN"] = planModel
    updates["BUTLER_V5_MODEL_INTAKE"] = planModel
    updates["BUTLER_V5_MODEL_EXEC"] = planModel
  } else if (answers.managerApiKey.trim() !== "" && effectiveProvider !== undefined) {
    updates[PROVIDER_KEY[effectiveProvider]] = answers.managerApiKey.trim()
  }

  if (planModel === "" && effectiveProvider !== undefined) {
    planModel = DEFAULT_PLAN_MODEL[effectiveProvider]
  }

  const exec = answers.execInput.trim()
  if (exec === "-") {
    updates["BUTLER_V5_MODEL_EXEC"] = planModel
  } else if (exec !== "") {
    updates["BUTLER_V5_MODEL_EXEC"] = exec
  }

  if (answers.mediaMode === "off") {
    updates["BUTLER_V5_VISION_PROVIDER"] = ""
    updates["MINIMAX_VISION_MODEL"] = ""
    updates["DEEPSEEK_VISION_MODEL"] = ""
    updates["MINIMAX_IMAGE_MODEL"] = ""
    updates["MINIMAX_IMAGE_ENDPOINT"] = ""
    updates["BUTLER_V5_OCR_ENABLED"] = "0"
  } else if (answers.mediaMode === "vision" || answers.mediaMode === "generation") {
    const provider = answers.visionProvider
    updates["BUTLER_V5_VISION_PROVIDER"] = provider
    updates["BUTLER_V5_IMAGE_MAX_INPUT_BYTES"] =
      envTrim(current["BUTLER_V5_IMAGE_MAX_INPUT_BYTES"]) || "10485760"
    if (provider === "minimax") {
      updates["MINIMAX_VISION_MODEL"] =
        envTrim(current["MINIMAX_VISION_MODEL"]) || "MiniMax-M3.1-Flash"
      updates["DEEPSEEK_VISION_MODEL"] = ""
      if (answers.visionKey !== "") updates[minimaxKeyName(current)] = answers.visionKey
    } else {
      updates["DEEPSEEK_VISION_MODEL"] =
        envTrim(current["DEEPSEEK_VISION_MODEL"]) || "deepseek-flash"
      updates["MINIMAX_VISION_MODEL"] = ""
      if (answers.visionKey !== "") updates["DEEPSEEK_API_KEY"] = answers.visionKey
    }
    if (answers.mediaMode === "generation") {
      updates["MINIMAX_IMAGE_MODEL"] = "image-01"
      updates["MINIMAX_IMAGE_ENDPOINT"] = envTrim(current["MINIMAX_IMAGE_ENDPOINT"]) || "legacy"
      if (answers.minimaxKey !== "") updates[minimaxKeyName(current)] = answers.minimaxKey
    } else {
      updates["MINIMAX_IMAGE_MODEL"] = ""
      updates["MINIMAX_IMAGE_ENDPOINT"] = ""
    }
  }

  return updates
}
