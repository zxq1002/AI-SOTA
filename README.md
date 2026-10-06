# AI 讨论组共识报告站点

| 项目 | 内容 |
|---|---|
| 版本 | v1.7.8 |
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
| 品牌标志 | “三角测定”标志：刻度盘外环、三家模型的彩色席位点、交叠的测距圆与共识点，取自讨论组海报，见 §3.2 |
| 报告类型 | 后台可增删改：默认“讨论组共识”“技术研究”（系统类型，不可删除）与“报告解读”（暂无文章）；可设说明（前台悬浮提示）、图标、排序、是否使用讨论组样式；有报告的类型不能删除 |
| 分类图标 | 列表中每篇报告都显示所属分类的图标：宽屏（≥1240px）悬挂在标题左侧留白、不影响文字对齐，较窄屏幕和手机放在信息行的分类名前；关联分组的附属列表、分组页与报告页分类标记同样使用。内置 12 个描边图标，后台“报告类型”中选择，新类型默认为文档图标 |
| 关联分组 | 同一主题拆分的多篇报告归为一组。首页默认“分组呈现”：每组由主报告代表（可在后台或发布命令中指定，未指定时取组内第一篇），主报告与其他报告完全一致地呈现，同组其他报告以简洁列表依附在其下方；可切换为“平铺呈现”逐篇列出（标注所属分组），选择会被记住。报告页显示组内导航与上一篇、下一篇，另有分组页 `/g/标识`；后台维护分组与顺序，发布命令可用 `--group` 指定 |
| 讨论组介绍 | 分类名旁有悬浮说明（触屏点按 ⓘ）；`/about` 页介绍讨论组成员分工与运行机制，讨论引擎 claude-octopus 链接到其 GitHub 仓库；入口在导航、首页、分类说明、讨论组报告文末与页脚 |
| 标签 | 上传时未带标签则按内容建议（内置领域词表），后台可一键为无标签报告补充 |
| 讨论定稿后发布，后台上架/下架 | 本地命令 `cli/publish.sh` 一步发布；站上议题的讨论终稿由后台一键送审上架；后台可上架、下架、置顶、删除。三种入口见 §3.1 |
| 收录技术研究报告 | 后台拖拽上传或粘贴；`publish.sh pick` 列出配置的本地报告目录中的报告，按编号批量发布 |
| 报告格式 | 只支持 Markdown，理由见 §2 |
| 历史版本归档 | 每次发布新内容自动生成新版本，旧版本归档；归档版本默认读者不可见，后台可逐个公开、对比、恢复、删除 |
| 敏感信息过滤 | 13 条内置标准规则（IP 地址自动遮罩后三段），4 条默认机构名关键词规则，另可自定义关键词或正则、维护白名单；命中须人工确认的内容时拦截发布，转入审核 |
| 数据备份 | 后台设置备份周期、最多保留份数、最长保留天数、备份总量上限；显示现有备份、占用、磁盘可用空间与下次备份时间；可手动备份、下载、删除 |
| 一键部署 | `deploy/deploy.sh`：本机构建 arm64 镜像，经 SSH 传到服务器，首次部署自动初始化；升级前自动备份，健康检查失败时自动回滚；启用讨论执行器时同步安装执行器与三家 CLI。也可在 GitHub Actions 手动触发同样的部署，见 §4.6 |
| 私密报告 | 单篇报告可设为私密：凭口令访问，不出现在列表、搜索与 RSS 中 |
| 议题申请与讨论 | 读者在 `/topics` 提交议题（说明不超过 1000 字符）并留下邮箱；邮件链接或验证码校验后进入审批；管理员通过后排队，由服务器上的讨论执行器按讨论组项目规约逐个讨论（同一时间只讨论一个）；提交人凭固定链接与访问码查看进度与结果；讨论完成后管理员上架，报告才公开。见 §4.7 |

## 2. 为什么只支持 Markdown

报告来源的实际情况：待发布的报告都以 `.md` 为源文件，同名 `.html` 多为由 Markdown 导出的产物；讨论组各轮终稿同样是 Markdown。

选择 Markdown 的理由：

1. **敏感信息检测可靠**：规则直接作用于源文本，命中位置可以精确到行，替换后不会破坏文档结构。HTML 里的文本常被标签切断，也可能藏在属性或脚本中。
2. **版本对比可读**：历史版本做行级 diff，改动一目了然。
3. **主题一致**：导出的 HTML 自带样式，无法随站点亮暗主题切换；Markdown 由站点统一渲染。
4. **安全可控**：服务端渲染后按白名单过滤，上传内容无法注入脚本。直接托管上传的 HTML，就要为任意脚本兜底。
5. **体积小**：同一份报告导出的 HTML 通常是 Markdown 的 2 到 4 倍。

报告中常见的写法都已支持：Mermaid 图表（前端按主题渲染，可放大）、表格（窄屏横向滚动）、代码高亮、脚注、`<br>`、`<b>` 等内联标签，以及手写锚点（如参考文献的 `<a id="ref-1"></a>` 配合正文 `[[1]](#ref-1)`；锚点名须含连字符，旧式 `<a name>` 自动转为 `id`）。未列入白名单的标签（例如正文中的 `<name>` 占位写法）按原样显示为文字，不会被删掉。

## 3. 架构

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

- **应用**：Fastify 5；页面在服务端用模板渲染，前端只有少量原生 JavaScript，不依赖外部 CDN（Mermaid 随镜像分发，只在含图表的页面按需加载）。
- **存储**：单个 SQLite 文件，WAL 模式；报告、版本、规则、审计记录、议题都在其中。备份使用 `VACUUM INTO` 生成一致性快照。
- **列表查询**：首页分组与平铺均在 SQLite 中分页，不截断报告总量；分组模式先在完整筛选结果中选择主报告，再读取当前页及其关联成员。分组信息与可见成员数量批量查询，查询次数不随分组数量增长；同日期报告按 ID 保持稳定顺序，异常页码会归一并限制在有效页数内。
- **渲染缓存**：版本入库时即渲染为 HTML 并缓存；渲染规则升级后，服务启动时会自动重渲染旧版本。
- **站点与执行器的分工**：站点只维护议题状态、邮件通知与展示，不运行模型；执行器运行在宿主机而非应用容器中，应用容器保持只读、无特权。两者只经本机回环端口 `127.0.0.1:3080` 上的内部接口通信（Bearer 令牌认证），执行器主动领取任务、发送心跳（每分钟）与上报结果，站点不主动连接执行器。同一时间只允许一个议题处于讨论中，由领取接口在事务内判断。详见 §4.7。
- **定时维护**：应用启动 1 分钟后开始，每 10 分钟按后台备份策略检查是否需要备份；每 24 小时清理一次过期待审稿、过期会话、超过 24 小时未完成邮箱校验的议题申请与超过保留期的操作记录。

### 3.1 发布流程

报告有三种入口，最终都汇入同一套“敏感信息扫描 → 生成版本 → 上架”流程：

```mermaid
flowchart LR
  A["本机 publish.sh<br/>/api/v1/publish"] --> S{"敏感信息扫描"}
  B["后台上传或粘贴<br/>/admin/upload"] --> D["待审核<br/>逐条处置命中项"]
  C["已完成的议题<br/>后台点“上架（进入审核）”"] --> D
  S -- "有“人工确认”级命中<br/>或指定 --draft" --> D
  S -- "无须人工确认的命中<br/>按默认处置脱敏" --> V["生成新版本<br/>旧版本归档"]
  D -- "管理员逐条处置后提交" --> V
  V -- "上架（命令行默认，<br/>后台勾选“提交后上架”）" --> P["已上架，读者可见"]
  V -- "--no-publish 或未勾选" --> H["未上架"]
```

| 入口 | 鉴权 | 是否必经人工审核 | 默认分类 |
|---|---|---|---|
| 命令行 `publish.sh` | 发布令牌 | 否；有“人工确认”级命中或指定 `--draft` 时才转入待审核 | 本地目录配置的 `category`，其他为“技术研究” |
| 后台上传或粘贴 | 管理员会话 | 是，上传后都先进入审核页 | 审核页中选择 |
| 议题讨论终稿 | 管理员会话 | 是，终稿作为待审稿进入审核页 | “讨论组共识” |

#### 3.1.1 命令行发布

```mermaid
sequenceDiagram
  participant U as 本机 publish.sh
  participant S as 站点
  participant A as 管理员
  U->>S: 上传 Markdown（令牌鉴权）
  S->>S: 识别标题、版本号、日期；按文件名匹配已有报告
  S->>S: 按规则扫描敏感信息
  alt 存在“人工确认”级命中，或指定 --draft
    S-->>U: 202 已转入待审核，返回审核链接
    A->>S: 逐条选择：脱敏、保留或加入白名单
    A->>S: 提交（可选同时上架）
  else 没有须人工确认的命中
    S->>S: 按默认处置脱敏，生成新版本，旧版本归档
    S-->>U: 返回访问地址与脱敏统计
  end
```

同一报告的判定：文件名去掉末尾的版本后缀后相同即视为同一报告，例如 `示例系统-架构决策报告-v1.3.md` 与 `-v1.4.md`、`联合分析报告_v1_6_1.md`。也可以用 `--slug` 指定目标，或用 `--new` 强制新建。内容与当前版本完全相同时不会生成新版本。

#### 3.1.2 议题讨论到上架

```mermaid
sequenceDiagram
  participant R as 提交人
  participant S as 站点
  participant M as 邮件
  participant A as 管理员
  participant W as 讨论执行器
  R->>S: /topics 提交议题（标题、说明、邮箱）
  S->>M: 验证邮件（链接 + 6 位验证码 + 访问码）
  R->>S: 点击链接或输入验证码
  S->>S: 待审批
  A->>S: 后台“议题”页通过或拒绝（拒绝须填原因）
  S->>M: 通过 / 拒绝通知
  loop 每 30 秒
    W->>S: 领取议题（同一时间只讨论一个）
  end
  S->>M: 开始讨论通知
  loop 每个阶段：研讨、初稿、复审、修订……终审
    W->>W: 额度检查脚本 → 模型会话 → 回收进程 → 读取阶段结果
    W->>S: 上报阶段进度与动态；心跳每分钟一次
  end
  W->>S: 终审 passed=true 后上传终稿
  S->>M: 讨论完成通知（结果仅提交人凭访问码可见）
  A->>S: 点“上架（进入审核）”，终稿成为待审稿
  A->>S: 处置敏感信息命中，勾选“提交后上架”
  S->>S: 新建报告并与议题关联
  S->>M: 首次上架通知（附报告链接）
```

