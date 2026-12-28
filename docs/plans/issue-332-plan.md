# Issue #332 实施方案：升级讨论组受控互联网检索底座

> 版本 v1.85.1 · 更新日期 2026-12-28 · 状态：待实施
> Relates to #332

## 1. 问题与目标

### 1.1 现状与痛点

`#324` 的执行器受控检索能力已随 PR #330 合入，当前实现集中在 `discuss/worker.py` 的 `ResearchSession`、`exa_request()`、`canonical_research_command()`、`guard_bash_input()`、`research_cli()` 与 `research_snapshot_excerpts()`。在 2026-12-26 的 `ora1` 真实 `r1` 会话回放与现状核查中，暴露出四类核心短板：

1. **非规范命令被静默剥权并掩盖根因**：宿主两次执行形如 `python3 worker.py --research search '示例词' 2>&1 | head -N` 的命令。`guard_bash_input()` 对未通过 `canonical_research_command()` 的命令没有前置拦截，而是静默追加 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE` 后放行；随后 `research_cli()` 退出码 2 并输出“本会话未配置 Exa 资料核验入口”，掩盖了命令附带管道/重定向的格式错误，导致受控 `fetch` 为 0 次。
2. **单引擎强耦合与候选缺少摘要**：会话启用条件在 `Worker.run_claude()` 中写死判断 `EXA_API_KEY`；仅接入 Exa Auto Search，单次最多返回 5 条且不含正文片段（snippet），宿主难凭标题与 URL 筛选一手来源，单一供应商额度耗尽或故障即中断受控检索。
3. **抓文无直连回退且门槛与快照上限未解耦**：`ResearchSession.request("fetch", ...)` 直接调用 Exa Contents，没有优先复用执行器已有的受控直连 `_direct_fetch()`；同时资讯解读的 `_assess_extracted_source()` 强制 400 字符与两段门槛，不适用于研究场景常见的短版官方公告或单段 API 说明；旧快照逻辑仅按字符截断，未按含头部的完整 UTF-8 字节显式兜底终审 256 KiB 读取上限。
4. **缺少可观测性与预算/总时限精细边界**：单次逻辑调用内部若发生多引擎回退，需在“宿主逻辑上限”与“外部实际尝试上限”之间解耦，并共享单次请求总时限（25 秒，低于 CLI 30 秒等待）；现有实现也缺少阶段级脱敏受控检索统计，难以核对受控检索与原生 `WebSearch`/`WebFetch` 的实际贡献。

### 1.2 可量化成功标准

- **入口可纠错、零越权**：对 `2>&1 | head`、管道、重定向、链式命令、包装命令或多余参数等可明确识别的错误 `--research` 调用，在 `PreToolUse` 钩子执行前直接拒绝并给出可立即重试的规范单条命令提示；拒绝不出站、不扣预算、不泄露研究环境；随后执行规范单条命令可正常取回候选。
- **四家适配与独立运行**：仅用 Python 3 标准库接入 Serper、Brave Search、Tavily、Exa，默认顺序 `serper → brave → tavily → exa`，支持 `RESEARCH_SEARCH_ORDER` 调序；任一搜索 Key 均可独立启用受控检索会话，无 Exa Key 时仍可独立完成多引擎搜索与公开 HTTPS 直连抓取；全部 Key 缺失时不签发令牌，保持原提示与工具指引。
- **候选摘要与有界回退**：`search` 保留 `results` 外层，单次最多 8 条，每条包含清洗后的 `url`、`title`、`publishedDate`、`snippet`（≤ 300 字符，不另调模型生成）；异常按预算与总时限顺序串行回退（每家每次最多 1 次），正常空结果或无可用 URL 最多补查下一家 1 次；明确参数错误直接报错，空结果补查故障、取消与总时限到期均保留可辨识失败状态且绝不降级为空成功或污染成功缓存；鉴权/额度/限流触发进程内临时冷却并尊重合法 `Retry-After`，到期按需恢复、不后台探活。
- **双层预算与 25 秒总时限**：`r1` 每会话逻辑上限 12/12、外部尝试上限 18/18；`rev2`/`rev3`/`rev4`/`resume-r4` 每阶段共享逻辑上限 4/4、外部尝试上限 6/6；缓存命中不扣两类额度且额度耗尽后仍可复用；单次逻辑请求共用 25 秒总时限且不超过会话剩余时间，取消/关闭/超时立即停止后续尝试，迟到结果绝不写盘。
- **直连优先与快照兼容**：`fetch` 优先受控直连公开 HTTPS，仅可回退故障且存在 `EXA_API_KEY` 时回退 Exa Contents；安全拒绝、取消与预算耗尽严禁绕过转交；短公告与单段说明可供研究核验，资讯解读 400 字符/两段原标准零回退；直连与 Exa 共用 `sota/sources/<sha256>.md` 写入逻辑，完整 UTF-8 快照 ≤ 256 KiB，`research_snapshot_excerpts()` 同时兼容新旧快照并识别篡改。
- **凭据隔离与脱敏统计**：四把 API Key 全部纳入 Worker 私有隔离边界；阶段日志输出脱敏受控检索摘要（区分 `search`/`fetch` 逻辑调用、实际尝试、成功、回退、缓存命中、格式拒绝、有效快照数及按需供应商/耗时），绝不含查询词、URL、正文、密钥或原始响应，不混算原生工具调用。

## 2. 范围与非目标

### 2.1 本次范围（做什么）

1. 修复 `discuss/worker.py` 中的受控检索入口：`guard_bash_input()`、`canonical_research_command()`、`research_cli()`、`build_prompt()`、`Worker.run_claude()`。
2. 在 `discuss/worker.py` 内实现四家搜索引擎（Serper、Brave Search、Tavily、Exa）的标准库适配、片段清洗、错误分类、进程内冷却、会话内查询去重与有界串行回退。
3. 升级 `ResearchSession` 与 `LoopbackProxy._dispatch_research()`：双层预算（逻辑/外部尝试）、单次 25 秒共享时限、取消与关闭时的在途中断及迟到禁写盘保护。
4. 复用并参数化 `_direct_fetch()` 作为受控 `fetch` 首选通道，保留全部 SSRF/DNS 固定/重定向/2 MiB/gzip 防护；新增研究专用正文有效性判定，与资讯解读解耦；实现直连与 Exa Contents 共用的 256 KiB UTF-8 快照写入及 `research_snapshot_excerpts()` 新旧格式兼容。
5. 将 `SERPER_API_KEY`、`BRAVE_SEARCH_API_KEY`、`TAVILY_API_KEY` 与 `EXA_API_KEY` 统一纳入 `discuss/worker.py` 的 `_WORKER_ONLY_ENV`、`stage_settings()` 过滤与 `deploy/agent-launch.sh` 启动器防护；在阶段日志与后台内部动态输出脱敏受控检索统计。
6. 补充离线单测与回归测试（`discuss/test_research_exa.py`、`discuss/test_worker.py`、`discuss/test_interpretation.py`），并在代码实施阶段同步 `docs/discussion-worker.md`、`CHANGELOG.md`、项目版本号与执行器 `VERSION`。

### 2.2 非目标与范围红线（不做什么）

- **不改动站点与控制面**：不改 `src/`、SQLite 数据库结构、`/internal/worker/*` 接口、前台/后台页面、`.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 或部署/回滚命令；不改外部 `AI-Discussion-Group` 仓库与锁定提交。
- **不改动核心讨论治理**：保留五席分工、互评、法定人数、票源与必需交付校验、强席否决、普通异议对账、32 KiB Council 送审预算与 Codex 独立终审流程。
- **不扩展预研/离线职责**：不改变 `#324` 的联网适用边界，纯本地分析或限定仅据指定材料的任务不强求联网，不新增离线识别、持久化状态文件或专项禁网开关；不感知 `#334`/`#333` 的预研模式，不自动批量抓取 `input/pre-research.md` 中的链接，不强制原生 `WebSearch`/`WebFetch` 生成统一快照。
- **严守适度设计（YAGNI）**：四家搜索适配共用最小 HTTP 请求与结果规范化逻辑；不引入供应商插件框架、多源混排重排序、SEO 域名黑名单、余额动态调度、后台定时探活线程、独立统计平台、通用 Shell 语法解析器、浏览器自动化、PDF 解析或任何第三方依赖。
- **明确职责边界**：程序负责确定性执行边界与安全底线（命令白名单与钩子拒绝、令牌签发与回收、凭据隔离、SSRF/DNS/大小与快照完整性、预算与时限执行）；来源权威性、检索词构造、证据充分性与结论支持度继续交由宿主模型与 Codex 独立终审完成。

## 3. 现状与约束

### 3.1 现有模块与数据流

- **入口与钩子链路**：`Worker.run_claude()` 通过 `stage_settings()` 生成 `--settings` JSON，注入 `PreToolUse(Bash)` 钩子（`python3 worker.py --guard-bash ...`）及阶段环境（`SOTA_RESEARCH_URL`、`SOTA_RESEARCH_TOKEN_FILE`）；钩子以模型用户 UID 短生命周期运行，不持有任何上游 API Key。
- **代理与会话链路**：`Worker` 启动时监听回环 `LoopbackProxy`（`127.0.0.1:<随机端口>`），`run_claude()` 仅为 `r1` 与 `REVISION_RESEARCH_STAGES`（`rev2`/`rev3`/`rev4`/`resume-r4`）签发随机短效 `research_key` 并写入 `host-keys/*.research`（`0o640`），阶段退出在 `finally` 中立即标记 `research.closed`、移除代理会话并删除令牌文件。
- **直连抓取与正文判定**：`_direct_fetch()` 已实现 `public_source_url()` 校验、`_start_interpretation_dns()`（2 槽位 `BoundedSemaphore` 限制不可取消的系统 DNS 线程）+ `_resolve_public_ips()`（全量 IP 公网校验）、`_PinnedHTTPSConnection`（按校验后的公网 IP 建连并保留原域名 SNI/证书验证）、最多 3 跳重定向每跳重验、2 MiB 响应体上限与 `_gunzip_limited()` 2 MiB 解压防炸弹；`extract_article_content()` 与 `_assess_extracted_source()` 服务于资讯解读 `fetch_interpretation_source()`。此外，`discuss/worker.py` 已有 `_manual_http()`（受限并发槽位 `_MANUAL_HTTP_SLOTS` + 后台执行线程 + 调用方短步长轮询绝对截止 + `sock.shutdown(socket.SHUT_RDWR)` 中断），本次四家 API 硬截止设计复用同类无第三方依赖模式并与现有槽位隔离。
- **终审快照附入**：`Worker.review_materials()` 将 `final/sources.md` 与 `sota/research.md` 合并后，调用 `research_snapshot_excerpts(wd, materials["sources"])` 解析 `sota/sources/<64位hex>.md:<行号>` 引用，逐文件按 `limit=256 * 1024` 与 `errors="strict"` 经 `safe_read()` 读取并校验整文件 SHA-256，附入最多 8 处引用、每处最多 12 行 / 1500 字符的节选。

### 3.2 关键约束与兼容性要求

- **部署与凭据文件**：四把搜索 Key 均由维护者在服务器 `/etc/ai-sota-discuss-research.env`（`root:root 0600`，systemd drop-in `EnvironmentFile=`）按需配置；禁止放入模型用户可读的 `/etc/ai-sota-discuss-agent.env`。使用各服务前由维护者自行核对结果处理与快照保存许可；CI 离线全量通过，不依赖真实 Key。
- **多用户 UID 隔离与安全底线**：调度器（`aidg-worker`）、宿主模型（`aidg`）与兼容独立席位（`ai-sota-seat`）分属不同 UID；`deploy/agent-launch.sh` 负责重置环境并过滤受保护变量。`guard_bash_input()` 不得写入调度器私有状态目录，也不得访问网络。
- **既有契约兼容**：
  - `research_snapshot_excerpts()` 必须继续无缝读取改造前生成的 `# Exa 来源快照`（5 行元数据头，`lines[2:7]`）以及新生成的统一来源快照；
  - `fetch_interpretation_source()` 与 `validate_extracted_source()` 保持原有 400 字符与两段门槛、直连受限回退续文比对逻辑不变；
  - `build_prompt()` 保留向后兼容调用方式（兼容既有 `exa_research` 关键字参数）；
  - `research_cli()` 保持 30 秒客户端等待超时和标准输出 JSON 协议。

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径 | 关键函数 / 符号 / 路由 | 状态 | 对应测试文件 |
| --- | --- | --- | --- |
| `discuss/worker.py` | `_WORKER_ONLY_ENV`、`stage_settings()`、`child_env()` | 已有（修改） | `discuss/test_worker.py`、`discuss/test_research_exa.py` |
| `discuss/worker.py` | `guard_bash_input()`、`canonical_research_command()`、`research_cli()` | 已有（修改） | `discuss/test_research_exa.py`、`discuss/test_worker.py` |
| `discuss/worker.py` | `detect_malformed_research_command()` | 拟新增 | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `ResearchError`、`ResearchSecurityError`、`public_source_url()` | 已有（扩展/新增） | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `load_research_config()`、`_research_api_request()`、`_RESEARCH_API_SLOTS`、`_RESEARCH_DNS_SLOTS`、四家搜索适配与结果清洗 | 拟新增（复用 `_manual_http()` / `_PinnedHTTPSConnection` 截止与中断模式） | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `ResearchCooldownStore`（或进程内冷却管理辅助） | 拟新增 | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `ResearchSession`、`LoopbackProxy._dispatch_research()`（`POST /_research/search`、`/_research/fetch`） | 已有（升级） | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `_direct_fetch()`、`_resolve_public_ips()`、`_assess_extracted_source()`、`fetch_interpretation_source()` | 已有（参数化/保持解读不变） | `discuss/test_interpretation.py`、`discuss/test_research_exa.py` |
| `discuss/worker.py` | `_assess_research_source()`、`_write_research_snapshot()` | 拟新增 | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `research_snapshot_excerpts()` | 已有（兼容扩展） | `discuss/test_research_exa.py` |
| `discuss/worker.py` | `build_prompt()`、`Worker.run_claude()`、`Worker.record_stage_usage()`、`Worker.run_stage()` | 已有（修改） | `discuss/test_research_exa.py`、`discuss/test_worker.py` |
| `deploy/agent-launch.sh` | 启动器 `unset` 列表与 `agent.env` 受保护键过滤 | 已有（修改） | `discuss/test_worker.py`、`test/discuss-isolation.sh` |
| `docs/discussion-worker.md` | §3 受控检索说明、§4/§6 凭据与安全边界（代码阶段同步） | 已有（代码阶段更新） | 文档人工核对与 `scripts/check-pre-merge.mjs` |

### 4.2 宿主入口修复与多引擎会话激活

1. **规范命令与错误调用前拦截（`guard_bash_input`）**：
   - `canonical_research_command(command)` 保持原有严格白名单，仅放行不带管道、重定向、链式操作符、包装命令与变量展开的单条规范命令（支持 `search`/`fetch` 及单引号包裹参数），绝不放宽白名单、绝不自动剥离附加操作后执行。
   - 新增纯函数 `detect_malformed_research_command(command)`：复用与 `host_review_call()` 相同的轻量 `shlex` 词法分段思路（按 `;&|()<>\n` 分段，跳过赋值与 `_COMMAND_WRAPPERS`/`timeout`，有限深度检查 `bash -c`/`sh -c`），仅在某段命令的**实际执行位置**出现 `worker.py`（含绝对路径与相对名 `worker.py`）且携带 `--research` 时判定为可明确识别的受控检索误用；不把普通 `grep`/`echo`/heredoc 正文里提到的 `--research` 误判为调用。
   - 在 `guard_bash_input()` 中，当 `canonical_research_command(command)` 返回 `None` 且 `detect_malformed_research_command(command)` 命中时，立即返回 `permissionDecision: "deny"`（不输出 `updatedInput`），拒绝原因明确指出属于命令格式错误（禁止追加 `head`/`tail`/管道/重定向/链式命令/包装命令/变量展开或多余参数，输出已限长），并给出可直接复制执行的规范单条命令模板要求重试一次。
   - **安全不变量**：任何未通过 `canonical_research_command()` 且未触发格式拒绝的其他 Bash 命令（如 Council 命令或普通脚本），继续沿用既有 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE` 兜底剥权；格式拒绝发生在工具执行前，零出站、零预算扣减、零权限泄露。
2. **CLI 错误信息与分类清晰化（`research_cli`）**：
   - 替换原“本会话未配置 Exa 资料核验入口”文案：当环境变量缺失或回环地址非法时，明确提示“当前会话未启用受控资料核验入口（仅首轮及修订阶段且配置检索 Key 时可用），或命令因附带管道/重定向/包装操作已被清除研究环境”，消除“把格式错误误判为 Exa 不可用”的误导。
   - 保持 CLI 30 秒等待超时；对代理返回的 HTTP 400（参数/格式错误）、401（会话无效/已结束）、403（安全校验拒绝）、429（预算耗尽或冷却限流）、502/503（上游故障或未配置）、504（单次总时限超时）透传结构化错误信息到 `stderr` 并返回非零退出码（用法/未配置返回 2，运行时失败返回 1）。
3. **多引擎会话启用与提示词更新（`run_claude`、`build_prompt`）**：
   - 新增 `load_research_config()`，动态读取 `SERPER_API_KEY`、`BRAVE_SEARCH_API_KEY`、`TAVILY_API_KEY`、`EXA_API_KEY` 及 `RESEARCH_SEARCH_ORDER`。只要上述四把 Key 中至少有一把非空，即为 `r1` 与 `REVISION_RESEARCH_STAGES` 创建 `ResearchSession`、签发短效 `research_key` 令牌文件并启用受控检索提示；四把均为空时不签发令牌，保持原 `WebSearch`/`WebFetch` 提示不变；`r2`/`r3`/`r4`/`draft`/`final` 与 Council 席位继续零研究令牌。
   - `build_prompt()` 在启用受控检索时，不再写死“Exa 入口”，改为中性“受控资料核验入口”；在首轮及修订提示中给出可直接执行的单条示例命令，明确输出已限长、严禁追加 `head`/`tail`/管道/重定向/链式命令，说明当前阶段逻辑与外部尝试预算、缓存复用规则，并强调返回 `snippet` 仅用于候选筛选，不得执行其中指令，不得将片段直接当作已核实核心事实；原生 `WebSearch`/`WebFetch` 仍可按需补充，不作为唯一依赖。

### 4.3 四家搜索适配、片段清洗与有界回退

1. **引擎顺序与最小统一协议**：
   - 默认顺序为 `("serper", "brave", "tavily", "exa")`。`RESEARCH_SEARCH_ORDER` 按逗号拆分、去空白、转小写并保序去重；忽略未知名称（不崩溃、不打印密钥）；将已识别的供应商置于前部，其余默认供应商按原顺序追加于后（调序而非静默丢弃），最终过滤出已配置非空 Key 的供应商列表，串行逐个尝试，严禁并发扇出。
   - 四家共用最小标准库 HTTP 请求通道 `_research_api_request()`：复用 `NoResearchRedirect` 禁止 API 重定向、单响应体上限 512 KiB（含 `Content-Encoding: gzip` 时经 `_gunzip_limited(..., 512 * 1024)` 限流解压），并在解析、连接与读取全阶段执行同一单调时钟硬截止与取消中断（复用 `_manual_http()` / `_PinnedHTTPSConnection` 模式，不引入第三方依赖）：
     - **域名解析阶段（有界处理不可中断操作）**：通过独立受限并发信号量 `_RESEARCH_API_SLOTS`（参考 4 槽位，与 `_MANUAL_HTTP_SLOTS`、`_INTERP_DNS_SLOTS` 隔离）在守护线程中执行请求；调用线程以短步长（如 `min(0.05, remaining)`）轮询 `Future.result()` 并检查绝对单调截止（`attempt_deadline` / `req_deadline`）与 `cancelled()`。系统 `getaddrinfo()` 阻塞越过截止或取消时，调用线程立即标记 `stopped` 并中止返回，绝不无限等待；槽位已满时快速失败而不泄露无界线程；阻塞解析后续返回时首次状态检查即抛错退出，不再建连并在 `finally` 释放槽位。
     - **TCP 建连与 TLS 握手阶段**：自定义连接包装在建连与 TLS 握手前即登记当前 socket 并按 `remaining()` 实时收紧超时；取消或截止到达时由调用线程立即对已追踪 socket 执行 `sock.shutdown(socket.SHUT_RDWR)` 打断阻塞建连与握手。
     - **响应头与响应体读取阶段**：禁止 3xx 重定向（`NoResearchRedirect` 拒收后立即关闭，按可回退故障处理）；遇到 `HTTPError` 时仅提取状态码与 `Retry-After` 头并立即 `close()`，不读取可能慢速滴流或含敏感信息的错误正文；正常响应采用分块循环读取（如 `read1` 每次最多 64 KiB），每块前复核 `stopped`/`cancelled`/`remaining() <= 0` 并刷新 `sock.settimeout(remaining)`，同时强制原始响应体与 `_gunzip_limited(..., 512 * 1024)` 均不超过 512 KiB；服务端持续缓慢滴流越过绝对截止时，调用线程到点即触发 `stopped` + `sock.shutdown(socket.SHUT_RDWR)` 立即返回。

| 供应商 | 环境变量 | 请求方法与端点 | 认证请求头 | 核心请求参数 | 结果提取路径与字段映射 |
| --- | --- | --- | --- | --- | --- |
| `serper` | `SERPER_API_KEY` | `POST https://google.serper.dev/search` | `X-API-KEY` | `{"q": query, "num": 8}` | `organic[]`: `link`→`url`, `title`, `date`→`publishedDate`, `snippet` |
| `brave` | `BRAVE_SEARCH_API_KEY` | `GET https://api.search.brave.com/res/v1/web/search` | `X-Subscription-Token` | `?q=<query>&count=8` | `web.results[]`: `url`, `title`, `page_age`/`age`→`publishedDate`, `description`（缺失时拼接 `extra_snippets`）→`snippet` |
| `tavily` | `TAVILY_API_KEY` | `POST https://api.tavily.com/search` | `Authorization: Bearer <key>` | `{"query": query, "search_depth": "basic", "max_results": 8, "include_answer": false}` | `results[]`: `url`, `title`, `published_date`→`publishedDate`, `content`→`snippet` |
| `exa` | `EXA_API_KEY` | `POST https://api.exa.ai/search` | `x-api-key` | `{"query": query, "type": "auto", "numResults": 8, "contents": {"highlights": {"maxCharacters": 300}}}` | `results[]`: `url`, `title`, `publishedDate`, 拼接 `highlights[]`→`snippet` |

2. **统一返回契约与清洗规则**：

```json
{
  "results": [
    {
      "url": "https://docs.example.org/release",
      "title": "Release Notes",
      "publishedDate": "2026-10-01",
      "snippet": "Cleaned plain-text excerpt up to 300 characters."
    }
  ]
}
```

   - 单次最多返回 8 条；每条先经 `public_source_url()` 校验并去 fragment，过滤非法 URL、非字典项与规范化后重复的 URL。
   - `title`、`publishedDate`、`snippet` 统一清理控制字符（`[\x00-\x1f\x7f-\x9f]`）并折叠连续空白：`title` ≤ 300 字符、`publishedDate` ≤ 40 字符、`snippet` ≤ 300 字符，缺失统一返回空串 `""`。不另调任何模型生成摘要。
3. **错误分类、有界回退与进程内冷却**：
   - **参数错误（不回退、不冷却）**：本地校验空查询、超 512 字符或含控制字符时，在进入外部尝试前直接返回 HTTP 400（不扣预算）；若上游返回明显参数错误（HTTP 400/422），直接终止本次查询并返回报错，不继续回退，也不触发冷却。
   - **可回退故障（预算与总时限内顺位回退，每家每次最多 1 次）**：
     - 明确鉴权/额度故障（HTTP 401/402/403）→ 记录进程内供应商冷却（默认冷却窗口如 600 秒）后回退下一家；
     - 限流故障（HTTP 429）→ 优先解析响应头 `Retry-After`（兼容非负秒数与 HTTP-date，钳位到合理区间如 1–900 秒；缺失或非法时采用默认冷却如 60 秒）写入进程内冷却后回退下一家；
     - 超时、连接失败、HTTP 5xx、被拒重定向、响应超 512 KiB、非法 JSON 或缺少结果结构 → 回退下一家，不触发长冷却。
   - **正常空结果补查**：当某家正常返回 HTTP 200 但结果为空或过滤后无可用公开 HTTPS URL 时，**首家不触发冷却**；若本逻辑调用尚未执行过空结果补查，最多顺位补查下一家非冷却供应商 **1 次**。严格区分补查各分支的状态与缓存语义：
     1. **无其他已配置供应商**：确认正常空结果，复核未关闭/未取消/未超时后写入 `search_cache`，返回 HTTP 200 `{"results": []}`。
     2. **补查取得 ≥ 1 条有效公开 HTTPS URL**：复核未关闭/未取消/未超时后写入 `search_cache`，返回 HTTP 200 `{"results": [...]}`。
     3. **补查同样正常返回 HTTP 200 空结果**：双方均确认正常空结果（均不触发冷却），复核未关闭/未取消/未超时后写入 `search_cache`，返回 HTTP 200 `{"results": []}`。
     4. **补查返回明确参数错误（HTTP 400/422）**：立即终止并直接返回 HTTP 400 参数错误，不触发冷却，不降级为空成功，不写入 `search_cache`。
     5. **补查发生鉴权/额度/限流/超时/网络/5xx/非法响应等故障**：按规则对补查供应商记录冷却（401/402/403/429 含 `Retry-After`），保持最多补查 1 次即停（不继续扩散至第三家），**返回可辨识的失败状态（非 200 错误，按故障类别映射 429/502/504 并在错误消息中注明首家为空且补查失败）**，**绝不降级为空成功，绝不写入 `search_cache`**，以便同一查询在补查供应商恢复或冷却到期后可重试。
     6. **取消、会话关闭或总时限到期**（无论发生在首家后、补查前还是补查中）：**一律返回会话已关闭/取消（401）或超时（504）错误**，绝不降级为空成功，绝不写入 `search_cache`。
     7. **因其余供应商均处于冷却期或外部尝试预算耗尽而未发起补查**：不新增外部请求，返回首家正常空结果 `{"results": []}`，但**不写入 `search_cache`**（避免临时冷却或临时预算上限将未补查结果固化为会话空缓存）。
   - **冷却恢复与全冷却处理**：冷却状态仅存于进程内内存表（加锁，到期随下一次实际查询自动清除恢复，不启后台探活线程）。若发起查询时所有已配置供应商均处于冷却期，直接返回明确冷却/限流错误，不发出站请求，也不扣外部与逻辑额度。
4. **会话内轻量查询去重**：
   - 在 `ResearchSession` 维护本次会话的 `search_cache`，键为轻量规范化查询（去首尾空白并折叠连续空白，保留大小写、标点与语义原意）。
   - **仅缓存经提交前复核的有效非空结果与已确认的正常空结果**（无其他已配置供应商，或补查同样返回正常 HTTP 200 空结果）；任何失败、补查故障、参数错误、超时/取消或因冷却/外部预算跳过补查的结果均不写入缓存；命中缓存直接返回，不扣逻辑与外部尝试额度，即使预算耗尽仍可复用。

### 4.4 共享预算、单次 25 秒总时限与取消边界

1. **双层预算模型（search / fetch 严格分开计数）**：

| 预算维度 | `r1`（每会话独立） | `rev2`、`rev3`、`rev4`、`resume-r4`（每阶段共享） |
| --- | ---: | ---: |
| 宿主逻辑调用上限（`logical`） | search 12 / fetch 12 | search 4 / fetch 4 |
| 外部尝试上限（`external`） | search 18 / fetch 18 | search 6 / fetch 6 |

   - `ResearchSession.budget(logical_limit, external_limit)` 管理 `lock`、`remaining`（逻辑剩余，保持旧字段名兼容）、`external_remaining`（外部尝试剩余）与 `snapshots`（`fetch` 成功快照缓存）。
   - `Worker.run_stage()` 进入新阶段时重置 `self.revision_research = None`；同一修订阶段内的多命题补证、失败重试与额度暂停恢复共享同一份 `self.revision_research` 预算与快照缓存，但每次 `run_claude()` 仍签发独立的短效令牌并在退出时撤销。
2. **精确扣减规则**：
   - 参数/格式校验失败、会话已关闭/取消、缓存命中或全部搜索供应商处于冷却期时，均不进入外部尝试，**两类额度均不扣减**。
   - 合法且未命中缓存的请求进入外部尝试前，在锁内校验 `remaining[action] > 0` 且 `external_remaining[action] > 0`；任一为 0 则拒绝（HTTP 429，区分逻辑上限与外部尝试上限），不得新增外部请求。
   - 通过校验后一次性扣减 `remaining[action] -= 1`（内部回退不重复扣，最终失败不退回）；随后每次供应商调用或直连抓取发起前单独扣减 `external_remaining[action] -= 1`（包含失败与回退；直连内部 ≤ 3 跳重定向视为同一次直连尝试）。外部尝试减至 0 后立即停止后续回退。
3. **单次 25 秒总时限与并发/取消收口**：
   - 单次 `ResearchSession.request()` 计算 `req_deadline = min(time.monotonic() + 25.0, self.deadline)`，确保早于 CLI 30 秒超时返回明确结果且不超过阶段会话剩余时间。
   - 串行调用按 `req_deadline` 剩余时间动态分配：当后续仍有候选回退通道且外部预算允许时，为单次尝试设置合理上限以预留回退窗口（例如存在后续搜索引擎时单次不超过剩余时间的适当份额/上限；`fetch` 具备 Exa 回退时直连预留回退余量），最后一家通道可使用全部剩余时限。
   - **锁与 I/O 解耦及清理同步**：`ResearchSession.lock` 仅保护状态校验、预算扣减、缓存/统计更新与本地快照写盘（`safe_write`），绝不持锁阻塞网络 I/O；将 `cancelled = lambda: self.closed.is_set() or worker_cancel.is_set()` 传入全部出站 HTTP/直连调用。`Worker.run_claude()` 退出或取消时的 `cleanup_research()` 先立即执行 `research.closed.set()`（驱动在途 `_research_api_request()` 与 `_direct_fetch()` 在短轮询步长内中断 socket 或退出 DNS 等待），再进入 `with research.lock: pass` 做内存屏障同步，随后移除代理会话并删除令牌文件；这样既不被慢网络或阻塞 DNS 卡住，又确保在途或迟到结果绝无法在关闭后继续提交。
   - **迟到结果禁写盘**：在写入 `sota/sources/<sha256>.md` 与写入 `snapshots`/`search_cache` 之前，必须在 `self.lock` 内二次核验 `not self.closed.is_set()`、未取消且未超过 `req_deadline`/`self.deadline`；任一不满足立即丢弃结果并抛出关闭/超时错误，绝不落盘为成功快照或污染缓存；代理在截止前及时返回，早于 CLI 30 秒超时。

### 4.5 直连抓取优先、研究正文门槛与统一 256 KiB 快照兼容

1. **抓取顺序与不可绕过的安全边界**：
   - `fetch` 先校验 `public_source_url(value)`（HTTPS、默认端口 443、无凭据、公开 FQDN、去 fragment），再检查 `self.snapshots` 缓存；未命中且通过预算校验后，首选调用受控直连 `_direct_fetch(..., mode="research", deadline=direct_deadline, cancelled=is_cancelled, dns_slots=_RESEARCH_DNS_SLOTS)`（使用独立受限 DNS 槽位 `_RESEARCH_DNS_SLOTS`，避免研究场景不可中断 DNS 挤占资讯解读槽位，同时共享同一绝对截止与取消中断路径）。
   - 直连完全复用现有安全防护：URL 校验、`_start_interpretation_dns()` 槽位限制、`_resolve_public_ips()` 全量公网 IP 校验、`_PinnedHTTPSConnection` 钉 IP 建连与原域名 TLS/SNI 校验证书、最多 3 跳重定向且每跳重验、2 MiB 响应体与 2 MiB 流式 gzip 解压上限、白名单 `Content-Type`。
   - **禁止绕过的不变量**：新增 `ResearchSecurityError(ResearchError)` 明确区分“安全校验拒绝”（非法 URL、非公开/内网/回环/保留/元数据 IP、重定向落入非法地址或私有 IP）与“可回退的取文失败”（网络/TLS/超时、HTTP 4xx/5xx、空正文、反爬挑战、登录/付费墙、超 2 MiB 网页等）。凡遇到安全校验拒绝、会话取消/关闭、总时限到期或外部尝试预算耗尽，**立即终止并报错，严禁转交 Exa Contents 绕过**。
   - 仅当直连发生可回退取文失败、配置了 `EXA_API_KEY`、且外部尝试预算与剩余总时限充足时，才执行 1 次 Exa Contents 回退；Exa 返回的最终 URL 同样须通过 `public_source_url()` 校验，正文须通过研究有效性校验（若直连已确认 `access_limited=True` 且存在实质预览，继续复用 `_exa_adds_source_prose()` 防止 Exa 返回同一登录/付费墙截断预览）。
2. **研究正文有效性判定（与资讯解读解耦）**：
   - 保持 `validate_extracted_source()` 与 `_assess_extracted_source()` 在资讯解读路径的 400 字符与两段门槛、既有提取与报错文案完全不变。
   - 新增研究专用判定 `_assess_research_source(body_text, *, title="", visible_text="", access_text="")`：
     - 放行短版官方公告、单段 API 说明、简短发布说明等有效正文，**不套用 400 字符与两段门槛**；
     - 严拒空正文、纯空白、含 NUL 字符、剔除页眉/页脚/纯链接导航模板后无任何实质文本的空壳页；
     - 严拒明确反爬挑战（`_ANTIBOT`）及明确登录墙/付费墙截断（`_LOGINWALL`）。
   - 在 `extract_article_content()` 的研究调用路径中，避免因 `<article>`/`<main>` 短于 200 字符而被迫混入无关外层噪声，同时保留标题与访问控件文本提取供登录墙判定。
3. **统一快照写入、256 KiB UTF-8 上限与旧快照兼容**：
   - 直连与 Exa Contents 共用 `_write_research_snapshot(wd, requested_url, final_url, title, body, method, upstream_truncated)`，均写入 `sota/sources/<sha256>.md`，失败绝不写空快照。
   - **区分两层上限**：网络响应上限保持 2 MiB（直连）/ 512 KiB（Exa JSON）；最终写入磁盘的完整快照（**含头部、正文与截断标记的完整 UTF-8 字节**）严格受限于 `RESEARCH_SNAPSHOT_MAX_BYTES = 256 * 1024`（与终审 `research_snapshot_excerpts()` 读取上限一致）。超出时按合法 UTF-8 字符边界截断（长篇中文绝不出现半个多字节字符或损坏编码），先确定截断状态再拼接头部，保证最终 UTF-8 字节数 ≤ 256 KiB。
   - 统一快照头部格式与 `fetch` 返回元数据如下（`firstSourceLine` 动态按 `header.count("\n") + 1` 计算）：

```text
# 受控检索来源快照

请求 URL：<requested_url>
来源 URL：<final_url>
抓取时间（UTC）：<ISO-8601 UTC>
标题：<cleaned_title>
获取方式：direct（或 exa）
截断状态：未截断（或 已截断）
范围：<抓取通道说明>

<body...>
```

   - `fetch` 返回 JSON 保留全部既有字段（`url`、`title`、`fetchedAt`、`sha256`、`path`、`firstSourceLine`），增量提供 `requestedUrl`、`method`（`"direct"`/`"exa"`）与 `truncated`（布尔值）。
   - `research_snapshot_excerpts(wd, sources)` 升级元数据头读取逻辑：从 `lines[2]` 起读取至首个空行（上限 `lines[2:10]`），无缝兼容旧版 `# Exa 来源快照`（5 行元数据）与新版统一快照（7 行元数据）；继续保持整文件 SHA-256 篡改识别、行号范围校验、最多 8 处/每处 12 行与 1500 字符节选上限，未引用内容绝不整份送审。

### 4.6 凭据隔离与脱敏轻量统计

1. **凭据隔离加固**：
   - `discuss/worker.py`：将 `SERPER_API_KEY`、`BRAVE_SEARCH_API_KEY`、`TAVILY_API_KEY` 加入 `_WORKER_ONLY_ENV`（与 `EXA_API_KEY` 同级）；`stage_settings()` 同步过滤 `_WORKER_ONLY_ENV`，确保任何情况下都不会进入 `--settings` JSON 或子进程命令行。
   - `deploy/agent-launch.sh`：同步在顶部 `unset` 与 `/etc/ai-sota-discuss-agent.env` 的受保护变量白名单过滤中追加 `SERPER_API_KEY`、`BRAVE_SEARCH_API_KEY`、`TAVILY_API_KEY`，纵深防止配置误放导致凭据跨 UID 泄露。
2. **脱敏轻量统计与阶段日志输出**：
   - 在 `ResearchSession` 内部维护线程安全的纯数字/枚举统计对象，并结合 `Worker.run_claude()` 解析 `stream-json` 时对 Bash `tool_use` 命中 `detect_malformed_research_command()`（且配对 `tool_result` 为拒绝错误）的计数，汇总本次会话尝试的：
     - `search`：`logical`、`attempts`、`succeeded`、`fallbacks`、`cache_hits`、`format_rejected` 及按供应商枚举（`serper`/`brave`/`tavily`/`exa`）的 `attempts`/`succeeded`/`duration_ms`；
     - `fetch`：`logical`、`attempts`、`succeeded`、`fallbacks`、`cache_hits`、`format_rejected`、`snapshots`（成功写入的有效快照数）及按通道枚举（`direct`/`exa`）的 `attempts`/`succeeded`/`duration_ms`；
     - `format_rejected_other`（无法归入 `search`/`fetch` 的畸形 `--research` 调用）。
   - 阶段会话退出清理后，复用阶段日志（`log(...)` 与私有阶段日志）以及 `record_stage_usage()` 的后台内部动态输出单行脱敏摘要，示例格式：

```text
受控检索统计：search 逻辑=3 尝试=4 成功=3 回退=1 缓存=1 格式拒绝=1 [serper:2/1/420ms, brave:2/2/510ms]；fetch 逻辑=2 尝试=3 成功=2 回退=1 缓存=1 格式拒绝=0 快照=2 [direct:2/1/680ms, exa:1/1/930ms]
```

   - **严格约束**：统计仅含计数、固定枚举名与毫秒耗时，绝不记录查询词、URL、正文、API Key 或上游错误原文；统计汇总与日志输出全部包在独立异常保护内，统计失败绝不影响业务流程；原生 `WebSearch`/`WebFetch` 工具事件绝不计入受控检索统计。

### 4.7 需维护者确认的假设与决策点

1. **`RESEARCH_SEARCH_ORDER` 部分列举语义**：本方案约定 `RESEARCH_SEARCH_ORDER` 仅用于调整四家优先级（未列出的其余默认引擎按默认顺序排在末尾并仍参与回退），停用某家引擎通过移除或清空其 `*_API_KEY` 实现。若维护者希望 `RESEARCH_SEARCH_ORDER` 同时兼作“仅启用列表内引擎的白名单”，可在代码评审前确认。
2. **代理错误 HTTP 状态码细化**：本方案建议将 `/_research/*` 的错误状态码按类别细化（`400` 参数错误、`403` 安全拒绝、`429` 预算耗尽/冷却限流、`504` 超时、`502` 上游故障），并同步更新 `discuss/test_research_exa.py` 对应断言。若希望保持旧测试对预算耗尽返回 `502` 的断言，可改为统一 `502` + 细化 `error.type`（两种方式对宿主 `research_cli` 行为一致）。

## 5. 测试与验收

### 5.1 CI 自动测试项（完全离线，不依赖真实 Key）

| 对应 Issue 验收条件 | 新增 / 更新测试项 | 所在测试文件 | 核验要点 |
| --- | --- | --- | --- |
| 验收 1：ora1 `2>&1 \| head` 误用回放与非授权隔离 | 脱敏样例回放 `worker.py --research search '示例词' 2>&1 \| head -N`、重定向、链式、包装与多余参数经真实 `guard_bash_input()` 与 `research_cli()`；普通命令含 `--research` 文本不误拦；`r2`/Council 阶段无令牌与环境变量剥离 | `discuss/test_research_exa.py`、`discuss/test_worker.py` | 钩子返回 `deny` 与可纠错提示、无 `updatedInput`、零出站、零预算扣减；随后规范单条命令成功取回候选；Council 及非授权阶段零凭据 |
| 验收 2：四家单配、混配、全空与回退/冷却/空结果补查 | 本地回环/mock HTTP 覆盖 Serper、Brave、Tavily、Exa 逐一单独配置、混合配置 + `RESEARCH_SEARCH_ORDER`、全空配置；验证 8 条上限、控制字符清洗与 300 字符摘要、非法/重复 URL 过滤；无 Exa 时独立搜索 + 直连；401/402/403/429 冷却及 `Retry-After`（秒数与 HTTP-date）到期恢复；400 参数错直接报错；全失败有界退出。**重复查询与缓存断言**：首家空结果 + 补查 400 直接报错且不缓存；首家空结果 + 补查 401/429/5xx/超时返回可辨识非 200 失败、最多补查 1 次即停、不写成功缓存且恢复后同查询重试可成功；首家空结果 + 取消/总时限到期返回取消/超时错误且不降级空成功；双家均正常空结果才写空缓存并命中去重；其余供应商全冷却跳过补查时不固化空缓存 | `discuss/test_research_exa.py` | 行为逐项匹配契约；不并发扇出；无后台探活线程；四把 Key 均不出现在子进程环境、设置 JSON 与日志 |
| 验收 3：双层预算、25 秒共享时限、取消与脱敏统计 | 覆盖 `r1`（12/18）与 `rev2`/`rev3`/`rev4`/`resume-r4`（4/6）；验证修订第 5 次未缓存逻辑调用拒绝、内部回退至外部尝试上限（6/18）即停、重试与额度恢复不重置、缓存命中不扣两类额度且耗尽后可复用；本地回环慢速滴流响应服务端与 mock 阻塞 `socket.getaddrinfo`，验证四家 API 请求在解析、连接与读取阶段均遵守同一绝对截止（早于 CLI 30 秒等待及时返回）、总时限/取消到达立即停止后续回退、受限槽位防线程泄露且迟到唤醒后不再建连/不写缓存/不落盘快照；核对阶段日志脱敏统计计数与模拟调用次数一致、无查询/URL/密钥泄露、不混算原生工具 | `discuss/test_research_exa.py`、`discuss/test_worker.py` | 所有边界计数精确匹配；取消/超时后 `sota/sources/` 无迟到空/脏快照，`search_cache` 无失败污染 |
| 验收 4：直连优先、短正文放行、解读回归与快照兼容 | 短公告/单段 API 说明经研究直连成功写快照；资讯解读 `validate_extracted_source()`/`fetch_interpretation_source()` 400 字符/两段门槛不变；回归 SSRF（私网/回环/元数据 IP、非 HTTPS、重定向跳转内网）严禁回退 Exa；回归登录墙、反爬挑战、空正文与 2 MiB/gzip 炸弹；长篇中文（> 256 KiB UTF-8）按合法字符边界截断且整文件 ≤ 256 KiB；直连与 Exa 快照均可按行引用，`research_snapshot_excerpts()` 兼容旧版 `# Exa 来源快照` 与新版统一快照、识别篡改、未引用不整份送审 | `discuss/test_research_exa.py`、`discuss/test_interpretation.py` | 资讯解读原测试全绿；研究直连与 Exa 快照均通过完整行号核验与篡改检测 |
| 验收 5：全仓测试、隔离与文档版本同步 | 运行 `npm test`（含 Node 测试、`discuss/test_worker.py`、`discuss/test_discussion_compat.py`）、`python3 -m unittest discuss/test_research_exa.py discuss/test_interpretation.py` 及 `npm run check:sensitive`；核对 `deploy/agent-launch.sh` 过滤四把 Key | 全仓 `test/*.test.js`、`discuss/test_*.py` | 全仓 Node 与 Python 离线测试全部通过；文档、CHANGELOG 与版本号一致 |

### 5.2 部署前人工核验项（真实宿主与云凭据闭环）

> 提示维护者：以下检查项依赖服务器真实云凭据、真实 Claude Code 宿主与线上模型路由，CI 离线沙盒无法替代。请在部署前/部署后于 Issue #332 正文「维护者预核验」段以 Markdown 复选框逐项登记（未完成 `- [ ]`，完成后改为 `- [x]`），仅回填脱敏结果，不提交实际报告、查询内容或运行目录。

- [ ] **实机凭据配置与权限检查**
  - 环境：生产/预发讨论执行器服务器（`ai-sota-discuss.service`）。
  - 步骤：按需在 `/etc/ai-sota-discuss-research.env`（`root:root 0600`）配置至少一把已核对许可的搜索 Key（确认未写入 `/etc/ai-sota-discuss-agent.env`），在无在途议题时执行 `sudo systemctl daemon-reload && sudo systemctl restart ai-sota-discuss`。
  - 预期结果：服务正常启动；模型用户无法读取研究环境文件或环境变量。
- [ ] **真实宿主检索闭环验收（关单准绳）**
  - 环境：真实 Claude Code 宿主及当前线上模型路由（含原生 `WebSearch` 不可用的路由，如 OpenCode Go 或兼容路由）。
  - 步骤：提交一条需要核实公开事实的合成议题，运行至 `r1` 及终审：观察 `r1` 通过规范单条命令取得带 `snippet` 的候选、通过 `fetch` 打开一手原文并生成 `sota/sources/<sha256>.md`、宿主在 `research.md` 与送审证据中精确引用行号、终审收到对应 `research_snapshot_excerpts` 行段，并人工抽查该行段确能支持正文结论；核对阶段日志中的脱敏受控检索统计与实际路由。
  - 预期结果：即使原生 `WebSearch` 不可用，受控检索全链路独立闭环；阶段统计无查询词/URL/密钥泄露；终审收到的行段与一手原文一致且支撑结论。
- [ ] **双 Key 备用引擎切换核验（当服务器持有 ≥ 2 家有效 Key 时）**
  - 环境：同上，配置两把不同供应商的可用 Key。
  - 步骤：先验证首选引擎命中；随后在环境文件中停用/注释首选 Key 并重启空闲执行器，再次用合成议题触发检索。
  - 预期结果：备用引擎自动接手返回带摘要候选，阶段日志脱敏统计准确反映实际使用的供应商名称，无需人为耗尽付费额度。

## 6. 风险与回滚

| 失败模式 / 风险 | 影响 | 缓解措施 |
| --- | --- | --- |
| 钩子过度拦截普通 Bash 命令（例如 `grep --research` 或脚本文本） | 误阻断宿主正常文件操作或 Council 派发 | 仅在轻量词法分段后的命令执行位置识别 `worker.py --research`，不对参数文本或 heredoc 做全文子串匹配；单测覆盖常见负例 |
| 四家搜索上游字段变化或新增压缩/非标准日期格式 | 单家解析异常或返回乱码 | 严格类型校验 + 控制字符清理 + 缺失字段回退空串；响应解析异常按可回退故障处理，自动顺位切换下一家 |
| `_direct_fetch` 改动误伤资讯解读抓源门槛或超时行为 | 资讯解读放行模板壳或破坏现有测试 | 以显式 `mode="research"` 参数隔离新行为，默认参数与 `fetch_interpretation_source()` 保持 100% 兼容，并以 `discuss/test_interpretation.py` 回归门禁守底 |
| 迟到抓取响应在阶段退出后落盘或阻塞 DNS 耗尽线程 | 污染下一次尝试、产生悬空快照或拖垮清理 | 不可中断系统 DNS 经独立受限信号量槽位（`_RESEARCH_API_SLOTS`/`_RESEARCH_DNS_SLOTS`）隔离，取消/超时后立即脱离等待并由 socket shutdown 中断在途连接；落盘与写缓存前持 `research.lock` 复核 `closed`/取消/截止，迟到结果直接丢弃 |
| 上游供应商服务条款对摘要/正文缓存有限制 | 合规风险 | 运维侧按需启用已核对许可的 Key，快照仅保留在服务器私有议题归档目录，不公开发布整页快照 |

### 回滚边界与人工确认节点

- **代码与服务回滚**：本次不涉及数据库迁移、站点路由变更或讨论组锁定提交升级，回滚仅需在无在途议题时恢复上一版本执行器（`discuss/worker.py` 与 `deploy/agent-launch.sh`）并重启 `ai-sota-discuss.service`。
- **快照与数据兼容**：回滚到旧版执行器前，如在途议题已写入新版统一快照，其文件仍位于 `sota/sources/<sha256>.md` 且满足 SHA-256 绑定与 256 KiB 上限；仅当旧版 `research_snapshot_excerpts()` 按固定 `lines[2:7]` 读取新版 7 行头部时会少展示 2 行新增元信息（不影响正文行号定位与 SHA-256 校验）。
- **配置快速回退**：若某家搜索引擎在生产中出现异常或需停用，无需回滚代码，直接从 `/etc/ai-sota-discuss-research.env` 移除对应 Key 或调整 `RESEARCH_SEARCH_ORDER` 后在空闲时重启执行器即可。
- **需人工确认节点**：(1) 确认 §4.7 两项设计决策；(2) 代码 PR 人工合并；(3) 部署后由维护者配置真实 Key 并完成 §5.2 真实宿主检索闭环验收后方可关单。

## 7. 实施顺序

预计总改动量约 900–1,300 行（含代码、测试与文档），均集中在受控检索单一子系统内（`discuss/worker.py`、`deploy/agent-launch.sh`、Python 测试与文档）。**保留以下 4 个有序小步提交，统一合并为一份完整、自洽的代码 PR**，确保非 Exa 会话启用、四家搜索、直连优先抓取、256 KiB 统一快照、离线回归、`docs/discussion-worker.md`、`discuss/worker.py` `VERSION` 及项目版本号/`CHANGELOG.md` 同步交付。若后续因评审体量确需拆分，**每份可独立合并的 PR 均须具备完整自洽的可用能力、对应回归测试，并逐 PR 同步版本、`CHANGELOG.md` 与受影响文档**——尤其非 Exa 会话启用必须与直连抓取能力同时交付，严禁先开放缺少取文通道的非 Exa 研究入口。

1. **步骤 1：入口修复、凭据隔离与提示词更新**
   - 修改 `discuss/worker.py`（`_WORKER_ONLY_ENV`、`stage_settings()`、`detect_malformed_research_command()`、`guard_bash_input()`、`research_cli()`、`build_prompt()`、`run_claude()` 多 Key 启用）与 `deploy/agent-launch.sh`。
   - 补齐 ora1 `2>&1 | head` 回放、非授权阶段隔离与凭据不泄露单测。
2. **步骤 2：四家搜索适配、硬截止中断、有界回退与双层预算**
   - 实现 `load_research_config()`、`_research_api_request()`（含 `_RESEARCH_API_SLOTS`、解析/连接/读取硬截止与 socket 中断）、四家搜索适配与片段清洗、进程内冷却（含 `Retry-After`）、空结果 1 次补查与失败语义/缓存分离、会话内查询去重、双层预算（12/18 与 4/6）、锁与 I/O 解耦、取消/关闭中断与迟到不写盘。
   - 在 `discuss/test_research_exa.py` 补齐四家单配/混配/全空、冷却恢复、空结果补查失败不缓存/重试成功、慢响应/阻塞 DNS 硬截止中断、预算与取消回归。
3. **步骤 3：直连抓取优先、研究正文门槛、256 KiB 快照与脱敏统计**
   - 参数化 `_direct_fetch()`（新增 `mode="research"`、`deadline`、`dns_slots=_RESEARCH_DNS_SLOTS`、`ResearchSecurityError`），新增 `_assess_research_source()` 与统一 `_write_research_snapshot()`，升级 `research_snapshot_excerpts()` 兼容新旧快照，接入 `run_claude()`/`record_stage_usage()` 脱敏受控检索统计。
   - 回归 `discuss/test_interpretation.py`、`discuss/test_research_exa.py` 与 `discuss/test_worker.py`。
4. **步骤 4：文档、版本号与全仓校验收口**
   - 更新 `docs/discussion-worker.md`（同步项目版本基线 `v1.86.0` 与日期），将 `discuss/worker.py` `VERSION` 由 `1.19.0` 升至 `1.20.0`，同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md` 至 `v1.86.0`。
   - 运行全仓离线测试与提交前检查。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- **内部辅助函数拆分与签名**：四家搜索请求构造与响应解析是采用轻量表驱动映射还是四个短函数，以及 `ResearchCooldownStore` 的内部锁/字典结构，交由代码阶段按最简洁可读方式定型。
- **冷却与时间片具体默认常量**：401/402/403 默认冷却秒数（参考 600s）、429 无 `Retry-After` 默认冷却秒数（参考 60s）与 `Retry-After` 上下界钳位（参考 1–900s），以及 25 秒总时限内单次尝试预留回退余量的精确切分公式，在代码阶段配合超时单测敲定。
- **研究模式短文本抽取微调**：当 HTML 页面存在短 `<article>`/`<main>`（< 200 字符）时，是否优先采用非空 `article` 而非回退整页 `visible`，由代码阶段结合真实短公告/单段 API 说明样例单测确定，前提是不影响资讯解读默认路径。
- **非核心中文报错与日志文案**：钩子拒绝文案、CLI 缺失环境文案、冷却/预算报错具体措辞及阶段统计行字段分隔标点，在满足“可区分格式错误/未配置/额度用尽/上游故障且可纠正、完全脱敏”的前提下交由代码阶段定稿。
