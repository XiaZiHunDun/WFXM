import { describe, expect, it } from "vitest"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { DEMO_PROFILE } from "@butler/runtime/butler/presentation-pipeline.js"
import { createTaskSettledNotifier } from "./butler-inbound.js"
import { presentOutbound } from "./presentation-outbound.js"

type AppendInput = Parameters<RuntimeStore["appendAuditEvent"]>[0]

function fakeStore(): { store: RuntimeStore; appended: AppendInput[] } {
  const appended: AppendInput[] = []
  const store = {
    async appendAuditEvent(input: AppendInput) {
      appended.push(input)
    },
    async listRecentAuditEvents() {
      return []
    },
  } as unknown as RuntimeStore
  return { store, appended }
}

describe("presentation-outbound：路径 C 的统一出口（M1）", () => {
  it("呈现 chat 回复并写 presentation.rendered audit", async () => {
    const { store, appended } = fakeStore()
    const presentation = presentOutbound({
      raw: { kind: "chat", body: "**上线完成**", correlationId: "conv-1" },
      conversationId: "conv-1",
      store,
    })
    await presentation.flush()

    expect(presentation.message.parts.join("")).toBe("上线完成")
    expect(appended).toHaveLength(1)
    expect(appended[0]?.action).toBe("presentation.rendered")
    expect(appended[0]?.conversationId).toBe("conv-1")
    expect(appended[0]?.actor).toBe("presentation")
    expect(JSON.stringify(appended[0])).not.toContain("上线完成")
  })

  it("无 store 时只呈现、不写 audit", async () => {
    const presentation = presentOutbound({
      raw: { kind: "chat", body: "收到", correlationId: "conv-2" },
    })
    await presentation.flush()
    expect(presentation.message.parts).toEqual(["收到"])
  })

  it("demo profile 保留 Markdown", async () => {
    const presentation = presentOutbound({
      raw: { kind: "chat", body: "**加粗** 和 `code`", correlationId: "conv-3" },
      conversationId: "conv-3",
      profile: DEMO_PROFILE,
    })
    await presentation.flush()
    expect(presentation.message.parts.join("")).toContain("**加粗**")
    expect(presentation.message.parts.join("")).toContain("`code`")
  })

  it("任务暂停通知按 confirm 呈现（不压缩）", async () => {
    const { store, appended } = fakeStore()
    const pushed: string[] = []
    const notify = createTaskSettledNotifier({
      approvalNotice: async () => ({ text: "任务 t1 需要确认：是否继续执行？" }),
      resolveOwner: () => "owner-1",
      push: async (input) => {
        pushed.push(input.text)
        return { ok: true }
      },
      runtimeStore: store,
    })

    await notify({
      taskId: "task-1",
      projectId: "p1",
      conversationId: "c1",
      status: "paused",
      summary: "等待审批",
    })

    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toContain("需要确认")
    expect(appended[0]?.detail["kind"]).toBe("confirm")
    expect(appended[0]?.detail["degraded"]).toBe("none")
  })
})
