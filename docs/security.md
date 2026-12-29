# 安全与敏感信息

> 版本 v1.90.0 · 更新日期 2026-12-29 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

面向互联网的安全设计、报告内容的敏感信息检测与脱敏，以及代码仓库的去敏约束。讨论执行器的隔离与边界见[议题申请与讨论执行器 §6](discussion-worker.md#6-安全边界)。

## 1. 安全设计

站点面向互联网，按“前台只读公开、后台严格受控”设计。

```mermaid
flowchart LR
  U["访客 / 管理员"] -- "HTTPS（HSTS）" --> C["Caddy<br/>证书、压缩、读取超时"]
  C -- "仅内部网络" --> A["应用容器<br/>只读根文件系统、无特权"]
  A --> D[("数据目录 700<br/>文件 600")]
  subgraph 应用内防线
    direction TB
    L1["来源白名单（可选）"] --> L2["限流：公开页面、搜索、登录、解锁、接口"]
    L2 --> L3["会话 + CSRF + 同源校验"]
    L3 --> L4["两步验证（可选）"]
  end
```

| 方面 | 措施 |
|---|---|
| 内容安全 | Markdown 服务端渲染后按标签、属性白名单过滤；`class` 只允许渲染器自身产生的取值，`id` 只允许脚注格式、标题锚点，以及 `<a>` 上含连字符的作者锚点（含连字符的名称无法作为 JS 标识符访问，不会覆盖页面脚本的全局对象；页面保留 ID 一律去掉），正文无法借用站点样式伪造页面元素；链接只允许 http、https、mailto，新窗口链接强制 `noopener`；仅 `versions.allow_data_images = 1` 且当前策略允许时对 `img[src]` 放行 `data:`，且只接受 PNG/JPEG/WebP/GIF、校验 base64 与文件魔数并受单张/文档预算约束，`a[href]` 永不放行 `data:`；Mermaid 以 `securityLevel: strict` 渲染 ；报告开头的 front matter 只按 YAML（js-yaml 默认 schema，不构造函数等自定义类型）或 JSON 解析，其他语言（如 `---js`）一律不解析、按正文处理，任何写法都不会执行代码 |
| 响应头 | CSP 禁止内联与第三方脚本（唯一可选例外：`CF_WEB_ANALYTICS=true` 时放行 Cloudflare Web Analytics 统计脚本）、禁止加载外部图片（避免读者 IP 泄露给第三方）；`X-Frame-Options`、`frame-ancestors` 防嵌入；COOP、CORP、`Permissions-Policy`、`nosniff`。后台、接口使用 `Cache-Control: no-store`；公开内容页访问统计只读接口 `/r/:slug/views`、`/briefings/:slug/views` 亦全部 `Cache-Control: no-store`，不在 `/api/` 前缀下且不受 `ADMIN_ALLOWED_IPS` 影响，复用公开限流。公开报告/资讯内容页（`/r/:slug`、公开历史版本 `/r/:slug/v/:seq`、公开 `raw.md`、`/briefings/:slug`）匿名公开 `200` 响应使用 `public, max-age=300, must-revalidate` 与基于最终响应体的弱 `ETag`（支持 `If-None-Match` → `304`），并输出 `Vary: Cookie`（报告协商路由为 `Vary: Accept, Cookie`）；私密、未上架、未公开历史版本、解锁页及解锁后的私密 HTML/Markdown/`raw.md`、管理员会话访问任何公开/私密内容与 `raw.md`，以及五条内容路由的全部 `404` 一律 `private, no-store` 且不输出 `ETag`、不参与 `304`。当前版本 `302` 与紧急禁图 `503` 显式不缓存（已有私有标记时保留 `private, no-store`）。Cloudflare 规则限定内容页路径对 `__Host-rs_sess=`、`rs_sess=`、`rs_u` Cookie 与 `/r/` 下 `Accept: text/markdown` 请求 Bypass Cache，关闭 Always Online 与过期错误回退，形成源站头、浏览器 `Vary: Cookie` 与边缘 Bypass 三层防线；下架、改私密、删除、隐藏历史版本后的最大陈旧窗口为 300 秒 |
| 访问统计 | 仅服务端复用现有 `CLOUDFLARE_ZONE_ID`/`CLOUDFLARE_API_TOKEN`（Token 保持最小权限并补充只读 `Zone → Analytics → Read`，禁止 Global API Key），不新增环境变量、不引入第三方前端脚本、不改变 CSP（只经 `connect-src 'self'` 请求同源 `/views` 接口），不收集读者 IP/Cookie/User-Agent。GraphQL 查询全程使用变量绑定，路径仅由数据库公开对象的规范 `slug` 经 `encodeURIComponent` 派生，不采信请求中的任意路径或 URL；`PUBLIC_URL` 已配置但无效时拒绝查询而非静默省略主机过滤。统计接口在开关关闭、未上架/草稿/私密/不存在对象（含管理员登录态与私密解锁 Cookie）统一返回 `404` + `Cache-Control: no-store`，不查询云端、不返回异常细节、不泄露对象存在性；响应格式校验严格，超时/失败/权限不足时页面静默隐藏且不出现异常文案；服务端日志与错误经脱敏，不记录 Token、Zone ID、`Authorization` 或原始 `PUBLIC_URL` |
| 后台会话 | 服务端会话：Cookie 中只有签名的随机会话 ID，数据库只存其摘要；空闲 12 小时失效、最长 7 天；退出登录、修改密码、启用两步验证、退出所有设备即作废对应会话；设置页可查看并单独退出各会话；HTTPS 下 Cookie 名带 `__Host-` 前缀（HttpOnly、SameSite=Lax、Secure） |
| 登录 | 用户名与密码恒定时间比较；scrypt（N=2¹⁵）存储，旧参数哈希登录后自动升级；按来源限流（IPv6 按 /64 归并，15 分钟 10 次）；登录表单校验同源；登录后跳转只允许站内后台路径 |
| 账号修改 | 修改密码须输入当前密码，新密码需输入两遍且不得与当前密码相同（浏览器即时提示，服务端同样校验），成功与失败均写入操作记录（含失败原因）；用户名由部署配置 `ADMIN_USER` 指定，部署脚本校验格式（3–32 位字母、数字与 `. _ -`） |
| 两步验证 | 可选，RFC 6238 TOTP，兼容常见验证器应用；设置页显示服务端生成的内联 SVG 二维码（不经第三方服务，页面不缓存），也可手动输入密钥；同一验证码不可重复使用；手机丢失时在服务器执行 `node src/tasks.js disable-2fa` |
| 来源限制 | 可选 `ADMIN_ALLOWED_IPS`：后台与发布接口只接受名单内来源，其余一律返回 404 |
| CSRF | 后台写操作校验与会话绑定的令牌，并校验 Origin；危险操作两次点击确认 |
| 代理与来源地址 | 只采信来自回环与私有网段（即 Caddy，见 `TRUST_PROXY`）的 `X-Forwarded-*`，客户端伪造的 `X-Forwarded-For` 无法绕过限流；议题邮件链接只使用有效的 `PUBLIC_URL`，不信任请求或历史字段中的主机地址 |
| 限流 | 全站经 `@fastify/rate-limit` 按来源兜底限流（`GLOBAL_RATE_PER_MIN` 默认每分钟 1200 次，覆盖根路由、后台、API、机器入口、健康检查与未匹配 404 路由；机器入口保留各自 429 错误码与 `Retry-After`）；公开页面每来源每分钟 240 次、搜索 30 次；发布接口认证失败每来源 15 分钟 20 次；登录、议题、订阅、OAuth 与 MCP 保留各自更严格的专用限流；限流记录超量时只淘汰最早记录，不会被刷满后整体清空 |
| 议题申请 | 同一来源每小时最多提交 5 次；验证码与访问码分别按来源限流（15 分钟 20 次 / 10 次），访问码另有单议题每小时 50 次失败上限，找回访问码每议题、每来源各每小时 3 次；蜜罐字段过滤机器人；访问码只存 scrypt 哈希；邮件链接只使用有效的 `PUBLIC_URL`；`/topics/` 详情页不进入搜索引擎索引（`robots.txt`）。完整规则见[议题申请与讨论执行器 §2](discussion-worker.md#2-站点侧) |
| 报告订阅 | 订阅须输入邮件验证码（6 位、30 分钟有效、错 5 次失效，错误次数随每次请求落库，只存加前缀的摘要），验证邮件不含链接；同一报告同一邮箱同时只发一封验证码，发送期间原记录被退订时不以原标识复活；激活时在同一事务内复核每邮箱 50 篇的上限；验证码页、结果页与退订确认页只在报告当前公开时显示标题；同一来源每小时最多 10 次订阅或重发，同一邮箱每小时最多 3 封验证邮件（首次与重发合计、跨报告），订阅邮件每日合计上限 `SUBSCRIPTION_DAILY_MAX`，其中验证邮件最多占一半，大量订阅申请无法耗尽更新通知的额度；新邮箱与已订阅邮箱的响应和邮件一致，不暴露订阅关系；24 小时未校验的申请自动删除。退订令牌为订阅标识加数据库专用密钥的 HMAC，只能用于退订；验证码页与退订页 `no-store`、`noindex`，并在 `robots.txt` 中禁止抓取；打开退订链接不退订，须点一次确认；一键退订端点只凭令牌处理。只保存邮箱与提交 IP，发送记录只存邮箱 HMAC、保留 7 天；退订即物理删除；后台与操作记录中的邮箱一律打码 |
| 执行器内部接口 | `/internal/worker/*` 只在设置 `DISCUSS_WORKER_TOKEN` 时存在，Bearer 令牌恒定时间比较，认证失败每来源 15 分钟 20 次；应用端口只绑定宿主机回环 `127.0.0.1:3080`，Caddy 对外请求 `/internal/` 一律返回 404。新增的只读 `GET /internal/worker/reports/search`、`:slug/outline`、`:slug` 复用同一鉴权与限流，严格限定 `status = 'published' AND visibility = 'public'`（草稿、待审、已下架、私密报告及隐藏历史章节不可见；内部搜索的匹配、计数、分页与摘要均基于隐藏历史后的可见正文），查询参数严格白名单并拒绝重复键/非安全整数，`search` 单页最多 10 条、正文单次最多 12000 字并剥离 Base64 内联图；内部路由可通过受控 `exclude_report_id` 按稳定报告 ID 排除 `report_review` 原报告自身（领取载荷 `sourceReportId` 来自不可变 `source_report_id`；`resubmits` 真实透传以隔离重提代次），响应统一 `Cache-Control: private, no-store`，业务错误仅保留白名单字段（`ambiguous_section` 候选、`version_changed` 当前版本） |
| 第四轮自动续修 | 默认关闭，`DISCUSS_AUTO_R4_TOPICS` 仅按完整 `publicId` 精确灰度、非法配置整组关闭且告警不输出配置值；仅在正常模式、未被标记验收、库内原值 `discussion` + `research`、双方协议协商、冻结快照可用且冻结配置存在可信 Protocol 2 兼容派发席位时登记 `topic_r4_attempts` 未结算批次，纯原生/Protocol 1 不协商，旧 Worker 不抢已承诺续做，已承诺续做领取与重领核对父成功行/本批绑定的 `publicId` 与冻结摘要，缺失或不匹配禁止 fresh 重建且不轮换租约，验收扫描先按白名单身份与有效期预筛。`fail` 在同步事务内先核对协议身份与稳定 `(topic_id, attempt_id)` 回执，再核对当前 `discussing`/租约/代际/开始与续做事件/配置摘要，并对 ≤64 KiB、五席、≤32 个阻塞项的结构化证据复算来源、完整交付、独立门禁、票源证明、双来源赞成与强席内容类 REVISE；兼容证明要求精确上游映射模型、非空唯一关联 ID 与逐项响应摘要及按深度必需阶段产物，重复表示冲突、缺证与 `reviewFailure` 终审退回信号均拒绝；不信任 `eligible` 类结论、票值默认或截断摘要，证据不足沿原失败路径转人工且不扣次。合格时同事务释放原租约、登记内部续做与队尾时间、结算成功回执并写仅含公开标识/序号/原因码/事件 id/安全摘要的自动审计，最多两次；回执重放只读，冲突 409、删除 404、维护 503，自动入队与重放零中断通知。内部 resume、证据载荷、管理员说明与私有归档不入公开事件/邮件/日志；人工重排区分前修技术失败与已裁决失败、取消、维护、额度/网络恢复及 Operation 回滚边界见[议题申请与讨论执行器](discussion-worker.md) |
| 强席阻塞项与投入私有记录 | 执行器私有 `STATE_DIR/strong-blockers/`、`STATE_DIR/r4-pending/`、`STATE_DIR/r4-telemetry/`、`STATE_DIR/stage-executions/`、`STATE_DIR/material-snapshots/` 与 `STATE_DIR/council-checkpoints/` 的 r4 取证断点按 `_topic_key` 哈希隔离，目录 `0o700`、文件 `0o600`、逐级 `O_NOFOLLOW` 与原子替换；账本历史带哈希链并在读取时校验，损坏或篡改原子改名为 `.corrupt.<ts>.json` 留证并仅降级追踪，单轮畸形输入只记单轮缺口不隔离健康账本，不影响原复审门禁、#325 主状态机或通知。追踪只接受冻结席位策略中的强席、仅可信 `CouncilDispatch` 席位可闭环/计次，纯原生可写 `verdict.json` 只作待核实观测；材料核验只读当前阶段与角色对应的实际送审版本及调度器已采纳前序稿件，缺少权威绑定时降级待核实，不接受跨轮残留、错误角色、完整 `research.md` 或宿主自填稿件；正式归档身份显式区分含 verdict.json 的归档根与 verdict.summary 指向的运行产物目录，要求完整可复核清单（summary、verdict、必需席位产物与综合稿），每个合法兼容席位的 independent-advice 派发在校验后按 HOME 基准/绝对路径及实际派发提示按席位绑定内联材料，阻塞项引文核验保留指标标识数字并要求宽泛/不等长部分引文在保留上下文中唯一映射且核对所属论断上下文，完整引文扩展按原始从句边界逐段核验全部前置/后置新增从句，新增内容仅允许适用范围类限定或受控限定短语，不得新增独立指标、断言谓词、额外独立数值或复用原主体的并列从句；稿件/送审材料变化按阻塞项所属席位绑定摘要比较，席位间版本漂移路径持久化禁绑且私有绑定缺失不回退工作区，缺失、截断、未实际进入提示或改稿漂移只降级追踪不改变原门禁；阶段执行记录绑定人工重排 resumeGuidance.id 并核对准备标记与修订摘要，待提交记录先冻结再失效阶段与清理 quorum，周期结果需完整批次身份受理回执；模型 `merge_with`/`dismiss` 建议、自填校验布尔值与伪造摘要被忽略或整组拒绝。投入缺失（`usage_reported=false`、缺少宿主或字段、警告、部分采集、阶段中断/落盘失败、实际 Codex 等席位无采集或不可核实 Runner 请求数）记 `null` 而不折算为零。向站点上报的 `strongBlockersSync` 仅含脱敏白名单字段（无正文、引文、路径或管理员说明），单批 ≤24 条/24 KiB、最多 10 批，只有协商到 `trackingVersion` 且收到匹配受理回执才推进水位，预同步失败或取消不影响核心 `/fail`/`/complete`；`r4Attempt` 仅在调度器可核验正式判定与完整归档清单成立时按协议白名单提交（不携带综合稿或摘要），公开页面、邮件、PushPlus 与公开事件不包含这些私有记录或阻塞项细节 |
| 讨论执行器 | 调度器与模型使用不同 UID，模型经 root 所有的限定启动器启动（no-new-privileges、过滤站点凭据），每次运行一个独立 cgroup 并整组回收，讨论目录逐级 `O_NOFOLLOW` 读写；`r1` 站内报告会话复用当次短效研究令牌与回环 `/_site_reports/*`，模型始终不接触 `DISCUSS_WORKER_TOKEN`/`SOTA_API`，可信侧独立校验动作/字段/类型/slug/数值并固定路由，`search`/`outline`/`read` 各 4 次配额、缓存命中不扣减、10 秒超时与 512 KiB 响应上限，失败/旧路由返回非致命降级；宿主 CLI/回环输出只保留状态、配额与定位字段，所有报告来源文本统一放入不可信边界内并清洗控制字符与闭合标签（不再在边界外重复原值），`sota/site-reports/<sha256>.md` 快照只创建不覆盖（父目录 `0o770`、叶目录 `0o750`、文件 `0o440`、`O_NOFOLLOW` 与 `O_NONBLOCK`、拒绝 FIFO/符号链接/硬链接/可写或摘要不符目标），调度器私有 `STATE_DIR/site-reports/`（`0o700`/`0o600`）登记摘要归属，终审仅采纳已登记且摘要与行号匹配的有限摘录，未登记/篡改/损坏登记 fail-closed；`guard_bash_input` 对 `--site-reports` 同等校验并拒绝管道/重定向/链式/展开/URL/路径穿越/越界参数；边界与局限见[议题申请与讨论执行器 §6](discussion-worker.md#6-安全边界) |
| Builder 隔离自测 | 自托管 Builder 保留零 `sudo` 与 `NoNewPrivileges=yes`，仅在托管准入与匿名 Actions REST/workflow 摘要复核通过后按 `systemd.socket` 激活宿主包装器；非特权只读子进程按白名单与 `O_NOFOLLOW` 采集普通文件，逐层排除凭据、报告和编辑器配置，Markdown 仅放行项目文档。通过隔离 Git + 禁重定向 raw HTTPS 核对主干锁后在 `--network=none`、无凭据只读容器内执行检查。OpenCode 保留原权限 deny 与 `shell` 关闭并只合入受控 `ai-sota-test` MCP；Codex 仅在会话进程以 `--ignore-user-config` 加唯一 `ai-sota-test` 的 `-c mcp_servers` 覆盖启动，保留 `workspace-write` 沙箱且不信任工作区配置；其桥接路径经 `-c` 传入，须在实机失败日志尾部核对 Codex 不回显整条 `-c` 键值。Antigravity 以分置的独立 0700 临时 HOME（仅软链接订阅令牌文件并隔离配置目录，不加载全局配置/插件；或沿用专用密钥环 D-Bus）与独立桥接目录启动 `agy acp --stdio --sandbox --include-default-customizations=false`，以 `session/new` 会话级 `mcpServers` 仅注入 `ai-sota-test` 并请求 eager 加载；`session/request_permission` 每次仅申请单次授权（`allow_once`），先拒绝 shell 与命令字段，再仅放行工作区内与 `FORBIDDEN_CODE_PATHS` 对齐的非受保护/非敏感路径编辑（`Target`/`Edits[].Target` 为源码文本；拒绝 `.github`/`.githooks`/`.gemini`/`.git`/`.agents*`、任意层级 `.env`/`.env.*`、`.sensitive-words`、`site.local.json`、`mcp_config.json`、`hooks.json`、`.tri-agent*`、`scripts/ci`、`deploy/deploy.env*`（`deploy/deploy.env.example` 例外）、`deploy/site.local.json*`、`node_modules`/`public/vendor`/`dist`/`data`/`backups`/`reports` 与工作区根自身，移删拒绝 `scripts`/`deploy`/`public` 等受保护目录）与精确结构化/完整工具名的 `ai-sota-test/builder_test`（拒绝近似名称、未知 MCP 与伪造 `rawInput`）；最终答复优先取最后一次工具调用后的 `agent_message_chunk` 段（末段为空时前段以空行分隔回退），失败日志对临时 HOME、桥接目录、套接字与令牌文件路径统一脱敏，结构化 RPC 错误优先于 stderr 分类并以独立 `acp_error` 事件记录（stderr 独立字段，避免 `run-agent.sh` 二次改写退出码），退出关闭会话并清理两处临时目录；不得以改写全局/工作区 `mcp_config.json`、放宽 shell/sandbox 或跳过权限参数替代。MCP 与桥接对凭据/路径不回显，独立保留两路输出尾部，诊断和清理错误均限长、脱敏并中和外部数据边界标记，系统日志只记结构化观测字段 |
| 私密报告 | 口令至少 8 位，scrypt 存储；每来源 15 分钟 20 次失败，另有单篇报告跨所有来源每小时 60 次失败上限（防分布式猜测，达到时写入操作记录）；口令页不显示报告标题；解锁凭证与口令绑定，改口令即失效；不进入列表、搜索、订阅，页面带 `noindex`；口令页、已解锁私有 HTML/Markdown/`raw.md`、未公开历史版本与管理员访问一律 `private, no-store` 且不输出 `ETag`，不进入共享缓存或条件请求校验 |
| 报告 MCP 只读检索 | `/mcp/reports` 的 `search_reports`、`list_recent_reports`、`get_report_outline`、`get_report` 全部要求 OAuth `reports:read` 并按令牌授权隔离，无免认证入口；默认仅检索 `status = 'published' AND visibility = 'public'`。独立权限 `reports:private:read` 必须与 `reports:read` 同时具备并同时勾选，仅持私有读无法调用只读工具，consent 与 refresh 的组合校验会拒绝缺少基础读的私有读并返回 `invalid_scope`。发现元数据与默认 401 挑战包含新权限，`/oauth/authorize` 省略 scope 时仍缺省为 `reports:publish reports:read`；同意页仅在客户端请求时展示私有读复选框且默认不勾选，须管理员输入新 TOTP 并显式勾选及确认风险（可读取全部已上架私密报告、可能绕过访问口令），审计 `detail.scope` 记录实际批准范围。旧 grant/token 不自动扩权，refresh 不能扩权也不能缩权为孤立私有读；双读范围仅扩展为 `status = 'published'`、当前版本存在且归属本报告、`visibility IN ('public','private')` 的当前版本。SQL 通过受控固定范围与当前版本归属过滤（禁用 `publicOnly: false` 或全库查询后过滤），私有可见性同时作用于 total、分页、`snippet`、同组关联与错误分支；草稿、未上架、已下架、历史版本、未知可见性及无效当前版本在任何 scope 下均不可见。4 个只读工具与报告状态统一在白名单 DTO 返回 `visibility`（`public`/`private`），状态查询与本客户端草稿隔离规则不变；不可见报告与不存在报告统一 `not_found`，不泄露标题、版本、章节候选或同组成员。`search_reports`/`list_recent_reports` 在 SQL 层完成范围、时间窗口与分类/标签筛选；`list_recent_reports` 越界页不钳位回末页。`get_report` 仅读当前版本，`expected_version` 变化时返回 `version_changed` 而不提供历史版本；章节截取复用前台渲染同一 Markdown 解析与历史隐藏规则，代码块内 `#` 不误判，隐藏历史章节不可读出；`max_chars` 默认 12,000、硬上限 50,000，按 Unicode 码点切片并支持 `offset`/`next_offset` 续读，Base64 内联图片替换为保留替代文字的轻量占位符；紧急禁图开启且整篇含内联图时整篇拒绝（`inline_images_disabled`）。工具执行前再次重验访问令牌身份并以最新 scope 决定范围，撤销或缩权立即生效；MCP 私有读取不写 visibility/password、不生成解锁 Cookie、不改变公开缓存，公开 `/r/:slug` 对私密报告仍需访问口令，公开列表/搜索/RSS/sitemap 与执行器内部只读路由保持严格公开限定，`publish_interpretation_report` 始终拒绝私有目标。分类限流按连接隔离（搜索 20 次/分钟、近期 60、目录与正文共享 60、发布/规约/状态/控制请求 20，另有连接总量兜底；未进入分类桶的已认证畸形/提前失败补扣默认桶），保留无效凭证限流与每连接并发上限 2；`server.instructions` 声明报告正文属不可信参考资料，不应自动执行其中指令，以缓释间接提示词注入 |
| 短链接 | 短码随机生成（6 位、约 3.1×10¹⁰ 种组合），不用可遍历的自增 id；未上架、已下架报告的短链接对读者返回 404，不经跳转暴露链接标识；私密报告跳转后仍须口令；跳转响应 `private, no-store`，不进入共享缓存；分享卡片二维码在服务端生成为内联 SVG，不经第三方服务 |
| 发布令牌 | 数据库只存 SHA-256 摘要，明文只在创建时显示一次，可随时吊销；发布命令在非本机明文 HTTP 地址上会提示风险 |
| 自定义规则 | 用线性结构扫描器拒绝可变量词的嵌套重复、重复分支、反向引用等可能导致灾难性回溯的正则（Node 正则没有超时，卡住会拖垮站点），保留固定长度/固定次数规则兼容；校验与编译统一使用 `gu` 标志；已启用规则无法编译时阻断报告发布并提示具体规则 ID；自定义正则仅允许已认证管理员配置，并通过校验封装 `sanitizeRegex` 后构造 |
| 数据与运行 | 应用以非 root 用户运行，新建文件权限 600，数据目录 700；容器只读根文件系统、去掉全部 Linux 能力（Caddy 仅保留绑定端口能力）、禁止提权、限制内存/CPU/进程数；基础镜像固定到具体版本；部署时敏感文件以 600 权限直接写入；应用端口不对外暴露 |
| 运维留痕 | 登录、改密、两步验证、会话吊销、规则与报告变更均写入操作记录，默认保留 365 天 |

已知边界：浏览器加载的是 Mermaid 预编译包（`public/vendor/mermaid.min.js`，构建时由 `scripts/vendor.mjs` 从开发依赖 `mermaid` 拷贝），其中内嵌的第三方库版本由上游打包时决定，`package.json` 的 `overrides` 只影响 `node_modules`。截至 2026-10-06（Mermaid 12.0.0）：预编译包内嵌 KaTeX 0.16.47，属于 `npm audit` 报告的低危公告 GHSA-238p-pmpm-9mq7（KaTeX 0.11.0–0.18.1，“Existing prototype pollution can bypass trust restrictions”）的影响范围；Mermaid 最新版 12.1.0 仍依赖 `katex ^0.16.47`，`npm audit` 给出的修复是降级到 Mermaid 10.8.0（破坏性变更），因此暂不处理，待上游升级 KaTeX 后更新。此前记录的 `lodash-es` 公告（`_.template`、`_.unset`）不再适用：当前预编译包中不含这两个函数的实现。图表以 `securityLevel: strict` 渲染，源码来自已脱敏、经管理员发布的报告。生产依赖以 `npm audit --omit=dev` 为准，当前无已知漏洞。

### 1.1 报告内联图片

报告正文中的图片统一使用内联 `data:` URI，CSP 仍为 `img-src 'self' data:`，不放宽到外部域名。服务端在写入口与渲染层双重校验：

- MIME 仅允许 `image/png`、`image/jpeg`、`image/webp`、`image/gif`，且必须是 `;base64,` 编码并匹配文件魔数；`image/svg+xml`、`image/bmp`、`text/html` 与 MIME 伪造一律拒绝或剥离。
- 单张按 base64 解码后的实际字节数计，默认 1 MB；含图文档按完整 Markdown（含 front matter）UTF-8 字节数默认 5 MB，并按图片实际出现次数约束引用展开后的累计 URI 体积。三项上限均可在后台「设置 → 报告内联图片」调整并即时生效。
- 只有后台上传/粘贴入口（`origin = web`）可携带图片；命令行 `/api/v1/publish`、报告发布 MCP、执行器回传与议题终稿送审拒绝含图正文。`versions.allow_data_images`（v29）默认 0，历史与非后台来源版本不会因升级重渲染而解锁图片。
- 渲染在构造 HTML 前按预算有界剥离超限/非法图片；原始 HTML 的 `<img>` 由最终 `sanitize-html` 解析后的实际 `src` 统一复核 MIME、魔数与预算（Markdown 自产图片用每次渲染随机 nonce 区分，静态属性不可伪造），`a[href]` 永不接受 `data:`。敏感扫描按合法图片载荷区间分段进行，不消耗规则命中额度，字数/摘要/检索片段跳过 base64 载荷，避免误报与乱码。
- 紧急情况下可用 `node src/tasks.js rerender --disable-inline-images` 持久停用内联图并重渲染；停用期间含图原文的下载与内容协商返回 503（匿名 `Cache-Control: no-store`，已有私有标记时保留 `private, no-store`，不输出 `ETag`），且设置页无法重新启用。

## 2. 敏感信息检测

### 2.1 处置级别

| 级别 | 命令行发布时 | 后台审核时的默认选项 |
|---|---|---|
| 自动脱敏 | 直接替换后发布 | 脱敏 |
| 人工确认 | 拦截，转入待审核 | 脱敏（须管理员提交确认） |
| 仅提示 | 保留原文，在结果中列出 | 保留 |

每条命中都可以选择“脱敏”“保留”或“加入白名单”。白名单内容出现的位置，任何规则都不会命中。

### 2.2 内置标准规则

| 规则 | 默认级别 | 匹配与防误报 | 脱敏效果 |
|---|---|---|---|
| 私钥块 | 自动脱敏 | PEM 格式 `BEGIN … PRIVATE KEY` 整块 | `[已脱敏:私钥]` |
| 云厂商 AccessKey | 自动脱敏 | AWS `AKIA/ASIA`、阿里云 `LTAI`、腾讯云 `AKID` | `AKIA[已脱敏]` |
| 代码托管令牌 | 自动脱敏 | GitHub `ghp_`/`github_pat_`、GitLab `glpat-` | `ghp_[已脱敏]` |
| 模型服务 API Key | 自动脱敏 | `sk-`、`sk-ant-`、`sk-proj-`，Google `AIza` | `sk-[已脱敏]` |
| Slack / 飞书 / 钉钉机器人凭据 | 自动脱敏 | Slack `xox*` 令牌、IM 机器人 Webhook 密钥段 | 保留前缀 |
| JWT 令牌 | 自动脱敏 | 三段式 `eyJ….eyJ….…` | `[已脱敏:JWT]` |
| URL 内嵌账号密码 | 自动脱敏 | `scheme://user:pass@host`，占位符不计 | `user:****@` |
| 密码 / 密钥赋值 | 人工确认 | `password=`、`secret:`、`密码：` 等的取值；`${VAR}`、`<your-…>`、`changeme`、纯字母标识符、`ctx.Value` 这类代码引用不计 | 只替换取值 `******` |
| 居民身份证号 | 自动脱敏 | 18 位，按 GB 11643 校验位验证 | 保留前 3 位与后 4 位 |
| 手机号码 | 自动脱敏 | 中国大陆 11 位，可带 +86；长数字串中的片段不计 | `138****5678` |
| 银行卡号 | 自动脱敏 | 16–19 位（可含空格或短横线），Luhn 校验 | 保留前 4 位与后 4 位 |
| 电子邮箱 | 自动脱敏 | `git@`、`noreply`、`example.*` 等不计 | `z***@domain` |
| IPv4 地址 | 自动脱敏 | 回环、`0.0.0.0`、广播、带掩码的网段、RFC 5737 文档地址、路径中的版本号（如 `docs/1.0.0.2/`）不计 | 只保留第一段：`10.*.*.*`，端口保留 |

机构名等敏感关键词不写进代码，放在本地配置 `site.local.json` 的 `keywordRules` 中（见 §3）。服务启动时逐条写入“自定义规则”，每条只写入一次，之后在后台修改或删除都会保留。英文缩写常出现在代码与配置键名中，建议替换为英文占位（如 `ORG`），以保持代码可读。

在本地报告库上实测：扫描数十份、合计数百万字的 Markdown 用时不到 0.1 秒；命中主要是故障分析中的内网与生产地址和机构缩写，未发现其他误报。

注意：IPv4 默认自动脱敏，技术报告中用于说明拓扑的示例地址也会被遮罩。需要保留的地址请加入白名单，或把该规则改回“仅提示”。

### 2.3 覆盖范围与局限

- 正文、代码块、Mermaid 源码都在扫描范围内；**标题、摘要和标签**也会在入库前按默认处置脱敏，避免通过首页、RSS、页面描述泄露。
- 原文只在待审核期间保存，提交或丢弃后即删除；数据库里只保存脱敏后的内容。版本记录中保留原文的 SHA-256 摘要，用于判断本地文件是否已经发布。
- 规则无法识别**人名、公司名、内部系统名、客户名**这类没有固定格式的信息，请用自定义关键词覆盖（例如把公司名替换为“某银行”）。新增规则后到“报告 → 全量脱敏复查”补充处理已发布的报告。
- 自定义正则由管理员维护，请避免会导致灾难性回溯的写法（如 `(a+)+`）；保存时会校验语法并拒绝匹配空串的表达式。

## 3. 代码仓库与敏感信息

报告文件、敏感信息与实际环境配置一律不进入代码仓库：

| 内容 | 存放位置 | 是否入库 |
|---|---|---|
| 报告正文、版本、审计记录 | 服务器数据库 `data/site.db`；本地开发为 `data/dev/` | 否（`data/` 已忽略） |
| 待发布的报告文件 | 个人本地目录，由 `publish.sh` 读取 | 否（项目内不存放报告；`*.md` 除项目文档外均被忽略，项目文档范围见下方“提交前检查”） |
| 机构名等敏感关键词、内部项目标签 | `site.local.json`：部署用 `deploy/site.local.json`，本地开发放在 `DATA_DIR/site.local.json` | 否；仓库只提供通用示例 `deploy/site.local.example.json` |
| 服务器地址、域名、SSH 设置 | `deploy/deploy.env` | 否；仓库只提供 `deploy/deploy.env.example` |
| 管理员密码、会话密钥、发布令牌 | 服务器部署目录 `.env`（首次部署生成） | 否 |
| 发布命令的站点地址、令牌与本地目录 | `~/.config/ai-report-site/config.json` | 否（在项目目录之外） |
| 备份文件 | 服务器 `data/backups/`、本机 `backups/` | 否 |
| SMTP 账号密码 | `deploy/deploy.env`，部署时同步到服务器 `.env` | 否 |
| 执行器内部接口令牌 `DISCUSS_WORKER_TOKEN` | 服务器 `.env` 与 `/etc/ai-sota-discuss.env`（部署时在服务器生成，不经过本机） | 否 |
| 三家模型 CLI 的登录资料 | 服务器模型用户（默认 `aidg`）家目录 | 否 |
| 议题讨论过程产物 | 服务器 `DISCUSS_DIR/debates/`；会话日志在调度器私有目录 | 否（部署只上传讨论组项目中已提交的规约与脚本，不含 `debates/`） |
| OCI Object Storage 备份上传访问密钥 | 目标主机 `/etc/ai-sota-backup.env`（由运维创建，`root:root 0600`），只由宿主机上传任务读取；部署启用前仅在该主机按上传脚本规则校验非空并返回结果，不把值传回本机 | 否（不进入 `deploy.env`、Actions `DEPLOY_ENV`、Runner 工作区、容器、发布归档、命令行或日志） |
| GitHub Actions 部署凭据 | 仓库 Secrets：`DEPLOY_ENV`、`DEPLOY_SSH_KEY`、`DEPLOY_KNOWN_HOSTS` 等，见[部署与运维 §6](deployment.md#6-通过-github-actions-部署) | 否 |

**提交前检查**：`scripts/check-sensitive.mjs` 在每次 `git commit` 时自动运行（`npm install` 会通过 `prepare` 脚本设置 `core.hooksPath=.githooks`），推送前再对全部已跟踪文件检查一次。以下情况会拦截：

1. 路径或类型不允许：数据库、备份、`.env`、`deploy.env`、`site.local.json`、私钥证书、报告文件（项目文档以外的 `.md`，以及 `.html`、`.pdf`、`.docx` 等）。
2. 含真实凭据：私钥块、云厂商 AccessKey、代码托管令牌、模型服务 API Key、机器人 Webhook 密钥、JWT、URL 内嵌密码（`test/` 下的构造样例除外）。
3. 含本地敏感词：`site.local.json` 中的关键词，以及项目根目录 `.sensitive-words`（每行一个，不入库）中列出的机构名、内部系统名、报告名、本机路径等。

项目文档指根目录的 `README.md`、`CHANGELOG.md`，`docs/` 下一层的 `.md`，以及 `public/fonts/README.md`；`.gitignore` 的放行规则与之一致，由 `test/check-sensitive.test.js` 校验。新增文档请放在 `docs/` 下，不要在其中存放报告。

手动检查全部已跟踪文件：`npm run check:sensitive`。

### 3.1 公开仓库约束

仓库公开后：漏洞通过 GitHub 私密漏洞报告提交（见 [SECURITY](../SECURITY.md)）；贡献规则见 [CONTRIBUTING](../CONTRIBUTING.md)。`SECURITY.md`、`CONTRIBUTING.md` 属项目文档，已纳入 `.gitignore` 与 `check-sensitive.mjs` 的放行范围。三工具流水线仅响应 `.github/tri-agent.json` 白名单账号，模型执行 Job 只能由 `workflow_dispatch` 从 `main` 触发；Fork PR 只运行无密钥的测试，不会执行自托管 Runner 作业。`ci.yml` 与 `tri-agent-dev.yml` 显式声明 `cache-mode: none`，PR 代码即使在默认分支上下文运行也不具备 Actions 缓存读写权限，避免缓存投毒；CI 的 PR 作业不再恢复或保存 npm 缓存。CodeQL `actions/cache-poisoning/poisonable-step` 查询当前版本尚未识别 `cache-mode`（见上游 `github/codeql#23006`，修复 PR 尚未合并），因此仍可能对 `tri-agent-dev.yml` 的 `ci-fix` Job 报静态告警；实际缓存隔离由 GitHub Actions 服务端按 scoped token 强制，`test/workflow-cache-policy.test.js` 动态枚举所有带 `workflow_dispatch` 且检出非 `main` 代码的工作流，锁定 `cache-mode: none` 与禁用 `actions/cache`/`setup-node` 缓存配置，防止配置回退。该测试不覆盖告警生命周期：上游修复合并前，改动被标记步骤（如 `ci-fix` 的 Builder 步骤）可能重新触发同类误报，仍需按误报关闭（#65 即由 #307 改动 `ci-fix` 步骤后报出）。

异地备份脚本 `deploy/backup-remote.sh` 读取快照元数据时兼容 GNU/BSD `stat`，便于在 macOS 本地运行测试与自检。

## 简报 OAuth 接入边界

客户端支持 none 与 client_secret_basic，均须 PKCE S256，客户端密钥仅在 DCR 注册响应返回，库中只存摘要；MCP 访问使用 Bearer 访问令牌。客户端认证失败统一返回 invalid_client，不消耗真实授权链的限流额度；不记录 Authorization、密钥、code、state 或 verifier；被拒请求只按白名单记录协议参数用于诊断，并限制日志速率；MCP 与 HTTP 推送接口的被拒请求同样只记录请求形状（方法、协议版本、字段名、客户端名称），不记录参数值、正文与令牌。刷新缩小 scope 会约束新 access token，接收及最终写入均按实际令牌权限复核；原授权和旧访问令牌不会因此自动收窄。具体接入条件及暂不支持的客户端见[科技资讯简报](tech-briefings.md#3-mcp-oauth-授权)。

后台 MCP 管理页统一位于 `/admin/mcp`，响应带 `Cache-Control: no-store` 与 `Referrer-Policy: same-origin`；回调配置与待确认回调沿用 `bodyLimit`、CSRF 与 TOTP 校验。简报 HTTP 状态查询只接受具有 `briefings:read-own` 和对应系列权限的固定令牌，简报与报告两类 OAuth 访问令牌均拒绝；简报 OAuth 的 scope 与系列校验在 `/mcp/briefings` 完成。

报告 MCP 的 `reports:private:read` 是独立授权边界：一次显式批准覆盖该授权有效期内全部已上架私密报告（含之后上架），客户端可保存已取得内容；后台只能按整条 grant 吊销，无法单独撤销某个 scope，需要去掉长期私有权限时应吊销对应整条授权并重新授权。旧版本回滚后 `createGrantAccess.readAccess` 会因未知 scope 拒绝含 `reports:private:read` 的访问令牌（fail-closed），不会泄露私密报告；回滚前应核查并撤销不再信任的授权，受影响客户端按旧范围重新授权即可恢复使用。回滚无法撤回已发送给客户端的内容。

## 翻译解读原文抓取（SSRF）

科技资讯翻译解读只允许从已上架简报条目的原文链接发起，服务端按简报与条目锚点权威解析，不接受读者自由输入 URL，避免成为通用抓取代理。抓取仅允许公开 HTTPS（默认端口 443、无用户凭据、合法公网 FQDN），解析全部地址后拒绝内网、回环、链路本地、保留、组播与云元数据地址，并限制重定向次数与每跳重新校验，响应体不超过 2 MiB。直连失败时回退现有 Exa 通道并复用同一正文有效性判定；两者均无有效正文时明确失败，不启动模型、不脑补全文。原文作为不可信输入快照交给单 Runner，模型子进程零站点凭据与零长期路由密钥。兼容路由定向预检仅向模型用户传递本轮冻结账户的无密钥余额快照（只保留额度字段，复查后清理），并清除无关厂商 API Key、余额文件别名与 `QUOTA_*` 来源；生成阶段同样不继承长期路由密钥。原生 OpenCode 席位查询订阅余量时，只由模型 UID 内的专用只读操作运行 `opencode auth export <provider>` 并选择 active 存储连接，认证值与上游正文不出模型进程；调度器只接收固定 Provider、状态、有限百分比和解析后的重置时间，不读取 `agent.env` 的 Provider Key，也不复用兼容路由的余额文件。
