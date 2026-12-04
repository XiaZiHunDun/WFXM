import { describe, expect, it, vi } from "vitest"
import type {
  IncidentRecord,
  IncidentRecordInput,
  IncidentStore,
  SupportTicket,
  SupportTicketInput,
  SupportTicketStore,
} from "@butler/persistence"
import {
  createIncidentService,
  redactIncidentDetail,
  sanitizeFeedbackNote,
  sanitizeIncidentSummary,
  type IncidentLogger,
} from "./incident-service.js"

function toRecord(input: IncidentRecordInput): IncidentRecord {
  return {
    incidentId: input.incidentId,
    createdAt: input.createdAt,
    lastSeenAt: input.lastSeenAt,
    occurrenceCount: 1,
    status: "open",
    stage: input.stage,
    errorCode: input.errorCode,
    turnId: input.turnId ?? null,
    messageId: input.messageId ?? null,
    conversationId: input.conversationId ?? null,
    subject: input.subject ?? "",
    projectId: input.projectId ?? null,
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    stepId: input.stepId ?? null,
    toolName: input.toolName ?? null,
    summary: input.summary ?? "",
    detail: input.detail ?? {},
    appVersion: input.appVersion ?? null,
  }
}

function fakeStore(seed: readonly IncidentRecord[] = []): IncidentStore & {
  readonly rows: IncidentRecord[]
  readonly lastInput: () => IncidentRecordInput | null
} {
  const rows = [...seed]
  let last: IncidentRecordInput | null = null
  return {
    rows,
    lastInput: () => last,
    async record(input) {
      last = input
      const record = toRecord(input)
      rows.push(record)
      return record
    },
    async getById(incidentId) {
      return rows.find((row) => row.incidentId === incidentId) ?? null
    },
    async findLastOpen(subject) {
      const matches = rows.filter((row) => row.subject === subject && row.status === "open")
      return matches[matches.length - 1] ?? null
    },
    async list() {
      return rows
    },
    async stats() {
      return { total: 0, byErrorCode: [], byStage: [], byAppVersion: [] }
    },
    async prune() {
      return 0
    },
  }
}