议题终稿上架后即为普通报告：之后的新版本、下架、重新上架与其他报告一致；只有首次上架会通知提交人。若议题已关联报告（例如曾下架），再次点“上架”直接把该报告上架，不再生成待审稿。议题各状态的流转见 §4.7。

### 3.2 品牌与视觉

标志与主视觉沿用 AI 讨论组海报的“三角测定”语言：三个独立观测源各自发出测距环，交叠处才是被确认的位置。

| 元素 | 含义 | 用在哪里 |
|---|---|---|
| 刻度盘外环与刻度 | 仪器、可测量的判断 | 标志、首页主图、关于页 |
| 三个彩色席位点 | Claude 赭红、Codex 青绿、Antigravity 钴蓝，各持一票 | 标志、主图；三色只在“代表三家模型”时使用 |
| 交叠的测距圆与共识点 | 独立作答、交叉质询，收敛于共识 | 标志（48px 以上加画准星十字）、主图 |

- 字体：标题用宋体，正文用系统无衬线；版本号、英文标注等拉丁字符用海报同款 Instrument Serif（SIL OFL 1.1，随站点分发，见 `public/fonts/README.md`）。中文不加载网络字体。
- 质感：页面底色带极淡的纸张颗粒；卡片使用分层柔和阴影；首页主图只在加载时展开一次，系统开启“减少动态效果”时不播放。
- 讨论组介绍文字集中在 `src/content/group.js`，成员或规则调整时只需改这一个文件。

## 4. 部署

### 4.1 前提

- 本机：Docker（含 buildx），可免密 SSH 登录服务器。Apple Silicon Mac 构建 arm64 镜像无需模拟。
- 服务器：ARM64 Linux（在 Ubuntu 24.04 上验证过），root 或免密 sudo 用户；没有 Docker 时可由脚本自动安装。
- 域名：DNS A/AAAA 记录已指向服务器，安全组放行 80、443（TCP）与 443（UDP，HTTP/3，可选）。

### 4.2 首次部署

```bash
cp deploy/deploy.env.example deploy/deploy.env
vi deploy/deploy.env          # 填写 DEPLOY_HOST、DOMAIN 等
./deploy/deploy.sh
```

脚本每次部署（含首次）依次执行：

```mermaid
flowchart TB
  A["检查本机环境与服务器架构、Docker<br/>INSTALL_DOCKER=true 时自动安装"] --> B["运行本地测试<br/>--skip-tests 跳过"]
  B --> C["构建 linux/arm64 镜像"]
  C --> D["经 SSH 传输镜像<br/>不需要镜像仓库"]
  D --> E["准备部署目录：上传 docker-compose.yml、<br/>按 DOMAIN 生成 Caddyfile；首次生成 .env<br/>（随机管理员密码、会话密钥、发布令牌）"]
  E --> F["升级前备份数据库<br/>（已有运行中的应用时）"]
  F --> G["启动服务，等待健康检查"]
  G -- "通过" --> H["记录版本，Caddy 重新加载配置"]
  G -- "未通过" --> RB["自动回滚到上一版本并中止"]
  H --> I["清理旧镜像，外部访问检查"]
  I --> J{"DISCUSS_ENABLED=true？"}
  J -- "是" --> K["部署讨论执行器：同步讨论组项目、<br/>安装或升级三家 CLI 与插件、安装 systemd 服务"]
  J -- "否" --> L["输出访问地址；首次部署输出凭据"]
  K --> L
```

Caddyfile 以单文件挂载，内容变化不会触发容器重建，因此每次健康检查通过后都会让运行中的 Caddy 重新加载配置；配置有误时脚本输出错误并中止，Caddy 保持旧配置继续服务。执行器部署失败只告警，不影响已上线的站点。

**首次部署的管理员密码和发布令牌只显示一次**，请立即保存，然后在本机配置发布命令：

```bash
./cli/publish.sh login https://你的域名 rs_xxxxxxxx
```

暂时没有域名时，可设置 `DOMAIN=:80`，以 HTTP 方式运行（Cookie 不再强制 HTTPS，仅建议内网或临时使用）。

### 4.3 日常运维

| 命令 | 作用 |
|---|---|
| `./deploy/deploy.sh` | 升级：先备份数据库，再切换到新镜像；新版本健康检查失败时自动回滚 |
| `./deploy/deploy.sh rollback` | 回滚到上一个版本（回滚前自动备份） |
| `./deploy/deploy.sh backup` | 在服务器立即备份，并下载到本机 `backups/` |
| `./deploy/deploy.sh status` / `logs` | 查看容器状态、最近部署版本、证书有效期、日志 |
| `./deploy/deploy.sh cert` | 检查证书剩余天数与签发者，并列出 Caddy 最近 7 天的证书申请、续期与错误记录 |
| `./deploy/deploy.sh reset-password` | 忘记后台密码时重置，所有会话随之失效；同时显示当前管理员用户名 |
| `./deploy/deploy.sh worker` | 查看讨论组执行器的服务状态与最近 60 行日志 |
| `docker compose exec app node src/tasks.js disable-2fa` | 在服务器部署目录执行：验证器丢失时停用两步验证（所有会话随之失效） |
| `docker compose exec app node src/tasks.js revoke-sessions` / `rerender` | 在服务器部署目录执行：让所有后台会话失效；按当前渲染规则重渲染全部版本 |

`deploy.sh` 选项：`--config <文件>`（默认 `deploy/deploy.env`）、`--skip-tests`、`--skip-agents`（跳过三家 CLI 与插件的安装升级检查）、`--restart-worker`（执行器讨论中也立即重启，当前阶段从头重做）、`--discuss-repo <目录>`（优先于 `DISCUSS_REPO_DIR`）、`--yes`（不询问确认）。

服务器目录（默认 `/opt/ai-report-site`）：

```
docker-compose.yml   由脚本上传
Caddyfile            由脚本按 DOMAIN 生成
.env                 首次部署生成（权限 600），之后脚本不再覆盖
releases             已部署的镜像版本记录，用于回滚
data/site.db         数据库
data/backups/        备份：按后台“设置 > 数据备份”的策略自动执行（默认每天一次，保留 14 份、30 天、总量 1 GB 以内），升级前另备份一次
```

启用讨论执行器（`DISCUSS_ENABLED=true`）后，服务器上另有：

```
/opt/ai-sota-discuss/                 执行器 worker.py、限定启动器、hook 自检脚本
/etc/systemd/system/ai-sota-discuss.service   systemd 服务（Delegate=yes）
/etc/ai-sota-discuss.env              内部接口令牌等（root 所有，权限 600，由 systemd 注入调度器）
/etc/ai-sota-discuss-agent.env        模型会话的代理等环境变量（首次生成空文件，之后保留修改）
/etc/sudoers.d/ai-sota-discuss        只允许调度器经启动器切换到模型用户
DISCUSS_DIR/                          讨论组项目（规约、脚本）；debates/ 下为各议题讨论产物，部署时保留
~aidg-worker/.ai-sota-worker/         调度器私有状态：会话日志、失效阶段记录
~aidg/                                模型用户家目录：三家 CLI 的登录资料
```

修改站点名称等配置：编辑服务器上的 `.env`，然后在部署目录执行 `docker compose up -d`。

### 4.4 HTTPS 证书与自动续期

证书由 Caddy 自动申请和续期，不需要 cron 或手工操作：

- **续期时机**：Caddy 每 10 分钟检查一次已管理的证书，剩余寿命不足约 1/3 时开始续期（90 天证书约在到期前 30 天）；CA 支持 ARI（RFC 9773）时按 CA 给出的续期窗口执行。续期失败会自动重试。（来源：Caddy 文档 `caddyfile/options.md` 的 `renew_interval`、`renewal_window_ratio`）
- **签发机构**：默认使用 Let's Encrypt 与 ZeroSSL 生产环境（来源：同上，`acme_ca`），一家失败时换另一家。
- **验证方式**：HTTP-01（需要公网可访问 80 端口）与 TLS-ALPN-01（需要 443 端口），默认同时启用（来源：Caddy 文档 `automatic-https.md`）。
- **证书存放**：Docker 命名卷 `caddy_data`，容器重建、升级、回滚都不会丢失。

续期要持续成功，需要保持以下条件：

| 条件 | 说明 |
|---|---|
| 域名解析 | A/AAAA 记录一直指向服务器；更换服务器 IP 后先改 DNS。AAAA 记录若指向不可达的 IPv6 地址，会导致验证失败，没有 IPv6 就不要配置 AAAA |
| 端口 | 安全组、防火墙长期放行 80 与 443（TCP）；不要为了“只走 HTTPS”关闭 80 |
| 证书卷 | 不要执行 `docker compose down -v` 或 `docker volume rm`，否则证书与 ACME 账号会被删除，重新申请可能触发 Let's Encrypt 的频率限制 |
| 中国大陆服务器 | 域名需完成 ICP 备案，否则 80/443 访问会被拦截，证书无法签发或续期 |

**域名经 Cloudflare 代理（橙云）时**，在 `deploy.env` 设置 `CLOUDFLARE_PROXY=true`：

- 证书分两层，都自动续期：访客看到的是 Cloudflare 边缘证书，由 Cloudflare 管理；Cloudflare 到源站之间用 Caddy 申请的证书，经 HTTP-01 验证续期（验证请求经 Cloudflare 回源到 80 端口，TLS-ALPN-01 在代理下不可用）。
- Cloudflare 侧设置：SSL/TLS 加密模式选 **Full (strict)**（Flexible 会与源站的 HTTPS 跳转形成循环），**关闭 Always Use HTTPS**（否则验证请求会被跳转到 HTTPS，源站首次签发前没有证书，申请失败）。HTTP 到 HTTPS 的跳转由 Caddy 完成。
- 真实客户端 IP：部署时从 `https://www.cloudflare.com/ips-v4`、`ips-v6` 获取回源 IP 段（失败时用脚本内置列表），Caddy 只对来自这些网段的请求读取 `CF-Connecting-IP`，并把转给应用的 `X-Forwarded-For` 替换为该 IP。不使用 `X-Forwarded-For` 取 IP，是因为 Cloudflare 会保留客户端自带的该头，可被伪造（Caddy 文档 `reverse_proxy` 章节有同样提示）。绕过 Cloudflare 直连源站的请求，伪造的头一律无效，按连接地址计。限流、后台来源白名单、审计记录因此都基于访客真实 IP。
- Cloudflare 回源 IP 段偶有变化，重新部署即可更新。

