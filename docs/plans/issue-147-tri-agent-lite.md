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

将 Issue 自动接力的轻量通道判定从「模板正文提示 + `respect_skip_design_hint` 开关」切换为「仓库标签单一事实来源」，并在**首次合格运行（`opened` 或 `labeled(tri-agent:start)`，且尚未写入自动接力登记）调用 `api.getIssue(number)` 读取实时标签的时刻**完成通道裁决：

- `tri-agent:start` 继续作为唯一启动闸门，且配置项 `automation.issue_to_design.trigger_label` 必须精确等于 `tri-agent:start`（配置为 `enhancement` 等其他值时一律明确跳过）；
- 首次合格运行调用 `getIssue` 读取到的实时标签仅含 `tri-agent:start`（无 `tri-agent:lite`）时，100% 派发 `tri-agent-dev.yml` 的 `action=draft_design`（不传 `skip_design`）；
- 首次合格运行调用 `getIssue` 读取到的实时标签同时含 `tri-agent:start` 与 `tri-agent:lite`，且 `require_design_paths` 满足与可信发布一致的字面路径契约时，100% 派发 `action=implement_code` + `skip_design=true`；
- 写入一次性登记评论（`<!-- tri-agent-auto:issue_to_design -->`）后，后续补打 `tri-agent:lite` 或重新触发 `labeled` 均不改道、不重派；
- 仅含 `tri-agent:lite`（无 `tri-agent:start`）时，0 次派发、0 条登记评论，并给出明确跳过机制与原因（`opened` 事件由脚本输出明确 skip 日志；已有 Issue 单独触发 `labeled(tri-agent:lite)` 由工作流 `jobs.dispatch.if` 预筛跳过且不抢占并发槽，脚本内保留同名预筛作纵深防御）；
- 并发保护：当 `opened` 正在执行（尚无启动标签）且 `labeled(tri-agent:start)` 排队等待期间，后续到达的非启动标签事件（如模板默认 `enhancement`、`tri-agent:lite` 或其他标签）不得挤掉待执行的 `labeled(tri-agent:start)`；
- 正文含「需求已明确，可直接开发」但无 `tri-agent:lite`（即使配置残留旧字段 `respect_skip_design_hint: true`）时，100% 走标准 `draft_design`，绝不误入轻量；
- 模板与文档不再暗示正文选项会自动生效；`npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；在受控验证仓库 `main` 启用节点后完成必做的真实打标与并发交错演练。

## 2. 范围与非目标

### 2.1 本次做什么

1. **`scripts/ci/tri-agent-auto.mjs`**：
   - 定义固定契约常量 `START_LABEL = 'tri-agent:start'` 与 `LITE_LABEL = 'tri-agent:lite'`；
   - 保留 `rule.trigger_label` 配置键并强制其值精确等于 `START_LABEL`（其他值一律明确跳过，防止误配成模板默认自动附加的 `enhancement`）；
   - 移除基于 `issue.body` 的 `wantsLite` 判定及对 `respect_skip_design_hint` 的读取；
   - 通过与 `scripts/ci/tri-agent-control.mjs` 共用的字面路径校验函数校验 `require_design_paths`，在异常时零登记、零派发；
   - 保留作者白名单、无已合并方案、无打开的设计/代码 PR、暂停开关（`TRI_AGENT_AUTO_PAUSED`）与一次性登记评论等全部既有条件与事件预筛防御。
2. **`scripts/ci/tri-agent-control.mjs`**：
   - 新增并导出共享校验函数 `isValidRequireDesignPaths(rules, options)`，统一 `tri-agent-auto.mjs` 的 `liteAvailable` 与 `checkLitePaths` 的字面路径契约（不改动 `require_design_paths` 红线目录清单及拦截语义）。
3. **`.github/workflows/tri-agent-auto.yml`**：
   - 最小调整并发入口（沿用 `.github/workflows/tri-agent-gate.yml` 的既定结构）：移除工作流顶层 `concurrency`，将 `concurrency`（`cancel-in-progress: false`）下沉至 `jobs.dispatch`，并在 `jobs.dispatch.if` 中过滤非 `opened` 且非 `tri-agent:start` 的 `issues` 标签事件，保留既有 `main` 检出、权限与登记/派发串行保障。
4. **`.github/tri-agent.json`**：
   - 从 `automation.issue_to_design` 中移除 `respect_skip_design_hint`，保留 `enabled: false`、`allowed_authors`、`trigger_label: "tri-agent:start"` 及其他节点不变，不新增其他自动接力配置项。
5. **`.github/ISSUE_TEMPLATE/feature-request.yml`**：
   - 移除 `id: phase_hint`（「建议起始阶段」）下拉框，并在顶部非权威说明中写明默认标准方案通道、轻量通道由维护者通过标签或手动入口触发，以及打标顺序说明。
6. **`test/tri-agent-auto.test.js` 与 `test/tri-agent-gate.test.js`**：
   - 更新并补齐标签判定矩阵、实时标签交错、登记后 `start → lite` 不改道、`trigger_label` 误配置（含 `enhancement`）、`require_design_paths` 非法字面路径/glob 回归，以及工作流并发入口/配置/模板静态契约断言；在 `test/tri-agent-gate.test.js` 补齐 `isValidRequireDesignPaths` 与 `checkLitePaths` 异常路径拦截测试。
7. **`docs/tri-agent-dev-workflow.md` 与代码阶段版本同步**：
   - 更新自动接力条件表、标签创建规范（名称、颜色建议与打标顺序/实时裁决语义）、手动入口说明及迁移说明；
   - 代码落地阶段按项目规则同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（建议升 patch：`v1.49.0` → `v1.49.1`）及已变更 `docs/tri-agent-dev-workflow.md` 头部版本日期。

### 2.2 本次不做什么（非目标）

- 不修改轻量通道的 `require_design_paths` 红线清单、双审门禁（`check-tri-agent-gate.mjs`）、CI 规则和自动修订上限（`max_auto_revisions: 2`）；
- 不修改 `design_merge_to_code` 与 `code_merge_to_deploy` 的任何触发条件、高风险路径拦截与部署范围核验逻辑；
- 不修改 `.github/workflows/tri-agent-dev.yml` 或 `.github/workflows/deploy.yml`（`.github/workflows/tri-agent-auto.yml` 仅调整并发入口，不改事件类型、检出分支与权限声明）；
- 主仓 `.github/tri-agent.json` 保持 `automation.issue_to_design.enabled: false`，不擅自开启主仓全自动 Issue 接力；
- 不做数据库迁移，不引入任何新依赖，不触碰 `src/` 或 `discuss/`；
- 不由代码自动创建、修改或删除仓库标签（标签由维护者在 GitHub Settings → Labels 维护，文档给出名称与颜色建议）；
- 不为历史旧 Issue 回填标签；旧 Issue 未带 `tri-agent:lite` 时继续按标准方案流程处理。

## 3. 现状与约束

### 3.1 相关模块与数据流

```mermaid
flowchart LR
  EV["GitHub issues 事件<br/>opened / labeled"] --> IF{"jobs.dispatch.if<br/>opened 或 label == tri-agent:start ?"}
  IF -->|"否（enhancement / tri-agent:lite 等）"| DROP["Workflow 过滤跳过<br/>不抢占并发槽"]
  IF -->|"是"| CONC["jobs.dispatch.concurrency<br/>按 Issue 串行 · 仅检出 main"]
  CONC --> AUTO["scripts/ci/tri-agent-auto.mjs<br/>handleAutomation()"]
  AUTO -->|"1. 校验 paused / 仓库 / enabled<br/>2. 校验 trigger_label === tri-agent:start"| API["GitHub API<br/>getIssue(number)"]
  API -->|"3. 复核 open、非 PR、allowed_authors<br/>4. 校验实时 issue.labels 合法且含 tri-agent:start<br/>5. 检查无已合并方案、无打开 PR、未写入登记"| DEC{"实时 labels 是否含<br/>tri-agent:lite ?"}
  DEC -->|"否"| STD["dispatchOnce → tri-agent-dev.yml<br/>action=draft_design"]
  DEC -->|"是 + isValidRequireDesignPaths 有效"| LITE["dispatchOnce → tri-agent-dev.yml<br/>action=implement_code, skip_design=true"]
  DEC -->|"是 + require_design_paths 缺失/无效"| SKIP["skipped（零登记、零派发）"]
