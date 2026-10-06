# AI 讨论组共识报告站点

| 项目 | 内容 |
|---|---|
| 版本 | v1.8.1 |
| 更新日期 | 2026-10-06 |
| 运行环境 | Node.js 26（容器内）、SQLite（Node 内置 `node:sqlite`）、Caddy 2；讨论执行器为宿主机上的 Python 3（仅标准库）+ systemd 服务 |
| 部署目标 | ARM64（aarch64）Linux，Docker Compose |

用于发布 AI 讨论组（Claude / Codex / Antigravity 三方 council）定稿的共识报告，也收录技术研究类报告。支持 PC 与移动端、亮色与暗色主题；后台负责上架、下架、版本归档与敏感信息审核。读者还可以在站点上提交议题，经邮箱校验与管理员审批后，由服务器上的讨论执行器按讨论组规约自动完成多轮讨论，终稿经审核后上架。

---

## 1. 功能概览

| 需求 | 实现 |
|---|---|
| PC / 移动端，亮暗色切换 | 响应式布局；首次访问跟随系统主题，手动切换后记住选择；Mermaid 图表随主题重绘 |
| 报告阅读布局 | 顶部标题、摘要与关联分组通栏；桌面目录吸附在正文侧边，长目录独立滚动并跟随当前章节；宽度可拖动或用方向键在 200–360px 间调整，Home / 双击 / 按钮恢复默认 250px；可收起目录、切换标准或宽幅阅读，偏好会被记住；窄屏使用目录抽屉；无章节报告不预留目录列 |
| 品牌标志 | “三角测定”标志：刻度盘外环、三家模型的彩色席位点、交叠的测距圆与共识点，取自讨论组海报，见[架构与流程 §4](docs/architecture.md#4-品牌与视觉) |
| 报告类型 | 后台可增删改：默认“讨论组共识”“技术研究”（系统类型，不可删除）与“报告解读”；可设说明（前台悬浮提示）、图标、排序、是否使用讨论组样式；有报告的类型不能删除 |
| 分类图标 | 列表中每篇报告都显示所属分类的图标：宽屏（≥1240px）悬挂在标题左侧留白、不影响文字对齐，较窄屏幕和手机放在信息行的分类名前；关联分组的附属列表、分组页与报告页分类标记同样使用。内置 12 个描边图标，后台“报告类型”中选择，新类型默认为文档图标 |
| 关联分组 | 同一主题拆分的多篇报告归为一组。首页默认“分组呈现”：每组由主报告代表（可在后台或发布命令中指定，未指定时取组内第一篇），主报告与其他报告完全一致地呈现，同组其他报告以简洁列表依附在其下方；可切换为“平铺呈现”逐篇列出（标注所属分组），选择会被记住。报告页显示组内导航与上一篇、下一篇，另有分组页 `/g/标识`；后台维护分组与顺序，发布命令可用 `--group` 指定 |
| 讨论组介绍 | 分类名旁有悬浮说明（触屏点按 ⓘ）；`/about` 页介绍讨论组成员分工与运行机制，讨论引擎 claude-octopus 链接到其 GitHub 仓库；入口在导航、首页、分类说明、讨论组报告文末与页脚 |
| 标签 | 上传时未带标签则按内容建议（内置领域词表），后台可一键为无标签报告补充 |
| 讨论定稿后发布，后台上架/下架 | 本地命令 `cli/publish.sh` 一步发布；站上议题的讨论终稿由后台一键送审上架；后台可上架、下架、置顶、删除。三种入口见[架构与流程 §2](docs/architecture.md#2-发布流程) |
| 收录技术研究报告 | 后台拖拽上传或粘贴；`publish.sh pick` 列出配置的本地报告目录中的报告，按编号批量发布 |
| 报告格式 | 只支持 Markdown，理由见[架构与流程 §3](docs/architecture.md#3-为什么只支持-markdown) |
| 历史版本归档 | 每次发布新内容自动生成新版本，旧版本归档；归档版本默认读者不可见，后台可逐个公开、对比、恢复、删除 |
| 敏感信息过滤 | 13 条内置标准规则（IP 地址自动遮罩后三段），4 条默认机构名关键词规则，另可自定义关键词或正则、维护白名单；命中须人工确认的内容时拦截发布，转入审核 |
| 数据备份 | 后台设置备份周期、最多保留份数、最长保留天数、备份总量上限；显示现有备份、占用、磁盘可用空间与下次备份时间；可手动备份、下载、删除 |
| 一键部署 | `deploy/deploy.sh`：本机构建 arm64 镜像，经 SSH 传到服务器，首次部署自动初始化；升级前自动备份，健康检查失败时自动回滚；启用讨论执行器时同步安装执行器与三家 CLI。也可在 GitHub Actions 手动触发同样的部署，见[部署与运维 §6](docs/deployment.md#6-通过-github-actions-部署) |
| 私密报告 | 单篇报告可设为私密：凭口令访问，不出现在列表、搜索与 RSS 中 |
| 议题申请与讨论 | 读者在 `/topics` 提交议题（说明不超过 1000 字符）并留下邮箱；邮件链接或验证码校验后进入审批；管理员通过后排队，由服务器上的讨论执行器按讨论组项目规约逐个讨论（同一时间只讨论一个）；提交人凭固定链接与访问码查看进度与结果；讨论完成后管理员上架，报告才公开。见[议题申请与讨论执行器](docs/discussion-worker.md) |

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
| Node.js 应用 | Compose 容器 `ai-report-site`（只读根文件系统、无 Linux 能力） | 前台阅读、后台管理、发布接口 `/api/v1/*`、议题流程与邮件、执行器内部接口 `/internal/worker/*` |
| SQLite | 宿主机 `data/` 挂载进应用容器 | 报告、版本、待审稿、规则、令牌、会话、审计、议题与议题动态 |
| 讨论执行器 | 宿主机 systemd 服务 `ai-sota-discuss`，调度器用户 `aidg-worker` | 领取已审批议题，按讨论组规约分阶段驱动模型会话，上报进度、额度与终稿；只依赖 Python 3 标准库 |
| 模型会话 | 宿主机，模型用户 `aidg`，每次运行一个独立 cgroup | Claude Code 主持，经 claude-octopus 调用 Codex、Antigravity 完成研讨、复审与终审 |
| 发布命令 | 本机 `cli/publish.sh`（零依赖） | 扫描本地报告目录，上传 Markdown，对比本地与站点版本 |
| 部署 | 本机 `deploy/deploy.sh`，或 GitHub Actions 调用同一脚本 | 构建镜像、传输、启动、备份、回滚；启用时安装执行器与三家 CLI |

| 组件 | 运行位置 | 职责 |
|---|---|---|
| Caddy | Compose 容器 `ai-report-caddy` | 唯一对外入口：自动 HTTPS、压缩、超时；对外请求 `/internal/` 一律返回 404 |
| Node.js 应用 | Compose 容器 `ai-report-site`（只读根文件系统、无 Linux 能力） | 前台阅读、后台管理、发布接口 `/api/v1/*`、议题流程与邮件、执行器内部接口 `/internal/worker/*` |
| SQLite | 宿主机 `data/` 挂载进应用容器 | 报告、版本、待审稿、规则、令牌、会话、审计、议题与议题动态 |
| 讨论执行器 | 宿主机 systemd 服务 `ai-sota-discuss`，调度器用户 `aidg-worker` | 领取已审批议题，按讨论组规约分阶段驱动模型会话，上报进度、额度与终稿；只依赖 Python 3 标准库 |
| 模型会话 | 宿主机，模型用户 `aidg`，每次运行一个独立 cgroup | Claude Code 主持，经 claude-octopus 调用 Codex、Antigravity 完成研讨、复审与终审 |
| 发布命令 | 本机 `cli/publish.sh`（零依赖） | 扫描本地报告目录，上传 Markdown，对比本地与站点版本 |
| 部署 | 本机 `deploy/deploy.sh`，或 GitHub Actions 调用同一脚本 | 构建镜像、传输、启动、备份、回滚；启用时安装执行器与三家 CLI |

设计要点（存储、渲染缓存、站点与执行器分工、定时维护）与发布流程见[架构与流程](docs/architecture.md)。

## 3. 快速开始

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

## 4. 文档导航

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [架构与流程](docs/architecture.md) | 设计要点、三种发布入口与流程、为什么只支持 Markdown、品牌与视觉 | 所有人 |
| [部署与运维](docs/deployment.md) | 前提、首次部署流程、日常运维命令、HTTPS 证书、环境变量、GitHub Actions 部署 | 运维 |
| [议题申请与讨论执行器](docs/discussion-worker.md) | 议题状态流转、站点侧规则、执行器阶段与额度、超时与进度、可调参数、启用与登录、安全边界 | 运维、管理员 |
| [日常使用](docs/usage.md) | 发布命令与选项、后台各页面 | 管理员、作者 |
| [安全与敏感信息](docs/security.md) | 安全设计、敏感信息检测规则、代码仓库去敏与提交前检查 | 所有人 |
| [本地开发](docs/development.md) | 运行与测试、目录结构、已知限制 | 开发者 |
| [更新历史](CHANGELOG.md) | 各版本变更、安全审查与开发中的修正记录 | 所有人 |

## 5. 版本说明

项目与文档使用同一个版本号，当前为 v1.8.1（2026-10-06）：`package.json` 的 `version`（后台“设置”页与 `/api/v1/ping` 显示的版本）、本 README 与 `docs/` 各文档的版本、[CHANGELOG.md](CHANGELOG.md) 的最新条目保持一致，由 `test/version.test.js` 校验。讨论执行器 `discuss/worker.py` 另有自己的 `VERSION`，随心跳上报并显示在后台“议题”页，与项目版本号独立。
