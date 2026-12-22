# 议题待审稿丢弃联动“已废弃”状态与重新送审方案（Issue #295）

> 版本 v1.76.0 · 更新日期 2026-12-22 · 状态：待实施
> Relates to #295

## 1. 问题与目标

### 1.1 现状与痛点

线上科技资讯翻译解读议题 `_2PjPz-E-4vz`（`id = 18`）的待审草稿 `p1e0sPK0EmJQ` 已于 `2026-12-11T12:25:39Z` 被管理员手工丢弃（审计记录 `draft.discard`）。当前 `drafts` 表中已无对应待审草稿，议题也从未创建关联报告（`topics.report_id IS NULL`），但 `topics.status` 仍为 `completed`。受此影响，前台议题列表、前台议题详情（含匿名概要）与后台议题列表/详情仍统一显示为 **“已完成，待上架”**，与待审稿已被废弃的事实不符。

根因如下：

1. **丢弃动作未联动议题**：`src/services/store.js` 的 `deleteDraft()` 仅物理删除 `drafts` 行、写入 `draft.discard` 审计，并在 `origin = 'mcp'` 时写入终态留痕；它不会根据 `meta.topicId` / `meta.topicPublicId` 更新关联议题。
2. **缺少持久化废弃事实**：`topics` 表没有记录“待审稿已被管理员丢弃”的字段，`src/views/topics.js` 的 `topicStatus()` 仅依赖 `status` 与关联报告 `report_status` 派生展示状态。
3. **公共列表查询缺少区分依据**：`src/services/topics.js` 的 `listPublic()` 只 `LEFT JOIN reports`，既不关联草稿也不读取废弃标记，无法区分“尚未建稿或仍在待审核”与“建稿后被管理员丢弃”。
4. **历史数据无法可靠反推**：已删除草稿行不会保留，`audit` 表的文本记录也不适合在运行时做实时反查，因此需要在数据库层持久化标记并执行一次性保守回填。

此前 #289 仅收口了翻译解读议题匿名访问页的隐藏判定（未审批与已隐藏统一返回通用提示，审批通过且未隐藏时展示概要），已明确排除“草稿丢弃后的状态口径”，本次作为独立需求实施。

### 1.2 成功标准（可量化）

1. **状态联动一致**：管理员手工丢弃与议题关联的待审稿后，同一事务内原子持久化 `topics.draft_discarded_at` 并保留现有 `draft.discard` 审计；前台列表、前台详情、后台议题列表、后台议题详情 4 处，以及满足 #289 公共状态与 `public_visible = 1` 条件的匿名概要（`GET /topics/:pid`、访问码错误回显与找回访问码回显）全部一致显示 **“已废弃”**。
2. **重新送审闭环**：后台详情在已废弃且无待审稿时提供 **“重新送审”** 按钮，复用现有 `POST /admin/topics/:id/publish` 从 `result_md` 重建待审草稿并原子清除 `draft_discarded_at`；前后台立即恢复“已完成，待上架”，后续提交上架/下架继续严格按既有优先级展示。
3. **严格边界隔离**：仅管理员手工 `deleteDraft()` 且同时满足议题身份校验（`id + public_id`）、议题类型（`discussion` / `interpretation`）、`status = 'completed'` 与 `report_id IS NULL` 时写入废弃标记；无关联普通上传/API/MCP 草稿、`report_review` 草稿、身份不匹配或议题已删除、已关联报告、`purgeExpiredDrafts()` 定时清理及 MCP 终态记录均不受影响。
4. **历史存量准确回填**：v30 数据库迁移对满足保守条件的存量历史议题（以 `_2PjPz-E-4vz` 为样本）回填 `draft_discarded_at = COALESCE(finished_at, updated_at)`，部署后即正确显示“已废弃”，且不误标仍有待审草稿、已关联任意状态报告、未完成或无待审生成动态的议题。
5. **规约与兼容性达标**：全部 CI 自动化回归测试通过，按仓库合并前规约同步相关文档、`CHANGELOG.md` 与版本号（升至 `v1.77.0`）。

## 2. 范围与非目标

### 2.1 本次范围

- **数据库迁移 v30（`src/db.js`）**：为 `topics` 新增可空列 `draft_discarded_at TEXT`（ISO 时间），并对符合保守条件的存量历史翻译解读议题执行一次性 SQL 回填。
- **存储层原子联动（`src/services/store.js`）**：
  - `deleteDraft()` 事务化并在删稿时按严格身份与前置条件写入 `draft_discarded_at`（保留现有 `draft.discard` 审计与 MCP 终态写入）；
  - `createDraft()` 将数据库写入阶段纳入 `db.tx(...)`，在为关联议题新建待审草稿（含管理员重新送审、执行器完稿建稿等路径）时清除 `draft_discarded_at`；
  - `commitDraft()` 在提交草稿关联报告时同步清除 `draft_discarded_at`。
