# 核验席失败复盘与优化方案

> 版本 v1.44.3 · 更新日期 2026-11-26 · 更新历史见 [CHANGELOG](../CHANGELOG.md) · 返回 [README](../README.md)

- 文档日期：2026-11-16（v3，首版范围收窄）
- 适用议题：议题 15《再次审议：智能体评测与评估体系调研：从共享底座到分层建设》
- 范围：核验席（verifier / code-reviewer）在 r2、r3 第一次尝试中的失败复盘、用量统计、外部优化意见评估与落地方案
- 状态：v3 首版（V1-1/V1-2/V1-3）已实现并通过单测；真实上游隔离回放待验收

> 结论先行：r2、r3 的两次失败不是同一类问题。r2 是“核验席答了但引用不可计票”（blind），r3 是“核验席没有在席位预算内答完”（timeout）。两次都不是模型能力问题，而是**交付契约**与**时延预算**问题。三条外部意见中，行号定位方向成立并纳入首版；早停方向成立但首版推迟（C1/C2 净收益不确定）；PreToolUse 门禁按当前写法无效；`--accept-risk` 提示已经在代码中实现。
>
> 2026-11-16 专家复核确认了两个契约冲突：核验席交付必须用末行 `VERDICT` + `loc_re` 列表（首行/表格会破坏计票与异议提取）；1500s 若做逐席方案会触发 960s 客户端断连。前者纳入首版 V1-2；后者归入 D-1，**首版不实施，也不预设加时值**。
>
> 2026-11-16 最终收窄（v3）：**首版只修引用定位（V1-1）、核验席交付提示（V1-2）和超时诊断（V1-3）**。全局加时/`API_TIMEOUT_MS`、自动早停、逐席超时、自动重问、换模型、用量采集升级全部推迟到有复发证据后独立评估。首版先用议题 15 的隔离副本回放 r2-2、r3-1 两次已知失败，核对引用回原文、核验席完整交付、异议逐项进入终审。

---

## 0. 首版范围（v3，2026-11-16 收窄）

| 编号 | 改动 | 最小做法 | 验收 |
|---|---|---|---|
| **V1-1** | 引用定位 | 生成简短章节起始行索引；完整副本按实际送审文件定位；连续节选按标注的原稿起始行换算；只能定位到章节时引用索引中真实的章节标题行并标注精度；沿用现有 `path:line` 格式和核验逻辑 | r2-2 隔离回放：正文与节选各抽查一处，锚点与论述对应 |
| **V1-2** | 核验席交付提示 | 沿用末行 `VERDICT`；有异议时只输出“逐条实质异议 + 末行 VERDICT”，省略逐项通过清单；无异议时简述一项实际核验结果并附真实 `path:line`，末行 `VERDICT: APPROVE`，不要裸 APPROVE；约 1500 字仅作提示，实质异议全部保留；保留现有 residual 兜底，用混合样例核对提取条目与终审 ID | 核验席完整交付；APPROVE 为 `valid-grounded`；同一归档/原文重复解析 ID 一致 |
| **V1-3** | 超时诊断 | 复用现有请求序号与诊断记录，保留脱敏错误类别、退出码、输出用量、请求计数；`messageRequests` 只表示代理收到请求，不推断已转发/300 秒；首版沿用现有代理成功判定 | 受控超时：诊断可读，未取得的退出码/用量标为未知 |

**明确推迟（不在本次修复）**：

- 全局加时/`API_TIMEOUT_MS`：触发条件是 V1-2 精简交付后 r3-1 仍反复触发 900 秒超时；届时候选方案再评估，**不预设 1500 或配置位置**；
- 自动早停：触发条件是同类 required 席位失败复发；届时候选方案再评估，**不预设是否中断或 quorum 写法**；
- 逐席 `timeoutSeconds` schema、自动重问、换模型、`usage_collect` V2：独立评估；
- 代理 `BrokenPipe`/不完整 HTTP 200 的断连处理：仅在后续修改代理断连逻辑时适用。

**首版验证**：

1. **引用**：隔离回放 r2-2，正文与节选各抽查一处，确认锚点与论述对应；
2. **交付**：一次带实质异议的成功回放，核对逐条异议、residual 兜底与终审 ID；
3. **诊断**：一次受控超时，核对脱敏字段；未取得的退出码/用量标为未知；
4. r3-1 若仍超时，单独记为预算评估证据；复盘中的“第三次请求已发”“300 秒导致”标为**待验证**。

**当前验证状态**：本地判定行为已确认（裸 APPROVE → `valid-unverified`、带真实 `path:line` → `valid-grounded`；同一归档/原文 ID 一致，改 attempt/原文会变）；议题 15 的真实上游隔离回放仍待实施验收。

---

## 1. 事件复盘

### 1.1 r2 第一次（归档 `runs/r2-2`）

| 项 | 事实 |
|---|---|
| 阶段时间 | 2026-11-15 17:09:24 – 18:08:48（CST），59.4 分钟 |
| 失败点 | 核验席 `code-reviewer` 独立意见被判 blind（0 条可解析引用） |
| 核验席输出 | 10,450 output tokens，内容非空；开头声明“内联副本不带行号，本席以路径＋章节定位，不编造行号” |
| 插件状态 | `summary.json` 中 verifier `status=blind`；`quorum.met=true` |
| 判定 | `required_delivery_met=false`、`opinions_complete=false`、`complete=false`，入口退出 4 |
| 后续动作 | 插件在 blind 之后仍跑完 critiques 与 synthesis，阶段才被判定失败 |
| 代价 | 59.4 分钟、宿主 API 等价 $5.83、席位 43.4 万 token（核验席 9.7 万） |

关键时间点：

- 17:40:04：核验席独立意见完成，blind 已经确定。
- 17:58–18:00：核验席互评仍产生 45,328 output tokens。
- 18:08:48：阶段结束并退出 4。

因此“blind 之后继续跑”的部分约 **28.4 分钟**，不是全部 59.4 分钟。

### 1.2 r3 第一次（归档 `runs/r3-1`）

| 项 | 事实 |
|---|---|
| 阶段时间 | 2026-11-15 19:02:15 – 19:55:48（CST），53.5 分钟 |
| 失败点 | 核验席 `independent-advice` 在 900 秒席位预算处被终止 |
| 诊断 | `category=timeout`、`exit_code=null`、`stdout_bytes=0`、`stderr_bytes=0`、`output_tokens=0` |
| 代理账本 | 同一席位、同一阶段有 2 次上游请求均返回 200：19:26:52、19:32:15 |
| 时间结构 | 第一次约 294 秒，第二次约 323 秒；第三次为推断，在 19:36:58 被 900 秒预算杀掉（约 283 秒，未形成账本记录） |
| 判定 | `strong_unparsed=[verifier/critiques]`、`required_delivery_met=false`、`passable=false`，退出 4 |
| 代价 | 53.5 分钟、宿主 $4.00、席位 34.8 万 token（核验席上游用量未计入） |

关键判断：

