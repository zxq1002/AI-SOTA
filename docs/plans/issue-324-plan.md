# 讨论组第四轮续做增量复核、针对性补证与送审一致性检查（一期）方案设计

> 版本 v1.83.1 · 更新日期 2026-12-26 · 状态：待实施
> 关联议题：Relates to #324 · 关联文档：[议题申请与讨论执行器](../discussion-worker.md) · [安全与敏感信息](../security.md)

## 1. 问题与目标

### 1.1 现状与痛点

当前 `discuss/worker.py`（执行器 `v1.17.0`）已支持第 4 轮续做前修订（`resume-r4`）、跨章节口径核对（`sota/cross-check.md`）、首轮 Exa 受控资料核验（`ResearchSession`）以及 32 KiB 派发前体量检查（`council_context_problem`）。但在实际多轮复审与第 4 轮续做中仍存在三类影响单次修订收敛质量的痛点：

1. **第 4 轮续做缺乏增量复核优先级**：首次进入 `r4` 与经过 `resume-r4` 修订后的 `r4` 续做沿用同一份通用复审模板，席位在续做时容易脱离历史阻塞闭环与本次变更主线，或把非实质风格偏好升级为阻塞；同时缺少对「新增阻塞须给依据与实质影响」的显式要求。
2. **争议命题修订易发生无据外推、缺乏受控补证与可靠离线隔离**：修订阶段（`rev2`/`rev3`/`rev4`/`resume-r4`）尚未接入首轮已有的受控 Exa 检索会话（`ResearchSession`），容易出现「平台支持两种认证 → 推断某具体接口可任选」「资料未提及 → 推断免除要求」等外推错误；同时缺少多来源从严的离线判定、覆盖全部可检索执行身份的工具权限/环境阻断及隔离不可用时的 Fail-Closed 停止路径。
3. **送审前缺少确定性一致性与必需材料结构校验，材料压缩易丢限定条件**：派发前 hook（`council_context_problem`）目前仅检查 32 KiB 总字节数，`check_resume_revision` 仅检查工作稿路径一致、三文件存在非空与固定条文锚点；缺少对正式 `r2`/`r3`/`r4` 实际内联三件套（`body`/`evidence`/`brief`）齐全性与结构字段的核验、逐项阻塞处置映射、引用越界或原文摘录不符、误引旧轮次工作稿路径/版本标记等问题往往要到席位跑完或终审才暴露。此外，普通 `r4` 续做在 `run_stage` 清理旧 `r4.json` 和本轮普通异议后，派发前 hook 无法再从工作区可靠恢复完整待闭环项。

### 1.2 可量化成功标准

- **复核模式清晰区分且现有门禁零改动**：单测验证首次 `r4`（全面复审）与续做 `r4`（增量复核）的提示与任务书差异；严格沿用既有 `verdict_quorum_met`、`check_review`、`missing_strong_objections`、`final_pass_blocked` 及 `strategy` 交付失败语义——缺少依据说明绝不能让程序忽略真实强席位否决或普通异议。
- **修订补证提示词有界、阶段共享硬配额清晰**：修订阶段复用 `ResearchSession` 访问限制（公网 HTTPS、禁重定向、凭据隔离、退出清理）；普通争议按命题最多两轮定向补证与充分即停作为提示词和修订记录要求；程序仅对每个修订阶段的全部命题共享 `search=4`、`fetch=4` 硬上限（阶段内重试复用剩余配额，搜索与抓取各自第 5 次确定性被拒），不新增补证状态机；`r1` 预算（`12/12`）不变。
- **离线任务多源从严判定、全身份可验证隔离且 Fail-Closed**：建立「可信任务标记 → 管理员明确指令 → 议题明确指令 → 本地声明」四源优先级与冲突从严裁决，模型生成材料绝不得解除已生效的离线限制，并区分普通离线场景描述；覆盖首轮、修订、复审与独立终审全部可检索执行身份，通过工具权限与 `bwrap --unshare-net` 执行环境阻断外部检索，无法可靠隔离时确定性停止相关执行并说明具体原因。
- **双关口覆盖必需材料三件套、结构与一致性，零静默截断**：清理旧结果前冻结逐项待核清单，通过只读脱敏文件传给派发前 hook；在关口 A（`check_resume_revision`）与关口 B（`council_context_problem`）共享校验器执行 32 KiB 总预算、必需材料三件套齐全非空与错轮拦截、必需结构字段、逐项阻塞映射、原文/快照定位、旧版引用校验；发现问题先纠正，无法纠正报具体原因，绝不静默截断关键证据。
- **历史兼容与终审完整度 100% 保持**：严格区分「必需工作稿身份与三件套齐全非空」（刚性阻断）与「可选历史元数据」（缺失时安全降级）；摘要/比较表/正文冲突与重大新异议具备完整回归用例；Codex 独立终审继续完整读取全部必读材料并保持原 SHA-256 与逐项异议对账规则。

## 2. 范围与非目标

### 2.1 本期范围

1. **常规修订、`resume-r4` 与复核材料编排调整**（仅改动站点侧执行器 `discuss/worker.py`）：
   - 区分首次 `r4` 全面审查与续做 `r4` 增量复核（优先核查历史阻塞闭环、本次变更及跨章节关联段落，保留全文重大问题审查权）。
   - 明确新增阻塞须说明依据与实质影响、新发现重大错误可阻塞、一般偏好列建议；锁定「缺少说明不能让程序忽略真实否决」，按现有兼容/原生/`strategy` 判定路径分别保持门禁语义不变。
2. **争议命题定向补证、反外推规则与修订阶段受控检索**：
   - 在常规修订（`rev2`/`rev3`/`rev4`）与 `resume-r4` 提示词中固化「先查直接一手原文 → 记录版本、位置、支持范围和未核实项 → 同步正文、`sota/research.md` 与送审材料」闭环，明确禁止两类外推谬误，无可用检索能力时仅用已有材料，证据不足则收窄结论或保留阻塞。
   - 将「普通争议按命题最多两轮定向补证、证据充分即停」写入提示词和 `sota/research.md` 修订记录规范；向非离线修订阶段开放 `ResearchSession` 复用现有 5 参数规范命令、URL 校验、禁止重定向、凭据隔离与退出清理，**每个修订阶段共享 `search=4`、`fetch=4` 硬配额**（阶段内重试复用剩余配额，不按命题重置、不以调用次数推算轮次、不新增补证状态机）。抓取失败如实报错且不编造核验状态。
3. **离线任务多源从严判定、全链路可验证隔离与 Fail-Closed 停止**：
   - 实现 `resolve_offline_policy(topic, wd)`：以可信任务标记（可选 `topic.offline` 与私有离线锁）、管理员明确指令（`resumeGuidance.note`）、议题明确指令（标题/正文/再审议要求）、本地声明为四源优先级，冲突从严，模型生成材料不得解除离线限制，普通离线场景描述不误判。
   - 实现 `verify_offline_isolation(stage, model_config)` 与受保护 CLI 包装器 `prepare_offline_bin`：覆盖 Exa、宿主 Claude Code（工具禁用 + 空 MCP + `PreToolUse` hook + `bwrap --unshare-net` 封装非入口 Bash 命令）、Council 席位（兼容 Claude、原生 Claude/Codex/OpenCode 包装器）、Codex 独立终审（受保护 `codex` 包装器 + `review_request` 移除联网要求 + `derive_review` 审计事件流）。任何活跃执行身份无法可验证隔离时立即停止并报告原因。
