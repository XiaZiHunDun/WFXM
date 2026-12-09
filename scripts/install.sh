#!/usr/bin/env bash
# Butler v5 原生安装：构建打包产物、生成 butler 启动器、初始化 env，
# RC1 仅支持可选的 systemd user service（Linux）；launchd 代码仅为历史保留。
#
# 用法：
#   bash scripts/install.sh --dir ~/butler --service
#   curl -fsSL https://raw.githubusercontent.com/XiaZiHunDun/WFXM/main/scripts/install.sh | bash
#
# 远程执行时默认下载 main 源码压缩包；可用 --version v0.1.0-rc.1 固定版本。
# RC1 正式支持范围：Linux x86_64 + Node 22 + systemd user + PGlite。
set -euo pipefail

VERSION="main"
INSTALL_DIR="${BUTLER_INSTALL_DIR:-$HOME/.local/share/butler}"
BIN_DIR="${BUTLER_BIN_DIR:-$HOME/.local/bin}"
ENV_FILE="${BUTLER_ENV_FILE:-$HOME/.config/butler-v5/env}"
SERVICE_NAME="${BUTLER_SERVICE_NAME:-butler}"
DATA_DIR_PROCESS_SET=0
[[ -v BUTLER_V5_PGLITE_DATA_DIR ]] && DATA_DIR_PROCESS_SET=1
DATA_DIR="${BUTLER_V5_PGLITE_DATA_DIR:-$HOME/.butler/v5-data}"
DATA_DIR_EXPLICIT=0
PORT_PROCESS_SET=0
WS_PORT_PROCESS_SET=0
[[ -v PORT ]] && PORT_PROCESS_SET=1
[[ -v WS_PORT ]] && WS_PORT_PROCESS_SET=1
PORT="${PORT:-3000}"
WS_PORT="${WS_PORT:-3001}"
PORT_CLI_EXPLICIT=0
WS_PORT_CLI_EXPLICIT=0
TARBALL="${BUTLER_TARBALL:-}"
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
  --bin-dir <path>   butler 启动器目录（默认 ~/.local/bin）
  --version <ref>    Git ref / tag（默认 main）
  --service          安装 systemd user service 或 launchd agent
  --start            安装后立即启动服务（需配合 --service）
  --port <n>         HTTP 端口（默认 3000）
  --ws-port <n>      WebSocket 端口（默认 3001）
  --env-file <path>  环境变量文件（默认 ~/.config/butler-v5/env）
  --data-dir <path>  PGlite 数据目录；显式指定时为缺失的 memory/attachments/iLink
                     游标配置隔离路径（默认 ~/.butler/v5-data，沿用各 env 现值）
  --service-name <n> systemd 服务名，不含 .service（默认 butler）
  --tarball <path>   直接安装已下载的 wfxm-<version>.tgz，免 pnpm/源码构建
  -h, --help         显示帮助
EOF
}

log() { printf '\033[1;32m[butler]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[butler]\033[0m %s\n' "$*" >&2; exit 1; }

# Read one assignment directly from the env file without executing it. Callers
# separately track whether process environment / CLI arguments were explicit.
read_env_value() {
  local key="$1" file="$2" line value
  [[ -f "$file" ]] || return 1
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$file" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 1
  value="${line#*=}"
  value="${value#\"}"
  value="${value%\"}"
  value="${value#\'}"
  value="${value%\'}"
  printf '%s\n' "$value"
}

ensure_env_key() {
  local key="$1" value="$2"
  if grep -qE "^[[:space:]]*(export[[:space:]]+)?$key=" "$ENV_FILE"; then
    return 0
  fi
  printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
}

require_env_match() {
  local key="$1" value="$2" existing
  existing="$(read_env_value "$key" "$ENV_FILE" 2>/dev/null || true)"
  if [[ -n "$existing" && "$existing" != "$value" ]]; then
    fail "$ENV_FILE 已配置 $key，与本次显式安装参数冲突；请使用新的 --env-file 或先手动更新该键（不会自动覆盖）"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --service) INSTALL_SERVICE=1; shift ;;
    --start) START_NOW=1; shift ;;
    --port) PORT="$2"; PORT_CLI_EXPLICIT=1; shift 2 ;;
    --ws-port) WS_PORT="$2"; WS_PORT_CLI_EXPLICIT=1; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; DATA_DIR_EXPLICIT=1; shift 2 ;;
    --service-name) SERVICE_NAME="$2"; shift 2 ;;
    --tarball) TARBALL="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

if [[ "$START_NOW" -eq 1 && "$INSTALL_SERVICE" -eq 0 ]]; then
  fail "--start 需要与 --service 同时使用"
fi

