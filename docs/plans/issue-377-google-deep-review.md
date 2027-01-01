# 后台 Google Deep Review 全动作区块内反馈与局部异步更新方案

> 版本 v1.94.9 · 更新日期 2027-01-01 · 状态：待实施

Relates to #377

## 1. 问题与目标

### 1.1 现状与痛点

当前项目在 #372（PR #374）中仅将「查询滑动窗口额度」（`quota`）的结果从后台页面顶部全局 Flash 移入 `#deep-review` 区块，其余 6 个 Deep Review 动作仍沿用旧交互，存在三类体验与一致性问题：

1. **反馈位置割裂**：`src/app.js` 中 `POST /admin/reports/:id/deep-review/:action` 仅对 `action === 'quota'` 写入 `scope: 'deep-review-quota'` 与 `reportId`，`estimate` / `submit` / `refresh` / `recover` / `clean` / `discard` 的成功与 `UserError` 提示均写入无作用域全局 Flash 并 `303` 跳回 `/admin/reports/:id#deep-review`。由于浏览器定位在 `#deep-review` 区块，顶部全局提示位于视口上方，管理员执行「删除预估并清理」或遇到上游错误时常误以为操作无反馈。
2. **整页刷新破坏连续操作**：全部 7 个动作均为原生表单提交 + `303` 重定向 + 整页重载。操作后页面滚动位置、已展开的「查看外审原文」`<details>`、已选版本/深度下拉状态以及键盘焦点全部丢失，估算后紧接着提交、连续刷新进度、逐条清理或删除记录等高频操作体验割裂。
3. **脚本协同缺口**：`public/js/admin.js` 现有全局 `submit` 监听未检查 `e.defaultPrevented`，会在异步拦截后经 `setTimeout(..., 0)` 错误禁用按钮，且仅覆盖显式 `button[type=submit]` 而漏掉省略 `type` 的 `quota`/`refresh` 按钮；全局 `data-confirm` 的 4 秒还原定时器也未与异步提交流程隔离。

### 1.2 可量化成功标准

- **全动作就近反馈（7/7）**：`quota`、`estimate`、`submit`、`refresh`、`recover`、`clean`、`discard` 的全部成功与失败结果均在 `#deep-review` 面板内展示，页面顶部全局 Flash 区域不再重复渲染同一条 Deep Review 结果；`discard` 删除最后一条记录后，成功文案（含「已删除预估记录并清理远端文档」「已删除失败记录并清理远端文档」）仍留在面板内可见。
- **局部异步无刷新（渐进增强）**：JS 可用时点击任意 Deep Review 按钮（含带 `formaction` 的「提交外审」与 `data-confirm` 二次确认按钮）不触发整页导航、不改变 URL、不跳回页顶，仅更新 `#deep-review` 区块；连续「预估 → 提交 → 刷新 → 清理/删除」无需刷新整页，隐藏 `requestId` 与 `_csrf` 保持有效。
- **无 JS 回退完整（100% 兼容）**：禁用 JS 或 `fetch` 不可用时，7 个动作仍通过原生表单 POST + `303` 回跳 `/admin/reports/:id#deep-review` 在面板内消费一次性作用域 Flash；面板未渲染、跨报告或跨页消费时回退至顶部全局 Flash。
- **安全与容错零回归**：AJAX 路径（含路由内 `UserError` 及 `app.setErrorHandler` 捕获的 413/415/429/5xx）一律不设置 `rs_flash` Cookie、不返回 `303`；`401`/`403`/非 JSON/HTML 错误页/超时/乱序响应与 `html: null`（404/503）均在面板内给出可读提示、不注入整页 HTML、不清空已有面板并恢复按钮可用；鉴权、CSRF、同源、`rejectMultipart`、审计、事务/`busy`/幂等及脱敏边界完全保持。

## 2. 范围与非目标

### 2.1 本次范围

- **服务端作用域 Flash 泛化**：将 `rs_flash` 作用域由仅限 `quota` 泛化至全部 Deep Review 动作（兼容存量 `deep-review-quota` Cookie），维持一次性消费及未渲染/跨报告/跨页回退顶部全局 Flash 的契约。
- **服务端 JSON 内容协商与片段复用**：在 `POST /admin/reports/:id/deep-review/:action` 及关联守卫/错误处理器中支持按 `Accept: application/json` 返回结构化 JSON 响应，复用单一 `deepReviewPanel()` 渲染最新面板 HTML 片段与新的 `requestId`。
- **面板结构与样式微调**：保留 `.deep-review-quota` 就近展示 `quota` 结果的布局，新增稳定的面板级结果区 `.deep-review-feedback` 承载其余 6 个动作及客户端容错提示；为记录行与原文 `<details>` 增加稳定标识属性；补充窄屏折行与无遮挡样式。
- **前端渐进增强交互**：在 `public/js/admin.js` 中拦截 `#deep-review` 表单提交，实现 `formaction` 解析、`data-confirm` 协同、全板按钮在途互斥、递增序号防乱序、展开态/表单选值保留、焦点安全回落与全场景异常容错。
- **测试、文档与版本同步**：更新与新增服务端、视图、CSS 及 `admin.js` VM 交互测试；同步 `docs/usage.md`，并按仓库规约在代码 PR 同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`（方案 PR 本身不修改这些文件）。

### 2.2 非目标与范围红线

- 不修改 Google Deep Review API 协议、OAuth/ADC 凭据读取逻辑、数据库 schema/迁移、审计事件名或字段口径（不记录原文/凭据）。
- 不修改 `src/services/deep-reviews.js` 与 `src/services/deep-review-client.js` 的核心业务逻辑、事务、`busy` 锁、幂等或上游错误脱敏文案。
- 不修改「再次提交审议」携带外审原文的服务端与执行器链路（`src/views/admin-topics.js`、`src/routes/topics.js`、`discuss/worker.py`）。
- 不修改其他后台页面表单提交流程或全局 Flash 通用机制；不引入 SPA、客户端模板引擎、新 npm 依赖、轮询、URL 参数传消息或 `localStorage`/`sessionStorage` 持久化。
- 不触碰 `.github/workflows/`、`.github/tri-agent.json`、`scripts/ci/` 等控制面。
- **适度设计约束**：服务端作为唯一 HTML 渲染源（直接复用 `deepReviewPanel()`），客户端仅用 `DOMParser` 提取 `#deep-review` 内容替换节点，不为每个动作维护独立前端渲染模板；并发控制采用「整块面板提交按钮在途互斥 + 递增序号兜底」，不引入复杂的行级并发合并状态机。

