# Issue #128 方案设计：后台操作记录页列宽自适应与分页

> 版本 v1.45.4 · 更新日期 2026-11-30 · 状态：待实施

Relates to #128

---

## 1. 问题与目标

### 1.1 现状与痛点

后台「操作记录」页（`GET /admin/audit`）当前存在两类影响可用性的问题：

1. **列宽失控，详情列被严重挤压**：
   - `src/views/admin.js` 的 `auditPage()`（L915–922）渲染的 `<table class="tbl">` 没有任何列宽约束，采用浏览器默认的 `table-layout: auto`。
   - 「时间」「操作人」「操作」三列均使用 `.nowrap`（`white-space: nowrap`），而「详情」列使用 `<span class="sub">`（`public/css/admin.css` L59 定义了 `word-break: break-all`）且没有最小宽度。
   - 认证失败日志会将用户输入的用户名（最长 40 字符，`src/app.js` L754）写入 `actor`；备份等日志会将完整文件路径或长 slug 写入 `target`（如 `src/app.js` L1250 的 `backup.create`）。当存在长 `actor` 或长不可断行 `target` 时，这两列将表格撑宽，导致「详情」列被挤压到接近单字符宽度（实测 1440px 视口下塌缩至 132px，1024px 视口下仅 60px、行高拉长到 616px 并产生横向溢出）。
2. **缺少服务端分页，历史记录不可达**：
   - `src/app.js` L1209 路由固定调用 `store.listAudit(300)`，页面副标题写死「最近 300 条后台和发布接口操作」。
   - `src/services/store.js` L375–377 的 `listAudit(limit = 200)` 仅有 `SELECT * FROM audit ORDER BY id DESC LIMIT :limit`，既无总数统计，也无页码与每页条数控制。
   - `config.auditRetentionDays` 默认保留 365 天（`src/config.js` L73、`src/app.js` L157、`src/server.js` L40），一旦审计条数超过 300 条，更早的历史记录在后台完全不可见。

### 1.2 可量化的成功标准

1. **桌面端列宽可控且可读**：
   - 在 `>= 1280px` 视口下（`.wrap` 内表格容器净宽 1134px），用「40 字符操作人 + 60 字符对象 + 100 字符详情 JSON」5 行样例渲染：「详情」列宽度 `>= 400px`（设计目标 478px），页面与 `.tbl-wrap` 均无横向滚动，不出现逐字换行。
   - 在 `1024px` 视口下（`.wrap` 内表格容器净宽 958px），同一组样例的「详情」列宽度 `>= 280px`（设计目标 302px），页面主体不溢出，721–935px 区间仅 `.tbl-wrap` 内部横向滚动。
   - 长「操作人」「对象」在各自列宽内完整换行展示，不撑变形表格、不以 `text-overflow: ellipsis` 或 `overflow: hidden` 截断审计内容。
2. **移动端零回归**：`<= 720px` 仍走现有手机卡片布局，`public/js/admin.js` 注入的 `data-label` 正常显示「时间」「操作人」「操作」「对象」「详情」，无横向溢出。
3. **服务端分页完整可用**：
   - 默认第 1 页、每页 50 条；支持 `page` 与 `pageSize`（白名单 `20 / 50 / 100 / 200`），越界/非法/数组参数安全回退默认值或钳制到有效页，绝不返回 500、绝不无上限查询。
   - 使用 `COUNT(*)` + `LIMIT / OFFSET` 按 `id DESC` 只查询当前页；总数、页码、上一页/下一页与页码导航准确（仅 1 页时不渲染无效翻页控件，0 条时渲染空状态「暂无操作记录」且不渲染空表头）。
   - 分页 URL 省略默认值（第 1 页省略 `page`，50 条省略 `pageSize`），切换 `pageSize` 后回到第 1 页，保留 `/admin/audit` 直达可用。
