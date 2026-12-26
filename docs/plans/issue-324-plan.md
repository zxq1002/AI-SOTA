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
- **离线任务多源从严判定、请求级明文推理代理与 Fail-Closed**：四源优先级冲突从严，私有锁仅完成/取消终态清理，区分普通离线场景描述；覆盖含 `draft` 的全部 10 阶段、预检与终审，进程树默认运行于 `bwrap --unshare-user --unshare-net`，配按 UID 隔离的 UDS→loopback 中继与**受控明文推理代理**（禁不透明 CONNECT，重序列化转发并拒服务端检索/远程 MCP/外部 URL 引用）；按 `host` / `seat` / `final_review` 三角色区分策略（终审只读绑 `<wd>` 并允许读材命令），任一条件不满足即停止。
- **双关口覆盖必需材料三件套、宿主可达清单与一致性，零静默截断**：清理前冻结清单（排除 `affected` 将清除的旧异议，固化 `B-<seat>-<n>`/`O-<shortId>`/`FR-<seq>` 并在 `prepared` 写入 `manifestRequired` 标记），同一脱敏文件注入 `resume-r4` 及 `r2`/`r3`/`r4` 并由 `build_prompt` 内联给宿主；双关口共享校验器执行 32 KiB 预算、三件套齐全非空与错轮拦截、结构字段、逐项映射、原文/快照定位及旧版引用校验；严禁静默截断。
- **历史兼容与终审完整度 100% 保持**：严格区分「必需工作稿身份与三件套齐全非空」（刚性阻断）与「可选历史元数据」（缺失时安全降级）；摘要/比较表/正文冲突与重大新异议具备完整回归用例；Codex 独立终审继续完整读取全部必读材料并保持原 SHA-256 与逐项异议对账规则。

## 2. 范围与非目标

### 2.1 本期范围

1. **常规修订、`resume-r4` 与复核材料编排调整**（仅改动站点侧执行器 `discuss/worker.py`）：
   - 区分首次 `r4` 全面审查与续做 `r4` 增量复核（优先核查历史阻塞闭环、本次变更及跨章节关联段落，保留全文重大问题审查权）。
   - 明确新增阻塞须说明依据与实质影响、新发现重大错误可阻塞、一般偏好列建议；锁定「缺少说明不能让程序忽略真实否决」，按现有兼容/原生/`strategy` 判定路径分别保持门禁语义不变。
2. **争议命题定向补证、反外推规则与修订阶段受控检索**：
   - 在常规修订（`rev2`/`rev3`/`rev4`）与 `resume-r4` 提示词中固化「先查直接一手原文 → 记录版本、位置、支持范围和未核实项 → 同步正文、`sota/research.md` 与送审材料」闭环，明确禁止两类外推谬误，无可用检索能力时仅用已有材料，证据不足则收窄结论或保留阻塞。
   - 将「普通争议按命题最多两轮定向补证、证据充分即停」写入提示词和 `sota/research.md` 修订记录规范；向非离线修订阶段开放 `ResearchSession` 复用现有 5 参数规范命令、URL 校验、禁止重定向、凭据隔离与退出清理，**每个修订阶段共享 `search=4`、`fetch=4` 硬配额**（阶段内重试复用剩余配额，不按命题重置、不以调用次数推算轮次、不新增补证状态机）。抓取失败如实报错且不编造核验状态。
3. **离线任务多源从严判定、全链路进程级隔离与 Fail-Closed 停止**：
   - `resolve_offline_policy(topic, wd)`：四源优先级冲突从严（预留 `topic.offline` 与跨重试/重启保留的私有锁、管理员 `note`、议题明确指令、本地声明），模型材料不得解除离线，普通离线场景描述不误判。
   - `verify_offline_isolation`、`prepare_offline_bin`、`verify_locked_scripts`、`OfflineInferenceBridge` 及 `bwrap_offline_command`：覆盖全部 10 阶段（含 `draft`）、预检、Council 与终审；以默认断网 `bwrap --unshare-user --unshare-net --ro-bind / /`、按 UID 隔离的 UDS→loopback 明文中继与**请求级明文推理代理**为硬边界（严禁不透明 CONNECT，按宿主/席位区分 CLI 工具策略，运行时脚本校验排除 `scripts/tests`），不满足即停止（见 §4.3）。
4. **送审前一致性检查（含宿主可达冻结清单、三件套与结构字段）与压缩保护**：
   - 清理前冻结清单（仅收不被 `affected` 清除的保留异议，`prepared` 写清单标记）并统一注入 `resume-r4` 及 `r2`/`r3`/`r4`；关口 A/B 共享 `validate_council_materials`，执行 32 KiB、三件套齐全/结构/错轮、逐项映射、定位与旧版引用校验（见 §4.4）。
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
  FZ --> RR["resume-r4<br/>(共享4/4检索配额 + 注入冻结清单 + 写r4三件套)"]
  RR --> CRR["关口 A: Worker.check_resume_revision<br/>(工作稿身份 + 三件套结构 + O_NOFOLLOW一致性校验)"]
  CRR -->|不通过: 带原因重试一次| RR
  CRR -->|通过| R4["r4 阶段宿主会话<br/>(注入同一脱敏冻结清单; 离线默认bwrap断网+UDS桥)"]
  R4 --> HOOK["关口 B: guard_bash_input<br/>(纵深拦截 + validate_council_materials)"]
  HOOK -->|deny: 具体原因要求先纠正| R4
  HOOK -->|放行| ENTRY["scripts/council-run.sh<br/>(五席 + 互评 + verdict.json)"]
  ENTRY --> CHK["Worker.check_review<br/>(强席补记 + 普通异议入账 + 独立法定人数)"]
  CHK --> FIN["final + Codex 独立终审<br/>(完整材料 + 离线包装器与事件审计)"]
