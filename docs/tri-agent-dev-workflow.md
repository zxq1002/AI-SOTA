# 三工具自动化研发工作流

> 版本 v1.94.8 · 更新日期 2027-01-01 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)
> 文档修订日期：2027-01-01；上行为项目版本日期。

面向个人维护场景，把 GitHub Issue 与 PR 串成「需求 → 方案 → 开发 → 验收 → 上线」五环节：每个阶段由 `{codex, antigravity, opencode}` 中的 **1 个工具产出**、**另外 2 个工具独立审核**同一 `head_sha`，双审通过后默认由维护者合并。符合条件的设计与白名单内的代码 PR 可按 Issue 授权自动合并。设计与取舍见 [三工具自动化研发工作流设计方案](tri-agent-dev-workflow-proposal.md)。

> **启用状态**：隔离仓库验收已完成并归档，正式仓库三工具研发流水线已上线运行。因正式仓库为 GitHub 私有免费仓库，无法开启平台级 `main` 分支保护；合并 PR 前由维护者人工核对当前 `head_sha` 的 `ci` 与 `tri-agent-gate` 均为绿灯，阶段自动接力仍会自动校验原 `head_sha` 的双绿灯。

## 1. 五环节与手动入口

| 环节 | 自动执行 | 维护者操作 |
|---|---|---|
| 需求 | 提供统一 Issue 模板（背景、范围、验收条件） | 通过 `tri-agent:start` / `tri-agent:lite` 标签选择标准或轻量通道，或使用手动入口 |
| 方案 | 默认 Antigravity 起草方案并开 Design PR，由 Codex 与 OpenCode 双审。最多自动修订 2 次 | 核对双审结果。启用 `design_auto_merge` 并为 Issue 授权后，合规 Design PR 可自动合并 |
| 开发 | 默认 OpenCode Go 依据已合并方案或轻量 Issue 写代码与测试并开 Code PR，由 Codex 与 Antigravity 双审。最多自动修订 2 次 | 标准通道默认在方案合并后接力，未派发时可手动启动，超限时介入 |
| 验收 | GitHub-hosted CI 跑单测、敏感扫描、合并前自检、方案文档专项检查、跨仓兼容测试 | 在合并框确认当前 `head_sha` 的 `ci` 与 `tri-agent-gate` 均为绿色后人工合并 |
| 上线与关单 | 需部署的变更经 `deploy.yml` 独立 `precheck` 人工核验检查点、现有 ARM64 部署、独立健康核验与提交包含性核对后关单。免部署变更可经合并接力直接关单（关联 Issue 有未确认人工核验项时保持打开并回写提示） | 手动部署前确认无在途议题、开启维护并备份；在 Issue「维护者预核验」段用 Markdown 复选框确认 |

模型和思考档位由 Runner 提供。ora2 的 OpenCode Go 配置为 `opencode-go/deepseek-v4.1-flash#high`。默认 Builder 适用于新 PR，既有 PR 续做时沿用纳管标记中的 Builder。配置方法见 [Runner 安装与操作手册](tri-agent-runner-install.md)。

触发命令（必须从 `main`）：

```bash
# 1. 方案阶段
gh workflow run tri-agent-dev.yml --ref main -f action=draft_design -f issue_number=88

# 2. 开发阶段（方案 PR 已合并后）
gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=88

# 2b. 轻量通道（需求、改动范围和验收条件已在 Issue 写清）
gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=89 -f skip_design=true

# 3. 同 SHA 补审 / 失败补跑（只补缺席或失败方）
gh workflow run tri-agent-dev.yml --ref main -f action=review_pr -f pr_number=456

# 3b. 同 SHA 全量复审（作废旧批准，两家都必须重新产出）
gh workflow run tri-agent-dev.yml --ref main -f action=review_pr -f pr_number=456 -f full_review=true

# 可选：临时覆盖 Builder（默认读取 .github/tri-agent.json）
gh workflow run tri-agent-dev.yml --ref main -f action=draft_design -f issue_number=88 -f builder=codex

# 4. 上线（可选：回写并关闭已包含于本次部署的 Issue）
gh workflow run deploy.yml --ref main -f target_sha="$REVIEWED_SHA" -f issue_numbers=88 -f site_url=https://reports.example.com
```

方案 PR 与代码 PR 正文一律使用 `Relates to #N` 普通引用，**禁止** `Closes` / `Fixes`，关单由免部署接力或部署验收负责。

### 职责边界与适度设计

> 程序负责确定性的执行边界和必要的安全底线，模型负责研究、判断与语义核对，独立评审负责纠错。凡是需要大量程序代码去模拟模型判断的地方，都应该优先重新审视建设必要性。

