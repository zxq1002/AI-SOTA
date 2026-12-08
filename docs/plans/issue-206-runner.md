# Issue #206 方案设计：后台审批 Runner 选择展示额度与执行器面板手工刷新额度

> 版本 v1.58.4 · 更新日期 2026-12-08 · 状态：待实施 · 方案修订日期 2026-12-09
> 关联 Issue：Relates to #206（前置已完成：#204、#205）

---

## 1. 问题与目标

### 1.1 现状与痛点
1. **后台审批/重排 Runner 下拉缺少额度感知与按需核验**：在后台议题详情页 `/admin/topics/:id` 审批或重新排队科技资讯翻译解读任务时，`runnerSelect` 下拉仅列出 Runner 名称与模型 ID（如 `Claude · claude-sonnet-5-5`），管理员在选择前无法直接看到各家当前额度状态；切换选中某个可用 Runner 后，也无法按需触发一次即时定向预检来核实该 Runner 的最新可用性与明细。同时，不同模型或兼容路由绑定之间共用同名共享快照，直接按 Runner 名称展示可能把其他绑定的检查结果误当成当前选项的额度。
2. **「讨论执行器」面板缺少手工刷新入口**：`/admin/topics` 与 `/admin/reports/:id/review` 页面的 `workerPanel` 仅被动展示任务执行阶段自动回写的 `worker.preflight` 快照。当执行器处于空闲状态，或上一轮因额度耗尽/环境问题暂停（`state='waiting'`）后管理员希望手工复核是否恢复时，后台缺少手工触发额度刷新的入口，排查与确认不够及时。

### 1.2 目标与可量化成功标准
1. **审批/重排页 Runner 选择展示与定向查询**：
   - `runnerSelect` 启用选项中展示与当前选项无密钥 `bindingKey` 匹配的缓存额度标签（如 `✅ 可用` / `⚠️ 有风险` / `⛔ 不可用` / `未检查`）；若共享快照中仅有未匹配当前 `bindingKey` 的记录（例如 Council 共享快照或换绑前旧结果），明确标注为「通用快照」而不冒充精确绑定结果；
   - 管理员在下拉框选中一个可用 Runner 后，页面在无内联脚本与无页面跳转的前提下自动触发一次单 Runner 定向预检（维护/验收模式下降级为只读查询），并在下拉下方原位展示该 Runner 的最新检查时间、绑定核验归属、状态标签与明细，同步更新页内缓存快照。
2. **「讨论执行器」面板手工刷新额度**：
   - `workerPanel` 在「最近一次额度检查」区域提供「手工刷新额度」操作（支持按讨论阶段范围刷新：默认 `研讨全席`，可选 `执笔与修订`、`定稿与终审`）；
   - 空闲或 `waiting` 时可领取手工刷新，普通议题和自动复查优先。领取与首次租约确认使用有界站内请求。首次确认后才启动就绪检查和单次预检。120 秒是从发起领取起算的准备和探测预算，服从实际剩余租期与自动复查期限。到期取消探测，结果只在有效租约内提交。隔离未确认时停止模型调度。页面分阶段按服务端到期时间轮询（总上限 210 秒），无 JS 时以 303 和提示确认受理。
3. **安全、门禁与兼容性不变量**：
   - 全链路受后台会话鉴权、Origin/CSRF 校验、`Content-Type` 白名单（拦截 `multipart/*`）、维护/封闭验收门禁、`/internal/worker/*` Bearer 令牌及维护代际租约保护，不绕过任何既有闸门；
   - 不新增 SQLite 表迁移，不修改 `scripts/quota-preflight.sh` 阈值与契约，不改变现有自动预检触发点与 660 秒自动预算。
4. **回归与新增测试全绿**：
   - 翻译解读与讨论两条既有自动预检路径回归测试全部通过；
   - 新增服务状态机、路由安全/门禁、视图与前端交互、执行器单次预检与 `waiting` 态端到端回归测试全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围
- **后台视图与渐进增强脚本/样式**：
  - `src/views/admin-topics.js`：扩展 `runnerSelect`、`workerPanel` 与页面传参（`topicsAdminPage`、`topicAdminPage`、`reportReviewPage`），复用现有 `preflightBlock` 渲染并标明绑定核验范围。
  - `public/js/admin.js`、`public/css/admin.css`：在严格 CSP 约束下实现下拉变更触发定向预检、面板表单异步刷新、阶段相容轮询收口（硬总上限 210 秒）、超时恢复提示与响应式布局。
- **站点后端服务与路由**：
  - `src/services/discussion-models.js`：随 `resolveInterpretationRunners` 产出确定性、无密钥的 `bindingKey` 与可读摘要 `bindingSummary`。
  - `src/services/worker-preflight.js`（拟新增）：基于 `meta` 键值的轻量刷新请求状态机（入队/按冻结目标合并、有界终态历史 `history`、租约签发/复核、代际失效清理、核心结果校验与压缩、防旧心跳覆盖）。
  - `src/routes/topics.js`、`src/app.js`：新增后台只读查询与触发端点（含 `Content-Type` 白名单），新增执行器领取、租约复核与结果原子回写内部端点，并在心跳写入中升级为按 `seq` 与 `checkedAt` 保核心合并。
- **讨论执行器**：
  - `discuss/worker.py`：心跳能力通告（`preflightProtocol: 1`）、空闲与 `waiting` 等待循环中的轻量轮询、普通议题优先调度、启动前与执行中租约复核/取消、复用现有定向/阶段预检核心执行单次无重试检查、探测预算和租约内提交及「先结果提交、后更新本地快照」回写顺序。
- **测试与实施期文档/版本同步（仅列入实施计划，本方案 PR 不改代码与版本文件）**：
  - `test/worker-preflight.test.js`（拟新增）、`test/topics.test.js`、`test/views.test.js`、`test/worker.test.js`、`test/interpretation.test.js`、`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`。

### 2.2 明确非目标（红线）
- **不重写或修改 `scripts/quota-preflight.sh`**：不调整额度判定阈值、文本/JSON 输出契约及 `discuss/discussion-group.lock` 锁定提交。
- **不新增独立进程或监听端口**：不引入额外 daemon、消息队列或 WebSocket/SSE 服务，延续执行器向站点 `127.0.0.1:3080/internal/worker/*` 单向短轮询拉取模型。
- **不改变现有自动预检触发节奏与预算**：议题讨论各阶段开始前、翻译解读领取执行前以及 `PREFLIGHT_RECHECK_MIN` 周期复查逻辑保持原样；自动预检维持 `PREFLIGHT_TIMEOUT_SEC = 660` 秒，`PREFLIGHT_SCOPED` 默认语义不变。
- **不新增数据库表迁移，不引入新依赖**：复用 `meta` 键值存储与既有 `node:sqlite`、Python 3 标准库。
- **不在模型阶段真正执行期间并发运行手工预检**：执行器正在运行阶段模型或解读任务（`running` / `checking` / `starting` / `blocked`）时拒绝触发或领取手工预检，确保 cgroup 隔离与在途任务不受干扰；仅在空闲（`idle`）或已回收子进程的额度/环境等待暂停态（`waiting`）下允许单次手工预检。
- **威胁模型上限**：个人单机自托管；仅保留管理员会话、CSRF/Origin、`Content-Type` 约束、维护门禁与单机限流防护，不扩展多租户权限体系。

---

## 3. 现状与约束

### 3.1 现有模块与数据流
1. **心跳与 `preflightBlock` 快照流**：
   - `discuss/worker.py` 的 `Worker.heartbeat_loop` 按 `HEARTBEAT_SEC`（默认 60 秒）向 `POST /internal/worker/heartbeat` 上报 `worker_status`，站点将其存入 `meta['worker_status']`（受 8000 字节上限裁剪保护：现有实现会在超限时整块将 `preflight` 与 `agents` 置为 `null`）。
   - `merge_preflight_snapshot`（`discuss/worker.py`）在 Council 阶段与单 Runner 解读预检两条路径间按提供方合并快照，为每个条目记录独立的 `checkedAt` 与最多 8 行明细；`src/views/admin-topics.js` 的 `preflightBlock(pf)` 按固定顺序 `PREFLIGHT_RUNNERS = ['Claude', 'Codex', 'Antigravity', 'OpenCode']` 渲染各家状态、`checkedAt` 与明细。
2. **单 Runner 与阶段范围预检基础**：
   - 站点 `resolveInterpretationRunners({ discussionModels, worker })`（`src/services/discussion-models.js`）解析 `claude` / `codex` / `agy` / `opencode` 四家 Runner 的启用状态、CLI 版本门禁、模型目录新鲜度、兼容路由与绑定快照。
   - 执行器 `run_interpretation_preflight` 已实现针对单一 Runner（含兼容路由无密钥余额消毒快照与 `_balance_fingerprint` 正向核验）的 `--providers <runner>` 定向预检；`preflight_scope` 与 `run_preflight` 已支持按阶段范围传参 `--providers`。
