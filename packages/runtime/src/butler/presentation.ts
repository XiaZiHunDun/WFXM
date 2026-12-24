/**
 * Single exit for butler text that a user will read on WeChat.
 *
 * WeChat renders plain text only: no markdown, no code fences, and it truncates
 * very long messages. Every user-visible string goes through this module so the
 * wording and formatting rules are testable in one place instead of being
 * scattered across the rule router, the runtime and the approval notice.
 */
export const MAX_WECHAT_MESSAGE_CHARS = 1800

/** Hard cap before a reply is truncated; the transport splits below this. */
export const MAX_REPLY_CHARS = 8000

export const FALLBACK_REPLY = "我没有生成有效回复，请重试或换个说法。"

/** Appended when a reply exceeds `MAX_REPLY_CHARS` and the tail is dropped. */
export const TRUNCATION_NOTICE = "……（内容较长，已截断）"

const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  read: "读取文件",
  write: "修改文件",
  edit: "修改文件",
  bash: "执行命令",
  grep: "搜索内容",
  find: "查找文件",
  ls: "查看目录",
  start_task: "创建任务",
  status: "查询任务",
}

const TASK_STATUS_LABELS: Readonly<Record<string, string>> = {
  idle: "待命",
  running: "执行中",
  paused: "等待确认",
  closed: "已结束",
  failed: "失败",
}

/** Turns a raw pi tool name into a human action label. */
export function toolActionLabel(name: string): string {
  return TOOL_ACTION_LABELS[name] ?? "执行操作"
}

/** Turns a task status (and optional outcome) into user-facing Chinese. */
export function taskStatusLabel(status: string, outcome?: string): string {
  if (status === "idle") {
    if (outcome === "ready") return "已完成"
    if (outcome === "dropped") return "已取消"
  }
  return TASK_STATUS_LABELS[status] ?? status
}

/**
 * Internal vocabulary that leaks into model-written prose (tool outputs are
 * written in English for the model, and it echoes them). Map to the words an
 * owner actually uses; keep the patterns narrow so identifiers are untouched.
 */
const TERM_REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
  [/[ \t]*\bexec\s*子代理/g, "执行代理"],
  [/[ \t]*执行子代理/g, "执行代理"],
  [/[ \t]*开发子代理/g, "开发代理"],
  // Any remaining "子代理" is still internal vocabulary to the owner.
  [/[ \t]*子代理/g, "执行代理"],
  [/[ \t]*\bDurable Memory\b/g, "长期记忆"],
  [/[ \t]*\bProject Knowledge\b/g, "项目知识"],
]

/**
 * F-08: raw tool ids that the model may echo. Only snake_case ids are mapped —
 * short English words such as `find`/`ls` can be legitimate prose.
 */
const TOOL_ID_LABELS: Readonly<Record<string, string>> = {
  read_file: "读取文件",
  list_dir: "查看目录",
  write_file: "修改文件",
  edit_file: "修改文件",
  apply_patch: "修改文件",
  delete_file: "删除文件",
  run_command: "执行命令",
  send_wechat_file: "发送文件",
  delegate_to_subagent: "委派子任务",
  start_task: "创建任务",
  list_tasks: "查看任务列表",
  task_status: "查询任务",
}

const TOOL_ID_PATTERN = new RegExp(`\\b(${Object.keys(TOOL_ID_LABELS).join("|")})\\b`, "g")

/**
 * Absolute paths are internal, but the file name is useful to the owner: keep
 * the basename and replace the directory with "项目目录". Relative paths inside
 * a repo map stay untouched.
 */
