# Issue #369 方案设计：发布验收抗 SSH 瞬时断连并即时上报执行器就绪心跳

> 版本 v1.94.0 · 更新日期 2026-12-30 · 状态：待实施

Relates to #369

## 1. 问题与目标

### 1.1 现状与故障复盘

2026-12-30 的 GitHub 手动发布（run `52699789875`，目标提交 `4af18b0`，包含 #363 / PR #367）在最终收尾验收阶段失败。实际站点容器切换与执行器启动均已完成，但脚本在遇到单次 SSH 传输层瞬时断连时直接 Fail-Closed 报错并保留维护，导致发布记录、验收回执与维护闸门停留在失败态：

1. **直接根因（SSH 瞬时断连无重试）**：服务器 `sshd` 配置为 `maxstartups 10:30:100`、`maxsessions 10`、`persourcemaxstartups none` 且未部署 fail2ban；07:10～07:13 UTC（本地 15:10～15:13）期间出现 173 条外部扫描/认证失败/关闭日志，preauth 槽位被占满。07:12:43 UTC，`sshd` 触发 `MaxStartups` 限流（持续约 6 秒，丢弃 1 条连接），恰好丢弃 GitHub Actions Runner（`20.169.58.102`）在最终 `verify_running_image && release_http_health` 阶段新开的 SSH 连接。客户端收到退出码 `255` 及 `kex_exchange_identification: read: Connection reset by peer` / `Connection reset by <ip> port 22`，脚本未做任何重试，立即执行 `die "最终健康核验失败，保持维护"`。
2. **放大因素一（worker 启动就绪心跳延迟）**：`discuss/worker.py` 默认 `HEARTBEAT_SEC=60`，`heartbeat_loop` 启动后立刻发出首条心跳，但此时主线程尚未完成启动检查，上报状态为 `starting`；就绪检查通过切入 `idle` 后，必须等待下一个 60 秒周期才会再次上报。由于 `scripts/ci/deployment-release.mjs` 要求 `at > release_worker_after` 且 `state === 'idle'`，验收循环前 5 轮（07:11:50～07:12:32，约 52 秒）必然失败，并额外发起 6 轮 SSH 握手，放大了撞上 `MaxStartups` 窗口的概率。
3. **放大因素二（失败阶段归属失真）**：`verify_owned_release_health` 在执行器心跳验收通过后，未在最终独立镜像/健康核验前切回 `release_stage health`，导致 `GITHUB_OUTPUT` 中的 `stage` 仍停留在 `worker`，失败通知与 Issue 回写误报「人工发布未完成：执行器验收」。

### 1.2 可量化成功标准

- **只读 SSH 瞬时断连可恢复**：发布验收链路中纳入范围的全部只读 SSH 检查遇到退出码 `255` 且 stderr 匹配瞬时传输错误时，按明确上限重试（默认最多 4 次尝试，即首次 + 3 次重试，退避 `2s / 4s / 6s`，总退避 12 秒，覆盖实测 6 秒限流窗口）；传输恢复后验收通过，超过上限仍 Fail-Closed 保持维护。同时，`verify_accepted_release`（`verify-release`）设立 **70 秒整体截止时间（含执行中强终止）**（自 `detect_remote` 前起算，计入探测、连接/命令耗时、退避与 HTTP 检查，距控制面 90 秒硬超时保留 20 秒余量）：不仅在步间与重试前检查剩余预算，执行中的 `detect_remote`、只读 SSH 首次尝试/重试及 `/healthz` 检查跨越截止时间时也会立即终止并销毁子进程，输出明确分类错误而不拖到 90 秒被外层强杀；`detect_remote` 仍保持 0 次重试，`verify_owned_release_health` 无此 70 秒跨步上限（仅受单次调用重试上限与既有就绪窗口约束）。
- **验收握手收敛**：`verify_running_image` 由 3 次独立 `rsh` 合并为 1 次只读远端命令（握手次数减少 2/3），三条 `inspect` 均沿用 `detect_remote` 探测出的 `$DOCKER`（兼容直接 `docker` 与 `sudo -n docker`）且远端使用纯 POSIX `sh` 语法（兼容 `/bin/sh` / `dash`），保留镜像 ID 格式、revision 与容器健康三项强校验，并原样暴露 SSH 退出码 `255`。
- **永久错误与业务失败零重试**：拆清三层边界——(a) 永久 SSH 错误（如 `Permission denied`、`Host key verification failed`）、未知 stderr 的 `255` 与全部非 `255` 业务/控制失败均执行 **0 次 SSH 传输重试**；(b) 单次验收检查（首次/最终 `verify_running_image`、最终 `release_http_health`、`release_db check` 及 `verify_accepted_release` 全部检查含 `worker-live`）遇非 `255` 业务失败**立即 Fail-Closed**；(c) 仅 `verify_owned_release_health` 既有启动就绪轮询（`seq 1 18`、间隔 5 秒）对 `systemctl is-active` 非 `255` 与 `release_db worker` 非控制闸门异常的退出码 `1` 继续有界等待，遇归属/维护状态异常立即中止，窗口耗尽仍无合格 `idle` 心跳则 Fail-Closed 保持维护，任何不合格心跳均不放行。
- **写操作与排除项零重试**：所有写操作/变更命令、`detect_remote` 与 `finish_owned_release`（含 `release_db release` 和 `accepted-baseline`）在注入 SSH 失败时仅执行 1 次，绝不自动重试。
- **就绪心跳即时上报**：`discuss/worker.py` 在默认 `HEARTBEAT_SEC=60` 下，完成启动检查从 `starting`/`blocked` 切入 `idle`（含冷启动恰有待办模型校验任务的边界）后通过单线程 `threading.Event` 唤醒心跳线程，数秒内（远低于 60 秒）发出合格 `idle` 心跳；保持单写者无并发乱序，不产生心跳风暴。
- **失败阶段与文案可区分**：SSH 传输层失败、永久 SSH 失败、维护归属变化、镜像/容器健康不符、`/healthz` 失败与执行器心跳不满足的日志与错误文案清晰可区分；最终独立镜像/健康核验失败时 `stage` 输出为 `health`，`report-deploy-failure` 回写「人工发布未完成：站点验收」。

## 2. 范围与非目标

### 2.1 本次范围

