# 方案设计：优化公开报告与资讯内容页缓存策略

> 版本 v1.69.0 · 更新日期 2026-12-20 · 状态：待实施
> 关联需求：Relates to #262

---

## 1. 问题与目标

### 1.1 现状与痛点

当前站点对公开报告内容页 `/r/:slug`、公开历史版本 `/r/:slug/v/:seq`、报告原文 `/r/:slug/raw.md`、`/r/:slug/v/:seq/raw.md` 以及公开资讯内容页 `/briefings/:slug` 存在四类缓存问题：

1. **匿名公开内容页无法被 CDN 缓存**：上述页面继承 `src/app.js` 全局 `onSend` 钩子的默认策略 `Cache-Control: no-cache`（`sendMarkdown` 同样默认回落 `no-cache`），且不输出 `ETag` 或 `Last-Modified`。在 Cloudflare 配置为“存在 `Cache-Control` 时遵循源站标头”后，线上公开内容页每次请求均为 `cf-cache-status: MISS/EXPIRED`，每次都回源完整渲染。
2. **缺少条件请求校验器**：即使公开长文长期不变，CDN 回源再验证与浏览器刷新都只能拉取完整 HTML/Markdown，无法返回 `304 Not Modified`。
3. **管理员视图、浏览器缓存与边缘缓存键存在串扰隐患**：管理员会话访问公开报告页（含后台管理入口、已隐藏更新历史章节提示、验收期订阅框、分组内未上架成员）和公开资讯页（含顶栏后台入口）时，源站目前仍输出默认 `no-cache` 而非 `private, no-store`；公开响应也缺少 `Vary: Cookie`，同一浏览器先匿名访问、再登录管理员并在缓存有效期内重访同一 URL 时，可能直接复用本地新鲜的匿名响应而无法看到管理员视图；同时 Cloudflare 默认缓存键不区分 Cookie，若无路径受限的边缘 Cookie Bypass，管理员或已解锁访客可能反向命中匿名缓存。
4. **内容协商、未公开 `404` 与边缘重定向缺少显式防线**：`/r/:slug` 与 `/r/:slug/v/:seq` 依赖 `Vary: Accept` 区分 HTML 与 Markdown，但 Cloudflare 常规套餐忽略 `Vary: Accept`；`/r/:slug/v/:seq` 命中当前版本的 `302` 重定向目前未显式输出 `Cache-Control`；匿名访问未上架报告、未公开历史版本与已下架资讯的 `404` 直接进入默认 `notFound`，仍会落入允许共享存储的 `no-cache`。

此外，在代码走查中发现 `src/views/public.js` 的 `categoryTip()` 使用模块级自增变量 `tipSeq` 生成 tooltip `id`（`tip-${kind}-${++tipSeq}`），导致同一篇公开报告连续渲染产出不同 HTML 字节；若不改为确定性 ID，基于最终响应体计算的 `ETag` 将每次变化，`If-None-Match` 永远无法命中 `304`。

### 1.2 可量化目标

- **公开短 TTL 与严格再验证**：匿名访问已上架公开内容页（`/r/:slug`、已公开 `/r/:slug/v/:seq`、公开 `raw.md`、`/briefings/:slug`）统一返回 `Cache-Control: public, max-age=300, must-revalidate`（集中定义，5 分钟严格有界失效窗口；不设 `stale-while-revalidate` / `stale-if-error`，过期后回源失败不得继续提供旧副本）。
- **确定性响应体 `ETag` 与 `304`**：上述可公开缓存的 `200` 响应输出弱校验器 `ETag: W/"<digest>"`（基于表示类型与最终 UTF-8 响应体计算）；同内容条件请求（`GET`/`HEAD` 携带匹配 `If-None-Match`）返回 `304 Not Modified` 且空正文；任意渲染状态变更（正文、元数据、`assetVer`、公开版本列表、分组、订阅框开关、议题入口开关）均导致 `ETag` 变化。
- **访问控制三层防线**：私密、未上架、未公开历史版本、解锁页、已解锁私密内容、管理员会话访问任何公开/私密/历史内容页与 `raw.md`，以及本次 5 条内容路由的全部 `404`（含不存在、未上架、未公开历史与已下架资讯）一律返回 `Cache-Control: private, no-store`，不输出 `ETag`，不参与 `304`；全部可公开缓存表示（含 `304`）输出 `Vary: Cookie`（协商路由为 `Vary: Accept, Cookie`）隔离浏览器私有缓存；Cloudflare 边缘规则仅针对 `/r/` 与 `/briefings/` 路径对携带 `__Host-rs_sess=`、`rs_sess=` 或 `rs_u` Cookie 的请求 Bypass Cache，不波及 `/static/*` 与订阅/协议资源。
- **内容协商与异常状态边界保持**：`/r/:slug` 与 `/r/:slug/v/:seq` 保持 `Vary: Accept, Cookie` 与独立表示 `ETag`；Cloudflare 仅对 `/r/` 路径且 `Accept` 包含 `text/markdown` 的请求 Bypass Cache；`/r/:slug/v/:seq` 命中当前版本的 `302` 显式不缓存（无私有标记时为 `no-store`，否则保留 `private, no-store`），紧急禁图期间含内联图原文的 `503` 保持 `no-store`（已有私有标记时保留 `private, no-store`）。

---

## 2. 范围与非目标

### 2.1 本次范围

1. **新增统一缓存辅助模块**：集中定义公开内容页短 TTL（`300` 秒）、私有不缓存常量、基于最终响应体的弱 `ETag` 计算、RFC 9110 弱比较 `If-None-Match` 解析与统一响应发送逻辑（内建防降级守卫）。
2. **消除报告页渲染非确定性**：将 `src/views/public.js` 中 `categoryTip()` 的全局自增计数器改为确定性 DOM `id`，保证同状态报告 HTML 逐字节稳定。
3. **统一收口报告与资讯内容路由缓存策略**：覆盖 `GET/HEAD` 的 `/r/:slug`（HTML 与 `Accept: text/markdown`）、`/r/:slug/v/:seq`（已公开历史版本、未公开历史版本、命中当前版本 `302`）、`/r/:slug/raw.md`、`/r/:slug/v/:seq/raw.md` 及 `/briefings/:slug`。
4. **同步文档、测试与版本**：补充自动化测试，更新 `docs/deployment.md`、`docs/security.md`、`README.md`、`CHANGELOG.md`、`package.json` 与 `package-lock.json`（按兼容功能新增升级 minor 版本至 `v1.70.0`）。

