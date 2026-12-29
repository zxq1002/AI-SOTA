# 方案设计：Claude 兼容路由接入 GLM Coding Plan（对标 route-opencode-compat）

> 版本 v1.91.0 · 更新日期 2026-12-29 · 状态：待实施
>
> Relates to #363

---

## 1. 问题与目标

### 1.1 现状与痛点

当前 AI-SOTA 站点的 GLM Coding Plan 仅能通过 OpenCode 原生席位（`runnerType=opencode`、提供方 `zhipuai-coding-plan`，v1.61.0 接入）使用；Claude 执行器侧已登记的兼容路由仅包含 `route-deepseek-compat` 与 `route-opencode-compat`。

- `route-opencode-compat` 虽配置了 `glm-5.3`、`glm-5.3-flash`、`glm-5.2` 映射，但其经由 OpenCode Go 网关与 Go 订阅计费，并非智谱官方 GLM Coding Plan 订阅。
- OpenCode 原生席位不具备 Claude 兼容路由的回环代理与运行时票源证明（`LoopbackProxy` 证据链），且无法作为阶段宿主（`host` 角色固定 `claude` Runner）。
- 若仅在 `discuss/claude-routes.default.json` 增加路由而不补齐智谱用量查询与锁定预检脚本联动：
  1. 当前锁定讨论组提交（`5b22819`）的 `scripts/quota-preflight.sh` 会把未知厂商兼容路由一律归为「兼容路由（跳过官方 /usage），额度未知」并判 `level 1`（有风险），讨论阶段永远无法判定为可用；
  2. `discuss/worker.py` 的翻译解读单 Runner 定向预检（`run_interpretation_preflight`）会拒绝含「额度未知」的兼容路由判定，导致该路由完全无法承担翻译解读任务；
  3. `claude_usage`、`account_change`、`record_stage_usage` 与三路径预检中的 `deepseek`/`opencode` 二选一分支均不识别智谱兼容路由，导致用量归档与后台动态失真。

### 1.2 可量化目标

1. **受控路由与来源治理**：在 `discuss/claude-routes.default.json` 新增随包默认路由 `route-zhipu-compat`（固定智谱官方 Anthropic 兼容端点 `https://open.bigmodel.cn/api/anthropic`、显式模型白名单且无 `*` 通配），复用全部既有同路由、来源准入、`votingPolicy` 与异构守卫规则，无新页面与新协议。
2. **凭据隔离与无回退校验**：调度器仅通过既有受保护凭据链路加载 `cred-zhipu-compat`；保存校验与运行时均强制经回环代理与短期令牌派发，代理或令牌不可用时明确失败，彻底消除 `model_capabilities.py` 向模型进程回退注入长期密钥的路径；全链路提供 `routeId`/`routeRevision`/`expectedModel`/`actualModel`/`modelVerified`/`canonicalOriginKey`/`responseSha256` 票源证明。
3. **智谱用量查询与三路径预检闭环**：基于 #228 已实测的 BigModel CN 个人版用量接口（`GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`），实现受控查询、状态判定、脱敏临时快照注入与严格清理；覆盖后台讨论阶段手工刷新、翻译解读单 Runner 定向预检与 `PREFLIGHT_SCOPED=1` 自动阶段预检三条路径，并与更新后的外部 `AI-Discussion-Group` 锁定脚本及契约样本保持一致。
4. **混合隔离、归档与运维合并**：保证智谱兼容 Claude 席位与原生 Codex/OpenCode（含原生 `zhipuai-coding-plan`）席位凭据与余额快照完全隔离；补齐 `claude_usage`/`account_change`/`record_stage_usage` 窗口变化归档；部署合并自动追加随包路由并在同 ID 端点漂移时保留告警且运行期/站点侧双重禁发官方凭据。

---

## 2. 范围与非目标

### 2.1 本次范围

1. **随包路由与站点治理**：在 `discuss/claude-routes.default.json` 登记 `route-zhipu-compat`（`version: "1"`、显式模型清单、无 `*`）；在 `src/services/discussion-models.js`、`src/services/worker-preflight.js`、`src/views/discussion-models.js` 与 `discuss/worker.py` 增加官方路由端点规范化与**按引用精准漂移阻断**（不因单条漂移使整张路由表失效，设置页禁用漂移选项并展示告警）。
2. **调度器凭据、保存校验与回环代理**：复用 `cred-zhipu-compat` 及既有加载优先级（systemd `CREDENTIALS_DIRECTORY` → `/etc/ai-sota-routes.secrets.json` → `ROUTE_SECRET_CRED_ZHIPU_COMPAT`，不改通用加载器顺序）；消除 `discuss/model_capabilities.py` 兼容路由短请求无代理/无令牌时回退直传长期密钥的行为；复用 `LoopbackProxy` 改写、票源证据与上游模型强一致核对，并**为新增智谱路由增加代理错误响应白名单隔离**（禁止透传原始错误正文和异常字符串）；按实测结论决定 `claude_route_runtime` 是否注入 `[1m]` 或上下文窗口参数（默认不注入）。
3. **智谱用量查询与三路径预检**：在 `discuss/worker.py` 新增智谱官方用量查询、严格契约解析、脱敏快照 `zhipu-balance-<hex>.json` 与 `ZHIPU_BALANCE_FILE` 生命周期管理；将所有 `deepseek`/`opencode` 二分支扩展为三分支（`deepseek`/`opencode`/`zhipu`）；使 `preflight_failure_category` 的 GLM 业务错误码识别同时适用于智谱兼容路由（`Claude` 段诊断）。
4. **跨仓锁定脚本与契约样本联动**：在 `zxq1002/AI-Discussion-Group` 扩展 `scripts/quota-preflight.sh` 支持 `ZHIPU_BALANCE_FILE`（与既有讨论组统一 `80% / 95%` 阈值，入口捕获后立即清除变量并在原生 CLI 启动前剥离）与 `scripts/council-run.sh`（阶段内消费后清除 `ZHIPU_BALANCE_FILE`）及合成多候选合并测试；在 `AI-SOTA` 升级 `discuss/discussion-group.lock`，同步 `defaultsV2().engine.discussionCommit`、`src/content/group.js`、r4 合成样本/测试，并重新生成 `discuss/fixtures/discussion-group/` 契约样本。
5. **用量归档与后台动态**：扩展 `claude_usage`、`account_change`、`record_stage_usage` 支持 `provider: "zhipu"` 前后窗口快照、窗口重置/不可比处理与中文摘要。
6. **部署合并、测试、文档与版本号**：同步更新 `deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 的 `official_endpoints`；验证登录检查不误报；补齐单元/集成/契约/部署测试、相关文档、`CHANGELOG.md`、`README.md` 与项目/执行器版本号（代码实施 PR 完成，本方案 PR 不改代码与版本）。

### 2.2 明确非目标（范围红线）

- **不支持非个人版及非 CN 订阅**：不支持智谱 Team 套餐（`?type=2`、组织/项目头）、国际站 `zai-coding-plan`、按量计费 `zhipuai`，不新增其他厂商或计费模式。
- **不改动原生 OpenCode `zhipuai-coding-plan` 席位余量策略**：保持现状（逐席短请求、显示余量未知）；不向原生 OpenCode 席位透传兼容路由的长期密钥、余额文件或查询结果，不假设两者为同一账户。
- **不改动执行模型与治理规则**：不新增 Runner 类型，不修改五席结构、投票策略、异构守卫与「独立终审必须为 Codex `openai:gpt`」约束，不放宽「同一配置所有 Claude 执行器席位必须使用同一路由」限制，不改私有路由与官方路由名单治理。
- **不新增站点协议、数据库结构、页面或依赖**：不新增数据库表/字段、迁移脚本、站点 HTTP 接口、独立额度页面、统一额度历史趋势模型或第三方依赖，不触碰 `.github/workflows/` 等 CI 控制面（现有跨仓 CI 经 `DISCUSSION_GROUP_DIR` 已覆盖锁脚本测试）。
- **不顺带重构存量无关链路**：威胁模型保持个人单机自托管站点；若实施或评审发现与本需求无关的存量隐患，仅记入后续建议单开 Issue，不在本需求混改。

---

## 3. 现状与约束

### 3.1 现有模块与数据流

- **路由登记与站点校验**：`src/services/discussion-models.js` 读取 `/etc/ai-sota-routes.json`（测试/降级回退 `discuss/claude-routes.default.json`），经 `validateCompatibleRoutes()` 与 `checkModelConfigV2()` 校验路由存在、模型已映射、`originAssurance === 'approved-route'`、所有 Claude 席位同路由、核验席使用非原生 Anthropic 来源时置 `votingPolicy = 'ordinary_required'`、终审限定 `codex` + `openai:gpt`、投票席满足双异构及质疑/核验互斥。`src/views/discussion-models.js` 已动态遍历 `state.registeredRoutes` 渲染下拉框、`<datalist id="model-catalog-route-${r.id}">`（自动排除 `*`）与账号说明。
- **保存校验与派发**：站点 `save` 入队后，执行器 `process_model_job()` 为每个兼容路由起局部 `LoopbackProxy` 并签发短期令牌，通过 `model_capabilities.py` 的 `validate()` / `probe()` 发起真实短请求（兼容路由禁止目录短路）。讨论运行时 `run_claude()` 同样启动 `LoopbackProxy`，由代理改写上游 `model`、注入长期凭据、校验响应 `model` 并写票源账本 `evidence`。
- **三路径预检与快照传递**：
  1. **后台手工讨论阶段刷新**（`run_preflight` + `manual_preflight_with_opencode_seats`）；
  2. **翻译解读单 Runner 定向预检**（`run_interpretation_preflight`）；
  3. **`PREFLIGHT_SCOPED=1` 自动阶段预检**（`run_preflight`）。
  执行器在调度器 UID（`aidg-worker`）完成兼容路由余额 HTTP 查询，将清洗后 JSON 写入随机名临时文件并通过环境变量注入模型 UID（`aidg`）下的 `scripts/quota-preflight.sh`；站点 `src/services/worker-preflight.js` 的 `compactWorkerPreflight()` 与 `boundResult()` 对回执做行数/字节预算裁剪。
- **部署合并**：`deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 均内置一份 Python 合并段，将随包 `discuss/claude-routes.default.json` 合并入宿主机 `/etc/ai-sota-routes.json`，并依据 `official_endpoints` 判断同 ID 路由端点是否属于官方迁移还是运维自定义漂移；`/etc/ai-sota-routes.secrets.json` 维持 `0600`、`aidg-worker:aidg-worker`。

