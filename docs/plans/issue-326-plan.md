# 讨论组跨轮次强席阻塞项追踪与自动续修效果评估（三期）

> 版本 v1.88.0 · 更新日期 2026-12-29 · 状态：待实施

Relates to #326

## 1. 问题与目标

一期 #324 已落地第四轮续做增量复核与定向补证（`v1.84.0`）；二期 #325 第一片（站点事务与协议）已随 `v1.88.0` 合入主干，其剩余片（执行器取证恢复与后台联调）合入后即可完成第四轮最多两次有限自动续修。但目前仍只有单轮失败摘要（`review-blocked`）和按批次记录的 `topic_r4_attempts`，缺少跨轮次的强席阻塞项对象追踪与自动续修收益评估：

1. **无法区分问题演变形态**：单轮摘要看不出强席阻塞项是“同一命题经修订后仍未解决”“同产品同范围内的不同新命题”还是“已闭环后因新证据重新出现”，人工复盘只能翻查多份归档目录。
2. **缺少自动续修收益与边际成本度量**：站点无法按议题去重统计实际人工介入率、两次内自动续修通过率（区分第四轮复核通过与独立终审交付）、第二次自动续修边际通过率、已闭环阻塞项重开率，也无法量化每成功交付一篇所消耗的追加 Token、模型调用次数与执行耗时。
3. **历史与缺失口径缺乏约束**：若无显式记录区分“历史缺失 / 采集不完整 / 技术中断 / 未结案 / 转人工与实际人工介入”，统计极易将缺失值折算为零或把未完成/缺失记录压低通过率，误导后续是否需要语义关联或独立熔断的决策。

**可量化成功标准：**

- **全链可追溯与历史不可覆盖**：每个强席阻塞项在执行器私有记录中具备唯一稳定标识，逐轮追加记录首次轮次、席位与原文定位、命题及范围、修改目标锚点、对应稿件摘要、修订依据、复核结论、连续失败次数（区分自动与人工修订）与重开原因；新轮次仅追加不覆写历史轮次。
- **确定性锚点零误合并与零静默消解**：仅凭显式延续 ID 与程序核实的跨版本锚点（同议题、同席位、有效原文定位、范围与修改目标/命题维度一致，且具备能唯一区分具体论断的稳定条款/证据标识或跨版本原文定位溯源关系）建立版本链；缺少锚点或锚点冲突时独立建项并标注待核实；严格区分调度器可信派发表决（`trusted_dispatch`）与工作区可写归档观测（`untrusted_workspace`），非 `APPROVE` 表决要求席位可信原文中一对一绑定 `blockerId` 的可程序核验闭环信号，绝不凭缺席、相似度或模型建议自动合并、消除或驳回强席异议。
- **严格观测解耦，不改变二期主状态机**：追踪与统计仅作评估，#325 主状态机为唯一权威；需分批的脱敏同步在有效租约内、核心 `fail`/`complete` 前完成有限尝试；追踪载荷异常、同步失败、附表写错或私有账本损坏时只隔离告警并降级为“追踪缺失”，绝不阻止、回滚或改变 #325 的准入、两次上限、转人工时机、一次通知及原复审/普通异议/独立终审门禁。
- **评估口径严谨可核验**：后台在现有管理页面直接展示时间窗内的轻量统计与口径说明，比率采用已有已知有效结论分母并单列覆盖率、历史缺失、未结案与技术中断；缺失不作零值、不拿会话数替代调用次数、分母为零显式置空、重放幂等去重，公开页面与通知零暴露私有材料。

## 2. 范围与非目标

**前置依赖：** 本方案的代码实施在 #325 剩余代码 PR（执行器取证恢复与后台联调）合入主干后启动，并沿用 #324 的增量复核与定向补证规则。

**本次范围：**

- **执行器私有强席阻塞项追踪**：在 `STATE_DIR` 下维护按议题与重提代次隔离的私有阻塞项账本，覆盖 `r2`/`r3`/`r4`（含非灰度、纯原生及普通复审兼容路径），按冻结席位策略识别强席位，区分调度器可信派发表决（`trusted_dispatch`）与工作区可写归档观测（`untrusted_workspace`），捕获 `missing_strong_objections` 补记前的原始结果，与现有普通核验异议账本（`STATE_DIR/objections/`）职责完全解耦；在有效租约内、核心 `fail`/`complete` 前经有界分批/增量协议向站点上报必要且经白名单校验的脱敏摘要（fail-open 不阻塞核心回调）。
- **确定性锚点关联、显式闭环与计数**：以显式延续 ID 为主，程序核对席位、原文定位、范围、修改目标/命题维度及能唯一区分具体论断的稳定条款/证据标识或跨版本原文定位溯源；仅 `trusted_dispatch` 席位可触发自动闭环与有效延续，非赞成表决要求席位可信原文中一对一绑定 `blockerId` 的可核验闭环信号；区分首次提出（不计修订失败）、实际修订后仍未解决（区分自动/人工/常规修订计次）、已闭环后带新证据重开（总自动预算不重置）以及不计次情形（重放、额度暂停、技术失败）。
- **独立于再次申请资格的自动续修周期结果与可核实投入采集**：区分原自动周期身份（`auto_no` + `origin_resume_event_id`）、实际执行批次（`start_event_id` + `dispatch_resume_event_id`）与实际人工介入标志；在现有 `/internal/worker/topics/:id/report`、`fail`、`complete` 上扩展可选的独立周期结果与投入上报，按数据源严格界定可核实 Token、模型调用次数与执行耗时，无法证明时输出缺失。
- **站点轻量持久化与后台评估展示**：在 `createTopicStore` 同库新增轻量附表（不升 `schema_version`），在现有后台 `/admin/topics` 与 `/admin/topics/:id` 页面提供时间窗统计、脱敏阻塞项列表与明文口径说明。

**非目标（范围红线）：**

- 不做模糊语义匹配、向量相似度聚类或由模型驱动的自动合并/自动消解/自动驳回。
- 不做按重复阻塞项连续失败次数的独立熔断，不改变 #325 的准入白名单、两次上限、队尾重排、租约释放与一次转人工通知逻辑，不设置未经真实样本基线验证的通过率硬门槛。
- 不引入独立分析服务、外部指标库、常驻后台聚合进程或新的第三方 npm / Python 依赖。
- 不修改现有五席互评、法定人数、票源证明、必需交付校验、强席否决、普通异议账本职责（`objections.json`）及 Codex 独立终审流程。
- 不修改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 等研发控制面，不改动部署回滚命令与外部讨论组锁定提交（保持 `5b228194e990cb848513e4eb55d771062977d825` 并完成契约核对）。

## 3. 现状与约束

> 取证说明：本阶段按无头执行规约全程使用内置 `read_file` 直接读取仓库源码、测试、契约样本与文档核实；若代码阶段因 #325 后续片合入出现新增局部符号，须以合入后的主干文件复核对齐。

1. **站点事务与二期基线（`v1.88.0` 已合入）**：
   - `src/services/topics.js` 已在 `createTopicStore` 中幂等创建附表 `topic_r4_attempts`（不改 `src/db.js` v31）。`claim()` 在 `prepareAutoR4Binding()` 中计算 `canSubmit`，当已用两次（`used >= 2`）或灰度关闭时明确令 `canSubmit = false`（但仍维持已承诺续做的领取与执行）。
   - `fail()` 在同步 `BEGIN IMMEDIATE` 事务内结算 `r4Attempt` 并以 `businessPayload = { message, reviewFailure, r4Attempt }` 计算 `resultDigest` 做幂等重放保护；普通 `fail` 无 `r4Attempt`，当前缺少独立于再次申请资格的有效复核结果契约。
   - `requeue()` 在自动续修在途技术失败后执行人工重排时，写入新的 `mode='manual'`、`source='auto-continuation'` 的 `resume` 事件，同时保留原 `autoResumeId`、`parentAttemptId`、`autoNo`；再次 `claim()` 时 `classifyBatchSource()` 会据此返回 `source='auto'` 且 `resumeEventId` 指向新的人工重排事件 ID。因此三期必须分离“原自动周期身份”与“本次实际执行批次及人工介入标志”。
2. **执行器复审取证、席位策略与用量记录（`discuss/worker.py` `v1.21.0`、`discuss/usage_collect.py`）**：
   - 议题私有键统一使用 `_topic_key(t)`（`id:publicId` 或 `id:publicId:r<resubmits>`）；普通核验异议账本存于 `STATE_DIR/objections/`，终审由 Codex 以 `OBJECTION_VERDICT` 核销。
   - Protocol 2 冻结席位策略（`configured_seats()`）中，仅 `votingPolicy == 'strong'` 的席位才是强席位（例如 `test/fixtures/r4-auto-revision.json` 中 `verifier` 为 OpenAI/Codex，其策略为 `ordinary_required` 而非强席）。
   - `docs/plans/issue-325-plan.md` 仅在协商取证的 `r4` 要求完整结构化 `blocking[]`；现有 `r2`/`r3` 及非协商 `r4` 允许简略 `blocking[]`（`seat`/`issue`/`location`），`check_review()` 会在纯原生路径走 `check_review_result()`、在兼容/务虚路径走 `control.verdict`，并在漏报时通过 `missing_strong_objections()` 追加 `source="worker"` 补记项。`load_council_verdict()` 明确注明工作区 `verdict.json` 属模型可写数据（只用于补记、不用于放宽），且 `verify_model_archive()` 只核对冻结席位配置（`config/council-seats.json`）与席位计划（`plan/seats.json`），不能证明表决内容真实；仅经过 `CouncilDispatch.verify()` 且在 `seat_origin_proofs` 中完成 `artifactSha256` 校验的席位才具备调度器可信表决。
   - `usage_attribution()` 与 `seat_usage_record()` 的现有记录结构存在异构粒度：Claude 在 `models[].messages` 记录按 `(message.id, requestId)` 去重的请求消息数，而 `totals[k].sessions` 仅是去重会话数；兼容席位 `CouncilDispatch.calls` 每条对应一次席位 CLI 调用（**无 `requestCorrelationId`**），单次 CLI 可产生多次续写或重试并由 `validate_council_evidence()` 核验后汇总为 `upstream_requests`、`upstream_successes`、`upstream_retry_statuses`，而逐请求 `correlationId` 位于调度器持有的 `CouncilDispatch.artifacts` 的 `evidence` 中，且 CLI 未返回 `usage` 时 `usage_reported=false` 但 `tokens` 字段仍可为全零值；`seat_usage_record()` 当前却把每条 CLI `call` 按 `totals[k].sessions += 1` 混入会话数；Codex 与 Antigravity（`agy`）的现有采集仅输出会话级累计 Token 且带 `partial` 跨窗标记，无可靠请求次数；`opencode` 尚未进入 `usage_collect.py` 的 `SUPPORTED_RUNNERS`；且采集结果可能携带 `collect_warnings`、`errors` 或 `partial=true`。因此绝不能用 `sessions` 或 `len(CouncilDispatch.calls)` 替代模型调用次数，也不能仅凭 `incomplete_attribution` 或零值 `tokens` 判断完整性。
   - 讨论组锁定提交固定在 `discuss/discussion-group.lock`（`5b228194e990cb848513e4eb55d771062977d825`），对应契约样本位于 `discuss/fixtures/discussion-group/verdict-*.json` 并由 `discuss/test_discussion_compat.py` 与 `test/discuss-setup-pin.test.js` 守护。
