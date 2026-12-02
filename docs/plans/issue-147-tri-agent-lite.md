# 用 tri-agent:lite 标签驱动轻量通道，替代模板正文提示

> 版本 v1.49.0 · 更新日期 2026-12-02 · 状态：待实施
> 关联议题：Relates to #147

## 1. 问题与目标

### 1.1 现状与痛点

当前 Issue 自动接力（`scripts/ci/tri-agent-auto.mjs` 的 `issue_to_design` 节点）在启用时通过 `.github/tri-agent.json` 中的 `automation.issue_to_design.respect_skip_design_hint` 控制是否进入轻量通道：当该开关为 `true` 时，脚本用 `wantsLite(issue.body)` 解析 Issue 正文的 `### 建议起始阶段` 小节，仅当该节内容精确等于「需求已明确，可直接开发」时派发 `implement_code` + `skip_design=true`。

这一机制存在六项明显缺陷：

1. **脆弱易静默失效**：正文属于自由编辑文本，多余空格、换行变化、模板改版或重复同名小节都会导致匹配静默失败；
2. **无事件联动**：编辑 Issue 正文不会触发 `tri-agent-auto.yml` 监听的 `issues: [opened, labeled]` 事件，通道选择容易与最新意图脱节；
3. **不可检索与统计**：无法按正文片段在 GitHub 列表/看板中稳定筛选或统计轻量通道需求；
4. **审计粒度弱**：正文修改在时间线上仅记录为 `edited`，不如标签变更事件清晰可溯源；
5. **权限边界不匹配**：任何拥有 Issue 编辑权限的用户均可修改正文提示，权限弱于需要 triage/write 权限的仓库标签；
6. **双事实来源**：与既有 `tri-agent:start` 标签启动闸门并存，维护者需同时关注标签与正文两处状态。

### 1.2 目标与可量化成功标准

将 Issue 自动接力的轻量通道判定从「模板正文提示 + `respect_skip_design_hint` 开关」切换为「仓库标签单一事实来源」：