### 2.2 非目标与范围红线

- **不扩大缓存范围**：首页 `/`、列表页 `/briefings`、搜索/筛选/标签页、分组页 `/g/:slug`、关于页 `/about`、议题 `/topics*`、订阅/退订 `/subscribe*`、`/unsubscribe*`、短链 `/s/:code`、后台 `/admin*`、发布接口 `/api/*`、内部接口 `/internal/*`、机器/协议端点（`/mcp/*`、`/briefings-api/*`、`/oauth/*`、`/.well-known/*`）、`/feed.xml`、`/sitemap.xml`、`/robots.txt`、`/healthz` 及 `/static/*` 均保持既有策略不变。
- **不引入外部服务或密钥**：不接入 Cloudflare API 主动 Purge，不新增常驻组件、Redis 或进程内整页 HTML 缓存状态机，不新增环境变量开关（遵循 YAGNI）。
- **不修改业务模型与访问控制规则**：不修改数据库 schema、不改动脱敏/内联图/订阅/议题业务语义，不修改 Caddyfile 模板或 CI/控制面文件（`.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`）。
- **禁止强制缓存覆盖**：不把 `/r/*` 或 `/briefings/*` 交给忽略源站 `Cache-Control` 的 Cloudflare 强制缓存规则，不退回 4 小时长 TTL。

---

## 3. 现状与约束

### 3.1 相关模块与调用链

- **请求入口与安全钩子（`src/app.js`）**：
  - `onRequest` 在进入路由前完成静态资源版本刷新（开发环境 `devAssets`）、来源白名单、公开限流，并通过 `req.cookies[SESSION_COOKIE]`（HTTPS 为 `__Host-rs_sess`，非 HTTPS 为 `rs_sess`）恢复管理员会话至 `req.admin`。
  - `onSend` 为所有响应补齐基础安全头、`Referrer-Policy`、HTML `CSP`、默认 `Cache-Control`（私密区域 `no-store`，其余 `text/html` 与 `text/markdown` 若未设头则补 `no-cache`）、`Vary: Accept`（当 `req.negotiated` 为真）与 `Link` 头（含 `req.alternate`、RSS、sitemap 以及状态码为 `200` 时的 `req.canonical`）。
- **报告内容路由（`src/app.js`）**：
  - `resolveReport(req, reply)` 统一做报告查找、未上架拦截、私密口令检查与解锁页返回，并在 `report.visibility === 'private' || report.status !== 'published'` 时设置 `Cache-Control: private, no-store`，但尚未覆盖 `req.admin` 访问公开报告的情形；报告不存在或匿名访问未上架时直接返回 `{ stop: true }`，交由共享 `notFound` 落入默认 `no-cache`。
  - `/r/:slug` 与 `/r/:slug/v/:seq` 经 `negotiateReport()` 标记 `req.negotiated = true`，按 `prefersMarkdown(req.headers.accept)` 分流至 `sendMarkdown(..., { inline: true })` 或 `pub.reportPage()`。
  - `/r/:slug/v/:seq` 命中 `version.id === r.report.current_version_id` 时直接 `reply.redirect(...)` 返回 `302`，未设置 `Cache-Control`；未公开历史版本（`!version.public_visible && !req.admin`）直接进入 `notFound` 落入 `no-cache`。
  - `/r/:slug/raw.md` 与 `/r/:slug/v/:seq/raw.md` 调用 `sendMarkdown()`；紧急禁图（`!store.inlineImagePolicy().enabled`）且正文含内联图时返回 `503` 与 `Cache-Control: no-store`。其中 `/r/:slug/raw.md` 在公开已上架时设置 `req.canonical`。
- **资讯内容路由（`src/routes/briefings.js`）**：
  - `/briefings/:slug` 查询 `briefings.getBySlug(slug, { publicOnly: true })`，仅 `status === 'published'` 且存在 `current_version` 时返回 `view.briefingPage()`（受 `topicsOpen()`、`assetVer()`、`isAdmin(req)` 影响），未对管理员会话设置 `private, no-store`；不存在、未上架或已下架时调用该路由私有的 `notFound`，目前未设 `Cache-Control`，落入默认 `no-cache`。
- **反代与压缩链路（`deploy/deploy.sh` + Cloudflare）**：
  - 宿主机 Caddy 配置 `encode zstd gzip`，不改写 `Cache-Control`，但在线压缩时按 RFC 9110 会将强 `ETag` 弱化为 `W/"..."`。
  - 线上经 Cloudflare 代理（且可选启用 `CF_WEB_ANALYTICS=true` 自动注入统计脚本），Cloudflare 常规套餐默认忽略 `Vary: Accept`，并在压缩/页面改写时默认使用弱 `ETag`。

### 3.2 安全与兼容性约束

1. **严格有界失效窗口**：公开内容转为下架、私密、删除、隐藏历史版本或触发紧急禁图后，匿名用户从共享缓存或浏览器缓存读到旧公开副本的最长时间必须严格受短 TTL 约束（本方案定为 **300 秒 / 5 分钟**；显式加入 `must-revalidate`，不加 `stale-while-revalidate` 或 `stale-if-error`，同时 Cloudflare 禁用 Always Online 等源站错误旧副本回退策略，确保过期后回源失败或返回 `503` 时不得继续提供旧正文）。
2. **三层隔离防线**：源站 `private, no-store` 阻止任何合规代理与浏览器缓存敏感、管理员及内容路由 `404` 响应；公开可缓存响应追加 `Vary: Cookie` 阻止同一浏览器在匿名访问后登录管理员并复用本地新鲜缓存；Cloudflare 边缘仅对 `/r/` 与 `/briefings/` 路径按 `__Host-rs_sess=`、`rs_sess=`、`rs_u` Cookie Bypass（仅对 `/r/` 路径按 `Accept: text/markdown` Bypass），既防止管理员与已解锁访客反向命中匿名公开缓存，也避免长达 7–30 天的 `Path=/` Cookie 让 `/static/*`、`/feed.xml` 等范围外资源全局绕过 CDN 缓存。
3. **无新依赖与零迁移**：仅使用 Node.js 内置 `node:crypto` 计算 SHA-256 摘要，兼容 Node 24/26 与现有 Fastify 5.12 路由模型（含自动生成的 `HEAD` 路由）。
4. **已有协议头兼容**：`304 Not Modified` 必须保留与 `200` 一致的 `Cache-Control`、`ETag`、`Vary`（`Accept, Cookie` 或 `Cookie`）与 `Link`（含 `/r/:slug/raw.md` 的 `rel="canonical"`），不破坏既有 SEO、AI 代理发现与安全头契约。

