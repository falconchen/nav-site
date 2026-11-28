#!/usr/bin/env bash
# 云端记事本自动备份脚本（兼容 Linux 与 macOS，适用于 crontab）
#
# 安全与可靠性特性：
# - 仅通过 curl --config - (stdin) 传递 Bearer 令牌，不出现在命令行参数与进程列表中
# - 默认强制 HTTPS 且禁止重定向携带凭证
# - 跨平台 mkdir 互斥锁（带陈旧 PID 检测）+ trap 全路径清理临时文件与锁
# - 四层完整性校验（HTTP/Content-Type/非空 -> SHA-256 -> ZIP CRC-32 -> manifest.json 与路径安全）
# - 同分区临时文件原子落盘，失败绝不覆盖或清理任何历史备份

set -euo pipefail
umask 077

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'USAGE'
用法:
  BACKUP_URL="https://your-domain/api/backup/notes" \
  BACKUP_TOKEN_FILE="$HOME/.config/nav-site/backup.token" \
  ./scripts/backup-notes.sh

  或通过配置文件加载:
  BACKUP_ENV_FILE="$HOME/.config/nav-site/backup.env" ./scripts/backup-notes.sh

配置项（均支持环境变量覆盖）:
  BACKUP_ENV_FILE         可选，配置文件路径（环境变量优先级高于配置文件）
  BACKUP_URL              必填，备份接口地址，如 https://your-domain/api/backup/notes
  BACKUP_TOKEN_FILE       推荐，chmod 600 的纯文本令牌文件路径
  BACKUP_TOKEN            备选，直接通过环境变量提供备份令牌
  BACKUP_DIR              默认 $HOME/backups/nav-site-notes
  BACKUP_LOG_FILE         默认 $BACKUP_DIR/backup.log
  BACKUP_KEEP_COUNT       默认 30，按份数保留最新 N 份
  BACKUP_RETENTION_DAYS   默认 0（关闭）；正整数时清理早于 N 天的旧备份
  BACKUP_MIN_KEEP         默认 5，无论按份数还是天数，至少保留最新 M 份
  BACKUP_MAX_RETRIES      默认 3，最大尝试次数（含首次）
  BACKUP_RETRY_DELAY      默认 5，基础重试等待秒数（递增退避）
  BACKUP_CONNECT_TIMEOUT  默认 15，连接超时秒数
  BACKUP_MAX_TIME         默认 120，单次请求最大秒数
  BACKUP_UPDATE_LATEST    默认 1，成功后更新 latest.zip 软链接（0 关闭）
  ALLOW_HTTP              默认 0，仅本地开发/测试时设为 1 允许 http://
USAGE
  exit 0
fi

# ---------------------------------------------------------------------------
# 加载配置文件（同时保留调用方显式传入的环境变量覆盖）
# ---------------------------------------------------------------------------
_has_BACKUP_URL="${BACKUP_URL+1}"; _val_BACKUP_URL="${BACKUP_URL:-}"
_has_BACKUP_TOKEN_FILE="${BACKUP_TOKEN_FILE+1}"; _val_BACKUP_TOKEN_FILE="${BACKUP_TOKEN_FILE:-}"
_has_BACKUP_TOKEN="${BACKUP_TOKEN+1}"; _val_BACKUP_TOKEN="${BACKUP_TOKEN:-}"
_has_BACKUP_DIR="${BACKUP_DIR+1}"; _val_BACKUP_DIR="${BACKUP_DIR:-}"
_has_BACKUP_LOG_FILE="${BACKUP_LOG_FILE+1}"; _val_BACKUP_LOG_FILE="${BACKUP_LOG_FILE:-}"
_has_BACKUP_KEEP_COUNT="${BACKUP_KEEP_COUNT+1}"; _val_BACKUP_KEEP_COUNT="${BACKUP_KEEP_COUNT:-}"
_has_BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS+1}"; _val_BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-}"
_has_BACKUP_MIN_KEEP="${BACKUP_MIN_KEEP+1}"; _val_BACKUP_MIN_KEEP="${BACKUP_MIN_KEEP:-}"
_has_BACKUP_MAX_RETRIES="${BACKUP_MAX_RETRIES+1}"; _val_BACKUP_MAX_RETRIES="${BACKUP_MAX_RETRIES:-}"
_has_BACKUP_RETRY_DELAY="${BACKUP_RETRY_DELAY+1}"; _val_BACKUP_RETRY_DELAY="${BACKUP_RETRY_DELAY:-}"
_has_BACKUP_CONNECT_TIMEOUT="${BACKUP_CONNECT_TIMEOUT+1}"; _val_BACKUP_CONNECT_TIMEOUT="${BACKUP_CONNECT_TIMEOUT:-}"
_has_BACKUP_MAX_TIME="${BACKUP_MAX_TIME+1}"; _val_BACKUP_MAX_TIME="${BACKUP_MAX_TIME:-}"
_has_BACKUP_UPDATE_LATEST="${BACKUP_UPDATE_LATEST+1}"; _val_BACKUP_UPDATE_LATEST="${BACKUP_UPDATE_LATEST:-}"
_has_ALLOW_HTTP="${ALLOW_HTTP+1}"; _val_ALLOW_HTTP="${ALLOW_HTTP:-}"

