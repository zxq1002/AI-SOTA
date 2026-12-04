# 支持站点数据库定时同步备份至 Oracle Cloud Object Storage（S3 兼容接口）

> 版本 v1.54.0 · 更新日期 2026-12-03 · 方案修订 v0.8 · 状态：待实施

Relates to #153

---

## 1. 问题与目标

### 1.1 现状与痛点

当前站点数据库为 SQLite（WAL 模式，位于宿主机 `$DEPLOY_DIR/data/site.db`），已有备份机制均停留在单机或手工触发层面：

- **应用内定时备份**：`src/server.js` 每 10 分钟调用 `store.backupIfDue(config.backupDir)`，通过 `VACUUM INTO` 生成一致性快照到 `$DEPLOY_DIR/data/backups/site-YYYYMMDD-HHMMSS.db` 并按后台策略轮转清理。
- **手工拉取备份**：`./deploy/deploy.sh backup` 通过 `docker compose exec -T app node src/tasks.js backup` 生成快照，现有 `cmd_backup()` 以宿主机特权按路径读取，实施时改为与定时上传共用容器内流式读取。
- **核心风险**：当服务器磁盘故障、实例误删或整机不可恢复时，仅存放在本机 `$DEPLOY_DIR/data/backups/` 的备份会随之丢失，缺少自动化异地容灾副本。

### 1.2 目标与成功标准

在 `deploy/` 部署体系内新增**可选**的宿主机定时异地备份能力，将 SQLite 在线一致性快照压缩后单向上传至 Oracle Cloud Infrastructure (OCI) Object Storage（利用 20 GB Always Free 私有 Standard 桶与桶生命周期规则自动清理历史），**不修改站点业务代码和数据库结构**。

可量化成功标准：

1. **默认关闭异地备份**：`BACKUP_REMOTE_ENABLED=false`（默认或未配置）时，`deploy/deploy.sh` 沿用现有发布入口，不安装异地备份依赖、不启用定时任务。升级前回退点和安全恢复规则适用于所有升级，既有手工和站点本地备份均保留；若服务器上曾启用 `ai-sota-backup.timer`，重新部署后自动停用并禁用，不影响本地备份。
2. **Fail-Closed 与最小权限隔离**：`BACKUP_REMOTE_ENABLED=true` 且缺少任一必填项或格式非法时，部署在连接服务器前即中止报错；切换站点前完成宿主机权限、调度未来触发时间（`NextElapseUSecRealtime`）及依赖预检；部署成功后 `/etc/ai-sota-backup.env` 权限严格为 `root:root 0600`，不挂载进容器、不进入 `$DEPLOY_DIR/release-backups/`、对 `aidg` / `aidg-worker` / `ai-sota-seat` 均不可读，`ai-sota-backup.timer` 处于 `active` / `enabled` 状态且具备非空未来触发时间。
3. **跨边界一致性与只传不删**：备份脚本复用 `docker compose exec -T app node src/tasks.js backup` 获取一致性快照，由容器内应用 `uid 1000` 权限边界直接读取快照字节流写入宿主机 `0700` 私有暂存区（宿主机 `root` 不直接打开 `$DEPLOY_DIR/data/backups/` 下路径），压缩前对暂存 SQLite 文件执行只读 `PRAGMA integrity_check`（含 `page_count > 0` 校验），通过后再 `gzip` 压缩为 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz` 并经 `rclone copyto` 单向上传（不执行任何远端删除或 `sync`），全生命周期由前置注册的 `trap` 无条件清理暂存区。
4. **静默成功与受控失败告警**：上传成功仅写常规日志、不发推送；任一环节（含早期初始化、各阶段超时与 `SIGTERM` 中断）失败时，复用 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` 发送受控告警，仅输出枚举化的失败阶段 `stage`、受控错误码 `error_code` 与退出码，不将工具原始或仅经正则过滤的 stderr / HTTP 响应体带入日志或告警正文，凭据不出现在命令行参数、日志或告警中。
5. **端到端可恢复与关单前置门禁**：**首次包含 #153 代码的受控发布**（包括先按默认 `BACKUP_REMOTE_ENABLED=false` 验证基线的发布）及实机验收证据齐备前的所有受控发布，均须使用 `skip_issue_close=true` 或通过 `issue_numbers` 明确限定为其他 Issue；实机以文档同款最小权限上传身份手工触发 `sudo systemctl start ai-sota-backup.service` 成功、确认 OCI 桶收到 `.sqlite.gz`，并使用运维只读身份下载解压后经真实 `sqlite3 -readonly <file> "PRAGMA integrity_check;"` 返回 `ok` 后，再人工关闭 #153；恢复文档提供应用 `uid 1000` 权限边界内同文件系统独占暂存替换（拒绝跟随符号链接）、强制停机恢复保护与原镜像不可变 ID 成对回退流程。

---

## 2. 范围与非目标

### 2.1 本次范围

1. **部署配置模板（`deploy/deploy.env.example`）**：新增可选异地备份配置段，默认 `BACKUP_REMOTE_ENABLED=false`。
2. **宿主机定时备份脚本（`deploy/backup-remote.sh`）**：早期初始化受保护 `trap`（覆盖 `init`、`TERM`/`INT` 与分阶段软超时）、容器 `uid 1000` 边界内流式读取快照到宿主机 `0700` 私有暂存区、暂存 SQLite 只读 `PRAGMA integrity_check`（防同秒覆盖）、`gzip` 压缩与 `gzip -t` 校验、`rclone copyto` 单向上传、`flock` 防并发重入、失败时发送受控错误码 PushPlus 告警。
3. **部署脚本集成（`deploy/deploy.sh` 与 `deploy/release-guard.sh`）**：白名单配置解析、本地 Fail-Closed 校验、切换前远端只读探测与权限/调度/依赖预检、切换前事务化安装/停用（含失败回滚原文件与 timer 状态）、手工部署升级前通过 `create_manual_pre_deploy_backup()` 固定非 `site-*.db` 命名的回退快照（防止定时备份同秒重建或保留数=`1` 轮转破坏跨 schema 自动回滚）、ARM64 `rclone`/`sqlite3` 等依赖检查与安装、凭据文件原子写入与权限校验、`systemd` service/timer 部署与 `NextElapseUSecRealtime` 核验、`BACKUP_REMOTE_ENABLED=false` 时自动停用已有 timer、受控发布仅归档非敏感备份组件（严禁归档 `/etc/ai-sota-backup.env`）及 `status` 子命令展示。
4. **测试覆盖**：新增 `test/backup-remote.test.js`（用 `node:sqlite` 读写真实测试库，为 `sqlite3`、`flock`、`timeout` 提供测试命令桩，默认 `npm test` 可在 macOS 运行），扩展 `test/deploy.test.js`（含定时任务介入后新版本健康检查失败的回滚场景），覆盖所有核心路径、跨边界攻击面、同秒重建竞争、超时/初始化失败与切换前/安装中途失败边界。
5. **运维与安全文档（`docs/deployment.md`、`docs/security.md`）**：补充 OCI 控制台一次性配置步骤（启用版本控制的私有 Standard 桶、区域生命周期服务 IAM 授权、当前版本 53 天、历史版本 7 天、未提交分片 1 天、含 `OBJECT_INSPECT` / `OBJECT_CREATE` / `OBJECT_OVERWRITE` 且禁 `OBJECT_DELETE`、`OBJECT_VERSION_DELETE` 的上传最小权限策略与 Customer Secret Key）、`deploy/deploy.env` 填写说明、独立运维身份下载与在应用 `uid 1000` 权限边界内同文件系统独占暂存校验与原子安全恢复步骤（`O_CREAT | O_EXCL | O_NOFOLLOW`，记录原运行镜像不可变 ID 并在 `briefings-recover` 失败时保持停机成对回退原库与原镜像引用），以及安全凭据存放清单更新。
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

