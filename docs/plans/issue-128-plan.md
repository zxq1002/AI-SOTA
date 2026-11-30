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
   - 在 `1024px` 视口下（`.wrap` 内表格容器净宽 958px），同一组样例的「详情」列宽度 `>= 280px`（设计目标 302px），页面主体不溢出，721–1001px 区间仅 `.tbl-wrap` 内部横向滚动。
   - 长「操作人」「对象」在各自列宽内完整换行展示，不撑变形表格、不以 `text-overflow: ellipsis` 或 `overflow: hidden` 截断审计内容。
2. **移动端零回归**：`<= 720px` 仍走现有手机卡片布局，`public/js/admin.js` 注入的 `data-label` 正常显示「时间」「操作人」「操作」「对象」「详情」，无横向溢出。
3. **服务端分页完整可用**：
   - 默认第 1 页、每页 50 条；HTTP 层 `pageSize` 白名单为 `20 / 50 / 100 / 200`，越界/非法/数组/超长输入安全回退默认值 `50`，`page` 仅接受十进制正整数并钳制到 `[1, pages]`，绝不返回 500、绝不无上限查询。
   - 在单次 SQLite 只读快照（`BEGIN DEFERRED`）内执行 `COUNT(*)`、总页数计算、页码钳制与 `ORDER BY id DESC LIMIT :limit OFFSET :offset` 查询；总数、页码、上一页/下一页与页码导航准确（仅 1 页时不渲染无效翻页控件，0 条时渲染空状态「暂无操作记录」且不渲染空表头）。
   - 分页 URL 只保留非默认参数（第 1 页省略 `page`，50 条省略 `pageSize`），切换 `pageSize` 后回到第 1 页，保留 `/admin/audit` 直达可用。
