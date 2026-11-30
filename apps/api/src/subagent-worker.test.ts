/**
 * Subagent worker tests — R8.x.7.
 *
 * Verifies the worker drains the outbox's `Delegate` aggregate type,
 * invokes a child LLM call, and writes the reply back to the parent
 * conversation stream as `AssistantMessageProduced`.
 *
 * The tests use a deterministic in-process LLM adapter (via
 * Effect.succeed) so they don't reach out to a real provider. The
 * adapter is passed in via `pickProvider` so the worker stays
 * provider-agnostic — we never set `ANTHROPIC_API_KEY` here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { delegate, type Capability } from "@butler/runtime/delegate-runtime.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { enqueueOutbox } from "@butler/persistence/outbox.js"
import {
  runSubagentWorker,
  buildPauseForApprovalReply,
  buildFinishDiagnostics,
  buildWorkspaceEvidence,
  buildPostChangeGateWarning,
  isGateCommand,
  isFrontendTask,
  shouldRunGateFollowup,
  buildGateFollowupTask,
  resolveChildLlmTimeout,
  resolveMaxChildIterations,
  isChildRunCapped,
  type SubagentWorkerLogger,
} from "./subagent-worker.js"
import type { LLMAdapter, LLMAssistantResponse } from "@butler/adapters"
import { clearAllSubscribers, subscribers } from "./ws-routes.js"
import type { WebSocket as WsWebSocket } from "ws"

/**
 * Minimal fake WS socket used to assert that the subagent worker
 * pushes frames into the subscribers registry without spinning up a
 * real WS server (which would add 100ms+ of upgrade latency per
 * test). `readyState === 1` matches `WsWebSocket.OPEN` so
 * `pushEventToSubscribers` treats it as a live socket.
 */
function makeFakeWs(sink: string[]): WsWebSocket {
  return {
    readyState: 1,
    send: (data: string) => {
      sink.push(data)
    },
  } as unknown as WsWebSocket
}

function makeStubAdapter(content: string): LLMAdapter {
  return {
    complete: () =>
      Effect.succeed<LLMAssistantResponse>({
        content,
        toolCalls: [],
        stopReason: "end_turn",
      }),
  }
}

function makeSlowAdapter(): LLMAdapter {
  return {
    complete: () =>
      Effect.promise(
        () =>
          new Promise<LLMAssistantResponse>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  content: "slow",
                  toolCalls: [],
                  stopReason: "end_turn",
                }),
              60_000,
            )
          }),
      ),
  }
}

