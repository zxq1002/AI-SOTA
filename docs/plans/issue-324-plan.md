# 讨论组第四轮续做增量复核、针对性补证与送审一致性检查（一期）方案设计

> 版本 v1.83.1 · 更新日期 2026-12-26 · 状态：待实施
> 关联议题：Relates to #324 · 关联文档：[议题申请与讨论执行器](../discussion-worker.md) · [安全与敏感信息](../security.md)

## 1. 问题与目标

### 1.1 现状与痛点

当前 `discuss/worker.py`（执行器 `v1.17.0`）已支持第 4 轮续做前修订（`resume-r4`）、跨章节口径核对（`sota/cross-check.md`）、首轮 Exa 受控资料核验（`ResearchSession`）以及 32 KiB 派发前体量检查（`council_context_problem`）。但在实际多轮复审与第 4 轮续做中仍存在三类影响单次修订收敛质量的痛点：

1. **第 4 轮续做缺乏增量复核优先级**：首次进入 `r4` 与经过 `resume-r4` 修订后的 `r4` 续做沿用同一份通用复审模板，席位在续做时容易脱离历史阻塞闭环与本次变更主线，或把非实质风格偏好升级为阻塞；同时缺少对「新增阻塞须给依据与实质影响」的显式要求。
2. **争议命题修订易发生无据外推与受控检索断档**：修订阶段（`rev2`/`rev3`/`rev4`/`resume-r4`）尚未接入首轮已有的受控 Exa 检索会话（`ResearchSession`），修订方在遇到外部事实争议时缺乏统一的一手来源快照与跨重试/跨修订轮次上限约束，容易出现「平台支持两种认证 → 推断某具体接口可任选」「资料未提及 → 推断免除要求」等外推错误；同时缺少贯穿宿主、正式复审任务与独立终审的统一离线禁网契约。
3. **送审前缺少确定性一致性校验，材料压缩易丢限定条件**：派发前 hook（`council_context_problem`）目前仅检查 32 KiB 总字节数，`check_resume_revision` 仅检查工作稿路径一致、非空与固定条文锚点；缺阻塞逐项处置映射、引用越界或原文摘录不符、误引旧轮次工作稿路径/版本标记、以及压缩正文时丢失限定条件或导致摘要/比较表/正文冲突等问题，往往要到席位跑完一整轮甚至终审才暴露。此外，普通 `r4` 续做在 `run_stage` 清理旧 `r4.json` 和本轮普通异议后，派发前 hook 无法再从工作区可靠恢复完整待闭环项。

### 1.2 可量化成功标准

- **复核模式清晰区分且现有门禁零改动**：单测验证首次 `r4`（全面复审）与续做 `r4`（增量复核）的提示与任务书差异；严格沿用既有 `verdict_quorum_met`、`check_review`、`missing_strong_objections`、`final_pass_blocked` 及 `strategy` 交付失败语义——缺少依据说明绝不能让程序忽略真实强席位否决或普通异议，同时法定人数满足与存在异议可按现有规则合法并存。
- **定向补证受控、跨重试/跨阶段有界且可早停**：修订阶段复用现有 `ResearchSession` 访问限制（仅公网 HTTPS、禁重定向、无凭据泄露、失败不写快照），按 `sota/research.md` 稳定命题编号绑定补证轮次；同一普通争议跨 `run_stage` 重试与跨修订阶段累计最多 2 轮，已有充分一手证据即刻停止。
- **离线任务全链路可控禁网**：仅凭显式受控布尔字段 `topic.offline is True` 判定离线（零关键词误杀、零模型自锁）；同一判定贯穿 Exa 会话禁用、宿主内置联网工具（`WebSearch`/`WebFetch`）与直接网络抓取命令 hook 拒绝、宿主/正式复审任务及独立终审 `request.md` 冲突联网指令移除。明确区分模型推理通信与外部资料检索。
- **双关口送审一致性全覆盖且零静默截断**：清理旧结果前冻结逐项待核清单，通过只读脱敏文件传给派发前 hook；32 KiB 总预算与「逐项阻塞映射、原文/快照定位、旧版引用」校验覆盖关口 A（`check_resume_revision`）与关口 B（`council_context_problem`），发现问题先返回具体清单要求纠正，无法纠正给出明确原因并阻断，绝不自动截断任何送审文件或关键证据。
- **历史兼容与终审完整度 100% 保持**：严格区分「必需工作稿身份」（`rev3.report_file` 缺失或不一致保留原阻断）与「可选历史元数据」（缺失时安全降级）；摘要/比较表/正文冲突与重大新异议具备完整回归用例；Codex 独立终审继续完整读取全部必读材料并保持原 SHA-256 与逐项异议对账规则。

## 2. 范围与非目标

### 2.1 本期范围

1. **常规修订、`resume-r4` 与复核材料编排调整**（仅改动站点侧执行器 `discuss/worker.py`）：
   - 区分首次 `r4` 全面审查与续做 `r4` 增量复核（优先核查历史阻塞闭环、本次变更及跨章节关联段落，保留全文重大问题审查权）。
   - 明确新增阻塞须说明依据与实质影响、新发现重大错误可阻塞、一般偏好列建议；锁定「缺少说明不能让程序忽略真实否决」，按现有兼容/原生/`strategy` 判定路径分别保持门禁语义不变。
2. **争议命题定向补证、反外推规则、修订阶段受控检索与统一离线契约**：
   - 在常规修订（`rev2`/`rev3`/`rev4`）与 `resume-r4` 提示词中固化「先查直接一手原文 → 记录版本、位置、支持范围和未核实项 → 同步正文、`sota/research.md` 与送审材料」闭环，明确禁止平台到具体接口外推与资料未提及推出免除要求，能补证则限定至具体产品/接口，无法补证则收窄结论或保留核心阻塞。
   - 按命题编号约束普通争议跨重试/跨修订阶段最多两轮定向补证、已有充分证据即停止；复用现有 `ResearchSession` / 回环代理 `/_research/{search,fetch}` / `guard_bash_input` 访问限制，向非离线修订阶段开放受控检索；抓取失败如实报错且不编造核验状态。
   - 以显式受控字段 `topic.offline` 为唯一离线判定源，贯穿 `run_claude`、`stage_settings`、`guard_bash_input`、`build_prompt` 与终审 `review_request`。
