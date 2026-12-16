import { describe, expect, it, vi } from "vitest"
import {
  pickExecLLM,
  pickLLMForRole,
  pickPlanLLM,
  execModelTrace,
  resolveLLMModel,
  pickIntakeLLM,
  planModelSupportsImages,
} from "./model-router.js"
import type * as OpenAICompatible from "./llm/openai-compatible.js"

vi.mock("./llm/openai-compatible.js", async (importOriginal) => {
  const actual = await importOriginal<typeof OpenAICompatible>()
  return { ...actual, makeOpenAICompatibleAdapter: vi.fn(actual.makeOpenAICompatibleAdapter) }
})
import { makeOpenAICompatibleAdapter } from "./llm/openai-compatible.js"

const emptyEnv: NodeJS.ProcessEnv = {}

/** 配置投影：任意 OpenAI/Anthropic 兼容网关 + 模型能力声明。 */
function runtimeEnv(overrides: Record<string, unknown> = {}): NodeJS.ProcessEnv {
  return {
    BUTLER_V5_MODEL_CONFIG: JSON.stringify({
      providers: {
        "company-gw": {
          api: "openai",
          baseUrl: "https://gw.example.com/v1",
          apiKey: "gw-1",
          models: [
            { id: "company-large", input: ["text"] },
            { id: "company-vl", input: ["text", "image"] },
          ],
        },
      },
      roles: { plan: { provider: "company-gw", model: "company-large" } },
      planVisionInput: "auto",
      ...overrides,
    }),
  }
}

describe("config-driven providers", () => {
  it("resolves a custom OpenAI-compatible gateway without any vendor key", () => {
    const env = runtimeEnv()
    expect(resolveLLMModel(env, "plan")).toEqual({
      provider: "company-gw",
      model: "company-large",
    })
    pickPlanLLM(env)
    expect(makeOpenAICompatibleAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "gw-1",
        baseUrl: "https://gw.example.com",
        model: "company-large",
      }),
    )
  })

  it("reads image capability from models[].input instead of guessing names", () => {
    const textOnly = runtimeEnv()
    expect(planModelSupportsImages(textOnly)).toBe(false)

    const vision = runtimeEnv({
      roles: { plan: { provider: "company-gw", model: "company-vl" } },
    })
    expect(planModelSupportsImages(vision)).toBe(true)
  })

  it("lets an explicit planVisionInput=on override an unknown model", () => {
    const env = runtimeEnv({ planVisionInput: "on" })
    expect(planModelSupportsImages(env)).toBe(true)
  })
})

