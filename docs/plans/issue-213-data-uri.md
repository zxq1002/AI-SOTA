# 方案设计：报告支持内联图片（data URI）

> 版本 v1.59.1 · 更新日期 2026-12-09 · 状态：待实施

Relates to #213

---

## 1. 问题与目标

### 1.1 现状与痛点

AI-SOTA 的报告以 Markdown 存储在 SQLite（`versions.content`）并在服务端渲染为缓存 HTML（`versions.html`）。站点安全响应头 CSP 的 `img-src 'self' data:` 明确禁止外部图片（避免读者 IP 与阅读行为泄露给第三方），而相对路径图片不会随 Markdown 一起上传。同时，当前 Markdown 渲染器 `src/lib/markdown.js` 的 `sanitize-html` 配置仅放行 `allowedSchemes: ['http', 'https', 'mailto']`，导致所有 `data:` 图片在渲染时会被剥离 `src` 属性而无法展示。

### 1.2 目标与量化成功标准

在不引入外部图片域名、不引入独立图片存储/关联表、不新增业务表（仅在既有 `versions` 表追加单列迁移 v29 以持久化版本内联图渲染资格）的前提下，安全支持报告正文内的内联 `data:` 图片：

1. **格式安全**：仅允许 `image/png`、`image/jpeg`、`image/webp`、`image/gif` 四种白名单 MIME 且必须为 `;base64,` 编码并匹配文件魔数；明确拒绝 `image/svg+xml` 及一切其他 MIME/编码，且 `<a>` 等非 `<img>` 标签永不放行 `data:` 协议。
2. **大小可控**：单张内联图片解码后默认上限 **1 MB（1024 KB）**，含内联图片的文档总大小（Markdown UTF-8 字节数）默认上限 **5 MB（5120 KB）**，且文档中所有图片按实际出现次数（含引用式重复引用与双语围栏）展开后的累计 `data:` URI 体积同样不得超过文档总上限（默认 5 MB）；两项上限均可在后台「系统设置」页配置并即时生效。
3. **入口隔离**：仅后台手工上传/粘贴入口（`/admin/upload` 及其派生的待审稿编辑、提交与暂存上线）接受含内联图片的 Markdown；命令行发布接口（`/api/v1/publish`）、报告发布 MCP（`/mcp/reports`）、执行器回传（`/internal/worker/topics/:id/complete`）及议题终稿送审（`/admin/topics/:id/publish`）均明确拒绝含内联图片的 Markdown；科技资讯简报保持既有全部剥离图片策略不变。版本内联图渲染资格随 `versions.allow_data_images` 持久化（旧版本默认 `0` 禁用），仅由通过校验的后台流程授予，升级重渲染不会放行历史非后台入口遗留图片。
4. **双层防绕过与版本一致性**：发布、建稿、暂存上线与首次/重新上架前均复核最新策略；渲染层在构造 HTML 字符串前按出现次数有界剥离超限或非法图片并由 `sanitize-html` 兜底复核；图片字节随 `versions.content` 不可变归档，历史版本回滚与归档不出现 404，无需额外对象存储与孤儿清理。
5. **无副作用**：含大图 Markdown 经敏感信息扫描不产生 base64 误报与图片字节损坏，字数统计与摘要/检索片段不被 base64 字符串污染，多字节中文边界含图报告可正常在线编辑且超限粘贴绝不截断建稿。

---

## 2. 范围与非目标

### 2.1 本次范围

- 新增统一的内联图片解析与校验模块 `src/lib/inline-images.js`，供写入口与渲染层复用同一白名单、魔数、单张/原文大小及引用展开累计体积口径。
- 在 `src/db.js` 追加轻量迁移 **v29**，为 `versions` 表新增 `allow_data_images INTEGER NOT NULL DEFAULT 0 CHECK(allow_data_images IN (0, 1))` 单列（零表重建、不新增独立图片表），并在 `commitDraft`、`draftFromStaged`、`promoteVersion`、`restoreVersion`、`applyRescan` 与 `rerenderStale` 中明确资格授予与继承规则。
- 后台「设置」页新增「报告内联图片」配置区块（存储于既有 `meta` 表 `inline_image_policy` 键），保存即生效并写入审计日志。
- 写入口分层校验：
  - `origin === 'web'`（后台上传/粘贴、后台审核页编辑、待审稿提交、暂存版本修改与上线、报告首次/重新上架切换状态）：校验 MIME 白名单、base64 与魔数、单张上限、文档总上限及累计展开图片体积上限，违规拒绝并给出明确错误；其中 `store.setStatus` 在首次上架或下架后重新上架前复核当前版本。
  - 非 `'web'` 入口（CLI `/api/v1/publish`、报告发布 MCP `/mcp/reports`、执行器回传 `/internal/worker/topics/:id/complete`、议题终稿送审 `/admin/topics/:id/publish`）：检测含内联 `data:` 图片时统一拒绝，不进入草稿或发布链路；其中 Worker 回传禁图使用 HTTP `400` + `code: 'INLINE_IMAGE_NOT_ALLOWED'`（避免触发翻译解读 `422` 返工协议），并在 `src/app.js` 通用 `/api/`、`/internal/` 错误处理中保留 `UserError.code`。
- 渲染层 `src/lib/markdown.js` 在 `md.renderer.rules.image`（含 `biInner` 双语围栏）构造 HTML 前完成单张与累计展开体积有界剥离，`sanitize-html` 仅在允许模式下对 `img[src]` 放行合法白名单 `data:` 图片并协同复核兜底；递增 `RENDER_REV`（10 → 11）。
- 配套防误伤修复：放宽 `@fastify/multipart` 的 `fieldSize` 并显式拒绝 `part.valueTruncated` 截断字段；将审核页编辑原文表单（`/admin/drafts/:id/content`）切换为 `multipart/form-data`（消除多字节中文 URL 编码 3 倍膨胀）并复用同源与会话 CSRF 校验；敏感信息扫描跳过合法图片 base64 载荷；字数统计、摘要提取与检索片段剥离 `data:` URI；正文图片增加自适应 `height: auto` 样式。
- 补齐渲染、脱敏扫描、元数据、后台上传/设置/暂存/上架、升级重渲染禁图、引用式展开超限、多字节边界编辑与截断拒绝、CLI、MCP、Worker（`422` 返工 vs `400` 禁图不重试）、简报回归测试；代码实施阶段同步升级小版本（`v1.59.1` → `v1.60.0`）并更新相关文档。

### 2.2 明确非目标（范围红线）