const UNIX_ABSOLUTE_PATH =
  /(^|[\s（(：:，,。；;、"'])(\/(?:home|Users|root|opt|srv|var|tmp|mnt|media|usr|data|workspace|app|projects)\/[^\s，。；;、）)】」』"']*)/gm

const WINDOWS_ABSOLUTE_PATH = /(^|[\s（(：:，,。；;、"'])([A-Za-z]:\\[^\s，。；;、）)】」』"']*)/g

const FILE_URL_PATH = /file:\/\/[^\s，。；;、）)】」』"']*/g

/** `/home/me/repo/a.ts` → `项目目录/a.ts`; a bare directory → `项目目录`. */
function redactPath(path: string): string {
  if (path.endsWith("/") || path.endsWith("\\")) return "项目目录"
  const name = path
    .split(/[\\/]/)
    .filter((part) => part.length > 0)
    .pop()
  return name === undefined ? "项目目录" : `项目目录/${name}`
}

/** C0/C1 control characters are invisible or render as garbage on WeChat. */
// eslint-disable-next-line no-control-regex -- intentionally stripping C0/C1 controls
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g

/**
 * P4：模型或工具输出偶尔带出 token/密钥。只替换值，保留下划线前的键名，
 * 让用户仍能看懂这一行在说什么。保守匹配（需赋值形态 + 足够长的值），
 * 避免误伤普通英文 `token`/`secret` 词。
 */
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[已隐藏密钥]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [已隐藏]"],
  [
    /\b(api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}["']?/gi,
    "$1=[已隐藏]",
  ],
]

/**
 * Channel-neutral redaction: control characters, secrets, internal vocabulary,
 * tool ids and absolute paths. Markdown is left untouched so richer channels can
 * render it (see `sanitizeForDemo`).
 */
function sanitizeRedactions(text: string): string {
  let value = text.replace(/\r\n/g, "\n").replace(CONTROL_CHARS, "")
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    value = value.replace(pattern, replacement)
  }
  for (const [pattern, replacement] of TERM_REPLACEMENTS) {
    value = value.replace(pattern, replacement)
  }
  value = value.replace(/\bmcp_[A-Za-z0-9_.-]+\b/g, "外部工具")
  value = value.replace(TOOL_ID_PATTERN, (name: string) => TOOL_ID_LABELS[name] ?? name)
  value = value.replace(FILE_URL_PATH, (path: string) => redactPath(path.replace(/^file:\/\//, "")))
  value = value.replace(
    UNIX_ABSOLUTE_PATH,
    (_match: string, prefix: string, path: string) => `${prefix}${redactPath(path)}`,
  )
  value = value.replace(
    WINDOWS_ABSOLUTE_PATH,
    (_match: string, prefix: string, path: string) => `${prefix}${redactPath(path)}`,
  )
  return value
}

/**
 * Removes markdown that WeChat would show literally. Code content is kept;
 * only the markers go away. Conservative on purpose: `__name__`-style Python
 * identifiers survive because only complete `__x__` pairs are unwrapped.
 */
export function sanitizeForWechat(text: string): string {
  let value = sanitizeRedactions(text)
  value = value.replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
  value = value.replace(/```/g, "")
  value = value.replace(/`([^`\n]+)`/g, "$1")
  value = value.replace(/\*\*([^*\n]+)\*\*/g, "$1")
  value = value.replace(/^#{1,6}\s+/gm, "")
  value = value.replace(/^\s*-{3,}\s*$/gm, "")
  value = value.replace(/\n{3,}/g, "\n\n")
  return value.trim()
}

/**
 * Demo console profile: markdown is preserved (the client renders it), but the
 * same vocabulary/path redactions still apply so no internal detail leaks.
 */
export function sanitizeForDemo(text: string): string {
  return sanitizeRedactions(text)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * 边界感知截断：超长时优先落在行边界（表格行/代码行保持完整），其次句末
 * 或空白边界，最后才按字符硬切（避开代理对中间）；尾部附截断通知。
 * 总长不超过 maxChars（含通知）。
 */
export function truncateForReply(text: string, maxChars: number = MAX_REPLY_CHARS): string {
  if (text.length <= maxChars) return text
  const budget = Math.max(0, maxChars - TRUNCATION_NOTICE.length - 1)
  if (budget === 0) return TRUNCATION_NOTICE.slice(0, maxChars)
  const head = text.slice(0, budget)
  // 边界偏好只在预算后段生效：避免超长单行场景为迁就行边界而丢弃近半内容。
  const minBoundary = Math.floor(budget * 0.75)
  let end = -1
  const lineBreak = head.lastIndexOf("\n")
  if (lineBreak >= minBoundary) {
    end = lineBreak
  } else {
    const sentenceBreaks = [
      head.lastIndexOf("。") + 1,
      head.lastIndexOf(". ") + 1,
      head.lastIndexOf(" "),
      head.lastIndexOf("！") + 1,
      head.lastIndexOf("？") + 1,
    ].filter((index) => index > 0 && index >= minBoundary)
    if (sentenceBreaks.length > 0) end = Math.max(...sentenceBreaks)
  }
  if (end < 0) {
    end = budget
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  }
  return `${text.slice(0, end).trimEnd()}\n${TRUNCATION_NOTICE}`
}

/**
 * Final pass for any reply before it leaves the runtime: sanitize, guarantee a
 * non-empty answer, and cap pathological lengths.
 */
export function finalizeReply(text: string): string {
  const clean = sanitizeForWechat(text)
  if (clean.length === 0) return FALLBACK_REPLY
  if (clean.length <= MAX_REPLY_CHARS) return clean
  return truncateForReply(clean)
}

/**
 * 渠道中立的收口：只做脱敏、空回复兜底和长度上限，保留 Markdown。
 *
 * 运行时不知道最终渠道能力（微信要纯文本、demo 控制台要 Markdown），
 * 因此把 Markdown 处理留给 `present(profile)`；运行时只保证不泄漏内部路径。
 */
export function finalizeReplyForChannel(text: string): string {
  const clean = sanitizeRedactions(text)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (clean.length === 0) return FALLBACK_REPLY
  if (clean.length <= MAX_REPLY_CHARS) return clean
  return truncateForReply(clean)
}

/**
 * Splits a final reply into WeChat-sized parts, preferring paragraph and line
 * boundaries so a sentence is not cut in half when a better boundary exists.
 */
export function splitForWechat(
  text: string,
  maxChars: number = MAX_WECHAT_MESSAGE_CHARS,
): readonly string[] {
  if (text.trim().length === 0) return []
  if (maxChars <= 0 || text.length <= maxChars) return [text]

  const parts: string[] = []
  let current = ""
  const flush = (): void => {
    const trimmed = current.trimEnd()
    if (trimmed.length > 0) parts.push(trimmed)
    current = ""
  }

  for (const line of text.split("\n")) {
    if (line.length > maxChars) {
      flush()
      // F-07: never slice between a high/low surrogate pair; joining the parts
      // must reproduce the original text exactly.
      let offset = 0
      while (offset < line.length) {
        let end = Math.min(offset + maxChars, line.length)
        if (end < line.length) {
          const last = line.charCodeAt(end - 1)
          if (last >= 0xd800 && last <= 0xdbff) end -= 1
          if (end === offset) end = Math.min(offset + maxChars + 1, line.length)
        }
        parts.push(line.slice(offset, end))
        offset = end
      }
      continue
    }
    const candidate = current.length === 0 ? line : `${current}\n${line}`
    if (candidate.length > maxChars) {
      flush()
      current = line
      continue
    }
    current = candidate
  }
  flush()
  return parts
}
