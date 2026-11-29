# 讨论组复审稳定性与报告类型优化方案

> 版本 v1.45.1 · 更新日期 2026-11-29 · 返回 [README](../README.md)

- **版本** v0.2
- **更新日期** 2026-11-19
- **状态** 待审阅
- **复盘依据** 议题 16《27年银行科技规划务虚材料研讨》的两次 r4 归档
- **核对基线** [AI-SOTA `11694f6`](https://github.com/zxq1002/AI-SOTA/commit/11694f6eb46d5d6dd315caba71bad53668a8243e)、[锁定的 AI-Discussion-Group `be2cbb6`](https://github.com/zxq1002/AI-Discussion-Group/commit/be2cbb6a68fafe7b340a5c59d238a2bde6e42b9e)

## 1. 线上复盘

| 事件 | 已核实的结果 |
| --- | --- |
| 第一次 r4，21:18 中断 | 顾问席 Antigravity CLI 在 5 分钟时返回 `print_timeout` 和不完整输出。其余四席完成独立意见，GLM 核验席提供唯一有效赞成，Codex 质疑席提出 DRA 验收口径异议。本轮只完成意见收集。 |
| 第二次 r4，22:06:43 中断 | 从 `resume-r4` 修订后重新进入 r4。五席独立意见与互评全部交付，Gemini 与 GLM 提供两家有效赞成。质疑席确认 DRA 异议闭环，同时就容器建设准入口径不一致投 `REVISE`，执行器按强席异议阻断。 |
| 第二次 r4 中断后，22:06:53 | 后台记录管理员 PushPlus 请求超时，发生在讨论中断状态落库约 10 秒后。终审尚未启动，14 项历史异议仍待逐项对账。 |

第二次 r4 将实施路线纳入送审后，才发现其中把资产、签名与补丁基线盘点列为容器建设门禁。P0-4 落地段把三项盘点列为准备工作，并要求镜像验签准入方案、例外与回退流程就绪后方可建设。这一差异在续修前已存在。两次 r4 的证据来自同一议题，时刻均为北京时间。[议题 16 后台动态](https://aisota.win/admin/topics/16)

## 2. PushPlus 指数退避与通知状态

沿用站点先落库、再异步通知管理员的路径。`/internal/worker/topics/:id/fail` 和 `/complete` 在业务状态落库后立即返回。议题管理员通知每次触发最多发 **3 次 PushPlus 请求**。首次立即发出，每次请求与读取响应共用 **10 秒**时限。第 2 次在上一次失败后等 **3 秒**，第 3 次在上一次失败后等 **9 秒**。三次都超时时，发送流程约 **42 秒**，另计少量执行开销。[站点通知入口](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/routes/topics.js#L89)

### 发送契约与重试分类

共享客户端 `send()` 在请求受理时返回结构化回执 `{ status: "accepted", serial, attempts }`，其中 `serial` 取响应的 `data.data`。HTTP 成功且业务码为 `200` 即停止发送。如果缺少流水号，`serial` 为 `null`，后台标记「已受理（缺少流水号）」。最终没有确认受理时仍拒绝 Promise，错误带上分类、HTTP 状态、业务码、实际尝试次数与通知结果。分开解析 HTTP 状态和响应体中的业务码，明确拒绝的业务码优先停止。[当前共享客户端](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/lib/pushplus.js#L13) · [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)

| 条件 | 首版处理 |
| --- | --- |
| 请求超时、确认可恢复的连接故障 | 额度内按退避重试 |
| HTTP `429` 或 `5xx`，响应未明确拒绝 | 额度内按退避重试 |
| HTTP 成功且 PushPlus 业务码 `500` | 系统异常，额度内按退避重试 |
| 业务码 `900`、`903`、`905`、`999` | 立即停止，分别记录账号受限、令牌无效、未实名、服务端校验错误 |
| 业务码 `302`、`401`、`403`、`600`、`805`、`888` | 立即停止，记录登录、授权、数据或账户问题 |
| HTTP 成功但业务码未知或响应无法判读，其他 HTTP 拒绝 | 停止并记录错误。缺少可判读回执时标记送达未知 |

PushPlus 官方要求收到业务码 `900` 后停止继续请求。首版对业务码采用重试白名单，只有已明确可短时重试的 `500` 进入重试。已经超时且始终没有确认受理的请求可能实际已被上游接收，重试可能产生重复提醒。[PushPlus 返回码说明](https://api.pushplus.plus/doc-3034446) · [PushPlus 接口限制](https://www.pushplus.plus/doc/help/limit.html)

### 调用范围与后台记录

- 议题管理员通知显式启用三次请求策略。简报待审通知共用客户端，沿用单次发送和既有事件行为。生产退避等待用不阻止 Node 退出的定时器，测试注入等待函数，直接断言 3 秒、9 秒参数。[简报通知调用](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/lib/briefing-notify.js#L57)
- PushPlus 内部动态按每次通知触发记录一条最终结果，显示渠道、尝试次数与流水号（如有）。首版状态为「已受理」「送达未知」「发送失败」。如果已有超时请求且最终未获确认，保留「请求超时，送达未知」。流水号只供查证，首版不轮询、不接投递回调。后台分别展示讨论中断原因和通知结果，复用现有内部动态存储。
- 邮件继续使用独立开关，同时勾选时两个渠道独立发送。邮件照常记录失败，首版新增成功动态只覆盖 PushPlus。回归核对 `topics.events(..., { includeInternal: true })` 的通知断言及前台事件可见性。

## 3. 顾问席超时和单席重试

顾问席外层 Council 席位预算已是 **900 秒**，先触发的是 Antigravity CLI 默认的 **5 分钟**内层期限。同一模型在前三轮和第二次 r4 均正常交付。第一次 r4 的这条错误由 CLI 标记为 `retryable:false`。当时补齐顾问席的赞成最多只可能让本轮进入互评，最终能否通过仍取决于质疑席的正式表决。[线上议题记录](https://aisota.win/admin/topics/16) · [Antigravity CLI 适配器](https://github.com/nyldn/claude-octopus/blob/08ea53eef884cc62551ad47f81bcf634badd2895/scripts/helpers/agy-exec.sh#L23) · [Council 席位预算](https://github.com/zxq1002/AI-Discussion-Group/blob/62d80416be47cc45ee68dfa3ed5f34963b49e31f/.claude/settings.json#L7)

首版先收紧顾问席交付提示，要求给出判断、关键依据和实质分歧。以同一送审材料隔离对比 **5 分钟与 7 分钟**内层期限，外层仍用 900 秒。通过正式 Council 入口核验实际的 `agy --print-timeout`，记录完成率、耗时、错误类型和产物完整性。

锁定的 claude-octopus v11.23.0 已允许在顾问席隔离环境中透传 `OCTOPUS_AGY_PRINT_TIMEOUT`，`agy-exec.sh` 读取后传给 `--print-timeout`。目前断点在 `council-env.sh` 的项目参数白名单。隔离试验通过讨论组受信任项目设置声明该值，并在入口校验、导出。入口缺省使用 5 分钟，有效值须为正且小于外层席位期限，输出标准秒格式（如 `420s`）。现有 `agy-exec.sh` 文件哈希、插件固定提交与 `OCTOPUS_AGY_EFFORT` 补丁锚点可继续使用。若讨论组项目脚本或设置入库改动，按两仓联动交付。[项目参数加载](https://github.com/zxq1002/AI-Discussion-Group/blob/be2cbb6a68fafe7b340a5c59d238a2bde6e42b9e/scripts/lib/council-env.sh#L61) · [隔离环境参数传递](https://github.com/nyldn/claude-octopus/blob/08ea53eef884cc62551ad47f81bcf634badd2895/scripts/lib/provider-routing.sh#L310) · [上游参数读取](https://github.com/nyldn/claude-octopus/blob/08ea53eef884cc62551ad47f81bcf634badd2895/scripts/helpers/agy-exec.sh#L23) · [锁定插件适配](https://github.com/zxq1002/AI-Discussion-Group/blob/be2cbb6a68fafe7b340a5c59d238a2bde6e42b9e/scripts/lib/council-plugin.py#L251)

同类故障复发并确认可恢复时，再评估**同轮单席最多重试一次**，条件同时满足以下各项：

1. 本阶段没有该席的有效产物。由调度侧识别有结构化证据的瞬时断连，并可在隔离验证恢复收益后将 `print_timeout` 列入顾问席白名单。是否重试以本站错误分类为准，CLI 自报的 `retryable` 仅作为诊断。有效 `REVISE` 直接保留，额度耗尽沿用等待规则，鉴权、参数、配置错误及未知类别直接记录原原因。
2. 补齐该席仍可能改变本阶段结果，且串行调度的剩余预算充足。进入重试前，要求整轮剩余时间至少覆盖本次重试的席位上限、进程清理和后续必需阶段的最低预留。继承 `OCTOPUS_COUNCIL_MAX_PARALLEL=1`、`OCTOPUS_COUNCIL_DEADLINE_SECS=6900`，按尚未完成的阶段动态计算预留。例如独立意见阶段缺一家赞成时，顾问席补交可影响能否进入互评，质疑席此时的独立意见仍可能在互评中更新。
3. 沿用原席位、模型与冻结材料。重试在现有串行调度内执行，正式结果仅采纳一份通过完整性和票源校验的产物。

## 4. 报告类型与差异化审稿

| 机器值 | 报告类型 | 正文重点 | 足以阻断的典型问题 |
| --- | --- | --- | --- |
| `strategy` | 务虚研讨／方向研判 | 推荐方向、排序理由、关键假设、适用边界与下一步验证 | 关键事实缺证，方向或排序自相矛盾，前提变化足以改变推荐 |
| `research` | 技术调研／选型（默认） | 对比口径、来源和版本、适用条件与验证边界 | 核心比较失真，选型缺少证据，遗漏会改变判断的重要限制 |
| `implementation` | 实施方案／技术问题 | 依赖、责任、实施步骤、验收与回退 | 关键步骤无法执行，验收缺失，建设准入或回退条件冲突 |

务虚研讨可将具体版本号、测试矩阵、接口字段和审批细节交由后续方案验证，并在研究档案中保留意见。正文保留足以影响优先级、建设时机和结论的条件。比如议题 16 可以将实际 Kubernetes 版本和驱动适配结果列为待核事项，同时统一调度建设和评级所用的验证门槛。正文出现相互矛盾的容器建设准入条件时，仍属实质异议。

### 四个入口与冻结

| 入口 | 字段处理 |
| --- | --- |
| 用户提交议题 | 选择报告类型，留空默认 `research` |
| 被拒后修改重提 `POST /topics/:pid/resubmit` | 预填原选择，可修改。表单未传或留空时保留原值。仅修改报告类型也计为有效改动 |
| 管理员审批 | 审批页显示提交值，可修正，未传或留空时保留原值。审批入队后冻结 |
| 管理员对报告发起再审议 `POST /admin/reports/:id/review` | 通过站内报告关联取得原议题类型并预选，无关联或原值缺失时默认 `research`。管理员可覆盖，保存到本次审议任务并随入队冻结 |

新增 `topics.report_type`，请求和派发契约使用 `reportType`。该字段独立于 `kind` 和 `reportBodyMaxWords`。迁移在当前 v24 后新增 **v25**，以可空列和三值约束保留旧行。旧任务的 `NULL`、旧领取响应缺字段均沿用原规约，页面显示默认尺度。Node 校验提交和审批输入，worker 校验领取数据，两端拒绝任何不在白名单内的显式值。复用正文上限的入队冻结方式，通过 `/internal/worker/claim` 的 `brief(t)` 透传，重新排队继续使用存储值。[现有议题入口与派发](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/routes/topics.js) · [原议题关联查询](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/services/topics.js#L863)

前台议题详情和后台议题页展示类型。由执行器复用同一份简短规范，覆盖 `build_prompt()` 的宿主全阶段提示和各席送审任务书，并通过 `review_request()` 写入 Codex 终审的 `request.md`。送给席位的任务书只保留类型和本轮判定要点，计入现有 **32 KiB** 派发预算。

现行迁移器会拒绝高于代码支持的库版本。迁移完成后，应用回退应使用兼容 v25 的版本；需要恢复 v24 时，须连同迁移前备份回退并核对升级后的写入，避免仅回退代码导致启动失败。[数据库迁移与版本检查](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/src/db.js#L427)

首版沿用现有轮次、席位、真实票源校验、至少两家有效赞成、强席异议阻断、必需席位完整交付，以及 Codex 终审完整读取和逐项对账。历史异议、证据边界和有实质影响的少数意见应继续保留。[现有复审提示词](https://github.com/zxq1002/AI-SOTA/blob/124cb06b21be03875a9d1f672cf808e8ddd5a194/discuss/worker.py#L3733)

## 5. 常规修订与续做的跨章节核对

修改建设、准入、评级或降级条件时，一次查看摘要、落地段、实施路线、评级表和降级规则中的相关表述。核对要求同步写入常规修订 `STAGE_PROMPTS["revise"]`（`rev2`、`rev3`、`rev4`）和 `resume-r4`，从首次相关修订开始执行。

在 `r{n}-brief.md` 放一张精简的跨章节口径对照表，仅列相关位置、真实路径与行号及规则要点。`r{n}-body.md` 优先保留能直接验证争议的完整段落，重复说明压缩为定位与摘要。送审沿用 **32 KiB** 预算和节选定位规则，决定放行的条件与关键异议证据必须可回查。

议题 16 的验收样例同时覆盖两条工作流。调度盘点与适配验证可以先行，建设和评级转正按相同的两项门槛判断。容器盘点属于准备，镜像验签准入方案、例外与回退流程就绪才触发建设。通过现有续做修订提示和复审任务书完成检查，沿用现有模型调用与轮次。[现有续做前修订流程](https://github.com/zxq1002/AI-SOTA/blob/124cb06b21be03875a9d1f672cf808e8ddd5a194/discuss/worker.py#L4032)

## 6. 实施顺序与验收

| 顺序 | 工作与范围 | 验收条件 |
| --- | --- | --- |
| 1 | AI-SOTA 议题通知退避、回执和状态 | 模拟超时后受理、连续三次超时、HTTP `429`/`5xx`、HTTP `200` 携带业务码 `500`、`900`、`903`、`905`、`999` 或未知业务码，以及受理但缺流水号。核对 3 秒、9 秒退避、最多三次、受理即停、终态内部动态与定时器退出行为。断言 `/fail`、`/complete` 在发送仍挂起时已完成落库并返回。简报只有一次请求，邮件按独立开关发送。 |
| 2 | AI-SOTA 常规修订、续做提示与复审任务书 | 以议题 16 两次归档对照，DRA 条件覆盖三处，容器差异能从两处正文查实。常规修订和续做均生成有定位的对照表，关键原文入送审包。长稿在 32 KiB 内仍可核对关键条件，历史异议及证据边界可追溯。 |
| 3 | AI-Discussion-Group 顾问席参数透传与隔离对照 | 通过正式入口和实际 CLI 参数验证 5 分钟默认值、7 分钟候选值、非法参数与外层边界，比较同一材料的完整交付与耗时。讨论组脚本或设置变更后，同步更新 AI-SOTA 的 `discuss/discussion-group.lock`、重新生成 `discuss/fixtures/discussion-group/` 契约样本，执行 `npm run check:pre-merge` 并通过自检 1。若后续实施单席重试，补测白名单、最多一次、串行预算预留、额度等待及有效 `REVISE` 保留。 |
| 4 | AI-SOTA 报告类型及数据库迁移 | 覆盖新提交、被拒重提、审批、报告再审议、领取冻结、重排和 v24 旧数据。两端拒绝非法类型，前后台和各审阅阶段一致展示或使用所选类型。同稿对照务虚与实施稿，关键冲突仍阻断，两家有效赞成与终审逐项对账通过回归。验证迁移与回退边界。 |

通知重试与送审核对可先独立交付。顾问席的 7 分钟参数是验收候选值，生产采用以隔离对比结果为依据。报告类型交付时，站点和执行器按各自的 `x.y.z` 规则升级 minor 位并将 patch 归零，同步 `package.json`、`package-lock.json`、执行器 `VERSION`、README、`docs/` 版本头与 `CHANGELOG.md`，更新受影响的文档内容并记录 v25 迁移和回退边界。具体版本号以合并时基线为准。[项目版本规范](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/README.md#L176) · [合并前自检](https://github.com/zxq1002/AI-SOTA/blob/11694f6eb46d5d6dd315caba71bad53668a8243e/scripts/check-pre-merge.mjs#L4)

## 7. 更新历史

| 版本 | 日期 | 概要 |
| --- | --- | --- |
| v0.1 | 2026-11-19 | 整理议题 16 两次 r4 复盘、PushPlus 3 秒和 9 秒退避、顾问席超时验证、报告类型及续做送审范围检查。 |
| v0.2 | 2026-11-19 | 明确 PushPlus 回执、业务码和共享影响面，核实顾问席参数透传路径与重试预算，补齐报告类型四个入口、迁移和回退要求，将跨章节核对前移至常规修订并补齐验收。 |
