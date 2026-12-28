# 讨论组第四轮有限自动续修、异常分流与队列恢复（二期）

> 版本 v1.87.0 · 更新日期 2026-12-28 · 状态：待实施

Relates to #325

## 1. 问题与目标

一期 #324 的代码已随 #330 合入（11d224d）。现在管理员可在第四轮中断后说明需要补证的内容，重排时由执行器先修订工作稿，再按增量范围复核。即使唯一阻断是有可靠出处、要求改稿的强席 REVISE，仍要等人判断并点重排。等待期间也会先对外发送中断通知。

本期让站点在接收该轮结果时直接决定是否重排。成功标准如下。

- 每个议题一生至多 **2 次**自动入队。首次第四轮加两次追加复核，自动路径最多产生三份已裁决的第四轮归档。人工操作、技术重试、执行器重启不补充预算。
- 一次成功只有一次队尾迁移、一个续做身份、一条自动审计，原租约立即释放，中间失败邮件和管理员结果推送均为零。每次追加必须先有本次合格修订，再有新的正式表决。
- 资格无法证明时自动入队次数为零。真正中断仍按现有通知策略处理。新稿通过第四轮后，独立终审、异议核销、提交完整性和人工上架条件保持不变。

## 2. 范围与非目标

仅覆盖站点白名单内，数据库原值为常规讨论和技术调研，确实走到正常 r4 的任务。沿用 r1 至 r4 四轮正式讨论、原有跳轮规则与第四轮上限。追加执行的是同一第四轮的“续做前修订 → 全员复核”，不创建 r5、r6，不循环占用原租约。原有 rev4 是复核通过之后的修订，不能拿来代替前修。

不改变复审、翻译解读、务虚研讨、落地实施、独立终审退回全员复审、旧协议或缺证任务的放行规则。保留人工处理和额度、网络、维护恢复。第三期再做跨轮问题身份匹配和效果统计。本期不新建调度器、消息队列、推送系统、模型分类服务或隔离环境，不升级外部讨论组，不修改部署回滚命令、研发流水线或其他控制面。仅使用现有 Python、Node 和 SQLite 能力。

## 3. 现状与约束

1. **领取与恢复。** 站点单任务运行。claim 优先重领 discussing，每次替换 topic_execution_leases 的随机令牌。queued 按 queued_at、id 升序领取。started_at 或 workdir 指示续做，topic_model_configs 保存冻结配置。租约按当前记录、议题身份和维护代际生效，没有可当作轮次号的时间 TTL。普通 discussion 在路由 brief 中可省略 kind，Worker 还会把历史空报告类型按 research 处理。这两种展示或执行默认值均不能作准入依据。
2. **表决。** 兼容席位路径由 CouncilDispatch 在调度器侧取冻结计划、核对兼容调用证据，在私有临时目录执行锁定的 council-result.py。纯原生普通路径当前可以读取模型工作区的 verdict.json。check_review 会给漏记异议补 blocking，strong_objections 会过滤异常项并给缺票值填 REVISE。review_failure_details 还会截短内容，将意见收集、部分票数不足等纳入 substantive。这些行为继续服务于诊断和人工续做。
3. **阻断。** run_topic 在进入 rev4 或 final 前调用 final_pass_blocked，检查可能在第一个原因处返回。阻断后现行顺序是失效最近复审及后续阶段、清私有法定人数、上报错误进度、抛异常，最后通用异常处理调用 fail。异常处理甚至能从未被采纳的 control.verdict 补出展示摘要。不能从异常处理反推本轮成功交付。
4. **中断与重排。** 当前 fail 写 failed、error 与内部 review-blocked，路由随后发信和推送。lastInterruption 只对 failed 工作，人工 requeue 允许 failed 或 cancelled，写内部 resume。resumeGuidance 用 queuedAt 关联最新记录，prepare_r4_resume 用事件 id 记准备完成。run_stage 通常在重跑前清除受影响阶段的普通异议。直接串接 fail 与人工 requeue 会出现可见中断、通知和账本丢失，也无法跨租约重放。
5. **边界。** 按 docs/security.md §1、docs/discussion-worker.md §6、docs/discussion-model-settings.md 的现有信任模型，信任站点和持令牌调度器。原生 CLI 和宿主归档沿用现有来源边界，兼容路由必须保留独立派发与请求证明。站点无法直接读宿主归档，也不能把摘要当成上游签名。模型负责判断内容和证据，不能签发续做、设置预算或决定是否放行。维护和封闭验收先于功能开关，订阅、邮件链接及站点公开范围不扩大。

## 4. 方案设计

### 4.1 定位清单

下表未标“新增”的路径和入口均已存在。测试在原文件扩充，单独标明新文件。

