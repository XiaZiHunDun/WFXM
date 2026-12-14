#!/usr/bin/env bash
# Butler v5 安装器。
#
# 一条命令完成：下载并校验 Release、版本化安装、停止旧实例、端口自适应，
# 安装完成后进入配置向导（微信 / 管家模型 / 任务层模型 / 图片能力）。
# 升级用同一个脚本：重新执行即可，配置与数据原地保留。
#
# 用法：
#   curl -fsSL <release>/install.sh | bash -s -- --dir ~/butler-lab
#   bash install.sh --version v0.1.0-rc.4
#   bash install.sh --tarball ./wfxm-0.1.0-rc.4.tgz
#   bash install.sh --from-source
#
# 安装后的目录结构：
#   <root>/bin/butler      启动器（也支持 stop / status / restart / setup）
#   <root>/env             配置（600，升级时保留）
#   <root>/data/           PGlite 数据、memory、attachments
#   <root>/versions/<ver>  按版本安装，回滚只需切换 current
#   <root>/current         指向当前版本
#   <root>/downloads/      离线安装包与校验和
set -euo pipefail

# 发布打包时由 release workflow 替换为实际 tag；未替换时要求显式 --version。
DEFAULT_RELEASE_TAG="__WFXM_RELEASE_TAG__"
RELEASE_REPO="${BUTLER_RELEASE_REPO:-XiaZiHunDun/WFXM}"
SERVICE_NAME="${BUTLER_SERVICE_NAME:-butler}"

ROOT_ARG="${BUTLER_INSTALL_DIR:-}"
ROOT=""
LEGACY_LAYOUT=0
BIN_DIR="${BUTLER_BIN_DIR:-}"
ENV_FILE="${BUTLER_ENV_FILE:-}"
CONFIG_FILE="${WFXM_CONFIG:-}"
CREDENTIALS_FILE="${WFXM_CREDENTIALS:-}"
DATA_DIR="${BUTLER_V5_PGLITE_DATA_DIR:-}"
PORT=""
WS_PORT=""
PORT_CLI_EXPLICIT=0
WS_PORT_CLI_EXPLICIT=0

TAG=""
VERSION_ARG=""
FROM_SOURCE=0
TARBALL="${BUTLER_TARBALL:-}"
TARBALL_SHA256=""
INSTALL_SERVICE=0
START_NOW=0
RUN_SETUP=1
DRY_RUN=0

WORK_DIR=""
PKG_VERSION=""
PKG_STAGE=""
INSTALL_METHOD=""
PREVIOUS_TARGET=""
SWITCHED=0
WAS_RUNNING=0
WIZARD_RAN=0
SETUP_RAN=0
STARTED=0
HAS_TTY=0
NEED_WIZARD=0

usage() {
  cat <<'EOF'
Butler v5 安装器：安装与升级共用同一条命令。

用法：
  curl -fsSL <release>/install.sh | bash -s -- --dir ~/butler-lab
  bash install.sh                          # 安装内嵌 tag 对应的 Release
  bash install.sh --version v0.1.0-rc.4    # 指定 Release tag
  bash install.sh --tarball ./wfxm-0.1.0-rc.4.tgz --sha256 <hex>
  bash install.sh --from-source            # 从当前源码目录构建

选项：
  --version <tag>    GitHub Release tag（默认取安装器内嵌 tag）
  --tarball <path>   离线安装已下载的 wfxm-<version>.tgz
  --sha256 <hex>     --tarball 的校验和；缺省读取同目录 SHA256SUMS
  --from-source      使用当前源码目录构建（需要 pnpm 9.15）
  --dir <path>       安装根目录（默认 ~/butler-lab；检测到旧版安装时原地升级）
  --no-setup         安装后不进入配置向导
  --service          安装 systemd user service（仅 Linux）
  --start            安装后立即启动（服务未运行时）
  --port <n>         HTTP 端口（默认沿用 env，否则 3000；被占用时自动顺延）
  --ws-port <n>      WebSocket 端口（默认沿用 env，否则 3001；被占用时自动顺延）
  --bin-dir <path>   启动器目录（高级用法；默认 <dir>/bin）
  --env-file <path>  安装状态 / 覆盖用 env（高级用法；默认 <dir>/env）
  --config <path>    config.yaml 路径（默认 <dir>/config.yaml 或 ~/.config/wfxm/config.yaml）
  --data-dir <path>  PGlite 数据目录（高级用法；默认 <dir>/data/pglite）
  --service-name <n> systemd 服务名，不含 .service（默认 butler）
  --dry-run          只打印安装计划，不写文件
  -h, --help         显示帮助
EOF
}