- **数据库在线快照链路与手工部署回退窗口并发约束**：`deploy/docker-compose.yml` 将宿主机 `$DEPLOY_DIR/data`（属主 `1000:1000`，权限 `0700`）挂载为容器内 `/data`。容器内 `src/tasks.js`（`process.umask(0o077)`）收到 `backup` 子命令后调用 `store.backup(config.backupDir)`（`src/services/store.js:1478`）：按秒级时间戳 `site-YYYYMMDD-HHMMSS.db` 先 `rmSync` 同名路径再执行 `VACUUM INTO ?` 写入 `/data/backups/site-YYYYMMDD-HHMMSS.db`，随后调用 `pruneBackups(dir)` 清理本地过期文件，最后在 stdout 输出容器内路径。**并发与竞态约束**：（1）应用内定时备份（`backupIfDue`）与手工/部署前备份仍可能在同一秒调用 `store.backup()` 并删除重建同名文件，因此备份脚本在将快照字节流拉入宿主机私有暂存区后、压缩上传前，必须对暂存区中实际待压缩的文件再次执行 SQLite 完整性校验；（2）现有手工部署在 `deploy/deploy.sh:1001` 将秒级命名的 `site-YYYYMMDD-HHMMSS.db` 记为 `pre_backup`，若旧或新定时器在该切换窗口调用 `store.backup()`，同秒会 `rmSync` 重建该路径，且当本地保留数量为 `1` 时，后一秒生成的定时快照会经 `pruneBackups(dir)` 轮转删除 `pre_backup`，导致新版本跨 schema 迁移后健康检查失败时失去回退快照；因此手工部署在切换前必须固定一份不匹配 `BACKUP_RE`、定时任务无法覆盖或轮转的回退快照（与受控发布 `release-$RELEASE_OWNER.db` 同理）。
- **PushPlus 通知契约**：站点在 `src/lib/pushplus.js` 中调用 `POST https://www.pushplus.plus/send`，请求体为 JSON：`token`、`title`（上限 100 字符）、`content`、`template: "txt"`、`channel`（允许值 `cmcc` / `wechat`，默认 `cmcc`），业务成功以 HTTP 200 且响应 JSON `code === 200` 判定。`deploy/deploy.sh:857-868` 解析 `deploy.env` 时支持 `PUSHPLUS_TOKEN=` 显式清空（`PUSHPLUS_TOKEN_CLEAR=true`）、未写该行时保留服务器 `$DEPLOY_DIR/.env` 既有令牌，并将 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` 同步到 `$DEPLOY_DIR/.env` 供 Compose 注入 `app` 容器。**该现有站点路径必须保留**；宿主机备份告警复用同一有效令牌（另行写入 `/etc/ai-sota-backup.env`），确保容器异常时宿主机仍可独立告警。
- **部署与受控发布时序约束**：
  - `deploy/deploy.sh` 通过显式 `case "$key"` 白名单解析 `deploy/deploy.env`，不执行配置中的命令；未知配置项会打印告警并忽略。
  - `cmd_deploy()` 先执行 `detect_remote`（解析 `SUDO`/`DOCKER`），随后依次执行受控发布维护接管与预备份（`begin_owned_release`）、本地测试、镜像构建传输、`$DEPLOY_DIR/.env` 同步、升级前备份、**停止旧讨论执行器（`systemctl stop ai-sota-discuss.service`）**、切换新容器（`compose up -d`）与 `reload_caddy`；最后在 `if [ -n "${RELEASE_OWNER:-}" ]` 受控发布分支内执行 `finish_discussion_release`、`verify_owned_release_health`、追加 `$DEPLOY_DIR/releases`、执行 `finish_owned_release` 后直接 `return 0`。
  - **关键时序约束**：宿主机异地备份的部署/停用仅依赖宿主机工具、有效 PushPlus 配置（`.env` 同步后即可确认）与 `$DEPLOY_DIR`，**完全不依赖新版本应用容器**。若把异地备份安装/停用放在容器切换并 `reload_caddy` 之后，当 `BACKUP_REMOTE_ENABLED=false`（且旧环境存在 timer 但无免密 sudo）或 `true`（apt/rclone/systemd 失败）时，`die` 会发生在停止 `ai-sota-discuss.service` 与切换新容器之后、且 `finish_discussion_release` 与 `$DEPLOY_DIR/releases` 均未完成，导致站点已切换而执行器和发布记录破损。因此必须采用**两段式切换前落地**：（1）`detect_remote` 之后、`begin_owned_release` 与构建之前完成远端只读探测与权限/调度/依赖预检；（2）`$DEPLOY_DIR/.env` 同步完成后、停止 `ai-sota-discuss.service` 与切换容器之前完成宿主机异地备份的事务化安装或停用。
  - `scripts/ci/verify-deploy-issues.mjs` 的 `parseDeployEnv()` 仅白名单读取站点健康核验所需的 6 个字段，会安全忽略新增的 `BACKUP_*` 配置项，无需改动。
- **主机架构与运行环境**：目标服务器为 ARM64（`aarch64`）Linux（已验证 Ubuntu 24.04），启用异地备份或停用既有异地备份均需 root 或免密 sudo（`deploy/deploy.sh` 通过 `detect_remote()` 解析 `SUDO` 与 `DOCKER`）。

### 3.2 安全边界与隔离约束

- **OCI 凭据与 PushPlus 令牌分层隔离**：
  - **OCI 异地备份凭据（`BACKUP_OCI_ACCESS_KEY` / `BACKUP_OCI_SECRET_KEY`）**：严禁写入 `$DEPLOY_DIR/.env`、严禁挂载进 Docker 容器、严禁进入 `$DEPLOY_DIR/release-backups/` 归档、严禁暴露于进程命令行（`/proc/<pid>/cmdline` / `ps`）或未受保护临时文件；仅允许写入宿主机 `/etc/ai-sota-backup.env`（`root:root 0600`），对 `aidg`、`aidg-worker`、`ai-sota-seat` 及容器内 `uid 1000` 均不可读。
  - **站点通知令牌（`PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL`）**：继续沿用 `deploy/deploy.sh:857-868` 同步至 `$DEPLOY_DIR/.env`（`0600`）并通过 Compose 供站点容器发送站点级通知；宿主机备份告警复用同一有效令牌并写入 `/etc/ai-sota-backup.env`，两者互不污染，确保 OCI 密钥始终与容器完全隔离。
- **容器与宿主机跨边界隔离（含备份与恢复双向）**：宿主机 `data/`（`1000:1000 0700`）与 `data/backups/` 由容器内非特权应用用户（`uid 1000`）完全可写。宿主机 `root` **严禁直接按路径打开、读取或 `gzip` `$DEPLOY_DIR/data/backups/` 下的文件**（即使先做 `[ -f ] && [ ! -L ]` 检查也存在父目录重定向与检查-打开 TOCTOU 替换风险，可能诱导 `root` 读取宿主机敏感文件）；恢复过程同样**严禁宿主机 `root` 向 `$DEPLOY_DIR/data/` 写入或执行 `cp`/`chown`/`chmod`/`sqlite3`/`rm`/`mv`**（因应用 `uid 1000` 可写 `data/`，停机后仍可能遗留指向宿主机普通文件的符号链接，`root` 写入/操作会跟随链接覆盖宿主机文件）。备份时快照字节流读取必须保持在容器应用 `uid 1000` 权限边界内完成（运行容器根文件系统只读、删除所有 Linux capabilities、禁止提权；数据库路径限定于 `./data:/data`，现有只读路由配置挂载不参与备份），由容器进程在自身边界内打开校验后的快照并流式输出字节流到宿主机 `root` 的 `0700` 私有暂存区；恢复时 `data/` 内的暂存、校验、原库保留、原子替换与失败回退必须全部在应用 `uid 1000` 权限边界内完成，并使用同文件系统独占创建且拒绝跟随符号链接的暂存文件（`O_CREAT | O_EXCL | O_NOFOLLOW`），不修改 `$DEPLOY_DIR/data` 下任何文件属主或权限。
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
| 拟新增 | `deploy/backup-remote.sh` | `main()`、`on_exit()`、`on_term()`、`cleanup()`、`fail_stage()`、`validate_env()`、`acquire_lock()`、`create_and_stage_snapshot()`、`verify_snapshot()`、`compress_snapshot()`、`upload_archive()`、`notify_pushplus()` | `test/backup-remote.test.js`（拟新增） |
| 拟新增 | `deploy/restore-db.mjs` | 离线暂存、安装和回退 SQLite，供部署与运维恢复共用；只读挂载，以容器 UID 1000 运行 | `test/deploy.test.js`、真实 SQLite 文件恢复演练 |
| 已有（修改） | `deploy/deploy.sh` | 配置白名单解析与 `validate_backup_config()`、`probe_remote_backup()`、`preflight_remote_backup()`、`render_backup_env()`、`render_backup_service()`、`render_backup_timer()`、`sync_remote_backup()`、`disable_remote_backup()`、`create_manual_pre_deploy_backup()`、`cmd_deploy()`、`cmd_status()` | `test/deploy.test.js`（已有，扩展） |
| 已有（修改） | `deploy/release-guard.sh` | `backup_release_components()`（存在时仅归档非敏感组件 `/etc/systemd/system/ai-sota-backup.{service,timer}`、`/opt/ai-sota-backup`，**严禁归档 `/etc/ai-sota-backup.env`**） | `test/deploy.test.js` |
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
| `BACKUP_SCHEDULE` | `*-*-* 03:30:00` | 否 | `systemd` `OnCalendar` 表达式；本地拒绝换行/控制字符/分号/引号，远端切换前预检经 `systemd-analyze calendar` 校验并确认存在未来触发时间（`Next elapse` 非空） |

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
- 可选：`BACKUP_OCI_PREFIX`（默认 `db/`，显式空串表示桶根）、`PUSHPLUS_TOKEN`（空则关闭推送）、`PUSHPLUS_CHANNEL`（默认 `cmcc`，仅接受 `cmcc`/`wechat`，其余回退 `cmcc`）、`BACKUP_SITE_LABEL`（取自 `DOMAIN` 等非敏感标识，用于告警标题区分站点）、`BACKUP_LOCK_FILE`（默认 `/run/ai-sota-backup.lock`）、分阶段软超时（`BACKUP_SNAPSHOT_TIMEOUT=240`、`BACKUP_VERIFY_TIMEOUT=120`、`BACKUP_COMPRESS_TIMEOUT=180`、`BACKUP_UPLOAD_TIMEOUT=240`，总计 780 秒显著低于 `systemd` `TimeoutStartSec=900`，预留 ≥ 120 秒用于告警与清理，同时支持测试快速注入短超时）。

#### 2. 执行阶段与核心不变量

按固定阶段顺序执行，并维护当前阶段 `STAGE`（`init` → `config` → `lock` → `snapshot` → `verify` → `compress` → `upload`）：

1. **进程初始化、早期信号捕获与未初始化安全清理（阶段 `init`）**：
   - 脚本开头设置 `set -euo pipefail` 与 `umask 077`，并显式初始化状态变量：`TMP_DIR=""`、`LOCK_FD=""`、`STAGE="init"`、`FAIL_CODE=""`、`ALERT_SENT=0`。
   - **在调用 `mktemp` / `chmod` 之前**即注册 `trap on_term TERM INT` 与 `trap on_exit EXIT`：
     - `cleanup()` 对未初始化或空变量安全幂等（仅当 `TMP_DIR` 非空且存在时删除，仅当 `LOCK_FD` 非空时关闭锁描述符）。
     - `on_term()` 置 `FAIL_CODE="signal_terminated"`，发送受控告警（若尚未发送），执行 `cleanup()` 并以非零码退出（避免进程被超时 `SIGTERM` 直接终止而不经过告警分支）。
     - `on_exit()` 捕获任一未显式处理的前置失败（包括 `mktemp`、`chmod` 等 `init` 阶段命令失效），先触发受控告警与 `cleanup()`，再保持原非零退出码返回。
   - 建立 `0700` 私有暂存目录 `TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ai-sota-backup.XXXXXX")` 并确认 `chmod 700 "$TMP_DIR"` 成功；失败即通过 `init` 阶段告警并退出。
2. **阶段 `config`**：校验必填环境变量非空、`DEPLOY_DIR` 为存在的规范绝对目录、前缀无非法路径段，以及所需宿主机命令（`docker`、`sqlite3`、`gzip`、`rclone`、`timeout`、`flock`、`curl`）可用。
3. **阶段 `lock`**：使用 `flock -n` 获取非阻塞排他锁（默认 `/run/ai-sota-backup.lock`），防止定时任务与人工重复触发并发执行导致资源争抢；获取失败视为失败（`lock_acquire_failed`）并走告警路径。
4. **阶段 `snapshot`（容器 `uid 1000` 边界内生成并流式交接快照）**：
   - 在 `DEPLOY_DIR` 目录以 `timeout --signal=TERM --kill-after=10s "$BACKUP_SNAPSHOT_TIMEOUT"` 执行 `docker compose exec -T app node src/tasks.js backup`，获取容器输出路径。
   - 取 stdout 最后一行去除 `\r`，严格校验正则 `^/data/backups/site-[0-9]{8}-[0-9]{6}\.db$` 并提取文件名，杜绝异常输出拼接越界路径。
   - 在同一阶段超时预算内，**继续由容器内 `uid 1000` 进程在容器沙箱边界内安全打开该快照并输出字节流到宿主机私有暂存区 `$TMP_DIR/snapshot.db`**：执行 `docker compose exec -T app node -e ... <文件名> > "$TMP_DIR/snapshot.db"`（脚本在容器内解析 `/data/backups` 真实路径、使用 `fs.constants.O_NOFOLLOW` 只读打开目标文件、校验 `fstat().isFile()` 与父目录边界一致后流式 `pipe` 到 stdout）。
   - **安全不变量**：宿主机 **不直接打开或读取 `$DEPLOY_DIR/data/backups/` 或 `$DEPLOY_DIR/data/site.db` / `-wal` / `-shm`**。即便出现路径替换，读取始终留在应用容器的权限边界，且保存前核验实际副本，也不修改 `data/` 下任何文件的属主与权限（容器内 `pruneBackups` 仍按既有策略轮转）。