- **查询层补齐（`src/services/topics.js`）**：`listPublic()` 查询补充 `t.report_id` 与 `t.draft_discarded_at`（后台 `listAdmin()` 已取 `t.*`）。
- **路由层并发收口（`src/routes/topics.js`）**：研讨议题 `POST /admin/topics/:id/publish` 的“查重 + 建稿 + 审计”纳入 `store.db.tx(...)`，与翻译解读路径的事务语义对齐。
- **视图与样式（`src/views/topics.js`、`src/views/admin-topics.js`、`public/css/site.css`）**：
  - `topicStatus()` 新增 `discarded` / “已废弃” 状态及固定优先级；
  - `topicDetailPage()` 在 `s.key === 'discarded'` 且存在 `resultHtml`（研讨议题）时调整结果区提示文案，避免与“已废弃”冲突；
  - `admin-topics.js` 的 `BADGE` 增加 `discarded: 'off'`，详情页主按钮在已废弃且无待审稿时改为“重新送审”；
  - `public/css/site.css` 增加 `.topic-status.st-discarded` 最小样式。
- **测试、文档与版本同步（代码阶段交付）**：新增/扩展迁移、服务、路由与视图回归测试，更新 `test/helpers/undo-migrations.js` 与存量 `schema_version` 断言，同步 `docs/discussion-worker.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`。经核对，`docs/discussion-model-settings.md` 不涉及待审稿丢弃与完成态展示口径，本次不做无关修改。

### 2.2 明确非目标（范围红线）

- 不新增 `topics.status` 枚举或状态机流转（主状态仍保留 `completed`，`PUBLIC_STATUSES` 与后台状态筛选栏 `FILTERS` 均不新增）；
- `purgeExpiredDrafts()` 定时清理过期草稿不触发废弃标记；
- 不自动隐藏或删除已废弃议题（继续沿用现有 `public_visible` 开关）；
- 不回溯修改历史报告，不恢复已物理删除的待审草稿；
- 不改动讨论议题审批/排队/执行器协议、`report_review` 再审议逻辑与 MCP 草稿终态表语义；
- 不新增废弃原因字段/展示文案、不发送提交人通知邮件、不新增 HTTP 接口或配置开关、不引入新依赖；
- 不改动缓存策略、CSP、分类体系与控制面工作流文件。

## 3. 现状与约束

### 3.1 关联身份与数据流

- **草稿与议题的身份绑定**：讨论议题与翻译解读的待审稿均在 `drafts.meta` JSON 中持久化 `topicId`（整数）、`topicPublicId`（随机公开标识）与可选 `topicKind`（`discussion` / `interpretation`）；报告再审议草稿同时写入 `reportReview: true`（`topicKind` 缺省时视为 `report_review`）。与 `commitDraft()` 既有守卫一致，所有联动操作必须同时校验 `id + public_id`（以及存在时的 `topicKind`），禁止仅凭可复用的整数 `id` 猜测归属。
- **议题与报告的关系**：`topics.report_id REFERENCES reports(id) ON DELETE SET NULL`。`withReport()`（`src/routes/topics.js`）保留议题全部字段并叠加 `report_slug`、`report_status`、`report_title`、`report_visibility`；`listAdmin()` 已取 `t.*`；`listPublic()` 当前未取 `t.report_id` 与 `t.draft_discarded_at`，本次一并补齐以保持统一输入契约。
- **匿名访问口径（#289 既有约束）**：`src/routes/topics.js` 的 `accessPage()` 已统一收口 `GET /topics/:pid`、`POST /topics/:pid/access`（错码回显）与 `POST /topics/:pid/recover` 回显：当 `public_visible === 0` 或翻译解读不处于 `PUBLIC_STATUSES` 时走通用隐藏提示并清空标题与邮箱；其余公开态直接调用 `topicStatus(topic)` 渲染状态标签。由于已废弃议题主状态仍为 `completed`（属于 `PUBLIC_STATUSES`），只要 `listPublic()` 和 `topicStatus()` 统一更新，前后台与匿名概要即自动同源。
- **重送审入口现状**：
  - 翻译解读路径：`POST /admin/topics/:id/publish` 已在 `store.db.tx(...)` 内执行待审草稿查重、`topics.findInterpretationDuplicate()` 同源去重、`publishInterpretationReport(..., { forceDraft: true })` 与 `topic.publish` 审计；
  - 研讨议题路径：`POST /admin/topics/:id/publish` 目前直接查 `listDrafts()` 后调用 `store.createDraft(...)` 且未包在 `store.db.tx(...)` 中；本次顺手纳入同一事务，消除并发双击重复建稿窗口。