4. **送审前一致性检查（含必需材料三件套与结构字段）与压缩保护**：
   - 在清理旧结果与异议前冻结逐项待核清单（区分同席多项阻塞），在关口 A（`check_resume_revision`）与关口 B（`council_context_problem`）共享校验器 `validate_council_materials`，覆盖 32 KiB 总预算、`r2`/`r3`/`r4` 三件套齐全非空与轮次匹配、必需结构字段、逐项阻塞映射、原文/快照定位及旧版引用校验；明确区分程序校验与语义核对。
   - 将「比较表」与限定条件同步纳入跨章节口径核对（`sota/cross-check.md`）、材料压缩保护及 Codex 终审 `request.md`。
5. **文档、测试与版本同步**（实施阶段完成）：
   - 补充 `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py` 及 `test/worker.test.js` 合成样例测试。
   - 同步 `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` 与 `discuss/worker.py` 的 `VERSION`（实施 PR 升 minor 至站点 `v1.84.0`、执行器 `1.18.0`）。

### 2.2 明确非目标与红线

- **不修改队列与站点业务接口**：不改 `src/services/topics.js`、`src/routes/topics.js`、数据库 schema 或后台页面（不新增 `topics.offline` 数据库列或后台开关；当前领取载荷 `brief()` 在 `src/routes/topics.js:830-834` 不含 `offline`，执行器通过多来源判定兼容无该字段任务与未来透传字段）。
- **不新增评审或模型调用**：不增加额外 Council 轮次、不新增独立裁判模型、不增加 Codex 终审次数。
- **不新增补证状态机或独立账本**：不持久化按命题计数的补证状态，不引入跨议题知识库，不以调用次数推算轮次。
- **不修改外部讨论组仓库与模型路由**：不改 `AI-Discussion-Group` 代码、`discuss/discussion-group.lock`（维持 `5b228194e990cb848513e4eb55d771062977d825`）、`discuss/claude-routes.default.json`、席位投票权重、法定人数、票源校验、必需交付或 Codex 终审材料交付规则。
- **不触碰研发流水线控制面与部署回滚命令**：不改 `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`、`deploy/`。
- **与 #322（首轮站内检索）明确分离**：本期不接入站内已发布报告检索或 `/mcp/reports`，不改动 `r1` 站内检索路径；合入代码 PR 前须核对双方在 `discuss/worker.py` 共用函数（`VERSION`、`ResearchSession`、`build_prompt`、`run_claude`、`guard_bash_input`）上的并发改动并避免冲突。
- **仅使用合成样例**：测试与文档严禁包含真实报告正文、生产运行目录或任何敏感凭据。

## 3. 现状与约束

### 3.1 相关模块与当前数据流

```mermaid
flowchart LR
  S["rev3 / 历史 r4 阻塞 / 终审全员复审"] --> OFF["resolve_offline_policy<br/>(四源从严 + 私有离线锁)"]
  OFF --> ISO["verify_offline_isolation<br/>(离线Fail-Closed探针)"]
  ISO --> FZ["freeze_stage_check_manifest<br/>(清理前冻结逐项待核清单)"]
  FZ --> RR["resume-r4<br/>(共享4/4检索配额 + 写r4三件套)"]
  RR --> CRR["关口 A: Worker.check_resume_revision<br/>(工作稿身份 + 三件套结构 + O_NOFOLLOW一致性校验)"]
  CRR -->|不通过: 带原因重试一次| RR
  CRR -->|通过| R4["r4 阶段宿主会话<br/>(注入只读脱敏 SOTA_STAGE_CHECK_FILE)"]
  R4 --> HOOK["关口 B: guard_bash_input<br/>(离线拦截/bwrap封装 + validate_council_materials)"]
  HOOK -->|deny: 具体原因要求先纠正| R4
  HOOK -->|放行| ENTRY["scripts/council-run.sh<br/>(五席 + 互评 + verdict.json)"]
  ENTRY --> CHK["Worker.check_review<br/>(强席补记 + 普通异议入账 + 独立法定人数)"]
  CHK --> FIN["final + Codex 独立终审<br/>(完整材料 + 离线包装器与事件审计)"]
```