1. **发布验收只读 SSH 有界重试与合并握手**：在 `deploy/release-guard.sh` 中新增小型只读 SSH 瞬时断连重试辅助函数，合并 `verify_running_image` 的 3 次 `rsh` 为单次只读远端命令，为 `verify_owned_release_health` 与 `verify_accepted_release` 的全部只读远端检查接入有界重试与清晰错误分类。
2. **执行器启动就绪心跳事件唤醒**：在 `discuss/worker.py` 中引入 `threading.Event`，保持 `heartbeat_loop` 为唯一心跳发送者，主线程就绪进入 `idle`（及从 `blocked` 恢复为 `idle`）时仅触发事件唤醒，不直接并发调用 `self.heartbeat()`，同时升级执行器版本号。
3. **最终健康核验阶段准确归属**：在 `verify_owned_release_health` 的执行器心跳验收之后、最终独立镜像与健康核验之前复用既有 `release_stage health`，不新增阶段名。
4. **文档、版本号与确定性自动化回归**：同步 `docs/deployment.md`、`docs/discussion-worker.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`，补齐不依赖真实 sshd 故障的自动化回归测试。

### 2.2 非目标与范围红线

- 不在本仓库代码中修改服务器 `sshd_config`、安装 fail2ban 或调整云安全组/防火墙；这些运维加固已在服务器侧落实，并在 `docs/deployment.md` 中作为部署前提与运维建议记录。
- 不重试 `detect_remote`（内部吞掉退出码 `255` 与 stderr 且为 10 处命令共用）、`finish_owned_release`（`release_db release` 是写操作，`accepted-baseline` 失败已有降级置空回退到 precheck 基线）以及任何变更/写命令（文件上传、`cp`/`mv`、`docker tag`、`compose up`、`releases` 追加、`release_db acquire/backup/release`、`setup_discuss`、`apply_backup_remote` 等）。
- 不引入常驻 SSH 守护进程、ControlMaster 连接池、独立服务或任何新第三方依赖；不放宽 `StrictHostKeyChecking`、`BatchMode` 等现有 SSH 安全选项。
- 不修改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 等控制面路径；不新增 `DEPLOY_FAILURE_STAGES` 阶段名。
- 不修改维护归属与代次推进、失败保持维护、自动回滚、人工核验检查点、Issue 关单逻辑、站点 HTTP API、SQLite schema 或讨论组锁定提交与契约样本。

## 3. 现状与约束

### 3.1 相关模块与实测调用链约束

- **`deploy/deploy.sh`**：
  - 启用 `set -euo pipefail`；`rsh()` 封装 `ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST" "$@"`，`SSH_OPTS` 固定包含 `-o ConnectTimeout=10 -o ServerAliveInterval=30 -o BatchMode=yes` 及可选端口/私钥。
  - **关键实现约束 1（`warn` 输出流）**：`warn()` 当前写入 `stdout` 而非 `stderr`（第 62 行），在 `$(...)` 命令替换内调用会污染捕获输出。新增重试辅助函数记录重试提示时必须直接写往 `stderr`。
  - **关键实现约束 2（全局 `EXIT` trap）**：`prepare_discuss_repo()` 注册了全局 `trap 'rm -rf "$DISCUSS_EXPORT"' EXIT`（第 803 行）；重试辅助函数内部使用临时文件捕获 stdout/stderr 时，必须显式删除临时文件，严禁注册 `trap ... EXIT` 覆盖既有清理钩子。
  - **关键实现约束 3（`$DOCKER` 探测与远端 POSIX `sh` 语法）**：`detect_remote()` 根据权限将 `DOCKER` 设为 `"docker"`、`"sudo -n docker"` 或 `""`。合并后的 `verify_running_image` 必须沿用 `$DOCKER` 并在为空时以非 `255` 退出码 `1` 立即失败；远端命令须使用纯 POSIX `sh` 语法（禁止 `[[ ... ]]` 等 bash 扩展），确保目标机默认 `/bin/sh`（如 Ubuntu `dash`）可执行。
  - **调用兼容**：`deploy/deploy.sh` 第 1138、1152 行在建立维护前后直接调用 `running_image_revision` 核对切换前镜像提交，本次必须保留该函数的既有签名与返回契约，避免扩大 `deploy.sh` 改动面。
- **`deploy/release-guard.sh`**：
  - `release_db()` 在函数体内通过 `< "$ROOT/scripts/ci/deployment-release.mjs"` 将脚本注入远端容器 stdin；因此重试单位必须是完整的只读调用，每次尝试重新调用函数以重新打开 stdin 重定向。
  - 现有 `verify_running_image()` 先调 `running_image_revision()`（2 次独立 `rsh`：查容器镜像 ID、查镜像 revision 标签），再调第 3 次 `rsh` 查容器健康状态；且 `|| return 1` 与 `&&` 链会把 SSH 退出码 `255` 吞成 `1`，外层无法区分传输层断连与镜像/状态不符。
  - 现有 `verify_owned_release_health()` 中，执行器验收循环（`seq 1 18`，间隔 5 秒）遇到 `systemctl is-active` 或 `release_db worker` 的 SSH `255` 时会被 `if ...; then break; fi` 静默当作「尚未就绪」而空等 18 轮并误报心跳失败；`release_db check` 遇到 SSH `255` 会直接误报「执行器验收期间维护归属已变化」。
  - `release_stage()` 通过 `printf 'stage=%s\n' "$1" >> "$GITHUB_OUTPUT"` 追加阶段，GitHub Actions 按后写覆盖前写读取最终 `stage`。
- **控制面约束（只读对照，本次不修改）**：
  - `scripts/ci/verify-deploy-issues.mjs` 调用 `bash deploy/deploy.sh verify-release` 时设置 `timeout: 90_000`（90 秒）。`deploy/deploy.sh` 设置 `ConnectTimeout=10`（仅限制连接建立与初始握手）和 `ServerAliveInterval=30`（无法中止仍有响应或连接建立后卡住的远端命令，例如远端 Docker 或 SQLite 操作阻塞 30 秒），且 `detect_remote` 内部包含至多 4 次串行 `rsh`，`release_http_health` 默认超时为 10 秒。因此仅在调用前检查剩余时间无法闭环，`verify-release` 必须引入**可中止执行中调用的整体截止机制**，在 90 秒硬超时前终止仍在运行的探测、首次/重试 SSH 检查或 HTTP 检查并输出分类错误。
  - `scripts/ci/deployment-release.mjs` 中 `checkWorker()` 要求 `at > after`、`0 <= Date.now() - at <= 120_000`、`version === workerVersion`、`state === 'idle'`（`worker-live` 允许 `idle`/`running`/`waiting`/`checking`）、`discussion.commit === pinned`、`discussion.pinned === pinned`、`discussion.verified === true`；写操作 `acquire` / `release` 在 `BEGIN IMMEDIATE` 事务内原子校验 `owns(gate)`。第 55–64、99–108、146 行将 `owns(gate)`/`guard()`/`idle()` 与 `checkWorker()` 的全部校验失败统一以退出码 `1` 返回，且 `checkWorker()` 将尚未收到新心跳、`starting`/`blocked`、版本不符、锁定提交或 `verified` 不符收敛为同一条报错文案（`尚无本次发布后的就绪心跳，或执行器版本与讨论组锁定提交不一致`）；在不修改控制面的前提下，外层无法仅凭退出码区分「冷启动未就绪」与「版本/锁定提交持续不符」。
  - `scripts/ci/deploy-failure.mjs` 已定义 `DEPLOY_FAILURE_STAGES.health = '站点验收'`、`worker = '执行器验收'`，无需修改。
