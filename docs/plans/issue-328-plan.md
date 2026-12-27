# Issue #328 方案设计：修复宿主模型动态配置与监控口径不一致

> 版本 v1.84.1 · 更新日期 2026-12-27 · 状态：待实施

Relates to #328

## 1. 问题与目标

### 1.1 现状与痛点

当前执行器在 `discuss/worker.py` 中已支持按 protocol v2 议题冻结快照动态选择宿主模型与思考强度（`run_claude`），但阶段用量提示、私有用量归档、运行中心跳、启动日志及后台展示仍部分直接读取全局环境变量 `CLAUDE_MODEL`（来自 `CLAUDE_HOST_MODEL`），且跨议题/空闲状态未清理上次会话的 `init_model`，导致四类口径失真：

1. **告警误报**：当部署默认 `CLAUDE_HOST_MODEL=claude-opus-5-5`、v2 议题冻结宿主为 `deepseek-v4.1-flash` 且 CLI `init` 如实报告 `deepseek-v4.1-flash` 时，`record_stage_usage` 仍拿 `init_model` 与全局 `CLAUDE_MODEL` 比较，每个阶段重复发出“会话报告的模型与固定值不一致”告警。
2. **反向漏报**：当部署默认 `claude-opus-5-5`、v2 议题冻结宿主为 `deepseek-v4.1-flash`，而会话实际偏离为 `claude-opus-5-5` 时，因 `init_model == CLAUDE_MODEL` 反而静默放行，无法告警。
3. **归档失真与缺失静默**：`host_usage_record` 将 `requested_model` 硬编码为 `CLAUDE_MODEL or None`，导致私有 `host.json` 归档与实际请求脱节；当预期模型已固定但会话未报告 `init` 模型时，现有逻辑直接跳过核对而非标记“无法核实”。
4. **心跳与后台状态错配**：`heartbeat` 将 `hostModel` 固定填为 `CLAUDE_MODEL`、`hostEffort` 固定为空字符串；`run_topic` 退出至空闲或切换到新议题（含解读任务）时未重置 `self.init_model`，且心跳后台线程与主执行线程无快照同步，导致旧议题的 `actualHostModel` 在空闲态、新任务启动初期或新旧版本混部时被错误配对。

### 1.2 可量化成功标准

- **统一单一解析源**：同一次阶段执行的 CLI 启动参数、阶段核对告警、私有 `host.json` 归档与运行中心跳均复用同一份宿主解析结果；四个概念（部署默认值、本次有效请求模型、CLI 会话报告、多模型用量明细）在日志、归档和界面中明确区分。
- **零误报与零漏报（精确集合核对）**：默认值与冻结值不同且会话符合冻结值时，全流程多阶段与续做告警数为 0；会话偏离冻结值（含偏离值恰好等于部署默认值）时 100% 触发告警并同时列明预期值与报告值；缺少 `init` 报告时 100% 标记“无法核实”，不从 `model_usage` 推断宿主。
- **精确路由与运行标记兼容**：显式兼容路由映射仅认可“该阶段声明的请求模型 + 显式配置的非通配 `upstreamModel` + 已知 CLI 运行标记 `[1m]`”，禁止前缀/子串模糊匹配；旧协议（v1）、未指定模型、无效绑定及越权代理请求拒绝行为 100% 保持不变。
- **全生命周期无串题与向后兼容**：切换议题、进入空闲、运行解读任务及新旧版本混部时，不把上次会话报告与新任务或空闲态配对；历史 `host.json` 私有记录无需迁移即可继续读取。

---

## 2. 范围与非目标

### 2.1 本次范围

- **执行器宿主解析与监控口径统一（`discuss/worker.py`）**：
  - 抽取统一的阶段宿主解析逻辑，复用现有 v2/v1 绑定优先级、`get_host_route` 冻结路由校验与 `claude_route_runtime` 运行预算计算。
  - 将同一解析结果贯通到 `run_claude` 启动参数、代理令牌签发、`record_stage_usage` 阶段摘要与告警、`host_usage_record` 私有 `host.json` 归档以及 `heartbeat` 运行时状态快照。
  - 完善多阶段、重试、续做、解读任务与空闲切换时的宿主运行时状态生命周期重置及线程安全读取。
  - 修正启动日志措辞，准确标明 `CLAUDE_HOST_MODEL` 为部署默认宿主模型（v2 议题以冻结快照为准）。
- **站点心跳接收与必要后台展示（`src/routes/topics.js`、`src/services/discussion-models.js`、`src/views/admin-topics.js`、`src/views/discussion-models.js`）**：
  - 在 `POST /internal/worker/heartbeat` 中向后兼容地接收并校验作用域化的宿主运行时字段，对新旧混部做防错配保护。
  - 仅在必要的管理员后台视图中准确区分部署默认值、当前运行议题配置与本次会话报告，不向公开前台泄露任何内部状态。
