import { describe, expect, it } from "vitest"
import { createIncidentStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { createIncidentService } from "../observability/incident-service.js"
import { createTaskFailureRecorder } from "./task-failure.js"

function failedRef(error: string) {
  return {
    taskId: "task-failed-1",
    projectId: "wechat",
    conversationId: "c-1",
    userId: "u-owner",
    status: "failed" as const,
    outcome: "failed" as const,
    summary: "写入文件",
    error,
  }
}

describe("createTaskFailureRecorder", () => {
  it("records a stage=task incident and returns a numbered, sanitized notice", async () => {
    const testDb = await makeTestDb()
    try {
      const service = createIncidentService(createIncidentStore(testDb.db))
      const record = createTaskFailureRecorder({
        incidentService: service,
        resolveSubject: (userId) => userId ?? "unknown",
      })

      const notice = await record({
        ref: failedRef('429: {"type":"rate_limit_error","message":"Token Plan 用量上限"}'),
        userId: "u-owner",
      })

      expect(notice?.incidentId).toMatch(/^IN-[0-9A-Z]{6}$/)
      expect(notice?.reason).toContain("模型调用失败")
      expect(notice?.reason).not.toContain("429")

      const row = await service.findIncident(notice?.incidentId ?? "")
      expect(row).toMatchObject({
        stage: "task",
        errorCode: "E-LLM-01",
        taskId: "task-failed-1",
        subject: "u-owner",
        status: "open",
      })
      expect(row?.detail).toMatchObject({ statusCode: 429 })
      expect(JSON.stringify(row?.detail)).not.toContain("rate_limit_error")
    } finally {
      await testDb.close()
    }
  })

  it("returns a safe fallback when no incident service is configured", async () => {
    const record = createTaskFailureRecorder({
      incidentService: null,
      resolveSubject: (userId) => userId ?? "unknown",
    })
    const notice = await record({
      ref: failedRef("boom"),
      userId: "u-owner",
    })
    expect(notice).toEqual({ reason: "内部错误，请稍后重试" })
  })
})
