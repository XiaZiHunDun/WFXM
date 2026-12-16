/**
 * 管家层无 key 网页检索工具。
 *
 * 与任务层 `web_search` 共用同一套 Playwright/Chromium 检索实现：
 * 不需要任何搜索 API key，部署环境联网且已安装 Chromium 即可。
 * 工具名保持稳定 `web_search`，不依赖 MCP + Firecrawl。
 */
import type { LLMTool } from "@butler/adapters"
import {
  createKeylessWebSearcher,
  formatWebSearchOutput,
  normalizeSearchInput,
  type KeylessWebSearcher,
} from "@butler/runtime/web/index.js"

export const WEB_SEARCH_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "web_search",
    description:
      "检索公开网页并返回标题、链接与摘要（无 key 浏览器检索，部署环境联网即可）。用户问最新信息、新闻、产品参数对比、价格或推荐时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词或问题。" },
        maxResults: { type: "number", description: "最多返回条数 1-10，默认 5。" },
      },
      required: ["query"],
    },
  },
]

export interface ButlerWebSearchTool {
  run(
    raw: Readonly<Record<string, unknown>>,
  ): Promise<
    { readonly ok: true; readonly output: string } | { readonly ok: false; readonly reason: string }
  >
}

export function makeWebSearchTool(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly searcher?: KeylessWebSearcher
}): ButlerWebSearchTool {
  const searcher = options.searcher ?? createKeylessWebSearcher({ env: options.env ?? process.env })
  return {
    async run(raw) {
      const input = normalizeSearchInput(raw)
      if (!input.ok) return { ok: false, reason: input.reason }
      const outcome = await searcher.search(input.query, input.maxResults)
      if (!outcome.ok) return { ok: false, reason: outcome.reason }
      return { ok: true, output: formatWebSearchOutput(outcome.results) }
    },
  }
}