```

- **任务载荷与续做触发契约（站点 → 执行器，只读消费）**：`src/routes/topics.js:830-834` 的 `brief()` 当前返回 `id`/`publicId`/`title`/`body`/`status`/`workdir`/`createdAt`/`queuedAt`/`reportBodyMaxWords`/`reportType`/可选 `kind` 与 `review`（不含 `offline`）；`topics.resumeGuidance()` 透传 `id`/`queuedAt`/`note`/`stage`/`review`/`revise`/`legacy`/`previousFinalQueuedAt`；终审 `REQUIRES_COUNCIL: true` 时由 `Worker.run_topic()` 合并出 `{"stage": "r4", "revise": True, "finalReview": seq}`。
- **受控检索与 hook 契约（现有 `r1` Exa 链路）**：`run_claude()` 仅在 `stage == "r1" and EXA_API_KEY` 时启动 `ResearchSession`，将短效随机令牌写入 `host-keys/<hex>.research`（`0640`），通过 `LoopbackProxy._dispatch_research` 响应 `/_research/{search,fetch}`。现有 `stage_settings()` 仅注册 `"Bash"` 的 `PreToolUse` matcher，`guard_bash_input()` 默认向 Bash 命令前置 `unset SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE`，仅放行规范 5 参数单条 `worker.py --research search|fetch <arg>`。快照经 `public_source_url()`、`NoResearchRedirect` 校验后以 `sota/sources/<sha256>.md` 落盘，终审经 `research_snapshot_excerpts()` 附入 `sources.md`。
- **宿主运行模式与隔离现状**：`run_claude()` 以 `--permission-mode bypassPermissions` 启动宿主会话；`stage_settings()`（`discuss/worker.py:1003-1019`）保留用户/项目 hooks 与插件；`run_preflight()`（`:10065`）与宿主派发的 `council-run.sh` 执行位于模型可写讨论目录的 `$HOME/scripts/`；`deploy/agent-launch.sh` 设置 `--no-new-privs` 并重设 `PATH`；`deploy/discuss-setup.sh`（`:333-366, 500-520`）已配置 `/usr/bin/bwrap`（`bwrap-userns-restrict`）并将锁定讨论组 `scripts/` 安装为 root 所有只读副本 `REVIEW_SCRIPTS_DIR`；独立终审 `run_review_process()`（`:11484`）经 `codex-review.sh` 调用 `codex`（脚本硬编码 `-c 'web_search="live"'`）。
- **状态清理与跨进程边界**：`Worker.run_stage(wd, "r4")` 启动前删除旧 `sota/stages/r4.json` 并在非终审回退、非 `strategy` 路径清除本轮普通异议；`guard_bash_input` 运行在模型用户（`AGENT_USER`）hook 子进程中，不能读取调度器私有 `STATE_DIR`，只能只读访问由调度器写入 `MODEL_CONFIG_DIR`（`0440`）的受控脱敏文件。调度器进程经固定 `HOME_FD` 与逐级 `O_NOFOLLOW` 的 `safe_read` 读取讨论目录。

### 3.2 兼容性、安全边界与部署限制

- **必需校验与可选历史元数据分离**：
  - `check_resume_revision` 严格保留 `discuss/worker.py:11827-11841` 原契约：`rev3.json` 必须提供有效 `report_file` 且与 `resume-r4` 结果的 `report_file` 一致，工作稿与本轮 `r4-{body,evidence,brief}.md` 齐全且非空，固定条文锚点完整；缺失或不一致保留原阻断。
  - 仅对**可选历史元数据**（缺失 `verdict.json` 新字段、`objections.json`、`sota/research.md`、`sota/cross-check.md`、工作稿缺失标准文首版本行、或升级前已完成 `resume-r4` 缺少冻结待核清单）安全降级跳过对应可选子校验。
- **信任、隔离与模型推理通信边界**：
  - `EXA_API_KEY` 保留在 `_WORKER_ONLY_ENV`，绝不进入模型子进程、CLI 参数或 `--settings`；短效检索令牌在每次 `run_claude` 的 `finally` 块内随 `research.closed.set()`、`with research.lock: pass` 与文件删除立即失效；`SOTA_STAGE_CHECK_FILE`、`MODEL_CONFIG_DIR/offline-bin/<run_id>/`、隔离 `HOME`/临时目录及按 UID 隔离的 UDS 套接字均在 `finally` 清理（私有离线锁 `STATE_DIR/offline-lock/` 仅在议题完成或取消时清理）。
  - **模型推理通信与外部资料检索区分**：推理须经调度器托管的**受控明文推理代理**转发（按 `AGENT_USER`/`SEAT_USER` 独立可遍历 UDS 目录 + 命名空间内 loopback TCP→UDS 中继），转发前过滤 JSON 请求体，拒绝服务端检索、远程 MCP 与危险特性头。**离线模式严禁不透明 HTTPS CONNECT**；直连出网与 DNS 由内核 `--unshare-net` 物理阻断。
  - **Fail-Closed 硬边界与三角色分工**：安全边界仅由「`bwrap --unshare-user --unshare-net` + 受控明文推理代理（校验后重序列化）」承担；argv 包装器、`PreToolUse` hook、`init` 断言与事件流审计仅作纵深防御。按 **`host`（保留本地工具）/ `seat`（强制空工具）/ `final_review`（只读 `<wd>` + 只读读材命令）** 三角色区分；未配受控明文上游、`agy` 或探针失败即停止。
- **部署与合并限制**：改动涉及执行器 `discuss/worker.py`，代码 PR 须人工合并并在真实部署环境使用合成议题验收；不改变维护模式、零在途发布与部署回滚命令。

## 4. 方案设计

### 4.1 定位清单

| 类别 | 仓库相对路径 | 关键函数 / 常量 / 路由 | 对应测试文件 |
|---|---|---|---|
| 已有（修改） | `discuss/worker.py` | `VERSION`、`STAGE_PROMPTS`、`COUNCIL_PROMPT`、`build_prompt`、`review_request`、`derive_review` | `discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `ResearchSession`、`research_snapshot_excerpts`、`LoopbackProxy._dispatch_research`、`LoopbackProxy._dispatch_request`、`stage_settings`、`guard_bash_input`、`run_claude`、`run_preflight`、`run_review`、`run_review_process` | `discuss/test_research_exa.py`、`discuss/test_worker.py`、`discuss/test_final_review.py` |
| 已有（修改） | `discuss/worker.py` | `council_context_problem`、`Worker.prepare_r4_resume`、`Worker.run_stage`、`Worker.check_resume_revision`、`Worker.run_topic` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`discuss/test_strategy_voting.py`、`test/worker.test.js` |
| 拟新增（辅助函数/常量） | `discuss/worker.py` | `REVISION_RESEARCH_STAGES`、`REVISION_RESEARCH_MAX_SEARCH`、`REVISION_RESEARCH_MAX_FETCH`、`is_r4_resume_review`、`resolve_offline_policy`、`verify_offline_isolation`、`verify_locked_scripts`、`prepare_offline_bin`、`OfflineInferenceBridge`、`bwrap_offline_command`、`freeze_stage_check_manifest`、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems` | `discuss/test_worker.py`、`discuss/test_research_exa.py`、`discuss/test_final_review.py` |
| 已有（只读复用，不修改） | `discuss/worker.py` | `COUNCIL_CONTEXT_BYTES`、`SNAPSHOT_REF`、`canonical_research_command`、`research_cli`、`public_source_url`、`NoResearchRedirect`、`check_locked_clauses`、`verdict_quorum_met`、`skipped_stages`、`final_pass_blocked`、`check_review`、`check_review_result`、`missing_strong_objections`、`review_materials` | `discuss/test_worker.py`、`discuss/test_final_review.py`、`discuss/test_discussion_compat.py` |
| 已有（只读参照，不修改） | `src/routes/topics.js`、`src/services/topics.js` | `brief`（`:830-834`）、`requeue`、`resumeGuidance` | `test/worker.test.js` |
| 已有（更新用例） | `discuss/test_worker.py` | 新增首次/续做 `r4` 差异、门禁一致性、反外推、离线冲突从严与私有锁终态清理、`draft` 与全阶段断网/hook 异常零出网、**代理重序列化/拒重复键与未知字段/拒非白名单查询串/拒外部 URL 内容块/拒 `web_search`**、三角色分工与 `/proc/<pid>/exe` 绕过零外网、双 UID 独立 socket、脚本校验排除 `scripts/tests`、冻结清单排除 `affected` 与 `prepared` 标记重启回归 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_research_exa.py` | 新增修订阶段共享 `4/4` 配额、同 URL 缓存命中不扣配额、4 次实际抓取后新 URL 第 5 次被拒、阶段内重试复用剩余配额、`r1` 保持 `12/12`、两轮指引/充分即停、抓取失败不编造核验状态、修订快照文案去“首轮”硬编码、离线零签发令牌测试 | `npm test`（Python unittest） |
| 已有（更新用例） | `discuss/test_final_review.py` | 同步 `resume-r4` 合成桩三件套与阻塞映射，补充离线终审 `request.md`、**经受控明文 Codex 代理（`tool_policy="final_review"`）完成只读分段读材通过交付门禁且 `<wd>` 只读**、代理拒 `web_search`/写入工具/MCP、未配受控上游 Fail-Closed、摘要/比较表/正文冲突与完整材料交付回归 | `npm test`（Python unittest） |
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
     - **阶段内重试额度复用与缓存契约**：`Worker.run_stage(wd, stage)` 进入单个修订阶段时在内存中初始化该阶段共享配额 `{"search": 4, "fetch": 4}` 与 URL 快照缓存，跨该阶段内 `attempt` 重试（含额度等待续做）传入 `run_claude` → `ResearchSession` 复用，避免重试新建会话重新获得额度；进入下一修订阶段时启用新阶段的 `4/4` 配额。**保持 `ResearchSession.request()`（`worker.py:2190-2194`）既有顺序：同 URL 命中缓存直接返回快照、不扣减 `remaining["fetch"]` 且不发外部请求；4 次不同 URL 实际抓取后第 5 个新 URL 返回 HTTP 502 被拒，重复抓取已缓存 URL 仍正常返回**。每次 `run_claude` 仍独立签发短效 `research_key` 并在 `finally` 清理。
     - **阶段无关文案与快照交付上限**：同步将 `research_snapshot_excerpts()`（`worker.py:2292`）标题调整为「已引用的受控检索来源快照片段（执行器附入）」，修订阶段 `ResearchSession` 报错文案与阶段匹配（保持 `r1` 既有断言 100% 兼容）；注明快照片段既有上限（前 8 条引用、每条 12 行 / 1500 字符），终审仍从完整 `research.md` 读取全部修订新增证据。
     - 抓取失败、空正文或超限返回明确 HTTP 502 错误，绝不写空快照或编造核验状态；未配置 `EXA_API_KEY` 时不创建会话；`draft`/`r2`/`r3`/`r4`/`final` 仍不创建 `ResearchSession`。
