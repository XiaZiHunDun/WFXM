import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { LLMAdapter, LLMAssistantResponse } from "@butler/adapters"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createProjectKnowledgeStore, createRuntimeStore } from "@butler/persistence"
import { createDurableMemoryStore } from "@butler/persistence/durable-memory-store.js"
import { createProjectKnowledgeRecord } from "@butler/domain/knowledge/project-knowledge.js"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "./wiring.js"
import {
  runButlerLoop,
  resolveMaxDelegationsPerTurn,
  shouldReportSharedTask,
  type ButlerLoopLogger,
} from "./wechat-inbound-butler.js"

/**
 * Build a mock adapter that returns a sequence of pre-canned
 * `LLMAssistantResponse` values. Each call to `complete` pops the
 * next response; if exhausted, returns an empty text-only response.
 */
function makeMockAdapter(replies: readonly LLMAssistantResponse[]): LLMAdapter {
  let i = 0
  return {
    complete: vi.fn((_messages, _opts) =>
      Effect.succeed(replies[i++] ?? { content: "", toolCalls: [], stopReason: "stop" }),
    ),
  }
}

/** Convenience: build a text-only assistant response. */
function textResponse(content: string): LLMAssistantResponse {
  return { content, toolCalls: [], stopReason: "end_turn" }
}

/** Convenience: build a native tool_call response. */
function toolCallResponse(
  toolCalls: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[],
  content = "",
): LLMAssistantResponse {
  return { content, toolCalls, stopReason: "tool_use" }
}