- `tri-agent:start` 继续作为唯一启动闸门；
- 仅存在 `tri-agent:start` 时，100% 派发 `tri-agent-dev.yml` 的 `action=draft_design`（不传 `skip_design`）；
- 同时存在 `tri-agent:start` 与 `tri-agent:lite` 且 `require_design_paths` 契约有效时，100% 派发 `action=implement_code` + `skip_design=true`；
- 仅存在 `tri-agent:lite`（无 `tri-agent:start`）时，0 次派发、0 条登记评论，并输出明确 skip 原因；
- 正文含「需求已明确，可直接开发」但无 `tri-agent:lite`（即使配置残留旧字段 `respect_skip_design_hint: true`）时，100% 走标准 `draft_design`，绝不误入轻量；
- 模板与文档不再暗示正文选项会自动生效；`npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；仓库建好 `tri-agent:lite` 标签后真实 Issue 打标可命中预期分支。

## 2. 范围与非目标

### 2.1 本次做什么

1. **`scripts/ci/tri-agent-auto.mjs`**：
   - 移除基于 `issue.body` 的 `wantsLite` 判定及对 `respect_skip_design_hint` 的读取；
   - 以固定契约常量 `LITE_LABEL = 'tri-agent:lite'` 结合实时读取的 `issue.labels` 决定通道，保持 `rule.trigger_label`（`tri-agent:start`）为唯一启动事件与启动闸门；
   - 补强标签配置异常、标签数据异常与 `require_design_paths` 缺失/无效时的 Fail-Safe 跳过逻辑；
   - 保留作者白名单、无已合并方案、无打开的设计/代码 PR、暂停开关（`TRI_AGENT_AUTO_PAUSED`）与一次性登记评论（`<!-- tri-agent-auto:issue_to_design -->`）等全部既有条件。
2. **`.github/tri-agent.json`**：
   - 从 `automation.issue_to_design` 中移除 `respect_skip_design_hint`，不新增其他自动接力配置项，保持 `enabled: false` 与其他节点不变。
3. **`.github/ISSUE_TEMPLATE/feature-request.yml`**：
   - 移除 `id: phase_hint`（「建议起始阶段」）下拉框，并在顶部非权威说明中写明默认标准方案通道、轻量通道由维护者通过标签或手动入口触发。
4. **`test/tri-agent-auto.test.js`**：
   - 用完整标签判定矩阵、正文提示回归、实时标签核对、Fail-Safe 异常用例及配置/模板静态契约断言替代旧正文提示单测。
5. **`docs/tri-agent-dev-workflow.md`**：
   - 更新自动接力条件表、标签创建规范（名称、颜色建议与打标顺序）、手动入口说明及迁移说明。
6. **版本与变更记录同步（代码落地阶段）**：
   - 按项目规则同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（建议升 patch：`v1.49.0` → `v1.49.1`）及已变更的 `docs/tri-agent-dev-workflow.md` 头部版本日期。

### 2.2 本次不做什么（非目标）

- 不修改轻量通道的 `require_design_paths` 红线清单、双审门禁（`check-tri-agent-gate.mjs`）、CI 规则和自动修订上限（`max_auto_revisions: 2`）；
- 不修改 `design_merge_to_code` 与 `code_merge_to_deploy` 的任何触发条件、高风险路径拦截与部署范围核验逻辑；
- 不修改 `.github/workflows/tri-agent-auto.yml` 或 `.github/workflows/tri-agent-dev.yml`；
- 不做数据库迁移，不引入任何新依赖，不触碰 `src/` 或 `discuss/`；
- 不由代码自动创建、修改或删除仓库标签（标签由维护者在 GitHub Settings → Labels 维护，文档给出名称与颜色建议）；
- 不为历史旧 Issue 回填标签；旧 Issue 未带 `tri-agent:lite` 时继续按标准方案流程处理。

## 3. 现状与约束

### 3.1 相关模块与数据流

```mermaid
flowchart LR
  EV["GitHub issues 事件<br/>opened / labeled"] --> WF[".github/workflows/tri-agent-auto.yml<br/>按 Issue 串行 · 仅检出 main"]
  WF --> AUTO["scripts/ci/tri-agent-auto.mjs<br/>handleAutomation()"]
  AUTO -->|"1. 校验 paused / 仓库 / enabled / trigger_label<br/>2. labeled 事件预筛 event.label === trigger_label"| API["GitHub API<br/>getIssue(number)"]
  API -->|"3. 复核 open、非 PR、allowed_authors<br/>4. 校验实时 issue.labels 合法且含 trigger_label<br/>5. 检查无已合并方案且无打开 design/feat/fix PR"| DEC{"实时 labels 是否含<br/>tri-agent:lite ?"}
  DEC -->|"否"| STD["dispatchOnce → tri-agent-dev.yml<br/>action=draft_design"]
  DEC -->|"是 + require_design_paths 有效"| LITE["dispatchOnce → tri-agent-dev.yml<br/>action=implement_code, skip_design=true"]
  DEC -->|"是 + require_design_paths 缺失/无效"| SKIP["skipped（不登记、不派发）"]