5. **阶段 `verify`（私有暂存区 SQLite 完整性校验）**：
   - 校验对象严格为 `$TMP_DIR/snapshot.db`（即宿主机私有 `0700` 暂存区内**实际将被压缩上传的那一份副本**，已与容器写路径完全隔离）。
   - 先校验 `[ -s "$TMP_DIR/snapshot.db" ]` 非空，再在 `timeout --signal=TERM --kill-after=10s "$BACKUP_VERIFY_TIMEOUT"` 下执行 `sqlite3 -readonly "$TMP_DIR/snapshot.db"`：
     - 确认 `PRAGMA page_count;` 为大于 `0` 的整数（拦截 0 字节或未初始化空库，避免 `PRAGMA integrity_check` 对空库误判）；
     - 确认 `PRAGMA integrity_check;` 严格返回单行 `ok`。
   - 若同秒并发调用 `store.backup()`（`src/services/store.js:1478`）删除重建同名快照导致本次流式读取读到半截或损坏文件，本阶段必能拦截；校验失败时记录 `sqlite_empty_or_invalid` / `sqlite_integrity_failed`、发送告警并中止，**绝不压缩或上传损坏快照**。
6. **阶段 `compress`（隔离压缩与归档校验）**：
   - 生成 UTC 时间戳文件名：`ARCHIVE_NAME="ai-sota-db-$(date -u +%Y%m%d-%H%M%SZ).sqlite.gz"`。
   - 在 `timeout --signal=TERM --kill-after=10s "$BACKUP_COMPRESS_TIMEOUT"` 下将 `$TMP_DIR/snapshot.db` 流式压缩至 `$TMP_DIR/$ARCHIVE_NAME`，执行 `gzip -t "$TMP_DIR/$ARCHIVE_NAME"` 且验证非空。
7. **阶段 `upload`（单向上传，只传不删）**：
   - 通过进程环境变量配置临时匿名 S3 remote（不落磁盘配置、不写明文命令行参数），并显式指定 `--config /dev/null` 防止读取或生成默认 `rclone.conf`：
     - `RCLONE_CONFIG_OCIBACKUP_TYPE=s3`
     - `RCLONE_CONFIG_OCIBACKUP_PROVIDER=Other`
     - `RCLONE_CONFIG_OCIBACKUP_ENV_AUTH=false`
     - `RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID="$BACKUP_OCI_ACCESS_KEY"`
     - `RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY="$BACKUP_OCI_SECRET_KEY"`
     - `RCLONE_CONFIG_OCIBACKUP_REGION="$BACKUP_OCI_REGION"`
     - `RCLONE_CONFIG_OCIBACKUP_ENDPOINT="$BACKUP_OCI_ENDPOINT"`
     - `RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE=true`（OCI S3 兼容接口必需，避免虚拟主机风格导致 DNS/TLS 失败）
     - `RCLONE_CONFIG_OCIBACKUP_NO_CHECK_BUCKET=true`（避免触发 `CreateBucket` / 桶级探查，配合限定目标的 `OBJECT_INSPECT` / `OBJECT_CREATE` / `OBJECT_OVERWRITE` 最小权限策略）
   - 在 `timeout --signal=TERM --kill-after=10s "$BACKUP_UPLOAD_TIMEOUT"` 内仅调用单文件上传命令：
     `rclone --config /dev/null copyto "$TMP_DIR/$ARCHIVE_NAME" "ocibackup:${BACKUP_OCI_BUCKET}/${DEST_KEY}" --no-traverse --retries 3 --low-level-retries 5 --contimeout 15s --timeout 120s`
   - **安全不变量**：脚本中严禁出现 `rclone sync`、`delete`、`deletefile`、`purge`、`move` 等任何可能修改或删除远端已有对象的命令。
8. **成功日志**：
   - 上传成功后向 stdout 输出单行结构化运维日志（时间、归档文件名、大小字节数、目标桶及前缀，不含密钥），重置异常标记、清理暂存区并以退出码 `0` 结束，不触发 PushPlus 推送。

#### 3. 受控失败日志与 PushPlus 告警契约

任一阶段（含 `init` 与超时/信号中断）失败时进入统一失败处理器 `fail_stage <stage> <error_code> [exit_code]`：

1. **受控错误分类（禁止透传原始外部输出）**：
   - 脚本只使用预设枚举的 `stage` 与 `error_code`（如 `tmpdir_create_failed`、`tmpdir_chmod_failed`、`signal_terminated`、`missing_required_env`、`missing_dependency`、`lock_acquire_failed`、`snapshot_command_failed`、`snapshot_timeout`、`invalid_snapshot_path`、`snapshot_stream_failed`、`sqlite_empty_or_invalid`、`sqlite_integrity_failed`、`verify_timeout`、`gzip_failed`、`gzip_verify_failed`、`compress_timeout`、`rclone_upload_failed`、`upload_timeout`）及数字退出码。
   - **严禁将工具 stderr（`docker`、`sqlite3`、`rclone`、`curl`）或 HTTP 响应体（哪怕经过正则替换）直接拼接到错误摘要或 PushPlus 正文中**，从根本上避免密钥变体、签名头、URL 凭据或数据库片段通过未覆盖模式泄露。
2. **日志记录**：向 stderr 输出受控单行摘要 `[backup-remote] failed stage=<stage> code=<error_code> rc=<exit_code>`（写入 `journald`）。
3. **PushPlus 告警（`notify_pushplus`）**：
   - 若 `PUSHPLUS_TOKEN` 为空，记录提示日志后执行清理并保持原始非零退出码返回。
   - 若 `PUSHPLUS_TOKEN` 非空，构造受控纯文本消息：
     - `title`：`AI-SOTA 异地备份失败（<stage>）`（如有 `BACKUP_SITE_LABEL` 可附站点标识，截断至 100 字符内）。
     - `content`：仅包含 UTC 时间、短主机名、`stage`、`error_code`、`rc` 与排障命令提示（`sudo journalctl -u ai-sota-backup.service -n 50`）。
   - 使用纯 bash JSON 转义（无需额外部署 `jq`/`python3`）将 JSON 负载经 **stdin** 管道传给 `curl -fsS --max-time 10 -X POST -H 'Content-Type: application/json' --data-binary @- https://www.pushplus.plus/send`，**禁止使用 `-d "$payload"` 将 `PUSHPLUS_TOKEN` 暴露于命令行参数**。
   - 仅校验 HTTP 200 且响应 JSON 含 `"code":200`（不打印响应体内容）；若告警自身发送失败（网络失败、非 200 或业务码非 200），仅向 stderr 输出受控日志 `[backup-remote] alert_failed stage=<stage> code=<alert_error_code>`，**不得掩盖原备份任务的非零退出状态**。

---

### 4.4 部署集成设计（`deploy/deploy.sh` 与 `deploy/release-guard.sh`）

#### 1. `deploy/deploy.sh` 集成点与切换前时序

1. **配置解析白名单**：在顶部 `while IFS= read -r line` 的 `case "$key"` 中加入全部 8 个 `BACKUP_*` 配置项，初始化默认值（`BACKUP_REMOTE_ENABLED=false`、`BACKUP_OCI_PREFIX=db/`、`BACKUP_SCHEDULE='*-*-* 03:30:00'`；单独追踪 `BACKUP_OCI_PREFIX_SET=true/false` 以区分“未写该行默认 `db/`”与“显式留空 `BACKUP_OCI_PREFIX=` 表示桶根”）。
2. **本地校验**：在配置解析完成后立即调用 `validate_backup_config()`，失败则在连服务器前 `die`。
3. **切换前远端探测与预检（`preflight_remote_backup()`，位于 `detect_remote` 之后、`begin_owned_release` / 测试 / 构建之前）**：
   - **当 `BACKUP_REMOTE_ENABLED=true` 时**：
     - 校验远端具备 root 或免密 `SUDO`（否则立即 `die`）；
     - 校验 `BACKUP_SCHEDULE`：在宿主机执行 `systemd-analyze calendar "$BACKUP_SCHEDULE"`，不仅要求退出码为 0，还必须确认解析输出存在非空的未来 `Next elapse`（如 `Next elapse:` 非空且非 `never` / `n/a`），阻断无未来触发时间的一次性/已过期日历表达式；
     - 探测宿主机 `rclone`、`sqlite3`、`gzip`、`curl`、`flock`、GNU `timeout`：若任一工具缺失且宿主机无 `apt-get`（非 Debian/Ubuntu apt 系统），立即 Fail-Closed `die` 提示管理员预先安装后再部署。
   - **当 `BACKUP_REMOTE_ENABLED=false` 时**：
     - 执行无特权只读探测 `probe_remote_backup()`（区分 SSH/探测失败与明确 `present` / `absent`）：检查 `/etc/systemd/system/ai-sota-backup.timer`、`/etc/systemd/system/ai-sota-backup.service`、`/etc/ai-sota-backup.env` 是否存在，或 `ai-sota-backup.timer` 是否处于 `enabled` / `active`。
     - 若明确 `absent`：记录 `BACKUP_REMOTE_PRESENT=false`，该备份组件后续跳过宿主机操作且零 `sudo` 调用；
     - 若为 `present`：记录 `BACKUP_REMOTE_PRESENT=true`，并**在切换前立即校验 root 或免密 `SUDO`**（无权限即在此处 `die`，绝不进入停止讨论执行器或切换站点容器的流程）。