log() { printf '\033[1;32m[butler]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[butler]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31m[butler]\033[0m %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

expand_home() {
  local value="$1"
  if [[ "$value" == "~" ]]; then printf '%s\n' "$HOME"; else printf '%s\n' "${value/#\~\//$HOME/}"; fi
}

normalize_tag() {
  if [[ "$1" == v* ]]; then printf '%s\n' "$1"; else printf 'v%s\n' "$1"; fi
}

# ── env 文件读写（不执行文件内容） ─────────────────────
read_env_value() {
  local key="$1" file="$2" line value
  [[ -f "$file" ]] || return 1
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$file" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 1
  value="${line#*=}"
  value="${value#\"}"; value="${value%\"}"
  value="${value#\'}"; value="${value%\'}"
  printf '%s\n' "$value"
}

ensure_env_key() {
  local key="$1" value="$2"
  if grep -qE "^[[:space:]]*(export[[:space:]]+)?$key=" "$ENV_FILE" 2>/dev/null; then
    return 0
  fi
  printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
}

require_env_match() {
  local key="$1" value="$2" existing
  existing="$(read_env_value "$key" "$ENV_FILE" 2>/dev/null || true)"
  if [[ -n "$existing" && "$existing" != "$value" ]]; then
    fail "$ENV_FILE 已配置 $key，与本次显式安装参数冲突；请使用新的 --env-file 或先手动更新该键"
  fi
}

# 覆盖或新增单个键（端口自适应时需要改写现值）。
set_env_value() {
  local key="$1" value="$2"
  KEY="$key" VALUE="$value" FILE="$ENV_FILE" node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const key = process.env.KEY
    const value = process.env.VALUE
    const file = process.env.FILE
    let text = ""
    try { text = fs.readFileSync(file, "utf8") } catch {}
    const lines = text === "" ? [] : text.replace(/\r\n/g, "\n").split("\n")
    const re = new RegExp("^(\\s*(?:export\\s+)?" + key + "\\s*=\\s*).*$")
    let found = false
    const out = lines.map((line) => {
      if (re.test(line)) { found = true; return key + "=" + value }
      return line
    })
    if (!found) out.push(key + "=" + value)
    // 去掉写作时累积的空行，避免每次升级 env 末尾增长。
    while (out.length > 0 && out[out.length - 1].trim() === "") out.pop()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = file + ".tmp." + process.pid
    fs.writeFileSync(tmp, out.length === 0 ? "" : out.join("\n") + "\n", { mode: 0o600 })
    fs.renameSync(tmp, file)
    fs.chmodSync(file, 0o600)
  '
}

# ── 端口探测 ───────────────────────────────────────────
port_free() {
  node -e 'const net=require("node:net");const s=net.createServer();s.unref();s.once("error",()=>process.exit(1));s.listen(Number(process.argv[1]),"127.0.0.1",()=>s.close(()=>process.exit(0)))' "$1" 2>/dev/null
}

pick_port() {
  local base="$1" avoid="${2:-}" port
  for ((port = base; port < base + 101; port += 1)); do
    [[ -n "$avoid" && "$port" == "$avoid" ]] && continue
    if port_free "$port"; then
      printf '%s\n' "$port"
      return 0
    fi
  done
  return 1
}

# ── 旧实例探测与停止 ───────────────────────────────────
process_is_butler() {
  local pid="$1" cmdline
  if [[ -r "/proc/$pid/cmdline" ]]; then
    cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    [[ "$cmdline" == *butler* || "$cmdline" == *wfxm* || "$cmdline" == *index.js* ]]
  else
    return 0
  fi
}

stop_pid_file() {
  local pidfile="$1" pid
  [[ -f "$pidfile" ]] || return 0
  pid="$(tr -dc '0-9' < "$pidfile" || true)"
  if [[ -z "$pid" ]]; then rm -f "$pidfile"; return 0; fi
  if ! kill -0 "$pid" 2>/dev/null; then rm -f "$pidfile"; return 0; fi
  if ! process_is_butler "$pid"; then
    warn "PID 文件 $pidfile 指向非 butler 进程（pid=$pid），跳过停止"
    return 0
  fi
  WAS_RUNNING=1
  log "停止旧实例 pid=$pid"
  kill "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 150); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pidfile"
      return 0
    fi
    sleep 0.2
  done
  warn "旧实例 30s 未退出，强制结束 pid=$pid"
  kill -9 "$pid" 2>/dev/null || true
  sleep 0.5
  rm -f "$pidfile"
}

stop_old_instance() {
  local unit_file="$HOME/.config/systemd/user/$SERVICE_NAME.service" pidfile stop_out
  if [[ -f "$unit_file" ]] && command -v systemctl >/dev/null 2>&1; then
    if systemctl --user is-active --quiet "$SERVICE_NAME.service" 2>/dev/null; then
      log "停止已有 systemd 服务：$SERVICE_NAME"
      systemctl --user stop "$SERVICE_NAME.service" || warn "systemctl stop 失败，继续尝试 PID"
      WAS_RUNNING=1
    fi
  fi

  if [[ "$DATA_DIR" != ":memory:" ]]; then
    pidfile="$(dirname "$DATA_DIR")/butler.pid"
    if [[ -f "$pidfile" ]]; then
      stop_pid_file "$pidfile"
      return 0
    fi
  fi

  if [[ -x "$BIN_DIR/butler" ]]; then
    stop_out="$("$BIN_DIR/butler" stop --env "$ENV_FILE" 2>&1 || true)"
    if [[ "$stop_out" == *"stopped pid="* ]]; then
      WAS_RUNNING=1
      log "$stop_out"
    fi
  fi
}

# 提示另一套旧安装（不同目录）仍在运行：同一 WeChat token 不能双轮询。
warn_legacy_instance() {
  [[ "$LEGACY_LAYOUT" -eq 0 ]] || return 0
  local legacy_env="$HOME/.config/butler-v5/env" legacy_data pidfile pid
  [[ -f "$HOME/.local/share/butler/package/index.js" ]] || return 0
  legacy_data="$(read_env_value BUTLER_V5_PGLITE_DATA_DIR "$legacy_env" 2>/dev/null || true)"
  legacy_data="${legacy_data:-$HOME/.butler/v5-data}"
  pidfile="$(dirname "$legacy_data")/butler.pid"
  [[ -f "$pidfile" ]] || return 0
  pid="$(tr -dc '0-9' < "$pidfile" || true)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    warn "检测到另一套旧安装在运行（$HOME/.local/share/butler，pid=$pid）。"
    warn "同一微信 token 不能有两个轮询进程；请先停止旧服务，或改用 --dir $HOME/.local/share/butler 原地升级。"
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

# ── 参数解析 ───────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) ROOT_ARG="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$(expand_home "$2")"; shift 2 ;;
    --version) VERSION_ARG="$2"; shift 2 ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --service) INSTALL_SERVICE=1; shift ;;
    --start) START_NOW=1; shift ;;
    --no-setup) RUN_SETUP=0; shift ;;
    --port) PORT="$2"; PORT_CLI_EXPLICIT=1; shift 2 ;;
    --ws-port) WS_PORT="$2"; WS_PORT_CLI_EXPLICIT=1; shift 2 ;;
    --env-file) ENV_FILE="$(expand_home "$2")"; shift 2 ;;
    --config) CONFIG_FILE="$(expand_home "$2")"; shift 2 ;;
    --data-dir) DATA_DIR="$(expand_home "$2")"; shift 2 ;;
    --service-name) SERVICE_NAME="$2"; shift 2 ;;
    --tarball) TARBALL="$2"; shift 2 ;;
    --sha256) TARBALL_SHA256="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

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