```

- **事件入口**：`.github/workflows/tri-agent-auto.yml` 监听 `issues: { types: [opened, labeled] }`，使用 `concurrency.group = tri-agent-auto-${{ github.event_name }}-${{ github.event.issue.number || github.event.pull_request.number }}`（`cancel-in-progress: false`），同一 Issue 的 `opened` 与多次 `labeled` 事件严格串行执行，只检出 `main` 分支，权限为 `contents: read`、`issues: write`、`pull-requests: write`、`actions: write`、`statuses: read`。
- **调度目标**：`.github/workflows/tri-agent-dev.yml` 已暴露 `action`（`draft_design` / `implement_code` / `review_pr`）与布尔参数 `skip_design`（默认 `false`），本次无需改动工作流定义。

### 3.2 权限、安全与兼容性边界

- **两级权限防线**：仓库标签需要 triage/write 权限，外部提交者无法自行添加 `tri-agent:start` 或 `tri-agent:lite`；`automation.issue_to_design.allowed_authors` 继续作为第一道身份闸门，即使维护者给非白名单作者的 Issue 打了标签也不会自动派发。
- **控制面路径约束（关键实施约束）**：`scripts/ci/tri-agent-control.mjs` 的 `FORBIDDEN_CODE_PATHS` 无条件禁止自动 Code Builder 修改 `.github/` 与 `scripts/ci/`（无论标准通道还是轻量通道，可信 `publish` 步骤都会以「禁止自动修改控制面或敏感路径」拒绝）。因此本方案合并后，**代码实现须由维护者在普通人工分支完成并提 PR**，不走自动 Code Builder；且因当前 `.github/tri-agent.json` 中 `design_merge_to_code.enabled` 为 `true`，合并本 Design PR 时自动接力会尝试派发一次 `implement_code` 并在发布校验被拒（不修改 `main`），维护者可在合并本 Design PR 前按需临时开启 `TRI_AGENT_AUTO_PAUSED=true` 避免一次无效 Runner 调度。
- **兼容性**：仓库当前 `automation.issue_to_design.enabled` 为 `false`，且 `respect_skip_design_hint` 为 `false`，无在途自动接力依赖正文提示；移除 `respect_skip_design_hint` 后，旧配置若保留该字段将被代码忽略而非报错。
- **订阅与部署边界**：无新增模型调用或部署流程改动，不改变 `deploy.yml` 及生产健康核验/回滚边界。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键符号 / 配置项 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `scripts/ci/tri-agent-auto.mjs` | `handleAutomation`、`liteAvailable`、`wantsLite`（移除）、新增模块常量 `LITE_LABEL` 与标签校验辅助逻辑 | `test/tri-agent-auto.test.js` |
| 已有（修改） | `.github/tri-agent.json` | `automation.issue_to_design`（移除 `respect_skip_design_hint`） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `.github/ISSUE_TEMPLATE/feature-request.yml` | 顶部 `markdown` 说明、移除 `id: phase_hint` 下拉项 | `test/tri-agent-auto.test.js` |
| 已有（修改） | `test/tri-agent-auto.test.js` | `fixture`、`testConfig`、Issue 接力与轻量通道回归用例、配置/模板静态断言 | `test/tri-agent-auto.test.js` |
| 已有（修改） | `docs/tri-agent-dev-workflow.md` | §1 环节表、§1.1 轻量通道、§1.2 自动接力条件表/标签与迁移说明 | `test/version.test.js`（文档头部版本检查） |
| 已有（只读参考） | `.github/workflows/tri-agent-auto.yml` | `on.issues`、`concurrency`、`jobs.dispatch` | `test/tri-agent-auto.test.js` |
| 已有（只读参考） | `scripts/ci/tri-agent-control.mjs` | `FORBIDDEN_CODE_PATHS`、`checkLitePaths`、`findPlanFile` | `test/tri-agent-gate.test.js` |
| 已有（代码阶段同步版本） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 版本号与变更记录 | `test/version.test.js` |

（本次无拟新增源码文件或新测试文件。）

### 4.2 `scripts/ci/tri-agent-auto.mjs` 契约与改动设计

1. **固定标签常量与配置校验（不新增配置键）**：
   - 在模块顶部定义 `const LITE_LABEL = 'tri-agent:lite';`。
   - 校验 `rule.trigger_label` 必须为非空字符串、无首尾空白（`rule.trigger_label === rule.trigger_label.trim()`），且忽略大小写后不得等于 `LITE_LABEL`（防止误将启动标签配成 `tri-agent:lite` 导致单标签绕过启动闸门）。不满足时直接返回 `skipped('启动标签配置缺失或无效')`。
   - 完全移除 `wantsLite(body)`，不再读取 `rule.respect_skip_design_hint` 与 `issue.body`。

2. **事件级预筛（`issues: labeled`）**：
   - 仅 `event.action === 'opened'` 或 `event.action === 'labeled'` 进入 `issue_to_design` 分支。
   - 当 `event.action === 'labeled'` 且 `event.label?.name !== rule.trigger_label` 时立即跳过，不发起后续写操作：
     - 若 `event.label?.name === LITE_LABEL`，返回 `skipped('事件未命中启动标签（仅 tri-agent:lite 不会启动）')`；
     - 否则返回 `skipped('事件未命中启动标签')`。
   - 由此确保 `tri-agent:start` 仍是唯一启动事件闸门：单独打 `tri-agent:lite` 不会启动；先打 `tri-agent:start` 触发标准方案并登记后，再补打 `tri-agent:lite` 也会在事件预筛（及一次性登记）被跳过，不会改道或重派。

3. **实时 Issue 标签读取与 Fail-Safe 校验**：
   - 沿用 `eligibleIssue(api, number)` 重新向 GitHub API 读取当前 Issue 记录，不采信事件载荷中可能过期的 `event.issue.labels`。
   - 保持 `issue.state === 'open'`、`!issue.pull_request`、`allowed(rule.allowed_authors, issue.user?.login)` 校验不变。
   - 对实时 `issue.labels` 做结构校验：若 `!Array.isArray(issue.labels)` 或存在任意非对象 / `typeof item.name !== 'string'` 的异常元素，返回 `skipped('Issue 标签列表无效，已跳过自动接力')`（Fail-Safe，绝不忽略异常或静默放行）。
   - 标签名采用与既有 `trigger_label` 一致的精确字符串匹配（`===`），避免大小写或拼写模糊匹配导致误入轻量：
     - `hasStart = issue.labels.some((item) => item.name === rule.trigger_label)`
     - `hasLite = issue.labels.some((item) => item.name === LITE_LABEL)`
   - 若 `!hasStart`：
     - 当 `hasLite` 为真时返回 `skipped('Issue 当前没有启动标签（仅 tri-agent:lite 不会启动）')`；
     - 否则返回 `skipped('Issue 当前没有启动标签')`。

4. **既有冲突检查与轻量红线配置校验**：
   - 保持 `findPlan(number) || await hasOpenPipelinePr(api, number, ['design', 'code'])` 检查不变。
   - 收紧 `liteAvailable(config)`：要求 `config.require_design_paths` 为非空数组，且每项均为非空、无首尾空白、不以 `/` 开头、不含 `\`、不含 `..` 路径段的相对路径字符串（与 `deployPatterns` 及 `tri-agent-control.mjs` 的 `checkLitePaths` 规则一致）。
   - 当 `hasLite` 为真且 `!liteAvailable(config)` 时，返回 `skipped('require_design_paths 配置缺失或无效，已跳过轻量通道派发')`：既不在缺少红线规则时放行轻量，也不静默消耗一次性登记去跑 `draft_design`，等待维护者修正配置后重试。
   - 当 `hasLite` 为假（仅 `tri-agent:start`）时，正常派发标准 `draft_design`，不依赖 `liteAvailable(config)`。

5. **派发契约矩阵（经由既有 `dispatchOnce`）**：

| 实时标签状态 | `require_design_paths` | `action` 事件条件 | 结果与派发参数 |
|---|---|---|---|
| 仅 `tri-agent:start` | 任意 | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'draft_design' }` |
| `tri-agent:start` + `tri-agent:lite` | 有效 | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'implement_code', skip_design: 'true' }` |
| `tri-agent:start` + `tri-agent:lite` | 缺失或无效 | `opened` 或 `labeled(tri-agent:start)` | `skipped`: 配置异常跳过，不写登记评论 |
| 仅 `tri-agent:lite` | 任意 | `opened` 或 `labeled(tri-agent:lite)` | `skipped`: 明确说明缺少启动标签/不能单独启动 |
| 含 `tri-agent:start` 但正文有旧提示、无 `tri-agent:lite` | 有效 | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'draft_design' }`（不含 `skip_design`） |
| 任意标签，`labeled` 事件标签非 `tri-agent:start` | 任意 | `labeled(other / tri-agent:lite)` | `skipped`: 事件未命中启动标签 |

