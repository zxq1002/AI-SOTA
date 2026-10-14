# 科技资讯简报

> 版本 v1.18.0 · 更新日期 2026-10-14 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

简报独立于普通报告及讨论议题，公开入口为 `/briefings`。渠道、系列、归属日、标题、生成／接收／上架时间、正文及来源分别展示；原报告首页、分类、RSS 和发布令牌不混入简报。

## 1. 接收与发布

后台“科技资讯 → 系列与连接”创建系列并固定渠道。新系列默认全部待审；管理员明确启用“合格新稿自动上架”后，机器首次创建的日期槽通过完整敏感扫描、脱敏、复扫及渲染即可上架。所有修订、后台补录、恢复、已释放旧槽和异常稿都需人工审核。

同系列同归属日只有一份简报、最多一个待审候选。重复提交相同内容返回该输入的处置结果；不同内容作为修订，旧公开正文保持。每个日期槽每个接收业务日最多接收三份不同机器输入，首稿计一次。机器新输入归属日在接收业务日（Asia/Shanghai）前后一天以内。

后台全局暂停只停止自动上架，接收继续进入待审；解除暂停不追溯发布已有待审。下架、删除和初稿丢弃的管理决定不能被机器重试推翻。采用下架稿的修订仍保持下架，要公开需另外执行上架。

敏感检查不负责核实新闻真假。自动上架版本明确显示“未经人工审核”；查看后台或下架后再次上架不会变成人工审核。管理员完整复核当前版本后可执行“确认人工审核”，或采用新版本。

## 2. 固定凭据

后台签发简报专用固定令牌，只在签发响应显示一次，数据库仅存摘要。绑定渠道、系列、`briefings:submit`／`briefings:read-own` 和允许的 HTTP／MCP 用途；普通报告及执行器令牌不能使用。

- Claude：在自定义 MCP 连接器设置受保护 Authorization 请求头，按实际账号测试手动及排程调用。
- Muse：在脚本执行环境的受保护配置保存固定令牌，以 HTTPS 直接请求 HTTP 接口。
- Gemini：首期后台补录，不能把手动 MCP 连通推定为定时任务可用。

HTTP 提交：`POST /briefings-api/v1/briefings`，Authorization 为 Bearer 固定令牌，正文为 JSON。状态概况：`GET /briefings-api/v1/briefings/{feed_id}/{brief_date}/status`，须有 read-own。OAuth access 仅用于 MCP，不能用于 HTTP。

提交必须含 `feed_id`、`brief_date`（YYYY-MM-DD）、`title`、带时区 ISO 8601 的 `generated_at`、`markdown`。可选 summary、tags 字符串数组、sources 的 title/url 数组、model、run_id。标题最多 200 码点、摘要 400、标签最多 10 项各 24、正文 1 MiB、总请求 2 MiB；超限拒绝，不静默截断。渠道、发布策略及上架状态不可由机器参数修改。

提交回执区分 adopted／pending_review 与文章当前 published／unpublished 等状态。日期槽查询仅返回概况，不能证明某个输入成功；响应丢失时用相同内容重新提交以取回其回执。公开链接只取可信 HTTPS PUBLIC_URL，并且只有该输入对应当前公开版本时才返回。

## 3. ChatGPT OAuth

要求可信 HTTPS `PUBLIC_URL`，后台已配置 TOTP。唯一 MCP 地址为 `{PUBLIC_URL}/mcp/briefings`，不要添加末尾斜杠、查询或改变路径大小写。

首次连接顺序：后台开 15 分钟注册窗口 → 在 ChatGPT 创建连接器 → 浏览器登录后台确认系列、权限及离线刷新并使用新的 TOTP → 核对接收回执。后台 IP 白名单仍保护授权确认页，客户端云端直接调用的 token／MCP 端点使用独立认证和限流。

注册只接受受限 chatgpt.com HTTPS 回调与 public-client none 认证，不开放 Google 或回环回调，也不抓取客户端元数据。授权码 S256、60 秒、单次且持久化；access 最长一小时，refresh 每次轮换，闲置 30 天、首次授权起绝对 90 天。旧 refresh 重放吊销授权链，可能需要重新授权；不会无限复用旧 token 来掩盖故障。

曾授权 client_id 不自动清理。到期／吊销后可沿用原 ID 重新授权；永久删除客户端后，需先开新窗口，再删除并重建 ChatGPT 连接器。授权链到期前七天／一天的提醒复用后台管理员通知设置；失败在连接页显示并重试。

## 4. 协议与当前验收状态

同一个 MCP 地址提供 2025-11-25 的 initialize／通知及 2026-07-28 的 discover／list／call 适配，采用无状态 JSON，不创建会话或 SSE。订阅 listen 明确立即返回方法不支持，GET／DELETE 立即 405。正式部署对外必须 HTTPS，Host 来自 PUBLIC_URL 或明确 `BRIEFINGS_ALLOWED_HOSTS`；带 Origin 的请求必须通过源校验。

已锁定官方 `@modelcontextprotocol/server` 2.3.1（含 core 2.3.1）。新版使用 `createMcpHandler` 的 JSON 模式，旧版显式配置无状态 `WebStandardStreamableHTTPServerTransport` 的 JSON 模式，避免 SDK 默认旧版回退开启 SSE。Fastify 在 SDK 调用前执行认证、限额和正文解析，SDK 的 Web Response 经 Fastify 正常发送，保留全局安全头；两个版本共用同一工具工厂。新版 discovery 只列现代协议版本，旧版通过 initialize 协商。官方 SDK 双版本测试已通过，真实平台排程尚未验收。

本地测试采用隔离数据库、合成内容和替身通知；真实 ChatGPT／Claude／Muse 授权和排程仍需公网测试环境与实际账号。完整进展和环境限制见[实施与验收记录](tech-briefings-tasks.md)。

## 5. 待审、历史与恢复

待审原稿默认 14 天到期清理（DRAFT_TTL_DAYS）；重复提交和打开页面不续期。采用事务实查期限，检查不完整、扫描异常或未处置 block 不得发布。正文及所有元数据逐字段扫描，规则变化会要求重扫；自动采用只持久化脱敏版本。

后台支持粘贴／UTF-8 Markdown 上传、编辑、逐字段人工处置、采用、上架／下架、丢弃、删除、日期更正、历史版本查看与恢复。历史恢复完整重扫生成新版本，序号不复用。管理表单携带版本与元数据修订，旧页面返回 409。

日期更正保留文章 ID 和公开 slug，原日期留下退役槽；目标必须从未占用，首期不能直接改回旧的退役日期。释放删除／退役槽只允许新的待审接收，迟到旧提交也可能重新被接收，不恢复自动首稿资格。

数据库备份包含 TTL 内未脱敏原稿及凭据摘要，应按后台敏感数据保护。恢复步骤：停止应用与外部接收 → 恢复数据库 → 执行 `node src/tasks.js briefings-recover` → 核查恢复点后缺失的接收／下架／删除记录并补齐墓碑 → 重新签发固定令牌或授权 OAuth → 明确恢复接收和自动发布。

恢复命令原子停用固定令牌、吊销恢复的 OAuth 授权、撤销后台会话并暂停自动上架，保留客户端 ID 供重新授权。不得直接开放带旧凭据的备份实例，也不承诺恢复点之后的记录自动找回。
