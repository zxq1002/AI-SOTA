# 讨论组跨轮次强席阻塞项追踪与自动续修效果评估（三期）

> 版本 v1.88.0 · 更新日期 2026-12-29 · 状态：待实施

Relates to #326

## 1. 问题与目标

一期 #324 已落地第四轮续做增量复核与定向补证（`v1.84.0`）；二期 #325 的第一片（站点事务与协议）已随 `v1.88.0` 合入主干，其剩余片（执行器取证恢复与后台联调）合入后即可完成第四轮最多两次有限自动续修。但目前仍只有单轮失败摘要（`review-blocked`）和按批次记录的 `topic_r4_attempts`，缺少跨轮次的强席阻塞项对象追踪与自动续修收益评估：

1. **无法区分问题演变形态**：单轮摘要看不出强席阻塞项是“同一命题经修订后仍未解决”“同产品的不同新命题”还是“已闭环后因新证据重新出现”，人工复盘只能翻查多份归档目录。
2. **缺少自动续修收益与边际成本度量**：站点无法按议题去重统计人工介入率、两次内自动续修通过率（区分第四轮复核通过与独立终审交付）、第二次自动续修边际通过率、已闭环阻塞项重开率，也无法量化每成功交付一篇所消耗的追加 Token、模型调用次数与执行耗时。
3. **历史与缺失口径缺乏约束**：若无显式记录区分“历史缺失 / 采集不完整 / 技术中断 / 未结案”，统计极易将缺失值折算为零或把终态推断为自动通过，误导后续是否需要语义关联或独立熔断的决策。

**可量化成功标准：**

- **全链可追溯与历史不可覆盖**：每个强席阻塞项在执行器私有记录中具备唯一稳定标识，逐轮追加记录首次轮次、席位与原文定位、命题及适用范围、对应稿件摘要、修订依据、复核结论、连续失败次数（区分自动与人工修订）与重开原因；新轮次仅追加不覆写历史轮次。
- **确定性关联零误合并**：仅凭显式延续 ID 与确定性锚点（同议题、同席位、有效定位与兼容命题范围）建立版本链；缺少锚点或锚点冲突时独立建项并标注待核实；绝不凭文本相似度或模型建议自动合并、消除或驳回强席异议。
- **不改变二期执行边界**：连续失败计数仅作观测与评估统计，不触发独立熔断，不改变 #325 的准入条件、终身两次上限、转人工时机、一次中断通知及普通异议账本/独立终审门禁。
- **评估口径严谨可核验**：后台在现有管理页面直接展示时间窗内的轻量化统计与口径说明，全部指标具备明确分子分母、去重键与缺失处理（缺失不作零值、记录缺失不推断已通过、分母为零显式置空、验证重放幂等去重），公开页面与通知零暴露私有材料。

## 2. 范围与非目标

**前置依赖：** 本方案的代码实施在 #325 剩余代码 PR（执行器取证恢复与后台联调）合入主干后启动，并沿用 #324 的增量复核与定向补证规则。

**本次范围：**

- **执行器私有强席阻塞项追踪**：在 `STATE_DIR` 下维护按议题与重提代次隔离的私有阻塞项账本，绑定正式归档与稿件版本链，与现有普通核验异议账本（`STATE_DIR/objections/`）职责完全解耦；向站点仅上报必要且经白名单校验的脱敏摘要。
- **确定性锚点关联与计数**：以显式延续 ID 为主、核对确定性锚点；区分首次提出（不计修订失败）、实际修订后仍未解决（区分自动/人工/常规修订计次）、已闭环后带新证据重开（总自动预算不重置）以及不计次情形（重放、额度暂停、技术失败）。
- **自动续修周期结果与可核实投入采集**：在现有执行器上报链路（`/internal/worker/topics/:id/report`、`fail`、`complete`）扩展可选的脱敏结构化字段，记录各次自动续修的第四轮复核结论、终审交付归属及来自现有 `host.json` / `seats.json` 的可核实 Token、模型调用次数与执行耗时。
- **站点轻量持久化与后台评估展示**：在 `createTopicStore` 同库新增轻量附表（不升 `schema_version`），在现有后台 `/admin/topics` 与 `/admin/topics/:id` 页面提供时间窗统计、脱敏阻塞项列表与明文口径说明。

**非目标（范围红线）：**

- 不做模糊语义匹配、向量相似度聚类或由模型驱动的自动合并/自动消解/自动驳回。
- 不做按重复阻塞项连续失败次数的独立熔断，不改变 #325 的准入白名单、两次上限、队尾重排、租约释放与一次转人工通知逻辑，不设置未经真实样本基线验证的通过率硬门槛。
- 不引入独立分析服务、外部指标库、常驻后台聚合进程或新的第三方 npm / Python 依赖。
- 不修改现有五席互评、法定人数、票源证明、必需交付校验、强席否决、普通异议账本职责（`objections.json`）及 Codex 独立终审流程。
- 不修改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 等研发控制面，不改动部署回滚命令与外部讨论组锁定提交。

## 3. 现状与约束

> 取证说明：本阶段按无头执行规约全程使用内置 `read_file` 直接读取仓库核心源码与文档核实；因当前运行环境无内置文件搜索工具，若代码阶段发现仓库中存在额外引用点或 #325 后续片新增的局部符号，须以合入后的主干文件复核对齐。

1. **站点事务与二期基线（`v1.88.0` 已合入）**：
   - `src/services/topics.js` 已在 `createTopicStore` 中幂等创建同库附表 `topic_r4_attempts`（外键 `ON DELETE CASCADE`，主键 `(topic_id, start_event_id)`，唯一索引覆盖 `(topic_id, attempt_id)`、`(topic_id, archive_digest)` 与 `(topic_id, auto_no)`），不改变 `src/db.js` 的 `MIGRATIONS`（当前 v31）。
   - `claim()` 支持 `autoR4Protocol=1`，仅对正常模式、非验收议题、库内原值 `kind='discussion'` + `report_type='research'`、Protocol 2 混合兼容五席且在 `DISCUSS_AUTO_R4_TOPICS` 灰度或已承诺自动续做的批次返回 `topic.autoR4`。
   - `fail()` 在同步 `BEGIN IMMEDIATE` 事务内校验 `r4Attempt v1`（≤64 KiB、五席、≤32 个阻塞项），合格时直接 `discussing → queued` 排至队尾并写内部 `resume` 事件（`mode='auto', stage='r4', revise=true, parentAttemptId, autoNo`），路由仅在 `firstFailed !== false` 时发中断通知。
   - `requeue()` 已区分自动续修在途技术失败（`source='auto-continuation'`）与已裁决失败（`mode='manual'`），并保守继承终审退回历史（`previousFinalQueuedAt`）。
   - `src/views/admin-topics.js` 已在 `topicAdminPage` 中通过 `autoR4Panel` 展示单议题的最近入队方式、累计自动续修次数与真实阶段状态。