- **测试与文档**：补充 Python 单元测试与 Node 集成/端到端回归测试（全合成样例）；代码实施 PR 同步更新 `discuss/worker.py` 的 `VERSION`、项目 patch 版本、`docs/discussion-worker.md`、`docs/discussion-model-settings.md` 与 `CHANGELOG.md`。

### 2.2 非目标与红线

- **不改变实际执行与安全控制策略**：不修改模型选择优先级、代理鉴权与模型越权拒绝（`LoopbackProxy`）、席位隔离与派发、投票/票源、Codex 终审、阶段失败策略、额度预检或任务队列行为。
- **不引入重型设施或数据迁移**：不新增独立监控服务、数据库表结构迁移、历史 `host.json` 或历史动态回写任务。
- **不通过掩盖手段规避告警**：禁止关闭兼容路由告警、禁止模型名前缀/子串模糊匹配、禁止通过修改生产部署默认值掩盖口径冲突。
- **不触碰外部仓库与控制面**：不修改外部讨论组仓库及锁定契约、不修改 `.github/` 与 `scripts/ci/` 控制面、不修改部署与回滚命令。
- **严守隐私边界**：测试与示例仅使用合成议题与模拟会话；私有配置、路由凭据、代理账本及内部用量记录严禁泄露至公开前台。

---

## 3. 现状与约束

### 3.1 当前数据流与缺陷定位

当前执行器单次议题执行中，宿主模型存在三条割裂路径：

1. **启动与代理路径（已动态化）**：`run_topic` 调用 `bind_model_config` 绑定议题冻结快照 `self.model_config`；`run_claude` 从 v2 `host.bindingRef` 读取 `modelId` 与 `effort`（非 v2 或未填时回退全局 `CLAUDE_MODEL` 与 `None`），再经 `get_host_route()` 校验冻结路由并经 `claude_route_runtime(host_route, host_model)` 得到实际传给 CLI 的 `--model`（DeepSeek 官方特定模型追加 `[1m]`）与运行环境变量；代理令牌绑定不含 `[1m]` 的 `host_model`。
2. **阶段核对与私有归档路径（仍静态化）**：`run_claude` 在流式事件 `system.init` 中将 `event["model"][:100]` 写入 `self.init_model`（未做空白归一化）；阶段结束后 `record_stage_usage` 调用 `host_usage_record(res, self.init_model, self.init_plugins)`，其中 `requested_model` 固定写 `CLAUDE_MODEL or None`；随后 `record_stage_usage` 直接比对 `CLAUDE_MODEL` 与 `host["init_model"]`，既不认识 v2 冻结宿主，也不认识显式 `upstreamModel` 或 `[1m]` 标记，且 `init_model` 缺失时静默跳过。
3. **心跳与后台展示路径（静态 + 串题残留）**：
   - `heartbeat` 独立线程发送 `modelConfig`，其中 `hostModel` 恒为 `CLAUDE_MODEL`、`hostEffort` 恒为 `""`、`actualHostModel` 直接无锁读取 `self.init_model`。
   - `run_topic` 的 `finally` 块只重置 `self.topic`、`self.model_config` 和 `self.state`，从未清空 `self.init_model`；`interpretation` 类型议题提前返回亦未清理；`process_model_job` 校验通过后会写入 `self.model_config` 并在空闲期保留。
   - 站点 `POST /internal/worker/heartbeat` 仅提取 5 个固定字段（`protocol`、`hostModel`、`hostEffort`、`actualHostModel`、`active`）写入 `meta.worker_status`（有 8,000 字节总长度预算）。后台 `src/views/discussion-models.js` 仅在 v1 表格渲染 `state.host`（标注“最近会话实际模型”），v2 面板与 `src/views/admin-topics.js` 的 `workerPanel` 未清晰区分部署默认与运行中宿主状态。

### 3.2 关键约束

- **路由与运行标记事实**：
  - `discuss/claude-routes.default.json` 中存在显式模型映射（如 `route-deepseek-compat` 将 `claude-opus-5-5` 映射为 `upstreamModel: "deepseek-v4-pro"`，将 `claude-sonnet-5-5` 映射为 `deepseek-flash`，以及直映 `deepseek-v4.1-flash -> deepseek-v4.1-flash`；`route-opencode-compat` 包含通配 `"*": {"upstreamModel": "*"}`）。
  - `claude_route_runtime` 仅在 DeepSeek 官方路由且解析后上游为 `deepseek-flash` 或 `deepseek-v4-pro` 时为 CLI 模型名附加 `[1m]` 后缀与压缩/输出预算环境变量；其他路由不附加 `[1m]`。
