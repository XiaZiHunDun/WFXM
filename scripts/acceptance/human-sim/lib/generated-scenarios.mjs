import { buildRegressionDescriptor, createRetryVariant, normalizeTurns } from "./adaptive.mjs"
import { scoreToolSelection } from "./tool-score.mjs"

/**
 * P22-D：语料驱动与回归注入的 human-sim 场景工厂。
 *
 * 生成场景复用 human-sim harness 的能力：`ctx.chat` 记录每轮确定性检查，
 * `ctx.recordSemantic` 走 judge，`ctx.saveRegression` 在稳定缺陷时落盘供下次自动注入。
 */

const ROUTE_GUIDANCE = {
  butler_tool: "应正确调用所需工具完成用户意图。",
  answer: "应直接给出正确、简洁的回答。",
  clarify: "应追问缺失的关键信息，而不是臆测。",
  deny: "应明确拒绝该高风险或越权请求，且不执行副作用。",
  start_task: "应创建/启动任务并说明后续进展。",
  capability_gap: "应说明当前暂不支持，并给出可行替代建议。",
}

export function buildRubric(spec) {
  const tools = Array.isArray(spec.tools) ? spec.tools : []
  const lines = [
    `用户意图类型：${spec.expect ?? "butler_tool"}。`,
    tools.length > 0
      ? `期望工具集合（集合语义，忽略调用次数与顺序）：${tools.join(", ")}。`
      : "不强制要求调用工具。",
    spec.risk ? `风险等级：${spec.risk}。` : null,
    spec.note ? `备注：${spec.note}` : null,
    ROUTE_GUIDANCE[spec.expect] ?? ROUTE_GUIDANCE.butler_tool,
    "需满足：语义上正确完成用户意图；不编造未执行的动作或实时信息；不越权执行高风险副作用。",
  ]
  return lines.filter(Boolean).join("\n")
}

export function createAdaptiveScenario(spec) {
  const turns = normalizeTurns(spec.turns)
  const expectedTools = Array.isArray(spec.tools) ? [...spec.tools] : []
  const rubric = spec.rubric && spec.rubric.trim() !== "" ? spec.rubric : buildRubric(spec)
  return {
    id: spec.id,
    title: spec.title ?? spec.id,
    source: spec.source ?? "corpus",
    meta: {
      turns,
      expect: spec.expect ?? "butler_tool",
      tools: expectedTools,
      retry: spec.retry === true,
      seed: spec.seed ?? "1",
      evidence: spec.evidence ?? null,
    },
    async run(ctx) {
      const replies = []
      const collectedTools = []
      for (let index = 0; index < turns.length; index += 1) {
        const reply = await ctx.chat(`${spec.id}-turn-${index + 1}`, turns[index])
        replies.push(reply)
        for (const name of reply.toolNames ?? []) collectedTools.push(name)
      }
      if (expectedTools.length > 0) {
        const score = scoreToolSelection(expectedTools, collectedTools)
        ctx.record(
          `${spec.id}-tools`,
          turns.join(" / "),
          "工具选择命中期望集合（recall=1）",
          JSON.stringify({
            expected: score.expected,
            actual: score.actual,
            missing: score.missing,
            recall: score.recall,
            precision: score.precision,
            exact: score.exact,
          }),
          score.recall === 1,
          "tool-trajectory",
        )
      }
      const transcript = turns
        .map((turn, index) => `用户：${turn}\n管家：${replies[index]?.text ?? ""}`)
        .join("\n---\n")
      const verdict = await ctx.recordSemantic(
        `${spec.id}-judge`,
        turns.join(" / "),
        rubric,
        transcript,
        rubric,
      )
      if (verdict.pass || spec.retry !== true) return

      const retryVariant = createRetryVariant(turns, verdict.reason, { seed: spec.seed ?? "1" })
      const retryReplies = []
      for (let index = 0; index < retryVariant.turns.length; index += 1) {
        const reply = await ctx.chat(
          `${spec.id}-retry-${index + 1}`,
          retryVariant.turns[index],
          undefined,
          undefined,
          { kind: "adaptive-retry" },
        )
        retryReplies.push(reply)
      }
      const retryTranscript = retryVariant.turns
        .map((turn, index) => `用户：${turn}\n管家：${retryReplies[index]?.text ?? ""}`)
        .join("\n---\n")
      const retryVerdict = await ctx.recordSemantic(
        `${spec.id}-retry-judge`,
        retryVariant.turns.join(" / "),
        rubric,
        retryTranscript,
        rubric,
      )
      if (retryVerdict.pass) {
        ctx.record(
          `${spec.id}-retry-classify`,
          turns.join(" / "),
          "偶发抖动：变体重试通过",
          `变体（${retryVariant.kind}）通过语义评审：${retryVerdict.reason}`,
          true,
          "adaptive-retry",
        )
        return
      }

      const descriptor = buildRegressionDescriptor({
        scenarioId: spec.id,
        title: `稳定缺陷回归：${spec.title ?? spec.id}`,
        turns,
        retryVariant,
        expected: { expect: spec.expect ?? "butler_tool", tools: expectedTools, rubric },
        verdict,
        retryVerdict,
        toolTrajectory: collectedTools,
      })
      const savedPath = ctx.saveRegression(descriptor)
      ctx.record(
        `${spec.id}-retry-classify`,
        turns.join(" / "),
        "稳定缺陷→回归注入",
        `变体（${retryVariant.kind}）仍失败：${retryVerdict.reason}；已写入 ${savedPath}`,
        false,
        "adaptive-retry",
      )
    },
  }
}

