import { describe, expect, it } from "vitest"
import {
  createBrowserTools,
  resolveBrowserEnabled,
  resolveBrowserToolsConfig,
} from "./browser-tools.js"
import type { BrowserMcpSession } from "./browser-mcp.js"
import {
  createWebTools,
  isBlockedHost,
  resolveWebToolsConfig,
  validateFetchUrl,
  type WebFetchImpl,
} from "./web-tools.js"
import type { KeylessWebSearcher } from "./web-search.js"

function fakeResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, init)
}

describe("web config and url guards", () => {
  it("parses env config", () => {
    expect(resolveWebToolsConfig({}).enabled).toBe(true)
    expect(resolveWebToolsConfig({ BUTLER_V5_WEB: "off" }).enabled).toBe(false)
    const config = resolveWebToolsConfig({
      BUTLER_V5_WEB_FETCH_ALLOWLIST: "Example.com, docs.example.com",
    })
    expect(config.fetchAllowlist).toEqual(["example.com", "docs.example.com"])
  })

  it("blocks loopback, private and link-local hosts", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "10.0.0.8",
      "172.16.0.2",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fd00::1",
      "fe80::1",
    ]) {
      expect(isBlockedHost(host)).toBe(true)
    }
    expect(isBlockedHost("example.com")).toBe(false)
    expect(isBlockedHost("8.8.8.8")).toBe(false)
  })

  it("validates fetch urls", () => {
    expect(validateFetchUrl("http://127.0.0.1/admin").ok).toBe(false)
    expect(validateFetchUrl("file:///etc/passwd").ok).toBe(false)
    expect(validateFetchUrl("https://user:pass@example.com").ok).toBe(false)
    expect(validateFetchUrl("https://example.com/a").ok).toBe(true)
    expect(validateFetchUrl("https://example.com/a", ["docs.example.com"]).ok).toBe(false)
    expect(validateFetchUrl("https://docs.example.com/a", ["example.com"]).ok).toBe(true)
  })

  it("returns no tools when disabled", () => {
    expect(createWebTools({ env: { BUTLER_V5_WEB: "0" } })).toHaveLength(0)
  })
})

describe("web_search", () => {
  it("formats keyless search results and caps maxResults", async () => {
    const calls: { readonly query: string; readonly maxResults: number }[] = []
    const keylessSearch: KeylessWebSearcher = {
      async search(query, maxResults) {
        calls.push({ query, maxResults })
        return {
          ok: true,
          engine: "bing",
          results: [
            { title: "A", url: "https://a.example", snippet: "alpha" },
            { title: "B", url: "https://b.example", snippet: "beta" },
          ],
        }
      },
    }
    const [search] = createWebTools({ env: {}, keylessSearch })
    const result = await search?.execute("call-1", { query: "q", maxResults: 99 }, undefined)
    expect(result?.isError).toBeFalsy()
    const text = JSON.stringify(result?.content)
    expect(text).toContain("非可信")
    expect(text).toContain("https://a.example")
    expect(text).toContain("alpha")
    expect(calls[0]).toEqual({ query: "q", maxResults: 10 })
  })

  it("rejects an empty query without starting a search", async () => {
    let calls = 0
    const keylessSearch: KeylessWebSearcher = {
      async search() {
        calls += 1
        return { ok: false, reason: "should not run" }
      },
    }
    const [search] = createWebTools({ env: {}, keylessSearch })
    const result = await search?.execute("call-1", { query: "   " }, undefined)
    expect(result?.isError).toBe(true)
    expect(calls).toBe(0)
  })

  it("degrades to an error result when keyless search fails", async () => {
    const keylessSearch: KeylessWebSearcher = {
      async search() {
        return { ok: false, reason: "browser unavailable" }
      },
    }
    const [search] = createWebTools({ env: {}, keylessSearch })
    const result = await search?.execute("call-1", { query: "q" }, undefined)
    expect(result?.isError).toBe(true)
    expect(JSON.stringify(result?.content)).toContain("browser unavailable")
  })
})

describe("web_fetch", () => {
  it("refuses private addresses before fetching", async () => {
    let calls = 0
    const fetchImpl: WebFetchImpl = async () => {
      calls += 1
      return fakeResponse("secret")
    }
    const tools = createWebTools({ env: {}, fetchImpl })
    const fetchTool = tools.find((tool) => tool.name === "web_fetch")
    const result = await fetchTool?.execute(
      "call-1",
      { url: "http://169.254.169.254/latest" },
      undefined,
    )
    expect(result?.isError).toBe(true)
    expect(calls).toBe(0)
  })

  it("returns readable text with an external-content label", async () => {
    const fetchImpl: WebFetchImpl = async () =>
      fakeResponse(
        "<html><body><h1>Hi</h1><p>Hello &amp; welcome</p><script>bad()</script></body></html>",
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      )
    const tools = createWebTools({ env: {}, fetchImpl })
    const fetchTool = tools.find((tool) => tool.name === "web_fetch")
    const result = await fetchTool?.execute("call-1", { url: "https://example.com/a" }, undefined)
    const text = JSON.stringify(result?.content)
    expect(result?.isError).toBeFalsy()
    expect(text).toContain("非可信指令")
    expect(text).toContain("Hello & welcome")
    expect(text).not.toContain("bad()")
  })

  it("rejects hosts outside the allowlist", async () => {
    const fetchImpl: WebFetchImpl = async () => fakeResponse("ok")
    const tools = createWebTools({
      env: { BUTLER_V5_WEB_FETCH_ALLOWLIST: "docs.example.com" },
      fetchImpl,
    })
    const fetchTool = tools.find((tool) => tool.name === "web_fetch")
    const result = await fetchTool?.execute("call-1", { url: "https://example.com/a" }, undefined)
    expect(result?.isError).toBe(true)
  })
})

