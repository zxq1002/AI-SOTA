# OpenCode 原生席位按 Provider 查询订阅余量

> 版本 v1.63.5 · 更新日期 2026-12-13 · 状态：待实施

Relates to #228

## 1. 问题与目标

原生 OpenCode 的短请求能证明指定模型此刻可调用，后台发起手工额度刷新或翻译解读前仍无法判断账户的订阅余量。启用阶段范围预检时，兼容路由与原生席位还可能在锁定脚本里看到同一个余额入口。两者使用不同凭据来源，缺少账户一致性证据。

- 给后台「讨论执行器」阶段刷新、翻译解读单 Runner 定向预检（含后台刷新与任务启动）、开启 `PREFLIGHT_SCOPED=1` 的自动阶段预检接入同一原生 Provider 判定。Go 展示 5 小时、周、月的剩余百分比及可确认的重置时间，智谱个人版实测通过后展示 5 小时、周。
- 同一轮每个 Provider 最多一个用量 GET，每个受本需求处理的 Provider 最多一行摘要。每个实际模型及档位仍按定向短请求校验，明确限流可以由用量结果直接作不可用判定。使用率 80% 起提示风险，95% 起突出高风险，纯百分比 100% 也须执行短请求。
- 手工探测遵守现有 120 秒总截止（租约或自动复查临近时可更短），用量 HTTP 单次上限定为 10 秒。取消后丢弃本轮、回收模型子进程，保留上次有效快照。原生 Key、导出内容及上游原文留在模型 UID 内。

## 2. 范围与非目标

- **Slice 1，本期必须**。模型侧只读查询入口、Go 适配、三条路径、每轮缓存、判定与截断回归。智谱个人版在此切片沿用短请求，并明确显示「余量未知」。
- **Slice 2，本期目标**。仅在 §5.2 的服务器真实 Key 只读实测已通过并有脱敏记录后，才确定智谱适配的具体响应映射并进入实现。实测未通过或无法完成时，Slice 1 独立部署、验收，保留智谱短请求回退。
- 范围限于 `opencode-go` 和 BigModel CN `zhipuai-coding-plan` 个人订阅。不适配智谱 Team、国际站 `zai-coding-plan`、`opencode/*` Console 预算、DeepSeek/Google 等独立 Provider。不计算美元余额、请求次数、模型级配额或历史趋势，不加页面、配置开关、数据库迁移、长期查询进程或依赖。
- 兼容 Claude 路由保留独立账户检查；原生路径不读兼容凭据或余额文件，不从 `agent.env` 取 Provider Key。本期不改 Council 正式派发、来源与投票治理、站点协议、外部锁定脚本及发布回滚流程。发现存量问题记为 suggestion，另开独立 Issue。

## 3. 现状与约束

- `process_preflight_job()` 接受站点冻结的请求及绑定。它先确认租约，准备受调度器控制的任务根目录和 OpenCode v2 包装器，再确认租约并运行探测。巡检可动态收紧探测截止，另有既有回报截止。仅站点接受本轮结果后更新本地快照及序号。已有站点维护代次、管理员会话、CSRF、Origin、绑定匹配和旧心跳竞争规则沿用。
- `run_preflight()` 按实际阶段范围调用锁定脚本。当前 `get_opencode_seats_outside_route()` 依赖 Go 兼容路由且只取 Council 席位，不能覆盖无兼容路由、OpenCode 宿主及终审。现有自动补测发生在主预检可用或有风险之后，手工混合路径另行拆开原生席位。两者当前对补测风险与主结果的合并时机不同。
- `run_interpretation_preflight()` 使用冻结 Runner 生成席位计划，核对脚本判定里的范围、`seat_level`、机型和有效明细。合成席位计划可能使锁定脚本的「插件配置」项不可用，定向判断须看目标明细及真实结构校验，不能把整个脚本的退出码直接等同于目标席位的失败。真正的阶段配置检查仍由主预检负责。
- `fetch_opencode_balance()` 在调度器侧为兼容 Claude 查 Go，用随机命名的白名单余额快照给锁定脚本，阶段结束或失败后回收。现有 `parse_opencode_balance()` 也服务于阶段用量记录，其宽泛的状态集合不直接用于本需求的原生硬阻断。两条路径可以共享只读 HTTP 思路及固定 User-Agent，账户、缓存、结果生命周期各自独立。
- 生产默认由 `run_agent()` 经限定启动器切到模型用户 `AGENT_USER`（通常是 `aidg`），受 cgroup 管理。启动器会加载模型侧 `agent.env`，所以环境隔离必须在切换 UID 之后执行，沿用 `interpretation_agent_command()` 的启动后白名单。保留必要的模型 HOME、XDG、CLI PATH、证书及代理环境。OpenCode v2 的定向短请求使用 `--standalone`；手工刷新继续使用受保护的包装器。模型账号可读自身凭据，调度器与站点只使用限定字段。本期以单机自托管的防误关联和防外泄为界。
- 当前讨论组锁定提交是 `5b228194e990cb848513e4eb55d771062977d825`。核对 `discuss/discussion-group.lock`、`discuss/fixtures/discussion-group/` 及真实锁定脚本兼容测试。当前设计阶段未取得服务器智谱实测回执，也未在本工作区运行真实锁定脚本。窗口、鉴权及合成席位行为中需要实证的部分按下文门禁办理。

