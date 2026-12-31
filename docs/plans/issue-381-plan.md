# Issue #381 方案设计：修复讨论组终审与复审中断的可观测性及续修恢复状态机

> 版本 v1.94.3 · 更新日期 2026-12-31 · 状态：待实施
>
> Relates to #381

---

## 1. 问题与目标

### 1.1 现状与痛点

生产议题 #25（报告再次审议）经历了两次典型中断：首次为 Codex 独立终审判定 `REVISE` 且要求全员复审（`requires_council=true`）；管理员附带续做说明重排后，`resume-r4` 按终审意见修订并补齐了关键证据，但随后的第 4 轮复审（`runs/r4-3`）仅完成意见收集（`collected_only=true`、`approving_origins=1`），质疑席投 `REVISE` 并提出 5 项强席阻塞、核验席提出 4 项普通异议，最终在 r4 复审硬上限处再次中断。

本次中断暴露出两类与议题内容无关的确定性系统缺陷：

1. **中断信息展示不完整、字段不兼容且失败阶段错位**：
   - `discuss/worker.py` 的 `review_failure_details()` 仅读取旧版阻塞项字段 `item.get("issue")`，无法解析当前结构化阻塞项（`proposition`、`quote`、`location`、`scope` 等），导致 `review-blocked` 事件中的 `issues` 为空数组，后台首屏无法呈现 5 项具体阻塞要点。
   - `FinalCouncilRequired` 仅携带 `seq`，`run_topic()` 捕获后只写入单条泛化提示（`按终审第 N 次反馈修订后全员复审`），丢失终审表决（`verdict`）、核心原因（`reasons`）、驳回的第三方核验异议短 ID（`rejected_ids`）与展示副本路径（`sota/final-review/<seq>/review.md`）；同时 `src/views/admin-topics.js` 对 `source === 'final-review'` 仍无条件渲染“上次有效赞成 未记录。强席异议 无”，容易造成误判。
   - `run_topic()` 在 `rev4`/`final` 入口门禁检测到最近一轮复审（`last`，即 `r4` 或 `r3`）阻断时，错误地将循环变量 `key`（`rev4` 或 `final`）而非 `last` 传入错误事件和 `progress(..., failed=...)`，导致未执行的 `rev4` 被标为 `failed`、实际失败的 `r4` 显示为 `pending`；同时，`r4Attempt` 自动续修候选路径（`discuss/worker.py` 提交后直接返回、`src/services/topics.js` `fail()` 在预算耗尽等 `assessment.ok === false` 场景落为 `failed`）未同步更新 `topics.progress` 且未给 `error` 事件标明 `stage='r4'`，导致后台仍可能将实际阻断的 `r4` 显示为“已完成”。
2. **终审全员复审后的续修恢复状态机存在旧终审回落与无效空转风险**：
   - `final-council` 私有待办在首次全员复审后长期保留至议题完成；站点 `finalReviewHistory()` 会永久在后续重排中附带 `source=final-review` 与历史 `previousFinalQueuedAt`。若仅删除 `final-council` 文件，`load_final_council()` 会按 `previousFinalQueuedAt` 复活旧 `final-review/1`（或因 `from_final` 校验失败中断）；若未显式切换状态，全员复审后的 r4 再次阻塞并重排时，难以保证续修输入切换到最新 `sota/stages/r4.json`、`review-r4/verdict.json` 与 `runs/r4-N` 席位原文，且在 `rev3` 原本可跳轮（`need_next_round=false`）的场景下还必须防止回退跳过 `r4`/`rev4`。
   - `RESUME_REVISION`（`resume-r4`）提示词尚未显式要求逐项读取最新 `sota/stages/r4.json` 的结构化 `blocking` 字段，也未强调管理员续做说明不能替代权威阻塞产物；且缺少对工作稿与送审材料三元组的组合摘要变更保护，若 `resume-r4` 未作任何实质改动仍继续派发 r4，将造成无效空转。

### 1.2 可量化成功标准

- `review_failure_details()` 对旧 `issue` 结构与当前 `proposition` 结构均能稳定提取最多 5 条、单条不超过 240 字符的可读阻塞摘要；议题 #25 形态的 5 项强席阻塞在后台首屏完整可见。
- 终审 `REVISE + rejected_ids + requires_council=true` 触发中断（含同队列重启重放）时，在不扩展 `reviewBlockedEvent()` 协议字段的前提下，`reviewFailure.issues` 输出 3–5 条结构化终审摘要；后台首屏隐藏 `source === 'final-review'` 下无意义的赞成/强席行，同时完整兼容历史事件。
- r4（或 r3）在复审通过门禁处阻断时，非 `r4Attempt` 与 `r4Attempt` 失败（含重放）两条路径均准确保留 `last=failed`（`r4=failed` 或 `r3=failed`）、`rev4=pending` 及 `stage=last` 错误事件，不将未执行的 `rev4` 或 `final` 标为 `failed`；自动重排成功路径仍沿用既有进度重置、预算与幂等语义。
- 全员复审完成该轮 r4 后，`final-council` 私有状态显式标记已消费而不删文件；消费后的同队列重启可凭 `consumedQueuedAt` 核验放行并从既有有效阶段或门禁继续（不误触 `from_final`、不重注旧 `finalReview`），同时以已消费 `seq` 为恢复下界允许恢复严格更新（`seq > N`）的新终审待办；在非 `r4Attempt` 复审门禁阻断失效落盘前，私有持久化按议题与队列身份绑定、且冻结终态追踪附带字段（`terminalExtra`，至少含 `r4CycleResult` 与 `strongBlockersSync`）的可重放阻断记录；若在失效落盘后、`/fail` 上报成功前退出，或旧执行器因维护代际过期/租约不匹配收到 `409`（仅停止旧执行并保留私有阻断记录，不删除），同队列使用新凭证重领均优先幂等补齐失效并复用冻结载荷重报最新 `r4`/`r3` 失败与阻塞摘要（不回落旧终审、不直接重派 `r4`），确保随后人工重排仍进入最新 `r4` 续修与组合摘要保护；真正缺失可信恢复依据时仍拒绝。后续 r4 再次阻塞并二次重排时，`resume-r4` 确定性切换到最新 r4 阻塞产物且不复活旧 `final-review/N`，同时保持不跳轮与 `recovered_r4` 快照不变量。
- `resume-r4` 完成后校验 `(report_file, sota/r4-body.md, sota/r4-evidence.md)` 组合摘要：仅三者全部未变化时拦截并中断提示“送审材料未变化，不能重复复审”；仅补证更新 `sota/r4-evidence.md` 或仅修改送审正文时正常放行。
- 现有 `source=final-review`、`previousFinalQueuedAt`、自动 r4 排除、可信派发、重排、取消与维护行为全部回归通过；`npm test`、Python 单元测试与 `npm run check:pre-merge` 全绿。

---

## 2. 范围与非目标

### 2.1 本次范围

1. **中断/阻塞可观测性统一（复用既有 `reviewFailure.issues` 通道）**：
   - 升级 `discuss/worker.py` 的 `review_failure_details()` 兼容新旧阻塞结构。
   - 扩展 `FinalCouncilRequired` 及 `save_final_council()`/`load_final_council()` 的私有元数据，在 `run_topic()` 捕获时格式化 3–5 条终审摘要写入 `reviewFailure.issues`。
   - 调整 `src/views/admin-topics.js` 仅对 `source === 'final-review'` 隐藏无意义的“上次有效赞成 / 强席异议”行。
   - 修正 `run_topic()` 复审门禁阻断时的 `stage` 与 `progress(..., failed=...)` 指向实际失败轮次 `last`；同时在 `src/services/topics.js` `fail()` 的 `r4Attempt` 评估失败（`assessment.ok === false`）落为 `failed` 时，同步更新失败进度（`r4=failed`、`rev4=pending`）并给 `error` 事件补齐 `stage='r4'`，不扩展 `reviewBlockedEvent()` 协议字段，不改动自动重排成功路径。
