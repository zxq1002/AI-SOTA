# Issue #151 方案设计：解耦 `code_merge_to_deploy` 的部署判定与 Issue 关单

> 版本 v1.49.1 · 更新日期 2026-12-02 · 状态：待实施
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
| `manual` | 任一改动文件（含重命名旧路径）命中 `require_design_paths` 且不在 `no_deploy_paths` 中；或原判定为 `no-deploy` 但关联 Issue 带有 `tri-agent:require-deploy` 标签 | 在 Issue 写入一次性人工部署提示，不派发 `deploy.yml` | 保持打开 |
| `no-deploy` | 全部改动文件（含重命名新旧路径）均为非运行时路径，或 `package.json` / `package-lock.json` 仅版本号字段变化，且无 `tri-agent:require-deploy` 标签 | 不派发 `deploy.yml`；校验无其他打开的设计/代码 PR 且原 `head_sha` 双绿后，写入一次性关单评论并关单 | 自动关闭（若存在其他打开 PR 则留言并保持打开） |
| `deploy` | 其余所有情况（含未知新目录、依赖/脚本改动、版本比较失败等 Fail-Safe 降级） | 沿用 `dispatchOnce` 派发 `deploy.yml` | 经生产健康核验后由 `verify-issues` 关闭 |

可量化成功标准：

- 14 项 Issue 验收条件全部由 `test/tri-agent-auto.test.js` 自动化覆盖并 100% 通过；
- `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0；
- 实现 PR 中 `.github/tri-agent.json` 的 `automation.code_merge_to_deploy.enabled` 保持 `false`，不直接改变生产自动部署开关状态；
- 不新增 npm 依赖，不新增 workflow 权限，不改动 `deploy.yml` 与 `deploy/deploy.sh`。

---

## 2. 范围与非目标

### 2.1 本次做什么

- **配置调整**（`.github/tri-agent.json`）：
  - 删除 `automation.code_merge_to_deploy.skip_if_paths`；
  - 新增 `automation.code_merge_to_deploy.no_deploy_paths` 与 `version_only_paths`；
  - 保留 `require_design_paths` 不变，保留 `automation.code_merge_to_deploy.enabled: false`（由后续单行 PR 开启）。
- **分发与范围核验改造**（`scripts/ci/tri-agent-auto.mjs`）：
  - 新增配置校验与路径/文件三分法函数：`classifyPath`、`classifyFile`、`isVersionOnlyChange`；
  - 支持 `no_deploy_paths` 优先于 `require_design_paths`，文件及 PR 级优先级为 `manual > deploy > no-deploy`；
  - 新增 `tri-agent:require-deploy` 标签覆盖判定（将 `no-deploy` 提升为 `manual`）；
  - 新增 `no-deploy` 关单分支：确认 Issue 打开、排除当前 PR 后无其他打开的设计/代码 PR、原 `head_sha` 的 `ci` 与 `tri-agent-gate` 均为 `success`，写入一次性评论标记后调用 `api.closeIssue` 关单；支持评论成功但关单失败后重投仅重试关单；
  - 改造 `verifyDeployRange`，改为仅阻断 `classifyPath === 'manual'` 的路径。
- **回归测试**（`test/tri-agent-auto.test.js`）：
  - 补齐三分法矩阵、版本号特判、改名新旧路径、配置与文件清单异常、关单幂等与失败重投、其他打开 PR 阻断关单、`tri-agent:require-deploy` 提升、`verifyDeployRange` 解耦与主仓配置契约断言。
- **文档与版本同步**（代码实施阶段）：
  - 更新 `docs/tri-agent-dev-workflow.md`、`docs/deployment.md`；
  - 同步版本 `v1.49.1` → `v1.49.2`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）。

### 2.2 本次不做什么

- 不修改 `.github/workflows/deploy.yml`、`.github/workflows/tri-agent-auto.yml`、`deploy/deploy.sh`、`scripts/ci/verify-deploy-issues.mjs` 与 `scripts/ci/tri-agent-lib.mjs`；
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
            ├─ 读取并校验 .github/tri-agent.json 配置 + 核对 PR 完整文件清单
            ├─ 三分法分类 (classifyPath / classifyFile / isVersionOnlyChange) + tri-agent:require-deploy 覆盖
            ├─ manual    → 一次性人工部署留言（Issue 保持打开）
            ├─ no-deploy → 检查其他打开 PR → 无则一次性关单留言 + api.closeIssue（有则留言并保持打开）
            └─ deploy    → dispatchOnce 派发 deploy.yml（由 deploy.sh 调用 verify-deploy-range，部署成功后由 verify-issues 关单）
```

