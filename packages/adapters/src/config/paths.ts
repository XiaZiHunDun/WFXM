/**
 * 配置文件位置解析。
 *
 * 优先级（从低到高，合并后高优先级覆盖低优先级）：
 *   1. /etc/wfxm/config.yaml           系统级
 *   2. ~/.config/wfxm/config.yaml      用户级（XDG_CONFIG_HOME 优先）
 *   3. ./wfxm.yaml                     当前目录
 *   4. $WFXM_CONFIG / --config         显式指定（唯一生效，不再合并）
 *
 * 凭据文件与主配置文件同目录：credentials.yaml，权限必须 0600。
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const CONFIG_FILE_NAME = "config.yaml"
export const LOCAL_CONFIG_FILE_NAME = "wfxm.yaml"
export const CREDENTIALS_FILE_NAME = "credentials.yaml"

export function expandHome(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

export function userConfigDir(env: Readonly<Record<string, string | undefined>>): string {
  const xdg = (env["XDG_CONFIG_HOME"] ?? "").trim()
  return xdg === "" ? join(homedir(), ".config") : resolve(expandHome(xdg))
}

export function systemConfigDir(): string {
  return "/etc/wfxm"
}

export interface ConfigLocation {
  /** 实际参与合并的文件，按优先级从低到高。 */
  readonly configFiles: readonly string[]
  /** 写入/展示的主配置路径（最高优先级的那一个）。 */
  readonly primaryConfig: string
  readonly credentialsFiles: readonly string[]
  readonly primaryCredentials: string
  /** 显式指定但文件不存在时为 true。 */
  readonly explicitMissing: boolean
}

export function resolveConfigLocation(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd(),
  explicit?: string,
): ConfigLocation {
  const explicitRaw = (explicit ?? env["WFXM_CONFIG"] ?? "").trim()
  if (explicitRaw !== "") {
    const primaryConfig = resolve(cwd, expandHome(explicitRaw))
    const credentialsRaw = (env["WFXM_CREDENTIALS"] ?? "").trim()
    const primaryCredentials =
      credentialsRaw !== ""
        ? resolve(cwd, expandHome(credentialsRaw))
        : join(dirname(primaryConfig), CREDENTIALS_FILE_NAME)
    return {
      configFiles: existsSync(primaryConfig) ? [primaryConfig] : [],
      primaryConfig,
      credentialsFiles: existsSync(primaryCredentials) ? [primaryCredentials] : [],
      primaryCredentials,
      explicitMissing: !existsSync(primaryConfig),
    }
  }

  const candidates = [
    join(systemConfigDir(), CONFIG_FILE_NAME),
    join(userConfigDir(env), "wfxm", CONFIG_FILE_NAME),
    join(cwd, LOCAL_CONFIG_FILE_NAME),
  ]
  const configFiles = candidates.filter((path) => existsSync(path))
  const primaryConfig =
    configFiles[configFiles.length - 1] ?? join(userConfigDir(env), "wfxm", CONFIG_FILE_NAME)
  const credentialsFiles: string[] = []
  for (const file of configFiles) {
    const candidate = join(dirname(file), CREDENTIALS_FILE_NAME)
    if (existsSync(candidate) && !credentialsFiles.includes(candidate)) {
      credentialsFiles.push(candidate)
    }
  }
  const primaryCredentials = join(dirname(primaryConfig), CREDENTIALS_FILE_NAME)
  return {
    configFiles,
    primaryConfig,
    credentialsFiles,
    primaryCredentials,
    explicitMissing: false,
  }
}