## 3. 现状与约束

### 3.1 相关模块与当前数据流

1. **路由与守卫（`src/app.js`、`src/lib/request-guards.js`）**：
   - 后台子插件 `preHandler` 按序执行：未登录 POST 返回 `401 text/plain`；非同源 POST 返回 `403 text/plain`；非 multipart 且 CSRF 不匹配返回 `403 text/plain`。
   - `POST /admin/reports/:id/deep-review/:action` 配置 `{ bodyLimit: 16384, preHandler: rejectMultipart }`；multipart 请求由 `rejectMultipart` 直接返回 `415 text/plain`，超 16 KiB 请求体由 Fastify 解析阶段抛出 `413` 进入 `app.setErrorHandler`。
   - 路由处理函数调用 `deepReviews.run(req.params.id, req.params.action, req.body || {}, actor(req))`，无论成功还是 `UserError` 均写 `rs_flash` 并 `303` 跳转 `/admin/reports/${Number(req.params.id)}#deep-review`。
   - `app.setErrorHandler` 当前对所有已登录 `/admin` POST 且 `status < 500 && status !== 429` 的错误统一写无作用域 `rs_flash` 并 `303` 跳转 `referer`，对 `5xx` 返回整页 HTML 错误页。
   - `onSend` 钩子已为全部 `/admin` 响应统一设置 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 等基础安全头。
2. **服务层（`src/services/deep-reviews.js`、`src/services/deep-review-client.js`）**：
   - 支持 7 个动作：`quota`、`estimate`、`submit`、`refresh`、`clean`、`discard`、`recover`。
   - 单次上游请求超时 45 秒（`AbortSignal.timeout(45000)`），`estimate`/`submit` 遇远端文档 404 时最多自动重传并重试一次；Fastify 默认 `requestTimeoutMs` 为 120 秒。
   - `deepReviews.run()` 返回中文成功/状态文案，业务或上游异常均抛出脱敏 `UserError`（含明确 HTTP 状态码：400/404/409/413/429/502/503/504），不透传凭据、Access Token 或上游原始响应体。
   - `submit` 超时（504/5xx/408）时会将数据库记录更新为 `submitting` 以便「用原请求恢复」；`estimate` 上游失败时会将记录更新为 `failed`（无 `operation_name`）以便「删除失败记录并清理」。
3. **视图与样式（`src/views/admin.js`、`public/css/admin.css`）**：
   - `deepReviewPanel()` 当前为模块内部函数，通过 `html` 模板标签对全部动态值（包括 `row.raw_text`、`row.estimate`、`row.error` 与 Flash 文案）自动 HTML 转义，并为预估/提交表单生成随机 `requestId`（`randomUUID()`）。
   - `reportAdminPage()` 当前仅消费 `flash.scope === 'deep-review-quota'` 且 `flash.reportId === report.id && deepReviews` 的消息。
   - `quota` 与 `refresh` 按钮未显式写 `type="submit"`，依赖 HTML `<form>` 内 `<button>` 默认提交语义。
4. **前端脚本（`public/js/admin.js`）**：
   - CSP 约束为 `script-src 'self'`、`connect-src 'self'`、无内联脚本。
   - 全局 `click` 委托处理 `button[data-confirm]` 的两次点击确认与 4 秒自动还原定时器；全局 `submit` 委托无条件在 `setTimeout(..., 0)` 中禁用 `button[type=submit]`。
   - `test/views.test.js` 通过 `node:vm` `runInNewContext` 直接加载执行 `public/js/admin.js`，部分既有测试上下文不注入 `fetch`、`window`、`clearTimeout` 或 `DOMParser`，新增代码须做好特性检测并保持对极简 VM 上下文的兼容。

### 3.2 安全与兼容性边界

