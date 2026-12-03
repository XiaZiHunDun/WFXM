/**
 * Opt-in Project Knowledge injection into the model working set.
 */
import {
  formatProjectKnowledgePrefix,
  resolveProjectKnowledgeInboundProjectId,
  selectProjectKnowledgeForWorkingSet,
} from "@butler/domain/knowledge/project-knowledge.js"
import { envTruthy } from "../bootstrap/env-util.js"
import type { ProjectKnowledgeStore } from "@butler/persistence"

/** 注入预算：避免项目知识挤占工作集（条数由 select 控制，字符总量在此兜底）。 */
const DEFAULT_MAX_INJECT_CHARS = 4000

function isProjectKnowledgeInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_PROJECT_KNOWLEDGE"])
}

function clampPrefix(prefix: string | null, maxChars: number): string | null {
  if (prefix === null || prefix.length <= maxChars) return prefix
  if (maxChars <= 0) return null
  return `${prefix.slice(0, maxChars - 1)}…`
}

export async function loadProjectKnowledgeSystemPrefix(args: {
  readonly store: ProjectKnowledgeStore | null | undefined
  readonly projectId: string
  readonly query?: string
  readonly env?: NodeJS.ProcessEnv
  readonly limit?: number
  readonly maxChars?: number
}): Promise<string | null> {
  if (!isProjectKnowledgeInjectEnabled(args.env ?? process.env)) return null
  if (!args.store) return null
  const env = args.env ?? process.env
  const projectId = resolveProjectKnowledgeInboundProjectId(args.projectId, env)
  if (!projectId) return null
  try {
    const records = await args.store.listByProject({ projectId, limit: 40 })
    const selected = selectProjectKnowledgeForWorkingSet({
      records,
      ...(args.query === undefined ? {} : { query: args.query }),
      limit: args.limit ?? 6,
    })
    return clampPrefix(
      formatProjectKnowledgePrefix(selected),
      args.maxChars ?? DEFAULT_MAX_INJECT_CHARS,
    )
  } catch (error) {
    // 记忆故障不得阻塞主链：召回失败时本轮不注入，对话照常继续。
    // eslint-disable-next-line no-console -- operator visibility for degraded memory
    console.error(
      "[project-knowledge] inject skipped:",
      error instanceof Error ? error.message : error,
    )
    return null
  }
}