### 3.2 关键约束与安全边界

1. **权限边界**：`tri-agent-auto.yml` 的 `dispatch` Job 已经具备 `contents: read`（经 GitHub Contents API 读取指定 SHA 的 `package.json` / `package-lock.json`）、`issues: write`（写评论与 `PATCH` 关单）、`pull-requests: write`、`actions: write`、`statuses: read`，无需新增任何权限。
2. **浅克隆限制**：`tri-agent-auto.yml` 的 `actions/checkout` 仅检出 `ref: main`（默认 `fetch-depth: 1`），本地工作区不包含 `pr.base.sha` 与 `pr.head.sha` 的历史提交（尤其在 squash merge 后 `pr.head.sha` 不在 `main` 祖先链上）。因此 `isVersionOnlyChange` 必须通过 GitHub REST API 按 SHA 读取文件内容，而非依赖本地 `git show`。
3. **Fail-Safe 原则**：未知新路径默认归入 `deploy`；配置缺失或非法、PR 文件清单数量与 `changed_files` 不一致、`issue.labels` 结构异常时立即抛错（零派发、零评论、零关单）；版本文件拉取/解析失败或 `version` 字段缺失/类型非法时降级按 `deploy` 处理，绝不静默关单。
4. **版本号滞后可接受边界**：允许纯非运行时 PR 携带版本号递增而不部署，生产站点 `/api/v1/ping` 返回的 `package.json` 版本可能暂时滞后于 `main`，直到下一次 `deploy` 或人工部署刷新镜像；必须在文档中向维护者明确说明。
5. **操作前提**：启用 `code_merge_to_deploy.enabled = true` 后，合并运行时 PR 前管理员仍须开启站点维护模式并确认无在途讨论，否则 `deploy.sh` 的 `check_auto_maintenance` 会 Fail-Closed 停止部署，关联 Issue 保持打开。
6. **控制面发布约束（重要）**：`scripts/ci/tri-agent-control.mjs` 的 `FORBIDDEN_CODE_PATHS` 禁止自动化可信发布步骤提交 `.github/` 与 `scripts/ci/` 路径。本次实现涉及 `.github/tri-agent.json` 与 `scripts/ci/tri-agent-auto.mjs`，因此**本需求必须走标准 Design PR，且代码实施 PR 需由维护者本地创建/推送**（或在合并 Design PR 前/后按维护者控制面改动流程处理，避免 `design_merge_to_code` 自动派发 `implement_code` 触碰禁入路径报错）。
7. **生产构建与执行器组件边界（审校发现）**：
   - `Dockerfile` 仅将 `src/`、`public/`、`public/vendor/`（由构建阶段运行 `scripts/vendor.mjs` 生成）与 `package.json` 打入运行时镜像；`scripts/vendor.mjs` 不属于 `no_deploy_paths`，正确落入 `deploy`。
   - `deploy/deploy.sh` 第 538 行会将 `scripts/check-claude-hook.py` 上传至生产宿主机 `/opt/ai-sota-discuss/check-claude-hook.py`，第 406 行将其纳入 `discussion_bundle_digest` 摘要校验。若 `no_deploy_paths` 使用宽泛的 `scripts/check-*`，会导致修改 `scripts/check-claude-hook.py` 被误判为 `no-deploy` 而不部署生产。方案建议收窄为 `scripts/check-*.mjs`（覆盖 `scripts/check-sensitive.mjs`、`scripts/check-pre-merge.mjs`、`scripts/check-history.mjs`、`scripts/check-public-url.mjs`），将 `scripts/check-claude-hook.py` 保留在 `deploy` 路径中；此项列入 §4.8 需维护者确认。