if [[ -n "${BACKUP_ENV_FILE:-}" ]]; then
  if [[ ! -f "$BACKUP_ENV_FILE" || ! -r "$BACKUP_ENV_FILE" ]]; then
    printf '[%s] [ERROR] 配置文件不存在或不可读: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$BACKUP_ENV_FILE" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$BACKUP_ENV_FILE"
fi

[[ -n "$_has_BACKUP_URL" ]] && BACKUP_URL="$_val_BACKUP_URL"
[[ -n "$_has_BACKUP_TOKEN_FILE" ]] && BACKUP_TOKEN_FILE="$_val_BACKUP_TOKEN_FILE"
[[ -n "$_has_BACKUP_TOKEN" ]] && BACKUP_TOKEN="$_val_BACKUP_TOKEN"
[[ -n "$_has_BACKUP_DIR" ]] && BACKUP_DIR="$_val_BACKUP_DIR"
[[ -n "$_has_BACKUP_LOG_FILE" ]] && BACKUP_LOG_FILE="$_val_BACKUP_LOG_FILE"
[[ -n "$_has_BACKUP_KEEP_COUNT" ]] && BACKUP_KEEP_COUNT="$_val_BACKUP_KEEP_COUNT"
[[ -n "$_has_BACKUP_RETENTION_DAYS" ]] && BACKUP_RETENTION_DAYS="$_val_BACKUP_RETENTION_DAYS"
[[ -n "$_has_BACKUP_MIN_KEEP" ]] && BACKUP_MIN_KEEP="$_val_BACKUP_MIN_KEEP"
[[ -n "$_has_BACKUP_MAX_RETRIES" ]] && BACKUP_MAX_RETRIES="$_val_BACKUP_MAX_RETRIES"
[[ -n "$_has_BACKUP_RETRY_DELAY" ]] && BACKUP_RETRY_DELAY="$_val_BACKUP_RETRY_DELAY"
[[ -n "$_has_BACKUP_CONNECT_TIMEOUT" ]] && BACKUP_CONNECT_TIMEOUT="$_val_BACKUP_CONNECT_TIMEOUT"
[[ -n "$_has_BACKUP_MAX_TIME" ]] && BACKUP_MAX_TIME="$_val_BACKUP_MAX_TIME"
[[ -n "$_has_BACKUP_UPDATE_LATEST" ]] && BACKUP_UPDATE_LATEST="$_val_BACKUP_UPDATE_LATEST"
[[ -n "$_has_ALLOW_HTTP" ]] && ALLOW_HTTP="$_val_ALLOW_HTTP"

