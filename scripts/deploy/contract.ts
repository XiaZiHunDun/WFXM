#!/usr/bin/env node
/**
 * 部署契约校验 CLI（被 scripts/cutover/* 冒烟脚本调用）。
 *
 *   pnpm exec tsx scripts/deploy/contract.ts health  --url http://127.0.0.1:3060/health --require-version 0.1.0-rc.29
 *   pnpm exec tsx scripts/deploy/contract.ts health  --file /tmp/health.json
 *   pnpm exec tsx scripts/deploy/contract.ts config  --file app/config.yaml --json /tmp/config.json --require-provider deepseek
 *   pnpm exec tsx scripts/deploy/contract.ts layout  --app-dir app --config app/config.yaml --credentials app/credentials.yaml
 *   pnpm exec tsx scripts/deploy/contract.ts systemd --file /tmp/butler.service --bin-dir /home/u/.local/bin --env-path /home/u/.config/wfxm/env
 *   pnpm exec tsx scripts/deploy/contract.ts backup  --file /tmp/backups/x/manifest.json
 *
 * 校验规则全在 @butler/ports/core/deploy-contract（纯函数）；这里只做读文件、
 * stat 权限、取 /health 这些副作用。退出码：0 通过 / 1 违约 / 2 用法错误。
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import {
  verifyArtifactPermissions,
  verifyBackupManifest,
  verifyConfigObject,
  verifyConfigText,
  verifyCredentialsSections,
  verifyHealthPayload,
  verifyLivenessPayload,
  verifyServiceUnit,
} from "../../packages/ports/src/core/deploy-contract.js"

type Flags = Readonly<Record<string, string | true>>

function fail(command: string, violations: readonly string[]): never {
  console.error(`deploy-contract: ${command} FAILED`)
  for (const violation of violations) console.error(`  - ${violation}`)
  process.exit(1)
}

function usage(): never {
  console.error("usage: contract.ts <health|config|layout|systemd|backup> [--flag value ...]")
  process.exit(2)
}

function parseFlags(argv: readonly string[]): Flags {
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ""
    if (!arg.startsWith("--")) usage()
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true
      continue
    }
    flags[key] = next
    i += 1
  }
  return flags
}

function strFlag(flags: Flags, key: string): string | undefined {
  const value = flags[key]
  return typeof value === "string" ? value : undefined
}

function readText(file: string, command: string): string {
  if (!existsSync(file)) fail(command, [`file not found: ${file}`])
  return readFileSync(file, "utf8")
}

function fileMode(file: string): string | undefined {
  if (!existsSync(file)) return undefined
  return (statSync(file).mode & 0o777).toString(8)
}

function topLevelKeys(text: string): readonly string[] {
  const keys: string[] = []
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*):/.exec(line)
    if (match?.[1]) keys.push(match[1])
  }
  return keys
}

async function healthPayload(flags: Flags): Promise<unknown> {
  const file = strFlag(flags, "file")
  if (file) return JSON.parse(readText(file, "health"))
  const url = strFlag(flags, "url")
  if (!url) usage()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    return await res.json()
  } catch (error) {
    fail("health", [
      `cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`,
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  const flags = parseFlags(rest)
  switch (command) {
    case "health": {
      const payload = await healthPayload(flags)
      const violations = [
        ...verifyHealthPayload(payload),
        ...(flags["live"] === true ? verifyLivenessPayload(payload) : []),
      ]
      const expectedVersion = strFlag(flags, "require-version")
      const actual = (payload as { version?: unknown } | null)?.version
      if (expectedVersion && actual !== expectedVersion) {
        violations.push(`health version must be ${expectedVersion}, got ${String(actual)}`)
      }
      if (violations.length > 0) fail("health", violations)
      console.log("deploy-contract: health OK")
      return
    }
    case "config": {
      const violations: string[] = []
      const rawFile = strFlag(flags, "file")
      const rawText = rawFile ? readText(rawFile, "config") : ""
      if (rawFile) violations.push(...verifyConfigText(rawText))
      const jsonFile = strFlag(flags, "json")
      if (jsonFile) {
        const parsed: unknown = JSON.parse(readText(jsonFile, "config"))
        const provider = strFlag(flags, "require-provider")
        violations.push(
          ...verifyConfigObject(parsed, provider ? { requireProvider: provider } : {}),
        )
      } else if (!rawFile) {
        usage()
      }
      // 升级场景用：旧版本的模型配置必须迁进 config.yaml，不能只留在 env。
      const requireModel = strFlag(flags, "require-model")
      if (requireModel && !rawText.includes(requireModel)) {
        violations.push(`config.yaml must contain model: ${requireModel}`)
      }
      const credentials = strFlag(flags, "credentials")
      if (credentials) {
        violations.push(...verifyCredentialsSections(topLevelKeys(readText(credentials, "config"))))
      }
      if (violations.length > 0) fail("config", violations)
      console.log("deploy-contract: config OK")
      return
    }
    case "layout": {
      const appDir = strFlag(flags, "app-dir")
      const configFile = strFlag(flags, "config")
      const credentialsFile = strFlag(flags, "credentials")
      if (!appDir || !configFile || !credentialsFile) usage()
      const artifact = (name: string, file: string) => {
        const mode = fileMode(file)
        // exactOptionalPropertyTypes：文件不存在时不要显式塞 mode: undefined。
        return mode === undefined
          ? { name, exists: existsSync(file) }
          : { name, exists: existsSync(file), mode }
      }
      const violations = verifyArtifactPermissions([
        artifact("config.yaml", configFile),
        artifact("credentials.yaml", credentialsFile),
      ])
      if (violations.length > 0) fail("layout", violations)
      console.log(`deploy-contract: layout OK (${appDir})`)
      return
    }
    case "systemd": {
      const file = strFlag(flags, "file")
      const binDir = strFlag(flags, "bin-dir")
      // 注意：不要叫 --env-file，tsx/node 会把它当成自己的 flag 去读文件。
      const envFile = strFlag(flags, "env-path")
      if (!file || !binDir || !envFile) usage()
      const violations = verifyServiceUnit(readText(file, "systemd"), { binDir, envFile })
      if (violations.length > 0) fail("systemd", violations)
      console.log("deploy-contract: systemd OK")
      return
    }
    case "backup": {
      const file = strFlag(flags, "file")
      if (!file) usage()
      const violations = verifyBackupManifest(JSON.parse(readText(file, "backup")))
      if (violations.length > 0) fail("backup", violations)
      console.log("deploy-contract: backup OK")
      return
    }
    default:
      usage()
  }
}

void main()
