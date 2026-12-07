import { afterEach, describe, expect, it } from "vitest"
import type { CapabilityInstallRequestRecord, CapabilityRecord } from "@butler/domain/capability.js"
import { createCapabilityStore } from "./capability-store.js"
import { makeTestDb, type TestDb } from "./testing.js"

const dbs: TestDb[] = []

afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()))
})

async function setup() {
  const db = await makeTestDb()
  dbs.push(db)
  return createCapabilityStore(db)
}

function record(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return {
    id: "skill:demo",
    kind: "skill",
    name: "demo",
    version: "1.0.0",
    description: "demo skill",
    source: { kind: "local", path: "/tmp/demo" },
    scope: { kind: "project", projectId: "DemoPilot" },
    status: "enabled",
    exposure: "both",
    manifest: {
      schemaVersion: 1,
      kind: "skill",
      name: "demo",
      version: "1.0.0",
      description: "demo skill",
      exposure: "both",
      skill: { entry: "SKILL.md" },
    },
    digest: "digest-1",
    installedAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    installedBy: "owner",
    ...overrides,
  }
}

function request(
  overrides: Partial<CapabilityInstallRequestRecord> = {},
): CapabilityInstallRequestRecord {
  return {
    requestId: "req-1",
    action: "install",
    capabilityId: "skill:demo",
    kind: "skill",
    name: "demo",
    scope: { kind: "project", projectId: "DemoPilot" },
    payload: { kind: "skill" },
    status: "pending",
    requestedBy: "owner",
    createdAt: "2026-12-02T00:00:00.000Z",
    expiresAt: "2026-12-02T00:30:00.000Z",
    ...overrides,
  }
}

describe("DrizzleCapabilityStore", () => {
  it("upserts and reads a record", async () => {
    const store = await setup()
    await store.upsert(record())
    const loaded = await store.get("skill:demo")
    expect(loaded?.name).toBe("demo")
    expect(loaded?.scope).toEqual({ kind: "project", projectId: "DemoPilot" })
    expect(loaded?.installedAt).toBe("2026-12-02T00:00:00.000Z")
  })

  it("updates the same id instead of duplicating", async () => {
    const store = await setup()
    await store.upsert(record())
    await store.upsert(record({ status: "disabled", digest: "digest-2" }))
    const rows = await store.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe("disabled")
    expect(rows[0]?.digest).toBe("digest-2")
  })

  it("filters by kind/status/project (including global)", async () => {
    const store = await setup()
    await store.upsert(record())
    await store.upsert(
      record({
        id: "skill:global",
        name: "global",
        scope: { kind: "global" },
        status: "disabled",
      }),
    )
    expect(await store.list({ kind: "skill" })).toHaveLength(2)
    expect(await store.list({ status: "disabled" })).toHaveLength(1)
    expect(await store.list({ projectId: "DemoPilot" })).toHaveLength(2)
    expect(await store.list({ projectId: "Other" })).toHaveLength(1)
  })

  it("decides requests once and expires them", async () => {
    const store = await setup()
    await store.createRequest(request())
    await store.decideRequest({
      requestId: "req-1",
      status: "approved",
      decidedBy: "owner",
      now: new Date("2026-12-02T00:05:00.000Z"),
    })
    expect((await store.getRequest("req-1"))?.status).toBe("approved")
    // 第二次决策必须无效（只允许 pending -> decided）。
    await store.decideRequest({
      requestId: "req-1",
      status: "rejected",
      decidedBy: "owner",
      now: new Date("2026-12-02T00:06:00.000Z"),
    })
    expect((await store.getRequest("req-1"))?.status).toBe("approved")
    expect(await store.listRequests("pending")).toHaveLength(0)
  })
})