| 仓库相对路径 | 关键入口 | 对应测试 |
| --- | --- | --- |
| src/config.js、src/app.js | workerToken 同层新增按议题白名单，buildApp 注入 createTopicStore | test/topics.test.js |
| src/services/topics.js | createTopicStore、claim、fail、transition、event、resumeGuidance、lastInterruption、requeue、cancel、queuePosition，新增续修记录与裁决 | test/topics.test.js、test/maintenance-gate.test.js |
| src/services/discussion-models.js、src/db.js、src/services/store.js（复用） | snapshot、computeConfigDigest、db.tx、audit | test/discussion-models.test.js、test/topics.test.js |
| src/routes/topics.js | registerWorker 下 POST /internal/worker/claim、/internal/worker/topics/:id/fail，registerAdmin 下 GET /admin/topics/:id、POST /admin/topics/:id/requeue | test/topics.test.js、test/topic-admin-notify.test.js、test/maintenance-gate.test.js |
| src/views/admin-topics.js、src/views/admin.js | topicAdminPage、AUDIT_LABEL | test/topics.test.js、test/views.test.js |
| discuss/worker.py | Worker.main、Worker.run_topic、Worker.run_stage、Worker.check_review、CouncilDispatch.verify、Worker.verify_model_archive、build_prompt，新增第四轮证据提取和私有待提交记录 | discuss/test_worker.py、discuss/test_compat_routes.py、discuss/test_discussion_compat.py |
| discuss/worker.py | final_pass_blocked、skipped_stages、Worker.progress、Worker.restore_council_progress、Worker.prepare_r4_resume、Worker.check_resume_revision、Worker.load_final_council、Worker.run_final | discuss/test_worker.py、discuss/test_final_review.py、discuss/test_strategy_voting.py、test/worker.test.js |
| discuss/discussion-group.lock、discuss/fixtures/discussion-group/verdict-critique-revise.json、discuss/fixtures/discussion-group/verdict-unparsed.json、discuss/fixtures/discussion-group/verdict-opinions-only.json（复用） | 锁定判定器及 verdict 契约 | discuss/test_discussion_compat.py、test/discuss-setup-pin.test.js、test/worker-python.test.js |
| test/fixtures/r4-auto-revision.json（新增） | 双端共用的合成协议正例及归档摘要 | test/topics.test.js、discuss/test_worker.py、test/worker.test.js |

### 4.2 灰度与持久化

**单一开关。** 站点新增 DISCUSS_AUTO_R4_TOPICS，逗号分隔的完整 publicId，去两端空格后精确匹配。缺省或空集即关闭，非法配置整组关闭并记录无值告警，不支持通配、前缀或客户端覆盖。由 buildApp 把解析后的集合注入议题服务，重启站点使配置生效。领取时允许取证，提交时重查当前配置。Worker 无第二套开关。站点在维护模式禁止新写入，在 validation 保留原白名单和通知豁免，首发不对验收模式及已标记验收议题自动续修。

**持久化选择。** 沿用 createTopicStore 初始化 topic_execution_leases、topic_validation_records 的方式，增加一张仅此功能用的 SQLite 附表 topic_r4_attempts，启动幂等建表及索引。与 topics 同库、同事务、同备份，外键 topic_id 引用 topics(id) ON DELETE CASCADE。无需改 topics、重写存量数据或变更 src/db.js 的 v31 版本。不得用可清理的审计日志、进度 JSON、租约行数或 Worker 文件作计数器。

| 字段组 | 约束与含义 |
| --- | --- |
| topic_id、public_id、resubmits、start_event_id、queued_at、resume_event_id | 主键 (topic_id, start_event_id)。start_event_id 取本次 queued 转 discussing 时写入的开始事件 id，重领不变。首次无 resume_event_id，后续精确绑定来源事件。 |
| config_digest、generation、lease_hash | 同一开始批次当前协商的冻结摘要、维护代际及租约令牌 SHA-256。未结算重领可更新后两项，原始令牌只在既有租约表。 |
| attempt_id、archive_digest、result_digest、outcome、reason、settled_at | 领取只建未结算行。结算一次写齐，之后只读。非空 (topic_id, attempt_id) 和 (topic_id, archive_digest) 各自唯一。outcome 仅 queued 或 failed，reason 为站点固定枚举。 |
| auto_no、next_resume_id、next_queued_at | 仅自动成功行非空，auto_no 限整数 1 或 2，(topic_id, auto_no) 唯一。next_resume_id 指向同事务写入的 resume。 |

每个成功行就是一次永久扣次，按 topic_id 数成功行得到 0、1、2，独立于 resubmits、队列和人工操作。没有记录即零。非候选的普通失败、完成或取消不会扣次，未结算行随相应开始批次失效，绝不被下一批复用。删除议题时一并清理，按 public_id 防止数字编号复用。后台读详情复用此表，无需给前台序列化新列。事务与审计通过同一个 db 连接，建表失败不能在内存中继续自动授权。

### 4.3 领取、身份与来源

**兼容协商。** 新 Worker 在 claim 请求附整数 autoR4Protocol=1，与模型协议和 interpretationProtocol 正交。对双方支持且原值、灰度和快照可用的任务，服务在 claim 事务中保存本批次绑定，响应 topic.autoR4 给出 version、startEventId、resumeEventId（可为 null）、configDigest、已用次数、服务端来源及是否允许提交候选。附表只在双方协商且允许取证或需恢复已承诺动作时登记。只在实际 queued → discussing 时取得新开始事件 id，可让现有 event 返回插入 id。重领读取本次开始记录，不靠时间戳猜测；历史已在执行又无绑定者本批不补发授权。重领时也要对照当前最近的开始事件，不能仅取最新一条未结算行。未结算行只证明该批次已协商，不能凭它复活旧任务。保留原 generation、leaseToken、queuedAt、publicId、resubmits 字段。服务端显式下发已核对的常规类型，不能要求旧 brief 一定有 kind。