---

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 路由 / 配置 | 对应测试文件 |
|---|---|---|---|
| 拟新增 | `src/lib/http-cache.js` | `PUBLIC_CONTENT_MAX_AGE`、`PUBLIC_CONTENT_CACHE_CONTROL`、`PRIVATE_NO_STORE`、`NO_STORE`、`computeWeakEtag`、`matchesIfNoneMatch`、`sendPublicCacheable` | `test/cache.test.js`（拟新增） |
| 已有修改 | `src/views/public.js` | `categoryTip`（移除全局 `tipSeq`，改为确定性 `id`） | `test/cache.test.js`、`test/views.test.js` |
| 已有修改 | `src/app.js` | `buildApp`、`onSend`、`resolveReport`、`contentNotFound`（拟新增，仅服务 4 条报告内容路由，不动共享 `notFound`）、`sendMarkdown`、`/r/:slug`、`/r/:slug/v/:seq`、`/r/:slug/raw.md`、`/r/:slug/v/:seq/raw.md` | `test/cache.test.js`、`test/app.test.js`、`test/security.test.js`、`test/seo.test.js` |
| 已有修改 | `src/routes/briefings.js` | `createBriefingRoutes`、`notFound`（仅服务 `/briefings/:slug`，补齐 `private, no-store`）、`/briefings/:slug` | `test/cache.test.js`、`test/briefing-items.test.js`、`test/seo.test.js` |
| 已有修改 | `docs/deployment.md` | Cloudflare 内容页缓存规则、Browser Cache TTL、Cookie/Accept Bypass、最大陈旧窗口与验证命令 | 人工与文档一致性核对 |
| 已有修改 | `docs/security.md` | §1 响应头与私密报告缓存边界说明 | 人工与文档一致性核对 |
| 已有修改 | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 版本同步 `v1.69.0` → `v1.70.0` 与变更记录 | `npm run check:pre-merge`、`npm run check:sensitive` |

### 4.2 集中缓存常量与 `ETag` 契约（`src/lib/http-cache.js`）

1. **短 TTL 与再验证选型**：集中定义为 `PUBLIC_CONTENT_MAX_AGE = 300`（5 分钟），`PUBLIC_CONTENT_CACHE_CONTROL = 'public, max-age=300, must-revalidate'`。
   - **理由**：处于 Issue 建议区间（300–600 秒）的安全偏保守端。既能吸收热点传播、爬虫和连续访问的回源流量，到期后又可经 `If-None-Match` → `304` 低成本续期；按 RFC 9111 §4.2.4 与 §5.2.2.2，仅写 `max-age=300` 在源站断连或返回 `503` 时仍允许缓存复用过期响应，显式叠加 `must-revalidate`（且不设 `stale-while-revalidate` / `stale-if-error`）可禁止在过期后未成功再验证前继续返回旧正文，把下架、改私密、删除、隐藏历史版本或紧急禁图后的最大陈旧窗口严格限制在 300 秒以内。
   - **不引入主动 Purge 服务**：单机自托管场景下，引入 Cloudflare API Token 会新增高权限外部凭据、网络超时/失败补偿与密钥轮换负担，与“适度设计、不默认引入外部凭据”约束冲突；紧急情况下维护者可直接在 Cloudflare 控制台按 URL 手动清除边缘缓存。
2. **弱 `ETag` 计算契约（`computeWeakEtag`）**：
   - 采用弱实体标签 `W/"<digest>"`（取规范化媒体类型如 `text/html` / `text/markdown`、分隔符与最终 UTF-8 响应体字节的 SHA-256 十六进制前 32 位，提供 128-bit 抗碰撞性）。
   - **采用弱 `ETag` 的原因**：源站位于 Caddy（`encode zstd gzip`）和 Cloudflare（Brotli/Gzip 与可选 Web Analytics 注入）之后，线上传输字节会被代理压缩或变换；按 RFC 9110 §8.8.1 与 §8.8.3.2，动态渲染且经代理压缩的内容属于语义等价表示，直接输出 `W/"..."` 可避免强标签被代理改写导致的不一致，同时完全支持 `GET`/`HEAD` 的 `If-None-Match` 再验证。
   - **表示隔离**：将规范化媒体类型纳入摘要输入，确保同一路径 `/r/:slug` 的 HTML 与 Markdown 表示永远不会产生相同 `ETag`（符合 RFC 9110 §8.8.3.3）。
3. **条件请求匹配契约（`matchesIfNoneMatch`）**：
   - 仅对 `GET` 与 `HEAD` 请求生效；按 RFC 9110 §13.1.2 执行**弱比较**（剥离区分大小写的 `W/` 前缀后比对带双引号的 opaque-tag），支持逗号分隔的多标签列表与通配符 `*`。
   - 对异常、空值或超长请求头（设定合理长度/项数上限）执行安全降级（返回不匹配，继续输出 `200` 完整响应），绝不抛出 `500` 或造成正则回溯。
4. **统一发送守卫（`sendPublicCacheable`）**：
   - **防降级不变量**：若 `req.admin` 为真，或 `reply.getHeader('Cache-Control')` 已包含 `private` 或 `no-store`（大小写不敏感），必须拒绝执行公开缓存：不改写 `Cache-Control`（若 `req.admin` 且未设头则强制设为 `private, no-store`）、不输出 `ETag`、不评估 `If-None-Match`、不追加 `Vary: Cookie`、直接返回 `200`。
   - **浏览器会话隔离（`Vary: Cookie`）**：仅当通过守卫时，写入 `Cache-Control: public, max-age=300, must-revalidate` 与 `ETag`，对响应头 `Vary` 执行大小写不敏感去重合并追加 `Cookie`（协商路由 `req.negotiated` 保留 `Accept`，输出 `Vary: Accept, Cookie`；非协商公开路由输出 `Vary: Cookie`），防止同一浏览器匿名访问后登录管理员并在 300 秒内复用本地新鲜缓存；`304 Not Modified` 与 `200` 保持完全一致的 `Vary` 头；范围外路由与 `private, no-store` 响应不追加 `Vary: Cookie`。
   - 设置 `Content-Type`；若命中 `If-None-Match`，返回 `304` 与空正文；否则返回 `200` 与完整正文。