`ACME_EMAIL` 可选，用于 ACME 账号联系与账号找回；Let's Encrypt 已于 2025 年停止发送到期提醒邮件（来源：Let's Encrypt 官方博客公告），所以建议定期执行 `./deploy/deploy.sh status` 或 `cert` 查看剩余天数，剩余不足 14 天时脚本会告警（正常情况下不会出现）。

### 4.5 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SITE_TITLE` / `SITE_TAGLINE` | AI 讨论组共识报告 / 一句简介 | 站点名称（浏览器标题、RSS）与简介 |
| `BRAND_NAME` / `BRAND_SUB` | 共识报告 / AI Discussion Group | 标志旁的中文字标与英文副标；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `SITE_HEADLINE` | 三家模型独立入席，给出一个可核查的结论 | 首页大标题，`\|` 处强制换行（不显示），中文逗号、分号、冒号处允许分行；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `PUBLIC_URL` | 空 | 显式配置的 HTTP/HTTPS 站点源地址，不含路径、凭据、查询或片段；议题发信必须配置。缺失或无效时，浏览器同源校验回落到访问主机，不影响后台登录、私密报告解锁及已有议题的校验和访问码操作；邮件仍停止发送。RSS 与命令行回显未配置时按请求推断 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | admin / 空 | 管理员用户名与初始密码。用户名可在 `deploy/deploy.env` 中设置 `ADMIN_USER`，每次部署同步到服务器，修改后重新部署即生效（密码不变）；密码在后台“设置”中修改后以数据库中的值为准 |
| `SESSION_SECRET` | 启动时随机 | 会话签名密钥；未设置则重启后需重新登录 |
| `PUBLISH_TOKEN` | 空 | 引导发布令牌；后台“发布令牌”页可另建、吊销 |
| `SECURE_COOKIES` | 生产环境为 true | HTTPS 部署时 Cookie 带 Secure 标记 |
| `MAX_UPLOAD_MB` | 15 | 单文件上传上限 |
| `DRAFT_TTL_DAYS` | 14 | 待审稿自动清理期限 |
| `ADMIN_ALLOWED_IPS` | 空（不限制） | 后台与发布接口的来源白名单，IP 或网段，逗号分隔；也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `SESSION_IDLE_HOURS` / `SESSION_MAX_DAYS` | 12 / 7 | 后台会话空闲超时与最长有效期 |
| `TRUST_PROXY` | `loopback,uniquelocal` | 可信反向代理的地址或网段（逗号分隔，支持 `loopback`、`uniquelocal` 等名称）：只采信来自这些地址的 `X-Forwarded-*`。应用端口只在容器网络内可达，默认值即信任 Caddy。Fastify 5.12 起纯跳数不再信任任何代理，填 `true` 或数字时按默认网段处理；填 `false` 则不信任任何代理 |
| `CF_WEB_ANALYTICS` | false | 放行 Cloudflare Web Analytics 自动注入的统计脚本（`static.cloudflareinsights.com`），用于观察各地区访问性能；统计数据回传本站 `/cdn-cgi/rum`。需域名经 Cloudflare 代理并在其控制台开启 Web Analytics。也可在 `deploy/deploy.env` 中设置，部署时同步 |
| `PUBLIC_RATE_PER_MIN` / `SEARCH_RATE_PER_MIN` | 240 / 30 | 公开页面与搜索每来源每分钟请求上限 |
| `AUDIT_RETENTION_DAYS` | 365 | 操作记录保留天数 |
| `REQUEST_TIMEOUT_MS` | 120000 | 单个请求的超时时间 |
| `DATA_DIR` / `PORT` | `/data` / 3000 | 容器内数据目录与端口，一般无需修改 |
| `LOCAL_CONFIG` | `DATA_DIR/site.local.json` | 本地敏感词配置文件路径（见 §10） |
| `LOG_LEVEL` | info | 应用日志级别 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | 空 / 465 / 465 端口为 true | 议题申请的发信服务；未设置 `SMTP_HOST` 或有效的 `PUBLIC_URL` 时议题申请入口关闭。465 端口默认隐式 TLS，其他端口默认 STARTTLS。在 `deploy/deploy.env` 中设置，部署时同步 |
| `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` | 空 | 发信账号、密码与发件人（`名称 <地址>`，留空用 `SMTP_USER`）；密码同步到服务器时以单引号包裹，按字面读取 |
| `DISCUSS_WORKER_TOKEN` | 空 | 讨论执行器调用内部接口 `/internal/worker/*` 的令牌；`DISCUSS_ENABLED=true` 时由部署脚本在服务器上生成，不经过本机。未设置时内部接口不存在 |

### 4.6 通过 GitHub Actions 部署

除了在本机执行 `./deploy/deploy.sh`，也可以在 GitHub 上手动触发工作流 `.github/workflows/deploy.yml` 完成同样的部署：Actions 页选择 **deploy** → **Run workflow**，或在本机执行 `gh workflow run deploy`。

- **执行过程**：在 GitHub 托管的 ARM64 运行器（`ubuntu-24.04-arm`）上安装依赖，由 Secrets 生成 `deploy/deploy.env` 与 `deploy/site.local.json`，再调用 `./deploy/deploy.sh --yes`。测试、升级前备份、健康检查与失败自动回滚都与本机部署相同；镜像在 ARM64 上原生构建，无需模拟。
- **只能手动触发**：合并到 main 不会自动上线。同一时间只运行一个部署，后触发的排队等待。
- **仓库 Secrets**（Settings → Secrets and variables → Actions）：

| Secret | 内容 |
|---|---|
| `DEPLOY_ENV` | `deploy/deploy.env` 的完整内容 |
| `DEPLOY_SSH_KEY` | 专用部署私钥。服务器 `authorized_keys` 中对应公钥带 `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty` 限制，注释为 `ai-sota-github-actions-deploy` |
| `DEPLOY_KNOWN_HOSTS` | 服务器主机指纹（`ssh-keygen -F <主机>` 的输出）；工作流开启严格指纹校验，指纹不符即中止 |
| `SITE_LOCAL_JSON` | 可选，`deploy/site.local.json` 的内容；不设置则沿用服务器上已有的文件 |
| `DISCUSS_REPO_KEY` | 可选，讨论组项目仓库的只读部署私钥（该仓库 Settings → Deploy keys 添加对应公钥）；与 `DISCUSS_REPO`（讨论组项目仓库，`所有者/仓库名`）同时设置后，工作流检出讨论组项目并同步规约到服务器，不设置则沿用服务器上的现有副本 |

- **运行参数**：`skip_tests` 跳过测试；`skip_agents` 跳过讨论组 CLI 的安装与升级检查；`restart_worker` 在执行器讨论中也立即重启它。例如 `gh workflow run deploy -f skip_agents=true`。
- **配置变更**：修改本机 `deploy/deploy.env` 或 `site.local.json` 后，需同步更新对应 Secret，例如 `gh secret set DEPLOY_ENV < deploy/deploy.env`。
- **撤销**：删除服务器 `~/.ssh/authorized_keys` 中注释为 `ai-sota-github-actions-deploy` 的一行，并删除仓库中的 `DEPLOY_SSH_KEY`，即可停用该通道，不影响本机部署。
- **注意**：部署账号具备免密 sudo，持有部署私钥即可控制服务器；仓库写权限等同于部署权限，请只授予可信成员。运行器出口 IP 不固定，SSH 端口需对外开放。

### 4.7 议题申请与讨论执行器

```mermaid
flowchart LR
  A[读者提交议题<br/>标题 + 说明≤1000 字符 + 邮箱] --> B[待邮箱校验]
  B -->|邮件链接或 6 位验证码| C[待审批]
  C -->|管理员拒绝<br/>邮件告知原因| R[未通过]
  C -->|管理员通过| Q[待讨论队列]
  Q -->|执行器领取<br/>同一时间只讨论一个| D[讨论中]
  D -->|阶段连续失败| F[讨论中断]
  F -->|管理员重新排队<br/>从中断阶段续做| Q
  D --> E[已完成<br/>仅提交人可见结果]
  E -->|管理员上架<br/>终稿进入待审核，按脱敏规则提交| P[已上架<br/>报告公开]
```

**站点侧**

- 前台 `/topics` 列出通过审批之后的议题：标题、状态、排队位置、脱敏邮箱（如 `zh***@g***.com`）与时间；待审批的只显示数量，未通过、已取消与未校验的不公开。导航、首页与页脚均有入口。
- 提交后页面显示固定链接与 8 位访问码（验证邮件中也有一份）。凭访问码可查看议题说明、讨论进度、动态与讨论结果；未凭访问码只能看到概要。访问码错误按来源与议题双重限流；已校验议题不能再次通过验证码接口获取授权。遗忘时可申请把新访问码发到提交邮箱；发送成功后才切换凭据并撤销旧授权，发送失败保留原访问码与授权；同一议题的找回邮件串行发送。
- 防滥用：同一来源每小时最多提交 5 次；同一邮箱最多 3 个议题处于待校验或待审批；验证码 30 分钟有效、最多试错 5 次；来源限流只计验证码不匹配，已校验、过期和次数耗尽不计认证失败。验证邮件首次发送与成功重发合计最多 5 次；所有重发尝试（含 SMTP 失败）间隔至少 60 秒，每议题每小时最多 5 次、每来源每小时最多 20 次尝试，同一议题不并发发送。发送失败保留原验证码、验证链接和访问码及原有效期，不消耗成功发送额度；发送成功后才比较旧凭据和议题状态并切换，防止覆盖发送期间已完成的校验或删除。隐藏的蜜罐字段过滤机器人；未完成校验的申请 24 小时后自动删除。
- 后台“议题”页：按状态筛选，显示执行器在线状态、Claude 额度与三家 CLI 版本；详情页可通过、拒绝（须填写原因，邮件告知）、取消、重新排队、删除，查看讨论目录、阶段进度、全部动态（含仅后台可见的错误与邮件失败记录）与终稿。
- 上架：讨论完成后点“上架（进入审核）”，终稿进入既有的待审核流程（敏感信息检查、分类默认“讨论组共识”），勾选“提交后上架”即公开，并与议题关联；首次上架时邮件通知提交人。之后报告的版本、下架等与其他报告一致。
- 邮件：校验、通过、开始讨论、讨论完成、报告上架、拒绝、新访问码。所有议题邮件链接只使用显式配置的有效 `PUBLIC_URL`，不信任请求 Host、转发主机或历史 `public_base_url`。`public_base_url` 仅保留为历史地址记录，不作为链接来源。未配置或配置无效时，提交、重发和找回接口返回 503，发送前不写入申请或变更凭据；后台审批与讨论状态处理继续，通知停止发送并把配置原因记入后台。首次校验邮件发送失败时提示重试并删除该申请；其他通知发送失败只记入后台动态，不影响流程；若议题已被删除则只记录日志，失败记录自身的异常也被捕获。

