# 报告列表增加 NEW/HOT 图片标识与热点人工标记方案

> 版本 v1.77.0 · 更新日期 2026-12-22 · 状态：待实施
>
> Relates to #298

## 1. 问题与目标

当前前台报告列表 `/` 与后台报告管理列表 `/admin` 仅展示报告标题、分类、版本、状态与置顶等信息，缺少“新发布”与“热点”两类直观视觉标识：

- 报告首次上架时间已保存在 `reports.published_at`（现有上架逻辑使用 `COALESCE`，下架后重新上架不刷新该时间），但列表渲染没有基于最近 24 小时新发布的自动 `NEW` 标识。
- `reports` 表仅存在影响列表排序的 `pinned` 置顶字段，缺少不影响排序的人工热点标记字段，后台报告列表也没有“标热点 / 取消热点”操作入口。
- 管理员和读者难以在列表页快速发现刚发布的新报告与人工重点推荐的热点报告。

**可量化的成功标准：**

1. **NEW 自动判定准确**：在每次请求渲染时实时计算，仅当 `status === 'published'` 且 `0 <= now - published_at < 86_400_000 ms`（24 小时）时显示；下架后重新上架不刷新时间，超过 24 小时不再显示；`published_at` 为空、无法解析或晚于当前服务器时间时安全返回不显示且不抛错。
2. **HOT 人工标记闭环**：数据库迁移 v31 新增 `reports.hot`（默认 `0`，CHECK 约束仅允许 `0` 或 `1`）；仅允许对 `status === 'published'` 的报告标记或取消热点（不与 `visibility` 耦合，公开↔私密切换不清零 `hot`）；报告下架时自动清零 `hot` 且重新上架不恢复；标记与取消不改变前后台列表排序，操作记录留痕 `report.hot` 审计。
3. **展示边界严格收敛**：仅在前台 `/`（含分类、标签、搜索筛选与分组附属条目）与后台 `/admin` 报告列表页标题右侧展示；前后台报告详情页（`/r/:slug`、`/r/:slug/v/:seq`、`/admin/reports/:id`）及其他未列入范围页面均不展示，后台热点操作入口也仅放在 `/admin` 报告列表页。
4. **独立图片标识与缓存版本化**：新增 `public/img/report-new.svg` 与 `public/img/report-hot.svg` 两枚自包含彩色 SVG 图标，通过 `<img>` 渲染（含 `alt`、明确宽高与 `?v=${assetVer}`），禁用纯文字徽章或 emoji；同时满足时固定按**先 `NEW` 后 `HOT`** 顺序并列显示；亮暗双主题可辨，窄屏可自然换行且无横向溢出；`computeAssetVersion()` 纳入 `public/img/` 哈希。
5. **零额外副作用**：热点标记/取消不触发 Cloudflare 缓存刷新，不发送订阅邮件，不新增定时任务，下一次请求列表页立即生效。

## 2. 范围与非目标

### 本次范围

- 追加数据库迁移 v31：为 `reports` 表新增 `hot INTEGER NOT NULL DEFAULT 0 CHECK(hot IN (0, 1))`。
- 存储层 `src/services/store.js` 新增 `setHot(id, hot, actor)`，并在 `setStatus` 下架路径自动清零 `hot`。
- 后台新增 `POST /admin/reports/:id/hot` 路由，复用管理员鉴权、IP 白名单、同源校验、会话绑定 CSRF 与 `rejectMultipart`，成功和业务异常均经专用有界列表回跳校验稳定返回原列表筛选、长中文搜索词、页码与每页条数。
- 新增共用判定与渲染模块 `src/views/report-badges.js`（`NEW_WINDOW_MS`、`isNewReport`、`isHotReport`、`reportBadges`）。
- 新增自包含 SVG 资源 `public/img/report-new.svg` 与 `public/img/report-hot.svg`。
- 将 `public/img/` 纳入 `src/app.js` 的 `computeAssetVersion()` 哈希计算并导出供测试调用。
- 在前台列表模板 `src/views/public.js`（`entryRow`、`attachedBlock`）与后台列表模板 `src/views/admin.js`（`dashboardPage`）透传 `assetVer` 并接入标识渲染；后台列表新增“标热点 / 取消热点”按钮，操作记录 `AUDIT_LABEL` 补充 `'report.hot': '热点标记'`。
- 在 `public/css/site.css` 与 `public/css/admin.css` 增加最小样式（对齐、高度约 16–18px、紧凑态、窄屏换行防溢出）。
- 新增与更新自动化回归测试，并在代码阶段同步相关文档、`CHANGELOG.md`、`README.md` 与版本号（按向下兼容功能新增升 minor 至 `v1.78.0`）。

### 明确非目标