```

- **事件与并发入口问题与调整**：GitHub Actions 并发组默认最多保留 1 条运行中 + 1 条待运行记录；当顶层挂 `concurrency` 时，若 `opened` 正在执行（读取到尚无 `tri-agent:start`），随后到达的 `labeled(tri-agent:start)` 进入等待队列，而再后到的普通标签事件（如 `labeled(enhancement)` 或 `labeled(tri-agent:lite)`）会按并发队列替换规则挤掉等待中的 `labeled(tri-agent:start)`，导致两次实际执行均跳过。为此本次沿用 `.github/workflows/tri-agent-gate.yml` 的既定模式，移除 `.github/workflows/tri-agent-auto.yml` 顶层 `concurrency`，改为先经 `jobs.dispatch.if` 过滤非启动标签事件，再在 `jobs.dispatch.concurrency`（`group: tri-agent-auto-${{ github.event_name }}-${{ github.event.issue.number || github.event.pull_request.number }}`，`cancel-in-progress: false`）内串行执行登记与派发。
- **调度目标**：`.github/workflows/tri-agent-dev.yml` 已暴露 `action`（`draft_design` / `implement_code` / `review_pr`）与布尔参数 `skip_design`（默认 `false`），权限与参数无需改动。

### 3.2 权限、安全与兼容性边界

- **两级权限防线**：仓库标签需要 triage/write 权限，外部提交者无法自行添加 `tri-agent:start` 或 `tri-agent:lite`；`automation.issue_to_design.allowed_authors` 继续作为身份闸门，即使维护者给非白名单作者的 Issue 打了标签也不会自动派发。
- **控制面路径约束（关键实施约束）**：`scripts/ci/tri-agent-control.mjs` 的 `FORBIDDEN_CODE_PATHS` 无条件禁止自动 Code Builder 修改 `.github/` 与 `scripts/ci/`（无论标准通道还是轻量通道，可信 `publish` 步骤都会以「禁止自动修改控制面或敏感路径」拒绝）。因此本方案合并后，**代码实现须由维护者在普通人工分支完成并提 PR**，不走自动 Code Builder；且因当前 `.github/tri-agent.json` 中 `design_merge_to_code.enabled` 为 `true`，合并本 Design PR 时自动接力会尝试派发一次 `implement_code` 并在发布校验被拒（不修改 `main`），维护者可在合并本 Design PR 前按需临时开启 `TRI_AGENT_AUTO_PAUSED=true` 避免一次无效 Runner 调度。
- **兼容性**：主仓当前 `automation.issue_to_design.enabled` 为 `false`，且 `respect_skip_design_hint` 为 `false`，无在途自动接力依赖正文提示；移除 `respect_skip_design_hint` 后，旧配置若保留该字段将被代码忽略而非报错。
- **订阅与部署边界**：无新增模型调用或部署流程改动，不改变 `deploy.yml` 及生产健康核验/回滚边界。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键符号 / 配置项 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `scripts/ci/tri-agent-auto.mjs` | `START_LABEL`、`LITE_LABEL`、`handleAutomation`、`liteAvailable`、`wantsLite`（移除） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `scripts/ci/tri-agent-control.mjs` | `isValidRequireDesignPaths`（新增共享校验）、`checkLitePaths` | `test/tri-agent-gate.test.js`、`test/tri-agent-auto.test.js` |
| 已有（修改） | `.github/workflows/tri-agent-auto.yml` | 移除顶层 `concurrency`，调整 `jobs.dispatch.if` 与 `jobs.dispatch.concurrency` | `test/tri-agent-auto.test.js` |
| 已有（修改） | `.github/tri-agent.json` | `automation.issue_to_design`（移除 `respect_skip_design_hint`，保持 `trigger_label: "tri-agent:start"`） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `.github/ISSUE_TEMPLATE/feature-request.yml` | 顶部 `markdown` 说明、移除 `id: phase_hint` 下拉项 | `test/tri-agent-auto.test.js` |
| 已有（修改） | `test/tri-agent-auto.test.js` | `fixture`、`testConfig`、标签矩阵/交错/误配置/非法路径回归、工作流与配置模板静态断言 | `test/tri-agent-auto.test.js` |
| 已有（修改） | `test/tri-agent-gate.test.js` | `isValidRequireDesignPaths` 与 `checkLitePaths` 字面路径契约与非法样例断言 | `test/tri-agent-gate.test.js` |
| 已有（修改） | `docs/tri-agent-dev-workflow.md` | §1 环节表、§1.1 轻量通道、§1.2 自动接力条件表/标签规范/迁移说明 | `test/version.test.js`（文档头部版本检查） |
| 已有（代码阶段同步版本） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 版本号与变更记录 | `test/version.test.js` |

（本次无拟新增源码文件或新测试文件。）

### 4.2 `scripts/ci/tri-agent-auto.mjs` 与 `scripts/ci/tri-agent-control.mjs` 契约设计

1. **固定标签常量与 `trigger_label` 精确校验**：
   - 在 `scripts/ci/tri-agent-auto.mjs` 顶部定义 `const START_LABEL = 'tri-agent:start';` 与 `const LITE_LABEL = 'tri-agent:lite';`。
   - 保留 `.github/tri-agent.json` 中的 `automation.issue_to_design.trigger_label` 配置键，但强制要求 `rule.trigger_label === START_LABEL`（精确全等匹配）。任何缺失、非字符串、空串、含首尾空白、大小写变体、`tri-agent:lite` 或模板默认标签 `enhancement` 等其他值，一律直接返回 `skipped('启动标签配置缺失或无效（必须精确等于 tri-agent:start）')`，不调用 `getIssue`、不写登记、不派发。
   - 完全移除 `wantsLite(body)`，不再读取 `rule.respect_skip_design_hint` 与 `issue.body`。

2. **事件级预筛（纵深防御）**：
   - 仅 `eventName === 'issues'` 且 `['opened', 'labeled'].includes(event.action)` 进入 `issue_to_design` 分支。
   - 虽然 `.github/workflows/tri-agent-auto.yml` 的 `jobs.dispatch.if` 已在调度层过滤非启动 `labeled` 事件，脚本内仍保留严格预筛：当 `event.action === 'labeled'` 且 `event.label?.name !== START_LABEL` 时立即跳过，确保直接调用 `handleAutomation` 或单元测试同样 Fail-Safe：
     - 若 `event.label?.name === LITE_LABEL`，返回 `skipped('事件未命中启动标签（仅 tri-agent:lite 不会启动）')`；
     - 否则返回 `skipped('事件未命中启动标签')`。

3. **实时 Issue 标签读取与 Fail-Safe 校验**：
   - 沿用 `eligibleIssue(api, number)` 重新向 GitHub API 读取当前 Issue 记录，不采信事件载荷中可能过期的 `event.issue.labels`。
   - 保持 `issue.state === 'open'`、`!issue.pull_request`、`allowed(rule.allowed_authors, issue.user?.login)` 校验不变。
   - 对实时 `issue.labels` 做结构校验：若 `!Array.isArray(issue.labels)` 或存在任意非对象 / `typeof item.name !== 'string'` 的异常元素，返回 `skipped('Issue 标签列表无效，已跳过自动接力')`（Fail-Safe，绝不忽略异常或静默放行）。
   - 标签名采用精确字符串匹配（`===`），避免大小写或拼写模糊匹配导致误入轻量：
     - `hasStart = issue.labels.some((item) => item.name === START_LABEL)`
     - `hasLite = issue.labels.some((item) => item.name === LITE_LABEL)`
   - 若 `!hasStart`：
     - 当 `hasLite` 为真时返回 `skipped('Issue 当前没有启动标签（仅 tri-agent:lite 不会启动）')`；
     - 否则返回 `skipped('Issue 当前没有启动标签')`。

4. **共享 `require_design_paths` 字面路径契约校验（派发侧与可信发布侧完全对齐）**：
   - 为避免派发侧放行而发布侧拒绝（或反之，导致保护目录漏检且消耗一次性登记），在 `scripts/ci/tri-agent-control.mjs` 新增并导出 `isValidRequireDesignPaths(rules, { getPathType } = {})`，由 `tri-agent-auto.mjs` 的 `liteAvailable(config, cwd)` 与 `tri-agent-control.mjs` 的 `checkLitePaths(cwd, baseBranch, stagedChanges)` 共用：
     1. **数组与字面基础约束**：`rules` 必须为非空数组；每项必须为非空字符串、无首尾空白（`rule === rule.trim()`）、不以 `/` 开头、不含 `\`、**任意位置不含 `..`**（`!rule.includes('..')`，拒绝 `src/db..js` 与 `../discuss/`，与 `checkLitePaths` 对 `..` 的拒绝规则一致）、不含 `//` 与 `.` 路径段（`!/(^|\/)\.(\/|$)/.test(rule)`）。
     2. **显式拒绝部署 glob 写法**：不得包含任何 glob 元字符（`!/[*?[\]{}!]/.test(rule)`），显式拒绝只适用于 `skip_if_paths` 的 `src/db/**`、`discuss/**`、`deploy/*` 等写法。
     3. **强制区分目录前缀与精确文件路径**：
        - **目录前缀规则（以 `/` 结尾）**：去除末尾 `/` 后非空；若提供 `getPathType(barePath)` 且目标路径在主分支树中存在，其类型必须为 `'dir'`（拒绝 `src/db.js/` 这类普通文件加斜杠的无效规则）。
        - **精确文件路径规则（不以 `/` 结尾）**：若提供 `getPathType(rule)` 且目标路径在主分支树中存在，其类型必须为 `'file'`，若为 `'dir'` 则拒绝（直接拦截漏写末尾 `/` 的 `discuss`、`deploy`、`src/db`、`.github`、`scripts/ci`）；若目标路径在主分支树中尚不存在，末段名称须为带扩展名的文件名（匹配 `/^[^.].*\.[^.]+$/`），避免用无扩展名裸词误充目录规则。
   - **两端 `getPathType` 的可信来源**：
     - 派发侧（`tri-agent-auto.mjs`）：`liteAvailable(config, cwd = process.cwd())` 在工作流检出的干净 `main` 工作区通过 `statSync`（存在时返回 `'dir'`/`'file'`，不存在返回 `null`）传给 `isValidRequireDesignPaths`；单测未传真实仓库路径或需要模拟文件树时可传入测试替身或默认工作区。
     - 可信发布侧（`tri-agent-control.mjs`）：`checkLitePaths(cwd, baseBranch, stagedChanges)` 仍从 `origin/${baseBranch}` 读取 `require_design_paths`，并以 `git cat-file -t origin/${baseBranch}:<path>` 作为 `getPathType`（`tree` → `'dir'`，`blob` → `'file'`，不存在 → `null`），绝不信任待审分支工作区。若校验失败立即抛错停止轻量发布；若校验通过再沿用既有的精确文件或 `/` 目录前缀匹配。
   - **冲突检查与 Fail-Safe 跳过**：保持 `findPlan(number) || await hasOpenPipelinePr(api, number, ['design', 'code'])` 检查不变。当 `hasLite && !liteAvailable(config)` 时立即返回 `skipped('require_design_paths 配置缺失或无效，已跳过轻量通道派发')`，确保**零登记、零派发**；当 `hasLite` 为假（仅 `tri-agent:start`）时正常派发标准 `draft_design`，不依赖 `liteAvailable(config)`。