已经自动入队的任务即便关停灰度，也要下发已承诺的 resume 和预算，允许完成在途动作，禁止新扣次。对有自动历史或本批已协商的任务，新站点要求具备协议能力的 Worker 续领，避免旧版清账或跳过准备。普通和 validation 的 queued 扫描均在冻结、转状态前跳过不兼容项；已承诺续做在两分支都必须先找到匹配 publicId 和摘要的冻结快照，缺失时提示人工处理，禁止通过 fresh 创建替代快照；已有 discussing 时拒绝不兼容重领且不轮换令牌，不并开第二议题。未协商的旧 Worker 可按旧流程处理其他议题，包括首次命中白名单但尚无自动记录者。缺少能力绝不靠版本字符串猜测。

**三种身份不得混用。**

- 开始批次代表一次队列出队。重领替换租约，但沿用开始批次和来源。人工重排和自动重排都会得到新的 resume 事件，后续实际出队才有新的开始批次。
- 表决尝试由调度器绑定本次被采纳的正式归档。使用 CouncilDispatch.run_id，连同开始批次、议题私有键、冻结摘要、归档相对定位、实际送审材料、阶段结果、summary、席位产物和原始判定的摘要在私有断点中固定。以 run_id 为 attemptId，归档清单摘要为 archiveDigest。清单使用议题键、归档相对定位及材料、结果、判定的内容摘要，不掺入可轮换的租约、批次或临时报送时间。服务端以同一开始批次最多结算一次、相同归档不能换键再用约束调度器提交。每次真正新派发有新 run_id，同一次恢复不得临时生成。重试计数 attempt 会因额度回退，目录名、queuedAt、租约或内容哈希单独都不代表新尝试。
- 续做身份是成功落库的 next_resume_id。由 resumeGuidance.id 下发，附 parentAttemptId、autoNo。准备标记、修订产物和下一份归档都绑定它。技术恢复不建新 resume。自动续修 1 的复核若再次符合条件，拿新归档身份提交，得到续修 2 的独立事件 id。

**来源核对。** 站点区分首次正常讨论、已核实的正常人工 r4 续做、已提交的自动续做、终审退回与未知。读取实际开始事件前对应的内部 resume、该次失败的 review-blocked、error 阶段及历史退回记录，不只读可能被 resumeGuidance 过滤的内容。给新人工 resume 持久化来源，沿用 lastInterruption 的 final-review 和 previousFinalQueuedAt 信号。若曾有终审要求全员复审，则后续重排保守继承排除，不能因再次失败、取消、空说明或覆盖最新事件而洗掉来源。旧记录仅有错误文案、legacy、缺开始边界、无法绑定原中断或记录矛盾时不授权。首次必须可证明无先前续做，手工取消后来源不明仍允许人工续做。

Worker 在 load_final_council 恢复私有记录、可能向 resumeGuidance 补写 finalReview **之后**，比对原领取值与实际生效值。回传来源、来源事件 id、是否存在 previousFinalQueuedAt、review.source、finalReview 与私有 final_council 命中标志，区分明确没有和字段缺失。任一端发现终审来源、旧终审恢复、策略切换、非正常重做或双方不一致均不自动。保留 FinalCouncilRequired 的私有快照校验与原人工路径，不能将自动强制复核标志写成 finalReview。

### 4.4 从可信归档到可核验结果

**采集点。** 本期只从调度器实际持有的可信 Council 判定授权。run_claude 现对有兼容席位或 strategy 的 Council 创建控制器。普通 research 中取前者已验证的路径。纯原生若只有工作区 verdict.json、旧轮次 recover_legacy_council 临时构造的身份或旧私有断点缺原始绑定，维持原中断处理，不以复制文件或补默认值升级可信度。无需新建派发链。锁定讨论组提交为 5b228194e990cb848513e4eb55d771062977d825，核对其返回字段及真实脚本替身测试，保持 pin 不变。

在 verify_model_archive、控制器归档一致性与实际交付核验后，保留未经 strong_objections、missing_strong_objections、展示裁剪处理的判定和**补记前**阶段 blocking。由调度器记录本轮是否正常退出、五席各阶段产物及综合稿存在性、票源校验结论和材料摘要。兼容阶段把 run_id 和核验清单并入私有 Council 断点，restore_council_progress 再保存时保留并复核，不能把已补记的工作区内容当原件。校验当前结果声明的归档与控制器、最新正式归档一致，拒绝顶层副本、回退旧归档、归档漂移、超时或残留进程。私有记录只用现有 STATE_DIR 原子写入与议题键，路径读取沿用逐级安全打开。