### 4.3 视图渲染确定性修复（`src/views/public.js`）

- 将 `categoryTip(kind, trigger, o = {})` 中模块级可变计数器 `let tipSeq = 0` 移除，改为确定性 ID：`o.id || \`tip-${kind}\``。
- 核对所有调用点：`homePage` 对不同分类键 `k` 各调用一次、`reportPage` 对单篇报告分类调用一次，同一页面内各 `kind` 天然唯一；`public/js/site.js` 通过 `.tip-wrap` DOM 结构查找提示框，不依赖递增序号；无障碍关联 `aria-describedby` 与 `id` 保持一一对应。
- 其余渲染路径核对结果：`layout()`、`reportPage()`、`briefingPage()`、`qrSvg()`、`reportJsonLd()` 与 `dateTime()` 均无随机值或每次请求递增状态（页脚年份在自然年内恒定，跨年自动变更 `ETag`），确保同渲染状态下连续请求产出逐字节一致的响应体与稳定 `ETag`。

### 4.4 路由与响应头矩阵（`src/app.js` 与 `src/routes/briefings.js`）

所有纳入本次范围的路由统一遵循下表契约（同时覆盖 Fastify 自动派生的 `HEAD` 路由）：

| 路由 | 场景 / 访问身份 / 表示 | 状态码 | `Cache-Control` | `ETag` / `304` | 关键附属头与不变量 |
|---|---|---|---|---|---|
| `/r/:slug` | 公开已上架 + 匿名 + HTML | `200` / `304` | `public, max-age=300, must-revalidate` | 是 | `Vary: Accept, Cookie`、`Link`（`raw.md`、RSS、sitemap） |
| `/r/:slug` | 公开已上架 + 匿名 + `Accept: text/markdown` | `200` / `304` | `public, max-age=300, must-revalidate` | 是（与 HTML 独立） | `Vary: Accept, Cookie`、`Content-Type: text/markdown; charset=utf-8`、`Link` |
| `/r/:slug` | 公开已上架 + 管理员会话（HTML 或 Markdown） | `200` | `private, no-store` | **否** | `Vary: Accept`，即使携带有效 `If-None-Match` 仍返回 `200` |
| `/r/:slug` | 私密（未解锁口令页 / 已解锁 Cookie / 管理员）或未上架（管理员） | `200` | `private, no-store` | **否** | 口令页不泄露标题；正文页不入共享缓存 |
| `/r/:slug` | 紧急禁图期间 + `Accept: text/markdown` 且含内联图 | `503` | `no-store`（已有私有标记时保留 `private, no-store`） | **否** | `Content-Type: text/plain; charset=utf-8` |
| `/r/:slug` | 不存在 / 匿名访问未上架 | `404` | `private, no-store` | **否** | 原有匿名 404 错误页，不区分不存在与未上架；带 `If-None-Match` 不返回 `304` |
| `/r/:slug/v/:seq` | 公开已上架 + 匿名 + 已公开历史版本（HTML 或 Markdown） | `200` / `304` | `public, max-age=300, must-revalidate` | 是 | `Vary: Accept, Cookie`、`Link` |
| `/r/:slug/v/:seq` | 命中当前版本（`version.id === current_version_id`） | `302` | `no-store`（已有私有标记时保留 `private, no-store`） | **否** | `Location: /r/<encoded-slug>`，显式禁止 CDN 缓存重定向 |
| `/r/:slug/v/:seq` | 管理员（公开或未公开历史）/ 私密 / 未上架 | `200` | `private, no-store` | **否** | — |
| `/r/:slug/v/:seq` | 不存在 / 匿名访问未上架报告或未公开历史版本 | `404` | `private, no-store` | **否** | 原有匿名 404 错误页，不区分不存在与未公开；带 `If-None-Match` 不返回 `304` |
| `/r/:slug/raw.md` | 公开已上架 + 匿名 | `200` / `304` | `public, max-age=300, must-revalidate` | 是 | `Vary: Cookie`、保留 `Content-Disposition: attachment` 与 `Link`（含 `rel="canonical"`） |
| `/r/:slug/raw.md` | 管理员 / 私密（未解锁口令页或已解锁）/ 未上架 | `200` | `private, no-store` | **否** | — |
| `/r/:slug/raw.md` | 紧急禁图期间且含内联图 | `503` | `no-store`（已有私有标记时保留 `private, no-store`） | **否** | — |
| `/r/:slug/raw.md` | 不存在 / 匿名访问未上架 | `404` | `private, no-store` | **否** | 原有匿名 404 错误页，不区分不存在与未上架；带 `If-None-Match` 不返回 `304` |
| `/r/:slug/v/:seq/raw.md` | 公开已上架 + 匿名 +（`public_visible` 或当前版本） | `200` / `304` | `public, max-age=300, must-revalidate` | 是 | `Vary: Cookie`、保留 `Content-Disposition: attachment` |
| `/r/:slug/v/:seq/raw.md` | 管理员（含未公开历史）/ 私密 / 未上架 | `200` | `private, no-store` | **否** | — |
| `/r/:slug/v/:seq/raw.md` | 紧急禁图期间且含内联图 | `503` | `no-store`（已有私有标记时保留 `private, no-store`） | **否** | — |
| `/r/:slug/v/:seq/raw.md` | 不存在 / 匿名访问未上架报告或未公开历史版本 | `404` | `private, no-store` | **否** | 原有匿名 404 错误页，不区分不存在与未公开；带 `If-None-Match` 不返回 `304` |
| `/briefings/:slug` | 已上架公开 + 匿名 | `200` / `304` | `public, max-age=300, must-revalidate` | 是 | `Vary: Cookie`、保留 `Link`（RSS、sitemap），无 `Accept` |
| `/briefings/:slug` | 已上架公开 + 管理员会话 | `200` | `private, no-store` | **否** | 即使携带 `If-None-Match` 仍返回 `200` 管理员视图 |
| `/briefings/:slug` | 不存在 / 未上架 / 已下架 / 已删除 | `404` | `private, no-store` | **否** | 原有匿名 404 错误页，不区分不存在与已下架；带 `If-None-Match` 不返回 `304` |

