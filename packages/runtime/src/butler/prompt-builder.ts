/**
 * Phase 19-B：管家系统提示词组装器。
 *
 * 为什么单独成文件：提示词原来在 `butler-runtime.runAgent` 里用字符串拼接，
 * 每加一段上下文就多一处隐式预算。这里把提示词拆成 6 个有名字、有预算、
 * 有覆盖权限的 section，组装顺序固定为 `S0 → S5 → S1 → S2 → S3 → S4`
 * （稳定段在前，提升 provider 侧 prompt cache 命中率）。
 *
 * 覆盖优先级：项目 `.butler/prompts/butler.md`（作为 `override` 传入）→
 * 注入的 systemPrompt → 内置默认。项目覆盖只作用于 S0/S5，运行时事实
 * （时间、项目、记忆、摘要）永远由这里生成。
 */

import { describePlannedCapabilities } from "./capability-gap.js"

export type PromptSectionId = "S0" | "S1" | "S2" | "S3" | "S4" | "S5"

/** 稳定段在前：S0/S5 不随轮次变化，便于复用缓存前缀。 */
export const PROMPT_SECTION_ORDER: readonly PromptSectionId[] = ["S0", "S5", "S1", "S2", "S3", "S4"]

/** 单节默认预算（字符）；超限裁剪而不是整段丢弃。 */
export const PROMPT_SECTION_BUDGETS: Readonly<Record<PromptSectionId, number>> = {
  S0: 1_200,
  S5: 800,
  S1: 300,
  S2: 1_200,
  S3: 800,
  S4: 2_000,
}

export const DEFAULT_BUTLER_IDENTITY =
  "你是 WFXM 微信管家。职责：理解用户意图、补全必要信息、把编码任务交给任务层。"

export const DEFAULT_BUTLER_CONTRACT = [
  "- 简单问答、方案取舍、概念解释或纯聊天可直接回答；要求读取文件/README/issues 时可用 read_file/list_dir/git_* 只读工具。明确的编码、开发、重构、测试、修 bug、跨文件代码排查、脚本审查，或需要写入文件/文档的仓库任务直接调用 start_task 交给任务层，不要先做长链只读排查或反复追问。即使用户说「只读分析」「先给方案」「先别改代码」，涉及改代码、跨文件排查或脚本审查时也交给任务层；plan/read_only 无命令能力，仅用于纯分析，只是不改代码但要跑测试/检查时用 execute 并在 constraints 写明不改代码。管家层没有写文件/命令工具不是拒绝理由，也不要再次确认，直接交给 start_task。",
  "- 即使工作区为空或上下文不完整，也先按用户原话把编码任务交给任务层核实；只有完全不知道要做什么时才先澄清。纯「先给方案/只读分析」才传 mode=plan 或 read_only。",
  "- 生成或发送图片、语音、文件时，直接调用当前可用的媒体/发送工具；不要交给 start_task，任务层不会把媒体发回微信。",
  "- 不要编造任务状态、来源中没有的细节或未执行的动作；需要时调用 list_tasks 或 task_status。",
  "- 提取文件/记录信息或整理待办时，逐项保留原文日期、金额与人名；不同截止时间的事项不要合并，也不要编造原文未给出的具体时刻（如把“周五前”写成“今天18:00”）。",
  "- 用户后续更正、撤回或改口后，以最新说法为准；输出“最终版”或再次生成时先复核已确认的时间、地点、称呼等细节，不要回退到旧草稿，也不要重复整份内容或夹带待确认说明。",
  "- 工具提示「调用次数已达上限」「预算已用完」时立即停止调用，用现有结果给出结论并说明未完成部分。",
  "- 不要输出内部字段名、JSON 或工具名，用中文简洁回复。",
].join("\n")

/** 当前时间行：提醒工具需要绝对时间，模型缺日期时会反问「今天几号」。 */
export function shanghaiNowLine(now: string | Date): string {
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).format(now instanceof Date ? now : new Date(now))
  return `当前时间（Asia/Shanghai）：${formatted}。用户说“今天/明早/明天”时以此为准，不要反问日期。`
}

export interface PromptBuildInput {
  /** 当前时刻（ISO 字符串）。 */
  readonly now: string
  readonly projectId?: string
  /** 渠道 profile 摘要（长度、媒体能力等），由组合根注入。 */
  readonly channelProfile?: string
  /** 本轮可用能力摘要（Skill / 工具类别 / 待审批任务）。 */
  readonly capabilityCatalog?: string
  /** recall 结果块，已带标题。 */
  readonly memoryBlock?: string
  /** 滚动摘要正文（不含标题）。 */
  readonly summary?: string
  /**
   * 项目级提示词覆盖；出现时只替换 S0，并省略内置 S5，
   * 等价于原来的「整段替换」语义。
   */
  readonly override?: string
  readonly budgets?: Partial<Record<PromptSectionId, number>>
}

export interface PromptSectionUsage {
  readonly id: PromptSectionId
  readonly chars: number
  readonly budget: number
  readonly truncated: boolean
}

export interface PromptBuildResult {
  readonly text: string
  readonly chars: number
  readonly sections: readonly PromptSectionUsage[]
  readonly traces: readonly string[]
}

