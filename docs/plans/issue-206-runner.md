# Issue #206 方案设计：后台审批 Runner 选择展示额度与执行器面板手工刷新额度

> 版本 v1.58.4 · 更新日期 2026-12-08 · 状态：待实施
> 关联 Issue：Relates to #206（前置已完成：#204、#205）

---

## 1. 问题与目标

### 1.1 现状与痛点
1. **后台审批/重排 Runner 下拉缺少额度感知与按需核验**：在后台议题详情页 `/admin/topics/:id` 审批或重新排队科技资讯翻译解读任务时，`runnerSelect` 下拉仅列出 Runner 名称与模型 ID（如 `Claude · claude-sonnet-5-5`），管理员在选择前无法直接看到各家当前额度状态；切换选中某个可用 Runner 后，也无法按需触发一次即时定向预检来核实该 Runner 的最新可用性与明细。
2. **「讨论执行器」面板缺少手工刷新入口**：`/admin/topics` 与 `/admin/reports/:id/review` 页面的 `workerPanel` 仅被动展示任务执行阶段自动回写的 `worker.preflight` 快照。当执行器处于空闲状态（或上一轮因额度耗尽暂停后管理员希望手工复核是否恢复）时，后台缺少手工触发额度刷新的入口，排查与确认不够及时。

### 1.2 目标与可量化成功标准
1. **审批/重排页 Runner 选择展示与定向查询**：
   - `runnerSelect` 启用选项中展示当前缓存的各 Runner 额度标签（如 `✅ 可用` / `⚠️ 有风险` / `⛔ 不可用` / `未检查`）；
   - 管理员在下拉框选中一个可用 Runner 后，页面在无内联脚本与无页面跳转的前提下自动触发一次单 Runner 定向预检（维护模式下降级为只读查询），并在下拉下方原位展示该 Runner 的最新检查时间、状态标签与明细，同步更新页内缓存快照。
2. **「讨论执行器」面板手工刷新额度**：
   - `workerPanel` 在「最近一次额度检查」区域提供「手工刷新额度」操作（支持按讨论阶段范围刷新：默认 `研讨全席`，可选 `执笔与修订`、`定稿与终审`）；
   - 执行器空闲时 ≤ 5 秒内领取并完成一次单次预检，完成后立即回写心跳 `preflight` 与结果端点，页面自动更新展示最新额度快照（无 JS 环境退化为表单提交 + 303 重定向与 flash 提示）。
3. **安全、门禁与兼容性不变量**：
   - 全链路受后台会话鉴权、Origin/CSRF 校验、维护/封闭验收门禁、`/internal/worker/*` Bearer 令牌及维护代际租约保护，不绕过任何既有闸门；
   - 不新增 SQLite 表迁移，不修改 `scripts/quota-preflight.sh` 阈值与契约，不改变现有自动预检触发点。
4. **回归与新增测试全绿**：
   - 翻译解读与讨论两条既有自动预检路径回归测试全部通过；
   - 新增服务状态机、后台/内部路由、视图与前端交互、执行器单次预检回归测试全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围
- **后台视图与渐进增强脚本/样式**：
  - `src/views/admin-topics.js`：扩展 `runnerSelect`、`workerPanel` 与页面传参（`topicsAdminPage`、`topicAdminPage`、`reportReviewPage`），复用现有 `preflightBlock` 渲染。
  - `public/js/admin.js`、`public/css/admin.css`：在严格 CSP 约束下实现下拉变更触发定向预检、面板表单异步刷新、轮询收口与响应式布局。
- **站点后端服务与路由**：
  - `src/services/worker-preflight.js`（拟新增）：基于 `meta` 键值的轻量刷新请求状态机（入队/覆盖、租约签发、过期清理、结果落库）。
  - `src/routes/topics.js`、`src/app.js`：新增后台只读查询与触发端点、执行器领取与结果回写内部端点，并在心跳写入中向后兼容地接收能力声明。
- **讨论执行器**：
  - `discuss/worker.py`：心跳能力通告（`preflightProtocol: 1`）、空闲期间轻量轮询手工预检任务、复用现有定向/阶段预检核心执行单次无重试检查并立即回写心跳与结果。
- **测试与实施期文档/版本同步（仅列入实施计划，本方案 PR 不改代码与版本文件）**：
  - `test/worker-preflight.test.js`（拟新增）、`test/topics.test.js`、`test/views.test.js`、`test/worker.test.js`、`test/interpretation.test.js`、`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`。

### 2.2 明确非目标（红线）
- **不重写或修改 `scripts/quota-preflight.sh`**：不调整额度判定阈值、文本/JSON 输出契约及 `discuss/discussion-group.lock` 锁定提交。
- **不新增独立进程或监听端口**：不引入额外 daemon、消息队列或 WebSocket/SSE 服务，延续执行器向站点 `127.0.0.1:3080/internal/worker/*` 单向短轮询拉取模型。
- **不改变现有自动预检触发节奏**：议题讨论各阶段开始前、翻译解读领取执行前以及等待额度恢复的 `PREFLIGHT_RECHECK_MIN` 周期复查逻辑保持原样；`PREFLIGHT_SCOPED` 默认语义不变。
- **不新增数据库表迁移，不引入新依赖**：复用 `meta` 键值存储与既有 `node:sqlite`、Python 3 标准库。
- **不在议题执行期间并发运行手工预检**：执行器正在讨论或解读议题时拒绝触发或领取手工预检，确保 cgroup 隔离与在途任务不受干扰。
- **威胁模型上限**：个人单机自托管；仅保留管理员会话、CSRF/Origin、维护门禁与单机限流防护，不扩展多租户权限体系。

---

## 3. 现状与约束