- **不引入**独立图片文件上传、磁盘/对象存储、图片关联表、引用计数或垃圾回收机制（仅在既有 `versions` 表追加单列布尔资格标记，不新建图片相关表）。
- **不放宽** CSP 到任何外部域名（`img-src` 严格保持 `'self' data:`）。
- **不支持** `image/svg+xml` data URI 或内联 `<svg>` 标签。
- **不开放** MCP、Worker 执行器、CLI（`/api/v1/publish`）或科技资讯简报的内联图片上传能力，也不修改 `discuss/worker.py` 或执行器通信协议。
- **不新增**前端图片压缩器、拖图转 base64 富文本编辑器或批量图片管理面板（作者直接上传含 data URI 的 Markdown 即可）。
- **不改造**「报告再次审议」提交快照逻辑；含内联图片的报告若人工触发再次审议，执行器回传的终稿仍受 Worker 入口禁图约束（在文档与风险节明确告知）。

---

## 3. 现状与约束

### 3.1 相关模块与当前数据流

- **CSP 与上传传输层（`src/app.js`、`src/config.js`、`src/views/admin.js`）**：
  - `buildCsp()` 已设置 `img-src 'self' data:`，无需改动。
  - `config.maxUploadMB` 默认 `15`（测试中常用 `5`），Fastify `bodyLimit` 与 `@fastify/formbody` 为 `maxUploadMB * 1.4`，`@fastify/multipart` 已设置 `fileSize: maxUploadMB * 1 MiB`，但**未显式设置 `fieldSize`**（busboy 默认仅 1 MB），导致后台「粘贴 Markdown」提交超过 1 MB 的含图文档会在进入路由前被截断。
  - `POST /admin/upload` 当前直接读取 `part.value`，未检查 `part.valueTruncated`，可能将超限粘贴的前缀当作完整原文建稿。
  - `src/views/admin.js` 的审核原文表单（`POST /admin/drafts/:id/content`）当前使用 `application/x-www-form-urlencoded`，中文等 UTF-8 多字节字符经百分号编码会膨胀至 3 倍；当 `MAX_UPLOAD_MB = 5` 时，一篇接近 5 MiB、含大量中文与一张小图的合法报告可以上传，但其 URL 编码表单会超过 `maxUploadMB * 1.4`（7 MiB）的 `bodyLimit` 而无法保存修改。
- **Markdown 渲染与过滤（`src/lib/markdown.js`）**：
  - `MarkdownIt` 启用 `html: true`，且支持成对 `en`/`zh` 围栏递归渲染（`biInner`）。引用式图片可在小于 5 MB 的原文中被重复引用多次，若仅在 HTML 拼装后才过滤，会先产生大量字符串与内存分配。
  - `sanitize-html` 当前 `allowedSchemes: ['http', 'https', 'mailto']` 统一作用于 `['href', 'src']`，因此合法 `data:image/png;base64,...` 也会被剥离 `src`。
  - 简报链路调用 `renderMarkdown(md, { removeImages: true })` 并经 `src/services/briefings.js` 二次 `sanitizeHtml` 剔除 `img`，天然屏蔽所有图片。
- **报告写入口、重渲染与草稿流（`src/server.js`、`src/services/store.js`、`src/services/report-publish.js`、`src/services/topics.js`）**：
  - 所有报告写入均经 `store.createDraft` → `store.commitDraft` → `insertVersion`（`renderForReader`），并按 `origin` 区分来源：`'web'`（后台上传/暂存修改）、`'api'`（CLI）、`'mcp'`（报告发布 MCP）、`'topic'`（议题与翻译解读终稿）。
  - 升级前旧版 CLI 等非后台入口已可将含合法 `data:` URI 的 Markdown 写入 `versions.content`（旧渲染器仅剥离 HTML `src`），且 `src/server.js` 启动时会调用 `store.rerenderStale()`；若不将渲染资格随版本持久化，升级重渲染会把这批未经后台校验的历史图片放行到前台。
  - 后台可在线编辑草稿（`store.updateDraftContent`）、预览草稿（`GET /admin/drafts/:id/preview`）、暂存上线（`store.promoteVersion`）、恢复历史版本（`store.restoreVersion`）及切换上架状态（`store.setStatus`）。其中 `store.setStatus` 当前直接切换 `reports.status`，未对当前版本做策略复核。
- **执行器完成回调协议（`discuss/worker.py`、`src/routes/topics.js`、`src/app.js`）**：
  - `discuss/worker.py:8157` 对翻译解读 `/internal/worker/topics/:id/complete` 返回的任何 HTTP `422` 都会生成反馈并进入下一轮模型调用（消耗 `INTERP_MAX_ATTEMPTS` 格式修订次数与模型额度），而对其他 4xx（如 `400`）则直接抛出中止并上报 `/fail`。
  - `src/app.js:443` 通用错误处理对 `/api/`、`/internal/` 仅序列化 `{ error }`，会丢弃 `UserError.code`；只有翻译解读路由专门序列化了格式校验 `422`。
- **敏感扫描与元数据（`src/lib/scanner.js`、`src/lib/meta.js`）**：
  - `scan()` 对全文执行 13 条内置规则及自定义关键词/正则；若不排除合法图片 base64 载荷，数 MB 随机字符易触发手机号/银行卡/短关键词误报，且脱敏替换会破坏图片编码。
  - `countWords()` 仅排除围栏代码块，未排除 `data:` URI，会把单张 1 MB 图片的 base64 计成数万字。
  - `store.snippet()` 直接在 `v.content` 上子串检索，短 ASCII 查询词可能命中 base64 并展示乱码。

### 3.2 约束与安全边界

- **数据库、内存与备份体积**：SQLite 单库（`data/site.db`）同时保存 `versions.content`（Markdown）与 `versions.html`（渲染缓存）。不仅需约束原文 UTF-8 字节数，还必须防**引用式图片展开放大**——一篇低于 5 MB 的报告若定义 1 张近 1 MB 图片并在正文反复引用数十次，渲染阶段可能在 `versions.html` 与内存中放大至数十 MB。因此在写入口与渲染层均须按实际出现次数约束累计展开图片体积。
- **反绕过与资格持久化原则**：绝不能只在前端或单次上传路由校验；必须在写入口、上架状态切换、非后台入口、渲染层四处形成闭环，并通过 `versions.allow_data_images` 持久化版本渲染资格（默认 `0` Fail-Closed），确保升级重渲染与派生版本流转均不越权解锁旧版或非后台来源的图片；且在草稿提交、暂存上线与首次/重新上架时按**当前最新设置**复核。
- **零误伤代码块**：技术报告正文经常在围栏代码块或行内代码中讨论 `data:image/svg+xml` 或 HTML 示例；检测逻辑必须基于 Markdown/HTML 语法结构识别真实图片元素，严禁对全文做粗暴子串正则拦截。
- **权限与鉴权边界**：配置修改与正文编辑路由均挂载在既有后台 `admin` 插件下，自动复用管理员会话、`sameOrigin` 校验、会话绑定 CSRF 令牌及 `ADMIN_ALLOWED_IPS` 白名单。