### 3.2 #228 智谱官方用量接口实测契约（2026-12-13）

作为本次用量适配的既定输入契约：
- 固定只读端点：`GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`；
- 生产唯一鉴权形态：`Authorization: Bearer <key>`（不保留多形态猜测重试）；
- 成功结构：`{code: 200, success: true, data: {limits: [...]}}`；
- 窗口语义：仅 `type == "CREDIT_LIMIT"` 表示模型额度，其中 `(unit=3, number=5)` 为 5 小时滚动窗口、`(unit=6, number=1)` 为周窗口（无月窗口）；`TIME_LIMIT`（如 MCP/工具类配额）不属于模型额度必须排除；`percentage` 为已用百分比（剩余 `= 100 - percentage`）；`nextResetTime` 为 13 位毫秒时间戳且可能缺省；
- 无效凭据特征：上游可能返回 **HTTP 200** 且正文 `{code: 401, success: false}`，因此必须先校验 `code`/`success` 再读取 `data.limits`。

### 3.3 安全边界与硬不变量

1. **UID 凭据隔离与错误响应隔离**：长期凭据只存在于 `aidg-worker` 可读介质（按既有加载优先级：systemd `CREDENTIALS_DIRECTORY` → `/etc/ai-sota-routes.secrets.json` 权限 `0600` → `ROUTE_SECRET_CRED_ZHIPU_COMPAT`），模型用户 `aidg` 不可读；模型进程环境变量、CLI 参数、日志、心跳、余额快照、审计、票源账本、站点回执及测试样本中一律禁止出现长期密钥、账号标识、上游原始响应或未清洗错误正文。`LoopbackProxy` 在智谱路由遇到上游 HTTP 错误或异常时强制走错误响应白名单，禁止向模型进程透传原始错误正文或异常字符串。
2. **禁止向漂移端点泄露官方凭据**：若宿主机 `/etc/ai-sota-routes.json` 中 `route-zhipu-compat` 的 `endpoint` 被手工修改为非官方地址，部署保留并告警；站点仅对实际引用该漂移路由的配置拒绝保存/激活/刷新并在设置页禁用该选项（不影响其他无关路由），执行器仅对该路由 fail-closed，绝不向漂移地址发送 `cred-zhipu-compat`。
3. **跨仓锁定成对交付**：外部 `AI-Discussion-Group` 的 `scripts/quota-preflight.sh` 与 `scripts/council-run.sh` 改造未合入且 `discuss/discussion-group.lock` 与样本未同步升级前，智谱兼容路由无法通过预检，严禁半成品上线。
4. **原生子进程余额环境变量隔离**：`ZHIPU_BALANCE_FILE` 仅在预检脚本的智谱兼容分支局部读取，在启动任何原生 CLI（`codex`/`agy`/`opencode`/原生 `claude`）或阶段内原生席位编排子进程前必须彻底清除，禁止跨账户透传。

---

## 4. 方案设计

### 4.1 定位清单

#### A. 本仓库（`zxq1002/AI-SOTA`）

| 仓库相对路径 | 状态 | 关键函数 / 路由 / 配置项 | 对应测试文件 |
|---|---|---|---|
| `discuss/claude-routes.default.json` | 已有修改 | 新增随包默认路由 `route-zhipu-compat`（显式模型清单，无 `*`） | `test/discussion-models.test.js`、`discuss/test_worker.py` |
| `src/services/discussion-models.js` | 已有修改 | `loadRegisteredRoutes`、`normalizeOfficialEndpoint`（拟新增）、`isDriftedOfficialRoute`（拟新增）、`validateCompatibleRoutes`（仅规范化并标记 `endpointDrifted`，不全局抛错）、`defaultsV2`（同步 `engine.discussionCommit`）、`resolveInterpretationRunners`/`buildRunnerBinding`（引用漂移路由时禁用）、`checkModelConfigV2`、`verifyCandidate` | `test/discussion-models.test.js`、`test/worker-preflight.test.js`、`test/version.test.js` |
| `src/services/worker-preflight.js` | 已有修改 | `currentDiscussion`（仅在当前生效配置实际引用漂移 `route-zhipu-compat` 时返回 `null`）、`compactWorkerPreflight`（核对 8 行/4 行裁剪优先级） | `test/worker-preflight.test.js` |
| `src/views/discussion-models.js` | 已有修改 | `discussionModelsBlock`（正常路由自动展示下拉/datalist/账号区；`endpointDrifted === true` 的 `route-zhipu-compat` 选项渲染为 `disabled` 并展示漂移告警条，确保管理员可切回其他路由） | `test/discussion-models.test.js` |
| `src/content/group.js` | 已有修改 | 顶部注释与 `GROUP.source` 同步新锁定提交 7 位短 SHA 与校验日期 | `test/version.test.js`、`test/views.test.js` |
| `discuss/model_capabilities.py` | 已有修改 | `probe`（兼容路由无代理/无令牌时明确失败，禁止回退直注长期密钥）、`validate`、`load_route_secret`（保持既有优先级不变） | `discuss/test_model_capabilities.py` |
| `discuss/worker.py` | 已有修改 | `VERSION`、`OFFICIAL_ZHIPU_ENDPOINT` / `ZHIPU_USAGE_URL`（拟新增）、`load_route_secret`（复用既有优先级不改顺序）、`is_official_zhipu_route`（拟新增）、`get_active_zhipu_route`（拟新增）、`fetch_zhipu_balance` / `parse_zhipu_balance` / `sanitize_zhipu_balance_snapshot`（拟新增）、`claude_route_runtime`、`LoopbackProxy`（智谱路由错误响应白名单隔离）、`CouncilDispatch`（席位子进程环境排除 `ZHIPU_BALANCE_FILE`）、`get_route_by_id`、`process_model_job`、`preflight_failure_category`、`_PREFLIGHT_SANITIZE_EXEC`、`_balance_fingerprint`、`_interpretation_balance_payload`、`_balance_exhausted`、`run_interpretation_preflight`、`run_preflight`、`run_claude`、`run_review`（终审子进程环境排除 `ZHIPU_BALANCE_FILE`）、`claude_usage`、`parse_zhipu_usage`（拟新增）、`account_change`、`record_stage_usage` | `discuss/test_worker.py`、`discuss/test_model_capabilities.py`、`discuss/test_discussion_compat.py`、`test/worker.test.js` |
| `discuss/discussion-group.lock` | 已有修改 | 升级 `DISCUSSION_COMMIT` 与 `DISCUSSION_VERIFIED_AT` 至已验证提交 | `discuss/test_discussion_compat.py`、`test/version.test.js` |
| `discuss/fixtures/discussion-group/` | 已有更新+新增 | 重新生成全部契约样本并新增智谱兼容场景样本（正常、高使用率、阈值阻断、耗尽/限流、认证失败、未知、混合、多候选合成） | `discuss/test_discussion_compat.py` |
| `test/fixtures/r4-tracking-metrics.json`、`test/fixtures/r4-auto-revision.json`、`discuss/test_r4_tracking.py`、`test/r4-tmp.test.js` | 已有修改 | 同步更新硬编码的锁定提交 SHA（`commit`、`ContractPinTests`、`fx.commit`） | `discuss/test_r4_tracking.py`、`test/r4-tmp.test.js` |
| `deploy/deploy.sh` | 已有修改 | `/etc/ai-sota-routes.json` 合并段 `official_endpoints` 登记 `route-zhipu-compat`（不修改既有回滚守卫） | `test/deploy.test.js` |
| `deploy/discuss-setup.sh` | 已有修改 | `/etc/ai-sota-routes.json` 合并段 `official_endpoints` 登记 `route-zhipu-compat`；核对登录检查与 `0600 aidg-worker` 凭据权限 | `test/deploy.test.js` |
| `docs/discussion-worker.md`、`docs/discussion-model-settings.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md`、`package.json`、`package-lock.json` | 已有修改（代码阶段） | 智谱兼容路由配置、预检、用量归档、单路由与异构治理说明、锁提交说明与版本基线同步（`v1.91.0 -> v1.92.0`，worker `1.22.0 -> 1.23.0`） | `scripts/check-pre-merge.mjs`（CI 自检） |

