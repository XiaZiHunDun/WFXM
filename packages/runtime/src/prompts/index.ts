/**
 * P14-C：自然语言提示词资产。
 *
 * 默认值仍是代码里的常量（可测试、无构建拷贝问题）；项目可以在
 * `<project>/.butler/prompts/<name>.md` 放同名文件覆盖。读取失败、为空或
 * 超限时回退默认值，保证缺失不会让 Agent 失去提示词。
 */
import { readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { DEFAULT_BUTLER_SYSTEM_PROMPT } from "../butler/model-port.js"
import { DEFAULT_PI_TASK_SYSTEM_PROMPT } from "../execution/pi-task-prompt.js"

export type PromptName = "butler" | "task" | "subagent"

export const SUBAGENT_SYSTEM_PROMPT =
  "你是任务层子代理，只负责完成委派给你的单个子任务。" +
  "用 read/write/edit/bash/grep/find/ls 独立完成，不要扩大范围；" +
  "完成后用简洁结论汇报改了什么、验证了什么；遇到无法完成的条件直接说明原因。"

export const DEFAULT_PROMPTS: Readonly<Record<PromptName, string>> = {
  butler: DEFAULT_BUTLER_SYSTEM_PROMPT,
  task: DEFAULT_PI_TASK_SYSTEM_PROMPT,
  subagent: SUBAGENT_SYSTEM_PROMPT,
}

const PROMPT_NAMES: ReadonlySet<string> = new Set(["butler", "task", "subagent"])
const MAX_PROMPT_BYTES = 32 * 1024

/** 读取项目级覆盖；不存在或不可用时返回 null（调用方回退默认值）。 */
export function readPromptOverride(projectRoot: string, name: PromptName): string | null {
  if (!PROMPT_NAMES.has(name)) return null
  const root = resolve(projectRoot)
  const path = join(root, ".butler", "prompts", `${name}.md`)
  const rel = relative(root, path)
  if (rel.startsWith("..") || isAbsolute(rel)) return null
  try {
    const raw = readFileSync(path, "utf8").trim()
    if (raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_PROMPT_BYTES) return null
    return raw
  } catch {
    return null
  }
}

/** 覆盖优先，缺失/损坏回退默认值。 */
export function loadPrompt(name: PromptName, projectRoot?: string): string {
  if (projectRoot !== undefined) {
    const override = readPromptOverride(projectRoot, name)
    if (override !== null) return override
  }
  return DEFAULT_PROMPTS[name]
}