- **不可信输入边界**：`raw_text`、错误文案与上游响应均属不可信输入。服务端返回的 `html` 片段必须由 `html` 模板完整转义；客户端渲染自身容错提示（401/403/网络/超时/非 JSON/`html: null`）只能经 `textContent` 写入 DOM，禁止将任意字符串拼接为 HTML。
- **鉴权与防伪边界**：不放宽会话鉴权、Origin 同源校验、会话绑定 CSRF、`rejectMultipart` 或 16 KiB `bodyLimit`。异步请求必须使用 `application/x-www-form-urlencoded` 编码发送表单字段（不得使用 `multipart/form-data`，避免触发 `rejectMultipart` 415），且带 `credentials: 'same-origin'`。
- **零持久化边界**：不将结果或错误写入 URL 查询参数、数据库、Cookie（AJAX 路径禁止写 `rs_flash`）或 `localStorage`/`sessionStorage`。
- **滚动升级兼容**：无数据库迁移、无环境变量变更、无执行器变更；`reportAdminPage()` 同时识别新作用域 `deep-review` 与旧作用域 `deep-review-quota`，避免发布瞬间已有 `rs_flash` Cookie 行为退化。

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 选择器 | 对应测试文件 |
|---|---|---|---|
| 已有（拟修改） | `src/lib/negotiate.js` | 已有 `prefersMarkdown()`；拟新增导出 `prefersJson()` | `test/report-review.test.js`（或单元断言） |
| 已有（拟修改） | `src/app.js` | `setFlash()`、`app.setErrorHandler()`、`POST /admin/reports/:id/deep-review/:action` | `test/report-review.test.js` |
| 已有（拟修改） | `src/views/admin.js` | `deepReviewPanel()`（拟改为命名导出）、`reportAdminPage()` | `test/views.test.js`、`test/report-review.test.js` |
| 已有（拟修改） | `public/js/admin.js` | 全局 `data-confirm` 点击委托、全局 `submit` 委托；拟新增 `#deep-review` 异步提交增强模块 | `test/views.test.js` |
| 已有（拟修改） | `public/css/admin.css` | `.deep-review-quota`；拟新增 `.deep-review-feedback` 及窄屏折行/聚焦规则 | `test/views.test.js` |
| 已有（只读复用） | `src/lib/request-guards.js` | `rejectMultipart()`（非 AJAX 路径直接复用） | `test/report-review.test.js` |
| 已有（只读复用） | `src/services/deep-reviews.js` | `createDeepReviews()`、`list()`、`run()`（不改行为） | `test/report-review.test.js` |
| 已有（只读复用） | `src/services/deep-review-client.js` | `deepReviewClient()`、`topologies`（不改行为） | `test/report-review.test.js` |
| 已有（拟修改） | `test/report-review.test.js` | 现有 7 动作、作用域 Flash 与旧「非 quota 走顶部」断言；拟更新并新增 AJAX 契约测试 | 自身 |
| 已有（拟修改） | `test/views.test.js` | 现有 Deep Review 视图/样式断言与 `admin.js` VM 测试；拟更新并新增面板反馈与前端交互回归 | 自身 |
| 已有（代码 PR 同步） | `docs/usage.md` | `### Deep Review` 段落与「本文更新历史」 | `test/check-sensitive.test.js` |
| 已有（代码 PR 同步） | `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 版本号与变更日志同步 | `npm run check:pre-merge` |

### 4.2 服务端接口与数据契约

#### 1. 内容协商函数 `prefersJson(accept)`

在 `src/lib/negotiate.js` 新增导出 `prefersJson(accept)`，沿用 `prefersMarkdown()` 的 RFC 9110 权重解析规则（最多解析 32 段、严格校验 qvalue）：

- 仅当 `Accept` 显式包含 `application/json` 且 `q > 0`，并且其权重不低于最具体的 HTML 权重（按 `text/html` → `text/*` → `*/*` 取值，未列出按 `0`）时返回 `true`。
- 浏览器默认导航 `Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8` 或空 `Accept` 一律返回 `false`，确保原生表单提交始终走 `303` + `rs_flash` 回退路径。

#### 2. 作用域 Flash 契约（无 JS / 原生提交路径）

- 扩展 `setFlash(reply, type, text, target = null)` 支持可选 `target.action` 字段，写入 `rs_flash` Cookie 的 JSON 结构为：

```json
{
  "type": "ok",
  "text": "已删除预估记录并清理远端文档",
  "scope": "deep-review",
  "reportId": 42,
  "action": "discard"
}
```

- 仅当 `req.params.id` 为有效正安全整数时构造作用域对象 `{ scope: 'deep-review', reportId, action }`；无效报告编号时 `target = null`（安全回退顶部全局 Flash）。
- `reportAdminPage()` 判断条件更新为：`(flash.scope === 'deep-review' || flash.scope === 'deep-review-quota') && flash.reportId === report.id && deepReviews`。
  - 命中时构造 `deepReviewFlash = { type: flash.type, text: flash.text, action: flash.scope === 'deep-review-quota' ? 'quota' : (flash.action || '') }` 传入 `deepReviewPanel()`，同时令 `layoutFlash = null`（页面顶部全局 Flash 不渲染）。
  - 面板未渲染（`deepReviews === null`）、报告 ID 不匹配或访问其他后台页面时，`layoutFlash` 保持原 `flash` 并在顶部全局区域消费，随后由 `takeFlash()` 清除 `rs_flash` Cookie，不丢失也不误展示。
- 其他后台路由调用 `setFlash(reply, type, text)` 时不传 `target`，行为与旧版完全一致。

#### 3. 异步 JSON 响应契约（`POST /admin/reports/:id/deep-review/:action`）

当请求满足 `prefersJson(req.headers.accept)` 时进入 AJAX 响应路径，设置 `req.negotiated = true`（响应头附带 `Vary: Accept`，并沿用 `/admin` 的 `Cache-Control: no-store`）。所有 AJAX 分支**禁止**调用 `setFlash()`、**禁止**返回 `303`。

响应体统一采用以下 JSON 契约：

```json
{
  "ok": true,
  "action": "estimate",
  "type": "ok",
  "message": "低 / 中 / 高：USD 0.5 / USD 0.5 / USD 0.5（2 个样本）",
  "html": "<section class=\"panel\" id=\"deep-review\">...</section>"
}
```

字段与状态码约定如下：

| 场景 | HTTP 状态码 | `ok` | `type` | `message` | `html` | `rs_flash` / `303` |
|---|---|---|---|---|---|---|
| 7 个动作执行成功 | `200` | `true` | `'ok'` | `deepReviews.run()` 原样返回文案 | 服务端 `deepReviewPanel()` 最新渲染片段（含本次结果提示、最新记录列表、可用按钮与新 `requestId`） | 无 |
| 路由内 `UserError` 且报告存在、Deep Review 已启用（如 400 参数错、409 冲突/重复请求、413 正文超 20 MiB、429/502/504 上游失败或超时） | `error.status` | `false` | `'error'` | `error.message`（服务层既有脱敏文案） | 服务端 `deepReviewPanel()` 最新渲染片段（保留已有行并反映 `submit` 超时产生的 `submitting` 行或 `estimate` 失败产生的 `failed` 行，同时刷新 `requestId`） | 无 |
| 路由内 `UserError` 且报告不存在（404）或 Deep Review 未启用/凭据不完整（503） | `404` / `503` | `false` | `'error'` | `error.message` | `null`（客户端保留当前面板并就地展示错误提示） | 无 |
| `multipart/form-data` 请求（Deep Review 路由前置守卫） | `415` | `false` | `'error'` | `'该操作仅接受普通表单提交，不支持文件上传'` | `null` | 无 |
| `app.setErrorHandler` 捕获的已认证 AJAX 错误（`bodyLimit` 413、限流 429、其他 4xx、非 `UserError` 5xx） | `status`（413/429/4xx/500） | `false` | `'error'` | 4xx 为错误消息（超限为体积提示），5xx 固定为 `'服务器内部错误，请查看日志'` | `null` | 无 |
| 未登录（共享 `admin` `preHandler`） | `401` | — | — | `text/plain`：`'登录已过期，请重新登录'`（保持不变） | — | 无 |
| 来源/CSRF 失败（共享 `admin` `preHandler`） | `403` | — | — | `text/plain`：`'来源校验失败'` / `'表单已过期，请刷新页面后重试'`（保持不变） | — | 无 |

#### 4. 错误处理器与 Multipart 守卫协同

- **Multipart 守卫**：Deep Review 路由的 `preHandler` 在 `req.isMultipart()` 为真时，若 `prefersJson(req.headers.accept)` 则直接返回上述 `415` JSON（`html: null`）；否则委托 `rejectMultipart(req, reply)` 返回原有 `415 text/plain`。其他后台路由继续直接使用 `rejectMultipart`，不受影响。
- **`app.setErrorHandler`**：新增辅助判断 `isDeepReviewActionPost(req)`（`req.method === 'POST'` 且去查询串后的路径匹配 `/^\/admin\/reports\/([^/]+)\/deep-review\/([^/]+)$/`）：
  - 当 `req.admin && isDeepReviewActionPost(req) && prefersJson(req.headers.accept)` 时：直接返回 `reply.code(status).send({ ok: false, action, type: 'error', message, html: null })`（含 413、429、4xx、5xx），绝不写 `rs_flash`、绝不返回 `303`、绝不输出 HTML 错误页。
  - 当 `req.admin && isDeepReviewActionPost(req) && !prefersJson(req.headers.accept) && status < 500 && status !== 429` 时：对有效正整数 `reportId` 写入 `{ scope: 'deep-review', reportId, action }` 作用域 Flash 并 `303` 跳回 `/admin/reports/${reportId}#deep-review`，使无 JS 场景下的 413 同样在面板内呈现。
  - 其余路由与未认证路径保持 `app.setErrorHandler` 现有逻辑不变。