3. **安全与隔离约束（沿用 `docs/security.md` 与 `docs/discussion-worker.md`）**：
   - 后台页面复用会话认证、CSRF、Origin 校验与现有 `html` 自动转义；不新增公开写接口，不放宽 CSP（无内联脚本、无第三方脚本）。
   - `/internal/worker/*` 仅监听本机回环且要求 `DISCUSS_WORKER_TOKEN` 恒时 Bearer 校验与认证失败限流；模型子进程零站点令牌且无法写入 `STATE_DIR`。
   - 前台 `/topics`、`/topics/:pid`、提交人邮件（`src/lib/topic-mail.js`）、管理员 PushPlus/邮件通知及公开 `topic_events`（`internal=0`）严禁出现私有原文摘录、归档路径、管理员续做说明、阻塞项细节或凭据。

## 4. 方案设计

### 4.1 定位清单

下表未标“新增”的均为已有文件与入口；新增模块与测试单列标明。

| 仓库相对路径 | 关键入口 / 路由 / 符号 | 对应测试文件 |
| --- | --- | --- |
| `src/services/topics.js` | `createTopicStore`、`claim`、`report`、`fail`、`complete`、`requeue`、`cancel`、`remove`、`purgeUnverified`、`purgeRejected`；新增 `topic_r4_continuations`、`topic_r4_runs`、`topic_strong_blockers`、`topic_strong_blocker_sync` 附表及事务隔离读写接口 | `test/topics.test.js`、`test/r4-metrics.test.js`（新增）、`test/maintenance-gate.test.js` |
| `src/services/r4-metrics.js`（新增） | `computeR4Metrics`、`parseR4MetricsWindow`、`R4_METRICS_WINDOWS`（纯口径聚合、时间窗归批、已知有效结论分母、覆盖率与缺失保护） | `test/r4-metrics.test.js`（新增） |
| `src/routes/topics.js` | `registerAdmin`（`GET /admin/topics`、`GET /admin/topics/:id`）、`registerWorker`（`POST /internal/worker/claim`、`/report`、`/fail`、`/complete` 透传可选脱敏追踪与周期结果，保持 #325 `businessPayload` 不变） | `test/topics.test.js`、`test/r4-metrics.test.js`（新增）、`test/topic-admin-notify.test.js` |
| `src/views/admin-topics.js` | `topicsAdminPage`、`topicAdminPage`、`autoR4Panel`；新增 `r4MetricsPanel`、`strongBlockersPanel` 与折叠口径说明 | `test/views.test.js`、`test/r4-metrics.test.js`（新增） |
| `src/views/topics.js`、`src/lib/topic-mail.js`（只读回归） | 前台议题列表/详情与提交人邮件模板（保持不变，回归确认零泄露） | `test/topics.test.js`、`test/topic-admin-notify.test.js` |
| `discuss/worker.py` | `Worker.run_topic`、`Worker.run_stage`、`Worker.check_review`、`Worker.prepare_r4_resume`、`Worker.record_stage_usage`、`Worker.restore_council_progress`、`configured_seats`、`build_prompt`；新增私有强席阻塞项账本、确定性锚点与显式闭环核验器、按批次隔离的投入累计器 | `discuss/test_r4_tracking.py`（新增）、`discuss/test_worker.py`、`discuss/test_usage.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| `discuss/discussion-group.lock`、`discuss/fixtures/discussion-group/verdict-critique-revise.json`、`verdict-unparsed.json`、`verdict-opinions-only.json`（只读核对） | 锁定讨论组提交 `5b228194e990cb848513e4eb55d771062977d825` 与既有 `verdict.json` 契约样本 | `discuss/test_discussion_compat.py`、`test/discuss-setup-pin.test.js` |
| `test/worker-python.test.js` | Python 单元测试聚合入口（纳入 `discuss/test_r4_tracking.py`） | `test/worker-python.test.js` |
| `test/fixtures/r4-auto-revision.json`（复用）、`test/fixtures/r4-tracking-metrics.json`（新增） | 双端共用的合成正例、跨轮阻塞项锚点样例、多源用量样例与混合统计数据集 | `discuss/test_r4_tracking.py`（新增）、`test/r4-metrics.test.js`（新增）、`test/worker.test.js` |

### 4.2 执行器私有强席阻塞项追踪、多轮次取证与故障隔离

**存储位置与隔离：** 在调度器私有目录建立 `STATE_DIR/strong-blockers/<sha256(_topic_key)>.json`（目录 `0o700`、文件 `0o600`、`O_NOFOLLOW` 原子替换写入），严格按 `_topic_key(topic)`（含 `id`、`publicId` 与 `resubmits`）隔离，杜绝跨议题、跨重提代次或整数 ID 复用串账。普通核验异议账本 `STATE_DIR/objections/` 的结构、读写路径与终审 `OBJECTION_VERDICT` 对账逻辑保持原样，强席阻塞项永不写入 `objections.json`。

**多轮次可信事实来源（覆盖 `r2`/`r3`/非灰度/纯原生与协商 `r4`）：**

1. **强席身份严格取自冻结席位策略**：通过 `configured_seats(self.model_config, defaults)` 仅选取 `votingPolicy == 'strong'` 的席位（protocol 1 回退 `skeptic` 与 `verifier`）。当 `verifier` 冻结为 `ordinary_required`（如非 Claude 核验席）时，归入现有 `ordinary_objections` 账本，绝不混入强席阻塞项追踪。
2. **版本身份与表决可信度分级（`seatVerdictTrust`）**：
   - **`trusted_dispatch`（可信派发表决）**：存在 `CouncilDispatch.verify()` 产出的 `control.verdict`，且该强席 `S` 位于 `control.verdict["seat_origin_proofs"]` 中（`verified=true` 且末阶段原文 SHA-256 与 `artifactSha256` 一致），使用 `control.run_id` 作为 `attemptId`，并由调度器对正式归档目录（`summary.json`、`verdict.json`、席位阶段原文与送审材料）计算确定性 `archiveDigest`。仅此类席位表决允许进入自动闭环、显式闭环、有效延续计失败与重开判定。
   - **`untrusted_workspace`（可写归档观测）**：纯原生或非协商取证路径（含 `r2`/`r3` 与非灰度 `r4`，经 `load_council_verdict()` 读取本阶段最新正式运行归档 `verdict.json`，不接受顶层旧副本，即便 `verify_model_archive()` 通过）或混合配置中未经 `CouncilDispatch` 派发的原生强席。由于 `verify_model_archive()` 只核对冻结席位配置与席位计划，不能证明表决内容未被工作区改写，此路径**严格保持原有复审门禁与 `missing_strong_objections()` 补记逻辑不变**，但在私有追踪账本中按以下边界降级处理：
     - 若 `verdict.json` 缺失或损坏，不虚构版本链，记录 `tracking_gap='verdict_unavailable'`；
     - 即使 `verdict.json` 存在且声称 `APPROVE` 或含闭环声明，**绝不**自动闭环既有阻塞项（防止工作区改写表决污染 `everResolved` 与重开率），也**绝不**据此认定有效延续（`continued`）、递增失败次数或自动重开；
     - 仅以只读观测落账（`verdictTrust='untrusted_workspace'`、`needsVerification=true`）：新增问题独立建观测项（`linkStatus='unverified_workspace'`、`consecutiveFailures=0`）；既有 `OPEN`/`REOPENED` 项维持原状态，仅追加待核实观测记录（如 `reviewConclusion='unverified_workspace_approve'`）。
3. **捕获 `missing_strong_objections()` 补记前的原始结果**：在 `check_review()` 中先保存宿主原始 `result["blocking"]` 快照，再执行既有 `missing_strong_objections()` 补记写回。三类输入分级落账且**额外追踪字段缺失绝不改变原有复审门禁**：
   - **完整核验项（`evidenceQuality='verified'`）**：宿主在原始 `blocking[]` 中给出了席位、阶段、报告/送审材料定位、原文引句、`proposition`、`scope` 及 `target_object`/`claim_dimension`（及可选 `claim_anchor_id`），且全部通过调度器针对正式归档与当前稿件的确定性核对。
   - **简略或半结构化项（`evidenceQuality='brief_or_partial'`）**：常见于 `r2`/`r3` 或非协商 `r4` 的旧式 `blocking[]`（仅含 `seat`/`issue`/`location`）或缺少部分追踪锚点字段；调度器仍绑定该席位正式归档原文文件（`<archive>/<phase>/<index>-<persona>.md` 及其 SHA-256）建项记录首次阻塞，不漏记首次轮次，并标记 `needsVerification=true`（不因缺字段阻断原复审流程）。
   - **宿主漏报、执行器补记项（`evidenceQuality='worker_supplemented'`）**：仅由 `missing_strong_objections()`（`source='worker'`）补出的强席否决项，在私有账本中显式标注 `origin='worker_supplemented'`、`needsVerification=true`，绑定席位正式归档原文 SHA-256 防止漏记，**严禁将补记项视作宿主已核实证据**，亦不可用于自动闭环或满足 #325 准入。

**数据结构、只追加不变量与 Fail-Open 故障隔离：**

| 层级 | 核心字段 | 不变量与隔离边界 |
| --- | --- | --- |
| 账本顶层 | `version: 1`、`ledgerVersion`（单调递增整数）、`lastSyncedLedgerVersion`、`blockerSyncIncomplete`、`topicKey`、`topicId`、`publicId`、`resubmits`、`roundSeq`、`processedAttempts`、`trackingDegraded`、`items[]` | `processedAttempts` 以 `attemptId` 与 `archiveDigest` 双键去重；重放已处理归档直接幂等跳过。 |
| 阻塞项主体 (`items[]`) | `blockerId`、`ledgerSeq`、`firstRound`（`stage`/`roundSeq`/`attemptId`/`archiveRel`/`archiveDigest`/`recordedAt`）、`seat`、`seatIndex`、`anchor`（`seat`/`seatIndex`/`materialRole`/`sectionPath`/`targetObjectKey`/`claimDimension`/`scopeKey`/`claimAnchorId`/`spanSnapshot`/`firstSourceFile`/`firstSourceSha256`/`firstQuoteDigest`）、`currentStatus`（`OPEN`/`RESOLVED`/`REOPENED`）、`linkStatus`、`evidenceQuality`、`verdictTrust`、`needsVerification`、`consecutiveFailures`、`autoFailures`、`manualFailures`、`standardFailures`、`everResolved`、`reopenCount`、`lastReopenReason`、`history[]` | `blockerId` 采用确定性格式 `SB-<firstStage>-<8hex>`（由 `topicKey`、`firstAttemptId`、`seatIndex`、`phase`、`materialRole`、`startLine`、`endLine`、`quoteDigest`、`ordinal` 计算 SHA-256 前 8 位），崩溃重启可复现且终生不变。 |
| 轮次历史 (`history[]`) | `roundSeq`、`stage`、`attemptId`、`archiveRel`、`archiveDigest`、`seat`、`phase`、`sourceFile`、`sourceSha256`、`verdictTrust`、`materialRole`、`sectionPath`、`startLine`、`endLine`、`quote`、`quoteDigest`、`targetDigest`、`targetObjectKey`、`claimDimension`、`claimAnchorId`、`spanSnapshot`（前轮核实区间文本/行范围与对应稿件/送审文件 SHA-256 摘要，供跨版本 diff 溯源）、`proposition`、`scope`、`manuscript`（`reportFile`/`reportSha256`/`r4MaterialsSha256`）、`revisionBasis`（`mode`/`stage`/`startEventId`/`originResumeEventId`/`dispatchResumeEventId`/`prevReportSha256`/`reportChanged`/`basisSummary`）、`reviewConclusion`、`closureEvidence`、`statusAfter`、`consecutiveFailuresAfter`、`reopenReason`、`linkStatus`、`conflictReason`、`evidenceQuality`、`prevEntrySha256`、`entrySha256`、`recordedAt` | **只追加不覆盖**：写入前程序校验 `new_item.history[:len(old)] == old_item.history` 且哈希链连续；顶层计数与状态全部由 `history[]` 确定性派生。 |

**严格 Fail-Open 降级（不阻塞主链路）：** 仅在有效正式复审采纳归档后更新私有账本。所有追踪读写包裹在独立异常隔离边界内：若私有账本文件损坏、权限异常、哈希链校验失败或写盘报错，**绝不中断讨论或改变 #325 准入与转人工时机**，而是将损坏文件原子改名隔离留证（`<hash>.corrupt.<ts>.json`，绝不静默清空覆写），在内存中置 `tracking_degraded=true`、向后台发送内部告警事件（`internal=True`），并继续核心讨论与 #325 主流程。历史旧议题无此文件时视为空初始态，不追溯推断历史轮次已通过；核心复审的归档缺失仍沿用既有 #324/#325 门禁，仅追踪子系统遵循隔离降级。

**单向参考投影：** 在后续修订/复审阶段开始前，由调度器从私有账本生成只读参考清单（含 `blockerId`、席位、当前状态、命题摘要、`scope`、`targetObjectKey`、`claimAnchorId`、上次章节定位）注入 `build_prompt()`（或单向导出 `wd/sota/strong-blockers-ref.json`），方便模型引用延续 ID 或给出显式闭环依据（同时提示强席：若本轮仍投非赞成票且确认某既有阻塞项已解决，须在正文末尾单独行输出 `BLOCKER_RESOLVED: <blockerId>`）；调度器永不回读工作区副本作为权威状态。

### 4.3 确定性跨版本锚点关联、显式闭环、失败计次与重开契约

**程序核实的跨版本具体论断定位锚点：** 模型在 `blocking[]` 中声明 `proposition`、`scope`（产品/模块/适用条件）、`target_object`（被质疑的对象/条款/指标名称）、`claim_dimension`（固定枚举：`fact_evidence`/`threshold_spec`/`architecture_boundary`/`security_isolation`/`compatibility`/`cost_performance`/`logic_consistency`/`other`），以及可选的 `claim_anchor_id`（固定条文 ID、编号条款或证据条目编号）、`continuation_id` 与 `reopen_reason`。调度器**不信任模型自填定位或哈希**，而是针对实际送审材料与当前稿件独立核实并派生确定性锚点：
- `sectionPath`：调度器按当前稿件/送审文件的真实 Markdown 标题层级计算 `startLine..endLine` 所属规范章节路径（节选文件结合节选原稿起始行映射）；
- `targetObjectKey` 与 `scopeKey`：分别为规范化后的 `(target_object, claim_dimension)` 与适用范围键，且要求 `target_object` 在核实的 `startLine..endLine` 上下文中可定位；
- **宽泛对象名+维度不足以建立关联**：同一产品同一适用范围内，关于同一指标的“默认阈值”与“最大允许阈值”分处不同段落/条款，但可能共享相同的 `scopeKey`、`claimDimension`（`threshold_spec`）与宽泛 `target_object`。因此无论是**延续**还是**重开**，除满足 `seatVerdictTrust == 'trusted_dispatch'`、同 `topicKey`、同 `seat` & `seatIndex`、无同轮重复声明 `continuation_id`、`evidenceQuality='verified'`、`scopeKey` 一致、`claimDimension` 一致、`targetObjectKey` 一致外，程序还必须核实**至少一项能唯一区分具体论断的确定性定位关系**：
  1. **唯一稳定条款/证据标识（`claimAnchorId`）**：固定条文 ID、编号条款或证据条目编号在父项 `P` 与本轮经调度器核实的 `startLine..endLine` 原文区间内均**逐字出现**且能唯一标识该具体论断；或
  2. **跨版本原文定位溯源（`spanLineage`）**：调度器直接对父轮与本轮实际归档/快照的送审材料或工作稿执行确定性行级/段落级 diff（限定于对应 `materialRole`，支持同段修订与整块搬移映射），确认本轮核实的 `startLine..endLine` 与父项 `P` 前轮目标区间（重开时为闭环前/闭环轮的目标区间）存在明确的行/段落重叠、局部修改替换或整块搬移溯源关系。仅存在段落重叠或局部替换时，还必须能将该具体论断唯一映射到父项原论断；同一段落包含多个独立论断（如默认阈值与最大允许阈值，或同段不同句描述不同缺陷）而无法逐字/锚点唯一对应父项原论断时，不得按同段或区间重叠认定延续或重开，必须按冲突或锚点缺失保守降级。
- 凡两处核实引文落于互不重叠、无 diff 溯源关系的独立段落/条款且缺乏共同逐字出现的唯一 `claimAnchorId`（即便 `continuation_id`、`scopeKey`、`claimDimension` 与宽泛 `target_object` 全部一致），或整章大幅重写导致无法确定性唯一映射到 `P` 的原区间，一律拒绝建立延续或重开关系。

| 场景 | 确定性判定条件 | 处置结果 |
| --- | --- | --- |
| **首次新问题** | 无 `continuation_id`，本轮定位与锚点有效，且同席位无未闭环历史项（或具备明确区分的 `scopeKey`/`targetObjectKey`/独立区间） | 生成新 `blockerId`，`currentStatus='OPEN'`，`linkStatus='new'`，`needsVerification=false`，`consecutiveFailures=0`。 |
| **同一命题延续（含换措辞）** | `seatVerdictTrust == 'trusted_dispatch'`，提供 `continuation_id` 命中同 `topicKey` 账本中 `OPEN`/`REOPENED` 父项 `P`，且：① 同 `seat` 与 `seatIndex`；② 同轮无重复声明同一 `continuation_id`；③ 本轮为 `evidenceQuality='verified'` 且 `P` 具备可核验父锚点；④ `scopeKey`、`claimDimension`、`targetObjectKey` 一致；⑤ **通过 `claimAnchorId` 逐字共有核验或 `spanLineage` 跨版本原文定位溯源** | 保留原 `blockerId` 与版本链，`linkStatus='continued'`，追加 `history[]`；满足实际修订前提时按修订来源使对应连续失败计数加 1。 |
| **已闭环后带新证据重开** | `seatVerdictTrust == 'trusted_dispatch'`，提供 `continuation_id` 命中同 `topicKey` 账本中 `RESOLVED` 项 `P`，满足同席位、不重复声明、`scopeKey`/`claimDimension`/`targetObjectKey` 一致及 **⑤ 具体论断的 `claimAnchorId` 或 `spanLineage` 核验**，具备本轮新归档的已核实定位与新证据/稿件摘要（与闭环轮不同），且提供非空 `reopen_reason` 与固定原因码（`new_evidence`/`post_fix_regression`） | 保留原 `blockerId`，状态转为 `REOPENED`，`reopenCount += 1`；重开当轮视为新故障序列首次出现（连续失败归 0，历史累计与 `history[]` 完整保留），**绝不重置 #325 的两次自动续修总预算**。 |
| **同产品同范围不同命题（无延续 ID）** | 未传 `continuation_id`，且 `scopeKey`、`targetObjectKey`/`claimDimension` 或独立原文区间与既有未闭环项明确区分 | **严禁合并**；创建独立新 `blockerId`（`linkStatus='new'`）。 |
| **误填有效延续 ID / 同对象同维度不同论断 / 锚点冲突（待核实）** | `continuation_id` 不存在/跨议题、`seat` 不一致、`scopeKey`/`targetObjectKey`/`claimDimension` 不匹配、**同对象同维度同范围但两处引文属互不重叠且无溯源的独立论断（延续或重开分支均适用）**、**同一段落/区间含多个独立论断且无法唯一映射到父项原论断**、大幅重写无法唯一映射、同轮争用同一 `continuation_id`、父项锚点不完整无法核实，或指向 `RESOLVED` 项但缺少新证据 | **严禁合并、覆盖、计失败或重开**；父项历史与计数零改动，新建独立记录并标记 `linkStatus='conflict'`、`needsVerification=true`、记录 `conflictReason`（如 `disjoint_claim_span_or_anchor`）与 `claimedContinuationId`。 |
| **可写归档观测 / 锚点缺失（待核实）** | `seatVerdictTrust == 'untrusted_workspace'`（纯原生或非可信派发路径，即便 `verify_model_archive()` 通过），或同席位存在未闭环项但省略 `continuation_id` 且无法以有效锚点区分、或早期/非协商轮次仅提供简略定位或由执行器补记 | **严禁合并、闭环、计失败、重开或驳回**；新建独立 `blockerId`，标记 `linkStatus='unverified_workspace'` 或 `'missing_anchor'`、`needsVerification=true`，`consecutiveFailures=0`。 |

**显式可核验闭环规则（严格区分可信表决，杜绝非赞成静默消解与跨项错引）：** 在一次有效正式复审（`complete=true`、`collected_only=false`、`required_delivery_met=true`、强席表决已解析）中，对于强席 `S` 此前处于 `OPEN` / `REOPENED` 的阻塞项 `B`：
- **前置门禁（非可信路径零闭环）**：若 `seatVerdictTrust != 'trusted_dispatch'`（如纯原生 `verdict.json` 属模型可写数据，即便 `verify_model_archive()` 通过），**一律禁止自动或显式闭环**；`B` 保守维持原状态并追加待核实观测记录（`reviewConclusion='unverified_workspace_approve'` 或 `'unverified_workspace_observation'`，`needsVerification=true`）。
- **情形 A（`seatVerdictTrust == 'trusted_dispatch'` 且 `S` 正式投 `APPROVE`）**：确定性判定 `B` 已闭环（追加 `RESOLVED` 轮次记录，`everResolved=true`，附调度器可信 `APPROVE` 结论作为闭环依据）。
- **情形 B（`seatVerdictTrust == 'trusted_dispatch'` 且 `S` 仍投 `REVISE`/`REJECT`/`BLOCK`）**：仅凭缺席或泛化引文存在于归档中**不足以**证明该引文确认的是特定 `B`。必须同时满足五项程序可核验条件才可将 `B` 判为 `RESOLVED`：① 调度器经 `prose_lines()` 规则解析席位 `S` 本轮**可信归档末阶段原文**（SHA-256 经 `CouncilDispatch` 核验），在围栏代码/引用块之外命中绑定 `B.blockerId` 的结构化闭环行 `^BLOCKER_RESOLVED:\s*(SB-r[234]-[0-9a-f]{8})\b`（沿用本仓库终审 `OBJECTION_VERDICT:` 机器行绑定范式）；② **一对一不可复用绑定**：该行明确指向 `B.blockerId`，若宿主在 `resolved_blockers[]` 中声明了 `B`，其 `blocker_id` 与逐字引文/行号必须与席位 `S` 可信原文中该条 `BLOCKER_RESOLVED: <B.blockerId>` 行一致，严禁多个阻塞项共用同一闭环证据或用 `B1` 的闭环证据关闭 `B2`；③ 本轮同席原文不存在对 `B.blockerId` 的自相矛盾信号（如同时在 `blocking[]` 中延续 `B` 或重复冲突声明）；④ 自 `B` 上次未解决轮次以来稿件/送审材料 SHA-256 确实发生变更；⑤ 席位 `S` 本轮无 `missing_anchor`/`conflict`/`worker_supplemented`/`unverified_workspace` 待核实项。
- **否则（未输出对应机器行、跨项错引或任一条件不满足）**：`B` 保守维持 `OPEN`/`REOPENED` 并标记 `needsVerification=true`（`closureStatus='unverified_omission'` 或 `'invalid_closure_binding'`），仅追加观测记录，不误判闭环、不计失败，绝不以模型遗漏消除强席异议，原复审门禁不变。

**连续失败计次规则：**
- **计次前提（四项同时成立）**：① 确定性延续命中既有 `OPEN`/`REOPENED` 项（含跨版本目标锚点校验通过）；② 前后两轮之间真实发生过修订阶段且稿件/送审材料 SHA-256 确实变化；③ 本轮是首次处理的有效正式复审（非重放、`complete=true`、`collected_only=false`、`required_delivery_met=true`）；④ 强席确认该问题仍未解决。
- **区分修订来源**：按本执行批次的实际绑定来源标记 `revisionMode`：`auto`（纯自动续修执行批次 `executionMode='auto'`）、`manual`（管理员人工重排批次，含技术中断后人工接管 `executionMode='manual_recovery'` 与内容中断后人工重排）、`standard`（常规流程 `rev2`/`rev3`），分别递增 `autoFailures` / `manualFailures` / `standardFailures` 与 `consecutiveFailures`。
- **不计次与并发上限**：首次提出（`consecutiveFailures=0`）、重放相同 `attemptId`/`archiveDigest`、额度暂停、技术失败（崩溃/超时/`IsolationBroken`/归档缺失/`strong_unparsed`/`incomplete`/前修准备失败）均不计次。当连续失败达 2 与 #325 两次上限同时命中时，仅沿用 #325 原单次 `fail()`、单次转人工与单次通知。

### 4.4 自动续修周期身份、独立复核结果、可核实投入与脱敏上报契约

**三层身份分离（闭合技术中断后人工重排归属）：**

| 身份层 | 唯一键 | 语义与隔离规则 |
| --- | --- | --- |
| **原自动周期 (`topic_r4_continuations`)** | `(topic_id, auto_no)`；`UNIQUE(topic_id, origin_resume_event_id)` | 代表 #325 分配的第 1 或第 2 次自动续修槽位，`origin_resume_event_id` 永久锚定 #325 写入的 `mode='auto'` 的 `resume` 事件 ID，绝不因后续人工重排改写。独立保留纯自动结果 `auto_r4_outcome` 与人工恢复结果 `recovery_r4_outcome`。 |
| **实际执行批次 (`topic_r4_runs`)** | `(topic_id, start_event_id)` | 每次 `queued → discussing` 出队对应一行，记录 `auto_no`、`origin_resume_event_id`、`dispatch_resume_event_id`、`execution_mode`（`auto` 或 `manual_recovery`）、`has_manual_note`、本批次 `r4` 结论与本批次独立投入。 |
| **人工介入状态（议题/周期级）** | `manual_intervened (0/1)`、`manual_intervened_at`、`manual_action_kind` | 仅当管理员真实执行 `requeue`（含技术中断后空说明重排 `source='auto-continuation'` 与带说明重排）或管理员执行 `cancel` 时置 `1`；系统因失败转入 `failed` 仅记 `escalated_to_manual=1`，不误算为已发生人工介入。`manual_intervened` 是议题级永久标志：一旦为 `1`，同步更新该议题现有全部周期行，后续新建周期行（如 `S2` 后触发的 `auto_no=2` 行）一律继承为 `1`（读取时亦按同议题任一行或事件历史取 `MAX` 兜底），绝不因新周期建立而清零；`manual_action_kind` 记录首次实际人工动作类型（`requeue`/`cancel`）。 |

**技术中断后人工重排的状态转移与投入归属：**
- 自动周期 `auto_no=1`（`origin_resume_event_id=R1`）首次出队为批次 `S1`（`execution_mode='auto'`）。若 `S1` 发生技术中断，`topic_r4_runs(S1)` 落盘 `r4_outcome='technical_failed'` 与 `S1` 中断前已核实的自动投入；`topic_r4_continuations(1)` 记 `auto_r4_outcome='technical_failed'`、`escalated_to_manual=1`（`manual_intervened` 仍为 `0`）。
- 管理员点击 `requeue` 生成新人工事件 `R1_manual`（`mode='manual', source='auto-continuation', autoResumeId=R1, autoNo=1`）：站点将议题与周期标为 `manual_intervened=1`，保留 `auto_r4_outcome='technical_failed'` 不变；随后再次出队为新批次 `S2`（`start_event_id=S2`, `dispatch_resume_event_id=R1_manual`, `execution_mode='manual_recovery'`）。
- **零 409、零重复累计、零口径串账**：Worker 私有投入累计器按 `(startEventId, originResumeEventId, autoNo)` 隔离，`S2` 使用全新批次键上报，不触碰 `S1` 的自动投入且不与 `(topic_id, origin_resume_event_id)` 冲突；`S2` 的投入归入人工恢复批次（**排除**在自动续修耗时与成本分子之外），`S2` 若复核通过并最终交付记 `final_outcome='delivered_manual'`（绝不计入纯自动 `r4` 通过率或 `delivered_auto`）；若 `S2` 再次有效复核未通过并按 #325 规则触发 `auto_no=2`（`origin_resume_event_id=R2`），后续实际出队为新纯自动批次 `S3`（`start_event_id=S3`, `dispatch_resume_event_id=R2`, `execution_mode='auto'`）：
  - **投入与耗时**：`S3` 属实际自动执行批次（`execution_mode='auto'`），其投入与耗时**保留并计入**该议题的自动续修累计耗时与成本分子（与 `S1` 合并，仅排除 `S2` 等 `manual_recovery` 批次）；
  - **第二次边际通过率**：`S3` 的有效复核结论写入 `topic_r4_continuations(auto_no=2).auto_r4_outcome`，**纳入**第二次自动续修边际通过率（同时单列“含前置人工恢复的 `auto_no=2` 样本数”）；
  - **最终交付归属**：因议题级 `manual_intervened=1` 永久保留，即使 `S3` 通过并完成交付，仍记 `final_outcome='delivered_manual'`，**单列展示且不计入纯自动交付分母（`delivered_auto`）**。

**独立于再次申请资格的 `r4CycleResult` 契约：** 无论站点 `claim()` 下发的 `canSubmit` 是 `true` 还是 `false`（如已用满两次 `auto_no=2`、灰度中途关闭、本轮出现 `REJECT`/`BLOCK`、混合普通异议或纯原生退回），只要当前执行批次属于已启动的自动周期（`autoNo ∈ {1, 2}`），Worker 均上报统一的脱敏 `r4CycleResult`：
- 字段：`version: 1`、`startEventId`、`originResumeEventId`、`dispatchResumeEventId`、`autoNo`、`executionMode`（`auto`|`manual_recovery`）、`r4Outcome`（`passed`|`blocked`|`technical_failed`）、`r4SubReason`（固定枚举：`passed`/`strong_revise`/`strong_reject_or_block`/`mixed_objections`/`collected_only_no_quorum`/`other_content_gate`/`pre_r4_failure`/`r4_runtime_error`/`isolation_or_timeout`/`archive_missing`/`strong_unparsed`）、`attemptId`（形成正式 `r4` 判定时非空）、`archiveDigest`（形成正式 `r4` 判定时为 64 位 hex，技术中断前为 `null`）、`telemetry`。
- **判定与单调保护不变量**：
  - 凡正式 `r4` 正常结束并产出有效结构化判定（`status='completed'`、`plugin_exit=0`、`complete=true` 或 `collected_only=true`、`strong_unparsed=[]`）：通过 `final_pass_blocked()` 时立即在进入 `rev4`/`final` 前经 `/report` 上报 `r4Outcome='passed'`；未通过 `final_pass_blocked()` 时无论是否携带 `r4Attempt`、无论是否触发下一次自动入队，一律在 `/fail` 中上报 `r4Outcome='blocked'`。
  - 仅在获得有效 `r4` 判定前因前修失败、超时、崩溃、`IsolationBroken`、归档缺失、`strong_unparsed` 或研讨不完整（`complete=false && collected_only=false`）中断时上报 `r4Outcome='technical_failed'`。
  - **已确认 `r4` 结果不可被后续失败覆盖**：一旦 `topic_r4_runs(topic_id, start_event_id)` 已记录有效 `r4Outcome='passed'`（或 `'blocked'`），随后在 `rev4`、定稿或 Codex 独立终审阶段发生的任何 `fail()` **严禁覆盖 `r4_outcome`**，只更新 `final_outcome='failed'` 与 `final_reason`（如 `final_review_rejected`/`post_r4_failure`）；重放相同 `(attemptId, archiveDigest)` 幂等返回 `ok`。

**按数据源界定的可核实投入与缺失判据（`STATE_DIR/r4-telemetry/<sha256(_topic_key)>.json`）：** 按 `(startEventId, originResumeEventId, autoNo)` 独立累计该批次内实际执行的 `resume-r4` 与追加 `r4` 阶段投入，以 `stageAttemptTag` 去重：

| 投入维度 | 可核实数据源与唯一可比单位 | 完整性判据与缺失处理（严禁折算为零或替代单位） |
| --- | --- | --- |
| **Token (`tokens`)** | 仅汇总 `seats.json` 中 `kind in ('host', 'seat', 'discussion')` 的非重叠 `total_tokens`（排除 `unbound`/`other`；当宿主走兼容路由不在本地 Claude jsonl 时，仅在不与 `seats.json` 重叠的前提下核对 `host.json` `model_usage`） | 批次内**每个已执行阶段**均须满足：`WORKER_USAGE_SNAPSHOTS` 开启、`seats.json` 存在、`collect_error` 为空、`collect_warnings` 为空、`incomplete_attribution != True`、`missing_runners` 为空，且无任何已归属调用带 `partial == True`；**所有 `usage_source == 'worker-cli-result'` 的兼容席位调用均须满足 `usage_reported is True` 且无异常中止（`cli_failure`）缺少 usage 的调用**。任一不满足（含 `usage_reported=false` 且零值 `tokens`）即记 `value=null`、`status='partial'|'missing'`（原因 `compat_usage_unreported` 等），**绝不作 0**。 |
| **模型调用次数 (`modelCalls`)** | **统一单位为可核实的单次成功上游模型推理请求次数（HTTP 200）**：① Claude 原生会话取 `usage_collect.py` 按 `(message.id, requestId)` 去重后的 `models[].messages` 求和（仅含已完成 assistant 响应）；② 兼容席位取调度器 `CouncilDispatch.artifacts` 中经 `validate_council_evidence()` 核验的逐请求 `evidence`，按每条请求的 **`correlationId`** 去重，统计 `status == 200` 的成功上游推理请求数，并与 `CouncilDispatch.calls` 的汇总字段 `upstream_successes`/`upstream_requests`/`upstream_retry_statuses` 交叉核验一致（**严禁按 `len(CouncilDispatch.calls)` 把单次含多次续写/重试的 CLI 计为 1 次，也严禁使用 `totals.sessions`**）。失败重试（`status in COUNCIL_RETRYABLE_STATUSES`，如 503）不计入 `modelCalls`，按 `correlationId` 去重单列诊断字段 `upstreamRetries`。 | 除满足 `WORKER_USAGE_SNAPSHOTS` 开启、`seats.json` 存在、`collect_error`/`collect_warnings` 为空、`incomplete_attribution != True`、`missing_runners` 为空及无 `partial == True` 外（注：与请求数无关的 `usage_reported=false` 不阻断独立核实的 `modelCalls`），还要求本批次涉及的**全部已归属调用**均来自具备精确请求计数的可核实源且无未通过 `validate_council_evidence()` 的异常 `cli_failure`（缺完整 `evidence`/`upstream_successes`）、`correlationId` 核验与 `upstream_successes` 不一致。凡包含现有采集器不提供精确请求次数的 Runner（`codex`/`agy`/`opencode`）或任一核验失败，一律输出 `value=null`、`status='missing'|'partial'`（附原因 `unverifiable_runner_call_count` / `compat_evidence_incomplete`），**严禁用会话数替代，严禁输出 0**。 |
| **追加执行耗时 (`execDurationMs`)** | Worker 单调时钟实测的 `resume-r4` 与追加 `r4` 子进程执行总毫秒数（剔除排队与额度预检等待） | 任一已执行阶段缺少有效非负整数耗时即记 `value=null`、`status='partial'|'missing'`。 |

**脱敏阻塞项有界分批/增量同步与协议隔离（严守有效租约契约）：**
- **复用现有内部接口（不新增端点，不改 #325 核心事务与 `resultDigest`）**：
  - `POST /internal/worker/claim`：请求新增可选 `r4TrackingProtocol=1`；站点响应 `topic.autoR4` 附 `trackingVersion: 1`、当前 `originResumeEventId`、`dispatchResumeEventId` 与 `executionMode`。
  - `POST /internal/worker/topics/:id/report`：新增可选 `r4CycleResult` 与 `strongBlockersSync`。**所有需要分批的同步必须在议题仍为 `discussing` 且持有有效 `(generation, leaseToken)` 时（即每次正式复审后及调用核心 `/fail` 或 `/complete` 之前）经本接口完成有限尝试**（严禁在核心 `/fail` 提交并释放租约后再调 `/report`）；每批有限超时，5xx/网络瞬断最多重试 1 次，遇 4xx、`active: false` 或取消立即中止剩余批次。
  - `POST /internal/worker/topics/:id/fail`：新增可选 `r4CycleResult` 与轻量 `strongBlockersSync` 确认/容量内增量。**#325 `businessPayload`（`message`、`reviewFailure`、`r4Attempt`）与 `resultDigest` 保持原样不变**；站点先提交核心 `fail()` 事务，再在**独立后置事务（`try/catch` 隔离）**写入追踪附表，任何追踪校验失败、容量超限或写表异常仅记告警并置追踪缺失标记，**绝不拒绝、回滚或改变 #325 回执、预算与通知**。
  - `POST /internal/worker/topics/:id/complete`：核心完成事务提交后，在独立后置事务同步轻量 `strongBlockersSync` 确认/容量内增量与 `r4FinalConfirmation`（核对已存在有效 `auto_r4_outcome='passed'` 且全程 `manual_intervened=0` 才记 `delivered_auto`；发生过人工介入记 `delivered_manual`；缺 `r4` 通过记录时严禁推断已通过，保持 `unknown`）。
- **脱敏白名单、有界预同步与缺口检测（`strongBlockersSync`）**：
  - 载荷外壳：`{ version: 1, ledgerVersion, totalItems, batchIndex, batchCount, mode: 'delta'|'full'|'ack', syncIncomplete, syncIncompleteReason, items: [...] }`。
  - **预同步失败绝不阻塞核心回调**：单批上限至多 **24 条、总计 ≤ 24 KiB**（安全上限 10 批 = 240 条）。每次正式复审后及核心 `/fail`/`/complete` 之前，Worker 在有效租约内按 `batchIndex` 顺序完成有限分批尝试；任一批次失败、超时或返回 `active: false` 时，仅记本地告警并**立即继续执行核心 `/fail` 或 `/complete`**。终态回调不依赖后续 `/report`：若预同步全部成功，仅携带轻量确认（`mode='ack', syncIncomplete=false, items=[]`）；若未预同步且剩余条数 ≤ 24 且 ≤ 24 KiB，可直接携带单批增量；若出现中间批次丢失、超过 10 批上限或剩余超单批容量，终态回调附带显式 `syncIncomplete: true` 与 `syncIncompleteReason`（`pre_terminal_batch_failed` / `exceeded_batch_cap` / `remaining_exceeds_terminal_budget`）。
  - **站点批次缺口留痕**：站点在 `topic_strong_blocker_sync` 记录 `(topic_id, resubmits)` 的最新 `ledger_version`、`expected_batches`、已收 `received_batches` 与 `blocker_sync_incomplete (0|1)`；即使无后续领取，已收到的前置批次全部保留，若检测到批次缺口或收到 `syncIncomplete: true` 即置 `blocker_sync_incomplete = 1` 并在重开率统计与详情页显式单列（不静默视作完整）。
  - 单条严格白名单（拒绝任何正文、引文、路径或未知字段）：`blockerId`（`^SB-r[234]-[0-9a-f]{8}$`）、`ledgerSeq`（正整数）、`firstStage`、`firstRoundSeq`、`firstAttemptId`（ASCII `1..200`）、`firstRecordedAt`（UTC ISO-8601）、`seat`（`skeptic|verifier`）、`status`（`OPEN|RESOLVED|REOPENED`）、`linkStatus`、`evidenceQuality`、`needsVerification`、`consecutiveFailures`、`autoFailures`、`manualFailures`、`standardFailures`、`everResolved`、`reopenCount`、`lastReopenReason`（`new_evidence`/`post_fix_regression`/`null`）、`lastStage`、`lastRoundSeq`、`lastAttemptId`、`lastArchiveDigest`、`anchorDigest`。
  - **首次来源可信性与单调防回退**：`firstAttemptId` 与 `firstRecordedAt` 源自私有只追加账本首条不可变记录（站点同时记录首次入库时间 `first_seen_server_at` 并校验 `firstRecordedAt` 为合法 UTC 时间且不超前服务器时钟容忍阈值，首次写入后不可被后续同步改写）；若首次上报丢失，后续轮次增量/全量同步仍携带原不可变 `first*` 字段完成补齐。更新已有行时仅当 `(incoming.last_round_seq, incoming.ledger_seq)` 严格高于库内值时才推进状态，乱序或旧轮次重放直接幂等忽略，绝不把 `RESOLVED`/`REOPENED` 回退为旧状态，`ever_resolved` 与 `reopen_count` 单调不减。

### 4.5 轻量统计口径、SQLite 附表与后台展示

**SQLite 同库附表（`createTopicStore` 幂等建表，不改 `src/db.js` `schema_version`）：**

| 附表名 | 主键与约束 | 核心列 |
| --- | --- | --- |
| `topic_r4_continuations` | `PRIMARY KEY (topic_id, auto_no)`；`UNIQUE(topic_id, origin_resume_event_id)`；`ON DELETE CASCADE` | `public_id`、`resubmits`、`auto_no (1|2)`、`origin_resume_event_id`、`latest_start_event_id`、`r4_attempt_id`、`r4_archive_digest`、`auto_r4_outcome (pending|passed|blocked|technical_failed|cancelled|unknown)`、`auto_r4_sub_reason`、`recovery_r4_outcome`、`r4_decided_at`、`escalated_to_manual (0|1)`、`manual_intervened (0|1)`、`manual_intervened_at`、`manual_action_kind (requeue|cancel|NULL)`、`final_outcome (pending|delivered_auto|delivered_manual|failed|cancelled|unknown)`、`final_reason`、`final_decided_at`、`tracking_degraded (0|1)`、`created_at`、`updated_at` |
| `topic_r4_runs` | `PRIMARY KEY (topic_id, start_event_id)`；`ON DELETE CASCADE` | `public_id`、`resubmits`、`auto_no (1|2)`、`origin_resume_event_id`、`dispatch_resume_event_id`、`execution_mode (auto|manual_recovery)`、`has_manual_note (0|1)`、`r4_attempt_id`、`r4_archive_digest`、`r4_outcome`、`r4_sub_reason`、`tokens_total`（可空）、`tokens_status`、`model_calls`（可空）、`model_calls_status`、`exec_duration_ms`（可空）、`exec_duration_ms_status`、`telemetry_digest`、`updated_at` |
| `topic_strong_blockers` | `PRIMARY KEY (topic_id, resubmits, blocker_id)`；`ON DELETE CASCADE` | `public_id`、`ledger_seq`、`first_stage`、`first_round_seq`、`first_attempt_id`、`first_recorded_at`、`first_seen_server_at`、`seat`、`status`、`link_status`、`evidence_quality`、`needs_verification`、`consecutive_failures`、`auto_failures`、`manual_failures`、`standard_failures`、`ever_resolved`、`reopen_count`、`last_reopen_reason`、`last_stage`、`last_round_seq`、`last_attempt_id`、`last_archive_digest`、`anchor_digest`、`updated_at` |
| `topic_strong_blocker_sync` | `PRIMARY KEY (topic_id, resubmits)`；`ON DELETE CASCADE` | `public_id`、`ledger_version`、`total_items`、`expected_batches`、`received_batches`（已收批号集合 JSON）、`blocker_sync_incomplete (0|1)`、`incomplete_reason`、`updated_at` |

四张附表在 `remove()`、`purgeUnverified()`、`purgeRejected()` 中同步清理，并核对 `public_id` 防止整数 ID 复用；`cancel()` 与 `requeue()` 在后置隔离步骤更新对应周期状态（管理员 `requeue`/`cancel` 置 `manual_intervened=1`，待运行 `pending` 周期取消置 `auto_r4_outcome='cancelled'`，已确认 `passed`/`blocked` 的 `auto_r4_outcome` 永不被 `cancel` 抹除）。

**议题级 `manual_intervened` 与批次级 `execution_mode` 影响矩阵（消除人工恢复后再自动触发 `auto_no=2` 的归属歧义）：**

| 指标 | 按议题级 `manual_intervened` 还是批次级 `execution_mode` | 人工恢复 `S2` 后触发纯自动 `S3`（`auto_no=2`）的归属 |
| --- | --- | --- |
| **两次内自动续修·第四轮复核通过率** | 议题级（有效结论集合仅限首次人工介入前已获有效纯自动 `r4` 结论的已结案议题） | `S1` 技术中断后经人工 `S2` 再自动触发 `S3`（`auto_no=2`）无论通过或未通过均不进本指标分子/分母，归入 `technicalInterruptedCount` 并单列“人工恢复后自动通过/未通过 `r4`”，不冒充零介入纯自动通过或失败 |
| **第二次自动续修边际通过率** | 批次级（`topic_r4_continuations(auto_no=2)` 的纯自动 `execution_mode='auto'` 结论） | `S3` 的有效复核结论**纳入**分子/分母（同时单列“含前置人工恢复的 `auto_no=2` 样本数”）；`S2` 人工恢复结论单列不入分母 |
| **续修耗时** | 批次级（仅汇总 `execution_mode='auto'`） | 计入 `S1 + S3` 耗时，严格排除 `S2`（`manual_recovery`） |
| **篇均追加成本·分子** | 批次级（汇总 $T_{\text{closed}}$ 全部 `execution_mode='auto'` 批次投入） | 计入 `S1 + S3` 自动投入，严格排除 `S2`（`manual_recovery`）及常规人工重排批次投入 |
| **篇均追加成本·分母与最终交付** | 议题级（仅 `final_outcome='delivered_auto'`，全程 `manual_intervened=0`） | 因议题级 `manual_intervened=1` 永久保留，`S3` 最终交付记 `delivered_manual` **单列展示、不入成本分母** |

**统计口径与公式定义（`src/services/r4-metrics.js`）：**

- **样本过滤、去重与时间窗**：默认排除 `topic_validation_records` 中的验收议题；支持固定白名单时间窗 `7d`、`30d`（默认）、`90d`、`all`（按 UTC 时间过滤）。议题按**首次成功触发自动续修的时间**（`cohort_at = MIN(topic_r4_attempts.settled_at WHERE outcome='queued')`）归批并按 `topic_id` 严格去重；阻塞项重开率按 `first_recorded_at` 落入同一时间窗并按 `(topic_id, public_id, resubmits, blocker_id)` 去重。
- **集合划分（严禁把历史缺失/未知或未完成混作未通过）**：
  - $T_{\text{auto}}$：时间窗内首次进入自动续修的全部去重议题；分为已结案 $T_{\text{closed}}$（终态 `completed`/`failed`/`cancelled`）与未结案 $T_{\text{open}}$（`queued`/`discussing`，单列展示）。
  - $T_{\text{missing}}$：$T_{\text{closed}}$ 中缺少 `topic_r4_continuations` 记录、存在 `unknown` 结果或标记 `tracking_degraded=1` 的议题（单列 `historyMissingCount`，**绝不计入有效通过率分母**）。
  - $T_{\text{closed,known}} = T_{\text{closed}} \setminus T_{\text{missing}}$：具备完整可核实事件与终态归属的已结案议题集合（同时展示覆盖率 $|T_{\text{closed,known}}| / |T_{\text{closed}}|$）。
  - $T_{\text{closed,preManualR4valid}} \subseteq T_{\text{closed,known}}$：在**首次人工介入前**已获得明确可核实纯自动 `r4` 结论（`auto_r4_outcome='passed'` 或有效未通过 `blocked`）的已结案议题集合。首次人工介入前未获有效自动 `r4` 结论的已结案议题（含 `S1` 技术中断/复核前取消后，经人工恢复 `S2` 再触发 `S3` 于 `auto_no=2` 获得 `passed` 或 `blocked` 者）**不进入该集合**，按首次人工介入前的结果归入 `technicalInterruptedCount` 或 `cancelledBeforeVerdictCount`，并单列“人工恢复后自动通过/未通过 `r4`”，不混作内容未通过。

| 指标 | 分子（去重口径） | 分母（去重口径） | 单列项与缺失保护 |
| --- | --- | --- | --- |
| **实际人工介入率** | $T_{\text{closed,known}}$ 中发生可核实管理员动作（`manual_intervened=1`：管理员 `requeue` 或管理员 `cancel`）的去重议题数 | $|T_{\text{closed,known}}|$ | **单列**未发生人工操作的转人工失败议题（细分：内容/上限转人工 vs 技术中断转人工）及 `historyMissingCount`；无人工操作的技术中断绝不计入本分子；分母为 0 返回 `null`（展示 `—`）。 |
| **两次内自动续修·第四轮复核通过率** | $T_{\text{closed,preManualR4valid}}$ 中 `auto_r4_outcome='passed'` 的去重议题数 | $|T_{\text{closed,preManualR4valid}}|$ | 展示覆盖率，单列 `technicalInterruptedCount`（含首次人工介入前无有效自动结论、其后人工恢复再自动通过或未通过 `r4` 者，均不进入本指标分母）、`cancelledBeforeVerdictCount`、`historyMissingCount` 与 `openCount`；历史缺失不压低通过率。 |
| **两次内自动续修·终审通过并完成交付率** | $T_{\text{closed,known}}$ 中 `final_outcome='delivered_auto'`（纯自动通过 `r4` 且经独立终审完成交付）的去重议题数 | $|T_{\text{closed,known}}|$ | 展示覆盖率，**单列**人工介入后交付（`delivered_manual`）、`r4` 通过但终审未交付议题数与 `historyMissingCount`。 |
| **触达上限后仍未通过议题数** | $T_{\text{auto}}$ 中 `auto_no=2` 获得**确认有效未通过结论**（`auto_r4_outcome='blocked'` 且有有效 `r4_attempt_id`/`r4_archive_digest`）的去重议题数 | 计数指标（无分母） | 即使后续人工重排并交付仍计入本计数；**显式单列**已消耗 `auto_no=2` 但尚无有效结论的 `未完成（pending）`、`技术中断（technical_failed）`、`复核前取消（cancelled）` 与 `历史缺失（unknown）`。 |
| **续修耗时** | $T_{\text{auto}}$ 中全部实际纯自动执行批次（`execution_mode='auto'`，含前置人工恢复后再次触发的 `auto_no=2` 自动批次）均具备完整 `exec_duration_ms` 的议题累计耗时（P50/均值/总计） | 可核实样本议题数（并列展示 `可核实/总数`） | 缺失耗时的议题不作零值；严格排除 `execution_mode='manual_recovery'` 批次耗时；可核实样本为 0 返回 `null`。 |
| **已闭环阻塞项重开率** | 时间窗内 `ever_resolved=1 AND reopen_count >= 1` 的去重稳定阻塞项 ID 数 | 时间窗内 `ever_resolved=1` 的去重稳定阻塞项 ID 数 | 按 `(topic_id, public_id, resubmits, blocker_id)` 去重；同项多次重开只计 1 次；单列 `topic_strong_blocker_sync.blocker_sync_incomplete=1` 的同步不完整议题数；分母为 0 返回 `null`。 |
| **第二次自动续修边际通过率** | 时间窗内进入 `auto_no=2` 且纯自动执行（`execution_mode='auto'`）获有效 `auto_r4_outcome='passed'` 的去重议题数 | 进入 `auto_no=2` 且已有有效纯自动复核结论（`auto_r4_outcome IN ('passed','blocked')`）的去重议题数 | 纳入前置 `auto_no=1` 人工恢复后再自动触发并执行的 `auto_no=2` 批次（并单列其子计数）；**单列** `未完成（pending/cancelled）`、`技术中断（technical_failed）` 与 `历史缺失（unknown）`，均不计入分母；`auto_no=2` 自身的人工恢复结果（`recovery_r4_outcome`）单列不污染本指标。 |
| **每成功交付一篇的追加成本**（Token / 模型调用次数 / 追加执行耗时分列） | 同批已结案议题 $T_{\text{closed}}$ 的全部实际纯自动执行批次（`execution_mode='auto'`）总投入（**含未交付、触达上限失败、技术中断前以及前置人工恢复后实际自动执行的 `auto_no=2` 批次投入**；严格排除 `execution_mode='manual_recovery'` 及常规人工重排批次投入） | $T_{\text{closed,known}}$ 中纯自动成功交付议题数（`delivered_auto`）；**人工介入后交付（`delivered_manual`）单列** | 三项维度各自独立判定完整性：仅当 $T_{\text{closed}}$ 内**所有**议题（含历史议题）该维度均为 `complete` 且分母 $>0$ 时输出完整篇均成本；存在任意缺失或不可核实议题（如 `usage_reported=false`、Codex/agy 无精确调用次数）时，**绝不以 0 填补**，篇均置 `null` 并单列已核实部分累计、缺失议题数与覆盖率。 |

**后台页面集成（复用现有页面与样式，无新增前端脚本）：**
- **`GET /admin/topics`**：在 `workerPanel` 下方增加轻量 `r4MetricsPanel`，支持 `?r4Window=7d|30d|90d|all`（严格白名单，非法值回退 `30d`，保留 `?status=` 筛选），无样本展示明确空态，全部比率并列展示 `分子 / 分母` 与覆盖率，底部以 `<details class="fold">` 折叠展示完整口径说明（强调仅用于评估、不设硬门槛）。
- **`GET /admin/topics/:id`**：在 `autoR4Panel` 下方补充只读脱敏视图（无记录时不渲染）：① 自动续修周期与执行批次明细（含纯自动结论、人工恢复结论、终审交付归属、三项投入与覆盖/缺失原因）；② 强席阻塞项追踪摘要表（稳定 ID、首次轮次、席位、状态、关联状态、证据级别与待核实徽章、连续失败数[自动/人工]、重开次数与固定原因码）。全字段经 `html` 转义，严禁输出原文摘录、路径或管理员说明。

### 4.6 路径反查

1. **正常路径（早期轮次建项 → 有效租约内预同步 → 跨轮具体论断延续 → 自动续修 2 显式闭环 → 终审交付）**：
   - `r2`（非协商纯原生复审）强质疑席给出简略阻塞项，`check_review()` 在 `missing_strong_objections()` 之前落盘私有账本（`verdictTrust='untrusted_workspace'`、`evidenceQuality='brief_or_partial'`、`consecutiveFailures=0`），原复审门禁不变。
   - `r4#1`（`trusted_dispatch`）强质疑席提交可核实报告阻塞项 `B1`（`SB-r4-<8hex>`，锚定 `sectionPath` + `targetObjectKey` + `scopeKey` + `claimAnchorId`/`spanSnapshot`）；在仍处于 `discussing` 且租约有效时，Worker 先经 `/report` 完成脱敏阻塞项预同步，再提交核心 `/fail`（携带 `r4Attempt` 与 `mode='ack', syncIncomplete=false`）；核心 `fail()` 事务先提交 `topic_r4_attempts` 并释放租约，独立后置事务初始化 `topic_r4_continuations(1)`，**全程不再于 `fail()` 后调用 `/report`**。
   - 批次 `S1`（`execution_mode='auto'`）修订工作稿后执行 `r4#2`：强质疑席换措辞重申同一问题并传 `continuation_id=SB-r4-<8hex>`，调度器核验 `seatVerdictTrust=='trusted_dispatch'`、`seat`、`scopeKey`、`claimDimension`、`targetObjectKey` 及 `claimAnchorId`/`spanLineage` 均匹配 → 追加 `r4#2` 历史（`r4#1` 零改写），`consecutiveFailures=1`（`autoFailures=1`）；再次在有效租约内经 `/report` 预同步，随后提交 `/fail` 触发 #325 `auto_no=2`（`origin_resume_event_id=R2`），核心提交后，后置事务记 `S1` 与周期 1 为 `auto_r4_outcome='blocked'` 并落盘 `S1` 投入、初始化周期 2 为 `pending`。
   - 批次 `S2` 执行 `r4#3`，`trusted_dispatch` 强质疑席投 `APPROVE` → `B1` 确定性闭环（`RESOLVED`）；Worker 先经 `/report` 上报 `r4CycleResult(autoNo=2, r4Outcome='passed', telemetry)` 与增量 `strongBlockersSync`，站点记周期 2 `auto_r4_outcome='passed'`；随后通过 `rev4`、Codex 独立终审与 `/complete`（带轻量同步确认），后置事务记 `final_outcome='delivered_auto'`。
