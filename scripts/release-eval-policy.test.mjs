import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { evaluateReleaseEvalPolicy } from "./release-eval-policy.mjs"

const cliPath = fileURLToPath(new URL("./release-eval-policy.mjs", import.meta.url))
const workflowPath = fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url))

const stable = {
  tag: "v0.1.0",
  enabled: true,
  checkout: "success",
  providerKeysPresent: { deepseek: true },
}

const rc = {
  ...stable,
  tag: "v0.1.0-rc.1",
}

const rcWaiver = {
  rcWaiverTag: "v0.1.0-rc.1",
  rcWaiverReason: "Task 9 provider baseline not available for this RC",
}

test("stable release requires explicit enablement and successful checkout", () => {
  const disabled = evaluateReleaseEvalPolicy({ ...stable, enabled: false })
  assert.equal(disabled.allowed, false)
  assert.equal(disabled.runEval, false)
  assert.equal(disabled.reason, "eval-disabled")
  assert.equal(disabled.severity, "error")

  for (const checkout of ["failure", "cancelled", "skipped"]) {
    const result = evaluateReleaseEvalPolicy({ ...stable, checkout })
    assert.equal(result.allowed, false, checkout)
    assert.equal(result.reason, "eval-checkout-failed", checkout)
    assert.match(result.summary, /BLOCKED/)
  }
})

test("stable release blocks any missing required provider presence", () => {
  const missingDeepSeek = evaluateReleaseEvalPolicy({
    ...stable,
    providerKeysPresent: { deepseek: false },
  })
  assert.equal(missingDeepSeek.allowed, false)
  assert.equal(missingDeepSeek.reason, "missing-provider-key")
  assert.match(missingDeepSeek.summary, /deepseek/)

  const multiProvider = evaluateReleaseEvalPolicy({
    ...stable,
    requiredProviders: ["deepseek", "minimax"],
    providerKeysPresent: { deepseek: true, minimax: false },
  })
  assert.equal(multiProvider.allowed, false)
  assert.match(multiProvider.summary, /minimax/)
})

test("stable release blocks failed, cancelled, skipped and not-run evaluation", () => {
  for (const evaluationOutcome of ["failure", "cancelled", "skipped", "not_run"]) {
    const result = evaluateReleaseEvalPolicy({ ...stable, evaluationOutcome })
    assert.equal(result.allowed, false, evaluationOutcome)
    assert.equal(result.runEval, true, evaluationOutcome)
    assert.match(result.summary, /BLOCKED/)
    assert.doesNotMatch(result.summary, /PASSED/)
  }

  const passed = evaluateReleaseEvalPolicy({ ...stable, evaluationOutcome: "success" })
  assert.equal(passed.allowed, true)
  assert.equal(passed.reason, "eval-passed")
  assert.equal(passed.severity, "info")
})

test("RC waiver is explicit, tied to one tag, and leaves an audit warning", () => {
  const waived = evaluateReleaseEvalPolicy({
    ...rc,
    enabled: false,
    ...rcWaiver,
  })
  assert.equal(waived.allowed, true)
  assert.equal(waived.runEval, false)
  assert.equal(waived.severity, "warning")
  assert.match(waived.summary, /RC EXPLICIT WAIVER/)
  assert.match(waived.summary, /不得据此宣称/)

  const failedWaived = evaluateReleaseEvalPolicy({
    ...rc,
    evaluationOutcome: "failure",
    ...rcWaiver,
  })
  assert.equal(failedWaived.allowed, true)
  assert.equal(failedWaived.reason, "rc-waived-eval-failure")
  assert.equal(failedWaived.severity, "warning")

  for (const badWaiver of [
    { rcWaiverTag: rcWaiver.rcWaiverTag },
    { rcWaiverReason: rcWaiver.rcWaiverReason },
    { ...rcWaiver, rcWaiverTag: "v0.1.0-rc.2" },
  ]) {
    const result = evaluateReleaseEvalPolicy({ ...rc, enabled: false, ...badWaiver })
    assert.equal(result.allowed, false)
    assert.equal(result.reason, "invalid-rc-waiver")
    assert.equal(result.severity, "error")
  }
})

test("stable tags can never use an RC waiver, including failed evaluation", () => {
  const result = evaluateReleaseEvalPolicy({
    ...stable,
    evaluationOutcome: "failure",
    rcWaiverTag: stable.tag,
    rcWaiverReason: "must not work",
  })
  assert.equal(result.allowed, false)
  assert.equal(result.reason, "invalid-rc-waiver")
  assert.match(result.summary, /稳定版不允许 RC 豁免/)
})

