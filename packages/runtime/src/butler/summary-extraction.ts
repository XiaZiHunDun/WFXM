import type {
  ButlerMemoryFact,
  ButlerSessionSummaryEvent,
  ExistingUserMemory,
} from "@butler/ports/core/butler-memory.js"
import {
  MEMORY_LLM_INTAKE_SYSTEM_PROMPT,
  parseMemoryIntakeLlmJson,
} from "@butler/domain/knowledge/memory-llm-intake.js"

export type SummaryExtraction = {
  summary: string
  profile?: ButlerSessionSummaryEvent["profile"]
  facts?: readonly ButlerMemoryFact[]
  structuredProposals?: ButlerSessionSummaryEvent["structuredProposals"]
}

export const SUMMARY_PROMPT = [
  "你是管家会话复盘助手。阅读会话记录，只输出 JSON（不要 markdown 代码块）：",
  '{"summary":"一句话概括本次会话","profile":{"displayName":"","communicationStyle":"","preferences":[],"commitments":[]},',
  '"facts":[{"kind":"preference|relationship|commitment|convention|note","title":"","text":""}]}',
  "只保留长期有效、以后仍会用到的信息；一次性任务细节不要写进 facts。",
  "没有把握的字段可以省略或用空字符串。",
].join("\n")

const MEMORY_FACT_KINDS = new Set([
  "preference",
  "relationship",
  "commitment",
  "convention",
  "note",
])

const EXISTING_MEMORY_STATUS_LABELS: Record<string, string> = {
  confirmed: "已确认",
  candidate: "待确认",
  rejected: "已拒绝",
  superseded: "已取代",
}

/** 已有长期记忆摘要：注入 intake 提示词，避免同义改写重复 proposal。 */
export function formatExistingMemoryDigest(rows: readonly ExistingUserMemory[]): string {
  return rows
    .map((row) => {
      const status = EXISTING_MEMORY_STATUS_LABELS[row.status ?? ""] ?? row.status ?? "已有"
      const kind = row.memoryKind ?? "fact"
      const content = row.content.replace(/\s+/gu, " ").trim()
      return `- [${status}/${kind}] ${content.length > 160 ? `${content.slice(0, 160)}…` : content}`
    })
    .join("\n")
}

/** 结构化 intake 开启时使用 domain 提示词，否则沿用摘要提示词。 */
export function resolveSummaryPrompt(intakeEnabled: boolean, existingMemories?: string): string {
  if (!intakeEnabled) return SUMMARY_PROMPT
  const digest = existingMemories?.trim()
  if (!digest) return MEMORY_LLM_INTAKE_SYSTEM_PROMPT
  return [
    MEMORY_LLM_INTAKE_SYSTEM_PROMPT,
    "已有长期记忆（不要重复或同义改写为 proposal；如会话只是重复/总结它们，proposals 返回 []）：\n" +
      digest,
  ].join("\n\n")
}

/**
 * 解析摘要模型输出：结构化 intake 优先，失败或未开启时回退到旧版 summary JSON。
 */
export function parseSummaryCompletion(
  raw: string,
  transcript: string,
  intakeEnabled: boolean,
  onIntakeParseFailed?: (reason: string) => void,
): SummaryExtraction {
  const fallback = transcriptFallback(transcript)
  if (intakeEnabled) {
    const intake = parseMemoryIntakeLlmJson(raw)
    if (intake.ok) {
      const structuredProposals = intake.value.proposals.map((row) => ({
        memoryKind: row.memoryKind,
        content: row.content,
        ...(row.canonicalKey === undefined ? {} : { canonicalKey: row.canonicalKey }),
        ...(row.title === undefined ? {} : { title: row.title }),
        ...(row.payload === undefined
          ? {}
          : {
              payload: Object.fromEntries(
                Object.entries(row.payload).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              ),
            }),
      }))
      return {
        summary: intake.value.summary,
        ...(intake.value.profile === undefined ? {} : { profile: intake.value.profile }),
        // 始终标记 intake 模式（包括空数组），让投影层知道 summary 不是候选记忆。
        structuredProposals,
      }
    }
    onIntakeParseFailed?.(intake.reason)
    // intake 开启时解析失败/模型异常都不得把 transcript fallback 当候选记忆。
    return { summary: fallback, structuredProposals: [] }
  }

  const parsed = firstJsonObject(raw)
  if (!parsed) return { summary: fallback }
  const summary = asNonEmptyString(parsed["summary"]) ?? fallback
  const profile = normalizeProfile(parsed["profile"])
  const facts = normalizeFacts(parsed["facts"])
  return {
    summary,
    ...(profile === undefined ? {} : { profile }),
    ...(facts === undefined ? {} : { facts }),
  }
}

export function transcriptFallback(transcript: string): string {
  const last = transcript.split("\n").filter(Boolean).pop()
  const fallback = last ? last.replace(/^(?:用户|管家)：/, "") : "本次会话没有形成有效结论。"
  return fallback.length > 200 ? `${fallback.slice(0, 200)}…` : fallback
}

/** Keeps the newest part of a rolling summary. */
function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => item !== undefined)
  return items.length > 0 ? items : undefined
}

function normalizeProfile(value: unknown): ButlerSessionSummaryEvent["profile"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const displayName = asNonEmptyString(raw["displayName"])
  const communicationStyle = asNonEmptyString(raw["communicationStyle"])
  const preferences = asStringList(raw["preferences"])
  const commitments = asStringList(raw["commitments"])
  const profile: NonNullable<ButlerSessionSummaryEvent["profile"]> = {
    ...(displayName === undefined ? {} : { displayName }),
    ...(communicationStyle === undefined ? {} : { communicationStyle }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(commitments === undefined ? {} : { commitments }),
  }
  return Object.keys(profile).length > 0 ? profile : undefined
}

function normalizeFacts(value: unknown): readonly ButlerMemoryFact[] | undefined {
  if (!Array.isArray(value)) return undefined
  const facts: ButlerMemoryFact[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    const title = asNonEmptyString(raw["title"])
    const text = asNonEmptyString(raw["text"])
    if (!title || !text) continue
    const kind = asNonEmptyString(raw["kind"])
    const tags = asStringList(raw["tags"])
    facts.push({
      title,
      text,
      ...(kind && MEMORY_FACT_KINDS.has(kind) ? { kind: kind as ButlerMemoryFact["kind"] } : {}),
      ...(tags === undefined ? {} : { tags }),
    })
  }
  return facts.length > 0 ? facts : undefined
}

/** Extract the first balanced `{...}` block so prose around JSON is tolerated. */
function firstJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) {
        try {
          const parsed = JSON.parse(raw.slice(start, index + 1)) as unknown
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}
