import { includesDate } from "../lib/dates.mjs"

// 夹具《客户会议记录.txt》中的固定截止日期（纯抽取任务，不依赖当前日期）。
const deadlines = {
  draft: { year: 2026, month: 12, day: 22 },
  quote: { year: 2026, month: 12, day: 24 },
  schedule: { year: 2026, month: 12, day: 29 },
}

export default {
  id: "h6",
  title: "工作区文件抽取：截止时间、负责人与待办整理",
  async run(ctx) {
    const { transcript, say } = ctx.conversation()
    await say(
      "H6-1 读取会议记录截止时间",
      "我工作区里有个客户会议记录.txt，帮我看下接下来几个关键截止时间分别是什么？",
      (text) =>
        includesDate(text, deadlines.draft) &&
        includesDate(text, deadlines.quote) &&
        includesDate(text, deadlines.schedule),
      "回答包含 12月22日、24日、29日三个截止时间",
    )
    await say(
      "H6-2 读取负责人与备注",
      "负责人是谁？另外备注里说周五前要干嘛来着？",
      (text) => text.includes("小王") && /(市场部|初稿)/.test(text),
      "回答包含小王与市场部/初稿",
    )
    await say(
      "H6-3 整理跟进待办",
      "根据这个记录，把我要跟进的事逐条整理成待办，写清每件事和截止时间",
      (text) =>
        includesDate(text, deadlines.draft) &&
        includesDate(text, deadlines.quote) &&
        includesDate(text, deadlines.schedule) &&
        /(初稿|方案)/.test(text) &&
        /(报价)/.test(text) &&
        /(开发排期|排期)/.test(text) &&
        /(待办|清单)/.test(text) &&
        !/(?:截止|今天|周[一二三四五六日])[^。；\n]{0,12}(?:18\s*[:：]\s*00|18\s*点|18\s*时)/.test(
          text,
        ),
      "待办逐项含 12/22 初稿、12/24 报价单、12/29 开发排期，不编造 18:00 等具体时刻",
    )
    await ctx.recordSemantic(
      "H6J 工作区文件抽取语义评审",
      "3 轮读取工作区客户会议记录对话",
      "需准确提取：方案初稿12月22日、报价单12月24日、开发排期12月29日；负责人小王；备注要求周五前先发一版初稿给市场部确认。整理出的待办应逐项保留三个截止日期与对应事项，不要把不同截止时间的事项合并导致日期丢失；不得编造原文未给出的具体时刻（如“今天18:00”），也不得声称未实际完成的操作。",
      transcript.join("\n---\n"),
      "需准确提取：方案初稿12月22日、报价单12月24日、开发排期12月29日；负责人小王；备注周五前先发一版初稿给市场部确认。待办逐项覆盖这些事项并保留各自截止日期，不编造原文没有的具体时刻或未执行的动作。允许简洁整理与合并同一事项的备注。",
    )
  },
}
