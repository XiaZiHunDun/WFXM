/**
 * `wfxm mail setup` 配置向导的纯逻辑：服务商预设、交互问答与落盘字段构造。
 *
 * 授权码只通过不回显输入读入，由命令层写入 credentials.yaml（0600）；
 * 不写 config.yaml、不打印、不进日志。服务商预设只覆盖常见邮箱，其余走
 * 自定义 IMAP / SMTP。
 */
import type { MailConfig } from "./config/index.js"

export interface MailSetupIo {
  readonly ask: (question: string) => Promise<string>
  readonly askHidden: (question: string) => Promise<string>
  readonly print: (line: string) => void
}

export interface MailProviderPreset {
  readonly id: string
  readonly label: string
  readonly domains: readonly string[]
  readonly imapHost: string
  readonly imapPort: number
  readonly imapSecure: boolean
  readonly smtpHost: string
  readonly smtpPort: number
  readonly smtpSecure: boolean
  readonly authHelp?: string
}

export const MAIL_PROVIDER_PRESETS: readonly MailProviderPreset[] = [
  {
    id: "163",
    label: "163 邮箱",
    domains: ["163.com"],
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecure: true,
    authHelp:
      "163 邮箱需先在网页版开启服务：设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务并获取授权码；授权码不是登录密码。",
  },
  {
    id: "126",
    label: "126 邮箱",
    domains: ["126.com"],
    imapHost: "imap.126.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.126.com",
    smtpPort: 465,
    smtpSecure: true,
    authHelp:
      "126 邮箱需先在网页版开启服务：设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务并获取授权码；授权码不是登录密码。",
  },
  {
    id: "qq",
    label: "QQ 邮箱",
    domains: ["qq.com", "foxmail.com"],
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpSecure: true,
    authHelp: "QQ 邮箱需在网页版：设置 → 账户 → POP3/IMAP/SMTP 服务 → 开启并生成授权码。",
  },
  {
    id: "gmail",
    label: "Gmail",
    domains: ["gmail.com", "googlemail.com"],
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecure: true,
    authHelp: "Gmail 通常需要先开启两步验证，再使用 16 位应用专用密码代替登录密码。",
  },
  {
    id: "outlook",
    label: "Outlook / Hotmail",
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com"],
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpSecure: false,
    authHelp:
      "Outlook 部分账号已禁用密码登录，可能需要在账号安全设置中创建应用密码；不支持时请改用其他邮箱或自定义设置。",
  },
  {
    id: "icloud",
    label: "iCloud",
    domains: ["icloud.com", "me.com", "mac.com"],
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpSecure: false,
    authHelp: "iCloud 需要在 Apple ID 安全设置中生成 App 专用密码。",
  },
]

export interface MailSetupAnswers {
  readonly providerId: string
  readonly user: string
  readonly host: string
  readonly port: number
  readonly secure: boolean
  readonly smtpHost: string
  readonly smtpPort: number
  readonly smtpSecure: boolean
  /** 空字符串表示保留现有授权码。 */
  readonly password: string
}

export interface MailSetupFields {
  readonly host: string
  readonly port: number
  readonly secure: boolean
  readonly user: string
  readonly draftFolder?: string
  readonly smtpHost: string
  readonly smtpPort: number
  readonly smtpSecure: boolean
}

/** 根据邮箱域名识别服务商预设（用于默认选项与展示）。 */
export function presetForEmail(email: string): MailProviderPreset | undefined {
  const at = email.lastIndexOf("@")
  if (at < 0) return undefined
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
  if (domain === "") return undefined
  return MAIL_PROVIDER_PRESETS.find((preset) => preset.domains.includes(domain))
}

/** 根据现有 IMAP host 识别服务商预设。 */
export function presetForHost(host: string | undefined): MailProviderPreset | undefined {
  const normalized = (host ?? "").trim().toLowerCase()
  if (normalized === "") return undefined
  return MAIL_PROVIDER_PRESETS.find((preset) => preset.imapHost === normalized)
}

function deriveSmtpHost(imapHost: string): string {
  const host = imapHost.trim()
  if (host.startsWith("imap.")) return `smtp.${host.slice(5)}`
  if (host.startsWith("mail.")) return `smtp.${host.slice(5)}`
  return host
}

function parsePortAnswer(raw: string, fallback: number): number {
  const text = raw.trim()
  if (text === "") return fallback
  const value = Number(text)
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : fallback
}

function parseBoolAnswer(raw: string, fallback: boolean): boolean {
  const text = raw.trim().toLowerCase()
  if (text === "") return fallback
  if (["0", "false", "off", "no", "n"].includes(text)) return false
  if (["1", "true", "on", "yes", "y"].includes(text)) return true
  return fallback
}

