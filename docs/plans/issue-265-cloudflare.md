# Issue #265 方案设计：报告与资讯变更主动刷新 Cloudflare 缓存并支持手工刷新

> 版本 v1.71.0 · 更新日期 2026-12-20 · 状态：待实施
> 关联 Issue：Relates to #265

---

## 1. 问题与目标

### 1.1 现状与痛点

站点自 #262 起为匿名公开访问的五条内容路由开启了有界共享缓存（`Cache-Control: public, max-age=300, must-revalidate` 与弱 `ETag`），配合 Cloudflare Cache Rules 在边缘缓存以下公开内容页：

- 公开报告当前页 `/r/:slug`（HTML 与 `Accept: text/markdown` 共用 URL，边缘规则对 `Accept: text/markdown` Bypass）
- 公开报告当前原文 `/r/:slug/raw.md` 及当前版本按序号原文 `/r/:slug/v/:cur_seq/raw.md`
- 公开报告历史版本页 `/r/:slug/v/:seq` 及其原文 `/r/:slug/v/:seq/raw.md`
- 公开科技资讯详情页 `/briefings/:slug`

当前报告发布、新版本上线、暂存版本上线、恢复/删除/隐藏历史版本、改 slug/可见性/元数据、全量脱敏复查应用、单篇隐藏历史规则调整、上下架或删除，以及科技资讯上架、采用修订、恢复版本、更正归属日、下架或删除时，只更新源站 SQLite 数据库，Cloudflare 边缘缓存仍会保留最长 300 秒的旧副本（含 `/raw.md` 与已下架/改私密前的页面）。管理员亦无法在站点后台针对单篇对象即时触发边缘缓存清理，只能手动登录 Cloudflare 控制台操作。

### 1.2 可量化成功标准

1. **协议与封装可靠**：服务端内置 Cloudflare Purge by URL 封装，不新增 npm 依赖；单批最多 30 条 URL 自动去重分批，单批超时 5 秒；仅 Cloudflare 响应 HTTP 2xx 且 JSON `success === true` 判定为成功；Token 与 `Authorization` 绝不出现在页面、审计、错误详情或服务日志中。
2. **变更入口零遗漏与快照并集**：报告全部 11 类写操作（涵盖后台含单篇分组变更、CLI、议题上架、`/mcp/reports`）与科技资讯全部 6 类写操作（涵盖 MCP/HTTP 自动上架与后台操作）均在落库前采集公开 URL 快照，落库后与变更后快照取并集异步刷新；前后均未对外公开的操作 0 次调用 Cloudflare。
3. **非阻断与可观测**：自动刷新在主业务落库后异步触发，Cloudflare 超时、429、5xx、无效 Token 或凭据缺失均不阻断或回滚主流程，且 100% 写入 `audit` 与服务日志；设置页与操作反馈明确区分“已关闭”“未配置”“已清理”“调用失败/超时”。
4. **受控手工兜底**：`/admin/settings` 提供默认开启的全局开关；报告详情页与资讯详情页各提供带 CSRF、同源校验与短冷却限流的 POST 手工刷新按钮，服务端仅按对象 ID 派生规范 URL，支持对刚下架/改私密/删除对象执行兜底清理并同步通过 `flash` 返回明确结果。

---

## 2. 范围与非目标

### 2.1 本次范围

- **配置与部署同步**：在 `src/config.js`、`deploy/deploy.env.example`、`deploy/deploy.sh` 声明并同步 `CLOUDFLARE_ZONE_ID` 与 `CLOUDFLARE_API_TOKEN`（沿用 `PUSHPLUS_TOKEN` 语义：未写保留、显式空值清除、`set_env ... quote` 按字面写入且不回显明文）。
- **Cloudflare Purge 封装**：新增 `src/lib/cloudflare-purge.js`，基于 Node 内置 `fetch`（支持测试注入），按 `trustedSiteOrigin(PUBLIC_URL)` 生成规范绝对 URL，实现去重、≤ 30 条分批、单批 5 秒超时、严格校验 `success === true` 及脱敏截断错误摘要。
- **缓存刷新协调服务**：新增 `src/services/cloudflare-cache.js`，统一管理全局开关（`meta.cloudflare_purge_enabled`，缺省开启）、对象规范 URL 派生、异步自动刷新、同步手工刷新、短冷却限流（复用 `createThrottle`）、审计与结构化日志。
- **服务层统一收口触发**：在 `src/services/store.js` 与 `src/services/briefings.js` 的所有公开内容变更写操作上采集变更前/后公开路径快照，于事务/落库成功后统一回调自动刷新，避免路由层散落漏触发。
- **后台设置与手工刷新入口**：
  - `/admin/settings` 新增「Cloudflare 缓存刷新」分区与 `POST /admin/settings/cloudflare`；
  - 报告详情页与资讯详情页各增加「刷新 Cloudflare 缓存」表单按钮及 `POST /admin/reports/:id/purge-cache`、`POST /admin/briefings/:id/purge-cache`；
  - 操作记录页补充中文动作标签。
- **测试与文档同步**：新增单元与集成测试，更新 `deploy/deploy.sh` 测试、`docs/deployment.md`、`docs/usage.md`、`docs/architecture.md`、`README.md`、`CHANGELOG.md` 与项目版本号（实施阶段升至 `v1.72.0`）。

### 2.2 非目标与范围红线

