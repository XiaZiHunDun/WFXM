/**
 * Phase 19-A：管家层命令注册表。
 *
 * 目的：把“判定顺序”从调用顺序变成显式声明。
 * 每个命令声明 `id`、`priority` 与匹配函数；注册表按 priority 升序（同值按声明顺序）
 * 取第一条命中的命令。`match` 返回 `null` 表示不命中，因此匹配与产出可以写在同一个函数里。
 *
 * 注册表只负责“哪条命令命中”，不负责执行；执行仍由调用方（rule-router / 渠道命令层）持有。
 */

export interface CommandSpec<TCtx, TOutcome> {
  /** 稳定标识，用于命中 trace 与测试；必须全局唯一。 */
  readonly id: string
  /** 越小越先匹配。 */
  readonly priority: number
  readonly match: (ctx: TCtx) => TOutcome | null
}

export interface CommandResolution<TOutcome> {
  readonly id: string
  readonly outcome: TOutcome
}

export interface CommandRegistry<TCtx, TOutcome> {
  /** 第一条命中的命令；没有命中返回 null。 */
  resolve(ctx: TCtx): CommandResolution<TOutcome> | null
  /** 已按 priority 排好序的只读快照。 */
  list(): readonly CommandSpec<TCtx, TOutcome>[]
}

/** 异步命令：渠道层的 handler 需要 IO，命中与执行合并为 `run`。 */
export interface AsyncCommandSpec<TCtx, TOutcome> {
  readonly id: string
  /** 越小越先匹配。 */
  readonly priority: number
  readonly run: (ctx: TCtx) => Promise<TOutcome | null>
}

function assertUniqueIds(specs: readonly { readonly id: string }[]): void {
  const seen = new Set<string>()
  for (const spec of specs) {
    if (seen.has(spec.id)) throw new Error(`duplicate command id: ${spec.id}`)
    seen.add(spec.id)
  }
}

/** V8 的 sort 是稳定排序；同 priority 保持声明顺序。 */
function sortByPriority<T extends { readonly priority: number }>(specs: readonly T[]): T[] {
  return [...specs].sort((left, right) => left.priority - right.priority)
}

export function createCommandRegistry<TCtx, TOutcome>(
  specs: readonly CommandSpec<TCtx, TOutcome>[],
): CommandRegistry<TCtx, TOutcome> {
  assertUniqueIds(specs)
  const ordered = sortByPriority(specs)
  return {
    resolve(ctx) {
      for (const spec of ordered) {
        const outcome = spec.match(ctx)
        if (outcome !== null) return { id: spec.id, outcome }
      }
      return null
    },
    list() {
      return ordered
    },
  }
}

/** 异步命令的解析：顺序语义与同步注册表一致。 */
export async function resolveAsyncCommand<TCtx, TOutcome>(
  specs: readonly AsyncCommandSpec<TCtx, TOutcome>[],
  ctx: TCtx,
): Promise<CommandResolution<TOutcome> | null> {
  assertUniqueIds(specs)
  for (const spec of sortByPriority(specs)) {
    const outcome = await spec.run(ctx)
    if (outcome !== null) return { id: spec.id, outcome }
  }
  return null
}

/** 帮助元数据：`/help` 文案的唯一来源。 */
export interface CommandHelp {
  /** 展示用法；同一 usage 只出现一次（命令与用法回退条目可以共用）。 */
  readonly usage: string
  readonly description?: string
  /** chat = 自然语言即可触发；slash = 精确斜杠命令。 */
  readonly group: "chat" | "slash"
  /** false = 命中存在但不在 `/help` 里展示（例如同一命令的斜杠别名）。 */
  readonly advertised?: boolean
}

export interface CommandHelpOptions {
  readonly heading?: string
  readonly chatIntro?: string
  readonly slashIntro?: string
}

/** 把帮助条目渲染成用户可见文案；空分组自动省略。 */
export function renderCommandHelp(
  entries: readonly CommandHelp[],
  options: CommandHelpOptions = {},
): string {
  const seen = new Set<string>()
  const chat: string[] = []
  const slash: string[] = []
  for (const entry of entries) {
    if (entry.advertised === false) continue
    const usage = entry.usage.trim()
    if (usage.length === 0 || seen.has(usage)) continue
    seen.add(usage)
    const line = entry.description === undefined ? usage : `${usage} ${entry.description}`
    if (entry.group === "chat") chat.push(line)
    else slash.push(line)
  }
  const lines: string[] = []
  if (options.heading !== undefined) lines.push(options.heading)
  if (chat.length > 0) {
    if (options.chatIntro !== undefined) lines.push(options.chatIntro)
    for (const line of chat) lines.push(`· ${line}`)
  }
  if (slash.length > 0) {
    if (options.slashIntro !== undefined) lines.push(options.slashIntro)
    for (const line of slash) lines.push(line)
  }
  return lines.join("\n")
}
