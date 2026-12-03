import { describe, expect, it } from "vitest"
import { isRemindersEnabled, parseReminderConfig } from "./reminder-config.js"

describe("isRemindersEnabled", () => {
  it("默认开启，避免「明早提醒我」被拒", () => {
    expect(isRemindersEnabled({})).toBe(true)
    expect(isRemindersEnabled({ BUTLER_V5_REMINDERS_ENABLED: "1" })).toBe(true)
  })

  it("显式关闭值生效", () => {
    for (const value of ["0", "false", "OFF", "no"]) {
      expect(isRemindersEnabled({ BUTLER_V5_REMINDERS_ENABLED: value })).toBe(false)
    }
  })

  it("parseReminderConfig 继承默认开关", () => {
    expect(parseReminderConfig({}).enabled).toBe(true)
    expect(parseReminderConfig({ BUTLER_V5_REMINDERS_ENABLED: "0" }).enabled).toBe(false)
  })
})