---

## 4. 方案设计

### 4.1 定位清单

| 类型 | 仓库相对路径 | 关键函数 / 配置项 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `.github/tri-agent.json` | `automation.code_merge_to_deploy`（删 `skip_if_paths`，增 `no_deploy_paths`、`version_only_paths`，保留 `enabled: false`）；`require_design_paths`（不变） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `scripts/ci/tri-agent-auto.mjs` | 改造 `handleAutomation`、`verifyDeployRange`、`hasOpenPipelinePr`；替换 `deployPatterns` 为配置校验；**拟新增**导出 `classifyPath`、`classifyFile`、`isVersionOnlyChange` | `test/tri-agent-auto.test.js` |
| 已有（复用，不修改） | `scripts/ci/tri-agent-lib.mjs` | `GitHubApi.prototype.request`（支持 `{ accept }`）、`GitHubApi.prototype.closeIssue`、`classifyManagement`、`parsePipelineBranch`、`GATE_CONTEXT`、`runGit` | `test/tri-agent-gate.test.js` |
| 已有（复用，不修改） | `scripts/ci/tri-agent-control.mjs` | `findPlanFile`、`isValidRequireDesignPaths` | `test/tri-agent-auto.test.js` |
| 已有（复用，不修改） | `deploy/deploy.sh` | `check_auto_deploy`（调用 `node scripts/ci/tri-agent-auto.mjs verify-deploy-range "$deployed_sha"`） | `test/tri-agent-auto.test.js` |
| 已有（修改） | `test/tri-agent-auto.test.js` | 更新 `testConfig`、`pull`、`fixture`（补 `closeIssue` 与 contents 读取 mock）；新增三分法、版本特判、标签覆盖、关单幂等与 `verifyDeployRange` 用例 | 本文件自身 |
| 已有（代码阶段同步） | `docs/tri-agent-dev-workflow.md` | §1.2 节点表、标签规范表、启用顺序与版本滞后说明 | `npm run check:pre-merge` |
| 已有（代码阶段同步） | `docs/deployment.md` | §3 讨论组配套升级与回退、§6 GitHub Actions 部署、文末更新历史 | `npm run check:pre-merge` |
| 已有（代码阶段同步） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 版本号 `v1.49.1` → `v1.49.2` 同步 | `test/version.test.js`、`npm run check:pre-merge` |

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
    "scripts/check-*.mjs",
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
2. **`no_deploy_paths`**：必须是数组，且每一项均为满足以下约束的非空已修剪字符串：
   - 不得以 `/` 开头，不得包含 `\` 或 `//`；
   - 按 `/` 切分后不得包含 `.` 或 `..` 路径段；
   - 禁止全仓库级或首段纯通配符模式：明确拒绝 `**`、`*`、`**/...`、`*/...`，且额外断言该模式不能匹配合成未知探针路径（如 `__tri_agent_probe__` 与 `__tri_agent_probe__/probe`），防止以宽泛 glob（如 `{*,**}`）意外吞没全部运行时与高风险路径。
3. **`version_only_paths`**：必须是数组（允许空数组以显式关闭版本特判）；每一项必须属于受支持的精确字面路径白名单 `['package.json', 'package-lock.json']`（拒绝其他路径、glob、前导 `/`、空白或 `..`）。

### 4.3 三分法接口与判定契约（`scripts/ci/tri-agent-auto.mjs`）

导出三个纯职责清晰的函数，供 `handleAutomation`、`verifyDeployRange` 与单元测试直接调用：

