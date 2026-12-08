#!/usr/bin/env node
import { appendFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const OUTPUT_KEYS = ["runEval", "allowed", "reason", "severity", "summary"]
const EVALUATION_OUTCOMES = new Set(["not_run", "skipped", "success", "failure", "cancelled"])

function result(runEval, allowed, reason, severity, summary) {
  return { runEval, allowed, reason, severity, summary }
}

function invalidInput(summary) {
  return result(false, false, "invalid-input", "error", `RELEASE EVAL BLOCKED: ${summary}`)
}

function parseTag(tag) {
  if (typeof tag !== "string") return null
  const match = TAG_PATTERN.exec(tag)
  if (!match) return null
  return { prerelease: Boolean(match[4]) }
}

function cleanWaiverReason(value) {
  if (typeof value !== "string") return ""
  return value
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 300)
}

/**
 * Decide whether release evaluation may run and whether the release gate allows continuing.
 *
 * providerKeysPresent contains booleans only. Never pass API keys or other secret values.
 * evaluationOutcome is null for the preflight plan and the aggregate step outcome for final review.
 */
export function evaluateReleaseEvalPolicy(input = {}) {
  const {
    tag,
    enabled,
    checkout,
    providerKeysPresent = {},
    requiredProviders = ["deepseek"],
    rcWaiverTag = "",
    rcWaiverReason = "",
    evaluationOutcome = null,
  } = input

  const parsedTag = parseTag(tag)
  if (!parsedTag) {
    return invalidInput("tag 必须是合法的 vX.Y.Z[-prerelease]；未识别版本不得发布。")
  }
  if (typeof enabled !== "boolean") {
    return invalidInput("enabled 必须是布尔值；不得把 token 或密钥传入策略。")
  }
  if (
    checkout !== undefined &&
    !["success", "failure", "cancelled", "skipped"].includes(checkout)
  ) {
    return invalidInput("checkout 必须是 success/failure/cancelled/skipped。")
  }
  if (
    !Array.isArray(requiredProviders) ||
    requiredProviders.length === 0 ||
    requiredProviders.some((name) => typeof name !== "string" || !/^[a-z0-9-]+$/i.test(name))
  ) {
    return invalidInput("requiredProviders 必须是非空 provider 名称数组。")
  }
  if (
    providerKeysPresent === null ||
    typeof providerKeysPresent !== "object" ||
    Array.isArray(providerKeysPresent) ||
    Object.values(providerKeysPresent).some((present) => typeof present !== "boolean")
  ) {
    return invalidInput("providerKeysPresent 只能包含布尔值；禁止传入真实 key。")
  }
  if (evaluationOutcome !== null && !EVALUATION_OUTCOMES.has(evaluationOutcome)) {
    return invalidInput("evaluationOutcome 不是受支持的评测结果。")
  }

  const waiverReason = cleanWaiverReason(rcWaiverReason)
  const waiverSupplied = Boolean(rcWaiverTag || waiverReason)
  const waiverMatchesTag = rcWaiverTag === tag && waiverReason.length > 0
  const waiverValid = parsedTag.prerelease && waiverMatchesTag

  function blocked(cause, detail, runEval) {
    if (waiverSupplied && !waiverValid) {
      const why = parsedTag.prerelease
        ? "豁免必须同时提供与当前 tag 完全一致的 rcWaiverTag 和非空 rcWaiverReason"
        : "稳定版不允许 RC 豁免"
      return result(
        runEval,
        false,
        "invalid-rc-waiver",
        "error",
        `RELEASE EVAL BLOCKED [${cause}]：${detail}；豁免无效：${why}。`,
      )
    }
    if (waiverValid) {
      return result(
        runEval,
        true,
        `rc-waived-${cause}`,
        "warning",
        `RC EXPLICIT WAIVER [${cause}]：${detail}。原因：${waiverReason}。` +
          "本次没有取得真实模型评测通过证据，不得据此宣称 AC-7 或模型验收完成。",
      )
    }
    return result(runEval, false, cause, "error", `RELEASE EVAL BLOCKED [${cause}]：${detail}`)
  }

  if (!enabled) {
    return blocked(
      "eval-disabled",
      "agent-eval 未启用；稳定版不得静默跳过，RC 只有提供当前 tag 的显式豁免才允许继续",
      false,
    )
  }

  if (checkout !== "success") {
    return blocked(
      "eval-checkout-failed",
      `agent-eval checkout 结果为 ${checkout || "skipped"}；不得把仓库缺失、无权限或网络失败当作评测成功`,
      false,
    )
  }

  const missingProviders = requiredProviders.filter((name) => providerKeysPresent[name] !== true)
  if (missingProviders.length > 0) {
    return blocked(
      "missing-provider-key",
      `必需 provider key presence 为 false 或未提供：${missingProviders.join(", ")}；检查 Secrets，不输出密钥值`,
      false,
    )
  }

  if (evaluationOutcome === null) {
    return result(
      true,
      true,
      "ready",
      "info",
      "RELEASE EVAL PREFLIGHT PASSED：允许执行评测；这不是评测通过，最终必须汇总所有必需步骤结果。",
    )
  }

  if (evaluationOutcome === "success") {
    return result(
      true,
      true,
      "eval-passed",
      "info",
      "RELEASE EVAL PASSED：所有已配置的确定性、轨迹和真实模型必需步骤均成功。",
    )
  }

  if (evaluationOutcome === "failure" || evaluationOutcome === "cancelled") {
    return blocked(
      `eval-${evaluationOutcome}`,
      `评测实际结果为 ${evaluationOutcome}，不是“未运行即成功”`,
      true,
    )
  }

  return blocked(
    "eval-not-run",
    `评测未完整执行（${evaluationOutcome}）；缺失、跳过和失败必须分别留痕`,
    true,
  )
}