2. **阻塞与失败路径反查（覆盖全部相邻分支）**：
   - **路径 B1（同对象同维度同范围不同论断误用有效 ID + 非赞成表决跨项错引闭环证据）**：① `r4#2` 或重开轮中，强质疑席的新条目与 `B1` 共享 `scopeKey`、`claimDimension` 与宽泛 `target_object`，但两处核实引文落于互不重叠、无 diff 溯源关系的独立段落且无共同 `claimAnchorId`，即使误填 `B1` 的 `continuation_id` → 程序在延续与重开双分支均判 `conflict`（`conflictReason='disjoint_claim_span_or_anchor'`、`needsVerification=true`）独立建项，父项 `B1` 历史、失败数与 `reopenCount` 零改动；② 同席仍有两项 `B1`/`B2` 且投 `REVISE`，可信原文仅输出 `BLOCKER_RESOLVED: B1`，宿主却在 `resolved_blockers[]` 中引用 `B1` 的证据企图关闭 `B2` → `B1` 可闭环，`B2` 判 `invalid_closure_binding` 保守保持 `OPEN + needsVerification=true`（不误闭环）。
   - **路径 B2（技术中断后人工重排 `S2` → 再次触发 `auto_no=2` 的 `S3` 完整路径）**：`auto_no=1` 的 `S1`（`execution_mode='auto'`）在 `resume-r4` 超时崩溃 → 普通 `/fail` 携带 `r4CycleResult(startEventId=S1, originResumeEventId=R1, autoNo=1, r4Outcome='technical_failed')`；此时 `escalated_to_manual=1`、`manual_intervened=0`。管理员空说明 `requeue` 产生 `R1_manual`（保留 `autoResumeId=R1`）→ 站点置议题级 `manual_intervened=1`，保持 `auto_r4_outcome='technical_failed'`；重领产生 `S2`（`dispatch_resume_event_id=R1_manual`, `execution_mode='manual_recovery'`），无 409、投入单独记在 `S2` 不混入纯自动成本；若 `S2` 直接交付归入 `delivered_manual`；若 `S2` 有效复核未通过并按 #325 触发 `auto_no=2`（`R2`），后续纯自动批次 `S3`（`auto_no=2, execution_mode='auto'`）复核通过并终审交付：**`S1 + S3` 计入自动续修耗时与成本分子，`S2` 排除；`S3` 纳入第二次边际通过率（单列含前置人工恢复子计数）；`S3` 最终交付因议题级 `manual_intervened=1` 归入 `delivered_manual` 单列，不计入成本分母**。该路径议题因首次人工介入前 `S1` 无有效自动 `r4` 结论，不进入第四轮纯自动复核通过率分子/分母，归入 `technicalInterruptedCount` 并单列“人工恢复后自动通过/未通过 `r4`”。
   - **路径 B3（纯原生表决被工作区改写 + `auto_no=2` 有效未通过 + `r4` 通过后终审失败）**：① 纯原生路径中 `config/council-seats.json` 与 `plan/seats.json` 校验通过（`verify_model_archive()` 无报错），但工作区 `verdict.json` 将强席负票改写为 `APPROVE` → 因 `seatVerdictTrust == 'untrusted_workspace'`，追踪器拒绝自动闭环、不认定有效延续、不污染 `everResolved` 与重开率，仅记录待核实观测，原复审门禁不变；② `auto_no=2` 领取时 `canSubmit=false`，强席投 `REJECT` → 走普通 `/fail` 附 `r4CycleResult(r4Outcome='blocked', r4SubReason='strong_reject_or_block')`，记入第二次边际通过率分母与 `budgetExhaustedBlockedCount`；③ `auto_no=2` 的 `r4` 已确认 `passed` 后 Codex 终审退回导致 `/fail` → 拒绝覆写 `auto_r4_outcome='passed'`，仅记 `final_outcome='failed'`。
   - **路径 B4（超单批容量预同步后立即终态失败 + 中间批次丢失 + 账本/写表故障隔离）**：① 存在 >24 条阻塞项且本轮立即终态 `/fail`（无后续领取）→ Worker 在有效租约内先经 `/report` 分批送完再调 `/fail(mode='ack', syncIncomplete=false)`，站点完整落库且 `blocker_sync_incomplete=0`；② 若中间某批 `/report` 失败或超时 → Worker 停止剩余批次但**立即继续提交核心 `/fail(syncIncomplete=true, syncIncompleteReason='pre_terminal_batch_failed')`**，站点保留已收批次并将 `topic_strong_blocker_sync.blocker_sync_incomplete=1`，在重开率统计与详情页单列告警；③ 私有账本篡改或后置写表抛错 → 原子隔离 `.corrupt.<ts>.json` 并告警，回滚后置事务而不影响已提交的 #325 核心事务、预算与一次通知。