3. **既有维护门禁与后台刷新范式差异**：
   - `discussionModels.refresh`（`src/services/discussion-models.js`）与 `POST /admin/settings/discussion-models/refresh` 在 `maintenance` 下仍会写入长期 `state.refresh` 待办、仅在执行器 `claim()` 与 `finish()` 阶段阻断；
   - `topics.isMaintenanceBlocked`（`src/services/topics.js`）则在 `maintenance` 与 `validation` 模式下对后台写操作（审批、重排、再审议）直接返回 `503` 拒绝写入；
   - `src/lib/discussion-maintenance.js` 的 `readDiscussionMaintenanceGate` 在元数据损坏或格式异常时 Fail-Closed 回落为 `maintenance` 模式并递增 `maintenanceGeneration`。
4. **安全与 CSP 边界**：
   - `src/app.js` 对 `/admin/*` 强制 `ADMIN_ALLOWED_IPS`（可选）、会话鉴权、`Cache-Control: no-store` 与禁止内联脚本的 CSP（`script-src 'self'`）；对 `POST /admin/*` 强制校验 `sameOrigin(req)` 与会话绑定 CSRF 令牌（`req.body._csrf` 或 `req.headers['x-csrf-token']`）。

### 3.2 实施前已核实的关键约束（Pitfalls）
1. **UID 隔离目录权限约束**：生产部署中调度器 `aidg-worker`（家目录 `0700`）与模型用户 `aidg`（`AGENT_USER`）使用不同 UID，`MODEL_CONFIG_DIR`（`0750`）与 `STATE_DIR`（`0700`）均对 `aidg` 不可写，而 `DISCUSS_DIR`（即 `HOME`，权限 `2770` setgid `aidg`）为双方共享且受 `HOME_FD` + `O_NOFOLLOW` + `st_nlink == 1` 防护。因此无议题 `wd` 的手工预检必须使用 `HOME/.sota-preflight/<run_id>` 隔离工作子目录，严禁写入 `debates/`（否则污染 `next_debate_no`）或 `/tmp`（避免不可信目录竞争）。
2. **`src/app.js` 对 `multipart` 请求跳过全局 CSRF 令牌校验**：`src/app.js:781` 在 `req.isMultipart()` 为真时跳过后台全局 `preHandler` 的 CSRF 令牌校验，要求具体路由自行处理。由于刷新端点对 `mode` 与 `stage` 设有默认值，若未校验 `Content-Type`，攻击者可借 `multipart/form-data` 简单表单在仅带默认参数时绕过 CSRF 令牌检查。因此 `POST /admin/worker/preflight/refresh` 必须在限流、门禁与入队前显式拒绝 `req.isMultipart()` 及非 `application/json` / `application/x-www-form-urlencoded` 内容类型（返回 `415`）。
3. **全局错误处理器的 303 重定向行为**：`src/app.js` 的 `setErrorHandler` 会将 `POST /admin/*` 抛出的 `< 500` `UserError` 统一转为 303 重定向至 `referer`。面向浏览器 `fetch` 的 `POST /admin/worker/preflight/refresh` 在协商为 JSON 响应时，必须在路由内部捕获可预期错误并返回对应 HTTP 状态码（`400` / `409` / `415` / `429` / `503`）与 JSON 体，避免 `fetch` 跟随 303 拿到 HTML 页面。
4. **周期心跳覆盖与维护代际竞态风险**：
   - `POST /internal/worker/heartbeat` 每次整块覆写 `meta['worker_status']` 且默认将超过 8000 字节时的 `preflight` 整体置 `null`；同时普通心跳不会中止无 `self.topic` 的手工预检。
   - 因此手工预检**禁止**在结果事务提交前改写 `self.preflight` 或通过心跳发布候选结果；必须以 `POST /internal/worker/preflight/result` 的 `db.tx` 事务作为唯一提交入口，先核验维护代际与租约再原子落库，并对 `heartbeat` 增加 `preflightSeq` / `checkedAt` 新鲜度保护与核心字段保底压缩。
5. **`waiting` 暂停态的进程与状态特征**：`Worker.run_stage` 与 `run_interpretation_preflight` 在额度耗尽进入 `sleep_until` 时，`self.topic` 非空且数据库议题仍为 `discussing`，但模型子进程已结束回收、`busy.json` 已清除、心跳 `state === 'waiting'`。`run_interpretation_topic` 执行期额度等待（`worker.py:7724`）需同步设置 `self.state = "waiting"` 以保持状态一致，使手工刷新在 `waiting` 暂停期间仍可安全复核额度恢复。

---

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径 | 状态 | 关键函数 / 路由 / 模块 | 对应测试文件 |
|---|---|---|---|
| `src/services/discussion-models.js` | 已有 | `resolveInterpretationRunners`（补充无密钥 `bindingKey`、`bindingSummary`） | `test/worker-preflight.test.js`、`test/views.test.js` |
| `src/services/worker-preflight.js` | 拟新增 | `createWorkerPreflight`、`PREFLIGHT_STAGES`、`compactWorkerPreflight`、`mergeWorkerPreflight`、`requestRefresh`、`getState`、`claim`、`checkLease`、`finish` | `test/worker-preflight.test.js`（拟新增） |
| `src/app.js` | 已有 | `buildApp`（装配 `workerPreflight` 服务并注入 `createTopicRoutes`） | `test/worker-preflight.test.js`、`test/topics.test.js` |
| `src/routes/topics.js` | 已有 | `registerAdmin`（`GET /admin/worker/preflight`、`POST /admin/worker/preflight/refresh`）、`registerWorker`（`POST /internal/worker/heartbeat` 保核心合并、新增 `POST /internal/worker/preflight/claim`、`POST /internal/worker/preflight/lease`、`POST /internal/worker/preflight/result`） | `test/worker-preflight.test.js`、`test/topics.test.js` |
| `src/views/admin-topics.js` | 已有 | `RUNNER_PREFLIGHT_NAME`（拟导出）、`preflightBlock`、`workerPanel`、`runnerSelect`、`topicsAdminPage`、`topicAdminPage`、`reportReviewPage` | `test/views.test.js` |
| `public/js/admin.js` | 已有 | Runner 下拉变更触发查询与绑定核对、执行器面板手工刷新表单异步增强、阶段相容轮询收口（上限 210 秒）与恢复 | `test/views.test.js` |
| `public/css/admin.css` | 已有 | `.worker-preflight-form`、`.worker-preflight-status`、`.runner-quota-result` 样式 | `test/views.test.js` |
| `discuss/worker.py` | 已有 | `VERSION`、`Worker.heartbeat`、`Worker.sleep_until`、`Worker.main`、`Worker.run_preflight`、`Worker.run_interpretation_preflight`、`merge_preflight_snapshot`；拟新增 `Worker.process_preflight_job`、`Worker.run_manual_runner_preflight`、`Worker.run_manual_discussion_preflight`、`Worker._check_manual_preflight_lease` | `discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js`、`test/interpretation.test.js` |
| `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` | 实施期同步 | 版本升位与手册同步（非本方案 PR 改动） | `scripts/check-pre-merge.mjs` |

### 4.2 数据流与状态持久化契约

```mermaid
sequenceDiagram
  participant Admin as 后台页面 (admin.js / 表单)
  participant Site as 站点服务 (topics.js / worker-preflight.js)
  participant Worker as 执行器 (discuss/worker.py)
  participant Script as quota-preflight.sh (aidg)

  Admin->>Site: POST /admin/worker/preflight/refresh (CSRF + Content-Type + mode/runner|stage)
  Site-->>Admin: 202 { requestId, status: "pending" } (或 303 重定向)
  loop idle/waiting 3s 轻量轮询 (普通议题优先)
    Worker->>Site: POST /internal/worker/preflight/claim (Bearer + bootId + workerState)
    Site-->>Worker: 200 { job: { id, token, generation, mode, targetProviders, bindingKey, discussionConfigKey, leaseUntil, ... } }
  end
  Worker->>Site: POST /internal/worker/preflight/lease (准备前复核租约、维护代际与目标身份)
  Site-->>Worker: 200 { active: true }
  par 在剩余探测预算内执行就绪检查、准备和单次预检
    Worker->>Script: HOME/.sota-preflight/<run_id> (单次无重试)
  and 周期巡检租约 (失联超限 Fail-Closed 回收)
    Worker->>Site: POST /internal/worker/preflight/lease
  end
  Script-->>Worker: QUOTA_RESULT_FILE + 退出码 (0/1/2/5)
  Worker->>Site: POST /internal/worker/preflight/result (有效租约内提交本轮条目与冻结目标标识)
  Site-->>Worker: 200 { ok: true, preflight, preflightSeq } (仅此时更新 Worker 本地 self.preflight/seq)
  Admin->>Site: GET /admin/worker/preflight?requestId=...
  Site-->>Admin: 200 { preflight, requestFound: true, request: { status: "completed", result, supersededInLatest } }
```