#### B. 外部联动仓库（`zxq1002/AI-Discussion-Group`）

| 仓库相对路径 | 状态 | 关键脚本 / 函数 | 对应测试文件 |
|---|---|---|---|
| `scripts/quota-preflight.sh` | 已有修改 | 新增 `ZHIPU_BALANCE_FILE` 局部读取（入口捕获后立即 `unset`，启动原生 CLI 前显式 `env -u ZHIPU_BALANCE_FILE`）、智谱 5 小时/周窗口解析与统一 `80% / 95%` 阈值定级、与 DeepSeek/OpenCode 兼容候选按最高等级合并及固定文案输出 | 该仓库对应 preflight 单元测试（新增/扩展），并经 `AI-SOTA` `DISCUSSION_GROUP_DIR` 实时回归校验 |
| `scripts/council-run.sh` | 已有修改 | 阶段内调用 `quota-preflight.sh` 时仅局部传入 `ZHIPU_BALANCE_FILE`，并在启动席位编排或任何原生席位子进程前执行 `unset ZHIPU_BALANCE_FILE` | 该仓库对应预检/编排单元测试及 `AI-SOTA` 替身子进程环境断言 |

---

### 4.2 路由登记、模型映射与端点漂移治理

#### 4.2.1 随包默认路由登记（`discuss/claude-routes.default.json`）

新增 `route-zhipu-compat` 路由条目，结构对标 `route-opencode-compat`，但不包含 `*` 通配项：

```json
{
  "id": "route-zhipu-compat",
  "version": "1",
  "name": "智谱 GLM Coding Plan（官方 Anthropic 兼容）",
  "endpoint": "https://open.bigmodel.cn/api/anthropic",
  "credentialRef": "cred-zhipu-compat",
  "originVendor": "zhipu",
  "modelFamily": "glm",
  "originAssurance": "approved-route",
  "models": {
    "glm-5.3": { "originVendor": "zhipu", "modelFamily": "glm" }
  }
}
```

- **模型清单与 `upstreamModel` 约束**：上述 `models` 示例仅表达结构；最终随包清单以「维护者预核验」在服务器对智谱官方 Anthropic 兼容端点的实测可用模型为准（例如 `glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`glm-5.2` 中经实测确认的模型）。**严禁写入 `*` 通配符**；未知模型在站点校验与执行器 `get_host_route()`/`LoopbackProxy` 均直接拒绝。
- 仅当实测证明上游实际要求与站点模型 ID 不同的上游名时，才在对应模型条目写入 `upstreamModel`；否则省略 `upstreamModel`（默认与请求模型 ID 一致）。

#### 4.2.2 官方端点规范化与漂移阻断（站点 + 执行器双侧一致）

定义统一的官方端点规范化规则（站点 `src/services/discussion-models.js` 与执行器 `discuss/worker.py` 保持完全同口径）：
- 解析 URL，仅允许 `https` 协议，禁止 `userinfo`、`query`、`fragment`；
- `scheme` 与 `host` 转小写；端口为默认 `443` 时剥离；路径剥离末尾斜杠（`/` 除外）。
- `route-zhipu-compat` 的唯一合法官方规范端点为 `https://open.bigmodel.cn/api/anthropic`。

**三元官方身份核对（`is_official_zhipu_route(route)`）**：必须同时满足以下三项，严禁仅凭模型级 `originVendor == "zhipu"` 判定（否则会误命中 `route-opencode-compat` 下映射的 GLM 模型）：
1. `route.id === "route-zhipu-compat"`；
2. 路由级 `route.originVendor === "zhipu"`；
3. 规范化后的 `route.endpoint === "https://open.bigmodel.cn/api/anthropic"`。

**同 ID 端点漂移失败路径（局部标记、按引用精准拦截）**：
- **部署阶段**：`deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 保留 `/etc/ai-sota-routes.json` 中的自定义端点并输出漂移告警，不覆盖运维改动；
- **站点侧（不使整表失效）**：`validateCompatibleRoutes()` 对 `route-zhipu-compat` 仅做端点规范化并在漂移时附加非破坏性标记 `endpointDrifted: true`（**绝不因单条路由漂移抛错使整张路由表失效**，且不改变未漂移路由的 `canonicalizeConfig` 摘要）；因此 `info()`、`defaultsV2()` 以及使用 `native`、`route-deepseek-compat`、`route-opencode-compat` 的读取、保存、重置与手工刷新均完全正常。`checkModelConfigV2()`、`resolveInterpretationRunners()`/`buildRunnerBinding()` 与 `worker-preflight.js` 的 `currentDiscussion()` 仅在当前配置实际引用漂移的 `route-zhipu-compat` 时拒绝保存、激活、启用或发起讨论手工刷新（报错指出官方路由端点已漂移）；后台 `src/views/discussion-models.js` 将漂移的 `route-zhipu-compat` 选项渲染为 `disabled` 并保留告警条，保障管理员随时切回其他路由；
- **执行器侧**：`get_route_by_id()`、`process_model_job()`、`LoopbackProxy`、`get_active_zhipu_route()` 与 `claude_usage()` 仅对引用漂移 `route-zhipu-compat` 的请求 fail-closed，拒绝派发请求、拒绝读取或向漂移地址发送 `cred-zhipu-compat`、拒绝冒用官方用量查询；
- **测试隔离**：自动化测试通过受控本地 HTTP 服务运行，仅允许在测试环境通过显式测试补丁/钩子覆写端点与用量 URL 常量，不放宽生产环境的端点与协议校验。
- **私有路由不受影响**：运维以自定义路由 ID（非 `route-zhipu-compat`）登记的私有路由沿用既有治理规则不变。

#### 4.2.3 既有角色与来源治理核对

不新增白名单或旁路，保持以下既有不变量自动生效：
- 所有 `runnerType === "claude"` 的角色（含 `host` 及使用 Claude 的 council 席位）必须共用同一 `routeId`，禁止同配置混用 `native` 与 `route-zhipu-compat` 或混用两条兼容路由；
- 核验席（`verifier`）选用 `route-zhipu-compat`（来源 `zhipu:glm`）时，`checkModelConfigV2` 自动产出 `votingPolicy = "ordinary_required"`；
- 独立终审（`final-review`）继续强制 `runnerType === "codex"` 且来源为 `openai:gpt`；
- 投票席位双异构守卫（至少 2 个厂商、2 个模型家族）及质疑席（`skeptic`）与核验席（`verifier`）厂商/家族互斥不变；
- 后台 `src/views/discussion-models.js` 对正常路由自动从 `registeredRoutes` 渲染下拉选项、`<datalist>`（不含 `*`）与非 native 路由账号区说明，仅补充 `endpointDrifted` 路由禁用项与告警条展示。

---

### 4.3 凭据隔离、保存校验无回退与回环派发票源

1. **凭据加载优先级（仅调度器侧，复用既有顺序）**：
   - 严格沿用现有代码实现顺序（`discuss/worker.py:164-201`、`discuss/model_capabilities.py:754-794`）：**① systemd `CREDENTIALS_DIRECTORY/<ref>` → ② 受保护 `/etc/ai-sota-routes.secrets.json`（含 `CLAUDE_ROUTES_SECRETS_FILE`/`WORKER_ROUTE_CREDENTIALS_FILE`，属主 `aidg-worker`、权限不宽于 `0600`）→ ③ 环境变量 `ROUTE_SECRET_CRED_ZHIPU_COMPAT`**（同一来源内 `credentialRef` 优先于 `routeId`）。
   - **不修改通用加载器优先级**：避免多来源同时配置不同账户时改变已有路由的实际扣费账户。
   - **四路径单点一致解析**：保存校验（经 `process_model_job` 局部 `LoopbackProxy`）、三路径预检（`fetch_zhipu_balance`）、运行时回环代理派发（`LoopbackProxy`）与用量归档（`claude_usage`）统一复用调度器侧 `worker.load_route_secret("cred-zhipu-compat", "route-zhipu-compat")`，保证同一环境下四条链路命中同一扣费账户。
   - **明确禁止**：不新增 `ZHIPU_API_KEY` 等专用环境变量；不读取模型侧 `agent.env`；不读取或复用原生 OpenCode 登录凭据（`opencode auth export`）。
   - 高优先级 systemd 凭据不存在且 secrets JSON 权限非 `0600`、属主异常、不可读或最终密钥为空时，调度器明确失败（保存校验标 `unauthenticated`，预检标认证受阻），不静默放行。
2. **保存校验禁止直注长期密钥回退（关键安全补齐）**：
   - 现状 `discuss/model_capabilities.py` 的 `probe()` 在 `proxy_base` 或 `proxy_token` 缺失时存在回退分支，会直接读取 `load_route_credentials()` 并将长期密钥写入子进程 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`。
   - 改造为：对于非原生 Claude 兼容路由，`probe()` 强制要求有效的 `proxy_base` 与 `proxy_token`；任一缺失或代理未就绪时立即返回失败（`status: "failed", method: "probe", reason: "unavailable"` 或 `"unauthenticated"`），**彻底禁止**回退读取或向模型子进程注入长期密钥。
   - 保存校验阶段兼容路由继续强制走真实短请求 `probe`（不允许目录短路），且由 `process_model_job()` 在调度器侧拉起局部 `LoopbackProxy` 并校验票源证据。
