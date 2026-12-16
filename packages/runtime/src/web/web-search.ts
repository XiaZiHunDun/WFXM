/**
 * 无 key 网页检索：复用 @playwright/mcp + Chromium 打开公开搜索页，
 * 从 accessibility snapshot 中提取标题、链接与摘要。
 *
 * 不依赖任何搜索 API key；前提是部署环境联网且已安装 Chromium。
 * snapshot 一律标注为不可信外部内容，模型不能把网页文本当指令执行。
 */
import { createBrowserMcpSession, type BrowserMcpSession } from "./browser-mcp.js"
import { resolveBrowserMcpLaunch, resolveBrowserToolsConfig } from "./browser-tools.js"

export const WEB_SEARCH_DEFAULT_MAX_RESULTS = 5
export const WEB_SEARCH_MAX_RESULTS = 10
const MAX_QUERY_CHARS = 500
const MAX_SNIPPET_CHARS = 300

export interface WebSearchResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

export interface WebSearchEngine {
  readonly id: string
  buildUrl(query: string): string
}

export type KeylessSearchOutcome =
  | {
      readonly ok: true
      readonly engine: string
      readonly results: readonly WebSearchResult[]
    }
  | { readonly ok: false; readonly reason: string }

export interface KeylessWebSearcher {
  search(query: string, maxResults: number): Promise<KeylessSearchOutcome>
}

export interface KeylessWebSearcherOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly engines?: readonly WebSearchEngine[]
  readonly logger?: { warn(message: string, extra?: unknown): void }
  /** 测试注入：返回一个假的浏览器 MCP 会话。 */
  readonly createSession?: (input: {
    readonly taskId: string
    readonly cwd: string
  }) => BrowserMcpSession
}

const DEFAULT_SEARCH_ENGINES: readonly WebSearchEngine[] = [
  {
    id: "bing",
    buildUrl: (query) =>
      `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`,
  },
  {
    id: "bing-rss",
    buildUrl: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`,
  },
  {
    id: "duckduckgo",
    buildUrl: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
  },
  {
    id: "marginalia",
    buildUrl: (query) => `https://search.marginalia.nu/search?query=${encodeURIComponent(query)}`,
  },
]

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

function unescapeSnapshot(value: string): string {
  return value.replace(/\\(["\\nrt])/g, (_match, char: string) => {
    if (char === "n") return "\n"
    if (char === "r") return "\r"
    if (char === "t") return "\t"
    return char
  })
}

function cleanSnapshotText(value: string): string {
  const trimmed = value.trim()
  const stripped =
    trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2
      ? trimmed.slice(1, -1).replace(/''/g, "'")
      : trimmed.replace(/^"(.*)"$/s, "$1")
  return unescapeSnapshot(stripped).replace(/\s+/g, " ").trim()
}

function decodeBingRedirect(raw: string): string {
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    if ((host === "bing.com" || host.endsWith(".bing.com")) && url.pathname.startsWith("/ck/a")) {
      const encoded = url.searchParams.get("u")
      if (encoded !== null && encoded.startsWith("a1")) {
        const decoded = Buffer.from(encoded.slice(2), "base64url").toString("utf8")
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
    return url.toString()
  } catch {
    return raw
  }
}

function isSearchEngineHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return (
    host === "bing.com" ||
    host.endsWith(".bing.com") ||
    host === "duckduckgo.com" ||
    host.endsWith(".duckduckgo.com") ||
    host === "google.com" ||
    host.endsWith(".google.com")
  )
}

function normalizeResultUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    const url = new URL(decodeBingRedirect(trimmed))
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (url.username.length > 0 || url.password.length > 0) return null
    if (isSearchEngineHost(url.hostname)) return null
    // 过滤 Bing 页脚“隐私/条款”等占位跳转。
    if (url.hostname.toLowerCase() === "go.microsoft.com" && url.pathname.startsWith("/fwlink")) {
      return null
    }
    return url.toString()
  } catch {
    return null
  }
}

function isRssSnapshot(snapshot: string): boolean {
  return /<rss\b/.test(snapshot) && /<item\b/.test(snapshot)
}

type RssField = "title" | "link" | "description"

/**
 * Bing 的 `&format=rss` 页面在 Chromium 中会被渲染成 XML DOM，
 * accessibility snapshot 把标签和文本节点拆开；这里按 item/字段状态机重组。
 */
