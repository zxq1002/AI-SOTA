# 方案设计：报告支持内联图片（data URI）

> 版本 v1.59.1 · 更新日期 2026-12-09 · 状态：待实施

Relates to #213

---

## 1. 问题与目标

### 1.1 现状与痛点

AI-SOTA 的报告以 Markdown 存储在 SQLite（`versions.content`）并在服务端渲染为缓存 HTML（`versions.html`）。站点安全响应头 CSP 的 `img-src 'self' data:` 明确禁止外部图片（避免读者 IP 与阅读行为泄露给第三方），而相对路径图片不会随 Markdown 一起上传。同时，当前 Markdown 渲染器 `src/lib/markdown.js` 的 `sanitize-html` 配置仅放行 `allowedSchemes: ['http', 'https', 'mailto']`，导致所有 `data:` 图片在渲染时会被剥离 `src` 属性而无法展示。

### 1.2 目标与量化成功标准

在不引入外部图片域名、不引入独立图片存储/关联表、不增加数据库表迁移的前提下，安全支持报告正文内的内联 `data:` 图片：

1. **格式安全**：仅允许 `image/png`、`image/jpeg`、`image/webp`、`image/gif` 四种白名单 MIME 且必须为 `;base64,` 编码并匹配文件魔数；明确拒绝 `image/svg+xml` 及一切其他 MIME/编码，且 `<a>` 等非 `<img>` 标签永不放行 `data:` 协议。
2. **大小可控**：单张内联图片解码后默认上限 **1 MB（1024 KB）**，含内联图片的文档总大小（Markdown UTF-8 字节数）默认上限 **5 MB（5120 KB）**；两项上限均可在后台「系统设置」页配置并即时生效。
3. **入口隔离**：仅后台手工上传/粘贴入口（`/admin/upload` 及其派生的待审稿编辑、提交与暂存上线）接受含内联图片的 Markdown；命令行发布接口（`/api/v1/publish`）、报告发布 MCP（`/mcp/reports`）、执行器回传（`/internal/worker/topics/:id/complete`）及议题终稿送审（`/admin/topics/:id/publish`）均明确拒绝含内联图片的 Markdown；科技资讯简报保持既有全部剥离图片策略不变。
4. **双层防绕过与版本一致性**：发布/建稿链路拒绝超限或非法输入，渲染链路再次独立校验并剥离非法/超限 `data:` 图片；图片字节随 `versions.content` 不可变归档，历史版本回滚与归档不出现 404，无需额外对象存储与孤儿清理。
5. **无副作用**：含大图 Markdown 经敏感信息扫描不产生 base64 误报与图片字节损坏，字数统计与摘要/检索片段不被 base64 字符串污染。

---

## 2. 范围与非目标

### 2.1 本次范围

- 新增统一的内联图片解析与校验模块 `src/lib/inline-images.js`，供写入口与渲染层复用同一白名单、魔数与大小计算口径。
- 后台「设置」页新增「报告内联图片」配置区块（存储于既有 `meta` 表 `inline_image_policy` 键，无需 schema 迁移），保存即生效并写入审计日志。
- 写入口分层校验：
  - `origin === 'web'`（后台上传/粘贴、后台审核页编辑、待审稿提交、暂存版本修改与上线）：校验 MIME 白名单、base64 与魔数、单张上限及文档总上限，违规拒绝并给出明确错误。
  - 非 `'web'` 入口（CLI `/api/v1/publish`、报告发布 MCP `/mcp/reports`、执行器回传 `/internal/worker/topics/:id/complete`、议题终稿送审 `/admin/topics/:id/publish`）：检测含内联 `data:` 图片时统一拒绝，不进入草稿或发布链路。
- 渲染层 `src/lib/markdown.js` 仅对 `img[src]` 在允许模式下放行合法白名单 `data:` 图片，并复核魔数、单张与文档总上限，非法或超限一律剥离；递增 `RENDER_REV`（10 → 11）。
- 配套防误伤修复：放宽 `@fastify/multipart` 的 `fieldSize` 以支持后台粘贴 >1 MB 含图 Markdown；敏感信息扫描跳过合法图片 base64 载荷；字数统计、摘要提取与检索片段剥离 `data:` URI；正文图片增加自适应 `height: auto` 样式。
- 补齐渲染、脱敏扫描、元数据、后台上传/设置/暂存、CLI、MCP、Worker 与简报回归测试；代码实施阶段同步升级小版本（`v1.59.1` → `v1.60.0`）并更新相关文档。

### 2.2 明确非目标（范围红线）

