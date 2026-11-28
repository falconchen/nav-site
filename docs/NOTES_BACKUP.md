# 记事本自动备份

面向服务器、NAS 或个人电脑的定时自动备份方案：通过独立的只读备份令牌拉取全量记事本 ZIP 快照，配合 [backup-notes.sh](../scripts/backup-notes.sh) 脚本接入 Linux / macOS `crontab`，实现带完整性校验与保留策略的无人值守备份。

与网页端手动「导出所有笔记」（见 [notes-export.md](notes-export.md)）的区别：

| 项目 | 网页端「导出所有笔记」 | 自动备份接口 `GET /api/backup/notes` |
| --- | --- | --- |
| 触发方式 | 浏览器登录态手动点击 | `crontab` / 脚本无人值守定时拉取 |
| 鉴权凭证 | 网页会话 JWT | 独立只读备份令牌（`navnbk_`） |
| 目录结构 | 扁平放在压缩包根目录，不含空文件夹 | 完整保留 `notes/<文件夹>/` 层级与空文件夹 |
| 正文内容 | 尾部附加分类与时间信息 | 原始 UTF-8 正文，不做改写 |
| 元数据清单 | 无 | 根目录包含 `manifest.json` |
| 压缩方式 | 浏览器端 DEFLATE 压缩 | 服务端零依赖 `STORE`（无压缩）+ CRC-32 + 整包 SHA-256 |

---

## 生成只读备份令牌

1. 登录站点首页，点击右上角用户头像打开菜单，进入 **「个人令牌」** 弹窗。
2. 滚动到下方的 **「记事本自动备份」** 区块，可一键复制你的备份接口地址（`https://<你的域名>/api/backup/notes`）。
3. 填写易于区分的令牌名称（如 `NAS 每日备份`、`MacBook cron`），点击生成：
   - 令牌以 `navnbk_` 开头，**明文仅展示这一次**，关闭弹窗后自动清空；
   - 每个账号最多同时保留 **5 个** 备份令牌；
   - 不再使用时可在同一列表里 3 秒内连续点击两次 **「吊销」** 立即停用。

### 权限边界

备份令牌遵循最小权限原则，与个人令牌（`navpat_`）、网页登录 JWT 和 MCP 授权完全隔离：

- `navnbk_` **只能**调用 `GET /api/backup/notes` 下载本账号记事本只读快照，**无法**写入、修改或删除任何笔记，也**无法**访问 `/api/v1/*`、`/mcp`、`/api/notes/*`、`/api/tokens*` 和 `/api/backup/tokens*`；
- 个人令牌（`navpat_`）和网页登录 JWT 也**不能**调用 `GET /api/backup/notes`；
- 备份过程对 Redis 严格 100% 只读（仅执行 `GET` / `MGET`，零写入）。

---

## HTTPS API 规范

### 下载全量笔记快照：`GET /api/backup/notes`

**请求头：**