## 5. 测试与验收

### 5.1 CI 自动测试项

执行 `npm test`（含 `test/worker-python.test.js` 聚合入口），全部使用临时 SQLite、假时钟、假 CLI、假邮件与推送及合成样例。双端共用 `test/fixtures/r4-tracking-metrics.json` 与 `test/fixtures/r4-auto-revision.json`。

| 对应 Issue 验收条件 | 测试文件与合成用例 | 核心断言 |
| --- | --- | --- |
| **1. 全字段可追溯、多轮取证与历史不可覆盖** | `discuss/test_r4_tracking.py`、`discuss/test_discussion_compat.py`、`test/discuss-setup-pin.test.js`。覆盖 `r2→r3→r4→auto1→auto2`、非灰度、纯原生、protocol 2 普通核验席（`ordinary_required`）、早期简略 `blocking`、宿主漏报由 `missing_strong_objections` 补记及重启恢复 | 每项追溯首次轮次、稳定 ID、席位定位、命题/范围/目标锚点、稿件摘要、修订依据、复核结论、连续失败数与重开原因；历史 `history[]` 与哈希链零覆写；普通核验席不进强席账本；补记项不冒充正式证据；追踪字段缺失不改变原复审门禁；锁定提交与 `verdict-*.json` 契约样本全绿。 |
| **2. 确定性跨版本锚点、可信表决、显式闭环与禁止自动消解** | `discuss/test_r4_tracking.py`。覆盖：① 同命题换措辞 + 有效 ID + `claimAnchorId`/`spanLineage` 匹配；② 同产品同范围不同命题无 ID；③ **同对象、同维度、同范围但不同段落/条款论断误用有效 ID 的延续与重开双分支**；③b **同一段落同时包含默认阈值与最大允许阈值（或同段不同句独立论断）且仅段落重叠/局部替换不足以唯一映射到父项原论断时误用有效 ID 的延续与重开校验**；④ ID 缺失/错席位/同轮冲突；⑤ **纯原生配置与计划一致（`verify_model_archive()` 通过）但工作区 `verdict.json` 被改写为 `APPROVE`**；⑥ **非 `APPROVE` 遗漏旧项**；⑦ **同席两项 `B1`/`B2` 非 `APPROVE` 时引用 `B1` 闭环证据企图关闭 `B2`**；⑧ 非 `APPROVE` 附可信归档 `BLOCKER_RESOLVED: <blockerId>` 机器行；⑨ 模型附 `merge_with`/`dismiss` 建议 | ① 正确挂接原版本链；② 独立建项；③③b④ 判 `conflict`/`missing_anchor`（延续与重开均零污染父项；同段但无法唯一区分具体论断时绝不按同段/重叠合并，独立建项并标记待核实）；⑤ 判 `untrusted_workspace`，不自动闭环、不认定延续、不污染重开率；⑥ 旧项保持 `OPEN + needsVerification=true`；⑦ `B2` 判 `invalid_closure_binding` 保持 `OPEN`；⑧ 核验机器行与一对一绑定后闭环；⑨ 模型合并/驳回建议完全忽略。 |
| **3. 失败计次、自动/人工区分、技术恢复与故障隔离** | `discuss/test_r4_tracking.py`、`test/topics.test.js`、`test/topic-admin-notify.test.js`。覆盖首次提出、自动 vs 人工修订计次、未改稿重跑、重放、额度暂停、技术失败、**技术中断后人工重排（直接通过 / 再次失败 / 触发 `auto_no=2` 的 `S3` 完整路径）**、并发达 2 次上限、带新证据重开、以及**注入追踪校验失败/写表失败/私有账本损坏** | 仅“可信表决+实际修订+有效复核未解决”加 1 并区分来源；技术恢复零 409、投入不串账；并发上限仅一次 `failed` 与一次通知；重开不重置预算；追踪故障降级隔离，#325 回执、预算与通知 100% 不变。 |
| **4. 议题去重统计、重开率、已知结论分母与人工恢复后 `auto_no=2` 断言** | `test/r4-metrics.test.js`。构造含多轮自动/人工重排、**`S1(auto tech fail) → requeue('') → S2(manual_recovery, blocked) → auto_no=2 → S3(auto, passed) → complete(delivered_manual)` 完整数值用例**、**`r4` 通过后终审失败**、纯自动交付、**历史缺失/混部旧 Worker 议题**、同项多次重开及验收议题的混合数据集 | 各指标严格按议题/阻塞项 ID 去重；精确断言完整路径中 `S1+S3` 计入自动耗时与成本分子、`S2` 排除、`S3` 纳入第二次边际通过率、`delivered_manual` 单列不入成本分母且不冒充零介入纯自动 `r4` 通过率；混合样本（1 项纯自动 `r4` 通过 + 1 项上述 `S1→S2→S3` 恢复路径）断言第四轮纯自动复核通过率分子/分母为 1/1、`technicalInterruptedCount=1` 且单列“人工恢复后自动通过 `r4`”=1，同时 `S3` 仍进入第二次边际通过率及 `S1+S3` 耗时/成本分子；验收议题排除。 |
| **5. 第二次边际通过率与非自动资格有效未通过** | `test/r4-metrics.test.js`、`test/topics.test.js`。构造 `auto_no=2`（`canSubmit=false`）下的 `passed`、普通 `fail` 有效 `blocked`（含 `REJECT`/`BLOCK`/混合异议/灰度关闭）、`pending`/`cancelled`、`technical_failed` 与 `unknown` 混合样本 | 边际通过率严格为 `通过数 / (通过数 + 有效未通过数)`；普通 `fail` 有效未通过正确落为 `blocked` 入分母；未完成、技术中断、历史缺失单列；`r4` 已确认 `passed` 不被后续终审失败覆盖。 |
| **6. 可核实追加成本与模型调用单位验证** | `discuss/test_r4_tracking.py`、`test/r4-metrics.test.js`。覆盖 Claude 多轮会话（`messages > 1, sessions = 1`）、同会话多模型/多档位分桶、**兼容席位单次 CLI 多次成功上游请求（如 2/3 次 HTTP 200）、单次 CLI 含重试与成功（如 4 请求 = 3 成功 + 1 次 503 重试）、`usage_reported=false` 且零值 Token、`cli_failure` 缺完整 evidence**、Codex/agy/opencode 席位、`partial=True`、`collect_warnings` 非空、`WORKER_USAGE_SNAPSHOTS=0` | 分子含同批未交付及前置人工恢复后的实际 `auto` 投入且排除 `manual_recovery` 投入；Claude 按去重 `messages` + 兼容按逐请求 `evidence` 的 `correlationId` 去重统计 HTTP 200（`3 成功 + 1 重试 → modelCalls=3, upstreamRetries=1`）；`usage_reported=false` 时 `tokens=null`（绝不作 0）；`cli_failure` 或含不可证明请求数 Runner/`partial`/警告时 `modelCalls=null`；存在任意缺失议题时篇均置 `null` 并列缺失数。 |
| **7. 有效租约内分批同步、缺口检测与边界矩阵** | `test/r4-metrics.test.js`、`test/topics.test.js`。覆盖**超单批容量（>24 条）在有效租约内经 `/report` 分批同步后立即终态 `/fail` 且无后续领取**、**中间批次丢失后不阻塞核心 `/fail` 且标 `blocker_sync_incomplete=1`**、乱序旧轮次重放、首次上报丢失后补齐、时间窗（`7d`/`30d`/`90d`/`all`/非法回退）、未结案、无样本、分母为零及混态边界 | 预同步后立即终态失败零丢数据（`blocker_sync_incomplete=0`）；中间批次丢失后核心 `/fail` 成功、已收批次保留且重开率统计单列 `blocker_sync_incomplete=1`；旧重放不回退新状态；无 `NaN`；无人工操作的技术中断不计入实际人工介入率。 |
| **8. 兼容性、恢复、回归与隐私隔离** | `test/topics.test.js`、`test/views.test.js`、`test/r4-metrics.test.js`、`discuss/test_r4_tracking.py`、`discuss/test_final_review.py`、`test/worker.test.js`。覆盖旧库无附表数据、重启恢复、归档缺失、普通异议核销回归、独立终审回归，并在私有原文/续做说明植入唯一哨兵 | 记录缺失不推断已通过；普通异议账本与终审契约零退化；前台页面、邮件、PushPlus、公开事件与后台脱敏摘要中哨兵零泄露；后台鉴权/CSRF/Origin 与 CSP 保持原样。 |