关键钩子与边界细节：

- **`resolveReport` 统一兜底**：条件收紧为 `req.admin || report.visibility === 'private' || report.status !== 'published'`，一条守卫同时覆盖管理员访问公开报告、私密未解锁/已解锁、未上架预览四类路径。
- **内容路由专用 `404`（不波及范围外路由）**：`src/app.js` 新增局部 `contentNotFound(reply, req)`，在调用原有匿名 404 错误页前显式设置 `Cache-Control: private, no-store`，仅用于 `/r/:slug`、`/r/:slug/v/:seq`、`/r/:slug/raw.md` 与 `/r/:slug/v/:seq/raw.md` 的全部未找到/未上架/未公开历史分支（不改动共享 `notFound`，以免影响 `/g/:slug`、`/s/:code`、`/topics/*`、`/sitemap.xml` 等范围外路由）；`src/routes/briefings.js` 中的 `notFound` 仅服务于 `/briefings/:slug`，直接补齐 `Cache-Control: private, no-store`。所有这些 `404` 响应均不输出 `ETag`、不参与 `304` 校验，且不通过响应头或正文区分“不存在”与“未公开/未上架/已下架”。
- **`onSend` 的 `304` 与 `Vary` 兼容**：将 `req.canonical` 附加条件由 `reply.statusCode === 200` 调整为 `reply.statusCode === 200 || reply.statusCode === 304`，保证 `/r/:slug/raw.md` 在 `304` 时仍带 `rel="canonical"`、RSS 与 sitemap 的 `Link` 头；`onSend` 合并 `Vary: Accept` 时须与 `sendPublicCacheable` 写入的 `Vary: Cookie` 按大小写不敏感去重合并，保证协商路由 `200`/`304` 均稳定输出 `Vary: Accept, Cookie`、非协商公开路由均输出 `Vary: Cookie`。
- **异常状态（`302` 与 `503`）防覆盖**：`/r/:slug/v/:seq` 命中当前版本的 `302` 重定向以及 `sendMarkdown` 命中紧急禁图的 `503` 响应，在写入 `no-store` 前先检查现有 `Cache-Control`：若已包含 `private` 或 `no-store`（私密/未上架/管理员），保留 `private, no-store` 不降级覆盖；否则写入 `no-store`，不进入 `sendPublicCacheable`。
- **过期/伪造会话 Cookie 场景**：`readSession(req)` 返回 `null` 时 `req.admin` 为空，源站仅渲染纯匿名公开页面（不含任何管理员控件），即使输出 `public, max-age=300, must-revalidate` 与 `Vary: Cookie` 也无信息泄露风险；同时 Cloudflare 边缘因请求匹配路径受限的 Cookie Bypass 已直接 Bypass，不会写入共享缓存。

### 4.5 Cloudflare 边缘缓存规则与文档契约（`docs/deployment.md` & `docs/security.md`）

在 `docs/deployment.md` 新增独立小节，明确以下生产配置与禁止项：

1. **Browser Cache TTL 与过期内容回退策略**：
   - 在 Cloudflare 控制台 `Caching → Configuration → Browser Cache TTL` 设为 **Respect Existing Headers**（严禁设为 4 小时等固定时长，避免覆写源站 `no-cache`、`no-store` 或 300 秒短 TTL）。
   - **关闭 Always Online**（`Caching → Configuration → Always Online`）并确认未启用任何“源站不可达或返回 `5xx` 时继续提供过期缓存”的回退策略（以免绕过源站 `must-revalidate`，在下架、改私密或紧急禁图期间继续返回过期旧正文）。
2. **Cache Rules 规则组合（按从上到下生效，全部限定到目标内容页路径，避免波及范围外资源）**：
   - **规则 1（公开报告与资讯内容页按源站头缓存）**：
     - 匹配条件：`URI Path` 以 `/r/` 或 `/briefings/` 开头（不含 `/briefings` 列表页本身，且排除后台、API、协议路径），**且** `Cookie` **不包含** `__Host-rs_sess=`、`rs_sess=`、`rs_u`，**且**当 `URI Path` 以 `/r/` 开头时 `Accept` 请求头**不包含** `text/markdown`（大小写不敏感）。
     - 动作：`Cache eligibility = Eligible for cache`；`Edge TTL = Use cache-control header if present, bypass cache if not`（**严禁**选择“忽略源站头并强制 Edge TTL”）；`Browser TTL = Respect origin`。
   - **规则 2（内容页会话与解锁 Cookie Bypass）**：
     - 匹配条件：`URI Path` 以 `/r/` 或 `/briefings/` 开头 **且** `Cookie` 包含 `__Host-rs_sess=` 或 `rs_sess=` 或 `rs_u`（对应报告解锁 Cookie `rs_u<report_id>`）。
     - 动作：`Cache eligibility = Bypass cache`。
     - **为何必须限定路径**：`rs_u<id>` 有效期 30 天且 `Path=/`，管理员会话默认最长 7 天且 `Path=/`；若不限定内容页路径，访客解锁过任意私密报告或管理员登录后，其后的 `/static/*`、`/feed.xml`、`/sitemap.xml`、`/robots.txt` 等范围外请求都会全局绕过既有 CDN 缓存，违背范围红线并放大回源流量。
   - **规则 3（报告内容页 Markdown 协商 Bypass）**：
     - 匹配条件：`URI Path` 以 `/r/` 开头（仅报告内容路由支持 `Accept: text/markdown` 协商，不波及 `/briefings/` 及首页/分组等范围外路由） **且** `Accept` 请求头包含 `text/markdown`（不区分大小写，可用 Cloudflare `wildcard` `*text/markdown*` 匹配全部 `Accept` 头值）。
     - 动作：`Cache eligibility = Bypass cache`。
   - **`Vary: Cookie` 与边缘缓存关系说明**：Cloudflare 常规套餐默认忽略 `Vary: Cookie`（仅 `Vary: *` 会触发强制 Bypass），因此源站输出 `Vary: Cookie` 不会破坏匿名用户的边缘共享缓存命中；它与规则 2 互补，分别负责**浏览器私有缓存**与 **CDN 共享缓存**的会话隔离，二者缺一不可。
