/**
 * 交互式安装引导的最小实现。
 *
 * 只询问四件事：模型 provider、API key、是否启用微信、是否启用图片能力。
 * 其余配置由模板给出默认值。API key 输入不回显。
 */
import { createInterface } from "node:readline/promises"
import type { InitPreferences, ModelProviderId } from "./config-groups.js"

const PROVIDER_CHOICES: Readonly<Record<string, ModelProviderId>> = {
  "1": "deepseek",
  "2": "minimax-cn",
  "3": "minimax-intl",
  "4": "anthropic",
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

function askHidden(question: string): Promise<string> {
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

function yes(question: string): Promise<boolean> {
  return ask(question).then((answer) => /^y(es)?$/i.test(answer))
}

export async function promptInitPreferences(): Promise<InitPreferences> {
  const choice =
    (await ask(
      "模型 provider：[1] DeepSeek [2] MiniMax 国内 [3] MiniMax 国际 [4] Anthropic（默认 1）：",
    )) || "1"
  const modelProvider = PROVIDER_CHOICES[choice] ?? "deepseek"
  const apiKey = await askHidden("API key（输入不回显，可留空稍后填写）：")
  const enableWechat = await yes("启用微信 iLink？[y/N]：")
  const enableMedia = await yes("启用图片能力？[y/N]：")
  return {
    modelProvider,
    ...(apiKey === "" ? {} : { apiKey }),
    enableWechat,
    enableMedia,
  }
}