```http
Authorization: Bearer navnbk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- 仅支持 `Authorization: Bearer ...` 传参，不支持 URL query 参数。
- 限流：按 IP 每分钟最多 20 次；鉴权通过后按用户每分钟最多 6 次。

**成功响应（`200 OK`）：**

响应体为标准 ZIP 二进制流（`STORE` 方法），响应头如下：

| 响应头 | 说明 |
| --- | --- |
| `Content-Type` | `application/zip` |
| `Content-Disposition` | `attachment; filename="notes-backup-YYYYMMDD-HHMMSSZ.zip"` |
| `Cache-Control` | `no-store` |
| `X-Robots-Tag` | `noindex, nofollow` |
| `X-Backup-Format` | 格式版本号，当前固定为 `1` |
| `X-Backup-Notes-Count` | 本次快照包含的笔记总数 |
| `X-Backup-Folders-Count` | 本次快照包含的文件夹总数 |
| `X-Backup-SHA256` | 整个 ZIP 响应体的 SHA-256 十六进制摘要（小写） |

**错误响应（统一 JSON，`Cache-Control: no-store`）：**

| HTTP 状态码 | `code` | 含义与处理建议 |
| --- | --- | --- |
| `401` | `BACKUP_TOKEN_INVALID` | 缺少请求头、令牌前缀不是 `navnbk_`、无效或已吊销。不会自动重试，请核对令牌文件 |
| `409` | `BACKUP_CONCURRENT_MODIFICATION` | 备份期间笔记正被频繁编辑，服务端多次重读仍未取得一致快照（带 `Retry-After: 5`）。脚本会自动退避重试 |
| `413` | `BACKUP_TOO_LARGE` | 笔记正文总大小超过服务端单次打包安全上限（默认 50 MB） |
| `429` | `RATE_LIMITED` | 触发 IP 或用户级限流，脚本会自动退避重试 |
| `500` | `BACKUP_INCONSISTENT_DATA` | 多次读取均发现索引指向的笔记正文缺失（异常孤儿索引），服务端拒绝产出空文件以防静默丢数据 |
| `503` | `STORAGE_UNAVAILABLE` / `TOKEN_STORAGE_UNAVAILABLE` | Redis 或 KV 暂不可用，脚本会自动退避重试 |

### 备份令牌管理接口（仅网页登录会话 JWT）

以下接口仅供首页弹窗调用，需要网页登录 JWT（`requireSession`），不接受 `navnbk_` 或 `navpat_`：

- `GET /api/backup/tokens` — 列出当前用户的备份令牌（不含明文与摘要）与上限（`limit: 5`）
- `POST /api/backup/tokens` — 生成新备份令牌，请求体 `{ "name": "可选名称（最多 50 字）" }`，成功返回 `201` 与一次性明文
- `DELETE /api/backup/tokens/:id` — 吊销当前用户指定的备份令牌

---

## ZIP 与 `manifest.json` 格式

### 目录结构

```text
manifest.json
notes/
  未归档笔记.md
  工作/
    周报.md
    会议纪要.txt
  空文件夹/
```

- **内容完整**：包含当前账号下的全部公开笔记、私有笔记、未归档笔记以及所有文件夹（含 0 条笔记的空文件夹）；本机未保存草稿不在云端，不包含在内。
- **正文原样保存**：Markdown 为 `.md`，纯文本为 `.txt`，UTF-8 编码，逐字节保留原始正文，不附加网页手动导出中的尾部元信息。
- **跨平台编码与路径安全**：
  - ZIP 头部统一置 UTF-8 标志位（General Purpose Bit Flag `0x0800`），macOS / Linux / Windows 标准解压工具均不会出现中文文件名乱码；
  - 文件夹名与笔记标题统一做 Unicode `NFC` 规范化，替换非法路径字符、控制字符及双向排版控制符，防御 Windows 保留名（加 `_` 前缀）与路径穿越；
  - 单段名称按 Unicode 码点边界截断（≤ 80 码点且 ≤ 180 UTF-8 字节），避免多字节中文/Emoji 被截断或超出文件系统 255 字节上限；
  - 同目录按大小写不敏感去重，重名按 `(2)`、`(3)` 递增编号；`notes/` 根下文件夹与未归档笔记共享去重集合，杜绝解压冲突。
- **确定性排序**：文件夹和笔记按 `(createdAt, id)` 升序打包，内容无变化时重名编号稳定一致。

### `manifest.json` 示例

```json
{
  "schemaVersion": 1,
  "exportedAt": "2026-11-28T08:07:31.000Z",
  "stats": {
    "totalNotes": 12,
    "totalFolders": 3,
    "unfiledNotes": 2,
    "publicNotes": 1,
    "privateNotes": 11
  },
  "folders": [
    {
      "id": "folder-uuid",
      "name": "工作",
      "createdAt": "2026-10-01T01:02:03.000Z",
      "path": "notes/工作/",
      "noteCount": 10
    }
  ],
  "notes": [
    {
      "id": "note-uuid",
      "title": "原始标题",
      "folderId": "folder-uuid",
      "folderName": "工作",
      "syntax": "markdown",
      "createdAt": "2026-10-01T01:02:03.000Z",
      "updatedAt": "2026-10-04T01:02:03.000Z",
      "isPublic": true,
      "publicId": "AbC123_-xYz0",
      "length": 1234,
      "path": "notes/工作/原始标题.md"
    }
  ]
}
```

- `manifest.json` 不含 `userId` 或任何令牌信息。
- 若存在 `folderId` 指向已删除文件夹的历史孤立笔记，`folderName` 为 `null`，归入 `notes/` 根下保存，不会丢失。

---

## Linux 与 macOS 自动备份配置

仓库已提供可直接使用的跨平台脚本 [scripts/backup-notes.sh](../scripts/backup-notes.sh)（兼容 Bash 3.2+，无 GNU 独有参数依赖）。

### 1. 准备脚本与 `chmod 600` 令牌文件

将脚本放到固定目录（或直接使用仓库内的路径），并创建仅本人可读写的配置与令牌文件：

```bash
# 创建仅当前用户可访问的配置目录
mkdir -p "$HOME/.config/nav-site"
chmod 700 "$HOME/.config/nav-site"