3. **送审前一致性检查（含清理前冻结待核清单）与压缩保护**：
   - 在 `run_stage` 清理旧 `r4.json` 和本轮普通异议前冻结逐项待核清单（区分同席多项阻塞），在关口 A（`check_resume_revision`）与关口 B（`council_context_problem`）共享同一校验器执行 32 KiB 总预算、逐项阻塞映射、原文/快照定位、旧版引用校验；问题先交宿主纠正，无法纠正报具体原因，绝不静默截断关键证据。
   - 明确区分「程序校验」与「语义核对」边界；保留必需工作稿身份校验刚性阻断；将「比较表」与限定条件同步纳入跨章节口径核对（`sota/cross-check.md`）、材料压缩保护及 Codex 终审 `request.md`。
4. **文档、测试与版本同步**（实施阶段完成）：
   - 补充 `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py` 及 `test/worker.test.js` 合成样例测试。
   - 同步 `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` 与 `discuss/worker.py` 的 `VERSION`（实施 PR 升 minor 至站点 `v1.84.0`、执行器 `1.18.0`）。

### 2.2 明确非目标与红线

- **不修改队列与站点业务接口**：不改 `src/services/topics.js`、`src/routes/topics.js`、数据库 schema 或后台页面（不新增 `topics.offline` 表字段或后台开关；未来站点接入时按同一布尔字段契约透传）。
- **不新增评审或模型调用**：不增加额外 Council 轮次、不新增独立裁判模型、不增加 Codex 终审次数。
- **不依赖后续账本**：不引入独立命题账本或跨议题知识库，仅复用现有 `sota/research.md`、`sota/cross-check.md`、`sota/rN-{body,evidence,brief}.md`、`sota/sources/<sha256>.md`、`sota/stages/*.json`、私有 `objections` 账本及同级运行态文件（`STATE_DIR/revision-research/` 与 `STATE_DIR/stage-checks/`）。
- **不修改外部讨论组仓库与模型路由**：不改 `AI-Discussion-Group` 代码、`discuss/discussion-group.lock`（维持 `5b228194e990cb848513e4eb55d771062977d825`）、`discuss/claude-routes.default.json`、席位投票权重、法定人数、票源校验、必需交付或 Codex 终审材料交付规则。
- **不触碰研发流水线控制面与部署回滚命令**：不改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`、`deploy/`。
- **与 #322（首轮站内检索）明确分离**：本期不接入站内已发布报告检索或 `/mcp/reports`，不改动 `r1` 站内检索路径；合入代码 PR 前须核对双方在 `discuss/worker.py` 共用函数（`VERSION`、`ResearchSession`、`build_prompt`、`run_claude`、`guard_bash_input`）上的并发改动并避免冲突。
- **仅使用合成样例**：测试与文档严禁包含真实报告正文、生产运行目录或任何敏感凭据。

## 3. 现状与约束

### 3.1 相关模块与当前数据流

```mermaid
flowchart LR
  S["rev3 / 历史 r4 阻塞 / 终审全员复审"] --> FZ["freeze_stage_check_manifest<br/>(清理前冻结逐项待核清单)"]
  FZ --> RR["resume-r4<br/>(修订工作稿 + 准备 r4 三件套)"]
  RR --> CRR["关口 A: Worker.check_resume_revision<br/>(工作稿身份 + O_NOFOLLOW 一致性校验)"]
  CRR -->|不通过: 带原因重试一次| RR
  CRR -->|通过| R4["r4 阶段宿主会话<br/>(注入只读脱敏 SOTA_STAGE_CHECK_FILE)"]
  R4 --> HOOK["关口 B: guard_bash_input<br/>(离线工具拦截 + council_context_problem)"]
  HOOK -->|deny: 具体原因要求先纠正| R4
  HOOK -->|放行| ENTRY["scripts/council-run.sh<br/>(五席 + 互评 + verdict.json)"]
  ENTRY --> CHK["Worker.check_review<br/>(强席补记 + 普通异议入账 + 独立法定人数)"]
  CHK --> FIN["final + Codex 独立终审<br/>(完整材料 + 离线/联网要求)"]
```

- **续做触发契约（站点 → 执行器，只读消费）**：`src/services/topics.js` 的 `requeue()` 与 `resumeGuidance()` 向执行器透传 `topic.resumeGuidance`（含 `id`、`queuedAt`、`note`、`stage`、`review`、`revise`、`legacy`、`previousFinalQueuedAt`）；若终审返回 `REQUIRES_COUNCIL: true`，`Worker.run_topic()` 合并出 `{"stage": "r4", "revise": True, "finalReview": seq}`。`Worker.prepare_r4_resume()` 在进入 `r4` 前执行一次 `resume-r4`（若 `legacy=True` 则先读取旧 `r4` 判定回填 `revise`），完成后由 `check_resume_revision()` 校验产物并写入私有标记 `STATE_DIR/r4-resume-<hash>.json`。
- **受控检索与 hook 契约（现有 `r1` Exa 链路）**：`run_claude()` 仅在 `stage == "r1" and EXA_API_KEY` 时启动 `ResearchSession`，将短效随机令牌写入 `host-keys/<hex>.research`（`0640`），通过 `LoopbackProxy._dispatch_research` 响应 `/_research/{search,fetch}`。现有 `stage_settings()` 仅注册 `"Bash"` 的 `PreToolUse` matcher，`guard_bash_input()` 默认向所有 Bash 命令前置 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE`，仅放行规范单条 `worker.py --research search|fetch <arg>`。抓取结果经 `public_source_url()`、`NoResearchRedirect` 校验后以 `sota/sources/<sha256>.md` 落盘；终审经 `research_snapshot_excerpts()` 提取引用片段附入 `sources.md`。
- **状态清理与跨进程边界**：`Worker.run_stage(wd, "r4")` 启动前会删除旧 `sota/stages/r4.json`，且在非终审回退、非 `strategy` 路径调用 `clear_objections_for_stages(wd, affected)` 清除本轮普通异议及其展示副本；`guard_bash_input` 运行在模型用户（`AGENT_USER`）的 `PreToolUse` hook 子进程中，不能读取调度器私有 `STATE_DIR`，但可只读访问由调度器写入 `MODEL_CONFIG_DIR`（`0440`）的受控只读快照文件（与 `COUNCIL_INPUT_SEATS_CONFIG` 同级）。`check_resume_revision`、`check_review` 与 `review_materials` 运行在调度器进程中，经固定 `HOME_FD` 与逐级 `O_NOFOLLOW` 的 `safe_read` 读取讨论目录。

### 3.2 兼容性、安全边界与部署限制