5. **派发契约矩阵（经由既有 `dispatchOnce`）**：

| 首次合格运行（尚未登记）调用 `getIssue` 时刻的实时标签状态 | `require_design_paths` | `action` 事件条件 | 结果与派发参数 |
|---|---|---|---|
| 仅 `tri-agent:start` | 任意 | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'draft_design' }` |
| `tri-agent:start` + `tri-agent:lite` | 满足 `isValidRequireDesignPaths` | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'implement_code', skip_design: 'true' }` |
| `tri-agent:start` + `tri-agent:lite` | 缺失或无效（含 `src/db..js`、`src/db/**`、`discuss` 等） | `opened` 或 `labeled(tri-agent:start)` | `skipped`: 配置异常跳过，零登记、零派发 |
| 仅 `tri-agent:lite` | 任意 | `opened`（或脚本直接收到 `labeled(tri-agent:lite)`） | `skipped`: 明确说明缺少启动标签/不能单独启动（正常线上 `labeled(tri-agent:lite)` 已在工作流 `if` 跳过） |
| 含 `tri-agent:start` 但正文有旧提示、无 `tri-agent:lite` | 任意 | `opened` 或 `labeled(tri-agent:start)` | `dispatched`: `tri-agent-dev.yml` `{ issue_number, action: 'draft_design' }`（不含 `skip_design`） |
| 已写入登记评论后的任何后续事件 | 任意 | `opened` / `labeled(tri-agent:start)` / `labeled(tri-agent:lite)` | `skipped`: 工作流 `if` 跳过（非启动标签）或 `hasReceipt` 返回「该来源已登记过自动接力」，不改道、不重派 |