---

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 配置项 | 对应测试文件 |
|---|---|---|---|
| **拟新增** | `src/lib/inline-images.js` | `ALLOWED_IMAGE_MIMES`、`INLINE_IMAGE_DEFAULTS`、`parseDataImageUri`、`inspectMarkdownInlineImages`、`validateInlineImagePolicy`、`maskSafeImageBase64` | `test/inline-images.test.js`（拟新增） |
| 已有 | `src/db.js` | `MIGRATIONS` 新增 v29（`versions.allow_data_images` 默认 `0`） | `test/app.test.js`、`test/inline-images.test.js` |
| 已有 | `src/lib/markdown.js` | `RENDER_REV`（10→11）、`renderMarkdown`、`md.renderer.rules.image` / `biInner`（构造 HTML 前有界剥离）、`SANITIZE`（`img[src]` 协同复核与兜底） | `test/markdown.test.js` |
| 已有 | `src/lib/scanner.js` | `scan`（扫描时屏蔽合法图片 base64 载荷区间，保持偏移与行列号精确） | `test/scanner.test.js` |
| 已有 | `src/lib/meta.js` | `countWords`、`plainText`（排除 `data:` URI 污染字数与摘要） | `test/meta.test.js` |
| 已有 | `src/services/store.js` | `inlineImagePolicy`、`saveInlineImagePolicy`、`createDraft`、`updateDraftContent`、`commitDraft`、`insertVersion`、`draftFromStaged`、`promoteVersion`、`setStatus`、`restoreVersion`、`applyRescan`、`renderForReader`、`rerenderStale`、`snippet` | `test/app.test.js`、`test/inline-images.test.js` |
| 已有 | `src/services/report-publish.js` | `publishInterpretationReport`（MCP 与翻译解读共用的建稿前禁图校验） | `test/report-mcp.test.js` |
| 已有 | `src/services/topics.js` | `complete`（执行器回传终稿入库前禁图校验，抛 400 `INLINE_IMAGE_NOT_ALLOWED`） | `test/topics.test.js` |
| 已有 | `src/routes/topics.js` | `detailPage`、`/admin/topics/:id`（渲染 `result_md` 时显式 `allowDataImages: false`）、`/internal/worker/topics/:id/complete`（禁图走 400、保留原有 422 格式返工） | `test/topics.test.js`、`test/worker.test.js` |
| 已有 | `src/routes/report-mcp.js` | `publishTool`（复用 `publishInterpretationReport` 返回结构化 `inline_image_not_allowed` 错误） | `test/report-mcp.test.js` |
| 已有 | `src/app.js` | `multipart` 注册（补齐 `fieldSize` 含换行余量）、通用错误处理保留 `UserError.code`、`POST /admin/upload`（校验 `valueTruncated` 与规范化上限）、`POST /admin/drafts/:id/content`（支持 `multipart/form-data` + 同源/CSRF + 截断拒绝）、`GET /admin/drafts/:id/preview`、`GET /admin/settings`、`POST /admin/settings/inline-images`（拟新增）、`POST /api/v1/publish` | `test/app.test.js` |
| 已有 | `src/views/admin.js` | `uploadPage`（展示当前内联图片限制提示）、`draftReviewPage`（编辑原文表单改 `enctype="multipart/form-data"`）、`settingsPage`（新增 `#inline-images` 配置分区与目录项）、`AUDIT_LABEL` | `test/app.test.js` |
| 已有 | `public/css/site.css` | `.prose img` 响应式排版样式（`max-width: 100%; height: auto`） | 人工多视口核验 |
| 已有（仅回归验证） | `src/services/briefings.js` | `normalizeBriefingInput`（确认 `removeImages: true` 继续完整剥离 `data:` 图片） | `test/briefings.test.js` |

### 4.2 总体校验与数据流

```mermaid
flowchart TB
  W["后台手工上传/粘贴<br/>/admin/upload (origin=web)"] --> V1{"写入口统一校验<br/>MIME/魔数/单张/原文/展开体积"}
  O["CLI / MCP / Worker / 议题送审<br/>(origin=api|mcp|topic)"] --> V2{"非后台入口拦截<br/>含 data: 图片即拒绝"}
  V2 -- "含内联图片" --> R0["拒绝 400（保留业务 code）<br/>不建草稿、不入库、不触发返工"]
  V2 -- "无内联图片" --> OK0["走原流程"]
  V1 -- "非法/截断/超单张/超原文或展开上限" --> R1["拒绝 400/413<br/>明确错误信息"]
  V1 -- "合法" --> D["待审稿 drafts<br/>(编辑/提交/暂存上线/状态上架前按最新配置复核)"]
  D --> RN["渲染层 renderMarkdown<br/>构造 HTML 前按次数有界剥离 + sanitize-html 兜底"]
  RN --> DB[("versions.content + html + allow_data_images<br/>不可变版本与渲染资格持久化")]
```

### 4.3 核心契约设计

#### 4.3.1 内联图片格式、魔数与大小口径（`src/lib/inline-images.js`）

1. **识别范围（零代码块误伤）**：
   - 使用专用 `MarkdownIt({ html: true })`（覆写 `validateLink` 使 Markdown 语法中的任意 `data:` URL 都进入 `image` token 而非静默降级为纯文本）执行 `parse` 遍历 token 树（先剥离 front matter），递归检查成对 `en`/`zh` 双语围栏内部，自然跳过普通围栏代码块与行内代码。
   - 同时检查 `html_block` 与 `html_inline` 中的 `<img ...>` 元素（解码 HTML 实体与属性引号），捕获大小写混合、单引号/无引号、实体混淆（如 `&#100;ata:`）及引用式定义（`[ref]: data:...`）。
   - `inspectMarkdownInlineImages` **仅遍历 token 树、不调用 `renderer.render`**（引用式图片各 token 在内存中共享同一 `src` 字符串引用，避免构造 HTML 时的放大内存分配）。
2. **严格白名单与魔数校验（`parseDataImageUri`）**：
   - 仅接受 `data:<mime>;base64,<payload>` 结构（忽略协议与 MIME 大小写）；拒绝缺少 `;base64,`（如 URL 编码 SVG）、含多余自定义参数、空载荷或非法 base64 字符的 URI。
   - MIME 白名单严格限定 4 项：`image/png`、`image/jpeg`、`image/webp`、`image/gif`；`image/svg+xml` 及其他所有类型一律判为非法（错误码 `unsupported_mime`）。
   - 解码前 16 个 base64 字符（最多 12 字节）校验文件头魔数与声明 MIME 一致，阻断 `data:image/png;base64,<svg>` 类 MIME 伪造（错误码 `invalid_magic`）：
     - `image/png`：`89 50 4E 47 0D 0A 1A 0A`
     - `image/jpeg`：`FF D8 FF`
     - `image/gif`：`GIF87a` 或 `GIF89a`
     - `image/webp`：偏移 0 为 `RIFF` 且偏移 8 为 `WEBP`