### 3.1 现有模块与数据流
1. **心跳与 `preflightBlock` 快照流**：
   - `discuss/worker.py` 的 `Worker.heartbeat_loop` 按 `HEARTBEAT_SEC`（默认 60 秒）向 `POST /internal/worker/heartbeat` 上报 `worker_status`，站点将其存入 `meta['worker_status']`（受 8000 字节上限裁剪保护：`preflight` 与 `agents` 为次要诊断字段）。
   - `merge_preflight_snapshot`（`discuss/worker.py`）在 Council 阶段与单 Runner 解读预检两条路径间按提供方合并快照，为每个条目记录独立的 `checkedAt` 与最多 8 行明细；`src/views/admin-topics.js` 的 `preflightBlock(pf)` 按固定顺序 `PREFLIGHT_RUNNERS = ['Claude', 'Codex', 'Antigravity', 'OpenCode']` 渲染各家状态、`checkedAt` 与明细。
2. **单 Runner 与阶段范围预检基础**：
   - 站点 `resolveInterpretationRunners({ discussionModels, worker })`（`src/services/discussion-models.js`）解析 `claude` / `codex` / `agy` / `opencode` 四家 Runner 的启用状态、CLI 版本门禁、模型目录新鲜度、兼容路由与绑定快照。
   - 执行器 `run_interpretation_preflight` 已实现针对单一 Runner（含兼容路由无密钥余额消毒快照与 `_balance_fingerprint` 正向核验）的 `--providers <runner>` 定向预检；`preflight_scope` 与 `run_preflight` 已支持按阶段范围传参 `--providers`。
3. **后台异步触发执行器工作的既有范式**：
   - `discussionModels.refresh`（`src/services/discussion-models.js`）与 `POST /admin/settings/discussion-models/refresh` 采用「后台写 `meta` 待办 → 执行器主循环空闲 `claim` → 执行后 `finish` 回写」模式，并在 `maintenance` 与 `validation` 模式下阻止领取与执行。
4. **安全、CSP 与维护门禁边界**：
   - `src/app.js` 对 `/admin/*` 强制 `ADMIN_ALLOWED_IPS`（可选）、会话鉴权、`Cache-Control: no-store` 与禁止内联脚本的 CSP（`script-src 'self'`）；对 `POST /admin/*` 强制校验 `sameOrigin(req)` 与会话绑定 CSRF 令牌（`req.body._csrf` 或 `req.headers['x-csrf-token']`）。
   - `src/lib/discussion-maintenance.js` 的 `readDiscussionMaintenanceGate` 在元数据损坏或格式异常时 Fail-Closed 回落为 `maintenance` 模式。

### 3.2 实施前已核实的关键约束（Pitfalls）
1. **UID 隔离目录权限约束**：生产部署中调度器 `aidg-worker`（家目录 `0700`）与模型用户 `aidg`（`AGENT_USER`）使用不同 UID，`MODEL_CONFIG_DIR`（`0750`）与 `STATE_DIR`（`0700`）均对 `aidg` 不可写，而 `DISCUSS_DIR`（即 `HOME`，权限 `2770` setgid `aidg`）为双方共享且受 `HOME_FD` + `O_NOFOLLOW` + `st_nlink == 1` 防护。因此无议题 `wd` 的手工预检必须使用 `HOME/.sota-preflight/<run_id>` 隔离工作子目录，严禁写入 `debates/`（否则污染 `next_debate_no`）或 `/tmp`（避免不可信目录竞争）。
2. **全局错误处理器的 303 重定向行为**：`src/app.js` 的 `setErrorHandler` 会将 `POST /admin/*` 抛出的 `< 500` `UserError` 统一转为 303 重定向至 `referer`。面向浏览器 `fetch` 的 `POST /admin/worker/preflight/refresh` 在协商为 JSON 响应时，必须在路由内部捕获可预期错误并返回对应 HTTP 状态码（`400` / `409` / `429` / `503`）与 JSON 体，避免 `fetch` 跟随 303 拿到 HTML 页面。
3. **周期心跳覆盖风险**：`POST /internal/worker/heartbeat` 每次整块覆写 `meta['worker_status']`。因此手工刷新任务状态必须存放在独立键 `meta['worker_preflight_refresh']` 中，且执行器完成手工预检后必须先更新 `self.preflight` 并立即发送一次心跳，再调用结果上报端点在站点侧原子同步 `worker_status.preflight`。

---

## 4. 方案设计

### 4.1 定位清单

| 仓库相对路径 | 状态 | 关键函数 / 路由 / 模块 | 对应测试文件 |
|---|---|---|---|
| `src/services/worker-preflight.js` | 拟新增 | `createWorkerPreflight`、`PREFLIGHT_STAGES`、`requestRefresh`、`getState`、`claim`、`finish` | `test/worker-preflight.test.js`（拟新增） |
| `src/app.js` | 已有 | `buildApp`（装配 `workerPreflight` 服务并注入 `createTopicRoutes`） | `test/worker-preflight.test.js`、`test/topics.test.js` |
| `src/routes/topics.js` | 已有 | `registerAdmin`（`GET /admin/worker/preflight`、`POST /admin/worker/preflight/refresh`）、`registerWorker`（`POST /internal/worker/heartbeat` 扩展、新增 `POST /internal/worker/preflight/claim`、`POST /internal/worker/preflight/result`） | `test/worker-preflight.test.js`、`test/topics.test.js` |
| `src/views/admin-topics.js` | 已有 | `RUNNER_PREFLIGHT_NAME`（拟导出）、`preflightBlock`、`workerPanel`、`runnerSelect`、`topicsAdminPage`、`topicAdminPage`、`reportReviewPage` | `test/views.test.js` |
| `public/js/admin.js` | 已有 | Runner 下拉变更触发查询与轮询、执行器面板手工刷新表单异步增强 | `test/views.test.js` |
| `public/css/admin.css` | 已有 | `.worker-preflight-form`、`.worker-preflight-status`、`.runner-quota-result` 样式 | `test/views.test.js` |
| `discuss/worker.py` | 已有 | `VERSION`、`Worker.heartbeat`、`Worker.main`、`Worker.run_preflight`、`Worker.run_interpretation_preflight`、`merge_preflight_snapshot`；拟新增 `Worker.process_preflight_job`、`Worker.run_manual_runner_preflight`、`Worker.run_manual_discussion_preflight` | `discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js`、`test/interpretation.test.js` |
| `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` | 实施期同步 | 版本升位与手册同步（非本方案 PR 改动） | `scripts/check-pre-merge.mjs` |

