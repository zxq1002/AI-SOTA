# 支持站点数据库定时同步备份至 Oracle Cloud Object Storage（S3 兼容接口）

> 版本 v1.54.0 · 更新日期 2026-12-03 · 状态：待实施

Relates to #153

---

## 1. 问题与目标

### 1.1 现状与痛点

当前站点数据库为 SQLite（WAL 模式，位于宿主机 `$DEPLOY_DIR/data/site.db`），已有备份机制均停留在单机或手工触发层面：

- **应用内定时备份**：`src/server.js` 每 10 分钟调用 `store.backupIfDue(config.backupDir)`，通过 `VACUUM INTO` 生成一致性快照到 `$DEPLOY_DIR/data/backups/site-YYYYMMDD-HHMMSS.db` 并按后台策略轮转清理。
- **手工拉取备份**：`./deploy/deploy.sh backup` 通过 `docker compose exec -T app node src/tasks.js backup` 生成快照并下载到本地 `backups/`，依赖人工执行。
- **核心风险**：当服务器磁盘故障、实例误删或整机不可恢复时，仅存放在本机 `$DEPLOY_DIR/data/backups/` 的备份会随之丢失，缺少自动化异地容灾副本。

### 1.2 目标与成功标准

在 `deploy/` 部署体系内新增**可选**的宿主机定时异地备份能力，将 SQLite 在线一致性快照压缩后单向上传至 Oracle Cloud Infrastructure (OCI) Object Storage（利用 20 GB Always Free 私有 Standard 桶与桶生命周期规则自动清理历史），**不修改站点业务代码和数据库结构**。

可量化成功标准：

1. **默认零影响**：`BACKUP_REMOTE_ENABLED=false`（默认或未配置）时，`deploy/deploy.sh` 行为与现有完全一致，不安装额外依赖、不启用定时任务；若服务器上曾启用 `ai-sota-backup.timer`，重新部署后自动停用并禁用，不影响本地备份。
2. **Fail-Closed 与最小权限隔离**：`BACKUP_REMOTE_ENABLED=true` 且缺少任一必填项或格式非法时，部署在连接服务器前即中止报错；部署成功后 `/etc/ai-sota-backup.env` 权限严格为 `root:root 0600`，不挂载进容器、对 `aidg` / `aidg-worker` / `ai-sota-seat` 均不可读，`ai-sota-backup.timer` 处于 `active` 状态。
3. **一致性与只传不删**：备份脚本复用 `docker compose exec -T app node src/tasks.js backup` 获取一致性快照（不直接拷贝运行中的 `site.db` / `-wal` / `-shm`），在 `0700` 临时目录 `gzip` 压缩为 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz`，通过 `rclone copyto` 单向上传（不执行任何远端删除或 `sync`），退出时由 `trap` 无条件清理临时目录。
4. **静默成功与脱敏失败告警**：上传成功仅写常规日志、不发推送；任一环节失败时复用 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` 发送失败告警（仅含失败阶段与脱敏错误摘要，凭据不出现在命令行参数、日志或告警正文中）。
5. **端到端可恢复**：实机手动触发 `sudo systemctl start ai-sota-backup.service` 后，OCI 桶收到 `.sqlite.gz`，下载解压后执行 `sqlite3 <file> "PRAGMA integrity_check;"` 返回 `ok`，并有可按步执行的恢复文档。

---

## 2. 范围与非目标

### 2.1 本次范围

1. **部署配置模板（`deploy/deploy.env.example`）**：新增可选异地备份配置段，默认 `BACKUP_REMOTE_ENABLED=false`。
2. **宿主机定时备份脚本（`deploy/backup-remote.sh`）**：在线快照调用、`0700` 临时目录压缩与 `gzip -t` 校验、`rclone copyto` 单向上传、`trap` 无条件清理、`flock` 防并发重入、失败时脱敏 PushPlus 告警。
3. **部署脚本集成（`deploy/deploy.sh` 与 `deploy/release-guard.sh`）**：白名单配置解析、本地 Fail-Closed 校验、ARM64 `rclone` 检查与安装、凭据文件原子写入与权限校验、`systemd` service/timer 部署与状态核验、`BACKUP_REMOTE_ENABLED=false` 时自动停用已有 timer、受控发布组件备份归档兼容及 `status` 子命令展示。
4. **测试覆盖**：新增 `test/backup-remote.test.js`，扩展 `test/deploy.test.js`，覆盖所有核心路径与异常边界。
5. **运维与安全文档（`docs/deployment.md`、`docs/security.md`）**：补充 OCI 控制台一次性配置步骤（私有桶、60 天自动过期 Lifecycle Policy、最小权限策略与 Customer Secret Key）、`deploy/deploy.env` 填写说明、手工验收与极简恢复步骤，以及安全凭据存放清单更新。
6. **版本与变更记录（代码实施阶段同步）**：本项目按向下兼容功能新增升 minor（`v1.54.0` → `v1.55.0`），代码 PR 合并前同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 及有内容修改的 `docs/*.md` 项目版本头。

### 2.2 非目标

- 不修改站点业务代码（`src/`）、数据库 schema（`src/db.js`）、Docker 镜像（`Dockerfile`）或容器挂载定义（`deploy/docker-compose.yml`）。
- 不修改讨论执行器（`discuss/worker.py`）及其 `VERSION`。
- 不在后台 Web UI 增加异地备份配置页、状态展示或远端文件浏览/删除功能。
- 不实现客户端加密（依赖 OCI 服务端默认加密与 HTTPS 传输）、不实现增量备份、不实现多云抽象层或多对象存储后端插件化。
- 不在备份脚本中执行任何远端清理、过期删除或 `rclone sync`；历史清理完全交由 OCI 桶生命周期规则托管。
- 不修改 `.github/workflows/`、`.github/tri-agent.json`、`scripts/ci/` 等控制面文件（现有 `deploy.yml` 已直接透传完整 `DEPLOY_ENV` Secret 到 `deploy/deploy.env` 并调用 `deploy/deploy.sh`）。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