- 上游路由是活的，且返回了 200；这不是 `MissingSessionID` 那类路由故障。
- 已记录的两次请求体哈希不同，说明不是字节级重试，而是多轮/续写；每次约 5 分钟。
- Claude Code 2.1.325 默认请求头为 `X-Stainless-Timeout: 300`；实测设置 `API_TIMEOUT_MS=600000` 后变为 600。一个**待验证假设**是“单请求约 300 秒的客户端上限与 900 秒席位预算叠加，使核验席没有足够轮次完成”；但代理账本的 `messageRequests` 只证明“代理收到请求”，不能证明第三次请求已转发或上游在 300 秒截断。
- 早停只能省掉 19:36:58 之后的 18.8 分钟；19:21–19:36 的生成与超时仍然是主要损耗。

> 待验证项：`第三次请求已发出/已转发`、`300 秒导致`。需用受控超时和上游请求记录确认；首版诊断只回答“代理是否收到第三条请求”。

### 1.3 两次失败的共同结构性问题

1. 核验席是 `ordinary_required`：一旦缺席或无效，整个阶段退出 4，前面所有席位的产出全部作废。
2. 核验席与主主持同模型、同路由（`deepseek-v4.1-flash` + `route-opencode-compat`）：时延、输出体积和路由风险同时打到两个关键席位，且不增加票源多样性。
3. 失败后只能整阶段重开：r2 重跑 44.8 分钟，r3 重跑 37.3 分钟，时间和成本翻倍。
4. 引用格式修复与超时风险是耦合的：r2 之后要求逐条给行号，核验席输出从 1.0 万涨到 4.1–4.5 万 token/阶段；输出变长后，900 秒预算和**待验证的**约 300 秒单请求节奏可能成为新瓶颈。

---

## 2. 用量统计

> 口径：CLI 上报的 `input + output + cache_read`；Codex 的 `input_tokens` 已含 cached。单位为万 token。
>
> 重要限制：重试或被中断的请求不计入；r3 第一次核验席的两次上游 200 完全没有计入，实际消耗更高。顾问席（agy）采集器没有对应 Runner 记录，全部阶段均“未采集”。

### 2.1 阶段 × 席位总表

| 阶段 | 宿主 | 主主持 | 核验席 | 质疑席 | 第二主持 | 顾问席 | 终审 | 阶段合计 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| r1 意见收集 | 2163.0 | 2.1 | 2.0 | 4.0 | 3.8 | 未采集 | - | 2174.9 |
| 执笔初稿 | 547.8 | - | - | - | - | - | - | 547.8 |
| r2 第一次 | 1882.4 | 16.8 | 9.7 | 8.5 | 8.3 | 未采集 | - | 1925.8 |
| r2 第二次 | 1673.6 | 9.9 | 9.0 | 8.4 | 8.2 | 未采集 | - | 1709.1 |
| rev2 修订 | 1460.2 | - | - | - | - | - | - | 1460.2 |
| r3 第一次 | 804.3 | 17.9 | **0** | 8.6 | 8.3 | 未采集 | - | 839.1 |
| r3 第二次 | 1223.9 | 13.9 | 11.0 | 8.4 | 8.1 | 未采集 | - | 1265.4 |
| rev3 修订 | 1245.7 | - | - | - | - | - | - | 1245.7 |
| 定稿 | 726.2 | - | - | - | - | - | - | 726.2 |
| Codex 终审 | - | - | - | - | - | - | 124.4 | 124.4 |
| **合计** | **11727.0** | **60.5** | **31.8** | **38.0** | **36.8** | - | **124.4** | **12018.5** |

- 全程约 **1.202 亿 token**，其中宿主 **1.173 亿（97.6%）**，且 95% 是 cache_read；席位合计仅 **291.5 万（2.4%）**。
- 单纯压缩席位 token 对总账影响很小；真正的成本是阶段重跑（宿主每阶段 $2.4–6.4，重跑一次就是 40–60 分钟）。

### 2.2 五个评审轮次的席位矩阵

| 席位 | r1 | r2 第一次 | r2 第二次 | r3 第一次 | r3 第二次 | 合计 |
|---|---:|---:|---:|---:|---:|---:|
| 主主持（claude） | 2.1 | 16.8 | 9.9 | 17.9 | 13.9 | 60.5 |
| 核验席（claude） | 2.0 | 9.7 | 9.0 | **0** | 11.0 | 31.8 |
| 质疑席（codex） | 4.0 | 8.5 | 8.4 | 8.6 | 8.4 | 38.0 |
| 第二主持（codex） | 3.8 | 8.3 | 8.2 | 8.3 | 8.1 | 36.8 |
| 顾问席（agy） | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | - |
| 终审（codex） | - | - | - | - | - | 124.4（仅定稿） |

### 2.3 核验席分阶段拆分（in / out / cache_read = 合计）

| 阶段 | 独立意见 | 互评 | 合计 |
|---|---|---|---:|
| r1 | 0.90 / 1.08 / 0.04 = 2.01 | - | 2.01 |
| r2 第一次 | 0.91 / 1.05 / 0.04 = 2.00 | 1.58 / 4.53 / 1.60 = 7.71 | 9.70 |
| r2 第二次 | 1.00 / 4.15 / 0.95 = 6.09 | 1.57 / 1.34 / 0.04 = 2.95 | 9.04 |
| r3 第一次 | 超时，0（上游 2 次 200 未计入） | - | 0 |
| r3 第二次 | 0.92 / 2.48 / 0.04 = 3.43 | 1.48 / 4.51 / 1.57 = 7.56 | 11.00 |

**输出占核验席 token 的 55–65%**，输入/缓存很小。这与代理账本的规律一致：

- 单阶段约 4.1–4.5 万 output 时，通常对应 **2 次上游请求**；
- 约 1.0–2.5 万 output 时，通常 **1 次请求**。

即“输出越长 → 轮次越多 → 越容易撞上 900 秒席位预算”。

### 2.4 止损收益重算

“早停”只能回收 blind/timeout 之后的部分，不能回收失败前的生成时间。

| 项目 | 阶段总代价 | 失败确认时点 | 可早停止损 | 说明 |
|---|---:|---|---:|---|
| r2 第一次 | 59.4 min / $5.83 | 17:40（第 31.0 分钟） | **约 28.4 min / 约 $2.8** | blind 前已产出 E07、引文缺失等有效意见 |
| r3 第一次 | 53.5 min / $4.00 | 19:36（第 34.7 分钟） | **约 18.8 min / 约 $1.4** | 超时前的 34.7 分钟生成无法由早停回收 |
| 合计 | 112.9 min / $9.83 | - | **约 47.2 min / 约 $4.2** | 不是“省一半以上” |

此外，r2 第一次的 critiques 进一步给出了 C1（第十节第 3–5 项）和 C2，其中 C1 是 blind 原文没有的；主持人在 r2 第二次之前正是按 C1/C2 修正了材料。早停会丢掉这些信息；若下一轮因此多跑一次（37–45 分钟），净收益可能为负。

---

## 3. 对三条外部意见的评估

### 3.1 意见一：必需席位在 responses 阶段失败即早停

**结论：机制成立，但首版不启用（D-2 推迟）。** 先保留现有 critiques/synthesis，等复发证据再评估；r2-2 的互评实际补出了 C1/C2，省 28 分钟可能换来下一轮 37–45 分钟返工。

事实核验：