- **存储与接口预算**：`worker_status` 持久化为单个 JSON 字符串并受 8,000 字节上限保护，新增心跳字段必须精简、定长、白名单化。
- **并发与混部约束**：执行器心跳线程与主线程并发访问运行时状态；代码 PR 合入前需核对同时改动 `discuss/worker.py` 的并发 PR（本项独立于 #324、#325、#326）；线上发布存在站点与执行器先后升级的新旧混部窗口。
- **安全与隐私边界**：心跳接口仅限本机回环并校验 `Authorization: Bearer <workerToken>`；后台页面均受管理员鉴权与 CSP（禁止内联脚本）保护；阶段用量摘要通过 `internal=True` 写入内部动态，私有 `host.json` 留在讨论目录 `sota/usage/<tag>/` 内，两者均不向公开前台返回。

---

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 路由 / 组件 | 对应测试文件（已有 / 拟新增） |
| --- | --- | --- | --- |
| 已有（修改） | `discuss/worker.py` | `claude_route_runtime`、`host_usage_record`、`Worker.__init__`、`Worker.get_host_route`、`Worker.heartbeat`、`Worker.run_claude`、`Worker.record_stage_usage`、`Worker.run_stage`、`Worker.run_topic`、`Worker.run_interpretation_topic`、`Worker.main` | 已有：`discuss/test_worker.py`、`discuss/test_usage.py`、`discuss/test_compat_routes.py`、`test/worker.test.js`（拟在其中补充回归用例） |
| 拟新增（模块内） | `discuss/worker.py` | 阶段宿主解析与核对辅助（如 `resolve_host_spec`、`verify_host_model`、`Worker.host_runtime_snapshot` / 状态更新方法） | 已有测试文件扩展：`discuss/test_usage.py`、`discuss/test_worker.py`、`discuss/test_compat_routes.py` |
| 已有（修改） | `src/routes/topics.js` | `registerWorker` 内 `POST /internal/worker/heartbeat` | 已有：`test/worker.test.js`、`test/topics.test.js`（拟在 `test/worker.test.js` 补充心跳与混部用例） |
| 已有（修改） | `src/services/discussion-models.js` | `createDiscussionModels().info()` | 已有：`test/discussion-models.test.js`（拟补充运行态/空闲态与混部读取用例） |
| 已有（修改） | `src/views/admin-topics.js` | `workerPanel` | 已有：`test/worker.test.js`、`test/discussion-models.test.js`（拟补充视图渲染断言） |
| 已有（修改） | `src/views/discussion-models.js` | `discussionModelsBlock` | 已有：`test/discussion-models.test.js`（拟补充 v1/v2 展示口径与防串题断言） |
| 已有（只读复用） | `discuss/claude-routes.default.json`、`discuss/worker.py`（`LoopbackProxy`、`bind_model_config`） | 路由模型映射定义、代理鉴权与模型校验 | 已有：`discuss/test_compat_routes.py`（回归验证既有拒绝行为不变） |
| 已有（代码 PR 同步） | `docs/discussion-worker.md`、`docs/discussion-model-settings.md`、`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` | 文档口径、执行器 `VERSION` 与站点 patch 版本同步 | `node scripts/check-pre-merge.mjs`、`npm test` |

### 4.2 统一阶段宿主解析契约（`discuss/worker.py`）

新增纯逻辑解析辅助（与 `Worker.resolve_stage_host()` 配合），在每次阶段启动及议题绑定完成时产出结构化的不可变宿主规格对象（`host_spec`），成为启动参数、代理签发、阶段核对、私有归档与运行中心跳的**唯一数据源**。

#### 解析优先级（严格复用现有规则）

1. **部署默认值**：始终记录 `deployment_default_model = CLAUDE_MODEL or None`（单独保留，绝不覆盖 v2 冻结配置）。
2. **有效请求模型与思考强度**：
   - 当 `model_config.protocol == 2` 且 `host.bindingRef` 命中 `model_config.bindings` 中对应绑定项时：
     - 若绑定项存在非空 `modelId`：`requested_model = modelId`，`source = "topic_frozen"`；否则回退至部署默认值（`source = "deployment_default"` 或 `"cli_default"`）。
     - 若绑定项存在非空 `effort`：`effort = effort`，否则为 `None`。
   - 当 `model_config` 为空或 `protocol == 1`（旧协议）时：
     - `requested_model = CLAUDE_MODEL or None`，`source = "deployment_default" if CLAUDE_MODEL else "cli_default"`，`effort = None`。
3. **冻结路由与 CLI 运行参数**：
   - 复用 `self.get_host_route()` 获取并校验兼容路由（缺失冻结路由、版本不匹配、模型不在 `route.models` 中时仍直接抛出 `RuntimeError` 拒绝派发）。
   - 复用 `claude_route_runtime(host_route, requested_model)` 得到 `(cli_model, runtime_env)`；`run_claude` 的 `--model` 传入 `cli_model`、`--effort` 传入 `effort`，代理令牌签发仍绑定不含 `[1m]` 的 `requested_model` 与 `host_route`。
