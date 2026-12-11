import { chmodSync, copyFileSync, existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import QRCode from "qrcode"
import {
  DEFAULT_ILINK_BASE_URL,
  ilinkGetBotQr,
  ilinkGetQrStatus,
  interpretQrStatus,
  Secret,
  upsertWechatEnvFile,
  WECHAT_OUTBOUND_NETWORK_HOST_SET,
} from "@butler/adapters"

export type WechatLoginOpts = {
  readonly baseUrl?: string
  readonly envPath: string
  /** Recently used bot tokens; the backend rebinds an existing bot instead of creating one. */
  readonly localTokens?: readonly string[]
  readonly timeoutMs?: number
  readonly pollMs?: number
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: (msg: string) => void
  readonly now?: () => number
}

/**
 * D70 T4 (audit #11 SEC-001): QR-confirmed baseUrl flows into all
 * subsequent iLink calls. Validate against the WeChat outbound host
 * allowlist before persisting — a compromised / malicious QR-status
 * response could redirect all outbound traffic to attacker-controlled
 * infrastructure. Same host set used by `assertWechatCdnUrl` for media.
 */
function isAllowedIlinkHost(candidate: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return false
  }
  const scheme = parsed.protocol.replace(":", "").toLowerCase()
  if (scheme !== "http" && scheme !== "https") return false
  return WECHAT_OUTBOUND_NETWORK_HOST_SET.has(parsed.hostname.toLowerCase())
}