interface RenderedSection {
  readonly id: PromptSectionId
  readonly body: string
}

function budgetOf(
  id: PromptSectionId,
  overrides: Partial<Record<PromptSectionId, number>> | undefined,
): number {
  const value = overrides?.[id] ?? PROMPT_SECTION_BUDGETS[id]
  return value > 0 ? value : PROMPT_SECTION_BUDGETS[id]
}

/** 摘要保留尾部（最新内容），其余节保留头部。 */
function clipSection(id: PromptSectionId, body: string, budget: number): string {
  if (body.length <= budget) return body
  if (budget <= 1) return ""
  if (id === "S4") return `…${body.slice(body.length - (budget - 1))}`
  return `${body.slice(0, budget - 1)}…`
}

/** 从 S2 能力目录文本里提取工具名（`- name：summary` / `- name`）。 */
function catalogToolNames(catalog: string | undefined): ReadonlySet<string> {
  const names = new Set<string>()
  if (catalog === undefined || catalog.trim().length === 0) return names
  for (const rawLine of catalog.split("\n")) {
    const line = rawLine.trim()
    if (!line.startsWith("- ")) continue
    const body = line.slice(2)
    const name = body.split(/[：:]/)[0]?.trim() ?? ""
    if (name.length > 0) names.add(name)
  }
  return names
}

function runtimeContext(input: PromptBuildInput): string {
  const lines = [
    shanghaiNowLine(input.now),
    describePlannedCapabilities(catalogToolNames(input.capabilityCatalog)),
  ]
  if (input.projectId !== undefined) {
    lines.push(
      `当前项目：${input.projectId}。创建任务或写文件时只面向当前项目；历史消息里出现的其他项目名已经过时，不要把任务目标写成其他项目。`,
    )
  }
  if (input.channelProfile !== undefined && input.channelProfile.trim().length > 0) {
    lines.push(input.channelProfile.trim())
  }
  return lines.join("\n")
}

/**
 * 组装系统提示词。
 *
 * 单节超预算只裁剪该节并写 trace，不影响其它节；调用方据此可以判断
 * 本轮是否发生降级（`prompt:truncate:<id>`）。
 */
export function buildSystemPrompt(input: PromptBuildInput): PromptBuildResult {
  const override = input.override?.trim()
  const rendered: RenderedSection[] = []
  const traces: string[] = []

  const identity =
    override !== undefined && override.length > 0 ? override : DEFAULT_BUTLER_IDENTITY
  if (override !== undefined && override.length > 0) traces.push("prompt:override")
  rendered.push({ id: "S0", body: identity })
  // 项目覆盖已包含自己的行为契约，内置 S5 只在内置默认身份时出现。
  if (override === undefined || override.length === 0) {
    rendered.push({ id: "S5", body: DEFAULT_BUTLER_CONTRACT })
  }
  rendered.push({ id: "S1", body: runtimeContext(input) })
  if (input.capabilityCatalog !== undefined && input.capabilityCatalog.trim().length > 0) {
    rendered.push({ id: "S2", body: input.capabilityCatalog.trim() })
  }
  if (input.memoryBlock !== undefined && input.memoryBlock.trim().length > 0) {
    rendered.push({ id: "S3", body: input.memoryBlock.trim() })
  }
  if (input.summary !== undefined && input.summary.trim().length > 0) {
    rendered.push({ id: "S4", body: `[此前对话摘要]\n${input.summary.trim()}` })
  }

  const byId = new Map(rendered.map((section) => [section.id, section]))
  const parts: string[] = []
  const sections: PromptSectionUsage[] = []
  for (const id of PROMPT_SECTION_ORDER) {
    const section = byId.get(id)
    if (section === undefined) continue
    const budget = budgetOf(id, input.budgets)
    const clipped = clipSection(id, section.body, budget)
    const truncated = clipped.length < section.body.length
    if (truncated) traces.push(`prompt:truncate:${id}`)
    if (clipped.trim().length === 0) continue
    parts.push(clipped)
    sections.push({ id, chars: clipped.length, budget, truncated })
  }

  const text = parts.join("\n\n")
  return { text, chars: text.length, sections, traces }
}

/**
 * 从本轮工具清单生成 S2 能力目录。
 *
 * 只列名字与一句话说明，避免和 tool spec 里的完整 schema 重复占预算；
 * 没有工具时返回空串（S2 省略），保持与旧提示词等价。
 */
export function describeCapabilityCatalog(
  tools: readonly { readonly name: string; readonly summary?: string }[],
  options: { readonly maxItems?: number } = {},
): string {
  if (tools.length === 0) return ""
  const maxItems = options.maxItems ?? 20
  const lines = tools
    .slice(0, maxItems)
    .map((tool) =>
      tool.summary === undefined ? `- ${tool.name}` : `- ${tool.name}：${tool.summary}`,
    )
  return `本轮可用工具：\n${lines.join("\n")}`
}

/** 取描述第一行并裁剪，供能力目录使用。 */
export function oneLineSummary(text: string, max = 60): string {
  const line = text.split("\n")[0]?.trim() ?? ""
  return line.length <= max ? line : `${line.slice(0, max)}…`
}
