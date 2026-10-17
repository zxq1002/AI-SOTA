# 科技资讯简报

> 版本 v1.23.0 · 更新日期 2026-10-17 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

简报独立于普通报告及讨论议题，公开入口为 `/briefings`。推送来源、系列、归属日、标题、生成／接收／上架时间、正文及新闻引用分别展示；原报告首页、分类、RSS 和发布令牌不混入简报。首期简报只提供 HTML 页面，不加入报告 sitemap、RSS 或 Markdown 内容协商。公开系列筛选只显示有上架简报的系列；停用机器接收不隐藏已有上架内容。筛选栏常用条件（关键词、来源、系列）一行排开，日期范围与标签在“更多条件”中，默认折叠、已设置时展开。

## 1. 接收与发布

后台“科技资讯 → 简报来源与推送设置”统一管理已有系列和新增系列；每个系列对应一项固定简报任务，归属一个固定来源。来源是显示名称，不决定协议：既可选 ChatGPT、Claude、Gemini、Muse 预置项，也可选“新增来源…”手工输入自建智能体或自动化服务名称，无需改代码。来源名称最多 80 个 Unicode 字符，统一全半角和空白、忽略大小写去重；同名会复用已有来源。后台“管理来源名称”可修改自定义来源名称，来源键、系列 ID、历史及凭据归属保持不变，预置来源不改名。

新增系列时必须至少选择一种推送方式，默认勾选 MCP，也可选择 HTTP API 或同时启用两种；同一来源的不同系列可以采用不同方式。已有系列可在同一区块修改推送方式。升级到 v1.19.0 后，旧系列保留 MCP 与 HTTP 两种方式，原有令牌的协议权限仍然生效，无需重新签发。关闭某种方式会立即拒绝该方式的新提交，包括正在处理但尚未入库的提交；不消耗提交额度，不删除内容或吊销凭据，仍允许有效凭据查询自身状态。系列归属来源不可修改。

“允许智能体推送”表示允许持有该系列有效凭据的智能体提交新简报；关闭后拒绝新推送，已上架内容仍可查看，是否自动上架由发布策略决定。新系列默认全部待审；管理员明确启用“合格新稿自动上架”后，机器首次创建的日期槽通过完整敏感扫描、脱敏、复扫及渲染即可上架。所有修订、后台补录、恢复、已释放旧槽和异常稿都需人工审核。

同系列同归属日只有一份简报、最多一个待审候选。重复提交相同内容返回该输入的处置结果；不同内容作为修订，旧公开正文保持。每个日期槽每个接收业务日最多接收三份不同机器输入，首稿计一次。机器新输入归属日在接收业务日（Asia/Shanghai）前后一天以内。

后台全局暂停只停止自动上架，接收继续进入待审；解除暂停不追溯发布已有待审。下架、删除和初稿丢弃的管理决定不能被机器重试推翻。采用下架稿的修订仍保持下架，要公开需另外执行上架。

敏感检查不负责核实新闻真假。前台列表与详情只标明上架方式：机器首稿自动发布显示“自动上架”，管理员执行上架（含采用并上架、下架后再次上架）显示“人工上架”；是否经过人工审核只在后台展示，公开数据投影也不含审核时间与审核人。查看后台或下架后再次上架不会变成人工审核。管理员完整复核当前版本后可执行“确认人工审核”，或采用新版本。

## 2. 固定凭据

后台签发简报专用固定令牌，只在签发响应显示一次，数据库仅存摘要。绑定来源、系列、`briefings:submit`／`briefings:read-own` 和允许的 HTTP／MCP 用途；普通报告及执行器令牌不能使用。

提交必须同时满足凭据和目标系列的协议权限。含提交权限的令牌，所勾选的每种协议都须适用于至少一个所选系列；可用一份令牌绑定同来源下的 MCP 系列与 HTTP 系列，但不能跨来源绑定。仅查询状态的令牌不受系列写入协议限制。机器参数不能新增来源或修改系列协议。