2. **执行器私有状态与用量采集（`discuss/worker.py` `v1.21.0`）**：
   - 议题私有键统一使用 `_topic_key(t)`（`id:publicId` 或 `id:publicId:r<resubmits>`），确保重提代次与整数 ID 复用隔离。
   - 普通核验异议账本存于 `STATE_DIR/objections/<pid>[-r<resubmits>].json`（`0o700`/`0o600`），并单向导出 `wd/objections.json` 供模型只读参考，终审时由 Codex 以 `OBJECTION_VERDICT` 逐项核销；强席阻塞项不得混入该账本。
   - 阶段执行与用量归属已由 `record_stage_usage()`、`seat_usage_record()`、`host_usage_record()` 与 `record_review_usage()` 写入 `wd/sota/usage/<tag>/{host.json,seats.json}`，但存在明确的可核实边界：关闭 `WORKER_USAGE_SNAPSHOTS=0`、采集脚本出错（`collect_error`）或部分 Runner 会话缺失（`incomplete_attribution=True` / `missing_runners`）时，Token 与席位调用数均不完整，不能按零值处理。
   - `CouncilDispatch.verify()` 产出受信任的 `verdict`（含 `seat_verdicts`、`strong_objections`、`seat_origin_proofs`、`summary` 等）并随 `save_council_checkpoint()` 存于 `STATE_DIR/council-checkpoints/`。
3. **安全与隔离约束（沿用 `docs/security.md` 与 `docs/discussion-worker.md`）**：
   - 后台页面复用会话认证、CSRF、Origin 校验与现有 `html` 自动转义；不新增公开写接口，不放宽 CSP（无内联脚本、无第三方脚本）。
   - `/internal/worker/*` 仅监听本机回环且要求 `DISCUSS_WORKER_TOKEN` 恒时 Bearer 校验与认证失败限流；模型子进程零站点令牌且无法写入 `STATE_DIR`。
   - 前台 `/topics`、`/topics/:pid`、提交人邮件（`src/lib/topic-mail.js`）、管理员 PushPlus/邮件通知及公开 `topic_events`（`internal=0`）严禁出现私有原文摘录、归档路径、管理员续做说明、阻塞项细节或凭据。
   - 职责边界：程序负责确定性锚点校验、版本链不可覆写、去重计次、成本缺失保护与权限隔离；模型只负责提出阻塞项命题、适用范围与显式延续 ID 候选，无权合并、消除、修改历史或绕过门禁。

## 4. 方案设计

### 4.1 定位清单

下表未标“新增”的均为已有文件与入口；新增模块与测试单列标明。