3. **最大陈旧窗口与应急处置**：
   - 文档明确写明：报告或资讯下架、改为私密、删除、隐藏历史版本或执行紧急禁图后，因源站输出 `public, max-age=300, must-revalidate` 且 Cloudflare 已禁用 Always Online 等过期回退策略，旧公开内容在 CDN 与浏览器中的最长陈旧窗口严格为 **300 秒（5 分钟）**，到期后若源站不可达或返回 `503` 不得继续返回旧正文。
   - 如需立即清除已缓存的特定 URL，运维可在 Cloudflare 控制台使用 `Caching → Configuration → Custom Purge` 按具体 URL 手动清除（无需在站点配置 Cloudflare API 凭据）。
4. **`docs/security.md` 同步**：更新 §1 响应头与私密报告说明，补充“公开内容页 300 秒短 TTL + `must-revalidate` + 弱 `ETag`，管理员/私密/未上架/未公开历史/解锁链路及内容路由 `404` 强制 `private, no-store`，叠加浏览器 `Vary: Cookie` 与 Cloudflare 路径受限 Cookie/Accept Bypass（且禁用 Always Online）三层防线”。

### 4.6 需维护者确认的假设与决策点

- **假设 1（TTL 取值）**：本方案选定 `PUBLIC_CONTENT_MAX_AGE = 300`（5 分钟）并叠加 `must-revalidate`，而非与 `/sitemap.xml` 对齐的 `600` 秒，以收紧访问控制变更（下架/改私密/删除）后的最大陈旧窗口；因全部取值集中于 `src/lib/http-cache.js` 单一常量，若维护者更偏好 600 秒，代码阶段可单点调整。
- **假设 2（弱 `ETag` 语义）**：源站默认输出弱 `ETag`（`W/"<32位hex>"`）并在 `If-None-Match` 采用 RFC 9110 弱比较，以原生兼容 Caddy `encode zstd gzip` 与 Cloudflare 压缩/Web Analytics 注入。
- **假设 3（不引入主动 Purge）**：按 Issue 适度设计约束，不引入 Cloudflare API 凭据或主动 Purge 服务；紧急下架依赖 5 分钟严格有界窗口 + 控制台手动 Custom Purge。

---

## 5. 测试与验收

### 5.1 验收矩阵（逐条对应 Issue 验收条件）

| Issue 验收条件 | 核验类别 | 测试与验证方式 |
|---|---|---|
| 1. 公开已上架 `/r/:slug` HTML 与 `/briefings/:slug` 输出 `Cache-Control: public, max-age=300, must-revalidate`，不再为 `no-cache`；Cloudflare 遵守源站头时连续请求 `MISS` → `HIT`/`age` 增长 | CI 自动测试 + 部署后人工复核 | `test/cache.test.js` 断言两个路由匿名 200 响应头精确为 `public, max-age=300, must-revalidate`、`Vary` 分别为 `Accept, Cookie` 与 `Cookie`；部署后在 `https://aisota.win` 连续 `curl -sI` 确认 `cf-cache-status` 与 `age`。 |
| 2. 可公开缓存 200 响应提供基于最终响应体的 `ETag`；同内容 `If-None-Match` 返回 `304`；正文、元数据、可见性、`assetVer`、公开版本列表、分组、订阅/议题开关变化后 `ETag` 随之变化；`private, no-store` 不参与共享缓存校验 | CI 自动测试 | `test/cache.test.js` 覆盖：连续两次匿名 GET 产出完全相同 `ETag`（验证 `categoryTip` 确定性修复）；`If-None-Match` 精确弱标签、强标签形式、多标签列表、`*` 与 `HEAD` 请求均返回 `304` 且空正文并保留 `Cache-Control`/`ETag`/`Vary`（含 `Cookie`，无重复项）/`Link`；分别变更正文、标题/摘要、`assetVer`、公开历史版本列表、分组关联、订阅开放开关（`/r/:slug`）、议题开放开关（`/briefings/:slug`）后旧 `If-None-Match` 返回 `200` 与新 `ETag`；下架/改私密后不再返回公开缓存头、`ETag` 或 `304`（下架后返回 `404` + `private, no-store`）。 |
| 3. 私密、未上架、未公开历史版本、管理员会话、解锁页、解锁后私密 HTML/Markdown/`raw.md` 及内容路由 `404` 均保持 `private, no-store`；管理员访问公开报告/资讯页与公开 `raw.md` 也不产生共享缓存，且同一浏览器切换会话不复用匿名缓存 | CI 自动测试 + 部署后人工复核 | `test/cache.test.js` 覆盖上述全部矩阵组合（含 `secureCookies: true` 下的 `__Host-rs_sess` 与 `false` 下的 `rs_sess`、`rs_u<id>` 解锁前/后、管理员访问公开报告/公开历史/公开 `raw.md`/公开资讯，以及 5 条内容路由的不存在/未上架/未公开历史/已下架资讯 `404`），断言 `Cache-Control: private, no-store`、无 `ETag`、带旧公开 `ETag` 或 `*` 发 `If-None-Match` 仍返回原状态码（`200` 或 `404`）而非 `304`，且匿名 `404` 正文不区分不存在与未公开；部署后补做同一浏览器匿名→登录管理员切换验证。 |
| 4. `/r/:slug` 的 `Accept: text/markdown` 协商有效，HTML 与 Markdown 不串缓存；Cloudflare 规则与文档包含仅限定于 `/r/` 的 `Accept: text/markdown` Bypass | CI 自动测试 + 部署后人工复核 | `test/cache.test.js` 验证同一公开报告 HTML 与 Markdown 各自返回正确 `Content-Type`、`Vary: Accept, Cookie` 与互不相同的 `ETag`；持 HTML 的 `ETag` 请求 `Accept: text/markdown` 返回 `200` Markdown（不误返 `304`），反之亦然；文档核对规则 3 仅限定 `/r/`；部署后实测验证。 |
| 5. 已公开历史版本 `/r/:slug/v/:seq` 与公开 `raw.md`（含 `/v/:seq/raw.md`）遵循同策略；当前版本 `302` 不缓存；紧急禁图 `503` 保持 `no-store`；私密与未公开历史版本仍 `404` 或 `private, no-store` | CI 自动测试 | `test/cache.test.js` 覆盖：公开历史版本 HTML/Markdown 与 `raw.md` 均输出 `public, max-age=300, must-revalidate` + `Vary`（协商为 `Accept, Cookie`，`raw.md` 为 `Cookie`）+ `ETag` + `304`（`/r/:slug/raw.md` 的 `304` 保留 `Link: <...>; rel="canonical"`）；`/r/:slug/v/<current>` 返回 `302` 且 `Cache-Control` 为 `no-store`（私密/未上架/管理员保留 `private, no-store`）、无 `ETag`；调用 `store.disableInlineImages` 后当前及历史含图 `raw.md` 与 `Accept: text/markdown` 返回 `503` + `no-store`（私密/未上架/管理员保留 `private, no-store`）、无 `ETag`；未公开历史与未上架 `raw.md` 匿名返回 `404` + `private, no-store` + 无 `ETag` + 带 `If-None-Match` 不返回 `304`，管理员 `200` + `private, no-store`。 |
| 6. `docs/deployment.md` 补充 Cloudflare 配置、禁用强制 TTL 与 Always Online、Browser Cache TTL、路径受限 Cookie/Accept Bypass、最大陈旧窗口与验证命令 | 文档核对 | 审阅 `docs/deployment.md` 与 `docs/security.md` 变更，确保规则 1/2/3 路径条件、禁开 Always Online 及验证命令完整准确。 |
| 7. 自动化测试覆盖完整，既有测试无回归，文档与版本同步 | CI 自动测试 | 运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；同时验证范围外路由（`/`、`/briefings` 列表、`/g/:slug`、`/about`、`/admin`、`/api/v1/ping`）缓存头与 `Vary` 未被误改。 |

