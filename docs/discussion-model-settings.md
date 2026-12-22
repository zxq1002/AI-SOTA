# 讨论组模型设置

> 版本 v1.75.0 · 更新日期 2026-12-22 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

本功能按模型配置方案 v1.2 及七角色解耦方案（Protocol v2）实施。入口：后台「设置 → 讨论组模型」。支持阶段宿主（`host`）、五个 Council 席位（主主持、质疑、顾问、核验、第二主持）与独立 Codex 终审（`final-review`）独立配置执行器（`claude`、`codex`、`agy`、`opencode`）、模型 ID 与思考强度，并支持已登记的 Claude 兼容路由（默认路由定义见 `discuss/claude-routes.default.json`，服务器权威路由表 `/etc/ai-sota-routes.json` 权限 `0644`、长期密钥 `/etc/ai-sota-routes.secrets.json` 权限 `0600`）。persona、职责和通过门槛固定。

> 部署升级时，`/etc/ai-sota-routes.json` 会增量合并随包默认：缺失路由自动追加；已登记路由的模型映射、`version` 与 `name` 按包内定义同步（运维自定义的模型映射会被覆盖，`credentialRef` 与额外私有模型保留）。`endpoint` 仅在现有值仍是随包曾发布的官方默认端点时自动升级（如 OpenCode 的 `/inference/anthropic`、`/inference/go` → `/inference/go/anthropic`）；自定义网关端点保留并打印告警，需人工确认。升级前保存的配置若内嵌旧模型映射，会被校验隔离并回落到默认基线，需在后台重新选择路由与席位；随包路由的 `version` 在模型映射变更时递增。

> Anthropic 兼容路由可用于阶段宿主和 Council 中使用 Claude Code 的席位。Council 兼容调用由 worker 在独立的系统用户和进程组中启动。宿主只能提交提示并读取输出，模型短效凭据只交给独立席位进程。缺少隔离或票源证据时执行器拒绝采纳。兼容席位无本机工具，需用 `--context-file` 提供可引用材料。

### 票源证据与执行器差异

Claude 兼容席位（`runnerType=claude` + 已登记兼容路由）由 worker 的回环代理派发：每次调用签发短效令牌，逐请求记录 `requestModel`/`actualModel`/`expectedModel`、`routeId`/`routeRevision`、端点、`canonicalOriginKey` 与响应 SHA-256；`validate_council_evidence` 校验证据序号完整、字段与冻结调用一致、200 响应 `modelVerified` 且实际模型与登记映射一致，并把席位产物哈希与这些记录绑定，最终写入 `verdict.json` 的 `seat_origin_proofs`。上游模型不符、证据缺失或产物被替换会直接使该席位调用失败；主主持走兼容路由时，最终综合稿也按同一产物哈希校验。

`codex`、`agy`、`opencode` 席位由插件/CLI 原生派发，不经过该回环代理：worker 不校验上游响应证据与产物哈希，`seat_origin_proofs` 也不包含这些席位，模型身份由插件与 CLI 自报。插件侧的引文 grounding、投票解析、必需交付，以及配置层的厂商/模型家族独立性与法定人数仍然生效。

因此，把席位从 Claude 兼容路由改为 opencode 不会改变 `votingPolicy` 或通过门槛（非 `anthropic:claude` 来源仍是 `ordinary_required`），但会失去运行时的模型身份与产物来源证明。核验席的职责是核查证据，建议保留 Claude 兼容路由；确需切换时，应在验收中确认插件日志、席位产物与用量记录足以支撑事后审计。

兼容核验席保留普通票和必需交付。终稿须以完整异议 ID 申报 `FIX` 或 `REBUTTAL`，同时注明终稿位置和依据。终审读取 worker 锁定的核验原文和处置申报，逐项裁决。遗漏、重复、未知 ID、类别不符或任一驳回都会阻断放行。

### 运行与计费边界

兼容席位沿用项目冻结的 Claude 席位超时，默认 900 秒；派发器、短效凭据和控制请求按同一预算运行，并为返回和回收留出余量。用量直接取独立席位 CLI 的结果记录，进入 `sota/usage`。CLI 返回金额仅供参考，第三方实际费用以上游账单为准。插件的 `--max-cost` 仅覆盖插件直接调用的席位，不能作为兼容席位的硬费用上限。

