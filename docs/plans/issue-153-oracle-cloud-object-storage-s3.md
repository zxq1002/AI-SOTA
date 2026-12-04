# 支持站点数据库定时同步备份至 Oracle Cloud Object Storage（S3 兼容接口）

> 版本 v1.54.1 · 更新日期 2026-12-03 · 方案修订 v0.11 · 状态：待实施

Relates to #153

---

## 1. 问题与目标

当前站点数据库为单机 SQLite（WAL 模式，`$DEPLOY_DIR/data/site.db`），已有定时与手工备份均落在本机 `$DEPLOY_DIR/data/backups/`，缺少自动化异地容灾副本。

本次目标是在 `deploy/` 体系内新增**可选且默认关闭**的宿主机定时异地备份能力，将 SQLite 在线一致性快照压缩后单向上传至 Oracle Cloud Infrastructure (OCI) Object Storage（20 GB Always Free 私有 Standard 桶 + 生命周期自动清理），**不修改站点业务代码、数据库结构与现有发布主链路**。

成功标准：

1. **默认关闭、零侵入**：`BACKUP_REMOTE_ENABLED=false`（默认）时，沿用现有发布链路，不安装异地依赖、不启用定时任务；若宿主机此前启用过 `ai-sota-backup.timer`，重新部署时自动停用并清理 `/etc/ai-sota-backup.env`。
2. **Fail-Closed 与凭据隔离**：`BACKUP_REMOTE_ENABLED=true` 缺本地必填项或格式非法时，连服务器前报错中止；切换前完成 `sudo`、调度未来触发时间和有效 PushPlus 令牌预检；`/etc/ai-sota-backup.env` 权限为 `root:root 0600`，不进容器、不入 `$DEPLOY_DIR/release-backups/` 归档。
3. **一致性校验与只传不删**：在实际部署的 Compose 项目内先只读核验源库，再沿用 #153 指定的 `docker compose exec -T app node src/tasks.js backup` 生成快照并经容器流式落入宿主机 `0700` 暂存区（不另起 `docker run` bind mount 容器，与 `PrivateTmp=true` 兼容）；上传前经 `sqlite3 -readonly` 校验 `page_count > 0`、`PRAGMA integrity_check` 返回 `ok` 且 `meta.schema_version` 为正整数；`gzip` 压缩后经 `rclone copyto` 单向上传（配置 `LEAVE_PARTS_ON_ERROR=true`，脚本禁删命令 + OCI IAM 禁 `OBJECT_DELETE`），退出时由前置 `trap` 清理暂存目录。
4. **静默成功与受控失败告警**：成功仅写日志不推送；任一阶段（含初始化、超时、`SIGTERM`）失败时复用 `PUSHPLUS_TOKEN` 发送仅含枚举 `stage` / `error_code` / `rc` 的受控告警，不泄露凭据或工具原始 stderr/响应体。
5. **实机验收后关单**：首次包含 #153 代码的受控发布须使用 `skip_issue_close=true`（或限定 `issue_numbers`），待 ARM64 实机手工触发 `ai-sota-backup.service`、确认 OCI 桶收到 `.sqlite.gz` 并下载解压经真实 `sqlite3` 验证 `PRAGMA integrity_check` 返回 `ok` 后，再人工关闭 #153。

---

## 2. 范围与非目标

### 2.1 本次范围

1. `deploy/deploy.env.example`：新增可选异地备份配置段（默认 `BACKUP_REMOTE_ENABLED=false`）。
2. `deploy/backup-remote.sh`（新增）：宿主机定时备份脚本（前置 `trap`、`flock`、复用 `docker compose exec -T app node src/tasks.js backup` 与流式读取、`sqlite3` 完整性与 `meta.schema_version` 校验、`gzip`、`rclone copyto`、受控 PushPlus 告警）。
3. `deploy/deploy.sh` 与 `deploy/release-guard.sh`：配置白名单解析与本地校验、切换前预检与事务化安装/停用、`cmd_status()` 状态展示；`release-guard.sh` 仅归档非敏感备份脚本与 unit（严禁归档 `/etc/ai-sota-backup.env`）。
4. `test/backup-remote.test.js`（新增）与 `test/deploy.test.js`（扩展）：离线覆盖全部校验、预检、安装/回滚/停用、快照校验、超时与脱敏告警路径。
5. `docs/deployment.md`、`docs/security.md`：补充 OCI 控制台配置、启用说明、常规灾难恢复步骤与凭据隔离清单；代码实施阶段按 minor 同步版本（`1.54.1` → `1.55.0`）。

