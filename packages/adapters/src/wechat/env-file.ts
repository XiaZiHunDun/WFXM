import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type WechatEnvCreds = {
  readonly token: string
  readonly accountId: string
  readonly baseUrl: string
  /** 扫码确认用户即 owner；为空时保留已有 owner 配置。 */
  readonly ownerUserId?: string
}

/** 由扫码流程整体接管的键；重写前先从原文件移除，避免重复或新旧值并存。 */
const MANAGED_KEYS = new Set([
  "WECHAT_TOKEN",
  "WECHAT_ACCOUNT_ID",
  "WECHAT_BASE_URL",
  "BUTLER_V5_ILINK_ENABLED",
  "BUTLER_OWNER_WECHAT_ID",
  "WECHAT_DM_POLICY",
])

const ACTIVE_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/
const COMMENTED_LINE = /^\s*#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/

function activeValue(raw: string, key: string): string {
  const match = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*?)\\s*$`, "m").exec(raw)
  return (match?.[1] ?? "").replace(/^(['"])(.*)\1$/, "$2").trim()
}

export function upsertWechatEnvFile(path: string, creds: WechatEnvCreds): void {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    raw = ""
  }

  const existingOwner = activeValue(raw, "BUTLER_OWNER_WECHAT_ID")
  const owners = new Set(
    `${existingOwner},${creds.ownerUserId ?? ""}`
      .split(/[,\s]+/)
      .map((id) => id.trim())
      .filter(Boolean),
  )
  // 用户显式设置过 DM 策略就保留，否则启用 owner 后默认 allowlist。
  const existingPolicy = activeValue(raw, "WECHAT_DM_POLICY")
  const dmPolicy = existingPolicy !== "" ? existingPolicy : owners.size > 0 ? "allowlist" : ""

  const keep: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const key = ACTIVE_LINE.exec(line)?.[1] ?? COMMENTED_LINE.exec(line)?.[1] ?? ""
    if (key !== "" && MANAGED_KEYS.has(key)) continue
    keep.push(line)
  }
  while (keep.length > 0 && keep[keep.length - 1]?.trim() === "") {
    keep.pop()
  }

  const block = [
    "",
    "# ── 微信 iLink 凭据（butler wechat-login 自动写入；改动后重启生效）──",
    "# 必填：WECHAT_TOKEN；BUTLER_OWNER_WECHAT_ID 用于识别主人，DM allowlist 时必需。",
    "BUTLER_V5_ILINK_ENABLED=1",
    `WECHAT_TOKEN=${creds.token}`,
    ...(creds.accountId === "" ? [] : [`WECHAT_ACCOUNT_ID=${creds.accountId}`]),
    ...(creds.baseUrl === "" ? [] : [`WECHAT_BASE_URL=${creds.baseUrl}`]),
    ...(owners.size === 0 ? [] : [`BUTLER_OWNER_WECHAT_ID=${[...owners].join(",")}`]),
    ...(dmPolicy === "" ? [] : [`WECHAT_DM_POLICY=${dmPolicy}`]),
  ]

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${[...keep, ...block].join("\n")}\n`, { encoding: "utf8", mode: 0o600 })
}