### 5.2 CI 自动测试项

- **新增 `test/cache.test.js`**：
  1. `src/lib/http-cache.js` 单元测试：`computeWeakEtag` 表示区分与确定性；`matchesIfNoneMatch` 弱比较、大小写敏感 `W/`、多值列表、通配符 `*`、非法/超长头安全降级；`sendPublicCacheable` 防 `private, no-store` 降级守卫及 `Vary: Cookie` 去重合并（保留协商路由 `Accept`）。
  2. 报告内容页与资讯内容页端到端路由测试（覆盖验收矩阵第 1–5 项全部正常路径、边界与回归场景，含 5 条内容路由的全部 `404` 为 `private, no-store`、无 `ETag` 且携带 `If-None-Match` 不返 `304`，以及范围外路由保持既有 `Cache-Control` 与 `Vary`）。
- **既有测试回归**：`npm test` 全量通过（重点关注 `test/app.test.js`、`test/security.test.js`、`test/seo.test.js`、`test/sitemap.test.js`、`test/briefing-items.test.js`、`test/subscriptions.test.js`、`test/views.test.js`）。

### 5.3 部署前人工核验项

无（Issue「维护者预核验」段为“无”；全部源站缓存策略、条件请求与权限隔离均由 CI 自动化测试完整覆盖，无需在部署前阻塞或人工登记预核验复选框）。

### 5.4 部署后人工复核项（不阻断部署）

部署上线并按 `docs/deployment.md` 完成 Cloudflare Cache Rules 与 Browser Cache TTL 配置后，由维护者在 `https://aisota.win` 执行以下复核并回填运行记录（含命令、时间与响应头摘要）：

```bash
# 1. 公开报告 HTML 与公开资讯：连续两次请求，核对 public, max-age=300, must-revalidate、ETag、Vary、cf-cache-status 与 age
curl -sI https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/briefings/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'
curl -sI https://aisota.win/briefings/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|age|content-type):'

# 2. Markdown 内容协商：HTML 命中缓存后请求 Accept: text/markdown，确认边缘 Bypass 且返回 Markdown
curl -sI -H 'Accept: text/markdown' https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|vary|cf-cache-status|content-type):'

# 3. 管理员 Cookie Bypass：匿名命中缓存后，带 __Host-rs_sess 请求同一公开页，确认 Bypass + private, no-store + 管理员视图
curl -sD - -o /tmp/admin-view.html -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/r/<公开slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'

# 4. 私密报告三态（未解锁 / 已解锁 rs_u<id> / 管理员）HTML 与 raw.md：均为 private, no-store 且匿名不可读正文
curl -sI https://aisota.win/r/<私密slug> | grep -iE '^(http/|cache-control|etag|cf-cache-status):'
curl -sI -H 'Cookie: rs_u<id>=<解锁值>' https://aisota.win/r/<私密slug>/raw.md | grep -iE '^(http/|cache-control|etag|cf-cache-status):'

# 5. 范围外资源不被路径受限 Bypass 误伤：携带解锁/管理员 Cookie 请求静态资源与订阅仍保持原有 CDN 缓存行为
curl -sI -H 'Cookie: rs_u<id>=<解锁值>' https://aisota.win/static/css/<样式文件>.css | grep -iE '^(http/|cache-control|cf-cache-status|age):'
curl -sI -H 'Cookie: __Host-rs_sess=<管理员会话值>' https://aisota.win/feed.xml | grep -iE '^(http/|cache-control|cf-cache-status|age):'
```

6. **同一浏览器会话切换验证**：在同一个浏览器窗口内先匿名打开一篇公开报告 `/r/<公开slug>` 和一篇公开资讯 `/briefings/<公开slug>`（确认响应含 `Vary: Cookie`），随后立即登录管理员并在 **300 秒内**重新访问这两个完全相同的 URL，确认浏览器未复用本地匿名缓存、请求经 Cloudflare Bypass 直达源站并返回 `private, no-store` 与管理员入口/隐藏章节提示等管理员视图。
7. **严格陈旧窗口、Always Online 禁用与 Browser Cache TTL 复核**：在 Cloudflare 控制台确认已关闭 Always Online 及源站错误旧副本回退策略；将一篇测试报告下架 / 改私密 / 删除后，最迟等待 300 秒（5 分钟）再次匿名请求（如条件允许，另验源站返回 `503` 或维护不可达时过期副本不被继续提供），确认无法再从 CDN 获取旧公开内容且返回 `404` + `private, no-store`；同时核对首页 `/` 与后台 `/admin` 等非公开缓存路由未被 Cloudflare 改写为非预期的长浏览器缓存头。

---

## 6. 风险与回滚

### 6.1 风险与缓解