test("prerelease detection uses semver suffix rather than any hyphen", () => {
  const stableWithHyphen = evaluateReleaseEvalPolicy({ ...stable, tag: "v1.2.3+build" })
  assert.equal(stableWithHyphen.allowed, false)
  assert.equal(stableWithHyphen.reason, "invalid-input")

  for (const tag of ["v0.1.0-rc.1", "v0.1.0-beta.2", "v0.1.0-0.3.7"]) {
    const result = evaluateReleaseEvalPolicy({ ...rc, tag, enabled: false })
    assert.equal(result.allowed, false, tag)
    const waived = evaluateReleaseEvalPolicy({
      ...rc,
      tag,
      enabled: false,
      rcWaiverTag: tag,
      rcWaiverReason: "candidate-only exception",
    })
    assert.equal(waived.allowed, true, tag)
  }
})

test("invalid or secret-shaped inputs fail closed without echoing values", () => {
  const fakeSecret = "sk-live-super-secret-value"
  const invalidKey = evaluateReleaseEvalPolicy({
    ...stable,
    providerKeysPresent: { deepseek: fakeSecret },
  })
  assert.equal(invalidKey.allowed, false)
  assert.equal(invalidKey.reason, "invalid-input")
  assert.equal(JSON.stringify(invalidKey).includes(fakeSecret), false)

  for (const input of [
    { ...stable, tag: "latest" },
    { ...stable, enabled: "true" },
    { ...stable, checkout: "done" },
    { ...stable, evaluationOutcome: "passed" },
    { ...stable, requiredProviders: [] },
  ]) {
    const result = evaluateReleaseEvalPolicy(input)
    assert.equal(result.allowed, false)
    assert.equal(result.reason, "invalid-input")
    assert.equal(result.severity, "error")
  }
})

test("CLI writes action outputs and conspicuous RC summary without secret values", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-eval-policy-"))
  const output = join(dir, "github-output")
  const summary = join(dir, "github-summary")
  try {
    const run = spawnSync(process.execPath, [cliPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        RELEASE_TAG: rc.tag,
        RELEASE_EVAL_ENABLED: "false",
        RELEASE_EVAL_CHECKOUT_RESULT: "skipped",
        RELEASE_EVAL_PROVIDER_DEEPSEEK_KEY_PRESENT: "true",
        RELEASE_EVAL_RC_WAIVER_TAG: rc.tag,
        RELEASE_EVAL_RC_WAIVER_REASON: "candidate exception for local verification",
      },
    })
    assert.equal(run.status, 0, run.stderr)
    const outputs = readFileSync(output, "utf8")
    assert.match(outputs, /runEval=false/)
    assert.match(outputs, /allowed=true/)
    assert.match(outputs, /severity=warning/)
    assert.match(readFileSync(summary, "utf8"), /RC WAIVER \/ WARNING/)
    assert.match(run.stdout, /::warning/)
    assert.doesNotMatch(run.stdout, /sk-[A-Za-z0-9]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI exits nonzero for stable missing provider and never prints a supplied key", () => {
  const fakeSecret = "sk-live-cli-must-not-print"
  const run = spawnSync(process.execPath, [cliPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      RELEASE_TAG: stable.tag,
      RELEASE_EVAL_ENABLED: "true",
      RELEASE_EVAL_CHECKOUT_RESULT: "success",
      RELEASE_EVAL_PROVIDER_DEEPSEEK_KEY_PRESENT: fakeSecret,
    },
  })
  assert.notEqual(run.status, 0)
  assert.equal(`${run.stdout}${run.stderr}`.includes(fakeSecret), false)
  assert.match(run.stdout, /invalid-input/)
})

test("release workflow always aggregates outcomes and cannot silently skip real-model suites", () => {
  const workflow = readFileSync(workflowPath, "utf8")
  assert.match(workflow, /id: preflight[\s\S]*?continue-on-error: true/)
  assert.match(workflow, /id: final_gate[\s\S]*?if: \$\{\{ always\(\) \}\}/)
  assert.match(workflow, /node scripts\/release-eval-policy\.mjs --final/)
  assert.match(
    workflow,
    /RELEASE_EVAL_PROVIDER_DEEPSEEK_KEY_PRESENT: \$\{\{ secrets\.DEEPSEEK_API_KEY != '' \}\}/,
  )
  assert.match(workflow, /npm-pack:\s*\n\s*needs: \[validate, eval-gate\]/)
  assert.match(workflow, /release:\s*\n\s*needs: \[validate, sbom, npm-pack\]/)
  assert.doesNotMatch(workflow, /DEEPSEEK_API_KEY 未配置，跳过/)
  assert.doesNotMatch(workflow, /RAG 门禁降级为确定性 gate/)
  assert.doesNotMatch(workflow, /agent-eval 不可用.*不影响构建/)
  assert.match(workflow, /fail_on_unmatched_files: true/)
  assert.doesNotMatch(workflow, /image-build-smoke|docker\/build-push-action|ghcr\.io/)
})