- **不引入**独立图片文件上传、磁盘/对象存储、图片关联表、引用计数或垃圾回收机制。
- **不放宽** CSP 到任何外部域名（`img-src` 严格保持 `'self' data:`）。
- **不支持** `image/svg+xml` data URI 或内联 `<svg>` 标签。
- **不开放** MCP、Worker 执行器、CLI（`/api/v1/publish`）或科技资讯简报的内联图片上传能力，也不修改 `discuss/worker.py` 或执行器通信协议。
- **不新增**前端图片压缩器、拖图转 base64 富文本编辑器或批量图片管理面板（作者直接上传含 data URI 的 Markdown 即可）。
- **不改造**「报告再次审议」提交快照逻辑；含内联图片的报告若人工触发再次审议，执行器回传的终稿仍受 Worker 入口禁图约束（在文档与风险节明确告知）。

---

## 3. 现状与约束

### 3.1 相关模块与当前数据流

- **CSP 与上传传输层（`src/app.js`、`src/config.js`）**：
  - `buildCsp()` 已设置 `img-src 'self' data:`，无需改动。
  - `config.maxUploadMB` 默认 `15`（测试中常用 `5`），Fastify `bodyLimit` 与 `@fastify/formbody` 为 `maxUploadMB * 1.4`，`@fastify/multipart` 已设置 `fileSize: maxUploadMB * 1 MiB`，但**未显式设置 `fieldSize`**（busboy 默认仅 1 MB），导致后台「粘贴 Markdown」提交超过 1 MB 的含图文档会在进入路由前被截断报错。
- **Markdown 渲染与过滤（`src/lib/markdown.js`）**：
  - `MarkdownIt` 启用 `html: true`，且支持成对 `en`/`zh` 围栏递归渲染（`biInner`）。
  - `sanitize-html` 当前 `allowedSchemes: ['http', 'https', 'mailto']` 统一作用于 `['href', 'src']`，因此合法 `data:image/png;base64,...` 也会被剥离 `src`。
  - 简报链路调用 `renderMarkdown(md, { removeImages: true })` 并经 `src/services/briefings.js` 二次 `sanitizeHtml` 剔除 `img`，天然屏蔽所有图片。
- **报告写入口与草稿流（`src/services/store.js`、`src/services/report-publish.js`、`src/services/topics.js`）**：
  - 所有报告写入均经 `store.createDraft` → `store.commitDraft` → `insertVersion`（`renderForReader`），并按 `origin` 区分来源：`'web'`（后台上传/暂存修改）、`'api'`（CLI）、`'mcp'`（报告发布 MCP）、`'topic'`（议题与翻译解读终稿）。
  - Worker 回传先落入 `topics.result_md`（`topics.complete`），其中 `interpretation` 随后在同一事务中调用 `publishInterpretationReport` 建稿，普通讨论与再审议则由管理员在 `/admin/topics/:id/publish` 送入 `store.createDraft({ origin: 'topic' })`。
  - 后台可在线编辑草稿（`store.updateDraftContent`）、预览草稿（`GET /admin/drafts/:id/preview`）、暂存上线（`store.promoteVersion`）与恢复历史版本（`store.restoreVersion`）。
- **敏感扫描与元数据（`src/lib/scanner.js`、`src/lib/meta.js`）**：
  - `scan()` 对全文执行 13 条内置规则及自定义关键词/正则；若不排除合法图片 base64 载荷，数 MB 随机字符易触发手机号/银行卡/短关键词误报，且脱敏替换会破坏图片编码。
  - `countWords()` 仅排除围栏代码块，未排除 `data:` URI，会把单张 1 MB 图片的 base64 计成数万字。
  - `store.snippet()` 直接在 `v.content` 上子串检索，短 ASCII 查询词可能命中 base64 并展示乱码。

### 3.2 约束与安全边界

- **数据库与备份体积**：SQLite 单库（`data/site.db`）同时保存 `versions.content`（Markdown）与 `versions.html`（渲染缓存）；单篇 5 MB 含图文档在版本表中约占 ~10 MB，经由默认 5 MB 文档总上限与后台备份保留策略（`keepCount`、`keepDays`、`maxMB`）共同约束。
- **反绕过原则**：绝不能只在前端或单次上传路由校验；必须在 `store` 写入层、非后台入口层、渲染层三处形成闭环，且在草稿提交与暂存上线时按**当前最新设置**复核（防止管理员调低上限后旧草稿绕过）。
- **零误伤代码块**：技术报告正文经常在围栏代码块或行内代码中讨论 `data:image/svg+xml` 或 HTML 示例；检测逻辑必须基于 Markdown/HTML 语法结构识别真实图片元素，严禁对全文做粗暴子串正则拦截。
- **权限与鉴权边界**：配置修改路由挂载在既有后台 `admin` 插件下，自动复用管理员会话、同源校验（`sameOrigin`）、会话绑定 CSRF 令牌及 `ADMIN_ALLOWED_IPS` 白名单。