### 4.2 数据流与状态持久化契约

```mermaid
sequenceDiagram
  participant Admin as 后台页面 (admin.js / 表单)
  participant Site as 站点服务 (topics.js / worker-preflight.js)
  participant Worker as 执行器 (discuss/worker.py)
  participant Script as quota-preflight.sh (aidg)

  Admin->>Site: POST /admin/worker/preflight/refresh (CSRF + mode/runner|stage)
  Site-->>Admin: 202 { requestId, status: "pending" } (或 303 重定向)
  loop 空闲 3s 轻量轮询
    Worker->>Site: POST /internal/worker/preflight/claim (Bearer + bootId)
    Site-->>Worker: 200 { job: { id, token, generation, mode, ... } }
  end
  Worker->>Script: 单次定向/阶段预检 (HOME/.sota-preflight/<run_id>)
  Script-->>Worker: QUOTA_RESULT_FILE + 退出码 (0/1/2/5)
  Worker->>Site: POST /internal/worker/heartbeat (同步更新 worker_status.preflight)
  Worker->>Site: POST /internal/worker/preflight/result (status + preflight)
  Admin->>Site: GET /admin/worker/preflight?requestId=...
  Site-->>Admin: 200 { preflight, request: { status: "completed" } }
```

#### 状态存储契约（无迁移，复用 `meta` 表）
1. **`meta['worker_preflight_refresh']`**（JSON 对象，缺失按空状态处理）：
   - `active`（最多 1 条正在被执行器处理的任务）：`{ id, mode, runner, stage, requestedBy, requestedAt, startedAt, status: 'running', lease: { token, generation, maintenanceGeneration, until, workerBootId } }`。
   - `pending`（最多 1 条待领取任务槽）：`{ id, mode, runner, stage, requestedBy, requestedAt, expiresAt, status: 'pending' }`。当管理员在待领取期间切换下拉或再次发起不同目标时，新请求直接替换旧 `pending`，并将旧任务简要记为 `superseded`（若同 `(mode, runner, stage)` 已在 `pending` 或 `active` 中，则幂等复用既有 `id`）。
   - `last`（最近一条完成/失败/过期/被替代的任务摘要）：`{ id, mode, runner, stage, status: 'completed'|'failed'|'expired'|'superseded', finishedAt, error }`，用于前端轮询精确识别所追踪 `requestId` 的终态。
   - **TTL 与孤儿清理**：`pending.expiresAt` 设为 `requestedAt + 300s`，读取或领取时自动将超时 `pending` 转为 `expired`；`active.lease.until` 设为 `startedAt + 720s`（大于 `PREFLIGHT_TIMEOUT_SEC` 660s）；若执行器崩溃重启并携带新的 `workerBootId` 调用 `claim`，站点自动将不同 `workerBootId` 的旧 `active` 标记为 `failed`（原因 `执行器已重启，预检任务中断`）并放行新任务。
2. **`meta['worker_status']` 扩展（向后兼容）**：
   - 心跳载荷新增可选字段 `preflightProtocol`（新版执行器上报 `1`，旧版执行器缺省视为 `0`）。
   - 若心跳上报的 `preflight` 为对象，站点继续沿用现有 8000 字节裁剪策略；执行器在手工刷新成功后亦保证 `preflight` 仅更新本次检查的提供方且每个 provider 的 `lines` 不超过 8 行、每行不超过 300 字符。

### 4.3 站点服务与路由契约

#### 1. 后台只读查询：`GET /admin/worker/preflight`
- **权限与缓存**：位于 `registerAdmin` 鉴权作用域内（需有效管理员会话），全局 `onSend` 自动附加 `Cache-Control: no-store`。**在 `maintenance` 与 `validation` 维护模式下仍允许管理员只读查询**。
- **查询参数**：可选 `requestId`（合法短标识，非字符串或过长忽略）。
- **响应体（200 JSON）**：
  - `ok: true`
  - `maintenanceMode`: `'normal' | 'maintenance' | 'validation'`
  - `workerOnline`: 布尔值（心跳 5 分钟内有效）
  - `workerCapable`: 布尔值（在线且 `preflightProtocol >= 1`）
  - `workerBusy`: 布尔值（数据库存在 `status = 'discussing'` 议题，或在线心跳 `state` 为 `running` / `waiting`）
  - `workerState`: 字符串（心跳上报状态）
  - `preflight`: 最新 `worker_status.preflight` 快照（若存在则附带服务端按 `Asia/Shanghai` 预格式化的 `atText` 与各 provider 的 `checkedAtText`，避免前端展示时区偏差）
  - `request`: 若传入 `requestId` 且命中 `active` / `pending` / `last` 则返回其脱敏摘要（不含 `lease.token`），否则返回当前活跃或最近任务摘要（无则 `null`）。

#### 2. 后台触发刷新：`POST /admin/worker/preflight/refresh`
- **权限与安全校验**：
  - 复用 `registerAdmin` 的会话检查、`sameOrigin(req)` 校验与 CSRF 校验（支持表单 `_csrf` 与 `fetch` 请求头 `x-csrf-token`）；
  - 挂接轻量速率限制（`createThrottle`，防止短时间误连点反复触发上游探测，超限返回 `429`）。