### 5.2 部署前人工核验项

**无。** Issue「维护者预核验」段当前为“无”，上述验收条件均可通过合成数据与 CI 自动测试完成核验。如维护者后续确需补充无法在无凭据沙盒中执行的部署前核验项，请在 Issue「维护者预核验」段以 Markdown 复选框（未完成 `- [ ]`，完成后 `- [x]`）登记环境、步骤与预期结果；不得将普通代码或自动化测试缺陷降级为人工核验项。

### 5.3 代码合入后的真实部署验收

涉及执行器（`discuss/worker.py`），相关代码 PR 由维护者人工合并，部署后在个人自托管环境用**合成议题**完成验收（严禁提交真实报告、运行目录或私有归档）：

1. **升级与旧数据兼容检查**：按现有部署流程更新站点与执行器，确认既有议题（无三期记录）在后台 `/admin/topics` 归类为“历史缺失/无样本”且不拉低通过率，原普通讨论与人工重排不受影响。
2. **合成跨轮追踪与评估核对**：仅对一个合成 `research` 议题开启 `DISCUSS_AUTO_R4_TOPICS` 灰度，观察 `r2`/`r3`/`r4` 跨轮追踪与自动续修，检查 `STATE_DIR/strong-blockers/` 保留完整只追加版本链且普通 `objections/` 未受干扰，核对后台 `/admin/topics/:id` 脱敏摘要与 `/admin/topics` 统计面板分子分母、覆盖率及缺失标注（如 Codex/agy 席位下调用次数显式标为缺失而非 0），且前台详情与邮件通知无私有材料泄露。
3. **无回归确认**：确认独立终审、普通异议核销及两次上限转人工通知与二期一致，验收后按需清空试点白名单。