#### 状态存储契约（无迁移，复用 `meta` 表）
1. **`meta['worker_preflight_refresh']`**（JSON 对象，缺失按空状态处理）：
   - `preflightSeq`（单调递增整数）：每次通过 `/internal/worker/preflight/result` 成功提交新快照时加 1，用于心跳合并时在同刻/缺失时间戳下拦截晚到的旧手工版本。
   - `active`（最多 1 条正在被执行器处理的任务）：`{ id, mode, runner, stage, bindingKey, bindingSummary, discussionConfigKey, targetProviders, workerState, requestedBy, requestedAt, startedAt, status: 'running', lease: { token, generation, maintenanceGeneration, until, workerBootId } }`。
   - `pending`（最多 1 条待领取任务槽）：`{ id, mode, runner, stage, bindingKey, bindingSummary, discussionConfigKey, targetProviders, maintenanceGeneration, requestedBy, requestedAt, expiresAt, status: 'pending' }`。当管理员在待领取期间切换下拉或再次发起不同目标时，新请求直接替换旧 `pending`，并将旧任务独立记入 `history`（`status: 'superseded'`）；按 `(mode=runner, runner, bindingKey)` 或 `(mode=discussion, stage, discussionConfigKey)` 幂等合并，仅复用身份仍生效的请求。
   - `history`（按 `finishedAt` 倒序的有界终态记录数组，最多保留 **32 条**、保留窗口 **30 分钟**，覆盖前端 210 秒轮询窗口）：每条 `{ id, mode, runner, stage, bindingKey, bindingSummary, discussionConfigKey, targetProviders, status: 'completed'|'failed'|'expired'|'superseded', requestedAt, finishedAt, error, result }`。当 `status === 'completed'` 时，同步保存该次请求自身的**有界目标摘要 `result`**（仅含本轮 `targetProviders` 条目、检查时间、`preflightSeq`、状态与受控明细，单条上限 `<= 1500` 字节），确保页面按 `requestId` 查询时不受后续自动检查或并发刷新覆盖影响。每次状态进入终态均追加进 `history` 并按条数与保留时间裁剪，互不覆盖。
   - **TTL、代际与孤儿清理（相容时间契约）**：`pending.expiresAt` 设为 `requestedAt + 60s`，读取或领取时自动将超时 `pending` 转为 `expired` 落入 `history`；`active.lease.until` 设为 `startedAt + 135s`（站点接受结果的最迟时刻，执行器按实际剩余租期为取消、回收和回报预留余量）；若执行器崩溃重启并携带新的 `workerBootId` 调用 `claim`，或门禁 `maintenanceGeneration` 发生变化，站点自动将过期的 `pending`/`active` 标记为 `failed` 落入 `history` 并释放槽位。
2. **无密钥绑定标识 `bindingKey` 契约**：
   - 在 `resolveInterpretationRunners` 中为每个启用的 Runner 绑定生成确定性、无密钥的 `bindingKey`：对完整无密钥冻结绑定与路由身份计算 SHA-256 前 16 位十六进制，涵盖：
     - 顶层绑定字段：`{ runnerType, modelId, upstreamProviderId, routeId, routeRevision, originVendor, modelFamily, bindingCredentialRef }`（其中 `bindingCredentialRef` 为绑定自身无密钥引用）；
     - 兼容路由字段（当 `binding.route` 非空时，严格对齐 `publicRoute`、`checkModelConfigV2` 与 `_interpretation_compat_route` 核验维度）：`{ routeId, routeVersion: String(route.version || '1'), endpoint, credentialRef: route.credentialRef || 'cred-' + route.id, originVendor, modelFamily, originAssurance, matchedModelMapping, modelsCanonical: canonicalizeRouteModels(route.models) }`（`matchedModelMapping` 为当前 `modelId` 命中的 `models[modelId]` 或 `models['*']` 之 `{ mapKey, upstreamModel, originVendor, modelFamily }`）；
     - **严禁包含任何 `secret`、`apiKey` 或凭据文件内容**。
   - 同步生成可读 `bindingSummary`（兼容路由同时展示无密钥 `routeId` 与 `credentialRef`，如 `claude · claude-sonnet-5-5 · 路由 route-deepseek-compat (cred-deepseek-alt)`），便于管理员辨别同路由不同账户。
   - 定向 `runner` 预检提交的 `providers[name]` 附带 `{ bindingKey, bindingSummary, scopeKind: 'runner' }`；讨论阶段预检与自动 Council 预检为 `{ bindingKey: null, scopeKind: 'discussion' }`，手工讨论结果另保留 `discussionConfigKey`。
3. **讨论刷新配置身份 `discussionConfigKey`**：
   - 入队在同一事务中读取生效配置，解析阶段提供方与配置身份。复用 `computeConfigDigest(config)` 的规范化计算，覆盖生效席位、Runner/模型、兼容路由、无密钥账户引用及实际映射。摘要使用该次实际下发的生效配置，以经当前权威登记核验的公开路由记录计算，包含路由 ID、版本、端点、账户引用及上游映射。签名输入、持久化记录及回执均不得包含密钥或凭据文件内容。
   - 去重、领取、租约复核与结果事务均核对同一配置身份。领取从核验通过的同一份配置生成下发快照。待领或运行期间配置变化时，旧请求记为 `failed`，原因记为 `config_changed`，释放槽位，不更新额度快照。即使提供方集合相同，新配置也产生新请求 ID。已完成记录保留原配置归属，后续换配置时标为历史结果。
4. **`meta['worker_status']` 扩展与总预算保核心压缩（向后兼容）**：
   - 心跳载荷新增可选字段 `preflightProtocol`（新版执行器上报 `1`，旧版执行器缺省视为 `0`）与可选整数 `preflightSeq`（新版执行器上报已从 `/result` 确认的最新序号，旧版或刚重启的执行器缺省视为 `0`）。
   - `compactWorkerPreflight(preflight, { targetProviders, maxBytes })`：在 `worker_status` 8000 字节上限内，为 `preflight` 预留受控字节预算（如 `<= 4800` 字节）。超预算时按顺序压缩：先裁剪非 `targetProviders` 条目的额外明细行（保留 1 行）与单行长度（120 字符），再裁剪 `targetProviders` 的额外明细行（保留第 1 条关键非空非占位明细与完整 `checkedAt`/`level`/`label`/`bindingKey`），最后才在极端情况下裁剪其他诊断字段（`agents`/`activity.tools`），**确保已提交的目标结果绝不被整块清空为 `null`**。

### 4.3 站点服务与路由契约

#### 1. 后台只读查询：`GET /admin/worker/preflight`
- **权限与缓存**：位于 `registerAdmin` 鉴权作用域内（需有效管理员会话），全局 `onSend` 自动附加 `Cache-Control: no-store`。**在 `maintenance` 与 `validation` 维护模式下仍允许管理员只读查询**。
- **查询参数**：可选 `requestId`（合法短标识，非字符串或过长按无效处理）。
- **响应体（200 JSON）**：
  - `ok: true`
  - `maintenanceMode`: `'normal' | 'maintenance' | 'validation'`
  - `workerOnline`: 布尔值（心跳 5 分钟内有效）
  - `workerCapable`: 布尔值（在线且 `preflightProtocol >= 1`）
  - `workerBusy`: 布尔值（在线心跳 `state` 为 `running` / `checking` / `starting` / `blocked`，或数据库存在 `status = 'discussing'` 议题且心跳缺失或心跳 `state !== 'waiting'`；**`state === 'idle'` 或 `state === 'waiting'` 且心跳在线时为 `false`**）
  - `workerState`: 字符串（心跳上报状态）
  - `preflight`: 最新 `worker_status.preflight` 快照（附带服务端按 `Asia/Shanghai` 预格式化的 `atText` 与各 provider 的 `checkedAtText`、`bindingKey`、`bindingSummary`、`scopeKind`）
  - `requestFound`: 布尔值（仅当传入 `requestId` 时表示是否命中 `active` / `pending` / `history`；未命中时**禁止**回退返回其他任务）
  - `request`: 传入 `requestId` 且命中时返回其脱敏摘要（不含 `lease.token`，含 `expiresAt` 或 `leaseUntil`）；当命中已完成（`completed`）记录时，同时返回其有界目标摘要 `result`（经 `Asia/Shanghai` 预格式化）与布尔标记 `supersededInLatest`（若全局 `worker_status.preflight` 中任一目标提供方已有更晚的 `checkedAt` 或不同的 `bindingKey`，或讨论结果的 `discussionConfigKey` 与当前生效配置不同，则为 `true`）。传入 `requestId` 未命中时返回 `{ id: requestId, status: 'unknown', error: '未找到该刷新请求（可能已过期清理或不存在）' }`；未传 `requestId` 时返回 `active || pending || history[0] || null`。

#### 2. 后台触发刷新：`POST /admin/worker/preflight/refresh`
- **权限与内容类型前置校验**：
  - 复用 `registerAdmin` 的会话检查、`sameOrigin(req)` 校验与 CSRF 校验；
  - **显式 `Content-Type` 白名单（先于限流、门禁、入队与审计）**：必须满足 `!req.isMultipart()` 且解析后的 `Content-Type` 为 `application/json` 或 `application/x-www-form-urlencoded`（忽略 `; charset=...` 参数）；对 `multipart/form-data` 或其他任意内容类型一律返回 `415`（不入队、不修改 `meta`、不写 `worker.preflight.refresh` 审计日志）；
  - 挂接轻量速率限制（`createThrottle`，超限返回 `429`）。