### 2.2 非目标（明确边界，避免过度设计）

- 不修改站点业务代码（`src/`，含 `src/tasks.js`）、数据库 schema（`src/db.js`）、`Dockerfile`、`deploy/docker-compose.yml`、讨论执行器（`discuss/`）及 `.github/` 控制面。
- **不改造既有 `deploy/deploy.sh` 的发布切换/停服/跨 schema 自动回滚机制、既有 `cmd_backup()`、`data/` 目录 `chown`、`site.local.json` 落盘及既有跨迁移恢复章节**。仅协调本次新增的定时服务，避免它在升级回退或更换源库期间触发本地轮转。
- **威胁模型边界**：本次聚焦于 OCI 凭据隔离、只传不删防误删及空库/损坏快照拦截；不将“容器 `uid 1000` 已被攻破后在 `data/` 投放符号链接对抗宿主机 `root`”纳入本次范围，不新增 `deploy/restore-db.mjs` 等独立恢复工具。
- **验收与生命周期边界**：不启用 OCI 桶对象版本控制两阶段生命周期（归档名精确到 UTC 秒，常规无同名覆盖；历史与分片清理交由桶 60 天对象删除 + 1 天分片中止规则托管）；“只传不删”以脚本严禁调用删除类命令、设置 `LEAVE_PARTS_ON_ERROR=true` 且 OCI IAM 禁止 `OBJECT_DELETE` 为验收口径（若极端上传后校验不符导致 `rclone` 内部尝试清理，由 OCI IAM 拒绝兜底，不额外搭建本地 S3 服务端测试 `rclone` 内部清理分支）。

---

## 3. 方案设计

### 3.1 配置契约与本地校验（`deploy/deploy.env.example` & `deploy/deploy.sh`）

| 配置项 | 默认值 | 启用时必填 | 校验约束 |
|---|---|---|---|
| `BACKUP_REMOTE_ENABLED` | `false` | 是 | 仅允许 `true` / `false` |
| `BACKUP_OCI_ENDPOINT` | 空 | 是 | 必须为 `https://` 源地址，禁路径/参数/内嵌凭据/空白/引号，去尾斜杠 |
| `BACKUP_OCI_REGION` | 空 | 是 | `^[a-z0-9-]+$`（如 `ap-tokyo-1`） |
| `BACKUP_OCI_BUCKET` | 空 | 是 | `^[A-Za-z0-9._-]+$`，禁 `/` 与 `..` |
| `BACKUP_OCI_PREFIX` | `db/` | 否 | 未写该行默认 `db/`，显式空值表示桶根；非空禁前导 `/`、`//`、`..`，补尾 `/` |
| `BACKUP_OCI_ACCESS_KEY` | 空 | 是 | 禁换行、回车、NUL、控制字符与空白 |
| `BACKUP_OCI_SECRET_KEY` | 空 | 是 | 允许 base64/符号，禁换行、回车与 NUL |
| `BACKUP_SCHEDULE` | `*-*-* 03:30:00` | 否 | 本地禁换行/控制字符/分号/引号；远端预检经 `systemd-analyze calendar` 校验未来触发时间 |

解析 `deploy/deploy.env` 后立即执行 `validate_backup_config()`：`BACKUP_REMOTE_ENABLED=true` 时任一项缺失或非法直接 `die`，不发起 SSH 或构建；`false` 时跳过 `BACKUP_OCI_*` 必填校验。

### 3.2 宿主机定时备份脚本（`deploy/backup-remote.sh`）

安装至 `/opt/ai-sota-backup/backup-remote.sh`（`root:root 0750`），读取 `/etc/ai-sota-backup.env`（`root:root 0600`）。部署时在 service 的 `WorkingDirectory` 写入实际 `$DEPLOY_DIR` 的绝对路径，源库核验、生成和读取快照使用同一 Compose 项目及其中的 `.env`，支持非默认部署目录。按固定阶段顺序执行（`init` → `config` → `lock` → `snapshot` → `verify` → `compress` → `upload`）：