# ---------------------------------------------------------------------------
# 默认配置
# ---------------------------------------------------------------------------
BACKUP_URL="${BACKUP_URL:-}"
BACKUP_TOKEN_FILE="${BACKUP_TOKEN_FILE:-}"
BACKUP_TOKEN="${BACKUP_TOKEN:-}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/nav-site-notes}"
BACKUP_LOG_FILE="${BACKUP_LOG_FILE:-$BACKUP_DIR/backup.log}"
BACKUP_KEEP_COUNT="${BACKUP_KEEP_COUNT:-30}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-0}"
BACKUP_MIN_KEEP="${BACKUP_MIN_KEEP:-5}"
BACKUP_MAX_RETRIES="${BACKUP_MAX_RETRIES:-3}"
BACKUP_RETRY_DELAY="${BACKUP_RETRY_DELAY:-5}"
BACKUP_CONNECT_TIMEOUT="${BACKUP_CONNECT_TIMEOUT:-15}"
BACKUP_MAX_TIME="${BACKUP_MAX_TIME:-120}"
BACKUP_UPDATE_LATEST="${BACKUP_UPDATE_LATEST:-1}"
ALLOW_HTTP="${ALLOW_HTTP:-0}"

# ---------------------------------------------------------------------------
# 全局状态与清理钩子
# ---------------------------------------------------------------------------
LOG_READY=0
LOCK_DIR=""
LOCK_ACQUIRED=0
TMP_ZIP=""
HDR_FILE=""
CURL_ERR_FILE=""
TOKEN=""