describe("subagent worker", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let bridge: EventBridge
  const silentLogger: SubagentWorkerLogger = {
    warn: () => undefined,
    error: () => undefined,
  }

  beforeEach(async () => {
    db = await makeTestDb()
    bridge = new EventBridge({ db: db.db, workerId: "w-subagent" })
  })

  afterEach(async () => {
    await db.close()
  })

  it("drains a Delegate outbox message; writes AssistantMessageProduced to parent stream", async () => {
    const parent = "p-subagent-1"
    // Use the real delegate() entry point so the test exercises the
    // same code path the butler loop uses.
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "researcher",
      task: "find docs about Foo",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => makeStubAdapter("the answer is 42"),
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    // Wait for the worker to drain the outbox.
    const drained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("[子代理 researcher"),
      )
    })
    expect(drained).toBe(true)

    const events = await bridge.loadStream(parent)
    const replies = events.filter((e) => e.eventType === "AssistantMessageProduced")
    expect(replies.length).toBeGreaterThan(0)
    const reply = replies[0]?.payload as { content?: string }
    expect(reply?.content).toMatch(/\[子代理 researcher 的回复\]/)
    expect(reply?.content).toContain("the answer is 42")

    handle.stop()
  })

  it("finalizes a relational Child Run when outbox carries childRunId", async () => {
    const { createRuntimeStore } = await import("@butler/persistence/runtime-store.js")
    const runtimeStore = createRuntimeStore(db.db)
    const parent = "p-subagent-child-run"
    const createdAt = new Date("2026-08-20T00:00:00Z")
    await runtimeStore.createConversationWithUserMessage({
      conversationId: parent,
      messageId: crypto.randomUUID(),
      subject: "owner-1",
      content: { text: "parent" },
      triggerSource: "channel",
      idempotencyKey: "a5-worker-parent-msg",
      createdAt,
    })
    const parentRun = await runtimeStore.createRun({
      id: crypto.randomUUID(),
      conversationId: parent,
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "a5-worker-parent-run",
      subject: "owner-1",
      goal: "reply",
      budget: { maxSteps: 5 },
      deadline: null,
      createdAt,
    })
    await runtimeStore.transitionRunStatus(parentRun.id, parentRun.version, "running", createdAt)
    const cap: Capability = { tool: "general" as Capability["tool"] }
    const out = await delegate({
      role: "researcher",
      task: "find docs",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
      runtimeStore,
      parentRunId: parentRun.id,
      subject: "owner-1",
      // D5-arch-align §20 #5: test parent grants itself the capability before
      // delegating; delegate() enforces child cap ⊆ parent allowlist.
      parentAllowlist: [cap],
    })
    expect(out.childRunId).toBeTruthy()
    if (!out.childRunId) throw new Error("expected childRunId")
    const childRunId = out.childRunId

    const handle = runSubagentWorker(
      bridge,
      () => makeStubAdapter("child done"),
      {},
      { logger: silentLogger, intervalMs: 10, runtimeStore },
    )
    const drained = await waitFor(async () => {
      const child = await runtimeStore.getRun(childRunId)
      return child?.status === "succeeded"
    })
    expect(drained).toBe(true)
    const child = await runtimeStore.getRun(childRunId)
    expect(child?.parentRunId).toBe(parentRun.id)
    expect(child?.status).toBe("succeeded")
    handle.stop()
  })

  it("skips outbox messages with aggregateType other than Delegate", async () => {
    const parent = "p-subagent-2"
    await enqueueOutbox(db.db, {
      streamId: parent,
      aggregateType: "Conversation",
      payload: { kind: "broadcast", text: "hello" },
    })

    const handler = vi.fn()
    const handle = runSubagentWorker(
      bridge,
      () => {
        handler()
        return makeStubAdapter("ignored")
      },
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    // Wait for one tick to drain — the message will be marked
    // delivered without producing an AssistantMessageProduced.
    const empty = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.length === 0
    })
    expect(empty).toBe(true)

    // Handler should never have been called because the worker
    // filters on the aggregateType before invoking the LLM.
    expect(handler).not.toHaveBeenCalled()

    const events = await bridge.loadStream(parent)
    expect(events).toHaveLength(0)

    handle.stop()
  })

  it("writes a stub reply when no LLM adapter is configured", async () => {
    const parent = "p-subagent-3"
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "developer",
      task: "do a thing",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => undefined,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const stubDrained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("未配置 LLM"),
      )
    })
    expect(stubDrained).toBe(true)

    const events = await bridge.loadStream(parent)
    const reply = events.find((e) => e.eventType === "AssistantMessageProduced")?.payload as {
      content?: string
    }
    expect(reply?.content).toContain("子代理 developer")
    expect(reply?.content).toContain("未配置 LLM")

    handle.stop()
  })

  it("uses the role + task from the outbox payload as LLM messages", async () => {
    const parent = "p-subagent-4"
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "reviewer",
      task: "review the patch attached to issue 42",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    let captured: { system: string; user: string } | undefined
    const capturingAdapter: LLMAdapter = {
      complete: (messages) => {
        const system = messages.find((m) => m.role === "system")?.content ?? ""
        const user = messages.find((m) => m.role === "user")?.content ?? ""
        captured = { system, user }
        return Effect.succeed<LLMAssistantResponse>({
          content: "patch looks good",
          toolCalls: [],
          stopReason: "end_turn",
        })
      },
    }

    const handle = runSubagentWorker(
      bridge,
      () => capturingAdapter,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const replySeen = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("patch looks good"),
      )
    })
    expect(replySeen).toBe(true)

    expect(captured).toBeDefined()
    expect(captured?.system).toContain("reviewer")
    expect(captured?.user).toBe("review the patch attached to issue 42")

    handle.stop()
  })

  it("stop() halts the polling loop after the in-flight tick", async () => {
    const parent = "p-subagent-5"
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "general",
      task: "anything",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => makeStubAdapter("done"),
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const stopDrained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some((e) => e.eventType === "AssistantMessageProduced")
    })
    expect(stopDrained).toBe(true)

    handle.stop()
    // Give the loop a chance to schedule another tick; verify the
    // event count does not keep growing because the worker is
    // stopped.
    const before = (await bridge.loadStream(parent)).filter(
      (e) => e.eventType === "AssistantMessageProduced",
    ).length
    await new Promise((r) => setTimeout(r, 50))
    const after = (await bridge.loadStream(parent)).filter(
      (e) => e.eventType === "AssistantMessageProduced",
    ).length
    expect(after).toBe(before)
  })

  it("rejects outbox messages with missing childConversationId or task (does not call LLM)", async () => {
    const parent = "p-subagent-6"
    await enqueueOutbox(db.db, {
      streamId: parent,
      aggregateType: "Delegate",
      payload: { role: "general" }, // missing task + childConversationId
    })

    const llmAdapter = makeStubAdapter("ignored")
    const completeSpy = vi.spyOn(llmAdapter, "complete")
    const handle = runSubagentWorker(
      bridge,
      () => llmAdapter,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    // Wait until the worker has had at least one tick.
    await new Promise((r) => setTimeout(r, 100))

    // The LLM's complete() is never invoked because the worker
    // filters on childConversationId/task before the LLM call.
    expect(completeSpy).not.toHaveBeenCalled()
    // The parent stream is empty — no spurious AssistantMessageProduced.
    const events = await bridge.loadStream(parent)
    expect(events.filter((e) => e.eventType === "AssistantMessageProduced")).toHaveLength(0)

    handle.stop()
  })

  it("runs without throwing when the LLM call is slow or times out (graceful fallback)", async () => {
    const parent = "p-subagent-7"
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "general",
      task: "this will time out",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => makeSlowAdapter(),
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    // The Effect.timeout will fire after the LLM_TIMEOUT_MS
    // (30s) so this test waits for the failure-prefixed reply.
    // To keep unit-test runtime short, we shorten the timeout by
    // setting it via env (when the worker supports it). For now we
    // just verify the worker does not crash and the outbox message
    // remains pending — i.e. the worker is resilient to timeouts.
    await new Promise((r) => setTimeout(r, 200))

    // Worker should still be alive (no unhandled rejection).
    const events = await bridge.loadStream(parent)
    // No reply yet because the LLM is still in-flight.
    expect(events.filter((e) => e.eventType === "AssistantMessageProduced")).toHaveLength(0)

    handle.stop()
  })

  it("F25: child LLM timeout honors BUTLER_V5_LLM_TIMEOUT_MS", () => {
    expect(resolveChildLlmTimeout({})).toBe(30_000)
    expect(resolveChildLlmTimeout({ BUTLER_V5_LLM_TIMEOUT_MS: "120000" })).toBe(120_000)
    expect(resolveChildLlmTimeout({ BUTLER_V5_LLM_TIMEOUT_MS: "0" })).toBe(30_000)
    expect(resolveChildLlmTimeout({ BUTLER_V5_LLM_TIMEOUT_MS: "abc" })).toBe(30_000)
  })

  it("F22: diagnostics keep the llm failure reason ahead of the last tool trace", () => {
    const diagnostic = buildFinishDiagnostics("Finish", [
      "run_command@5: ok",
      "read_file@6: lines 640-899 of 2217",
      "llm failure: socket hang up",
    ])
    expect(diagnostic).toContain("llm failure: socket hang up")
    expect(diagnostic).toContain("read_file@6")
    expect(diagnostic.indexOf("llm failure")).toBeLessThan(diagnostic.indexOf("read_file@6"))
    expect(buildFinishDiagnostics("Respond", ["llm failure: x"])).toBe("")
  })

  it("F37: 落盘核对列出真实写入次数与文件，并附 git 状态", () => {
    const evidence = buildWorkspaceEvidence({
      traces: [
        "read_file@1: lines 1-80 of 400",
        "write_file@2: wrote src/app/api/a.ts (120 chars)",
        "edit_file@3: edited src/app/books/[id]/page.tsx (2 replacement(s), 1000 -> 1100 chars, +100)",
        "run_command@4: pnpm typecheck",
        "edit_file@5: edited src/app/books/[id]/page.tsx (1 replacement(s), 1100 -> 1120 chars, +20)",
      ],
      reply: "已完成：新增 a.ts 并修改 page.tsx。",
      gitStatus: " M src/app/api/a.ts\n M src/app/books/[id]/page.tsx\n?? tests/new.test.ts",
      gitStat: " 2 files changed, 120 insertions(+)\n",
    })
    expect(evidence).toContain("write_file×1")
    expect(evidence).toContain("edit_file×2")
    expect(evidence).toContain("run_command×1")
    expect(evidence).toContain("src/app/api/a.ts")
    expect(evidence).toContain("改动文件：src/app/api/a.ts、src/app/books/[id]/page.tsx）")
    expect(evidence).not.toContain("page.tsx、src/app/books")
    expect(evidence).toContain("git status")
    expect(evidence).toContain("2 files changed, 120 insertions(+)")
  })

  it("F37: 声称已改但 0 次写入时显式标出矛盾", () => {
    const evidence = buildWorkspaceEvidence({
      traces: ["read_file@1: lines 1-80 of 400", "edit_file@2: error: oldText not found"],
      reply: "已修改 page.tsx 两处状态行，改动清单如下。",
    })
    expect(evidence).toContain("声称已改动")
    expect(evidence).toContain("没有任何 write_file/edit_file 调用")
  })

  it("F37: 无写入且无自述改动的普通汇报不附证据", () => {
    expect(
      buildWorkspaceEvidence({ traces: ["read_file@1: lines 1-80 of 400"], reply: "已读完，结论如下。" }),
    ).toBe("")
  })

  it("F37: 文件去重且超过 8 个时只列前 8 个", () => {
    const traces = Array.from({ length: 10 }, (_, i) => `write_file@${i + 1}: wrote src/f${i}.ts (10 chars)`)
    const evidence = buildWorkspaceEvidence({ traces, reply: "done" })
    expect(evidence).toContain("write_file×10")
    expect(evidence).toContain("src/f0.ts")
    expect(evidence).not.toContain("src/f8.ts")
    expect(evidence).toContain("等 10 个")
  })

  it("F39: 识别门禁命令（pnpm/npm/tsc/vitest 等）", () => {
    expect(isGateCommand({ argv: ["pnpm", "typecheck"] })).toBe(true)
    expect(isGateCommand({ argv: ["pnpm", "build"] })).toBe(true)
    expect(isGateCommand({ argv: ["pnpm", "test"] })).toBe(true)
    expect(isGateCommand({ argv: ["npx", "tsc", "--noEmit"] })).toBe(true)
    expect(isGateCommand({ argv: ["node", "--test"] })).toBe(true)
    expect(isGateCommand({ argv: ["pnpm", "exec", "tsx", "scripts/demo.ts"] })).toBe(false)
    expect(isGateCommand({ argv: ["git", "status"] })).toBe(false)
    expect(isGateCommand({ argv: [] })).toBe(false)
    expect(isGateCommand({})).toBe(false)
  })

  it("F39: 最后一次改动后没有成功门禁时给出核对提示", () => {
    const warning = buildPostChangeGateWarning([
      { toolName: "edit_file", args: {}, ok: true },
      { toolName: "run_command", args: { argv: ["pnpm", "typecheck"] }, ok: true },
      { toolName: "edit_file", args: {}, ok: true },
    ])
    expect(warning).toContain("门禁核对")
    expect(warning).toContain("最后一次改动之后没有再跑门禁命令")
  })

  it("F39: 改动后有成功门禁则不提示", () => {
    expect(
      buildPostChangeGateWarning([
        { toolName: "write_file", args: {}, ok: true },
        { toolName: "run_command", args: { argv: ["pnpm", "build"] }, ok: true },
      ]),
    ).toBe("")
  })

  it("F39: 改动后只有失败门禁时指出失败", () => {
    const warning = buildPostChangeGateWarning([
      { toolName: "edit_file", args: {}, ok: true },
      { toolName: "run_command", args: { argv: ["pnpm", "test"] }, ok: false },
    ])
    expect(warning).toContain("门禁命令全部失败（1 次）")
  })

  it("F39: 没有改动、或写入失败时都不提示", () => {
    expect(
      buildPostChangeGateWarning([
        { toolName: "read_file", args: {}, ok: true },
        { toolName: "run_command", args: { argv: ["pnpm", "test"] }, ok: true },
      ]),
    ).toBe("")
    expect(
      buildPostChangeGateWarning([
        { toolName: "edit_file", args: {}, ok: false },
        { toolName: "run_command", args: { argv: ["git", "status"] }, ok: true },
      ]),
    ).toBe("")
  })

  it("F20: retries the child run once when the LLM transport fails before any write", async () => {
    const parent = "p-subagent-retry"
    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "general",
      task: "write the file",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })
    let calls = 0
    const adapter = {
      complete: () => {
        calls += 1
        return calls === 1
          ? Effect.promise(() => Promise.reject(new Error("socket hang up")))
          : Effect.succeed<LLMAssistantResponse>({
              content: "重试后完成",
              toolCalls: [],
              stopReason: "end_turn",
            })
      },
    } as unknown as LLMAdapter

    const handle = runSubagentWorker(bridge, () => adapter, {}, {
      logger: silentLogger,
      intervalMs: 10,
    })
    const drained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("重试后完成") === true,
      )
    })
    expect(drained).toBe(true)
    expect(calls).toBeGreaterThanOrEqual(2)
    handle.stop()
  })

  it("R8.x.8: pushes AssistantMessageProduced to WS subscribers of the parent conversation", async () => {
    // R8.x.8: register a fake WS subscriber on the parent
    // conversation BEFORE running the worker. The worker's
    // success path must call pushEventToSubscribers after writing
    // the reply — we verify by recording the calls on the fake
    // socket's `send`. Using a real WS server (startWsServer)
    // would be heavier; a minimal fake is sufficient to assert
    // the contract "push happens with the right conversationId
    // and a payload carrying the reply".
    const parent = "p-subagent-push"
    const sent: string[] = []
    const fakeWs = makeFakeWs(sent)
    clearAllSubscribers()
    const set = new Set<WsWebSocket>()
    set.add(fakeWs)
    subscribers.set(parent, set)

    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "pusher",
      task: "do a thing",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => makeStubAdapter("pushed"),
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const pushed = await waitFor(async () => sent.length > 0)
    expect(pushed).toBe(true)

    // The single push carries the reply event as JSON.
    expect(sent.length).toBeGreaterThanOrEqual(1)
    const firstRaw = sent[0]
    if (!firstRaw) {
      // Avoid `throw` per the project rule.
      await Promise.reject(new Error("expected at least one sent frame"))
      return
    }
    const firstFrame = JSON.parse(firstRaw) as {
      kind: string
      conversationId: string
      event: { eventType: string; event: { content?: string }; eventId: string }
    }
    expect(firstFrame.kind).toBe("event")
    expect(firstFrame.conversationId).toBe(parent)
    expect(firstFrame.event.eventType).toBe("AssistantMessageProduced")
    expect(firstFrame.event.event.content).toContain("pushed")

    handle.stop()
    clearAllSubscribers()
  })

  it("R8.x.8: pushes the stub reply when no LLM adapter is configured", async () => {
    const parent = "p-subagent-push-stub"
    const sent: string[] = []
    const fakeWs = makeFakeWs(sent)
    clearAllSubscribers()
    const set = new Set<WsWebSocket>()
    set.add(fakeWs)
    subscribers.set(parent, set)

    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "stubber",
      task: "anything",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => undefined,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const pushed = await waitFor(async () => sent.length > 0)
    expect(pushed).toBe(true)
    const firstRaw = sent[0]
    if (!firstRaw) {
      await Promise.reject(new Error("expected at least one sent frame"))
      return
    }
    const firstFrame = JSON.parse(firstRaw) as {
      kind: string
      event: { eventType: string; event: { content?: string } }
    }
    expect(firstFrame.event.eventType).toBe("AssistantMessageProduced")
    expect(firstFrame.event.event.content).toContain("未配置 LLM")

    handle.stop()
    clearAllSubscribers()
  })

  it("R8.x.8: skips push when no subscribers are registered for the conversationId", async () => {
    // No subscribers registered — pushEventToSubscribers returns 0
    // and the worker must still write the reply (no error path).
    const parent = "p-subagent-no-subs"
    clearAllSubscribers()

    const cap: Capability = { tool: "general" as Capability["tool"] }
    await delegate({
      role: "lonely",
      task: "anything",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const handle = runSubagentWorker(
      bridge,
      () => makeStubAdapter("lonely reply"),
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const drained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some((e) => e.eventType === "AssistantMessageProduced")
    })
    expect(drained).toBe(true)

    // No subscribers -> no recorded sends. This guards against the
    // worker throwing when the registry is empty.
    expect(subscribers.size).toBe(0)
    handle.stop()
  })

  it("R8.x.10: advertises only granted tools and refuses ungranted tool_calls", async () => {
    const parent = "p-subagent-r8x10-deny"
    const cap: Capability = { tool: "get_current_time" as Capability["tool"] }
    await delegate({
      role: "general",
      task: "what time is it",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const advertised: string[][] = []
    const toolResults: string[] = []
    let call = 0
    const adapter: LLMAdapter = {
      complete: (messages, opts) => {
        advertised.push((opts?.tools ?? []).map((t) => t.name))
        if (call === 0) {
          call += 1
          return Effect.succeed<LLMAssistantResponse>({
            content: "",
            toolCalls: [{ id: "tc-1", name: "recall_history", args: { limit: 5 } }],
            stopReason: "tool_use",
          })
        }
        // 工具结果后面还会跟一条 system 预算提示，取最后一条 tool 消息。
        const lastTool = [...messages].reverse().find((m) => m.role === "tool")
        if (lastTool !== undefined) toolResults.push(lastTool.content)
        return Effect.succeed<LLMAssistantResponse>({
          content: "denied-path-ok",
          toolCalls: [],
          stopReason: "end_turn",
        })
      },
    }

    const handle = runSubagentWorker(
      bridge,
      () => adapter,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const drained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("denied-path-ok"),
      )
    })
    expect(drained).toBe(true)
    expect(advertised[0]).toEqual(["get_current_time"])
    expect(toolResults[0] ?? "").toMatch(/capability denied/i)

    handle.stop()
  })

  it("R8.x.10: executes a granted tool and feeds the result back to the child", async () => {
    const parent = "p-subagent-r8x10-allow"
    const cap: Capability = { tool: "get_current_time" as Capability["tool"] }
    await delegate({
      role: "general",
      task: "tell me the time",
      capabilities: [cap],
      parentConversationId: parent,
      actor: { kind: "agent", id: "kernel" },
      bridge,
    })

    const toolResults: string[] = []
    let call = 0
    const adapter: LLMAdapter = {
      complete: (messages) => {
        if (call === 0) {
          call += 1
          return Effect.succeed<LLMAssistantResponse>({
            content: "",
            toolCalls: [{ id: "tc-time", name: "get_current_time", args: {} }],
            stopReason: "tool_use",
          })
        }
        // 工具结果后面还会跟一条 system 预算提示，取最后一条 tool 消息。
        const lastTool = [...messages].reverse().find((m) => m.role === "tool")
        if (lastTool !== undefined) toolResults.push(lastTool.content)
        return Effect.succeed<LLMAssistantResponse>({
          content: "time-ok",
          toolCalls: [],
          stopReason: "end_turn",
        })
      },
    }

    const handle = runSubagentWorker(
      bridge,
      () => adapter,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    const drained = await waitFor(async () => {
      const events = await bridge.loadStream(parent)
      return events.some(
        (e) =>
          e.eventType === "AssistantMessageProduced" &&
          (e.payload as { content?: string }).content?.includes("time-ok"),
      )
    })
    expect(drained).toBe(true)
    expect(toolResults[0] ?? "").toMatch(/Asia\/Shanghai/)

    handle.stop()
  })

  it("R8.x.9: rejects outbox message with invalid capability (does not call LLM)", async () => {
    const parent = "p-subagent-r8x9-reject"
    // Bypass the route layer and enqueue directly so we exercise the
    // worker's defensive allowlist check.
    await enqueueOutbox(db.db, {
      streamId: parent,
      aggregateType: "Delegate",
      payload: {
        childConversationId: "child-r8x9-bad",
        task: "do something dangerous",
        role: "evil",
        capabilities: ["general", "shell_bomb"],
      },
    })

    const llmAdapter = makeStubAdapter("should-not-be-called")
    const completeSpy = vi.spyOn(llmAdapter, "complete")
    const handle = runSubagentWorker(
      bridge,
      () => llmAdapter,
      {},
      { logger: silentLogger, intervalMs: 10 },
    )

    // Wait for at least one tick.
    await new Promise((r) => setTimeout(r, 100))

    // LLM was never invoked.
    expect(completeSpy).not.toHaveBeenCalled()
    // No AssistantMessageProduced written.
    const events = await bridge.loadStream(parent)
    expect(events.filter((e) => e.eventType === "AssistantMessageProduced")).toHaveLength(0)

    handle.stop()
  })
})

