#!/usr/bin/env node
/**
 * 构建可部署的 CLI 产物。
 *
 * - 产物：cli/dist/index.js（ESM 单文件，包含 workspace 源码与第三方依赖）
 * - SQL：packages/persistence/src/migrations/*.sql 复制到 cli/dist/migrations/
 * - 运行：node cli/dist/index.js start
 */
import { build } from "esbuild"
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outDir = join(root, "cli/dist")
const migrationsSrc = join(root, "packages/persistence/src/migrations")
const migrationsOut = join(outDir, "migrations")

rmSync(outDir, { recursive: true, force: true })
mkdirSync(migrationsOut, { recursive: true })

await build({
  entryPoints: [join(root, "cli/src/index.ts")],
  outfile: join(outDir, "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // 第三方 CJS 依赖在 ESM 产物里可能调用 require()。
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  logLevel: "info",
})

writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n")

for (const name of readdirSync(migrationsSrc)) {
  if (name.endsWith(".sql")) {
    copyFileSync(join(migrationsSrc, name), join(migrationsOut, name))
  }
}

// PGlite 的 Emscripten 运行时按 locateFile 从产物目录加载这两个资源。
const persistenceRequire = createRequire(join(root, "packages/persistence/package.json"))
const pgliteDist = dirname(persistenceRequire.resolve("@electric-sql/pglite"))
for (const asset of ["postgres.data", "postgres.wasm"]) {
  copyFileSync(join(pgliteDist, asset), join(outDir, asset))
}

console.log(`built ${join(outDir, "index.js")}`)
