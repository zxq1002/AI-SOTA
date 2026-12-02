# Issue #151 方案设计：解耦 `code_merge_to_deploy` 的部署判定与 Issue 关单

> 版本 v1.49.2 · 更新日期 2026-12-03 · 状态：待实施
> 关联议题：Relates to #151

---

## 1. 问题与目标

### 1.1 现状与痛点

当前 `code_merge_to_deploy` 将「是否需要生产部署」与「Issue 是否完成可关闭」耦合为同一套二元路径判断，带来四类问题：

1. **设计敏感路径被误判为运行时高风险路径**：`scripts/ci/tri-agent-auto.mjs` 的 `deployPatterns` 取 `skip_if_paths ∪ require_design_paths`。`.github/` 与 `scripts/ci/` 属于设计敏感控制面（需要标准 Design PR 审查），但并不进入生产运行镜像或宿主机服务；合并后却被拦下要求人工部署，且 Issue 保持打开。
2. **非运行时改动无法在不部署的情况下自动关单**：现有自动关单仅存在于 `.github/workflows/deploy.yml` 的 `verify-issues` Job 中，前置条件是完成生产部署。纯文档、测试、CI 或本地工具类改动只能二选一：要么白跑一次生产构建与切换，要么永远依赖人工关单。
3. **线上范围校验误阻断后续低风险运行时 PR**：`verifyDeployRange` 复用 `deployPatterns` 并集，导致含 `.github/` 或 `scripts/ci/` 的提交合入 `main` 后，会阻断后续仅修改 `src/` 或 `public/` 的低风险 PR 自动部署。
4. **版本号同步污染路径判定**：按项目合并前规约，代码通道 PR（即使只改文档或 CI）也需同步递增 `package.json` 与 `package-lock.json` 的 `version` 字段；若仅按文件路径判断，此类 PR 会一律被归为运行时改动。

### 1.2 目标与量化成功标准

将「是否需要部署」与「是否可以关单」拆成独立判断，引入三态分流：

| 分类 | 判定规则 | 执行动作 | Issue 状态 |
|---|---|---|---|
| `manual` | 任一改动文件（含重命名旧路径）命中 `require_design_paths` 且不在 `no_deploy_paths` 中，或命中生产部署护栏精确例外路径（`scripts/ci/check-deploy-maintenance.mjs`）；或原判定为 `no-deploy` 但关联 Issue 带有 `tri-agent:require-deploy` 标签 | 在 Issue 写入一次性人工部署提示，不派发 `deploy.yml` | 保持打开 |
| `no-deploy` | 全部改动文件（含重命名新旧路径）均为非运行时路径，或 `package.json` / `package-lock.json` 仅版本号字段变化，且无 `tri-agent:require-deploy` 标签 | 不派发 `deploy.yml`；以统一同仓关联规则校验无其他打开的关联 PR 且无其他已合并但存在未确认部署义务的关联 Code PR，并在查询与评论完成后、关单前最后复核 Issue 状态与覆盖标签，确认原 `head_sha` 双绿后写入一次性关单评论并关单 | 自动关闭（若存在其他打开 PR 或未确认部署的已合并兄弟 Code PR 则留言并保持打开；出现覆盖标签则保持打开） |
| `deploy` | 其余所有情况（含未知新目录、依赖/脚本改动、版本比较失败等 Fail-Safe 降级） | 沿用 `dispatchOnce` 派发 `deploy.yml` | 经生产健康核验后由 `verify-issues` 关闭 |

可量化成功标准：

- 15 项验收条件全部由 `test/tri-agent-auto.test.js` 与 `test/verify-deploy-issues.test.js` 自动化覆盖并 100% 通过；
- `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0；
- 实现 PR 中 `.github/tri-agent.json` 的 `automation.code_merge_to_deploy.enabled` 保持 `false`，不直接改变生产自动部署开关状态；
- 不新增 npm 依赖，不新增 workflow 权限；`deploy.yml` 仅向 `verify-issues` 透传 `auto_merge_sha` 以区分手动/自动模式，`deploy/deploy.sh` 与部署/健康核验逻辑不改动。

---

## 2. 范围与非目标

### 2.1 本次做什么

- **配置调整**（`.github/tri-agent.json`）：
  - 删除 `automation.code_merge_to_deploy.skip_if_paths`；
  - 新增 `automation.code_merge_to_deploy.no_deploy_paths` 与 `version_only_paths`；
  - 保留 `require_design_paths` 不变，保留 `automation.code_merge_to_deploy.enabled: false`（由后续单行 PR 开启）。
- **分发与范围核验改造**（`scripts/ci/tri-agent-auto.mjs`）：
  - 新增配置校验（含 `no_deploy_paths` 安全前缀白名单与运行时/护栏探针负向断言）与路径/文件三分法函数：`classifyPath`、`classifyFile`、`isVersionOnlyChange`；
  - 确定性判定顺序：生产部署护栏精确例外（`scripts/ci/check-deploy-maintenance.mjs`）优先归入 `manual`；其余路径 `no_deploy_paths` 优先于 `require_design_paths`；PR 级聚合先全量校验文件清单（含 `status === 'renamed'` 必备有效 `previous_filename`）并全量扫描所有新旧路径命中 `manual`，严格保证 `manual > deploy > no-deploy`；
  - 新增 `tri-agent:require-deploy` 标签覆盖判定（将 `no-deploy` 提升为 `manual`）；
  - 新增 `no-deploy` 关单分支：确认 Issue 打开、以统一同仓关联规则（纳管标记 / 流水线分支 / 正文 `Relates to #<N>` 与 `Relates to: #<N>`，复用 `referencesIssue`，排除当前 PR）确认无其他打开的关联 PR 且无其他已合并但存在未确认部署义务的关联 Code PR、原 `head_sha` 的 `ci` 与 `tri-agent-gate` 均为 `success`；写入一次性评论标记（评论回执仅用于评论去重；评论前复核 Issue 状态与标签，评论成功但关单失败后重投仅跳过重复评论），并在分页查询和评论步骤结束后、调用 `api.closeIssue` 前通过同一 `scanBlockingPrs`（`state=all`）复查打开与已合并未确认部署的关联 PR，再最后实时读取 Issue 状态与 `tri-agent:require-deploy` 覆盖标签（发现新出现/新合并的阻塞 PR 时延期留言；发现覆盖标签时转写人工部署提示；均保持打开）；
  - 新增共享分类模块 `scripts/ci/tri-agent-delivery.mjs`（名称可等价）：导出 `classifyPath`、`classifyFile`、`isVersionOnlyChange`、`isValidNoDeployPaths`、`isRelatedIssuePr`（含 `requireSameHeadRepo` 选项），供 `tri-agent-auto.mjs` 与 `verify-deploy-issues.mjs` 共用，避免两套判定漂移；
  - `scripts/ci/verify-deploy-issues.mjs`：
    - `resolveLinkedIssue` 先**完整收集**关联 Code PR：时间线全部页的 cross-referenced PR + 仓库 `state=closed&base=main` 全部页中 `merged_at` 非空、按纳管标记/流水线分支/`referencesIssue` 关联的 PR，按编号去重；任一页读取失败、分页不完整或无法确认候选范围时保持打开，不再在时间线命中或某一页满足时提前返回；
    - 部署候选按 `base.repo.full_name === repo` 且 `base.ref === 'main'` 限定，不要求 head 同仓，保留从 fork 合并到本仓 main 的 Code PR；分发器的打开 PR 扫描仍要求 head 同仓（安全边界）；
    - 在完整候选集上判定包含性：至少一个关联 Code PR 已包含于 `deployedSha`；对其余未包含的 PR 用共享分类器判定，只有可证明 `no-deploy` 才豁免，`deploy`/`manual` 或分类失败均阻塞并列出；
    - 自动和手动模式都在 `closeIssue` 前实时读取标签：自动模式含 `tri-agent:require-deploy` 时不关单；手动模式含标签且本次使用过 `no-deploy` 豁免时不关单，全部关联 PR 已包含时可关单；标签读取失败/结构非法时两种模式均不关单；
  - `.github/workflows/deploy.yml` 仅向 `verify-issues` Job 透传 `auto_merge_sha` 以区分手动/自动模式；部署 Job、检出 SHA 与健康核验流程不变；
  - 改造 `verifyDeployRange`，改为仅阻断 `classifyPath === 'manual'` 的路径（保留对 `scripts/ci/check-deploy-maintenance.mjs` 等人工部署路径的拦截）。
