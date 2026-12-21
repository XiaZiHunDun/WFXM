/**
 * Phase 19-A5：渠道命令的帮助元数据。
 *
 * 与 runtime 的 `RULE_HELP` 一起构成 `/help` 的唯一来源：
 *   - runtime 的 rule 命令 → `BUTLER_HELP_TEXT`
 *   - 渠道层命令 → 本文件的 `CHANNEL_HELP`
 * 两层在 `composeButlerHelp()` 合并，避免手写文案与命令表漂移。
 */
import {
  BUTLER_HELP_TEXT,
  renderCommandHelp,
  type CommandHelp,
} from "@butler/runtime/butler/index.js"

/** key 为 `INBOUND_COMMANDS` 的 id；一个命令可以有多条用法。 */
export const CHANNEL_HELP: Readonly<Record<string, readonly CommandHelp[]>> = {
  detail: [{ usage: "/详情 <任务ID|run ID>", description: "查看完整回复", group: "slash" }],
  memory: [
    { usage: "/确认记忆 <编号>", description: "精确确认候选记忆", group: "slash" },
    { usage: "/记忆", description: "查看长期记忆", group: "slash" },
    { usage: "/记忆候选", description: "查看待审记忆", group: "slash" },
    { usage: "/纠错 <内容>", description: "纠正一条记忆", group: "slash" },
  ],
  observability: [{ usage: "/日志 [n]", description: "查看最近日志", group: "slash" }],
  replay: [
    { usage: "/复盘 [n]", description: "查看最近失败", group: "slash" },
    { usage: "/转用例 <turnId>", description: "转成验收用例", group: "slash" },
  ],
  config: [
    { usage: "/config", description: "查看当前模型与端口", group: "slash" },
    {
      usage: "/set model <provider>/<model>",
      description: "切换模型（立刻生效，不用重启）",
      group: "slash",
    },
  ],
  "weekly-digest": [{ usage: "/周报", description: "生成周报", group: "slash" }],
}

const CAPABILITY_HELP = [
  "能力与 MCP 命令：",
  "- /能力｜查看已安装能力；/能力 安装 <kind> <路径>",
  "- /mcp 列表｜/mcp 添加 <id> <url>｜/mcp 导入 <工作区文件>",
  "- /确认能力 <requestId>｜批准安装/变更请求",
].join("\n")

/** `/help` 的最终文案：rule 命令 + 渠道命令。 */
export function composeButlerHelp(): string {
  const section = renderCommandHelp(Object.values(CHANNEL_HELP).flat(), {
    heading: "渠道与管理命令：",
  })
  const base = section.length === 0 ? BUTLER_HELP_TEXT : `${BUTLER_HELP_TEXT}\n\n${section}`
  return `${base}\n\n${CAPABILITY_HELP}`
}