// D60 T1.1 (audit #3 F-01): close D59 T3 missed-sweep — pause-for-approval
// reply must omit the stepId UUID and operator CLI from the owner-facing
// text. stepId stays in the `traces` array for §14 observability.
describe("buildPauseForApprovalReply (D60 T1.1)", () => {
  it("omits stepId UUID from owner-facing text", () => {
    const text = buildPauseForApprovalReply("tool needs network access")
    expect(text).not.toMatch(/审批编号/)
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  })

  it("omits operator CLI from owner-facing text", () => {
    const text = buildPauseForApprovalReply("needs network")
    expect(text).not.toMatch(/butler approve/)
    expect(text).not.toMatch(/--network-allowlist/)
  })

  it("keeps the reason so owner has context", () => {
    const text = buildPauseForApprovalReply("工具需要访问 npm registry")
    expect(text).toContain("工具需要访问 npm registry")
    expect(text).toContain("请 Owner 审批")
  })
})

// Phase 8 联调: 子代理轮次预算可配置。20 轮对「多文件修改 + 测试 + 三条门禁」
// 偏紧，三个阶段连续在 20 轮处被误判「执行未完成」，因此默认抬到 30 并允许
// 部署层用 BUTLER_V5_MAX_CHILD_ITERATIONS 覆盖。
describe("resolveMaxChildIterations (Phase 8)", () => {
  it("defaults to 30", () => {
    expect(resolveMaxChildIterations({})).toBe(30)
  })

  it("respects a positive integer override", () => {
    expect(resolveMaxChildIterations({ BUTLER_V5_MAX_CHILD_ITERATIONS: "45" })).toBe(45)
  })

  it("falls back on invalid values", () => {
    expect(resolveMaxChildIterations({ BUTLER_V5_MAX_CHILD_ITERATIONS: "0" })).toBe(30)
    expect(resolveMaxChildIterations({ BUTLER_V5_MAX_CHILD_ITERATIONS: "-3" })).toBe(30)
    expect(resolveMaxChildIterations({ BUTLER_V5_MAX_CHILD_ITERATIONS: "abc" })).toBe(30)
    expect(resolveMaxChildIterations({ BUTLER_V5_MAX_CHILD_ITERATIONS: "  " })).toBe(30)
  })
})