#### 1. `classifyPath(path, config)`
- **职责**：纯路径同步分类，不读取文件内容。
- **输入**：仓库相对 POSIX 路径 `path`、已校验规则或 `config`。
- **判定顺序与不变量**：
  1. 若 `path` 为非空合法相对路径且命中 `no_deploy_paths` → 返回 `'no-deploy'`（**`no_deploy_paths` 严格优先于 `require_design_paths`**，使 `.github/**` 与 `scripts/ci/**` 落入 `no-deploy`）；
  2. 否则若 `path` 命中 `require_design_paths`（目录规则含目录名自身及子路径）→ 返回 `'manual'`；
  3. 否则（含 `package.json`、`package-lock.json`、`src/**`、`public/**`、`Dockerfile` 及任意未知新目录）→ 返回 `'deploy'`。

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
- **职责**：对单个 PR 文件条目（`{ filename, previous_filename, status }`）执行完整三态分类。
- **判定契约**：
  1. 若 `filename` 非非空字符串，直接抛错（文件清单异常，Fail-Safe）。
  2. 对 `filename` 与可选的 `previous_filename` 分别调用 `classifyPath`；路径级优先级固定为 **`manual > deploy > no-deploy`**（因此 `src/db/x → docs/x` 判 `manual`，`docs/x → src/x` 与 `src/x → docs/x` 均判 `deploy`，`docs/x → docs/y` 判 `no-deploy`）。
  3. 仅当满足以下全部条件时，进一步调用 `isVersionOnlyChange`：
     - 当前合并结果非 `manual`；
     - `!file.previous_filename`（排除重命名）；
     - `file.status === undefined || file.status === 'modified'`（排除新增/删除/重命名，兼顾单元测试省略 `status` 的夹具）；
     - `file.filename` 在配置 `version_only_paths` 中。
     若 `isVersionOnlyChange` 返回 `true`，该文件归为 `'no-deploy'`；否则归为 `'deploy'`。
- **PR 级聚合**：遍历全部文件并按 **`manual > deploy > no-deploy`** 归约。实现上可先用纯路径检查扫描全部文件：若已命中 `manual` 或任一非版本特判文件命中 `deploy`，可直接确定最终分类，避免对普通运行时 PR 发起冗余 Contents API 请求（语义与逐文件全量判定完全等价）。

### 4.4 `tri-agent:require-deploy` 覆盖标签契约

- 常量 `REQUIRE_DEPLOY_LABEL = 'tri-agent:require-deploy'`，严格区分大小写精确匹配。
- 在 `code_merge_to_deploy` 执行分类前核验 `issue.labels` 为合法数组且每项含字符串 `name`；若标签结构损坏则抛错（Fail-Safe，零派发、零关单）。
- 当 PR 路径分类结果为 `'no-deploy'` 且 `issue.labels` 包含 `tri-agent:require-deploy` 时：
  - 将动作提升为 `'manual'`；
  - 使用一次性标记 `<!-- tri-agent-auto:manual-deploy:${pr.number} -->` 在 Issue 留言，明确说明因带有 `tri-agent:require-deploy` 标签而保持打开并等待人工部署（不派发 `deploy.yml`，不关单）。
- 当分类本就为 `'manual'` 或 `'deploy'` 时，维持各自原有行为（`'manual'` 已等待人工部署，`'deploy'` 已派发部署）。

### 4.5 `no-deploy` 自动关单与幂等契约

当 PR 分类为 `'no-deploy'` 且未带 `tri-agent:require-deploy` 时，执行以下流程（前置已通过本仓合并身份、`allowed_mergers`、`issue.state === 'open'`、原 `head_sha` 的 `ci` 与 `tri-agent-gate` 均 `success` 核验）：

1. **排除当前 PR 检查其他打开流水线 PR**：
   - 扩展 `hasOpenPipelinePr(api, issueNumber, phases, { excludePrNumber = null })`，跳过 `pr.number === excludePrNumber`，避免合并瞬间 GitHub 列表接口短暂最终一致性将当前 PR 误判为仍打开。
   - 调用 `hasOpenPipelinePr(api, number, ['design', 'code'], { excludePrNumber: pr.number })`。
   - 若返回 `true`：检查一次性标记 `<!-- tri-agent-auto:no-deploy-deferred:${pr.number} -->`，未留言时在 Issue 评论说明 PR `#${pr.number}` 无需生产部署但仍有其他打开的设计/代码 PR，保持 Issue 打开，返回 `skipped`。