- **门禁与前置检查**：
  - **维护门禁**：调用 `topics.getMaintenanceGate()`，当 `gate.mode !== 'normal'` 时一律拒绝并按 `maintenance` / `validation` 返回 `503`（不写入 `meta`，不向执行器下发任务）。
  - **执行器状态门禁**：若执行器未收到心跳或已离线、未声明 `preflightProtocol >= 1`（提示执行器需升级）、或当前正忙于议题讨论/翻译解读（`workerBusy` 为真），拒绝新增任务并返回 `409`，JSON 响应同时附带最新 `preflight` 快照供前端保留展示。
  - **入参白名单校验**：
    - `mode` 仅接受 `'runner'` 或 `'discussion'`（默认 `'discussion'`）；
    - `mode === 'runner'`：`runner` 必须在 `RUNNER_TYPES`（`['claude', 'codex', 'agy', 'opencode']`）内，且必须实时通过 `resolveInterpretationRunners({ discussionModels, worker })` 核验为 `enabled === true`；不可用时返回 `409` 并带出 `reason`；
    - `mode === 'discussion'`：`stage` 仅接受 `'council'`、`'write'`、`'final'`（缺省为 `'council'`）；
    - 未传递、非法类型或越界参数返回 `400`。
- **响应协商与审计**：
  - 成功入队或幂等合并后写入审计日志 `store.audit(actor, 'worker.preflight.refresh', target, { mode, runner, stage, requestId })`；
  - 若请求头 `Accept` 显式偏好 `application/json`（由 `public/js/admin.js` 发起）：直接返回 JSON（`202` `{ ok: true, request, preflight }`，或上述 `400/409/429/503` `{ ok: false, error, preflight }`），不在路由层向外抛 `UserError` 以免被 `setErrorHandler` 转为 303；
  - 若为普通浏览器表单提交（无 JS 降级路径）：设置 flash 提示并 `303` 重定向回校验白名单后的站内后台路径（`returnTo`，仅允许 `/admin/...` 路径前缀，默认 `/admin/topics`）。

#### 3. 执行器领取任务：`POST /internal/worker/preflight/claim`
- 沿用 `/internal/worker/*` 的 `config.workerToken` Bearer 恒定时间认证与 `workerAuthLimiter`（20 次/15 分钟）。
- 入参：`{ protocol: 1, bootId }`。`protocol` 非整数 `< 1` 返回 `409`；在 `db.tx` 事务内执行：
  1. 若 `gate.mode !== 'normal'`，直接返回 `{ job: null }`；
  2. 若存在 `status = 'discussing'` 的议题，直接返回 `{ job: null }`；
  3. 清理过期 `pending`；若 `workerBootId` 变更则作废残留孤儿 `active`；若仍有有效未过期 `active`，返回 `{ job: null }`；
  4. 若无 `pending`，返回 `{ job: null }`；
  5. 若 `pending.mode === 'runner'`，领取时再次调用 `resolveInterpretationRunners` 核验目标 Runner 仍启用，若已失效则将任务记为 `failed` 并返回 `{ job: null }`；
  6. 原子将 `pending` 提升为 `active`，生成随机 `token`、`generation` 并绑定当前 `gate.maintenanceGeneration`，按模式组装下发上下文：
     - `runner` 模式：`{ id, token, generation, mode: 'runner', runner: option.binding }`；
     - `discussion` 模式：`{ id, token, generation, mode: 'discussion', stage, modelConfig: discussionModels.active() }`。

#### 4. 执行器上报结果：`POST /internal/worker/preflight/result`
- 沿用 Bearer 令牌认证；在 `db.tx` 事务内执行：
  1. 校验 `gate.mode === 'normal'`（否则返回 `503`）；
  2. 校验 `active` 存在、`active.id === body.id`、恒定时间比对 `active.lease.token === body.token`、`body.generation === active.lease.generation`、`active.lease.maintenanceGeneration === gate.maintenanceGeneration` 且租约未过期（任一不符返回 `409`）；
  3. 仅允许 `status` 为 `'completed'` 或 `'failed'`；更新 `last` 摘要并清空 `active`；
  4. 当 `status === 'completed'` 且 `body.preflight` 为有效对象时，经白名单字段清洗（仅保留 `at`、`stage`、`code`、`conclusion`、`providers` 中的合法结构与长度上限）并复用与心跳一致的 8000 字节保护同步写入 `worker_status.preflight`，确保前端收到 `completed` 终态时 `worker_status` 已同步就绪。

### 4.4 执行器按需定向预检设计（`discuss/worker.py`）

1. **心跳能力与空闲轻量轮询**：
   - `Worker.__init__` 生成进程级唯一 `self.boot_id`（`secrets.token_hex(8)`），并在 `heartbeat()` 中上报 `"preflightProtocol": 1`；对 `self.preflight` 的读写使用 `self.lock`（或原子引用替换）防止心跳线程读取到半更新快照。
   - `main()` 空闲等待期间将原单次 `time.sleep(POLL_SEC)` 拆分为按 `PREFLIGHT_POLL_SEC`（默认 3 秒，支持环境变量 `WORKER_PREFLIGHT_POLL_SEC` 便于测试快速驱动）分片休眠：每个分片优先检查 `restart_reason()` 与 `process_preflight_job()`，同时保持 `process_model_job()` 与 `/internal/worker/claim` 仍按原 `POLL_SEC = 30` 周期执行，不改变现有自动预检与议题领取节奏。
   - 若旧版站点对 `/internal/worker/preflight/claim` 返回 `404`，记录一次日志后跳过并回退到常规 30 秒间隔，保证升级窗口向后兼容。
