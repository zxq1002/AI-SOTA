# 三个代码 Builder 在 ora2 同会话编译与自测

> 版本 v1.68.0 · 更新日期 2026-12-18 · 状态：实施中

Relates to #233

依据需求 v1.5。本文只供标准方案评审。维护者明确授权前不开发、不发布镜像、不调整 ora2。下文的实机结果均为验收要求，已知权限基线来自维护者 2026-12-13 的只读核验。

## 1. 问题与目标

目前 Builder 编辑后导出补丁，由托管 Job 发布，再等正式 CI。以 PR #218 为例，单元、回归、跨仓兼容问题都可能引起再派发。希望 Builder 还持有编辑上下文时就能看见本仓断言失败，修改未提交源码并复跑。外仓契约、Git 历史检查和最终裁决继续交给 CI。

成功标准如下。

- 三家各在首次实现和评审修订跑通一次真实的「失败 → 编辑 → 同项通过」，共六条会话证据。相同依赖基线使用同一 digest、同一操作表，复跑零容器内安装。
- 受信准入、越权拒绝、无回写、旧回执失效、异常回收逐项有证据。完成一次真实依赖更新闭环，旧锁窗口通过数为零。
- 功能齐备后连续跟踪三个标准代码 PR，分别量化本地失败及复跑、宿主准备和自测耗时、发布后 CI 自修和门禁。小样本只观察返工，不承诺消除所有 CI 失败。

## 2. 范围与非目标

只给 ora2 上通过信任校验的代码阶段 build、revise 提供本地工具，包括合规的轻量代码任务。只有标准代码 PR 计入试行。设计、设计补修、Reviewer、ci-fix、普通 PR CI、生产同机 Runner 不接入。保持三家官方订阅、模型和档位、同一提交双审、默认两次自动评审修订、现有 CI 自修额度、发布和回滚路径。与 #217 并行，互不承担对方改造。

单一受控入口、一个 Linux 测试镜像、一张白名单。无通用 shell、任意包安装、外仓挂载、额外验证账号、常驻应用进程、宿主依赖缓存或新门禁。沿用专用机单 Runner、单模型 Job 和受信维护者边界，不解决宿主 root 失陷、同 UID 恶意常驻进程对抗或多租户隔离。任何测试代码均按不可信处理。

**交付权限分界。** 本次只交付本文。后续自动 Builder 也不得写控制面。下列标有「维护者」的工作须在授权后由维护者通过既有受审主干变更流程单独处理，包含锁文件、workflow、可信启动脚本和提示词。不得让模型改保护清单、转移补丁、在工作区放同名替代脚本或借生成物绕过校验。未获授权时只能完成普通路径的独立测试，不能宣称接入。无站点 API、数据库、生产 Dockerfile、部署包协议或讨论执行器变更。

## 3. 现状与约束

### 3.1 谁会进入 ora2

1. `.github/workflows/tri-agent-auto.yml` 的托管 dispatch 处理 Issue opened 或加启动标签。脚本重新读取开放需求、当前 `tri-agent:start`、作者白名单（当前 zxq1002）、重复方案和纳管 PR。常规先派设计，叠加 `tri-agent:lite` 且路径规则有效可直派代码。Issue 评论授权走合并检查，不直接启动 Builder。
2. 同一 workflow 的 `pull_request_target` 仅处理合入 main 的 closed 事件，不检出 PR。重新核对同仓 head/base、纳管身份、合并者、需求、原 head 双绿和主干方案后，设计合并可派代码。另有已启用的 design_auto_merge，mergeApprovedPull 校验授权并 squash，确认机器人合并记录后直接调用 dispatchDesign，已合并重入也能恢复接力。代码合并另走交付分类。人工也能直接派发。发布修订或 CI 自修后，`dispatchReview` 可再派 `review_pr`，后续 archive 仍可能请求 revise。
3. `.github/workflows/tri-agent-dev.yml` 只收 `workflow_dispatch`。托管 prepare 检查 main，解析 action、PR、方案交接和角色。build 在 main 基础上可复用工作分支，review_pr 跳过 build。revise 由 archive 输出驱动，检出 publish 或 prepare 给出的 head。两处与 review、ci-fix 共用 `[self-hosted, ai-sota-agent]`，标签不唯一标识 ora2。模型 Job 为 contents 只读且不持久化 checkout 凭据。
4. **现有校验不能直接当作新权限的证明。** 普通 implement_code 分支检查 Issue 类型和状态，未见与设计补修相同的双 actor 校验。review_pr 的 `classifyManagement` 解析分支与标记，单靠它不能证明同仓。main 引用检查不能证明调用人，也不能约束其他使用相同标签的 workflow。须按 4.2 补齐新能力准入，并以实际派发记录复核。

### 3.2 当前编辑、发布和测试

build、revise 都从主干取控制脚本和模板到 Runner 临时目录，前者保留子目录，后者平铺。两处都运行 `npm ci --ignore-scripts`，再渲染模板、调用 `run-agent.sh`、断言 HEAD 未动、`git add -A` 和导出二进制 diff。ci-fix 同样安装且角色也叫 builder。主干模板末尾禁止在宿主运行仓库命令，当前总结约定只说 CI 测试。发布侧 `validateChanges` 对代码禁止整个 `.github/` 和 `scripts/ci/`，也拒绝敏感路径及符号链接。测试产物和自测记录不得混入工作树、发布包或权威评审回执。

CI 使用 Node 26、`npm ci`，运行敏感扫描、`npm test`、合并前检查，并有锁定外仓的兼容路径。本仓 test 脚本为 `node --test test/*.test.js`，其中 `test/worker.test.js` 会驱动 Python。开发依赖 mermaid 由 `scripts/vendor.mjs` 复制到 public/vendor。生产镜像不能替代含开发依赖的测试环境。敏感扫描依赖 Git 文件枚举，合并前检查依赖真实引用和历史。遵守 `docs/security.md` §3 的公开仓库、凭据与文件规则，测试输出亦按不可信文本处理。

### 3.3 主机边界与入口选择

ora2 是无生产数据和服务的专用 Linux x86_64 主机，cgroup v2。服务账号 ai-sota-runner 的 UID/GID 与唯一组为 1002，NoNewPrivileges=yes。宿主 Docker 套接字 root:docker 0660，服务内 root:root 000，API 拒绝，未见可用用户套接字。安装器另设 ProtectSystem=strict、ProtectHome=tmpfs、PrivateTmp、ProtectProc、指定家目录绑定、路径屏蔽与资源配额。

