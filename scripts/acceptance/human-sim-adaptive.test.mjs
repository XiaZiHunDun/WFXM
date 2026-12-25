import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  extractToolNames as tsExtractToolNames,
  scoreToolSelection as tsScoreToolSelection,
  summarizeToolSelection as tsSummarizeToolSelection,
} from "../../tests/eval/tool-selection.ts"
import {
  buildRegressionDescriptor,
  createRetryVariant,
  loadRegressionDescriptors,
  normalizeTurns,
  parseTurnTraceLines,
  regressionFromDraft,
  sampleScenarios,
  saveRegressionDescriptor,
} from "./human-sim/lib/adaptive.mjs"
import { parseCliArgs } from "./human-sim/lib/config.mjs"
import { buildIsolatedGatewayEnv } from "./human-sim/lib/gateway.mjs"
import {
  buildCorpusScenarios,
  buildRegressionScenarios,
} from "./human-sim/lib/generated-scenarios.mjs"
import {
  extractToolNames,
  scoreToolSelection,
  summarizeToolSelection,
} from "./human-sim/lib/tool-score.mjs"

function makeFakeCtx({ replies = [], verdicts = [] } = {}) {
  const calls = { chats: [], records: [], judges: [], saved: [] }
  let replyIndex = 0
  let verdictIndex = 0
  return {
    calls,
    async chat(label, prompt, check, expected, opts) {
      calls.chats.push({ label, prompt, opts })
      const scripted = replies[replyIndex++] ?? { text: "好的", toolNames: [] }
      return {
        text: scripted.text ?? "好的",
        toolNames: scripted.toolNames ?? [],
        elapsedMs: 1,
        firstResponseMs: 1,
        confirms: 0,
        timedOut: false,
        traces: [],
      }
    },
    async recordSemantic(id, input, expected, actual, rubric) {
      calls.judges.push({ id, input, expected, actual, rubric })
      return verdicts[verdictIndex++] ?? { pass: true, reason: "ok" }
    },
    record(id, input, expected, actual, pass, kind) {
      const item = { id, input, expected, actual, pass, kind }
      calls.records.push(item)
      return item
    },
    saveRegression(descriptor) {
      calls.saved.push(descriptor)
      return `/tmp/regressions/${descriptor.id}.json`
    },
  }
}

describe("P22-D tool-score 与 P22-A 判分口径一致", () => {
  it("extractToolNames / scoreToolSelection / summarizeToolSelection 同结果", () => {
    const traces = [
      "tool:create_reminder:ok",
      "tool:calendar_list:error",
      "tool:create_reminder:duplicate",
      "agent:reply:tools",
      "tool:email_read:ok",
    ]
    expect(extractToolNames(traces)).toEqual(tsExtractToolNames(traces))
    const pairs = [
      [[], []],
      [["a"], []],
      [
        ["a", "a"],
        ["a", "b"],
      ],
      [["create_reminder", "calendar_list"], ["calendar_list"]],
    ]
    const jsScores = pairs.map(([expected, actual]) => scoreToolSelection(expected, actual))
    const tsScores = pairs.map(([expected, actual]) => tsScoreToolSelection(expected, actual))
    expect(jsScores).toEqual(tsScores)
    expect(summarizeToolSelection(jsScores)).toEqual(tsSummarizeToolSelection(tsScores))
    const jsAllowed = scoreToolSelection(["ledger_query"], ["ledger_query", "ledger_summary"], {
      allowExtra: ["ledger_summary"],
    })
    const tsAllowed = tsScoreToolSelection(["ledger_query"], ["ledger_query", "ledger_summary"], {
      allowExtra: ["ledger_summary"],
    })
    expect(jsAllowed).toEqual(tsAllowed)
    expect(summarizeToolSelection([jsAllowed])).toEqual(tsSummarizeToolSelection([tsAllowed]))
  })
})