# 写入在网页弹窗生成的只读备份令牌（替换为你自己的令牌）
printf '%s\n' 'navnbk_替换为你的备份令牌' > "$HOME/.config/nav-site/backup.token"
chmod 600 "$HOME/.config/nav-site/backup.token"

# 确认脚本有可执行权限
chmod +x /path/to/nav-site/scripts/backup-notes.sh
```

推荐使用独立的环境配置文件 `$HOME/.config/nav-site/backup.env`（同样设为 `chmod 600`），避免把参数堆在 crontab 行里：

```bash
cat > "$HOME/.config/nav-site/backup.env" <<'EOF'
BACKUP_URL="https://your-domain.example/api/backup/notes"
BACKUP_TOKEN_FILE="$HOME/.config/nav-site/backup.token"
BACKUP_DIR="$HOME/backups/nav-site-notes"
BACKUP_KEEP_COUNT=30
BACKUP_RETENTION_DAYS=0
BACKUP_MIN_KEEP=5
BACKUP_UPDATE_LATEST=1
EOF
chmod 600 "$HOME/.config/nav-site/backup.env"
```

### 2. 手动试运行

配置定时任务前，先手动跑一次验证连通性与校验流程：

```bash
BACKUP_ENV_FILE="$HOME/.config/nav-site/backup.env" /path/to/nav-site/scripts/backup-notes.sh
```

检查输出文件与日志：

```bash
ls -la "$HOME/backups/nav-site-notes"
tail -n 20 "$HOME/backups/nav-site-notes/backup.log"
unzip -l "$HOME/backups/nav-site-notes/latest.zip"
```

### 3. Linux `crontab` 示例

执行 `crontab -e`，例如每天凌晨 03:15 自动备份：

```cron
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin

15 3 * * * BACKUP_ENV_FILE="/home/你的用户名/.config/nav-site/backup.env" /path/to/nav-site/scripts/backup-notes.sh
```

> 说明：脚本本身会将常规日志与错误写入 `$BACKUP_LOG_FILE`，仅在发生错误时同时输出到 `stderr`（方便 cron 邮件或监控告警捕获）。如不需要 cron 发送输出，可在行尾追加 `>/dev/null 2>&1`。

### 4. macOS `crontab` 示例

执行 `crontab -e`，注意 macOS 的 cron 默认 `PATH` 较窄，建议显式声明（含 Homebrew 路径）：

```cron
SHELL=/bin/bash
PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin

