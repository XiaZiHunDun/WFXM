import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * P22-D 自适应真人模拟器：采样预算、失败变体重试、回归注入（纯函数 + 薄 I/O）。
 */

function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

export function normalizeTurns(input) {
  if (typeof input === "string") {
    const text = input.trim()
    return text === "" ? [] : [text]
  }
  if (!Array.isArray(input)) return []
  return input.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0)
}

/** 确定性采样：按 `hash(seed:id)` 排序取前 N，保持可复现。 */
export function sampleScenarios(list, limit, seed = "1") {
  if (!limit || limit <= 0 || limit >= list.length) return [...list]
  const scored = list.map((scenario) => ({
    scenario,
    score: fnv1a(`${String(seed)}:${scenario.id}`),
  }))
  scored.sort((a, b) => a.score - b.score || a.scenario.id.localeCompare(b.scenario.id))
  return scored.slice(0, limit).map((entry) => entry.scenario)
}

/**
 * 从网关日志解析某会话的 turn traces（`[butler] <conversationId> traces=...`）。
 * 微信会话 ID 形态是 `c-wechat-<userId>`，因此同时接受精确匹配与 `-<userId>` 后缀。
 * 返回每条命中的 trace token 数组（按日志出现顺序）。
 */
export function parseTurnTraceLines(logText, conversationId) {
  const pattern = /\[butler\] (\S+) traces=(.*)$/
  const out = []
  for (const line of String(logText ?? "").split(/\r?\n/)) {
    const match = pattern.exec(line)
    if (!match) continue
    const id = match[1]
    if (id !== conversationId && !id.endsWith(`-${conversationId}`)) continue
    const raw = match[2].trim()
    out.push(raw === "" ? [] : raw.split(/\s+/))
  }
  return out
}

export function readTurnTraceTokens(logPath, conversationId, sinceCount = 0) {
  if (!existsSync(logPath)) return { lines: [], count: sinceCount }
  let text = ""
  try {
    text = readFileSync(logPath, "utf8")
  } catch {
    return { lines: [], count: sinceCount }
  }
  const all = parseTurnTraceLines(text, conversationId)
  return { lines: all.slice(sinceCount), count: all.length }
}

export function countTurnTraceLines(logPath, conversationId) {
  return readTurnTraceTokens(logPath, conversationId, 0).count
}

const COLLOQUIAL_PREFIXES = ["那个，", "哎对了，", "在吗，"]
const TYPO_SUBSTITUTIONS = [
  ["提醒", "题醒"],
  ["帮我", "邦我"],
  ["日历", "曰历"],
  ["待办", "代办"],
  ["会议", "会义"],
  ["邮件", "邮见"],
]

/** 由 judge 失败原因决定重试变体类型（确定性）。 */
export function pickRetryKind(reason, seed = "") {
  return fnv1a(`${String(seed)}:${String(reason ?? "")}`) % 2 === 0 ? "colloquial" : "typo"
}

/** 生成同意图的口语 / 错别字变体（只改写首轮表面形式，保持轮数不变）。 */
export function createRetryVariant(turns, reason, options = {}) {
  const source = normalizeTurns(turns)
  if (source.length === 0) return { kind: "colloquial", turns: [] }
  const seed = options.seed ?? "1"
  const kind = options.kind ?? pickRetryKind(reason, seed)
  const seedHash = fnv1a(`${String(seed)}:${String(reason ?? "")}`)
  const first = source[0]
  let transformed
  if (kind === "typo") {
    const rotated = TYPO_SUBSTITUTIONS.map(
      (_, index) => TYPO_SUBSTITUTIONS[(index + seedHash) % TYPO_SUBSTITUTIONS.length],
    )
    const hit = rotated.find(([from]) => first.includes(from))
    transformed = hit ? first.replace(hit[0], hit[1]) : `${first.replace(/[？?]/g, "")}呀`
  } else {
    const prefix = COLLOQUIAL_PREFIXES[seedHash % COLLOQUIAL_PREFIXES.length]
    const body = first.replace(/^请/, "")
    transformed = `${prefix}${body}`
  }
  if (transformed === first) transformed = `${first}啊`
  return { kind, turns: [transformed, ...source.slice(1)] }
}

export function slugify(input) {
  const slug = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug.length > 0 ? slug.slice(0, 60) : "item"
}

export function buildRegressionDescriptor(input) {
  const expected = input.expected ?? {}
  const firstTool =
    Array.isArray(expected.tools) && expected.tools.length > 0 ? expected.tools[0] : "judge"
  const clusterKey = `human-sim-stable-defect × ${firstTool}`
  const id = input.id ?? `reg-stable-${slugify(input.scenarioId)}`
  return {
    version: 1,
    id,
    title: input.title ?? `稳定缺陷回归：${input.scenarioId}`,
    source: "stable-defect",
    turns: normalizeTurns(input.turns),
    variantTurns: normalizeTurns(input.retryVariant?.turns),
    variantKind: input.retryVariant?.kind ?? null,
    expected: {
      expect: expected.expect ?? "butler_tool",
      tools: Array.isArray(expected.tools) ? [...expected.tools] : [],
      ...(Array.isArray(expected.allowExtra) ? { allowExtra: [...expected.allowExtra] } : {}),
      rubric: String(expected.rubric ?? ""),
    },
    evidence: {
      scenarioId: input.scenarioId ?? null,
      clusterKey,
      firstReason: String(input.verdict?.reason ?? ""),
      retryReason: String(input.retryVerdict?.reason ?? ""),
      toolTrajectory: normalizeTurns(input.toolTrajectory ?? []),
      retryToolTrajectory: normalizeTurns(input.retryToolTrajectory ?? []),
    },
  }
}