6. **并发与打标顺序不变量（统一契约）**：
   - **唯一选道契约**：以**首次合格运行（尚未写入 `<!-- tri-agent-auto:issue_to_design -->` 登记）调用 `api.getIssue(number)` 时刻读取到的实时标签**决定本次通道；一旦写入登记并派发，后续补打或摘除标签不再改变已选通道，也不会再次派发。
   - **建单同时附带双标签与模板默认 `enhancement`**：`labeled(enhancement)` 与 `labeled(tri-agent:lite)` 在 `jobs.dispatch.if` 跳过且不进入并发队列；`opened` 与 `labeled(tri-agent:start)` 在 `jobs.dispatch.concurrency` 中按 Issue 串行，首条读取实时双标签写入登记并派发一次轻量开发，第二条在 `hasReceipt` 处跳过。
   - **`opened` 运行中后到 `labeled(tri-agent:start)` 与普通标签交错**：因非启动标签事件不进入 `jobs.dispatch.concurrency`，即使 `opened` 正在执行（最初缺少启动标签）且 `labeled(tri-agent:start)` 后又紧跟着 `labeled(tri-agent:lite)` 或 `labeled(enhancement)`，后者也不会顶替队列中的 `labeled(tri-agent:start)`，随后启动运行按实时标签稳定派发。
   - **先打 `tri-agent:lite` 再打 `tri-agent:start`（推荐轻量打标顺序）**：`labeled(tri-agent:lite)` 被工作流 `if`（及脚本预筛）跳过且零登记；随后 `labeled(tri-agent:start)` 读取到实时双标签并派发轻量开发。
   - **先打 `tri-agent:start` 再打 `tri-agent:lite`**：
     - 若补打 `tri-agent:lite` 发生在首次启动运行调用 `getIssue` **之前**（例如连续点击打标期间 Runner 尚在排队或检出），该次首次合格运行读取到的实时标签已同时含两个标签，按统一契约将直接登记并派发轻量开发；
     - 若首次启动运行已先行读取到仅含 `tri-agent:start` 的实时标签并写入登记派发 `draft_design`，则随后补打 `tri-agent:lite` 会在工作流 `if` / 脚本预筛 / `hasReceipt` 被跳过，不会改道为轻量，也不会重派。

### 4.3 `.github/workflows/tri-agent-auto.yml` 改动

