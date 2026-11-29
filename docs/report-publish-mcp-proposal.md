# 报告解读发布 MCP 服务设计（提案 v3.1）

> 版本 v1.45.0 · 更新日期 2026-11-26 · 返回 [README](../README.md)
> 状态：决策已定（§10），评审修订完成（§11 修订记录），待批准后实施
> 基线：站点 v1.40.2 · 执行器 1.12.1 · 讨论组锁定 `5b22819` · 2026-11-22
> v3 要点：落定 4 个阻塞级架构/安全问题（跨分类覆盖、OAuth 多资源、信息泄露边界、draft 生命周期）与 3 处工程修订

## 1. 背景与目标

「报告解读」（interpretation 分类）报告由 AI 智能体生成（近期两份中英双语对照报告即此流程），目前发布走 `cli/publish.sh`（人工 CLI + 发布令牌）。实际暴露的痛点：

1. **生成端拿不到格式规约**：CNCF 篇首版 md 未按《报告双语对照格式规范》的 `en`/`zh` 成对围栏书写，上架后无对照双栏与切换，需人工转换重发——根因是生成规约与发布通道分离；
2. **发布状态不可机读**：是否直发、是否因敏感扫描入待审、当前版本号，都要登后台人工确认；
3. **CLI 与固定令牌对互联网多 Agent 接入不友好、安全性不足**：固定令牌无授权粒度、无吊销流程、无法区分接入方。

**目标**：参照简报上送（`/mcp/briefings`）的 MCP 能力（含 MCP OAuth），新增报告解读发布 MCP 服务，提供三个工具——发布前查询格式规约、发布报告、按 ID 查询发布状态——让多个外部 Agent 安全地完成「取规约 → 生成 → 自检 → 发布 → 跟踪」闭环。

**非目标**：不替代 `publish.sh`（并存，站内自有流程沿用）；不改动简报 MCP 行为（PR1 含简报全量回归）；不提供管理操作（下架、删除、改分类、改可见性仍走后台人工）；不扩散到其他报告分类（§10 决策 5）。

## 2. 现状分析

### 2.1 简报 MCP（参照架构，`src/routes/briefing-ingest.js`）

| 能力 | 实现 |
|---|---|
| 端点 | `/mcp/briefings`（StreamableHTTP **JSON 模式**，`@modelcontextprotocol/server` 2.3.1）+ HTTP 镜像 `/briefings-api/v1/briefings` |
| 工具 | `submit_tech_briefing` / `get_briefing_submission_status` / `list_authorized_feeds`，带 annotations、JSON Schema 输入输出、`structuredContent` |
| 认证 | MCP OAuth：公共客户端（PKCE）与 Basic 机密客户端；`/oauth/*` + `/.well-known/*`；scopes（`briefings:submit` 等）；续验 `revalidate`；未登记回调待确认 + TOTP 信任 |
| 幂等 | 相同内容重提交返回原回执（`duplicate` 标记） |
| 防护 | 每连接并发上限 2、固定窗口限流、正文上限、`no-store` 头、SDK 错误日志不含正文/凭据/扫描片段 |
| 待审流 | 合格机器新槽自动上架、修订与异常稿待审；待审异步通知管理员（`announcePending`） |

### 2.2 报告发布与既有约束（含本次评审核实的四个风险点）

