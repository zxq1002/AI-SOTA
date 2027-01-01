# AI 讨论组共识报告站点

| 项目 | 内容 |
|---|---|
| 版本 | v1.95.0 |
| 更新日期 | 2027-01-01 |
| 运行环境 | Node.js 26（容器内）、SQLite（Node 内置 `node:sqlite`）、Caddy 2；讨论执行器为宿主机上的 Python 3（仅标准库）+ systemd 服务 |
| 部署目标 | ARM64（aarch64）Linux，Docker Compose |

用于发布 AI 讨论组（Claude / Codex / Antigravity 三方 council）定稿的共识报告，也收录技术研究类报告。支持 PC 与移动端、亮色与暗色主题；后台负责上架、下架、版本归档与敏感信息审核。新增科技资讯简报，可由云端智能体经专用认证接口提交，脱敏后按系列策略发布，在独立页面查阅与管理。读者还可以在站点上提交议题，经邮箱校验与管理员审批后，由服务器上的讨论执行器按讨论组规约自动完成多轮讨论，终稿经审核后上架；也可以凭邮件验证码订阅单篇报告，报告发布新版本时收到邮件通知。

---

## 1. 功能概览

| 需求 | 实现 |
|---|---|
| PC / 移动端，亮暗色切换 | 响应式布局；首次访问跟随系统主题，手动切换后记住选择；Mermaid 图表随主题重绘；手机（≤640px）首屏以内容为主：顶栏收至 56px，屏宽不足 370px 时只显示标志，首页统计并作一行且不重复显示导航已有的入口；≤720px 时分类与状态筛选改为紧凑横排（首页分类行可横向滚动，后台议题列表状态较多时自动换行） |
| 报告阅读布局 | 顶部标题、摘要与关联分组通栏；桌面目录吸附在正文侧边，长目录独立滚动并跟随当前章节；宽度可拖动或用方向键在 200–360px 间调整，Home / 双击 / 按钮恢复默认 250px；可收起目录、切换标准或宽幅阅读，偏好会被记住；窄屏使用目录抽屉；无章节报告不预留目录列；阅读栏已占满屏宽（≤832px）时不显示宽幅切换；文档头按「版本与篇幅 → 操作 → 标签 → 日期与订阅」的顺序输出，手机（≤640px）据此逐行排布，工具栏并作一行；窄屏悬浮目录按钮在文档头滚出视口后才出现 |
| 品牌标志 | “三角测定”标志：刻度盘外环、三家模型的彩色席位点、交叠的测距圆与共识点，取自讨论组海报；首页主图外圈为“资讯提交 → 读者议题 → 讨论与质询 → 审核发布 → 再次审议 → 更新通知”六站闭环，加载时亮弧走一圈后停住，只播一轮，见[架构与流程 §4](docs/architecture.md#4-品牌与视觉) |
| 报告列表 NEW / HOT 标识 | 前台首页报告列表与后台报告列表在报告标题右侧显示自包含 SVG 图片标识：`published_at` 在最近 24 小时内的已上架报告显示 NEW（按首次上架时间，下架重上不重置）；后台可对已上架报告标热点/取消热点，列表显示 HOT，热点不影响排序、不触发缓存刷新或订阅邮件，下架自动清除；前后台报告详情页、首页特色卡片、分组页、RSS、sitemap 与 Markdown 输出不展示。图片标识通过 `computeAssetVersion()` 纳入 `public/img/` 哈希并附带 `?v=` 版本参数 |
| 报告类型 | 后台可增删改：默认“讨论组共识”“技术研究”（系统类型，不可删除）与“报告解读”；可设说明（前台悬浮提示）、图标、排序、是否使用讨论组样式；有报告的类型不能删除 |
| 分类图标 | 列表中每篇报告都显示所属分类的图标：宽屏（≥1240px）悬挂在标题左侧留白、不影响文字对齐，较窄屏幕和手机放在信息行的分类名前；关联分组的附属列表、分组页与报告页分类标记同样使用。内置 12 个描边图标，后台“报告 → 报告类型”中选择，新类型默认为文档图标 |
| 关联分组 | 同一主题拆分的多篇报告归为一组。首页默认“分组呈现”：每组由主报告代表（可在后台或发布命令中指定，未指定时取组内第一篇），主报告与其他报告完全一致地呈现，同组其他报告以简洁列表依附在其下方；可切换为“平铺呈现”逐篇列出（标注所属分组），选择会被记住。报告页显示组内导航与上一篇、下一篇，另有分组页 `/g/标识`；后台维护分组与顺序，发布命令可用 `--group` 指定 |
| 讨论组介绍 | 分类名旁有悬浮说明（首页分类筛选条不再逐项放「说明」按钮，悬停或键盘聚焦分类链接即显示，触屏进入分类页可看完整说明；报告页分类标记保留「说明」按钮，触屏点按 ⓘ；窄屏说明卡片固定在触发项下方，页面或分类行滚动后、按 Escape 后自动收起）；`/about` 页先放 41 秒的视频介绍（带配音与压制字幕，点击播放才加载，附文字稿），再介绍讨论组成员分工、执行角色与运行机制，席位提供方、模型、思考强度与投票策略随后台生效配置联动展示；讨论引擎 claude-octopus 链接到其 GitHub 仓库；页面「从议题到报告」之后另设「站内更多内容」区块，简介科技资讯（入口 `/briefings`）与翻译解读报告（入口 `/?cat=interpretation#reports`）两个内容板块及各自的发布与核验口径，文案集中在 `src/content/group.js` 的 `contentTypes` 配置；入口在导航、首页、分类说明、讨论组报告文末与页脚 |
| 标签 | 上传时未带标签则按内容建议（内置领域词表），后台可按词表一键补充；词表未命中的报告在按钮旁列出直达编辑入口 |
| 讨论定稿后发布，后台上架/下架 | 本地命令 `cli/publish.sh` 一步发布；站上议题的讨论终稿由后台一键送审上架；后台可上架、下架、置顶、删除。三种入口见[架构与流程 §2](docs/architecture.md#2-发布流程) |
| 收录技术研究报告 | 后台拖拽上传或粘贴；`publish.sh pick` 列出配置的本地报告目录中的报告，按编号批量发布 |
| 报告格式 | 只支持 Markdown，理由见[架构与流程 §3](docs/architecture.md#3-为什么只支持-markdown) |
| 中英对照报告 | 正文用成对的 `en`/`zh` 围栏代码块（块内为普通 Markdown）即渲染为逐段双语双栏，阅读页自动出现「双语对照／仅中文／仅英文」切换（默认对照、本地记忆、窄屏上下堆叠），适用于所有分类（含「报告解读」）；不成对时降级为普通代码块。语法、完整模板与自查清单见[报告双语对照格式规范](docs/report-bilingual-format.md) |
| 历史版本归档 | 每次发布新内容自动生成新版本，旧版本归档；归档版本默认读者不可见，后台可逐个公开、对比、恢复、删除 |
| 暂存版本 | 后台审核已有报告的新内容时可选“暂存”：当前版本与报告信息不变，读者看不到；上线前可预览、与当前版本对比、修改或再次审议，上线时再决定是否通知订阅者、是否同时上架。见[使用说明](docs/usage.md) |
| 正文更新历史默认隐藏 | 报告正文中的“更新历史”“版本记录”“修订记录”等章节在前台阅读页默认不展示（目录与篇幅同步排除），位置不限：文末附录、文首章节、文首引用块、加粗标签段落、两列元信息表中的历史行，以及第一个章节之前的无标题版本历史表均可识别；“版本、供应链与审计”“讨论、审议与版本记录”等正文章节，以及“变更记录”等运维用语作为章节的一部分时不受影响。整篇都是更新历史时保留全文。原文、Markdown 下载与内容协商、后台版本对比不变；管理员访问报告页时提示已隐藏的章节。识别词可在后台“报告 → 更新历史识别”页补充或设例外，单篇报告可整篇保留或补充本篇标题（也可在 front matter 写 `history: keep`），保存后立即重新生成；部署前后可用核对工具逐篇列出隐藏结果，见[后台使用](docs/usage.md#2-后台)与[部署](docs/deployment.md) |
| 报告再次审议 | 后台报告列表或详情提交最新版本（有暂存版本时为暂存版本）快照，可填写审议要求并可选择不启用或附带人工预研底稿（128 KiB 规范化 UTF-8 上限、私有冻结、后台脱敏预览与安全转义展开、执行器仅领取时获取正文并作为不可信参考底稿）；讨论组通过后审核终稿，默认暂存为新版本、上线前可继续修改，也可立即更新原报告并归档旧版本；再审议任务仅后台可见，防止重复提交及旧结果覆盖新版本。双语对照原稿入组时保留英文原文、剥离可安全展开的中文译文围栏，终稿统一输出纯中文；篇幅计数按有效配对中的中文译文与围栏外正文计算 |
| 研讨阶段站内报告参考 | 讨论组 `r1` 宿主经复用短效研究令牌的受控回环代理，只读检索/读取站内已上架公开报告（`/internal/worker/reports/*` 复用执行器 Bearer 鉴权与公开隔离；单次会话搜索/目录/章节各最多 4 次，单页最多 10 条，单次正文最多 12000 字并剥离内联 Base64 图片；`report_review` 按稳定 `source_report_id` 排除原报告自身）。章节按 SHA-256 不可变落盘 `sota/site-reports/<sha256>.md`（`0o440`）并在调度器私有状态目录登记摘要归属；站内内容仅作不可信背景参考，须包裹边界，不得替代一手外部来源核验，终审仅采纳已登记且摘要匹配的快照片段，送审材料仍受 32 KiB 预算约束 |
| 科技资讯简报 | 独立列表与详情，按来源、系列、归属日、标签检索；列表卡片以各篇新闻条目标题为主体（从目录只读派生，按来源在后台选用的条目格式识别，识别不确定时回退原卡片；智能体照抄[标准提示词模板](docs/briefing-format.md)即可，推送回执附格式自检），条目链到详情页锚点，并可“就此条发起议题”预填议题表单；来源可选预置或手工新增，系列独立选择 MCP／HTTP API，固定令牌接收与 MCP OAuth（公共客户端／Basic 机密客户端），敏感扫描、幂等与配额，合格机器新槽首稿可自动上架，修订与异常稿待审；前台只标明“自动上架”或“人工上架”，是否经人工审核仅后台可见；新增系列可下拉沿用已有系列名称（同一来源下不重名）；OAuth 客户端回调未登记时，注册窗口内被拒的地址进入待确认列表，核对后凭 TOTP 一键信任；后台管理、版本恢复与全局暂停。实际平台接入验收状态见[科技资讯简报](docs/tech-briefings.md) |
| MCP 服务管理 | 后台「MCP 服务」集中管理科技资讯简报 MCP 与报告发布 MCP：每个服务有概览、授权管理、接入客户端与专属设置（来源与推送／发布设置）；共享「客户端与回调」统一注册窗口、受信回调与客户端启停/删除，停用或删除明确影响两个服务；同名客户端仅作只读提示，身份以 `client_id` 区分。报告服务按工具注册表展示已开放分类并区分报告类型，本期仅报告解读；「通用工具」行按注册表跨分类条目动态展示全部已定义通用工具（当前 `get_report_status`、`search_reports`、`list_recent_reports`、`get_report_outline`、`get_report`，按声明顺序去重）；`reports:read` 提供公开报告检索、近期列表、目录与按章节/分页正文读取，独立 `reports:private:read`（须同时具备 `reports:read`）经客户端请求并在同意页显式勾选与 TOTP 确认后可额外读取已上架私密报告；库中旧授权/令牌不自动扩权，refresh 不能扩权或缩权为孤立私有读，去掉私有权限须整条吊销 grant。 |
| 敏感信息过滤 | 13 条内置标准规则（IP 地址自动遮罩后三段），4 条默认机构名关键词规则，另可自定义关键词或正则、维护白名单；命中须人工确认的内容时拦截发布，转入审核 |
| 数据备份 | 后台设置备份周期、最多保留份数、最长保留天数、备份总量上限；显示现有备份、占用、磁盘可用空间与下次备份时间；可手动备份、下载、删除 |
| 一键部署 | `deploy/deploy.sh`：本机构建 arm64 镜像，经 SSH 传到服务器，首次部署自动初始化；升级前自动备份，健康检查失败时自动回滚；启用讨论执行器时同步安装执行器与三家 CLI。也可在 GitHub Actions 手动触发同样的部署，见[部署与运维 §6](docs/deployment.md#6-通过-github-actions-部署) |
| 智谱 GLM Coding Plan | Claude 兼容路由支持按账户查询 5 小时与周用量。模型与上线条件见[模型设置](docs/discussion-model-settings.md)。 |
| OpenCode 原生席位余量 | 执行器按实际模型 ID 的 Provider 命名空间查询 OpenCode Go 的 5 小时/周/月余量与重置时间，同一 Provider 每轮最多一次只读查询；手工阶段刷新、翻译解读单 Runner 预检与 `PREFLIGHT_SCOPED=1` 的阶段预检共用该结果。只用 `opencode auth export` 的 active 存储凭据，不读取 `agent.env`；凭据留在模型 UID，站点只接收清洗后的百分比与时间。智谱 Coding Plan 实测门禁通过前继续短请求并显示「余量未知」。见[讨论执行器](docs/discussion-worker.md) |
| 三工具自动化研发 | 面向维护者的五环节流水线：需求 Issue → 方案 Design PR（默认 Antigravity）→ 代码 Code PR（默认 OpenCode Go）→ CI 与双审门禁 → 按变更分类关单。需部署的改动独立核验 `/healthz`、执行器健康与合并提交包含性；部署前独立检查关联 Issue「维护者预核验」复选框，未确认时阻断部署并支持维护者显式强制跳过与审计留痕。阶段可配置自动接力，默认在方案合并后启动编码，生产自动部署默认关闭。设计和开发各最多自动修订 2 次。提示词内联规则并按需查阅文档，Actions 逐家记录耗时和退出码。代码阶段 OpenCode、Codex 与 Antigravity 可经 ora2 受控本地 MCP 自测并复跑；Antigravity 按方案 §4.6 增补走 `agy acp` 会话级 `mcpServers` 与权限回调路径，入口未就绪或握手被拒时回退原 `--print` 路径。PR 正文持久纳管标记与 Actions Artifact 审核回执解耦，`ci`、`tri-agent-gate` 固定 Commit Status，仅使用三家官方订阅凭据。见[三工具自动化研发工作流](docs/tri-agent-dev-workflow.md) |
| 分享卡片 | 每个公开页面输出 Open Graph 与 Twitter 卡片元信息（标题、摘要、链接、分享图），供微信、Telegram、X 等平台生成带标题、摘要与缩略图的链接卡片（各平台的读取规则以实际为准）；分享图为品牌刻度盘（1200×630，不含文字），绝对地址取自 `PUBLIC_URL`，见[架构与流程 §4](docs/architecture.md#4-品牌与视觉) |
| 项目入口与联系 | 全站页脚（`src/views/layout.js`）的「了解」列提供 GitHub 项目入口（新窗口打开并带 `noopener noreferrer`）与 `mailto:` 联系邮箱，页面直接显示完整邮箱地址；窄屏自动换行，不横向溢出 |
| 报告更新订阅 | 读者在公开报告页凭邮件验证码订阅单篇报告，报告发布新的公开版本时收到纯文本邮件；发布时可选择本次不通知（审核页勾选框、`--no-notify`）；退订链接打开后点一次确认即可，另支持邮箱客户端的一键退订（RFC 8058）。订阅邮件统一受每日上限约束，公开入口默认关闭、验收后在后台开放。见[架构与流程 §2.4](docs/architecture.md#24-报告更新订阅) |
| 私密报告 | 单篇报告可设为私密：凭口令访问，不出现在列表、搜索、RSS 与 sitemap 中；报告 MCP 默认仅公开，经独立 `reports:private:read` 显式授权的连接可按授权检索/读取已上架私密报告，但公开网页仍需口令且 MCP 授权不改页面鉴权或缓存 |
| 搜索引擎优化 | 可索引的公开页面输出规范地址（canonical），公开报告当前版的 Markdown 下载用 HTTP Link 指向对应 HTML；公开报告标签页及资讯搜索、筛选页保留 noindex、允许跟踪链接。报告页输出 `TechArticle` 与面包屑结构化数据，首页输出 `WebSite` 与 `Organization`；首页标题可用 `SITE_HOME_TITLE` 配置领域词；多带尾斜杠的页面地址 301 跳转到规范地址。见[架构与流程 §4](docs/architecture.md#4-品牌与视觉) |
| 站点地图 | `/sitemap.xml` 按 Sitemaps 协议实时列出首页、关于、议题列表、有公开报告的公开分组，以及全部已上架的公开报告（`lastmod` 取当前版本时间）、资讯列表与全部已上架资讯正文（`lastmod` 取当前公开版本创建时间）；分类筛选页（`/?cat=…`）与首页、分类导航重复，不列入 sitemap，页面本身仍可访问、保留导航与自引用 canonical 且可索引；源站随上架、下架更新，沿用 10 分钟缓存；`robots.txt` 以 `Sitemap:` 引用它。绝对地址只取 `PUBLIC_URL`，未配置时不提供 |
| AI 代理读取 | 首页、分组页、报告页与公开的历史版本支持内容协商：请求头 `Accept: text/markdown`（且不低于 HTML 偏好）时返回 Markdown，报告直接返回原文，首页与分组页返回带链接与摘要的报告目录；浏览器仍得到 HTML，响应带 `Vary: Accept`。公开页面的 `Link` 响应头声明 Markdown 表示、RSS 与 sitemap。访问控制与网页一致：私密报告须解锁，未上架报告不可见 |
| AI 使用偏好 | `robots.txt` 按 [Content Signals Policy](https://contentsignals.org/) 声明 `search=yes, ai-input=yes, ai-train=no`：允许搜索索引与 AI 实时读取、引用，不允许用于训练或微调模型；政策正文以注释置于文件开头。信号只表达偏好与权利保留，不构成技术限制；取值在 `src/lib/robots.js` 的 `CONTENT_SIGNAL` 中修改 |
| 缓存主动刷新 | 报告与科技资讯的新发、更新、上线、恢复/删除历史版本、上下架、删除、改 slug/可见性、分组/主报告调整、脱敏复查生效及资讯采用/恢复/更正归属日等变更落库后，按变更前后公开 URL 并集异步清理 Cloudflare 边缘缓存（Purge by URL，不做全站 purge，失败/超时/未配置不阻断主流程，记入审计与日志）；后台「设置 → Cloudflare 缓存刷新」提供默认开启的全局开关，报告与资讯详情页提供带 CSRF、同源校验与短冷却限流的手工刷新按钮（允许对刚下架/改私密/已删除资讯兜底清理）。凭据 `CLOUDFLARE_ZONE_ID`/`CLOUDFLARE_API_TOKEN` 仅在服务器环境变量配置，不展示/不可后台编辑。见[部署与运维](docs/deployment.md#公开内容页缓存与-cloudflare-规则)与[后台使用](docs/usage.md) |
| 内容页访问次数 | 仅在已上架且公开的报告内容页 `/r/:slug`（含 `/s/:code` 跳转后的规范路径）与科技资讯内容页 `/briefings/:slug` 异步展示「今日访问」「近 30 天访问」：页面输出默认隐藏但预留固定槽位的静态占位（报告页位于文档日期摘要后，与信息卡/摘要/操作栏内联，信息卡列宽受可用空间约束且长版本号/日期时间/篇幅等字段可在卡内折行，桌面第三列按不换行操作栏预留宽度；资讯页位于「AI 生成 / 上架方式 / 版本」同一 `.briefing-meta` 行内），`site.js` 请求同源只读接口 `GET /r/:slug/views`、`GET /briefings/:slug/views`（`Cache-Control: no-store`，不受 `/api/` 来源白名单影响），由服务端复用现有 `CLOUDFLARE_ZONE_ID`/`CLOUDFLARE_API_TOKEN` 经 Cloudflare GraphQL `httpRequestsAdaptiveGroups` 单次查询（北京时间自然日口径，复用凭据需补充只读 `Zone → Analytics → Read`，与 `cloudflare_purge_enabled` 缓存刷新开关完全独立）。服务端 5 秒短超时、按路径与本地日期隔离的 5 分钟成功缓存 / 60 秒失败负缓存、并发请求合并与 500 条 FIFO 容量上限；失败、超时、未配置或权限不足时静默隐藏且不出现异常文案，成功空结果按 0 展示，填充前后不产生布局位移，不影响内容页 `public, max-age=300, must-revalidate` 与弱 ETag/304。目录页、筛选/搜索、历史版本、`/raw.md`、后台预览、草稿/未上架与私密报告均不展示也不查询；后台「设置 → Cloudflare 缓存刷新 → 访问统计」提供独立全局开关（`meta.cloudflare_views_enabled`，默认开启），关闭后旧缓存 HTML 也立即隐藏。不新增第三方脚本、CSP、数据库表、迁移或依赖。见[部署与运维](docs/deployment.md#内容页访问统计与-cloudflare-graphql) |
| 外部评审 | 管理员可按版本发起 [Google Deep Review](docs/usage.md#deep-review)，按需将外审原文附入再次审议。全部 7 个动作结果在区块内反馈，启用 JS 时局部异步更新不刷新整页，禁用 JS 时经 303 与一次性作用域提示回退；默认关闭，详见[部署说明](docs/deployment.md#deep-review)。 |
| 议题申请与讨论 | 读者在 `/topics` 提交议题（说明不超过 1000 字符）并留下邮箱，提交时选择报告类型（务虚研讨／技术调研（默认）／实施方案，决定审稿与写作口径；被拒重提保留原选择，管理员审批可修正，报告再审议按报告关联预选）；邮件链接或验证码校验后进入审批；管理员通过后排队，由服务器上的讨论执行器按讨论组项目规约逐个讨论（同一时间只讨论一个）；提交人凭固定链接与访问码查看进度与结果；讨论完成后管理员上架，报告才公开；已完成议题的状态随关联报告同步显示为“已上架”“已下架”或“已完成，待上架”，关联报告优先级高于废弃标记；管理员手工丢弃关联待审稿后显示“已废弃”（仍按“前台显示”开关公开展示），可在后台点“重新送审”从终稿重建待审稿并恢复“已完成，待上架”；已下架报告可由后台重新上架。第四轮有限自动续修（二期站点侧）默认关闭，`DISCUSS_AUTO_R4_TOPICS` 按议题公开标识灰度；仅经协议协商、完整证据复核且满足强席内容类 REVISE 与双来源赞成门槛时，原租约释放并在队尾重排，每议题终身最多两次；终审退回、策略切换、取消/历史来源不明与旧执行器不进入自动路径，人工入口与原有中断通知保留。管理员审批常规讨论议题及后台再次提交报告审议时均可选择不启用或附带人工预研底稿（128 KiB 规范化 UTF-8 上限、私有单独保存、后台脱敏预览与安全转义展开），创建后再审议默认 `none` 且不继承旧任务材料；执行器仅在领取时获取正文并在会话期以只读 `input/pre-research.md` 参考且执行不可信边界；拒绝重提清除旧材料与执行断点。见[议题申请与讨论执行器](docs/discussion-worker.md) |

## 2. 架构总览

```mermaid
flowchart TB
  subgraph Local["本机（macOS）"]
    DG["讨论组工作区<br/>各议题终稿 *.md"]
    AR["本地报告目录<br/>*.md"]
    CLI["cli/publish.sh"]
    DEP["deploy/deploy.sh"]
  end
  GHA["GitHub Actions<br/>deploy 工作流（手动触发）"]
  subgraph Server["ARM64 Linux 服务器"]
    subgraph Compose["Docker Compose"]
      CADDY["Caddy<br/>自动 HTTPS、压缩<br/>对外屏蔽 /internal/"]
      APP["Node.js 应用<br/>Fastify + 服务端渲染"]
    end
    DB[("SQLite<br/>data/site.db")]
    BK[("data/backups/")]
    subgraph Host["宿主机 systemd 服务（DISCUSS_ENABLED=true 时）"]
      W["讨论执行器 worker.py<br/>调度器用户 aidg-worker"]
      AG["模型会话<br/>Claude Code、Codex、Antigravity<br/>模型用户 aidg"]
      PRJ[("讨论组项目<br/>DISCUSS_DIR/debates/")]
    end
  end
  SMTP["SMTP 发信服务"]
  Reader["读者浏览器<br/>阅读、提交议题"] --> CADDY
  Admin["管理员浏览器"] --> CADDY
  DG --> CLI
  AR --> CLI
  CLI -- "HTTPS + 发布令牌<br/>/api/v1/*" --> CADDY
  DEP -- "SSH：镜像、配置、执行器" --> Server
  GHA -- "SSH：同 deploy.sh" --> Server
  CADDY --> APP
  APP --> DB
  APP -- "每日备份、升级前备份" --> BK
  APP -- "议题通知邮件" --> SMTP
  W -- "127.0.0.1:3080<br/>/internal/worker/*（令牌）" --> APP
  W -- "限定启动器 + 独立 cgroup" --> AG
  AG -- "读写讨论产物" --> PRJ
  W -- "逐级 O_NOFOLLOW 读取阶段结果与终稿" --> PRJ
```

| 组件 | 运行位置 | 职责 |
|---|---|---|
| Caddy | Compose 容器 `ai-report-caddy` | 唯一对外入口：自动 HTTPS、压缩、超时；对外请求 `/internal/` 一律返回 404 |
| Node.js 应用 | Compose 容器 `ai-report-site`（只读根文件系统、无 Linux 能力） | 前台阅读、后台管理、发布接口 `/api/v1/*`、独立简报 HTTP／MCP 与 OAuth、议题流程与邮件、执行器内部接口 `/internal/worker/*` |
| SQLite | 宿主机 `data/` 挂载进应用容器 | 报告、版本、待审稿、规则、令牌、会话、审计、议题与议题动态；独立简报、版本、系列与 OAuth 绑定 |
| 讨论执行器 | 宿主机 systemd 服务 `ai-sota-discuss`，调度器用户 `aidg-worker` | 领取已审批议题，按讨论组规约分阶段驱动模型会话，上报进度、额度与终稿；只依赖 Python 3 标准库 |
| 模型会话 | 宿主机，模型用户 `aidg`，每次运行一个独立 cgroup | Claude Code 主持，经 claude-octopus 调用 Codex、Antigravity 完成研讨与复审；终审由执行器经讨论组终审入口调用 Codex |
| 发布命令 | 本机 `cli/publish.sh`（零依赖） | 扫描本地报告目录，上传 Markdown，对比本地与站点版本 |
| 部署 | 本机 `deploy/deploy.sh`，或 GitHub Actions 调用同一脚本 | 构建镜像、传输、启动、备份、回滚；启用时安装执行器与三家 CLI |

设计要点（存储、渲染缓存、站点与执行器分工、定时维护）与发布流程见[架构与流程](docs/architecture.md)。

## 3. 与 AI-Discussion-Group 的关系

议题讨论由两个仓库配合完成，各自可以独立使用：

| 仓库 | 职责 | 单独使用 |
|---|---|---|
| [AI-Discussion-Group](https://github.com/zxq1002/AI-Discussion-Group)（私有） | 讨论组工作区：规约（`CLAUDE.md`）、席位与模型配置、council 入口 `scripts/council-run.sh`、额度与环境检查 `scripts/quota-preflight.sh` | 在本机按规约发起讨论，定稿后用本仓库的发布命令上架 |
| AI-SOTA（本仓库） | 议题申请与审批、服务器上的讨论调度（执行器）、进度展示、报告发布与审核 | 不启用执行器时只作报告发布站，议题申请入口也可关闭 |

```mermaid
flowchart LR
  subgraph SOTA["AI-SOTA"]
    T["议题申请与审批"] --> W["讨论执行器"]
    W --> P["进度展示"]
    W --> R["终稿审核与上架"]
    L["discuss/discussion-group.lock<br/>已验证的讨论组提交"]
  end
  subgraph DG["AI-Discussion-Group"]
    C["CLAUDE.md 规约"]
    Q["quota-preflight.sh<br/>额度与环境检查"]
    E["council-run.sh<br/>council 入口"]
    K[".claude/octopus-providers.json<br/>插件配置"]
  end
  L -. "部署时同步该提交" .-> DG
  W -- "每个阶段前运行" --> Q
  W -- "主持会话遵守" --> C
  W -- "经入口发起研讨与复审" --> E
  W -. "部署时初始化全局插件配置" .-> K
```

**在站点上启用议题讨论的条件**：

- `deploy/deploy.env` 设置 `DISCUSS_ENABLED=true` 与服务器上的讨论组项目目录 `DISCUSS_DIR`；部署账号为 root 或免密 sudo；服务器为 cgroup v2 且内核 5.14 以上。
- 启用执行器必须提供讨论组项目：本机部署用 `DISCUSS_REPO_DIR` 指向本机的 AI-Discussion-Group 仓库；GitHub Actions 部署必须同时设置 Secrets `DISCUSS_REPO` 与 `DISCUSS_REPO_KEY`。缺少仓库时部署中止，不沿用未知旧副本。
- 部署默认同步 `discuss/discussion-group.lock` 中的已验证提交，实际同步的版本记录在服务器上，并显示在后台“议题”页；指定其他版本视为未验证，部署前必须通过兼容测试。
- 首次部署后在服务器上以模型用户登录 Claude Code、Codex 与 Antigravity。
- 议题申请入口另需 SMTP 与有效的 `PUBLIC_URL`。

接口约定、兼容测试与升级讨论组版本的步骤见[议题申请与讨论执行器 §7](docs/discussion-worker.md#7-与-ai-discussion-group-的版本配合)。

## 4. 快速开始

本地运行（详见[本地开发](docs/development.md)）：

```bash
npm install
ADMIN_PASSWORD=dev-password SESSION_SECRET=dev PUBLISH_TOKEN=dev-token npm run dev
# 前台 http://localhost:3000，后台 http://localhost:3000/admin
npm test
```

部署到服务器并配置发布命令（详见[部署与运维](docs/deployment.md)）：

```bash
cp deploy/deploy.env.example deploy/deploy.env
vi deploy/deploy.env                              # 填写 DEPLOY_HOST、DOMAIN 等
./deploy/deploy.sh                                # 首次部署输出的管理员密码与发布令牌只显示一次
./cli/publish.sh login https://你的域名 rs_xxxxxxxx
./cli/publish.sh 报告.md                           # 发布；详见“日常使用”
```

## 5. 文档导航

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [架构与流程](docs/architecture.md) | 设计要点、三种发布入口与流程、为什么只支持 Markdown、品牌与视觉 | 所有人 |
| [部署与运维](docs/deployment.md) | 前提、首次部署流程、日常运维命令、HTTPS 证书、环境变量、GitHub Actions 部署 | 运维 |
| [议题申请与讨论执行器](docs/discussion-worker.md) | 议题状态流转、站点侧规则、执行器阶段与额度、超时与进度、可调参数、启用与登录、安全边界、与 AI-Discussion-Group 的版本配合 | 运维、管理员 |
| [科技资讯简报](docs/tech-briefings.md) | 系列策略、固定凭据、MCP OAuth 与客户端回调、接收契约、待审与备份恢复 | 运维、管理员、智能体配置者 |
| [简报格式规范](docs/briefing-format.md) | 智能体提示词模板（标准格式 v1）、按来源设置的条目格式、推送回执与后台的格式自检 | 管理员、智能体配置者 |
| [报告双语对照格式规范](docs/report-bilingual-format.md) | en/zh 成对围栏语法、完整模板、硬性要求、降级行为与上架前自查 | 作者、智能体 |
| [简报实施与验收](docs/tech-briefings-tasks.md) | 任务进展、自动测试证据、尚未完成的部署与平台检查 | 开发者、验收者 |
| [三工具自动化研发工作流](docs/tri-agent-dev-workflow.md) | 五环节触发命令、Runner 与权限、纳管标记与审核回执、双审门禁、自动修订与断点续做、部署关单 | 维护者、开发者 |
| [日常使用](docs/usage.md) | 发布命令与选项、后台各页面 | 管理员、作者 |
| [安全与敏感信息](docs/security.md) | 安全设计、敏感信息检测规则、代码仓库去敏与提交前检查 | 所有人 |
| [本地开发](docs/development.md) | 运行与测试、目录结构、已知限制 | 开发者 |
| [贡献指南](CONTRIBUTING.md) / [安全策略](SECURITY.md) | 提交与 PR 规则、Fork PR 的检查范围、漏洞私密报告渠道 | 贡献者 |
| [更新历史](CHANGELOG.md) | 各版本变更、安全审查与开发中的修正记录 | 所有人 |

## 6. 版本说明

项目版本当前为 v1.95.0（2027-01-01）：`package.json` 的 `version`（后台“设置”页与 `/api/v1/ping` 显示的版本）、本 README 与 [CHANGELOG.md](CHANGELOG.md) 的最新条目保持一致，由 `test/version.test.js` 与 `scripts/check-pre-merge.mjs` 校验。`docs/` 下文档头部记录其最近一次内容修改时的**项目版本基线**：未修改文档保留原值，不要求跟随每次站点版本升级；文档内容修改时，将该文档头部的项目版本更新为当前 `package.json` 版本。文档自身的「文档版本/手册版本」可独立维护，由合并前自检校验项目版本头格式与变更文档的项目版本。

版本号严格遵循 `x.y.z` 三位版本规范：
- `x`（Major）：重大架构变动（底层协议重构或破坏性升级）；
- `y`（Minor）：功能性升级（向下兼容的功能新增）；
- `z`（Patch）：缺陷修复或文档/界面等微小改动。

讨论执行器 `discuss/worker.py` 拥有独立的 `VERSION`（当前为 `1.26.3`），同样严格遵循 `x.y.z` 规则，随心跳上报并显示在后台“议题”页；在涉及执行器代码改动时需同步更新并在 [CHANGELOG.md](CHANGELOG.md) 最新条目中明确声明。每次 PR 合并前必须执行全量自检（`npm run check:pre-merge`），核验本仓讨论组锁定与契约样本一致（外部讨论组有新提交时仅提示、不阻断）、三位版本合规及代码文档协同。

后台模型与终审配置：见 [讨论组模型设置](docs/discussion-model-settings.md)。

## 7. 许可

本项目以 [MIT 许可证](LICENSE) 开源。