- **必需工作稿身份与可选历史元数据分离**：
  - `check_resume_revision` 严格保留 `discuss/worker.py:11827-11841` 原契约：`rev3.json` 必须提供有效 `report_file` 且与 `resume-r4` 结果的 `report_file` 一致，工作稿与 `r4-{body,evidence,brief}.md` 必须存在且非空，固定条文锚点完整；缺失或不一致时保留原阻断与具体原因（保障终审回退快照保存路径正常）。
  - 仅对新增检查依赖的**可选历史元数据**（缺失 `verdict.json` 新字段、`objections.json`、`sota/research.md`、`sota/cross-check.md`、工作稿缺失标准文首版本行、或升级前已完成的 `resume-r4` 缺少冻结待核清单）安全降级跳过对应新增子校验，不得阻断历史在途议题续做。
- **信任、隔离与离线边界**：
  - `EXA_API_KEY` 保留在 `_WORKER_ONLY_ENV`，绝不进入模型子进程、CLI 参数或 `--settings`；短效检索令牌在 `run_claude` 的 `finally` 块内随 `research.closed.set()`、`with research.lock: pass` 与文件删除立即失效；`SOTA_STAGE_CHECK_FILE` 脱敏文件仅含 ID/角色/定位指纹（不含 `sourceContent` 或任何私有原文），并在 `finally` 中立即删除。
  - **模型推理通信与外部资料检索区分**：宿主 Claude Code、Council 席位及终审 Codex 与其模型推理 API（或本机 `LoopbackProxy` `/v1/messages`）的通信为模型运行所必需，不属于资料检索；离线约束针对全部外部资料检索、网页搜索与页面抓取行为。
  - **护栏边界说明（诚实表述）**：`PreToolUse` hook（含 `Bash`、`WebSearch`、`WebFetch` matcher）属于受信任宿主防误用护栏，而非 OS 级网络命名空间（`--network=none`）隔离；外部锁定脚本 `scripts/council-run.sh` 与 `scripts/codex-review.sh`（已在 `--sandbox read-only` 下运行）本期按红线不修改。因此本期保证的是「执行器可控检索通道与宿主内置联网工具的确定性禁用/拒绝 + 全链路提示词与终审请求移除冲突联网指令」；针对恶意宿主的 OS 级断网隔离不在本期范围内。
- **部署与合并限制**：改动涉及执行器 `discuss/worker.py`，代码 PR 须人工合并并在真实部署环境使用合成议题验收；不改变维护模式、零在途发布与部署回滚命令。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 常量 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `discuss/worker.py` | `VERSION`、`STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt`、`review_request` | `discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `ResearchSession`、`canonical_research_command`、`research_cli`、`LoopbackProxy._dispatch_research`、`stage_settings`、`guard_bash_input`、`run_claude` | `discuss/test_research_exa.py`、`discuss/test_worker.py` |
| 已有（修改） | `discuss/worker.py` | `council_context_problem`、`Worker.prepare_r4_resume`、`Worker.run_stage`、`Worker.check_resume_revision`、`Worker.run_topic` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| 拟新增（辅助函数/常量） | `discuss/worker.py` | `REVISION_RESEARCH_STAGES`、`REVISION_RESEARCH_MAX_SEARCH`、`REVISION_RESEARCH_MAX_FETCH`、`REVISION_CLAIM_MAX_ROUNDS`、`is_r4_resume_review`、`is_offline_topic`、`offline_bash_fetch_call`、`freeze_stage_check_manifest`、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems` | `discuss/test_worker.py`、`discuss/test_research_exa.py` |
| 已有（只读复用，不修改） | `discuss/worker.py` | `COUNCIL_CONTEXT_BYTES`、`SNAPSHOT_REF`、`public_source_url`、`NoResearchRedirect`、`research_snapshot_excerpts`、`check_locked_clauses`、`verdict_quorum_met`、`skipped_stages`、`final_pass_blocked`、`check_review`、`check_review_result`、`missing_strong_objections`、`review_materials` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`discuss/test_discussion_compat.py` |
| 已有（只读参照，不修改） | `src/services/topics.js` | `requeue`、`resumeGuidance`、`lastInterruption` | `test/worker.test.js` |
| 已有（更新用例） | `discuss/test_worker.py` | 新增首次/续做 `r4` 差异、法定人数与异议并存、兼容/原生/`strategy` 门禁一致性、反外推、离线全链路禁网、双关口冻结与同席多项拦截、历史缺字段与必需身份分离回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_research_exa.py` | 新增修订阶段受控检索、按命题两轮上限、跨重试/跨阶段不重置、首轮充分早停、抓取失败不伪造状态、离线零签发令牌测试 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_final_review.py` | 同步 `resume-r4` 合成桩输出逐项阻塞映射，补充离线终审 `request.md`、摘要/比较表/正文冲突与完整材料交付回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `test/worker.test.js` | 同步 `FAKE_CLAUDE` 的 `resume-r4` 逐项阻塞映射并补充缺映射先退修再通过的端到端回归 | `npm test`（node:test） |
| 已有（实施 PR 同步文档与版本） | `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` | 补充四轮续做增量复核、修订定向补证、统一离线契约与送审一致性说明；同步版本至 `v1.84.0` / worker `1.18.0` | `npm run check:pre-merge`、`npm run check:sensitive` |

### 4.2 改动模块一：首次第四轮全面复审、续做增量复核与现有门禁对齐

1. **模式判定契约（`is_r4_resume_review(topic)`）**：
   - 仅当 `stage == "r4"` 时启用双模式判定；`r2`/`r3` 始终为全面复审。
   - 当且仅当 `resumeGuidance.stage == "r4"` 且满足 `resumeGuidance.revise is True`（含 `legacy` 确认实质阻塞后置位）或 `resumeGuidance.finalReview` 为正整数时，判定为**续做增量复核**；其余 `r4` 场景（含首次由 `rev3` 进入 `r4`、无 `resumeGuidance`、或无 `revise` 且无 `finalReview` 的非实质重排）均判定为**首次全面复审**。
2. **提示词与正式 Task 差异（`build_prompt`）**：
   - **首次 `r4`**：明确标注本轮为「首次第 4 轮全面复审」，要求各席完整核查全文核心结论、证据链、跨章节口径与适用边界。
   - **续做 `r4`**：明确标注本轮为「第 4 轮续做增量复核」，要求宿主在正式 Council Task 前部写明三级复核优先级：
     1. **优先核查历史阻塞闭环**：逐项对照 `r4-brief.md` 中冻结待核项 ID（强席位阻塞、开放普通异议、终审反馈与续做说明执行情况），验证是否已真实闭环；
     2. **核查本次变更与直接关联段落**：对照改动段落及其关联的摘要、比较表、落地段、实施路线、评级/降级规则与证据限定条件，检查是否因局部修改引入新矛盾或过度外推；
     3. **保留全文重大问题审查权与新增阻塞规范**：各席仍可对全文中**新发现的重大错误**（导致结论失真、核心事实错误、主体自相矛盾或关键前提缺失）投出阻塞票；**新增阻塞须写明具体依据**（送审材料真实 `路径:行号`、冻结条文锚点或一手原文定位）**和实质影响**（如何改变结论、选型、排序、准入或可行性）；一般性偏好、措辞润色或非实质改进仅列为建议，不作为阻塞项。