终审材料 `council.md` 保留综合稿的 Markdown 换行，并附上表决和票源摘要，并随终稿一起核对和记录摘要。终审需核实终稿采纳或调整讨论结论的依据。宿主受信任，原生席位归档、summary 和运行参数仍由宿主提供，投票辅助判断，最终发布由人决定。

当前站点保存候选配置时将字段归一化为 `runnerType`、`modelId` 与 `upstreamProviderId`。worker 对旧冻结席位中的字段别名保留兼容读取。

Council 席位使用原生 OpenCode Go 时，选择 `opencode` 执行器，模型填目录里的完整 ID，例如 `opencode-go/glm-5.3` 或 `opencode-go/deepseek-v4.1-flash`，上游 Provider 留空或填 `opencode-go`。分栏填写短模型 ID 和 `opencode-go` 也会保存为同一个完整模型 ID，供目录核对、短请求校验和正式派发使用。来源仍按真实厂商和模型家族判定，例如 `zhipu:glm`、`deepseek:deepseek`。目录列出模型后仍须通过现有账号和强度校验。

GLM Coding Plan（智谱官方订阅）同样经 `opencode` 执行器接入：OpenCode 内置提供方 `zhipuai-coding-plan`，在服务器上以模型用户运行 `opencode auth login` 并选择 Zhipu AI Coding Plan 后，目录会列出 `zhipuai-coding-plan/glm-5.4`、`zhipuai-coding-plan/glm-5.3` 与 `zhipuai-coding-plan/glm-5.3-flash`。绑定到哪个席位由本页维护，代码不固定席位；模型可填完整 ID，或分栏填写短模型 ID 与上游 `zhipuai-coding-plan`，保存时统一为完整 ID。来源记为 `zhipu:glm`，核验席使用该来源时投票策略为 `ordinary_required`。OpenCode 文本目录当前未列出这些模型的思考档位；目录未提供档位时思考强度留空（不传档位参数），目录提供后可按目录选择；按量计费的 `zhipuai` 提供方不在准入名单内。它与 OpenCode Go 席位一样由插件原生派发，没有运行时票源证据。执行器 1.17.0 起 OpenCode Go 席位会在预检时按 Provider 查询 5 小时/周/月剩余百分比与重置时间；智谱 BigModel 个人版用量接口尚未通过服务器真实 Key 只读实测门禁，本期不启用适配，仍以每个阶段前的真实短请求为准并显示「余量未知」，不得用 Go 额度顶替。同一 Provider 每轮预检最多查询一次，多个席位共享结果。翻译解读审批页的 OpenCode Runner 沿用生效配置中 OpenCode 席位的绑定，席位绑定 GLM 后即可选为单 Runner。没有 OpenCode 席位时，审批页优先使用 OpenCode 自身 `debug config` 解析出的生效 `model`（覆盖 JSONC、父目录/.opencode 等 CLI 配置规则）；未配置时使用 `~/.local/state/opencode/model.json` 的最近选择。v1 CLI 不解析显式配置，沿用状态回退。模型不在当前目录时回退目录首条；思考档位只在目录明确声明支持时采用，目录未提供则不传历史档位，避免预检未覆盖的模型与档位组合进入正式执行。

OpenCode 可以同时登录多个提供方，例如 OpenCode Go 订阅与 GLM Coding Plan 订阅并存：同一配置里可以混用两家的模型，席位按完整模型 ID 的命名空间各走各的提供方，账号面板同时列出两个订阅。Claude 执行器的兼容路由（`route-deepseek-compat`、`route-opencode-compat`）不受以上接入影响，仍按路由登记表解析来源，别名机型记作登记的真实来源；来源收紧只针对不带路由的 Claude 原生直连绑定与 Codex 执行器。所有实际参与调用的角色（宿主、五个 Council 席位与独立终审，含非投票主持）都必须来源经过审核；独立终审还必须是 `openai:gpt`，经 Codex 配置换成其他厂商端点的模型判为未知来源，禁止保存、校验和激活；v1 兼容配置同样执行来源准入。按范围检查时，Claude 席位走 OpenCode Go 兼容路由而同配置另有 OpenCode 席位，讨论预检会对每个席位单独做一次短请求探测，见[讨论执行器](discussion-worker.md)。手工额度检查在该组合下同样把 OpenCode 席位与兼容路由分开检查，不再报错。

## 保存与校验