2. **反外推规则与三方同步**：
   - 明确禁止两类外推谬误：① 平台/体系层支持多种机制（如支持认证方式 A 与 B），不能推出某具体产品或接口可任选 A/B，能补证则限定至具体产品/接口；② 资料未提及某项要求或限制，不能推出「免除该要求」，无法补证则收窄结论或保留核心阻塞。
   - 修订后须同步正文（含摘要、比较表与正文段落）、`sota/research.md` 与 `r{n}-{body,evidence,brief}.md`；扩展 `sota/cross-check.md` 与终审 `request.md`，将「摘要、比较表和正文之间相互矛盾或丢失限定条件」纳入主体自相矛盾核查范围。
3. **离线任务多来源优先级、冲突从严与防解除（`resolve_offline_policy(topic, wd)`）**：
   - 按以下四源优先级读取并输出裁决结果（`OFFLINE` / `ONLINE` / `UNSPECIFIED`）及触发依据（兼容 `src/routes/topics.js:830-834` 当前 `brief()` 不含 `offline` 字段的现实）：
     1. **可信任务标记**：`topic.get("offline")`（布尔 `True`→`OFFLINE`、`False`→`ONLINE`、缺失/`None`→`UNSPECIFIED`；显式非布尔且非 `None` 抛出 `RuntimeError`）；同时读取模型不可写的私有离线锁 `STATE_DIR/offline-lock/<topic_hash>.json`（仅在议题完成或取消终态清理）。
     2. **管理员明确指令**：`topic.get("resumeGuidance", {}).get("note")` 中的显式离线/禁检索指令（如声明行 `离线模式：是` / `外部检索：禁止` / `offline: true`，或约束动作「禁止/不得/严禁/仅限本地/关闭/禁用」搭配外部检索对象「外部检索/联网检索/联网核验/外部资料检索/访问外部网络/外网抓取」）。
     3. **议题明确指令**：`topic.get("title")`、`topic.get("body")`（含再审议要求）中的同类显式离线/禁检索指令。
     4. **本地声明**：工作区显式离线声明文件（`input/offline`、`sota/offline.flag`）或 `sota/research.md` 顶部的显式离线声明行。
   - **冲突从严与防解除不变量**：
     - **冲突从严**：任一来源判为 `OFFLINE` 即强制整体为 `OFFLINE`（如 `topic.offline=False` 但管理员 `note` 或议题明确禁检索 → `OFFLINE`；`topic.offline=True` 但议题或本地声称允许联网 → `OFFLINE`），记录冲突来源与依据至后台动态/日志。
     - **私有离线锁生命周期与防解除**：一旦确立 `OFFLINE`，在**调用任何模型或预检之前**立即原子写入 `STATE_DIR/offline-lock/<topic_hash>.json`。该锁跨阶段重试、失败中断、重排续做与执行器重启始终保留（`run_topic` 的 `except`/`finally` 绝不清理），**仅在议题成功完成（`POST /complete` 后与清空失效阶段同步）或明确取消时清理**；模型改写 `sota/research.md`、删除本地声明或写入「允许联网 / `offline: false`」绝无法解除离线状态。
     - **区分普通离线场景描述**：仅描述「离线推理、离线部署、离线缓存、离线同步、离线评估、离线场景架构」等业务内容而不含明确禁检索指令的文本判为 `UNSPECIFIED`，不误判为离线任务。
     - **防偷懒边界**：若仅由模型可写的 `sota/research.md` 触发离线，程序仍从严禁网并记后台告警；既有 `r1` 失败门槛与终审语义复核仍禁止以虚假离线声明代替必需的外部调研。