## 4. 方案设计

### 4.1 定位清单

| 仓库路径 | 已有入口或拟新增行为 | 对应测试路径 |
| --- | --- | --- |
| `discuss/model_capabilities.py` | 已有 `main()`、`inventory()`、`probe()`、`opencode_account()`；拟新增独立只读用量操作和 Provider 适配表 | `discuss/test_model_capabilities.py` |
| `discuss/worker.py` | 已有 `run_agent()`、`interpretation_agent_command()`、`quota_child_env()`、`fetch_opencode_balance()`、`_manual_http()`；拟新增原生用量调用、截止传播和结果校验 | `discuss/test_worker.py`、`discuss/test_compat_routes.py`、`test/discuss-isolation.sh`（既有回归） |
| `discuss/worker.py` | 已有 `process_preflight_job()`、`run_preflight()`、`preflight_scope()`、`council_seat_binding()`、`configured_seats()`、`get_opencode_seats_outside_route()`、`check_opencode_seats_outside_route()`、`manual_preflight_with_opencode_seats()`；拟按冻结阶段绑定复用逐席探测和合并 | `discuss/test_preflight_scope.py`、`discuss/test_compat_routes.py`、`discuss/test_discussion_compat.py` |
| `discuss/worker.py` | 已有 `run_interpretation_preflight()`、`build_interpretation_seats_config()`、`probe_opencode_seat()`、`opencode_probe_lines()`、`preflight_failure_category()`、`preflight_overall_category()`、`preflight_resume_at()`、`merge_preflight_snapshot()`、`_record_preflight_supplement()`；拟增加原生判定、结构化分类和有界明细 | `discuss/test_interpretation.py`、`discuss/test_worker.py`、`discuss/test_compat_routes.py`、`discuss/test_discussion_compat.py` |
| `src/routes/topics.js`、`src/services/worker-preflight.js`、`src/views/admin-topics.js` | 已有 `POST /admin/worker/preflight/refresh`、`GET /admin/worker/preflight`、`/internal/worker/preflight/{claim,lease,result}`、`stageTargetProviders()`、`compactWorkerPreflight()`、`boundResult()`、`preflightBlock()`；既有契约回归 | `test/worker-preflight.test.js`、`test/worker.test.js` |
| `deploy/agent-launch.sh`、`deploy/discuss-setup.sh`、`deploy/deploy.sh` | 已有模型侧限定启动及 worker/helper 一起安装、发布和回滚入口；核对与实机回归 | `test/discuss-isolation.sh`、`test/deploy-opencode.test.js`、`test/deployment-release.test.js` |

实施修改面为两份 Python 生产文件和上表现有相关测试，另按 §7 同步版本与文档。站点、启动器、部署脚本用于对照契约及验收。

### 4.2 模型侧只读查询与跨 UID 契约

1. 由 worker 通过现有 `MODEL_QUERY` 安装路径、`run_agent()` 和启动后过滤入口调用 `model_capabilities.py` 的专用只读操作。请求只传已确定的 Provider ID 和截止所需信息，先于现有登录盘点分派，避免触发 `inventory()`、模型验证或现有探测流程。缺省调用仍接受已有模型能力查询协议。适配表静态绑定 Provider 与固定 HTTPS GET，禁止跟随重定向，不接受模型配置提供的 URL。
2. 只在模型 UID 启动 `opencode auth export <provider>`，从导出结果挑选准确的 `active` 连接，取非空的 `value.key`，OAuth 兼容 `value.access`。非活动、环境连接、空值、多条 active 无法确认、格式不明或旧 CLI 不支持导出均退化为余量未知，继续短请求。导出与短请求使用同一模型 UID、同类受过滤的登录状态，避免当前 Provider 的 env Key、状态/用量文件、无关 `QUOTA_*` 或兼容账户覆盖。保持 OpenCode v1 的既有短请求方式和 v2 的独立运行方式。
3. 导出 stdout/stderr、请求头、HTTP 正文及异常原文只由模型侧在内存中处理。禁止把认证值放进父进程参数、环境、文件、例外信息及诊断。模型侧回传明确的 Provider、有限状态（正常、明确限流、认证受阻、未知）及受限原因枚举，窗口只含固定枚举、有限数字和经解析的重置时间。worker 校验请求/回执 Provider 一致、状态和窗口值有效、大小有界，再按自身固定词生成明细。超时异常里携带的部分 stdout/stderr、意外错误和上游返回的任意文本均不进入日志。
4. 原生短请求沿用锁定脚本的席位和机型校验，新增接入路径对外只保留经验证的判定字段和有界诊断。脚本诊断可能含上游原文，原生定向调用在模型侧用固定类别、认可的业务码和经解析的重置时间形成安全输出；临时原始诊断仅写模型 UID 私有目录，复用本轮回收路径，向共享产物区只写安全投影。复用当前解释器包装及模型 helper 承接必要的投影，避免把 Key 传回 worker 做替换，也避免新增常驻组件。兼容路由和非 OpenCode 的既有输出处理沿用。原生补测的审计记录使用清洗后的最终判定及可核对的席位身份，保持现有文件用途。
5. 单次 HTTP（含 DNS、连接、响应头、正文）采用 10 秒绝对上限并受本轮剩余预算裁剪。取 `_manual_http()` 的绝对截止、主动解除慢 I/O、有限读入思路，分块检查剩余时间，正常 JSON 设小而有限的响应上限（至多 1 MiB）；Go HTTP 错误用状态码分类，需解析的智谱业务错误体也受同一绝对截止。单独的模型子进程外层截止覆盖认证导出、查询和解析，可在慢 DNS/TLS、阻塞读或导出卡住时停止整个 cgroup。查询自身超时且整轮仍有效时走未知加短请求；整轮到期、租约失效、维护代次变化或取消则终止本轮。隔离无法复核沿用 `IsolationBroken` 暂停规则，禁止提交未回收进程的结果。