### 4.3 面板视图与样式设计

#### 1. `deepReviewPanel()` 结构（`src/views/admin.js`）

将 `deepReviewPanel(report, versions, rows, paidKey, csrf, feedback = null)` 改为命名导出，供 `reportAdminPage()` 与 `src/app.js` 共同调用，确保 SSR 与 AJAX 返回的 HTML 结构完全同源：

- 根节点保持 `<section class="panel" id="deep-review">`，维持既有锚点、样式与测试选择器兼容。
- 面板标题 `<h2 tabindex="-1">Google Deep Review</h2>` 支持程序化焦点兜底（不改变键盘 Tab 顺序）。
- **额度区 `.deep-review-quota`**：保持查询表单与结果并列换行；当 `feedback && feedback.action === 'quota'` 时，在查询表单后渲染 `<div class="flash ${type} deep-review-quota-result" data-deep-review-result tabindex="-1" role="${role}">${feedback.text}</div>`（成功 `role="status"`、失败 `role="alert"`），完整保留 #372 交互与布局。
- **面板级稳定结果区 `.deep-review-feedback`**：置于预估/提交表单与记录列表提示之间，始终存在于 `#deep-review` 内（空时由 CSS `:empty` 隐藏不占高），带 `data-deep-review-feedback` 属性：
  - 当 `feedback && feedback.action !== 'quota'` 时，在其中渲染 `<div class="flash ${type} deep-review-result" data-deep-review-result tabindex="-1" role="${role}">${feedback.text}</div>`。
  - 无论记录列表增删或变为空列表（例如 `discard` 删除最后一条预估记录），该区域均稳定留在面板内可见。