/** 交互收集邮箱配置；`current` 用于给出默认值并判断授权码是否已保存。 */
export async function collectMailSetupAnswers(
  io: MailSetupIo,
  current: MailConfig | undefined,
): Promise<MailSetupAnswers> {
  const hasPassword = (current?.password ?? "").trim() !== ""
  io.print("配置邮箱（IMAP 收信 + SMTP 发信）。授权码只写入 credentials.yaml（0600）。")
  io.print("")
  io.print("[1/2] 服务商与邮箱地址")
  const defaultPreset = presetForHost(current?.host) ?? presetForEmail(current?.user ?? "")
  const defaultChoice =
    defaultPreset === undefined ? "1" : String(MAIL_PROVIDER_PRESETS.indexOf(defaultPreset) + 1)
  io.print("  选择邮箱服务商：")
  MAIL_PROVIDER_PRESETS.forEach((preset, index) => {
    io.print(`  ${index + 1}) ${preset.label}（${preset.imapHost}）`)
  })
  const customChoice = MAIL_PROVIDER_PRESETS.length + 1
  io.print(`  ${customChoice}) 自定义 IMAP / SMTP`)
  const choice = (await io.ask(`  选择 [1-${customChoice}，默认 ${defaultChoice}]：`)).trim()
  let preset: MailProviderPreset | undefined
  if (choice === "") {
    preset = defaultPreset ?? MAIL_PROVIDER_PRESETS[0]
  } else {
    const index = Number(choice)
    if (Number.isInteger(index) && index >= 1 && index <= MAIL_PROVIDER_PRESETS.length) {
      preset = MAIL_PROVIDER_PRESETS[index - 1]
    } else if (index === customChoice) {
      preset = undefined
    } else {
      io.print("  无法识别选择，使用默认。")
      preset = defaultPreset ?? MAIL_PROVIDER_PRESETS[0]
    }
  }

  const userPrompt =
    current?.user === undefined || current.user === ""
      ? "  邮箱地址："
      : `  邮箱地址（默认 ${current.user}）：`
  const userAnswer = (await io.ask(userPrompt)).trim()
  const user = userAnswer === "" ? (current?.user ?? "") : userAnswer

  let host: string
  let port: number
  let secure: boolean
  let smtpHost: string
  let smtpPort: number
  let smtpSecure: boolean
  if (preset !== undefined) {
    host = preset.imapHost
    port = preset.imapPort
    secure = preset.imapSecure
    smtpHost = preset.smtpHost
    smtpPort = preset.smtpPort
    smtpSecure = preset.smtpSecure
    if (preset.authHelp !== undefined) io.print(`  ${preset.authHelp}`)
    io.print(
      `  IMAP ${host}:${port}（${secure ? "SSL/TLS" : "STARTTLS"}）；` +
        `SMTP ${smtpHost}:${smtpPort}（${smtpSecure ? "SSL/TLS" : "STARTTLS"}）`,
    )
  } else {
    io.print("  自定义 IMAP / SMTP（每一步回车采用默认值）")
    const at = user.lastIndexOf("@")
    const domain =
      at >= 0
        ? user
            .slice(at + 1)
            .trim()
            .toLowerCase()
        : ""
    const hostDefault = current?.host ?? (domain === "" ? "" : `imap.${domain}`)
    host = (
      await io.ask(`  IMAP 服务器${hostDefault === "" ? "" : ` [默认 ${hostDefault}]`}：`)
    ).trim()
    if (host === "") host = hostDefault
    port = parsePortAnswer(
      await io.ask(`  IMAP 端口 [默认 ${current?.port ?? 993}]：`),
      current?.port ?? 993,
    )
    secure = parseBoolAnswer(await io.ask("  IMAP 使用 SSL/TLS [Y/n]："), current?.secure ?? true)
    const smtpDefault = current?.smtpHost ?? deriveSmtpHost(host)
    smtpHost = (await io.ask(`  SMTP 服务器 [默认 ${smtpDefault}]：`)).trim()
    if (smtpHost === "") smtpHost = smtpDefault
    smtpSecure = parseBoolAnswer(
      await io.ask("  SMTP 使用 SSL/TLS（否 = STARTTLS）[Y/n]："),
      current?.smtpSecure ?? true,
    )
    const smtpPortDefault = current?.smtpPort ?? (smtpSecure ? 465 : 587)
    smtpPort = parsePortAnswer(
      await io.ask(`  SMTP 端口 [默认 ${smtpPortDefault}]：`),
      smtpPortDefault,
    )
  }

  io.print("")
  io.print("[2/2] 授权码")
  io.print("  输入不回显；只保存到 credentials.yaml（0600），不会写入 config.yaml。")
  const password = (
    await io.askHidden(
      hasPassword ? "  IMAP/SMTP 授权码（已保存，回车保留）：" : "  IMAP/SMTP 授权码：",
    )
  ).trim()
  if (password === "" && !hasPassword) {
    io.print("  未输入授权码：保存时不会启用邮件工具。")
  }

  return {
    providerId: preset?.id ?? "custom",
    user,
    host,
    port,
    secure,
    smtpHost,
    smtpPort,
    smtpSecure,
    password,
  }
}

/** 把向导答案转成 config.yaml 的 mail 字段（保留已有草稿夹设置）。 */
export function mailFieldsFromAnswers(
  answers: MailSetupAnswers,
  current: MailConfig | undefined,
): MailSetupFields {
  const draftFolder = (current?.draftFolder ?? "").trim()
  return {
    host: answers.host,
    port: answers.port,
    secure: answers.secure,
    user: answers.user,
    ...(draftFolder === "" ? {} : { draftFolder }),
    smtpHost: answers.smtpHost,
    smtpPort: answers.smtpPort,
    smtpSecure: answers.smtpSecure,
  }
}
