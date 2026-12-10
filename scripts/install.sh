#!/usr/bin/env bash
# Butler v5 安装器：安装 GitHub Release 的 wfxm tarball，或从当前源码目录构建。
# 支持范围：Linux x86_64 + Node 22 + PGlite；可选 systemd user service。
#
# 用法：
#   bash install.sh                          # 安装内嵌 tag 对应的 Release
#   bash install.sh --version v0.1.0-rc.1    # 指定 Release tag
#   bash install.sh --from-source --service  # 从当前源码目录构建
#   bash install.sh --tarball ./wfxm-0.1.0-rc.1.tgz --sha256 <hex>
set -euo pipefail

# 发布打包时由 release workflow 替换为实际 tag；未替换时要求显式 --version。
DEFAULT_RELEASE_TAG="__WFXM_RELEASE_TAG__"
RELEASE_REPO="${BUTLER_RELEASE_REPO:-XiaZiHunDun/WFXM}"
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
TAG=""
VERSION_ARG=""
FROM_SOURCE=0
TARBALL="${BUTLER_TARBALL:-}"
TARBALL_SHA256=""
INSTALL_SERVICE=0
START_NOW=0
DRY_RUN=0
WORK_DIR=""

usage() {
  cat <<'EOF'
Butler v5 安装器：源码 / GitHub Release 两条渠道。

用法：
  bash install.sh                          # 安装内嵌 tag 对应的 Release
  bash install.sh --version v0.1.0-rc.1    # 指定 Release tag
  bash install.sh --from-source --service  # 从当前源码目录构建
  bash install.sh --tarball ./wfxm-0.1.0-rc.1.tgz --sha256 <hex>

选项：
  --version <tag>    GitHub Release tag（默认取安装器内嵌 tag）
  --from-source      使用当前源码目录构建（需要 pnpm 9.15）
  --tarball <path>   离线安装已下载的 wfxm-<version>.tgz
  --sha256 <hex>     --tarball 的校验和；缺省读取同目录 SHA256SUMS
  --dry-run          只打印安装计划，不写文件
  --dir <path>       安装目录（默认 ~/.local/share/butler）
  --bin-dir <path>   butler 启动器目录（默认 ~/.local/bin）
  --service          安装 systemd user service（仅 Linux）
  --start            安装后立即启动服务（需配合 --service）
  --port <n>         HTTP 端口（默认 3000）
  --ws-port <n>      WebSocket 端口（默认 3001）
  --env-file <path>  环境变量文件（默认 ~/.config/butler-v5/env）
  --data-dir <path>  PGlite 数据目录；显式指定时为缺失的 memory/attachments/iLink
                     游标配置隔离路径（默认 ~/.butler/v5-data，沿用各 env 现值）
  --service-name <n> systemd 服务名，不含 .service（默认 butler）
  -h, --help         显示帮助
EOF
}

log() { printf '\033[1;32m[butler]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[butler]\033[0m %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

normalize_tag() {
  local value="$1"
  if [[ "$value" == v* ]]; then
    printf '%s\n' "$value"
  else
    printf 'v%s\n' "$value"
  fi
}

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

sha_from_sums() {
  local file="$1" sums="$2" base
  base="$(basename "$file")"
  awk -v f="$base" '{ n=$2; sub(/^\*/, "", n); if (n==f) { print $1; exit } }' "$sums"
}

verify_sha256() {
  local file="$1" expected="$2" actual=""
  [[ -n "$expected" ]] || fail "缺少校验和：请提供 --sha256，或把 SHA256SUMS 放在 tarball 同目录"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    fail "需要 sha256sum 或 shasum 校验安装包"
  fi
  actual="${actual,,}"
  expected="${expected,,}"
  [[ "$actual" == "$expected" ]] || fail "SHA256 校验失败：$file（期望 $expected，实际 $actual）"
  log "SHA256 校验通过：$(basename "$file")"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --version) VERSION_ARG="$2"; shift 2 ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --service) INSTALL_SERVICE=1; shift ;;
    --start) START_NOW=1; shift ;;
    --port) PORT="$2"; PORT_CLI_EXPLICIT=1; shift 2 ;;
    --ws-port) WS_PORT="$2"; WS_PORT_CLI_EXPLICIT=1; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; DATA_DIR_EXPLICIT=1; shift 2 ;;
    --service-name) SERVICE_NAME="$2"; shift 2 ;;
    --tarball) TARBALL="$2"; shift 2 ;;
    --sha256) TARBALL_SHA256="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

if [[ "$START_NOW" -eq 1 && "$INSTALL_SERVICE" -eq 0 ]]; then
  fail "--start 需要与 --service 同时使用"
fi
if [[ "$FROM_SOURCE" -eq 1 && -n "$TARBALL" ]]; then
  fail "--from-source 与 --tarball 不能同时使用"
fi
if [[ "$FROM_SOURCE" -eq 1 && -n "$VERSION_ARG" ]]; then
  fail "--from-source 构建当前源码，不接受 --version；请改用 git checkout"