2. **并发与目录隔离不变量**：
   - 仅在主线程空闲（`self.topic is None`）且通过 `check_shared_ready()`（确认无未回收 cgroup 与启动器可用）后领取手工预检；
   - 执行期间仅短暂设置 `self.state, self.message = "checking", "按需检查模型额度"`（不写 `busy.json`，不修改 `self.topic`、`self.model_config`、`self.seats_file`、`self.active_balance_file`、`self.active_opencode_balance_file`）；
   - 每个手工任务分配独立随机目录 `HOME/.sota-preflight/<run_id>`，全部写入/读取/删除通过 `safe_mkdirs`/`safe_write`/`safe_read`/`safe_unlink` 锚定 `HOME_FD`（`O_NOFOLLOW`），在 `finally` 中清理临时余额文件与整个子目录。
3. **单次定向预检复用（`runner` 模式）**：
   - 从现有 `run_interpretation_preflight` 抽取单次预检核心辅助（自动路径改为循环调用该核心，保留原有等待重试与报错语义零变动）；
   - 手工 `runner` 模式复用全部安全与契约校验（模型用户边界检查 CLI、`interpretation_agent_command` + `standalone_opencode`、`quota_child_env()`、`_interpretation_compat_route` 本地权威路由核验、`_interpretation_balance_payload` 无密钥余额消毒与 `_balance_fingerprint` 正向核验、`build_interpretation_seats_config`、`parse_preflight_verdict` 范围与机型覆盖核验、`merge_preflight_snapshot`）；
   - **单次不休眠原则**：脚本退出码 `0` / `1` / `2`（或兼容路由余额查询判定耗尽写回 `level=2`）均合并到 `self.preflight`（`stage='manual:interpret'`）并立即以 `status='completed'` 上报，不调用 `sleep_until` 等待重置；退出码 `5`（超时/未完成）或脚本/路由/环境异常则以 `status='failed'` 上报脱敏摘要，不污染其他已缓存的提供方记录。
4. **阶段范围预检（`discussion` 模式）**：
   - 根据站点下发的 `stage` 与 `modelConfig` 计算检查范围：
     - `council`：映射讨论阶段 `r1`，包含 `host` 与 `council.seats` 涉及的 Runner（protocol 1 时保持全量默认行为）；
     - `write`：映射执笔阶段 `draft`，仅包含 `host` 涉及的 Runner（通常为 `claude`）；
     - `final`：映射终审阶段 `final`，包含 `host` 与 `finalReview` 涉及的 Runner；
   - 无论环境变量 `PREFLIGHT_SCOPED` 是否开启，手工 `discussion` 预检按上述映射显式传递 `--providers`（protocol 1 `council` 除外），同时不改变自动预检 `preflight_scope` 的现有行为；
   - 根据下发 `modelConfig` 在隔离临时目录生成 `seats.json` 与只读 `MODEL_CONFIG_DIR` 快照，兼容路由同样经消毒余额快照传递并在 `finally` 清理；退出码 `0/1/2` 合并入 `self.preflight`（`stage=f"manual:{stage}"`）并上报 `completed`，退出码 `5` 或范围/环境错误上报 `failed`。
5. **结果与心跳回写顺序**：
   - 任务结束后先加锁更新 `self.preflight`，立即主动调用一次 `self.heartbeat()` 刷新 `worker_status`，随后调用 `POST /internal/worker/preflight/result` 上报结果（站点若因维护模式或代际变化返回 `409`/`503`，仅记日志不中断主循环）。

### 4.5 后台视图与前端交互设计

#### 1. 服务端模板渲染（`src/views/admin-topics.js`）
- 导出映射 `RUNNER_PREFLIGHT_NAME = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' }`，统一后台 Runner 类型与 `preflight.providers` 键名对应关系。
- **`runnerSelect(options, selected = '', extra = {})`**：
  - 保持前两个参数签名完全向后兼容；可选第三参数接收 `{ preflight, csrf, worker, maintenanceMode }`。
  - 对每个启用的 `<option>`，从 `preflight?.providers?.[RUNNER_PREFLIGHT_NAME[o.runnerType]]` 读取缓存状态，在展示文案末尾附加简要额度状态（如 `· ✅ 可用`、`· ⚠️ 有风险`、`· ⛔ 不可用`、`· 未检查`），同时附带 `data-runner-label` 供前端脚本更新。
  - 在 `<select>` 下方渲染专用展示容器 `<div class="runner-quota-result" data-runner-quota-result aria-live="polite">`：
    - 若存在预选（如失败重排默认沿用原 Runner），服务端直接渲染该 Runner 的最新缓存额度检查结果（检查时间、状态标签与明细列表）；
    - 在 `<select>` 上挂载 `data-runner-quota-select`、`data-refresh-url="/admin/worker/preflight/refresh"`、`data-status-url="/admin/worker/preflight"` 等纯数据属性，供 `admin.js` 读取。
- **`workerPanel(w, opts = {})`**：
  - 保持单参调用兼容；可选第二参数接收 `{ csrf, preflightRefresh, maintenanceMode, returnTo }`（在 `topicsAdminPage` 与 `reportReviewPage` 传入）。
  - 在 `dl.worker-check` 的 `preflightBlock(w.preflight)` 下方增加独立操作区 `.worker-preflight-actions`：
    - 当提供 `csrf` 时渲染标准 POST 表单（`action="/admin/worker/preflight/refresh"`，`csrfField(csrf)`，隐藏域 `mode="discussion"` 与 `returnTo`），内含阶段范围 `<select name="stage">`（`研讨全席`、`执笔与修订`、`定稿与终审`）与「手工刷新额度」提交按钮及状态反馈区 `[data-preflight-status]`；
    - 当执行器离线、正在执行任务、尚未支持 `preflightProtocol >= 1` 或处于 `maintenance`/`validation` 维护模式时，禁用提交按钮并在表单旁渲染明确原因提示（仍完整保留已有 `preflightBlock` 缓存快照）；
    - 为 `workerPanel` 与 `topicAdminPage` 中渲染的 `preflightBlock` 容器补充稳定定位属性 `data-preflight-block`，便于刷新后整体安全替换其内部节点。

