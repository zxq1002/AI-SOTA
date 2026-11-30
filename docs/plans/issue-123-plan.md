# Issue #123 方案设计：整理后台报告和设置菜单层级

> 版本 v1.45.1 · 更新日期 2026-11-29 · 状态：待实施

Relates to #123

---

## 1. 问题与目标

### 1.1 现状与痛点

当前后台顶级导航（`src/views/admin.js` 中的 `NAV` 与移动端 `NAV_GROUPS`）共有 **12 个平级入口**：

- `报告`（`/admin`，内部已有 3 项二级标签：`报告列表`、`待审核`、`上传报告`）
- `关联分组`（`/admin/groups`）
- `报告类型`（`/admin/categories`）
- `议题`（`/admin/topics`）
- `科技资讯`（`/admin/briefings`）
- `MCP 服务`（`/admin/mcp`）
- `脱敏规则`（`/admin/rules`）
- `全量复查`（`/admin/rescan`）
- `更新历史识别`（`/admin/history`）
- `发布令牌`（`/admin/tokens`）
- `操作记录`（`/admin/audit`）
- `设置`（`/admin/settings`）

存在三类信息架构与认知问题：

1. **报告管理入口分散**：`关联分组`、`报告类型`、`全量复查`、`更新历史识别`均直接且专门服务于报告域，却与顶级 `报告` 平级，导致顶级导航过长（12 项）、管理员管理报告时需在一级菜单反复跳转。
2. **「全量复查」文案表意不清**：仅从「全量复查」字面无法判断复查维度（脱敏、格式、还是链接）以及是否波及科技资讯简报，易引起误解。
3. **「发布令牌」归属未收敛**：`发布令牌`属于低频 API 访问凭据，与高频内容入口同级占用顶级导航空间，需要明确归入「报告」或「设置」并保留单一入口。

### 1.2 可量化的成功标准