- **发布路径**：`POST /api/v1/publish` → `store.createDraft`（敏感扫描 + 截断检测）→ 阻断/显式 draft 时 `202 pending`；否则 `commitDraft` → `{status: created|updated|unchanged, …}`；幂等靠 `source_sha256` 比对；
- **风险点 A（跨分类覆盖，已核实）**：`createDraft` 按 `overrides.slug` 或正文 `sourceKey` **全站匹配任意报告**（`src/services/store.js:1041-1044`），`commitDraft` 用 `meta.category` 直接覆盖目标报告分类并写新版本（`:1185` 起）——只获权发布报告解读的 Agent 传一个「技术研究」或**私密报告**的 slug（或撞 sourceKey）即可覆盖原报告、篡改分类并自动上架；
- **风险点 B（OAuth 与简报强耦合，已核实）**：`src/services/briefing-oauth.js:72,111` 将 resource 硬编码为 `${issuer}/mcp/briefings`，`target()` 拒绝其他路径；`BUSINESS_SCOPES` 与 `authorizationServerMetadata()` 写死简报 scope；`briefing_oauth_grants.channel_key/feed_ids` 为非空列（`src/db.js:273`），授权审批逻辑强依赖简报系列选择——**不能"直接加两个 scope 复用"，需多资源改造**；
- **风险点 C（信息泄露，已核实）**：站点 v1.4.0 安全基线——私密报告不向未获口令方暴露标题与链接标识（`src/app.js:517,646`）；「状态查询返回全部报告元数据」会经数字 id 枚举泄露私密/未上架报告；`/api/v1/publish` 的 `scan.hits` 含**命中原文片段 text 与内部规则名 ruleName**（`src/app.js:1337`），与 §7 脱敏约束矛盾；
- **风险点 D（draft 生命周期，已核实）**：`drafts.id` 为 12 位 base64url **字符串**（`store.js:1079`），非整数；`commitDraft` 审核结束后**物理删除** drafts 行（`store.js:1109,1254`）——Agent 轮询 `draft_id` 会在管理员批准/丢弃瞬间变成 404，无法区分终态；`createDraft` 每次插入新草稿（**无待审重试去重**），且 drafts 未持久化待审原因。

### 2.3 报告模型与格式规约

- 报告：数字 `id` + `slug` + `status` + `visibility` + 版本（`seq`/`label`）；drafts 含 `origin`/`created_by`；
- 格式规约：`docs/report-bilingual-format.md`——与报告解读分类**严格对应**；
- **生产镜像只 COPY `src`/`public`/`package.json`**——规约须内嵌 `src/` 并以测试守护同步。

## 3. 需求细化

| # | 用户故事 | 工具 |
|---|---|---|
| U1 | 作为生成报告的外部 Agent，经 OAuth 授权后，**发布前**获取当前有效的格式规约 | `get_interpretation_format_spec` |
| U2 | 作为外部 Agent，提交报告解读 md：干净扫描默认自动上架；命中敏感词转人工审核；站点可关自动上架全部待审；显式待审始终可用；**绝不越权覆盖其他分类或私密报告** | `publish_interpretation_report` |
| U3 | 作为外部 Agent，按发布返回的 ID 查询发布状态（**仅公开报告元数据与本客户端自己的草稿**） | `get_report_status` |

补充需求：R1 规约与站点同版；R2 规约含机器可读要点；R3 发布标识可回查且**终态可追踪**（审核后不 404）；R4 复用 `createDraft`/`commitDraft` 业务路径；R5 OAuth 接入方可注册/授权/吊销/续验；**R6 发布与状态查询的信息边界不低于站点既有安全基线**（私密不可枚举、扫描片段不外泄）。

## 4. 总体设计

```
外部 MCP Agent
   │ OAuth（PKCE 公共客户端 / Basic 机密客户端，reports:* scopes，resource=/mcp/reports）
   │ StreamableHTTP(JSON) /mcp/reports        ← 通用报告上传服务（一套骨架，不绑分类）
   ▼
src/routes/report-mcp.js（传输骨架：复用 briefing-ingest 的
   WebStandardStreamableHTTPServerTransport + safeOutput + 错误映射 + no-store
   + OAuth 身份与续验 + scopes 校验 + 401 WWW-Authenticate 挑战）
   ▼ 分类工具注册表（代码内配置，驱动 tools/list 生成）
   │   本期仅一条目：interpretation → { 规约模块, 工具集 }
   ▼ 工具层（通用发布内核 + 目标校验/去重/终态记录三个 MCP 专属守卫）
src/services/store.js 既有能力 + 新增：mcpPublishGuard / draft 去重与终态映射
src/content/report-format-spec.js（内嵌规约 + spec_version + sha256 + machine_rules）
```

- **服务通用、工具按分类**（决策 4）：`/mcp/reports` 通用（传输/OAuth/scopes/状态查询不绑分类）；发布与规约工具按分类注册（本期仅 interpretation）；注册表为代码配置，后台动态分类不自动出现工具（「有规约才有 MCP 发布通道」的编译期保证）；`get_report_status` 为通用工具；
- **认证（决策 1）**：复用 OAuth 基础设施，但需**多资源改造**（§5.0，阻塞点 B 的解法）；
- **规约源**：`src/content/report-format-spec.js`；同步测试守护与 `docs/report-bilingual-format.md` 严格一致。

### 4.1 OAuth 多资源改造（阻塞点 B 解法，独立成 PR1）