4. **全执行身份进程级隔离、脚本/CLI 完整性与 Fail-Closed 停止**：
   - 覆盖全部 10 个阶段（`r1`、**`draft`**、`r2`、`rev2`、`r3`、`rev3`、`r4`、`rev4`、`resume-r4`、`final`）、额度预检（`run_preflight`）及独立终审（`run_review` / `run_review_process`）：
     1. **Exa 通道禁用**：全阶段不创建 `ResearchSession`、不写 `host-keys/*.research`、不注入检索环境变量。
     2. **默认无外网的进程级执行边界**：离线模型进程树（`run_claude`、兼容席位、终审及预检）启动即运行于 `bwrap --unshare-user --unshare-net --ro-bind / / --bind <wd> <wd>`（终审 `<wd>` 保持只读），配隔离 `/tmp` 与最小 `HOME` 视图。`PreToolUse` hook 仅作纵深防御，失效/超时仍物理断网。
     3. **按身份隔离的受控明文推理代理与 loopback 中继（`OfflineInferenceBridge`）**：
        - **按 UID 独立 socket 目录**：`AGENT_USER` 用 `MODEL_CONFIG_DIR/offline-proxy/<run_id>.sock`，`SEAT_USER` 用独立的 `SEAT_USER` 组可遍历受控目录（`finally` 清理）；启动前探针核验各自 UID 可遍历连通。
        - **loopback TCP→UDS 中继**：`bwrap --unshare-net` 内由只读 `worker.py --offline-bridge` 确认/拉起 loopback（失败即 Fail-Closed），监听 `127.0.0.1:0` 转发至 UDS，设 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` 为 `http://127.0.0.1:<inner_port>`，清除 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`。
        - **转发上游前的请求级硬过滤与重序列化（Fail-Closed）**：离线令牌绑定 `offline=True` 与三类策略 **`tool_policy in ("host", "seat", "final_review")`**；仅受理纯推理端点（Claude 兼容 `/v1/messages`、`/v1/messages/count_tokens` 及可信 `/_council/*`；Codex 受控明文 `/v1/responses`）。解析 JSON 时**拒绝重复键**、非对象及未知顶层能力字段，校验通过后**一律由校验后的 JSON 对象重新序列化转发**（不沿用 `worker.py:519-529` 条件重写原字节），且**仅透传白名单请求头、拒绝任何非白名单查询参数**（不沿用 `:546-548` 原始查询串拼接）。拒绝任何顶层 `mcp_servers`/远程 MCP、含 `web-search`/`web-fetch`/`mcp-client`/`code-execution` 的 `anthropic-beta` 头，并递归拒绝会令上游代取外部 URL/文件的内容块（如 `image`/`document` 的 `url`、`input_image`/`input_file` 的 `image_url`/`file_url`/外部 `file_id`，仅留文本与内联 `base64`）。`tools`/`tool_choice` 按三角色校验：① **`seat`**（隔离席位）：禁一切工具声明（`tools` 为空/省略）；② **`host`**（宿主）：禁非 `"custom"` 服务端内置工具，工具名须命中本地白名单（`Read`/`Write`/`Edit`/`MultiEdit`/`Glob`/`Grep`/`Bash`/`LS` 等），拒 `WebSearch`/`WebFetch`/`web_search`/`web_fetch`/`mcp__*`；③ **`final_review`**（独立终审）：允许白名单**本地只读 shell/命令工具声明**（供 `awk` 分段读材产生 `command_execution` 交付事件），严禁写入/补丁工具（`apply_patch`/`write_file`/`edit` 等）、服务端检索（`web_search*`/`web_fetch`/`file_search`/`code_interpreter`）与远程 MCP。
        - **可执行受控接入契约与严禁不透明 CONNECT**：Claude 兼容路径复用 `LoopbackProxy` Anthropic 端点。独立终审 Codex（及可选 Codex 席位）在 `LoopbackProxy` 扩展受控 OpenAI `/v1/responses` 端点，**仅当宿主机配置受控明文上游与调度器私有凭据（如 `OFFLINE_CODEX_UPSTREAM_URL` + root 凭据文件，不进沙箱）时启用**，沙箱内设 `OPENAI_BASE_URL=http://127.0.0.1:<inner_port>` 并绑短效令牌（`final_review` 或 `seat`）。离线严禁不透明 HTTPS CONNECT；未配置受控明文上游的原生 OAuth Claude/Codex/OpenCode 一律 Fail-Closed 停止。
     4. **按三角色区分配置与纵深防御（不将 argv 包装器当作安全边界）**：
        - **`host`（`AGENT_USER`）**：`<wd>` 可写，保留本地读写与 Bash，**不强制 `--tools ""`**；强制 `--setting-sources ""`、`--disallowedTools WebSearch,WebFetch`、空 `--strict-mcp-config` 与临时 `HOME`。
        - **`seat`（`SEAT_USER` / Council）**：强制 `--tools "" --setting-sources ""` 与空 `--strict-mcp-config`。
        - **`final_review`（独立终审）**：**`bwrap` 不将 `<wd>` 挂为可写**（讨论目录全程只读，仅隔离 `/tmp` 可写），叠加 `--sandbox read-only` 形成双重只读，保留只读读材命令能力以通过 `derive_review` 交付门禁。
        - **纵深防御定位**：同 UID 可经 `/proc/<pid>/exe` 绕过包装器，安全边界仅为「`bwrap --unshare-net` + 受控明文推理代理」；`system/init` 断言、`PreToolUse` hook 与包装器仅作纵深防御与快速报错。
     5. **锁定脚本与插件运行时清单校验（`verify_locked_scripts`）**：因 `deploy/discuss-setup.sh:505` 移除 `scripts/tests`，`verify_locked_scripts` 以 `REVIEW_SCRIPTS_DIR` 运行时清单为基线，核验 `$HOME/scripts/` 对应文件（`council-run.sh`、`quota-preflight.sh`、`codex-review.sh`、`lib/*`）存在、非符号链接且 SHA-256 匹配，拒未登记可执行文件/符号链接（排除 `scripts/tests`）；核验 `octopus-pin.json` 指向已登记 `UPSTREAM_COMMITS`；运行期由 `bwrap --ro-bind / /` 物理防篡改。
     6. **真实 CLI 完整性与三角色包装器（`prepare_offline_bin`）**：启动前校验活跃提供方真实 CLI 的 `realpath` 不可被 `AGENT_USER` 写入或匹配 root 摘要清单（如 `/etc/ai-sota-discuss-cli-digests.json`）。按 `host` / `seat` / `final_review` 生成包装器（`host` 禁 `WebSearch`/`WebFetch`/MCP、留本地工具；`seat` 强制 `--tools ""`；`final_review` 的 `codex` 覆盖 `codex-review.sh:254` 的 `-c web_search="live"` 为 `disabled`、`mcp_servers={}`、`--sandbox read-only` 并留只读读材能力；`opencode` 须探针确认禁网且走受控明文代理）。即使包装器被绕过，代理仍拦截检索工具；**`agy` 及无受控明文上游的直连身份一律 Fail-Closed**。
     7. **独立终审同步保护与提示词**：`review_request()` 离线时移除「联网抽查关键一手来源」并替换为离线材料核对与伪造联网声明投 `REVISE`；`derive_review()` 审计终审事件流，离线任务出现 `web_search` 或外部检索工具事件即判 `valid=False, passed=False`；`build_prompt()` 离线时移除包括 `r1`/修订/`final` 在内的所有冲突联网指令及 `--research` 指导。
     8. **Fail-Closed 停止路径（`verify_offline_isolation`）**：任一离线阶段/预检/终审启动前校验 ① `bwrap --unshare-user --unshare-net`、loopback 及（需要时）嵌套 `bwrap` 可用；② 各活跃 UID 独立 socket 可遍历并连通受控明文代理（含 `OFFLINE_CODEX_UPSTREAM_URL` 就绪检查）、过滤探针拒 `web_search`；③ 运行时脚本/插件清单与 CLI 校验通过，且无 `agy` 或不透明直连提供方。**任一项失败立即停止、不签发凭据、不启动模型并说明原因**。

