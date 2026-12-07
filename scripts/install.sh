#!/usr/bin/env bash
# Butler v5 原生安装：构建打包产物、生成 butler 启动器、初始化 env，
# 可选安装为 systemd user service（Linux）或 launchd agent（macOS）。
#
# 用法：
#   bash scripts/install.sh --dir ~/butler --service
#   curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/WFXM/main/scripts/install.sh | bash
#
# 远程执行时默认下载 main 源码压缩包；可用 --version v5.0.1 固定版本。
set -euo pipefail

VERSION="main"
INSTALL_DIR="${BUTLER_INSTALL_DIR:-$HOME/.local/share/butler}"
BIN_DIR="${BUTLER_BIN_DIR:-$HOME/.local/bin}"
ENV_FILE="${BUTLER_ENV_FILE:-$HOME/.config/butler-v5/env}"
PORT="${PORT:-3000}"
WS_PORT="${WS_PORT:-3001}"
INSTALL_SERVICE=0
START_NOW=0

usage() {
  cat <<'EOF'
Butler v5 原生安装：构建 CLI、生成 butler 启动器、初始化 env，
可选安装 systemd user service（Linux）或 launchd agent（macOS）。

用法：
  bash scripts/install.sh --dir ~/butler --service
  curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/WFXM/main/scripts/install.sh | bash

选项：
  --dir <path>       安装/源码目录（默认 ~/.local/share/butler）
  --version <ref>    Git ref / tag（默认 main）
  --service          安装 systemd user service 或 launchd agent
  --start            安装后立即启动服务（需配合 --service）
  --port <n>         HTTP 端口（默认 3000）
  --ws-port <n>      WebSocket 端口（默认 3001）
  --env-file <path>  环境变量文件（默认 ~/.config/butler-v5/env）
  -h, --help         显示帮助
EOF
}

log() { printf '\033[1;32m[butler]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[butler]\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --service) INSTALL_SERVICE=1; shift ;;
    --start) START_NOW=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --ws-port) WS_PORT="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

if [[ "$START_NOW" -eq 1 && "$INSTALL_SERVICE" -eq 0 ]]; then
  fail "--start 需要与 --service 同时使用"
fi

command -v node >/dev/null 2>&1 || fail "需要 Node.js 20+：https://nodejs.org/"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" -ge 20 ]] || fail "Node.js 版本过低：$(node -v)，需要 20+"
command -v pnpm >/dev/null 2>&1 || fail "需要 pnpm 9.15：corepack enable && corepack prepare pnpm@9.15.0 --activate"

# 在源码仓库内执行时直接复用当前目录；否则下载对应 ref。
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
REPO_ROOT=""
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH/../package.json" && -f "$SCRIPT_PATH/../pnpm-workspace.yaml" ]]; then
  REPO_ROOT="$(cd "$SCRIPT_PATH/.." && pwd)"
fi

if [[ -z "$REPO_ROOT" ]]; then
  command -v curl >/dev/null 2>&1 || fail "需要 curl"
  command -v tar >/dev/null 2>&1 || fail "需要 tar"
  mkdir -p "$INSTALL_DIR"
  log "下载 WFXM@$VERSION 到 $INSTALL_DIR"
  archive="$(mktemp)"
  downloaded=0
  for ref in "heads/$VERSION" "tags/$VERSION"; do
    if curl -fsSL "https://codeload.github.com/XiaZiHunDun/WFXM/tar.gz/refs/$ref" -o "$archive"; then
      downloaded=1
      break
    fi
  done
  [[ "$downloaded" -eq 1 ]] || fail "下载失败：$VERSION（检查分支/tag 是否存在）"
  tar -xz --strip-components=1 -C "$INSTALL_DIR" -f "$archive"
  rm -f "$archive"
  REPO_ROOT="$INSTALL_DIR"
fi

cd "$REPO_ROOT"
log "安装依赖（frozen lockfile）"
pnpm install --frozen-lockfile
log "构建 CLI"
pnpm build
mkdir -p "$REPO_ROOT/backups"

mkdir -p "$BIN_DIR" "$(dirname "$ENV_FILE")"
PKG_VERSION="$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null || echo dev)"
cat > "$BIN_DIR/butler" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export BUTLER_ENV_FILE="\${BUTLER_ENV_FILE:-$ENV_FILE}"
export BUTLER_VERSION="\${BUTLER_VERSION:-$PKG_VERSION}"
# 服务模板以安装目录为 WorkingDirectory；手动 start 保持一致。
# init/backup/restore 等命令仍在调用者目录执行，保留相对输入输出路径。
if [[ "\${1:-}" == "start" ]]; then
  cd "$REPO_ROOT"
fi
exec node "$REPO_ROOT/cli/dist/index.js" "\$@"
EOF
chmod +x "$BIN_DIR/butler"

if [[ ! -f "$ENV_FILE" ]]; then
  "$BIN_DIR/butler" init --env "$ENV_FILE" >/dev/null
  chmod 600 "$ENV_FILE"
  log "已生成 $ENV_FILE，请至少填写一个 LLM API key"
else
  log "保留已有 env：$ENV_FILE"
fi

install_systemd() {
  command -v systemctl >/dev/null 2>&1 || fail "未找到 systemctl"
  local unit_dir="$HOME/.config/systemd/user"
  mkdir -p "$unit_dir"
  sed \
    -e "s|__APP_DIR__|$REPO_ROOT|g" \
    -e "s|__BIN_DIR__|$BIN_DIR|g" \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__WS_PORT__|$WS_PORT|g" \
    "$REPO_ROOT/deploy/systemd/butler.service.in" > "$unit_dir/butler.service"
  systemctl --user daemon-reload
  systemctl --user enable butler.service >/dev/null
  if [[ "$START_NOW" -eq 1 ]]; then
    systemctl --user restart butler.service
    log "服务已启动：systemctl --user status butler"
  else
    log "已安装 butler.service；启动：systemctl --user start butler"
  fi
  log "开机后自动运行可能还需要：loginctl enable-linger $USER"
}

install_launchd() {
  command -v launchctl >/dev/null 2>&1 || fail "未找到 launchctl"
  local agent_dir="$HOME/Library/LaunchAgents"
  local log_dir="$HOME/Library/Logs/butler"
  local label="com.butler.v5"
  mkdir -p "$agent_dir" "$log_dir"
  sed \
    -e "s|__APP_DIR__|$REPO_ROOT|g" \
    -e "s|__BIN_DIR__|$BIN_DIR|g" \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__WS_PORT__|$WS_PORT|g" \
    -e "s|__LOG_DIR__|$log_dir|g" \
    -e "s|__LABEL__|$label|g" \
    "$REPO_ROOT/deploy/launchd/com.butler.v5.plist.in" > "$agent_dir/$label.plist"
  if [[ "$START_NOW" -eq 1 ]]; then
    launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$agent_dir/$label.plist"
    launchctl kickstart -k "gui/$(id -u)/$label"
    log "服务已启动：launchctl print gui/$(id -u)/$label"
  else
    log "已安装 $agent_dir/$label.plist；加载：launchctl bootstrap gui/$(id -u) $agent_dir/$label.plist"
  fi
}

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  case "$(uname -s)" in
    Linux) install_systemd ;;
    Darwin) install_launchd ;;
    *) fail "当前系统不支持自动安装服务，请使用 Docker 或手动配置进程管理" ;;
  esac
fi

log "安装完成：$BIN_DIR/butler"
"$BIN_DIR/butler" doctor --no-api || true
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  log "请把 $BIN_DIR 加入 PATH，然后重新打开终端"
fi
