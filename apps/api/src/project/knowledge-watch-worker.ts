/**
 * Opt-in Project Knowledge sources watch worker (K1.1).
 */
import {
  isProjectKnowledgeWatchEnabled,
  loadProjectKnowledgeSourcesFromEnv,
  parseProjectKnowledgeWatchConfig,
  type ProjectKnowledgeWatchConfig,
} from "./knowledge-sources-config.js"
import type { ProjectKnowledgeSourcesManifest } from "@butler/domain/knowledge/project-knowledge-sources.js"
import { resolveProjectKnowledgeInboundProjectId } from "@butler/domain/knowledge/project-knowledge.js"
import { syncProjectKnowledgeFromManifest } from "./knowledge-sync.js"
import type { Wiring } from "../bootstrap/wiring.js"

export type ProjectKnowledgeWatchLogger = {
  readonly info: (msg: string, ...args: unknown[]) => void
  readonly warn: (msg: string, ...args: unknown[]) => void
  readonly error: (msg: string, ...args: unknown[]) => void
}

export type ProjectKnowledgeWatchHandle = {
  readonly stop: () => void
}

const defaultLogger: ProjectKnowledgeWatchLogger = {
  info: (msg, ...args) => {
    // D63 T5 (audit #9 F-07 sibling): info → console.info, not stderr.
    // See candidate-expires-sweeper.ts:44 for rationale.
    // eslint-disable-next-line no-console -- operator log
    console.info(msg, ...args)
  },
  warn: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.warn(msg, ...args)
  },
  error: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.error(msg, ...args)
  },
}

export async function runProjectKnowledgeWatchTick(args: {
  readonly wiring: Wiring
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly logger?: ProjectKnowledgeWatchLogger
  /** 仅同步该 PK 项目（manifest.projects 的 key）；省略时同步整个 manifest。 */
  readonly projectId?: string
}): Promise<{
  readonly ok: boolean
  readonly reason?: string
  readonly stats?: Awaited<ReturnType<typeof syncProjectKnowledgeFromManifest>>
}> {
  const env = args.env ?? process.env
  const cwd = args.cwd ?? process.cwd()
  const logger = args.logger ?? defaultLogger
  const loaded = loadProjectKnowledgeSourcesFromEnv(env, cwd)
  if (loaded.kind === "none") {
    return { ok: false, reason: "未配置项目知识库源清单" }
  }
  if (loaded.kind === "error") {
    return { ok: false, reason: loaded.reason }
  }
  let manifest: ProjectKnowledgeSourcesManifest = loaded.manifest
  if (args.projectId !== undefined) {
    const entry = loaded.manifest.projects[args.projectId]
    if (entry === undefined) {
      return { ok: false, reason: `项目不在项目知识库源清单：${args.projectId}` }
    }
    manifest = { ...loaded.manifest, projects: { [args.projectId]: entry } }
  }
  const stats = await syncProjectKnowledgeFromManifest({
    wiring: args.wiring,
    manifest,
    env,
  })
  if (stats.errors.length > 0) {
    logger.warn(
      `[project-knowledge-watch] sync errors=${stats.errors.length}`,
      stats.errors.slice(0, 3),
    )
  }
  logger.info(
    `[project-knowledge-watch] scanned=${stats.scanned} created=${stats.created} updated=${stats.updated} skipped=${stats.skipped}`,
  )
  return { ok: true, stats }
}

/**
 * PK 切项目时立即触发一次该项目范围的 watch tick（不阻塞切换回复）。
 * 仅在显式开启 watch 时生效；项目 ID 经 INBOUND_MAP 映射到 PK 项目键。
 */
export function triggerProjectKnowledgeWatchOnSwitch(args: {
  readonly wiring: Wiring
  readonly projectId: string
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly logger?: ProjectKnowledgeWatchLogger
}): void {
  const env = args.env ?? process.env
  if (!isProjectKnowledgeWatchEnabled(env)) return
  const logger = args.logger ?? defaultLogger
  const pkProjectId = resolveProjectKnowledgeInboundProjectId(args.projectId, env)
  void runProjectKnowledgeWatchTick({
    wiring: args.wiring,
    projectId: pkProjectId,
    env,
    ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
    logger,
  }).catch((err: unknown) => {
    logger.error(
      "[project-knowledge-watch] switch trigger failed:",
      err instanceof Error ? err.message : String(err),
    )
  })
}

export function startProjectKnowledgeWatchWorkerIfEnabled(args: {
  readonly wiring: Wiring
  readonly env?: NodeJS.ProcessEnv
  readonly config?: ProjectKnowledgeWatchConfig
  readonly cwd?: string
  readonly logger?: ProjectKnowledgeWatchLogger
}): ProjectKnowledgeWatchHandle | null {
  const env = args.env ?? process.env
  const config = args.config ?? parseProjectKnowledgeWatchConfig(env)
  const logger = args.logger ?? defaultLogger
  if (!config.enabled) return null
  if (!isProjectKnowledgeWatchEnabled(env)) return null

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight = false

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      await runProjectKnowledgeWatchTick({
        wiring: args.wiring,
        env,
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        logger,
      })
    } catch (err) {
      logger.error(
        "[project-knowledge-watch] tick failed:",
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      inFlight = false
      if (!stopped) {
        timer = setTimeout(() => {
          void tick()
        }, config.tickMs)
      }
    }
  }

  logger.info(`[project-knowledge-watch] worker started tickMs=${config.tickMs}`)
  void tick()

  return {
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
