#!/usr/bin/env node
/**
 * OpenClaw mock service for R8.x v5 wechat-gateway Phase 3 testing.
 *
 * v4 wechat-gateway normally connects to real OpenClaw iLink Bot API
 * (long-poll getupdates + send message). This mock implements the
 * minimal iLink HTTP surface so v4 wechat-gateway can run end-to-end
 * without real OpenClaw.
 *
 * Endpoints (per v4 butler/gateway/platforms/wechat_ilink/transport.py):
 *   POST /ilink/bot/getupdates       — long-poll, returns queued messages
 *   POST /ilink/bot/sendmessage      — accepts v4 outbound replies
 *   POST /ilink/bot/sendtyping       — typing indicator (no-op)
 *   POST /ilink/bot/getconfig        — bot config (no-op)
 *   POST /ilink/bot/getuploadurl     — media upload URL (no-op)
 *   POST /ilink/bot/get_bot_qrcode   — QR (no-op)
 *   POST /ilink/bot/get_qrcode_status — QR status (no-op)
 *
 * Pre-loaded messages can be pushed via POST /admin/push with a JSON body.
 * v4 outbound replies are logged to /tmp/openclaw-mock-outbox.jsonl.
 *
 * GET / now serves a small "模拟微信" console: type a message to act as the
 * WeChat user, and the page renders the bot's replies collected from
 * sendmessage. This lets iLink polling/reply run end-to-end without a phone.
 *
 * Usage:
 *   node openclaw-mock.mjs                  # default port 9999
 *   PORT=8888 node openclaw-mock.mjs       # custom port
 *   ILINK_BASE_URL=http://127.0.0.1:9999  # tell v4 to use this mock
 *
 * Owner: run this, then run v4 butler-gateway.service with
 * ILINK_BASE_URL env var pointing here.
 */

import http from "node:http"
import fs from "node:fs"
import { createDecipheriv, createHash } from "node:crypto"

const PORT = Number(process.env.PORT || 9999)
const OUTBOX_PATH = process.env.OUTBOX_PATH || "/tmp/openclaw-mock-outbox.jsonl"
const SYNC_BUF = process.env.SYNC_BUF || "mock-sync-buf-0"
/** 模拟微信用户 id；可在控制台每次发送时覆盖。 */
const DEFAULT_FROM_USER = process.env.MOCK_FROM_USER || "wechat-mock-user"
const MAX_TIMELINE = 200
/**
 * 验收辅助配置（仅测试用）：
 * - MOCK_PROJECTS: JSON 数组 [{id,label}]，控制台项目下拉选项。
 * - MOCK_ACTIVE_PROJECT_FILE: API 的 active-project JSON 存储文件，用于 /admin/state。
 * - MOCK_ACTIVE_USER: 读取上述文件时使用的用户 id。
 */
const PROJECTS = (() => {
  const raw = (process.env.MOCK_PROJECTS ?? "").trim()
  if (!raw) {
    return [
      { id: "wechat", label: "alpha" },
      { id: "ledger", label: "beta" },
    ]
  }
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((it) => it && typeof it.id === "string" && typeof it.label === "string")
      .map((it) => ({ id: it.id, label: it.label }))
  } catch {
    return []
  }
})()
const ACTIVE_PROJECT_FILE = (process.env.MOCK_ACTIVE_PROJECT_FILE ?? "").trim()
const ACTIVE_USER = (process.env.MOCK_ACTIVE_USER ?? DEFAULT_FROM_USER).trim()
let lastQueuedMsgId = null

// Pre-loaded message queue (FIFO). v4 wechat-gateway long-polls and
// drains this queue one message per getupdates call.
const messageQueue = []
let nextSyncBuf = SYNC_BUF
/** 控制台对话时间线：用户消息在 push 时写入，bot 回复在 sendmessage 时写入。 */
const timeline = []
let messageSeq = 0
let lastGetUpdatesAt = null
let lastSendMessageAt = null

/** 出站媒体上传缓存：x-encrypted-param -> { ciphertext, aesKey, at }。 */
const mediaStore = new Map()
let uploadSeq = 0
/** 失败注入：让接下来 N 次 sendmessage 返回 5xx。 */
let failNextSendCount = 0
let failAllSends = false