3. **严格对齐既有门禁语义（只读复用，绝不扩大否决权或忽略真实否决）**：
   - 续做 `r4` 对「新增阻塞须写明依据与实质影响」的要求属**提示词与复审写作规范**，程序层不做任何基于说明完整度的过滤或降级，也不改写 `verdict_quorum_met`、`check_review`、`missing_strong_objections`、`skipped_stages` 与 `final_pass_blocked` 的判定逻辑。

| 门禁维度 | 既有实现权威位置 | 本期预期行为（缺依据说明时亦然） |
|---|---|---|
| **法定人数（`quorum_met`）** | `verdict_quorum_met`（`worker.py:4814-4818`） | 仅由 `depth in ("standard","deep")`、`complete is True`、`quorum_met is True`、`collected_only is not True` 决定，**独立于强席异议与普通异议**；法定人数满足可与存在异议合法并存。 |
| **强席位阻塞与无法解析表决** | `missing_strong_objections` / `check_review`（`worker.py:5014-5032, 11652-11682`） | 强席位在 `strong_objections` 或 `strong_unparsed` 中出现时（即使缺依据说明），`check_review` 原样补记到 `sota/stages/<stage>.json` 的 `blocking`（`source="worker"`），绝不丢弃原票。 |
| **兼容 / `strategy` 路径终审门槛** | `final_pass_blocked(..., compat=True)`（`worker.py:4853-4866`） | 要求可信判定四字段齐全；`quorum[last] is not True`、`required_delivery_met is not True`、`strong_objections` 非空、`strong_unparsed` 非空或 `approving_origins < 2` 时阻断通过。 |
| **原生路径终审门槛** | `final_pass_blocked(..., compat=False)`（`worker.py:4867-4874`） | `quorum[last] is not True`、`required_delivery_met is False`、`strong_unparsed` 非空或 `approving_origins < 2` 时阻断；法定人数/票源/交付均满足时，不单因 `strong_objections` 触发 `final_pass_blocked`，而是保留 `quorum_met=True` 与补记的 `blocking` 驱动修订并记录 `passable=False` 告警。 |
| **普通异议对账** | `check_review` / `update_objections_ledger`（`worker.py:11652-11653`） | `ordinary_objections` 独立入账私有 `STATE_DIR/objections/<pid>.json`（`OPEN`），**不改变 `quorum_met`、不升级为强席否决**；缺说明同样原样入账，经定稿申报与终审 `OBJECTION_VERDICT` 逐项核销。 |
| **`strategy` 负面票交付失败** | `check_review`（`worker.py:11635-11637`） | `voting_contract_problems` 非空时沿用既有契约，抛出 `RuntimeError` 判交付失败、原票保留。 |

### 4.3 改动模块二：争议命题定向补证、反外推约束与统一离线契约

1. **修订阶段受控检索与两轮补证硬约束（跨重试/跨阶段不重置）**：
   - **复用评估**：向非离线修订阶段（`REVISION_RESEARCH_STAGES = ("rev2", "rev3", "rev4", RESUME_REVISION)`）开放既有 `ResearchSession` + `LoopbackProxy._dispatch_research` + `sota/sources/<sha256>.md` + `research_snapshot_excerpts` 链路，完整继承 `public_source_url`、`NoResearchRedirect`、512 KiB 响应上限、20 秒超时、30,000 字符正文上限及阶段退出 `finally` 立即吊销令牌与删除密钥文件。修订阶段均为 `write` 阶段，无 Council 席位继承短效令牌路径。
   - **补证轮次计数单位与命题绑定**：
     - `r1` 维持现有 5 参数规范命令 `worker.py --research search|fetch <arg>` 与 `12/12` 上限完全不变。
     - 修订阶段使用带命题编号的规范命令 `worker.py --research search|fetch --claim <ID> <arg>`（`canonical_research_command` 同时放行 5 参数与 7 参数规范形态；`ID` 复用 `sota/research.md` 既有稳定命题编号，格式 `[A-Za-z0-9][A-Za-z0-9_.-]{0,31}`，不新增独立命题账本）。
     - **1 轮定向补证**定义为针对同一命题编号的一次「检索 + 打开/抓取一手原文 + 评估核验」闭环（每轮至多 1 次 `search` + 至多 2 次 `fetch`；已知一手 URL 直接 `fetch` 计为本轮；同 URL 命中缓存不重复扣次）。
   - **跨重试、跨修订阶段持久化与两轮封顶**：
     - 调度器维护议题级运行态 `STATE_DIR/revision-research/<topic_hash>.json`（与 `report-snapshots.json`、`review-quorum.json` 同级，随议题完成清理），记录每个命题编号已消耗的补证轮次与调用数。
     - 每次修订阶段发起补证前，取「`STATE_DIR/revision-research` 已记轮次」与「`sota/research.md` 中该命题已记补证轮次」的**较大值**作为已用轮次，确保 `run_stage` 重试（新建 `ResearchSession`）、跨阶段流转（`rev2→rev3→rev4→resume-r4`）或模型删改 `research.md` 均**无法重置同一争议的补证额度**。
     - 同一普通争议累计满 `REVISION_CLAIM_MAX_ROUNDS = 2` 轮后，第 3 轮请求由 `ResearchSession` 确定性返回 HTTP 502 `ResearchError`，宿主须改走收窄结论或保留核心阻塞；单次修订会话另设总调用安全阀 `REVISION_RESEARCH_MAX_SEARCH = 4`、`REVISION_RESEARCH_MAX_FETCH = 6`，防止拆造伪编号无限检索。
   - **已有充分证据即停止（早停）与失败诚实**：
     - 若某命题在 `sota/research.md` 中已标为「已核实」且关联有效一手定位（有效 `sota/sources/<sha256>.md:行号` 或直接一手 URL + 原文位置），或首轮补证已取得充分一手证据并更新为「已核实」，`ResearchSession` 立即拒绝发起下一轮补证（返回明确 `ResearchError`）。
     - 抓取失败、空正文或超限返回明确 HTTP 502 错误，**绝不写入空快照或编造核验状态**；未配置 `EXA_API_KEY` 时不创建会话；`draft`/`r2`/`r3`/`r4`/`final` 仍不创建 `ResearchSession`。