- 不修改 Cloudflare 控制台 Cache Rules、Always Online 或 SSL/TLS 配置本身。
- 不清理用户浏览器本地缓存（浏览器侧时效仍由 #262 的 `max-age=300, must-revalidate` 与 `ETag` 决定）。
- 不实现全站缓存清理（禁止调用 `{"purge_everything": true}`）；全站级或分组级批量操作（如全局历史词表 `saveHistoryRules`、批量 `autoTagReports`、分类维护，以及分组批量操作 `saveGroup` / `reorderGroup` / `deleteGroup` 与同组其他成员的连带刷新）不触发全站或整组扇出 purge；单篇报告的分组归属/顺序变更（`setReportGroup`）属于单篇元数据变更，纳入自动刷新范围。
- 不允许后台编辑、回显或入库 Token / Zone ID，不允许客户端提交任意待清理 URL，不引入 Zone 自动发现接口。
- 不新增 npm 依赖，不新增数据库表或 schema 迁移（复用现有 `meta` 与 `audit` 表）。
- 不改变报告/资讯正文、访问控制逻辑、`raw.md` 下载内容或既有公开缓存响应头。

---

## 3. 现状与约束

### 3.1 相关模块与当前数据流

- **公开缓存路由**：`src/app.js` 中 `/r/:slug`、`/r/:slug/raw.md`、`/r/:slug/v/:seq`、`/r/:slug/v/:seq/raw.md` 与 `src/routes/briefings.js` 中 `/briefings/:slug` 通过 `src/lib/http-cache.js` 的 `sendPublicCacheable` 输出公共缓存头。特别注意：`src/app.js` 中 `GET /r/:slug/v/:seq/raw.md` 对**当前版本**（`version.id === r.current_version_id`，即便 `public_visible = 0`）同样返回匿名可公开缓存的 `200` 响应，因此当前版本的 `/r/<slug>/v/<cur_seq>/raw.md` 必须纳入公开 URL 快照，避免版本切换、下架或改私密后旧序号 `raw.md` 残留边缘缓存。
- **URL 规范化**：`src/lib/site-url.js` 已提供 `trustedSiteOrigin(publicUrl)` 与 `canonicalUrl(publicUrl, path)`，严格拒绝含路径、查询、片段、凭据或非法协议的 `PUBLIC_URL`。报告与资讯路径中的 `slug` 均经 `encodeURIComponent(slug)` 编码（支持中文 slug）。
- **报告写入口**：所有报告与版本变更最终汇入 `src/services/store.js` 的 11 个写方法：`commitDraft`（被后台审核提交、CLI `POST /api/v1/publish`、`publishInterpretationReport` / `/mcp/reports` 自动发布共用）、`promoteVersion`、`restoreVersion`、`deleteVersion`、`setVersionVisible`、`setReportHistory`、`applyRescan`、`setStatus`（被后台上下架、CLI `POST /api/v1/reports/:slug/status`、`src/routes/topics.js` 已关联议题上架共用）、`deleteReport`、`updateReport`、`setReportGroup`（被后台报告分组设置 `POST /admin/reports/:id/group`、分组加入 `POST /admin/groups/:id/add` 与分组移出 `POST /admin/groups/:id/remove/:rid` 调用，且被 `commitDraft` 内部复用）。
- **资讯写入口**：所有资讯变更均经 `src/services/briefings.js`：`intake`（供 `submit` 的 MCP/HTTP 双通道与 `submitAdmin` 共用，仅 `auto === true` 立即公开）、`adoptCandidate`、`publish`、`unpublish`、`restoreVersion`、`correctDate`、`deleteBriefing`。`edit`、`rejectCandidate`、`reviewVersion`（审核标记不暴露到公开视图）、`releaseSlot` 均不改变公开页。
- **后台鉴权与通用机制**：`src/app.js` 的 `admin` 子插件 `preHandler` 统一校验会话 Cookie、同源 `Origin` 与会话绑定 `_csrf`；但当 `req.isMultipart()` 为真时会跳过 `_csrf` 校验（供文件上传路由解析分片后自行补验，如 `src/routes/briefings.js`），因此本次新增的 3 个纯 URL 编码表单 POST 入口须显式拒绝 `multipart` 请求，避免经 `multipart` 绕过 CSRF。`src/lib/auth.js` 提供 `createThrottle`；`src/views/admin.js` 与 `src/views/briefings.js` 使用 `flash` Cookie 展示操作结果；`src/db.js` 提供 `meta` 键值存储与 `audit` 表；`deploy/docker-compose.yml` 通过 `env_file: .env` 自动向 `app` 容器注入服务器 `.env` 变量，无需修改 compose 模板。

### 3.2 安全边界与部署约束

- **最小权限凭据**：Cloudflare API Token 仅授予目标站点的 `Zone → Cache Purge → Purge` 权限，禁止使用 Global API Key。Token 与 Zone ID 仅经环境变量注入，不入库、不返回浏览器、不进入错误日志或审计详情。
- **防 SSRF 与越权清理**：请求目标固定为 `https://api.cloudflare.com/client/v4/zones/<zoneId>/purge_cache`，`zoneId` 严格校验字符白名单；待清 URL 仅由 `trustedSiteOrigin(config.publicUrl)` 与服务端对象派生的相对路径拼接，绝不采信请求 `Host`、`Referer` 或表单输入 URL。
- **CSP 与表单安全**：后台手工按钮与设置表单均为标准 HTML POST 表单，不引入内联脚本，符合站点 CSP。
- **兼容性**：不涉及数据库迁移（`schema_version` 保持 `29`），镜像升级与回滚完全向后兼容；未配置凭据的既有部署主流程保持正常。

---

## 4. 方案设计

### 4.1 定位清单

