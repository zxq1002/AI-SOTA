# 议题申请与讨论执行器

> 版本 v1.31.0 · 更新日期 2026-10-29 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

读者在站点提交议题，经邮箱校验与管理员审批后排队，由服务器上的讨论执行器按讨论组项目规约逐个完成多轮讨论；终稿经敏感信息审核后上架。端到端时序见[架构与流程 §2.2](architecture.md#22-议题讨论到上架)。

## 1. 议题状态流转

```mermaid
flowchart LR
  A[读者提交议题<br/>标题 + 说明≤1000 字符 + 邮箱] --> B[待邮箱校验]
  B -->|邮件链接或 6 位验证码| C[待审批]
  C -->|管理员拒绝<br/>邮件告知原因与删除期限| R[未通过]
  R -->|提交人修改后重新提交<br/>管理员允许时，最多 2 次| C
  R -->|3 天内未重新提交<br/>或提交人删除| X[物理删除]
  C -->|提交人删除| X
  C -->|管理员通过| Q[待讨论队列]
  A2[后台报告再次提交审议<br/>保存当前版本全文快照] --> Q
  Q -->|执行器领取<br/>同一时间只讨论一个| D[讨论中]
  D -->|阶段连续失败| F[讨论中断]
  F -->|管理员重新排队<br/>从中断阶段续做| Q
  D --> E[已完成<br/>读者议题仅提交人可见<br/>报告再审议仅后台可见]
  E -->|管理员上架<br/>终稿进入待审核，按脱敏规则提交| P[已上架<br/>报告公开]
  E -->|报告再审议通过<br/>审核终稿且原版本未变化| V[暂存或更新原报告版本<br/>更新时归档旧版]
```

### 报告再次审议

后台 `/admin` 的报告列表与详情支持“再次提交审议”。管理员提交报告的最新版本（有暂存版本时为暂存版本，否则为当前版本）及可选的审议要求，站点在事务中保存完整 Markdown、报告标题、文档版本与站内版本的输入快照，创建新的 `report_review` 任务直接排队。每次再次审议保留独立记录，不复用之前的完成任务或讨论目录；快照来自已入库的报告内容，不使用上传原文。

再审议与读者议题共用执行器和既有通过门槛；输入原报告写入讨论目录的 `input/report.md`，每个阶段均要求基于原报告核实和修订，保留原标题与历史，递增文档版本号，终审复核相对原报告的修订差异。原报告和审议要求都按不可信数据处理。快照缺失时拒绝执行。所有再审议任务只在后台可见，包括公开报告的再审议；前台列表、详情、访问码与找回邮件接口均不暴露此类任务，不发送提交人邮件，提交与执行不依赖 SMTP 或 `PUBLIC_URL`；完成或中断后按后台通知设置提醒管理员。讨论执行器须已配置；离线时排队等待恢复。

通过后管理员从任务详情将终稿送入敏感信息审核，提交方式默认“暂存”：生成原报告的暂存版本，读者仍看到原版本，管理员可预览、修改或再次审议后上线；选“立即生效”时更新原报告并自动归档旧版。两种方式都保留原报告链接、上架状态、可见范围、口令与分组，分类及标签默认沿用；暂存时这些报告信息在上线时才生效。内容与当前版本一致时沿用已有去重规则，不生成重复版本。再审议终稿固定归入原报告，不能改投新报告或其他报告，也不能在待审核页直接编辑正文；需要改写时重新提交审议，脱敏处置仍按现有规则操作。

同一报告处于排队、讨论或通过待更新时禁止重复提交。生成待审终稿与实际提交时均比较原报告最新版本（有暂存版本时为暂存版本）与输入版本，出现新版本或新的暂存版本即拒绝应用；管理员可取消该审议，从最新版本重新提交。取消待更新审议只删除整数 ID、公开标识和再审议类型均匹配的待审稿，保留无关的遗留终稿。中断或取消后的重新排队仍使用原快照，原版本已经变化或有其他待处理审议时拒绝续做。

读者议题与报告再审议的终稿都保存任务公开标识，生成、查找和提交待审稿时同时核对整数 ID、公开标识和任务类型；只有创建时明确标记为再审议的草稿才进入原报告更新分支。原报告或原任务删除、整数 ID 重用后，旧终稿不能更新或关联到新任务。缺少公开标识的历史终稿拒绝提交，须从仍存在的原议题详情重新生成，不能仅凭整数编号补认身份。实现分别见 [`topics.js`](../src/services/topics.js)、[发布路由](../src/routes/topics.js)、[`commitDraft()`](../src/services/store.js) 与[执行器](../discuss/worker.py)。

前台排队位次按共用执行队列计算，包括后台再审议任务；相同排队时间按整数编号排序，与领取顺序一致。列表、详情与审批通知邮件说明部分任务仅后台可见；任何任务处于讨论中时，公开列表显示讨论组正在处理任务，不暴露后台任务标题、公开标识或内容。

## 2. 站点侧

- 前台 `/topics` 列出通过审批之后的议题：标题、状态、排队位置、脱敏邮箱（如 `zh***@g***.com`）与时间；待审批的只显示数量，未通过、已取消与未校验的不公开。导航、首页与页脚均有入口。
- 提交后页面显示固定链接与 8 位访问码（验证邮件中也有一份）。凭访问码可查看议题说明、讨论进度、动态与讨论结果；未凭访问码只能看到概要。访问码错误按来源与议题双重限流；已校验议题不能再次通过验证码接口获取授权。遗忘时可申请把新访问码发到提交邮箱；发送成功后才切换凭据并撤销旧授权，发送失败保留原访问码与授权；同一议题的找回邮件串行发送。
- 防滥用：同一来源每小时最多提交 5 次；同一邮箱最多 3 个议题处于待校验或待审批；验证码 30 分钟有效、最多试错 5 次；来源限流只计验证码不匹配，已校验、过期和次数耗尽不计认证失败。验证邮件首次发送与成功重发合计最多 5 次；所有重发尝试（含 SMTP 失败）间隔至少 60 秒，每议题每小时最多 5 次、每来源每小时最多 20 次尝试，同一议题不并发发送。发送失败保留原验证码、验证链接和访问码及原有效期，不消耗成功发送额度；发送成功后才比较旧凭据和议题状态并切换，防止覆盖发送期间已完成的校验或删除。隐藏的蜜罐字段过滤机器人；未完成校验的申请 24 小时后自动删除。
- 未通过与删除：管理员拒绝时须填写原因，并选择是否允许提交人修改后重新提交（默认允许；垃圾或越界议题可取消勾选）。允许时，提交人凭访问码在详情页修改标题与说明后重新提交，议题回到待审批并通知管理员，无需再次校验邮箱，链接与访问码不变；标题和说明均未修改时拒绝提交。每个议题最多重新提交 2 次，用完后再被拒即不可重提；重新提交计入同一邮箱 3 个待审名额。被拒前的标题、说明与拒绝原因按轮次存入 `topic_revisions`，后台详情页“历次提交”列出。未通过的议题自拒绝起保留 3 天，拒绝邮件与详情页按北京时间写明期限；期间未重新提交的由每 10 分钟一次的定时维护物理删除（议题、动态与历次版本一并删除，前后台均不可见），操作记录写入 `topic.expire`（含标题）；已过期限尚未清理的，前台按已删除处理。提交人也可随时删除待审批或未通过的议题（详情页展开“删除议题”后确认，同样物理删除，记 `topic.withdraw`）；通过审批之后的议题不能由提交人删除。管理员拒绝时的 `topic.reject` 操作记录（含标题与原因）按操作记录保留期保存，不随议题删除。
- 后台“议题”页：按状态筛选，显示执行器在线状态、最近一次讨论组额度检查（三家额度与环境检查项）与三家 CLI 版本；详情页可通过、拒绝（须填写原因，邮件告知；可选允许修改后重新提交）、取消、重新排队、删除，查看历次提交，查看讨论目录、阶段进度、全部动态（含仅后台可见的错误与邮件失败记录）与终稿。
- 上架：讨论完成后点“上架（进入审核）”，终稿进入既有的待审核流程（敏感信息检查、分类默认“讨论组共识”），勾选“提交后上架”即公开，并与议题关联；首次上架时邮件通知提交人。之后报告的版本、下架等与其他报告一致。
- 管理员通知：普通议题与报告再次审议完成或讨论中断后，复用“设置 → 通知设置”的 PushPlus 与管理员邮箱。通知只含标题、处理提示和后台任务链接；未配置有效 `PUBLIC_URL` 时省略链接。完成不等于已发布或更新报告，仍需管理员审核终稿；中断提示到后台查看原因。各渠道失败只记日志和内部动态，不影响状态保存；重复结果回调不重复通知，重新排队后再次完成或中断会重新通知。
- 邮件：校验、通过、开始讨论、讨论完成、报告上架、拒绝、新访问码。所有议题邮件链接只使用显式配置的有效 `PUBLIC_URL`，不信任请求 Host、转发主机或历史 `public_base_url`。`public_base_url` 仅保留为历史地址记录，不作为链接来源。未配置或配置无效时，提交、重发和找回接口返回 503，发送前不写入申请或变更凭据；后台审批与讨论状态处理继续，通知停止发送并把配置原因记入后台。首次校验邮件发送失败时提示重试并删除该申请；其他通知发送失败只记入后台动态，不影响流程；若议题已被删除则只记录日志，失败记录自身的异常也被捕获。

## 3. 执行器（`discuss/worker.py`）

- 在部署服务器上以调度器用户（默认 `aidg-worker`）运行 systemd 服务 `ai-sota-discuss`；模型会话、CLI 检查与额度脚本以另一 UID 的模型用户（默认 `aidg`）运行，两者均不得属于 sudo、docker 等特权组。调度器只获准通过 root 所有的启动器切换到模型用户，启动器为会话设置 no-new-privileges。执行器只依赖 Python 3 标准库；经本机回环端口 `127.0.0.1:3080` 调用站点内部接口（令牌认证，Caddy 对外屏蔽 `/internal/`）。
- 讨论目录为讨论组项目下的 `debates/NNN-sota-<议题标识>/`，议题原文以“不可信数据”标记写入 `input/topic.md`。按规约分阶段推进：第 1 轮研讨 → 执笔初稿 → 第 2 轮复审 → 修订 → 第 3 轮复审 → 修订 →（第 3 轮后仍有阻塞项才进行）第 4 轮复审 → 修订 → 定稿与 Codex 终审（终审由执行器发起，见下文）。每个阶段是一次独立的 `claude -p` 会话，结果写入 `sota/stages/<阶段>.json`；会话日志写在调度器私有的状态目录 `~aidg-worker/.ai-sota-worker/logs/<讨论目录名>/`，不放在模型可写的讨论目录中。
- **研讨与复审的发起**：按讨论组规约，council 一律经讨论组入口 `scripts/council-run.sh` 发起；席位按讨论组的固定五席清单 `.claude/council-seats.json`（Claude 主主持与核验席，Codex 质疑席与第二主持，agy 顾问席），主持会话不传 `--persona`、`--members`。入口在归档临时目录构建插件副本并加载固定席位扩展，只接受讨论组已验证的 claude-octopus 版本（版本或上游源码摘要不符即拒绝启动，退出 3）；插件来源默认为讨论组 `.claude/octopus-pin.json` 固定的副本（模型用户的 `~/.claude-octopus/pinned/<版本>-<提交前 12 位>/`，部署时安装，见 §5），不使用 Claude Code 插件市场的共享安装。阶段会话（主持、执笔、修订与终审的 `claude -p`）也停用插件市场安装的 `octo@nyldn-plugins`：执行器在 `--settings` 中写入 `"enabledPlugins": {"octo@nyldn-plugins": false}`，启动参数优先于用户设置（见 Claude Code 文档 [Plugin loading reference](https://code.claude.com/docs/en/plugins/loading#find-where-a-plugin-is-enabled)），只作用于阶段会话，服务器上交互使用的 `/octo` 不受影响。主持会话不需要插件的任何功能，停用后插件的会话注入、命令校验钩子与 `/octo:council` 等技能不再进入讨论，插件市场升级也不影响讨论。执行器从每个阶段会话的 init 事件读取实际加载的插件，记入 `sota/usage/<阶段>/host.json` 的 `init_plugins`；停用未生效时在后台动态记错误级告警，本阶段照常采用。主持会话先用 `--check` 核对席位与机型（入口拒绝 `--dry-run`），每次运行用 `--archive-dir` 把归档放在议题目录的 `runs/` 下，再把正式产物复制到 `council-r1/`、`review-rN/`。各轮正式运行都带入口自己的 `--collect`：插件在投票席位的 APPROVE 不足两家模型时停在独立意见阶段（`status=partial`），只要投票席位的独立意见齐全且有效，入口按“意见收集完成”退出 0（`verdict.json` 的 `collected_only=true`），而不是判为研讨不完整。第 1 轮由此只收集意见，执笔阶段在没有综合稿时以各席原文为依据；复审轮则是“本轮未通过”：最终表决取独立意见阶段，强席位的异议作为阻塞项进入修订（阶段结果漏记时执行器同样按 `verdict.json` 补记），通过门槛不变。通过门槛由执行器在代码中强制：每轮复审核对后，只有入口判定确认研讨完整、插件法定人数满足且不是意见收集的轮次，才记为“达到法定人数”，意见收集轮与表决无法核对的轮次一律记为未达到；记录保存在调度器私有的状态目录（`review-quorum.json`，与失效阶段记录同处，模型不可写），阶段开始前先清除该阶段及之后各阶段的记录，读写失败时不启动、不采纳。第 3 轮未达到时，即使修订阶段写了 `need_next_round=false` 也进行第 4 轮；进入第 4 轮修订或终审前，最近一轮复审未达到时立即中断议题并写明原因（第 4 轮已是硬上限，修订与终审无法让议题通过，不再空跑）。中断时该轮复审及之后各阶段记为失效、法定人数记录清除，管理员重新排队后从该轮复审重新开始，上一次的结果不影响新一轮。为免席位被插件判为盲席（长篇且没有可在项目内核实的“路径:行号”引用即不计票），第 1 轮主持人先把议题整理为逐条编号的任务书 `sota/r1-brief.md`，复审以报告文件为材料，任务中要求各席按对应文件的“路径:行号”引用。阶段提示词写明入口退出码的处理：0 完成；1 额度有风险时加 `--accept-risk` 重跑一次（调度器已在阶段开始前完成额度检查并决定继续）；2 额度不建议开始时在阶段结果中标记 `quota_blocked`，调度器等额度恢复后重做本阶段，不计入失败次数；4 研讨不完整（带 `--collect` 时意见收集也未完成，原因见 `verdict.json` 的 `opinion_problems`，如投票席位被判盲席）时，按原因调整任务后换新归档目录重跑一次，仍为 4 才按失败处理；3 启动错误、5 超时或中断时按失败处理。直接调用插件的 `orchestrate.sh council` 不受讨论组配置与启动校验保障，结果不得作为通过依据，hook 一律拒绝。
- **复审表决核对**：插件 `summary.json` 的法定人数只反映独立作答阶段，互评、修订阶段的 REVISE 只在各席原文中。表决由讨论组入口解析（`scripts/lib/council-result.py`，严格格式与判定见讨论组 `CLAUDE.md`），写入归档的 `verdict.json`：`strong_objections` 为核验席、质疑席最终表决为异议的席位，`strong_unparsed` 为表决无法解析的强席位，两者非空或研讨不完整、深度为 quick 时 `passable=false`。第 2–4 轮复审完成后，执行器只读这些结构化字段，不解析席位原文。入口只在正式运行时创建归档并写出 `verdict.json`（`--check` 用 `rN-check-<序号>`，不计入），执行器读运行归档中的原件，不依赖主持人复制，且只认一个归档：本阶段最新一次正式运行（`runs/rN-<序号>/` 取序号最大的，没有时取 `review-rN/run/`）。复审阶段结果须用 `archive_dir` 声明采用的归档，声明的不是最新一次正式运行、或不是本阶段的正式运行归档时判为无法核对；该归档的 `verdict.json` 缺失、无法解析或没有结构化表决（如研讨不完整时入口只写出 `complete=false`）时同样判为无法核对，不回退到更早的运行或顶层副本，以免采用过时的通过结果。没有任何正式运行归档时才读 `review-rN/` 顶层的副本。入口列出的强席位在阶段结果的 `blocking` 中没有对应阻塞项时（逐项只看 `seat` 字段，按席位名、“核验席/质疑席”或 persona 匹配；`issue`、`location` 等正文提到席位名不算），执行器按 `verdict.json` 补记到阶段结果（`source: "worker"`，写回 `sota/stages/rN.json` 供修订阶段使用），并在仅后台可见的动态中告警；不重跑本阶段，也不因此中断议题。`passable=false` 的其他原因只记入后台动态。入口判定与补记内容写入 `sota/seat-verdicts/rN.json`；无法核对时，后台动态记一条错误级告警，写明原因，提醒人工对照各席原文确认（`critiques/`，意见收集轮为 `responses/`）；阶段结果照常采用，但该轮记为未达到法定人数（见下文的通过门槛）。
- **终审**：定稿阶段的宿主会话只写出待审终稿 `final/<标题>-v1.0.md`、来源核实记录 `final/sources.md` 与阶段结果（`passed` 表示除终审外满足规约的通过门槛），不调用 Codex；hook 拒绝宿主会话执行 `codex exec` 与 `codex-review.sh`（只看各条简单命令实际执行的程序，参数与正文中的同名文字不算；这是防误用，不是安全边界）。随后执行器自己发起终审：
  - **比较基准**：第 2 轮复审开始前，执行器把执笔初稿的报告复制到调度器私有状态目录（`snapshots/`，按内容摘要寻址）并记录 SHA-256；之后讨论目录中的报告无论怎样改动，基准不变。建立快照失败时删除旧快照，终审以空文件为基准复核全文。
  - **材料**：执行器从讨论目录读取终稿与来源记录各一次，生成“送审快照 → 终稿”的统一差异，连同审查要求写入 `sota/final-review/<序号>/`（`final.md`、`diff.patch`、`request.md`、`base.md`、`sources.md`，报告再审议另有原报告 `original.md`）。
  - **发起**：以模型用户经限定启动器、在独立 cgroup 中运行部署时安装的只读副本 `/opt/ai-sota-discuss/discussion-scripts/codex-review.sh`（来自锁定提交的讨论组 `scripts/`，root 所有，模型用户不能改写；不运行项目目录中可被模型改写的脚本），按讨论组规约的调用约定传参。入口以 `codex exec --json --sandbox read-only` 运行，只把原始事件流写到标准输出；执行器持有管道，把事件流原样存入私有目录 `final-review/<讨论目录名>/`，上限 32 MiB，硬超时 3900 秒（入口自身 3600 秒）。
  - **判定**：只依据执行器持有的事件流，不读讨论目录中的任何结果或日志。身份为各份材料的 SHA-256；材料交付要求终稿、差异、审查要求与来源记录的每个非空行都出现在退出码为 0、且命令中写明该文件名的命令输出里（读取被截断、沙箱失败、只看了其他文件都不算交付）；Codex 只把长输出的首尾交给模型（见 [openai/codex#6476](https://github.com/openai/codex/pull/6476)），单次输出超过 256 行或 10 KiB 的不计入，入口的提示词为必读材料逐条列出 awk 分段读取命令（每段不超过 200 行、8 KB；不用 `nl`，它会吞掉只由 `\:` 组成的行），Codex 调整截断规则时须同步核对；表决取最后一条回复，按讨论组 `council-result.py` 的严格规则解析最后一个正文行 `VERDICT: APPROVE/REVISE/REJECT/BLOCK`，其前一行 `REQUIRES_COUNCIL: true/false/unknown` 为修订分类（缺失按 unknown；本版本只记录）。入口正常退出、交付完整、表决可解析为一次有效复核，表决为 APPROVE 才通过。派生结果写入私有目录；讨论目录只放展示副本 `review.json`、`review.md`，模型改写它们不影响判定。交付完整只证明材料到了模型面前，不证明模型理解了全文。
  - **结果处理**：表决为 REVISE、REJECT 或 BLOCK 时，把意见交回定稿阶段，宿主按意见改稿后执行器重新复核，最多 2 次，仍未通过则讨论中断，交管理员查看 `sota/final-review/` 中的意见。终稿为空或材料含 NUL（入口会拒绝）时在发起前直接中断；入口缺失或退出 3（参数、材料或环境错误）按环境问题暂停、定时复查；事件流或标准错误显示 Codex 额度耗尽时等待额度并重新检查后重做；其他失败（超时、退出 5 或 6、交付不完整、表决无法解析）按失败重试，连续 `STAGE_MAX_ATTEMPTS` 次后中断。
  - **上传**：终审通过后，执行器从讨论目录读取终稿一次，核对其 SHA-256 与终审时的终稿一致才上传这份内容；不一致（终审后被改动）即中断，重新排队后重新定稿并复核。终审的用量取自事件流的 token 计数，写入 `sota/usage/final-review-*/seats.json`。
- **用量记录**：每个阶段前后各运行一次 `claude -p "/usage" --output-format json --setting-sources local`（CLI 内置命令，不消耗额度；与讨论组预检一致，在调度器新建的空目录中运行且只加载 local 设置，讨论组项目与用户级的 hooks 不随快照执行），与本阶段放行时的额度检查输出、宿主会话的模型（`init` 事件与 `modelUsage`）、用时、轮数和 API 等价成本一起写入讨论目录的 `sota/usage/<阶段>-<时间>-a<次>/`（`preflight.txt`、`claude-usage-pre.json`、`claude-usage-post.json`、`host.json`），后台动态记一行摘要，含 Claude 5 小时窗口与周窗口的前后变化；固定了宿主模型而会话报告的模型不一致时一并提示。额度为账号级数据，同一账号在其他机器上的使用也会计入差值。Codex 与 Antigravity 的额度取自下一阶段开始前的额度检查。每次阶段尝试（成功、失败、超时与重试都记）结束后，执行器另以模型用户在独立 cgroup 中运行只读采集脚本 `/opt/ai-sota-discuss/usage_collect.py`（超时 120 秒），汇总本次尝试时间窗内服务器上 Claude Code（`~/.claude/projects/`，按消息 ID + 请求 ID 去重）与 Codex（`~/.codex/sessions/`，取累计用量的窗内增量）的会话记录，按会话归属：宿主会话（init 事件的会话 ID）；席位（插件为每次席位调用建立临时工作目录 `octopus-consultative.<属主进程号>.<随机数>.<6 位>/workspace`，属主是负责派发该席位的 shell，在调用期间一直存在；执行器在阶段会话运行期间每秒记录一次本次尝试 cgroup 中的进程号，属主进程号出现过的才归属本议题，按讨论组固定席位清单的模型标注席位，本次尝试只有一个新归档时标注归档）；同一账号同期的其他研讨不在这个 cgroup 中，无论其正文或工具输出出现什么都不会被认领，与取不出属主进程号的会话一起单列为“未能证明归属”，不计入（会话记录中是否出现当前讨论目录名只作为线索记录）；讨论目录内的其他会话（位于当前议题目录下）；以及与讨论无关的同期会话（不计入）。Claude 按官方单价（[Pricing](https://platform.claude.com/docs/en/about-claude/pricing)，2026-10-21 核对，按模型、生效日期维护，5 分钟与 1 小时缓存写入分开计价，未拆分 TTL 的旧记录按 1 小时单价估算并注明）计算 API 等价成本，宿主成本与 Claude Code 自报的 `total_cost_usd` 对账；Codex 没有登记单价，只记 token，合计只取输入加输出（缓存输入、推理输出分别是二者的分项，不重复相加）。账号额度变化单列为“同期账号变化”（账号级，含同一账号在其他设备上的使用），快照缺失、跨过重置（重置时间变化超过 5 分钟或用量下降；`/usage` 对同一窗口给出的重置时间有 1 分钟左右的抖动，如 8:19am 与 8:20am，按时间比较，不按文字）、任一端取不到重置时间、有同期会话或未能证明归属的席位会话、采集失败或不完整（读取失败、超过扫描上限）时不算净消耗。结果写入同目录的 `seats.json`，后台动态的用量摘要追加各席位成本。采集结果按不可信数据校验；Antigravity 没有本机会话记录，不在采集范围内。快照与采集失败不影响讨论；`WORKER_USAGE_SNAPSHOTS=0` 可同时关闭两者。执行器的 busy 标记覆盖模型会话、后置快照、结果采用与执行器发起的终审，部署不会在阶段结果已写出、失效标记尚未清除时重启执行器。
- **额度**：额度判断由讨论组自己负责（其 `CLAUDE.md` 与 `scripts/quota-preflight.sh`，阈值也以脚本为准）。执行器在每个阶段开始前运行该脚本，不加 `--no-probe`（三家的首选查询均为 CLI 内置命令或账号级只读调用，不消耗额度；`--no-probe` 只跳过会消耗额度的兜底探测，首选查询失败时就无从判断）。脚本的文本输出存入讨论目录的 `sota/preflight.txt`；机器可读判定经 `QUOTA_RESULT_FILE` 写入 `sota/preflight.json`，额度、插件配置、席位配置分开定级，执行器按不可信数据校验后以它为准（判定文件缺失或无效时回退到解析文本输出）。按结论处理站点状态：退出码 0 直接开始；1（有风险）继续讨论，并在议题动态中记录风险明细（仅后台可见）；2 且只是额度不足（含 Claude 服务端已限流）时把阶段标为“等待额度”，前台与后台显示不可用的模型、明细与脚本给出的恢复时间，每 30 分钟复查一次，恢复后自动继续；2 且插件配置或席位配置不通过（额度重置无法恢复）时阶段标为“暂停”，前台只提示环境维护、不给出恢复时间，明细只记入仅后台可见的动态（同一问题只记一次），每 30 分钟复查，修复后自动继续；5（预检超时或被中断，额度未判定，讨论组入口同样会拒绝启动）时提示“额度检查未完成”并在复查间隔后重试，脚本超过执行器的硬上限 660 秒被终止时同样处理；其他退出码（如 3 参数无效）以及脚本无法启动（权限、启动器或解释器缺失等）按环境问题暂停。`PREFLIGHT_SCOPED=1` 时按阶段确定检查范围：执笔与修订阶段传 `--providers claude`，定稿阶段（宿主用 Claude、终审用 Codex）传 `--providers claude,codex`，研讨与复审调用三家、不传；判定文件的 `providers` 须恰为请求的集合（缺失、空值、重复或未知名称都不放行），范围外的额度项不采用。指定范围却拿不到相符的判定时（如旧版脚本把未知参数当作退出 2）按环境问题暂停，不误判为额度不足。该开关须在锁定的讨论组版本支持 `--providers` 后再打开。任何一种情况都不会在额度未判定时开始讨论。插件全局配置 `~/.claude-octopus/config/providers.json` 插件不会自动创建，部署时模型用户缺少该文件则以讨论组项目副本 `.claude/octopus-providers.json` 初始化（已存在不覆盖）。后台“议题”页显示最近一次检查的结论与各检查项明细。阶段执行中若因额度耗尽中断，稍后重新检查额度，恢复后从该阶段已有产物续做，不计入失败次数。
- **失败与恢复**：同一阶段非额度原因连续 2 次未完成，议题标记为“讨论中断”；管理员重新排队后从中断阶段继续，已完成的阶段不重做。管理员取消后，执行器在下一次心跳（1 分钟内）终止当前会话；取消后删除议题，内部接口返回 404 同样终止，临时网络故障则保留任务。每次模型侧运行（阶段会话、额度检查、CLI 版本与登录检查）都放在调度器创建的独立子 cgroup 中（systemd `Delegate=yes`），运行结束后无论成败都用 `cgroup.kill` 整组回收，用 `setsid`、`nohup` 或双重 fork 脱离会话的后台进程同样被清理，阶段产物只在回收之后读取。若 cgroup 未能确认清空（强杀超时或清理出错），本次产物不被采用，议题标记中断，执行器暂停领取新议题，每次领取前重试回收，全部回收后自动恢复；每次启动模型前，执行器先在调度器私有状态目录中把该阶段及其后各阶段记为失效（写入失败则不启动），回收确认并采用结果后才清除本阶段，终审的标记保留到终稿上传成功；因此即使清理失败后执行器重启，重新排队后这些阶段也必须重跑（含终审），不凭讨论目录里残留的完成结果跳过。任何阶段结果在仍有未回收模型进程时都不被采用。阶段超时或取消时先由限定启动器以模型 UID 向组内进程发 SIGTERM，30 秒后仍未退出则整组强杀。启动器核对自己确实位于分配的 cgroup 中，否则拒绝运行。执行器重启后继续处理“讨论中”的议题，讨论目录同时校验数据库 ID 与 publicId，避免删除后 ID 复用误接旧产物。定稿阶段结果须明确 `passed=true`、执行器发起的终审须通过且终稿摘要与终审时一致，才标记完成；否则中断，不能进入终稿上架流程。
- **更新**：部署时执行器文件有变化，若它空闲则立即重启；若正在讨论则不打断，由它空闲时自行退出、systemd 重新拉起加载新版本。系统库升级同理：Ubuntu 24.04 起 needrestart 默认在升级后（含每日自动升级）自动重启仍在使用旧库的服务，会打断进行中的阶段并使其从头重做（2026-10-22 实测：`liblzma5` 安全更新后执行器被重启；Python 的 `shutil` 会加载该库）。部署写入 `/etc/needrestart/conf.d/ai-sota-discuss.conf`，让 needrestart 不自动重启执行器；执行器空闲时检查自身是否仍在使用已被替换的系统文件（`/proc/self/maps` 中标为已删除的 `/usr`、`/lib` 文件），有则退出由 systemd 拉起，安全更新在下一次空闲时生效。每个阶段的模型进程都是新启动的，直接使用新库（`--restart-worker` 可强制立即重启，当前阶段从头重做）。执行器需要 cgroup v2 统一层级与内核 5.14 以上（`cgroup.kill`），安装脚本与执行器启动时都会检查。
- **命令与阶段超时**：普通 Bash 命令默认 2 分钟；hook 为简单命令中执行讨论组入口 `scripts/council-run.sh` 的调用（含 `--check`）补默认 150 分钟（9000000 毫秒），晚于入口自身各阶段上限之和 8100 秒（席位计划 300、额度预检 600、正式运行 7200），入口超时时能先写出归档与退出码 5；其他疑似调用 `council-run.sh`、`orchestrate.sh`、`run-round.sh`、`codex` 或 `agy` 的命令未设置超时时，hook 拒绝并提示补充毫秒超时，上限 150 分钟。此处采用宽匹配，包含相关名称的普通文本也可能要求补充超时；显式设置的有效超时保持不变。通过 Claude Code 的 `PreToolUse` hook 关闭 Bash 的默认标准输入（显式文件输入、管道与 heredoc 仍有效），限制超时并拒绝 Bash 工具的后台选项；阶段设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，关闭自动转后台，使命令超时后终止。Octopus 11.10.0 的研讨成员派发使用 shell 子进程和完成文件，不依赖 Claude 后台工具；提示词禁止无输入来源的 `cat`/`read` 等命令。该约束用于避免非交互流程挂起，不是安全沙箱。初稿默认 60 分钟，修订默认 90 分钟，研讨和复审 180 分钟，定稿 120 分钟（执行器发起的终审另有 3900 秒硬上限）；可通过 systemd 环境变量 `DRAFT_STAGE_TIMEOUT_MIN`、`REVISION_STAGE_TIMEOUT_MIN`、`COUNCIL_STAGE_TIMEOUT_MIN`、`FINAL_STAGE_TIMEOUT_MIN` 调整，原有 `STAGE_TIMEOUT_MIN` 仍可统一覆盖所有阶段。超时尝试不采用其完成标记，清理模型进程后按失败重试，从保留的报告产物续做。
- **阶段内进度**：通过 `stream-json` 实时读取模型事件，每分钟刷新进度快照。前台显示本次执行时长、最近模型活动和快照更新时间；后台心跳另显示工具类型及工具执行时长。命令、参数、模型正文和本机路径只保留在调度器私有日志，不作为活动信息送到站点。活动沉默不会触发自动终止；worker 在线不等于模型有进展。页面刷新后可查看最新快照。逐字 `stream_event` 只更新时间，不落盘；完整事件按 JSONL 保存（单条解析上限 4 MiB，超限事件丢弃）。每个 stderr/JSONL 文件默认上限 8 MiB，达到上限后停止写入该文件，事件解析与活动刷新继续。日志默认保留 30 天、总容量上限 512 MiB，启动下一次会话前先按期限和容量淘汰最旧日志并为新日志预留空间；可通过 `WORKER_LOG_FILE_MB`、`WORKER_LOG_RETENTION_DAYS`、`WORKER_LOG_TOTAL_MB` 配置。确认主进程退出后最多排空输出 3 秒，随后回收残留进程，生产环境仍须确认 cgroup 清空才采用产物。后台工具耗时为心跳快照，最多滞后一个心跳周期。Claude Code 的流式输出、hook 和 Bash 超时变量分别见[官方说明](https://code.claude.com/docs/en/headless#stream-responses)、[hook 文档](https://code.claude.com/docs/en/hooks#pretooluse)和[环境变量文档](https://code.claude.com/docs/en/env-vars)；自动后台任务规则见[工具参考](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background)。升级 CLI 后可用已登录模型账号运行 `python3 scripts/check-claude-hook.py` 做一次真实兼容性自检（消耗两次短 Haiku 会话额度），验证 `updatedInput` 无需 `allow` 即被采用与显式 EOF 命令完成，并按阶段会话的同一 `--settings` 启动会话、核对 init 事件中没有应停用的插件；部署将自检脚本安装到 `/opt/ai-sota-discuss/check-claude-hook.py`，完成时提示用模型账号在登录后执行；此检查不自动消耗部署额度。
- **模型侧环境变量**：启动器经 sudo 切换用户，sudo 会重置环境，服务级的代理等变量不会传给模型会话。需要的变量写在 root 所有、模型用户可读的 `/etc/ai-sota-discuss-agent.env`（每行 `KEY=VALUE`，首次部署生成带注释的空文件，之后保留修改），启动器逐行读取而不执行，并忽略 `DISCUSS_WORKER_TOKEN` 等站点凭据与 `PATH`、`HOME`。

## 4. 执行器可调参数

systemd 服务环境变量（`/etc/ai-sota-discuss.env` 与服务文件每次部署都会重新生成，覆盖值请写入 `systemctl edit ai-sota-discuss` 生成的 drop-in）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `STAGE_MAX_ATTEMPTS` | 2 | 同一阶段非额度原因的最大尝试次数，用尽后议题标记为“讨论中断” |
| `PREFLIGHT_RECHECK_MIN` | 30 | “等待额度”“暂停”（环境检查未通过）或额度耗尽后重新检查的间隔（分钟） |
| `WORKER_HEARTBEAT_SEC` / `WORKER_ACTIVITY_REPORT_SEC` | 60 / 60 | 心跳与阶段内进度快照的上报间隔（秒） |
| `CLAUDE_HOST_MODEL` | 空 | 主持会话使用的模型，传给 `claude --model`；空则用 CLI 默认。由 `deploy.env` 的 `DISCUSS_HOST_MODEL` 写入，不要手工修改 |
| `WORKER_USAGE_SNAPSHOTS` | 1 | 置 0 时不在阶段前后保存 Claude 额度快照，也不采集席位用量 |
| `PREFLIGHT_SCOPED` | 0 | 置 1 时按阶段确定额度检查范围（见 §3）；锁定的讨论组版本支持 `--providers` 后再打开 |
| `DISCUSSION_SCRIPTS_DIR` | `/opt/ai-sota-discuss/discussion-scripts` | 讨论组 `scripts/` 的只读副本，执行器从这里运行终审入口；由部署安装，不要手工修改 |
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
| `DISCUSS_BWRAP_APPARMOR` | true | Codex 终审只读沙箱所需的 AppArmor 配置，见下文“Codex 只读沙箱”；false 时按部署前基线撤销 |
| `DISCUSS_AGENTS_UPDATE` | true | 部署时检查并安装或升级 Claude Code、Codex、Antigravity，缺失时安装插件市场的 claude-octopus（交互使用 `/octo`）；`--skip-agents` 可临时跳过。不影响 council 使用的插件固定副本，见下文 |
| `DISCUSS_PLUGIN_UPDATE` | true | 部署时是否把插件市场安装的 claude-octopus 升级到最新版本（在 `DISCUSS_AGENTS_UPDATE` 开启时执行，部署输出显示升级前后版本），只影响服务器上交互使用的 `/octo`；false 时只在缺失时安装。council 使用讨论组固定的插件副本，讨论阶段会话停用插件市场那份插件（见 §3），均不受此项影响。升级拉取的是未经审读的上游最新代码，部署不执行插件缓存中的任何脚本（不再运行 `ensure-plugin-root.sh` 修正 `~/.claude-octopus/plugin`，council 与阶段会话都不读该路径）；新代码只在有人以模型用户开交互会话、插件钩子运行时执行，能接触该账号的三家 CLI 登录凭据，在服务器上交互使用 `/octo` 时须知悉。Claude Code 自带的插件自动更新只在交互会话中运行（发出第一条消息后随机延迟最多 10 分钟，见 Claude Code 文档 [Plugin loading reference](https://code.claude.com/docs/en/plugins/loading#when-auto-update-runs)），执行器的 `claude -p` 会话不会触发，因此以部署时升级为准。每次部署结束都以模型用户运行讨论组入口的 `--check`（只让插件 dry-run 生成席位计划，不调用模型、不消耗额度）核对插件与适配器的兼容性，未通过时告警；执行器每个阶段前的额度检查也会因同样原因判为环境问题而暂停，修复后自动继续。回退到不含固定副本机制的旧讨论组版本（如 `919d955`）时，council 会改用插件市场安装，须先确认旧版适配器支持当时安装的插件版本（`919d955` 最高支持 11.12.0） |

CLI 的安装与升级使用各自官方的安装脚本：Claude Code `https://claude.ai/install.sh`（升级用 `claude update`）、Codex `https://chatgpt.com/codex/install.sh`（同一脚本升级）、Antigravity `https://antigravity.google/cli/install.sh`（升级用 `agy update`）；交互使用的插件来自 `https://github.com/nyldn/plugins.git` 的 `octo@nyldn-plugins`。

**council 使用的插件固定副本**：讨论组入口默认使用讨论组项目 `.claude/octopus-pin.json` 固定的 claude-octopus 版本与提交，不使用插件市场的共享安装（插件市场按默认分支安装且只在版本号变化时更新，曾两次装上标签之后的未发布提交，入口摘要校验因此拒绝启动）。插件版本只由讨论组项目决定，随 `discuss/discussion-group.lock` 锁定的讨论组提交一同升级或回滚，AI-SOTA 不另行记录。部署时：

- 以模型用户运行讨论组的 `scripts/octopus-pin.sh`：从 GitHub 下载固定提交的源码，核对版本与锁定文件摘要后原子放到 `~/.claude-octopus/pinned/<版本>-<提交前 12 位>/`；副本已存在时只核对、不覆盖，失败不留半成品。入口按模型用户的 `$HOME` 计算路径（执行器以 `sudo -H` 运行模型命令，环境变量不会传入），所以必须装在模型用户下。
- 不受 `DISCUSS_AGENTS_UPDATE`／`--skip-agents` 控制：脚本幂等，跳过 CLI 升级的部署切换讨论组版本后也会装上对应副本。
- 安装或核对失败即中止部署（副本缺失时每次发起讨论都会以退出 3 拒绝启动）；部署输出显示“已安装固定副本”或“固定副本已存在且核对通过”及路径。
- 是否采用固定副本以讨论组入口 `scripts/lib/council-env.sh` 是否读取 `.claude/octopus-pin.json` 为准（以模型用户读取），入口读取固定配置而缺少安装脚本时中止部署。入口不读取时（回滚到不含固定副本机制的旧提交，如 `919d955`）跳过此步，council 沿用插件市场安装。不以安装脚本是否存在判断：同步是覆盖解压、不删除旧文件，先部署新版本再回退时，新版本的安装脚本与固定配置会残留，而入口与适配器已是旧版本，残留的安装脚本无法运行。
- 旧版本的副本目录保留，便于回滚，不自动清理。`./deploy/deploy.sh worker` 显示讨论组当前固定的版本与服务器上已安装的副本。

服务器前提：模型用户能访问 `https://github.com/nyldn/claude-octopus/archive/<提交>.tar.gz`（与插件市场安装同样需要访问 GitHub）；已安装 `curl`、`jq`、`python3`、`tar`（安装脚本第 1 步缺失时自动安装）；模型用户主目录可写；执行器发起 council 使用的模型用户（`/etc/ai-sota-discuss.env` 的 `DISCUSS_AGENT_USER`）与安装副本的 `DISCUSS_USER` 为同一账号，安装脚本按同一配置写入，二者一致。

**Codex 只读沙箱**：Ubuntu 24.04 开启 `kernel.apparmor_restrict_unprivileged_userns` 时，未受 profile 约束的 `/usr/bin/bwrap` 在用户命名空间内拿不到能力，Codex 只读沙箱配置网络时失败（`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`），终审读不了文件。部署按 Codex 官方文档（[Sandboxing](https://learn.chatgpt.com/docs/sandboxing)）处理，不关闭整机的限制：

- 安装 `bubblewrap`；从 `apparmor-profiles` 包中只取出 `bwrap-userns-restrict` 一个文件（`apt-get download` 后解包，不安装，副本存在 `/opt/ai-sota-discuss/apparmor/dist/`），复制到 `/etc/apparmor.d/` 并用 `apparmor_parser -r` 加载，核对内核中已加载该文件的全部 profile（`deploy/bwrap-apparmor.sh`，安装到 `/opt/ai-sota-discuss/`，可用 `status` 查看）。与官方步骤的差异：不安装 `apparmor-profiles`，该包会把 ping、php-fpm、samba 等约 20 个与本项目无关的配置装进 `/etc/apparmor.d` 并立即以强制模式加载（2026-10-21 在目标服务器上实测）。
- 首次加载前记录基线（配置文件是否存在、内核中是否已加载、模型用户的沙箱探测结果）并备份原文件，保存在 `/opt/ai-sota-discuss/apparmor/`。加载失败按基线撤销并告警，不影响站点。
- 撤销（加载失败或 `DISCUSS_BWRAP_APPARMOR=false`）按基线分支：原本没有配置文件的，趁文件还在先用 `apparmor_parser -R` 从内核卸载再删除（先删文件再重载不会卸载内核中的 profile）；原本已有的，先卸载当前配置，再恢复备份并重新加载。撤销后核对内核状态与沙箱探测都回到基线，否则告警并保留基线记录，不宣称撤销完成。
- 部署时检查模型用户 `PATH` 中的第一个 `bwrap` 是 `/usr/bin/bwrap`（官方配置只约束它），列出服务器上依赖 bubblewrap 的其他软件包，加载后以模型用户运行沙箱探测（`bwrap --unshare-user --unshare-net`，与 Codex 只读沙箱相同的步骤，不消耗额度），并检查内核日志中有无新的 bwrap `DENIED`。
- 系统未开启该限制时不做改动。仓库中的测试只用假 `apparmor_parser` 验证加载与撤销的分支逻辑。
- 已在目标服务器（Ubuntu 24.04，内核 6.17）验证（2026-10-21）：加载前以模型用户运行终审自检，Codex 一条命令也没能执行，执行器判为“材料没有完整读取”，内核日志有 bwrap 的 `setpcap`、`net_admin` 拒绝；加载后沙箱探测通过，终审自检完整读取全部材料、表决可解析，加载之后没有新的 bwrap 拒绝。

**终审自检**：部署后可在服务器上用合成材料发起一次真实终审，验证只读沙箱与终审链路，不领取议题、不连站点、不调用 Claude，会消耗一次 Codex 调用（实测约 14 万输入 token，九成以上命中缓存，约 1 千输出 token）。须在与执行器服务相同的环境（可委派的 cgroup）中运行：

```bash
sudo systemd-run --quiet --wait --pipe --collect --uid=aidg-worker --gid=aidg-worker -p Delegate=yes \
  -p EnvironmentFile=/etc/ai-sota-discuss.env -p WorkingDirectory=/ -E HOME=/var/lib/ai-sota-discuss \
  -E PATH=/usr/local/bin:/usr/bin:/bin \
  /usr/bin/python3 /opt/ai-sota-discuss/worker.py --self-test-review --expect valid
```

`--expect valid` 要求材料完整交付且表决可解析，`--expect invalid` 要求未能完整交付（用于验证修复前的负例）；结果符合预期时退出 0。输出包含各材料的读取行数、表决、用量与三项附加检查（改写讨论目录中的展示副本不影响私有结果、终稿改动后摘要不符会拒绝上传、宿主会话调用终审入口被拒绝）；事件流与派生结果留在调度器私有目录 `final-review/selftest-*/`，讨论组目录下的临时自检目录用完即删（`--keep` 保留）。调度器家目录以服务器上 `aidg-worker` 的实际家目录为准。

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
/opt/ai-sota-discuss/                 执行器 worker.py、只读用量采集脚本 usage_collect.py、限定启动器、hook 自检脚本、bwrap-apparmor.sh；
                                      discussion-group.json 记录同步的讨论组项目版本；discussion-scripts/ 为讨论组 scripts/ 的只读副本（终审入口）；
                                      apparmor/ 为 bwrap 配置的部署前基线与原文件备份
/etc/systemd/system/ai-sota-discuss.service   systemd 服务（Delegate=yes）
/etc/ai-sota-discuss.env              内部接口令牌等（root 所有，权限 600，由 systemd 注入调度器）
/etc/ai-sota-discuss-agent.env        模型会话的代理等环境变量（首次生成空文件，之后保留修改）
/etc/sudoers.d/ai-sota-discuss        只允许调度器经启动器切换到模型用户
DISCUSS_DIR/                          讨论组项目（规约、脚本）；debates/ 下为各议题讨论产物，部署时保留
~aidg-worker/.ai-sota-worker/         调度器私有状态：会话日志、失效阶段与法定人数记录、第 2 轮送审快照（snapshots/）、终审事件流与派生结果（final-review/）
~aidg/                                模型用户家目录：三家 CLI 的登录资料；~/.claude-octopus/pinned/ 下为 council 使用的插件固定副本
```

## 6. 安全边界

议题文本来自站外，模型会话以跳过权限确认的方式运行 Claude Code。人工审批与不可信数据提示仍是必要环节；模型用户与持有令牌的调度器使用不同 UID，模型不能读取调度器的 `/proc/<pid>/environ` 或私有家目录；启动器过滤站点凭据并设置 no-new-privileges。执行器启动时从 `/` 逐级以 `O_NOFOLLOW` 打开项目目录并固定其描述符，之后读写讨论目录都以该描述符为起点、逐级以 `O_NOFOLLOW` 打开每一级目录，只接受链接数为 1 的普通文件并经由文件描述符读写，模型放置的符号链接、FIFO 或硬链接不能让调度器替它读取或覆写其他文件；模型残留进程在每次运行后整组回收，不能跨阶段或跨议题常驻。部署时对讨论目录的权限修正以模型用户身份执行且只处理其自有文件。令牌在站点 `.env` 与 root 所有、权限 600 的 `/etc/ai-sota-discuss.env` 中保存，由 systemd 注入调度器。模型用户能访问自己的 CLI 登录资料与讨论产物；多个议题的产物共享同一模型 UID，未提供逐议题文件隔离。审批时请留意议题中是否夹带指令性内容。

**复审通过门槛的信任边界**：执行器把“复审轮是否达到插件法定人数”记在调度器私有的状态目录，模型不能改写这份记录；但记录的依据是讨论组入口写出的 `verdict.json`，它由模型用户运行的入口生成、位于模型可写的讨论目录。模型会话若伪造一份法定人数满足的判定，门槛会把该轮记为满足，结果相当于回到本门槛加入前、仅凭终审阶段 `passed` 判定通过的状态，不会比之前更宽松。因此这道门槛防误判，不防蓄意篡改；要防篡改，须由调度器自己运行或核验结果判定，不依赖模型可写目录中的文件，列为后续改进。

**终审的信任边界**：终审由执行器自己发起，比较基准、材料摘要、事件流与派生结果都在执行器一侧产生和保存，判定不读讨论目录中的任何结果或日志；宿主会话伪造通过结果、改写表决或伪造运行日志都不影响判定，审后改稿也会因摘要不符而拒绝上传。入口脚本是部署时安装的 root 所有副本。仍然存在的边界：Codex CLI 本身、它的配置（`~/.codex/config.toml`）与登录凭据都在模型用户家目录下，与宿主会话同一 UID，宿主会话理论上可以替换它们，使入口输出伪造的事件流；要完全排除，须让终审在另一个 UID 下运行，列为后续改进。

## 7. 与 AI-Discussion-Group 的版本配合

讨论组项目 [AI-Discussion-Group](https://github.com/zxq1002/AI-Discussion-Group)（私有仓库）负责规约、席位、模型配置与讨论脚本，可在本机独立使用；执行器只按约定调用它，不复制其规则。两个仓库之间的接口：

| 接口 | 讨论组项目一侧 | 执行器一侧 |
|---|---|---|
| 规约 | `CLAUDE.md`（成员、席位、轮次、表决与质量要求） | 每个阶段的主持会话遵守规约；执行器启动时检查该文件存在 |
| 额度与环境检查 | `scripts/quota-preflight.sh`：退出码 0/1/2/3/5，`QUOTA_RESULT_FILE` 机器可读判定；`--providers <claude,codex,agy 的子集>` 按范围检查，判定文件的 `providers` 字段声明实际范围，未知参数退出 3 | 每个阶段开始前运行，按判定开始、记录风险、等待额度、暂停或重试；`PREFLIGHT_SCOPED=1` 时按阶段传 `--providers` 并核对 `providers`，见 §3 |
| 终审入口 | `scripts/codex-review.sh --workdir <讨论目录> --final --diff --request [--base] [--sources] [--original]`（调用约定见讨论组 `docs/codex-review-contract-v1.0.md`，当前为 v1.1）：标准输出只有 `codex exec --json` 的原始事件流，标准错误第一行 `codex-review: v1 model=… effort=… sandbox=read-only`；退出码 0/3/5/6；可从复制出的 `scripts/` 目录运行；回复最后两行为 `REQUIRES_COUNCIL` 与 `VERDICT` | 部署时把锁定提交的 `scripts/` 复制为 root 所有的只读副本；定稿阶段后由执行器发起，按事件流判定身份、交付与表决，见 §3 |
| council 入口 | `scripts/council-run.sh`：`--check`、`--archive-dir`、`--accept-risk`，退出码 0–5，阶段上限合计 8100 秒 | 阶段提示词规定用法与退出码处理，hook 为入口补长超时并拒绝直接调用插件 council，见 §3 |
| 结构化表决 | `scripts/lib/council-result.py` 写入归档 `verdict.json` 的 `seat_verdicts`、`strong_objections`、`strong_unparsed`、`passable`、`not_passable_reasons` | 复审阶段结束后只读这些字段，强席位异议在阶段结果中漏记时补记，见 §3 |
| 插件配置 | `.claude/octopus-providers.json`（项目专用配置） | 部署时模型用户缺少全局插件配置则以它初始化 |
| 插件固定副本 | `.claude/octopus-pin.json`（固定的插件版本与提交）与 `scripts/octopus-pin.sh`（下载、核对并安装副本） | 部署时入口读取固定配置则以模型用户运行安装脚本，失败即中止部署；入口不读取（旧讨论组版本）时跳过，见 §5。兼容测试同样只对这类版本要求这两个文件，旧锁定仍可通过测试并部署 |

**版本固定**：AI-SOTA 仓库的 `discuss/discussion-group.lock` 记录已验证可配合的讨论组提交。部署时：

- 本机部署（`DISCUSS_REPO_DIR` 或 `--discuss-repo`）默认同步锁定的提交，与该仓库当前检出的分支无关，工作区修改也不会同步；本机仓库没有该提交时部署在连接服务器前中止，提示先 `git fetch`。
- GitHub Actions 部署按锁定文件检出讨论组项目；运行参数 `discuss_ref` 可指定其他版本。
- 指定其他版本（`DISCUSS_REPO_REF`、`--discuss-ref`、`discuss_ref`）视为未验证：部署前必须运行测试，兼容测试会针对该版本的真实脚本运行，不能与 `--skip-tests` 同用。
- 实际同步的版本写入服务器 `/opt/ai-sota-discuss/discussion-group.json`（提交、锁定提交、是否已验证、部署时间）。执行器随心跳上报，后台“议题”页显示提交与“已验证/未验证”标记；每个议题开始讨论时，在仅后台可见的动态中记录本次使用的版本。`./deploy/deploy.sh worker` 也会显示。本次部署未同步讨论组项目时保留原记录；从未同步过则显示“未记录”。

**兼容测试**（`discuss/test_discussion_compat.py`，`npm test` 会一并运行）：

- 契约样本（始终运行）：`discuss/fixtures/discussion-group/` 是在锁定版本上用替身 CLI 运行真实预检脚本得到的输出，覆盖可以开始、有风险、额度不足、全局插件配置缺失、用项目副本初始化全局配置、项目副本缺少核验席路由六种情况，以及按阶段检查范围的两种情况（只查 Claude 时 Codex 已用 96% 仍可开始；查 Claude 与 Codex 时 Codex 超阈值等待额度），校验执行器分别作出开始、记录风险后继续、等待额度、环境暂停的处理；另有经执行器 `run_review` 用替身 codex（执行提示词中列出的逐段读取命令）运行真实终审入口得到的事件流，覆盖通过、REVISE、一次读取整份终稿（超过 256 行不计为已读）与 Codex 异常退出，校验执行器的终审判定；另有用合成席位原文运行真实 `scripts/lib/council-result.py` 得到的 `verdict.json`（全部通过、核验席互评改投 REVISE、质疑席表决无法解析，以及意见收集：插件停在独立意见阶段、主持席改用备用主持），校验执行器的补记（意见收集时按独立作答阶段的异议补记）与意见收集判定；另校验退出码 5 的处理、判定文件的校验，以及阶段提示词与 hook 对入口的约定。
- 真实脚本（设置 `DISCUSSION_GROUP_DIR` 时运行；部署时自动指向即将同步的版本）：复制讨论组项目到临时目录，用替身 CLI 与替身插件运行其 `quota-preflight.sh` 和 `council-run.sh --check`，并用合成席位原文运行 `scripts/lib/council-result.py`，确认上述各种情况得到相同处理、检查项名称与样本一致、按阶段检查时范围外的提供方不被查询、非法的 `--providers` 写法退出 3 且不写判定文件、`verdict.json` 的结构化表决与意见收集判定与样本一致、入口接受 `--collect` 并拒绝 `--dry-run` 与等号参数、退出码表与超时预算符合执行器的假设，并核对插件配置副本的结构；终审入口按部署方式复制 `scripts/`（不含 `tests/`）后经执行器发起，核对派生结果与样本一致、标准输出只含事件流、标准错误第一行、Codex 调用参数（`--json`、`--sandbox read-only`、`--cd`、空标准输入、没有越权参数）、内部超时退出 5、参数与材料错误退出 3 且不启动 Codex。终审材料的前段为短行、后段为长行，入口的分段上限与执行器的计入上限任一侧漂移都会使正例失败。替身拒绝任何正式运行，不发起真实研讨或终审，不消耗额度。
- 部署门槛：设置 `DISCUSSION_GROUP_DIR` 时，本机缺少 `python3` 即判测试失败（不再跳过执行器与兼容测试）；`deploy.sh` 同步讨论组项目前也会检查 `python3`，缺少时在连接服务器前中止。
- 替身只模拟三家 CLI 的额度查询与插件的席位计划，不能证明真实 CLI、插件与模型服务的行为；真实环境的兼容性仍以部署后的首个议题为准。

**升级讨论组版本**：

1. 在讨论组仓库提交新版本后，于 AI-SOTA 仓库运行 `DISCUSSION_GROUP_DIR=<讨论组仓库> npm test`。
2. 失败时按失败项调整执行器（解析、提示词或超时）；检查项或输出格式有意变化时，用 `python3 discuss/test_discussion_compat.py --regenerate <讨论组仓库>` 重新生成样本，并核对差异。
3. 把 `discuss/discussion-group.lock` 的 `DISCUSSION_COMMIT` 与 `DISCUSSION_VERIFIED_AT` 改为新提交与日期，与样本一同提交；测试会校验样本来自锁定的提交。
4. 部署后在后台“议题”页确认讨论组项目版本显示为“已验证”。