- **`discuss/worker.py` 与站点心跳接口**：
  - 当前 `VERSION = "1.25.0"`，`HEARTBEAT_SEC = int(os.environ.get("WORKER_HEARTBEAT_SEC", "60"))`。
  - `heartbeat_loop()` 目前为 `while True: self.heartbeat(); time.sleep(HEARTBEAT_SEC)`，启动即并发执行首次 `heartbeat()`（此时 `self.state` 为 `'starting'`），随后固定休眠 60 秒。
  - `main()` 启动流程依次执行 `isolation_blocked()` → `process_model_job()` → `check_shared_ready()` → `probe_readiness()` → 若 `self.state in ("starting", "blocked")` 则 `self.set_state("idle", "空闲，等待议题")`。**边界注意**：如果冷启动时队列恰有待办模型校验任务，`process_model_job()` 会在其 `finally` 中提前把 `self.state` 置为 `"idle"`，因此后续判断不能仅靠 `self.state in ("starting", "blocked")`，否则可能错过首次就绪唤醒。
  - 站点 `src/routes/topics.js` 的 `POST /internal/worker/heartbeat` 接收常规 JSON 快照且受全站兜底限流（远高于单次启动唤醒），无需改动站点代码。

### 3.2 安全边界与威胁模型

沿用个人单机自托管部署模型：凭据仅来自 GitHub Secrets，SSH 主机指纹校验（`StrictHostKeyChecking yes`）与 `BatchMode=yes` 保持不变。重试日志仅输出动作标签、尝试次数、退出码及经单行截断/去控字符处理的 stderr 摘要，不得回显凭据、环境变量或完整脚本内容。

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径 | 状态 | 关键函数 / 符号 / 章节 | 对应测试文件 |
|---|---|---|---|
| `deploy/release-guard.sh` | 已有修改 | 拟新增只读重试与 SSH 错误分类辅助函数；修改 `verify_running_image`、`verify_owned_release_health`、`verify_accepted_release`；保持 `release_stage`、`release_db`、`running_image_revision`、`finish_owned_release`（不重试） | `test/deployment-release.test.js` |
| `deploy/deploy.sh` | 只读对照（保持不改） | `rsh`、`warn`、`detect_remote`、`prepare_discuss_repo`、`cmd_deploy`（第 1138/1152 行调用 `running_image_revision`） | `test/deploy.test.js`、`test/deployment-release.test.js` |
| `discuss/worker.py` | 已有修改 | `VERSION`（`1.25.0` → `1.26.0`）、`Worker.__init__`、`Worker.heartbeat_loop`、`Worker.main`、拟新增 `threading.Event` 与唤醒辅助方法 | `discuss/test_worker.py`（经 `test/worker-python.test.js` 聚合）、`test/worker.test.js` |
| `docs/deployment.md` | 已有修改 | 发布验收重试与错误分类、SSH 可用性前提与运维建议、头部版本与更新历史 | `test/version.test.js` |
| `docs/discussion-worker.md` | 已有修改 | 执行器启动就绪心跳事件唤醒时机与单写者不变量、头部版本与更新历史 | `test/version.test.js` |
| `README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json` | 已有修改 | 站点版本同步为 `1.94.1`，执行器版本同步为 `1.26.0` | `test/version.test.js`、`npm run check:pre-merge` |
| `scripts/ci/deployment-release.mjs` | 控制面只读对照（不改） | `deploymentRelease`、`checkWorker`、`owns` | `test/deployment-release.test.js` |
| `scripts/ci/deploy-failure.mjs` | 控制面只读对照（不改） | `DEPLOY_FAILURE_STAGES`、`reportDeployFailure` | `test/deployment-release.test.js` |
| `scripts/ci/verify-deploy-issues.mjs` | 控制面只读对照（不改） | `main` 调用 `deploy.sh verify-release`（`timeout: 90_000`） | 无改动 |
| `.github/workflows/deploy.yml` | 控制面只读对照（不改） | `deploy.outputs.stage` 与 `report-deploy-failure` 的 `RELEASE_STAGE` 传递 | 无改动 |

### 4.2 只读 SSH 瞬时断连有界重试契约

#### 覆盖矩阵

| 调用点 / 函数 | 具体操作 | 是否带 stdin | 是否重试 | 退出码 `255` 处置 | 非 `255` 非零处置 |
|---|---|---|---|---|---|
| `verify_owned_release_health` | 首次 `verify_running_image` | 否 | 是（仅瞬时 `255`） | 重试耗尽或永久错误立即 `die`（SSH 失败） | 立即 `die`（镜像/健康不符） |
| `verify_owned_release_health` | 首次 `release_http_health`（本地 Node fetch） | 否 | 否 | 不适用 | 沿用既有 5 次启动探测，耗尽立即 `die`（站点 `/healthz` 失败） |
| `verify_owned_release_health` | `release_db check` | 是 | 是（仅瞬时 `255`） | 重试耗尽或永久错误立即 `die`（SSH 失败，不误报归属变化） | 立即 `die`（维护归属已变化） |
| `verify_owned_release_health` | `rsh 'systemctl is-active --quiet ai-sota-discuss.service'` | 否 | 是（仅瞬时 `255`） | 重试耗尽或永久错误立即 `die`（SSH 失败，不空等 18 轮） | 视为尚未活跃，按既有 `seq 1 18` 继续等待 |
| `verify_owned_release_health` | `release_db worker <after> <ver> <pinned>` | 是 | 是（仅瞬时 `255`） | 重试耗尽或永久错误立即 `die`（SSH 失败，不空等 18 轮） | 0 次 SSH 重试；stderr 命中维护归属/维护状态/在途议题异常立即 `die`；其余 `checkWorker` 统一退出码 `1` 保守交由既有 `seq 1 18` 继续观测，耗尽后 Fail-Closed `die` 保持维护（绝不放行） |
| `verify_owned_release_health` | 最终 `verify_running_image` | 否 | 是（仅瞬时 `255`） | `stage=health`，立即 `die`（SSH 失败） | `stage=health`，立即 `die`（镜像/健康不符） |
| `verify_owned_release_health` | 最终 `release_http_health`（本地 Node fetch） | 否 | 否 | 不适用 | `stage=health`，立即 `die`（站点 `/healthz` 失败） |
| `verify_accepted_release` | `verify_running_image` | 否 | 是（仅瞬时 `255`） | 立即 `die`（SSH 失败） | 立即 `die`（镜像/健康不符） |
| `verify_accepted_release` | `release_http_health`（本地 Node fetch） | 否 | 否 | 不适用 | 受 `verify-release` 整体 70s 截止约束（请求超时收紧为 `min(10s, rem)`），超限中止报预算耗尽，截止前失败立即 `die` |
| `verify_accepted_release` | `release_db accepted` | 是 | 是（仅瞬时 `255`） | 立即 `die`（SSH 失败） | 立即 `die`（验收记录无法确认） |
| `verify_accepted_release` | `rsh 'systemctl is-active --quiet ai-sota-discuss.service'` | 否 | 是（仅瞬时 `255`） | 立即 `die`（SSH 失败） | 立即 `die`（执行器服务不活跃） |
| `verify_accepted_release` | `release_db worker-live 0 <ver> <pinned>` | 是 | 是（仅瞬时 `255`） | 立即 `die`（SSH 失败） | 0 次 SSH 重试，无外层轮询，立即 `die`（执行器心跳不满足） |
| `finish_owned_release` | `release_db release` / `release_db accepted-baseline` | 是 | **否** | 写操作立即 `die`；基线维持既有告警置空降级 | 同左 |
| `detect_remote` | 远端探测 | 否 | **否** | 保持 **0 次重试** 与其他命令既有行为不变；仅在 `verify_accepted_release` 内调用时纳入 70s 执行中截止保护（跨越截止时间时主动中止并报预算耗尽，截止前失败保持原报错且不重试） | 同左 |
| 所有写/变更操作 | `acquire`、`backup`、`cp`/`mv`、`docker tag`、`compose up`、`releases` 追加等 | 按需 | **否** | 立即失败 | 立即失败 |