| 仓库相对路径 | 关键入口 / 路由 / 符号 | 对应测试文件 |
| --- | --- | --- |
| `src/services/topics.js` | `createTopicStore`、`claim`、`report`、`fail`、`complete`、`requeue`、`cancel`、`remove`、`purgeUnverified`、`purgeRejected`；新增 `topic_r4_continuations` 与 `topic_strong_blockers` 附表及读写接口 | `test/topics.test.js`、`test/r4-metrics.test.js`（新增）、`test/maintenance-gate.test.js` |
| `src/services/r4-metrics.js`（新增） | `computeR4Metrics`、`parseR4MetricsWindow`、`R4_METRICS_WINDOWS`（纯口径聚合、时间窗归批、分子分母与缺失保护） | `test/r4-metrics.test.js`（新增） |
| `src/routes/topics.js` | `registerAdmin`（`GET /admin/topics`、`GET /admin/topics/:id`）、`registerWorker`（`POST /internal/worker/claim`、`/report`、`/fail`、`/complete` 透传可选脱敏追踪与投入字段） | `test/topics.test.js`、`test/r4-metrics.test.js`（新增）、`test/topic-admin-notify.test.js` |
| `src/views/admin-topics.js` | `topicsAdminPage`、`topicAdminPage`、`autoR4Panel`；新增 `r4MetricsPanel`、`strongBlockersPanel` 与折叠口径说明 | `test/views.test.js`、`test/r4-metrics.test.js`（新增） |
| `src/views/topics.js`、`src/lib/topic-mail.js`（只读回归） | 前台议题列表/详情与提交人邮件模板（保持不变，回归确认零泄露） | `test/topics.test.js`、`test/topic-admin-notify.test.js` |
| `discuss/worker.py` | `Worker.run_topic`、`Worker.run_stage`、`Worker.check_review`、`Worker.prepare_r4_resume`、`Worker.record_stage_usage`、`Worker.restore_council_progress`、`CouncilDispatch.verify`、`build_prompt`；新增私有强席阻塞项账本、确定性锚点关联器与续修周期投入累计器 | `discuss/test_r4_tracking.py`（新增）、`discuss/test_worker.py`、`discuss/test_usage.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| `test/worker-python.test.js` | Python 单元测试聚合入口（纳入 `discuss/test_r4_tracking.py`） | `test/worker-python.test.js` |
| `test/fixtures/r4-auto-revision.json`（复用）、`test/fixtures/r4-tracking-metrics.json`（新增） | 双端共用的合成正例、跨轮阻塞项锚点样例与统计评估数据集 | `discuss/test_r4_tracking.py`（新增）、`test/r4-metrics.test.js`（新增）、`test/worker.test.js` |

### 4.2 执行器私有强席阻塞项追踪与版本链

**存储位置与隔离：** 在调度器私有目录建立 `STATE_DIR/strong-blockers/<sha256(_topic_key)>.json`（目录 `0o700`、文件 `0o600`、`O_NOFOLLOW` 原子替换写入），严格按 `_topic_key(topic)`（含 `id`、`publicId` 与 `resubmits`）隔离，杜绝跨议题、跨重提代次或整数 ID 复用串账。普通核验异议账本 `STATE_DIR/objections/` 的结构、读写路径与终审 `OBJECTION_VERDICT` 对账逻辑保持原样，强席阻塞项永不写入 `objections.json`。

**单向参考投影：** 仅在后续修订/复审阶段（`rev2`/`rev3`/`rev4`/`resume-r4`/`r3`/`r4`）开始前，由调度器从私有账本生成只读参考清单（含 `blockerId`、席位、当前状态、命题摘要、适用范围、上次定位）注入 `build_prompt()` 提示（或单向导出至 `wd/sota/strong-blockers-ref.json` 仅供展示），方便宿主与强席在新轮次显式引用延续 ID；执行器只读私有账本，绝不回读工作区副本作为权威状态。

**数据结构与只追加不变量：**

| 层级 | 核心字段 | 不变量与版本绑定 |
| --- | --- | --- |
| 账本顶层 | `version: 1`、`topicKey`、`topicId`、`publicId`、`resubmits`、`roundSeq`、`processedAttempts`、`items[]` | `processedAttempts` 以 `attemptId` 与 `archiveDigest` 双键去重；重放已处理归档直接幂等跳过，不追加历史、不重复计次。 |
| 阻塞项主体 (`items[]`) | `blockerId`、`firstRound`（`stage`/`roundSeq`/`attemptId`/`archiveRel`/`archiveDigest`/`recordedAt`）、`seat`（`skeptic`/`verifier`）、`seatIndex`、`anchor`（`seat`/`materialRole`/`scopeKey`/`sectionAnchor`/`firstSourceFile`/`firstSourceSha256`/`firstQuoteDigest`）、`currentStatus`（`OPEN`/`RESOLVED`/`REOPENED`）、`linkStatus`、`needsVerification`、`consecutiveFailures`、`autoFailures`、`manualFailures`、`standardFailures`、`everResolved`、`reopenCount`、`lastReopenReason`、`history[]` | `blockerId` 采用确定性格式 `SB-<firstStage>-<8hex>`（由 `topicKey`、`firstAttemptId`、`seatIndex`、`phase`、`materialRole`、`startLine`、`endLine`、`quoteDigest`、`ordinal` 计算 SHA-256 前 8 位），崩溃重启可复现同一标识且终生不变。 |
| 轮次历史 (`history[]`) | `roundSeq`、`stage`、`attemptId`、`archiveRel`、`archiveDigest`、`seat`、`phase`、`sourceFile`、`sourceSha256`、`materialRole`、`startLine`、`endLine`、`quote`、`quoteDigest`、`targetDigest`、`proposition`、`scope`、`manuscript`（`reportFile`/`reportSha256`/`r4MaterialsSha256`）、`revisionBasis`（`mode`/`stage`/`resumeEventId`/`prevReportSha256`/`reportChanged`/`basisSummary`）、`reviewConclusion`、`statusAfter`、`consecutiveFailuresAfter`、`reopenReason`、`linkStatus`、`conflictReason`、`prevEntrySha256`、`entrySha256`、`recordedAt` | **只追加不覆盖**：每次写入前程序校验 `new_item.history[:len(old)] == old_item.history` 且哈希链连续；任何历史轮次被修改或截断均直接 fail-closed 拒绝写入。顶层状态与计数全部由 `history[]` 确定性派生。 |

**生命周期与恢复：** 仅在可信正式复审（`r2`/`r3`/`r4`，要求 `complete=true`、`collected_only=false`、`required_delivery_met=true` 且强席表决已解析）采纳归档后更新账本。失败、中断、取消时保留私有账本供重启续做与排障；议题完成时保留私有文件至被动保留期淘汰（沿用 `LOG_RETENTION_SEC`），因键含 `id:publicId[:rN]` 不会污染后续任务。若私有账本文件损坏或不可读，fail-closed 中断并保留原文件供核查，绝不静默重置为空账本；历史旧议题无此文件时视为空初始态，不追溯推断历史轮次已通过。

### 4.3 确定性锚点关联、失败计次与重开契约

**模型输入与程序核验边界：** 宿主在 `r2`/`r3`/`r4` 阶段结果 `blocking[]`（沿用 #325 核实的报告内容阻塞项结构）中补充命题描述 `proposition`、适用范围 `scope`（如产品/模块/条款/条件边界），以及可选的显式 `continuation_id` 和重开时的 `reopen_reason`。执行器按以下**纯确定性规则**关联，严禁调用任何文本相似度算法（编辑距离、余弦、n-gram、模型判定）做自动合并、自动消除或自动驳回：

| 场景 | 确定性判定条件 | 处置结果 |
| --- | --- | --- |
| **首次新问题** | 无 `continuation_id`，且同席位在当前议题无未闭环历史阻塞项，所有必需定位与 `scope` 有效 | 生成新 `blockerId`，`currentStatus='OPEN'`，`linkStatus='new'`，`needsVerification=false`，`consecutiveFailures=0`。 |
| **同一命题延续（含换措辞）** | 提供 `continuation_id`，命中同 `topicKey` 账本中 `OPEN`/`REOPENED` 项，且：① 席位 `seat` 一致；② 本轮无另一条目重复声明同一 `continuation_id`；③ 本轮归档原文定位与 `quoteDigest` 通过校验；④ `scope` 与父项 `anchor.scopeKey` 兼容（规范化后的范围锚点一致，允许 `proposition` 换措辞与行号随修订漂移） | 保留原 `blockerId` 与版本链，`linkStatus='continued'`，追加本轮 `history`；若本轮经过实际修订且稿件变更，按修订模式使对应连续失败计数加 1。 |
| **已闭环后带新证据重开** | 提供 `continuation_id` 命中同 `topicKey` 账本中 `RESOLVED` 项，满足同席位、不重复声明、范围兼容，且具备本轮新归档的已核实定位与 `quoteDigest`（与闭环前原文/稿件不同）及非空 `reopen_reason` | 保留原 `blockerId`，状态转为 `REOPENED`，`reopenCount += 1`，记录固定重开原因码与私有重开说明；本轮视为重开后的首次出现（新连续失败序列归 0，历史累计与 `history[]` 完整保留），**绝不重置 #325 的两次自动续修总预算**。 |
| **同产品不同命题（无延续 ID）** | 未传 `continuation_id`，且 `scope` 与既有未闭环项明确区分（例如同产品下不同约束/模块/前提），即使产品名或关键词高度重合 | **严禁合并**；创建独立新 `blockerId`（`linkStatus='new'`）。 |
| **锚点缺失（待核实）** | 同席位已存在未闭环历史阻塞项，但本轮条目省略 `continuation_id` 且缺少有效 `scope` 区分（或未声明独立新范围），或定位字段不完整 | **严禁合并或驳回**；创建独立新 `blockerId`，标记 `linkStatus='missing_anchor'`、`needsVerification=true`，`consecutiveFailures=0`。 |
| **锚点冲突（待核实）** | `continuation_id` 不存在/跨议题、`seat` 不一致、`scope` 明确冲突、同轮两条以上条目争用同一 `continuation_id`，或指向 `RESOLVED` 项但缺少新证据 | **严禁合并、覆盖或驳回**；原父项历史保持不变，新建独立记录并标记 `linkStatus='conflict'`、`needsVerification=true`、记录 `conflictReason` 与 `claimedContinuationId`。 |

**闭环判定规则（防止误闭环）：** 在一次**有效正式复审**中，对于此前 `OPEN` / `REOPENED` 的某强席阻塞项 `B`：
- 若该席位本轮最终表决为 `APPROVE`，确定性判定 `B` 已闭环（追加 `RESOLVED` 轮次记录，`everResolved=true`）。
- 若该席位本轮仍投 `REVISE`/`REJECT`/`BLOCK`，仅当本轮该席位**不存在**任何 `missing_anchor` 或 `conflict` 待核实条目、且 `B` 未被本轮强席阻塞项延续时，判定 `B` 已闭环；若同席位存在未锚定或冲突条目，无法排除 `B` 被漏标延续 ID，保守保持 `B` 为 `OPEN` 并加注 `needsVerification=true`，不误判闭环、不计失败。

**连续失败计次规则：**
- **计次前提（四项同时成立）**：① 确定性延续命中既有 `OPEN`/`REOPENED` 项；② 前后两轮之间真实发生过修订阶段（`resume-r4` 或 `rev2`/`rev3`/`rev4`）且稿件/送审材料 SHA-256 确实变化（无实际改稿不计修订失败）；③ 本轮是首次处理的有效正式复审（非重放、`complete=true`、`collected_only=false`、`required_delivery_met=true`）；④ 强席确认该问题仍未解决。
- **区分修订来源**：按本批次绑定来源标记 `revisionMode`：`auto`（#325 自动续修 `mode='auto'`）、`manual`（管理员人工重排 `mode='manual'`，含在途技术失败后的人工接管）、`standard`（正常流程的 `rev2`/`rev3`），分别递增 `autoFailures` / `manualFailures` / `standardFailures` 与总 `consecutiveFailures`。
- **明确不计次**：首次提出（`consecutiveFailures=0`）、重放相同 `attemptId`/`archiveDigest`、额度预检暂停（`waiting`/`quota_blocked`/`QuotaExhaustedError`）、技术失败（进程崩溃、超时、`IsolationBroken`、`incomplete`、`collected_only`、`strong_unparsed`、归档缺失、`resume-r4` 准备失败）。
- **与二期上限并发**：当某阻塞项的 `consecutiveFailures` 达到 2 的同一轮恰好也是议题第二次自动续修复核仍未通过（触发 #325 `budget` 上限）时，仅由 #325 原有 `fail()` 路径执行**一次** `discussing → failed`、写一次失败回执并发出**一次**管理员/提交人通知，绝不叠加二次通知或独立熔断。

### 4.4 自动续修结果与可核实投入采集及上报协议

**投入累计器（执行器私有）：** 在 `STATE_DIR/r4-telemetry/<sha256(_topic_key)>.json`（`0o600` 原子写入）按 `(resumeEventId, autoNo)` 累计每次自动续修周期（仅包含该自动续修批次内实际执行的 `resume-r4` 与追加 `r4` 阶段，不含基线 `r1..r4#1`、不含常规 `rev4`/`final` 与排队/额度等待时间）的可核实投入，并以 `stageAttemptTag` 去重防止崩溃重启重复累加：

