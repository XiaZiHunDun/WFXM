import { describe, expect, it } from "vitest"
import { Hono } from "hono"
import type {
  IncidentListFilter,
  IncidentRecord,
  IncidentStatsFilter,
} from "@butler/persistence"
import type { Wiring } from "../../bootstrap/wiring.js"
import type { IncidentService } from "../../observability/incident-service.js"
import { parseSinceQuery, registerIncidentRoutes } from "./incidents.js"

const RECORD: IncidentRecord = {
  incidentId: "IN-7K3F9Q",
  createdAt: new Date("2026-12-04T06:00:00.000Z"),
  lastSeenAt: new Date("2026-12-04T06:05:00.000Z"),
  occurrenceCount: 1,
  status: "open",
  stage: "tool",
  errorCode: "E-TOOL-01",
  turnId: "turn-1",
  messageId: null,
  conversationId: "c-1",
  subject: "owner",
  projectId: null,
  taskId: null,
  runId: null,
  stepId: null,
  toolName: "run_command",
  summary: "工具执行失败",
  detail: { durationMs: 120 },
  appVersion: "v1",
}

function appWith(service: IncidentService | null): Hono {
  const app = new Hono()
  registerIncidentRoutes(app, { incidentService: service } as unknown as Wiring)
  return app
}

describe("parseSinceQuery", () => {
  it("accepts epoch, ISO and relative windows", () => {
    const now = Date.parse("2026-12-04T00:00:00.000Z")
    expect(parseSinceQuery("1700000000000")).toEqual({ ok: true, sinceMs: 1700000000000 })
    expect(parseSinceQuery("24h", now)).toEqual({ ok: true, sinceMs: now - 86_400_000 })
    expect(parseSinceQuery("30m", now)).toEqual({ ok: true, sinceMs: now - 1_800_000 })
    expect(parseSinceQuery("2026-12-01T00:00:00.000Z")).toEqual({
      ok: true,
      sinceMs: Date.parse("2026-12-01T00:00:00.000Z"),
    })
  })

  it("rejects invalid values", () => {
    expect(parseSinceQuery("yesterday")).toEqual({ ok: false })
  })
})

describe("owner incident routes", () => {
  it("returns one incident with trace query hints", async () => {
    const service = {
      async findIncident() {
        return RECORD
      },
    } as unknown as IncidentService
    const res = await appWith(service).request("/v1/owner/incidents/IN-7K3F9Q")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      incident: IncidentRecord
      trace: { turnId: string | null; traces: string }
    }
    expect(body.incident.incidentId).toBe("IN-7K3F9Q")
    expect(body.trace.turnId).toBe("turn-1")
    expect(body.trace.traces).toBe("/v1/owner/traces?turnId=turn-1")
  })

  it("rejects malformed ids and reports missing records", async () => {
    const service = {
      async findIncident() {
        return null
      },
    } as unknown as IncidentService
    const app = appWith(service)
    expect((await app.request("/v1/owner/incidents/not-an-id")).status).toBe(400)
    expect((await app.request("/v1/owner/incidents/IN-NOTFND")).status).toBe(404)
  })

  it("passes filters through to the service", async () => {
    let captured: IncidentListFilter | null = null
    const service = {
      async listIncidents(filter?: IncidentListFilter) {
        captured = filter ?? null
        return [RECORD]
      },
    } as unknown as IncidentService
    const res = await appWith(service).request(
      "/v1/owner/incidents?subject=owner&stage=tool&status=open&since=24h&limit=10",
    )
    expect(res.status).toBe(200)
    expect(captured).toMatchObject({ subject: "owner", stage: "tool", status: "open", limit: 10 })
    expect((captured as IncidentListFilter | null)?.sinceMs).toBeTypeOf("number")
  })

  it("rejects unsupported filter values", async () => {
    const app = appWith({} as IncidentService)
    expect((await app.request("/v1/owner/incidents?stage=bogus")).status).toBe(400)
    expect((await app.request("/v1/owner/incidents?since=yesterday")).status).toBe(400)
  })

  it("returns stats and degrades when the service is unavailable", async () => {
    let captured: IncidentStatsFilter | null = null
    const service = {
      async stats(filter?: IncidentStatsFilter) {
        captured = filter ?? null
        return {
          total: 3,
          byErrorCode: [{ key: "E-TOOL-01", count: 3 }],
          byStage: [{ key: "tool", count: 3 }],
          byAppVersion: [{ key: "v1", count: 3 }],
        }
      },
    } as unknown as IncidentService
    const res = await appWith(service).request("/v1/owner/incidents/stats?top=5&since=24h")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { stats: { total: number } }
    expect(body.stats.total).toBe(3)
    expect(captured).toMatchObject({ topLimit: 5 })

    const unavailable = await appWith(null).request("/v1/owner/incidents")
    expect(unavailable.status).toBe(503)
  })
})