cleanup() {
  local rc=$?
  if [[ -n "$TMP_ZIP" && -e "$TMP_ZIP" ]]; then
    rm -f "$TMP_ZIP" || true
  fi
  if [[ -n "$HDR_FILE" && -e "$HDR_FILE" ]]; then
    rm -f "$HDR_FILE" || true
  fi
  if [[ -n "$CURL_ERR_FILE" && -e "$CURL_ERR_FILE" ]]; then
    rm -f "$CURL_ERR_FILE" || true
  fi
  if [[ "$LOCK_ACQUIRED" -eq 1 && -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    rm -f "$LOCK_DIR/pid" 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
  exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------
utc_now() {
  date -u '+%Y-%m-%dT%H:%M:%SZ'
}

log_msg() {
  local level="$1"
  shift
  local line
  line="[$(utc_now)] [$level] $*"
  if [[ "$LOG_READY" -eq 1 ]]; then
    printf '%s\n' "$line" >> "$BACKUP_LOG_FILE" 2>/dev/null || true
  fi
  if [[ "$level" == "ERROR" ]]; then
    printf '%s\n' "$line" >&2
  fi
}

log_info()  { log_msg "INFO"  "$@"; }
log_warn()  { log_msg "WARN"  "$@"; }
log_error() { log_msg "ERROR" "$@"; }

die() {
  log_error "$@"
  exit 1
}

is_uint() {
  [[ "$1" =~ ^[0-9]+$ ]]
}

trim_ws() {
  local s="$1"
  # 去除首尾空白与 CR/LF
  s="$(printf '%s' "$s" | tr -d '\r\n')"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

to_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

get_file_mode_octal() {
  local path="$1"
  local mode=""
  if mode="$(stat -c '%a' "$path" 2>/dev/null)"; then
    printf '%s' "$mode"
    return 0
  fi
  if mode="$(stat -f '%Lp' "$path" 2>/dev/null)"; then
    printf '%s' "$mode"
    return 0
  fi
  return 1
}

get_file_mtime_epoch() {
  local path="$1"
  local mtime=""
  if mtime="$(stat -c '%Y' "$path" 2>/dev/null)" && is_uint "$mtime"; then
    printf '%s' "$mtime"
    return 0
  fi
  if mtime="$(stat -f '%m' "$path" 2>/dev/null)" && is_uint "$mtime"; then
    printf '%s' "$mtime"
    return 0
  fi
  return 1
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}' | tr '[:upper:]' '[:lower:]'
  else
    return 1
  fi
}

get_header() {
  local hdr_file="$1"
  local target_name="$2"
  awk -v name="$target_name" '
    BEGIN { target = tolower(name); val = "" }
    {
      sub(/\r$/, "", $0)
      colon = index($0, ":")
      if (colon > 0) {
        k = tolower(substr($0, 1, colon - 1))
        gsub(/^[ \t]+|[ \t]+$/, "", k)
        if (k == target) {
          v = substr($0, colon + 1)
          gsub(/^[ \t]+|[ \t]+$/, "", v)
          val = v
        }
      }
    }
    END { print val }
  ' "$hdr_file"
}

sanitize_snippet() {
  local file="$1"
  local raw=""
  if [[ -f "$file" && -s "$file" ]]; then
    raw="$(head -c 256 "$file" | LC_ALL=C tr '\r\n\t' '   ' | LC_ALL=C tr -cd '\040-\176' || true)"
  fi
  # 防御性脱敏：移除任何可能意外回显的令牌明文
  if [[ -n "$TOKEN" && -n "$raw" ]]; then
    raw="${raw//"$TOKEN"/[REDACTED]}"
  fi
  printf '%s' "$raw"
}

# ---------------------------------------------------------------------------
# 初始化目录与日志
# ---------------------------------------------------------------------------
mkdir -p "$BACKUP_DIR"
log_dir="$(dirname "$BACKUP_LOG_FILE")"
mkdir -p "$log_dir"
touch "$BACKUP_LOG_FILE"
LOG_READY=1

# ---------------------------------------------------------------------------
# 校验配置项与依赖
# ---------------------------------------------------------------------------
command -v curl >/dev/null 2>&1 || die "缺少依赖命令: curl"

is_uint "$BACKUP_KEEP_COUNT" || die "BACKUP_KEEP_COUNT 必须为非负整数: $BACKUP_KEEP_COUNT"
is_uint "$BACKUP_RETENTION_DAYS" || die "BACKUP_RETENTION_DAYS 必须为非负整数: $BACKUP_RETENTION_DAYS"
is_uint "$BACKUP_MIN_KEEP" || die "BACKUP_MIN_KEEP 必须为非负整数: $BACKUP_MIN_KEEP"
is_uint "$BACKUP_MAX_RETRIES" && [[ "$BACKUP_MAX_RETRIES" -ge 1 ]] || die "BACKUP_MAX_RETRIES 必须为正整数: $BACKUP_MAX_RETRIES"
is_uint "$BACKUP_RETRY_DELAY" || die "BACKUP_RETRY_DELAY 必须为非负整数: $BACKUP_RETRY_DELAY"
is_uint "$BACKUP_CONNECT_TIMEOUT" && [[ "$BACKUP_CONNECT_TIMEOUT" -ge 1 ]] || die "BACKUP_CONNECT_TIMEOUT 必须为正整数: $BACKUP_CONNECT_TIMEOUT"
is_uint "$BACKUP_MAX_TIME" && [[ "$BACKUP_MAX_TIME" -ge 1 ]] || die "BACKUP_MAX_TIME 必须为正整数: $BACKUP_MAX_TIME"
[[ "$BACKUP_UPDATE_LATEST" == "0" || "$BACKUP_UPDATE_LATEST" == "1" ]] || die "BACKUP_UPDATE_LATEST 仅支持 0 或 1"
[[ "$ALLOW_HTTP" == "0" || "$ALLOW_HTTP" == "1" ]] || die "ALLOW_HTTP 仅支持 0 或 1"

[[ -n "$BACKUP_URL" ]] || die "未配置 BACKUP_URL"

if [[ "$ALLOW_HTTP" == "0" ]]; then
  if [[ "$BACKUP_URL" != https://* ]]; then
    die "BACKUP_URL 必须以 https:// 开头（本地调试请显式设置 ALLOW_HTTP=1）"
  fi
  CURL_PROTO="=https"
else
  if [[ "$BACKUP_URL" != https://* && "$BACKUP_URL" != http://* ]]; then
    die "BACKUP_URL 必须以 http:// 或 https:// 开头"
  fi
  CURL_PROTO="=http,https"
fi

# 读取并校验备份令牌
if [[ -n "$BACKUP_TOKEN_FILE" ]]; then
  [[ -f "$BACKUP_TOKEN_FILE" && -r "$BACKUP_TOKEN_FILE" ]] || die "令牌文件不存在或不可读: $BACKUP_TOKEN_FILE"
  if mode="$(get_file_mode_octal "$BACKUP_TOKEN_FILE")"; then
    # 检查组权限与其他用户权限位是否非零（兼容 Bash 3.2，不使用负索引切片）
    if [[ "$mode" =~ ^[0-7]+$ ]] && [[ "$(( 8#$mode & 8#077 ))" -ne 0 ]]; then
      log_warn "令牌文件权限过宽（当前 ${mode}），建议执行 chmod 600 \"${BACKUP_TOKEN_FILE}\""
    fi
  fi
  TOKEN="$(trim_ws "$(cat "$BACKUP_TOKEN_FILE")")"
elif [[ -n "$BACKUP_TOKEN" ]]; then
  TOKEN="$(trim_ws "$BACKUP_TOKEN")"
else
  die "未配置备份令牌，请设置 BACKUP_TOKEN_FILE（推荐）或 BACKUP_TOKEN"
fi

[[ -n "$TOKEN" ]] || die "备份令牌为空"
case "$TOKEN" in
  *[[:space:]]*|*\"*|*\\*)
    die "备份令牌包含非法空白或引号字符"
    ;;
esac

# ---------------------------------------------------------------------------
# 跨平台互斥锁（mkdir 原子锁 + 陈旧 PID 清理）
# ---------------------------------------------------------------------------
LOCK_DIR="$BACKUP_DIR/.backup-notes.lock"

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_ACQUIRED=1
    return 0
  fi

  local existing_pid=""
  if [[ -f "$LOCK_DIR/pid" ]]; then
    existing_pid="$(trim_ws "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)")"
  else
    # 避免恰好在另一进程刚 mkdir 尚未写入 pid 的极短窗口误删锁
    sleep 1
    if [[ -f "$LOCK_DIR/pid" ]]; then
      existing_pid="$(trim_ws "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)")"
    fi
  fi

  if [[ -n "$existing_pid" ]] && is_uint "$existing_pid" && kill -0 "$existing_pid" 2>/dev/null; then
    die "已有备份任务正在运行（PID=${existing_pid}），本次跳过"
  fi

  log_warn "检测到陈旧锁目录（PID=${existing_pid:-未知} 已不存在），自动清理后重试"
  rm -rf "$LOCK_DIR" 2>/dev/null || true

  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_ACQUIRED=1
    return 0
  fi

  die "获取互斥锁失败，可能存在并发启动的备份任务"
}

acquire_lock

# ---------------------------------------------------------------------------
# 创建同分区临时文件
# ---------------------------------------------------------------------------
TMP_ZIP="$(mktemp "$BACKUP_DIR/.notes-backup.tmp.XXXXXX")"
HDR_FILE="$(mktemp "$BACKUP_DIR/.notes-backup.hdr.XXXXXX")"
CURL_ERR_FILE="$(mktemp "$BACKUP_DIR/.notes-backup.err.XXXXXX")"

# ---------------------------------------------------------------------------
# 下载与瞬时错误退避重试
# ---------------------------------------------------------------------------
attempt=1
http_code="000"

while [[ "$attempt" -le "$BACKUP_MAX_RETRIES" ]]; do
  : > "$TMP_ZIP"
  : > "$HDR_FILE"
  : > "$CURL_ERR_FILE"

  curl_exit=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl \
      --config - \
      --proto "$CURL_PROTO" \
      --max-redirs 0 \
      --silent \
      --show-error \
      --connect-timeout "$BACKUP_CONNECT_TIMEOUT" \
      --max-time "$BACKUP_MAX_TIME" \
      --dump-header "$HDR_FILE" \
      --output "$TMP_ZIP" \
      --write-out '%{http_code}' \
      "$BACKUP_URL" 2>"$CURL_ERR_FILE"
  )" || curl_exit=$?

  if [[ "$curl_exit" -eq 0 && "$http_code" == "200" ]]; then
    break
  fi

  should_retry=0
  reason=""
  if [[ "$curl_exit" -ne 0 ]]; then
    err_detail="$(sanitize_snippet "$CURL_ERR_FILE")"
    reason="网络请求失败（curl 退出码 ${curl_exit}${err_detail:+: $err_detail}）"
    should_retry=1
  else
    case "$http_code" in
      409|429|502|503|504)
        body_detail="$(sanitize_snippet "$TMP_ZIP")"
        reason="服务端返回瞬时状态 HTTP ${http_code}${body_detail:+ ($body_detail)}"
        should_retry=1
        ;;
      401|403|400|413)
        body_detail="$(sanitize_snippet "$TMP_ZIP")"
        die "备份请求被拒绝（HTTP ${http_code}${body_detail:+: $body_detail}），不重试"
        ;;
      *)
        body_detail="$(sanitize_snippet "$TMP_ZIP")"
        die "备份请求失败（HTTP ${http_code}${body_detail:+: $body_detail}），不重试"
        ;;
    esac
  fi

  if [[ "$should_retry" -eq 1 && "$attempt" -lt "$BACKUP_MAX_RETRIES" ]]; then
    delay_sec=$((BACKUP_RETRY_DELAY * attempt))
    log_warn "第 ${attempt}/${BACKUP_MAX_RETRIES} 次尝试失败：${reason}；${delay_sec} 秒后重试"
    if [[ "$delay_sec" -gt 0 ]]; then
      sleep "$delay_sec"
    fi
    attempt=$((attempt + 1))
  else
    die "备份失败（已尝试 ${attempt}/${BACKUP_MAX_RETRIES} 次）：${reason}"
  fi