- **数据库在线快照链路**：`deploy/docker-compose.yml` 将宿主机 `$DEPLOY_DIR/data`（属主 `1000:1000`，权限 `0700`）挂载为容器内 `/data`。容器内 `src/tasks.js`（`process.umask(0o077)`）收到 `backup` 子命令后调用 `store.backup(config.backupDir)`（`src/services/store.js`）：执行 `VACUUM INTO ?` 写入 `/data/backups/site-YYYYMMDD-HHMMSS.db`，再调用 `pruneBackups(dir)` 按后台本地策略清理过期文件，最后在 stdout 输出容器内路径 `/data/backups/site-YYYYMMDD-HHMMSS.db`。`deploy/deploy.sh` 的 `cmd_backup()` 与升级前自动备份均复用该命令。
- **PushPlus 通知契约**：站点在 `src/lib/pushplus.js` 中调用 `POST https://www.pushplus.plus/send`，请求体为 JSON：`token`、`title`（上限 100 字符）、`content`、`template: "txt"`、`channel`（允许值 `cmcc` / `wechat`，默认 `cmcc`），业务成功以 HTTP 200 且响应 JSON `code === 200` 判定。`deploy/deploy.sh` 在解析 `deploy.env` 时支持 `PUSHPLUS_TOKEN=` 显式清空（`PUSHPLUS_TOKEN_CLEAR=true`）、未写该行时保留服务器 `$DEPLOY_DIR/.env` 既有令牌。
- **部署与受控发布链路**：
  - `deploy/deploy.sh` 通过显式 `case "$key"` 白名单解析 `deploy/deploy.env`，不执行配置中的命令；未知配置项会打印告警并忽略。
  - 正常手工部署与 GitHub Actions 受控发布（携带 `--release-sha` / `--release-owner` / `--site-url`，加载 `deploy/release-guard.sh`）共用 `cmd_deploy()`。**关键约束**：受控发布分支在 `cmd_deploy()` 尾部执行 `verify_owned_release_health`、`finish_owned_release` 后直接 `return 0`（提前返回），因此异地备份的部署/停用步骤必须放在 `reload_caddy` 之后、受控发布分支提前返回之前，确保手工部署与 GitHub Actions 部署行为完全一致。
  - `scripts/ci/verify-deploy-issues.mjs` 的 `parseDeployEnv()` 仅白名单读取站点健康核验所需的 6 个字段，会安全忽略新增的 `BACKUP_*` 配置项，无需改动。
- **主机架构与运行环境**：目标服务器为 ARM64（`aarch64`）Linux（已验证 Ubuntu 24.04），部署需 root 或免密 sudo（`deploy/deploy.sh` 通过 `detect_remote()` 解析 `SUDO` 与 `DOCKER`）。

### 3.2 安全边界与隔离约束

- **多账号隔离**：宿主机存在非特权讨论模型账号 `aidg`、调度器账号 `aidg-worker`、独立席位账号 `ai-sota-seat`（均禁止加入 `sudo`/`docker` 组）以及容器内应用用户 `uid 1000`。OCI Customer Secret Key 与 PushPlus 令牌仅允许写入宿主机 `/etc/ai-sota-backup.env`（`root:root 0600`），严禁写入 `$DEPLOY_DIR/.env`、严禁挂载进 Docker 容器、严禁暴露于进程命令行（`/proc/<pid>/cmdline` / `ps`）或未受保护的临时文件。
- **数据目录权限不变**：`$DEPLOY_DIR/data` 与 `$DEPLOY_DIR/data/backups` 维持 `1000:1000` 及 `0700`/`0600`；宿主机 `root` 在 `ai-sota-backup.service` 中只读打开最新快照流式压缩，不修改 `data/` 下任何文件属主或权限。
- **防凭据入库**：`scripts/check-sensitive.mjs` 拦截 `deploy/deploy.env`、真实云厂商 AccessKey 及 URL 内嵌密码；`deploy/deploy.env.example` 与文档示例仅使用非真实占位格式（如 `<namespace>`、`<region>`）。
- **版本与文档门禁**：`scripts/check-pre-merge.mjs` 与 `test/version.test.js` 强校验 `package.json` / `package-lock.json` / `README.md` / `CHANGELOG.md` 版本一致，以及变更 `docs/*.md` 的项目版本头对齐。

### 3.3 待实机核实项

- 本设计阶段未执行远程 SSH 或容器命令；目标 ARM64 服务器上 Ubuntu 24.04 软件源中 `rclone` 实际安装版本（预期为 `1.60.1+dfsg-*`）以及 OCI 实际租户的 S3 兼容端点连通性、Lifecycle Policy 生效情况，须在代码合入后的实机验收阶段核实。

---

## 4. 方案设计

### 4.1 定位清单

| 类型 | 仓库相对路径 | 关键函数 / 路由 / 配置项 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `deploy/deploy.env.example` | 新增 `BACKUP_REMOTE_ENABLED`、`BACKUP_OCI_ENDPOINT`、`BACKUP_OCI_REGION`、`BACKUP_OCI_BUCKET`、`BACKUP_OCI_PREFIX`、`BACKUP_OCI_ACCESS_KEY`、`BACKUP_OCI_SECRET_KEY`、`BACKUP_SCHEDULE` 配置段 | `test/deploy.test.js`、`scripts/check-sensitive.mjs` |
| 拟新增 | `deploy/backup-remote.sh` | `main()`、`validate_env()`、`acquire_lock()`、`create_snapshot()`、`compress_snapshot()`、`upload_archive()`、`sanitize_error()`、`notify_pushplus()`、`cleanup()`（`trap EXIT`） | `test/backup-remote.test.js`（拟新增） |
| 已有（修改） | `deploy/deploy.sh` | 配置白名单解析与 `validate_backup_config()`、`render_backup_env()`、`render_backup_service()`、`render_backup_timer()`、`sync_remote_backup()`、`disable_remote_backup()`、`cmd_deploy()`、`cmd_status()` | `test/deploy.test.js`（已有，扩展） |
| 已有（修改） | `deploy/release-guard.sh` | `backup_release_components()`（存在时一并归档 `/etc/ai-sota-backup.env`、`/etc/systemd/system/ai-sota-backup.{service,timer}`、`/opt/ai-sota-backup`） | `test/deploy.test.js` |
| 已有（只读复用） | `src/tasks.js` | CLI 命令 `backup`、`briefings-recover` | 既有测试集 |
| 已有（只读复用） | `src/services/store.js` | `backup(dir)`（`VACUUM INTO` + `pruneBackups`） | 既有测试集 |
| 已有（只读参考） | `src/lib/pushplus.js` | PushPlus `/send` JSON 接口契约与 `PUSH_CHANNELS`（`cmcc`/`wechat`） | 既有测试集 |
| 已有（修改） | `docs/deployment.md` | 异地定时备份配置（OCI 控制台步骤、`deploy.env` 说明、手工测试与极简恢复步骤）、服务器目录说明、版本头与更新历史 | `test/version.test.js`、`scripts/check-pre-merge.mjs` |
| 已有（修改） | `docs/security.md` | `§3` 凭据存放清单补充 OCI 异地备份凭据与 `/etc/ai-sota-backup.env` 隔离说明、版本头 | `test/version.test.js`、`scripts/check-pre-merge.mjs` |
| 已有（代码阶段同步） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 升 minor 版本 `1.54.0` → `1.55.0` 并登记变更说明 | `test/version.test.js`、`scripts/check-pre-merge.mjs` |