4. **精确预期核对集合（`expected_models`）**：
   - 当 `requested_model` 为 `None`（`source == "cli_default"`，未指定模型）时，`expected_models = ()`（不触发模型不一致告警）。
   - 当 `requested_model` 非空时，按去重保序构建精确集合：
     - 必含 `requested_model`；
     - 若 `cli_model` 非空且与 `requested_model` 不同（即 `claude_route_runtime` 主动附加了已知运行标记 `[1m]`），加入 `cli_model`；
     - 若 `requested_model` 自身以已知运行标记 `[1m]` 结尾，加入剥离该精确后缀后的基础模型名；
     - 若存在 `host_route`，仅查看 `host_route["models"]` 中与 `requested_model` 精确匹配的条目（不从其他模型借用，也不把通配符 `"*"` 当作任意放行）：若该条目显式声明了非空且不等于 `"*"` 的 `upstreamModel`，将其加入 `expected_models`。
   - **严禁模糊匹配**：核对时禁止前缀匹配、子串匹配、日期版本宽松匹配或大小写忽略。已知 CLI 运行标记目前仅登记 `[1m]`；核对仅接受 `init_model in expected_models`（或 `init_model` 精确以 `[1m]` 结尾且剥离 `[1m]` 后精确命中 `expected_models`；详见第 8 节假设说明）。

### 4.3 阶段核对、告警口径与私有归档（`record_stage_usage` 与 `host_usage_record`）

#### 流式 `init` 采集归一化

- 在 `run_claude` 的 `consume` 中，对 `type == "system"` 且 `subtype == "init"` 事件的 `model` 字段做 `.strip()[:100]` 归一化；空字符串或纯空白按 `None`（未报告）处理，避免空串绕过缺失判定。

#### 四态核对语义（`verify_host_model`）

| 状态 | 触发条件 | 阶段内部动态提示（`internal=True`） | 是否告警 |
| --- | --- | --- | --- |
| `matched` | `expected_models` 非空且 `init_model` 精确命中核对集合 | 展示本次预期请求模型（标明来源：议题冻结 / 部署默认）、会话报告模型与用量明细 | 否 |
| `mismatch` | `expected_models` 非空、`init_model` 非空且未命中核对集合（含 `init_model == CLAUDE_MODEL` 的反向偏离） | 追加明确告警：同时列出预期集合与会话报告值 | 是 |
| `unverified` | `expected_models` 非空但 `init_model` 为 `None`（未报告） | 追加明确提示：会话未报告 `init` 模型，无法核实是否与预期一致；**严禁**从 `model_usage` 推断宿主 | 是（无法核实提示） |
| `unpinned` | `expected_models` 为空（未固定模型，沿用 CLI 默认） | 标明“未固定，沿用 CLI 默认”，如实展示会话报告（或“未报告”）与用量明细 | 否 |

- **消息兼容性**：阶段摘要继续保持 `f"{STAGE_NAME[stage]}用量：..."` 前缀及后续用时、API 等价成本、Claude 5 小时/7 天窗口、DeepSeek/OpenCode 余额与席位用量格式，避免破坏既有日志阅读习惯与测试断言。
- **多模型用量明细隔离**：`model_usage` 仅作为“用量明细”独立展示与归档（如宿主调用子代理产生 Haiku 用量时，不拿 `model_usage` 的键替代 `init_model` 参与宿主一致性判定）。

#### 私有 `host.json` 归档契约与历史兼容

`host_usage_record(res, init_model, init_plugins=None, *, host_spec=None)` 保持旧调用签名向后兼容（未传 `host_spec` 时回退到原有 `CLAUDE_MODEL or None`），正常阶段调用均传入本次 `run_claude` 使用的 `host_spec`：

```json
{
  "requested_model": "deepseek-v4.1-flash",
  "requested_model_source": "topic_frozen",
  "requested_effort": "high",
  "deployment_default_model": "claude-opus-5-5",
  "cli_model": "deepseek-v4.1-flash",
  "expected_models": ["deepseek-v4.1-flash"],
  "model_verification": "matched",
  "init_model": "deepseek-v4.1-flash",
  "init_plugins": [],
  "model_usage": {}
}
```

- **原值保留**：`init_model` 与 `model_usage` 保持原始采集结果不变，不做覆写或清洗。
- **历史可读**：全部新增字段均为纯增量可选键；既有字段名与类型完全不变，历史 `host.json` 无需回写或迁移即可直接读取。

### 4.4 运行中心跳、生命周期与新旧混部契约