- **执行器完稿路径**：`/internal/worker/topics/:id/complete` 在翻译解读完成时已在事务内调用 `topics.complete()` → `publishInterpretationReport()` → `store.createDraft()` 并写入动态 `翻译解读成稿已进入待审核（草稿 ...）`，该动态前缀正是历史回填的保守判定依据之一。

### 3.2 安全边界与威胁模型

- 威胁模型为个人单机自托管站点；所有后台写操作（丢弃待审稿、重新送审、切换前台显示开关）继续由既有管理员会话、同源检查与 CSRF 令牌保护。
- 服务端仅依据 `drafts.meta` 中建稿时固化的 `topicId` + `topicPublicId`（及类型字段）关联议题，不信任表单传入的整数编号或外部字符串。
- 公开页与匿名概要仅展示派生状态文案“已废弃”，不泄露已删除草稿内容、审计详情、管理员丢弃原因、内部文件路径或翻译解读未脱敏 `result_md`。

### 3.3 兼容性与部署约束

- 迁移沿用 `src/db.js` 现有纯 SQL `MIGRATIONS` 追加机制（当前最新为 v29，本次追加 v30），在 `openDb()` 内单事务执行并推进 `meta.schema_version` 至 `30`。
- 新增列 `draft_discarded_at` 可空且默认 `NULL`，不触发 SQLite 表重建，不改变既有行其他字段值。
- `openDb()` 会拒绝启动高于当前代码支持的 `schema_version`，因此跨 v30 回滚至旧镜像必须连同升级前 v29 数据库备份一并恢复，具体规程见 `docs/deployment.md#跨数据库迁移版本回滚与备份恢复`。

## 4. 方案设计

### 4.1 定位清单

本次改动全部落在已有文件内，无拟新增业务文件或新依赖。

| 仓库相对路径 | 类型 | 关键函数 / 路由 / 符号 | 对应测试文件 |
|---|---|---|---|
| `src/db.js` | 已有修改 | `MIGRATIONS`（追加 v30 迁移与保守回填） | `test/topics.test.js`、`test/interpretation.test.js`、`test/helpers/undo-migrations.js` |
| `src/services/store.js` | 已有修改 | `deleteDraft()`、`createDraft()`、`commitDraft()`（确认 `purgeExpiredDrafts()` 不变） | `test/topics.test.js`、`test/interpretation.test.js`、`test/report-mcp.test.js`、`test/report-review.test.js` |
| `src/services/topics.js` | 已有修改 | `listPublic()`（补充 `t.report_id`、`t.draft_discarded_at`） | `test/topics.test.js`、`test/interpretation.test.js` |
| `src/routes/topics.js` | 已有修改 | `POST /admin/topics/:id/publish`（研讨建稿查重纳入 `store.db.tx()`）；核对 `withReport()`、`accessPage()` 自动透传 | `test/topics.test.js`、`test/interpretation.test.js` |
| `src/views/topics.js` | 已有修改 | `topicStatus()`、`topicDetailPage()` | `test/views.test.js`、`test/topics.test.js`、`test/interpretation.test.js` |
| `src/views/admin-topics.js` | 已有修改 | `BADGE`、`badge()`、`topicAdminPage()` | `test/views.test.js`、`test/topics.test.js`、`test/interpretation.test.js` |
| `public/css/site.css` | 已有修改 | `.topic-status.st-discarded` | `test/views.test.js` |
| `test/helpers/undo-migrations.js` | 已有修改 | 新增 `undoV30(db)` 并由 `undoV29(db)` 串联调用 | `test/topics.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/report-length.test.js` |
| `test/topics.test.js` | 已有修改 | 研讨议题丢弃/重送审/并发/边界与 v30 迁移回填测试；更新 `schema_version` 断言 `'29' → '30'` | 本文件 |
| `test/interpretation.test.js` | 已有修改 | 翻译解读丢弃/匿名概要/重新送审/同源冲突与历史回填测试 | 本文件 |
| `test/views.test.js` | 已有修改 | `topicStatus()` 全优先级矩阵、前后台页面渲染、结果区提示文案与 CSS 样式回归 | 本文件 |
| `test/briefings.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/report-length.test.js` | 已有修改 | 同步存量 `schema_version` 断言 `'29' → '30'` | 各对应文件 |
| `docs/discussion-worker.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json` | 已有修改（代码阶段） | 状态口径说明、v30 迁移回滚提示、版本同步至 `v1.77.0`（本设计 PR 不改） | 合并前自检 `npm run check:pre-merge` |