4. **原配置保护及切换前宿主机同步/停用时机（位于 `$DEPLOY_DIR/.env` 同步完成之后、停止 `ai-sota-discuss.service` 与切换容器之前）**：
   - 覆盖正式配置前先保护原配置。受控发布复用已有组件归档；手工发布在应用不可写的部署私有目录建立本次 `0700` 副本，记录 `.env`、Compose、Caddyfile、路由配置及原文件存在状态。可选 `site.local.json` 通过 UID 1000 读取与恢复。备份服务、timer 和备份专用凭据走 §4.4.2 的受保护配置回退路径，凭据不进入发布归档。核验副本和原镜像后才写入候选配置。
   - 由于宿主机备份配置与单位文件不依赖新应用容器，且需要引用已同步后的 `$DEPLOY_DIR/.env` 中的有效 `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL`：
     - 随 Compose 和 Caddyfile 上传 `deploy/restore-db.mjs` 到宿主机 `$DEPLOY_DIR/tools/restore-db.mjs`，无条件执行，包括异地备份关闭的首次升级。`tools/` 仅可信部署账号或 root 可写且在容器数据挂载外。用同目录私有临时文件、校验本地与远端内容摘要后原子替换，拒绝路径中的符号链接并检查普通文件和权限，将供容器只读挂载的文件设为 `0644`。有 root 写入流程时归 root，其他部署沿用受信部署账号，以保留现有授权条件。脚本缺失、权限或摘要不符均在切换前停止。
     - 初始化 `data/` 时只管理真实的顶层目录：先拒绝符号链接或非目录，新建或修正顶层的 `1000:1000 0700`，去掉现有递归 `chown -R`。已有子文件保留属主及权限；若应用无法打开既有库，切换前报错并由运维隔离修复。顶层属主修正使用不跟随链接的方式，禁止递归遍历。启用可选 `deploy/site.local.json` 时，移除现有宿主机将配置移动进应用数据目录后再执行特权 `chown/chmod` 的路径。通过 stdin 把配置交给 UID 1000 的一次性容器，在 `/data` 内独占建立 `0600` 文件并校验 JSON，以 `rename` 替换固定名称的目录项。拒绝目录目标及符号链接，失败不动原配置，不在命令行或日志记录配置内容。
     - 在 `$DEPLOY_DIR/.env` 同步完成、`remote_discussion_installed` 停服之前调用 `sync_remote_backup()`（内部按开关分派 `setup_remote_backup()` 或 `disable_remote_backup()`）。
     - 若为受控发布（`RELEASE_OWNER` 非空），在写入或停用宿主机异地备份配置前先执行 `release_db check >/dev/null || die "提交异地备份配置前维护归属已变化，停止切换"`。
     - 任一失败（依赖安装、文件写入、`daemon-reload`、timer 激活或停用失败）均在容器切换、worker 停服与 `releases` 登记之前回滚现场并中止，保证手工部署与 GitHub Actions 受控发布在失败时不会留下已切换站点但未完成收尾的破损状态。
5. **固定升级前快照并使用安全恢复分支**（手工和受控发布，备份开关关闭时同样执行）：
   - 手工部署保持原有 `src/tasks.js backup` 和 `site-*.db` 的后台列表、轮转及定时状态；同 schema 常规升级如需另留回退快照，在原 app 容器中以 UID 1000 用 `VACUUM INTO` 生成 `/data/backups/pre-deploy-<tag>-<rand>.db`，只读检查页数、完整性和 schema。该名称不匹配 `BACKUP_RE`，常规备份同秒重建或保留数为 1 均不影响回退点。受控发布保留 `begin_owned_release` 生成的早期 `release-<归属>.db` 及组件归档，供人工恢复。跨 schema 或无法预判迁移时，手工与受控发布均按下述写入冻结时点重新生成专用自动回退点。
   - 登记快照文件名、原容器不可变镜像 ID、原库 schema 和本次目标发布。新版本健康通过后保留与上一可回退版本对应的快照和镜像标签，以便上线后发现回归时恢复。现有镜像清理须跳过记录为可回退的原镜像。只有后续成功发布已登记新的可回退点、旧点退出回滚窗口且没有未完成的恢复时，才按记录清理旧快照。失败发布或状态不明时保留回退点。同步替换 `docs/deployment.md` 的「跨数据库迁移版本回滚与备份恢复」步骤，保留按发布记录选取和清理快照的说明，并移除宿主机特权覆盖命令。无论从 `deploy.sh rollback` 提示还是从 OCI 恢复进入，均使用 §4.5 同一工具和停机门槛。
   - 预计会迁移 schema 或无法确认是否迁移时，先关闭 Caddy 公网入口，停止并确认 worker 和备份任务已退出，阻止运维写操作，再让旧 app 停止并等待在途写入收口。确认没有可继续写入的 app 实例后，才以原镜像的一次性 UID 1000 容器只读打开原库，用 `VACUUM INTO` 生成并校验本次冻结快照。受控发布在快照生成前后复用现有一次性容器的 `deployment-release.mjs check` 入口，按原不可变镜像及 UID 1000 离线只读校验维护归属、部署 SHA 和代次。停机后不调用依赖运行中 app 的 `release_db check`。只有此快照可作为跨 schema 自动回退源，更早的备份保留供人工恢复。冻结快照生成或核验失败时，若可确认候选镜像未启动、原库未被替换且维护归属仍有效，则先按本次副本恢复原配置及文件存在状态，再以原镜像恢复 app。核验回环健康、Compose 与 Caddy 路由确属原域名后重开入口、恢复原先运行的组件并探测原公网域名。失败或归属不明时保留现有维护和证据，停止切换、告警并转人工。同 schema 常规部署沿用现有入口行为。候选版本与自动恢复后的旧版本均在公网入口关闭时验收。封闭验收只启动 app，使用临时 Compose 覆盖显式清空 `SMTP_HOST`、`PUSHPLUS_TOKEN`，核对实际容器的这两项为空，worker 保持停止。未配置 SMTP 会使订阅发送循环跳过，待发记录与额度不会因验收发信被消耗。先提交封闭验收结果，再移除覆盖并用原有正式配置重建已经验收的 app，核验后重开入口。提交后如重建或公网健康失败，保持或恢复维护，保留当前数据库排查，不退回可能丢失已发送状态的早期快照。受控发布原有外网健康、执行器检查、发布归属及关单门槛仍须通过，外网探测在封闭验收完成并恢复入口后执行；此时失败按维护故障收口，保留已开放后可能写入的数据库。
   - 替换 `deploy/deploy.sh` 健康检查失败后从宿主机直接覆盖数据库的分支。要求 `compose stop app` 成功，并独立核实容器已停止；若命令失败、容器仍运行或查询结果不明，在改动数据库及侧文件前停止。受控发布继续执行停服后的维护归属核验。以匹配原镜像 ID 的一次性 UID 1000 容器运行 §4.5 的工具，从容器内 `/data/backups/<已登记的快照>` 以只读 `O_NOFOLLOW` 打开、核对父目录和打开后的文件类型，然后暂存、校验并替换数据库。宿主机不以重定向或特权命令打开该快照。仅在恢复保护成功且原镜像兼容后才启动原版本并核验健康。缺快照、镜像无法确认或恢复出错时保持停机和维护，保留本次恢复目录及快照供人工处理。
6. **手工下载复用快照读取边界**：将 `cmd_backup()` 的特权路径读取移至 §4.3 的容器内读取入口。沿用现有 `src/tasks.js backup`，严格核对输出为允许的备份文件名，由应用 UID 1000 安全打开并流到运维端私有暂存文件，通过完整性校验再原子移入本地 `backups/`。保持成功输出和下载位置。容器打开失败或流中断时保留已有下载、清理本次暂存。
7. **状态查询扩展**：在 `cmd_status()` 中，仅当 `BACKUP_REMOTE_ENABLED=true` 时追加输出 `异地备份定时器：<systemctl is-active ai-sota-backup.timer>` 与 `NextElapseUSecRealtime`；`false` 时不增加多余输出。

#### 2. `BACKUP_REMOTE_ENABLED=true` 时的部署与事务化回滚（`setup_remote_backup`）

1. **检查或安装 ARM64 兼容依赖（`rclone`、`sqlite3`、`gzip`、`curl`、`flock`、GNU `timeout`）**：
   - 检测宿主机缺失的软件包并按需补充：若缺失且存在 `apt-get`，执行 `$SUDO DEBIAN_FRONTEND=noninteractive apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ...` 安装发行版官方签名 ARM64 包（`rclone`、`sqlite3`、`gzip`、`curl`、`util-linux`、`coreutils`）；不使用未经校验的远程管道安装脚本。
   - 安装后复核 `rclone version` 与 `sqlite3 --version` 可正常执行。
2. **解析有效 PushPlus 配置**：
   - 若 `deploy.env` 显式设置了 `PUSHPLUS_TOKEN`，采用之；若 `PUSHPLUS_TOKEN_CLEAR=true`，置空；若 `deploy.env` 未写该行，从服务器 `$DEPLOY_DIR/.env` 读取既有 `PUSHPLUS_TOKEN`（去掉外层单引号）。`PUSHPLUS_CHANNEL` 同理，缺失回退 `cmcc`。该配置**同时保留既有 `$DEPLOY_DIR/.env` 站点注入路径**与宿主机 `/etc/ai-sota-backup.env` 复用路径。
3. **安装前现场快照（支持中途失败自动恢复）**：
   - 在触碰宿主机目标文件前，先在宿主机 root 私有 `0700` 临时备份目录记录原状态：保存已有 `/opt/ai-sota-backup/backup-remote.sh`、`/etc/ai-sota-backup.env`、`/etc/systemd/system/ai-sota-backup.service`、`/etc/systemd/system/ai-sota-backup.timer`（标注各自此前是否存在），以及 `ai-sota-backup.timer` 原 `is-enabled` / `is-active` 状态。
4. **原子部署脚本与凭据文件**：
   - 上传 `deploy/backup-remote.sh` 经 stdin 写入宿主机 `/opt/ai-sota-backup/backup-remote.sh.tmp`，设 `root:root 0750` 后原子 `mv` 到 `/opt/ai-sota-backup/backup-remote.sh`（目录 `/opt/ai-sota-backup` 权限 `root:root 0755`）。
   - 在本机 `mktemp`（`umask 077`）生成 `/etc/ai-sota-backup.env` 内容，对每个值按 systemd `EnvironmentFile` 规范做双引号转义（转义 `\` 与 `"`，systemd 不会对 `EnvironmentFile` 做 `$VAR` 展开，因此含 `$`/`+`/`/`/`=` 的密钥均按字面传递）。
   - 经 SSH stdin 管道直接由 `$SUDO` 以 `umask 077` 写入 `/etc/ai-sota-backup.env.tmp`，`chown root:root`、`chmod 600` 后原子 `mv` 到 `/etc/ai-sota-backup.env`，并立即删除本机临时文件。**凭据全程不经过命令行参数、不落入 `$DEPLOY_DIR` 或非 root 可读路径**。
   - 核验 `stat -c '%u:%g %a' /etc/ai-sota-backup.env` 严格等于 `0:0 600`，否则进入失败回滚并 `die`。