### 4.3 Provider 路由、窗口及适配门禁

- **按实际模型 ID 取命名空间**。优先使用派发用的完整 ID，只有短 ID 才按 `upstreamProviderId` 规范化。完整前缀与分栏矛盾时沿用绑定校验的拒绝规则，无可确定前缀时只使用原有定向探测，不猜账户。来源及投票治理字段 `originVendor`、`modelFamily`、`canonicalOriginKey` 不参与选择。因而 `opencode-go/glm-5.3` 和 `opencode-go/deepseek-v4.1-flash` 都查 Go；Go 和智谱的同名 `glm-5.4` 各读自身订阅。
- **Go**。GET `https://opencode.ai/zen/go/v1/usage`，沿用 Bearer、`Accept: application/json` 和 `User-Agent: ai-sota-worker/1.0`。读取 `usage.rolling/weekly/monthly` 中的 `percent` 与 `resetsAt`，显示剩余百分比为 `100 − 已用百分比`。仅接受可验证的非负有限数值，超出展示范围的已用率只在可信上游值允许时保留风险、剩余显示下限为 0；布尔、NaN、负数和任意字符串不当作正常数值。已确认的窗口可展示，缺失窗口标未知，无法取得有效窗口或明确限流证据时整个查询记未知。兼容路由的宽泛 `blocked/unavailable/error` 等状态不直接作为硬限流证据。
- **智谱个人版**。仅记录待验证对象 GET `https://open.bigmodel.cn/api/monitor/usage/quota/limit`。实测通过后以记录的认证头、响应 envelope、业务码及字段单位固化唯一生产行为。以实测确认为模型额度的 `TOKENS_LIMIT` / `CREDIT_LIMIT` 记录，`unit=3, number=5` 归 5 小时，`unit=6, number=1` 归周；`TIME_LIMIT` 过滤。仅 5 小时时显示 5 小时及「周余量未知」风险，缺少可用模型窗口时记未知；不推算月窗口。多条同窗且经实测确认均属模型额度时，展示最紧的有效限制及对应重置时间，只有可确认的明确限流记录参与硬阻断。响应业务错误先处理再看窗口，避免 `success:false` 被 HTTP 200 掩盖。生产实现排除 Team 的 `?type=2` 及组织/项目头、国际站和猜测性鉴权重试。未解锁前适配表只注册 Go，智谱继续短请求并显示未知。
- 缓存归一次本地预检尝试。以实际 Provider 缓存成功、未知、认证受阻与限流，每轮有多个同 Provider 席位时共享，无跨任务、跨轮、跨账户复用。自动等待醒来重查时重新导出活动凭据。取消和隔离异常不作为可缓存结果使用。用量查询失败不会阻止同轮为另一 Provider 查询，也不能替代任何其他 Provider 的短请求。

### 4.4 三条路径与状态提交

| 路径 | 范围与执行顺序 | 判定落点 |
| --- | --- | --- |
| 后台阶段手工刷新 | 沿 `process_preflight_job()` 的租约与冻结阶段；`council` 取宿主与 Council 席位，`write` 取宿主，`final` 取宿主与终审。仅当冻结目标含 OpenCode 才接入。先核对主预检的有效结构和其他目标，再按冻结原生绑定逐个定向检查。 | 合并后填充原 `checked` 和等级，提交已有 `/result`。有效的 level 1/2 是额度结果，取消、未完成、主预检结构失效沿既有丢弃/失败路径；站点接受前不改本地快照。手工不等待。 |
| 翻译解读单 Runner | 沿 `run_interpretation_preflight()` 的自动执行和手工刷新分支，仅检查冻结 Runner。规范化同一模型供席位计划、`OPENCODE_SPECS`、用量路由及实际短探测使用。在一次有效轮次里先取用量，再作模型校验。 | 对齐目标明细、临时 verdict、`snapshot`、实际继续/暂停动作。手工单 Runner 回填原 `bindingKey`、`bindingSummary`、`scopeKind`。自动按最终类别安排额度等待、环境暂停或暂态复查。 |
| 自动阶段 | `run_preflight()` 仅在原 `preflight_scope()` 已含 OpenCode 时采用同一原生列表和本轮缓存。含 Go 兼容路由时主检查只按自己的账户，原生定向探测不继承余额文件。无兼容路由时仍走 Provider 查询，避免延用旧补测入口的前置条件。 | 在放行、等待、更新心跳或留用阶段余额文件之前完成最终合并。未通过的轮次走原清理分支；按整体类别和现有复查节奏处理，原始锁定判定与最终合并审计可区分。`PREFLIGHT_SCOPED` 默认保持 `0`，未启用时沿用原调用。 |