移除顶层 `concurrency`，将其下沉至过滤后的 `jobs.dispatch`，并收窄 `jobs.dispatch.if` 仅放行 `issues` 的 `opened` 或 `labeled(tri-agent:start)`（以及已合并到 `main` 的 `pull_request_target`）：

```yaml
jobs:
  dispatch:
    if: >-
      github.event.repository.default_branch == 'main' && (
        (github.event_name == 'issues' && (github.event.action == 'opened' || github.event.label.name == 'tri-agent:start')) ||
        github.event.pull_request.merged == true
      )
    concurrency:
      # Issue 级并发控制放至 if 过滤之后，避免非启动标签事件挤掉排队中的 tri-agent:start 启动事件。
      group: tri-agent-auto-${{ github.event_name }}-${{ github.event.issue.number || github.event.pull_request.number }}
      cancel-in-progress: false
```

- **大小写边界说明**：GitHub Actions 表达式的 `==` 比较对字符串忽略大小写，而同一仓库内不允许同时存在仅大小写不同的同名标签，因此 `tri-agent:start` 不会误放行 `enhancement` 或 `tri-agent:lite`；即便仓库误建了大小写变体（如 `Tri-Agent:Start`），检出 `main` 后运行的 `tri-agent-auto.mjs` 仍执行精确 `===` 校验并 Fail-Safe 跳过。

### 4.4 `.github/tri-agent.json` 改动

移除 `automation.issue_to_design.respect_skip_design_hint`，保持其余全部字段（包括 `enabled: false` 与 `trigger_label: "tri-agent:start"`）不变：

```json
    "issue_to_design": {
      "enabled": false,
      "allowed_authors": ["zxq1002"],
      "trigger_label": "tri-agent:start"
    },
```

### 4.5 `.github/ISSUE_TEMPLATE/feature-request.yml` 改动

- 删除 `id: phase_hint`（`label: 建议起始阶段`）整个 `dropdown` 块，避免维护者与提交者误以为模板下拉会影响自动化路由。
- 在文件顶部的 `type: markdown` 提示段落中补充简明说明：默认走「先方案后开发」标准通道；是否跳过方案进入轻量通道仅由维护者通过仓库标签或手动触发 `tri-agent-dev.yml`（`skip_design=true`）决定，Issue 正文不触发轻量通道；自动接力会在首次合格启动运行读取实时标签时确定通道（登记后补打 `tri-agent:lite` 不会改道），如需稳定走轻量请先加 `tri-agent:lite` 再加 `tri-agent:start`（或建单时同时附加），如需走标准方案请勿在启动运行期间提前补打 `tri-agent:lite`；涉及 `require_design_paths` 高风险路径的需求必须先走标准方案 PR。

### 4.6 `docs/tri-agent-dev-workflow.md` 改动

1. **§1 与 §1.1 轻量通道适用范围**：补充说明自动接力通过 `tri-agent:start` + `tri-agent:lite` 标签进入轻量，与手动 `gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=<N> -f skip_design=true` 入口并列且共用同一 `require_design_paths` 字面路径契约、红线与双审门禁。
2. **§1.2 配置阶段自动接力**：
   - 更新触发条件表的 `issue_to_design` 行：移除 `respect_skip_design_hint` 与正文选项描述，写明 `trigger_label` 必须精确等于 `tri-agent:start`，并列出标签矩阵（首次合格运行读取实时标签：仅 `tri-agent:start` 走 `draft_design`、`tri-agent:start` + `tri-agent:lite` 且 `require_design_paths` 有效走 `implement_code` + `skip_design=true`、仅 `tri-agent:lite` 不启动、正文提示不生效）。
   - 新增「标签规范与打标顺序」简表：
     - `tri-agent:start`（建议颜色 `#0E8A16`，说明：启动三工具自动接力；唯一启动闸门）
     - `tri-agent:lite`（建议颜色 `#1D76DB`，说明：在首次启动运行读取实时标签时与 `tri-agent:start` 并存则走轻量通道；单独使用不启动）
     - 明确标签名须精确使用小写，由维护者在仓库 Settings → Labels 手工创建，代码不自动建删；阐明统一契约（首次合格运行以 `getIssue` 实时标签选道，写入登记后补打 `tri-agent:lite` 不改道不重派；想稳走轻量须先加 `tri-agent:lite` 再加 `tri-agent:start` 或建单同加；若快速先加 `tri-agent:start` 后在 `getIssue` 前补加 `tri-agent:lite` 则首次运行直接按实时双标签进轻量）。
   - 新增简短「迁移说明」：说明 `respect_skip_design_hint` 已移除且不再读取，旧 Issue 正文里的「需求已明确，可直接开发」不再生效且不回填标签；旧 Issue 若确需轻量，在尚未写入自动接力登记前补打 `tri-agent:lite` 再打 `tri-agent:start`，若已登记自动接力则取消无效运行并改用手动入口 `skip_design=true`。

## 5. 测试与验收

### 5.1 自动化测试（`test/tri-agent-auto.test.js`、`test/tri-agent-gate.test.js`）与验收条件映射