3. **大小计算口径（单张 + 原文 + 累计展开三重约束）**：
   - **单张图片大小**：按 base64 **解码后的实际二进制字节数**计算（`floor(len * 3 / 4) - padding`），与用户本地图片文件大小直观一致；超过 `maxImageBytes` 时拒绝（错误码 `inline_image_too_large`，提示第几张图、实际大小与当前上限）。
   - **文档原文总大小**：当文档包含至少 1 张 `data:` 图片时，校验**整篇 Markdown 原文的 UTF-8 字节数**（`Buffer.byteLength(markdown, 'utf8')`）不超过 `maxDocBytes`（错误码 `document_too_large`，约束 `versions.content` 与输入体积）。不含任何 `data:` 图片的纯文本文档不受此项新增拦截影响，保持 100% 向下兼容。
   - **累计展开图片体积**：按图片**实际出现次数**（含引用式重复引用与双语围栏内部）累计所有 `data:` 图片 URI 的 UTF-8 字节数 `expandedImageBytes`，要求 `expandedImageBytes <= maxDocBytes`（与文档总上限复用同一后台配置，默认 5 MB）。当原文 `docBytes <= maxDocBytes` 但重复引用导致 `expandedImageBytes > maxDocBytes` 时，写入口直接拒绝（错误码 `expanded_images_too_large`，提示出现次数、累计展开大小与当前上限），彻底封堵引用式展开内存/存储放大攻击。

#### 4.3.2 后台配置存储与校验契约

- **存储方式**：复用 SQLite 已有 `meta` 表，键名 `inline_image_policy`，JSON 值如下（无独立配置表；版本资格仅在 `versions` 表追加 v29 单列）：

```json
{ "maxImageKB": 1024, "maxDocKB": 5120 }
```

- **默认值与边界**：
  - `maxImageKB`：默认 `1024`（1 MB），允许整数范围 `64`–`10240`（64 KB–10 MB）。
  - `maxDocKB`：默认 `5120`（5 MB），允许整数范围 `256`–`min(15360, floor(config.maxUploadMB * 1024))`（当部署 `MAX_UPLOAD_MB` 较小时自动以传输上限封顶，防止配置出无法上传的虚高值）。
  - **跨字段不变量**：强制 `maxImageKB <= maxDocKB`；非正整数、小数、越界或单张大于总上限时，抛出 `UserError(400)` 并回显明确原因，不写入数据库。
- **即时生效与审计**：
  - `POST /admin/settings/inline-images`（复用后台会话 + `sameOrigin` + CSRF 校验）调用 `store.saveInlineImagePolicy()`，写入 `meta` 并记入审计（`action: 'settings.inline-images'`），重定向 `303` 至 `/admin/settings#inline-images`。
  - 每次建稿、编辑、提交、暂存上线、首次/重新上架、草稿预览与版本渲染均实时读取 `store.inlineImagePolicy()`，无需重启即可生效；保存配置**不触发**存量报告全量重渲染，避免调低配置时引发启动/请求风暴或意外破坏一直处于已上架状态的存量报告。

#### 4.3.3 各入口校验矩阵与失败路径

| 入口 | 校验位置 | 策略 | 失败响应 / 行为 |
|---|---|---|---|
| 后台上传/粘贴 `POST /admin/upload` | 路由 multipart 解析 + `store.createDraft({ origin: 'web' })` | 先校验会话 `_csrf`（`403`），检查字段 `part.valueTruncated` 与规范化（`\r\n`→`\n`）后 UTF-8 字节数不超过 `maxUploadMB`（`413` 拒绝，绝不接收截断前缀）；合法后再校验 MIME/魔数/单张/原文总上限/展开累计上限 | 单文件或粘贴失败重定向 `/admin/upload` 并闪现红条错误，不建草稿；多文件时合法文件正常建稿，非法文件汇总至警告提示 |
| 后台编辑待审稿 `POST /admin/drafts/:id/content` | 路由 multipart/表单解析 + `store.updateDraftContent` | 表单改用 `multipart/form-data`（兼容原有 URL 编码小体量请求），复用 `sameOrigin` 并校验会话 `_csrf`、`part.valueTruncated` 与 `maxUploadMB` 字节上限；按草稿资格 `draftAllowsDataImages(d)` 校验（有资格按最新配置含展开体积，无资格拒绝含图） | `400/413/403` `UserError`，重定向回审核页并闪现错误，不覆盖原草稿 |
| 后台提交待审稿 `POST /admin/drafts/:id/commit` | `store.commitDraft`（事务内、落库前） | 按 `draftAllowsDataImages(row, savedMeta)` 与**当前最新配置**复核脱敏后正文（含展开体积），写入新版本 `allow_data_images = allow ? 1 : 0`；若内容与旧版本一致但旧版 `allow_data_images === 0` 且本次 `allow === true` 且含图，不跳过建版而生成授予 `1` 的新版本 | `400` `UserError`，事务回滚、草稿保留不删，管理员可编辑后重交 |
| 后台暂存修改 `POST /admin/versions/:id/edit` | `store.draftFromStaged` → `createDraft({ origin: 'web' })` | 在草稿 `meta.allowDataImages` 显式继承 `Boolean(v.allow_data_images)`，仅对 `allow_data_images === 1` 的暂存版本传 `skipImageValidation: true` 放行拉稿；无资格版本仍保持无资格 | 拉出草稿供编辑；无资格草稿编辑/提交含图仍被拒绝，有资格草稿提交需满足最新配置 |
| 暂存版本上线 `POST /admin/versions/:id/promote` | `store.promoteVersion`（事务内、切换当前版本前） | 保留 `v.allow_data_images`：仅当其为 `1` 时按最新配置复核（含展开体积）并以 `allowDataImages: true` 重渲染；为 `0` 时保持 `allowDataImages: false` | 复核失败抛 `409` `UserError`（提示点「修改」调整图片后再上线），事务回滚 |
| 报告上架切换状态 `POST /admin/reports/:id/status`（含 `POST /api/v1/reports/:slug/status`、`POST /admin/topics/:id/publish`） | `store.setStatus`（事务内、更新状态前） | 当目标为 `'published'` 且原状态非 `'published'`（含**首次上架 `draft → published`** 与**下架后重新上架 `unpublished → published`**），且当前版本 `allow_data_images === 1` 时，按**当前最新配置**复核当前版本（MIME/魔数/单张/原文/展开体积） | 复核失败抛 `409` `UserError`（明确报错并指引上传合规新版本或调整设置），事务回滚、保留原状态与 `published_at` |
| CLI 发布 `POST /api/v1/publish` | `store.createDraft({ origin: 'api' })` | 禁止含内联 `data:` 图片 | HTTP `400` `{ error: '...', code: 'INLINE_IMAGE_NOT_ALLOWED' }`，不建草稿、不发布 |
| 报告发布 MCP `POST /mcp/reports` | `publishInterpretationReport` + `store.createDraft({ origin: 'mcp' })` | 禁止含内联 `data:` 图片 | MCP 工具错误 `isError: true`，`error.code = 'inline_image_not_allowed'`，不建草稿、不发待审通知 |
| Worker 回传 `POST /internal/worker/topics/:id/complete` | `topics.complete`（`beforeCommit` 之前、写 `result_md` 之前） | 禁止含内联 `data:` 图片 | HTTP **`400`** `{ error: '...', code: 'INLINE_IMAGE_NOT_ALLOWED' }`，事务回滚不写 `result_md`、不建草稿、不发通知；不触发 `422` 格式返工重试 |
| 议题终稿送审 `POST /admin/topics/:id/publish` | `store.createDraft({ origin: 'topic' })` | 兜底禁止含内联 `data:` 图片（防历史遗留 `result_md`） | `400` `UserError`，闪现错误，不建草稿 |
| 简报 HTTP/MCP | `src/services/briefings.js`（既有） | `removeImages: true` + 二次过滤剔除 `img` | 保持既有剥离行为，零变更 |

