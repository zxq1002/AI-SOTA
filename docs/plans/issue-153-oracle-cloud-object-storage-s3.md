# 支持站点数据库定时同步备份至 Oracle Cloud Object Storage（S3 兼容接口）

> 版本 v1.54.0 · 更新日期 2026-12-03 · 方案修订 v0.11 · 状态：待实施

Relates to #153

---

## 1. 问题与目标

当前站点数据库为单机 SQLite（WAL 模式，`$DEPLOY_DIR/data/site.db`），已有定时与手工备份均落在本机 `$DEPLOY_DIR/data/backups/`，缺少自动化异地容灾副本。

本次目标是在 `deploy/` 体系内新增**可选且默认关闭**的宿主机定时异地备份能力，将 SQLite 在线一致性快照压缩后单向上传至 Oracle Cloud Infrastructure (OCI) Object Storage（20 GB Always Free 私有 Standard 桶 + 生命周期自动清理），**不修改站点业务代码、数据库结构与现有发布主链路**。

成功标准：

1. **默认关闭、零侵入**：`BACKUP_REMOTE_ENABLED=false`（默认）时，沿用现有发布链路，不安装异地依赖、不启用定时任务；若宿主机此前启用过 `ai-sota-backup.timer`，重新部署时自动停用并清理 `/etc/ai-sota-backup.env`。
2. **Fail-Closed 与凭据隔离**：`BACKUP_REMOTE_ENABLED=true` 缺必填项或格式非法时，连服务器前报错中止；切换前完成 `sudo` 与调度未来触发时间预检；`/etc/ai-sota-backup.env` 权限为 `root:root 0600`，不进容器、不入 `$DEPLOY_DIR/release-backups/` 归档。
3. **一致性校验与只传不删**：沿用 `node src/tasks.js backup` 生成 SQLite 在线快照，单独落入宿主机 `0700` 暂存区，上传前校验实际 SQLite 页数、完整性和站点 schema 标记，`gzip` 压缩后经 `rclone copyto` 单向上传（只传不删），退出时由前置 `trap` 清理暂存目录。
4. **静默成功与受控失败告警**：成功仅写日志不推送；任一阶段（含初始化、超时、`SIGTERM`）失败时复用 `PUSHPLUS_TOKEN` 发送仅含枚举 `stage` / `error_code` / `rc` 的受控告警，不泄露凭据或工具原始 stderr/响应体。
5. **实机验收后关单**：首次包含 #153 代码的受控发布须使用 `skip_issue_close=true`（或限定 `issue_numbers`），待 ARM64 实机手工触发 `ai-sota-backup.service`、确认 OCI 桶收到 `.sqlite.gz` 并下载解压经真实 `sqlite3` 验证 `PRAGMA integrity_check` 返回 `ok` 后，再人工关闭 #153。

---

## 2. 范围与非目标

### 2.1 本次范围

1. `deploy/deploy.env.example`：新增可选异地备份配置段（默认 `BACKUP_REMOTE_ENABLED=false`）。
2. `deploy/backup-remote.sh`（新增）：宿主机定时备份脚本（前置 `trap`、`flock`、容器流式取快照、`sqlite3` 校验、`gzip`、`rclone copyto`、受控 PushPlus 告警）。
3. `deploy/deploy.sh` 与 `deploy/release-guard.sh`：配置白名单解析与本地校验、切换前预检与事务化安装/停用、`cmd_status()` 状态展示；`release-guard.sh` 仅归档非敏感备份脚本与 unit（严禁归档 `/etc/ai-sota-backup.env`）。
4. `test/backup-remote.test.js`（新增）与 `test/deploy.test.js`（扩展）：离线覆盖全部校验、预检、安装/回滚/停用、快照校验、超时与脱敏告警路径。
5. `docs/deployment.md`、`docs/security.md`：补充 OCI 控制台配置、启用说明、常规灾难恢复步骤与凭据隔离清单；代码实施阶段按 minor 同步版本（`1.54.0` → `1.55.0`）。

### 2.2 非目标（明确边界，避免过度设计）