2. **终审全员复审后的续修恢复状态机与空转保护**：
   - 为私有 `final-council` 增加显式一次性消费状态（未消费 / 已消费），分离“待消费的终审全员复审反馈”与“本议题须强制经过 r4 并保留 `recovered_r4` 差异”两个不变量；支持以 `consumedQueuedAt` 核验已消费同队列重放，并以已消费 `seq` 为恢复下界允许核验恢复严格更新的新终审记录（禁止恢复 `seq <= consumed_seq`）；并在非 `r4Attempt` 复审门禁阻断失效前按议题与队列身份私有持久化可重放阻断结果，匹配重领优先补齐失效并重报最新 `r4`/`r3` 失败，防止失效落盘后、`/fail` 成功前退出的同队列重领丢失最新阻塞摘要。
   - 明确区分 `resume-r4` 在“首次终审全员复审”与“全员复审后 r4 再次阻塞”两种输入模式，并强化 `RESUME_REVISION` 提示词对最新 `sota/stages/r4.json`、`review-r4/verdict.json` 与 `runs/r4-N` 席位原文的读取与 `r4-brief.md` 逐项记录要求。
   - 新增 `(report_file, sota/r4-body.md, sota/r4-evidence.md)` 组合摘要变更保护，拦截三者全未变化的重复复审。
3. **测试、文档与版本同步（代码实施阶段落地）**：
   - 补充 `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/topics.test.js` 回归测试。
   - 同步更新 `docs/discussion-worker.md`、`discuss/worker.py` `VERSION`（`1.26.1` -> `1.26.2`）及项目 patch 版本（`v1.94.3` -> `v1.94.4`，同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）。

### 2.2 非目标与范围红线

- **不修改 `src/services/topics.js` 中 `reviewBlockedEvent()` 的事件 schema 与清洗逻辑**（保持最多 5 条 `issues`、单条 240 字截断及 `stage`/`source`/`substantive` 既有契约），也不改动 `r4Attempt` 自动重排成功路径的进度重置、预算扣除与幂等重放（`businessPayload`/`resultDigest`）语义。
- **不修改数据库 schema 或新增迁移脚本**。
- **不改变 r2–r4 的法定人数、强席阻塞、异议对账、终审门槛及 `final-review` 的 `requires_council` 语义**。
- **不改变站点对 `previousFinalQueuedAt`、`source=final-review`、人工重排、自动 r4 排除（`autoR4.canSubmit=false`）、可信派发与归档校验的安全语义**。
- **不引入复杂语义解析器、自动重试或自动放行机制**；不改造无关存量主链路、部署/回滚脚本或 CI 控制面（`.github/`、`scripts/ci/`）。

---

## 3. 现状与约束

### 3.1 现有模块与数据流

```text
discuss/worker.py (run_final / run_topic / prepare_r4_resume / review_failure_details)
  ──POST /internal/worker/topics/:id/fail (reviewFailure)──► src/routes/topics.js
  ──topicsService.fail() / reviewBlockedEvent()────────────► SQLite topic_events (review-blocked)
  ──admin GET /admin/topics/:id → lastInterruption()───────► src/views/admin-topics.js
  ──admin POST /admin/topics/:id/requeue → requeue()───────► topic_events (resume, 含 previousFinalQueuedAt)
  ──POST /internal/worker/claim → resumeGuidance───────────► discuss/worker.py (load_final_council / prepare_r4_resume)
```

- **协议上限约束**：`src/services/topics.js` 的 `reviewBlockedEvent()` 仅保留白名单字段（`stage`、`source`、`approvingOrigins`、`strongObjections`、`substantive`、`issues`），其中 `issues` 强制过滤为字符串数组、最多 5 条、每条截取前 240 字符。执行器侧所有摘要必须预先对齐此上限，确保展示不被截断丢失关键信息（如 `review.md` 路径）。
- **站点永久历史标记约束**：`src/services/topics.js` 的 `finalReviewHistory()` 扫描整个 `topic_events`；一旦议题经历过终审全员复审，后续任何人工重排都会在顶层 `resume` 事件携带 `source='final-review'` 和 `previousFinalQueuedAt`，并据此禁止自动 r4（`autoR4.canSubmit=false`）。而 `resumeGuidance.review` 始终来自最近一次 `review-blocked` 事件——在全员复审后 `r4` 再次阻塞的场景下，`resumeGuidance.review.source` 为空（非 `'final-review'`），这与顶层历史审计字段天然区分。
- **跳轮与终审差异不变量约束**：若议题在第 3 轮修订（`rev3.json`）曾记录 `need_next_round=false` 且 `quorum["r3"]=true`，原流程跳过 `r4`/`rev4` 直达终审；终审要求全员复审后，必须持续保持 `force_r4=True` 直到议题最终完成，否则在消费 `final-council` 后 `skipped_stages()` 会重新跳过 `r4`/`rev4`（导致 `r4` 后的 `rev4` 或二次重排的 `r4` 被跳过！），同时 `review_materials()` 依赖 `r4` 私有快照构造 `recovered_r4` 差异。
- **安全与隔离边界**：
  - 私有状态（`final-council`、组合摘要基线、非候选复审门禁待重放阻断记录、`final-review` 原始派生结果、`r4` 报告快照）严格落盘于调度器私有 `STATE_DIR`（模型用户不可写），原子写入（`_write_private_json_atomic`），并按 `_topic_key(topic)` 隔离重提批次（`resubmits`）。
  - 讨论目录内的 `sota/stages/r4.json`、`r4-body.md`、`r4-evidence.md` 等属模型可写数据，必须经 `safe_read()` / `split_rel()` 防路径穿越读取，绝不绕过既有锁条文校验（`check_locked_clauses`）与预研制品隔离（`reject_pre_research_artifact`）。
  - 站点视图仍通过受转义的 `html` 模板字面量渲染，遵守 CSP 规则（无内联脚本）。
- **讨论组锁定契约**：`discuss/discussion-group.lock` 保持锁定提交 `8f8ce3531fdc26f89f8173c573e77023c127f4aa`，本次无需修改讨论组上游脚本契约。