> **关键不变量 1（暂存版本死锁防护与资格隔离）**：若管理员在较高上限时暂存了含 2 MB 图片的版本（`allow_data_images = 1`），调低上限为 1 MB 后直接「上线」会被 `promoteVersion` 拒绝；`draftFromStaged` 继承 `meta.allowDataImages: true` 并以 `skipImageValidation: true` 允许拉稿，而 `updateDraftContent` 与 `commitDraft` 仍按最新配置严格校验，既防死锁又无绕过。反之，来自再审议或升级前遗留的 `allow_data_images = 0` 暂存版本，即使点「修改」也只继承 `meta.allowDataImages: false`，绝不凭空获得内联图资格。
>
> **关键不变量 2（首次上架与重新上架的统一复核口径）**：对 `draft → published`（首次上架）与 `unpublished → published`（下架后重新上架）统一按**当前最新生效配置**复核当前版本。这既封堵“提交时不勾选上架、调低上限后再点上架”，也封堵“先下架已公开报告、提交超限新版本、调低上限后再重新上架”的组合绕过，且无需额外增加按版本记录“曾公开”的数据库列；一直保持 `published` 状态的存量版本不受后台改配置后的自动拦截。

#### 4.3.4 版本渲染资格持久化（v29）与渲染层双保险契约

1. **版本渲染资格持久化与继承契约（`src/db.js` v29 + `src/services/store.js`）**：
   - `src/db.js` 追加迁移 **v29**：在 `versions` 表新增 `allow_data_images INTEGER NOT NULL DEFAULT 0 CHECK(allow_data_images IN (0, 1))`。所有存量历史版本（含旧版 CLI / MCP / 议题 / 旧后台版本）默认 `0`（禁用）。
   - `store.renderForReader(content, report, { allowDataImages = false } = {})` 默认 `false`（Fail-Closed）。
   - `store.rerenderStale()` 查询 `v.allow_data_images` 并显式传入 `allowDataImages: Boolean(row.allow_data_images)`；升级自动重渲染、`saveHistoryRules` / `setReportHistory` 重渲染及 `node src/tasks.js rerender` 均严格保持旧版本禁图状态。
   - **全路径资格继承口径**：
     - `commitDraft`：仅当 `draftAllowsDataImages(row, savedMeta)` 为真（`origin === 'web'` 且未显式置 `meta.allowDataImages === false`）时写入 `allow_data_images = 1`，否则写入 `0`。
     - `draftFromStaged`：将 `Boolean(v.allow_data_images)` 写入草稿 `meta.allowDataImages`。
     - `promoteVersion`：保持 `v.allow_data_images` 不变，并按其布尔值调用 `renderForReader`。
     - `restoreVersion`：恢复生成的新版本严格继承被恢复版本的 `Boolean(v.allow_data_images)` 并按当前配置渲染（历史 `0` 恢复后仍为 `0`）。
     - `applyRescan`：脱敏生成的新版本严格继承原当前版本的 `Boolean(v.allow_data_images)`。

2. **渲染层双保险与构造 HTML 前有界剥离（`src/lib/markdown.js`）**：
   - `renderMarkdown(source, opts = {})` 新增参数 `allowDataImages`（布尔，缺省 `false`，仅显式传入 `true` 且 `!opts.removeImages` 时才允许合规 `data:` 图片）与 `imageLimits`（`{ maxImageBytes, maxDocBytes }`，缺省默认 1 MB / 5 MB）。
   - **构造 HTML 前拦截与有界剥离**：`md.parse` 后在 `md.renderer.rules.image` 及双语围栏 `biInner` 间共享同一可变预算状态 `{ allowDataImages, docTooLarge, maxImageBytes, maxDocBytes, usedBytes, strippedImages, uriCache }`。渲染每个 `image` token 前先对 `data:` URI 做校验（同一 URI 命中 `uriCache` 时 O(1) 复用校验结果）：若禁图、原文 `docTooLarge`、非法 MIME/魔数、单张超限、或 `usedBytes + uriBytes > maxDocBytes`，**直接返回 `''` 并递增 `strippedImages`**，绝不拼接超限 URI 字符串，将内存与输出 HTML 体积严格约束在 O(`maxDocBytes`)；合法且在预算内则先累加 `usedBytes` 再调用 `defaultImage`。
   - **`sanitize-html` 纵深防御协同**：`allowedSchemes` 严格保持 `['http', 'https', 'mailto']`（确保 `a[href]` 永不接受 `data:`）；仅当 `allowDataImages` 为真时启用 `allowedSchemesByTag: { img: ['http', 'https', 'data'] }`。对直接嵌入正文的原始 HTML `<img>`（含 `&#100;ata:` 实体混淆）共用同一预算对象执行相同的 MIME/魔数/单张/累计展开预算校验与剥离，同时通过内部一次性标记（或预算去重）避免对已经 `md.renderer.rules.image` 计费的 Markdown 图片重复计费；对任何异常情况一律剥离并累加 `strippedImages`，绝不抛出未捕获异常导致启动重渲染崩溃。
   - **各渲染调用点显式配置**：
     - `store.renderForReader`：传 `{ allowDataImages: Boolean(allowDataImages), imageLimits: inlineImagePolicy() }`。
     - `GET /admin/drafts/:id/preview`：传 `{ allowDataImages: store.draftAllowsDataImages(draft), imageLimits: store.inlineImagePolicy() }`。
     - `src/routes/topics.js` 渲染 `t.result_md`（前台详情与后台详情）：传 `{ allowDataImages: false }`。
     - `RENDER_REV` 由 `10` 升至 `11`。

#### 4.3.5 敏感扫描、元数据与上传/编辑传输协同