- **任务载荷与续做触发契约（站点 → 执行器，只读消费）**：`src/routes/topics.js:830-834` 的 `brief()` 当前返回 `id`/`publicId`/`title`/`body`/`status`/`workdir`/`createdAt`/`queuedAt`/`reportBodyMaxWords`/`reportType`/可选 `kind` 与 `review`（不含 `offline`）；`topics.resumeGuidance()` 透传 `id`/`queuedAt`/`note`/`stage`/`review`/`revise`/`legacy`/`previousFinalQueuedAt`；终审 `REQUIRES_COUNCIL: true` 时由 `Worker.run_topic()` 合并出 `{"stage": "r4", "revise": True, "finalReview": seq}`。
- **受控检索与 hook 契约（现有 `r1` Exa 链路）**：`run_claude()` 仅在 `stage == "r1" and EXA_API_KEY` 时启动 `ResearchSession`，将短效随机令牌写入 `host-keys/<hex>.research`（`0640`），通过 `LoopbackProxy._dispatch_research` 响应 `/_research/{search,fetch}`。现有 `stage_settings()` 仅注册 `"Bash"` 的 `PreToolUse` matcher，`guard_bash_input()` 默认向 Bash 命令前置 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE`，仅放行规范 5 参数单条 `worker.py --research search|fetch <arg>`。快照经 `public_source_url()`、`NoResearchRedirect` 校验后以 `sota/sources/<sha256>.md` 落盘，终审经 `research_snapshot_excerpts()` 附入 `sources.md`。
- **宿主运行模式与隔离现状**：`run_claude()` 以 `--permission-mode bypassPermissions` 启动宿主会话；`deploy/agent-launch.sh` 为模型进程设置 `--no-new-privs`；`deploy/discuss-setup.sh` 已配置 `/usr/bin/bwrap` 与 `bwrap-userns-restrict` 支持非特权用户建立用户/网络命名空间；`CouncilDispatch` 已以独立 `SEAT_USER` 运行兼容 Claude 席位（`--tools "" --setting-sources ""` + 代理仅 `/v1/messages`）；独立终审 `Worker.run_review()` / `run_review_process()`（`discuss/worker.py:11484`）运行只读副本 `codex-review.sh`（`--sandbox read-only`）。
- **状态清理与跨进程边界**：`Worker.run_stage(wd, "r4")` 启动前删除旧 `sota/stages/r4.json` 并在非终审回退、非 `strategy` 路径清除本轮普通异议；`guard_bash_input` 运行在模型用户（`AGENT_USER`）hook 子进程中，不能读取调度器私有 `STATE_DIR`，只能只读访问由调度器写入 `MODEL_CONFIG_DIR`（`0440`）的受控脱敏文件。调度器进程经固定 `HOME_FD` 与逐级 `O_NOFOLLOW` 的 `safe_read` 读取讨论目录。

### 3.2 兼容性、安全边界与部署限制

- **必需校验与可选历史元数据分离**：
  - `check_resume_revision` 严格保留 `discuss/worker.py:11827-11841` 原契约：`rev3.json` 必须提供有效 `report_file` 且与 `resume-r4` 结果的 `report_file` 一致，工作稿与本轮 `r4-{body,evidence,brief}.md` 齐全且非空，固定条文锚点完整；缺失或不一致保留原阻断。
  - 仅对**可选历史元数据**（缺失 `verdict.json` 新字段、`objections.json`、`sota/research.md`、`sota/cross-check.md`、工作稿缺失标准文首版本行、或升级前已完成 `resume-r4` 缺少冻结待核清单）安全降级跳过对应可选子校验。
- **信任、隔离与模型推理通信边界**：
  - `EXA_API_KEY` 保留在 `_WORKER_ONLY_ENV`，绝不进入模型子进程、CLI 参数或 `--settings`；短效检索令牌在每次 `run_claude` 的 `finally` 块内随 `research.closed.set()`、`with research.lock: pass` 与文件删除立即失效；`SOTA_STAGE_CHECK_FILE` 脱敏文件与 `MODEL_CONFIG_DIR/offline-bin/<run_id>/` 受保护包装器均在 `finally` 中立即删除。
  - **模型推理通信与外部资料检索区分**：宿主 Claude Code、Council 席位及终审 Codex 与其模型推理 API（或本机 `LoopbackProxy` `/v1/messages`）的通信为模型运行所必需，不属于外部资料检索；离线隔离阻断全部外部资料检索、网页搜索、页面抓取与任意可联网 Bash/MCP 入口。
  - **离线隔离 Fail-Closed 边界**：针对未修改外部脚本的离线场景，通过工具权限参数、空 MCP、`PreToolUse` hook、`bwrap --unshare-net` 与调度器持有的受保护 CLI 包装器建立可验证隔离；**若宿主机缺失 `bwrap` userns 能力、CLI 版本不支持禁用参数、或当前冻结席位包含无法可验证隔离的提供方（如本期未确认断网能力的 `agy`），执行器绝不降级放行，而是确定性停止相关执行并明确上报缺失隔离的身份与原因**。
- **部署与合并限制**：改动涉及执行器 `discuss/worker.py`，代码 PR 须人工合并并在真实部署环境使用合成议题验收；不改变维护模式、零在途发布与部署回滚命令。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 常量 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `discuss/worker.py` | `VERSION`、`STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt`、`review_request`、`derive_review` | `discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `ResearchSession`、`LoopbackProxy._dispatch_research`、`stage_settings`、`guard_bash_input`、`run_claude`、`run_review`、`run_review_process` | `discuss/test_research_exa.py`、`discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `council_context_problem`、`Worker.prepare_r4_resume`、`Worker.run_stage`、`Worker.check_resume_revision`、`Worker.run_topic` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`test/worker.test.js` |
| 拟新增（辅助函数/常量） | `discuss/worker.py` | `REVISION_RESEARCH_STAGES`、`REVISION_RESEARCH_MAX_SEARCH`、`REVISION_RESEARCH_MAX_FETCH`、`is_r4_resume_review`、`resolve_offline_policy`、`verify_offline_isolation`、`prepare_offline_bin`、`freeze_stage_check_manifest`、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems` | `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py` |
| 已有（只读复用，不修改） | `discuss/worker.py` | `COUNCIL_CONTEXT_BYTES`、`SNAPSHOT_REF`、`canonical_research_command`、`research_cli`、`public_source_url`、`NoResearchRedirect`、`research_snapshot_excerpts`、`check_locked_clauses`、`verdict_quorum_met`、`skipped_stages`、`final_pass_blocked`、`check_review`、`check_review_result`、`missing_strong_objections`、`review_materials` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`discuss/test_discussion_compat.py` |
| 已有（只读参照，不修改） | `src/routes/topics.js`、`src/services/topics.js` | `brief`（`:830-834`）、`requeue`、`resumeGuidance` | `test/worker.test.js` |
| 已有（更新用例） | `discuss/test_worker.py` | 新增首次/续做 `r4` 差异、门禁一致性、反外推、离线多源冲突从严与防解除、全入口拒网与 Fail-Closed、双关口三件套齐全/结构/错轮/冻结拦截、历史缺字段与必需身份分离回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_research_exa.py` | 新增修订阶段共享 `4/4` 配额、多命题不重置、阶段内重试复用剩余配额、search 与 fetch 各自第 5 次被拒、`r1` 保持 `12/12`、两轮指引/充分即停、抓取失败不编造核验状态、离线零签发令牌测试 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_final_review.py` | 同步 `resume-r4` 合成桩输出合规三件套与逐项阻塞映射，补充离线终审 `request.md`、终审 `codex` 包装器、事件流 `web_search` 审计拒收、摘要/比较表/正文冲突与完整材料交付回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `test/worker.test.js` | 同步 `FAKE_CLAUDE` 的 `resume-r4` 合规三件套与逐项阻塞映射，补充缺映射/漏材料先退修再通过的端到端回归 | `npm test`（node:test） |
| 已有（实施 PR 同步文档与版本） | `docs/discussion-worker.md`、`CHANGELOG.md`、`README.md`、`package.json`、`package-lock.json` | 补充四轮续做增量复核、修订共享 `4/4` 配额、多源离线从严隔离与 Fail-Closed、三件套送审一致性说明；同步版本至 `v1.84.0` / worker `1.18.0` | `npm run check:pre-merge`、`npm run check:sensitive` |

### 4.2 改动模块一：首次第四轮全面复审、续做增量复核与现有门禁对齐

1. **模式判定契约（`is_r4_resume_review(topic)`）**：仅在 `stage == "r4"` 启用双模式；当且仅当 `resumeGuidance.stage == "r4"` 且 `resumeGuidance.revise is True`（含 `legacy` 确认实质阻塞后置位）或 `resumeGuidance.finalReview` 为正整数时判为**续做增量复核**，其余 `r4` 场景均判为**首次全面复审**。`r2`/`r3` 始终为全面复审。
2. **提示词与正式 Task 差异（`build_prompt`）**：
   - **首次 `r4`**：标注为「首次第 4 轮全面复审」，要求完整核查全文核心结论、证据链、跨章节口径与适用边界。
   - **续做 `r4`**：标注为「第 4 轮续做增量复核」，要求宿主在正式 Council Task 前部写明三级优先级：① **优先核查历史阻塞闭环**（逐项对照 `r4-brief.md` 冻结待核项 ID 与续做说明执行情况）；② **核查本次变更与直接关联段落**（摘要、比较表、落地段、实施路线、评级/降级规则与证据限定条件）；③ **保留全文重大问题审查权与新增阻塞规范**（新发现重大错误可阻塞；新增阻塞须写明依据——真实 `路径:行号`、冻结条文锚点或一手原文定位——及实质影响；一般偏好、措辞润色列为建议）。
3. **严格对齐既有门禁语义（只读复用，绝不忽略真实否决）**：依据说明属提示词与复审写作规范，程序层不做基于说明完整度的过滤或降级。