评估过本机 drop-in 加无参数精确 sudoers。关闭 NoNewPrivileges 影响整个服务，且 sudo 子进程仍处于遮蔽 Docker 套接字的挂载空间，不能据此推定能调用 Docker。安装器预检还显式要求 yes。**选择保留 yes 和零 sudo 授权**，由系统现有 PID 1 按本机 Unix 套接字连接启动一次固定包装程序。包装程序处于独立的系统服务环境，只有它访问系统 Docker。无常驻应用、无新增 Docker API 代理。依据 [systemd.socket 的 Accept 语义](https://man7.org/linux/man-pages/man5/systemd.socket.5.html) 使用模板服务，每个连接限一个 Builder 会话。此选择需维护者批准和实机验证，失败时关闭能力，不能取消路径屏蔽或临时开 sudo。

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径及归属 | 关键入口 | 对应测试路径 |
| --- | --- | --- |
| 已有只读 `.github/workflows/tri-agent-auto.yml`、`.github/tri-agent.json`、`scripts/ci/tri-agent-auto.mjs` | dispatch、mergeApprovedPull、mergeAuthorized、dispatchOnce、dispatchDesign、closeWithoutDeploy | `test/tri-agent-auto.test.js` |
| 已有维护者 `.github/workflows/tri-agent-dev.yml`、`scripts/ci/tri-agent-control.mjs`，只读 `scripts/ci/tri-agent-lib.mjs` | prepare、readDesignHandoff、classifyManagement、build、archive、revise、publish_ci_fix、publish_revision、dispatchReview、commentIssue、validateChanges | `test/tri-agent-gate.test.js`、`test/tri-agent-convergence.test.js`、`test/tri-agent-ci-deps.test.js` |
| 已有维护者 `scripts/ci/run-agent.sh`、`.github/prompts/dev.md` | run_opencode、run_codex、run_agy、renderPrompt | `test/run-agent.test.js`、`test/tri-agent-gate.test.js` |
| 已有只读 `scripts/ci/install-runner.sh`、`scripts/ci/tri-agent-delivery.mjs` | 服务配置与 verify、withoutVersion、isVersionOnlyChange | `test/install-runner.test.js`、`test/tri-agent-auto.test.js` |
| 已有只读 `.github/workflows/ci.yml`、`package.json`、`package-lock.json`、`scripts/vendor.mjs` | test、vendor、正式自检与兼容任务 | `test/worker.test.js`、`test/check-sensitive.test.js`、`test/version.test.js` |
| 拟新增 `scripts/builder-test/Dockerfile`、`scripts/builder-test/fingerprint.py` | 测试镜像、deps_hash | 拟新增 `test/builder-image.test.js` |
| 拟新增维护者 `.github/workflows/test-image.yml`、`.github/test-image.lock` | main 构建、摘要与锁候选 | `test/builder-image.test.js` |
| 拟新增 `scripts/builder-test/ai-sota-test`、`scripts/builder-test/ai-sota-test.socket`、`scripts/builder-test/ai-sota-test@.service` | 会话准入、快照、执行与回收 | 拟新增 `test/builder-runner.test.js` |
| 拟新增 `scripts/builder-test/mcp.py` | stdio 工具、会话转发和回执 | 拟新增 `test/builder-mcp.test.js`、已有 `test/run-agent.test.js` |
| 已有 `docs/tri-agent-runner-install.md`、`docs/tri-agent-dev-workflow.md`、`docs/development.md`、`docs/security.md` | 安装与撤销、运行、测试范围与安全边界 | `test/version.test.js`、`test/install-runner.test.js` |

### 4.2 准入先于工作区执行

**托管侧。** 维护者在 prepare 读取主干策略后、启动自托管任务前核对固定仓库、main、事件、原 actor 和重跑 triggering_actor。人工只认现有授权维护者集合。机器人只承认已核实的本仓接力身份与对应来源，不能仅匹配显示名。核查所有有 actions 写权限的派发点，若无法证明机器人来源则不开放该路径。具体复用以下业务事实。

- 轻量入口复查开放需求、允许作者及当前双标签、有效范围规则。人工标准开发保留主干方案和交接要求。续做核对本仓目标分支和已有纳管信息，禁止从输入传入远端地址。记录预计起点，检出不符时在安装前停止。
- 标准自动 implement_code 按 readDesignHandoff 定位的设计 PR 与原 head 复核同仓纳管、已合入 main、关联开放需求、登记方案在合并提交和主干存在、原 head 双绿、design_merge_to_code 已启用及该 PR 上 dispatchOnce 的机器人接力登记。维持人工开发选择和 Builder 规则。合并来源按下表分流，不能把派发 actor 当作合并者。

| 合并来源 | prepare 需要的额外证据 |
| --- | --- |
| 人工合并后 closed 接力 | PR 的 merged_by 为 design_merge_to_code.allowed_mergers 中的维护者 |
| mergeApprovedPull 直接接力或已合并重入 | design_auto_merge 已启用，merged_by 经 isActionsBot 核实为 github-actions[bot]，实际 merge_commit_sha 有效，设计 PR 上有同一机器人写的 `<!-- tri-agent-auto:design_auto_merge:<head_sha> -->`（填原 head 全值）。按 mergeAuthorized 语义完整读取需求评论，allowed_approvers 中用户按评论 ID 最新的有效指令须为独立整条 `/tri-agent auto-merge-design`。后续 `/tri-agent hold-design`、登记错 SHA、分页不完整或无法证明授权均停止自动开发，不撤销已有合并 |

**复审及再派发。** 对 review_pr 先查实时 PR，限定本仓 head/base、main 目标、开放状态、合法纳管分支与标记、Builder 及关联需求。以下校验先于全量复审的 pending 派发和任何自托管任务。

1. 维护者为 tri-agent-dev.yml 增加一个可选字符串输入 `upstream_comment_id`。人工复审留空且不用内部 ci_recheck，机器人复审必填正整数并禁 full_review。dispatchReview 复用派发前已有的 PR 评论，追加唯一结构化标记，固定字段为上游 run_id、run_attempt、来源（revision 或 ci-fix）、pr_number、完整 head_sha。运行身份取自托管 Job，PR 和 SHA 只取 published 的真实步骤输出。commentIssue 成功返回评论 ID 后才连同原参数派发。先兼容接收、再启用发送、排空旧派发后强制校验。
2. prepare 用托管 Job 自有权限按 ID 读回本仓该 PR 评论，核实机器人身份、归属、唯一合法标记及先后时间。按标记查同仓 main 上受信 tri-agent-dev.yml 的 workflow_dispatch、授权身份、最新 attempt、prepare 成功及对应发布证据。revision 要求 publish revision Job 成功（其后独立 dispatch-review），ci-fix 要求 publish CI fix 中「校验反作弊红线、推送 CI 自修并刷新 CI」步骤已完成且结论为 success，允许该 Job 在后续派发步骤仍为 in_progress。按受审定义中的 Job 和步骤显示名唯一匹配，状态传播延迟仅有界重读。已知取消、失败或证据缺失均停止。无需等上游整次运行结束。
3. 标记 PR 须等于输入 PR，标记 SHA 须等于实时 head，核对发布提交的 tri-agent[bot] 作者和邮箱作为一致性检查。信任依据为受信发布路径与机器人登记的联合证据，不能靠提交署名、运行标题（首次建 PR 时 pr=0）或假定 runs/jobs API 提供 outputs。ci-fix 和代码修订保留 ci_recheck，设计修订沿用普通重审。archive 请求修订时在托管侧再对当前 head，漂移停止，同次 build 发布后的 revise 也对照 publish 输出。保留现有轮数、交接和门禁判断。
4. 发布后登记失败不再派发，派发失败或响应未知保留评论与已推送提交，记录卡点，维护者先查实际运行再决定恢复。登记本身不触发任务。旧 attempt、错 PR、过期 head 均不能凭旧评论进入新修订。

非法派发、fork、来源不明、未授权重跑在托管侧停止，不先 checkout 到 ora2 或安装宿主依赖。检查仓库 Runner 分配和工作流写权限，确认外部 PR 不能通过改 workflow 自选该机。若平台设置不能保证这一点，先暂停启用。设备故障与授权失败分开处理。

**本机侧。** build 已在步骤名带 Builder 和 phase，维护者让 revise 也使用来自 prepare 的同类字段。包装程序按两组固定格式精确匹配 code 及已接入的席位，限定 ora2 注册身份，其他阶段没有该步骤名称或工具配置。避免改动已有 Job 名对队列巡检的影响。系统套接字放在 root 持有的 /run 子目录，root:ai-sota-runner 0660，核对内核对端 UID。仅 UID 无法区分同机 review 和 build。由可信启动层在专用步骤内为一次 CLI 会话建立唯一连接。握手只收正整数 run ID、attempt，包装程序通过固定本仓的公开 GitHub Actions API 独立读取运行及[该次尝试的 Job](https://docs.github.com/en/rest/actions/workflow-jobs)，核对仓库、workflow 路径、事件、main、授权身份、最新 attempt、prepare 成功、唯一进行中的 ora2 runner ID、Job 与专用执行步骤。只接受已上线上述检查的可信 main workflow 版本，管理员启用时核对 workflow 文件摘要并固定，按运行的 head SHA 走 4.4 的固定 raw 地址读取 workflow 定义比对，同时记录启用时间，拒绝更早创建的 run，定义变化需重核。无法核验、状态滞后经短暂有界复查仍不一致、匿名限流均拒绝执行，报准入不可用。不得向包装器传 GitHub token。

**匿名预算与会话撤销。** 仅握手访问 Actions REST。每次先读当前 run，再读指定 attempt 的 Jobs（单页 100，要求完整），步骤尚未可见时允许延迟复读 Jobs 最多两次，最后回读 run 确认仍活动且 attempt 未变。含失败重试最多 5 次，握手总限 30 秒。按[匿名 REST 每出口 IP 每小时 60 次](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)计，六次闭环最多 30 次，其余留给共享出口流量。记录请求数、剩余额度与重置时间，不假设匿名 304 免费。额度不足或限流即停止握手，不轮询、不自动重连。托管侧的接力核验使用现有 Job 令牌，不占 ora2 匿名预算。

准入只绑定该 Unix 连接、内核对端进程（以 pidfd 监测退出，无法可靠绑定则拒绝）、run/attempt、Job、步骤与席位。启动层独占连接，随 CLI 及步骤结束关闭，禁止子进程继承。每次 builder_test 在本地检查绑定与单调时钟期限，不再查 Actions。执行中也监视断连、对端退出、取消及会话总超时，任一发生即撤销并按 4.3 回收，不转移会话或复用旧授权。远端取消到本机收到信号有延迟，以实测 Runner 终止传播和硬时限兜底。单机限一活跃验证，其他请求返回忙。环境变量、模板、路径、客户端自述角色均无授权效力。只有已获信任的 Job 遇到工具不可用才可回到原 CI 路径。

### 4.3 固定入口、快照与隔离执行

管理员从审定提交安装 root:root 不可由 Runner 写的 `/usr/local/bin/ai-sota-test`、配套模块及两个系统单元，逐级核实父目录、解释器和配置所有权。socket 按连接启动模板服务，标准输入输出接连接，诊断分流。程序无命令行参数，固定工作目录、绝对可执行路径、隔离模式 Python 3 标准库、净化环境。仅 root 服务使用本机固定 Docker endpoint 与空的专用客户端配置，不继承 HOME、PATH、代理、Docker 上下文、Python/Node 加载选项。Runner 直接执行文件无特权，缺少系统传入的连接及身份校验即退出。无 sudoers、无 Runner drop-in、无组变更，安装器及其生产预检原样保留。

1. **采集。** 管理员绑定唯一 checkout 根目录，不接受请求指定。以降到 1002 且无附加组的只读采集子进程读取，父进程只向 root 私有的新任务目录写受限普通文件。采集进程关闭继承的管理描述符，只向父进程单向传递文件记录。沿固定根目录描述符逐级打开，不跟随链接，不解析工作区 Git、hooks、ignore 配置或归档命令。只接纳规范相对路径与普通文件、目录，拒绝链接（含中间目录和硬链接）、设备、FIFO、套接字、跨挂载和路径替换。父进程独立限制路径、条数、单文件及总字节数，不解包用户 tar，不保留属主、扩展属性或特权模式。对读取前后身份变化或清单不稳返回快照冲突，重新请求。
2. **内容。** 按仓库现有项目根文件、源码、测试、文档、脚本、部署模板和控制面公开文本确定采集范围，包含未跟踪的新源码和删除结果。先排除任何层级的 .git、.tri-agent、.tri-agent-artifacts、node_modules、public/vendor、缓存、dist、外仓、数据/备份/报告、数据库及侧文件、日志、真实站点配置、.env 系列、.deploy.env、.sensitive-words、密钥证书、CLI 配置与登录态。文档和模板按项目公开清单放行，未知根路径及疑似凭据拒绝或明确报告未覆盖，不默默给出完整通过。安装配置如新增 .npmrc 须先审核可公开内容，未支持时判依赖不匹配，不能复制本机认证信息。
3. **身份。** 对排序后的相对路径、长度、可执行位和内容做无歧义分帧 SHA-256，哈希实际送测字节。依赖指纹另算。每次调用重新采集，不读索引代替磁盘。运行返回时及 Builder 退出、导出前按相同规则复核最终内容，变化、失败或无法重核将此前结果标为过期。导出前复核仅作观测，可由可信启动层用同一采集逻辑完成，无需再次运行测试。核对 digest、依赖、操作和目标后才可引用成功。版本变化也要换快照。
4. **启动。** 先比对可信依赖和镜像，再用系统 Docker 创建唯一命名的容器。只读挂载冻结快照，容器内复制到有上限的独立可写临时目录，保留执行位。把镜像内预装的 node_modules、public/vendor 在该副本的对应位置接入，验证模块解析、静态文件读取与测试复制行为。只读根文件系统，独立无特权 UID/GID，丢弃 capabilities，禁止提权，保留默认安全过滤。无家目录、工作区、管理套接字、凭据、宿主命名空间或可写宿主挂载。网络 none，允许自身回环。只传固定 PATH、临时 HOME、临时目录及必要测试环境，不传外仓位置。临时区允许既有测试执行自建的假 CLI，禁止设备和 setuid。
5. **资源。** 初试单容器 2 CPU、2 GiB 内存、禁额外 swap、256 PID，工作区和 /tmp 分别限 512 MiB、256 MiB，均计入内存。采集上限初定 1 万文件、单文件 32 MiB、合计 256 MiB。拉取限 120 秒，语法 30 秒、单测文件 180 秒、全量 600 秒，会话截止取握手起 100 分钟和 Job 启动后 110 分钟的较早者，为 120 分钟 Job 留出导出时间。Docker 的 cgroup 独立于 Runner，先查两者与系统余量，空间不足直接返回资源不足。用真实全量峰值校准，不能解除上限。持续排空并限量保留输出，禁无界容器日志。
6. **回收。** root 私有任务账本在首次创建目录和容器前登记随机任务 ID、专属前缀和标签，记录容器 ID，覆盖创建成功未写回 ID 的窗口。串行锁内执行，正常结束、创建失败、超时、客户端断开、取消都先停删本任务容器，再清目录和账本。容器禁自动重启，内部也有固定时限。模板服务停止后由同一入口的固定系统清理模式兜底，启动套接字前和下一次受理前同样在锁内对账，处理 SIGKILL、重启和 Docker 暂不可用。清理模式只允许系统单元调用，不向请求开放。按账本、名称、标签及 ID 交叉验证，身份不明或清理失败保留证据并暂停新任务。无专用持久卷、无全局 prune，不动其他容器、镜像、卷或工作区。

### 4.4 镜像、指纹与可信锁

**输入只有一份定义。** 构建端运行已合入 main 的 fingerprint.py，ora2 运行管理员安装的同版副本，读取冻结文件为数据。对 package.json、package-lock.json 解析为对象，遵循 withoutVersion，仅删除两者顶层 version 和锁中 packages[""].version，保留依赖版本、scripts、overrides、engines、integrity 和其他字段。校验根版本结构与一致性，非法 JSON、重复键、缺文件或错误结构不能命中。对象键排序、数组保序，统一 UTF-8 紧凑编码。按固定路径顺序和长度分帧计入上述规范化字节、scripts/vendor.mjs、测试 Dockerfile、指纹程序及实际安装配置的原始字节，以 SHA-256 小写十六进制输出。固定 Node 26 基镜像 digest、npm 版本来源、平台 linux/amd64、Python、Git、Bash 及系统工具安装和 npm 选项全部写入 Dockerfile，不接受 workflow 隐式构建参数。新增输入须同步触发范围、采集和算法。指纹程序版本不一致时先停止复用、同步受审副本。

**构建发布。** 新 workflow 只在本仓 main push 且命中上述输入路径时运行轻量比较，使用合入前后完整输入指纹过滤纯版本变化，缺失前态的首次引入执行一次构建。单改镜像锁不会触发。按主干串行并在产出时重查主干指纹，过期候选丢弃。仅托管构建 Job 具 contents 读、packages 写，不在 PR、fork、ora2 构建或授予主干写权限。使用固定版本工具及最小构建上下文，只送公开依赖清单、vendor 脚本和必要构建文件。镜像内另放从已审定构建输入生成的固定测试启动脚本，负责临时副本和 Git 夹具，随 Dockerfile 一同计入指纹；首期直接写在测试 Dockerfile 内。拒绝私有源、认证配置和外仓内容，执行含开发依赖的锁定安装并跳过生命周期，显式生成并断言 mermaid 产物。生产 prepare、仓库 Git hooks 和其他生命周期不执行。对比 CI 的正常安装做全量冒烟，若未来需原生构建先评审并纳入指纹。最终镜像只留运行工具、依赖和产物，检查历史层与文件清单，不复制仓库、认证缓存或宿主文件。

推送固定包 `ghcr.io/zxq1002/ai-sota-test`，以实际推送的 manifest digest 和本次指纹生成两行锁候选供维护者审入。首次先合入构建输入，再用真实产物提交锁，不能预填虚构值。维护者核实公开包设置及匿名冷拉，检查候选源提交、当前 main 指纹、镜像内指纹标记与拉取结果。锁经既有受审 PR 合入，单独的锁维护不附带其他构建输入变化。依赖可独立验收时优先依赖先行 PR，然后构建、锁合入、再开发消费方。

**主干同步不走 REST。** 每次执行前包装入口在 root 控制的空目录以固定系统 Git 经 HTTPS 对 `https://github.com/zxq1002/AI-SOTA.git` 做 git ls-remote，精确查询 refs/heads/main，只接受唯一完整提交 SHA。禁用系统和用户 Git 配置、凭据助手、交互、代理及重定向，隔离工作树和 Git 环境。不得使用 Builder checkout、origin/main、任务环境或候选 artifact。查询失败、超时或结果不唯一报锁不可用。

同 SHA 复用 root 私有可信副本。变化时仅从 `https://raw.githubusercontent.com/zxq1002/AI-SOTA/<sha>/<path>` 按固定路径取锁和全部指纹输入，4.2 另按运行提交取固定 workflow。校验 TLS，禁止重定向，限制响应大小和时间，仅作数据读取。可选安装配置也要探测，仅明确缺失按约定处理。整组校验后再查 main，仍为该 SHA 才原子替换唯一副本。输入更新而锁仍旧也须纳入比较。漂移、必要文件缺失或同步失败报锁不可用，不用旧值兜底。Git 与 raw 均不回退到 REST。

- 锁只接受各一次的 `IMAGE_DIGEST` 和 `DEPS_HASH`。前者必须为上述完整仓库名紧接 `@sha256:` 与 64 位小写十六进制，后者为 64 位小写十六进制。拒绝 tag、其他仓库、额外键、重复项、空值及 shell 语法，绝不 source。缺锁或格式错误为锁不可用。
- 冻结输入、可信 main 输入、锁内 DEPS_HASH 三者相同才可使用。未合并依赖、旧分支、依赖已合入但锁未跟上均返回 `DEPENDENCY_MISMATCH`，先于拉取或执行，不能算自测通过，不阻止提交。比较主干输入可防止旧分支与旧锁同时匹配的假绿。
- 按完整 digest 查本地，缺失才匿名拉取相同引用，核对平台、RepoDigests 与镜像指纹再固定启动，禁止隐式拉其他版本。拉取失败、超时、标记不符分别记账。代码变化只更新快照，纯版本变化复用依赖，三家共用本机已有层。镜像下载由系统 Docker 完成，测试容器始终离线。

### 4.5 唯一工具与执行语义

可信本地 stdio MCP 只暴露 `builder_test`。Python 标准库实现所需初始化、工具列举、调用、取消及有界 JSON 消息，不依赖项目 node_modules。Antigravity 的 test-all 可带布尔 wait 续等本进程唯一的未领取结果，RUNNING 不能记作成功。wait 由 MCP 本地消费。客户端仅向宿主转发操作和单个可选 path，系统包装入口是唯一命令映射与参数裁决点。会话元数据由启动层提供，模型不得填 run、镜像、环境、路径根、超时、挂载、解释器或附加参数。未知字段、重复键、多余参数和超长消息拒绝。

| op | path 契约 | 容器内语义 |
| --- | --- | --- |
| js-check | 一个快照普通 .js、.mjs 或 .cjs 文件 | node --check |
| py-check | 一个快照普通 .py 文件 | python3 -m py_compile，缓存仅在临时区 |
| test-file | test/ 直属的非隐藏、非空文件名，以 .test.js 结束 | node --test 运行该文件 |
| test-all | 不允许 path | 固定枚举 test/ 直属、符合当前 test/*.test.js 的全部文件，一次交给 node --test |

路径逐段验证，拒绝绝对路径、空段、点段、反斜杠、选项前缀、控制字符、通配符、拼接符、链接、越界和非普通文件。只用独立 argv，绝不交 shell 解释。全量集合为空或命中不安全文件直接失败，不静默缩减。与 package.json 的 test 脚本语义做回归，脚本改变时需重新核对映射，不能执行工作区自定义 npm 脚本。四项之外不开放命令。

**无 Git 输入的兼容性。** `test/check-sensitive.test.js` 在根目录调用 git check-ignore，直接对裸文件树执行会把 Git 错误当成未忽略。`test/version.test.js` 有严格 CLI 子进程及依赖 origin/main 的 worktree 用例。对单文件和全量测试统一在容器临时副本建立一次性的本地 Git 测试夹具，使用空模板、禁 hooks、固定虚拟身份、无远端 URL，将快照普通项目文件形成基线提交和仅本地的 origin/main 引用，再接入镜像依赖。只在隔离容器内创建元数据，输入快照始终无 .git，不读取 Runner Git 对象、配置或历史。基线仅供既有测试创建差异，不代表主干。确认上述用例真实执行且无新增跳过，若夹具不能满足则如实报失败，不删断言、不改自检脚本。独立的 check:sensitive、check:pre-merge、锁定外仓兼容仍只由正式 CI 给结论。

**回执。** 每次返回 run/attempt、会话内序号、Builder、阶段、快照 SHA-256、依赖指纹、可信镜像 digest、op 与目标、是否实际启动、退出码或信号、分类、耗时及截断标志。未形成的值为空，不编造退出码。仅把经脱敏、限长、去控制序列的错误摘要与关键断言传回模型，标记为外部数据。测试 stdout 不能伪造结构化状态、Actions 命令或登录/额度错误。观测记录由入口输出到受限系统日志，启动层只写脱敏摘要到 Job 日志，禁存提示词、订阅数据和原始输出。按 run/attempt 与最终发布 head 关联，不写入 archive、GitHub status 或待发布补丁。

只有实际完成、退出零、身份仍匹配、无超时或资源异常且清理成功的操作才算对应项通过。区分用例失败、拒绝、忙、依赖不符、锁不可用、镜像不可用、超时、OOM、中断、工具未执行、快照过期及清理失败。保留已观察到的测试退出状态和后续清理错误。语法通过不可替代测试。已知失败先定位并修复、同会话同项复跑，再扩大覆盖。未解决须写明失败和剩余 CI 核验，禁止用缺工具或空结果冒充通过。自测无独立发布否决权，原有身份、补丁、CLI 退出和 CI 门禁照常生效。

### 4.6 三家真实无头接入

维护者在 build 和 revise 两处从可信上下文判定 code 与实际 Builder，授权步骤专用调用，不以 ROLE=builder 或轮次推断。使用管理员安装的固定 MCP 程序，配置仅本次进程有效，临时文件在 checkout 外，退出清除，不改订阅目录或用户全局设置。模型进程保持原有令牌清除、超时进程组、登录错误 10 和额度错误 11。MCP 与包装器不继承订阅或 GitHub 凭据，工作区配置不能替换工具或添加服务器。工具只能在会话中由模型主动调用，禁止会话后自动跑一遍冒充闭环。

| CLI | 保留的启动与权限 | 接入及无头失败处理 |
| --- | --- | --- |
| OpenCode | run、原 opencode-go 订阅模型、build Agent、自动编辑；shell、外部目录及 web 继续 deny | 在现有 OPENCODE_CONFIG_CONTENT 合入本次本地 MCP，只准该工具。验证自动编辑不覆盖 shell 禁令。合并配置失效、工具不可见或等待确认时记未执行 |
| Codex | exec、workspace-write、原工作目录及输出文件 | 进程级 MCP 配置启动同一 stdio 工具，保留 shell 沙箱和原审批边界。验证无 TTY 调用与回执可读，若请求交互或沙箱阻断则限时结束该调用 |
| Antigravity | agy acp --stdio --sandbox --include-default-customizations=false 会话模式、accept-edits 与沙箱；原 agy --print/stream-json 保留为入口未就绪或握手被拒的回退路径 | 启动层以独立 0700 临时目录隔离 HOME（仅软链接订阅令牌文件并隔离配置目录，不复制凭据、不加载全局配置/插件；若宿主使用专用密钥环则沿用会话 D-Bus，不额外创建令牌文件）并与独立桥接目录分置；通过 session/new 的 mcpServers 仅注入 ai-sota-test 与本次桥接环境并显式请求 eager 加载；由 session/set_config_option / session/set_model 应用 mode=accept-edits、模型与思考档位，消费 set_model 返回的 configOptions 并处理 config_option_update；session/request_permission 每次仅申请单次授权（allow_once，缺少时取消），先拒绝 shell 与带 command/cmd/command_line 的调用；edit 仅从 Path/TargetFile 等明确路径键取路径（Target/Edits[].Target 视为源码文本），仅放行工作区内非受保护/控制面/非敏感路径的编辑与精确结构化身份或已核实完整工具名的 ai-sota-test/builder_test（同一结构化身份的多个别名冲突直接拒绝，拒绝近似名称、未知 MCP 与伪造 rawInput）。受保护路径与发布校验 FORBIDDEN_CODE_PATHS 对齐，拒绝 .github、.githooks、.gemini、.git、.agents*、.env*、.sensitive-words、site.local.json、mcp_config.json、hooks.json、.tri-agent*、scripts/ci、deploy/deploy.env*（deploy/deploy.env.example 例外）、deploy/site.local.json*、node_modules、public/vendor、dist/data/backups/reports 与工作区根自身，上述前缀的精确同名路径/文件及子路径均拦截，另拒绝 *.db/*.db-wal/*.db-shm/*.sqlite*；删除/移动额外拒绝 scripts/deploy/public 等受保护目录；仅优先聚合最后一次工具调用后的 agent_message_chunk 段为最终答复（末段为空时前段以空行分隔回退），工具输出与中间话术不混入；失败日志对临时 HOME、桥接目录、套接字与令牌文件路径统一脱敏；ACP 错误分类优先采用结构化 RPC 错误码/消息，仅在缺少 RPC 诊断时参考 stderr，并将 stderr 独立字段写入 acp_error 事件以免 run-agent.sh 按普通失败日志二次改写退出码；工具调用缓存对空容器不覆盖已有非空字段并按 FIFO 淘汰旧条目。退出关闭会话并清理两处临时目录；若无法隔离全局/工作区配置、权限回调未覆盖、交互卡住或工具结果混入最终答复则该席未验收，回退原 --print 路径与正式 CI |

逐家先实测安装版本及配置优先级。三家统一由可信启动层按 4.2 预开连接，MCP 只经会话私有管道转发工具消息；不得为此放宽 CLI 沙箱。若版本根本不支持受限无头工具，保留关闭并记录阻塞，交维护者评估受支持版本，无通用 shell 回退、无跳过全部权限参数。缺工具时保持原编码路径和正式 CI，CLI 自身崩溃仍按原退出逻辑处理。Antigravity 的旧 `agy --print` 模式（含 `--settings`）不支持会话级 MCP 注入，仅作为回退路径，不在其内主动加载全局或工作区 MCP 配置；会话级注入必须使用 `agy acp` 的 `session/new` 与 `session/request_permission`，不得以改写全局/工作区 `mcp_config.json`、放宽 shell/sandbox 或 `--dangerously-skip-permissions` 替代。启用前须在 ora2 实测：隔离临时 HOME 仅软链接令牌文件或沿用 `ai-sota-runner-keyring.service` 的 D-Bus 密钥环时可静默登录且令牌刷新不丢失，核实 `session/new` 的 `_meta.antigravity.eagerMcpServers` 与真实 `session/request_permission` 载荷字段、受保护路径拒绝、最终答复分段与失败日志脱敏均符合上述边界。

维护者同步修订 dev 模板的执行限制和总结要求。宿主仍禁止直接运行仓库命令；仅在具有工具的代码首次实现、评审修订要求先跑相关检查，见失败修复复跑，最后列执行项、当前快照、结果与正式 CI 待验项。无能力场景沿用 CI 说明。修订沿用原 blocking 范围，ci-fix 继续专注外部 CI；不改 design、review 模板。自动化测试覆盖两种控制目录布局和旧部署缺少入口的情形。

### 4.7 宿主安装决策

首期保留三处 `npm ci --ignore-scripts`。专用 Codex、OpenCode 来自用户 .local/tri-agent/agents，agy 来自 .local/bin；控制脚本渲染使用 Node 内置模块，补丁导出依赖 Git。静态路径看不出这三步必须加载项目模块，但模型可能要查看本版本 Fastify 等包的类型声明和实现。安装失败发生在会话之前，沿用原 Job 失败处理，不能记作容器依赖不匹配。

在独立干净工作副本做有无该步骤的配对实验，固定提交、CLI、任务与 npm 缓存初态，交换顺序，三家各覆盖 build 和 revise。分别记录安装、到首个工具可用、容器冷拉与热跑、总耗时；要求实际定位依赖 API 签名及源码行，核对提示词、测试回执、HEAD 断言、补丁内容。只在有可重复收益且能事先明确哪些任务需要类型/源码时，另由维护者决定是否在这两处按需安装，仍跳过生命周期，不向模型开放 npm。证据不足保持现状。ci-fix 另验失败摘要、修复、发布和再派发全链后才能考虑改变，本期不动。

## 5. 测试与验收

### 5.1 CI 自动测试项

新增测试均由 `npm test` 的 test/*.test.js 发现。Node 测试用临时目录、真实子进程和标准库驱动 Python 入口。系统 Docker、GitHub、CLI 分别用受控替身，生产入口不接受替身路径或可切换的环境变量。镜像构建 Job 另在托管机做真容器冒烟。以下每行同时覆盖成功与拒绝。

| 验收维度 | 入口与确定性断言 |
| --- | --- |
| 派发 | tri-agent-auto、tri-agent-gate、tri-agent-convergence 测试从事件、prepare、archive 到再派发。合法手工、双标签、设计合并、已有 PR 修订可到目标步骤。伪标记 fork、非 main、非授权双 actor、错误上游 SHA、失效 attempt、设计与 review 不产生验证调用。保留默认两轮及同 SHA 双审，控制面补丁仍被拒 |
| 设计接力 | tri-agent-auto、tri-agent-gate 覆盖白名单人工合并、授权机器人 squash 及已合并重入。伪 bot、非授权人、最新 hold、错 head 登记、开关关闭或不完整评论均不进入自动 build |
| 发布接力 | tri-agent-gate、tri-agent-convergence 从 published 输出到评论、派发、prepare、archive，覆盖 pr=0 起跑、revision 独立派发、ci-fix 步骤已绿而 Job 仍运行、状态短暂滞后及人工空输入。未发布或评论写失败零派发，缺登记、伪作者、错 PR、旧 attempt、失败步骤、取消和 head 漂移不启动下游修订。验证自动参数组合及失败后不重复推送 |
| 匿名预算 | builder-runner 模拟六连接各调用 30 次，含步骤延迟共至多 30 次 REST，逐次仅走 Git 与按需 raw 同步。超额、分页不全、attempt 变化、摘要不符拒绝握手。对端退出、步骤取消、超时后旧管道不可用，运行中容器回收。模拟 Git 配置污染、raw 重定向、超限、同步中断和 main 再变，不能以旧副本启动 |
| 镜像 | builder-image 以现有两个包文件做向量，项目版本递增不变，依赖、integrity、安装选项、vendor、Dockerfile 逐项变化必变。模拟旧锁、新主干旧分支、工作区伪锁、错误仓库、坏摘要与并发过期候选。断言不匹配时 Docker 零调用，正常冷拉一次后热跑零拉取，锁单改零构建 |
| 权限及内容 | builder-runner 通过连接协议进入真实校验与采集，检查新增、修改、删除、执行位、同长度改写、Git 配置陷阱及忽略文件。仓库内链接指向 /etc/passwd 和模拟订阅目录，另测目录替换、硬链接、FIFO、越界、超限、命令拼接、选项与危险字段。拒绝路径无启动，副本和日志无哨兵，原树与导出补丁无测试副作用 |
| 执行与回收 | 四项映射逐一比对 argv、挂载和权限，真实 Node/Python 正反例在托管测试镜像执行。比较全量文件集合，核查 Git 夹具、Python 驱动、vendor、假 CLI、回环与跳过计数。注入拉取失败、创建后中断、超时、OOM、断连、回收失败、并发和重启，断言无假绿、失败可重入、无关资源保留 |
| 三家调用 | builder-mcp、run-agent 驱动真实启动脚本与可交互的假 CLI，经初始化、列举、调用、失败、编辑、复跑、再次改动、取消和出口复核。覆盖 build/revise 两套模板路径、无 TTY、工具缺失、注入日志、登录和额度退出码、权限配置及非目标阶段。tri-agent-ci-deps 继续核对无项目依赖的控制脚本加载 |
| 回归 | install-runner 保证生产默认值、套接字屏蔽与预检不变。保留 check-sensitive、version 和 worker 原断言。正式 CI 照跑敏感扫描、合并前检查和跨仓兼容，不能用上述替身代替实机证明 |

### 5.2 合并前人工实机核验项

仅维护者在授权后的 ora2 以真实服务环境核验。按片在对应实现评审前把脱敏证据回填到需求的「维护者预核验」。记录主干和候选提交、CLI 版本及实际无头参数（提示词、目录和身份数据脱敏）、run/attempt、镜像和回执，禁止粘贴订阅文件、令牌或原始日志。真实云业务凭据、Headless Chrome 多视口和超大数据量基准均不涉及；这里只需要原订阅、系统隔离和实际仓库派发证据。

1. **准入与最小权限。** 列出 ora2 注册 ID、分配范围、可命中标签的工作流、允许维护者、实际机器人和重跑身份。追踪人工、Issue、人工与机器人设计合并、修订及 CI 自修再派发各一条，核对原 head、授权与登记、评论 ID、上游 attempt、发布步骤时间及下游实际 head。核实握手时活动步骤、对端进程绑定和取消传播时间。用受控拒绝样本验证外部 PR、fork、伪造纳管、未经授权派发均不能进入有能力的 Job。用非目标 Job 直连、复用过期编号、错机连接确认包装器也拒绝。核验 systemctl cat/show、进程实际组、NoNewPrivs、挂载、网络、服务资源、入口各级权限与 sudo 清单。在服务身份内对包装程序及其他命令的非交互 sudo 均应失败，直接 Docker API 仍拒绝，只有合法会话的专用请求成功。
2. **六次闭环。** 用可撤销的测试需求和受控错误断言，每家分别经 build 和一次真实 archive 驱动的 revise，无 TTY、无人工代跑。在每个会话内工具首次返回用例名、断言差异、非零退出及哈希 A，模型编辑后同项在 B 退出零，A 与 B 不同。对齐相同依赖下的 digest 与四项操作，验证全量和两种语法检查。再改源码验证旧回执无效。首个接入片提供 OpenCode，末片补齐其余两家并回归 OpenCode。六会话分列握手延迟、匿名请求数和出口剩余额度，确认复跑不增加 REST 调用，主干查询、raw 下载另计。仅 CLI 启动或假工具成功不计。
3. **权限、网络和写入。** 发送额外 Docker 参数、镜像名、宿主路径、选项、拼接、越界和两种指定链接，检查拒绝先于容器创建。用测试夹具探测虚假凭据哨兵、套接字、出站及回环，检查非 root、无特权、外联失败、回环成功。比对运行前后工作区和发布 diff，只有模型预期编辑，临时文件、Git 夹具、缓存和日志均未进入补丁。
4. **资源和恢复。** 记录空闲、Builder 单跑、Builder 与全量并行时 Runner 及容器各自 cgroup 的 memory.peak、CPU 限流、PID 峰值、OOM 事件和任务盘、Docker 数据盘剩余空间，注明采样窗口与单位。在删除容器前采样。受控触发超时、内存和进程上限、取消 Job、杀客户端、强杀包装进程及服务重启。检查下一次调用或启动完成后无旧容器、目录或专用卷，预置无关容器不受影响。Docker 不可用时应拒绝新验证，恢复后先清理。
5. **镜像更新。** 用一次正常受审的依赖升级记录合入 SHA、受控构建日志、公开包匿名拉取、锁 PR 与新 digest。未合入、合入未换锁两段均核对不匹配，锁生效后冷拉一次、三家热跑复用。仅升项目版本验证无重建，改 vendor 或 Dockerfile 验证指纹变化。分列宿主安装、拉取、采集和执行耗时，执行 4.7 的对照实验。真实主干合入才能观察的结果在相应合入后补录，作为后续启用及最终验收前置，不能用模拟数据提前签收。

### 5.3 试行与路径反查

以三家均通过的生效提交和时间为起点，按创建顺序选连续三个新建纳管标准代码 PR，排除在途、设计、轻量、普通维护和依赖更新。逐 PR 记 Builder、阶段、head、命中用例与失败类别、调用及复跑次数、各段耗时、发布后 CI 自修次数、评审修订次数、CI/双审/合并结果。分列 DEPENDENCY_MISMATCH、超时、工具未执行、场景未触发及过期状态，均不计通过，不能换样本补绿。三家闭环证据单列，试行不要求恰好覆盖三家。

- 正常反查从授权 implement_code 到 prepare、检出、宿主安装、Builder 调用。准入通过后可先刷新可信锁副本，首次任务写入为受控账本和快照，校验成功后才可能拉取和启动。断言失败清理后可再次采集，成功回执只对应最后内容。HEAD 校验及导出后由托管 publish、正式 CI 和双审决定结果。revise 更换为 archive 指定的基线，重新准入，旧会话失效。
- 接力反查从机器人授权合并到 dispatchDesign 登记、派发、prepare 复验。首次建 PR 后若 CI 自修，先有新提交与 CI 派发，再由 publish_ci_fix 输出驱动评论写入和 review_pr。即使发布 Job 尚未结束，成功步骤和匹配登记即可放行。若评论写入后 head 已变，下游 prepare 在派 pending 或调度 Runner 前拒绝，保留上游提交、CI 与评论供核查。独立修订派发同验，另要求发布 Job 成功。
- 阻塞反查从外仓 PR 携伪造纳管标记触发 review_pr 开始。同仓检查在托管 prepare 失败，无自托管 checkout、安装、会话或补丁。合法任务但依赖已合入、锁仍旧时允许产生采集记录，三方比较失败后清理，零拉取、零测试，Builder 收到明确原因，发布仍走原路。若宿主 npm 安装已先失败，则无会话，不能把它统计成上述不匹配。

## 6. 风险与回滚

| 风险 | 处置与恢复边界 |
| --- | --- |
| 无法证明机器人来源、活动步骤不可见、限流或 workflow 摘要变化 | 不开放入口。区分派发不合法与合法任务自测不可用。保留脱敏诊断，恢复需重新核对真实派发，禁止放宽到只验 UID |
| 镜像无法匿名拉取、主干同步中断或锁滞后 | 不回退 tag 或不匹配 digest。维护者修复包可见性、同步或受审更新锁。回退旧锁前须验证当前三方指纹一致，否则维持降级 |
| 候选测试卡死、磁盘压力、入口异常 | 终止所属任务，锁内对账，余量恢复前停止接收。清理失败人工核对账本与 Docker 元数据，禁止清整个 Docker 或 Runner 工作目录 |
| CLI 配置失效、权限意外扩大或凭据疑似暴露 | 立即停用入口并暂停相关任务，按现有安全流程核查和撤销受影响授权。独立回退对应受审接入，恢复原模板与 CI 说明，不能以开放 shell 保持可用 |

**ora2 撤销顺序。** 管理员先暂停派发，停止并禁用 ai-sota-test.socket，枚举并停止对应模板服务实例。核对账本、容器身份及临时目录，执行受限清理并确认无剩余任务。移除本次安装的两个单元、专用 socket、包装程序及配套模块和可信锁副本，重载 systemd，保留已脱敏审计证据。核对原 Runner 服务无新增 drop-in、sudoers 或附加组，运行原安装器 verify，复测 Docker 拒绝、路径隔离、订阅和原 Builder 路径。专用镜像仅在确认无人使用后按 digest 个别清理。主干按反序撤销工具注入与模板、停止镜像发布。恢复旧接力时先停派并排空在途任务，在验证能力已关闭后撤回强制校验，再停发评论 ID，最后移除可选输入，保留历史评论、正常 CI 和已有门禁。无需回滚数据库、站点生产镜像或其他主机。

### 6.1 需维护者确认的假设与决策点

- 确认 ora2 继续专用、可使用系统按连接激活、Runner 注册和仓库分配可核验，接受零 sudo 路线。若要求改用 sudo，必须先解决挂载隔离与整服务授权冲突并重新评审，不能直接落地 drop-in。
- 确认允许的人工与自动派发身份、复用机器人评论的接力证据、共享出口匿名预算与连接期本地撤销边界、Git 和 raw 主干同步来源、公开 GHCR 包及资源余量。未核实的 CLI 无头能力和 GitHub 活动步骤可见性均为启用条件。
- 明确授权开发、主机试装与维护者受保护路径的审入责任，首片合并前书面确认关单安排。方案通过本身不授权主机操作。

## 7. 实施顺序

预计跨镜像、宿主隔离与 CLI 三个子系统，拆成三个可独立测试和合入的代码 PR，每片目标不超过 800–1,000 行，另按既有流程处理受保护文件的维护者配套变更。第一、二片共同构成 OpenCode 首批交付，第三片完成同一期三家验收。普通 Builder 首次只交第一片普通路径及其测试文档，后续以明确交接为准。

1. **镜像基础。** 先提交指纹、测试 Dockerfile、测试向量和文档，无 Runner 权限变化。维护者先审入配套构建 workflow（输入尚未齐备时只报告未初始化，不推送），再合入首片使完整输入首次进入 main，核实初次推送并另审真实锁。验收版本复用、变更重建、匿名冷拉和无 Git 输入全量冒烟。未有有效锁不启用验证。
2. **隔离入口与 OpenCode。** 交付一次性包装程序、系统单元、MCP、回收及负向测试和手册。维护者先在可信主干审入派发校验与仅在专用入口可用时生效的 OpenCode 启动和模板接入，未安装时走原链。授权后由管理员审查并固定候选文件哈希，在 ora2 试装，避免任何 root 程序直接从工作树启动。以真实受信任务取得 OpenCode 初次与修订、权限、资源和异常证据后评审该片。入口故障可独立撤销。
3. **Codex、Antigravity 与三家回归。** 维护者按相同受审流程接入另两家，普通路径交付三家回归、宿主对照和操作文档。实测前两家的两阶段闭环并重跑 OpenCode，完成依赖换锁实证。三家证据齐备后开始三个 PR 观察，再汇总结论。维护者接入变更自身先做托管替身评审，真实 main 派发证据在对应功能片评审前补齐，不允许未合入 workflow 获得测试权限。

各片均保留原同提交 CI 与双审。按实际合入时主干版本确定 x.y.z，向下兼容功能升 minor，独立小修或文档升 patch，重大破坏性变更才升 major。同步 package.json、package-lock.json、README.md、CHANGELOG.md，仅对实际改动的 docs/*.md 更新项目版本基线与日期。不改 discuss/worker.py 或讨论锁。方案 PR 不升版。

首片前若有持续自动合并授权，维护者先用 `/tri-agent hold-code` 暂停。按现有交付分类核实每片及锁、提示词等普通关联 PR。需部署的在父单验收前用 `skip_issue_close` 或显式排除父单；免部署会自动关单的按独立子需求、各自方案和交接办理。不能仅凭关联措辞推定不会关单。每片合并并清理分支后，把已合入 PR、下一片号和验收范围写入需求正文或已合并方案，再从 main 派发。修订、续做、CI 自修不跨片。三家全部验收、试行和交付义务完成前保持父单打开。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- 以实际 CLI 版本确定进程级配置传递语法、流式消息解析及管道关闭顺序，单测固定工具名、无头超时与权限不变量。
- 在固定上限内据 ora2 峰值调整采集块大小、输出保留长度和状态短暂滞后的复查间隔，以同一失败用例检查诊断可读性。
- 测试夹具内部目录布局、镜像内依赖接入方式和清理辅助函数签名由全量冒烟及中断测试确定。不得改变无宿主 Git 输入、同一白名单、三方指纹一致、零工作区写回及失败不计通过的约定。
