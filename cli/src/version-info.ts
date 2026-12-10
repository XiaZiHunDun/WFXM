/**
 * 构建时注入的版本信息。
 *
 * build-cli.mjs 会通过 esbuild define 注入 __BUTLER_NPM_VERSION__；
 * 开发态（tsx/vitest）没有该全局，回落到 npm_package_version 或 dev 标记。
 * BUTLER_VERSION 仍可作为显式覆盖，但 doctor 会提示覆盖与构建版本不一致。
 */

import { sep } from "node:path"

declare const __BUTLER_NPM_VERSION__: string | undefined

export const BUILD_VERSION: string =
  typeof __BUTLER_NPM_VERSION__ !== "undefined"
    ? __BUTLER_NPM_VERSION__
    : (process.env["npm_package_version"] ?? "0.0.0-dev")

/** 读取时计算，确保 env 文件加载后的 BUTLER_VERSION 覆盖能被 doctor 感知。 */
export function effectiveVersion(): string {
  return process.env["BUTLER_VERSION"] ?? BUILD_VERSION
}

/**
 * 判断当前 CLI 是源码运行还是安装包运行：
 * - 安装包：入口位于 node_modules 下；
 * - 源码：tsx/ts-node 直接运行仓库文件；
 * - 安装器可通过 BUTLER_INSTALL_METHOD 显式声明。
 */
export function detectInstallMethod(
  entry: string | undefined = process.argv[1],
): "source" | "package" | "unknown" {
  const explicit = (process.env["BUTLER_INSTALL_METHOD"] ?? "").trim().toLowerCase()
  if (explicit === "source") return "source"
  if (explicit === "package" || explicit === "npm" || explicit === "tarball") return "package"
  if (entry === undefined || entry === "") return "unknown"
  return entry.includes(`${sep}node_modules${sep}`) ? "package" : "source"
}
