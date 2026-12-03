/**
 * Phase 15：能力（tool / skill / mcp / plugin）的领域模型。
 *
 * 这里只描述"被管理的能力"，不描述执行细节；执行仍由现有
 * tool-runtime / policy-gate / pi-task-runner 负责。
 */
import type { CapabilityManifest } from "./manifest.js"

export type CapabilityKind = "tool" | "skill" | "mcp" | "plugin"

export type CapabilityExposure = "butler" | "task" | "both"

/** `modified` 表示托管文件在安装后被改动（digest 不一致），仍需人工确认。 */
export type CapabilityStatus = "enabled" | "disabled" | "modified" | "error" | "uninstalled"

export type CapabilitySource =
  | { readonly kind: "builtin" }
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "attachment"; readonly attachmentId: string }
  | { readonly kind: "inline"; readonly content: string }
  | { readonly kind: "registry"; readonly url: string; readonly digest: string }

export type CapabilityScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string }

export interface CapabilityRecord {
  readonly id: string
  readonly kind: CapabilityKind
  readonly name: string
  readonly version: string
  readonly description: string
  readonly source: CapabilitySource
  readonly scope: CapabilityScope
  readonly status: CapabilityStatus
  readonly exposure: CapabilityExposure
  readonly manifest: CapabilityManifest
  readonly digest: string
  readonly installedAt: string
  readonly updatedAt: string
  readonly installedBy: string
  readonly lastError?: string
  /** 升级前的版本快照；供 `/能力 回滚` 恢复。 */
  readonly previousManifest?: CapabilityManifest
  readonly previousDigest?: string
  /** Skill 回滚所需的内容快照；其他类型不落内容。 */
  readonly previousContent?: string
}

export interface CapabilityActor {
  readonly kind: "owner" | "butler"
  readonly subject: string
  readonly conversationId?: string
  readonly projectId?: string
  readonly userId?: string
}

export type CapabilityTarget =
  | { readonly type: "path"; readonly path: string }
  | { readonly type: "attachment"; readonly attachmentId: string; readonly filename?: string }
  | { readonly type: "inline"; readonly content: string; readonly filename?: string }

export interface CapabilityInstallInput {
  readonly kind: CapabilityKind
  readonly name?: string
  readonly target: CapabilityTarget
  readonly scope?: CapabilityScope
  /** 缺省沿用 manifest.exposure。 */
  readonly exposure?: CapabilityExposure
  /** mcp/tool/plugin 可直接给结构；skill 由文件内容解析。 */
  readonly manifest?: CapabilityManifest
  /**
   * 远程 registry 的 pinned digest。提供时必须与本地重算的摘要一致，
   * 否则拒绝安装/升级（供应链校验）。
   */
  readonly expectedDigest?: string
}

export type CapabilityRequestAction =
  | "install"
  | "upgrade"
  | "rollback"
  | "enable"
  | "disable"
  | "uninstall"

export type CapabilityRequestStatus = "pending" | "approved" | "rejected" | "expired"

export interface CapabilityInstallRequestRecord {
  readonly requestId: string
  readonly action: CapabilityRequestAction
  readonly capabilityId: string
  readonly kind: CapabilityKind
  readonly name: string
  readonly scope: CapabilityScope
  readonly payload: unknown
  readonly status: CapabilityRequestStatus
  readonly requestedBy: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly decidedAt?: string
  readonly decidedBy?: string
  readonly reason?: string
}

export type CapabilityRequestOutcome =
  | {
      readonly ok: true
      readonly requestId: string
      readonly status: "pending" | "installed"
      readonly expiresAt: string
      readonly record?: CapabilityRecord
    }
  | { readonly ok: false; readonly reason: string }

export interface CapabilityListFilter {
  readonly kind?: CapabilityKind
  readonly status?: CapabilityStatus
  readonly projectId?: string
}

/** 能力 id 的唯一格式：`<kind>:<name>`。 */
export function capabilityId(kind: CapabilityKind, name: string): string {
  return `${kind}:${name}`
}

/** 名称规范：小写字母/数字开头，仅允许 `.` `_` `-`，2–64 字符。 */
export const CAPABILITY_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/

export function isCapabilityKind(value: unknown): value is CapabilityKind {
  return value === "tool" || value === "skill" || value === "mcp" || value === "plugin"
}

export function isCapabilityExposure(value: unknown): value is CapabilityExposure {
  return value === "butler" || value === "task" || value === "both"
}