5. **安装并启用 systemd unit 与未来触发时间核验**：
   - 写入 `/etc/systemd/system/ai-sota-backup.service`（`root:root 0644`）：
     - `Type=oneshot`、`User=root`、`Group=root`
     - `EnvironmentFile=/etc/ai-sota-backup.env`
     - `Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
     - `ExecStart=/opt/ai-sota-backup/backup-remote.sh`
     - `UMask=0077`、`TimeoutStartSec=900`、`TimeoutStopSec=30`、`PrivateTmp=true`、`NoNewPrivileges=true`、`ProtectKernelTunables=true`、`ProtectKernelModules=true`、`ProtectControlGroups=true`（不设置 `ProtectHome=true`，兼容 `DEPLOY_DIR` 位于 `/home` 的场景）
   - 写入 `/etc/systemd/system/ai-sota-backup.timer`（`root:root 0644`）：
     - `OnCalendar=<BACKUP_SCHEDULE>`
     - `RandomizedDelaySec=10m`
     - `Persistent=true`
     - `Unit=ai-sota-backup.service`
     - `[Install]` `WantedBy=timers.target`
   - 执行 `$SUDO systemctl daemon-reload`、`$SUDO systemctl enable --now ai-sota-backup.timer`，并同时核验：
     - `systemctl is-active --quiet ai-sota-backup.timer`；
     - `systemctl is-enabled --quiet ai-sota-backup.timer`；
     - `systemctl show -p NextElapseUSecRealtime --value ai-sota-backup.timer` 非空且不为 `n/a`（防止仅凭 `is-active` 放行已耗尽、永不再触发的 timer）。
6. **中途失败自动恢复**：
   - 若步骤 4–5 任一步失败，立即恢复步骤 3 备份的原文件（原不存在的文件予以删除），执行 `systemctl daemon-reload` 并按原状态恢复 `ai-sota-backup.timer` 的 `enable`/`disable` 与 `start`/`stop`，清理临时快照目录后 `die`，不留混合版本文件或半配置状态。

#### 3. `BACKUP_REMOTE_ENABLED=false` 时的行为（`disable_remote_backup`）

1. 若预检阶段 `BACKUP_REMOTE_PRESENT=false`：**立即静默返回 `0`**，零 `sudo` 调用、无任何副作用。
2. 若预检阶段 `BACKUP_REMOTE_PRESENT=true`（此时已确认具备 root / 免密 `SUDO`）：
   - 先快照现有 `/etc/ai-sota-backup.env`、unit 文件与 timer 启用/运行状态以防中途失败；
   - 执行 `$SUDO systemctl disable --now ai-sota-backup.timer`（停用 timer 调度，不影响本地 `$DEPLOY_DIR/data/backups/`），删除残留凭据文件 `/etc/ai-sota-backup.env`，并确认 `ai-sota-backup.timer` 已非 `active` 且非 `enabled`；若停用失败则回滚恢复原状态并 `die`。

#### 4. `deploy/release-guard.sh` 协同

在 `backup_release_components()` 的可选存在性归档路径数组中**仅追加非敏感异地备份组件**：`/etc/systemd/system/ai-sota-backup.service`、`/etc/systemd/system/ai-sota-backup.timer`、`/opt/ai-sota-backup`。**严禁将 `/etc/ai-sota-backup.env` 纳入 `$DEPLOY_DIR/release-backups/<owner>.tar.gz`**（避免 OCI 密钥与受控部署归档混存，或在停用清理后仍滞留于历史归档中）。若发布回退后需恢复启用异地备份，应由受保护的 `deploy/deploy.env` / CI `DEPLOY_ENV` 重新生成 `/etc/ai-sota-backup.env`。

---

### 4.5 运维与恢复文档设计（`docs/deployment.md` 与 `docs/security.md`）

1. **`docs/deployment.md` 新增「异地定时备份与恢复（OCI Object Storage）」小节**：
   - **OCI 控制台一次性配置步骤**：
     1. 在对应 Region 创建私有 Standard 存储桶（Always Free 20 GB 额度，Visibility 选 Private，Storage Tier 选 Standard），记录桶名、Tenancy Namespace 与 Region Identifier，并为该专用桶启用对象版本控制。同名覆盖会生成新版本并保留旧对象，共同计入容量；验收时核对当前和历史版本占用。[OCI 对象版本控制](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/usingversioning.htm)
     2. **配置区域生命周期服务 IAM 授权**：在租户 IAM 中为目标 Region 的 Object Storage 服务授予清理对象权限（如 `Allow service objectstorage-<region> to manage object-family in compartment <compartment>`），避免新租户因缺少服务主体授权导致生命周期规则无法代表租户删除对象与未提交分片。
     3. **为桶配置按备份前缀生效的 Lifecycle Policy**：
        - **规则 1（过期对象清理）**：Target 选 `Objects`、Prefix 严格与 `BACKUP_OCI_PREFIX` 对齐（默认 `db/`；若将 `BACKUP_OCI_PREFIX` 设为空串表示桶根，则 Prefix 留空或覆盖全部备份前缀）、Action 选 `Delete`、当前版本保留 `53` 天。到期后对象转为历史版本并写入删除标记；
        - **规则 2（历史版本清理）**：Target 选历史对象版本，按同一备份前缀过滤，转为历史版本 7 天后永久清理。未覆盖的每日备份因此约保留 60 天，最后 7 天须按版本 ID 读取。提前被覆盖的旧版本从转为历史版本起保留 7 天。容量预算计入当前版本、历史版本、同名重复上传、未提交分片和生命周期执行延迟。例如日均 200 MB 的 60 份普通备份约占 12 GB，启用前以实测压缩大小核对 20 GB 额度及余量。[OCI 对象生命周期](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/usinglifecyclepolicies.htm)
        - **规则 3（未提交分片清理）**：Target 选 `Multipart Uploads`、Prefix 与备份前缀一致（或覆盖整桶）、Action 选 `Abort`、过期天数 `1` 天，启用规则（因定时上传身份禁止授予 `OBJECT_DELETE`，大文件分片上传中断后无法自行中止分片，必须依赖此规则避免持续占用免费额度）。
     4. **配置最小权限上传 IAM 策略与 Customer Secret Key**：
        - 为专用定时备份用户所属组授予限定到目标桶及前缀的最小上传权限：`OBJECT_INSPECT`、`OBJECT_CREATE`、`OBJECT_OVERWRITE`（`rclone 1.60.1` 在单文件 `copyto` 前会探测目标对象、S3 后端上传后默认会执行 `HeadObject`，即使配置 `NO_CHECK_BUCKET=true` 仍需 `OBJECT_INSPECT`。OCI 分片创建、上传和提交同时要求创建与覆盖权限）；**禁止授予 `OBJECT_DELETE`、`OBJECT_VERSION_DELETE` 与 `OBJECT_READ`**，确保主机凭据泄露或脚本异常时既无法删除历史备份也无法回读已有数据。[OCI API 权限表](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/objectstoragepolicyreference.htm)
        - 在该用户详情 → Customer Secret Keys 生成一对 Access Key / Secret Key（Secret Key 仅展示一次）。
        - 提示维护者另行准备具备 `OBJECT_READ` 的**独立运维身份**（或 OCI 控制台管理员账号）用于灾难恢复时下载备份，避免日常上传密钥拥有读权限。
   - **`deploy/deploy.env` 填写与启用**：给出完整示例段与各字段说明；提示使用 GitHub Actions 部署时同步更新 `DEPLOY_ENV` Secret；列出手工验证与排障命令（`sudo systemctl start ai-sota-backup.service`、`sudo journalctl -u ai-sota-backup.service -n 50`、`systemctl list-timers ai-sota-backup.timer`）。
   - **安全恢复步骤**（整体替换现有跨迁移恢复步骤，使用本机回环验收）：
     1. 使用独立读取身份下载，在宿主机私有目录（位于 `data/` 外）解压。确认 SQLite 完整，并从库中只读查询 `schema_version`。在目标镜像的内存库中读取其支持的 schema 上限，拒绝不兼容或无法确认的组合。
     2. 保持维护，停止 worker、异地备份 timer/service，确认没有其他发布或恢复操作。以独立于数据库的方式封闭公网入口：本站由 Compose 的 `caddy` 提供公网访问，停止并确认该服务已停，确认公网请求无法到达 app。站点仅保留宿主机回环 `127.0.0.1:3080`；保持 Caddy 停止直到提交验收结果。用 `docker inspect --type container --format '{{.Image}}' ai-report-site` 取得原容器的不可变镜像 ID，已停止的容器同样取 `.Image`。仅当原容器确实不存在时，从可信发布记录取得对应镜像 ID 并核验与原库兼容；不从当前 `latest` 推断。记录原镜像和目标镜像 ID，执行 `docker compose stop app` 并确认已停止。停服或状态查询失败即中止。保留原 `latest`，直到目标镜像和恢复库通过核验。
     3. 将拟新增的 `deploy/restore-db.mjs` 安装在应用不可写、运维可核验的位置。一次性容器显式使用不可变镜像 ID、UID/GID 1000、禁网、只读根、无 Linux capabilities、禁止提权，仅挂载 `/data` 与只读脚本。记录唯一 `RECOVERY_NAME` 和本次确切保护目录 `/data/$RECOVERY_NAME`，例如 `pre-restore-<uuid>`。工具代码从只读文件加载，stdin 只传 SQLite 字节：

        ```bash
        run_restore_tool() {
          local image_id="$1"
          shift
          docker run --rm -i --network none --user 1000:1000 --read-only \
            --cap-drop ALL --security-opt no-new-privileges \
            --mount "type=bind,src=$DEPLOY_DIR/data,dst=/data" \
            --mount "type=bind,src=$RESTORE_TOOL,dst=/run/restore-db.mjs,readonly" \
            --entrypoint node "$image_id" /run/restore-db.mjs "$@"
        }

        run_restore_tool "$TARGET_IMAGE_ID" apply "$RECOVERY_NAME" < "$VERIFIED_BACKUP"
        ```

        - `apply` 在 `/data` 用 `O_CREAT | O_EXCL | O_NOFOLLOW` 独占建立 `0600` 暂存文件，流式写入 stdin，落盘后检查页数、完整性及 schema。自动回滚从登记的固定快照读取，复用同一暂存校验。
        - 首次改动原文件前，独占建立本次 `0700` 保护目录，安全打开并完整复制原 `site.db` 和存在的 `site.db-wal`、`site.db-shm`，拒绝链接和非普通文件，清单记录原来不存在的侧文件。副本、清单与目录同步落盘后才标记准备就绪。准备失败时原库不变。之后才移除原侧文件并将已验证暂存库原子重命名为 `site.db`。
        - 从首次改动原文件起，任一操作出错或中断均保持停机，使用本次确切目录确认状态并回退。回退将原文件逐个暂存后原子替换，恢复原先不存在的侧文件状态。副本保留至核验结束，允许停机重试。禁止按通配符选取恢复目录，宿主机 root 不直接操作应用可写目录内的数据库文件。
     4. 用目标镜像在停机态执行 `node src/tasks.js briefings-recover`。沿用上述禁网、UID 1000、只读根和不可变镜像运行方式，传入 DATA_DIR=/data 与当前站点 PUBLIC_URL，命令为镜像工作目录内的 node src/tasks.js briefings-recover。确认退出码为 0 且输出“恢复保护已完成”后，将 `latest` 指向目标镜像，只启动 app（`docker compose up -d --no-deps app`），公网入口继续关闭。通过本机回环检查健康、恢复结果和所需执行组件。验收或登记失败时，先确认应用已停止，再按本次确切目录恢复原库和原镜像：

        ```bash
        run_restore_tool "$ORIG_IMAGE_ID" rollback "$RECOVERY_NAME" </dev/null &&
          docker tag "$ORIG_IMAGE_ID" ai-report-site:latest
        ```

        原库、原镜像和应用文件须来自同一可信发布，确认回退和标签核验成功后方可启动。灾难恢复到空主机时，先确认新数据目录原本无库和侧文件，并记录为空；失败后清除本次未验收的数据、保持停机。若本应存在原库但证据无法确认，先排查，不按空主机处理。任一步未通过即保持停机和维护。封闭验收通过后，若恢复切换了版本，在现有 `$DEPLOY_DIR/releases` 追加实际运行镜像对应的有效发布标签，并核对标签解析到该镜像 ID。失败回退保留原发布记录。封闭恢复同样使用上述禁发信配置；完成登记后恢复正常 app 配置，再恢复 Caddy，检查公网健康，再按既有流程恢复 worker、备份任务与解除维护。公网入口恢复后若异常，先重新封闭入口再排查，禁止直接用旧库覆盖已经接收写入的数据库。完成核验后在 UID 1000 内清理本次保护目录。
2. **`docs/security.md` §3 补充**：在敏感信息与凭据存放表中新增 `OCI 异地备份凭据（BACKUP_OCI_ACCESS_KEY / BACKUP_OCI_SECRET_KEY）`，标明仅存于本机 `deploy/deploy.env`（不入库）及宿主机 `/etc/ai-sota-backup.env`（`root:root 0600`，不进容器、不进入 `$DEPLOY_DIR/release-backups/` 归档，对 `aidg`/`aidg-worker`/`ai-sota-seat` 不可读）；同时说明 `PUSHPLUS_TOKEN` 沿用既有 `$DEPLOY_DIR/.env` 站点路径，宿主机备份告警复用同一有效令牌。

---

## 5. 测试与验收

### 5.1 验收标准与测试映射矩阵

| Issue 验收标准 | 自动化测试 / 门禁 | 实机手工核验 |
|---|---|---|
| `BACKUP_REMOTE_ENABLED=false` 时保留原发布入口，无异地备份依赖安装或定时任务启用 | `test/deploy.test.js`：默认/关闭配置无需 `BACKUP_OCI_*`；普通升级保留 `site-*.db` 和原有本地留存行为，固定回退点单独登记；未配置异地备份时，其组件不新增 `sudo`/`apt`/`systemctl` 调用；远端已有 timer 时在切换前做 sudo 预检并在切换前 `disable --now` | 以 `BACKUP_REMOTE_ENABLED=false` 部署一次，确认未安装 `rclone`、未创建/启用 `ai-sota-backup.timer` |
| `BACKUP_REMOTE_ENABLED=true` 缺必填项部署 Fail-Closed；凭据文件权限 `0600`（`root:root`）；`systemd timer` active | `test/deploy.test.js`：逐项缺失 5 个必填键及非法格式均在连接 SSH 前退出 1；模拟预检校验无 sudo、无效/已耗尽日历表达式、非 apt 缺依赖均在切换前失败；模拟安装中途失败自动恢复原文件与 timer 状态；验证 env 经 stdin 写入 `0:0 600`、校验证 `NextElapseUSecRealtime`；验证 `release-guard.sh` 不归档 `/etc/ai-sota-backup.env` | 故意缺失任一必填项执行 `./deploy/deploy.sh` 确认连机前报错；完整配置部署后核查 `stat -c '%U:%G %a' /etc/ai-sota-backup.env`、`aidg`/`aidg-worker`/容器内/归档包均无凭据、`systemctl is-active ai-sota-backup.timer` 与 `NextElapseUSecRealtime` 有效 |
| 备份脚本覆盖在线快照调用、`trap` 临时文件清理、只传不删、凭据不出现在命令行/告警中、失败触发 PushPlus 告警 | `test/backup-remote.test.js`（拟新增，使用临时 PATH 假 `docker`/`rclone`/`curl` 桩与基于内置 `node:sqlite` 的 `sqlite3` 命令桩，可实际读取并校验 SQLite 文件；`flock`、GNU `timeout` 同样使用测试命令桩）：覆盖容器边界内流式读取（防目录重定向/文件替换）、同秒覆盖损坏拦截、`init` 阶段与超时/`SIGTERM` 告警、受控错误码不泄露 stderr/响应体（详见 §5.2） | 模拟失败（如临时无效桶名或断网环境）确认 PushPlus 收到仅含阶段与受控错误码的告警，且 `journalctl` 无密钥与原始响应泄露 |
| 实机触发 `systemctl start ai-sota-backup.service`，OCI 桶收到 `.sqlite.gz`，下载解压后 `PRAGMA integrity_check` 返回 `ok` | `test/backup-remote.test.js` 验证生成 `.sqlite.gz` 解压后与源 SQLite 字节完全一致且 `verify` 阶段拦截截断/空库 | 见 §5.3 实机验收步骤（门禁前移至首次包含 #153 代码的受控发布：实机验收证据齐备前须使用 `skip_issue_close=true` 或限定 `issue_numbers`，实机完成上传并用真实 `sqlite3` CLI 核验后方可人工关闭 #153） |
| 合规与防泄露门禁 | `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全绿 | 确认 `deploy/deploy.env` 未被跟踪 |