---

### 4.2 配置契约与校验规则（`deploy/deploy.env.example` 与 `deploy/deploy.sh`）

#### 1. 配置项定义

在 `deploy/deploy.env.example` 末尾新增「异地定时备份（OCI Object Storage，S3 兼容接口）」配置段：

| 配置项 | 默认值 | 启用时是否必填 | 格式约束与说明 |
|---|---|---|---|
| `BACKUP_REMOTE_ENABLED` | `false` | 必填（默认 `false`） | 仅允许 `true` 或 `false`；非法值在连服务器前中止 |
| `BACKUP_OCI_ENDPOINT` | 空 | 是 | 必须为 `https://` 源地址（如 `https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`），禁止 `http://`、内嵌凭据、路径、查询参数、片段、空白与引号；规范化去除尾斜杠 |
| `BACKUP_OCI_REGION` | 空 | 是 | 仅允许 `^[a-z0-9-]+$`（如 `ap-tokyo-1`） |
| `BACKUP_OCI_BUCKET` | 空 | 是 | 仅允许 `^[A-Za-z0-9._-]+$`，禁止 `/`、`..`、空白与引号 |
| `BACKUP_OCI_PREFIX` | `db/` | 否 | 未设置该项时默认 `db/`；显式写成空值表示桶根目录。非空时仅允许 `^[A-Za-z0-9._/-]+$`，禁止前导 `/`、连续 `//` 与 `..` 路径段；规范化确保末尾带单个 `/` |
| `BACKUP_OCI_ACCESS_KEY` | 空 | 是 | OCI Customer Secret Key Access Key；禁止换行、回车、NUL、控制字符与空白 |
| `BACKUP_OCI_SECRET_KEY` | 空 | 是 | OCI Customer Secret Key Secret Key；允许 base64 及符号字符（如 `+` `/` `=` `-` `_`），仅禁止换行、回车与 NUL |
| `BACKUP_SCHEDULE` | `*-*-* 03:30:00` | 否 | `systemd` `OnCalendar` 表达式；本地拒绝换行/控制字符/分号/引号，远端安装前经 `systemd-analyze calendar` 强校验 |

#### 2. 本地 Fail-Closed 校验时机

- 在 `deploy/deploy.sh` 解析完 `deploy.env` 后，先执行 `validate_backup_config()`：
  - 始终校验 `BACKUP_REMOTE_ENABLED` 为 `true` 或 `false`。
  - 当 `BACKUP_REMOTE_ENABLED=true` 且 `CMD=deploy` 时，逐项校验上述 5 个必填参数及可选参数格式；任一项缺失或不合规即调用 `die` 中止，**在触发任何 SSH 连接或构建前退出**。
  - 当 `BACKUP_REMOTE_ENABLED=false` 时，跳过 `BACKUP_OCI_*` 必填校验，保持对现有部署零侵入。

---

### 4.3 宿主机定时备份脚本设计（`deploy/backup-remote.sh`）

脚本安装至宿主机 `/opt/ai-sota-backup/backup-remote.sh`（属主 `root:root`，权限 `0750`），由 `ai-sota-backup.service` 以 `root` 执行。

#### 1. 运行环境变量契约（来自 `/etc/ai-sota-backup.env`）

- 必需：`DEPLOY_DIR`、`BACKUP_OCI_ENDPOINT`、`BACKUP_OCI_REGION`、`BACKUP_OCI_BUCKET`、`BACKUP_OCI_ACCESS_KEY`、`BACKUP_OCI_SECRET_KEY`。
- 可选：`BACKUP_OCI_PREFIX`（默认 `db/`，显式空串表示桶根）、`PUSHPLUS_TOKEN`（空则关闭推送）、`PUSHPLUS_CHANNEL`（默认 `cmcc`，仅接受 `cmcc`/`wechat`，其余回退 `cmcc`）、`BACKUP_SITE_LABEL`（取自 `DOMAIN` 等非敏感标识，用于告警标题区分站点）、`BACKUP_LOCK_FILE`（默认 `/run/ai-sota-backup.lock`）。

#### 2. 执行阶段与核心不变量

按固定阶段顺序执行，并记录当前阶段名 `STAGE`（`config` → `lock` → `snapshot` → `compress` → `upload`）：

1. **进程初始化与临时目录清理不变量**：
   - 脚本开头设置 `set -euo pipefail` 与 `umask 077`。
   - 建立 `0700` 临时目录 `TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ai-sota-backup.XXXXXX")` 并显式 `chmod 700 "$TMP_DIR"`。
   - 立即注册 `trap cleanup EXIT`，`cleanup()` 无条件删除 `$TMP_DIR`（无论正常退出、命令失败还是收到 `INT`/`TERM` 信号）并释放锁文件描述符。