---

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 配置项 | 对应测试文件 |
|---|---|---|---|
| **拟新增** | `src/lib/inline-images.js` | `ALLOWED_IMAGE_MIMES`、`INLINE_IMAGE_DEFAULTS`、`parseDataImageUri`、`inspectMarkdownInlineImages`、`validateInlineImagePolicy`、`maskSafeImageBase64` | `test/inline-images.test.js`（拟新增） |
| 已有 | `src/lib/markdown.js` | `RENDER_REV`（10→11）、`renderMarkdown`、`SANITIZE`（按标签放行 `img[src]` 的 `data:` 并复核魔数/大小） | `test/markdown.test.js` |
| 已有 | `src/lib/scanner.js` | `scan`（扫描时屏蔽合法图片 base64 载荷区间，保持偏移与行列号精确） | `test/scanner.test.js` |
| 已有 | `src/lib/meta.js` | `countWords`、`plainText`（排除 `data:` URI 污染字数与摘要） | `test/meta.test.js` |
| 已有 | `src/services/store.js` | `inlineImagePolicy`、`saveInlineImagePolicy`、`createDraft`、`updateDraftContent`、`commitDraft`、`promoteVersion`、`renderForReader`、`snippet` | `test/app.test.js`、`test/inline-images.test.js` |
| 已有 | `src/services/report-publish.js` | `publishInterpretationReport`（MCP 与翻译解读共用的建稿前禁图校验） | `test/report-mcp.test.js` |
| 已有 | `src/services/topics.js` | `complete`（执行器回传终稿入库前禁图校验） | `test/topics.test.js` |
| 已有 | `src/routes/topics.js` | `detailPage`、`/admin/topics/:id`（渲染 `result_md` 时显式 `allowDataImages: false`）、`/internal/worker/topics/:id/complete` | `test/topics.test.js` |
| 已有 | `src/routes/report-mcp.js` | `publishTool`（复用 `publishInterpretationReport` 返回结构化 `inline_image_not_allowed` 错误） | `test/report-mcp.test.js` |
| 已有 | `src/app.js` | `multipart` 注册（补齐 `fieldSize`）、`GET /admin/upload`、`GET /admin/drafts/:id/preview`、`GET /admin/settings`、`POST /admin/settings/inline-images`（拟新增）、`POST /api/v1/publish`（经 `store.createDraft` 拦截） | `test/app.test.js` |
| 已有 | `src/views/admin.js` | `uploadPage`（展示当前内联图片限制提示）、`settingsPage`（新增 `#inline-images` 配置分区与目录项）、`AUDIT_LABEL` | `test/app.test.js` |
| 已有 | `public/css/site.css` | `.prose img` 响应式排版样式（`max-width: 100%; height: auto`） | 人工多视口核验 |
| 已有（仅回归验证） | `src/services/briefings.js` | `normalizeBriefingInput`（确认 `removeImages: true` 继续完整剥离 `data:` 图片） | `test/briefings.test.js` |

### 4.2 总体校验与数据流

```mermaid
flowchart TB
  W["后台手工上传/粘贴<br/>/admin/upload (origin=web)"] --> V1{"写入口统一校验<br/>inline-images.js"}
  O["CLI / MCP / Worker / 议题送审<br/>(origin=api|mcp|topic)"] --> V2{"非后台入口拦截<br/>含 data: 图片即拒绝"}
  V2 -- "含内联图片" --> R0["拒绝 400/422<br/>不建草稿、不入库"]
  V2 -- "无内联图片" --> OK0["走原流程"]
  V1 -- "非法 MIME/魔数/超单张/超文档总上限" --> R1["拒绝 400/413<br/>明确错误信息"]
  V1 -- "合法" --> D["待审稿 drafts<br/>(编辑/提交/暂存上线前按最新配置复核)"]
  D --> RN["渲染层 renderMarkdown<br/>sanitize-html img[src] 二次校验与兜底剥离"]
  RN --> DB[("versions.content + html<br/>不可变版本归档")]
```

### 4.3 核心契约设计

#### 4.3.1 内联图片格式、魔数与大小口径（`src/lib/inline-images.js`）

1. **识别范围（零代码块误伤）**：
   - 使用专用 `MarkdownIt({ html: true })`（覆写 `validateLink` 使 Markdown 语法中的任意 `data:` URL 都进入 `image` token 而非静默降级为纯文本）解析正文（先剥离 front matter），递归检查成对 `en`/`zh` 双语围栏内部，自然跳过普通围栏代码块与行内代码。
   - 同时检查 `html_block` 与 `html_inline` 中的 `<img ...>` 元素（复用 `sanitize-html` / 其底层解析逻辑解码 HTML 实体与属性引号），捕获大小写混合、单引号/无引号、实体混淆（如 `&#100;ata:`）及引用式定义（`[ref]: data:...`）。
