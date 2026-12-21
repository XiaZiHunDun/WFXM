/**
 * Phase 15：能力管理中心。
 *
 * 唯一写入口：安装请求 → 审批 → 落盘/落库 → 曝光。
 * 执行层（PolicyGate / ScopedGrant / pi-task-runner）保持不变；这里只管理
 * "有哪些能力、是否启用、给谁看"。
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import {
  CAPABILITY_NAME_RE,
  capabilityId,
  parseCapabilityManifest,
  type CapabilityActor,
  type CapabilityExposure,
  type CapabilityInstallInput,
  type CapabilityInstallRequestRecord,
  type CapabilityManifest,
  type CapabilityRecord,
  type CapabilityRequestOutcome,
  type CapabilityScope,
  type CapabilitySource,
  type CapabilityStatus,
} from "@butler/domain/capability.js"
import { capabilityDigest } from "./digest.js"
import {
  DEFAULT_CAPABILITY_POLICY,
  loadCapabilityPolicy,
  normalizeCapabilityPolicy,
  type CapabilityPolicy,
} from "./policy.js"
import type { CapabilityStore } from "@butler/ports/core/capability-store.js"
import { resolveInsideWorkspace } from "../execution/pi-native-tools.js"
import { parseSkillFile } from "../skills/skill-parse.js"
import { createSkillRegistry, type SkillRegistry } from "../skills/skill-registry.js"
import { computeCapabilityExposure, type CapabilityExposureResult } from "./exposure.js"
import { removeManagedSkill, readManagedSkill, writeManagedSkill } from "./installers/skill.js"
import { validateToolPackManifest } from "./installers/tool-pack.js"
import { validateDeclarativePlugin, type CapabilityDependencyRecord } from "./installers/plugin.js"

const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000

export interface CapabilityAuditEvent {
  readonly action: string
  readonly detail: Readonly<Record<string, unknown>>
}

export type CapabilityPolicyUpdateOutcome =
  | {
      readonly ok: true
      readonly policy: CapabilityPolicy
      readonly warnings: readonly string[]
    }
  | { readonly ok: false; readonly reason: string; readonly warnings?: readonly string[] }

/** MCP 运行时由 apps/api 注入；runtime 不直接依赖 MCP 传输实现。 */
export interface CapabilityMcpRuntimePort {
  install(input: {
    readonly serverId: string
    readonly manifest: CapabilityManifest
    readonly scope: CapabilityScope
  }): Promise<void>
  remove(serverId: string): Promise<void>
}

export interface CapabilityManagerOptions {
  readonly store: CapabilityStore
  readonly projects: Readonly<Record<string, string>>
  readonly env: NodeJS.ProcessEnv
  /** 策略文件与全局能力的工作区根。 */
  readonly cwd?: string
  readonly logger?: { warn(message: string, extra?: unknown): void }
  readonly now?: () => Date
  readonly newId?: () => string
  readonly approvalTtlMs?: number
  /** 会话附件读取；未注入时 attachment 来源不可用。 */
  readonly readAttachment?: (
    attachmentId: string,
  ) => Promise<{ readonly filename: string; readonly content: string } | null>
  readonly mcpRuntime?: CapabilityMcpRuntimePort
  /** MCP 清单安全校验（SSRF/私网/token），由 apps/api 提供。 */
  readonly validateMcp?: (manifest: CapabilityManifest) => string | null
  /** 当前可引用的工具名（tool pack 校验）。缺省时跳过存在性检查。 */
  readonly knownToolNames?: () => readonly string[]
  readonly audit?: (event: CapabilityAuditEvent) => Promise<void>
}