### 4.4 改动模块三：清理前冻结待核清单、必需材料结构与双关口一致性检查

1. **清理前冻结逐项待核清单与宿主可达契约（`freeze_stage_check_manifest`）**：
   - **时序不变量**：续做 `r4` 在 `prepare_r4_resume` 启动 `resume-r4` **之前**冻结待核清单至 `STATE_DIR/stage-checks/<topic_hash>.json`；随后 `run_stage(wd, "r4")` 执行 `safe_unlink("r4.json")` 和 `clear_objections_for_stages` 不重新反推待核项，直接沿用冻结清单直至 `r4` 采纳或议题结束清理。常规复审（`r2`/`r3`/首次 `r4`）同样在 `run_stage` 清理前冻结。
   - **确定性 ID 与排序规则**：① **强席阻塞 `B-<seat>-<n>`**：合并上一轮（续做前取上次 `r4`）`sota/stages/<prev>.json` 的 `blocking` 与 `verdict.json` 的 `strong_objections`/`strong_unparsed`（已补记项去重），`<seat>` 规范化为冻结席位 ID（固定按 `verifier` 先于 `skeptic` 排序，无法归类时回退稳定 ASCII 键），同席按来源原序从 `1` 连续编号；② **普通异议 `O-<shortId>`**：按现有 `keep_objections` 规则先确定本轮保留的普通异议集合——续做 `r4` 在 `prepare_r4_resume` 冻结前一次 `r4` 的 `OPEN` 异议；重做 `r2`/`r3`/首次 `r4` 且随后会执行 `clear_objections_for_stages(wd, affected)` 时，**仅收录 `item["stage"] not in affected` 的 `OPEN` 条目**（按 `stage` 与账本原序排序），避免要求宿主映射即将被清除的异议；`<shortId>` 直接复用私有账本既有 `item["shortId"]`（`obj.get("shortId") or oid[:12]`）；③ **终审回退 `FR-<seq>`**：`resumeGuidance.finalReview` 为正整数 `seq` 时生成 `FR-<seq>`（对应 `sota/final-review/<seq>/review.md`）；若该次私有终审记录 `objection_verdicts` 含 `REJECT`，对应异议的 `O-<shortId>` 同列于 `pendingItems`（附 `rejectedByFinalReview: seq`），不重复造 ID。
   - **统一注入 `resume-r4` 及 `r2`/`r3`/`r4` 并内联给宿主**：`run_claude()` 在 **`resume-r4`、`r2`、`r3`、`r4`** 均将冻结清单的**脱敏子集**（`stage`/`mode`/`finalReview`/`workdir`/`reportFile`/`reportVersion` 与 `pendingItems` 的 `id`/`kind`/`seat`/`seatLabel`/`location`/简要指纹，不含 `sourceContent` 或私有原文/令牌）写入 `MODEL_CONFIG_DIR/stage-checks/<hex>.json`（`0440`、`AGENT_USER` 只读），经 `SOTA_STAGE_CHECK_FILE` 传入并在 `finally` 立即删除；`build_prompt()` 同步将确定性待核项 ID 列表直接内联给宿主，明确读取 `$SOTA_STAGE_CHECK_FILE` 的方式及 `r{n}-brief.md` 写法（逐项写明精确 `<ID>`、处置状态词 `已修复`/`已收窄`/`已驳回`/`保留阻塞` 与至少 1 个有效 `路径:行号`）。
   - **区分“升级前历史无清单”与“新流程清单缺失/损坏”**：新流程在调度器私有的 `STATE_DIR/r4-resume-<hash>.json` 与 `STATE_DIR/final-council/<hash>.json` 的 `prepared` 记录中保存显式标记（`manifestVersion: 1`、`manifestRequired: true`），作为独立判定依据（不单凭文件不存在推断历史状态）。仅当无该标记且未注入 `SOTA_STAGE_CHECK_FILE` 的升级前历史任务才安全降级跳过逐项 ID 映射；若 `manifestRequired` 为真、新流程已冻结或已注入 `SOTA_STAGE_CHECK_FILE`，但清单缺失、JSON 损坏、字段无效或为符号链接，**明确报错拒绝放行**。
2. **职责边界划分（程序校验 vs 语义核对）**：