这是一条设计判断原则（详细说明仅在本节维护，[贡献指南](../CONTRIBUTING.md#职责边界与适度设计)只保留原则与本节入口）：

- **程序底线不让渡**：程序仍须保障明确的业务规则、授权、安全（如租约、幂等、授权、凭据隔离）、数据完整性和可恢复性；模型不得自行决定放行、越权或豁免门禁；独立评审检查事实、逻辑、假设、遗漏及回归，不能替代程序应承担的保证；没有引入模型必要的普通工程任务继续采用确定性实现。
- **提示词不降级安全**：若需求存在真正的禁止外传或强制隔离要求，提示词无法提供该保证，必须依赖可信程序/运行边界控制或明确不支持；仅凭引用、固定措辞或测试覆盖提示文本，不能证明模型结论正确。
- **四环节分工与决策方法**：

| 环节 | 决策方法与应落实动作 |
|---|---|
| 需求澄清 | 先描述真实场景、失败后果和期望结果；区分「必须由程序保证的硬边界」「适合由模型核对的质量目标」及「明确不做的事项」。将“建议、按需、不强制”升级为“禁止、必须拦截”前，先说明场景与依据。 |
| 方案设计 | 优先复用现有能力。若拟用复杂解析、状态机、专用隔离设施等处理语义问题，先比较更简单方案、误拦截和漏检后果、长期兼容成本及残余风险；存在真实强制要求时给出可验证控制，做不到就明确能力缺口。 |
| 开发与修订 | 程序约束用确定性自动化测试验证，语义目标用代表性样例、反例和实际产物核对，不用关键词命中、冻结清单或排版正则替代模型判断。若为满足一条验收项需显著扩大系统边界，先在总结提出最小替代方案并回到需求或设计确认，不自行放宽既定要求，也不顺手扩建通用设施。 |
| 设计与代码双审 | 同时检查**控制不足**与**过度实现**（首审与复审均适用）。若将缺少程序硬约束列为 `blocking`，必须写明契约依据、触发路径、实际后果和最小修正；无实质风险的格式偏好或假设性增强归 `suggestions`；已确认的范围冲突、安全、数据或核心验收缺口沿用现有阻塞规则。 |

- **典型场景决策示例（桌面走查参考）**：

| 场景 | 区分结果与预期处理 |
|---|---|
| “不强制外部引用” vs “强制跨工具断网” | 属于研究范围偏好而非数据外传禁令，不应自动升级为跨工具强制断网或通用网络隔离。 |
| “仅据指定材料分析” vs “材料不得发送外部服务” | 前者属语义质量目标，由模型核对一手材料出处并交独立评审复核；后者若为真实保密要求，提示词无效，必须由可信控制或隔离设施保证，或明确不支持。 |
| 送审校验“字节超限 / 必需材料缺失” vs “平台支持两种认证能否推出某接口可任选” | 前者属确定性边界，由程序拦截并写确定性测试；后者属开放语义推导，由模型核对一手原文并交独立评审复核，不得以关键词命中或正则冒充成立。 |
| “租约、幂等、授权、凭据隔离” vs “格式/排版偏好” | 前者属确定性安全/契约底线，不可转交模型或只靠提示词；评审对权限/隔离缺陷列 `blocking`，对无实质后果的格式偏好列 `suggestions`。 |

- **范围变化与扩界后的处理方式**：
  - 自动接力启动前或方案尚在 `design` 阶段：直接更新 Issue 正文后按原通道重新评审；
  - 开发/修订阶段（含 `ROUND > 0`）发现某条验收项需显著扩大系统边界（如新增独立工具、跨工具隔离或复杂状态机），先在 Builder 总结给出最小替代方案与原因（若仅剩范围争议且无范围内可改项，沿用 `NO_CHANGES_REASON:` 停交维护者裁定），由维护者决定是更新 Issue 正文、补充设计还是收窄验收边界；
  - 方案已合并后如需调整需求范围或非目标边界，同样直接更新 Issue 正文（避免仅在普通 PR 评论中口头改范围），再触发复审或新切片交付，详见[用完两次自动修订后的处理](#用完两次自动修订后的处理)。

### 1.1 轻量通道适用范围

低风险小缺陷、页面样式和文档修正可跳过 Design PR。Issue 正文须写清范围与验收条件，作为开发和审核的唯一需求基线。默认仍走标准通道，`skip_design` 仅对 `implement_code` 生效。

自动接力的轻量入口是仓库标签：Issue 在**首次合格启动运行读取实时标签**时同时带有 `tri-agent:start` 与 `tri-agent:lite`，即派发 `implement_code` + `skip_design=true`；只带 `tri-agent:start` 仍派发 `draft_design`。也可以手动执行 `gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=<N> -f skip_design=true`。Issue 正文不再参与通道判定。

轻量通道使用 `fix/issue-<N>-<slug>`，同样需要当前 SHA 的 CI 和两家独立审批，自动修订上限仍为 2 次。`.github/tri-agent.json` 的 `require_design_paths` 定义禁入路径，且必须是字面路径契约：目录规则以 `/` 结尾、精确文件规则带扩展名，禁止 glob、`..`、`.` 路径段、反斜杠和前导 `/`；派发侧与可信发布侧共用 `isValidRequireDesignPaths`，配置异常时零登记、零派发。执行器、部署、数据库迁移等高风险改动请先走标准 Design PR。自动化原本禁止修改的控制面和敏感文件仍由维护者处理。

### 1.2 配置阶段自动接力

`.github/tri-agent.json` 的 `automation` 控制各接力节点。配置从 `main` 读取，节点可以独立开关。仓库 Actions 变量 `TRI_AGENT_AUTO_PAUSED=true` 暂停全部自动接力，既有手动入口仍可用。已派发的模型任务继续由 Actions 管理。变量值忽略首尾空白和大小写。

| 节点 | 当前 | 触发条件 |
|---|---|---|
| `issue_to_design` | 开启 | Issue 创建或添加 `tri-agent:start` 时，当前仍打开且有该标签，作者在 `allowed_authors`，且没有已合并方案或打开的设计、代码 PR。首次合格运行读取实时标签：仅 `tri-agent:start` 派发 `draft_design`；同时有 `tri-agent:lite` 且 `require_design_paths` 字面契约有效时派发 `implement_code` + `skip_design=true`；仅 `tri-agent:lite` 不启动；正文提示不生效。`trigger_label` 必须精确等于 `tri-agent:start`。 |
| `design_merge_to_code` | 开启 | 本仓纳管 Design PR 合并到 `main`，合并者在 `allowed_mergers`，原 head 的 `ci` 和 `tri-agent-gate` 均绿，已存在方案，且没有打开的标准或轻量 Code PR。 |
| `design_auto_merge` | 开启 | 须同时开启 `design_merge_to_code`，然后由维护者在需求 Issue 授权。纳管 Design PR 仅修改该 Issue 对应的普通 Markdown 方案文件，且同一 HEAD 的 CI 和当次两家真实批准均有效时，可自动 squash 并显式接力编码。 |
| `code_auto_merge` | 开启 | 维护者按 Issue 授权。仅本仓纳管、目标 main、当前 HEAD 的两家真实批准及 CI 双绿，且完整改动符合路径白名单的代码 PR 自动 squash。 |
| `runner_queue_alert` | 关闭 | 托管巡检按自托管 Job 实际创建时间检查排队，默认超过 15 分钟提醒一次。 |
| `code_merge_to_no_deploy_close` | 开启 | 本仓纳管 Code PR 合并到 `main`，合并者在本节点白名单、原 HEAD 双绿、关联 Issue 仍打开，且满足免部署条件时关单。 |
| `code_merge_to_deploy` | 关闭 | 保留与免部署关单共用的 `no_deploy_paths`、`version_only_paths` 配置与路径分类；已移除向 `deploy.yml` 传入 `auto_merge_sha` 的自动派发分支，默认与免部署关单同关时直接快速跳过，仅在免部署关单开启时对需部署 PR 提示人工触发（误启用时只跳过并写人工部署提示）。 |

| 分类 | 动作 |
|---|---|
| `manual` | 命中 `require_design_paths` 且不属于免部署清单（`deploy/deploy.env.example` 未被显式列入 `require_design_paths` 且确认仅就地修改注释/空行时除外），或免部署 Issue 带 `tri-agent:require-deploy`。仅留言提示人工部署，保持 Issue 打开。 |
| `no-deploy` | 全部改动属于 `no_deploy_paths`，或仅变更受支持包清单的自身版本字段，或 `deploy/deploy.env.example` 就地纯注释/空行变更。首次扫描无其他打开的关联 PR、无尚未确认部署的已合并关联 Code PR 时，先记一次核验评论；评论后复查同一范围并最后重新读取 Issue 状态和覆盖标签。失败重投复用核验评论并重新核验。 |
| `deploy` | 包含其他运行时或未知路径，或者包清单内容无法核验。不触发自动部署，保留 Issue 并等待维护者手动触发 `deploy.yml`。 |

改名需分别核对新旧路径，文件和 PR 都按 `manual` > `deploy` > `no-deploy` 取最高优先级。`no_deploy_paths` 仅接受精确文件和 `目录/**`，规则须落在明确的非运行时白名单内，其匹配优先于 `require_design_paths`。生产维护护栏 `scripts/ci/check-deploy-maintenance.mjs` 优先归为人工部署。生产使用的 `scripts/check-claude-hook.py` 和 `scripts/check-public-url.mjs` 仍需部署。版本特判以 PR 文件差异使用的两侧共同祖先与 PR head 比较，只有 `package.json` 或 `package-lock.json` 的项目自身版本字段变化才可免部署。依赖、启动脚本变化或无法确认共同祖先时需要部署。`deploy/deploy.env.example` 特判同样以共同祖先与 PR head 全文比较：仅当未被显式列入 `require_design_paths`、状态显式为 `modified`（无改名/增删/缺失状态）、两侧树条目均确认为 `100644` 普通文件、经原始字节严格 UTF-8 解码（`ignoreBOM: true`）且去除空行与 ASCII 空白前导的 `#` 注释行后有效行序列逐行一致时，才不升级为 `manual`（与免部署改动同 PR 判 `no-deploy`，与业务改动同 PR 判 `deploy`）；任一侧含起始 BOM、NUL、`\u2028`/`\u2029`、单独 `\r`、非法 UTF-8、权限位变化、有效行变化、树截断/读取失败或无法确认共同祖先时一律回退 `manual`。分类配置异常或文件清单不完整时停止接力。关联检查接受纳管标记、流水线分支以及正文 `Relates to #N` 或 `Relates to: #N`。打开 PR 限同仓分支，已合并 PR 按目标仓库和主干核对，包含来自 fork 的改动。

设计与白名单内的代码自动合并及免部署关单已启用，两类自动合并仍须按 Issue 授权。生产发布继续通过手动触发 `deploy.yml` 完成。仅版本号变化还可归为免部署，因此生产 `/api/v1/ping` 显示上次部署的版本，直到下一次部署。

已启用设计自动合并时，`allowed_approvers` 中的维护者在关联 Issue 留言 `/tri-agent auto-merge-design` 授权，留言 `/tri-agent hold-design` 暂停。授权按 Issue 持续有效，包括同一 Issue 后续的设计 PR，每个 PR 仍重新核对范围、当前 SHA 与有效双审。设计阶段的 CI 和门禁分别写入成功状态后显式请求复核；开关关闭时仍可能看到一次短检查，它直接退出。新建授权留言时，会为同一阶段唯一打开的纳管非草稿 PR 派发合并检查，绑定留言编号以及当前 HEAD。即使双绿早于留言也会检查。还没有对应 PR、无法唯一定位或需要重试接力时，可从 Actions 手动运行 `tri-agent-auto.yml`，填写 PR 编号及当前完整 HEAD SHA。合并检查与门禁共用 PR 串行组，核对当前轮次的两份真实批准。维护者例外放行继续手动合并。授权仅用于合并已有方案，启动设计仍有独立入口。

设计自动合并通过受信任的 Actions 令牌执行 squash，提交标题用 `[Design] #议题号` 标明阶段，核对实际合并提交后显式派发开发。GitHub 尚未算出可合并性时，每次检查最多等待 3 次、每次 2 秒，超时仍未确认时保持 PR 打开，可手动重跑检查。GitHub 明确拒绝派发时可重跑合并检查；请求结果不明时先查 Actions 是否已启动，确认后从手动入口恢复。两类重跑都会复用对同一来源 PR 的登记。自动化未接手的 PR 可沿用人工合并通道。

在仓库 Actions secrets 中配置 `TRI_AGENT_PUSHPLUS_TOKEN`，即可接收合并冲突、设计接力失败、设计到代码交接阻塞、代码自测准入阻断、必测回执拦截、依赖锁不一致阻断、修订用尽、订阅登录失效、额度不足和 CI 硬停通知。仅可信托管 Job 读取该凭据。可通过 Actions 变量 `TRI_AGENT_PUSHPLUS_CHANNEL` 选择 `cmcc` 或 `wechat`，留空沿用 `cmcc`。配额和登录故障采用原 CLI 错误分类，区别提示恢复步骤。通知以 PR/HEAD 与故障类别去重（`runner_queue_timeout`、`no_changes`、`design_handoff_failed`、`builder_test_admission_failed`、`builder_selftest_blocked` 与 `builder_deps_lock_blocked` 按每次运行去重），尚无 PR 或 HEAD 时按 Issue、设计/开发阶段和执行环节去重。未配置密钥时仅记录 Actions 日志，除 `no_changes`、`design_handoff_failed`、四类 CI 硬停告警（`ci_wait_failed`、`ci_sensitive_failed`、`ci_non_fixable_failed`、`ci_fix_exhausted`）以及代码自测阻断告警（`builder_test_admission_failed`、`builder_selftest_blocked`、`builder_deps_lock_blocked`）外不写通知登记评论；硬停或自测阻断会使流水线跳过双审或中止启动 Builder，必须在 Issue/PR 上留下可见登记，不能只写 Actions 日志。发送失败单独记录，原研发状态照常保留。

### 1.3 代码自动合并与人工开发

启用 `code_auto_merge` 后，`allowed_approvers` 中的维护者可在 Issue 下用 `/tri-agent auto-merge-code` 授权，以 `/tri-agent hold-code` 暂停。显式接力复用设计合并的同 SHA 核验及有界等待。正常人工合并仍可用。新建代码授权留言会触发同样的检查。暂停留言无需另行派发，队列中的检查会在提交 squash 请求前回读最新授权。原授权被暂停或替换时，原留言派发的检查不再有效。GitHub 已受理的合并请求不能靠暂停留言撤回。

自动合并先核对完整文件清单和改名前后两个路径。`require_design_paths` 与 `manual_paths` 均为硬红线，优先于 `allowed_paths`。包清单与 `deploy/deploy.env.example` 为两类受控内容特判，均须使 PR HEAD 包含实时 `main` 并对比其内容：包清单只允许正式三位版本递增且高于 `main` 记录的版本（锁文件自身版本须与根包条目一致，依赖、脚本等其他字段变化留给人工）；`deploy/deploy.env.example` 仅在未被显式列入 `require_design_paths` 或 `manual_paths`、状态显式为 `modified`（无改名/增删）、实时 `main` 与 PR HEAD 两侧树条目均为 `100644` 普通文件、经原始字节严格 UTF-8 解码（`ignoreBOM: true`，拒绝起始 BOM）且全文仅注释行/空行变化时放行（与轻量通道发布和部署分流口径一致）。合并前再次读取 `main` 引用，发生变化或读取失败时跳过，重新核验后再合并。符号链接和原生 GitHub 自动关单关联均留给人工。代码自动合并开关开启后，代码 CI 在通过与失败时都请求复核，以便提示纳管 PR 的已知冲突，包括未授权自动合并的 PR。自动合并仍要求显式授权和双绿。冲突由维护者处理，新 SHA 重新走 CI 和双审，冲突不消耗自动修订次数。白名单包括文档、测试、内容、静态资源、明确列出的模块及 `src/routes/`、`src/services/`、`src/views/`、`public/js/`。另精确允许 `src/app.js`、`src/lib/http-cache.js`。双审须核对前者的全局认证、会话、CSRF、CSP 和限流，以及后者的公开与私有缓存隔离。四个目录内仅 `src/services/oauth-core.js` 保留精确人工例外，改名前后任一侧命中均不自动合并。OAuth 业务封装、资源授权路由、MCP 鉴权与后台令牌管理也在开放范围内。双审须核对这些入口的权限、授权范围与令牌校验，发布前维护者按实际差异复核并填写 `target_sha`。混入其他红线或未知路径也不自动合并。双审仍须阻塞实质缺陷和必要测试缺失。

已授权的代码 PR 仅在当前提交的 CI 和合并门禁通过、当轮两份有效批准核实后，才汇总路径、改名、文件类型、包清单及自动关单关联限制，一次写入 PR 评论并附运行链接。同一提交重跑不重复留言，超长清单见运行日志。合并冲突沿用已有提示。等待双审和 CI 不单独留言，评论不能代替合并授权。

机器人合并后显式调用交付核验。满足免部署条件且独立关单开关开启时自动关单。独立关单开关关闭时在 PR 上留下一条人工关单提示。仍需部署时保留 Issue 打开并记录实际合并 SHA，PushPlus 已配置时发送人工发布提醒。生产发布由维护者发起。

在标准 Design PR 合并前，`design_merge_to_code.allowed_mergers` 中的维护者可在 Issue 留言 `/tri-agent manual-code`，设计合并后跳过 Builder 并留下操作指引。若尚无代码 PR，也可用 `/tri-agent resume-auto-code` 恢复选择，再从既有手动开发入口续做。已经派发的运行由 Actions 管理。

维护者还可在自动接力派发前通过 Issue 评论显式指定当前阶段 Builder：`/tri-agent design-builder <codex|antigravity|opencode|default>`（`issue_to_design.allowed_authors` 白名单，作用于 `draft_design`）与 `/tri-agent code-builder <codex|antigravity|opencode|default>`（标准通道由 `design_merge_to_code.allowed_mergers` 校验，轻量通道由 `issue_to_design.allowed_authors` 校验，作用于 `implement_code`）。仅在 `dispatch` 派发时读取实时评论，后发合法指令覆盖先发，`default` 回退至 `.github/tri-agent.json` 默认值，`/tri-agent manual-code` 优先级高于 `code-builder`；实际生效值会在原派发登记评论中回显 `builder=<实际生效值>`，且指定 Builder 不可用时不静默回退默认工具。

人工开发时，从 `main` 创建 `feat/issue-N-<slug>`，推送后提交以 `Relates to #N` 关联 Issue 的代码 PR。设定 `PR`（编号）、`ISSUE`（编号）、`SHA`（完整 HEAD）、`BRANCH`（标准分支）、`PLAN`（已合入的方案路径）、`BUILDER`（纳管身份，决定另外两位 Reviewer），按顺序执行：

```bash
marker=$(jq -cn --argjson issue "$ISSUE" --arg branch "$BRANCH" --arg plan "$PLAN" --arg builder "$BUILDER" \
  '{issue_number:$issue,phase:"code",branch:$branch,plan_path:$plan,builder:$builder}')
gh workflow run tri-agent-gate.yml --ref main -f pr_number="$PR" -f head_sha="$SHA" -f mode=sync-marker -f marker_json="$marker"
# 待标记同步成功，再触发 CI 和双审。
gh workflow run ci.yml --ref main -f pr_number="$PR" -f head_sha="$SHA"
gh workflow run tri-agent-dev.yml --ref main -f action=review_pr -f pr_number="$PR"
```

### 1.4 自托管 Runner 排队提醒

`tri-agent-runner-queue.yml` 每 15 分钟运行，也可从 `main` 手动检查。启用 `runner_queue_alert` 并配置 PushPlus 后，巡检只读取本仓主分支派发的研发运行，核对仍排队的自托管模型 Job 及其创建时间。默认阈值为 15 分钟；同一运行只登记并推送一次。设计和开发按实际 Issue，复审与维护者补修按实际 PR 定位告警；同时填写两个输入不改变去重位置。排队可能来自 Runner 离线、忙碌或调度延迟，可沿通知链接区分。巡检由 GitHub 托管 Runner 执行。

**标签规范**（在 GitHub Settings → Labels 手工创建，代码不自动建删）：

| 标签 | 建议颜色 | 说明 |
|---|---|---|
| `tri-agent:start` | `#0E8A16` | 唯一启动闸门；Issue 当前仍带该标签且作者在白名单才会派发。 |
| `tri-agent:lite` | `#1D76DB` | 与 `tri-agent:start` 并存时，在首次合格运行读取实时标签时走轻量通道；单独使用不启动。 |
| `tri-agent:require-deploy` | `#D93F0B` | 将免部署改为等待人工部署，并阻止自动部署关单。手动部署包含全部关联 Code PR 后仍可关单。 |

**打标顺序与实时裁决**：通道只由首次合格运行（尚未写入 `<!-- tri-agent-auto:issue_to_design -->` 登记）调用 `getIssue` 时读到的实时标签决定；写入登记后补打或摘除标签不会改道、不会重派。要稳定走轻量，先加 `tri-agent:lite` 再加 `tri-agent:start`，或建单时同时附加；要稳定走标准方案，请勿在启动运行期间提前补打 `tri-agent:lite`。仅 `labeled(tri-agent:lite)` 会在工作流 `if` 预筛跳过，不进入并发队列，不会挤掉排队中的 `tri-agent:start` 启动事件。

**迁移说明**：`respect_skip_design_hint` 已从配置和脚本移除，Issue 正文里的「需求已明确，可直接开发」不再生效，也不会为旧 Issue 回填标签。旧 Issue 若确需轻量，在尚未写入自动接力登记前补打 `tri-agent:lite` 再触发 `tri-agent:start`；若已登记自动接力，改用手动入口 `skip_design=true`。

分发器在 GitHub 托管 Runner 上运行，PR 合并使用可信的 `pull_request_target: closed` 定义，只检出 `main`。它从 GitHub 读取当前 Issue/PR 记录，并使用来源 Issue 或 PR 上的 Actions 机器人登记避免重复派发。若登记后派发失败或运行缺失，先核对 Actions 和目标 PR，再使用对应手动入口恢复。正常接力开始后直接跟进其 Actions 运行。

生产发布时间由维护者选定。白名单内的代码 PR 即使通过按需自动合并，若需要部署仍保留 Issue，按通知从 GitHub 发起[人工发布](deployment.md#6-通过-github-actions-部署)。

### 1.3 提示词与执行耗时

四份提示词内联合并前校验和安全规则摘要，并在既有 YAGNI 段落按角色补充简短的职责边界指引（适用首次与修订，不新增模板变量或回执字段）。方案在「方案设计」开头列出改动路径、关键函数或路由、对应测试文件，正文聚焦职责与契约并新增「留待代码阶段验证的实现决策（Deferred to Code）」章节，避免堆砌逐行分支与大段伪代码；自动修订从第 1 次开始，优先处理阻塞项关联的文件和章节。双审提示词直接展示 `REVIEW_TYPE`（首审 / 复审）、`REVISIONS_USED`/`MAX_AUTO_REVISIONS`、`SELF_PREVIOUS_SHA`（本席位上次有效回执 SHA 或 `无（首审）`，沿第一父链最多回溯 50 个祖先提交）与 `SELF_PREVIOUS_VERDICT`（本席位上次裁决或 `无（首审）`）；`full_review=false` 且存在 `SELF_PREVIOUS_SHA` 时同步注入最小增量摘要 `INCREMENTAL_DIFF_SUMMARY`（`git log --oneline` 与 `git diff --stat`，异常静默降级为`（无）`不阻断复审），`full_review=true` 保持冷启动。Code 阶段双审另注入精确 `head_sha` 的外部 `CI_STATUS` 摘要（含 `ci.yml` 运行链接）。标准 Code 通道的首次开发、断点续做与独立 `review_pr` 共用 `DESIGN_HANDOFF_NOTES` 与 `.tri-agent/design-handoff/converge-blocking.json` 接收设计阶段交接上下文。规则变更时同步 `scripts/ci/tri-agent-control.mjs` 的 `PROJECT_RULES`，CI 仍执行完整的合并前自检。

Actions 在 `build`、`review`、`revise` 的模型调用返回后分别打印工具名、耗时秒数和退出码。两家 Reviewer 各有一条计时，便于区分模型耗时与工作排队。流程仍按现有次序运行。

## 2. Runner 与权限隔离

### 2.1 自托管 Runner

模型执行 Job 固定运行在 `[self-hosted, ai-sota-agent]`。安装、登录和资源配置见[自托管 Runner 安装手册](tri-agent-runner-install.md)。要求：

- 优先使用独立工作站或专用开发机；也允许复用生产服务器，但必须满足[方案 §3.2](tri-agent-dev-workflow-proposal.md)与[安装手册 §4](tri-agent-runner-install.md#4-资源档位与生产同机)的私有开发仓库、独立用户、cgroup 配额、生产路径/凭据隔离、网络边界和高峰余量约束。任一项不满足时改用独立开发机或虚拟机；
- Node.js 26、Python 3、Git 已安装；
- 使用专用 OS 用户运行 Runner，`HOME` 下只放三家工具的**官方订阅登录态**：
  - `codex login`
  - `agy`（首次交互登录）
  - `opencode auth login`
- 在 OpenCode Go 控制台关闭 **Extra Usage**；在 Antigravity CLI 设置中关闭自动扣减 **AI Credits**；
- 使用安装器时，通过安装参数或 `sudo ai-sota-runner models` 管理三家默认模型，预检与 Actions 共用同一份配置。见[配置与调整默认模型](tri-agent-runner-install.md#3-配置与调整默认模型)；
- 手工配置的 Runner 可用 `TRI_AGENT_CODEX_MODEL`、`TRI_AGENT_AGY_MODEL`、`TRI_AGENT_OPENCODE_MODEL` 指定模型。OpenCode 只接收 `opencode-go/` 前缀，可附加档位（如 `opencode-go/deepseek-v4.1-flash#high`），未指定时调用脚本默认使用 `opencode-go/kimi-k3`。调用脚本也支持用 `TRI_AGENT_AGY_EFFORT` 单独设置 Antigravity 思考强度；
- 模型任务串行：`ai-sota-agent` Runner 一次只执行一个模型 Job；workflow 内按 `github.run_id` 分组，Reviewer 在单个 Job 内顺序运行，避免全局并发组替换待运行任务。
- Builder 自测优先覆盖核心验收契约的真实入口、失败分支与副作用，通常选 1～5 个不同测试文件（支持 `test/*.test.js` 与本仓 `discuss/test_*.py`，后者走 `python3 -B -s -m unittest`），按实际影响增补。`discuss/test_discussion_compat.py` 在离线沙箱仅执行本仓 fixture 用例，真实跨仓兼容校验（`DISCUSSION_GROUP_DIR`）保留正式 `ci.yml` 执行且工具说明与回执显式提示跳过。修订聚焦阻塞项，修改后复测受影响项。同一快照已通过的同项不重复。必须串行调用等待终态并避免单轮并行发起多个 `js-check`/`py-check`；会话桥接层（`builder-test-session.py`）仅对 `js-check`/`py-check` 提供 ≤15 秒有界 FIFO 串行排队（超时或取消中止返回 `BUSY`），宿主机保持 `LOCK_NB` 单活锁且 `test-file`/`test-all` 并发仍立即返回 `BUSY`。`BUSY` 表示本次未执行，`RUNNING` 续等原任务。
- 通用的 `npm test` 通过要求由正式 CI 验收。仅在影响全局行为或明确要求本地全量时，核心定向测试通过后停止外围逐文件扫测，最终快照按需运行一次 `test-all`。这些是选择测试的建议，不新增门禁或调用上限。工具描述由 Runner 上安装的 `mcp.py` 提供，按[安装手册](tri-agent-runner-install.md)同步后生效。
- 代码阶段受控本地自测按席位开放：OpenCode、Codex 与 Antigravity 在宿主 `ai-sota-test` 入口就绪时通过 `scripts/ci/builder-test-session.py` 建立唯一的整数握手桥接。OpenCode 保持原权限 deny 与 `shell` 关闭并合入唯一 `ai-sota-test` MCP；Codex 在 `exec` 参数中追加 `--ignore-user-config` 与仅含 `ai-sota-test` 的 `-c mcp_servers.ai-sota-test.*` 覆盖，保留原 `workspace-write` 沙箱与输出参数。Antigravity 按方案 §4.6 增补使用 `agy acp --stdio --sandbox --include-default-customizations=false` 会话模式，以独立隔离临时 HOME（仅软链接订阅令牌文件并隔离配置目录，不加载全局/工作区配置与插件；或沿用专用密钥环 D-Bus）并与独立桥接目录分置创建会话，通过 `session/new` 的 `mcpServers` 仅注入 `ai-sota-test` 并请求 eager 加载，用 `session/set_config_option` / `session/set_model` 应用 `accept-edits`、模型与思考档位（消费返回的 `configOptions` 并处理 `config_option_update`），`session/request_permission` 每次仅申请单次授权（`allow_once`，缺失则取消），先拒绝 shell 与命令字段；edit 仅从 `Path`/`TargetFile` 等明确路径键取路径（`Target`/`Edits[].Target` 是源码文本），仅放行工作区内非受保护/控制面/敏感路径（与 `FORBIDDEN_CODE_PATHS` 对齐，拒绝 `.github`/`.githooks`/`.gemini`/`.git`/`.agents*`、任意层级 `.env`/`.env.*`、`.sensitive-words`、`site.local.json`、`mcp_config.json`、`hooks.json`、`.tri-agent*`、`scripts/ci`、`deploy/deploy.env*`（`deploy/deploy.env.example` 例外）、`deploy/site.local.json*`、`node_modules`、`public/vendor`、`dist`/`data`/`backups`/`reports` 与工作区根自身，移删拒绝 `scripts`/`deploy`/`public` 等受保护目录）编辑并精确匹配结构化身份或已核实完整工具名的 `ai-sota-test/builder_test`、拒绝近似名称/未知 MCP/伪造 `rawInput`；最终答复优先取最后一次工具调用后的 `agent_message_chunk` 段（末段为空时前段以空行分隔回退），工具输出与中间话术不混入，失败日志对临时 HOME 与桥接路径脱敏。入口未就绪或握手被拒时三家均回退原路径（Antigravity 为原 `agy --print`/stream-json 路径）与正式 CI，不放宽沙箱，也不以通用 shell 或其他全局配置回退。
- 宿主依赖安装首期保持 `build`、`revise` 与 `ci-fix` 的 `npm ci --ignore-scripts`，测试容器内不重复安装依赖。宿主对照按方案 §4.7 在独立干净工作副本固定提交、CLI、任务与 npm 缓存初态，做有无该步骤的配对并交换顺序，三家各覆盖 `build` 与 `revise`，记录安装、首个工具可用、容器冷拉与热跑耗时，并实际核对依赖 API 签名/源码读取、提示词渲染、测试回执、HEAD 断言与补丁内容；只有可重复收益且能事先判定任务需要类型/源码时才由维护者按受审流程决定按需安装，证据不足保持现状。

#### Builder 自测与 CI 失败反馈设计

- 首次开发和修订按改动选择测试。执行器端到端按主题选择：阶段推进、终审与翻译用 `test/worker.test.js`，额度、预检与冻结宿主用 `test/worker-quota.test.js`，报告再审议、站内检索与预研用 `test/worker-research.test.js`，Python 逻辑优先选具体 `discuss/test_*.py`，整组入口为 `test/worker-python.test.js`。每个文件均可独立执行，正式 CI 仍覆盖全部文件。
- 单文件限 180 秒，全量限 1500 秒，MCP、桥接和 Codex 工具调用限 1680 秒。会话和研发 Job 仍限 100、120 分钟。会话日志与 Step Summary 分别列出 `test-file` 和 `test-all` 单次最慢目标、结果、耗时和硬限占比，达到 80%（144 秒、1200 秒）标注慢测试。耗时提示不改变回执分类和统计事件。
- 自测统计反映调用历史。超时、失败或未完成的目标按操作和文件区分，同一目标复测通过可消除待复测提示。语法检查通过不能替代行为测试。快照匹配只表示最近一次快照与结束时一致。未执行、准入降级和异常均须可见，工作流摘要不匹配时按[安装手册](tri-agent-runner-install.md)核对可信主干，保留原隔离和准入约束。
- 正式 CI 失败时，先排除明确通过的测试，优先给出失败用例、位置和断言，再回退到日志尾部。相同错误行跨任务去重，保留各任务和步骤名称、运行链接、脱敏与长度上限。摘要作为不可信输入交给 Builder 分析，不改变失败分类、两次自修上限或合并门禁。
- 用混有成功噪声的 Node.js 和 Python 日志、跨任务重复、超时后语法通过以及降级场景验收。回滚时一并恢复测试入口和反馈脚本，无数据迁移。

### 2.2 Job 权限

| Job | 运行位置 | 权限 |
|---|---|---|
| `prepare` | GitHub-hosted | `contents: read`、`pull-requests: read`、`issues: read`、`actions: write`、`statuses: read` |
| `build` / `review` / `revise` / `ci-fix` | 自托管 | `contents: read`，`persist-credentials: false` |
| `wait-ci` | GitHub-hosted | `contents: read`、`pull-requests: write`、`issues: write`、`statuses: read`、`actions: read` |
| `publish` / `publish-revision` | GitHub-hosted | `contents: write`、`pull-requests: write`、`issues: read`、`actions: write` |
| `publish-ci-fix` | GitHub-hosted | `contents: write`、`pull-requests: write`、`issues: write`、`actions: write` |
| `archive` | GitHub-hosted | `contents: read`、`pull-requests: write`、`issues: write`、`actions: write` |
| `dispatch-review` | GitHub-hosted | `pull-requests: write`、`issues: write`、`actions: write` |
| `tri-agent-gate / evaluate-gate` | GitHub-hosted | `contents: read`、`statuses: write`、`pull-requests: write`、`issues: read`、`actions: write` |
| `ci / report-status` | GitHub-hosted | `pull-requests: read`、`statuses: write`、`actions: write` |
| `tri-agent-auto / dispatch` | GitHub-hosted | `contents: read`、`pull-requests: write`、`statuses: read`、`issues: write`、`actions: write` |
| `tri-agent-auto / authorization` | GitHub-hosted | `contents: read`、`issues: read`、`pull-requests: read`、`actions: write` |
| `tri-agent-auto / merge-approved` | GitHub-hosted | `contents: write`、`issues: write`、`pull-requests: write`、`statuses: read`、`actions: write` |
| `tri-agent-dev / notify-stalled` | GitHub-hosted | `contents: read`、`issues: write`、`pull-requests: write` |
| `tri-agent-runner-queue / check-queue` | GitHub-hosted | `contents: read`、`actions: read`、`issues: write`、`pull-requests: write` |
| `test-image / build-and-publish` | GitHub-hosted | `contents: read`、`packages: write`（仅 `main` 分支按指纹输入变更 `push` 触发、由维护者独立审入，精确 `github.sha` 检出并核对远端镜像存在性，产出 `ghcr.io/zxq1002/ai-sota-test` 与锁候选；Slice 1/3 基础就绪，ora2 Runner 接入与 `.github/test-image.lock` 启用前不开放即时自测） |

可信发布 Job 只从 `main` 加载控制脚本，不执行 PR 代码、不 `npm install` 待审仓库。模型 Job 在 `review` / `revise` 阶段从 `main` 取提示词与校验脚本，避免被待审分支篡改。

## 3. 持久纳管标记

纳管身份只由可信发布 Job 写入 PR 正文顶部的隐藏 HTML 注释：

```html
<!-- tri-agent-managed
{
  "schema": 1,
  "pr_number": 456,
  "issue_number": 88,
  "phase": "code",
  "builder": "codex",
  "branch": "feat/issue-88-demo",
  "plan_path": "docs/plans/issue-88-demo.md"
}
-->
```

- 标记绑定 `pr_number`、`issue_number`、`phase`、`builder`、分支与方案路径。轻量通道按 `fix/issue-<N>` 分支识别，使用同一 Schema，且 `plan_path` 必须为 `null`；
- 门禁判定顺序：**先判纳管身份，再查审核产物**；
- 标记损坏、缺失但分支命中 `design/issue-<N>` / `feat/issue-<N>` / `fix/issue-<N>`、或 GitHub API 暂不可用时，一律 **Fail-Closed**；
- 只有明确确认既无标记、也不命中流水线分支规约的普通人工 PR，才豁免双审并写入 `success`。

## 4. 审核回执与双审门禁

### 4.1 权威回执

- Reviewer 只输出结构化 JSON（`schema: 2`），由可信归档 Job 二次校验并注入 `run_id`；
- 归档为固定命名的 Actions Artifact：`tri-agent-receipt-pr<PR>-<sha>-<reviewer>`，保留 90 天；
- 交接目录为 `.tri-agent/` / `.tri-agent-artifacts/`，所有 `upload-artifact` 步骤显式启用 `include-hidden-files: true`，避免默认排除隐藏目录导致上传为空；
- Reviewer 原始回执 Artifact 名称包含 `run_id`/`run_attempt`/`sha`；`review` Job 输出确切产物名与生产 `run_id`/`run_attempt`，`archive` 按依赖输出精确下载（仅重跑归档时沿用原尝试产物），
  并校验原始回执同一 SHA、生产运行/尝试及当前复审轮次下限后再归档；权威回执的 `run_id`/`run_attempt` 绑定归档运行，原始审核身份保留在 `review_run_id`/`review_run_attempt`（连续补审只在旧格式缺失时回填），避免复用旧原始输出或丢失审核溯源；
- 回执绑定 `pr_number`、`issue_number`、`phase`、`checked_out_sha`、`builder`、`reviewer`、`verdict`、`blocking`、`suggestions`、`run_id`、可选 `run_attempt` 与可选原始审核身份 `review_run_id`/`review_run_attempt`；
- Artifact 过期、缺失、来源分支不是 `main`、来源工作流不是 `tri-agent-dev.yml`、`run_id` 不匹配或 Schema 无效，均视为缺失并阻塞；
- 最终门禁以 `review_run_id`/`review_run_attempt`（旧格式缺失时回填 `run_id`/`run_attempt`）比较 PR 当前复审轮次下限，仅重跑归档更新封装尝试不会绕过下限。

### 4.2 门禁裁决

`scripts/ci/check-tri-agent-gate.mjs` 的规则：

1. 纳管 PR 必须收齐两位法定 Reviewer（`AGENTS \ {builder}`）针对**当前 head_sha**、**当前 phase** 的有效回执；
2. 两位均 `APPROVE` 且 `blocking.length === 0` 才写入 `tri-agent-gate = success`；
3. **Design PR 维护者收敛放行（`gate.design_maintainer_override`）**：仅限 `phase === 'design'` 且两家均已产出当前 `head_sha` 有效回执、默认至少一家已 `APPROVE`（`require_at_least_one_approve: true`）但仍被局部问题阻塞时，允许配置白名单中的人类维护者（`user.type === 'User'` 且在 `.github/tri-agent.json` `gate.design_maintainer_override.allowed_approvers` 中）发表**从评论开头直接以 `/tri-agent converge <7-40位head_sha前缀> <放行理由>` 起首（指令前缀按忽略大小写匹配、单空格分隔、无前导空行/空格；工作流 `startsWith` 条件作打开 PR 的忽略大小写前缀预筛，`parseDesignConvergeCommand` 负责完整格式校验）**的评论。门禁要求每份阻塞回执均具备有效时间且评论 `created_at` **严格晚于（`>`）**最新阻塞回执时间（同秒、缺失或不可解析时间一律 Fail-Closed 阻塞；同 SHA 重跑 `review_pr`/`full_review` 产生新阻塞回执即作废旧指令）；命中后写入 `tri-agent-gate = success`，合并后仍可自动触发 `design_merge_to_code` 进入有单测与代码双审护航的 Code 阶段，并自动把放行时全部未关闭的 `blocking` 带入首次开发、断点续做与独立 Code `review_pr` 逐项核验（未闭环或无法取得完整清单时继续阻塞）。**仅对 `open` 状态 PR 的有效放行评论编辑或删除**触发同一串行 `evaluate-gate` Job 重算，唯一放行撤回后门禁自动恢复 `failure`；已关闭或已合并 PR 在评论入口即跳过且写回前仍会再次核对 `pr.state === 'open'`，防止队列竞态或合并后删改评论覆盖原绿灯；PR 级并发锁置于通过命令过滤条件后的 `evaluate-gate` Job 上，普通 PR 评论不会挤掉已排队的门禁刷新；Code PR 永不适用该放行；
4. 新提交立即作废旧批准与旧放行指令，两家必须对新 SHA 重新审核；
5. 同一 SHA 重跑 `review_pr` 时只补缺席或失败方，已有有效 `APPROVE` 自动跳过；
6. 写 Commit Status 前重新读取 PR 当前 `state` 与 `head.sha`，非 `open` 或 SHA 不一致则跳过，避免竞态覆盖已关闭/合并 PR 或新提交；
7. 所有未知异常按阻塞处理，绝不静默放行。

固定上下文名为 **`ci`** 与 **`tri-agent-gate`**；`ci` 工作流 Job 名为 `detect`/`test`/`cross-repo-checkout`/`cross-repo-test`/`report-status`，`tri-agent-gate` 工作流 Job 名为 `evaluate-gate`，均与 Commit Status 上下文不重名。

接力时机：`ci` 在发布或修订推送后立即显式触发；`tri-agent-gate` 由可信 `archive` Job 在权威回执归档完成后再触发，避免「尚未收到回执的早期运行」与「回执齐全后的最终状态」互相覆盖。`archive` 输出的 PR 双审汇总评论会优先保留阻塞明细、门禁结论、操作提示与运行链接，并将非阻塞 `suggestions` 按独立长度预算（`SUGGESTIONS_COMMENT_BUDGET`）以完整条目折叠展示；仅当 `phase === 'design'` 且当前 SHA 已收齐双审有效回执、至少一家给出 `APPROVE` 且进入 `escalated` 时追加 `/tri-agent converge` 止损提示。归档 Job 的固定命名产物声明 `overwrite: true`；归档失败或运行被取消时，门禁刷新步骤以 `always()` 和 2 分钟超时仍发起一次重判，防止覆盖上传中途取消后残留旧绿灯。人工直接向纳管分支推送时，`pull_request` 事件仍会触发门禁并按 Fail-Closed 阻塞，直到运行 `review_pr` 补齐回执。

## 5. 自动修订、重审与断点续做

- 每次都以当前 SHA 的两家有效回执判定。任一家缺席或失败就暂停，现有有效批准可由 `review_pr` 补审复用。
- **评审中断后的自动退避续跑（`review_auto_resume`）**：
  - `review` Job 在任一 Reviewer 未产出有效回执时执行 `tri-agent-lib.mjs classify-review-error`，按 CLI 独立诊断口径归类为 `quota_exhausted`、`transient_error`、`auth_error`、`permission_error` 或 `other`（工作区被改、HEAD 变更、无效回执及未知错误一律归为 `other` 不自动重试），并仅从带明确时区的 ISO/UTC/GMT 时间戳、HTTP-date 或相对时长中提取额度重置时间（模糊无时区本地时间或超出 24 小时回退默认阶梯）。
  - `archive` 进入 `paused` 时在归档评论首行写入隐藏标记 `<!-- tri-agent-archive:{...} -->`（含 `head_sha`、`review_epoch`、`missing_reviewers`、`reviewer_errors`、`auto_retry_count`、`next_retry_after_utc`，位于正文最前以防超长截断），且不扣减自动修订配额；非暂停终态（`approved`/`revise`/`escalated`/`head_drifted`）同步写出终态覆盖标记使旧暂停记录自动失效。
  - **分级退避与上限硬停**（配置见 `.github/tri-agent.json` 的 `automation.review_auto_resume`，默认启用、上限 `max_retries: 3`）：`transient_error` 按 `30m → 60m → 120m`，`quota_exhausted` 按 `1h → 2h → 5h`（存在合法明确重置时间时优先采用）；双方同时缺失时取较晚就绪时间。**独立分类隔离**：只要任一缺失 Reviewer 属 `auth_error`、`permission_error` 或 `other`，整单直转人工，绝不因另一方 `quota_exhausted` 被连带误派。
  - **部分回执含阻塞项规则**：当一方已返回有效回执（含 `blocking > 0` 的 `REQUEST_CHANGES`）而另一方因可恢复错误缺失时，自动续跑仅补跑缺失方并完整保留既有阻塞项；双方回执齐备后绝不因代码阻塞或 `revise_exhausted` 触发自动续跑。
  - **低频巡检与幂等防重入**：`.github/workflows/tri-agent-auto.yml` 新增每 30 分钟一次的 `schedule` Job `resume paused reviews`（无开放纳管 PR 时秒级退出，受 `TRI_AGENT_AUTO_PAUSED=true` 总闸控制）。仅对开放非草稿本仓纳管 PR、最新归档为匹配当前 `head_sha` + `review_epoch` 的合法 `paused` 记录、`next_retry_after_utc <= now`、未达上限、无在途 `tri-agent-dev.yml` 运行（标题不可解析按 Fail-Closed 跳过）且双回执未齐备时，写入幂等键 `PR + head_sha + review_epoch + retry_count` 与 `source: "review-resume"` 上游中继标记并派发受控 `review_pr`。若派发返回 503/超时且未删除登记，超过 10 分钟宽限期后会核对关联 Run 与在途任务：仍在途则跳过、确认未创建下游 Run 时同一 `retry_count` 最多执行 1 次有界补派（总计 2 次登记）、下游归档前取消/准备失败/无法确认或补派耗尽则停止重派并发送按 `(PR, head_sha, review_epoch, retry_count)` 去重的 `review_resume_stalled` 告警转人工；后续巡检一旦检测到同轮次 `review_resume_stalled` 可信标记即永久停派（不再查询或补派，防止与人工重跑冲突）；明确 4xx 拒派（`400/401/403/404/422`）立即停派并持久化告警，`429` 限流拒派独立持久化失败计数并在尝试上限（2 次）后停派告警。达到重试上限时停止重试并发送按 `(PR, head_sha, review_epoch)` 去重的 `review_resume_exhausted` 告警。
  - **补跑范围锁定与错误分类收紧**：自动续跑 `prepare` 严格将补跑范围锁定为可信暂停记录中的 `missing_reviewers`；读取任一既有回执发生瞬态异常或集合外回执无法核实时直接中止本次续跑，绝不扩大重跑范围。`run-agent.sh` 与 `classifyReviewerFailure` 统一确立鉴权（`401`）/权限拒绝（`403`/`permission denied`/`insufficient permissions` 等）优先于退出码 `11` 与额度词，收紧对单独 `quota` 的匹配，防止把权限或配置错误误判为可自动重试。
  - **人工优先权**：维护者随时可手动触发 `review_pr` 立即补审（不受退避冷却窗与自动重试上限限制），若当前处于同 `head_sha`/`review_epoch` 暂停态则沿用原 `auto_retry_count` 刷新状态，避免与已派发幂等键冲突。
- **Code 阶段外部 CI 先行与有界自修**：Code 阶段自动发布链（`publish`、`publish-revision`、`publish-ci-fix` 经 `ci_recheck=true`）在启动双审前必须经 `wait-ci` 等待当前精确 `head_sha` 的 `ci.yml` 通过，并将精确 `head_sha` 与运行链接经 `CI_STATUS` 传入 `review-code.md`。`wait-ci` 最长占用 PR 级并发组（`cancel-in-progress: false`）25 分钟，期间同 PR 仅保留 1 个 pending 槽位，连续重复触发可能互相顶掉排队项。等待仅保留两类终态：① 等待期间 PR `head_sha` 前进 → 静默非失败态中止（exit 0，不告警、不评论、不双审）；② CI 被取消 / 瞬态接口重试耗尽 / 超时 → Fail-Closed 阻塞并发送 `ci_wait_failed` 告警。跳过双审时不产出双审汇总评论、不刷新 `tri-agent-gate`。仅自动发布链且当前提交严格为机器人身份（`author` 与 `committer` 均为 `tri-agent[bot] <tri-agent[bot]@users.noreply.github.com>`，仅 `Tri-Agent-*` trailer 不算数）、且失败属于可自修代码/测试/自检类时，允许本轮最多连续 **2 次** CI 自动修复（自上次非 `ci-fix` 提交起计数，独立于 `max_auto_revisions: 2`）；维护者手动 `review_pr`（含 `full_review`）、人工提交、`check:sensitive` 敏感扫描失败（`ci_sensitive_failed`）、基础设施/依赖/未知失败（`ci_non_fixable_failed`）及本轮连续自修耗尽（`ci_fix_exhausted`）一律硬停不自修。CI 自修补丁执行反作弊硬校验，禁止删除已有测试文件或在测试中新增 `.skip(` / `skip: true` / `test.todo(` / `@unittest.skip` / `@pytest.mark.skip` / `skipTest(`。
- 收齐后仍有阻塞且额度未用尽，原 Builder 定向修订。设计 PR 与代码 PR 各有 **2 次**，从创建 PR 时的初始 SHA 之后开始统计成功推送的修订提交。复用旧分支新开 PR 从 0 开始。同一 PR 关闭后重开沿用原次数。空补丁、推送失败、CI 自动修复、仅补审和归档重跑均不计数。
- 方案和代码的自动修订复审读取上轮有效回执中的阻塞意见作为核对线索，仍独立审核新 SHA。每条阻塞意见需说明触发路径、实际后果和最小修正方式。
- **Design → Code 统一交接（`readDesignHandoff`）**：标准 Code 通道的首次开发（`implement_code`）、断点续做（复用 `existingPr`）与独立代码复审（`review_pr`）统一回查已合并 Design PR 最终受审 `head.sha` 与权威回执（优先沿方案文件引入提交定位，无法确认来源 PR 即按交接状态未知保持阻塞）：先读取权威回执，若双审直接通过且无阻塞则直接交接 `suggestions`（不受评论接口瞬态故障阻断），读取失败时仅在非 `converge` 放行且 `tri-agent-gate` 确认为双绿后降级并显式记录原因；若回执仍有未关闭 `blocking` 且为 `/tri-agent converge` 放行（无后续同 SHA 全量复审作废），自动固化全部未关闭项至 `.tri-agent/design-handoff/converge-blocking.json`（提示词长度截断仅影响展示，Code Builder/Reviewer 须直接读取该本地完整清单逐项核验）；瞬态 API/网络失败执行有界重试，仍无法取得完整权威回执或确认放行状态时按 Fail-Closed 阻塞 `prepare`（输出 `handoff_blocked=true` 并由 `notify-stalled` 发送 `design_handoff_failed` 告警）。
- 可信发布 Job 对新 SHA 触发 CI 和双审。两家给出有效批准无阻塞且该 SHA 的 `ci`、`tri-agent-gate` 均通过后，由维护者人工合并。
- `review_pr` 带 `full_review=true` 时，`prepare` 仅按 `(run_id, run_attempt)` 预校验轮次单调递增，并携带受理截止时间戳（`deadline_ms`）与确认截止时间戳（`confirm_deadline_ms`）派发 `tri-agent-gate.yml`（`mode=pending`）；全量复审轮次推进、`pending` 两段式占位/确认、纳管元数据同步（`mode=sync-marker`）与最终裁决全部收敛于 `tri-agent-gate.yml` 的 PR 级严格串行入口（`cancel-in-progress: false`）；`begin-full-review` 拒绝超时后的迟到占位并按数值比较 `(run_id, run_attempt)` 拒绝旧轮次重跑回退，先写临时占位 `全量复审占位 #<run_id>.<run_attempt>` 并确认其成为目标 SHA 最新生效状态后，再次复核截止时间（若跨过截止时间则保持原轮次、以有界重试补记 `failure` 并如实反馈是否关闭后返回未受理）才推进 PR 纳管标记（写失败则保持本次申请未受理）；`PATCH` 返回后重新核验 PR/SHA/轮次仍一致并发布显式受理确认状态 `全量复审已受理 #<run_id>.<run_attempt>`；随后以该状态在 GitHub 的 `created_at` 可见时间（对齐整秒、严格早于截止）判断是否生效；确认优先使用 POST 201 返回记录，回读 503 时不以 failure 撤销已成功写入的确认；`prepare` 查询 503 时在确认窗口内有界重试，主窗口末次查询失败（即使此前未读到占位）也会在剩余确认窗口内继续有界重试。若确认在截止后才可见（即使 HTTP 响应在截止前发起），则保留已单调递增的新轮次（绝不回退），在串行入口内以有界重试补写可重试 `failure` 并如实返回收口结果（持续失败时明确提示占位可能残留及重试指引）；`publish` 发现已有纳管标记元数据无变化时跳过正文更新，确需更新时也通过 `mode=sync-marker` 读取最新正文并保留现有复审轮次；`prepare` 仅在确认状态 `created_at < confirm_deadline_ms`（以可见时间为准，而非查询/HTTP 响应时间）且 PR 纳管标记轮次、`tri-agent-gate` 最新生效状态为 `全量复审已受理 #<run_id>.<run_attempt>` 后，才删除历史权威回执并启动两家重审；任一家缺失/失败都保持阻塞，旧批准不会被复用。

中断后的恢复入口取决于修订提交是否已推送。

1. **PR 创建前失败**：若目标分支尚未推送或已清理，恢复后按同一 `issue_number` 重跑 `draft_design` 或 `implement_code` 即可；若已有分支先于 PR 创建推送，**禁止自动续做或仅凭提交元数据放行**，须由白名单维护者人工核对远端分支提交与内容后，显式传入完整 40 位 `resume_head_sha` 重跑 `draft_design` / `implement_code`（或先清理旧分支）。轻量通道重跑开发时仍需传 `skip_design=true`，复审时从 PR 分支识别。
2. **自动修订推送前失败**：恢复后可重跑原入口。当前 SHA 仍须具备两家有效回执、至少一条阻塞意见和剩余修订次数。任一家回执缺失时，先运行 `review_pr`。
3. **修订已推送，复审缺失或未完成**：对原 PR 运行 `review_pr`，补齐当前 SHA 的回执。CI 接力中断时，对该 SHA 重新触发 CI。
4. **双审已通过，CI 失败**：偶发执行异常只需重跑同一 SHA 的 CI。需要改代码时，由维护者在原 PR 分支修正并推送新提交，再运行 `review_pr`，核对新 SHA 的两项检查。

自动修订无有效补丁时，原 PR 会收到「待维护者裁定 · 无可发布变更」及运行链接，Builder 理由按需脱敏并截断。先核对历史阻塞和 Builder 处置，再决定定向修改、裁定范围或补证据。此次交接保留原 SHA、已用次数和门禁状态，复审由新修订成功推送后接力。

实现与自动化测试均已完备、仅缺少部署前人工实机证据（真实云凭据、多视口、生产环境等）时，Reviewer **不得**把该项写入 `blocking`，应归入非阻塞 `suggestions` 并列出核验步骤、环境与预期结果；两家可正常给出 `APPROVE`、通过 `tri-agent-gate` 并允许自动合并。归档与门禁不再按 `detail` 自定义前缀分流阻塞项，任何旧人工核验前缀均按普通阻塞处理，仍触发自动修订与门禁阻塞，不能绕过代码缺陷、测试缺失或安全/权限问题的标准判准。部署前确认统一改在 `deploy.yml` 的 `precheck` 检查点完成（见 §7），维护者在 Issue「维护者预核验」段以 Markdown 复选框登记（未完成 `- [ ]`、完成后改为 `- [x]`；无此类项目写“无”）。

### 标准代码 PR 切片交接、跨边界核查与复审来源归类

1. **切片交接与首片合并前关单决策**：
   - 仅当已合并方案明确列出多个可独立验收、可独立合入的代码 PR 才按片交付（单 PR 内的实施或测试步骤不计作多片）。无明确后续指派时，首次只实现第一片并在 Builder 总结首行写 `Slice 1/N`（实际片总数）。
   - 事先合片须写入已合并方案或既有交接内容；后续切片须把已合入 PR、当前片号及验收边界明确写入 Issue 正文或已合并方案（确保 Builder 与两家 Reviewer 均可见），不得以普通评论或建议代替授权。修订、续做与 CI 自修留在原片内；确认前片合并且原工作分支清理后，再从 `main` 手动派发下一片 `implement_code`。
   - 首片合并前如有 `/tri-agent auto-merge-code` 持续授权，先留言 `/tri-agent hold-code` 暂停；需生产部署且父 Issue 继续承载多片时，首片至末片前相关 `deploy.yml` 勾选 `skip_issue_close`；属于免部署范围时改按可独立关单子 Issue 交付（每片独立方案与设计交接），全部合入并履行部署义务后再关闭父单。控制面提示词变更的普通关联 PR 在阶段二完成前同样须避开被自动发现关单（包含其合并提交的部署勾选 `skip_issue_close` 或以 `issue_numbers` 显式排除父 Issue）。
2. **跨边界真实入口核查表**（Code Builder 提交前静态反查与 Reviewer 首审/复审共用）：
   - **持久化**：从路由/任务受理追至实际提交与失败后重读，确认最终状态一致且拒绝路径无遗留写入。
   - **权限**：从入口身份、账户选择追至切换后执行与资源归属，用独立账户或被拒身份核查，不得用共用余额推断独立账户可用。
   - **资源上限**：从读取/扫描起点追至消费结束与释放，将慢响应体与重复扫描计入总预算，断言真实计数、窗口或中止效果（而非依赖墙钟耗时）。
   - **回滚**：从真实失败触发追至恢复动作与旧数据/旧版本再读取或运行，证明原数据可用。
   - **时区**：追至服务端原始值/格式、浏览器解析与最终展示，明确瞬时值或已格式化上海时间，以固定 UTC 环境对照排除二次转换。
3. **复审阻塞来源归类**：
   - 严格按本席位渲染的 `REVIEW_TYPE` / `self_previous_sha` 判定：本人 `self_previous_sha` 为空或 `full_review=true` 清空历史时按首审完整独立审核、**不加来源前缀**；`self_previous_sha` 非空时进入复审，每条 `blocking.detail` 在去空白后直接以唯一来源前缀开头（不得在前缀前加列表符或编号），同时命中按 **`[旧项未关]` > `[修订引入]` > `[首审漏检]`** 取首个命中项并保留触发路径、实际后果与最小修正。
   - 归档不按 `detail` 前缀分流阻塞项，所有 `blocking.detail` 均按普通阻塞纳入门禁与自动修订；`suggestions` 不加来源前缀。部署前人工核验项归入 `suggestions`，并在 Issue「维护者预核验」段以 Markdown 复选框登记（未完成 `- [ ]`、完成后改为 `- [x]`；无此类项目写“无”）。
4. **控制面变更试用与观察期口径**：
   - 每次控制面提示词变更合并后记录生效提交、时间、实际模型与思考档位（如 `opencode-go/deepseek-v4.1-flash#high`）及模板摘要，按创建顺序连续跟踪前 3 个新建纳管标准代码 PR（排除设计、轻量、普通维护、依赖更新及合并前已在途 PR），分别记录评审自动修订推送次数（0–2）、CI 自修次数（不占评审额度）、人工介入前后结果、三类阻塞来源原始分布及契约去重计数；若 3 例均未触发切片或范围膨胀，则记为“未触发”并静态演练六种边界（多片首次、事先合片、单片膨胀、下一片派发、部署跳过关单、免部署子单）后关单。

### 用完两次自动修订后的处理

**设计 PR 的维护者补修**：本仓开放的纳管设计 PR 用完两次自动修订后，若当前 SHA 的两份有效回执齐全、至少一家批准且仍有阻塞，可由 `gate.design_maintainer_override.allowed_approvers` 白名单维护者确认所有剩余阻塞同属一条设计契约，并从 `main` 手动派发：

```bash
gh workflow run tri-agent-dev.yml --ref main \
  -f action=supplement_design -f pr_number=456 \
  -f supplement_head_sha=当前PR的完整40位SHA \
  -f supplement_contract='一行说明所有剩余阻塞共同涉及的契约'
```

维护者负责核实契约归属。补修沿用原 Builder，只修改现有方案文档。发布时重新核对当前提交和回执。资格按提交记录分别统计：必须恰有两次自动修订且没有已发布的补修；补修发布后的复审沿用补修前两份有效回执作为上一轮上下文，两位审查者仍须对新 SHA 各自出具有效回执。成功推送的提交通过 `Tri-Agent-Design-Supplement: 1` 记录已用机会，空补丁或发布失败可核对状态后重试。新提交重新走双审、CI 和合并门禁。仍有阻塞时转入下方人工修订流程。

1. 打开当前 PR 的双审汇总，逐条确认当前 SHA 的剩余阻塞。若涉及旧 Issue 的需求范围或非目标边界调整，请**直接更新 Issue 正文**（准备阶段仅读取 Issue 正文，单独的补充留言不会自动下发给 Builder 或 Reviewer），再触发复审。
2. 在原 PR 分支人工修正并推送新提交，保留纳管标记与既有修订记录。若只是审核执行失败或回执缺失，直接运行 `review_pr` 补审即可。
3. **Design PR 收敛止损（可选）**：`.github/prompts/review-design.md` 已明确仅无实质后果的人工运维/回滚手册措辞及次级提醒归入 `suggestions`（人工步骤中涉及数据丢失、权限、回滚不可行或核心验收缺口的问题仍按 `blocking` 优先拦截）。若方案阶段已收齐两家有效回执、核心设计已获至少一方 `APPROVE`、仅余无实质数据/安全风险的措辞或局部细节拉锯，白名单维护者可在确认范围后于该 Design PR 下发表**直接以 `/tri-agent converge <当前SHA前7位或完整SHA> <收敛理由>` 开头**（单空格分隔、无前导空行或空格）的评论触发 `tri-agent-gate` 放行，合并后直接转入 Code 阶段自动带入未关闭阻塞项并以真实实现与单测逐项收口；若之后编辑改走或删除该放行评论，门禁会自动重算回退为阻塞。
4. 对原 PR 运行 `review_pr`。在合并前核对当前 SHA 的两家有效批准（或合法 Design 收敛放行）、`ci` 和 `tri-agent-gate`。两次额度用尽后，重跑和全量复审均不会再触发自动修订。
5. 若修订已推送但 CI 接力中断，对当前 SHA 重新触发 CI，再运行 `review_pr`。

```bash
gh workflow run ci.yml --ref main -f pr_number=456 -f head_sha=当前PR提交SHA
gh workflow run tri-agent-dev.yml --ref main -f action=review_pr -f pr_number=456
```

`run-agent.sh` 统一退出码：

| 退出码 | 含义 | 处理 |
|---|---|---|
| `0` | 成功且产出可校验 | 继续 |
| `10` | `AUTH_EXPIRED` 订阅登录态过期 | 在 Runner 用户下重新登录后重跑 |
| `11` | `QUOTA_EXHAUSTED` 订阅限流/额度耗尽 | 等待窗口恢复后重跑 |
| 其他 | 执行异常；进程退出码为 `0` 但输出文件为空或不存在时标记 `EMPTY_OUTPUT` 并以 `1` 失败 | 查看 Job 日志与失败诊断 Artifact 内的 `.tri-agent/*.log` |

`run-agent.sh` 失败时打印日志行数/字节数与末尾最多 120 行；`tri-agent-dev.yml` 的 `build`、`ci-fix`、`revise` 在失败时另上传 `tri-agent-builder-diagnostics-<run_attempt>`、`tri-agent-ci-fix-diagnostics-<run_attempt>`、`tri-agent-revision-diagnostics-<run_attempt>`（`if: failure()`、`continue-on-error: true`、`include-hidden-files: true`、`if-no-files-found: ignore`、保留 30 天），保存对应 `*.out.log`、`*.out` 与 `prompt.md`，成功链路的既有 Artifact 契约不变。

## 6. CI 自动测试

`.github/workflows/ci.yml` 同时支持 `pull_request` 与 `workflow_dispatch`，Job 按信任边界拆分为 `detect`/`test`/`cross-repo-checkout`/`cross-repo-test`/`report-status`：

| 检查项 | 触发范围 | 内容 |
|---|---|---|
| 单元测试与回归 | Code PR / 普通 PR | `npm test`（Node 26） |
| Code PR 体量软告警 | Code PR | 非锁文件改动超过 1,500 行或 25 个文件时在 `detect` 输出非阻断 `::warning::`（不拦截合并） |
| 敏感信息扫描 | 全部 PR | `npm run check:sensitive` |
| 合并前三大自检 | Code PR / 普通 PR | `npm run check:pre-merge` |
| Design PR 路径范围 | 纳管阶段为 `design` | 只允许改动 `docs/plans/*.md`；发现代码、文档或其他路径直接失败，防止以设计分支绕过测试 |
| 方案文档专项检查 | 改动含 `docs/plans/*.md` | 头部版本/日期与 `package.json`、`CHANGELOG.md` 一致、禁止占位符、200KB 硬上限；超过 35,000 字符或代码块累计超过 80 行时输出非阻断 `::warning::` 篇幅告警 |
| 跨仓讨论组兼容测试 | 改动含 `discuss/` | 断言 `DISCUSS_REPO`/`DISCUSS_REPO_KEY` 非空、检出 `HEAD === DISCUSSION_COMMIT`，实跑跨仓兼容测试与 `npm test` |

CI 按信任边界拆分为 `detect`（只读判定）→ `test`（无 Token/无跨仓私钥，运行 PR 代码）→ `cross-repo-checkout`（仅持只读跨仓私钥，检出并打包锁定版本，不执行 PR 代码）→ `cross-repo-test`（无跨仓私钥，运行兼容测试）→ `report-status`（干净 VM，持 `statuses: write` 写入 `ci`，仅此 CI Job 持 `actions: write` 派发设计与代码的合并检查）。`ci.yml` 与 `tri-agent-dev.yml` 在 workflow 级声明 `cache-mode: none`，且运行 PR 代码的 CI 作业不再使用 npm 缓存，确保 `workflow_dispatch` 默认分支上下文也不能写入或污染 Actions 缓存。`report-status` 即使 `detect` 失败也会回退 event/input 中的 PR/SHA 写入 `failure`，避免合并框一直停在 `Expected`；写入前重读 PR 当前 `head.sha`，一致时才写入固定 Commit Status `ci`。

## 7. 部署、健康核验与精准关单

运行时变更由维护者手动发起 `deploy.yml`。核对上次成功部署到本次目标的净差异。四个业务目录、`src/app.js` 或 `src/lib/http-cache.js` 有变化时，检查应用入口、缓存隔离、路由鉴权、服务写入、视图敏感信息及浏览器脚本，显式填写当前 `main` 的完整 `target_sha`，必要时填写 `site_url`。可填写 `issue_numbers`（逗号分隔）限定关单范围，或勾选 `skip_issue_close` 本次只发布。合并到 `main` 不触发生产部署。

业务范围检查与 Issue 确认相互独立。手填 Issue 编号、关闭 Issue、跳过关单或强制跳过人工核验均不能替代目标确认。无业务变化时可留空，此时建立维护前还须确认线上镜像版本与预检基线相同。详见[发布操作](deployment.md#6-通过-github-actions-部署)。

1. **部署前人工核验检查点（独立 `precheck` Job）**：在任何 `npm ci`、镜像构建、建立维护、备份与镜像切换前，以只读方式定位本次发布关联的 Issue：`issue_numbers` 手工指定优先；留空时通过 Actions API 只读查询最近一次 `deploy` Job 成功的 `deploy.yml` 运行 `head_sha` 作为当前已验收提交，再复用 `verify-deploy-issues.mjs` 的提交范围与关联 Issue 发现逻辑（不读取生产凭据、不执行额外生产操作）。仅识别每个关联 Issue「维护者预核验」段落中的 Markdown 复选框：存在未勾选 `- [ ]` 时默认阻断部署，并在运行摘要列出待核验项与关联 Issue；无该段、段落内无复选框或自由文本写“无”时不阻断常规发布。自动基线无法确认、API 异常或手工编号无效时按 Fail-Closed 阻断，该正常拦截不触发 `report-deploy-failure` 生产部署故障告警。
   - **显式强制跳过与审计**：`workflow_dispatch` 输入 `skip_manual_verification` 默认关闭，仅维护者显式启用时跳过上述人工核验检查点（可另填 `skip_manual_verification_reason`），并在运行摘要/日志及存在未确认项的关联 Issue 留言审计记录（触发者、UTC 时间、运行链接、目标提交、原因与待核验项；摘要列出全部关联 Issue，按 `run_id` 去重）；不跳过 `target_sha` 核对、测试、健康检查、回滚与关单核验，也不能被机器人、PR 内容或自动接力启用。`skip_issue_close` 不跳过该检查点；手工 `issue_numbers` 无效仍 Fail-Closed，自动基线定位失败仅在显式强制跳过时记录定位失败并继续；基线确定后的关联 Issue 发现、读取、身份校验或提交范围确认失败即使启用强制跳过仍阻断。
2. 工作流串行执行，核对实时 `main`。数据库用同一个写事务检查零在途并建立运行专属维护；忙碌或已有维护时保留状态，告警后等待人工重新发起。
3. 核验数据库与组件备份后切换，校验实际镜像提交、站点健康、启用时的执行器新心跳与锁定版本。终审自检已与部署解耦，按需在 Codex 额度可用时独立运行，不阻断发布。失败保留维护与恢复证据。仅归属和代次仍匹配时解除本次维护。
4. 独立 `verify-issues` Job 使用验收的实际提交，通过 SSH 和外部访问再次核对当前版本、受控发布记录及健康。任何项无法确认或被后续发布取代，均保留 Issue。
5. 留空时从上次成功验收且与切换前镜像一致的 SHA 到本次实际验收 SHA，查找新增的已合并代码 PR 及其关联 Issue。上次基线不明、同一 SHA、历史或分页不完整时跳过自动关单。只有免部署来源的 Issue 仍由独立流程处理，除非显式要求部署验收。随后完整读取每个候选的 Issue 时间线及 PR 列表，涵盖关联 fork PR。仍有打开的关联代码 PR 时保持 Issue 打开。至少一个已合并关联代码 PR 必须包含在实际部署 SHA，其他未包含的 PR 须证实免部署才可豁免。带 `tri-agent:require-deploy` 的 Issue 须包含全部关联代码 PR。关单前再查关联及部署回执。
6. **免部署自动关单前人工核验**：`tri-agent-auto.mjs` 的 `closeWithoutDeploy` 关单前复用同一「维护者预核验」段落复选框判定；关联 Issue 存在未勾选 `- [ ]` 时保持 Issue 打开并回写提示，由维护者完成核验并勾选后手动关单，不绕过人工核验自动关闭。

运行失败需先按[部署运维手册](deployment.md#6-通过-github-actions-部署)核验维护和回滚状态。使用不同尝试号的单独 Job 重跑无法借用旧发布回执。启用新流程前先确认旧关单运行已结束。

## 8. 安全边界与订阅计费

- `.github/workflows/tri-agent-dev.yml` 声明 `cache-mode: none`，模型执行与审查作业不拥有 Actions 缓存读写令牌，PR 代码无法污染主干缓存（CodeQL 当前查询尚未识别 `cache-mode`，`github/codeql#23006`；`test/workflow-cache-policy.test.js` 动态锁定相关 `workflow_dispatch` 工作流的缓存配置不得回退；上游修复前改动被标记步骤后误报可能重新出现，仍需按误报关闭）；
- `run-agent.sh` 启动任何 CLI 前强制 `unset`：`OPENAI_API_KEY`、`OPENAI_API_BASE`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`OPENROUTER_API_KEY`、`GITHUB_TOKEN`、`GH_TOKEN`；
- 托管准入与条件本地自测桥接：`prepare` 在进入自托管 Runner 之前强制校验 main 上 `workflow_dispatch` 的白名单维护者或合法机器人接力身份、设计合并授权、轻量双标签与上游发布登记（`dispatch-review` 先写唯一结构化评论标记并传递 `upstream_comment_id`）；若 PR 创建前已有远端分支，拒绝机器人自动续做与未核准复用，仅在白名单维护者显式传入完整 40 位 `resume_head_sha` 并复核分支提交归属后才锁定恢复起点（`resume_branch_sha`）与原 Builder；`build`/`revise` 仅在收到匹配的 `expected_start_sha` 时执行后续安装，`publish` 在打补丁与开 PR 前复核远端头未偏离 `resume_branch_sha`（或未被外部抢先推送）。当 `phase=code`、`builder` 为 `opencode`/`codex`/`antigravity` 且自托管机已安装 `/run/ai-sota-test/control.sock` 与 `/usr/local/lib/ai-sota-test/mcp.py` 时，`tri-agent-dev.yml` 以 `--builder-test-mode enabled` 渲染自检说明，`run-agent.sh` 通过 `scripts/ci/builder-test-session.py` 与受控宿主入口建立仅传整数 `run_id`/`run_attempt` 的会话握手：OpenCode 按 v2.5.1 契约合入 `mcp.servers.ai-sota-test`、`policies`（`mcp.use` 仅放行 `ai-sota-test`）与 `<server>_<tool>` 权限规则（仅允许 `ai-sota-test_builder_test`）；Codex 使用 `--ignore-user-config` 与仅声明 `ai-sota-test` 的 `-c mcp_servers.ai-sota-test.{command,args,env,startup_timeout_sec,tool_timeout_sec}`，保留原 `exec` 沙箱、模型和输出参数，工作区未受信任配置继续不加载；Antigravity 使用独立隔离临时 HOME（仅软链接订阅令牌文件并隔离配置目录；或沿用专用密钥环 D-Bus）与独立桥接目录启动 `agy acp --stdio --sandbox --include-default-customizations=false`，经 `session/new` 会话级 `mcpServers` 仅注入 `ai-sota-test` 并请求 eager 加载，经 `session/set_config_option`/`session/set_model` 应用 `accept-edits`、模型与思考档位（消费返回的 `configOptions` 并处理 `config_option_update`），并在 `session/request_permission` 每次仅申请单次授权、先拒绝 shell 与命令字段，仅放行工作区内与 `FORBIDDEN_CODE_PATHS` 对齐的非受保护路径编辑（`Target`/`Edits[].Target` 不计为路径）与精确结构化/完整工具名的 `ai-sota-test/builder_test`、拒绝近似名称/未知 MCP/伪造 `rawInput`，最终答复优先取最后一次工具调用后的 `agent_message_chunk` 段（末段为空时前段以空行分隔回退），失败日志对临时 HOME 与桥接路径脱敏、结构化 RPC 错误优先于 stderr 分类；退出后单独将 `last_test_snapshot_sha256` 与 `verify_snapshot` / `final_snapshot_sha256` 分列记账；`tri-agent-dev.yml` 在 `build`、`ci-fix` 与 `revise` 对已启用或宿主存在 `/run/ai-sota-test/control.sock` 或 `/usr/local/lib/ai-sota-test/mcp.py` 任一组件时启用 `--builder-test-require-admission`，握手被拒（如 `WORKFLOW_DIGEST_MISMATCH`、`ADMISSION_DENIED`）或入口异常时写入 `admission_aborted: true` 统计并以退出码 `12` 立即 Fail-Fast 中止启动 Builder，由 `notify-stalled` 发送 `builder_test_admission_failed` 告警（附脱敏原因）；普通路径、设计阶段或握手通过后由 CLI 自身返回退出码 `12` 时保留原执行失败语义，不触发准入告警；仅在宿主两者均未安装且渲染未启用时沿用原兼容路径；`review` 与设计阶段保持关闭。
- **握手可观测性与瞬态重试**：宿主机 `ai-sota-test` 在握手阶段对匿名 GitHub REST 与 `raw.githubusercontent.com` 的**瞬态 HTTPS 超时/网络失败及 HTTP 5xx** 各最多重试一次（REST 重试计入单次握手预算，400/401/403/404/429 等 4xx、重定向、响应超限与解析异常不重试；持续 5xx/超时仍有界 Fail-Closed）；失败握手响应中的脱敏错误摘要写入宿主 `handshake` audit 的 `error`（截断时附 `error_truncated`）、`builder-test-session.py` 的 `::error` 诊断与 `cifix.out.log`/`builder.out.log`/`revise.out.log`，并作为 `admission_error` 写入 `fallback_plain` 统计与 `builder_selftest_summary` 事件摘要（展示为「宿主诊断=...」，经会话层与事件层双重脱敏限长），避免只看到 `ADMISSION_UNAVAILABLE` 无法判断是超时、HTTP 状态码还是分页异常。
- **代码自动派发前的依赖锁预检**：设计 PR 手动或自动合并后，以及轻量 Issue 直接进入代码阶段时，`tri-agent-auto` 在写入接力登记前执行 `check-builder-test-lock.py --main-ref HEAD`，只读取已检出的可信 main。仅退出码为 0 且结果为 `MATCH` 才继续。锁过期、不可读或脚本异常时不登记、不派发，在来源 PR 或 Issue 上按接力阶段、原因和可用的主干及锁指纹去重告警。设计、补充设计和复审不受影响。
- **恢复代码接力**：核实告警原因。需要换锁时，等待主干 `test-image` 构建，将候选锁通过独立 PR 合入 main。预检恢复后由维护者执行 `gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=<N>`（将 `<N>` 替换为 Issue 编号）。轻量通道还须追加 `-f skip_design=true` 并保留双标签。手动入口和运行期间的依赖变化仍由 Runner 校验。
- **受控自测依赖锁前置校验**：`build`、`ci-fix` 与 `revise` 在渲染提示词后、启动 Builder 前（仅当受控自测已启用）使用来自可信主干的 `scripts/builder-test/fingerprint.py`，对可信主干依赖指纹、主干 `.github/test-image.lock` 与当前工作快照依赖指纹做三方比对。`lock_behind_main`（主干锁落后于主干指纹）、`unmerged_dependency_change`（当前快照含未合入依赖变更）、`stale_branch_against_main`（分支依赖过期）、`all_hashes_diverged` 或锁文件不可用时，以 `DEPENDENCY_LOCK_ERROR` 在 Actions 日志给出原因与三方指纹并写出 `deps_lock_blocked`/`deps_lock_reason`，立即 Fail-Fast 失败、不启动 Builder 也不导出补丁；由 `notify-stalled` 发送 `builder_deps_lock_blocked` 告警（附脱敏原因码，无 PushPlus 也写可见评论），避免 Builder 完成开发后才在自测阶段遇到 `DEPENDENCY_MISMATCH`。
- **设计补充（PR #342，Relates to #341）**。[原方案 #233](plans/issue-233-builder-runner.md) 的试行范围只包含开发和修订。#341 的两轮修复分别涉及目录描述符生命周期和清理测试的异常注入，均可由 Worker 回归测试发现。单靠最后一次调用成功无法确认这些用例在最终代码上通过，因此对 Worker 及直接改动的 Python 测试要求逐文件回执。为让自修补丁满足同一条件，CI 自修也接入原隔离会话。其余关联测试由 Builder 选取，真实跨仓兼容性仍交正式 CI 验证。
- `build`、`revise` 和 `ci-fix` 在导出补丁前根据暂存区核验回执。修改 `discuss/worker.py` 必须在最终快照执行并通过 `test-file discuss/test_worker.py`，新增或修改的直属 `discuss/test_*.py` 也须逐个通过。缺少工具、握手降级、仅做语法检查、仅跑整组或回执过期均会阻止这些补丁导出，并经 `notify-stalled` 发送 `builder_selftest_blocked` 告警。其余补丁在未安装受控测试入口时保留原 CI 降级路径。
- Codex 使用 `--sandbox read-only`（Reviewer）/ `workspace-write`（Builder）；Antigravity --print 回退路径 Builder 使用 `--sandbox --mode accept-edits` 且**不**启用 `--dangerously-skip-permissions`，Reviewer 使用 `--sandbox --mode plan`，并通过 `--settings` 仅授予 `git diff/status/log/show/rev-parse` 与 `rg` 只读命令，避免无头模式因命令权限无法交互确认而缺失回执；OpenCode Builder 使用 `build` + `--auto` 且彻底关闭 `shell`（仅保留内置文件工具并禁止 `external_directory`），Reviewer 使用 `plan` Agent 且不加 `--auto`；两者均通过 `OPENCODE_CONFIG_CONTENT` 禁止外部目录/联网，Reviewer 额外禁止编辑并只允许只读 git/rg shell；未接入本地自测入口时 Builder 不执行仓库测试/自检，相关命令统一交给隔离 CI；
- Reviewer 运行后断言工作区 `git status --porcelain` 为空，否则拒绝其回执；
- Builder 补丁禁止修改控制面与敏感路径：`.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/`、`.tri-agent/`、`.tri-agent-artifacts/`、`deploy/deploy.env`、`deploy/site.local.json`、`.env*`、数据库与备份目录；拒绝符号链接；
- Builder 可以提交带占位值的普通文件 `deploy/deploy.env.example`。实际配置 `deploy/deploy.env` 及其他同前缀路径继续受保护，模板仍须通过敏感信息扫描；`deploy/` 维持 `require_design_paths` 目录级 Fail-Closed，仅对未被显式点名、显式 `modified`、前后两侧均为普通文件（`100644`）、经原始字节严格 UTF-8 解码（`ignoreBOM: true`，拒绝起始 BOM）且仅纯注释/空行修改的 `deploy/deploy.env.example` 在轻量通道发布、代码自动合并与部署分流三处保持一致豁免。
- OpenCode 只允许 `opencode-go/` 前缀的 Go 订阅模型，防止按量回退；
- `ci.yml` 按信任边界拆分 Job：`npm ci`/`npm test` 不暴露 GitHub Token；跨仓私钥只出现在不执行 PR 代码的 `cross-repo-checkout` Job；写 `ci` 状态的 `report-status` Job 不检出或执行 PR 代码；
- Runner 用户不应持有生产 SSH 私钥或带写权限的长期 PAT。

> 提示词与 Issue 正文可能包含不可信内容。Runner 须使用专用账号。生产同机时仅处理维护者控制的可信输入，生产服务的身份、数据和凭据与 Runner 隔离。

## 8.5 结构化运行事件与离线效能聚合

流水线在关键控制面节点输出极简、只追加的 `schema: 1` JSONL 结构化事件（全部写入 `${{ runner.temp }}/tri-agent-events.jsonl`，不污染工作区或 Git 历史），作为旁路可观测能力，**任何采集或上传异常仅打印告警、不阻断主流水线**。

### 事件格式与安全红线

- **顶层字段白名单**（`scripts/ci/tri-agent-lib.mjs` 的 `EVENT_FIELDS`）：`schema`、`ts_utc`、`event`、`issue`、`pr`、`head_sha`、`phase`（`design`/`code`/`deploy`）、`stage`（`build`/`revise`/`review`/`archive`/`ci_wait`/`ci_fix`/`auto_merge`/`precheck`/`deploy`/`close`）、`actor_type`（`bot`/`human`）、`builder`、`reviewer`、`trigger_type`、`run_id`、`run_attempt`、`ci_run_id`、`duration_ms`、`outcome`、`detail`。
- **严禁内容**：`detail` 严格受 `DETAIL_WHITELIST` 限制，拒绝并剥离 `source`、`code`、`diff`、`patch`、`prompt`、`body`、`token`、`secret`、`stdout`、`stderr` 等字段；短字符串通过零依赖 `sanitizeEventString` 复用与 13 类内置敏感信息规则一致的掩码脱敏。
- **Builder 自测统计**：`scripts/ci/builder-test-session.py` 按 `op`（`js-check`/`py-check`/`test-file`/`test-all`/`other`）统计调用次数、`PASS`/`TEST_FAILED`/`BUSY`/其他计数、累计耗时，另列超时调用数（属于其他计数）和待复核目标数，并记录会话级轻量快检有界排队（`js-check`/`py-check`，≤15 秒上限）产生的 `queue_wait_ms`；通过 `stats_status` 明确区分有调用（`ok`）、零调用（`no_calls`）、回退原路径（`fallback_plain`）与采集失败（`collection_failed`），经 `--builder-test-stats-out` 旁路落盘供 `tri-agent-dev.yml` 生成 `builder_selftest_summary` 事件；握手被拒时可附脱敏限长的 `admission_error`（`DETAIL_WHITELIST` 白名单字段），事件摘要以「宿主诊断=...」展示。

### 产物上传与定期归档

`tri-agent-dev.yml`、`tri-agent-auto.yml` 与 `deploy.yml` 按 Job 独立上传轻量 Artifact：`tri-agent-events-<run_id>-<attempt>-<job>`（`if: always()`、`continue-on-error: true`、`if-no-files-found: ignore`、`retention-days: 90`），并在 `$GITHUB_STEP_SUMMARY` 输出精简摘要表。Builder 构建、CI 自修与修订 Job 失败时另上传按 `run_attempt` 区分的诊断日志 Artifact，保留 `*.out.log`、`*.out` 与 `prompt.md`，不改变成功链路既有产物。

由于 GitHub Actions Artifact 默认保留 90 天，建议按月或每次复盘前拉取本地归档：

```bash
# 列出仓库内仍未过期的事件 Artifact
gh api --paginate repos/<owner>/<repo>/actions/artifacts \
  --jq '.artifacts[] | select(.name | startswith("tri-agent-events-")) | [.id, .workflow_run.id, .name, .created_at] | @tsv'

# 下载指定运行的所有事件 Artifact 到本地归档目录
gh run download <run_id> -p 'tri-agent-events-*' -D ./metrics-archive/2026-12
```

### 离线聚合脚本与统计口径

`scripts/ci/tri-agent-metrics.mjs` 仅依赖 Node.js 内置模块与 `tri-agent-lib.mjs`，可直接读取归档目录与可选 GitHub 元数据 JSON（包含 `issues`/`pulls`/`workflow_runs`/`deployments`）：

```bash
node scripts/ci/tri-agent-metrics.mjs \
  --events-dir ./metrics-archive/2026-12 \
  --metadata ./metrics-archive/2026-12/github-meta.json \
  --format markdown \
  --out ./metrics-archive/2026-12/report.md \
  --json-out ./metrics-archive/2026-12/report.json
```

聚合口径边界：
- **重复导入去重**：按事件规范化 JSON 去重，输出 `duplicate_events_dropped`；
- **工作流重跑取舍**：按 `(run_id, detail.job)` 选取每个 Job 最新的有效 `run_attempt`，保留未重跑 Job 与该最新尝试下全部 PR/Issue 明细（缺少 `detail.job` 的历史事件回退至稳定维度分组，`deploy_accepted` 按 `run_id` 归并）；同一尝试内的失败仍阻止误判成功；
- **耗时拆分**：区分「暂停等待（按评审运行/尝试/PR/阶段/HEAD 合并同次 `quota_paused`/`review_paused` 并保留原因与 Reviewer 明细；仅匹配同一 PR/阶段/HEAD 的后续补审，被新提交替代时标记失效缺失）」「派发排队（`workflow_runs.run_started_at - created_at`）」与「实际执行（`stage_completed.duration_ms`）」；无法获知外部额度恢复时刻时统一统计为暂停等待时长；
- **最终提交双批准与部署验收口径**：最终双批准先按 `(pr, head_sha)` 存储，仅按合入时的 PR HEAD（绝不用 squash `merge_commit_sha` 代替）匹配并汇总到 Issue；部署执行（`deploy` Job 的 `stage_completed`）与生产验收（`verify-issues` 的 `deploy_accepted` 或带明确成功状态及 `accepted_at` 的 `deployments` 元数据）严格分离，失败/未完成/缺少 `accepted_at` 均不计入验收耗时（绝不用 `created_at` 代替）；
- **旁路降级与隔离**：`build`/`ci-fix`/`revise` 与 `deploy` 计时文件均以受保护写入 JSON（失败仅告警，绝不覆盖原退出码或 `login`/`quota` 输出），事件步骤经 `tri-agent-lib.mjs record-agent-events` 旁路记录且在 `working-directory: ${{ runner.temp }}` 下执行（避免直接加载临时 env 或在待审工作区运行内联脚本）；
- **一次部署关联多 PR**：按 `run_id`（或 `deployed_sha`）计为一次部署并统计 `multi_pr_deployments`，同时将验收时间传播给该次部署包含的全部关联 PR/Issue；免部署（`no_deploy`）Issue 不计入部署验收缺失；
- **缺值标缺**：缺失字段显式计入 `missing_count` 并在报告中标注「缺失」，严禁按 `0` 参与中位数/P90 计算；
- **观测值与归因**：自测耗时、CI 首轮通过率、自动修复次数与端到端耗时均作为直接观测值输出，净收益归因留作复盘分析结论。

## 9. 文件与命令

```text
.github/
  tri-agent.json                 三工具默认分工与 max_auto_revisions
  ISSUE_TEMPLATE/feature-request.yml
  prompts/design.md              方案起草
  prompts/dev.md                 代码开发
  prompts/review-design.md       方案独立审核
  prompts/review-code.md         代码独立审核
  workflows/tri-agent-dev.yml    唯一调度入口
  workflows/ci.yml               自动测试与 Commit Status ci
  workflows/tri-agent-gate.yml   双审门禁与 Commit Status tri-agent-gate
  workflows/deploy.yml           现有 ARM64 部署 + 独立健康核验与关单
scripts/ci/
  tri-agent-lib.mjs              标记/回执/API/ZIP 共享库与 schema: 1 结构化运行事件定义/脱敏/汇总
  tri-agent-metrics.mjs          纯标准库离线效能聚合脚本（去重/重跑/多 PR 部署/缺失标缺/分位数）
  tri-agent-ci-gate.mjs          Code 阶段外部 CI 等待、失败分类、自修计数与反作弊校验
  tri-agent-control.mjs          prepare / render-prompt / publish / archive / dispatch-review
  check-tri-agent-gate.mjs       门禁裁决
  check-design-docs.mjs          方案文档专项检查
  tri-agent-notify.mjs           研发卡点、CI 自修硬停与交接阻塞通知；静态 import 零 npm 依赖——tri-agent-auto/runner-queue/gate 全部 Job 与 dev 的 prepare、publish、publish-ci-fix、archive、publish-revision、dispatch-review、wait-ci、卡点通知 Job 都不执行 `npm ci` 直接运行 scripts/ci 入口（涉及 tri-agent-control.mjs 与 tri-agent-ci-gate.mjs），站点侧 npm 依赖（如 scanner.js 的 markdown-it）只能在使用处动态加载并提供失败降级，`test/tri-agent-ci-deps.test.js` 守护该约束。长期取舍：通知 Job 无依赖运行，`no_changes` 的 Builder 理由在无依赖环境显示「理由未完成脱敏扫描」降级文案（恢复理由需将 scanner 对 inline-images 的依赖惰性化）
  verify-deploy-issues.mjs       部署后健康核验与精准关单
  deploy-precheck.mjs            部署前人工核验检查点（只读基线定位、结构化确认与强制跳过审计）
  builder-test-session.py        OpenCode / Codex / Antigravity 代码阶段受控本地自测会话桥接（Antigravity 使用 agy acp 会话级 MCP、eager 加载、受保护路径权限边界、最终答复分段与路径脱敏；无专用入口或握手被拒时自动回退原链）
  run-agent.sh                   三家订阅 CLI 无头适配（退出码 0/10/11）
test/
  tri-agent-gate.test.js
  tri-agent-admission.test.js
  tri-agent-auto.test.js
  tri-agent-convergence.test.js
  tri-agent-ci-deps.test.js
  tri-agent-events.test.js
  tri-agent-metrics.test.js
  verify-deploy-issues.test.js
  deploy-precheck.test.js
  run-agent.test.js
  builder-image.test.js / builder-runner.test.js / builder-mcp.test.js
```

常用本地校验：

```bash
node --test test/tri-agent-gate.test.js test/tri-agent-admission.test.js test/tri-agent-auto.test.js test/tri-agent-convergence.test.js test/tri-agent-ci-deps.test.js test/tri-agent-events.test.js test/tri-agent-metrics.test.js test/verify-deploy-issues.test.js test/deploy-precheck.test.js test/run-agent.test.js test/builder-image.test.js test/builder-runner.test.js test/builder-mcp.test.js
node scripts/ci/check-tri-agent-gate.mjs --pr 456 --sha <40位SHA> --no-post
node scripts/ci/check-design-docs.mjs docs/plans/issue-88-demo.md
```

## 10. 验收清单（回归参考）

隔离仓库验收已完成并归档。以下清单保留为后续流程大改、更换 Runner 或仓库能力变化时的回归参考；涉及隔离仓库真实分支保护的验收项需在具备平台分支保护能力的仓库重跑：

1. 用一个真实小需求走通「Issue → `draft_design` → 合并 Design PR → `implement_code` → 合并 Code PR（确认未提前关单）→ 部署 → 独立健康核验 → 关单」；
2. 验证四条路径：自动开 PR、自动修订推送、同 SHA 补审、普通人工 PR；以 PR 合并框实际识别并更新两项必需检查为准；
3. 负例：纳管 PR 回执缺失仍阻塞；新提交使旧批准失效；PR 创建前额度耗尽可续做；PR 创建后单家退出码 11 不提前修订；缺一即停；部署失败不关单；外部 `/healthz` 或执行器健康未确认不关单；误填无关 Issue 不关单；
4. 跨仓与方案文档：涉及 `discuss/` 的改动实际检出锁定提交并跑兼容测试；Design PR 的 `docs/plans/*.md` 头部与占位符检查生效；
5. 订阅与权限：三家仅使用官方订阅凭据、按量回退被阻断、Extra Usage 与 AI Credits 自动扣减已关闭；模型 Job 的 `contents: read` 与 `persist-credentials: false` 生效；并在目标 Runner 上用无敏感数据的工作副本验证 OpenCode Builder 副本内可编辑且工作副本外临时目录写入被拒绝；
6. 以无方案的小需求跑通轻量 Code PR，核对同一 SHA 的 CI 与双审；补一例红线改动，确认在推送前被拒绝。
7. 由白名单维护者合并双绿 Design PR，验证仅自动派发一次编码，已开 Code PR 或暂停时跳过。在隔离环境启用另外两个节点，核对标签、白名单、实际部署范围及维护和在途讨论保护。
8. 全部通过后按正式仓上线方式运行：合并 PR 前由维护者人工核对同一 `head_sha` 的 `ci` 与 `tri-agent-gate` 双绿灯；若未来仓库能力允许，再在正式仓库 `main` 启用平台级必需检查。

## 11. 故障排查

| 现象 | 排查 |
|---|---|
| `AUTH_EXPIRED` / 退出码 10 | 在 Runner 用户下重新登录对应 CLI；确认 `HOME` 未被 Job 覆盖 |
| `QUOTA_EXHAUSTED` / 退出码 11 | 等待订阅窗口恢复，确认 Extra Usage / AI Credits 未开启。按[恢复入口说明](#5-自动修订重审与断点续做)检查修订 SHA 是否已推送，再选择重跑原入口或补审 |
| 双审通过但 `ci` 失败 | 偶发失败可重跑同一 SHA 的 CI；若须改代码，人工推送新 SHA 后执行 `review_pr` |
| 自动修订已用 2/2 且仍有阻塞 | 按[超限处理流程](#用完两次自动修订后的处理)在原 PR 人工修订并复审 |
| 门禁一直红、提示回执缺失 | 查看 `tri-agent-dev` 的 `review` Job 是否失败；恢复后跑 `review_pr` |
| 回执 Artifact 过期 | 对同一 SHA 跑 `review_pr` 重新生成回执 |
| `ci` 不在合并框出现 | 确认分支保护已启用且必需检查名为 `ci`/`tri-agent-gate`；确认写入前 head 未变化 |
| 本地 `check:pre-merge` 提示外部讨论组有更新 | 允许 AI-SOTA 暂不跟随讨论组最新版本，该提示不阻断本地测试与门禁；需要同步升级锁定版本时再按 [讨论执行器文档 §7](discussion-worker.md#7-与-ai-discussion-group-的版本配合) 处理 |
| PR 分支被非纳管 PR 占用 | 换一个分支前缀或先关闭冲突 PR；流水线不会接管人工 PR |

## 12. 已知限制

- Actions Artifact 默认保留 90 天；过期后纳管 PR 会阻塞，需重跑 `review_pr` 生成新回执；
- 自托管 Runner 离线时工作流排队，不会在 GitHub-hosted Runner 上执行模型调用；
- 来自 Fork 的 PR 默认拿不到仓库 Secrets 与写权限，跨仓兼容测试与状态写入会失败并保持阻塞；
- `pull_request` 事件使用 PR 分支的 workflow 定义；正式启用必需检查后，仍应只允许可信维护者推送分支；
- 三家 CLI 的只读能力不完全一致，Reviewer 的最终保障是「只读参数 + 运行后工作区清洁断言 + 可信归档校验」，不是操作系统级沙箱。