| 门禁维度 | 既有实现权威位置 | 本期预期行为（缺依据说明时亦然） |
|---|---|---|
| **法定人数（`quorum_met`）** | `verdict_quorum_met`（`worker.py:4814-4818`） | 仅由 `depth`、`complete`、`quorum_met`、`collected_only` 决定，独立于强席与普通异议；法定人数满足可与存在异议并存。 |
| **强席位阻塞与无法解析表决** | `missing_strong_objections` / `check_review`（`worker.py:5014-5032, 11652-11682`） | `strong_objections` 或 `strong_unparsed` 即使缺说明仍原样补记到 `blocking`（`source="worker"`），绝不丢弃原票。 |
| **兼容 / `strategy` 路径终审门槛** | `final_pass_blocked(..., compat=True)`（`worker.py:4853-4866`） | 要求可信判定四字段齐全；任一不满足、强席异议、无法解析或票源不足 2 家均阻断通过。 |
| **原生路径终审门槛** | `final_pass_blocked(..., compat=False)`（`worker.py:4867-4874`） | 法定人数、交付、不可解析或票源不足时阻断；否则保留 `quorum_met=True` 与补记的 `blocking` 驱动修订并记录 `passable=False` 告警。 |
| **普通异议对账** | `check_review` / `update_objections_ledger`（`worker.py:11652-11653`） | `ordinary_objections` 独立入账 `OPEN`，不改 `quorum_met`、不升格为强席否决；缺说明同样入账待终审核销。 |
| **`strategy` 负面票交付失败** | `check_review`（`worker.py:11635-11637`） | `voting_contract_problems` 非空时沿用既有契约抛出 `RuntimeError` 判交付失败、原票保留。 |

### 4.3 改动模块二：定向补证边界、反外推规则与多源从严离线隔离

1. **修订阶段受控检索与共享配额（不新增补证状态机）**：
   - **提示词与修订记录要求**：在 `STAGE_PROMPTS["revise"]`、`resume-r4` 及 `build_prompt` 明确：对争议命题先查直接一手原文，在 `sota/research.md` 记录版本/发布日期、原文位置、支持范围和未核实项，再同步正文、`research.md` 及送审材料。**普通争议按命题最多两轮定向补证，已有充分一手证据即刻停止**（由宿主在修订记录中自律标注并由复审/终审核对）；无可用检索能力时仅用已有材料，证据不足则收窄结论或保留核心阻塞。
   - **程序硬限制（共享 `4/4`，复用阶段内重试额度）**：
     - 保持 `r1` 预算（`search=12, fetch=12`）及既有 5 参数规范命令 `worker.py --research search|fetch <arg>` 完全不变（不新增命令行参数、不解析 `research.md` 状态早停、不按调用次数推算轮次、不持久化按命题计数文件）。
     - 向非离线修订阶段 `REVISION_RESEARCH_STAGES = ("rev2", "rev3", "rev4", RESUME_REVISION)` 开放 `ResearchSession`，完整继承 `public_source_url`、`NoResearchRedirect`、512 KiB 响应上限、20 秒超时、30,000 字符上限、同 URL 缓存、凭据隔离及 `finally` 立即吊销令牌与删除密钥文件。
     - **每个修订阶段的全部命题共享 `REVISION_RESEARCH_MAX_SEARCH = 4`、`REVISION_RESEARCH_MAX_FETCH = 4`**（不按命题重置）；搜索与抓取各自第 5 次调用由 `ResearchSession` 确定性返回 HTTP 502 `ResearchError`。
     - **阶段内重试额度复用**：`Worker.run_stage(wd, stage)` 进入单个修订阶段时在内存中初始化该阶段共享配额 `{"search": 4, "fetch": 4}` 与 URL 快照缓存，跨该阶段内 `attempt` 重试（含额度等待续做）传入 `run_claude` → `ResearchSession` 复用，避免重试新建会话重新获得额度；进入下一修订阶段时启用新阶段的 `4/4` 配额。每次 `run_claude` 仍独立签发短效 `research_key` 并在 `finally` 清理。
     - 抓取失败、空正文或超限返回明确 HTTP 502 错误，绝不写空快照或编造核验状态；未配置 `EXA_API_KEY` 时不创建会话；`draft`/`r2`/`r3`/`r4`/`final` 仍不创建 `ResearchSession`。
2. **反外推规则与三方同步**：
   - 明确禁止两类外推谬误：① 平台/体系层支持多种机制（如支持认证方式 A 与 B），不能推出某具体产品或接口可任选 A/B，能补证则限定至具体产品/接口；② 资料未提及某项要求或限制，不能推出「免除该要求」，无法补证则收窄结论或保留核心阻塞。
   - 修订后须同步正文（含摘要、比较表与正文段落）、`sota/research.md` 与 `r{n}-{body,evidence,brief}.md`；扩展 `sota/cross-check.md` 与终审 `request.md`，将「摘要、比较表和正文之间相互矛盾或丢失限定条件」纳入主体自相矛盾核查范围。
3. **离线任务多来源优先级、冲突从严与防解除（`resolve_offline_policy(topic, wd)`）**：
   - 按以下四源优先级读取并输出裁决结果（`OFFLINE` / `ONLINE` / `UNSPECIFIED`）及触发依据（兼容 `src/routes/topics.js:830-834` 当前 `brief()` 不含 `offline` 字段的现实）：
     1. **可信任务标记**：`topic.get("offline")`（布尔 `True`→`OFFLINE`、`False`→`ONLINE`、缺失/`None`→`UNSPECIFIED`；显式非布尔且非 `None` 抛出 `RuntimeError`）；同时读取模型不可写的私有离线锁 `STATE_DIR/offline-lock/<topic_hash>.json`（随议题结束清理）。
     2. **管理员明确指令**：`topic.get("resumeGuidance", {}).get("note")` 中的显式离线/禁检索指令（如声明行 `离线模式：是` / `外部检索：禁止` / `offline: true`，或约束动作「禁止/不得/严禁/仅限本地/关闭/禁用」搭配外部检索对象「外部检索/联网检索/联网核验/外部资料检索/访问外部网络/外网抓取」）。
     3. **议题明确指令**：`topic.get("title")`、`topic.get("body")`（含再审议要求）中的同类显式离线/禁检索指令。
     4. **本地声明**：工作区显式离线声明文件（`input/offline`、`sota/offline.flag`）或 `sota/research.md` 顶部的显式离线声明行。
   - **冲突从严与防解除不变量**：
     - **冲突从严**：任一来源判为 `OFFLINE` 即强制整体为 `OFFLINE`（如 `topic.offline=False` 但管理员 `note` 或议题明确禁检索 → `OFFLINE`；`topic.offline=True` 但议题或本地声称允许联网 → `OFFLINE`），记录冲突来源与依据至后台动态/日志。
     - **模型生成材料不得解除离线限制**：一旦可信来源或已有判定确立 `OFFLINE`，调度器立即写入私有锁 `STATE_DIR/offline-lock/<topic_hash>.json`；后续模型改写 `sota/research.md`、删除本地声明或写入「允许联网 / `offline: false`」绝无法解除离线状态。
     - **区分普通离线场景描述**：仅描述「离线推理、离线部署、离线缓存、离线同步、离线评估、离线场景架构」等业务内容而不含明确禁检索指令的文本判为 `UNSPECIFIED`，不误判为离线任务。
     - **防偷懒边界**：若仅由模型可写的 `sota/research.md` 触发离线，程序仍从严禁网并记后台告警；既有 `r1` 失败门槛与终审语义复核仍禁止以虚假离线声明代替必需的外部调研。