#### 2. 前端渐进增强（`public/js/admin.js` & `public/css/admin.css`）
- **CSP 与安全编码红线**：全部逻辑写在既有外链脚本 `public/js/admin.js` 中，零内联脚本、零内联事件属性；所有动态文案、时间、状态、明细均通过 `document.createElement` + `textContent` 构建，严禁 `innerHTML` 拼接任何服务端或执行器返回的文本。
- **Runner 下拉切换交互**：
  - 监听 `[data-runner-quota-select]` 的 `change` 事件，从所在表单读取 `[name="_csrf"]`；
  - 每次变更递增客户端请求序号并中止/忽略更早一次的在途轮询，解决快速连续切换 Runner 时的乱序覆盖问题；
  - 选回空项 `""` 时清空结果区提示；选中禁用项时不请求；
  - 选中可用项时：若处于维护模式则仅调用只读 `GET /admin/worker/preflight` 展示缓存快照与提示；正常模式则发送 `POST /admin/worker/preflight/refresh`（`Accept: application/json`，`x-csrf-token` 头 + JSON 体 `{ mode: 'runner', runner }`）；
  - 收到 `202` 后按固定间隔轮询 `GET /admin/worker/preflight?requestId=...`（最长等待 120 秒），收到 `completed` 后用服务端返回的 `atText`、`checkedAtText`、`level`、`label`、`lines` 原位更新 `data-runner-quota-result`、对应 `<option>` 文本以及同页 `[data-preflight-block]`；收到 `409` / `503` / `failed` 时保留展示缓存快照并在状态区清晰提示原因；收到 `401` / 重定向登录时立即停止轮询并提示重新登录；全程不禁用审批/重排表单的提交按钮。
- **「讨论执行器」面板刷新交互**：
  - 监听 `[data-worker-preflight-form]` 的 `submit` 事件并拦截默认提交；
  - 发送 `POST /admin/worker/preflight/refresh`（`mode: 'discussion'`、`stage`），禁用按钮防止连点，进入 `202` 轮询直至终态后原位重建 `[data-preflight-block]` 内容；
  - 若浏览器禁用了 JS，表单保持标准 `POST` 提交与服务端 `303` 重定向 + flash 提示可用。
- **样式适配（`public/css/admin.css`）**：
  - `.worker-preflight-form` 使用 `flex-wrap: wrap` 与 `gap`，适配 375px 窄屏折行不溢出；`.runner-quota-result` 沿用后台现有卡片边框、badge 与字体变量。

### 4.6 异常、并发、权限与兼容性处理矩阵

| 场景 / 异常 | HTTP / 协议处理 | 服务端与执行器动作 | 页面 / 调用方表现 |
|---|---|---|---|
| 未登录 / 会话失效 | `401`（POST）或登录重定向（GET） | 拦截请求，不写状态 | 前端立即停止轮询并提示会话已过期需刷新登录 |
| CSRF 或 Origin 校验失败 | `403` | 拒绝写操作 | 前端提示表单已过期请刷新页面 |
| 维护模式（`maintenance`） | GET `200`；POST `503` | 只读查询放行；写请求与 `claim` 均拦截，不启动模型 | 下拉仅只读展示缓存；面板按钮禁用并提示维护中 |
| 封闭验收模式（`validation`） | GET `200`；POST `503` | 只读查询放行；写请求与 `claim` 均拦截，不干扰白名单验收 | 下拉仅只读展示缓存；面板按钮禁用并提示验收中 |
| 执行器离线（心跳 > 5 分钟或缺失） | `409` | 拒绝入队，返回最新缓存 `preflight` | 提示执行器离线并保留展示最近缓存快照 |
| 执行器正在执行议题（`running`/`waiting`） | `409` | 拒绝入队且 `claim` 返回 `{ job: null }` | 提示当前正忙于议题，待空闲后再刷新，保留展示缓存 |
| 滚动升级错配（旧执行器 / 旧站点） | 站点返回 `409`；执行器遇 `404` 跳过 | 旧执行器（`preflightProtocol < 1`）禁用按钮；新执行器遇旧站点 404 不崩溃 | 页面明确提示执行器版本过旧；自动预检不受影响 |
| 相同目标重复触发 | `202`（幂等合并） | 返回既有 `pending`/`active` 的 `requestId` | 前端继续轮询同一任务，不重复调用脚本 |
| 下拉快速连续切换 Runner | `202`（后发替换 `pending`） | 未被领取的旧 `pending` 标记为 `superseded` | 前端以请求序号丢弃过期轮询响应，只呈现最新目标 |
| 执行器在预检途中崩溃重启 | 下次 `claim` 带新 `bootId` | 旧 `active` 自动标记 `failed`，释放槽位 | 原页面轮询收到 `failed` 并提示重试，不死锁 12 分钟 |
| 脚本超时（退出码 5）或环境错误 | 执行器上报 `failed` | 不覆盖已有其他 provider 快照，清理临时目录 | 前端提示检查未完成/失败摘要，保留原缓存记录 |
| 额度耗尽（退出码 2）或兼容路由余额耗尽 | 执行器上报 `completed` | 合并对应 provider 的 `level=2` 与明细并回写心跳 | 下拉与面板均正确标红展示 `⛔ 不可用` 与重置时间明细 |

---

## 5. 测试与验收

