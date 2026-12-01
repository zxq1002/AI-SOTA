# AI-SOTA 三工具自动化研发工作流设计方案（v2.4）

> 版本 v1.48.1 · 更新日期 2026-12-01 · 状态：v2.4（运行手册见 [三工具自动化研发工作流](tri-agent-dev-workflow.md)；隔离仓库验收已完成并归档，正式仓已上线；受 GitHub 私有免费仓限制未启用平台分支保护，采用合并前人工核对同一 `head_sha` 的 `ci` 与 `tri-agent-gate` 双绿灯） · 返回 [README](../README.md)

## 1. 背景与目标

AI-SOTA 当前已具备成熟的本地校验与部署能力（`npm test`、`npm run check:sensitive`、`npm run check:pre-merge`、跨仓讨论组兼容测试以及 ARM64 部署流水线 `.github/workflows/deploy.yml`），但个人日常研发仍需在 **Codex**、**Antigravity CLI（`agy`）**、**OpenCode** 三个工具间手工搬运上下文、开 PR 和整理审查意见。

**目标**：面向个人自用维护场景，**一次性交付完整五环节研发流水线**，围绕 GitHub Issue 与 PR 串联「需求 → 方案 → 开发 → 验收 → 上线」，在控制订阅消耗与维护成本的前提下达成三项约束：

1. **双审交叉门禁**：方案设计与程序开发两阶段均由 `{codex, antigravity, opencode}` 中的 **1 个工具产出（Builder）**、**另外 2 个工具独立审核（Reviewer）**同一 `head_sha`，双审通过方可推进；
2. **人工把控关键节点**：自动完成建分支、开 PR、汇总双审、跑测试与回写上线结果；维护者只负责确认需求、合并 PR 与显式发起上线；
3. **只消耗既有订阅额度**：三家工具只运行在受控 Runner 主机（工作站、专用开发机，或满足 §3.2 约束的生产服务器）的专用用户下，**仅使用各家官方订阅凭据**（禁止按量 API 回退），并核验订阅侧超额自动扣费开关均已关闭。

**非目标与已裁减项（相对 v1.3 收敛）**：

- 不把自动开发 Runner 与生产服务置于同一信任边界：允许复用生产服务器，但仅限满足 §3.2 的私有开发仓库、独立用户、资源配额、生产路径/凭据隔离与串行约束；任一项不满足时使用独立开发机或虚拟机；
- 不引入 `auto-start`、六种斜杠命令、多 Bot 身份、每日定时巡检、PushPlus 通知、GitHub Environment 二次审批与自动合并开关；
- 不改动 AI-SOTA 业务运行时代码（`src/`、`discuss/`）及现有部署回滚边界。

## 2. 首版五环节端到端设计

| 环节 | 自动执行 | 维护者操作 |
|---|---|---|
| **1. 需求** | 提供统一 Issue 模板（背景、范围、验收条件）；后续 Design PR 与 Code PR 使用普通引用（如 `Relates to #N`）关联，**不使用 `Closes/Fixes` 关键字**以防合入 `main` 时提前关单 | 确认需求清晰后，手动触发方案阶段 |
| **2. 方案** | Builder 创建分支并起草 `docs/plans/issue-<N>-<slug>.md` 开启 Design PR（写入持久纳管标记）；另外两家在同一次工作流中分别独立审核当前 `head_sha`，由可信发布步骤汇总为一份 PR 评论并显式接力写入 `ci` 与 `tri-agent-gate` Commit Status | 核对双审汇总结果，确认通过后手动合并 Design PR |
| **3. 开发** | Builder 依据已合并的方案起草代码与测试、创建 Code PR（写入持久纳管标记）；另外两家分别独立复审。每个 PR 最多自动修订 **2 次**，修订推送后显式触发两家重审并刷新 `ci` 与 `tri-agent-gate` 状态 | 确认进入开发。用完两次仍有阻塞时人工处理并复审 |
| **4. 验收** | GitHub 托管 Runner 跑 CI（单测、敏感扫描、`check:pre-merge`、Design PR 专项检查 `docs/plans/*.md`）；涉及执行器、讨论组锁定版本或契约样本时，实跑锁定版本的跨仓兼容测试 | 在 PR 合并框核对当前 `head_sha` 的 `ci` 与 `tri-agent-gate` 两项必需检查均为绿色后手动合并 |
| **5. 上线** | 复用现有 `.github/workflows/deploy.yml`（ARM64），按明确的 `main` 提交部署；部署后**独立核对生产 `/healthz`（启用执行器时一并核对执行器健康）**，再核对关联 Code PR 已合并且合并提交包含在本次部署 SHA 中，全部确认后回写并关闭对应 Issue | 确认无在途议题、开启维护、核对备份，再通过现有 `workflow_dispatch` 显式发起部署 |

