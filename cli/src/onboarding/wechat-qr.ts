/**
 * 微信扫码登录的共享实现：setup 命令与 init 向导共用，避免两套 QR 流程。
 *
 * 扫码通过 runWechatLogin 完成（终端渲染二维码、轮询状态、写临时 env），
 * 这里只负责把临时 env 里的 token / 机器人账号 / 主人 ID 解析出来。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnvFile } from "../deploy-ops.js"
import { runWechatLogin } from "../wechat-login.js"

export interface WechatQrSuccess {
  readonly ok: true
  readonly token: string
  readonly accountId: string
  readonly ownerId: string
}

export interface WechatQrFailure {
  readonly ok: false
  readonly reason: string
  /** true 表示该微信已绑定当前机器人，可沿用已有 token。 */
  readonly binded?: boolean
}

export async function scanWechatQr(
  existingToken?: string,
): Promise<WechatQrSuccess | WechatQrFailure> {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-wechat-login-"))
  const tempEnv = join(dir, "env")
  try {
    const token = (existingToken ?? "").trim()
    const login = await runWechatLogin({
      envPath: tempEnv,
      ...(token === "" ? {} : { localTokens: [token] }),
    })
    if (!login.ok) {
      return {
        ok: false,
        reason: login.reason,
        ...(login.code === "binded" ? { binded: true } : {}),
      }
    }
    const values = parseEnvFile(readFileSync(tempEnv, "utf8"))
    return {
      ok: true,
      token: (values["WECHAT_TOKEN"] ?? "").trim(),
      accountId: (values["WECHAT_ACCOUNT_ID"] ?? "").trim(),
      ownerId: (values["BUTLER_OWNER_WECHAT_ID"] ?? "").trim(),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
