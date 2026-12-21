/**
 * 真实外部能力本地 stub smoke（MCP / 邮件 / web_search）。
 *
 * 目标：不联网、不落 key、不碰宿主机真实服务，用本地确定性 stub 把三条
 * 外部能力链路都从真实 `/v1/wechat/inbound` + 真实 provider/extra-tools 走通：
 *   1. MCP：本地 HTTP JSON-RPC stub + 临时 manifest + consent + 只读白名单，
 *      真实 `bootstrapMcpTools` → MCP client → 能力桥（`weather_forecast` /
 *      `git_list_issues`）执行；未放行能力返回暂不可用且不触发远端调用；
 *      另验证无 endpoint 的 stub 分支基线。
 *   2. 邮件：真实 `mail-query` 桥 + 临时 stub 脚本（与 eval 环境同源），
 *      `email_search/read/download` 走通并落盘；`email_send` 只暂存不发信，
 *      必须下一轮用户显式「确认发送」才发送并写 `mail.send` 审计；「取消发送」
 *      丢弃待发内容。
 *   3. web_search：注入确定性检索器，经真实入站调用并记录检索参数；
 *      `BUTLER_V5_WEB=0` 时不注册工具、不触发检索。
 */
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { auditEvents } from "@butler/persistence/schema.js"
import type { KeylessWebSearcher } from "@butler/runtime/web/index.js"
import { createButlerExtraTools } from "../../apps/api/src/butler/extra-tools.js"
import { MAIL_STUB_SOURCE } from "../../scripts/acceptance/eval-environment.js"
import { makeAcceptanceApp, sendWechatMessage, textEntry, toolCallEntry } from "./harness.js"

const MAIL_OFF = {
  BUTLER_V5_MAIL_ENABLED: "0",
} as const

const WEB_OFF = {
  BUTLER_V5_WEB: "0",
} as const

const MCP_OFF = {
  BUTLER_V5_MCP_ENABLED: "0",
} as const

interface McpCall {
  readonly method: string
  readonly params?: Record<string, unknown>
}

const MCP_STUB_TOOLS = [
  { name: "geocoding", description: "地名解析", inputSchema: { type: "object" } },
  { name: "weather_forecast", description: "天气预报", inputSchema: { type: "object" } },
  { name: "air_quality", description: "空气质量", inputSchema: { type: "object" } },
  { name: "list_issues", description: "Issue 列表", inputSchema: { type: "object" } },
  { name: "search_issues", description: "Issue 搜索", inputSchema: { type: "object" } },
  { name: "list_pull_requests", description: "PR 列表", inputSchema: { type: "object" } },
  { name: "get_pull_request", description: "PR 详情", inputSchema: { type: "object" } },
  { name: "get_pull_request_status", description: "PR CI 状态", inputSchema: { type: "object" } },
] as const

function mcpStubToolResult(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "geocoding":
      return JSON.stringify({
        results: [{ name: "北京", latitude: 39.9042, longitude: 116.4074 }],
      })
    case "weather_forecast":
      return `本地MCP天气：${String(args["latitude"])},${String(args["longitude"])} 晴 16℃`
    case "air_quality":
      return "本地MCP空气质量：AQI 42 良"
    case "list_issues":
      return `本地MCP Issue 列表：${String(args["owner"])}/${String(args["repo"])}`
    case "search_issues":
      return `本地MCP Issue 搜索：${String(args["q"])}`
    case "list_pull_requests":
      return "本地MCP PR 列表：#7"
    case "get_pull_request":
      return `本地MCP PR 详情：#${String(args["pull_number"])}`
    case "get_pull_request_status":
      return "本地MCP CI：success"
    default:
      return `本地MCP未知工具：${name}`
  }
}