export interface CapabilityManager {
  readonly version: number
  list(filter?: {
    readonly kind?: CapabilityRecord["kind"]
    readonly status?: CapabilityStatus
    readonly projectId?: string
  }): readonly CapabilityRecord[]
  get(id: string): CapabilityRecord | null
  listRequests(): Promise<readonly CapabilityInstallRequestRecord[]>
  requestInstall(
    input: CapabilityInstallInput,
    actor: CapabilityActor,
  ): Promise<CapabilityRequestOutcome>
  /** 同 id 重新安装新版本；保留一份上一版快照用于回滚。 */
  upgrade(
    id: string,
    input: CapabilityInstallInput,
    actor: CapabilityActor,
  ): Promise<CapabilityRequestOutcome>
  /** 恢复到上一版快照（只能回滚一步）。 */
  rollback(id: string, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  approve(requestId: string, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  reject(requestId: string, actor: CapabilityActor, reason?: string): Promise<void>
  enable(id: string, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  disable(id: string, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  uninstall(id: string, actor: CapabilityActor): Promise<CapabilityRequestOutcome>
  reload(): Promise<void>
  effectivePolicy(): CapabilityPolicy
  /** 严格校验后写入策略文件；任一字段非法都拒绝落库。 */
  updatePolicy(raw: unknown, actor: CapabilityActor): Promise<CapabilityPolicyUpdateOutcome>
  /** 恢复上一次策略文件快照（只回滚一步）。 */
  rollbackPolicy(actor: CapabilityActor): Promise<CapabilityPolicyUpdateOutcome>
  skillRegistryFor(cwd: string): SkillRegistry
  /** 解析 scope 对应的工作区根（global → cwd，project → 项目根）。 */
  projectRoot(scope: CapabilityScope): string | null
  exposure(input: {
    readonly layer: "butler" | "task"
    readonly projectId?: string
  }): CapabilityExposureResult
  dispose(): Promise<void>
}

interface InstallPayload {
  readonly input: CapabilityInstallInput
  readonly manifest: CapabilityManifest
  readonly scope: CapabilityScope
  readonly source: CapabilitySource
  readonly digest: string
  readonly content?: string
}

/** 升级前的版本快照；skill 额外保存内容。 */
interface PreviousSnapshot {
  readonly manifest: CapabilityManifest
  readonly digest: string
  readonly content?: string
}

function nowIso(now: Date): string {
  return now.toISOString()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sourceOf(input: CapabilityInstallInput): CapabilitySource {
  switch (input.target.type) {
    case "path":
      return { kind: "local", path: input.target.path }
    case "attachment":
      return { kind: "attachment", attachmentId: input.target.attachmentId }
    case "inline":
      return { kind: "inline", content: input.target.content }
  }
}

export function createCapabilityManager(options: CapabilityManagerOptions): CapabilityManager {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => crypto.randomUUID())
  const workspaceRoot = options.cwd ?? process.env["BUTLER_V5_WORKSPACE_ROOT"] ?? process.cwd()
  const logger = options.logger
  const ttlMs =
    options.approvalTtlMs !== undefined && Number.isFinite(options.approvalTtlMs)
      ? options.approvalTtlMs
      : DEFAULT_APPROVAL_TTL_MS

  let policy: CapabilityPolicy = DEFAULT_CAPABILITY_POLICY
  let version = 0
  let records = new Map<string, CapabilityRecord>()
  let registryVersion = -1
  const skillRegistries = new Map<string, SkillRegistry>()
  let queue: Promise<unknown> = Promise.resolve()

  function runSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn)
    queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async function emit(action: string, detail: Readonly<Record<string, unknown>>): Promise<void> {
    if (!options.audit) return
    try {
      await options.audit({ action, detail })
    } catch (error) {
      logger?.warn(`[capabilities] audit emit failed: ${errorMessage(error)}`)
    }
  }

  function projectRootOf(scope: CapabilityScope): string | null {
    if (scope.kind === "global") return workspaceRoot
    return options.projects[scope.projectId] ?? null
  }

  function resolveScope(
    input: CapabilityInstallInput,
    actor: CapabilityActor,
  ): CapabilityScope | string {
    const scope =
      input.scope ??
      (actor.projectId ? { kind: "project" as const, projectId: actor.projectId } : null)
    if (scope === null) return "未指定项目；请先绑定项目或显式指定全局范围"
    if (scope.kind === "project") {
      if (!options.projects[scope.projectId]) return `未知项目 "${scope.projectId}"`
      if (actor.kind === "butler" && actor.projectId !== scope.projectId) {
        return "只能为当前会话绑定的项目安装能力"
      }
    }
    if (scope.kind === "global" && actor.kind !== "owner") {
      return "全局能力只能由 Owner 安装"
    }
    return scope
  }

  function existingConflict(id: string): CapabilityRecord | null {
    const existing = records.get(id)
    if (!existing) return null
    return existing.status === "uninstalled" ? null : existing
  }

  function countInstalled(): number {
    let count = 0
    for (const record of records.values()) {
      if (record.status !== "uninstalled") count += 1
    }
    return count
  }

  function resolveReadRoot(scope: CapabilityScope): string {
    return projectRootOf(scope) ?? workspaceRoot
  }

  async function readTargetContent(
    input: CapabilityInstallInput,
    scope: CapabilityScope,
  ): Promise<{ content: string } | { reason: string }> {
    const maxBytes = policy.skills.maxBytes
    if (input.target.type === "inline") {
      if (Buffer.byteLength(input.target.content, "utf8") > maxBytes) {
        return { reason: `内容超过上限 ${maxBytes} 字节` }
      }
      return { content: input.target.content }
    }
    if (input.target.type === "attachment") {
      if (!options.readAttachment) return { reason: "附件来源未启用" }
      const attachment = await options.readAttachment(input.target.attachmentId)
      if (!attachment) return { reason: `附件 ${input.target.attachmentId} 不存在` }
      if (Buffer.byteLength(attachment.content, "utf8") > maxBytes) {
        return { reason: `附件超过上限 ${maxBytes} 字节` }
      }
      return { content: attachment.content }
    }

    const root = resolveReadRoot(scope)
    const requested = input.target.path
    const candidate = isAbsolute(requested) ? requested : resolve(root, requested)
    const resolved = await resolveInsideWorkspace(root, candidate)
    if (!resolved.ok) return { reason: resolved.reason }
    try {
      const info = await stat(resolved.path)
      if (!info.isFile()) return { reason: "目标不是文件" }
      if (info.size > maxBytes) return { reason: `文件超过上限 ${maxBytes} 字节` }
      return { content: await readFile(resolved.path, "utf8") }
    } catch (error) {
      return { reason: `读取失败：${errorMessage(error)}` }
    }
  }

  function validateKindSpecific(
    manifest: CapabilityManifest,
    scope: CapabilityScope,
  ): string | null {
    if (manifest.kind === "mcp") {
      if (!options.mcpRuntime) return "MCP 运行时未启用"
      const reason = options.validateMcp?.(manifest)
      if (reason) return reason
      if (manifest.mcp?.transport === "stdio" && !policy.mcp.allowStdio) {
        return "stdio 传输默认禁用；设置 BUTLER_V5_MCP_ALLOW_STDIO=1 后重试"
      }
    }
    if (manifest.kind === "tool") {
      const known = options.knownToolNames?.()
      if (known && known.length > 0) {
        const reason = validateToolPackManifest(manifest, known)
        if (reason) return reason
      }
    }
    if (manifest.kind === "plugin") {
      const deps = new Map<string, CapabilityDependencyRecord>()
      for (const record of records.values()) {
        deps.set(record.id, {
          kind: record.kind,
          name: record.name,
          status: record.status,
          manifest: record.manifest,
        })
      }
      return validateDeclarativePlugin(manifest, deps)
    }
    if (manifest.kind === "skill" && scope.kind === "project" && manifest.name.length === 0) {
      return "Skill 名称不能为空"
    }
    return null
  }

  async function buildPayload(
    input: CapabilityInstallInput,
    scope: CapabilityScope,
  ): Promise<InstallPayload | { reason: string }> {
    let manifest: CapabilityManifest
    let content: string | undefined

    if (input.kind === "skill") {
      const read = await readTargetContent(input, scope)
      if ("reason" in read) return read
      const parsed = parseSkillFile(read.content)
      if (!parsed.ok) return { reason: `Skill 解析失败：${parsed.reason}` }
      if (input.name !== undefined && input.name !== parsed.skill.name) {
        return {
          reason: `Skill 名称不一致：manifest/name="${input.name}"，文件内为 "${parsed.skill.name}"`,
        }
      }
      manifest = {
        schemaVersion: 1,
        kind: "skill",
        name: parsed.skill.name,
        version: input.manifest?.version ?? "1.0.0",
        description: parsed.skill.description,
        exposure: input.exposure ?? input.manifest?.exposure ?? "both",
        ...(input.manifest?.delegatable === undefined
          ? {}
          : { delegatable: input.manifest.delegatable }),
        skill: { entry: "SKILL.md" },
      }
      content = read.content
    } else {
      let rawManifest: unknown = input.manifest
      if (rawManifest === undefined) {
        // 对话/附件安装：允许直接给一个 manifest JSON 文件。
        const read = await readTargetContent(input, scope)
        if ("reason" in read) return read
        try {
          rawManifest = JSON.parse(read.content) as unknown
        } catch {
          return { reason: "manifest JSON 解析失败" }
        }
      }
      const parsed = parseCapabilityManifest(rawManifest, {
        allowCodeExecution: policy.plugins.allowCodeExecution,
      })
      if (!parsed.ok) return { reason: parsed.reason }
      manifest = parsed.manifest
      if (manifest.kind !== input.kind) {
        return { reason: `manifest.kind=${manifest.kind} 与安装类型 ${input.kind} 不一致` }
      }
      if (input.name !== undefined && input.name !== manifest.name) {
        return { reason: `安装名称与 manifest.name 不一致` }
      }
    }

    if (!CAPABILITY_NAME_RE.test(manifest.name))
      return { reason: `非法能力名称 "${manifest.name}"` }
    const kindSpecific = validateKindSpecific(manifest, scope)
    if (kindSpecific) return { reason: kindSpecific }

    const exposure: CapabilityExposure = input.exposure ?? manifest.exposure
    const normalizedManifest: CapabilityManifest = { ...manifest, exposure }
    const digest = capabilityDigest(normalizedManifest, content ?? null)
    if (input.expectedDigest !== undefined && input.expectedDigest !== digest) {
      return { reason: "能力摘要不匹配，拒绝安装" }
    }
    return {
      input,
      manifest: normalizedManifest,
      scope,
      source: sourceOf(input),
      digest,
      ...(content === undefined ? {} : { content }),
    }
  }

  async function installRecord(
    payload: InstallPayload,
    actor: CapabilityActor,
    snapshot?: PreviousSnapshot,
  ): Promise<CapabilityRecord> {
    const { manifest, scope, digest } = payload
    const timestamp = nowIso(now())
    if (manifest.kind === "skill") {
      const root = projectRootOf(scope)
      if (!root) throw new Error(`未知项目 ${scope.kind === "project" ? scope.projectId : ""}`)
      if (payload.content === undefined) throw new Error("Skill 内容缺失")
      await writeManagedSkill({ projectRoot: root, name: manifest.name, content: payload.content })
    } else if (manifest.kind === "mcp") {
      if (!options.mcpRuntime) throw new Error("MCP 运行时未启用")
      await options.mcpRuntime.install({
        serverId: manifest.mcp?.serverId ?? manifest.name,
        manifest,
        scope,
      })
    }

    const id = capabilityId(manifest.kind, manifest.name)
    const previous = records.get(id)
    const record: CapabilityRecord = {
      id,
      kind: manifest.kind,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      source: payload.source,
      scope,
      status: "enabled",
      exposure: manifest.exposure,
      manifest,
      digest,
      installedAt: previous?.installedAt ?? timestamp,
      updatedAt: timestamp,
      installedBy: actor.subject,
      ...(snapshot === undefined
        ? {}
        : {
            previousManifest: snapshot.manifest,
            previousDigest: snapshot.digest,
            ...(snapshot.content === undefined ? {} : { previousContent: snapshot.content }),
          }),
    }
    await options.store.upsert(record)
    records.set(id, record)
    version += 1
    return record
  }

  /**
   * 升级前的快照。Skill 需要读回托管文件内容，否则回滚无法还原；
   * 读取失败时只记 manifest/digest，回滚会显式拒绝。
   */
  async function snapshotOf(record: CapabilityRecord): Promise<PreviousSnapshot> {
    const base: PreviousSnapshot = { manifest: record.manifest, digest: record.digest }
    if (record.kind !== "skill") return base
    const root = projectRootOf(record.scope)
    if (!root) return base
    const content = await readManagedSkill({ projectRoot: root, name: record.name })
    return content === null ? base : { ...base, content }
  }

  async function applyAction(
    action: "install" | "upgrade" | "rollback" | "enable" | "disable" | "uninstall",
    payload: InstallPayload | null,
    record: CapabilityRecord | null,
    actor: CapabilityActor,
  ): Promise<CapabilityRequestOutcome> {
    if (action === "install") {
      if (!payload) return { ok: false, reason: "安装请求缺少载荷" }
      const conflict = existingConflict(capabilityId(payload.manifest.kind, payload.manifest.name))
      if (conflict) {
        return { ok: false, reason: `能力 ${conflict.id} 已安装；请先卸载或停用` }
      }
      if (countInstalled() >= policy.install.maxInstalled) {
        return { ok: false, reason: `已安装能力达到上限 ${policy.install.maxInstalled}` }
      }
      const installed = await installRecord(payload, actor)
      await emit("capability.installed", {
        id: installed.id,
        kind: installed.kind,
        scope: installed.scope,
        digest: installed.digest,
        actor: actor.kind,
      })
      return {
        ok: true,
        requestId: "",
        status: "installed",
        expiresAt: nowIso(now()),
        record: installed,
      }
    }

    if (action === "upgrade") {
      if (!payload || !record) return { ok: false, reason: "升级请求缺少载荷" }
      if (payload.manifest.kind !== record.kind || payload.manifest.name !== record.name) {
        return { ok: false, reason: "升级必须保持能力类型与名称不变" }
      }
      const snapshot = await snapshotOf(record)
      const upgraded = await installRecord(payload, actor, snapshot)
      await emit("capability.upgraded", {
        id: upgraded.id,
        version: upgraded.version,
        digest: upgraded.digest,
        actor: actor.kind,
      })
      return {
        ok: true,
        requestId: "",
        status: "installed",
        expiresAt: nowIso(now()),
        record: upgraded,
      }
    }

    if (action === "rollback") {
      if (!record) return { ok: false, reason: "能力不存在" }
      const manifest = record.previousManifest
      const digest = record.previousDigest
      if (!manifest || !digest) return { ok: false, reason: `${record.id} 没有可回滚的上一版` }
      if (manifest.kind === "skill" && record.previousContent === undefined) {
        return { ok: false, reason: "上一版 Skill 缺少内容快照，无法回滚；请重新安装旧版本" }
      }
      const restored = await installRecord(
        {
          input: { kind: manifest.kind, target: { type: "inline", content: "" } },
          manifest,
          scope: record.scope,
          source: record.source,
          digest,
          ...(record.previousContent === undefined ? {} : { content: record.previousContent }),
        },
        actor,
      )
      await emit("capability.rolled_back", {
        id: restored.id,
        version: restored.version,
        digest: restored.digest,
        actor: actor.kind,
      })
      return {
        ok: true,
        requestId: "",
        status: "installed",
        expiresAt: nowIso(now()),
        record: restored,
      }
    }

    if (!record) return { ok: false, reason: "能力不存在" }
    const timestamp = nowIso(now())
    if (action === "uninstall") {
      const root = projectRootOf(record.scope)
      if (record.kind === "skill" && root) {
        const removed = await removeManagedSkill({ projectRoot: root, name: record.name })
        if (!removed) return { ok: false, reason: "拒绝删除托管目录之外的文件" }
      }
      if (record.kind === "mcp" && options.mcpRuntime) {
        await options.mcpRuntime.remove(record.manifest.mcp?.serverId ?? record.name)
      }
      const next: CapabilityRecord = {
        ...record,
        status: "uninstalled",
        updatedAt: timestamp,
      }
      await options.store.upsert(next)
      records.set(next.id, next)
      version += 1
      await emit("capability.uninstalled", {
        id: record.id,
        kind: record.kind,
        actor: actor.kind,
      })
    } else if (action === "enable" || action === "disable") {
      if (action === "enable" && record.kind === "mcp" && options.mcpRuntime) {
        await options.mcpRuntime.install({
          serverId: record.manifest.mcp?.serverId ?? record.name,
          manifest: record.manifest,
          scope: record.scope,
        })
      }
      if (action === "disable" && record.kind === "mcp" && options.mcpRuntime) {
        await options.mcpRuntime.remove(record.manifest.mcp?.serverId ?? record.name)
      }
      const next: CapabilityRecord = {
        ...record,
        status: action === "enable" ? "enabled" : "disabled",
        updatedAt: timestamp,
      }
      await options.store.upsert(next)
      records.set(next.id, next)
      version += 1
      await emit(action === "enable" ? "capability.enabled" : "capability.disabled", {
        id: record.id,
        kind: record.kind,
        actor: actor.kind,
      })
    }
    return { ok: true, requestId: "", status: "installed", expiresAt: timestamp }
  }

  async function stageRequest(input: {
    readonly action: CapabilityInstallRequestRecord["action"]
    readonly id: string
    readonly name: string
    readonly kind: CapabilityRecord["kind"]
    readonly scope: CapabilityScope
    readonly payload: unknown
    readonly actor: CapabilityActor
  }): Promise<CapabilityRequestOutcome> {
    const requestId = newId()
    const createdAt = now()
    const expiresAt = new Date(createdAt.getTime() + ttlMs)
    const request: CapabilityInstallRequestRecord = {
      requestId,
      action: input.action,
      capabilityId: input.id,
      kind: input.kind,
      name: input.name,
      scope: input.scope,
      // jsonb 列 NOT NULL：启停/卸载没有载荷时落空对象。
      payload: input.payload ?? {},
      status: "pending",
      requestedBy: input.actor.subject,
      createdAt: nowIso(createdAt),
      expiresAt: nowIso(expiresAt),
    }
    await options.store.createRequest(request)
    await emit("capability.install_requested", {
      requestId,
      action: input.action,
      id: input.id,
      actor: input.actor.kind,
    })
    return {
      ok: true,
      requestId,
      status: "pending",
      expiresAt: request.expiresAt,
    }
  }

  function policyFilePath(): string {
    const projectPath = join(workspaceRoot, ".butler", "capabilities.json")
    const envRaw = (options.env["BUTLER_V5_CAPABILITY_POLICY_PATH"] ?? "").trim()
    const envPath = envRaw.length > 0 ? resolve(envRaw) : null
    if (existsSync(projectPath)) return projectPath
    if (envPath !== null && existsSync(envPath)) return envPath
    return envPath ?? projectPath
  }

  async function writePolicyFile(path: string, next: CapabilityPolicy): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    try {
      const previous = await readFile(path, "utf8")
      await writeFile(`${path}.bak`, previous, { encoding: "utf8", mode: 0o600 })
    } catch {
      // 首次写入没有上一版，跳过备份。
    }
    const temp = `${path}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
    await rename(temp, path)
  }

  async function reloadPolicyOnly(): Promise<void> {
    const loaded = loadCapabilityPolicy({ cwd: workspaceRoot, env: options.env })
    policy = loaded.policy
    for (const warning of loaded.warnings) logger?.warn(`[capabilities] ${warning}`)
    version += 1
    skillRegistries.clear()
    registryVersion = -1
  }

  function validatePolicyInput(raw: unknown): CapabilityPolicyUpdateOutcome {
    const normalized = normalizeCapabilityPolicy(raw)
    if (normalized.warnings.length > 0) {
      return {
        ok: false,
        reason: `策略校验失败：${normalized.warnings.join("；")}`,
        warnings: normalized.warnings,
      }
    }
    return { ok: true, policy: normalized.policy, warnings: [] }
  }

  return {
    get version() {
      return version
    },

    list(filter = {}) {
      let items = [...records.values()]
      if (filter.kind !== undefined) items = items.filter((r) => r.kind === filter.kind)
      if (filter.status !== undefined) items = items.filter((r) => r.status === filter.status)
      if (filter.projectId !== undefined) {
        items = items.filter(
          (r) => r.scope.kind === "global" || r.scope.projectId === filter.projectId,
        )
      }
      return items.sort((a, b) => a.id.localeCompare(b.id))
    },

    get(id) {
      return records.get(id) ?? null
    },

    async listRequests() {
      return options.store.listRequests("pending")
    },

    async requestInstall(input, actor) {
      return runSerial(async () => {
        if (!policy.enabledKinds.includes(input.kind)) {
          return { ok: false, reason: `当前策略不允许安装 ${input.kind} 能力` }
        }
        const sourceKind =
          input.target.type === "path"
            ? "local"
            : input.target.type === "attachment"
              ? "attachment"
              : "inline"
        if (!policy.install.allowSources.includes(sourceKind)) {
          return { ok: false, reason: `当前策略不允许 ${sourceKind} 来源` }
        }
        const scope = resolveScope(input, actor)
        if (typeof scope === "string") return { ok: false, reason: scope }
        const built = await buildPayload(input, scope)
        if ("reason" in built) return { ok: false, reason: built.reason }
        const id = capabilityId(built.manifest.kind, built.manifest.name)
        const conflict = existingConflict(id)
        if (conflict) {
          return { ok: false, reason: `能力 ${id} 已存在；请先卸载` }
        }
        if (!policy.install.requireApproval) {
          return applyAction("install", built, null, actor)
        }
        return stageRequest({
          action: "install",
          id,
          name: built.manifest.name,
          kind: built.manifest.kind,
          scope,
          payload: built,
          actor,
        })
      })
    },

    async upgrade(id, input, actor) {
      return runSerial(async () => {
        const record = records.get(id)
        if (!record) return { ok: false, reason: `能力 ${id} 不存在` }
        if (record.status === "uninstalled") return { ok: false, reason: `${id} 已卸载` }
        if (input.kind !== record.kind) {
          return { ok: false, reason: `升级类型必须保持 ${record.kind}` }
        }
        if (record.scope.kind === "global" && actor.kind !== "owner") {
          return { ok: false, reason: "全局能力只能由 Owner 升级" }
        }
        if (
          record.scope.kind === "project" &&
          actor.kind === "butler" &&
          actor.projectId !== record.scope.projectId
        ) {
          return { ok: false, reason: "只能升级当前会话绑定项目的能力" }
        }
        if (!policy.enabledKinds.includes(input.kind)) {
          return { ok: false, reason: `当前策略不允许安装 ${input.kind} 能力` }
        }
        const sourceKind =
          input.target.type === "path"
            ? "local"
            : input.target.type === "attachment"
              ? "attachment"
              : "inline"
        if (!policy.install.allowSources.includes(sourceKind)) {
          return { ok: false, reason: `当前策略不允许 ${sourceKind} 来源` }
        }
        const built = await buildPayload({ ...input, scope: record.scope }, record.scope)
        if ("reason" in built) return { ok: false, reason: built.reason }
        if (capabilityId(built.manifest.kind, built.manifest.name) !== id) {
          return { ok: false, reason: "升级必须保持能力类型与名称不变" }
        }
        if (!policy.install.requireApproval) return applyAction("upgrade", built, record, actor)
        return stageRequest({
          action: "upgrade",
          id,
          name: record.name,
          kind: record.kind,
          scope: record.scope,
          payload: built,
          actor,
        })
      })
    },

    async rollback(id, actor) {
      return runSerial(async () => {
        const record = records.get(id)
        if (!record) return { ok: false, reason: `能力 ${id} 不存在` }
        if (record.status === "uninstalled") return { ok: false, reason: `${id} 已卸载` }
        if (!record.previousManifest || !record.previousDigest) {
          return { ok: false, reason: `${id} 没有可回滚的上一版` }
        }
        if (record.scope.kind === "global" && actor.kind !== "owner") {
          return { ok: false, reason: "全局能力只能由 Owner 回滚" }
        }
        if (
          record.scope.kind === "project" &&
          actor.kind === "butler" &&
          actor.projectId !== record.scope.projectId
        ) {
          return { ok: false, reason: "只能回滚当前会话绑定项目的能力" }
        }
        if (!policy.install.requireApproval) return applyAction("rollback", null, record, actor)
        return stageRequest({
          action: "rollback",
          id,
          name: record.name,
          kind: record.kind,
          scope: record.scope,
          payload: null,
          actor,
        })
      })
    },

    async approve(requestId, actor) {
      return runSerial(async () => {
        const request = await options.store.getRequest(requestId)
        if (!request) return { ok: false, reason: `请求 ${requestId} 不存在` }
        if (request.status !== "pending")
          return { ok: false, reason: `请求状态为 ${request.status}` }
        const current = now()
        if (current.getTime() > Date.parse(request.expiresAt)) {
          await options.store.decideRequest({
            requestId,
            status: "expired",
            decidedBy: actor.subject,
            reason: "expired",
            now: current,
          })
          await emit("capability.install_expired", { requestId })
          return { ok: false, reason: "请求已过期，请重新发起" }
        }

        if (request.action === "install" || request.action === "upgrade") {
          const payload = request.payload as InstallPayload
          const target =
            request.action === "upgrade" ? (records.get(request.capabilityId) ?? null) : null
          if (request.action === "upgrade" && target === null) {
            await options.store.decideRequest({
              requestId,
              status: "rejected",
              decidedBy: actor.subject,
              reason: "capability missing",
              now: current,
            })
            return { ok: false, reason: `能力 ${request.capabilityId} 不存在` }
          }
          // 批准前重算：文件或 manifest 被替换必须拒绝。
          const rebuilt = await buildPayload(payload.input, payload.scope)
          if ("reason" in rebuilt) {
            await options.store.decideRequest({
              requestId,
              status: "rejected",
              decidedBy: actor.subject,
              reason: rebuilt.reason,
              now: current,
            })
            return { ok: false, reason: rebuilt.reason }
          }
          if (rebuilt.digest !== payload.digest) {
            await options.store.decideRequest({
              requestId,
              status: "rejected",
              decidedBy: actor.subject,
              reason: "digest changed",
              now: current,
            })
            await emit("capability.install_rejected", { requestId, reason: "digest_changed" })
            return { ok: false, reason: "安装内容在确认前发生变化，已拒绝；请重新发起" }
          }
          let outcome: CapabilityRequestOutcome
          try {
            outcome = await applyAction(request.action, rebuilt, target, actor)
          } catch (error) {
            return { ok: false, reason: errorMessage(error) }
          }
          if (!outcome.ok) return outcome
          await options.store.decideRequest({
            requestId,
            status: "approved",
            decidedBy: actor.subject,
            now: current,
          })
          await emit(
            request.action === "upgrade"
              ? "capability.upgrade_approved"
              : "capability.install_approved",
            { requestId, id: request.capabilityId },
          )
          return outcome
        }

        const record = records.get(request.capabilityId) ?? null
        if (!record) return { ok: false, reason: `能力 ${request.capabilityId} 不存在` }
        let outcome: CapabilityRequestOutcome
        try {
          outcome = await applyAction(request.action, null, record, actor)
        } catch (error) {
          return { ok: false, reason: errorMessage(error) }
        }
        if (!outcome.ok) return outcome
        await options.store.decideRequest({
          requestId,
          status: "approved",
          decidedBy: actor.subject,
          now: current,
        })
        return outcome
      })
    },

    async reject(requestId, actor, reason) {
      await runSerial(async () => {
        await options.store.decideRequest({
          requestId,
          status: "rejected",
          decidedBy: actor.subject,
          ...(reason === undefined ? {} : { reason }),
          now: now(),
        })
        await emit("capability.install_rejected", { requestId, actor: actor.kind })
      })
    },

    async enable(id, actor) {
      return runSerial(async () => {
        const record = records.get(id)
        if (!record) return { ok: false, reason: `能力 ${id} 不存在` }
        if (record.status === "enabled") return { ok: false, reason: `${id} 已启用` }
        if (record.status === "uninstalled") return { ok: false, reason: `${id} 已卸载` }
        if (!policy.install.requireApproval) return applyAction("enable", null, record, actor)
        return stageRequest({
          action: "enable",
          id,
          name: record.name,
          kind: record.kind,
          scope: record.scope,
          payload: null,
          actor,
        })
      })
    },

    async disable(id, actor) {
      return runSerial(async () => {
        const record = records.get(id)
        if (!record) return { ok: false, reason: `能力 ${id} 不存在` }
        if (record.status === "disabled") return { ok: false, reason: `${id} 已停用` }
        if (record.status === "uninstalled") return { ok: false, reason: `${id} 已卸载` }
        if (!policy.install.requireApproval) return applyAction("disable", null, record, actor)
        return stageRequest({
          action: "disable",
          id,
          name: record.name,
          kind: record.kind,
          scope: record.scope,
          payload: null,
          actor,
        })
      })
    },

    async uninstall(id, actor) {
      return runSerial(async () => {
        const record = records.get(id)
        if (!record) return { ok: false, reason: `能力 ${id} 不存在` }
        if (record.status === "uninstalled") return { ok: false, reason: `${id} 已卸载` }
        if (!policy.install.requireApproval) return applyAction("uninstall", null, record, actor)
        return stageRequest({
          action: "uninstall",
          id,
          name: record.name,
          kind: record.kind,
          scope: record.scope,
          payload: null,
          actor,
        })
      })
    },

    async reload() {
      const loaded = loadCapabilityPolicy({ cwd: workspaceRoot, env: options.env })
      policy = loaded.policy
      for (const warning of loaded.warnings) logger?.warn(`[capabilities] ${warning}`)
      const rows = await options.store.list()
      const next = new Map<string, CapabilityRecord>()
      for (const row of rows) next.set(row.id, row)
      records = next
      skillRegistries.clear()
      registryVersion = -1
      version += 1
    },

    effectivePolicy() {
      return policy
    },

    async updatePolicy(raw, actor) {
      if (actor.kind !== "owner") return { ok: false, reason: "只有 Owner 可以修改能力策略" }
      const validated = validatePolicyInput(raw)
      if (!validated.ok) return validated
      const path = policyFilePath()
      try {
        await writePolicyFile(path, validated.policy)
        await reloadPolicyOnly()
        await emit("capability.policy.updated", { actor: actor.subject, path })
        return { ok: true, policy, warnings: [] }
      } catch (error) {
        return { ok: false, reason: `写入能力策略失败：${errorMessage(error)}` }
      }
    },

    async rollbackPolicy(actor) {
      if (actor.kind !== "owner") return { ok: false, reason: "只有 Owner 可以回滚能力策略" }
      const path = policyFilePath()
      let raw: unknown
      try {
        raw = JSON.parse(await readFile(`${path}.bak`, "utf8")) as unknown
      } catch {
        return { ok: false, reason: "没有可回滚的策略快照" }
      }
      const validated = validatePolicyInput(raw)
      if (!validated.ok) return validated
      try {
        await writePolicyFile(path, validated.policy)
        await reloadPolicyOnly()
        await emit("capability.policy.rolled_back", { actor: actor.subject, path })
        return { ok: true, policy, warnings: [] }
      } catch (error) {
        return { ok: false, reason: `回滚能力策略失败：${errorMessage(error)}` }
      }
    },

    skillRegistryFor(cwd) {
      if (registryVersion !== version) {
        skillRegistries.clear()
        registryVersion = version
      }
      let registry = skillRegistries.get(cwd)
      if (!registry) {
        registry = createSkillRegistry({ cwd, ...(logger === undefined ? {} : { logger }) })
        skillRegistries.set(cwd, registry)
      }
      return registry
    },

    projectRoot(scope) {
      return projectRootOf(scope)
    },

    exposure(input) {
      return computeCapabilityExposure([...records.values()], policy, input)
    },

    async dispose() {
      skillRegistries.clear()
    },
  }
}