# Existing configuration is authoritative over installer defaults. Explicit
# --data-dir still wins for an isolated test/installation root.
if [[ "$DATA_DIR_EXPLICIT" -eq 0 && "$DATA_DIR_PROCESS_SET" -eq 0 ]]; then
  DATA_DIR="$(read_env_value BUTLER_V5_PGLITE_DATA_DIR "$ENV_FILE" 2>/dev/null || true)"
  DATA_DIR="${DATA_DIR:-$HOME/.butler/v5-data}"
fi
if [[ "$PORT_CLI_EXPLICIT" -eq 0 && "$PORT_PROCESS_SET" -eq 0 ]]; then
  PORT="$(read_env_value PORT "$ENV_FILE" 2>/dev/null || true)"
fi
PORT="${PORT:-3000}"
if [[ "$WS_PORT_CLI_EXPLICIT" -eq 0 && "$WS_PORT_PROCESS_SET" -eq 0 ]]; then
  WS_PORT="$(read_env_value WS_PORT "$ENV_FILE" 2>/dev/null || true)"
fi
WS_PORT="${WS_PORT:-3001}"

command -v node >/dev/null 2>&1 || fail "需要 Node.js 22.x：https://nodejs.org/"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" == "22" ]] || fail "RC1 仅验证 Node.js 22.x，当前为 $(node -v)"
if [[ -z "$TARBALL" ]]; then
  command -v pnpm >/dev/null 2>&1 || fail "源码安装需要 pnpm 9.15：corepack enable && corepack prepare pnpm@9.15.0 --activate；或使用 --tarball 安装 Release 包"
fi
[[ "$SERVICE_NAME" =~ ^[a-zA-Z0-9_.@-]+$ ]] || fail "服务名只能包含字母、数字、点、下划线、@ 和连字符"
if [[ "$INSTALL_SERVICE" -eq 1 && "$(id -u)" -eq 0 ]]; then
  fail "请使用普通用户安装 systemd user service，不要以 root 运行"
fi

# Tarball 与源码使用不同布局；RUNTIME_ENTRY 是实际执行的 JS 文件。
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
REPO_ROOT=""
RUNTIME_ENTRY=""
PKG_VERSION="${VERSION#v}"
if [[ -n "$TARBALL" ]]; then
  command -v tar >/dev/null 2>&1 || fail "需要 tar"
  [[ -f "$TARBALL" ]] || fail "tarball 不存在：$TARBALL"
  mkdir -p "$INSTALL_DIR"
  tar -xzf "$TARBALL" -C "$INSTALL_DIR"
  [[ -f "$INSTALL_DIR/package/index.js" ]] || fail "tarball 缺少 package/index.js"
  REPO_ROOT="$INSTALL_DIR"
  RUNTIME_ENTRY="$INSTALL_DIR/package/index.js"
  PKG_VERSION="$(node -p "require('$INSTALL_DIR/package/package.json').version")"
  log "已解压 wfxm@$PKG_VERSION 到 $INSTALL_DIR/package"
else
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
RUNTIME_ENTRY="$REPO_ROOT/cli/dist/index.js"
PKG_VERSION="$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null || echo dev)"
fi
mkdir -p "$REPO_ROOT/backups"

mkdir -p "$BIN_DIR" "$(dirname "$ENV_FILE")" "$DATA_DIR"
MEMORY_PATH="${BUTLER_V5_MEMORY_PATH:-$(dirname "$DATA_DIR")/memory/memory.json}"
ATTACHMENTS_DIR="${BUTLER_V5_ATTACHMENTS_DIR:-$(dirname "$DATA_DIR")/attachments}"
ILINK_SYNC_PATH="${BUTLER_V5_ILINK_SYNC_BUF_PATH:-$(dirname "$DATA_DIR")/ilink/ilink-sync.json}"
if [[ "$DATA_DIR_EXPLICIT" -eq 1 ]]; then
  mkdir -p "$(dirname "$MEMORY_PATH")" "$ATTACHMENTS_DIR" "$(dirname "$ILINK_SYNC_PATH")"
fi
cat > "$BIN_DIR/butler" <<EOF
#!/usr/bin/env bash
set -euo pipefail
# Do not inject data paths or ports here: that would shadow ENV_FILE when the
# CLI applies it. Process env remains highest priority; ENV_FILE supplies the
# values initialized by the installer; CLI defaults are the final fallback.
export BUTLER_ENV_FILE="\${BUTLER_ENV_FILE:-$ENV_FILE}"
export BUTLER_VERSION="\${BUTLER_VERSION:-$PKG_VERSION}"
# 服务模板以安装目录为 WorkingDirectory；手动 start 保持一致。
# init/backup/restore 等命令仍在调用者目录执行，保留相对输入输出路径。
if [[ "\${1:-}" == "start" ]]; then
  cd "$REPO_ROOT"
fi
exec node "$RUNTIME_ENTRY" "\$@"
EOF
chmod +x "$BIN_DIR/butler"