| 类型 | 仓库相对路径 | 关键函数 / 路由 / 配置项 | 对应测试文件 |
|---|---|---|---|
| 拟新增 | `src/lib/cloudflare-purge.js` | `configStatus`、`buildCanonicalUrls`、`createCloudflarePurger`、`CLOUDFLARE_PURGE_BATCH_MAX`、`CLOUDFLARE_PURGE_TIMEOUT_MS` | `test/cloudflare-purge.test.js`（拟新增） |
| 拟新增 | `src/services/cloudflare-cache.js` | `createCloudflareCache`、`reportPublicPaths`、`reportManualPaths`、`briefingPublicPaths`、`briefingManualPaths` | `test/cloudflare-cache.test.js`（拟新增） |
| 已有 | `src/config.js` | `config.cloudflare`（`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_TOKEN`） | `test/cloudflare-purge.test.js`（拟新增） |
| 已有 | `src/services/store.js` | `createStore`（新增 `onReportMutated` 回调）、11 个报告/版本写方法（含 `setReportGroup` 与内部 `applyReportGroup`） | `test/cloudflare-cache.test.js`、`test/app.test.js` |
| 已有 | `src/services/briefings.js` | `createBriefingStore`（新增 `onBriefingMutated` 回调）、6 类资讯写方法 | `test/cloudflare-cache.test.js`、`test/briefings.test.js`、`test/briefing-ingest.test.js` |
| 已有 | `src/app.js` | `buildApp`（装配 `cloudflareCache` 与可选测试注入 `cloudflareFetch`）、`POST /admin/settings/cloudflare`、`POST /admin/reports/:id/purge-cache`、`POST /admin/reports/:id/group`、`GET /admin/settings`、`GET /admin/reports/:id` | `test/cloudflare-cache.test.js`、`test/app.test.js`、`test/topics.test.js`、`test/report-mcp.test.js` |
| 已有 | `src/routes/briefings.js` | `createBriefingRoutes`、`POST /admin/briefings/:id/purge-cache`、`GET /admin/briefings/:id` | `test/cloudflare-cache.test.js` |
| 已有 | `src/views/admin.js` | `settingsPage`、`reportAdminPage`、`AUDIT_LABEL` | `test/cloudflare-cache.test.js`、`test/app.test.js` |
| 已有 | `src/views/briefings.js` | `briefingAdminPage` | `test/cloudflare-cache.test.js` |
| 已有 | `deploy/deploy.env.example` | `CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_TOKEN` 注释占位 | `test/deploy.test.js`、`test/check-sensitive.test.js` |
| 已有 | `deploy/deploy.sh` | 配置键白名单、`*_CLEAR` 语义解析、`cmd_deploy` 环境变量同步 | `test/deploy.test.js` |
| 已有 | `docs/deployment.md`、`docs/usage.md`、`docs/architecture.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json` | 部署说明、后台说明、架构说明与版本同步（实施阶段更新） | `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` |

### 4.2 配置与部署同步设计

1. **`src/config.js`**：新增 `cloudflare: { zoneId: (env.CLOUDFLARE_ZONE_ID || '').trim(), apiToken: (env.CLOUDFLARE_API_TOKEN || '').trim() }`。
2. **`deploy/deploy.env.example`**：在 `CLOUDFLARE_PROXY` 附近增加注释占位项 `# CLOUDFLARE_ZONE_ID=` 与 `# CLOUDFLARE_API_TOKEN=`，写明最小权限（`Zone → Cache Purge → Purge`）、按目标站点限定范围及与 `PUSHPLUS_TOKEN` 相同的同步/清空语义。
3. **`deploy/deploy.sh`**：
   - 将 `CLOUDFLARE_ZONE_ID|CLOUDFLARE_API_TOKEN` 加入配置键白名单；
   - 解析 `deploy.env` 时分别跟踪 `CLOUDFLARE_ZONE_ID_CLEAR` 与 `CLOUDFLARE_API_TOKEN_CLEAR`：未出现该键则保持服务器 `.env` 原值；显式写为空值（`CLOUDFLARE_ZONE_ID=` 或 `CLOUDFLARE_API_TOKEN=`）则置 `*_CLEAR=true` 并从服务器 `.env` 删除对应行；
   - 非空值写入前拒绝换行与单引号（`CLOUDFLARE_ZONE_ID` 另拒绝空白与 `/` 等非法字符），通过 `set_env <KEY> "$val" quote` 单引号字面写入，终端只输出 `已同步，不显示`，绝不回显明文。

### 4.3 Cloudflare Purge 客户端封装（`src/lib/cloudflare-purge.js`）

- **配置就绪判定 `configStatus(config)`**：
  - 校验 `zoneId` 非空且仅含安全标识字符（`/^[A-Za-z0-9_-]{1,64}$/`，杜绝路径穿越与非法 URL）；
  - 校验 `apiToken` 非空且不含 `\r`/`\n`；
  - 校验 `origin = trustedSiteOrigin(config.publicUrl)` 非空；
  - 返回 `{ configured, hasZoneId, hasApiToken, hasValidPublicUrl, missing, origin }`（`missing` 仅列环境变量名，绝不含任何凭据值）。