2. **严格白名单与魔数校验（`parseDataImageUri`）**：
   - 仅接受 `data:<mime>;base64,<payload>` 结构（忽略协议与 MIME 大小写）；拒绝缺少 `;base64,`（如 URL 编码 SVG）、含多余自定义参数、空载荷或非法 base64 字符的 URI。
   - MIME 白名单严格限定 4 项：`image/png`、`image/jpeg`、`image/webp`、`image/gif`；`image/svg+xml` 及其他所有类型一律判为非法（错误码 `unsupported_mime`）。
   - 解码前 16 个 base64 字符（最多 12 字节）校验文件头魔数与声明 MIME 一致，阻断 `data:image/png;base64,<svg>` 类 MIME 伪造（错误码 `invalid_magic`）：
     - `image/png`：`89 50 4E 47 0D 0A 1A 0A`
     - `image/jpeg`：`FF D8 FF`
     - `image/gif`：`GIF87a` 或 `GIF89a`
     - `image/webp`：偏移 0 为 `RIFF` 且偏移 8 为 `WEBP`
3. **大小计算口径**：
   - **单张图片大小**：按 base64 **解码后的实际二进制字节数**计算（`floor(len * 3 / 4) - padding`），与用户本地图片文件大小直观一致；超过 `maxImageBytes` 时拒绝（错误码 `inline_image_too_large`，提示第几张图、实际大小与当前上限）。
   - **文档总大小**：当文档包含至少 1 张 `data:` 图片时，校验**整篇 Markdown 原文的 UTF-8 字节数**（`Buffer.byteLength(markdown, 'utf8')`）不超过 `maxDocBytes`（错误码 `document_too_large`，直接约束 SQLite `TEXT` 字段与备份体积）。不含任何 `data:` 图片的纯文本文档不受此项新增拦截影响，保持 100% 向下兼容。

#### 4.3.2 后台配置存储与校验契约

- **存储方式**：复用 SQLite 已有 `meta` 表，键名 `inline_image_policy`，JSON 值如下（无 schema 迁移）：

```json
{ "maxImageKB": 1024, "maxDocKB": 5120 }
```

- **默认值与边界**：
  - `maxImageKB`：默认 `1024`（1 MB），允许整数范围 `64`–`10240`（64 KB–10 MB）。
  - `maxDocKB`：默认 `5120`（5 MB），允许整数范围 `256`–`min(15360, floor(config.maxUploadMB * 1024))`（当部署 `MAX_UPLOAD_MB` 较小时自动以传输上限封顶，防止配置出无法上传的虚高值）。
  - **跨字段不变量**：强制 `maxImageKB <= maxDocKB`；非正整数、小数、越界或单张大于总上限时，抛出 `UserError(400)` 并回显明确原因，不写入数据库。
- **即时生效与审计**：
  - `POST /admin/settings/inline-images`（复用后台会话 + `sameOrigin` + CSRF 校验）调用 `store.saveInlineImagePolicy()`，写入 `meta` 并记入审计（`action: 'settings.inline-images'`），重定向 `303` 至 `/admin/settings#inline-images`。
  - 每次建稿、编辑、提交、暂存上线、草稿预览与版本渲染均实时读取 `store.inlineImagePolicy()`，无需重启即可生效；保存配置**不触发**存量报告全量重渲染，避免调低配置时引发启动/请求风暴或意外破坏已上架历史版本。

#### 4.3.3 各入口校验矩阵与失败路径