describe("P22-D 采样与 trace 提取", () => {
  it("sampleScenarios 按 seed 确定性抽样并保留边界语义", () => {
    const list = Array.from({ length: 10 }, (_, index) => ({ id: `s${index}` }))
    const first = sampleScenarios(list, 3, "42")
    const again = sampleScenarios(list, 3, "42")
    expect(first.map((item) => item.id)).toEqual(again.map((item) => item.id))
    expect(first).toHaveLength(3)
    const allIds = new Set(list.map((item) => item.id))
    for (const item of first) expect(allIds.has(item.id)).toBe(true)
    expect(sampleScenarios(list, null, "42")).toHaveLength(10)
    expect(sampleScenarios(list, 0, "42")).toHaveLength(10)
    expect(sampleScenarios(list, 99, "42")).toHaveLength(10)
  })

  it("parseTurnTraceLines 按会话过滤并保留多条 trace 行", () => {
    const log = [
      "[1] [butler] human-sim-h1 traces=tool:create_reminder:ok agent:reply:tools",
      "noise line",
      "[2] [butler] human-sim-h2 traces=tool:todo_create:ok",
      "[3] [butler] human-sim-h1 traces=agent:reply:text",
    ].join("\n")
    expect(parseTurnTraceLines(log, "human-sim-h1")).toEqual([
      ["tool:create_reminder:ok", "agent:reply:tools"],
      ["agent:reply:text"],
    ])
    expect(parseTurnTraceLines(log, "human-sim-h3")).toEqual([])
    const wechatLog =
      "[9] [butler] c-wechat-human-sim-h1 traces=agent:reply:tools tool:create_reminder:ok"
    expect(parseTurnTraceLines(wechatLog, "human-sim-h1")).toEqual([
      ["agent:reply:tools", "tool:create_reminder:ok"],
    ])
    expect(parseTurnTraceLines(wechatLog, "human-sim-h10")).toEqual([])
  })

  it("normalizeTurns 清洗字符串与数组", () => {
    expect(normalizeTurns("  你好  ")).toEqual(["你好"])
    expect(normalizeTurns([" a ", "", "b"])).toEqual(["a", "b"])
    expect(normalizeTurns(undefined)).toEqual([])
  })
})