- MCP：适用于支持受保护固定请求头的客户端，例如 Claude 自定义连接器；在平台的受保护凭据配置中设置 `Authorization: Bearer <令牌>`。
- HTTP API：适用于能发送 HTTPS 请求的智能体或自动化服务，例如 Muse 脚本；同样使用受保护 Bearer 固定令牌。
- 其它来源可按实际客户端能力选择上述任一协议，无需新增品牌分支。MCP OAuth 另见下节；选择来源不会改变协议能力或代替授权。

每个平台仍需用实际账号分别测试手动与排程调用；不能把手动 MCP 连通推定为定时任务可用。不支持无人值守推送的平台仍可后台补录。

MCP 地址 `{PUBLIC_URL}/mcp/briefings` 提供三个工具：

| 工具 | 所需权限 | 用途 |
|---|---|---|
| `list_authorized_feeds` | 提交或查询任一 | 列出凭据可用的系列：`feed_id`、名称、来源、系列允许的推送方式，以及 `accepts_submissions`（系列已开启推送、允许当前协议且凭据有提交权限时为 true）；同时返回 `current_brief_date`，即当前北京时间业务日，`brief_date` 只能与它相差一天以内。无参数 |
| `submit_tech_briefing` | `briefings:submit` | 提交一份简报，字段见下文 |
| `get_briefing_submission_status` | `briefings:read-own` | 按 `feed_id`、`brief_date` 查询日期槽概况 |

建议智能体先调用 `list_authorized_feeds` 取得 `feed_id` 与业务日，再提交；`feed_id` 也可在后台“简报来源与推送设置”的系列列表中查看（以 `bf_` 开头）。清单只含该凭据授权、同一来源的系列，不返回发布策略、计数或其他来源。

HTTP 提交：`POST /briefings-api/v1/briefings`，Authorization 为 Bearer 固定令牌，正文为 JSON。状态概况：`GET /briefings-api/v1/briefings/{feed_id}/{brief_date}/status`，须有 read-own。OAuth access 仅用于 MCP，不能用于 HTTP。

提交必须含 `feed_id`、`brief_date`（YYYY-MM-DD）、`title`、带时区 ISO 8601 的 `generated_at`、`markdown`。可选 summary、tags 字符串数组、sources 的 title/url 数组、model、run_id。标题最多 200 码点、摘要 400、标签最多 10 项各 24、正文 1 MiB、总请求 2 MiB；超限拒绝，不静默截断。渠道、发布策略及上架状态不可由机器参数修改。

提交回执区分 adopted／pending_review 与文章当前 published／unpublished 等状态。日期槽查询仅返回概况，不能证明某个输入成功；响应丢失时用相同内容重新提交以取回其回执。公开链接只取可信 HTTPS PUBLIC_URL，并且只有该输入对应当前公开版本时才返回。

机器提交（MCP 或 HTTP）回执为 pending_review 时，按后台“设置 → 通知设置”启用的方式（PushPlus、邮件）通知管理员，与议题待审批共用同一设置。通知含来源、系列、归属日、待审原因（如系列发布策略为全部待审、同日已有简报的修订、命中需人工处置的敏感规则）、提交方式和后台审核链接；**不含标题、摘要或正文**，因为待审稿是未经确认的原文，可能正因命中敏感规则而待审，不应经第三方推送渠道外传。自动上架、重复提交取回原回执及后台补录不通知；发送在回执返回后异步进行，失败只写日志（`BRIEFING_PENDING_NOTICE_FAILED`），不影响接收。

## 3. MCP OAuth 授权

要求可信 HTTPS `PUBLIC_URL`，后台已配置 TOTP。OAuth 是 MCP 的授权方式，适用于预置和自定义来源；系列必须启用推送并允许 MCP。HTTP-only 系列不出现在确认页，服务端也拒绝伪造选择。每份授权限定同一来源下的指定系列及提交／查询权限，来源由服务端核对实际系列归属，不能由客户端名称推断。客户端品牌与简报来源可以不同。唯一 MCP 地址为 `{PUBLIC_URL}/mcp/briefings`，不要添加末尾斜杠、查询或改变路径大小写。