### 5.1 Issue #206 验收条件映射矩阵

| Issue #206 验收条件 | 自动化测试覆盖 | 人工实机核验点 |
|---|---|---|
| 1. 后台审批选择 Runner 后，页面展示该 Runner 的额度检查结果（含检查时间与明细） | `test/views.test.js`（下拉额度标签、预选 SSR、VM 脚本驱动变更/轮询/原位渲染）、`test/worker-preflight.test.js`（`runner` 刷新闭环） | 浏览器切换四家 Runner，确认实时显示检查时间与明细 |
| 2. 「讨论执行器」面板提供手工刷新额度操作，刷新后展示更新后的额度快照 | `test/views.test.js`（面板刷新表单与禁用态）、`test/worker-preflight.test.js`（`discussion` 三档范围）、`test/worker.test.js`（端到端回写） | 在 `/admin/topics` 与 `/admin/reports/:id/review` 触发刷新并核对快照更新时间 |
| 3. 刷新/查询在维护门禁与权限控制下安全执行，不绕过现有闸门 | `test/worker-preflight.test.js`（401/403 CSRF/Origin、503 维护/验收门禁、GET 只读放行、409 租约代际与跨类型防篡改） | 切换维护与验收模式，确认无进程启动且只读展示正常 |
| 4. 翻译解读与讨论两条路径的现有预检回归测试通过 | `discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js`、`test/interpretation.test.js` | 真实四家 CLI 与 `DISCUSSION_GROUP_DIR` 兼容脚本回归 |
| 5. 新增交互/路由回归测试 | `test/worker-preflight.test.js` + `test/views.test.js` + `test/topics.test.js` | 多视口响应式与浏览器无报错核验 |

### 5.2 CI 自动测试项（不依赖真实云凭据或外部网络）
1. **`test/worker-preflight.test.js`（拟新增）**：
   - `createWorkerPreflight` 状态机单测：入队、同目标合并、后发替换 `pending`、300s/720s TTL 过期、`bootId` 变更清理孤儿 `active`、维护代际变更作废租约；
   - 路由与鉴权集成测试：未登录 `401`、无 CSRF/错误 Origin `403`、非法 `mode`/`runner`/`stage` `400`、禁用 Runner `409`、离线/忙碌/旧版执行器 `409`、限流 `429`、`maintenance` 与 `validation` 下 POST 返回 `503` 而 GET 返回 `200`、JSON `202` 与普通表单 `303` 重定向（及 `returnTo` 开放重定向拦截）、结果上报对 `worker_status.preflight` 的原子同步与 8000 字节保护、审计日志 `worker.preflight.refresh` 记录。
2. **`test/views.test.js`（更新）**：
   - `runnerSelect` 渲染各家额度标签、重排预选 SSR 明细、XSS 转义（恶意明细文本/时间字段不被当成 HTML）；
   - `workerPanel` 在在线空闲、离线、忙碌、旧版执行器、维护/验收模式下的按钮与禁用提示；
   - 通过 `node:vm` 沙箱执行 `public/js/admin.js`，验证下拉切换发送 `POST` + `x-csrf-token`、连续切换取消旧轮询、`completed` 后原位更新 DOM 与 `<option>`、维护模式降级只读 GET、会话失效停止轮询、CSP 合规（无内联脚本/事件属性）。
3. **执行器 Python 单测（`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`）**：
   - 单 Runner 单次预检覆盖 `claude`（原生与兼容路由）、`codex`、`agy`、`opencode`：验证退出码 `0/1/2` 均更新 `self.preflight` 且不调用 `sleep_until`、退出码 `5` 与认证/路由错误返回 `failed` 且不污染其余缓存、兼容路由无密钥余额消毒与 `_balance_fingerprint` 核验照常生效；
   - 讨论阶段范围手工预检覆盖 `council` / `write` / `final` 三档映射与显式 `--providers` 传参，验证不修改 `self.topic`、`self.model_config`、`busy.json` 与 `debates/`；
   - 验证 `HOME/.sota-preflight/<run_id>` 隔离写入与 `finally` 清理、旧站点 404 优雅跳过、心跳 `preflightProtocol: 1` 上报与线程锁安全。
4. **端到端与现有回归（`test/worker.test.js`、`test/interpretation.test.js`、`test/topics.test.js`）**：
   - 保留现有翻译解读与讨论两条自动预检全流程回归测试全绿；
   - 新增真实 Fastify + Python `Worker` 子进程闭环：触发 `runner` 与 `discussion` 手工刷新 → 假 `quota-preflight.sh` 执行 → 回写 `worker_status.preflight` → `GET /admin/worker/preflight` 与审批页刷新断言结果可见。
5. **全量 CI 门禁命令**：`npm test`、`npm run check:sensitive`、`npm run check:pre-merge`（若配置 `DISCUSSION_GROUP_DIR` 则同步运行跨仓兼容测试）。

### 5.3 合并前人工实机核验项
1. **UID 隔离实机环境核验**：在带真实 `aidg-worker` / `aidg` 异 UID、cgroup v2 与 `HOME`（`2770`）的隔离环境中运行手工刷新，确认 `HOME/.sota-preflight/<run_id>` 跨 UID 读写成功且执行后无目录/余额文件与 cgroup 残留，`debates/` 编号不受影响。
2. **真实四家 CLI 实机探测核验**：依次在后台审批下拉选中 Claude（含原生与兼容路由）、Codex、Antigravity、OpenCode v2 并在「讨论执行器」面板触发 `council` / `write` / `final` 刷新，核对页面展示的检查时间、百分比/余额与明细和宿主机真实输出一致。
3. **Headless Chrome / 浏览器多视口核验**：在 1440px、1024px、720px、375px 四个视口检查 `/admin/topics`、`/admin/topics/:id`、`/admin/reports/:id/review`，确认无水平溢出、无控制台错误、无 CSP 违规告警。
4. **维护门禁与滚动升级核验**：实机切换 `maintenance` / `validation` 模式验证只读可读、写接口被拒且无探测进程启动；验证站点先升级、执行器后升级时的提示降级与自动预检正常。