保存产生随机版本并进入待校验，不覆盖当前有效配置。执行器空闲时领取校验任务：先读取实际运行账号的模型目录与支持强度，目录接口缺失、字段不足或只能证明客户端支持时才发送短请求。模型列表明确未包含目标（账号范围）或明确不支持所选强度时直接拒绝。Claude 的客户端目录即使在未登录时也可能返回，不能单独证明账号权限。Antigravity 目录暂按客户端能力信息处理：无论是否列出目标模型，都不能单凭目录确认套餐授权，须经短请求验证；明确不支持的强度仍直接拒绝。OpenCode v2 的短请求使用 `opencode run --standalone` 启动独立服务：执行器运行在 `PrivateTmp` 命名空间，常驻 `opencode serve --service` 看不到本次校验的临时 cwd，否则会稳定返回 `Location not found` 并误判配置不可用。

后台区分「目录核对」和「短请求验证」，并显示校验时间。通过只代表当时的检查结果，不保证未来额度、容量或授权；正式运行仍有额度预检和结果核对。所有可调角色通过才激活；失败保持原有效配置。失败、未知、超时不作可用处理，不自动改模型或降低强度。

校验任务绑定版本和随机租约；晚到、过期或被新保存替代的结果拒绝采用。旧执行器或过期心跳不能保存新配置；存在动态有效配置时，旧执行器不能领取议题。恢复默认同样创建新版本、校验后生效。修改与激活进入后台操作记录。

主主持只读约束仅适用于 Protocol v1：保存新配置时按当前部署默认值执行，部署默认变化后后台提示，重新保存并校验才采用新默认。Protocol v2 的主持（host）与主主持席位可独立配置，部署默认值只作为新配置初始值，不对已激活配置提示“已变化”；已开始议题仍使用冻结快照。

## 议题快照与恢复

首次领取新议题时，在同一数据库事务内把有效配置写入 `topic_model_configs`（迁移 v20），并同时绑定议题 ID 与公开标识；删除议题时级联删除，编号复用不会串题。重启、额度等待及重新排队仍读取同一快照。

执行器将模型字段与 root 所有的 `council-seats.default.json` 中默认职责合并。内容寻址的只读快照位于 `/var/lib/ai-sota-models`，与持有令牌的私有状态目录分离；模型用户只读，不能改写父目录。阶段会话通过启动设置取得快照路径；独立预检显式传 `--seats-config`，正式 council 入口从相同来源建立本轮归档。采用阶段结果前，执行器核对归档配置和席位计划与冻结快照一致。

升级前已开始的议题，没有数据库快照时，执行器仅从 `runs/rN-序号/config/council-seats.json` 恢复一致的五席配置；历史终审沿用旧约定的 gpt-6.1-sol/high。归档缺失、不一致或不满足当前固定职责时暂停，须管理员核对旧产物后恢复，不能无提示套用新默认配置。其余旧布局需人工整理证据，不能自动猜测。

终审入口显式接收冻结的模型与强度，仍经 root 所有的只读脚本、独立 cgroup 和 read-only 沙箱执行。材料完整读取、严格表决与最终稿摘要核对规则保持不变。

用量席位名称按冻结清单标注。同一家两席使用相同模型时仍合并标注，不声称已经精确拆分；新模型没有价格记录时只显示 token，不能套用其他模型单价。关于页只读取生效配置（不读取待校验的 `pending` 配置），按配置内容判断默认或通用文案，优先采用目录显示名（缺失时使用默认友好名称或模型 ID），思考强度用中文展示，`effort` 为空时省略推理强度行。五个 Council 席位卡片的提供方名称与配色按生效 Runner 映射（Claude、Codex、Antigravity、OpenCode），投票策略标签按 `council.seats[].votingPolicy` 统一显示为 `不计票`、`强表决`、`普通票·可选`、`普通票·必需交付`，受策略影响的核验席描述、运行机制、导语与页脚按生效策略或通用口径展示，分别表述强表决阻塞项须逐条闭环、普通核验席必须提交有效产物且缺席不能通过、普通异议须逐项修复或有据驳回并由终审核销（仅有普通异议且条件满足时可跳过第 4 轮），不把必需交付写成可驳回的异议对象。关于页另设独立「执行角色」区，从 `host`/`finalReview.bindingRef` 读取对应 `bindings` 展示阶段宿主与独立终审的 Runner、模型、思考强度与固定职责；Protocol v1 或缺少 `bindings` 时安全回退，不把二者计入五席投票角色。关于页刻度盘为静态品牌插图，不随后台模型配置联动。历史议题以其运行快照为准。