# ── 安装根目录与路径 ───────────────────────────────────
# 兼容旧安装器使用的环境变量默认值。
if [[ -n "$BIN_DIR" ]]; then BIN_DIR="$(expand_home "$BIN_DIR")"; fi
if [[ -n "$ENV_FILE" ]]; then ENV_FILE="$(expand_home "$ENV_FILE")"; fi
if [[ -n "$DATA_DIR" ]]; then DATA_DIR="$(expand_home "$DATA_DIR")"; fi

if [[ -n "$ROOT_ARG" ]]; then
  ROOT="$(expand_home "$ROOT_ARG")"
elif [[ -d "$HOME/butler-lab" ]]; then
  ROOT="$HOME/butler-lab"
elif [[ -f "$HOME/.local/share/butler/package/index.js" ]]; then
  ROOT="$HOME/.local/share/butler"
else
  ROOT="$HOME/butler-lab"
fi
ROOT="${ROOT%/}"

if [[ -f "$ROOT/package/index.js" && ! -d "$ROOT/versions" ]]; then
  LEGACY_LAYOUT=1
fi

VERSIONS_DIR="$ROOT/versions"
CURRENT_LINK="$ROOT/current"
DOWNLOADS_DIR="$ROOT/downloads"
if [[ "$LEGACY_LAYOUT" -eq 1 ]]; then
  BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
  ENV_FILE="${ENV_FILE:-$HOME/.config/butler-v5/env}"
  CONFIG_FILE="${CONFIG_FILE:-$HOME/.config/wfxm/config.yaml}"
else
  BIN_DIR="${BIN_DIR:-$ROOT/bin}"
  ENV_FILE="${ENV_FILE:-$ROOT/env}"
  CONFIG_FILE="${CONFIG_FILE:-$ROOT/config.yaml}"
fi
CREDENTIALS_FILE="${CREDENTIALS_FILE:-$(dirname "$CONFIG_FILE")/credentials.yaml}"

if [[ -z "$DATA_DIR" ]]; then
  DATA_DIR="$(read_env_value BUTLER_V5_PGLITE_DATA_DIR "$ENV_FILE" 2>/dev/null || true)"
fi
if [[ -z "$DATA_DIR" ]]; then
  if [[ "$LEGACY_LAYOUT" -eq 1 ]]; then DATA_DIR="$HOME/.butler/v5-data"; else DATA_DIR="$ROOT/data/pglite"; fi
fi

# 已有配置的端口优先；显式参数最优先。
ENV_PORT="$(read_env_value PORT "$ENV_FILE" 2>/dev/null || true)"
ENV_WS_PORT="$(read_env_value WS_PORT "$ENV_FILE" 2>/dev/null || true)"
if [[ "$PORT_CLI_EXPLICIT" -eq 0 ]]; then PORT="${ENV_PORT:-3000}"; fi
if [[ "$WS_PORT_CLI_EXPLICIT" -eq 0 ]]; then WS_PORT="${ENV_WS_PORT:-3001}"; fi

[[ "$SERVICE_NAME" =~ ^[a-zA-Z0-9_.@-]+$ ]] || fail "服务名只能包含字母、数字、点、下划线、@ 和连字符"
if [[ "$INSTALL_SERVICE" -eq 1 && "$(id -u)" -eq 0 ]]; then
  fail "请使用普通用户安装 systemd user service，不要以 root 运行"