3. **回环代理、票源证明与智谱错误响应白名单**：
   - `LoopbackProxy` 复用既有兼容路由派发链路：仅放行白名单路径、拒绝 HTTP 重定向（`NoRedirectHandler`）、强制 HTTPS（受控本地测试除外）、按映射改写请求体 `model` 字段、向上游注入长期凭据（请求头认证形态以维护者预核验实测为准，当前代理同时支持 `x-api-key` 与 `Authorization: Bearer`，若实测表明智谱端点存在双头冲突则按实测裁剪）、正常 2xx JSON/SSE 响应按 Anthropic 协议传输并校验 `actualModel == expectedModel`。
   - **智谱路由错误响应隔离白名单（覆盖保存 probe 与运行时派发）**：
     - 当 `is_official_zhipu_route(route)` 触发 `urllib.error.HTTPError` 时，禁止将上游原始错误正文或任意上游响应头写回模型连接；仅提取 HTTP 状态码与严格白名单内的脱敏智谱数字业务码（`1001`、`1113`、`1302`、`1308`、`1310`、`1313`、`1316`–`1321`，严禁复制上游 `message` 或原文），返回固定 Anthropic 错误 JSON（仅含固定 `error.type`、固定错误分类与可选白名单业务码）及最小安全头（`Content-Type`、`Content-Length`、`x-correlation-id`）；
     - 触发其他 `Exception`（重定向拒绝、超时、网络/TLS 异常等）时，禁止将 `str(e)` 拼入响应消息，统一返回 HTTP 502 与按异常类型归一的固定分类消息；代理日志与私有账本同样不记录上游原始错误正文或敏感片段。
   - 票源账本记录 `routeId`、`routeRevision`、`requestModel`、`expectedModel`、`actualModel`、`modelVerified`、`canonicalOriginKey`（`zhipu:glm`）与 `responseSha256`。映射缺失、上游响应 `model` 不符、或票源证据缺失时，席位调用与保存校验均必须失败。
4. **模型 ID、`[1m]` 后缀与上下文窗口策略**：
   - 站点模型 ID 保持无后缀规范（不放宽 `identifier` 正则 `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$`）。
   - `claude_route_runtime(route, model)` 默认不对 `route-zhipu-compat` 追加 `[1m]`，也不套用 DeepSeek 专用的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=786432` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000` 及 `route_cache_user_id`。
   - 仅当维护者预核验实测证明 Claude Code CLI 对智谱 GLM 模型必须传入 `[1m]` 或特定压缩窗口环境变量时，才在 `claude_route_runtime` 中针对 `is_official_zhipu_route(route)` 精准注入，并同步覆盖宿主预期模型集合（`resolve_host_spec` / `verify_host_model`）与单测。

---

### 4.4 智谱用量查询、解析与状态判定契约

在 `discuss/worker.py` 新增 `fetch_zhipu_balance()`、`parse_zhipu_balance()` 与 `sanitize_zhipu_balance_snapshot()`（对标 `fetch_opencode_balance` / `parse_opencode_balance`）：

#### 4.4.1 HTTP 请求安全契约

- **目标地址**：固定常量 `ZHIPU_USAGE_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"`（不从路由 `endpoint` 拼接派生；仅在路由通过三元官方身份核对后才发起查询）。
- **鉴权头**：单一形态 `Authorization: Bearer <secret>`，不做其他头格式重试。
- **请求头与传输限制**：显式设置非默认 `User-Agent: ai-sota-worker/<VERSION>` 与 `Accept: application/json`；禁用重定向（`_NoRedirectHandler`，遇 3xx 直接失败）；单次响应体严格上限 **1 MiB（1,048,576 字节）**（多读 1 字节超限即判失败）；单次超时受现有预检预算（默认 10 秒，受手工预检 120 秒总预算、租约截止 `deadline` 与取消信号 `cancelled` 约束，存在 `deadline`/`cancelled` 时走 `_manual_http` 协同中断）。
- **脱敏要求**：网络异常、HTTP 错误正文、原始响应原文与凭据不得写入返回值、快照或日志，仅保留归一化后的状态码、枚举分类与清洗后的数值字段。

#### 4.4.2 响应解析与状态映射表

按以下严格顺序判定（先校验传输与协议状态，再校验业务 `code`/`success`，最后提取窗口；高使用率阈值冻结为现有讨论组统一口径 `已用 ≥80% 提示风险，≥95% 不建议开始`）：

| 条件 | 内部 `status` | 讨论阶段预检定级 | 翻译解读定向预检结果 | 说明 |
|---|---|---|---|---|
| 凭据缺失 / 不可读 / 权限异常 | `auth`（`code="missing_credential"`） | `level 2`（`⛔ 不可用`，认证/环境受阻） | 拒绝放行（认证受阻） | 不可静默降级为未知 |
| HTTP `401`/`403`，或 HTTP 200 JSON 中 `code in (401, 403, 1001)` | `auth` | `level 2`（`⛔ 不可用`，认证/环境受阻） | 拒绝放行（认证受阻） | 必须先于 `data.limits` 校验，覆盖 #228 HTTP 200 + `code=401` 实测特征 |
| HTTP `402`/`429`，或 HTTP 200 JSON 中明确限流/配额耗尽业务码（`1113`、`1302`、`1308`、`1310`、`1313`、`1316`–`1321`） | `rate_limited` | `level 2`（`⛔ 不可用`，额度受阻） | 拒绝放行（额度受阻） | 明确限流，进入额度等待/恢复逻辑 |
| 其他非 200、重定向、超时、超 1 MiB、非 JSON、非对象、`success is not True` 或 `code != 200` | `unknown` | `level 1`（`⚠️ 有风险`，额度未知） | 拒绝放行（拒绝未知） | 讨论阶段沿用现有风险继续策略；翻译解读不得放行 |
| `data.limits` 非列表、为空，或过滤后无任何有效 `CREDIT_LIMIT` 窗口 | `unknown` | `level 1`（`⚠️ 有风险`，额度未知） | 拒绝放行（拒绝未知） | 不得伪造 0% 或默认窗口 |
| 至少 1 个有效 `CREDIT_LIMIT` 窗口，且任一有效窗口 `used_percent >= 100` | `exhausted` | `level 2`（`⛔ 不可用`，额度受阻） | 拒绝放行（额度受阻） | 明确耗尽 |
| 至少 1 个有效 `CREDIT_LIMIT` 窗口，最大 `95 <= used_percent < 100` | `quota_blocked` | `level 2`（`⛔ 不可用`，额度受阻） | 拒绝放行（额度受阻） | 触发讨论组 `≥95%` 阻断阈值；**不据此推断上游已返回限流错误码** |
| 至少 1 个有效 `CREDIT_LIMIT` 窗口，最大 `80 <= used_percent < 95` | `warning` | `level 1`（`⚠️ 有风险`，高使用率预警） | 放行并附高使用率明细 | 沿用讨论组 `≥80%` 预警口径；**不凭高使用率推断限流** |
| 至少 1 个有效 `CREDIT_LIMIT` 窗口，全部 `0 <= used_percent < 80` | `ok` | `level 0`（`✅ 可用`） | 放行 | 单窗口或双窗口均独立有效 |

边界值速查（跨仓脚本与 worker 严格一致）：`79.99% → level 0 (ok)`、`80% → level 1 (warning)`、`94.99% → level 1 (warning)`、`95% → level 2 (quota_blocked，不推断限流)`、`99.99% → level 2 (quota_blocked，不推断限流)`、`100% → level 2 (exhausted)`。