- 不修改站点业务代码（`src/`）、数据库 schema（`src/db.js`）、`Dockerfile`、`deploy/docker-compose.yml`、讨论执行器（`discuss/`）及 `.github/` 控制面。
- **不改造既有 `deploy/deploy.sh` 的发布切换/停服/跨 schema 自动回滚机制、既有 `cmd_backup()`、`data/` 目录 `chown`、`site.local.json` 落盘及既有跨迁移恢复章节**（保持默认关闭时对原发布主链路零侵入；若需存量部署安全加固，另开独立 Issue）。
- **威胁模型边界**：本次聚焦于 OCI 凭据隔离、只传不删防误删及损坏快照拦截；不将“容器 `uid 1000` 已被攻破后在 `data/` 投放符号链接对抗宿主机 `root`”纳入本次范围，不新增 `deploy/restore-db.mjs` 等独立恢复工具。
- **不启用 OCI 桶对象版本控制两阶段生命周期**（归档名精确到 UTC 秒，常规无同名覆盖；保留与分片清理完全交由桶生命周期规则托管），不实现客户端加密、增量备份或多云抽象。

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

安装至 `/opt/ai-sota-backup/backup-remote.sh`（`root:root 0750`），读取 `/etc/ai-sota-backup.env`（`root:root 0600`），按固定阶段顺序执行（`init` → `config` → `lock` → `snapshot` → `verify` → `compress` → `upload`）：

1. **初始化与前置 `trap`（`init`）**：设置 `set -euo pipefail` 与 `umask 077`；在 `mktemp`/`chmod` 之前即注册 `EXIT`/`TERM`/`INT` 钩子，对未初始化变量幂等安全清理并在非零退出或 `SIGTERM` 时触发受控告警；建立 `0700` 暂存目录 `TMP_DIR`。
2. **配置与并发锁（`config` / `lock`）**：核验必填环境变量与依赖命令（`docker`、`sqlite3`、`gzip`、`rclone`、`timeout`、`flock`、`curl`）；经 `flock -n` 获取排他锁（默认 `/run/ai-sota-backup.lock`），冲突即告警退出。
3. **快照生成与独立暂存（`snapshot`）**：先确认线上 app 在运行，读取其确切镜像 ID。用同一镜像以应用 UID 1000、禁网启动一次性备份容器，复用现有 `node src/tasks.js backup`。沿用 `DATA_DIR=/data` 与站点数据挂载，但通过子挂载将 `/data/backups` 覆盖为本次宿主机私有暂存区内的独立目录（容器 UID 1000 可写，宿主机父目录仍为 `0700`）。运行现有命令前先以只读方式打开已存在的 `site.db`，查验 `meta.schema_version` 为有效值，拒绝缺失、空库或不属于本站的 SQLite。命令仍使用现有在线 `VACUUM INTO` 和相同输出格式，但其轮转只在本次独立目录执行，既有本地备份与部署回退点不受影响。阶段超时或中断时，在释放现有 `flock` 前停止、移除本次登记的一次性容器，再清理宿主机暂存区；不停止站点容器，不在持久 `/data` 留下临时副本。
4. **暂存库完整性校验（`verify`）**：严格校验命令返回的是独立暂存区内符合既有命名规则的普通快照文件，对实际待压缩文件执行 `sqlite3 -readonly`，核对 `page_count > 0`、`PRAGMA integrity_check` 为 `ok` 及 `meta.schema_version` 存在且为有效值。缺少站点标记或任何校验失败时告警、不上传。
5. **压缩与单向上传（`compress` / `upload`）**：`gzip` 压缩为 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz` 并 `gzip -t` 校验；仅通过进程环境变量 `RCLONE_CONFIG_OCIBACKUP_*`（含 `FORCE_PATH_STYLE=true`、`NO_CHECK_BUCKET=true`、`LEAVE_PARTS_ON_ERROR=true`）配合 `--config /dev/null` 执行 `rclone copyto` 单向上传，严禁出现 `sync`/`delete`/`purge`/`move`。上传失败不调用 `AbortMultipartUpload`，未提交分片由 OCI 生命周期中止，不向上传身份追加删除权限。各阶段软超时总计 `780s`（低于 `systemd` `TimeoutStartSec=900`，预留告警与清理时间）。
6. **受控日志与 PushPlus 告警**：成功输出单行无密钥日志并退出 `0`；失败仅输出受控枚举 `stage`、`error_code`、`rc`（严禁将工具 stderr 或 HTTP 响应体拼入日志或告警），通过 `curl --data-binary @-` 经 stdin 发送 PushPlus JSON（不暴露 token 于命令行），告警自身失败不掩盖原非零退出码。

### 3.3 部署与发布集成（`deploy/deploy.sh` & `deploy/release-guard.sh`）

1. **切换前远端预检（`preflight_remote_backup()`，位于 `detect_remote` 之后、构建之前）**：
   - `true`：校验 root 或免密 `SUDO`；执行 `systemd-analyze calendar "$BACKUP_SCHEDULE"` 确认退出码为 0 且 `Next elapse` 非空/非 `never`；缺失依赖且无 `apt-get` 时直接 `die`。
   - `false`：执行无特权只读探测 `probe_remote_backup()`（检查 unit/env/timer 是否存在）；不存在则零 `sudo` 静默跳过，存在则提前校验 `SUDO`（无权限即在切换前 `die`）。
2. **新增备份组件的安装或停用先于站点配置写入**：在首次覆盖正式 `.env`、Compose、Caddyfile 和站点本地配置之前完成新增的依赖安装、配置写入、timer 启停与核验。受控发布先保留现有的维护和备份步骤；手工发布同样先完成备份组件操作。新增步骤失败时仅恢复备份组件原状态，旧站点配置与现有发布主链路还未改变。
   - 保留现有 `deploy/deploy.sh` 将 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` 同步至 `$DEPLOY_DIR/.env` 的站点路径；宿主机 `/etc/ai-sota-backup.env` 按原优先级提前解析同一有效令牌：显式配置优先，显式清空则不用，否则只读复用线上 `.env`；新站未配置时不发通知，OCI 密钥仅写入 `/etc/ai-sota-backup.env`（stdin 管道 + `0600` 原子替换 + `stat` 核验）。
   - `true`：安装缺失官方 ARM64 包（`rclone`、`sqlite3`、`gzip`、`curl`、`util-linux`、`coreutils`），备份原文件/timer 状态后写入脚本、env 与 systemd unit（`TimeoutStartSec=900`、`RandomizedDelaySec=10m`、`Persistent=true`、`PrivateTmp=true`），`daemon-reload` 并 `enable --now`，校验 `is-active`、`is-enabled` 及 `NextElapseUSecRealtime` 有效；中途失败自动恢复原文件与 timer 状态后 `die`。受控发布提交宿主机配置前先校验 `release_db check`。
   - `false`（且探测为存在）：`systemctl disable --now ai-sota-backup.timer` 并删除 `/etc/ai-sota-backup.env`，失败回滚原状态并 `die`。