15 3 * * * BACKUP_ENV_FILE="/Users/你的用户名/.config/nav-site/backup.env" /path/to/nav-site/scripts/backup-notes.sh
```

**macOS 额外注意事项：**

- **磁盘访问权限**：若 `BACKUP_DIR` 或 `BACKUP_TOKEN_FILE` 放在 `~/Documents`、`~/Desktop`、`~/Downloads` 或 iCloud Drive 下，macOS TCC 可能拦截 `cron` 访问。建议放在 `$HOME/backups/...` 与 `$HOME/.config/...`，或到「系统设置 → 隐私与安全性 → 完全磁盘访问权限」为 `/usr/sbin/cron` 授权。
- **睡眠补跑**：笔记本在计划时间合盖睡眠时，`cron` 不会在唤醒后补跑；若希望唤醒后自动补跑，可改用 macOS `launchd`（`StartCalendarInterval`）调用同一个 `scripts/backup-notes.sh`。

### 5. 脚本配置项与校验机制

全部配置项均支持在 `BACKUP_ENV_FILE` 中设置，也支持通过命令行环境变量临时覆盖（环境变量优先级更高）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `BACKUP_ENV_FILE` | 空 | 可选配置文件路径 |
| `BACKUP_URL` | 无（必填） | 备份接口完整 URL |
| `BACKUP_TOKEN_FILE` | 空 | 推荐，权限 `600` 的令牌文件路径（自动去除首尾空白与换行） |
| `BACKUP_TOKEN` | 空 | 备选，直接传入令牌（未设置 `BACKUP_TOKEN_FILE` 时生效） |
| `BACKUP_DIR` | `$HOME/backups/nav-site-notes` | 备份保存目录（新建目录与文件默认 `umask 077`） |
| `BACKUP_LOG_FILE` | `$BACKUP_DIR/backup.log` | 日志文件路径（本地时间戳，不含令牌） |
| `BACKUP_KEEP_COUNT` | `30` | 按份数保留最新 N 份备份 |
| `BACKUP_RETENTION_DAYS` | `0` | 按天数清理阈值；`0` 表示不按天额外清理 |
| `BACKUP_MIN_KEEP` | `5` | 最小保底份数，无论按份数还是按天数，永远至少保留最新 M 份 |
| `BACKUP_MAX_RETRIES` | `3` | 最大尝试次数（遇到网络错误或 `409`/`429`/`502`/`503`/`504` 自动重试） |
| `BACKUP_RETRY_DELAY` | `5` | 基础退避秒数（第 k 次失败等待 `k * BACKUP_RETRY_DELAY` 秒） |
| `BACKUP_CONNECT_TIMEOUT` | `15` | `curl` 连接超时秒数 |
| `BACKUP_MAX_TIME` | `120` | 单次请求总超时秒数 |
| `BACKUP_UPDATE_LATEST` | `1` | 设为 `1` 时成功后原子更新 `$BACKUP_DIR/latest.zip` 软链接 |
| `ALLOW_HTTP` | `0` | 为 `0` 时强制 `https://` 与 `--proto '=https'`；仅本地开发/测试可设为 `1` |

脚本内置**四层完整性校验**，任何一层失败都会立即删除临时文件、记录错误日志并以非零状态退出，**绝不触碰任何历史备份或执行清理**：

1. 校验 HTTP `200`、`Content-Type` 包含 `application/zip` 且文件非空；
2. 校验响应头 `X-Backup-SHA256` 与本地 `sha256sum`（Linux）/ `shasum -a 256`（macOS）完全一致；
3. 校验 ZIP 归档结构与所有文件 CRC-32（优先 `unzip -tq`，缺失时回退 `python3 -m zipfile -t`）；
4. 校验归档包含 `manifest.json`（存在 `python3` 时进一步核对 `schemaVersion == 1`、`stats.totalNotes` 与 `X-Backup-Notes-Count` 一致，且全部 `notes[].path` / `folders[].path` 无路径穿越并实际存在于归档中）。

全部通过后才会通过同分区 `mv` 原子落盘为 `notes-backup-YYYYMMDD-HHMMSS.zip`（本机本地时间），随后再按保留策略清理旧备份。

---

## 安全与架构说明