- **门禁与前置检查**：
  - **维护门禁（显式只读降级）**：调用 `topics.getMaintenanceGate()`，当 `gate.mode !== 'normal'` 时一律拒绝并返回 `503`（不写入 `meta`，不向执行器下发任务；前端与调用方降级为 `GET /admin/worker/preflight` 只读展示缓存）。注：此处遵循 `topics.isMaintenanceBlocked` 的直接拦截语义，与 `discussion-models.js` 在 `maintenance` 下允许入队长期 `state.refresh` 的语义不同，避免在维护期间写入一个会在代际切换后失效的 60 秒短寿命待办。
  - **执行器状态门禁**：若执行器未收到心跳、已离线、未声明 `preflightProtocol >= 1`（提示执行器需升级）、或 `workerBusy` 为真（正忙于运行议题模型而非 `waiting` 等待态），拒绝新增任务并返回 `409`，JSON 响应同时附带最新 `preflight` 快照。
  - **入参白名单校验**：
    - `mode` 仅接受 `'runner'` 或 `'discussion'`（默认 `'discussion'`）；
    - `mode === 'runner'`：`runner` 必须在 `RUNNER_TYPES` 内，且实时通过 `resolveInterpretationRunners({ discussionModels, worker })` 核验为 `enabled === true`，取其冻结 `binding`、`bindingKey`、`bindingSummary` 与 `targetProviders`；若前端传了可选 `bindingKey` 且与实时选项不一致则返回 `409`（提示刷新页面获取最新 Runner 绑定）；
    - `mode === 'discussion'`：`stage` 仅接受 `'council'`、`'write'`、`'final'`（缺省为 `'council'`），并在入队事务中从同一份 `discussionModels.active()` 解析对应阶段的 `targetProviders` 和 `discussionConfigKey`（无法识别阶段或模型配置异常返回 `400`/`409`）；
    - 非法类型或越界参数返回 `400`。
- **响应协商与审计**：
  - 成功入队或按冻结目标幂等合并后写入审计日志 `store.audit(actor, 'worker.preflight.refresh', target, { mode, runner, stage, bindingKey, discussionConfigKey, requestId })`；
  - 若请求头 `Accept` 显式偏好 `application/json`：直接返回 JSON（`202` `{ ok: true, request, preflight }`，或上述 `400/409/415/429/503` `{ ok: false, error, preflight }`），不在路由层向外抛 `UserError` 以免被 `setErrorHandler` 转为 303；
  - 若为普通浏览器表单提交（无 JS 降级路径）：设置 flash 提示并 `303` 重定向回校验白名单后的站内后台路径（`returnTo`，仅允许 `/admin/...` 路径前缀，默认 `/admin/topics`）。

#### 3. 执行器领取任务：`POST /internal/worker/preflight/claim`
- 沿用 `/internal/worker/*` 的 `config.workerToken` Bearer 恒定时间认证与 `workerAuthLimiter`。
- 入参：`{ protocol: 1, bootId, workerState, skipTopicPriority }`（`workerState` 仅接受 `'idle'` 或 `'waiting'`）。`protocol` 非整数 `< 1` 返回 `409`；在 `db.tx` 事务内执行：
  1. 清理过期 `pending`、过期 `active`，以及 `workerBootId` 变更或 `maintenanceGeneration !== gate.maintenanceGeneration` 的残留任务（一律记为 `expired` 或 `failed` 写入 `history`）；
  2. 若 `gate.mode !== 'normal'`，直接返回 `{ job: null }`；
  3. 忙闲与普通任务优先检查：
     - 若 `workerState !== 'waiting'` 且存在 `status = 'discussing'` 议题，直接返回 `{ job: null }`；
     - 若 `workerState === 'idle'`、未传 `skipTopicPriority` 且存在 `status = 'queued'` 的待执行议题，返回 `{ job: null, queuedTopicHint: true }`，提示执行器优先尝试领取普通议题，不让手工探测推迟普通任务；
  4. 若仍有有效未过期 `active`，或无 `pending`，返回 `{ job: null }`；
  5. 按模式复核目标。Runner 模式核验仍启用且 `bindingKey` 匹配。讨论模式从同一份当前生效配置核对 `discussionConfigKey` 与阶段提供方集合，匹配后从此份配置生成下发快照。目标已变更的请求写入 `history` 为 `failed` 并返回 `{ job: null }`。
  6. 原子将 `pending` 提升为 `active`，绑定当前维护代际并发放租约，下发 `{ id, token, generation, leaseUntil, leaseRemainingSec, mode, targetProviders, bindingKey, bindingSummary, discussionConfigKey, runner/stage/modelConfig }`。`leaseRemainingSec` 是站点生成响应时的实际剩余租期。

#### 4. 执行器租约复核：`POST /internal/worker/preflight/lease`
- 沿用 Bearer 令牌认证并在事务内核验，不续租。允许清理已过期或因配置变化失效的任务。
- 入参：`{ id, token, generation }`。
- 核对正常门禁、`active`、请求 ID、租约令牌（恒定时间比较）、租约代际、维护代际及实际到期时刻。讨论模式还须核对当前配置身份与 `active.discussionConfigKey`。全部有效时返回 `{ active: true, leaseRemainingSec }`，否则返回 `{ active: false, reason }`。

#### 5. 执行器上报结果（唯一快照提交入口）：`POST /internal/worker/preflight/result`
- 沿用 Bearer 令牌认证；在 `db.tx` 事务内原子执行：
  1. 校验 `gate.mode === 'normal'`（否则返回 `503`，不改状态）；
  2. 校验 `active` 存在、`active.id === body.id`、恒定时间比对 `active.lease.token === body.token`、`body.generation === active.lease.generation`、`active.lease.maintenanceGeneration === gate.maintenanceGeneration` 且租约未过期（任一不符返回 `409`）。讨论模式在同一事务内校验当前配置身份及提交携带的 `discussionConfigKey` 均等于 `active.discussionConfigKey`。发现生效配置变化时记录 `config_changed` 并拒绝写入额度快照；
  3. 仅允许 `status` 为 `'completed'` 或 `'failed'`；`'failed'` 时只接收经安全映射后的无密钥错误类别（截断且不含上游响应正文）；
  4. 当 `status === 'completed'` 时执行**本轮目标条目增量提交与严格结构校验**（不接收整包旧缓存回传，由服务端完成合并）：
     - `body.providers` 必须为有效对象且**仅包含本轮目标条目**——`Object.keys(body.providers)` 与 `active.targetProviders` 精确相等（无缺项、无多余旧条目）；
     - 每个目标条目均必须具备合法 `level`（`0|1|2`）、非空 `label`、合法 ISO `checkedAt` 且 **`Date.parse(checkedAt) >= Date.parse(active.startedAt) - 5000`**（证明来自本轮探测而非既有旧缓存），以及**至少 1 条非空且非占位（「未检查」/「跳过检查」）的有效明细**；
     - `runner` 模式下目标条目必须携带 `bindingKey === active.bindingKey`、`bindingSummary`、`scopeKind: 'runner'`；`discussion` 模式下目标条目携带 `bindingKey: null`、`scopeKind: 'discussion'`；
     - 若任一校验不通过，直接返回 `400`（不将任务标为 `completed`，不修改 `worker_status`）；
  5. 通过校验后，在同一个 `db.tx` 事务内：将任务移出 `active` 并写入 `history`（`completed` 时同时冻结保存本轮目标条目的有界摘要 `result`，单条 `<= 1500` 字节）；若是 `'completed'`，递增 `preflightSeq`，由**服务端**将本轮目标条目合并入 `meta['worker_status'].preflight`，经 `compactWorkerPreflight` 压缩落库，并返回 `{ ok: true, preflight, preflightSeq }` 供执行器同步更新本地内存态。

#### 6. 心跳防旧覆盖合并：`POST /internal/worker/heartbeat`
- 在 `db.tx` 事务中读取现有 `meta['worker_status']` 与 `meta['worker_preflight_refresh'].preflightSeq`：
  - 若心跳上报的 `preflight` 缺失或空（如执行器刚重启、或尚未接收到新快照），保留现有 `worker_status.preflight`（不让空快照抹掉已提交结果）；
  - 若双方均存在 `preflight`，执行 `mergeWorkerPreflight(stored, incoming, { incomingSeq, currentSeq })`，明确 **`checkedAt` 为主、`preflightSeq` 为退让守卫**：
    1. 对各自缺失的 provider 原样保留另一方条目；
    2. 对双方均存在的 provider `P`，比较各自合法 ISO `checkedAt`（缺省回落顶层 `at`）：
       - `incoming.checkedAt > stored.checkedAt`：采用 `incoming[P]`（**明确允许同一 `preflightSeq` 下或滚动升级/重启后无序号（`incomingSeq === 0`）的更晚自动预检更新同一 provider**，确保恢复后的 Runner 立即变为可用而不被旧手工结果挡住）；
       - `incoming.checkedAt < stored.checkedAt`：保留 `stored[P]`，拦截并发晚到的旧心跳；
       - 仅当 `checkedAt` 相等或任一方无效时按 `preflightSeq` 决胜（有合法时间戳者优先；同刻时若 `incomingSeq < currentSeq` 则保留 `stored[P]` 及其 `bindingKey`/核验明细）；
    3. 落库顶层 `preflightSeq` 保持 `currentSeq` 单调不回退、顶层 `at` 取较新值，再经 `compactWorkerPreflight` 在 8000 字节总限额内保核心字段裁剪落库。

### 4.4 执行器按需定向预检设计（`discuss/worker.py`）