function backupExistingEnv(envPath: string, now: number): string | undefined {
  if (!existsSync(envPath)) return undefined
  const backupPath = `${envPath}.bak-${new Date(now).toISOString().replace(/[:.]/g, "-")}`
  const mode = statSync(envPath).mode & 0o777
  copyFileSync(envPath, backupPath)
  chmodSync(backupPath, mode & 0o700 ? mode : 0o600)
  return backupPath
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 在终端用半块字符渲染二维码（白底黑块），SSH 连到服务器也能直接扫。
 * 每个字符格覆盖两行模块：█ 全黑、▀ 上半、▄ 下半、空格全白。
 */
function renderTerminalQr(text: string): string {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" })
  const size = qr.modules.size
  const data = qr.modules.data
  const quiet = 4
  const width = size + quiet * 2
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < size && y < size && data[y * size + x] === 1
  const lines: string[] = []
  for (let y = 0; y < width; y += 2) {
    let row = ""
    for (let x = 0; x < width; x += 1) {
      const top = isDark(x - quiet, y - quiet)
      const bottom = isDark(x - quiet, y + 1 - quiet)
      row += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " "
    }
    lines.push(row)
  }
  // 强制白底黑块：深色主题下反色会让手机扫不出来。
  return `\u001b[47m\u001b[30m\n${lines.join("\n")}\n\u001b[0m`
}

/**
 * 把二维码渲染到 env 同目录的 PNG：终端里只有一条链接，既不可直接扫，
 * 也容易错过服务端约 2 分钟的有效期；落盘后打开图片即可扫码。
 */
async function persistQrImage(
  envPath: string,
  qrUrl: string,
  log: (msg: string) => void,
): Promise<void> {
  const qrPath = join(dirname(envPath), "wechat-login-qr.png")
  try {
    await QRCode.toFile(qrPath, qrUrl, { type: "png", width: 512, margin: 1 })
    log(`二维码已保存：${qrPath}（可直接打开图片扫码）`)
  } catch (err: unknown) {
    log(
      `二维码图片保存失败：${err instanceof Error ? err.message : String(err)}（可改用上面的链接）`,
    )
  }
}

export async function runWechatLogin(
  opts: WechatLoginOpts,
): Promise<
  | { readonly ok: true; readonly accountId: string }
  | { readonly ok: false; readonly reason: string; readonly code?: "binded" }
> {
  const log =
    opts.log ??
    ((msg) => {
      // eslint-disable-next-line no-console -- CLI operator output
      console.log(msg)
    })
  const sleep = opts.sleep ?? delay
  const now = opts.now ?? Date.now
  const baseUrl = (opts.baseUrl ?? DEFAULT_ILINK_BASE_URL).replace(/\/+$/, "")
  const client = { baseUrl, ...(opts.fetch ? { fetch: opts.fetch } : {}) }
  const fetchQr = async (): Promise<
    | { readonly ok: true; readonly qrcode: string; readonly qrUrl: string }
    | { readonly ok: false; readonly reason: string }
  > => {
    const res = await ilinkGetBotQr(client, "3", opts.localTokens ?? [])
    if (!res.ok) return { ok: false, reason: res.reason }
    const value = String(res.value["qrcode"] ?? "")
    if (!value) return { ok: false, reason: "QR response missing qrcode" }
    return { ok: true, qrcode: value, qrUrl: String(res.value["qrcode_img_content"] ?? value) }
  }

  const first = await fetchQr()
  if (!first.ok) return first
  let qrcode = first.qrcode
  log("请使用微信扫描以下二维码：")
  log(renderTerminalQr(first.qrUrl))
  log(`二维码链接：${first.qrUrl}`)
  await persistQrImage(opts.envPath, first.qrUrl, log)
  log("二维码有效期由微信服务端决定（实测约 2 分钟），过期会自动刷新，最多 3 次。")

  const deadline = now() + (opts.timeoutMs ?? 480_000)
  const pollMs = opts.pollMs ?? 1_000
  let currentBase = baseUrl
  let refreshes = 0
  while (now() < deadline) {
    const status = await ilinkGetQrStatus({ ...client, baseUrl: currentBase }, qrcode)
    if (!status.ok) {
      await sleep(pollMs)
      continue
    }
    const action = interpretQrStatus(status.value)
    if (action.kind === "redirect" && action.host) {
      currentBase = action.host.startsWith("http") ? action.host : `https://${action.host}`
      continue
    }
    if (action.kind === "expired") {
      // Official client refreshes the QR up to three times instead of giving up.
      refreshes += 1
      if (refreshes > 3) {
        return { ok: false, reason: "QR expired" }
      }
      const next = await fetchQr()
      if (!next.ok) return next
      qrcode = next.qrcode
      currentBase = baseUrl
      log("二维码已过期，已自动刷新，请扫描新的二维码：")
      log(renderTerminalQr(next.qrUrl))
      log(`二维码链接：${next.qrUrl}`)
      await persistQrImage(opts.envPath, next.qrUrl, log)
      continue
    }
    if (action.kind === "binded") {
      log("该微信已经绑定过此机器人，扫码只会跳转到对话页，不会重新授权。")
      log("已有配置时在向导里选择「保持现状」即可；确实要重新绑定，请在微信中删除该机器人后重试。")
      return { ok: false, code: "binded", reason: "该微信已绑定此机器人，无需重新扫码" }
    }
    if (action.kind === "confirmed") {
      if (!action.accountId || !action.token) {
        return { ok: false, reason: "QR confirmed but credential payload incomplete" }
      }
      // D72 T3 (audit #18 SEC-002): unwrap the bot_token at the legitimate
      // consumption point (env file write). Secret<>.toString() returns
      // "[REDACTED]" so any accidental log() above this line leaks the
      // wrapper shape, not the cleartext token.
      const botToken = action.token.unwrap()
      const confirmedBase = action.baseUrl || currentBase
      // D70 T4 (audit #11 SEC-001): refuse to persist a baseUrl pointing
      // outside the WeChat allowlist. Persisting the unvalidated URL
      // would write the attacker-controlled host into the env file,
      // and every subsequent ilinkGet / ilinkPost would route to it.
      if (!isAllowedIlinkHost(confirmedBase)) {
        return {
          ok: false,
          reason: `QR-confirmed baseUrl ${confirmedBase} is not a WeChat iLink host; refusing to persist`,
        }
      }
      const backupPath = backupExistingEnv(opts.envPath, opts.now?.() ?? Date.now())
      upsertWechatEnvFile(opts.envPath, {
        token: botToken,
        accountId: action.accountId,
        baseUrl: confirmedBase,
        ...(action.userId ? { ownerUserId: action.userId } : {}),
      })
      log(
        action.userId
          ? "已将扫码确认用户设置为微信 owner，并启用 allowlist。"
          : "未获得扫码用户 ID；请手动设置 BUTLER_OWNER_WECHAT_ID，并将 WECHAT_DM_POLICY 设为 allowlist。",
      )
      log(`已写入 ${opts.envPath}（不打印 token）。请重启对应的 Butler 服务使新凭据生效。`)
      if (backupPath) log(`原 env 已备份为 ${backupPath}`)
      return { ok: true, accountId: action.accountId }
    }
    await sleep(pollMs)
  }
  return { ok: false, reason: "微信登录超时" }
}