- **记录行与原文折叠标识**：每条记录容器补充 `data-deep-review-row="${row.id}"`，外审原文 `<details class="fold">` 补充 `data-deep-review-raw="${row.id}"`，便于局部更新时按记录 ID 精确恢复已展开原文及判定触发按钮是否已被移除。
- **语义与转义**：所有提示文本与 `row.raw_text` 继续通过 `html` 标签模板自动转义；不输出任何内联事件处理器或内联 `<script>`。

#### 2. 样式约束（`public/css/admin.css`）

- 保留 `.deep-review-quota` 与 `.deep-review-quota .flash` 现有规则不变。
- 新增 `.deep-review-feedback` 与 `.deep-review-feedback .flash` 规则：正常文档流布局（禁止 `position: absolute`），设置 `min-width: 0; max-width: 100%; overflow-wrap: anywhere;`，空容器 `:empty { display: none; margin: 0; }`；为 `#deep-review .field` 补充 `min-width: 0; overflow-wrap: anywhere;` 确保窄屏长费用/错误文案折行不横向溢出、不遮挡按钮或表单控件。
- 为 `[data-deep-review-result]:focus-visible` 与 `#deep-review > h2:focus-visible` 提供一致的焦点轮廓，鼠标点击触发的焦点迁移不出现突兀外框。

### 4.4 前端渐进增强与容错设计（`public/js/admin.js`）

#### 1. 与全局监听的协同改造

- **全局 `data-confirm` 点击委托**：
  - 点击已禁用按钮（`btn.disabled`）直接忽略，避免误触确认态。
  - 保留既有 3 行核心确认态赋值语句以兼容既有静态正则测试，同时记录该按钮的原始文案与 4 秒定时器句柄（例如挂在按钮元素属性或闭包 WeakMap），暴露内部清理辅助函数 `disarmConfirmButton(btn)`；调用 `clearTimeout` 前先判断 `typeof clearTimeout === 'function'` 以兼容极简 VM 测试环境。
- **全局 `submit` 委托**：
  - 在事件入口与 `setTimeout(..., 0)` 回调内均检查 `if (e.defaultPrevented) return;`；异步拦截的表单一旦 `preventDefault()`，全局监听器不再延迟永久禁用其提交按钮。

#### 2. `#deep-review` 异步提交流程

初始化阶段查找 `document.getElementById('deep-review')`；若不存在或运行环境缺少 `fetch`（或 `URLSearchParams`），直接跳过增强，完全保留原生表单 POST 行为。

当 `#deep-review` 内任意表单触发 `submit` 事件时（监听直接绑定在 `#deep-review` 根节点上，既先于 `document` 全局监听执行，又在局部更新内部子节点时保持绑定不丢失）：

1. **在途互斥检查**：若当前面板已有异步请求在途（`inFlight === true`），立即 `e.preventDefault()` 并返回，杜绝连点与面板内并发冲突。
2. **目标解析与校验**：
   - 优先读取 `e.submitter`（兼容无 `e.submitter` 时回退最近点击的面板内提交按钮）；若该按钮存在 `formaction` 属性，取 `submitter.getAttribute('formaction')`，否则取 `form.getAttribute('action')`。
   - 校验目标地址为同源且路径匹配 `/^\/admin\/reports\/\d+\/deep-review\/([a-z]+)$/`，提取触发动作名 `action`；不匹配时不拦截。
3. **拦截与准备**：
   - 调用 `e.preventDefault()`。
   - 对 `#deep-review` 内所有处于 `armed` 状态的 `button[data-confirm]` 执行清理（取消 4 秒定时器、移除 `.armed`、清空 `dataset.armed`、恢复按钮原始文案）。
   - 采集更新前快照：`openRawIds`（当前处于 `open` 态的 `[data-deep-review-raw]` 集合）、预估/提交表单当前选中的 `version` 与 `topology` 值、`hadFocusInside`（`document.activeElement` 是否在 `#deep-review` 内）以及触发器标识 `{ action, rowId }`。
   - 按 `application/x-www-form-urlencoded` 编码表单字段（收集表单内所有有效命名控件及必要时 `submitter` 的 `name`/`value`，不发送 `multipart/form-data`）。