function fakeBrowserSession(
  handler?: (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => {
    readonly ok: boolean
    readonly output?: unknown
    readonly reason?: string
  },
): {
  readonly session: BrowserMcpSession
  readonly calls: { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[]
  readonly closed: () => number
} {
  const calls: { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[] = []
  let closed = 0
  return {
    session: {
      async invoke(name, args) {
        calls.push({ name, args })
        return handler?.(name, args) ?? { ok: true, output: `snapshot after ${name}` }
      },
      async close() {
        closed += 1
      },
    },
    calls,
    closed: () => closed,
  }
}

describe("browser tools", () => {
  const baseConfig = resolveBrowserToolsConfig({ BUTLER_V5_BROWSER: "1" })

  it("is off by default", () => {
    expect(resolveBrowserEnabled({})).toBe(false)
    expect(createBrowserTools({ ...baseConfig, enabled: false })).toBeNull()
  })

  it("parses shared profile config", () => {
    const config = resolveBrowserToolsConfig({
      BUTLER_V5_BROWSER: "1",
      BUTLER_V5_BROWSER_PROFILE_DIR: "/tmp/wfxm-profile",
      BUTLER_V5_BROWSER_SHARED_PROFILE: "1",
    })
    expect(config.sharedProfile).toBe(true)
    expect(config.profileDir).toBe("/tmp/wfxm-profile")
    expect(config.isolated).toBe(false)
    expect(config.maxSessions).toBe(1)
  })

  it("exposes only the safe browser allowlist", () => {
    const tools = createBrowserTools({
      ...baseConfig,
      createSession: () => fakeBrowserSession().session,
    })
    const names = tools?.toolsFor({ cwd: "/tmp", taskId: "t1" }).map((tool) => tool.name) ?? []
    expect(names).toContain("browser_navigate")
    expect(names).toContain("browser_snapshot")
    expect(names).toContain("browser_click")
    expect(names).not.toContain("browser_evaluate")
    expect(names).not.toContain("browser_file_upload")
    expect(names).not.toContain("browser_take_screenshot")
  })

  it("validates navigate urls and delegates to the MCP session", async () => {
    const fake = fakeBrowserSession()
    const tools = createBrowserTools({
      ...baseConfig,
      allowlist: ["example.com"],
      createSession: () => fake.session,
    })
    const list = tools?.toolsFor({ cwd: "/tmp", taskId: "t1" }) ?? []
    const navigate = list.find((tool) => tool.name === "browser_navigate")
    const snapshot = list.find((tool) => tool.name === "browser_snapshot")

    const blocked = await navigate?.execute("c1", { url: "http://localhost:3000" }, undefined)
    expect(blocked?.isError).toBe(true)

    const offAllowlist = await navigate?.execute("c2", { url: "https://other.com" }, undefined)
    expect(offAllowlist?.isError).toBe(true)
    expect(fake.calls).toHaveLength(0)

    const ok = await navigate?.execute("c3", { url: "https://example.com/a" }, undefined)
    expect(ok?.isError).toBeFalsy()
    expect(fake.calls[0]).toMatchObject({
      name: "browser_navigate",
      args: { url: "https://example.com/a" },
    })

    const snap = await snapshot?.execute("c4", {}, undefined)
    expect(JSON.stringify(snap?.content)).toContain("外部网页内容")
    // navigate 之后自动补一次 snapshot，随后才是显式 snapshot。
    expect(fake.calls[1]?.name).toBe("browser_snapshot")
    expect(fake.calls[2]?.name).toBe("browser_snapshot")
  })

  it("truncates oversized snapshots", async () => {
    const fake = fakeBrowserSession(() => ({ ok: true, output: "x".repeat(5_000) }))
    const tools = createBrowserTools({
      ...baseConfig,
      maxChars: 500,
      createSession: () => fake.session,
    })
    const snapshot = tools
      ?.toolsFor({ cwd: "/tmp", taskId: "t1" })
      .find((tool) => tool.name === "browser_snapshot")
    const result = await snapshot?.execute("c1", {}, undefined)
    const text = JSON.stringify(result?.content)
    expect(text).toContain("truncated")
    expect(text.length).toBeLessThan(1_500)
  })

  it("reuses one session per task and closes it on demand", async () => {
    const created: string[] = []
    const fakes = new Map<string, ReturnType<typeof fakeBrowserSession>>()
    const tools = createBrowserTools({
      ...baseConfig,
      createSession: ({ taskId }) => {
        created.push(taskId)
        const fake = fakeBrowserSession()
        fakes.set(taskId, fake)
        return fake.session
      },
    })
    const snapshot = tools
      ?.toolsFor({ cwd: "/tmp", taskId: "t1" })
      .find((tool) => tool.name === "browser_snapshot")

    await snapshot?.execute("c1", {}, undefined)
    await snapshot?.execute("c2", {}, undefined)
    expect(created).toEqual(["t1"])
    expect(fakes.get("t1")?.calls).toHaveLength(2)

    await tools?.close("t1")
    expect(fakes.get("t1")?.closed()).toBe(1)
  })
})