---

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径 | 状态 | 关键函数 / 符号 / 路由 | 对应测试文件 |
| --- | --- | --- | --- |
| `discuss/worker.py` | 已有（拟修改） | `VERSION`、`review_failure_details`、`FinalCouncilRequired`、`build_prompt`、`run_final`、`review_materials`、`check_resume_revision`、`save_final_council`、`load_final_council`、`prepare_r4_resume`、`run_topic`、`progress`、非候选门禁阻断私有重放辅助方法（拟新增） | `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| `src/views/admin-topics.js` | 已有（拟修改） | `topicAdminPage`（中断原因与续做上下文渲染段） | `test/topics.test.js` |
| `src/services/topics.js` | 已有（拟修改：仅补齐 `fail()` 在 `r4Attempt` 失败路径的进度与错误阶段标记；不改 `reviewBlockedEvent()` 协议与预算/重排语义） | `fail`、`clearedAutoProgress`、`failedR4Progress`（拟新增辅助函数）、`lastInterruption`、`finalReviewHistory`、`classifyBatchSource`、`requeue`、`reviewBlockedEvent` | `test/topics.test.js` |
| `src/routes/topics.js` | 已有（只读核对，不改路由） | `GET /admin/topics/:id`、`POST /admin/topics/:id/requeue`、`POST /internal/worker/topics/:id/fail` | `test/topics.test.js`、`test/worker.test.js` |
| `discuss/test_worker.py` | 已有（拟增补测试） | `review_failure_details` 新旧格式测试、`progress_snapshot`/门禁失败阶段测试、`resume-r4` 组合摘要保护测试、`RESUME_REVISION` 提示词测试 | 同左（Python unittest） |
| `discuss/test_final_review.py` | 已有（拟增补测试） | `FinalCouncilRequired` 摘要测试、终审全员复审→r4再阻塞→二次重排不回落旧终审回归测试、`r4` 采纳后/门禁上报前/进入 `rev4` 后的同队列重领回归、非候选门禁失效已落盘且 `quorum` 已清除但 `/fail` 尚未成功时的 `T1` 同队列重领（含 `/fail` 5xx 保留与成功/`404` 清理、`T1` 因旧代际或租约返回 `409` 时停止旧执行并保留私有阻断记录→同队列 `T1` 使用新凭证重领补报含一致冻结 `r4CycleResult` 终态附带字段、跨队列不匹配清理、不回落旧终审、不直接派发 `r4`）及随后人工重排（`T2`）仍进入最新 `r4` 续修与组合摘要保护回归、缺失或不匹配 `consumedQueuedAt` 拒绝负例、无待重放阻断记录且缺失有效 `r4` 恢复依据时的拒绝负例、旧消费记录（`N`）与新终审（`N+1`）已落盘但待办未覆盖的重启恢复回归、存量升级兼容测试 | 同左（Python unittest） |
| `test/topics.test.js` | 已有（拟增补测试） | 后台 `source=final-review` 隐藏无意义赞成/强席行并展示终审 `issues`、`r4` 5 项阻塞展示、旧载荷兼容、`autoR4.canSubmit=false` 回归、`r4Attempt` 预算耗尽失败（含重放）进度为 `r4=failed, rev4=pending` 与错误事件 `stage='r4'` 断言、自动重排成功进度重置与无错误事件断言 | 同左（Node test） |
| `docs/discussion-worker.md` | 已有（代码阶段同步） | 终审全员复审生命周期、中断摘要协议、`resume-r4` 组合摘要变更保护说明 | `npm run check:pre-merge` |
| `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 已有（代码阶段同步） | 项目 patch 版本 `v1.94.4` 与 worker `1.26.2` 变更记录 | `npm run check:pre-merge` |

### 4.2 阻塞摘要兼容提取：`review_failure_details()`

- **输入与触发边界**：保持函数签名 `review_failure_details(stage, verdict, result=None)`、返回结构键集合与 `substantive` 判定公式完全不变。仅当 `strong` 非空且 `result.blocking` 为列表时提取最多 5 条可读阻塞摘要，避免非强席交付失败场景泄漏陈旧列表。
- **新旧字段兼容优先级**：对每个字典元素按确定性顺序提取主摘要（折叠连续空白/换行为单空格并去首尾空白）：
  1. `issue`（非空字符串）——完整保留旧结构及 `missing_strong_objections()` 补记项的既有输出格式；
  2. `proposition`（非空字符串）——兼容当前 r4 结构化阻塞项；
  3. `requirementSummary` / `requirement_summary`（非空字符串）——兼容规范化需求摘要字段；
  4. `quote`（非空字符串）——仅当前三者均缺失时兜底。
- **定位与精简引文补充**：
  - 位置信息优先取非空字符串 `location`；若 `location` 缺失但存在有效 `materialRole`/`material_role` 与正整数 `startLine`/`start_line`（及可选 `endLine`/`end_line`），合成紧凑定位（如 `r4-body:12-18`）。
  - 若主摘要来自 `proposition` 且剩余预算充足，可附加紧凑定位（优先）或精简 `quote` 片段；单条总长严格不超过 240 字符（与站点 `reviewBlockedEvent()` 的 240 字符截断对齐），空白项跳过，最终按原顺序截取前 5 条。

### 4.3 终审全员复审结构化摘要：`FinalCouncilRequired` 与 `run_topic()`

- **异常扩展（向下兼容）**：`FinalCouncilRequired(seq, *, verdict=None, reasons=None, rejected_ids=None, review_file=None)` 保留 `seq` 位置参数及默认错误消息，新增可选关键字属性 `verdict`、`reasons`、`rejected_ids`、`review_file`。
- **私有元数据持久化**：`save_final_council(review, final, queued_at)` 在写入 `STATE_DIR/final-council/<identity>.json` 时一并保存轻量字段 `verdict`、`reasons`（截断清理后的字符串列表）、`rejectedIds`（从 `review["objection_verdicts"]` 中筛选 `REJECT` 项的完整或短 ID 列表）与 `reviewFile`（`f"{review['display']}/review.md"`）。
- **两处抛出点统一携带完整字段**：
  1. `run_final()` 检测到 `review["requires_council"] == "true"` 时直接从 `review` 构造 `FinalCouncilRequired(...)`；
  2. `run_topic()` 在同队列重启重放（`t.get("queuedAt") == active_final_council["queuedAt"]`）时，优先读取 `final-council` 私有记录的元数据；若命中升级前落盘的旧版记录（缺上述字段），尝试从私有 `STATE_DIR/final-review/<wd.name>/<seq>.json` 补全，补全失败则优雅降级为默认文案，绝不因缺字段抛出次生异常。
- **`run_topic()` 格式化写入既有 `reviewFailure.issues`**：
  - 保持不变量 `{"stage": "r4", "source": "final-review", "substantive": True, "issues": [...]}`。
  - 将终审上下文格式化为 3–5 条、单条不超过 240 字符的结构化可读摘要：
    1. 终审表决与核心原因（如 `终审表决 REVISE：<核心原因摘要>`；原因过多时按语义拆条或截断）；
    2. 驳回的第三方核验异议短 ID 列表（仅当 `rejected_ids` 非空时输出，取 12 位短 ID 与账本展示一致，数量较多时展示前若干项并标明总数）；
    3. 终审意见展示副本路径（如 `终审意见展示副本：sota/final-review/<seq>/review.md`）；
    4. 处置指引摘要（`按终审第 <seq> 次反馈修订后全员复审`），确保即便无 `rejected_ids` 也稳定达到 3 条且保留既有可读语义。

### 4.4 后台视图条件隐藏：`src/views/admin-topics.js`

- 在 `topicAdminPage()` 的上次中断信息区域，将渲染“上次有效赞成 … 强席异议 …”的 `<p>` 段落加上明确前置条件：`interruption && interruption.review?.source !== 'final-review'`。
- `interruption?.reason`、`interruption?.review?.issues`（`<ul><li>...</li></ul>`）与后续提示文案保持原样：
  - `source === 'final-review'`：不再显示无意义的“上次有效赞成 未记录。强席异议 无”，直接通过现有 `issues` 列表展示终审表决、驳回异议与 `review.md` 路径，并保留“终审要求全员复审。重新排队后将先按终审反馈修订，再从第 4 轮复核。”提示。
  - `r4` 阻断事件（`source` 为空）：照常展示有效赞成家数、强席异议及最多 5 项阻塞摘要。
  - 旧事件（`interruption.review == null` 或旧版 1 条 `issues` 的 `final-review` 事件）：零迁移兼容，既有测试断言不受破坏。

### 4.5 修正复审门禁中断的失败阶段标记：`run_topic()` 与 `topics.fail()`

