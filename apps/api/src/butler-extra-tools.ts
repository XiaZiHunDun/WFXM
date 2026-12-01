/**
 * M5 — channel-owned tools exposed to the butler agent.
 *
 * The butler layer owns conversation/rule routing, but WeChat still expects
 * the MCP surface and `send_wechat_file` that path A used to provide. Both are
 * injected per turn so the executor sees the owner id without global state.
 */
import type {
  ButlerExtraTool,
  ButlerTurnInput,
} from "@butler/runtime/butler/butler-runtime.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import { makeSendWechatFileTool } from "./send-wechat-file.js"
import { resolveWechatAllowedToolNames } from "./wechat-tool-allowlist.js"
import type { Wiring } from "./wiring.js"

function stringifyOutput(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output)
}

const SEND_FILE_SPEC: ButlerToolSpec = {
  name: "send_wechat_file",
  description:
    "把工作区里的文件或图片发回给当前微信用户。path 必须位于项目工作区内；caption 可选。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对项目工作区的文件路径" },
      caption: { type: "string", description: "可选说明文字" },
    },
    required: ["path"],
  },
}

/**
 * Builds the per-turn extra tool factory. Returns no tools when the
 * conversation is not bound to a project (nothing to read/send safely).
 */
export function createButlerExtraTools(args: {
  readonly wiring: Wiring
  readonly env: NodeJS.ProcessEnv
  readonly projects: Readonly<Record<string, string>>
}): (input: ButlerTurnInput) => readonly ButlerExtraTool[] {
  return (input) => {
    const projectId = input.projectId
    if (projectId === undefined) return []
    const bundle = args.wiring.mcp
    const tools: ButlerExtraTool[] = []

    if (bundle !== undefined && bundle.runtimeTools.length > 0) {
      const allowed = resolveWechatAllowedToolNames({
        projectId,
        env: args.env,
        mcpBundle: bundle,
      })
      const allowedSet = allowed === undefined ? undefined : new Set(allowed)
      for (const tool of bundle.runtimeTools) {
        const name = tool.name as string
        if (allowedSet !== undefined && !allowedSet.has(name)) continue
        const descriptor = bundle.llmTools.find((entry) => entry.name === name)
        tools.push({
          spec: {
            name,
            description: descriptor?.description ?? `MCP 工具 ${name}`,
            parameters: (descriptor?.parameters as ButlerToolSpec["parameters"]) ?? {
              type: "object",
              properties: {},
            },
          },
          async execute(raw) {
            try {
              const result = await tool.run({ ...raw })
              return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
            } catch (error) {
              return `[error] ${error instanceof Error ? error.message : String(error)}`
            }
          },
        })
      }
    }

    const workspaceRoot = args.projects[projectId]
    if (workspaceRoot !== undefined) {
      const sendFile = makeSendWechatFileTool({
        workspaceRoot,
        wechatUserId: input.userId,
        env: args.env,
      })
      tools.push({
        spec: SEND_FILE_SPEC,
        async execute(raw) {
          const result = await sendFile.run({ ...raw })
          return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
        },
      })
    }

    return tools
  }
}