2. **阶段 `config`**：校验必填环境变量非空、`DEPLOY_DIR` 为存在的规范绝对目录、前缀无非法路径段，以及所需命令（`docker`、`gzip`、`rclone`）可用。
3. **阶段 `lock`**：使用 `flock -n` 获取非阻塞排他锁（默认 `/run/ai-sota-backup.lock`），防止定时任务与人工重复触发并发执行导致资源争抢；获取失败视为失败并走告警路径。
4. **阶段 `snapshot`（在线一致性快照）**：
   - 在 `DEPLOY_DIR` 目录执行 `docker compose exec -T app node src/tasks.js backup`，捕获 stdout 与 stderr（限制错误摘录长度）。
   - 取 stdout 最后一行去除 `\r`，提取文件名并严格校验正则 `^site-[0-9]{8}-[0-9]{6}\.db$`，杜绝异常输出拼接成越界路径。
   - 确认宿主机对应文件 `$DEPLOY_DIR/data/backups/<文件名>` 为存在的普通文件、非符号链接（`[ -f ... ] && [ ! -L ... ]`）且非空（`[ -s ... ]`）。
   - **严禁直接拷贝 `$DEPLOY_DIR/data/site.db`、`-wal` 或 `-shm`**；不修改本地备份目录中快照文件的属主和权限（仍由应用内既有 `pruneBackups` 策略管理本地轮转）。
5. **阶段 `compress`（隔离压缩与完整性校验）**：
   - 生成 UTC 时间戳文件名：`ARCHIVE_NAME="ai-sota-db-$(date -u +%Y%m%d-%H%M%SZ).sqlite.gz"`。
   - 流式压缩到 `0700` 临时目录：`gzip -c "$HOST_SNAPSHOT" > "$TMP_DIR/$ARCHIVE_NAME"`。
   - 执行 `gzip -t "$TMP_DIR/$ARCHIVE_NAME"` 且验证非空，确保不会上传截断或损坏的归档。
6. **阶段 `upload`（单向上传，只传不删）**：
   - 通过进程环境变量配置临时匿名 S3 remote（不落磁盘配置、不写明文命令行参数），并显式指定 `--config /dev/null` 防止读取或生成默认 `rclone.conf`：
     - `RCLONE_CONFIG_OCIBACKUP_TYPE=s3`
     - `RCLONE_CONFIG_OCIBACKUP_PROVIDER=Other`
     - `RCLONE_CONFIG_OCIBACKUP_ENV_AUTH=false`
     - `RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID="$BACKUP_OCI_ACCESS_KEY"`
     - `RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY="$BACKUP_OCI_SECRET_KEY"`
     - `RCLONE_CONFIG_OCIBACKUP_REGION="$BACKUP_OCI_REGION"`
     - `RCLONE_CONFIG_OCIBACKUP_ENDPOINT="$BACKUP_OCI_ENDPOINT"`
     - `RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE=true`（OCI S3 兼容接口必需，避免虚拟主机风格导致 DNS/TLS 失败）
     - `RCLONE_CONFIG_OCIBACKUP_NO_CHECK_BUCKET=true`（避免触发 `CreateBucket` / 额外桶操作，兼容最小权限 IAM Policy）
   - 仅调用单文件上传命令：
     `rclone --config /dev/null copyto "$TMP_DIR/$ARCHIVE_NAME" "ocibackup:${BACKUP_OCI_BUCKET}/${DEST_KEY}" --no-traverse --retries 3 --low-level-retries 5 --contimeout 15s --timeout 120s`
   - **安全不变量**：脚本中严禁出现 `rclone sync`、`delete`、`deletefile`、`purge`、`move` 等任何可能修改或删除远端已有对象的命令。
7. **成功日志**：
   - 上传成功后向 stdout 输出单行结构化运维日志（时间、归档文件名、大小字节数、目标桶及前缀，不含密钥），不触发 PushPlus 推送，以退出码 `0` 结束。

#### 3. 失败脱敏与 PushPlus 告警契约

任一阶段失败时进入统一失败处理器 `fail_stage <stage> <raw_error>`：

1. **错误摘要脱敏（`sanitize_error`）**：
   - 将环境变量中非空的 `BACKUP_OCI_SECRET_KEY`、`BACKUP_OCI_ACCESS_KEY`、`PUSHPLUS_TOKEN` 的精确字面值全部替换为 `[REDACTED]`。
   - 使用正则遮罩常见敏感字段模式：`Authorization: ...`、`Signature=...`、`Credential=...`、`X-Amz-Security-Token=...`、`token=...`、`secret=...`、URL 内嵌凭据 `://user:pass@`。
   - 去除控制字符、折叠换行并截断至最多 240 字符，确保不泄露密钥、完整请求头或任何数据库内容。
2. **日志记录**：向 stderr 输出 `[backup-remote] failed stage=<stage>: <sanitized_summary>`（写入 `journald`）。
3. **PushPlus 告警（`notify_pushplus`）**：
   - 若 `PUSHPLUS_TOKEN` 为空，记录提示日志后直接返回原始非零退出码。
   - 若 `PUSHPLUS_TOKEN` 非空，构造纯文本消息：
     - `title`：`AI-SOTA 异地备份失败（<stage>）`（如有 `BACKUP_SITE_LABEL` 可附站点标识，截断至 100 字符内）。
     - `content`：包含 UTC 时间、主机名（短主机名）、失败阶段、脱敏错误摘要与排查命令提示（`sudo journalctl -u ai-sota-backup.service -n 50`）。
   - 使用纯 bash JSON 转义（无需额外部署 `jq`/`python3`）将 JSON 负载经 **stdin** 管道传给 `curl -fsS --max-time 10 -X POST -H 'Content-Type: application/json' --data-binary @- https://www.pushplus.plus/send`，**禁止使用 `-d "$payload"` 将 `PUSHPLUS_TOKEN` 暴露于命令行参数**。
   - 解析响应确认 HTTP 200 且响应体含 `"code":200`；若告警本身发送失败，仅记录脱敏告警日志到 stderr，**不得掩盖原备份任务的非零退出状态**。

---

### 4.4 部署集成设计（`deploy/deploy.sh` 与 `deploy/release-guard.sh`）