- **回归测试**（`test/tri-agent-auto.test.js`、`test/verify-deploy-issues.test.js`）：
  - 补齐三分法矩阵、版本号特判、改名新旧路径（含 `src/db/x → src/y` 单条目改名与缺旧路径零写入）、文件顺序无关性、普通 CI 放行与生产维护护栏/`check-public-url.mjs` 阻断对照、配置与文件清单异常（含 Fail-Open 反例）、关单幂等与失败重投、普通分支仅凭正文 `Relates to #<N>` 与 `Relates to: #<N>` 关联的打开 PR 与已合并未确认部署兄弟 Code PR 保守延期、扫描期间新出现打开 PR 与同次运行期间新增 `tri-agent:require-deploy` 标签拦截、`verifyDeployRange` 解耦与主仓配置契约断言。
- **文档与版本同步**（代码实施阶段）：
  - 更新 `docs/tri-agent-dev-workflow.md`、`docs/deployment.md`（头部版本同步至实施时递增后的版本）；
  - 基于实施时 `main` 递增下一 patch 版本（当前 `main` 已为 `v1.49.2`，实施目标为 `v1.49.3`；若实施前 `main` 继续推进则顺延递增 patch），同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`。

### 2.2 本次不做什么

- 不修改 `.github/workflows/tri-agent-auto.yml`、`deploy/deploy.sh` 与部署/健康核验流程；`deploy.yml` 仅向 `verify-issues` 透传 `auto_merge_sha`；新增共享分类模块，并修改 `scripts/ci/verify-deploy-issues.mjs` 的完整候选收集、no-deploy 豁免与覆盖标签复核，在 `scripts/ci/tri-agent-lib.mjs` 导出共享 `REQUIRE_DEPLOY_LABEL` 常量；
- 不修改轻量通道（`tri-agent:lite` / `isValidRequireDesignPaths`）、双审门禁（`tri-agent-gate`）与自动修订上限；
- 不实现 `tri-agent:pending-deploy` 标签或部署后清扫逻辑（作为后续独立需求）；
- 不做数据库迁移，不引入新的 npm 依赖；
- 不由代码自动创建或删除 GitHub 仓库标签（`tri-agent:require-deploy` 由维护者在仓库 Settings → Labels 手工创建）。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

```text
pull_request_target(closed, merged=true, base=main)
  └─ .github/workflows/tri-agent-auto.yml (ref=main, permissions 已含 contents:read / issues:write / pull-requests:write / actions:write / statuses:read)
       └─ scripts/ci/tri-agent-auto.mjs :: handleAutomation
            ├─ 核对 PR 身份、纳管标记(phase=code)、白名单 merged_by、Issue open、head_sha 双绿(ci & tri-agent-gate)
            ├─ 读取并校验 .github/tri-agent.json 配置 + 核对 PR 完整文件清单（含 renamed 必备有效 previous_filename）
            ├─ 全量 manual 扫描 → 三分法分类 (classifyPath / classifyFile / isVersionOnlyChange) + tri-agent:require-deploy 覆盖
            ├─ manual    → 一次性人工部署留言（Issue 保持打开）
            ├─ no-deploy → 统一同仓关联规则分页扫描其他打开 PR 及已合并但未确认部署的关联 Code PR → 仅用回执去重评论 → 评论前与 closeIssue 前最后实时读取 Issue 状态与覆盖标签 + api.closeIssue（阻塞时延期留言、出现覆盖标签时转人工提示并保持打开）
            └─ deploy    → dispatchOnce 派发 deploy.yml（由 deploy.sh 调用 verify-deploy-range，部署成功后由 verify-issues 关单）