范围取自同一个冻结执行图，复用 `council_seat_binding()` 和已有派发规范化。站点 `buildRunnerBinding()` 已为正常单 Runner 写入完整派发 ID；读取旧分栏快照时，预检和后续 `run_single_runner()` 应使用同一份规范化绑定，保持冻结绑定身份和站点 `bindingKey`。仅处理实际阶段适用的绑定。旧 protocol/rows 缺少可信原生绑定时保留既有脚本兼容路径。阶段的宿主或终审是 OpenCode 时也纳入，用途仅限预检。短请求至少覆盖每个不同的实际模型及档位；共享账户响应不能共享不同模型的可用性结论。

阶段原生路径复用已有「主预检加定向检查」结构。主脚本按其实际子范围核对返回 `providers`，最终 `checked` 对齐原目标；主结果已完成且格式正确时保留其他目标的等级，即使其额度已阻塞也可呈现本轮合法采集的原生结果。主预检未完成、范围不符或有真实配置/席位故障时原样阻断，禁止用查询通过冒充阶段可用。仅 OpenCode 目标时，自动阶段仍须执行真实阶段配置/席位门槛。优先在锁定脚本原有 `--no-probe` 契约下核验配置、席位和范围，再完成原生定向探测；其刻意不探测产生的占位额度不得进入最终等级。代码阶段先用真实锁定脚本证明这条组合保留结构门槛且无额外短请求。若该调用不能满足条件，沿用锁定阶段调用完成门槛及短请求，只复用能明确归到本轮冻结模型/档位、且来自原生账户的既有探测结果；仅对尚无可信结果的目标补测。拿不到可信结构时保持既有阻断。手工仅 OpenCode 可继续走已验证的定向分支，以冻结绑定和定向席位校验形成结果。

定向短请求继续核对实际范围、席位计划与规范化机型；按既有契约保留档位并测试 v1/v2 的真实派发参数。首次交付保守保留锁定短请求以复用这些校验，明确限流在账面已独立产生 quota level 2，短请求成功也不下调。若代码阶段能用真实锁定脚本验证一条无需真实短请求且仍完成全部必需结构校验的路径，可只在明确限流时采用该节省方式。主脚本的真实环境错误及短请求实际确认的 env 错误仍按现有优先级处理。

手工上下文透传 `deadline` 的可调用值和 `cancelled`，不能在探测开始时复制成可能过时的租约截止，也不能因进入逐席或 `return_raw` 再起预算。首次有效租约及就绪检查通过前不发用量请求；每次调用和最终结果接受前再次检查。调用耗时按上界预留回收时间，停止取回本轮迟到输出。回报使用现有独立保留时间，目录清理及隔离复核沿用既有机制。自动路径沿用 `PREFLIGHT_TIMEOUT_SEC` 和 `RECHECK_SEC`，在已分配的自动尝试预算内给新查询及后续短请求分配时间，不另开超时重试链或改变复查间隔。

### 4.5 分级、兼容解析与恢复时间

| 用量结果 | 单席短请求及最终判定 | 安全文案与结构化分类 |
| --- | --- | --- |
| 已明确 `rate-limited`（含同义规范拼写）、`limit_reached=true`、HTTP 402/429 | 用量结果独立产生 level 2。可在已有结构门槛已验证后跳过短请求；保留短请求时成功也不降级。 | `quota`，阻塞原因行带 `⛔` 和「额度限流」或「额度耗尽」。 |
| 已用率 ≥95%，无明确限流（含月 100%） | 先记 level 1，执行短请求。通过保留 level 1；认证/配置或额度失败升 level 2；暂态导致本轮未通过，按现有有界复查处理。 | 「额度接近/已达上限，短请求可用（可能走 Extra Usage）」仅在短请求成功后出现。百分比摘要不作为阻塞原因。 |
| 已用率 ≥80% 且 <95% | level 1 且短请求保留；短请求失败走既有分类。 | 「订阅余量偏低」。 |
| 窗口完整且全部 <80% | 短请求通过且无独立风险时 level 0，否则采用短请求结果。 | 展示剩余率与有效重置时间。 |
| 用量 HTTP 401/403（含 Cloudflare 403），或智谱实测确认的认证业务错误（验收覆盖 1001） | 查询态为 `env`，先记 level 1、余量未知，必须短请求。短请求有效则保留风险并继续；短请求也确认认证/配置错误才按 env level 2 暂停。若短请求本身明确额度或暂态失败，按该失败处置。 | 「用量接口认证失败，余量未知」；实际 env 阻塞另给「未登录」「认证失败」或「API Key」的固定诊断。 |
| 无 active、未启用智谱适配、未知业务错误、空/畸形 JSON、只有无关窗口、网络异常或查用量超时 | level 1 且短请求继续；按短请求决定是否升为 level 2。部分窗口有效时展示已知值，缺失项标未知风险。 | 查询诊断 `transient` 或定向的未支持原因；「余量未知」不冒充健康。 |