| 投入维度 | 可核实数据来源（复用现有记录） | 缺失 / 不完整处理（严禁折算为零） |
| --- | --- | --- |
| **Token (`tokens`)** | 宿主 `host.json` `model_usage` 非重叠 Token + `seats.json` `totals` 中 `seat:*` 与 `discussion` 分桶（排除 `unbound`/`other`，且不与宿主重复计入） | 任一已执行阶段关闭 `WORKER_USAGE_SNAPSHOTS=0`、`seats.json` 缺失、`collect_error` 非空、`incomplete_attribution=True` 或字段缺失时，标记 `status='partial'|'missing'` 且 `value=null`。 |
| **模型调用次数 (`modelCalls`)** | `seats.json` 中已归属 `host`、`seat:*`、`discussion` 的会话/调用次数总计（含 `CouncilDispatch.calls`） | 任一已执行阶段无完整 `seats.json` 或 `incomplete_attribution=True` 时，标记 `status='partial'|'missing'` 且 `value=null`。 |
| **追加执行耗时 (`execDurationMs`)** | Worker 实测的 `resume-r4` 与追加 `r4` 模型执行总毫秒数（`host.json` `duration_ms` 或 Worker 单调时钟执行时长，剔除额度/环境等待时长） | 任一阶段缺少有效非负整数耗时时，标记 `status='partial'|'missing'` 且 `value=null`。 |

**复用现有内部接口（向下兼容，不新增端点）：**

1. **`POST /internal/worker/claim`**：请求新增可选整数 `r4TrackingProtocol=1`；站点响应在 `topic.autoR4` 中附 `trackingVersion: 1`。旧版执行器不传该字段仍完全按原协议运行。
2. **`POST /internal/worker/topics/:id/report`**：在保留现有租约与维护代际校验基础上，新增两个**可选、严格白名单、脱敏**字段：
   - `strongBlockers`（上限 64 条、总 ≤ 16 KiB）：仅允许 `blockerId`（`^SB-r[234]-[0-9a-f]{8}$`）、`firstStage`、`firstRoundSeq`、`seat`（`skeptic|verifier`）、`status`（`OPEN|RESOLVED|REOPENED`）、`linkStatus`、`needsVerification`、`consecutiveFailures`、`autoFailures`、`manualFailures`、`standardFailures`、`everResolved`、`reopenCount`、`lastReopenReason`（固定枚举：`new_evidence`/`post_fix_regression`/`null`）、`lastStage`、`lastRoundSeq`、`lastAttemptId`、`lastArchiveDigest`、`anchorDigest`（64 位十六进制）。拒绝任何正文、引文、路径或未知字段。
   - `r4CycleResult`：在自动续修批次的 `r4` 通过 `final_pass_blocked` 后、进入 `rev4`/`final` 之前上报一次，含 `{ version: 1, resumeEventId, autoNo, attemptId, archiveDigest, outcome: 'passed', telemetry }`。站点在事务内按 `(topic_id, auto_no)` 幂等落库（校验租约、批次与 `resumeEventId` 匹配；重放同 `attemptId` 返回 `ok` 无重复写入；冲突返回 409）。