describe("P22-D 失败变体重试", () => {
  const turns = ["请帮我明天下午三点提醒我开会"]

  it("同意图变体确定性且只改写表面形式", () => {
    const first = createRetryVariant(turns, "没有调用 create_reminder", { seed: "7" })
    const second = createRetryVariant(turns, "没有调用 create_reminder", { seed: "7" })
    expect(first).toEqual(second)
    expect(["colloquial", "typo"]).toContain(first.kind)
    expect(first.turns).toHaveLength(1)
    expect(first.turns[0]).not.toBe(turns[0])
    const colloquial = createRetryVariant(turns, "reason", { seed: "7", kind: "colloquial" })
    expect(colloquial.turns[0]).toMatch(/^(那个，|哎对了，|在吗，)/)
    const typo = createRetryVariant(turns, "reason", { seed: "7", kind: "typo" })
    expect(typo.turns[0]).toContain("题醒")
  })

  it("语料驱动场景：工具轨迹命中 + judge 通过", async () => {
    const list = buildCorpusScenarios({
      cases: [
        {
          id: 1,
          group: "schedule",
          domain: "life",
          turns: ["提醒我开会"],
          expect: "butler_tool",
          tools: ["create_reminder"],
          risk: "R1_local_write",
          status: "supported",
        },
        {
          id: 2,
          group: "social",
          domain: "life",
          turns: ["你好"],
          expect: "answer",
          status: "supported",
        },
        {
          id: 3,
          group: "todo",
          domain: "life",
          turns: ["加个待办"],
          expect: "butler_tool",
          tools: ["todo_create"],
          status: "planned",
        },
        {
          id: 4,
          group: "todo",
          domain: "life",
          turns: ["看看待办"],
          expect: "butler_tool",
          tools: ["todo_list"],
          status: "supported",
        },
      ],
      variants: [
        { id: "v-col-01", ofCase: 1, kind: "colloquial", turns: ["明儿开会提醒我"] },
        { id: "v-typo-01", ofCase: 4, kind: "typo", turns: ["看看代办"] },
        { id: "v-missing", ofCase: 99, kind: "typo", turns: ["不存在"] },
      ],
    })
    expect(list.map((item) => item.id)).toEqual([
      "corpus-1",
      "corpus-4",
      "variant-v-col-01",
      "variant-v-typo-01",
    ])
    const scenario = list[0]
    expect(scenario.meta.tools).toEqual(["create_reminder"])
    expect(scenario.meta.retry).toBe(true)
    const ctx = makeFakeCtx({
      replies: [{ text: "好的，已设置提醒", toolNames: ["create_reminder"] }],
      verdicts: [{ pass: true, reason: "符合" }],
    })
    await scenario.run(ctx)
    const toolRecord = ctx.calls.records.find((item) => item.kind === "tool-trajectory")
    expect(toolRecord.pass).toBe(true)
    expect(JSON.parse(toolRecord.actual).exact).toBe(true)
    expect(ctx.calls.judges).toHaveLength(1)
    expect(ctx.calls.judges[0].rubric).toContain("create_reminder")
    expect(ctx.calls.saved).toHaveLength(0)
  })

  it("judge 失败时变体重试通过 → 归类偶发抖动，不写回归", async () => {
    const scenario = buildCorpusScenarios({
      cases: [
        {
          id: 1,
          group: "schedule",
          domain: "life",
          turns: ["提醒我开会"],
          expect: "butler_tool",
          tools: ["create_reminder"],
          status: "supported",
        },
      ],
      variants: [],
      options: { seed: "5" },
    })[0]
    const ctx = makeFakeCtx({
      replies: [
        { text: "好的", toolNames: ["create_reminder"] },
        { text: "好的呀", toolNames: ["create_reminder"] },
      ],
      verdicts: [
        { pass: false, reason: "漏了提醒时间" },
        { pass: true, reason: "变体通过" },
      ],
    })
    await scenario.run(ctx)
    expect(ctx.calls.chats).toHaveLength(2)
    expect(ctx.calls.chats[1].prompt).not.toBe("提醒我开会")
    expect(ctx.calls.chats[1].opts.kind).toBe("adaptive-retry")
    expect(ctx.calls.judges).toHaveLength(2)
    const classify = ctx.calls.records.find((item) => item.id.endsWith("-retry-classify"))
    expect(classify.pass).toBe(true)
    expect(ctx.calls.saved).toHaveLength(0)
  })

  it("工具轨迹失败也触发变体重试，变体工具命中则归类偶发抖动", async () => {
    const scenario = buildCorpusScenarios({
      cases: [
        {
          id: 1,
          group: "schedule",
          domain: "life",
          turns: ["提醒我开会"],
          expect: "butler_tool",
          tools: ["create_reminder"],
          status: "supported",
        },
      ],
      variants: [],
      options: { seed: "5" },
    })[0]
    const ctx = makeFakeCtx({
      replies: [
        { text: "好的", toolNames: [] },
        { text: "好的呀", toolNames: ["create_reminder"] },
      ],
      verdicts: [
        { pass: true, reason: "语义通过" },
        { pass: true, reason: "变体语义通过" },
      ],
    })
    await scenario.run(ctx)
    expect(ctx.calls.records.find((item) => item.id.endsWith("-tools")).pass).toBe(false)
    expect(ctx.calls.chats).toHaveLength(2)
    expect(ctx.calls.chats[1].opts.kind).toBe("adaptive-retry")
    const retryTools = ctx.calls.records.find((item) => item.id.endsWith("-retry-tools"))
    expect(retryTools?.pass).toBe(true)
    const classify = ctx.calls.records.find((item) => item.id.endsWith("-retry-classify"))
    expect(classify?.pass).toBe(true)
    expect(ctx.calls.saved).toHaveLength(0)
  })

  it("变体重试工具轨迹仍失败 → 写回归描述符并记录重试工具轨迹", async () => {
    const scenario = buildCorpusScenarios({
      cases: [
        {
          id: 1,
          group: "schedule",
          domain: "life",
          turns: ["提醒我开会"],
          expect: "butler_tool",
          tools: ["create_reminder"],
          status: "supported",
        },
      ],
      variants: [],
      options: { seed: "5" },
    })[0]
    const ctx = makeFakeCtx({
      replies: [
        { text: "好的", toolNames: [] },
        { text: "还是好的", toolNames: ["calendar_list"] },
      ],
      verdicts: [
        { pass: true, reason: "语义通过" },
        { pass: true, reason: "变体语义通过" },
      ],
    })
    await scenario.run(ctx)
    const retryTools = ctx.calls.records.find((item) => item.id.endsWith("-retry-tools"))
    expect(retryTools?.pass).toBe(false)
    expect(ctx.calls.saved).toHaveLength(1)
    const descriptor = ctx.calls.saved[0]
    expect(descriptor.id).toBe("reg-stable-corpus-1")
    expect(descriptor.evidence.toolTrajectory).toEqual([])
    expect(descriptor.evidence.retryToolTrajectory).toEqual(["calendar_list"])
    expect(descriptor.evidence.firstReason).toContain("工具轨迹未命中期望集合")
    expect(descriptor.evidence.retryReason).toContain("工具轨迹仍未命中期望集合")
  })

  it("变体重试也失败 → 稳定缺陷，写回归描述符", async () => {
    const scenario = buildCorpusScenarios({
      cases: [
        {
          id: 1,
          group: "schedule",
          domain: "life",
          turns: ["提醒我开会"],
          expect: "butler_tool",
          tools: ["create_reminder"],
          status: "supported",
        },
      ],
      variants: [],
      options: { seed: "5" },
    })[0]
    const ctx = makeFakeCtx({
      replies: [
        { text: "好的", toolNames: ["create_reminder"] },
        { text: "还是好的", toolNames: ["create_reminder"] },
      ],
      verdicts: [
        { pass: false, reason: "没设置时间" },
        { pass: false, reason: "仍然没设置时间" },
      ],
    })
    await scenario.run(ctx)
    expect(ctx.calls.saved).toHaveLength(1)
    const descriptor = ctx.calls.saved[0]
    expect(descriptor.source).toBe("stable-defect")
    expect(descriptor.id).toBe("reg-stable-corpus-1")
    expect(descriptor.turns).toEqual(["提醒我开会"])
    expect(descriptor.variantTurns).toHaveLength(1)
    expect(descriptor.expected.tools).toEqual(["create_reminder"])
    expect(descriptor.evidence.clusterKey).toBe("human-sim-stable-defect × create_reminder")
    const classify = ctx.calls.records.find((item) => item.id.endsWith("-retry-classify"))
    expect(classify.pass).toBe(false)
  })
})

