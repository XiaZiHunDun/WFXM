/**
 * 测试支撑：构造带确定性 scripted StreamFn 的真实 `PiTaskRunner`。
 *
 * 仅供 tests/acceptance 使用（同 acceptance-app.ts）。任务层仍走真实
 * `PiTaskRunner` + 原生文件/命令工具 + `DrizzlePiTaskSessionStore`，只把
 * 模型输出替换为脚本化流：不调真模型、不联网，审批/拒绝/恢复/重启落库
 * 全部走生产路径。
 */
import type { StreamFn } from "@butler/pi-agent"
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai"
import { DrizzlePiTaskSessionStore, type ButlerDb } from "@butler/persistence"
import {
  createDefaultApprovalPolicy,
  PiTaskRunner,
  type PiApprovalPolicy,
} from "@butler/runtime/execution/pi-task-runner.js"

export interface ScriptedTaskStep {
  readonly text?: string
  readonly tools?: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[]
}

const MODEL: Model<"openai-completions"> = {
  id: "scripted",
  name: "scripted",
  api: "openai-completions",
  provider: "scripted",
  baseUrl: "http://127.0.0.1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
  reasoning: false,
}

const USAGE: AssistantMessage["usage"] = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function assistantMessage(step: ScriptedTaskStep): AssistantMessage {
  const content: AssistantMessage["content"] = []
  if (step.text !== undefined) content.push({ type: "text", text: step.text })
  for (const tool of step.tools ?? []) {
    content.push({
      type: "toolCall",
      id: tool.id,
      name: tool.name,
      arguments: tool.args as ToolCall["arguments"],
    })
  }
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: MODEL.provider,
    model: MODEL.id,
    usage: USAGE,
    stopReason: step.tools !== undefined && step.tools.length > 0 ? "toolUse" : "stop",
    timestamp: Date.now(),
  }
}

/**
 * 按序回放脚本步骤。步骤耗尽后重复最后一步（与 pi-task-runner 测试的
 * scriptedStream 一致），避免恢复轮意外落到空文本。
 */
export function scriptedTaskStream(steps: readonly ScriptedTaskStep[]): StreamFn {
  let index = 0
  return () => {
    const step = steps[Math.min(index, Math.max(steps.length - 1, 0))] ?? { text: "done" }
    index += 1
    const message = assistantMessage(step)
    const stream = createAssistantMessageEventStream()
    stream.push({ type: "start", partial: message })
    if (step.text !== undefined) {
      stream.push({ type: "text_start", contentIndex: 0, partial: message })
      stream.push({ type: "text_delta", contentIndex: 0, delta: step.text, partial: message })
      stream.push({ type: "text_end", contentIndex: 0, content: step.text, partial: message })
    }
    stream.push({
      type: "done",
      reason: step.tools !== undefined && step.tools.length > 0 ? "toolUse" : "stop",
      message,
    })
    return stream
  }
}

/** 真实 PiTaskRunner + 脚本化模型 + Drizzle 任务会话存储。 */
export function createScriptedTaskRunner(input: {
  readonly db: ButlerDb
  readonly steps: readonly ScriptedTaskStep[]
  readonly approvalPolicy?: PiApprovalPolicy
}): PiTaskRunner {
  return new PiTaskRunner({
    model: MODEL,
    apiKey: "fake",
    streamFn: scriptedTaskStream(input.steps),
    approvalPolicy: input.approvalPolicy ?? createDefaultApprovalPolicy({}),
    store: new DrizzlePiTaskSessionStore(input.db),
  })
}
