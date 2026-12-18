import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

export function copyDirectoryContents(source, target) {
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) {
    cpSync(join(source, name), join(target, name), { recursive: true })
  }
}

export function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) walkFiles(path, base, out)
    else if (stat.isFile()) out.push(relative(base, path))
  }
  return out
}

export function manifestHashOfDir(dir) {
  const files = walkFiles(dir).sort()
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file)
    hash.update("\0")
    hash.update(readFileSync(join(dir, file)))
    hash.update("\0")
  }
  return hash.digest("hex")
}

export function manifestOf(dir, targets = ["src", "tests", "package.json"]) {
  const files = []
  for (const target of targets) {
    const path = join(dir, target)
    if (!existsSync(path)) continue
    const stat = statSync(path)
    if (stat.isDirectory()) {
      for (const rel of walkFiles(path, dir)) files.push(rel)
    } else {
      files.push(target)
    }
  }
  files.sort()
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file)
    hash.update("\0")
    hash.update(readFileSync(join(dir, file)))
    hash.update("\0")
  }
  return { hash: hash.digest("hex"), files }
}

export function fileHashMap(dir, files) {
  const out = {}
  for (const file of files) {
    out[file] = createHash("sha256")
      .update(readFileSync(join(dir, file)))
      .digest("hex")
  }
  return out
}