2. **统一离线任务判定与四层可控禁网**：
   - **显式受控判定（`is_offline_topic(topic)`）**：**仅认 `topic.get("offline") is True`**；缺字段或 `None` 视为非离线（兼容历史任务）；显式传入非布尔且非 `None` 值时抛出 `RuntimeError("任务的离线标志无效，须为布尔值")`，与 `resolve_report_type` 严格口径一致。**彻底取消自由文本关键词推断与 `sota/research.md` 离线声明读取**，杜绝误判普通议题与模型自锁。
   - **同一判定贯穿四层**：
     1. **Exa 通道禁用**：`run_claude()` 在离线任务下对 `r1` 与全部修订阶段均不创建 `ResearchSession`、不写 `host-keys/*.research`、不注入 `SOTA_RESEARCH_URL`/`SOTA_RESEARCH_TOKEN_FILE`。
     2. **宿主内置联网工具与 Bash 抓取拦截**：`run_claude()` 向 `--settings.env` 写入 `SOTA_OFFLINE_TASK=1`；`stage_settings(..., offline=False)` 在 `offline=True` 时除 `"Bash"` 外额外注册 `"WebSearch"` 与 `"WebFetch"` 的 `PreToolUse` matcher（均调用既有 `worker.py --guard-bash`，不引入未验证的新 CLI 权限参数）；`guard_bash_input()` 在 `SOTA_OFFLINE_TASK=1` 时直接 `deny` `WebSearch`、`WebFetch`、规范 `--research` 命令以及常见直接抓取网络命令（`offline_bash_fetch_call` 复用 `shlex` 简单命令解析，拒绝 `curl`/`wget`/`fetch`/`http`/`xh`/`aria2c`/`lynx`/`w3m` 等），同时继续放行本地读写与 `scripts/council-run.sh`。
     3. **宿主全阶段提示与正式 Council Task**：`build_prompt()` 在离线任务下移除 `r1`、修订阶段及 `final` 中冲突的联网指令（如「使用 WebSearch 查找、WebFetch 或可用的只读联网工具…」「不要未经尝试就假定环境离线」以及 `--research` 指导），并在 `r1`/`r2`/`r3`/`r4` 要求宿主在**正式 Council Task** 开头声明离线边界（禁止联网检索外部新资料；本地无法核实则收窄结论或保留核心阻塞）。
     4. **独立终审 `review_request()`**（`discuss/worker.py:5313-5317`）：复用同一 `is_offline_topic(topic)`；离线时**移除**「并联网抽查关键一手来源，写明实际覆盖和失败情况」，替换为离线终审要求（禁止联网检索或访问外部链接，仅基于随附本地材料核对命题、限定条件与引用一致性；对超出本地支撑的无据外部事实或伪造联网核验声明投 `REVISE`）。
3. **反外推规则与三方同步（`STAGE_PROMPTS["revise"]`、`resume-r4`、`build_prompt`）**：
   - 固化「先查直接一手原文 → 记录版本号/发布日期、原文位置、支持范围（限定至具体产品/接口/条件）与未核实项/缺口 → 同步正文（含摘要、比较表与正文段落）、`sota/research.md` 与送审材料（`r{n}-{body,evidence,brief}.md`）」闭环。
   - 明确禁止两类外推谬误：① 平台/体系层支持多种机制（如支持认证方式 A 与 B），**不能推出**某具体产品或具体接口可任选 A/B，能补证则限定至具体产品/接口；② 资料未提及某项要求或限制，**不能推出**「免除该要求」，无法补证则**收窄结论**或**保留核心阻塞**。
   - 扩展 `sota/cross-check.md` 与终审 `request.md`，将「摘要、比较表（选型/对比矩阵）和正文之间相互矛盾或丢失限定条件」纳入主体自相矛盾核查范围。

### 4.4 改动模块三：清理前冻结待核清单与双关口送审一致性检查

1. **清理前冻结逐项待核清单（`freeze_stage_check_manifest`）**：
   - **时序不变量**：
     - 续做 `r4` 路径：在 `prepare_r4_resume` 启动 `resume-r4` **之前**冻结待核清单并持久化至 `STATE_DIR/stage-checks/<topic_hash>.json`；随后 `run_stage(wd, "r4")` 执行 `safe_unlink("r4.json")` 和 `clear_objections_for_stages` **不重新从已清理目录反推待核项**，直接沿用冻结清单，直至 `r4` 阶段完成采纳或议题结束时清理。
     - 常规复审路径（`r2`/`r3`/首次 `r4`）：在 `run_stage` 清理旧结果与异议**之前**冻结清单并持久化。
   - **逐项唯一标识（禁止同席多项互相覆盖）**：
     - 强席位阻塞按席位内逐条分配唯一 ID（如 `B-verifier-1`、`B-verifier-2`、`B-skeptic-1`），附 `seat`、`seatLabel` 与定位指纹 `location`；
     - 普通异议按每条 `OPEN`（含 `r4` 续做清理前的本轮 `r4` 异议）分配唯一 ID `O-<shortId>`（64 位 ID 前 12 位）；
     - 终审回退项分配 `FR-<seq>`（同时纳入被终审 `REJECT` 的异议 ID）。
   - **受控只读传递至关口 B**：`run_claude()` 在复审阶段（`r2`/`r3`/`r4`）将冻结清单的**脱敏子集**（含 `stage`/`mode`/`finalReview`/`workdir`/`reportFile`/`reportVersion` 与各 `pendingItems` 的 ID、角色与定位指纹，**不含 `sourceContent` 或任何私有原文/令牌**）写入 `MODEL_CONFIG_DIR/stage-checks/<hex>.json`（调度器 UID 持有、权限 `0440`、`AGENT_USER` 只读不可改写），通过 `extra_settings_env["SOTA_STAGE_CHECK_FILE"]` 传入会话，并在 `finally` 块立即删除。
2. **职责边界划分（程序校验 vs 语义核对）**：