- **resource 严格隔离（RFC 8707）**：`briefing-oauth.js` 的 resource/target/metadata 全部参数化为 `resourceFor(path)`；`briefings:*` 的 access token **绝不接受**于 `/mcp/reports`（反之亦然）——token 的 audience 经 grants.resource 绑定，跨资源访问返回 401 + `invalid_token`；
- **存储（v3.1 修订：外键实坑）**：现网 `briefing_oauth_tokens/codes` 均定义硬外键 `REFERENCES briefing_oauth_grants(grant_id) ON DELETE CASCADE`（`src/db.js:275,277`）——report 的 grant_id 无法写入旧表。故**新增三张独立轻量表**：`report_oauth_grants`（scope、offline_access、resource 固定 `/mcp/reports`、续验字段，**不带 auto_publish 列**——一期自动上架由后台全局开关控制，未消费列不建，二期按客户端策略时再随迁移添加）、`report_oauth_codes`、`report_oauth_tokens`（外键指向 `report_oauth_grants`）；**仅共享 `briefing_oauth_clients`**（客户端注册与回调信任流程完全复用，同一 client_id 可分别授权两个 resource）；令牌与授权码在物理表层面彻底隔离；
- **回滚策略**：三张新表独立、旧简报表零改动——回滚 = DROP 三张新表（沿用本仓迁移说明惯例，注明「恢复 vN 须连同迁移前备份回退」）；
- **授权确认页按 resource 分流**：`/oauth/authorize` 依 `resource` 参数路由到简报确认页（选系列，行为不变）或报告确认页（展示 scopes 与「MCP 自动上架」站点开关状态）；
- **401 挑战（v3.1 修订：对齐 v1.21.3 简报实践经验）**：`/mcp/reports` 未认证返回
  `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp/reports", scope="reports:read reports:publish offline_access"`
  （`offline_access` 一并列入，避免 MCP 客户端不申请刷新令牌、1 小时后被迫重授权）；元数据列出 `reports:*` scopes（与简报侧互不混用）；
- **scopes**：`reports:publish`（发布工具）/ `reports:read`（规约与状态工具），与 `briefings:*` 命名空间隔离。

## 5. 工具契约

### 5.1 `get_interpretation_format_spec`（readOnly · idempotent · `reports:read` · 注册表条目：interpretation）

- 输入：`{}`（分类由工具本身表达）；
- 输出：
  ```json
  {
    "category": "interpretation",
    "spec_version": "（随站点版本）", "updated": "…", "digest": "<sha256>",
    "spec_markdown": "<报告双语对照格式规范 全文>",
    "machine_rules": { "fence_pairs": "…", "bold_flanking": "…", "version_bump": "…", "tags": "…",
      "checklist": ["围栏配对完整", "两侧结构对齐", "块内标题不进目录", "无交互 HTML", "版本号已升位"] }
  }
  ```
- 语义：返回当前部署版本的规约（R1）；规约模块缺失/校验失败 → 显式报错（失败安全）。

### 5.2 `publish_interpretation_report`（非 readOnly · idempotent · `reports:publish` · 注册表条目：interpretation）

- 输入：
  ```json
  {
    "content": "（必填）Markdown 全文，≤1 MiB",
    "filename": "可选，默认 report.md", "slug": "可选，匹配已有报告成为新版本",
    "title": "可选", "tags": "可选数组", "note": "可选 ≤200 字",
    "notify": "默认 true", "draft": "默认 false，显式待审（始终生效，优先级最高）"
  }
  ```