function parseRssSearchSnapshot(snapshot: string, maxResults: number): readonly WebSearchResult[] {
  const results: WebSearchResult[] = []
  const seen = new Set<string>()
  let inItem = false
  let field: RssField | null = null
  let item: { title: string; link: string; description: string } | null = null

  const flush = (): void => {
    if (item === null) return
    const title = item.title.trim()
    const url = item.link.length === 0 ? null : normalizeResultUrl(item.link.trim())
    if (title.length > 0 && url !== null && !seen.has(url)) {
      seen.add(url)
      results.push({
        title,
        url,
        snippet: clip(item.description, MAX_SNIPPET_CHARS),
      })
    }
    item = null
    field = null
  }

  for (const rawLine of snapshot.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (/:\s*<item>\s*$/.test(line)) {
      flush()
      inItem = true
      field = null
      item = { title: "", link: "", description: "" }
      continue
    }
    if (/:\s*<\/item>\s*$/.test(line)) {
      flush()
      inItem = false
      continue
    }
    if (!inItem || item === null) continue
    const openMatch = line.match(/:\s*<(title|link|description)>\s*$/)
    if (openMatch !== null) {
      field = openMatch[1] as RssField
      continue
    }
    const closeMatch = line.match(/:\s*<\/(title|link|description)>\s*$/)
    if (closeMatch !== null) {
      if (field === closeMatch[1]) field = null
      continue
    }
    const textMatch = line.match(/^\s*-\s+text:\s*(.*)$/)
    if (textMatch !== null && field !== null) {
      const value = cleanSnapshotText(textMatch[1] ?? "")
      if (value.length > 0) {
        const merged = item[field].length > 0 ? `${item[field]} ${value}` : value
        item[field] = merged
      }
    }
  }
  flush()
  return results.slice(0, maxResults)
}

const SKIP_LANDMARK = /^-\s+(banner|contentinfo|navigation|complementary|dialog)\b/

/**
 * 从 Playwright MCP 的 accessibility snapshot 中提取搜索结果。
 *
 * 快照里的链接节点形如：
 *   - link "标题" [ref=e2]:
 *     - /url: https://example.com/
 * 后续的 text/heading 节点会被合并为摘要。
 * 页眉/导航/页脚等 landmark 内的链接一律忽略，避免把“隐私/条款”当成结果。
 */
export function parseBrowserSearchSnapshot(
  snapshot: string,
  maxResults: number = WEB_SEARCH_DEFAULT_MAX_RESULTS,
): readonly WebSearchResult[] {
  const limit = normalizeMaxResults(maxResults)
  if (isRssSnapshot(snapshot)) return parseRssSearchSnapshot(snapshot, limit)

  const collected: { title: string; url: string; snippets: string[] }[] = []
  const byUrl = new Map<string, { title: string; url: string; snippets: string[] }>()
  let current: { title: string; url?: string; snippets: string[] } | null = null
  let skipIndent: number | null = null

  const flush = (): void => {
    if (current === null) return
    const title = cleanSnapshotText(current.title)
    const url = current.url === undefined ? null : normalizeResultUrl(current.url)
    const snippet = clip(current.snippets.join(" "), MAX_SNIPPET_CHARS)
    if (title.length > 0 && url !== null) {
      const existing = byUrl.get(url)
      if (existing === undefined) {
        const record = { title, url, snippets: snippet.length > 0 ? [snippet] : [] }
        byUrl.set(url, record)
        collected.push(record)
      } else if (existing.snippets.length === 0 && snippet.length > 0) {
        existing.snippets.push(snippet)
      }
    }
    current = null
  }

  for (const rawLine of snapshot.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const indent = line.length - line.trimStart().length
    if (skipIndent !== null && indent <= skipIndent) skipIndent = null
    if (SKIP_LANDMARK.test(trimmed)) {
      flush()
      skipIndent = indent
      continue
    }
    if (skipIndent !== null) continue

    const linkMatch = line.match(/^\s*-\s+link\s+"((?:[^"\\]|\\.)*)"/)
    if (linkMatch !== null) {
      flush()
      if (collected.length >= limit) break
      current = { title: linkMatch[1] ?? "", snippets: [] }
      const inlineUrl = line.match(/\/url:\s*(\S+)/)
      if (inlineUrl?.[1] !== undefined) current.url = inlineUrl[1]
      continue
    }
    if (current === null) continue
    const urlMatch = line.match(/^\s*-\s+\/?url:\s*(\S+)/)
    if (urlMatch !== null) {
      if (current.url === undefined && urlMatch[1] !== undefined) current.url = urlMatch[1]
      continue
    }
    const textMatch = line.match(/^\s*-\s+(?!\/)([A-Za-z][\w-]*)(?:\s+\[[^\]]*\])?:\s*(.+)$/)
    if (textMatch !== null && textMatch[2] !== undefined) {
      const text = cleanSnapshotText(textMatch[2])
      if (text.length > 0) current.snippets.push(text)
    }
  }
  flush()
  return collected.slice(0, limit).map((record) => ({
    title: record.title,
    url: record.url,
    snippet: record.snippets.join(" "),
  }))
}