fi
if ( : < /dev/tty ) 2>/dev/null; then HAS_TTY=1; fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ "$FROM_SOURCE" -eq 1 ]]; then
    log "[dry-run] 方式：源码构建"
  elif [[ -n "$TARBALL" ]]; then
    log "[dry-run] 方式：本地 tarball $TARBALL"
  else
    log "[dry-run] 方式：GitHub Release $TAG"
    log "[dry-run] 下载：https://github.com/$RELEASE_REPO/releases/download/$TAG/wfxm-${TAG#v}.tgz"
  fi
  log "[dry-run] 安装目录：$ROOT（$([[ "$LEGACY_LAYOUT" -eq 1 ]] && echo "旧版布局原地升级" || echo "新布局")）"
  log "[dry-run] 启动器：$BIN_DIR/butler"
  log "[dry-run] env：$ENV_FILE"
  log "[dry-run] 数据目录：$DATA_DIR"
  log "[dry-run] 端口：PORT=$PORT WS_PORT=$WS_PORT（占用时自动顺延）"
  log "[dry-run] 服务：$([[ "$INSTALL_SERVICE" -eq 1 ]] && echo "systemd user ($SERVICE_NAME)" || echo "不安装")"
  log "[dry-run] 配置向导：$([[ "$RUN_SETUP" -eq 1 && "$HAS_TTY" -eq 1 ]] && echo "安装后进入" || echo "跳过")"
  exit 0
fi

# ── 前置检查 ───────────────────────────────────────────
command -v node >/dev/null 2>&1 || fail "需要 Node.js 22.x：https://nodejs.org/"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" == "22" ]] || fail "当前版本仅验证 Node.js 22.x，当前为 $(node -v)"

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

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-install.XXXXXX")"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"

# ── 准备安装包（下载 / 校验 / 源码构建） ───────────────
prepare_from_tarball() {
  local file="$1" staging="$WORK_DIR/stage"
  rm -rf "$staging"
  mkdir -p "$staging"
  tar -xzf "$file" -C "$staging"
  [[ -f "$staging/package/index.js" ]] || fail "tarball 缺少 package/index.js"
  PKG_VERSION="$(node -p "require('$staging/package/package.json').version")"
  if [[ -n "$TAG" && "$PKG_VERSION" != "${TAG#v}" ]]; then
    fail "安装包版本 $PKG_VERSION 与请求的 Release $TAG 不一致"
  fi
  PKG_STAGE="$staging/package"
}

prepare_package() {
  if [[ "$FROM_SOURCE" -eq 1 ]]; then
    local repo_root
    repo_root="$(cd "$SCRIPT_PATH/.." && pwd)"
    cd "$repo_root"
    log "安装依赖（frozen lockfile）"
    pnpm install --frozen-lockfile
    log "构建 CLI"
    pnpm build
    PKG_VERSION="$(node -p "require('$repo_root/package.json').version" 2>/dev/null || echo dev)"
    mkdir -p "$WORK_DIR/stage"
    rm -rf "$WORK_DIR/stage/package"
    mkdir -p "$WORK_DIR/stage/package"
    cp -a "$repo_root/cli/dist/." "$WORK_DIR/stage/package/"
    PKG_STAGE="$WORK_DIR/stage/package"
    INSTALL_METHOD="source"
    return 0
  fi

  INSTALL_METHOD="package"
  if [[ -n "$TARBALL" ]]; then
    [[ -f "$TARBALL" ]] || fail "tarball 不存在：$TARBALL"
    if [[ -z "$TARBALL_SHA256" && -f "$(dirname "$TARBALL")/SHA256SUMS" ]]; then
      TARBALL_SHA256="$(sha_from_sums "$TARBALL" "$(dirname "$TARBALL")/SHA256SUMS")"
    fi
    verify_sha256 "$TARBALL" "$TARBALL_SHA256"
    prepare_from_tarball "$TARBALL"
    return 0
  fi

  local asset="wfxm-${TAG#v}.tgz"
  local base_url="https://github.com/$RELEASE_REPO/releases/download/$TAG"
  mkdir -p "$DOWNLOADS_DIR"
  log "下载 $base_url/$asset"
  curl -fL --retry 2 -o "$DOWNLOADS_DIR/$asset.part" "$base_url/$asset" \
    || fail "下载失败：$base_url/$asset"
  curl -fL --retry 2 -o "$DOWNLOADS_DIR/SHA256SUMS.part" "$base_url/SHA256SUMS" \
    || fail "下载失败：$base_url/SHA256SUMS"
  mv -f "$DOWNLOADS_DIR/$asset.part" "$DOWNLOADS_DIR/$asset"
  mv -f "$DOWNLOADS_DIR/SHA256SUMS.part" "$DOWNLOADS_DIR/SHA256SUMS"
  TARBALL_SHA256="$(sha_from_sums "$DOWNLOADS_DIR/$asset" "$DOWNLOADS_DIR/SHA256SUMS")"
  verify_sha256 "$DOWNLOADS_DIR/$asset" "$TARBALL_SHA256"
  prepare_from_tarball "$DOWNLOADS_DIR/$asset"
}

prepare_package
log "准备安装 wfxm@$PKG_VERSION（$INSTALL_METHOD）"