| 入口 | 校验位置 | 策略 | 失败响应 / 行为 |
|---|---|---|---|
| 后台上传/粘贴 `POST /admin/upload` | `store.createDraft({ origin: 'web' })` | 允许合法白名单图，校验 MIME/魔数/单张/文档总上限 | 单文件失败重定向 `/admin/upload` 并闪现红条错误；多文件时合法文件正常建稿，非法文件汇总至警告提示 |
| 后台编辑待审稿 `POST /admin/drafts/:id/content` | `store.updateDraftContent` | 仅当原草稿 `origin === 'web'` 允许含图，并按最新配置校验 | 400 `UserError`，重定向回审核页并闪现错误，不覆盖原草稿 |
| 后台提交待审稿 `POST /admin/drafts/:id/commit` | `store.commitDraft`（事务内、落库前） | 按 `row.origin === 'web'` 与**当前最新配置**复核脱敏后正文 | 400 `UserError`，事务回滚、草稿保留不删，管理员可编辑后重交 |
| 后台暂存修改 `POST /admin/versions/:id/edit` | `store.draftFromStaged` → `createDraft({ origin: 'web' })` | 允许从既有暂存版本拉出待审稿以供删除超限图片，避免上限调低后暂存版本“既不能上线又不能点修改”的死锁 | 生成待审稿后，若直接提交仍会被 `commitDraft` 拦截；编辑移除超限图后可正常提交 |
| 暂存版本上线 `POST /admin/versions/:id/promote` | `store.promoteVersion`（事务内、切换当前版本前） | 按当前最新配置复核 | 409 `UserError`（提示点「修改」调整图片后再上线），事务回滚 |
| CLI 发布 `POST /api/v1/publish` | `store.createDraft({ origin: 'api' })` | 禁止含内联 `data:` 图片 | HTTP 400 `{ error: '...' }`，不建草稿、不发布 |
| 报告发布 MCP `POST /mcp/reports` | `publishInterpretationReport` + `store.createDraft({ origin: 'mcp' })` | 禁止含内联 `data:` 图片 | MCP 工具错误 `isError: true`，`error.code = 'inline_image_not_allowed'`，不建草稿、不发待审通知 |
| Worker 回传 `POST /internal/worker/topics/:id/complete` | `topics.complete`（`beforeCommit` 之前、写 `result_md` 之前） | 禁止含内联 `data:` 图片 | HTTP 422 `{ error: '...', code: 'INLINE_IMAGE_NOT_ALLOWED' }`，事务回滚，任务保持 `discussing` 且租约有效 |
| 议题终稿送审 `POST /admin/topics/:id/publish` | `store.createDraft({ origin: 'topic' })` | 兜底禁止含内联 `data:` 图片（防历史遗留 `result_md`） | 400 `UserError`，闪现错误，不建草稿 |
| 简报 HTTP/MCP | `src/services/briefings.js`（既有） | `removeImages: true` + 二次过滤剔除 `img` | 保持既有剥离行为，零变更 |

> **关键不变量说明（暂存版本死锁防护）**：若管理员先上传并暂存了含 2 MB 图片的版本，之后将单张上限调低为 1 MB，直接点「上线」会被 `promoteVersion` 拒绝；若 `draftFromStaged`（点「修改」）也拒绝建稿，管理员将无法在线编辑移除大图。因此 `draftFromStaged` 内部传 `skipImageValidation: true` 仅放行拉取草稿，而 `updateDraftContent` 与 `commitDraft` 仍严格按最新配置校验，彻底消除操作死锁且无绕过可能。

#### 4.3.4 渲染层双保险契约（`src/lib/markdown.js`）

- `renderMarkdown(source, opts = {})` 新增可选参数：
  - `allowDataImages`（布尔，默认 `!opts.removeImages`，显式传 `false` 时剥离一切 `data:` 图片）；
  - `imageLimits`（`{ maxImageBytes, maxDocBytes }`，缺省采用默认 1 MB / 5 MB）。
- `sanitize-html` 配置收紧原则：
  - `allowedSchemes` 严格保持 `['http', 'https', 'mailto']`（确保 `a[href]` 永不接受 `data:`）。
  - 仅当 `allowDataImages` 为真时，设置 `allowedSchemesByTag: { img: ['http', 'https', 'data'] }`。
  - 在 `transformTags.img` 与 `exclusiveFilter` 协同校验每一个 `src` 以 `data:` 开头的 `<img>`：若文档整体超过 `maxDocBytes`，或该 `src` 未通过 `parseDataImageUri`（含非白名单 MIME、非 base64、魔数不符），或单张解码字节数超过 `maxImageBytes`，**直接剥离整个 `<img>` 元素**并累加返回字段 `strippedImages`（不会抛出未捕获异常导致 `rerenderStale()` 启动崩溃）。
- 各渲染调用点配置：
  - `store.renderForReader`：传 `{ allowDataImages: true, imageLimits: inlineImagePolicy() }`。
  - `GET /admin/drafts/:id/preview`：传 `{ allowDataImages: draft.origin === 'web', imageLimits: store.inlineImagePolicy() }`。
  - `src/routes/topics.js` 渲染 `t.result_md`（前台详情与后台详情）：传 `{ allowDataImages: false }`。
  - `RENDER_REV` 由 `10` 升至 `11`。

#### 4.3.5 敏感扫描、元数据与上传传输协同