- **非 `r4Attempt` 路径（`discuss/worker.py` `run_topic()`）**：
  - 在 `rev4`/`final` 门禁检查分支中，当 `blocked` 为真且不走 `r4Attempt` 候选提交路径时，先计算 `reviewFailure`（含最新 `issues`）与中断文案，立即设置 `self.stage = last`（`last` 为 `"r4"` 或 `"r3"`），确保后续异常捕获分支的阶段归属与遥测一致；
  - 将错误事件与失败进度修正为 `stage=last` 与 `failed=last`（`progress_snapshot()` 判定顺序为 `key in skip` -> `key == failed` -> `done` -> `current` -> `pending`，因此即使 `self.invalid` 已加入 `stages_from(last)`，`last` 仍准确标为 `failed`，未执行的 `rev4` 和 `final` 显示为 `pending`）；
  - **写前私有持久化与重领重放契约（与 `r4Attempt` 的 `r4-pending` 同构）**：
    1. **先私有持久化，再失效与清 `quorum`**：在调用 `save_invalid_stages` / `save_review_quorum` 之前（且在 `_prepare_blocked_cycle_result()` 之后），调用 `_terminal_callback_extra(include_cycle=True, consume=False)` 冻结终态追踪附带字段 `terminalExtra`（至少包含 `r4CycleResult` 与 `strongBlockersSync`），再按议题与当前队列身份（`topicKey`、`publicId`、非空 `queuedAt`、当前 `guidanceId` 及 `stage=last`、`invalidateStages=sorted(stages_from(last))`、`forceR4`、`message`、`reviewFailure`、`terminalExtra`）在 `STATE_DIR` 原子写入私有可重放阻断记录，防止重领重放发生在阶段主循环与 `_prepare_blocked_cycle_result()` 之前现算时将原 `blocked` 周期结果降级为 `technical_failed` 或丢失附带字段；若持久化失败则直接报错退出且不提前修改失效集合与 `quorum`；
    2. 随后幂等补齐 `self.invalid |= stages_from(last)` 与清除 `stages_from(last)` 的 `quorum`；若任一步持久化失败则保留该私有阻断记录并退出等待重领补齐，不提前调用 `/fail`；
    3. 上报 `error` 事件（`stage=last`）与失败进度 `progress(wd, failed=last)`（沿用记录的 `forceR4` 与兼容/务虚判定上下文，确保 `last=failed`、`rev4`/`final=pending`），再提交 `/internal/worker/topics/:id/fail`（首次与重领重放统一复用记录中冻结的 `message`、`reviewFailure` 与 `terminalExtra`，仅动态填入当前有效 `generation` 与 `leaseToken`），`/fail` 成功后调用 `_consume_cycle_extra()`，保证重报载荷与首次完全一致；
    4. **清理与保留策略**：仅在 `/fail` **成功（2xx）或 `404`（议题已不存在）** 时清理私有阻断记录；遇 **`409`**（租约不匹配或维护代际过期，站点保持既有租约/代际校验不变且议题仍可能处于 `discussing` 等待同队列新凭证重领）时，**仅停止当前旧执行并保留私有阻断记录**（不删除），由后续领取按议题和队列身份匹配重放或清理陈旧记录；遇 5xx/网络异常时同样保留记录供下次同队列重领幂等重放；
    5. **重领匹配与陈旧清理**：`run_topic()` 在检查 `_r4_pending` 之后、进入 `from_final` / `load_final_council` 与阶段主循环之前检查该私有阻断记录：若与当前议题和队列身份（`topicKey`、`publicId`、`queuedAt`、`guidanceId`）完全匹配（包括旧执行器因 `409` 停止并保留记录后的同队列新凭证接管），则优先执行上述第 2–4 步并返回（不进入 `from_final` 校验、不回落旧终审、不直接派发 `r4`）；若队列身份不匹配（如管理员已取消或已进入新队列 `T2`），立即清理陈旧记录后继续正常流程；议题 `complete` 成功时一并清理。
- **`r4Attempt` 候选提交及重放路径（`discuss/worker.py` + `src/services/topics.js` `fail()`）**：
  - Worker 在提交 `r4Attempt` 前不提前上报 `error` 事件，避免破坏自动重排成功路径“无错误事件”的不变量。
  - 站点 `topics.fail()` 在 `r4Attempt` 事务中按评估结果分别处理（不扩展 `reviewBlockedEvent()` 协议字段）：
    - **最终失败（`assessment.ok === false`，如 `budget`、`source`、`evidence`、`identity`）**：在同一事务内通过与 `clearedAutoProgress()` 对称的纯函数 `failedR4Progress(cur.progress, failedAt)` 更新 `topics.progress`（清空 `activity`/`waiting`/`current`，置 `failed = 'r4'`、`updated_at = failedAt`；若 `stages` 为数组，将 `r4` 置为 `status = 'failed'` 并移除陈旧 `summary`，将处于 `done`/`failed`/`running`/`waiting`/`paused` 的 `rev4`/`final` 重置为 `status = 'pending'` 并移除 `summary`），随 `transition(cur.id, ['discussing'], 'failed', { finished_at: failedAt, progress: failedProgress }, ...)` 原子落库；同时将错误事件改为 `event(cur.id, { kind: 'error', stage: 'r4', message, internal: true })`。
    - **重放路径（`r4-pending` 重启补交或 `settled` 幂等重放）**：`businessPayload` 与 `resultDigest` 口径保持不变。首次失败事务已原子落库 `r4=failed, rev4=pending` 与 `stage='r4'`，后续 `settled` 幂等重放直接返回历史 `failed` 回执且不重复写事件；若首交未落库即重启，`_submit_r4_pending()` 重交后命中同一失败事务并原子落库。
    - **自动重排成功（`assessment.ok === true`）**：沿用既有 `clearedAutoProgress()`（同步清理残留 `failed` 字段，将 `r4`/`rev4`/`final`/`resume-r4` 重置为 `pending`）、不写 `error` 事件、扣次与释放租约语义完全不变。
- **相邻分支兼容性**：`src/services/topics.js` 的 `classifyBatchSource()` 对 `r4` 与 `rev4` 错误阶段一视同仁（`!['r4', 'rev4'].includes(e.stage)`），修正为 `stage='r4'` 不影响自动 r4 批次分类与预算判断。

### 4.6 终审全员复审的一次性消费状态机

#### 状态定义与双不变量分离

在 `STATE_DIR/final-council/<sha256(_topic_key(topic))>.json` 中引入显式消费标记 `consumed`（布尔值，默认 `False`）及审计字段 `consumedAt`、`consumedQueuedAt`，**消费后更新该文件而不删除**（仅在议题 `complete` 成功后删除）。

在 `Worker` 运行期严格分离两个语义：
1. **待消费终审全员复审（`self.final_council`）**：仅当私有记录存在且 `consumed` 为 `False` 时非空。仅由此驱动：同队列重启抛出 `FinalCouncilRequired`、向 `resumeGuidance` 注入 `finalReview=seq`、`prepare_r4_resume()` 写出 `sota/final-review/<seq>/final.md` 与 `review.md`，以及 `build_prompt()` 进入终审全员复审提示模式。
2. **已进入全员复审轨道（`self.has_final_council_history` / `force_r4`）**：只要该议题存在私有 `final-council` 记录（无论 `consumed` 为 `False` 或 `True`）即保持为 `True`。由此保证：
   - `skipped_stages(..., force_r4=True)` 与 `progress(..., force_r4=True)` 不会因历史 `rev3.json` 的 `need_next_round=false` 重新跳过 `r4`/`rev4`；
   - `review_materials()` 按 `self.has_final_council_history` 加载 `r4` 私有报告快照并在最终定稿终审时附带 `recovered_r4` 差异；
   - `run_stage()` 按 `self.has_final_council_history` 重跑 `r4` 时保持既有的 `keep_objections` 保护，防止终审前已登记的旧 `r4` 异议被意外清空。

**消费落盘原子时机**：仅在 `run_stage(wd, "r4")` 完成 `check_review` 采纳、`save_council_checkpoint`（兼容/务虚模式）且 `save_invalid_stages` 成功将 `"r4"` 移出失效集合后，才将私有 `final-council` 原子更新为 `consumed: true, consumedAt, consumedQueuedAt: T1` 并清空内存活跃句柄 `self.final_council = None`（同时保持 `self.has_final_council_history = True`）。

#### 状态流转表

