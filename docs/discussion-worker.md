# 议题申请与讨论执行器

> 版本 v1.8.2 · 更新日期 2026-10-07 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

读者在站点提交议题，经邮箱校验与管理员审批后排队，由服务器上的讨论执行器按讨论组项目规约逐个完成多轮讨论；终稿经敏感信息审核后上架。端到端时序见[架构与流程 §2.2](architecture.md#22-议题讨论到上架)。

## 1. 议题状态流转

```mermaid
flowchart LR
  A[读者提交议题<br/>标题 + 说明≤1000 字符 + 邮箱] --> B[待邮箱校验]
  B -->|邮件链接或 6 位验证码| C[待审批]
  C -->|管理员拒绝<br/>邮件告知原因| R[未通过]
  C -->|管理员通过| Q[待讨论队列]
  Q -->|执行器领取<br/>同一时间只讨论一个| D[讨论中]
  D -->|阶段连续失败| F[讨论中断]
  F -->|管理员重新排队<br/>从中断阶段续做| Q
  D --> E[已完成<br/>仅提交人可见结果]
  E -->|管理员上架<br/>终稿进入待审核，按脱敏规则提交| P[已上架<br/>报告公开]
```

## 2. 站点侧

- 前台 `/topics` 列出通过审批之后的议题：标题、状态、排队位置、脱敏邮箱（如 `zh***@g***.com`）与时间；待审批的只显示数量，未通过、已取消与未校验的不公开。导航、首页与页脚均有入口。
- 提交后页面显示固定链接与 8 位访问码（验证邮件中也有一份）。凭访问码可查看议题说明、讨论进度、动态与讨论结果；未凭访问码只能看到概要。访问码错误按来源与议题双重限流；已校验议题不能再次通过验证码接口获取授权。遗忘时可申请把新访问码发到提交邮箱；发送成功后才切换凭据并撤销旧授权，发送失败保留原访问码与授权；同一议题的找回邮件串行发送。
- 防滥用：同一来源每小时最多提交 5 次；同一邮箱最多 3 个议题处于待校验或待审批；验证码 30 分钟有效、最多试错 5 次；来源限流只计验证码不匹配，已校验、过期和次数耗尽不计认证失败。验证邮件首次发送与成功重发合计最多 5 次；所有重发尝试（含 SMTP 失败）间隔至少 60 秒，每议题每小时最多 5 次、每来源每小时最多 20 次尝试，同一议题不并发发送。发送失败保留原验证码、验证链接和访问码及原有效期，不消耗成功发送额度；发送成功后才比较旧凭据和议题状态并切换，防止覆盖发送期间已完成的校验或删除。隐藏的蜜罐字段过滤机器人；未完成校验的申请 24 小时后自动删除。
- 后台“议题”页：按状态筛选，显示执行器在线状态、最近一次讨论组额度检查（三家额度与环境检查项）与三家 CLI 版本；详情页可通过、拒绝（须填写原因，邮件告知）、取消、重新排队、删除，查看讨论目录、阶段进度、全部动态（含仅后台可见的错误与邮件失败记录）与终稿。
- 上架：讨论完成后点“上架（进入审核）”，终稿进入既有的待审核流程（敏感信息检查、分类默认“讨论组共识”），勾选“提交后上架”即公开，并与议题关联；首次上架时邮件通知提交人。之后报告的版本、下架等与其他报告一致。
- 邮件：校验、通过、开始讨论、讨论完成、报告上架、拒绝、新访问码。所有议题邮件链接只使用显式配置的有效 `PUBLIC_URL`，不信任请求 Host、转发主机或历史 `public_base_url`。`public_base_url` 仅保留为历史地址记录，不作为链接来源。未配置或配置无效时，提交、重发和找回接口返回 503，发送前不写入申请或变更凭据；后台审批与讨论状态处理继续，通知停止发送并把配置原因记入后台。首次校验邮件发送失败时提示重试并删除该申请；其他通知发送失败只记入后台动态，不影响流程；若议题已被删除则只记录日志，失败记录自身的异常也被捕获。

## 3. 执行器（`discuss/worker.py`）

- 在部署服务器上以调度器用户（默认 `aidg-worker`）运行 systemd 服务 `ai-sota-discuss`；模型会话、CLI 检查与额度脚本以另一 UID 的模型用户（默认 `aidg`）运行，两者均不得属于 sudo、docker 等特权组。调度器只获准通过 root 所有的启动器切换到模型用户，启动器为会话设置 no-new-privileges。执行器只依赖 Python 3 标准库；经本机回环端口 `127.0.0.1:3080` 调用站点内部接口（令牌认证，Caddy 对外屏蔽 `/internal/`）。
- 讨论目录为讨论组项目下的 `debates/NNN-sota-<议题标识>/`，议题原文以“不可信数据”标记写入 `input/topic.md`。按规约分阶段推进：第 1 轮研讨 → 执笔初稿 → 第 2 轮复审 → 修订 → 第 3 轮复审 → 修订 →（第 3 轮后仍有阻塞项才进行）第 4 轮复审 → 修订 → Codex 终审与定稿。每个阶段是一次独立的 `claude -p` 会话，结果写入 `sota/stages/<阶段>.json`；会话日志写在调度器私有的状态目录 `~aidg-worker/.ai-sota-worker/logs/<讨论目录名>/`，不放在模型可写的讨论目录中。
- **额度**：额度判断由讨论组自己负责（其 `CLAUDE.md` 与 `scripts/quota-preflight.sh`，阈值也以脚本为准）。执行器在每个阶段开始前运行该脚本（完整检查：实时探测 Claude 与 Antigravity，各消耗极少量额度；不加 `--no-probe`，因为它会同时跳过 Claude 探测），结果存入讨论目录的 `sota/preflight.txt`，并按结论处理站点状态：退出码 0 直接开始；1（有风险）继续讨论，并在议题动态中记录风险明细（仅后台可见）；2（不建议开始，含 Claude 服务端已限流）把阶段标为“等待额度”，前台与后台显示不可用的模型、明细与脚本给出的恢复时间，每 30 分钟复查一次，恢复后自动继续。脚本除三家额度外还检查“席位配置”“插件配置”等讨论环境；若不建议开始是环境检查未通过所致（额度重置无法恢复），阶段标为“暂停”，前台只提示环境维护、不给出恢复时间，明细只记入仅后台可见的动态（同一问题只记一次），每 30 分钟复查，修复后自动继续。插件全局配置 `~/.claude-octopus/config/providers.json` 插件不会自动创建，部署时模型用户缺少该文件则以讨论组项目副本 `.claude/octopus-providers.json` 初始化（已存在不覆盖）。后台“议题”页显示最近一次检查的结论与各检查项明细。阶段执行中若因额度耗尽中断，稍后重新检查额度，恢复后从该阶段已有产物续做，不计入失败次数。
- **失败与恢复**：同一阶段非额度原因连续 2 次未完成，议题标记为“讨论中断”；管理员重新排队后从中断阶段继续，已完成的阶段不重做。管理员取消后，执行器在下一次心跳（1 分钟内）终止当前会话；取消后删除议题，内部接口返回 404 同样终止，临时网络故障则保留任务。每次模型侧运行（阶段会话、额度检查、CLI 版本与登录检查）都放在调度器创建的独立子 cgroup 中（systemd `Delegate=yes`），运行结束后无论成败都用 `cgroup.kill` 整组回收，用 `setsid`、`nohup` 或双重 fork 脱离会话的后台进程同样被清理，阶段产物只在回收之后读取。若 cgroup 未能确认清空（强杀超时或清理出错），本次产物不被采用，议题标记中断，执行器暂停领取新议题，每次领取前重试回收，全部回收后自动恢复；每次启动模型前，执行器先在调度器私有状态目录中把该阶段及其后各阶段记为失效（写入失败则不启动），回收确认并采用结果后才清除本阶段，终审的标记保留到终稿上传成功；因此即使清理失败后执行器重启，重新排队后这些阶段也必须重跑（含终审），不凭讨论目录里残留的完成结果跳过。任何阶段结果在仍有未回收模型进程时都不被采用。阶段超时或取消时先由限定启动器以模型 UID 向组内进程发 SIGTERM，30 秒后仍未退出则整组强杀。启动器核对自己确实位于分配的 cgroup 中，否则拒绝运行。执行器重启后继续处理“讨论中”的议题，讨论目录同时校验数据库 ID 与 publicId，避免删除后 ID 复用误接旧产物。终审结果必须明确 `passed=true` 才标记完成；未通过或缺少该字段则中断，不能进入终稿上架流程。
- **更新**：部署时执行器文件有变化，若它空闲则立即重启；若正在讨论则不打断，由它空闲时自行退出、systemd 重新拉起加载新版本（`--restart-worker` 可强制立即重启，当前阶段从头重做）。执行器需要 cgroup v2 统一层级与内核 5.14 以上（`cgroup.kill`），安装脚本与执行器启动时都会检查。
- **命令与阶段超时**：普通 Bash 命令默认 2 分钟；hook 为简单命令中明确执行 `scripts/orchestrate.sh council` 的调用补默认 2 小时，其他疑似调用 `orchestrate.sh`、`run-round.sh`、`codex` 或 `agy` 的命令未设置超时时，hook 拒绝并提示补充毫秒超时，上限 2 小时。此处采用宽匹配，包含相关名称的普通文本也可能要求补充超时；显式设置的有效超时保持不变。通过 Claude Code 的 `PreToolUse` hook 关闭 Bash 的默认标准输入（显式文件输入、管道与 heredoc 仍有效），限制超时并拒绝 Bash 工具的后台选项；阶段设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，关闭自动转后台，使命令超时后终止。Octopus 11.10.0 的研讨成员派发使用 shell 子进程和完成文件，不依赖 Claude 后台工具；提示词禁止无输入来源的 `cat`/`read` 等命令。该约束用于避免非交互流程挂起，不是安全沙箱。初稿默认 60 分钟，修订默认 90 分钟，研讨和复审 180 分钟，终审 120 分钟；可通过 systemd 环境变量 `DRAFT_STAGE_TIMEOUT_MIN`、`REVISION_STAGE_TIMEOUT_MIN`、`COUNCIL_STAGE_TIMEOUT_MIN`、`FINAL_STAGE_TIMEOUT_MIN` 调整，原有 `STAGE_TIMEOUT_MIN` 仍可统一覆盖所有阶段。超时尝试不采用其完成标记，清理模型进程后按失败重试，从保留的报告产物续做。
- **阶段内进度**：通过 `stream-json` 实时读取模型事件，每分钟刷新进度快照。前台显示本次执行时长、最近模型活动和快照更新时间；后台心跳另显示工具类型及工具执行时长。命令、参数、模型正文和本机路径只保留在调度器私有日志，不作为活动信息送到站点。活动沉默不会触发自动终止；worker 在线不等于模型有进展。页面刷新后可查看最新快照。逐字 `stream_event` 只更新时间，不落盘；完整事件按 JSONL 保存（单条解析上限 4 MiB，超限事件丢弃）。每个 stderr/JSONL 文件默认上限 8 MiB，达到上限后停止写入该文件，事件解析与活动刷新继续。日志默认保留 30 天、总容量上限 512 MiB，启动下一次会话前先按期限和容量淘汰最旧日志并为新日志预留空间；可通过 `WORKER_LOG_FILE_MB`、`WORKER_LOG_RETENTION_DAYS`、`WORKER_LOG_TOTAL_MB` 配置。确认主进程退出后最多排空输出 3 秒，随后回收残留进程，生产环境仍须确认 cgroup 清空才采用产物。后台工具耗时为心跳快照，最多滞后一个心跳周期。Claude Code 的流式输出、hook 和 Bash 超时变量分别见[官方说明](https://code.claude.com/docs/en/headless#stream-responses)、[hook 文档](https://code.claude.com/docs/en/hooks#pretooluse)和[环境变量文档](https://code.claude.com/docs/en/env-vars)；自动后台任务规则见[工具参考](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background)。升级 CLI 后可用已登录模型账号运行 `python3 scripts/check-claude-hook.py` 做一次真实兼容性自检（消耗一次短 Haiku 会话额度），验证 `updatedInput` 无需 `allow` 即被采用与显式 EOF 命令完成；部署将自检脚本安装到 `/opt/ai-sota-discuss/check-claude-hook.py`，完成时提示用模型账号在登录后执行；此检查不自动消耗部署额度。
- **模型侧环境变量**：启动器经 sudo 切换用户，sudo 会重置环境，服务级的代理等变量不会传给模型会话。需要的变量写在 root 所有、模型用户可读的 `/etc/ai-sota-discuss-agent.env`（每行 `KEY=VALUE`，首次部署生成带注释的空文件，之后保留修改），启动器逐行读取而不执行，并忽略 `DISCUSS_WORKER_TOKEN` 等站点凭据与 `PATH`、`HOME`。

## 4. 执行器可调参数

systemd 服务环境变量（`/etc/ai-sota-discuss.env` 与服务文件每次部署都会重新生成，覆盖值请写入 `systemctl edit ai-sota-discuss` 生成的 drop-in）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `STAGE_MAX_ATTEMPTS` | 2 | 同一阶段非额度原因的最大尝试次数，用尽后议题标记为“讨论中断” |
| `PREFLIGHT_RECHECK_MIN` | 30 | “等待额度”“暂停”（环境检查未通过）或额度耗尽后重新检查的间隔（分钟） |
| `WORKER_HEARTBEAT_SEC` / `WORKER_ACTIVITY_REPORT_SEC` | 60 / 60 | 心跳与阶段内进度快照的上报间隔（秒） |
| `CLAUDE_HOST_MODEL` | 空 | 主持会话使用的模型，传给 `claude --model`；空则用 CLI 默认 |
| `CLAUDE_BIN` | claude | Claude Code 命令 |
| `*_STAGE_TIMEOUT_MIN`、`STAGE_TIMEOUT_MIN` | 见上文 | 各类阶段的时间预算 |
| `WORKER_LOG_FILE_MB` / `WORKER_LOG_RETENTION_DAYS` / `WORKER_LOG_TOTAL_MB` | 8 / 30 / 512 | 私有会话日志的单文件上限、保留天数与总容量 |

`SOTA_API`、`DISCUSS_WORKER_TOKEN`、`DISCUSS_HOME`、`DISCUSS_AGENT_USER`、`WORKER_REQUIRE_UID_ISOLATION` 由部署脚本写入 `/etc/ai-sota-discuss.env`，不要手工修改。

## 5. 部署与启用

部署配置（`deploy/deploy.env`）：

| 配置 | 默认值 | 说明 |
|---|---|---|
| `SMTP_*`、`MAIL_FROM` | 空 | 发信服务，见[部署与运维 §5](deployment.md#5-环境变量)；不配置则议题申请入口关闭 |
| `DISCUSS_ENABLED` | false | true 时部署执行器（需要 root 或免密 sudo） |
| `DISCUSS_DIR` / `DISCUSS_USER` | 无（启用时必填）/ `aidg` | 服务器上的讨论组项目目录（建议放在 `/data` 下）与模型用户（CLI 登录仍在此账号）。项目目录的路径中不能有符号链接，各级父目录不能被模型用户修改（例如不能放在模型用户家目录下），安装脚本与执行器启动时都会检查 |
| `DISCUSS_WORKER_USER` | `aidg-worker` | 持有站点令牌的调度器账号，必须与模型账号使用不同 UID |
| `PUBLIC_URL` | HTTPS 时按域名生成 | HTTP 模式启用 SMTP 时必须提供真实对外源地址，或把 `DOMAIN` 写成 `http://站点域名`；`CHECK_URL` 只用于连通性检查，不作为邮件链接地址。部署时回显最终采用的邮件链接地址。部署在连接服务器前调用应用同一解析器，拒绝非法 IPv4/IPv6 字面量及越界端口，并规范化源地址；无本机 Node 时使用 Docker 的 `node:26.10.0-alpine` 校验镜像（首次可能拉取镜像），校验容器不联网且只读挂载必要文件。均未填写时部署脚本拒绝启用发信；直接运行站点则关闭议题发信接口，明确提示配置。启动日志区分“未配置”与“已设置但无效” |
| `DISCUSS_REPO_DIR` | 无 | 本机讨论组项目目录（相对路径按本项目根目录解析）；部署时上传其中已提交的规约、配置与脚本（不含 `debates/`、`poster/`），服务器上已有的讨论产物保留 |
| `DISCUSS_AGENTS_UPDATE` | true | 部署时检查并安装或升级 Claude Code、Codex、Antigravity 与 claude-octopus 插件；`--skip-agents` 可临时跳过 |

CLI 的安装与升级使用各自官方的安装脚本：Claude Code `https://claude.ai/install.sh`（升级用 `claude update`）、Codex `https://chatgpt.com/codex/install.sh`（同一脚本升级）、Antigravity `https://antigravity.google/cli/install.sh`（升级用 `agy update`）；插件来自 `https://github.com/nyldn/plugins.git` 的 `octo@nyldn-plugins`，规约要求 ≥ 11.9.2。

**首次启用后需要人工登录一次**（部署输出会列出尚未登录的 CLI；Claude Code 未登录时执行器不会领取议题）：

```bash
ssh <服务器>
sudo -iu aidg
claude                      # 按提示 /login；服务器无浏览器时复制链接到本机浏览器授权，再粘贴授权码
codex login --device-auth   # 设备码登录
agy                         # 按提示登录 Google 账号
```

启用后服务器上的相关文件：

```
/opt/ai-sota-discuss/                 执行器 worker.py、限定启动器、hook 自检脚本
/etc/systemd/system/ai-sota-discuss.service   systemd 服务（Delegate=yes）
/etc/ai-sota-discuss.env              内部接口令牌等（root 所有，权限 600，由 systemd 注入调度器）
/etc/ai-sota-discuss-agent.env        模型会话的代理等环境变量（首次生成空文件，之后保留修改）
/etc/sudoers.d/ai-sota-discuss        只允许调度器经启动器切换到模型用户
DISCUSS_DIR/                          讨论组项目（规约、脚本）；debates/ 下为各议题讨论产物，部署时保留
~aidg-worker/.ai-sota-worker/         调度器私有状态：会话日志、失效阶段记录
~aidg/                                模型用户家目录：三家 CLI 的登录资料
```

## 6. 安全边界

议题文本来自站外，模型会话以跳过权限确认的方式运行 Claude Code。人工审批与不可信数据提示仍是必要环节；模型用户与持有令牌的调度器使用不同 UID，模型不能读取调度器的 `/proc/<pid>/environ` 或私有家目录；启动器过滤站点凭据并设置 no-new-privileges。执行器启动时从 `/` 逐级以 `O_NOFOLLOW` 打开项目目录并固定其描述符，之后读写讨论目录都以该描述符为起点、逐级以 `O_NOFOLLOW` 打开每一级目录，只接受链接数为 1 的普通文件并经由文件描述符读写，模型放置的符号链接、FIFO 或硬链接不能让调度器替它读取或覆写其他文件；模型残留进程在每次运行后整组回收，不能跨阶段或跨议题常驻。部署时对讨论目录的权限修正以模型用户身份执行且只处理其自有文件。令牌在站点 `.env` 与 root 所有、权限 600 的 `/etc/ai-sota-discuss.env` 中保存，由 systemd 注入调度器。模型用户能访问自己的 CLI 登录资料与讨论产物；多个议题的产物共享同一模型 UID，未提供逐议题文件隔离。审批时请留意议题中是否夹带指令性内容。