### 5.2 自动化测试设计明细

1. **新增 `test/backup-remote.test.js`**（通过 `node --test test/*.test.js` 自动运行，全程离线，不触网不碰真实 Docker，且不依赖部署端预装 `sqlite3`、`flock` 或 GNU `timeout`）：
   - **测试依赖边界与 `sqlite3` 命令桩**：由于 `cmd_deploy()` 在部署端运行 `npm test` 早于远端依赖安装（且 `BACKUP_REMOTE_ENABLED=false` 时也走该路径），测试临时 `PATH` 中沿用项目已有内置 `node:sqlite`（`DatabaseSync(file, { readOnly: true })`）编写可实际读取 SQLite 文件并执行 `PRAGMA page_count;` 与 `PRAGMA integrity_check;` 的 `sqlite3` 命令桩（真实拦截截断/损坏/0 字节库，同时支持注入 stderr 噪声以验证日志脱敏）；测试 `PATH` 同时提供可注入忙锁、透传子命令及注入超时退出码的 `flock`、`timeout` 桩。真实 CLI 语义留到 Linux 集成和 ARM64 实机验收。
   - **正常全链路与容器边界流式交接**：桩 `docker` 支持 `compose exec -T app node src/tasks.js backup`（生成真实 `openDb` 创建的 SQLite 文件到 `$DEPLOY_DIR/data/backups/site-YYYYMMDD-HHMMSS.db` 并打印 `/data/backups/...`）与容器内流式读取调用（仅读取该快照并写入 stdout）；桩 `rclone` 记录 `argv`、`env` 并将源文件拷贝到模拟桶目录。断言：
     - 宿主机流程不直接打开 `$DEPLOY_DIR/data/backups/` 下文件，字节流经容器边界落入 `0700` `TMP_DIR`；
     - 上传文件名符合 `^ai-sota-db-\d{8}-\d{6}Z\.sqlite\.gz$`，解压后与源库字节一致且通过 `PRAGMA integrity_check`；
     - `rclone` 参数严格包含 `--config /dev/null` 与 `copyto`，绝不包含 `sync`/`delete`/`purge`/`move` 与任何密钥；
     - `rclone` 环境中包含 `RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID`、`RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY`、`RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE=true`、`RCLONE_CONFIG_OCIBACKUP_NO_CHECK_BUCKET=true`；
     - 临时目录权限曾为 `0700`，退出后完全清理（零残留）；成功时不调用 `curl`。
   - **跨边界目录重定向与文件替换防御**：
     - 构造宿主机敏感桩文件，将 `$DEPLOY_DIR/data/backups` 替换为指向宿主机敏感目录的符号链接，或模拟两次操作之间把目标快照路径替换为指向宿主机敏感文件的符号链接；断言容器边界模拟拒绝越界/符号链接目标、脚本报错退出并告警，**宿主机敏感文件内容绝不被读取或上传到模拟桶**。
   - **同秒重建并发竞争拦截（`verify` 阶段）**：
     - 模拟 `store.backup()` 同秒重建导致流式拿到的暂存 SQLite 为截断损坏字节或 0 字节空文件；断言 `verify` 阶段（`sqlite3 -readonly` 校验 `page_count > 0` 与 `PRAGMA integrity_check`）失败并发送 `stage=verify` 告警，**绝不调用 `gzip` 或 `rclone` 上传损坏备份**。
   - **早期初始化失败、分阶段超时与信号中断**：
     - 注入 `mktemp` / `chmod` 失败（`stage=init`）：断言触发清理与 PushPlus 告警并返回非零；
     - 注入短超时（如 `BACKUP_UPLOAD_TIMEOUT=1` 配 `sleep` 桩）及向运行中脚本发送 `SIGTERM`：断言分别上报 `upload_timeout` / `signal_terminated` 告警、`TMP_DIR` 清理干净、退出非零。
   - **受控错误码与告警自身失败处理**：
     - 在 `docker`、`sqlite3`、`rclone`、`curl` 桩 stderr 与 HTTP 响应体故意输出假密钥、AccessKey、Token、URL 凭据与自定义噪声标记（如 `SENSITIVE_NOISE_MARKER`）；断言脚本 stderr 与 PushPlus 请求体仅含受控 `stage` / `error_code` / `rc`，**绝不含上述外部 stderr 或响应体原文**；
     - `curl` 收到 `POST` 到 PushPlus 地址，JSON 负载通过 **stdin** 传入且 `argv` 不包含 `PUSHPLUS_TOKEN`；
     - `PUSHPLUS_TOKEN` 为空时不调用 `curl` 且仍返回非零；`curl` 自身失败或返回非 200 时仅输出受控 `alert_failed` 日志并保留原非零退出码。
   - **并发锁与前缀规范化**：预先持有锁时立即在 `lock` 阶段失败；`BACKUP_OCI_PREFIX=db`、`db/`、显式空值 `""` 均生成无双斜杠远端键。