4. **全板禁用与超时保护**：
   - 置 `inFlight = true`，递增面板请求序号 `mySeq = ++reqSeq`，给 `#deep-review` 设置 `aria-busy="true"`。
   - 禁用 `#deep-review` 内**全部**提交按钮（覆盖 `button:not([type])`、`button[type=""]`、`button[type="submit"]`、`input[type="submit"]`，确保省略 `type="submit"` 的 `quota` 与 `refresh` 按钮一并禁用）。
   - 启动 `AbortController`（若可用）与客户端超时定时器（高于服务端 45 秒单次上游超时并与 Fastify `requestTimeoutMs = 120000` 对齐，设为 `125000` ms）；超时后中止请求、若 `mySeq === reqSeq` 则释放 `inFlight`、恢复全板按钮可用并在面板内展示超时错误提示。
5. **响应处理与乱序丢弃**：
   - `fetch` 完成后先清理超时定时器；若 `mySeq !== reqSeq`（说明此前超时后已发起了新请求），直接丢弃该迟到响应，绝不覆盖最新 DOM 或状态。
   - 释放 `inFlight = false`，移除 `aria-busy`，按以下决策树处理：
     - **`res.status === 401 || res.redirected`**：保留当前面板不清空，恢复全部按钮可用，在面板内以 `role="alert"` 展示「登录已过期，请重新登录。」（`textContent` 写入）。
     - **`res.status === 403`**：保留当前面板不清空，恢复全部按钮可用，区分来源校验失败与表单过期文案，以 `role="alert"` 展示可读提示（提示刷新页面后重试）。
     - **合法 JSON（`content-type` 含 `application/json` 且解析为含字符串 `message` 的对象）**：
       - 若 `typeof data.html === 'string' && data.html.trim()`：使用 `DOMParser`（或 `<template>`）解析片段，仅提取其中的 `section#deep-review` 节点（若找不到 `section#deep-review` 则视作异常响应走非 JSON 容错，绝不注入整页 HTML）。用新 `section#deep-review` 的子节点替换当前 `#deep-review` 的子节点，并：
         1. 按 `openRawIds` 恢复仍存在的 `[data-deep-review-raw]` 的 `open` 状态；
         2. 若新表单中仍存在原 `version`/`topology` 选项值，恢复用户先前选择（`_csrf` 与 `requestId` 始终采用服务端新值）；
         3. 焦点管理：仅当 `hadFocusInside` 为真时执行——若原触发按钮在新 DOM 中仍存在，聚焦该按钮；若触发按钮因记录删除（`discard`）、远端已清理（`clean`）或状态终结（`refresh`/`recover`）已被移除，则将焦点移至面板内 `[data-deep-review-result]`，若不存在则移至 `#deep-review > h2`，均使用 `{ preventScroll: true }` 防止页面跳动。
       - 若 `data.html === null`（404 报告已删除、503 未启用、413/415/429/5xx 等）：保留当前面板记录与表单不清空，恢复全部按钮可用，清除面板内旧结果节点后在对应结果区（`action === 'quota'` 放 `.deep-review-quota`，其余放 `[data-deep-review-feedback]`）用 `textContent` 插入 `role="alert"`（或 `role="status"`）提示，并保持焦点不丢失。
     - **非 JSON / HTML 错误页（如网关 502/504 HTML 页或解析失败）**：绝不把响应体注入 DOM；保留当前面板，恢复全部按钮可用，按状态码（429 提示请求频繁，其余提示请求失败请刷新重试）在面板内写入 `role="alert"` 提示。
     - **网络异常（`fetch` reject 且非超时中止）**：保留当前面板，恢复全部按钮可用，在面板内写入「网络异常，请求未能完成，请检查连接后重试。」`role="alert"` 提示。

### 4.5 关键不变量核对

- **单源渲染不变量**：服务端 `deepReviewPanel()` 是记录行、按钮状态、空列表提示、`requestId` 与转义 `raw_text` 的唯一生成源；客户端不拼接任何 HTML 字符串。
- **零重复提示不变量**：AJAX 响应永不写 `rs_flash` Cookie；无 JS 路径下目标报告且面板可见时 `layoutFlash` 必为 `null`。
- **零旧 `requestId` 复用不变量**：每次成功或路由内 `UserError` 返回非空 `html` 均调用 `deepReviewPanel()` 重新生成 `randomUUID()`，覆盖表单隐藏 `requestId`。
- **面板不清空不变量**：任何 `html: null`、401、403、非 JSON、网络或超时失败分支均只更新面板内提示节点并恢复按钮，绝不清空 `#deep-review` 已有记录。

## 5. 测试与验收

### 5.1 验收条件与自动化测试映射（CI 自动测试项）

全部测试由 `npm test`（`node --test test/*.test.js`）及 `npm run check:pre-merge` 在 CI 自动执行：