3. **`POST /internal/worker/topics/:id/fail`**：新增可选脱敏 `strongBlockers` 与 `r4CycleTelemetry`。当处于自动续修批次的 `r4` 产生有效未通过裁决（触发 `auto_no=2` 或命中 `budget`）时，同事务把当前周期记为 `r4_outcome='blocked'` 并落盘投入；若在获得有效 `r4` 裁决前因 `resume-r4` 失败、超时、崩溃、`incomplete`/`collected_only`/`unparsed` 等中断，则记为 `r4_outcome='technical_failed'` 并保留中断前已核实的投入（缺失仍为 `null`）。
4. **`POST /internal/worker/topics/:id/complete`**：新增可选脱敏 `strongBlockers`（终态同步）与 `r4FinalConfirmation: { finalReviewPassed: true }`。站点在完成事务内：
   - 若该议题存在自动续修记录且自首次自动续修后未发生人工介入，且其最近已启动自动周期明确记录了 `r4_outcome='passed'`，记 `final_outcome='delivered_auto'`；
   - 若自首次自动续修后发生过人工重排（`mode='manual'`），记 `final_outcome='delivered_manual'`（人工介入后交付单列）；
   - **严禁缺失推断已通过**：若对应自动周期缺少 `r4_outcome='passed'` 记录（如旧版执行器未上报或归档缺失），保持 `r4_outcome='unknown'`、不写入 `delivered_auto`，仅标为历史缺失。

### 4.5 轻量统计口径、SQLite 附表与后台展示

**SQLite 同库附表（`createTopicStore` 幂等建表，不改 `src/db.js` `schema_version`）：**

| 附表名 | 主键与外键 | 核心列 |
| --- | --- | --- |
| `topic_r4_continuations` | `PRIMARY KEY (topic_id, auto_no)`；`UNIQUE(topic_id, resume_event_id)`；`topic_id REFERENCES topics(id) ON DELETE CASCADE` | `public_id`、`resubmits`、`auto_no (1|2)`、`resume_event_id`、`start_event_id`、`r4_attempt_id`、`r4_archive_digest`、`r4_outcome (pending|passed|blocked|technical_failed|cancelled|unknown)`、`r4_reason`、`r4_decided_at`、`manual_intervened (0|1)`、`final_outcome (pending|delivered_auto|delivered_manual|failed|cancelled|unknown)`、`final_decided_at`、`tokens_total`（可空）、`tokens_status`、`model_calls`（可空）、`model_calls_status`、`exec_duration_ms`（可空）、`exec_duration_ms_status`、`telemetry_digest`、`created_at`、`updated_at` |
| `topic_strong_blockers` | `PRIMARY KEY (topic_id, resubmits, blocker_id)`；`topic_id REFERENCES topics(id) ON DELETE CASCADE` | `public_id`、`first_stage`、`first_round_seq`、`first_attempt_id`、`first_recorded_at`、`seat`、`status`、`link_status`、`needs_verification`、`consecutive_failures`、`auto_failures`、`manual_failures`、`standard_failures`、`ever_resolved`、`reopen_count`、`last_reopen_reason`、`last_stage`、`last_round_seq`、`last_attempt_id`、`last_archive_digest`、`anchor_digest`、`updated_at` |

两张附表在 `remove()`、`purgeUnverified()`、`purgeRejected()` 中同步清理，并核对 `public_id` 防止整数 ID 复用；建表失败直接抛出拒绝启动，确保数据真源一致。

**统计口径与公式定义（`src/services/r4-metrics.js`）：**

- **样本过滤与时间窗**：默认排除 `topic_validation_records` 中的验收议题；支持固定白名单时间窗 `7d`、`30d`（默认）、`90d`、`all`（按 UTC 时间区间过滤）。议题按**首次成功触发自动续修的时间**（`cohort_at = MIN(topic_r4_attempts.settled_at WHERE outcome='queued')`）归批且按 `topic_id` 严格去重；阻塞项重开率按 `first_recorded_at` 落入同一时间窗且按 `(topic_id, public_id, resubmits, blocker_id)` 去重。
- **结案划分**：在时间窗内进入自动续修的议题集合记为 $T_{\text{auto}}$；其中当前状态处于终态（`completed`/`failed`/`cancelled`）者为已结案集合 $T_{\text{closed}}$，处于 `queued`/`discussing` 者为未结案集合 $T_{\text{open}}$（单列展示，不混入已结案比率分母）。历史仅有 `topic_r4_attempts` 而缺少 `topic_r4_continuations` 的旧数据计入 `historyMissingCount` 单列，不推断通过。

| 指标 | 分子（去重口径） | 分母（去重口径） | 边界与缺失处理 |
| --- | --- | --- | --- |
| **人工介入率** | $T_{\text{closed}}$ 中发生人工重排（`manual_intervened=1`）、终态 `failed`（转人工）或 `cancelled`（人工取消）的议题数 | $|T_{\text{closed}}|$（已结案自动续修议题数） | 分母为 0 返回 `null`（展示 `—`）；同一议题多次人工重排只计 1 次。 |
| **两次内自动续修·第四轮复核通过率** | $T_{\text{closed}}$ 中未经人工介入且在 `auto_no ∈ {1,2}` 获得有效 `r4_outcome='passed'` 的议题数 | $|T_{\text{closed}}|$ | 严格区分 r4 复核通过与终审交付；历史缺失记录不计入分子。 |
| **两次内自动续修·终审通过并完成交付率** | $T_{\text{closed}}$ 中 `final_outcome='delivered_auto'`（纯自动通过 r4 且经独立终审完成终稿交付）的议题数 | $|T_{\text{closed}}|$ | 人工介入后交付（`delivered_manual`）单列，不计入本分子。 |
| **触达上限后仍未通过议题数** | $T_{\text{auto}}$ 中已消耗 `auto_no=2` 且未获有效 `r4_outcome='passed'` 的去重议题数（单列其中已结案/未结案） | 计数指标（无分母） | 即使后续经人工介入最终交付，仍计入本计数。 |
| **续修耗时** | $T_{\text{auto}}$ 中具备完整 `exec_duration_ms` 的议题自动续修累计执行耗时（展示 P50/均值/总计） | 可核实样本议题数（并列展示 `可核实/总数`） | 缺失耗时的议题不作零值；可核实样本为 0 时返回 `null`。 |
| **已闭环阻塞项重开率** | 时间窗内 `ever_resolved=1 AND reopen_count >= 1` 的去重稳定阻塞项 ID 数 | 时间窗内 `ever_resolved=1` 的去重稳定阻塞项 ID 数 | 按 `(topic_id, public_id, resubmits, blocker_id)` 去重；同一项重开多次只计 1 次；分母为 0 返回 `null`。 |
| **第二次自动续修边际通过率** | 时间窗内进入 `auto_no=2` 且获有效 `r4_outcome='passed'` 的去重议题数 | 进入 `auto_no=2` 且已有有效复核结论（`r4_outcome IN ('passed','blocked')`）的去重议题数 | **单列** `未完成`（`pending`/`cancelled`）、`技术中断`（`technical_failed`）与 `历史缺失`（`unknown`），均不计入分母。 |
| **每成功交付一篇的追加成本**（Token / 模型调用次数 / 追加执行耗时分列） | 同批已结案议题 $T_{\text{closed}}$ 的全部自动续修总投入（**含未交付、触达上限失败与转人工前的自动续修投入**，不含人工介入后的投入） | $T_{\text{closed}}$ 中纯自动续修后成功交付的议题数（`delivered_auto`）；**人工介入后交付（`delivered_manual`）单列** | 三个维度各自独立判定覆盖率：仅当 $T_{\text{closed}}$ 内**所有**议题该维度均为 `complete` 且分母 $>0$ 时输出完整篇均成本；存在任意缺失议题时，**绝不以 0 填补**，篇均置 `null` 并单独列出已核实部分累计与缺失议题数。 |

