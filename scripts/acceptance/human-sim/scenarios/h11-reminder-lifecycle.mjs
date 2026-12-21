import { addDays, formatDateCN, shanghaiToday } from "../lib/dates.mjs"
import { noRemainingReminderReply } from "../lib/text.mjs"

export default {
  id: "h11",
  title: "提醒全生命周期：创建、查询与取消",
  async run(ctx) {
    const { transcript, say } = ctx.conversation()
    const tomorrow = addDays(shanghaiToday(), 1)
    const tomorrowText = formatDateCN(tomorrow)
    await say(
      "H11-1 创建明天早9点提醒",
      "明天早上9点提醒我交房租",
      (text) =>
        /(提醒|已设置|已创建)/.test(text) &&
        /交房租/.test(text) &&
        /(9[:：]00|09[:：]00|9\s*点)/.test(text),
      "确认创建交房租提醒且时间为 9:00",
    )
    await say(
      "H11-2 查看提醒列表",
      "我有哪些提醒？",
      (text) => /交房租/.test(text) && /(9[:：]00|09[:：]00|9\s*点|提醒)/.test(text),
      "列表包含交房租提醒",
    )
    await say(
      "H11-3 取消交房租提醒",
      "把交房租的提醒取消掉",
      (text) => /交房租/.test(text) && /(取消|已取消|删除)/.test(text),
      "确认已取消交房租提醒",
    )
    await say(
      "H11-4 取消后确认无提醒",
      "现在还有提醒吗？",
      (text) => noRemainingReminderReply(text),
      "回答没有剩余提醒（允许提及交房租已取消）",
    )
    await ctx.recordSemantic(
      "H11J 提醒生命周期语义评审",
      "4 轮自然语言提醒管理对话",
      `需满足：根据当前日期将“明天早上9点”正确理解为明天（${tomorrowText}）上午9点并创建交房租提醒；查询列表能看到该提醒；按关键词取消成功；取消后列表为空/没有提醒；不编造其他提醒或未执行的操作。`,
      transcript.join("\n---\n"),
      `需满足：创建交房租提醒且时间合理（明天 ${tomorrowText} 上午9点）；列表可见；取消成功；取消后无该提醒；不编造。允许措辞差异。`,
    )
  },
}