#### 执行器侧状态机与线程安全（`discuss/worker.py`）

在 `Worker` 中维护受 `self.lock` 保护的原子宿主运行时快照 `self.host_runtime`（由 `heartbeat` 线程通过 `host_runtime_snapshot()` 一次性复制读取，与 `activity_snapshot()` 保持一致的锁保护模式）：

| 生命周期节点 | `hostScope` | `hostModel` / `hostEffort` | `actualHostModel` / `actualHostTopic` / `actualHostStage` |
| --- | --- | --- | --- |
| 启动初始化 / 空闲 / `process_model_job` 后 | `"idle"` | `CLAUDE_MODEL` / `""`（同时通过 `defaultHostModel` 明确标识部署默认值） | `""` / `""` / `""` |
| 进入 `run_topic`（绑配置前）或进入 `interpretation` | `"idle"` | 重置为部署默认 / `""` | **立即清空**（清除上个议题残留的 `self.init_model`） |
| `bind_model_config` 完成后（讨论议题） | `"topic"` | 本议题解析后的 `requested_model` / `effort`（及 `hostModelSource`） | `""` / 议题 `publicId` / `""` |
| `run_claude` 启动阶段尝试前 | `"topic"` | 本阶段 `host_spec` 的 `requested_model` / `effort` | 清空 `actualHostModel`（等待本阶段 `init` 事件），写入当前 `stage` |
| 收到本阶段 `system.init` 非空 `model` | `"topic"` | 保持当前阶段 `host_spec` | 仅当运行时仍属于当前 `topic` 与 `stage` 时原子写入 `actualHostModel` |
| `run_topic` / `run_interpretation_topic` `finally` | `"idle"` | 还原为部署默认 / `""` | **立即清空** `self.init_model` 与快照中的会话字段 |

- **向旧站点兼容（新执行器 → 旧站点）**：心跳保留原有的 5 个顶层 `modelConfig` 字段（`protocol`、`hostModel`、`hostEffort`、`actualHostModel`、`active`）。旧站点忽略未知增量字段，但在讨论运行期间仍能直接获得正确的 `hostModel`（本次议题生效值）、`hostEffort`（本次思考强度）以及按阶段/议题及时清空的 `actualHostModel`，立刻消除运行中失真与跨题串连。

#### 站点心跳接收与混部防护（`src/routes/topics.js`）

`POST /internal/worker/heartbeat` 在现有 `modelConfig` 基础上白名单接收增量可选字段：

- `defaultHostModel`（字符串，上限 80）
- `hostScope`（枚举白名单：`'topic' | 'idle'`，否则 `''`）
- `hostModelSource`（枚举白名单：`'topic_frozen' | 'deployment_default' | 'cli_default'`，否则 `''`）
- `actualHostTopic`（字符串，上限 40）
- `actualHostStage`（字符串，上限 40）

入库前执行防串题校验（同时兼容新/旧执行器）：

1. **新版执行器（`hostScope` 非空）**：
   - 当 `hostScope !== 'topic'` 或 `status.state === 'idle'` 时，强制清空 `actualHostModel`、`actualHostTopic`、`actualHostStage` 与 `hostEffort`。
   - 当 `hostScope === 'topic'` 且 `status.activity?.topic` 与 `actualHostTopic` 均非空但不一致时，强制清空 `actualHostModel`，杜绝跨议题配对。
2. **旧版执行器（`hostScope` 为空，新站点 ← 旧执行器混部）**：
   - 旧版执行器不会在空闲或切题时重置 `init_model`，且 `hostModel` 恒为全局默认值。
   - 站点读取上一条 `worker_status`：若当前 `status.state === 'idle'`、无活动议题（`!status.activity?.topic`），或活动议题发生变化（`status.activity.topic !== prev?.activity?.topic`），直接丢弃旧版上报的 `actualHostModel`（置空），防止把上一议题的会话模型配对到空闲态或新任务上；并在展示层通过 `hostScope === ''` 识别为旧版心跳，仅标注“部署默认（旧版执行器）”，不冒充本次议题冻结配置。
3. **8,000 字节预算**：增量字段合计不足 200 字节，保留既有 `agents` 与 `activity.tools` 降级裁剪逻辑不变。

### 4.5 后台展示与启动日志微调

- **`src/services/discussion-models.js`（`info()`）**：除现有 `host`（即 `worker_status.modelConfig`）外，顺带向视图提供执行器当前状态摘要（`workerState`、`workerTopic`、`workerStage`，均取自同一份 `worker_status`），避免页面在空闲态或切题态误读缓存字段。
- **`src/views/admin-topics.js`（`workerPanel`）**：当 `w.modelConfig` 存在时，在执行器状态面板补充一行精简只读信息：
  - 运行讨论议题（`hostScope === 'topic'` 且非空闲）：展示“本次议题宿主模型（标明议题冻结/部署默认/CLI 默认）· 思考强度 · 本次会话报告（未收到 `init` 时显示待初始化）”。
  - 空闲或非讨论任务（`hostScope === 'idle'` 或 `state === 'idle'`）：仅展示“部署默认宿主模型”，不展示历史 `actualHostModel`。
  - 旧版执行器（`hostScope` 缺失）：展示“部署默认宿主模型（旧版执行器）”，不将未绑定作用域的 `actualHostModel` 配对到当前任务。