- **`src/app.js` multipart 限额**：为 `@fastify/multipart` 补充 `fieldSize: config.maxUploadMB * 1024 * 1024`，使后台「直接粘贴 Markdown」与文件拖拽上传具备一致的体积上限，避免 1 MB 默认 `fieldSize` 误杀合法含图粘贴。
- **`src/lib/scanner.js`**：在 `scan()` 开始处调用 `maskSafeImageBase64(src)` 生成等长空格替换后的扫描副本（仅屏蔽符合白名单 MIME 的 `;base64,` 载荷区，不屏蔽 `alt`/标题/正文及非白名单 `data:` URI），regex 在副本上运行、命中文本与上下文仍从原文切片。由此实现：
  1. 命中偏移 `start/end` 与行号列号 100% 精确；
  2. 彻底避免 base64 触发敏感规则误报及脱敏破坏图片；
  3. 避免 13+ 条正则在数 MB base64 上反复扫描的性能退化。
- **`src/lib/meta.js` 与 `store.snippet`**：`countWords` 与 `plainText` 剔除 `data:` URI；`store.snippet` 在检索前剔除 `data:image/...;base64,...` 载荷，防止字数虚高与搜索片段乱码。
- **前端展示样式（`public/css/site.css`）**：在 `.prose` 排版规则补充 `.prose img { max-width: 100%; height: auto; border-radius: var(--radius); }`，避免设置 `width` 属性或大图在窄屏下变形溢出。

---

## 5. 测试与验收

### 5.1 验收条件映射矩阵

| # | Issue #213 验收条件 | 验证方式 | 归属 |
|---|---|---|---|
| 1 | 后台手工上传的报告支持内联 `data:` 图片，且单张/文档大小受配置限制 | 新增 `test/inline-images.test.js` + `test/app.test.js`：通过 `/admin/upload`（文件上传与粘贴两种方式）提交含 PNG/JPEG/WebP/GIF data URI 报告 → 预览与上架后 `/r/:slug` 包含 `<img src="data:image/..." loading="lazy">`，历史版本回滚后图片完整无 404 | CI 自动测试 |
| 2 | 超过单张或文档总上限时，发布被拒绝并给出明确错误 | `test/inline-images.test.js` + `test/app.test.js`：验证超单张上限、多张图累计导致文档超总上限、建稿后调低配置再 `commitDraft` / `promoteVersion` 均被拒绝并返回明确错误信息；`test/markdown.test.js` 验证渲染层兜底剥离超限图 | CI 自动测试 |
| 3 | 非白名单 MIME（含 `svg+xml`）被拒绝或剥离 | `test/inline-images.test.js` + `test/markdown.test.js`：覆盖 `image/svg+xml`（base64 与非 base64）、`image/bmp`、`text/html`、伪造 MIME（PNG 头配 SVG 内容）、HTML 实体混淆 `<img src="&#100;ata:...">`、引用式图片、`a[href="data:..."]` 均被写入口拒绝、渲染层剥离；同时验证围栏代码块与行内代码中的 `data:image/svg+xml` 示例不被误拒 | CI 自动测试 |
| 4 | MCP/Worker 等其他入口含内联图片时被拒绝或剥离，不进入发布链路 | `test/report-mcp.test.js`（`publish_interpretation_report` 返回 `inline_image_not_allowed` 且零草稿/零通知）、`test/topics.test.js`（`/internal/worker/topics/:id/complete` 拒绝含图终稿并回滚保持 `discussing`，`/admin/topics/:id/publish` 兜底拒绝，详情页渲染 `allowDataImages: false` 剥离）、`test/app.test.js`（`/api/v1/publish` 拒绝含图发布）、`test/briefings.test.js`（简报继续剥离 `data:` 图片） | CI 自动测试 |
| 5 | 后台设置页可配置单张与文档总上限，配置即时生效 | `test/app.test.js`：`GET /admin/settings` 展示当前值；`POST /admin/settings/inline-images`（含 CSRF/非法值/单张大于总上限/超过 `maxUploadMB` 校验）更新后，无需重启立即影响下一次上传、提交与渲染，并写入 `settings.inline-images` 审计日志 | CI 自动测试 |
| 6 | 相关渲染/发布/设置回归测试通过 | 全量 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过；另验证 CSP 头保持 `img-src 'self' data:`、脱敏扫描不误伤合法图片、字数统计不被 base64 膨胀 | CI 自动测试 |

### 5.2 CI 自动测试项 vs 合并前人工实机核验项

#### CI 自动测试项（`npm test` 与 `npm run check:pre-merge`）

