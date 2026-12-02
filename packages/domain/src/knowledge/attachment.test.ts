import { describe, expect, it } from "vitest"
import {
  isAllowedAttachmentMime,
  isBlockedAttachmentMime,
  resolveAttachmentKind,
  resolveAttachmentLimits,
  sanitizeAttachmentFilename,
} from "./attachment.js"

describe("resolveAttachmentKind", () => {
  it("classifies by mime first and extension second", () => {
    expect(resolveAttachmentKind("image/png", "a.bin")).toBe("image")
    expect(resolveAttachmentKind("audio/ogg", "voice.ogg")).toBe("audio")
    expect(resolveAttachmentKind("video/mp4", "clip.mp4")).toBe("video")
    expect(resolveAttachmentKind("application/octet-stream", "report.docx")).toBe("document")
    expect(resolveAttachmentKind("application/octet-stream", "photo.webp")).toBe("image")
    expect(resolveAttachmentKind("application/octet-stream", "archive.zip")).toBe("other")
  })
})

describe("isAllowedAttachmentMime", () => {
  it("accepts images and text documents for owner uploads", () => {
    expect(isAllowedAttachmentMime("image/jpeg")).toBe(true)
    expect(isAllowedAttachmentMime("text/markdown")).toBe(true)
    expect(isAllowedAttachmentMime("application/pdf")).toBe(true)
  })

  it("rejects audio/video unless media is explicitly allowed", () => {
    expect(isAllowedAttachmentMime("audio/ogg")).toBe(false)
    expect(isAllowedAttachmentMime("audio/ogg", { allowMedia: true })).toBe(true)
  })

  it("rejects executables and unknown mimes", () => {
    expect(isBlockedAttachmentMime("application/x-sh")).toBe(true)
    expect(isAllowedAttachmentMime("application/x-sh")).toBe(false)
    expect(isAllowedAttachmentMime("application/octet-stream")).toBe(false)
    expect(isAllowedAttachmentMime("")).toBe(false)
  })
})

describe("resolveAttachmentLimits", () => {
  it("uses defaults and reads positive env values", () => {
    expect(resolveAttachmentLimits({})).toEqual({
      maxBytes: 25 * 1024 * 1024,
      maxChars: 200_000,
      inlineChars: 2_000,
    })
    expect(
      resolveAttachmentLimits({
        BUTLER_V5_ATTACHMENT_MAX_BYTES: "1024",
        BUTLER_V5_ATTACHMENT_MAX_CHARS: "500",
        BUTLER_V5_ATTACHMENT_INLINE_CHARS: "0",
      }),
    ).toEqual({ maxBytes: 1024, maxChars: 500, inlineChars: 2_000 })
  })
})

describe("sanitizeAttachmentFilename", () => {
  it("strips paths and unsafe characters", () => {
    expect(sanitizeAttachmentFilename("../../etc/passwd")).toBe("passwd")
    expect(sanitizeAttachmentFilename("a<b>c.txt")).toBe("a_b_c.txt")
    expect(sanitizeAttachmentFilename("")).toBe("attachment")
    expect(sanitizeAttachmentFilename("x".repeat(200))).toHaveLength(120)
  })
})
