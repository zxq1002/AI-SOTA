# 讨论组第四轮续做增量复核、针对性补证与送审一致性检查（一期）方案设计

> 版本 v1.83.1 · 更新日期 2026-12-26 · 状态：待实施
> 关联议题：Relates to #324 · 关联文档：[议题申请与讨论执行器](../discussion-worker.md) · [安全与敏感信息](../security.md)

## 1. 问题与目标

### 1.1 现状与痛点

当前 `discuss/worker.py`（执行器 `v1.17.0`）已支持第 4 轮续做前修订（`resume-r4`）、跨章节口径核对（`sota/cross-check.md`）、首轮 Exa 受控资料核验（`ResearchSession`）以及 32 KiB 派发前体量检查（`council_context_problem`）。但在实际多轮复审与第 4 轮续做中仍存在三类影响单次修订收敛质量的痛点：

1. **第 4 轮续做缺乏增量复核优先级**：首次进入 `r4` 与经过 `resume-r4` 修订后的 `r4` 续做沿用同一份通用复审模板，席位在续做时容易脱离历史阻塞闭环与本次变更主线，或把非实质风格偏好升级为阻塞；同时缺少对「新增阻塞须给依据与实质影响」的显式要求。
2. **争议命题修订易发生无据外推与受控检索断档**：修订阶段（`rev2`/`rev3`/`rev4`/`resume-r4`）尚未接入首轮已有的受控 Exa 检索会话（`ResearchSession`），修订方在遇到外部事实争议时缺乏统一的一手来源快照与轮次上限约束，容易出现「平台支持两种认证 → 推断某具体接口可任选」「资料未提及 → 推断免除要求」等外推错误，且离线任务缺少显式程序侧断网门禁。
3. **送审前缺少确定性一致性校验，材料压缩易丢限定条件**：派发前 hook（`council_context_problem`）目前仅检查 32 KiB 总字节数，`check_resume_revision` 仅检查路径一致、非空与固定条文锚点；缺阻塞处置映射、引用越界或原文摘录不符、误引旧轮次工作稿路径/版本标记、以及压缩正文时丢失限定条件或导致摘要/比较表/正文冲突等问题，往往要到席位跑完一整轮甚至终审才暴露。

### 1.2 可量化成功标准

- **复核模式清晰区分且门禁零放宽**：单测验证首次 `r4`（全面复审）与续做 `r4`（增量复核）的提示与任务书差异；续做中强席位即使缺少依据说明投出 `REVISE`/`REJECT`/`BLOCK`，程序仍 100% 保留并补记真实否决，不放行。
- **定向补证受控且有界**：修订阶段复用现有 `ResearchSession` 访问限制（仅公网 HTTPS、禁重定向、无凭据泄露、失败不写快照），单阶段受控检索预算收紧至覆盖普通争议最多 2 轮定向补证（默认搜索/抓取上限各 4 次，同 URL 复用缓存）；离线任务程序层零联网、零签发短效检索凭据。
- **送审前校验全覆盖且零静默截断**：32 KiB 总预算与「阻塞映射、原文/快照定位、旧版引用」确定性校验覆盖 `resume-r4` 结束与 `council-run.sh` 派发前两个关口；发现问题先返回具体清单要求纠正，无法纠正给出明确原因并阻断，绝不自动截断任何送审文件或关键证据。
- **兼容性与终审完整度 100% 保持**：历史缺字段讨论目录安全降级不误阻断；摘要/比较表/正文冲突与重大新异议具备完整回归用例；Codex 独立终审继续完整读取全部必读材料并保持原 SHA-256 与逐项异议对账规则。

## 2. 范围与非目标

### 2.1 本期范围

1. **常规修订、`resume-r4` 与复核材料编排调整**（仅改动站点侧执行器 `discuss/worker.py`）：
   - 区分首次 `r4` 全面审查与续做 `r4` 增量复核（优先核查历史阻塞闭环、本次变更及跨章节关联段落，保留全文重大问题审查权）。
   - 明确新增阻塞须说明依据与实质影响、新发现重大错误可阻塞、一般偏好列建议；同时锁定「缺少说明不能让程序忽略真实否决」的刚性不变量。
2. **争议命题定向补证、反外推规则与修订阶段受控检索**：
   - 在常规修订（`rev2`/`rev3`/`rev4`）与 `resume-r4` 提示词中固化「先查直接一手原文 → 记录版本、位置、支持范围和未核实项 → 同步正文、`sota/research.md` 与送审材料」闭环，明确禁止平台到具体接口外推与资料未提及推出免除要求，能补证则限定至具体产品/接口，无法补证则收窄结论或保留核心阻塞。
   - 明确普通争议最多两轮定向补证、已有充分证据即停止；复用现有 `ResearchSession` / 回环代理 `/_research/{search,fetch}` / `guard_bash_input` 访问限制，向非离线修订阶段开放收紧预算的受控检索；抓取失败如实报错且不编造核验状态；离线任务在程序层与提示层双重禁网。
3. **送审前一致性检查与压缩保护**：
   - 沿用现有 32 KiB（`COUNCIL_CONTEXT_BYTES`）总预算，在送审前（`check_resume_revision` 与 `council_context_problem`）执行确定性程序校验，覆盖未闭环阻塞映射、本地/快照定位与显式逐字摘录原文一致性、当前工作稿与版本号一致性、32 KiB 预算；问题先交宿主纠正，无法纠正报具体原因，绝不静默截断关键证据。
   - 明确区分「程序校验」与「语义核对」边界；将「比较表」与限定条件同步纳入跨章节口径核对（`sota/cross-check.md`）、材料压缩保护及 Codex 终审 `request.md`。