| 检查项 | 程序校验（`validate_council_materials`，确定性阻断/退修） | 语义核对（宿主自检 + Council 席位 + Codex 终审） |
|---|---|---|
| **必需材料齐全、非空与轮次匹配** | 正式 `r2`/`r3`/`r4` 与 `resume-r4` 必须同时具备本轮三件套：`sota/r{n}-body.md`、`sota/r{n}-evidence.md`、`sota/r{n}-brief.md`（普通文件、拒符号链接、非空、不含 NUL）；关口 B 核验 `council-run.sh` **实际传入的 `--context-file`** 完整包含本轮三份文件，且拒绝混入旧轮次同名送审文件（如 `r4` 传 `r3-body.md`）。`r1` 沿用原有 `r1-brief`/`r1-evidence`（再审议含 `r1-body`）约定。 | 核对节选是否保留争议完整段落、是否隐瞒不利证据或遗漏关键限定条件。 |
| **必需结构字段** | ① `r{n}-body.md` 至少含 1 个 Markdown 章节标题行（排除围栏代码块），通过 `check_locked_clauses`；② `r{n}-evidence.md` 在有 `sota/research.md` 且含外部核验记录的在线场景须含至少 1 条「命题/条目标识 + 核验状态词（`已核实`/`部分核实`/`待核`/`待核实`/`未核实`/`已收窄`/`保留阻塞`/`不适用`）+ URL/快照定位或缺口说明」；在线纯本地（有 `research.md` 无外部 URL）及离线/缺历史 `research.md` 场景允许无外部 URL，但仍须非空并含边界标记词（`离线`/`纯本地`/`无外部检索`/`不依赖外部事实`/`缺口`/`限制`）；③ `r{n}-brief.md` 须含至少 1 项有效 `路径:行号` 定位；续做 `r4` 有管理员 `note` 时含「续做说明执行情况」及有效定位；`sota/cross-check.md` 存在时核验已纳入跨章节对照或引用。 | 核对证据与结论的逻辑支撑强度、缺口评估是否诚实、跨章节口径是否真正统一。 |
| **32 KiB 总预算** | 沿用 `COUNCIL_CONTEXT_BYTES = 32 * 1024`：关口 B 校验「命令文本 + 全部实际 `--context-file`」UTF-8 总字节 ≤ 32 KiB；关口 A 校验 `r4` 三件套合计 ≤ 32 KiB。超限列出各文件字节数，**严禁程序截断**。 | 宿主压缩正文与证据摘要时优先保留争议完整段落、限定条件、反例与未核实项。 |
| **逐项阻塞映射** | 基于冻结清单 `pendingItems`，校验**实际内联的 `brief`** 逐项一对一包含每条唯一 ID、处置状态词及有效 `路径:行号`；**同席 ≥ 2 项时，一条处置不能覆盖多项**。仅升级前无清单的历史任务安全降级跳过；新流程清单缺失或损坏直接报错拒绝。 | 核对处置是否实质回应阻塞点、收窄是否充分、驳回理由是否有直接证据。 |
| **原文不符与定位失效** | ① 扫描**现行论证/定位上下文**（排除围栏代码块、行内代码、标注为示例的引文及「更新历史/历史对照/变更说明」节）中的 `sota/...`、`report/...` 路径行号，核验普通文件存在且行号不越界；② 复用 `SNAPSHOT_REF` 校验快照存在、SHA-256 未篡改且行号有效；③ 对显式绑定精确 `路径:行号` 的逐字短摘录做空白规范化子串比对，不符即报「原文不符」；④ 维持 `check_locked_clauses`。 | 核对转述语义是否准确反映一手原文、是否存在层级外推或沉默免除推断。 |
| **旧版引用与版本一致** | 确定当前唯一受审工作稿（`r2→draft.json`、`r3→rev2.json`、`r4/resume-r4→rev3.json`）及文首版本号（`_VERSION_HEAD`）：① 若 `r{n}-body.md` 存在文首版本号须与当前工作稿一致；② 内联材料、`sota/cross-check.md` 与任务文本中属于**现行论证**的 `report/<file>.md:行号` 定位须指向当前工作稿（排除围栏/行内代码、示例引文与「更新历史/历史对照/变更说明」节）；③ `sota/cross-check.md` 存在时引用行号不得越界。缺文首版本行等可选历史元数据安全跳过。 | 核对摘要、比较表与正文各章节口径是否同步更新、改写命题是否误用旧版「已核实」状态。 |

3. **双关口接入与失败/纠正路径**：
   - **关口 A：`Worker.check_resume_revision(wd, result)`（调度器侧，`resume-r4` 结束后、`r4` 启动前）**：先保留 `discuss/worker.py:11827-11841` 原有必需工作稿身份校验；再经 `safe_read`（`O_NOFOLLOW`）读取磁盘 `r4` 三件套与冻结清单，调用 `validate_council_materials`；不通过时保存 `resume_feedback` 退修一次（`attempt < MAX_ATTEMPTS`），连续失败带具体原因中断，绝不静默截断或带病启动 `r4`。**重启后 `prepare_r4_resume` 命中 `already_prepared=True`（`worker.py:11900-11904`）重跑 `check_resume_revision` 若失败，清除 `prepared` 标记、记录 `resume_feedback` 并退回 `resume-r4` 纠正（受 `MAX_ATTEMPTS` 上限约束），避免同一标记死循环失败**。
   - **关口 B：`council_context_problem(command, cwd)`（`guard_bash_input` hook 侧，`r2`/`r3`/`r4` 派发 `council-run.sh` 前）**：保持 `--check`/`--plan-only` 豁免；`SOTA_STAGE_CHECK_FILE` 存在时读取只读脱敏清单（拒符号链接）并读取本次命令**实际传入的全部 `--context-file`**，统一执行 `validate_council_materials`。仅传 `brief` 漏传 `body`/`evidence`、空材料、错轮文件、结构缺失、删除单项阻塞映射、原文不符、旧版引用或超限均返回 `permissionDecision: "deny"` 与逐项纠正原因。
   - **终审链路不变性**：`Worker.review_materials()` 与 `Worker.run_review()` 仍完整交付 `final.md`、`diff.patch`、`sources.md`（含 `research.md` 与 `research_snapshot_excerpts`）、`objections.json`、`council.md` 与 `request.md`。

## 5. 测试与验收

### 5.1 验收条件与测试矩阵