**阻塞项。** 只在协商取证的 r4 提示中，要求在原 blocking 的 issue、location 之外给出明确席位 id、index、表决 phase 和具体报告修改对象，区分报告内容与运行问题。可对同一席位列多项。模型说明哪处论断、证据或适用范围要改，提供报告定位与席位原文依据。Worker 按冻结席位和归档阶段文件绑定对应原文，按当前工作稿或内联正文核实非空引用可定位，计算依据与目标摘要，留下私有完整条目。使用明确的文件角色、原文摘录与位置核对，拒绝空白、越界、歧义、纯偏好、只有运行错误、无法关联、由 Worker 兜底补记或无具体修改对象的项。不给模型自填的哈希、布尔值或席位名称子串授权。语义正确性由修订者、全员复核和终审判断，不写关键词分类器或跨轮语义匹配器。误拒回人工，漏判最多浪费两次额度，不能使否决通过。

**传输。** 复用 POST /internal/worker/topics/:id/fail。保留 message、reviewFailure、generation、leaseToken。新增可选 r4Attempt v1，携带上述议题与批次身份、attemptId、archiveDigest、stage、来源、冻结配置摘要，以及下表的完整结构化事实。明确区分身份外壳和证据载荷。席位、表决、否决和其他阻断数组逐项传送，不能先 filter 或 slice。正文、票据原文、路径、代理账本、管理员说明及请求令牌不进新载荷。阻塞项传序号、席位和阶段、报告材料角色、定位区间、对应原文及修改要求摘要、校验结果，完整内容留在同一私有归档。对不具备无损结构化表达的异常项直接判不可证明。完整数组同时携带原始条目数以校验覆盖，席位与异议通过 index、seat、phase 联结。判定器产生的强席原始票值不做大小写、空值或类型归一化。新字段限 64 KiB、五席、至多 32 个阻塞项，超限整组不申报，沿原中断上报，不能截断成合格结果。旧 reviewFailure 只作展示和人工指引。

**站点复核，以下条件必须同时为真。** Worker 在构造候选时也执行同一套约束。站点用冻结快照和结构化事实复算，不接受 eligible=true 一类结论。

| 证据 | 必须证明 | 否决例 |
| --- | --- | --- |
| 任务与轮次 | 库内 kind 严格等于 discussion、report_type 严格等于 research；正常 r4，阶段 done，真实进入第四轮，在 rev4 前由门禁阻断，非准备失败 | report_review、interpretation、strategy、implementation、NULL、未知、跳过 r4 后的 r3、终审退回 |
| 完整性 | status=completed、plugin_exit 为整数 0、depth 为 standard 或 deep、complete 和 quorum_met 为真、collected_only 为假、本地私有法定人数为真，实际有独立意见、互评、综合稿和对应深度交付 | quick、partial、意见收集、缺席含可降级顾问或第二主持、缺综合稿、未解析 |
| 独立门禁 | required_delivery_met 为真，普通模式，problems、degraded_seats、strong_unparsed、voting_contract_problems 均显式为空，passable 为假且拒绝原因集合仅为锁定协议的强席最终异议 | 混入交付失败、其他门禁、未知原因、缺字段、布尔与数字混用、passable 矛盾 |
| 逐席明细 | seat_verdicts 按冻结五席一一核对 index、seat、persona、策略、规范来源和实际模型，两个 chair 按独立 id 区分。逐阶段票值为锁定枚举，standard 最终取 critiques，deep 取 revisions，final_phase、final 与对应值一致 | 重复、越界、伪造强席、错阶段、缺少互评或以 responses 兜底、非法票值 |
| 票源与赞成 | seat_origin_proofs 逐席与冻结计划和核验结果一致。兼容席核对路由版本、上游模型映射、请求及产物绑定结果；原生席核对锁定入口的有效来源及实际模型。approving_origins 是 2 至 5 的整数且符合锁定入口对规范来源的去重结果；另从有计票权的有效最终 APPROVE 按 canonicalOriginKey 去重，至少两家 | 无证明、错模型、同源重复、主持凑票、聚合数虚高、仅一票 |
| 强席与内容 | 原始 strong_objections 非空，每项 index、seat、phase、verdict 齐备且精确为 REVISE。与 votingPolicy=strong 的最终非赞成集合按席位和阶段双向全等。每票至少一个经核实的报告阻塞项，每项恰归一票，无额外阻断 | 空值默认、异常项被忽略、遗漏一席、多余票、普通席冒充、REJECT、BLOCK、混合否决、仅模型结论 |
| 其他异议 | 无未解释的阻断。首发对本轮另有负面终票或普通异议的混合情形保守转人工，之前轮次已登记的普通异议继续进入终审 | 只看第一条强席原因、拿历史普通异议替代本轮内容依据 |

注意 collect 表示允许收集，不能用它替代 collected_only。正式完整轮可能仍带有说明“不能按意见收集采纳”的 opinion_problems，不将其当正文门禁。锁定样本 verdict-critique-revise 的 approving_origins 为 3，而剔除两名非计票主持后只剩两名赞成席。对入口聚合与有效计票两项分别核验，不要求两数相等。以锁定脚本合成运行覆盖同源、重复主持和不同策略，无法复算的协议形态不授权。not_passable_reasons 仅用于排除额外原因，不能从错误字符串推断正例。

### 4.5 提交、回执与通知