done

# ---------------------------------------------------------------------------
# 四层完整性校验（任一层失败即退出，绝不触碰任何历史备份）
# ---------------------------------------------------------------------------

# 第 1 层：HTTP 200 + Content-Type 为 application/zip + 非空文件
content_type="$(to_lower "$(get_header "$HDR_FILE" "Content-Type")")"
if [[ "$content_type" != *application/zip* ]]; then
  die "第 1 层校验失败：响应 Content-Type 异常（实际: ${content_type:-空}）"
fi
if [[ ! -s "$TMP_ZIP" ]]; then
  die "第 1 层校验失败：下载的备份文件为空"
fi

# 第 2 层：X-Backup-SHA256 与本地 SHA-256 一致
expected_sha="$(to_lower "$(get_header "$HDR_FILE" "X-Backup-SHA256")")"
if [[ ! "$expected_sha" =~ ^[0-9a-f]{64}$ ]]; then
  die "第 2 层校验失败：响应头缺少有效的 X-Backup-SHA256"
fi
local_sha="$(compute_sha256 "$TMP_ZIP")" || die "第 2 层校验失败：缺少 sha256sum / shasum / openssl 命令"
if [[ "$local_sha" != "$expected_sha" ]]; then
  die "第 2 层校验失败：SHA-256 不一致（预期 ${expected_sha}，实际 ${local_sha}）"
