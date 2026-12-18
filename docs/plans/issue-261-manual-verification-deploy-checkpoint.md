# Issue #261 设计：人工核验迁至部署前检查点

> 版本 v1.67.0 · 更新日期 2026-12-18 · 状态：已实施（随代码 PR 提交）

Relates to #261

## 1. 问题与目标

当前三工具双审将无法由 Builder 在代码阶段补齐的人工实机证据当作 PR 合并阻塞：Reviewer 以旧人工核验前缀写入 `blocking`，归档停止自动修订并保留门禁阻塞，维护者必须补齐 Issue 正文后反复触发 `review_pr`。但这类证据多数只能在合并后的部署前由维护者实机确认，阻塞 PR 合并造成无效双审等待。

目标：

- 实现与自动化测试完备时，缺少部署前人工实机证据只作为非阻塞 `suggestions` 供维护者可见，不再计入 `blocking`、不影响 `verdict=APPROVE`、`tri-agent-gate` 或自动合并；
- 在 `deploy.yml` 的任何构建与生产变更前设置独立只读 `precheck` 检查点，以 Issue 侧单一结构化确认信号判定是否存在待人工核验项；
- 保留显式强制跳过入口并留下可审计记录；免部署自动关单前同样保持未确认 Issue 打开；
- 清理旧前缀分流与通知，避免新旧两套判定并存，且旧前缀不能再绕过普通阻塞判定。

## 2. 范围与非目标

本次只改控制面提示词、Issue 模板、CI 脚本、`deploy.yml`、相关测试与文档/版本。

- 不修改站点业务代码、数据库迁移、依赖、镜像指纹、第三方订阅或 `deploy/deploy.sh` 的发布/回滚内部流程。
- 不放宽普通代码缺陷、自动化测试缺失/不可信、契约或安全/权限问题的评审阻塞标准。
- 不恢复生产自动部署；强制跳过只能由有仓库部署权限的维护者通过 `main` 上 `workflow_dispatch` 显式启用，不接受 PR 内容、机器人或自动接力输入。

## 3. 现状与设计约束

- Reviewer 回执固定 `schema: 2`，`blocking` / `suggestions` 均为 `{ location, detail }` 数组；不新增兼容性破坏字段。
- 归档、断点续做与设计补修共用回执分类；旧实现通过 `detail.trim().startsWith('…')` 的旧人工核验前缀分流，导致任一自定义前缀可豁免自动修订与门禁阻塞。
- `deploy.yml` 为 `workflow_dispatch` 手动入口，校验实时 `main` 与 `target_sha`；`deploy` Job 应有最小权限，人工核验审计所需的 `issues: write` 仅放在轻量前置 Job。
- 现有部署后自动发现依赖 `deploy` Job 输出的 `previous_accepted_sha`，在部署前不可用。受信模型下生产发布仅经 `deploy.yml`，成功 `deploy` Job 的 `head_sha` 即当次已验收提交，可经 Actions API 只读查询，无需读取生产凭据或执行生产操作。

## 4. 方案设计

### 4.1 定位清单

| 类型 | 文件 | 关键点 | 测试 |
| --- | --- | --- | --- |
| 修改 | `.github/prompts/review-code.md`、`review-design.md`、`design.md` | 人工实机证据归入 `suggestions`，旧前缀失效 | `test/deploy-precheck.test.js` 静态断言、现有渲染测试 |
| 修改 | `.github/ISSUE_TEMPLATE/feature-request.yml` | 「维护者预核验」段要求使用 Markdown 复选框 | `test/deploy-precheck.test.js` |
| 修改 | `scripts/ci/tri-agent-lib.mjs` | 新增 `parseManualVerification`（零依赖） | `test/deploy-precheck.test.js` |
| 修改 | `scripts/ci/tri-agent-control.mjs`、`scripts/ci/tri-agent-notify.mjs`、`.github/workflows/tri-agent-dev.yml` | 移除旧前缀分流、旧待核验输出与通知 | `test/tri-agent-gate.test.js`、`test/tri-agent-ci-deps.test.js` |
| 新增 | `scripts/ci/deploy-precheck.mjs` | 结构化判定、只读基线定位、强制跳过审计 | `test/deploy-precheck.test.js` |
| 修改 | `.github/workflows/deploy.yml` | 独立 `precheck` Job、`deploy` 依赖、显式跳过输入 | `test/deploy-precheck.test.js` |
| 修改 | `scripts/ci/tri-agent-auto.mjs` | 免部署关单前复用结构化判定 | `test/tri-agent-auto.test.js` |
| 修改 | `docs/tri-agent-dev-workflow.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md` | 流程与版本同步 | `npm run check:pre-merge`、`test/version.test.js` |