# ── 停止旧实例（同目录 / 同 env），给端口和文件让路 ────
stop_old_instance
warn_legacy_instance

# ── 端口自适应：配置值优先，被占用则顺延 ────────────────
if ! port_free "$PORT"; then
  if [[ "$PORT_CLI_EXPLICIT" -eq 1 ]]; then
    fail "端口 $PORT 已被占用；请换一个 --port，或先停止占用该端口的进程"
  fi
  NEW_PORT="$(pick_port "$((PORT + 1))" || true)"
  [[ -n "$NEW_PORT" ]] || fail "无法找到空闲 HTTP 端口（从 $PORT 起）"
  warn "端口 $PORT 已被占用，改用 $NEW_PORT"
  PORT="$NEW_PORT"
fi
if [[ "$WS_PORT" == "$PORT" ]] || ! port_free "$WS_PORT"; then
  if [[ "$WS_PORT_CLI_EXPLICIT" -eq 1 ]]; then
    fail "WS 端口 $WS_PORT 不可用（被占用或与 PORT 相同）"
  fi
  NEW_WS_PORT="$(pick_port "$WS_PORT" "$PORT" || true)"
  [[ -n "$NEW_WS_PORT" ]] || fail "无法找到空闲 WebSocket 端口（从 $WS_PORT 起）"
  warn "WS 端口 $WS_PORT 不可用，改用 $NEW_WS_PORT"
  WS_PORT="$NEW_WS_PORT"
fi

# ── 版本化安装 + current 切换 ───────────────────────────
mkdir -p "$VERSIONS_DIR" "$DOWNLOADS_DIR"

if [[ "$LEGACY_LAYOUT" -eq 1 && -d "$ROOT/package" ]]; then
  OLD_VERSION="$(node -p "require('$ROOT/package/package.json').version" 2>/dev/null || echo legacy)"
  rm -rf "$VERSIONS_DIR/$OLD_VERSION"
  mv "$ROOT/package" "$VERSIONS_DIR/$OLD_VERSION"
  rm -f "$CURRENT_LINK"
  ln -s "$VERSIONS_DIR/$OLD_VERSION" "$CURRENT_LINK"
  log "旧安装已迁移到 $VERSIONS_DIR/$OLD_VERSION"
fi

install_version() {
  local target="$VERSIONS_DIR/$PKG_VERSION"
  rm -rf "$target.tmp"
  mkdir -p "$target.tmp"
  cp -a "$PKG_STAGE/." "$target.tmp/"
  rm -rf "$target"
  mv "$target.tmp" "$target"
}

switch_current() {
  if [[ -e "$CURRENT_LINK" || -L "$CURRENT_LINK" ]]; then
    PREVIOUS_TARGET="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
  fi
  rm -f "$CURRENT_LINK.new"
  ln -s "$VERSIONS_DIR/$PKG_VERSION" "$CURRENT_LINK.new"
  mv -Tf "$CURRENT_LINK.new" "$CURRENT_LINK"
  SWITCHED=1
}

rollback_current() {
  [[ "$SWITCHED" -eq 1 ]] || return 0
  SWITCHED=0
  if [[ -n "${PREVIOUS_TARGET:-}" && -e "$PREVIOUS_TARGET" ]]; then
    ln -sfn "$PREVIOUS_TARGET" "$CURRENT_LINK"
    warn "已回滚到 $(basename "$PREVIOUS_TARGET")"
    if [[ "$WAS_RUNNING" -eq 1 && -x "$BIN_DIR/butler" ]]; then
      "$BIN_DIR/butler" start --daemon >/dev/null 2>&1 || warn "旧版本未能自动重启，请手动检查"
    fi
  else
    warn "没有可回滚的上一版本；安装文件保留在 $VERSIONS_DIR"
  fi
}

fail_install() {
  rollback_current
  fail "$1"
}

