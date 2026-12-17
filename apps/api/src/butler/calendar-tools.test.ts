import { describe, expect, it } from "vitest"
import { createCalendarStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import {
  makeCalendarCreateTool,
  makeCalendarDeleteTool,
  makeCalendarFindSlotTool,
  makeCalendarListTool,
  makeCalendarShiftTool,
  makeCalendarUpdateTool,
} from "./calendar-tools.js"

/** 2026-12-18 是周五；固定时钟为当天 08:00 (+08:00)。 */
const NOW_MS = Date.UTC(2026, 11, 18, 0, 0)

async function run(
  tool: { run: (args: Record<string, unknown>) => Promise<unknown> },
  args: Record<string, unknown> = {},
) {
  return (await tool.run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

async function withStore<T>(
  fn: (ctx: {
    conversationId: string
    wechatUserId: string
    calendarStore: ReturnType<typeof createCalendarStore>
    nowMs: () => number
  }) => Promise<T>,
): Promise<T> {
  const db = await makeTestDb()
  try {
    return await fn({
      conversationId: "c1",
      wechatUserId: "u-owner",
      calendarStore: createCalendarStore(db.db),
      nowMs: () => NOW_MS,
    })
  } finally {
    await db.close()
  }
}

describe("calendar tools（P20 P0 日程）", () => {
  it("新建日程并回告冲突", async () => {
    await withStore(async (ctx) => {
      const first = await run(makeCalendarCreateTool(ctx), {
        title: "客户会议",
        startsAt: "2026-12-18 15:00",
        durationMinutes: 60,
      })
      expect(first.ok).toBe(true)
      expect(first.output).toContain("已创建日程：2026-12-18 15:00–16:00｜客户会议")

      const overlapping = await run(makeCalendarCreateTool(ctx), {
        title: "临时沟通",
        startsAt: "2026-12-18 15:30",
        durationMinutes: 30,
      })
      expect(overlapping.ok).toBe(true)
      expect(overlapping.output).toContain("冲突")
      expect(overlapping.output).toContain("客户会议")
    })
  })

  it("列出当日日程并找 1 小时空档", async () => {
    await withStore(async (ctx) => {
      await run(makeCalendarCreateTool(ctx), {
        title: "晨会",
        startsAt: "2026-12-18 09:00",
        durationMinutes: 60,
      })
      const listed = await run(makeCalendarListTool(ctx), {
        from: "2026-12-18",
        to: "2026-12-19",
      })
      expect(listed.output).toContain("日程（1 条）")
      expect(listed.output).toContain("晨会")

      const slot = await run(makeCalendarFindSlotTool(ctx), {
        date: "2026-12-18",
        durationMinutes: 60,
        from: "09:00",
        to: "18:00",
      })
      expect(slot.output).toContain("可安排 60 分钟：2026-12-18 10:00–11:00")

      const tight = await run(makeCalendarFindSlotTool(ctx), {
        date: "2026-12-18",
        durationMinutes: 60,
        from: "09:00",
        to: "10:00",
      })
      expect(tight.output).toContain("没有 60 分钟的连续空档")
    })
  })

  it("整体顺延并保留原时长", async () => {
    await withStore(async (ctx) => {
      await run(makeCalendarCreateTool(ctx), {
        title: "周会",
        startsAt: "2026-12-18 14:00",
        durationMinutes: 60,
      })
      await run(makeCalendarCreateTool(ctx), {
        title: "评审",
        startsAt: "2026-12-18 16:00",
        durationMinutes: 45,
      })
      const shifted = await run(makeCalendarShiftTool(ctx), {
        from: "2026-12-18",
        to: "2026-12-19",
        shiftMinutes: 30,
      })
      expect(shifted.ok).toBe(true)
      expect(shifted.output).toContain("已顺延 2 个日程（+30 分钟）")
      expect(shifted.output).toContain("2026-12-18 14:30–15:30｜周会")
      expect(shifted.output).toContain("2026-12-18 16:30–17:15｜评审")
    })
  })

  it("更新时校验标题并返回带 id 的候选", async () => {
    await withStore(async (ctx) => {
      await run(makeCalendarCreateTool(ctx), {
        title: "客户会议",
        startsAt: "2026-12-18 10:00",
        durationMinutes: 30,
      })
      await run(makeCalendarCreateTool(ctx), {
        title: "项目会议",
        startsAt: "2026-12-18 13:00",
        durationMinutes: 30,
      })

      const candidates = await run(makeCalendarUpdateTool(ctx), { query: "会议" })
      expect(candidates.ok).toBe(true)
      expect(candidates.output).toContain("找到多个匹配的日程")
      expect(candidates.output).toContain("客户会议")
      expect(candidates.output).toContain("项目会议")
      expect(candidates.output).toContain("（id=")

      const emptyTitle = await run(makeCalendarUpdateTool(ctx), { query: "客户", title: "  " })
      expect(emptyTitle.ok).toBe(false)
      expect(emptyTitle.reason).toContain("标题不能为空")

      const longTitle = await run(makeCalendarUpdateTool(ctx), {
        query: "客户",
        title: "长".repeat(201),
      })
      expect(longTitle.ok).toBe(false)
      expect(longTitle.reason).toContain("200 字以内")
    })
  })

  it("顺延同批日程时不把彼此旧位置算作冲突", async () => {
    await withStore(async (ctx) => {
      await run(makeCalendarCreateTool(ctx), {
        title: "周会",
        startsAt: "2026-12-18 14:00",
        durationMinutes: 60,
      })
      await run(makeCalendarCreateTool(ctx), {
        title: "评审",
        startsAt: "2026-12-18 14:30",
        durationMinutes: 60,
      })
      const shifted = await run(makeCalendarShiftTool(ctx), {
        from: "2026-12-18",
        to: "2026-12-19",
        shiftMinutes: 30,
      })
      expect(shifted.ok).toBe(true)
      expect(shifted.output).toContain("已顺延 2 个日程")
      expect(shifted.output).not.toContain("冲突")
    })
  })

  it("修改、取消与参数校验", async () => {
    await withStore(async (ctx) => {
      await run(makeCalendarCreateTool(ctx), {
        title: "客户会议",
        startsAt: "2026-12-18 15:00",
        durationMinutes: 60,
      })
      const updated = await run(makeCalendarUpdateTool(ctx), {
        query: "客户",
        startsAt: "2026-12-18 16:00",
      })
      expect(updated.ok).toBe(true)
      expect(updated.output).toContain("2026-12-18 16:00–17:00")

      const deleted = await run(makeCalendarDeleteTool(ctx), { query: "客户" })
      expect(deleted.ok).toBe(true)
      expect(deleted.output).toContain("已取消日程")

      const bad = await run(makeCalendarCreateTool(ctx), {
        title: "x",
        startsAt: "2026-12-18 16:00",
        endsAt: "2026-12-18 15:00",
      })
      expect(bad.ok).toBe(false)

      const noQuery = await run(makeCalendarDeleteTool(ctx), {})
      expect(noQuery.ok).toBe(false)

      const noStore = await run(makeCalendarListTool({ conversationId: "c1" }), {})
      expect(noStore.ok).toBe(false)
      expect(noStore.reason).toContain("暂不可用")
    })
  })
})