### 4.2 评审与归档解耦

- 提示词要求 Reviewer 对仅缺部署前实机证据的项目只写 `suggestions`，给出核验步骤、环境与预期结果；普通缺陷/测试缺失/安全问题仍写 `blocking`。
- `tri-agent-control.mjs` 删除旧前缀判定与过滤，归档 `canRevise` 直接以 `blockingTotal > 0` 决定，修订请求携带全部 `blocking`；断点续做与设计补修同样不例外。`summary.json`、GitHub 输出与工作流移除旧待核验状态字段，通知模块删除旧待核验通知类别。
- 保持 `schema: 2` 和门禁逻辑不变：有阻塞即 `REQUEST_CHANGES`，旧前缀与其他阻塞同等待遇。

### 4.3 单一结构化确认信号

`parseManualVerification(body)` 只扫描 Issue 中以「维护者预核验」开头的段落（匹配 `维护者预核验` 后接结尾、空白、`:`/`：` 或 `(`/`（`；下一同级或更高级标题结束段落；独立加粗行 `**维护者预核验…**` 同样作为段落起点，允许标题与括号间带空格）：

- 段落内存在未勾选 Markdown 任务项（`- [ ]` / `* [ ]` / `+ [ ]`）即 `pending=true`，保留未勾选文本用于摘要与审计；已勾选支持 `[x]` 与 `[X]`；
- 无该段、段内无复选框或自由文本写“无”均 `pending=false`；
- 任意缩进（含列表子项 4 空格与 Tab）均计数；仅排除围栏代码块与空行后（或同一缩进块延续）的缩进 ≥4 代码块示例，以及 HTML 注释（未闭合注释只忽略标记行本身，不吞掉后续内容）；
- 段内水平分割线 / Setext 下划线不截断段落；其他段落（例如验收条件清单）中的复选框不参与判定，避免误拦；
- 不解析自由文本状态；确认态统一保存在 Issue 正文。

### 4.4 部署前置检查点

- `deploy.yml` 新增 `precheck` Job（`ubuntu-latest`，`timeout-minutes: 10`，`permissions: contents: read / issues: write / pull-requests: read / actions: read`，Checkout `fetch-depth: 0` 且不持久化凭据）；`deploy` 增加 `needs: precheck`，保持 `permissions: contents: read`，未新增任何生产凭据读取。
- `deploy-precheck.mjs` 在任何 `npm ci`/构建前运行：
  - `issue_numbers` 非空时解析并仅检查指定 Issue；编号无效、404、身份不符或为 PR 时失败。
  - 留空时先校验目标提交与触发提交一致，再通过只读 Actions API 分页查找同仓 `main` 上最近一次 `deploy` Job 结论为 `success` 的 `deploy.yml` 运行，取其 `head_sha` 为基线（不依赖 `verify-issues` 是否成功）；调用 `releaseCommits` 计算 `previous..target` 提交集合，并用 `discoverReleaseIssues` 复用现有已合并代码 PR 与关联 Issue 发现逻辑。无基线、API 异常、历史不完整或分页不完整时 Fail-Closed。
  - 对关联的打开 Issue 执行结构化判定；存在 `pending` 时返回非零并输出运行摘要（关联 Issue、定位方式、目标提交、逐项待确认内容及处理指引）。检查失败/拦截不写入 Issue、不设置发布阶段，`report-deploy-failure` 仅依赖 `deploy` 与 `verify-issues` 的 `failure`，故不产生生产部署故障告警。
  - 未确认项为空或全部已勾选时输出通过摘要并允许 `deploy` 继续。`skip_issue_close` 不跳过该检查点。

### 4.5 显式强制跳过与审计