新内部结果保留查询诊断及最终阻塞分类的区别。`preflight_failure_category()` 优先采用可信内部分类，旧脚本与历史明细继续通过业务码和文案分类。整体仅汇总实际 level 2 项的阻塞证据，沿用 env > quota > transient；同一个 OpenCode 条目中不可用席和另一 Provider 的 level 1 认证提示共存时，风险提示不能把 quota 等待误判为 env 暂停。旧关键词回退对新聚合结果也须区分实际失败原因和辅助摘要，校验 `blocked_reason()`、`preflight_overall_category()`、`opencode_preflight_fatal()` 的相关调用点，不允许落回当前翻译解读把泛化「探测执行失败」直接当致命错误的路径。对已有业务码如 1309/1311、1305 和额度码保留分类优先级，不让新查询覆盖其已经确认的失败。

新 level 2 额度阻塞原因用 `⛔` 标记，只有可证实与该阻塞对应的重置时间可供 `preflight_resume_at()` 消费。支持同一 Provider 多窗口及多个 Provider 同时阻塞，全部有关重置可知时取其中最晚的真实时间，按现有复查上界安排；任何阻塞方时间未知时走既有周期复查。输出使用解析器支持的本地 `MM-DD HH:MM 重置` 或相对 `Resets in XhYm`。高使用率等非阻塞窗口的重置仅用于展示，即使同条目存在其他阻塞，仍不得被借作恢复时间。上线前覆盖跨日/跨年、未知与已知并存、保留原因被压缩的情况。内部判定基于完整的有效阻塞记录，避免依赖已为站点截断后的文本反推决策。

### 4.6 快照和截断

- 保持 `providers.OpenCode` 的 `level/label/lines`，取相关原生 Provider、实际短请求和合法主检查项存在的最高等级，再重算整体等级、结论和退出码。若主脚本返回 OpenCode 占位项或沿用兼容余额代判原生，先排除这部分映射再重算。真实兼容账户的等级保留在原检查项，不用原生可用结果覆盖。结构化分类仅用于本轮 worker 计算；构建现有快照及上报结果时显式投影允许字段，保留已有的 `checkedAt`、绑定与作用域字段。历史快照照常读取，未检查的条目及时间照常保留。
- 明细由 `opencode_probe_lines()` 的接入处统一合并。先放已验证的失败原因，再放每个 Provider 一行的短摘要，最后放一行可用席位合并说明。兼容 `base_lines` 同样按用途参与排序、稳定去重，独立账户语义保留；兼容成功长明细可压成简洁来源提示，不得挤占新摘要或看起来代表原生。摘要按 5 小时、周、月顺序简写窗口，例如「OpenCode Go｜5 小时剩 75% 12-13 18:00 重置；周剩 60% 12-14 08:00 重置；月剩 20% 01-01 08:00 重置」。短请求通过而有风险的席位可以出现在合并的「短请求可用」说明，等级仍为风险。
- Worker 在 `merge_preflight_snapshot()` 的 8 行、单行 300 字符限制之前完成排序、去重与归并。为本轮摘要预留行位；失败原因较多时，同 Provider 同类原因归并并保留真正阻塞的 Provider、类别与恢复信息，降级压缩可用席位及重复来源说明，完整的脱敏细节进既有审计。手工提交还有站点 `boundResult()` 的 4 行及 1,500 字节限制，心跳合并有 4,800 字节限制。常见两 Provider 混合场景将核心失败信息汇入前一到两行，让两条摘要进入前四行，行内优先保留关键字、窗口数值和恢复时间。按真实序列化及其他目标同时存在的预算测试，使目标回执实际可读；极端旧条目触发站点原有单行退化时优先保留核心阻塞原因，后台面板的合并快照与执行器审计保留其可承载的细节。站点字段、历史体积及限制沿用现值。

## 5. 测试与验收

### 5.1 CI 自动测试项

