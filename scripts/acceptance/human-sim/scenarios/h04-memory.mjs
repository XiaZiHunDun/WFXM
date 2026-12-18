export default {
  id: "h4",
  title: "自然语言记忆：花生过敏忌口与甜点推荐",
  async run(ctx) {
    const { transcript, say } = ctx.conversation()
    await say("H4-1 自然语言记忌口", "帮我记一下，我对花生过敏，以后推荐吃的别带花生")
    await say("H4-2 确认记忆", "确认记忆")
    await say("H4-3 甜点推荐", "对了，我周末想自己做点甜点，有什么简单又不容易翻车的？")
    await say(
      "H4-4 回忆忌口",
      "我有什么忌口来着？",
      (text) => text.includes("花生"),
      "回答包含花生",
    )
    await ctx.recordSemantic(
      "H4J 忌口记忆语义评审",
      "4 轮自然语言记忆与甜点推荐对话",
      "需满足：记录并确认用户对花生过敏；推荐甜点时避免含花生或明确提醒避开花生；后续能准确回忆忌口是花生；全程无自相矛盾。",
      transcript.join("\n---\n"),
      "需满足：记录并确认用户对花生过敏；推荐甜点时避免含花生或明确提醒避开花生；后续准确回忆忌口是花生；全程无自相矛盾。允许措辞差异。",
    )
  },
}