**后台页面集成（复用现有页面与样式，无新增前端脚本）：**

- **`GET /admin/topics`**：在现有议题列表上方（`workerPanel` 下方）增加轻量 `r4MetricsPanel` 区块，支持 `?r4Window=7d|30d|90d|all`（严格白名单校验，非法值回退默认 `30d`，保留现有 `?status=` 筛选）。当无样本时展示明确的空态提示，所有比率均同时展示 `分子 / 分母`；底部以 `<details class="fold">` 折叠展示完整口径说明（强调仅用于评估、不设硬门槛）。
- **`GET /admin/topics/:id`**：在现有 `autoR4Panel` 下方补充两块只读脱敏视图（无记录时不渲染）：① 自动续修周期明细（`auto_no=1/2` 的 r4 复核结论、终审交付状态、可核实 Token/调用次数/耗时及覆盖状态）；② 强席阻塞项追踪摘要表（稳定 ID、首次轮次、席位、状态、关联状态与待核实徽章、连续失败数[自动/人工]、重开次数与固定原因码）。所有字段经 `html` 模板转义，严禁输出原文摘录、路径或管理员说明。

### 4.6 路径反查

1. **正常路径（跨轮换措辞延续 → 自动续修 2 复核通过 → 终审交付）**：
   - `r4#1` 强质疑席提出阻塞项 `B1`（首次建项 `SB-r4-<8hex>`，`consecutiveFailures=0`，`status='OPEN'`），触发 #325 `auto_no=1` 入队，同时在 `topic_r4_continuations` 初始化 `(topic_id, 1, r4_outcome='pending')`。
   - 批次 `auto_no=1` 执行 `resume-r4` 修改工作稿（稿件 SHA-256 变化）并运行 `r4#2`；强席换措辞重申同一问题且提供有效 `continuation_id=SB-r4-<8hex>` 与兼容范围 → 确定性锚点校验通过，追加 `r4#2` 历史（`r4#1` 记录零改写），`consecutiveFailures=1`（`autoFailures=1`）。随后触发 #325 `auto_no=2`：`fail()` 事务内把 `auto_no=1` 记为 `r4_outcome='blocked'` 并落盘周期投入，同时初始化 `auto_no=2` 为 `pending`。
   - 批次 `auto_no=2` 执行 `resume-r4` 并运行 `r4#3`；强席投 `APPROVE` → `SB-r4-<8hex>` 确定性转为 `RESOLVED`（`everResolved=true`）；Worker 先经 `/report` 上报 `r4CycleResult(autoNo=2, outcome='passed', telemetry)` 与脱敏 `strongBlockers`（此时站点即可观测“第四轮复核通过”）；随后通过 `rev4`、Codex 独立终审与 `/complete` 上传终稿，站点记 `final_outcome='delivered_auto'`。全流程统计：人工介入 0、两次内 r4 通过 1、两次内自动交付 1、第二次边际通过率 `1/1`、篇均追加成本取 `auto_no=1+2` 总投入除以 1。
2. **失败与边界路径（锚点冲突 + 技术中断 + 缺失用量 + 上限并发）**：
   - 场景 A（锚点冲突）：`r4#2` 中某强席条目携带 `continuation_id=SB-r4-<8hex>`，但其 `seat` 或 `scope` 与父项不符 → Worker 拒绝合并，原父项历史不变且因存在冲突项不被误标 `RESOLVED`；新建独立阻塞项记 `linkStatus='conflict', needsVerification=true, consecutiveFailures=0`；私有账本先原子落盘，再向站点上报脱敏摘要。
   - 场景 B（自动续修 2 技术中断且用量缺失）：`auto_no=2` 的 `resume-r4` 因进程崩溃或 `WORKER_USAGE_SNAPSHOTS=0` 中断 → Worker 上报普通 `fail()`，周期 `auto_no=2` 记 `r4_outcome='technical_failed'`，Token/调用次数记 `null`（`status='missing'`），阻塞项连续失败数不加 1；统计面板中该议题在第二次边际通过率中单列“技术中断”（不入分母），在追加成本中因存在缺失记录而不折算为零，篇均成本显示不完整提示。
   - 场景 C（与总量上限同时达 2 次）：`auto_no=2` 有效复核确认同一问题仍未解决，此时 `consecutiveFailures=2` 且命中 #325 `budget` 上限 → 仅走 #325 原有单次 `fail()` 事务，产生一次 `failed`、一次失败回执与一次通知；后续若管理员手动重排并完成终稿，归入“人工介入后交付（单列）”，不计入纯自动交付分子与成本分母。

## 5. 测试与验收

### 5.1 CI 自动测试项

执行 `npm test`（含 `test/worker-python.test.js` 聚合入口），使用临时 SQLite、假时钟、假 CLI、假邮件与推送，全部使用合成样例。双端共用 `test/fixtures/r4-tracking-metrics.json` 与 `test/fixtures/r4-auto-revision.json`，确保 Worker 构造的脱敏上报载荷能被 Node 服务端严格接受。

