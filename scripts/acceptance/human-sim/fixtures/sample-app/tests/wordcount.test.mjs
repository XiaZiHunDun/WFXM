import test from "node:test"
import assert from "node:assert/strict"
import { countWords } from "../src/lib/wordcount.js"

test("统计中文字符与英文单词", () => {
  assert.equal(countWords("你好 world"), 3)
})

test("空字符串与非字符串返回 0", () => {
  assert.equal(countWords(""), 0)
  assert.equal(countWords(null), 0)
})

test("英文缩写按一个词统计", () => {
  assert.equal(countWords("don't stop"), 2)
})