4. **文档、测试与版本同步**（实施阶段完成）：
   - 补充 `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py` 及 `test/worker.test.js` 合成样例测试。
   - 同步 `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` 与 `discuss/worker.py` 的 `VERSION`（实施 PR 升 minor 至站点 `v1.84.0`、执行器 `1.18.0`）。

### 2.2 明确非目标与红线

- **不修改队列与站点业务接口**：不改 `src/services/topics.js`、`src/routes/topics.js`、数据库 schema 或后台页面（不新增 `topics` 表字段）。
- **不新增评审或模型调用**：不增加额外 Council 轮次、不新增独立裁判模型、不增加 Codex 终审次数。
- **不依赖后续账本**：不引入独立命题账本或跨议题知识库，仅复用现有 `sota/research.md`、`sota/cross-check.md`、`sota/rN-{body,evidence,brief}.md`、`sota/sources/<sha256>.md`、`sota/stages/*.json` 与私有 `objections` 账本。
- **不修改外部讨论组仓库与模型路由**：不改 `AI-Discussion-Group` 代码、`discuss/discussion-group.lock`（维持 `5b228194e990cb848513e4eb55d771062977d825`）、`discuss/claude-routes.default.json`、席位投票权重、法定人数、票源校验、必需交付或 Codex 终审材料交付规则。
- **不触碰研发流水线控制面与部署回滚命令**：不改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`、`deploy/`。
- **与 #322（首轮站内检索）明确分离**：本期不接入站内已发布报告检索或 `/mcp/reports`，不改动 `r1` 站内检索路径；合入代码 PR 前须核对双方在 `discuss/worker.py` 共用函数（`VERSION`、`ResearchSession`、`build_prompt`、`run_claude`、`guard_bash_input`）上的并发改动并避免冲突。
- **仅使用合成样例**：测试与文档严禁包含真实报告正文、生产运行目录或任何敏感凭据。

## 3. 现状与约束

### 3.1 相关模块与当前数据流

```mermaid
flowchart LR
  S["rev3 / 历史 r4 阻塞 / 终审全员复审"] --> RR["resume-r4<br/>(修订工作稿 + 准备 r4 三件套)"]
  RR --> CRR["Worker.check_resume_revision<br/>(调度器侧 O_NOFOLLOW 程序校验)"]
  CRR -->|不通过: 带原因重试一次| RR
  CRR -->|通过| R4["r4 阶段宿主会话"]
  R4 --> HOOK["guard_bash_input<br/>council_context_problem (派发前校验)"]
  HOOK -->|deny: 具体原因要求先纠正| R4
  HOOK -->|放行| ENTRY["scripts/council-run.sh<br/>(五席 + 互评 + verdict.json)"]
  ENTRY --> CHK["Worker.check_review<br/>(强席补记 + 普通异议入账 + 法定人数)"]
  CHK --> FIN["final + Codex 独立终审<br/>(读取完整材料与 SHA-256 对账)"]
```

- **续做触发契约（站点 → 执行器，只读消费）**：`src/services/topics.js` 的 `requeue()` 与 `resumeGuidance()` 向执行器透传 `topic.resumeGuidance`（含 `id`、`queuedAt`、`note`、`stage`、`review`、`revise`、`legacy`、`previousFinalQueuedAt`）；若终审返回 `REQUIRES_COUNCIL: true`，`Worker.run_topic()` 合并出 `{"stage": "r4", "revise": True, "finalReview": seq}`。`Worker.prepare_r4_resume()` 在进入 `r4` 前执行一次 `resume-r4`（若 `legacy=True` 则先读取旧 `r4` 判定回填 `revise`），完成后由 `check_resume_revision()` 校验产物并写入私有标记 `STATE_DIR/r4-resume-<hash>.json`。
- **受控检索契约（现有 `r1` Exa 链路）**：`run_claude()` 仅在 `stage == "r1" and EXA_API_KEY` 时启动 `ResearchSession`，将短效随机令牌写入 `host-keys/<hex>.research`（`0640`），通过 `LoopbackProxy._dispatch_research` 响应 `/_research/{search,fetch}`。`guard_bash_input()` 默认向所有 Bash 命令前置 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE`，仅对规范单条 `worker.py --research search|fetch <arg>` 保留访问。抓取结果经 `public_source_url()`、`NoResearchRedirect` 校验后以 `sota/sources/<sha256>.md` 落盘；终审经 `research_snapshot_excerpts()` 提取引用片段附入 `sources.md`。
- **材料预算与校验现状**：`COUNCIL_CONTEXT_BYTES = 32 * 1024`。`guard_bash_input` 运行在模型用户（`AGENT_USER`）的 `PreToolUse` hook 子进程中，仅可读取讨论目录文件，不能访问调度器私有 `STATE_DIR`；`check_resume_revision` 与 `check_review` 运行在调度器进程（`aidg-worker`）中，通过固定 `HOME_FD` 与逐级 `O_NOFOLLOW` 的 `safe_read` 读取讨论目录并可访问私有异议账本与终审记录。

### 3.2 兼容性、安全边界与部署限制