- **目标校验（阻塞点 A 解法，先于一切写操作）**：`slug` 命中已有报告（或正文 `sourceKey` 匹配到已有报告）时，强制校验 `target.category === 'interpretation'` **且** `target.visibility !== 'private'`；不符 → `409 target_not_allowed`（错误信息不含目标报告标题/可见性等任何元数据，防探测）；**未传 slug 时禁止凭 sourceKey 静默归并到非本分类报告**——MCP 工具层把 `findBySourceKey` 的匹配范围限定在 `category='interpretation'` 内，跨分类命中一律按新报告处理或显式报错（实现取显式报错，失败安全）；
- 输出：
  ```json
  {
    "status": "created | updated | unchanged | pending_review | duplicate_pending",
    "report_id": 123, "slug": "…", "title": "…",
    "published": true, "version": { "seq": 2, "label": "v1.1" }, "url": "…",
    "scan_summary": { "total": 0, "block": 0, "warn": 0, "mask": 0, "truncated": false, "hit_lines": [12, 40] },
    "format_check": { "en_fences": 18, "zh_fences": 18, "unpaired": 0, "strictly_alternating": true },
    "draft_id": "Ab3xYz9pQr2m", "review_url": "…/admin/drafts/Ab3xYz9pQr2m", "mcp_reason": "needs-review | manual-only"
  }
  ```
  - **扫描回执脱敏（阻塞点 C 解法）**：只返回 `scan_summary`（计数 + 命中行号列表 + 是否截断），**不返回命中原文片段与内部规则名**——外部 Agent 只需知道"哪行有问题、是否阻断"，原文与规则留在后台审核页；
  - **format_check（评审建议 1）**：服务端顺带统计 `en`/`zh` 围栏数量、未配对数与是否严格交替，非阻断——既不强拦非双语解读，又让 Agent 与审核页立即发现「零围栏」类事故（对 CNCF 首版事故的服务端兜底）；
- **发布语义（决策 2）**：后台「MCP 发布自动上架」开关（默认开）——开：干净扫描且非 `draft=true` → 直发；命中 block/截断 → 待审（`needs-review`）；关：全部待审（`manual-only`）；`draft=true` 恒待审（`manual-only`）；`unchanged`：source_sha 一致；直发后显式触发 `reportChanged(report.id)`（评审建议 2，对齐 `/api/v1/publish` 的 `src/app.js:1354` 路径）；
- **待审去重（阻塞点 D 解法之一）**：`createDraft` 前按 `(OAuth client_id, source_sha256)` 查找**仍处于待审状态的本人 MCP 草稿**（drafts.meta 持久化 `mcpClientId/mcpSourceSha/mcpReason`）——命中且内容一致 → 返回 `duplicate_pending` + 原 `draft_id`（不新建、不重复通知），幂等回执语义对齐简报 `duplicate`；内容不同 → 新草稿并覆盖 meta；
- `origin='mcp'`、`created_by=<client 标识>` 落审计。

### 5.3 `get_report_status`（readOnly · idempotent · `reports:read` · 通用工具）

- 输入：`{ "report": "<slug 或数字 id>" }` 或 `{ "draft_id": "<12 位 base64url 字符串>" }`（**类型修正**：阻塞点 D）；
- 输出（**信息边界修正，阻塞点 C 解法**）：
  ```json
  {
    "report_id": 123, "slug": "…", "title": "…",
    "status": "published | unpublished",
    "current_version": { "seq": 2, "label": "v1.1", "updated_at": "…" },
    "url": "…",
    "pending_draft": { "draft_id": "…", "mcp_reason": "needs-review | manual-only", "created_at": "…" }
  }
  ```
  - **仅 `visibility === 'public'` 且 `status === 'published'` 的报告**（v3.1 修订）：私密与**未上架**报告经 report 入口统一返回 404（未上架稿只通过本客户端自己的 `draft_id` 追踪待审状态，杜绝数字 id/slug 枚举与跨客户端侧信道）；
  - `draft_id` 入口**仅限本 OAuth 客户端创建的草稿**（`created_by` 匹配），不响应他端草稿；公开报告响应中的 `pending_draft` 字段**仅在草稿 `created_by` 匹配当前客户端时返回**（v3.1 修订：A 客户端不可见 B 客户端的待审草稿）；
- **终态追踪（阻塞点 D 解法之二）**：新增轻量表 `report_mcp_draft_outcomes(draft_id PK, state CHECK('published'|'discarded'), report_id, slug, at, client)`；`commitDraft` 上架或丢弃草稿时写入终态映射（drafts 行删除后仍可查）——Agent 凭 `draft_id` 轮询得到 `published`（附 report_id/slug/url）或 `discarded`，**审核完成后不再 404**；
- 查询不改变任何状态；review_url 仅对具备发布权的客户端返回。

## 6. 状态机与 ID 语义

```
content ──► 目标校验（category/visibility）──不符──► 409 target_not_allowed（无元数据回显）
              │ 通过；待审查重：同 client+source_sha 已有待审草稿 ──► duplicate_pending（返回原 draft_id）
              ▼
           draft（敏感扫描+截断检测）
              ├─ draft=true / 开关关 ──► pending_review（manual-only）
              ├─ 扫描 block / 截断 ───► pending_review（needs-review）──审核──┬─上架─► outcomes: published
              └─ 其余 ──► commitDraft ──► created / updated / unchanged       └─丢弃─► outcomes: discarded
```