async function startMcpHttpStub(): Promise<{
  readonly url: string
  readonly calls: readonly McpCall[]
  readonly close: () => Promise<void>
}> {
  const calls: McpCall[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      let payload: { id?: number; method?: string; params?: unknown } = {}
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof payload
      } catch {
        payload = {}
      }
      const method = payload.method ?? ""
      const params =
        payload.params !== null && typeof payload.params === "object"
          ? (payload.params as Record<string, unknown>)
          : undefined
      if (!method.startsWith("notifications/")) {
        calls.push({ method, ...(params === undefined ? {} : { params }) })
      }
      if (method.startsWith("notifications/")) {
        res.writeHead(202, { "content-type": "application/json" })
        res.end()
        return
      }
      const id = payload.id ?? null
      const send = (result: unknown) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "local-mcp-stub-session",
        })
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
      }
      if (method === "initialize") {
        send({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "local-mcp-stub", version: "0.0.1" },
        })
        return
      }
      if (method === "tools/list") {
        send({ tools: MCP_STUB_TOOLS })
        return
      }
      if (method === "tools/call") {
        const name = typeof params?.["name"] === "string" ? params["name"] : ""
        const args =
          params?.["arguments"] !== null &&
          typeof params?.["arguments"] === "object" &&
          !Array.isArray(params?.["arguments"])
            ? (params?.["arguments"] as Record<string, unknown>)
            : {}
        send({ content: [{ type: "text", text: mcpStubToolResult(name, args) }] })
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `unknown method ${method}` },
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

function toolCallArguments(call: McpCall | undefined): Record<string, unknown> | undefined {
  const args = call?.params?.["arguments"]
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined
}