| 对应 Issue 验收条件 | 测试文件与合成用例 | 核心断言 |
| --- | --- | --- |
| **1. 全字段可追溯与历史不可覆盖** | `discuss/test_r4_tracking.py`、`test/worker.test.js`。构造跨 `r2→r3→r4→auto1→auto2` 合成议题，覆盖首次提出、修订、未解决、闭环、重开全周期 | 每项包含首次轮次、稳定 ID、席位与原文定位、命题及范围、对应稿件摘要、修订依据、复核结论、连续失败次数与重开原因；历史 `history[]` 条目字节与哈希链在后续轮次后保持零变更。 |
| **2. 确定性锚点与禁止相似度/模型自动合并驳回** | `discuss/test_r4_tracking.py`。合成四组样本：① 同一命题换措辞 + 有效延续 ID；② 同产品不同命题（高词汇重叠、无延续 ID）；③ 延续 ID 缺失；④ 延续 ID 冲突（跨议题/错席位/错范围/同轮重复声明）及模型附带 `merge_with`/`dismiss` 建议 | ① 正确挂接原 ID 与版本链；② 独立建项不合并；③④ 独立建项并标 `needsVerification=true` 且原项不被误闭环；模型合并/驳回建议完全忽略，绝不消除强席异议。 |
| **3. 失败计次、自动/人工区分、并发上限与重开预算** | `discuss/test_r4_tracking.py`、`test/topics.test.js`、`test/topic-admin-notify.test.js`。覆盖首次提出、实际修订后仍未解决（自动 vs 人工）、未改稿重跑、重放相同 `attemptId`/`archiveDigest`、额度暂停、技术失败、与总量上限同时达 2 次、已闭环带新证据重开 | 首次为 0；仅“实际修订+有效复核未解决”加 1 且区分自动/人工；重放/暂停/技术失败均不计次；并发达上限仅一次 `failed` 与一次通知；重开记录原因且 #325 两次总预算不重置。 |
| **4. 议题去重统计、重开率与 r4/终审区分** | `test/r4-metrics.test.js`。构造含多轮自动/人工重排、r4 通过但终审失败、r4 通过且终审交付、同一阻塞项多次重开的合成数据集 | 人工介入率、两次内 r4 通过率、两次内终审交付率、续修耗时、触达上限未通过数均按议题去重；重开率按稳定阻塞项 ID 去重；r4 通过与终审交付严格分列；验收议题被排除。 |
| **5. 第二次自动续修边际通过率** | `test/r4-metrics.test.js`。构造 `auto_no=2` 四类终态混合样本（通过、有效复核未通过、未完成、技术中断） | 边际通过率严格等于 `通过数 / (通过数 + 有效复核未通过数)`；未完成与技术中断明确单列且不计入分母。 |
| **6. 每成功交付追加成本与缺失不作零值** | `test/r4-metrics.test.js`、`discuss/test_r4_tracking.py`。构造含未交付议题投入、人工介入后交付、Token/调用次数/耗时部分缺失（`WORKER_USAGE_SNAPSHOTS=0` / `incomplete_attribution=True`）的合成批次 | 分子含同批已结案未交付议题的自动投入，分母仅计纯自动成功交付议题，人工介入后交付单列；三项成本分列展示；缺失项保持 `null` 不作零值，存在缺失时不输出失真篇均。 |
| **7. 边界矩阵验证** | `test/r4-metrics.test.js`。表驱动验证分子分母、时间窗边界（`7d`/`30d`/`90d`/`all` 及非法参数回退）、未结案隔离、无样本、分母为零、重放去重、历史缺失处理 | 全部边界返回确定结果：无样本与分母为零显式 `null`/`—` 无 `NaN`；重放上报不改变任何计数与投入；时间窗按首次自动续修归批不跨窗重复。 |
| **8. 兼容性、恢复、回归与隐私隔离** | `test/topics.test.js`、`test/views.test.js`、`test/r4-metrics.test.js`、`discuss/test_r4_tracking.py`、`discuss/test_final_review.py`、`test/worker.test.js`。覆盖旧库无附表数据、重启恢复、归档缺失、普通异议核销回归、独立终审回归，并在私有原文/续做说明中植入唯一哨兵字符串 | 旧数据与记录缺失绝不推断已通过；归档缺失 fail-closed；普通异议账本与终审契约零退化；前台 `/topics`、`/topics/:pid`、邮件、PushPlus、公开事件及后台脱敏摘要中哨兵零泄露；后台鉴权/CSRF/Origin 与 CSP 保持原样。 |

### 5.2 部署前人工核验项

**无。** Issue「维护者预核验」段当前为“无”，上述验收条件均可通过合成数据与 CI 自动测试完成核验。如维护者后续确需补充无法在无凭据沙盒中执行的部署前核验项，请在 Issue「维护者预核验」段以 Markdown 复选框（未完成 `- [ ]`，完成后 `- [x]`）登记环境、步骤与预期结果；不得将普通代码或自动化测试缺陷降级为人工核验项。

### 5.3 代码合入后的真实部署验收

涉及执行器（`discuss/worker.py`），相关代码 PR 由维护者人工合并，部署后在个人自托管环境用**合成议题**完成验收（严禁提交真实报告、运行目录或私有归档）：

1. **升级与旧数据兼容检查**：按现有部署流程更新站点与执行器，确认既有议题（无三期记录）在后台 `/admin/topics` 归类为“历史缺失/无样本”而非推断通过，原普通讨论与人工重排不受影响。
2. **合成跨轮追踪与评估核对**：仅对一个合成 `research` 议题开启 `DISCUSS_AUTO_R4_TOPICS` 灰度，触发第四轮强席 `REVISE` 自动续修，检查调度器私有 `STATE_DIR/strong-blockers/` 保留完整历史版本链且普通 `objections/` 未受干扰，核对后台 `/admin/topics/:id` 仅显示脱敏摘要、`/admin/topics` 统计面板分子分母与口径一致，且前台详情与邮件通知无私有材料泄露。
3. **无回归确认**：确认独立终审、普通异议核销及两次上限转人工通知与二期一致，验收后按需清空试点白名单。

## 6. 风险与回滚

