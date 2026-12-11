/**
 * 交互式提示的公共实现：普通输入与不回显输入。
 *
 * init --interactive 与 setup 共用，避免两套 TTY 处理逻辑漂移。
 */
import { createInterface } from "node:readline/promises"

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

export function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin
    const stdout = process.stdout
    stdout.write(question)
    const wasRaw = stdin.isRaw === true
    stdin.setRawMode?.(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    let value = ""
    const cleanup = (): void => {
      stdin.off("data", onData)
      stdin.setRawMode?.(wasRaw)
      stdin.pause()
    }
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          cleanup()
          stdout.write("\n")
          resolve(value)
          return
        }
        if (char === "\u0003") {
          cleanup()
          stdout.write("\n")
          process.exit(130)
        }
        if (char === "\u007f" || char === "\b") {
          if (value !== "") {
            value = value.slice(0, -1)
            stdout.write("\b \b")
          }
          continue
        }
        if (char >= " ") {
          value += char
          stdout.write("*")
        }
      }
    }
    stdin.on("data", onData)
  })
}