4. **全执行身份可验证隔离与 Fail-Closed 停止（`verify_offline_isolation(stage, model_config)`）**：
   - 明确区分**模型推理通信**（各身份与推理 API 或本机 `LoopbackProxy` `/v1/messages` 的通信，予以保留）与**外部资料检索**（全部阻断）。
   - 覆盖全部可检索阶段（`r1`/`rev2`/`rev3`/`rev4`/`resume-r4`）、复审（`r2`/`r3`/`r4`）、定稿与终审（`final` / `run_review`）：
     1. **Exa 通道禁用**：离线任务全阶段不创建 `ResearchSession`、不写 `host-keys/*.research`、不注入检索环境变量。
     2. **宿主 Claude Code（`run_claude`）**：工具权限层传 `--disallowedTools WebSearch,WebFetch` 与空 MCP `--strict-mcp-config`（`{"mcpServers":{}}`），`--settings` 同步写入 `permissions.deny`（拒绝 `WebSearch`、`WebFetch`、`mcp__*`）及 `PreToolUse` matcher（`WebSearch`、`WebFetch`、`Bash`、`mcp__.*`）；执行环境层由 `guard_bash_input` 拒绝非入口的联网工具与 `--research`，并将宿主发起的**全部非入口 Bash 命令**（含 `curl`/`wget`/`python3`/`node`/`nc` 等任意可联网命令）封装至 `bwrap --unshare-user --unshare-net` 空网络命名空间执行（保留工作区读写与 `/dev/null` 输入）；`r1`/`r2`/`r3`/`r4` 仅放行严格单条简单命令 `scripts/council-run.sh`（拒拼接、重定向与命令替换），写稿/修订/定稿阶段禁止调用 `council-run.sh`。
     3. **Council 席位（经 `scripts/council-run.sh` 派发）**：兼容 Claude 席位已由独立 `SEAT_USER` 以 `--tools "" --setting-sources ""` + 代理仅 `/v1/messages` 运行；原生 Claude/Codex/OpenCode 席位由调度器在 `MODEL_CONFIG_DIR/offline-bin/<run_id>/`（`0750`、调度器持有、`AGENT_USER` 只读、`finally` 清理）生成受保护 CLI 包装器并由 hook 前置 `PATH`——`claude` 包装器强制 `--tools ""`、`--setting-sources ""` 与空 `--strict-mcp-config`；`codex` 包装器剥离联网/绕沙箱参数并强制 `-c web_search="disabled"`、`-c mcp_servers={}`、`--sandbox read-only`（依赖已验证 `bwrap --unshare-net`）；`opencode` 包装器仅在预检确认当前版本支持并生效禁用 `webfetch`/`websearch`/`bash`/MCP 权限时放行。**`agy` 或任何无法可验证阻断外部检索的席位提供方，直接触发 Fail-Closed 停止**。
     4. **独立终审 Codex（`run_review` / `run_review_process`，`discuss/worker.py:11484`）**：经受控 Python 跳板在 `agent-launch.sh` 重设 `PATH` 后前置 `MODEL_CONFIG_DIR/offline-bin/<run_id>/`，使只读副本 `codex-review.sh` 调用受保护 `codex` 包装器；`review_request()` 移除「联网抽查关键一手来源」要求并替换为离线材料核对与伪造联网声明投 `REVISE`；`derive_review()` 审计终审事件流，离线任务若出现 `web_search` 或外部检索工具调用事件，直接判 `valid=False, passed=False` 拒绝采纳。
     5. **提示词与正式 Task 同步**：`build_prompt()` 离线时移除 `r1`/修订/`final` 中所有冲突联网指令及 `--research` 指导，要求宿主在正式 Council Task 开头声明离线边界。
     6. **Fail-Closed 停止路径**：任何离线阶段/终审启动前执行 `verify_offline_isolation` 探针，核验 ① `bwrap --unshare-user --unshare-net` 真实可用且出网被拒；② 当前阶段全部活跃执行身份（宿主 CLI 禁用参数、Council 冻结席位清单每家 runner、终审 `codex` 包装器及 `PATH` 命中）均具备可验证隔离。**任一项不可用或存在未验证隔离的活跃身份时，立即停止相关执行，不签发检索凭据、不启动模型子进程，抛出明确 `RuntimeError` 说明缺失隔离的具体身份与原因**。

### 4.4 改动模块三：清理前冻结待核清单、必需材料结构与双关口一致性检查

1. **清理前冻结逐项待核清单（`freeze_stage_check_manifest`）**：
   - **时序不变量**：续做 `r4` 在 `prepare_r4_resume` 启动 `resume-r4` **之前**冻结待核清单至 `STATE_DIR/stage-checks/<topic_hash>.json`；随后 `run_stage(wd, "r4")` 执行 `safe_unlink("r4.json")` 和 `clear_objections_for_stages` 不重新反推待核项，直接沿用冻结清单直至 `r4` 采纳或议题结束清理。常规复审（`r2`/`r3`/首次 `r4`）同样在 `run_stage` 清理前冻结。
   - **逐项唯一标识**：强席位阻塞按席位内逐条分配 `B-<seat>-<n>`（附 `seat`/`seatLabel`/`location`），普通异议（含清理前本轮 `r4` 异议）按 `O-<shortId>` 分配，终审回退项分配 `FR-<seq>`（含被 `REJECT` 的异议 ID），绝不因同席多项互相覆盖。
   - **受控只读传递至关口 B**：`run_claude()` 在 `r2`/`r3`/`r4` 将冻结清单的**脱敏子集**（含 `stage`/`mode`/`finalReview`/`workdir`/`reportFile`/`reportVersion` 与 `pendingItems` 的 ID/角色/定位指纹，不含 `sourceContent` 或任何私有原文/令牌）写入 `MODEL_CONFIG_DIR/stage-checks/<hex>.json`（`0440`、`AGENT_USER` 只读），经 `SOTA_STAGE_CHECK_FILE` 传入并在 `finally` 立即删除。
2. **职责边界划分（程序校验 vs 语义核对）**：