3. **发布归档与状态展示**：
   - `deploy/release-guard.sh` 的 `backup_release_components()` 仅追加归档非敏感组件（`/etc/systemd/system/ai-sota-backup.{service,timer}`、`/opt/ai-sota-backup`），**严禁归档 `/etc/ai-sota-backup.env`**。
   - `cmd_status()` 在 `BACKUP_REMOTE_ENABLED=true` 时追加展示 timer 状态与下次触发时间。

### 3.4 运维与恢复文档（`docs/deployment.md` & `docs/security.md`）

- **OCI 控制台配置**：创建私有 Standard 桶（Always Free 20 GB）；配置区域生命周期服务 IAM 授权（`Allow service objectstorage-<region> to manage object-family in compartment <compartment>`）；配置 2 条 Lifecycle 规则——按 `BACKUP_OCI_PREFIX` 过期 `60` 天删除对象、`1` 天中止未提交分片（`Multipart Uploads`）；为定时上传专用身份授予限定桶与前缀的 `OBJECT_INSPECT`、`OBJECT_CREATE`、`OBJECT_OVERWRITE`（禁 `OBJECT_DELETE` 与 `OBJECT_READ`），并生成 Customer Secret Key；恢复下载使用具备 `OBJECT_READ` 的独立运维身份。
- **常规灾难恢复步骤**（简洁可执行）：
  1. 用独立运维身份从 OCI 下载目标 `.sqlite.gz` 并解压，执行 `sqlite3 -readonly <file> "PRAGMA integrity_check;"` 确认 `ok`，核对 `schema_version` 与当前部署镜像兼容。
  2. 停止讨论执行器与异地备份 timer/service，再执行 `docker compose stop app`，核实 app 没有运行或重启；任一停服或核对失败即终止。恢复期间不允许其它发布或运维任务启动应用。
  3. 在 `data/` 同一文件系统内，用现有运维命令建立权限受限的本次恢复目录，保留原 `site.db` 和已有 WAL/SHM，记录确切目录及文件清单。将候选库复制到同文件系统上的私有暂存文件，设置 `1000:1000 0600`，校验完整性与 schema；此阶段失败时正式库保持原样。
  4. 原库及侧文件已留存、候选库已核验后，移除活动目录中的旧侧文件，并用同文件系统内的原子重命名替换 `site.db`。任一步失败时保持停机，用本次原库及 WAL/SHM 按清单恢复。恢复原来不存在的侧文件状态，保留回退副本直到验收。
  5. 运行 `docker compose run --rm --no-deps app node src/tasks.js briefings-recover`；只有退出码为 0 且报告恢复保护完成才启动。失败时按上一步恢复原库，保持停机直至核实。启动后核验 `/healthz` 和核心页面，再恢复 worker 与 timer。