2. **扩展 `test/deploy.test.js`**：
   - **本地校验**：`BACKUP_REMOTE_ENABLED=false` 无 `BACKUP_OCI_*` 通过本地校验；`true` 逐一缺失 5 必填项或格式/调度非法在连 SSH 前退出 1（无 `TEST_SSH_REACHED`）。
   - **切换前远端预检与时序保护**：
     - `BACKUP_REMOTE_ENABLED=true` 且无免密 sudo、无效 `BACKUP_SCHEDULE`、已耗尽无未来触发时间（`systemd-analyze calendar` 无 `Next elapse`）或非 apt 缺依赖时，均在切换容器与停用 worker 之前 `die`；
     - `BACKUP_REMOTE_ENABLED=false` 且远端已有 timer 但部署账号无免密 sudo 时，在切换容器与停用 worker 之前 `die`；远端无 timer 时备份组件零 sudo 调用。
   - **安装中途失败回滚、手工部署回退快照防轮转与受控发布归档隔离**：
     - 模拟 `daemon-reload`、`systemctl enable --now` 或 `NextElapseUSecRealtime` 缺失/为 `n/a` 失败，验证恢复原有脚本/unit/env 及原 timer 状态；
     - **定时任务介入后新版本健康检查失败回滚**：模拟手工部署调用 `create_manual_pre_deploy_backup()` 生成固定回退快照 `pre-deploy-*.db` 后，定时任务调用 `store.backup()`（同秒写入以及下一秒在本地保留数=`1` 下触发 `pruneBackups()`），随后新版本发生跨 schema 迁移且 `wait_healthy` 失败；断言 `pre-deploy-*.db` 未被覆盖或轮转、自动回滚成功恢复原库并切回 `$prev`，且本次健康成功后仍保留上一版本回退点，后续成功发布建立新回退点后才按记录清理退出回滚窗口的旧快照；
     - 模拟停服失败、状态不明或容器仍运行，断言主库与 WAL/SHM 均未更改。用真实 SQLite 文件核对独立脚本入口和 stdin 数据流，对照停止容器的镜像 ID 与已改变的 `latest`，注入清理侧文件后中断、恢复保护失败及回退再中断，验证同一保护目录可续做、数据库与镜像成对恢复。
     - 默认关闭异地备份的首次部署也必须在切换前安装并核验恢复工具。模拟工具缺失或摘要不符、手工下载遇到无效路径/半截流、`data/` 子项为符号链接；断言无宿主机特权快照读取、已有下载不损坏、宿主机链接目标属主不变。
     - 在早期快照之后、关闭入口之前写入一条 SQLite 记录。执行冻结快照、候选迁移失败和自动回退，核对该记录仍在；快照刷新失败时不切换。启用可选配置并模拟目标为链接或目录，断言链接指向的内容、属主和权限均未修改。
     - 验证停机归属与通知边界：原 app 停止后，核对归属走原镜像一次性容器；快照失败时验明原镜像、原库、维护归属并恢复原服务，否则保持维护。另测手工发布变更域名及 `PUBLIC_URL` 后冻结快照失败，核实原数据库、原镜像、原配置与原域名均恢复；候选有待发送订阅且跨过发信周期后验收失败，确认没有 SMTP 或 PushPlus 外发，旧发件状态和额度仍可从冻结快照恢复。
     - 模拟候选 app 可访问但封闭验收失败，确认公网业务写入始终不可达。恢复至旧镜像后验证 `releases` 尾项与实际运行镜像一致、下次 `deploy.sh rollback` 读取正确版本；失败时原记录不变。
     - 模拟 `setup_remote_backup()` 与 `disable_remote_backup()` 在切换前按顺序执行，并在受控发布提交宿主机配置前核验 `release_db check`；
     - 验证 `render_backup_env()` 对特殊字符的转义及 `0:0 600` 落盘，验证 `$DEPLOY_DIR/.env` 既有 `PUSHPLUS_TOKEN` 同步路径保留不变；
     - 验证 `release-guard.sh` 的 `backup_release_components()` 归档非敏感备份脚本/unit，且**归档清单绝对不包含 `/etc/ai-sota-backup.env`**。

### 5.3 实机手工验收步骤（部署到 ARM64 服务器后）

> **关单门禁约束**：`.github/workflows/deploy.yml:174` 在受控发布成功后若未限制关单，会直接进入 `verify-issues` 作业并由 `verify-deploy-issues.mjs` 从部署提交范围自动发现并关闭 #153（即使先按默认 `BACKUP_REMOTE_ENABLED=false` 走受控发布验证基线也会触发自动关单，而此时尚未发生真实 OCI 上传）。因此将关单门禁前移至**首次包含 #153 代码的受控发布**：在 ARM64 实机验收证据齐备前，所有包含 #153 的受控发布工作流必须设置 `skip_issue_close=true`（或通过 `issue_numbers` 明确限定为其他 Issue）。仅当以下第 3、4 步全部通过后，再凭本次上传及真实 `sqlite3` CLI 下载完整性核验结果人工关闭 #153。

1. **基线回归**：保持 `BACKUP_REMOTE_ENABLED=false` 执行 `./deploy/deploy.sh`（若走受控发布工作流，必须设置 `skip_issue_close=true` 或通过 `issue_numbers` 排除 #153），确认站点健康且未安装 `rclone` / 未启用 `ai-sota-backup.timer`。
2. **Fail-Closed 检查**：临时启用 `BACKUP_REMOTE_ENABLED=true` 但留空 `BACKUP_OCI_SECRET_KEY`，执行 `./deploy/deploy.sh`，确认本机报错退出且未连服务器。
3. **OCI 策略准备、正式启用与隔离核验**：
   - 按 `docs/deployment.md` 完成区域生命周期服务 IAM 授权、53 天当前、7 天历史及 1 天 Multipart Uploads 中止规则，以及仅授予 `OBJECT_INSPECT` / `OBJECT_CREATE` / `OBJECT_OVERWRITE`（禁 `OBJECT_DELETE`、`OBJECT_VERSION_DELETE` 与 `OBJECT_READ`）的上传专用身份。
   - 补齐真实 OCI 配置并以 `skip_issue_close=true`（或 `issue_numbers` 限定为其他 Issue）部署后登录服务器核查：
     - `sudo stat -c '%U:%G %a' /etc/ai-sota-backup.env` 输出 `root:root 600`；
     - `sudo -u aidg cat /etc/ai-sota-backup.env` 与 `sudo -u aidg-worker cat /etc/ai-sota-backup.env` 均返回 `Permission denied`；
     - `docker compose exec -T app test -e /etc/ai-sota-backup.env` 返回非零（未进容器），且 `$DEPLOY_DIR/release-backups/*.tar.gz` 内不含 `etc/ai-sota-backup.env`；
     - `systemctl is-active ai-sota-backup.timer` 返回 `active`、`is-enabled` 返回 `enabled`，且 `systemctl show -p NextElapseUSecRealtime --value ai-sota-backup.timer` 非空有效。
4. **手动触发与真实 CLI 完整性验证（关闭 #153 的必需前置条件）**：
   - 使用文档配置的最小权限上传身份执行 `sudo systemctl start ai-sota-backup.service` 并确认退出码为 0，`sudo journalctl -u ai-sota-backup.service -n 20 --no-pager` 无敏感信息。
   - 在 OCI 控制台确认目标桶 `db/`（与 `BACKUP_OCI_PREFIX` 一致）下收到本次 `ai-sota-db-YYYYMMDD-HHMMSSZ.sqlite.gz`。
   - 使用独立运维身份下载该文件到临时目录。用同一测试对象做一次不同内容的同名覆盖，记录两个版本 ID，按原版本 ID 取回首版并对照原摘要。确认上传身份无法删除任何版本。随后将正式验收对象下载、解压，使用 ARM64 实机真实 `sqlite3` CLI 核验：`gunzip -k ai-sota-db-*.sqlite.gz && sqlite3 -readonly ai-sota-db-*.sqlite "PRAGMA integrity_check;"`，确认输出严格为 `ok` 后再凭该结果人工关闭 #153。
