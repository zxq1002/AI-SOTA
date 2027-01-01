# 本地开发

> 版本 v1.94.6 · 更新日期 2027-01-01 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

本地运行、测试与代码结构。提交前的敏感信息检查见[安全与敏感信息 §3](security.md#3-代码仓库与敏感信息)。

## 1. 运行与测试

```bash
npm install                      # 同时把 mermaid 打包文件拷贝到 public/vendor
ADMIN_PASSWORD=dev-password SESSION_SECRET=dev PUBLISH_TOKEN=dev-token npm run dev
# 前台 http://localhost:3000，后台 http://localhost:3000/admin
# 预览议题流程：加 MAIL_DEV_LOG=1 PUBLIC_URL=http://localhost:3000，邮件（含验证码与访问码）打印到控制台，无需配置 SMTP（生产环境忽略 MAIL_DEV_LOG）
npm test                         # 元数据与标签、脱敏规则、渲染安全、发布与权限流程、报告类型、关联分组与分页、备份保留策略、
                                 # 议题流程与执行器（需要 python3：单元测试 + 用假 claude 命令与假额度检查脚本走完全部阶段）、
                                 # 与讨论组项目的接口兼容（契约样本）
DISCUSSION_GROUP_DIR=../AI-Discussion-Group npm test   # 另对讨论组真实脚本运行兼容测试（替身 CLI，不消耗额度）
# UID 隔离集成测试（一次性 Ubuntu 容器，仓库只读，使用假令牌和假 CLI；不启动真实 systemd）
# 需要可写的 cgroup v2，用于模拟 systemd 的 cgroup 委派与整组回收
# docker run --rm --privileged --cgroupns=private -v "$PWD:/repo:ro" ubuntu:24.04 bash -c \
#   'apt-get update -qq && apt-get install -y -qq python3 sudo git curl jq util-linux && bash /repo/test/discuss-isolation.sh'
```

内联图片相关回归集中在 `test/inline-images.test.js`，并由 `test/markdown.test.js`、`test/app.test.js`、`test/scanner.test.js` 与 `test/meta.test.js` 覆盖渲染预算、上传/上架、脱敏保护区与字数统计。数据库迁移 v29 新增 `versions.allow_data_images`，升级前请按[部署与运维](deployment.md#跨数据库迁移版本回滚与备份恢复)留存 v28 快照。

## 2. 目录结构

```
src/
  server.js              服务入口：启动检查、定时维护（备份、清理待审稿、会话、未校验议题、操作记录）
  app.js                 路由：前台、后台、发布接口 /api/v1/*；挂载议题路由
  tasks.js               运维命令：backup / reset-password / disable-2fa / revoke-sessions / rerender / briefings-recover
  config.js              环境变量解析
  db.js                  SQLite 与迁移
  services/store.js      业务核心：报告、版本、待审稿、规则、令牌、会话、审计、备份
  services/report-publish.js 报告解读格式规约、围栏配对检查与统一发布/建稿服务
  services/report-read.js 报告只读检索服务（报告 MCP 与执行器 r1 内部只读路由共用）：参数校验、受控公开/双读范围（报告 MCP 可含已上架私密报告与 `visibility` 白名单字段；执行器调用缺省保持公开隔离）、可选稳定 `excludeReportId`、目录/章节读取与 Unicode 续读
  services/topics.js     议题：申请、校验、访问码、审批、排队、领取、执行器上报与前台显示开关
  services/briefings.js  动态来源、系列协议与凭据权限、简报接收、扫描、幂等、发布与独立版本生命周期
  services/oauth-core.js OAuth 多资源共享核心：客户端注册、回调信任、PKCE、令牌签发/刷新/吊销、发现元数据与可选缺省 scope/组合校验钩子
  services/report-oauth.js 报告资源 OAuth：`reports:publish`/`reports:read`/`reports:private:read`、缺省业务 scope 与私有读依赖校验
  services/briefing-oauth.js  简报资源 MCP OAuth、公共／Basic 机密客户端、令牌范围、受信回调、系列绑定与恢复失效
  routes/report-mcp.js   `/mcp/reports` 报告 MCP 传输、OAuth scope 校验、工具路由、分类限流与指令
  routes/briefings.js    简报前台与后台管理
  routes/briefing-ingest.js  独立 HTTP／MCP 接收、认证与限流
  routes/briefing-oauth.js  OAuth 发现、注册、令牌和后台确认
  routes/topics.js       议题路由：前台 /topics、后台 /admin/topics、执行器内部接口 /internal/worker/*（含只读 /internal/worker/reports/*）
  content/group.js       AI 讨论组介绍内容（关于页、首页要点、讨论引擎仓库链接）
  lib/
    markdown.js          Markdown 渲染与白名单过滤
    scanner.js           脱敏引擎；rules-builtin.js 内置规则
    meta.js              标题、版本号、日期、标签提取
    front-matter.js      front matter 解析（只接受 YAML / JSON，不执行代码）
    categories.js        报告类型注册表
    diff.js              版本对比
    auth.js              密码哈希、签名、TOTP、限流
    qr.js                二维码（内联 SVG）：两步验证、报告分享卡片
    short-code.js        报告短链接短码的生成与格式校验
    mailer.js            SMTP 发信与邮箱脱敏
    topic-mail.js        议题通知邮件模板
    site-url.js          可信站点源地址解析（PUBLIC_URL）
    html.js              模板转义工具
  views/
    layout.js public.js  前台布局与页面
    topics.js            前台议题页面
    briefings.js         简报前台与后台页面
    admin.js             后台页面；admin-topics.js 后台议题页面
    mark.js              标志与刻度盘 SVG；cat-icons.js 报告类型图标
public/                  样式（css/）、前端脚本（js/）、标志、字体（fonts/）、分享图（img/og-cover.png）、关于页视频与封面（media/）；vendor/ 为构建时拷贝的 mermaid
cli/                     本地发布命令 publish.sh / publish.mjs（零依赖）
discuss/                 讨论组执行器 worker.py（Python 3 标准库）及其单元测试 test_worker.py；
                         test_site_reports.py 覆盖 r1 站内公开报告回环代理、配额、不可信边界/CLI 输出、快照/私有登记、真实 HTTP 降级、多用户目录权限与终审护栏，并纳入 test/worker-python.test.js 聚合入口；
                         discussion-group.lock 固定已验证的讨论组提交，test_discussion_compat.py 与 fixtures/ 为接口兼容测试
deploy/                  deploy.sh、discuss-setup.sh（执行器安装）、agent-launch.sh（模型身份启动器）、docker-compose.yml、配置模板
scripts/                 vendor.mjs（拷贝 mermaid）、check-sensitive.mjs（提交前检查）、check-public-url.mjs（部署时校验 PUBLIC_URL）、
                         check-claude-hook.py（Claude Code hook 真实兼容性自检）、og-image.mjs（用本机 Chrome 生成分享图）、
                         builder-test/（Dockerfile、fingerprint.py、ai-sota-test、ai-sota-test.socket、ai-sota-test@.service、diagnostics.py、mcp.py：Builder 隔离自测共享测试镜像、宿主受控入口与 stdio MCP）
test/                    node:test 测试；worker.test.js 覆盖阶段推进、终审与翻译，worker-quota.test.js 覆盖额度、预检与冻结宿主，
                         worker-research.test.js 覆盖报告再审议、站内检索与预研；discuss-isolation.sh 为 UID 隔离集成测试；
                         report-mcp-read.test.js 覆盖 `/mcp/reports` 只读检索工具、公开隔离、私有读 scope 与 `visibility` DTO、当前版本归属、章节读取、图片策略、分类限流与 schema；
                         topics.test.js 另覆盖 `/internal/worker/reports/*` 鉴权、公开隔离、隐藏历史搜索隔离、参数白名单、截断上限、按稳定报告 ID 排除自引与真实重提代次透传；
                         check-sensitive.test.js 校验项目文档白名单与 .gitignore 一致；
                         builder-image.test.js、builder-runner.test.js、builder-mcp.test.js 与 run-agent.test.js 校验测试镜像指纹、宿主准入/隔离回收、MCP 协议边界及 OpenCode/Codex/Antigravity ACP 会话桥接与回退
docs/                    项目文档（入口与导航见根目录 README.md，更新历史见 CHANGELOG.md）
.githooks/               pre-commit、pre-push：调用 check-sensitive.mjs
.github/workflows/       ci.yml、deploy.yml、test-image.yml（受控主干测试镜像构建）等工作流
```

## 3. 已知限制

- 链接标识默认取自文件名，保留中文（例如 `/r/示例系统-架构决策报告`）。浏览器地址栏正常显示中文，但在部分聊天工具中会显示为百分号编码；分享时请用报告页“分享”卡片中的短链接 `/s/<短码>`。改链接标识会让旧的 `/r/` 地址失效，短链接不受影响。
- 搜索采用子串匹配（对标题、摘要、标签与正文），适合百篇以内的规模；规模明显增长后可改用 SQLite FTS5。
- Mermaid 在浏览器端渲染，打包文件约 5.6 MB（传输压缩后约 1.6 MB），只在含图表的页面加载，并在浏览器中长期缓存。
- 报告中引用的相对路径图片不会随 Markdown 一起上传，且 CSP 只允许本站与 data URI 图片，外部图片不会显示。