1. **初始化与前置 `trap`（`init`）**：设置 `set -euo pipefail` 与 `umask 077`；在 `mktemp`/`chmod` 之前即注册 `EXIT`/`TERM`/`INT` 钩子，对未初始化变量幂等安全清理并在非零退出或 `SIGTERM` 时触发受控告警；在 `PrivateTmp=true` 的私有临时区建立 `0700` 暂存目录 `TMP_DIR`（全程无需向 Docker daemon 传递宿主机 bind mount）。
2. **配置与并发锁（`config` / `lock`）**：核验必填环境变量与依赖命令（`docker`、`sqlite3`、`gzip`、`rclone`、`timeout`、`flock`、`curl`）；经 `flock -n` 获取排他锁（默认 `/run/ai-sota-backup.lock`），冲突即告警退出。
3. **源库核验、快照生成与流式暂存（`snapshot`）**：在同一阶段软超时内（默认 `240s`），先用现有 `app` 容器内置的 Node 核验 `/data/site.db` 是非空普通文件，再用 `node:sqlite` 的 `DatabaseSync(path, { readOnly: true })` 读取正整数 `meta.schema_version` 并确认站点 `reports` 表存在。缺失、零字节、无法只读打开或缺站点 schema 时，告警退出，不调用 `openDb()`、备份命令或上传。核验通过后立即调用 `docker compose exec -T app node src/tasks.js backup`，校验输出末行匹配 `^/data/backups/site-[0-9]{8}-[0-9]{6}\.db$`，随即通过 `docker compose exec -T app cat "$CONTAINER_PATH" > "$TMP_DIR/snapshot.db"` 流式写入宿主机私有暂存区，不另起容器。
4. **暂存库完整性与站点 schema 校验（`verify`）**：对 `$TMP_DIR/snapshot.db` 执行 `sqlite3 -readonly`，依次校验：（a）`PRAGMA page_count;` 为大于 `0` 的整数；（b）`PRAGMA integrity_check;` 严格返回 `ok`；（c）`SELECT value FROM meta WHERE key = 'schema_version';` 返回非空正整数（拦截空 SQLite 库或非站点库，以及同秒 `store.backup()` 重建导致的截断文件）。任一项不通过即告警中止、绝不上传。
5. **压缩与单向上传（`compress` / `upload`）**：`gzip` 压缩为 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz` 并 `gzip -t` 校验；仅通过进程环境变量 `RCLONE_CONFIG_OCIBACKUP_*`（含 `FORCE_PATH_STYLE=true`、`NO_CHECK_BUCKET=true`、`LEAVE_PARTS_ON_ERROR=true`）配合 `--config /dev/null` 执行 `rclone copyto` 单向上传，严禁出现 `sync`/`delete`/`purge`/`move`。各阶段软超时总计 `780s`（低于 `systemd` `TimeoutStartSec=900`，预留告警与清理时间）。
6. **受控日志与 PushPlus 告警**：成功输出单行无密钥日志并退出 `0`；失败仅输出受控枚举 `stage`、`error_code`、`rc`（严禁将工具 stderr 或 HTTP 响应体拼入日志或告警），通过 `curl --data-binary @-` 经 stdin 发送 PushPlus JSON（不暴露 token 于命令行），告警自身失败不掩盖原非零退出码。

### 3.3 部署与发布集成（`deploy/deploy.sh` & `deploy/release-guard.sh`）

1. **切换前远端预检（`preflight_remote_backup()`，位于 `detect_remote` 之后、构建之前）**：
   - `true`：校验 root 或免密 `SUDO`；执行 `systemd-analyze calendar "$BACKUP_SCHEDULE"` 确认退出码为 0 且 `Next elapse` 非空/非 `never`；缺失依赖且无 `apt-get` 时直接 `die`。按站点现有规则预判本次同步后的有效 `PUSHPLUS_TOKEN`：填写新值则用新值，未写该项则保留服务器 `.env` 的值，显式空值则视为清除。没有有效配置时在改写站点配置、安装或启用异地任务前失败，不回显令牌。
   - `false`：执行无特权只读探测 `probe_remote_backup()`（检查 unit/env/timer 是否存在）；不存在则零 `sudo` 静默跳过，存在则提前校验 `SUDO`（无权限即在切换前 `die`）。
2. **部署与回滚窗口内暂停新增定时任务**：若已有异地备份单元，记录原 timer 状态，在生成普通部署的 `site-*.db` 回退点或切换容器前停止 timer，并有界等待已启动或已排队的 `ai-sota-backup.service` 完全退出。无法确认静止时中止切换。自暂停起至发布成功或回滚结束期间不手工启动该 service。默认关闭且无异地单元时跳过此步骤。
3. **切换前事务化落盘/停用（位于 `$DEPLOY_DIR/.env` 同步完成之后、停用 worker 与切换容器之前）**：
   - 保留现有 `deploy/deploy.sh` 将 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` 同步至 `$DEPLOY_DIR/.env` 的站点路径。启用异地备份时，按字面读取服务器已同步的有效令牌并复核非空，连同有效频道写入 `/etc/ai-sota-backup.env`。OCI 密钥仅写入该文件（stdin 管道 + `0600` 原子替换 + `stat` 核验）。
   - `true`：安装缺失官方 ARM64 包（`rclone`、`sqlite3`、`gzip`、`curl`、`util-linux`、`coreutils`），备份原文件后写入脚本、env 与 systemd unit（`TimeoutStartSec=900`、`RandomizedDelaySec=10m`、`Persistent=true`、`PrivateTmp=true`），并执行 `daemon-reload`。站点发布健康核验通过后再 `enable --now ai-sota-backup.timer`，校验 `is-active`、`is-enabled` 及 `NextElapseUSecRealtime`，使首次启动或补触发均发生在数据库切换窗口之外。失败恢复原异地备份文件和配置，仅在确认旧站点可用且已退出切换或回滚窗口后恢复原 timer 运行状态，否则保持停止并报错。受控发布提交宿主机配置前先校验 `release_db check`。
   - `false`（且探测为存在）：完成上述暂停和等待后，执行 `systemctl disable --now ai-sota-backup.timer` 并删除 `/etc/ai-sota-backup.env`，失败按同一规则恢复原状态并报错。
