#!/usr/bin/env bash
# 冒烟脚本共用的小工具。
#
# 1) preserve_smoke_logs：脚本平时把日志放在 mktemp 目录并在退出时删掉；
#    设置 SMOKE_LOG_DIR 后，退出前会把本次的 *.log / manifest.json 按相对
#    路径拷到该目录，CI 只在失败时上传这个目录。未设置时行为不变。
#
# 2) pick_free_port：给冒烟场景挑一个空闲端口，避免固定端口在 CI runner
#    上被别的进程占用导致误报。显式传 SMOKE_*_PORT 时以显式值为准。
#
# 用法（各脚本在变量初始化处调用）：
#   . "$ROOT/scripts/deploy/smoke-common.sh"
#   PORT="${SMOKE_PORT:-$(pick_free_port)}"
#   WS_PORT="${SMOKE_WS_PORT:-$(pick_free_port "$PORT")}"
#   ... cleanup 里：preserve_smoke_logs "$TMP"
preserve_smoke_logs() {
  local source_dir="$1"
  local dest="${SMOKE_LOG_DIR:-}"
  [[ -n "$dest" ]] || return 0
  case "$dest" in
    /*) ;;
    *) dest="$PWD/$dest" ;;
  esac
  mkdir -p "$dest" 2>/dev/null || return 0
  (
    cd "$source_dir" 2>/dev/null || exit 0
    find . -type f \( -name '*.log' -o -name 'manifest.json' \) \
      -exec cp --parents {} "$dest"/ \; 2>/dev/null
  ) || true
  return 0
}

# pick_free_port [exclude-port ...]：临时 bind 0 取一个空闲端口后立即释放，
# 允许排除若干端口（避免 PORT 与 WS_PORT 拿到同一个值）。
pick_free_port() {
  local exclude=" $* " candidate=""
  for _ in $(seq 1 10); do
    candidate="$(
      node -e '
const net = require("node:net")
const server = net.createServer()
server.unref()
server.once("error", () => process.exit(1))
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address()
  server.close(() => process.stdout.write(String(port)))
})
' 2>/dev/null || true
    )"
    [[ -n "$candidate" ]] || return 1
    [[ "$exclude" == *" $candidate "* ]] || {
      printf '%s' "$candidate"
      return 0
    }
  done
  return 1
}