- **规范 URL 构造 `buildCanonicalUrls(publicUrl, paths)`**：
  - `trustedSiteOrigin(publicUrl)` 为空时直接返回 `[]`；
  - 仅接受以单个 `/` 开头（拒绝 `//`、`/\` 与控制字符）的站内相对路径，与 `origin` 拼接并按出现顺序去重。
- **批量清理接口 `createCloudflarePurger(config, fetchImpl = globalThis.fetch, opts)`**：
  - 未就绪时**不发任何网络请求**，返回 `{ ok: false, status: 'unconfigured', missing, requested, purged: 0, batches: 0, error }`；
  - 去重后 URL 为空时返回 `{ ok: true, status: 'noop', requested: 0, purged: 0, batches: 0 }`；
  - 按 `CLOUDFLARE_PURGE_BATCH_MAX = 30` 顺序分批，向 `POST https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache` 发送 `Authorization: Bearer <apiToken>`、`Content-Type: application/json`、`{"files": batch}`，单批统一使用 `AbortSignal.timeout(timeoutMs)`（默认 `5000` ms，覆盖连接与响应体读取）；
  - **严格成功判定**：仅 `res.ok && body && body.success === true` 视为该批成功；任一批失败（HTTP 4xx/5xx、JSON `success !== true`、非 JSON、网络异常或超时）即停止后续批次，避免在 401/403/429 场景持续触发限流，返回结构化结果：

```js
// purgePaths(paths) 返回契约（永不抛出未捕获异常，永不含 Token/Authorization）
{
  ok: boolean,
  status: 'ok' | 'noop' | 'unconfigured' | 'timeout' | 'failed',
  requested: number,   // 去重后的总 URL 数
  purged: number,      // 已确认成功的 URL 数
  batches: number,     // 实际发起的批次数
  httpStatus?: number, // 失败批次 HTTP 状态码
  missing?: string[],  // unconfigured 时的缺失项名称
  error?: string,      // 脱敏并截断（≤240 字符）的错误摘要
}
```

- **脱敏截断不变量**：构建 `error` 时提取 Cloudflare `errors[]` 的 `code`/`message` 或网络异常摘要，强制剔除任何可能回显的 `apiToken` 字面量与 `Bearer ...` 片段、折叠换行并截断至 240 字符以内。

### 4.4 URL 派生与变更前后快照规则（`src/services/cloudflare-cache.js`）

#### 公开路径集合与手工路径集合

| 对象与模式 | 条件 | 派生的站内相对路径（`enc = encodeURIComponent(slug)`） |
|---|---|---|
| 报告自动快照 `reportPublicPaths(db, reportId)` | `status === 'published' && visibility === 'public' && current_version_id != null` | `/r/${enc}`、`/r/${enc}/raw.md`、`/r/${enc}/v/${cur_seq}/raw.md`（若存在当前序号），以及该报告全部 `staged = 0 AND public_visible = 1` 版本的 `/r/${enc}/v/${seq}` 与 `/r/${enc}/v/${seq}/raw.md`；不满足条件时返回 `[]` |
| 报告手工兜底 `reportManualPaths(db, reportId)` | 报告存在即可（允许刚下架、改私密或草稿兜底清理） | `/r/${enc}`、`/r/${enc}/raw.md`、当前版本（若存在）的 `/r/${enc}/v/${cur_seq}/raw.md`，以及全部 `staged = 0 AND public_visible = 1` 版本的 `/r/${enc}/v/${seq}` 与 `/r/${enc}/v/${seq}/raw.md`；永不包含 `staged = 1` 版本 |
| 资讯自动快照 `briefingPublicPaths(db, briefingId)` | `status === 'published' && current_version_id != null` | `/briefings/${enc}`；不满足条件时返回 `[]` |
| 资讯手工兜底 `briefingManualPaths(db, briefingId)` | 简报记录存在即可（允许刚下架或已删除兜底清理，行内保留 `slug`） | `/briefings/${enc}` |

#### 快照并集核心不变量

- 每次可能影响公开内容的写操作，在落库前同步采集 `beforePaths`，在落库后（事务内写入完成后）同步采集 `afterPaths`，对 `union(beforePaths, afterPaths)` 去重。
- **变更前后均为空**（草稿内部编辑、私密报告改元数据/版本、待审候选编辑/拒绝、未上架资讯采用但不上架、删除暂存或未公开历史版本等）→ 集合为空，直接跳过，0 次调用 Cloudflare。
- **涉及旧公开 URL 失效的操作**（改 slug、公开改私密、下架、删除报告/资讯、隐藏或删除公开历史版本、新版本替换导致原 `cur_seq` 的 `raw.md` 不可访问）→ `beforePaths` 完整保留旧 URL，`afterPaths` 保留新 URL，并集同时清理新旧两套受影响 URL。

### 4.5 全部触发入口收口矩阵

在 `src/services/store.js` 的 `createStore` 中接收可选回调 `onReportMutated`，在 `src/services/briefings.js` 的 `createBriefingStore` 中接收可选回调 `onBriefingMutated`（默认缺省为空，不破坏直接实例化存储层的既有单测）。所有回调均在**事务提交成功之后**调用；任何事务回滚或校验失败绝不触发回调。

#### 报告入口（收口于 `src/services/store.js`）

| 入口路径 | 调用的 `store` 方法 | 触发条件与快照说明 |
|---|---|---|
| 后台审核提交 `POST /admin/drafts/:id/commit`、CLI `POST /api/v1/publish`、`/mcp/reports`（`publishInterpretationReport` 自动发布） | `commitDraft` | `commitDraft` 在 `db.tx` 内部改调不触发回调的内部辅助 `applyReportGroup`（返回 `groupChanged`），避免事务提交前提前触发或提交后与 `commitDraft` 重复刷新；事务提交成功后，仅当 `(!res.staged && !res.stagedSkipped) || groupChanged` 时统一触发一次变更前/后快照并集（事务回滚不触发；草稿/私密前后均空跳过；CLI 转 202 待审与 MCP 转 `pending_review` 只调 `createDraft`，不触发） |
| 暂存版本上线 `POST /admin/versions/:id/promote` | `promoteVersion` | 事务内采变更前/后快照，提交后触发并集 |
| 历史版本恢复 `POST /admin/versions/:id/restore` | `restoreVersion` | 事务内采变更前/后快照（覆盖原当前序号 `raw.md` 与新当前页），提交后触发并集 |
| 历史版本删除 `POST /admin/versions/:id/delete` | `deleteVersion` | 仅当被删版本 `!v.staged && v.public_visible === 1` 时采变更前/后快照并集；丢弃暂存或删除未公开历史版本跳过 |
| 历史版本公开可见性 `POST /admin/versions/:id/visibility` | `setVersionVisible` | 仅当 `public_visible` 实际变化时采变更前/后快照并集 |
| 单篇更新历史隐藏规则 `POST /admin/reports/:id/history` | `setReportHistory` | 更新并重渲染后触发变更前/后快照并集 |
| 全量脱敏复查应用 `POST /admin/rescan/:id/apply` | `applyRescan` | 仅当 `masked > 0 || metaChanged` 时触发变更前/后快照并集；无实质变更跳过 |
| 后台上下架 `POST /admin/reports/:id/status`、CLI `POST /api/v1/reports/:slug/status`、议题已关联报告上架 `POST /admin/topics/:id/publish` | `setStatus` | 仅当 `status` 实际变化时采变更前/后快照并集（议题首次上架走创建待审稿，不触发，直到审核提交 `commitDraft`） |
| 删除报告 `POST /admin/reports/:id/delete` | `deleteReport` | 事务前采集 `beforePaths`，提交后以 `afterPaths = []` 触发 |
| 修改报告信息/slug/可见性 `POST /admin/reports/:id` | `updateReport` | 变更前/后快照并集（改 slug 清理新旧两套；公开↔私密清理原/新公开集合；私密内部调整前后均空跳过） |
| 报告分组设置 `POST /admin/reports/:id/group`、分组加入 `POST /admin/groups/:id/add`、分组移出 `POST /admin/groups/:id/remove/:rid` | `setReportGroup` | 独立调用走 `db.tx`（内部共享 `applyReportGroup`）；先校验目标报告与目标分组存在再写入（`/admin/reports/:id/group` 勾选设为主报告时在同一事务内一并处理 `primary`），仅当 `group_id`、`group_order` 或主报告标记实际变化且变更前后存在公开路径时，在事务提交成功后触发该单篇报告的变更前/后快照并集（覆盖当前页、`/raw.md`、当前序号 `raw.md` 与公开历史页）；移出未分组报告、无实际变化、校验失败回滚或非公开（草稿/下架/私密）报告均跳过；不向同组其他成员扇出 purge |

#### 资讯入口（收口于 `src/services/briefings.js`）

| 入口路径 | 调用的 `briefings` 方法 | 触发条件与快照说明 |
|---|---|---|
| MCP `/mcp/briefings` 与 HTTP `/briefings-api/v1/briefings` 自动上架 | `submit` → `intake` | 仅 `auto === true` 落库提交后触发 `/briefings/<slug>`；进入待审、重复提交、墓碑槽或后台补录 `submitAdmin` 均跳过 |
| 采用候选并生效 `POST /admin/briefings/:id/adopt` | `adoptCandidate` | 仅当变更前已上架或本次 `publish === true` 上架时触发；草稿/已下架仅采用不上架跳过 |
| 手动上架 `POST /admin/briefings/:id/publish` | `publish` → `stateChange` | 提交后触发 `/briefings/<slug>` |
| 手动下架 `POST /admin/briefings/:id/unpublish` | `unpublish` → `stateChange` | 变更前已上架时，提交后触发 `/briefings/<slug>` |
| 恢复历史版本 `POST /admin/briefings/:id/versions/:versionId/restore` | `restoreVersion` | 仅当该资讯当前处于 `published` 时触发；草稿/已下架恢复版本跳过 |
| 更正归属日 `POST /admin/briefings/:id/date` | `correctDate` | 仅当该资讯当前处于 `published` 时触发（公开页展示归属日）；未公开状态跳过 |
| 删除资讯 `POST /admin/briefings/:id/delete` | `deleteBriefing` | 变更前已上架时，提交后触发原 `/briefings/<slug>` |
| 不应触发的操作 | `edit`、`rejectCandidate`、`reviewVersion`、`releaseSlot` | 均不改变公开页内容或可见性，一律跳过 |

### 4.6 全局开关、异步自动刷新与手工刷新契约

#### 新增后台 POST 请求类型与 CSRF 防护契约

- 三个新增后台 POST 入口（`POST /admin/settings/cloudflare`、`POST /admin/reports/:id/purge-cache`、`POST /admin/briefings/:id/purge-cache`）均为纯标准 URL 编码表单（`application/x-www-form-urlencoded`），不接受文件上传；
- 因 `src/app.js` 的 `admin` `preHandler` 在 `req.isMultipart()` 为真时跳过令牌检查，三个新增入口均在路由入口（或路由级 `preHandler`）显式拒绝 `req.isMultipart()`，直接返回 HTTP `415`（`text/plain; charset=utf-8`，不走 `UserError` 以免被后台错误处理器转为 303 重定向），在任何设置写入、限流扣减、审计记录或 Cloudflare 调用之前终止；
- 非 `multipart` 请求全部由 `admin` 公共 `preHandler` 统一强制校验管理员会话（401）、同源 `Origin`（403）与会话绑定 `_csrf` / `x-csrf-token`（403）；不扩大修改到其他存量后台路由。

#### 全局开关（`meta.cloudflare_purge_enabled`）

- 读取语义：`db.getMeta('cloudflare_purge_enabled') !== '0'`，无记录时默认开启（`true`）。
- 路由：`POST /admin/settings/cloudflare`（位于 `admin` 子插件内，拒绝 `multipart` 返回 `415`，其余请求由公共 `preHandler` 强制校验管理员会话、同源校验与 CSRF）。
  - 保存 `'1'` 或 `'0'` 到 `meta`；
  - 写入审计 `audit(actor, 'settings.cloudflare', '', { enabled })`；
  - 设置 `flash` 并 303 重定向至 `/admin/settings#cloudflare`。
