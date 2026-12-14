/**
 * `wfxm setup`：在已有配置上调整微信接入方式。
 *
 * 模型、图片能力由 `wfxm init` 或 config.yaml 管理，这里只改 wechat 段，
 * 并把 token 写入 credentials.yaml。重复运行只改变化的项。
 */
import type { Credentials, WechatConfig, WfxmConfig } from "../config/index.js"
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

export async function collectSetupAnswers(
  io: SetupIo,
  current: WechatConfig,
): Promise<SetupAnswers> {
  io.print("配置向导只处理微信；模型与图片能力请编辑 config.yaml。")
  io.print("每一步回车都可以保留当前值。")
  io.print("")
  io.print("[1/1] 微信")
  io.print(
    `  当前：${current.enabled ? (current.token ? "已启用，已保存 token" : "已启用，但缺少 token") : "未启用"}`,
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
    // 扫码结果会带主人 id，这里不再预先追问；只有扫码没返回时才兜底问一次。
    wechatMode = "qr"
  } else if (wechatChoice === "3") {
    wechatToken = await io.askHidden("  WECHAT token（输入不回显，回车跳过）：")
    if (wechatToken === "") {
      io.print("  未输入 token，保持现状。")
    } else {
      wechatMode = "token"
      wechatOwner = (
        await io.ask(
          `  主人微信 ID（回车保留${(current.ownerId ?? "") === "" ? "，当前未设置" : ""}）：`,
        )
      ).trim()
    }
  } else if (wechatChoice === "4") {
    wechatMode = "off"
  }

  return { wechatMode, wechatToken, wechatOwner }
}

export interface SetupResult {
  readonly config: WfxmConfig
  readonly credentials: Credentials
}

/**
 * 扫码成功但没带回主人 id 时的兜底提问。
 *
 * 正常情况下 iLink 会返回主人 id，此时不应再让用户手填（用户也无从知道）。
 */
export async function askOwnerFallback(io: SetupIo): Promise<string> {
  io.print("  扫码结果没有带主人微信 ID；allowlist 需要它，否则所有私聊消息都会被拒绝。")
  return (
    await io.ask("  主人微信 ID（回车跳过，稍后在 config.yaml 的 wechat.ownerId 补上）：")
  ).trim()
}

/** 把向导答案写入配置与凭据（纯函数）。 */
export function applyWechatAnswers(
  config: WfxmConfig,
  credentials: Credentials,
  answers: SetupAnswers,
): SetupResult {
  let enabled = config.wechat.enabled
  let ownerId = config.wechat.ownerId
  const dmPolicy = config.wechat.dmPolicy
  let token = credentials.wechat?.token ?? config.wechat.token
  if (answers.wechatMode === "off") {
    enabled = false
  } else if (answers.wechatMode === "qr") {
    enabled = true
    if (answers.wechatOwner !== "") ownerId = answers.wechatOwner
  } else if (answers.wechatMode === "token") {
    enabled = true
    token = answers.wechatToken
    if (answers.wechatOwner !== "") ownerId = answers.wechatOwner
  }
  const wechat: WechatConfig = {
    ...config.wechat,
    enabled,
    ...(ownerId === undefined ? {} : { ownerId }),
    dmPolicy,
    ...(token === undefined ? {} : { token }),
  }
  return {
    config: { ...config, wechat },
    credentials: {
      ...credentials,
      ...(token === undefined ? {} : { wechat: { token } }),
    },
  }
}