fi

# 第 3 层：ZIP 结构与 CRC-32 完整性测试
if command -v unzip >/dev/null 2>&1; then
  if ! zip_err="$(unzip -tq "$TMP_ZIP" 2>&1)"; then
    zip_err="$(printf '%s' "$zip_err" | LC_ALL=C tr '\r\n' '  ' || true)"
    die "第 3 层校验失败：unzip -tq 检测异常（${zip_err:0:240}）"
  fi
elif command -v python3 >/dev/null 2>&1; then
  if ! zip_err="$(python3 -m zipfile -t "$TMP_ZIP" 2>&1)"; then
    zip_err="$(printf '%s' "$zip_err" | LC_ALL=C tr '\r\n' '  ' || true)"
    die "第 3 层校验失败：python3 zipfile 完整性检测异常（${zip_err:0:240}）"
  fi
else
  die "第 3 层校验失败：系统缺少 unzip 与 python3，无法验证 ZIP 完整性"
fi

# 第 4 层：manifest.json 结构、条目数量与路径安全校验
notes_count_hdr="$(trim_ws "$(get_header "$HDR_FILE" "X-Backup-Notes-Count")")"
folders_count_hdr="$(trim_ws "$(get_header "$HDR_FILE" "X-Backup-Folders-Count")")"

if command -v python3 >/dev/null 2>&1; then
  if ! manifest_err="$(python3 - "$TMP_ZIP" "$notes_count_hdr" "$folders_count_hdr" 2>&1 <<'PYEOF'
import json
import sys
import zipfile

zip_path = sys.argv[1]
hdr_notes = sys.argv[2]
hdr_folders = sys.argv[3]