- 设置页展示（`src/views/admin.js`）：
  - 在 `.settings-toc` 增加「Cloudflare 缓存刷新」锚点；
  - 新增 `#cloudflare` 面板，并排/清晰展示**全局开关状态**（可随时勾选保存，即便凭据暂未配置）与**凭据配置状态**（只读徽章：`已配置` vs `未配置`，缺失时仅列出缺失的环境变量名 `CLOUDFLARE_ZONE_ID` / `CLOUDFLARE_API_TOKEN` / 无效 `PUBLIC_URL`，不提供编辑框且永不输出任何 Token/Zone ID 内容）。

#### 异步自动刷新（`cloudflareCache.purgeAuto`）

1. 检查 `isEnabled()`：关闭时直接返回，不调用 Cloudflare、不刷无意义错误日志。
2. 调度异步任务（`Promise.resolve().then(...)`），主业务 HTTP/CLI/MCP 响应立即返回，不等待外网 I/O；内部维护在途任务集合并提供 `drain()` 供测试精确等待，避免脆弱的 `sleep`。
3. 异步任务内执行 `purger.purgePaths(paths)`：
   - 所有异常内部捕获，绝不产生 unhandled rejection；
   - 无论 `ok`、`unconfigured`、`timeout` 或 `failed`，均写入 `audit`（`action = 'cloudflare.purge.auto'`，`target = 'report:<slug>' | 'briefing:<slug>'`，`detail = { trigger: 'auto', reason, status, urls, purged, batches, missing?, httpStatus?, error? }`）并记录服务日志（成功 `info`，未配置/失败/超时 `warn`）；
   - 审计写入包裹在 `try/catch` 内，防止服务关闭或测试清理 `db.close()` 时抛出次生异常。