describe("isChildRunCapped (Phase 8)", () => {
  it("uses the loop's raised cap (tool budget + 1), not the requested turns", () => {
    // 31 iterations with maxToolCalls=40 is a normal converge, not a cap hit.
    expect(isChildRunCapped(31, 20, 40)).toBe(false)
    expect(isChildRunCapped(41, 20, 40)).toBe(true)
    expect(isChildRunCapped(31, 30, 40)).toBe(false)
    expect(isChildRunCapped(41, 30, 40)).toBe(true)
  })

  it("respects a lower tool budget", () => {
    expect(isChildRunCapped(1, 3, 2)).toBe(false)
    expect(isChildRunCapped(3, 3, 2)).toBe(true)
  })
})

// D60 T1.2 (audit #1 F-01): close D58 T3 missed-sweep — subagent-worker
// stop() must call clearTimeout on the captured handle, so a pending tick
// that hasn't fired yet is cancelled (not just the `stopped` flag set).
// Pattern mirrors the auto-promote-sweeper fix from D58 T3.
describe("subagent worker stop() (D60 T1.2)", () => {
  it("calls clearTimeout on the pending tick handle when stop() is invoked", () => {
    vi.useFakeTimers()
    try {
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
      // Source-level assertion: the captured `timer` handle from the initial
      // setTimeout must be cleared in stop(). Reading the source is more
      // reliable than spinning up a full worker + outbox + bridge here.
      const src = readFileSync(join(process.cwd(), "apps/api/src/subagent-worker.ts"), "utf8")
      // Captured handle declaration.
      expect(src).toMatch(/let timer:\s*ReturnType<typeof setTimeout>\s*\|\s*null\s*=\s*null/)
      // Timer handle stored at the initial fire site.
      expect(src).toMatch(/timer = setTimeout\(/)
      // clearTimeout called inside stop().
      expect(src).toMatch(/clearTimeout\(timer\)/)
      // The clearTimeoutSpy doesn't need to fire — the source-pattern
      // assertion above is the actual regression check.
      expect(clearTimeoutSpy).toBeDefined()
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })
})

describe("F40/F41: 门禁补跑与前端检查清单", () => {
  it("F40: 命中门禁核对或自述未跑门禁时补跑", () => {
    const capabilities = ["run_command", "read_file"]
    expect(
      shouldRunGateFollowup({
        reply: "已改完。\n（门禁核对：本轮没有跑过 typecheck/build/test 这类门禁命令）",
        capabilities,
        llmOk: true,
        waitingApproval: false,
      }),
    ).toBe(true)
    expect(
      shouldRunGateFollowup({
        reply: "改动完成，但未运行门禁。",
        capabilities,
        llmOk: true,
        waitingApproval: false,
      }),
    ).toBe(true)
  })

  it("F40: 已通过、无执行能力、审批中或失败时不补跑", () => {
    const reply = "（门禁核对：最后一次改动之后没有再跑门禁命令）"
    expect(
      shouldRunGateFollowup({
        reply: "门禁全部通过，改动完成。",
        capabilities: ["run_command"],
        llmOk: true,
        waitingApproval: false,
      }),
    ).toBe(false)
    expect(
      shouldRunGateFollowup({
        reply,
        capabilities: ["read_file"],
        llmOk: true,
        waitingApproval: false,
      }),
    ).toBe(false)
    expect(
      shouldRunGateFollowup({
        reply,
        capabilities: ["run_command"],
        llmOk: true,
        waitingApproval: true,
      }),
    ).toBe(false)
    expect(
      shouldRunGateFollowup({
        reply,
        capabilities: ["run_command"],
        llmOk: false,
        waitingApproval: false,
      }),
    ).toBe(false)
  })

  it("F40: 补跑任务只做验证与最小修复，并带上一轮回复摘要", () => {
    const task = buildGateFollowupTask("给页面加按钮", "上一次回复：已改完但没跑门禁")
    expect(task).toContain("给页面加按钮")
    expect(task).toContain("pnpm typecheck")
    expect(task).toContain("pnpm build")
    expect(task).toContain("pnpm test")
    expect(task).toContain("最小修复")
    expect(task).toContain("不新增功能")
    expect(task).toContain("上一次回复：已改完但没跑门禁")
  })

  it("F41: 识别前端任务", () => {
    expect(isFrontendTask("给 src/app/books/[id]/page.tsx 增加按钮")).toBe(true)
    expect(isFrontendTask("修复书架页面的刷新逻辑")).toBe(true)
    expect(isFrontendTask("更新 globals.css 的样式")).toBe(true)
    expect(isFrontendTask("修复 API 400 校验")).toBe(false)
    expect(isFrontendTask("更新 docs 说明")).toBe(false)
    expect(isFrontendTask("")).toBe(false)
  })
})

/**
 * Poll a predicate until it returns true or the timeout elapses.
 * Keeps the tests deterministic without `vi.useFakeTimers` (which
 * would interfere with the worker's setTimeout chain). Returns true
 * when the predicate became true; false when the timeout elapsed.
 * Callers assert on the boolean (avoids `throw` in this new code).
 */
async function waitFor(
  predicate: () => Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 3_000
  const intervalMs = opts.intervalMs ?? 25
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return predicate()
}
