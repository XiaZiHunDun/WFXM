import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AttachmentStore } from "@butler/persistence"
import { createArtifactStore, createAttachmentStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createArtifactService } from "../artifacts/artifact-service.js"
import {
  createAttachmentService,
  formatAttachmentInline,
  loadInboundImageData,
  resolveAttachmentRootDir,
} from "./attachment-service.js"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

describe("createAttachmentService", () => {
  let root: string
  let db: TestDb
  let store: AttachmentStore

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "attachments-"))
    db = await makeTestDb()
    store = createAttachmentStore(db.db)
  })

  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("stores the file, parses text and can read it back", async () => {
    const service = createAttachmentService({ store, rootDir: root, env: {} })
    const result = await service.ingest({
      subject: "owner",
      filename: "../../notes.txt",
      mimeType: "text/plain",
      bytes: enc("hello attachment"),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.filename).toBe("notes.txt")
    expect(result.record.parseStatus).toBe("parsed")
    expect(result.record.extractedText).toBe("hello attachment")

    const abs = join(root, result.record.storagePath)
    expect(existsSync(abs)).toBe(true)
    expect(readFileSync(abs, "utf8")).toBe("hello attachment")

    const read = await service.read(result.record.id)
    expect(read?.bytes.toString("utf8")).toBe("hello attachment")
  })

  it("stores images as metadata_only", async () => {
    const service = createAttachmentService({ store, rootDir: root, env: {} })
    const result = await service.ingest({
      subject: "owner",
      filename: "photo.png",
      mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.kind).toBe("image")
    expect(result.record.parseStatus).toBe("metadata_only")
    expect(result.record.extractedText).toBe("")
  })

  it("uses OCR for images when configured", async () => {
    const service = createAttachmentService({
      store,
      rootDir: root,
      env: {},
      ocr: async () => "图片中的文字",
    })
    const result = await service.ingest({
      subject: "owner",
      filename: "scan.png",
      mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.parseStatus).toBe("parsed")
    expect(result.record.extractedText).toBe("图片中的文字")
  })

  it("keeps the attachment when OCR fails", async () => {
    const service = createAttachmentService({
      store,
      rootDir: root,
      env: {},
      ocr: async () => {
        throw new Error("vision timeout")
      },
    })
    const result = await service.ingest({
      subject: "owner",
      filename: "scan.png",
      mimeType: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.parseStatus).toBe("failed")
    expect(result.record.extractedText).toBe("")
  })

  it("rejects oversize files and disallowed mimes", async () => {
    const service = createAttachmentService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ATTACHMENT_MAX_BYTES: "4" },
    })
    expect(
      await service.ingest({
        subject: "owner",
        filename: "a.txt",
        mimeType: "text/plain",
        bytes: enc("too big"),
      }),
    ).toMatchObject({ ok: false })

    const normal = createAttachmentService({ store, rootDir: root, env: {} })
    expect(
      await normal.ingest({
        subject: "owner",
        filename: "a.exe",
        mimeType: "application/x-msdownload",
        bytes: enc("MZ"),
      }),
    ).toMatchObject({ ok: false })
  })

  it("deletes the DB row and the stored file", async () => {
    const service = createAttachmentService({ store, rootDir: root, env: {} })
    const result = await service.ingest({
      subject: "owner",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("bye"),
    })
    if (!result.ok) throw new Error(result.reason)
    const dir = join(root, result.record.id)
    expect(existsSync(dir)).toBe(true)

    expect(await service.delete(result.record.id)).toBe(true)
    expect(existsSync(dir)).toBe(false)
    expect(await service.get(result.record.id)).toBeNull()
    expect(await service.delete(result.record.id)).toBe(false)
  })

  it("stores files through ArtifactService when provided", async () => {
    const artifactsRoot = mkdtempSync(join(tmpdir(), "attachments-artifacts-"))
    try {
      const artifactService = createArtifactService({
        store: createArtifactStore(db.db),
        rootDir: artifactsRoot,
        env: {},
      })
      const service = createAttachmentService({
        store,
        rootDir: root,
        env: {},
        artifactService,
      })
      const result = await service.ingest({
        subject: "owner",
        filename: "photo.png",
        mimeType: "image/png",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      })
      if (!result.ok) throw new Error(result.reason)

      expect(result.record.storagePath.startsWith("upload/")).toBe(true)
      const artifactId = result.record.provenance.artifactId
      expect(artifactId).toBeTruthy()
      const abs = join(artifactsRoot, result.record.storagePath)
      expect(existsSync(abs)).toBe(true)
      expect(existsSync(join(root, result.record.id))).toBe(false)

      const read = await service.read(result.record.id)
      expect(read?.bytes.byteLength).toBe(4)

      expect(await service.delete(result.record.id)).toBe(true)
      expect(existsSync(join(artifactsRoot, "upload", artifactId ?? ""))).toBe(false)
    } finally {
      rmSync(artifactsRoot, { recursive: true, force: true })
    }
  })

  it("loads inbound image attachments as base64 with detected mime", async () => {
    const service = createAttachmentService({ store, rootDir: root, env: {} })
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const image = await service.ingest({
      subject: "owner",
      filename: "photo.png",
      mimeType: "image/png",
      bytes: png,
    })
    const text = await service.ingest({
      subject: "owner",
      filename: "notes.txt",
      mimeType: "text/plain",
      bytes: enc("hi"),
    })
    if (!image.ok || !text.ok) throw new Error("ingest failed")

    const loaded = await loadInboundImageData({
      service,
      attachments: [
        { id: image.record.id, mimeType: "image/png", name: "photo.png" },
        { id: text.record.id, name: "notes.txt" },
        { id: "missing-id" },
      ],
      env: {},
    })
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.mimeType).toBe("image/png")
    expect(loaded[0]?.data).toBe(Buffer.from(png).toString("base64"))
  })

  it("caps inbound images and skips oversize bytes", async () => {
    const service = createAttachmentService({ store, rootDir: root, env: {} })
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const first = await service.ingest({
      subject: "owner",
      filename: "a.png",
      mimeType: "image/png",
      bytes: png,
    })
    const second = await service.ingest({
      subject: "owner",
      filename: "b.png",
      mimeType: "image/png",
      bytes: png,
    })
    if (!first.ok || !second.ok) throw new Error("ingest failed")

    const capped = await loadInboundImageData({
      service,
      attachments: [{ id: first.record.id }, { id: second.record.id }],
      env: {},
      maxImages: 1,
    })
    expect(capped).toHaveLength(1)

    const oversize = await loadInboundImageData({
      service,
      attachments: [{ id: first.record.id }],
      env: { BUTLER_V5_IMAGE_MAX_INPUT_BYTES: "4" },
    })
    expect(oversize).toHaveLength(0)
  })

  it("cleans up the file when the DB write fails", async () => {
    const failing: AttachmentStore = {
      create: async () => {
        throw new Error("db down")
      },
      get: async () => null,
      listBySubject: async () => [],
      delete: async () => false,
    }
    const service = createAttachmentService({ store: failing, rootDir: root, env: {} })
    const result = await service.ingest({
      subject: "owner",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("x"),
    })
    expect(result).toMatchObject({ ok: false })
    // 根目录下不应残留任何附件子目录。
    const leftovers = existsSync(root) ? readdirSync(root) : []
    expect(leftovers).toEqual([])
  })
})