| # | Issue 验收条件 / 审核阻塞点 | 自动化单测 / 检查方式 |
|---|---|---|
| 1 | 仅 `tri-agent:start`：派发 `tri-agent-dev.yml` 的 `action=draft_design` | `test/tri-agent-auto.test.js`：覆盖 `opened` 与 `labeled(tri-agent:start)` 两种事件，断言 `inputs` 精确等于 `{ issue_number: '131', action: 'draft_design' }` 且无 `skip_design` |
| 2 | `tri-agent:start` + `tri-agent:lite`：派发 `action=implement_code` 且 `skip_design=true`（含并发交错与不改道契约） | `test/tri-agent-auto.test.js`：① 覆盖 `opened`、`labeled(tri-agent:start)` 及「先 `labeled(tri-agent:lite)`（跳过不登记）→ 再 `labeled(tri-agent:start)`」场景；② **交错实时标签单测**：`labeled(tri-agent:start)` 事件载荷 `event.issue.labels` 仅含 `tri-agent:start`，`getIssue` 实时返回双标签 → 派发 `implement_code` + `skip_design: 'true'` 并登记；③ **登记后 `start → lite` 锁定单测**：先以 `[tri-agent:start]` 派发 `draft_design` 并登记，再将实时标签改为双标签并依次触发 `labeled(tri-agent:lite)` 与 `labeled(tri-agent:start)`，断言均跳过、不改道、总派发次数为 1 |
| 3 | 仅 `tri-agent:lite`：不派发，并给出明确的 skip 原因 | `test/tri-agent-auto.test.js`：覆盖 `opened`（实时仅 `tri-agent:lite`）与 `labeled(tri-agent:lite)` 两种事件，断言 `outcome === 'skipped'`、消息明确提示缺少启动标签/不能单独启动、`calls` 为空且 `comments.size === 0` |
| 4 | 正文含「可直接开发」但没有 `tri-agent:lite`：不派发轻量，仍按标准设计 | `test/tri-agent-auto.test.js`：Issue 正文含完整旧模板小节 `### 建议起始阶段\r\n\r\n需求已明确，可直接开发`，同时在配置注入残留字段 `respect_skip_design_hint: true`，断言仍派发 `draft_design` 且 `skip_design === undefined` |
| 5 | 作者白名单、无 `tri-agent:start`、已有方案或打开的设计/代码 PR、`TRI_AGENT_AUTO_PAUSED=true`、已登记过自动接力：行为与现状一致 | 保留 `test/tri-agent-auto.test.js` 既有断言，补充双标签登记后重放跳过断言，并覆盖 `design_merge_to_code` 与 `code_merge_to_deploy` 全部既有测试 |
| 6 | 失败安全：`trigger_label` 误配置与 `require_design_paths` 字面契约一致 | ① `test/tri-agent-auto.test.js`：`trigger_label` 误配为 `'enhancement'`（Issue 带模板默认 `enhancement`，覆盖 `opened` 与 `labeled(enhancement)`）、缺失、空串、含空白、`'Tri-Agent:Start'`、`'tri-agent:lite'` 均返回 `skipped` 且零登记零派发；② `test/tri-agent-auto.test.js`：双标签下 `require_design_paths` 缺失、空数组或含 `src/db..js`、`../discuss/`、`src/db/**`、`discuss/**`、`deploy/*`、`discuss`、`deploy`、`src/db`、`.github`、`src/db.js/`、`/discuss/`、`discuss\\` 全部返回 `skipped` 且 `calls.length === 0`、`comments.size === 0`；③ `test/tri-agent-gate.test.js`：覆盖 `isValidRequireDesignPaths` 与 `checkLitePaths` 对上述非法路径/glob 样例的发布拦截断言；④ `issue.labels` 非法结构与 `Tri-Agent:Lite` 大小写不匹配均不入轻量 |
| 7 | 单测与三项自检通过；工作流并发入口、配置与模板不再暗示正文提示生效 | ① `test/tri-agent-auto.test.js` 静态断言校验 `.github/workflows/tri-agent-auto.yml`（`concurrency === undefined`、`jobs.dispatch.concurrency` 存在且 `cancel-in-progress === false`、`jobs.dispatch.if` 仅放行 `opened` 或 `tri-agent:start` 标签）、`.github/tri-agent.json`（`trigger_label === 'tri-agent:start'`、无 `respect_skip_design_hint` 且 `automation.issue_to_design` 无新增配置键）、`.github/ISSUE_TEMPLATE/feature-request.yml`（无 `id: phase_hint` 与「需求已明确，可直接开发」）；② 运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0 |
| 8 | 在仓库创建 `tri-agent:lite` 标签后，实际 Issue 打标签与并发交错能触发预期分支 | 见 §5.2 **必做**端到端与真实 Actions 验收步骤 |

### 5.2 必做端到端与真实 Actions 验收步骤

主仓 `.github/tri-agent.json` 保持 `automation.issue_to_design.enabled: false` 不变。**在 PR 合并前或合并后收口验收时，必须在受控验证仓库的 `main` 分支完成以下必做真实 GitHub Actions 演练并留存记录**（受控验证仓条件：已合入本改动、受控仓 `main` 将 `automation.issue_to_design.enabled` 设为 `true`、测试账号在 `allowed_authors` 白名单中、仓库变量 `TRI_AGENT_AUTO_PAUSED` 未设为 `true`、已在 Settings → Labels 创建精确小写的 `tri-agent:start` 与 `tri-agent:lite`）：

1. **演练 1 — 仅 `tri-agent:lite`**：
   - 1a：新建 Issue 时仅带 `tri-agent:lite`（`opened` 触发），核验 `tri-agent-auto` 日志输出明确 skip 原因、0 次派发、0 条登记评论；
   - 1b：对已存在的无启动标签 Issue 单独添加 `tri-agent:lite`（`labeled` 触发），核验 `jobs.dispatch` 因 `if` 条件直接跳过且 0 次派发、0 条登记评论；记录两次 Run URL 与输出。
2. **演练 2 — `tri-agent:lite` → `tri-agent:start`**：
   - 在演练 1b 的 Issue 上补打 `tri-agent:start`，核验 `tri-agent-auto` 派发 `tri-agent-dev.yml` 的 `{ issue_number, action: 'implement_code', skip_design: 'true' }`，并写入 `<!-- tri-agent-auto:issue_to_design -->` 登记评论；记录 Run URL、派发 inputs 与评论链接。
3. **演练 3 — 仅 `tri-agent:start` + 正文含旧提示 + 登记后补标不改道**：
   - 新建 Issue 正文手写 `### 建议起始阶段\n\n需求已明确，可直接开发`，仅打 `tri-agent:start`，核验派发 `{ issue_number, action: 'draft_design' }`（不含 `skip_design`）并写入登记评论；随后再给该 Issue 补打 `tri-agent:lite`，核验被跳过、不改道、不重派；记录 Run URL、派发 inputs 与登记评论。