describe("acceptance/external-capabilities (本地 stub live smoke)", () => {
  it("MCP：本地 HTTP stub 经 manifest + consent + 只读白名单走通能力桥", async () => {
    const stub = await startMcpHttpStub()
    const root = mkdtempSync(join(tmpdir(), "wb-ext-mcp-"))
    try {
      const manifestPath = join(root, "mcp-manifest.json")
      writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            version: 1,
            servers: [
              {
                id: "open_meteo",
                transport: "http",
                url: stub.url,
                tools: ["geocoding", "weather_forecast", "air_quality"].map((name) => ({
                  name,
                  risk: "low",
                })),
              },
              {
                id: "github",
                transport: "http",
                url: stub.url,
                tools: [
                  "list_issues",
                  "search_issues",
                  "list_pull_requests",
                  "get_pull_request",
                  "get_pull_request_status",
                ].map((name) => ({ name, risk: "low" })),
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      )
      const app = await makeAcceptanceApp({
        overrides: {
          ...MAIL_OFF,
          ...WEB_OFF,
          BUTLER_V5_MCP_ENABLED: "1",
          BUTLER_V5_MCP_MANIFEST_PATH: manifestPath,
          BUTLER_V5_MCP_REQUIRE_CONSENT: "1",
          BUTLER_V5_MCP_CONSENT: "open_meteo,github",
          BUTLER_V5_MCP_ALLOW_PRIVATE_HOSTS: "1",
          BUTLER_V5_MCP_READONLY_TOOLS:
            "mcp_open_meteo_geocoding,mcp_open_meteo_weather_forecast,mcp_github_list_issues",
          BUTLER_V5_MCP_SERVER_ID: "",
          BUTLER_V5_MCP_URL: "",
          BUTLER_V5_MCP_COMMAND: "",
          BUTLER_V5_MCP_TRANSPORT: "",
          BUTLER_V5_MCP_ARGS: "",
          BUTLER_V5_MCP_TOOL_NAMES: "",
          BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: "",
        },
      })
      try {
        const bundle = app.wiring.mcp
        expect(bundle.mode).toBe("multi")
        expect(bundle.servers.map((server) => server.serverId).sort()).toEqual([
          "github",
          "open_meteo",
        ])
        const runtimeNames = bundle.runtimeTools.map((tool) => tool.name as string)
        expect(runtimeNames).toEqual(
          expect.arrayContaining([
            "mcp_open_meteo_geocoding",
            "mcp_open_meteo_weather_forecast",
            "mcp_github_list_issues",
          ]),
        )

        // 未进只读白名单的能力：返回暂不可用信封，且不触发真实 MCP 调用。
        const extraTools = createButlerExtraTools({
          wiring: app.wiring,
          env: process.env,
          projects: { wechat: app.workspaceRoot },
        })
        const directInput = {
          conversationId: "c-ext-mcp-allow",
          userId: "u-owner",
          projectId: "wechat",
          content: "查 CI 状态",
        }
        const ci = extraTools(directInput).find((tool) => tool.spec.name === "git_ci_status")
        expect(ci).toBeDefined()
        await expect(
          ci?.execute({ owner: "acme", repo: "app", number: 9 }, {} as never),
        ).resolves.toContain("暂不可用")
        expect(
          stub.calls.some(
            (call) =>
              call.method === "tools/call" && call.params?.["name"] === "get_pull_request_status",
          ),
        ).toBe(false)

        app.setFixtures({
          plan: [
            toolCallEntry("weather_forecast", { location: "北京" }, "tc-weather"),
            toolCallEntry(
              "git_list_issues",
              { owner: "acme", repo: "app", state: "open", limit: 2 },
              "tc-issues",
            ),
            textEntry("外部能力 smoke 完成"),
          ],
        })
        const res = await sendWechatMessage(app, {
          content: "查北京天气和 acme/app 的 issue",
          conversationId: "c-ext-mcp-live",
        })
        expect(res.status).toBe(201)
        expect(res.reply).toContain("外部能力 smoke 完成")
        expect(res.toolNames).toEqual(
          expect.arrayContaining(["weather_forecast", "git_list_issues"]),
        )

        const toolCalls = stub.calls.filter((call) => call.method === "tools/call")
        expect(toolCalls.map((call) => call.params?.["name"])).toEqual(
          expect.arrayContaining(["geocoding", "weather_forecast", "list_issues"]),
        )
        expect(toolCalls.some((call) => call.params?.["name"] === "air_quality")).toBe(false)
        expect(
          toolCallArguments(toolCalls.find((call) => call.params?.["name"] === "geocoding")),
        ).toMatchObject({ name: "北京", count: 1 })
        expect(
          toolCallArguments(toolCalls.find((call) => call.params?.["name"] === "weather_forecast")),
        ).toMatchObject({ latitude: 39.9042, longitude: 116.4074, forecast_days: 3 })
        expect(
          toolCallArguments(toolCalls.find((call) => call.params?.["name"] === "list_issues")),
        ).toEqual({ owner: "acme", repo: "app", state: "open", per_page: 2 })
      } finally {
        await app.close()
      }
    } finally {
      await stub.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it("MCP stub 分支基线：无 endpoint 时注册占位能力并返回暂不可用", async () => {
    const app = await makeAcceptanceApp({
      overrides: {
        ...MAIL_OFF,
        ...WEB_OFF,
        BUTLER_V5_MCP_ENABLED: "1",
        BUTLER_V5_MCP_SERVER_ID: "open_meteo",
        BUTLER_V5_MCP_TOOL_NAMES: "geocoding,weather_forecast",
        BUTLER_V5_MCP_READONLY_TOOLS: "mcp_geocoding,mcp_weather_forecast",
        BUTLER_V5_MCP_MANIFEST_PATH: "",
        BUTLER_V5_MCP_URL: "",
        BUTLER_V5_MCP_COMMAND: "",
        BUTLER_V5_MCP_TRANSPORT: "",
        BUTLER_V5_MCP_ARGS: "",
        BUTLER_V5_MCP_REQUIRE_CONSENT: "0",
        BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: "",
      },
    })
    try {
      expect(app.wiring.mcp.mode).toBe("stub")
      expect(app.wiring.mcp.runtimeTools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["mcp_geocoding", "mcp_weather_forecast"]),
      )
      const extraTools = createButlerExtraTools({
        wiring: app.wiring,
        env: process.env,
        projects: { wechat: app.workspaceRoot },
      })
      const tool = extraTools({
        conversationId: "c-ext-mcp-stub-direct",
        userId: "u-owner",
        projectId: "wechat",
        content: "查天气",
      }).find((entry) => entry.spec.name === "weather_forecast")
      expect(tool).toBeDefined()
      await expect(tool?.execute({ location: "北京" }, {} as never)).resolves.toContain("暂不可用")
    } finally {
      await app.close()
    }
  }, 60_000)

  it("邮件：stub 邮件桥走通检索/读取/下载，email_send 两阶段确认后才发送并写审计", async () => {
    const root = mkdtempSync(join(tmpdir(), "wb-ext-mail-"))
    const stubPath = join(root, "mail-stub.mjs")
    const downloadsRoot = join(root, "downloads")
    writeFileSync(stubPath, MAIL_STUB_SOURCE, "utf8")
    chmodSync(stubPath, 0o755)
    const app = await makeAcceptanceApp({
      overrides: {
        ...MCP_OFF,
        ...WEB_OFF,
        BUTLER_V5_MAIL_ENABLED: "1",
        BUTLER_V5_MAIL_HOST: "eval.local",
        BUTLER_V5_MAIL_PORT: "993",
        BUTLER_V5_MAIL_SECURE: "0",
        BUTLER_V5_MAIL_USER: "eval@example.test",
        BUTLER_V5_MAIL_PASSWORD: "eval-fixture-password",
        BUTLER_V5_MAIL_PYTHON: stubPath,
        BUTLER_V5_MAIL_DOWNLOAD_DIR: downloadsRoot,
        BUTLER_V5_MAIL_TIMEOUT_MS: "5000",
        BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: "",
      },
    })
    const convId = "c-ext-mail-live"
    try {
      app.setFixtures({
        plan: [
          toolCallEntry("email_search", { unread: true }, "tc-mail-search"),
          toolCallEntry("email_read", { uid: 102 }, "tc-mail-read"),
          toolCallEntry("email_download", { uid: 102, index: 1 }, "tc-mail-download"),
          toolCallEntry(
            "email_send",
            { to: "boss@example.com", subject: "Q4 进展", body: "本周已完成验收补齐。" },
            "tc-mail-send",
          ),
          textEntry("邮件已处理，等待确认发送"),
        ],
      })
      const first = await sendWechatMessage(app, {
        content: "查未读邮件，读财务那封，下载发票，再给老板草拟周报",
        conversationId: convId,
      })
      expect(first.status).toBe(201)
      expect(first.reply).toContain("邮件已处理")
      expect(first.toolNames).toEqual(
        expect.arrayContaining(["email_search", "email_read", "email_download", "email_send"]),
      )
      expect(readdirSync(downloadsRoot)).toContain("发票-202612.pdf")
      expect(readFileSync(join(downloadsRoot, "发票-202612.pdf"), "utf8")).toContain("eval fixture")
      const beforeConfirm = await app.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.conversationId, convId))
      expect(beforeConfirm.filter((row) => row.action === "mail.send")).toHaveLength(0)

      // 下一轮显式「确认发送」：确定性 hook 在模型之前发送，不消耗 LLM fixture。
      app.setFixtures({ plan: [textEntry("SHOULD_NOT_BE_USED_CONFIRM")] })
      const confirmed = await sendWechatMessage(app, {
        content: "确认发送",
        conversationId: convId,
      })
      expect(confirmed.status).toBe(201)
      expect(confirmed.reply).toContain("已发送邮件")
      expect(confirmed.reply).toContain("eval-sent-1")
      expect(confirmed.reply).not.toContain("SHOULD_NOT_BE_USED_CONFIRM")
      const afterConfirm = await app.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.conversationId, convId))
      const sentRows = afterConfirm.filter((row) => row.action === "mail.send")
      expect(sentRows).toHaveLength(1)
      expect(sentRows[0]?.detail).toMatchObject({
        outcome: "sent",
        to: "boss@example.com",
        subject: "Q4 进展",
        messageId: "eval-sent-1",
      })

      // 重复确认不二次发送。
      app.setFixtures({ plan: [textEntry("没有待发送内容")] })
      const duplicate = await sendWechatMessage(app, {
        content: "确认发送",
        conversationId: convId,
      })
      expect(duplicate.status).toBe(201)
      expect(duplicate.reply).toContain("没有待发送内容")
      const afterDuplicate = await app.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.conversationId, convId))
      expect(afterDuplicate.filter((row) => row.action === "mail.send")).toHaveLength(1)

      // 再次暂存后「取消发送」：只回复取消，不发送、不新增审计。
      app.setFixtures({
        plan: [
          toolCallEntry(
            "email_send",
            { to: "boss@example.com", subject: "取消测试", body: "不应发出" },
            "tc-mail-cancel",
          ),
          textEntry("已暂存取消测试预览"),
        ],
      })
      const staged = await sendWechatMessage(app, {
        content: "再拟一封取消测试邮件",
        conversationId: convId,
      })
      expect(staged.reply).toContain("已暂存取消测试预览")
      app.setFixtures({ plan: [textEntry("SHOULD_NOT_BE_USED_CANCEL")] })
      const cancelled = await sendWechatMessage(app, {
        content: "取消发送",
        conversationId: convId,
      })
      expect(cancelled.status).toBe(201)
      expect(cancelled.reply).toContain("已取消待发送邮件")
      expect(cancelled.reply).not.toContain("SHOULD_NOT_BE_USED_CANCEL")
      const afterCancel = await app.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.conversationId, convId))
      expect(afterCancel.filter((row) => row.action === "mail.send")).toHaveLength(1)
    } finally {
      await app.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 90_000)

  it("web_search：注入确定性检索器经真实入站调用，BUTLER_V5_WEB=0 时关闭", async () => {
    const calls: { readonly query: string; readonly maxResults: number }[] = []
    const searcher: KeylessWebSearcher = {
      async search(query, maxResults) {
        calls.push({ query, maxResults })
        return {
          ok: true,
          engine: "local-stub",
          results: [
            { title: "本地检索结果", url: "https://example.test/a", snippet: "stub snippet" },
          ],
        }
      },
    }
    const app = await makeAcceptanceApp({
      keylessWebSearch: searcher,
      overrides: {
        ...MCP_OFF,
        ...MAIL_OFF,
        BUTLER_V5_WEB: "1",
        BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: "",
      },
    })
    try {
      app.setFixtures({
        plan: [
          toolCallEntry("web_search", { query: "空气净化器 对比", maxResults: 2 }, "tc-web"),
          textEntry("检索完成"),
        ],
      })
      const res = await sendWechatMessage(app, {
        content: "查一下空气净化器对比",
        conversationId: "c-ext-web-live",
      })
      expect(res.status).toBe(201)
      expect(res.reply).toContain("检索完成")
      expect(res.toolNames).toContain("web_search")
      expect(calls).toEqual([{ query: "空气净化器 对比", maxResults: 2 }])
    } finally {
      await app.close()
    }

    const offApp = await makeAcceptanceApp({
      keylessWebSearch: searcher,
      overrides: {
        ...MCP_OFF,
        ...MAIL_OFF,
        BUTLER_V5_WEB: "0",
        BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: "",
      },
    })
    try {
      const extraTools = createButlerExtraTools({
        wiring: offApp.wiring,
        env: process.env,
        projects: { wechat: offApp.workspaceRoot },
      })
      const names = extraTools({
        conversationId: "c-ext-web-off",
        userId: "u-owner",
        projectId: "wechat",
        content: "查一下",
      }).map((tool) => tool.spec.name)
      expect(names).not.toContain("web_search")
      expect(calls).toHaveLength(1)
    } finally {
      await offApp.close()
    }
  }, 60_000)
})