6. **并发与打标顺序不变量**：
   - 同一 Issue 创建时同时附带 `tri-agent:start` 和 `tri-agent:lite`，GitHub 会连续触发 `opened` 与两个 `labeled` 事件；工作流按 Issue 串行排队，首条有效事件读取实时标签并写入 `<!-- tri-agent-auto:issue_to_design -->` 登记后派发一次轻量开发，后续事件在预筛或 `hasReceipt` 处跳过。
   - 先打 `tri-agent:lite` 再打 `tri-agent:start`：首次 `labeled(tri-agent:lite)` 跳过（不登记），随后 `labeled(tri-agent:start)` 读取实时标签同时看到两个标签，派发轻量开发。
   - 先打 `tri-agent:start` 再打 `tri-agent:lite`：首次立即登记并派发 `draft_design`，后续打 `tri-agent:lite` 跳过且不重派。
   - 若事件排队期间标签被移除，因每次均重新调用 `api.getIssue(number)`，始终以执行时刻的真实标签集合裁决。

### 4.3 `.github/tri-agent.json` 改动

移除 `automation.issue_to_design.respect_skip_design_hint`，保持其余全部字段不变：

```json
    "issue_to_design": {
      "enabled": false,
      "allowed_authors": ["zxq1002"],
      "trigger_label": "tri-agent:start"
    },
```