**窗口提取规则**：
- 仅接受 `type == "CREDIT_LIMIT"`，显式丢弃 `TIME_LIMIT` 及其他类型；
- `(unit=3, number=5)` → `id: "rolling_5h"`（5 小时窗口）；`(unit=6, number=1)` → `id: "weekly"`（周窗口）；**不伪造月窗口**；
- `percentage` 必须为有限非负数值（排除 `bool`/`NaN`/`Inf`/负数）；`used_percent = round(percentage, 2)`，`remaining_percent = round(max(0.0, 100.0 - percentage), 2)`；
- `nextResetTime` 存在且为合法正毫秒时间戳时转为整数秒 `next_reset_at = int(nextResetTime // 1000)`；缺省/空值/非法时置 `null`，**绝不伪造恢复时间**；
- 若仅返回 5 小时窗口或仅返回周窗口，该单个有效窗口可独立定级与展示。

#### 4.4.3 脱敏临时快照 Schema（`zhipu-balance-<hex>.json`）

写入模型可读临时目录前经 `sanitize_zhipu_balance_snapshot()` 白名单过滤，仅保留以下业务必需字段（零密钥、零账号标识、零上游原文）：

```json
{
  "provider": "zhipu",
  "status": "ok",
  "http_code": 200,
  "error_kind": null,
  "windows": [
    {
      "id": "rolling_5h",
      "used_percent": 32.5,
      "remaining_percent": 67.5,
      "next_reset_at": 1767081600
    }
  ]
}
```

---

### 4.5 三路径预检、快照生命周期与混合场景隔离

#### 4.5.1 按阶段获取有效智谱路由与快照生命周期

- 新增 `Worker.get_active_zhipu_route(stage=None)`：从当前阶段冻结配置解析 Claude 执行器绑定路由，并经 `is_official_zhipu_route(route)` 三元校验返回；若路由端点已漂移或非智谱官方路由，按失败关闭策略不执行官方查账（若配置指向漂移的 `route-zhipu-compat`，直接报错拦截）。
- 在 `Worker` 实例增加 `self.active_zhipu_balance_file = None`（对标 `active_balance_file` 与 `active_opencode_balance_file`）。
- 每次预检生成随机十六进制文件名 `zhipu-balance-<hex>.json`（翻译解读用 `interp-zhipu-balance-<hex>.json`），仅在调用 `scripts/quota-preflight.sh` 时经环境变量 `ZHIPU_BALANCE_FILE` 注入；阶段预检通过时提交为 active 快照并在 `run_claude()` 阶段内经 `extra_settings_env` 透传；阶段结束、失败、取消或抛错时在 `finally` 中严格删除并清理残留的旧 `zhipu-balance.json`。
- 凭据缺失或查账异常时仍写入仅含 `status`（`auth`/`unknown`）与 `error_kind` 的最小脱敏快照，使预检脚本明确产出对应阻断或未知风险，不得因文件缺失导致静默跳过或误判。

#### 4.5.2 三路径预检统一接入（消除所有 `deepseek`/`opencode` 二分支）

在 `discuss/worker.py` 将现有二选一兼容路由分支统一升级为三分支（`deepseek` / `opencode` / `zhipu`）：

1. **后台讨论阶段手工刷新**（`run_preflight` + `manual_preflight_with_opencode_seats`）：
   - 沿用 120 秒总预算、租约截止与取消信号；查账命中 `zhipu_route` 时注入 `ZHIPU_BALANCE_FILE` 并解析输出；失败/取消时清理随机快照文件。
2. **翻译解读单 Runner 定向预检**（`run_interpretation_preflight`、含后台手工刷新）：
   - `_interpretation_balance_payload()` 优先以 `is_official_zhipu_route(route)` 识别 `kind = "zhipu"`（防止被宽泛关键字误判，且对漂移 `route-zhipu-compat` 明确抛错）；
   - `_balance_exhausted("zhipu", payload, strict=...)`：`status == "auth"` 按认证受阻失败；`status in ("quota_blocked", "exhausted", "rate_limited")`（任一有效窗口 `used_percent >= 95` 或显式限流）判额度受阻拒绝放行；`status in ("ok", "warning")`（全部有效窗口 `< 95` 且至少 1 个有效窗口）才允许继续；`unknown`/空结构在 `strict=True` 抛错拒绝、非严格模式下阻断；
   - `env_name` 映射补齐 `"zhipu": "ZHIPU_BALANCE_FILE"`；
   - 来源一致性与指纹校验（`_balance_fingerprint("zhipu", payload)`）：要求脚本输出精确包含 `数据来源：智谱官方用量 API（实时，不消耗额度）` 以及与快照窗口数值完全一致的窗口摘要行（如 `5 小时窗口：已用 32.5%（剩余 67.5%）...`、`周窗口：已用 18%（剩余 82%）...`），彻底消除翻译解读对合法智谱余额的「额度未知」误拒，同时继续拦截伪造/未知/不一致输出。
3. **`PREFLIGHT_SCOPED=1` 自动阶段预检**（含仅含兼容路由的阶段）：
   - 与手工预检共用 `get_active_zhipu_route(stage=stage)`、`ZHIPU_BALANCE_FILE` 注入与 active 快照透传逻辑；
   - `_PREFLIGHT_SANITIZE_EXEC` 放行智谱官方用量来源与窗口摘要行格式，避免脱敏器误裁有效信息；
   - `preflight_failure_category()` 放宽 `allow_codes = name in ("OpenCode", "Claude")`（由于 `preflight_line_codes` 已受 `[四位数字]`/`code`/`glm`/`zhipu`/`智谱` 前置条件门控，不会误伤原生 Claude 文案，同时不影响既有 OpenCode 关闭/重试/环境暂停规则）。

#### 4.5.3 混合场景隔离与回执裁剪保真

- **四层可执行余额文件隔离边界**（确保原生 Codex、Antigravity、OpenCode 等子进程在首次预检、手工刷新、阶段内再次预检及席位派发中均绝不继承 `ZHIPU_BALANCE_FILE`）：
  1. **主预检脚本内边界（`scripts/quota-preflight.sh`）**：智谱兼容 Claude 与原生 Codex/AGY 共用主脚本调用时，脚本入口先将 `ZHIPU_BALANCE_FILE` 读入局部变量并立即 `unset ZHIPU_BALANCE_FILE`，并在拉起任何原生 CLI 子进程前显式 `env -u ZHIPU_BALANCE_FILE`；
  2. **原生 OpenCode 拆分路径（`discuss/worker.py`）**：`probe_opencode_seat`、`manual_preflight_with_opencode_seats`、`check_opencode_seats_outside_route` 保持拆出，不传入 `ZHIPU_BALANCE_FILE` 且经 `interpretation_agent_command` 环境白名单隔离；
  3. **阶段内重预检与席位编排边界（`scripts/council-run.sh`）**：`run_claude()` 经 `extra_settings_env` 向阶段宿主透传 `active_zhipu_balance_file` 时，`council-run.sh` 仅在调用 `quota-preflight.sh` 子命令时局部传入该变量，并在进入席位编排或启动任何原生席位子进程前 `unset ZHIPU_BALANCE_FILE`；
  4. **调度器受控派发与终审边界（`discuss/worker.py`）**：`CouncilDispatch` 派发任意席位子进程及 `run_review()` 派发 Codex 终审所使用的子进程环境均显式排除 `ZHIPU_BALANCE_FILE`。
- **账户归属隔离**：OpenCode Go 映射 GLM（`route-opencode-compat`）因不满足 `is_official_zhipu_route` 三元核对，继续只查 OpenCode Go 账户；原生 `zhipuai-coding-plan` 席位继续走逐席 `auth export` / 定向短请求规则。
- **最高风险合并与行预算**：混合结果按现有最高风险等级合并（`2 > 1 > 0`）。核验 `worker.py` 的 `merge_preflight_snapshot`（8 行预算）与 `src/services/worker-preflight.js` 的 `compactWorkerPreflight` / `boundResult`（每 Provider 8 行 / 手工回执 4 行与 1,500 字节预算）在混合场景下的保留顺序：**失败/阻断原因优先 → Provider 摘要与来源行 → 可用席位合并行**，确保截断后关键故障分类与智谱官方用量摘要不丢失。

---

### 4.6 外部讨论组锁定脚本联动（`AI-Discussion-Group`）

