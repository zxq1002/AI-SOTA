# 部署与运维

> 版本 v1.94.1 · 更新日期 2026-12-30 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)
> 文档修订日期：2026-12-30；上行为项目版本日期。

在 ARM64 Linux 服务器上用 Docker Compose 部署站点，以及日常运维、证书、环境变量与 GitHub Actions 部署。讨论执行器的部署与启用见 [议题申请与讨论执行器](discussion-worker.md)。

## 1. 前提

- 本机：Docker（含 buildx），可免密 SSH 登录服务器。Apple Silicon Mac 构建 arm64 镜像无需模拟。
- 服务器：ARM64 Linux（在 Ubuntu 24.04 上验证过），root 或免密 sudo 用户；没有 Docker 时可由脚本自动安装。
- 域名：DNS A/AAAA 记录已指向服务器，安全组放行 80、443（TCP）与 443（UDP，HTTP/3，可选）。

## 2. 首次部署

```bash
cp deploy/deploy.env.example deploy/deploy.env
vi deploy/deploy.env          # 填写 DEPLOY_HOST、DOMAIN 等
./deploy/deploy.sh
```

脚本每次部署（含首次）依次执行：

```mermaid
flowchart TB
  A["检查本机环境与服务器架构、Docker<br/>INSTALL_DOCKER=true 时自动安装"] --> B["运行本地测试<br/>--skip-tests 跳过"]
  B --> C["构建 linux/arm64 镜像"]
  C --> D["经 SSH 传输镜像<br/>不需要镜像仓库"]
  D --> E["准备部署目录：上传 docker-compose.yml、<br/>按 DOMAIN 生成 Caddyfile；首次生成 .env<br/>（随机管理员密码、会话密钥、发布令牌）"]
  E --> F["升级前备份数据库<br/>（已有运行中的应用时）"]
  F --> G["停止旧执行器（如已启用）<br/>启动站点，等待健康检查"]
  G -- "通过" --> H["Caddy 重新加载配置"]
  G -- "未通过" --> RB["自动回滚到上一版本并中止"]
  H --> I["清理旧镜像，外部访问检查"]
  I --> J{"DISCUSS_ENABLED=true？"}
  J -- "是" --> K["部署讨论执行器：同步讨论组项目、<br/>安装或升级三家 CLI 与插件、安装 systemd 服务"]
  J -- "否" --> R["记录成功版本"]
  R --> L["输出访问地址；首次部署输出凭据"]
  K --> V{"执行器安装成功？"}
  V -- "是" --> R
  V -- "否" --> W["停止执行器，非零退出<br/>保持维护，人工整包恢复"]
```

Caddyfile 以单文件挂载，内容变化不会触发容器重建，因此每次健康检查通过后都会让运行中的 Caddy 重新加载配置；配置有误时脚本输出错误并中止，Caddy 保持旧配置继续服务。执行器部署失败时脚本停止 worker 并非零退出，不登记成功发布；站点可能已经切换，须保持维护并人工核对整包版本后恢复。

**首次部署的管理员密码和发布令牌只显示一次**，请立即保存，然后在本机配置发布命令：

```bash
./cli/publish.sh login https://你的域名 rs_xxxxxxxx
```

暂时没有域名时，可设置 `DOMAIN=:80`，以 HTTP 方式运行（Cookie 不再强制 HTTPS，仅建议内网或临时使用）。

## 3. 日常运维