#### 瞬时错误双门禁判定

一次只读调用仅在同时满足以下三个条件时视为「瞬时 SSH 传输失败」并进入重试：

1. **退出码严格为 `255`**：任何 `1..254` 的退出码一律视为远端命令或业务/状态判定失败，不重试。
2. **未命中永久性 SSH 错误排除列表**（大小写不敏感匹配 stderr）：`Permission denied`、`Host key verification failed`、`REMOTE HOST IDENTIFICATION HAS CHANGED`、`Authentication failed`、`Too many authentication failures`、`Unable to negotiate`、`Bad configuration option`。命中任意一项立即返回 `255`，0 次重试。
3. **命中瞬时传输错误白名单**（大小写不敏感匹配 stderr）：`kex_exchange_identification`、`Connection reset by`、`Connection closed by`、`Connection timed out`、`Broken pipe`。未命中白名单（包括空 stderr 或未知错误）时按 Fail-Closed 处理，立即返回 `255`，0 次重试。

#### 单次业务判定、既有就绪轮询与 SSH 重试的三层边界

三层职责正交、互不越界：

1. **底层 SSH 传输重试层**：只处理命中双门禁的瞬时 `255`，对任何非 `255`（含退出码 `1`）和永久/未知 `255` 一律 0 次重试，原样透传退出码与 stderr。
2. **单次验收判定层**：`verify_running_image`（首次/最终/事后）、最终 `release_http_health`、`release_db check` 及 `verify_accepted_release` 全链路（含 `release_db worker-live`）均无外层轮询，任何业务/状态失败立即 `die`。
3. **既有就绪轮询层（仅 `verify_owned_release_health` 的 `seq 1 18`）**：每轮先 `release_db check`（非 `255` 立即 `die` 停止验收）；再查 `systemctl is-active`（非 `255` 视为尚未活跃继续等）；最后查 `release_db worker`——由于控制面 `scripts/ci/deployment-release.mjs` 保持不变且将全部失败统一返回退出码 `1`，采取保守分层策略：若 `release_db worker` 的 stderr 明确命中维护控制状态异常（`维护归属或代次已变化` / `现有维护状态无法确认` / `仍有正在讨论的议题`），立即 `die` 终止验收；其余不可区分的退出码 `1`（覆盖正常冷启动 `starting`/`blocked` 与持续版本/锁定提交不符）不做 SSH 重试，交由既有 18 轮有界窗口继续观测，若持续不合格则在窗口耗尽后 Fail-Closed `die` 保持维护并输出末次 stderr 摘要。确保归属变化即时停止、正常冷启动不被误杀、且任何不合格心跳绝不被放行。

#### 重试边界与不变量

- **重试单位与 stdin 语义**：辅助函数接收完整的只读命令及参数（例如 `rsh ...` 或 `release_db check`），每次尝试重新执行该命令。`release_db` 的 `< "$ROOT/scripts/ci/deployment-release.mjs"` 输入重定向位于函数体内，随每次尝试重新打开文件并送入远端，不在 `rsh` 内部缓存或重放 stdin。
- **有界上限与退避**：单次只读调用默认最多 4 次尝试（首次 + 3 次重试），重试间隔依次为 `2s`、`4s`、`6s`（累计退避 12 秒），覆盖故障实测的 6 秒 `MaxStartups` 限流窗口。
- **`verify-release` 整体时间预算（70 秒，含执行中截止保护）**：仅作用于 `verify_accepted_release`（不限制 `verify_owned_release_health` 的 85 秒执行器就绪窗口，也不改变 `deploy.sh` 其他命令）：
  - **整体截止时间**：在 `verify_accepted_release` 入口、`detect_remote` 执行前记录起始时刻，设定 `deadline = start + 70s`（相对 `verify-deploy-issues.mjs` 的 90 秒硬超时保留 20 秒安全余量，覆盖脚本启动、`RELEASE_URL` 解析与终止宽限）。
  - **执行中截止保护（in-flight deadline，核心闭环）**：`verify_accepted_release` 内每一个可能阻塞的步骤——包括 `detect_remote`（在受截止保护的子上下文中运行，保持 **0 次重试**，仅在成功时通过显式临时文件回传 `SUDO`/`DOCKER`，不改变 `detect_remote` 源码与其余调用点语义）、各只读检查（`verify_running_image`、`release_db accepted`、`systemctl is-active`、`release_db worker-live`）的**首次尝试与每次重试**，以及 `release_http_health`（`AbortSignal.timeout` 同步收紧为 `min(10s, rem)` 并受同一截止护栏约束）——均以当前剩余预算 `rem = deadline - now` 为上限执行。一旦执行跨越 `deadline`，立即终止正在执行的步骤及其子进程/进程组（`SIGTERM` + 有界宽限后 `SIGKILL` 兜底，避免孤儿 `ssh`/子进程滞留或占用管道，且不注册 `trap ... EXIT`），返回**专用预算耗尽状态**（严格区别于 SSH `255` 与非 `255` 业务失败）：不触发重试，立即 `die` 并输出明确分类错误（标明被中止的步骤名与 `verify-release` 70s 预算耗尽，不误报为镜像/验收记录/心跳业务失败）。截止前发生的普通错误保留原退出码、stderr 与既有分类/重试策略。
  - **步间预算闸门**：进入每个后续检查步骤（`verify_running_image`、`release_http_health`、`release_db accepted`、`systemctl is-active`、`release_db worker-live`）首次尝试前校验 `rem > 0`；若 `rem <= 0`，不再发起新连接，直接 `die` 并输出「`verify-release` 整体时间预算耗尽」明确失败信息。
  - **重试前预算闸门**：仅对可重试的瞬时 `255` 生效，准备执行退避 `delay` 并发起下一次重试前，校验剩余预算是否足以容纳退避与单次连接保留量（默认 `rem >= delay + 10s`，10 秒对应 `ConnectTimeout=10`；单测可按缩短预算同步缩放）；不足时不 sleep、不再发起新尝试，立即返回并输出「SSH 瞬时传输失败且 `verify-release` 时间预算不足，停止重试」及原始 stderr 摘要。
  - **步骤独立分类**：拆分 `verify_accepted_release` 原先 `&& ... || die` 的合并链路，使 `detect_remote`、`verify_running_image`、`release_http_health`、`release_db accepted`、`systemctl is-active`、`release_db worker-live` 各自清晰区分「整体时间预算耗尽（执行中中止/步间/重试前）」「SSH 传输或永久失败（`255`）」与「业务/健康/验收记录不满足（非 `255`）」。
