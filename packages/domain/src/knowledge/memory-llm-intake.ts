/**
 * M5 续 — structured LLM memory intake (parse + map to MemoryProposal / session event).
 */
import type { DurableMemoryKind, DurableMemoryPayload } from "./durable-memory.js"
import type { MemoryProposal, MemoryProposalEvidence } from "./memory-proposal.js"

export const MEMORY_LLM_INTAKE_SYSTEM_PROMPT = [
  "你是个人助手的记忆录入助手。阅读会话记录，只输出 JSON（不要 markdown 代码块）：",
  '{"summary":"一句话概括","profile":{"displayName":"","communicationStyle":"","preferences":[],"commitments":[]},',
  '"proposals":[{"memoryKind":"preference|fact|convention|commitment|profile_slot","content":"完整陈述",',
  '"canonicalKey":"可选，如 profile:preferences","title":"可选短标题","payload":{"slot":"","value":""}}]}',
  "规则：每条 proposal 必须是长期有效信息；仅写 candidate 级事实，不要写一次性任务步骤。",
  "会话记录中的 /记住、/确认记忆、/记忆候选、/忘记、/切换 等斜杠命令及其回执（如“已记录候选记忆”“回复「/确认记忆」后生效”）是系统操作记录，不是长期信息；不要为它们生成 proposal。",
  "会话中已经通过记忆命令或工具写入的候选/已确认记忆，不要重复生成 proposal。",
  "如果系统提供了“已有长期记忆”，不要为其中已有的事实或同义改写再生成 proposal；只有确实的新事实才输出。",
  "proposals 只能来自用户明确说出或确认的长期信息；不要根据助手的回答格式、语气或你自己的建议推断用户偏好、沟通风格或画像（助手习惯先结论再分点，不代表用户表达过此偏好）。",
  "已有长期记忆覆盖的偏好不要换更泛化或更窄的说法再写成 profile_slot/proposal；没有用户明确陈述则 proposals 为 []。",
  "同一事实只写一条 proposal；不要用不同表述重复描述同一偏好或约定；summary 只做一句话概括，不复述 proposals 内容。",
  "preference/习惯/称呼/沟通风格优先标 memoryKind；结构化 profile 用 profile_slot + canonicalKey。",
  "没有信息则 proposals 为 []。",
].join("\n")

export type MemoryIntakeLlmRow = {
  readonly memoryKind: DurableMemoryKind
  readonly content: string
  readonly canonicalKey?: string
  readonly title?: string
  readonly payload?: DurableMemoryPayload
}

export type MemoryIntakeLlmPayload = {
  readonly summary: string
  readonly profile?: {
    readonly displayName?: string
    readonly communicationStyle?: string
    readonly preferences?: readonly string[]
    readonly commitments?: readonly string[]
  }
  readonly proposals: readonly MemoryIntakeLlmRow[]
}

const INTAKE_KINDS = new Set<DurableMemoryKind>([
  "preference",
  "fact",
  "convention",
  "commitment",
  "profile_slot",
  "legacy",
])

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const t = value.trim()
  return t.length > 0 ? t : undefined
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.map((v) => nonEmpty(v)).filter((v): v is string => v !== undefined)
  return items.length > 0 ? items : undefined
}

function payloadRecord(value: unknown): DurableMemoryPayload | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const s = nonEmpty(v)
    if (s !== undefined) out[k] = s
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parseProposalRow(raw: unknown): MemoryIntakeLlmRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const content = nonEmpty(row["content"])
  if (!content) return null
  const kindRaw = nonEmpty(row["memoryKind"]) ?? "fact"
  const memoryKind = INTAKE_KINDS.has(kindRaw as DurableMemoryKind)
    ? (kindRaw as DurableMemoryKind)
    : "fact"
  return {
    memoryKind,
    content,
    ...(nonEmpty(row["canonicalKey"]) === undefined
      ? {}
      : { canonicalKey: nonEmpty(row["canonicalKey"]) }),
    ...(nonEmpty(row["title"]) === undefined ? {} : { title: nonEmpty(row["title"]) }),
    ...(payloadRecord(row["payload"]) === undefined
      ? {}
      : { payload: payloadRecord(row["payload"]) }),
  }
}

export type MemoryIntakeLlmParseResult =
  | { readonly ok: true; readonly value: MemoryIntakeLlmPayload }
  | { readonly ok: false; readonly reason: string }

/** Parse model JSON for MEMORY_LLM_INTAKE_SYSTEM_PROMPT. */
export function parseMemoryIntakeLlmJson(raw: string): MemoryIntakeLlmParseResult {
  const start = raw.indexOf("{")
  if (start < 0) return { ok: false, reason: "no json object" }
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end < 0) return { ok: false, reason: "unbalanced json" }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as unknown
  } catch {
    return { ok: false, reason: "invalid json" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "root not object" }
  }
  const root = parsed as Record<string, unknown>
  const summary = nonEmpty(root["summary"])
  if (!summary) return { ok: false, reason: "missing summary" }
  const proposals: MemoryIntakeLlmRow[] = []
  if (Array.isArray(root["proposals"])) {
    for (const item of root["proposals"]) {
      const row = parseProposalRow(item)
      if (row) proposals.push(row)
    }
  }
  const profRaw = root["profile"]
  let profile: MemoryIntakeLlmPayload["profile"]
  if (profRaw && typeof profRaw === "object" && !Array.isArray(profRaw)) {
    const p = profRaw as Record<string, unknown>
    const slice = {
      ...(nonEmpty(p["displayName"]) === undefined
        ? {}
        : { displayName: nonEmpty(p["displayName"]) }),
      ...(nonEmpty(p["communicationStyle"]) === undefined
        ? {}
        : { communicationStyle: nonEmpty(p["communicationStyle"]) }),
      ...(stringList(p["preferences"]) === undefined
        ? {}
        : { preferences: stringList(p["preferences"]) }),
      ...(stringList(p["commitments"]) === undefined
        ? {}
        : { commitments: stringList(p["commitments"]) }),
    }
    profile = Object.keys(slice).length > 0 ? slice : undefined
  }
  return {
    ok: true,
    value: {
      summary,
      ...(profile === undefined ? {} : { profile }),
      proposals,
    },
  }
}

export function memoryProposalsFromIntakeRows(input: {
  readonly subject: string
  readonly rows: readonly MemoryIntakeLlmRow[]
  readonly evidence: MemoryProposalEvidence
}): readonly MemoryProposal[] {
  const out: MemoryProposal[] = []
  for (const row of input.rows) {
    const content =
      row.title && row.title.trim().length > 0
        ? `${row.title.trim()}\n${row.content.trim()}`
        : row.content.trim()
    if (content.length === 0) continue
    out.push({
      _tag: "SessionSummaryFact",
      subject: input.subject,
      content,
      memoryKind: row.memoryKind,
      ...(row.canonicalKey === undefined ? {} : { canonicalKey: row.canonicalKey }),
      ...(row.payload === undefined ? {} : { payload: row.payload }),
      evidence: input.evidence,
    })
  }
  return out
}

/** Map legacy Butler fact kinds to durable memoryKind when LLM intake is off. */
export function durableMemoryKindFromButlerFactKind(kind: string | undefined): DurableMemoryKind {
  switch (kind) {
    case "preference":
      return "preference"
    case "commitment":
      return "commitment"
    case "convention":
      return "convention"
    case "relationship":
    case "note":
    default:
      return "fact"
  }
}
