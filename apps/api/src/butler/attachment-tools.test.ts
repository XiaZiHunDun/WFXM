import { describe, expect, it } from "vitest"
import type { AttachmentRecord } from "@butler/domain"
import type { AttachmentService } from "../wechat/attachment-service.js"
import { makeListAttachmentsTool, makeReadAttachmentTool } from "./attachment-tools.js"

function record(overrides: Partial<AttachmentRecord> = {}): AttachmentRecord {
  return {
    id: "a1",
    subject: "owner",
    filename: "会议纪要.pdf",
    mimeType: "application/pdf",
    byteSize: 2048,
    kind: "document",
    storagePath: "a1/会议纪要.pdf",
    extractedText: "会议结论：先做方案评审。",
    parseStatus: "parsed",
    parseError: null,
    provenance: {},
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  }
}

function service(records: readonly AttachmentRecord[]): AttachmentService {
  return {
    ingest: async () => ({ ok: false, reason: "not used" }),
    list: async ({ limit, query }) => {
      const filtered = query
        ? records.filter((row) => row.filename.toLowerCase().includes(query.toLowerCase()))
        : records
      return limit === undefined ? filtered : filtered.slice(0, limit)
    },
    get: async (id) => records.find((row) => row.id === id) ?? null,
    read: async () => null,
    delete: async () => false,
  }
}

async function run(
  tool: { run: (args: Record<string, unknown>) => Promise<unknown> },
  args: Record<string, unknown> = {},
) {
  return (await tool.run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("attachment tools（P20 P0 file_parse）", () => {
  it("按文件名读取解析文本，并在超长时截断", async () => {
    const long = "很长的正文".repeat(2000)
    const tools = { attachmentService: service([record({ extractedText: long })]) }
    const result = await run(makeReadAttachmentTool(tools), { query: "纪要", maxChars: 20 })
    expect(result.ok).toBe(true)
    expect(result.output).toContain("会议纪要.pdf")
    expect(result.output).toContain("已截断")
    expect(result.meta?.["attachmentId"]).toBe("a1")
  })

  it("图片只返回元数据并说明 OCR 未接入", async () => {
    const tools = {
      attachmentService: service([
        record({
          id: "img",
          filename: "receipt.png",
          mimeType: "image/png",
          kind: "image",
          extractedText: "",
          parseStatus: "metadata_only",
        }),
      ]),
    }
    const result = await run(makeReadAttachmentTool(tools), { id: "img" })
    expect(result.ok).toBe(true)
    expect(result.output).toContain("[未接入]")
    expect(result.output).toContain("OCR")
  })

  it("解析失败时给出可操作建议，多个同名附件时回候选", async () => {
    const tools = {
      attachmentService: service([
        record({
          id: "bad",
          filename: "scan.pdf",
          parseStatus: "unsupported",
          parseError: "PDF 无文本层（需要 OCR，未启用）",
        }),
        record({ id: "b1", filename: "周报-v1.docx" }),
        record({ id: "b2", filename: "周报-v2.docx" }),
      ]),
    }
    const failed = await run(makeReadAttachmentTool(tools), { id: "bad" })
    expect(failed.output).toContain("解析失败")
    expect(failed.output).toContain("带文本层的 PDF")

    const candidates = await run(makeReadAttachmentTool(tools), { query: "周报" })
    expect(candidates.output).toContain("找到多个匹配的附件")

    const missing = await run(makeReadAttachmentTool(tools), { query: "不存在" })
    expect(missing.ok).toBe(false)

    const none = await run(makeReadAttachmentTool({}), { id: "x" })
    expect(none.ok).toBe(false)
    expect(none.reason).toContain("暂不可用")
  })

  it("列出最近附件并只保留 owner 主体", async () => {
    const tools = {
      attachmentService: service([
        record({ id: "own" }),
        record({ id: "other", subject: "someone", filename: "别人的.pdf" }),
      ]),
    }
    const listed = await run(makeListAttachmentsTool(tools), {})
    expect(listed.output).toContain("会议纪要.pdf")
    expect(listed.output).not.toContain("别人的.pdf")
    expect(listed.meta?.["attachmentIds"]).toEqual(["own"])

    const empty = await run(makeListAttachmentsTool({ attachmentService: service([]) }), {})
    expect(empty.output).toContain("还没有上传过附件")
  })

  it("按文件名查询能命中超过 50 条之外的历史附件", async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      record({ id: `other-${i}`, filename: `资料-${i}.pdf` }),
    )
    const target = record({ id: "target", filename: "目标文件.pdf" })
    // 目标放在最旧位置；旧实现只搜最近 50 条会漏掉它。
    const tools = { attachmentService: service([...many, target]) }
    const result = await run(makeReadAttachmentTool(tools), { query: "目标文件" })
    expect(result.ok).toBe(true)
    expect(result.output).toContain("目标文件.pdf")
  })

  it("多用户下按当前用户隔离附件，不能列出或读取他人的附件", async () => {
    const tools = {
      attachmentService: service([
        record({ id: "u1-doc", subject: "u1", filename: "我的纪要.pdf" }),
        record({ id: "u2-doc", subject: "u2", filename: "别人的合同.pdf" }),
      ]),
      wechatUserId: "u1",
    }
    const listed = await run(makeListAttachmentsTool(tools), {})
    expect(listed.meta?.["attachmentIds"]).toEqual(["u1-doc"])
    expect(listed.output).not.toContain("别人的合同.pdf")

    const own = await run(makeReadAttachmentTool(tools), { id: "u1-doc" })
    expect(own.ok).toBe(true)
    const other = await run(makeReadAttachmentTool(tools), { id: "u2-doc" })
    expect(other.ok).toBe(false)
    const byName = await run(makeReadAttachmentTool(tools), { query: "合同" })
    expect(byName.ok).toBe(false)
  })
})