# 安装成功后只保留 current 指向的版本和最近安装的另一个版本，避免 versions/ 无限膨胀。
prune_old_versions() {
  [[ -d "$VERSIONS_DIR" ]] || return 0
  local current_real entry kept_other="" removed=0
  current_real="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
  [[ -n "$current_real" && -d "$current_real" ]] || return 0
  while IFS= read -r entry; do
    [[ -d "$entry" ]] || continue
    [[ "$(readlink -f "$entry")" == "$current_real" ]] && continue
    if [[ -z "$kept_other" ]]; then
      kept_other="$entry"
      continue
    fi
    if rm -rf "$entry"; then
      removed=$((removed + 1))
    else
      warn "旧版本清理失败：$entry"
    fi
  done < <(ls -1dt "$VERSIONS_DIR"/*/ 2>/dev/null || true)
  if [[ "$removed" -gt 0 ]]; then
    log "清理旧版本 $removed 个（保留 $(basename "$current_real") 与 $(basename "${kept_other:-无}")）"
  fi
}

verify_version() {
  local actual
  actual="$(env -u BUTLER_VERSION BUTLER_ENV_FILE=/dev/null node "$CURRENT_LINK/index.js" --version 2>/dev/null | tail -n 1 | tr -d '[:space:]')" || return 1
  [[ "$actual" == "$PKG_VERSION" ]] || {
    warn "版本不一致：期望 $PKG_VERSION，实际 ${actual:-空}"
    return 1
  }
}

install_version
switch_current

if ! verify_version; then
  fail_install "安装后无法执行 wfxm --version"
fi

# ── 启动器 ─────────────────────────────────────────────
mkdir -p "$BIN_DIR" "$(dirname "$ENV_FILE")"
cat > "$BIN_DIR/butler" <<EOF
#!/usr/bin/env bash
set -euo pipefail
# 版本与 env 路径都从安装根派生，回滚 current 后无需重写启动器。
export BUTLER_ENV_FILE="\${BUTLER_ENV_FILE:-$ENV_FILE}"
if [[ -f "$CONFIG_FILE" ]]; then
  export WFXM_CONFIG="\${WFXM_CONFIG:-$CONFIG_FILE}"
fi
export BUTLER_INSTALL_METHOD="\${BUTLER_INSTALL_METHOD:-$INSTALL_METHOD}"
# 服务模板以安装目录为 WorkingDirectory；手动 start 保持一致。
# init/backup/restore 等命令仍在调用者目录执行，保留相对输入输出路径。
if [[ "\${1:-}" == "start" ]]; then
  cd "$ROOT"
fi
exec node "$CURRENT_LINK/index.js" "\$@"
EOF
chmod +x "$BIN_DIR/butler"

# 升级场景：当前安装的 CLI 可能还不认识 --config / --yes（旧版本无 config.yaml）。
# 这里探测一次，后续命令按能力传参，保证 N-1 → N 的安装器兼容。
CLI_HAS_CONFIG=0
if "$BIN_DIR/butler" init --help 2>/dev/null | grep -q -- "--config"; then
  CLI_HAS_CONFIG=1
fi
CONFIG_ARGS=()
if [[ "$CLI_HAS_CONFIG" -eq 1 ]]; then CONFIG_ARGS=(--config "$CONFIG_FILE"); fi
ENV_ARGS=()
if [[ -n "$ENV_FILE" ]]; then ENV_ARGS=(--env "$ENV_FILE"); fi

# ── env：缺失则生成，存在则补齐并纠正端口 ───────────────
DATA_PARENT="$(dirname "$DATA_DIR")"
MEMORY_PATH="$DATA_PARENT/memory/memory.json"
ATTACHMENTS_DIR="$DATA_PARENT/attachments"
ILINK_SYNC_PATH="$DATA_PARENT/ilink/ilink-sync.json"
mkdir -p "$(dirname "$ENV_FILE")" "$(dirname "$CONFIG_FILE")"
if [[ "$DATA_DIR" != ":memory:" ]]; then
  mkdir -p "$DATA_DIR" "$(dirname "$MEMORY_PATH")" "$ATTACHMENTS_DIR" "$(dirname "$ILINK_SYNC_PATH")"
fi

# env 只是安装器 / CI 的覆盖层；用户可编辑的配置在 config.yaml。
if [[ ! -f "$ENV_FILE" ]]; then
  : > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

require_env_match "BUTLER_V5_PGLITE_DATA_DIR" "$DATA_DIR"
set_env_value "PORT" "$PORT"
set_env_value "WS_PORT" "$WS_PORT"
ensure_env_key "BUTLER_V5_PGLITE_DATA_DIR" "$DATA_DIR"
if [[ "$DATA_DIR" != ":memory:" ]]; then
  ensure_env_key "BUTLER_V5_MEMORY_PATH" "$MEMORY_PATH"
  ensure_env_key "BUTLER_V5_ATTACHMENTS_DIR" "$ATTACHMENTS_DIR"
  ensure_env_key "BUTLER_V5_ILINK_SYNC_BUF_PATH" "$ILINK_SYNC_PATH"
fi
chmod 600 "$ENV_FILE"

NEED_WIZARD=0
if [[ ! -f "$CONFIG_FILE" && "$CLI_HAS_CONFIG" -eq 1 ]]; then
  if [[ "$RUN_SETUP" -eq 1 && "$HAS_TTY" -eq 1 ]]; then
    # 全新安装且可交互：交给配置向导一次性问完模型与凭据，
    # 避免先用 --yes 生成一份没有模型的占位配置再要求用户改 YAML。
    NEED_WIZARD=1
    log "安装完成后进入配置向导（模型 → 凭据 → 微信）"
  else
    BUTLER_ENV_FILE="$ENV_FILE" "$BIN_DIR/butler" init --yes --no-doctor --config "$CONFIG_FILE" >/dev/null \
      || fail_install "生成 $CONFIG_FILE 失败"
    log "已生成 $CONFIG_FILE"
  fi
elif [[ -f "$CONFIG_FILE" ]]; then
  log "保留已有配置：$CONFIG_FILE"
else
  log "当前版本尚不支持 config.yaml，先使用 env；升级后会自动生成 $CONFIG_FILE"
fi
chmod 600 "$CONFIG_FILE" 2>/dev/null || true
[[ -f "$CREDENTIALS_FILE" ]] && chmod 600 "$CREDENTIALS_FILE"

# ── systemd（可选） ────────────────────────────────────
ensure_service_template() {
  local target="$1" source=""
  if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH/../$target" ]]; then
    source="$(cd "$SCRIPT_PATH/.." && pwd)/$target"
  elif [[ -f "$ROOT/$target" ]]; then
    source="$ROOT/$target"
  elif [[ -n "$TAG" ]]; then
    command -v curl >/dev/null 2>&1 || fail "缺少 $target，且没有 curl 可下载模板"
    mkdir -p "$(dirname "$ROOT/$target")"
    curl -fsSL "https://raw.githubusercontent.com/$RELEASE_REPO/$TAG/$target" -o "$ROOT/$target" \
      || fail "无法下载服务模板 $target（tag $TAG）"
    source="$ROOT/$target"
  else
    fail "离线安装不包含服务模板 $target；请省略 --service 或从源码目录运行"
  fi
  printf '%s\n' "$source"
}

install_systemd() {
  command -v systemctl >/dev/null 2>&1 || fail "未找到 systemctl"
  local unit_dir="$HOME/.config/systemd/user" template
  template="$(ensure_service_template deploy/systemd/butler.service.in)"
  mkdir -p "$unit_dir"
  sed \
    -e "s|__APP_DIR__|$ROOT|g" \
    -e "s|__BIN_DIR__|$BIN_DIR|g" \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__CONFIG_FILE__|$CONFIG_FILE|g" \
    -e "s|__CONFIG_ARGS__|${CONFIG_ARGS[*]:-}|g" \
    -e "s|__DATA_DIR__|$DATA_DIR|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__WS_PORT__|$WS_PORT|g" \
    "$template" > "$unit_dir/$SERVICE_NAME.service"
  systemctl --user daemon-reload
  systemctl --user enable "$SERVICE_NAME.service" >/dev/null
  log "已安装 systemd user service：$SERVICE_NAME"
}

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  [[ "$(uname -s)" == "Linux" ]] || fail "仅支持 Linux systemd user service；当前系统为 $(uname -s)"
  install_systemd
fi

# ── 配置状态检查 ───────────────────────────────────────
is_configured() {
  local json
  json="$("$BIN_DIR/butler" doctor --no-api --json "${ENV_ARGS[@]}" "${CONFIG_ARGS[@]}" 2>/dev/null || true)"
  [[ -n "$json" ]] || return 1
  printf '%s' "$json" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{const r=JSON.parse(s);const c=(r.checks||[]).find((x)=>x.id==="llm");process.exit(c&&c.status==="ok"?0:1)}catch{process.exit(1)}})'
}

# 读取某个 doctor 检查项的状态（ok / warn / fail）；读不到时返回空。
doctor_status() {
  local json
  json="$("$BIN_DIR/butler" doctor --no-api --json "${ENV_ARGS[@]}" "${CONFIG_ARGS[@]}" 2>/dev/null || true)"
  [[ -n "$json" ]] || return 0
  printf '%s' "$json" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{const r=JSON.parse(s);const c=(r.checks||[]).find((x)=>x.id===process.argv[1]);if(c)process.stdout.write(String(c.status??""))}catch{}})' "$1"
}

# 全新安装的交互向导：模型服务商 → 凭据 → 管家/任务模型 → 图片 → 微信。
run_wizard() {
  local args=("${CONFIG_ARGS[@]}")
  if [[ -n "$CREDENTIALS_FILE" ]]; then args+=(--credentials "$CREDENTIALS_FILE"); fi
  log "进入配置向导（回车采用默认值；模型可跳过，稍后编辑 config.yaml）"
  if "$BIN_DIR/butler" init --no-doctor "${args[@]}" < /dev/tty; then
    WIZARD_RAN=1
    return
  fi
  if [[ -f "$CONFIG_FILE" ]]; then
    WIZARD_RAN=1
    warn "配置已写入，但自检未通过；安装完成后可运行：$BIN_DIR/butler doctor --config $CONFIG_FILE"
  else
    warn "配置向导未完成；可随时重新运行：$BIN_DIR/butler init --config $CONFIG_FILE"
  fi
}

# 向导结束后统一打印一次自检结果（init 内部已跳过 doctor，避免微信未扫码时先报 FAIL）。
print_doctor_summary() {
  local output
  output="$("$BIN_DIR/butler" doctor --no-api "${CONFIG_ARGS[@]}" 2>&1 || true)"
  [[ -n "$output" ]] && printf '%s\n' "$output"
}

wait_health() {
  command -v curl >/dev/null 2>&1 || return 0
  local url="http://127.0.0.1:$PORT/health" i
  for i in $(seq 1 60); do
    if curl -fsS "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

run_setup() {
  local no_start="${1:-0}"
  local args=("${CONFIG_ARGS[@]}")
  if [[ -n "$CREDENTIALS_FILE" ]]; then args+=(--credentials "$CREDENTIALS_FILE"); fi
  if [[ "$INSTALL_SERVICE" -eq 1 || "$no_start" == "1" ]]; then args+=(--no-start); fi
  log "进入微信配置向导（扫码或填入已有 token）"
  if "$BIN_DIR/butler" setup "${args[@]}" < /dev/tty; then
    SETUP_RAN=1
  else
    warn "配置向导未完成；可随时重新运行：$BIN_DIR/butler setup"
  fi
}

start_service() {
  if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
    systemctl --user restart "$SERVICE_NAME.service"
  else
    "$BIN_DIR/butler" start --daemon "${ENV_ARGS[@]}" "${CONFIG_ARGS[@]}"
  fi
}

if [[ "$NEED_WIZARD" -eq 1 ]]; then
  run_wizard
fi

CONFIGURED=0
if is_configured; then CONFIGURED=1; fi

if [[ "$CONFIGURED" -eq 0 && "$RUN_SETUP" -eq 1 ]] && ! "$BIN_DIR/butler" setup --help >/dev/null 2>&1; then
  warn "当前安装版本不包含 butler setup；跳过配置向导"
  RUN_SETUP=0
fi

# 微信扫码与模型配置解耦：向导选了「扫码」且凭据里没有 token 时，
# 不管模型是否已填，都先进入扫码。
if [[ "$NEED_WIZARD" -eq 1 && "$RUN_SETUP" -eq 1 && "$HAS_TTY" -eq 1 ]]; then
  if [[ "$(doctor_status wechat || true)" == "fail" ]]; then
    run_setup 1
  fi
fi

if [[ "$CONFIGURED" -eq 0 ]]; then
  if [[ "$NEED_WIZARD" -eq 1 ]]; then
    log "模型未配置：安装完成后编辑 $CONFIG_FILE 的 providers / model，再运行 $BIN_DIR/butler doctor"
  elif [[ "$RUN_SETUP" -eq 1 && "$HAS_TTY" -eq 1 ]]; then
    run_setup
  else
    log "尚未配置模型：请编辑 $CONFIG_FILE 的 providers / model；微信可运行：$BIN_DIR/butler setup"
  fi
fi

# 升级场景：原来在跑就恢复运行；配置向导已启动时不再重复启动。
if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  if [[ "$SETUP_RAN" -eq 1 || "$WIZARD_RAN" -eq 1 || "$WAS_RUNNING" -eq 1 || "$START_NOW" -eq 1 ]]; then
    if start_service; then
      STARTED=1
    else
      warn "服务启动失败：systemctl --user status $SERVICE_NAME"
    fi
  fi
elif [[ "$SETUP_RAN" -eq 0 && "$WIZARD_RAN" -eq 0 && ( "$WAS_RUNNING" -eq 1 || "$START_NOW" -eq 1 ) ]]; then
  if start_service; then
    STARTED=1
  else
    warn "启动失败，请查看日志后重试：$BIN_DIR/butler start --daemon --config $CONFIG_FILE"
  fi
elif [[ "$WIZARD_RAN" -eq 1 ]]; then
  # 向导与微信 setup 都用 --no-start，这里统一启动一次（模型未配置时跳过）。
  if is_configured; then
    if start_service; then
      STARTED=1
    else
      warn "启动失败，请查看日志后重试：$BIN_DIR/butler start --daemon --config $CONFIG_FILE"
    fi
  else
    log "配置已保存；填写模型后启动：$BIN_DIR/butler start --daemon --config $CONFIG_FILE"
  fi
elif [[ "$SETUP_RAN" -eq 1 ]]; then
  # setup 自己会启动 / 重启服务；模型未配置时不假装服务已启动。
  if is_configured; then
    STARTED=1
  else
    log "配置已保存；填写模型后启动：$BIN_DIR/butler start --daemon --config $CONFIG_FILE"
  fi
fi

if [[ "$STARTED" -eq 1 ]] && ! wait_health; then
  warn "服务未在 60s 内通过 /health 检查；查看 $DATA_PARENT/butler.log 或 systemctl --user status $SERVICE_NAME"
fi

if [[ "$WIZARD_RAN" -eq 1 ]]; then
  print_doctor_summary
fi

# ── 汇总 ───────────────────────────────────────────────
INSTALLED_VERSION="$(env -u BUTLER_VERSION BUTLER_ENV_FILE=/dev/null node "$CURRENT_LINK/index.js" --version | tail -n 1 | tr -d '[:space:]')" \
  || fail_install "安装后无法执行 wfxm --version"
[[ "$INSTALLED_VERSION" == "$PKG_VERSION" ]] \
  || fail_install "安装后版本不一致：期望 $PKG_VERSION，实际 $INSTALLED_VERSION"

prune_old_versions

log "安装完成：$BIN_DIR/butler（wfxm@$PKG_VERSION，$INSTALL_METHOD）"
log "  安装目录：$ROOT"
log "  配置文件：$CONFIG_FILE"
log "  凭据文件：$CREDENTIALS_FILE"
log "  覆盖用 env：$ENV_FILE（CI / 高级覆盖，一般无需编辑）"
log "  数据目录：$DATA_DIR"
log "  端口：PORT=$PORT WS_PORT=$WS_PORT"
if [[ "$STARTED" -eq 1 ]]; then
  log "  服务：running http://127.0.0.1:$PORT"
  log "  日志：$DATA_PARENT/butler.log"
else
  log "  服务：未启动"
  if is_configured; then
    log "  下一步：$BIN_DIR/butler start --daemon --config $CONFIG_FILE"
  else
    log "  下一步：编辑 $CONFIG_FILE 的 providers / model 填写模型 key，然后：$BIN_DIR/butler doctor --no-api"
  fi
fi
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  log "提示：把 $BIN_DIR 加入 PATH 后可直接使用 butler"
fi