## 账号、认证及 GCP

账号信息通过隔离启动器以模型用户读取，站点只保存白名单字段，凭据不进入心跳、校验结果或审计。Codex 使用 account/read 与 model/list；Claude 使用初始化元数据与 auth status（使用兼容路由时官方登录状态不适用，执行器按冻结配置校验路由凭据）；Antigravity 使用 `agy models`，实机 `agy 1.5.9` 没有账号、认证或计费查询子命令，后台把账号与套餐显示为“CLI 不提供”，只有服务器以 Google Cloud ADC 认证时才显示认证方式、计费方式、Cloud 项目与区域。兼容路由生效时，提供方账号区块显示生效路由；存在尚未生效的待校验配置时标注“待校验配置路由（尚未生效）”，不冒充当前实际生效版本，已通过并激活的配置仍显示生效路由；不采集路由账号与计费，逐角色路由与上游模型见上方配置。同一配置的 Claude 执行器席位必须使用同一路由，不能混用官方直连与兼容路由。OpenCode 使用 `opencode auth list --format json` 读取已配置集成与凭据方式（不读取凭据内容）：账号显示集成名称，认证显示 API Key/OAuth/环境变量；存在 OpenCode Go 集成时套餐显示订阅（等级 Go/Plus/Teams 由 CLI 未提供），存在 OpenCode Console 集成时显示按量计费，存在 Zhipu AI Coding Plan 集成时显示 GLM Coding Plan 订阅（等级未提供）；无连接时显示“未登录或未配置”。宿主未固定模型或未报告强度时同样显示未知，不根据模型名称推断套餐。账号或认证环境变化只比较当前配置实际使用的提供方；新增未使用的订阅/账号不会暂停既有配置，实际使用的提供方账号变化仍要求重新校验。

「刷新目录与账号信息」在执行器空闲时采集（议题讨论中会等到讨论结束），时间戳标明数据新旧；页面不会自动更新，需重新载入查看结果。已知账号、套餐、项目或认证方式明确变化时，暂停领取议题并要求重新保存校验；仅查询失败或字段未返回不冒称账号已变化。查询超时、异常或某家返回未知时，保留上次成功采集的账号与目录，标记过期并显示最近成功时间；旧目录仅供参考，不能参与本次可用性或身份变化判断。其他提供方成功采集的数据独立更新，校验任务整体失败时不会激活候选配置。不能识别的身份变化需管理员主动重新校验；不要在议题执行途中切换服务器登录。

Argon 权限依实际账号及登录方式。试用或赠送 Pro 权限不足时，可以由管理员在服务器切换为具备权限的 Google Cloud 项目，然后刷新并重验；后台不自动切换账号。Cloud 方式按 API 用量计费，赠金适用范围和有效期以结算账号为准。