- **禁止隐式额外握手**：低层只读重试辅助函数本身只做退避等待，**绝不在重试间隔中额外插入 `release_db check`**，既避免限流窗口内加倍 SSH 握手，也避免在 `verify_accepted_release`（维护已解除、`gate.mode === 'normal'`）中触发误报错。`verify_owned_release_health` 外层循环既有的 `release_db check` 继续享受只读重试，最终解锁仍由 `release_db release` 的 SQLite `BEGIN IMMEDIATE` 原子校验 `owns(gate)` 兜底。
- **输出流与退出码隔离**：重试辅助函数捕获子调用的 `stderr` 用于分类；成功后仅透传原始 `stdout` 与退出码 `0`；重试提示直接写入 `stderr`（不调用输出到 `stdout` 的 `warn()`）；失败时透传原 `stderr` 与真实退出码（特别是 `255`），避免与 `$(...)` 命令替换产生污染，也避免注册任何 `trap ... EXIT` 覆盖 `deploy.sh` 的导出目录清理。

### 4.3 `verify_running_image` 合并为单次远端只读命令

现实现的 3 次独立 `rsh` 合并为 **1 次只读远端 shell 命令**：

```sh
# 概念契约：本地先校验 [ -n "$DOCKER" ]，再将 $DOCKER（docker 或 sudo -n docker）展开入远端单次 POSIX sh 命令
img=$($DOCKER inspect --type container --format '{{.Image}}' ai-report-site) || exit 1
case "$img" in sha256:*) ;; *) exit 1 ;; esac
rev=$($DOCKER image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$img") || exit 1
health=$($DOCKER inspect --type container --format '{{.State.Health.Status}}' ai-report-site) || exit 1
printf '%s\n%s\n%s\n' "$img" "$rev" "$health"
```

- **权限与远端 shell 兼容**：本地调用前须校验 `[ -n "${DOCKER:-}" ]`（`verify_accepted_release` 在 `detect_remote` 后同样校验），`$DOCKER` 为空时以退出码 `1` 立即失败（0 次重试）；三条 `inspect` 统一复用 `$DOCKER`（适配无直接 Docker 权限、依赖 `sudo -n docker` 的部署账号）；远端命令仅使用 POSIX `sh` 语法，不依赖远端默认 shell 为 `bash`。
- **本地强校验不变**：重试辅助函数成功返回后，本地按换行解析（拒绝空输出、额外行或截断），逐项校验：镜像 ID 严格匹配 `^sha256:[0-9a-f]{64}$`、revision 严格等于 `$RELEASE_SHA`、健康状态严格等于 `healthy`。任一不满足时输出具体不符项并返回 `1`（不重试）。
- **退出码透明**：只有 SSH 传输失败返回 `255` 进入有界重试；远端 Docker 命令失败（如容器不存在）显式返回 `1`，与 SSH 故障清晰区分。
- **兼容保留**：`running_image_revision()` 保持现有实现与契约，继续服务 `deploy/deploy.sh` 切换前镜像核对。

### 4.4 执行器启动就绪心跳单线程事件唤醒

- **单写者不变量**：在 `Worker.__init__` 中新增 `threading.Event` 实例（如 `self._heartbeat_wake`）。`heartbeat_loop` 仍是唯一调用 `self.heartbeat()` 的线程，主线程绝不并发直接调用 `self.heartbeat()`。
- **循环结构**：`heartbeat_loop` 内固定为「`clear()` → `self.heartbeat()` → `wait(HEARTBEAT_SEC)`」，既确保等待期间被 `set()` 立即唤醒，也使唤醒后的下一轮自然重置 60 秒周期。
- **唤醒时机**：`main()` 在完成 `isolation_blocked()` → `process_model_job()` → `check_shared_ready()` → `probe_readiness()` 后：
  - 若 `self.state in ("starting", "blocked")`：置为 `("idle", "空闲，等待议题")` 并触发唤醒；
  - 若属于冷启动后首次完成上述就绪检查但因 `process_model_job()` 已在 `finally` 把状态置为 `"idle"`，通过一次性启动标记同样触发一次唤醒；
  - 稳态空闲轮询（已完成首次唤醒且未经过 `blocked`）不再触发唤醒，避免高频心跳。
- **关键竞态分析**：
  1. **常规时序**（首轮 `starting` 心跳已发出且线程正在 `wait(60)`）：主线程置 `idle` 后 `set()`，等待立即返回，数毫秒内发出合格 `idle` 心跳并重置 60 秒周期。
  2. **唤醒落在首轮心跳途中**（例如 `agent_versions()` 耗时期间主线程已就绪并 `set()`）：首轮 `heartbeat()` 完成后进入 `wait(60)`，因事件已置位而立即返回，下一轮 `clear()` 后紧接补发最新 `idle` 心跳，无并发乱序、无丢失唤醒、无重复并发拉起 `agent_versions()`。
  3. **唤醒早于首轮 `clear()`**：此时 `self.state` 在 `heartbeat_snapshot()` 读取前已为 `idle`，首轮心跳本身就会直接发出 `idle` 状态，不会产生延迟。
  4. **`blocked -> idle` 恢复**：因隔离或共享环境未就绪停留在 `blocked`，条件恢复后切入 `idle` 同样触发一次唤醒，无需干等 60 秒。