function silentLogger(): IncidentLogger & {
  info: ReturnType<typeof vi.fn>
  warn: ReturnType<typeof vi.fn>
  error: ReturnType<typeof vi.fn>
} {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

function fakeFeedbackStore(): SupportTicketStore & { readonly rows: SupportTicket[] } {
  const rows: SupportTicket[] = []
  return {
    rows,
    async create(input: SupportTicketInput) {
      const ticket: SupportTicket = {
        ticketId: input.ticketId,
        incidentId: input.incidentId ?? null,
        subject: input.subject ?? "",
        note: input.note ?? "",
        status: "open",
        createdAt: input.createdAt,
        closedAt: null,
      }
      rows.push(ticket)
      return ticket
    },
    async getById(ticketId) {
      return rows.find((row) => row.ticketId === ticketId) ?? null
    },
    async findOpenByIncident(incidentId, subject) {
      return (
        rows.find(
          (row) =>
            row.incidentId === incidentId &&
            row.status === "open" &&
            (subject === undefined || row.subject === subject),
        ) ?? null
      )
    },
    async list() {
      return rows
    },
    async pruneClosed() {
      return 0
    },
  }
}

describe("redactIncidentDetail", () => {
  it("keeps only allowlisted scalars and drops secrets / message text / objects", () => {
    const out = redactIncidentDetail({
      toolName: "send_wechat_file",
      parameterKeys: ["path", "caption"],
      fileSize: 1024,
      retryCount: 1,
      delegated: false,
      token: "sk-secret",
      userText: "用户原文",
      apiKey: "abc",
      nested: { secret: "x" },
    })
    expect(out).toEqual({
      toolName: "send_wechat_file",
      parameterKeys: ["path", "caption"],
      fileSize: 1024,
      retryCount: 1,
      delegated: false,
    })
    expect(JSON.stringify(out)).not.toContain("sk-secret")
    expect(JSON.stringify(out)).not.toContain("用户原文")
  })

  it("collapses whitespace and clips long summaries", () => {
    expect(sanitizeIncidentSummary("  a\n\nb  ")).toBe("a b")
    expect(sanitizeIncidentSummary("x".repeat(300)).length).toBeLessThanOrEqual(201)
  })

  it("sanitizes feedback notes and redacts obvious secrets", () => {
    expect(sanitizeFeedbackNote("  安装\n失败  ")).toBe("安装 失败")
    expect(sanitizeFeedbackNote("token sk-abcdef1234567890")).toBe("token sk-***")
    expect(sanitizeFeedbackNote("Authorization: Bearer abcdefghijklmnop")).toBe(
      "Authorization: Bearer ***",
    )
    expect(sanitizeFeedbackNote("y".repeat(600)).length).toBeLessThanOrEqual(501)
  })
})

describe("createIncidentService", () => {
  it("generates Crockford Base32 `IN-XXXXXX` ids", async () => {
    const store = fakeStore()
    const service = createIncidentService(store, { logger: silentLogger() })
    for (let i = 0; i < 25; i += 1) {
      const { incidentId, persisted } = await service.record({
        stage: "llm",
        errorCode: "E-LLM-01",
      })
      expect(persisted).toBe(true)
      expect(incidentId).toMatch(/^IN-[0-9A-HJKMNP-TV-Z]{6}$/)
    }
  })

  it("writes a redacted record with the resolved error code", async () => {
    const store = fakeStore()
    const service = createIncidentService(store, { logger: silentLogger() })
    const result = await service.record({
      stage: "tool",
      error: new Error("tool execution failed"),
      turnId: "turn-1",
      conversationId: "conv-1",
      subject: "owner",
      toolName: "run_command",
      detail: { parameterKeys: ["cmd"], token: "secret" },
    })
    expect(result.persisted).toBe(true)
    const stored = store.rows[0]
    expect(stored?.errorCode).toBe("E-TOOL-01")
    expect(stored?.toolName).toBe("run_command")
    expect(stored?.detail).toEqual({ parameterKeys: ["cmd"] })
  })

  it("still returns a valid id when persistence fails", async () => {
    const logger = silentLogger()
    const failing: IncidentStore = {
      async record() {
        throw new Error("db down")
      },
      async getById() {
        return null
      },
      async findLastOpen() {
        return null
      },
      async list() {
        return []
      },
      async stats() {
        return { total: 0, byErrorCode: [], byStage: [], byAppVersion: [] }
      },
      async prune() {
        return 0
      },
    }
    const service = createIncidentService(failing, { logger })
    const result = await service.record({
      stage: "inbound",
      errorCode: "E-DB-01",
      turnId: "turn-2",
    })
    expect(result.persisted).toBe(false)
    expect(result.incidentId).toMatch(/^IN-[0-9A-HJKMNP-TV-Z]{6}$/)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("persist-failed"),
      expect.anything(),
    )
  })

  it("enforces owner scope when looking up by id", async () => {
    const seed = toRecord({
      incidentId: "IN-7K3F9Q",
      stage: "llm",
      errorCode: "E-LLM-01",
      createdAt: new Date("2026-12-04T00:00:00.000Z"),
      lastSeenAt: new Date("2026-12-04T00:00:00.000Z"),
      subject: "owner",
    })
    const service = createIncidentService(fakeStore([seed]), { logger: silentLogger() })
    expect((await service.findIncident("in-7k3f9q", "owner"))?.incidentId).toBe("IN-7K3F9Q")
    expect(await service.findIncident("IN-7K3F9Q", "someone-else")).toBeNull()
  })

  it("creates a feedback ticket for the latest incident and reuses the open one", async () => {
    const seed = toRecord({
      incidentId: "IN-7K3F9Q",
      stage: "tool",
      errorCode: "E-TOOL-01",
      createdAt: new Date("2026-12-04T00:00:00.000Z"),
      lastSeenAt: new Date("2026-12-04T00:00:00.000Z"),
      subject: "owner",
    })
    const feedbackStore = fakeFeedbackStore()
    const service = createIncidentService(fakeStore([seed]), {
      feedbackStore,
      logger: silentLogger(),
      now: () => Date.parse("2026-12-04T00:00:00.000Z"),
    })

    const first = await service.createFeedback({
      subject: "owner",
      note: "  安装\n失败 sk-abcdef1234567890 ",
    })
    expect(first?.incidentId).toBe("IN-7K3F9Q")
    expect(first?.ticketId).toMatch(/^FB-[0-9A-HJKMNP-TV-Z]{6}$/)
    expect(first?.reused).toBe(false)
    expect(feedbackStore.rows[0]?.note).toBe("安装 失败 sk-***")

    const second = await service.createFeedback({ subject: "owner" })
    expect(second).toMatchObject({
      ticketId: first?.ticketId,
      incidentId: "IN-7K3F9Q",
      reused: true,
    })
  })

  it("rejects feedback for another owner or when no incident exists", async () => {
    const seed = toRecord({
      incidentId: "IN-7K3F9Q",
      stage: "tool",
      errorCode: "E-TOOL-01",
      createdAt: new Date("2026-12-04T00:00:00.000Z"),
      lastSeenAt: new Date("2026-12-04T00:00:00.000Z"),
      subject: "owner",
    })
    const service = createIncidentService(fakeStore([seed]), {
      feedbackStore: fakeFeedbackStore(),
      logger: silentLogger(),
    })
    expect(await service.createFeedback({ subject: "someone-else" })).toBeNull()
    expect(
      await service.createFeedback({ subject: "owner", incidentId: "IN-NOTFND" }),
    ).toBeNull()
  })
})