**Worker 顺序。** 在正常 r4 已被采纳、最终门禁确实阻断时，先从私有断点冻结待提交结果，再失效 stages_from("r4")、清对应 quorum，保留旧意见、材料和账本。两步都落盘成功后才发送带 r4Attempt 的 fail。不能先发失败进度、写 failed、推送或启动下一轮；此分支直接消费站点回执并结束 run_topic，保留 finally 的回收与令牌撤销。其他异常仍走原路径，尤其不能让通用 except 用残留控制器再次申报。私有写失败不提交自动申请，已开始提交但结果未知时禁止再报普通 fail。

**服务端顺序。** 鉴权仍由 registerWorker 完成。把 fail 的资格读取和写入放进同步 db.tx（BEGIN IMMEDIATE），无事务外先判成功、无事务中发信。明确定义以下优先级。

1. 先核对议题/publicId 与协议外壳。对合法键查已结算行。站点对版本、批次、归档、来源、全部证据及原始业务摘要和消息作确定性序列化后计算 SHA-256。对象键固定排序，数组保留顺序，区分缺失、null 和类型。仅排除可变运输凭证，重试复用原载荷。已提交同键同摘要且原提交代际和租约指纹相符时只返回历史结果，标 replayed=true；不要求已释放的租约仍存在，不把旧 queued 回执当当前状态。同键不同结果、同归档换键、跨批次套用、错凭证返回 409，无新写入。删除后返回 404。维护期可拒绝请求并稍后重试，绝无新迁移。
2. 未命中回执时重读当前 discussing、public_id、resubmits、开始和续做事件、queued_at、topic_execution_leases、冻结快照及闸门。要求代际与令牌同时匹配当前租约和本批绑定，配置摘要一致，未结算且该归档未被其他批次消费。身份冲突、过期或已取消返回 409，维护禁止写返回 503。不得把过期请求转成当前任务的失败。新协议缺可靠身份的非法请求拒绝且记录安全诊断，正常 Worker 在无法建立身份时走原失败协议。
3. 对有效当前提交重算来源、灰度、全部证据和预算。证据字段缺失、旧协议无候选、灰度关闭、已满两次或门禁不满足，均沿原 discussing → failed 路径写现有状态、内部 error 与清洗后的 review-blocked，保留人工重排依据。有效新键同时写 failed 回执和原因，不扣次；旧请求靠原状态迁移防重。技术性失败不伪装成内容类。隔离故障仍按原暂停回收。
4. 合格时直接 discussing → queued。取 now()、当前 queued 最大时间加 1 毫秒、本议题原 queued_at 加 1 毫秒三者最大值，使用现有 UTC ISO 格式，确保即使同毫秒、小 id 或时钟回拨也在提交时队尾。保留 started_at、workdir、冻结配置、历史事件与原任务输入，清 finished_at 和陈旧等待、失败进度，写通用排队状态。登记内部 resume，含 mode=auto、stage=r4、revise=true、queuedAt、parentAttemptId、autoNo、固定原因、必要的安全 review 摘要和空 note。取实际事件 id，写成功行、下一队列时间和序号，按 topic/publicId、代际、令牌条件删除原租约并核对影响行数，写 system 的 topic.auto_requeue 审计。所有写入包括计数和审计一起提交，任一点失败全部回滚。不得调用仅允许 failed/cancelled 的人工接口绕行。
5. 路由用服务返回的“本次首次转入 failed”标志触发原 interruptedMail 和 notifyAdmin，沿用现有验收守卫、偏好和去重。自动入队及任何重放均无中断通知。下一次真正出队沿用 fresh/resumed 的一次恢复通知，重领不发。事务异常返回可重试错误，不发送通知。不新增可靠邮件队列，提交后进程在投递前崩溃仍有原有漏发风险，不能用重放重复投递弥补。

回包保留 ok、status，新键增加 attemptId、replayed、reason，自动成功带 autoNo 和 resumeId。queued 表示此次已交还队列，failed 表示已中断，均不能由 Worker 本地继续。网络超时、5xx 复用已有有限退避和同一键，耗尽即退出本次执行并保留私有记录，回到原轮询。409 停止旧执行等重领，404 终止。事务失败保留 discussing 和旧租约，明确区分“未收到响应”和“未提交”。

### 4.6 断点、暂停与人工接管