#### 手工刷新按钮与路由

- **路由**（均注册在受保护 `admin` 子插件内，显式拒绝 `multipart` 返回 `415`，其余请求由公共 `preHandler` 强制校验登录态、同源 `Origin` 与 `_csrf`；不接受任何客户端 URL 参数）：
  - `POST /admin/reports/:id/purge-cache` → 303 重定向至 `/admin/reports/:id`
  - `POST /admin/briefings/:id/purge-cache` → 303 重定向至 `/admin/briefings/:id`
- **执行顺序与状态区分**：
  1. 按 `:id` 查对象，不存在抛 `UserError(..., 404)`；
  2. 若全局开关关闭 → 不消耗限流额度、不调用 Cloudflare，写审计（`action: 'cloudflare.purge.manual'`，`status: 'disabled'`），`flash`（`warn`）明确提示「Cloudflare 缓存刷新已在系统设置中关闭，未执行刷新」；
  3. 若凭据或 `PUBLIC_URL` 未就绪 → 不消耗限流额度、不调用 Cloudflare，写审计（`status: 'unconfigured'`、`missing`），`flash`（`warn`）明确提示「未配置 Cloudflare 缓存刷新（缺少：…），未执行刷新」；
  4. 复用 `src/lib/auth.js` 的 `createThrottle` 做短冷却限流（按对象键短冷却如每对象 10 秒 1 次，并叠加管理员每分钟上限如 20 次防跨对象刷额度）：命中限流时不调用 Cloudflare，写审计（`status: 'throttled'`），`flash`（`warn`）提示「操作过于频繁，请稍后再试」；
  5. 服务端派生对象规范路径集合，同步 `await purger.purgePaths(paths)`（单批 5 秒超时）；
  6. 写 `audit`（`action: 'cloudflare.purge.manual'`，含管理员、目标对象、URL 数、成功数、批次数与状态/脱敏错误）并记日志；
  7. 按结果设置 `flash`：成功提示 `已刷新 Cloudflare 缓存（共 N 个 URL）`；超时提示 `刷新 Cloudflare 缓存超时（已成功 M/N 个 URL）`；失败提示 `刷新 Cloudflare 缓存失败（已成功 M/N 个 URL）：<脱敏原因>`。
- **页面按钮位置**：
  - 报告详情页 `reportAdminPage` 顶部 `.page-head .actions` 增加 POST 表单按钮「刷新 Cloudflare 缓存」（全局关闭或未配置时在按钮文案或提示中标明状态，且点击后仍由服务端返回对应 `flash`，杜绝静默假装已清理）；
  - 资讯详情页 `briefingAdminPage` 顶部 `.page-head` 操作区增加同样 POST 表单按钮（对已上架、已下架、已删除对象均可用，满足下架后兜底清理需求）；
  - `AUDIT_LABEL` 新增 `settings.cloudflare`、`cloudflare.purge.auto`、`cloudflare.purge.manual` 中文标签。

---

## 5. 测试与验收

### 5.1 CI 自动测试项（验收条件逐条映射）

所有自动化测试通过注入假 `fetchImpl`（经 `buildApp({ ..., cloudflareFetch })` 与 `createCloudflarePurger(cfg, fetchImpl)`）在无外网环境下运行，纳入 `npm test`。