- **上传与编辑传输防截断、防膨胀（`src/app.js`、`src/views/admin.js`）**：
  - `@fastify/multipart` 补充 `limits.fieldSize: Math.ceil(config.maxUploadMB * 1024 * 1024 * 1.1)`（预留约 10% 仅用于吸收浏览器 `<textarea>` 提交 `\r\n` 换行符造成的体积微增，防止合法接近 `maxUploadMB` 的粘贴/编辑请求被底层误截断）。
  - `src/views/admin.js` 的 `draftReviewPage` 编辑原文表单（`/admin/drafts/:id/content`）加上 `enctype="multipart/form-data"`，以 UTF-8 原始字节 1:1 传输，避免 `application/x-www-form-urlencoded` 对中文等非 ASCII 字符做百分号编码造成 3 倍膨胀而撞上 `maxUploadMB * 1.4` 的 `bodyLimit`。
  - `POST /admin/upload` 与 `POST /admin/drafts/:id/content` 统一在 multipart 读取后先校验会话 `_csrf`（表单字段或 `x-csrf-token` 头，复用 `admin` 插件 `sameOrigin` 钩子），再显式拒绝 `part.valueTruncated`（以及文件 part 的 `part.file.truncated`），并在统一 `\r\n`→`\n` 规范化后复核 `Buffer.byteLength(text, 'utf8') <= config.maxUploadMB * 1024 * 1024`，超限或截断一律抛出 `413 UserError`（绝不把截断前缀当作原文建稿或改稿）。`/admin/drafts/:id/content` 同时保留对既有 URL 编码表单的兼容分支。
- **保留业务错误码（`src/app.js`）**：`app.setErrorHandler` 对 `/api/` 与 `/internal/` 在 `err instanceof UserError && status < 500 && err.code` 时在 JSON 响应中保留 `code: err.code` 字段（仅透出显式设置的业务错误码，不改变 `status >= 500` 的通用脱敏错误响应）。
- **`src/lib/scanner.js`**：在 `scan()` 开始处调用 `maskSafeImageBase64(src)` 生成等长空格替换后的扫描副本（仅屏蔽符合白名单 MIME 的 `;base64,` 载荷区，不屏蔽 `alt`/标题/正文及非白名单 `data:` URI），regex 在副本上运行、命中文本与上下文仍从原文切片，保持偏移 `start/end` 与行号列号 100% 精确，彻底避免 base64 误报、损坏图片及性能退化。
- **`src/lib/meta.js` 与 `store.snippet`**：`countWords` 与 `plainText` 剔除 `data:` URI；`store.snippet` 在检索前剔除 `data:image/...;base64,...` 载荷，防止字数虚高与搜索片段乱码。
- **前端展示样式（`public/css/site.css`）**：在 `.prose` 排版规则补充 `.prose img { max-width: 100%; height: auto; border-radius: var(--radius); }`，避免设置 `width` 属性或大图在窄屏下变形溢出。

---

## 5. 测试与验收

### 5.1 验收条件映射矩阵

| # | Issue #213 验收条件 | 验证方式 | 归属 |
|---|---|---|---|
| 1 | 后台手工上传的报告支持内联 `data:` 图片，且单张/文档大小受配置限制 | `test/inline-images.test.js` + `test/app.test.js`：通过 `/admin/upload`（文件上传与粘贴两种方式）提交含 PNG/JPEG/WebP/GIF data URI 报告（含接近 5 MiB 的多字节中文报告）→ 预览、编辑与上架后 `/r/:slug` 包含 `<img src="data:image/..." loading="lazy">`，历史版本回滚后图片完整无 404；旧版 CLI 存量数据（`allow_data_images = 0`）经升级重渲染后仍禁用图片 | CI 自动测试 |
| 2 | 超过单张或文档总上限时，发布被拒绝并给出明确错误 | `test/inline-images.test.js` + `test/app.test.js`：验证超单张上限、多图累计导致文档超总上限、**引用式重复引用导致原文合规但展开体积超限**、建稿后调低配置再 `commitDraft` / `promoteVersion` / `setStatus`（首次上架与重新上架）均被拒绝并保留原状态；超限粘贴（含 `valueTruncated`）被 `413` 拒绝且零建稿；`test/markdown.test.js` 验证渲染层构造 HTML 前有界剥离超限图 | CI 自动测试 |
| 3 | 非白名单 MIME（含 `svg+xml`）被拒绝或剥离 | `test/inline-images.test.js` + `test/markdown.test.js`：覆盖 `image/svg+xml`（base64 与非 base64）、`image/bmp`、`text/html`、伪造 MIME（PNG 头配 SVG 内容）、HTML 实体混淆 `<img src="&#100;ata:...">`、引用式图片、`a[href="data:..."]` 均被写入口拒绝、渲染层剥离；同时验证围栏代码块与行内代码中的 `data:image/svg+xml` 示例不被误拒 | CI 自动测试 |
| 4 | MCP/Worker 等其他入口含内联图片时被拒绝或剥离，不进入发布链路 | `test/report-mcp.test.js`（`publish_interpretation_report` 返回 `inline_image_not_allowed` 且零草稿/零通知）、`test/topics.test.js`（`/internal/worker/topics/:id/complete` 返回 HTTP `400` + `INLINE_IMAGE_NOT_ALLOWED` 并回滚，`/admin/topics/:id/publish` 兜底拒绝，详情页渲染 `allowDataImages: false` 剥离）、`test/worker.test.js`（验证 `discuss/worker.py` 遇 `400` 禁图直接 `/fail` 不再调用模型，原有 `422` 格式校验仍可返工）、`test/app.test.js`（`/api/v1/publish` 返回 `400` + `INLINE_IMAGE_NOT_ALLOWED`）、`test/briefings.test.js`（简报继续剥离 `data:` 图片） | CI 自动测试 |
| 5 | 后台设置页可配置单张与文档总上限，配置即时生效 | `test/app.test.js`：`GET /admin/settings` 展示当前值；`POST /admin/settings/inline-images`（含 CSRF/非法值/单张大于总上限/超过 `maxUploadMB` 校验）更新后，无需重启立即影响下一次上传、编辑、提交、上架与渲染，并写入 `settings.inline-images` 审计日志 | CI 自动测试 |
| 6 | 相关渲染/发布/设置回归测试通过 | 全量 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；另验证 CSP 头保持 `img-src 'self' data:`、脱敏扫描不误伤合法图片、字数统计不被 base64 膨胀 | CI 自动测试 |

### 5.2 CI 自动测试项 vs 合并前人工实机核验项

#### CI 自动测试项（`npm test` 与 `npm run check:pre-merge`）

