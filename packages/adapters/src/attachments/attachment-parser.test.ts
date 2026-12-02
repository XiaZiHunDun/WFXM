import { describe, expect, it } from "vitest"
import ExcelJS from "exceljs"
import JSZip from "jszip"
import { parseAttachment } from "./attachment-parser.js"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

describe("parseAttachment", () => {
  it("parses plain text and json", async () => {
    const txt = await parseAttachment({
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("hello"),
      maxChars: 100,
    })
    expect(txt).toEqual({ ok: true, text: "hello", status: "parsed" })

    const json = await parseAttachment({
      filename: "a.json",
      mimeType: "application/json",
      bytes: enc('{"a":1}'),
      maxChars: 100,
    })
    expect(json).toEqual({ ok: true, text: '{"a":1}', status: "parsed" })
  })

  it("marks images as metadata_only (no OCR)", async () => {
    const result = await parseAttachment({
      filename: "a.png",
      mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      maxChars: 100,
    })
    expect(result).toEqual({ ok: true, text: "", status: "metadata_only" })
  })

  it("fails on binary text and unsupported types", async () => {
    const binary = await parseAttachment({
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: new Uint8Array([0x61, 0x00, 0x62]),
      maxChars: 100,
    })
    expect(binary).toMatchObject({ ok: false, status: "failed" })

    const blocked = await parseAttachment({
      filename: "a.sh",
      mimeType: "application/x-sh",
      bytes: enc("rm -rf /"),
      maxChars: 100,
    })
    expect(blocked).toMatchObject({ ok: false, status: "unsupported" })

    const audio = await parseAttachment({
      filename: "a.ogg",
      mimeType: "audio/ogg",
      bytes: new Uint8Array([1, 2, 3]),
      maxChars: 100,
    })
    expect(audio).toMatchObject({ ok: false, status: "unsupported" })
  })

  it("truncates parsed text to maxChars", async () => {
    const result = await parseAttachment({
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("x".repeat(50)),
      maxChars: 10,
    })
    if (!result.ok) throw new Error("expected parsed text")
    expect(result.text.startsWith("x".repeat(10))).toBe(true)
    expect(result.text).toContain("[truncated]")
  })

  it("parses pptx slide text", async () => {
    const zip = new JSZip()
    zip.file(
      "ppt/slides/slide1.xml",
      '<p:sld><a:t>Hello</a:t><a:t>World</a:t></p:sld>',
    )
    const bytes = await zip.generateAsync({ type: "uint8array" })
    const result = await parseAttachment({
      filename: "deck.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      bytes,
      maxChars: 100,
    })
    expect(result).toEqual({ ok: true, text: "Hello World", status: "parsed" })
  })

  it("parses xlsx cell text", async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet("Sheet1")
    sheet.addRow(["name", "score"])
    sheet.addRow(["alice", 9])
    const buffer = await workbook.xlsx.writeBuffer()
    const result = await parseAttachment({
      filename: "data.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: new Uint8Array(buffer as ArrayBuffer),
      maxChars: 100,
    })
    if (!result.ok) throw new Error(`expected parsed xlsx: ${result.reason}`)
    expect(result.text).toContain("name\tscore")
    expect(result.text).toContain("alice\t9")
  })
})