4. **演练 4 — `opened` 与多标签并发交错（复现漏派交错前置条件）**：
   - **受控仓临时交错夹具**：仅在受控验证仓的 `main` 分支临时于 `.github/workflows/tri-agent-auto.yml` 的 `jobs.dispatch`「核对事件并接力」步骤之后，为 `opened` 事件增加一个有界等待步骤（例如 60–90 秒，受 `timeout-minutes: 5` 约束；演练结束后立即移除，不合入主仓），以便在 `opened` 完成标签核对后仍可控地持有并发槽；
   - **前置步骤 1（确认 `opened` 已读到缺少启动标签且仍持有并发槽）**：新建不带 `tri-agent:start`（也不带 `tri-agent:lite`）的 Issue 触发 `opened` 运行，在 Actions 日志中确认「核对事件并接力」步骤已完成并输出缺少启动标签的跳过日志（0 登记、0 派发），且该 Job 正在执行后续有界等待步骤（尚未释放并发槽）；
   - **前置步骤 2（确认启动 Job 进入 `pending`）**：在 `opened` 仍持有并发槽期间，给该 Issue 添加 `tri-agent:start`，并在 Actions 页面确认 `labeled(tri-agent:start)` 对应的 `jobs.dispatch` 已进入 `pending` 等待状态（尚未开始运行）；
   - **交错注入与并发核验（确认普通标签跳过且启动 Job 维持 `pending`）**：在 `opened` 仍持有并发槽且启动 Job 仍处于 `pending` 期间，再给该 Issue 添加至少一个非启动标签（如 `enhancement` 或 `tri-agent:lite`）；核验该非启动标签对应 Run 的 `jobs.dispatch` 因 `if` 条件直接判定为 `skipped`（未进入并发组），同时确认 `labeled(tri-agent:start)` 的 Job 未被取消或替换、仍保持 `pending` 等待；
   - **释放并发槽与结果核验**：等待 `opened` 的有界等待步骤正常结束并释放并发槽（确认 `opened` 全程 0 登记、0 派发），随后核验原本 `pending` 的 `labeled(tri-agent:start)` 启动 Job 接管并发槽并正常执行，**恰好写入 1 条** `<!-- tri-agent-auto:issue_to_design -->` 登记评论且**恰好派发 1 次** `tri-agent-dev.yml`（若注入的是 `tri-agent:lite`，启动 Job 读取实时双标签并派发 `implement_code` + `skip_design=true`；若注入的是 `enhancement` 等普通标签且无 `tri-agent:lite`，则派发 `draft_design`）；
   - **留存记录与清理**：记录 3 个 Run 的 URL、关键阶段状态（`opened` 已读跳过并持有槽 → 启动 Job `pending` → 非启动标签 `skipped` 且启动 Job 维持 `pending` → 释放后启动 Job 唯一一次登记与派发）、最终派发 inputs 与登记评论链接，并清理受控仓临时有界等待步骤。

**主仓收口核验（本仓库合并后必做）**：

1. 核对主仓 `.github/tri-agent.json` 仍保持 `automation.issue_to_design.enabled: false` 与 `trigger_label: "tri-agent:start"`。
2. 在主仓 GitHub **Settings → Labels** 确认存在 `tri-agent:start`（如 `#0E8A16`），并手动新建精确小写的 `tri-agent:lite` 标签（建议颜色 `#1D76DB`）。
3. 在主仓新建 Issue 页面核验 `feature-request.yml` 模板渲染（已无「建议起始阶段」下拉框，顶部非权威说明与文档口径一致）。

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解策略 |
|---|---|---|
| 维护者先打 `tri-agent:start` 后再补打 `tri-agent:lite` | 若在首次启动运行调用 `getIssue` 前落库则会直接进轻量；若首次运行已写入登记并派发 `draft_design`，则补标不改道、不重派 | 在 `docs/tri-agent-dev-workflow.md` 与模板说明中统一写明该实时标签选道契约：稳走轻量须先打 `tri-agent:lite` 再打 `tri-agent:start`（或建单同时附带）；想走标准设计切勿在启动运行期间提前补打 `tri-agent:lite`；误触发时取消运行并用手动入口恢复 |
| 并发队列中非启动标签挤掉 `labeled(tri-agent:start)` | 即使 Issue 最终同时带有启动与轻量标签，两次运行都跳过导致漏派 | 将 `concurrency` 下沉至 `jobs.dispatch` 并在 `if` 中先过滤非启动 `labeled` 事件，经演练 4 实测验证非启动标签不会进入并发组 |
| `trigger_label` 被误配为 `enhancement` 等模板默认标签 | 白名单作者用模板建单即可绕过 `tri-agent:start` 自动触发派发 | 保留 `trigger_label` 键但脚本强制校验 `=== 'tri-agent:start'`，任何其他值立即跳过且零登记零派发 |
| `require_design_paths` 缺失、含 `src/db..js`、使用部署 glob（如 `src/db/**`、`discuss/**`）或目录漏写 `/`（如 `discuss`、`deploy`） | 若派发侧放行会导致高风险路径失去轻量保护，或耗尽一次性登记后在可信发布被拒 | 派发侧 `liteAvailable` 与发布侧 `checkLitePaths` 共用 `isValidRequireDesignPaths`，拒绝 glob 元字符、任意 `..` 及未加 `/` 的目录名，异常时零登记零派发 |
| 仓库未创建 `tri-agent:lite` 或大小写拼错（如 `Tri-Agent:Lite`） | 无法打标或无法命中精确匹配，请求按标准 `draft_design` 派发 | 遵循 Fail-Safe：绝不静默降级为轻量；文档明确精确小写名称并在 §5.2 必做核验创建 |
| 合并本 Design PR 时触发 `design_merge_to_code` 自动派发 `implement_code` | 因改动命中 `FORBIDDEN_CODE_PATHS`（`scripts/ci/`、`.github/`），自动 Builder 补丁会在 `publish` 被拒，浪费一次 Runner 调度 | 合并前可临时将仓库变量 `TRI_AGENT_AUTO_PAUSED` 设为 `true`，或在代码阶段直接由维护者人工分支实现并提 PR |

