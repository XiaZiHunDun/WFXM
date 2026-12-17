import { describe, expect, it } from "vitest"
import { createBirthdayStore, createReminderStore, type ReminderStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeBirthdayTools, type BirthdayToolContext } from "./birthday-tools.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function context(
  store: ReturnType<typeof createBirthdayStore>,
  reminderStore: ReminderStore | null,
  env: NodeJS.ProcessEnv = {},
): BirthdayToolContext {
  return {
    conversationId: "c1",
    wechatUserId: "u-owner",
    birthdayStore: store,
    reminderStore,
    env,
    nowMs: () => NOW,
  }
}

function tool(
  store: ReturnType<typeof createBirthdayStore>,
  reminderStore: ReminderStore | null,
  name: string,
  env?: NodeJS.ProcessEnv,
) {
  const found = makeBirthdayTools(context(store, reminderStore, env)).find(
    (item) => item.name === name,
  )
  if (!found) throw new Error(`tool not found: ${name}`)
  return found
}

async function run(
  store: ReturnType<typeof createBirthdayStore>,
  reminderStore: ReminderStore | null,
  name: string,
  args: Record<string, unknown> = {},
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; output?: string; reason?: string; meta?: Record<string, unknown> }> {
  return (await tool(store, reminderStore, name, env).run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("birthday tools", () => {
  it("saves a birthday and creates a yearly reminder with advance days", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      const reminderStore = createReminderStore(db.db)
      const result = await run(store, reminderStore, "birthday_add", {
        name: "小王",
        birthday: "1990-03-01",
        advanceDays: 3,
      })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("已记住生日")
      expect(result.output).toContain("小王")
      expect(result.output).toContain("3 月 1 日")
      expect(result.output).toContain("提前 3 天")
      expect(result.meta?.birthdayId).toBeTruthy()
      expect(result.meta?.reminderId).toBeTruthy()

      const rows = await store.listBySubject({ subject: "u-owner" })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        name: "小王",
        month: 3,
        day: 1,
        birthYear: 1990,
        advanceDays: 3,
        reminderId: result.meta?.reminderId,
      })

      const reminders = await reminderStore.listActiveBySubject({ subject: "u-owner" })
      expect(reminders).toHaveLength(1)
      // 2027-03-01 09:00 提前 3 天 → 2027-02-26 09:00 Asia/Shanghai。
      expect(reminders[0]).toMatchObject({
        repeat: "yearly",
        dayOfMonth: 1,
        monthOfYear: 3,
        advanceDays: 3,
        fireAtMs: Date.UTC(2027, 1, 26, 1, 0),
      })
    } finally {
      await db.close()
    }
  })

  it("lists upcoming birthdays sorted by days and filters withinDays", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      await run(store, null, "birthday_add", { name: "小王", birthday: "03-01" })
      await run(store, null, "birthday_add", { name: "今天", birthday: "12-16" })
      await run(store, null, "birthday_add", { name: "下周", birthday: "12-20" })

      const all = await run(store, null, "birthday_list")
      expect(all.ok).toBe(true)
      const lines = (all.output ?? "").split("\n")
      expect(lines[1]).toContain("今天")
      expect(lines[2]).toContain("下周")
      expect(lines[3]).toContain("小王")

      const within = await run(store, null, "birthday_list", { withinDays: 5 })
      expect(within.output).toContain("今天")
      expect(within.output).toContain("下周")
      expect(within.output).not.toContain("小王")
    } finally {
      await db.close()
    }
  })

  it("deletes by query and cancels the linked yearly reminder", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      const reminderStore = createReminderStore(db.db)
      const added = await run(store, reminderStore, "birthday_add", {
        name: "小王",
        birthday: "03-01",
      })
      const reminderId = added.meta?.reminderId as string
      expect(await reminderStore.get(reminderId)).toMatchObject({ status: "active" })

      const removed = await run(store, reminderStore, "birthday_delete", { query: "小王" })
      expect(removed.ok).toBe(true)
      expect(removed.output).toContain("已删除生日档案")
      expect(removed.output).toContain("已取消年度提醒")
      expect(await store.listBySubject({ subject: "u-owner" })).toHaveLength(0)
      expect(await reminderStore.get(reminderId)).toMatchObject({ status: "cancelled" })
    } finally {
      await db.close()
    }
  })

  it("asks for a specific target when query matches several birthdays", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      await run(store, null, "birthday_add", { name: "小王", birthday: "03-01" })
      await run(store, null, "birthday_add", { name: "小王姐姐", birthday: "04-02" })

      const result = await run(store, null, "birthday_delete", { query: "小王" })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("多条")
      expect(result.output).toContain("（id=")
      const ids = result.meta?.birthdayIds as string[]
      expect(ids).toHaveLength(2)

      const removed = await run(store, null, "birthday_delete", { id: ids[0] })
      expect(removed.ok).toBe(true)
      expect(await store.listBySubject({ subject: "u-owner" })).toHaveLength(1)
    } finally {
      await db.close()
    }
  })

  it("saves the profile but skips reminders when reminders are disabled", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      const reminderStore = createReminderStore(db.db)
      const result = await run(
        store,
        reminderStore,
        "birthday_add",
        { name: "小王", birthday: "03-01", advanceDays: 3 },
        { BUTLER_V5_REMINDERS_ENABLED: "0" },
      )
      expect(result.ok).toBe(true)
      expect(result.output).toContain("当前环境未启用提醒，仅保存生日档案。")
      expect(result.meta?.birthdayId).toBeTruthy()
      expect(result.meta?.reminderId).toBeNull()
      expect(await reminderStore.listActiveBySubject({ subject: "u-owner" })).toHaveLength(0)
    } finally {
      await db.close()
    }
  })

  it("列表超过 200 条时提示截断", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      for (let i = 1; i <= 201; i++) {
        await store.create({
          id: crypto.randomUUID(),
          subject: "u-owner",
          name: `亲友${i}`,
          month: 1,
          day: 1,
          birthYear: null,
          advanceDays: 0,
          notes: "",
          reminderId: null,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        })
      }
      const result = await run(store, null, "birthday_list")
      expect(result.ok).toBe(true)
      expect(result.output).toContain("（仅显示最近 200 条）")
      expect(result.meta?.birthdayIds).toHaveLength(200)
    } finally {
      await db.close()
    }
  })

  it("rejects invalid dates, advance days and unknown targets", async () => {
    const db = await makeTestDb()
    try {
      const store = createBirthdayStore(db.db)
      expect((await run(store, null, "birthday_add", { name: "x", birthday: "02-30" })).ok).toBe(
        false,
      )
      expect(
        (await run(store, null, "birthday_add", { name: "x", birthday: "03-01", advanceDays: 31 }))
          .ok,
      ).toBe(false)
      expect((await run(store, null, "birthday_delete", { query: "不存在" })).ok).toBe(false)
      expect((await run(store, null, "birthday_list")).output).toContain("还没有")
    } finally {
      await db.close()
    }
  })
})