| 命令 | 作用 |
|---|---|
| `./deploy/deploy.sh` | 升级：先备份数据库，再切换到新镜像；新版本站点健康检查失败时自动回滚；执行器失败则停止 worker 并报错 |
| `./deploy/deploy.sh rollback` | 回滚到上一个版本；数据库不兼容或讨论执行组件不匹配时拒绝直接回滚，须按整包恢复步骤处理 |
| `./deploy/deploy.sh backup` | 在服务器立即备份，并下载到本机 `backups/` |
| `./deploy/deploy.sh status` / `logs` | 查看容器状态、最近部署版本、证书有效期、日志 |
| `./deploy/deploy.sh cert` | 检查证书剩余天数与签发者，并列出 Caddy 最近 7 天的证书申请、续期与错误记录 |
| `./deploy/deploy.sh reset-password` | 忘记后台密码时重置，所有会话随之失效；同时显示当前管理员用户名 |
| `./deploy/deploy.sh worker` | 查看讨论组执行器的服务状态与最近 60 行日志 |
| `docker compose exec app node src/tasks.js disable-2fa` | 在服务器部署目录执行：验证器丢失时停用两步验证（所有会话随之失效） |
| `docker compose run --rm --no-deps app node src/tasks.js briefings-recover` | 停止应用、恢复备份并切换镜像标签到旧版本后执行：停用所有简报固定凭据与 OAuth 授权、撤销后台会话并暂停自动上架；保留客户端 ID。重新签发／授权后再启动应用，见[简报恢复步骤](tech-briefings.md#5-待审历史与恢复) |
| `docker compose exec app node src/tasks.js history-check` | 在服务器部署目录执行（只读）：按后台词表与单篇设置，列出每篇报告当前版本在前台隐藏的版本与更新历史章节（位置、行号、内容预览），以及标题或文首短行含相关词但未隐藏的待复核项；覆盖私密与未上架报告。部署前可在本地仓库执行 `node scripts/check-history.mjs https://站点地址` 核对全部公开报告（只用内置规则）；后台“报告 → 更新历史识别”页可直接查看各报告结果 |
| `docker compose exec app node src/tasks.js revoke-sessions` / `rerender` | 在服务器部署目录执行：让所有后台会话失效；按当前渲染规则重渲染全部版本 |
| `docker compose run --rm --no-deps app node src/tasks.js rerender --disable-inline-images` | 维护窗口内停服执行：持久停用报告内联图片、剥离所有渲染缓存中的图片并续跑重渲染；重复执行跳过已完成的版本。停用期间含图原文下载与内容协商返回 503，设置页无法重新启用；恢复开放需维护者在后续窗口中明确重新启用 |

### 报告订阅上线验收

报告更新订阅（[架构与流程 §2.4](architecture.md#24-报告更新订阅)）的公开入口默认关闭。部署后按以下顺序验收，全部通过后再在后台“设置 → 报告更新订阅”打开“开放公开订阅”：

1. 管理员登录后台，在一篇公开报告页用自己的邮箱订阅，确认收到验证码；之后用命令行发布一个带 `--note` 的测试版本，确认一分钟内收到通知，版本号与更新说明正确。
2. 在 Gmail 中“显示原始邮件”：确认有 `List-Unsubscribe` 与 `List-Unsubscribe-Post` 两个邮件头且未被发信服务改写；`DKIM-Signature` 验证通过，`d=` 为站点发信域名，`h=` 包含 `list-unsubscribe` 与 `list-unsubscribe-post`。RFC 8058 §4 要求这两个头被 DKIM 签名覆盖，否则邮箱服务商可能不提供一键退订。
3. 从外网分别以 multipart/form-data 与 urlencoded 向一个测试订阅的退订地址发 POST（`curl -i -X POST -F List-Unsubscribe=One-Click <退订地址>` 与 `curl -i -X POST -d List-Unsubscribe=One-Click <退订地址>`），确认返回 200、没有 3xx、Cloudflare 没有拦截或质询，订阅已删除。
4. 在 Gmail 中分别验证“退订”按钮与正文链接的确认退订。

第 2、3 项是一键退订的验收条件，正文退订链接可用不能替代。任一项不满足时保持公开入口关闭，排查（第 2 项在发信服务的域名认证设置中检查签名范围）并修复后重新执行第 1–4 项。开放后一周内留意发信服务后台的退信与投诉数，以及后台报告详情中的发送失败与暂缓数。需要紧急停止订阅发信时，把 `SUBSCRIPTION_DAILY_MAX` 设为 0 并重新部署或重启应用。

### 讨论组配套升级与回退

启用讨论执行器时，站点、worker 与锁定的讨论组提交作为同一发布单元验收。部署前必须确认**无在途议题**，开启维护并备份数据库、执行器安装目录及服务配置；先完成 PR #6 的最终提交核对，再同步 PR #54 的锁定文件、样本与文档。若合并方式改变提交号，更新锁定并重新运行跨仓测试，不能只改样本中的版本号。

部署脚本按远端实际安装状态检查执行器，不以本地 `DISCUSS_ENABLED=false` 作为跳过检查的依据。远端已安装而本地关闭时，部署在站点切换前中止并要求对齐配置；远端探测失败同样中止。启用执行器必须提供可用的讨论组仓库，在站点切换前停止旧 worker。上传、安装或服务启动失败均使部署非零退出，尝试停止 worker；停服失败明确告警并要求立即人工停服，且不登记成功发布、不打印“部署完成”。此时站点可能已切换，必须保持维护，人工核对并恢复整包；脚本不承诺自动恢复已覆盖的执行器文件。

通过 GitHub 人工发布时，由工作流在现有站点数据库内一并检查无 `discussing` 议题、登记维护归属及代次。运行标识为 `gha-<run_id>-<attempt>`，与封闭验收的 `validationRunId` 独立。若仍有在途议题、已有维护或封闭验收，直接停止，待现有流程结束后另开一次运行。**不要在 GitHub 发布前另行开启人工维护**。本地手工运维仍按原有维护和备份规程操作。

维护建立后，依次验证数据库快照、组件归档、实际镜像 SHA、容器和外部健康；启用讨论组时，再核对服务、切换后的就绪心跳、执行器版本和锁定提交。**部署链路不调用 Codex 终审自检**；该自检属于执行器能力检查，按需在 Codex 额度可用时单独运行，失败不阻断站点发布。全部部署检查通过后按归属及代次解除本次维护。人工接管会推进代次并留下审计；旧运行停止切换或解锁，保留当前维护。现有数据库无须先安装新版站点即可执行第一次原子检查，线上容器须支持 `node:sqlite`。

失败时检查 Actions 的阶段、归属、代次和对应备份，并保持关联 Issue 打开。备份存于 `data/backups/release-<归属>.db` 和 `release-backups/<归属>.tar.gz`，仅限运维账号访问；组件归档可能包含运行配置，勿上传到 Actions 或共享网盘。短期保留供回退，核对保留需求后由运维清理。切换前失败可核对原站点后由管理员解除残留维护；切换后失败先确认是否自动回滚，必要时恢复整包，人工核验后才解除维护或重开发布。取消、重跑或他人接管均不可自动解除前一次维护。配置 `TRI_AGENT_PUSHPLUS_TOKEN` 可接收失败状态，运行链接和阶段也会写入关联 Issue 评论。

**发布验收的瞬时 SSH 断连、失败分类与运维前提**：受控发布与 `verify-release` 中的远端只读/幂等检查（首次与最终镜像/容器健康、`release_db check`/`accepted`/`worker`/`worker-live`、`systemctl is-active`）仅当 SSH 退出码为 `255` 且 stderr 命中瞬时传输错误白名单（`kex_exchange_identification`、`Connection reset by peer`、`Connection closed by`、`Connection timed out`、`Broken pipe`）时按上限重试：默认首次加 3 次重试、退避 2/4/6 秒，重试单位是完整只读调用（`release_db` 每次重新读取 stdin 脚本），不在重试间隔内额外插入 `release_db check`。本地 `/healthz` 检查不归类为 SSH 传输失败：部署阶段沿用既有 5 次启动探测，`verify-release` 受整体时间预算约束。`verify_running_image` 合并为一次只读远端命令（按 `detect_remote` 探测出的 `$DOCKER`，兼容 `sudo -n docker` 与 POSIX `sh`），镜像 ID 格式、目标 revision 与容器 `healthy` 仍在本地严格校验。永久 SSH 错误（`Permission denied`、`Host key verification failed`、`REMOTE HOST IDENTIFICATION HAS CHANGED`、`Authentication failed`、`Too many authentication failures`、`Unable to negotiate`、`Bad configuration option`）、未知 stderr 的 `255`、非 `255` 业务失败、镜像/健康/心跳/版本/锁定提交/维护归属或验收记录不符均零重试立即失败并保持维护；写操作（`release_db acquire/backup/release`、组件备份、`cp`/`mv`、`docker tag`/`load`、`compose up`、`releases` 追加等）、`detect_remote` 与 `finish_owned_release` 不自动重试，`accepted-baseline` 失败沿用告警置空降级。`verify-release` 设 70 秒整体截止（相对控制面 90 秒硬超时保留 20 秒余量）：覆盖 `detect_remote`、只读 SSH 首次/重试与 `/healthz` 的执行中终止（SIGTERM 后 2 秒宽限再 SIGKILL 清理子进程组）、步间剩余预算检查与重试前保留 10 秒连接预算，超时输出带步骤名的预算耗尽错误，不与 SSH 传输或业务失败混淆；`verify_owned_release_health` 不受该 70 秒跨步上限约束，仍按既有 18 轮、每轮 5 秒等待窗口核对执行器就绪心跳。最终独立镜像/健康核验失败复用 `health` 阶段（站点验收），执行器验收为 `worker` 阶段。

**SSH 可用性前提与运维建议**：代码侧重试只降低服务器 `sshd` 瞬时 `MaxStartups` 限流或网络抖动导致的发布误伤，不能替代服务器安全加固。服务器须保持 `PasswordAuthentication no`，并通过 fail2ban、云安全组/防火墙限制 22 端口来源或按需调整 `sshd` 的 `MaxStartups`/`LoginGraceTime`，避免外部扫描连接占满 preauth 槽位而丢弃 GitHub Actions Runner 的新连接；部署前核对 `journalctl -u ssh` 不再出现 Runner 地址被 `past MaxStartups` 丢弃。发布后观察执行器启动到首次 `state=idle` 心跳的时延（事件唤醒后应在数秒内上报）以及 `releases`、`deployment_release_receipt` 已登记并解除维护。

免部署关单是独立通道。`issue_numbers` 留空时，从上次成功验收且与切换前镜像一致的提交到本次验收提交识别新增代码 PR 及关联 Issue。显式填写编号时仅核验指定 Issue；勾选 `skip_issue_close` 时本次跳过关单。首次无可信基线、同一 SHA 或无法确认完整部署历史时，不自动关单，仍可在发布时手工指定。运行摘要列出范围、候选及核验结果。纯免部署变更沿用原合并后关单流程；关联 Issue「维护者预核验」段仍有未勾选项时保持打开并回写提示，由维护者完成核验后手动关单；带 `tri-agent:require-deploy` 的 Issue 须在实际部署通过且包含全部相关代码 PR 后关单。启用新流程前确认使用旧关单脚本的运行均已结束。[分类与启用顺序](tri-agent-dev-workflow.md#12-配置阶段自动接力)

成功安装后，在部署目录 `discuss-releases/<站点版本>.sha256` 记录非敏感执行组件摘要，涵盖 worker、启动器、只读讨论脚本、默认配置、AppArmor 辅助脚本、sudoers、服务定义、路由登记和讨论组提交。长期凭据不写入记录，也不由回滚脚本恢复。`rollback` 在原数据库兼容检查之外，按远端是否安装执行器决定是否核对组件（与本地开关无关）；对照目标记录核对当前安装：记录缺失或不一致时拒绝仅回滚站点镜像。旧版本没有记录时同样需人工整包恢复。

人工恢复必须保持维护并停止 worker，按已有备份步骤恢复兼容的数据库及站点镜像，并恢复配套 worker、只读讨论脚本和匹配的讨论组副本、服务及路由登记；凭据由管理员核对其安全引用，不从代码或发布记录中取回。恢复后先确认组件版本、CLI 登录与模型可用性，再进行封闭验收。不要先恢复普通议题领取。

生产启用前仍须在目标 ARM64 Linux 实演失败停止与整包恢复（包括旧目标无组件摘要记录时拒绝自动回退、按备份人工恢复），核验独立 UID/cgroup、protocol 2 心跳、设置保存/校验/领取/重置、真实上游模型身份与产物摘要绑定、两家有效赞成和强席位异议阻断、第三方普通异议及终审逐项对账。验收任务不得发送普通通知或公开发布，通过后再解除维护。

### 跨数据库迁移版本回滚与备份恢复

当新版本包含数据库迁移（例如 v1.19.0 的 v11/v12 迁移、v1.60.0 的 v29 `versions.allow_data_images`、v1.90.0 的 v31 `reports.hot` 人工热点标记，或 v1.91.0 的 v32 议题人工预研材料）时，新代码启动后数据库 `schema_version` 已被推进。此时若直接将镜像回滚至旧版本，旧代码将直接运行在新 schema 上（v1.18.x 不感知新表列与 scope，缩小范围的令牌会恢复原授权的全部权限，且后台报渠道无效；v1.19+ 的 `openDb` 也会主动拒绝启动）。`deploy.sh rollback` 会自动检测目标版本支持的迁移版本与当前数据库版本，跨迁移回滚或版本未确认时主动拦截。v29 只追加单列且不改写存量行，但仍须使用升级前由 v28 容器生成的快照；v30 追加可空 `topics.draft_discarded_at` 并按保守条件一次性回填历史翻译解读议题，回滚须恢复升级前 v29 备份（含废弃标记列的写入会丢失），严禁用新版本代码或镜像先迁移再备份。v30 历史回填以“已完成、无报告、无匹配待审稿且存在待审生成动态”等保守条件推断，无法区分曾产出报告但报告后来被删除、或草稿因过期被定时清理的历史议题，宁可漏标不可误标。v31 仅追加 `reports.hot INTEGER NOT NULL DEFAULT 0 CHECK(hot IN (0, 1))`，存量报告默认 0 且不回填、不改写存量行，回滚须恢复升级前 v30 备份（含热点标记列的写入会丢失）；仅在不回滚整库且确认 SQLite ≥ 3.35 的维护窗口内才可评估 `ALTER TABLE reports DROP COLUMN hot`，标准回滚仍以 v30 备份为准。v32 为 `topics` 追加 `pre_research_mode TEXT NOT NULL DEFAULT 'none' CHECK(pre_research_mode IN ('none', 'manual'))` 并新建私有表 `topic_pre_research`（外键级联，正文、1～131072 UTF-8 字节与 64 位摘要）；存量议题默认 `none` 且不改写存量行，回滚到 v1.90.0 或更早版本须恢复升级前 v31 备份并同步整包回退站点与执行器（v1.91.0 之前的执行器不感知预研字段，禁止与 v1.91.0 站点混部后单边回退；`deploy.sh` 的迁移版本门禁会阻止不匹配回滚）；仅在不回滚整库且确认 SQLite ≥ 3.35 的维护窗口内才可评估先 `DROP TABLE topic_pre_research` 再 `ALTER TABLE topics DROP COLUMN pre_research_mode`，标准回滚仍以升级前快照为准。报告列表 NEW/HOT 图片标识仅渲染在前后台列表页（前台 `/` 不缓存、后台 `no-store`），不改变公开报告详情页缓存规则，热点标记/取消不触发 Cloudflare 缓存刷新或订阅邮件。第四轮自动续修的 `topic_r4_attempts` 附表沿用 `createTopicStore` 启动幂等建表（不推进 `schema_version`、不重写存量行），部署前仍按既有流程保留数据库与调度器私有状态的一致备份；关闭优先通过清空 `DISCUSS_AUTO_R4_TOPICS` 并重启，回滚到不识别附表的旧版本前须暂停/排空领取并确认无已协商 discussing、自动 queued 续做或未确认回执，保留附表与私有记录，不得单独回退数据库使预算复活；无法对齐时保持关闭并人工核账。

> [!NOTE]
> 部署升级前请确保应用服务处于运行状态（脚本依赖正在运行的应用容器执行 `compose exec app node src/tasks.js backup` 生成升级前备份）。若应用已被手动停止，部署脚本将跳过升级前自动备份；此时若新版本启动触发了数据库迁移而健康检查失败，为避免旧版本直接运行在升级后的数据库上，自动回滚将被拦截，须人工排查并手动恢复备份。若需停机维护后再部署，建议在停机前先执行 `./deploy/deploy.sh backup` 手动备份。

手动回滚跨迁移版本并恢复数据库步骤：

1. **停止应用服务**：
   ```bash
   cd /opt/ai-report-site
   docker compose stop app
   ```
2. **确认并恢复升级前数据库备份**：
   * 必须选用**升级前**的那份备份：可从部署日志中的 `升级前已备份数据库：site-XXXXXXXX-XXXXXX.db` 确认文件名，切勿选择执行回滚时新生成的备份。
   * 由于 `data/` 目录与备份文件仅容器内应用用户（uid 1000）可读写，宿主机操作需使用 `sudo`：
   ```bash
   # 查看备份文件列表
   sudo ls -lt data/backups/
   # 将升级前备份覆盖当前数据库，修正属主与权限，并清理 WAL/SHM 临时文件
   sudo cp -p data/backups/site-YYYYMMDD-HHMMSS.db data/site.db
   sudo chown 1000:1000 data/site.db
   sudo chmod 600 data/site.db
   sudo rm -f data/site.db-wal data/site.db-shm
   ```
3. **切换镜像标签到旧版本**：
   * 在执行简报恢复保护前，**务必先将 `latest` 标签指向目标回滚旧版本**（`docker compose` 的 `app` 服务使用 `ai-report-site:latest`，若未切换直接运行 `briefings-recover` 会调用新镜像，导致刚恢复的数据库被重新执行迁移）：
   ```bash
   docker tag ai-report-site:<旧版本标签> ai-report-site:latest
   ```
4. **执行简报模块恢复保护（应用须保持停止状态）**：
   * 恢复备份后、启动服务前执行，停用恢复出的旧凭据以防启动后短暂可用。此时由旧版本镜像执行，不会触发更高版本的数据库迁移：
   ```bash
   docker compose run --rm --no-deps app node src/tasks.js briefings-recover
   ```
5. **启动旧版本服务**：
   ```bash
   docker compose up -d
   ```
6. **记录版本历史**：
   * 将回滚的目标版本号追加到 releases 文件，确保后续执行 rollback 能正确计算版本：
   ```bash
   echo '<旧版本标签>' >> releases
   ```
7. **验证服务健康状况**：
   * 宿主机对外映射端口为 3080（非 3000），可通过本机端口或外网域名检查：
   ```bash
   curl -fsSL http://127.0.0.1:3080/healthz
   # 或通过公开域名检查
   curl -fsSL https://你的域名/healthz
   ```


`deploy.sh` 选项：`--config <文件>`（默认 `deploy/deploy.env`）、`--skip-tests`、`--skip-agents`（跳过三家 CLI 与插件的安装升级检查）、`--restart-worker`（执行器讨论中也立即重启，当前阶段从头重做）、`--discuss-repo <目录>`（优先于 `DISCUSS_REPO_DIR`）、`--discuss-ref <提交>`（同步讨论组项目的指定版本，默认为锁定的已验证提交，见[议题申请与讨论执行器 §7](discussion-worker.md#7-与-ai-discussion-group-的版本配合)）、`--yes`（不询问确认）。

服务器目录（默认 `/opt/ai-report-site`）：

```
docker-compose.yml   由脚本上传
Caddyfile            由脚本按 DOMAIN 生成
.env                 首次部署生成（权限 600），之后脚本不再覆盖
releases             已部署的镜像版本记录，用于回滚
data/site.db         数据库
data/backups/        备份：按后台“设置 > 数据备份”的策略自动执行（默认每天一次，保留 14 份、30 天、总量 1 GB 以内），升级前另备份一次
```

启用讨论执行器后服务器上另有的文件见[议题申请与讨论执行器 §5](discussion-worker.md#5-部署与启用)。

### 数据库异地备份上传（可选）

站点仍按后台策略在服务器 `data/backups/` 生成本地 SQLite 快照。可再开启一个默认关闭的宿主机定时任务，把已有快照复制、校验、压缩后单向上传到 OCI Object Storage 私有桶；它不调用 `tasks.js backup`，不读取运行中的 `site.db`/WAL，也不参与本地快照生成与轮转。

1. **准备目标和凭据**：

   - 创建仅能访问备份专用私有桶、且没有对象删除权限的 OCI S3 兼容访问密钥。桶保持私有。
   - IAM 策略按桶限定。桶级用 `read buckets` 并通过 `where` 限定目标桶；对象级**不要使用 `use objects`**：该动词只包含 `OBJECT_INSPECT`、`OBJECT_READ`、`OBJECT_OVERWRITE`，不包含首次写入新对象和分片上传（`CreateMultipartUpload`/`UploadPart`/`CommitMultipartUpload`）所需的 `OBJECT_CREATE`。须改用 `manage objects` 并以 `request.permission` 白名单收窄到 `OBJECT_INSPECT`、`OBJECT_READ`、`OBJECT_CREATE`、`OBJECT_OVERWRITE`，禁止授予无条件 `manage objects` 或任何 `OBJECT_DELETE`/`OBJECT_VERSION_DELETE`。最小策略示例（替换组、区间与桶名）：

     ```text
     Allow group <group> to read buckets in compartment <compartment> where target.bucket.name='<bucket>'
     Allow group <group> to manage objects in compartment <compartment> where all {target.bucket.name='<bucket>', any {request.permission='OBJECT_INSPECT', request.permission='OBJECT_READ', request.permission='OBJECT_CREATE', request.permission='OBJECT_OVERWRITE'}}
     ```

     首次上传前的对象探测、重复上传的覆盖判断以及大文件分片提交都可能读取对象或分片状态，只给 `OBJECT_CREATE` 会在这些步骤被拒；启用后必须用一次实际删除尝试确认返回权限拒绝。
   - 在目标主机安装依赖：`sudo apt install rclone python3 gzip`。本次部署设置了 PushPlus 令牌，或保留了目标主机 `.env` 中已有的令牌，还须安装 `curl`。未配置令牌时只记日志。
   - 只在目标主机创建凭据文件（不要在 `deploy.env`、GitHub Actions 的 `DEPLOY_ENV`、Runner 工作区或仓库中填写密钥）：

     ```bash
     sudo install -m 600 -o root -g root /dev/null /etc/ai-sota-backup.env
     sudoedit /etc/ai-sota-backup.env
     ```

     文件只写两行 `OCI_ACCESS_KEY_ID` 与 `OCI_SECRET_ACCESS_KEY`（值由运维填写；也兼容 rclone 的 `RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID` 与 `RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY` 命名）。非 root 的 SSH 用户只要具备免密 sudo，部署会通过已探测的提权路径检查该文件；只检查文件存在、属主为 `root:root`、权限为 `0600` 且按上传脚本相同规则解析后的实际值非空，仅返回检查结果，不回显密钥内容，也不会把密钥传回本机、写入仓库或覆盖该文件。上传脚本自身在启用后也会先确认该固定路径是 `root:root 0600` 的普通文件，再读取内容；systemd 单元不再通过 `EnvironmentFile=` 预先把整份文件载入服务环境。

2. **在 `deploy/deploy.env` 启用**（以下为非敏感配置，模板见 `deploy/deploy.env.example`）：

   ```bash
   BACKUP_REMOTE_ENABLED=true
   BACKUP_REMOTE_ENDPOINT=https://<namespace>.compat.objectstorage.<region>.oraclecloud.com
   BACKUP_REMOTE_REGION=<region>
   BACKUP_REMOTE_BUCKET=<备份专用私有桶>
   BACKUP_REMOTE_PREFIX=db/
   BACKUP_REMOTE_SCHEDULE=*-*-* 03:30:00
   ```

   重新执行 `./deploy/deploy.sh`。部署会在切换到新站点前用目标机的 `systemd-analyze` 校验调度日历，安装 `/usr/local/lib/ai-sota/backup-remote.sh`、非敏感配置 `/etc/ai-sota-backup-remote.env`（`root:root 0644`，供普通运维用户执行只读子命令）与 `/etc/systemd/system/ai-sota-backup-remote.{service,timer}`，并在启用定时器前校验单元，然后启用每日定时器。必要配置缺失、主机依赖、凭据文件或单元校验不合规时，部署在停止旧执行器和切换站点前明确报错；安装或启停失败时按同一份安装清单恢复原文件、原启用与运行状态，确认恢复成功即可直接重试，恢复失败会报告并保留回滚副本。停用时先确认定时器是否安装：从未安装则继续部署且不要求主机运行 systemd，已安装则分别执行并核对 `stop` 与 `disable`，无法查询或核对失败时中止部署。

3. **对象名与生命周期规则**：最新本地快照 `site-YYYYMMDD-HHMMSS.db` 原样保留时间戳，上传为 `<前缀>ai-sota-db-YYYYMMDD-HHMMSS.sqlite.gz`。前缀默认 `db/`；留空表示桶根。前缀不能以 `/` 开头、不能包含连续斜杠或 `.`/`..` 路径段，避免 rclone 的 `path.Join` 改写实际对象键而使过期规则失配；部署启用前与上传脚本使用同一约束，不合规时明确拒绝。上传脚本只执行 `rclone copyto`，不删除、不移动、不同步远端对象。

   OCI 的 60 天过期规则使用一条**完整对象键包含模式**，不要使用 `*` 或仅按前缀清理。默认规则为：

   ```text
   db/ai-sota-db-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].sqlite.gz
   ```

   该模式只匹配本站完整备份文件名；同前缀下的其他文件、子目录归档以及 `db1/…` 等相似路径均不会匹配。自定义前缀中的 `*`、`?`、`[`、`]` 和 `\` 需按 OCI 对象名过滤规则各加一个反斜杠，再拼接上面的文件名模式。例如前缀 `db[1]/` 的完整过滤模式是 `db\[1\]/ai-sota-db-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].sqlite.gz`，但上传对象键仍是 `db[1]/ai-sota-db-…sqlite.gz`。可在目标主机执行 `/usr/local/lib/ai-sota/backup-remote.sh lifecycle-pattern` 打印当前配置对应的完整模式。

   首次启用还须在隔离 OCI 桶用真实 `rclone` 与限权身份完成一次验收，并保留脱敏记录（不保存密钥、对象内容或完整上游错误）：先上传一份已有快照；再用低阈值参数 `--s3-upload-cutoff 5M --s3-chunk-size 5M` 强制分片上传一个大于阈值的对象，确认首次探测、分片创建与提交均未被拒；随后下载、`gzip -t` 校验后解压，并核验 SQLite `PRAGMA integrity_check` 与 `meta.schema_version`；最后尝试删除同一对象，确认返回权限拒绝。真实上传与下载恢复完成前不要关闭 Issue #153。

4. **运行与停用**：

   - 手动触发一次：`sudo systemctl start ai-sota-backup-remote.service`；查看脱敏日志：`journalctl -u ai-sota-backup-remote.service -n 100 --no-pager`；查看下次执行：`systemctl list-timers ai-sota-backup-remote.timer`。
   - 无可用快照、快照仍在写入、SQLite 完整性或站点 schema 校验失败、压缩或上传失败时，本次不上送并复用现有 PushPlus 告警（未配置令牌时只记日志）。
   - 停用：把 `BACKUP_REMOTE_ENABLED` 设为 `false` 后重新部署，只停止并禁用异地上传定时器，不删除本地快照或云端对象。

5. **恢复**：以运维身份从私有桶下载目标 `…sqlite.gz`，用 `gzip -dc` 解压后先确认 SQLite 完整性，再沿用[跨数据库迁移、版本回滚与备份恢复](#跨数据库迁移版本回滚与备份恢复)和[简报恢复核对](tech-briefings.md#5-待审历史与恢复)。在隔离环境核对恢复点后的下架、删除等记录，验证通过后再对外开放。首次包含本功能的受控发布须在 `deploy.yml` 勾选 `skip_issue_close` 并保留 Issue #153；发布不等待定时上传或恢复，须在实机完成一次上传、下载、解压和隔离恢复后再手工关单。

修改站点名称等配置：编辑服务器上的 `.env`，然后在部署目录执行 `docker compose up -d`。

## 4. HTTPS 证书与自动续期

证书由 Caddy 自动申请和续期，不需要 cron 或手工操作：

- **续期时机**：Caddy 每 10 分钟检查一次已管理的证书，剩余寿命不足约 1/3 时开始续期（90 天证书约在到期前 30 天）；CA 支持 ARI（RFC 9773）时按 CA 给出的续期窗口执行。续期失败会自动重试。（来源：Caddy 文档 `caddyfile/options.md` 的 `renew_interval`、`renewal_window_ratio`）
- **签发机构**：默认使用 Let's Encrypt 与 ZeroSSL 生产环境（来源：同上，`acme_ca`），一家失败时换另一家。
- **验证方式**：HTTP-01（需要公网可访问 80 端口）与 TLS-ALPN-01（需要 443 端口），默认同时启用（来源：Caddy 文档 `automatic-https.md`）。
- **证书存放**：Docker 命名卷 `caddy_data`，容器重建、升级、回滚都不会丢失。

续期要持续成功，需要保持以下条件：

| 条件 | 说明 |
|---|---|
| 域名解析 | A/AAAA 记录一直指向服务器；更换服务器 IP 后先改 DNS。AAAA 记录若指向不可达的 IPv6 地址，会导致验证失败，没有 IPv6 就不要配置 AAAA |
| 端口 | 安全组、防火墙长期放行 80 与 443（TCP）；不要为了“只走 HTTPS”关闭 80 |
| 证书卷 | 不要执行 `docker compose down -v` 或 `docker volume rm`，否则证书与 ACME 账号会被删除，重新申请可能触发 Let's Encrypt 的频率限制 |
| 中国大陆服务器 | 域名需完成 ICP 备案，否则 80/443 访问会被拦截，证书无法签发或续期 |

**域名经 Cloudflare 代理（橙云）时**，在 `deploy.env` 设置 `CLOUDFLARE_PROXY=true`：

- 证书分两层，都自动续期：访客看到的是 Cloudflare 边缘证书，由 Cloudflare 管理；Cloudflare 到源站之间用 Caddy 申请的证书，经 HTTP-01 验证续期（验证请求经 Cloudflare 回源到 80 端口，TLS-ALPN-01 在代理下不可用）。
- Cloudflare 侧设置：SSL/TLS 加密模式选 **Full (strict)**（Flexible 会与源站的 HTTPS 跳转形成循环），**关闭 Always Use HTTPS**（否则验证请求会被跳转到 HTTPS，源站首次签发前没有证书，申请失败）。HTTP 到 HTTPS 的跳转由 Caddy 完成。
- 真实客户端 IP：部署时从 `https://www.cloudflare.com/ips-v4`、`ips-v6` 获取回源 IP 段（失败时用脚本内置列表），Caddy 只对来自这些网段的请求读取 `CF-Connecting-IP`，并把转给应用的 `X-Forwarded-For` 替换为该 IP。不使用 `X-Forwarded-For` 取 IP，是因为 Cloudflare 会保留客户端自带的该头，可被伪造（Caddy 文档 `reverse_proxy` 章节有同样提示）。绕过 Cloudflare 直连源站的请求，伪造的头一律无效，按连接地址计。限流、后台来源白名单、审计记录因此都基于访客真实 IP。
- Cloudflare 回源 IP 段偶有变化，重新部署即可更新。
- **启用简报 MCP／OAuth 或外部智能体推送时，关闭 Bot Fight Mode**（Cloudflare 控制台“安全性 → 机器人”）。它会对 ChatGPT 等平台从云端发出的 API 请求发起托管质询，服务端程序无法完成质询，请求停在 Cloudflare 边缘、不到达源站：
  - 现象：ChatGPT 添加连接器提示“部分应用设置未通过验证”，或定时推送失败；源站应用日志没有对应记录（被拒的 OAuth 请求本应记为 `Briefing OAuth request rejected`），后台也没有 `briefing.oauth.client.register` 操作记录。
  - 确认：在“安全性 → 事件”按时间与路径（`/mcp/`、`/oauth/`、`/.well-known/oauth-`）筛选，可见动作 `managed_challenge`、来源 `bot_fight_mode` 的事件。2026-10-15 联调时，ChatGPT 的请求来自 Microsoft AS8075，User-Agent 为 `Python aiohttp`；从普通网络伪造 ChatGPT 的 User-Agent 不会触发，因此本地探测无法复现。
  - 免费版 Bot Fight Mode 不运行在规则引擎上，WAF 自定义规则或页面规则的 Skip／Bypass／Allow 对它无效（来源：Cloudflare 文档 Bot Fight Mode 页），只能整体关闭；需要按路径豁免时改用付费的 Super Bot Fight Mode 加 Skip 规则，或用 IP 访问规则放行平台出口地址（需长期维护）。
  - 关闭后，应用自身的接口限流、OAuth 校验与注册窗口、后台来源白名单、登录与两步验证仍然有效，DDoS 与 WAF 托管规则不受影响。AI Labyrinth（事件中的 `link_maze`）只向 HTML 页面插入隐藏链接，不影响 JSON 接口，可保留。

`ACME_EMAIL` 可选，用于 ACME 账号联系与账号找回；Let's Encrypt 已于 2025 年停止发送到期提醒邮件（来源：Let's Encrypt 官方博客公告），所以建议定期执行 `./deploy/deploy.sh status` 或 `cert` 查看剩余天数，剩余不足 14 天时脚本会告警（正常情况下不会出现）。

### 公开内容页缓存与 Cloudflare 规则

公开报告内容页 `/r/:slug`（HTML 与 `Accept: text/markdown`）、已公开历史版本 `/r/:slug/v/:seq`、公开原文 `/r/:slug/raw.md` 与 `/r/:slug/v/:seq/raw.md`，以及公开资讯内容页 `/briefings/:slug`，在匿名访问且内容已上架公开时由源站输出：

- `Cache-Control: public, max-age=300, must-revalidate`（5 分钟严格有界缓存，不设置 `stale-while-revalidate` 或 `stale-if-error`）；
- 基于最终响应体计算的弱 `ETag: W/"<32 位十六进制>"`，支持 `GET`/`HEAD` 的 `If-None-Match` 条件请求并返回 `304 Not Modified`；
- `Vary: Cookie`（`/r/` 报告内容页协商路由为 `Vary: Accept, Cookie`），隔离同一浏览器匿名与管理员/解锁会话；
- 私密、未上架、未公开历史版本、管理员会话访问公开/私密内容、解锁页及解锁后的私密 HTML/Markdown/`raw.md`，以及五条内容路由的未找到/不可见 `404` 一律返回 `Cache-Control: private, no-store`，不输出 `ETag`、不参与 `304`；当前版本 `/r/:slug/v/:seq` 的 `302` 重定向返回 `no-store`（已有私有标记时保留 `private, no-store`）；紧急禁图期间含内联图的 `503` 返回 `no-store`（已有私有标记时保留 `private, no-store`）。

**最大陈旧窗口**：报告或资讯下架、删除、隐藏历史版本后，若主动 Cloudflare 缓存刷新未配置、已关闭或调用失败，旧公开内容在 CDN 与浏览器缓存中的最长陈旧窗口仍严格为 **300 秒（5 分钟）**；主动刷新成功时边缘旧副本会立即失效。改为私密后最长陈旧窗口同样为 300 秒，匿名随后看到的是正常口令页（`200` + `private, no-store`，不含正文），而下架/删除/隐藏历史版本后为 `404` + `private, no-store`。到期后若源站不可达或返回 `503`，不得继续返回旧正文。

Cloudflare 控制台需按以下配置（与源站 `private, no-store`、`Vary: Cookie` 形成源站、浏览器与边缘三层防线）：

1. **Browser Cache TTL 与过期回退**：在 `Caching → Configuration → Browser Cache TTL` 设为 **Respect Existing Headers**，严禁改为 4 小时等固定时长（避免覆盖源站 `no-cache`、`no-store` 与 300 秒短 TTL）。关闭 **Always Online**（`Caching → Configuration → Always Online`），并确认未启用任何在源站不可达或返回 `5xx` 时继续提供过期缓存的回退策略；否则会绕过 `must-revalidate`，在下架、改私密或紧急禁图后继续返回旧副本。
2. **Cache Rules（按从上到下生效；建议将 Bypass 规则置于缓存规则之前，并在规则 1 中同时排除）**：
   - **规则 1（公开内容页按源站头缓存）**：匹配 `URI Path` 以 `/r/` 或 `/briefings/` 开头（`/briefings/` 带斜杠，天然排除 `/briefings` 列表页及其他后台、API、协议路径），**且** `Cookie` 不包含 `__Host-rs_sess=`、`rs_sess=`、`rs_u`，**且**当 `URI Path` 以 `/r/` 开头时 `Accept` 请求头不包含 `text/markdown`（大小写不敏感）。动作：`Cache eligibility = Eligible for cache`；`Edge TTL = Use cache-control header if present, bypass cache if not`（**严禁**选择忽略源站 `Cache-Control` 并强制覆盖 Edge TTL）；`Browser TTL = Respect origin`。
   - **规则 2（内容页会话与解锁 Cookie Bypass）**：匹配 `URI Path` 以 `/r/` 或 `/briefings/` 开头，**且** `Cookie` 包含 `__Host-rs_sess=`、`rs_sess=` 或 `rs_u`（`rs_u` 覆盖单篇解锁 Cookie `rs_u<report_id>`）。动作：`Cache eligibility = Bypass cache`。必须限定在内容页路径：`rs_u<id>` 有效期 30 天且 `Path=/`，管理员会话最长 7 天且 `Path=/`；若全局按 Cookie Bypass，会连带绕过 `/static/*`、`/feed.xml`、`/sitemap.xml`、`/robots.txt` 等范围外资源，放大回源流量。
   - **规则 3（报告内容页 Markdown 协商 Bypass）**：匹配 `URI Path` 以 `/r/` 开头（仅报告内容路由支持 `Accept: text/markdown`，不波及 `/briefings/`、首页或分组页），**且** `Accept` 请求头包含 `text/markdown`（不区分大小写，可用通配符 `*text/markdown*` 匹配完整头值）。动作：`Cache eligibility = Bypass cache`。
   - **`Vary: Cookie` 与边缘缓存**：Cloudflare 常规套餐忽略 `Vary: Cookie`（仅 `Vary: *` 触发强制 Bypass），因此源站 `Vary: Cookie` 不会减少匿名用户的边缘共享缓存命中；它负责浏览器私有缓存隔离，规则 2 负责 CDN 共享缓存隔离，两者缺一不可。
**主动清理（可选，Purge by URL）**：发布、更新、暂存版本上线、恢复/删除公开历史版本、调整公开可见性、变更分组/顺序/主报告、全量脱敏复查生效、上下架、删除、改 slug/可见性或元数据，以及资讯自动/人工上架、采用新版本、恢复版本、更正归属日、下架与删除落库后，源站会按变更前后公开 URL 快照的并集异步调用 Cloudflare `POST /client/v4/zones/<ZONE_ID>/purge_cache`（Bearer API Token，`{"files":[...]}`，仅 `success === true` 视为成功，单批最多 30 条 URL、单批 5 秒超时）。报告清理范围为 `/r/<slug>`、`/r/<slug>/raw.md`、当前序号 `/r/<slug>/v/<cur_seq>/raw.md` 及所有公开历史版本的 `/v/<seq>` 与对应 `raw.md`；资讯清理 `/briefings/<slug>`。所有 URL 只由有效 `PUBLIC_URL` 与服务端对象派生，绝不采用请求 `Host`/`Referer` 或表单输入。

1. **服务器配置**：在 Cloudflare 控制台为目标站点创建仅具 **Zone → Cache Purge → Purge** 权限的 API Token（禁止使用 Global API Key），将 `CLOUDFLARE_ZONE_ID` 与 `CLOUDFLARE_API_TOKEN` 写入服务器 `.env`（或本机 `deploy/deploy.env` 后重新部署同步）；令牌仅保存在服务器环境，不会入库、回显或出现在审计/日志中，也不允许在后台编辑。`deploy/deploy.env.example` 仅提供注释占位符；与 `PUSHPLUS_TOKEN` 相同，未写该行保留服务器现有值，显式写成 `CLOUDFLARE_ZONE_ID=` / `CLOUDFLARE_API_TOKEN=` 才清除，非空值以单引号按字面同步且终端不回显。
2. **全局开关与手工刷新**：后台「设置 → Cloudflare 缓存刷新」提供默认开启的全局开关（数据库 `meta.cloudflare_purge_enabled` 无记录时视为开启），同时以只读徽章显示凭据“已配置/未配置”及缺失项。关闭后自动流程不调用 Cloudflare、手工按钮返回“已关闭”提示；凭据缺失或 `PUBLIC_URL` 无效时明确提示“未配置”，不发起网络请求。报告与资讯详情页各有「刷新 Cloudflare 缓存」POST 按钮（管理员会话、同源、CSRF 与短冷却限流），支持对刚下架、改为私密或已删除资讯按对象 ID 兜底清理；操作结果以 `flash` 明确展示成功条数、失败或超时原因，并写入审计 `cloudflare.purge.manual` 与服务日志（日志/审计永不包含 Token、`Authorization`）。
3. **非阻断与剩余窗口**：自动刷新在主业务事务提交后异步执行并仅在全局开关开启时触发，Cloudflare 超时、429/5xx、无效 Token 或未配置均不阻断/回滚主发布、MCP、CLI 或后台操作，失败信息脱敏截断后记入审计 `cloudflare.purge.auto` 与服务日志。全站级/分组级批量维护（如全局历史词表、批量补标签、分组顺序与删除分组）不做全站或整组扇出清理，最长仍依赖 300 秒缓存过期。Cloudflare 控制台仍需按下述规则配置；Purge by URL 只清边缘缓存，不清理浏览器本地缓存，浏览器侧时效继续由 `Cache-Control`/`ETag` 决定。

**部署后验证**：配置凭据并开启开关后，对一篇含公开历史版本与 `/raw.md` 的测试报告及一篇测试资讯命中边缘缓存（`cf-cache-status: HIT`），依次执行更新、下架、删除，确认对应 URL 的 `cf-cache-status` 与内容在数秒内刷新且旧内容不再命中；在设置页关闭开关后重复发布与手工按钮，确认不发起 purge 且明确提示“已关闭”；重新开启后点击详情页手工按钮，确认 `flash` 成功条数、短冷却限流与 `/admin/audit` 记录正常。

**部署后核验（使用匿名 GET/HEAD 与占位符，不要把正常口令页误判为 404）**：

```bash
# 1. 公开报告与公开资讯连续两次：期望 public, max-age=300, must-revalidate、ETag、Vary、
#    cf-cache-status 由 MISS/EXPIRED 转为 HIT 且 age 增长（规则 1）
curl -sI https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/briefings/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/briefings/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'

# 2. Markdown 内容协商：HTML 已命中缓存后，Accept: text/markdown 应边缘 Bypass 且返回 text/markdown（规则 3）
curl -sI -H 'Accept: text/markdown' https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|content-type):'

# 3. 管理员 Cookie Bypass：先匿名访问命中，再带管理员 Cookie GET；期望 BYPASS、private, no-store、含管理员入口
curl -sD - -o /tmp/admin-view.html -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
grep -q 'href="/admin"' /tmp/admin-view.html

# 4. 私密报告三态（未解锁 / 已解锁 / 管理员）HTML 与 raw.md：全部用 GET 检查
#    三态均期望 private, no-store 且无 ETag；匿名 HTML/raw.md 是口令页（200，含“访问口令”，不含正文 data-prose）
curl -sD - -o /tmp/private-anon.html https://aisota.win/r/<私密slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
grep -q '访问口令' /tmp/private-anon.html
! grep -q 'data-prose' /tmp/private-anon.html
curl -sD - -o /tmp/private-anon-raw.html https://aisota.win/r/<私密slug>/raw.md | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
grep -q '访问口令' /tmp/private-anon-raw.html
! grep -q 'data-prose' /tmp/private-anon-raw.html
curl -sD - -o /tmp/private-unlocked.html -H 'Cookie: rs_u<报告id>=<解锁值>' https://aisota.win/r/<私密slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
curl -sD - -o /tmp/private-unlocked-raw.md -H 'Cookie: rs_u<报告id>=<解锁值>' https://aisota.win/r/<私密slug>/raw.md | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
curl -sD - -o /tmp/private-admin.html -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/r/<私密slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
curl -sD - -o /tmp/private-admin-raw.md -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/r/<私密slug>/raw.md | grep -iE '^(http/|cache-control|etag|cf-cache-status):'

# 5. 范围外资源不被路径受限 Bypass 误伤：携带解锁/管理员 Cookie 请求静态资源与订阅仍按原有 CDN 缓存
curl -sI -H 'Cookie: rs_u<报告id>=<解锁值>' https://aisota.win/static/css/site.css | grep -iE '^(http/|cache-control|cf-cache-status|age):'
curl -sI -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/feed.xml | grep -iE '^(http/|cache-control|cf-cache-status|age):'

# 6. Browser Cache TTL 未改写源站头：首页仍为 no-cache，后台仍为 no-store
curl -sI https://aisota.win/ | grep -iE '^(http/|cache-control):'
curl -sI https://aisota.win/admin/login | grep -iE '^(http/|cache-control):'
```

- **同一浏览器会话切换**：在同一浏览器窗口先匿名打开公开报告 `/r/<公开slug>` 与公开资讯 `/briefings/<公开slug>`（确认响应含 `Vary: Cookie`），随后立即登录管理员并在 300 秒内重访相同 URL，确认浏览器未复用匿名缓存、请求经 Cloudflare Bypass 直达源站并返回 `private, no-store` 与管理员入口。
- **陈旧窗口与访问控制变化**：将测试报告/资讯下架、删除或隐藏历史版本后等待至少 300 秒再匿名 GET，期望返回 `404` + `private, no-store`；改为私密后等待至少 300 秒匿名 GET，期望返回 `200` 口令页 + `private, no-store` 且不含正文（不是 404，也不是缓存失效失败）。紧急禁图期间，含图当前/历史原文的 `raw.md` 与 `Accept: text/markdown` 应返回 `503` + `no-store`（私有/管理员响应保留 `private, no-store`）。

### 内容页访问统计与 Cloudflare GraphQL

公开报告内容页 `/r/:slug`（含经 `/s/:code` 302 跳转后的规范路径）与公开科技资讯内容页 `/briefings/:slug` 在页面加载后异步展示「今日访问」「近 30 天访问」两个数字；首页、分组页、资讯列表、搜索/分类/标签/筛选列表、历史版本、`/raw.md`、后台预览、草稿/未上架与私密报告均不渲染占位、不发起统计请求。目录页不展示访问次数。

1. **凭据与最小权限**：复用现有 `CLOUDFLARE_ZONE_ID` 与 `CLOUDFLARE_API_TOKEN`，不新增环境变量；在 Cloudflare 控制台为现有 Token 补充只读 **Zone → Analytics → Read**（Purge 所需 `Zone → Cache Purge → Purge` 保留，禁止使用 Global API Key）。Token 仅在服务器环境变量 / 部署 Secret 中配置与轮换，不写入仓库、数据库、日志或审计，也不在后台展示或允许编辑。`PUBLIC_URL` 有效时查询附加 `clientRequestHTTPHost` 过滤避免同 Zone 多子域名串数；确实未配置 `PUBLIC_URL` 时省略主机过滤，已配置但无效（含路径、查询、片段、凭据或非法协议）时视为未就绪、不发起上游查询并静默隐藏。
2. **查询与口径**：服务端经 Node 内置 `fetch` 单次 POST `https://api.cloudflare.com/client/v4/graphql`，用 `today`/`last30` 别名查询 `viewer.zones(filter: { zoneTag }).httpRequestsAdaptiveGroups`，全程变量绑定，过滤精确百分号编码 `clientRequestPath`、`requestSource: "eyeball"`、`clientRequestHTTPMethodName: "GET"`、可选 host 与 `limit`（默认 1000）。按北京时间（`Asia/Shanghai`，UTC+8）自然日划分：今日为本地当日 00:00 至查询时刻，近 30 天为本地 29 天前 00:00 至查询时刻，单次查询统一取一次当前时刻并转换为 ISO 8601 UTC；两窗口均严格小于 Cloudflare 31 天保留期与单次 30 天 `maxDuration`。数字为 `count` 汇总，来自 Cloudflare 边缘 HTTP 分析的自适应采样（ABR）估算值，不是精确独立访客；低流量路径可能返回空数组，成功空结果按 `0` 展示。若需精确长期累计需另建持久化方案，不在本期范围。
3. **独立全局开关与缓存行为**：后台「设置 → Cloudflare 缓存刷新 → 访问统计」提供独立开关（`meta.cloudflare_views_enabled`，无记录时默认开启），与缓存刷新开关 `meta.cloudflare_purge_enabled` 完全独立、互不覆盖；保存沿用管理员会话、同源、CSRF、`rejectMultipart`（multipart 返回 415）、审计 `settings.cloudflare.views` 与 `flash` 提示并 303 到 `/admin/settings#cloudflare`。关闭后新渲染内容页不输出占位、不发起统计请求，统计接口 `GET /r/:slug/views`、`GET /briefings/:slug/views` 直接返回 `404` + `Cache-Control: no-store` 且不查 Cloudflare，因此浏览器或边缘缓存的旧 HTML（≤300 秒）也会立即保持隐藏且无异常文案；重新开启后接口与新渲染内容页立即恢复。统计接口不在 `/api/` 前缀下，不受 `ADMIN_ALLOWED_IPS` 限制并复用公开限流；所有响应均为 `Cache-Control: no-store`，即使在管理员登录态或携带私密解锁 Cookie 下，未上架/草稿/私密/不存在对象也统一返回 `404` + `no-store` 且不查上游。内容页 HTML 不等待查询，继续输出 `public, max-age=300, must-revalidate`、弱 `ETag` 与 `304`，不把动态数字拼入缓存 HTML；关闭统计开关不会触发全站缓存刷新。
4. **超时与降级**：服务端查询 5 秒短超时，成功结果内存缓存 5 分钟（按规范路径与本地日期隔离）、失败/超时短负缓存 60 秒，并支持并发请求合并（in-flight dedup）与 500 条 FIFO 容量上限；失败日志经脱敏处理，不记录 Token、Zone ID、`Authorization` 或原始 `PUBLIC_URL`。上游超时、网络失败、HTTP 非 2xx、GraphQL `errors`、响应格式异常、凭据未配置或权限不足时，统计接口返回 `200 { "available": false }`（带 `Cache-Control: no-store`），前端 6 秒超时并静默保持占位隐藏，页面不展示任何错误/异常/重试文案；内容页正文、交互与缓存头不受影响。前端仅经同源 `/r|briefings/.../views` 路径请求，不引入第三方脚本，CSP `connect-src 'self'` 保持不变。
5. **部署后核验**：打开公开报告（含经 `/s/:code` 跳转）与公开资讯内容页，确认「今日访问」「近 30 天访问」正常显示且其余功能正常；打开 `/`、`/g/:slug`、`/briefings`，确认无访问次数占位且浏览器网络面板无 `/views` 统计请求；用 `curl -sI https://站点/r/<公开slug>/views` 核对 `Cache-Control: no-store`，并用 `curl -sI https://站点/r/<公开slug>` 核对内容页仍为 `public, max-age=300, must-revalidate`、弱 `ETag` 与条件请求 `304`；在受控情况下（临时无效 Token 或模拟上游不可用）确认正文正常、访问次数隐藏且无错误文案，恢复后重新显示；在后台关闭「访问统计」开关，确认内容页隐藏访问次数且缓存刷新开关不受影响，重新开启后恢复。

## 5. 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SITE_TITLE` / `SITE_TAGLINE` | AI 讨论组共识报告 / 一句简介 | 站点名称（浏览器标题、RSS）与简介 |
| `BRAND_NAME` / `BRAND_SUB` | 共识报告 / AI Discussion Group | 标志旁的中文字标与英文副标；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `SITE_HEADLINE` | 三家模型独立入席，给出一个可核查的结论 | 首页大标题，`\|` 处强制换行（不显示），中文逗号、分号、冒号处允许分行；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `SITE_HOME_TITLE` | 站点名称｜大模型、智能体与可观测性技术研究报告 | 首页浏览器标题，即搜索结果中显示的标题，宜含读者会搜索的领域词；其他页面为“页面标题 \| 站点名称”。也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `PUBLIC_URL` | 空 | 显式配置的 HTTP/HTTPS 站点源地址，不含路径、凭据、查询或片段；议题发信必须配置；简报 OAuth 还要求 HTTPS，固定凭据接收使用该主机校验。缺失或无效时，浏览器同源校验回落到访问主机，不影响后台登录、私密报告解锁及已有议题的校验和访问码操作；邮件仍停止发送。页面分享卡片的链接与分享图、规范地址（canonical）与结构化数据、`/sitemap.xml` 与 `robots.txt` 中的 `Sitemap:` 行只用该地址，未配置时省略（sitemap 返回 404）。RSS 与命令行回显未配置时按请求推断 |
| `BRIEFINGS_ALLOWED_HOSTS` | 空 | 简报接收额外允许的 Host，逗号分隔；可信 PUBLIC_URL 的主机自动允许。可选额外主机直接在服务器 .env 配置，部署脚本不管理此项。不作为 OAuth resource 的替代地址，接口始终要求 HTTPS |
| `ADMIN_USER` / `ADMIN_PASSWORD` | admin / 空 | 管理员用户名与初始密码。用户名可在 `deploy/deploy.env` 中设置 `ADMIN_USER`，每次部署同步到服务器，修改后重新部署即生效（密码不变）；密码在后台“设置”中修改后以数据库中的值为准 |
| `SESSION_SECRET` | 启动时随机 | 会话签名密钥；未设置则重启后需重新登录 |
| `PUBLISH_TOKEN` | 空 | 引导发布令牌；后台“设置 → 发布令牌”页可另建、吊销 |
| `SECURE_COOKIES` | 生产环境为 true | HTTPS 部署时 Cookie 带 Secure 标记 |
| `MAX_UPLOAD_MB` | 15 | 单文件上传上限；同时也是内联图片文档总上限的封顶值。调高到 15 MB 以上时须同步调大反向代理的 `request_body.max_size`（`deploy.sh` 默认 35 MB，按 2 倍最坏 CRLF 传输与表单封装预留） |
| `DRAFT_TTL_DAYS` | 14 | 待审稿自动清理期限 |
| `ADMIN_ALLOWED_IPS` | 空（不限制） | 后台与发布接口的来源白名单，IP 或网段，逗号分隔；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `SESSION_IDLE_HOURS` / `SESSION_MAX_DAYS` | 12 / 7 | 后台会话空闲超时与最长有效期 |
| `TRUST_PROXY` | `loopback,uniquelocal` | 可信反向代理的地址或网段（逗号分隔，支持 `loopback`、`uniquelocal` 等名称）：只采信来自这些地址的 `X-Forwarded-*`。应用端口只在容器网络内可达，默认值即信任 Caddy。Fastify 5.12 起纯跳数不再信任任何代理，填 `true` 或数字时按默认网段处理；填 `false` 则不信任任何代理 |
| `CF_WEB_ANALYTICS` | false | 放行 Cloudflare Web Analytics 自动注入的统计脚本（`static.cloudflareinsights.com`），用于观察各地区访问性能；统计数据回传本站 `/cdn-cgi/rum`。需域名经 Cloudflare 代理并在其控制台开启 Web Analytics。也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `CLOUDFLARE_ZONE_ID` / `CLOUDFLARE_API_TOKEN` | 空 | 主动清理 Cloudflare 边缘缓存（Purge by URL）与公开内容页访问统计（Cloudflare GraphQL Analytics）共用的凭据：目标站点 Zone ID 与最小权限 API Token（禁止 Global API Key；非空值不能包含换行或单引号），缓存刷新需 `Zone → Cache Purge → Purge`，访问统计需只读 `Zone → Analytics → Read`。Token 仅从服务器环境变量读取，不入库、不回显、不出现在审计/日志，也不可在后台编辑；未配置时自动/手工刷新明确提示“未配置”，访问统计静默隐藏且不发起请求；`PUBLIC_URL` 有效时访问统计附加主机过滤，已配置但无效时视为未就绪不发查询。可在 `deploy/deploy.env` 中设置并同步：未写保留服务器现有值，显式写成 `CLOUDFLARE_ZONE_ID=` / `CLOUDFLARE_API_TOKEN=` 清除，非空值以单引号按字面写入且不回显明文；后台「设置 → Cloudflare 缓存刷新」可随时关闭自动与手工刷新，同一区块的「访问统计」开关（默认开启，`meta.cloudflare_views_enabled`）独立于缓存刷新开关 `cloudflare_purge_enabled`，互不影响 |
| `PUBLIC_RATE_PER_MIN` / `SEARCH_RATE_PER_MIN` / `GLOBAL_RATE_PER_MIN` | 240 / 30 / 1200 | 公开页面、搜索与全站兜底每来源每分钟请求上限（全局限流覆盖后台、API、机器入口、健康检查与未匹配 404 路由） |
| `AUDIT_RETENTION_DAYS` | 365 | 操作记录保留天数 |
| `REQUEST_TIMEOUT_MS` | 120000 | 单个请求的超时时间 |
| `DATA_DIR` / `PORT` | `/data` / 3000 | 容器内数据目录与端口，一般无需修改 |
| `LOCAL_CONFIG` | `DATA_DIR/site.local.json` | 本地敏感词配置文件路径（见[安全与敏感信息 §3](security.md#3-代码仓库与敏感信息)） |
| `LOG_LEVEL` | info | 应用日志级别 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | 空 / 465 / 465 端口为 true | 议题申请的发信服务；未设置 `SMTP_HOST` 或有效的 `PUBLIC_URL` 时议题申请入口关闭。465 端口默认隐式 TLS，其他端口默认 STARTTLS。在 `deploy/deploy.env` 中设置，部署时同步 |
| `PUSHPLUS_TOKEN` / `PUSHPLUS_CHANNEL` | 空 / `cmcc` | 议题进入待审批、议题讨论或报告再次审议完成及中断待处理、机器提交的科技简报进入待审、简报 OAuth 授权即将到期等管理员通知经 PushPlus 发送；未设置令牌则不通知。渠道可选 `cmcc`（新消息ClawBot）或 `wechat`（微信服务号），该值只是初始值，后台“设置 → 通知设置”保存后以后台为准；同一设置页还可启用邮件通知（复用 SMTP 发信配置）并填写接收邮箱。令牌以单引号包裹同步，不回显；发送失败只记日志与议题内部动态 |
| `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` | 空 | 发信账号、密码与发件人（`名称 <地址>`，留空用 `SMTP_USER`）；密码同步到服务器时以单引号包裹，按字面读取 |
| `SUBSCRIPTION_DAILY_MAX` | 200 | 报告订阅邮件（验证码与更新通知合计）最近 24 小时的上限，其中验证码最多占一半，其余留给更新通知。与议题邮件共用发信账号，请按发信服务的每日额度留出余量；设为 0 可紧急停止订阅发信，待发通知保留在队列中。在 `deploy/deploy.env` 中设置，部署时同步（删除该行不会清除服务器上的值） |
| `DISCUSS_WORKER_TOKEN` | 空 | 讨论执行器调用内部接口 `/internal/worker/*` 的令牌；`DISCUSS_ENABLED=true` 时由部署脚本在服务器上生成，不经过本机。未设置时内部接口不存在 |
| `DISCUSS_AUTO_R4_TOPICS` | 空（关闭） | 第四轮有限自动续修按议题 `publicId` 灰度白名单，逗号分隔完整标识；去两端空白后精确匹配，不支持通配/前缀/客户端覆盖。任意非法条目整组关闭且日志告警不含配置值；修改后重启站点生效。只对正常模式、库内原值 `discussion` + `research` 的议题开放；关闭只阻止新扣次，已承诺续做由兼容版本收尾；每议题终身最多两次，不因人工重排或恢复补充预算 |

### Deep Review

默认关闭。按 [Google 认证说明](https://developers.google.com/deep-review/docs/authentication)在目标项目启用 `deepreview.googleapis.com`，授权账号须具备该项目配额使用权限。本站支持 [gcloud 用户 ADC](https://docs.cloud.google.com/docs/authentication/set-up-adc-local-dev-environment)（`authorized_user`），不支持服务账号或外部身份配置文件。令牌刷新使用固定的 Google OAuth 地址。

本机使用以下命令授权并启动。已有 ADC 时先确认账号，重新登录会覆盖原文件。

```sh
gcloud auth application-default login --scopes=https://www.googleapis.com/auth/cloud-platform
DEEP_REVIEW_ENABLED=true DEEP_REVIEW_PROJECT=your-project-id npm run dev
```

如已有本地环境文件，也可用 `node --env-file=.env.deep-review --watch src/server.js`。仅查询额度不会上传报告或发起评审。免费模式下留空 `DEEP_REVIEW_GEMINI_API_KEY`，通用 `GEMINI_API_KEY` 不参与 Deep Review。

| 变量 | 说明 |
|---|---|
| `DEEP_REVIEW_ENABLED` | 显式设置 true 开启 |
| `DEEP_REVIEW_PROJECT` | Google Cloud 项目 ID，用作 x-goog-user-project。省略时取 ADC 中的 quota_project_id |
| `DEEP_REVIEW_CREDENTIALS_FILE` | 可选，指定站点进程可读的 ADC JSON 路径，优先于 GOOGLE_APPLICATION_CREDENTIALS |
| `DEEP_REVIEW_CLIENT_ID`、`DEEP_REVIEW_CLIENT_SECRET`、`DEEP_REVIEW_REFRESH_TOKEN` | 兼容旧配置，无显式文件时可使用同一 OAuth 客户端和授权用户的三个字段 |
| `DEEP_REVIEW_GEMINI_API_KEY` | 可选，仅创建评审时提供。配置后绕过免费额度，由密钥项目承担推理费 |

未指定文件且三个旧认证字段均为空时，读取 `$CLOUDSDK_CONFIG/application_default_credentials.json`，默认目录为 `~/.config/gcloud`。启动时读取一次，项目缺失、文件不可读、类型错误或凭据不完整均关闭功能，不自动切换到其他身份。更新后重启站点。

容器部署时在目标机部署目录权限 0600 的 `.env` 设置开关、项目 ID 及 `DEEP_REVIEW_CREDENTIALS_FILE=/run/secrets/google-credentials.json`。部署脚本不会从本机 deploy.env 转发这些变量。仅向站点挂载单个只读文件，限制为容器 node 用户可读，勿将凭据放入仓库、数据目录、站点配置 JSON 或 Worker 环境。例如在目标机的 `docker-compose.override.yml` 添加以下挂载后重建站点容器。

```yaml
services:
  app:
    volumes:
      - type: bind
        source: /etc/ai-sota/google-credentials.json
        target: /run/secrets/google-credentials.json
        read_only: true
        bind:
          create_host_path: false
```

先备份数据库、升级执行器至 1.24.0（若尚未升级至 1.23.0，需一并获取报告再审议预研支持），再发布站点并启用。SQLite v33 新增 deep_reviews 表，含报告外审原文，备份按私密数据保护。跨版本回退前先处理在途任务并按既有流程恢复升级前快照。停用前按需清理远端文档。Alpha 接口以 [REST 文档](https://developers.google.com/deep-review/reference/rest) 为准，使用合成报告验证额度、预估、提交、刷新、删除与再次审议，检查浏览器和日志无凭据。

## 6. 通过 GitHub Actions 部署

除了在本机执行 `./deploy/deploy.sh`，也可以在 GitHub 上手动触发工作流 `.github/workflows/deploy.yml` 完成同样的部署：Actions 页选择 **deploy** → **Run workflow**，或在本机执行 `gh workflow run deploy`。本机直接执行 `./deploy/deploy.sh` 不经过 GitHub Actions 的 `precheck` 人工核验检查点，需维护者自行核对实际业务变更范围和关联 Issue 的「维护者预核验」复选框状态。

- **执行过程**：在 GitHub 托管的 ARM64 运行器（`ubuntu-24.04-arm`）上安装依赖，由 Secrets 生成 `deploy/deploy.env` 与 `deploy/site.local.json`，再调用带目标 SHA 与维护归属的 `deploy.sh`。镜像在 ARM64 上原生构建；首次建站沿用本机初始化流程。
- **字节码缓存与构建上下文**：加载仓库 Python 脚本的相关测试使用 `-B` 禁止写入 `__pycache__`，`.dockerignore` 同时排除 `**/__pycache__` 与 `**/*.pyc`，避免测试缓存触发干净工作区校验或进入镜像构建上下文。
- **席位清单一致性**：部署测试会比较执行器默认席位清单与随部署安装的讨论组默认清单；仅职责文案不一致时输出提示，不阻断部署。生产议题使用执行器生成的冻结快照，独立手工入口以讨论组默认清单为准。
- **Claude 兼容路由**：部署登录检查会识别 `/etc/ai-sota-routes.json` 中已登记的兼容路由；Claude 官方未登录但存在兼容路由时，输出已登记路由并跳过官方登录告警。执行器按冻结模型配置校验路由登记与凭据，只有官方直连绑定要求 `claude` 登录。
- **只能手动触发**：合并到 main 不会自动上线。同一时间只运行一个部署，后触发的排队等待。
- **业务变更确认**。对比最近一次 `deploy` 作业成功的提交与本次触发的主干提交。可用 `git diff --no-renames "$PREVIOUS_SHA" "$REVIEWED_SHA" -- src/routes src/services src/views public/js src/app.js src/lib/http-cache.js` 查看净差异，包括删除和跨目录改名。核对应用入口与缓存隔离，特别是私密报告、未上架内容和管理员响应不得进入共享缓存。同时核对接口鉴权、数据写入、敏感信息展示和浏览器脚本。命中时在 Actions 的 `target_sha` 填入已核对的 40 位提交号，或执行 `gh workflow run deploy.yml --ref main -f target_sha="$REVIEWED_SHA"`。不要在触发时自动取最新值替代人工确认。
- **基线与例外**。无业务差异可留空，此时在建立维护前还会核对实际运行的镜像版本；与预检基线不一致时停止。若上次从本机直接部署，下次在 Actions 发布时请按线上实际版本复核差异并填写 `target_sha`，否则基线漂移会在 `deploy` 作业中触发发布失败告警。基线未知时先人工核对线上版本和实际范围，显式填写 `target_sha`，并按原规则指定关联 Issue 或显式审计跳过 Issue 核验。手填编号、已关闭 Issue、跳过人工核验或关单均不豁免业务确认。填写目标也不会自动勾选 Issue 待办。
- **部署前人工核验检查点**：`deploy.yml` 先运行独立只读 `precheck` Job，在 `npm ci` 与镜像构建前检查关联 Issue 的「维护者预核验」段：每项写成 `- [ ]`，维护者完成后改为 `- [x]`；仍有未勾选项时默认阻断部署并在运行摘要列出关联 Issue 与待核验内容，该拦截不会触发 `report-deploy-failure` 生产部署故障告警。无该段、无复选框或自由文本写“无”时不阻断。`issue_numbers` 手工指定优先；留空通过只读 Actions API 查找上次 `deploy` Job 成功的 `deploy.yml` 运行提交作为已验收基线（不读取生产凭据），基线无法确认时按 Fail-Closed 阻断，需填写 `issue_numbers` 或显式强制跳过。
- **强制跳过人工核验**：工作流输入 `skip_manual_verification` 默认关闭（`false`），仅维护者显式启用时可填写可选 `skip_manual_verification_reason`；启用仅在运行摘要/日志（并仅向存在未确认项的关联 Issue）留下含触发者、UTC 时间、运行链接、原因与未确认项的审计记录（按 `run_id` 去重；摘要列出全部关联 Issue），不跳过 `target_sha` 核对、测试、健康检查、回滚与关单核验；`skip_issue_close` 不跳过人工核验检查点；手工 `issue_numbers` 无效仍阻断。若显式强制跳过时自动基线未能定位，摘要记录定位失败并继续；基线确定后的关联 Issue 发现/读取/身份校验或提交范围确认失败仍阻断。
- **仓库 Secrets**（Settings → Secrets and variables → Actions）：

| Secret | 内容 |
|---|---|
| `DEPLOY_ENV` | `deploy/deploy.env` 的完整内容 |
| `DEPLOY_SSH_KEY` | 专用部署私钥。服务器 `authorized_keys` 中对应公钥带 `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty` 限制，注释为 `ai-sota-github-actions-deploy` |
| `DEPLOY_KNOWN_HOSTS` | 服务器主机指纹（`ssh-keygen -F <主机>` 的输出）；工作流开启严格指纹校验，指纹不符即中止 |
| `SITE_LOCAL_JSON` | 可选，`deploy/site.local.json` 的内容；不设置则沿用服务器上已有的文件 |
| `DISCUSS_REPO` | 可选，讨论组项目仓库（`所有者/仓库名`） |
| `DISCUSS_REPO_KEY` | 可选，讨论组项目仓库的只读部署私钥（该仓库 Settings → Deploy keys 添加对应公钥）；与 `DISCUSS_REPO` 同时设置后，工作流按 `discuss/discussion-group.lock` 检出已验证的讨论组提交并同步规约到服务器，启用执行器时两项均须设置，缺少仓库则部署在站点切换前失败 |

- **运行参数**：`target_sha` 用于确认本次发布的当前实时 `main` 完整 SHA（仅在确认四个业务目录及上述两个文件无变化时可留空使用触发时的 `main`；不支持选择较早历史提交，目标漂移或与实时 `main` 不一致时拒绝执行）。`issue_numbers` 可手工指定 Issue，留空按部署差异识别；`skip_manual_verification` / `skip_manual_verification_reason` 仅用于维护者显式强制跳过人工核验检查点并留审计；`skip_issue_close` 可跳过关单核验。`site_url` 可覆盖对外健康地址。`skip_agents` 可跳过 CLI 更新，`skip_tests` 仅用于紧急处置。受控发布拒绝强制重启、旧自动接力参数和非锁定讨论组版本。
- **配置变更**：修改本机 `deploy/deploy.env` 或 `site.local.json` 后，需同步更新对应 Secret，例如 `gh secret set DEPLOY_ENV < deploy/deploy.env`。
- **撤销**：删除服务器 `~/.ssh/authorized_keys` 中注释为 `ai-sota-github-actions-deploy` 的一行，并删除仓库中的 `DEPLOY_SSH_KEY`，即可停用该通道，不影响本机部署。
- **注意**：部署账号具备免密 sudo，持有部署私钥即可控制服务器；仓库写权限等同于部署权限，请只授予可信成员。运行器出口 IP 不固定，SSH 端口需对外开放。

## 7. 搜索索引变更验收

上线后以匿名 GET 检查经过 CDN 的实际响应；应用内测试通过不等于线上缓存已更新或 Google 已收录。

- `/sitemap.xml`：用 XML 解析器核对 loc 无重复，原报告与分组节点保留，分类筛选页（`/?cat=…`）不再列入；新增资讯列表和全部已上架资讯正文，每条资讯正文带合法 W3C `<lastmod>` 且等于当前公开版本的 `briefing_versions.created_at`（不随待审候选接收／编辑／拒绝、改日期或未改变公开内容的上下架变化）；不要只按列表第一页计数。定位参数、筛选、预填提交页与 raw.md 不列入。新增地址应返回 200、自引用 canonical、无 noindex，并允许 robots 抓取；分类页虽不在 sitemap，仍应可访问、保留站内导航与自引用 canonical 且无 noindex。草稿、下架等排除状态可在测试环境验证。
- 公开报告当前版 `/r/<slug>/raw.md` 与公开历史版本 `/r/<slug>/v/<seq>/raw.md`：正文与附件下载正常，存储原文逐字节保留在响应开头（含 YAML front matter 与无尾换行段落，分隔线 `---` 前始终为空行），末尾带空行分隔的来源与版权声明；有效 `PUBLIC_URL` 时来源链接指向当前规范报告 `/r/<slug>`（历史版本不指向 `/v/<seq>`），未配置或无效时仅输出静态版权声明；版权声明不随年份变化，四条 Markdown 路径（含 `Accept: text/markdown` 内容协商）声明一致。唯一 HTTP canonical 指向对应 HTML，RSS 与 sitemap Link 仍存在；抽查中文 slug，不应出现二次编码。私密口令页、无权限和错误响应继续沿用原访问控制且不追加声明。
- 公开报告标签 URL：`/?tag=…`、`/?cat=…&tag=…` 及 group/flat 布局仍为 noindex，但不再声明 nofollow；核对筛选报告集合不变。报告搜索页、私密口令页和议题流程页按原策略回归，布局 canonical 仍保留分类并忽略 view。
- sitemap 沿用 10 分钟缓存；若边缘仍返回旧内容，等待既有缓存窗口或刷新对应缓存后再验，不通过修改 robots 来绕过缓存。
- 资讯列表：带有效 q、tag、channel、feed、dateFrom 或 dateTo 条件（含组合与分页）时为 noindex、允许跟踪链接且不输出 canonical；无匹配结果同样处理。不带有效筛选条件的 `/briefings` 与正常分页仍可索引并输出自引用 canonical，正文页不受影响。
- HTTP 检查通过后，在 Search Console 重读原 `/sitemap.xml`，对资讯列表、最新正文和原第二页的一篇旧资讯做实时测试；少量重要正文可请求收录。后续再观察实际抓取时间、索引结论与 Google 选定 canonical，分别记录配置验证和索引侧验证结果。

上述修改可分别回滚，无需调整全站 robots、解除流程页 noindex 或改变私密报告权限。


手动与自动部署共用按部署 SHA 检出的核验脚本。完整候选集中至少一个关联 Code PR 须包含在部署提交内；其余仅在可证明免部署时豁免。部署核验评论发出后重新收集和判定关联 PR，覆盖标签在关单前最后读取。需要部署的后续关联 PR 缺失时，Issue 保持打开并列出 PR 编号。

## 智谱路由上线与回滚

上线前须确认锁定的讨论组提交已合入主干，并成套升级脚本、版本锁和契约样本。两个部署入口会补齐缺失路由及模型，保留自定义端点并告警。智谱路由只接受官方端点，漂移期间禁止选用。

在执行器的 /etc/ai-sota-routes.secrets.json（0600）配置独立凭据引用 `cred-zhipu-compat`，不得写入公开路由表或原生 OpenCode 配置。用合成提示词核验 Claude CLI 的鉴权、响应模型、流式票源、两种额度窗口和原生混合席位。回滚先移除活动配置中的智谱绑定，排空已冻结任务，再成套回退站点、执行器和讨论组版本锁。

## 本文更新历史

- 2026-12-30 · v1.94.1：补充发布验收只读 SSH 瞬时断连有界重试、`verify_running_image` 合并握手、失败分类与不重试范围、`verify-release` 70 秒整体截止及服务器 SSH 可用性/防爆破运维建议（Issue #369，执行器 1.26.0）。
- 2026-12-30 · v1.94.0：补充智谱路由上线与回滚（Issue #363）。
- 2026-12-30 · v1.93.0：新增 Deep Review 用户 ADC、免费模式与 v33 上线说明（执行器 1.24.0，与 v1.92.0 预研支持兼容）。
- 2026-12-29 · v1.91.0：补充 v32 数据库迁移（`topics.pre_research_mode` 与私有预研表 `topic_pre_research`）的升级前备份、跨版本回滚与站点/执行器整包回退说明（Issue #334 第二片）。
- 2026-12-29 · v1.88.0：新增 `DISCUSS_AUTO_R4_TOPICS` 单议题灰度与重启生效说明、`topic_r4_attempts` 幂等附表的一致备份/关闭优先/混部排空回滚约束（Issue #325，执行器本片不变）。
- 2026-12-25 · v1.83.0：新增报告与科技资讯公开内容页访问统计（Issue #316）部署说明：现有 Token 补充只读 `Zone → Analytics → Read`、Cloudflare GraphQL 查询口径与北京时间窗口、`meta.cloudflare_views_enabled` 独立开关（默认开启且与缓存刷新开关解耦）、统计接口 `no-store`/降级与部署后核验步骤；明确凭据仍只存服务器环境变量或部署 Secret。
- 2026-12-22 · v1.78.0：新增 v31 数据库迁移（`reports.hot` 人工热点标记列，默认 0）的升级前备份与跨版本回滚说明；补充列表页 NEW/HOT 图片标识仅作用于列表页、不改变详情页缓存策略，热点标记不触发 Cloudflare 缓存刷新或订阅邮件。
- 2026-12-22 · v1.77.0：新增 v30 数据库迁移（`topics.draft_discarded_at` 与保守历史回填）的跨版本回滚与存量回填推断边界说明。
- 2026-12-21 · v1.74.1：相关 Python 测试以 `-B` 运行并增加不产生字节码缓存的回归校验，`.dockerignore` 排除 Python 字节码缓存，避免干净工作区校验误拦截构建。
- 2026-12-21 · v1.74.0：公开报告 Markdown 输出（`raw.md`、公开历史版本与 `Accept: text/markdown` 内容协商）末尾追加固定来源与版权声明；更新 `raw.md` 下载验收说明与静态版权/缓存稳定性核验。
- 2026-12-20 · v1.73.1：sitemap 移除分类筛选页（`/?cat=…`）并清理相关查询与参数；已上架资讯补充 W3C `lastmod`，取当前公开版本的 `briefing_versions.created_at`，排除管理更新时间与重新上架时间；核验步骤同步分类页可访问性与资讯 `lastmod`。
- 2026-12-20 · v1.72.0：新增报告与科技资讯变更后主动清理 Cloudflare 边缘缓存（Purge by URL）与详情页手工刷新说明：`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_TOKEN` 最小权限配置与部署同步/清空语义、全局开关、变更前后公开 URL 快照并集、非阻断失败与审计日志边界。
- 2026-12-20 · v1.71.0：发布前确认范围增加应用入口和 HTTP 缓存模块。
- 2026-12-20 · v1.70.0：新增公开报告与资讯内容页缓存策略的 Cloudflare 配置与人工核验步骤（Browser Cache TTL、Always Online、路径受限 Cookie/Accept Bypass、300 秒最大陈旧窗口与验证命令）。
- 2026-12-20 · v1.69.0：业务目录变更复用 `target_sha` 显式确认，未填时核对线上基线。
- 2026-12-18 · v1.67.1：新增 `GLOBAL_RATE_PER_MIN`（默认 1200）全站兜底限流配置说明；CI 与三工具流水线关闭 GitHub Actions 缓存访问以防不可信 PR 缓存投毒。
- 2026-12-18 · v1.67.0：部署前新增独立只读 `precheck` 人工核验检查点（Issue「维护者预核验」段 Markdown 复选框结构化确认、Actions API 只读基线定位、显式强制跳过与审计留痕）；免部署自动关单前同样识别未确认项并保持 Issue 打开。
- 2026-12-05 · v1.55.0：新增数据库快照可选上传至 OCI Object Storage 的配置、凭据边界、对象名与生命周期过滤模式、运行停用及恢复步骤；补充按桶和 `request.permission` 收窄的无删除权限 IAM 策略、首次与强制分片上传验收、部署启用前的前缀校验，以及停用与失败回滚的状态核对。
- 2026-12-03 · v1.49.3：区分免部署关单与生产部署关单，明确启用顺序与版本显示口径。
- 2026-12-03 · v1.53.0：补充按两次成功部署差异识别关联 Issue 和手动覆盖。
- 2026-12-03 · v1.52.0：补充人工 GitHub 发布的维护归属、备份、验收和失败恢复。
- 2026-12-01 · v1.47.0：补充阶段自动接力、维护与备份检查、镜像来源及重复部署处理。

- 2026-11-06 · v1.35.0 文档修订 2：按远端安装状态核对回滚与部署配置，补齐停服失败告警、AppArmor 辅助脚本摘要及旧版本人工恢复验收说明。

- 2026-11-06 · v1.35.0 文档修订：补齐讨论组发布失败停止、执行组件回滚核对与生产启用条件；未改变生产配置。