fi
if [[ "$FROM_SOURCE" -eq 1 && -n "$TARBALL_SHA256" ]]; then
  fail "--sha256 只用于 --tarball 或 Release 安装"
fi

if [[ -n "$VERSION_ARG" ]]; then
  TAG="$(normalize_tag "$VERSION_ARG")"
fi
if [[ -z "$TAG" && -z "$TARBALL" && "$FROM_SOURCE" -eq 0 ]]; then
  if [[ "$DEFAULT_RELEASE_TAG" != __WFXM_* ]]; then
    TAG="$(normalize_tag "$DEFAULT_RELEASE_TAG")"
  else
    fail "此安装器未绑定 Release tag；请使用 --version <tag>，或使用 --from-source / --tarball"
  fi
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
[[ "$SERVICE_NAME" =~ ^[a-zA-Z0-9_.@-]+$ ]] || fail "服务名只能包含字母、数字、点、下划线、@ 和连字符"
if [[ "$INSTALL_SERVICE" -eq 1 && "$(id -u)" -eq 0 ]]; then
  fail "请使用普通用户安装 systemd user service，不要以 root 运行"
fi

if [[ "$FROM_SOURCE" -eq 1 ]]; then
  command -v pnpm >/dev/null 2>&1 || fail "源码安装需要 pnpm 9.15：corepack enable && corepack prepare pnpm@9.15.0 --activate"
  SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
  [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH/../package.json" && -f "$SCRIPT_PATH/../pnpm-workspace.yaml" ]] \
    || fail "--from-source 需要在 WFXM 源码目录中运行（scripts/install.sh）"
else
  command -v tar >/dev/null 2>&1 || fail "需要 tar"
  if [[ -z "$TARBALL" ]]; then
    command -v curl >/dev/null 2>&1 || fail "下载 Release 需要 curl"
  fi
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ -n "$TARBALL" && ! -f "$TARBALL" ]]; then
    fail "tarball 不存在：$TARBALL"
  fi
  if [[ "$FROM_SOURCE" -eq 1 ]]; then
    log "[dry-run] 方式：源码构建"
    log "[dry-run] 安装目录：$(cd "$SCRIPT_PATH/.." && pwd)"
  elif [[ -n "$TARBALL" ]]; then
    log "[dry-run] 方式：本地 tarball $TARBALL"
    log "[dry-run] 安装目录：$INSTALL_DIR"
  else
    log "[dry-run] 方式：GitHub Release $TAG"
    log "[dry-run] 下载：https://github.com/$RELEASE_REPO/releases/download/$TAG/wfxm-${TAG#v}.tgz"
    log "[dry-run] 安装目录：$INSTALL_DIR"
  fi
  log "[dry-run] 启动器：$BIN_DIR/butler"
  log "[dry-run] env：$ENV_FILE"
  log "[dry-run] 数据目录：$DATA_DIR"
  log "[dry-run] 端口：PORT=$PORT WS_PORT=$WS_PORT"
  log "[dry-run] 服务：$([[ "$INSTALL_SERVICE" -eq 1 ]] && echo "systemd user ($SERVICE_NAME)" || echo "不安装")"
  exit 0
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-install.XXXXXX")"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
REPO_ROOT=""
RUNTIME_ENTRY=""
PKG_VERSION=""
INSTALL_METHOD=""

install_staged_package() {
  local staged="$1" old="$INSTALL_DIR/package.old"
  mkdir -p "$INSTALL_DIR"
  rm -rf "$old"
  if [[ -d "$INSTALL_DIR/package" ]]; then
    mv "$INSTALL_DIR/package" "$old"
  fi
  if ! mv "$staged" "$INSTALL_DIR/package"; then
    if [[ -d "$old" ]]; then
      mv "$old" "$INSTALL_DIR/package"
    fi
    fail "安装新版本失败，已恢复上一版本"
  fi
  rm -rf "$old"
}

prepare_tarball() {
  local file="$1" staging="$WORK_DIR/stage"
  rm -rf "$staging"
  mkdir -p "$staging"
  tar -xzf "$file" -C "$staging"
  [[ -f "$staging/package/index.js" ]] || fail "tarball 缺少 package/index.js"
  PKG_VERSION="$(node -p "require('$staging/package/package.json').version")"
  if [[ -n "$TAG" && "$PKG_VERSION" != "${TAG#v}" ]]; then
    fail "安装包版本 $PKG_VERSION 与请求的 Release $TAG 不一致"
  fi
  install_staged_package "$staging/package"
}

if [[ "$FROM_SOURCE" -eq 1 ]]; then
  REPO_ROOT="$(cd "$SCRIPT_PATH/.." && pwd)"
  cd "$REPO_ROOT"
  log "安装依赖（frozen lockfile）"
  pnpm install --frozen-lockfile
  log "构建 CLI"
  pnpm build
  RUNTIME_ENTRY="$REPO_ROOT/cli/dist/index.js"
  PKG_VERSION="$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null || echo dev)"
  INSTALL_METHOD="source"
