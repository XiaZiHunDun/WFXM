import { isAbsolute, relative } from "node:path"

function envFalse(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase()
  return value === "0" || value === "false" || value === "no" || value === "off"
}

/** P13-C：审批预览默认开启（只展示路径/命令等最小事实）；显式设 0/false 可关闭。 */
export function isApprovalPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !envFalse(env["BUTLER_V5_APPROVAL_PREVIEW"])
}

function stringArg(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" ? value : undefined
}

function clip(text: string, maxChars: number): string {
  const value = text.replace(/\s+/g, " ").trim()
  return value.length <= maxChars ? value : `${value.slice(0, Math.max(0, maxChars - 1))}…`
}

function relativeToCwd(path: string, cwd: string | undefined): string {
  if (!cwd || !isAbsolute(path)) return path
  const rel = relative(cwd, path)
  return rel.startsWith("..") ? path : rel || "."
}

function bashCommandPreview(command: string): string {
  const lines = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length <= 1) return clip(command, 200)
  const first = clip(lines[0] ?? "", 100)
  const targets = [
    ...new Set(
      [...command.matchAll(/(?:^|\s)(?:>>?\s*|tee\s+(?:-a\s+)?)(\S+)/g)]
        .map((match) => match[1] ?? "")
        .filter((target) => target.length > 0 && !target.startsWith("&") && target !== "/dev/null")
        .map((target) => clip(target, 30)),
    ),
  ].slice(0, 2)
  return `${first}（共 ${lines.length} 行${targets.length === 0 ? "" : `，涉及 ${targets.join("、")}`}）`
}

/**
 * 审批预览：只展示 owner 需要判断的最小事实。
 * bash 给命令（多行脚本给首行、行数与重定向目标），write/edit 给相对路径与行数；
 * 无法安全生成时返回 undefined。
 */
export function buildApprovalPreview(input: {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly cwd?: string
}): string | undefined {
  if (!isApprovalPreviewEnabled()) return undefined
  if (input.toolName === "bash") {
    const command = stringArg(input.args, "command") ?? stringArg(input.args, "cmd")
    return command ? bashCommandPreview(command) : undefined
  }
  if (input.toolName === "write" || input.toolName === "edit") {
    const path = stringArg(input.args, "path") ?? stringArg(input.args, "file_path")
    if (!path) return undefined
    const rel = relativeToCwd(path, input.cwd)
    const content =
      input.toolName === "write"
        ? stringArg(input.args, "content")
        : (stringArg(input.args, "newText") ?? stringArg(input.args, "new_string"))
    const lines = content === undefined ? 0 : content.split("\n").length
    return lines > 0 ? `${rel}（约 ${lines} 行）` : rel
  }
  return undefined
}