def is_safe_zip_path(path, allow_trailing_slash=False):
    if not isinstance(path, str) or not path:
        return False
    if path.startswith('/') or '\\' in path or '\x00' in path:
        return False
    trimmed = path[:-1] if (allow_trailing_slash and path.endswith('/')) else path
    if not trimmed:
        return False
    for seg in trimmed.split('/'):
        if seg in ('', '.', '..'):
            return False
    return True

with zipfile.ZipFile(zip_path, 'r') as zf:
    raw_names = zf.namelist()
    for name in raw_names:
        if not is_safe_zip_path(name, allow_trailing_slash=True):
            print(f'归档包含不安全路径: {name}')
            sys.exit(1)

    names = set(raw_names)
    if 'manifest.json' not in names:
        print('归档缺少 manifest.json')
        sys.exit(1)

    try:
        manifest = json.loads(zf.read('manifest.json').decode('utf-8'))
    except Exception as exc:
        print(f'manifest.json 解析失败: {exc}')
        sys.exit(1)

    if not isinstance(manifest, dict):
        print('manifest.json 根节点不是对象')
        sys.exit(1)

    schema_ver = manifest.get('schemaVersion')
    if type(schema_ver) is not int or schema_ver != 1:
        print(f'不支持的 schemaVersion: {schema_ver!r}')
        sys.exit(1)

    stats = manifest.get('stats')
    if not isinstance(stats, dict):
        print('manifest.json 缺少 stats 对象')
        sys.exit(1)

    total_notes = stats.get('totalNotes')
    if type(total_notes) is not int or total_notes < 0:
        print(f'manifest.json stats.totalNotes 非法: {total_notes!r}')
        sys.exit(1)

    if hdr_notes != '':
        try:
            expected_notes = int(hdr_notes)
        except ValueError:
            print(f'X-Backup-Notes-Count 响应头非法: {hdr_notes!r}')
            sys.exit(1)
        if total_notes != expected_notes:
            print(f'笔记数量不匹配: manifest={total_notes}, header={expected_notes}')
            sys.exit(1)

    notes = manifest.get('notes')
    if not isinstance(notes, list):
        print('manifest.json 缺少 notes 数组')
        sys.exit(1)
    if len(notes) != total_notes:
        print(f'notes 数组长度与 stats.totalNotes 不一致: {len(notes)} vs {total_notes}')
        sys.exit(1)

    for idx, item in enumerate(notes):
        if not isinstance(item, dict):
            print(f'notes[{idx}] 不是对象')
            sys.exit(1)
        p = item.get('path')
        if not is_safe_zip_path(p, allow_trailing_slash=False):
            print(f'notes[{idx}].path 非法或存在路径穿越: {p!r}')
            sys.exit(1)
        if p not in names:
            print(f'notes[{idx}].path 在归档中不存在: {p}')
            sys.exit(1)

    folders = manifest.get('folders')
    if folders is not None:
        if not isinstance(folders, list):
            print('manifest.json folders 字段不是数组')
            sys.exit(1)
        if hdr_folders != '':
            try:
                expected_folders = int(hdr_folders)
            except ValueError:
                print(f'X-Backup-Folders-Count 响应头非法: {hdr_folders!r}')
                sys.exit(1)
            if len(folders) != expected_folders:
                print(f'文件夹数量不匹配: manifest={len(folders)}, header={expected_folders}')
                sys.exit(1)
        for idx, folder in enumerate(folders):
            if not isinstance(folder, dict):
                print(f'folders[{idx}] 不是对象')
                sys.exit(1)
            fp = folder.get('path')
            if fp is not None:
                if not is_safe_zip_path(fp, allow_trailing_slash=True):
                    print(f'folders[{idx}].path 非法或存在路径穿越: {fp!r}')
                    sys.exit(1)
                if fp not in names:
                    print(f'folders[{idx}].path 在归档中不存在: {fp}')
                    sys.exit(1)
PYEOF
  )"; then
    manifest_err="$(printf '%s' "$manifest_err" | LC_ALL=C tr '\r\n' '  ' || true)"
    die "第 4 层校验失败：${manifest_err:0:240}"
  fi