| 状态 / 事件 | `final-council` 私有文件 | `self.final_council`（活跃） | `has_final_council_history` / `force_r4` | 行为与边界 |
| --- | --- | --- | --- | --- |
| 终审 `seq=N` 返回 `requires_council=true` | 原子写入 `{seq: N, queuedAt: T0, prepared: false, consumed: false, verdict, reasons, rejectedIds, reviewFile}` | 活跃 | `True` | 抛出携带完整摘要的 `FinalCouncilRequired` |
| 同队列重启（`queuedAt == T0`） | 读取私有文件（`consumed=false`） | 活跃 | `True` | 再次抛出携带完整摘要的 `FinalCouncilRequired` |
| 首次人工重排（`queuedAt == T1 != T0`） | `prepared: false -> true`，记录 `resumeQueuedAt=T1` | 活跃 | `True` | 失效 `stages_from("r4")`，注入 `finalReview=N`，按终审反馈执行 `resume-r4` 与 `r4` |
| `resume-r4` 阶段失败后重排 | `prepared: false, consumed: false` | 活跃 | `True` | 尚未消费，下次重排仍按终审 `seq=N` 反馈修订 |
| 该轮 `r4` 被采纳且 `r4` 失效标记已清除 | 原子更新为 `consumed: true, consumedAt, consumedQueuedAt: T1` | 清空为 `None` | `True` | 一次性消费闭环；无论本轮 `r4` 通过还是随后在门禁阻断，均不再回落 `final-review/N` |
| 消费后同队列重启（`queuedAt == T1`，崩溃于非候选门禁失效落盘后、`/fail` 上报成功前，或旧执行器因旧代际/租约收到 `409` 停止并保留私有阻断记录后同队列新凭证重领） | 命中 `consumed=true, consumedQueuedAt == T1`，同时命中匹配 `T1` 与 `guidanceId` 的私有可重放阻断记录（含冻结 `terminalExtra`） | `None` | `True` | 在 `from_final` 校验前优先幂等补齐失效与 `quorum` 清理，复用冻结 `terminalExtra` 重报 `stage="r4"`/`failed="r4"` 及含最新 `r4` 阻塞摘要的 `/fail`，仅在成功/`404` 时清理私有阻断记录（`409` 时停止旧执行并保留记录）并返回；禁止回落旧终审或直接派发 `r4` |
| 消费后同队列重启（`queuedAt == T1`，崩溃于 `r4` 采纳后门禁失效前、`rev4` 或 `final` 期间，且无新终审 `N+1`） | 无待重放阻断记录，命中 `consumed=true` 且 `consumedQueuedAt == T1`，且有效 `r4` 产物与 `quorum["r4"]` 完整 | `None` | `True` | 放行同队列重领并重置 `self.stage = None`，禁止注入旧 `finalReview`，从既有有效阶段（`rev4` 门禁 / `rev4` / `final`）继续 |
| `r4` 阻断后二次人工重排（`queuedAt == T2`） | 命中磁盘已消费文件（`consumed=true`），不恢复 `seq <= N` 的旧终审 | `None` | `True` | `from_final` 为 `False`（最新 `review-blocked` 来自 `r4`），不设 `finalReview`，按最新 `r4` 阻塞产物执行 `resume-r4` |
| 新终审 `seq=N+1` 已落盘私有 `final-review/(N+1).json`，但进程在覆盖 `final-council` 前退出 | 以 `consumed_floor = N` 扫描核验 `seq=N+1 > N` 后覆盖写入 `{seq: N+1, consumed: false, ...}` | 活跃（新周期） | `True` | 触发 `FinalCouncilRequired(seq=N+1, ...)`，不漏掉有效的新一轮全员复审要求 |
| 后续新终审 `seq=N+1` 正常返回 `requires_council=true` | 覆盖写入 `{seq: N+1, queuedAt: T2, prepared: false, consumed: false, ...}` | 活跃（新周期） | `True` | 开启新一轮独立的一次性消费周期 |
| 议题最终 `complete` 成功 | `unlink(missing_ok=True)` | `None` | `False` | 清理全部私有恢复状态 |

#### 存量升级、恢复下界与 `from_final` 校验

- **`load_final_council()` 以已消费序号 `consumed_floor` 为恢复下界**：
  - 无 `final-council` 文件时 `consumed_floor = 0`；存在已消费记录（含存量在途惰性升级为已消费的记录）时 `consumed_floor = record["seq"]`。
  - 严格禁止恢复 `seq <= consumed_floor` 的任何历史终审记录，杜绝旧 `final-review/N` 复活。
  - 允许扫描 `STATE_DIR/final-review/<wd.name>/*.json` 中 `int(stem) > consumed_floor` 的最新记录：仅当 `seq == int(stem) > consumed_floor`、`topic == publicId`、`passed` 为假、`requires_council == "true"`、`started_at` 归属当前或对应历史队列（`>= current` 记 `origin=current`，否则 `previous` 存在且 `>= previous` 记 `origin=previous`）、`valid == True`（仅 `consumed_floor == 0` 时保留旧版 `legacy_reject` 兜底）且 `sota/final-review/<seq>/final.md` 摘要与 `review["identity"]["final"]` 一致时，才通过 `save_final_council()` 覆盖持久化并恢复为活跃 `final-council`。
- **在途议题原地升级兼容（如生产议题 #25）**：若读取到升级前落盘、缺少 `consumed` 字段的私有文件，且满足 `prepared is True`、`resumeQueuedAt` 非空且不等于当前 `topic.queuedAt`、且当前 `guidance.review` 存在且 `source != "final-review"`（确证已有新一轮 `r4` 阻断事件），则判定该次终审全员复审已消费并惰性回写 `consumed=True`（`consumedQueuedAt` 沿用 `resumeQueuedAt`），使议题 #25 升级后直接平滑进入最新 r4 续修路径，无需人工清理状态文件。
- **`from_final` 同队列已消费重放核验规则**：匹配的非候选门禁阻断重放（第 4.5 节）先于 `from_final` 校验执行，闭环失效落盘后、`/fail` 成功前的崩溃窗口，以及旧执行器因维护代际过期或租约不匹配收到 `409` 后保留记录、由同队列使用新凭证重领补报的窗口（不会误落入下文缺失恢复依据的拒绝分支）。`from_final` 保持按 `((guidance or {}).get("review") or {}).get("source") == "final-review"` 判定，不看站点顶层的历史审计字段 `guidance.source` / `previousFinalQueuedAt`。当 `from_final` 为真时：
  - 存在未消费活跃 `self.final_council`：按首次全员复审流程执行；
  - 无活跃记录且无匹配私有阻断记录，但存在 `consumed == True` 且 `consumedQueuedAt == t.get("queuedAt")`（非空）的私有记录：须同时满足有效 `r4` 恢复依据（`r4` 已 `done` 且 `"r4" in self.quorum`）才判定为合法同队列已消费重放，立即重置 `self.stage = None`（防止后续异常重报旧终审摘要）、保持 `self.final_council = None`、禁止向 `guidance` 注入旧 `finalReview`、保持 `has_final_council_history = True`（`force_r4 = True`），继续进入 `rev4` 门禁、`rev4` 或 `final`；若**既无匹配私有阻断记录又缺失有效 `r4` 恢复依据**（真正缺失可信恢复依据），仍严格报错拒绝执行，不回落旧终审、不重报旧终审摘要、不直接派发 `r4`；
  - 私有记录缺失，或 `consumedQueuedAt` 与当前队列身份不匹配：仍严格抛出 `RuntimeError("无法核验要求全员复审的私有终审记录")` 拒绝执行。

### 4.7 `RESUME_REVISION` 提示词区分与权威产物优先

在 `build_prompt()` 的 `stage == RESUME_REVISION` 分支明确区分两种输入模式：

- **终审全员复审模式（`guidance.get("finalReview")` 为正整数）**：保留既有 `sota/final-review/<seq>/review.md` 与 `final.md` 主输入指引，不破坏既有单测断言。
- **r4 阻塞续修模式（`finalReview` 不存在，含全员复审后 r4 再阻塞）**：
  - 明确要求读取最新 `{rel}/sota/stages/r4.json` 的 `blocking` 明细（含 `proposition`、`quote`、`location`）、最新 `{rel}/review-r4/verdict.json`（含强席位阻塞与普通异议）及最新 `runs/r4-<序号>/` 对应席位原文；明确说明若目录中存在历史 `sota/final-review/` 仅作背景对照，不得替代最新 r4 阻塞项。
  - 要求在 `r4-brief.md` 逐项记录每条阻塞项与普通异议的反馈要点、实际修订、稿件位置（`路径:行号`）与证据定位。
  - 当存在管理员续做说明（`guidance.note`）时，明确声明其仅作本次修订的补充约束，不能替代权威阻塞产物（`sota/stages/r4.json`、`review-r4/verdict.json` 与席位原文）。

