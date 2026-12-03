/**
 * 统一产物服务：文件落盘 + sha256 + DB 元数据 + TTL 清理。
 *
 * 目录结构：`<root>/<source>/<artifactId>/<filename>`。
 * 与附件服务保持松耦合：artifact 是文件与索引的唯一事实来源，附件表只做业务视图。
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve, sep } from "node:path"
import {
  resolveAttachmentLimits,
  sanitizeAttachmentFilename,
  type ArtifactRecord,
  type ArtifactSource,
} from "@butler/domain"
import type {
  ArtifactListInput,
  ArtifactSourceStat,
  ArtifactStore,
} from "@butler/persistence"

const SOURCES: ReadonlySet<string> = new Set(["upload", "generated", "cache"])

const DEFAULT_CACHE_TTL_HOURS = 24
const DEFAULT_GENERATED_TTL_HOURS = 720
const DEFAULT_UPLOAD_TTL_HOURS = 0

export interface ArtifactSaveInput {
  readonly source: ArtifactSource
  readonly filename: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly subject?: string
  readonly conversationId?: string | null
  readonly runId?: string | null
  readonly projectId?: string | null
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ArtifactStatsSummary {
  readonly totalCount: number
  readonly totalBytes: number
  readonly bySource: readonly ArtifactSourceStat[]
  readonly quota: {
    readonly maxTotalBytes: number
    readonly maxFiles: number
  }
}

export interface ArtifactService {
  readonly save: (
    input: ArtifactSaveInput,
  ) => Promise<
    | { readonly ok: true; readonly record: ArtifactRecord }
    | { readonly ok: false; readonly reason: string }
  >
  readonly get: (artifactId: string) => Promise<ArtifactRecord | null>
  readonly list: (input?: ArtifactListInput) => Promise<readonly ArtifactRecord[]>
  readonly stats: () => Promise<ArtifactStatsSummary>
  readonly read: (
    artifactId: string,
  ) => Promise<{ readonly record: ArtifactRecord; readonly bytes: Buffer } | null>
  readonly resolvePath: (
    artifactId: string,
  ) => Promise<{ readonly record: ArtifactRecord; readonly absPath: string } | null>
  readonly delete: (artifactId: string) => Promise<boolean>
  readonly pruneExpired: (
    now?: number,
  ) => Promise<{ readonly deleted: number; readonly failed: number }>
}

export interface ArtifactServiceOptions {
  readonly store: ArtifactStore
  readonly rootDir: string
  readonly env?: NodeJS.ProcessEnv
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

export function resolveArtifactRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env["BUTLER_V5_ARTIFACTS_DIR"] ?? "").trim()
  return raw ? resolve(raw) : resolve(process.cwd(), ".butler", "artifacts")
}

function safeJoin(root: string, relativePath: string): string | null {
  const abs = resolve(root, relativePath)
  return abs === root || abs.startsWith(`${root}${sep}`) ? abs : null
}

function parseTtlHours(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = (env[key] ?? "").trim()
  if (raw === "") return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** 配额：`<=0` 或非数字表示不限。 */
