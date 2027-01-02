# Issue #398 方案设计：第四轮复审前增加正文篇幅校验及修订关键信息摘要

> 版本 v1.96.0 · 更新日期 2027-01-02 · 状态：实施中
>
> Relates to #398

---

## 1. 背景与目标

基于讨论组流程优化方案 v2.1 定稿，解决 Topic 25 暴露的确定性问题：

1. **事件阶段硬编码**：`discuss/worker.py` 中 `report_length_problem()` 复用站点唯一正文计数器 `/internal/worker/topics/:id/report-length`，但事件阶段与文案固定为 `final`（`终稿正文实测`）。
2. **进入 `r4` 前缺少篇幅拦截**：`check_resume_revision()` 仅核对工作稿、三份送审材料与锁定条款；`rev3` 与 `resume-r4` 可能把超限工作稿（如 `10076 / 10000` 字）直接送入五席 `r4` 复审，白白消耗复审资源。
3. **修订阶段缺少紧凑摘要**：`rev3`、`rev4`、`resume-r4` 提示词前部未集中列出当前实测字数与余量、上一轮未闭环可信强阻塞 ID、当前有效未消费终审驳回异议 ID 及可读材料路径索引。

**非目标与红线**：不新增第二套计数器、私有账本或模型重试次数；不修改 `skipped_stages()` 合法跳轮判定、席位投票、终审门槛或数据库 schema；不改变 `final` 阶段现有退修上限（`length_returned` 一次局部压缩）；不扩大自动执行预算。

---

## 2. 分阶段篇幅处理与异常隔离

### 2.1 分阶段处理矩阵

仅对设有 `reportBodyMaxWords` 的任务调用站点唯一计数器 `count_report_body()`（无上限历史任务零调用）；按完整工作稿计数，沿用站点附录排除规则：

| 阶段 / 场景 | 处理方式 | 事件 `stage` 归属 |
| --- | --- | --- |
| `rev2` 完成 | 仅记录实测字数与余量/超标差值，不强制退修 | `rev2` |
| `rev3` 完成且**进入 `r4`**（含正常进入与 `force_r4=True` 强制进入） | 超限强制退修（复用阶段内 `MAX_ATTEMPTS`，耗尽即中断，零 `r4` 调用） | `rev3` |
| `rev3` 完成且**合法跳过 `r4`**（`skipped_stages()` 返回含 `"r4"`） | 仅记录实测字数与余量/超标差值，交 `final` 把关 | `rev3` |
| `resume-r4` 完成 | 超限强制退修（复用阶段内 `MAX_ATTEMPTS`，耗尽即中断，零 `r4` 调用） | `resume-r4` |
| `rev4` 完成 | 仅记录实测字数与余量/超标差值，不强制退修 | `rev4` |
| `final` 完成 | 保留现有强制校验与一次局部压缩上限 | `final` |

> **关键细节**：`run_stage(wd, "rev3")` 校验阶段时 `"rev3"` 仍在 `self.invalid` 中；判定是否进入 `r4` 必须传入 `self.invalid - {"rev3"}` 给 `skipped_stages()`，避免误伤合法跳轮路径。

### 2.2 异常分类与恢复路径防绕过

- 新增两个 `RuntimeError` 子类：
  - `ReportLengthExceededError`：正文实测超限（携带 `words`/`limit`/`excess`/`stage`/`report_file`）；
  - `ReportLengthCheckError`：字数接口网络/HTTP 5xx/超时/JSON 解析错误/响应结构非法/上限不一致等技术异常。
- **技术异常隔离**：
  - 提示摘要测量（`_measure_draft_length_for_summary()`）：捕获技术异常与读盘错误，标注“当前实测字数未取得”，允许继续起草。
  - 强制验收（`rev3` 进入 `r4`、`resume-r4` 及恢复路径）：`ReportLengthCheckError` **直接上抛**，既不放行进入 `r4`，也不被 `check_resume_revision()` 通用捕获或转换为模型改稿重试。
  - 非强制提示（`rev2`/`rev4`/`rev3` 跳过 `r4`）：捕获 `ReportLengthCheckError` 并记录信息事件，不误报超限也不阻断后续阶段。