---

## 6. 风险与回滚

### 6.1 风险与缓解
- **高频点击放大上游探测消耗**：通过后台 `createThrottle` 限流、同目标幂等合并、单待办槽位与仅空闲单次执行控制并发与频次。
- **跨 UID 共享目录或符号链接风险**：复用经过验证的 `HOME_FD` + `O_NOFOLLOW` + `st_nlink == 1` 安全原语，禁止落地 `debates/` 或 `/tmp`，并在隔离集成环境下实机核验。
- **长耗时手工预检延迟新议题领取**：手工预检最多执行一次且禁用 `sleep_until` 重试；前端与租约均设有超时收口，保障完成后立即恢复 `idle` 领取队列任务。
- **站点与执行器不同步部署**：通过心跳 `preflightProtocol` 能力协商与执行器侧 404 静默降级实现双向向后兼容。

### 6.2 回滚边界
- 本方案**无 SQLite schema 迁移**，也不改变 `scripts/quota-preflight.sh` 与现有自动预检路径；
- 站点与执行器可各自独立回退到上一版本，旧版会直接忽略 `meta['worker_preflight_refresh']` 与新增心跳字段 `preflightProtocol`；
- 如需彻底清理残留状态数据，仅需在数据库执行 `DELETE FROM meta WHERE key = 'worker_preflight_refresh'` 即可，零数据破坏风险。

### 6.3 需维护者确认的假设与决策点
1. **忙碌执行器的处理策略**：当执行器正在讨论或解读议题（`running`/`waiting`）时，手工刷新返回 `409` 并提示待空闲后再试（同时保留展示缓存快照），不排长队等待数十分钟，以避免长期挂起与过时触发。
2. **封闭验收模式（`validation`）下的刷新门禁**：与 `discussion-models.js` 现有刷新门禁一致，`validation` 模式与 `maintenance` 模式均阻止主动触发新刷新（`503`），同时允许只读查询 `GET /admin/worker/preflight` 与页面缓存展示。
3. **「讨论执行器」面板的阶段范围交互形态**：建议在刷新按钮旁提供紧凑的阶段范围选择（默认 `研讨全席`，可选 `执笔与修订`、`定稿与终审`），以完整覆盖 Issue「讨论为阶段范围」需求；如希望界面更极简，可只保留默认 `研讨全席` 单按钮，后端契约无需变更。
4. **空闲轻量轮询间隔**：执行器空闲时按 3 秒间隔轻量查询 `/internal/worker/preflight/claim`（议题领取与模型配置校验仍维持 30 秒），以保证后台交互的即时体验。

---

## 7. 实施顺序

本需求涉及站点服务与路由、Python 执行器、后台视图与前端交互 3 个独立子系统，预计总代码与测试改动约 800–1,000 行。建议拆分为 **2 个可独立合入、各自可测的小 Code PR**（若维护者希望单 PR 交付，亦可按同一顺序分步提交）：

1. **Code PR 1（目标 ≤ 550 行）：后端刷新状态机 + 执行器按需定向预检**
   - 新增 `src/services/worker-preflight.js`，在 `src/app.js` 与 `src/routes/topics.js` 接入 4 个端点及心跳 `preflightProtocol` 兼容解析；
   - 更新 `discuss/worker.py`：抽取单次预检核心，实现 `process_preflight_job`、`run_manual_runner_preflight`、`run_manual_discussion_preflight`、空闲轻量轮询与心跳先行回写，并将 `worker.py` `VERSION` 升至 `1.15.0`；
   - 补齐 `test/worker-preflight.test.js`、`discuss/test_worker.py`、`discuss/test_preflight_scope.py`、`discuss/test_interpretation.py`、`test/worker.test.js` 回归与端到端测试。
2. **Code PR 2（目标 ≤ 450 行）：后台视图交互 + 文档与版本同步**
   - 更新 `src/views/admin-topics.js`（`runnerSelect`、`workerPanel` 与页面装配）、`public/js/admin.js`（下拉自动查询、面板刷新与竞态安全的轮询更新）、`public/css/admin.css`；
   - 补齐 `test/views.test.js`（含 `node:vm` 交互脚本单测）与 `test/interpretation.test.js` 回归断言；
   - 同步更新 `docs/discussion-worker.md`，并按合入时 `main` 基线执行版本升位（向下兼容功能新增升 minor：`v1.58.4 → v1.59.0`），同步 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md` 并通过 `npm run check:pre-merge` 与 `npm run check:sensitive`。

---

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

以下局部实现细节不影响对外契约与架构边界，交由代码阶段结合单元测试与浏览器实测直接确定：
- `src/services/worker-preflight.js` 内部状态归一化、过期清理与日志详情精简辅助函数的具体签名与拆分；
- `discuss/worker.py` 中单次预检上下文对象封装及与 `run_interpretation_preflight` / `run_preflight` 共享辅助函数的内部命名；
- `POST /admin/worker/preflight/refresh` 限流具体配额与窗口（如每 5 分钟 10 次）以及前端轮询间隔（如 2 秒）与最大等待时长（如 120 秒）的调优；
- `public/css/admin.css` 中刷新区、阶段选择框与 `.runner-quota-result` 卡片的具体间距、圆角与折行样式细节；
- 非核心状态提示语措辞（如正在查询中、超时提示、重试提示）以及 `meta['worker_preflight_refresh']` 是否保留超过 1 条最近终态记录（默认仅保留 `last` 单条）。