| Issue 验收条件 | 分类 | 拟新增 / 更新用例与覆盖场景 | 预期结果 |
|---|---|---|---|
| 1. 首次全面复审与续做复核差异；新增阻塞须说明依据与实质影响；重大错误可阻塞、一般偏好列建议；缺少说明不能忽略真实否决 | CI 自动测试 | `discuss/test_worker.py`：① 对比首次 `r4` 与续做 `r4`（`revise=True`/`finalReview`）的 `build_prompt`；② 法定人数满足且存在缺说明强席位负面票：分别验证兼容路径（`final_pass_blocked` 阻断）与原生路径（`quorum_met=True`、补记 `blocking`、保留 `passable=False` 告警）；③ 法定人数满足且存在缺说明普通异议：验证并存且入账 `OPEN`；④ `strategy` 模式 `voting_contract_problems` 验证交付失败且原票保留。 | 首次与续做提示差异精确命中；缺失说明的真实否决与异议 100% 保留；严格匹配既有门禁语义。 |
| 2. 合成样例反外推；补证/收窄/保留阻塞；离线冲突从严、请求级代理拦截与终审读材、Fail-Closed | CI 自动测试 | `test_worker.py`、`test_research_exa.py`、`test_final_review.py`：① 反外推提示及合成样例；② 无 `offline` 字段下指令生效、冲突从严、普通离线描述不误判、非布尔报错、私有锁仅完成/取消清理；③ **代理过滤与重序列化**：纯推理放行，携带 `web_search`/`web_fetch`/`mcp_servers`/危险 `beta` 头、**重复 JSON 键、未知能力字段、非白名单查询串及外部 URL/文件引用内容块**均被 HTTP 403/400 拒绝、上游 0 次检索；④ **三角色与绕过**：`seat` 携任一工具 403；`host` 保留本地工具可写稿派发；**`final_review` 经受控明文 Codex 代理以只读 `<wd>` 完成分段读材通过 `derive_review` 交付门禁，且检索/写入工具/MCP 403**；`/proc/<pid>/exe` 与 hook 失效仍零外网；⑤ 双 UID socket/loopback 拒绝测试；`scripts/tests` 不误报、篡改/符号链接被拒；⑥ **Fail-Closed**：未配 `OFFLINE_CODEX_UPSTREAM_URL`、不透明直连、`agy`、`bwrap`/loopback 失败即停止。 | 反外推覆盖；重序列化防绕过；三角色各行其权且终审可完整读材；不可隔离 100% Fail-Closed。 |
| 3. 两轮指引与充分即停、阶段内多命题共享配额、搜索/抓取第 5 次被拒、失败不编造核验状态 | CI 自动测试 | `test_research_exa.py`：① `rev2`/`rev3`/`rev4`/`resume-r4` 提示含两轮与充分即停；② 有 `EXA_API_KEY` 启动 `ResearchSession`、退出即吊销、保持 5 参数命令；③ 同阶段多命题共享 `4/4`、重试复用剩余配额、同 URL 缓存命中不扣额且无外部请求、4 次不同 URL 后新 URL 第 5 次与搜索第 5 次各自返回 502；④ `r1` 保持 `12/12`，快照标题去“首轮”；⑤ 复用 URL 校验/禁重定向/空正文/HTTP 错误不写快照。 | 两轮指引写入提示；共享 `4/4`、重试不重置、缓存不扣额、第 5 次被拒；`r1` 不变；失败不落盘。 |
| 4. 32 KiB 预算；缺材料/结构/映射、原文不符、旧版引用或超限先纠正，不静默截断 | CI 自动测试 | `test_worker.py` & `test/worker.test.js`：① 32 KiB 临界与超限零截断；② 漏传 `body`/`evidence`/`brief`、空材料、错轮文件、缺结构均被拒，纯本地（无 URL）与离线/缺历史合法 `evidence` 通过；③ 宿主读 `resume-r4` 清单/内联 ID 过双关口，真实 `resume-r4`→`r4` 清理后删单项映射仍被拒，**重做/重排阶段冻结清单不包含将被清除的 `affected` 阶段异议**，`already_prepared` 重启失败可清标退修；④ 原文不符与旧版引用拦截，示例/代码/更新历史/历史对照不误报；⑤ `test/worker.test.js` 退修纠正后进入 `r4` 与终审。 | 三件套、结构、映射、定位、版本与 32 KiB 准确拦截，排除 `affected` 准确，防误报有效，零静默截断。 |
| 5. 摘要/比较表/正文冲突、历史缺字段及重大新异议回归；终审完整读材 | CI 自动测试 | `test_worker.py` & `test_final_review.py`：① 修订/复审/`resume-r4`/终审 `request.md` 覆盖摘要、比较表与正文冲突；② 三类分离：(a) 无 `manifestRequired` 标记的升级前历史目录及缺可选元数据安全降级；(b) 缺 `rev3.report_file` 或不一致严格阻断；(c) **`prepared` 含 `manifestRequired: true` 且执行器重启后清单丢失**、损坏或为符号链接确定性报错拒绝；③ 重大新异议触发阻塞，终审 `review_materials` 完整交付且 SHA-256 绑定。 | 历史可选元数据零误报，必需身份与新流程清单丢失/损坏严格阻断，冲突与重大新异议回归通过。 |

### 5.2 CI 自动测试命令与通过标准

实施阶段须全部通过以下自动化检查：

- `python3 -B -s -m unittest discuss/test_worker.py discuss/test_research_exa.py discuss/test_final_review.py discuss/test_strategy_voting.py discuss/test_discussion_compat.py`（全部 PASS，退出码 0）
- `npm test`（含 `test/worker.test.js` 与全仓测试，全部 PASS，退出码 0）
- `npm run check:sensitive` 与 `npm run check:pre-merge`（无敏感信息、版本号与文档同步合规）
- 正式 CI 中带 `DISCUSSION_GROUP_DIR` 运行 `discuss/test_discussion_compat.py`（核对锁定讨论组脚本兼容）

### 5.3 部署后真机合成议题验收清单（代码 PR 人工合并后、关单前执行）

Issue #324 已注明「维护者预核验：无」，且「涉及执行器，代码 PR 人工合并，需真实部署验收」。以下两项在**代码 PR 人工合并并完成真实部署后、关闭 Issue #324 前**执行，不提交实际报告或运行目录：

1. **合成议题第 4 轮续做与共享 `4/4` 配额**：在启用 UID 隔离、`Delegate=yes`、`EXA_API_KEY` 与锁定讨论组的部署机上触发 `resume-r4`，核对共享 `4/4`（第 5 次新 URL/搜索被拒，同 URL 缓存不扣额）、退出清理 `host-keys/*.research` 与 `stage-checks/*.json`、`r4` 实际内联三件套/版本/映射且 ≤ 32 KiB，以及 Codex 终审完整读材。
2. **离线合成议题受控明文代理与 Fail-Closed**：区分两档环境：① **全受控明文配置**（兼容路由 + 配 `OFFLINE_CODEX_UPSTREAM_URL` 与私有凭据的终审 Codex，无 `agy`）：核对零 `ResearchSession`、宿主本地工具可用、双 UID socket/loopback 中继生效、代理拒 `web_search`/外部 URL、终审只读 `<wd>` 完成分段读材并满足交付门禁、无残留文件；② **默认原生直连 / 缺 `OFFLINE_CODEX_UPSTREAM_URL` / 含 `agy` / 禁用 `bwrap`**：核对立即 Fail-Closed 且私有锁未误删。

## 6. 风险与回滚

### 6.1 失败模式与缓解策略