2. **两段式幂等评论与关单**：
   - 关单评论标记：`<!-- tri-agent-auto:no-deploy-close:${pr.number} -->`（复用 `hasReceipt`，仅采信 `github-actions[bot]` 评论，防人工伪造）。
   - 若 `hasReceipt(api, number, marker)` 为 `false`：在 Issue 写入包含该标记、PR 编号、`merge_commit_sha`、非运行时/仅版本号判定说明与双绿核验结果的评论。
   - 若 `hasReceipt` 已为 `true`（典型场景：上次运行评论成功但关单失败后重投）：跳过评论步骤，直接执行关单。
   - 调用现有 `api.closeIssue(number)`（`PATCH /repos/<repo>/issues/<N>`，`{ state: 'closed', state_reason: 'completed' }`）。
   - 返回 `{ outcome: 'closed', message: ... }`。若后续再次收到重复事件，入口 `eligibleIssue` 见 `issue.state !== 'open'` 直接 `skipped`，不产生任何写操作。

### 4.6 `verifyDeployRange` 解耦契约

`verifyDeployRange(from, config, cwd = process.cwd())` 改动要点：

- 保持命令行调用方式（`node scripts/ci/tri-agent-auto.mjs verify-deploy-range <sha>`）与返回值（`'already-deployed'` / `'forward'`）不变，与 `deploy/deploy.sh` 完全兼容；
- 校验 `config` 合法性（非法配置仍抛错 Fail-Safe）；
- 沿用 `git diff --no-renames --name-only -z <base> <head>` 获取完整路径清单（`--no-renames` 保证改名拆出新旧两条路径）；
- 仅当存在路径满足 `classifyPath(path, rules) === 'manual'` 时抛错阻断自动部署；
- `docs/**`、`.github/**`、`scripts/ci/**`、`test/**` 等 `no-deploy` 路径以及 `src/**`、`public/**` 等普通 `deploy` 路径均返回 `'forward'` 放行。

### 4.7 文档与版本同步契约（代码实施阶段执行）

1. **`docs/tri-agent-dev-workflow.md`**：
   - 更新头部版本为 `v1.49.2` 与对应更新日期；
   - §1.2 节点表：`code_merge_to_deploy` 改写为 `manual` / `no-deploy` / `deploy` 三态说明，替换 `skip_if_paths` 为 `no_deploy_paths` 与 `version_only_paths`，写明 `no-deploy` 关单前置条件、其他打开 PR 保持打开策略及失败重投幂等行为；
   - §1.2 标签规范表：新增 `tri-agent:require-deploy`（建议颜色 `#D93F0B`），说明用途（如 `scripts/ci/verify-deploy-issues.mjs` 需真实部署验证）及人工创建方式；
   - 补充启用顺序（先合并实现 PR 保持 `enabled: false`，再以单行 PR 开启）、开启后运行时 PR 合并前须开启维护模式的前提，以及非运行时 PR 免部署可能造成 `/api/v1/ping` 版本号滞后至下次运行时部署的说明。
2. **`docs/deployment.md`**：
   - 更新头部版本为 `v1.49.2`、日期及文末「本文更新历史」；
   - §3「讨论组配套升级与回退」与 §6「通过 GitHub Actions 部署」同步说明：三态分流、`verifyDeployRange` 仅阻断高风险运行时路径（`docs/**` / `.github/**` / `scripts/ci/**` 不再阻断后续自动部署）、维护模式前提、`tri-agent:require-deploy` 覆盖标签与版本号滞后现象。
3. **版本同步**：`package.json`、`package-lock.json`（顶层 `version` 与 `packages[""].version`）、`README.md`、`CHANGELOG.md` 同步升级至 `v1.49.2`。

### 4.8 假设与需要维护者确认的点