- **恢复路径防绕过与失效持久化**：
  - `prepare_r4_resume()` 的 `already_prepared` 分支调用 `_enforce_saved_r4_draft_length(wd, RESUME_REVISION, prepared_result, resume_marker=marker, final_review=final_review)`；确认超限时持久化 `stages_from("r4")` 失效，对普通续修清除 `r4-resume-*.json` 及 sidecar、对终审退回将 `final_council["prepared"]` 复位为 `False`（保留终审绑定、既有异议与 `reviewFailure`），使下次重排进入 `resume-r4` 修订。
  - `run_topic()` 进入 `r4` 派发前调用 `_enforce_saved_r4_draft_length(wd, "rev3", load_result(wd, "rev3") or {})`；确认超限时持久化 `stages_from("rev3")` 失效并清理同范围 `quorum`（保留既有异议与 `r1`–`r3` `quorum`），使下次重排重新进入 `rev3` 修订。
  - 技术异常（`ReportLengthCheckError`）不修改任何失效标记或准备状态；确认超限时 `ReportLengthExceededError` 携带精确 `words` 与 `excess`。

---

## 3. 修订关键信息摘要（`rev3` / `rev4` / `resume-r4`）

新增纯辅助函数 `build_revision_summary_header()`，置于 `rev3`、`rev4`、`resume-r4` 提示词前部，严格复用既有数据：

1. **当前字数与余量**：仅在任务设有 `reportBodyMaxWords` 时展示；成功时列出实测字数、上限与 `余量 N 字` / `超出 N 字`；计数失败时标注“未取得”；若本轮为超限退修重试，附加明确的退修提示。
2. **未闭环可信强阻塞 ID**（复用 `#326` `read_strong_blocker_ledger()`）：仅输出 `currentStatus in ("OPEN", "REOPENED")` 且 `verdictTrust == "trusted_dispatch"`、`needsVerification is False`、`evidenceQuality == "verified"`、`origin != "worker_supplemented"` 的 `blockerId` 列表（去重后最多展示 20 项，超限时注明总数与截断说明），不包含私有账本原文、引文或凭据。
3. **当前有效终审驳回异议 ID**（复用 `#381`）：仅在 `final_council` 存在且 `consumed is False` 时输出 `rejectedIds` 与展示副本路径；已消费终审信息不再展示。
4. **可读材料路径**：仅列出讨论目录相对路径（工作稿、`sota/research.md`、`objections.json` 及阶段对应 `review-rN/verdict.json`、`sota/stages/rN.json`、`r4-*.md`、`sota/final-review/<seq>/` 等），不泄露 `STATE_DIR`。

---

## 4. 验收与测试计划

1. `limit=10000` 时 `10000` 通过、`10076` 提示 `超出 76 字` 并退修：`rev3` 正常进入 `r4`、`force_r4=True` 强制进入 `r4`、`rev3` 合法跳过 `r4`（仅提示并由 `final` 把关）、`resume-r4`、`rev2`/`rev4`（仅提示）。
2. 重试成功、重试耗尽、`already_prepared` 恢复与已有 `rev3` 恢复路径均无法绕过超限检查，未达标前零 `r4` 调用。
3. 模拟超时、HTTP 5xx、畸形响应、上限不一致：摘要降级“未取得”并继续起草；强制验收按 `ReportLengthCheckError` 技术失败立即停止，零额外模型重试、不误判超限。
4. 核验事件 `stage` 归属正确、摘要不展示已消费终审信息、无上限任务零 `/report-length` 调用、`final` 既有一次压缩上限不变。
5. 运行 `python3 -m unittest discuss/test_final_review.py discuss/test_worker.py`、`npm test`、`npm run check:pre-merge -- --strict`。

---

## 5. 更新历史

| 版本 | 日期 | 内容 |
| --- | --- | --- |
| v1.96.0 | 2027-01-02 | 初版定稿，基于 v2.1 方案与 Issue #398；同日按 PR #400 审查意见补充恢复拦截持久化失效/复位准备标记、可信强阻塞严格筛选与截断总数标注、尾斜杠目录校验与异常 `words`/`excess` 补齐。 |
