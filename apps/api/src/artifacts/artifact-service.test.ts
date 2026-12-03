import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ArtifactStore } from "@butler/persistence"
import { createArtifactStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createArtifactService, resolveArtifactRootDir } from "./artifact-service.js"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

describe("createArtifactService", () => {
  let root: string
  let db: TestDb
  let store: ArtifactStore

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "artifacts-"))
    db = await makeTestDb()
    store = createArtifactStore(db.db)
  })

  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("writes the file, hashes bytes and indexes metadata", async () => {
    const service = createArtifactService({ store, rootDir: root, env: {} })
    const bytes = enc("hello artifact")
    const result = await service.save({
      source: "upload",
      subject: "owner",
      filename: "../../notes.txt",
      mimeType: "text/plain; charset=utf-8",
      bytes,
      metadata: { kind: "attachment" },
    })
    if (!result.ok) throw new Error(result.reason)

    expect(result.record.filename).toBe("notes.txt")
    expect(result.record.mimeType).toBe("text/plain")
    expect(result.record.storagePath).toBe(`upload/${result.record.id}/notes.txt`)
    expect(result.record.sha256).toBe(createHash("sha256").update(bytes).digest("hex"))
    expect(result.record.expiresAt).toBeNull()

    const abs = join(root, result.record.storagePath)
    expect(existsSync(abs)).toBe(true)
    expect(readFileSync(abs, "utf8")).toBe("hello artifact")
    expect(await service.get(result.record.id)).toMatchObject({ metadata: { kind: "attachment" } })

    const found = await service.resolvePath(result.record.id)
    expect(found?.absPath).toBe(abs)
    const read = await service.read(result.record.id)
    expect(read?.bytes.toString("utf8")).toBe("hello artifact")
  })

  it("applies cache TTL and prunes expired files", async () => {
    const service = createArtifactService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ARTIFACT_CACHE_TTL_HOURS: "1" },
    })
    const result = await service.save({
      source: "cache",
      filename: "voice.silk",
      mimeType: "audio/silk",
      bytes: enc("x"),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.expiresAt).not.toBeNull()

    const abs = join(root, result.record.storagePath)
    expect(existsSync(abs)).toBe(true)

    const future = Date.now() + 2 * 3_600_000
    expect(await service.pruneExpired(future)).toEqual({ deleted: 1, failed: 0 })
    expect(existsSync(abs)).toBe(false)
    expect(await service.get(result.record.id)).toBeNull()
  })

  it("does not expire records when TTL <= 0", async () => {
    const service = createArtifactService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ARTIFACT_GENERATED_TTL_HOURS: "0" },
    })
    const result = await service.save({
      source: "generated",
      filename: "a.png",
      mimeType: "image/png",
      bytes: enc("png"),
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.record.expiresAt).toBeNull()
    expect(await service.pruneExpired(Date.now() + 10 * 3_600_000)).toEqual({
      deleted: 0,
      failed: 0,
    })
  })

  it("deletes the row and the stored directory", async () => {
    const service = createArtifactService({ store, rootDir: root, env: {} })
    const result = await service.save({
      source: "generated",
      filename: "a.png",
      mimeType: "image/png",
      bytes: enc("png"),
    })
    if (!result.ok) throw new Error(result.reason)
    const dir = join(root, "generated", result.record.id)
    expect(existsSync(dir)).toBe(true)

    expect(await service.delete(result.record.id)).toBe(true)
    expect(existsSync(dir)).toBe(false)
    expect(await service.get(result.record.id)).toBeNull()
    expect(await service.delete(result.record.id)).toBe(false)
  })

  it("lists artifacts and aggregates stats", async () => {
    const service = createArtifactService({ store, rootDir: root, env: {} })
    const first = await service.save({
      source: "upload",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("abc"),
    })
    if (!first.ok) throw new Error(first.reason)

    expect((await service.list()).map((item) => item.id)).toEqual([first.record.id])
    expect(await service.list({ source: "generated" })).toHaveLength(0)
    expect((await service.list({ sha256: first.record.sha256 })).map((item) => item.id)).toEqual([
      first.record.id,
    ])

    const stats = await service.stats()
    expect(stats.totalCount).toBe(1)
    expect(stats.totalBytes).toBe(3)
    expect(stats.bySource).toEqual([{ source: "upload", count: 1, bytes: 3 }])
    expect(stats.quota).toEqual({ maxTotalBytes: 0, maxFiles: 0 })
  })

  it("enforces file-count and total-byte quotas", async () => {
    const byCount = createArtifactService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ARTIFACT_MAX_FILES: "1" },
    })
    const first = await byCount.save({
      source: "upload",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("abc"),
    })
    expect(first.ok).toBe(true)
    const second = await byCount.save({
      source: "upload",
      filename: "b.txt",
      mimeType: "text/plain",
      bytes: enc("def"),
    })
    expect(second).toMatchObject({ ok: false })

    const byBytes = createArtifactService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ARTIFACT_MAX_TOTAL_BYTES: "4" },
    })
    expect(
      await byBytes.save({
        source: "cache",
        filename: "c.bin",
        mimeType: "application/octet-stream",
        bytes: enc("12345"),
      }),
    ).toMatchObject({ ok: false })
  })

  it("rejects invalid source, empty mime and oversize bytes", async () => {
    const service = createArtifactService({
      store,
      rootDir: root,
      env: { BUTLER_V5_ATTACHMENT_MAX_BYTES: "4" },
    })
    expect(
      await service.save({
        source: "other" as never,
        filename: "a.txt",
        mimeType: "text/plain",
        bytes: enc("ok"),
      }),
    ).toMatchObject({ ok: false })
    expect(
      await service.save({ source: "upload", filename: "a.txt", mimeType: "", bytes: enc("ok") }),
    ).toMatchObject({ ok: false })
    expect(
      await service.save({
        source: "upload",
        filename: "a.txt",
        mimeType: "text/plain",
        bytes: enc("too big"),
      }),
    ).toMatchObject({ ok: false })
  })

  it("rolls back the file when the DB write fails", async () => {
    const failing: ArtifactStore = {
      create: async () => {
        throw new Error("db down")
      },
      get: async () => null,
      list: async () => [],
      delete: async () => false,
      listExpired: async () => [],
    }
    const service = createArtifactService({ store: failing, rootDir: root, env: {} })
    const result = await service.save({
      source: "upload",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("x"),
    })
    expect(result).toMatchObject({ ok: false })
    const uploadDir = join(root, "upload")
    expect(existsSync(uploadDir) ? readdirSync(uploadDir) : []).toEqual([])
  })
})

describe("resolveArtifactRootDir", () => {
  it("uses env override or the default .butler/artifacts", () => {
    expect(resolveArtifactRootDir({ BUTLER_V5_ARTIFACTS_DIR: "/tmp/artifacts" })).toBe(
      "/tmp/artifacts",
    )
    expect(resolveArtifactRootDir({})).toContain(".butler/artifacts")
  })
})