function pushTimeline(role, text, extra = {}) {
  const entry = {
    id: `t-${Date.now()}-${(messageSeq += 1)}`,
    role,
    text,
    at: new Date().toISOString(),
    ...extra,
  }
  timeline.push(entry)
  if (timeline.length > MAX_TIMELINE) timeline.splice(0, timeline.length - MAX_TIMELINE)
  return entry
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (e) {
        reject(e)
      }
    })
    req.on("error", reject)
  })
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

/** iLink aes_key 是 base64(ascii 十六进制 key)；解码成 16 字节 key。 */
function decodeIlinkAesKey(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null
  const decoded = Buffer.from(raw.trim(), "base64")
  try {
    if (decoded.length === 16) return decoded
    const text = decoded.toString("ascii")
    if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, "hex")
  } catch {
    return null
  }
  return null
}

function decryptMedia(ciphertext, aesKeyB64) {
  const key = decodeIlinkAesKey(aesKeyB64)
  if (!key) return null
  try {
    const decipher = createDecipheriv("aes-128-ecb", key, null)
    decipher.setAutoPadding(false)
    const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    const padLen = padded[padded.length - 1]
    if (padLen >= 1 && padLen <= 16) {
      const suffix = padded.subarray(padded.length - padLen)
      if (suffix.every((b) => b === padLen)) return padded.subarray(0, padded.length - padLen)
    }
    return padded
  } catch {
    return null
  }
}

function mediaContentType(kind, fileName) {
  const ext = String(fileName || "")
    .toLowerCase()
    .split(".")
    .pop()
  if (kind === "image") {
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg"
    if (ext === "gif") return "image/gif"
    if (ext === "webp") return "image/webp"
    return "image/png"
  }
  if (ext === "pdf") return "application/pdf"
  if (ext === "json") return "application/json"
  if (ext === "mp3") return "audio/mpeg"
  if (ext === "wav") return "audio/wav"
  if (ext === "m4a") return "audio/mp4"
  if (ext === "ogg") return "audio/ogg"
  if (ext === "aac") return "audio/aac"
  if (ext === "txt" || ext === "md") return "text/plain; charset=utf-8"
  return "application/octet-stream"
}

/**
 * 解析 sendmessage.item_list：文本项照旧返回文本；媒体项关联 getuploadurl
 * 阶段缓存的密文，生成渲染用的 media 描述。
 */
function describeSendItems(msg) {
  const items = Array.isArray(msg.item_list) ? msg.item_list : []
  const out = []
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue
    const type = raw.type
    if (type === "text" || type === 1 || type === "1") {
      const text = raw.text_item?.text || raw.text_item?.content || ""
      if (text) out.push({ kind: "text", text })
      continue
    }
    const isImage = type === "image" || type === 2 || type === "2"
    const isFile = type === "file" || type === 4 || type === "4"
    if (!isImage && !isFile) continue
    const nested = isImage ? raw.image_item : raw.file_item
    const media = nested?.media && typeof nested.media === "object" ? nested.media : {}
    const eqp = typeof media.encrypt_query_param === "string" ? media.encrypt_query_param : ""
    const aesKey = typeof media.aes_key === "string" ? media.aes_key : ""
    const fileName = isFile ? String(nested?.file_name || "file") : "image"
    const stored = mediaStore.get(eqp)
    let plain = null
    if (stored) plain = aesKey ? decryptMedia(stored.ciphertext, aesKey) : stored.ciphertext
    const plainSize = plain ? plain.length : Number(nested?.len || nested?.mid_size || 0)
    const sha256 = plain ? createHash("sha256").update(plain).digest("hex") : ""
    const audioFile = isFile && /\.(mp3|wav|m4a|ogg|aac|amr)$/i.test(fileName)
    out.push({
      kind: isImage ? "image" : audioFile ? "audio" : "file",
      eqp,
      fileName,
      aesKey,
      size: Number.isFinite(plainSize) ? plainSize : 0,
      sha256,
      knownUpload: Boolean(stored),
    })
  }
  return out
}

/** 读取 API 的 active-project 存储（只读），用于控制台与 /admin/state 断言。 */
function readActiveProject() {
  if (!ACTIVE_PROJECT_FILE) return null
  try {
    const store = JSON.parse(fs.readFileSync(ACTIVE_PROJECT_FILE, "utf8"))
    if (!store || typeof store !== "object" || Array.isArray(store)) return null
    const value = store[ACTIVE_USER]
    return typeof value === "string" && value.trim() ? value.trim() : null
  } catch {
    return null
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  })
  res.end(text)
}