| 失败模式 | 触发场景 | 缓解与降级策略 |
|---|---|---|
| **原生直连渠道 / `agy` 或探针未通过导致离线停止** | 活跃席位含 `agy` 或依赖不透明 CONNECT 的原生 OAuth Claude/Codex/OpenCode，或 CLI/嵌套 `bwrap`/loopback 探针失败 | 按 Issue 硬要求 Fail-Closed 停止并明确报告缺失请求级隔离的身份与原因；运维可切换全员走受控明文推理代理的配置，或另立 Issue 扩展对应提供方的受控明文接入与 `agy` 断网能力。 |
| **离线指令词法误判或漏判** | 自由文本出现「离线」字样或隐晦禁检索表达 | 严格区分「普通离线场景描述」（仅技术语境词，放行）与「明确禁检索指令」（显式声明头或约束动词 + 外部检索对象），并由冲突从严单测与负例集回归锁定；后续若站点新增 `topics.offline` 字段可直接走最高优先级可信标记。 |
| **送审三件套或结构校验误杀合法材料** | 历史目录缺 `research.md`/版本行、纯本地无外部 URL，或含示例/历史对照引用 | 严格分离必需项（`rev3.report_file`、本轮三件套齐全非空、基础结构与有效定位）与可选历史元数据；明确状态词/边界标记词并排除围栏/行内代码、示例引文及更新历史/历史对照节；新流程清单损坏仍严格阻断。 |
| **清理后丢待核项、宿主不知 ID 或同席多项覆盖** | `run_stage("r4")` 清理旧 `r4.json` 与本轮异议，或 `resume-r4` 缺少 ID | 清理前冻结清单并固化 `B-<seat>-<n>`/`O-<shortId>`/`FR-<seq>`，同一脱敏副本注入 `resume-r4` 及 `r2`/`r3`/`r4` 并由 `build_prompt` 内联给宿主，关口 A/B 一对一核验。 |
| **与 #322 共用 `discuss/worker.py` 产生合并冲突** | #322 与 #324 并行修改 `ResearchSession`/`run_claude`/`build_prompt`/`VERSION` | 本期不触碰站内报告检索接口；合入代码 PR 前人工核对 `discuss/worker.py` 共用路径。 |

### 6.2 回滚边界

- 本期**无数据库迁移、无新表、无站点接口契约变更、无外部讨论组锁定变更、无新依赖、无部署脚本修改**。
- 回滚只需按既有流程将 `discuss/worker.py`（及配套站点版本）回退至上一稳定版本；无需数据回滚，已生成的 `sota/sources/<sha256>.md`、`sota/cross-check.md`、`sota/r4-brief.md` 均兼容旧版；私有运行态 `stage-checks/` 与 `offline-lock/` 会被旧版安全忽略（`offline-bin/`、`offline-proxy/` 随 `finally` 清理）。
- 极端情况下可通过移除 `/etc/ai-sota-discuss-research.env` 中的 `EXA_API_KEY`（无在途议题时重启 `ai-sota-discuss`）独立关闭 Exa 受控检索，不影响其他功能。

### 6.3 已确认的决策点

1. **决策 A（双重硬边界与三角色策略，严禁不透明 CONNECT）**：离线进程树运行于 `bwrap --unshare-user --unshare-net --ro-bind / /`，经按 UID 独立 UDS + loopback 中继接入受控明文推理代理（校验后重序列化、拒重复键/外部 URL/非白名单查询串）；按 `host`（留本地工具）/ `seat`（强制空工具）/ `final_review`（只读 `<wd>` + 只读读材命令）三角色区分，argv 包装器仅纵深防御；未配受控明文上游、`agy` 或探针失败一律 Fail-Closed。
2. **决策 B（一期不改站点 `brief()` 与队列）**：维持 `src/routes/topics.js`、`src/services/topics.js` 与表结构不变；`topic.offline` 缺失时按四源从严判定，私有离线锁仅在完成或取消时清理。
3. **决策 C（合并与 #322 顺序）**：代码 PR 须人工合并并经真机合成议题验收后关单；若 #322 先合入，合并前须重基并核对 `discuss/worker.py` 共用路径。

## 7. 实施顺序

预计总改动量约 700–1,000 行（核心逻辑集中在 `discuss/worker.py`，其余为测试与文档），属于单一子系统（讨论执行器），**适合在 1 个可控的小型 Code PR（≤ 1,000 行）内按 4 个独立可测小步提交完成**：

1. **步骤 1：增量复核、反外推提示与门禁对齐** — 新增 `is_r4_resume_review`，更新提示词与 `review_request`，并在 `test_worker.py` 补齐首次/续做 `r4` 差异及兼容/原生/普通异议/`strategy` 门禁回归。
2. **步骤 2：修订共享 `4/4` 检索与离线请求级隔离** — 扩展 `ResearchSession`/`research_snapshot_excerpts`（共享 `4/4`、重试复用、缓存不扣额、去“首轮”硬编码）；扩展 `LoopbackProxy._dispatch_request`（重序列化、拒重复键/未知字段/外部 URL/非白名单查询串、支持可选受控 OpenAI `/v1/responses`）；新增 `resolve_offline_policy`、`verify_offline_isolation`、`verify_locked_scripts`（排除 `scripts/tests`）、`prepare_offline_bin`（`host`/`seat`/`final_review` 三角色）、`OfflineInferenceBridge`、`bwrap_offline_command`（终审只读 `<wd>`）；私有锁终态清理；补齐三份 Python 测试。
3. **步骤 3：冻结宿主可达清单与双关口一致性校验** — 新增 `freeze_stage_check_manifest`（排除 `affected` 将清除的旧异议、`prepared` 写入 `manifestRequired` 标记）、`write_stage_check_snapshot`、`validate_council_materials`、`format_material_problems`，同一脱敏清单注入 `resume-r4` 及 `r2`/`r3`/`r4` 并内联 ID；接入双关口（含 `already_prepared` 恢复），同步桩与全量回归。
4. **步骤 4：版本文档同步与自检** — `VERSION` 升至 `1.18.0`，站点升至 `v1.84.0` 并更新 `docs/discussion-worker.md`；跑全量 Python（含 `test_strategy_voting.py`）、`npm test`、`check:sensitive` 与 `check:pre-merge`。

## 8. 留待代码阶段验证的实现决策（Deferred to Code）

- `resolve_offline_policy` 识别显式禁检索指令与排除普通离线场景描述的具体正则/词表，以及 `STATE_DIR/offline-lock/` 原子写入辅助细节（由正/负样例与冲突用例单测锁定）。
- `prepare_offline_bin` 为 `codex` 包装器剥离/覆写 `-c web_search="live"` 等参数的解析细节、`/etc/ai-sota-discuss-cli-digests.json` 受信任摘要清单格式，以及 `opencode` 版本能力探测命令与权限配置格式（以实测为准，无法确认即 Fail-Closed）。
- `bwrap_offline_command`、`OfflineInferenceBridge` 与 `LoopbackProxy` 的具体只读/可写绑定路径、按 UID 分离 UDS 权限、loopback 中继、`OFFLINE_CODEX_UPSTREAM_URL` 凭据配置格式，以及 `tools`/内容块/`anthropic-beta`/查询参数/请求头白名单细则（确保兼容 Ubuntu 24.04 AppArmor 下外层及嵌套 `bwrap`）。
- `validate_council_materials` 内部各子校验器的拆分、空白规范化规则、`r{n}-evidence.md` 条目结构正则、示例/历史对照排除规则，以及 `check_resume_revision` 与 hook 返回的明细提示措辞。
- `ResearchSession` 在修订阶段共享配额耗尽时的错误文案（保持既有 `r1` `test_research_exa.py` 断言 100% 兼容）。