| 风险 / 失败模式 | 影响 | 缓解措施 |
|---|---|---|
| Cloudflare Cache Rule 配置为忽略源站头或缺少 Cookie Bypass | 管理员/私密内容被缓存，或管理员反向命中匿名公开缓存 | 源站强制 `private, no-store` 防写入共享缓存，公开响应附 `Vary: Cookie` 防浏览器串缓存；`docs/deployment.md` 明确禁用“忽略源站头”并要求路径受限的 Cookie Bypass 规则兜底；上线后执行部署后复核。 |
| Bypass 规则未限定路径导致全局绕过 | 访客解锁私密报告（`rs_u<id>` 30 天、`Path=/`）或管理员登录（最长 7 天）后，`/static/*`、`/feed.xml`、`/sitemap.xml`、`/robots.txt` 等范围外资源回源放大 | 规则 2 限定 `/r/` 与 `/briefings/`，规则 3 仅限定 `/r/`；部署后复核携带 Cookie 访问静态资源与订阅仍命中 CDN 缓存。 |
| Cloudflare 缺少 `Accept: text/markdown` Bypass | 常规套餐忽略 `Vary: Accept`，导致 Markdown 请求拿到缓存 HTML 或反向污染 | 边缘规则 3 显式 Bypass `/r/` 下 `Accept` 含 `text/markdown` 的请求；源站保留 `Vary: Accept, Cookie` 与表示区分 `ETag`。 |
| 下架/改私密/删除/紧急禁图后可见旧公开内容，或过期后因源站故障继续回退旧副本 | 违背 300 秒严格陈旧上限 | 公开响应显式输出 `public, max-age=300, must-revalidate`（不加 `stale-while-revalidate` / `stale-if-error`），并要求 Cloudflare 关闭 Always Online 等旧副本回退策略；紧急场景可手动 Custom Purge。 |
| 浏览器在 300 秒内跨登录态复用本地匿名缓存 | 管理员登录后访问公开页看不到管理员入口与隐藏章节提示 | 所有公开可缓存响应（含 `200`/`304`）均输出 `Vary: Cookie`（协商路由为 `Vary: Accept, Cookie`）；部署后执行同一浏览器会话切换复核。 |
| 渲染中隐藏非确定性导致 `ETag` 漂移 | `If-None-Match` 无法命中 `304`，失去回源校验收益 | 本次已识别并消除 `categoryTip()` 的 `tipSeq` 计数器；CI 测试直接断言连续两次渲染的 `ETag` 相等且 `If-None-Match` 返回 `304`。 |
| 仅变更 `src/app.js` 导致 `304` 丢失 `Link` 或 `Vary` 头 | 影响搜索引擎 `canonical` 归并或下游/浏览器缓存隔离 | `onSend` 在 `304` 时保留 `Link`（含 `req.canonical`）并与 `sendPublicCacheable` 去重合并 `Vary`（`Accept, Cookie` 或 `Cookie`），由自动化测试断言。 |

### 6.2 回滚边界

- **无数据库迁移、无外部凭据变更**：应用侧完全无状态，代码回滚（`./deploy/deploy.sh rollback` 或回退提交）即可立即恢复原有 `no-cache` 行为。
- **边缘侧回滚**：回滚后源站重新输出 `Cache-Control: no-cache`（私密/未上架为 `private, no-store`），在 Cloudflare 尊重源站头的前提下，既有已缓存公开条目最迟 300 秒自然过期（或手动 Purge 立即失效），无需紧急改回 Cloudflare 规则；如需彻底停用边缘缓存，直接停用新增的公开缓存 Cache Rule 即可。

---

## 7. 实施顺序

本次改动预计总变更约 300–500 行（含完整测试与文档），属于单一内聚子系统，以 **1 个 Code PR** 交付，按以下小步顺序提交并自测：

1. **步骤 1（基础缓存工具）**：新增 `src/lib/http-cache.js`，实现常量（含 `public, max-age=300, must-revalidate`）、`computeWeakEtag`、`matchesIfNoneMatch` 与带防降级守卫及 `Vary: Cookie` 去重合并的 `sendPublicCacheable`。
2. **步骤 2（渲染确定性修复）**：修改 `src/views/public.js` 的 `categoryTip()` 移除 `tipSeq` 全局计数器，确认 `test/views.test.js` 与现有渲染测试全绿。
3. **步骤 3（路由接入）**：
   - 更新 `src/app.js`：`resolveReport` 补齐 `req.admin` 的 `private, no-store`、新增仅服务于 4 条报告内容路由的 `contentNotFound`（统一输出 `404` + `private, no-store` 且不动共享 `notFound`）、`onSend` 支持 `304` 保留 `canonical` 并与 `Vary: Cookie` 去重合并、`sendMarkdown` 与当前版本 `302` 保留已有 `private, no-store` 或写入 `no-store`，并接入公开短 TTL + `ETag` + `Vary`。
   - 更新 `src/routes/briefings.js`：私有 `notFound` 补齐 `private, no-store`，`/briefings/:slug` 接入管理员 `private, no-store` 与匿名公开短 TTL + `ETag` + `Vary: Cookie` + `304`。
4. **步骤 4（自动化测试）**：新增 `test/cache.test.js`，覆盖单元与全矩阵端到端集成用例（含 5 条内容路由 `404` `private, no-store` 与范围外路由不受影响）；运行全量 `npm test` 确认无回归。
5. **步骤 5（文档与版本同步）**：更新 `docs/deployment.md`、`docs/security.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json`（版本升至 `v1.70.0`），通过 `npm run check:sensitive` 与 `npm run check:pre-merge`。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- **`assetVer` 测试注入形态**：`buildApp` 暴露可控 `assetVersion` 注入参数（类似现有 `mailer` / `pusher` 覆盖参数）的具体命名与默认值写法，由代码阶段配合 `test/cache.test.js` 敲定，不改变生产默认行为。
- **`matchesIfNoneMatch` 内部解析与上限参数**：具体词法切分实现、最大头长度/最大实体标签数保护阈值（例如 4 KiB / 32 项）由代码实现配合边界单测确定。
- **`sendPublicCacheable` 的参数形态与复用方式**：`src/app.js` 与 `src/routes/briefings.js` 是直接导入 `sendPublicCacheable` 还是通过薄包装函数复用 `sendHtml` / `sendMarkdown`，由代码阶段按最简洁无重复原则落地。
- **Fastify 5 `304` 空体与头保留细节**：在代码阶段通过 `app.inject` 实测确认 `reply.code(304).send()` 下 `content-type`、`content-length`、`etag`、`cache-control`、`vary` 与 `link` 的精确行为，确保不出现非预期头丢失或多余正文。