## 6. 风险与回滚

| 风险 / 失败模式 | 影响与缓释措施 |
| --- | --- |
| **模型漏填/错填 `continuation_id` 或漏报显式闭环** | 不会导致误合并、误闭环或漏拦强席否决：程序独立建项并标 `needsVerification=true`，旧项维持 `OPEN`；待真实样本积累后再评估提示词优化或另立项。 |
| **现有 Runner 用量粒度差异与部分采集** | `codex`/`agy`/`opencode` 现有采集无精确请求数，或遇 `partial=True`/`collect_warnings`/关闭快照时，对应成本维度严格记 `null` 并单列覆盖率与缺失数，绝不用会话数替代、绝不折算为零。 |
| **私有账本损坏、追踪同步超限或写表异常** | 严格 fail-open 解耦：损坏账本原子改名留证并告警，站点后置独立事务隔离追踪写入，任何追踪故障均不阻塞或回滚 #325 主流程、不改变预算与通知。 |
| **前后端版本混部** | 旧版执行器不上报三期字段时，站点按历史缺失（`unknown`）单列，不压低已知有效结论分母；新版执行器连接旧版站点时忽略未知回包，私有追踪照常落盘。 |

**回滚边界与人工确认节点：**

- **零迁移回滚**：不新增 `src/db.js` 迁移版本（保持 v31），`topic_r4_continuations`、`topic_r4_runs`、`topic_strong_blockers` 均为 `createTopicStore` 同库附表，执行器私有状态位于独立目录 `STATE_DIR/strong-blockers/` 与 `STATE_DIR/r4-telemetry/`。
- **回滚步骤**：沿用现有部署与回滚命令；升级前留存数据库与 `STATE_DIR` 一致备份。回退到仅含 #325 的站点/执行器前，通过维护闸门确认无在途议题；旧代码自动忽略新增附表与私有子目录，无需删表或改 `schema_version`，不得单独回退数据库破坏 #325 预算计数。
- **人工确认节点**：涉及执行器的代码 PR 须维护者人工合并；统计仅作观察，若后续依据真实样本考虑增加语义关联、独立熔断或为 `codex`/`agy` 扩展底层请求级采集，由维护者另行立项决策。