- **验收窗口核对**：`deploy/release-guard.sh` 的执行器等待循环维持 `seq 1 18`、间隔 5 秒（共 85 秒观测窗口），已大于默认 `HEARTBEAT_SEC=60` 秒。配合事件唤醒后，冷启动正常情况下数秒内即通过验收；即使冷启动极慢或单次唤醒心跳遇站点瞬态网络故障，仍可在窗口内等到后续周期的真实 `idle` 心跳，无需放宽任何心跳校验条件。
- **接口与契约兼容**：`POST /internal/worker/heartbeat` 字段集合、站点接收逻辑、`deployment-release.mjs` 校验条件及讨论组锁定提交均保持不变。

### 4.5 失败阶段与错误文案准确归属

- 在 `verify_owned_release_health()` 中，执行器验收循环结束后、最终独立镜像与健康核验开始前，显式调用 `release_stage health "最终核验实际部署提交及站点健康"`，直接复用 `scripts/ci/deploy-failure.mjs` 已有的 `DEPLOY_FAILURE_STAGES.health = '站点验收'`。
- 将原本合并在一行的 `verify_running_image && release_http_health || die "最终健康核验失败，保持维护"` 拆分为两步显式判定：镜像/容器核验失败时按返回码区分「SSH 传输失败」与「镜像提交或容器健康不符」；外部 `/healthz` 失败时明确报告「独立站点健康检查失败」。
- 最终 `stage` 输出为 `health`，`report-deploy-failure` 回写标题准确对应「人工发布未完成：站点验收」。

### 4.6 文档与版本同步

按项目版本规约，代码实施阶段同步以下文件（方案 PR 本身不修改）：

- 站点版本号：`1.94.0` → `1.94.1`（patch，同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）。
- 执行器版本号：`discuss/worker.py` `VERSION` 从 `1.25.0` → `1.26.0`（按 Issue 要求执行器版本按功能升位），同步写入 `README.md` 与 `CHANGELOG.md` 最新条目。
- 文档同步：`docs/deployment.md` 补充发布验收只读 SSH 有界重试上限、退避、失败分类、不重试范围及 SSH 可用性/fail2ban/MaxStartups 运维建议；`docs/discussion-worker.md` 补充启动就绪心跳单线程事件唤醒时机与不变量；两份文档头部项目版本更新至 `v1.94.1` 并更新日期。

## 5. 测试与验收

### 5.1 验收条件映射矩阵

| # | Issue 验收条件 | 验证方式与测试文件 | 核心断言要点 |
|---|---|---|---|
| 1 | `verify_owned_release_health` 与 `verify_accepted_release` 只读调用遇瞬时 `255` 按上限重试（含带 stdin 的 `release_db`），恢复后通过，超限保持维护；`verify_running_image` 合并为单次远端命令且三项校验不放松 | CI 自动：`test/deployment-release.test.js` | 前 N 次 `255` + 瞬时 stderr 后恢复通过；超限后精确执行 4 次失败并保持维护；带 stdin 的 `release_db` 每次重读完整脚本；`verify_running_image` 成功仅调 1 次 `rsh`，仅 `sudo -n docker` 可用时在 POSIX `/bin/sh` 下单次握手成功，`DOCKER=""` 零重试失败，镜像 ID/revision/health 任一不符立即失败；`verify-release` 在 70s 预算内恢复通过，重试前/步间预算不足或连接成功后远端命令阻塞、单步骤（`detect_remote` / 首次或重试只读 SSH / `/healthz`）跨越截止时间时主动终止子进程、0 次后续重试并明确报带步骤名的预算耗尽/SSH 分类错误 |
| 2 | 永久 SSH 错误、业务/健康/心跳/归属失败立即失败，不重试、不放行 | CI 自动：`test/deployment-release.test.js` | 永久 SSH 错误/未知 `255`、单次检查（`verify_running_image`、最终 `release_http_health`、`release_db check` 及 `verify_accepted_release` 的 `worker-live` 版本/锁定提交/过期/状态不符）均 0 次重试立即 `die`；`verify_owned_release_health` 中 `release_db worker` 命中维护归属/状态异常 stderr 时 0 次 SSH 重试且不进入下轮立即 `die`，`checkWorker` 统一退出码 `1` 场景下 0 次 SSH 重试、冷启动 `starting -> idle` 收敛通过、持续版本/锁定提交/起点不符则耗尽轮询窗口 Fail-Closed 保持维护且绝不放行 |
| 3 | 写操作（含 `release_db release`）、`detect_remote`、`finish_owned_release` 不自动重试；低层重试不额外插 `release_db check` | CI 自动：`test/deployment-release.test.js` | 注入 SSH `255` 后上述调用仅执行 1 次；低层重试期间 `release_db check` 调用计数为 0 |
| 4 | SSH 传输失败与状态失败文案可区分；最终独立镜像/健康核验失败 `stage` 为 `health` | CI 自动：`test/deployment-release.test.js` | `release_db check` 的 SSH `255` 不含「维护归属已变化」；执行器循环遇 `255` 立即报 SSH 失败而非心跳超时；`DISCUSS_ENABLED=true` 下最终核验失败时 `GITHUB_OUTPUT` 最终 `stage=health` |
| 5 | worker 就绪进入 `idle` 后经单线程事件唤醒立即上报合格心跳（远小于 60s），无并发乱序，周期节奏与字段不变，旧/未就绪/不符仍被拒 | CI 自动：`discuss/test_worker.py`、`test/worker.test.js`、`test/deployment-release.test.js` | 默认 60s 下数秒内上报 `idle` 心跳；首轮途中唤醒可紧接补发且并发深度 ≤ 1；冷启动经 `process_model_job` 与 `blocked -> idle` 均唤醒；稳态不重复唤醒；`deploymentRelease` 仍拒绝旧/未就绪/错版本心跳 |
| 6 | 确定性回归覆盖全场景，不依赖真实服务器故障或真实 sshd | CI 自动：`npm test` | 全部使用替身 `rsh`/假 `ssh` 脚本、本地 HTTP server 与合成 worker 线程，无外网/真实 sshd 依赖 |
| 7 | 文档、CHANGELOG 与版本号同步；无迁移、接口或回滚语义变化 | CI 自动：`test/version.test.js`、`npm run check:pre-merge`、`npm run check:sensitive` | 版本号一致、变更文档头部对齐、`schema_version` 与锁定提交未变、无敏感信息 |

### 5.2 CI 自动测试项