```mermaid
flowchart LR
    I["1. 需求 Issue<br/>普通引用关联（禁用 Closes）"] -->|"workflow_dispatch<br/>draft_design"| D["2. Design PR<br/>写入持久纳管标记<br/>1 产出 + 2 独立审核"]
    D -->|"阻塞意见<br/>（最多自动修订 2 次）"| D
    D -->|"双审通过 + 人工合并"| C["3. Code PR<br/>workflow_dispatch<br/>implement_code"]
    C -->|"阻塞意见<br/>（最多自动修订 2 次）"| C
    C -->|"合并框 ci + tri-agent-gate 全绿<br/>+ 人工合并 main"| R["4. 显式发布<br/>deploy.yml<br/>(workflow_dispatch)"]
    R -->|"独立核验生产 /healthz & 执行器<br/>+ 核对合并提交已包含于部署 SHA"| OK["回写版本与链接<br/>关闭已包含的关联 Issue"]
    R -->|"部署失败 / 健康未确认 / 未包含"| FAIL["保持 Issue 打开并记录原因<br/>沿用自动回滚 / 人工整包核对边界"]
```

## 3. 核心架构：单入口、单串行订阅 Runner 与权限隔离

### 3.1 运行拓扑与固定必需检查接力（P1-2 闭环）

```mermaid
flowchart TB
    M["维护者手动触发<br/>GitHub Actions UI / gh workflow run"]
    M -->|"tri-agent-dev.yml<br/>draft_design / implement_code / review_pr"| AGENT["受控 Self-hosted Runner<br/>工作站 / 专用开发机 / 生产服务器（须满足 §3.2）<br/>[self-hosted, ai-sota-agent]<br/>模型执行 Job（permissions: contents:read · persist-credentials:false）"]
    AGENT -->|"上传经校验的结构化产物"| CTRL["可信发布/记账 Job（从 main 加载控制逻辑）<br/>单一发布身份 · 写持久纳管标记 / 推分支 / 开 PR / 发评论"]
    CTRL -->|"显式 workflow_dispatch 接力<br/>写入前重读 PR 当前 head.sha"| GATE["GitHub-hosted Runner (ubuntu-latest)<br/>写入固定 Commit Status：ci & tri-agent-gate"]
    PR["普通人工 PR<br/>pull_request 事件"] -->|"原生触发"| GATE
    M -->|"deploy.yml<br/>workflow_dispatch"| ARM["GitHub-hosted Runner (ubuntu-24.04-arm)<br/>镜像构建 · deploy.sh · 独立健康核验 · 安全关 Issue"]
```

- **单一调度入口（`.github/workflows/tri-agent-dev.yml`）**：采用手动 `workflow_dispatch`，只提供三个操作（`action`）：
  1. `draft_design`：传入 `issue_number`（可选覆盖 `builder`），起草方案并开 Design PR + 两家审核汇总；
  2. `implement_code`：传入 `issue_number`（可选覆盖 `builder`），读取已合并方案、起草代码与测试、开 Code PR + 两家审核汇总；
  3. `review_pr`：传入 `pr_number`，对当前 `head_sha` 补跑缺席/失败的 Reviewer 或全量复审并刷新汇总。
- **固定必需检查的发布方式与唯一名称（P1-2 闭环）**：
  - 首版**唯一选用 GitHub Commit Status**（`POST /repos/{owner}/{repo}/statuses/{sha}`）发布两项必需检查，上下文名称固定为 **`ci`** 与 **`tri-agent-gate`**；
  - 原因：`workflow_dispatch` 原生 Job 绿灯无法直接满足 PR 分支保护，且同名 Check Run 与 Commit Status 并存时 GitHub 可能要求两者同时通过（[GitHub 必需检查规则](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)）。为此，`ci.yml` 与 `tri-agent-gate.yml` 的工作流 Job 名固定使用不同名称（如 `run-ci`、`evaluate-gate`），绝不与 Commit Status 上下文名 `ci`、`tri-agent-gate` 重名；
  - `ci.yml` 与 `tri-agent-gate.yml` 同时支持 `pull_request`（服务普通人工 PR）和 `workflow_dispatch`（由可信发布 Job 在**创建 PR、自动修订推送新提交、同 SHA 补审汇总**后显式触发）；
  - 可信步骤写入 Commit Status 前，**强制重新读取 PR 当前的 `head.sha`**，仅当目标 SHA 仍等于最新 `PR.head.sha` 时才写入最终状态，避免竞态把旧运行结果覆盖到新提交或写偏到陈旧提交。