- **上报前后重启。** 同一批次先检查私有待提交记录，再恢复普通阶段，避免已失效的 r4 被优先重跑。若已保存可信采纳断点但尚未生成待提交记录，按断点中的原身份复核。若仅完成部分失效，幂等补齐再发。重领同一 discussing 且服务确认原批次、配置、来源和私有材料一致，才可在新有效凭证下提交原业务载荷，旧进程不可自行换证。代际变化暂停写入，维护解除后以新 claim 重新校验，不认可旧代际回调。校验失败转人工，不从工作区重造候选。若已提交并响应丢失，重领可能拿到别的议题或带 next_resume_id 的下一批，只按服务端新任务执行，不给旧结果换键。过期私有记录随确认回执或批次被替代清理，不跨议题、重提代次使用。
- **先修订。** 自动 resume 必须能关联成功行和本地父归档。恢复前确认旧 r4、rev4、final 已失效，撤销旧放行记录，保留 r3 工作稿和旧阻塞项供前修使用。自动续做将“必须走 r4”传入跳轮、进度和最终门禁三处，不走终审退回专有快照逻辑。复用 RESUME_REVISION（resume-r4）、定向补证预算、固定条文、预研输入隔离、正文与证据同步及 32 KiB 实际内联检查。没有完整父记录、有效 rev3 或本次准备时不得直接复核或跳到 final。
- **准备可恢复。** 旧人工标记继续按事件 id 读取。自动标记增加父尝试、续做 id、配置、工作稿及三份 r4 材料摘要。本次首次准备先保存私有可恢复基线，移除旧 resume-r4 成功结果，避免旧 done 被当新稿。前修成功经 check_resume_revision 验证同一路径、实际新稿、材料齐备，再原子发布本次准备记录，之后才能启动 r4。标记前中断从同一基线恢复未提交修改，沿用身份重试。标记后重启校验并复用，不二次叠加改稿。已采纳本次新 r4 的断点优先于重新失效，不能每次重领都清掉它。材料错配或基线丢失时明确中断。程序保证一次采用，不能保证崩溃前的模型调用不重复计费。
- **保留异议。** 调整 run_stage 清理条件，按有自动历史的议题保留已登记的普通异议，包括后续人工重排和技术重跑。失效仅撤销旧通过资格，原始强席意见、引用和修订依据留在私有历史供下一次核对。沿用 update_objections_ledger 的原 ID、原文和摘要冲突保护，不重编、不静默覆盖。仍由最终材料完整交付、FIX 或 REBUTTAL 申报与 Codex 逐项核销。新一轮无阻断后按 rev4、final、独立终审、上传摘要核对和 complete 原路完成。
- **暂停和人工。** 预检额度不足、限流、暂态网络按原 wait、重试、恢复和维护机制，不消耗自动次数。已入队续做发生技术暂停仍用原 resumeId。若原流程已转 failed，需要管理员重排继续未完的同一次前修或复核，人工 resume 记录 mode=manual、原自动身份与新说明；用原自动身份核对准备，只有新增改稿指令才显式按新人工事件重新准备，不能重置预算或复用旧票。已裁决的内容中断按新人工动作处理。取消使本批失效，后到 report、fail、complete 不能复活。只有管理员显式从 cancelled 重排能重新启动，保留预算并重新确认来源，不能自动继承已取消的未提交请求。

**路径反查。** 正常情况下，开始事件 A 绑定租约 L，可信归档 X 在 rev4 前被挡。私有待提交与失效落盘后，站点一次提交 X、序号 1 和续做事件 B 并释放 L。即使响应丢失，L 的同一请求也只能读回 B。下一次出队产生新开始事件 C、租约 M，仍用 B 准备。新归档 Y 通过才进入 rev4，不能用 X 再申请第 2 次。反例为 X 含一项显式 REVISE 和一项缺票值的强席记录。原展示辅助函数可能仍返回两项 REVISE，原始校验必须阻断。此时只见一次 failed 与原通知，无 B、无扣次。若在写自动审计时抛错，则连 B 和删租约也一并回滚，外部仍见 discussing，不得误发中断通知。

### 4.7 后台和数据隔离

详情页显示“自动续修 1/2 · 等待重新领取”“续做前修订”“第四轮追加复核”或“转人工 · 次数已用完”等，分开展示最近入队方式、累计次数、固定原因、队位和当前阶段。按实际状态、关联事件和进度派生，取消、暂停、人工接管、已完成不能仍显示等待自动执行。保留原说明输入、取消、维护与重排操作。人工审计沿用 topic.requeue，自动审计仅含公开议题标识、序号、原因码、事件 id 和安全关联摘要。失败原因按身份核验、来源、证据、预算顺序给出稳定分类，旧任务无记录显示零次并标明人工或未知。

内部事件通过 includeInternal 读取，自动记录不在事件表格原样渲染。前台、邮件、推送、公开进度和日志只用允许的通用文本。带人工说明的续做阶段不可把模型复述的 summary 直接写为公开事件，公开提示改用固定阶段文案。说明只传至原授权后台和本次 Worker 必要阶段，不复制到自动 resume 或报告元数据。保留提示词禁止照录和上线前人工审稿，模型对私有信息的语义转述仍须人工核对。页面使用现有转义、CSP 与 Markdown 白名单。后台写操作沿用会话 CSRF 和 Origin 校验，无新增公开写口。内部接口仅回环、Bearer 恒时校验与失败限流，模型进程不接触站点令牌或私有断点。订阅及议题邮件链接仅由有效 PUBLIC_URL 生成。

## 5. 测试与验收

### 5.1 CI 自动测试项

按 docs/development.md §1 执行 npm test。先跑相关 Node 测试和 Python unittest，再跑全量。用临时 SQLite、假时钟、假代理、假 CLI、假邮件与推送，复用 test/worker-python.test.js 入口。具备锁定检出时再以 DISCUSSION_GROUP_DIR 指向该提交执行兼容测试，不使用真实凭据。合成正例必须经 Worker 构造并由 Node 接受，避免两端各自伪造互不相容的成功载荷。