**执行器（`discuss/worker.py`）**

- 在部署服务器上以调度器用户（默认 `aidg-worker`）运行 systemd 服务 `ai-sota-discuss`；模型会话、CLI 检查与额度脚本以另一 UID 的模型用户（默认 `aidg`）运行，两者均不得属于 sudo、docker 等特权组。调度器只获准通过 root 所有的启动器切换到模型用户，启动器为会话设置 no-new-privileges。执行器只依赖 Python 3 标准库；经本机回环端口 `127.0.0.1:3080` 调用站点内部接口（令牌认证，Caddy 对外屏蔽 `/internal/`）。
- 讨论目录为讨论组项目下的 `debates/NNN-sota-<议题标识>/`，议题原文以“不可信数据”标记写入 `input/topic.md`。按规约分阶段推进：第 1 轮研讨 → 执笔初稿 → 第 2 轮复审 → 修订 → 第 3 轮复审 → 修订 →（第 3 轮后仍有阻塞项才进行）第 4 轮复审 → 修订 → Codex 终审与定稿。每个阶段是一次独立的 `claude -p` 会话，结果写入 `sota/stages/<阶段>.json`；会话日志写在调度器私有的状态目录 `~aidg-worker/.ai-sota-worker/logs/<讨论目录名>/`，不放在模型可写的讨论目录中。
- **额度**：额度判断由讨论组自己负责（其 `CLAUDE.md` 与 `scripts/quota-preflight.sh`，阈值也以脚本为准）。执行器在每个阶段开始前运行该脚本（完整检查：实时探测 Claude 与 Antigravity，各消耗极少量额度；不加 `--no-probe`，因为它会同时跳过 Claude 探测），结果存入讨论目录的 `sota/preflight.txt`，并按结论处理站点状态：退出码 0 直接开始；1（有风险）继续讨论，并在议题动态中记录风险明细（仅后台可见）；2（不建议开始，含 Claude 服务端已限流）把阶段标为“等待额度”，前台与后台显示不可用的模型、明细与脚本给出的恢复时间，每 30 分钟复查一次，恢复后自动继续。后台“议题”页显示最近一次检查的结论与各家明细。阶段执行中若因额度耗尽中断，稍后重新检查额度，恢复后从该阶段已有产物续做，不计入失败次数。
- **失败与恢复**：同一阶段非额度原因连续 2 次未完成，议题标记为“讨论中断”；管理员重新排队后从中断阶段继续，已完成的阶段不重做。管理员取消后，执行器在下一次心跳（1 分钟内）终止当前会话；取消后删除议题，内部接口返回 404 同样终止，临时网络故障则保留任务。每次模型侧运行（阶段会话、额度检查、CLI 版本与登录检查）都放在调度器创建的独立子 cgroup 中（systemd `Delegate=yes`），运行结束后无论成败都用 `cgroup.kill` 整组回收，用 `setsid`、`nohup` 或双重 fork 脱离会话的后台进程同样被清理，阶段产物只在回收之后读取。若 cgroup 未能确认清空（强杀超时或清理出错），本次产物不被采用，议题标记中断，执行器暂停领取新议题，每次领取前重试回收，全部回收后自动恢复；每次启动模型前，执行器先在调度器私有状态目录中把该阶段及其后各阶段记为失效（写入失败则不启动），回收确认并采用结果后才清除本阶段，终审的标记保留到终稿上传成功；因此即使清理失败后执行器重启，重新排队后这些阶段也必须重跑（含终审），不凭讨论目录里残留的完成结果跳过。任何阶段结果在仍有未回收模型进程时都不被采用。阶段超时或取消时先由限定启动器以模型 UID 向组内进程发 SIGTERM，30 秒后仍未退出则整组强杀。启动器核对自己确实位于分配的 cgroup 中，否则拒绝运行。执行器重启后继续处理“讨论中”的议题，讨论目录同时校验数据库 ID 与 publicId，避免删除后 ID 复用误接旧产物。终审结果必须明确 `passed=true` 才标记完成；未通过或缺少该字段则中断，不能进入终稿上架流程。
- **更新**：部署时执行器文件有变化，若它空闲则立即重启；若正在讨论则不打断，由它空闲时自行退出、systemd 重新拉起加载新版本（`--restart-worker` 可强制立即重启，当前阶段从头重做）。首次升级为两个 UID 的部署必须立即重启服务以启用隔离，已有 CLI 登录保留在原模型用户下。执行器需要 cgroup v2 统一层级与内核 5.14 以上（`cgroup.kill`），安装脚本与执行器启动时都会检查。
- **命令与阶段超时**：普通 Bash 命令默认 2 分钟；hook 为简单命令中明确执行 `scripts/orchestrate.sh council` 的调用补默认 2 小时，其他疑似调用 `orchestrate.sh`、`run-round.sh`、`codex` 或 `agy` 的命令未设置超时时，hook 拒绝并提示补充毫秒超时，上限 2 小时。此处采用宽匹配，包含相关名称的普通文本也可能要求补充超时；显式设置的有效超时保持不变。通过 Claude Code 的 `PreToolUse` hook 关闭 Bash 的默认标准输入（显式文件输入、管道与 heredoc 仍有效），限制超时并拒绝 Bash 工具的后台选项；阶段设置 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，关闭自动转后台，使命令超时后终止。Octopus 11.10.0 的研讨成员派发使用 shell 子进程和完成文件，不依赖 Claude 后台工具；提示词禁止无输入来源的 `cat`/`read` 等命令。该约束用于避免非交互流程挂起，不是安全沙箱。初稿默认 60 分钟，修订默认 90 分钟，研讨和复审 180 分钟，终审 120 分钟；可通过 systemd 环境变量 `DRAFT_STAGE_TIMEOUT_MIN`、`REVISION_STAGE_TIMEOUT_MIN`、`COUNCIL_STAGE_TIMEOUT_MIN`、`FINAL_STAGE_TIMEOUT_MIN` 调整，原有 `STAGE_TIMEOUT_MIN` 仍可统一覆盖所有阶段。超时尝试不采用其完成标记，清理模型进程后按失败重试，从保留的报告产物续做。
- **阶段内进度**：通过 `stream-json` 实时读取模型事件，每分钟刷新进度快照。前台显示本次执行时长、最近模型活动和快照更新时间；后台心跳另显示工具类型及工具执行时长。命令、参数、模型正文和本机路径只保留在调度器私有日志，不作为活动信息送到站点。活动沉默不会触发自动终止；worker 在线不等于模型有进展。页面刷新后可查看最新快照。逐字 `stream_event` 只更新时间，不落盘；完整事件按 JSONL 保存（单条解析上限 4 MiB，超限事件丢弃）。每个 stderr/JSONL 文件默认上限 8 MiB，达到上限后停止写入该文件，事件解析与活动刷新继续。日志默认保留 30 天、总容量上限 512 MiB，启动下一次会话前先按期限和容量淘汰最旧日志并为新日志预留空间；可通过 `WORKER_LOG_FILE_MB`、`WORKER_LOG_RETENTION_DAYS`、`WORKER_LOG_TOTAL_MB` 配置。确认主进程退出后最多排空输出 3 秒，随后回收残留进程，生产环境仍须确认 cgroup 清空才采用产物。后台工具耗时为心跳快照，最多滞后一个心跳周期。Claude Code 的流式输出、hook 和 Bash 超时变量分别见[官方说明](https://code.claude.com/docs/en/headless#stream-responses)、[hook 文档](https://code.claude.com/docs/en/hooks#pretooluse)和[环境变量文档](https://code.claude.com/docs/en/env-vars)；自动后台任务规则见[工具参考](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background)。升级 CLI 后可用已登录模型账号运行 `python3 scripts/check-claude-hook.py` 做一次真实兼容性自检（消耗一次短 Haiku 会话额度），验证 `updatedInput` 无需 `allow` 即被采用与显式 EOF 命令完成；部署将自检脚本安装到 `/opt/ai-sota-discuss/check-claude-hook.py`，完成时提示用模型账号在登录后执行；此检查不自动消耗部署额度。
- **模型侧环境变量**：启动器经 sudo 切换用户，sudo 会重置环境，服务级的代理等变量不会传给模型会话。需要的变量写在 root 所有、模型用户可读的 `/etc/ai-sota-discuss-agent.env`（每行 `KEY=VALUE`，首次部署生成带注释的空文件，之后保留修改），启动器逐行读取而不执行，并忽略 `DISCUSS_WORKER_TOKEN` 等站点凭据与 `PATH`、`HOME`。

**执行器可调参数**（systemd 服务环境变量；`/etc/ai-sota-discuss.env` 与服务文件每次部署都会重新生成，覆盖值请写入 `systemctl edit ai-sota-discuss` 生成的 drop-in）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `STAGE_MAX_ATTEMPTS` | 2 | 同一阶段非额度原因的最大尝试次数，用尽后议题标记为“讨论中断” |
| `PREFLIGHT_RECHECK_MIN` | 30 | “等待额度”或额度耗尽后重新检查的间隔（分钟） |
| `WORKER_HEARTBEAT_SEC` / `WORKER_ACTIVITY_REPORT_SEC` | 60 / 60 | 心跳与阶段内进度快照的上报间隔（秒） |
| `CLAUDE_HOST_MODEL` | 空 | 主持会话使用的模型，传给 `claude --model`；空则用 CLI 默认 |
| `CLAUDE_BIN` | claude | Claude Code 命令 |
| `*_STAGE_TIMEOUT_MIN`、`STAGE_TIMEOUT_MIN` | 见上文 | 各类阶段的时间预算 |
| `WORKER_LOG_FILE_MB` / `WORKER_LOG_RETENTION_DAYS` / `WORKER_LOG_TOTAL_MB` | 8 / 30 / 512 | 私有会话日志的单文件上限、保留天数与总容量 |

`SOTA_API`、`DISCUSS_WORKER_TOKEN`、`DISCUSS_HOME`、`DISCUSS_AGENT_USER`、`WORKER_REQUIRE_UID_ISOLATION` 由部署脚本写入 `/etc/ai-sota-discuss.env`，不要手工修改。

**部署配置**（`deploy/deploy.env`）

| 配置 | 默认值 | 说明 |
|---|---|---|
| `SMTP_*`、`MAIL_FROM` | 空 | 发信服务，见 §4.5；不配置则议题申请入口关闭 |
| `DISCUSS_ENABLED` | false | true 时部署执行器（需要 root 或免密 sudo） |
| `DISCUSS_DIR` / `DISCUSS_USER` | 无（启用时必填）/ `aidg` | 服务器上的讨论组项目目录（建议放在 `/data` 下）与模型用户（CLI 登录仍在此账号）。项目目录的路径中不能有符号链接，各级父目录不能被模型用户修改（例如不能放在模型用户家目录下），安装脚本与执行器启动时都会检查 |
| `DISCUSS_WORKER_USER` | `aidg-worker` | 持有站点令牌的调度器账号，必须与模型账号使用不同 UID |
| `PUBLIC_URL` | HTTPS 时按域名生成 | HTTP 模式启用 SMTP 时必须提供真实对外源地址，或把 `DOMAIN` 写成 `http://站点域名`；`CHECK_URL` 只用于连通性检查，不作为邮件链接地址。部署时回显最终采用的邮件链接地址。部署在连接服务器前调用应用同一解析器，拒绝非法 IPv4/IPv6 字面量及越界端口，并规范化源地址；无本机 Node 时使用 Docker 的 `node:26.10.0-alpine` 校验镜像（首次可能拉取镜像），校验容器不联网且只读挂载必要文件。均未填写时部署脚本拒绝启用发信；直接运行站点则关闭议题发信接口，明确提示配置。启动日志区分“未配置”与“已设置但无效” |
| `DISCUSS_REPO_DIR` | 无 | 本机讨论组项目目录（相对路径按本项目根目录解析）；部署时上传其中已提交的规约、配置与脚本（不含 `debates/`、`poster/`），服务器上已有的讨论产物保留 |
| `DISCUSS_AGENTS_UPDATE` | true | 部署时检查并安装或升级 Claude Code、Codex、Antigravity 与 claude-octopus 插件；`--skip-agents` 可临时跳过 |

CLI 的安装与升级使用各自官方的安装脚本：Claude Code `https://claude.ai/install.sh`（升级用 `claude update`）、Codex `https://chatgpt.com/codex/install.sh`（同一脚本升级）、Antigravity `https://antigravity.google/cli/install.sh`（升级用 `agy update`）；插件来自 `https://github.com/nyldn/plugins.git` 的 `octo@nyldn-plugins`，规约要求 ≥ 11.9.2。

**首次启用后需要人工登录一次**（部署输出会列出尚未登录的 CLI；Claude Code 未登录时执行器不会领取议题）：

```bash
ssh <服务器>
sudo -iu aidg
claude                      # 按提示 /login；服务器无浏览器时复制链接到本机浏览器授权，再粘贴授权码
codex login --device-auth   # 设备码登录
agy                         # 按提示登录 Google 账号
```

**安全边界**：议题文本来自站外，模型会话以跳过权限确认的方式运行 Claude Code。人工审批与不可信数据提示仍是必要环节；模型用户与持有令牌的调度器使用不同 UID，模型不能读取调度器的 `/proc/<pid>/environ` 或私有家目录；启动器过滤站点凭据并设置 no-new-privileges。执行器启动时从 `/` 逐级以 `O_NOFOLLOW` 打开项目目录并固定其描述符，之后读写讨论目录都以该描述符为起点、逐级以 `O_NOFOLLOW` 打开每一级目录，只接受链接数为 1 的普通文件并经由文件描述符读写，模型放置的符号链接、FIFO 或硬链接不能让调度器替它读取或覆写其他文件；模型残留进程在每次运行后整组回收，不能跨阶段或跨议题常驻。部署时对讨论目录的权限修正以模型用户身份执行且只处理其自有文件。令牌在站点 `.env` 与 root 所有、权限 600 的 `/etc/ai-sota-discuss.env` 中保存，由 systemd 注入调度器。模型用户能访问自己的 CLI 登录资料与讨论产物；多个议题的产物共享同一模型 UID，未提供逐议题文件隔离。审批时请留意议题中是否夹带指令性内容。

## 5. 日常使用

### 5.1 发布命令

```bash
./cli/publish.sh <文件.md> [更多文件]     # 发布；同名报告自动成为新版本
./cli/publish.sh scan <文件.md>          # 只检查敏感信息，不发布
./cli/publish.sh status                  # 对比本地报告与站点：未发布 / 有更新 / 已同步
./cli/publish.sh pick                    # 列出本地报告，按编号选择发布（输入 a 发布全部未发布与有更新的）
./cli/publish.sh unpublish <链接标识>     # 下架；republish 重新上架
```

常用选项：`--group-primary`（设为所属分组的主报告）、`--category <类型标识>`（`discussion` 讨论组共识、`research` 技术研究、`interpretation` 报告解读，或后台新增的类型）、`--group <分组名称或标识>`（加入关联分组，不存在则新建，配合 `--group-order 序号`）、`--tags a,b`、`--note 版本备注`、`--draft`（只进待审核）、`--no-publish`（生成版本但不上架）、`--private`、`--slug`、`--new`。

- 分类：未指定时按文件所在的本地报告目录（配置文件 `sources` 中每个目录的 `category`）决定，其他默认为“技术研究”；已有报告沿用原分类。
- 标签：不指定时，新报告按标题与正文在领域词表（可观测性、GitOps、Kubernetes、模型网关、限流、故障分析等，另可在本地配置中补充内部词条）中的命中情况建议最多 4 个；已有报告沿用原标签。
- `status` 与 `pick` 扫描个人配置文件 `~/.config/ai-report-site/config.json` 中 `sources` 列出的目录（代码中不写任何本机路径），同一报告只取版本号最高的文件，并跳过审阅意见、prompt、synthesis 等过程文件。格式：`"sources": [{ "path": "~/报告目录", "depth": 1, "category": "research" }]`。
- 退出码：0 成功，1 失败，3 有文件转入待审核。

**接入讨论组流程的建议**：council 终稿通过、Codex 完成差异复核后，在讨论组工作区执行 `publish.sh <议题目录>/报告-vX.Y.md --note "第 N 轮复审定稿"`。如需固化为规范，可在讨论组项目的规范文档中补充这一步。

### 5.2 后台

地址为 `/admin`。

- **报告**：按状态筛选，快速上架或下架；存在无标签报告时，可一键按内容补充标签；进入详情页可改标题、摘要、分类、标签、链接标识、可见范围与访问口令，也可以置顶。
- **版本**：列出全部版本（站内序号 r1、r2…，以及文档自述的版本号），可以设为读者可见、查看、与上一版或任意两版对比、恢复（以旧内容生成新版本，历史保持线性）、删除（当前版本不可删）。
- **上传 / 待审核**：上传的文件都会先进入审核页，逐条处置命中项，可在线编辑原文后重新检查，也可预览渲染效果。
- **脱敏规则**：调整内置规则的处置方式或停用；增删自定义关键词和正则；维护白名单；粘贴文本测试规则效果。
- **关联分组**：新建分组（名称、链接标识、说明），添加或移出报告、调整组内顺序、指定主报告；报告详情页也可直接选择所属分组并设为主报告。主报告移出分组后自动恢复为默认（组内第一篇）。
- **报告类型**：修改名称、说明、样式、排序；新增类型；删除没有报告的非系统类型。
- **议题**：按状态筛选议题，查看执行器在线状态、最近一次额度检查结论与三家 CLI 版本；详情页可通过、拒绝（须填原因）、取消、重新排队、删除，查看阶段进度、全部动态（含仅后台可见的错误）与终稿；讨论完成后点“上架（进入审核）”，见 §3.1.2 与 §4.7。
- **全量复查**：新增规则后，用当前规则扫描所有报告的当前版本，一键补充脱敏并生成新版本。
- **发布令牌 / 操作记录 / 设置**：令牌管理，最近 300 条操作审计；修改密码、备份策略与备份文件管理、让所有设备退出登录。

## 6. 敏感信息检测

### 6.1 处置级别

| 级别 | 命令行发布时 | 后台审核时的默认选项 |
|---|---|---|
| 自动脱敏 | 直接替换后发布 | 脱敏 |
| 人工确认 | 拦截，转入待审核 | 脱敏（须管理员提交确认） |
| 仅提示 | 保留原文，在结果中列出 | 保留 |

每条命中都可以选择“脱敏”“保留”或“加入白名单”。白名单内容出现的位置，任何规则都不会命中。

### 6.2 内置标准规则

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

机构名等敏感关键词不写进代码，放在本地配置 `site.local.json` 的 `keywordRules` 中（见 §10）。服务启动时逐条写入“自定义规则”，每条只写入一次，之后在后台修改或删除都会保留。英文缩写常出现在代码与配置键名中，建议替换为英文占位（如 `ORG`），以保持代码可读。

在本地报告库上实测：扫描数十份、合计数百万字的 Markdown 用时不到 0.1 秒；命中主要是故障分析中的内网与生产地址和机构缩写，未发现其他误报。此前出现过的一处“路径中的版本号被识别为 IP”的误报已排除。

注意：IP 改为自动脱敏后，技术报告中用于说明拓扑的示例地址也会被遮罩。需要保留的地址请加入白名单，或把该规则改回“仅提示”。

### 6.3 覆盖范围与局限

- 正文、代码块、Mermaid 源码都在扫描范围内；**标题、摘要和标签**也会在入库前按默认处置脱敏，避免通过首页、RSS、页面描述泄露。
- 原文只在待审核期间保存，提交或丢弃后即删除；数据库里只保存脱敏后的内容。版本记录中保留原文的 SHA-256 摘要，用于判断本地文件是否已经发布。
- 规则无法识别**人名、公司名、内部系统名、客户名**这类没有固定格式的信息，请用自定义关键词覆盖（例如把公司名替换为“某银行”）。新增规则后到“全量复查”补充处理已发布的报告。
- 自定义正则由管理员维护，请避免会导致灾难性回溯的写法（如 `(a+)+`）；保存时会校验语法并拒绝匹配空串的表达式。

## 7. 安全设计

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
| 内容安全 | Markdown 服务端渲染后按标签、属性白名单过滤；`class` 只允许渲染器自身产生的取值，`id` 只允许脚注格式、标题锚点，以及 `<a>` 上含连字符的作者锚点（含连字符的名称无法作为 JS 标识符访问，不会覆盖页面脚本的全局对象；页面保留 ID 一律去掉），正文无法借用站点样式伪造页面元素；链接只允许 http、https、mailto，新窗口链接强制 `noopener`；Mermaid 以 `securityLevel: strict` 渲染 |
| 响应头 | CSP 禁止内联与第三方脚本（唯一可选例外：`CF_WEB_ANALYTICS=true` 时放行 Cloudflare Web Analytics 统计脚本）、禁止加载外部图片（避免读者 IP 泄露给第三方）；`X-Frame-Options`、`frame-ancestors` 防嵌入；COOP、CORP、`Permissions-Policy`、`nosniff`；后台、接口与私密报告页 `Cache-Control: no-store` |
| 后台会话 | 服务端会话：Cookie 中只有签名的随机会话 ID，数据库只存其摘要；空闲 12 小时失效、最长 7 天；退出登录、修改密码、启用两步验证、退出所有设备即作废对应会话；设置页可查看并单独退出各会话；HTTPS 下 Cookie 名带 `__Host-` 前缀（HttpOnly、SameSite=Lax、Secure） |
| 登录 | 用户名与密码恒定时间比较；scrypt（N=2¹⁵）存储，旧参数哈希登录后自动升级；按来源限流（IPv6 按 /64 归并，15 分钟 10 次）；登录表单校验同源；登录后跳转只允许站内后台路径 |
| 账号修改 | 修改密码须输入当前密码，新密码需输入两遍且不得与当前密码相同（浏览器即时提示，服务端同样校验），成功与失败均写入操作记录（含失败原因）；用户名由部署配置 `ADMIN_USER` 指定，部署脚本校验格式（3–32 位字母、数字与 `. _ -`） |
| 两步验证 | 可选，RFC 6238 TOTP，兼容常见验证器应用；设置页显示服务端生成的内联 SVG 二维码（不经第三方服务，页面不缓存），也可手动输入密钥；同一验证码不可重复使用；手机丢失时在服务器执行 `node src/tasks.js disable-2fa` |
| 来源限制 | 可选 `ADMIN_ALLOWED_IPS`：后台与发布接口只接受名单内来源，其余一律返回 404 |
| CSRF | 后台写操作校验与会话绑定的令牌，并校验 Origin；危险操作两次点击确认 |
| 代理与来源地址 | 只信任最近一跳代理（Caddy），客户端伪造的 `X-Forwarded-For` 无法绕过限流；议题邮件链接只使用有效的 `PUBLIC_URL`，不信任请求或历史字段中的主机地址 |
| 限流 | 公开页面每来源每分钟 240 次、搜索 30 次；发布接口认证失败每来源 15 分钟 20 次；限流记录超量时只淘汰最早记录，不会被刷满后整体清空 |
| 议题申请 | 同一来源每小时最多提交 5 次；验证码与访问码分别按来源限流（15 分钟 20 次 / 10 次），访问码另有单议题每小时 50 次失败上限，找回访问码每议题、每来源各每小时 3 次；蜜罐字段过滤机器人；访问码只存 scrypt 哈希；邮件链接只使用有效的 `PUBLIC_URL`；`/topics/` 详情页不进入搜索引擎索引（`robots.txt`）。完整规则见 §4.7 |
| 执行器内部接口 | `/internal/worker/*` 只在设置 `DISCUSS_WORKER_TOKEN` 时存在，Bearer 令牌恒定时间比较，认证失败每来源 15 分钟 20 次；应用端口只绑定宿主机回环 `127.0.0.1:3080`，Caddy 对外请求 `/internal/` 一律返回 404 |
| 讨论执行器 | 调度器与模型使用不同 UID，模型经 root 所有的限定启动器启动（no-new-privileges、过滤站点凭据），每次运行一个独立 cgroup 并整组回收，讨论目录逐级 `O_NOFOLLOW` 读写；边界与局限见 §4.7“安全边界” |
| 私密报告 | 口令至少 8 位，scrypt 存储；每来源 15 分钟 20 次失败，另有单篇报告跨所有来源每小时 60 次失败上限（防分布式猜测，达到时写入操作记录）；口令页不显示报告标题；解锁凭证与口令绑定，改口令即失效；不进入列表、搜索、订阅，页面带 `noindex` |
| 发布令牌 | 数据库只存 SHA-256 摘要，明文只在创建时显示一次，可随时吊销；发布命令在非本机明文 HTTP 地址上会提示风险 |
| 自定义规则 | 拒绝嵌套量词、重复分支、反向引用等可能导致灾难性回溯的正则（Node 正则没有超时，卡住会拖垮站点） |
| 数据与运行 | 应用以非 root 用户运行，新建文件权限 600，数据目录 700；容器只读根文件系统、去掉全部 Linux 能力（Caddy 仅保留绑定端口能力）、禁止提权、限制内存/CPU/进程数；基础镜像固定到具体版本；部署时敏感文件以 600 权限直接写入；应用端口不对外暴露 |
| 运维留痕 | 登录、改密、两步验证、会话吊销、规则与报告变更均写入操作记录，默认保留 365 天 |

已知边界：前端图表库 Mermaid 的预编译包内嵌了有安全公告的 `lodash-es` 版本（公告涉及 `_.template` 与 `_.unset` 的特定用法），`overrides` 只能修正 `node_modules` 中的版本，浏览器实际加载的预编译包需等 Mermaid 上游更新；图表以 `securityLevel: strict` 渲染，源码来自已脱敏、经管理员发布的报告。

## 8. 本地开发

```bash
npm install                      # 同时把 mermaid 打包文件拷贝到 public/vendor
ADMIN_PASSWORD=dev-password SESSION_SECRET=dev PUBLISH_TOKEN=dev-token npm run dev
# 前台 http://localhost:3000，后台 http://localhost:3000/admin
# 预览议题流程：加 MAIL_DEV_LOG=1 PUBLIC_URL=http://localhost:3000，邮件（含验证码与访问码）打印到控制台，无需配置 SMTP（生产环境忽略 MAIL_DEV_LOG）
npm test                         # 元数据与标签、脱敏规则、渲染安全、发布与权限流程、报告类型、关联分组与分页、备份保留策略、
                                 # 议题流程与执行器（需要 python3：单元测试 + 用假 claude 命令与假额度检查脚本走完全部阶段）
# UID 隔离集成测试（一次性 Ubuntu 容器，仓库只读，使用假令牌和假 CLI；不启动真实 systemd）
# 需要可写的 cgroup v2，用于模拟 systemd 的 cgroup 委派与整组回收
# docker run --rm --privileged --cgroupns=private -v "$PWD:/repo:ro" ubuntu:24.04 bash -c \
#   'apt-get update -qq && apt-get install -y -qq python3 sudo git curl jq util-linux && bash /repo/test/discuss-isolation.sh'
```

目录结构：

```
src/
  server.js              服务入口：启动检查、定时维护（备份、清理待审稿、会话、未校验议题、操作记录）
  app.js                 路由：前台、后台、发布接口 /api/v1/*；挂载议题路由
  tasks.js               运维命令：backup / reset-password / disable-2fa / revoke-sessions / rerender
  config.js              环境变量解析
  db.js                  SQLite 与迁移
  services/store.js      业务核心：报告、版本、待审稿、规则、令牌、会话、审计、备份
  services/topics.js     议题：申请、校验、访问码、审批、排队、领取与执行器上报
  routes/topics.js       议题路由：前台 /topics、后台 /admin/topics、执行器内部接口 /internal/worker/*
  content/group.js       AI 讨论组介绍内容（关于页、首页要点、讨论引擎仓库链接）
  lib/
    markdown.js          Markdown 渲染与白名单过滤
    scanner.js           脱敏引擎；rules-builtin.js 内置规则
    meta.js              标题、版本号、日期、标签提取
    categories.js        报告类型注册表
    diff.js              版本对比
    auth.js              密码哈希、签名、TOTP、限流
    qr.js                两步验证二维码（内联 SVG）
    mailer.js            SMTP 发信与邮箱脱敏
    topic-mail.js        议题通知邮件模板
    site-url.js          可信站点源地址解析（PUBLIC_URL）
    html.js              模板转义工具
  views/
    layout.js public.js  前台布局与页面
    topics.js            前台议题页面
    admin.js             后台页面；admin-topics.js 后台议题页面
    mark.js              标志与刻度盘 SVG；cat-icons.js 报告类型图标
public/                  样式（css/）、前端脚本（js/）、标志、字体（fonts/）；vendor/ 为构建时拷贝的 mermaid
cli/                     本地发布命令 publish.sh / publish.mjs（零依赖）
discuss/                 讨论组执行器 worker.py（Python 3 标准库）及其单元测试 test_worker.py
deploy/                  deploy.sh、discuss-setup.sh（执行器安装）、agent-launch.sh（模型身份启动器）、docker-compose.yml、配置模板
scripts/                 vendor.mjs（拷贝 mermaid）、check-sensitive.mjs（提交前检查）、check-public-url.mjs（部署时校验 PUBLIC_URL）、
                         check-claude-hook.py（Claude Code hook 真实兼容性自检）
test/                    node:test 测试；worker.test.js 驱动执行器全流程；discuss-isolation.sh 为 UID 隔离集成测试
.githooks/               pre-commit、pre-push：调用 check-sensitive.mjs
.github/workflows/       deploy.yml：手动触发的部署工作流
```

## 9. 已知限制

- 链接标识默认取自文件名，保留中文（例如 `/r/示例系统-架构决策报告`）。浏览器地址栏正常显示中文，但在部分聊天工具中会显示为百分号编码；需要短链接时，可在后台改为英文标识（改后旧链接失效）。
- 搜索采用子串匹配（对标题、摘要、标签与正文），适合百篇以内的规模；规模明显增长后可改用 SQLite FTS5。
- Mermaid 在浏览器端渲染，打包文件约 5.6 MB（传输压缩后约 1.6 MB），只在含图表的页面加载，并在浏览器中长期缓存。
- 报告中引用的相对路径图片不会随 Markdown 一起上传；目前的报告都不含图片。

## 10. 代码仓库与敏感信息

报告文件、敏感信息与实际环境配置一律不进入代码仓库：

| 内容 | 存放位置 | 是否入库 |
|---|---|---|
| 报告正文、版本、审计记录 | 服务器数据库 `data/site.db`；本地开发为 `data/dev/` | 否（`data/` 已忽略） |
| 待发布的报告文件 | 个人本地目录，由 `publish.sh` 读取 | 否（项目内不存放报告；`*.md` 除项目文档外均被忽略） |
| 机构名等敏感关键词、内部项目标签 | `site.local.json`：部署用 `deploy/site.local.json`，本地开发放在 `DATA_DIR/site.local.json` | 否；仓库只提供通用示例 `deploy/site.local.example.json` |
| 服务器地址、域名、SSH 设置 | `deploy/deploy.env` | 否；仓库只提供 `deploy/deploy.env.example` |
| 管理员密码、会话密钥、发布令牌 | 服务器部署目录 `.env`（首次部署生成） | 否 |
| 发布命令的站点地址、令牌与本地目录 | `~/.config/ai-report-site/config.json` | 否（在项目目录之外） |
| 备份文件 | 服务器 `data/backups/`、本机 `backups/` | 否 |
| SMTP 账号密码 | `deploy/deploy.env`，部署时同步到服务器 `.env` | 否 |
| 执行器内部接口令牌 `DISCUSS_WORKER_TOKEN` | 服务器 `.env` 与 `/etc/ai-sota-discuss.env`（部署时在服务器生成，不经过本机） | 否 |
| 三家模型 CLI 的登录资料 | 服务器模型用户（默认 `aidg`）家目录 | 否 |
| 议题讨论过程产物 | 服务器 `DISCUSS_DIR/debates/`；会话日志在调度器私有目录 | 否（部署只上传讨论组项目中已提交的规约与脚本，不含 `debates/`） |
| GitHub Actions 部署凭据 | 仓库 Secrets：`DEPLOY_ENV`、`DEPLOY_SSH_KEY`、`DEPLOY_KNOWN_HOSTS` 等，见 §4.6 | 否 |

**提交前检查**：`scripts/check-sensitive.mjs` 在每次 `git commit` 时自动运行（`npm install` 会通过 `prepare` 脚本设置 `core.hooksPath=.githooks`），推送前再对全部已跟踪文件检查一次。以下情况会拦截：

1. 路径或类型不允许：数据库、备份、`.env`、`deploy.env`、`site.local.json`、私钥证书、报告文件（项目文档以外的 `.md`、`.html`、`.pdf`、`.docx`）。
2. 含真实凭据：私钥块、云厂商 AccessKey、代码托管令牌、模型服务 API Key、机器人 Webhook 密钥、JWT、URL 内嵌密码（`test/` 下的构造样例除外）。
3. 含本地敏感词：`site.local.json` 中的关键词，以及项目根目录 `.sensitive-words`（每行一个，不入库）中列出的机构名、内部系统名、报告名、本机路径等。

手动检查全部已跟踪文件：`npm run check:sensitive`。

---

## 更新历史

| 版本 | 日期 | 概要 |
|---|---|---|
| v1.7.8 | 2026-10-06 | 文档：架构图补充讨论执行器、模型会话、讨论组项目、SMTP 与 GitHub Actions，新增组件职责表、站点与执行器分工及定时维护说明；发布流程改为三种入口总览，新增议题从提交到上架的时序图；部署补充步骤流程、Caddy 重新加载、`deploy.sh` 选项与执行器相关的服务器文件；后台补充“议题”页；安全设计补充议题申请、执行器内部接口与执行器隔离；环境变量补充 `LOCAL_CONFIG`、`LOG_LEVEL`，新增执行器可调参数表；目录结构与敏感信息存放表补齐 |
| v1.7.7 | 2026-10-04 | 无人值守 Bash 默认输入关闭、普通命令短超时与长任务显式超时；初稿/修订/研讨/终审分别设置时间预算，超时产物不直接标记完成并保留续做；关闭自动后台任务，精准补研讨启动命令长超时，其他疑似长任务缺超时时拒绝并提示补充；增加流式活动和进度，活动信息不含命令或正文，逐字事件不落盘，私有日志限制容量与保留期限；主进程退出后有限排空并回收残留进程，兼容 macOS 僵尸组长信号行为；超长心跳结构化缩减，增加真实 hook 兼容性自检 |
| v1.7.6 | 2026-10-03 | 模型 CLI 安装与检查先进入模型用户家目录，修复 sudo 切换用户后仍在部署账号私有目录导致 Codex 安装失败的问题 |
| v1.7.5 | 2026-10-03 | 执行器隔离加固：调度器从项目目录逐级以 `O_NOFOLLOW` 读写讨论目录，只接受普通文件，终稿只经描述符读取一次，会话日志移到调度器私有目录，模型无法借符号链接让调度器读出令牌，项目目录在启动时安全打开并固定描述符，安装与启动时拒绝可被模型替换的项目目录及祖先（模型拥有的祖先目录即使只读也视为可替换）；每次模型侧运行使用独立的委派 cgroup，结束后整组回收脱离会话的后台进程，未能确认清空时不采用产物、暂停领取议题，该阶段及其后各阶段在启动模型前即持久化为失效，重启后重新排队也必须重跑；启动器核对 cgroup 归属；新增 `/etc/ai-sota-discuss-agent.env` 为模型会话提供代理等变量；仅在组长未被回收时按进程组发信号；超时强杀失败时显式回收并记录日志；`CHECK_URL` 不再作为邮件链接地址，部署回显最终地址；部署时的讨论目录权限修正改以模型用户执行；访问码找回冲突提示再次找回。增加符号链接、FIFO、硬链接、后台进程回收与跨 UID 集成回归 |
| v1.7.4 | 2026-10-03 | 部署复用应用的可信源地址解析器，拒绝正则无法判定的非法 IPv4/IPv6 字面量；无本机 Node 时保留 Docker 校验路径。增加 PUBLIC_URL 已设置但无效的启动告警，以及 IP 字面量、Docker 校验路径和真实服务启动回归 |
| v1.7.3 | 2026-10-03 | 修复无效 PUBLIC_URL 阻断浏览器同源表单的配置回归，恢复登录、私密报告解锁及议题校验和访问码操作的访问主机回落；邮件继续只信任有效配置。部署拒绝越界端口，增加浏览器来源与端口边界回归 |
| v1.7.2 | 2026-10-03 | 议题邮件统一使用显式配置的可信源地址，缺失或无效时停止发信，消除请求 Host 与历史地址污染；仅验证码不匹配计入认证限流；模型用户不存在时明确报错退出；验证邮件重发在 SMTP 成功后才切换凭据，失败尝试独立限频。数据库 v8 新增发送尝试时间，增加邮件全路径、并发与迁移回归 |
| v1.7.1 | 2026-10-03 | 修复议题验证码授权绕过、ID 复用错接旧产物、终审门槛缺失、取消后删除继续运行、邮件失败记录未处理拒绝、超时终止无截止、找回失败撤销凭据及 HTTP 通知回环链接；拆分调度器与模型 UID，通过限定启动器启动和终止模型进程组。数据库 v7 保存申请时的对外地址，增加针对性回归及 Ubuntu UID 隔离测试 |
| v1.7.0 | 2026-10-02 | 新增议题申请、审批与讨论：前台 `/topics` 提交议题（说明不超过 1000 字符）并经邮件链接或验证码校验，后台审批（拒绝邮件告知原因），通过后排队；服务器上的讨论执行器（`discuss/worker.py`，专用低权限用户的 systemd 服务）按讨论组项目规约逐个讨论，同一时间只讨论一个；每个阶段开始前运行讨论组自己的额度检查脚本，按其结论（可以开始 / 有风险 / 不建议开始）继续或显示“等待额度”并定时复查；提交人凭固定链接与访问码查看进度与结果，公开列表只显示概要与脱敏邮箱；讨论完成后终稿进入待审核，管理员上架后报告才公开。部署脚本新增 SMTP 同步、执行器部署与 `worker` 命令，三家 CLI 与 claude-octopus 的安装和升级检查默认执行（`--skip-agents` 跳过）；数据库升级到第 6 版（议题与议题动态表） |
| v1.6.3 | 2026-10-01 | 宽屏报告页将四个操作按钮集中到文档信息卡片右侧并垂直居中；空间不足时换行，手机保持标签下方两行操作布局 |
| v1.6.2 | 2026-10-01 | 报告页标签下方统一操作栏：左侧目录与阅读宽度控制，右侧下载与后台管理；窄屏按阅读优先换行；版本切换归入版本信息行 |
| v1.6.1 | 2026-10-01 | 修改密码需输入两遍新密码，且不得与当前密码相同（浏览器即时提示，服务端校验并记录失败原因）；管理员用户名可在 `deploy.env` 中设置 `ADMIN_USER`，每次部署校验格式并同步到服务器；`reset-password` 同时显示当前用户名 |
| v1.6.0 | 2026-10-01 | 报告页顶部通栏；修复目录吸附失效，新增目录宽度调整、收起与恢复、章节折叠和宽幅阅读；布局切换保留当前阅读位置；目录抽屉支持焦点循环与 Escape 关闭；收紧章节间距与序号列，仅对溢出表格显示滚动提示 |
| v1.5.7 | 2026-10-01 | 新增 GitHub Actions 手动部署工作流：ARM64 托管运行器原生构建，复用 `deploy.sh` 的测试、备份、健康检查与自动回滚；部署配置与专用部署密钥存放在仓库 Secrets，严格校验服务器指纹；Actions 固定到提交 SHA |
| v1.5.6 | 2026-10-01 | 首页分组与平铺改为 SQLite 分页，修复超过 2,000 篇报告时的截断与旧主报告选错；分组信息和成员数量批量查询，只加载当前页报告详情；页码归一并限制在有效页数内，同日期排序保持稳定；后台分组编辑页完整列出本组之外的候选报告，仅加载下拉框所需字段；测试命令兼容 Node.js 24，补充大规模分页与候选报告回归测试 |
| v1.5.5 | 2026-10-01 | 支持作者手写锚点：`<a id="ref-1">` 等含连字符的锚点不再被过滤，参考文献引用 `[[1]](#ref-1)` 可正常跳转；旧式 `<a name>` 转为 `id`；渲染版本升至 5，部署后已发布报告自动重渲染 |
| v1.5.4 | 2026-09-30 | 可选放行 Cloudflare Web Analytics 统计脚本（`CF_WEB_ANALYTICS`，默认关闭）：CSP 仅在 `script-src` 增加 `https://static.cloudflareinsights.com`，数据回传本站，`connect-src` 不变；部署脚本随 `deploy.env` 同步该开关 |
| v1.5.3 | 2026-09-30 | 修复真实客户端 IP 识别：Fastify 5.12 起数字型 `trustProxy`（原配置 `1`）不再信任任何代理，线上所有请求的 IP 都被识别为 Caddy 容器地址，导致限流全站共享、后台来源白名单无法按真实 IP 生效、审计记录缺少真实 IP；改为按来源地址信任回环与私有网段（`TRUST_PROXY=loopback,uniquelocal`），新增对应安全测试；修改密码失败也写入操作记录 |
| v1.5.2 | 2026-09-30 | 两步验证设置页显示二维码：服务端用零依赖的 `qrcode-generator`（MIT）生成内联 SVG，深色主题下保持白底黑码；密钥手动输入与导入链接保留为备选 |
| v1.5.1 | 2026-09-30 | 部署脚本新增 `cert` 命令，`status` 同时显示证书剩余天数与签发者；补充 HTTPS 证书自动续期机制与维护条件说明；支持 Cloudflare 代理（`CLOUDFLARE_PROXY`）：只信任 Cloudflare 回源 IP 段的 `CF-Connecting-IP`，转给应用的 `X-Forwarded-For` 统一改写为 Caddy 判定的客户端 IP；`ADMIN_ALLOWED_IPS` 以 `deploy.env` 为准，留空时从服务器删除；`BRAND_NAME`、`BRAND_SUB`、`SITE_HEADLINE` 可在 `deploy.env` 设置并随部署同步；首页大标题支持用 `\|` 指定换行位置 |
| v1.5.0 | 2026-09-30 | 报告分类图标：每个类型可选图标（内置 12 个），列表、附属列表、分组页、报告页统一显示，替代原三色圆点标记；数据库升级到第 5 版（报告类型增加图标字段）；报告页摘要仅在其就是正文开头内容（前 300 字内）时不重复显示，出现在长表格、目录之后时仍作为导读显示；报告页分类标记统一读取分类图标 |
| v1.4.0 | 2026-09-29 | 面向互联网的安全审查与加固（25 项，见下方“v1.4.0 安全审查”）：服务端会话、可选两步验证与后台来源白名单、开放重定向修复、正文样式伪造防护、限流绕过修复、私密报告防分布式猜测、响应头与缓存策略、容器与数据文件权限加固等；数据库升级到第 4 版（新增会话表） |
| v1.3.1 | 2026-09-29 | 代码仓库去敏：机构名关键词与内部标签词表改为本地配置 `site.local.json`（不入库，部署时上传）；发布命令不再内置本机目录；README 与测试去除真实报告名、内部系统名与统计数据；新增提交前敏感信息检查与更严格的 `.gitignore` |
| v1.3.0 | 2026-09-29 | 关联分组改为“主报告 + 依附”呈现：主报告与其他报告版式完全一致，同组其他报告依附其下；列表头新增“分组呈现 / 平铺呈现”切换（默认分组，Cookie 记住选择）；主报告可在后台与发布命令中指定；数据库升级到第 3 版（分组增加主报告字段） |
| v1.2.1 | 2026-09-29 | 关联分组改版：首页不再使用独立卡片，改为与其他报告同栅格的账簿行（左栏篇数、右栏组名与说明），成员以细竖线串联、每篇一行；报告页组内导航改为同款紧凑列表 |
| v1.2.0 | 2026-09-29 | 报告类型可在后台增删改，新增“报告解读”；关联分组（首页合并展示、组内导航、分组页、发布命令 `--group`）；备份保留策略（周期、份数、天数、总量）与备份文件管理；关于页链接 claude-octopus 仓库 |
| v1.1.0 | 2026-09-29 | 品牌与界面重做：三角测定标志与网站图标、首页主图与最新共识、报告页规格条与文末说明、关于讨论组页；“其他报告”更名为“技术研究”，分类悬浮说明，标签自动建议与补充；IPv4 改为自动脱敏（只保留第一段），新增默认机构名关键词规则（v1.3.1 起改为本地配置，不入库） |
| v1.0.0 | 2026-09-29 | 首个版本：前台阅读（亮暗主题、目录、Mermaid 渲染与放大）、后台上下架与版本归档、敏感信息检测与审核、本地发布命令、ARM64 一键部署 |

v1.4.0 安全审查（逐条修复，均有对应测试或实机验证）：

| 级别 | 问题 | 修复 |
|---|---|---|
| 高 | 登录后跳转参数只校验“以 / 开头”，`/\evil.com` 会被浏览器当作外站，构成开放重定向 | 只接受以 `/admin` 开头、解析后仍为站内的路径 |
| 高 | 正文 `class` 不限取值，可借用站点样式伪造全屏遮罩、管理员提示等页面元素 | `class` 与 `id` 改为白名单取值；标题锚点避开页面保留 ID |
| 高 | 限流记录超过 1 万条时整体清空，攻击者可刷满记录重置自己的失败计数，绕过登录与解锁限流 | 只淘汰最早记录；IPv6 按 /64 归并 |
| 高 | 会话为无状态签名 Cookie，退出登录不能作废，Cookie 被盗后 7 天内有效，也没有空闲超时 | 改为服务端会话，退出、改密、退出所有设备即作废，空闲 12 小时超时 |
| 高 | 私密报告口令最短 4 位，且只按来源限流，分布式猜测可行 | 最短 8 位；增加单篇报告跨来源失败上限 |
| 中 | 代理信任整条 `X-Forwarded-For` 链，伪造该头可冒充来源地址绕过限流 | 只信任最近一跳代理 |
| 中 | 对外链接直接使用请求中的 `X-Forwarded-Host`/`Host`，存在主机头注入 | 优先使用 `PUBLIC_URL`，否则使用经代理处理的主机；生产环境未配置时告警 |
| 中 | 后台页面（含新建令牌明文、审核原文）与私密报告页可被浏览器或中间缓存保存 | 后台、接口、私密报告页 `no-store` |
| 中 | 后台暴露在互联网上，只有单一密码一道防线 | 新增可选两步验证与来源白名单 |
| 中 | CSP 允许加载任意 HTTPS 图片，正文中的外部图片会把读者 IP 与阅读行为泄露给第三方 | 图片只允许本站与 data URI；补充 COOP、CORP、Permissions-Policy |
| 中 | 公开搜索对全文做模糊匹配，无限流时可被反复请求耗尽 CPU | 公开页面与搜索按来源限流 |
| 中 | 数据库、备份在宿主机上对所有用户可读 | 进程 umask 077（文件 600）、数据目录 700 |
| 中 | 容器以默认权限运行，镜像为浮动标签 | 只读根文件系统、去掉全部能力、禁止提权、资源限制；镜像固定版本 |
| 中 | 部署时 `.env`、本地配置先上传再改权限，存在短暂可读窗口；本地配置经 `/tmp` 中转 | 以 umask 077 直接写入目标位置 |
| 中 | 私密报告的口令页显示报告标题，知道链接即可看到标题 | 口令页不显示标题 |
| 中 | scrypt 参数 N=2¹⁴ 偏低 | 提高到 2¹⁵，旧哈希登录成功后自动升级；拒绝异常参数 |
| 低 | 健康检查接口暴露程序版本 | 只返回状态 |
| 低 | 会话、解锁凭证使用同一签名格式，未区分用途 | 签名值带用途类型，互不通用 |
| 低 | HTTPS 下会话 Cookie 可被同域子站点覆盖 | Cookie 名加 `__Host-` 前缀 |
| 低 | 自定义正则可能引发灾难性回溯 | 保存时拒绝嵌套量词、重复分支与反向引用 |
| 低 | 操作记录无限增长 | 默认保留 365 天，定时清理 |
| 低 | 未设置请求超时 | 应用层请求超时 120 秒，Caddy 增加读取与空闲超时 |
| 低 | 发布接口认证失败不限流 | 每来源 15 分钟 20 次 |
| 低 | 发布命令向明文 HTTP 地址发送令牌时无提示 | 非本机 HTTP 地址给出警告 |
| 低 | 登录表单未做同源校验；开发依赖 `lodash-es` 有安全公告 | 登录与解锁校验 Origin；`overrides` 固定修复版本（浏览器预编译包的边界见第 7 节） |

v1.2.0 的实现说明：

- 数据库升级到第 2 版：新增 `categories`、`report_groups` 两张表，`reports` 增加 `group_id`、`group_order`。服务启动时自动迁移，已有数据不受影响；“技术研究”的内部标识仍为 `external`，旧链接与命令行参数继续有效。
- 首页按分组折叠后再分页，分页按条目计数；筛选时分组卡片只列出命中的成员，并提示整组篇数。组内只展示已上架且公开的报告。
- 备份改为每 10 分钟检查一次、到期才执行，修改策略无需重启；清理时始终保留最新一份。
- claude-octopus 的仓库地址取自本机插件清单 `.claude-plugin/plugin.json` 的 `repository` 字段（`https://github.com/nyldn/claude-octopus`）。
- 修正：后台表单中带提示文字的字段会把同一行的其他输入框撑高；报告类型表格末列宽度不一致导致错位。

v1.1.0 开发中的修正：

- 首版标志为三个交叠圆，小尺寸下准星挤成一团，且属于常见图形；改为“刻度盘 + 彩色席位 + 测距圆”，与海报同构，48px 以下只保留共识点。
- 隐藏的分类说明仍占据布局宽度，在手机上撑宽页面导致整页可横向滚动、点按位置错位；已改为隐藏时不参与布局，并在根元素裁切横向溢出。触屏浏览器点按按钮不会获得焦点，改用脚本切换显示，并自动避开屏幕边缘。
- 文档未标注日期的报告原按“最近修改时间”排序，补充脱敏或修改标签后会跳到列表最前；改为按首次上架日期。
- IP 改为自动替换后，误报会直接改动正文，因此同时排除了 URL 路径中的版本号。
- 机构英文缩写在报告中常作为代码里的字段命名空间，替换为中文会破坏代码示例的可读性，因此默认替换为英文占位。

v1.0.0 开发中的修正：

- 摘要取自原文时会绕过正文审核，现在标题、摘要、标签入库前统一脱敏，并纳入全量复查。
- 银行卡规则原先漏检分组书写的 19 位卡号，以及紧跟在其他数字之后的卡号；已调整匹配方式，并让扫描器在校验失败后从下一个字符继续尝试。
- 暗色主题下，报告自带浅色填充的 Mermaid 节点文字不可读，现在自动改用深色文字；宽图不再整体缩小到栏宽，改为横向滚动。
- 部署脚本：配置值含空格时解析失败；强制 `-p 22` 覆盖了 `~/.ssh/config` 中的端口；`pipefail` 下生成随机密钥时脚本意外退出；变量紧邻中文时在 macOS 自带 bash 3.2 中被误解析。均已修正，并在 ARM64 Ubuntu 24.04 虚拟机上完成首次部署、升级、回滚、备份下载的全流程验证。