### 4.8 `resume-r4` 组合摘要变更保护

- **监控三元组**：`(report_file, sota/r4-body.md, sota/r4-evidence.md)` 的内容 SHA-256 摘要三元组（均经 `safe_read()` 严格读取，`report_file` 为 `rev3.json` 指定的唯一工作稿）。
- **私有基线采集与持久化**：
  - 在 `STATE_DIR` 下按 `_topic_key(topic)` 维护私有基线记录（与 `r4-resume` 同生命周期，议题 `complete` 时清理）。
  - 每次 `r4` 执行完成/阻断时，记录该轮 `r4` 对应的三元组摘要；若为升级前已阻断的存量议题且私有基线缺失，在进入本次 `guidance["id"]` 的首次 `resume-r4` 尝试前，按当前磁盘文件一次性快照三元组作为该 `guidance["id"]` 的基线（确保阶段重试 attempt 2 仍与修订前基线对比，不被 attempt 1 的半成品覆盖）。
- **放行与拦截判定**：
  - 若基线中任一成员为 `None`（例如首次经由终审全员复审进入 `r4`，此前从未生成过 `r4-body.md`/`r4-evidence.md`），直接放行。
  - 当且仅当基线三元组全部为有效 64 位 SHA-256，且 `resume-r4` 产出后的三元组与基线**全部相等**时，判定为无实质改动：立即中断并抛出错误“送审材料未变化，不能重复复审”，不写入 `prepared` 标记、不派发 `r4`；同时因 `self.stage == RESUME_REVISION`，`run_topic()` 异常兜底自动沿用 `guidance["review"]` 作为 `reviewFailure` 上报，保证管理员后续重排仍能看到原始阻塞项。
  - 仅修改 `sota/r4-evidence.md`（纯补证）、仅修改 `sota/r4-body.md` 或仅修改工作稿 `report_file` 时，组合摘要不同，正常放行。

### 4.9 端到端路径与副作用反查

1. **正常与二次恢复路径（终审要求全员复审 → 首次重排 r4 再阻塞 → 二次重排续修通过）**：
   - 终审 `seq=1` 返回 `REVISE` + `REJECT` 异议 + `requires_council=true` → 最先落盘私有 `final-council`（`consumed=false` + 摘要元数据） → 抛出 `FinalCouncilRequired` → `fail` 上报 `source="final-review"` 与 3–5 条 `issues` → 后台首屏隐藏无意义赞成/强席行并展示终审摘要。
   - 管理员重排 #1（`queuedAt == T1`） → `load_final_council()` 命中未消费记录 → `resume-r4` 读取 `final-review/1` 修订并补证（三元组相对空基线有变化，放行） → `r4-3` 完成 `check_review` 采纳、`save_council_checkpoint` 并成功移出失效标记 `"r4"` → **私有 `final-council` 原子标记 `consumed=true, consumedQueuedAt=T1`** → 记录 `r4-3` 三元组基线 → `rev4` 门禁检测到强席阻塞 → 失效 `stages_from("r4")`、清除 `quorum["r4"]` → 上报 `stage="r4"`、`failed="r4"` 与包含 5 项阻塞摘要的 `reviewFailure.issues` → 后台首屏可见赞成数、强席异议、5 项阻塞要点且进度标明 `r4=failed, rev4=pending`。
   - 管理员重排 #2（`queuedAt == T2`，站点仍带 `previousFinalQueuedAt` 且 `autoR4.canSubmit=false`） → `load_final_council()` 以 `consumed_floor=1` 跳过旧记录且不复活旧 `final-review/1`，保持 `has_final_council_history=True`（`force_r4=True`） → `from_final=False`，不设 `finalReview` → `resume-r4` 按最新 `r4` 阻塞项修订并更新 `sota/r4-evidence.md` → 组合摘要变化放行 → 派发 `r4-4` 通过 → 进入 `rev4`（不被跳过）→ `final`（附带 `recovered_r4` 差异）→ `complete` 清理所有私有状态。
2. **消费后同队列重启与新终审写入间隙重启路径**：
   - **非候选门禁失效落盘后、`/fail` 成功前崩溃或旧执行器收到 `409` 后的同队列重领（`T1`）及随后人工重排（`T2`）**：`r4-3` 采纳并标记 `final-council` 为 `consumed=true, consumedQueuedAt=T1`、同时落盘 `r4-3` 组合摘要基线 → `rev4` 门禁阻断 → 先调用 `_terminal_callback_extra(include_cycle=True, consume=False)` 冻结 `terminalExtra`（含 `r4CycleResult`）并原子写入私有可重放阻断记录 → 再落盘 `r4` 失效并清 `quorum["r4"]` → 进程在 `/fail` 成功前退出，**或**维护代际变化/租约轮换导致旧执行器 `/fail` 返回 `409`（此时仅停止旧执行并保留私有阻断记录，不删除） → 同队列 `T1` 使用新凭证重领（站点仍带 `review.source="final-review"`）优先命中私有阻断记录（先于 `from_final` 校验） → 幂等补齐失效与清 `quorum` → 复用冻结的 `terminalExtra` 与最新 `generation`/`leaseToken` 上报 `stage="r4"`、`failed="r4"` 与含 5 项摘要的 `/fail` → 站点落库最新 `review-blocked`（`substantive=true`，非 `final-review`）并仅在 2xx（或 `404`）后清理私有阻断记录 → 管理员二次人工重排 `T2`，站点 `lastInterruption()` 正确提取最新 `r4` `review` 并置 `revise=true` → worker 进入最新 `r4` 阻塞续修与组合摘要保护。
   - **消费后门禁失效前、`rev4` 或 `final` 期间同队列重领（`T1`）**：无待重放阻断记录，凭 `consumedQueuedAt == T1` 且有效 `r4` 产物与 `quorum["r4"]` 完整放行并重置 `self.stage = None`、不注旧 `finalReview`、保持 `force_r4=True` 从既有有效阶段继续；若既无匹配私有阻断记录又缺失有效 `r4` 恢复依据（或 `consumedQueuedAt` 不匹配），仍严格拒绝。
   - **新终审写入间隙重启**：`final-council` 仍为 `seq=N, consumed=true`，但私有 `final-review/(N+1).json` 已落盘且有效 → `load_final_council()` 以 `consumed_floor=N` 扫描命中 `seq=N+1 > N` → 核验队列归属、`requires_council="true"`、`valid=true` 及 `final.md` 摘要 → 覆盖写入活跃 `final-council(seq=N+1, consumed=false)` → 抛出 `FinalCouncilRequired(seq=N+1, ...)`。
3. **`r4Attempt` 预算耗尽失败及重放 vs 自动重排成功路径**：
   - 评估失败（`assessment.ok === false`，如第三次预算耗尽）：`topics.fail()` 同一事务内调用 `failedR4Progress()` 将 `topics.progress` 置为 `r4=failed, rev4=pending`（清 `activity`/`waiting`/`current` 与陈旧 `summary`），写 `kind='error', stage='r4'` 与 `review-blocked`；后续 `settled` 幂等重放直接返回历史 `failed` 回执不重复写事件；若首交未落库即重启，`_submit_r4_pending()` 重交命中同一失败事务。
   - 评估成功（`assessment.ok === true`）：沿用 `clearedAutoProgress()`（清理残留 `failed` 与阶段状态），不写 `error` 事件，扣次并释放租约排到队尾。