- `draft_id` 为 12 位 base64url 字符串；终态经 outcomes 表可追踪（R3）。

## 7. 安全设计（对照审查规范）

| 面 | 措施 |
|---|---|
| 信任边界 | content 不可信：沿用清洗/截断/敏感扫描；工具输出不含草稿正文、**不含扫描原文片段与规则名**、不含私密报告元数据；规约模块为站点自产常量 |
| 越权（阻塞点 A） | 目标校验先于写操作：仅可覆盖 `interpretation` 且非私密的报告；跨分类 sourceKey 命中显式报错；错误回显零目标元数据 |
| 认证（阻塞点 B） | OAuth 多资源：resource 严格隔离（RFC 8707，跨资源 token 401 `invalid_token`）；scopes 最小授权；每请求续验；回调信任 + TOTP；客户端可吊销；`/mcp/reports` 独立 WWW-Authenticate 挑战 |
| 枚举防护（阻塞点 C） | 状态查询仅公开报告（私密统一 404）；draft 仅本人客户端；待审草稿不暴露标题以外内容 |
| 限流/并发 | 复用 `fixedWindow` + 每连接并发 2 + 1 MiB 上限 |
| 日志/通知 | SDK 错误日志无正文/凭据/扫描片段；待审通知正文仅含标题、原因与后台链接（评审建议 2），不附正文与扫描片段 |
| 爆炸半径 | 无管理工具；最坏影响 = 发布待审内容（开关关闭时可压至零直发）；只读 scope 无法发布 |
| 失败安全 | 规约校验失败显式报错；缺 scope 403；超限 429；敏感阻断必待审；**目标校验失败零信息回显** |

## 8. 验收标准

1. OAuth 授权（两客户端类型）+ 三工具闭环：取规约 → 生成+自检 → 发布 → 状态/终态追踪；
2. R2 验证：缺围栏配对/加粗违规的 md 可被 `machine_rules` 自检识别；服务端 `format_check` 同步给出围栏配对统计（评审建议 1）；
3. 幂等三态：相同 content 直发重试 → `unchanged`；待审重试 → `duplicate_pending` 返回同一 `draft_id`；审核后 `draft_id` 查询 → `published`/`discarded` 终态（不 404）；
4. 发布语义四分支 + **越权负例**：传技术研究/私密报告 slug → 409 且无目标元数据回显；sourceKey 跨分类命中 → 显式报错不归并；
5. 信息边界：私密报告按 id/slug 查询统一 404；他端 draft_id 查询 404；回执无扫描原文与规则名；
6. OAuth 隔离：`briefings:*` token 访问 `/mcp/reports` → 401；`reports:*` 访问 `/mcp/briefings` → 401；**简报全量行为零回归**（PR1 门禁）；
7. 全量回归（npm + Python + `check:pre-merge` + `check:sensitive`）+ 新增契约测试（三工具、目标校验、去重、终态、脱敏）；
8. `/api/v1/publish`（站内 CLI 通道）行为不变。

## 9. 分期与工作量（评审建议 3：三 PR 拆分）

| PR | 内容 | 风险隔离 |
|---|---|---|
| **PR1：OAuth 多资源改造** | `resourceFor` 参数化 + `report_oauth_grants/codes/tokens` 三张新表（含迁移说明与回滚）+ 客户端表共享 + 授权确认页按 resource 分流 + `/mcp/reports` protected-resource 元数据与 401 挑战（Bearer + offline_access）+ `reports:*` scopes + **简报全量回归** | 与报告发布逻辑完全解耦；简报零行为变更是合并门禁 |
| **PR2：发布内核守卫** | `report-format-spec.js` 内嵌 + 同步守护测试 + 后台「MCP 发布自动上架」开关 + drafts.meta（mcpClientId/mcpSourceSha/mcpReason）与待审去重 + `report_mcp_draft_outcomes` 终态表 + `format_check` 统计 + 通知边界 | store 层改动集中、可独立测试 |
| **PR3：`/mcp/reports` 服务** | 路由 + 分类工具注册表 + 三工具契约实现与测试 + 目标校验 + 文档（usage.md / tech-briefings.md 关联） | 前两 PR 就绪后纯增量 |