4. **发布归档与状态展示**：
   - `deploy/release-guard.sh` 的 `backup_release_components()` 仅追加归档非敏感组件（`/etc/systemd/system/ai-sota-backup.{service,timer}`、`/opt/ai-sota-backup`），**严禁归档 `/etc/ai-sota-backup.env`**。
   - `cmd_status()` 在 `BACKUP_REMOTE_ENABLED=true` 时追加展示 timer 状态与下次触发时间。

### 3.4 运维与恢复文档（`docs/deployment.md` & `docs/security.md`）

- **OCI 控制台配置**：创建私有 Standard 桶（Always Free 20 GB）；配置区域生命周期服务 IAM 授权（`Allow service objectstorage-<region> to manage object-family in compartment <compartment>`）；配置 2 条 Lifecycle 规则——按 `BACKUP_OCI_PREFIX` 过期 `60` 天删除对象、`1` 天中止未提交分片（`Multipart Uploads`）；为定时上传专用身份授予限定桶与前缀的 `OBJECT_INSPECT`、`OBJECT_CREATE`、`OBJECT_OVERWRITE`（禁 `OBJECT_DELETE` 与 `OBJECT_READ`），并生成 Customer Secret Key；恢复下载使用具备 `OBJECT_READ` 的独立运维身份。
- **常规灾难恢复步骤**（简洁可执行）：
  1. 用独立运维身份从 OCI 下载目标 `.sqlite.gz` 并解压，执行 `sqlite3 -readonly <file> "PRAGMA integrity_check;"` 确认 `ok`，核对 `schema_version` 与当前部署镜像兼容。
  2. 停止 `ai-sota-backup.timer`，有界等待 `ai-sota-backup.service` 无在途或待启动任务，期间不手工启动它。未确认静止前不得替换数据库。随后停止 `ai-sota-discuss.service` 并执行 `docker compose stop app`。
  3. 备份现有 `$DEPLOY_DIR/data/site.db`（及 `-wal`/`-shm`）到 `$DEPLOY_DIR/data/backups/pre-restore-<timestamp>/`。
  4. 清理旧 `-wal`/`-shm`，将校验通过的库复制到 `$DEPLOY_DIR/data/site.db` 并设置 `chown 1000:1000 && chmod 600`。
  5. 运行 `docker compose run --rm --no-deps app node src/tasks.js briefings-recover` 确认恢复保护完成后，启动应用并核验 `/healthz` 与核心页面，最后恢复 worker 与 timer。
- **`docs/security.md`**：在 §3 凭据清单补充 OCI 异地备份凭据与 `/etc/ai-sota-backup.env` 隔离边界。