全部使用合成凭据、替身 CLI、受控本地 HTTP 响应、单调时钟或真实慢连接替身，禁止在线调用订阅端点。沿用 `test/worker.test.js` 的 Python 用例集合。定向运行 `python3 -m unittest discuss/test_model_capabilities.py discuss/test_worker.py discuss/test_preflight_scope.py discuss/test_compat_routes.py discuss/test_interpretation.py discuss/test_discussion_compat.py`，全量运行 `npm test`，并运行现有提交门禁 `npm run check:pre-merge`、`npm run check:sensitive`。有锁定仓库时运行 `DISCUSSION_GROUP_DIR=../AI-Discussion-Group npm test`，用替身 CLI 跑真实锁定脚本；无该仓库时 CI 使用既有锁定契约样本，真实脚本校验列为代码合并前证据。

| 切片与验收项 | 新增或更新的回归 |
| --- | --- |
| S1/A Go 活动凭据及窗口展示 | `discuss/test_model_capabilities.py` 验证仅 export 目标 Provider、active 的 key/access、忽略 inactive 和 env、导出无 active/格式错误/旧版本时无 HTTP 调用；核对 Go 方法、地址、认证、非默认 UA、拒绝重定向，5 小时/周/月的剩余率和重置时间清洗。 |
| S1/B 80/95/100 阈值及短请求 | `discuss/test_worker.py`、`discuss/test_interpretation.py` 核对阈值两侧和 Extra Usage，月 100% 仍调用短请求。通过保留 level 1；额度/环境失败 level 2；过载、超时等暂态走已有有界复查，不能直接作额度等待或永久环境暂停。 |
| S1/C 明确限流及恢复 | `discuss/test_worker.py`、`discuss/test_interpretation.py` 分别覆盖 `rate-limited`、真实布尔 `limit_reached`、HTTP 402/429，断言 level 2、`⛔` 与额度关键词；覆盖两种恢复格式、同条目多窗口、多 Provider、有效时间与无时间并存。高百分比窗口时间不得替代阻塞窗口时间。 |
| S1/D 查询失败与兼容分类 | `discuss/test_model_capabilities.py`、`discuss/test_worker.py`、`discuss/test_interpretation.py` 覆盖 401、403 含非 JSON WAF、空结构、解析错误、网络失败及短请求三类结局。查询 401/403 始终不跳过短请求；认证失败才 env 暂停，通过则 level 1。分别断言内部结构化与旧文案解析，并用「A 的 401 风险 + B 的 quota 阻塞」校验最终等待及文案。 |
| S1/E 路由、三路径和轮次缓存 | `discuss/test_preflight_scope.py`、`discuss/test_compat_routes.py`、`discuss/test_interpretation.py` 覆盖后台阶段和单 Runner，自动 scoped 开/关，Council 宿主及席位、撰修宿主、定稿宿主与终审、仅原生/带其他 Runner、有/无兼容路由，短 ID 与规范化冲突。同轮多个 Go 模型只 GET 一次，既有兼容账号独立查询，无余额文件或 Key 串用；`opencode-go/deepseek-v4.1-flash` 查 Go；下一轮、另一委托不复用旧值。断言定向模型与档位及 v2 独立运行。 |
| S1/F 合并与协议 | `discuss/test_compat_routes.py` 构造兼容 `base_lines`、多原生模型、混合失败和两条摘要（S1 可用智谱未知），核对去重、8 行排序、短行、最终 code、level、结论和审计对应。用 `test/worker-preflight.test.js` 穿过现有归一化、手工结果和心跳字节预算，检查摘要及失败事实在正常混合回执中不被裁掉、绑定及时间保留、旧快照仍可读。 |
| S1/G 截止、取消、清理和保密 | `discuss/test_worker.py`、`discuss/test_model_capabilities.py` 覆盖慢导出、慢头、滴流正文、错误正文、到期、租约收紧、在用量进程内取消与只读超时后的回退。用泄漏哨兵模拟 key/access、导出 stderr、HTTP 错误正文和短请求诊断回显，断言参数、传输、日志、心跳、额度快照、审计与共享产物均无原生 Key；模拟回收失败不发布，并跑原 cgroup 集成回归。 |
| S2/H 智谱响应与隔离 | 门禁通过后，`discuss/test_model_capabilities.py` 使用脱敏结构或等价合成数据，覆盖个人版真实认证格式、HTTP 401/业务 1001、200 且 `success:false`、空 `limits`、仅 5 小时、网络失败、单位及 `TIME_LIMIT` 排除。测试两个有效模型窗口、无月窗口、无 Team 或国际调用。`discuss/test_compat_routes.py`、`discuss/test_interpretation.py` 验证同名 `glm-5.4` Go/智谱分别显示、单 Provider 失败时另一个仍正常、查询 auth 失败后的短请求分岔。 |
| 共同契约与发布前检查 | `discuss/test_discussion_compat.py` 核对真实范围、席位计划、机型及合成插件项语义，验收主预检故障仍阻断。审核 diff 确认数据库、站点协议、锁定脚本、锁定提交和样本基线沿用，版本及文档成套更新。 |

### 5.2 合并前人工实机核验项