- **历史任务兼容**：旧议题可能缺少 `sota/research.md`、`sota/cross-check.md`、`objections.json`、`verdict.json` 新字段、`reportType` 或标准文首版本号行；所有新增程序校验必须对缺失的历史字段安全降级，不得阻断历史在途议题续做。
- **信任与隔离边界**：
  - `EXA_API_KEY` 保留在 `_WORKER_ONLY_ENV`，绝不进入模型子进程、CLI 参数或 `--settings`；短效检索令牌在 `run_claude` 的 `finally` 块内随 `research.closed.set()`、`with research.lock: pass` 与文件删除立即失效。
  - `guard_bash_input` 属于非交互防误用护栏，而非安全沙箱；调度器侧 `check_resume_revision`、`check_review`、`final_pass_blocked` 与 Codex 终审材料构建仍全部经 `safe_read` 与私有状态目录执行，保持既有 UID / cgroup / `O_NOFOLLOW` 安全边界。
  - 离线任务禁止联网：程序层通过不创建 `ResearchSession` 与 hook 拒绝 `--research` 保证执行器侧零出站请求；同时在提示词中明确禁止宿主调用内置联网工具（模型自身内置 `WebSearch`/`WebFetch` 仍属受信任宿主边界，不在本期引入未经 `check-claude-hook.py` 实机验证的新 CLI 权限参数）。