### 3.2 Job 级权限与待审代码物理隔离（P1-2 / P2 闭环）

- **部署位置与生产服务器复用约束**：订阅 Runner 可运行在维护者工作站（macOS/Linux）、专用开发机，或复用生产服务器；复用生产服务器必须同时满足以下约束（安装手册 §4 提供对应参数、检查与同机示例）：
  1. **私有开发仓库**：Runner 只注册到自己的私有开发仓库（`--repo`），不注册到公开仓库或生产业务仓库；仓库 Actions 权限保持最小化；
  2. **独立用户**：安装器建立独立的 `ai-sota-runner` 用户/组，Runner、预检与三家 CLI 均以该 UID 运行；不加入 `sudo`、`docker` 或生产服务组；
  3. **资源配额**：通过 systemd cgroup 设置 `CPUQuota`、`MemoryHigh`、`MemoryMax`、`MemorySwapMax`、`TasksMax`，并在生产高峰保留余量；安装器按本机配置生成初值，可用安装参数覆盖；
  4. **生产路径与凭据隔离**：启用 `ProtectSystem=strict`、`ProtectHome=tmpfs`、`PrivateTmp`、`NoNewPrivileges`、`ProtectProc=invisible`，并用 `InaccessiblePaths` 阻断生产站点/执行器目录、环境文件、路由登记与容器 socket；Runner 只保存三家订阅登录态，不接触生产凭据；
  5. **网络与并发边界**：文件系统隔离不隔离本机网络，生产 API 须独立鉴权并配置防火墙；模型 Job 全局串行，避让生产高峰；
  6. **启用前验收**：冷安装与三家短调用通过，核对 cgroup 内存峰值/OOM、生产健康与高峰余量，并按安装手册 §4 确认生产数据、备份和凭据路径不可被 Runner 账号访问；
  任一项不满足时，改用独立开发机或虚拟机，不启用生产同机 Runner。生产同机不改变 `deploy.yml` 手动部署、健康核验与回滚边界；
- **模型执行 Job 权限写实（P2 闭环）**：
  - 工作流模板在模型执行 Job 上**显式禁用仓库写权限**（`permissions: { contents: read }`，遵循 [GitHub 令牌权限说明](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token)，不依赖单靠 `unset GITHUB_TOKEN` 限权）；
  - 检出步骤强制设置 `persist-credentials: false`；
  - 三家 Reviewer 均以只读方式运行（只读沙箱 / 禁用写工具），仅产出经 Schema 校验的结构化审核 JSON；Builder 仅在受限工作副本产出补丁/变更产物；
- **可信控制/发布 Job 隔离**：从默认分支 `main` 加载控制脚本，运行于干净环境，**不执行任何待审 PR 代码或 `npm install`**；只消费校验后的产物，使用单一发布身份执行推送分支、开 PR、写入持久纳管标记、发 PR 评论以及显式触发 `ci.yml` / `tri-agent-gate.yml`。

### 3.3 默认分工与统一契约（`.github/tri-agent.json`）

三家 CLI 共用一份默认分工配置与一套输入/输出契约，只需指定 Builder，其余两家自动成为 Reviewer：

```json
{
  "agents": ["codex", "antigravity", "opencode"],
  "defaults": {
    "design_builder": "antigravity",
    "code_builder": "opencode"
  },
  "max_auto_revisions": 2
}
```

- 触发 `draft_design` / `implement_code` 时若不指定 `builder`，自动读取 `.github/tri-agent.json` 对应默认值；单次触发可在表单中临时覆盖；
- 方案与代码两阶段可各自选择 Builder。既有纳管 PR 续做沿用原 Builder，`builder:<tool>` 等标签仅作展示辅助。

## 4. 双审门禁、持久纳管标记与权威回执

### 4.1 持久纳管身份与审核产物解耦（P1-1 闭环）

为避免“开 PR 后审核产物尚未写入、Artifact 超过保留期被清理（[GitHub 产物保留规则](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-repository)）或 API 暂时不可用”时，把等待双审的纳管 PR 误判为普通 PR 豁免放行，明确将**纳管身份**与**审核结果**彻底解耦：