#### 1. `deploy/deploy.sh` 集成点与顺序

1. **配置解析白名单**：在顶部 `while IFS= read -r line` 的 `case "$key"` 中加入全部 8 个 `BACKUP_*` 配置项，初始化默认值（`BACKUP_REMOTE_ENABLED=false`、`BACKUP_OCI_PREFIX=db/`、`BACKUP_SCHEDULE='*-*-* 03:30:00'`；单独追踪 `BACKUP_OCI_PREFIX_SET=true/false` 以区分“未写该行默认 `db/`”与“显式留空 `BACKUP_OCI_PREFIX=` 表示桶根”）。
2. **本地校验**：在配置解析完成后立即调用 `validate_backup_config()`，失败则连服务器前 `die`。
3. **远端权限前置检查**：在 `cmd_deploy()` 完成 `detect_remote` 后，若 `BACKUP_REMOTE_ENABLED=true` 且远端非 root 又无免密 `SUDO`，立即 `die "启用异地备份（BACKUP_REMOTE_ENABLED=true）需要 root 或免密 sudo"`（早于镜像构建与上传）。
4. **同步执行时机**：在 `cmd_deploy()` 启动新容器并通过 `wait_healthy` 与 `reload_caddy` 之后、进入 `if [ -n "${RELEASE_OWNER:-}" ]` 受控发布验收分支之前，调用 `sync_remote_backup`。这样手工部署和 GitHub Actions 受控发布都会执行完全相同的同步逻辑，且任何配置失败都会阻断发布验收。
5. **状态查询扩展**：在 `cmd_status()` 中，仅当 `BACKUP_REMOTE_ENABLED=true` 时追加输出 `异地备份定时器：<systemctl is-active ai-sota-backup.timer>` 与下次触发时间；`false` 时不增加多余输出。

#### 2. `BACKUP_REMOTE_ENABLED=true` 时的部署流程（`setup_remote_backup`）

1. **检查或安装 ARM64 兼容版 `rclone`（及基础工具）**：
   - 先检测宿主机 `command -v rclone` 且 `rclone version` 可正常执行；若已存在则直接复用并打印已检测版本（不重复安装）。
   - 若缺失：在存在 `apt-get` 时通过 `$SUDO DEBIAN_FRONTEND=noninteractive apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rclone` 安装发行版官方签名 ARM64 包（同时确保 `gzip`、`curl`、`flock` 存在）；若非 apt 系统且缺少 `rclone`，Fail-Closed `die` 提示管理员预先安装 ARM64 版 `rclone` 后重试（不使用未经校验的远程管道安装脚本）。
   - 安装后执行 `rclone version` 复核可执行性。
2. **校验 `BACKUP_SCHEDULE`**：
   - 在宿主机运行 `systemd-analyze calendar "$BACKUP_SCHEDULE"`（经安全传参），若表达式无效则 Fail-Closed `die`，不覆写现有 timer。
3. **解析有效 PushPlus 配置**：
   - 若 `deploy.env` 显式设置了 `PUSHPLUS_TOKEN`，直接采用；若 `PUSHPLUS_TOKEN_CLEAR=true`，则置空；若 `deploy.env` 未写该行，则从服务器 `$DEPLOY_DIR/.env` 读取现有 `PUSHPLUS_TOKEN`（去掉外层单引号），保持与站点主配置一致。`PUSHPLUS_CHANNEL` 同理，缺失回退 `cmcc`。
4. **原子部署脚本与凭据文件**：
   - 上传 `deploy/backup-remote.sh` 经 stdin 写入宿主机 `/opt/ai-sota-backup/backup-remote.sh.tmp`，设 `root:root 0750` 后原子 `mv` 到 `/opt/ai-sota-backup/backup-remote.sh`（目录 `/opt/ai-sota-backup` 权限 `root:root 0755`）。
   - 在本机 `mktemp`（`umask 077`）生成 `/etc/ai-sota-backup.env` 内容，对每个值按 systemd `EnvironmentFile` 规范做双引号转义（转义 `\` 与 `"`，systemd 不会对 `EnvironmentFile` 做 `$VAR` 展开，因此含 `$`/`+`/`/`/`=` 的密钥均按字面传递）。
   - 经 SSH stdin 管道直接由 `$SUDO` 以 `umask 077` 写入 `/etc/ai-sota-backup.env.tmp`，`chown root:root`、`chmod 600` 后原子 `mv` 到 `/etc/ai-sota-backup.env`，并立即删除本机临时文件。**凭据全程不经过命令行参数、不落入 `$DEPLOY_DIR` 或非 root 可读路径**。
   - 核验 `stat -c '%u:%g %a' /etc/ai-sota-backup.env` 严格等于 `0:0 600`，否则 `die`。