---

## 4. 测试与验收

1. **新增 `test/backup-remote.test.js`（离线跨平台，macOS 可直接跑 `npm test`）**：使用内置 `node:sqlite` 编写可真实执行 `PRAGMA page_count`、`PRAGMA integrity_check` 与 `meta.schema_version` 查询的 `sqlite3` 命令桩，配合 `docker`/`rclone`/`curl`/`flock`/`timeout` 桩，覆盖：正常流式备份（复用 `docker compose exec -T app node src/tasks.js backup`）与上传参数/env 断言（含 `LEAVE_PARTS_ON_ERROR=true`）、`0700` 暂存目录零残留、截断/空库/有页但无站点 `meta.schema_version` 拦截、`init`/超时/`SIGTERM` 告警、外部 stderr/响应体绝不泄露、PushPlus stdin 传参与告警自身失败不掩盖退出码、并发锁与前缀规范化。
   - 从 `/` 启动且使用非默认部署目录时，源库核验、快照生成与读取命中同一 Compose 项目；源库缺失、零字节或无站点 schema 时，不建源库、不生成或上传快照。
2. **扩展 `test/deploy.test.js`**：覆盖本地 Fail-Closed 校验、`true`/`false` 切换前预检（含无效或无未来触发时间调度、无 sudo）、安装中途失败自动恢复、`0600` 凭据落盘与原 `PUSHPLUS_TOKEN` 路径保留、`disable_remote_backup`、以及 `release-guard.sh` 归档清单不含 `/etc/ai-sota-backup.env`。
   - 本地仅保留一份且定时触发与升级失败重叠时回退点仍存在，发布失败且仍在回滚时 timer 不恢复；启用时复用服务器已有 PushPlus 令牌，首次缺失或显式清空时在切换前拒绝启用。隔离恢复验收同时确认备份服务尚未退出时不替换源库。
3. **ARM64 实机验收与关单门禁**：首次包含 #153 代码的受控发布使用 `skip_issue_close=true`（或 `issue_numbers` 排除 #153）；依次核验默认 `false` 基线回归、缺必填项本地拦截、正式启用后 `root:root 0600` 与容器/归档隔离、手工触发 `sudo systemctl start ai-sota-backup.service` 成功、OCI 桶收到 `.sqlite.gz` 且独立运维身份下载解压后真实 `sqlite3 -readonly` 返回 `ok`，全部通过后再人工关闭 #153。

---

## 5. 实施顺序与回滚

1. **步骤 1**：更新 `deploy/deploy.env.example` 与 `deploy/deploy.sh` 配置解析/本地校验，补测试。
2. **步骤 2**：新增 `deploy/backup-remote.sh` 与 `test/backup-remote.test.js`。
3. **步骤 3**：集成 `deploy/deploy.sh` 预检/同步/停用/状态与 `deploy/release-guard.sh` 归档过滤，扩展 `test/deploy.test.js`。
4. **步骤 4**：更新 `docs/deployment.md`、`docs/security.md`，代码 PR 合并前按 minor 同步版本 `1.54.1` → `1.55.0`。
5. **回滚**：设 `BACKUP_REMOTE_ENABLED=false` 重部署，或手工停用 timer 并按 §3.4 确认备份 service 完全退出后移除 `/etc/ai-sota-backup.env`；如需 `git revert`，再清理宿主机 unit/脚本后回退代码。

## 更新历史

| 方案修订 | 日期 | 概要 |
|---|---|---|
| v0.11 | 2026-12-04 | 固定 Compose 项目目录、只读校验源库、隔离定时备份与部署回滚窗口、校验有效 PushPlus 令牌。 |
| v0.10 | 2026-12-03 | 撤回 `docker run` bind mount 弯路，恢复 #153 原定 `docker compose exec -T app node src/tasks.js backup` + 容器流式交接（消除 `PrivateTmp=true` 不可见与并发迁移竞态）；补充 `RCLONE_CONFIG_OCIBACKUP_LEAVE_PARTS_ON_ERROR=true` 与 `meta.schema_version` 校验，头部对齐 `v1.54.1`。 |
| v0.9 | 2026-12-03 | 聚焦 #153 核心需求收敛范围：移除存量 `deploy.sh` 重构与独立恢复脚本，明晰非目标与威胁模型边界。 |