### 4.2 数据库迁移 v30 与历史回填契约

在 `src/db.js` 的 `MIGRATIONS` 数组末尾追加 v30 迁移（SQLite 单事务执行，失败整批回滚）：

```sql
-- v30：记录议题关联待审稿被管理员手工丢弃的时间，并对存量历史翻译解读议题做保守回填。
-- 回滚 = ALTER TABLE topics DROP COLUMN draft_discarded_at（SQLite ≥3.35），须连同 v29 迁移前备份回退。
ALTER TABLE topics ADD COLUMN draft_discarded_at TEXT;

UPDATE topics
SET draft_discarded_at = COALESCE(finished_at, updated_at)
WHERE kind = 'interpretation'
  AND status = 'completed'
  AND report_id IS NULL
  AND result_md IS NOT NULL
  AND draft_discarded_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM drafts d
    WHERE CAST(json_extract(d.meta, '$.topicId') AS INTEGER) = topics.id
      AND json_extract(d.meta, '$.topicPublicId') = topics.public_id
  )
  AND EXISTS (
    SELECT 1 FROM topic_events e
    WHERE e.topic_id = topics.id
      AND e.message LIKE '翻译解读成稿已进入待审核%'
  );
```

回填不变量与边界：

- `topics.updated_at` 具有 `NOT NULL` 约束，因此 `COALESCE(finished_at, updated_at)` 保证写入非空 ISO 时间戳，兼容 `finished_at` 为空的历史异常行。
- 仅回填 `kind = 'interpretation'` 且存在 `翻译解读成稿已进入待审核%` 内部动态的存量议题（翻译解读完稿即自动建稿并写入该动态）；不对历史 `discussion` 议题做猜测，避免误标从未手动送审的研讨议题。
- `NOT EXISTS` 同时匹配 `topicId` 与 `topicPublicId`：既防止误标仍有待审草稿的议题，也防止因历史整数 ID 复用残留的无关草稿阻塞合法回填。
- 已有 `report_id`（无论关联报告为 `draft`、`published` 还是 `unpublished`）、无 `result_md` 或主状态非 `completed` 的议题一律保持 `NULL`。
- 重复启动应用时 `meta.schema_version` 已为 `30`，迁移不会重复执行，满足幂等性。

### 4.3 存储层原子联动契约（`src/services/store.js`）

`src/db.js` 提供的 `db.tx(fn)` 以 `BEGIN IMMEDIATE` 开启写事务并通过 `depth` 支持可重入调用（内层直接复用外层事务），因此无论从路由事务还是独立服务调用进入，均具备严格原子性。

#### `deleteDraft(id, actor)`

1. 整段读取、删除、审计、MCP 终态写入与议题更新统一纳入 `db.tx(...)`。
2. 若目标 `drafts` 行不存在，保持静默返回：不写审计、不写 MCP 终态、不更新任何议题。
3. 保留原有 `DELETE FROM drafts WHERE id = :id`、`audit(actor, 'draft.discard', ...)` 及 `origin === 'mcp'` 时的 `report_mcp_draft_outcomes`（`state = 'discarded'`）写入逻辑不变。
4. 对读取到的 `meta` 做容错 JSON 解析（解析失败按无议题关联处理），仅当同时满足以下条件时执行 `topics` 更新：
   - `!meta.reportReview`（显式排除再审议草稿）；
   - `meta.topicId` 为有效正整数，且 `meta.topicPublicId` 为非空字符串；
   - 若存在 `meta.topicKind`，则其值必须属于 `'discussion'` 或 `'interpretation'`（缺失时仅允许匹配这两类议题，绝不误写 `report_review`）。
5. 更新语句携带全部前置条件：`WHERE id = :id AND public_id = :pid AND kind IN ('discussion', 'interpretation') AND (:kind IS NULL OR kind = :kind) AND status = 'completed' AND report_id IS NULL`，写入 `draft_discarded_at = :t, updated_at = :t`（`:t` 取同一次操作生成的 `now()`）。
6. 条件不满足（身份不匹配、ID 已被新议题复用、议题已删除、已关联报告或非完成态）时受影响行数为 0，不抛错、不误写。