| 检查项 | 程序校验（`validate_council_materials`，确定性阻断/退修） | 语义核对（宿主自检 + Council 席位 + Codex 终审） |
|---|---|---|
| **必需材料齐全、非空与轮次匹配** | 正式 `r2`/`r3`/`r4` 与 `resume-r4` 必须同时具备本轮三件套：`sota/r{n}-body.md`、`sota/r{n}-evidence.md`、`sota/r{n}-brief.md`（普通文件、拒符号链接、非空、不含 NUL）；关口 B 核验 `council-run.sh` **实际传入的 `--context-file`** 完整包含本轮三份文件，且拒绝混入旧轮次同名送审文件（如 `r4` 传 `r3-body.md`）。`r1` 沿用原有 `r1-brief`/`r1-evidence`（再审议含 `r1-body`）约定。 | 核对节选是否保留争议完整段落、是否隐瞒不利证据或遗漏关键限定条件。 |
| **必需结构字段** | ① `r{n}-body.md` 至少含 1 个 Markdown 章节标题行（排除围栏代码块），通过 `check_locked_clauses`；② `r{n}-evidence.md` 在有 `sota/research.md` 的在线场景须含至少 1 条「命题/条目标识 + 核验状态词 + URL/快照定位或缺口说明」，离线/纯本地/缺历史 `research.md` 场景允许无外部 URL 但仍须非空并标明边界；③ `r{n}-brief.md` 须含至少 1 项有效 `路径:行号` 定位；续做 `r4` 有管理员 `note` 时含「续做说明执行情况」及有效定位；`sota/cross-check.md` 存在时核验已纳入跨章节对照或引用。 | 核对证据与结论的逻辑支撑强度、缺口评估是否诚实、跨章节口径是否真正统一。 |
| **32 KiB 总预算** | 沿用 `COUNCIL_CONTEXT_BYTES = 32 * 1024`：关口 B 校验「命令文本 + 全部实际 `--context-file`」UTF-8 总字节 ≤ 32 KiB；关口 A 校验 `r4` 三件套合计 ≤ 32 KiB。超限列出各文件字节数，**严禁程序截断**。 | 宿主压缩正文与证据摘要时优先保留争议完整段落、限定条件、反例与未核实项。 |
| **逐项阻塞映射** | 基于冻结清单 `pendingItems`，校验**实际内联的 `brief`** 逐项一对一包含每条唯一 ID、处置状态词及有效 `路径:行号`；**同席 ≥ 2 项时，一条处置不能覆盖多项**。升级前无冻结清单时跳过该子校验。 | 核对处置是否实质回应阻塞点、收窄是否充分、驳回理由是否有直接证据。 |
| **原文不符与定位失效** | ① 扫描实际内联材料与任务文本的 `sota/...`、`report/...` 路径行号，核验普通文件存在且行号不越界；② 复用 `SNAPSHOT_REF` 校验快照存在、SHA-256 未篡改且行号有效；③ 对显式绑定精确 `路径:行号` 的逐字短摘录做空白规范化子串比对，不符即报「原文不符」；④ 维持 `check_locked_clauses`。 | 核对转述语义是否准确反映一手原文、是否存在层级外推或沉默免除推断。 |
| **旧版引用与版本一致** | 确定当前唯一受审工作稿（`r2→draft.json`、`r3→rev2.json`、`r4/resume-r4→rev3.json`）及文首版本号（`_VERSION_HEAD`）：① 若 `r{n}-body.md` 存在文首版本号须与当前工作稿一致；② 内联材料、`sota/cross-check.md` 与任务文本（排除围栏代码块与更新历史节）中的 `report/<file>.md:行号` 现行定位须指向当前工作稿；③ `sota/cross-check.md` 存在时引用行号不得越界。缺文首版本行等可选历史元数据安全跳过。 | 核对摘要、比较表与正文各章节口径是否同步更新、改写命题是否误用旧版「已核实」状态。 |

3. **双关口接入与失败/纠正路径**：
   - **关口 A：`Worker.check_resume_revision(wd, result)`（调度器侧，`resume-r4` 结束后、`r4` 启动前）**：先保留 `discuss/worker.py:11827-11841` 原有必需工作稿身份校验；再经 `safe_read`（`O_NOFOLLOW`）读取磁盘 `r4` 三件套与冻结清单，调用 `validate_council_materials`；不通过时保存 `resume_feedback` 退修一次（`attempt < MAX_ATTEMPTS`），连续失败带具体原因中断，绝不静默截断或带病启动 `r4`。
   - **关口 B：`council_context_problem(command, cwd)`（`guard_bash_input` hook 侧，`r2`/`r3`/`r4` 派发 `council-run.sh` 前）**：保持 `--check`/`--plan-only` 豁免；`SOTA_STAGE_CHECK_FILE` 存在时读取只读脱敏清单（拒符号链接）并读取本次命令**实际传入的全部 `--context-file`**，统一执行 `validate_council_materials`。仅传 `brief` 漏传 `body`/`evidence`、空材料、错轮文件、结构缺失、删除单项阻塞映射、原文不符、旧版引用或超限均返回 `permissionDecision: "deny"` 与逐项纠正原因。
   - **终审链路不变性**：`Worker.review_materials()` 与 `Worker.run_review()` 仍完整交付 `final.md`、`diff.patch`、`sources.md`（含 `research.md` 与 `research_snapshot_excerpts`）、`objections.json`、`council.md` 与 `request.md`。

## 5. 测试与验收

### 5.1 验收条件与测试矩阵