1. **新增 `test/inline-images.test.js`**：单元测试 `parseDataImageUri`（4 种合法魔数、大小写、padding、非法 base64、伪造魔数、`svg+xml`、非 base64）、`inspectMarkdownInlineImages`（标准 Markdown、引用式、**引用式重复引用原文合规但展开超限**、原始 HTML、实体编码、`en`/`zh` 双语围栏内图片、代码块/行内代码免误报、单张与文档总上限精确边界）、`validateInlineImagePolicy` 与 `maskSafeImageBase64`。
2. **更新 `test/markdown.test.js`**：合法 4 种 MIME `data:` 图片（仅在 `allowDataImages: true` 时）保留且带 `loading="lazy"`；默认 `allowDataImages` 缺省或 `false` 时剥离；`svg+xml` / 伪造魔数 / 超单张 / 超文档总上限 / **引用式重复引用在构造 HTML 前按预算有界剥离（保留预算内前 N 张、剥离溢出项且 `strippedImages` 准确）** 均通过；`a[href="data:..."]` 仍被剥离；双语对照块内图片同样受预算约束。
3. **更新 `test/scanner.test.js` 与 `test/meta.test.js`**：验证含内联图片的 Markdown 脱敏扫描不误报/不损坏图片，且图片外的真实敏感信息仍正常命中且行列号精确；`countWords` 与 `extractMeta` 不受 base64 膨胀影响。
4. **更新 `test/app.test.js`**：端到端覆盖：
   - `/admin/settings/inline-images` 配置读写与即时生效；
   - `/admin/upload` 文件与粘贴上传（含 >1 MB 粘贴）、**超限粘贴触发 `valueTruncated`/字节超限被 `413` 拒绝且零建稿**；
   - **接近 `maxUploadMB`（如 `5`）且含大量多字节中文与合法小图的报告经 `multipart/form-data` 完成 `/admin/drafts/:id/content` 编辑保存（含合法/非法 CSRF 与跨源校验）并提交上线**；
   - **旧版 CLI 存量版本（`allow_data_images = 0`、`render_rev < RENDER_REV`）在升级执行 `rerenderStale()` 与 `rerenderReports()` 后前台仍剥离内联图**；`draftFromStaged`、`restoreVersion`、`applyRescan` 对 `allow_data_images` 为 `0` 与 `1` 的精确继承，以及后台手工重传相同含图文档可生成 `1` 的新版本；
   - 审核编辑/预览/提交/暂存修改/暂存上线/版本回滚、调低上限后的拦截与死锁解锁路径、**未勾选上架建库后调低上限再调 `POST /admin/reports/:id/status` 首次上架（以及下架后重新上架）被 `409` 拒绝且保留原状态并给出编辑指引**；
   - `/api/v1/publish` 拒绝含图并返回 HTTP `400` + `code: 'INLINE_IMAGE_NOT_ALLOWED'`、CSP 响应头回归。
5. **更新 `test/report-mcp.test.js`、`test/topics.test.js`、`test/worker.test.js`、`test/briefings.test.js`**：
   - `test/topics.test.js`：验证翻译解读/普通讨论/再审议 `/internal/worker/topics/:id/complete` 含图均返回 HTTP **`400`** + `code: 'INLINE_IMAGE_NOT_ALLOWED'` 且不落库/不建草稿，而无图围栏错误仍返回 `422` + `INTERPRETATION_FORMAT_INVALID`；验证 `/admin/topics/:id/publish` 兜底拒绝与详情页禁图渲染。
   - `test/worker.test.js`：驱动 `discuss/worker.py` 对接真实站点路由，验证 `422` 格式错误仍可进入第 2 次模型调用返工通过，而 `400` 禁图在第 1 次调用后直接 `/fail`（不重试、不耗额外模型额度、不入库）。
   - `test/report-mcp.test.js` 与 `test/briefings.test.js`：覆盖 MCP 拒绝与简报剥离。

#### 合并前人工实机核验项

1. **真实浏览器与多视口渲染核验（亮/暗色主题、桌面端与手机窄屏）**：通过后台 `/admin/upload` 分别以拖拽 `.md` 与粘贴文本上传含真实 PNG/JPEG/WebP/GIF（含 ~900 KB 大图、多图总计 ~4.5 MB）的报告，在 Chrome 核验图片正常加载、无 CSP 控制台报错、窄屏不横向溢出、版本切换与历史版本回滚均无破图。
2. **后台设置页、审核编辑与上传页交互体验核验**：在 `/admin/settings#inline-images` 调整上限并提交非法值，核验表单校验、闪现提示与审计记录展示；在 `/admin/drafts/:id` 编辑接近 5 MiB 的中文含图草稿并保存；在 `/admin/upload` 验证超限文件、超限粘贴与含 SVG 文件的错误文案清晰可读。
3. **5 MB 边界文档与数据库备份耗时/体积实测**：在测试实例上传一篇接近 5 MB 的含图报告，实测上传、敏感扫描、审核页加载、渲染耗时及 `VACUUM INTO` 手动备份耗时与备份文件增量是否在可接受范围内。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解措施

| 风险 / 失败模式 | 影响 | 缓解措施 |
|---|---|---|
| 恶意构造伪装 PNG/JPEG 头的畸形载荷或超大 base64 | 浏览器解码异常或绕过单张大小限制 | 写入口与渲染层双端校验标准 base64、真实解码字节数与 4 类魔数；CSP 禁止外链与内联脚本，且仅 `img[src]` 放行 `data:` |
| 引用式图片重复引用导致原文合规但 HTML 展开膨胀 | 内存暴涨、SQLite 与备份体积失控 | 写入口按 token 出现次数统计 `expandedImageBytes <= maxDocBytes` 拒绝；渲染层在构造 HTML 前按预算有界剥离超限图 |
| 升级重渲染把旧版 CLI/非后台入口遗留的图片放行到前台 | 绕过入口隔离策略与大小审计 | v29 迁移为 `versions.allow_data_images` 默认 `0`，`rerenderStale` 与派生版本流转严格继承，旧版本永久保持禁图 |
| 多字节中文边界含图报告编辑超限或超限粘贴被截断建稿 | 合法文档无法在线编辑，或超限输入残缺入库 | 编辑表单改用 `multipart/form-data`（消除 3 倍 URL 编码膨胀）；上传与编辑路由显式拒绝 `part.valueTruncated` 并复核规范化字节上限 |
| 敏感扫描在数 MB base64 中误命中并替换字符 | 图片 base64 被破坏导致破图，或扫描卡顿 | `scanner.js` 屏蔽合法图片 base64 载荷区（等长空格副本），既防损坏又避免 O(rules × 5 MB) 回溯 |
| 管理员调低配置后，已有含图暂存版本既无法上线又无法修改 | 暂存版本卡死，只能丢弃重传 | 仅对 `allow_data_images === 1` 的暂存版本由 `draftFromStaged` 继承资格并放行拉稿，`updateDraftContent`/`commitDraft` 仍按新配置严格校验 |
| 含内联图片的报告被提交「再次审议」 | 执行器回传若保留内联图片会被 Worker 入口以 `400` 拒绝 | 在文档中明确告知：含图报告暂不适配执行器自动再审议，建议手工维护或剥离图片后再审议 |