## 7. 实施顺序

本方案横跨执行器私有状态、站点内部协议与后台统计展示三个子系统，拆分为 **3 个可独立合入、各自可测的小 Code PR**（每步目标 ≤ 800–1,000 行），全部在 **#325 剩余代码 PR 合入主干后**按序实施：

1. **PR 1 — 执行器私有强席阻塞项追踪、可核实投入采集与锁定契约核对（`discuss/worker.py` + `discuss/test_r4_tracking.py` + `discuss/test_discussion_compat.py` + `test/worker-python.test.js` + `test/fixtures/r4-tracking-metrics.json`）**：
   - 落地按冻结席位策略识别强席、`seatVerdictTrust` 可信/可写观测分级、`missing_strong_objections` 补记前捕获、`r2`/`r3`/非灰度/纯原生兼容提取、`claimAnchorId`/`spanLineage` 具体论断级确定性核验、非赞成表决 `BLOCKER_RESOLVED:` 一对一闭环核验、损坏账本隔离降级及只读参考提示；
   - 落地按 `(startEventId, originResumeEventId, autoNo)` 隔离的投入累计器（严格取 Claude 去重 `messages` 与兼容席位 `CouncilDispatch.artifacts` 逐请求 `evidence` 的 `correlationId` 去重 HTTP 200 计数并与 `upstream_successes` 交叉核验，`usage_reported=false` 判 `tokens=null`），以及有效租约内 `/report` 有界预同步与独立 `r4CycleResult`/终态确认构造；
   - **明确核对锁定提交与契约样本**：核对 `discuss/discussion-group.lock`（`5b228194e990cb848513e4eb55d771062977d825`）及 `discuss/fixtures/discussion-group/verdict-critique-revise.json`、`verdict-unparsed.json`、`verdict-opinions-only.json`，补齐受影响的兼容测试（`discuss/test_discussion_compat.py`、`test/discuss-setup-pin.test.js`），确认无需修改外部锁定提交。涉及执行器，人工合并。