- `scripts/lib/council-fixed.sh` 的 `council_run_advice_phase()` 确实只检查 primary chair（当前本地/pinned 位置 40–49 行）。
- `scripts/lib/council-result.py` 的 `absent_seats()` 把 responses 阶段 `status != responded` 记为缺失；`required_seats` 包含 verifier、skeptic 以及 `votingPolicy` 为 `strong` / `ordinary_required` 的席位。因此早停不会放过本该失败的轮次。
- 实际 `summary.json` 的 seat 记录字段是 `index/persona/seat/agent_spec/provider/.../status/id/effort`，**没有 `votingPolicy`**。早停实现必须用 `COUNCIL_ROSTER_JSON` 按 persona/id join，不能直接读 seat 记录。
- 必须排除 `non_voting` 的主持席与 `ordinary_optional` 的顾问席；否则 r1 那种“顾问席单席缺席可采纳”的规则会被误杀。

成本依据：

- critiques（全员互评）占整轮约 45%–55% 的成本与时长（20–25 分钟），chair-synthesis 仅 1 席（3–5 分钟）。`synthesis-only` 在明知本轮必败（exit 4）时仍花掉约 85% 的剩余成本，只省最后 15%，收益倒挂。
- V1-1 上线后，“有正文但缺行号”的假盲席已消除；真发生 blind 时，`responses/<seat>.md` 已在磁盘上可供宿主读取，不需要再跑一轮全员互评。

若未来 D-2 触发，候选实现需单独评估：

- required 席位的判定与 quorum 语义；
- 是否只跳过 synthesis，还是同时中断 critiques；
- 是否需要改 `council-result.py` 或 summary schema。

本文**不预设** `COUNCIL_QUORUM_MET=false`、partial summary 写法或新增 seam；这些都不是首版契约。

代价与边界：

- 早停会失去 critiques 的额外发现（r2-2 的 C1/C2）；但 V1-1 已从源头减少假盲席，真 blind 时 responses 原文仍可供宿主使用。若未来评估，可先只记录 would-trigger，比较净收益。

`council-fixed.sh` 属于 **AI-Discussion-Group** 仓库（当前固定 `041a6da219d`），不在 AI-SOTA；任何未来改动都要单独升固定版本并重新部署。

### 3.2 意见二.1：章节起始行号目录 + 任务书要求

**结论：采纳，但要修正归因与落点。**

意见称“r2-2 任务书使用了短路径 `sota/r2-body.md`”，这与实际 args 不符。r2-2 的任务已经写了：

```text
每处引用写完整相对路径加行号
（如 debates/014-sota-BgqQgyyp1TcI/sota/r2-body.md:12）
```

真正缺的是可执行的定位规则。r2-3 的历史修复用“按内联副本行序估算”；v3 改为 4.2 的三档规则，不再使用近似行号。四轮实际任务的关键词矩阵：

| 运行 | 完整相对路径 | 行号 | 行序/章节起始行 | 结果 |
|---|---|---|---|---|
| r2-2 | 是 | 是 | 否 | 核验席 blind |
| r2-3 | 是 | 是 | 是 | 通过 |
| r3-1 | 示例含完整路径（字面“完整相对路径”否） | 是 | 否 | 超时，未进入引用判定 |
| r3-2 | 是 | 是 | 是 | 通过 |

r2-3 的历史任务书补了（v3 不再采用近似行号，仅作复盘证据）：

```text
行号按内联副本行序估算即可（第 1 行为标题），任务书附各节起始行，
行号在文件行数内即可，近似有效，勿因此改用章节定位。
```

r3-2 也补了“按内联副本行序估算，勿编造”，两轮都通过。这是最干净的 A/B 对照；但 v3 不再采用“近似行号”，改为 4.2 的三档规则（完整副本/连续节选/章节级）。

建议落点：

1. **`discuss/worker.py` 的 `COUNCIL_PROMPT` 引用格式段**：写入三档规则——完整副本按实际文件、连续节选按原稿起始行换算、章节级引用真实标题行并标注精度；删除“行号近似”表述。
2. **`discuss/worker.py` 的 review 提示**：随任务下发简短章节起始行索引；索引是首版材料的一部分，但不新增 schema。
3. **核验席 `responsibility`**：生产默认值 `discuss/council-seats.default.json` 必须改；AI-Discussion-Group `.claude/council-seats.json` 仅在覆盖独立手动入口时同步。文案使用同一三档规则，不再写“按副本行序估算”。
4. **不要**给 `r{n}-body.md` 正文加行号前缀；这会破坏插件 11.15.3 的逐字引文核验。

这部分是**预防**，优先级应高于早停。

### 3.3 意见二.2：PreToolUse 门禁

**结论：不采纳。按当前写法对 r2-2 无效，且会误拒。**

事实核验：

- `council_context_problem()` 实际在 **`discuss/worker.py:850–886`**，不是 1844–1880；线上 `/opt/ai-sota-discuss/worker.py` 也是 850。该行号引用是陈旧的。
- 该函数只解析 Bash 命令字符串和 `--context-file` 的字节数，**不读 brief 内容**。

为什么挡不住 r2-2：

- r2-2 的命令里已经有 `debates/014-sota-BgqQgyyp1TcI/sota/r2-body.md`（完整路径前缀）和“每处引用写完整相对路径加行号”（`:行号` 要求）。
- 所以“完整路径前缀 + :行号”两项检查都会放行，本次失败照常发生。

还会误拒：

- r3-1 的任务只写了“完整路径加行号”，没有字面“完整相对路径”；按该门禁会被误拒，尽管它的示例路径是完整的。
- 如果把检查改到 brief 内容，固定关键词（“行序”）又会误伤合法但措辞不同的任务。

建议：不要做输入侧硬门禁。真正有效的门禁在**席位输出之后**：required 席位 responses 的引用解析数为 0 就早停或重问；插件已经用 `status=blind` 表达了这一点，直接用它即可。输入侧只保留提示词 + 席位责任兜底。

### 3.4 意见三：按 preflight 动态注入 `--accept-risk`

**结论：已经实现，不需要改。**

- 线上和仓库的 `discuss/worker.py:3807` 已经有：“额度预检在派发之前退出 1 时，仍可加 --accept-risk 重新运行。”
- r2-1 是**预检退出 1**，成本是秒级，不是 59.4 分钟；59.4 分钟是 r2-2。把 r2-1 和 r2-2 混在一起会高估这部分收益。
- 动态注入（按 `self.preflight["code"] == 1`）收益接近零；当前措辞已经是条件句，可以不动。

### 3.5 评审过程问题

意见中的两处行号与当前部署不一致：

- `council-fixed.sh`：意见 39–47，实际 40–49。
- `council_context_problem()`：意见 1844–1880，实际 850–886。

按审查规范，涉及外部插件与行号引用的评审应先核对当前固定版本与部署文件；否则容易把旧分支的判断带到当前实现上。

### 3.6 专家复核意见（2026-11-16）的确认结果