1. **新增 `test/inline-images.test.js`**：单元测试 `parseDataImageUri`（4 种合法魔数、大小写、padding、非法 base64、伪造魔数、`svg+xml`、非 base64）、`inspectMarkdownInlineImages`（标准 Markdown、引用式、原始 HTML、实体编码、`en`/`zh` 双语围栏内图片、代码块/行内代码免误报、单张与文档总上限精确边界）、`validateInlineImagePolicy` 与 `maskSafeImageBase64`。
2. **更新 `test/markdown.test.js`**：合法 4 种 MIME `data:` 图片保留且带 `loading="lazy"`；`svg+xml` / 伪造魔数 / 超单张 / 超文档总上限 / `allowDataImages: false` 均被剥离且 `strippedImages` 计数正确；`a[href="data:..."]` 仍被剥离；双语对照块内图片同样受限。
3. **更新 `test/scanner.test.js` 与 `test/meta.test.js`**：验证含内联图片的 Markdown 脱敏扫描不误报/不损坏图片，且图片外的真实敏感信息仍正常命中且行列号精确；`countWords` 与 `extractMeta` 不受 base64 膨胀影响。
4. **更新 `test/app.test.js`**：端到端覆盖 `/admin/settings/inline-images` 配置读写与即时生效、`/admin/upload` 文件与粘贴上传（含 >1 MB 粘贴）、审核编辑/预览/提交/暂存修改/暂存上线/版本回滚、调低上限后的拦截与死锁解锁路径、`/api/v1/publish` 拒绝含图、CSP 响应头回归。
5. **更新 `test/report-mcp.test.js`、`test/topics.test.js`、`test/briefings.test.js`**：覆盖 MCP、Worker（普通讨论/再审议/翻译解读）、议题送审与简报四类非后台入口的拒绝或剥离行为。

#### 合并前人工实机核验项

1. **真实浏览器与多视口渲染核验（亮/暗色主题、桌面端与手机窄屏）**：通过后台 `/admin/upload` 分别以拖拽 `.md` 与粘贴文本上传含真实 PNG/JPEG/WebP/GIF（含 ~900 KB 大图、多图总计 ~4.5 MB）的报告，在 Chrome 核验图片正常加载、无 CSP 控制台报错、窄屏不横向溢出、版本切换与历史版本回滚均无破图。
2. **后台设置页与上传页交互体验核验**：在 `/admin/settings#inline-images` 调整上限并提交非法值，核验表单校验、闪现提示与审计记录展示；在 `/admin/upload` 验证超限文件与含 SVG 文件的错误文案清晰可读。
3. **5 MB 边界文档与数据库备份耗时/体积实测**：在测试实例上传一篇接近 5 MB 的含图报告，实测上传、敏感扫描、审核页加载、渲染耗时及 `VACUUM INTO` 手动备份耗时与备份文件增量是否在可接受范围内。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解措施

| 风险 / 失败模式 | 影响 | 缓解措施 |
|---|---|---|
| 恶意构造伪装 PNG/JPEG 头的畸形载荷或超大 base64 | 浏览器解码异常或绕过单张大小限制 | 写入口与渲染层双端校验标准 base64、真实解码字节数与 4 类魔数；CSP 禁止外链与内联脚本，且仅 `img[src]` 放行 `data:` |
| 敏感扫描在数 MB base64 中误命中并替换字符 | 图片 base64 被破坏导致破图，或扫描卡顿 | `scanner.js` 屏蔽合法图片 base64 载荷区（等长空格副本），既防损坏又避免 O(rules × 5 MB) 回溯 |
| 管理员调低配置后，已有含图暂存版本既无法上线又无法修改 | 暂存版本卡死，只能丢弃重传 | `draftFromStaged` 放行拉取草稿，`updateDraftContent`/`commitDraft` 严格按新配置校验，可编辑删图后继续 |
| 管理员在审核页直接编辑 5 MB 含图 Markdown 原文 | 浏览器 `<textarea>` 渲染超长单行 base64 卡顿 | 属于内联 data URI 固有取舍，文档与上传页提示建议在本地修改后重新上传新版本 |
| 多篇 5 MB 含图报告频繁产生历史版本导致 SQLite 与备份膨胀 | 磁盘占用增速加快 | 默认 5 MB 上限 + 既有备份总量上限 `backupPolicy.maxMB` + 后台可随时调低上限或删除非当前历史版本 |
| 含内联图片的报告被提交「再次审议」 | 执行器回传若保留内联图片会被 Worker 入口拒绝 | 在文档中明确告知：含图报告暂不适配执行器自动再审议，建议手工维护或剥离图片后再审议 |

### 6.2 回滚边界