| 验收组 | 文件与操作 | 断言 |
| --- | --- | --- |
| 1. 正常资格 | discuss/test_discussion_compat.py、discuss/test_worker.py、test/topics.test.js。构造兼容主主持、强质疑席提出有定位的 REVISE、普通核验席与顾问来自两个不同来源并赞成，五席双阶段齐全。覆盖 standard、deep 与允许 collect 的完整互评 | 原始阶段、席位、证明、阻塞项及快照匹配才成功。补测快照缺失时 validation 与 normal 均不得为自动续做重冻配置。分别改动每个独立门禁，即使首条拒绝理由仍相同也不入队 |
| 2. 类型与来源 | test/topics.test.js、discuss/test_final_review.py、discuss/test_strategy_voting.py。表驱动遍历两列原值、历史空值、缺字段、旧协议、r3 跳轮、人工空说明、legacy、previousFinalQueuedAt、review.source、私有记录恢复后才出现 finalReview、再次失败再重排 | 仅可证明的正常 r4 命中。终审退回仍按原全员复审处理，任一来源冲突或缺失均不得自动 |
| 2. 假阳性与技术分流 | discuss/test_worker.py、discuss/test_compat_routes.py、test/topics.test.js。逐个删除票值、插入会被过滤的异常项、重复索引、错阶段、空 blocking、仅补记、伪定位、混合 REVISE 与 REJECT/BLOCK、普通否决、低票、同源、缺证、摘要变化、仅收集、缺席、无互评、未解析、旧字段、异常退出、超限及仅 substantive=true | 两端分别拒绝。即使展示函数产生相同摘要也不能授权。额度暂停与网络恢复不进入候选，隔离故障暂停不采用产物 |
| 3. 状态和通知 | test/worker.test.js、test/topic-admin-notify.test.js、test/topics.test.js。增加真实服务配合假执行器的自动场景，保留原人工场景；同毫秒另有排队议题 | 自动直达队尾，先领其他任务，原租约消失、配置和账本不变、无失败事件及通知。新稿顺序为 resume-r4、r4、rev4、final、独立终审，终审拒绝或摘要变动不得完成。两次成功后第三次中断，管理员和提交人按策略仅通知一次 |
| 4. 幂等与竞争 | test/topics.test.js、test/maintenance-gate.test.js。模拟提交后丢包、同键同值及异值、旧键新批、两连接竞争同键或不同键、令牌被重领替换、闸门换代、取消先后交错、删除再用数字 id；在事件、计次、删租约和 audit 写入处注入异常 | 成功最多一份，原回执只读，冲突 409，维护 503。失败时检查原状态、租约、进度、计数、回执与审计全部回滚，随后同键可提交。取消先提交则零扣次，排队先提交后取消则保留一次且不复活 |
| 4. 断点恢复 | discuss/test_worker.py、test/worker.test.js。在采纳断点后、待提交落盘后、失效一半、响应丢失、前修中、准备标记前后、新复核完成后模拟杀进程。交错额度暂停、人工重排、补充新说明和第二次自动续修 | 同批重领不换尝试，已准备不重复改稿，下一归档和续做 id 均不同。旧 done、丢失材料、同路径改稿不得跳过准备。普通异议 ID 与原文一直可供终审核销，次数只增不减 |
| 5. 混部与可见性 | test/topics.test.js、test/views.test.js、test/maintenance-gate.test.js、test/topic-admin-notify.test.js。旧库重复启动、新旧协议四组合、运行中移出白名单、validation 与 normal 的重领和扫描、邮件链接无 PUBLIC_URL、说明植入唯一哨兵 | 历史为零，旧任务可继续，旧执行器不抢已承诺续做。后台次数、原因、实际队位和审计准确。读者详情、公开事件、邮件、推送、日志和新回执无哨兵、票据或令牌。原鉴权、CSRF、Origin 负例继续通过 |

### 5.2 部署前人工核验项

**无。** 当前 Issue 的“维护者预核验”为无，以上均用合成材料和自动化完成。若后续确有 CI 无法执行的部署前项目，维护者在该段以 Markdown 复选框登记环境、步骤和预期结果，未完成写 `- [ ]`，完成后改为 `- [x]`。不得以人工检查替代普通缺陷修复，也不要求 Builder 在沙盒中提供实机证据。

### 5.3 代码合入后的真实部署验收

涉及执行器的代码 PR 由维护者人工合并。部署验收与部署前预核验分开。维护者在自托管站点、实际 systemd Worker、已校验的冻结模型配置与锁定讨论组环境中操作，只用自有合成议题，不提交真实报告、运行目录、凭据或私有归档。

1. 先保持白名单为空，核对站点与 Worker 版本、心跳、维护代际、锁定提交和配置摘要。原任务能领取，关闭时正常中断可人工重排。
2. 在 normal 模式仅加入一个合成 research 的 publicId，安排另一合成任务等待。以带可核实证据缺口的材料观察真实第四轮。命中合格异议后，后台应出现一次自动队尾重排、无中断信、原租约释放，另一任务先执行。若模型没有产生合格票，记录未覆盖，不改票、不伪造成功。
3. 核对重新领取先修再审，查看异议账本和终审记录是否保持关联；在安全空闲点验证重启与关闭灰度，已承诺续做能收尾，新阻断回人工。核对关闭后次数和审计不变，取消后无自动恢复。仅登记脱敏结果，未观察到关键路径前不扩大灰度。