| 专家意见 | 复核结论 | 代码依据 / 修正 |
|---|---|---|
| **Blocker 1**：逐席 1500s 只改 AI-SOTA 会触发 960s 客户端断连 | **成立（逐席方案下）；首版不实施** | `council-fixed.sh` 当前用 `council_seat_timeout "$spec"` 取到 900，并在 dispatch JSON 发送 900；`council-env.sh` 客户端等待 `timeout + 60 = 960`；worker 又以 settings 的 900 为上限。只改 worker 不会生效。**v3 首版不改预算**；若未来 D-1 触发，候选方案再评估，不预设 1500 或配置位置。`$2` 签名已核验，但本方案不需要它。 |
| **Blocker 2**：V1-2 的“首行或末行 VERDICT”和 Markdown 表格与解析器冲突 | **成立** | `council-result.py` 的 `read_verdict()` 要求最后一个非空行严格为 `VERDICT: <枚举>`；`heading_re`/`loc_re` 不匹配以 `|` 开头的表格行，表格会退化为 full-text 兜底。V1-2 已按此修正。 |
| **Major 1**：第三次请求未入账、BrokenPipe 误报 502、CLI JSON 缓冲导致 stdout 为空 | **部分成立；首版只做诊断** | `dispatch()` 确实丢弃了 `exc.stdout/stderr`；`--output-format json` 在 SIGKILL 时可能为空；下游断连会被 `except Exception` 覆写为 502。**但** `record_ledger()` 不是 `finally`，而是请求处理末尾无条件调用；`run_agent` 在 `force_kill` 后已最多等 5s，额外 0.2s 不可靠。V1-3 只复用现有请求序号/诊断并补 `request_count`/`message_requests`；`message_requests` 只证明代理收到请求，不推断已转发/300 秒。BrokenPipe/200 与 inflight 状态机推迟到后续代理断连处理。 |
| **Major 2**：早停与 `--collect`、quorum、互评阶段 seam 的交互 | **部分成立；D-2 推迟** | seam 列表只包了 advice；但 v3 首版不启用早停，所以不需要新 seam。若未来 D-2 触发，候选实现需评估 quorum 语义与判定器影响，**不预设** `COUNCIL_QUORUM_MET=false` 或是否中断。 |
| **Minor**：顾问席未采集的代码根因 | **成立；独立评估** | `usage_collect.py` 仍是 `VERSION = 1`，`main()`（参考 237–255 行）只采集 claude/codex；`worker.py` 已有 `ver == 2` 的校验分支，但采集器没有升级。（后续进展：v1.44.2 已将 `usage_collect.py` 升级至 `VERSION=2` 并补齐 agy 采集，`opencode` 仍独立评估） |
| 1500s + `API_TIMEOUT_MS` 的取值建议 | **推迟（D-1）** | 只保留触发条件：V1-2 精简交付后 r3-1 仍反复 900s 超时。届时候选方案再评估，不预设 1500。 |
| advice 失败直接停 critiques + synthesis | **推迟（D-2）** | 只保留触发条件：同类 required 席位失败复发。r2-2 critiques 实际补出 C1/C2，净收益不确定；不预设 quorum 写法或是否中断。 |
| P2-2 盲席定向重问 | **不纳入本次，独立评估** | V1-1 已从源头减少假盲席；打破 `(seat, phase)` 唯一派发不变量，收益低。 |
| 路由继续用 kimi-k2.5 / 切 deepseek-v4-pro | **不采纳（前提不成立）** | 2026-11-16 当前激活配置是 verifier=`claude` + `deepseek-v4.1-flash` + `route-opencode-compat`，skeptic=`codex` + `gpt-6.1-sol`；没有 kimi-k2.5，也没有 deepseek-v4-pro 的质疑席。首版不引入模型变量。 |
| Topic 15 在 P0 后重跑 review | **改为隔离副本回放** | 回放 r2-2、r3-1，不写正式归档；正文与节选各抽查一处引用，另用一次带实质异议的成功回放核对终审 ID。 |

**行号更正**：专家意见中的 `council-fixed.sh:195-201`、`council-env.sh:183-187`、`council-result.py:48-64/163-196`、`council-plugin.py:200` 与当前固定版本不完全一致；本方案统一使用实际符号位置（参考行号）：`council-fixed.sh` 40/226/230、`council-env.sh` 186/192、`council-result.py` 57–72/129–205/372–408、`council-plugin.py` 253–256。

**r2 行为更正**：现有证据只显示核验席拒绝编造行号、退回章节定位；没有证据显示它实际发起了工具调用。`--tools ''` 确实禁用了工具，但不能把“尝试调工具被拒”当作已证实事实；根因仍是引用契约，而不是工具权限。

**工具与 mount**：当前席位 shim 以 `cwd="/"` 启动，参数含 `--safe-mode --print --tools ''`，没有 `--add-dir`；“PreToolUse 拦截主仓读取”不是本方案的需求，也不影响本方案的结论。

**跨仓更正（v3）**：首版**不改** `.claude/settings.json` 的加时值，也不注入 `API_TIMEOUT_MS`；只有 D-1 在隔离回放出现复发证据后才评估候选方案，**不预设 1500 或配置位置**。`council_seat_timeout` 的 `$2` 已核验可用，但本方案不需要它。

---

## 4. 优化方案

### 4.1 总览（v3 首版）

| 编号 | 方案 | 目标 | 状态 |
|---|---|---|---|
| **V1-1** | 引用定位：章节起始行索引 + `path:line` | r2-2 引用能回到原文 | **首版** |
| **V1-2** | 核验席交付提示 | 完整交付、实质异议可解析 | **首版** |
| **V1-3** | 超时诊断 | 失败可读、代理判定不变 | **首版** |
| D-1 | 全局加时 / `API_TIMEOUT_MS`（候选，未定值） | 延长预算 | 推迟到复发证据 |
| D-2 | 自动早停（候选，未定实现） | 减少失败轮成本 | 推迟（C1/C2 净收益不确定） |
| D-3 | 逐席 `timeoutSeconds` schema | 单席差异化 | 独立评估 |
| D-4 | 自动重问（P2-2） | 单席恢复 | 独立评估 |
| D-5 | 换模型/路由 | 异构与可用性 | 独立评估 |
| D-6 | `usage_collect` VERSION=2 | 补齐 agy/opencode | 部分完成（v1.44.2 已补齐 agy；opencode 仍独立评估） |
| - | 输入侧 PreToolUse 门禁 | - | 不做 |
| - | `--accept-risk` 动态注入 | - | 已实现 |

### 4.2 V1-1 引用定位

目标：核验席在“内联副本不带行号”时仍能给出可回到原文的 `path:line`，不再因无法给行号而退回章节定位。

改动点（首版，仅提示词/任务材料，不改 schema）：

1. **任务材料**：从实际送审稿生成一份**简短的章节起始行索引**，随任务下发。定位规则统一为：
   - **完整副本**：按实际送审文件的行号定位；
   - **连续节选**：按标注的原稿起始行换算到原稿行号，并引用原稿路径；
   - **只能定位到章节**：引用索引中**真实的章节标题行**，并明确标注“章节级精度”，不得编造精确行号。
2. **`discuss/worker.py` 的 `COUNCIL_PROMPT` 引用格式段**：写入上述三档规则，删除“行号在文件行数内即可近似”的表述；核心是“完整副本按实际文件、连续节选按原稿起始行换算、章节级引用真实标题行并标注精度，不得退回模糊定位”。
3. **核验席 `responsibility`**：生产默认值在 `discuss/council-seats.default.json`（`configured_seats()` 从这里读取并写入冻结快照 `COUNCIL_INPUT_SEATS_CONFIG`），必须修改；AI-Discussion-Group `.claude/council-seats.json` 仅在需要覆盖独立手动入口时同步，不强制。文案使用同一三档规则，不再写“按副本行序估算”。
4. **不修改正文、不添加行号前缀**；沿用现有 `path:line` 格式和 `council-result.py` 的引用/引文核验，不新增字段。