5. **安装并启用 systemd unit**：
   - 写入 `/etc/systemd/system/ai-sota-backup.service`（`root:root 0644`）：
     - `Type=oneshot`、`User=root`、`Group=root`
     - `EnvironmentFile=/etc/ai-sota-backup.env`
     - `Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
     - `ExecStart=/opt/ai-sota-backup/backup-remote.sh`
     - `UMask=0077`、`TimeoutStartSec=900`、`PrivateTmp=true`、`NoNewPrivileges=true`、`ProtectKernelTunables=true`、`ProtectKernelModules=true`、`ProtectControlGroups=true`（不设置 `ProtectHome=true`，兼容 `DEPLOY_DIR` 位于 `/home` 的场景）
   - 写入 `/etc/systemd/system/ai-sota-backup.timer`（`root:root 0644`）：
     - `OnCalendar=<BACKUP_SCHEDULE>`
     - `RandomizedDelaySec=10m`
     - `Persistent=true`
     - `Unit=ai-sota-backup.service`
     - `[Install]` `WantedBy=timers.target`
   - 执行 `$SUDO systemctl daemon-reload`、`$SUDO systemctl enable --now ai-sota-backup.timer`，最后核验 `systemctl is-active --quiet ai-sota-backup.timer`（不活跃即 `die`）。

#### 3. `BACKUP_REMOTE_ENABLED=false` 时的行为（`disable_remote_backup`）

1. 先执行无特权只读探测：检查 `/etc/systemd/system/ai-sota-backup.timer` 是否存在，或 `ai-sota-backup.timer` 是否处于 enabled / active 状态。
2. 若均不存在/未启用：**立即静默返回 `0`**，不请求 `sudo`、不安装任何软件、不产生任何副作用。
3. 若检测到已安装或已启用：要求 root 或免密 `SUDO`（否则 `die`），执行 `$SUDO systemctl disable --now ai-sota-backup.timer`（不强杀可能正在进行的单次快照，不影响本地 `$DEPLOY_DIR/data/backups/`），并删除残留凭据文件 `/etc/ai-sota-backup.env`（防止误手动触发 service 时仍使用旧凭据；重新启用时会由 `deploy.env` 重新生成），最后确认 `ai-sota-backup.timer` 已非 active 且非 enabled。

#### 4. `deploy/release-guard.sh` 协同

在 `backup_release_components()` 的可选存在性归档路径数组中追加 `/etc/ai-sota-backup.env`、`/etc/systemd/system/ai-sota-backup.service`、`/etc/systemd/system/ai-sota-backup.timer`、`/opt/ai-sota-backup`。由于数组按 `if [ -e "$path" ]` 逐项检测，未启用异地备份的服务器完全不受影响；启用后在受控发布前会自动一并备份到 `0700` 的 `release-backups/<owner>.tar.gz`。

---

### 4.5 运维与恢复文档设计（`docs/deployment.md` 与 `docs/security.md`）

1. **`docs/deployment.md` 新增「异地定时备份与恢复（OCI Object Storage）」小节**：
   - **OCI 控制台一次性配置步骤**：
     1. 在对应 Region 创建私有 Standard 存储桶（Always Free 20 GB 额度，Visibility 选 Private，Storage Tier 选 Standard），记录桶名、Tenancy Namespace 与 Region Identifier。
     2. 为桶配置 Lifecycle Policy Rule：Target 选 Objects、Prefix 设为 `db/`（与 `BACKUP_OCI_PREFIX` 一致）、Action 选 Delete、保留天数设为 `60` 天，启用规则。
     3. 配置最小权限 IAM 策略（建议授予专用备份用户对目标桶的 `OBJECT_CREATE` / `OBJECT_OVERWRITE` 权限，不授予 `OBJECT_DELETE`，配合桶生命周期策略实现防误删/防勒索）并在用户详情 → Customer Secret Keys 生成一对 Access Key / Secret Key（Secret Key 仅展示一次）。
   - **`deploy/deploy.env` 填写与启用**：给出完整示例段与各字段说明；提示使用 GitHub Actions 部署时同步更新 `DEPLOY_ENV` Secret；列出手工验证与排障命令（`sudo systemctl start ai-sota-backup.service`、`sudo journalctl -u ai-sota-backup.service -n 50`、`systemctl list-timers ai-sota-backup.timer`）。
   - **极简恢复步骤**：
     1. 从 OCI 控制台或使用 `rclone copyto` 将目标 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz` 下载到服务器 `0700` 临时目录。
     2. 解压并校验完整性：`gunzip -k <file>.sqlite.gz` 与 `sqlite3 <file>.sqlite "PRAGMA integrity_check;"`（须返回 `ok`）。
     3. 停止应用：`cd /opt/ai-report-site && docker compose stop app`。
     4. 替换数据库、修正属主权限并清理 WAL/SHM：`sudo cp -p <file>.sqlite data/site.db && sudo chown 1000:1000 data/site.db && sudo chmod 600 data/site.db && sudo rm -f data/site.db-wal data/site.db-shm`（注明若恢复备份的 `schema_version` 低于当前镜像或涉及跨版本回退，需先按既有跨迁移回滚步骤切换镜像标签）。
     5. 执行恢复保护（应用保持停止）：`docker compose run --rm --no-deps app node src/tasks.js briefings-recover`。
     6. 重启应用并核验健康：`docker compose up -d && curl -fsSL http://127.0.0.1:3080/healthz` 及 `curl -fsSL https://<域名>/healthz`，最后清理临时解压文件。
2. **`docs/security.md` §3 补充**：在敏感信息与凭据存放表中新增 `OCI 异地备份凭据（BACKUP_OCI_ACCESS_KEY / BACKUP_OCI_SECRET_KEY）`，标明仅存于本机 `deploy/deploy.env`（不入库）及宿主机 `/etc/ai-sota-backup.env`（`root:root 0600`，不进容器，对 `aidg`/`aidg-worker` 不可读）。

---

## 5. 测试与验收

### 5.1 验收标准与测试映射矩阵

