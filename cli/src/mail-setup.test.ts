import { describe, expect, it } from "vitest"
import {
  collectMailSetupAnswers,
  mailFieldsFromAnswers,
  presetForEmail,
  presetForHost,
  type MailSetupIo,
} from "./mail-setup.js"

function fakeIo(
  inputs: readonly string[],
  hidden: readonly string[] = [],
): { io: MailSetupIo; printed: string[] } {
  const answers = [...inputs]
  const secrets = [...hidden]
  const printed: string[] = []
  return {
    io: {
      ask: async () => answers.shift() ?? "",
      askHidden: async () => secrets.shift() ?? "",
      print: (line) => printed.push(line),
    },
    printed,
  }
}

describe("mail provider presets", () => {
  it("按邮箱域名与 IMAP host 识别常见服务商", () => {
    expect(presetForEmail("me@163.com")?.id).toBe("163")
    expect(presetForEmail("me@qq.com")?.id).toBe("qq")
    expect(presetForEmail("me@gmail.com")?.id).toBe("gmail")
    expect(presetForHost("imap.126.com")?.id).toBe("126")
    expect(presetForEmail("me@unknown.example")).toBeUndefined()
    expect(presetForHost(undefined)).toBeUndefined()
  })

  it("163 预设带 IMAP/SMTP 默认值", () => {
    const preset = presetForEmail("me@163.com")
    expect(preset).toMatchObject({
      imapHost: "imap.163.com",
      imapPort: 993,
      imapSecure: true,
      smtpHost: "smtp.163.com",
      smtpPort: 465,
      smtpSecure: true,
    })
  })
})

describe("collectMailSetupAnswers", () => {
  it("默认选 163，只问邮箱与授权码", async () => {
    const { io, printed } = fakeIo(["", "me@163.com"], ["auth-code-163"])
    const answers = await collectMailSetupAnswers(io, undefined)
    expect(answers).toEqual({
      providerId: "163",
      user: "me@163.com",
      host: "imap.163.com",
      port: 993,
      secure: true,
      smtpHost: "smtp.163.com",
      smtpPort: 465,
      smtpSecure: true,
      password: "auth-code-163",
    })
    expect(printed.join("\n")).toContain("163 邮箱需先在网页版开启服务")
    expect(printed.join("\n")).toContain("授权码只写入 credentials.yaml")
  })

  it("已有配置时默认沿用 host 对应的服务商和邮箱，授权码可回车保留", async () => {
    const { io } = fakeIo(["", ""], [""])
    const answers = await collectMailSetupAnswers(io, {
      host: "imap.qq.com",
      user: "me@qq.com",
      password: "old-auth-code",
      draftFolder: "草稿箱",
    })
    expect(answers.providerId).toBe("qq")
    expect(answers.user).toBe("me@qq.com")
    expect(answers.password).toBe("")
    const fields = mailFieldsFromAnswers(answers, {
      host: "imap.qq.com",
      user: "me@qq.com",
      password: "old-auth-code",
      draftFolder: "草稿箱",
    })
    expect(fields.draftFolder).toBe("草稿箱")
  })

  it("自定义 IMAP/SMTP 默认派生 SMTP host 与端口", async () => {
    const { io } = fakeIo(
      ["7", "me@example.com", "imap.example.com", "143", "n", "", "n", ""],
      ["auth-code"],
    )
    const answers = await collectMailSetupAnswers(io, undefined)
    expect(answers).toEqual({
      providerId: "custom",
      user: "me@example.com",
      host: "imap.example.com",
      port: 143,
      secure: false,
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpSecure: false,
      password: "auth-code",
    })
  })

  it("自定义输入非法端口时回退默认值", async () => {
    const { io } = fakeIo(
      ["7", "me@example.com", "imap.example.com", "99999", "", "smtp.example.com", "y", "465"],
      ["auth-code"],
    )
    const answers = await collectMailSetupAnswers(io, undefined)
    expect(answers.port).toBe(993)
    expect(answers.secure).toBe(true)
    expect(answers.smtpPort).toBe(465)
  })
})