4. **阻塞失败路径（`resume-r4` 空转未改动三元组）**：
   - 二次重排进入 `prepare_r4_resume()` → `resume-r4` 仅改动无关注释或 `r4-brief.md`，`(report_file, sota/r4-body.md, sota/r4-evidence.md)` 摘要与 `r4-3` 基线完全一致 → 拦截抛出 `RuntimeError("送审材料未变化，不能重复复审")` → 不写 `r4-resume` `prepared` 标记、不派发 `r4` → 上报 `stage="resume-r4"` 失败并保留原 `guidance["review"]` → 管理员可再次带补充要求重排，且不损失阻塞上下文。

---

## 5. 测试与验收

### 5.1 Issue 验收条件对照矩阵（CI 自动测试项）

| # | Issue 验收条件 | 自动化测试覆盖与断言 | 执行命令 |
| --- | --- | --- | --- |
| 1 | `review_failure_details()` 兼容旧 `issue` 与当前 `proposition`；议题 #25 形态 r4 阻塞后台首屏可见 5 项要点 | `discuss/test_worker.py`：覆盖纯旧 `issue`、纯新 `proposition+location+quote`（5 项及以上截断至 5 项、单条 `<=240` 字）、新旧混合及空白项过滤；`test/topics.test.js`：验证后台首屏完整渲染 5 项阻塞摘要 | `python3 -m unittest discuss.test_worker`、`npm test` |
| 2 | 终审 `REVISE + rejected_ids + requires_council` 写入 `reviewFailure.issues`（表决、驳回异议、`review.md` 路径），后台隐藏赞成/强席行并兼容旧事件 | `discuss/test_final_review.py`：覆盖首次抛出与同队列重启重放，断言 `issues` 含表决/原因、短 ID、`sota/final-review/<seq>/review.md` 且 `stage="r4"`/`source="final-review"`/`substantive=True`；`test/topics.test.js`：断言 `source=final-review` 不含“上次有效赞成/强席异议”文案但渲染终审摘要，旧事件与 `r4` 事件均兼容 | `python3 -m unittest discuss.test_final_review`、`npm test` |
| 3 | r4（或 r3）未达法定人数/硬上限中断时，进度和事件标明 `r4`（或 `r3`），不把 `rev4` 标成 `failed` | `discuss/test_worker.py`：模拟非 `r4Attempt` 下 `rev4` 与 `final` 门禁阻断（含 `last="r4"` 与 `last="r3"`），断言上报错误事件 `stage == last` 且进度快照中 `last` 为 `failed`、`rev4` 为 `pending`；`test/topics.test.js`：断言 `r4Attempt` 预算耗尽失败（含重放）后进度为 `r4=failed, rev4=pending` 且错误事件 `stage='r4'`，自动重排成功路径仍重置进度且无错误事件 | `python3 -m unittest discuss.test_worker`、`npm test` |
| 4 | 全员复审后 r4 再阻塞并二次重排时使用最新 r4 阻塞项、不复活旧 `final-review/N`；三者全未变化拦截、仅补证放行 | `discuss/test_final_review.py`：端到端回归测试“终审要求全员复审→重排1→`resume-r4`→`r4` 再次 `collected_only`+强席阻塞→重排2”，断言不加载旧 `final-review/1`、`force_r4=True` 不跳轮、提示词指向最新 `r4.json`、`verdict.json` 与 `runs/r4-N`；另测 `r4` 采纳后/门禁失效前与进入 `rev4` 后的同队列重领（及缺失/不匹配 `consumedQueuedAt` 拒绝负例）、非候选门禁阻断在 `r4` 失效已落盘且 `quorum["r4"]` 已清除但 `/fail` 尚未成功时的 `T1` 同队列重领（含 `/fail` 5xx 保留重试、成功/`404` 清理、跨队列身份不匹配清理，以及 `/fail` 因旧代际或租约返回 `409` 时停止旧执行并保留私有阻断记录→同队列 `T1` 使用新凭证重领成功补报并校验冻结的 `r4CycleResult` 终态附带字段与首次一致，断言优先补齐失效并重报最新 `r4` 阻塞摘要与 `r4=failed, rev4=pending`，不回落旧终审、不直接派发 `r4`）及随后人工重排（`T2`）站点 `requeue()` 得到 `revise=true` 与最新 `r4` `review`、worker 进入最新 `r4` 续修与组合摘要保护、无待重放阻断记录且缺失有效 `r4` 恢复依据时仍拒绝的负例、`N` 已消费 + `N+1` 已落盘待办未覆盖重启恢复及存量升级态；`discuss/test_worker.py`：测试三者全未变化拒绝复审（含不设 `prepared`、不派发 r4）与仅更新 `sota/r4-evidence.md` 正常放行 | `python3 -m unittest discuss.test_final_review discuss.test_worker` |
| 5 | 既有 `source=final-review`、`previousFinalQueuedAt`、自动 r4 排除、可信派发、重排、取消与维护回归通过 | 运行全量站点测试、Python 单元测试与合并前自检，确认 `autoR4.canSubmit=false`、`previousFinalQueuedAt`、可信派发与既有端到端测试全绿 | `npm test`、`python3 -m unittest discover -s discuss -p 'test_*.py'`、`npm run check:pre-merge` |
| 6 | 文档、`CHANGELOG.md`、worker 版本号与项目版本号同步更新 | 代码阶段合并前由 `npm run check:pre-merge` 校验 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`docs/discussion-worker.md` 与 `discuss/worker.py` `VERSION` 一致性 | `npm run check:pre-merge` |

### 5.2 部署前人工核验项

无（Issue「维护者预核验」段亦为“无”；本次改动不涉及真实云凭据、多视口 UI 布局或超大数据量基准，全部行为均可在 CI 自动化测试中完整闭环验证）。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解策略 |
| --- | --- | --- |
| 存量在途议题（如议题 #25）在升级前已写入无 `consumed` 字段的旧版 `final-council` 文件 | 若不做兼容识别，二次重排可能仍按旧终审回落或误报错 | 明确惰性识别规则（`prepared=True` 且 `resumeQueuedAt != current queuedAt` 且存在非 `final-review` 的 `r4` 阻断事件），升级后自动切换为已消费态 |
| 消费 `final-council` 后若同步关闭 `force_r4`，导致原本 `rev3` 跳轮的议题跳过 `r4`/`rev4` | 直接跳过复审或漏掉 `recovered_r4` 终审差异 | 严格分离“待消费终审反馈”与“已进入全员复审轨道（`force_r4`）”，直至议题 `complete` 才释放 |
| 组合摘要保护误杀合法续修（如仅补充 `r4-evidence.md` 或首次无历史 r4 材料） | 阻塞合法人工续修 | 仅在基线三元组全部有效且当前三元组与基线**全部相等**时触发拦截；缺基线或任一文件变化均放行 |
| 非候选门禁失效落盘并清除 `quorum` 后、`/fail` 上报成功前崩溃，或因维护代际变化/租约轮换返回 `409` | 同队列重领时 `r4` 已失效且 `quorum` 已清，若在 `409` 时误删或缺少私有阻断快照会丢失最新 `r4` 阻塞摘要，导致同队列重领被拒绝、后续站点 `requeue()` 得到 `revise=false` 并绕过续修与组合摘要保护；若重放现算终态附带字段还会将 `blocked` 降级为 `technical_failed` | 在非 `r4Attempt` 门禁阻断失效前冻结 `terminalExtra`（至少含 `r4CycleResult` 与 `strongBlockersSync`）并按议题与队列身份原子持久化私有可重放阻断记录，匹配重领先于 `from_final` 校验优先补齐失效并复用冻结载荷重报最新 `r4`/`r3` 失败与摘要；仅在 `/fail` 成功/`404`、跨队列不匹配或 `complete` 时清理，收到 `409` 时仅停止旧执行并保留私有阻断记录交由后续领取按议题和队列身份匹配重放或清理陈旧记录，保持站点既有租约校验不变 |
| 消费后同队列重启（`queuedAt == T1`）仍带 `review.source='final-review'` 误触 `from_final` 校验 | 合法重领中断并可能重报旧终审摘要 | 无待重放阻断记录时，凭 `consumedQueuedAt == queuedAt` 且有效 `r4` 恢复依据（`r4` 已 `done` 且 `"r4" in self.quorum`）放行已消费同队列重放，重置 `self.stage = None`、禁止重注旧 `finalReview`，保持 `force_r4=True` 从既有有效阶段继续；既无待重放记录又缺失有效依据（或不匹配）仍严格拒绝 |
| 新终审 `N+1` 已写私有 `final-review/(N+1).json` 但进程在覆盖 `final-council` 前退出 | 漏掉新一轮有效全员复审要求 | `load_final_council()` 以已消费序号 `consumed_floor` 为下界扫描私有终审目录，核验并恢复严格更新（`seq > consumed_floor`）且归属/摘要有效的终审记录，禁止恢复 `seq <= consumed_floor` 的旧终审 |
| `r4Attempt` 预算耗尽等评估失败落为 `failed` 时漏更进度 | 后台仍将实际阻断的 `r4` 显示为“已完成” | 在 `src/services/topics.js` `fail()` 评估失败事务内通过 `failedR4Progress()` 原子更新 `r4=failed, rev4=pending` 并写 `error` 事件 `stage='r4'`；不改自动重排成功路径与 `reviewBlockedEvent()` 协议 |
| 站点与执行器灰度/分步升级期间版本不一致 | 旧站点收新 worker 摘要，或新站点收旧 worker 事件 | 复用既有 `reviewFailure.issues` 通道（最多 5 条、单条 `<=240` 字），不新增协议字段，双向零迁移兼容 |