| Issue 验收标准 | 自动化测试 / 门禁 | 实机手工核验 |
|---|---|---|
| `BACKUP_REMOTE_ENABLED=false` 时部署与现有行为完全一致，无多余依赖安装或定时任务启用 | `test/deploy.test.js`：默认/关闭配置无需 `BACKUP_OCI_*`；远端无 timer 时零 `sudo`/`apt`/`systemctl` 调用；远端已有 timer 时自动 `disable --now` | 以 `BACKUP_REMOTE_ENABLED=false` 部署一次，确认未安装 `rclone`、未创建/启用 `ai-sota-backup.timer` |
| `BACKUP_REMOTE_ENABLED=true` 缺必填项部署 Fail-Closed；凭据文件权限 `0600`（`root:root`）；`systemd timer` active | `test/deploy.test.js`：逐项缺失 5 个必填键及非法格式均在连接 SSH 前退出 1；模拟部署函数验证 env 经 stdin 写入 `0:0 600`、不含命令行明文、校验 `systemd-analyze calendar` 与 `systemctl is-active` | 故意缺失任一必填项执行 `./deploy/deploy.sh` 确认连机前报错；完整配置部署后核查 `stat -c '%U:%G %a' /etc/ai-sota-backup.env`、`aidg`/`aidg-worker` 与容器内均不可读、`systemctl is-active ai-sota-backup.timer` 为 `active` |
| 备份脚本覆盖在线快照调用、`trap` 临时文件清理、只传不删、凭据不出现在命令行/告警中、失败触发 PushPlus 告警 | `test/backup-remote.test.js`（拟新增，使用临时 PATH 假 `docker`/`rclone`/`curl` 桩）：完整覆盖全部场景（详见 §5.2） | 模拟失败（如临时无效桶名或断网环境）确认 PushPlus 收到仅含阶段与脱敏摘要的告警，且 `journalctl` 无密钥泄露 |
| 实机触发 `systemctl start ai-sota-backup.service`，OCI 桶收到 `.sqlite.gz`，下载解压后 `PRAGMA integrity_check` 返回 `ok` | `test/backup-remote.test.js` 验证生成 `.sqlite.gz` 解压后与源 SQLite 字节完全一致 | 见 §5.3 实机验收步骤 |
| 合规与防泄露门禁 | `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全绿 | 确认 `deploy/deploy.env` 未被跟踪 |

### 5.2 自动化测试设计明细

1. **新增 `test/backup-remote.test.js`**（通过 `node --test test/*.test.js` 自动运行，全程离线，不触网不碰真实 Docker）：
   - **正常全链路**：桩 `docker` 生成真实 `openDb` 创建的 SQLite 文件到 `$DEPLOY_DIR/data/backups/site-YYYYMMDD-HHMMSS.db` 并打印 `/data/backups/...`；桩 `rclone` 记录 `argv`、`env` 并将源文件拷贝到模拟桶目录。断言：
     - `docker` 参数为 `compose exec -T app node src/tasks.js backup`；
     - 上传文件名符合 `^ai-sota-db-\d{8}-\d{6}Z\.sqlite\.gz$`，解压后与源库字节一致且通过 `PRAGMA integrity_check`；
     - `rclone` 参数严格包含 `--config /dev/null` 与 `copyto`，绝不包含 `sync`/`delete`/`purge`/`move` 与任何密钥；
     - `rclone` 环境中包含 `RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID`、`RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY`、`RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE=true`、`RCLONE_CONFIG_OCIBACKUP_NO_CHECK_BUCKET=true`；
     - 临时目录权限曾为 `0700`，退出后完全清理（零残留）；
     - 成功时不调用 `curl`。
   - **前缀规范化**：验证 `BACKUP_OCI_PREFIX=db`、`db/`、显式空值 `""` 均生成无双斜杠的正确远端键。
   - **失败路径、清理与脱敏告警**：分别注入 `snapshot` 失败、`compress` 失败、`upload` 失败（在 `rclone` stderr 故意回显假密钥、AccessKey、Token、URL 凭据与超长噪声）。断言：
     - 脚本返回非零退出码且 `TMP_DIR` 被 `trap` 彻底删除；
     - `curl` 收到 `POST` 到 PushPlus 地址，JSON 负载通过 **stdin** 传入且 `curl` 的 `argv` 不包含 `PUSHPLUS_TOKEN`；
     - 告警正文包含正确失败阶段，**完全不包含**任何明文 `BACKUP_OCI_SECRET_KEY`、`BACKUP_OCI_ACCESS_KEY`、`PUSHPLUS_TOKEN`；
     - `PUSHPLUS_TOKEN` 为空时不调用 `curl` 且仍返回非零；`curl` 自身失败时仍保留原非零退出码。
   - **并发锁测试**：预先用 `flock` 持有锁文件时再运行脚本，断言立即失败（阶段 `lock`）且不触发快照与上传。
2. **扩展 `test/deploy.test.js`**：
   - `BACKUP_REMOTE_ENABLED=false`（默认或显式）在无任何 `BACKUP_OCI_*` 时通过本地校验，直至模拟 SSH。
   - `BACKUP_REMOTE_ENABLED=true` 逐一缺失 5 个必填项，或非法 `BACKUP_REMOTE_ENABLED`、非 HTTPS 端点、含凭据/路径端点、非法桶名、含 `..` 前缀、多行调度表达式，均在连 SSH 前返回退出码 1（无 `TEST_SSH_REACHED`）。
   - 提取 `render_backup_env` / `sync_remote_backup` / `disable_remote_backup` 独立测试：验证含 `$`/`"`/`\`/`+`/`/`/`=` 的密钥经 systemd 转义后不破坏结构、经 stdin 传入且以 `0600` 落盘、`BACKUP_REMOTE_ENABLED=false` 无 timer 时零 sudo 调用、有 timer 时执行 `systemctl disable --now` 并移除旧凭据文件。

### 5.3 实机手工验收步骤（部署到 ARM64 服务器后）

1. **基线回归**：保持 `BACKUP_REMOTE_ENABLED=false` 执行 `./deploy/deploy.sh`，确认站点健康且未安装 `rclone` / 未启用 `ai-sota-backup.timer`。
2. **Fail-Closed 检查**：临时启用 `BACKUP_REMOTE_ENABLED=true` 但留空 `BACKUP_OCI_SECRET_KEY`，执行 `./deploy/deploy.sh`，确认本机报错退出且未连服务器。
3. **正式启用与隔离核验**：补齐真实 OCI 配置后部署，登录服务器核查：
   - `sudo stat -c '%U:%G %a' /etc/ai-sota-backup.env` 输出 `root:root 600`；
   - `sudo -u aidg cat /etc/ai-sota-backup.env` 与 `sudo -u aidg-worker cat /etc/ai-sota-backup.env` 均返回 `Permission denied`；
   - `docker compose exec -T app test -e /etc/ai-sota-backup.env` 返回非零（未进容器）；
   - `systemctl is-active ai-sota-backup.timer` 返回 `active`，`systemctl list-timers ai-sota-backup.timer` 显示下次调度时间。
4. **手动触发与完整性验证**：
   - 执行 `sudo systemctl start ai-sota-backup.service` 并确认退出码为 0，`sudo journalctl -u ai-sota-backup.service -n 20 --no-pager` 无敏感信息。
   - 在 OCI 控制台确认目标桶 `db/` 下收到 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz`。
   - 下载该文件至临时目录解压：`gunzip -k ai-sota-db-*.sqlite.gz && sqlite3 ai-sota-db-*.sqlite "PRAGMA integrity_check;"`，确认输出严格为 `ok`。
5. **关闭回退验证（可选演练）**：将 `BACKUP_REMOTE_ENABLED` 改回 `false` 重新部署，确认 `systemctl is-active ai-sota-backup.timer` 与 `is-enabled` 均为停用状态，且 `$DEPLOY_DIR/data/backups/` 本地备份完好。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 风险 / 失败模式 | 影响 | 缓解与处理 |
|---|---|---|
| OCI S3 兼容端点路径风格或桶检查权限不兼容 | 上传报 403 / DNS / TLS 错误 | 强制设置 `FORCE_PATH_STYLE=true` 与 `NO_CHECK_BUCKET=true`，并在文档中明确 OCI 兼容端点格式与 IAM Policy 要求 |
| 新版 `rclone`（AWS SDK v2）对非 AWS S3 的默认校验头差异 | 若宿主机预装了较新上游 `rclone`，上传可能报 `XAmzContentSHA256Mismatch` 或签名错误 | 默认安装 Ubuntu 24.04 官方 `apt` 签名版 `rclone`（兼容稳定）；并在实机验收中实际执行一次全链路上传核验 |
| 备份时段与容器内 `backupIfDue` 或写事务短时竞争 | `VACUUM INTO` 偶发 `SQLITE_BUSY` | `db.js` 已配置 5 秒 `busy_timeout`，timer 配置 `RandomizedDelaySec=10m` 错峰；若仍失败则走 PushPlus 告警，次日或手动重试，不损坏主库 |
| 凭据或数据库内容通过错误日志/告警泄露 | 安全边界受损 | 凭据全部走 `0600` 文件 + 环境变量 / stdin（不进 `argv`）；告警前先精确替换密钥再正则脱敏并截断至 240 字符 |
| `BACKUP_REMOTE_ENABLED=false` 误触无 sudo 的旧部署环境 | 破坏既有部署兼容 | 先做无特权只读检查，未检测到 timer 直接静默返回，零 `sudo` 调用 |
| OCI 生命周期规则未配置或前缀写错 | 长期累积超出 20 GB Always Free 额度 | 文档明确要求建桶时同步配置 60 天 Lifecycle Policy 并核对 Prefix 与 `BACKUP_OCI_PREFIX` 一致；超额前通过 OCI 控制台用量告警提前感知 |

### 6.2 回滚边界

本改动不触碰业务代码和数据库 schema，回滚完全无状态且可逆：

- **仅停用异地备份（无需回滚站点版本）**：在 `deploy/deploy.env` 将 `BACKUP_REMOTE_ENABLED=false` 后执行 `./deploy/deploy.sh`，部署脚本会自动执行 `systemctl disable --now ai-sota-backup.timer` 并清除 `/etc/ai-sota-backup.env`，本地备份与站点服务不受影响。
- **紧急宿主机手工停用**：直接执行 `sudo systemctl disable --now ai-sota-backup.timer && sudo rm -f /etc/ai-sota-backup.env`。
- **代码回退**：直接 `git revert` 对应提交即可，无数据库迁移回滚负担。

### 6.3 需维护者确认的假设与决策点

1. **停用时清理凭据文件**：当 `BACKUP_REMOTE_ENABLED` 从 `true` 切回 `false` 重新部署时，除停用并禁用 `ai-sota-backup.timer` 外，方案拟一并删除 `/etc/ai-sota-backup.env` 以缩小宿主机凭据暴露面（重新启用时会由 `deploy.env` 重新生成）。若希望保留旧凭据文件，可在实施前说明。
2. **PushPlus 渠道来源**：宿主机备份脚本复用 `deploy/deploy.env` / 服务器 `$DEPLOY_DIR/.env` 中的 `PUSHPLUS_TOKEN` 与 `PUSHPLUS_CHANNEL`（默认 `cmcc`），不读取 SQLite 中后台“设置 → 通知设置”的渠道覆盖值，以确保数据库或应用容器异常时仍能可靠告警且不耦合业务库结构。
3. **`rclone` 安装来源**：方案优先复用宿主机已有 `rclone`，缺失时在 Debian/Ubuntu ARM64 上通过官方 `apt-get install -y rclone` 安装，非 apt 系统 Fail-Closed 提示手工安装（避免引入未经校验的第三方远程安装脚本）。

---

## 7. 实施顺序

按以下小步顺序实施并验证（每步职责单一，便于代码评审）：

1. **步骤 1（配置模板与校验）**：更新 `deploy/deploy.env.example` 新增异地备份配置段；在 `deploy/deploy.sh` 中接入 `BACKUP_*` 白名单解析与 `validate_backup_config()` 本地 Fail-Closed 校验，并在 `test/deploy.test.js` 补充配置校验测试。
2. **步骤 2（备份脚本与单测）**：新增 `deploy/backup-remote.sh`（在线快照、0700 临时目录压缩与校验、`rclone copyto` 环境变量凭据单向上传、`trap` 清理、`flock` 锁、脱敏与 stdin PushPlus 告警），并编写完整的 `test/backup-remote.test.js`。
3. **步骤 3（部署与受控发布集成）**：在 `deploy/deploy.sh` 实现 `render_backup_env()`、`render_backup_service()`、`render_backup_timer()`、`sync_remote_backup()`、`disable_remote_backup()`，接入 `cmd_deploy()`（确保手工与受控发布双路径一致）与 `cmd_status()`；同步更新 `deploy/release-guard.sh` 的 `backup_release_components()`；在 `test/deploy.test.js` 补全安装/停用路径测试。
4. **步骤 4（文档与版本同步）**：更新 `docs/deployment.md`（OCI 控制台配置、配置说明与极简恢复步骤）与 `docs/security.md`（§3 凭据清单）；按 minor 规范同步版本号 `1.54.0` → `1.55.0`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 及变更文档头部）。
5. **步骤 5（全量自检与实机验收）**：依次运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 确认全绿；合并发布后按 §5.3 在目标 ARM64 服务器与真实 OCI 桶完成端到端上传、完整性校验与隔离权限核验。