2. **PR 2 — 站点附表、事务隔离上报协议与统计聚合服务（`src/services/topics.js` + `src/services/r4-metrics.js` + `src/routes/topics.js` + `test/topics.test.js` + `test/r4-metrics.test.js`）**：
   - 新增 `topic_r4_continuations`、`topic_r4_runs`、`topic_strong_blockers`、`topic_strong_blocker_sync` 附表初始化与级联清理；
   - 在 `/internal/worker/claim`、`/report`、`/fail`、`/complete` 接入独立后置事务的脱敏接收、有界分批与缺口检测、单调防回退入库、`r4CycleResult` 已确认结果防覆盖及技术中断人工重排三层身份绑定，保持 #325 `businessPayload` 与通知逻辑零变更；
   - 实现 `r4-metrics.js` 全部统计指标、已知结论分母、覆盖率与缺失保护，并用混合合成数据集覆盖全部边界矩阵。
3. **PR 3 — 后台统计与脱敏摘要展示、双端联调与文档收口（`src/views/admin-topics.js` + `src/routes/topics.js` + `test/views.test.js` + `test/worker.test.js` + 文档同步）**：
   - 在 `/admin/topics` 接入 `r4MetricsPanel` 与折叠口径说明，在 `/admin/topics/:id` 接入自动续修周期/批次明细与强席阻塞项脱敏摘要表；
   - 补齐端到端（真站点 + 假执行器）跨轮追踪、技术恢复人工接管、追踪故障降级隔离、隐私哨兵零泄露及权限/CSRF 回归；
   - 合并前同步版本号与文档：本方案属向下兼容功能新增，按各 PR 合入时主线版本升 minor（同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）；改动 `discuss/worker.py` 时在其 #325 合并后基线上同步提升 `VERSION` 并在 `CHANGELOG.md` 单列执行器版本说明；仅更新实际内容变更的 `docs/discussion-worker.md`、`docs/discussion-execution-sequence.md`、`docs/security.md`、`docs/development.md` 的版本基线与日期。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `anchor.scopeKey`、`targetObjectKey`、`claimAnchorId` 的具体规范化辅助函数签名、`spanLineage` 前后稿件行级 diff 映射实现细节及 `BLOCKER_RESOLVED:` 行解析封装（须严格遵守“纯确定性匹配、不做模糊相似度、Pairs 一对一不可复用”不变量，由 `discuss/test_r4_tracking.py` 收口）。
- `topic_r4_continuations`、`topic_r4_runs`、`topic_strong_blockers`、`topic_strong_blocker_sync` 的辅助查询索引命名、SQL 封装与后置事务错误告警限频细节。
- `build_prompt()` 中只读阻塞项参考清单的精简排版与 32 KiB 派发预算协同校验（确保不挤占正文/证据预算）。
- 后台统计卡片的具体 CSS 类名复用、千分位/耗时格式化文案与非核心校验错误提示措辞。

## 9. 需维护者确认的假设与决策点

1. **「模型调用次数」在含 Codex/Antigravity/OpenCode 席位时的保守缺失口径**：现有 `usage_collect.py` 仅对 Claude 输出去重请求数（`models[].messages`），兼容席位由调度器 `CouncilDispatch.artifacts` 中经核验的逐请求 `evidence` 按 `correlationId` 去重统计 HTTP 200 成功请求数（并与 `CouncilDispatch.calls` 的 `upstream_successes`/`upstream_requests` 交叉核验），而 Codex/Antigravity 仅采集会话级累计 Token 且 OpenCode 未采集。本方案严格不以会话数替代，凡批次包含不可证明请求数的 Runner 即记为缺失（`null`）；若维护者希望后续补齐 Codex/Antigravity 精确请求计数，建议另开独立小需求扩展 `usage_collect.py`。
2. **「终审通过并完成交付」的统计口径**：定义为独立终审通过且执行器经 `/complete` 成功上传终稿（`topics.status = 'completed'`），不含后续管理员手工审核上架环节；如需并列统计“已上架报告数”，可在代码阶段确认。
3. **「自动续修追加投入」的阶段边界**：按全部实际纯自动执行批次（`execution_mode='auto'`，含前置人工恢复后再次触发并执行的 `auto_no=2` 自动批次）内实际执行的 `resume-r4` 与追加 `r4` 阶段累计，严格排除基线 `r1..r4#1`、常规 `rev4`/`final`、排队等待及 `execution_mode='manual_recovery'` 等人工恢复/人工重排批次投入，确保已交付与未交付议题口径一致；人工介入后交付（`delivered_manual`）继续单列，不计入成本分母。
4. **「实际人工介入率」与「转人工待处理」分列口径**：实际人工介入率仅计入发生可核实管理员动作（`requeue`/`cancel`）的已结案议题，无人工操作的终态 `failed`（细分内容/上限转人工 vs 技术中断转人工）单列展示，避免把无人操作的技术中断混入人工介入率。