- **`docs/security.md`**：在 §3 凭据清单补充 OCI 异地备份凭据与 `/etc/ai-sota-backup.env` 隔离边界。

---

## 4. 测试与验收

1. **新增 `test/backup-remote.test.js`（离线跨平台，macOS 可直接跑 `npm test`）**：使用内置 `node:sqlite` 编写可真实执行 `PRAGMA page_count` / `PRAGMA integrity_check` 的 `sqlite3` 命令桩，配合 `docker`/`rclone`/`curl`/`flock`/`timeout` 桩，覆盖：正常独立暂存与上传参数/env 断言、保留数为 1 时异地快照不会影响跨 schema 升级的既有回退点、`0700` 暂存目录零残留、截断、空库、缺少源库及无站点 schema 标记的有效 SQLite 库拦截，分片上传失败不调用中止接口、`init`/超时/`SIGTERM` 告警、外部 stderr/响应体绝不泄露、PushPlus stdin 传参与告警自身失败不掩盖退出码、并发锁与前缀规范化。覆盖写出快照后一次性容器被终止、暂存清理及下次正常运行，并确认既有备份和站点容器未受影响。
2. **扩展 `test/deploy.test.js`**：覆盖本地 Fail-Closed 校验、`true`/`false` 切换前预检（含无效或无未来触发时间调度、无 sudo）、安装中途失败自动恢复（含手工发布更换域名时，timer 安装失败不会写入新站点配置）、`0600` 凭据落盘与原 `PUSHPLUS_TOKEN` 路径保留、`disable_remote_backup`、以及 `release-guard.sh` 归档清单不含 `/etc/ai-sota-backup.env`。
3. **离线恢复演练**：用真实 SQLite 测试库验证停服失败、暂存复制中断均不改变原库，恢复保护失败时可以从本次目录恢复主库及侧文件。
4. **ARM64 实机验收与关单门禁**：首次包含 #153 代码的受控发布使用 `skip_issue_close=true`（或 `issue_numbers` 排除 #153）；依次核验默认 `false` 基线回归、缺必填项本地拦截、正式启用后 `root:root 0600` 与容器/归档隔离、手工触发 `sudo systemctl start ai-sota-backup.service` 成功、OCI 桶收到 `.sqlite.gz` 且独立运维身份下载解压后真实 `sqlite3 -readonly` 返回 `ok`，全部通过后再人工关闭 #153。

---

## 5. 实施顺序与回滚

1. **步骤 1**：更新 `deploy/deploy.env.example` 与 `deploy/deploy.sh` 配置解析/本地校验，补测试。
2. **步骤 2**：新增 `deploy/backup-remote.sh` 与 `test/backup-remote.test.js`。
3. **步骤 3**：集成 `deploy/deploy.sh` 预检/同步/停用/状态与 `deploy/release-guard.sh` 归档过滤，扩展 `test/deploy.test.js`。
4. **步骤 4**：更新 `docs/deployment.md`、`docs/security.md`，代码 PR 合并前按 minor 同步版本 `1.54.0` → `1.55.0`。
5. **回滚**：停用只需设 `BACKUP_REMOTE_ENABLED=false` 重部署（或手工 `systemctl disable --now ai-sota-backup.timer && rm -f /etc/ai-sota-backup.env`）；如需 `git revert`，先停用并清理宿主机 unit/脚本/env 后再回退代码。

## 更新历史

| 方案修订 | 日期 | 概要 |
|---|---|---|
| v0.11 | 2026-12-04 | 保留现有备份命令，隔离暂存及轮转，校验真实站点数据库；保持分片失败时不使用删除权限。 |
| v0.10 | 2026-12-04 | 定时备份使用独立临时快照，失败不影响站点配置和部署回退点；明确停服核验、原子恢复及失败处置。 |
| v0.9 | 2026-12-03 | 聚焦 #153 核心需求收敛范围：移除存量 `deploy.sh` 重构与独立恢复脚本，明晰非目标与威胁模型边界，保留 OCI 权限/生命周期、暂存库校验、凭据隔离与切换前预检等核心护栏。 |
