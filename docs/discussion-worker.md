# 议题申请与讨论执行器

> 版本 v1.13.1 · 更新日期 2026-10-10 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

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
- **研讨与复审的发起**：按讨论组规约，council 一律经讨论组入口 `scripts/council-run.sh` 发起；席位按讨论组的固定五席清单 `.claude/council-seats.json`（Claude 主主持与核验席，Codex 质疑席与第二主持，agy 顾问席），主持会话不传 `--persona`、`--members`。入口在归档临时目录构建插件副本并加载固定席位扩展，只接受讨论组已验证的 claude-octopus 版本（版本或上游源码摘要不符即拒绝启动，退出 3）。主持会话先用 `--check` 核对席位与机型（入口拒绝 `--dry-run`），每次运行用 `--archive-dir` 把归档放在议题目录的 `runs/` 下，再把正式产物复制到 `council-r1/`、`review-rN/`。各轮正式运行都带入口自己的 `--collect`：插件在投票席位的 APPROVE 不足两家模型时停在独立意见阶段（`status=partial`），只要投票席位的独立意见齐全且有效，入口按“意见收集完成”退出 0（`verdict.json` 的 `collected_only=true`），而不是判为研讨不完整。第 1 轮由此只收集意见，执笔阶段在没有综合稿时以各席原文为依据；复审轮则是“本轮未通过”：最终表决取独立意见阶段，强席位的异议作为阻塞项进入修订（阶段结果漏记时执行器同样按 `verdict.json` 补记），通过门槛不变。通过门槛由执行器在代码中强制：每轮复审核对后，只有入口判定确认研讨完整、插件法定人数满足且不是意见收集的轮次，才记为“达到法定人数”，意见收集轮与表决无法核对的轮次一律记为未达到；记录保存在调度器私有的状态目录（`review-quorum.json`，与失效阶段记录同处，模型不可写），阶段开始前先清除该阶段及之后各阶段的记录，读写失败时不启动、不采纳。第 3 轮未达到时，即使修订阶段写了 `need_next_round=false` 也进行第 4 轮；进入第 4 轮修订或终审前，最近一轮复审未达到时立即中断议题并写明原因（第 4 轮已是硬上限，修订与终审无法让议题通过，不再空跑）。中断时该轮复审及之后各阶段记为失效、法定人数记录清除，管理员重新排队后从该轮复审重新开始，上一次的结果不影响新一轮。为免席位被插件判为盲席（长篇且没有可在项目内核实的“路径:行号”引用即不计票），第 1 轮主持人先把议题整理为逐条编号的任务书 `sota/r1-brief.md`，复审以报告文件为材料，任务中要求各席按对应文件的“路径:行号”引用。阶段提示词写明入口退出码的处理：0 完成；1 额度有风险时加 `--accept-risk` 重跑一次（调度器已在阶段开始前完成额度检查并决定继续）；2 额度不建议开始时在阶段结果中标记 `quota_blocked`，调度器等额度恢复后重做本阶段，不计入失败次数；4 研讨不完整（带 `--collect` 时意见收集也未完成，原因见 `verdict.json` 的 `opinion_problems`，如投票席位被判盲席）时，按原因调整任务后换新归档目录重跑一次，仍为 4 才按失败处理；3 启动错误、5 超时或中断时按失败处理。直接调用插件的 `orchestrate.sh council` 不受讨论组配置与启动校验保障，结果不得作为通过依据，hook 一律拒绝。
- **复审表决核对**：插件 `summary.json` 的法定人数只反映独立作答阶段，互评、修订阶段的 REVISE 只在各席原文中。表决由讨论组入口解析（`scripts/lib/council-result.py`，严格格式与判定见讨论组 `CLAUDE.md`），写入归档的 `verdict.json`：`strong_objections` 为核验席、质疑席最终表决为异议的席位，`strong_unparsed` 为表决无法解析的强席位，两者非空或研讨不完整、深度为 quick 时 `passable=false`。第 2–4 轮复审完成后，执行器只读这些结构化字段，不解析席位原文。入口只在正式运行时创建归档并写出 `verdict.json`（`--check` 用 `rN-check-<序号>`，不计入），执行器读运行归档中的原件，不依赖主持人复制，且只认一个归档：本阶段最新一次正式运行（`runs/rN-<序号>/` 取序号最大的，没有时取 `review-rN/run/`）。复审阶段结果须用 `archive_dir` 声明采用的归档，声明的不是最新一次正式运行、或不是本阶段的正式运行归档时判为无法核对；该归档的 `verdict.json` 缺失、无法解析或没有结构化表决（如研讨不完整时入口只写出 `complete=false`）时同样判为无法核对，不回退到更早的运行或顶层副本，以免采用过时的通过结果。没有任何正式运行归档时才读 `review-rN/` 顶层的副本。入口列出的强席位在阶段结果的 `blocking` 中没有对应阻塞项时（逐项只看 `seat` 字段，按席位名、“核验席/质疑席”或 persona 匹配；`issue`、`location` 等正文提到席位名不算），执行器按 `verdict.json` 补记到阶段结果（`source: "worker"`，写回 `sota/stages/rN.json` 供修订阶段使用），并在仅后台可见的动态中告警；不重跑本阶段，也不因此中断议题。`passable=false` 的其他原因只记入后台动态。入口判定与补记内容写入 `sota/seat-verdicts/rN.json`；无法核对时，后台动态记一条错误级告警，写明原因，提醒人工对照各席原文确认（`critiques/`，意见收集轮为 `responses/`）；阶段结果照常采用，但该轮记为未达到法定人数（见下文的通过门槛）。
- **用量记录**：每个阶段前后各运行一次 `claude -p "/usage" --output-format json --setting-sources local`（CLI 内置命令，不消耗额度；与讨论组预检一致，在调度器新建的空目录中运行且只加载 local 设置，讨论组项目与用户级的 hooks 不随快照执行），与本阶段放行时的额度检查输出、宿主会话的模型（`init` 事件与 `modelUsage`）、用时、轮数和 API 等价成本一起写入讨论目录的 `sota/usage/<阶段>-<时间>-a<次>/`（`preflight.txt`、`claude-usage-pre.json`、`claude-usage-post.json`、`host.json`），后台动态记一行摘要，含 Claude 5 小时窗口与周窗口的前后变化；固定了宿主模型而会话报告的模型不一致时一并提示。额度为账号级数据，同一账号在其他机器上的使用也会计入差值。Codex 与 Antigravity 的额度取自下一阶段开始前的额度检查。快照失败不影响讨论；`WORKER_USAGE_SNAPSHOTS=0` 可关闭。执行器的 busy 标记覆盖模型会话、后置快照与结果采用，部署不会在阶段结果已写出、失效标记尚未清除时重启执行器。
- **额度**：额度判断由讨论组自己负责（其 `CLAUDE.md` 与 `scripts/quota-preflight.sh`，阈值也以脚本为准）。执行器在每个阶段开始前运行该脚本，不加 `--no-probe`（三家的首选查询均为 CLI 内置命令或账号级只读调用，不消耗额度；`--no-probe` 只跳过会消耗额度的兜底探测，首选查询失败时就无从判断）。脚本的文本输出存入讨论目录的 `sota/preflight.txt`；机器可读判定经 `QUOTA_RESULT_FILE` 写入 `sota/preflight.json`，额度、插件配置、席位配置分开定级，执行器按不可信数据校验后以它为准（判定文件缺失或无效时回退到解析文本输出）。按结论处理站点状态：退出码 0 直接开始；1（有风险）继续讨论，并在议题动态中记录风险明细（仅后台可见）；2 且只是额度不足（含 Claude 服务端已限流）时把阶段标为“等待额度”，前台与后台显示不可用的模型、明细与脚本给出的恢复时间，每 30 分钟复查一次，恢复后自动继续；2 且插件配置或席位配置不通过（额度重置无法恢复）时阶段标为“暂停”，前台只提示环境维护、不给出恢复时间，明细只记入仅后台可见的动态（同一问题只记一次），每 30 分钟复查，修复后自动继续；5（预检超时或被中断，额度未判定，讨论组入口同样会拒绝启动）时提示“额度检查未完成”并在复查间隔后重试，脚本超过执行器的硬上限 660 秒被终止时同样处理；其他退出码（如 3 参数无效）以及脚本无法启动（权限、启动器或解释器缺失等）按环境问题暂停。任何一种情况都不会在额度未判定时开始讨论。插件全局配置 `~/.claude-octopus/config/providers.json` 插件不会自动创建，部署时模型用户缺少该文件则以讨论组项目副本 `.claude/octopus-providers.json` 初始化（已存在不覆盖）。后台“议题”页显示最近一次检查的结论与各检查项明细。阶段执行中若因额度耗尽中断，稍后重新检查额度，恢复后从该阶段已有产物续做，不计入失败次数。
- **失败与恢复**：同一阶段非额度原因连续 2 次未完成，议题标记为“讨论中断”；管理员重新排队后从中断阶段继续，已完成的阶段不重做。管理员取消后，执行器在下一次心跳（1 分钟内）终止当前会话；取消后删除议题，内部接口返回 404 同样终止，临时网络故障则保留任务。每次模型侧运行（阶段会话、额度检查、CLI 版本与登录检查）都放在调度器创建的独立子 cgroup 中（systemd `Delegate=yes`），运行结束后无论成败都用 `cgroup.kill` 整组回收，用 `setsid`、`nohup` 或双重 fork 脱离会话的后台进程同样被清理，阶段产物只在回收之后读取。若 cgroup 未能确认清空（强杀超时或清理出错），本次产物不被采用，议题标记中断，执行器暂停领取新议题，每次领取前重试回收，全部回收后自动恢复；每次启动模型前，执行器先在调度器私有状态目录中把该阶段及其后各阶段记为失效（写入失败则不启动），回收确认并采用结果后才清除本阶段，终审的标记保留到终稿上传成功；因此即使清理失败后执行器重启，重新排队后这些阶段也必须重跑（含终审），不凭讨论目录里残留的完成结果跳过。任何阶段结果在仍有未回收模型进程时都不被采用。阶段超时或取消时先由限定启动器以模型 UID 向组内进程发 SIGTERM，30 秒后仍未退出则整组强杀。启动器核对自己确实位于分配的 cgroup 中，否则拒绝运行。执行器重启后继续处理“讨论中”的议题，讨论目录同时校验数据库 ID 与 publicId，避免删除后 ID 复用误接旧产物。终审结果必须明确 `passed=true` 才标记完成；未通过或缺少该字段则中断，不能进入终稿上架流程。
- **更新**：部署时执行器文件有变化，若它空闲则立即重启；若正在讨论则不打断，由它空闲时自行退出、systemd 重新拉起加载新版本（`--restart-worker` 可强制立即重启，当前阶段从头重做）。执行器需要 cgroup v2 统一层级与内核 5.14 以上（`cgroup.kill`），安装脚本与执行器启动时都会检查。
- **命令与阶段超时**：普通 Bash 命令默认 2 分钟；hook 为简单命令中执行讨论组入口 `scripts/council-run.sh` 的调用（含 `--check`）补默认 150 分钟（9000000 毫秒），晚于入口自身各阶段上限之和 8100 秒（席位计划 300、额度预检 600、正式运行 7200），入口超时时能先写出归档与退出码 5；其他疑似调用 `council-run.sh`、`orchestrate.sh`、`run-round.sh`、`codex` 或 `agy` 的命令未设置超时时，hook 拒绝并提示补充毫秒超时，上限 150 分钟。此处采用宽匹配，包含相关名称的普通文本也可能要求补充超时；显式设置的有效超时保持不变。通过 Claude Code 的 `PreToolUse` hook 关闭 Bash 的默认标准输入（显式文件输入、管道与 heredoc 仍有效），限制超时并拒绝 Bash 工具的后台选项；阶段设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，关闭自动转后台，使命令超时后终止。Octopus 11.10.0 的研讨成员派发使用 shell 子进程和完成文件，不依赖 Claude 后台工具；提示词禁止无输入来源的 `cat`/`read` 等命令。该约束用于避免非交互流程挂起，不是安全沙箱。初稿默认 60 分钟，修订默认 90 分钟，研讨和复审 180 分钟，终审 120 分钟；可通过 systemd 环境变量 `DRAFT_STAGE_TIMEOUT_MIN`、`REVISION_STAGE_TIMEOUT_MIN`、`COUNCIL_STAGE_TIMEOUT_MIN`、`FINAL_STAGE_TIMEOUT_MIN` 调整，原有 `STAGE_TIMEOUT_MIN` 仍可统一覆盖所有阶段。超时尝试不采用其完成标记，清理模型进程后按失败重试，从保留的报告产物续做。
- **阶段内进度**：通过 `stream-json` 实时读取模型事件，每分钟刷新进度快照。前台显示本次执行时长、最近模型活动和快照更新时间；后台心跳另显示工具类型及工具执行时长。命令、参数、模型正文和本机路径只保留在调度器私有日志，不作为活动信息送到站点。活动沉默不会触发自动终止；worker 在线不等于模型有进展。页面刷新后可查看最新快照。逐字 `stream_event` 只更新时间，不落盘；完整事件按 JSONL 保存（单条解析上限 4 MiB，超限事件丢弃）。每个 stderr/JSONL 文件默认上限 8 MiB，达到上限后停止写入该文件，事件解析与活动刷新继续。日志默认保留 30 天、总容量上限 512 MiB，启动下一次会话前先按期限和容量淘汰最旧日志并为新日志预留空间；可通过 `WORKER_LOG_FILE_MB`、`WORKER_LOG_RETENTION_DAYS`、`WORKER_LOG_TOTAL_MB` 配置。确认主进程退出后最多排空输出 3 秒，随后回收残留进程，生产环境仍须确认 cgroup 清空才采用产物。后台工具耗时为心跳快照，最多滞后一个心跳周期。Claude Code 的流式输出、hook 和 Bash 超时变量分别见[官方说明](https://code.claude.com/docs/en/headless#stream-responses)、[hook 文档](https://code.claude.com/docs/en/hooks#pretooluse)和[环境变量文档](https://code.claude.com/docs/en/env-vars)；自动后台任务规则见[工具参考](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background)。升级 CLI 后可用已登录模型账号运行 `python3 scripts/check-claude-hook.py` 做一次真实兼容性自检（消耗一次短 Haiku 会话额度），验证 `updatedInput` 无需 `allow` 即被采用与显式 EOF 命令完成；部署将自检脚本安装到 `/opt/ai-sota-discuss/check-claude-hook.py`，完成时提示用模型账号在登录后执行；此检查不自动消耗部署额度。
- **模型侧环境变量**：启动器经 sudo 切换用户，sudo 会重置环境，服务级的代理等变量不会传给模型会话。需要的变量写在 root 所有、模型用户可读的 `/etc/ai-sota-discuss-agent.env`（每行 `KEY=VALUE`，首次部署生成带注释的空文件，之后保留修改），启动器逐行读取而不执行，并忽略 `DISCUSS_WORKER_TOKEN` 等站点凭据与 `PATH`、`HOME`。

## 4. 执行器可调参数

systemd 服务环境变量（`/etc/ai-sota-discuss.env` 与服务文件每次部署都会重新生成，覆盖值请写入 `systemctl edit ai-sota-discuss` 生成的 drop-in）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `STAGE_MAX_ATTEMPTS` | 2 | 同一阶段非额度原因的最大尝试次数，用尽后议题标记为“讨论中断” |
| `PREFLIGHT_RECHECK_MIN` | 30 | “等待额度”“暂停”（环境检查未通过）或额度耗尽后重新检查的间隔（分钟） |
| `WORKER_HEARTBEAT_SEC` / `WORKER_ACTIVITY_REPORT_SEC` | 60 / 60 | 心跳与阶段内进度快照的上报间隔（秒） |
| `CLAUDE_HOST_MODEL` | 空 | 主持会话使用的模型，传给 `claude --model`；空则用 CLI 默认。由 `deploy.env` 的 `DISCUSS_HOST_MODEL` 写入，不要手工修改 |
| `WORKER_USAGE_SNAPSHOTS` | 1 | 置 0 时不在阶段前后保存 Claude 额度快照 |
| `CLAUDE_BIN` | claude | Claude Code 命令 |
| `*_STAGE_TIMEOUT_MIN`、`STAGE_TIMEOUT_MIN` | 见上文 | 各类阶段的时间预算 |
| `WORKER_LOG_FILE_MB` / `WORKER_LOG_RETENTION_DAYS` / `WORKER_LOG_TOTAL_MB` | 8 / 30 / 512 | 私有会话日志的单文件上限、保留天数与总容量 |
| `DISCUSSION_VERSION_FILE` | `/opt/ai-sota-discuss/discussion-group.json` | 部署记录的讨论组项目版本，见 §7 |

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
| `DISCUSS_REPO_REF` | 无（使用锁定的已验证提交） | 同步讨论组项目的指定提交或标签，也可用 `--discuss-ref` 指定；与锁定提交不同即为未验证版本，见 §7 |
| `DISCUSS_REPO_DIR` | 无 | 本机讨论组项目目录（相对路径按本项目根目录解析）；部署时上传其中已提交的规约、配置与脚本（不含 `debates/`、`poster/`），服务器上已有的讨论产物保留 |
| `DISCUSS_HOST_MODEL` | 空（示例为 `claude-opus-5-5`） | 讨论宿主会话（主持、执笔、修订与终审）使用的模型，部署时写入执行器的 `CLAUDE_HOST_MODEL`；留空沿用 Claude Code 默认模型（可能随账号或 CLI 版本变化），部署时提示未固定 |
| `DISCUSS_AGENTS_UPDATE` | true | 部署时检查并安装或升级 Claude Code、Codex、Antigravity，缺失时安装 claude-octopus 插件；`--skip-agents` 可临时跳过 |
| `DISCUSS_PLUGIN_UPDATE` | false | 部署时是否升级 claude-octopus 插件。讨论组的固定席位适配器只接受已验证的插件版本（版本或上游源码摘要不符即拒绝启动），默认保持当前版本；讨论组验证新版本后再临时设为 true 部署一次。每次部署结束都以模型用户运行讨论组入口的 `--check`（只让插件 dry-run 生成席位计划，不调用模型、不消耗额度）核对插件与适配器的兼容性，未通过时告警；执行器每个阶段前的额度检查也会因同样原因判为环境问题而暂停，修复后自动继续 |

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
/opt/ai-sota-discuss/                 执行器 worker.py、限定启动器、hook 自检脚本；discussion-group.json 记录同步的讨论组项目版本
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

**复审通过门槛的信任边界**：执行器把“复审轮是否达到插件法定人数”记在调度器私有的状态目录，模型不能改写这份记录；但记录的依据是讨论组入口写出的 `verdict.json`，它由模型用户运行的入口生成、位于模型可写的讨论目录。模型会话若伪造一份法定人数满足的判定，门槛会把该轮记为满足，结果相当于回到本门槛加入前、仅凭终审阶段 `passed` 判定通过的状态，不会比之前更宽松。因此这道门槛防误判，不防蓄意篡改；要防篡改，须由调度器自己运行或核验结果判定，不依赖模型可写目录中的文件，列为后续改进。

## 7. 与 AI-Discussion-Group 的版本配合

讨论组项目 [AI-Discussion-Group](https://github.com/zxq1002/AI-Discussion-Group)（私有仓库）负责规约、席位、模型配置与讨论脚本，可在本机独立使用；执行器只按约定调用它，不复制其规则。两个仓库之间的接口：

| 接口 | 讨论组项目一侧 | 执行器一侧 |
|---|---|---|
| 规约 | `CLAUDE.md`（成员、席位、轮次、表决与质量要求） | 每个阶段的主持会话遵守规约；执行器启动时检查该文件存在 |
| 额度与环境检查 | `scripts/quota-preflight.sh`：退出码 0/1/2/3/5，`QUOTA_RESULT_FILE` 机器可读判定 | 每个阶段开始前运行，按判定开始、记录风险、等待额度、暂停或重试，见 §3 |
| council 入口 | `scripts/council-run.sh`：`--check`、`--archive-dir`、`--accept-risk`，退出码 0–5，阶段上限合计 8100 秒 | 阶段提示词规定用法与退出码处理，hook 为入口补长超时并拒绝直接调用插件 council，见 §3 |
| 结构化表决 | `scripts/lib/council-result.py` 写入归档 `verdict.json` 的 `seat_verdicts`、`strong_objections`、`strong_unparsed`、`passable`、`not_passable_reasons` | 复审阶段结束后只读这些字段，强席位异议在阶段结果中漏记时补记，见 §3 |
| 插件配置 | `.claude/octopus-providers.json`（项目专用配置） | 部署时模型用户缺少全局插件配置则以它初始化 |

**版本固定**：AI-SOTA 仓库的 `discuss/discussion-group.lock` 记录已验证可配合的讨论组提交。部署时：

- 本机部署（`DISCUSS_REPO_DIR` 或 `--discuss-repo`）默认同步锁定的提交，与该仓库当前检出的分支无关，工作区修改也不会同步；本机仓库没有该提交时部署在连接服务器前中止，提示先 `git fetch`。
- GitHub Actions 部署按锁定文件检出讨论组项目；运行参数 `discuss_ref` 可指定其他版本。
- 指定其他版本（`DISCUSS_REPO_REF`、`--discuss-ref`、`discuss_ref`）视为未验证：部署前必须运行测试，兼容测试会针对该版本的真实脚本运行，不能与 `--skip-tests` 同用。
- 实际同步的版本写入服务器 `/opt/ai-sota-discuss/discussion-group.json`（提交、锁定提交、是否已验证、部署时间）。执行器随心跳上报，后台“议题”页显示提交与“已验证/未验证”标记；每个议题开始讨论时，在仅后台可见的动态中记录本次使用的版本。`./deploy/deploy.sh worker` 也会显示。本次部署未同步讨论组项目时保留原记录；从未同步过则显示“未记录”。

**兼容测试**（`discuss/test_discussion_compat.py`，`npm test` 会一并运行）：

- 契约样本（始终运行）：`discuss/fixtures/discussion-group/` 是在锁定版本上用替身 CLI 运行真实预检脚本得到的输出，覆盖可以开始、有风险、额度不足、全局插件配置缺失、用项目副本初始化全局配置、项目副本缺少核验席路由六种情况，校验执行器分别作出开始、记录风险后继续、等待额度、环境暂停的处理；另有用合成席位原文运行真实 `scripts/lib/council-result.py` 得到的 `verdict.json`（全部通过、核验席互评改投 REVISE、质疑席表决无法解析，以及意见收集：插件停在独立意见阶段、主持席改用备用主持），校验执行器的补记（意见收集时按独立作答阶段的异议补记）与意见收集判定；另校验退出码 5 的处理、判定文件的校验，以及阶段提示词与 hook 对入口的约定。
- 真实脚本（设置 `DISCUSSION_GROUP_DIR` 时运行；部署时自动指向即将同步的版本）：复制讨论组项目到临时目录，用替身 CLI 与替身插件运行其 `quota-preflight.sh` 和 `council-run.sh --check`，并用合成席位原文运行 `scripts/lib/council-result.py`，确认上述六种情况得到相同处理、检查项名称与样本一致、`verdict.json` 的结构化表决与意见收集判定与样本一致、入口接受 `--collect` 并拒绝 `--dry-run` 与等号参数、退出码表与超时预算符合执行器的假设，并核对插件配置副本的结构。替身拒绝任何正式运行，不发起真实研讨，不消耗额度。
- 部署门槛：设置 `DISCUSSION_GROUP_DIR` 时，本机缺少 `python3` 即判测试失败（不再跳过执行器与兼容测试）；`deploy.sh` 同步讨论组项目前也会检查 `python3`，缺少时在连接服务器前中止。
- 替身只模拟三家 CLI 的额度查询与插件的席位计划，不能证明真实 CLI、插件与模型服务的行为；真实环境的兼容性仍以部署后的首个议题为准。

**升级讨论组版本**：

1. 在讨论组仓库提交新版本后，于 AI-SOTA 仓库运行 `DISCUSSION_GROUP_DIR=<讨论组仓库> npm test`。
2. 失败时按失败项调整执行器（解析、提示词或超时）；检查项或输出格式有意变化时，用 `python3 discuss/test_discussion_compat.py --regenerate <讨论组仓库>` 重新生成样本，并核对差异。
3. 把 `discuss/discussion-group.lock` 的 `DISCUSSION_COMMIT` 与 `DISCUSSION_VERIFIED_AT` 改为新提交与日期，与样本一同提交；测试会校验样本来自锁定的提交。
4. 部署后在后台“议题”页确认讨论组项目版本显示为“已验证”。