```

### 3.2 关键约束与安全边界

1. **权限边界**：`tri-agent-auto.yml` 的 `dispatch` Job 已经具备 `contents: read`（经 GitHub Contents API 读取指定 SHA 的 `package.json` / `package-lock.json`）、`issues: write`（写评论与 `PATCH` 关单）、`pull-requests: write`、`actions: write`、`statuses: read`，无需新增任何权限。
2. **浅克隆限制**：`tri-agent-auto.yml` 的 `actions/checkout` 仅检出 `ref: main`（默认 `fetch-depth: 1`），本地工作区不包含 `pr.base.sha` 与 `pr.head.sha` 的历史提交（尤其在 squash merge 后 `pr.head.sha` 不在 `main` 祖先链上）。因此 `isVersionOnlyChange` 必须通过 GitHub REST API 按 SHA 读取文件内容，而非依赖本地 `git show`。
3. **Fail-Safe 原则**：未知新路径默认归入 `deploy`；配置缺失或非法、PR 文件清单数量与 `changed_files` 不一致、任一文件条目缺少合法相对路径或 `status === 'renamed'` 缺少有效 `previous_filename`、`issue.labels` 结构异常时立即抛错（零派发、零评论、零关单）；版本文件拉取/解析失败或 `version` 字段缺失/类型非法时降级按 `deploy` 处理，绝不静默关单。
4. **版本号滞后可接受边界**：允许纯非运行时 PR 携带版本号递增而不部署，生产站点 `/api/v1/ping` 返回的 `package.json` 版本可能暂时滞后于 `main`，直到下一次 `deploy` 或人工部署刷新镜像；必须在文档中向维护者明确说明。
5. **操作前提**：启用 `code_merge_to_deploy.enabled = true` 后，合并运行时 PR 前管理员仍须开启站点维护模式并确认无在途讨论，否则 `deploy.sh` 的 `check_auto_maintenance` 会 Fail-Closed 停止部署，关联 Issue 保持打开。
6. **控制面发布与双审入口约束（重要）**：`scripts/ci/tri-agent-control.mjs` 的 `FORBIDDEN_CODE_PATHS` 禁止自动化可信发布步骤提交 `.github/` 与 `scripts/ci/` 路径。本次实现涉及 `.github/tri-agent.json` 与 `scripts/ci/tri-agent-auto.mjs`，因此**本需求必须走标准 Design PR，且代码实施 PR 需由维护者在标准 `feat/issue-151-*` 分支本地创建/推送**；推送开 PR 后须通过 `.github/workflows/tri-agent-gate.yml` 的 `mode=sync-marker` 建立持久纳管标记，再通过 `.github/workflows/tri-agent-dev.yml` 的 `action=review_pr` 对最终 `head_sha` 触发两家独立双审（避免使用普通分支豁免双审，也避免未同步纳管标记导致门禁/复审拒绝）。
7. **生产构建、执行器与部署护栏边界（审校发现）**：
   - `Dockerfile` 仅将 `src/`、`public/`、`public/vendor/`（由构建阶段运行 `scripts/vendor.mjs` 生成）与 `package.json` 打入运行时镜像；`scripts/vendor.mjs` 不属于 `no_deploy_paths`，正确落入 `deploy`。
   - `deploy/deploy.sh` 第 538 行会将 `scripts/check-claude-hook.py` 上传至生产宿主机 `/opt/ai-sota-discuss/check-claude-hook.py`，第 406 行将其纳入 `discussion_bundle_digest` 摘要校验；第 167–179 行还会在部署时执行 `scripts/check-public-url.mjs` 并把结果写入生产 `PUBLIC_URL`。若 `no_deploy_paths` 使用宽泛的 `scripts/check-*`，这两个脚本都会被误判为 `no-deploy` 而跳过部署。方案将免部署规则收窄为精确清单 `scripts/check-history.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-sensitive.mjs`，`scripts/check-claude-hook.py` 与 `scripts/check-public-url.mjs` 均保留在 `deploy` 路径中；此项列入 §4.8 需维护者确认。
   - `deploy/deploy.sh` 第 609–611 行会在自动部署切换前，直接将目标提交中的 `scripts/ci/check-deploy-maintenance.mjs` 经 stdin 送入线上容器 `ai-report-site` 读取生产 SQLite 判断维护模式与在途讨论，属于生产部署安全护栏。若随 `scripts/ci/**` 整体放行，一旦该护栏脚本先合入且存在误放行缺陷，后续普通 `src/` PR 的自动部署将直接采用未经生产核验的新护栏；因此必须将其作为生产部署护栏精确例外路径，在 PR 分类与 `verifyDeployRange` 中均保留 `manual` 拦截。

---

## 4. 方案设计

### 4.1 定位清单

| 类型 | 仓库相对路径 | 关键函数 / 配置项 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `.github/tri-agent.json` | `automation.code_merge_to_deploy`（删 `skip_if_paths`，增 `no_deploy_paths`、`version_only_paths`，保留 `enabled: false`）；`require_design_paths`（不变） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `scripts/ci/tri-agent-auto.mjs` | 改造 `handleAutomation`、`verifyDeployRange`；保留 `hasOpenPipelinePr` 供 `issue_to_design` 与 `design_merge_to_code` 复用；替换 `deployPatterns` 为配置校验（含安全前缀白名单与探针校验）；**拟新增**导出 `DEPLOY_GUARD_MANUAL_PATHS`、`classifyPath`、`classifyFile`、`isVersionOnlyChange`，以及供 `no-deploy` 分支使用的统一同仓关联匹配器（`isRelatedIssuePr`）、打开关联 PR 检查与已合并兄弟 PR 部署义务核查 | `test/tri-agent-auto.test.js` |
| 已有（复用，不修改） | `scripts/ci/tri-agent-lib.mjs` | `GitHubApi.prototype.request`（支持 `{ accept }`）、`GitHubApi.prototype.closeIssue`、`classifyManagement`、`parsePipelineBranch`、`stripManagedMarker`、`GATE_CONTEXT`、`runGit` | `test/tri-agent-gate.test.js` |
| 已有（复用，不修改） | `scripts/ci/tri-agent-control.mjs` | `findPlanFile`、`isValidRequireDesignPaths` | `test/tri-agent-auto.test.js` |
| 已有（复用，不修改） | `deploy/deploy.sh` | `check_auto_deploy`（调用 `node scripts/ci/tri-agent-auto.mjs verify-deploy-range "$deployed_sha"`）与 `check_auto_maintenance`（消费 `scripts/ci/check-deploy-maintenance.mjs`） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `test/tri-agent-auto.test.js` | 更新 `testConfig`、`pull`、`fixture`（补 `closeIssue`、`contents` 读取与 `pulls?state=closed` 历史 PR 查询 mock）；新增三分法、版本特判、护栏阻断、清单校验、标签覆盖、关单幂等与兄弟 PR 延期、`verifyDeployRange` 用例 | 本文件自身 |
| 已有（代码阶段同步） | `docs/tri-agent-dev-workflow.md` | §1.2 节点表、标签规范表、护栏例外、兄弟 PR 延期规则、启用顺序与版本滞后说明（同步目标版本头部） | `npm run check:pre-merge` |
| 已有（代码阶段同步） | `docs/deployment.md` | §3 讨论组配套升级与回退、§6 GitHub Actions 部署、文末更新历史（同步目标版本头部） | `npm run check:pre-merge` |
| 已有（代码阶段同步） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 基于实施时 `main` 递增下一 patch 版本（当前 `v1.49.2` → `v1.49.3`） | `test/version.test.js`、`npm run check:pre-merge` |

### 4.2 配置 Schema 与校验契约（`.github/tri-agent.json`）

`automation.code_merge_to_deploy` 目标结构：

```json
"code_merge_to_deploy": {
  "enabled": false,
  "allowed_mergers": ["zxq1002"],
  "no_deploy_paths": [
    "docs/**",
    "test/**",
    ".github/**",
    "scripts/ci/**",
    "scripts/check-history.mjs",
    "scripts/check-pre-merge.mjs",
    "scripts/check-sensitive.mjs",
    "cli/**",
    ".githooks/**",
    ".gitignore",
    ".sensitive-words",
    "README.md",
    "CHANGELOG.md"
  ],
  "version_only_paths": [
    "package.json",
    "package-lock.json"
  ],
  "skip_agents": true
}
```

配置校验规则（由 `scripts/ci/tri-agent-auto.mjs` 内部规则加载器统一执行，`handleAutomation` 与 `verifyDeployRange` 共用；任一不合法即抛出 `Error`，保证零派发、零评论、零关单）：

1. **`require_design_paths`**：必须满足非空数组且复用 `isValidRequireDesignPaths(rules)` 字面路径语法校验（无 glob、无前导 `/`、无反斜杠、无 `..` / `.` 路径段、无 `//`）；目录项（`/` 结尾）转成 `${rule}**` 并同时匹配目录名自身。
2. **`no_deploy_paths`**：必须是数组，且每一项均须同时通过以下双层防 Fail-Open 校验：
   - **语法与安全前缀白名单校验**：
     - 必须为非空已修剪字符串，不得以 `/` 开头，不得包含 `\` 或 `//`，按 `/` 切分后不得包含 `.` 或 `..` 路径段；
     - 禁止全仓库级或首段纯通配符模式（拒绝 `**`、`*`、`**/...`、`*/...`），并禁止花括号展开字符 `{` / `}`（拦截 `{docs,src}/**`）；
     - 必须严格落入显式非运行时安全白名单：
       - 允许目录前缀（`<dir>/**` 或 `<dir>/...`）：`docs/`、`test/`、`.github/`、`scripts/ci/`、`cli/`、`.githooks/`；
       - 允许受限校验脚本精确清单：`scripts/check-history.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-sensitive.mjs`；拒绝 `scripts/check-*.mjs` 通配与 `scripts/check-*` 前缀；`scripts/check-public-url.mjs` 因 `deploy/deploy.sh` 在部署时执行并写入生产 `PUBLIC_URL`，必须保持 `deploy`，不得列入 `no_deploy_paths`；
       - 允许根目录精确文件：`README.md`、`CHANGELOG.md`、`.gitignore`、`.sensitive-words`；
     - 禁止在 `no_deploy_paths` 中显式列出生产维护护栏精确路径 `scripts/ci/check-deploy-maintenance.mjs`。
   - **运行时/未知/护栏探针负向断言（纵深防御）**：任一 `no_deploy_paths` 模式均不得匹配以下探针路径：`__tri_agent_probe__`、`__tri_agent_probe__/probe`、`src/app.js`、`src/db.js`、`src/db/migration.js`、`public/app.js`、`deploy/deploy.sh`、`discuss/worker.py`、`scripts/vendor.mjs`、`scripts/check-public-url.mjs`、`scripts/check-claude-hook.py`、`package.json`、`package-lock.json`、`Dockerfile`。
3. **`version_only_paths`**：必须是数组（允许空数组以显式关闭版本特判）；每一项必须属于受支持的精确字面路径白名单 `['package.json', 'package-lock.json']`（拒绝其他路径、glob、前导 `/`、空白或 `..`）。

### 4.3 三分法接口与判定契约（共享模块 `scripts/ci/tri-agent-delivery.mjs`）

`tri-agent-auto.mjs` 与 `verify-deploy-issues.mjs` 共用同一套分类函数；导出生产部署护栏例外常量与以下函数，供分发、部署关单与单元测试直接调用：

- **常量 `DEPLOY_GUARD_MANUAL_PATHS`**：`new Set(['scripts/ci/check-deploy-maintenance.mjs'])`，表示在自动部署切换前直接于线上容器执行的生产维护护栏脚本，即使位于 `scripts/ci/` 下也必须保留人工部署拦截。

#### 1. `classifyPath(path, config)`
- **职责**：纯路径同步分类，不读取文件内容。
- **输入**：仓库相对 POSIX 路径 `path`、已校验规则或 `config`。
- **判定顺序与不变量**：
  1. 若 `path` 命中 `DEPLOY_GUARD_MANUAL_PATHS` → 直接返回 `'manual'`（**优先于 `no_deploy_paths`**，确保 PR 分类与 `verifyDeployRange` 均拦截生产维护护栏变更）；
  2. 否则若 `path` 为非空合法相对路径且命中 `no_deploy_paths` → 返回 `'no-deploy'`（普通 `.github/**` 与其余 `scripts/ci/**` 仍优先于 `require_design_paths`）；
  3. 否则若 `path` 命中 `require_design_paths`（目录规则含目录名自身及子路径）→ 返回 `'manual'`；
  4. 否则（含 `package.json`、`package-lock.json`、`src/**`、`public/**`、`Dockerfile`、`scripts/check-public-url.mjs`、`scripts/check-claude-hook.py` 及任意未知新目录）→ 返回 `'deploy'`。

#### 2. `isVersionOnlyChange(filePath, { api, baseSha, headSha })`
- **职责**：异步判断 `package.json` 或 `package-lock.json` 在 `baseSha` 与 `headSha` 之间是否仅版本号字段发生变化。
- **读取方式**：经 `api.request('GET', '/repos/<repo>/contents/<encodedPath>?ref=<encodedSha>', { accept: 'application/vnd.github.raw+json' })` 拉取原始文件内容（`application/vnd.github.raw+json` 支持最大 100 MB，避免 `package-lock.json` 触发 1 MB base64 截断，且不依赖本地 git 历史）。
- **比对契约**：
  1. 校验 `filePath` 在白名单 `['package.json', 'package-lock.json']` 内，且 `baseSha`、`headSha` 均为 40 位十六进制 SHA；不满足立即返回 `false`。
  2. 拉取两侧内容，要求两侧均为非 `null`、非数组的普通 JSON 对象（`GitHubApi.request` 解析合法 JSON 对象时直接返回对象；若原始内容不是合法 JSON 会返回字符串，立即按失败处理）。
  3. 要求两侧均存在字符串类型的顶层 `version`（防止删除 `version` 字段或改为非字符串被误判为无变更）。
  4. 对 `package-lock.json`，若任一侧包含 `packages[""]`，要求两侧 `packages[""]` 均为普通对象且存在字符串类型 `version`。
  5. 在不修改原对象的前提下拷贝并剥离顶层 `version`（`package-lock.json` 另剥离 `packages[""].version`），使用 Node.js 内置 `node:util` 的 `isDeepStrictEqual` 执行深度严格比较。
  6. 仅当深比较返回 `true` 时返回 `true`；任何网络错误、HTTP 非 2xx（含 404）、JSON 非法或字段结构不符均捕获并返回 `false`（Fail-Safe，调用方将其归为 `deploy`）。

#### 3. `classifyFile(file, { config, api, baseSha, headSha })`
- **职责**：对单个 PR 文件条目（`{ filename, previous_filename, status }`）执行完整三态分类与路径完整性校验。
- **单条目校验与判定契约**：
  1. **完整路径与改名旧路径校验**：`file` 必须为非空对象且 `filename` 为合法非空相对 POSIX 路径（无前导 `/`、无 `\`、无 `//`、无 `.` / `..` 路径段）；若 `file.status === 'renamed'`，**必须提供**同样合法的 `previous_filename`（缺失、为空或路径非法立即抛错，防止改名旧路径丢失导致 `src/db/x → docs/x` 被误判为 `no-deploy`）；若 `previous_filename !== undefined && previous_filename !== null`，同样须为合法相对 POSIX 路径。
  2. 对 `filename` 与可选的 `previous_filename` 分别调用 `classifyPath`；路径级优先级固定为 **`manual > deploy > no-deploy`**（因此 `src/db/x → docs/x`、`src/db/x → src/y` 与 `scripts/ci/check-deploy-maintenance.mjs → docs/x` 均判 `manual`，`docs/x → src/x` 与 `src/x → docs/x` 均判 `deploy`，`docs/x → docs/y` 判 `no-deploy`）。
  3. 仅当满足以下全部条件时，进一步调用 `isVersionOnlyChange`：
     - 当前合并结果非 `manual`；
     - `!file.previous_filename`（排除重命名）；
     - `file.status === undefined || file.status === 'modified'`（排除新增/删除/重命名，兼顾单元测试省略 `status` 的夹具）；
     - `file.filename` 在配置 `version_only_paths` 中。
     若 `isVersionOnlyChange` 返回 `true`，该文件归为 `'no-deploy'`；否则归为 `'deploy'`。
- **PR 级聚合（严格保证 `manual > deploy > no-deploy` 且禁止见 `deploy` 提前返回）**：
  1. **阶段一（全量清单完整性校验）**：在任何分类短路、`isVersionOnlyChange` 读取或写操作前，校验 `pr.changed_files` 为正整数且 `files.length === pr.changed_files`，并对 `files` 全部条目执行 `filename` 与 `previous_filename`（含 `status === 'renamed'` 必填）合法性校验；任一不合规立即抛错（零派发、零评论、零关单）。
  2. **阶段二（全量纯路径扫描）**：遍历全量文件的新路径 `filename` 与改名旧路径 `previous_filename` 调用 `classifyPath`；只要**任一路径**命中 `'manual'`，最终分类立即确定为 `'manual'`（不调用 Contents API）；绝不在扫描中途因遇到普通 `'deploy'` 路径而直接返回，必须扫完全量路径确认零 `'manual'` 后，若存在不具备版本特判资格的 `'deploy'` 文件（如 `src/app.js` 或新增/删除/重命名的 `package.json`），才安全确定为 `'deploy'`（跳过冗余 Contents API 读取）。
  3. **阶段三（版本特判）**：仅当全量文件均为 `'no-deploy'` 或具备版本特判资格的已修改 `version_only_paths` 文件时，逐一调用 `isVersionOnlyChange`；任一返回 `false` → `'deploy'`，全部返回 `true` → `'no-deploy'`。

**分类合并规则表**：文件级先分别判定新旧路径，再按风险从高到低合并；PR 级先看任一文件是否为 `manual`，否则看任一文件是否为 `deploy`，只有全部文件为 `no-deploy` 才判 `no-deploy`。

| 组合 | 合并结果 | 说明 |
|---|---|---|
| `manual` + `deploy` | `manual` | 高风险路径优先 |
| `manual` + `no-deploy` | `manual` | 旧路径或新路径命中高风险即人工部署 |
| `deploy` + `no-deploy` | `deploy` | 任一路径为运行时即需要部署 |
| `manual` + `deploy` + `no-deploy` | `manual` | 最高风险优先 |

| 改名示例 | 旧路径分类 | 新路径分类 | 结果 |
|---|---|---|---|
| `docs/x` → `src/x` | `no-deploy` | `deploy` | `deploy` |
| `src/db/x` → `docs/x` | `manual` | `no-deploy` | `manual` |
| `src/db/x` → `src/y` | `manual` | `deploy` | `manual` |
| `docs/x` → `docs/y` | `no-deploy` | `no-deploy` | `no-deploy` |

### 4.4 `tri-agent:require-deploy` 覆盖标签契约

- 常量 `REQUIRE_DEPLOY_LABEL = 'tri-agent:require-deploy'`，严格区分大小写精确匹配。
- 在 `code_merge_to_deploy` 执行分类前核验 `issue.labels` 为合法数组且每项含字符串 `name`；若标签结构损坏则抛错（Fail-Safe，零派发、零关单）。
- 当 PR 路径分类结果为 `'no-deploy'` 且 `issue.labels` 包含 `tri-agent:require-deploy` 时：
  - 将动作提升为 `'manual'`；
  - 使用一次性标记 `<!-- tri-agent-auto:manual-deploy:${pr.number} -->` 在 Issue 留言，明确说明因带有 `tri-agent:require-deploy` 标签而保持打开并等待人工部署（不派发 `deploy.yml`，不关单）。
- 当分类本就为 `'manual'` 或 `'deploy'` 时，维持各自原有行为（`'manual'` 已等待人工部署，`'deploy'` 已派发部署）。

#### 部署关单入口的覆盖标签与包含性复核

`tri-agent:require-deploy` 不能只在分发器生效，且“全部关联 PR 已包含”必须在**候选发现层**落实：现有 `resolveLinkedIssue` 会在时间线中的 A 可关单时直接返回，也会在仓库列表某一页首次满足时提前返回。若同 Issue 的 B 只出现在后续页，单独改 `evaluateIssue` 仍会在 B 未部署时误关单。

因此：

1. **完整候选收集**：`resolveLinkedIssue` 先收集时间线全部页的 cross-referenced PR 与仓库 `state=closed&base=main` 全部页中 `merged_at` 非空、按纳管标记/流水线分支/`referencesIssue` 关联的 PR，按编号去重；候选按 `base.repo.full_name === repo` 且 `base.ref === 'main'` 限定，**不要求 head 同仓**，以保留从 fork 合并到本仓 main 的 Code PR；分发器的打开 PR 扫描仍要求 head 同仓。任一页读取失败、分页结果不完整或无法确认候选范围时，直接返回 `close: false` 并留言，不再提前返回。
2. **包含性与 no-deploy 豁免**：在完整候选集上：
   - 前提：至少一个关联 Code PR 已包含于 `deployedSha`；若一个都没有，直接 `close: false`，不进入豁免；
   - 已包含于 `deployedSha` 的 Code PR 通过；
   - 对其余未包含的 Code PR 用共享分类器（`classifyFile`，含版本号特判）判定：仅当可证明为 `no-deploy` 时豁免；`deploy`/`manual` 或读取/校验/版本比较失败均阻塞并列出 PR。
3. **模式与标签矩阵**：

| 模式 | 无 `tri-agent:require-deploy` | 有 `tri-agent:require-deploy` |
|---|---|---|
| 自动部署（`auto_merge_sha` 非空） | 允许 `no-deploy` 豁免；其余未包含 PR 阻塞 | 不关单，留言等待人工部署 |
| 手动部署（显式传 `issue_numbers`） | 允许 `no-deploy` 豁免 | 本次使用过豁免 → 不关单并留言；全部关联 PR 已包含 → 可关单 |

两种模式都在 `closeIssue` 前最后读取标签；读取失败或 `labels` 结构非法时，两种模式均不关单（Fail-Safe）。

4. **部署与健康核验不变**；只有关单判定被上述规则约束。
5. **切换边界**：已派发运行的工作流定义与脚本由触发 SHA 固定。实现合并前派发的旧部署没有这些检查，无法追溯修复；启用或依赖该保护前，先确认没有使用旧脚本的 `verify-issues` 在途运行（必要时等待其结束或人工处理）。实现合并后派发的运行，其 SHA 已包含本检查，因此能拦截后续新增标签。

### 4.5 `no-deploy` 自动关单、统一关联阻塞检查与关单前最终复核契约

当 PR 分类为 `'no-deploy'` 且初始检查未带 `tri-agent:require-deploy` 时，执行以下流程（前置已通过本仓合并身份、`allowed_mergers`、`issue.state === 'open'`、原 `head_sha` 的 `ci` 与 `tri-agent-gate` 均 `success` 核验）：

1. **统一同仓关联规则并识别阻塞 PR（打开关联 PR + 已合并但部署义务未确认的兄弟 Code PR）**：
   - 保留现有 `hasOpenPipelinePr` 供 `issue_to_design` 与 `design_merge_to_code` 复用；在 `no-deploy` 关单分支中抽出统一关联匹配器 `isRelatedIssuePr(other, issueNumber, repo, { requireSameHeadRepo })`：
     - 始终排除当前 PR（`other.number !== pr.number`，避免合并瞬间 GitHub 列表接口短暂最终一致性将当前 PR 误判为仍打开）；
     - 满足以下任一条件即判定为关联该 Issue：
       1. 含有效持久纳管标记且 `classified.marker.issue_number === issueNumber`（`!classified.error`）；
       2. 分支命中 `parsePipelineBranch(other.head?.ref)?.issue_number === issueNumber`;
       3. 对 `stripManagedMarker(other.body)` 去除纳管注释后，复用现有 `scripts/ci/verify-deploy-issues.mjs` 导出的 `referencesIssue(body, issueNumber)` 或其等价正则，同时接受 `Relates to #<issueNumber>` 与 `Relates to: #<issueNumber>` 两种冒号形式（忽略大小写，编号后要求非数字边界 `(?!\d)`，防止 `Relates to #1510` 误匹配 `#151`）；不得只实现无冒号形式。
   - **统一阻塞扫描 `scanBlockingPrs(api, issueNumber, currentPr, config)`**：一次 `GET /repos/${api.repo}/pulls?state=all&base=main&per_page=100&page=<N>` 分页扫描，对每个 `other.number !== currentPr.number` 的 PR 分类：
     - `other.state === 'open'`：仅对同仓 head（`other.head?.repo?.full_name === repo`）且 `isRelatedIssuePr(..., { requireSameHeadRepo: true })` 命中的 PR 视为阻塞；无论 Design PR、流水线 Code PR，还是仅凭正文 `Relates to #<N>` / `Relates to: #<N>` 关联的同仓运行时 PR；
     - `other.merged_at` 非空且非 Design PR（`classified.marker?.phase === 'design'` 或 `parsePipelineBranch(other.head?.ref)?.phase === 'design'`）：按 `other.base?.repo?.full_name === repo` 且 `other.base?.ref === 'main'` 纳入，**不要求 head 同仓**（保留从 fork 合并到本仓 `main` 的运行时 PR），再用 `isRelatedIssuePr(..., { requireSameHeadRepo: false })` 判定关联；读取完整 PR（`api.getPull`）与文件清单（`api.getPullFiles`），用同一套三阶段分类逻辑判定；仅当可被证明为 `'no-deploy'` 时视为无部署义务，若判定为 `'deploy'` / `'manual'` 或读取/清单校验/版本比对失败（Fail-Safe），即视为存在未确认的部署义务，阻塞；
     - 其他（已关闭未合并、已合并 Design PR）忽略。
   - 初次关单检查与第 3 步关单前最终复查均调用同一个 `scanBlockingPrs`，保证打开与已合并两种状态在同一轮扫描快照内被覆盖，避免两次独立扫描之间的竞态。
   - 若上述任一检查命中阻塞 PR：检查一次性标记 `<!-- tri-agent-auto:no-deploy-deferred:${pr.number} -->`，未留言时在 Issue 评论说明 PR `#${pr.number}` 无需生产部署但仍有其他打开 PR 或尚未确认部署完成的关联 Code PR（列出 PR 编号），保持 Issue 打开，返回 `skipped`。
2. **两段式幂等评论（评论前复核 Issue 状态与覆盖标签；回执仅用于评论去重）**：
   - 关单评论标记：`<!-- tri-agent-auto:no-deploy-close:${pr.number} -->`（复用 `hasReceipt`，仅采信 `github-actions[bot]` 评论，防人工伪造；**仅用于评论去重**，绝不凭此跳过状态、标签或关单前复核）。
   - 在分页扫描结束后，若 `hasReceipt(api, number, closeMarker)` 为 `false`：先重新读取 `api.getIssue(number)` 校验 `issue.state === 'open'`（否则返回 `skipped`，零写入）与 `issue.labels` 合法性（非法则抛错），若此时已出现 `tri-agent:require-deploy` 标签则转为 `manual` 写入一次性人工部署提示（`<!-- tri-agent-auto:manual-deploy:${pr.number} -->`）并保持打开（不写关单评论、不关单，返回 `skipped`）；确认仍无覆盖标签后，再写入包含 `closeMarker`、PR 编号、`merge_commit_sha`、非运行时/仅版本号判定说明与双绿核验结果的评论。
   - 若 `hasReceipt` 已为 `true`（例如上次评论成功但 `closeIssue` 失败后的重投），跳过重复写入关单评论，继续进入第 3 步关单前最终复核。
3. **调用 `closeIssue` 前最后复核阻塞 PR、Issue 状态与覆盖标签**：
   - 在全部耗时分页查询与评论步骤结束后、调用 `api.closeIssue(number)` 前，**再次调用 `scanBlockingPrs`**（同一 `state=all` 扫描，排除当前 PR）；若发现分页查询期间、关单评论发出后或最终复查前新出现/新合并的打开关联 PR 或已合并未确认部署的运行时 PR，按延期分支写入一次性 `<!-- tri-agent-auto:no-deploy-deferred:${pr.number} -->` 留言（未留言时）并保持 Issue 打开，零 `closeIssue` 调用。
   - 完成上述复查后，**最后一次**读取 `api.getIssue(number)`：
     - 若 `issue.state !== 'open'`，直接返回 `skipped`（零 `closeIssue` 调用）；
     - 校验 `issue.labels` 为合法数组且每项含字符串 `name`（结构损坏立即抛错，零 `closeIssue` 调用）；
     - 若发现 `tri-agent:require-deploy` 标签（例如维护者在分页扫描期间、关单评论发出后或失败重投前加上该标签）：**禁止调用 `api.closeIssue`**，检查并写入一次性 `<!-- tri-agent-auto:manual-deploy:${pr.number} -->` 人工部署提示（说明检测到 `tri-agent:require-deploy` 覆盖标签，Issue 保持打开等待人工部署），保持 Issue 打开并返回 `skipped`。
   - 仅当本次最终 `getIssue` 读取确认 `issue.state === 'open'` 且不含 `tri-agent:require-deploy` 时，才调用现有 `api.closeIssue(number)`（`PATCH /repos/<repo>/issues/<N>`，`{ state: 'closed', state_reason: 'completed' }`）并返回 `{ outcome: 'closed', message: ... }`。

### 4.6 `verifyDeployRange` 解耦契约

`verifyDeployRange(from, config, cwd = process.cwd())` 改动要点：

- 保持命令行调用方式（`node scripts/ci/tri-agent-auto.mjs verify-deploy-range <sha>`）与返回值（`'already-deployed'` / `'forward'`）不变，与 `deploy/deploy.sh` 完全兼容；
- 校验 `config` 合法性（非法配置仍抛错 Fail-Safe）；
- 沿用 `git diff --no-renames --name-only -z <base> <head>` 获取完整路径清单（`--no-renames` 保证改名拆出新旧两条路径）；
- 仅当存在路径满足 `classifyPath(path, rules) === 'manual'` 时抛错阻断自动部署；
- `docs/**`、`.github/**`、`test/**` 以及普通 `scripts/ci/**`（如 `scripts/ci/tri-agent-auto.mjs`、`scripts/ci/check-design-docs.mjs`）等 `no-deploy` 路径与 `src/**`、`public/**` 等普通 `deploy` 路径均返回 `'forward'` 放行；而 `scripts/ci/check-deploy-maintenance.mjs`（生产维护护栏精确例外）与 `discuss/**`、`deploy/**`、`src/db/**`、`src/db.js` 均判 `'manual'` 并抛错阻断自动部署。

### 4.7 文档与版本同步契约（代码实施阶段执行）

> 说明：因父提交已将项目推进至 `v1.49.2`（`CHANGELOG.md` 最新日期 `2026-12-03`），原 Issue 中 `v1.49.1 → v1.49.2` 的版本目标已被占用。代码实施 PR 须基于实施时 `main` 的当前版本递增下一 patch 版本（按当前基线为 `v1.49.2 → v1.49.3`；若实施时 `main` 已继续推进则顺延递增 patch）。

1. **`docs/tri-agent-dev-workflow.md`**：
   - 更新头部版本为实施目标版本（当前基线对应 `v1.49.3`）与实施日期；
   - §1.2 节点表：`code_merge_to_deploy` 改写为 `manual` / `no-deploy` / `deploy` 三态说明，替换 `skip_if_paths` 为 `no_deploy_paths` 与 `version_only_paths`，写明 `scripts/ci/check-deploy-maintenance.mjs` 护栏精确例外、`no-deploy` 关单前置条件、统一同仓关联规则（含普通分支仅正文 `Relates to #<N>` / `Relates to: #<N>` 关联 PR）与已合并未确认部署兄弟 Code PR 保守延期策略，以及关单前通过 `scanBlockingPrs`（`state=all`）复查打开与已合并未确认部署的关联 PR、最后状态/覆盖标签复核与幂等重投行为；
   - §1.2 标签规范表：新增 `tri-agent:require-deploy`（建议颜色 `#D93F0B`），说明用途（如 `scripts/ci/verify-deploy-issues.mjs` 需真实部署验证）及人工创建方式；
   - 补充启用顺序（先合并实现 PR 保持 `enabled: false`，再以单行 PR 开启）、开启后运行时 PR 合并前须开启维护模式的前提，以及非运行时 PR 免部署可能造成 `/api/v1/ping` 版本号滞后至下次运行时部署的说明。
2. **`docs/deployment.md`**：
   - 更新头部版本为实施目标版本（当前基线对应 `v1.49.3`）、日期及文末「本文更新历史」；
   - §3「讨论组配套升级与回退」与 §6「通过 GitHub Actions 部署」同步说明：三态分流、`verifyDeployRange` 仅阻断 `manual` 路径（`docs/**` / `.github/**` 与普通 `scripts/ci/**` 不再阻断后续自动部署，但 `scripts/ci/check-deploy-maintenance.mjs` 等仍保持人工部署拦截）、维护模式前提、`tri-agent:require-deploy` 覆盖标签在分发器与自动部署关单入口生效（手动部署按包含性与 `no-deploy` 豁免契约关单）、以及版本号滞后现象。
3. **版本同步**：`package.json`、`package-lock.json`（顶层 `version` 与 `packages[""].version`）、`README.md`、`CHANGELOG.md` 同步升级至上述实施目标版本（当前基线对应 `v1.49.3`）。

### 4.8 假设与需要维护者确认的点

1. **`scripts/check-*` 收窄为精确清单（重点建议确认）**：Issue 正文列出 `scripts/check-*`，但核查 `deploy/deploy.sh:406,538` 发现 `scripts/check-claude-hook.py` 会上传至服务器 `/opt/ai-sota-discuss/` 并计入 `discussion_bundle_digest`；同一脚本第 167–179 行还会在部署时执行 `scripts/check-public-url.mjs` 并写入生产 `PUBLIC_URL`。本方案将免部署规则收窄为精确清单 `scripts/check-history.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-sensitive.mjs`，`scripts/check-claude-hook.py` 与 `scripts/check-public-url.mjs` 保持 `deploy`。请维护者确认是否采纳该收窄。
2. **生产维护护栏精确例外路径（重点建议确认）**：Issue 正文将 `scripts/ci/**` 列入 `no_deploy_paths`，但核查 `deploy/deploy.sh:609` 发现 `scripts/ci/check-deploy-maintenance.mjs` 会直接经 stdin 送入线上容器执行。本方案将其设为 `DEPLOY_GUARD_MANUAL_PATHS` 精确例外，使 PR 分类与 `verifyDeployRange` 均保留 `manual` 人工部署拦截，而普通 `scripts/ci/**`（如 `scripts/ci/tri-agent-auto.mjs`、`scripts/ci/verify-deploy-issues.mjs`）保持 `no-deploy`。请维护者确认。
3. **实施版本号与控制面双审入口同步**：Issue 正文写 `v1.49.1 → v1.49.2`，但 `v1.49.2` 已被 #150 占用。本方案头部已对齐当前 `main`（`v1.49.2` / `2026-12-03`），并将代码实施目标调整为基于实施时 `main` 递增的下一 patch 版本（当前为 `v1.49.3`）；同时因 `FORBIDDEN_CODE_PATHS` 禁止自动化提交 `.github/` 与 `scripts/ci/`，代码阶段将由维护者本地创建标准 `feat/issue-151-*` PR 并经 `tri-agent-gate.yml`（`mode=sync-marker`）+ `tri-agent-dev.yml`（`action=review_pr`）走完整双审流程（详见 §7）。请维护者确认。
4. **`tri-agent:require-deploy` 与包含性契约**：标签把 `no-deploy` 提升为 `manual`，自动部署一律不关单；带标签的手动部署若本次使用过豁免则保持打开，只有全部关联 Code PR 已包含才关单。无标签时，未包含的 PR 仅在可证明 `no-deploy` 时豁免；任何模式下都必须至少有一个关联 Code PR 已包含。维护者完成手动部署后移除标签。

---

## 5. 测试与验收

### 5.1 单元测试矩阵（`test/tri-agent-auto.test.js`）

`fixture()` 补充 `closeIssue`（支持注入 `closeFailed` 故障）、`contents` 读取模拟（支持按 `(sha, path)` 返回内容或抛出 HTTP 404/500），以及 `pulls?state=all&base=main` 查询（覆盖打开、已合并与已关闭未合并）与按 PR 号读取历史合并 PR 详情与文件清单；`pull()` 补充 `base.sha`；主仓 `.github/tri-agent.json` 契约测试断言已删除 `skip_if_paths`、存在合法 `no_deploy_paths` 与 `version_only_paths`（不把 `enabled === false` 写死在断言中，确保后续单行启用 PR 无需改测试）。

| # | Issue 验收条件 | 测试用例设计与预期断言 |
|---|---|---|
| 1 | 仅 `docs/**` + `README` + `CHANGELOG` + 版本号 → `no-deploy`，不派发，自动关单 | `files` 含 `docs/a.md`、`README.md`、`CHANGELOG.md`、`package.json`（仅 `version` 变化）；断言 `outcome === 'closed'`、`calls` 为空、Issue 写入含 `no-deploy-close:<PR>` 标记的评论且状态变为 `closed` |
| 2 | 仅 `.github/**` + `scripts/ci/**`（普通脚本） + `test/**` + 版本号 → `no-deploy`，自动关单 | `files` 含 `.github/tri-agent.json`、`scripts/ci/tri-agent-auto.mjs`、`scripts/ci/check-design-docs.mjs`、`test/tri-agent-auto.test.js`、`package.json`（仅 `version` 变化）；验证 `no_deploy_paths` 优先于 `require_design_paths`，断言不派发且自动关单；对比测试修改 `scripts/ci/check-deploy-maintenance.mjs`（含与其他普通 CI 混合）判 `manual`、零派发且 Issue 保持打开 |
| 3 | `package.json` 改依赖或 scripts → `deploy` | 修改 `dependencies` 或 `scripts`（含同时改 `version`、读取 404、JSON 损坏、删除 `version` 字段）；断言 `isVersionOnlyChange` 返回 `false`，派发 `deploy.yml` 且不直接关单 |
| 4 | `package-lock.json` 仅版本号变化 → `no-deploy` | 仅改变顶层 `version` 与 `packages[""].version` 判 `no-deploy` 并关单；改变 `packages[""].dependencies` 或子包节点判 `deploy` |
| 5 | `src/app.js` 或 `public/**` 或 `Dockerfile` → `deploy` | 逐一验证派发 `deploy.yml` 且传递 `issue_numbers`、`auto_merge_sha`、`skip_agents` |
| 6 | `src/db/migration.js`、`deploy/deploy.sh`、`discuss/**` → `manual`，Issue 保持打开 | 另含 `src/db.js`、`deploy`、`scripts/ci/check-deploy-maintenance.mjs`（护栏阻断）、`scripts/check-claude-hook.py` 与 `scripts/check-public-url.mjs`（均判 `deploy` 对比）；`manual` 用例断言写入一次性 `manual-deploy:<PR>` 评论、零派发、Issue 保持 `open`；**文件顺序无关性对比**：`[src/app.js, discuss/worker.py]` 与 `[discuss/worker.py, src/app.js]` 两种顺序均判 `manual`、零派发、零 Contents API 调用 |
| 7 | `docs/x` → `src/x` 判 `deploy`；`src/db/x` → `docs/x` 判 `manual` | 逐条覆盖 Issue 四行改名示例及 PR 级合并矩阵：**`src/db/x → src/y`**（单个改名条目旧路径 `manual`、新路径 `deploy`，断言零派发、零关单、Issue 保持 `open` 且写入 `manual-deploy:<PR>` 提示）、`docs/x → src/x` 判 `deploy`、`src/db/x → docs/x` 判 `manual`、`docs/x → docs/y` 判 `no-deploy`；补充 `src/x → docs/x` 判 `deploy`、`scripts/ci/check-deploy-maintenance.mjs → docs/x` 判 `manual`、`package.json` 改名/删除判 `deploy`，以及多文件 PR 级合并（`manual + deploy`、`manual + no-deploy`、`deploy + no-deploy`、`manual + deploy + no-deploy`） |
| 8 | 未知新目录 → `deploy` | 如 `experimental/foo.js`、`scripts/vendor.mjs`；断言默认归 `deploy`（Fail-Safe） |
| 9 | 文件清单不完整、`no_deploy_paths` 含非法/Fail-Open 模式 → 抛错，零派发、零关单 | 覆盖 `changed_files !== files.length`、`changed_files < 1`、**数量匹配（`changed_files === 1`）但 `status: 'renamed'` 缺 `previous_filename` 或旧路径为空/非法**；`no_deploy_paths` 含 `**`、`*`、`**/*`、`**/a`、`*/a`、`../a`、`/docs/**`、`docs\\a`、`{docs,src}/**`、非数组，以及 **Fail-Open 反例**（`src/**`、`public/**`、`deploy/**`、`discuss/**`、`scripts/*.mjs`、`scripts/check-*`、`package*.json`、`Dockerfile`、`scripts/check-public-url.mjs`、`scripts/ci/check-deploy-maintenance.mjs`）；`version_only_paths` 含非法路径、`issue.labels` 损坏；全部 `assert.rejects` 且 `calls` / `comments` / `closed` 均为空 |
| 10 | `no-deploy` 但 Issue 还有其他打开 PR 或未确认部署的已合并兄弟 Code PR → 不关单并留言 | ① 打开的关联 PR（分页 + 排除当前 PR）：含纳管流水线 PR，以及**无纳管标记、使用普通分支（如 `chore/hotfix-runtime`）且正文 `Relates to #151` 或 `Relates to: #151` 为唯一关联依据的同仓打开 PR**均触发 `no-deploy-deferred:<PR>` 并保持打开（另测 `Relates to #1510` 不会误匹配 `#151`）；② **先合并运行时 PR（如 `src/app.js`，部署未成功、Issue 保持打开），后合并同 Issue 文档 PR** → 保守延期留言 `no-deploy-deferred:<PR>` 且不关单；③ 对照：先合并首个 `no-deploy` 文档 PR，后合并第二个文档 PR → 无未确认部署义务，正常自动关单；④ **正文 `Relates to #151` 的 fork 运行时 PR A 先合入本仓 `main` 且未部署，随后本仓文档 PR B 合并**：`scanBlockingPrs` 按 base 仓库/分支把 A 纳入，B 写 `no-deploy-deferred:<PR>` 且 `closeIssue` 零调用 |
| 11 | `no-deploy` 关单失败后重投 → 不重复评论，重试关单（且重投前/关单前实时复核） | 首次 `closeFailed = true` 断言抛错、评论数为 1、Issue 仍 `open`；恢复 `closeFailed = false` 重投，断言评论数仍为 1、`outcome === 'closed'`、Issue 变为 `closed`；再次重投因 Issue 已关闭直接 `skipped`；**运行中与重投前复核护栏用例**：① 已有 `no-deploy-close` 回执但重投前 Issue 新增 `tri-agent:require-deploy` 时禁止关单；② **同一次运行期间在分页历史 PR 扫描期间或 `no-deploy-close` 评论发出后、`closeIssue` 调用前**新增 `tri-agent:require-deploy` 时，`closeIssue` 零调用、写入 `manual-deploy:<PR>` 提示且 Issue 保持 `open`；③ 同一窗口内新出现一个仍打开的关联运行时 PR 时，`closeIssue` 零调用、写入 `no-deploy-deferred:<PR>` 留言且 Issue 保持 `open`；④ 在 `no-deploy-close` 评论写入后、最终复查前，同 Issue 的运行时 PR 完成合并（此前未出现在初次打开列表）时，最终 `state=all` 扫描命中已合并未确认部署兄弟 PR，`closeIssue` 零调用、写入 `no-deploy-deferred:<PR>` 留言且 Issue 保持 `open` |
| 12 | `tri-agent:require-deploy` 可把 `no-deploy` 提升为人工部署 | 纯 `scripts/ci/verify-deploy-issues.mjs` 改动且 Issue 带 `tri-agent:require-deploy`（覆盖入口即存在、查询期间新增及评论发出后、`closeIssue` 前新增三种时机）：断言不派发、不关单、写入一次性人工部署提示；大小写错误变体（`Tri-Agent:Require-Deploy`）不生效 |
| 13 | `verifyDeployRange` 差异含 `docs/**` / `.github/**` 允许自动部署，含 `discuss/**` 或护栏脚本阻断 | 在临时 Git 仓库分别提交 `docs/a.md`、`.github/workflows/ci.yml`、`scripts/ci/tri-agent-auto.mjs`、`scripts/ci/check-design-docs.mjs` → 返回 `'forward'`；提交 `discuss/worker.py` / `deploy/deploy.sh` / `src/db/m.js` / `scripts/ci/check-deploy-maintenance.mjs` → 抛错阻断 |
| 14 | 全量自检通过 | 代码阶段执行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0 |
| 15 | 自动/手动关单入口尊重 `tri-agent:require-deploy` | 模式矩阵：自动+标签 → 不关单；自动无标签、未包含 B 为 `deploy` → 不关单；自动无标签、B 为 `no-deploy` → 豁免并关单；手动+标签且本次使用过豁免 → 不关单；手动+标签且全部已包含 → 可关单；两种模式在 `closeIssue` 前读取标签失败/结构非法 → 不关单；手动核验期间新增标签 → 不关单。`deploy.yml` 静态断言透传 `auto_merge_sha` 且仍按部署 SHA 检出。旧工作流切换边界由 §5.2 手工步骤覆盖 |
| 16 | 候选完整性、包含性前提与 fork PR | ① 时间线只返回 A、B 位于 closed 列表后续页：扫完全部页后判定，B 未包含且为 `deploy` → `closeIssue` 零调用；② 任一页读取失败 → `close: false`；③ 唯一候选 B 为 `no-deploy` 且未包含 → 因“至少一个关联 Code PR 已包含”前提不满足而零关单；④ A 已包含、B 为 `no-deploy` 未包含 → 豁免并关单，无需第二次部署；⑤ 未包含的 fork 运行时 PR（head 为 fork、base 为本仓 main、正文 `Relates to`）→ 阻塞；⑥ 有标签时同样的 A/B 顺序 → 自动关单被拦截 |

### 5.2 手工核验步骤（代码 PR 合并及后续启用阶段）

1. 在 GitHub 仓库 Settings → Labels 手工创建标签 `tri-agent:require-deploy`（建议颜色 `#D93F0B`）。
2. 合并代码实施 PR（此时 `code_merge_to_deploy.enabled` 仍为 `false`），确认无误触发自动部署或自动关单。
3. 确认生产镜像具备干净 Git 提交标签（`org.opencontainers.image.revision`）且维护模式演练就绪后，再提交单行 PR 将 `.github/tri-agent.json` 中 `code_merge_to_deploy.enabled` 改为 `true`。
4. 开启后可用一个仅修改文档的小需求 PR 验证 `no-deploy` 自动关单，以及在维护模式开启下用一个低风险运行时 PR 验证 `deploy` 链路。
5. `tri-agent:require-deploy` 的完成契约：
   - 自动部署不会关闭带标签的 Issue；
   - 手动部署可通过显式传入 `issue_numbers` 关闭：无标签时，未包含的 PR 仅在可证明 `no-deploy` 时豁免；带标签时，若本次使用过豁免则保持打开，只有全部关联 Code PR 已包含才关单；
   - 两种模式都在 `closeIssue` 前最后复核标签；
   - 关单后由维护者移除标签；若手动部署未满足包含性要求，Issue 保持打开并列出缺失 PR。
6. **切换边界**：启用或依赖该保护前，确认没有实现合并前派发的旧脚本 `verify-issues` 在途运行；若有，等待其结束或人工核对，避免旧脚本按旧规则关单。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解策略 |
|---|---|---|
| `no_deploy_paths` 误配过宽规则（如 `**`、`src/**`、`scripts/check-*`）或放行维护护栏 | 运行时、执行器或生产维护护栏被跳过部署并自动关单 | 配置加载器强制白名单前缀校验 + 运行时/未知/护栏探针负向断言；将 `scripts/check-*` 收窄为精确清单 `scripts/check-history.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-sensitive.mjs`，保留 `scripts/check-public-url.mjs`、`scripts/check-claude-hook.py` 在 `deploy` 路径，并将 `scripts/ci/check-deploy-maintenance.mjs` 设为 `DEPLOY_GUARD_MANUAL_PATHS` 精确例外 |
| Contents API 临时异常或 PR head 分支已删导致拉取失败 | `package.json` / `package-lock.json` 无法比对 | `isVersionOnlyChange` 捕获所有异常并返回 `false`，Fail-Safe 归入 `deploy`，宁可多部署一次绝不误关单 |
| `no-deploy` 评论成功但关单 API 失败，或运行期间状态/标签/关联 PR 变更 | Issue 残留已评论但未关闭状态，或漏判维护者新加的 `tri-agent:require-deploy` 与新出现/新合并的关联 PR | 通过 `<!-- tri-agent-auto:no-deploy-close:<PR> -->` 机器人评论实现评论去重；先在评论前核验 Issue 状态与覆盖标签，并在全部分页查询与评论步骤结束后、调用 `api.closeIssue` 前通过 `scanBlockingPrs`（`state=all`）复查打开与已合并未确认部署的关联 PR，再最后实时读取 Issue 状态与覆盖标签，发现新打开/新合并 PR 走延期、发现覆盖标签立即拦截关单并转写人工部署提示 |
| 同 Issue 的多个 Code PR 顺序或并发合并（先合并运行时 PR 但部署未成功，后合并文档 PR） | 先合入的运行时 PR 未部署却被后合入的 `no-deploy` PR 误关单 | `no-deploy` 关单前扫描已合并到 `main` 的同 Issue 关联 Code PR，若任一兄弟 PR 为 `deploy`/`manual` 或无法证明为 `no-deploy`，保守延期并保持 Issue 打开；极限并发下仍建议顺序合并或加 `tri-agent:require-deploy` 标签 |
| 已派发的旧 SHA 自动部署在新增 `tri-agent:require-deploy` 后仍关单 | 尚未部署的新 PR 被误标完成 | 自动模式下 `verify-deploy-issues.mjs` 在关单前实时读取 Issue 标签，含覆盖标签时只留言不关单；实现合并前派发的旧脚本无法追溯修复，启用前确认无在途旧运行 |
| 候选收集提前返回漏掉后续页 B | B 未部署却被关单 | `resolveLinkedIssue` 扫完时间线与 closed 列表全部页后一次性判定；任一页读取失败或候选不完整时保持打开 |
| 运行时 A 已上线、文档 B 后合并 | 正常上线仍被要求二次部署 | 无标签时对未包含的 B 做 `no-deploy` 分类，可证明则豁免；带标签时要求全包含或走人工部署 |
| 开启 `enabled: true` 后合并运行时 PR 忘记开维护模式 | 自动部署在 `check_auto_maintenance` Fail-Closed 停止，Issue 保持打开 | 在文档中将维护模式列为显式操作前提；失败后可按人工部署流程或开启维护后手动触发 `deploy.yml` 恢复 |
| 连续多个 `no-deploy` PR 升版未部署 | 生产 `/api/v1/ping` 版本号暂时落后于 `main` | 属设计预期，已在 `docs/tri-agent-dev-workflow.md` 与 `docs/deployment.md` 明确说明，下一次运行时部署自动追平 |

### 6.2 回滚边界与人工确认节点

- **紧急止损**：随时在仓库 Actions Variables 设置 `TRI_AGENT_AUTO_PAUSED=true`，立即暂停全部自动接力与自动关单（不影响手动入口）。
- **单步回退开关**：开启 `enabled: true` 后若发现异常，仅需将 `.github/tri-agent.json` 的 `code_merge_to_deploy.enabled` 改回 `false`（单行 PR），不影响 `issue_to_design`、`design_merge_to_code` 与手动 `deploy.yml`。
- **完整代码回滚**：无数据库迁移、无外部状态变更，直接 `git revert` 实现 PR 即可恢复原 `skip_if_paths` 行为；若曾有误关的 Issue，人工 Reopen 并手动触发 `deploy.yml` 即可。恢复后使用包含本检查的新版工作流；实现合并前派发的旧脚本运行无法追溯修复，依赖标签保护前先确认其已结束。
- **需人工确认节点**：
  1. 方案合并前确认 §4.8 的四项假设（`scripts/check-*` 收窄为精确清单并保留 `check-public-url.mjs`、`scripts/ci/check-deploy-maintenance.mjs` 护栏例外、实施版本号递增及控制面双审入口）；
  2. 代码 PR 合并后手工创建 `tri-agent:require-deploy` 标签；
  3. 独立单行 PR 决定何时打开 `code_merge_to_deploy.enabled: true`。

---

## 7. 实施顺序

按以下小步顺序推进（因涉及 `.github/` 与 `scripts/ci/` 控制面路径，`FORBIDDEN_CODE_PATHS` 禁止自动化提交，代码阶段由维护者本地创建标准流水线 PR 并通过门禁入口取得真实双审）：

1. **暂停自动编码并准备本地代码分支**：合并本方案 PR 前设置 `TRI_AGENT_AUTO_PAUSED=true`（避免 `design_merge_to_code` 自动编码因触碰禁入路径报错）；合并后恢复开关，由维护者基于最新 `main` 在本地创建标准代码分支 `feat/issue-151-code-merge-to-deploy-issue`。
2. **配置契约更新**：修改 `.github/tri-agent.json`，移除 `skip_if_paths`，新增 `no_deploy_paths`（精确清单 `scripts/check-history.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-sensitive.mjs`，不含 `scripts/check-public-url.mjs`）与 `version_only_paths`，保持 `enabled: false`。
3. **共享分类、分发器、部署关单与范围校验实现**：新增 `scripts/ci/tri-agent-delivery.mjs`，落地规则校验（白名单前缀 + 探针负向断言）、`DEPLOY_GUARD_MANUAL_PATHS`、`classifyPath`、`isVersionOnlyChange`、`classifyFile`、`isRelatedIssuePr`，由 `tri-agent-auto.mjs` 与 `verify-deploy-issues.mjs` 共用；修改 `scripts/ci/tri-agent-auto.mjs`，落地 `tri-agent:require-deploy` 提升、`scanBlockingPrs` 保守延期（打开 PR 限同仓 head，已合并兄弟 PR 按 base 仓库/分支保留 fork）、`no-deploy` 关单分支与 `verifyDeployRange` 仅阻断 `manual`；修改 `scripts/ci/verify-deploy-issues.mjs`，完整收集候选（按 base 仓库与目标分支限定，保留 fork PR）、要求至少一个关联 PR 已包含、对未包含 PR 做 `no-deploy` 豁免、两种模式关单前复核标签；在 `scripts/ci/tri-agent-lib.mjs` 导出 `REQUIRE_DEPLOY_LABEL`；将 `.github/workflows/deploy.yml` 的 `verify-issues` 透传 `auto_merge_sha`。`deploy` Job、检出 SHA 与 `deploy.sh` 不变。
4. **测试补齐与本地自检**：更新 `test/tri-agent-auto.test.js` 覆盖 §5.1 第 1–14 项验收条件与新增对抗用例，更新 `test/verify-deploy-issues.test.js` 覆盖第 15–16 项（模式矩阵、完整候选收集、后续页 B、A/B 合并顺序）；更新 `docs/tri-agent-dev-workflow.md`、`docs/deployment.md`，并将 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 同步递增至基于实施时 `main` 的下一 patch 版本（当前基线 `v1.49.2 → v1.49.3`），同时同步两篇文档头部版本；本地运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。
5. **推送标准 Code PR 并同步纳管身份**：推送 `feat/issue-151-code-merge-to-deploy-issue` 并创建指向 `main` 的 PR（正文写 `Relates to #151`；不要使用普通分支豁免双审）。随后通过 `tri-agent-gate.yml` 的 `sync-marker` 入口为 PR 建立持久纳管标记：
   ```text
   gh workflow run tri-agent-gate.yml --ref main \
     -f pr_number=<PR_NUMBER> -f head_sha=<HEAD_SHA> -f mode=sync-marker \
     -f marker_json='{"issue_number":151,"phase":"code","builder":"opencode","branch":"feat/issue-151-code-merge-to-deploy-issue","plan_path":"docs/plans/issue-151-code-merge-to-deploy-issue.md"}'
   ```
   （未同步纳管标记前，`tri-agent-gate` 会因缺失持久标记阻塞，且 `review_pr` 会拒绝执行。）
6. **触发真实双审与控制面人工修订**：对维护者推送后的最终 `head_sha` 触发独立双审：
   ```text
   gh workflow run tri-agent-dev.yml --ref main -f action=review_pr -f pr_number=<PR_NUMBER>
   ```
   - 若双审返回涉及控制面路径的 `blocking` 意见，因自动 `publish-revision` 仍受 `FORBIDDEN_CODE_PATHS` 限制无法推送补丁，由维护者根据阻塞回执在本地修复、重跑本地自检并推送新 `head_sha`，再重新执行 `action=review_pr`（`tri-agent-control.mjs` 的 `readPreviousBlocking` 会沿 PR 提交链自动追溯上轮阻塞项）；
   - 核对最终 `head_sha` 上 `ci` 与 `tri-agent-gate`（`codex` 与 `antigravity` 两家 `APPROVE`，Code PR 无维护者收敛豁免）均显示 `success` 后合并（合并时 `enabled` 仍为 `false`）。
7. **后续独立启用（非本 PR）**：在 Settings → Labels 创建 `tri-agent:require-deploy` 标签，确认生产基线镜像与维护流程就绪后，提单行 PR 将 `code_merge_to_deploy.enabled` 设为 `true`。