| Issue 验收条件 | 测试文件 | 覆盖要点 |
|---|---|---|
| 7 动作成功/失败均在 `#deep-review` 内展示、顶部无重复；`discard` 两种文案在行移除后仍可见；脱敏文案与 `role="status"`/`role="alert"` 语义 | `test/report-review.test.js`、`test/views.test.js` | 更新旧「非 quota 走顶部」测试为全 7 动作（`quota`/`estimate`/`submit`/`refresh`/`recover`/`clean`/`discard`）成功与失败均落入 `#deep-review`、顶部 `topFlashOf()` 为空；验证 `discard` 删除 estimated 与无 operation 的 failed 行后提示留在面板且空列表提示隐藏；验证 `role="status"`/`role="alert"` 与脱敏错误文案 |
| JS 局部异步更新不刷新、不改 URL/滚动、仅更新 `#deep-review`、正确使用 `formaction` 与 `data-confirm` | `test/views.test.js`（`admin.js` VM 交互测试） | 在 VM 环境中真实运行 `public/js/admin.js`：验证 `estimate` 与带 `formaction` 的 `submit` 发送至正确端点；验证 `data-confirm` 首次点击不发 `fetch`、二次点击放行并立即清理 `armed` 与 4 秒定时器；验证仅替换 `#deep-review` 子树、其他区域不动、保留展开的 `<details>` 与 `version`/`topology` 选值 |
| 局部更新刷新 `requestId`/CSRF，连续操作不误报；在途全板按钮禁用防重复提交 | `test/report-review.test.js`、`test/views.test.js` | 服务端 AJAX 测试验证连续 `estimate` → `submit` → `refresh` → `clean` → `discard` 每次返回新 `requestId` 与最新记录/按钮；VM 测试验证任一请求在途时 `#deep-review` 内全部提交按钮（含未写 `type="submit"` 的 `quota`/`refresh`）被禁用、再次提交被拦截、全局 `submit` 监听不错误永久禁用按钮 |
| 无 JS 回退 `303` + 一次性作用域 Flash；未渲染/跨报告/跨页回退顶部；其他后台 Flash 不变；AJAX（含 413/415/5xx）无 `303`/无 `rs_flash` | `test/report-review.test.js`、`test/views.test.js` | 验证无 `Accept: application/json`（含浏览器默认 `Accept`）走 `303` + `scope: 'deep-review'` + `reportId` + `action`，GET 一次消费后清除；验证未启用（`rows === null`）、跨报告、跨页（`/admin`）及旧 `deep-review-quota` 均正确回退或兼容；验证报告保存等普通后台操作 Flash 不变；验证 AJAX 成功、业务错误、413 `bodyLimit`、415 `multipart` 与 5xx 均无 `rs_flash` Cookie、无 `303` |
| 安全与数据契约无回归：鉴权/CSRF/同源/`rejectMultipart`/体积/业务状态码/审计/事务与脱敏 | `test/report-review.test.js` | 验证 AJAX 下 `401`、`403`（CSRF/Origin）、`415`、`413`、`404`、`409`、`429`、`502`、`503`、`504` 状态码精确保持；验证审计记录 `outcome` 完整且不含原文/凭据；验证 `raw_text` HTML 转义、JSON/HTML/日志均不含 `private-*` 凭据或上游原始错误体 |
| 异步失败容错（401/403/404-503 `html: null`/非 JSON HTML/网络错误/超时/乱序）；焦点不落 `body`；窄屏防溢出 | `test/views.test.js` | VM 测试覆盖 401、403、404/503 `html: null`、HTML 502 错误页、网络 reject、超时中止与迟到乱序响应（旧序号响应被丢弃不覆盖新状态），断言均不注入整页 HTML、不清空现有面板、恢复全板按钮可用；断言按钮因 `discard`/`clean` 移除后焦点落到 `[data-deep-review-result]` 或 `h2`；CSS 规则测试断言 `.deep-review-feedback` 及 `#deep-review .field` 具备 `overflow-wrap: anywhere`、`min-width: 0`、`max-width: 100%` 且无 `position: absolute` |
| 文档与版本同步 | `docs/usage.md`、`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 代码 PR 同步更新 `docs/usage.md`（移除「表单错误会提示并刷新整页」，补齐全动作面板内反馈、局部更新与无 JS 回退说明）及版本清单，由 `npm run check:pre-merge` 校验 |

### 5.2 部署前人工核验项

无（本需求涉及的 7 个 Deep Review 动作、服务端 JSON 协商与错误处理器、无 JS 作用域 Flash 回退、局部 DOM 更新、焦点迁移、`data-confirm`/全局 `submit` 协同、乱序与异常容错及窄屏折行样式均由 CI 自动化与 `admin.js` VM 交互测试完整覆盖；无真实外部凭据协议变更、无数据库迁移、无执行器或部署脚本变动。部署后可按需在真实后台做常规体验抽检，不设部署前阻断项）。

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险 / 失败模式 | 影响 | 缓解措施 |
|---|---|---|
| 全局 `submit` 监听延迟禁用已拦截表单的按钮 | 异步请求结束后按钮仍被置灰无法再次点击 | 异步监听直接挂在 `#deep-review` 先于 `document` 触发并调用 `preventDefault()`；全局 `submit` 监听入口与 `setTimeout` 回调双重检查 `e.defaultPrevented` |
| `data-confirm` 4 秒定时器在异步请求中或面板未替换时错乱 | 按钮文案被旧定时器改写或误留红色 `armed` 态 | 异步提交瞬间统一清理面板内所有 `armed` 按钮及其定时器并复原原始文案 |
| `FormData` 直接作为 `fetch` body 触发 `multipart/form-data` | 请求被 `rejectMultipart` 拒绝返回 415 | 显式序列化为 `URLSearchParams` 并设置 `Content-Type: application/x-www-form-urlencoded; charset=UTF-8` |
| 迟到响应覆盖后续操作状态 | 超时后管理员再次操作，旧请求返回把新列表覆盖掉 | 面板级单调递增 `reqSeq`，任意异步回调先比对 `mySeq === reqSeq`，不等即丢弃 |
| 代理或异常返回整页 HTML 被注入 `#deep-review` | 面板被替换为登录页或错误页，破坏页面结构 | 严格校验 `Content-Type: application/json`、合法 JSON 对象结构及 `DOMParser` 提取出的 `section#deep-review` 节点，任一不满足均拒绝对面板做 DOM 替换 |
| 既有 `test/views.test.js` 极简 VM 上下文缺少 `fetch`/`clearTimeout`/`DOMParser` | `admin.js` 初始化抛异常导致旧单测或旧浏览器失效 | 所有浏览器新 API 调用前均做 `typeof` 特性检测，缺失时安全跳过增强并回退原生表单 |