else
  if [[ -n "$TARBALL" ]]; then
    [[ -f "$TARBALL" ]] || fail "tarball 不存在：$TARBALL"
    if [[ -z "$TARBALL_SHA256" && -f "$(dirname "$TARBALL")/SHA256SUMS" ]]; then
      TARBALL_SHA256="$(sha_from_sums "$TARBALL" "$(dirname "$TARBALL")/SHA256SUMS")"
    fi
    verify_sha256 "$TARBALL" "$TARBALL_SHA256"
    prepare_tarball "$TARBALL"
  else
    local_asset="wfxm-${TAG#v}.tgz"
    base_url="https://github.com/$RELEASE_REPO/releases/download/$TAG"
    log "下载 $base_url/$local_asset"
    curl -fL --retry 2 -o "$WORK_DIR/$local_asset" "$base_url/$local_asset" \
      || fail "下载失败：$base_url/$local_asset"
    curl -fL --retry 2 -o "$WORK_DIR/SHA256SUMS" "$base_url/SHA256SUMS" \
      || fail "下载失败：$base_url/SHA256SUMS"
    TARBALL_SHA256="$(sha_from_sums "$WORK_DIR/$local_asset" "$WORK_DIR/SHA256SUMS")"
    verify_sha256 "$WORK_DIR/$local_asset" "$TARBALL_SHA256"
    prepare_tarball "$WORK_DIR/$local_asset"
  fi
  REPO_ROOT="$INSTALL_DIR"
  RUNTIME_ENTRY="$INSTALL_DIR/package/index.js"
  INSTALL_METHOD="package"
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
export BUTLER_INSTALL_METHOD="\${BUTLER_INSTALL_METHOD:-$INSTALL_METHOD}"
# 服务模板以安装目录为 WorkingDirectory；手动 start 保持一致。
# init/backup/restore 等命令仍在调用者目录执行，保留相对输入输出路径。
if [[ "\${1:-}" == "start" ]]; then
  cd "$REPO_ROOT"
fi
exec node "$RUNTIME_ENTRY" "\$@"
EOF
chmod +x "$BIN_DIR/butler"

if [[ ! -f "$ENV_FILE" ]]; then
  # 把安装器已解析的路径/端口传给 init，避免模板默认值与显式参数冲突。
  BUTLER_V5_PGLITE_DATA_DIR="$DATA_DIR" PORT="$PORT" WS_PORT="$WS_PORT" \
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
elif [[ "$DATA_DIR" != ":memory:" ]]; then
  # 默认安装也必须固定路径：attachments 的运行时缺省值依赖 cwd，而服务以
  # 安装目录为工作目录、doctor 在调用者目录执行，不固定会读写不同位置。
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
  elif [[ -n "$TAG" ]]; then
    command -v curl >/dev/null 2>&1 || fail "缺少 $target，且没有 curl 可下载模板"
    mkdir -p "$(dirname "$REPO_ROOT/$target")"
    curl -fsSL "https://raw.githubusercontent.com/$RELEASE_REPO/$TAG/$target" -o "$REPO_ROOT/$target" \
      || fail "无法下载服务模板 $target（tag $TAG）"
    source="$REPO_ROOT/$target"
  else
    fail "离线安装不包含服务模板 $target；请省略 --service 或从源码目录运行"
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

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  [[ "$(uname -s)" == "Linux" ]] || fail "仅支持 Linux systemd user service；当前系统为 $(uname -s)"
  install_systemd
fi

INSTALLED_VERSION="$(env -u BUTLER_VERSION BUTLER_ENV_FILE=/dev/null node "$RUNTIME_ENTRY" --version | tail -n 1 | tr -d '[:space:]')" \
  || fail "安装后无法执行 wfxm --version"
[[ "$INSTALLED_VERSION" == "$PKG_VERSION" ]] \
  || fail "安装后版本不一致：期望 $PKG_VERSION，实际 $INSTALLED_VERSION"

DOCTOR_ARGS=(--no-api)
if "$BIN_DIR/butler" doctor --help 2>/dev/null | grep -q -- "--require-llm"; then
  DOCTOR_ARGS+=(--require-llm)
fi
if ! "$BIN_DIR/butler" doctor "${DOCTOR_ARGS[@]}"; then
  cat >&2 <<EOF

[butler] 安装文件已就绪，但还没有可用的模型配置，服务暂时不可用。
请编辑 $ENV_FILE，至少填写一个 LLM API key 和对应的模型角色，或运行：
  $BIN_DIR/butler init --env $ENV_FILE --interactive
然后重新运行：
  $BIN_DIR/butler doctor --no-api
EOF
  exit 1
fi
log "安装完成：$BIN_DIR/butler（wfxm@$PKG_VERSION，$INSTALL_METHOD）"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  log "请把 $BIN_DIR 加入 PATH，然后重新打开终端"
fi