| Issue 验收条件 | 自动化测试文件与用例覆盖点 |
|---|---|
| **Purge 封装与协议契约** | `test/cloudflare-purge.test.js`：验证 `POST .../zones/<zoneId>/purge_cache`、`Authorization: Bearer`、`{"files":[...]}` 请求格式；仅基于 `trustedSiteOrigin(PUBLIC_URL)` 生成绝对 URL（拒绝非法 `PUBLIC_URL`、相对穿越路径、请求 `Host`）；去重与 31/65 条自动按 ≤30 分批；仅 `success === true` 判成功（覆盖 HTTP 200 + `success: false`、非 JSON、401/403/429/500、网络错误、超时中止）；验证异常摘要截断且绝不含 Token 与 `Authorization`；验证多批中途失败即止并如实报告 `purged/requested` |
| **报告全路径与快照并集** | `test/cloudflare-cache.test.js`：通过 `buildApp` 端到端覆盖全部报告入口——后台 `drafts/:id/commit`（新发/更新生效 vs `stage` 暂存不触发；携带 `meta.group` 时提交后仅触发 1 次去重刷新且回滚不触发）、`promote`、`restore`、`versions/:id/delete`（删公开历史触发 vs 删隐藏/暂存不触发）、`versions/:id/visibility`、`reports/:id/history`、`rescan/:id/apply`（有变更触发 vs 无变更不触发）、`reports/:id/status`、`reports/:id/delete`、`reports/:id`（改 slug 清理新旧两套、公开↔私密、改元数据）、单篇分组变更（`POST /admin/reports/:id/group` 加入/改序/设主报告/移出、`POST /admin/groups/:id/add`、`POST /admin/groups/:id/remove/:rid`：公开报告触发当前页、`/raw.md`、当前序号 `raw.md` 及公开历史页；草稿/下架/私密报告跳过；重复移出未分组报告或目标分组不存在回滚跳过）、CLI `/api/v1/publish`（直发触发 vs 202 待审不触发）、CLI `/api/v1/reports/:slug/status`、`POST /admin/topics/:id/publish`（已关联报告上架触发）、`/mcp/reports`（自动上架触发 vs 待审不触发）；验证 `/r/<slug>`、`/r/<slug>/raw.md`、当前序号 `/r/<slug>/v/<cur_seq>/raw.md` 及公开历史 `/r/<slug>/v/<seq>` 与对应 `raw.md` 均完整进入集合（含中文 slug 编码）；验证草稿与私密内部编辑前后均非公开时不触发 |
| **资讯全路径覆盖** | `test/cloudflare-cache.test.js`：覆盖资讯手动 `publish`、MCP `/mcp/briefings` 与 HTTP `/briefings-api/v1/briefings` 自动上架、`adopt`（已上架替换或勾选上架触发 vs 未上架仅采用不触发）、`restoreVersion`（已上架触发 vs 未上架不触发）、`correctDate`（已上架触发 vs 未上架不触发）、`unpublish`、`delete`；验证未公开候选 `edit`/`reject`/待审接收/`reviewVersion` 不触发 |
| **全局开关与状态区分** | `test/cloudflare-cache.test.js`：验证 `meta` 无记录时默认开启；`POST /admin/settings/cloudflare` 校验会话/同源/CSRF、拒绝同源已登录 `multipart/form-data`（缺失或错误 `_csrf` 均返回 `415` 且 `meta.cloudflare_purge_enabled` 不变）、切换开关并写审计；关闭后自动触发 0 次调用 `fetch`、手工按钮不调 `fetch` 且 `flash` 明确提示“已关闭”；凭据或 `PUBLIC_URL` 缺失时设置页显示“未配置”且不含凭据明文，自动与手工操作均明确记录/提示“未配置”且与“调用失败”区分，主业务均正常成功 |
| **手工按钮与非阻断性** | `test/cloudflare-cache.test.js`：验证报告/资讯详情页手工路由校验未登录（401）、跨源 Origin（403）、缺失/错误 CSRF（403）、不存在 ID（404），以及同源已登录 `multipart/form-data` 缺失或错误 `_csrf` 返回 `415`（不扣减限流、不调用 Cloudflare、不写成功审计）；验证忽略客户端传入的任意 URL 字段；验证对刚下架/改私密报告与刚下架/删除资讯可兜底派生规范 URL 清理；验证连续点击触发 `createThrottle` 短冷却限流并返回提示；验证同步返回成功条数/失败/超时 `flash` 并写入 `audit`；验证自动触发在 Cloudflare 挂起超时/429/500/抛出异常时主业务 HTTP/CLI/MCP 立即成功且不回滚、记录 `audit` 与日志且不泄露 Token |
| **部署配置与文档回归** | `test/deploy.test.js`：沿用现有假 `ssh` / 函数抽测模式，验证 `deploy.sh` 解析 `CLOUDFLARE_ZONE_ID` 与 `CLOUDFLARE_API_TOKEN` 的三种语义（未写保留、非空 `set_env ... quote` 且 stdout/stderr 不回显明文、显式空值 `KEY=` 清除服务器 `.env` 对应行）与非法字符拦截；验证 `deploy/deploy.env.example` 仅含占位符；实施阶段运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过 |

### 5.2 部署前人工核验项（无法由 CI 替代）

> 请维护者在完成下方各项实机核验后，于 Issue #265 正文「维护者预核验」及「部署后复核」段将对应 Markdown 复选框由 `- [ ]` 更新为 `- [x]`。

1. **凭据与最小权限准备（部署前 / `deploy/deploy.env` 与 GitHub `DEPLOY_ENV` Secret）**
   - 步骤：在 Cloudflare 控制台为目标站点创建仅具 `Zone → Cache Purge → Purge` 权限的 API Token；写入本机 `deploy/deploy.env` 与 GitHub Secret `DEPLOY_ENV`，确认仓库、Issue、提交记录与日志中均无明文。
   - 预期：最小权限 Token 就绪且未泄露至仓库或公开面。
2. **受控环境故障与未配置演练（部署前 / 本地或预发环境）**
   - 步骤：分别在（a）未配置 `CLOUDFLARE_ZONE_ID`/`CLOUDFLARE_API_TOKEN`、（b）配置无效 Token 的受控环境执行一次报告发布、下架、删除流程，并打开 `/admin/settings` 与 `/admin/audit` 及点击详情页手工刷新按钮。
   - 预期：主业务全部正常完成无回滚；设置页、手工 `flash` 与审计日志清晰区分“未配置”与“调用失败”，日志与页面均无 Token 明文。
3. **线上真实边缘刷新与开关复核（部署后 / 生产环境，不阻断部署）**
   - 步骤：确认服务器 `.env` 已同步两项变量且无明文回显；使一篇测试报告（含公开历史版本与 `/raw.md`）与一篇测试资讯命中 Cloudflare 边缘缓存（`cf-cache-status: HIT`），依次执行更新、下架、删除并检查 `cf-cache-status` 与响应内容；在 `/admin/settings` 关闭开关后验证发布与手工按钮均不发起 purge 且明确提示“已关闭”；重新开启后验证手工按钮 `flash` 成功提示、防连点限流及 `/admin/audit` 记录。
   - 预期：数秒内边缘旧缓存失效且不再命中旧内容；开关、限流与审计均符合预期。

---

## 6. 风险与回滚

### 6.1 主要风险与缓解