1. **持久纳管标记（仅由可信发布步骤写入）**：
   - 创建或纳管 PR 时，由可信发布步骤写入持久化元数据标记（在受控发布身份下写入的持久标记，绑定 `pr_number`、`issue_number`、`phase`、`builder` 与分支前缀约定 `design/issue-<N>` / `feat/issue-<N>`，不依赖会过期的 Actions Artifact）；
   - 门禁判定顺序：**先判纳管身份，再查审核产物**。只要 PR 命中持久纳管标记，或因 GitHub API 故障**暂无法确认其非纳管身份**，一律按 **Fail-Closed 保持阻塞**（写入 `failure`/`pending` Commit Status），绝不落入普通 PR 豁免；
   - 仅当明确确认 PR 不含持久纳管标记、且不属于流水线分支规约的普通人工 PR 时，`tri-agent-gate` 才写入 `success`（说明“非流水线纳管 PR，豁免双审”）。
2. **权威结构化审核回执（仅承载审查结果）**：
   - 取消按 `P0/P1/P2` 自动放行低级问题的做法，显式区分 **「阻塞意见（`blocking`）」** 与 **「改进建议（`suggestions`）」**；
   - 每份结构化审核产物由可信控制逻辑归档，绑定 `pr_number`、`phase`、`checked_out_sha`、`builder`、`reviewer` 与 `run_id`：

```json
{
  "schema": 2,
  "pr_number": 112,
  "issue_number": 88,
  "phase": "code",
  "checked_out_sha": "<40-char PR head_sha>",
  "builder": "codex",
  "reviewer": "antigravity",
  "verdict": "APPROVE",
  "blocking": [],
  "suggestions": [
    { "location": "src/routes/example.js:42", "detail": "可补充空数组分支注释" }
  ],
  "run_id": 123456789
}
```

### 4.2 门禁裁决规则（`scripts/ci/check-tri-agent-gate.mjs`，纯 Node.js 零依赖）

1. **纳管 PR 产物缺失必阻塞**：已纳管 PR 若读取不到审核产物（尚未写入、Artifact 过期或 API 失败），一律输出阻塞（`failure`）并说明缺失原因，绝不降级豁免；
2. **双审全量核对**：仅当该 `pr_number` 对应的两位法定 `reviewer`（`{codex, antigravity, opencode} \ {builder}`）在当前最新 `checked_out_sha === PR.head.sha` 与匹配 `phase` 下均存在可信运行归档的有效回执，且两者均满足 `verdict === 'APPROVE'` 与 `blocking.length === 0` 时，才写入 `tri-agent-gate = success`；
3. **新提交立即作废旧批准**：PR 推送新提交后旧 `head_sha` 的批准自动失效，两家必须针对新 `head_sha` 重新审核；
4. **同提交重审只补缺席或失败方**：在同一 `head_sha` 上再次触发 `review_pr` 时，可信控制逻辑先读取该 `pr_number + head_sha` 已归档的有效权威记录，已取得有效 `APPROVE` 的一方自动跳过，仅补跑缺席或失败的一方；
5. **以实体事实判断进度**：真实状态完全由 GitHub 实体（Issue 开闭、PR 状态、当前 `head_sha`、持久纳管标记与可信运行记录）决定；标签与 PR 评论仅作人类可视化展示；
6. **门禁启用时机**：在隔离仓库用真实分支保护完成全部验收后，再在正式仓库 `main` 启用 `ci` 与 `tri-agent-gate` 为必需检查。

## 5. 有界修订、恢复入口与订阅计费防线

### 5.1 每个 PR 最多自动修订 2 次