1. **心跳能力、唯一提交顺序与租约取消机制**：
   - `Worker.__init__` 生成进程级唯一 `self.boot_id`（`secrets.token_hex(8)`），维护独立序号 `self.preflight_seq = 0`（仅在 `/result` 返回 `200` 时更新为响应中的 `preflightSeq`，不被 `merge_preflight_snapshot` 重建清除），并在 `heartbeat()` 中上报 `"preflightProtocol": 1` 与 `"preflightSeq": self.preflight_seq`；新增独立取消事件 `self.manual_preflight_cancel = threading.Event()`（不与议题 `self.cancel` 混淆，议题 `stop_current()` 同时触发两者）。
   - **唯一提交入口与增量防泄漏原则**：手工预检期间**严禁**修改 `self.preflight`，避免普通心跳提前把未核验结果或跨代际快照送到站点；执行器**禁止**读取 `self.preflight` 旧缓存来填充结果，只从本轮已核验判定提取 `targetProviders` 目标条目提交 `POST /internal/worker/preflight/result`；**仅当返回 `200` 后**才在 `self.lock` 下用站点返回的 `preflight` 与 `preflightSeq` 更新 `self.preflight` 和 `self.preflight_seq`；若站点返回 `409` / `503` 或超时，立即丢弃本轮结果并记日志，绝不污染 `self.preflight`。
2. **空闲与 `waiting` 暂停态轻量轮询、普通议题优先与自动复查服从**：
   - 将主循环空闲 `time.sleep(POLL_SEC)` 与 `sleep_until(until)` 均拆分为按 `PREFLIGHT_POLL_SEC`（默认 3 秒，支持环境变量 `WORKER_PREFLIGHT_POLL_SEC` 便于测试驱动）分片休眠：
     - **空闲态（`self.topic is None`）**：保持现有普通议题领取和就绪检查节奏。新增手工轮询只检查本地重启、取消、既有隔离阻断标记并进行有界站内领取。若收到 `queuedTopicHint: true`，先按原路径尝试领取普通议题。只有本轮常规议题领取明确返回无可领议题，才可用 `skipTopicPriority` 重试手工领取。站内请求失败时继续保留普通议题优先级。
     - **等待态（`sleep_until(until)`）**：新增轮询只读取本地取消、状态、既有隔离阻断标记及距 `until` 的余量，随后进行有界站内领取。无待办、门禁拒领或即将自动复查时沿用原等待流程。`check_shared_ready()` 会启动模型用户探测，只有领取且首次确认租约后才执行。手工任务期间暂存并恢复原 `self.state` / `self.message`，保持议题、模型配置、席位及余额文件、`busy.json` 与 `until` 不变。翻译解读执行期等待额度时显式设置 `waiting`。
   - 若旧版站点对 `/internal/worker/preflight/claim` 返回 `404`，记录一次日志后回退到常规轮询，保证升级窗口向后兼容。
3. **领取起算的探测预算、自动复查优先与隔离回收**：
   - **领取前定截止，准备前验租约**：发起 `/claim` 前记录单调起点。在 `waiting` 下把 `until` 换算为同一单调时钟的复查期限，给回收预留时间。领取和首次 `/lease` 共用剩余预算，临近复查、余量不足或无法确认租约时停止手工路径。站内请求与取消均受阶段剩余期限约束，迟到响应不能重新启动探测。首次确认前不调用 `check_shared_ready()`、不启动子进程、不查上游余额、不建临时目录，也不上报结果。
   - **120 秒用于准备和探测**：预算从发起领取起算。首次复核后按探测预算剩余量、实际租约剩余量（扣除站内请求往返耗时及回收回报余量）及扣除回收预留的自动复查期限取最早截止，记为 `probe_deadline`。后续续检只能收紧截止。就绪与 CLI 检查、余额读取和脚本共享该截止。持续慢响应须可中断，单次 I/O 超时无法替代总截止。探测在截止前完成才可提交成功。回收和有界回报可使用探测预算之外的预留时间，服务端仅在租约和目标身份仍有效时接收结果。无余量回报时由站点按租约到期收口。
   - **续检与退出**：定期在剩余预算内复核。收到明确拒绝（含 `503`）、租约过期、配置或维护代际变化，或自上次确认后失联超过确认上限（默认 15 秒，且不得超过剩余截止），立即取消探测并丢弃结果。复查到期时优先执行自动复查，回报不得阻塞它。若进程组或 cgroup 回收未确认，则进入既有隔离阻断，暂停模型调度直到隔离恢复。各步骤的具体超时分配由代码阶段验证。
4. **并发与目录隔离不变量**：
   - 每个手工任务分配独立随机目录 `HOME/.sota-preflight/<run_id>`，全部读写删通过 `safe_mkdirs`/`safe_write`/`safe_read`/`safe_unlink` 锚定 `HOME_FD`（`O_NOFOLLOW`），在 `finally` 中清理临时余额文件与整个子目录，不触碰 `debates/` 与 `/tmp`。
5. **单次定向预检复用（`runner` 模式）与阶段范围预检（`discussion` 模式）**：
   - **两条手工路径的 OpenCode 隔离启动**：目标包含 OpenCode 时，按现有定向预检的方式核验模型用户实际使用的 CLI 版本。v2 复用 `interpretation_agent_command` 的版本核验与定向派发逻辑，通过调度器提供的任务专用 `PATH` 包装器给锁定版脚本发出的 `opencode run` 加 `--standalone`，确保探测会话在本轮 cgroup 内启动和结束。v1 沿用对应版本调用。版本或包装器无法核验时失败收口，禁止降级到可能附着常驻服务的 v2 调用。版本检查也须在首次租约确认之后并受剩余探测预算约束。
   - **包装器归属及取消**：首次租约确认后，由调度器 UID 在 `HOME/.sota-preflight/<run_id>/bin` 创建并持有包装器目录和文件。该路径的父目录也由调度器持有，模型组只有目录遍历及包装器读取、执行权限（如目录 `2750`、文件 `0750`）。执行器显式传入该任务专用 `PATH`，手工路径跳过现有模型 UID 通过 `TemporaryDirectory` 创建包装器的分支。预检可写产物和包装器分区，预检进程均属于本轮 cgroup。正常退出、取消或强杀后，先确认 cgroup 清空，再由调度器以固定目录描述符回收包装器和任务目录，清理不依赖模型进程执行退出逻辑。隔离未确认时沿用 §4.4 的调度阻断。
   - **`runner` 模式**：从现有 `run_interpretation_preflight` 抽取单次预检核心辅助（自动路径循环调用该核心，语义零变动）；手工模式复用全部 CLI 检查、兼容路由权威核验、无密钥余额消毒（`sanitize_balance_snapshot` + 固定安全错误映射）与 `_balance_fingerprint` 正向核验，但**禁用 `sleep_until`**，使用上述共享 `probe_deadline` 剩余预算执行一次：退出码 `0/1/2`（或兼容路由判定余额耗尽）均先确认本轮已核验判定**包含目标提供方且无缺失**，再仅提取该目标条目（附 `bindingKey`、`bindingSummary`、`scopeKind='runner'` 与至少 1 条有效明细）提交 `/result`；若本轮输出缺失目标条目、退出码 `5` 或发生环境/校验错误，执行器**禁止**借 `self.preflight` 旧缓存补齐，必须将异常映射为固定无密钥安全错误类别上报 `status='failed'`，绝不污染 `self.preflight`。
   - **`discussion` 模式**：按站点下发 `stage`（`council` / `write` / `final`）与 `modelConfig` 显式映射目标提供方并传参 `--providers`（`council` 为全席），在隔离目录生成 `seats.json`。当阶段涉及 DeepSeek / OpenCode 兼容路由时，**严禁**沿用自动 `run_preflight` 写入原始成功对象或带上游正文的错误文本，必须复用 `sanitize_balance_snapshot` 白名单消毒与固定安全错误映射生成兼容路由临时余额文件（失败时仅保留固定错误类别与可选数字 `http_code`）；单次执行后同样按领取时下发的冻结配置执行，结果携带该请求的 `discussionConfigKey`，仅从本轮已核验判定提取全部 `targetProviders` 条目（缺任一项即失败，附 `scopeKind='discussion'`、`bindingKey=None`）提交 `/result`，退出码 `5` 或异常以安全错误类别上报 `failed`。

### 4.5 后台视图与前端交互设计

#### 1. 服务端模板渲染（`src/views/admin-topics.js`）
- 导出映射 `RUNNER_PREFLIGHT_NAME = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' }`，统一后台 Runner 类型与 `preflight.providers` 键名对应关系。
- **`runnerSelect(options, selected = '', extra = {})`**：
  - 保持前两个参数签名完全向后兼容；可选第三参数接收 `{ preflight, csrf, worker, maintenanceMode }`。
  - 对每个启用的 `<option>`，附加 `data-binding-key="${o.bindingKey || ''}"` 与 `data-runner-label`；从 `preflight?.providers?.[RUNNER_PREFLIGHT_NAME[o.runnerType]]` 读取快照条目时**严格核对 `entry.bindingKey === o.bindingKey`**：
    - 匹配时展示精确标签（`· ✅ 可用` / `· ⚠️ 有风险` / `· ⛔ 不可用`）；
    - 快照存在但 `bindingKey` 不匹配或缺失（如来自 Council 共享检查或旧绑定）时标注 `· 通用快照`（不直接标为当前绑定已核验）；无记录时标注 `· 未检查`。
  - 在 `<select>` 下方渲染专用展示容器 `<div class="runner-quota-result" data-runner-quota-result aria-live="polite">`：
    - 若存在预选（如失败重排默认沿用原 Runner），按上述匹配规则直接渲染检查时间、绑定范围提示（精确绑定匹配 vs 共享通用快照提示）、状态标签与明细列表；
    - 在 `<select>` 上挂载 `data-runner-quota-select`、`data-refresh-url="/admin/worker/preflight/refresh"`、`data-status-url="/admin/worker/preflight"`、`data-maintenance-mode` 等纯数据属性，供 `admin.js` 读取。