- **无数据库迁移，支持低风险直接代码回滚**：配置仅写入既有 `meta` 表的 `inline_image_policy` 键，不改动任何表结构或 `schema_version`。
- **回滚步骤**：
  1. 回退本功能对应的 Code PR 提交并重新部署；
  2. 如需使已渲染的 `versions.html` 立即恢复剥离 `data:` 图片，执行既有运维命令 `node src/tasks.js rerender`（`versions.content` 原文不受损）；
  3. `meta` 表中的 `inline_image_policy` 键对旧代码完全无害，无需手工清理。

### 6.3 需维护者确认的假设与决策点

1. **单张上限与文档总上限的计量口径**：本方案按「单张图片 = base64 解码后的二进制字节数（默认 1 MB）」「文档总上限 = 含图片时整篇 Markdown 的 UTF-8 字节数（默认 5 MB）」设计——前者贴合用户本地图片大小直觉，后者直接约束 SQLite `TEXT` 字段与备份体积。若维护者希望单张上限改为按 data URI 编码后字符串长度计量，可在代码实施前切换。
2. **后台设置页输入单位**：本方案选用 **KB 整数**（默认 `1024` KB / `5120` KB，旁注等效 MB），兼顾 0.5 MB 等细粒度配置与无浮点误差；若维护者偏好直接输入 MB（如 `0.5`、`1`、`5`），视图层可做 MB↔KB 换算而不影响底层存储契约。
3. **CLI（`/api/v1/publish`）归属「其他入口」**：严格遵循 Issue「暂仅后台手工上传入口支持」，本方案对 `/api/v1/publish`（`origin: 'api'`）一并拒绝含内联图片的 Markdown。若维护者后续希望也开放 `cli/publish.sh` 上传含图报告，只需在后续 Issue 中把 `origin` 白名单扩展为 `['web', 'api']` 即可，改动极小。
4. **调低上限后对已发布存量版本的影响**：本方案在保存设置时不触发全量重渲染，已发布版本保持可读，仅对后续上传、编辑、提交、暂存上线与新渲染即时生效；若之后触发 `rerender` 导致存量图超过新上限，渲染层按新上限兜底剥离而保留 `versions.content` 原文。

---

## 7. 实施顺序

本次改动预计净增代码与测试合计约 **700–950 行**（集中于 `inline-images.js`、`markdown.js`、`store.js`、后台视图及单测），未超过拆分阈值，建议以**单个 Code PR、按以下 4 个小步递进提交**实现与自检：

1. **步骤 1 — 核心解析与渲染防线**：新增 `src/lib/inline-images.js` 与 `test/inline-images.test.js`；更新 `src/lib/markdown.js`（含 `RENDER_REV` 升至 11）、`src/lib/scanner.js`、`src/lib/meta.js` 及对应单测（`test/markdown.test.js`、`test/scanner.test.js`、`test/meta.test.js`）。
2. **步骤 2 — 存储配置与全入口校验**：更新 `src/services/store.js`（`inlineImagePolicy` / `saveInlineImagePolicy`、草稿/提交/暂存上线校验、`snippet` 过滤）、`src/services/report-publish.js`、`src/services/topics.js`、`src/routes/topics.js`、`src/app.js`（`multipart.fieldSize`、`/admin/settings/inline-images`、预览/上传接入）；补齐 `test/report-mcp.test.js`、`test/topics.test.js`、`test/briefings.test.js`。
3. **步骤 3 — 后台界面与正文样式**：更新 `src/views/admin.js`（`settingsPage` `#inline-images` 区块、`uploadPage` 限制提示、`AUDIT_LABEL`）与 `public/css/site.css`（`.prose img` 样式）；补齐 `test/app.test.js` 全链路集成测试。
4. **步骤 4 — 版本号、文档同步与合并前自检**：按项目规范升 minor 版本 `v1.59.1` → `v1.60.0`（同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`），同步更新 `docs/usage.md`、`docs/architecture.md`、`docs/security.md`、`docs/development.md` 及其版本头日期；运行 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `src/lib/inline-images.js` 内部辅助函数的拆分粒度、base64 空白字符（如 76 列折行）的兼容细节与缓存方式，交由代码阶段结合 `test/inline-images.test.js` 边界用例敲定。
- 非核心报错文案的具体中英文措辞与字节格式化精度（如显示 `1.25 MB` 还是 `1280 KB`），在保持包含「原因 + 当前值 + 上限值」核心信息的前提下由代码阶段统一。
- `renderMarkdown` 内部通过 `sanitize-html` `transformTags` 与 `exclusiveFilter` 传递剥离标记的具体实现手法（如私有属性标记或闭包状态），交由代码阶段以 `test/markdown.test.js` 实测行为为准。
- `src/views/admin.js` 中 `#inline-images` 面板的字段排布与提示文字细节，与现有 `settingsPage` 样式规范（`.panel`、`.grid-2`、`.field`、`.hint`）保持一致即可。