1. **脚本扩展（`scripts/quota-preflight.sh` 与 `scripts/council-run.sh`）**：
   - 在兼容路由分支新增 `ZHIPU_BALANCE_FILE` 处理：入口先将路径读入局部变量并立即 `unset ZHIPU_BALANCE_FILE`，拉起任何原生 CLI 子进程前显式 `env -u ZHIPU_BALANCE_FILE`；读取脱敏 JSON 快照，解析 `status` 与 `windows`（`rolling_5h`、`weekly`），按 §4.4.2 冻结的 `80% / 95%` 阈值定级（`auth` → level 2、`rate_limited`/`exhausted` → level 2、`79.99%` → level 0、`80%`/`94.99%` → level 1、`95%`/`99.99%` → level 2 阈值阻断且不推断限流、`100%` → level 2 明确耗尽、`unknown`/解析失败/无有效窗口 → level 1 并标记额度未知），与脚本头部声明完全一致。
   - `scripts/council-run.sh` 在阶段内调用 `quota-preflight.sh` 时仅局部传入 `ZHIPU_BALANCE_FILE`，进入席位编排或启动任何原生席位子进程前 `unset ZHIPU_BALANCE_FILE`。
   - 固定输出明细：
     - `数据来源：智谱官方用量 API（实时，不消耗额度）`
     - 各有效窗口行含已用/剩余百分比、状态图标（`✅`/`⚠️`/`⛔`）与格式化重置时间（仅当 `next_reset_at` 存在时输出；缺省时显式输出「未提供重置时间」，不伪造时间），确保 `worker.py` 的 `_balance_fingerprint` 与 `preflight_resume_at` 可确定性解析。
   - **合成多候选回归**：脚本支持同时提供多个兼容路由余额文件（如 `DEEPSEEK_BALANCE_FILE` + `OPENCODE_BALANCE_FILE` + `ZHIPU_BALANCE_FILE`）时按最高风险等级合并输出（仅作为脚本自身健壮性回归测试，站点仍严格限制同配置单路由）。
   - 在 `AI-Discussion-Group` 新增对应脚本单元测试覆盖全部智谱状态、边界阈值、原生子进程环境剥离与多候选合并。
2. **本仓锁提交与全量关联同步**：
   - 外部 PR-1 合并后，在本仓同一原子交付 PR-2 中同步更新以下全部文件与断言：
     - `discuss/discussion-group.lock`（更新至新验证 40 位提交 SHA 与日期）；
     - `discuss/fixtures/discussion-group/`（运行 `python3 discuss/test_discussion_compat.py --regenerate <AI-Discussion-Group目录>` 全量重生成并新增智谱兼容场景样本，复核 diff 确认无旧「额度未知」残余）；
     - `src/services/discussion-models.js` 的 `defaultsV2().engine.discussionCommit`；
     - `src/content/group.js` 顶部注释与 `GROUP.source` 的 7 位短提交号和校验日期；
     - `discuss/test_r4_tracking.py`（`ContractPinTests`）、`test/fixtures/r4-tracking-metrics.json`、`test/fixtures/r4-auto-revision.json`、`test/r4-tmp.test.js` 中硬编码的锁定提交 SHA；
     - `docs/` 中引用当前锁定提交/日期的说明段落。

---

### 4.7 用量归档、账号变化与后台动态

1. **`claude_usage()`**：新增 `zhipu_route = self.get_active_zhipu_route()` 分支（位于 native `/usage` 之前），查询并经 `sanitize_zhipu_balance_snapshot()` 脱敏后返回 JSON 字符串 `{"provider": "zhipu", "status": ..., "windows": [...]}`（查账失败或无有效窗口时如实记录 `status: "unknown"`/`"auth"` 与空窗口，不冒充 0%）。
2. **`parse_zhipu_usage(raw)` 与 `account_change()`**：
   - 解析阶段前（`pre`）与阶段后（`post`）快照中的 `rolling_5h`（5 小时）与 `weekly`（周）窗口；
   - 逐窗口比较：
     - 任一侧缺失、查账失败或对应窗口不存在 → 标记 `status: "missing"`（或 `"unknown"`），摘要写「额度未知/缺失」，绝不记为 `0%` 或正常；
     - 若前后 `next_reset_at` 发生变化（超出小幅时钟抖动容差）或 `post.used_percent < pre.used_percent` → 标记 `status: "reset"`，记录重置后当前用量，**严禁记录负消耗**；
     - 若 `post.used_percent >= pre.used_percent` 但两侧均缺少 `next_reset_at` 无法确认是否跨窗口且存在不可比信号，或窗口集合变化 → 标记 `status: "incomparable"`，摘要注明「窗口变化不可比」；
     - 正常同窗口递增 → 计算 `net = round(post - pre, 2)`，标记 `status: "ok"`（并发/未核验沿用既有规则）。
3. **`record_stage_usage()`**：
   - 归档写入 `sota/usage/<stage>/host.json`（沿用既有 JSON 结构，不改 schema），`claude_usage` 保留 `provider: "zhipu"`、脱敏前后快照与逐窗口变化；
   - 后台动态写入中文摘要（例如「智谱 GLM 用量：5 小时 +2.5%（32.5% → 35.0%），周 +0.5%（18.0% → 18.5%）」；遇重置写「窗口已重置，当前 XX%」；遇缺失写「智谱 GLM 额度未知/缺失」）；
   - 不影响原生 Claude、DeepSeek 与 OpenCode 兼容路由的既有归档字段与文案口径。

---

### 4.8 部署合并、登录检查、版本号与文档

1. **路由自动合并（`deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 两处同步）**：
   - 两处内联 Python 合并脚本的 `official_endpoints` 均新增 `"route-zhipu-compat": {"https://open.bigmodel.cn/api/anthropic"}`；
   - `deprecated_models` 不为 `route-zhipu-compat` 预设任何未来弃用模型；
   - 升级部署时自动将 `route-zhipu-compat` 追加至已有服务器 `/etc/ai-sota-routes.json`；若宿主机已有同 ID 自定义端点，保留原值并输出告警（配合 §4.2.2 运行期与站点侧漂移阻断）；运维私有路由及自定义模型完全保留。
2. **登录检查与凭据权限**：
   - `deploy/discuss-setup.sh` 登录检查（`COMPAT_ROUTES_PY_BEGIN..END`）已通用判断任意非 `native`/`route-anthropic-native` 路由，补充测试验证启用 `route-zhipu-compat` 时不会误报 Claude 官方 CLI 未登录；
   - `/etc/ai-sota-routes.secrets.json` 继续保持 `chown $DISCUSS_WORKER_USER:$DISCUSS_WORKER_USER` 与 `chmod 600`，模型用户 `aidg` 不可读。
3. **版本与文档（在代码实施 PR 中同步，本方案 PR 不修改）**：
   - 本次为向下兼容的新功能接入，代码实施合并前将项目版本从 `v1.91.0` 升至 `v1.92.0`（同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`），执行器 `discuss/worker.py` `VERSION` 从 `1.22.0` 升至 `1.23.0`；
   - 仅同步更新有内容变动的文档：`docs/discussion-worker.md`、`docs/discussion-model-settings.md`、`docs/deployment.md`、`README.md` 功能概览表、`CHANGELOG.md`，并更新其版本基线与日期；文档明确说明「所有 Claude 席位同路由」与「质疑/核验异构互斥」的使用搭配方式。

---

## 5. 测试与验收

### 5.1 CI 自动测试项（受控本地 HTTP 服务与合成数据，无真实云凭据）

所有自动化测试严格使用合成数据与本地回环 HTTP 服务，逐条覆盖 Issue #363 全部 10 项验收条件：

