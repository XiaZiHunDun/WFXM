import { isAbsolute, relative } from "node:path"

function envTruthy(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase()
  return value === "1" || value === "true" || value === "yes" || value === "on"
}

/** P13-C：沿用 BUTLER_V5_APPROVAL_PREVIEW 开关，默认关闭以保持旧行为。 */
export function isApprovalPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_APPROVAL_PREVIEW"])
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

/**
 * 审批预览：只展示 owner 需要判断的最小事实。
 * bash 给命令，write/edit 给相对路径与行数；无法安全生成时返回 undefined。
 */
export function buildApprovalPreview(input: {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly cwd?: string
}): string | undefined {
  if (!isApprovalPreviewEnabled()) return undefined
  if (input.toolName === "bash") {
    const command = stringArg(input.args, "command") ?? stringArg(input.args, "cmd")
    return command ? clip(command, 200) : undefined
  }
  if (input.toolName === "write" || input.toolName === "edit") {
    const path = stringArg(input.args, "path") ?? stringArg(input.args, "file_path")
    if (!path) return undefined
    const rel = relativeToCwd(path, input.cwd)
    if (input.toolName === "edit") return rel
    const content = stringArg(input.args, "content")
    const lines = content === undefined ? 0 : content.split("\n").length
    return lines > 0 ? `${rel}（约 ${lines} 行）` : rel
  }
  return undefined
}