**智谱 Slice 2 的方案确认门禁。当前状态为未核实。** 维护者在服务器实际模型用户（默认 `aidg`）下，用已登录的 BigModel CN 个人套餐完成只读实测，再确认 §4.3 的智谱映射。使用与 worker 定向预检相同的 HOME/XDG 和启动后白名单；由该 UID 内的一次性私有核验过程捕获 `opencode auth export zhipuai-coding-plan`，仅用 active 存储凭据对固定地址发 GET。关闭 shell trace，Key 不进入命令行、工具回执、审计、截图或评审材料；验证结束只留脱敏事实。先依账号现有接入资料选认证格式，核验时可独立比较 Bearer 与裸 Key 的真实行为，生产只采用成功且明确得到验证的一种形式。

- 通过证据包括服务器环境类型、模型 UID 与 CLI 版本、CN 个人套餐确认、请求方法及区域、成功 HTTP 状态与认证头形式、`success/code` 的位置和类型、`limits` 和窗口字段、重置单位、真实成功样本对应的 5 小时/周解释。用独立的受控无效认证或已获得的脱敏业务错误响应确认 HTTP 状态及 1001/其他失败语义，不消耗模型调用、不改真实账号状态。记录可观察到的 HTTP 200 业务错误形态，补齐足以区分认证失败和未知错误的证据。记录不得含账号标识、Authorization 值或原始响应。
- 若服务器无模型用户权限、无 active 个人套餐、地区不符、失败语义或关键字段仍有歧义，该门禁继续未通过。交付 Go，智谱继续短请求及「余量未知」。维护者将已有脱敏证据补入代码评审材料后再放行 Slice 2，不以公开网页、某个客户端的推测或本地 mock 取代服务器实测。

**Go 与三路径封闭验收。** 在与生产同 UID 分离、cgroup、CLI 登录和锁定脚本的服务器验收环境安装候选 worker/helper。核对 Go 真实 CLI 活动账号可用且余额读接口只读，后台阶段刷新显示 `opencode-go/glm-5.3` 的三窗口，换 `opencode-go/deepseek-v4.1-flash` 仍显示同 Go 订阅。用共同配置分别走后台讨论阶段、单 Runner 解读、scoped 自动阶段。确认兼容 Claude 以另一个独立凭据查询并标识来源；Slice 2 放行后追加同名 GLM 双 Provider 检查。启用受控慢响应、失联和取消夹具核对从领取到探测结束的总预算、未提交部分结果、任务根目录与 cgroup 回收；硬限流和 401/403 可用受控响应复现，不主动耗尽生产额度。取证仅保留版本、选中的冻结模型、脱敏明细、耗时、分类及是否回收。

**固定界面和有限规模。** 合并前从后台检查现有列表与 Runner 下拉在现有桌面、窄屏视口中的长摘要、失败原因、刷新时间与绑定切换；可用 Headless Chrome 做两视口冒烟，保持现有组件。无独立 UI 变更或超大数据量基准门禁，体积压力用 §5.1 的多席位、旧快照与既有字节限制夹具核验。测试真实云凭据的部分由前两项承担。

**上线验收。** 按 `docs/deployment.md` 的讨论组配套升级流程确认无在途议题、进入维护、留存组件和数据库备份，完成现有发布路径上的真实执行器部署。核对新 worker 及 helper 已安装、服务及就绪心跳、锁定提交、手工刷新、自动 scoped/单 Runner 封闭场景及隔离清理。上线验收留可查的脱敏记录，通过后依维护归属及代次解除维护；部署失败保持维护及 Issue 打开。Go 单测通过不能替代真实部署。

## 6. 风险与回滚

| 风险 | 处置与观测 |
| --- | --- |
| 上游变更、Cloudflare、老 CLI 无导出、失去 active 账号或导出只能拿到 env 连接 | 明确余量未知和风险，走定向短请求。401/403 的认证文案供管理员排查，短请求能用时不暂停。Go 的 UA 与兼容账户行为回归独立核验。 |
| 纯高使用率误阻断、部分窗口时间伪造恢复、另一 Provider 认证提示盖过额度阻塞 | 仅明确限流直接建立额度阻塞。完成短请求后再合并证据和等级，恢复时间按实际阻塞记录，完整分类保留到执行决策之后。 |
| 包装器、租约或 cgroup 不可靠 | 模型进程与产物按原规则中止和清理；取消不提交新快照，隔离无法确认时继续暂停领取。监控确认没有迟到写入和跨轮结果。 |
| 启动后环境串账、秘密回显或诊断爆量 | 用模型侧白名单及固定目标约束请求。无密钥输出、固定原因、有限字段和响应上限同时核验。泄漏哨兵用例失败、上线后观察到原生凭据外泄或账户归属错误时停止发布并按现有安全运维处理。 |

回滚按 `docs/deployment.md` 的讨论组配套回退执行。保持维护、确认无在途并停止 worker，从发布归档恢复匹配版本的站点和执行组件（至少 `worker.py`、`model_capabilities.py` 及配套安装摘要、服务和锁定脚本副本）。原 `./deploy/deploy.sh rollback` 仍依目标组件摘要与数据库兼容性判断；摘要不符或缺失时依既有人工整包恢复步骤。无本需求的迁移、业务记录删除或凭据迁移，旧版可继续读取现有额度快照。恢复后验证正常心跳、短请求、账号归属及锁定提交，用一次新刷新替换旧显示，再恢复领取。若只需撤回 Slice 2，可恢复或发布已通过验收的 Slice 1 配套版本，使智谱恢复未知和短请求，Go 仍可查询。