验收：

- 用议题 15 的隔离副本回放 r2-2：**正文与连续节选各抽查一处**，确认 `path:line` 锚点与论述对应；若只能到章节，引用索引中的真实章节标题行并标注精度，不要求精确到段。
- 用 r3-2 的任务做正例回归：完整副本、节选、章节级三种情况都不出现“编造行号”。
- 不改变 `live` 计票、`required_delivery_met` 或终审对账逻辑；沿用现有解析器。

### 4.3 D-1 时延预算（推迟，首版不实施）

> 状态：**推迟**。首版不修改 `OCTOPUS_COUNCIL_TIMEOUT_CLAUDE`，也不注入 `API_TIMEOUT_MS`；先看 V1-2 精简交付后 r3-1 是否仍反复触发 900 秒超时。只有出现复发证据，才按本节调整预算。

目标：核验席在长输出场景下有机会完成，而不是在 900 秒处被杀。

**触发条件**：V1-2 精简交付后，r3-1 仍反复出现 900 秒超时。

届时候选方案（仅评估，不构成契约）：

- 调整 claude 席位超时或 `API_TIMEOUT_MS`；
- 评估对主主持、综合稿和整轮 `OCTOPUS_COUNCIL_DEADLINE_SECS` 的影响；
- 用隔离回放对比 timeout 次数、整轮时长与成本。

本文**不预设** 1500、不预设配置位置，也不做逐席 `timeoutSeconds` schema。

### 4.4 V1-3 超时诊断（首版）

目标：让 r3-1 这类超时在诊断里可读，同时**不改变现有代理成功判定**。

改动点（首版，最小）：

1. 复用现有 `council_cli_diagnostic()` 字段：脱敏错误类别、退出码、输出用量（`output_tokens/thinking_tokens/input_tokens`）、`stdout_bytes/stderr_bytes`。
2. 在 `dispatch()` 的 `TimeoutExpired` 分支，于 `proxy.tokens.pop(token)` 之前读取现有 token 的 `evidence` 与 `messageRequests`，补充：
   - `request_count = len(evidence)`（已完成计入证据的请求数）；
   - `message_requests = call["messageRequests"]`（**代理收到的请求总数**，含 pending；不证明已转发）；
   - `last_request_sequence`（现有 `requestSequence`）；
   - `pending_messages`（现有 `pendingMessages`，只读）。
3. 保留 `exc.stdout/stderr`（如果可读）；不依赖它作为唯一证据。未取得的退出码/输出用量在诊断中明确标为 `unknown`，不要填 0 冒充已知。
4. **不改** `validate_council_evidence()`、不改代理的 200/502 判定、不改 `BrokenPipe` 处理、不引入逐 chunk/逐 inflight 状态机。上一轮关于“不完整 HTTP 200”的意见，留到后续修改代理断连处理时再评估。

验收：

- 用一次**受控超时**验证脱敏诊断：包含 `category=timeout`、`request_count`/`message_requests`/`last_request_sequence`/`pending_messages`；退出码/用量未取得时标为 `unknown`。
- `message_requests` 只回答“代理是否收到该请求”，不推断“已转发”或“300 秒导致”；后者需上游请求记录。
- 代理成功判定与现有逻辑一致；不出现新的 502/200 行为变化。
- 失败记录不包含提示词、正文或密钥。

### 4.5 D-2 自动早停（推迟，首版不实施）

> 状态：**推迟**。r2-2 的互评实际补出了 C1/C2，早停虽能省约 28 分钟，但如果因此导致下一轮返工（37–45 分钟），净收益可能为负。首版不加入早停；等出现同类失败复发证据后，再用隔离回放对比“早停”和“保留 critiques”的净收益。

目标：required 席位在 responses 阶段已经无效时，不再跑 critiques 与 synthesis。

触发条件：

- 席位 `seat in ("verifier", "skeptic")`，或 `votingPolicy in ("strong", "ordinary_required")`；
- `status != "responded"`，或 responses 产物为空；
- 不包含 `non_voting` 主持席与 `ordinary_optional` 顾问席。

若未来 D-2 触发，需单独评估：

- 是否中断 critiques、synthesis，还是只跳过其中一段；
- quorum 与 `council-result.py` 的判定语义；
- 是否值得用 20–25 分钟互评成本换取失败轮止损；
- 与“保留 critiques、下一轮修正”的净收益对比。

本文**不预设** `COUNCIL_QUORUM_MET=false`、partial summary 写法或新增 seam；这些都不是首版契约，也不应被后续实现直接当作已确认方案。

事实与代价：

- 早停会失去 critiques 的额外发现（r2-2 的 C1/C2）；但 V1-1 已从源头减少假盲席，真 blind 时 `responses/<seat>.md` 仍可供宿主读取。
- 若未来评估，可先只记录 would-trigger，不改变 summary/quorum，再比较净收益；该评估方法也不是首版契约。

验收（仅当 D-2 被正式批准后）：

- 需重新定义并通过 verifier blind、advisor blind、全部 responded 等用例；首版不实施、不测试这些行为。

### 4.6 V1-2 核验席交付提示（首版）

目标：让核验席完整交付，同时不改变现有判定器与计票逻辑。

交付格式（首版，仅提示词）：

- `VERDICT` 仍必须是**全文最后一个非空行**，单独成行。`read_verdict()` 只认最后一行；首行 VERDICT 会触发 `strong_unparsed`。
- **只有实质异议**使用可解析的定位列表，例如：
  ```text
  - `debates/014-sota-BgqQgyyp1TcI/sota/r3-body.md:120-128` 【问题/阻塞项】严重级别：高 | 原文摘录："..." | 最小修改：...
  ```
  该格式命中现有 `loc_re`，能填充 `targetLocation`/`lineAnchor`；不需要改 `council-result.py`。
- **有异议时**：只输出“逐条实质异议 + 末行 `VERDICT`”，**省略“已核验通过”清单/小节**。锁定判定器实测：在“已核验通过”里用带路径的列表会产生一条普通异议；改成自由段落仍会额外生成 `residual` 兜底项。逐条异议须用无序列表 `- ` 开头；锁定 `loc_re` 不接受 `1.`/`1)` 编号，编号行会被并入上一条或退化为 full-text，只含“异议/问题/阻塞项”的小节标题也会单独生成一条异议。首版不写该通过小节，避免把通过说明变成终审异议。
- 无异议/APPROVE 时：**不要只写裸 `VERDICT: APPROVE`**。应简述一项实际核验结果并附真实 `path:line`，末行写 `VERDICT: APPROVE`；这与现有任务“实质意见 + 送审文件定位”的要求一致。固定版本 11.23.0 的判定中，裸 APPROVE 会给 `valid-unverified`；带有效 `path:line` 才是 `valid-grounded`。该赞成依据不会派生成普通异议（判定器只对 `OBJECTIONS` 派生），不会增加终审对账项。
- 不要用 Markdown 表格承载实质异议，表格行不匹配 `heading_re`/`loc_re`，会退化为 full-text 兜底。
- 约 1500 字仅作提示；**实质异议全部保留**，不因字数提示删减。
- 枚举对齐：核验席提示**直接使用 `APPROVE / REVISE / BLOCK` 三值**，与 `council-fixed.sh` 现有提示一致；`read_verdict()` 虽支持 `REJECT`，但首版不提供该枚举，因此**不需要修改 `council-fixed.sh`**。