| 检查项 | 程序校验（`validate_council_materials`，确定性阻断/退修） | 语义核对（宿主自检 + Council 席位 + Codex 终审） |
|---|---|---|
| **32 KiB 总预算** | 沿用 `COUNCIL_CONTEXT_BYTES = 32 * 1024`：关口 B 校验「命令文本 + 全部 `--context-file`」UTF-8 总字节 ≤ 32 KiB；关口 A 校验 `r4-{body,evidence,brief}.md` 合计字节不超过 32 KiB。超限列出各文件字节数，**严禁程序截断**。 | 宿主压缩正文与证据摘要时优先保留争议完整段落、限定条件、反例与未核实项，不删除不利证据、不机械截尾。 |
| **逐项阻塞映射** | 基于冻结清单的 `pendingItems`，校验**实际内联的 `brief` 材料**必须逐项一对一包含每条 `id`、处置状态词及有效 `路径:行号`；**同席 ≥ 2 项时，一条处置绝不能覆盖同一席位的多项阻塞**。清单缺失（仅限升级前历史目录）时跳过该子校验。 | 核对处置措施是否实质回应阻塞点、收窄是否充分、驳回理由是否有直接证据支撑。 |
| **原文不符与定位失效** | ① 扫描实际内联材料与任务文本的工作区相对路径引用（`sota/...`、`report/...` 带 `:行号` 或 `:首行-末行`），验证普通文件存在且 `1 <= start <= end <= 总行数`；② 复用 `SNAPSHOT_REF` 校验 `sota/sources/<64位sha256>.md:行号` 存在、SHA-256 未篡改且行号有效；③ 对显式绑定精确 `路径:行号` 的逐字短摘录（`原文摘录：「…」`/`原文：「…」`）在对应行区间做空白规范化子串比对，不符即报「原文不符」；④ 维持 `check_locked_clauses` 对固定条文锚点的逐字校验。 | 核对转述语义是否准确反映一手原文、是否存在层级外推或沉默免除推断、版本和适用边界是否匹配。 |
| **旧版引用与版本一致** | 确定当前唯一受审工作稿（`r2→draft.json`、`r3→rev2.json`、`r4/resume-r4→rev3.json`）及其文首版本号（复用 `_VERSION_HEAD`）：① 校验 `r{n}-body.md` 文首版本号（若存在）与当前工作稿一致；② 校验内联材料、`sota/cross-check.md` 与任务文本（排除围栏代码块与更新历史节）中的 `report/<file>.md:行号` 现行定位指向当前工作稿，禁止把旧轮次工作稿误作现行受审稿引用；③ 若 `sota/cross-check.md` 存在，校验其引用的正文行号未越界。无文首版本行等可选历史元数据缺失时安全跳过。 | 核对摘要、比较表与正文各章节是否已同步更新口径、改写后的新命题是否错误沿用旧版「已核实」状态。 |

3. **双关口接入与失败/纠正路径**：
   - **关口 A：`Worker.check_resume_revision(wd, result)`（调度器侧，`resume-r4` 结束后、`r4` 启动前）**：
     - **先执行原有必需工作稿身份校验**：`rev3.json` 必须含有效 `report_file` 且与 `result["report_file"]` 一致，工作稿及 `r4-{body,evidence,brief}.md` 存在且非空，固定条文锚点完整；否则保留原有 `RuntimeError` 阻断与具体原因。
     - 再经 `safe_read`（`O_NOFOLLOW`）读取材料与冻结清单，调用 `validate_council_materials`；若失败，`run_stage` 将分类明细保存为 `resume_feedback`，在 `attempt < MAX_ATTEMPTS` 时注入下一次 `resume-r4` 提示要求**先逐条纠正**；连续失败则带具体原因中断并上报，**绝不静默截断，也不带病启动 `r4`**。
   - **关口 B：`council_context_problem(command, cwd)`（`guard_bash_input` hook 侧，`r2`/`r3`/`r4` 派发 `council-run.sh` 前）**：
     - 保持 `--check`/`--plan-only` 豁免与未设置 `SOTA_STAGE_CHECK_FILE` 时（裸测试目录）仅检查 32 KiB 预算和快照引用的向后兼容。
     - 当 `SOTA_STAGE_CHECK_FILE` 存在时，hook 读取该只读脱敏清单（普通文件校验、拒符号链接）并读取本次 `council-run.sh` 命令**实际传入的全部 `--context-file`**，对**实际内联的 brief** 逐项核对 `pendingItems`、32 KiB 预算、定位/摘录与工作稿版本一致性；若宿主重新编排材料时删掉任意单项映射或漏传 brief，hook 返回 `permissionDecision: "deny"` 与逐项缺失 ID 清单，提示先纠正再重发。
   - **终审链路不变性**：`Worker.review_materials()` 与 `Worker.run_review()` 保持读取完整 `final.md`、`diff.patch`、`sources.md`（含 `research.md` 与 `research_snapshot_excerpts`）、`objections.json`、`council.md` 与 `request.md`，不因前端送审精简缩减终审材料。

## 5. 测试与验收

### 5.1 验收条件与测试矩阵