1. **`scripts/check-*.mjs` vs `scripts/check-*`（重点建议确认）**：Issue 正文列出 `scripts/check-*`，但核查 `deploy/deploy.sh:406,538` 发现 `scripts/check-claude-hook.py` 会上传至服务器 `/opt/ai-sota-discuss/` 并计入 `discussion_bundle_digest`。本方案默认收窄为 `scripts/check-*.mjs`（覆盖全部本地/CI Node 校验脚本，同时避免 `scripts/check-claude-hook.py` 被跳过部署）。请维护者确认是否采纳该收窄。
2. **代码阶段实施路径**：因 `scripts/ci/tri-agent-control.mjs` 的 `FORBIDDEN_CODE_PATHS` 禁止自动化发布修改 `.github/` 与 `scripts/ci/`，代码实施 PR 需由维护者本地创建/推送，而非由 `design_merge_to_code` 自动发布；合并本方案 PR 前可短暂设置 `TRI_AGENT_AUTO_PAUSED=true` 或忽略自动编码因禁入路径失败的提示。
3. **`tri-agent:require-deploy` 仅提升 `no-deploy`**：假设该标签仅用于把 `no-deploy` 提升为 `manual`（保持打开等待人工部署）；对于本身已判为 `deploy` 的运行时 PR，仍走原有自动部署队列而非退回人工部署。

---

## 5. 测试与验收

### 5.1 单元测试矩阵（`test/tri-agent-auto.test.js`）

`fixture()` 补充 `closeIssue`（支持注入 `closeFailed` 故障）与 `contents` 读取模拟（支持按 `(sha, path)` 返回内容或抛出 HTTP 404/500）；`pull()` 补充 `base.sha`；主仓 `.github/tri-agent.json` 契约测试断言已删除 `skip_if_paths`、存在合法 `no_deploy_paths` 与 `version_only_paths`（不把 `enabled === false` 写死在断言中，确保后续单行启用 PR 无需改测试）。