- **`workerPanel(w, opts = {})`**：
  - 保持单参调用兼容；可选第二参数接收 `{ csrf, preflightRefresh, maintenanceMode, returnTo }`（在 `topicsAdminPage` 与 `reportReviewPage` 传入）。
  - 在 `dl.worker-check` 的 `preflightBlock(w.preflight)` 下方增加独立操作区 `.worker-preflight-actions`：
    - 当提供 `csrf` 时渲染标准 POST 表单（`action="/admin/worker/preflight/refresh"`，`csrfField(csrf)`，隐藏域 `mode="discussion"` 与 `returnTo`），内含阶段范围 `<select name="stage">`（`研讨全席`、`执笔与修订`、`定稿与终审`）与「手工刷新额度」提交按钮及状态反馈区 `[data-preflight-status]`；
    - 当执行器离线、正在运行议题阶段模型（`workerBusy` 为真，**不含 `waiting` 等待暂停态**）、尚未支持 `preflightProtocol >= 1` 或处于 `maintenance`/`validation` 维护模式时，禁用提交按钮并在表单旁渲染明确原因提示（仍完整保留已有 `preflightBlock` 缓存快照）；在 `waiting` 暂停态下允许点击「手工刷新额度」复核是否已恢复。
    - 为 `workerPanel` 与 `topicAdminPage` 中渲染的 `preflightBlock` 容器补充稳定定位属性 `data-preflight-block`，便于刷新后整体安全替换其内部节点。

#### 2. 前端渐进增强（`public/js/admin.js` & `public/css/admin.css`）
- **CSP 与安全编码红线**：全部逻辑写在既有外链脚本 `public/js/admin.js` 中，零内联脚本、零内联事件属性；所有动态文案、时间、状态、明细均通过 `document.createElement` + `textContent` 构建，严禁 `innerHTML` 拼接任何服务端或执行器返回的文本。
- **阶段相容轮询收口与恢复契约（硬总上限 210 秒）**：
  - 审批/重排页 Runner 下拉与「讨论执行器」面板共用统一的轮询器：`pending` 态按 `request.expiresAt + 10s`（上限 70 秒）等待；进入 `running` 态后推进截止时间至 `request.leaseUntil + 15s`（兼容 `t = 59s` 晚领取 + 135 秒租约，硬总上限 **210 秒**）；
  - 当遇到 `request.status === 'unknown'`（记录已被清理或不存在）、网络错误或达到当前阶段截止上限时，停止自动轮询、解除按钮/控件锁定、保留已有缓存快照，并在状态区展示明确的「暂未收到终态（可能执行较慢或已超时），点击重新查询最新状态」按钮（触发单次只读 `GET /admin/worker/preflight` 同步最新快照）。
- **Runner 下拉切换交互**：
  - 监听 `[data-runner-quota-select]` 的 `change` 事件，从所在表单读取 `[name="_csrf"]` 与选中 `<option>` 的 `data-binding-key`；
  - 每次变更递增客户端请求序号并中止/忽略更早一次的在途轮询；选回空项 `""` 清空结果区，选中禁用项不请求；
  - 维护/验收模式下仅调用只读 `GET /admin/worker/preflight` 展示缓存快照与只读提示；正常模式下发送 `POST /admin/worker/preflight/refresh`（`Accept: application/json`、`Content-Type: application/json`、`x-csrf-token` 头、体 `{ mode: 'runner', runner, bindingKey }`）；
  - 收到 `completed` 后优先读取 `request.result`（避免首次轮询前全局快照已被后续自动检查或并发刷新覆盖而丢失本次结果），仅在返回值中目标 provider 的 `bindingKey === selectedBindingKey` 时更新为精确绑定结果（否则降级标注为通用快照提示），若 `request.supersededInLatest` 为 `true` 则附注「全局快照已有更新检查」；同步更新 `<option>` 标签文本（仅当全局最新快照仍属当前 `bindingKey` 或直接来自本次未过时结果）与同页 `[data-preflight-block]`；收到 `409` / `503` / `failed` / `superseded` / `expired` 时保留展示缓存快照并在状态区清晰提示；收到 `401` 时立即停止轮询并提示重新登录；全程不禁用审批/重排表单提交按钮。
- **「讨论执行器」面板刷新交互**：
  - 监听 `[data-worker-preflight-form]` 的 `submit` 事件并拦截默认提交，发送 JSON `POST /admin/worker/preflight/refresh`（`mode: 'discussion'`、`stage`），禁用按钮防止连点，进入阶段相容轮询窗口直至终态后以最新全局 `preflight` 原位重建 `[data-preflight-block]` 内容。收到 `config_changed` 时提示需按当前配置重新刷新；若 `request.supersededInLatest` 为 `true`，状态区明确提示「本次刷新已完成，当前配置或额度快照已有变化，下方展示现有快照」；无 JS 时保留标准表单提交与 303 重定向降级。
- **样式适配（`public/css/admin.css`）**：
  - `.worker-preflight-form` 使用 `flex-wrap: wrap` 与 `gap`，适配 375px 窄屏折行不溢出；`.runner-quota-result` 沿用后台现有卡片边框、badge 与字体变量。

### 4.6 异常、并发、权限与兼容性处理矩阵

| 场景 / 异常 | HTTP / 协议处理 | 服务端与执行器动作 | 页面 / 调用方表现 |
|---|---|---|---|
| 未登录 / 会话失效 | `401`（POST）或登录重定向（GET） | 拦截请求，不写状态 | 前端立即停止轮询并提示会话已过期需刷新登录 |
| CSRF / Origin 失败 | `403` | 拒绝写操作 | 前端提示表单已过期请刷新页面 |
| 非白名单 `Content-Type`（如 `multipart/form-data`） | `415` | 在限流/入队/审计前直接拒绝，不写 `meta` 与审计 | 返回 JSON/文本错误提示请求格式不受支持 |
| 维护模式（`maintenance`）或封闭验收（`validation`） | GET `200`；POST `503`；`claim`/`lease` 拦截 | 只读查询放行；写请求不写入短寿命待办；若切入维护时已有任务在途，下代际使租约失效，执行器取消探测且结果接口返回 `409`/`503` | 下拉只读展示缓存；面板按钮禁用并提示维护/验收中；在途旧请求提示已因门禁变更中止 |
| 执行器离线（心跳 > 5 分钟或缺失） | `409` | 拒绝入队，返回最新缓存 `preflight` | 提示执行器离线并保留展示最近缓存快照 |
| 执行器正运行阶段模型（`running`/`checking`/`starting`/`blocked`） | `409` | 拒绝入队且 `claim` 返回 `{ job: null }` | 提示当前正忙于执行模型，待空闲或等待态再刷新 |
| 执行器处于等待恢复态（`waiting`） | `202`（允许刷新） | 余量充足才发起有界领取，首次确认租约后再做就绪检查。临近复查时跳过或取消探测 | 自动复查优先，手工任务结束后恢复等待提示 |
| 空闲态普通议题同时入队 | `claim` 返回 `queuedTopicHint: true` | 执行器优先尝试 `/internal/worker/claim`，确认无可领议题后再领手工任务 | 正常议题不被手工探测延迟，手工任务在议题后立即处理 |
| 下拉快速切换 / 多页面并发刷新 / 完成后即被替代 | `202`（各自独立 `requestId` 进入 `history`） | 后发替换 `pending` 并将旧任务独立落入 `history`（`superseded`）；`completed` 保留有界 `result` 并计算 `supersededInLatest` | 各轮询端互不覆盖；首次轮询前快照被替换仍能读取本次有界结果并获更替提示 |
| 运行中切换 Runner 绑定 / 同路由换账户 / 滚动升级错配 | `409` / 降级标注 | `bindingKey` 覆盖 `credentialRef` 与路由模型映射，换账户立即失配；`claim` 核对 `bindingKey` 不一致则标记 `failed`；旧版（`preflightProtocol < 1`）拒领 | 前端按 `bindingKey` 区分精确绑定与通用快照；旧版执行器给出明确提示 |
| 慢准备、慢探测或租约失联 | 到期取消，过期结果拒收 | 准备与探测共享截止。隔离未确认时暂停调度，回报不得阻塞自动复查 | 按服务端截止转为只读查询，保留缓存 |
| 讨论刷新期间切换阶段配置或兼容账户 | 原请求 `failed/config_changed` | 去重、领取、续检与结果事务均核对 `discussionConfigKey` | 提示按当前配置重新刷新，历史结果保留原归属 |
| 结果缺目标条目/夹带旧缓存、四家超 8000 字节或心跳乱序 | 缺项/旧时间戳 `/result` 拒收 `400`；超预算保核心压缩 | `/result` 仅收本轮目标条目且要求 `checkedAt >= startedAt - 5s`；心跳以 `checkedAt` 为主序允许更晚自动结果更新同一 provider，`preflightSeq` 仅拦截同刻旧版本 | 确保本次探测结果真实可靠、已恢复的 Runner 及时刷新且不被旧心跳覆盖 |
| 兼容路由手工刷新余额消毒与失败回执 | 无密钥白名单消毒与安全错误映射 | `runner`/`discussion` 手工路径共享临时余额文件经 `sanitize_balance_snapshot` 脱敏；失败回执只传安全错误分类 | 防止上游响应回显凭据跨 UID 或经 `history[].error` 泄漏至站点 |