| Issue 验收条件 | 分类 | 拟新增 / 更新用例与覆盖场景 | 预期结果 |
|---|---|---|---|
| 1. 首次全面复审与续做复核差异；新增阻塞须说明依据与实质影响；重大错误可阻塞、一般偏好列建议；缺少说明不能忽略真实否决 | CI 自动测试 | `discuss/test_worker.py`：① 对比首次 `r4` 与续做 `r4`（`revise=True`/`finalReview`）的 `build_prompt`；② **法定人数满足且存在强席位裸负面票（缺说明）**：分别验证兼容路径（`final_pass_blocked` 阻断）与原生路径（`quorum_met=True`、补记 `blocking`、保留 `passable=False` 告警而不丢票）；③ **法定人数满足且存在缺说明普通异议**：验证 `quorum_met=True` 并存且照常入账 `OPEN` 待终审对账；④ **`strategy` 模式 `voting_contract_problems`**：验证交付失败且原票保留。 | 首次与续做提示差异精确命中；缺失说明的真实否决与异议 100% 保留；严格匹配既有兼容/原生/`strategy` 门禁语义。 |
| 2. 合成样例验证反外推（平台双认证不能推接口任选；资料未提及不能推免除要求）；能补证限定至产品，无法补证收窄或保留核心阻塞；离线任务不联网 | CI 自动测试 | `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py`：① 校验 `rev2`/`rev3`/`rev4`/`resume-r4` 提示含两类反外推与收窄/保留阻塞口径；② 合成「认证外推」「未提及免除」样例验证证据/原文校验；③ 显式 `topic.offline=True` 覆盖 `r1`/修订/复审/终审全链路：不建 `ResearchSession`、`stage_settings` 注册 `WebSearch`/`WebFetch`/`Bash` matcher、`guard_bash_input` 拒绝 `WebSearch`/`WebFetch`/`--research`/`curl`/`wget` 且放行本地与 `council-run.sh`、`build_prompt`（含正式复审任务）与终审 `review_request` 移除冲突联网指令；④ 负例验证 `title`/`body`/`note` 含离线关键词及 `research.md` 声明**不误判**为离线；⑤ 非布尔 `offline` 显式报错。 | 两类反外推规则完整落盘；显式离线任务全链路可控禁网并移除终审联网要求；普通议题零误判。 |
| 3. 普通争议最多两轮定向补证，已有充分证据即停止；复用现有访问限制；抓取失败不编造核验状态 | CI 自动测试 | `discuss/test_research_exa.py`：① 验证 `rev2`/`rev3`/`rev4`/`resume-r4` 在有 `EXA_API_KEY` 时启动受控 `ResearchSession` 并在退出即吊销；② 同一争议两轮未果后第 3 轮被程序阻断（HTTP 502），引导收窄或保留阻塞；③ 首轮补证取得充分证据并写入 `research.md`「已核实」后第 2 轮被阻断早停；④ `run_stage` 重试（新建会话）及跨修订阶段（`rev2→rev3→resume-r4`）不重置同一争议补证额度；⑤ 复用 `public_source_url`/禁重定向/空正文/HTTP 错误不写快照且不伪造核验状态。 | 补证严格按命题编号跨重试/跨阶段两轮封顶并支持早停，访问限制完整复用，失败不落盘。 |
| 4. 按现有 32 KiB 总预算检查任务与材料；缺阻塞映射、原文不符、旧版引用或超限均先纠正，无法纠正给具体原因，不静默截断关键证据；区分程序校验与语义核对 | CI 自动测试 | `discuss/test_worker.py` & `test/worker.test.js`：① 32 KiB 临界与超限测试（零静默截断）；② **真实清理后关口 B 拦截测试**：经过真实 `run_stage("resume-r4")` → `run_stage("r4")`（执行真实 `safe_unlink("r4.json")` 与 `clear_objections_for_stages`）后，验证宿主重新编排内联 brief 删除单项映射仍被 hook 拦截，覆盖**同席多项阻塞（删第 2 项仍拦截）**、**普通 `r4` 续做清除后的普通异议 `O-<shortId>`** 与**终审回退 `FR-<seq>`**；③ 原文不符（越界行号、篡改快照、显式逐字摘录不符）与旧版引用（版本号冲突、引用旧 `-r1` 工作稿）拦截；④ 端到端 `test/worker.test.js` 验证退修纠正后进入 `r4` 与终审。 | 四类确定性错误在清理前后双关口均准确拦截，同席多项不互相覆盖，纠正后放行，关键证据零静默截断。 |
| 5. 覆盖摘要、比较表和正文冲突、历史材料缺字段及重大新异议回归；终审仍读取完整材料 | CI 自动测试 | `discuss/test_worker.py` & `discuss/test_final_review.py`：① 校验修订/复审/`resume-r4`/终审 `request.md` 覆盖「摘要、比较表和正文」跨章节冲突；② **区分两类历史材料**：(a) 具合法 `rev3.report_file` 但缺 `verdict.json` 新字段、`objections.json`、`research.md`、`cross-check.md`、文首版本行或冻结清单的历史目录安全降级通过；(b) **缺 `rev3.report_file` 或与 `resume-r4` 不一致**时 `check_resume_revision` 仍按原规则抛出明确阻断；③ 验证重大新异议仍触发阻塞且终审 `review_materials` 交付完整材料与 SHA-256 绑定。 | 可选历史元数据零误报，必需工作稿身份严格阻断，摘要/比较表/正文冲突与重大新异议回归全部通过。 |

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
   - **步骤**：① 使用合成技术调研议题触发 `resume-r4` 续做，观察宿主调用 `--research search/fetch --claim <ID>` 生成 `sota/sources/<sha256>.md` 快照且遵守两轮/会话安全阀上限、阶段结束后 `host-keys/*.research` 与 `stage-checks/*.json` 已清理；② 检查 `sota/r4-brief.md` 逐项阻塞映射与 `r4` 实际派发参数在 32 KiB 内且通过 hook 校验；③ 核对 Codex 独立终审事件流完整读取 `final.md`、`sources.md`（含首轮与修订补证引用快照片段）、`objections.json` 与 `council.md`。
   - **预期结果**：续做 `r4` 优先核查逐项阻塞闭环并保留重大错误审查权；无凭据泄露或残留文件；终审材料交付 100% 完整。
2. **真机显式离线合成议题可控禁网验收**
   - **环境**：同上自托管宿主机（保留 `EXA_API_KEY` 开启状态）。
   - **步骤**：使用显式 `offline: true` 的合成议题载荷（或配套站点透传字段后）运行 `r1`、修订与终审准备，核对：① 执行器未启动 `ResearchSession`、未签发 `SOTA_RESEARCH_TOKEN_FILE`、代理账本无 `/_research/*` 调用；② 宿主 `--settings` 已注册 `WebSearch`/`WebFetch`/`Bash` 离线 hook 且主动尝试联网工具会被拒绝；③ 终审 `request.md` 不含「联网抽查」要求。
   - **预期结果**：离线议题可控资料检索通道与内置联网工具零成功调用，终审按离线材料边界复核（同时知悉模型推理通信不在资料检索禁网范围内）。

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 失败模式 | 触发场景 | 缓解与降级策略 |
|---|---|---|
| **送审一致性程序校验误杀合法材料** | 阻塞映射写法灵活、历史目录缺少可选字段、或引文中含标点/折行差异导致逐字摘录误报 | ① 仅对可选历史元数据降级跳过对应子校验，必需工作稿身份严格保留原阻断；② 阻塞映射匹配冻结清单唯一 ID + 状态词 + 有效 `路径:行号`，不死板绑定固定排版；③ 逐字摘录校验仅作用于显式标注「原文摘录：/原文：」且绑定精确 `路径:行号` 的条目，并在比对前规范化空白与换行；④ hook 拒绝时给出清晰缺失 ID 与纠正提示。 |
| **同席多项阻塞或清理后丢上下文漏检** | 普通 `r4` 续做触发 `run_stage` 清理旧 `r4.json` 和本轮普通异议，或同席位含多项阻塞 | 在清理前由调度器冻结清单至 `STATE_DIR/stage-checks/`，分配逐项唯一 ID，并以 `0440` 只读脱敏副本经 `SOTA_STAGE_CHECK_FILE` 传给关口 B，按实际内联 brief 一对一校验。 |
| **修订阶段补证被重试或跨阶段重置** | `run_stage` 重试新建 `ResearchSession` 或模型删改 `sota/research.md` 轮次记录 | 调度器在 `STATE_DIR/revision-research/` 持久化各命题已用轮次，每次取私有记录与 `research.md` 较大值，并保留单会话 `4/6` 调用安全阀。 |
| **离线判定与实际隔离预期偏差** | 站点尚未提供 `topics.offline` 字段，或误以为 `PreToolUse` hook 等同 OS 级断网 | 本期严格只认显式 `topic.offline is True`（杜绝关键词误杀与模型自锁），并在 §3.2 与 §6.3 诚实声明护栏边界；如需站点开关/UI 或 OS 级网络命名空间隔离，建议另开独立 Issue。 |
| **与 #322 共用 `discuss/worker.py` 产生合并冲突** | #322（首轮站内检索）与 #324 并行修改 `ResearchSession`/`run_claude`/`build_prompt`/`VERSION` | 明确分工边界：#324 不触碰站内报告检索接口；合入代码 PR 前人工核对 `discuss/worker.py` 共用路径。 |