### 4.4 `.github/ISSUE_TEMPLATE/feature-request.yml` 改动

- 删除 `id: phase_hint`（`label: 建议起始阶段`）整个 `dropdown` 块，避免维护者与提交者误以为模板下拉会影响自动化路由。
- 在文件顶部的 `type: markdown` 提示段落中补充简明说明：默认走「先方案后开发」标准通道；是否跳过方案进入轻量通道仅由维护者通过标签（同时具备 `tri-agent:lite` 与 `tri-agent:start`）或手动触发 `tri-agent-dev.yml`（`skip_design=true`）决定，Issue 正文不触发轻量通道；涉及 `require_design_paths` 高风险路径的需求必须先走标准方案 PR。

### 4.5 `docs/tri-agent-dev-workflow.md` 改动

1. **§1 与 §1.1 轻量通道适用范围**：补充说明自动接力通过 `tri-agent:start` + `tri-agent:lite` 标签进入轻量，与手动 `gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=<N> -f skip_design=true` 入口并列且共用同一红线与双审门禁。
2. **§1.2 配置阶段自动接力**：
   - 更新触发条件表的 `issue_to_design` 行：移除 `respect_skip_design_hint` 与正文选项描述，改为明确说明标签矩阵（仅 `tri-agent:start` 走 `draft_design`、`tri-agent:start` + `tri-agent:lite` 走 `implement_code` + `skip_design=true`、仅 `tri-agent:lite` 不启动、正文提示不生效）。
   - 新增「标签规范与打标顺序」简表：
     - `tri-agent:start`（建议颜色 `#0E8A16`，说明：启动三工具自动接力；唯一启动闸门）
     - `tri-agent:lite`（建议颜色 `#1D76DB`，说明：与 `tri-agent:start` 同时存在时走轻量通道；单独使用不启动）
     - 明确标签名须精确使用小写，由维护者在仓库 Settings → Labels 手工创建，代码不自动建删；走轻量通道时须先加 `tri-agent:lite` 再加 `tri-agent:start`（或建单时同时附加），先加 `tri-agent:start` 后再补 `tri-agent:lite` 不会改道。
   - 新增简短「迁移说明」：说明 `respect_skip_design_hint` 已移除且不再读取，旧 Issue 正文里的「需求已明确，可直接开发」不再生效且不回填标签；旧 Issue 若确需轻量，在未登记自动接力前补打 `tri-agent:lite` 再打 `tri-agent:start`，或直接使用手动入口 `skip_design=true`。

## 5. 测试与验收

### 5.1 自动化测试（`test/tri-agent-auto.test.js`）与验收条件映射