- 收齐当前 SHA 的两家有效审核后才决定是否修订。两家均批准时等待维护者核对 CI 与双审并合并。额度耗尽或异常只收到一家时，暂停补审。
- 有阻塞且仍有额度时，由原 Builder 按当前意见修订。可信发布 Job 成功推送新 SHA 后计一次，再对该 SHA 触发 CI 和双审。每个新 PR 从初始 SHA 起算，原 PR 重跑或重开沿用既有记录。
- 两次后仍有阻塞时停止自动修订，按[运行手册](tri-agent-dev-workflow.md#用完两次自动修订后的处理)在原 PR 人工修订并复审。

### 5.2 中断后的恢复入口：按修订 SHA 是否已推送区分

`scripts/ci/run-agent.sh` 统一退出码：`0`（成功且通过 JSON 校验）、`10`（`AUTH_EXPIRED` 登录态过期）、`11`（`QUOTA_EXHAUSTED` 订阅窗口限流/额度耗尽）、其他非零（执行异常）。遇 `10`/`11` 时停在原处、保留现场，并按以下四类入口恢复：

- **PR 创建前失败**：此时尚无 `pr_number` 可供 `review_pr` 使用。维护者恢复后直接重新触发原入口 `draft_design` 或 `implement_code`（传同一 `issue_number`），控制逻辑自动探测并复用已有分支或已提交工作成果继续完成开 PR；
- **自动修订推送前失败**：重新触发原入口；当前 SHA 仍须具备两家有效回执、至少一条阻塞意见和剩余修订次数。任一家回执缺失时，先运行 `review_pr` 补齐；
- **修订已推送，复审缺失或未完成**：保留已推送的修订提交与纳管标记，对原 PR 运行 `review_pr` 补齐当前 SHA 的回执；CI 接力中断时，对该 SHA 重新触发 `ci.yml`；
- **双审通过但 CI 失败**：偶发执行异常只需重跑同一 SHA 的 CI；确需改代码时，由维护者在原 PR 分支修正并推送新提交，再运行 `review_pr`，核对新 SHA 的 `ci` 与 `tri-agent-gate`。

### 5.3 计费目标：仅使用订阅凭据，禁止按量回退

1. **订阅凭据白名单与按量环境变量净化**：
   - **Codex**：复用本机 `codex login` 订阅登录态；
   - **Antigravity CLI（`agy`）**：复用本机 `agy` 订阅登录态；
   - **OpenCode Go**：允许使用官方 Go 订阅凭据（[OpenCode Go 接入说明](https://opencode.ai/docs/console/go/)），显式绑定 Go 订阅模型 ID；
   - `scripts/ci/run-agent.sh` 启动任何 CLI 前强制 `unset` 非订阅按量 API Key 变量（`OPENAI_API_KEY`、`OPENAI_API_BASE`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`OPENROUTER_API_KEY`）及 `GITHUB_TOKEN`/`GH_TOKEN`，严禁静默回退到按量 API；
2. **订阅侧超额扣费开关核验（启用前必查）**：
   - **OpenCode Go**：控制台确认 **Extra Usage** 已关闭（[OpenCode Go 用量规则](https://opencode.ai/docs/console/go/#usage-beyond-limits)）；
   - **Antigravity CLI（`agy`）**：配置中确认自动扣减 **AI Credits** 已关闭（[Antigravity CLI 设置](https://antigravity.google/docs/cli-settings)）；
3. **跨平台无头适配**：`run-agent.sh` 封装 `codex exec`（`--sandbox read-only` / `workspace-write`）、`agy -p`（显式 `--mode`、`</dev/null`）与 `opencode run`，兼容 macOS 与 Linux（工作站、专用开发机或受控生产服务器）工具链。

## 6. 自动测试门禁与既有部署流程衔接

### 6.1 自动测试（`.github/workflows/ci.yml`，GitHub-hosted `ubuntu-latest`）

同时支持 `pull_request`（普通 PR）与 `workflow_dispatch`（由可信控制 Job 针对精确 `head_sha` 显式接力），完成后在重读 PR 当前 `head.sha` 一致的前提下统一写入固定 Commit Status **`ci`**：

| 检查项 | 触发范围 | 执行内容与显式断言 |
|---|---|---|
| **单元测试与回归** | Code PR / 普通 PR | `npm test`（Node 26，与 `deploy.yml` 对齐） |
| **敏感信息扫描** | 全部 PR | `npm run check:sensitive` |
| **合并前三大自检** | Code PR / 普通 PR | `npm run check:pre-merge` |
| **Design PR 方案文档专项检查** | Design PR（改动含 `docs/plans/*.md`） | 显式校验本次变更的 `docs/plans/*.md`（核对与 `package.json`/`CHANGELOG.md` 一致的头部版本日期声明及零未闭合占位符），补齐 `check-pre-merge.mjs` 仅扫 `docs/` 顶层的盲区 |
| **跨仓讨论组兼容测试** | 改动涉及 `discuss/`、`discuss/discussion-group.lock` 或 `discuss/fixtures/` 时必跑 | 显式断言 `DISCUSS_REPO` 与 `DISCUSS_REPO_KEY` 非空、检出目录 `_discuss/repo` 存在且 `git -C _discuss/repo rev-parse HEAD` 严格等于锁文件 `DISCUSSION_COMMIT`（任一不满足直接失败，杜绝 Python 用例条件跳过假绿），随后设置 `DISCUSSION_GROUP_DIR` 实跑 `python3 discuss/test_discussion_compat.py` 与 `npm test` |

### 6.2 发布上线、独立生产健康核验与精准关单（P1-3 闭环）

- **保留单一显式触发入口**：合并 `main` **不会自动部署**；维护者在确认**无在途议题、开启维护、核对备份**后，通过现有 `.github/workflows/deploy.yml` 的 `workflow_dispatch`（[GitHub 手动触发工作流](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)）显式发起上线；
- **PR 禁止使用自动关单关键字**：Design PR 与 Code PR 正文一律使用普通引用（`Relates to #N`），避免合入 `main` 时提前触发 GitHub 自动关单（[GitHub Issue 关联规则](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)）；
- **关单前的独立生产健康核验（P1-3 闭环）**：由于现有 `deploy/deploy.sh` 对外部 `/healthz` 失败仅告警而非中止，不能直接以 `deploy.sh` 退出 0 作为关单依据。回写并关闭 Issue 前，工作流必须独立执行两项核验：
  1. **外部生产 `/healthz` 实测返回 200**：请求实际生产站点 `/healthz` 确认对外可访问且健康；
  2. **讨论执行器健康核验（启用 `DISCUSS_ENABLED=true` 时）**：通过部署通道确认执行器 systemd 服务处于正常活跃状态、无失败停服；
  - 上述任一项未确认（包括外部地址不可达或未配置导致无法核验）时，**一律保持全部关联 Issue 打开**，在 Issue 中回写实际部署提交、运行链接与“生产健康待人工核验”原因；
- **关闭 Issue 前的合并提交包含性核对**：独立生产健康核验全部通过后，对 `issue_numbers` 中的每个 Issue 逐一校验：
  1. 存在已合并到 `main` 的关联 Code PR；
  2. 该 Code PR 的实际合并提交（`merge_commit_sha`）是本次部署提交 `deployed_sha` 的祖先提交（`git merge-base --is-ancestor <merge_commit_sha> <deployed_sha>`）；
  3. **仅当生产健康与包含性核对全部通过时**，才在该 Issue 回写 `deployed_sha`、站点版本与 Workflow Run 链接并关闭 Issue；无关或未包含于本次部署 SHA 的 Issue **保持打开**并输出跳过说明；
- **部署失败严格沿用既有双边界**（见 [部署与恢复规约](deployment.md)）：部署失败时所有关联 Issue **一律保持打开**并回写失败结果与运行链接，区分：
  1. *站点健康检查失败*：`deploy/deploy.sh` 已自动回滚至上一版本并中止；
  2. *讨论执行器部署失败*：脚本停止 worker 并非零退出，站点可能已切换，须保持维护并由人工按规约核对整包版本后恢复。

## 7. 一次性交付文件清单

```text
.github/
  tri-agent.json                 # 三工具默认分工（design_builder / code_builder / max_auto_revisions）
  ISSUE_TEMPLATE/
    feature-request.yml          # 统一需求模板（背景、范围、验收条件）
  prompts/
    design.md                    # 方案起草提示词（含 docs/plans/*.md 头部版本规范与普通 Issue 引用要求）
    dev.md                       # 代码开发提示词（含单测、敏感扫描、check-pre-merge 与普通 Issue 引用要求）
    review-design.md             # 方案独立审核提示词（blocking / suggestions JSON 契约）
    review-code.md               # 代码独立审核提示词（blocking / suggestions JSON 契约）
  workflows/
    tri-agent-dev.yml            # 唯一调度入口（模型执行 Job 显式 contents:read + persist-credentials:false；可信发布 Job 写持久纳管标记并显式接力）
    ci.yml                       # 自动测试、docs/plans/*.md 专项检查与跨仓兼容测试，重读 head.sha 后写入固定 Commit Status `ci`
    tri-agent-gate.yml           # 先判持久纳管标记再校验权威审核产物，重读 head.sha 后写入固定 Commit Status `tri-agent-gate`
    deploy.yml                   # 沿用现有 ARM64 手动部署，增量补充独立 /healthz 与执行器健康核验、deployed_sha 包含性核对与安全关单
scripts/ci/
  check-tri-agent-gate.mjs       # 纯 Node.js 双审裁决脚本（持久纳管判定 + Fail-Closed 产物缺失拦截 + 权威字段核对）
  verify-deploy-issues.mjs       # 发布后校验关联 Code PR 合并提交是否包含于 deployed_sha 的纯 Node.js 脚本
  run-agent.sh                   # 三家订阅 CLI 统一无头适配脚本（仅透传允许的订阅凭据，三家 Reviewer 只读执行，退出码 0/10/11）
test/
  tri-agent-gate.test.js         # 双审门禁单元测试（含纳管 PR 产物缺失仍阻塞、身份无法确认阻塞、普通 PR 豁免等）
  verify-deploy-issues.test.js   # 部署关单包含性校验单元测试
```

## 8. 验收方案（在隔离仓库启用真实分支保护验证后再正式启用）

一次实现全部五环节后，在隔离测试仓库配置真实分支保护（必需检查 `ci`、`tri-agent-gate`）并完成以下验收（使用专用测试 Issue）：

1. **端到端主路径实演**：用 1 个真实小需求走通「创建 Issue → `draft_design` 起草与双审汇总 → 合并 Design PR → `implement_code` 开发与双审 → CI 通过 → 合并 Code PR（确认不提前关单）→ 隔离部署 + 独立 `/healthz` / 执行器健康核验 + 包含性核对 → 回写版本/提交/运行链接并关闭 Issue」；
2. **PR 合并框必需检查与四条接力路径验证（P1-2）**：分别验证 **自动开 PR**、**自动修订推送**、**同 SHA 补审**、**普通人工 PR** 四条路径，**以 PR 合并框实际识别并更新 `ci` 与 `tri-agent-gate` 两项必需检查为准**（无 Check Run / Commit Status 重名冲突，同 SHA 补审后合并框即时由红转绿）；
3. **七项边界与负例验证**：
   - **纳管 PR 审核产物缺失仍阻塞（P1-1）**：模拟纳管 PR 的审核产物未写入、过期或读取失败，确认 `tri-agent-gate` 保持阻塞且 PR 合并框无法合并（绝不误落入普通 PR 豁免）；
   - **新提交使旧批准失效**：双审通过后推送 1 个新提交，确认 `tri-agent-gate` 立即转红，需两家重审后恢复通过；
   - **四类恢复入口验证**：① PR 创建前 Builder 额度耗尽，重跑原入口复用已有分支完成开 PR；② 自动修订推送前单家审核返回退出码 `11`，确认当前 SHA 仍须两家回执、阻塞意见和剩余额度，缺回执时先补审；③ 修订已推送但复审未完成，运行 `review_pr` 补齐当前 SHA；④ 双审通过但 CI 失败，先重跑同一 SHA 的 CI，确需改代码时人工推送新 SHA 后复审；
   - **缺一即停**：双审缺一方、任一方含 `blocking` 意见、或 CI 失败时合并框禁止合并；
   - **部署失败不关 Issue**：模拟部署失败，确认关联 Issue 保持打开并记录失败结果与运行链接；
   - **外部 `/healthz` 或执行器健康未确认不关 Issue（P1-3）**：模拟 `deploy.sh` 退出 0 但外部 `/healthz`（或执行器状态）未确认，确认 Issue 保持打开并记录待核验原因；
   - **误填无关或未包含 Issue 不关单**：发布时故意填入 1 个无关或合并提交不在本次 `deployed_sha` 中的 Issue 编号，确认其保持打开并输出跳过说明；
4. **跨仓兼容与方案文档断言验证**：
   - 用 1 项涉及 `discuss/` 或锁定文件的改动，确认 `ci.yml` 实际检出锁定提交、核对 `HEAD === DISCUSSION_COMMIT` 并执行跨仓测试（缺凭据/不匹配直接失败）；
   - 用 1 个 Design PR 验证 `docs/plans/*.md` 头部版本与占位符检查生效；
5. **订阅凭据无头调用与 Job 权限验收（P2）**：确认三家仅使用各自官方订阅凭据完成真实无头调用、按量 API 回退被阻断、OpenCode Go Extra Usage 与 Antigravity 自动扣减 AI Credits 均已关闭；核对模型执行 Job 的 `permissions: contents: read`、`persist-credentials: false` 与三家 Reviewer 只读运行生效；
6. **生产同机复用验收（如适用）**：按 §3.2 核对 Runner 仅注册到私有开发仓库、使用独立 `ai-sota-runner` UID、cgroup CPU/内存/Swap 限额生效、生产路径与凭据不可访问、本机网络服务有独立鉴权；冷安装与三家短调用通过，`memory.events` 无 OOM，生产高峰仍有余量；任一项不满足则不启用生产同机 Runner；
7. **正式启用门禁**：隔离仓库全部验证通过后，在正式仓库 `main` 分支保护中启用 `ci` 与 `tri-agent-gate` 必需检查。

## 9. 修订记录

| 版本 | 日期 | 变更摘要 |
|---|---|---|
| v2.4 | 2026-11-29 | 按 PR #121 实现同步：开发默认 OpenCode Go，每个 PR 最多自动修订两次并按初始 SHA 之后的已推送修订提交计数；允许复用生产服务器部署 Runner，补充私有开发仓库、独立用户、cgroup 配额、生产路径/凭据隔离、网络边界与启用前验收约束。 |
| v2.3 | 2026-11-29 | 开发默认 OpenCode Go。设计、开发各最多自动修订两次，按已推送修订提交计数，补充超限处理指引。 |
| v2.2 | 2026-11-26 | 闭环正式启用前最后 3 项 P1 与 1 项 P2 边界：① **纳管身份与审核产物解耦（P1-1）**：由可信发布步骤写入持久纳管标记，Artifact 仅承载审核结果；已纳管或身份暂无法确认时一律 Fail-Closed 阻塞，验收补纳管 PR 产物缺失仍无法合并负例；② **固定两项必需检查发布方式与名称（P1-2）**：唯一选用 Commit Status 发布固定上下文 `ci` 与 `tri-agent-gate`（工作流 Job 避让重名），写入前重读 PR 当前 `head.sha`，验收以隔离仓库真实分支保护下 PR 合并框识别为准；③ **关单前独立生产健康核验（P1-3）**：补齐 `deploy.sh` 外部 `/healthz` 只告警缺口，关单前独立实测外部 `/healthz` 及讨论执行器健康，任一项未确认均保持 Issue 打开；④ **Job 权限写实（P2）**：模型执行 Job 显式声明 `permissions: { contents: read }` 与 `persist-credentials: false`，三家 Reviewer 只读运行。 |
| v2.1 | 2026-11-26 | 闭环 CI/门禁显式接力、回执绑定 PR 与写权限隔离、部署包含性核对后关 Issue、两类断点续做、订阅凭据验收与跨仓/方案文档显式断言。 |
| v2.0 | 2026-11-26 | 按评审意见收敛定稿：一次性交付完整五环节流水线；收敛为单一手动入口与非生产机单串行订阅 Runner；区分「阻塞意见」与「改进建议」；单次启动最多自动修订 1 次；沿用 `deploy.yml` 单一人工发布入口与双失败边界。 |
| v1.3 | 2026-11-26 | 补齐 Issue 触发规则、`.github/tri-agent.json` 默认分工与人工审批入口说明。 |
| v1.2 | 2026-11-24 | 锁定部署选址、手动合并、全量复审与默认合并 `main` 不部署等决策。 |
| v1.1 | 2026-11-24 | 锁定三家订阅套餐架构与防账单泄漏守卫。 |
| v1.0 | 2026-11-23 | 初版提案，定义五阶段 Issue/PR 自动化研发流与“1 开发 + 2 审核”交叉门禁。 |

## 10. 实施状态（2026-12-01）

本方案按 v2.4 交付。当前运行手册、Runner 安装、凭据边界与验收清单见 [三工具自动化研发工作流](tri-agent-dev-workflow.md)。落地要点：

- **持久纳管标记**写入 PR 正文隐藏 HTML 注释（仅可信发布 Job 写入），与 Actions Artifact 中的审核回执解耦；已纳管 PR 回执缺失、过期或身份暂无法确认时一律 Fail-Closed。
- **固定必需检查**为 Commit Status `ci` 与 `tri-agent-gate`；工作流 Job 名为 `run-ci`、`evaluate-gate`，写入前重读 PR 当前 `head.sha`。
- **自动修订**每个 PR 最多两次。收齐两家有效回执并有阻塞时才修订，成功推送后计数。新提交重新通过 CI 和双审。
- **部署关单**由 `deploy.yml` 的独立 `verify-issues` Job 执行：外部 `/healthz` 200、启用执行器时 `systemctl is-active ai-sota-discuss` 为 active，且关联 Code PR 的 `merge_commit_sha` 是 `deployed_sha` 的祖先，全部满足才关闭 Issue。
- **内部辅助脚本**：在方案第 7 节清单外，新增 `scripts/ci/tri-agent-lib.mjs`（标记/回执/API/ZIP 共享库）、`scripts/ci/tri-agent-control.mjs`（prepare/publish/archive 等控制逻辑）与 `scripts/ci/check-design-docs.mjs`（方案文档专项检查），用于复用、单测与保持 workflow 薄层；方案清单内 3 个脚本仍按要求交付。
- **已上线运行**：隔离仓库验收已完成并归档；正式仓库三工具研发流水线已上线运行。因正式仓库为 GitHub 私有免费仓库，未启用平台级 `main` 分支保护，合并 PR 前由维护者人工核对当前 `head_sha` 的 `ci` 与 `tri-agent-gate` 均为绿灯（阶段自动接力仍自动校验原 `head_sha` 的双绿灯）。