function parseQuota(env: NodeJS.ProcessEnv, key: string): number {
  const raw = (env[key] ?? "").trim()
  if (raw === "") return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function ttlHoursFor(env: NodeJS.ProcessEnv, source: ArtifactSource): number {
  switch (source) {
    case "cache":
      return parseTtlHours(env, "BUTLER_V5_ARTIFACT_CACHE_TTL_HOURS", DEFAULT_CACHE_TTL_HOURS)
    case "generated":
      return parseTtlHours(
        env,
        "BUTLER_V5_ARTIFACT_GENERATED_TTL_HOURS",
        DEFAULT_GENERATED_TTL_HOURS,
      )
    default:
      return parseTtlHours(env, "BUTLER_V5_ARTIFACT_UPLOAD_TTL_HOURS", DEFAULT_UPLOAD_TTL_HOURS)
  }
}

function dirFor(record: { readonly source: string; readonly id: string }): string {
  return `${record.source}/${record.id}`
}

export function createArtifactService(options: ArtifactServiceOptions): ArtifactService {
  const { store } = options
  const env = options.env ?? process.env
  const rootDir = resolve(options.rootDir)
  const maxBytes = resolveAttachmentLimits(env).maxBytes
  const maxTotalBytes = parseQuota(env, "BUTLER_V5_ARTIFACT_MAX_TOTAL_BYTES")
  const maxFiles = parseQuota(env, "BUTLER_V5_ARTIFACT_MAX_FILES")

  const removeDir = async (target: string | null): Promise<void> => {
    if (target === null) return
    await rm(target, { recursive: true, force: true }).catch((error: unknown) => {
      options.logger?.warn("[artifact] file cleanup failed", { target, error })
    })
  }

  const resolvePath = async (
    artifactId: string,
  ): Promise<{ readonly record: ArtifactRecord; readonly absPath: string } | null> => {
    const record = await store.get(artifactId)
    if (!record) return null
    const abs = safeJoin(rootDir, record.storagePath)
    if (abs === null) return null
    return { record, absPath: abs }
  }

  const summarize = async (): Promise<ArtifactStatsSummary> => {
    const bySource = await store.stats()
    let totalCount = 0
    let totalBytes = 0
    for (const item of bySource) {
      totalCount += item.count
      totalBytes += item.bytes
    }
    return { totalCount, totalBytes, bySource, quota: { maxTotalBytes, maxFiles } }
  }

  return {
    async save(input) {
      const source = input.source
      if (!SOURCES.has(source)) return { ok: false, reason: `不支持的产物来源：${source}` }
      const filename = sanitizeAttachmentFilename(input.filename)
      const mimeType = (input.mimeType.split(";")[0] ?? "").trim().toLowerCase()
      if (!mimeType) return { ok: false, reason: "mimeType is required" }
      if (input.bytes.byteLength > maxBytes) {
        return { ok: false, reason: `产物超过大小上限（${maxBytes} 字节）` }
      }
      if (maxTotalBytes > 0 || maxFiles > 0) {
        const summary = await summarize()
        if (maxFiles > 0 && summary.totalCount + 1 > maxFiles) {
          return { ok: false, reason: `产物数量超过上限（${maxFiles}）` }
        }
        if (
          maxTotalBytes > 0 &&
          summary.totalBytes + input.bytes.byteLength > maxTotalBytes
        ) {
          return { ok: false, reason: `产物总大小超过上限（${maxTotalBytes} 字节）` }
        }
      }

      const id = randomUUID()
      const storagePath = `${source}/${id}/${filename}`
      const dir = safeJoin(rootDir, dirFor({ source, id }))
      const abs = safeJoin(rootDir, storagePath)
      if (dir === null || abs === null) return { ok: false, reason: "非法的产物存储路径" }

      await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        await writeFile(abs, input.bytes, { mode: 0o600 })
      } catch (error) {
        await removeDir(dir)
        return {
          ok: false,
          reason: `产物写入失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }

      const nowMs = Date.now()
      const hours = ttlHoursFor(env, source)
      const record: ArtifactRecord = {
        id,
        source,
        subject: (input.subject ?? "").trim(),
        conversationId: input.conversationId ?? null,
        runId: input.runId ?? null,
        projectId: input.projectId ?? null,
        filename,
        mimeType,
        byteSize: input.bytes.byteLength,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
        storagePath,
        metadata: input.metadata ?? {},
        createdAt: nowMs,
        expiresAt: hours > 0 ? nowMs + hours * 3_600_000 : null,
      }

      try {
        await store.create(record)
      } catch (error) {
        await removeDir(dir)
        return {
          ok: false,
          reason: `产物入库失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      return { ok: true, record }
    },

    async get(artifactId) {
      return await store.get(artifactId)
    },

    async list(input = {}) {
      return await store.list(input)
    },

    async stats() {
      return await summarize()
    },

    async resolvePath(artifactId) {
      return await resolvePath(artifactId)
    },

    async read(artifactId) {
      const resolved = await resolvePath(artifactId)
      if (resolved === null) return null
      try {
        return { record: resolved.record, bytes: await readFile(resolved.absPath) }
      } catch (error) {
        options.logger?.warn("[artifact] read failed", { artifactId, error })
        return null
      }
    },

    async delete(artifactId) {
      const record = await store.get(artifactId)
      if (!record) return false
      const deleted = await store.delete(artifactId)
      if (!deleted) return false
      await removeDir(safeJoin(rootDir, dirFor(record)))
      return true
    },

    async pruneExpired(now = Date.now()) {
      const expired = await store.listExpired(now)
      let deleted = 0
      let failed = 0
      for (const record of expired) {
        const removed = await store.delete(record.id)
        if (!removed) {
          failed += 1
          continue
        }
        await removeDir(safeJoin(rootDir, dirFor(record)))
        deleted += 1
      }
      return { deleted, failed }
    },
  }
}