二期（待定）：按客户端粒度的自动上架策略；`GET /api/v1/reports/:id` HTTP 单查；按分类拆 scope；分类扩散（注册表加条目 + 新工具）。

## 10. 决策记录（2026-11-22 已确认）

| # | 决策点 | 结论 |
|---|---|---|
| 1 | 认证 | 复用简报 MCP OAuth 机制（v3 细化：需多资源改造，§4.1/PR1） |
| 2 | 发布语义 | 参考简报：干净默认自动上架、命中转人工；站点可关自动上架全部待审；`draft=true` 恒待审 |
| 3 | 状态查询范围 | 修正为**仅公开报告元数据 + 本客户端草稿**（私密统一 404，v3 评审阻塞点 C） |
| 4 | 服务与工具形态 | 服务通用 + 工具按分类注册（本期仅 interpretation 条目，无 category 参数） |
| 5 | 规约内容 | 严格对应 `docs/report-bilingual-format.md`，暂不扩散 |

## 11. 修订记录

### v3 → v3.1（2026-11-22 二次评审）

| 级别 | 修订 | 落点 |
|---|---|---|
| 阻塞（PR1） | 外键实坑：`briefing_oauth_tokens/codes` 硬外键指向 `briefing_oauth_grants`（`db.js:275,277`），report grant 无法复用——改为新增 `report_oauth_grants/codes/tokens` **三张独立表**（仅共享 clients），回滚 = DROP 三表 | §4.1 |
| 建议 | 401 挑战头对齐简报实践：`Bearer resource_metadata=…, scope="reports:read reports:publish offline_access"`（带 offline_access）；`report_oauth_grants` 不建未消费的 auto_publish 列 | §4.1 |
| 建议 | report 入口对未上架报告同样统一 404（仅本客户端 draft_id 可追踪）；公开报告的 `pending_draft` 仅在草稿 `created_by` 匹配当前客户端时返回 | §5.3 |

### v2 → v3（2026-11-22 首次评审）

| 级别 | 修订 | 落点 |
|---|---|---|
| 阻塞 1 | 跨分类覆盖/私密越权：目标校验（category+visibility）先于写操作、跨分类 sourceKey 显式报错、错误零元数据回显 | §5.2、§7 |
| 阻塞 2 | OAuth 多资源改造：`report_oauth_grants` 新表（旧表零改动）、RFC 8707 严格隔离、确认页分流、独立 401 挑战；独立为 PR1 | §4.1、§9 |
| 阻塞 3 | 信息边界：状态查询仅公开报告（私密 404）、draft 限本客户端；扫描回执只给计数+行号，无原文与规则名 | §5.2、§5.3、§7 |
| 阻塞 4 | draft 生命周期：`draft_id` 改 string；待审去重（drafts.meta）+ `report_mcp_draft_outcomes` 终态映射（审核后不 404） | §5.2、§5.3、§6 |
| 建议 1 | 回执附非阻断 `format_check`（围栏配对统计，服务端兜底零围栏事故） | §5.2 |
| 建议 2 | 直发显式触发 `reportChanged`；待审通知仅标题+原因+链接 | §5.2、§7 |
| 建议 3 | 一期拆三个 PR（OAuth 改造 / 发布内核守卫 / 服务与工具），简报零回归为 PR1 门禁 | §9 |

## 附录 A：实现参照索引

| 事项 | 参照 |
|---|---|
| 传输骨架 / safeOutput / 错误映射 | `src/routes/briefing-ingest.js`（`sdkRequest`、`factory`、`TransportError`） |
| OAuth（注册/授权/令牌/吊销/续验/回调信任） | `src/services/briefing-oauth.js`（v3：`resourceFor` 参数化）+ `/oauth/*` 路由族 |
| 发布业务路径与**目标匹配风险点** | `src/app.js` `/api/v1/publish` → `store.createDraft`（`:1041` 目标匹配）/ `commitDraft`（`:1185` 分类覆盖、`:1109/:1254` 草稿删除） |
| 待审通知 | `announcePending` / `onPendingReview`（通知边界见 §7） |
| 规约内嵌与同步测试 | `WORKER_STAGE_NAMES ↔ STAGES` 同步断言模式 |
| 私密报告基线 | `src/app.js:517,646`（未获口令不暴露标题与链接标识） |