| # | Issue 验收条件 | 测试用例设计与预期断言 |
|---|---|---|
| 1 | 仅 `docs/**` + `README` + `CHANGELOG` + 版本号 → `no-deploy`，不派发，自动关单 | `files` 含 `docs/a.md`、`README.md`、`CHANGELOG.md`、`package.json`（仅 `version` 变化）；断言 `outcome === 'closed'`、`calls` 为空、Issue 写入含 `no-deploy-close:<PR>` 标记的评论且状态变为 `closed` |
| 2 | 仅 `.github/**` + `scripts/ci/**` + `test/**` + 版本号 → `no-deploy`，自动关单 | `files` 含 `.github/tri-agent.json`、`scripts/ci/tri-agent-auto.mjs`、`test/tri-agent-auto.test.js`、`package.json`（仅 `version` 变化）；验证 `no_deploy_paths` 优先于 `require_design_paths`，断言不派发且自动关单 |
| 3 | `package.json` 改依赖或 scripts → `deploy` | 修改 `dependencies` 或 `scripts`（含同时改 `version`、读取 404、JSON 损坏、删除 `version` 字段）；断言 `isVersionOnlyChange` 返回 `false`，派发 `deploy.yml` 且不直接关单 |
| 4 | `package-lock.json` 仅版本号变化 → `no-deploy` | 仅改变顶层 `version` 与 `packages[""].version` 判 `no-deploy` 并关单；改变 `packages[""].dependencies` 或子包节点判 `deploy` |
| 5 | `src/app.js` 或 `public/**` 或 `Dockerfile` → `deploy` | 逐一验证派发 `deploy.yml` 且传递 `issue_numbers`、`auto_merge_sha`、`skip_agents` |
| 6 | `src/db/migration.js`、`deploy/deploy.sh`、`discuss/**` → `manual`，Issue 保持打开 | 另含 `src/db.js`、`deploy`、`scripts/check-claude-hook.py`（判 `deploy` 对比）；`manual` 用例断言写入一次性 `manual-deploy:<PR>` 评论、零派发、Issue 保持 `open` |
| 7 | `docs/x` → `src/x` 判 `deploy`；`src/db/x` → `docs/x` 判 `manual` | 同时补充 `src/x → docs/x` 判 `deploy`、`docs/x → docs/y` 判 `no-deploy`、`package.json` 改名/删除判 `deploy` |
| 8 | 未知新目录 → `deploy` | 如 `experimental/foo.js`、`scripts/vendor.mjs`；断言默认归 `deploy`（Fail-Safe） |
| 9 | 文件清单不完整、`no_deploy_paths` 含 `**` / `*` / `..` / 前导 `/` → 抛错，零派发、零关单 | 覆盖 `changed_files !== files.length`、`changed_files < 1`、`no_deploy_paths` 含 `**`、`*`、`**/*`、`**/a`、`*/a`、`../a`、`/docs/**`、`docs\\a`、非数组、`version_only_paths` 含非法路径、`issue.labels` 损坏；全部 `assert.rejects` 且 `calls` / `comments` / `closed` 均为空 |
| 10 | `no-deploy` 但 Issue 还有其他打开 PR → 不关单并留言 | 构造同 Issue 的另一打开 `design` 或 `code` PR（分页覆盖 + 排除当前 PR 自身验证）；断言不关单、写入一次性 `no-deploy-deferred:<PR>` 评论、重放不重复评论；仅当前 PR 出现在 open 列表时正常关单 |
| 11 | `no-deploy` 关单失败后重投 → 不重复评论，重试关单 | 首次 `closeFailed = true` 断言抛错、评论数为 1、Issue 仍 `open`；恢复 `closeFailed = false` 重投，断言评论数仍为 1、`outcome === 'closed'`、Issue 变为 `closed`；再次重投因 Issue 已关闭直接 `skipped` |
| 12 | `tri-agent:require-deploy` 可把 `no-deploy` 提升为人工部署 | 纯 `scripts/ci/verify-deploy-issues.mjs` 改动且 Issue 带 `tri-agent:require-deploy`：断言不派发、不关单、写入一次性人工部署提示；大小写错误变体（`Tri-Agent:Require-Deploy`）不生效 |
| 13 | `verifyDeployRange` 差异含 `docs/**` / `.github/**` 允许自动部署，含 `discuss/**` 阻断 | 在临时 Git 仓库分别提交 `docs/a.md`、`.github/workflows/ci.yml`、`scripts/ci/x.mjs` → 返回 `'forward'`；提交 `discuss/worker.py` / `deploy/deploy.sh` / `src/db/m.js` → 抛错阻断 |
| 14 | 全量自检通过 | 代码阶段执行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部退出 0 |

### 5.2 手工核验步骤（代码 PR 合并及后续启用阶段）

1. 在 GitHub 仓库 Settings → Labels 手工创建标签 `tri-agent:require-deploy`（建议颜色 `#D93F0B`）。
2. 合并代码实施 PR（此时 `code_merge_to_deploy.enabled` 仍为 `false`），确认无误触发自动部署或自动关单。
3. 确认生产镜像具备干净 Git 提交标签（`org.opencontainers.image.revision`）且维护模式演练就绪后，再提交单行 PR 将 `.github/tri-agent.json` 中 `code_merge_to_deploy.enabled` 改为 `true`。
4. 开启后可用一个仅修改文档的小需求 PR 验证 `no-deploy` 自动关单，以及在维护模式开启下用一个低风险运行时 PR 验证 `deploy` 链路。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解策略 |
|---|---|---|
| `no_deploy_paths` 误配过宽规则（如 `**`、`scripts/check-*`） | 运行时或执行器文件被跳过部署并自动关单 | 配置加载器强校验拒绝全局/首段通配符与路径穿越；将 `scripts/check-*` 收窄为 `scripts/check-*.mjs` 保护 `scripts/check-claude-hook.py` |
| Contents API 临时异常或 PR head 分支已删导致拉取失败 | `package.json` / `package-lock.json` 无法比对 | `isVersionOnlyChange` 捕获所有异常并返回 `false`，Fail-Safe 归入 `deploy`，宁可多部署一次绝不误关单 |
| `no-deploy` 评论成功但关单 API 失败 | Issue 残留已评论但未关闭状态 | 通过 `<!-- tri-agent-auto:no-deploy-close:<PR> -->` 机器人评论幂等检测，在 Actions 重跑该次分发时跳过重复评论、仅重试关单 |
| 同 Issue 的多个 Code PR 在极短窗口内并发合并 | `tri-agent-auto.yml` 并发组按 PR 号隔离，若一个 `no-deploy` PR 先关单，另一个并发中的 `deploy` PR 可能见 Issue 已关而跳过部署 | 常规一单仅有一个活跃 Code PR；多 PR 关联同 Issue 时顺序合并，或提前加 `tri-agent:require-deploy` 标签直至最终部署完成后关单 |
| 开启 `enabled: true` 后合并运行时 PR 忘记开维护模式 | 自动部署在 `check_auto_maintenance` Fail-Closed 停止，Issue 保持打开 | 在文档中将维护模式列为显式操作前提；失败后可按人工部署流程或开启维护后手动触发 `deploy.yml` 恢复 |
| 连续多个 `no-deploy` PR 升版未部署 | 生产 `/api/v1/ping` 版本号暂时落后于 `main` | 属设计预期，已在 `docs/tri-agent-dev-workflow.md` 与 `docs/deployment.md` 明确说明，下一次运行时部署自动追平 |

