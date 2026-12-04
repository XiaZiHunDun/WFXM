import { describe, expect, it } from "vitest"
import { createSupportTicketStore } from "./support-ticket-store.js"
import { supportTickets } from "./schema.js"
import { makeTestDb } from "./testing.js"

const AT = new Date("2026-12-04T06:00:00.000Z")

describe("supportTicketStore", () => {
  it("creates tickets and finds the open one by incident", async () => {
    const db = await makeTestDb()
    try {
      const store = createSupportTicketStore(db.db)
      const created = await store.create({
        ticketId: "FB-7K3F9Q",
        incidentId: "IN-7K3F9Q",
        subject: "owner",
        note: "安装失败",
        createdAt: AT,
      })
      expect(created).toMatchObject({
        ticketId: "FB-7K3F9Q",
        incidentId: "IN-7K3F9Q",
        status: "open",
        note: "安装失败",
      })

      const found = await store.findOpenByIncident("IN-7K3F9Q", "owner")
      expect(found?.ticketId).toBe("FB-7K3F9Q")
      expect(await store.findOpenByIncident("IN-7K3F9Q", "someone-else")).toBeNull()
      expect(await store.getById("FB-7K3F9Q")).not.toBeNull()
    } finally {
      await db.close()
    }
  })

  it("lists by subject and status", async () => {
    const db = await makeTestDb()
    try {
      const store = createSupportTicketStore(db.db)
      await store.create({ ticketId: "FB-AAAAAA", subject: "owner", createdAt: AT })
      await store.create({ ticketId: "FB-BBBBBB", subject: "other", createdAt: AT })

      const own = await store.list({ subject: "owner" })
      expect(own.map((ticket) => ticket.ticketId)).toEqual(["FB-AAAAAA"])

      const open = await store.list({ status: "open" })
      expect(open).toHaveLength(2)
    } finally {
      await db.close()
    }
  })

  it("prunes closed tickets past the retention window only", async () => {
    const db = await makeTestDb()
    try {
      const store = createSupportTicketStore(db.db)
      const old = new Date("2026-10-01T00:00:00.000Z")
      await db.db.insert(supportTickets).values([
        {
          ticketId: "FB-OLDCLS",
          subject: "owner",
          note: "",
          status: "closed",
          createdAt: old,
          closedAt: old,
        },
        {
          ticketId: "FB-OPEN01",
          subject: "owner",
          note: "",
          status: "open",
          createdAt: old,
          closedAt: null,
        },
      ])
      await store.create({ ticketId: "FB-FRESH1", subject: "owner", createdAt: AT })

      const deleted = await store.pruneClosed({
        retentionDays: 30,
        nowMs: Date.parse("2026-12-04T00:00:00.000Z"),
      })
      expect(deleted).toBe(1)
      expect(await store.getById("FB-OLDCLS")).toBeNull()
      expect(await store.getById("FB-OPEN01")).not.toBeNull()
      expect(await store.getById("FB-FRESH1")).not.toBeNull()
    } finally {
      await db.close()
    }
  })
})