4. **质量门禁全部通过**：新增 store、路由与视图/样式回归测试，`npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- **数据查询层（`src/services/store.js`）**：改造 `listAudit` 支持基于 `COUNT(*)` 与 `ORDER BY id DESC LIMIT :limit OFFSET :offset` 的服务端分页，返回 `{ rows, total, page, pageSize, pages }`，并加固 `pageInteger` 排除非字符串/非数字输入（如数组）。
- **路由层（`src/app.js`）**：更新 `GET /admin/audit` 读取并归一化 `req.query.page` 与 `req.query.pageSize`（白名单 `20/50/100/200`，默认 `50`），透传分页结果至视图。
- **视图与分页器（`src/views/admin.js`）**：
  - 为操作记录表增加专用类 `.tbl-audit` 与 `<colgroup>`，去除长内容列 `.nowrap` 与 `word-break: break-all`，超长详情（> 300 字符或含换行）支持复用 `.evt-fold` 折叠展开。
  - 新增 `ADMIN_AUDIT_PAGE_SIZES`、`normalizeAdminAuditPageSize`、`adminAuditUrl`，抽取公共 `adminPager` 与报告列表共用分页条 UI；总数为 0 时渲染空状态。
  - 更新页头描述文案（移除「最近 300 条」，体现保留天数 `config.auditRetentionDays`）。
- **样式层（`public/css/admin.css`）**：新增严格限定在 `.tbl-audit` 作用域内的桌面列宽、换行规则与 `<= 720px` 移动端重置规则。
- **文档与测试同步（代码 PR 阶段）**：更新 `docs/usage.md` 中的操作记录描述、版本与更新日期，并更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（Patch 升位）及补齐 `test/` 回归测试。

### 2.2 非目标

- **不修改数据库 Schema 与索引**：不改动 `audit` 表结构、`idx_audit_at` 索引、写入点 `store.audit()` 及 `purgeAudit` 365 天保留策略，无数据库迁移。
- **不改动登录与审计写入逻辑**：保留 `src/app.js` L754 登录失败用户名 40 字符截断等写入规则。
- **不新增筛选、搜索或导出功能**：本期不添加按操作人/操作类型/时间筛选框，保持 `/admin/audit` 纯分页浏览。
- **不重构其他后台表格或引入前端依赖**：不影响报告、议题、简报、脱敏规则、令牌等 `.tbl` 页面，不引入任何新 npm 包或前端脚本。
- **不修改鉴权、CSRF 与安全边界**：不改变 `/admin/audit` 的会话校验、`ADMIN_ALLOWED_IPS`、`Cache-Control: no-store` 与 URL 入口。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

| 模块 | 路径 | 当前状态与关联点 |
|---|---|---|
| 审计表定义 | `src/db.js` L96–104 | `audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT)`，索引 `idx_audit_at ON audit(at)`。`id` 为自增 rowid 主键。 |
| 审计写入与清理 | `src/services/store.js` L362–377；`src/server.js` L40–41 | `audit(actor, action, target, detail)` 写入记录；`purgeAudit(days)` 每日按 `config.auditRetentionDays`（默认 365 天）清理过期行。`listAudit(limit = 200)` 当前只做 `ORDER BY id DESC LIMIT :limit`。 |
| 分页整型辅助 | `src/services/store.js` L45–48 | `pageInteger(value, fallback)` 用于 `listReports` 和 `listFolded`。注意：`Number(['2']) === 2`，若未预先过滤数组类型，单元素数组不会被拒绝（虽然 Fastify 仅在重复参数时生成数组）。 |
| 后台路由 | `src/app.js` L1209 | `admin.get('/admin/audit', ...)` 在受鉴权保护的 `admin` 插件内注册（L764–777），当前固定传 `store.listAudit(300)`。 |
| 后台视图与报告分页基准 | `src/views/admin.js` L36–78、L261–326、L899–922 | 已实现 `ADMIN_REPORT_PAGE_SIZES`、`normalizeAdminReportPageSize`、`adminReportsUrl`、`reportPageNumbers` 及 `.admin-pager` 渲染；`auditPage` 位于 L915–922，其中 `AUDIT_LABEL` 最长中文操作标签为 9 个汉字（`刷新模型与账号信息`）。 |
| 全局与后台样式 | `public/css/site.css` L53–56, L102, L131；`public/css/admin.css` L45–60, L180–199, L332–366 | `.wrap` 最大宽度 `1200px`，`>= 720px` 时 `--gutter: 32px`（左右共 64px），`.tbl-wrap` 含 2px 边框：1280px+ 视口表格净宽 **1134px**，1024px 视口表格净宽 **958px**。`.evt-fold` / `.evt-msg` 折叠样式已在 `admin.css` L55–56 定义；`.admin-pager` 样式已在 L332–366 定义；`<= 720px` 卡片布局在 L180–199。 |
| 移动端表头注入 | `public/js/admin.js` L17–25 | 遍历所有 `table.tbl`，读取 `thead th` 文本并按列索引写入 `tbody tr > td[data-label]`，不依赖 `<colgroup>` 结构，仅要求 `thead th` 与 `tbody td` 列数一致且无跨列。 |

### 3.2 约束、性能与兼容性边界

1. **查询参数安全**：Fastify 解析重复查询参数（如 `?pageSize=100&pageSize=20`、`?page=1&page=2`）会生成数组；攻击者或脚本也可能传入超长字符串、`1.5`、`50abc`、`Infinity`、负数等。`pageSize` 必须严格沿用 `normalizeAdminReportPageSize` 的白名单字符串/整数校验，禁止 `Number()` 直接透传；`page` 必须过滤非字符串/非标量数字并钳制在 `[1, pages]`。
2. **分页漂移取舍（`OFFSET` vs `id` 游标）**：
   - **选定方案**：使用 `COUNT(*)` + `ORDER BY id DESC LIMIT :limit OFFSET :offset`。
   - **取舍理由**：需求明确要求显示「第 x / y 页，共 n 条」、支持直接点击页码跳转且 SQL 使用 `COUNT(*)` + `LIMIT/OFFSET`。游标分页无法直接跳转任意页码或渲染页码条。当新审计记录在翻页期间并发插入时，`OFFSET` 分页可能使相邻两页边界产生轻微位移（重复条目），这在低频后台审计查阅场景完全可接受。
3. **SQLite 性能**：`audit.id` 为 `INTEGER PRIMARY KEY`（聚簇主键），`ORDER BY id DESC LIMIT :limit OFFSET :offset` 按主键 B-tree 倒序扫描，无需文件排序；`COUNT(*)` 在 365 天保留周期的数据量级（数千至数万条）下耗时在毫秒级，且单页最多读取 200 行，不会一次加载全表。
4. **样式隔离与响应式边界**：所有表格布局规则必须挂载在 `.tbl-audit` 下，不得修改 `.tbl` 基类（尤其是 `.tbl .sub` 的通用规则）。`<= 720px` 断点内必须显式重置 `.tbl-audit` 的 `min-width` 与 `colgroup` 显示，确保不破坏手机卡片流布局。
5. **只读核查覆盖边界**：本方案基于内置文件工具直接读取核心源码、CSS/JS、文档与 `test/app.test.js`、`test/store.test.js`、`test/views.test.js`、`test/version.test.js`、`test/check-sensitive.test.js` 完成。代码阶段启动前，实施者应先全仓检索是否还有其他文件调用 `store.listAudit` 或引用 `/admin/audit` 文案。

---

## 4. 方案设计

### 4.1 Step 1：数据查询层（`src/services/store.js`）

1. **加固 `pageInteger(value, fallback)`（L45–48）**：
   - 增加标量类型守卫，拒绝数组、对象、布尔值等非预期输入：
     ```js
     function pageInteger(value, fallback) {
       if (typeof value !== 'number' && typeof value !== 'string') return fallback;
       const n = Number(value);
       return Number.isFinite(n) && n !== 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.trunc(n))) : fallback;
     }
     ```
2. **导出审计分页常量并改造 `listAudit(opts = {})`（L375–377）**：
   - 定义默认与硬上限常量（模块内或导出供测试核对）：`AUDIT_DEFAULT_PAGE_SIZE = 50`，`AUDIT_MAX_PAGE_SIZE = 200`。
   - 入参兼容：支持对象 `{ page, pageSize } = {}`；若调用方传入裸数字（如旧调用 `listAudit(n)`），归一化为 `{ pageSize: n }` 防止破坏兼容性。
   - 查询契约：
     ```js
     function listAudit(opts = {}) {
       const input = typeof opts === 'number' ? { pageSize: opts } : (opts && typeof opts === 'object' ? opts : {});
       const pageSize = Math.min(pageInteger(input.pageSize, AUDIT_DEFAULT_PAGE_SIZE), AUDIT_MAX_PAGE_SIZE);
       const total = db.get('SELECT COUNT(*) AS n FROM audit').n;
       const pages = Math.max(1, Math.ceil(total / pageSize));
       const page = Math.min(pageInteger(input.page, 1), pages);
       const rows = db.all(
         'SELECT * FROM audit ORDER BY id DESC LIMIT :limit OFFSET :offset',
         { limit: pageSize, offset: (page - 1) * pageSize }
       );
       return { rows, total, page, pageSize, pages };
     }
     ```
   - **边界行为**：
     - 表空（`total === 0`）：`pages = 1`，`page = 1`，`rows = []`。
     - `page <= 0` / `'abc'` / `NaN` / `Infinity` / 数组：归一化为 `1`。
     - `page > pages`（如 `999999`）：钳制为 `pages`。
     - `pageSize` 超过 200（如 `99999`）：硬截断至 `200`，绝不无上限查询；`pageSize <= 0` 或非数字回退 `50`。

### 4.2 Step 2：路由层（`src/app.js`）

1. **更新 `GET /admin/audit`（L1209）**：
   ```js
   admin.get('/admin/audit', async (req, reply) => {
     const pageSize = adm.normalizeAdminAuditPageSize(req.query.pageSize);
     const list = store.listAudit({ page: req.query.page, pageSize });
     return sendHtml(reply, adm.auditPage({ list, ...ctx(req, reply) }));
   });
   ```
2. **失败与异常路径**：
   - `req.query.pageSize` 经 `normalizeAdminAuditPageSize` 严格白名单过滤，任何不在 `[20, 50, 100, 200]` 的值（含数组、小数、`50abc`、超长串）均回退到 `50`。
   - `req.query.page` 交给 `store.listAudit` 中的 `pageInteger` 与 `Math.min(..., pages)` 归一化并钳制到 `[1, pages]`，不抛 `UserError`、不触发 400/500，确保恶意/错拼 URL 与书签安全落入有效页。

### 4.3 Step 3：视图与公共分页器（`src/views/admin.js`）

1. **统一分页大小白名单归一化与 URL 构造（L36–62）**：
   - 提取通用辅助函数 `normalizePageSize(v, sizes, sizeStrings, defaultSize)`，避免报告列表与操作记录逻辑重复：
     - 报告列表沿用：`ADMIN_REPORT_PAGE_SIZES = [10, 20, 50, 100]`、`ADMIN_REPORT_DEFAULT_PAGE_SIZE = 20`、`normalizeAdminReportPageSize(v)`（保持原导出签名与行为 100% 不变）。
     - 操作记录新增并导出：
       - `ADMIN_AUDIT_PAGE_SIZES = [20, 50, 100, 200]`
       - `ADMIN_AUDIT_DEFAULT_PAGE_SIZE = 50`
       - `normalizeAdminAuditPageSize(v)`：仅接受白名单整数或 `trim()` 后精确命中 `'20' | '50' | '100' | '200'` 的字符串，其余（含数组、带非数字后缀、小数、前导零 `'050'`、负数、超长串）全部回退 `50`。
   - 新增 `adminAuditUrl({ page, pageSize } = {})`（可导出供单元测试）：
     - 若 `size !== ADMIN_AUDIT_DEFAULT_PAGE_SIZE`，写入 `pageSize`。
     - 若 `Number.isInteger(Number(page)) && Number(page) > 1`（且传入有限正整数 > 1），写入 `page`。
     - 第 1 页且默认 50 条时返回 `/admin/audit`，切换 `pageSize` 时不传 `page` 从而自动回到第 1 页。
2. **抽取共享分页栏组件 `adminPager`**：
   - 将 `dashboardPage`（L310–323）的 `.admin-pager` 渲染提取为公共辅助函数 `adminPager({ list, pageSize, sizes, unit, labelId, navLabel, buildUrl })`，复用现有 `reportPageNumbers(current, total)` 紧凑页码算法（总页数 `<= 7` 全列，否则 `1 … cur-1 cur cur+1 … total`）。
   - `dashboardPage` 调用 `adminPager` 传 `unit: '篇'`、`sizes: ADMIN_REPORT_PAGE_SIZES`，输出 HTML 与既有测试断言完全一致。
   - `auditPage` 调用 `adminPager` 传 `unit: '条'`、`labelId: 'audit-page-size-label'`、`navLabel: '操作记录分页'`、`sizes: ADMIN_AUDIT_PAGE_SIZES`、`buildUrl: (p) => adminAuditUrl(p)`：
     - 显示 `每页 20 50 100 200` 切换栏（当前条数带 `aria-current="true"` 与 `aria-label="每页 N 条"`）。
     - 显示 `第 x / y 页，共 n 条`。
     - 仅当 `list.pages > 1` 时渲染 `<nav class="pager-nav" aria-label="操作记录分页">`（含 `上一页`、页码、`下一页`）；`pages === 1` 时不渲染翻页控件。
3. **重构 `auditPage`（L915–922）**：
   - 签名兼容：`export function auditPage({ list, rows, ...rest })`，若未传 `list` 仅传 `rows` 则构造单页 `list` 兼容对象。
   - 页头描述：`<p>后台和发布接口操作审计记录（保留最近 ${config.auditRetentionDays} 天）。</p>`。
   - 空状态：当 `data.rows.length === 0`（或 `data.total === 0`）时，不渲染 `<table class="tbl tbl-audit">` 与空表头，直接渲染：
     ```html
     <div class="panel empty"><strong>暂无操作记录</strong>后台登录、报告变更与规则调整等操作会自动记录在这里。</div>
     ```
   - 表格结构与超长详情处理：
     - 使用 `<div class="tbl-wrap"><table class="tbl tbl-audit">`，内含 `<colgroup>` 定义 5 列：
       `<col class="col-time"><col class="col-actor"><col class="col-action"><col class="col-target"><col class="col-detail">`
     - `<tbody>` 每行 5 个 `<td>`（与 `<thead>` 一一对应，确保 `admin.js` 准确写入 `data-label`）：
       - `<td class="audit-time">${dateTime(r.at)}</td>`
       - `<td class="audit-actor">${r.actor}</td>`
       - `<td class="audit-action">${AUDIT_LABEL[r.action] || r.action}</td>`
       - `<td class="audit-target">${r.target}</td>`
       - `<td class="audit-detail">${auditDetail(r.detail)}</td>`
     - `auditDetail(detail)` 辅助函数：
       - 空串返回 `''`。
       - 若长度 `<= 300` 且不含换行符 `\n`，直接渲染 `<span class="sub audit-detail-text">${text}</span>`（100 字符 JSON 等常见详情完整内联展示，不折叠、不截断）。
       - 若长度 `> 300` 或包含 `\n`，先提取首行/前 300 字符预览，再附 `<details class="evt-fold"><summary>展开全文（${text.length} 字）</summary><div class="evt-msg">${text}</div></details>`，复用全站既有折叠交互与样式，保证极长异常记录不撑爆行高且全文可查。

### 4.4 Step 4：限定作用域的样式方案（`public/css/admin.css`）

在 `public/css/admin.css` 末尾追加严格限定在 `.tbl-audit` 的样式规则，不改动任何通用 `.tbl` 规则：

```css
/* 操作记录表：固定列分配防止长操作人/长对象挤压详情列，<=720px 回退手机卡片布局 */
.tbl-audit { table-layout: fixed; min-width: 936px; }
.tbl-audit .col-time { width: 152px; }
.tbl-audit .col-actor { width: 152px; }
.tbl-audit .col-action { width: 156px; }
.tbl-audit .col-target { width: 196px; }
.tbl-audit td.audit-time { white-space: nowrap; font-variant-numeric: tabular-nums; }
.tbl-audit td.audit-actor,
.tbl-audit td.audit-action,
.tbl-audit td.audit-target { word-break: normal; overflow-wrap: anywhere; }
.tbl-audit td.audit-detail { min-width: 280px; word-break: normal; overflow-wrap: anywhere; }
.tbl-audit .audit-detail-text { margin-top: 0; word-break: normal; overflow-wrap: anywhere; }
@media (max-width: 720px) {
  .tbl-audit { table-layout: auto; min-width: 0; width: 100%; }
  .tbl-audit colgroup { display: none; }
  .tbl-audit td.audit-time { white-space: normal; }
  .tbl-audit td.audit-detail { min-width: 0; }
}
```

#### 宽度数学验证

前 4 列固定宽度之和为 `152 + 152 + 156 + 196 = 656px`。`.tbl-wrap` 内表格可用净宽为 `min(1200px, 视口) - 64px(左右 gutter) - 2px(边框)`：

| 视口宽度 | `.tbl-wrap` 净宽 | 实际表格宽度 | 「详情」列宽度 | 横向滚动行为 |
|---|---:|---:|---:|---|
| 1440px / 1280px | 1134px | 1134px | **478px**（`>= 400px`） | 页面无滚动，`.tbl-wrap` 无滚动 |
| 1024px | 958px | 958px | **302px**（`>= 280px`） | 页面无滚动，`.tbl-wrap` 无滚动 |
| 800px（721–1001px 平板） | 734px | 936px | **280px**（`>= 280px`） | 页面主体不溢出，仅 `.tbl-wrap` 内部横向滚动 |
| `<= 720px`（手机） | 全宽卡片 | 100% | 卡片单列全宽 | 走通用 `.tbl` 手机卡片流，`data-label` 正常注入，无溢出 |

要点说明：
- **时间列（152px）**：`YYYY-MM-DD HH:MM` 约 120–126px，加左右 padding 24px 约 150px，单行不折行且无多余留白。
- **操作人列（152px）**：常规 `admin` / `system` 单行显示；40 字符长用户名在 128px 内容区内按字符折成约 3 行，不再撑宽列。
- **操作列（156px）**：`AUDIT_LABEL` 最长标签「刷新模型与账号信息」（9 汉字约 130px + 24px padding = 154px）仍可单行展示；若出现未映射的超长英文 action 名则安全换行。
- **对象列（196px）**：常规 slug/IP 单行展示，60 字符长路径/slug 在 172px 内容区内折成约 3 行。
- **详情列（剩余宽度，最小 280px）**：覆盖 `.tbl .sub` 的 `word-break: break-all` 为 `word-break: normal; overflow-wrap: anywhere;`，消除逐字换行与大片空白。

### 4.5 Step 5：文档与版本同步（代码 PR 阶段）

依据 `scripts/check-pre-merge.mjs` 检查规则，修改 `src/` 代码时必须同步文档与项目版本：
1. `docs/usage.md`（L52）：将「另有最近 300 条操作审计」更新为分页说明（默认每页 50 条，支持 `20 / 50 / 100 / 200` 切换与翻页），并同步更新顶部项目版本号与日期。
2. `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`：按 `x.y.z` Patch 规则升位（`v1.45.4` → `v1.45.5`），`CHANGELOG.md` 注明「执行器 1.12.2 不变，无数据库迁移」。

---

## 5. 测试与验收

### 5.1 自动化回归测试清单

1. **Store 层分页与边界测试（`test/store.test.js`）**：
   - 预置 120 条 `audit` 记录：验证默认第 1 页返回 50 条（`id` 120→71）、第 2 页 50 条（70→21）、第 3 页 20 条（20→1），`total === 120`、`pages === 3`，跨页合并后按 `id` 严格倒序、无重复无遗漏。
   - 预置 > 300 条（如 320 条）记录：验证可翻到最后 1 页读取最早的记录（`id` 20→1）。
   - 验证 `pageSize` 上限保护：传入 `pageSize: 999999` 最多返回 200 条。
   - 验证空表（0 条）与非法参数（`0`、`-1`、`'abc'`、`'1.5'`、`'Infinity'`、`'999999'`、`['2', '3']`）均返回有效结构且不抛异常。
2. **路由与参数归一化测试（`test/app.test.js`）**：
   - 鉴权保持：未登录访问 `GET /admin/audit` 仍 302 跳转 `/admin/login`。
   - 空状态：全新实例 0 条审计时渲染「暂无操作记录」，不渲染 `<thead>` 表头与翻页条。
   - 默认分页：插入 120 条（或 > 100 条）数据后，请求 `/admin/audit` 返回 50 行，高亮 `每页 50 条`，显示 `第 1 / 3 页，共 120 条`（或实际总数），第 1 页链接省略 `page` 与 `pageSize=50`。
   - 参数组合与 URL 清洁度：`/admin/audit?pageSize=20&page=2` 返回 20 行、高亮 `每页 20 条` 与 `第 2 页`，上一页链接为 `/admin/audit?pageSize=20`（省略 `page=1`），下一页链接为 `/admin/audit?pageSize=20&page=3`；切换每页条数链接不带 `page`（回到第 1 页）。
   - 只有 1 页时（如 10 条数据或 `pageSize=200` 覆盖 120 条）：不渲染 `<nav class="pager-nav"`，仍显示总数与每页条数切换。
   - 非法/越界/重复参数：`page=0`、`page=-1`、`page=abc`、`page=999999`、`page=1&page=2`、`pageSize=999`、`pageSize=50abc`、`pageSize=20.5`、`pageSize=100&pageSize=20`、`pageSize=10` 全部返回 200，越界 `pageSize` 回退 50，不返回 500。
3. **视图、长文本与样式契约测试（`test/views.test.js`）**：
   - `normalizeAdminAuditPageSize` 单元测试（覆盖整数、合法字符串、前后空白、非白名单值、小数、后缀、数组、空值）。
   - `auditPage` 渲染 `<table class="tbl tbl-audit">` 及 `<colgroup>` 5 列，5 个 `<td>` 类名与表头列数严格匹配；无「最近 300 条」残留文案。
   - 长文本渲染：40 字符操作人 + 60 字符对象 + 100 字符详情 JSON 完整输出在 DOM 中（不被截断），超 300 字符详情渲染 `<details class="evt-fold">` 可展开全文。
   - CSS 规则契约检查（读取 `public/css/admin.css`）：验证 `.tbl-audit` 存在 `table-layout: fixed`、前 4 列宽度之和 `<= 656px`、`td.audit-detail` 具备 `min-width: 280px` 与 `overflow-wrap: anywhere`、未出现 `text-overflow: ellipsis` 截断规则，且 `@media (max-width: 720px)` 内重置 `.tbl-audit` `min-width: 0` 与 `colgroup { display: none; }`；验证通用 `.tbl` 选择器规则未被改动。

### 5.2 验收条件逐条映射与手工浏览器核验

| Issue 验收条件 | 方案对应保证 | 验证方式 |
|---|---|---|
| `>= 1280px` 下 40 字符操作人 + 60 字符对象 + 100 字符 JSON 详情，「详情」`>= 400px`、无横向滚动、不逐字换行 | `.tbl-audit` 固定布局（前 4 列合计 656px，1134px 容器下详情列 478px）+ `word-break: normal; overflow-wrap: anywhere` | 代码阶段启动临时实例用 Headless Chrome 实测 `getBoundingClientRect().width`、`scrollWidth <= clientWidth` 及行高 |
| `1024px` 下同样例「详情」`>= 280px`、主体不溢出 | 958px 容器下详情列 302px；`min-width: 936px` 保障窄桌面仅 `.tbl-wrap` 滚动 | Headless Chrome 在 `1024×768` 及 `800×768` 视口实测 |
| 长「操作人」「对象」换行不无限撑宽、不 CSS 截断 | `table-layout: fixed` + `overflow-wrap: anywhere`，无 `ellipsis`/`overflow: hidden` | 自动化视图测试 + 浏览器实测 |
| `<= 720px` 手机卡片布局与 `data-label` 正常 | `@media (max-width: 720px)` 重置 `.tbl-audit`，`thead`/`tbody` 5 列结构不变 | Headless Chrome 在 `375×812` 实测 `::before` `data-label` |
| 常规数据详情列无大片空白或异常折行 | 前 4 列按实测内容贴合定宽（152/152/156/196px），详情列 478px | 浏览器对比常规数据渲染 |
| 分页全部 8 项验收点 | `store.listAudit`（`COUNT(*)` + `LIMIT/OFFSET`）+ `normalizeAdminAuditPageSize` + `adminAuditUrl` + `adminPager` + 空状态 | `test/store.test.js`、`test/app.test.js`、`test/views.test.js` |
| 质量门禁 | `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` | CI 自动门禁与本地命令执行 |

---

## 6. 风险与回滚

### 6.1 风险与缓解

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| 高并发写入时 `OFFSET` 分页边界位移 | 翻到下一页时可能看到上一页末条重复出现 | 审计场景可接受；排序使用唯一递增 `ORDER BY id DESC` 保证无并发时严格稳定。 |
| 移动端 `<= 720px` 样式优先级覆盖失败 | 手机端表格仍保持 `min-width: 936px` 导致页面横向溢出 | 将 `@media (max-width: 720px) { .tbl-audit ... }` 置于 `.tbl-audit` 基础规则之后，并在 CI CSS 契约测试与 375px 浏览器中双校验。 |
| `public/js/admin.js` 列索引错位 | 手机卡片 `data-label` 错位或缺失 | `<colgroup>` 不影响 `thead th` 与 `tbody tr.children`，保持 5 个 `<th>` 与 5 个 `<td>` 严格一一对应。 |
| 其它后台页面误受样式影响 | 报告/议题/简报等表格列宽异常 | 所有新规则均带 `.tbl-audit` 限定符，不修改 `.tbl` 通用类。 |

### 6.2 回滚边界与人工确认点

- **回滚边界**：本改动不涉及数据库 Schema 迁移、不改变既有数据格式与 URL 入口，属于纯应用层 + 样式层改动。上线后如发现异常，直接回退本次提交对应的容器镜像即可无损回滚，无需任何数据库恢复操作。
- **需要维护者/代码阶段确认的假设**：
  1. **超长 `detail` 折叠阈值**：本方案预设 `detail` 超过 300 字符或含换行时折叠展开（100 字符 JSON 全文内联直接展示）；若维护者希望任何长度的 `detail` 都不折叠、全部直接折行显示，可在代码阶段去掉 `auditDetail` 的折叠分支，仅保留 `.audit-detail-text` 包装。
  2. **1024px 下零滚动 vs 固定触发容器滚动**：按当前 `.wrap`（`max-width: 1200px`、`--gutter: 32px`）计算，前 4 列合计 656px 时在 1024px 视口下「详情」列宽 302px（`>= 280px`），表格正好无需滚动；仅在 721–1001px 视口触发 `.tbl-wrap` 内部横向滚动，符合并优于验收条件。
  3. **全仓调用点复核**：代码阶段实施前需执行全仓搜索，确认除 `src/app.js` L1209 外无其他代码或测试直接调用 `store.listAudit` 并假设其返回裸数组。

---

## 7. 实施顺序

代码阶段建议按以下可独立验证的小步顺序推进：

1. **Step 1 — Store 分页与参数守卫**：修改 `src/services/store.js` 的 `pageInteger` 与 `listAudit`，在 `test/store.test.js` 补充 120 条/320 条分页、排序、上限与非法参数测试。
2. **Step 2 — 视图、分页器与路由**：修改 `src/views/admin.js`（抽取 `normalizePageSize` 与 `adminPager`，新增 `ADMIN_AUDIT_PAGE_SIZES`、`normalizeAdminAuditPageSize`、`adminAuditUrl`，更新 `auditPage`）和 `src/app.js`（`GET /admin/audit`），并在 `test/app.test.js` 与 `test/views.test.js` 补全路由和视图测试。
3. **Step 3 — 专用样式与响应式适配**：更新 `public/css/admin.css` 添加 `.tbl-audit` 规则及 `<= 720px` 重置规则，在 `test/views.test.js` 补充 CSS 契约测试，并使用本地临时实例在 1440px / 1280px / 1024px / 375px 视口实测验证列宽与无溢出。
4. **Step 4 — 文档与版本收口**：更新 `docs/usage.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`，运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过后提交 Code PR。