if [[ ! -f "$ENV_FILE" ]]; then
  "$BIN_DIR/butler" init --env "$ENV_FILE" >/dev/null
  chmod 600 "$ENV_FILE"
  log "已生成 $ENV_FILE，请至少填写一个 LLM API key"
else
  log "保留已有 env：$ENV_FILE"
fi
if [[ "$DATA_DIR_EXPLICIT" -eq 1 ]]; then
  require_env_match "BUTLER_V5_PGLITE_DATA_DIR" "$DATA_DIR"
  require_env_match "BUTLER_V5_MEMORY_PATH" "$MEMORY_PATH"
  require_env_match "BUTLER_V5_ATTACHMENTS_DIR" "$ATTACHMENTS_DIR"
  require_env_match "BUTLER_V5_ILINK_SYNC_BUF_PATH" "$ILINK_SYNC_PATH"
fi
if [[ "$PORT_CLI_EXPLICIT" -eq 1 ]]; then require_env_match "PORT" "$PORT"; fi
if [[ "$WS_PORT_CLI_EXPLICIT" -eq 1 ]]; then require_env_match "WS_PORT" "$WS_PORT"; fi
ensure_env_key "BUTLER_V5_PGLITE_DATA_DIR" "$DATA_DIR"
ensure_env_key "PORT" "$PORT"
ensure_env_key "WS_PORT" "$WS_PORT"
if [[ "$DATA_DIR_EXPLICIT" -eq 1 ]]; then
  ensure_env_key "BUTLER_V5_MEMORY_PATH" "$MEMORY_PATH"
  ensure_env_key "BUTLER_V5_ATTACHMENTS_DIR" "$ATTACHMENTS_DIR"
  ensure_env_key "BUTLER_V5_ILINK_SYNC_BUF_PATH" "$ILINK_SYNC_PATH"
fi
chmod 600 "$ENV_FILE"

ensure_service_template() {
  local target="$1"
  local source=""
  if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH/../$target" ]]; then
    source="$(cd "$SCRIPT_PATH/.." && pwd)/$target"
  elif [[ -f "$REPO_ROOT/$target" ]]; then
    source="$REPO_ROOT/$target"
  else
    command -v curl >/dev/null 2>&1 || fail "缺少 $target，且没有 curl 可下载模板"
    mkdir -p "$REPO_ROOT/$(dirname "$target")"
    for ref in "$VERSION" "tags/$VERSION"; do
      if curl -fsSL "https://raw.githubusercontent.com/XiaZiHunDun/WFXM/$ref/$target" -o "$REPO_ROOT/$target"; then
        source="$REPO_ROOT/$target"
        break
      fi
    done
    [[ -n "$source" ]] || fail "无法下载服务模板 $target；请从源码目录运行安装器"
  fi
  printf '%s\n' "$source"
}

install_systemd() {
  command -v systemctl >/dev/null 2>&1 || fail "未找到 systemctl"
  local unit_dir="$HOME/.config/systemd/user"
  local template
  template="$(ensure_service_template deploy/systemd/butler.service.in)"
  mkdir -p "$unit_dir"
  sed \
    -e "s|__APP_DIR__|$REPO_ROOT|g" \
    -e "s|__BIN_DIR__|$BIN_DIR|g" \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__DATA_DIR__|$DATA_DIR|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__WS_PORT__|$WS_PORT|g" \
    "$template" > "$unit_dir/$SERVICE_NAME.service"
  systemctl --user daemon-reload
  systemctl --user enable "$SERVICE_NAME.service" >/dev/null
  if [[ "$START_NOW" -eq 1 ]]; then
    systemctl --user restart "$SERVICE_NAME.service"
    log "服务已启动：systemctl --user status $SERVICE_NAME"
  else
    log "已安装 $SERVICE_NAME.service；启动：systemctl --user start $SERVICE_NAME"
  fi
  log "开机后自动运行可能还需要：loginctl enable-linger $USER"
}

install_launchd() {
  command -v launchctl >/dev/null 2>&1 || fail "未找到 launchctl"
  local agent_dir="$HOME/Library/LaunchAgents"
  local log_dir="$HOME/Library/Logs/butler"
  local label="com.butler.v5"
  local template
  template="$(ensure_service_template deploy/launchd/com.butler.v5.plist.in)"
  mkdir -p "$agent_dir" "$log_dir"
  sed \
    -e "s|__APP_DIR__|$REPO_ROOT|g" \
    -e "s|__BIN_DIR__|$BIN_DIR|g" \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__DATA_DIR__|$DATA_DIR|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__WS_PORT__|$WS_PORT|g" \
    -e "s|__LOG_DIR__|$log_dir|g" \
    -e "s|__LABEL__|$label|g" \
    "$template" > "$agent_dir/$label.plist"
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