4. **性能与质量门禁全部通过**：
   - 完成基于合成数据的 SQLite 查询计划与延迟实测，以 **p95** 为达标统计量（同时记录中位数与最大值），验证在预期保留量及更高数据量下满足延迟目标；超限时不得默认放行，须按 §5.2 优化复测或由维护者明确接受；
   - 新增 store、路由与视图/样式回归测试，`npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- **审计分页查询（`src/services/store.js`）**：新增审计专用的十进制正整数校验函数 `parseAuditPositiveInt(value, fallback)`，并改造 `listAudit(opts = {})`，在函数内部以 `BEGIN DEFERRED` 包裹固定的 `COUNT(*)` 与 `ORDER BY id DESC LIMIT :limit OFFSET :offset` 两条只读查询，返回 `{ rows, total, page, pageSize, pages }`；不新增通用数据库事务 API。
- **路由层（`src/app.js`）**：更新 `GET /admin/audit` 读取并归一化 `req.query.page` 与 `req.query.pageSize`（白名单 `20/50/100/200`，默认 `50`）；页头使用中性文案，不从保留天数配置推导，避免配置来源不一致导致误报。
- **审计视图与分页（`src/views/admin.js`）**：
  - 新增并导出 `ADMIN_AUDIT_PAGE_SIZES`、`ADMIN_AUDIT_DEFAULT_PAGE_SIZE`、`normalizeAdminAuditPageSize`、`adminAuditUrl`，仅用于操作记录页；复用既有紧凑页码算法 `reportPageNumbers` 与现有 `.admin-pager` 样式类名。
  - 更新 `auditPage`：页头使用中性文案（不展示保留天数或清理状态）；总数为 0 时渲染空状态（不渲染空表头）；表格使用专用类 `.tbl-audit` 与 `<colgroup>`，去除长内容列 `.nowrap` 与 `word-break: break-all`，渲染 `detail` 前先经 `String(detail ?? '')` 归一化以兼容历史 `NULL` 记录，超长详情（`> 300` 字符或含换行）复用 `.evt-fold` 折叠展开。
- **样式层（`public/css/admin.css`）**：新增严格限定在 `.tbl-audit` 作用域内的桌面列宽、换行规则、`.evt-fold > summary` 换行覆盖与 `<= 720px` 移动端重置规则。
- **文档与测试同步（代码 PR 阶段）**：更新 `docs/usage.md` 中的操作记录描述、版本与更新日期，并更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（Patch 升位）及补齐 `test/` 回归测试。

### 2.2 非目标

- **不修改报告列表与公开列表的既有逻辑**：不改动 `src/services/store.js` 中供 `listReports` / `listFolded` 使用的 `pageInteger`，不重构 `src/views/admin.js` 中的 `dashboardPage`、`normalizeAdminReportPageSize` 与 `adminReportsUrl`。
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
| 数据库封装 | `src/db.js` L96–104, L454–526 | `audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT)`，索引 `idx_audit_at ON audit(at)`。`openDb` 启用 `WAL` 与 `busy_timeout = 5000`；`db.tx(fn)` 使用 `BEGIN IMMEDIATE`（会预先获取写锁）。 |
| 运维脚本连接 | `src/tasks.js` L23–69 | `backup`、`reset-password`、`disable-2fa`、`revoke-sessions`、`briefings-recover` 等 CLI 命令会通过独立数据库连接向 `audit` 写入记录，可能与 Web 进程并发。 |
| 审计写入与清理 | `src/services/store.js` L362–377；`src/server.js` L40–41 | `audit(...)` 写入记录；`purgeAudit(days)` 在 `days <= 0` 或假值时跳过清理（不删除任何记录），否则按天数清理。`listAudit(limit = 200)` 当前只做 `ORDER BY id DESC LIMIT :limit`。 |
| 后台路由与配置 | `src/app.js` L155–166, L754–759, L1209 | `buildApp({ config, db })` 支持注入自定义 `config`（默认 `auditRetentionDays: 365`）。`POST /admin/login` 成功登录时会写入一条 `login.ok` 审计记录（L759）。`GET /admin/audit` 当前固定传 `store.listAudit(300)`。 |
| 后台视图与分页样式基准 | `src/views/admin.js` L36–78, L310–323, L899–922 | `reportPageNumbers` 实现紧凑页码序列；`.admin-pager` 样式已在 `public/css/admin.css` L332–366 定义；`AUDIT_LABEL` 最长中文操作标签为 9 个汉字（`刷新模型与账号信息`）。注意 `admin.js` L4 导入了全局 `config`，不能用于替代 `buildApp` 注入的实例配置。 |
| 全局与后台样式 | `public/css/site.css` L53–56, L102, L131；`public/css/admin.css` L45–60, L180–199 | `.wrap` 最大宽度 `1200px`，`>= 720px` 时 `--gutter: 32px`（左右共 64px），`.tbl-wrap` 含 2px 边框：1280px+ 视口表格净宽 **1134px**，1024px 视口表格净宽 **958px**。`.evt-fold` / `.evt-msg` 在 L55–56；`<= 720px` 卡片布局在 L180–199。 |
| 移动端表头注入 | `public/js/admin.js` L17–25 | 遍历所有 `table.tbl`，读取 `thead th` 文本并按列索引写入 `tbody tr > td[data-label]`，不依赖 `<colgroup>` 结构，仅要求 `thead th` 与 `tbody td` 列数一致且无跨列。 |

### 3.2 约束、性能与兼容性边界

1. **查询参数安全**：Fastify 解析重复查询参数会生成数组；攻击者或脚本也可能传入超长字符串、小数（`2.5`）、十六进制（`0x10`）、科学计数法（`1e2`）、带前导零（`050`）、带后缀（`50abc`）、负数或超出安全整数范围的数字。审计页的 `page` 与 `pageSize` 必须禁止 `Number()` 宽松解析，严格限制为规范十进制正整数（以及 HTTP 层的精确白名单）。
2. **快照一致性与分页漂移边界**：
   - `src/tasks.js` 可通过另一条数据库连接并发写入审计记录。若 `COUNT(*)` 与分页 `SELECT` 作为两次独立查询执行，同一响应内的 `total`、`pages` 末页判断与 `rows` 可能来自不同快照。
   - **选定方案**：不新增 `db.readTx` 等通用事务 API，也不复用 `db.tx` 的 `depth` 计数；仅在 `store.listAudit` 内部用 `BEGIN DEFERRED` 包裹固定的 `COUNT(*)` 与分页 `SELECT` 两条只读查询，在单次 SQLite WAL 只读快照中完成计数、`pages` 计算、`page` 钳制与取页。这样既不会像 `db.tx`（`BEGIN IMMEDIATE`）那样预先争抢写锁导致与外部写连接互堵，也把 Issue 可接受的 `OFFSET` 分页漂移严格限定在**不同请求之间**，保证单次响应内部完全自洽。
   - **游标取舍**：需求明确要求显示「第 x / y 页，共 n 条」、直接点击页码跳转且 SQL 使用 `COUNT(*)` + `LIMIT / OFFSET`，因此不采用无法任意跳页的纯 `id` 游标分页。
3. **SQLite `COUNT(*)` 与深分页 `OFFSET` 性能边界**：
   - `audit.id` 为 `INTEGER PRIMARY KEY`，`ORDER BY id DESC LIMIT :limit OFFSET :offset` 按主键 B-tree 倒序扫描，无需文件排序；但 `LIMIT` 只限制返回行数，深分页仍需跳过 `OFFSET` 指定的行（复杂度 `O(offset + limit)`），且 `SELECT COUNT(*) FROM audit` 需统计全表记录数。
   - 不做未经实测的耗时断言；代码阶段验收（见 §5.2）必须使用接近生产配置的文件型 SQLite 数据库生成合成数据，按预期 365 天保留量（如 20,000 条）和更高压测数据量（如 200,000 条）分别记录 `EXPLAIN QUERY PLAN` 与重复测量耗时，明确可接受延迟上限及超限处置方案。
4. **样式隔离与响应式边界**：所有表格布局规则必须挂载在 `.tbl-audit` 下，不得修改 `.tbl` 基类。`<= 720px` 断点内必须显式重置 `.tbl-audit` 的 `min-width` 与 `colgroup` 显示，确保不破坏手机卡片流布局。
5. **只读核查覆盖边界**：本方案基于内置文件工具直接读取核心源码、CSS/JS、文档与 `test/` 核验文件完成。代码阶段启动前，实施者应先全仓检索确认除 `src/app.js` L1209 外是否还有其他文件调用 `store.listAudit`。

---

## 4. 方案设计

### 4.1 Step 1：审计分页只读快照（`src/services/store.js`）

不新增通用数据库事务 API，也不复用 `db.tx` 的 `depth` 计数。快照边界严格限制在 `store.listAudit` 内部的固定只读查询上，结构如下：

```js
db.exec('BEGIN DEFERRED');
try {
  const total = db.get('SELECT COUNT(*) AS n FROM audit').n;
  // 计算 pages / 钳制 page
  const rows = db.all('SELECT * FROM audit ORDER BY id DESC LIMIT :limit OFFSET :offset', params);
  db.exec('COMMIT');
  return { rows, total, page, pageSize, pages };
} catch (e) {
  try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
  throw e;
}
```

- **只读边界**：事务内只执行上述两条固定 `SELECT`，禁止任何写语句、`db.run` 或 `db.tx`。后续若需在审计页增加写操作，必须移到快照之外，不能把 `BEGIN DEFERRED` 当作可读写事务复用。
- **并发保证**：WAL 模式下 `BEGIN DEFERRED` 在开始时只申请读锁，不会阻塞其他写连接（即使另一连接正持有 `BEGIN IMMEDIATE`）；首条 `SELECT COUNT(*)` 执行后固定 WAL 读快照，后续分页 `SELECT` 在同一快照下执行。
- **禁止嵌套与静默复用**：若调用时连接已处于事务中，`BEGIN DEFERRED` 会直接失败，不会被 `depth` 静默吞掉。`listAudit` 只允许在请求处理顶层调用；当前唯一调用点 `GET /admin/audit` 满足该约束。
- **异常可恢复**：任一步骤抛错时执行 `ROLLBACK` 并保留原始异常，回滚失败不覆盖原始异常；测试需验证失败后同一连接仍可正常开启下一次事务和执行 `listAudit`。

### 4.2 Step 2：数据查询层（`src/services/store.js`）

保持现有 `pageInteger`（L45–48）及其调用方 `listReports`、`listFolded` 原样不动。为审计分页新增专用解析与查询契约：

1. **导出常量与十进制正整数解析 `parseAuditPositiveInt(value, fallback)`**：
   - 定义并导出常量：`AUDIT_DEFAULT_PAGE_SIZE = 50`、`AUDIT_MAX_PAGE_SIZE = 200`。
   - 校验规则（`AUDIT_INT_RE = /^[1-9]\d{0,14}$/`，字符串最大允许 15 位数字，远低于 `Number.MAX_SAFE_INTEGER`）：
     ```js
     const AUDIT_INT_MAX_LEN = 32;
     const AUDIT_INT_RE = /^[1-9]\d{0,14}$/;

     export function parseAuditPositiveInt(value, fallback) {
       if (typeof value === 'number') {
         return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
       }
       if (typeof value === 'string') {
         if (value.length > AUDIT_INT_MAX_LEN) return fallback;
         const trimmed = value.trim();
         if (!AUDIT_INT_RE.test(trimmed)) return fallback;
         return Number(trimmed);
       }
       return fallback;
     }
     ```
   - **各类输入行为**：
     - 拒绝 `0`、负数（`-1`、`'-5'`）、小数（`2.5`、`'2.5'`）、十六进制（`'0x10'`）、科学计数法（`'1e2'`、`'1e309'`）、前导零（`'02'`、`'050'`）、前导加号（`'+2'`）、非数字后缀（`'50abc'`）、`NaN`、`Infinity`、数组（`['2', '3']`）、对象、布尔值与空白串，全部返回 `fallback`。
     - **超长输入防护**：`value.length > 32` 时在 `trim()` 与正则之前直接 `O(1)` 返回 `fallback`；超过 15 位数字（如 `'999999999999999999999'`）同样安全回退 `fallback`，避免精度丢失或阻塞。
     - **页码钳制规则**：先确定有效 `pageSize` 与快照总条数 `total`，计算 `pages = Math.max(1, Math.ceil(total / pageSize))`，再计算 `page = Math.min(parseAuditPositiveInt(input.page, 1), pages)`。因此 1–15 位合法正整数越界页码（如 `page=999999`）钳制到末页 `pages`，非法/负数/非十进制/超长输入回退第 `1` 页。

2. **改造 `listAudit(opts = {})`（L375–377）**：
   ```js
   function listAudit(opts = {}) {
     const input = typeof opts === 'number' ? { pageSize: opts } : (opts && typeof opts === 'object' ? opts : {});
     const parsedSize = parseAuditPositiveInt(input.pageSize, AUDIT_DEFAULT_PAGE_SIZE);
     const pageSize = Math.min(parsedSize, AUDIT_MAX_PAGE_SIZE);
     db.exec('BEGIN DEFERRED');
     try {
       const total = db.get('SELECT COUNT(*) AS n FROM audit').n;
       const pages = Math.max(1, Math.ceil(total / pageSize));
       const page = Math.min(parseAuditPositiveInt(input.page, 1), pages);
       const rows = db.all(
         'SELECT * FROM audit ORDER BY id DESC LIMIT :limit OFFSET :offset',
         { limit: pageSize, offset: (page - 1) * pageSize }
       );
       db.exec('COMMIT');
       return { rows, total, page, pageSize, pages };
     } catch (e) {
       try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
       throw e;
     }
   }
   ```
   - **快照只限固定只读查询**：`BEGIN DEFERRED` 只包裹上述两条 `SELECT`，不在其中执行写语句或调用 `db.tx`；连接已处于事务中时 `BEGIN DEFERRED` 直接失败，不做嵌套或静默复用。当前唯一调用点 `GET /admin/audit` 位于请求处理顶层。
   - **异常后连接可复用**：`ROLLBACK` 失败不覆盖原始异常；测试需覆盖“查询抛错后同一连接仍能开启下一次事务并正常执行 `listAudit`”。
   - **Store 层 vs HTTP 层 `pageSize` 契约明确区分**：
     - **Store 层**：接受任意 `1..200` 的正整数 `pageSize`（兼容内部或单测传 `listAudit(10)`、`listAudit({ pageSize: 20 })`），超过 `200` 硬截断至 `200`（如 `listAudit(300)` 或 `listAudit({ pageSize: 999999 })` 返回 200 条）；负数、`0`、小数、十六进制、科学计数法、非标量或超长输入一律回退 `50`（绝不归一化为 `1`）。
     - **HTTP 层**：仅允许 `[20, 50, 100, 200]` 白名单（见 §4.3），不在白名单的值（如 `10`、`30`、`-50`、`999`、数组等）在路由层即回退为 `50`，再传入 `store.listAudit`。

### 4.3 Step 3：路由层（`src/app.js`）

1. **更新 `GET /admin/audit`（L1209）**：
   ```js
   admin.get('/admin/audit', async (req, reply) => {
     const pageSize = adm.normalizeAdminAuditPageSize(req.query.pageSize);
     const list = store.listAudit({ page: req.query.page, pageSize });
     return sendHtml(reply, adm.auditPage({
       list,
       ...ctx(req, reply),
     }));
   });
   ```
2. **契约与失败路径**：
   - `req.query.pageSize` 经 `adm.normalizeAdminAuditPageSize` 严格白名单过滤，任何不在 `[20, 50, 100, 200]` 的值（含数组、`10`、`-50`、`050`、`20.5`、`0x32`、`5e1`、`50abc`、超长串）均回退到 `50`。
   - `req.query.page` 交给 `store.listAudit` 内的 `parseAuditPositiveInt` 与 `Math.min(..., pages)` 归一化并钳制到 `[1, pages]`，不抛 `UserError`、不触发 400/500。
   - 页头使用固定中性文案，不从 `config.auditRetentionDays` 推导保留天数：`src/config.js:73` 遇到非法 `AUDIT_RETENTION_DAYS` 会得到 `NaN`，`buildApp` 在 `src/app.js:157-165` 将其回退为 365，而 `src/server.js:40` 仍把原始 `NaN` 传给 `purgeAudit` 并跳过清理；两处来源可能不一致，展示具体天数会误报。

### 4.4 Step 4：审计视图与分页器（`src/views/admin.js`）

保持 `ADMIN_REPORT_PAGE_SIZES`、`normalizeAdminReportPageSize`、`adminReportsUrl` 和 `dashboardPage` 原样不动。仅在操作记录区块增加/更新以下实现：

1. **审计分页常量、白名单归一化与 URL 构造（仅用于操作记录页）**：
   - 新增并导出：
     - `ADMIN_AUDIT_PAGE_SIZES = [20, 50, 100, 200]`
     - `ADMIN_AUDIT_DEFAULT_PAGE_SIZE = 50`
     - `const ADMIN_AUDIT_PAGE_SIZE_STRINGS = new Set(ADMIN_AUDIT_PAGE_SIZES.map(String));`
     - `normalizeAdminAuditPageSize(v)`：
       - `typeof v === 'number'`：仅 `Number.isInteger(v) && ADMIN_AUDIT_PAGE_SIZES.includes(v)` 返回 `v`，否则返回 `50`。
       - `typeof v === 'string'`：先检查 `v.length <= 32`，再判断 `ADMIN_AUDIT_PAGE_SIZE_STRINGS.has(v.trim())`，命中返回 `Number(v.trim())`，其余（小数、十六进制、科学计数法、前导零 `'050'`、负数、后缀、超长串）一律返回 `50`。
       - 其他类型（数组、对象、null、undefined 等）返回 `50`。
     - `adminAuditUrl({ page, pageSize } = {})`（导出供单元测试）：
       - `const p = new URLSearchParams();`
       - `const size = normalizeAdminAuditPageSize(pageSize);`
       - `if (size !== ADMIN_AUDIT_DEFAULT_PAGE_SIZE) p.set('pageSize', String(size));`
       - `page` 采用与 store 一致的十进制正整数校验（`Number.isSafeInteger(page) && page > 1`，或 `typeof page === 'string' && page.length <= 32 && /^[1-9]\d{0,14}$/.test(page.trim()) && Number(page.trim()) > 1`），仅在严格为 `> 1` 的正整数时写入 `p.set('page', ...)`，禁止宽松 `Number(page)` 接收 `'0x10'`/`'1e2'`。
       - 拼接 `/admin/audit`（无参数时不带 `?`）；切换 `pageSize` 时调用 `adminAuditUrl({ pageSize: n })`（不传 `page`），自动回到第 1 页。

2. **审计分页栏渲染 `auditPager(list)`**：
   - 仅用于 `auditPage`，直接复用现有 `reportPageNumbers(list.page, list.pages)` 紧凑页码算法与现有 `.admin-pager` CSS 类：
     - 仅当 `list.total > 0` 时渲染 `<div class="admin-pager">`：
       - `<div class="page-size" role="group" aria-labelledby="audit-page-size-label">`：列出 `20 / 50 / 100 / 200`，当前 `pageSize` 带 `aria-current="true"` 与 `aria-label="每页 N 条"`。
       - `<span class="pager-meta">第 ${list.page} / ${list.pages} 页，共 ${list.total} 条</span>`。
       - 仅当 `list.pages > 1` 时渲染 `<nav class="pager-nav" aria-label="操作记录分页">`（含 `上一页`、页码、`下一页`）；`list.pages === 1` 时不渲染翻页控件。

3. **更新 `auditPage({ list, rows, ...rest })`（L915–922）**：
   - **签名兼容**：若传入 `list`，使用 `list`；若仅传旧参数 `rows`（如直接单元测试调用），按单页兼容对象 `{ rows, total: rows.length, page: 1, pageSize: ADMIN_AUDIT_DEFAULT_PAGE_SIZE, pages: 1 }` 处理。
   - **页头描述（中性文案，不读取配置）**：固定为「后台和发布接口操作审计记录。」，不再展示保留天数或清理状态，避免与 `purgeAudit` 实际行为不一致。
   - **空状态**：当 `data.total === 0` 或 `data.rows.length === 0` 时，不渲染 `<table class="tbl tbl-audit">` 与空表头，直接渲染：
     ```html
     <div class="panel empty"><strong>暂无操作记录</strong>后台登录、报告变更与规则调整等操作会自动记录在这里。</div>
     ```
   - **表格结构与超长详情处理**：
     - 使用 `<div class="tbl-wrap"><table class="tbl tbl-audit">`，内含 `<colgroup>` 定义 5 列：
       `<col class="col-time"><col class="col-actor"><col class="col-action"><col class="col-target"><col class="col-detail">`
     - `<tbody>` 每行 5 个 `<td>`（与 `<thead>` 5 个 `<th>` 严格一一对应，确保 `public/js/admin.js` 准确写入 `data-label`）：
       - `<td class="audit-time">${dateTime(r.at)}</td>`
       - `<td class="audit-actor">${r.actor}</td>`
       - `<td class="audit-action">${AUDIT_LABEL[r.action] || r.action}</td>`
       - `<td class="audit-target">${r.target}</td>`
       - `<td class="audit-detail">${auditDetail(r.detail)}</td>`
     - `auditDetail(detail)` 辅助函数（兼容 `audit.detail` 为 `NULL` 的历史行并沿用 `html` 默认转义）：
       ```js
       const AUDIT_DETAIL_INLINE_MAX = 300;
       function auditDetail(detail) {
         const text = String(detail ?? '');
         if (!text) return '';
         if (text.length <= AUDIT_DETAIL_INLINE_MAX && !text.includes('\n')) {
           return html`<span class="sub audit-detail-text">${text}</span>`;
         }
         const firstLine = text.split('\n')[0].trim();
         const preview = firstLine.length > AUDIT_DETAIL_INLINE_MAX
           ? `${firstLine.slice(0, AUDIT_DETAIL_INLINE_MAX)}…`
           : firstLine;
         return html`${preview ? html`<span class="sub audit-detail-text">${preview}</span>` : ''}<details class="evt-fold"><summary>展开全文（${text.length} 字）</summary><div class="evt-msg">${text}</div></details>`;
       }
       ```
       - 现有 `audit` 表结构中 `target` 与 `detail` 均允许为 SQL `NULL`（`src/db.js` L101–102）。在访问 `.length` 与 `.includes('\n')` 前必须先执行 `const text = String(detail ?? '');`（与 `src/lib/html.js` 中 `eventMessage` 一致），避免 `NULL`/`undefined` 触发 `TypeError` 导致整页 500；`r.target` 为 `NULL` 时经 `html` 模板 `renderValue` 自动渲染为空串。
       - `preview` 与 `text` 均直接通过 `html` 标签模板插值输出，沿用 `src/lib/html.js` 的默认 HTML 转义（`esc()`），绝不对审计内容调用 `raw()`。
       - 长度 `<= 300` 且不含换行符 `\n` 时内联展示（100 字符 JSON 等常见详情不折叠、不截断）；超过 300 字符或含 `\n` 时渲染首行/前 300 字符预览并附 `<details class="evt-fold">`，保证极长异常记录不撑爆行高且全文可查。

### 4.5 Step 5：限定作用域的样式方案（`public/css/admin.css`）

在 `public/css/admin.css` 末尾追加严格限定在 `.tbl-audit` 的样式规则，不改动任何通用 `.tbl`、`.evt-fold` 或 `.admin-pager` 规则：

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
.tbl-audit .evt-fold { max-width: 100%; min-width: 0; }
.tbl-audit .evt-fold > summary { white-space: normal; overflow-wrap: anywhere; }
.tbl-audit .evt-msg { max-width: 100%; }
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
| `<= 720px`（含 375px / 280px 窄手机） | 全宽卡片 | 100% | 卡片单列全宽 | 走通用 `.tbl` 手机卡片流，`data-label` 正常注入；长详情折叠标题与展开区 `.evt-msg` 均在卡片内换行不溢出 |

要点说明：
- **时间列（152px）**：`YYYY-MM-DD HH:MM` 约 120–126px，加左右 padding 24px 约 150px，单行不折行且无多余留白。
- **操作人列（152px）**：常规 `admin` / `system` 单行显示；40 字符长用户名在 128px 内容区内换行成约 3 行，不再撑宽列。
- **操作列（156px）**：`AUDIT_LABEL` 最长标签「刷新模型与账号信息」（9 汉字约 130px + 24px padding = 154px）仍可单行展示；若出现未映射的超长英文 action 名则安全换行。
- **对象列（196px）**：常规 slug/IP 单行展示，60 字符长路径/slug 在 172px 内容区内换行成约 3 行。
- **详情列（剩余宽度，最小 280px）**：覆盖 `.tbl .sub` 的 `word-break: break-all` 为 `word-break: normal; overflow-wrap: anywhere;`，消除逐字换行与大片空白。同时通过 `.tbl-audit .evt-fold > summary { white-space: normal; overflow-wrap: anywhere; }` 与 `max-width: 100%` 覆盖全局 `.evt-fold > summary` 的 `white-space: nowrap`（`public/css/admin.css` L55），确保手机端左侧预留 `6.2em` 字段名后（如 `280px` 窄视口下详情内容区约 `129px`），带字数的展开标题与展开后的 `.evt-msg` 都能在卡片内部换行并保持在卡片边界内，且不影响议题页等其他 `.evt-fold`。

### 4.6 Step 6：文档与版本同步（代码 PR 阶段）

依据 `scripts/check-pre-merge.mjs` 检查规则，修改 `src/` 代码时必须同步文档与项目版本：
1. `docs/usage.md`（L52）：将「另有最近 300 条操作审计」更新为分页说明（默认每页 50 条，支持 `20 / 50 / 100 / 200` 切换与翻页），并同步更新顶部项目版本号与日期。
2. `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`：按 `x.y.z` Patch 规则升位（`v1.45.4` → `v1.45.5`），`CHANGELOG.md` 注明「执行器 1.12.2 不变，无数据库迁移」。

---

## 5. 测试与验收

### 5.1 自动化回归测试清单

1. **Store 层分页、校验与快照隔离测试（`test/store.test.js`）**：
   - `parseAuditPositiveInt` 与边界验证：
     - 合法十进制正整数（`1`、`2`、`'2'`、`' 50 '`、`'999999'`）精确解析。
     - 非法输入在多页数据（如 120 条、`pageSize=50`、共 3 页）上逐一验证实际落到的页码与返回区间：
       - `page` 为 `0`、`-1`、`'0'`、`'-5'`、`'abc'`、`2.5`、`'2.5'`、`'0x10'`、`'1e2'`、`'1e309'`、`'02'`、`'+2'`、`['2', '3']`、超长字符串 `'9'.repeat(100)`、超安全位数 `'999999999999999999999'` → 全部回退到 **第 1 页**（返回 `id` 120→71）。
       - `page` 为 `'999999'` / `999999` → 钳制到 **第 3 页**（返回 `id` 20→1）。
     - Store 层 `pageSize` 契约验证：
       - `pageSize` 为 `-5`、`'-10'`、`0`、`2.5`、`'2.5'`、`'0x32'`、`'5e1'`、`'50abc'`、`['20']`、`'9'.repeat(100)` → 全部回退 **`50`**（返回 50 条），绝不归一化为 `1`。
       - `pageSize` 为 `10`、`20` → 返回对应条数；`pageSize: 999999` 或旧调用 `listAudit(300)` → 硬上限截断为 **`200`** 条。
   - 多页排序与完备性：预置 120 条记录验证第 1 页（`120→71`）、第 2 页（`70→21`）、第 3 页（`20→1`），跨页合并无重复无遗漏；预置 320 条记录验证可翻到第 7 页读取最早记录（`20→1`）；空表（0 条）返回 `{ rows: [], total: 0, page: 1, pageSize: 50, pages: 1 }`。
   - **单次只读快照、写锁不阻塞与异常恢复测试**（基于临时目录文件库 `openDb(file)` 双连接）：
     - 连接 2 持有 `BEGIN IMMEDIATE` 写事务期间，连接 1 调用 `store.listAudit()`（内部 `BEGIN DEFERRED`）立即成功返回，不触发 `SQLITE_BUSY`；
     - 在连接 1 执行 `listAudit` 的 `COUNT(*)` 之后、`SELECT` 之前，通过包装 `db.get` 触发连接 2 提交一条新 `INSERT INTO audit`；断言连接 1 返回的 `total` 与 `rows` 均属于提交前的同一快照（`total` 不比实际多 1，首行也不包含刚插入的新行）；
     - 临时把连接 1 的 `db.get` 替换为抛错函数，调用 `listAudit` 必须抛错且触发 `ROLLBACK`；恢复 `db.get` 后，同一连接的下一次 `listAudit` 与 `db.tx` 写入必须成功，证明失败事务没有残留；
     - 在 `db.tx` 内调用 `listAudit` 必须直接失败（`BEGIN DEFERRED` 拒绝嵌套），不得静默复用外层事务。
2. **路由与参数归一化测试（`test/app.test.js`）**：
   - **独立测试库与登录后清理夹具**：由于 `POST /admin/login` 会写入一条 `login.ok`（`src/app.js:759`），空表、10 条、120 条、320 条每个场景均使用各自独立的 `makeIsolatedAdmin()` 测试库；登录后仅执行 `iso.db.run('DELETE FROM audit')`（保留 `sessions`），并先断言 `SELECT COUNT(*) AS n FROM audit` 为 `0` 且访问 `/admin/audit` 返回 `200`（未触发 302 跳转登录，验证会话仍有效），再保持空表或插入精确数量样本。
   - 鉴权保持：未登录访问 `GET /admin/audit` 仍 302 跳转 `/admin/login`。
   - 空状态（独立库清理后 0 条）：返回 200，渲染「暂无操作记录」，不渲染 `<thead>` 表头与 `<nav class="pager-nav"`。
   - 只有 1 页时（独立库清理后插入精确 10 条）：渲染 `第 1 / 1 页，共 10 条`，显示每页条数切换，不渲染 `<nav class="pager-nav"`。
   - 120 条样本多页验证（独立库清理后插入精确 120 条）：
     - 默认 `/admin/audit` 返回 50 行，高亮 `每页 50 条`，显示 `第 1 / 3 页，共 120 条`，第 1 页链接省略 `page` 与 `pageSize=50`。
     - `/admin/audit?pageSize=20&page=2` 返回 20 行、`第 2 / 6 页，共 120 条`，上一页为 `/admin/audit?pageSize=20`（省略 `page=1`），下一页为 `/admin/audit?pageSize=20&page=3`；切换 `pageSize` 链接不带 `page`。
     - 各类异常 `page` 在 120 条多页夹具上逐一断言返回 200 与实际落页：
       - `page=0`、`page=-1`、`page=abc`、`page=2.5`、`page=0x10`、`page=1e2`、`page=02`、`page=1&page=2`、`page=${'9'.repeat(100)}`、`page=999999999999999999999` → 均落到 `第 1 / 3 页` 并返回首行最新记录（`id` 120→71）；
       - `page=999999` → 钳制到 `第 3 / 3 页` 并返回末页 20 行（`id` 20→1）。
     - 各类异常 `pageSize` 在 120 条多页夹具上断言返回 200 且回退每页 50 条：`pageSize=999`、`pageSize=50abc`、`pageSize=20.5`、`pageSize=0x32`、`pageSize=5e1`、`pageSize=050`、`pageSize=-50`、`pageSize=100&pageSize=20`、`pageSize=10`、`pageSize=${'5'.repeat(100)}`。
   - 超过 300 条可达性（独立库清理后插入精确 320 条）：请求 `/admin/audit?page=7` 返回最后 20 条最早记录，`第 7 / 7 页，共 320 条`。
   - 页头中性文案回归：分别构造 `auditRetentionDays` 为 `90`、`0.5`、`0`、`-1` 与非法 `NaN` 的 `buildApp` 实例，访问 `/admin/audit`，断言页头始终为「后台和发布接口操作审计记录。」，不出现具体保留天数或「已停用自动清理」，避免配置来源不一致导致误报。
   - 数据库 `NULL` 历史记录兼容回归：在独立分页夹具中通过 SQL 直接插入 `target` 与 `detail` 为 `NULL` 的记录（`INSERT INTO audit(at, actor, action, target, detail) VALUES(..., NULL, NULL)`），访问 `GET /admin/audit` 断言返回 `200`（不返回 500）且对应单元格安全渲染为空。
3. **视图、长文本与样式契约测试（`test/views.test.js`）**：
   - `normalizeAdminAuditPageSize` 与 `adminAuditUrl` 单元测试（覆盖整数、合法字符串、前后空白、非白名单值 `10`、小数、十六进制、科学计数法、前导零、负数、后缀、数组、超长串、空值；验证 `adminAuditUrl` 忽略 `'0x10'`/`'1e2'` 等非十进制 `page`）。
   - `auditPage` 渲染：验证 `<table class="tbl tbl-audit">` 及 `<colgroup>` 5 列，5 个 `<td>` 类名与表头列数严格匹配；无「最近 300 条」残留文案；页头为中性文案；验证 `detail: null`、`detail: undefined`、`target: null` 不抛出异常且安全渲染为空；验证 `detail` 中包含 `<script>` 等特殊字符（内联与折叠两种分支）被 `html` 默认转义；验证报告列表 `dashboardPage` 输出未被回归修改。
   - 长文本渲染：40 字符操作人 + 60 字符对象 + 100 字符详情 JSON 完整输出在 DOM 中（不被截断），超 300 字符详情渲染 `<details class="evt-fold">` 可展开全文。
   - CSS 规则契约检查（读取 `public/css/admin.css`）：验证 `.tbl-audit` 存在 `table-layout: fixed`、前 4 列宽度之和 `<= 656px`、`td.audit-detail` 具备 `min-width: 280px` 与 `overflow-wrap: anywhere`、`.tbl-audit .evt-fold > summary` 显式设置 `white-space: normal` 与 `overflow-wrap: anywhere`、`.tbl-audit .evt-fold` 与 `.tbl-audit .evt-msg` 约束 `max-width: 100%`、未出现 `text-overflow: ellipsis` 截断规则，且 `@media (max-width: 720px)` 内重置 `.tbl-audit` `min-width: 0` 与 `colgroup { display: none; }`；验证通用 `.tbl` 及全局 `.evt-fold > summary` 选择器规则未被改动。

### 5.2 SQLite 性能基准实测与手工浏览器核验

1. **SQLite 合成数据基准实测（代码阶段必跑并记录实测结果）**：
   - **测试方法**：使用临时文件数据库 `openDb(tmpFile)`（启用 WAL 与生产同款 PRAGMA，避免 `:memory:` 失真），生成结构接近生产的合成 `audit` 行（ISO 时间戳、`40` 字符 `actor`、`action`、`60` 字符 `target`、`120` 字符 JSON `detail`）。
   - **数据量档位**：
     1. 预期 365 天保留量：**20,000 条**（按日均 ~55 条后台/接口操作估算）；
     2. 更高压力保留量：**200,000 条**（10 倍冗余）。
   - **采集指标与统计量**（每档先预热 3 次再重复测量 20 次 `store.listAudit({ page, pageSize: 50 })`，记录中位数、p95 与最大值，并记录 `EXPLAIN QUERY PLAN`）：
     - `SELECT COUNT(*) AS n FROM audit` 的查询计划与耗时；
     - 首页（`page = 1`, `OFFSET 0`）查询计划与 `listAudit` 单快照总耗时；
     - 末页（`page = pages`, `OFFSET total - 50`）查询计划与 `listAudit` 单快照总耗时。
   - **可接受延迟门槛（以 p95 为准）**：
     - 20,000 条：单次 `listAudit` 首页 p95 `<= 30 ms`、末页 p95 `<= 50 ms`；
     - 200,000 条：首页 p95 `<= 150 ms`、末页 p95 `<= 300 ms`；
     - 中位数与最大值同时记录用于定位抖动；单次最大值不参与放行判定，但若最大值超过 p95 阈值的 3 倍，需在 PR 中说明原因与复测结果。
   - **超限处理（不得默认放行）**：
     1. 首先在本次范围内优化并复测：确认 `ORDER BY id DESC` 未产生额外排序、COUNT 与分页查询命中预期索引、快照内无重复查询；同步 SQLite 查询是单线程阻塞，需说明对事件循环的影响。
     2. 优化后仍超过 p95 阈值时，代码 PR 必须如实记录两档数据、查询计划与瓶颈分析，并暂停等待维护者书面决定：明确接受当前延迟（记录接受理由与适用数据量），或另开独立 Issue 引入 `id` 范围游标/覆写计数策略。
     3. 不得擅自修改 `audit` 表结构、索引或缩短 `AUDIT_RETENTION_DAYS` 来“通过”基准；保留策略调整留待独立决策。

2. **Issue 验收条件逐条映射与浏览器核验**：

| Issue 验收条件 | 方案对应保证 | 验证方式 |
|---|---|---|
| `>= 1280px` 下 40 字符操作人 + 60 字符对象 + 100 字符 JSON 详情，「详情」`>= 400px`、无横向滚动、不逐字换行 | `.tbl-audit` 固定布局（前 4 列合计 656px，1134px 容器下详情列 478px）+ `word-break: normal; overflow-wrap: anywhere` | 代码阶段启动临时实例用 Headless Chrome 实测 `getBoundingClientRect().width`、`scrollWidth <= clientWidth` 及行高 |
| `1024px` 下同样例「详情」`>= 280px`、主体不溢出 | 958px 容器下详情列 302px；`min-width: 936px` 保障窄桌面仅 `.tbl-wrap` 滚动 | Headless Chrome 在 `1024×768` 及 `800×768` 视口实测 |
| 长「操作人」「对象」换行不无限撑宽、不 CSS 截断 | `table-layout: fixed` + `overflow-wrap: anywhere`，无 `ellipsis`/`overflow: hidden` | 自动化视图测试 + 浏览器实测 |
| `<= 720px` 手机卡片布局与 `data-label` 正常，窄屏长详情不溢出卡片 | `@media (max-width: 720px)` 重置 `.tbl-audit`，`thead`/`tbody` 5 列结构不变；`.tbl-audit .evt-fold > summary` 覆盖 `nowrap` 允许换行，`.evt-fold`/`.evt-msg` 限 `max-width: 100%` | Headless Chrome 在 `375×812` 与 `280×653` 视口实测 `::before` `data-label` 及超 300 字长详情收起/展开两种状态均保持在 `.tbl tr` 卡片边界内且无横向溢出 |
| 常规数据详情列无大片空白或异常折行 | 前 4 列按实测内容贴合定宽（152/152/156/196px），详情列 478px | 浏览器对比常规数据渲染 |
| 分页全部 8 项验收点 | `store.listAudit` 内的 `BEGIN DEFERRED` 快照（`COUNT(*)` + `LIMIT/OFFSET`）+ `parseAuditPositiveInt` + `normalizeAdminAuditPageSize` + `adminAuditUrl` + 空状态 | `test/store.test.js`、`test/app.test.js`、`test/views.test.js` |
| 质量门禁 | `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` | CI 自动门禁与本地命令执行 |

---

## 6. 风险与回滚

### 6.1 风险与缓解

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| 跨请求期间并发写入导致 `OFFSET` 翻页位移 | 用户从第 1 页翻到第 2 页时可能看到第 1 页末条重复出现 | 单次请求内已通过 `listAudit` 内的 `BEGIN DEFERRED` 锁定同一快照，保证同页总数与行完全自洽；跨请求轻微位移在后台审计查阅场景可接受。 |
| 外部进程写锁竞争 | 若采用 `BEGIN IMMEDIATE` 读分页会与 `src/tasks.js` 写锁冲突 | 选用 `BEGIN DEFERRED` 只读事务，不申请写锁；并在 `test/store.test.js` 中显式测试并发写事务下的无阻塞读取。 |
| 移动端 `<= 720px` 样式优先级覆盖失败 | 手机端表格仍保持 `min-width: 936px` 导致页面横向溢出 | 将 `@media (max-width: 720px) { .tbl-audit ... }` 置于 `.tbl-audit` 基础规则之后，并在 CSS 契约测试与 375px 浏览器中双校验。 |
| `public/js/admin.js` 列索引错位 | 手机卡片 `data-label` 错位或缺失 | `<colgroup>` 不影响 `thead th` 与 `tbody tr.children`，保持 5 个 `<th>` 与 5 个 `<td>` 严格一一对应。 |
| 其它后台页面或共用分页函数受影响 | 报告/公开列表行为改变或表格列宽异常 | 不修改 `pageInteger` 与 `dashboardPage`；所有新 CSS 规则均带 `.tbl-audit` 限定符。 |

### 6.2 回滚边界与人工确认点

- **回滚边界**：本改动不涉及数据库 Schema 迁移、不改变既有数据格式与 URL 入口，属于纯应用层 + 样式层改动。上线后如发现异常，仍须按 `docs/deployment.md` 的 `./deploy/deploy.sh rollback` 流程回退到上一个发布版本，不得直接手工替换镜像。
  - `deploy/deploy.sh` 的 `cmd_rollback` 会核对当前数据库版本与回滚目标镜像支持的最高版本，并在远端已安装讨论执行组件时校验 `discuss-releases/<版本>.sha256`；切换后还会执行 `wait_healthy` 健康检查。
  - 仅当版本兼容检查与执行组件核对均通过时，才可认为本次回滚不需要恢复数据库；若脚本因数据库版本不兼容、版本无法确认、组件记录缺失或摘要不一致而拒绝回滚，则保持维护状态，按 `docs/deployment.md` 的整包恢复/备份恢复步骤处理，不得绕过门禁。
- **需要维护者/代码阶段确认的假设**：
  1. **超长 `detail` 折叠阈值**：本方案预设 `detail` 超过 300 字符或含换行时折叠展开（100 字符 JSON 全文内联直接展示）；若维护者希望任何长度的 `detail` 都不折叠、全部直接折行显示，可在代码阶段去掉 `auditDetail` 的折叠分支，仅保留 `.audit-detail-text` 包装。
  2. **1024px 下零滚动 vs 固定触发容器滚动**：按当前 `.wrap`（`max-width: 1200px`、`--gutter: 32px`）计算，前 4 列合计 656px 时在 1024px 视口下「详情」列宽 302px（`>= 280px`），表格正好无需滚动；仅在 721–1001px 视口触发 `.tbl-wrap` 内部横向滚动，符合并优于验收条件。
  3. **全仓调用点复核**：代码阶段实施前需执行全仓搜索，确认除 `src/app.js` L1209 外无其他代码或测试直接调用 `store.listAudit` 并假设其返回裸数组。

---

## 7. 实施顺序

代码阶段建议按以下可独立验证的小步顺序推进：

1. **Step 1 — 只读快照与 Store 分页校验**：在 `src/services/store.js` 新增 `parseAuditPositiveInt`，改造 `listAudit` 在函数内用 `BEGIN DEFERRED` 包裹固定的 `COUNT(*)` 与分页 `SELECT`（保持 `pageInteger` 不变，不新增 `src/db.js` 事务 API）；在 `test/store.test.js` 补充十进制正整数校验、多页落页区间、上限截断、快照隔离、异常回滚后可复用及嵌套事务拒绝测试，并执行临时文件库合成数据基准测试。
2. **Step 2 — 审计视图与路由**：在 `src/views/admin.js` 新增 `ADMIN_AUDIT_PAGE_SIZES`、`normalizeAdminAuditPageSize`、`adminAuditUrl` 与 `auditPage` 改造（复用 `reportPageNumbers` 与 `.admin-pager`，页头使用中性文案，不改动 `dashboardPage`），在 `src/app.js` 更新 `GET /admin/audit`；在 `test/app.test.js`（每个场景独立实例登录后仅清理 `audit` 表并校验会话有效）与 `test/views.test.js` 补全路由和视图测试。
3. **Step 3 — 专用样式与响应式适配**：更新 `public/css/admin.css` 添加 `.tbl-audit` 规则（含 `.evt-fold > summary` 换行覆盖）及 `<= 720px` 重置规则，在 `test/views.test.js` 补充 CSS 契约测试，并使用本地临时实例在 1440px / 1280px / 1024px / 375px / 280px 视口实测验证列宽、长详情收起/展开态卡片边界与无溢出。
4. **Step 4 — 文档与版本收口**：更新 `docs/usage.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`，运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过后提交 Code PR。