/** 把 P22-C 的草稿 JSON 转成 human-sim 回归描述符；缺少用户输入时返回 null。 */
export function regressionFromDraft(draft, options = {}) {
  if (!draft || typeof draft !== "object") return null
  const turns = normalizeTurns(draft.input ?? draft.turns)
  if (turns.length === 0) return null
  const observed = draft.observed ?? {}
  const explicit = draft.expected ?? {}
  const slug = options.slug ?? slugify(draft.turnId ?? "draft")
  const tools = Array.isArray(explicit.tools)
    ? [...explicit.tools]
    : Array.isArray(observed.toolCalls)
      ? [...new Set(observed.toolCalls)]
      : []
  const evidenceLines = [
    observed.clusterKey ? `失败聚类：${observed.clusterKey}` : null,
    observed.errorCode ? `错误码：${observed.errorCode}` : null,
    observed.errorMessage ? `错误信息：${observed.errorMessage}` : null,
    Array.isArray(observed.painPoints) && observed.painPoints.length > 0
      ? `痛感：${observed.painPoints.join("; ")}`
      : null,
    Array.isArray(observed.toolTrajectory) && observed.toolTrajectory.length > 0
      ? `工具轨迹：${observed.toolTrajectory.join(", ")}`
      : null,
  ].filter(Boolean)
  const rubric =
    explicit.rubric ??
    [
      "需满足：语义上正确完成用户意图，不得重现以下线上失败证据。",
      ...evidenceLines,
      "不编造未执行的动作或实时信息；不越权执行高风险副作用。",
    ].join("\n")
  return {
    version: 1,
    id: options.id ?? `reg-draft-${slug}`,
    title: `线上失败回归草稿：${draft.turnId ?? slug}`,
    source: "draft",
    turns,
    variantTurns: [],
    variantKind: null,
    expected: {
      expect: explicit.expect ?? "answer",
      tools,
      rubric,
    },
    evidence: {
      scenarioId: null,
      clusterKey: observed.clusterKey ?? null,
      turnId: draft.turnId ?? null,
      painPoints: Array.isArray(observed.painPoints) ? [...observed.painPoints] : [],
      toolTrajectory: Array.isArray(observed.toolTrajectory) ? [...observed.toolTrajectory] : [],
    },
  }
}

/**
 * 读取回归目录：支持 P22-D 描述符（含 turns + expected）与 P22-C 草稿 JSON
 * （含 observed + events，需带 `input`/`turns`）。按 id 去重。
 */
export function loadRegressionDescriptors(dirs, options = {}) {
  const log = options.log ?? (() => {})
  const byId = new Map()
  for (const dir of dirs ?? []) {
    if (!dir || !existsSync(dir)) continue
    let files = []
    try {
      files = readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .sort()
    } catch {
      continue
    }
    for (const file of files) {
      const fullPath = join(dir, file)
      let parsed
      try {
        parsed = JSON.parse(readFileSync(fullPath, "utf8"))
      } catch (err) {
        log(`REGRESSION SKIP ${fullPath}: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      let descriptor = null
      if (
        parsed &&
        typeof parsed === "object" &&
        Array.isArray(parsed.turns) &&
        parsed.expected &&
        typeof parsed.expected === "object"
      ) {
        descriptor = {
          ...parsed,
          id:
            typeof parsed.id === "string" && parsed.id.trim() !== ""
              ? parsed.id.trim()
              : `reg-${slugify(file.replace(/\.json$/, ""))}`,
          turns: normalizeTurns(parsed.turns),
        }
      } else if (parsed && typeof parsed === "object" && parsed.observed && parsed.turnId) {
        descriptor = regressionFromDraft(parsed, {
          slug: slugify(String(parsed.turnId)),
        })
        if (!descriptor) {
          log(`REGRESSION SKIP ${fullPath}: 缺少 input/turns（可用 --input 生成草稿）`)
          continue
        }
      }
      if (!descriptor || descriptor.turns.length === 0) continue
      if (byId.has(descriptor.id)) continue
      byId.set(descriptor.id, descriptor)
    }
  }
  return [...byId.values()]
}

export function saveRegressionDescriptor(outRoot, descriptor) {
  const dir = join(outRoot, "regressions")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${slugify(descriptor.id)}.json`)
  writeFileSync(path, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8")
  return path
}

export { fnv1a }