5. **恢复演练**：在一次性实例及兼容镜像上，按 §4.5 将本次备份经 stdin 恢复，核对实际数据、恢复保护结果与成对回退。演练使用独立目录。
6. **关闭回退验证（可选演练）**：将 `BACKUP_REMOTE_ENABLED` 改回 `false` 重新部署，确认 `systemctl is-active ai-sota-backup.timer` 与 `is-enabled` 均为停用状态、`/etc/ai-sota-backup.env` 已移除，且 `$DEPLOY_DIR/data/backups/` 本地备份完好。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 风险 / 失败模式 | 影响 | 缓解与处理 |
|---|---|---|
| 容器可写 `data/backups` 目录重定向或检查后文件替换 | 宿主机 `root` 若直接打开宿主机路径可能读取宿主机敏感文件 | 宿主机从不直接打开 `$DEPLOY_DIR/data/backups/`，快照读取完全限定在容器 `uid 1000` 只读沙箱边界内并经 stdout 流式写入宿主机 `0700` 暂存区 |
| 手工部署回退窗口与定时任务调用 `store.backup()` 竞争或保留数=`1` 轮转删除 `pre_backup` | 同秒重建或后一秒轮转清除回退快照，导致新版本跨 schema 迁移且健康检查失败时失去回退点 | 手工部署切换前通过 `create_manual_pre_deploy_backup()` 在容器 `uid 1000` 边界内生成非 `site-*.db` 命名的 `pre-deploy-<tag>-<rand>.db`（不受 `BACKUP_RE` 覆盖或轮转），按上一可回退版本保留并登记对应镜像 |
| 恢复时宿主机 `root` 向 `data/` 写入遭遇符号链接覆盖宿主机文件，或 `briefings-recover` 失败回退原库后与已切旧镜像 schema 不兼容（`src/db.js:469`） | 恶意或遗留符号链接可诱导 `root` 覆盖宿主机文件；仅回退原库而未恢复原镜像引用会导致旧镜像拒绝新 schema 原库 | 恢复前先记录不可变 `ORIG_IMAGE_ID`；`data/` 内全部暂存（`O_CREAT \| O_EXCL \| O_NOFOLLOW`）、校验、替换与回退均在 `uid 1000` 容器边界执行；失败保持停机并成对恢复原库与 `$ORIG_IMAGE_ID` |
| 应用 `backupIfDue` 或部署备份与远程备份同秒调用 `store.backup()` | `src/services/store.js:1478` 删除并重建同名文件可能导致读取到半截库文件 | 宿主机对暂存区待压缩文件执行 `sqlite3 -readonly`（`page_count > 0` + `PRAGMA integrity_check`），失败则告警中止、绝不上传 |
| 部署端缺少 `sqlite3`、`flock` 或 GNU `timeout` 导致默认测试失败 | `cmd_deploy()` 在部署端运行 `npm test` 早于远端安装（关闭功能也会执行），缺 CLI 会中断部署 | `test/backup-remote.test.js` 沿用项目内置 `node:sqlite` 提供可实际读取 SQLite 文件的 `sqlite3` 命令桩；锁和超时使用测试命令桩；真实 Linux 工具核验保留在集成及 ARM64 实机验收 |
| OCI S3 兼容端点路径风格或上传权限不兼容 | `rclone 1.60.1 copyto` 上传前后 `HeadObject` 报 403 / DNS / TLS 错误 | 强制设置 `FORCE_PATH_STYLE=true` 与 `NO_CHECK_BUCKET=true`，文档明确授予限定目标范围的 `OBJECT_INSPECT` + `OBJECT_CREATE` + `OBJECT_OVERWRITE` 并继续禁止 `OBJECT_DELETE`、`OBJECT_VERSION_DELETE` |
| 新租户缺生命周期服务授权或分片上传中断残留 | 60 天对象规则无法生效或未提交分片持续占用 20 GB 免费额度 | 文档明确要求配置区域 `objectstorage-<region>` 生命周期服务授权，并为启用版本控制的桶配置 53 天当前、7 天历史及 1 天 Multipart Uploads 中止规则，且与 `BACKUP_OCI_PREFIX` 对齐 |
| 切换站点后因无 sudo、调度无效或安装失败中止部署 | 停止 worker、切换容器后中断导致 `releases` 未登记与执行器破损 | 远端探测、sudo 检查、调度未来触发时间预检均在切换前执行；宿主机安装/停用移至容器切换前并支持中途失败恢复原文件与 timer 状态 |
| 任务早期初始化失败、`SIGTERM` 或阶段超时 | `trap EXIT` 缺失早期清理或被 systemd 硬杀导致无告警与临时文件残留 | `mktemp`/`chmod` 前即注册 `EXIT`/`TERM`/`INT` 清理与告警钩子，各阶段 `timeout` 合计小于 `TimeoutStartSec=900` 预留告警时间；日志与推送仅用受控错误码 |
| 凭据或数据库内容通过错误日志/告警/归档泄露 | 安全边界受损 | OCI 凭据仅存 `0600` 文件 + env/stdin，不进容器、不入 `release-backups`；告警仅输出受控 `stage` 与 `error_code` |
| `BACKUP_REMOTE_ENABLED=false` 误触无 sudo 的旧部署环境 | 破坏既有部署兼容 | 先做无特权只读探测，未检测到 timer/unit/env 时直接静默返回，零 `sudo` 调用 |

### 6.2 回滚边界

本改动不触碰业务代码和数据库 schema，回滚完全可逆，但须注意宿主机 `systemd` 定时器与脚本的清理顺序：

- **仅停用异地备份（无需回滚站点版本）**：在 `deploy/deploy.env` 将 `BACKUP_REMOTE_ENABLED=false` 后执行 `./deploy/deploy.sh`，部署脚本会在切换前自动执行 `systemctl disable --now ai-sota-backup.timer` 并清除 `/etc/ai-sota-backup.env`，本地备份与站点服务不受影响。
- **紧急宿主机手工停用与清理**：`sudo systemctl disable --now ai-sota-backup.timer && sudo rm -f /etc/ai-sota-backup.env`。
- **代码回退（`git revert` 时的强制顺序）**：由于 `git revert` 会移除 `deploy/deploy.sh` 中的 `disable_remote_backup()`，若服务器上曾启用异地备份，**必须先停用并清理宿主机定时任务后再回退代码**：
  1. 推荐先用 `BACKUP_REMOTE_ENABLED=false` 部署一版让旧逻辑自动停用，或直接在服务器手工执行：`sudo systemctl disable --now ai-sota-backup.timer && sudo rm -f /etc/ai-sota-backup.env /etc/systemd/system/ai-sota-backup.service /etc/systemd/system/ai-sota-backup.timer && sudo rm -rf /opt/ai-sota-backup && sudo systemctl daemon-reload`；
  2. 确认无残留定时器后再 `git revert` 对应代码提交并重新部署，无数据库迁移回滚负担。

### 6.3 需维护者确认的假设与决策点

1. **停用时清理凭据文件**：当 `BACKUP_REMOTE_ENABLED` 从 `true` 切回 `false` 重新部署时，除停用并禁用 `ai-sota-backup.timer` 外，方案拟一并删除 `/etc/ai-sota-backup.env` 以缩小宿主机凭据暴露面（重新启用时会由 `deploy.env` 重新生成）。若希望保留旧凭据文件，可在实施前说明。
2. **PushPlus 渠道来源**：宿主机备份脚本复用 `deploy/deploy.env` / 服务器 `$DEPLOY_DIR/.env` 中的 `PUSHPLUS_TOKEN` 与 `PUSHPLUS_CHANNEL`（默认 `cmcc`），不读取 SQLite 中后台“设置 → 通知设置”的渠道覆盖值，以确保数据库或应用容器异常时仍能可靠告警且不耦合业务库结构。
3. **`rclone` 安装来源**：方案优先复用宿主机已有 `rclone`，缺失时在 Debian/Ubuntu ARM64 上通过官方 `apt-get install -y rclone` 安装，非 apt 系统 Fail-Closed 提示手工安装（避免引入未经校验的第三方远程安装脚本）。

---

## 7. 实施顺序

按以下小步顺序实施并验证（每步职责单一，便于代码评审）：

1. **步骤 1（配置模板与校验）**：更新 `deploy/deploy.env.example` 新增异地备份配置段；在 `deploy/deploy.sh` 中接入 `BACKUP_*` 白名单解析与 `validate_backup_config()` 本地 Fail-Closed 校验，并在 `test/deploy.test.js` 补充配置校验测试。
2. **步骤 2（备份脚本与单测）**：新增 `deploy/backup-remote.sh`（早期初始化 `EXIT`/`TERM`/`INT` 钩子、容器 `uid 1000` 边界内流式读取、私有暂存区 `sqlite3 -readonly` 完整性校验、`gzip` 压缩、`rclone copyto` 环境变量凭据单向上传、分阶段超时控制、`flock` 锁、受控错误码与 stdin PushPlus 告警），并编写完整的 `test/backup-remote.test.js`（使用基于内置 `node:sqlite` 的 `sqlite3` 命令桩，以及 `flock` 和 `timeout` 桩）。
3. **步骤 3（部署与受控发布集成）**：在 `deploy/deploy.sh` 实现 `probe_remote_backup()`、`preflight_remote_backup()`、`render_backup_env()`、`render_backup_service()`、`render_backup_timer()`、`sync_remote_backup()`、`disable_remote_backup()` 与 `create_manual_pre_deploy_backup()`，以“切换前预检 + 切换前事务化落盘（含失败自动恢复）+ 固定非轮转回退快照”方式接入 `cmd_deploy()` 与 `cmd_status()`；实现 §4.5 的 `deploy/restore-db.mjs` 并复用于自动回退和运维恢复；同步更新 `deploy/release-guard.sh` 的 `backup_release_components()`（仅归档非敏感备份组件，严禁包含 `/etc/ai-sota-backup.env`）；在 `test/deploy.test.js` 补全预检/安装/回滚/停用、定时任务介入回滚与归档隔离测试。
4. **步骤 4（文档与版本同步）**：更新 `docs/deployment.md`（OCI 区域生命周期授权、版本控制与生命周期规则、`OBJECT_INSPECT`/`OBJECT_CREATE`/`OBJECT_OVERWRITE` 策略、配置说明、运维读身份下载、记录 `ORIG_IMAGE_ID` 后在应用 `uid 1000` 边界内独占暂存原子恢复及失败成对回退步骤）与 `docs/security.md`（§3 凭据清单）；按 minor 规范同步版本号 `1.54.0` → `1.55.0`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 及变更文档头部）。
5. **步骤 5（全量自检、受控发布关单门禁与实机验收）**：依次运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 确认全绿；**首次包含 #153 代码的受控发布**（含默认 `false` 基线验证）及实机验收证据齐备前的所有受控发布均使用 `skip_issue_close=true`（或 `issue_numbers` 限定为其他 Issue），待在目标 ARM64 服务器完成 §5.3 的最小权限上传、对象到桶、下载解压并用真实 `sqlite3` CLI 核验 `PRAGMA integrity_check` 返回 `ok` 与隔离核验后，再人工关闭 #153。

## 更新历史

| 方案修订 | 日期 | 概要 |
|---|---|---|
| v0.8 | 2026-12-04 | 明确切换失败时恢复旧配置，按 OCI 版本生命周期计算约 60 天留存与容量。 |
| v0.7 | 2026-12-04 | 补齐停机归属核验、切换前失败恢复、封闭验收期间的通知开关及 OCI 版本保护。 |
| v0.6 | 2026-12-04 | 将跨 schema 自动回退点冻结在最后一次写入之后，补齐可选站点配置的非特权落盘。 |
| v0.5 | 2026-12-04 | 补充恢复验收期间的公网入口隔离、发布登记与旧恢复文档迁移，保留常规本地升级备份。落实首次部署时的恢复工具安装、手工备份流式读取与顶层目录初始化。 |
| v0.4 | 2026-12-04 | 明确 SQLite 流式恢复入口、停机校验、原库与镜像成对回退、快照保留及跨平台测试依赖。 |