配置位置：使用 GitHub Actions 部署时，在仓库 Settings → Secrets and variables → Actions 的 `DEPLOY_ENV` 中设置 `DOMAIN=你的域名`，然后执行 deploy；本机部署则编辑 `deploy/deploy.env` 后重新部署。使用本项目部署脚本的 HTTPS 模式时，`PUBLIC_URL` 可省略，默认自动设为 `https://DOMAIN`，仅在需要指定不同对外地址时显式设置；已有地址正常识别时无需修改 Secret。直接使用 Docker 或 Node 启动应用、不经过部署脚本时，仍需在应用环境中提供可信的 HTTPS `PUBLIC_URL`。本项目的 Caddy 部署会自动申请 HTTPS 证书。连接页显示“HTTPS 已配置”表示应用已识别可信地址，不替代公网证书和连通性验证。

TOTP 是验证器应用每 30 秒更新的 6 位验证码，在后台「设置 → 登录安全 → 两步验证」启用（`/admin/settings#security`）：用 Google Authenticator、Microsoft Authenticator、1Password 等扫码，再输入验证码确认。OAuth 连接页显示当前状态，并提供直达按钮。批准授权需使用新的验证码，登录使用过的同一验证码不能重复批准。

域名经 Cloudflare 代理时，须先关闭 Bot Fight Mode，否则平台云端的注册、令牌与 MCP 请求会被边缘质询拦截，见[部署与运维](deployment.md)中的 Cloudflare 说明。

首次连接顺序：其他客户端先在“OAuth 授权管理”登记精确 HTTPS 回调（ChatGPT 有内置规则）→ 后台开 15 分钟注册窗口 → 在支持的 MCP 客户端创建连接器 → 浏览器登录后台确认来源、系列、权限及离线刷新并使用新的 TOTP → 核对接收回执。后台 IP 白名单仍保护授权确认页，客户端云端直接调用的 token／MCP 端点使用独立认证和限流。

离线刷新：受保护资源元数据的 `scopes_supported` 与 401 挑战的 `scope` 都包含 `offline_access`，MCP 客户端按规范据此申请权限。确认页勾选“允许离线刷新”后才签发刷新令牌；未申请离线权限时确认页会醒目提示，此类授权的访问令牌约 1 小时后失效，定时任务等无人值守场景随后都会要求重新授权，应拒绝本次请求并在客户端删除、重建连接器。ChatGPT 的“重新连接”沿用旧连接器申请的权限，不会补申请 `offline_access`，实测须删除后重新创建。重建后会注册新客户端，旧客户端仍留在后台且名称相同：按客户端卡片的“有效授权”“最近取得令牌”区分，确认旧客户端无有效授权后再停用或删除。后台授权记录的“离线刷新”一行显示该授权是否可续期。

回调地址是 OAuth 客户端配置，与来源名单分开。内置 ChatGPT 的两种受限 HTTPS 回调：授权服务器声明支持 RFC 9207 `iss`（本站如此）时使用的固定回调 `https://chatgpt.com/connector_platform_oauth_redirect`，以及按连接区分的 `chatgpt.com/connector/oauth/…`，无需手工登记；其他客户端在后台登记来自其官方配置的精确 HTTPS 回调，最多 20 个，不接受通配符、片段、用户名密码、路径归并或 OAuth 响应参数。固定查询参数及 HTTPS 端口可以使用，注册、授权和兑换时均精确匹配。保存回调配置须有后台登录、CSRF、新的 TOTP 和正确的配置修订号；移除回调会原子停用关联客户端并吊销其授权，重新加入不自动恢复。客户端需手动恢复后重新授权，旧令牌仍然失效。

当前支持动态注册（DCR）的两类客户端，均强制 PKCE S256；客户端认证方式在注册时确定，不能在令牌请求时降级或混用：

| 客户端类型 | 注册参数 | 兑换、刷新和吊销时的认证 |
|---|---|---|
| 公共客户端 | 显式设置 `token_endpoint_auth_method=none` | 在正文中提供 client_id，不使用客户端密钥 |
| 机密客户端 | `token_endpoint_auth_method=client_secret_basic`；未指定时按 RFC 7591 默认采用此方式 | 使用 HTTP Basic，请求体可省略 client_id；若同时提供必须一致 |