- `workflow_dispatch` 新增 `skip_manual_verification`（boolean，默认 `false`）与可选 `skip_manual_verification_reason`（string，默认空），仅传给 `precheck` Job；不在 `deploy` 或自动接力链中读取。
- 启用时记录 UTC 时间、触发者（`GITHUB_ACTOR`）、运行链接、目标提交、定位方式、清理后的原因（单行、最多 500 字符）及被跳过的未确认项，写入 `GITHUB_STEP_SUMMARY`、日志，并通过 `issues: write` 仅向存在未确认项的关联 Issue 写入带 `<!-- tri-agent-deploy:manual-verification-skip:<run_id> -->` 标记的评论（运行摘要仍列出全部定位到的关联 Issue）；同一运行内重跑/重试先读评论去重并按 `run_id` 幂等；缺少运行链接/触发者或评论写入失败时仍阻断，避免静默跳过。
- 若自动基线无法定位但维护者显式启用强制跳过，审计摘要记录定位失败并继续；手工 `issue_numbers` 写错、为 PR 或读取失败时即使启用强制跳过也必须 Fail-Closed 阻断；基线确定后的关联 Issue 发现、读取或身份校验失败以及提交范围无法确认时同样阻断，不会将未知状态报告为“无”；不会伪装为已确认。
- 强制跳过不改动 `deploy` Job 的 `target_sha` 实时 `main` 核对、测试、维护/备份/切换、健康核验与回滚流程；`verify-issues` 仍执行原有健康与包含性/关单核验。

### 4.6 免部署 Issue 闭环

`tri-agent-auto.mjs` 的 `closeWithoutDeploy` 在首次写入免部署关单说明前和最终 `closeIssue` 前都调用 `parseManualVerification(latest.body)`。若存在未确认项，写入一次性 `<!-- tri-agent-auto:manual-verification-pending:<PR> -->` 提示（列出未确认项并指导勾选后人工关单），返回 `skipped`，不调用 `closeIssue`；全部勾选、无复选框或自由文本“无”时保持原关单行为。

## 5. 测试与验收

- `test/deploy-precheck.test.js`：段落/复选框解析正反例（代码块、注释、其他段、混合勾选、自由文本）、只读基线选择（跳过失败运行与当前运行、保留 deploy 成功而 verify-issues 失败的基线）、手工/自动定位、默认阻断与摘要、已确认/写“无”放行、基线/编号异常 Fail-Closed、强制跳过审计与去重、`deploy.yml` 权限/依赖/输入静态断言、提示词与旧分流清理、真实 CLI 入口对本地替身 API 的阻断/强制跳过集成。
- `test/tri-agent-auto.test.js`：免部署待人工核验保持打开、提示内容、首次评论后新增未确认项最终复核仍不关单、已勾选/无标记/仅验收清单时正常关闭。
- `test/tri-agent-gate.test.js`：旧前缀阻塞照常触发修订并进入修订请求、设计补修不豁免、达到上限按普通耗尽处理。
- `test/tri-agent-ci-deps.test.js`：将 `deploy-precheck.mjs` 纳入无 npm 依赖入口守卫。
- 本地运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。无必须由真实生产凭据或多视口完成的自动验收项。

## 6. 风险与回滚

- 若 Issue 在发布期间新增未勾选项，当前检查点不重复阻断，属于既有手动触发信任边界；被强制跳过或事后才补勾选项的 Issue 默认不会在后续部署被再次检查，需用 `issue_numbers` 手工指定复查。
- 若维护者使用本机 `deploy.sh` 而非 `deploy.yml` 破坏 Actions 基线一致性，自动发现会 Fail-Closed，可填写 `issue_numbers` 或经维护者显式强制跳过并留审计。
- 本改动可通过 `git revert` 回滚；无数据库迁移、数据库结构或生产运行态状态变更。已合并的旧运行按原脚本执行，新运行按新工作流执行。

## 7. 实施顺序

1. 共享解析器与旧前缀分流/通知清理；
2. `deploy-precheck.mjs` 与 `deploy.yml` 独立 `precheck`；
3. 免部署关单待核验保护；
4. 提示词、Issue 模板、文档与版本同步；
5. 回归测试与本地自检。