describe("provider 的 chat 路径", () => {
  function providerEnv(provider: string, model: string): NodeJS.ProcessEnv {
    return {
      BUTLER_V5_MODEL_CONFIG: JSON.stringify({
        providers: {
          [provider]: { api: "openai", apiKey: "sk-x", models: [{ id: model, input: ["text"] }] },
        },
        roles: { plan: { provider, model } },
        planVisionInput: "auto",
      }),
    }
  }

  async function requestUrl(env: NodeJS.ProcessEnv): Promise<string> {
    const urls: string[] = []
    vi.stubGlobal("fetch", async (input: unknown) => {
      urls.push(String(input))
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    })
    try {
      const adapter = pickPlanLLM(env)
      if (adapter === undefined) throw new Error("adapter 未构造")
      const { Effect } = await import("effect")
      await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
      return urls[0] ?? ""
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it("Gemini 的 chat 请求落在 /v1beta/openai 下", async () => {
    expect(await requestUrl(providerEnv("google", "gemini-2.5-flash"))).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    )
  })

  it("智谱的 chat 请求落在 /api/paas/v4 下", async () => {
    expect(await requestUrl(providerEnv("zhipu", "glm-4-plus"))).toBe(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    )
  })

  it("常规 provider 仍用 /v1/chat/completions", async () => {
    expect(await requestUrl(providerEnv("deepseek", "deepseek-flash"))).toBe(
      "https://api.deepseek.com/v1/chat/completions",
    )
  })
})

describe("model-router", () => {
  describe("planModelSupportsImages", () => {
    it("accepts MiniMax plan models", () => {
      expect(
        planModelSupportsImages({
          MINIMAX_API_KEY: "sk-mm",
          BUTLER_V5_MODEL_PLAN: "MiniMax-M3",
        }),
      ).toBe(true)
    })

    it("accepts claude plan models", () => {
      expect(
        planModelSupportsImages({
          ANTHROPIC_API_KEY: "sk-anthropic",
          ANTHROPIC_MODEL: "claude-sonnet-4-20250514",
        }),
      ).toBe(true)
    })

    it("accepts deepseek-flash but rejects deepseek text-only models", () => {
      expect(
        planModelSupportsImages({
          DEEPSEEK_API_KEY: "sk-ds",
          BUTLER_V5_MODEL_PLAN: "deepseek-flash",
        }),
      ).toBe(true)
      for (const model of ["deepseek-v4-pro", "deepseek-chat", "deepseek-reasoner"]) {
        expect(
          planModelSupportsImages({
            DEEPSEEK_API_KEY: "sk-ds",
            BUTLER_V5_MODEL_PLAN: model,
          }),
        ).toBe(false)
      }
    })

    it("honors the explicit BUTLER_V5_PLAN_VISION_INPUT override", () => {
      const base = { DEEPSEEK_API_KEY: "sk-ds", BUTLER_V5_MODEL_PLAN: "deepseek-v4-pro" }
      expect(planModelSupportsImages({ ...base, BUTLER_V5_PLAN_VISION_INPUT: "on" })).toBe(true)
      expect(
        planModelSupportsImages({
          DEEPSEEK_API_KEY: "sk-ds",
          BUTLER_V5_MODEL_PLAN: "deepseek-flash",
          BUTLER_V5_PLAN_VISION_INPUT: "off",
        }),
      ).toBe(false)
    })

    it("returns false when no plan model is configured", () => {
      expect(planModelSupportsImages({})).toBe(false)
    })
  })

  it("pickPlanLLM prefers DeepSeek when configured", () => {
    const adapter = pickPlanLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_MODEL: "deepseek-chat",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    expect(typeof adapter?.complete).toBe("function")
  })

  it("pickExecLLM prefers MiniMax when configured", () => {
    const adapter = pickExecLLM({
      MINIMAX_API_KEY: "sk-mm",
      BUTLER_V5_MODEL_EXEC: "MiniMax-M3",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
  })

  it("MiniMax MINIMAX_BASE_URL with /v1 does not double-path in openai-compatible", async () => {
    let requestedUrl = ""
    const fetchMock: typeof fetch = async (input) => {
      requestedUrl = String(input)
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    const { makeOpenAICompatibleAdapter } = await import("./llm/openai-compatible.js")
    const adapter = makeOpenAICompatibleAdapter({
      apiKey: "sk-mm",
      baseUrl: "https://api.minimax.io",
      model: "MiniMax-M3",
      fetch: fetchMock,
    })
    const { Effect } = await import("effect")
    await Effect.runPromise(adapter.complete([{ role: "user", content: "hi" }]))
    expect(requestedUrl).toBe("https://api.minimax.io/v1/chat/completions")
  })

  it("pickExecLLM falls back to plan when MiniMax missing", () => {
    const adapter = pickExecLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
  })

  it("execModelTrace reports MiniMax or plan fallback", () => {
    expect(
      execModelTrace({
        MINIMAX_API_KEY: "sk-mm",
        BUTLER_V5_MODEL_EXEC: "MiniMax-M3",
        ...emptyEnv,
      }),
    ).toBe("exec:MiniMax-M3")
    expect(
      execModelTrace({
        DEEPSEEK_API_KEY: "sk-ds",
        ...emptyEnv,
      }),
    ).toBe("exec:deepseek-flash")
  })

  it("pickLLMForRole routes by role", () => {
    const env = {
      DEEPSEEK_API_KEY: "sk-ds",
      MINIMAX_API_KEY: "sk-mm",
      ...emptyEnv,
    }
    expect(pickLLMForRole(env, "plan")).toBeDefined()
    expect(pickLLMForRole(env, "exec")).toBeDefined()
    expect(pickLLMForRole(env, "intake")).toBeDefined()
  })

  it("pickPlanLLM routes MiniMax deepseek-flash when plan provider is explicit", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    const adapter = pickPlanLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      MINIMAX_API_KEY: "sk-mm",
      BUTLER_V5_MODEL_PLAN: "deepseek-flash",
      BUTLER_V5_MODEL_PLAN_PROVIDER: "minimax",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    const lastCall = mock.mock.calls.at(-1)?.[0]
    expect(lastCall?.baseUrl).toContain("minimax")
    expect(lastCall?.model).toBe("deepseek-flash")
  })

  it("pickExecLLM routes MiniMax deepseek-flash when exec provider is explicit", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    const adapter = pickExecLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      MINIMAX_API_KEY: "sk-mm",
      BUTLER_V5_MODEL_EXEC: "deepseek-flash",
      BUTLER_V5_MODEL_EXEC_PROVIDER: "minimax",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    const lastCall = mock.mock.calls.at(-1)?.[0]
    expect(lastCall?.baseUrl).toContain("minimax")
    expect(lastCall?.model).toBe("deepseek-flash")
  })

  it("pickExecLLM routes deepseek model names to DeepSeek provider (fix 400)", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    const adapter = pickExecLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      MINIMAX_API_KEY: "sk-mm",
      BUTLER_V5_MODEL_EXEC: "deepseek-chat",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    const lastCall = mock.mock.calls.at(-1)?.[0]
    expect(lastCall?.baseUrl).toContain("deepseek.com")
    expect(lastCall?.model).toBe("deepseek-chat")
  })

  it("pickExecLLM keeps MiniMax for non-deepseek exec model", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    const adapter = pickExecLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      MINIMAX_API_KEY: "sk-mm",
      BUTLER_V5_MODEL_EXEC: "MiniMax-M3",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    const lastCall = mock.mock.calls.at(-1)?.[0]
    expect(lastCall?.baseUrl).toContain("minimax")
  })

  it("execModelTrace reports deepseek when exec model is deepseek + deepseek key", () => {
    expect(
      execModelTrace({
        DEEPSEEK_API_KEY: "sk-ds",
        BUTLER_V5_MODEL_EXEC: "deepseek-chat",
        ...emptyEnv,
      }),
    ).toBe("exec:deepseek-chat")
  })

  it("resolveLLMModel exposes the Model Port resolution (single source of truth)", () => {
    const model = resolveLLMModel(
      { DEEPSEEK_API_KEY: "sk-ds", BUTLER_V5_MODEL_PLAN: "deepseek-v4-x", ...emptyEnv },
      "plan",
    )
    expect(model).toEqual({ provider: "deepseek", model: "deepseek-v4-x" })
    expect(resolveLLMModel(emptyEnv, "plan")).toBeUndefined()
  })

  it("pickIntakeLLM routes deepseek via DeepSeek provider (openai-compatible baseUrl)", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    const adapter = pickIntakeLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      ANTHROPIC_API_KEY: "sk-ant",
      ...emptyEnv,
    })
    expect(adapter).toBeDefined()
    const lastCall = mock.mock.calls.at(-1)?.[0]
    expect(lastCall?.baseUrl).toContain("deepseek.com")
  })

  // D82 T3: DEEPSEEK_BASE_URL escape hatch. Without it a self-hosted relay,
  // a regional endpoint, or a compliance gateway is unreachable without
  // patching source — the endpoint was baked in. Mirrors ANTHROPIC_BASE_URL.
  it("pickPlanLLM honors DEEPSEEK_BASE_URL", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    pickPlanLLM({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://relay.internal/v1",
      ...emptyEnv,
    })
    expect(mock.mock.calls.at(-1)?.[0]?.baseUrl).toBe("https://relay.internal")
  })

  it("pickPlanLLM defaults DEEPSEEK_BASE_URL to api.deepseek.com when unset", () => {
    const mock = vi.mocked(makeOpenAICompatibleAdapter)
    mock.mockClear()
    pickPlanLLM({ DEEPSEEK_API_KEY: "sk-ds", ...emptyEnv })
    expect(mock.mock.calls.at(-1)?.[0]?.baseUrl).toBe("https://api.deepseek.com")
  })
})
