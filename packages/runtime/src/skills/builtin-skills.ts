/**
 * P14-C：内置 Skill 资产。
 *
 * 以 SKILL.md 原文形式维护，启动时用同一解析器校验，避免“ asset 格式漂移”。
 * 项目/用户目录里的同名 Skill 优先于内置版本（见 skill-registry.ts）。
 */
import { parseSkillFile, type ParsedSkill } from "./skill-parse.js"

const RAW_SKILLS: readonly string[] = [
  `---
name: code-review
description: 按 diff 做结构化代码审查，先读上下文再给结论。
when-to-use: 用户要求 review PR/diff，或提交前需要自查。
---

# 代码审查

1. 用 \`git diff\` / \`git diff --staged\` / \`gh pr diff\` 收集改动；不要切换分支。
2. 阅读改动文件及必要的调用方，确认行为与边界，不要只看 diff 片段。
3. 按以下结构输出，先给结论再给细节：
   - What it does：这次改动做了什么。
   - Good：值得保留的设计或修复。
   - Bad：会导致错误、回归或难以维护的问题（必须给文件与行号）。
   - Ugly：可读性、重复、命名、注释等非阻塞问题。
   - Tests：覆盖是否足够，缺哪些用例。
4. 默认只读；用户明确要求时才修改代码。
5. 重点检查：鉴权/权限、路径穿越、注入、并发、错误处理、资源释放、迁移可回滚。`,
  `---
name: release-check
description: 发布前检查清单，逐项运行并汇总通过/失败。
when-to-use: 准备发布、合并前门禁，或用户要求“发版前检查”。
---

# 发布检查

按顺序执行，任一项失败先报告，不要自动发布：

1. 依赖与构建：\`pnpm install --frozen-lockfile\`、\`pnpm typecheck\`。
2. 质量门禁：改动文件 \`eslint --max-warnings 0\`、相关单元测试、必要的集成测试。
3. 数据变更：迁移是否幂等、是否可回滚；备份与回填策略是否明确。
4. 配置与文档：新增 ENV 是否写入 \`docs/ENV.md\`；默认值是否安全。
5. 冒烟：启动服务并检查健康检查/关键路由。
6. 汇总：列出每一项的通过/失败与关键日志；失败时给出最小修复建议。

不要执行部署或推送，除非用户明确要求。`,
  `---
name: incident-triage
description: 线上故障定位，先缩小范围再给根因与止损方案。
when-to-use: 用户报告线上异常、报错、超时或数据不一致。
---

# 故障诊断

1. 明确现象：错误信息、影响范围、开始时间、最近一次正常时间。
2. 关联变更：\`git log --since\`、最近部署、配置变更、依赖升级。
3. 查证据：应用日志、网关日志、监控指标、数据库慢查询；不要凭猜测下结论。
4. 缩小范围：二分定位到模块/接口/数据；能复现就写最小复现。
5. 输出：
   - 结论：根因（不确定时明确写“疑似”与缺失证据）。
   - 止损：立即可做的回滚/熔断/降级。
   - 修复：最小改动与验证方式。
   - 跟进：监控、告警、回归测试。
6. 除非用户要求，不要直接改生产配置或执行高风险命令。`,
]

function loadBuiltin(raw: string): ParsedSkill {
  const parsed = parseSkillFile(raw)
  if (!parsed.ok) {
    throw new Error(`invalid builtin skill: ${parsed.reason}`)
  }
  return parsed.skill
}

export const BUILTIN_SKILLS: readonly ParsedSkill[] = RAW_SKILLS.map(loadBuiltin)