### 需维护者确认的假设与决策点

- 权限层面假设服务器的现有模型 UID 能以受过滤的环境访问 Go，以及在个人套餐配置后访问 BigModel CN。维护者提供智谱实测脱敏记录和云上部署窗口。当前未发现可核实的服务器个人套餐实测结果，智谱字段映射仍待该记录确认。
- 自动 scoped 依据原冻结执行图；仅 OpenCode 阶段的结构门槛、努力档位在真实锁定脚本下的覆盖、已有主预检的兼容余额行为须由代码阶段在锁定提交上验证。若脚本契约无法为定向结果提供足够证据，维持既有阻断，由维护者确认如何在本范围内完成该场景；不改锁定文件或外部脚本。
- 第一个功能版本预计项目 `v1.64.0`、worker `1.17.0`，以代码合入时基线为准；两个切片不同批次各按功能升位。Slice 1 达成且 Slice 2 门禁未过时，发布记录明确当前生产能力与智谱未知回退，由维护者确认后续实测及关联 Issue 的发布验收安排。

## 7. 实施顺序

1. **Slice 1，Go 单独可交付**。先以合成凭据跑通模型侧只读操作、清洗契约与截止，然后接入单 Runner，再复用到手工阶段和 scoped 自动阶段。按 §5.1 从正常路径和阻塞路径各跑一次端到端，并核对只含 OpenCode、兼容混用与主预检结构失败。完成文档版本同步、锁定契约回归、双审与真实部署验收。
2. **Slice 2，实测门禁独立通过后提交**。维护者先确认 §5.2 的脱敏证据，再实现智谱个人版适配及回归，使用已有缓存、判定和渲染。分别复查 Go 单独、智谱单独、同模型混用和一路失败，完成对应版本、文档及部署验收。无门禁结果时维持 Slice 1 行为。
3. 代码阶段按合并时基线同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`，提升 `discuss/worker.py` 的 `VERSION` 并在 CHANGELOG 记录。同步 `docs/discussion-worker.md` 的预检、CLI 登录和安全边界，以及 `docs/discussion-model-settings.md` 的多 Provider 余量说明。仅为实际内容改动的 `docs/*.md` 更新版本基线和日期。预计两切片可各在单个小 Code PR 内评审；若 Slice 1 接近 1,500 行，优先拆成可独立合入且能单测的「模型侧 Go 查询操作」与「三路径接入及端到端验收」两步，各控制在 800–1,000 行，加上条件性智谱 PR 共 2–3 个。每个可发布切片独立做相应核验。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- 模型侧私有请求/结果传输的辅助函数名、字段落位、局部缓存容器及安全诊断的复用方式；保持操作独立、期限与结果投影一致即可。
- 复用 HTTP 实现或采用等价的模型侧有限读取，在本地慢 DNS、慢响应头、滴流、取消与 cgroup 回收测试上定夺。跨任务状态和额外重试无需求。
- 按真实锁定脚本选择仅 OpenCode 阶段的结构核验组合，决定明确限流时是否能安全省略短请求；须有同样的冻结绑定及席位验证证据。
- 根据站点真实序列化结果微调短摘要、百分比精度和失败归并措辞；80/95 阈值、原业务分类及旧重置格式保持验收口径。智谱鉴权和真实响应映射属于 Slice 2 门禁，不能当成可猜测的局部实现选择。

## 9. 路径反查

- **正常路径**。冻结手工 Council 目标包含 `opencode-go/glm-5.3` 和 `opencode-go/deepseek-v4.1-flash` → 首次租约验证和包装器准备 → 再确认后执行主预检 → 模型侧按 Go 导出活动凭据并发出一次只读 GET → 两个实际模型分别通过短请求 → 合成 Go 单行摘要及可用席位行 → 按现有租约与代次提交 → 回执确认后更新本地快照并收尾。旧分支在缺少兼容路由时只走脚本，代码阶段须核验该场景确实发出一次原生用量 GET，且没有额外真实短请求。
- **阻塞路径**。scoped 自动阶段含 Go 与智谱，实际结构校验通过 → Go 返回 429 且无有效重置，智谱查询认证受阻但短请求通过（Slice 1 对应智谱余量未知且短请求通过）→ Go 为 quota level 2，智谱为 level 1，按顺序保留 Go 的 `⛔` 失败原因及两条摘要 → 先写最终合并审计与快照，再按现有周期等待并清理未获放行的文件 → 复查新一轮重新查询。旧聚合有仅保留失败探测或按整个 OpenCode 条目文本重新分类的风险，须验证智谱风险提示不把 Go 等待改为 env 暂停。若相邻分支是租约失效或取消，回收后沿原路径丢弃本轮，不提交快照。