| Issue 验收项 | 覆盖范围与断言要点 | 目标测试文件 |
|---|---|---|
| 1. 路由登记、保存校验与来源治理 | `route-zhipu-compat` 登记加载、后台下拉与 datalist 渲染（无 `*`）；未登记路由/未映射模型/非 `approved-route`/同配置混用多 Claude 路由均被拒；核验席 `zhipu:glm` 得 `votingPolicy=ordinary_required`；终审仍限 `codex` + `openai:gpt`；异构守卫与法定人数不变；兼容路由保存校验强制短请求 probe 不走目录短路 | `test/discussion-models.test.js`、`discuss/test_model_capabilities.py` |
| 2. 凭据隔离、保存校验无回退与代理错误白名单 | 验证既有优先级 **systemd `CREDENTIALS_DIRECTORY` > 受保护 secrets JSON > `ROUTE_SECRET_CRED_ZHIPU_COMPAT`**（含三来源共存、JSON+env 共存、secrets JSON 权限非 `0600` 失败关闭回归），验证保存校验/预检/派发/归档共用同一调度器凭据解析结果；不读 `agent.env`/OpenCode 凭据/未声明 env；`probe()` 无 `proxy_base` 或无 `proxy_token` 时直接失败，禁止回退向子进程注入长期密钥；`LoopbackProxy` 智谱错误响应白名单（合成 HTTP 400/401/429/500 含敏感标记及重定向/网络异常含敏感文本，保存 probe 与运行时双路径均零敏感标记/异常原文泄漏、仅返回固定分类与脱敏业务码，正常 200 JSON/SSE 完整透传）；会话 env、参数、日志、心跳、快照、审计均不含长期密钥 | `discuss/test_model_capabilities.py`、`discuss/test_worker.py`、`test/worker.test.js` |
| 3. 代理改写与票源证明 | `LoopbackProxy` 按路由映射改写 `model`、拒绝重定向与非白名单路径、校验 JSON/SSE 上游响应 `model`；账本含 `routeId`/`routeRevision`/`requestModel`/`expectedModel`/`actualModel`/`modelVerified`/`canonicalOriginKey`/`responseSha256`；响应模型不符、映射缺失或证据缺失时失败 | `discuss/test_worker.py`、`discuss/test_model_capabilities.py` |
| 4. `[1m]` 与上下文窗口策略 | 默认无 `[1m]` 后缀、不注入 DeepSeek 压缩/输出环境变量；若实测启用则覆盖 `claude_route_runtime`、宿主预期模型集合与响应核对；DeepSeek/OpenCode 既有路由回归通过 | `discuss/test_worker.py`、`test/discussion-models.test.js` |
| 5. 智谱用量查询与解析矩阵 | 合成 HTTP 服务全量覆盖：Bearer 单形态校验、`success=false`/`code=401/403/1001`（含 HTTP 200）、HTTP 401/403/402/429、空 `limits`、仅 5 小时窗口、仅周窗口、5 小时+周双窗口、`TIME_LIMIT` 排除、`nextResetTime` 缺省与毫秒转秒、非 JSON、重定向拒绝、慢响应/超时/取消、>1 MiB 上限；**全边界阈值断言**：`79.99% → level 0 (ok)`、`80% → level 1 (warning)`、`94.99% → level 1 (warning)`、`95% → level 2 (quota_blocked，不推断限流)`、`99.99% → level 2 (quota_blocked，不推断限流)`、`100% → level 2 (exhausted)`；验证单有效窗口与未知状态在讨论和翻译解读中的不同判定；错误正文不回显密钥 | `discuss/test_worker.py` |
| 6. 三路径预检、快照清理与指纹一致 | 讨论阶段手工刷新、翻译解读单 Runner 定向预检（含手工刷新）、`PREFLIGHT_SCOPED=1` 自动阶段预检均正确注入 `ZHIPU_BALANCE_FILE` 并解析出 `数据来源：智谱官方用量 API（实时，不消耗额度）` 与窗口明细；成功/失败/取消路径均无随机余额文件残留；阶段内 active 快照正确透传；缺失/未知在翻译解读被拒，合法智谱余额不再被误拒；GLM 业务错误码在 Claude 诊断中正确分类 | `discuss/test_worker.py`、`discuss/test_discussion_compat.py`、`test/worker-preflight.test.js` |
| 7. 混合场景隔离与裁剪保真 | 智谱兼容 Claude + 原生 Codex / OpenCode Go / 原生 `zhipuai-coding-plan` 混合按最高风险合并；使用**真实替身子进程（记录收到的 `os.environ` 与 `sys.argv`）**验证主预检原生 `codex`/`agy`、原生 `opencode`、阶段内 `council-run.sh` 再次预检后的席位编排、`CouncilDispatch` 与 Codex 终审均未收到 `ZHIPU_BALANCE_FILE` 或兼容路由长期凭据；逐席短请求规则不变；OpenCode Go 映射 GLM 仍只查 Go 账户；脚本合成多候选（DeepSeek+OpenCode+Zhipu）合并回归；验证 worker 8 行限制与站点 `compactWorkerPreflight` 裁剪后仍保留失败分类及智谱 Provider 摘要 | `discuss/test_worker.py`、`discuss/test_discussion_compat.py`、`test/worker-preflight.test.js` |
| 8. 用量归档与账号变化 | `claude_usage`/`account_change`/`record_stage_usage` 覆盖：正常递增、单窗口、窗口重置（`next_reset_at` 变更或 `post < pre`，不记负消耗）、不可比/缺失/失败（明确标未知/缺失，不冒充 0%）；原生 Claude/DeepSeek/OpenCode 归档回归不变 | `discuss/test_worker.py` |
| 9. 锁定脚本、契约样本与全仓提交对齐 | 外部 `AI-Discussion-Group` `scripts/quota-preflight.sh` 与 `scripts/council-run.sh` 单元测试通过；`AI-SOTA` 锁提交与重生成样本、`defaultsV2().engine.discussionCommit`、`GROUP.source`、r4 合成样本与断言完全匹配，`DISCUSSION_GROUP_DIR` 实时脚本测试、离线样本测试、`test/version.test.js`、`test/views.test.js`、`test/r4-tmp.test.js`、`discuss/test_r4_tracking.py` 与 `node scripts/check-pre-merge.mjs` 均通过 | `discuss/test_discussion_compat.py`、`test/version.test.js`、`test/views.test.js`、`test/r4-tmp.test.js`、`discuss/test_r4_tracking.py`、`AI-Discussion-Group` 预检测试 |
| 10. 部署合并、局部漂移阻断与登录检查 | `deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 合并测试：新增 `route-zhipu-compat`、保留运维自定义端点并告警、不删除私有路由；同 ID 端点漂移存在时，`info()`、`defaultsV2()`、设置页禁用/告警展示以及无关路由（`native`/DeepSeek/OpenCode）的保存/重置/手工刷新均保持正常，仅引用漂移 `route-zhipu-compat` 的配置被站点与执行器 fail-closed 阻断且绝不向漂移地址发凭据；登录检查不误报 Claude 官方未登录；无 DB 迁移与接口变更 | `test/deploy.test.js`、`test/discussion-models.test.js`、`test/worker-preflight.test.js`、`discuss/test_worker.py` |

CI 运行验证命令（代码阶段）：
- `npm test`（含 Node 测试及自动调用的 `discuss/test_worker.py`、`discuss/test_model_capabilities.py`、`discuss/test_discussion_compat.py`）
- `DISCUSSION_GROUP_DIR=<已验证AI-Discussion-Group目录> python3 -m unittest discuss/test_discussion_compat.py`
- `node scripts/check-pre-merge.mjs`

### 5.2 部署前人工核验项（需真实凭据 / 生产宿主机环境）

以下检查点依赖真实 GLM Coding Plan 订阅 Key 或生产宿主机权限，不可在无凭据 CI 沙盒中替代。**请维护者在部署候选版本前完成核验，并在 Issue #363「维护者预核验」段以 Markdown 复选框逐项登记（未完成 `- [ ]`，完成后改为 `- [x]`）**：

1. **智谱官方 Anthropic 兼容端点与 CLI 实测核验**
   - **环境**：服务器模型运行环境（脱敏执行，严禁将真实 Key 写入仓库、命令历史或日志）。
   - **核验步骤**：
     1. 使用真实 GLM Coding Plan Key 只读核对 `https://open.bigmodel.cn/api/anthropic` 认证头兼容性（确认 `x-api-key` 与 `Authorization: Bearer` 单独及同时发送是否均被接受）；
     2. 核对当前 BigModel CN Coding Plan 实际可用 GLM 模型清单，确定最终写入 `discuss/claude-routes.default.json` 的显式模型列表及是否需要 `upstreamModel` 映射；
     3. 通过受控本地代理以实际 `claude --safe-mode --print --model <模型>`（含实际思考强度参数）发起短请求，核查：流式/非流式响应中返回的 `model` 字段与请求/映射是否一致；不带 `[1m]` 时是否正常工作、是否需要 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 等上下文参数。
   - **预期结果**：获得明确的可用模型清单、认证头结论、响应 `model` 一致性结论与 `[1m]`/上下文参数结论，并将脱敏结论记录到 Issue #363。
2. **宿主机凭据文件权限与隔离边界核验**
   - **环境**：生产/目标部署服务器。
   - **核验步骤**：
     1. 执行 `stat -c "%a %U" /etc/ai-sota-routes.secrets.json`（若首次部署尚无该文件，记录现状并在部署后复核）；
     2. 切换至实际模型用户（`aidg`）执行 `test ! -r /etc/ai-sota-routes.secrets.json && echo ISOLATED`。
   - **预期结果**：文件权限严格为 `600`、属主为 `aidg-worker`，且模型用户确认不可读（输出 `ISOLATED`）。

### 5.3 上线后验收项（候选版本部署后）

1. 在后台模型设置页选择 `route-zhipu-compat` 与已映射 GLM 模型保存配置，确认强制短请求 probe 通过并原子激活；
2. 分别执行一次后台「讨论执行器」阶段手工刷新与一次翻译解读单 Runner 定向预检，确认均显示 `数据来源：智谱官方用量 API（实时，不消耗额度）` 及 5 小时/周窗口明细；
3. 使用测试议题至少跑完一个讨论阶段，核对 `sota/preflight.txt`、`sota/usage/*/host.json`、票源证据账本与后台动态中文摘要，并验证阶段结束/失败/取消后无密钥残留与临时 `zhipu-balance-*.json` 残留；
4. 复核部署后 `/etc/ai-sota-routes.secrets.json` 权限为 `600 aidg-worker` 且模型用户不可读；若存在自定义端点漂移配置，核对部署保留并告警且官方路由被安全阻断。

---

## 6. 风险与回滚

### 6.1 主要风险与缓解