| 风险 | 影响 | 缓解策略 |
|---|---|---|
| Cloudflare API 不可达、限流（429）或超时 | 若阻塞主请求会拖慢发布/MCP/CLI，甚至导致客户端重试重复提交 | 自动刷新严格异步执行、单批 5 秒超时、失败即止不盲目重试、全部异常捕获并记审计/日志，绝不阻塞或回滚主流程 |
| 漏掉当前版本 `/r/:slug/v/:cur_seq/raw.md` 或中文 slug 未编码 | 下架、改私密、升级版本或中文 slug 报告的边缘旧缓存无法被精确命中清理 | URL 派生统一采用 `encodeURIComponent(slug)`，并将当前版本 `/v/:cur_seq/raw.md` 纳入公开快照与手工派生集合 |
| 历史版本极多（>30 批）时手工点击耗时较长 | 串行调用过多批次接近请求超时 | 单批 5 秒超时且遇错即止；正常报告公开历史版本数远低于上限，同时结合短冷却限流防止重复触发 |
| Token 在错误响应或日志中意外泄露 | 凭据暴露导致第三方可刷爆 Purge 额度 | 仅用环境变量注入，脱敏函数强制剥离 `apiToken` 与 `Bearer ...`；`deploy.sh` 使用 `set_env ... quote` 且禁止回显 |
| 既有单测未配置 Cloudflare 凭据时异步写审计撞上 `db.close()` | 测试尾部出现 SQLite 已关闭异常 | 异步刷新内审计写入包裹 `try/catch` 降级记日志，且提供 `drain()` 供新增测试等待完成 |

### 6.2 回滚策略与人工确认节点

- **无需数据库回滚**：本需求不修改数据库 schema（仍为 v29），仅在 `meta` 表可选写入 `cloudflare_purge_enabled` 键。若需紧急停用而不回滚代码，管理员可直接在 `/admin/settings#cloudflare` 关闭开关（即时生效，零重启）。
- **代码/部署回滚**：可直接使用 `./deploy/deploy.sh rollback` 回退到上一版本镜像，旧版本忽略多余的环境变量与 `meta` 键，完全无破坏性副作用；如需彻底清除服务器 `.env` 中的凭据，可在 `deploy/deploy.env` 显式写 `CLOUDFLARE_ZONE_ID=` 与 `CLOUDFLARE_API_TOKEN=` 后部署。
- **需维护者确认的假设与决策点**：
  1. **全站级与分组级批量操作不做自动全站/整组 purge**：单篇报告分组变更（`setReportGroup`）已纳入自动刷新；仅「更新历史识别」全局保存（`saveHistoryRules`）、「一键补充标签」（`autoTagReports`）以及分组批量操作（`saveGroup`、`reorderGroup`、`deleteGroup` 与同组其他成员的导航连带刷新）可能影响大量报告，遵循 Issue「只覆盖本次变更对象，不做全站 purge」约束，不触发自动 purge（最长 300 秒自然过期，或对重点文章使用详情页手工按钮）。
  2. **当前版本 `/r/:slug/v/:cur_seq/raw.md` 一并纳入清理**：核查 `src/app.js` 确认该路径对匿名请求可返回 `200` 公开缓存，故纳入快照与手工派生集合以消除遗漏。
  3. **手工按钮限流响应形式**：管理页手工按钮属于标准 HTML POST 表单，命中短冷却限流时按站点后台既有交互返回 `303` 重定向加 `flash` 警告提示（而非裸 429 文本页），同时不调用 Cloudflare 并写入审计。

---

## 7. 实施顺序

整体改动预计约 900–1,200 行（含测试与文档），边界清晰、无数据库迁移，可在单一 Code PR 内按以下 4 个可独立验证的小步提交完成（若实施时超出预期体积，也可在第 2 步后拆分为「基础设施 + 自动触发」与「后台设置 + 手工按钮 + 部署/文档」两个独立可测 PR）：

1. **配置、Purge 客户端与单测**：更新 `src/config.js`，新增 `src/lib/cloudflare-purge.js` 与 `test/cloudflare-purge.test.js`，跑通协议契约、分批、去重、超时、脱敏单测。
2. **缓存协调服务与存储层统一触发**：新增 `src/services/cloudflare-cache.js`，在 `src/services/store.js`、`src/services/briefings.js` 与 `src/app.js` 接入快照并集与异步自动刷新，确保全部既有 `npm test` 绿灯。
3. **后台设置、手工按钮与集成测试**：更新 `src/app.js`、`src/routes/briefings.js`、`src/views/admin.js`、`src/views/briefings.js`，新增 `test/cloudflare-cache.test.js` 覆盖全触发入口、全局开关、手工鉴权/CSRF/限流/兜底清理与非阻断性。
4. **部署脚本、文档与版本同步**：更新 `deploy/deploy.env.example`、`deploy/deploy.sh`、`test/deploy.test.js`，同步更新 `docs/deployment.md`、`docs/usage.md`、`docs/architecture.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`（升至 `v1.72.0`），完整运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge`。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `src/lib/cloudflare-purge.js` 内部响应体解析与错误字段提取的辅助函数拆分、非核心错误文案措辞及单批截断长度微调（保持 ≤ 240–300 字符且不含凭据）。
- `src/services/cloudflare-cache.js` 手工限流的具体冷却窗口与管理员每分钟上限数值（如单对象 10 秒 1 次、单管理员每分钟 20 次）以及测试时钟/窗口注入方式。
- `buildApp` 测试注入参数命名（如 `cloudflareFetch`）与异步在途任务 `drain()` 辅助方法的具体挂接形式。
- 报告与资讯详情页「刷新 Cloudflare 缓存」按钮在「已关闭 / 未配置」状态下的具体按钮提示文案与图标/样式微调（需保持点击后服务端明确 `flash` 提示、不静默假装成功）。
- `src/services/store.js` 中 `deleteVersion`、`setVersionVisible`、`setReportHistory` 等非事务单写方法采集快照的代码组织方式（保证仅在写操作未抛错后触发回调），以及 `applyReportGroup` / 可选 `primary` 参数的内部签名设计。
- 三个新增后台 POST 入口拒绝 `multipart` 请求的共享守卫辅助（如 `rejectMultipart` 路由级 `preHandler` 或入口判定）命名与位置。