- **令牌不落命令行**：脚本通过 `curl --config -` 从标准输入传入 `Authorization` 头，令牌不会出现在 `crontab` 命令行参数、`ps` 进程列表或日志文件中，且默认 `--max-redirs 0` 禁止重定向转发凭证。
- **KV 吊销约 60 秒最终一致窗口**：备份令牌存储在 Cloudflare KV（仅存 SHA-256 摘要，不存明文）。受 KV 全球边缘缓存最终一致性特性影响，在网页吊销令牌后，其它边缘节点最长约 60 秒内仍可能识别该令牌（与个人令牌 `navpat_` 行为一致）。
- **Workers Free 套餐与 `STORE` 打包**：Cloudflare Workers Free 套餐单次请求上限为 **10ms CPU、50 次子请求、128MB 内存**。因此：
  - 数据读取采用 Upstash Redis REST 批量 `MGET` 分片（满额 500 条笔记也仅需约 10–15 次子请求）；
  - ZIP 打包采用零依赖 `STORE`（无压缩）模式 + 查表 CRC-32 + 整包一次原生 `crypto.subtle.digest('SHA-256')`，避免 JS 侧 DEFLATE 压缩击穿 10ms CPU 限制；
  - 代价是备份 ZIP 体积略大于压缩后的体积（约等于笔记明文总大小 + 少量头开销），且服务端设了 50 MB 内存安全上限；如果你的记事本总量未来增长到 10–20 MB 以上，在 Free 套餐下仍可能受到单请求 JSON 解析 CPU 上限的制约，届时建议升级 Workers Paid 或自行压缩本地归档。
- **只读与一致性快照**：服务端备份前、后两次读取索引并校验每条笔记正文非空、长度与标题匹配，若撞上并发编辑会自动短时重试，持续冲突时返回 `409` 由本地脚本稍后重试，避免产出目录与正文错位的残缺备份。
- **本地归档存储安全**：下载的 ZIP 为标准未加密压缩包（方便随时用系统工具恢复）。脚本默认 `umask 077` 确保备份目录和文件仅属主可访问；如需同步到第三方网盘或对象存储，建议在本地套一层加密（如 `age`、`gpg` 或 `rclone crypt`）。

---

## 常见错误排查

- **HTTP `401`（`BACKUP_TOKEN_INVALID`）**
  - 检查令牌文件是否误用了个人令牌（`navpat_`）而非备份令牌（`navnbk_`）；
  - 确认令牌未在网页弹窗中被吊销，或文件末尾是否混入了多余符号；
  - 确认接口地址指向 `/api/backup/notes` 而非 `/api/notes`。
- **HTTP `409`（`BACKUP_CONCURRENT_MODIFICATION`）**
  - 备份期间恰好有设备在高频保存笔记，脚本默认会退避重试 3 次；如果仍持续冲突，可适当调大 `BACKUP_MAX_RETRIES` / `BACKUP_RETRY_DELAY`，或把 cron 调度避开日常写作高峰。
- **HTTP `413`（`BACKUP_TOO_LARGE`）**
  - 全部笔记明文体积超过服务端安全上限（50 MB），可清理超大冗余笔记或先用网页端分批整理。
- **HTTP `429`（`RATE_LIMITED`）**
  - 超过每分钟 6 次（按用户）或 20 次（按 IP）的限流阈值，检查是否有多个 cron 任务重复配置。
- **HTTP `500`（`BACKUP_INCONSISTENT_DATA`）或 `503`（`STORAGE_UNAVAILABLE`）**
  - `503` 通常是 Upstash Redis 或 Cloudflare KV 临时波动，等待下次重试即可；
  - `500` 表示多次读取均发现索引记录存在但对应正文缺失，可先在网页端检查异常笔记，再联系维护者排查。
- **日志提示「已有备份任务正在运行」**
  - 脚本通过 `$BACKUP_DIR/.backup-notes.lock` 防止重入；若上次任务异常退出且原进程已结束，下次运行会自动清理陈旧锁。
- **日志提示缺少 `unzip` 或 `python3`**
  - Debian / Ubuntu：`sudo apt-get install -y unzip python3`；
  - Alpine：`apk add --no-cache bash curl unzip python3`；
  - macOS：系统自带 `/usr/bin/unzip` 与 `/usr/bin/shasum`，确认 `crontab` 中配置了正确的 `PATH`。
- **日志提示 `BACKUP_URL 必须以 https:// 开头`**
  - 生产环境强制 HTTPS；仅本机开发调试 `http://127.0.0.1:8787/api/backup/notes` 时可显式传入 `ALLOW_HTTP=1`。