| 风险场景 | 触发后果 | 缓解措施 |
|---|---|---|
| 智谱上游模型名/响应 `model` 字段与请求名存在别名差异 | `LoopbackProxy` 票源核对 `modelVerified=false` 导致保存校验与运行时全部失败 | 部署前人工核验实测流式响应 `model` 字段，仅按实测写入精确 `upstreamModel`，严禁盲猜或放宽核对 |
| 智谱官方 Anthropic 端点同时收到 `x-api-key` 与 `Authorization: Bearer` 出现冲突 | 代理派发认证失败 | 维护者预核验先行确认；若冲突则按实测为该路由指定单一认证头 |
| 上游用量接口字段变动或业务错误码变更 | 查账落入 `unknown`，讨论阶段标风险、翻译解读被拒 | 解析严格先验 `code`/`success` 并 fail-closed，不静默放行；异常信息仅含固定分类码便于运维定位 |
| `AI-Discussion-Group` 锁脚本与 `AI-SOTA` 交付不同步 | 兼容路由被旧脚本判「额度未知」，翻译解读不可用 | 实施顺序强制先合外部仓 PR-1 取得验证 SHA，再在本仓 PR-2 原子合入路由登记、执行器、锁提交、样本、部署与版本 |
| 宿主机 `/etc/ai-sota-routes.json` 同 ID 端点被手工改为第三方反代 | 若不拦阻可能向非官方地址发送官方凭据或冒用官方额度 | 部署保留并告警，站点仅对引用该漂移路由的配置拒保存/刷新并在设置页禁用该选项（不影响其他无关路由），执行器按三元官方身份 fail-closed |
| 启用 `route-zhipu-compat` 后同配置误混原生 Claude 或质疑/核验同源 | 配置保存被拒绝，管理员困惑 | 保持既有同路由与异构守卫不放松，在 `docs/discussion-model-settings.md` 明确给出合规搭配示例 |

### 6.2 回滚边界

- **零数据库迁移**：本需求不涉及任何 SQLite schema 变更或历史数据改写。
- **配置级即时回滚**：若上线后发现智谱端点异常，管理员可在后台将 Claude 执行器路由切回 `native`、`route-deepseek-compat` 或 `route-opencode-compat` 并重新保存校验，在途议题沿用冻结快照不受影响；亦可从 `/etc/ai-sota-routes.secrets.json` 移除 `cred-zhipu-compat`（或更高优先级的 systemd 凭据）立即停用。
- **版本级整包回滚（遵循 `docs/deployment.md` 整包恢复契约）**：`deploy/deploy.sh rollback` 仅切换站点镜像，其 `check_discussion_rollback` 会比对目标版本 `discuss-releases/<版本>.sha256` 与当前执行组件摘要；本次升级改动 `worker.py`、`model_capabilities.py`、`claude-routes.default.json`、`/etc/ai-sota-routes.json` 与讨论组锁提交，必然触发该守卫停止（**不修改现有回滚守卫**）。回退须执行人工整包恢复：
  1. 保持维护模式并停止 `ai-sota-discuss` 执行器，确认无在途议题；
  2. 处理仍引用 `route-zhipu-compat` 的活动模型配置（在后台切回 `native`/既有兼容路由，或按升级前数据库备份恢复）；
  3. 同步恢复匹配的站点镜像、执行器文件、只读 `discussion-scripts`、旧锁提交对应的讨论组副本、服务配置与 `/etc/ai-sota-routes.json`（长期凭据由管理员独立核对，不从发布记录取回）；
  4. 复核组件摘要一致性、CLI 登录与模型可用性并完成封闭验收后，再解除维护、恢复服务。

### 6.3 需维护者确认的假设与决策点

1. **随包初始模型清单与 `[1m]` 行为**：本方案默认随包显式列出维护者预核验确认的 BigModel CN Coding Plan 可用 GLM 模型，且默认不追加 `[1m]` 后缀及 DeepSeek 压缩窗口环境变量；最终列表与是否注入 `[1m]` 以部署前实机核验结论为准。
2. **`model_capabilities.py` 无代理/无令牌禁止回退的适用面**：本方案将 `probe()` 禁止回退直注长期密钥适用于所有非原生 Claude 兼容路由（含 `route-zhipu-compat`、DeepSeek 与 OpenCode），确保安全不变量统一无例外；代码阶段将核查既有 `discuss/test_model_capabilities.py` 用例并在必要时补齐代理替身。

---

## 7. 实施顺序

本需求横跨外部仓库与本仓，拆分为 **2 个原子、各自可独立验证的 PR**，彻底消除拆分本仓路由登记与锁提交/版本/文档所带来的半成品可部署状态与自检冲突：

1. **PR-1（`zxq1002/AI-Discussion-Group`）：预检脚本智谱兼容分支、环境隔离与契约测试**
   - 改造 `scripts/quota-preflight.sh` 支持 `ZHIPU_BALANCE_FILE`（统一 `80% / 95%` 阈值，边界 `79.99/80/94.99/95/99.99/100`，入口读入局部变量后立即 `unset`、启动原生 CLI 前 `env -u ZHIPU_BALANCE_FILE`，含单/双窗口、重置时间缺省、认证受阻、额度阻断/耗尽/限流、未知回退、固定来源文案 `数据来源：智谱官方用量 API（实时，不消耗额度）` 及多候选合并）；
   - 改造 `scripts/council-run.sh` 阶段内局部传递 `ZHIPU_BALANCE_FILE`，进入席位编排或启动任何原生席位子进程前 `unset ZHIPU_BALANCE_FILE`；
   - 补齐脚本单元测试并合入主分支，取得已验证的完整 40 位提交 SHA。
   - **可独立验证**：该仓预检/编排脚本测试全绿，不破坏既有 native/DeepSeek/OpenCode 分支。
2. **PR-2（`zxq1002/AI-SOTA`，单一原子交付）：路由登记、站点与执行器改造、锁提交与全仓样本同步、部署合并、文档与版本发布**
   - 在 PR-1 合入并取得验证 SHA 后，**一次性原子交付**全部本仓改动（严禁把默认路由登记或 `worker.py` 改动与锁提交/样本/文档/版本拆分为两个可部署 PR）：
     - 新增 `discuss/claude-routes.default.json` 中的 `route-zhipu-compat`（基于维护者预核验确认的模型清单，无 `*`）；
     - 站点服务与视图：`src/services/discussion-models.js`（端点规范化、局部 `endpointDrifted` 标记、引用拦截、`defaultsV2().engine.discussionCommit`）、`src/services/worker-preflight.js`（`currentDiscussion` 仅拦截引用漂移路由的配置）、`src/views/discussion-models.js`（漂移选项禁用与告警条）、`src/content/group.js`（同步锁定短 SHA 与校验日期）；
     - 执行器与校验：`discuss/model_capabilities.py`（兼容路由 `probe()` 禁止无代理/无令牌回退直注长期密钥）、`discuss/worker.py`（复用既有凭据优先级、`LoopbackProxy` 智谱错误响应白名单、`is_official_zhipu_route`/`get_active_zhipu_route`、智谱用量查询与三路径预检、`preflight_failure_category` GLM 业务码适配、`CouncilDispatch`/`run_review` 排除 `ZHIPU_BALANCE_FILE`、`claude_usage`/`parse_zhipu_usage`/`account_change`/`record_stage_usage`）；
     - 锁提交升级与全量关联同步：`discuss/discussion-group.lock`、`discuss/fixtures/discussion-group/`（`--regenerate` 全量重生成并增补智谱及混合场景样本）、`discuss/test_r4_tracking.py`、`test/fixtures/r4-tracking-metrics.json`、`test/fixtures/r4-auto-revision.json`、`test/r4-tmp.test.js`；
     - 部署合并段：`deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 的 `official_endpoints`；
     - 全部单元/集成/契约/部署测试、文档更新（`docs/discussion-worker.md`、`docs/discussion-model-settings.md`、`docs/deployment.md`、`README.md`、`CHANGELOG.md`）与版本号同步（项目 `v1.91.0 -> v1.92.0`、执行器 `1.22.0 -> 1.23.0`）。
   - **可独立验证**：`npm test`、`DISCUSSION_GROUP_DIR=... python3 -m unittest discuss/test_discussion_compat.py` 与 `node scripts/check-pre-merge.mjs` 全绿，合入即具备完整可部署状态。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下局部实现细节不影响架构边界与对外契约，交由代码阶段结合单元测试与实测直接敲定：

1. `discuss/worker.py` 中智谱用量解析的内部辅助函数拆分方式、`sanitize_zhipu_balance_snapshot` 是复用扩展 `_BALANCE_KEEP_KEYS` 还是独立白名单函数。
2. `account_change` 中判断两个时间戳是否属于同一窗口的时钟抖动容差阈值（如 60 秒 vs 120 秒）及窗口中文摘要的具体标点措辞。
3. 智谱业务限流错误码集合在单测中的常量组织方式，以及 `preflight_failure_category` 内部正则表达式的复用形式。
4. `test/deploy.test.js` 抽测 `deploy/deploy.sh` 与 `deploy/discuss-setup.sh` 路由合并 Python 片段的测试夹具写法（直接提取合并段执行或构造临时文件沙盒）。
5. 自动化测试中用于指向受控本地 HTTP 服务的 `ZHIPU_USAGE_URL` / 官方端点常量 patch 方式（优先使用 `unittest.mock.patch` 模块常量，不新增生产环境开关）。