| Issue 验收条件 | 分类 | 拟新增 / 更新用例与覆盖场景 | 预期结果 |
|---|---|---|---|
| 1. 首次全面复审与续做复核差异；新增阻塞须说明依据与实质影响；重大错误可阻塞、一般偏好列建议；缺少说明不能忽略真实否决 | CI 自动测试 | `discuss/test_worker.py`：① 对比首次 `r4` 与续做 `r4`（`revise=True`/`finalReview`）的 `build_prompt`；② 法定人数满足且存在缺说明强席位负面票：分别验证兼容路径（`final_pass_blocked` 阻断）与原生路径（`quorum_met=True`、补记 `blocking`、保留 `passable=False` 告警）；③ 法定人数满足且存在缺说明普通异议：验证并存且入账 `OPEN`；④ `strategy` 模式 `voting_contract_problems` 验证交付失败且原票保留。 | 首次与续做提示差异精确命中；缺失说明的真实否决与异议 100% 保留；严格匹配既有门禁语义。 |
| 2. 合成样例验证反外推（平台双认证不能推接口任选；资料未提及不能推免除要求）；能补证限定至产品，无法补证收窄或保留核心阻塞；离线任务多源冲突从严、实测各入口被拒且无外部资料请求、隔离不可用 Fail-Closed | CI 自动测试 | `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py`：① 校验修订与 `resume-r4` 提示含两类反外推与收窄/保留阻塞口径，合成样例验证证据校验；② 离线多源判定回归：无 `offline` 字段任务的议题/管理员明确禁检索指令生效、冲突从严（`offline=False`+明确禁检索→`OFFLINE`、`offline=True`+声称允许联网→`OFFLINE`）、仅本地声明生效且告警、普通离线场景描述（「离线部署/离线推理/离线缓存」）不误判、模型改写 `research.md` 或写 `offline: false` 无法解除私有离线锁、非布尔 `offline` 报错；③ 启动本机回环 HTTP 桩模拟外部资料端点，实测离线模式下 Exa、`WebSearch`、`WebFetch`、`mcp__*`、Bash `curl`/`python3` 请求、Council 席位包装器、终审 `codex` 包装器均被拒且桩服务收到 **0 次请求**；终审事件流出现 `web_search` 时 `derive_review` 判无效不通过；④ 隔离不可用回归：模拟 `bwrap` 不可用或冻结席位含 `agy` 时执行器确定性停止、不签发检索凭据、不启动模型子进程并说明原因。 | 反外推完整覆盖；四源从严与防解除正确；全部可验证检索入口被拒且零外部请求；隔离不可用 100% Fail-Closed。 |
| 3. 分别验证两轮补证指引与充分即停、阶段内多命题共享配额、搜索及抓取各自第 5 次被拒；复用访问限制，抓取失败不编造核验状态 | CI 自动测试 | `discuss/test_research_exa.py`：① 校验 `rev2`/`rev3`/`rev4`/`resume-r4` 提示含「普通争议按命题最多两轮、证据充分即停」与修订记录要求；② 有 `EXA_API_KEY` 时修订阶段启动 `ResearchSession` 并在退出即吊销，保持 5 参数命令不变；③ 同一阶段多命题共享 `search=4, fetch=4`（跨不同查询/URL 不重置），阶段内 `run_stage` 重试（新建 `ResearchSession`）复用剩余配额不重置，搜索第 5 次与抓取第 5 次各自返回 HTTP 502 被拒；④ `r1` 预算仍为 `12/12`；⑤ 复用 `public_source_url`/禁重定向/空正文/HTTP 错误不写快照且不编造核验状态。 | 两轮指引与早停写入提示；修订阶段严格共享 `4/4`、重试不重置、两类第 5 次均被拒；`r1` 不受影响；失败不落盘。 |
| 4. 按 32 KiB 总预算检查任务与材料；缺必需材料/结构/阻塞映射、原文不符、旧版引用或超限均先纠正，无法纠正给具体原因，不静默截断；区分程序校验与语义核对 | CI 自动测试 | `discuss/test_worker.py` & `test/worker.test.js`：① 32 KiB 临界与超限测试（零截断）；② 常规复审（`r2`/`r3`/`r4`）与续做 `r4` 重新编排后分别**漏传 `body`、漏传 `evidence`、漏传 `brief`、空材料、错轮文件（如 `r4` 传 `r3-body.md`）、缺必需结构字段**均被拒绝并给出具体纠正原因；③ 真实 `run_stage("resume-r4")` → `run_stage("r4")` 清理后删除单项阻塞映射仍被关口 B 拦截（覆盖同席多项阻塞、普通异议 `O-<shortId>`、终审回退 `FR-<seq>`）；④ 原文不符（越界行号、篡改快照、显式逐字摘录不符）与旧版引用（版本号冲突、引用旧工作稿）拦截；⑤ 端到端 `test/worker.test.js` 验证退修纠正后进入 `r4` 与终审。 | 三件套齐全、结构、映射、定位、版本与 32 KiB 在双关口均准确拦截，纠正后放行，零静默截断。 |
| 5. 覆盖摘要、比较表和正文冲突、历史材料缺字段及重大新异议回归；终审仍读取完整材料 | CI 自动测试 | `discuss/test_worker.py` & `discuss/test_final_review.py`：① 校验修订/复审/`resume-r4`/终审 `request.md` 覆盖「摘要、比较表和正文」跨章节冲突；② 两类历史材料分离：(a) 具合法 `rev3.report_file` 与非空三件套但缺 `verdict.json` 新字段、`objections.json`、`research.md`、`cross-check.md`、文首版本行或冻结清单的历史目录安全降级通过；(b) 缺 `rev3.report_file` 或与 `resume-r4` 不一致仍严格阻断；③ 验证重大新异议仍触发阻塞且终审 `review_materials` 交付完整材料与 SHA-256 绑定。 | 可选历史元数据零误报，必需工作稿身份严格阻断，冲突与重大新异议回归全部通过。 |

### 5.2 CI 自动测试命令与通过标准

实施阶段须全部通过以下自动化检查：

- `python3 -B -s -m unittest discuss/test_worker.py discuss/test_research_exa.py discuss/test_final_review.py discuss/test_discussion_compat.py`（全部 PASS，退出码 0）
- `npm test`（含 `test/worker.test.js` 与全仓测试，全部 PASS，退出码 0）
- `npm run check:sensitive` 与 `npm run check:pre-merge`（无敏感信息、版本号与文档同步合规）
- 正式 CI 中带 `DISCUSSION_GROUP_DIR` 运行 `discuss/test_discussion_compat.py`（核对锁定讨论组脚本兼容）

### 5.3 部署前人工核验项

本需求涉及执行器核心流程（Issue 已标注「涉及执行器，代码 PR 人工合并，需真实部署验收」）。以下项目依赖真实自托管部署环境、真实模型 CLI 与可选 `EXA_API_KEY` 出站，须在代码 PR 人工合并后按以下清单核验（请维护者在 Issue #324「维护者预核验」段以 Markdown 复选框登记，未完成 `- [ ]`，完成后改为 `- [x]`）：

1. **真机合成议题第 4 轮续做与修订共享 `4/4` 配额验收**
   - **环境**：已部署新版本执行器（`v1.18.0`）的自托管宿主机（UID 隔离、`Delegate=yes`、配置 `EXA_API_KEY`、锁定讨论组提交不变）。
   - **步骤**：① 合成技术调研议题触发 `resume-r4` 续做，核对修订阶段 `ResearchSession` 共享 `search=4/fetch=4`（第 5 次被拒）、快照落盘 `sota/sources/<sha256>.md` 且阶段退出后 `host-keys/*.research` 与 `stage-checks/*.json` 已清理；② 核对 `r4` 实际派发内联本轮三件套且通过 32 KiB 与阻塞映射校验；③ 核对 Codex 终审完整读取 `final.md`、`sources.md`、`objections.json` 与 `council.md`。
   - **预期结果**：续做 `r4` 优先核查阻塞闭环并保留重大问题审查权；无凭据泄露或残留文件；终审材料 100% 完整。
2. **真机离线合成议题隔离与 Fail-Closed 验收**
   - **环境**：同上自托管宿主机（保留 `EXA_API_KEY` 开启、`bwrap` 可用；另备不含 `agy` 的全可验证隔离配置与默认含 `agy` 配置各测一次）。
   - **步骤**：① 对显式禁检索合成议题，在全可验证隔离配置下运行 `r1`/修订/终审，核对零 `ResearchSession`/零 `/_research/*` 调用、宿主与终审外部检索均被拒、`offline-bin` 已清理、终审 `request.md` 无联网要求；② 在含未验证隔离席位（如 `agy`）或禁用 `bwrap` 环境下触发离线任务，核对立即 Fail-Closed 停止并给出具体原因。
   - **预期结果**：可隔离配置下外部资料检索零成功请求（模型推理通信正常）；隔离不可用时 100% 停止且原因明确。

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 失败模式 | 触发场景 | 缓解与降级策略 |
|---|---|---|
| **默认五席含 `agy` 导致离线任务停止** | 生产默认配置含 `agy` 顾问席，本期无法可验证阻断其外部检索能力 | 按 Issue 硬要求 Fail-Closed 停止并明确报告缺失隔离的席位；运维如需运行离线任务，可使用全部支持可验证隔离的席位配置，或在后续 Issue 为 `agy` 增补可验证断网机制。 |
| **离线指令词法误判或漏判** | 自由文本出现「离线」字样或隐晦禁检索表达 | 严格区分「普通离线场景描述」（仅技术语境词，放行）与「明确禁检索指令」（显式声明头或约束动词 + 外部检索对象），并由冲突从严单测与负例集回归锁定；后续若站点新增 `topics.offline` 字段可直接走最高优先级可信标记。 |
| **送审三件套或结构校验误杀合法材料** | 历史目录缺 `research.md`/版本行，或摘录含空白/换行差异 | 严格分离必需项（`rev3.report_file`、本轮三件套齐全非空、基础结构与有效定位）与可选历史元数据（缺 `research.md` 时允许无 URL 但须注明边界，缺版本行/冻结清单安全跳过）；逐字摘录仅校验显式绑定精确 `路径:行号` 条目并规范化空白。 |
| **清理后丢待核项或同席多项覆盖** | `run_stage("r4")` 清理旧 `r4.json` 与本轮异议 | 清理前冻结清单至 `STATE_DIR/stage-checks/`，分配逐项唯一 ID，经 `0440` 只读脱敏副本传给关口 B 按实际内联 brief 一对一核验。 |
| **与 #322 共用 `discuss/worker.py` 产生合并冲突** | #322 与 #324 并行修改 `ResearchSession`/`run_claude`/`build_prompt`/`VERSION` | 本期不触碰站内报告检索接口；合入代码 PR 前人工核对 `discuss/worker.py` 共用路径。 |