### 6.2 回滚边界

- **轻量单列迁移 v29（无表重建、不改写存量行）**：仅在 `versions` 表追加 `allow_data_images` 单列（默认 `0`），配置写入 `meta.inline_image_policy`。实施部署前应先执行既有备份命令 `node src/tasks.js backup` 留存迁移前快照。
- **回滚方式**：
  1. **紧急禁图（保留新代码，秒级止血）**：将 `versions.allow_data_images` 统一置为 `0` 并执行 `node src/tasks.js rerender`，前台缓存 HTML 立即全部剥离 `data:` 图片（`versions.content` 原文无损保留）。
  2. **回退到 v29 之前的代码版本**：因旧代码启动时 `migrate()` 检测到数据库 `schema_version` 高于旧代码 `MIGRATIONS.length` 会拒绝启动，回退旧版本代码时**必须连同升级前的数据库备份一并回退**。

### 6.3 需维护者确认的假设与决策点

1. **单张上限与文档总上限的计量口径**：本方案按「单张图片 = base64 解码后的二进制字节数（默认 1 MB）」「文档总上限 = 含图片时整篇 Markdown 的 UTF-8 字节数（默认 5 MB）且按出现次数累计展开的图片 URI 字节数同样受此上限约束」设计。若维护者希望单张上限改为按 data URI 编码后字符串长度计量，可在代码实施前切换。
2. **后台设置页输入单位**：本方案选用 **KB 整数**（默认 `1024` KB / `5120` KB，旁注等效 MB），兼顾 0.5 MB 等细粒度配置与无浮点误差；若维护者偏好直接输入 MB（如 `0.5`、`1`、`5`），视图层可做 MB↔KB 换算而不影响底层存储契约。
3. **CLI（`/api/v1/publish`）归属「其他入口」**：严格遵循 Issue「暂仅后台手工上传入口支持」，本方案对 `/api/v1/publish`（`origin: 'api'`）一并拒绝含内联图片的 Markdown。若维护者后续希望也开放 `cli/publish.sh` 上传含图报告，只需在后续 Issue 中把 `origin` 白名单扩展为 `['web', 'api']` 即可，改动极小。
4. **调低上限后对存量版本与上架的影响**：一直处于 `published` 状态的存量版本在保存设置时不触发全量重渲染，保持可读；但未上架或下架状态报告在调用 `setStatus(..., 'published')` 上架（或暂存版本上线）时一律按当前最新配置复核，不通过则阻止上架。
5. **已公开报告下架后重新上架（`unpublished → published`）的复核口径**：本方案对首次上架与下架后重新上架统一按当前最新生效配置复核当前版本（封堵下架期提交超限新版本再重新上架的组合绕过，零额外状态列）；若维护者希望「曾经公开过且未更换版本的报告」重新上架免复核，可在后续按需追加版本级发布标记。

---

## 7. 实施顺序

本次改动预计净增代码与测试合计约 **850–1,150 行**（集中于 `inline-images.js`、`markdown.js`、`db.js`、`store.js`、`app.js`、后台视图及单测），未超过拆分阈值，建议以**单个 Code PR、按以下 4 个小步递进提交**实现与自检：

1. **步骤 1 — 核心解析与渲染防线**：新增 `src/lib/inline-images.js`（含引用式展开体积预检）与 `test/inline-images.test.js`；更新 `src/lib/markdown.js`（构造 HTML 前有界剥离、`sanitize-html` 协同复核、`RENDER_REV` 升至 11）、`src/lib/scanner.js`、`src/lib/meta.js` 及对应单测（`test/markdown.test.js`、`test/scanner.test.js`、`test/meta.test.js`）。
2. **步骤 2 — 版本资格迁移、存储校验与全入口拦截**：更新 `src/db.js`（v29 `versions.allow_data_images`）、`src/services/store.js`（`inlineImagePolicy` / `saveInlineImagePolicy`、全路径资格继承、草稿/提交/暂存上线/`setStatus` 复核、`rerenderStale`、`snippet`）、`src/services/report-publish.js`、`src/services/topics.js`、`src/routes/topics.js`（禁图返回 `400` + `INLINE_IMAGE_NOT_ALLOWED`，保留 `422` 格式返工）、`src/app.js`（保留 `UserError.code`、`multipart.fieldSize`、校验 `valueTruncated` 与规范化字节上限、`/admin/drafts/:id/content` 支持 multipart、`/admin/settings/inline-images`、预览/上传接入）；补齐 `test/report-mcp.test.js`、`test/topics.test.js`、`test/worker.test.js`、`test/briefings.test.js`。
3. **步骤 3 — 后台界面与正文样式**：更新 `src/views/admin.js`（`settingsPage` `#inline-images` 区块、`uploadPage` 限制提示、`draftReviewPage` 编辑原文表单改 `enctype="multipart/form-data"`、`AUDIT_LABEL`）与 `public/css/site.css`（`.prose img` 样式）；补齐 `test/app.test.js` 全链路集成测试（含旧版 CLI 升级重渲染禁图、首次/重新上架拦截、多字节中文边界编辑与超限粘贴拒绝）。
4. **步骤 4 — 版本号、文档同步与合并前自检**：按项目规范升 minor 版本 `v1.59.1` → `v1.60.0`（同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`），同步更新 `docs/usage.md`、`docs/architecture.md`、`docs/security.md`、`docs/development.md` 及其版本头日期；运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `src/lib/inline-images.js` 内部辅助函数的拆分粒度、base64 空白字符（如 76 列折行）的兼容细节，以及单次渲染内 `uriCache`（按 URI 缓存解码校验与字节数）的数据结构，交由代码阶段结合 `test/inline-images.test.js` 边界用例敲定。
- `/admin/upload` 与 `/admin/drafts/:id/content` 共享 multipart 字段解析、CSRF 与 `valueTruncated`/规范化字节上限复核辅助函数的内部签名，交由代码阶段结合 `src/app.js` 风格统一。
- 非核心报错文案的具体中英文措辞与字节格式化精度（如显示 `1.25 MB` 还是 `1280 KB`），在保持包含「原因 + 当前值 + 上限值 + 指引」核心信息的前提下由代码阶段统一。
- `renderMarkdown` 内部通过 `md.renderer.rules.image` 与 `sanitize-html` 协同去重计费及传递剥离标记的具体实现手法（如私有属性标记或闭包状态），交由代码阶段以 `test/markdown.test.js` 实测行为为准。
- `src/views/admin.js` 中 `#inline-images` 面板的字段排布与提示文字细节，与现有 `settingsPage` 样式规范（`.panel`、`.grid-2`、`.field`、`.hint`）保持一致即可。
