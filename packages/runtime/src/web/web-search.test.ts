import { describe, expect, it } from "vitest"
import type { BrowserMcpSession } from "./browser-mcp.js"
import {
  createKeylessWebSearcher,
  formatWebSearchOutput,
  normalizeMaxResults,
  normalizeSearchInput,
  parseBrowserSearchSnapshot,
} from "./web-search.js"

const RESULT_SNAPSHOT = [
  '- link "Open-Meteo" [ref=e2]:',
  "  - /url: https://open-meteo.com/",
  "- text: Free Weather API and geocoding",
  '- link "Docs" [ref=e5]:',
  `  - /url: https://www.bing.com/ck/a?!&&p=x&u=a1${Buffer.from("https://example.com/docs").toString("base64url")}&ntb=1`,
  "- text: Documentation page",
  '- link "Search" [ref=e8]:',
  "  - /url: https://www.bing.com/search?q=x",
  '- link "Duplicate" [ref=e9]:',
  "  - /url: https://open-meteo.com/",
].join("\n")

function makeFakeSession(
  snapshots: readonly { ok: boolean; output?: unknown; reason?: string }[],
): {
  readonly session: BrowserMcpSession
  readonly calls: { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[]
  readonly closed: () => number
} {
  const calls: { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[] = []
  let snapshotIndex = 0
  let closeCount = 0
  return {
    session: {
      async invoke(name, args) {
        calls.push({ name, args })
        if (name === "browser_navigate") return { ok: true, output: "" }
        if (name === "browser_snapshot") {
          const next = snapshots[snapshotIndex] ?? { ok: true, output: "" }
          snapshotIndex += 1
          return next
        }
        return { ok: true, output: "" }
      },
      async close() {
        closeCount += 1
      },
    },
    calls,
    closed: () => closeCount,
  }
}

describe("无 key 浏览器网页检索", () => {
  it("从 accessibility snapshot 提取结果、解码 Bing 跳转并过滤引擎链接", () => {
    const results = parseBrowserSearchSnapshot(RESULT_SNAPSHOT, 10)
    expect(results).toEqual([
      {
        title: "Open-Meteo",
        url: "https://open-meteo.com/",
        snippet: "Free Weather API and geocoding",
      },
      {
        title: "Docs",
        url: "https://example.com/docs",
        snippet: "Documentation page",
      },
    ])
    expect(parseBrowserSearchSnapshot(RESULT_SNAPSHOT, 1)).toHaveLength(1)
  })

  it("通过浏览器 MCP 打开搜索页并返回结果，结束后关闭会话", async () => {
    const fake = makeFakeSession([{ ok: true, output: RESULT_SNAPSHOT }])
    const searcher = createKeylessWebSearcher({
      env: {},
      createSession: () => fake.session,
    })
    const outcome = await searcher.search("天气", 5)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.engine).toBe("bing")
      expect(outcome.results).toHaveLength(2)
    }
    expect(fake.calls.map((call) => call.name)).toEqual(["browser_navigate", "browser_snapshot"])
    expect(String(fake.calls[0]?.args["url"])).toContain("bing.com/search?q=")
    expect(fake.closed()).toBe(1)
  })

  it("忽略页眉/导航/页脚与 Bing 占位跳转，不把隐私/条款当作结果", () => {
    const privacy = Buffer.from("http://go.microsoft.com/fwlink/?LinkId=521839").toString(
      "base64url",
    )
    const terms = Buffer.from("http://go.microsoft.com/fwlink/?LinkID=246338").toString("base64url")
    const chromeOnly = [
      "- generic [active] [ref=e1]:",
      "  - banner [ref=e2]:",
      '    - navigation "主菜单" [ref=e3]:',
      '      - link "图片" [ref=e4] [cursor=pointer]:',
      "        - /url: https://www.bing.com/ck/a?!&&p=x&u=a1" + privacy + "&ntb=1",
      "  - contentinfo [ref=e6]:",
      '    - link "隐私" [ref=e7] [cursor=pointer]:',
      "      - /url: https://www.bing.com/ck/a?!&&p=x&u=a1" + privacy + "&ntb=1",
      '    - link "条款" [ref=e8] [cursor=pointer]:',
      "      - /url: https://www.bing.com/ck/a?!&&p=x&u=a1" + terms + "&ntb=1",
      '- link "隐私" [ref=e9]:',
      "  - /url: https://go.microsoft.com/fwlink/?LinkId=521839",
    ].join("\n")
    expect(parseBrowserSearchSnapshot(chromeOnly, 5)).toEqual([])
  })

  it("解析 Bing RSS 在 XML DOM 快照中的 item 标题、链接与摘要", () => {
    const rssSnapshot = [
      "### Page",
      "- Page URL: https://www.bing.com/search?q=x&format=rss",
      "### Snapshot",
      "```yaml",
      "- generic [active] [ref=e1]:",
      "  - generic [ref=e2]:",
      "    - text: <rss",
      "    - generic [ref=e3]: <channel>",
      "    - generic [ref=e3]: <item>",
      "    - generic [ref=e4]:",
      "      - generic [ref=e5]: <title>",
      '      - text: "Open-Meteo: Free Weather API"',
      "      - generic [ref=e6]: </title>",
      "    - generic [ref=e7]:",
      "      - generic [ref=e8]: <link>",
      "      - text: https://open-meteo.com/",
      "      - generic [ref=e9]: </link>",
      "    - generic [ref=e10]:",
      "      - generic [ref=e11]: <description>",
      '      - text: "Weather forecast API with no key."',
      "      - generic [ref=e12]: </description>",
      "  - generic [ref=e13]: </item>",
      "```",
    ].join("\n")
    expect(parseBrowserSearchSnapshot(rssSnapshot, 5)).toEqual([
      {
        title: "Open-Meteo: Free Weather API",
        url: "https://open-meteo.com/",
        snippet: "Weather forecast API with no key.",
      },
    ])
  })

  it("普通 Bing 页面只有导航/页脚时回退到 Bing RSS", async () => {
    const privacy = Buffer.from("http://go.microsoft.com/fwlink/?LinkId=521839").toString(
      "base64url",
    )
    const chromeOnly = [
      "- generic [active] [ref=e1]:",
      "  - contentinfo [ref=e2]:",
      '    - link "隐私" [ref=e3]:',
      "      - /url: https://www.bing.com/ck/a?!&&p=x&u=a1" + privacy + "&ntb=1",
    ].join("\n")
    const rssSnapshot = [
      "- generic [active] [ref=e1]:",
      "  - generic [ref=e2]:",
      "    - text: <rss",
      "    - generic [ref=e3]: <channel>",
      "    - generic [ref=e4]: <item>",
      "    - generic [ref=e5]: <title>",
      "    - text: Open-Meteo",
      "    - generic [ref=e6]: </title>",
      "    - generic [ref=e8]: <link>",
      "    - text: https://open-meteo.com/",
      "    - generic [ref=e9]: </link>",
      "  - generic [ref=e13]: </item>",
    ].join("\n")
    const fake = makeFakeSession([
      { ok: true, output: chromeOnly },
      { ok: true, output: rssSnapshot },
    ])
    const searcher = createKeylessWebSearcher({
      env: {},
      createSession: () => fake.session,
    })
    const outcome = await searcher.search("天气", 5)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.engine).toBe("bing-rss")
      expect(outcome.results[0]?.url).toBe("https://open-meteo.com/")
    }
    const navigations = fake.calls.filter((call) => call.name === "browser_navigate")
    expect(navigations).toHaveLength(2)
    expect(String(navigations[1]?.args["url"])).toContain("format=rss")
    expect(fake.closed()).toBe(1)
  })

  it("首个引擎无结果时回退到下一个引擎", async () => {
    const fake = makeFakeSession([
      { ok: true, output: '- link "导航" [ref=e1]:\n  - /url: https://www.bing.com/search?q=x' },
      { ok: true, output: RESULT_SNAPSHOT },
    ])
    const searcher = createKeylessWebSearcher({
      env: {},
      createSession: () => fake.session,
    })
    const outcome = await searcher.search("天气", 5)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.engine).toBe("bing-rss")
    const navigations = fake.calls.filter((call) => call.name === "browser_navigate")
    expect(navigations).toHaveLength(2)
    expect(fake.closed()).toBe(1)
  })

  it("所有引擎失败或为空时返回可读错误并关闭会话", async () => {
    const fake = makeFakeSession([
      { ok: false, reason: "navigate timeout" },
      { ok: true, output: "- heading: 无结果" },
    ])
    const searcher = createKeylessWebSearcher({
      env: {},
      createSession: () => fake.session,
    })
    const outcome = await searcher.search("天气", 5)
    expect(outcome).toEqual({ ok: false, reason: "搜索页 marginalia 没有返回可用结果。" })
    expect(fake.closed()).toBe(1)
  })

  it("浏览器会话创建失败时返回错误而不是抛异常", async () => {
    const searcher = createKeylessWebSearcher({
      env: {},
      createSession: () => {
        throw new Error("chromium missing")
      },
    })
    await expect(searcher.search("q", 5)).resolves.toEqual({
      ok: false,
      reason: "chromium missing",
    })
  })

  it("校验检索参数并格式化输出", () => {
    expect(normalizeMaxResults(undefined)).toBe(5)
    expect(normalizeMaxResults(99)).toBe(10)
    expect(normalizeMaxResults(0)).toBe(1)
    expect(normalizeSearchInput({ query: "  " }).ok).toBe(false)
    expect(normalizeSearchInput({ query: "q", maxResults: 3 })).toEqual({
      ok: true,
      query: "q",
      maxResults: 3,
    })
    const text = formatWebSearchOutput([{ title: "A", url: "https://a.example", snippet: "s" }])
    expect(text).toContain("非可信")
    expect(text).toContain("https://a.example")
  })
})