### 6.2 回滚边界

- 本次改动仅涉及 5 个应用/静态文件（`src/lib/negotiate.js`、`src/app.js`、`src/views/admin.js`、`public/js/admin.js`、`public/css/admin.css`）及对应测试与文档，**无数据库 schema 变更、无环境变量变更、无外部协议变更**。
- 如上线后发现异常，可直接 `git revert` 对应代码提交并按常规流程重新构建部署；静态资源版本号由 `computeAssetVersion()` 基于文件内容哈希自动更新，浏览器会自动拉取回滚后的 `admin.js`/`admin.css`，无缓存残留或数据兼容风险。

### 6.3 需维护者确认的假设与决策点

1. **版本号级别**：因本次新增了向下兼容的 `Accept: application/json` 异步响应契约与后台局部更新能力，建议代码 PR 将版本从 `v1.94.9` 升为 **`v1.95.0`**（minor）；如维护者认为仍属既有面板交互修复，也可在代码阶段改为 `v1.94.10`（patch）。
2. **提示区双位布局**：方案保留 `quota` 结果紧随「查询滑动窗口额度」按钮右侧/下方（延续 #372 布局与测试语义），同时在预估/提交表单下方设立稳定的面板级 `.deep-review-feedback` 展示其余 6 个动作及面板级容错提示；两种提示互斥呈现（每次操作清除另一处的旧提示，保证面板内同一时刻只显示最新一次操作结果）。
3. **客户端超时阈值**：设为 `125000` ms（略高于 Fastify 默认 `requestTimeoutMs = 120000`），优先让服务端自身 `45s` 上游超时与 404 重试逻辑正常返回脱敏 `504` JSON，同时对彻底挂起的网络连接提供兜底中断与按钮解锁。

## 7. 实施顺序

预计总改动规模约 400–650 行（含测试与文档），属于单一后台功能域，适合在 **1 个 Code PR** 内按以下 4 个小步顺序实现与自测：

1. **Step 1 — 服务端内容协商、作用域 Flash 泛化与面板导出**：
   - 在 `src/lib/negotiate.js` 新增 `prefersJson()`；
   - 在 `src/views/admin.js` 导出 `deepReviewPanel()`，扩展 `reportAdminPage()` 消费 `deep-review`（兼容 `deep-review-quota`）作用域 Flash，补齐 `.deep-review-feedback` 与 `data-deep-review-row`/`data-deep-review-raw` 属性；
   - 在 `src/app.js` 扩展 `setFlash()` 支持 `action`，在 Deep Review 路由、multipart 守卫与 `app.setErrorHandler` 落地 AJAX JSON 协商与非 AJAX 作用域 Flash。
2. **Step 2 — 面板样式与窄屏折行**：
   - 在 `public/css/admin.css` 新增 `.deep-review-feedback`、`#deep-review .field` 折行与焦点轮廓样式，确保无 `position: absolute` 遮挡。
3. **Step 3 — `public/js/admin.js` 渐进增强与容错**：
   - 修复全局 `submit` 监听（尊重 `e.defaultPrevented`）并增加 `data-confirm` 定时器清理能力；
   - 实现 `#deep-review` 异步提交拦截、`formaction` 识别、全板提交按钮在途禁用、递增序号防乱序、`<details>` 展开态与表单选值保留、焦点安全回落及 401/403/`html: null`/非 JSON/超时/网络容错。
4. **Step 4 — 测试、文档与版本同步**：
   - 更新 `test/report-review.test.js` 与 `test/views.test.js` 覆盖全部新增与回归场景；
   - 更新 `docs/usage.md` 的 Deep Review 段；
   - 同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`，运行 `npm test` 与 `npm run check:pre-merge` 全绿通过。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `prefersJson()` 是否与 `prefersMarkdown()` 复用内部 `parseAcceptRanges()` 辅助函数，以及是否需要为 `prefersJson()` 单独拆分独立 `test()` 用例。
- 客户端解析 `data.html` 时在真实浏览器使用 `DOMParser` 与在 `node:vm` 测试环境兼容 `<template>` 或轻量模拟节点的具体适配方式。
- `disarmConfirmButton()` 存储定时器 ID 与原始文案的内部数据结构选择（WeakMap vs 元素自定义属性）。
- 401/403/429/网络异常/超时等纯客户端兜底提示文案的最终标点与细微措辞（只要满足清晰可读、区分登录过期与表单过期且不回显敏感信息即可）。
- `quota` 与 `refresh` 按钮是否补充显式 `type="submit"`（无论是否补充，客户端按钮选择器均须同时覆盖省略 `type` 的提交按钮）。