### 6.2 回滚边界与人工确认节点

- **回滚边界**：无数据库 schema 变更、无对外 API 协议变更；若实施后发现回归，可直接按常规代码回滚至上一版本（`v1.94.3` / worker `1.26.1`）。私有 `final-council` 中新增的 `consumed` 等字段对旧版属于可忽略的附加 JSON 键，唯一需注意之处在于回滚到旧版后，旧版不识别 `consumed=True`，仅在回滚且同时存在待重排的二次阻塞议题时需人工检查对应 `STATE_DIR/final-council/` 文件。
- **需维护者确认的假设与决策点**：
  1. **阻塞项提取门控**：方案保持在 `strong` 非空时从 `result.blocking` 提取 `issues`（沿用既有语义，防止交付失败时误显陈旧阻塞项）；若维护者希望在无强席异议但存在普通异议或低赞成阻断时也提取 `blocking`，可在代码评审时放宽条件。
  2. **组合摘要空转是否直接中断不重试**：方案在 `prepare_r4_resume()` 中于 `run_stage(RESUME_REVISION)` 返回后立即拦截中断（避免白白浪费第二次宿主会话额度）；若希望先让宿主重试一次再中断，可将校验下沉到 `check_resume_revision()`。
  3. **版本号升位**：本次为缺陷修复与可观测性增强，不扩展协议或数据库 schema，计划在代码 PR 同步项目版本为 `v1.94.4`（patch）、`discuss/worker.py` `VERSION` 为 `1.26.2`。

---

## 7. 实施顺序

本次改动集中在执行器（`discuss/worker.py`）、`src/services/topics.js`（仅 `fail()` 的 `r4Attempt` 失败进度与错误阶段）及单个后台视图文件（`src/views/admin-topics.js`），预计净改动约 350–650 行（含测试与文档），适合在 **1 个内聚的 Code PR** 内按以下可独立验证的小步顺序提交：

1. **可观测性修复（Worker + 站点失败进度 + 后台视图）**：
   - 更新 `review_failure_details()` 新旧阻塞结构兼容提取；
   - 扩展 `FinalCouncilRequired`、`save_final_council()`/`load_final_council()` 元数据与 `run_topic()` 3–5 条摘要格式化；
   - 修正 `run_topic()` 非 `r4Attempt` 复审门禁中断的 `stage=last` / `failed=last`；
   - 在 `src/services/topics.js` `fail()` 的 `r4Attempt` 评估失败分支补齐 `failedR4Progress()`（`r4=failed, rev4=pending`）与 `error` 事件 `stage='r4'`（保持自动重排成功路径与 `reviewBlockedEvent()` 协议不变）；
   - 更新 `src/views/admin-topics.js` 隐藏 `source === 'final-review'` 无意义赞成/强席行；
   - 补充并运行 `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/topics.test.js`（含 `r4Attempt` 预算耗尽失败与自动重排成功两条进度断言）对应单测。
2. **续修恢复状态机与空转保护（Worker）**：
   - 实现 `final-council` 一次性消费标记（`consumed`、`consumedQueuedAt`，仅在 `r4` 采纳且清除失效标记后写入）、双不变量分离（`self.final_council` vs `self.has_final_council_history`）、`consumedQueuedAt` 同队列重放核验、`consumed_floor` 下界恢复（允许恢复 `seq > N` 新终审）与存量升级兼容；
   - 在非 `r4Attempt` 门禁阻断失效前实现按议题与队列身份绑定的私有可重放阻断记录（冻结含 `r4CycleResult` 与 `strongBlockersSync` 的终态附带字段 `terminalExtra`）及同队列优先重放（仅在 `/fail` 成功/`404`、跨队列不匹配或 `complete` 时清理，`/fail` 返回 `409` 时仅停止旧执行并保留记录供后续领取按队列身份匹配重放或清理）；
   - 区分并强化 `build_prompt()` 中 `RESUME_REVISION` 的两种模式提示词；
   - 实现 `(report_file, sota/r4-body.md, sota/r4-evidence.md)` 私有基线采集与组合摘要变更保护及 `complete` 清理；
   - 补充全员复审→r4再阻塞→二次重排端到端回归、非候选门禁失效后 `/fail` 前崩溃重领（含 5xx 重试、旧代际或租约返回 `409` 时停止旧执行并保留记录→同队列新凭证重领补报含一致冻结 `terminalExtra` 及随后人工重排 `T2` 进入最新 `r4` 续修）、同队列重领（`r4` 采纳后门禁失效前、`rev4` 中及负例）、`N` 已消费 + `N+1` 已落盘待办未覆盖重启恢复及空转拦截/仅补证放行测试。
3. **文档、版本同步与全量自检**：
   - 更新 `docs/discussion-worker.md`（同步版本基线与日期）；
   - 同步 `discuss/worker.py` `VERSION`（`1.26.2`）与项目版本（`v1.94.4`：`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）；
   - 运行 `npm test`、全部 Python 单元测试与 `npm run check:pre-merge` 确认全绿。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `review_failure_details()` 内部辅助函数的命名、空白折叠与 `proposition`/`location`/`quote` 的具体标点拼接细节（满足单条 `<=240` 字符、最多 5 条与可读性即可）。
- `FinalCouncilRequired` 格式化 3–5 条 `issues` 时，当 `reasons` 超过一条或 `rejected_ids` 超过多个时的精确拆分/省略号截断策略。
- 私有组合摘要基线文件的具体目录/文件命名与 JSON 内部键名（只要置于 `STATE_DIR` 下、按 `_topic_key(topic)` 隔离、原子写入并在 `complete` 时清理即可）。
- 非 `r4Attempt` 复审门禁待重放阻断记录在 `STATE_DIR` 下的具体子目录/文件名、JSON 内部键名及辅助方法命名（满足按 `_topic_key(topic)` 隔离、原子写入、冻结含 `r4CycleResult` 的终态附带字段、严格按议题与队列身份匹配，仅在 `/fail` 成功/`404`、跨队列不匹配或 `complete` 时清理，`/fail` 返回 `409` 时仅停止旧执行并保留记录交由后续领取按议题和队列身份匹配重放或清理即可）。
- `Worker` 实例内部用于区分“活跃待消费终审”与“历史全员复审轨道”的私有属性/辅助方法命名。
- 非核心异常的局部中文报错措辞（除 Issue 明确要求的“送审材料未变化，不能重复复审”外）。