机密客户端密钥由本站随机生成，只随注册响应返回一次，数据库只保存摘要，管理页不显示密钥或摘要。`client_secret_expires_at=0` 表示不自动到期；疑似泄露时应停用／删除客户端并重建。Basic 的用户名和密码须先分别做 application/x-www-form-urlencoded 编码，再组合为 `client_id:client_secret` 并进行 Base64 编码。禁止把密钥放在查询串或请求体中，不支持 client_secret_post。调用 MCP 本身仍使用 `Authorization: Bearer <access_token>`，不要使用 Basic。

授权请求和兑换／刷新请求均须携带规范 MCP 地址作为 resource。已核实 client_id 与精确回调后，授权请求中的 scope、response_type、PKCE 或 resource 错误会通过回调返回 error、有效的原 state 和 iss；客户端或回调不合法时留在本站报错，不跳转到不可信地址。错误日志不记录 state、code、verifier 或客户端密钥。

注册、授权、令牌和吊销端点拒绝请求时，应用日志写入一条 `Briefing OAuth request rejected` 警告，包含状态码、错误代码与原因、端点、来源头（Origin）、内容类型、User-Agent、客户端认证方式（仅方案名，如 Basic）、请求字段名，以及回调地址、认证方式、授权类型、scope、resource 等白名单参数；不记录密钥、授权码、令牌、state 或 PKCE 参数，日志每分钟最多 120 条。连接器添加失败时，用 `./deploy/deploy.sh logs` 查看该条日志定位原因；注册成功则记入后台操作记录 `briefing.oauth.client.register`，含认证方式与回调地址。

刷新时可省略 scope 使用原授权范围，也可请求其子集；越界或无效范围返回 invalid_scope，不消费 refresh。缩小后的业务权限持久化在新 access token 上，MCP 准入及最终写入分别按令牌范围校验。缩小不改写原授权，也不撤销旧 access token；新 refresh 保留原始授权范围，后续省略 scope 仍可得到原范围，因此需要持续只读时应申请只读授权。

CIMD 尚未实现；后台没有直接创建预注册 client_id 的入口，但可将 DCR 获得的 ID 手工配置到支持静态 ID 的客户端。浏览器跨域直连（CORS）、HTTP localhost 回调、client_secret_post 及其他客户端认证方法暂不支持。网页端智能体若由云端后端发请求，通常不需要浏览器 CORS；仅浏览器直接请求的客户端暂不能连接。不宣称所有平台连接器均已兼容，也不主动抓取客户端元数据或回调地址。授权码 S256、60 秒、单次且持久化；access 最长一小时，refresh 每次轮换，闲置 30 天、首次授权起绝对 90 天。旧 refresh 重放吊销授权链，可能需要重新授权；不会无限复用旧 token 来掩盖故障。

曾授权 client_id 不自动清理。到期／吊销后可沿用原 ID 重新授权；永久删除客户端后，需先开新窗口，再在相应客户端删除并重建连接器。授权链到期前七天／一天的提醒复用后台管理员通知设置；失败在连接页显示并重试。

只有后台授权确认 HTML 页移除 CSP 的 `form-action` 指令，其余 CSP 和安全头保持不变。这沿用已确认设计 v1.4 §9.3：浏览器可能检查 OAuth 回调后续重定向链，限制为本站与 chatgpt.com 尚不能保证真实流程兼容。服务端仍将回调限制为注册时登记的精确 HTTPS 地址，并强制后台登录、CSRF、会话绑定与 TOTP；真实浏览器重定向仍须联调验证。OAuth 两个发现端点独立共用每 IP 每分钟 60 次、全局每分钟 300 次的有界限流，超限返回 429 和 `Retry-After: 60`。

## 4. 协议与当前验收状态

同一个 MCP 地址提供 2025-11-25 的 initialize／通知及 2026-07-28 的 discover／list／call 适配，采用无状态 JSON，不创建会话或 SSE。订阅 listen 明确立即返回方法不支持，GET／DELETE 立即 405。正式部署对外必须 HTTPS，Host 来自 PUBLIC_URL 或明确 `BRIEFINGS_ALLOWED_HOSTS`；带 Origin 的请求必须通过源校验。