验收：

- 用一次**带实质异议的成功回放**：核对逐条异议、`residual` 兜底与终审 ID；有异议输出中不出现“已核验通过”小节。
- 用一份 **APPROVE 样例**：裸 APPROVE 应被判 `valid-unverified`（负例）；附真实 `path:line` 的核验结果应为 `valid-grounded`（正例）。
- 用一份“异议 + 通过说明”混合样例，确认实际提取条目与终审 ID；**ID 稳定性口径**：同一归档、同一原文重复解析应得到相同 ID；改变尝试编号或原文字节会生成新 ID，属预期。
- 不修改 `required_delivery_met` 或终审对账逻辑；实质异议不被 1500 字提示截断。

### 4.7 独立评估项（不纳入本次修复）

- 逐席 `timeoutSeconds` schema：全局加时本身已推迟；逐席配置留到预算真的需要差异化时再评估。
- 自动重问（P2-2）：V1-1 已从源头消除假盲席；真 blind 的 responses 原文可供宿主读取。打破 `(seat, phase)` 唯一派发不变量，收益低，独立评估。
- 换模型/路由：当前配置是 verifier=`deepseek-v4.1-flash`、skeptic=`gpt-6.1-sol`；换来源/模型需单独评估质量、成本与票源多样性。
- `usage_collect.py` 升级 `VERSION=2`：补齐 agy/opencode 用量，是独立报表问题，不影响本次引用/交付/诊断修复。（后续进展：v1.44.2 已升级 `VERSION=2` 并补齐 `agy` 采集与归属，`opencode` 留待后续独立评估）

### 4.8 明确不做 / 首版推迟

- **全局加时 / `API_TIMEOUT_MS`（候选）**：首版不实施；先用隔离回放看精简交付后是否仍反复 900s 超时，再评估具体值/配置位置。
- **自动早停（候选）**：首版不实施；r2-2 的 critiques 实际补出了 C1/C2，净收益不确定，等复发证据。
- **代理 `BrokenPipe`/不完整 HTTP 200 的断连处理**：首版沿用现有代理成功判定；仅在后续修改代理断连逻辑时评估。
- 输入侧 PreToolUse 硬门禁：对 r2-2 无效且会误拒。
- 核验席失败自动切 Codex：与质疑席同源，降低 approving origins，破坏核验独立性。
- 放宽 `ordinary_required` 或 `required_delivery_met`：正是该门槛阻止了不完整结论流出。
- 给正文加行号前缀：会破坏逐字引文核验。
- 在首版切换核验席模型/路由：先隔离契约变量，不同时改模型。
- 使用 Markdown 表格承载实质异议或首行 VERDICT：分别会触发 full-text 兜底与 `strong_unparsed`。

---

## 5. 实施与验证

### 5.1 顺序与仓库（v3 首版）

| 顺序 | 动作 | 仓库 | 依赖 |
|---|---|---|---|
| 1 | V1-1 引用定位（章节索引 + 三档定位规则） | AI-SOTA `discuss/council-seats.default.json`（group 仅覆盖独立入口时同步） | 生产默认值必须改 |
| 2 | V1-2 核验席交付提示（末行 VERDICT + 实质异议列表） | AI-SOTA | V1-1 |
| 3 | V1-3 超时诊断（复用请求序号/诊断，补请求计数） | AI-SOTA | 无 |
| 4 | 议题 15 隔离副本回放 r2-2、r3-1 | 沙箱/隔离目录 | V1-1/2/3 |
| 5 | 根据回放证据决定 D-1（全局加时/API_TIMEOUT_MS）与 D-2（早停） | 待定 | 仅在复发时 |
| 6 | 独立评估项（逐席超时、自动重问、换模型、usage V2） | 待定 | 不纳入本次 |

**实现状态（2026-11-16）**：V1-1/V1-2 已落入 `discuss/worker.py`（`COUNCIL_PROMPT` 与复审提示）和 `discuss/council-seats.default.json`（核验席职责）；V1-3 已落入 `CouncilDispatch.dispatch()` 与 `cli_failure()`，只读现有代理账本。同步更新 `docs/discussion-worker.md` 与单测；未改 schema、插件、代理 200/502 判定或全局超时。第 4 步的真实上游隔离回放仍需在具备讨论组与模型路由的环境执行。

### 5.1.1 版本对齐（2026-11-16 核验）

| 项目 | 本地 | 线上/固定 | 结论 |
|---|---|---|---|
| AI-SOTA worker | 基线 `main` `d6f76c2`（`VERSION=1.8.1`）；首版改动后为 `VERSION=1.9.0` | 线上 `/opt/ai-sota-discuss/worker.py` 仍为 1.8.1 | 合并后按部署流程升级；首版未改 `usage_collect.py`、路由或全局超时 |
| AI-Discussion-Group 目标文件 | 本地 `1ff798e`（分支 `fix/opencode-go-usage-schema`） | pinned/deployed `62d80416`；`council-fixed.sh`、`council-env.sh`、`council-plugin.py`、`council-result.py` 四个文件哈希与本地**完全一致** | 目标文件已对齐；首版生产只改 AI-SOTA `discuss/council-seats.default.json` 的核验席 responsibility；**只有明确覆盖独立手动入口时**才同步 `.claude/council-seats.json` 并升 lock；`council-fixed.sh` 早停/`settings.json` 加时均推迟 |
| `.claude/settings.json` | 本地 `1ff798e`：`OCTOPUS_COUNCIL_TIMEOUT_CLAUDE=900` | pinned/deployed `62d80416`/线上：同样 900，哈希一致 | **首版不改**；只有 D-1 触发后才评估具体加时值与配置位置，并升 lock |
| 上游插件 | 本地 `~/.claude-octopus/pinned` 有 11.14.0/11.15.3 | 服务端 11.23.0 | `council_seat_timeout` 三版均使用 `explicit="${2:-}"`，`$2` 可用；本地没有 11.23.0 也能验证该调用 |
| 行号 | 本地 `1ff798e` | pinned/deployed `62d80416` | 目标函数位置相同：`council_run_advice_phase` 40、timeout 调用 226、dispatch JSON 230；`council-env` 186/192；`council-plugin` 253；`council-result` `read_verdict` 57、`extract_objections_from_text` 129、`check_opinions` 372；`usage_collect` `VERSION` 26、`main` 237 |

说明：

- 你给出的 `council-fixed.sh 117–120 / 194–201`、`council-env.sh 183–187`、`council-plugin.py 200`、`council-result.py 48–64 / 125–255 / 319–357`、`usage_collect.py 25 / 215–232` 与当前本地 `1ff798e`、pinned `62d80416`、线上部署文件**均不一致**，可能来自另一个分支、另一个工作区或未提交状态。建议先用 `git rev-parse --short HEAD` 和 `sha256sum` 确认；补丁统一按函数/符号定位，不按行号。
- AI-Discussion-Group 仓库 HEAD `1ff798e` 与 pinned `62d80416` 整体不同，但本次要改的四个目标文件逐字节一致；不要直接部署整个 `1ff798e`，应在部署基线（`62d80416`）或团队指定的新基线上提交补丁，再把 `discussion-group.lock` 升到新提交。
- （2026-11-16 核验基线）AI-SOTA 的 `usage_collect.py` 本地与线上一致；当时 `VERSION=1`、`main()` 只采集 claude/codex，是 D-6 的独立问题，不影响首版。（后续 v1.44.2 已升级至 `VERSION=2` 补齐 `agy` 采集）

