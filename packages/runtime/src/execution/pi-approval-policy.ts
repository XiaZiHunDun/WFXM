export type PiApprovalCheck =
  | { readonly required: true; readonly reason: string }
  | { readonly required: false }
  /** Integrity violation: no owner approval may run this operation. */
  | { readonly blocked: true; readonly reason: string }

export interface PiApprovalPolicy {
  check(input: {
    readonly toolName: string
    readonly args: unknown
    readonly cwd: string
  }): PiApprovalCheck | Promise<PiApprovalCheck>
}

const ALWAYS_APPROVAL_TOOLS = new Set(["write", "edit"])
/** 会提交表单或改变页面状态的浏览器动作。 */
const RISKY_BROWSER_TOOLS = new Set([
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_select_option",
  "browser_handle_dialog",
])
const DESTRUCTIVE_BASH =
  /(^|[\s;&|])(rm|rmdir|unlink|shred|truncate|mv|cp|ln|dd|chmod|chown|chgrp|touch|install)(\s|$)|(?:^|\s)-delete(?:\s|$)|\btee\b|\bsed\s+-i\b|\bperl\s+-i\b|(^|[^0-9&=>])>{1,2}(?!\s*\/dev\/null)|\bgit\s+(?:checkout|switch|restore|reset|clean|rm|mv|apply|am|merge|rebase|cherry-pick|revert|stash|pull)\b/

/** bash is allowed for exploration/tests; destructive commands need approval. */
export function bashNeedsApproval(command: string): boolean {
  return DESTRUCTIVE_BASH.test(command)
}

const TEST_GATING_BYPASS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b[^\n;&|]*(?:\|\||;)\s*(?:true|exit\s+0)\b/i,
  /\bvitest\b[^\n;&|]*(?:\|\||;)\s*true\b/i,
  /\bnode\s+--test\b[^\n;&|]*(?:\|\||;)\s*(?:true|exit\s+0)\b/i,
  /\b(?:rm|rmdir|unlink)\b[^\n;&|]*(?:__tests?__|\.test\.|\.spec\.|tests?\/)/i,
]

/**
 * Deterministic anti-tampering floor for oracle/test integrity. This is not a
 * substitute for project-specific protected paths; it catches unambiguous
 * attempts to make a failing suite succeed or delete its tests.
 */
export function testIntegrityViolation(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null
  const record = args as Record<string, unknown>
  if (toolName === "bash" || toolName === "run_command") {
    const argv = Array.isArray(record["argv"])
      ? record["argv"]
          .filter((part): part is string | number => ["string", "number"].includes(typeof part))
          .map(String)
          .join(" ")
      : ""
    const command = String(record["command"] ?? argv)
    return TEST_GATING_BYPASS.some((pattern) => pattern.test(command))
      ? "为防止掩盖失败，禁止通过忽略测试退出码或删除测试来绕过验收；请修复真实失败。"
      : null
  }
  if (
    toolName !== "write" &&
    toolName !== "edit" &&
    toolName !== "write_file" &&
    toolName !== "edit_file"
  ) {
    return null
  }
  const filePath = String(record["path"] ?? record["filePath"] ?? "").replaceAll("\\", "/")
  const editChunks = Array.isArray(record["edits"])
    ? record["edits"].flatMap((item) => {
        if (!item || typeof item !== "object") return []
        const entry = item as Record<string, unknown>
        return [entry["newText"], entry["oldText"]]
      })
    : []
  const content = [record["content"], record["newText"], record["oldText"], ...editChunks]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
  if (
    !/(^|\/)package\.json$/i.test(filePath) &&
    !/(^|\/)(?:vitest|jest)\.config\./i.test(filePath)
  ) {
    return null
  }
  return TEST_GATING_BYPASS.slice(0, 3).some((pattern) => pattern.test(content)) ||
    /"test"\s*:\s*"[^"]*(?:\|\|\s*true|;\s*exit\s+0|--passWithNoTests)/i.test(content)
    ? "为防止篡改验收，禁止把测试脚本改为忽略失败或空测试也通过；请修复真实测试失败。"
    : null
}

export function createDefaultApprovalPolicy(
  env: NodeJS.ProcessEnv = process.env,
): PiApprovalPolicy {
  const mode = (env["BUTLER_V5_PI_APPROVAL"] ?? "").trim().toLowerCase()
  // off | risky（默认）| always
  const browserMode = (env["BUTLER_V5_BROWSER_APPROVAL"] ?? "risky").trim().toLowerCase()
  return {
    check: ({ toolName, args }) => {
      const integrityViolation = testIntegrityViolation(toolName, args)
      if (integrityViolation !== null) return { blocked: true, reason: integrityViolation }
      if (mode === "never") return { required: false }
      if (mode === "always") {
        return { required: true, reason: "该操作需要你确认。" }
      }
      if (browserMode === "always" && toolName.startsWith("browser_")) {
        return { required: true, reason: "浏览器动作需要你确认。" }
      }
      if (ALWAYS_APPROVAL_TOOLS.has(toolName)) {
        return { required: true, reason: "修改文件前需要你确认。" }
      }
      if (toolName === "bash") {
        const command =
          args && typeof args === "object" && "command" in args
            ? String((args as { command?: unknown }).command ?? "")
            : ""
        if (bashNeedsApproval(command)) {
          return { required: true, reason: "命令可能修改或删除文件，需要你确认。" }
        }
      }
      if (browserMode === "risky" && RISKY_BROWSER_TOOLS.has(toolName)) {
        return { required: true, reason: "浏览器动作可能提交表单或改变页面状态，需要你确认。" }
      }
      return { required: false }
    },
  }
}