#### `createDraft({ sourceName, raw, origin, actor, overrides, mcp })`

1. 文本规范化、空内容/NUL 校验、`mcp` 通道校验与 `checkInlineImages()` 保持在事务外提前执行，不合法输入零副作用快速失败。
2. 数据库写入阶段（目标报告匹配后组装 `meta`、MCP 待审查重、`INSERT INTO drafts`、清除关联议题 `draft_discarded_at`、写 `draft.create` 审计）纳入 `db.tx(...)`。
3. 当新建草稿（非 MCP `duplicate` 复用返回）携带合法议题身份（规则同上：`!meta.reportReview`、正整数 `topicId`、非空 `topicPublicId`、合法或缺失的 `topicKind`）时，在同一事务内执行：
   `UPDATE topics SET draft_discarded_at = NULL, updated_at = :t WHERE id = :id AND public_id = :pid AND kind IN ('discussion', 'interpretation') AND (:kind IS NULL OR kind = :kind) AND draft_discarded_at IS NOT NULL`。
4. 无关联议题的普通上传、CLI、MCP 草稿与 `report_review` 草稿不触碰 `topics` 表；若建稿或事务内任一步失败，整个事务回滚，原有 `draft_discarded_at` 保持不变。

#### `commitDraft(id, input, actor)`

- 沿用现有 `db.tx()` 与 `topicId + topicPublicId + expectedKind + completed` 校验；
- 在关联议题写回语句中同步清除废弃标记：`UPDATE topics SET report_id = :rid, report_version_id = :vid, draft_discarded_at = NULL, updated_at = :t WHERE id = :id AND public_id = :pid`。该写入作为兜底不变量，确保任何路径提交并关联报告后，`draft_discarded_at` 恒为 `NULL`。

#### `purgeExpiredDrafts(days)`

- 保持现有逻辑不变：定时清理仅删除过期 `drafts` 行，不调用 `deleteDraft()`，不写入 `draft_discarded_at`。

### 4.4 状态优先级、查询与展示契约

#### 统一状态优先级矩阵（`src/views/topics.js` 的 `topicStatus(t)`）

按由高到低顺序判定，命中即返回：

| 优先级 | 判定条件 | 返回 `key` | 展示文案 | 前台 CSS 类 | 后台徽章类 |
|---|---|---|---|---|---|
| 1 | `status === 'completed'` 且 `report_status === 'published'` | `published` | 已上架 | `topic-status st-published` | `badge ok` |
| 2 | `status === 'completed'` 且 `report_status === 'unpublished'` | `unpublished` | 已下架 | `topic-status st-unpublished` | `badge warn` |
| 3 | `status === 'completed'` 且（`Boolean(report_id)` 或 `Boolean(report_status)`，含 `draft`） | `completed` | 已完成，待上架 | `topic-status st-completed` | `badge ok` |
| 4 | `status === 'completed'` 且无关联报告（`!report_id && !report_status`）且 `Boolean(draft_discarded_at)` | `discarded` | 已废弃 | `topic-status st-discarded` | `badge off` |
| 5 | `status === 'completed'` 且无关联报告且无废弃标记 | `completed` | 已完成，待上架 | `topic-status st-completed` | `badge ok` |
| 6 | 其他 `status`（`unverified` / `pending` / `rejected` / `queued` / `discussing` / `failed` / `cancelled`） | `t.status` | `TOPIC_STATUS[t.status]` | `topic-status st-<status>` | 既有 `BADGE[key]` |

#### 四处展示与匿名概要对齐

