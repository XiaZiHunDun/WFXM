/**
 * 产物域：用户上传、Agent 生成、频道缓存三类文件的统一元数据。
 *
 * 只放纯类型；文件读写与 TTL 清理在 apps/api 的 ArtifactService。
 */

export type ArtifactSource = "upload" | "generated" | "cache"

export interface ArtifactRecord {
  readonly id: string
  readonly source: ArtifactSource
  readonly subject: string
  readonly conversationId: string | null
  readonly runId: string | null
  readonly projectId: string | null
  readonly filename: string
  readonly mimeType: string
  readonly byteSize: number
  readonly sha256: string
  /** 相对 artifacts root 的路径：`<source>/<artifactId>/<filename>`。 */
  readonly storagePath: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly createdAt: number
  /** 过期时间（epoch ms）；null 表示永不清理。 */
  readonly expiresAt: number | null
}