### 6.2 回滚边界与人工确认节点

- **紧急止损**：随时在仓库 Actions Variables 设置 `TRI_AGENT_AUTO_PAUSED=true`，立即暂停全部自动接力与自动关单（不影响手动入口）。
- **单步回退开关**：开启 `enabled: true` 后若发现异常，仅需将 `.github/tri-agent.json` 的 `code_merge_to_deploy.enabled` 改回 `false`（单行 PR），不影响 `issue_to_design`、`design_merge_to_code` 与手动 `deploy.yml`。
- **完整代码回滚**：无数据库迁移、无外部状态变更，直接 `git revert` 实现 PR 即可恢复原 `skip_if_paths` 行为；若曾有误关的 Issue，人工 Reopen 并手动触发 `deploy.yml` 即可。
- **需人工确认节点**：
  1. 方案合并前确认 §4.8 的三项假设（尤其是 `scripts/check-*.mjs` 收窄）；
  2. 代码 PR 合并后手工创建 `tri-agent:require-deploy` 标签；
  3. 独立单行 PR 决定何时打开 `code_merge_to_deploy.enabled: true`。

---

## 7. 实施顺序

按以下小步顺序推进（因涉及 `.github/` 与 `scripts/ci/` 控制面路径，代码阶段由维护者本地提交并走 CI 与审校流程）：

1. **配置契约更新**：修改 `.github/tri-agent.json`，移除 `skip_if_paths`，新增 `no_deploy_paths`（含 `scripts/check-*.mjs`）与 `version_only_paths`，保持 `enabled: false`。
2. **分发器与范围校验实现**：修改 `scripts/ci/tri-agent-auto.mjs`，落地规则校验、`classifyPath`、`isVersionOnlyChange`、`classifyFile`、`tri-agent:require-deploy` 提升、`hasOpenPipelinePr` 排除当前 PR、`no-deploy` 幂等关单分支，以及 `verifyDeployRange` 仅阻断 `manual`。
3. **测试补齐与验证**：更新 `test/tri-agent-auto.test.js`，覆盖 §5.1 全部 14 项验收条件与边界场景，运行 `npm test` 验证通过。
4. **文档与版本同步**：更新 `docs/tri-agent-dev-workflow.md`、`docs/deployment.md`，并将 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 同步升级至 `v1.49.2`。
5. **全量自检与合并**：运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全绿后合并代码 PR（此时自动部署仍保持关闭）。
6. **后续独立启用（非本 PR）**：在 Settings → Labels 创建 `tri-agent:require-deploy` 标签，确认生产基线镜像与维护流程就绪后，提单行 PR 将 `code_merge_to_deploy.enabled` 设为 `true`。