1. **`test/deployment-release.test.js`**（在临时目录提供假 `ssh` 可执行文件及替身 `rsh`，并加速测试内退避等待）：
   - 覆盖全部 5 类瞬时 stderr 特征（`kex_exchange_identification`、`Connection reset by peer`、`Connection closed by`、`Connection timed out`、`Broken pipe`）在前 1～3 次失败后恢复的场景，含带 stdin 的 `release_db` 只读动作。
   - 覆盖连续 4 次瞬时断连耗尽上限后失败、保持维护（不调用 `release_db release`）且报错归类为 SSH 传输失败。
   - 覆盖 `verify_running_image` 单次 `rsh` 合并调用，以及镜像 ID 非法、revision 不符、状态 `unhealthy`、输出行数异常 4 类负例零重试失败；增加**仅 `sudo -n docker` 可用**（模拟直接 `docker` 返回权限不足退出码 `1`、`sudo -n docker` 正常，并用 POSIX `/bin/sh` 执行远端命令）在 `verify_owned_release_health` 与 `verify_accepted_release` 均仅 1 次 `rsh` 握手成功的回归，以及 `DOCKER=""` 零重试失败用例。
   - 覆盖 `Permission denied`、`Host key verification failed`、空 stderr `255`、未知 stderr `255` 零重试失败。
   - 覆盖 `verify_owned_release_health` 执行器循环与 `verify_accepted_release` 的 `worker-live` 业务分支：`release_db check` / `systemctl is-active` / `release_db worker` 遇 SSH `255` 时立即报错且不误报「维护归属已变化」或空等 18 轮；`check` 业务非零立即报归属变化；`worker-live` 业务失败 0 次重试单次立即 `die`；`worker` 命中维护归属/状态/在途议题异常 stderr 时 0 次 SSH 重试且立即中止；`worker` 首轮 `starting` 后转 `idle` 收敛通过；`worker` 持续版本/锁定提交不符时 0 次 SSH 重试且耗尽 18 轮窗口 Fail-Closed 保持维护。
   - 新增**模拟耗时的 `verify-release` 整体截止与时间预算确定性边界测试**（使用缩短的测试预算及/或模拟单调时钟，无需真实等待 70 秒）：覆盖 ① 预算内恢复通过；② 重试前剩余预算不足时不再退避或重试，输出 SSH 瞬时 + 预算不足分类错误；③ 步间 `rem <= 0` 时直接中止后续步骤；④ **连接成功后远端命令持续阻塞跨越截止时间**（模拟前序重试已消耗大部分预算，后续 `release_db accepted` 连接成功不触发 `ConnectTimeout` 但远端阻塞超过剩余预算）：验证执行中调用及子进程在截止时刻被主动终止、无残留孤儿进程、0 次后续重试，且明确输出带步骤名的整体预算耗尽分类错误（不误报为验收记录不符、不拖到外层强杀）；⑤ **单个步骤直接跨越截止时间**：覆盖 `detect_remote` 内部多次串行 SSH 阻塞/累积跨越截止时间（同时验证截止前失败仍保持 0 次重试与原报错）、`verify_running_image` / `release_db worker-live` 首次尝试或重试尝试阻塞跨越截止时间，以及剩余预算 `< 10s` 时 `release_http_health` 在剩余预算处提前中止；⑥ `verify_owned_release_health` 不受 70s `verify-release` 预算与执行中截止限制影响。
   - 覆盖 `finish_owned_release`（`release_db release` 与 `accepted-baseline` 降级）、`detect_remote` 与典型写命令注入 SSH `255` 时仅调用 1 次。
   - 覆盖 `DISCUSS_ENABLED=true` 下最终 `verify_running_image` 失败与最终 `release_http_health` 失败均输出 `stage=health`，并验证 `reportDeployFailure` 对 `stage='health'` 输出「人工发布未完成：站点验收」。
   - 验证失败/重试提示不污染命令替换 `stdout`，且不覆盖既有 `trap EXIT`。
2. **`discuss/test_worker.py`**（由 `test/worker-python.test.js` 聚合运行）：
   - 保持 `HEARTBEAT_SEC=60`，验证启动完成检查从 `starting` 切入 `idle` 后唤醒 `heartbeat_loop`，远小于 60 秒即上报 `idle` 心跳。
   - 模拟首轮 `heartbeat()` 阻塞期间主线程就绪并唤醒，验证首轮返回后立刻紧接补发 `idle` 心跳，且并发进入 `heartbeat()` 的线程数始终 ≤ 1、`agent_versions()` 无并发重入。
   - 验证冷启动存在待办模型校验任务（`process_model_job` 先行将 `state` 置为 `idle`）与 `blocked -> idle` 恢复路径均触发一次就绪唤醒；稳态空闲轮询不重复唤醒；上报字段集合不变。
3. **`test/worker.test.js`**：
   - 使用默认 60 秒心跳周期启动真实站点 + `discuss/worker.py`，确认数秒内落库合格的 `state='idle'` 心跳并通过 `deploymentRelease(..., 'worker', ...)`；既有旧心跳、`starting`/`blocked`、版本/锁定提交/`verified !== true` 负例回归继续通过。
4. **门禁命令（代码阶段在隔离容器执行）**：`npm test`、`npm run check:sensitive`、`npm run check:pre-merge`。

### 5.3 部署前人工核验项与部署后观察项

- **部署前人工核验项**：**无新增**。Issue #369「维护者预核验」段既有的两项运维前置核验（① 服务器侧 SSH 防爆破加固且 `journalctl -u ssh` 不再丢弃 GitHub Actions Runner 连接；② 残留维护归属 `gha-52699789875-1` 已核验解除并恢复可发布基线）已在 Issue 中标记为 `- [x]`。请维护者在合并与发布前确认这两项在 Issue「维护者预核验」段保持 Markdown 复选框已勾选状态（未完成 `- [ ]`、完成后改为 `- [x]`）。
- **部署后观察项（不作为 `deploy-precheck` 前置卡点）**：本次版本受控发布完成后，在 GitHub Actions 日志核对执行器启动到首次 `state=idle` 心跳上报时延显著缩短（约数秒内），且 `releases` 与 `deployment_release_receipt` 正常登记并解除维护。

## 6. 风险与回滚

### 6.1 失败模式与缓释