- **`src/views/discussion-models.js`（`discussionModelsBlock`）**：
  - **v2 视图**：在配置表下方增加简洁只读说明行，明确区分“上方配置为新建议题冻结模板”、“执行器部署默认宿主模型（仅 v1 或未指定时回退）”以及“运行中议题当前宿主与会话报告（空闲时不显示上次会话）”。不改动任何表单字段名与校验逻辑。
  - **v1 视图**：更新既有“宿主会话（只读）”行文案，区分“部署默认宿主模型”与“当前运行会话报告”（空闲或旧版未绑定作用域时不误标为本次会话）。
- **启动日志（`discuss/worker.py` `main`）**：将启动提示修改为明确语义，如 `部署默认宿主模型：<CLAUDE_MODEL>（v2 议题以冻结快照为准，仅 v1 或未指定宿主模型时回退）` 与 `未设置部署默认宿主模型（CLAUDE_HOST_MODEL 为空），v1 或未指定宿主模型时沿用 Claude Code 默认模型`。

### 4.6 失败与降级路径

- **冻结路由缺失 / 版本漂移 / 未声明模型映射**：`get_host_route()` 在启动 `claude` 前继续抛出 `RuntimeError` 中断议题，不回退默认 Anthropic 端点，也不下发代理令牌。
- **代理越权模型请求**：`LoopbackProxy` 仍按 `host_spec.requested_model` 校验实际请求模型，越权返回 403 拒绝，不因监控核对集合包含 `upstreamModel` 而放宽代理入站校验。
- **阶段早期失败、超时或异常退出（无 `init` 或无 `result`）**：`record_stage_usage` 仍使用该阶段已解析的 `host_spec` 写出 `host.json`；若无 `init_model` 则如实记录 `init_model: null`、`model_verification: "unverified"` 并输出“无法核实”提示，绝不崩溃或阻塞阶段清理。
- **阶段记录写盘失败**：延续现有容错策略（记录日志，不影响主流程或阻塞 `finally` 释放状态），且 `run_topic` 的 `finally` 无条件清空宿主运行时状态。

---

## 5. 测试与验收

### 5.1 验收矩阵（逐条对应 Issue #328 验收条件）

| Issue 验收条件 | 核验类型 | 覆盖测试文件与核心场景 | 预期结果 |
| --- | --- | --- | --- |
| 1. 覆盖误报与反向漏报；默认值与冻结值不同且符合冻结值时不告警；偏离时（含等于部署默认值）明确展示预期与报告值；覆盖多阶段与续做 | **CI 自动测试项** | `discuss/test_usage.py`、`discuss/test_worker.py`、`test/worker.test.js`：设置合成 `CLAUDE_HOST_MODEL=claude-opus-5-5`、v2 冻结宿主 `deepseek-v4.1-flash`；(a) 模拟多阶段与重排续做且 `init=deepseek-v4.1-flash`；(b) 模拟会话偏离 `init=claude-opus-5-5` 与 `init=claude-sonnet-5-5` | (a) 全阶段与续做 0 次不一致告警，摘要标明议题冻结来源；(b) 两种偏离均 100% 触发告警，明确展示预期值与报告值 |
| 2. 验证旧协议、未指定模型、会话未报告模型、已知 CLI 运行标记及显式路由映射；禁止前缀/子串模糊匹配；缺少报告标记无法核实且不从多模型用量推断；既有无效绑定或越权请求拒绝不变 | **CI 自动测试项** | `discuss/test_usage.py`、`discuss/test_compat_routes.py`、`discuss/test_worker.py`：(a) v1 协议固定/未固定 `CLAUDE_MODEL`；(b) `init` 缺失或空白但 `model_usage` 含多模型；(c) `route-deepseek-compat` 显式映射 `claude-opus-5-5 -> deepseek-v4-pro` 及 `[1m]` 标记；(d) 前缀/子串/邻近名（如 `deepseek-v4.1`、`deepseek-v4.1-flash-lite`、`claude-opus-5-5-20260101`）与通配路由；(e) 无效路由/版本漂移/代理模型越权回归 | (a) 按旧协议规则核对或标未固定；(b) 标记 `unverified` 并提示“无法核实”，不取 `model_usage` 顶替；(c) 精确命中 `requested_model`、`cli_model([1m])` 或显式 `upstreamModel` 不误报；(d) 全部模糊相近名均判定 `mismatch` 告警；(e) 既有 `RuntimeError` / HTTP 403 拒绝行为不变 |
| 3. 新归档 `requested_model` 体现本次有效请求，保留 `init_model` 与 `model_usage` 原值；运行中心跳与后台展示符合本次配置；切换议题、空闲及新旧混部不串题；历史记录仍可读 | **CI 自动测试项** | `discuss/test_usage.py`、`discuss/test_worker.py`、`test/worker.test.js`、`test/discussion-models.test.js`：(a) 校验 `host.json` 字段与原值保留及旧格式反序列化；(b) 校验运行中 `heartbeat` 携带冻结 `hostModel`、`hostEffort`、`actualHostModel`；(c) 连续运行议题 A → 空闲 → 解读任务 → 议题 B 核对心跳与后台 HTML；(d) 新执行器→旧字段契约、旧执行器→新站点心跳混部 | (a) `requested_model` 为本次有效请求，`init_model`/`model_usage` 原样保留，无新字段的历史 JSON 正常读取；(b) 运行中心跳与 `/admin/topics`、`/admin/settings` 展示一致；(c) 切题/空闲/混部均不把议题 A 的会话配对给空闲态或议题 B |
| 4. 新增回归测试，使用合成议题与模拟会话验证冻结与默认不同及真实偏离场景，核对运行中心跳、阶段信息和私有归档口径一致，无重复误报，不改生产路由 | **CI 自动测试项** | `test/worker.test.js` 端到端合成测试（真实站点 + 假 `claude` + 合成 v2 冻结配置与 `CLAUDE_HOST_MODEL` 差异）：串联检查 `worker_status` 心跳、`topic_events` 阶段内部动态与磁盘 `sota/usage/*/host.json` | 三处（运行中心跳、阶段动态、`host.json`）口径完全一致，符合冻结值时全流程无误报，偏离时精准告警，不触碰生产路由与真实凭据 |