| # | Issue 验收条件 | 自动化单测 / 检查方式 |
|---|---|---|
| 1 | 仅 `tri-agent:start`：派发 `tri-agent-dev.yml` 的 `action=draft_design` | `test/tri-agent-auto.test.js`：覆盖 `opened` 与 `labeled(tri-agent:start)` 两种事件，断言 `inputs` 精确等于 `{ issue_number: '131', action: 'draft_design' }` 且无 `skip_design` |
| 2 | `tri-agent:start` + `tri-agent:lite`：派发 `action=implement_code` 且 `skip_design=true` | `test/tri-agent-auto.test.js`：覆盖 `opened`、`labeled(tri-agent:start)` 及「先 `labeled(tri-agent:lite)`（跳过不登记）→ 再 `labeled(tri-agent:start)`」场景，断言 `inputs` 精确等于 `{ issue_number: '131', action: 'implement_code', skip_design: 'true' }` |
| 3 | 仅 `tri-agent:lite`：不派发，并给出明确的 skip 原因 | `test/tri-agent-auto.test.js`：覆盖 `opened`（实时仅 `tri-agent:lite`）与 `labeled(tri-agent:lite)` 两种事件，断言 `outcome === 'skipped'`、消息明确提示缺少启动标签/不能单独启动、`calls` 为空且 `comments.size === 0` |
| 4 | 正文含「可直接开发」但没有 `tri-agent:lite`：不派发轻量，仍按标准设计 | `test/tri-agent-auto.test.js`：Issue 正文含完整旧模板小节 `### 建议起始阶段\r\n\r\n需求已明确，可直接开发`，同时在配置注入残留字段 `respect_skip_design_hint: true`，断言仍派发 `draft_design` 且 `skip_design === undefined` |
| 5 | 作者白名单、无 `tri-agent:start`、已有方案或打开的设计/代码 PR、`TRI_AGENT_AUTO_PAUSED=true`、已登记过自动接力：行为与现状一致 | 保留 `test/tri-agent-auto.test.js` 既有断言，并补充 `tri-agent:start` + `tri-agent:lite` 登记后重放（含后续再收到 `labeled` 事件）跳过断言；同时覆盖 `design_merge_to_code` 与 `code_merge_to_deploy` 全部既有测试 |
| 6 | 失败安全与实时核对（对应约束与风险） | `test/tri-agent-auto.test.js`：新增断言——① `tri-agent:start` + `tri-agent:lite` 但 `require_design_paths` 缺失/空数组/非法路径时跳过且不登记；② `issue.labels` 非数组或含非法条目时跳过；③ `trigger_label` 缺失/含空白/误配为 `tri-agent:lite` 时跳过；④ 大小写不匹配标签（如 `Tri-Agent:Lite`）不误入轻量；⑤ 事件携带旧标签但 `getIssue` 实时标签已变更时以实时标签为准 |
| 7 | 单测与三项自检通过；文档与模板不再暗示正文提示自动生效 | ① `test/tri-agent-auto.test.js` 增加静态断言校验 `.github/tri-agent.json` 不含 `respect_skip_design_hint` 且 `automation.issue_to_design` 无新增配置键、`.github/ISSUE_TEMPLATE/feature-request.yml` 不含 `id: phase_hint` 与「需求已明确，可直接开发」；② 运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0 |
| 8 | 在仓库创建 `tri-agent:lite` 标签后，实际 Issue 打标签能触发预期分支 | 见 §5.2 人工核验步骤 |

### 5.2 人工核验步骤（代码 PR 合并后）

1. 在 GitHub 仓库 **Settings → Labels** 确认已存在 `tri-agent:start`（如 `#0E8A16`），并手动新建精确小写的 `tri-agent:lite` 标签（建议颜色 `#1D76DB`）。
2. 在新建或测试 Issue 上验证模板渲染（已无「建议起始阶段」下拉框，顶部说明与文档口径一致）。
3. 若仓库启用 `automation.issue_to_design.enabled = true`（或在隔离测试仓启用）进行端到端演练：
   - 场景 A：仅打 `tri-agent:lite` → 查看 `tri-agent-auto` 运行日志，确认输出明确 skip 原因且未写入登记评论、未派发 `tri-agent-dev.yml`；
   - 场景 B：再补打 `tri-agent:start` → 确认派发 `tri-agent-dev.yml`（`action=implement_code`、`skip_design=true`）并写入登记评论；
   - 场景 C：另取一测试 Issue，正文手写「需求已明确，可直接开发」，仅打 `tri-agent:start` → 确认派发 `draft_design`（未误入轻量）。

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解策略 |
|---|---|---|
| 维护者先打 `tri-agent:start` 再补打 `tri-agent:lite` | 首次已登记并派发 `draft_design`，补打 `tri-agent:lite` 不会改道 | 在 `docs/tri-agent-dev-workflow.md` 与 Issue 模板说明中明确先打 `tri-agent:lite` 再打 `tri-agent:start`（或建单同时附带）；若误触发可取消该运行后用手动入口 `skip_design=true` |
| 仓库未创建 `tri-agent:lite` 或大小写拼错（如 `Tri-Agent:Lite`） | 无法打标或无法命中精确匹配，请求按标准 `draft_design` 派发 | 遵循 Fail-Safe：绝不静默降级为轻量；文档明确要求精确小写名称并在上线前按 §5.2 核验 |
| `.github/tri-agent.json` 中 `require_design_paths` 被误清空或写错 | 若仍派发轻量将失去高风险路径保护 | 校验到 `hasLite && !liteAvailable(config)` 时直接跳过并输出原因，不消耗一次性登记；且下游 `tri-agent-control.mjs` `checkLitePaths` 仍有第二道发布拦截 |
| 合并本 Design PR 时触发 `design_merge_to_code` 自动派发 `implement_code` | 因改动命中 `FORBIDDEN_CODE_PATHS`（`scripts/ci/`、`.github/`），自动 Builder 补丁会在 `publish` 被拒，浪费一次 Runner 调度 | 合并前可临时将仓库变量 `TRI_AGENT_AUTO_PAUSED` 设为 `true`，或在代码阶段直接由维护者人工分支实现并提 PR |