function booleanFromEnv(name) {
  const raw = process.env[name]
  if (raw === "true") return true
  if (raw === "false") return false
  return raw
}

function readCliInput() {
  const requiredProviders = (process.env.RELEASE_EVAL_REQUIRED_PROVIDERS || "deepseek")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
  const providerKeysPresent = {}
  for (const provider of requiredProviders) {
    const envName = `RELEASE_EVAL_PROVIDER_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY_PRESENT`
    providerKeysPresent[provider] = booleanFromEnv(envName)
  }

  const finalPhase = process.argv.includes("--phase=final") || process.argv.includes("--final")
  const outcome = process.env.RELEASE_EVAL_OUTCOME || "not_run"
  return {
    tag: process.env.RELEASE_TAG,
    enabled: booleanFromEnv("RELEASE_EVAL_ENABLED"),
    checkout: process.env.RELEASE_EVAL_CHECKOUT_RESULT || "skipped",
    providerKeysPresent,
    requiredProviders,
    rcWaiverTag: process.env.RELEASE_EVAL_RC_WAIVER_TAG || "",
    rcWaiverReason: process.env.RELEASE_EVAL_RC_WAIVER_REASON || "",
    evaluationOutcome: finalPhase ? outcome : null,
  }
}

function escapeWorkflowCommand(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
}

function writeActionsOutputs(policy) {
  const outputFile = process.env.GITHUB_OUTPUT
  if (outputFile) {
    const lines = OUTPUT_KEYS.map((key) => `${key}=${String(policy[key]).replace(/[\r\n]+/g, " ")}`)
    appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8")
  }

  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (summaryFile) {
    const heading =
      policy.severity === "error"
        ? "RELEASE EVAL GATE: BLOCKED"
        : policy.severity === "warning"
          ? "RELEASE EVAL GATE: RC WAIVER / WARNING"
          : "RELEASE EVAL GATE"
    appendFileSync(
      summaryFile,
      `## ${heading}\n\n${policy.summary}\n\n` +
        `- reason: \`${policy.reason}\`\n- runEval: \`${policy.runEval}\`\n` +
        `- allowed: \`${policy.allowed}\`\n\n`,
      "utf8",
    )
  }

  if (process.env.GITHUB_ACTIONS === "true") {
    const command =
      policy.severity === "error" ? "error" : policy.severity === "warning" ? "warning" : "notice"
    console.log(`::${command} title=Release eval gate::${escapeWorkflowCommand(policy.summary)}`)
  }
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isCli) {
  let policy
  try {
    policy = evaluateReleaseEvalPolicy(readCliInput())
  } catch {
    policy = invalidInput("无法读取策略输入；只允许布尔型 key presence，禁止传入密钥值。")
  }
  writeActionsOutputs(policy)
  console.log(JSON.stringify(policy))
  if (!policy.allowed) process.exitCode = 1
}