### 6.2 回滚边界

- 本期**无数据库迁移、无新表、无站点接口契约变更、无外部讨论组锁定变更、无新依赖、无部署脚本修改**。
- 回滚只需按既有流程将 `discuss/worker.py`（及配套站点版本）回退至上一稳定版本；无需数据回滚，已生成的 `sota/sources/<sha256>.md`、`sota/cross-check.md`、`sota/r4-brief.md` 均兼容旧版；私有运行态 `stage-checks/` 与 `offline-lock/` 会被旧版安全忽略。
- 极端情况下可通过移除 `/etc/ai-sota-discuss-research.env` 中的 `EXA_API_KEY`（无在途议题时重启 `ai-sota-discuss`）独立关闭 Exa 受控检索，不影响其他功能。

### 6.3 需维护者确认的假设与决策点

1. **假设 A（离线任务遇未验证隔离席位如 `agy` 时 Fail-Closed）**：按 Issue「通过工具权限或执行环境阻断全部可用外部检索通道，无法可靠隔离时停止相关执行并说明原因」要求，本期不放行无法可验证断网的 `agy` 离线执行。请维护者确认该取舍；若需要默认五席均支持离线执行，建议另立 Issue 扩展 `agy` 隔离能力或为站点增加 `topics.offline` 字段与后台校验。
2. **假设 B（无 `offline` 字段时的多源离线指令规则）**：鉴于本期红线不改 `src/routes/topics.js`、`src/services/topics.js` 与表结构，执行器在 `topic.offline` 缺失时通过管理员 `resumeGuidance.note`、议题明确禁检索指令及本地声明实现立即可达的离线判定，并采用冲突从严与私有单向锁防解除。请维护者确认该词法与优先级边界。
3. **假设 C（代码 PR 合并与 #322 顺序）**：本改动涉及执行器，须人工合并并在真实服务器以合成议题验收；若 #322 先行合入，本 PR 合并前须同步重基并核对 `discuss/worker.py` 共用路径。

## 7. 实施顺序

预计总改动量约 700–1,000 行（核心逻辑集中在 `discuss/worker.py`，其余为测试与文档），属于单一子系统（讨论执行器），**适合在 1 个可控的小型 Code PR（≤ 1,000 行）内按 4 个独立可测小步提交完成**：

1. **步骤 1：增量复核模式、反外推/跨章节提示词升级与门禁对齐校验**
   - 新增 `is_r4_resume_review`，更新 `STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt` 与 `review_request`（首次 `r4` vs 续做 `r4`、新增阻塞依据与实质影响、两类反外推、两轮补证指引与充分即停、摘要/比较表/正文冲突与压缩保限定条件）。
   - 在 `discuss/test_worker.py` 补齐提示词差异、兼容/原生路径法定人数与强席异议并存、普通异议入账并存及 `strategy` 交付失败回归。
2. **步骤 2：修订阶段共享 `4/4` 受控检索与多源离线从严隔离（Fail-Closed）**
   - 扩展 `ResearchSession` 与 `Worker.run_stage` / `run_claude`（修订阶段共享 `search=4, fetch=4`，阶段内重试复用剩余配额，不改 5 参数命令、`r1` 保持 `12/12`）。
   - 新增 `resolve_offline_policy`、`verify_offline_isolation`、`prepare_offline_bin`，更新 `stage_settings`、`guard_bash_input`（非入口 Bash `bwrap --unshare-net` 封装 + 工具/MCP 拒用）、`run_claude`、`run_review`/`run_review_process`、`review_request` 与 `derive_review`（离线事件流审计）。
   - 更新 `discuss/test_research_exa.py`、`discuss/test_worker.py`、`discuss/test_final_review.py` 覆盖共享 `4/4`、第 5 次被拒、多源冲突从严与防解除、回环桩零外网请求及隔离不可用 Fail-Closed。
3. **步骤 3：清理前冻结待核清单、必需材料三件套与结构校验双关口接入**
   - 新增 `freeze_stage_check_manifest`、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems`，在 `prepare_r4_resume` 与 `run_stage` 清理前冻结清单并分配逐项唯一 ID；接入关口 A（`check_resume_revision`）与关口 B（`council_context_problem`）。
   - 同步 `test/worker.test.js`、`discuss/test_final_review.py` 的 `resume-r4` 合成桩三件套，补齐漏传 `body`/`evidence`/`brief`、空材料、错轮文件、缺结构、清理后同席多项/普通异议/终审回退、32 KiB 零截断、原文不符、旧版引用及两类历史材料分离回归。
4. **步骤 4：版本与文档同步及全量自检**
   - 提升 `discuss/worker.py` `VERSION` 至 `1.18.0`，同步项目版本至 `v1.84.0`（`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`）并更新 `docs/discussion-worker.md`。
   - 运行全量 Python 单元测试、`npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge`。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `resolve_offline_policy` 识别显式禁检索指令与排除普通离线场景描述的具体正则/词表，以及 `STATE_DIR/offline-lock/` 原子写入辅助细节（由正/负样例与冲突用例单测锁定）。
- `prepare_offline_bin` 为 `codex` 包装器剥离联网/绕沙箱参数的选项解析细节，以及 `opencode` 版本能力探测命令与权限配置格式（以实际支持版本实测为准，无法确认即 Fail-Closed）。
- `guard_bash_input` 调用 `bwrap --unshare-user --unshare-net` 的只读/可写绑定参数细节（需确保不破坏工作区读写与临时文件、不泄露调度器私有目录，同时阻断外部网络与命名空间外逃）。
- `validate_council_materials` 内部各子校验器的拆分、空白规范化规则、`r{n}-evidence.md` 条目结构识别正则，以及 `check_resume_revision` 与 hook 返回的明细提示措辞。
- `ResearchSession` 在修订阶段共享配额耗尽时的错误文案（保持既有 `r1` `test_research_exa.py` 断言 100% 兼容）。