### 6.2 回滚边界

- 本改动仅涉及 CI 控制脚本、仓库配置、Issue 模板、单测与文档，无运行时服务改动、无数据库迁移、无依赖变化。
- 回滚方式：直接 `git revert` 代码合并提交即可完整恢复至正文提示机制；对已派发或已合并的 PR 无破坏性影响。仓库已创建的 `tri-agent:lite` 标签可保留，不影响回滚后逻辑。

### 6.3 需要维护者确认的假设

1. **模板处理方式**：Issue 范围允许「改为非权威说明，或移除该下拉」。本方案选择**直接移除 `phase_hint` 下拉**并在顶部说明中写清标签规则，以彻底消除双事实来源；如维护者希望保留非必填下拉供人工备注，可在方案评审时提出调整。
2. **`require_design_paths` 异常时的策略**：当 Issue 同时带 `tri-agent:start` + `tri-agent:lite` 但 `require_design_paths` 缺失或非法时，本方案采用**跳过不登记并输出原因**（符合「配置异常时宁可跳过」且不误占一次性登记），而非静默回退为 `draft_design`。
3. **版本升位口径**：本次属于现有自动接力触发方式优化（`issue_to_design.enabled` 仍默认 `false`，无业务运行时变更），实施计划建议按 **patch**（`v1.49.0` → `v1.49.1`）升位；如维护者倾向按 `minor` 升位，可在代码阶段调整版本号。
4. **代码阶段执行方式**：因改动文件命中 `FORBIDDEN_CODE_PATHS`（`.github/`、`scripts/ci/`），代码阶段须由维护者人工分支提交 PR，并在合并本 Design PR 时留意 `design_merge_to_code` 自动接力（可按需临时开启 `TRI_AGENT_AUTO_PAUSED=true`）。

## 7. 实施顺序

鉴于改动文件均位于控制面（`scripts/ci/` 与 `.github/`），由维护者在普通人工分支（如 `chore/issue-147-tri-agent-lite`）按以下小步顺序实施并提交 PR（PR 正文使用 `Relates to #147`）：

1. **调整自动接力逻辑（`scripts/ci/tri-agent-auto.mjs`）**：
   - 新增 `LITE_LABEL = 'tri-agent:lite'`；
   - 移除 `wantsLite` 与 `respect_skip_design_hint` 读取；
   - 增加 `trigger_label` 合法性校验、实时 `issue.labels` 合法性校验、收紧 `liteAvailable(config)`，并按标签矩阵派发或跳过。
2. **清理配置与 Issue 模板（`.github/tri-agent.json`、`.github/ISSUE_TEMPLATE/feature-request.yml`）**：
   - 从 `.github/tri-agent.json` 的 `automation.issue_to_design` 移除 `respect_skip_design_hint`；
   - 从 `.github/ISSUE_TEMPLATE/feature-request.yml` 移除 `id: phase_hint` 下拉并在顶部 `markdown` 补充标签与手动入口说明。
3. **更新与补齐回归测试（`test/tri-agent-auto.test.js`）**：
   - 替换旧正文提示单测为完整标签判定矩阵、正文提示回归、实时标签回查、Fail-Safe 配置/标签异常用例及 `.github/tri-agent.json` / `feature-request.yml` 静态契约断言。
4. **同步工作流文档与项目版本**：
   - 更新 `docs/tri-agent-dev-workflow.md`（§1、§1.1、§1.2 的条件表、标签创建建议、打标顺序与迁移说明，并同步该文档头部版本与日期）；
   - 按 patch 升位（或按维护者确认口径）同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`。
5. **本地与 CI 验证及手工标签收口**：
   - 本地执行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过后提交 PR；
   - PR 合并后在 GitHub Settings → Labels 创建 `tri-agent:lite` 标签，并按 §5.2 完成真实 Issue 核验。