describe("attachment helpers", () => {
  it("resolves the root dir from env", () => {
    expect(resolveAttachmentRootDir({ BUTLER_V5_ATTACHMENTS_DIR: "/tmp/x" })).toBe("/tmp/x")
    expect(resolveAttachmentRootDir({})).toContain(".butler/attachments")
  })

  it("formats a bounded inline excerpt", () => {
    const record = {
      id: "a",
      subject: "owner",
      filename: "a.txt",
      mimeType: "text/plain",
      byteSize: 10,
      kind: "document" as const,
      storagePath: "a/a.txt",
      extractedText: "x".repeat(20),
      parseStatus: "parsed" as const,
      parseError: null,
      provenance: {},
      createdAt: 1,
      updatedAt: 1,
    }
    expect(formatAttachmentInline(record, 5)).toBe("[附件] a.txt\nxxxxx…")
    expect(formatAttachmentInline(record, 0)).toBe("")
  })

  it("keeps image metadata when there is no extracted text", () => {
    const record = {
      id: "img-1",
      subject: "owner",
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      byteSize: 10,
      kind: "image" as const,
      storagePath: "img-1/photo.jpg",
      extractedText: "",
      parseStatus: "parsed" as const,
      parseError: null,
      provenance: {},
      createdAt: 1,
      updatedAt: 1,
    }
    expect(formatAttachmentInline(record, 0)).toBe("[图片] photo.jpg attachmentId=img-1")
  })
})