- **前台议题列表（`src/services/topics.js` `listPublic()` → `topicsPage()`）**：`listPublic()` SQL `SELECT` 补充 `t.report_id, t.draft_discarded_at`；仍保持 `t.public_visible = 1` 与 `PUBLIC_STATUSES` 过滤条件不变，已废弃议题默认按既有开关公开展示，状态徽章显示“已废弃”。
- **前台议题详情（`withReport()` → `topicDetailPage()`）**：状态标签由 `statusTag(t)` 自动显示“已废弃”。当 `s.key === 'discarded'` 且存在 `resultHtml`（研讨议题）时，结果区提示文案调整为“待审稿已废弃，当前未上架，以下内容仅对提交人可见。”，不再显示“上架前管理员会按脱敏规则审核”。翻译解读详情继续保持 `resultHtml = ''`，不渲染原始 `result_md`。
- **匿名概要页（`accessPage()` → `topicAccessPage()`）**：沿用 #289 既有守卫；已废弃议题主状态为 `completed`（处于 `PUBLIC_STATUSES`），`public_visible = 1` 时 `GET /topics/:pid`、访问码错误回显及找回访问码回显均展示“已废弃”；管理员关闭“前台显示”开关后三处入口统一恢复通用隐藏提示，不泄露状态或标题。
- **后台议题列表（`listAdmin()` → `topicsAdminPage()`）**：`listAdmin()` 已选取 `t.*`，无需改 SQL；`src/views/admin-topics.js` 的 `BADGE` 增加 `discarded: 'off'`，`badge(t)` 自动输出 `<span class="badge off">已废弃</span>`。`report_review` 仍在 `badge()` 顶部单独短路，不受影响。
- **后台议题详情（`topicAdminPage()`）**：状态徽章显示“已废弃”；不存在待审草稿时不展示“讨论终稿在待审核中”提示横幅。顶部主操作按钮（表单目标仍为 `POST /admin/topics/:id/publish`）在非 `report_review`、无 `report_id`、无 `draft` 且 `topicStatus(t).key === 'discarded'` 时文案显示为 **“重新送审”**；其他状态（含 `draft` 存在时的“继续审核终稿”、`report_id` 存在且未上架时的“上架报告”、`completed` 且未废弃无草稿时的“上架（进入审核）”）保持原文案不变。
- **最小样式（`public/css/site.css`）**：在 `.topic-status` 样式区补充 `.topic-status.st-discarded { background: var(--surface-2); color: var(--muted); }`，明暗主题与系统跟随暗色下均复用既有 CSS 变量，视觉语义与后台 `.badge.off` 及前台 `st-cancelled` 保持一致。

### 4.5 关键路径与失败/降级策略

1. **正常闭环（丢弃 → 已废弃 → 重新送审 → 上架/下架）**：
   - 议题完成并生成待审草稿 → 管理员丢弃草稿（事务删稿、写 `draft.discard`、置 `topics.draft_discarded_at`）→ 前后台四处及匿名概要均显示“已废弃” → 管理员点击“重新送审”（事务校验、从 `result_md` 重建草稿、清 `draft_discarded_at`、写 `topic.publish`）→ 前后台恢复“已完成，待上架” → 提交草稿并勾选上架进入“已上架”（下架后进入“已下架”）。
2. **二次丢弃与重复送审**：再次丢弃新草稿仍按同一条件写入新的 `draft_discarded_at`，再次点击“重新送审”仍可重建草稿并清标。
3. **重新送审失败（同源去重 409 / `result_md` 为空 / 含内联图片 / 脱敏规则无法编译）**：翻译解读去重或权威格式/内联图/规则检查在建稿前或事务内抛出 `UserError`，事务不提交或完整回滚，不生成残缺草稿，`topics.draft_discarded_at` 原值保留，页面维持“已废弃”。
4. **并发竞争（双击“重新送审”或并发丢弃）**：`BEGIN IMMEDIATE` 事务串行化执行；第二次“重新送审”命中已有待审草稿时直接 303 跳转至原草稿审核页，不重复建稿；第二次“丢弃”因行已不存在静默返回，不重复写审计。
5. **关联报告后续被删除**：外键 `ON DELETE SET NULL` 将 `topics.report_id` 置 `NULL`；由于 `commitDraft()` 关联报告时已将 `draft_discarded_at` 清空，该议题会显示“已完成，待上架”，不会被误判为“已废弃”。
6. **待审稿丢弃时的跨表身份校验**：`drafts.meta` 被破坏、缺少 `topicPublicId`、`topicId` 对应的议题已删除并被新议题复用整数 ID、或草稿属于 `report_review` 时，`deleteDraft()` 正常删除草稿并写审计，但不误写任何议题行。

## 5. 测试与验收

### 5.1 CI 自动测试项

下表逐条对应 Issue 全部验收条件：