- **不展示位置**：前台报告详情页 `/r/:slug`、历史版本页 `/r/:slug/v/:seq`、后台报告详情页 `/admin/reports/:id`（均不展示标识，且后台详情页不新增热点操作按钮）。
- **其他排除页面与输出**：首页「最近更新的讨论组共识」特色卡片（`featureBlock`）、关联分组页 `/g/:slug`、科技资讯 `/briefings`、议题 `/topics`、关于页 `/about`、RSS `/feed.xml`、sitemap `/sitemap.xml`、Markdown 内容协商（`homeMarkdown`、`groupMarkdown`、`raw.md`）、订阅邮件、以及其他后台子页面（待审核、全量脱敏复查、更新历史识别、关联分组管理等）。
- **不做机制扩张**：不新增 Cloudflare 缓存刷新、订阅邮件通知、定时任务、额外缓存层、后台全局配置开关或外部依赖/图标库。
- **不改现有语义**：不修改 `published_at` 首次上架语义，不修改现有上架/下架/版本发布流程，不修改前后台列表排序规则、置顶、可见性或报告类型体系。
- **不改控制面**：不触碰 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`。

## 3. 现状与约束

### 相关模块与数据流

- **数据库迁移与逆迁移测试链（`src/db.js`、`test/helpers/undo-migrations.js`）**：当前 `MIGRATIONS` 已顺序追加至 v30（`topics.draft_discarded_at`），启动时由 `migrate(db)` 按 `meta.schema_version` 单事务推进；当数据库版本高于代码支持版本时拒绝启动。既有迁移回归通过 `test/helpers/undo-migrations.js` 中的链式逆迁移（`undoV17` → … → `undoV30`）从最新库回退构造历史起点并校验升级至最新版本（当前硬编码 `'30'`），追加 v31 须同步新增 `undoV31` 并接入 `undoV30`，同时将既有最新版本断言推进至 `'31'`。
- **报告查询与排序（`src/services/store.js`）**：
  - `REPORT_COLS` 已使用 `r.*` 并联接当前版本与暂存信息，`getReport`、`getReportBySlug`、`getReportByShortCode`、`groupMembers`、`listReports` 与 `listFolded`（同时返回分组 `main` 与 `attached` 成员）均复用 `REPORT_COLS`，新增 `reports.hot` 后无需逐条改造 SELECT 字段清单。
  - `reportOrder(opts)` 的三条排序路径为：`opts.latest` 按 `v.created_at DESC, r.id DESC`；`opts.publicOnly`（前台 `/`）按 `r.pinned DESC, COALESCE(v.doc_date, substr(COALESCE(r.published_at, r.created_at), 1, 10)) DESC, r.created_at DESC, r.id DESC`；默认（后台 `/admin`）按 `r.updated_at DESC, r.id DESC`。
  - **关键排序不变量**：后台 `/admin` 列表严格按 `r.updated_at DESC` 排序。若 `setHot` 顺带写入 `reports.updated_at`，会导致老报告标记热点后跳至后台列表顶部，直接违反“不影响前后台列表排序”的需求。因此 `setHot` **严禁更新 `reports.updated_at`**（也不得更新 `reports.published_at`），热点操作时间由 `audit.at` 记录。
- **下架与可见性路径核查（`src/services/store.js`、`src/app.js`）**：
  - 全仓唯一写入 `status = 'unpublished'` 的位置是 `store.setStatus(id, status, actor)`，被后台 `POST /admin/reports/:id/status` 与 CLI 接口 `POST /api/v1/reports/:slug/status` 共用；在该方法下架分支同步清零 `hot` 可一次覆盖全部下架入口。
  - `store.updateReport(id, patch, actor)` 仅修改 `title`、`summary`、`category`、`tags`、`visibility`、`pinned`、`slug`、`password_hash`、`updated_at`，不会触碰 `hot`，因此公开↔私密切换天然保留 `hot` 状态。
  - `store.deleteReport(id, actor)` 在事务内物理删除 `reports` 行，热点状态随记录一并删除。
- **后台错误回跳陷阱与查询串长度边界（`src/app.js`）**：
  - `app.setErrorHandler` 对后台 `POST` 产生的 `UserError` 重定向时，仅读取 `new URL(req.headers.referer, 'http://x').pathname`，既会丢失查询参数（`status`、`q`、`page`、`pageSize`），也不会读取表单隐藏字段 `returnTo`。
  - 同时，既有 `safeNext`（`src/app.js:141-146`）拒绝长度超过 `512` 的地址，但 `GET /admin` 允许最多 80 字符搜索词（`slice(0, 80)`）；经 `adminReportsUrl` 的 `URLSearchParams` 编码后，每个中文字符占 9 字符，仅 60 个中文字符就达 540 字符、80 个中文字符可达 720 字符（叠加 `status`/`pageSize`/`page` 最长约 775 字符），会触发 `safeNext` 的 512 上限而被静默降级为 `/admin`（`Referer` 回退亦同）。
  - 因此 `POST /admin/reports/:id/hot` 必须在路由 handler 内自行捕获业务 `UserError`，并使用足以容纳合法编码查询串的专用有界列表回跳校验（`pathname + search` 上限 `1024` 字符，保留同源与 `/admin` 路径防护；`/admin/login` 继续维持 `safeNext` 默认 `512` 上限）。
- **Multipart CSRF 边界（`src/app.js`、`src/lib/request-guards.js`）**：
  - 后台共享 `preHandler` 会跳过 `req.isMultipart()` 请求的会话绑定 CSRF 校验（供文件上传路由解析表单后补验）。
  - 与 `POST /admin/reports/:id/purge-cache` 和 `POST /admin/settings/cloudflare` 一致，新增的 `POST /admin/reports/:id/hot` 必须挂载 `{ bodyLimit: 16384, preHandler: rejectMultipart }`，在任何状态读取、写库或审计前直接返回 `415`。
- **缓存、安全头与静态资源约束（`src/app.js`、`docs/security.md`）**：
  - 前台 `/` 响应头走 `onSend` 默认 `Cache-Control: no-cache`，不在 Cloudflare 公开内容页（`/r/` 与 `/briefings/`）缓存规则内；后台 `/admin` 为 `Cache-Control: no-store`。详情页不展示 NEW/HOT，故热点标记不存在公开缓存陈旧问题，无需接入 Cloudflare 缓存刷新。
  - `/static/` 由 `@fastify/static` 提供，`Cache-Control: public, max-age=31536000, immutable`，`.svg` 返回 `Content-Type: image/svg+xml`。
  - CSP 配置为 `img-src 'self' data:`，只允许同源静态图片或 `data:` URI，禁止外链图片与内联脚本。
  - `computeAssetVersion()` 当前仅扫描 `public/css`、`public/js` 与 `public/vendor/mermaid.min.js` 大小，尚未覆盖 `public/img/`；若不纳入 `public/img/`，后续替换图标时浏览器会因一年 `immutable` 缓存持续读取旧图。
  - `src/app.js` 的 `ctx(req, reply)` 已包含 `assetVer`，透传至后台 `dashboardPage` 仅需显式解构传入 `reportBadges`。
- **部署与威胁模型**：
  - 目标为个人单机自托管站点，按“前台只读公开、后台严格受控”设计；热点标记接口严格依赖管理员会话、IP 白名单、同源校验、CSRF、`rejectMultipart`、状态白名单与参数白名单。回跳地址经专用有界列表回跳校验（限定同源与 `/admin` 路径且长度有界）防开放重定向。`NEW` 判定仅依赖服务端既有时间字段与当前服务器时钟，渲染属性均经 `src/lib/html.js` 默认转义。

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 符号 | 对应测试文件 |
|---|---|---|---|
| 已有 | `src/db.js` | `MIGRATIONS`（追加 v31）、`openDb` | 拟新增 `test/report-badges.test.js`、`test/deploy.test.js`、`test/topics.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/discussion-models.test.js`、`test/briefings.test.js` |
| 已有 | `test/helpers/undo-migrations.js` | `undoV30`（接入调用 `undoV31`）、拟新增 `undoV31` | `test/report-badges.test.js`、`test/topics.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/discussion-models.test.js` |
| 已有 | `src/services/store.js` | `createStore`、`REPORT_COLS`、`setStatus`、`updateReport`、拟新增 `setHot` | 拟新增 `test/report-badges.test.js`、`test/cloudflare-cache.test.js` |
| 已有 | `src/app.js` | `computeAssetVersion`（导出并纳入 `img`）、`safeNext`（保持登录默认 512 上限）、拟新增有界列表回跳校验、`GET /admin`、拟新增 `POST /admin/reports/:id/hot` | 拟新增 `test/report-badges.test.js`、`test/app.test.js`、`test/security.test.js` |
| 已有 | `src/lib/request-guards.js` | `rejectMultipart`（复用） | 拟新增 `test/report-badges.test.js` |
| 拟新增 | `src/views/report-badges.js` | `NEW_WINDOW_MS`、`isNewReport`、`isHotReport`、`reportBadges` | 拟新增 `test/report-badges.test.js`、`test/views.test.js` |
| 已有 | `src/views/public.js` | `homePage`、`entryRow`、`attachedBlock`（不改 `reportPage`、`groupPage`、`featureBlock`、`homeMarkdown`、`rssFeed`、`sitemapXml`） | 拟新增 `test/report-badges.test.js`、`test/views.test.js` |
| 已有 | `src/views/admin.js` | `dashboardPage`、`adminReportsUrl`、`AUDIT_LABEL`（不改 `reportAdminPage`） | 拟新增 `test/report-badges.test.js`、`test/views.test.js` |
| 拟新增 | `public/img/report-new.svg`、`public/img/report-hot.svg` | 自包含彩色矢量徽章图片资源 | 拟新增 `test/report-badges.test.js` |
| 已有 | `public/css/site.css`、`public/css/admin.css` | `.report-badges`、`.report-badge`、紧凑态与窄屏换行样式 | `test/views.test.js` |
| 已有（代码阶段同步） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`docs/usage.md`、`docs/deployment.md`（按需含 `docs/development.md`） | 版本号 `v1.78.0`、后台使用与 v31 迁移回滚说明 | `test/version.test.js` |

> 注：无头设计阶段未开放全仓搜索/目录枚举工具，上述 6 个固定断言 `schema_version === '30'` 的测试文件均已逐一读取核实；代码阶段仍须通过全量 `npm test` 与检索 `test/*.test.js` 核对是否存在其他未列出文件中的 `'30'` 断言。

### 4.2 数据模型与迁移契约（v31）

在 `src/db.js` 的 `MIGRATIONS` 数组末尾追加 v31，零表重建、不改写存量行：

```sql
-- v31：报告人工热点标记（默认 0，不回填存量报告，不影响排序）。
-- 回滚须恢复升级前 v30 快照；SQLite ≥ 3.35 维护窗口亦可评估 DROP COLUMN hot。
ALTER TABLE reports ADD COLUMN hot INTEGER NOT NULL DEFAULT 0
  CHECK(hot IN (0, 1));
```

- 存量报告自动取默认值 `0`，不回填。
- `REPORT_COLS` 使用 `r.*`，后台列表、前台列表（平铺、分组主报告与分组附属报告）、详情、API 查询均自动携带 `hot` 字段，无需修改既有 SQL 投影。
- `hot` 与 `status` 的业务一致性（仅已上架报告允许 `hot = 1`）由服务层事务与展示层双重保证；无需新增额外索引（热点不参与排序或筛选）。
- **既有迁移测试逆迁移链与版本断言同步**：
  - 在 `test/helpers/undo-migrations.js` 新增 `export function undoV31(db)` 执行 `ALTER TABLE reports DROP COLUMN hot;`（`hot` 无索引、触发器或外键引用，与既有 `undoV24`/`undoV29` 同构），并在 `undoV30(db)` 首行调用 `undoV31(db)`，使整条 `undoV17` → … → `undoV30` 逆迁移链均先移除 `reports.hot`，避免既有历史迁移用例重开数据库时因重复添加 `hot` 列失败。
  - 新增 v31 迁移回归测试复用 `undoV31(db)` + `db.setMeta('schema_version', '30')` 构造 v30 存量库，验证升级至 v31 后的默认值与约束。
  - 同步既有测试中表示“当前最新 schema 版本”的 `'30'` 断言至 `'31'`，同时完整保留各历史迁移测试的起点版本语义：已核实清单包括 `test/deploy.test.js`（`L239`、`L250`）、`test/topics.test.js`（v30 起点 v29 的 `L1244`/`L1254`、v6 起点 `L1399`、v7 起点 `L1545`）、`test/subscriptions.test.js`（v16 起点 `L654`）、`test/short-links.test.js`（v17 起点 `L146`）、`test/discussion-models.test.js`（v19 起点 `L343`）与 `test/briefings.test.js`（`L77`）。

### 4.3 服务层契约与不变量

1. **新增 `store.setHot(id, hot, actor)`**：
   - 输入校验：`hot` 仅接受布尔值 `true/false` 或数值 `1/0`（路由层先行限制表单字符串 `'1'/'0'`）；非法值抛出 `UserError('无效的热点标记参数', 400)`。
   - 在 `db.tx`（`BEGIN IMMEDIATE`）内按主键读取报告记录：
     - 报告不存在：抛出 `UserError('报告不存在', 404)`。
     - `report.status !== 'published'`（含 `draft`、`unpublished`）：抛出 `UserError('只有已上架的报告才能标记或取消热点', 409)`。
   - 仅当 `Number(report.hot) !== nextHot` 时执行 `UPDATE reports SET hot = :hot WHERE id = :id`，并写入审计 `audit(actor, 'report.hot', report.slug, { hot: Boolean(nextHot) })`。同值重复提交幂等返回当前报告，不写冗余审计。
   - **核心不变量**：
     - 不更新 `reports.updated_at`，确保后台 `/admin` 默认排序（按 `updated_at DESC`）与 API `updatedAt` 不受影响。
     - 不更新 `reports.published_at`，确保 `NEW` 首次上架判定语义不变。
     - 不耦合 `visibility`：已上架的私密报告允许标记与取消热点。
     - 严禁调用 `notifyReportChange` / `onReportMutated`、`reportChanged` / 订阅通知或 `afterPublish`。
2. **修改 `store.setStatus(id, status, actor)`**：
   - 下架时（`status === 'unpublished'`，即 `status !== 'published'`），在同一条 `UPDATE` 中将 `hot = 0`（如 `hot = CASE WHEN :status = 'published' THEN hot ELSE 0 END`），同时保留原有 `published_at = COALESCE(published_at, :pub)` 语义。
   - 重新上架时 `hot` 保持为 `0`，不会意外恢复旧热点标记；`published_at` 继续保持首次上架时间。
   - 覆盖全部下架入口（后台 `POST /admin/reports/:id/status` 与 CLI `POST /api/v1/reports/:slug/status`）。
3. **保持 `store.updateReport` 与 `store.deleteReport`**：
   - `updateReport` 不触碰 `hot`，公开↔私密切换及置顶/元信息修改均保留既有热点标记。
   - `deleteReport` 删除报告记录时自然清理 `hot`。

### 4.4 后台路由与回跳契约

在 `src/app.js` 后台鉴权子插件内新增 `POST /admin/reports/:id/hot`，配置 `{ bodyLimit: 16384, preHandler: rejectMultipart }`：

- **鉴权与防伪**：继承后台 `preHandler`（未登录 `401`、来源白名单 `404`、非同源 `403`、CSRF 无效 `403`），路由级 `rejectMultipart` 在写操作前拦截 multipart 请求返回 `415`。
- **回跳地址解析（有界校验、防开放重定向且完整保留长中文搜索状态）**：
  - **上限依据与边界隔离**：保持 `safeNext(next)` 默认 `512` 字符上限不变（不影响 `/admin/login` 既有安全行为）。针对本路由引入专用有界列表回跳校验，将规范化后的 `pathname + search` 上限定为 **`1024` 字符**（`GET /admin` 允许 `q` 最长 80 字符；80 个 3 字节中文字符经 `URLSearchParams` 百分号编码后至多 `80 × 9 = 720` 字符，叠加 `/admin?status=unpublished&q=&pageSize=100&page=...` 总长约 775 字符，`< 1024` 且留有余量，同时保证重定向响应头有界），原始 `Referer` 预检上限定为 **`2048` 字符**。
  - **`returnTo` 校验路径**：
    - 仅当 `b.returnTo` 为 `undefined`/`null` 或空白字符串时视为缺失；若请求体携带非空 `returnTo`（含重复同名字段产生的数组等非字符串篡改值），必须走 `returnTo` 校验并在失败时直接回落 `/admin`，**严禁再回退 `Referer`**。
    - 合法 `returnTo` 须为字符串、长度 `<= 1024`、以 `/admin` 开头、不含反斜杠或 ASCII 控制字符（`/[\\\x00-\x1f]/`），经 `new URL(value, 'http://site.invalid')` 解析后须满足 `u.origin === 'http://site.invalid'` 且 **`u.pathname === '/admin'`**（仅放行报告列表路径及其查询串，拒绝外链、`//evil.com`、`/\evil.com`、`/admin-evil` 及无关后台子路径），返回 `u.pathname + u.search`。
  - **`Referer` 回退路径（仅 `returnTo` 缺失或空白时触发）**：
    - 要求 `req.headers.referer` 为字符串、长度 `<= 2048` 且不含 ASCII 控制字符；经 `new URL(ref, 'http://site.invalid')` 解析。
    - 若为绝对地址（`http:`/`https:`），须校验其 `host` 与 `siteHost(req)` 或 `req.host` 一致（拒绝跨源 `Referer`，保留同源防护）；若为相对路径，须禁止 `//` 前缀与反斜杠。
    - 提取 `u.pathname + u.search` 后复用同一 `<= 1024` 且 `u.pathname === '/admin'` 校验，不合法时回落 `/admin`。
- **参数校验**：仅接受 `b.hot === '1'` 或 `b.hot === '0'`；其他取值（含缺失、数组、非法字符）视为业务错误，写 `error` flash（`无效的热点标记参数`）并 `303` 回跳至已校验的列表地址。
- **正常路径**：调用 `store.setHot(req.params.id, b.hot === '1', actor(req))`，写入 `ok` flash（`已标记热点：${r.title}` 或 `已取消热点：${r.title}`；若幂等未变化可同样提示当前状态或已生效），`303` 重定向回原列表地址。
- **失败路径**：在路由内 `try/catch` 捕获 `UserError`（报告不存在 `404`、未上架/草稿 `409`、非法参数 `400`），写入 `error` flash（`e.message`）并 `303` 重定向回原列表地址，不落入只保留 `pathname` 的全局错误处理器；未预期系统异常继续向上抛出交由全局错误处理记录日志并返回 500。

### 4.5 NEW 判定与共用标识渲染组件

拟新增独立轻量模块 `src/views/report-badges.js`，供前后台列表视图共用，不引入任何额外依赖：

- `NEW_WINDOW_MS = 24 * 60 * 60 * 1000`（86,400,000 ms）。
- `isNewReport(report, nowMs = Date.now())`：
  - 要求 `report && report.status === 'published'`。
  - 要求 `typeof report.published_at === 'string'` 且 `report.published_at.trim() !== ''`。
  - 以 `Date.parse(report.published_at)` 解析毫秒时间戳，仅当结果有限（`Number.isFinite`）且 `0 <= nowMs - pubMs && nowMs - pubMs < NEW_WINDOW_MS` 时返回 `true`。
  - 边界定义：`diff === 0` 为 `true`，`diff === 23:59:59.999` 为 `true`，`diff === 24:00:00.000` 为 `false`，`diff < 0`（未来时间）或空值/非法时间均为 `false` 且不抛错。
- `isHotReport(report)`：
  - 返回 `Boolean(report && report.status === 'published' && Number(report.hot) === 1)`，在展示层做二次兜底，防止异常数据让非已上架报告显示 `HOT`。
- `reportBadges(report, { assetVer = '1', nowMs = Date.now(), compact = false } = {})`：
  - 均不满足时返回 `''`（不输出空容器节点）。
  - 满足任一时输出 `<span class="report-badges${compact ? ' is-compact' : ''}">...</span>`；**固定顺序先 `NEW` 后 `HOT`**：
    - `NEW`：`<img class="report-badge report-badge-new" src="/static/img/report-new.svg?v=${assetVer}" alt="新发布" width="46" height="18" decoding="async">`
    - `HOT`：`<img class="report-badge report-badge-hot" src="/static/img/report-hot.svg?v=${assetVer}" alt="热门报告" width="46" height="18" decoding="async">`
  - 所有插值均由 `src/lib/html.js` 的 `html` 模板标签默认转义；`width`/`height` 与 SVG `viewBox` 保持等比，避免布局抖动。

### 4.6 SVG 图片资源与静态版本哈希

- **两枚独立 SVG 资源**：
  - `public/img/report-new.svg`：青绿/翠绿渐变圆角胶囊徽章 + 左侧星芒或新芽图形 + 右侧矢量路径 `NEW` 字形。
  - `public/img/report-hot.svg`：橙红/赤红渐变圆角胶囊徽章 + 左侧火焰图形 + 右侧矢量路径 `HOT` 字形。
- **兼容性与安全约束**：
  - 外部 `<img>` 引用的 SVG 无法继承页面 CSS 变量和主题切换状态，必须采用完全自包含配色并附带高对比细描边，确保在亮色（`#ffffff`/`#f2f3ef`）与暗色（`#171c1f`/`#101315`）背景上均清晰可辨。
  - 字母采用矢量 `<path>` 绘制而非依赖操作系统字体的 `<text>`，确保跨平台与窄屏缩放清晰一致。
  - 资源内不含 `<script>`、事件属性、`var(` 或外部 URL（仅保留 SVG 标准 XML 命名空间），完全兼容 CSP `img-src 'self' data:`。
- **静态资源版本化（`src/app.js`）**：
  - 导出 `computeAssetVersion(publicDir = PUBLIC_DIR)`，扫描目录由 `['css', 'js']` 扩展为 `['css', 'js', 'img']`。
  - 遍历目录时按文件名排序，仅处理普通文件（`statSync(full).isFile()`），依次将相对路径与文件内容写入 SHA-1 摘要；保留既有 `public/vendor/mermaid.min.js` 文件大小哈希逻辑。
  - 任一 `public/img/*.svg` 内容变更或增删均会改变 `assetVer`，使列表页 `?v=${assetVer}` 自动更新以击穿一年 `immutable` 缓存。

### 4.7 前后台列表集成与排除边界

- **前台列表（`src/views/public.js`）**：
  - `homePage` 将 `assetVer` 透传给 `entryRow` 与 `attachedBlock`。
  - `entryRow` 在 `<h3>` 标题内容右侧调用 `reportBadges(r, { assetVer })`；`attachedBlock` 在附属报告 `.t` 标题文本右侧调用 `reportBadges(m, { assetVer, compact: true })`。
  - 主报告与同组附属报告**严格按自身字段独立判定，互不继承**：主报告满足只显示在主报告上，附属报告只有自身满足时才显示在自己标题旁。
  - `featureBlock`（首页“最近更新的讨论组共识”特色卡片）、`reportPage`（`/r/:slug` 与 `/r/:slug/v/:seq`）、`groupPage`（`/g/:slug`）、`homeMarkdown`、`groupMarkdown`、`rssFeed`、`sitemapXml` 均不接入 `reportBadges`。
- **后台列表（`src/views/admin.js`）**：
  - `dashboardPage` 从参数中显式解构 `assetVer`，在 `.title-cell` 标题链接 `</a>` 右侧调用 `reportBadges(r, { assetVer, compact: true })`。
  - 构造当前列表地址 `const returnTo = adminReportsUrl({ status: filter, q, page: list.page, pageSize });`，仅在 `r.status === 'published'` 时于 `.row-actions` 内追加“标热点 / 取消热点”独立 POST 表单（`action="/admin/reports/${r.id}/hot"`），携带隐藏字段 `hot`（当前为 1 则传 `'0'`，否则传 `'1'`）与 `returnTo`。草稿与已下架报告不输出该按钮。
  - `AUDIT_LABEL` 新增 `'report.hot': '热点标记'`，使 `/admin/audit` 显示中文操作名称。
  - `reportAdminPage`（`/admin/reports/:id`）保持原样，不渲染标识也不增加热点按钮。
- **最小样式（`public/css/site.css`、`public/css/admin.css`）**：
  - `.report-badges` 采用 `inline-flex` 垂直居中对齐、与标题间保留轻量左间距并允许换行；`.report-badge` 默认高度 `18px`、`width: auto`、`flex: none`，紧凑态（分组附属条目与后台表格行）高度 `16px`。
  - 在 360px/375px 等窄屏下标识可随标题文本自然换行，不挤压主标题、不触发横向滚动条。

## 5. 测试与验收

### 5.1 自动化测试矩阵（CI 自动测试项）

建议集中新增 `test/report-badges.test.js`，并按需在 `test/views.test.js`、`test/cloudflare-cache.test.js` 中补强既有断言。以下条目逐条对应 Issue 全部 7 条验收条件：

| # | 对应验收条件 | 验证类型 | 关键测试用例与断言 |
|---|---|---|---|
| 1 | 后台 `/admin` NEW 展示与 24h 边界 | 单元 + 路由 | 固定 `nowMs` 覆盖 `diff = 0`、23:59:59.999、正好 24:00:00.000、24:00:00.001、未来时间、空值/非法时间、草稿/已下架；路由级验证下架后重新上架不刷新 `published_at`、超过 24 小时后不再显示 NEW |
| 2 | 前台 `/` 列表、筛选、不继承与不改排序 | 视图 + 路由 | 覆盖默认分组呈现、平铺呈现、`?cat=`、`?tag=`、`?q=` 搜索列表；同组主报告与附属报告互不继承（主有附无、附有主无、双有）；标记热点前后对比 `reports.updated_at` 不变且前台 `/` 与后台 `/admin` 列表条目顺序完全一致 |
| 3 | 后台 HOT 操作、状态约束、回跳与下架清零 | 服务 + 路由 + 安全 | 仅 `status = 'published'` 显示操作按钮；已上架私密报告可标记且公开↔私密切换保留 `hot`；草稿/已下架无入口且直接 POST 返回 303 + error flash、数据库未改、无新增 `report.hot` 审计；成功与业务失败（草稿/下架/非法 `hot`/不存在）均按 `returnTo` 稳定保留 `status`/`q`/`page`/`pageSize`，**重点覆盖 60–80 字长中文搜索词（编码后 > 512 且 ≤ 1024 字符）结合筛选与分页的成功、失败及 `Referer` 回退场景**；篡改 `returnTo` 为外链、`//evil.com`、`/\evil.com`、控制字符、非 `/admin` 路径、重复字段数组或超长（> 1024）时强制回退 `/admin`（不回退 `Referer`）；跨源 `Referer` 或超长 `Referer`（> 2048）回退 `/admin`；`/admin/login` 的 `safeNext` 默认 512 限制不变；后台与 CLI `/api/v1/reports/:slug/status` 两条下架路径均清零 `hot` 且重上不恢复；未登录 401/302、跨源或无 CSRF 403、multipart 415、非法 `hot` 参数拦截；审计表写入 `report.hot` 且 `/admin/audit` 显示“热点标记”；同值重复提交幂等不写冗余审计 |
| 4 | 排除位置不展示 NEW/HOT | 视图 + 路由 | 请求或渲染 `/r/:slug`、`/r/:slug/v/:seq`（公开与管理员视图）、`/admin/reports/:id`、首页特色卡片 `.feature`、`/g/:slug`、`/feed.xml`、`/sitemap.xml`、首页 `Accept: text/markdown`，断言不含 `report-new.svg`、`report-hot.svg` 或 `report-badges` |
| 5 | SVG 资源、并列顺序与资产版本哈希 | 资源 + 视图 + 单元 | 请求 `/static/img/report-new.svg` 与 `report-hot.svg` 返回 `200`、`image/svg+xml`、`immutable` 缓存头；内容不含 `<script>`、`var(` 或外链 URL；输出为 `<img>` 标签含 `alt="新发布"`/`alt="热门报告"`、明确宽高、`?v=${assetVer}` 且非纯文字/emoji；双标识同时满足时断言 `report-new.svg` 位置严格先于 `report-hot.svg`；临时目录调用 `computeAssetVersion()` 验证修改 `img/` 文件内容后哈希变化 |
| 6 | 零缓存刷新、零订阅邮件与即时生效 | 集成 | 注入 mock `cloudflareFetch` 与活跃订阅者，标记/取消热点并 `await app.cloudflareCache.drain()` 后断言 0 次 Cloudflare purge 请求、0 条 `cloudflare.purge.auto` 审计、0 条新增 `mail_outbox` 记录；紧接的 `GET /` 与 `GET /admin` 立即反映最新标识 |
| 7 | 数据库迁移 v31 与既有迁移链兼容性 | 迁移 | 复用 `test/helpers/undo-migrations.js` 新增的 `undoV31(db)` + `schema_version = '30'` 构造 v30 存量数据库（含存量已上架/草稿/下架报告），经 `openDb` 升级至 v31 后断言 `meta.schema_version === '31'`、存量报告 `hot === 0`、写入 `hot = 2` 触发 CHECK 约束错误；验证 `undoV30` 调用 `undoV31` 后，既有 `test/topics.test.js`（v6/v7/v29 起点）、`test/subscriptions.test.js`（v16 起点）、`test/short-links.test.js`（v17 起点）、`test/discussion-models.test.js`（v19 起点）与 `test/deploy.test.js`、`test/briefings.test.js` 等全部最新版本断言同步至 `'31'` 且全量通过 |

CI 全量验证命令（由代码阶段 CI 流水线执行）：`npm test`、`npm run check:sensitive`、`npm run check:pre-merge`。

### 5.2 部署前人工核验项

无（与 Issue「维护者预核验」一致）。

> 如维护者希望在上线前于真实浏览器中抽检亮/暗主题配色、不同 DPI 下的 SVG 锐利度及 375px 手机视口换行观感，可在 Issue「维护者预核验」段自行以 `- [ ]` 复选框登记，完成后改为 `- [x]`；该项不影响本方案的自动化测试与门禁验收。

## 6. 风险与回滚

### 失败模式与缓解

| 风险 / 失败模式 | 缓解措施 |
|---|---|
| 并发下架与标记热点竞争导致已下架报告残留 `hot = 1` | `store.setHot` 与 `store.setStatus` 均在 `db.tx`（`BEGIN IMMEDIATE`）内串行校验并更新；展示层 `isHotReport` 再次要求 `status === 'published'` 双重兜底 |
| 标热点误改 `updated_at` 造成后台列表重排 | `setHot` SQL 仅更新 `hot` 列，配合回归测试锁定 `updated_at` 与列表顺序不变 |
| 失败回跳丢失查询串或长中文搜索词被 512 上限截断 | `POST /admin/reports/:id/hot` 路由内显式捕获 `UserError`，采用 `1024` 字符上限（原始 `Referer` `2048` 字符）且限定同源与 `pathname === '/admin'` 的专用有界列表回跳校验，成功与失败均完整保留筛选、长中文搜索词与分页参数 |
| v31 追加破坏既有历史迁移测试 | 在 `test/helpers/undo-migrations.js` 新增 `undoV31` 并接入 `undoV30` 逆迁移链，同步全仓最新版本断言至 `'31'` 且保留历史起点语义 |
| 图标更新后因一年 `immutable` 缓存导致浏览器显示旧图 | `computeAssetVersion()` 纳入 `public/img/`，所有引用统一附带 `?v=${assetVer}` |
| 外部 `<img>` SVG 在暗色背景融合或跨系统字体偏移 | SVG 使用自包含渐变底色、高对比描边与纯矢量路径字形，不依赖 CSS 变量或系统字体 |
| 表单重复提交或 multipart 绕过 CSRF | 后台现有表单防连点脚本 + 路由级 `rejectMultipart`（415）+ `setHot` 幂等跳过同值写库与审计 |

### 回滚策略

- 本次包含数据库迁移 v31（仅追加单列与 CHECK 约束，不改写存量行）。按仓库规约，生产升级前须留存 **v30 数据库快照**。
- 回滚遵循 `docs/deployment.md#跨数据库迁移版本回滚与备份恢复`：停服 → 恢复升级前 v30 备份并清理 WAL/SHM → 切换镜像标签回旧版本 → 执行 `briefings-recover` → 启动验证。
- 仅当明确不回滚整库、且维护者确认 SQLite 版本满足 ≥ 3.35 时，才可在停服备份后评估 `ALTER TABLE reports DROP COLUMN hot`（但仍须注意 `meta.schema_version` 与旧镜像版本守卫兼容，标准回滚路径始终为备份回退）。

### 需维护者确认的假设与决策点

以下默认假设不阻断方案实施，如有异议可在代码阶段前反馈：

1. `store.setHot` 不更新 `reports.updated_at`，以严格满足后台列表排序不变且不干扰 API `updatedAt` 字段。
2. 审计动作命名为 `report.hot`（详情 `{"hot":true|false}`，中文标签 `热点标记`）；同值重复提交视为幂等操作，不写入冗余审计记录。
3. 后台下架按钮与 CLI `publish.sh unpublish` 均经 `store.setStatus` 自动清零 `hot`，沿用原有 `report.unpublish` 审计格式，不额外追加 `report.hot` 审计。
4. 本次为向下兼容的功能新增，代码阶段版本号按 `x.y.z` 规则升 minor 至 `v1.78.0`。

## 7. 实施顺序

预计总改动约 600–900 行（含 SVG 资源、测试与文档），边界清晰、高度内聚，**单个 Code PR 即可完成交付**。建议按以下 5 个可独立核验的小步顺序提交：

1. **数据迁移、逆迁移测试链与服务层**：`src/db.js` 追加 v31 迁移；`test/helpers/undo-migrations.js` 新增 `undoV31` 并接入 `undoV30`；同步 `test/deploy.test.js`、`test/topics.test.js`、`test/subscriptions.test.js`、`test/short-links.test.js`、`test/discussion-models.test.js`、`test/briefings.test.js`（及代码阶段全量扫描确认的其他测试）中的最新 `schema_version` 断言至 `'31'`；`src/services/store.js` 新增 `setHot` 并在 `setStatus` 下架分支清零 `hot`。
2. **SVG 图标与版本哈希**：新增 `public/img/report-new.svg` 与 `public/img/report-hot.svg`；`src/app.js` 导出 `computeAssetVersion(publicDir)` 并纳入 `public/img/`。
3. **共用组件、视图与样式**：新增 `src/views/report-badges.js`；更新 `src/views/public.js`（`homePage`、`entryRow`、`attachedBlock`）、`src/views/admin.js`（`dashboardPage`、`AUDIT_LABEL`）、`public/css/site.css`、`public/css/admin.css`。
4. **后台路由接入**：`src/app.js` 新增 `POST /admin/reports/:id/hot`（鉴权、CSRF、`rejectMultipart`、`1024`/`2048` 有界列表回跳校验、同源 `Referer` 回退与 `UserError` 路由内回跳）。
5. **回归测试、文档与版本同步**：新增 `test/report-badges.test.js`（含复用 `undoV31` 的 v31 迁移用例与 60–80 字长中文搜索词成功/失败/`Referer` 回跳用例）并补充既有视图/缓存测试；同步 `docs/usage.md`、`docs/deployment.md`（及按需 `docs/development.md`）、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json` 至 `v1.78.0`，运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge`。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- **SVG 视觉细节**：两枚 SVG 的具体画布尺寸/viewBox 比例（如 46×18、48×18 或相近紧凑比例）、渐变色阶、内描边透明度与矢量路径坐标（须满足 16–18px 清晰可辨、亮暗双主题高对比、含图形与艺术字且无 `<text>` 系统字体依赖）。
- **按钮视觉强调**：后台列表“取消热点”按钮是否沿用 `.btn.sm` 或增加轻微配色/边框区分，保持与现有行内操作按钮风格一致。
- **局部辅助函数封装**：`POST /admin/reports/:id/hot` 的有界列表回跳校验是抽为独立 helper（如 `safeAdminListReturnTo` / `resolveAdminListReturnTo`）还是为 `safeNext` 增加默认 `512` 的可选长度参数配合 `pathname === '/admin'` 约束，以及非核心提示文案措辞（须严格满足 §4.4 的 `1024`/`2048` 边界、同源与篡改不回退 `Referer` 契约）。
- **测试文件组织**：回归测试全部集中于 `test/report-badges.test.js`，或将视图/缓存零副作用用例分摊至 `test/views.test.js` 与 `test/cloudflare-cache.test.js`。