### 6.2 回滚边界

- 本改动仅涉及 CI 控制脚本与工作流并发入口、仓库配置、Issue 模板、单测与文档，无运行时服务改动、无数据库迁移、无依赖变化。
- 回滚方式：直接 `git revert` 代码合并提交即可完整恢复至正文提示机制与原工作流并发配置；对已派发或已合并的 PR 无破坏性影响。仓库已创建的 `tri-agent:lite` 标签可保留，不影响回滚后逻辑。

### 6.3 需要维护者确认的假设

1. **登记后补打 `tri-agent:lite` 不改道/不重派（首次合格运行实时标签一次性定道）**：为保持 `<!-- tri-agent-auto:issue_to_design -->` 一次性登记幂等性与 YAGNI，本方案约定通道仅由首次合格运行读取到的实时标签决定，写入登记后补打 `tri-agent:lite` 不改道也不重派。若产品期望任意时间/顺序加齐两标签都能自动升级或重派为轻量，需另行设计显式通道升级与防重派状态机，不在本次范围内。
2. **模板处理方式**：Issue 范围允许「改为非权威说明，或移除该下拉」。本方案选择**直接移除 `phase_hint` 下拉**并在顶部说明中写清标签规则，以彻底消除双事实来源；如维护者希望保留非必填下拉供人工备注，可在方案评审时提出调整。
3. **`require_design_paths` 异常时的策略**：当 Issue 同时带 `tri-agent:start` + `tri-agent:lite` 但 `require_design_paths` 缺失或不符合 `isValidRequireDesignPaths` 字面契约时，本方案采用**零登记跳过并输出原因**（符合「配置异常时宁可跳过」且不误占一次性登记），而非静默回退为 `draft_design`。
4. **版本升位口径**：本次属于现有自动接力触发方式优化（主仓 `issue_to_design.enabled` 仍默认 `false`，无业务运行时变更），实施计划建议按 **patch**（`v1.49.0` → `v1.49.1`）升位；如维护者倾向按 `minor` 升位，可在代码阶段调整版本号。
5. **代码阶段执行方式与受控仓必做演练**：因改动文件命中 `FORBIDDEN_CODE_PATHS`（`.github/`、`scripts/ci/`），代码阶段须由维护者人工分支提交 PR，并在合并本 Design PR 时留意 `design_merge_to_code` 自动接力（可按需临时开启 `TRI_AGENT_AUTO_PAUSED=true`）；同时需维护者提供或指定受控验证仓库的 `main` 分支完成 §5.2 的四项真实 Actions 演练。

## 7. 实施顺序

鉴于改动文件均位于控制面（`scripts/ci/` 与 `.github/`），由维护者在普通人工分支（如 `chore/issue-147-tri-agent-lite`）按以下小步顺序实施并提交 PR（PR 正文使用 `Relates to #147`）：

1. **抽取并统一 `require_design_paths` 字面路径契约（`scripts/ci/tri-agent-control.mjs`、`scripts/ci/tri-agent-auto.mjs`）**：
   - 在 `tri-agent-control.mjs` 新增并导出 `isValidRequireDesignPaths(rules, options)`，由 `checkLitePaths`（基于 `origin/${baseBranch}` git 对象树查类型）和 `tri-agent-auto.mjs` 的 `liteAvailable`（基于工作区查类型）共用，拒绝 glob 元字符、任意 `..` 及未以 `/` 结尾的目录规则。
2. **调整 Issue 自动接力逻辑（`scripts/ci/tri-agent-auto.mjs`）**：
   - 新增 `START_LABEL = 'tri-agent:start'` 与 `LITE_LABEL = 'tri-agent:lite'`；
   - 移除 `wantsLite` 与 `respect_skip_design_hint` 读取；
   - 强制 `rule.trigger_label === START_LABEL`、校验实时 `issue.labels` 结构、保留事件预筛并按标签矩阵派发或零登记跳过。
3. **调整工作流并发入口与清理配置/模板（`.github/workflows/tri-agent-auto.yml`、`.github/tri-agent.json`、`.github/ISSUE_TEMPLATE/feature-request.yml`）**：
   - 在 `tri-agent-auto.yml` 中移除顶层 `concurrency`，将 `concurrency` 下沉到过滤后的 `jobs.dispatch` 并收窄 `jobs.dispatch.if`；
   - 从 `.github/tri-agent.json` 的 `automation.issue_to_design` 移除 `respect_skip_design_hint`（保持 `enabled: false` 与 `trigger_label: "tri-agent:start"`）；
   - 从 `.github/ISSUE_TEMPLATE/feature-request.yml` 移除 `id: phase_hint` 下拉并在顶部 `markdown` 补充标签与实时选道说明。
4. **更新与补齐回归测试（`test/tri-agent-auto.test.js`、`test/tri-agent-gate.test.js`）**：
   - 补齐完整标签矩阵、实时标签交错、登记后 `start → lite` 不改道、`trigger_label` 误配置（含 `enhancement`）、`require_design_paths` 非法路径/glob（含发布侧 `checkLitePaths` 拦截）及工作流/配置/模板静态契约断言。
5. **同步工作流文档与项目版本**：
   - 更新 `docs/tri-agent-dev-workflow.md`（§1、§1.1、§1.2 的条件表、标签规范、实时选道/打标顺序与迁移说明，并同步该文档头部版本与日期）；
   - 按 patch 升位（或按维护者确认口径）同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`。
6. **本地自检、受控仓真实 Actions 演练与主仓收口**：
   - 本地执行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；
   - 在受控验证仓库 `main` 按 §5.2 完成四组必做真实 Actions 演练并记录结果；
   - PR 合并主仓后保持 `issue_to_design.enabled: false`，在主仓 Settings → Labels 创建 `tri-agent:lite` 标签并核验模板渲染。