| Issue 验收条件 | 测试文件 | 覆盖场景与断言要点 |
|---|---|---|
| 丢弃关联草稿后原子标记并前后台、匿名概要一致显示“已废弃”；研讨议题结果区提示口径一致 | `test/interpretation.test.js`、`test/topics.test.js`、`test/views.test.js` | 覆盖 `interpretation` 与 `discussion` 两类：事务写入 `draft_discarded_at` 并保留 `draft.discard` 审计；前台列表/详情、后台列表/详情一致显示“已废弃”且无“已完成，待上架”；匿名 `GET`、错误访问码、找回访问码三入口均显示“已废弃”；研讨议题前台详情结果区提示为“待审稿已废弃”，不含“上架前管理员会按脱敏规则审核”；翻译解读详情仍不渲染 `result_md`；`public/css/site.css` 包含 `.topic-status.st-discarded`。 |
| 后台“重新送审”重建待审稿并原子清除标记，恢复“已完成，待上架”及后续上架/下架流转 | `test/interpretation.test.js`、`test/topics.test.js` | 校验后台详情按钮文案为“重新送审”且指向 `/admin/topics/:id/publish`；点击后生成新草稿并清空 `draft_discarded_at`，前后台恢复“已完成，待上架”；再次丢弃可回到“已废弃”；重新送审后提交上架进入“已上架”、下架进入“已下架”；重复点击跳转同一草稿；失败路径（同源重复 409、含内联图、空 `result_md`）保持 `draft_discarded_at` 不变。 |
| 边界与负例不误写；`purgeExpiredDrafts()` 与 MCP 终态不受影响 | `test/topics.test.js`、`test/report-mcp.test.js`、`test/report-review.test.js` | 覆盖普通上传/API/MCP 草稿丢弃、`report_review` 丢弃、`topicId` 与 `topicPublicId` 不匹配（含删除旧议题后 ID 复用）、已关联报告（`report_id IS NOT NULL`）、议题已删除及损坏 `meta` JSON 时均不误写；`purgeExpiredDrafts()` 清理关联议题的过期草稿时不写 `draft_discarded_at`；MCP `report_mcp_draft_outcomes` 丢弃终态查询保持 `discarded`；关联报告删除后议题不误标为“已废弃”。 |
| 状态优先级固定且无回归 | `test/views.test.js`、`test/topics.test.js` | 覆盖 `topicStatus()` 全组合：`published` > `unpublished` > 关联 `draft` 报告 > 无关联报告且 `draft_discarded_at` 非空 > 无关联报告且无标记；即使同时人为置入 `draft_discarded_at`，已关联 `published` / `unpublished` / `draft` 报告的议题仍按报告状态优先级显示。 |
| 数据库迁移 v30 保守回填 `_2PjPz-E-4vz` 型数据且零误伤 | `test/topics.test.js`、`test/helpers/undo-migrations.js`（及全量迁移测试） | 新增 `undoV30(db)` 并由 `undoV29(db)` 调用；在 v29 库预置多类样本后重开 `openDb`：`_2PjPz-E-4vz` 型（有 `finished_at` 与 `finished_at IS NULL` 回退 `updated_at`）、仍有同 `topicId + topicPublicId` 待审草稿、仅有同 `topicId` 不同 `topicPublicId` 干扰草稿（不阻塞合法回填）、已关联 `draft`/`published`/`unpublished` 报告、`discussion` 议题、缺少待审生成动态的 `interpretation` 议题、非 `completed` 状态；验证仅目标样本被回填且重复打开幂等；同步 `test/topics.test.js`、`test/briefings.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/report-length.test.js` 中 `'29' → '30'` 断言。 |
| 已废弃议题默认按 `public_visible` 展示，无自动隐藏、无通知与原因文案 | `test/interpretation.test.js`、`test/topics.test.js` | 丢弃草稿后 `public_visible` 仍为 `1`，公开列表与匿名概要可见；后台隐藏后列表移除且匿名三入口返回通用隐藏提示，恢复后重显“已废弃”；丢弃期间 `mailer.send` 零调用；页面与响应不含新增丢弃原因输入或展示。 |

### 5.2 部署前人工核验项

**无**（Issue「维护者预核验」段为“无”；本次不涉及真实云凭据、外部第三方联调、多视口专项验收或无法模拟的实机能力，全部功能与 `_2PjPz-E-4vz` 历史回填逻辑均由 CI 自动化测试覆盖）。

> 提示：本次包含 v30 数据库迁移，部署时遵循 `docs/deployment.md` 标准升级前自动备份流程；上线后可按需打开线上议题 `_2PjPz-E-4vz` 页面作常规巡检（非部署前阻塞项）。

## 6. 风险与回滚