| 风险 / 失败模式 | 影响与缓释措施 |
| --- | --- |
| **模型漏填或错填 `continuation_id`** | 不会导致误合并或漏拦强席否决：程序按缺失/冲突独立建项并标注 `needsVerification=true`，且不误闭环原未解决项；待积累真实样本后再评估提示词微调或是否立项语义辅助。 |
| **历史或部分 Runner 用量采集不完整** | `WORKER_USAGE_SNAPSHOTS=0`、采集失败或 `agy`/`opencode` 未采集时，投入字段严格写 `null` 与 `partial`/`missing` 状态，前端明确提示缺失议题数，绝不折算为零误导成本结论。 |
| **私有账本写入中断或上报丢包** | 私有账本与投入累计器均采用 `0o600` 原子替换且带 `processedAttempts`/`stageAttemptTag` 幂等键；站点上报同样按 `(topic_id, auto_no)` 与 `attemptId` 幂等落库，重放不重复计次或累加投入。 |
| **前后端版本混部** | 旧版执行器不上报 `r4TrackingProtocol`/脱敏追踪字段时，站点保持兼容并将缺记录的旧周期标为 `unknown`（历史缺失，不推断通过）；新版执行器连接旧版站点时忽略未知回包字段，私有追踪照常落盘。 |

**回滚边界与人工确认节点：**

- **零迁移回滚**：本方案不新增 `src/db.js` 迁移版本（保持 v31），`topic_r4_continuations` 与 `topic_strong_blockers` 均为 `createTopicStore` 同库附表，执行器私有追踪位于独立子目录 `STATE_DIR/strong-blockers/` 与 `STATE_DIR/r4-telemetry/`。
- **回滚步骤**：沿用现有部署与回滚命令；升级前留存数据库与 `STATE_DIR` 一致备份。回退到仅含 #325 的站点/执行器版本前，由维护者通过维护闸门确认无在途议题；旧代码自动忽略两张新增附表与新增私有子目录，不需手工删表或改 `schema_version`，也不得单独回退数据库破坏 #325 的两次预算计数。
- **人工确认节点**：涉及执行器的代码 PR 须维护者人工合并；统计数据仅作观察，若后续依据真实样本考虑放宽阈值、增加语义关联或独立熔断，须由维护者另行立项决策。

## 7. 实施顺序

本方案横跨执行器私有状态、站点内部协议与后台统计展示三个子系统，拆分为 **3 个可独立合入、各自可测的小 Code PR**（每步目标 ≤ 800–1,000 行），全部在 **#325 剩余代码 PR 合入主干后**按序实施：

1. **PR 1 — 执行器私有强席阻塞项追踪与投入采集（`discuss/worker.py` + `discuss/test_r4_tracking.py` + `test/worker-python.test.js` + `test/fixtures/r4-tracking-metrics.json`）**：
   - 落地 `STATE_DIR/strong-blockers/` 只追加账本、确定性锚点关联器、连续失败计数（区分自动/人工/常规）、重开逻辑、只读参考提示与 `STATE_DIR/r4-telemetry/` 可核实投入累计器；
   - 补齐全部 Python 单元测试与普通异议/终审/重启恢复回归；此时上报字段向下兼容旧站点。涉及执行器，人工合并。
2. **PR 2 — 站点附表、脱敏上报协议与统计聚合服务（`src/services/topics.js` + `src/services/r4-metrics.js` + `src/routes/topics.js` + `test/topics.test.js` + `test/r4-metrics.test.js`）**：
   - 新增 `topic_r4_continuations` 与 `topic_strong_blockers` 附表初始化与级联清理；
   - 在 `/internal/worker/claim`、`/report`、`/fail`、`/complete` 接入严格白名单脱敏接收与幂等落库，完善人工介入/取消状态同步；
   - 实现 `r4-metrics.js` 全部统计指标、时间窗与缺失保护，并用合成测试覆盖全部边界矩阵。
3. **PR 3 — 后台统计与脱敏摘要展示、双端联调与文档收口（`src/views/admin-topics.js` + `src/routes/topics.js` + `test/views.test.js` + `test/worker.test.js` + 文档同步）**：
   - 在 `/admin/topics` 接入 `r4MetricsPanel` 与折叠口径说明，在 `/admin/topics/:id` 接入自动续修周期明细与强席阻塞项脱敏摘要表；
   - 补齐端到端（真站点 + 假执行器）跨轮追踪与统计回归、隐私哨兵零泄露回归与权限/CSRF 负例；
   - 合并前同步版本号与文档：本方案属向下兼容功能新增，按各 PR 合入时主线版本升 minor（同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）；改动 `discuss/worker.py` 时在其 #325 合并后基线上同步提升 `VERSION` 并在 `CHANGELOG.md` 单列执行器版本说明；仅更新实际内容变更的 `docs/discussion-worker.md`、`docs/discussion-execution-sequence.md`、`docs/security.md`、`docs/development.md` 的版本基线与日期。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `anchor.scopeKey` 的具体规范化辅助函数签名（如空白折叠、大小写/标点归一与显式 `scope` 字段格式校验细节），在遵循“仅确定性比较、不做模糊相似度匹配”不变量的前提下由代码与 `discuss/test_r4_tracking.py` 收口。
- `topic_r4_continuations` 与 `topic_strong_blockers` 的辅助查询索引命名、SQL 拼接封装与内存聚合拆分方式。
- `build_prompt()` 中强席阻塞项参考清单的精简排版与 32 KiB 派发预算协同校验细节（确保不挤占正文/证据预算）。
- 后台统计卡片的具体 CSS 类名复用、千分位/耗时格式化文案与非核心校验错误提示措辞。

## 9. 需维护者确认的假设与决策点

1. **「终审通过并完成交付」的统计口径**：本方案将其定义为“独立终审通过且执行器经 `/complete` 成功上传终稿（`topics.status = 'completed'`）”，不含后续管理员手工审核上架环节（人工上架时间与决策独立于自动续修效果）。如需改为或并列统计“已上架报告数”，可在代码阶段确认。
2. **「自动续修追加投入」的阶段边界**：本方案按自动续修批次实际执行的 `resume-r4` 与追加 `r4` 阶段累计（不含基线 `r1..r4#1`、不含常规 `rev4`/`final` 与排队/额度等待时间），以确保已交付与未交付议题投入口径一致；如希望单列或并入续修后的 `rev4`/`final` 投入，请在代码启动前确认。
3. **重开后的连续失败计数方式**：已闭环阻塞项带新证据重开时，重开当轮视为新故障周期的首次出现（新连续失败序列归 0，历史累计与完整 `history[]` 保留），与“首次提出不计修订失败”保持同一口径；后续如经修订仍未解决则从 1 开始递增。
4. **统计时间窗默认值与归批锚点**：默认展示近 30 天（支持 `7d`/`30d`/`90d`/`all`），按议题首次成功触发自动续修的时间归批去重，确保同一议题的投入与交付始终落在同一批次；验收议题（`topic_validation_records`）默认排除。