1. **顶级导航收敛**：桌面端 `.admin-nav` 与窄屏 `<details class="admin-menu">` 一级入口从 12 项收敛为 **7 项**（`报告`、`议题`、`科技资讯`、`MCP 服务`、`脱敏规则`、`操作记录`、`设置`），桌面与窄屏一级项集合完全一致、零重复。
2. **报告二级菜单统一**：点击顶级「报告」仍直接打开 `/admin` 报告列表；报告二级菜单统一承载 **7 个**报告相关入口（`报告列表`、`待审核`、`上传报告`、`关联分组`、`报告类型`、`全量脱敏复查`、`更新历史识别`），所有报告子页面直接访问、刷新或表单重渲染后，顶级「报告」与对应二级菜单项均带有正确的 `aria-current="page"` 高亮，且待审核角标计数不丢失。
3. **「全量脱敏复查」文案一致**：导航标签、页面 `<title>`、`<h1>`、页面说明、条件式操作按钮/确认文案及 `/admin/rules` 跳转按钮文案均准确反映真实扫描与写入范围（扫描所有报告的当前版本正文及标题/摘要/标签，不含暂存版本与科技资讯；提交时按最新规则重新扫描当前版本，正文有待脱敏命中时生成新版本；正文无此类命中且元数据发生变化时，仅更新元数据。以提交后提示为准）。
4. **「发布令牌」单一入口与兼容**：归入「设置」二级菜单（`系统设置`、`发布令牌`），顶级导航与设置页内分区目录（`.settings-toc`）均不重复列出；原有 `/admin/tokens` 路由与全部接口行为 100% 保持不变。
5. **回归验证齐全**：桌面端与窄屏菜单结构、入口链接、高亮状态、原有链接可用性及文案均有自动化回归测试覆盖，`npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- 重构后台顶级导航（`NAV` 与 `NAV_GROUPS`），收敛为 7 个一级入口。
- 扩展「报告」二级菜单（`reportTabs`），纳入 `关联分组`、`报告类型`、`全量脱敏复查`、`更新历史识别`，并确保全部报告子页面（含报告详情、版本对比、再次提交审议、分组编辑、待审核/审核详情、上传、全量脱敏复查、更新历史识别）统一展示并正确高亮。
- 将「全量复查」更名为「全量脱敏复查」，同步页面标题、说明文案、条件式操作按钮及确认文案（不作出提交前无法保证的承诺），以及「脱敏规则」页关联入口按钮文案。
- 新增「设置」二级菜单（`settingsTabs`），包含 `系统设置`（`/admin/settings`）与 `发布令牌`（`/admin/tokens`），覆盖 `/admin/settings`、`/admin/settings/2fa/*`（两步验证设置流）与 `/admin/tokens`；保留「发布令牌」唯一导航入口。
- 核对并微调窄屏（`<= 720px`）二级菜单换行与间距样式。
- 补齐/更新自动化视图与路由回归测试，同步更新用户手册、安全文档与发布记录（代码阶段实施）。

### 2.2 非目标

- **不修改任何现有 URL 与 HTTP 路由**：`/admin`、`/admin/groups`、`/admin/groups/:id`、`/admin/categories`、`/admin/rescan`、`/admin/rescan/:id/apply`、`/admin/history`、`/admin/history/test`、`/admin/tokens`、`/admin/tokens/:id/delete`、`/admin/settings` 等全部原样保留，不做 301/302 路径迁移。
- **不修改任何权限、鉴权、CSRF、TOTP、IP 白名单、限流或审计逻辑**。
- **不修改业务处理内核**：不改动发布令牌生成/校验/吊销、脱敏扫描范围与规则引擎（`store.rescanAll` / `store.applyRescan`）、更新历史识别与重渲染逻辑（`src/lib/doc-history.js` / `store.saveHistoryRules`）。
- **不改动数据库 Schema 与讨论执行器**：无数据库迁移，`discuss/worker.py` 版本保持不变。
- **不改动前台页面**、`科技资讯`（`/admin/briefings`）和 `MCP 服务`（`/admin/mcp`）的菜单层级与功能。
- **不引入新前端框架或外部依赖**，不引入 JS 下拉悬浮菜单。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

| 模块 | 路径 | 当前职责与关联点 |
|---|---|---|
| 后台视图层 | `src/views/admin.js` | 定义顶级 `NAV`（L20-33）、窄屏 `NAV_GROUPS`（L34-40）、报告二级标签 `reportTabs`（L86-90）、角标 `navBadge`（L145-152）、公共布局 `adminLayout`（L154-192），以及登录、两步验证设置、报告列表/详情/上传/待审/审核/对比、更新历史识别、脱敏规则、全量复查、发布令牌、操作记录、设置、报告类型、关联分组页面。 |
| 后台议题与再审议视图 | `src/views/admin-topics.js` | 渲染 `reportReviewPage`（L110-130，路由 `/admin/reports/:id/review`，传 `nav: 'reports'`，目前未渲染 `reportTabs`）及议题列表/详情（传 `nav: 'topics'`）。 |
| 后台路由装配 | `src/app.js` | `ctx(req, reply)`（L326-335）统一注入 `{ csrf, flash, assetVer, draftCount, topicCount, briefingCount }`；各后台 GET/POST 路由挂载在受鉴权与 CSRF 保护的 `admin` 插件内（L764-1320）。 |
| 报告与治理业务层 | `src/services/store.js` | `rescanAll` / `applyRescan`（L1335-1366）、`historyRules` / `saveHistoryRules` / `historyOverview`（L790-845）、`listTokens` / `createToken` / `deleteToken` / `verifyToken`（L1369-1393）。 |
| 简报独立服务与视图 | `src/services/briefings.js`、`src/views/briefings.js` | 简报拥有独立表（`briefings`、`briefing_versions`、`briefing_tokens`）与独立二级标签 `adminTabs`（`简报`、`补录 Markdown`）；共享 `rules`/`whitelist` 表触发器（`src/db.js` L227-232），不使用 `doc-history.js` 和 `rescanAll`。 |
| MCP 后台视图与路由 | `src/views/mcp.js`、`src/routes/mcp-admin.js` | 统一使用 `.briefing-admin-tabs` 作为二级/三级标签栏（`mcpTopTabs`、`serviceTabs`），固定传 `nav: 'mcp'`。 |
| 后台样式与脚本 | `public/css/admin.css`、`public/js/admin.js` | `.admin-nav`（桌面横向导航，带 `overflow-x: auto`）、`.admin-menu`（`<= 720px` 折叠分组菜单）、`.briefing-admin-tabs`（通用二级标签栏，含 `forced-colors` 适配）、`.settings-toc`（设置页内锚点目录）。`public/js/admin.js` 不涉及导航交互。 |
| 现有测试 | `test/views.test.js`、`test/app.test.js` | `test/views.test.js` L432-527 与 `test/app.test.js` L615-693 包含 v1.44.3 报告导航断言（明确断言了旧结构中 `关联分组`、`报告类型` 位于顶栏与窄屏一级菜单，需同步更新）；`test/views.test.js` L287-314 校验设置页 `.settings-toc` 与分区顺序。 |

### 3.2 安全边界、兼容性与部署约束

- **安全响应头与静态资源缓存**：`src/app.js` L83-93 的 `computeAssetVersion()` 按 `public/css` 和 `public/js` 内容自动计算哈希，修改 `public/css/admin.css` 后资源版本自动更新，无浏览器旧缓存残留风险。所有 `/admin*` 路由统一携带 `Cache-Control: no-store`、CSP `script-src 'self'`、会话鉴权、`sameOrigin` 与 `_csrf` 校验，本次方案不触碰任何安全钩子。
- **CSS 布局约束**：`.admin-nav .wrap` 声明了 `overflow-x: auto`（`public/css/admin.css` L3），若在顶栏内部嵌套悬浮下拉菜单会被纵向裁切且不利于触屏与键盘可达性。复用项目既有 `.briefing-admin-tabs` 页面顶部二级标签栏（与 `科技资讯`、`MCP 服务` 及现行 `报告` 保持一致），零 JS 依赖、天然适配桌面/触屏/无障碍与高对比模式。
- **合并前自检约束**：`scripts/check-pre-merge.mjs` 要求 `src/` 核心代码变更时必须同步更新文档（`CHANGELOG.md`、`README.md` 或 `docs/*.md`），且 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 与被修改的 `docs/*.md` 头部版本号必须按 `x.y.z` 三位规则同步（本次界面与导航微调属于 Patch 升位，参考 v1.44.3）。
- **静态核查覆盖边界说明**：本方案阶段使用内置只读文件工具，完整核对了全部后台视图、路由、核心服务、样式/脚本、核心文档与主要测试文件（见 3.1）。受限于当前阶段无全局目录枚举与全文检索工具，以下次要文档与测试文件未逐一读取核实：`docs/discussion-worker.md`、`docs/discussion-model-settings.md`、`docs/briefing-format.md`、`docs/report-bilingual-format.md`、`docs/tech-briefings-tasks.md` 及其他未列出的 `test/*.test.js`。代码阶段实施前须先检索全仓是否残留对旧菜单名「全量复查」或旧顶栏链接的文档/测试引用。

---

## 4. 方案设计

### 4.1 「全量复查」与「更新历史识别」的实际管理对象核对及归属评估

#### 1. 「全量复查」（`/admin/rescan`）

- **代码核对结论**：
  - `src/services/store.js` L1335-1342 的 `rescanAll()`（在 `GET /admin/rescan` 时运行）查询语句为：
    `SELECT r.id, r.slug, r.title, r.summary AS abstract, r.tags, r.status, v.content FROM reports r JOIN versions v ON v.id = r.current_version_id ORDER BY r.updated_at DESC`
  - GET 扫描反映页面打开瞬间的规则与当前版本命中，包含两项：报告当前版本正文 `v.content`（`scanText(r.content)`），以及将报告元数据拼接为 `` `${r.title}\n${r.abstract}\n${r.tags}` `` 后的扫描结果（`scanText(...)` 过滤掉 `warn`）。
  - `applyRescan(reportId, actor)`（`src/services/store.js` L1345-1366，在 `POST /admin/rescan/:id/apply` 时运行）会在事务内按**提交当时**的最新规则重新扫描**提交当时**的当前版本，行为分两段：
    - 先对正文执行 `applyDecisions(v.content, res.hits, {})`（L1351），再对 `r.title`、`r.summary`、`r.tags` **逐字段**执行 `maskText`（L1352-1357）；若 `metaChanged` 为真，则原地更新 `reports` 表并写入审计 `report.update`（`reason: 'rescan'`）。
    - 随后在 **L1358** 检查 `if (!masked) return { masked: 0, metaChanged }`——正文有按默认处置待脱敏的命中（`masked > 0`）时，调用 `insertVersion()` 生成新版本（`notify: false`，审计 `version.redact`）并推进 `reports.current_version_id`。`masked` 统计待脱敏的命中数，即使替换文本与命中文本相同也计数。正文无此类命中时保持 `current_version_id` 不变；若元数据发生变化，仅更新元数据。
    - 需要注意两类 GET 与 POST 差异：① GET 与 POST 之间若脱敏规则或报告当前版本发生变化，即使打开页面时仅见元数据命中，提交时仍可能命中正文并生成新版本（或反之无命中）；② GET 将三个元数据字段拼接后扫描而 POST 逐字段扫描，部分跨字段/多行正则的命中结果可能不同。现行 `src/app.js` L1185-1188 已按 `applyRescan` 的真实返回值通过 flash 报告实际结果（`正文脱敏 N 处，生成新版本 rX`、`标题、摘要或标签已脱敏` 或 `没有需要脱敏的内容`）。
    - 现行 `src/views/admin.js` L834-835 统一显示无条件承诺「脱敏并生成新版本 / 确认生成新版本」并不准确；同理，按钮也不能承诺「不生成新版本」。本次在不改动 `store.rescanAll()`、`store.applyRescan()` 及 `POST /admin/rescan/:id/apply` 处理与 flash 逻辑的前提下，改用**条件式**页面说明、按钮与确认文案，明确告知提交时会重新扫描、正文有待脱敏命中时生成新版本，实际结果由既有 flash 提示报告。
  - **不包含**报告暂存版本（`staged = 1`）、历史归档版本、待审稿（`drafts`）、议题（`topics`），也**完全不涉及**科技资讯简报（`briefings` / `briefing_versions`）。
- **评估与决定**：
  1. **纳入「报告」二级菜单：合理且采纳**。其唯一管理对象是报告的当前版本，操作直接治理报告内容与元数据合规，属于报告域操作。同时，`/admin/rules`（`脱敏规则`）**保留为顶级菜单**，因为 `rules` 与 `whitelist` 表由报告与科技资讯简报共同消费（`src/db.js` L227-232 触发器联动 `scan_config_revision`，`src/services/briefings.js` L4 复用脱敏引擎）。
  2. **更名为「全量脱敏复查」并校准页面与条件式确认文案：采纳**。同步修正 `/admin/rules` 跳转按钮文案（旧按钮写「用当前规则复查已发布报告」，实际扫描的是所有报告的当前版本，含未上架与已下架报告；新文案为「前往全量脱敏复查」），并在 `/admin/rescan` 页面说明及操作按钮中使用条件式表述（说明提交时会按最新规则重新扫描当前版本，正文有待脱敏命中时生成新版本；正文无此类命中且元数据发生变化时，仅更新元数据。以提交后提示为准）。

#### 2. 「更新历史识别」（`/admin/history`）

- **代码核对结论**：
  - `src/services/store.js` L790-845 的 `historyRules()` / `saveHistoryRules()` 保存全局词表到 `meta.history_rules` 后，立即执行 `rerenderReports()`（`UPDATE versions SET render_rev = 0` 并重渲染全部报告版本）。
  - `historyOverview()` 查询 `reports LEFT JOIN versions` 列出每篇报告当前版本的隐藏结果，表格逐行链接到 `/admin/reports/:id` 和 `/admin/reports/:id#history`。
  - 单篇报告详情页的 `historyPanel()`（`src/views/admin.js` L640-656）反向链接回 `/admin/history`。
  - 全仓调用点核对：`renderForReader`（报告版本渲染）、`createDraft`（报告元数据提取）、`/admin/drafts/:id/preview`（报告待审预览），以及前台已完结议题详情页 `/topics/:pid` 展示讨论终稿（未来的报告正文）时只读复用全局词表（`src/routes/topics.js` L201）；**科技资讯简报完全不使用该机制**（`src/services/briefings.js` 从未传入 `hideHistory: true`）。
- **评估与决定**：
  - **纳入「报告」二级菜单：合理且采纳**。该功能直接治理报告正文的前台渲染规则、触发全量报告版本重渲染并与单篇报告设置双向联动，归入「报告」后可让管理员在同一区域完成报告全生命周期管理。

---

### 4.2 「发布令牌」（`/admin/tokens`）位置对比与选定决策

「发布令牌」用于本地 CLI（`cli/publish.sh`）经 `/api/v1/*` 发布和管理报告，同时属于长期有效的 Bearer 访问凭据（数据库仅存 SHA-256 摘要，明文仅创建时展示一次，支持随时吊销）。下面对两个候选位置进行对比：

| 对比维度 | 候选一：置于「设置」二级菜单（**选定**） | 候选二：置于「报告」二级菜单 |
|---|---|---|
| **职责边界** | 清晰归属**凭据与访问安全**域。与「设置」中的管理员密码、两步验证（TOTP）、当前登录会话、来源白名单说明同属身份认证与凭据管理；与后台既有设计原则一致（科技资讯的固定令牌与 OAuth 同样不放在「科技资讯」内容页下，而归于接入/管理页；重构前 `NAV_GROUPS` 中「发布令牌」亦归属「系统管理」而非「报告与发布」）。 | 将长期 API 密钥管理混入日常报告编审与内容治理栏，且会引发“为何 CLI 发布令牌在「报告」下，而「报告发布 MCP」授权在「MCP 服务」下”的边界不一致。 |
| **可发现性** | 符合开发者/管理员寻找 API Token 的通用心智模型（Settings → Tokens）；同时在「设置」下仅与「系统设置」并列为 **2 项**二级标签，进入设置页首屏即见，极易发现。 | 管理员从“发布报告”路径出发可直达，但随着报告二级项增多（若纳入将达 8 项），在众多高频内容标签中反而被淹没。 |
| **使用频率与界面密度** | 属于极低频运维操作（仅首次配置 `publish.sh login`、换机或疑似泄漏吊销时使用）。放在「设置」下既不占用高频「报告」工作区宽度，又让「报告」二级栏保持 7 项纯内容/治理操作（桌面单排不拥挤）。 | 低频安全入口常驻高频报告工作区，增加 720–1024px 宽度下的换行概率。 |
| **路由与单一入口约束** | 原有 `/admin/tokens` 路由完全保留；顶级导航移除 `tokens`，设置页内 `.settings-toc` 不重复放置链接，仅通过 `settingsTabs` 提供唯一入口。 | 同等保留路由，但「设置」层级结构无对应整理。 |

**最终决策**：将「发布令牌」选定放置在 **「设置」的二级菜单**下，保留唯一入口（`设置 → 发布令牌`，对应 URL `/admin/tokens` 不变）。
- 顶级「设置」（`/admin/settings`）点击后直接进入系统设置页，页首二级菜单为 `系统设置`（`/admin/settings`）与 `发布令牌`（`/admin/tokens`）。
- 为保证单一入口：顶级 `NAV`、移动端 `NAV_GROUPS` 及设置页内锚点目录 `.settings-toc` 中**均不重复出现** `/admin/tokens` 链接。

---

### 4.3 调整后的后台导航信息架构

```mermaid
flowchart TB
  TOP["后台顶级导航（7 项，桌面 .admin-nav / 窄屏 .admin-menu 同源）"]
  TOP --> R["报告 (/admin) + 待审核角标"]
  TOP --> T["议题 (/admin/topics) + 待审批角标"]
  TOP --> B["科技资讯 (/admin/briefings) + 待审角标"]
  TOP --> M["MCP 服务 (/admin/mcp)"]
  TOP --> RU["脱敏规则 (/admin/rules)"]
  TOP --> A["操作记录 (/admin/audit)"]
  TOP --> S["设置 (/admin/settings)"]

  R --> R1["报告列表 (/admin)"]
  R --> R2["待审核 (/admin/drafts) + 角标"]
  R --> R3["上传报告 (/admin/upload)"]
  R --> R4["关联分组 (/admin/groups)"]
  R --> R5["报告类型 (/admin/categories)"]
  R --> R6["全量脱敏复查 (/admin/rescan)"]
  R --> R7["更新历史识别 (/admin/history)"]

  S --> S1["系统设置 (/admin/settings)"]
  S --> S2["发布令牌 (/admin/tokens)"]
```

#### 桌面端与窄屏映射规则

1. **桌面端（`> 720px`）**：
   - `.admin-nav` 渲染 `NAV` 的 7 个一级入口，当前所属一级菜单输出 `aria-current="page"`。
   - 在 `<main class="admin-main">` 顶部渲染对应的二级标签栏（复用 `.briefing-admin-tabs`）：
     - 报告域：`aria-label="报告管理"`（7 项），当前项输出 `aria-current="page"`。
     - 设置域：`aria-label="设置管理"`（2 项），当前项输出 `aria-current="page"`。
2. **窄屏（`<= 720px`）**：
   - `.admin-nav` 隐藏，`<details class="admin-menu">` 显示，摘要显示当前一级菜单名（`后台菜单 <strong>报告</strong>` 或 `<strong>设置</strong>`），展开后按 3 组展示同一份 7 项一级导航（不重复列出二级项，与现行 `待审核`/`上传报告`、`简报`、`MCP 服务` 一致）：
     - `内容管理`：`报告`、`议题`、`科技资讯`
     - `接入与治理`：`MCP 服务`、`脱敏规则`
     - `系统管理`：`操作记录`、`设置`
   - 页面顶部的二级标签栏 `.briefing-admin-tabs` 在窄屏下始终可见并自动流式换行（`flex-wrap: wrap`），直接访问或刷新任意子页面后，用户无需展开顶栏即可立即辨认当前所属二级入口并在同级入口间一键切换。

---

### 4.4 文件与函数级改动清单

#### Step A：后台主视图 `src/views/admin.js`

1. **顶级导航常量 `NAV` 与 `NAV_GROUPS`（L20-40）**：
   - `NAV` 收敛为 7 项：
     ```js
     const NAV = [
       ['reports', '/admin', '报告'],
       ['topics', '/admin/topics', '议题'],
       ['briefings', '/admin/briefings', '科技资讯'],
       ['mcp', '/admin/mcp', 'MCP 服务'],
       ['rules', '/admin/rules', '脱敏规则'],
       ['audit', '/admin/audit', '操作记录'],
       ['settings', '/admin/settings', '设置'],
     ];
     const navGroup = (...keys) => keys.map((key) => NAV.find(([k]) => k === key)).filter(Boolean);
     const NAV_GROUPS = [
       ['内容管理', navGroup('reports', 'topics', 'briefings')],
       ['接入与治理', navGroup('mcp', 'rules')],
       ['系统管理', navGroup('audit', 'settings')],
     ];
     ```
2. **报告二级菜单 `reportTabs(active, draftCount = 0)`（L86-90）**：
   - 抽取常量数组 `REPORT_TABS` 并导出 `reportTabs`（供 `src/views/admin-topics.js` 复用）：
     ```js
     const REPORT_TABS = [
       ['list', '/admin', '报告列表'],
       ['drafts', '/admin/drafts', '待审核'],
       ['upload', '/admin/upload', '上传报告'],
       ['groups', '/admin/groups', '关联分组'],
       ['categories', '/admin/categories', '报告类型'],
       ['rescan', '/admin/rescan', '全量脱敏复查'],
       ['history', '/admin/history', '更新历史识别'],
     ];
     export function reportTabs(active, draftCount = 0) {
       const draftBadge = draftCount ? html`<span class="badge warn">${draftCount}<span class="visually-hidden"> 篇</span></span>` : '';
       return html`<nav class="briefing-admin-tabs" aria-label="报告管理">${REPORT_TABS.map(([key, href, label]) =>
         html`<a class="btn" href="${href}" ${active === key ? raw('aria-current="page"') : ''}>${label}${key === 'drafts' ? draftBadge : ''}</a>`
       )}</nav>`;
     }
     ```
3. **新增设置二级菜单 `settingsTabs(active)`**：
   - 放在 `reportTabs` 下方：
     ```js
     const SETTINGS_TABS = [
       ['general', '/admin/settings', '系统设置'],
       ['tokens', '/admin/tokens', '发布令牌'],
     ];
     function settingsTabs(active) {
       return html`<nav class="briefing-admin-tabs" aria-label="设置管理">${SETTINGS_TABS.map(([key, href, label]) =>
         html`<a class="btn" href="${href}" ${active === key ? raw('aria-current="page"') : ''}>${label}</a>`
       )}</nav>`;
     }
     ```
4. **各页面视图函数逐项更新**：

| 函数名（现行行号） | 路由入口 | 改动明细 |
|---|---|---|
| `totpSetupPage`（L212-241） | `POST /admin/settings/2fa/start`、`/confirm` | `body` 顶部增加 `${settingsTabs('general')}`；保持 `nav: 'settings'`。 |
| `dashboardPage`（L244-309） | `GET /admin` | 复用已扩展的 `reportTabs('list', pendingDrafts)`；保持 `nav: 'reports'`。 |
| `uploadPage`（L312-346） | `GET /admin/upload` | 复用已扩展的 `reportTabs('upload', draftCount)`；保持 `nav: 'reports'`。 |
| `draftsPage`（L349-366） | `GET /admin/drafts` | 复用已扩展的 `reportTabs('drafts', pendingDrafts)`；保持 `nav: 'reports'`。 |
| `draftReviewPage`（L369-486） | `GET /admin/drafts/:id` | 复用已扩展的 `reportTabs('drafts', draftCount)`；保持 `nav: 'reports'`。 |
| `reportAdminPage`（L524-630） | `GET /admin/reports/:id` | 复用已扩展的 `reportTabs('list', draftCount)`；保持 `nav: 'reports'`。 |
| `historyPage`（L658-712） | `GET /admin/history`、`POST /admin/history/test` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('history', draftCount)}`；`adminLayout` 改为 `nav: 'reports', draftCount`。 |
| `diffPage`（L715-727） | `GET /admin/reports/:id/diff?from=<seq>&to=<seq>` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('list', draftCount)}`；`adminLayout` 保持 `nav: 'reports'` 并透传 `draftCount`（路由层沿用 `src/app.js` L943-948 对必填 `from`/`to` 的校验，缺参或版本不存在仍返回 404）。 |
| `rulesPage`（L730-820） | `GET /admin/rules`、`POST /admin/rules/test` | 保持 `nav: 'rules'`；L738 顶部按钮文案由「用当前规则复查已发布报告」更新为「前往全量脱敏复查」（`href="/admin/rescan"` 不变）。 |
| `rescanPage`（L823-845） | `GET /admin/rescan` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('rescan', draftCount)}`；`<h1>` 由「全量复查」改为「全量脱敏复查」；说明 `<p>` 改为「用当前脱敏规则检查所有报告的当前版本（含正文与标题、摘要、标签；不含暂存版本与科技资讯）。列表将标题、摘要和标签合并扫描。提交时按最新规则重扫当前版本，并逐字段检查元数据。正文有待脱敏命中时生成新版本。正文无此类命中且标题、摘要或标签发生变化时，仅更新元数据。以提交后提示为准。」；操作按钮沿用现行 L834-836 的两分支结构（不按 GET 瞬时命中作出「必然生成/不生成新版本」的无条件承诺）：① 存在任一可脱敏命中（`r.summary.byAction.mask || r.summary.byAction.block || r.metaHits`）时，统一渲染条件式按钮 `confirmBtn('重新扫描并脱敏', '确认重扫并脱敏（正文有待脱敏命中时生成新版本）', 'btn primary rescan-confirm')`；② 正文仅 `warn` 且 `r.metaHits === 0` 时显示「本次列表仅检出提示项」，保持原有提交条件；结果为空时显示「本次复查列表未检出命中」，不再宣告全部报告通过规则；`adminLayout` 改为 `title: '全量脱敏复查', nav: 'reports', draftCount`。现有 `store.rescanAll()`、`store.applyRescan()` 及 `POST /admin/rescan/:id/apply` 处理逻辑与 `src/app.js` L1185-1188 的 flash 提示原样保留。 |
| `tokensPage`（L848-875） | `GET /admin/tokens`、`POST /admin/tokens` | `body` 顶部增加 `${settingsTabs('tokens')}`；`adminLayout` 由 `nav: 'tokens'` 改为 `nav: 'settings'`。 |
| `settingsPage`（L932-1077） | `GET /admin/settings` | `body` 顶部增加 `${settingsTabs('general')}`；保持 `nav: 'settings'`、`<nav class="settings-toc">` 及其全部锚点与分区顺序不变。 |
| `categoriesPage`（L1096-1134） | `GET /admin/categories` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('categories', draftCount)}`；`adminLayout` 改为 `nav: 'reports', draftCount`。 |
| `groupsPage`（L1137-1159） | `GET /admin/groups` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('groups', draftCount)}`；`adminLayout` 改为 `nav: 'reports', draftCount`。 |
| `groupEditPage`（L1161-1208） | `GET /admin/groups/:id` | 参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('groups', draftCount)}`；`adminLayout` 改为 `nav: 'reports', draftCount`。 |

#### Step B：报告再审议子页 `src/views/admin-topics.js`

- 从 `./admin.js` 补充导入 `reportTabs`（L3）。
- `reportReviewPage`（L110-130）：参数解构 `draftCount = 0`；`body` 顶部增加 `${reportTabs('list', draftCount)}`；`adminLayout` 显式透传 `draftCount`（保持 `nav: 'reports'`）。

#### Step C：窄屏样式微调 `public/css/admin.css`

- 保留 `.briefing-admin-tabs` 既有桌面样式与 `forced-colors: active` 无障碍样式（L317-320、L351-357）。
- 复用既有二级标签的换行，确认 375px 下报告标签无溢出。复查按钮增加专用类 `rescan-confirm`，窄屏折行规则仅匹配进入二次确认的复查按钮：
  ```css
  .rescan-confirm.armed {
    height: auto;
    min-height: 36px;
    padding: 8px 14px;
    max-width: 100%;
    white-space: normal;
    line-height: 1.35;
  }
  ```
- 沿用现有二次确认交互和按钮尺寸。删除报告、取消议题、吊销令牌等页面照常使用原有样式。

#### Step D：命令行帮助与项目文档同步（仅代码 PR 阶段执行）

- `cli/publish.mjs`（L239）：帮助文本 `令牌在后台“发布令牌”页创建` 同步为 `令牌在后台“设置 → 发布令牌”页创建`（无参数或逻辑变化）。
- `docs/usage.md`（L10, L37, L41, L46-52）：同步「报告」7 项二级菜单、「全量脱敏复查」名称及「设置 → 发布令牌」位置说明。改写现有复查条目，说明提交时按最新规则重新扫描当前版本，正文有待脱敏命中时生成新版本。正文无此类命中且元数据发生变化时，仅更新元数据。以提交后的页面提示为准。更新头部项目版本与日期。
- `docs/security.md`（L89）：`到“全量复查”` 同步为 `到“报告 → 全量脱敏复查”`，更新头部项目版本与日期。
- `docs/deployment.md`（L67, L208）：同步 `更新历史识别`（`报告 → 更新历史识别`）与 `发布令牌`（`设置 → 发布令牌`）的路径提示，更新头部项目版本与日期。
- `README.md`（L32 及版本表）、`CHANGELOG.md`、`package.json`、`package-lock.json`：按 `scripts/check-pre-merge.mjs` 规则进行 Patch 升位（`1.45.1 -> 1.45.2`，注明「执行器 1.12.2 不变，无数据库迁移」）。

---

### 4.5 边界条件、异常路径与兼容性处理

1. **防 `draftCount` 透传丢失**：凡是在参数解构中提取 `draftCount = 0` 的视图函数（`historyPage`、`diffPage`、`rescanPage`、`categoriesPage`、`groupsPage`、`groupEditPage`、`reportReviewPage`），必须同时将 `draftCount` 显式传入 `adminLayout({ ..., draftCount, ...rest })`；否则 `rest` 中不再包含 `draftCount`，会导致顶级「报告」角标在子页面消失。
2. **POST 直接重渲染路径**：
   - `POST /admin/tokens` 创建令牌后会直接渲染 `adm.tokensPage(...)`（不重定向，因明文仅展示一次），更新 `tokensPage` 后自然保留 `nav: 'settings'` 与 `settingsTabs('tokens')` 高亮。
   - `POST /admin/history/test` 测试词表后会直接渲染 `adm.historyPage(...)`，更新 `historyPage` 后自然保留 `nav: 'reports'` 与 `reportTabs('history', draftCount)` 高亮。
   - `POST /admin/settings/2fa/start` 及验证码错误后的 `POST /admin/settings/2fa/confirm` 会直接渲染 `adm.totpSetupPage(...)`，保留 `nav: 'settings'` 与 `settingsTabs('general')` 高亮。
3. **直接访问、浏览器刷新与书签兼容**：
   - 导航高亮完全由服务端按当前渲染页面静态输出 `aria-current="page"`，不依赖客户端内存状态或 `Referer`，因此直接打开、刷新、通过书签访问任意子 URL（如 `/admin/groups/1`、`/admin/rescan`、`/admin/history`、`/admin/tokens`）均可准确辨认当前一级与二级菜单项。
   - 登录后重定向（`/admin/login?next=/admin/tokens`、`safeNext`）原样生效。
4. **权限、CSRF 与安全头**：
   - 所有 `/admin/*` 路由继续由 `src/app.js` 统一的 `admin` 插件 `preHandler` 校验会话、`sameOrigin` 与 `_csrf`；`/admin/tokens` 与 `/api/v1/*` 的 Bearer 令牌逻辑零改动；`Cache-Control: no-store` 与 `ADMIN_ALLOWED_IPS` 行为零改动。
5. **并发、GET/POST 时序与数据一致性**：
   - 本次改动不修改任何数据库读写、事务或并发控制逻辑；无多实例部署版本兼容冲突。
   - `/admin/rescan` 的 GET 结果反映页面打开瞬间的扫描快照（且元数据为三字段拼接扫描），而 `POST /admin/rescan/:id/apply` 会在事务内按提交时的最新规则重新扫描当时的当前版本并逐字段脱敏元数据。页面与确认按钮统一采用条件式文案，不对提交结果作出无条件承诺，实际执行结果由既有 `src/app.js` L1185-1188 的 flash 准确报告。

---

## 5. 测试与验收

### 5.1 验收条件与测试覆盖映射

| Issue 验收条件 | 对应验证点 | 验证方式 |
|---|---|---|
| 「报告」仍可直接打开报告列表，报告相关二级入口清楚且不重复；从子页面直接访问或刷新后，当前菜单项可辨认。 | ① 顶级 `NAV` 与窄屏 `NAV_GROUPS` 仅含 7 项，不含 `groups` / `categories` / `rescan` / `history` / `tokens`；② `GET /admin` 返回报告列表且顶级「报告」+ 二级「报告列表」均带 `aria-current="page"`；③ 直接 GET `/admin/groups`、`/admin/groups/:id`、`/admin/categories`、`/admin/rescan`、`/admin/history`、`/admin/drafts`、`/admin/drafts/:id`、`/admin/upload`、`/admin/reports/:id`、`/admin/reports/:id/diff?from=<seq>&to=<seq>`（带该报告已有版本序号，如 `?from=2&to=4`；同时保留缺参或无效版本返回 404 的契约）、`/admin/reports/:id/review` 以及 `POST /admin/history/test`，均高亮顶级「报告」与各自正确二级项，且报告待审角标在顶栏和「待审核」二级标签保持一致。 | 视图单测（`test/views.test.js`）+ 路由集成测试（`test/app.test.js`） |
| 「全量脱敏复查」的名称与实际用途相符，关联任何必要的导航或页面标题文案。 | ① 报告二级菜单标签为 `全量脱敏复查`（不再出现 `全量复查`）；② `/admin/rescan` 的 `<title>` 与 `<h1>` 均为 `全量脱敏复查`，说明文案明确扫描所有报告的当前版本、提交时按最新规则重新扫描且正文有待脱敏命中时生成新版本、实际结果以提交后提示为准；③ 存在正文 `mask`/`block` 或元数据命中时，操作按钮统一使用条件式确认文案「重新扫描并脱敏 / 确认重扫并脱敏（正文有待脱敏命中时生成新版本）」，仅 `warn` 时显示「本次列表仅检出提示项」，结果为空时显示「本次复查列表未检出命中」；④ `/admin/rules` 跳转按钮文案同步为 `前往全量脱敏复查` 并指向 `/admin/rescan`；⑤ 正文命中、仅元数据命中以及 **GET 与 POST 之间规则变化**三条 `POST /admin/rescan/:id/apply` 路径均按既有逻辑工作，且由现有 flash 准确报告实际结果。 | 视图单测 + `test/app.test.js` 全量脱敏复查用例（含正文命中、仅元数据命中、GET 与 POST 之间规则变化） |
| 「发布令牌」从设计选定的位置可访问，原有链接仍可使用。 | ① `GET /admin/settings` 展示 `设置管理` 二级菜单（`系统设置` 高亮、`发布令牌` 指向 `/admin/tokens`），且 `.settings-toc` 不重复出现 `/admin/tokens`；② 直接 `GET /admin/tokens` 与 `POST /admin/tokens`（创建令牌后直出页）均返回 200、高亮顶级「设置」与二级「发布令牌」；③ 顶栏 `.admin-nav` 与窄屏 `.admin-menu` 均不再列出 `/admin/tokens`；④ 令牌创建、API 鉴权（`/api/v1/ping`）、吊销（`POST /admin/tokens/:id/delete`）功能零回归。 | 视图单测 + 路由集成测试 |
| 核对桌面与窄屏菜单，补齐针对导航结构和入口链接的回归验证。 | ① 断言 `.admin-nav` 与 `<details class="admin-menu">` 的链接集合、数量（均为 7 个）与 `href` 完全一致、无 `undefined`、无重复；② 断言窄屏 `<summary>` 在报告子页显示 `报告`、在 `/admin/tokens` 显示 `设置`；③ 断言 `public/css/admin.css` 保留 `.admin-nav` / `.admin-menu` 720px 断点切换及 `.briefing-admin-tabs` 换行与 `forced-colors` 规则；④ 人工在桌面与手机视口目视核验。 | 自动化测试 + 手工核验清单 |

### 5.2 需要更新与新增的自动化测试

1. **更新 `test/views.test.js`（L432-527）**：
   - 将既有测试「后台报告导航合并（仅含报告列表、待审核、上传报告）与分页渲染」更新为断言新层级：
     - `topNav`（`.admin-nav`）精确包含 7 个顶级链接（`/admin`、`/admin/topics`、`/admin/briefings`、`/admin/mcp`、`/admin/rules`、`/admin/audit`、`/admin/settings`），**不包含** `/admin/upload`、`/admin/drafts`、`/admin/groups`、`/admin/categories`、`/admin/rescan`、`/admin/history`、`/admin/tokens`。
     - `mobileNav`（`<details class="admin-menu">`）与 `topNav` 链接集合完全一致（同样 7 个、零重复、无旧链接）。
     - `subTabs`（`<nav class="briefing-admin-tabs" aria-label="报告管理">`）精确包含 7 个链接且按顺序排列：`报告列表`、`待审核`（含角标）、`上传报告`、`关联分组`、`报告类型`、`全量脱敏复查`、`更新历史识别`。
   - 新增独立视图测试用例覆盖：
     - `groupsPage`、`groupEditPage`、`categoriesPage`、`rescanPage`、`historyPage`、`diffPage`、`reportReviewPage` 各自渲染时，顶栏与窄屏高亮 `报告`（且保留 `draftCount` 角标）、二级标签栏高亮对应项，且 `rescanPage` 标题与 `<h1>` 为 `全量脱敏复查`、说明文案明确提交时按最新规则重新扫描且正文有待脱敏命中时生成新版本、不再出现旧称 `全量复查`。
     - `rescanPage` 按钮与确认文案分支断言：① 正文含 `mask` 或 `block` 命中，或仅元数据命中（`metaHits > 0` 且正文 `mask === 0 && block === 0`，含正文仅有 `warn` 的情况）时，均渲染 `重新扫描并脱敏` 与 `data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）"`，且不出现旧文案 `脱敏并生成新版本`、`确认生成新版本` 或不可保证的 `确认脱敏（不生成新版本）`；② 正文仅 `warn` 且 `metaHits === 0` 时渲染 `本次列表仅检出提示项` 且不渲染提交按钮；③ 空态显示 `本次复查列表未检出命中`，并保留列表与提交扫描口径的说明。
     - `rulesPage` 顶部入口链接指向 `/admin/rescan` 且文案含 `全量脱敏复查`。
     - `settingsPage`、`totpSetupPage`、`tokensPage` 均高亮顶级 `设置`，并渲染 `aria-label="设置管理"` 的 2 项二级标签（`系统设置`、`发布令牌`），各自高亮正确；验证 `.settings-toc` 不含 `/admin/tokens`（保证单一入口）。
2. **更新与扩展 `test/app.test.js`（L185-211、L615-693）**：
   - 更新 L639-643：断言 `.admin-nav` 不含 `/admin/groups`、`/admin/categories`、`/admin/rescan`、`/admin/history`、`/admin/tokens`，而 `aria-label="报告管理"` 含全部 7 个入口。
   - **复查用例的数据隔离**：新增的三条复查集成用例各自用 `openDb(':memory:')` 和 `buildApp` 创建数据库与应用，测试结束后关闭，独立创建所需的管理员会话、规则和报告。报告卡片断言限定到含目标 `/admin/reports/:id` 链接的卡片，flash 断言限定到反馈区。空态用例只创建一篇锚定词报告及其规则，避免共享夹具和执行顺序影响结果。
   - **新增仅元数据命中的全量脱敏复查回归用例**（紧邻 L185-194 现有正文脱敏用例，沿用现有 `store.rescanAll` / `store.applyRescan` 扫描与写入逻辑）：
     - 发布一篇正文不含目标词、但元数据（`tags` 或经后台更新的 `title`/`summary`）包含特定关键词的报告，新增针对该词的 `action: 'mask'` 规则，并记录执行前的 `reports.current_version_id` 与该报告在 `versions` 表中的版本总数。
     - `GET /admin/rescan` 返回 200，命中卡片展示「标题/摘要/标签」徽章以及条件式按钮 `重新扫描并脱敏`（`data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）"`）。
     - `POST /admin/rescan/:id/apply` 返回 303 重定向至 `/admin/rescan`；携带响应中的 flash Cookie 访问 `GET /admin/rescan` 确认 flash 仅报告 `标题、摘要或标签已脱敏`（不含 `生成新版本`）；断言数据库中该报告的标题/摘要/标签已完成脱敏更新，且 **`reports.current_version_id` 保持原值**、`versions` 记录数未增加。
   - **覆盖列表空态文案**：报告摘要为 `验收锚定词`，标题、正文和标签均不同。新增正则 `^验收锚定词$`，它可命中单独摘要，但不命中标题、摘要和标签拼接文本。用现有规则测试确认单字段能命中，再验证 `GET /admin/rescan` 显示「本次复查列表未检出命中」和两种扫描口径说明，无旧的全部通过结论。测试无需提交或放宽既有提交条件。
   - **新增 GET 与 POST 之间规则变化的全量脱敏复查回归用例**（验证 `store.applyRescan` 提交时按最新规则重新扫描并由既有 flash 报告真实结果）：
     - 准备一篇正文含特定词（如 `正文延迟敏感词`）且元数据（`tags` 或 `title`/`summary`）含另一关键词（如 `元数据先行敏感词`）的报告，初始仅新增针对 `元数据先行敏感词` 的 `action: 'mask'` 规则，并记录执行前的 `reports.current_version_id` 与该报告 `versions` 记录总数。
     - 执行 `GET /admin/rescan`（200）：断言命中卡片此时仅展示「标题/摘要/标签」徽章（无正文 `自动脱敏`/`人工确认` 徽章）与条件式按钮 `重新扫描并脱敏`（`data-confirm="确认重扫并脱敏（正文有待脱敏命中时生成新版本）"`）。
     - 在提交前通过 `POST /admin/rules` 新增针对正文 `正文延迟敏感词` 的 `action: 'mask'` 规则（模拟 GET 与 POST 之间规则变化）。
     - 执行 `POST /admin/rescan/:id/apply`：返回 303 重定向至 `/admin/rescan`；携带响应中的 flash Cookie 访问 `GET /admin/rescan`，断言既有 flash 同时报告正文脱敏生成新版本（含 `正文脱敏` 与 `生成新版本 r`）以及 `标题、摘要或标签已脱敏`；断言数据库中该报告的元数据已脱敏、`reports.current_version_id` 已推进至新版本、`versions` 记录数加 1，且新版本正文中的 `正文延迟敏感词` 已被脱敏替换。
   - **复用并扩展 `test/app.test.js` L204 版本对比用例**：
     - 复用 L204 带有效版本序号的完整请求 `adminGet(\`/admin/reports/${r.id}/diff?from=2&to=4\`)`，在原有 HTTP 200 与 `行新增` 断言基础上，补充断言顶栏 `.admin-nav` 高亮 `报告`（`aria-current="page"`）且二级 `aria-label="报告管理"` 高亮 `报告列表`（`aria-current="page"`）。
     - 补充 404 契约回归断言：直接请求缺参裸路径 `/admin/reports/${r.id}/diff`、缺单参 `/admin/reports/${r.id}/diff?from=2` 或无效版本 `/admin/reports/${r.id}/diff?from=2&to=999` 均返回 HTTP 404（保留 `src/app.js` L943-948 现有契约）。
   - 补充端到端 HTTP 集成测试（`adminGet` / `adminPost`）：
     - 直接访问 `/admin/groups`、`/admin/groups/:id`、`/admin/categories`、`/admin/rescan`、`/admin/history`、`POST /admin/history/test`、`/admin/reports/:id/diff?from=<seq>&to=<seq>`（有效版本序号）、`/admin/reports/:id/review`，验证 HTTP 200、顶级「报告」高亮与对应二级项 `aria-current="page"`（且当存在待审稿时顶栏与「待审核」二级标签角标均可见）。
     - 直接访问 `/admin/settings`、`/admin/tokens`、创建令牌 `POST /admin/tokens`（验证新令牌可用于 `GET /api/v1/ping`，且创建响应页仍高亮 `设置` + `发布令牌`）、吊销令牌 `POST /admin/tokens/:id/delete`（验证 303 重定向回 `/admin/tokens` 且令牌失效）。
     - 未登录访问 `/admin/groups`、`/admin/categories`、`/admin/rescan`、`/admin/history`、`/admin/tokens` 均返回 302 跳转至 `/admin/login?next=...`（鉴权边界回归）。
3. **CI 必跑命令（代码阶段由 CI 执行）**：
   - `npm test`
   - `npm run check:sensitive`
   - `npm run check:pre-merge`

### 5.3 手工核验步骤

#### 5.3.1 本地隔离实例手工核验（含交互与写入验证）

由于 `src/config.js` L12 与 L31 默认读写 `./data/site.db` 并监听 `0.0.0.0`，且当 `DATA_DIR` 为空字符串时会回退到 `./data`，本地手工验收（含创建/吊销发布令牌、上传样本与新增脱敏规则等写操作）**必须**在子 Shell 中启用失败即退出，并在启动前校验临时目录创建成功且路径非空、一次性随机凭据生成成功且非空，任一步骤失败立即退出（绝不启动服务或触碰工作区 `./data`）：

```bash
(
  set -euo pipefail
  TMP_DATA="$(mktemp -d)" || { echo "创建临时数据目录失败，已中止启动" >&2; exit 1; }
  [ -n "$TMP_DATA" ] && [ -d "$TMP_DATA" ] || { echo "临时数据目录路径无效，已中止启动" >&2; exit 1; }
  server_pid=
  cleanup() {
    if [ -n "$server_pid" ]; then
      kill "$server_pid" 2>/dev/null || true
      wait "$server_pid" 2>/dev/null || true
    fi
    rm -rf -- "$TMP_DATA"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  VERIFY_PASS="$(node -e "process.stdout.write(require('node:crypto').randomBytes(12).toString('hex'))")"
  VERIFY_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
  [ -n "$VERIFY_PASS" ] && [ -n "$VERIFY_SECRET" ] || exit 1
  : > "$TMP_DATA/server.log"
  env -i PATH="$PATH" HOST=127.0.0.1 PORT=0 DATA_DIR="$TMP_DATA" \
    ADMIN_USER=verify-admin ADMIN_PASSWORD="$VERIFY_PASS" SESSION_SECRET="$VERIFY_SECRET" \
    node src/server.js > "$TMP_DATA/server.log" 2>&1 &
  server_pid=$!
  address=
  for _ in $(seq 1 30); do
    kill -0 "$server_pid" 2>/dev/null || break
    address="$(sed -nE 's/.*Server listening at (http:\/\/127\.0\.0\.1:[0-9]+).*/\1/p' "$TMP_DATA/server.log" | head -1)"
    if [ -n "$address" ]; then
      curl -fsS --max-time 2 "$address/healthz" > /dev/null && break
      address=
    fi
    sleep 1
  done
  if [ -z "$address" ] || ! kill -0 "$server_pid" 2>/dev/null; then
    echo '隔离站点未就绪，停止验收。' >&2
    exit 1
  fi
  printf '测试地址 %s/admin\n账号 verify-admin，一次性密码 %s\n' "$address" "$VERIFY_PASS"
  read -r -p '按 Enter 停止隔离实例并清理临时数据。'
)
```

脚本使用操作系统分配的端口。仅在本次进程报告监听地址并通过健康检查后，才使用输出的地址和一次性凭据。在全新的浏览器隐私会话登录，确认地址和账号与脚本输出一致；启动、健康检查或登录失败时停止写入验收。在隔离实例准备以下样本：
- **含两个版本的报告**：经「报告 → 上传报告」上传并审核通过 1 篇示例报告（生成 `r1`），再上传一份同名更新版并审核通过（生成 `r2`），确保 `/admin/reports/:id/diff?from=1&to=2` 可用；同时可建 1 个关联分组并将该报告加入，便于核验 `/admin/groups/:id`。
- **待审稿样本**：再上传 1 份含 `password: VerifyTemp99!`（触发人工确认）的 Markdown 文档使其停留在 `/admin/drafts`，用于核验顶栏「报告」与二级「待审核」角标及审核页高亮。
- **全量脱敏复查样本（必需）**：准备两篇独立报告，使用仅命中它们各自标签或标题的 `mask` 规则。确认两篇都在复查列表中，桌面使用第一篇，375px 使用第二篇。桌面提交后，复查列表要仍显示第二篇；若已无命中，在窄屏验证前重新准备该样本。

随后按以下清单核验。结束后在启动终端按 Enter 停止进程并清理临时目录：

1. **桌面端（1280px 及 860px 中等宽度）**：
   - 确认顶栏恰好 7 项，无横向滚动条、无溢出折行。
   - 依次点击「报告」下全部 7 个二级标签及进入报告详情、分组详情、带有效版本序号的版本对比 `/admin/reports/:id/diff?from=1&to=2`、待审核详情页，浏览器硬刷新（Cmd/Ctrl+R）确认顶栏「报告」与对应二级标签高亮不丢失、待审核角标数字一致。
   - 点击「脱敏规则」页右上角「前往全量脱敏复查」，确认跳转至 `/admin/rescan` 且高亮切换为「报告 → 全量脱敏复查」，核对页面说明、点击一次进入确认态后的条件式确认文案，以及提交后 flash 报告的实际脱敏/版本结果一致。
   - 点击「设置」进入系统设置，确认页首显示「系统设置 / 发布令牌」二级标签，下方「设置分区」目录仍正常锚点跳转且无重复「发布令牌」入口；切到「发布令牌」，在隔离实例中创建并吊销一枚测试令牌后刷新页面，确认高亮仍为「设置 → 发布令牌」。
2. **窄屏（375px 与 720px）**：
   - 确认顶栏切换为「后台菜单」折叠条，展开后 3 组共 7 项排列整齐、无重复或空白占位。
   - 确认「报告」7 个二级标签在 375px 宽度下自然折行、无横向撑破页面、点击热区易点按；亮色与暗色主题下激活态对比度清晰。使用为窄屏预留的独立命中样本，在 375px 下点击「重新扫描并脱敏」进入确认态，核对文案折行、按钮无横向溢出，第二次点击可提交并显示实际处置结果。

#### 5.3.2 部署后线上核验（严格只读）

部署到生产或预发环境后，使用既有管理员账号登录后台，**仅执行只读 GET 导航核验**（不创建或吊销发布令牌、不修改脱敏规则、报告或系统设置）：
- 在桌面端与窄屏视口核对顶栏 7 项一级菜单与移动端折叠菜单结构完整无重复。
- 依次只读访问并刷新 `/admin`、`/admin/groups`、`/admin/categories`、`/admin/rescan`（核对标题与说明文案）、`/admin/history`、`/admin/rules`（核对「前往全量脱敏复查」入口链接）、`/admin/settings`（核对「设置管理」二级菜单及 `.settings-toc` 无重复令牌项）与 `/admin/tokens`（核对既有令牌列表正常可读且高亮「设置 → 发布令牌」）。

---

## 6. 风险与回滚

### 6.1 风险与缓解

| 风险项 | 影响 | 缓解措施 |
|---|---|---|
| 子页面解构 `draftCount` 后遗漏透传给 `adminLayout` | 在 `/admin/groups`、`/admin/rescan` 等子页顶栏「报告」丢失待审核角标 | 视图函数统一显式传入 `draftCount`；自动化测试在 `draftCount > 0` 场景下逐页断言顶栏角标与二级标签角标同时存在。 |
| 已有测试依赖旧顶栏结构（`test/views.test.js`、`test/app.test.js`） | 代码改动后旧用例失败 | 已精确定位到对应行号并在 5.2 列出同步更新项；代码阶段跑全量 `npm test` 确认。 |
| 全仓其余文档或测试残留「全量复查」或旧路径指引 | 文档描述与后台界面脱节，或触发 `check-pre-merge` 失败 | 代码阶段提交前统一搜索 `全量复查`、`admin-nav`、`admin-menu` 及 `/admin/tokens` 引用并同步更新；`npm run check:pre-merge` 兜底检查版本与文档同步。 |
| 长期习惯老导航的管理员首次找不到「发布令牌」或「关联分组」 | 短期寻找成本 | 保持原有 URL（书签直达有效）；「关联分组」「报告类型」「全量脱敏复查」「更新历史识别」在点击「报告」后的首屏二级栏一目了然；「发布令牌」在点击「设置」后的首屏二级栏一目了然。 |

### 6.2 回滚边界

- **本次变更自身的范围**：本次仅改动服务端 HTML 视图模板、CSS 样式、帮助文案、测试与文档，不引入数据库迁移（`schema_version` 保持 27）、不改动讨论执行器（`VERSION` 保持 `1.12.2`）与对外 API/OAuth/CLI 协议。但「本次无迁移」**不能**单独保证服务器 `$DEPLOY_DIR/releases` 中的上一生产镜像必然允许直接回退。
- **条件一：通过脚本既有检查时的直接回滚（保留当前数据）**：
  - `./deploy/deploy.sh rollback`（`deploy/deploy.sh` L433-475）会从 `$DEPLOY_DIR/releases` 选取上一条镜像标签，并依次检查：① 存在可回滚的上一个版本；② 当前数据库 `schema_version` 不高于目标镜像支持的最大迁移版本（且两者均可确认，L441-465）；③ 若远端已安装讨论执行器（`remote_discussion_installed`），目标镜像对应的 `$DEPLOY_DIR/discuss-releases/<prev>.sha256` 必须存在且与当前已安装讨论执行组件摘要完全一致（`check_discussion_rollback`，L423-431）。
  - **仅当回滚目标通过上述全部检查时**，才可执行 `./deploy/deploy.sh rollback` 保留当前数据直接回退站点镜像（脚本会在切换前自动尝试备份数据库）。
- **条件二：检查拒绝时的标准撤回路径（推荐，保留当前数据）**：
  - 若 `deploy.sh rollback` 因缺少上一版本记录、数据库版本不匹配/无法确认，或讨论执行组件摘要缺失/不一致而拒绝直接回滚，**不得绕过检查强行切换旧镜像**。从届时的当前主线创建前向修复，撤回本次导航及配套样式、测试和说明文案，保留已发布的 CHANGELOG 记录。在当前版本基础上升 Patch，更新版本文件及受影响文档，通过正常 CI 后走标准发布流程，保留数据库与执行器版本。
- **条件三：确需跨版本恢复时的整包恢复**：
  - 若因其他线上异常确需回退到跨数据库版本或跨讨论执行组件版本的历史镜像，必须保持维护状态并严格遵循 `docs/deployment.md` 的「讨论组配套升级与回退」与「跨数据库迁移版本回滚与备份恢复」整包恢复流程（停服并停止 worker、恢复升级前数据库备份、切换目标镜像标签、执行 `briefings-recover`、恢复配套执行组件并验收后再恢复服务）。

### 6.3 需要维护者确认的假设与节点

1. **「发布令牌」归属选定为「设置 → 发布令牌」**：已按职责边界（凭据安全）、低频运维属性、与「科技资讯/MCP 令牌不进内容页」的一致性以及 Issue 标题《整理后台报告和设置菜单层级》选定此方案；如维护者更偏好放入「报告」下（8 项二级标签），可在合并本方案 PR 前提出调整。
2. **「设置」首项二级标签命名**：本方案采用 `系统设置` + `发布令牌`（备选：`常规设置` + `发布令牌`）。
3. **「脱敏规则」保持顶级菜单**：因 `rules` 与 `whitelist` 同时作用于报告与科技资讯简报，本方案未将其归入「报告」二级菜单，仅同步其页内跳转按钮文案为「前往全量脱敏复查」。
4. **报告深层子页（`diffPage`、`reportReviewPage`）与两步验证页（`totpSetupPage`）补充二级标签栏**：便于在任意子页直接刷新时识别当前所属层级；如维护者希望保持流程页极简（仅高亮顶级导航），可在评审中确认。
5. **代码阶段版本号升位**：按项目 `x.y.z` 规范与 v1.44.3 先例，代码阶段计划 Patch 升位至 `v1.45.2`。

---

## 7. 实施顺序

代码阶段建议按以下 4 个小步顺序推进，每步职责清晰、便于双审：

1. **步骤 1：重构导航组件与页面接入（`src/views/admin.js`、`src/views/admin-topics.js`）**
   - 收敛 `NAV`（7 项）与 `NAV_GROUPS`（3 组 7 项）。
   - 扩展并导出 `reportTabs`（7 项，含「全量脱敏复查」），新增 `settingsTabs`（2 项）。
   - 更新 `groupsPage`、`groupEditPage`、`categoriesPage`、`rescanPage`（含条件式页面说明与按钮/确认文案，不修改扫描、写入与 flash 逻辑）、`historyPage`、`diffPage`、`reportReviewPage`、`rulesPage`、`settingsPage`、`totpSetupPage`、`tokensPage` 的二级菜单渲染、文案与 `nav` / `draftCount` 透传。
2. **步骤 2：核对与微调窄屏样式（`public/css/admin.css`）**
   - 在 `<= 720px` 与 `pointer: coarse` 媒体查询下核对 `.briefing-admin-tabs` 折行、间距与点按尺寸，并补充仅作用于复查确认按钮的窄屏 `.rescan-confirm.armed` 折行样式。使用独立于桌面验收的命中样本，在 375px 验证二次确认的折行和提交。
3. **步骤 3：更新并补齐回归测试（`test/views.test.js`、`test/app.test.js`）**
   - 更新旧导航断言，补全 7 项顶栏/窄屏一致性、报告 7 项二级菜单、设置 2 项二级菜单、「全量脱敏复查」文案与条件式按钮断言、仅元数据命中不生成新版本回归、GET 与 POST 之间规则变化时重新扫描并由 flash 报告结果的回归、带有效 `from`/`to` 的版本对比高亮及缺参/无效版本 404 契约、直接访问/刷新/POST 重渲染高亮，以及 `/admin/tokens` 全流程与未登录鉴权回归测试。
4. **步骤 4：同步帮助文案、文档与版本号（`cli/publish.mjs`、`docs/usage.md`、`docs/security.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`）**
   - 检索全仓其余 `docs/*.md` 与 `test/*.test.js` 是否残留旧文案「全量复查」或旧路径指引并一并同步。
   - 按 Patch 升位规则更新版本号与 `CHANGELOG.md`，提交后由 CI 执行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 验收。
