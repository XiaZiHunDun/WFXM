import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname } from "node:path"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type Database from "better-sqlite3"

export type BetterSqlite3Ctor = new (
  filename: string,
  options?: { readonly readonly?: boolean },
) => Database.Database

const require = createRequire(import.meta.url)

/**
 * 加载 better-sqlite3 原生模块。
 * 源码/测试环境走正常包解析；打包发布产物（esbuild 单文件）无法打包 .node，
 * 构建脚本把原生模块放在 dist/vendor/better-sqlite3，这里有 vendor 时回退加载。
 */
export function loadBetterSqlite3(): BetterSqlite3Ctor {
  try {
    return require("better-sqlite3") as BetterSqlite3Ctor
  } catch (firstError) {
    const vendorDir = join(dirname(fileURLToPath(import.meta.url)), "vendor", "better-sqlite3")
    if (!existsSync(vendorDir)) throw firstError
    return require(vendorDir) as BetterSqlite3Ctor
  }
}
