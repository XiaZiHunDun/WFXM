import { describe, expect, it } from "vitest"
import { ButlerRunGuard, activeRunConflictReply } from "./run-guard.js"

describe("run guard (P19-C)", () => {
  it("rejects a second concurrent turn on the same conversation", () => {
    const guard = new ButlerRunGuard()
    const first = guard.beginTurn({ conversationId: "c1" })
    expect(first.kind).toBe("start")

    const second = guard.beginTurn({ conversationId: "c1" })
    expect(second.kind).toBe("conflict")
    if (second.kind === "conflict") {
      expect(second.reply).toBe(activeRunConflictReply("running"))
      expect(second.traces).toContain("run:conflict:running")
    }
  })

  it("releases the conversation when the turn completes or aborts", () => {
    const guard = new ButlerRunGuard()
    const first = guard.beginTurn({ conversationId: "c1" })
    if (first.kind !== "start") throw new Error("expected start")
    first.lease.complete("done")
    expect(guard.statusOf("c1")).toBeUndefined()

    const second = guard.beginTurn({ conversationId: "c1" })
    if (second.kind !== "start") throw new Error("expected start")
    second.lease.abort()
    expect(guard.statusOf("c1")).toBeUndefined()
  })

  it("replays the stored reply for a duplicate message id", () => {
    const guard = new ButlerRunGuard()
    const first = guard.beginTurn({ conversationId: "c1", messageId: "m1" })
    if (first.kind !== "start") throw new Error("expected start")
    first.lease.complete("已经处理完了")

    const replay = guard.beginTurn({ conversationId: "c1", messageId: "m1" })
    expect(replay.kind).toBe("replay")
    if (replay.kind === "replay") {
      expect(replay.reply).toBe("已经处理完了")
      expect(replay.traces).toContain("run:replay:c1")
    }
    // 重放不占用并发槽：新消息仍可开始。
    expect(guard.beginTurn({ conversationId: "c1" }).kind).toBe("start")
  })

  it("expires replay entries after the ttl", () => {
    let now = 1_000
    const guard = new ButlerRunGuard({ completedTtlMs: 100, clock: () => now })
    const first = guard.beginTurn({ conversationId: "c1", messageId: "m1" })
    if (first.kind !== "start") throw new Error("expected start")
    first.lease.complete("ok")

    now += 101
    expect(guard.beginTurn({ conversationId: "c1", messageId: "m1" }).kind).toBe("start")
  })

  it("keeps owner-facing conflict wording free of internal state names", () => {
    expect(activeRunConflictReply("waiting_approval")).toContain("审批")
    expect(activeRunConflictReply("waiting_external")).toContain("外部")
    for (const status of ["queued", "running", "unknown"]) {
      expect(activeRunConflictReply(status)).not.toContain("waiting_")
      expect(activeRunConflictReply(status)).toContain("未完成")
    }
  })
})