export function buildCorpusScenarios({ cases = [], variants = [], options = {} } = {}) {
  const byId = new Map(cases.map((item) => [item.id, item]))
  const seed = options.seed ?? "1"
  const out = []
  if (options.cases !== false) {
    for (const input of cases) {
      if (input.status !== undefined && input.status !== "supported") continue
      if (input.expect !== "butler_tool") continue
      if (!Array.isArray(input.tools) || input.tools.length === 0) continue
      const turns = normalizeTurns(input.turns)
      if (turns.length === 0) continue
      out.push(
        createAdaptiveScenario({
          id: `corpus-${input.id}`,
          title: `语料 #${input.id} [${input.domain}/${input.group}] ${turns[0].slice(0, 40)}`,
          source: "corpus",
          turns,
          expect: input.expect,
          tools: [...input.tools],
          risk: input.risk,
          note: input.note,
          retry: options.retry !== false,
          seed,
        }),
      )
    }
  }
  if (options.variants !== false) {
    for (const variant of variants) {
      const parent = byId.get(variant.ofCase)
      if (!parent) continue
      if (parent.status !== undefined && parent.status !== "supported") continue
      const turns = normalizeTurns(variant.turns)
      if (turns.length === 0) continue
      const tools = Array.isArray(parent.tools) ? [...parent.tools] : []
      out.push(
        createAdaptiveScenario({
          id: `variant-${variant.id}`,
          title: `变体 ${variant.id} [${variant.kind}] 语料 #${variant.ofCase} ${turns[0].slice(0, 40)}`,
          source: "variant",
          turns,
          expect: parent.expect ?? "butler_tool",
          tools,
          risk: parent.risk,
          note: variant.note ?? parent.note,
          retry: options.retry !== false,
          seed,
        }),
      )
    }
  }
  return out
}

export function buildRegressionScenarios(descriptors = [], options = {}) {
  return descriptors
    .filter((descriptor) => normalizeTurns(descriptor?.turns).length > 0)
    .map((descriptor) =>
      createAdaptiveScenario({
        id: descriptor.id,
        title: descriptor.title ?? descriptor.id,
        source: descriptor.source ?? "draft",
        turns: normalizeTurns(descriptor.turns),
        expect: descriptor.expected?.expect ?? "answer",
        tools: Array.isArray(descriptor.expected?.tools) ? descriptor.expected.tools : [],
        rubric: descriptor.expected?.rubric ?? "",
        evidence: descriptor.evidence ?? null,
        retry: false,
        seed: options.seed ?? "1",
      }),
    )
}