- **部署与合并限制**：改动涉及执行器 `discuss/worker.py`，代码 PR 须人工合并并在真实部署环境使用合成议题完成验收；不改变现有维护模式、零在途发布与部署回滚命令。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 常量 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `discuss/worker.py` | `VERSION`、`STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt`、`review_request` | `discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `ResearchSession`、`LoopbackProxy._dispatch_research`、`guard_bash_input`、`run_claude` | `discuss/test_research_exa.py`、`discuss/test_worker.py` |
| 已有（修改） | `discuss/worker.py` | `council_context_problem`、`Worker.run_stage`、`Worker.check_resume_revision` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| 拟新增（辅助函数/常量） | `discuss/worker.py` | `REVISION_RESEARCH_STAGES`、`REVISION_RESEARCH_MAX_SEARCH`、`REVISION_RESEARCH_MAX_FETCH`、`is_r4_resume_review`、`is_offline_topic`、`collect_pending_blockers`、`validate_council_materials`、`format_material_problems` | `discuss/test_worker.py`、`discuss/test_research_exa.py` |
| 已有（只读复用，不修改） | `discuss/worker.py` | `COUNCIL_CONTEXT_BYTES`、`SNAPSHOT_REF`、`public_source_url`、`NoResearchRedirect`、`canonical_research_command`、`research_snapshot_excerpts`、`check_locked_clauses`、`check_review`、`check_review_result`、`missing_strong_objections`、`final_pass_blocked`、`review_materials` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`discuss/test_discussion_compat.py` |
| 已有（只读参照，不修改） | `src/services/topics.js` | `requeue`、`resumeGuidance`、`lastInterruption` | `test/worker.test.js` |
| 已有（更新用例） | `discuss/test_worker.py` | 新增首次/续做 `r4` 差异、否决不可忽略、反外推、离线禁网、送审一致性、摘要/比较表/正文冲突与历史缺字段回归测试 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_research_exa.py` | 新增修订阶段受控检索、预算上限（最多两轮）、抓取失败不伪造状态、离线任务不签发令牌测试 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_final_review.py` | 同步 `resume-r4` 合成桩输出阻塞映射，补充摘要/比较表/正文冲突终审要点与终审完整材料回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `test/worker.test.js` | 同步 `FAKE_CLAUDE` 的 `resume-r4` 阻塞映射并补充缺映射先退修再通过的端到端回归 | `npm test`（node:test） |
| 已有（实施 PR 同步文档与版本） | `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` | 补充四轮续做增量复核、修订定向补证与送审一致性说明；同步版本至 `v1.84.0` / worker `1.18.0` | `npm run check:pre-merge`、`npm run check:sensitive` |

### 4.2 改动模块一：首次第四轮全面复审与续做增量复核

1. **模式判定契约（`is_r4_resume_review(topic)`）**：
   - 仅当 `stage == "r4"` 时启用双模式判定；其他复审轮（`r2`/`r3`）始终为全面复审。
   - 当且仅当 `resumeGuidance.stage == "r4"` 且满足以下之一时判定为**续做增量复核**：
     - `resumeGuidance.revise is True`（含 `prepare_r4_resume` 从 `legacy` 旧归档确认实质阻塞后置位）；
     - `resumeGuidance.finalReview` 为正整数（独立终审要求全员复审）。
   - 其余所有 `r4` 场景（首次由 `rev3` 进入 `r4`、无 `resumeGuidance`、或仅为无 `revise` 且无 `finalReview` 的非实质重排）均判定为**首次全面复审**。若仅携带管理员 `note` 且未经过 `resume-r4`，维持全面复审基线并保留原有 `note` 约束，不破坏既有测试语义。
2. **提示词与正式 Task 差异（`build_prompt`）**：
   - **首次 `r4`**：明确标注本轮为「首次第 4 轮全面复审」，要求各席完整核查全文核心结论、证据链、跨章节口径与适用边界。
   - **续做 `r4`**：明确标注本轮为「第 4 轮续做增量复核」，要求宿主在正式 Council Task 前部写明三级复核优先级：
     1. **优先核查历史阻塞闭环**：逐项对照 `r4-brief.md` 阻塞处置映射（历史强席位阻塞、开放普通异议、终审反馈与续做说明执行情况），验证是否已真实闭环；
     2. **核查本次变更与直接关联段落**：对照本次修订改动段落及其关联的摘要、比较表、落地段、实施路线、评级/降级规则与证据限定条件，检查是否因局部修改引入新矛盾或过度外推；
     3. **保留全文重大问题审查权与新增阻塞规范**：各席仍可对全文中**新发现的重大错误**（导致结论失真、核心事实错误、主体自相矛盾或关键前提缺失）投出阻塞票；**新增阻塞须写明具体依据**（送审材料真实 `路径:行号`、冻结条文锚点或一手原文定位）**和实质影响**（说明如何改变结论、选型、排序、准入或可行性）；一般性偏好、措辞润色或非实质改进仅列为建议，不作为阻塞项。
3. **核心不变量：缺少说明绝不能让程序忽略真实否决**：
   - `check_review`、`check_review_result`、`missing_strong_objections`、`verdict_quorum_met`、`final_pass_blocked` 与 `CouncilDispatch.verify` **不做任何基于「是否包含依据说明」的过滤或降级**。
   - 任何席位（尤其是强席位）在续做 `r4` 中投出 `REVISE`/`REJECT`/`BLOCK` 或表决无法解析，即使未按提示写明依据与实质影响，程序仍按现有规则原样补记阻塞项、记录 `quorum_met=False` / `passable=False` 并阻断进入终审（`strategy` 模式下既有 `voting_contract_problems` 同样维持「交付失败、原票保留」）。

### 4.3 改动模块二：争议命题定向补证、反外推约束与修订阶段受控检索

1. **修订阶段受控检索复用评估与落地**：
   - **评估结论**：复用现有 `ResearchSession` + `LoopbackProxy._dispatch_research` + `guard_bash_input` + `sota/sources/<sha256>.md` + `research_snapshot_excerpts` 链路，向修订阶段（`REVISION_RESEARCH_STAGES = ("rev2", "rev3", "rev4", RESUME_REVISION)`）开放受控 Exa 检索是最小且安全的方案：
     - 修订阶段均属 `write` 阶段，不派发 Council 席位，不存在席位继承短效令牌的路径；
     - 所有非规范 Bash 命令继续经 `guard_bash_input` 清除 `SOTA_RESEARCH_URL` / `SOTA_RESEARCH_TOKEN_FILE`，仅规范单条 `worker.py --research search|fetch <arg>` 放行；
     - 完整复用现有 `public_source_url`（仅公开 HTTPS/443、无凭据、拒内网与保留域）、`NoResearchRedirect`、512 KiB 响应上限、20 秒超时、30,000 字符正文上限、SHA-256 快照命名与阶段结束 `finally` 立即吊销凭据及删除临时文件。
   - **有界预算控制（最多两轮定向补证）**：
     - 扩展 `ResearchSession.__init__` 接受可选参数 `max_search`、`max_fetch` 与 `stage_label`：`r1` 保持默认 `12/12` 不变；修订阶段设为 `REVISION_RESEARCH_MAX_SEARCH = 4`、`REVISION_RESEARCH_MAX_FETCH = 4`（按普通争议最多 2 轮定向补证、每轮 1–2 次检索与抓取封顶；同会话重复抓取同 URL 直接命中内存缓存，不重复扣减预算；跨阶段允许直接复用已存在的 `sota/sources/<sha256>.md`）。
     - 预算耗尽或抓取失败时，`ResearchSession.request()` 抛出明确 `ResearchError`（代理返回 HTTP 502 错误 JSON），**绝不写入空快照或伪造核验状态**；未配置 `EXA_API_KEY` 时不创建会话，退回宿主既有获准工具或收窄流程，不报错。
     - `draft`、`r2`、`r3`、`r4`、`final` 仍不创建 `ResearchSession`，与既有测试契约完全一致。
2. **离线任务门禁（`is_offline_topic(topic, wd=None)`）**：
   - 判定依据（确定性、无新表字段）：
     1. 显式任务标志 `topic.get("offline") is True`；
     2. 议题 `title`/`body` 或 `resumeGuidance.note` 中出现明确的离线限定表述（如「离线任务」「仅离线」「纯离线」「禁止联网」「不得联网」「不联网」「限定离线范围」「offline-only」等，排除否定式表述如「非离线」「不限于离线」）；
     3. 已有 `sota/research.md` 中存在结构化离线声明行（如 `研究方式：离线`、`核验方式：离线`、`联网策略：离线`、`适用范围：纯本地`），避免被正文中泛泛提及「离线」二字误触发。
   - 命中离线任务时执行双重拦截：
     - **程序层**：`run_claude()` 在 `r1` 与全部修订阶段均**不创建 `ResearchSession`**、不签发令牌；在 `--settings.env` 写入 `SOTA_OFFLINE_TASK=1`，`guard_bash_input()` 遇到规范 `--research` 命令时直接返回 `deny`（明确告知离线任务禁止联网）。
     - **提示层**：`build_prompt()` 不注入 `--research` 或 `WebSearch`/`WebFetch` 指导，明确声明离线范围禁止联网，外部争议无法凭本地材料核实时只能收窄结论或保留核心阻塞。
3. **反外推规则与三方同步（`STAGE_PROMPTS["revise"]`、`resume-r4`、`build_prompt`）**：
   - **定向补证规程**：面对争议命题，优先查直接一手原文（官方文档、API 规范、仓库发布说明、产品契约），记录**版本号/发布日期、原文具体位置（章节或 `sota/sources/<sha256>.md:行号`）、支持范围（明确限定至具体产品/接口/条件）与未核实项/缺口**。普通争议最多执行 **2 轮**定向补证，取得充分直接一手证据即刻停止；抓取失败须如实记入 `sota/research.md`，不得编造「已核实」。
   - **明确禁止两类外推谬误**：
     - 平台/体系层支持多种机制（例如平台支持认证方式 A 与 B），**不能推出**其下具体产品或具体接口可任选 A/B；有直接证据时须明确限定至对应产品/接口与前置条件；
     - 资料未提及某项要求或限制，**不能推出**「免除该要求」；未提及须标为「资料未说明／待核」，无法补证时必须**收窄结论范围**或**保留核心阻塞**（若该命题支撑核心结论）。
   - **三方同步与跨章节扩展**：补证或收窄后同步更新**正文**（含**摘要、比较表与相关正文段落**）、**`sota/research.md`** 与**送审材料**（`r{n}-body.md`、`r{n}-evidence.md`、`r{n}-brief.md`）；扩展现有跨章节口径核对（`sota/cross-check.md`）与 Codex 终审 `request.md`，将「摘要、比较表（含选型/对比矩阵）和正文之间相互矛盾或丢失限定条件」明确纳入主体自相矛盾核查范围。

### 4.4 改动模块三：送审前一致性检查（程序校验 vs 语义核对）

1. **职责边界划分（显式区分程序校验与语义核对）**：

| 检查项 | 程序校验（`validate_council_materials`，确定性阻断/退修） | 语义核对（宿主自检 + Council 席位 + Codex 终审） |
|---|---|---|
| **32 KiB 总预算** | 沿用 `COUNCIL_CONTEXT_BYTES = 32 * 1024`：`council_context_problem` 校验「命令文本 + 全部 `--context-file`」UTF-8 总字节 ≤ 32 KiB；`check_resume_revision` 校验 `r4-{body,evidence,brief}.md` 合计字节不超过 32 KiB（且预留基本命令空间不足时提示先精简）。超限列出各文件字节数，**严禁程序截断**。 | 宿主在压缩正文与证据摘要时优先保留争议完整段落、限定条件、反例与未核实项，不删除不利证据、不机械截尾。 |
| **缺阻塞映射** | `collect_pending_blockers` 从上一复审轮（`r3` 看 `r2`、首次 `r4` 看 `r3`）或续做 `r4`（上次 `r4` 归档、`r4.json`、`objections.json` 中 `OPEN` 项、`finalReview` 序号）提取待闭环项。存在待闭环项时，校验 `r{n}-brief.md` 必须含对应项标识（强席位名/角色、`OPEN` 异议 ID 前缀或 `final-review/<seq>`）、处置状态词及有效 `路径:行号` 定位。历史缺字段时待闭环集合降级为空，不误阻断。 | 核对处置措施是否实质回应阻塞点、收窄是否充分、驳回理由是否有直接证据支撑。 |
| **原文不符与定位失效** | ① 扫描送审材料与任务文本中的工作区相对路径引用（`sota/...`、`report/...` 带 `:行号` 或 `:首行-末行`），验证目标普通文件存在且 `1 <= start <= end <= 总行数`；② 复用 `SNAPSHOT_REF` 校验引用的 `sota/sources/<64位sha256>.md:行号` 存在、SHA-256 未篡改且行号有效；③ 对显式绑定了本地/快照 `路径:行号` 的逐字短摘录（如 `原文摘录：「…」` / `原文：「…」`），在对应行区间做空白规范化子串比对，明显不匹配报「原文不符」；④ 维持 `check_locked_clauses` 对固定条文锚点的逐字校验。 | 核对转述语义是否准确反映一手原文、是否存在层级外推或沉默免除推断、版本和适用边界是否匹配。 |
| **旧版引用与版本一致** | 确定当前阶段唯一受审工作稿（`r2→draft.json`、`r3→rev2.json`、`r4/resume-r4→rev3.json`）及其文首版本号（复用 `_VERSION_HEAD`）：① 校验 `r{n}-body.md` 文首版本号（若存在）与当前工作稿一致；② 校验 `r{n}-brief.md`、`r{n}-evidence.md`、`sota/cross-check.md` 及任务文本（排除围栏代码块与更新历史节）中的 `report/<file>.md:行号` 现行定位均指向当前工作稿，禁止把旧轮次工作稿（如 `-r1`/`-r2`）误作当前受审稿引用；③ 若 `sota/cross-check.md` 存在，校验其引用的正文行号未越界且 `r{n}-brief.md` 已纳入对照要点。缺历史 `report_file` 或无文首版本行时安全跳过。 | 核对摘要、比较表与正文各章节是否已同步更新口径、改写后的新命题是否错误沿用旧版「已核实」状态。 |

2. **双关口接入与失败/纠正路径**：
   - **关口 A：`Worker.check_resume_revision(wd, result)`（调度器侧，`resume-r4` 结束后、`r4` 启动前）**：
     - 使用 `safe_read`（`O_NOFOLLOW`）与调度器私有 `load_objections_ledger(wd)` / `self.final_council` / `self.topic["resumeGuidance"]` 调用 `validate_council_materials`。
     - 若存在一项或多项确定性问题：`check_resume_revision` 抛出带分类明细（`超限`、`缺阻塞映射`、`原文/定位不符`、`旧版引用`）的 `RuntimeError`；`Worker.run_stage` 捕获后将该具体问题清单保存为本轮 `resume_feedback`，在 `attempt < MAX_ATTEMPTS` 时注入下一次 `resume-r4` 提示词要求**先逐条纠正**；若再次尝试仍无法纠正，则以具体原因中断并上报后台动态，**绝不静默截断，也不带病启动 `r4`**。
   - **关口 B：`council_context_problem(command, cwd)`（`guard_bash_input` hook 侧，`r2`/`r3`/`r4` 派发 `council-run.sh` 前）**：
     - 保持现有 `--check` / `--plan-only` 豁免与裸测试目录（无法定位讨论目录 `wd` 时仅做 32 KiB 预算与引用快照检查）的向后兼容。
     - 当命令可解析出讨论目录 `wd` 与复审阶段（`r2`/`r3`/`r4`，来自 `--archive-dir` 或 `--context-file` 中的 `sota/r{n}-*.md`）时，调用同一共享校验器 `validate_council_materials`（使用只读受限读取并拒绝符号链接/非普通文件，不读取 `STATE_DIR`，改为读取工作区展示副本 `objections.json` 与归档 `verdict.json`）。
     - 若校验失败，hook 返回 `permissionDecision: "deny"` 与逐条具体原因，提示宿主在当前会话内**先纠正再重发**，避免消耗席位额度；绝不静默修改或截断任何送审文件。
   - **终审链路不变性**：`Worker.review_materials()` 与 `Worker.run_review()` 保持读取完整 `final.md`、`diff.patch`、`sources.md`（含 `research.md` 与 `research_snapshot_excerpts`）、`objections.json`、`council.md` 与 `request.md`，不因前端送审精简而缩减终审材料范围。

## 5. 测试与验收

### 5.1 验收条件与测试矩阵

| Issue 验收条件 | 分类 | 拟新增 / 更新用例与覆盖场景 | 预期结果 |
|---|---|---|---|
| 1. 首次全面复审与续做复核差异；新增阻塞须说明依据与实质影响；重大错误可阻塞、一般偏好列建议；缺少说明不能忽略真实否决 | CI 自动测试 | `discuss/test_worker.py`：① 对比首次 `r4`（无 `resumeGuidance` / `revise=False`）与续做 `r4`（`revise=True` / `finalReview`）的 `build_prompt` 输出；② 构造续做 `r4` 强席位裸 `REVISE`/`BLOCK`（无依据与影响说明）的合成 `verdict.json`，验证 `check_review`、`missing_strong_objections` 与 `final_pass_blocked` 仍原样补记阻塞并阻断通过；③ 构造新发现重大事实错误阻塞的回归用例。 | 首次与续做提示差异精确命中；缺失说明的真实否决 100% 保留并阻断放行。 |
| 2. 合成样例验证反外推（平台双认证不能推接口任选；资料未提及不能推免除要求）；能补证限定至产品，无法补证收窄或保留核心阻塞；离线任务不联网 | CI 自动测试 | `discuss/test_worker.py` & `discuss/test_research_exa.py`：① 校验 `rev2`/`rev3`/`rev4`/`resume-r4` 提示词含两类反外推规则、限定至产品及收窄/保留核心阻塞口径；② 构造合成「认证外推」「未提及免除」案例验证送审证据/原文不符与限定条件校验；③ 构造离线任务（`offline=True`、标题/说明显式离线限定、`research.md` 声明离线）验证 `run_claude` 不创建 `ResearchSession`、`guard_bash_input` 拒绝 `--research`、提示词禁网且无出站调用。 | 两类反外推与收窄规则完整落盘；离线任务在 `r1` 与全部修订阶段零联网、零签发检索令牌。 |
| 3. 普通争议最多两轮定向补证，已有充分证据即停止；复用现有访问限制；抓取失败不编造核验状态 | CI 自动测试 | `discuss/test_research_exa.py`：① 验证 `rev2`/`rev3`/`rev4`/`resume-r4` 在有 `EXA_API_KEY` 时启动受控 `ResearchSession` 并在阶段退出立即吊销；② 验证修订预算上限（search/fetch 各 4 次，超限返回 502 错误）与同 URL 复用缓存；③ 复用 `public_source_url` 拒绝非 HTTPS/内网/保留域、拒绝重定向、空正文或 HTTP 错误时不写快照并返回明确错误；④ 验证 `r2`/`r3`/`r4`/`draft`/`final` 不获发检索令牌。 | 修订阶段受控检索严格遵守既有访问限制与收紧预算，失败不留快照、不编造已核实状态。 |
| 4. 按现有 32 KiB 总预算检查任务与材料；缺阻塞映射、原文不符、旧版引用或超限均先纠正，无法纠正给具体原因，不静默截断关键证据；区分程序校验与语义核对 | CI 自动测试 | `discuss/test_worker.py` & `test/worker.test.js`：① 32 KiB 临界与超限测试（确认原文件字节零修改、无截断）；② 缺阻塞映射测试（强席阻塞、`OPEN` 异议、`finalReview` 缺失映射时分别在 `check_resume_revision` 与 `council_context_problem` 拒绝并给缺失明细，且 `resume-r4` 第 2 次尝试收到纠正反馈后通过，连续失败则带具体原因中断）；③ 原文不符测试（越界行号、篡改/缺失 `sota/sources/<sha256>.md`、显式逐字摘录不匹配）；④ 旧版引用测试（`r4-body.md` 文首版本号与 `rev3` 工作稿冲突、任务或简报引用 `report-*-r1.md:10`）；⑤ 端到端 `test/worker.test.js` 验证 `resume-r4` 退修纠正后进入 `r4` 与终审。 | 四类确定性错误均在送审前拦截并给出具体原因，纠正后放行，无法纠正则明确失败，关键证据零静默截断。 |
| 5. 覆盖摘要、比较表和正文冲突、历史材料缺字段及重大新异议回归；终审仍读取完整材料 | CI 自动测试 | `discuss/test_worker.py` & `discuss/test_final_review.py`：① 校验修订/复审/`resume-r4`/终审 `request.md` 覆盖「摘要、比较表和正文」跨章节冲突；② 构造缺 `verdict.json`、缺 `blocking` 字段、缺 `objections.json`、缺 `report_file`、缺文首版本号、缺 `research.md` 的历史目录，验证 `validate_council_materials` 与 `check_resume_revision` 安全降级不报错；③ 验证续做 `r4` 出现重大新异议时仍完整触发阻塞与重排，且 `review_materials` 仍向 Codex 终审交付完整 `final.md`、`diff.patch`、`sources.md`（含 `research.md` 与引用快照片段）、`objections.json` 与 `council.md`。 | 历史目录零误报，摘要/比较表/正文冲突与重大新异议回归全部通过，终审材料完整度与 SHA-256 绑定不变。 |

### 5.2 CI 自动测试命令与通过标准

实施阶段须全部通过以下自动化检查（均可在无云凭据沙盒内离线运行）：

- `python3 -B -s -m unittest discuss/test_worker.py discuss/test_research_exa.py discuss/test_final_review.py discuss/test_discussion_compat.py`（全部用例 PASS，退出码 0；离线契约样本通过）
- `npm test`（含 `test/worker.test.js` 与全仓测试，全部 PASS，退出码 0）
- `npm run check:sensitive` 与 `npm run check:pre-merge`（无敏感信息、版本号与文档同步合规）
- 正式 CI 中带 `DISCUSSION_GROUP_DIR` 运行 `discuss/test_discussion_compat.py`（核对锁定讨论组脚本兼容）

### 5.3 部署前人工核验项

本需求涉及执行器核心流程（Issue 已标注「涉及执行器，代码 PR 人工合并，需真实部署验收」）。以下项目依赖真实自托管部署环境、真实模型 CLI 与可选 `EXA_API_KEY` 出站，无法由无凭据 CI 替代，须在代码 PR 人工合并后、正式对外放量前按以下清单核验（请维护者在 Issue #324「维护者预核验」段以 Markdown 复选框登记，未完成 `- [ ]`，完成后改为 `- [x]`）：

1. **真机合成议题第 4 轮续做与受控补证验收**
   - **环境**：已部署新版本执行器（`v1.18.0`）的自托管宿主机（启用 UID 隔离、`Delegate=yes`、配置 `EXA_API_KEY`，锁定讨论组提交不变，处于封闭验收模式或内部测试议题）。
   - **步骤**：① 使用一条合成技术调研议题触发 `resume-r4` 续做，观察宿主调用 `--research search/fetch` 生成 `sota/sources/<sha256>.md` 快照且不超出修订预算、阶段结束后 `host-keys/*.research` 已清理；② 检查 `sota/r4-brief.md` 阻塞映射与 `r4` 实际派发参数在 32 KiB 内且通过 hook 校验；③ 核对 Codex 独立终审事件流完整读取 `final.md`、`sources.md`（含首轮与修订补证引用快照片段）、`objections.json` 与 `council.md`。
   - **预期结果**：续做 `r4` 优先核查阻塞闭环并保留重大错误审查权；无凭据泄露或残留进程；终审材料交付 100% 完整。
2. **真机离线合成议题禁网验收**
   - **环境**：同上自托管宿主机（保留 `EXA_API_KEY` 开启状态）。
   - **步骤**：提交一条显式声明离线范围的合成议题，核对 `r1` 与修订阶段日志中未启动 `ResearchSession`、未签发 `SOTA_RESEARCH_TOKEN_FILE`、代理账本无 `/_research/*` 调用。
   - **预期结果**：离线任务全程无 Exa 出站调用，争议项按收窄/待核规则处理。

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 失败模式 | 触发场景 | 缓解与降级策略 |
|---|---|---|
| **送审一致性程序校验误杀合法材料** | 阻塞映射写法灵活、历史目录缺少部分字段、或引文中含标点/折行差异导致逐字摘录误报 | ① 历史缺失字段一律安全降级跳过对应子校验；② 阻塞映射采用「强席位角色/别名或异议 ID 前缀 + 状态词 + 有效路径:行号」宽松结构匹配而非死板固定模板；③ 逐字摘录校验仅作用于显式标注「原文摘录：/原文：」且绑定精确 `路径:行号` 的条目，并在比对前规范化空白与换行；④ hook 拒绝时给出清晰定位与纠正提示，宿主可在同会话内即时修正。 |
| **离线判定误触发普通联网议题** | 议题说明或 `research.md` 中出现「不得默认写离线」「离线部署场景调研」等非离线限定词 | 离线检测仅匹配显式离线范围声明（`topic.offline is True`、明确的「离线任务/仅离线/禁止联网/不得联网/限定离线范围」短语并排除否定词、`research.md` 结构化声明行），并用正/负合成样例在单测中锁定边界。 |
| **修订阶段受控检索滥用或超时拖慢修订** | 宿主在普通修订阶段反复搜索无关话题 | `REVISION_RESEARCH_MAX_SEARCH = 4`、`REVISION_RESEARCH_MAX_FETCH = 4` 硬上限与单次 20 秒超时由调度器强制执行；会话共享现有 `REVISION_STAGE_TIMEOUT_MIN` 总超时；同 URL 抓取自动命中缓存。 |
| **与 #322 共用 `discuss/worker.py` 产生合并冲突** | #322（首轮站内检索）与 #324 并行开发均修改 `ResearchSession`/`run_claude`/`build_prompt`/`VERSION` | 明确分工边界：#324 不触碰站内报告检索接口；合入代码 PR 前人工核对 `discuss/worker.py` 的 `VERSION`、代理路由分发、提示词拼接顺序与 `guard_bash_input` 放行规则。 |
| **续做提示弱化导致漏检重大新问题** | 席位过度局限在历史阻塞项而忽略其他章节的严重错误 | 提示词与正式 Task 显式强调「保留全文重大问题审查权，新发现重大错误仍可阻塞」，程序层保留全部现有票源与强席否决门禁，且 Codex 终审继续全量复核。 |

### 6.2 回滚边界

- 本期**无数据库迁移、无新表、无站点接口契约变更、无外部讨论组锁定变更、无新依赖、无部署脚本修改**。
- 若上线后发现程序校验误报或修订检索异常：按既有部署回滚流程将 `discuss/worker.py`（及配套站点版本）回退至上一稳定版本即可生效；无需数据回滚，已生成的 `sota/sources/<sha256>.md`、`sota/cross-check.md` 与 `sota/r4-brief.md` 完全兼容旧版执行器与终审链路。
- 极端情况下可通过移除 `/etc/ai-sota-discuss-research.env` 中的 `EXA_API_KEY`（无在途议题时重启 `ai-sota-discuss`）独立关闭 Exa 受控检索，不影响其他功能。

### 6.3 需人工确认的节点与假设

1. **假设 A（修订阶段 Exa 预算值）**：计划将修订阶段（`rev2`/`rev3`/`rev4`/`resume-r4`）的受控检索硬上限设为 `search=4, fetch=4`（覆盖普通争议最多 2 轮定向补证，低于 `r1` 的 `12/12`）。请维护者确认该上限是否符合预期，或希望调整为其他固定值（如 `6/6`）。
2. **假设 B（离线任务识别口径）**：因本期约束「不改队列与站点表结构」，执行器通过 `topic.offline`（如未来接入）+ 议题标题/说明/续做说明中的明确离线限定短语 + `sota/research.md` 结构化离线声明行进行识别；离线任务程序层保证零 Exa 出站，但模型 CLI 自身内置的 `WebSearch`/`WebFetch` 暂沿用受信任宿主提示约束，不引入未经实机 `check-claude-hook.py` 验证的新 `--settings` 权限字段。请确认该边界是否接受。
3. **假设 C（代码 PR 合并与 #322 顺序）**：本改动涉及执行器，须人工合并并在真实服务器以合成议题验收；若 #322 先行合入，本 PR 合并前须同步重基并核对 `discuss/worker.py` 共用路径。

## 7. 实施顺序

预计总改动量约 500–800 行（核心逻辑集中在 `discuss/worker.py`，其余为单测、端到端测试与文档），属于单一子系统（讨论执行器），**适合在 1 个可控的小型 Code PR（≤ 1,000 行）内按 4 个独立可测小步提交完成**：

1. **步骤 1：增量复核模式与反外推/跨章节提示词升级**
   - 在 `discuss/worker.py` 新增 `is_r4_resume_review`，更新 `STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt` 与 `review_request`（首次 `r4` vs 续做 `r4`、新增阻塞依据与实质影响、反外推两类规则、摘要/比较表/正文冲突与压缩保限定条件）。
   - 在 `discuss/test_worker.py` 补齐对应提示词与「缺说明不忽略真实否决」回归测试。
2. **步骤 2：离线任务判定与修订阶段受控 Exa 检索**
   - 在 `discuss/worker.py` 新增 `is_offline_topic`，扩展 `ResearchSession` 预算参数，在 `run_claude` 对非离线修订阶段（`rev2`/`rev3`/`rev4`/`resume-r4`）启用受控检索、对离线任务双重断网，并同步 `guard_bash_input`。
   - 在 `discuss/test_research_exa.py` 与 `discuss/test_worker.py` 补齐修订检索、预算封顶、访问限制复用、失败不留快照与离线禁网测试。
3. **步骤 3：送审前一致性校验器与双关口接入**
   - 在 `discuss/worker.py` 新增共享纯校验逻辑 `collect_pending_blockers`、`validate_council_materials`、`format_material_problems`，接入 `Worker.check_resume_revision`（含 `run_stage` 退修反馈重试）与 `council_context_problem`（hook 派发前拦截）。
   - 同步 `test/worker.test.js`、`discuss/test_final_review.py` 的 `resume-r4` 合成桩，并在 `discuss/test_worker.py` 与 `test/worker.test.js` 补齐 32 KiB 超限不截断、缺阻塞映射、原文不符、旧版引用与历史缺字段回归。
4. **步骤 4：版本与文档同步及全量自检**
   - 提升 `discuss/worker.py` `VERSION` 至 `1.18.0`，同步项目版本至 `v1.84.0`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）并更新 `docs/discussion-worker.md`。
   - 运行全量 Python 单元测试、`npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge`。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `is_offline_topic` 的具体正则表达式词表边界与否定词排除细节（由正/负合成单测直接验证，确保零误报）。
- `validate_council_materials` 内部各子校验器的辅助函数拆分、文本空白规范化规则、以及逐字摘录标点容错（中英文引号/书名号）实现细节。
- `check_resume_revision` 为 `r4` 命令文本预留的最小字节余量（默认按 `COUNCIL_CONTEXT_BYTES` 边界校验，避免对合法近 32 KiB 组合误报；具体提示文案与各文件字节明细格式交由代码与单测收口）。
- `ResearchSession` 在修订阶段的错误提示措辞（区分首轮与修订阶段文案，同时保持对既有 `test_research_exa.py` 断言的完全兼容）。
- `guard_bash_input` 在解析 `--archive-dir` 与 `--context-file` 推断讨论目录 `wd` 与阶段号 `r{n}` 时的局部路径规范化辅助逻辑（复用 `O_NOFOLLOW`/普通文件有界读取，避免 hook 被异常文件阻塞）。