---

## 5. 测试与验收

### 5.1 Issue #206 验收条件映射矩阵

| Issue #206 验收条件 | 自动化测试覆盖 | 人工实机核验点 |
|---|---|---|
| 1. 后台审批选择 Runner 后，页面展示该 Runner 的额度检查结果（含检查时间与明细） | `test/views.test.js`（下拉额度标签、绑定匹配 vs 通用快照区分、预选 SSR、VM 脚本驱动变更/轮询/原位渲染）、`test/worker-preflight.test.js`（`runner` 刷新闭环与 `bindingKey` 校验） | 浏览器切换四家 Runner（含兼容路由与原生切换），确认实时显示检查时间与明细 |
| 2. 「讨论执行器」面板提供手工刷新额度操作，刷新后展示更新后的额度快照 | `test/views.test.js`（面板刷新表单、禁用态与 `waiting` 态可操作）、`test/worker-preflight.test.js`（`discussion` 三档范围）、`test/worker.test.js`（空闲与 `waiting` 态端到端回写） | 在 `/admin/topics` 与 `/admin/reports/:id/review` 触发刷新并核对快照更新时间 |
| 3. 刷新/查询在维护门禁与权限控制下安全执行，不绕过现有闸门 | `test/worker-preflight.test.js`（401/403 CSRF/Origin、415 `multipart` 拦截、503 维护/验收门禁、GET 只读放行、四时机代际切换阻断） | 切换维护与验收模式，确认无进程启动且只读展示正常 |
| 4. 翻译解读与讨论两条路径的现有预检回归测试通过 | `discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js`、`test/interpretation.test.js` | 真实四家 CLI 与 `DISCUSSION_GROUP_DIR` 兼容脚本回归 |
| 5. 新增交互/路由回归测试 | `test/worker-preflight.test.js` + `test/views.test.js` + `test/topics.test.js` + `discuss/test_worker.py` | 多视口响应式与浏览器无报错核验 |

### 5.2 CI 自动测试项（不依赖真实云凭据或外部网络）
1. **`test/worker-preflight.test.js`（拟新增）**：
   - 状态机与并发历史单测：同冻结目标合并、不同绑定或配置身份不合并；**同路由换账户**（同 `routeId`/`endpoint`/`version`，仅改 `credentialRef` 或 `models` 上游映射）产出不同 `bindingKey`，旧缓存降级、在途请求不被复用且 `claim` 拒绝过期绑定；交错完成与替换各自保留在 `history` 独立收口；**完成后首次轮询前快照被自动检查或另一手工任务覆盖**，`GET ?requestId=<id>` 仍返回该次请求的有界 `request.result` 并标记 `supersededInLatest: true`；`requestId` 未命中返回 `requestFound: false` + `status: 'unknown'`；60s/135s TTL 与**接近 60s 晚领取**配合 210s 相容窗口正常完成、`bootId` 变更清理孤儿 `active`。
   - 讨论配置身份：待领时分别切换阶段提供方和同提供方的兼容账户，断言旧 ID 不复用且旧请求不启动探测。已领取后换配置使 `/lease` 失效，迟到的 `/result` 不写快照。已完成结果仍可按 ID 读取并标记为历史结果。
   - 维护代际四时机校验：`pending` 在代际切换后 `claim` 被拒并转 `failed`；`active` 领取后切维护/验收 `/lease` 返回 `active: false`；刚完成提交 `/result` 返回 `409`/`503` 且 `worker_status.preflight` 未被提前泄露。
   - 安全与内容类型测试：未登录 `401`、无 CSRF/错误 Origin `403`、`multipart/form-data` 与非法 `Content-Type` 返回 `415` 并断言未入队、未写 `meta`、未记刷新审计；非法参数 `400`、禁用 Runner 或换绑 `409`、离线/正在运行（非 `waiting`）/旧版执行器 `409`、`waiting` 态允许入队与领取、限流 `429`、`maintenance`/`validation` 下 POST 返回 `503` 而 GET 返回 `200`、普通表单 `303` 及开放重定向拦截。
   - 原子提交、保核心压缩与心跳合并测试：`completed` 缺目标条目、夹带非目标旧条目、`checkedAt < startedAt - 5s` 或仅占位明细被 `/result` 拒收 `400`；4 家各 8×300 字符明细超 8000 字节时 `compactWorkerPreflight` 优先保目标 `checkedAt` 与核心明细而不置空；心跳合并验证**同一 `preflightSeq` 下更晚的自动条目更新同一 provider**（如从不可用恢复为可用）、**无序号（滚动升级重启）执行器的空心跳保留已存快照且更晚自动结果可覆盖旧手工条目**、早于已存时间戳或同刻无序号心跳正确退让。
2. **`test/views.test.js`（更新）**：
   - `runnerSelect` 渲染与 `bindingKey` 匹配逻辑：同绑定精确标示，同路由换 `credentialRef` 或 Council 共享快照仅标为「通用快照」，重排预选 SSR 明细、XSS 转义。
   - `workerPanel` 在在线空闲、`waiting` 暂停态（按钮启用）、`running` 忙碌态（按钮禁用）、离线、旧版执行器、维护/验收模式下的渲染。
   - 通过 `node:vm` 沙箱执行 `public/js/admin.js`，验证下拉切换发送 `POST` + `Content-Type: application/json` + `x-csrf-token`、连续切换取消旧轮询、`completed` 优先读取 `request.result` 并在 `supersededInLatest` 为真时正确提示、按 `expiresAt`/`leaseUntil` 阶段推进截止（上限 210 秒）/收到 `unknown` 停止轮询并展示恢复按钮、维护模式降级只读 GET、会话失效停止轮询、CSP 合规。
3. **执行器 Python 单测（`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`）**：
   - 单 Runner 单次预检覆盖 `claude`（原生与兼容路由）、`codex`、`agy`、`opencode`：验证退出码 `0/1/2` 仅提取本轮目标条目提交 `/result` 并在返回 `200` 后再更新 `self.preflight` 与 `self.preflight_seq`，不调用 `sleep_until`；**本轮输出缺失目标条目但 `self.preflight` 已有合法旧缓存时上报 `failed`**（绝不借旧缓存混过）；`/result` 返回 `409`/`503` 时丢弃结果不更新 `self.preflight`；退出码 `5` 与认证/路由错误上报脱敏后的安全 `failed`；兼容路由无密钥余额消毒与 `_balance_fingerprint` 核验照常生效。
   - 零副作用启动前复核与失联有界回收：模拟**领取后立即切维护**（首次启动前 `/lease` 返回 `active: false`），断言零 `run_agent` 调用、零余额上游请求、零临时目录创建且零 `/result` 上报；模拟运行中 `/lease` 返回 `active: false` 或**连续超时/连接拒绝/5xx 超过 §4.4 所述的租约确认上限** 时按 Fail-Closed 立即终止回收子进程、清理目录且丢弃结果。
   - 等待态无待办、门禁拒领、临近复查、首次确认迟到或失败时，断言零模型用户就绪探测、上游请求和临时目录写入。模拟慢领取、慢首次复核、持续慢余额响应及迟到回报，验证从发起领取起算、实际租约余量收紧截止、到期不启动新探测或提交迟到结果。验证自动复查不等待回报，回收超出预留时间且隔离未确认时暂停模型调度。
   - 讨论阶段范围手工预检与余额消毒边界：覆盖 `council` / `write` / `final` 三档映射与 `--providers` 传参，验证 `HOME/.sota-preflight/<run_id>` 隔离写入与清理，不修改 `self.topic`、`self.model_config`、`busy.json` 与 `debates/`；模拟兼容路由**上游 200 成功 JSON 夹带敏感字段/密钥回显**与**失败响应正文夹带密钥回显**，断言共享临时余额文件与 `/result` 错误回执均不含敏感值；旧站点 404 优雅跳过。
   - OpenCode v2 回归：以锁定版讨论组脚本驱动两条手工路径，记录实际 CLI 参数（包括讨论阶段的 `opencode run --standalone`）。在异 UID 环境中，确认包装器已创建且模型可执行、不可改写后，使租约失效并强杀 cgroup。断言无探测进程残留，调度器可清理包装器与任务目录。覆盖 v1 兼容及版本或包装器准备失败时拒绝启动。
   - 心跳序号与优先调度测试：执行器携带 `preflightSeq` 上报心跳且在同序列自动预检后仍允许更晚自动结果生效；空闲态同时存在 `queued` 议题与 `pending` 手工刷新（`queuedTopicHint: true`）时优先领取议题。
4. **端到端与现有回归（`test/worker.test.js`、`test/interpretation.test.js`、`test/topics.test.js`）**：
   - 保留现有翻译解读与讨论两条自动预检全流程回归测试全绿；
   - 新增真实 Fastify + Python `Worker` 子进程闭环：覆盖空闲态 `runner`/`discussion` 刷新闭环，以及 **`waiting` 暂停态**（议题额度不足进入 `sleep_until`）下手工刷新复核成功回写且不改 `until`、不改 `self.topic`、并在等待期取消议题能立即中断探测。