### 5.2 验收标准

**引用定位（V1-1）**

- r2-2 隔离回放：正文与连续节选**各抽查一处**，`path:line` 锚点与论述对应；只能到章节时引用真实标题行并标注精度。
- r3-2 正例回归：完整副本、节选、章节级三种情况都不出现“编造行号”。
- 不改变计票、`required_delivery_met` 或终审对账逻辑；沿用现有解析器。

**核验席交付（V1-2）**

- 最后一行 `VERDICT` 可被 `read_verdict()` 解析；首行 VERDICT 仍是负例。
- 有异议时只输出逐条实质异议 + 末行 VERDICT，**不写“已核验通过”小节**；避免额外普通异议/residual 兜底。
- 无异议时简述一项实际核验结果并附真实 `path:line`，末行 `VERDICT: APPROVE`；裸 APPROVE 应被判 `valid-unverified`（负例），带有效 `path:line` 才是 `valid-grounded`（正例），且不派生普通异议。
- 用“异议 + 通过说明”混合样例核对实际提取条目与终审 ID；不要求零 residual，不修改解析器。
- **ID 稳定性**：同一归档、同一原文重复解析应得到相同 ID；改变尝试编号或原文字节会生成新 ID，属预期；回放验收以本次提取 ID 与终审清单一致为准。
- 枚举只用 `APPROVE / REVISE / BLOCK`；实质异议不被 1500 字提示截断。

**超时诊断（V1-3）**

- 用一次**受控超时**验证：诊断包含 `category=timeout`、`request_count`/`message_requests`/`last_request_sequence`/`pending_messages`；未取得的退出码/用量标为 `unknown`。
- `message_requests` 只表示代理收到请求，不推断已转发或 300 秒导致；后者需上游记录。
- 代理成功判定与现有逻辑一致；不改变 200/502 行为。
- 失败记录不包含提示词、正文或密钥。

**隔离回放**

- 用议题 15 的隔离副本回放 r2-2、r3-1，不写正式归档、不改生产议题。
- 另用一次**带实质异议的成功回放**核对完整交付、residual 兜底与终审 ID。
- r3-1 若仍 900s 超时，记录为 D-1 的证据，不算 V1 失败；复盘中的“第三次请求已发”“300 秒导致”标为待验证。

**整体**

- 目标是减少整轮重跑；不承诺“零 timeout”、不启用早停。
- 是否调整加时/`API_TIMEOUT_MS` 或早停，由隔离回放的复发证据决定。

### 5.3 测试计划

1. AI-SOTA 单测：
   - `discuss/council-seats.default.json` 的核验席 responsibility 包含“完整副本按实际文件 / 连续节选按原稿起始行 / 章节级引用真实标题行并标注精度”；
   - `COUNCIL_PROMPT` 包含同一三档规则，不含“行号近似”表述；
   - review 提示要求核验席：有异议时只输出“逐条实质异议 + 末行 VERDICT”，不写“已核验通过”小节；1500 字仅作提示；
   - 锁定 `council-result.py` 能逐条提取提示词示例中的无序列表 `- ` 异议，不触发兜底；
   - `dispatch()` 的超时诊断能读取 `request_count`/`message_requests`/`last_request_sequence`/`pending_messages`，未取得字段标 `unknown`；
   - 不修改 `validate_council_evidence()`、代理 200/502 判定或 `BrokenPipe` 行为。
2. 讨论组仓库单测（仅当同步独立手动入口时）：
   - `.claude/council-seats.json` 的核验席 responsibility 与 AI-SOTA 默认值一致；
   - `read_verdict` 只认最后一行；首行 VERDICT 仍为负例；提示只用 APPROVE/REVISE/BLOCK 三值；
   - APPROVE 样例：裸 APPROVE 为 `valid-unverified`；附真实 `path:line` 为 `valid-grounded`；不派生普通异议；
   - `loc_re` 列表格式能产出 `targetLocation/lineAnchor`；“异议 + 通过说明”混合样例的提取条目/终审 ID 稳定；
   - ID 稳定性：同一归档、同一原文重复解析 ID 相同；改变 attempt/原文字节生成新 ID 属预期，回放以本次 ID 与终审清单一致为准；
   - Markdown 表格负例退化为 full-text；允许 residual 兜底，不要求零兜底；
   - 不新增早停 seam/`earlyStopReason` 测试（D-2 推迟）。
3. 隔离副本回放：
   - 复制议题 15 的讨论目录/材料到隔离目录，回放 r2-2 与 r3-1；不写正式归档、不改生产议题；
   - 正文与连续节选各抽查一处引用；另用一次带实质异议的成功回放核对 `ordinary_objections` 与终审 ID；
   - 用 APPROVE 样例核对 `valid-grounded`（裸 APPROVE 为负例）；
   - 用一次受控超时验证 V1-3 诊断；未取得的退出码/用量标 `unknown`；
   - r3-1 若仍 900s 超时，记录为 D-1 证据，不作为 V1 失败。

### 5.4 监控指标

- 核验席 `status` 分布（responded/blind/no-response/timeout）；
- 核验席每阶段 output tokens、请求次数、p95 时延；
- 实际 `timeoutSeconds`（首版仍应为 900）与 `category=timeout` 次数；
- 超时诊断中的 `request_count`/`message_requests`/`last_request_sequence`/`pending_messages`；
- 引用解析率，以及完整副本/连续节选/章节级三种抽检的锚点准确率；
- 实质异议提取数、full-text 兜底数、进入终审对账数；
- APPROVE 交付中 `valid-grounded` 与 `valid-unverified` 的比例（裸 APPROVE 应下降）；
- 同一归档/同一原文重复解析的 ID 一致性；
- 有异议输出中是否出现“已核验通过”小节或额外 residual 项；
- 超时诊断中未知退出码/用量的标记情况；
- 阶段重跑次数与原因；
- 宿主每阶段 API 等价成本。

### 5.5 回滚

- V1-1/V1-2 是提示词/任务材料变更，可直接回滚；
- V1-3 是诊断字段补充，不改变代理行为，可直接回滚；
- 首版不涉及 `.claude/settings.json`、`council-fixed.sh` 早停或代理 200/502 行为；
- D-1/D-2 若后续启用，分别按各自改动面单独回滚；
- 所有变更保留旧版本与隔离回放对照数据，不以单轮结果判定长期效果。

---

## 6. 预期收益（v3 首版）

| 项目 | 当前 | 首版目标 | 依据 |
|---|---:|---:|---|
| 核验席 blind | 1 次/2 轮（本议题） | 0 | V1-1：章节索引 + 三档定位规则 |
| 核验席 timeout | 1 次/2 轮（本议题） | **不承诺 0** | D-1 推迟；先用隔离回放看精简交付是否足够 |
| 核验席交付 | blind/不完整 | 完整、实质异议可解析 | V1-2：末行 VERDICT + `loc_re` 列表 |
| 失败后整阶段重跑 | 2 次（r2、r3） | 先测回放，不预设比例 | V1-1 消除 r2 类；r3 类可能仍复发 |
| 复审阶段总时长 | 263 分钟 | 不预设降幅 | 不启用早停；加时未上线 |