| 失败模式 | 影响 | 缓释措施 |
|---|---|---|
| 服务器持续被扫描导致 `MaxStartups` 限流超过 12 秒重试窗口 | 发布验收重试耗尽后仍失败并保持维护 | 属预期 Fail-Closed 保护；代码重试仅降低瞬时误伤概率，根治依赖服务器侧 fail2ban/安全组/sshd 配置 |
| `verify-release` 慢超时或远端阻塞撞上控制面 90 秒硬超时被强杀 | 传输已恢复仍无法完成验收，或丢失分类错误 | 仅对 `verify_accepted_release` 设立闭环三层 70 秒整体截止保护（距 90s 保留 20s 余量）：覆盖 `detect_remote`、只读 SSH 首次/重试与 `/healthz` 的执行中强终止与子进程/进程组清理，配合步间闸门与重试前 `delay + 10s` 闸门提前停止并输出带步骤名的明确分类错误 |
| 非 root 部署用户无直接 Docker 权限或远端默认 `/bin/sh`（`dash`）不兼容 | 合并后的 `verify_running_image` 首次镜像检查即权限失败或语法报错并保持维护 | 沿用 `detect_remote` 探测出的 `$DOCKER`（`$DOCKER` 为空时直接退出码 `1`），远端命令严格采用纯 POSIX `sh` 语法，并用专项回归验证仅 `sudo -n docker` 可用与 `/bin/sh` 执行 |
| 误把永久 SSH 错误、业务错误或写操作纳入重试 | 掩盖真实故障或产生重复副作用 | 仅在显式只读白名单调用点使用辅助函数；双门禁要求退出码 `255` 且匹配瞬时白名单、排除永久黑名单；回归测试锁死 `release_db release`、`detect_remote`、`finish_owned_release` 仅执行 1 次 |
| Bash `set -e`、`warn()` 写 stdout 或 `trap EXIT` 冲突 | 吞掉退出码 `255`、污染 `$(...)` 解析值或破坏 `$DISCUSS_EXPORT` 清理 | 显式 `rc=0; cmd || rc=$?` 捕获退出码；重试日志写 stderr；临时文件用显式 `rm -f` 清理而不改 `trap`；在 `test/deployment-release.test.js` 覆盖 |
| `worker.py` 事件唤醒导致竞态或稳态高频心跳 | 乱序覆盖或增加站点请求压力 | 严格单写者（仅 `heartbeat_loop` 调 `self.heartbeat()`）；循环内先 `clear()` 再执行后 `wait(60)`；仅状态转换及冷启动首次就绪触发一次 `set()` |

### 6.2 回滚边界

本次改动无数据库迁移、无站点接口变化、无新依赖、无讨论组锁定提交变更。若上线后发现异常，按既有受控运维规程整体回退站点镜像与 `/opt/ai-sota-discuss/worker.py` 至 `v1.94.0`（执行器 `1.25.0`），保持维护并核对 `discuss-releases/<tag>.sha256` 组件摘要一致即可，无需恢复数据库备份。

### 6.3 需维护者确认的假设与决策点

1. **重试上限、退避与 `verify-release` 时间预算默认值**：方案默认最多 4 次尝试（首次 + 3 次重试），退避 `2s / 4s / 6s`（累计 12 秒），覆盖实测 6 秒限流窗口；`verify-release` 整体时间预算为 **70 秒**（相对控制面 90 秒硬超时保留 20 秒余量），单次重试前预留 **10 秒**（对应 `ConnectTimeout=10`）。如维护者期望调整上限、间隔或预算阈值，可在进入代码阶段前确认。
2. **执行器版本号升位口径**：按 Issue 正文「站点 patch 与执行器版本按功能升位」规划为站点 `v1.94.1`、执行器 `1.26.0`；若维护者倾向将执行器也按 patch 升为 `1.25.1`，代码阶段可直接对齐。

## 7. 实施顺序

预计总改动约 350–550 行（覆盖 `deploy/release-guard.sh`、`discuss/worker.py`、测试与文档），体量适中且验收链路紧密联动，规划为 **1 个可独立审校的 Code PR**，按以下 4 个小步提交：

1. **发布验收重试、执行中截止保护与阶段归属（`deploy/release-guard.sh`）**：实现只读 SSH 瞬时错误判定与有界重试辅助函数；为 `verify_accepted_release` 接入 70 秒整体截止机制（含覆盖 `detect_remote`、只读 SSH 首次/重试及 `/healthz` 的执行中强终止与子进程/进程组清理，以及步间、`delay + 10s` 重试前闸门），并拆分各步骤独立错误分类；合并 `verify_running_image` 为沿用 `$DOCKER` 的单次 POSIX `sh` 远端命令并保留三项强校验，接入 `verify_owned_release_health` 与 `verify_accepted_release` 的只读调用，按三层边界处理 `255` 传输失败、控制闸门异常与 `release_db worker` 统一退出码 `1`，并在最终健康核验前复用 `release_stage health`。
2. **执行器就绪心跳唤醒（`discuss/worker.py`）**：新增 `threading.Event` 与单线程唤醒机制，覆盖冷启动（含存在模型校验任务）与 `blocked -> idle` 恢复路径，升级 `VERSION` 至 `1.26.0`。
3. **自动化回归测试**：补充 `test/deployment-release.test.js`、`discuss/test_worker.py` 与 `test/worker.test.js` 覆盖全部正反例、仅 `sudo -n docker` 可用与 POSIX `/bin/sh`、`verify-release` 整体截止与时间预算边界（含连接成功后远端命令持续阻塞与单步骤跨越截止时间）、三层 `release_db worker`/`worker-live` 业务分支、写操作零重试、竞态与阶段归属断言。
4. **文档与版本同步**：更新 `docs/deployment.md`、`docs/discussion-worker.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`，执行 `npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge` 全部通过后提交评审。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下内部细节与架构及对外契约无关，交由代码阶段实现与单测直接敲定：

- `deploy/release-guard.sh` 中重试辅助函数与错误分类辅助函数的具体命名、临时 stdout/stderr 捕获实现；`verify_accepted_release` 执行中截止运行器的可移植实现（如 watchdog + 进程组 `SIGTERM`/`SIGKILL` 终止、专用超时退出码、`detect_remote` 经显式临时文件回传 `SUDO`/`DOCKER` 并 `rm -f` 清理而不注册 `trap EXIT`），以及测试 harness 中加速退避等待、模拟单调时钟与覆盖预算/预留量的内部注入钩子（不暴露到 `deploy.env`），须满足 §4.2 不变量与 §5.2 断言。
- 瞬时/永久 SSH stderr 正则匹配的精确大小写、空白与行边界写法（须满足 §4.2 白名单/黑名单及未知 stderr Fail-Closed 断言）。
- 非核心错误与重试警告的具体中文文案（须保证 SSH 传输失败、永久 SSH 失败、维护归属变化、镜像/容器健康不符、`/healthz` 失败、执行器服务/心跳不满足互相可区分）。
- `discuss/worker.py` 中 `threading.Event` 属性名、冷启动首次就绪唤醒标记变量写法，以及 `discuss/test_worker.py` 内的线程同步与收尾方式。