describe("runButlerLoop", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let bridge: EventBridge
  let wiring: Wiring
  const silentLogger: ButlerLoopLogger = {
    warn: () => undefined,
    error: () => undefined,
  }

  beforeEach(async () => {
    db = await makeTestDb()
    bridge = new EventBridge({ db: db.db, workerId: "w-butler" })
    const runtimeStore = createRuntimeStore(db.db)
    const runEngine = new RunEngine(runtimeStore)
    wiring = makeWiring({
      bridge,
      workerId: "w-butler",
      runtimeStore,
      runEngine,
      db: db.db,
      backfillConversation: async () => undefined,
    })
  })

  afterEach(async () => {
    await db.close()
    vi.restoreAllMocks()
  })

  it("returns stub when no LLM is configured and no adapter is injected", async () => {
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-1",
      content: "hello",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
    })
    expect(result.reply).toContain("已收到")
    expect(result.finalDecision).toBe("Finish")
    expect(result.toolCalls).toBe(0)
  })

  it("recalls shared memory but skips task reporting for read-only turns", async () => {
    const recallUserMemory = vi.fn(async () => [{ title: "项目约定", text: "先跑测试" }])
    const recordSessionSummary = vi.fn(async () => undefined)
    const recordTaskOutcome = vi.fn(async () => undefined)
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "call-1", name: "get_current_time", args: {} }]),
      textResponse("已完成"),
    ])

    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-memory-8",
      content: "做点事",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
      memory: {
        butler: { recordSessionSummary, recallUserMemory },
        task: { recordTaskOutcome },
      },
    })

    expect(result.toolCalls).toBe(1)
    expect(recallUserMemory).toHaveBeenCalledWith("做点事", 5, "u-1")
    expect(recordTaskOutcome).not.toHaveBeenCalled()
    expect(recordSessionSummary).not.toHaveBeenCalled()
  })

  it("prefers shared agent-rag memory over the local durable prefix", async () => {
    const durableMemoryStore = createDurableMemoryStore(db.db)
    const created = createDurableMemoryRecord({
      subject: "u-1",
      content: "DURABLE-ONLY-MARKER-2026",
      sourceKind: "owner",
      status: "confirmed",
    })
    if (!created.ok) throw new Error(created.reason)
    await durableMemoryStore.create(created.value)

    let capturedMessages: readonly Record<string, unknown>[] = []
    const adapter: LLMAdapter = {
      complete: vi.fn((msgs) => {
        capturedMessages = msgs as readonly Record<string, unknown>[]
        return Effect.succeed(textResponse("ok"))
      }),
    }

    await runButlerLoop({
      wiring: makeWiring({
        bridge,
        workerId: "w-butler",
        runtimeStore: wiring.runtimeStore,
        runEngine: wiring.runEngine,
        db: db.db,
        backfillConversation: async () => undefined,
        durableMemoryStore,
      }),
      conversationId: "c-memory-priority-shared",
      content: "DURABLE-ONLY-MARKER-2026",
      fromUserId: "u-1",
      env: { BUTLER_V5_DURABLE_MEMORY: "1" },
      logger: silentLogger,
      adapter,
      memory: {
        butler: {
          recordSessionSummary: async () => undefined,
          recallUserMemory: async () => [{ title: "shared", text: "SHARED-MARKER-2026" }],
        },
        task: { recordTaskOutcome: async () => undefined },
      },
    })

    const systemTexts = capturedMessages
      .filter((message) => message["role"] === "system")
      .map((message) => String(message["content"] ?? ""))
    expect(systemTexts.some((text) => text.includes("SHARED-MARKER-2026"))).toBe(true)
    expect(systemTexts.some((text) => text.includes("DURABLE-ONLY-MARKER-2026"))).toBe(false)
  })

  it("falls back to durable memory when shared memory has no hits", async () => {
    const durableMemoryStore = createDurableMemoryStore(db.db)
    const created = createDurableMemoryRecord({
      subject: "u-1",
      content: "DURABLE-FALLBACK-MARKER-2026",
      sourceKind: "owner",
      status: "confirmed",
    })
    if (!created.ok) throw new Error(created.reason)
    await durableMemoryStore.create(created.value)

    let capturedMessages: readonly Record<string, unknown>[] = []
    const adapter: LLMAdapter = {
      complete: vi.fn((msgs) => {
        capturedMessages = msgs as readonly Record<string, unknown>[]
        return Effect.succeed(textResponse("ok"))
      }),
    }

    await runButlerLoop({
      wiring: makeWiring({
        bridge,
        workerId: "w-butler",
        runtimeStore: wiring.runtimeStore,
        runEngine: wiring.runEngine,
        db: db.db,
        backfillConversation: async () => undefined,
        durableMemoryStore,
      }),
      conversationId: "c-memory-priority-durable",
      content: "DURABLE-FALLBACK-MARKER-2026",
      fromUserId: "u-1",
      env: { BUTLER_V5_DURABLE_MEMORY: "1" },
      logger: silentLogger,
      adapter,
      memory: {
        butler: {
          recordSessionSummary: async () => undefined,
          recallUserMemory: async () => [],
        },
        task: { recordTaskOutcome: async () => undefined },
      },
    })

    const systemTexts = capturedMessages
      .filter((message) => message["role"] === "system")
      .map((message) => String(message["content"] ?? ""))
    expect(systemTexts.some((text) => text.includes("DURABLE-FALLBACK-MARKER-2026"))).toBe(true)
  })

  it("reports only turns that wrote or delegated work to task memory", () => {
    expect(shouldReportSharedTask(["edit_file@2: ok"])).toBe(true)
    expect(shouldReportSharedTask(["run_command@3: exit 0"])).toBe(true)
    expect(shouldReportSharedTask(["delegate_to_subagent@1: queued"])).toBe(true)
    expect(shouldReportSharedTask(["recall_history@1: ok", "list_dir@2: 3 items"])).toBe(false)
    expect(shouldReportSharedTask([])).toBe(false)
  })

  it("degrades to a usable reply (not throw) when executeInbound fails with a non-conflict error", async () => {
    vi.spyOn(wiring.runEngine, "executeInbound").mockRejectedValue(new Error("engine boom"))
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-fail",
      content: "do something",
      fromUserId: "u-1",
      projectId: "p-1",
      turnId: "turn-1723456789",
      env: {},
      logger: silentLogger,
    })
    // Phase 5 P0: stable error envelope, no raw exception text in the reply.
    expect(result.reply).toContain("[E-INT-01 · turn-172]")
    expect(result.reply).toContain("处理失败")
    expect(result.reply).not.toContain("engine boom")
    expect(result.finalDecision).toBe("Finish")
    expect(result.iterations).toBe(0)
    expect(result.traces.some((t) => t.startsWith("loop-error:"))).toBe(true)
    expect(result.traces.join(" ")).not.toContain("engine boom")
  })

  it("persists hyphenated projectId for listConversationsByProject", async () => {
    const conversationId = "c-proj-x-smoke-user"
    await runButlerLoop({
      wiring,
      conversationId,
      content: "hello",
      fromUserId: "smoke-user",
      projectId: "proj-x",
      env: {},
      logger: silentLogger,
    })
    const items = await wiring.runtimeStore.listConversationsByProject({ projectId: "proj-x" })
    expect(items.map((row) => row.id)).toContain(conversationId)
    expect(items.find((row) => row.id === conversationId)?.projectId).toBe("proj-x")
  })

  it("accumulates user messages across two inbound turns on the same conversation", async () => {
    const conversationId = "c-persist-two-turns"
    await runButlerLoop({
      wiring,
      conversationId,
      content: "first turn",
      fromUserId: "u-persist",
      projectId: "persist",
      env: {},
      logger: silentLogger,
    })
    await runButlerLoop({
      wiring,
      conversationId,
      content: "second turn",
      fromUserId: "u-persist",
      projectId: "persist",
      env: {},
      logger: silentLogger,
    })
    const messages = await wiring.runtimeStore.listMessages(conversationId)
    expect(messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      { text: "first turn" },
      { text: "second turn" },
    ])
    expect(messages.filter((m) => m.role === "user")).toHaveLength(2)
  })

  it("replays the stored reply for a redelivered messageId without calling the model twice", async () => {
    const conversationId = "c-dup-inbound"
    const adapter = makeMockAdapter([
      textResponse(JSON.stringify({ _tag: "Respond", content: "第一次回复" })),
    ])
    const send = () =>
      runButlerLoop({
        wiring,
        conversationId,
        content: "帮助",
        fromUserId: "u-dup",
        projectId: "p-dup",
        idempotencyKey: "dup-msg-1",
        env: {},
        logger: silentLogger,
        adapter,
      })

    const first = await send()
    const replay = await send()

    expect(first.reply).toBe("第一次回复")
    expect(replay.reply).toBe("第一次回复")
    expect(replay.traces).toContain("duplicate-inbound: replayed stored reply")
    expect(adapter.complete).toHaveBeenCalledTimes(1)
    const users = (await wiring.runtimeStore.listMessages(conversationId)).filter(
      (m) => m.role === "user",
    )
    expect(users).toHaveLength(1)
  })

  it("returns Respond content when the model emits a Respond decision (JSON-decision fallback)", async () => {
    const adapter = makeMockAdapter([
      textResponse(JSON.stringify({ _tag: "Respond", content: "hi back" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-2",
      content: "hello",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("hi back")
    expect(result.finalDecision).toBe("Respond")
    expect(result.iterations).toBe(1)
    expect(result.toolCalls).toBe(0)
  })

  it("executes a native OpenAI-style tool_call and returns the model's follow-up Respond", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_1", name: "get_current_time", args: {} }]),
      textResponse("now is the time"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-4",
      content: "what time is it?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("now is the time")
    expect(result.finalDecision).toBe("Respond")
    expect(result.toolCalls).toBe(1)
    // B-08/10: decoder failure now triggers 1 retry (default MAX_DECODE_RETRIES=1),
    // so total iterations per "tool_call + plain-text Respond" round-trip = 3
    // (tool_call iter + decode-fail retry iter + adapter-exhausted iter that surfaces
    // lastNonEmptyRaw as Respond).
    expect(result.iterations).toBe(2)
    expect(result.traces.some((t) => t.startsWith("get_current_time@"))).toBe(true)
  })

  it("executes greet_with_time (native tool_call) and feeds the greeting back", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_greet", name: "greet_with_time", args: {} }]),
      textResponse("你好呀"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-greet",
      content: "hi",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("你好呀")
    expect(result.toolCalls).toBe(1)
    expect(result.traces.some((t) => t.startsWith("greet_with_time@"))).toBe(true)
  })

  it("executes summarize_today (native tool_call) and feeds the summary back", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_sum", name: "summarize_today", args: {} }]),
      textResponse("今天没做什么"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-sum",
      content: "今天做了什么",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("今天没做什么")
    expect(result.toolCalls).toBe(1)
    expect(result.traces.some((t) => t.startsWith("summarize_today@"))).toBe(true)
  })

  it("executes a native Anthropic-style tool_use and feeds the result back", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tu_1", name: "get_current_time", args: {} }]),
      textResponse("the current time is 2026-08-15"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-anthropic-1",
      content: "what time is it?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("the current time is 2026-08-15")
    expect(result.toolCalls).toBe(1)
    // B-08/10: decoder failure now triggers 1 retry (default MAX_DECODE_RETRIES=1),
    // so total iterations per "tool_call + plain-text Respond" round-trip = 3
    // (tool_call iter + decode-fail retry iter + adapter-exhausted iter that surfaces
    // lastNonEmptyRaw as Respond).
    expect(result.iterations).toBe(2)
    expect(result.traces.some((t) => t.startsWith("get_current_time@"))).toBe(true)
  })

  it("passes core LLM tools to the adapter by default (no subagent)", async () => {
    const completeSpy = vi.fn(() => Effect.succeed(textResponse("ok") as LLMAssistantResponse))
    const adapter: LLMAdapter = { complete: completeSpy }
    await runButlerLoop({
      wiring,
      conversationId: "c-test-tools-pass",
      content: "hi",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(completeSpy).toHaveBeenCalledTimes(1)
    const opts = completeSpy.mock.calls[0]?.[1] as
      { readonly tools?: readonly { readonly name: string }[] } | undefined
    expect(opts?.tools).toBeDefined()
    const names = (opts?.tools ?? []).map((t) => t.name).sort()
    expect(names).toEqual([
      "edit_file",
      "get_current_time",
      "greet_with_time",
      "list_dir",
      "read_file",
      "recall_document",
      "recall_durable_memory",
      "recall_history",
      "recall_project_knowledge",
      "run_command",
      "send_wechat_file",
      "summarize_today",
      "write_file",
    ])
  })

  it("echoes assistant.toolCalls back as a message and pushes tool result messages", async () => {
    let lastMessages: readonly Record<string, unknown>[] = []
    let calls = 0
    const adapter: LLMAdapter = {
      complete: vi.fn((msgs, _opts) => {
        lastMessages = msgs as readonly Record<string, unknown>[]
        calls += 1
        if (calls === 1) {
          return Effect.succeed(
            toolCallResponse([{ id: "tc_1", name: "get_current_time", args: {} }]),
          )
        }
        return Effect.succeed(textResponse("done"))
      }),
    }
    await runButlerLoop({
      wiring,
      conversationId: "c-test-echo",
      content: "what time?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(calls).toBe(2)
    // Second call: messages should now contain assistant(toolCalls)
    // and tool messages.
    const roles = lastMessages.map((m) => m["role"])
    expect(roles).toContain("assistant")
    expect(roles).toContain("tool")
    const assistant = lastMessages.find((m) => m["role"] === "assistant")
    expect(assistant?.["toolCalls"]).toBeDefined()
    expect(assistant?.["content"]).toBe("")
    const tool = lastMessages.find((m) => m["role"] === "tool")
    expect(tool?.["toolCallId"]).toBe("tc_1")
    expect(tool?.["toolName"]).toBe("get_current_time")
  })

  it("executes recall_history (native tool_call) with limit and feeds result back", async () => {
    // Pre-seed 0002 messages (hybrid default) so recall_history has history.
    await wiring.runtimeStore.createConversationWithUserMessage({
      conversationId: "c-test-5",
      messageId: crypto.randomUUID(),
      subject: "u-1",
      content: { text: "earlier msg" },
      triggerSource: "channel",
      idempotencyKey: "c-test-5-earlier",
      createdAt: new Date("2026-08-20T00:00:00Z"),
    })
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_recall", name: "recall_history", args: { limit: 3 } }]),
      textResponse("I recall earlier msg"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-5",
      content: "what did we talk about?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("I recall earlier msg")
    expect(result.toolCalls).toBe(1)
    expect(result.traces.some((t) => t.includes("earlier msg"))).toBe(true)
  })

  it("runs legacy JSON-decision CallCapability as a fallback when no native tool_calls", async () => {
    const adapter = makeMockAdapter([
      textResponse(
        JSON.stringify({ _tag: "CallCapability", name: "get_current_time", arguments: {} }),
      ),
      textResponse(JSON.stringify({ _tag: "Respond", content: "now is the time" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-legacy",
      content: "what time is it?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("now is the time")
    expect(result.finalDecision).toBe("Respond")
    expect(result.toolCalls).toBe(1)
    // B-08/10: decoder failure now triggers 1 retry (default MAX_DECODE_RETRIES=1),
    // so total iterations per "tool_call + plain-text Respond" round-trip = 3
    // (tool_call iter + decode-fail retry iter + adapter-exhausted iter that surfaces
    // lastNonEmptyRaw as Respond).
    expect(result.iterations).toBe(2)
    expect(result.traces.some((t) => t.startsWith("get_current_time@"))).toBe(true)
  })

  it("returns the owner-facing envelope when LLM call fails", async () => {
    const failingAdapter: LLMAdapter = {
      complete: vi.fn(() => Effect.fail(new Error("network-down"))),
    }
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-8",
      content: "hi",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter: failingAdapter,
    })
    expect(result.reply).toContain("[E-LLM-01")
    expect(result.finalDecision).toBe("Finish")
    expect(result.traces.some((t) => t.includes("llm failure"))).toBe(true)
    expect(result.traces).toContain("loop-error: E-LLM-01")
  })

  it("returns stub when the model requests an unknown tool via native tool_calls", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_bad", name: "does_not_exist", args: {} }]),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-10",
      content: "call something",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    // Unknown native tool_call pushes error result then loops again;
    // empty follow-up response → fall back to stub via loop iteration.
    expect(result.reply).toContain("已收到")
    expect(result.traces.some((t) => t.includes("unknown tool"))).toBe(true)
  })

  it("writes TurnOpened and AssistantMessageProduced events to event_store", async () => {
    const adapter = makeMockAdapter([
      textResponse(JSON.stringify({ _tag: "Respond", content: "ok" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-11",
      content: "hi",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("ok")
    const events = await bridge.loadStream("c-test-11")
    const types = events.map((e) => e.eventType)
    expect(types).toContain("TurnOpened")
    expect(types).toContain("AssistantMessageProduced")
  })

  it("handles a StartChildRun JSON-decision: writes ChildRunCreated, loops back to Respond", async () => {
    const adapter = makeMockAdapter([
      textResponse(
        JSON.stringify({
          _tag: "StartChildRun",
          role: "researcher",
          objective: "find docs about Foo",
        }),
      ),
      textResponse(JSON.stringify({ _tag: "Respond", content: "已委派给 researcher 子代理" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-delegate-1",
      content: "帮我找 Foo 的文档",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {
        BUTLER_V5_SUBAGENT_ENABLED: "1",
        // F31/F35 dedupe reads the audit log: isolate it so repeated test runs
        // with the same conversation id are not blocked.
        BUTLER_V5_SUBAGENT_AUDIT_PATH: `/tmp/inbound-delegate-1-${Date.now()}-${Math.random()}.jsonl`,
      },
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("已委派给 researcher 子代理")
    expect(result.finalDecision).toBe("Respond")
    expect(result.toolCalls).toBe(1)
    // B-08/10: decoder failure now triggers 1 retry (default MAX_DECODE_RETRIES=1),
    // so total iterations per "tool_call + plain-text Respond" round-trip = 3
    // (tool_call iter + decode-fail retry iter + adapter-exhausted iter that surfaces
    // lastNonEmptyRaw as Respond).
    expect(result.iterations).toBe(2)
    expect(result.traces.some((t) => t.startsWith("delegate_to_subagent@"))).toBe(true)
    const events = await bridge.loadStream("c-test-delegate-1")
    const childEvents = events.filter((e) => e.eventType === "ChildRunCreated")
    expect(childEvents.length).toBe(1)
  })

  it("handles a StartChildRun JSON-decision and falls back to stub when follow-up fails", async () => {
    // StartChildRun then empty text response — loop continues, then stub.
    const adapter = makeMockAdapter([
      textResponse(
        JSON.stringify({ _tag: "StartChildRun", role: "general", objective: "do thing" }),
      ),
      textResponse(""),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-delegate-2",
      content: "复杂任务要委派给子代理",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {
        BUTLER_V5_SUBAGENT_ENABLED: "1",
        BUTLER_V5_SUBAGENT_AUDIT_PATH: `/tmp/inbound-delegate-2-${Date.now()}-${Math.random()}.jsonl`,
      },
      logger: silentLogger,
      adapter,
    })
    expect(result.toolCalls).toBe(1)
    expect(result.traces.some((t) => t.startsWith("delegate_to_subagent@"))).toBe(true)
  })

  it("dispatches delegate_to_subagent via native tool_calls and feeds result back", async () => {
    const adapter = makeMockAdapter([
      toolCallResponse([
        {
          id: "tc_delegate",
          name: "delegate_to_subagent",
          args: { task: "long-running analysis", role: "developer" },
        },
      ]),
      textResponse(JSON.stringify({ _tag: "Respond", content: "已委派开发子代理" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-delegate-native",
      content: "请帮我跑个长任务",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {
        BUTLER_V5_SUBAGENT_ENABLED: "1",
        BUTLER_V5_SUBAGENT_AUDIT_PATH: `/tmp/inbound-delegate-native-${Date.now()}-${Math.random()}.jsonl`,
      },
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("已委派开发子代理")
    expect(result.finalDecision).toBe("Respond")
    expect(result.toolCalls).toBe(1)
    // B-08/10: decoder failure now triggers 1 retry (default MAX_DECODE_RETRIES=1),
    // so total iterations per "tool_call + plain-text Respond" round-trip = 3
    // (tool_call iter + decode-fail retry iter + adapter-exhausted iter that surfaces
    // lastNonEmptyRaw as Respond).
    expect(result.iterations).toBe(2)
    expect(result.traces.some((t) => t.startsWith("delegate_to_subagent@"))).toBe(true)
    const events = await bridge.loadStream("c-test-delegate-native")
    expect(events.some((e) => e.eventType === "ChildRunCreated")).toBe(true)
  })

  it("R8.x.13: injects prior user/assistant turns into the first LLM call", async () => {
    await bridge.appendConversationEvent({
      streamId: "c-test-memory",
      eventId: "evt-mem-user",
      eventType: "TurnOpened",
      correlationId: "corr-mem-1",
      actor: { kind: "owner", id: "u-1" },
      event: { _tag: "TurnOpened", role: "user", content: "我叫小明" },
    })
    await bridge.appendConversationEvent({
      streamId: "c-test-memory",
      eventId: "evt-mem-asst",
      eventType: "AssistantMessageProduced",
      correlationId: "corr-mem-2",
      actor: { kind: "agent", id: "wechat-butler-v5" },
      event: { _tag: "AssistantMessageProduced", content: "好的小明" },
    })
    const adapter = makeMockAdapter([
      textResponse(JSON.stringify({ _tag: "Respond", content: "你叫小明" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-test-memory",
      content: "我叫什么？",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("你叫小明")
    expect(result.traces.some((t) => t.startsWith("history:"))).toBe(true)
    const complete = adapter.complete as ReturnType<typeof vi.fn>
    const firstMessages = complete.mock.calls[0]?.[0] as
      { role: string; content: string }[] | undefined
    const contents = (firstMessages ?? []).map((m) => m.content)
    expect(contents).toContain("我叫小明")
    expect(contents).toContain("好的小明")
    expect(contents[contents.length - 1]).toBe("我叫什么？")
  })

  it("R8.x.14: over-budget history is LLM-summarized before the butler turn", async () => {
    const streamId = "c-test-llm-mem"
    for (let i = 0; i < 7; i++) {
      await bridge.appendConversationEvent({
        streamId,
        eventId: `evt-llm-u-${i}`,
        eventType: "TurnOpened",
        correlationId: `corr-llm-u-${i}`,
        actor: { kind: "owner", id: "u-1" },
        event: { _tag: "TurnOpened", role: "user", content: `user-${i}` },
      })
      await bridge.appendConversationEvent({
        streamId,
        eventId: `evt-llm-a-${i}`,
        eventType: "AssistantMessageProduced",
        correlationId: `corr-llm-a-${i}`,
        actor: { kind: "agent", id: "wechat-butler-v5" },
        event: { _tag: "AssistantMessageProduced", content: `asst-${i}` },
      })
    }
    const adapter = makeMockAdapter([
      textResponse("用户聊过 0 到若干轮"),
      textResponse(JSON.stringify({ _tag: "Respond", content: "ok-summary" })),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: streamId,
      content: "现在呢",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("ok-summary")
    expect(result.traces.some((t) => t.includes("compacted=llm"))).toBe(true)
    const complete = adapter.complete as ReturnType<typeof vi.fn>
    const firstOpts = complete.mock.calls[0]?.[1] as { tools?: unknown } | undefined
    expect(firstOpts?.tools).toBeUndefined()
    const secondMessages = complete.mock.calls[1]?.[0] as { content: string }[] | undefined
    expect((secondMessages ?? []).some((m) => m.content.includes("用户聊过"))).toBe(true)
  })

  it("filters MCP tools via BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wechat-allow-"))
    const configPath = join(dir, "allowlist.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        projects: { "p-1": { mcpTools: ["mcp_allowed_only"] } },
      }),
    )
    const runtimeStore = createRuntimeStore(db.db)
    const mcpWiring = makeWiring({
      bridge,
      workerId: "w-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      mcp: {
        runtimeTools: [
          {
            name: "mcp_allowed_only" as never,
            risk: "high",
            run: async () => ({ ok: true, output: "ok" }),
          },
          {
            name: "mcp_blocked" as never,
            risk: "high",
            run: async () => ({ ok: true, output: "no" }),
          },
        ],
        llmTools: [
          {
            name: "mcp_allowed_only",
            description: "allowed",
            parameters: { type: "object", properties: {} },
          },
          {
            name: "mcp_blocked",
            description: "blocked",
            parameters: { type: "object", properties: {} },
          },
        ],
        mode: "multi",
        discovered: [],
        servers: [],
        serverIdByCapability: {
          mcp_allowed_only: "demo",
          mcp_blocked: "demo",
        },
      },
    })
    const adapter = makeMockAdapter([
      textResponse(JSON.stringify({ _tag: "Respond", content: "ok-filtered" })),
    ])
    const result = await runButlerLoop({
      wiring: mcpWiring,
      conversationId: "c-allowlist",
      content: "hi",
      fromUserId: "u-1",
      projectId: "p-1",
      env: { BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH: configPath },
      logger: silentLogger,
      adapter,
    })
    expect(result.reply).toBe("ok-filtered")
    const complete = adapter.complete as ReturnType<typeof vi.fn>
    const firstOpts = complete.mock.calls[0]?.[1] as { tools?: { name: string }[] } | undefined
    const toolNames = (firstOpts?.tools ?? []).map((tool) => tool.name)
    expect(toolNames).toContain("mcp_allowed_only")
    expect(toolNames).not.toContain("mcp_blocked")
  })

  it("injects project knowledge prefix when BUTLER_V5_PROJECT_KNOWLEDGE=1", async () => {
    const projectKnowledgeStore = createProjectKnowledgeStore(db.db)
    const marker = "PK-WECHAT-INJECT-MARKER-2026"
    const created = createProjectKnowledgeRecord({
      projectId: "WFXM",
      title: "inject smoke",
      kind: "manual_note",
      body: marker,
    })
    if (!created.ok) throw new Error(created.reason)
    await projectKnowledgeStore.create(created.value)

    let capturedMessages: readonly Record<string, unknown>[] = []
    const adapter: LLMAdapter = {
      complete: vi.fn((msgs, _opts) => {
        capturedMessages = msgs as readonly Record<string, unknown>[]
        return Effect.succeed(textResponse(`status=${marker}`))
      }),
    }

    const result = await runButlerLoop({
      wiring: makeWiring({
        bridge,
        workerId: "w-butler",
        runtimeStore: wiring.runtimeStore,
        runEngine: wiring.runEngine,
        db: db.db,
        backfillConversation: async () => undefined,
        projectKnowledgeStore,
      }),
      conversationId: "c-pk-inject",
      content: "what is the project knowledge status?",
      fromUserId: "u-pk",
      projectId: "WFXM",
      env: { BUTLER_V5_PROJECT_KNOWLEDGE: "1" },
      logger: silentLogger,
      adapter,
    })

    expect(result.toolCalls).toBe(0)
    expect(result.reply).toContain(marker)
    expect(
      result.traces.some((t) => t.includes("project-knowledge: injected working-set prefix")),
    ).toBe(true)
    const systemTexts = capturedMessages
      .filter((m) => m["role"] === "system")
      .map((m) => String(m["content"] ?? ""))
    expect(systemTexts.some((t) => t.includes("Project Knowledge") && t.includes(marker))).toBe(
      true,
    )
  })

  it("injects WFXM project knowledge when inbound projectId is wechat", async () => {
    const projectKnowledgeStore = createProjectKnowledgeStore(db.db)
    const marker = "PK-WECHAT-ALIAS-MARKER-2026"
    const created = createProjectKnowledgeRecord({
      projectId: "WFXM",
      title: "wechat alias inject",
      kind: "manual_note",
      body: marker,
    })
    if (!created.ok) throw new Error(created.reason)
    await projectKnowledgeStore.create(created.value)

    let capturedMessages: readonly Record<string, unknown>[] = []
    const adapter: LLMAdapter = {
      complete: vi.fn((msgs, _opts) => {
        capturedMessages = msgs as readonly Record<string, unknown>[]
        return Effect.succeed(textResponse(`alias=${marker}`))
      }),
    }

    const result = await runButlerLoop({
      wiring: makeWiring({
        bridge,
        workerId: "w-butler",
        runtimeStore: wiring.runtimeStore,
        runEngine: wiring.runEngine,
        db: db.db,
        backfillConversation: async () => undefined,
        projectKnowledgeStore,
      }),
      conversationId: "c-pk-wechat-alias",
      content: "project knowledge alias check",
      fromUserId: "u-pk",
      projectId: "wechat",
      env: { BUTLER_V5_PROJECT_KNOWLEDGE: "1" },
      logger: silentLogger,
      adapter,
    })

    expect(result.reply).toContain(marker)
    expect(
      result.traces.some((t) => t.includes("project-knowledge: injected working-set prefix")),
    ).toBe(true)
    const systemTexts = capturedMessages
      .filter((m) => m["role"] === "system")
      .map((m) => String(m["content"] ?? ""))
    expect(systemTexts.some((t) => t.includes(marker))).toBe(true)
  })

  it("executes recall_project_knowledge and feeds result back", async () => {
    const projectKnowledgeStore = createProjectKnowledgeStore(db.db)
    const marker = "PK-WECHAT-RECALL-MARKER-2026"
    const created = createProjectKnowledgeRecord({
      projectId: "WFXM",
      title: "recall smoke",
      kind: "manual_note",
      body: marker,
    })
    if (!created.ok) throw new Error(created.reason)
    await projectKnowledgeStore.create(created.value)

    const adapter = makeMockAdapter([
      toolCallResponse([
        {
          id: "tc_pk",
          name: "recall_project_knowledge",
          args: { projectId: "WFXM", query: "RECALL-MARKER", limit: 3 },
        },
      ]),
      textResponse(`found ${marker}`),
    ])

    const result = await runButlerLoop({
      wiring: makeWiring({
        bridge,
        workerId: "w-butler",
        runtimeStore: wiring.runtimeStore,
        runEngine: wiring.runEngine,
        db: db.db,
        backfillConversation: async () => undefined,
        projectKnowledgeStore,
      }),
      conversationId: "c-pk-recall",
      content: "find project knowledge about RECALL-MARKER",
      fromUserId: "u-pk",
      projectId: "WFXM",
      env: { BUTLER_V5_PROJECT_KNOWLEDGE: "1" },
      logger: silentLogger,
      adapter,
    })

    expect(result.reply).toContain(marker)
    expect(result.toolCalls).toBe(1)
    expect(result.traces.some((t) => t.startsWith("recall_project_knowledge@"))).toBe(true)
  })
})

// ============================================================================
// D67 T1a — fatigue checklist creates a pending approval step before
// throwing RunPauseForApproval, so the owner-side "确认" handler can resume.
// ============================================================================

describe("fatigue checklist createStep integration (D67 T1a)", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let bridge: EventBridge
  const silentLogger: ButlerLoopLogger = {
    warn: () => undefined,
    error: () => undefined,
  }

  /** Build a wiring with an injected MCP tool `send_email` so fatigue sees a
   *  high-sensitivity tool (matches `send_*` glob in checklist.ts). */
  function buildWiringWithSendEmail(): Wiring {
    const runtimeStore = createRuntimeStore(db.db)
    return makeWiring({
      bridge,
      workerId: "w-butler-t1a",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      mcp: {
        runtimeTools: [
          {
            name: "send_email" as never,
            risk: "high",
            run: async () => ({ ok: true, output: "email-sent" }),
          },
        ],
        llmTools: [
          {
            name: "send_email",
            description: "send an email",
            parameters: { type: "object", properties: {} },
          },
        ],
        mode: "multi",
        discovered: [],
        servers: [],
        serverIdByCapability: {
          send_email: "demo",
        },
      },
    })
  }

  beforeEach(async () => {
    db = await makeTestDb()
    bridge = new EventBridge({ db: db.db, workerId: "w-butler-t1a" })
  })

  afterEach(async () => {
    await db.close()
    vi.restoreAllMocks()
  })

  test("U1: checklist triggers createStep before RunPauseForApproval", async () => {
    const wiring = buildWiringWithSendEmail()
    const createStepSpy = vi.spyOn(wiring.runtimeStore, "createStep")
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_send", name: "send_email", args: { to: "x@y" } }]),
    ])
    // D67 T1a: force the fatigue reader to point at an empty / non-existent
    // JSONL so signal.count=0 → high-sensitivity tool triggers checklist
    // directly (rather than the count>=3 cooldown path).
    const emptyAuditPath = `/tmp/d67-t1a-empty-audit-${Date.now()}-${Math.random()}.jsonl`
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-d67-t1a-u1",
      content: "send the email",
      fromUserId: "u-1",
      projectId: "p-1",
      env: { BUTLER_V5_SUBAGENT_AUDIT_PATH: emptyAuditPath },
      logger: silentLogger,
      adapter,
    })
    // Fatigue fires the checklist path → createStep called once with kind/status.
    expect(createStepSpy).toHaveBeenCalledTimes(1)
    const call = createStepSpy.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    expect(call?.kind).toBe("approval")
    expect(call?.status).toBe("waiting")
    // RunPauseForApproval still thrown — owner sees the checklist prompt.
    expect(result.finalDecision).toBe("WaitForApproval")
    expect(result.traces.some((t) => t.startsWith("fatigue checklist send_email"))).toBe(true)
  })

  test("U2: low-sensitivity tool path does not call createStep from fatigue checklist", async () => {
    // get_current_time is a normal tool — no sensitivity match → allow path,
    // so fatigue does not emit a pending approval step.
    const wiring = makeWiring({
      bridge,
      workerId: "w-butler-t1a",
      runtimeStore: createRuntimeStore(db.db),
      runEngine: new RunEngine(createRuntimeStore(db.db)),
      db: db.db,
      backfillConversation: async () => undefined,
    })
    const createStepSpy = vi.spyOn(wiring.runtimeStore, "createStep")
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_time", name: "get_current_time", args: {} }]),
      textResponse("now is the time"),
    ])
    const result = await runButlerLoop({
      wiring,
      conversationId: "c-d67-t1a-u2",
      content: "what time is it?",
      fromUserId: "u-1",
      projectId: "p-1",
      env: {},
      logger: silentLogger,
      adapter,
    })
    expect(createStepSpy).not.toHaveBeenCalled()
    expect(result.finalDecision).toBe("Respond")
    expect(result.reply).toBe("now is the time")
  })

  test("U3: createStep input records reason=fatigue_checklist + toolName + items", async () => {
    const wiring = buildWiringWithSendEmail()
    const createStepSpy = vi.spyOn(wiring.runtimeStore, "createStep")
    const adapter = makeMockAdapter([
      toolCallResponse([{ id: "tc_send2", name: "send_email", args: {} }]),
    ])
    const emptyAuditPath = `/tmp/d67-t1a-empty-audit-${Date.now()}-${Math.random()}-u3.jsonl`
    await runButlerLoop({
      wiring,
      conversationId: "c-d67-t1a-u3",
      content: "send the email",
      fromUserId: "u-1",
      projectId: "p-1",
      env: { BUTLER_V5_SUBAGENT_AUDIT_PATH: emptyAuditPath },
      logger: silentLogger,
      adapter,
    })
    expect(createStepSpy).toHaveBeenCalledTimes(1)
    const call = createStepSpy.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    const input = call?.input as
      | { readonly reason?: string; readonly toolName?: string; readonly items?: readonly string[] }
      | undefined
    expect(input?.reason).toBe("fatigue_checklist")
    expect(input?.toolName).toBe("send_email")
    expect(Array.isArray(input?.items)).toBe(true)
    expect(input?.items?.length ?? 0).toBeGreaterThan(0)
  })
})

describe("resolveMaxDelegationsPerTurn (F27)", () => {
  it("defaults to 2 and honors env overrides", () => {
    expect(resolveMaxDelegationsPerTurn({})).toBe(2)
    expect(resolveMaxDelegationsPerTurn({ BUTLER_V5_MAX_DELEGATIONS_PER_TURN: "0" })).toBe(0)
    expect(resolveMaxDelegationsPerTurn({ BUTLER_V5_MAX_DELEGATIONS_PER_TURN: "5" })).toBe(5)
    expect(resolveMaxDelegationsPerTurn({ BUTLER_V5_MAX_DELEGATIONS_PER_TURN: "-1" })).toBe(2)
    expect(resolveMaxDelegationsPerTurn({ BUTLER_V5_MAX_DELEGATIONS_PER_TURN: "abc" })).toBe(2)
  })
})