## 6. 风险与回滚

| 风险 | 处理与人工确认 |
| --- | --- |
| 追加耗时、费用或频繁转人工 | 每次重新排队、共享现有阶段预算，绝不持原租约等下一次执行。观察首个合成议题耗时和额度，是否扩大白名单由维护者决定。不能提高两次上限补偿误拒。 |
| 判定器、证据字段或来源漂移 | 自动准入关闭该次机会，原门禁照常。按锁定样本核对有效归档，不放松到读取工作区摘要。缺证任务交人工。 |
| 数据库写失败、网络分区或本地断点损坏 | 事务回滚，按原身份重试。私有基线无法恢复时停止自动续做，保留历史供管理员核查；不能手改次数、清租约后伪造成功或清空异议。 |
| 版本混部与回退 | 新 Worker 对无协商字段的旧站点只走旧协议。新站点与旧 Worker 仅运行兼容任务。站点新旧实例不同时写同一数据库。旧站点不能理解已承诺任务，不能在自动队列未清时直接接管。 |

**关闭优先。** 清空站点白名单并按现有方式重启，确认新提交不再自动重排。已提交回执仍可读，已排队或执行中的续做由兼容版本完成，紧急停止用原取消或维护闸门。关停不退还次数。回滚前暂停领取，检查所有已协商 discussing、自动 queued、未确认回执及可能人工续做的历史议题；由维护者决定排空、取消或继续保留支持协议的版本。对有未核销账本的历史议题禁止在旧版重排，恢复兼容版本后再处理。

按现有部署和回滚命令操作，升级前保留数据库及调度器私有状态的一致备份。优先退到可识别附表和断点、功能关闭的版本。确需回到完全不识别的代码时，先排空并确认不再续领受影响任务，保留附表和私有记录，旧代码忽略附表。不得单独回退数据库使预算复活。灾难恢复须由维护者核对快照后新增的任务与扣次，无法对齐时保持关闭、人工核账。无自动删表或修改 schema_version 步骤。

## 7. 实施顺序

跨站点服务、执行器和后台，建议分三个可独立合入的 Code PR，各自包含对应测试和文档，目标每份不超过 800–1,000 行。所有变更遵循标准通道，执行器变更人工合并并做真实部署验收。

1. **站点事务与协议。** 接入默认空白名单、附表初始化、协商、来源核对、完整门禁、原子迁移和回执，完成路由通知守卫。以合成请求验证去重、竞争与回滚。旧 Worker 无协商不会启用。
2. **执行器取证与恢复。** 接入可信判定、私有断点、前修基线、历史账本保护、候选上报和暂停恢复。先通过 Python 契约测试与假服务丢包测试，再开启新 Worker 的协商声明。部署白名单仍留空。
3. **后台与联调。** 增加状态、次数、原因及审计展示，补双端执行器、邮件隐私和混部回归，完成灰度及回退操作说明。全量通过、人工合并和真实部署后再按单议题试用。

方案 PR 只交本文。代码阶段以各 PR 合并时主线为准，向下兼容新增功能按 minor 升级，从本基线起首个功能版本预计 v1.88.0，后续按实际变更分别定级。同步 package.json、package-lock.json、README.md、CHANGELOG.md。修改 discuss/worker.py 时提升当前 VERSION 1.21.0 并在 CHANGELOG.md 单列执行器版本、兼容与升级顺序。同步 docs/discussion-worker.md、docs/discussion-execution-sequence.md 和 docs/deployment.md 中实际变化的契约、四轮边界、信任限制、灰度及回退步骤。仅更新有内容改动的 docs/*.md 的版本基线和日期。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- 在上述接口和事务约束内，决定服务内部校验函数签名、SQLite 索引命名、如何取得插入事件 id 和复用现有审计渲染。
- 在同一恢复顺序和私有权限约束下，决定合并到现有断点还是同目录原子文件、准备基线的存储去重、有限退避的局部实现。用故障注入验证恢复语义。
- 用锁定脚本跑合成五席样例，确定字段到内部对象的映射与断言工具，固定双端共用测试向量。发现依赖字段缺失必须回人工，不能在实现中改变授权条件。
- 后台短文案、测试替身及非核心错误措辞由可读性与隐私断言收口。

## 9. 需维护者确认的假设与决策点

- 首发接受较窄覆盖面。仅调度器确有可信判定且可以复核的普通第四轮有资格。纯原生只有可写 verdict、历史来源缺失或本轮混合普通负票时仍需人工。若要扩大纯原生可信派发或跨轮语义追踪，另行立项。
- 灰度由站点按 publicId 管理，关闭只阻止新扣次。历史终审退回沿议题保守排除，人工重排不恢复预算。维护者在启用前确认试点议题和可接受的额外费用。
- 采用同库附表保留成功回执至议题删除。完全回到旧版本之前由维护者确认受影响任务已经排空且不会在旧版续做。