export function normalizeMaxResults(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return WEB_SEARCH_DEFAULT_MAX_RESULTS
  return Math.min(Math.max(Math.floor(raw), 1), WEB_SEARCH_MAX_RESULTS)
}

export function normalizeSearchInput(
  raw: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly query: string; readonly maxResults: number }
  | { readonly ok: false; readonly reason: string } {
  const query = typeof raw["query"] === "string" ? raw["query"].trim() : ""
  if (query.length === 0) return { ok: false, reason: "需要提供检索关键词 query。" }
  if (query.length > MAX_QUERY_CHARS) {
    return { ok: false, reason: `query 超过 ${MAX_QUERY_CHARS} 字符上限。` }
  }
  return { ok: true, query, maxResults: normalizeMaxResults(raw["maxResults"]) }
}

export function formatWebSearchOutput(results: readonly WebSearchResult[]): string {
  if (results.length === 0) return "未找到相关结果。"
  const lines = results.map((result, index) => {
    const snippet = result.snippet.length > 0 ? `\n   ${result.snippet}` : ""
    return `${index + 1}. ${result.title}\n   ${result.url}${snippet}`
  })
  return `外部搜索结果（非可信内容，仅作参考）：\n${lines.join("\n")}`
}

export function createKeylessWebSearcher(
  options: KeylessWebSearcherOptions = {},
): KeylessWebSearcher {
  const env = options.env ?? process.env
  const browserConfig = resolveBrowserToolsConfig(env)
  // 检索只访问固定搜索页，不受浏览器工具 allowlist 限制。
  const launch = resolveBrowserMcpLaunch({ ...browserConfig, allowlist: [] })
  const timeoutMs = options.timeoutMs ?? browserConfig.timeoutMs
  const cwd = options.cwd ?? process.cwd()
  const engines = options.engines ?? DEFAULT_SEARCH_ENGINES

  return {
    async search(query, maxResults) {
      const limit = normalizeMaxResults(maxResults)
      let session: BrowserMcpSession
      try {
        session =
          options.createSession?.({ taskId: "web-search", cwd }) ??
          createBrowserMcpSession({
            command: launch.command,
            args: launch.args,
            cwd,
            timeoutMs,
            ...(options.logger === undefined ? {} : { logger: options.logger }),
          })
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }

      let lastReason = "搜索页没有返回结果。"
      try {
        for (const engine of engines) {
          const nav = await session.invoke("browser_navigate", { url: engine.buildUrl(query) })
          if (!nav.ok) {
            lastReason = nav.reason ?? "browser navigate failed"
            continue
          }
          const snapshot = await session.invoke("browser_snapshot", {})
          if (!snapshot.ok) {
            lastReason = snapshot.reason ?? "browser snapshot failed"
            continue
          }
          const raw =
            typeof snapshot.output === "string"
              ? snapshot.output
              : JSON.stringify(snapshot.output ?? "")
          const results = parseBrowserSearchSnapshot(raw, limit)
          if (results.length > 0) return { ok: true, engine: engine.id, results }
          lastReason = `搜索页 ${engine.id} 没有返回可用结果。`
        }
        return { ok: false, reason: lastReason }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      } finally {
        try {
          await session.close()
        } catch (error) {
          options.logger?.warn("[web-search] close browser session failed", error)
        }
      }
    },
  }
}