已锁定官方 `@modelcontextprotocol/server` 2.3.1（含 core 2.3.1）。新版使用 `createMcpHandler` 的 JSON 模式，旧版显式配置无状态 `WebStandardStreamableHTTPServerTransport` 的 JSON 模式，避免 SDK 默认旧版回退开启 SSE。Fastify 在 SDK 调用前执行认证、限额和正文解析，SDK 的 Web Response 经 Fastify 正常发送，保留全局安全头；两个版本共用同一工具工厂。新版 discovery 只列现代协议版本，旧版通过 initialize 协商。官方 SDK 双版本测试已通过，真实平台排程尚未验收。

本地测试采用隔离数据库、合成内容和替身通知；真实平台授权和排程仍需公网测试环境与实际账号。完整进展和环境限制见[实施与验收记录](tech-briefings-tasks.md)。

## 5. 待审、历史与恢复

待审原稿默认 14 天到期清理（DRAFT_TTL_DAYS）；重复提交和打开页面不续期。采用事务实查期限，检查不完整、扫描异常或未处置 block 不得发布。正文及所有元数据逐字段扫描，规则变化会要求重扫；自动采用只持久化脱敏版本。

后台支持粘贴／UTF-8 Markdown 上传、编辑、逐字段人工处置、采用、上架／下架、丢弃、删除、日期更正、历史版本查看与恢复。历史恢复完整重扫生成新版本，序号不复用。管理表单携带版本与元数据修订，旧页面返回 409。

编辑只创建待审候选，不取消当前公开版本的人工审核记录；未采用或丢弃的候选不影响读者看到的内容。详情页再次上架会按当前规则显示敏感命中的处置选项，管理员可明确保留原内容；需要脱敏替换时应先采用新版本。上下架不生成新版本，也不改写已有审核时间。丢弃时发现候选已过期，先提交到期清理，再返回 409，不记录为人工拒绝或关闭后续接收。

日期更正保留文章 ID 和公开 slug，原日期留下退役槽；目标必须从未占用，首期不能直接改回旧的退役日期。释放删除／退役槽只允许新的待审接收，迟到旧提交也可能重新被接收，不恢复自动首稿资格。

数据库备份包含 TTL 内未脱敏原稿及凭据摘要，应按后台敏感数据保护。恢复步骤：停止应用与外部接收 → 恢复数据库 → 执行 `node src/tasks.js briefings-recover` → 核查恢复点后缺失的接收／下架／删除记录、受信回调配置并补齐墓碑 → 重新签发固定令牌或授权 OAuth → 明确恢复接收和自动发布。

v13 数据迁移把预置来源 Gemini Spark 改名为 Gemini、删除预置来源 Codex；Codex 已被系列、令牌或授权使用时转为自定义来源，归属不变。

v12 数据迁移增加客户端认证方式、密钥摘要及令牌 scope。既有客户端保留 none，既有访问令牌沿用原授权范围。升级前备份；如需回滚代码，应同时恢复升级前数据库，不能让忽略令牌级 scope 的旧代码运行在新库上。具体回滚与恢复步骤见[部署与运维 §3 跨数据库迁移版本回滚与备份恢复](deployment.md#跨数据库迁移版本回滚与备份恢复)。

恢复命令原子停用固定令牌、吊销恢复的 OAuth 授权、撤销后台会话并暂停自动上架，保留客户端 ID 供重新授权。不得直接开放带旧凭据的备份实例，也不承诺恢复点之后的记录自动找回。

## 6. 协议依据

- [MCP 2026-07-28 Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)：发现、资源指示、客户端认证与令牌使用。
- [OAuth 2.1 §4.1.2.1](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-4.1.2.1)：合法回调的授权错误返回；[RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749.html#section-6)：刷新 scope 的子集和省略语义。
- [RFC 7591 §2](https://www.rfc-editor.org/rfc/rfc7591.html#section-2)：注册认证方式默认 client_secret_basic；[RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749.html#section-2.3.1)：OAuth HTTP Basic 的凭据编码。
