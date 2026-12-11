import { describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import { makeAnthropicAdapter } from "./anthropic.js"
import { makeOpenAICompatibleAdapter } from "./openai-compatible.js"
import { LLMRequestError } from "./http-retry.js"

describe("LLM adapters", () => {
  it("anthropic adapter wires complete + stream", () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ content: [{ text: "hi" }] }), { status: 200 }),
    )
    const live = makeAnthropicAdapter({ apiKey: "k", fetch: fetchMock as unknown as typeof fetch })
    const layer = { ...live }
    expect(layer.complete).toBeDefined()
    expect(typeof layer.complete).toBe("function")
    expect(typeof layer.stream).toBe("function")
  })

  it("openai compatible adapter wires complete + stream", () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), {
          status: 200,
        }),
    )
    const live = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(live.complete).toBeDefined()
    expect(typeof live.stream).toBe("function")
  })

  it("anthropic complete returns assistant content (text-only response)", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "hello" }],
            stop_reason: "end_turn",
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result).toMatchObject({ content: "hello", toolCalls: [], stopReason: "end_turn" })
    expect(fetchMock).toHaveBeenCalled()
  })

  it("anthropic complete parses tool_use blocks into LLMToolCall[]", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [
              {
                type: "tool_use",
                id: "tu_1",
                name: "get_current_time",
                input: { tz: "UTC" },
              },
            ],
            stop_reason: "tool_use",
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(
      adapter.complete([{ role: "user", content: "what time?" }], {
        tools: [
          {
            name: "get_current_time",
            description: "Get current time",
            parameters: { type: "object", properties: { tz: { type: "string" } } },
          },
        ],
      }),
    )
    expect(result.content).toBe("")
    expect(result.stopReason).toBe("tool_use")
    expect(result.toolCalls).toEqual([
      { id: "tu_1", name: "get_current_time", args: { tz: "UTC" } },
    ])
  })

  it("anthropic complete joins multiple text blocks and surfaces mixed tool_use", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [
              { type: "text", text: "let me check — " },
              { type: "tool_use", id: "tu_a", name: "recall_history", input: { limit: 3 } },
              { type: "text", text: "I'll use recall" },
            ],
            stop_reason: "tool_use",
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "?" }]))
    expect(result.content).toBe("let me check — I'll use recall")
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0]?.name).toBe("recall_history")
  })

  it("anthropic complete normalizes unknown stop_reason to 'stop'", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: "text", text: "x" }], stop_reason: "refusal" }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "?" }]))
    expect(result.stopReason).toBe("stop")
  })

  it("anthropic complete echoes assistant.toolCalls back as tool_use blocks", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchMock = vi.fn(async (_url: unknown, init: unknown) => {
      capturedBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
        { status: 200 },
      )
    })
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([
        { role: "user", content: "what time?" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tu_1", name: "get_current_time", args: {} }],
        },
        { role: "tool", content: "2026-08-15T00:00:00Z", toolCallId: "tu_1" },
      ]),
    )
    const sent = capturedBody["messages"] as {
      role: string
      content: unknown
    }[]
    expect(sent).toHaveLength(3)
    // assistant with toolCalls → assistant message with content blocks
    expect(sent[1]?.role).toBe("assistant")
    const assistantContent = sent[1]?.content as { type: string; name?: string; id?: string }[]
    expect(assistantContent).toHaveLength(1)
    expect(assistantContent[0]?.type).toBe("tool_use")
    expect(assistantContent[0]?.id).toBe("tu_1")
    expect(assistantContent[0]?.name).toBe("get_current_time")
    // role:tool → user message with tool_result block
    expect(sent[2]?.role).toBe("user")
    const userContent = sent[2]?.content as { type: string; tool_use_id?: string }[]
    expect(userContent[0]?.type).toBe("tool_result")
    expect(userContent[0]?.tool_use_id).toBe("tu_1")
  })

  it("openai complete returns assistant content (text-only response)", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result).toMatchObject({ content: "hello", toolCalls: [], stopReason: "end_turn" })
  })

  it("openai complete parses tool_calls into LLMToolCall[] with parsed JSON args", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_1",
                      type: "function",
                      function: {
                        name: "recall_history",
                        arguments: '{"limit":5}',
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "?" }]))
    expect(result.content).toBe("")
    expect(result.stopReason).toBe("tool_use")
    expect(result.toolCalls).toEqual([{ id: "tc_1", name: "recall_history", args: { limit: 5 } }])
  })

  it("openai complete maps finish_reason 'length' to 'max_tokens'", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "..." }, finish_reason: "length" }],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "?" }]))
    expect(result.stopReason).toBe("max_tokens")
  })

  it("openai complete falls back to empty args when arguments JSON is malformed", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_bad",
                      type: "function",
                      function: { name: "broken_tool", arguments: "not-json{" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "?" }]))
    expect(result.toolCalls).toEqual([{ id: "tc_bad", name: "broken_tool", args: {} }])
  })

  it("openai complete echoes assistant.toolCalls back as tool_calls and role:tool as tool_call_id", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchMock = vi.fn(async (_url: unknown, init: unknown) => {
      capturedBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200 },
      )
    })
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([
        { role: "user", content: "what time?" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc_1", name: "get_current_time", args: {} }],
        },
        { role: "tool", content: "2026-08-15T00:00:00Z", toolCallId: "tc_1" },
      ]),
    )
    const sent = capturedBody["messages"] as {
      role: string
      content?: unknown
      tool_calls?: unknown
      tool_call_id?: string
    }[]
    expect(sent).toHaveLength(3)
    expect(sent[1]?.role).toBe("assistant")
    expect(Array.isArray(sent[1]?.tool_calls)).toBe(true)
    expect(sent[2]?.role).toBe("tool")
    expect(sent[2]?.tool_call_id).toBe("tc_1")
  })

  // ── 多模态直通：当前轮图片 → provider 原生图片块 ──────────────

  it("anthropic serializes contentParts into text + base64 image blocks", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchMock = vi.fn(async (_url: unknown, init: unknown) => {
      capturedBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
        { status: 200 },
      )
    })
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([
        {
          role: "user",
          content: "这张图是什么？",
          contentParts: [
            { type: "text", text: "这张图是什么？" },
            { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
          ],
        },
      ]),
    )
    const sent = capturedBody["messages"] as { role: string; content: unknown }[]
    expect(sent[0]?.role).toBe("user")
    expect(sent[0]?.content).toEqual([
      { type: "text", text: "这张图是什么？" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
      },
    ])
  })

  it("openai-compatible serializes contentParts into text + image_url data URL", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchMock = vi.fn(async (_url: unknown, init: unknown) => {
      capturedBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200 },
      )
    })
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([
        {
          role: "user",
          content: "这张图是什么？",
          contentParts: [
            { type: "text", text: "这张图是什么？" },
            { type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" },
          ],
        },
      ]),
    )
    const sent = capturedBody["messages"] as { role: string; content: unknown }[]
    expect(sent[0]?.content).toEqual([
      { type: "text", text: "这张图是什么？" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,aGVsbG8=" } },
    ])
  })

  it("anthropic complete returns error when fetch fails", async () => {
    const fetchMock = vi.fn(async () => Promise.reject(new Error("network-down")))
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await expect(
      Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }])),
    ).rejects.toThrow(/network/i)
  })

  it("anthropic complete serializes tools in Anthropic format", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([{ role: "user", content: "hi" }], {
        tools: [
          {
            name: "recall_history",
            description: "Read recent conversation history",
            parameters: { type: "object", properties: { limit: { type: "number" } } },
          },
        ],
      }),
    )
    const call = fetchMock.mock.calls[0]
    expect(call).toBeDefined()
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["tools"]).toBeDefined()
    const tools = body["tools"] as Record<string, unknown>[]
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      name: "recall_history",
      description: "Read recent conversation history",
      input_schema: { type: "object" },
    })
  })

  it("anthropic complete omits tools field when none provided", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    const call = fetchMock.mock.calls[0]
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["tools"]).toBeUndefined()
  })

  it("anthropic hoists system and marks the stable prefix for prompt caching", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete(
        [
          { role: "system", content: "you are butler" },
          { role: "user", content: "hi" },
        ],
        {
          tools: [
            { name: "read", description: "read", parameters: { type: "object", properties: {} } },
            { name: "grep", description: "grep", parameters: { type: "object", properties: {} } },
          ],
        },
      ),
    )
    const call = fetchMock.mock.calls[0]
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["system"]).toEqual([
      { type: "text", text: "you are butler", cache_control: { type: "ephemeral" } },
    ])
    const messages = body["messages"] as { role: string }[]
    expect(messages.some((message) => message.role === "system")).toBe(false)
    const tools = body["tools"] as Record<string, unknown>[]
    expect(tools[0]?.["cache_control"]).toBeUndefined()
    expect(tools[1]?.["cache_control"]).toEqual({ type: "ephemeral" })
  })

  it("anthropic clamps max_tokens to the context window", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      maxTokens: 4096,
      contextWindowTokens: 2000,
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(adapter.complete([{ role: "user", content: "x".repeat(4000) }]))
    const call = fetchMock.mock.calls[0]
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["max_tokens"]).toBe(512)
  })

  it("anthropic exposes prompt cache usage", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_read_input_tokens: 7,
              cache_creation_input_tokens: 3,
            },
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const response = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(response.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
    })
  })

  it("openai complete serializes tools in OpenAI function-calling format", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(
      adapter.complete([{ role: "user", content: "hi" }], {
        tools: [
          {
            name: "get_time",
            description: "Get current ISO time",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    )
    const call = fetchMock.mock.calls[0]
    expect(call).toBeDefined()
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["tools"]).toBeDefined()
    const tools = body["tools"] as Record<string, unknown>[]
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      type: "function",
      function: {
        name: "get_time",
        description: "Get current ISO time",
        parameters: { type: "object" },
      },
    })
  })

  it("openai complete merges requestExtras into body", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchMock = vi.fn(async (_url: unknown, init: unknown) => {
      capturedBody = JSON.parse((init as { body: string }).body) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200 },
      )
    })
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
      requestExtras: { thinking: { type: "disabled" } },
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(capturedBody["thinking"]).toEqual({ type: "disabled" })
  })

  it("openai complete omits tools field when none provided", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    const call = fetchMock.mock.calls[0]
    const body = JSON.parse((call?.[1] as { body: string }).body) as Record<string, unknown>
    expect(body["tools"]).toBeUndefined()
  })

  // ── D23: usage parse for both adapters ──────────────────────

  it("anthropic complete surfaces upstream usage as LLMUsage (inputTokens + outputTokens + totalTokens)", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "hi" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    })
  })

  it("anthropic complete leaves usage undefined when upstream omits it", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "hi" }],
            stop_reason: "end_turn",
          }),
          { status: 200 },
        ),
    )
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result.usage).toBeUndefined()
  })

  it("openai-compatible complete surfaces upstream usage as LLMUsage (prompt + completion + total)", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result.usage).toEqual({
      inputTokens: 200,
      outputTokens: 80,
      totalTokens: 280,
    })
  })

  it("openai-compatible complete leaves usage undefined when upstream omits it", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200 },
        ),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result.usage).toBeUndefined()
  })

  // ── G1: 5xx / 超时有限重试 + 结构化错误 ──────────────────────

  it("anthropic retries a transient 5xx and then parses the success response", async () => {
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "overloaded" }), { status: 503 })
      }
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
        { status: 200 },
      )
    })
    const adapter = makeAnthropicAdapter({
      apiKey: "k",
      fetch: fetchMock as unknown as typeof fetch,
      maxRetries: 1,
      retryDelayMs: 0,
    })
    const result = await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(result.content).toBe("ok")
    expect(calls).toBe(2)
  })

  it("openai-compatible returns a structured error after retries are exhausted", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
      maxRetries: 1,
      retryDelayMs: 0,
    })
    const err = await Effect.runPromise(
      Effect.flip(adapter.complete([{ role: "user", content: "hi" }])),
    )
    expect(err).toBeInstanceOf(LLMRequestError)
    if (err instanceof LLMRequestError) {
      expect(err.code).toBe("provider_5xx")
      expect(err.status).toBe(503)
      expect(err.attempts).toBe(2)
    }
  })

  it("openai-compatible does not retry a 4xx response", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ error: "bad" }), { status: 400 }),
    )
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "k",
      baseUrl: "https://api.example.com",
      fetch: fetchMock as unknown as typeof fetch,
      maxRetries: 2,
      retryDelayMs: 0,
    })
    const err = await Effect.runPromise(
      Effect.flip(adapter.complete([{ role: "user", content: "hi" }])),
    )
    expect(err).toBeInstanceOf(LLMRequestError)
    if (err instanceof LLMRequestError) {
      expect(err.code).toBe("provider_4xx")
      expect(err.attempts).toBe(1)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