| 风险 / 失败模式 | 影响 | 缓解措施 |
|---|---|---|
| 历史回填误标或漏标 | 误标会误导读者；漏标则历史议题继续显示“已完成，待上架” | 采用最保守的多重 SQL 约束（限定 `interpretation`、`completed`、无报告、有 `result_md`、无匹配草稿、有待审生成动态），宁可漏标不可误标；以 `_2PjPz-E-4vz` 为样本纳入迁移回归。 |
| 存量迁移测试硬编码 `schema_version = '29'` | 升级 v30 后未同步的测试将报红 | 定位清单已盘点 `test/helpers/undo-migrations.js` 与 5 个测试文件；代码阶段执行全量测试确认无遗漏。 |
| 重新送审并发或校验失败残留状态 | 可能重复建稿或错误清除废弃标记 | 建稿、清标与去重统一运行在 `store.db.tx()`（`BEGIN IMMEDIATE`）内，失败整体回滚，双击复用已有待审草稿。 |
| 跨迁移版本回滚 | 旧代码 `openDb()` 面对 `schema_version = 30` 会主动拒绝启动 | 按 `docs/deployment.md#跨数据库迁移版本回滚与备份恢复` 执行：停服 → 恢复升级前 v29 备份并清理 WAL/SHM → 切换镜像标签至旧版本 → 执行 `briefings-recover` → 启动并核验 `/healthz`。 |

需要人工确认的节点：仅常规部署升级前确认备份成功（由 `deploy.sh` 自动完成并记录备份文件名）；若部署后健康检查异常需跨迁移回滚，按上述手动恢复备份步骤操作。

## 7. 实施顺序

预计总改动量约 350–550 行（含测试与文档），属于单一聚焦功能切片，**建议以单个 Code PR 交付**，按以下小步顺序推进：

1. **数据库迁移与回滚辅助**：在 `src/db.js` 追加 v30 迁移与历史回填；在 `test/helpers/undo-migrations.js` 新增 `undoV30` 并接入 `undoV29`；同步存量迁移测试的 `schema_version` 断言（`'29' → '30'`）。
2. **存储、查询与路由事务**：更新 `src/services/store.js` 的 `deleteDraft()`、`createDraft()` 与 `commitDraft()`；更新 `src/services/topics.js` 的 `listPublic()`；将 `src/routes/topics.js` 研讨议题 `POST /admin/topics/:id/publish` 查重与建稿纳入 `store.db.tx()`。
3. **视图与样式**：更新 `src/views/topics.js`（`topicStatus()` 与 `topicDetailPage()` 结果区提示）、`src/views/admin-topics.js`（`BADGE.discarded` 与“重新送审”按钮文案）及 `public/css/site.css`（`.topic-status.st-discarded`）。
4. **回归测试、文档与版本收口**：补全 `test/topics.test.js`、`test/interpretation.test.js` 与 `test/views.test.js` 的全部验收与边界测试；同步 `docs/discussion-worker.md`、`docs/deployment.md`（迁移回滚章节补充 v30）、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`（版本升至 `v1.77.0`），运行全量测试与合并前检查。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下局部细节与对外契约和架构边界无关，留待代码实现与单测直接敲定：

- `src/services/store.js` 中解析并校验 `drafts.meta` 关联议题身份的内部辅助函数命名与拆分方式；
- `deleteDraft()` 更新 `topics.draft_discarded_at` 时是否额外附加 `NOT EXISTS` 剩余同源草稿条件（正常业务下每个议题最多一份待审草稿，可在单测中确认是否保留该防御）；
- `listPublic()` 除 `t.draft_discarded_at` 外同时选取 `t.report_id` 后，视图层统一以 `!t.report_id && !t.report_status` 判定无关联报告（若直接调用 `topicStatus()` 的单测 fixture 仅传 `report_status` 同样兼容）；
- 研讨议题前台详情结果区在 `discarded` 态下的具体中文句式细节（须明确传达待审稿已废弃、当前未上架，且不出现“上架前管理员会按脱敏规则审核”）；
- 仓库内若存在定位清单之外其他断言 `schema_version === '29'` 的测试文件，在代码阶段通过全量测试一并同步。

### 需维护者确认的假设与决策点

1. **版本号升级幅度**：本次新增数据库可空列、持久化状态字段与“重新送审”语义，属于向下兼容的功能新增，拟将项目版本从 `v1.76.0` 升至 `v1.77.0`（minor）。
2. **文档更新范围**：经核对，`docs/discussion-model-settings.md` 仅涵盖讨论组模型配置与执行角色说明，不涉及待审稿丢弃或完成态文案，本次保持不变，仅同步 `docs/discussion-worker.md`、`docs/deployment.md`、`README.md` 与 `CHANGELOG.md`。
3. **历史回填保守范围**：v30 回填仅覆盖 `kind = 'interpretation'` 且具备 `翻译解读成稿已进入待审核%` 动态的存量完成议题，不尝试反推历史上是否曾丢弃过 `discussion` 议题的待审草稿；若线上另有需要标记的历史研讨议题，建议在部署后按需人工处理。