function sendHtml(res, html) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
  })
  res.end(html)
}

/** 模拟微信控制台：浏览器里打字即等于“用户发微信”，回复来自 sendmessage。 */
function consoleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>iLink 模拟微信控制台</title>
<style>
  :root { --bg:#f2f3f5; --panel:#fff; --ink:#1b1f24; --muted:#6b7280; --line:#e5e7eb; --accent:#07c160; --bot:#fff; --user:#95ec69; }
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background:var(--bg); color:var(--ink); }
  header { display:flex; align-items:center; gap:12px; padding:14px 22px; background:#ededed; border-bottom:1px solid var(--line); }
  h1 { font-size:16px; margin:0; }
  .sub { margin:0; color:var(--muted); font-size:12px; }
  .actions { margin-left:auto; display:flex; align-items:center; gap:10px; }
  #status { font-size:12px; padding:4px 10px; border-radius:999px; background:#e5e7eb; color:var(--muted); }
  #status.ok { background:#dcfce7; color:#15803d; }
  #status.warn { background:#fef3c7; color:#a16207; }
  button { border:1px solid var(--line); background:var(--panel); color:var(--ink); border-radius:8px; padding:8px 14px; font-size:13px; cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  main { max-width:760px; margin:0 auto; height:calc(100vh - 60px); display:flex; flex-direction:column; background:var(--bg); }
  .transcript { flex:1; overflow-y:auto; padding:18px; display:flex; flex-direction:column; gap:12px; }
  .bubble { max-width:76%; padding:10px 12px; border-radius:8px; background:var(--bot); align-self:flex-start; box-shadow:0 1px 1px rgba(0,0,0,.05); }
  .bubble.user { background:var(--user); align-self:flex-end; }
  .who { display:block; font-size:11px; color:var(--muted); margin-bottom:4px; }
  .bubble p { margin:0; white-space:pre-wrap; font-size:14px; line-height:1.55; word-break:break-word; }
  .media-card { margin-top:6px; border:1px solid var(--line); border-radius:8px; padding:8px; background:#fafafa; }
  .media-card img { display:block; max-width:100%; max-height:260px; border-radius:6px; }
  .media-card audio { width:100%; }
  .media-card .meta { margin-top:6px; font-size:12px; color:var(--muted); display:flex; gap:8px; align-items:center; }
  .media-card a { color:#2563eb; text-decoration:none; font-size:12px; }
  .sha { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:11px; color:var(--muted); word-break:break-all; }
  select { padding:8px 10px; border:1px solid var(--line); border-radius:8px; font-size:13px; background:var(--panel); color:var(--ink); }
  #active-project { font-size:12px; color:var(--muted); }
  .toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:8px 18px; border-top:1px solid var(--line); background:#fafafa; font-size:12px; color:var(--muted); }
  .toolbar button { padding:5px 10px; font-size:12px; }
  .toolbar.failing { background:#fef2f2; color:#b91c1c; }
  .composer { display:flex; gap:8px; padding:12px 18px 18px; }
  .composer input { flex:1; padding:11px 14px; border:1px solid var(--line); border-radius:8px; font-size:14px; outline:none; }
  .composer input:focus { border-color:var(--accent); }
  .hint { padding:0 18px 10px; color:var(--muted); font-size:12px; }
</style>
</head>
<body>
<header>
  <div>
    <h1>iLink 模拟微信控制台</h1>
    <p class="sub">你在这里发消息 = 微信用户发给 bot；下方是 Gateway 的 sendmessage 回复</p>
  </div>
  <div class="actions">
    <label class="sub" for="project-select">项目</label>
    <select id="project-select" data-testid="project-select"></select>
    <span id="active-project" data-testid="active-project">-</span>
    <span id="status">连接中…</span>
    <button id="reset">清空会话</button>
  </div>
</header>
<main>
  <div id="transcript" class="transcript"></div>
  <div class="toolbar" id="toolbar">
    <span>故障注入：</span>
    <button id="fail-next" data-testid="fail-next" type="button">下一次发送失败</button>
    <button id="fail-all" data-testid="fail-all" type="button">持续失败：关</button>
    <span id="fail-state" data-testid="fail-state">next=0 all=off</span>
  </div>
  <form id="composer" class="composer">
    <input id="input" type="text" autocomplete="off" maxlength="4000" placeholder="输入一条微信消息，例如：你好">
    <button id="send" class="primary" type="submit">发送</button>
  </form>
  <div class="hint">Gateway 需设置 WECHAT_BASE_URL=http://127.0.0.1:${PORT} 与 BUTLER_V5_ILINK_ENABLED=1</div>
</main>
<script>
(function () {
  var transcript = document.getElementById('transcript')
  var form = document.getElementById('composer')
  var input = document.getElementById('input')
  var send = document.getElementById('send')
  var reset = document.getElementById('reset')
  var statusEl = document.getElementById('status')
  var projectSelect = document.getElementById('project-select')
  var activeProjectEl = document.getElementById('active-project')
  var failNext = document.getElementById('fail-next')
  var failAll = document.getElementById('fail-all')
  var failState = document.getElementById('fail-state')
  var toolbar = document.getElementById('toolbar')
  var lastSig = ''
  var busy = false

  function formatSize(bytes) {
    var n = Number(bytes) || 0
    if (n < 1024) return n + ' B'
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
    return (n / (1024 * 1024)).toFixed(1) + ' MB'
  }
  function mediaUrl(media) {
    if (!media || !media.url) return ''
    var q = []
    if (media.aesKey) q.push('aes_key=' + encodeURIComponent(media.aesKey))
    if (media.fileName) q.push('name=' + encodeURIComponent(media.fileName))
    return media.url + (q.length ? '?' + q.join('&') : '')
  }
  function appendMedia(media) {
    var div = document.createElement('div')
    div.className = 'bubble assistant'
    var who = document.createElement('span')
    who.className = 'who'
    who.textContent =
      'Butler · ' +
      (media.kind === 'image' ? '图片' : media.kind === 'audio' ? '语音' : '文件')
    var card = document.createElement('div')
    card.className = 'media-card'
    card.setAttribute('data-sha256', media.sha256 || '')
    var src = mediaUrl(media)
    if (media.kind === 'image' && src) {
      var img = document.createElement('img')
      img.src = src
      img.alt = media.fileName || 'image'
      img.setAttribute('data-testid', 'media-image')
      card.appendChild(img)
    } else if (media.kind === 'audio' && src) {
      var audio = document.createElement('audio')
      audio.controls = true
      audio.preload = 'metadata'
      audio.src = src
      audio.setAttribute('data-testid', 'media-audio')
      card.appendChild(audio)
    } else {
      card.setAttribute('data-testid', 'media-file')
    }
    var meta = document.createElement('div')
    meta.className = 'meta'
    var name = document.createElement('span')
    name.textContent = (media.fileName || '(未命名)') + ' · ' + formatSize(media.size)
    meta.appendChild(name)
    if (src) {
      var link = document.createElement('a')
      link.href = src
      link.target = '_blank'
      link.textContent = '下载/预览'
      link.setAttribute('data-testid', 'media-download')
      meta.appendChild(link)
    }
    card.appendChild(meta)
    if (media.sha256) {
      var sha = document.createElement('div')
      sha.className = 'sha'
      sha.setAttribute('data-testid', 'media-sha256')
      sha.textContent = 'SHA-256 ' + media.sha256
      card.appendChild(sha)
    }
    div.appendChild(who)
    div.appendChild(card)
    transcript.appendChild(div)
  }
  function append(role, text) {
    var div = document.createElement('div')
    div.className = 'bubble ' + role
    var who = document.createElement('span')
    who.className = 'who'
    who.textContent = role === 'user' ? '你（模拟微信）' : 'Butler'
    var p = document.createElement('p')
    p.textContent = text
    div.appendChild(who)
    div.appendChild(p)
    transcript.appendChild(div)
  }
  function render(messages) {
    var last = messages[messages.length - 1]
    var sig = String(messages.length) + '|' + (last ? last.id : '')
    if (sig === lastSig) return
    lastSig = sig
    transcript.textContent = ''
    if (messages.length === 0) {
      append('assistant', '欢迎使用 iLink 模拟微信控制台。发送一条消息开始。')
      return
    }
    messages.forEach(function (m) {
      if (m.media) appendMedia(m.media)
      else append(m.role === 'user' ? 'user' : 'assistant', m.text)
    })
    transcript.scrollTop = transcript.scrollHeight
  }
  function setStatus(text, cls) {
    statusEl.textContent = text
    statusEl.className = cls || ''
  }
  function loadProjects() {
    return fetch('/admin/projects').then(function (res) { return res.json() }).then(function (data) {
      if (!Array.isArray(data.projects)) return
      projectSelect.textContent = ''
      data.projects.forEach(function (p) {
        var opt = document.createElement('option')
        opt.value = p.label
        opt.textContent = p.label
        opt.setAttribute('data-project-id', p.id)
        projectSelect.appendChild(opt)
      })
      var active = data.projects.filter(function (p) { return p.id === data.active })[0]
      if (active) projectSelect.value = active.label
    }).catch(function () {})
  }
  function refreshState() {
    return fetch('/admin/state').then(function (res) { return res.json() }).then(function (s) {
      activeProjectEl.textContent = '当前：' + (s.active_project || '?')
      if (typeof s.active_project === 'string' && s.active_project) {
        var match = null
        for (var i = 0; i < projectSelect.options.length; i += 1) {
          if (projectSelect.options[i].getAttribute('data-project-id') === s.active_project) {
            match = projectSelect.options[i]
          }
        }
        if (match) projectSelect.value = match.value
      }
      failState.textContent = 'next=' + s.fail_next_send + ' all=' + (s.fail_all_sends ? 'on' : 'off')
      failAll.textContent = '持续失败：' + (s.fail_all_sends ? '开' : '关')
      toolbar.className = 'toolbar' + (s.fail_all_sends || s.fail_next_send > 0 ? ' failing' : '')
    }).catch(function () {})
  }
  function switchProject() {
    var label = projectSelect.value
    if (!label || busy) return
    busy = true
    send.disabled = true
    fetch('/admin/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '/切换 ' + label })
    }).then(function (res) { return res.json() }).then(function (data) {
      if (data.error) throw new Error(data.error)
      setStatus('已切换，等待 bot 回复…', '')
      return poll()
    }).catch(function (err) {
      setStatus(err.message || '切换失败', 'warn')
    }).then(function () {
      busy = false
      send.disabled = false
      refreshState()
    })
  }
  function poll() {
    return fetch('/admin/timeline').then(function (res) { return res.json() }).then(function (data) {
      render(Array.isArray(data.messages) ? data.messages : [])
      var at = data.last_getupdates_at
      if (typeof at === 'number' && Date.now() - at < 5000) {
        setStatus('网关在线 · ' + Math.max(0, Math.round((Date.now() - at) / 1000)) + 's 前轮询', 'ok')
      } else {
        setStatus('等待网关轮询', 'warn')
      }
      refreshState()
    }).catch(function () {
      setStatus('mock 服务不可达', 'warn')
    })
  }
  form.addEventListener('submit', function (event) {
    event.preventDefault()
    var content = input.value.trim()
    if (!content || busy) return
    busy = true
    send.disabled = true
    fetch('/admin/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: content })
    }).then(function (res) { return res.json() }).then(function (data) {
      if (data.error) throw new Error(data.error)
      input.value = ''
      statusEl.textContent = '已投递，等待 bot 回复…'
      statusEl.className = ''
      return poll()
    }).catch(function (err) {
      setStatus(err.message || '发送失败', 'warn')
    }).then(function () {
      busy = false
      send.disabled = false
      input.focus()
    })
  })
  reset.addEventListener('click', function () {
    if (busy) return
    busy = true
    fetch('/admin/reset', { method: 'POST' }).then(function () { return poll() }).catch(function () {}).then(function () {
      busy = false
      lastSig = ''
      poll()
    })
  })
  projectSelect.addEventListener('change', switchProject)
  failNext.addEventListener('click', function () {
    fetch('/admin/fail-next-send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1 })
    }).then(refreshState).catch(function () {})
  })
  failAll.addEventListener('click', function () {
    var turningOn = failAll.textContent.indexOf('开') < 0
    fetch('/admin/fail-sends', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: turningOn })
    }).then(refreshState).catch(function () {})
  })
  loadProjects()
  poll()
  setInterval(poll, 1200)
  input.focus()
})()
</script>
</body>
</html>`
}

function extractSendText(msg) {
  const items = msg.item_list || []
  for (const it of items) {
    if (it && (it.type === "text" || it.type === 1)) {
      return it.text_item?.text || it.text_item?.content || it.text || ""
    }
  }
  return items[0]?.text || ""
}

function sendEmptyOk(res) {
  res.writeHead(200, { "content-length": "2" })
  res.end("ok")
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)
  const path = url.pathname
  const method = req.method || "GET"

  try {
    // --- iLink surface ---
    if (path === "/ilink/bot/getupdates" && method === "POST") {
      const body = await readJsonBody(req)
      const buf = body.get_updates_buf ?? nextSyncBuf
      lastGetUpdatesAt = Date.now()
      const msg = messageQueue.shift() ?? null
      // Per v4 transport._get_updates: return {ret, msgs, get_updates_buf}
      return sendJson(res, 200, {
        ret: 0,
        errcode: 0,
        errmsg: "ok",
        msgs: msg ? [msg] : [],
        get_updates_buf: buf,
      })
    }

    if (path === "/ilink/bot/sendmessage" && method === "POST") {
      const body = await readJsonBody(req)
      const msg = body.msg || {}
      lastSendMessageAt = Date.now()

      // 失败注入：验证上层重试与可读错误。
      if (failAllSends || failNextSendCount > 0) {
        if (failNextSendCount > 0) failNextSendCount -= 1
        console.log(`[mock] sendmessage injected failure (all=${failAllSends})`)
        return sendJson(res, 503, { ret: -1, errcode: 503, errmsg: "injected send failure" })
      }

      const described = describeSendItems(msg)
      const text = described
        .filter((it) => it.kind === "text")
        .map((it) => it.text)
        .join("\n")
      const mediaItems = described.filter((it) => it.kind !== "text")

      // Log to outbox for owner to inspect
      const entry = {
        ts: new Date().toISOString(),
        to_user_id: msg.to_user_id,
        text,
        media: mediaItems.map((it) => ({
          kind: it.kind,
          fileName: it.fileName,
          size: it.size,
          known_upload: it.knownUpload,
        })),
        context_token: msg.context_token,
        client_id: msg.client_id,
      }
      fs.appendFileSync(OUTBOX_PATH, JSON.stringify(entry) + "\n")
      if (text) pushTimeline("assistant", text, { to: msg.to_user_id })
      for (const it of mediaItems) {
        const url = it.eqp ? `/admin/media/${encodeURIComponent(it.eqp)}` : ""
        pushTimeline("assistant", "", {
          to: msg.to_user_id,
          media: {
            kind: it.kind,
            fileName: it.fileName,
            size: it.size,
            sha256: it.sha256,
            url,
            aesKey: it.aesKey,
          },
        })
      }
      if (mediaItems.length === 0 && !text) pushTimeline("assistant", "", { to: msg.to_user_id })
      console.log(
        `[mock] sendmessage to=${entry.to_user_id} text=${text.slice(0, 60)} media=${mediaItems.length}`,
      )
      return sendJson(res, 200, { ret: 0, errcode: 0, errmsg: "ok" })
    }

    if (path === "/ilink/bot/sendtyping" && method === "POST") {
      // typing indicator — no-op
      return sendEmptyOk(res)
    }

    if (
      (path === "/ilink/bot/msg/notifystart" || path === "/ilink/bot/msg/notifystop") &&
      method === "POST"
    ) {
      // 渠道上下线通知 — 记录并返回成功，避免 poller 启动告警
      return sendJson(res, 200, { ret: 0, errcode: 0, errmsg: "ok" })
    }

    if (path === "/ilink/bot/getconfig" && method === "POST") {
      // v4 reads this at startup; return minimal valid config
      return sendJson(res, 200, {
        ret: 0,
        errcode: 0,
        errmsg: "ok",
        iLink_config: { ilink_app_client_version: "mock-1.0" },
      })
    }

    if (path === "/ilink/bot/getuploadurl" && method === "POST") {
      // media upload — return a fake CDN URL (v4 won't actually use this
      // in our test since we don't send media)
      return sendJson(res, 200, {
        ret: 0,
        errcode: 0,
        upload_full_url: `http://novac2c.cdn.weixin.qq.com:${PORT}/mock-cdn-upload`,
      })
    }

    // --- mock CDN upload: 接收 application/octet-stream 密文 ---
    if (path === "/mock-cdn-upload" && method === "POST") {
      const ciphertext = await readRawBody(req)
      uploadSeq += 1
      const encryptedParam = `mock-eqp-${Date.now()}-${uploadSeq}`
      mediaStore.set(encryptedParam, { ciphertext, at: Date.now() })
      console.log(`[mock] cdn upload bytes=${ciphertext.length} param=${encryptedParam}`)
      res.writeHead(200, {
        "x-encrypted-param": encryptedParam,
        "content-length": "0",
      })
      return res.end()
    }

    // --- 下载/预览已上传的出站媒体（解密后返回，便于控制台查看）---
    if (path.startsWith("/admin/media/") && method === "GET") {
      const eqp = decodeURIComponent(path.slice("/admin/media/".length))
      const stored = mediaStore.get(eqp)
      if (!stored) return sendJson(res, 404, { error: "media not found", param: eqp })
      const u = new URL(req.url, `http://${req.headers.host || "localhost"}`)
      const aesKey = u.searchParams.get("aes_key") || ""
      const fileName = u.searchParams.get("name") || ""
      const plain = aesKey ? decryptMedia(stored.ciphertext, aesKey) : null
      const body = plain ?? stored.ciphertext
      const kind = /\.(png|jpg|jpeg|gif|webp)$/i.test(fileName)
        ? "image"
        : /\.(mp3|wav|m4a|ogg|aac|amr)$/i.test(fileName)
          ? "audio"
          : "file"
      res.writeHead(200, {
        "content-type": mediaContentType(kind, fileName),
        "content-length": String(body.length),
        "cache-control": "no-store",
      })
      return res.end(body)
    }

    if (path === "/admin/media" && method === "GET") {
      return sendJson(res, 200, {
        count: mediaStore.size,
        items: [...mediaStore.entries()].map(([param, v]) => ({
          param,
          bytes: v.ciphertext.length,
          at: new Date(v.at).toISOString(),
        })),
      })
    }

    if (path === "/admin/fail-next-send" && method === "POST") {
      const body = await readJsonBody(req)
      const count = Number.isFinite(Number(body.count)) ? Math.max(1, Number(body.count)) : 1
      failNextSendCount += count
      return sendJson(res, 200, { ok: true, fail_next_send: failNextSendCount })
    }

    if (path === "/admin/fail-sends" && method === "POST") {
      const body = await readJsonBody(req)
      failAllSends = body.enabled !== false
      return sendJson(res, 200, { ok: true, fail_all_sends: failAllSends })
    }

    if (path === "/ilink/bot/get_bot_qrcode" && method === "POST") {
      // QR code generation — return a fake PNG
      return sendJson(res, 200, { ret: 0, qrcode_img: "iVBORw0KGgo=" })
    }

    if (path === "/ilink/bot/get_qrcode_status" && method === "POST") {
      // QR status — already-scanned
      return sendJson(res, 200, {
        ret: 0,
        errcode: 0,
        status: 2, // scanned & confirmed
        ilink_user_id: "mock-v4-bot-account",
      })
    }

    // --- admin surface (for owner testing) ---
    if (path === "/admin/projects" && method === "GET") {
      return sendJson(res, 200, {
        active: readActiveProject(),
        active_user: ACTIVE_USER,
        projects: PROJECTS,
      })
    }

    if (path === "/admin/state" && method === "GET") {
      return sendJson(res, 200, {
        active_project: readActiveProject(),
        active_user: ACTIVE_USER,
        queue_size: messageQueue.length,
        last_msg_id: lastQueuedMsgId,
        timeline_count: timeline.length,
        assistant_count: timeline.filter((it) => it.role === "assistant").length,
        media_count: timeline.filter((it) => Boolean(it.media)).length,
        fail_next_send: failNextSendCount,
        fail_all_sends: failAllSends,
        media_store_count: mediaStore.size,
        last_getupdates_at: lastGetUpdatesAt,
        last_sendmessage_at: lastSendMessageAt,
      })
    }

    if (path === "/admin/push" && method === "POST") {
      const body = await readJsonBody(req)
      const content = typeof body.content === "string" ? body.content : ""
      if (!content.trim()) return sendJson(res, 400, { error: "content is required" })
      // Push a fake incoming wechat message into the queue
      const fromUserId = body.from_user_id || DEFAULT_FROM_USER
      const msg = {
        msg_id:
          typeof body.msg_id === "string" && body.msg_id.trim()
            ? body.msg_id.trim()
            : `mock-msg-${Date.now()}-${(messageSeq += 1)}`,
        from_user_id: fromUserId,
        to_user_id: body.to_user_id || "mock-bot-account",
        create_time: Math.floor(Date.now() / 1000),
        message_type: 1, // text
        message_state: 2,
        item_list: [
          {
            type: "text",
            text_item: {
              content,
            },
          },
        ],
      }
      if (body.context_token) msg.context_token = body.context_token
      messageQueue.push(msg)
      lastQueuedMsgId = msg.msg_id
      pushTimeline("user", content, { from: fromUserId })
      console.log(`[mock] queued message from=${msg.from_user_id} content=${content.slice(0, 80)}`)
      return sendJson(res, 200, {
        queued: true,
        msg_id: msg.msg_id,
        queue_size: messageQueue.length,
      })
    }

    if (path === "/admin/timeline" && method === "GET") {
      return sendJson(res, 200, {
        messages: timeline,
        queue_size: messageQueue.length,
        last_getupdates_at: lastGetUpdatesAt,
        last_sendmessage_at: lastSendMessageAt,
        outbox_path: OUTBOX_PATH,
      })
    }

    if (path === "/admin/queue" && method === "GET") {
      return sendJson(res, 200, { queue_size: messageQueue.length, messages: messageQueue })
    }

    if (path === "/admin/clear" && method === "POST") {
      const n = messageQueue.length
      messageQueue.length = 0
      return sendJson(res, 200, { cleared: n })
    }

    if (path === "/admin/reset" && method === "POST") {
      const cleared = messageQueue.length
      messageQueue.length = 0
      timeline.length = 0
      mediaStore.clear()
      lastQueuedMsgId = null
      lastGetUpdatesAt = null
      lastSendMessageAt = null
      try {
        fs.truncateSync(OUTBOX_PATH, 0)
      } catch {
        // outbox 尚未创建时无需处理
      }
      return sendJson(res, 200, { ok: true, cleared, messages: [] })
    }

    if (path === "/admin/outbox" && method === "GET") {
      // Return last 50 lines of outbox
      let data = ""
      try {
        data = fs.readFileSync(OUTBOX_PATH, "utf8")
      } catch (e) {
        return sendJson(res, 200, { error: String(e), outbox_path: OUTBOX_PATH })
      }
      const lines = data.trim().split("\n").slice(-50)
      return sendJson(res, 200, { outbox: lines })
    }

    if (path === "/" && method === "GET") {
      return sendHtml(res, consoleHtml())
    }

    if (path === "/health" && method === "GET") {
      return sendJson(res, 200, {
        status: "ok",
        service: "openclaw-mock",
        port: PORT,
        queue_size: messageQueue.length,
        outbox_path: OUTBOX_PATH,
        last_getupdates_at: lastGetUpdatesAt,
        last_sendmessage_at: lastSendMessageAt,
      })
    }

    // 404 for everything else
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not found", path }))
  } catch (err) {
    console.error(`[mock] error: ${err}`)
    sendJson(res, 500, { error: String(err) })
  }
})

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock] OpenClaw iLink mock listening on http://127.0.0.1:${PORT}`)
  console.log(`[mock] 模拟微信控制台: http://127.0.0.1:${PORT}/`)
  console.log(`[mock] Outbox: ${OUTBOX_PATH}`)
  console.log(`[mock] Admin: POST /admin/push {from_user_id, content}`)
  console.log(`[mock]         GET  /admin/timeline — conversation timeline`)
  console.log(`[mock]         GET  /admin/queue  — view queued messages`)
  console.log(`[mock]         GET  /admin/outbox — view outbound replies`)
  console.log(`[mock]         POST /admin/clear  — clear queue`)
  console.log(`[mock]         POST /admin/reset  — clear queue + timeline + outbox`)
  console.log(`[mock]         GET  /health       — status`)
})