需要强调：首版只解决“引用定位 / 核验席交付 / 超时诊断”，**不承诺 r3 类 900 秒超时清零**。r2 的 59.4 分钟里，31 分钟是有效生成，真正可止损的是 28.4 分钟，且会丢掉 C1/C2；因此早停和加时都必须等隔离回放的复发证据，不能先用“预计省 20–30%”作为上线理由。

---

## 7. 待决策与建议结论（v3）

| 序号 | 问题 | 建议结论 | 依据 |
|---|---|---|---|
| 1 | 核验席超时上限：1500s 还是 1200s？ | **首版不改；先回放 r3-1** | 精简交付后若仍反复 900s 超时，再评估候选方案；不预设 1500 或配置位置。 |
| 2 | 早停：advice 失败直接停，还是只跳 synthesis？ | **首版不启用** | r2-2 critiques 实际补出 C1/C2；省 28 分钟可能换来下一轮 37–45 分钟返工，净收益不确定；不预设 quorum 写法。 |
| 3 | 核验席路由：继续 kimi-k2.5，还是切 deepseek-v4-pro？ | **保持当前 `deepseek-v4.1-flash` + `route-opencode-compat`** | 当前激活配置没有 kimi/deepseek-v4-pro 的质疑席；首版不引入模型变量。 |
| 4 | 核验席交付提示是否与引用修复同批？ | **同批** | 末行 VERDICT + 实质异议 `loc_re` 列表不改解析器；有异议时省略“已核验通过”；无异议 APPROVE 也须附一项真实 `path:line`，避免 `valid-unverified`。 |
| 5 | Topic 15 重跑还是人工抽检？ | **隔离副本回放 r2-2、r3-1** | 不写正式归档；正文与节选各抽查一处引用，另用带实质异议的成功回放核对终审 ID。 |
| 6 | 是否允许同阶段内对核验席自动重试 1 次？ | **不纳入本次，独立评估** | 打破 `(seat, phase)` 唯一派发不变量；V1-1 已从源头减少假盲席。 |
| 7 | 逐席超时、换模型、usage V2？ | **不纳入本次，独立评估** | 与引用/交付/诊断修复解耦；避免扩大首版改动面。 |

---

## 附录 A：证据与代码位置

> 行号仅作为 2026-11-16 的核对参考：本地 `1ff798e` 与 pinned/deployed `62d80416` 的四个目标文件逐字节一致；其他检出/分支可能不同。编码与打补丁时请按函数/符号定位，不要硬编码行号。

| 证据 | 位置 |
|---|---|
| 议题事件日志 | 站点库 `topic_events`，topic 15（r1–final） |
| 当前激活配置 | `discussion_execution_settings_v2` 的 active：verifier=`claude/deepseek-v4.1-flash/route-opencode-compat`，skeptic=`codex/gpt-6.1-sol` |
| 阶段用量 | `debates/014-sota-BgqQgyyp1TcI/sota/usage/*/seats.json` |
| 代理请求账本 | worker 状态目录 `proxy-ledger.json` |
| r2-2 任务参数 | `runs/r2-2/plan/args.json` |
| r2-3 任务参数 | `runs/r2-3/plan/args.json` |
| r3-1 任务参数 | `runs/r3-1/plan/args.json` |
| r3-2 任务参数 | `runs/r3-2/plan/args.json` |
| r2-2 核验席盲席原文 | `runs/r2-2/result/*/responses/03-code-reviewer.md` |
| r2-2 核验席互评原文 | `runs/r2-2/result/*/critiques/03-code-reviewer.md` |
| r3-1 超时诊断 | worker 状态目录 `council-cli/r3-1-*/<call_id>.json` |
| 席位固定清单 | `runs/*/config/council-seats.json` |
| 插件扩展 | AI-Discussion-Group `scripts/lib/council-fixed.sh`：`council_run_advice_phase()`、`council_verdict_prompt_Rule`、`council_dispatch_member` 内的 `council_seat_timeout` 调用与 dispatch JSON（参考行号 40/123–126/226/230） |
| 插件 HTTP 客户端 | AI-Discussion-Group `scripts/lib/council-env.sh`：`council_control_request` 的 `timeout + 60`（参考 186/192） |
| 插件 seam | AI-Discussion-Group `scripts/lib/council-plugin.py`：`prepare()` 的 `for function in (...)`（参考 253–256） |
| 结果判定 | AI-Discussion-Group `scripts/lib/council-result.py`：`VERDICTS`、`read_verdict()`、`extract_objections_from_text()`、`loc_re`、`compute_objection_machine_id()`、`check_opinions()`（参考 26/57–72/129–205/175/207/372–408） |
| 入口退出码 | AI-Discussion-Group `scripts/council-run.sh`：result/exit 段（参考 270–330） |
| 席位启动器 | AI-SOTA `deploy/agent-launch.sh`：runtimeEnv 白名单、`--output-format json`（参考 25–31/37–40） |
| worker 提示词 | AI-SOTA `discuss/worker.py`：`COUNCIL_PROMPT`、`STAGE_PROMPTS["review"]`、`build_prompt`（参考 3522/3490/3807） |
| worker 席位派发 | AI-SOTA `discuss/worker.py`：`claude_route_runtime()`、`CouncilDispatch.dispatch()`、超时分支（参考 287/4054/4093） |
| 席位计划构造 | AI-SOTA `discuss/worker.py`：`configured_seats()`、`seat_obj`（参考 2996/3105） |
| 席位默认值 | AI-SOTA `discuss/council-seats.default.json` |
| 讨论组版本锁 | AI-SOTA `discuss/discussion-group.lock` |
| 用量采集器 | AI-SOTA `discuss/usage_collect.py`：`VERSION`、`main()`（参考 26/237–255） |
| 上下文门禁 | AI-SOTA `discuss/worker.py`：`council_context_problem()`（参考 850–886） |
| 上游超时函数 | 11.23.0 `council.sh`：`council_seat_timeout()` 的 `explicit="${2:-}"`（服务端 4441–4475；本地 11.14.0/11.15.3 同签名） |

## 附录 B：口径说明

- Token 为 CLI 上报口径，重试/中断请求未计入；r3 第一次核验席的两次上游 200 未计入。
- Codex 的 `input_tokens` 已包含 cached；Claude 的 `input` 不含 `cache_read`。
- 宿主 API 等价成本来自 CLI 上报，兼容路由实际账单未知。
- 顾问席（agy）用量在所有阶段均未采集，因此席位合计不含顾问席。
- “万 token”均指 10,000 token；四舍五入到 0.1 万。

## 附录 C：术语

- **blind**：席位有输出，但没有可解析的 `path:line` 引用，不计有效票。
- **required seat**：`votingPolicy` 为 `strong` 或 `ordinary_required` 的席位；本议题为质疑席与核验席。
- **responses / independent-advice**：独立意见阶段。
- **critiques / cross-critique**：互评阶段。
- **synthesis / chair-synthesis**：主主持综合稿。
- **early stop**：在 responses 阶段发现 required 席位无效后，跳过后续阶段。