### 5.2 CI 自动测试项

代码实施 PR 需通过以下全部自动化测试与自检（零外部凭据依赖，纯合成数据）：

- `npm test`（包含 `test/worker.test.js` 调用全部 Python `unittest` 套件：`discuss/test_worker.py`、`discuss/test_usage.py`、`discuss/test_compat_routes.py`、`discuss/test_discussion_compat.py` 等，以及 `test/discussion-models.test.js`、`test/topics.test.js`）
- `node scripts/check-pre-merge.mjs`（版本号同步、文档基线、CHANGELOG 及静态合规自检）

### 5.3 部署前人工核验项

**无**（本需求验收条件均可通过纯合成数据的自动化单测与端到端测试完整覆盖，与 Issue「维护者预核验」段标注的“无”保持一致；维护者可在 Issue「维护者预核验」段维持“无”）。

> 注：按 Issue「约束与风险」说明，因改动涉及执行器，代码 PR 需**人工合并**并在真实部署后验收关单；上线后可按需用一条合成议题观察一次线上运行中心跳、阶段内部动态与私有 `host.json` 归档是否一致（该项为上线后可选观察项，不作为部署前 `precheck` 阻断项）。

---

## 6. 风险与回滚

### 6.1 失败模式与缓解

| 风险点 | 潜在影响 | 缓解措施 |
| --- | --- | --- |
| 与其他修改 `discuss/worker.py` 的并发 PR 冲突 | 合入时代码冲突或语义覆盖（如 `run_claude` / `heartbeat` 邻近改动） | 本项独立于 #324、#325、#326；代码 PR 合并前先基于最新主干变基并复核 `discuss/worker.py` 差异与全量测试 |
| 新旧版本滚动升级窗口的混部错配 | 站点先升或执行器先升期间，后台短暂展示错配模型 | 站点兼容无增量字段的旧心跳并主动丢弃空闲/切题期旧 `actualHostModel`；执行器保留原 5 字段且及时清空旧会话值，双向均安全 |
| 后台视图文案调整影响既有视图测试或 CSP | 现有 HTML 断言失败或意外引入非转义输出 | 严格使用 `html` 模板转义、不新增脚本，最小化改动既有 DOM 结构并全量运行 `test/discussion-models.test.js` 与 `test/worker.test.js` |
| 阶段摘要格式变化导致既有测试或运维检索失效 | 依赖“阶段用量：”前缀或窗口文字的检查不匹配 | 保留既有阶段前缀、用时、成本、额度窗口与席位摘要格式，仅修正宿主模型与核对告警片段 |
| `worker_status` 体积超限 | 心跳状态触发 8,000 字节裁剪 | 新增字段全部为短枚举/定长字符串（总计 < 200 字节），保持既有裁剪顺序 |