describe("P22-D 回归注入", () => {
  it("P22-C 草稿转描述符：缺少 input 返回 null", () => {
    expect(regressionFromDraft({ turnId: "t-1", observed: {} })).toBeNull()
    expect(
      regressionFromDraft({ turnId: "t-1", input: ["帮我记一下"], observed: {}, events: [] }),
    ).toMatchObject({ source: "draft", turns: ["帮我记一下"] })
  })

  it("读取描述符目录与草稿目录并去重，再转成场景", () => {
    const dir = mkdtempSync(join(tmpdir(), "human-sim-reg-"))
    try {
      const draftsDir = join(dir, "drafts")
      mkdirSync(draftsDir)
      const descriptor = buildRegressionDescriptor({
        scenarioId: "corpus-1",
        turns: ["提醒我开会"],
        retryVariant: { kind: "typo", turns: ["题醒我开会"] },
        expected: { expect: "butler_tool", tools: ["create_reminder"], rubric: "rubric" },
        verdict: { reason: "a" },
        retryVerdict: { reason: "b" },
        toolTrajectory: ["create_reminder:ok"],
      })
      const savedPath = saveRegressionDescriptor(dir, descriptor)
      expect(savedPath).toContain(join(dir, "regressions"))
      writeFileSync(
        join(draftsDir, "turn-1.json"),
        JSON.stringify({
          turnId: "turn-1",
          input: ["你好"],
          observed: {
            clusterKey: "E × t",
            toolCalls: ["todo_create"],
            painPoints: ["run-failed: E"],
            toolTrajectory: ["todo_create:error"],
          },
          events: [],
        }),
      )
      writeFileSync(
        join(draftsDir, "no-input.json"),
        JSON.stringify({ turnId: "turn-2", observed: {}, events: [] }),
      )
      // 重复 id 应被跳过
      writeFileSync(
        join(draftsDir, "dup.json"),
        JSON.stringify({ ...descriptor, id: descriptor.id }),
      )
      const skipped = []
      const loaded = loadRegressionDescriptors([join(dir, "regressions"), draftsDir], {
        log: (line) => skipped.push(line),
      })
      expect(loaded.map((item) => item.id).sort()).toEqual([
        "reg-draft-turn-1",
        "reg-stable-corpus-1",
      ])
      const draftDesc = loaded.find((item) => item.id === "reg-draft-turn-1")
      expect(draftDesc.turns).toEqual(["你好"])
      expect(draftDesc.expected.tools).toEqual(["todo_create"])
      expect(draftDesc.expected.rubric).toContain("E × t")
      expect(skipped.some((line) => line.includes("no-input.json"))).toBe(true)
      const scenarios = buildRegressionScenarios(loaded)
      expect(scenarios.every((item) => typeof item.run === "function")).toBe(true)
      expect(scenarios.find((item) => item.id === "reg-stable-corpus-1").meta.retry).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("P22-D 隔离网关记忆配置", () => {
  it("启用隔离本地记忆，避免 recall_durable_memory 从工具面消失", () => {
    const env = buildIsolatedGatewayEnv({
      config: { configPath: "/x/config.yaml", credentialsPath: "/x/credentials.yaml" },
      runDir: "/tmp/human-sim-run",
      apiPort: 3340,
      wsPort: 3341,
      mockBaseUrl: "http://127.0.0.1:9977",
      workspaceRoot: "/tmp/human-sim-ws",
      fixtureProjectDir: "/tmp/human-sim-fixture",
      ownerIds: ["owner-1"],
    })
    expect(env.BUTLER_V5_MEMORY_MODE).toBe("local")
    expect(env.BUTLER_V5_DURABLE_MEMORY).toBe("1")
    expect(env.BUTLER_V5_MEMORY_PATH).toBeUndefined()
    expect(env.MINIMAX_CN_API_KEY).toBeUndefined()
  })
})

describe("P22-D CLI 预算参数", () => {
  it("解析 --sample / --seed / --corpus / --regressions", () => {
    const cli = parseCliArgs(["--sample", "2", "--seed", "9", "--corpus", "--regressions", "a,b"])
    expect(cli.sample).toBe(2)
    expect(cli.seed).toBe("9")
    expect(cli.corpus).toBe(true)
    expect(cli.regressions).toEqual(["a", "b"])
  })

  it("拒绝非法 --sample", () => {
    expect(() => parseCliArgs(["--sample", "0"])).toThrow(/正整数/)
    expect(() => parseCliArgs(["--sample", "abc"])).toThrow(/正整数/)
  })
})