5. **全量 CI 门禁命令**：`npm test`、`npm run check:sensitive`、`npm run check:pre-merge`（若配置 `DISCUSSION_GROUP_DIR` 则同步运行跨仓兼容测试）。

### 5.3 合并前人工实机核验项
1. **UID 隔离实机环境核验**：在带真实 `aidg-worker` / `aidg` 异 UID、cgroup v2 与 `HOME`（`2770`）的隔离环境中运行手工刷新，确认 `HOME/.sota-preflight/<run_id>` 内授权产物可跨 UID 读写，正常退出或包装器已创建后触发强杀时均无任务目录、余额文件或 cgroup 残留，`debates/` 编号不受影响。
2. **真实四家 CLI 实机探测核验**：依次在后台审批下拉选中 Claude（含原生与兼容路由）、Codex、Antigravity、OpenCode v2 并在「讨论执行器」面板触发 `council` / `write` / `final` 刷新，核对页面展示的检查时间、绑定归属、百分比/余额与明细和宿主机真实输出一致。
3. **Headless Chrome / 浏览器多视口核验**：在 1440px、1024px、720px、375px 四个视口检查 `/admin/topics`、`/admin/topics/:id`、`/admin/reports/:id/review`，确认无水平溢出、无控制台错误、无 CSP 违规告警。
4. **维护门禁与滚动升级核验**：实机切换 `maintenance` / `validation` 模式验证只读可读、写接口被拒且无探测进程启动（含执行途中切换维护立即取消探测）；验证站点先升级、执行器后升级时的提示降级与自动预检正常。

---

## 6. 风险与回滚

### 6.1 风险与缓解
- **高频点击或慢探测消耗资源**：通过后台 `createThrottle` 限流、按冻结目标幂等合并、单待办槽位、120 秒准备和探测预算及普通议题优先调度，避免上游探测放大与阻塞正常议题。
- **跨 UID 共享目录或符号链接风险**：复用经过验证的 `HOME_FD` + `O_NOFOLLOW` + `st_nlink == 1` 安全原语，禁止落地 `debates/` 或 `/tmp`。
- **多页面并发切换、维护切换与心跳乱序**：通过有界 `history` 按 `requestId` 独立追踪、`/result` 单一事务提交与 `/lease` 租约巡检、无密钥 `bindingKey` / `discussionConfigKey` 隔离与 `preflightSeq`/`checkedAt` 新鲜度守卫消除竞态与错配展示。
- **站点与执行器不同步部署**：通过心跳 `preflightProtocol` 能力协商与执行器侧 404 静默降级实现双向向后兼容。

### 6.2 回滚边界
- 本方案**无 SQLite schema 迁移**，也不改变 `scripts/quota-preflight.sh` 与现有自动预检路径；
- 站点与执行器可各自独立回退到上一版本，旧版会直接忽略 `meta['worker_preflight_refresh']` 与新增心跳字段 `preflightProtocol`；
- 如需彻底清理残留状态数据，仅需在数据库执行 `DELETE FROM meta WHERE key = 'worker_preflight_refresh'` 即可，零数据破坏风险。

### 6.3 需维护者确认的假设与决策点
1. **等待暂停态（`waiting`）支持手工刷新**：当执行器因额度耗尽或环境未过暂停在 `sleep_until` 时，无模型子进程运行且无 `busy.json`，本方案放行单次手工刷新以支撑“额度耗尽暂停后手工复核是否恢复”的核心场景；仅在模型实际运行的 `running`/`checking`/`starting`/`blocked` 态返回 `409`。
2. **维护/验收模式采用显式只读降级（与 `discussion-models.js` 的差异说明）**：既有 `discussion-models.js` 的模型刷新在 `maintenance` 下允许写入长期 `state.refresh`、仅在 `claim` 阻断；而本方案对齐 `topics.isMaintenanceBlocked` 的语义，在 `maintenance` 与 `validation` 下对 `POST /admin/worker/preflight/refresh` 直接返回 `503`（不写入将在维护期间或代际切换后失效的 60 秒短寿命待办），同时放行 `GET /admin/worker/preflight` 只读展示缓存。如维护者更希望维持 `POST` 入队但 `claim` 阻塞，只需放开 `POST` 的 503 检查并沿用已设计的代际失效清理即可。
3. **「讨论执行器」面板的阶段范围交互形态**：在刷新按钮旁提供紧凑的阶段范围选择（默认 `研讨全席`，可选 `执笔与修订`、`定稿与终审`），完整覆盖 Issue「讨论为阶段范围」需求；如希望界面更极简，可只保留默认 `研讨全席` 单按钮，后端契约无需变更。
4. **轮询与预算参数**：手工领取默认 3 秒轮询，待办窗口 60 秒，服务端租约 135 秒，页面自动轮询最多 210 秒。120 秒是从发起领取起算的准备和探测预算，服从实际租期与自动复查期限。预算到期取消、过期结果拒收、回收未确认即停止调度。

---

## 7. 实施顺序

本需求涉及站点服务与路由、Python 执行器、后台视图与前端交互 3 个独立子系统，预计总代码与测试改动约 900–1,100 行。建议拆分为 **2 个可独立合入、各自可测的小 Code PR**（若维护者希望单 PR 交付，亦可合并为一个 Code PR 一次性完成版本与文档同步）：

1. **Code PR 1（目标 ≤ 600 行）：后端刷新状态机 + 执行器按需定向预检（独立可合入）**
   - 更新 `src/services/discussion-models.js`（导出无密钥 `bindingKey` / `bindingSummary`），新增 `src/services/worker-preflight.js`（含 `history`、`compactWorkerPreflight` 与防旧心跳合并），并在 `src/app.js` 与 `src/routes/topics.js` 接入 5 个端点与 `Content-Type` 白名单；
   - 更新 `discuss/worker.py`：抽取单次预检核心，实现 `waiting`/空闲轻量轮询、普通议题优先、零副作用准备前与失联有界 `/lease` 巡检、从领取起算的准备与探测预算、自动复查优先与隔离回收阻断、讨论手工兼容路由余额白名单消毒与仅提交本轮目标条目后更新本地快照/序号，并将 `worker.py` `VERSION` 升至 `1.15.0`；
   - 核对 `discuss/discussion-group.lock` 锁定提交（保持 `5b228194e990cb848513e4eb55d771062977d825`）与 `discuss/test_discussion_compat.py` 契约样本，补齐 `test/worker-preflight.test.js`、`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js` 回归与端到端测试；
   - **独立合入前同步版本与文档**：同步更新 `docs/discussion-worker.md`，按合入时 `main` 基线执行项目版本升位（向下兼容功能新增升 minor：`v1.58.4 → v1.59.0`），同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 并通过 `npm run check:pre-merge` 与 `npm run check:sensitive`。
2. **Code PR 2（目标 ≤ 500 行）：后台视图交互 + 文档与版本同步（独立可合入）**
   - 更新 `src/views/admin-topics.js`（`runnerSelect` 绑定核对与 `workerPanel`、`waiting` 可刷新交互与页面装配）、`public/js/admin.js`（下拉自动查询、面板刷新、阶段相容轮询收口、`request.result` 优先渲染与绑定匹配更新）、`public/css/admin.css`；
   - 补齐 `test/views.test.js`（含 `node:vm` 交互脚本单测）与 `test/interpretation.test.js` 回归断言；
   - **独立合入前同步版本与文档**：按合入时 `main` 基线执行版本升位（patch 或 minor 视合入策略而定，确保与 PR1 基线衔接），同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 及有内容变更的文档版本基线，并通过 `npm run check:pre-merge` 与 `npm run check:sensitive`。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下局部实现细节不影响对外契约与架构边界，交由代码阶段结合单元测试与浏览器实测直接确定：
- `src/services/worker-preflight.js` 内部状态归一化、过期清理、`compactWorkerPreflight` 的精确字节预算微调与日志详情精简辅助函数的具体签名与拆分；
- `discuss/worker.py` 中单次预检上下文对象封装及与 `run_interpretation_preflight` / `run_preflight` 共享辅助函数的内部命名；
- `POST /admin/worker/preflight/refresh` 限流具体配额与窗口（如每 5 分钟 10 次）以及前端轮询间隔（如 2 秒）的微调；
- `public/css/admin.css` 中刷新区、阶段选择框与 `.runner-quota-result` 卡片的具体间距、圆角与折行样式细节；
- 非核心状态提示语措辞（如正在查询中、超时恢复按钮文案、通用快照提示语）。

---

## 更新历史

| 方案修订 | 日期 | 概要 |
| --- | --- | --- |
| v1.58.4，方案第 3 次修订 | 2026-12-08 | 等待态轮询延后就绪探测，讨论刷新冻结配置身份，明确探测预算和隔离回收边界。 |
| v1.58.4，方案第 4 次修订 | 2026-12-09 | 补齐两条手工路径的 OpenCode v2 进程隔离与取消验收。 |
| v1.58.4，方案第 5 次修订 | 2026-12-09 | 明确包装器由调度器持有和回收，补异 UID 强杀验收。 |