### 6.2 回滚边界

- 本期**无数据库迁移、无新表、无站点接口契约变更、无外部讨论组锁定变更、无新依赖、无部署脚本修改**。
- 若上线后发现程序校验误报或修订检索异常：按既有部署回滚流程将 `discuss/worker.py`（及配套站点版本）回退至上一稳定版本即可生效；无需数据回滚，已生成的 `sota/sources/<sha256>.md`、`sota/cross-check.md` 与 `sota/r4-brief.md` 完全兼容旧版执行器与终审链路；私有运行态 `revision-research/` 与 `stage-checks/` 会被旧版安全忽略。
- 极端情况下可通过移除 `/etc/ai-sota-discuss-research.env` 中的 `EXA_API_KEY`（无在途议题时重启 `ai-sota-discuss`）独立关闭 Exa 受控检索，不影响其他功能。

### 6.3 需人工确认的节点与假设

1. **假设 A（修订补证两轮限制与单会话安全阀）**：普通争议按 `sota/research.md` 稳定命题编号跨重试/跨修订阶段累计最多 2 轮（每轮至多 1 次 `search` + 2 次 `fetch`），单次修订会话另设总调用安全阀 `search=4, fetch=6`（低于 `r1` 的 `12/12`）。请维护者确认该额度是否符合预期。
2. **假设 B（显式离线字段与工具护栏边界）**：本期按「不改队列与站点表结构」红线，**只认显式 `topic.offline is True`**，不从自由文本或模型可写 `research.md` 推断；离线禁网通过禁用 `ResearchSession`、`stage_settings` 注册 `WebSearch`/`WebFetch`/`Bash` matcher、`guard_bash_input` 拒绝联网工具与抓取命令、以及移除提示词和终审 `request.md` 冲突联网指令实现，明确不含 OS 级 `--network=none` 隔离与站点后台 `topics.offline` 开关。请维护者确认本期边界，若需站点 UI/表字段或 OS 级断网隔离请另立 Issue。
3. **假设 C（代码 PR 合并与 #322 顺序）**：本改动涉及执行器，须人工合并并在真实服务器以合成议题验收；若 #322 先行合入，本 PR 合并前须同步重基并核对 `discuss/worker.py` 共用路径。

## 7. 实施顺序

预计总改动量约 650–950 行（核心逻辑集中在 `discuss/worker.py`，其余为单测、端到端测试与文档），属于单一子系统（讨论执行器），**适合在 1 个可控的小型 Code PR（≤ 1,000 行）内按 4 个独立可测小步提交完成**：

1. **步骤 1：增量复核模式、反外推/跨章节提示词升级与门禁对齐校验**
   - 在 `discuss/worker.py` 新增 `is_r4_resume_review`，更新 `STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt` 与 `review_request`（首次 `r4` vs 续做 `r4`、新增阻塞依据与实质影响、反外推两类规则、摘要/比较表/正文冲突与压缩保限定条件）。
   - 在 `discuss/test_worker.py` 补齐提示词差异、兼容/原生路径法定人数与强席异议并存、普通异议入账并存及 `strategy` 交付失败回归。
2. **步骤 2：显式离线全链路契约与按命题两轮定向补证**
   - 在 `discuss/worker.py` 新增 `is_offline_topic`、`offline_bash_fetch_call`，扩展 `stage_settings`（注册离线 `WebSearch`/`WebFetch` matcher）、`guard_bash_input`、`build_prompt`、`review_request`；扩展 `canonical_research_command` 与 `ResearchSession`（支持 `--claim <ID>`、跨重试/跨阶段私有计数、两轮硬封顶、充分证据早停与会话安全阀）。
   - 在 `discuss/test_research_exa.py`、`discuss/test_worker.py`、`discuss/test_final_review.py` 补齐离线全链路、非关键词误判、两轮封顶、早停、跨重试/跨阶段不重置与失败不留快照测试。
3. **步骤 3：清理前冻结待核清单、送审前一致性校验器与双关口接入**
   - 在 `discuss/worker.py` 新增 `freeze_stage_check_manifest`、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems`，在 `prepare_r4_resume` 与 `run_stage` 清理前冻结清单并分配逐项唯一 ID；接入关口 A（`check_resume_revision` 保留必需工作稿身份阻断 + 退修重试）与关口 B（`council_context_problem` 读 `SOTA_STAGE_CHECK_FILE` 并核对实际内联 brief）。
   - 同步 `test/worker.test.js`、`discuss/test_final_review.py` 的 `resume-r4` 合成桩，补齐真实清理后删除单项映射拦截（同席多项、普通异议、终审回退）、32 KiB 超限不截断、原文不符、旧版引用及两类历史材料分离回归。
4. **步骤 4：版本与文档同步及全量自检**
   - 提升 `discuss/worker.py` `VERSION` 至 `1.18.0`，同步项目版本至 `v1.84.0`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）并更新 `docs/discussion-worker.md`。
   - 运行全量 Python 单元测试、`npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge`。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `offline_bash_fetch_call` 识别常见直接网络抓取命令行（`curl`/`wget`/`fetch`/`http`/`xh`/`aria2c`/`lynx`/`w3m` 等）及跳过包装器（如 `env`/`timeout`/`bash -c`）的词法复用细节（与 `host_review_call` 保持风格一致，由单测覆盖正/负样例）。
- `sota/research.md` 中命题编号、已核实状态与已用补证轮次的宽松结构化解析正则（兼容历史自由格式；解析不到时以私有 `STATE_DIR/revision-research/` 计数兜底）。
- `validate_council_materials` 内部各子校验器的拆分、空白与标点规范化规则，以及 `check_resume_revision` 对 `r4` 命令文本预留的最小字节余量与明细提示措辞。
- `ResearchSession` 在修订阶段的错误提示文案（保持既有 `r1` `test_research_exa.py` 断言 100% 兼容）。
- `guard_bash_input` 读取 `SOTA_STAGE_CHECK_FILE` 与 `--context-file` 时的普通文件/`O_NOFOLLOW` 有界读取封装细节。
