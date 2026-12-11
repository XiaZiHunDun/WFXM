/**
 * `butler setup`：只配置微信接入方式，模型与图片能力改为在 env 中手动填写。
 *
 * 微信支持两种方式：扫码登录（首次推荐）或直接填入已有 token（升级 / 迁移）。
 * 模型、任务层模型和图片能力的配置项都在 env 模板第 3、4 节有完整示例，
 * 避免向导里用几个简化选项把用户带到错误的模型或 provider。
 *
 * 已有 env 作为默认值，回车即保留；重复运行只改变化的项。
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

export interface SetupAnswers {
  readonly wechatMode: SetupWechatMode
  readonly wechatToken: string
  readonly wechatOwner: string
}

export const PROVIDER_LABEL: Readonly<Record<ModelProviderId, string>> = {
  deepseek: "DeepSeek",
  "minimax-cn": "MiniMax 国内",
  "minimax-intl": "MiniMax 国际",
  anthropic: "Anthropic",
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

export async function collectSetupAnswers(
  io: SetupIo,
  current: Readonly<Record<string, string>>,
): Promise<SetupAnswers> {
  io.print("配置向导只处理微信；模型与图片能力请随后直接编辑 env（第 3、4 节有填法）。")
  io.print("每一步回车都可以保留当前值。")

  const wechatEnabled = truthy(current["BUTLER_V5_ILINK_ENABLED"])
  const hasToken = envTrim(current["WECHAT_TOKEN"]) !== ""
  io.print("")
  io.print("[1/1] 微信")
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

  return { wechatMode, wechatToken, wechatOwner }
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
    if (envTrim(current["WECHAT_DM_POLICY"]) === "") updates["WECHAT_DM_POLICY"] = "allowlist"
    if (answers.wechatOwner !== "") updates["BUTLER_OWNER_WECHAT_ID"] = answers.wechatOwner
  }

  return updates
}