elif command -v unzip >/dev/null 2>&1; then
  zip_entries="$(unzip -Z1 "$TMP_ZIP" 2>/dev/null)" || die "第 4 层校验失败：无法列出 ZIP 条目"
  if ! grep -Fxq 'manifest.json' <<< "$zip_entries"; then
    die "第 4 层校验失败：归档缺少 manifest.json"
  fi
  if awk '
    /^\// || /\\/ || /(^|\/)\.\.(\/|$)/ || /(^|\/)\.(\/|$)/ { exit 1 }
  ' <<< "$zip_entries"; then
    log_warn "系统未安装 python3，已通过 unzip -Z1 确认包含 manifest.json 与路径安全（跳过 JSON 字段深度校验）"
  else
    die "第 4 层校验失败：归档包含不安全路径"
  fi
else
  die "第 4 层校验失败：缺少 python3 与 unzip，无法校验 manifest.json"
fi

# ---------------------------------------------------------------------------
# 原子落盘与 latest.zip 软链更新
# ---------------------------------------------------------------------------
ts="$(date -u '+%Y%m%d-%H%M%SZ')"
target_zip="$BACKUP_DIR/notes-backup-${ts}.zip"
if [[ -e "$target_zip" ]]; then
  suffix=1
  while :; do
    candidate="$(printf '%s/notes-backup-%s_%02d.zip' "$BACKUP_DIR" "$ts" "$suffix")"
    if [[ ! -e "$candidate" ]]; then
      target_zip="$candidate"
      break
    fi
    suffix=$((suffix + 1))
  done
fi

file_bytes="$(wc -c < "$TMP_ZIP" | tr -d '[:space:]')"
mv "$TMP_ZIP" "$target_zip"
# 已完成原子落盘，清空 TMP_ZIP 防止 trap 误删
TMP_ZIP=""

if [[ "$BACKUP_UPDATE_LATEST" == "1" ]]; then
  ln -sfn "$(basename "$target_zip")" "$BACKUP_DIR/latest.zip"
fi

log_info "备份成功: file=$(basename "$target_zip") bytes=${file_bytes} notes=${notes_count_hdr:-?} folders=${folders_count_hdr:-?} sha256=${local_sha}"

# ---------------------------------------------------------------------------
# 保留策略清理（仅在新备份成功落盘后执行）
# ---------------------------------------------------------------------------
effective_keep="$BACKUP_KEEP_COUNT"
if [[ "$BACKUP_MIN_KEEP" -gt "$effective_keep" ]]; then
  effective_keep="$BACKUP_MIN_KEEP"
fi

sorted_names="$(
  for f in "$BACKUP_DIR"/notes-backup-*.zip; do
    [[ -f "$f" && ! -L "$f" ]] || continue
    basename "$f"
  done | LC_ALL=C sort -r
)"

pruned_count=0
idx=0
now_epoch="$(date -u '+%s')"
retention_secs=$((BACKUP_RETENTION_DAYS * 86400))

while IFS= read -r name; do
  [[ -n "$name" ]] || continue
  idx=$((idx + 1))
  full_path="$BACKUP_DIR/$name"

  # 永远不删除刚落盘的新备份，也不低于最小保留份数
  if [[ "$full_path" == "$target_zip" || "$idx" -le "$BACKUP_MIN_KEEP" ]]; then
    continue
  fi

  remove_file=0
  if [[ "$idx" -gt "$effective_keep" ]]; then
    remove_file=1
  elif [[ "$BACKUP_RETENTION_DAYS" -gt 0 ]]; then
    if mtime="$(get_file_mtime_epoch "$full_path")"; then
      age_secs=$((now_epoch - mtime))
      if [[ "$age_secs" -ge "$retention_secs" ]]; then
        remove_file=1
      fi
    fi
  fi

  if [[ "$remove_file" -eq 1 ]]; then
    if rm -f "$full_path"; then
      pruned_count=$((pruned_count + 1))
    else
      log_warn "清理旧备份失败: $name"
    fi
  fi
done <<< "$sorted_names"

if [[ "$pruned_count" -gt 0 ]]; then
  log_info "已按保留策略清理 ${pruned_count} 份历史备份（keep=${effective_keep}, min_keep=${BACKUP_MIN_KEEP}, days=${BACKUP_RETENTION_DAYS}）"
fi