GCP 赠金仅提供 [结算控制台入口](https://console.cloud.google.com/billing)，选择结算账号后打开 Credits。当前公开 BillingAccount API 未提供赠金实时剩余金额，账单导出的 credits.amount 是已抵扣金额，不能当余额。

## 部署与验证

先合入讨论组底层 PR，再合入站点 PR。部署按 discussion-group.lock 的精确提交安装讨论组，并同时安装执行器、元数据采集脚本和默认职责清单。进行中议题按现有部署机制延后重启；配置设置要等待新版执行器心跳上线。数据库升级至 v20 后，回滚到旧代码需恢复相容的数据库备份。

回归使用三家替身 CLI，覆盖保存、租约与迟到结果、失败保留有效版本、冻结续跑、旧归档缺失、相同模型用量标注、目录/账号/强度缺失、短请求兜底和终审只读约束。测试不证明服务器账号当前实际可用；上线后由后台校验功能在服务器验证选定配置。

资料：[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Claude CLI](https://code.claude.com/docs/en/cli-reference)、[Antigravity CLI](https://antigravity.google/docs/cli/reference/)、[Cloud BillingAccount](https://docs.cloud.google.com/billing/docs/reference/rest/v1/billingAccounts)、[赠金控制台说明](https://docs.cloud.google.com/billing/docs/how-to/resolve-issues#view_promotional_credits_applied_to_your_account)。

## 更新历史

- 2026-12-22（v1.75.0）：关于页席位信息与后台生效模型配置联动（Issue #291，Relates to #291）：五个 Council 席位卡片按生效 Runner 显示提供方名称与配色（新增 `--opencode` 三主题变量），模型与思考强度继续使用目录显示名/默认友好名/模型 ID 回退，`effort === null` 省略推理强度行且不误判变更；投票策略按 `council.seats[].votingPolicy` 统一展示为 `不计票`/`强表决`/`普通票·可选`/`普通票·必需交付`，并同步受影响的核验席描述、运行机制、导语与页脚文案，分别表述强表决阻塞项须逐条闭环、普通核验席必须提交有效产物且缺席不能通过、普通异议须逐项修复或有据驳回并由终审核销（仅有普通异议且条件满足时可跳过第 4 轮）；`changed` 纳入 Runner/提供方变化并兼容缺少 `provider` 的旧调用方，顾问席描述仅随顾问席自身配置变化替换；新增独立执行角色区展示阶段宿主与独立终审（仅来自生效配置 `active` 的绑定），Protocol v1 或缺少 `bindings` 时安全回退；刻度盘保持静态。
- 2026-12-13（v1.64.0）：OpenCode Go 原生席位在预检中显示 5 小时/周/月订阅余量与重置时间；按实际模型 ID 的 Provider 命名空间查询，同一 Provider 每轮只查一次。仅使用模型 UID 内 `opencode auth export` 的 active 存储凭据，不读取 `agent.env` 或兼容路由余额文件；智谱 Coding Plan 在真实 Key 实测门禁前继续短请求并显示「余量未知」。执行器 1.17.0。
- 2026-12-12（v1.62.2）：OpenCode v2 模型校验短请求改用 `--standalone` 独立服务，修复执行器 `PrivateTmp` 下常驻服务无法访问校验临时 cwd 导致的稳定 `Location not found` 与核验席误判；执行器 1.16.3。
- 2026-12-11（v1.62.0）：执行器 1.16.2 在 OpenCode 盘点中读取状态文件的最近选择/默认模型与档位；没有 OpenCode 席位时，翻译解读审批 Runner 优先使用该默认模型，目录未列出时回退目录首条。
- 2026-12-11（v1.61.2）：账号或认证环境变化只比较当前配置实际使用的提供方；新增未使用的订阅/账号不再暂停既有配置，历史遗留的误置位在读取与刷新时按当前使用方重算清除；刷新失败、局部提供方异常、状态正常但账号字段缺失或未认证时，按信息不足保留已捕获的账号变化，只有确认无变化才清除历史误置位；实际使用提供方的账号变化仍要求重新校验。
- 2026-12-11（v1.61.1）：手工额度检查在 Claude 席位走 OpenCode Go 兼容路由且配置里有 OpenCode 席位时，把 OpenCode 席位与兼容路由分开检查，不再报错。
- 2026-12-10（v1.61.0）：GLM Coding Plan 经 OpenCode 内置提供方 `zhipuai-coding-plan` 接入，席位绑定由后台维护；分栏填写保存为完整模型 ID，来源记为 `zhipu:glm`。Claude 官方直连与 Codex 执行器只认自家机型前缀，经 CLI 配置换成其他厂商端点的模型判为未知来源；全部实际参与角色（含非投票主持与 v1 兼容配置）都执行来源准入，独立终审必须为 `openai:gpt` 且经过审核，禁止保存、校验和激活。账号面板显示 GLM Coding Plan 订阅，OpenCode Go 与 GLM Coding Plan 同时登录时两个订阅都显示；补充多提供方并存与 Claude 兼容路由不受影响的说明。
- 2026-11-15：补充票源证据与执行器差异：Claude 兼容路由与 codex/agy/opencode 席位的运行时证据链、`seat_origin_proofs` 覆盖范围及切换影响。

- 2026-10-30（v1.33.1）：按钮并入同一行，去掉“更新显示”改为排队提示与重新载入链接；未采集时不逐家显示“未获取”；Antigravity 账号与套餐标为“CLI 不提供”。
- 2026-10-30：修复默认主主持升级后的快照兼容、用量标签、失败采集保留与失效任务状态；Antigravity 目录保守处理并要求短请求验证；完善默认配置和模型显示名展示。

- 2026-10-30：按方案 v1.2 实施后台设置、目录优先校验、配置冻结与终审参数；赠金仅提供控制台入口。