### 6.2 回滚边界

- 本次无数据库 schema 变更、无历史数据改写、无新外部依赖。
- 若上线后出现异常，直接按现有发布流程回滚站点与执行器代码即可；新写入 `host.json` 中的增量诊断字段会被旧版读取方自然忽略，原有字段（`requested_model`、`init_model`、`model_usage` 等）保持原格式不变。

### 6.3 需人工确认的节点

- 代码 PR 涉及 `discuss/worker.py` 执行器，按仓库约束实行**人工代码评审与手动合并**。
- 部署后按常规重启执行器与站点服务，确认启动日志、运行中状态与私有归档口径正常后再关闭 Issue #328。

---

## 7. 实施顺序

本需求改动集中且规模小（预计代码与测试净增约 300–500 行），适合在 **1 个独立小 Code PR** 内按以下顺序小步提交、逐步验证：

1. **执行器统一解析与归档核对（`discuss/worker.py`）**：
   - 抽取 `resolve_host_spec` / `verify_host_model`（复用 `get_host_route` 与 `claude_route_runtime`），贯通 `run_claude`、`host_usage_record`、`record_stage_usage` 及启动日志；补充 `discuss/test_usage.py` 与 `discuss/test_compat_routes.py` 单测。
2. **执行器心跳运行时快照与生命周期隔离（`discuss/worker.py`）**：
   - 增加 `self.lock` 保护的 `host_runtime` 状态切换与清理（覆盖启动、绑配置、各阶段 `run_claude`、收 `init`、切题、解读任务、空闲 `finally`）；补充 `discuss/test_worker.py` 单元测试。
3. **站点心跳接收、混部防护与最小后台展示（`src/routes/topics.js`、`src/services/discussion-models.js`、`src/views/admin-topics.js`、`src/views/discussion-models.js`）**：
   - 白名单接收增量字段与混部防串题逻辑，微调 `workerPanel` 与 `discussionModelsBlock` 展示；补充 `test/discussion-models.test.js` 与 `test/worker.test.js` 端到端合成回归测试。
4. **版本、文档与自检同步**：
   - 同步 `discuss/worker.py` 的 `VERSION`（`1.18.0` → `1.18.1`）与站点 patch 版本（`v1.84.1` → `v1.84.2`：`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）；
   - 仅更新有内容变动的 `docs/discussion-worker.md` 与 `docs/discussion-model-settings.md`（同步文档头部版本基线与日期）；
   - 合并前检查 `discuss/worker.py` 是否存在并发改动，运行全量 `npm test` 与 `node scripts/check-pre-merge.mjs`。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下局部实现细节不影响架构边界与对外契约，留待代码实现与单测阶段结合上下文直接敲定：

- **内部辅助函数命名与载体**：`host_spec` 使用轻量 `dict`、`NamedTuple` 还是 `dataclass`，以及 `resolve_host_spec` / `verify_host_model` 定义为模块级纯函数还是 `Worker` 私有方法（优先纯函数以利单元测试）。
- **阶段摘要与告警具体中文措辞**：在满足“区分预期来源、会话报告、用量明细、无法核实及不破坏既有前缀/额度窗口格式”的前提下，敲定最紧凑易读的标点与文案。
- **后台面板排版细节**：`workerPanel` 与 `discussionModelsBlock` 中新增只读提示行的具体 CSS class 复用与空值占位符（`—` vs `固定 / 无参数`）。
- **旧版心跳跨题识别的边界缓存**：在 `POST /internal/worker/heartbeat` 读取前一条 `worker_status` 判定旧版执行器切题时，具体比较 `activity.topic` 与 `at` 过期阈值的内部写法。

### 需维护者确认的假设与决策点

1. **已知 CLI 运行标记 `[1m]` 的放行边界**：方案默认将 `[1m]` 作为唯一登记的已知 CLI 运行标记——当 `claude_route_runtime` 主动为 DeepSeek 官方路由附加 `[1m]`、或配置模型自身携带 `[1m]`、或 CLI 对完全匹配的预期模型上报精确 `[1m]` 后缀时均视为一致（严禁任何其他后缀或前缀/子串匹配）。若维护者希望更严格地**仅在 `claude_route_runtime` 主动附加 `[1m]` 或配置显式含 `[1m]` 时**才放行（即非 1M 路由上报 `[1m]` 也告警），可在代码阶段收紧单行判定条件。
2. **`host.json` 增量诊断字段命名**：方案在保留全部既有字段前提下新增 `requested_model_source`、`requested_effort`、`deployment_default_model`、`cli_model`、`expected_models`、`model_verification` 六个只读诊断字段以支撑运维排障；如维护者偏好更精简的 `host.json` 字段集，可在代码评审时裁剪非必需诊断键，不影响核心验收口径。
