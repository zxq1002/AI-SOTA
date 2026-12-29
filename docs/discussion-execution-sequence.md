# 议题讨论全生命周期执行时序与席位协同规约

> 版本 v1.88.0 · 更新日期 2026-12-29 · 返回 [README](../README.md)

- **文档版本**：v1.0.0
- **更新日期**：2026-11-17
- **归属规范**：AI-SOTA 讨论执行器 (`discuss/`) 与 AI-Discussion-Group 规约联动体系

---

## 1. 参与角色与席位职责基线

根据 [council-seats.default.json](../discuss/council-seats.default.json) 与 [worker.py:4028](../discuss/worker.py#L4028)（`CouncilDispatch.__init__`）冻结的席位规约，议题讨论由调度器、阶段宿主与 5 个委员会席位协同推进：

| 角色 / 席位 | 默认模型 / 强度 | 表决政策 (`votingPolicy`) | 核心职责与任务特征 | 依据出处 |
|---|---|---|---|---|
| **调度执行器 (Worker)** | Python 3 调度引擎 | 外部监护 / 裁判 | 状态机流转、cgroup/UID 隔离、送审快照锚定、私有异议账本、额度预检、受控回环代理、发起 Codex 终审与上架 | [worker.py:6665](../discuss/worker.py#L6665) |
| **阶段宿主 (Host Session)** | Claude (Sonnet 5.5) | 会话主持 / 执笔 | 负责阶段内调研 (`research.md`)、送审编排 (`rN-body/brief/evidence.md`)、初稿执笔、修订与定稿文审 | [worker.py:3459](../discuss/worker.py#L3459) |
| **主主持 (`primary-chair`)** | Claude (Sonnet 5.5, High) | `non_voting` | 组织讨论、分析策略；在各阶段作答，并在综合阶段**独占产出**最终综合报告 `synthesis.md`（禁止 fallback） | [council-seats.default.json:5-12](../discuss/council-seats.default.json#L5-L12) |
| **质疑席 (`skeptic`)** | Codex (GPT-6.1-sol, High) | `strong` (一票否决) | 独立挑战关键假设、寻找反例、审查风险与故障恢复；最终表决异议直接记入阻塞项 (`strong_objections`) | [council-seats.default.json:14-21](../discuss/council-seats.default.json#L14-L21) |
| **核验席 (`verifier`)** | Claude (Opus 5.5) / 兼容机型 | `strong` 或 `ordinary_required` | 核查来源真实性与代码；采用**三档精度行号**定位并以 `- 路径:行号` 严格格式交付；异议进入阻塞项或私有账本 (`ordinary_objections`) | [council-seats.default.json:32-39](../discuss/council-seats.default.json#L32-L39) |
| **顾问席 (`advisor`)** | Antigravity (Gemini 3.8 Flash High) | `ordinary_optional` | 补充替代方案、跨领域背景视角；参与法定人数票源计算，单席异常享有容忍降级 (P1–P3) | [worker.py:3100](../discuss/worker.py#L3100) |
| **第二主持 (`secondary-chair`)** | Codex (GPT-6-sol, Medium) | `non_voting` | 技术分歧整理；在互评阶段梳理冲突主张、支持证据与待决事项，向主主持提交结构化分歧清单；缺互评时可按 P2 降级采纳 | [council-seats.default.json:41-48](../discuss/council-seats.default.json#L41-L48) |
| **终审席 (Codex 终审)** | Codex (GPT-6.1-sol, High) | 终极裁判 | 独立于 5 席之外，在只读沙箱中分段读取送审基准快照 (`base.md`)、终稿与 `diff.patch`，逐项核销异议账本并做出终审表决 | [codex-review.sh](https://github.com/zxq1002/AI-Discussion-Group/blob/main/scripts/codex-review.sh) |

---

## 2. 宏观全生命周期时序图（议题阶段流转）

展示从议题领取到最终发布的端到端流程，覆盖 [STAGES](../discuss/worker.py#L754) 的标准执行顺序：

```mermaid
sequenceDiagram
    autonumber
    participant W as "调度执行器 (Worker)"
    participant H as "阶段宿主会话 (Claude Host)"
    participant C as "Council 委员会 (5 席)"
    participant CX as "Codex 独立终审"
    participant S as "站点 API (Internal)"

    Note over W: 领取议题，加载配置快照与私有状态

    %% --- r1 ---
    rect rgb(240, 248, 255)
    Note over W, C: 【阶段 1: r1 第 1 轮研讨 (只收集意见)】
    W->>W: run_preflight() 阶段额度预检 (worker.py:6543)
    W->>H: 启动 r1 独立会话 (run_claude)
    H->>H: 检索并阅读一手文献，保存 sota/research.md (worker.py:3478)
    H->>H: 提炼 sota/r1-brief.md (逐条任务) 与 r1-evidence.md
    H->>C: scripts/council-run.sh --collect 派发 (worker.py:3532)
    C-->>H: 产出各席独立意见 (responses/，collected_only=true)
    H->>W: 归档 council-r1/，写 stages/r1.json (status=done)
    Note over W: 若含兼容席位则 check_review() 核对票源，否则 note_degraded() (worker.py:6573-6580)
    end

    %% --- draft ---
    rect rgb(255, 250, 240)
    Note over W, H: 【阶段 2: draft 执笔初稿】
    W->>H: 启动 draft 独立会话
    H->>H: 基于 research.md 与 r1 席位原文执笔撰稿
    H->>W: 输出工作稿 report/report-v1.0-r1.md，写 stages/draft.json
    end

    %% --- r2 ---
    rect rgb(240, 255, 240)
    Note over W, C: 【阶段 3: r2 第 2 轮复审 (建立比对快照)】
    W->>W: snapshot_review_base() 固化送审基准快照 base.md (worker.py:5982, 6539)
    W->>H: 启动 r2 独立会话
    H->>H: 编排送审材料 (r2-body.md、r2-evidence.md、r2-brief.md 附章节起始行索引)
    H->>C: scripts/council-run.sh --collect 派发标准复审 (depth standard)
    C-->>H: 完成独立意见 + 交叉互评 + 主持综合 (synthesis.md)
    H->>W: 归档 review-r2/，写 stages/r2.json
    W->>W: check_review() 核对表决与票源，记入私有异议账本 (worker.py:6442, 6574)
    end

    %% --- rev2 ---
    rect rgb(255, 245, 245)
    Note over W, H: 【阶段 4: rev2 第 2 轮修订】
    W->>H: 启动 rev2 独立会话 (注入 blocking 阻塞项与 ordinary_objections)
    H->>H: 修复实质异议/书面驳回并记入附录，更新 research.md
    H->>W: 输出工作稿 report-v1.0-r2.md，写 stages/rev2.json
    end

    %% --- r3 & rev3 ---
    rect rgb(245, 245, 255)
    Note over W, C: 【阶段 5: r3 第 3 轮复审 (默认复审轮)】
    W->>H: 启动 r3 会话，重新编排材料并派发 Council
    C-->>H: 输出 review-r3/ 与 verdict.json
    alt 阻塞项全部闭环且法定人数满足 (passable == true)
        Note over W: 达到法定人数，跳过 rev3/r4 直接进入定稿
    else 仍有未闭环阻塞项或仅完成意见收集
        Note over W: 依规约进入 rev3 修订，并在必要时发起 r4 (硬上限)
    end
    end

    %% --- final ---
    rect rgb(255, 240, 255)
    Note over W, CX: 【阶段 6: final 定稿与 Codex 终审】
    W->>H: 启动 final 独立会话
    H->>H: 输出正式终稿 final/*.md、sources.md 及异议处置申报 (objection_dispositions)
    H->>W: 写 stages/final.json (passed=true)
    W->>W: site_rule_problems() 校验站点规约，生成 diff.patch (base.md → 终稿)
    W->>CX: 执行 scripts/codex-review.sh (只读沙箱，worker.py:6287)
    CX->>CX: 按段读取 final/base/diff/sources/council/objections，联网抽查核验证据
    CX-->>W: 输出事件流，解析末行 VERDICT: APPROVE 与 REQUIRES_COUNCIL
    W->>W: 核验终稿 SHA-256 与终审一致，对账并关闭私有异议账本
    end

    %% --- complete ---
    W->>S: POST /internal/worker/topics/{id}/complete (worker.py:6742)
    S-->>W: 200 OK (议题流转为已完成，发布新版本)
    W->>W: 清理私有快照与临时标记
```

### 第四轮有限自动续修（二期站点侧，v1.88.0）

正常第四轮若满足站点灰度与协议协商，在 r4 已被采纳且尚未进入 `rev4` 时，由执行器上报结构化失败证据（后续片实现）；本期可信派发路径限 Protocol 2 混合兼容五席，纯原生或 Protocol 1 配置不协商、不授权，已承诺续做领取/重领核对父成功行与本批冻结快照的身份及摘要，验收队列先按白名单身份/有效期预筛再检查匹配候选。站点事务内复核来源（首次/已核实人工 r4/已提交自动续做，终审退回保守继承排除）、冻结五席与票源（兼容席精确核对上游映射实际模型、非空唯一请求关联 ID 与响应摘要及按深度必需阶段产物）、完整交付与独立门禁、至少两家有效计票来源赞成及强席仅明确内容类 `REVISE` 并逐项对应可核实报告阻塞项；重复表示冲突或 `reviewFailure` 明确终审退回均拒绝。通过后同一事务释放原租约、登记新的内部续做身份、将议题转 `queued` 并排到队尾（取当前时间、全队列最大 `queued_at` +1ms 与本议题原 `queued_at` +1ms 的最大值），写自动审计并保持无中断通知。每议题终身最多两次自动成功（`topic_r4_attempts` 成功行计数，不因人工重排、技术恢复、取消重排或维护代际变化重置）；新稿复核仍须经 `resume-r4` 前修、`r4`、`rev4`、`final` 与独立终审。不满足或不证明时沿原 `failed` 路径、通知策略与人工重排处理；前修技术失败回传原复核摘要沿用原自动身份，已结算失败批次转人工；后台按最近入队方式与真实阶段/暂停/取消/完成状态展示。

---

## 3. 微观 Council 委员会单轮五席协同执行时序图

展示在一次复审（如 `r2`、`r3`，`depth standard`）内部，5 个席位在独立意见、交叉互评、主持综合各阶段的数据交互与控制流（对应 [council-run.sh](https://github.com/zxq1002/AI-Discussion-Group/blob/main/scripts/council-run.sh)、[council-fixed.sh](https://github.com/zxq1002/AI-Discussion-Group/blob/main/scripts/lib/council-fixed.sh) 与 [worker.py:4013](../discuss/worker.py#L4013) `CouncilDispatch`）：

```mermaid
sequenceDiagram
    autonumber
    participant E as "启动脚本 (council-run.sh)"
    participant W as "调度回环接口 (CouncilDispatch)"
    participant PC as "主主持 (primary-chair)<br/>[Claude Sonnet 5.5]"
    participant SK as "质疑席 (skeptic)<br/>[Codex GPT-6.1-sol]"
    participant VF as "核验席 (verifier)<br/>[Claude Opus 5.5 / 兼容]"
    participant AD as "顾问席 (advisor)<br/>[AGY Gemini 3.8]"
    participant SC as "第二主持 (secondary-chair)<br/>[Codex GPT-6-sol]"
    participant CR as "判定引擎 (council-result.py)"

    Note over E: 1. 生成并核对席位计划 (council_plan + council_verify_plan，council-run.sh:147)
    Note over E: 2. 按计划 provider 执行三家额度预检 (quota-preflight.sh，council-run.sh:200)
    Note over E: 3. 冻结共同研究资料与送审文件至 shared-context.md (council-fixed.sh:53)

    %% === Phase 1: 独立作答 ===
    rect rgb(238, 242, 255)
    Note over PC, SC: 【Phase 1: 独立作答 (independent-advice → responses/)】
    par 五席并发独立派发 (按 seat 隔离凭据与推理强度)
        E->>PC: 注入 shared-context + 主持职责 (兼容路由走 /_council/dispatch)
        PC-->>E: 输出策略分析与初步意见 (00-primary-chair.md)
    and
        E->>SK: 注入 shared-context + 质疑职责
        SK-->>E: 挑战假设、挖掘反例，输出异议与末行 VERDICT
    and
        alt 原生席位
            E->>VF: 注入 shared-context + 三档行号引用与交付约束
            VF-->>E: 事实/代码证据核验，输出末行 VERDICT
        else 兼容路由席位
            E->>W: POST /_council/dispatch (受控回环调用，worker.py:412)
            W->>VF: 隔离 UID 注入凭据与稳定缓存摘要派发
            VF-->>W: 返回核验结果并入账 (proxy ledger)
            W-->>E: 交付经 SHA-256 绑定的产物
        end
    and
        E->>AD: 注入 shared-context + 顾问职责
        AD-->>E: 补充替代方案与跨领域视角，输出末行 VERDICT
    and
        E->>SC: 注入 shared-context + 第二主持职责
        SC-->>E: 提取初步技术分歧点
    end
    Note over E: 核验主主持作答状态 (council_run_advice_phase，council-fixed.sh:40)
    end

    alt --collect 且法定人数未满足（停在独立意见阶段）
        Note over E: 不进入 Phase 2/3，直接以 responses/ 进入判定（collected_only=true，退出码 0）
    else 法定人数满足，继续完整研讨
        %% === Phase 2: 交叉互评 ===
        rect rgb(254, 243, 199)
        Note over PC, SC: 【Phase 2: 交叉互评 (cross-critique → critiques/)】
        Note over E: 将 Phase 1 全体 peer responses 追加到各席提示词后部
        par 五席并发互评（兼容路由席位同样经 POST /_council/dispatch 派发）
            E->>PC: 注入全体独立意见
            PC-->>E: 评估各席主张与证据权衡
        and
            E->>SK: 注入全体独立意见
            SK-->>E: 针对同行方案质疑漏洞，给出最终表决 VERDICT
        and
            E->>VF: 注入全体独立意见
            VF-->>E: 交叉复核同行引用的准确性，给出最终表决 VERDICT
        and
            E->>AD: 注入全体独立意见
            AD-->>E: 评估方案可行性与妥协取舍，给出最终表决 VERDICT
        and
            E->>SC: 注入全体独立意见
            SC-->>E: 梳理冲突主张、证据与取舍，向主主持提交结构化分歧清单
        end
        end

        %% === Phase 3: 主持综合 ===
        rect rgb(236, 253, 245)
        Note over PC: 【Phase 3: 主持综合 (chair-synthesis → synthesis.md)】
        Note over E: 将全体 responses、critiques 及第二主持的分歧清单打包
        E->>PC: 独占派发主主持 (禁止 fallback；兼容路由走 POST /_council/dispatch)
        PC-->>E: 产出结构化综合报告 synthesis.md<br/>(共识、分歧、少数意见、未知风险、实施路径、下一步)
        end
    end

    %% === 结果裁决与判定 ===
    rect rgb(241, 245, 249)
    Note over E, CR: 【表决解析与门禁判定 (verdict.json)】
    alt 存在兼容路由席位
        E->>W: POST /_council/verify (council-run.sh:288, worker.py:4060)
        W->>W: 校验代理账本、模型证明与产物 SHA-256
        W->>CR: 内部调用只读 council-result.py 并注入 trusted_origin_proofs
    else 纯原生席位
        E->>CR: 直接调用 council-result.py (传入 plan, summary.json, depth)
    end
    CR->>CR: 严格解析末行 VERDICT (read_verdict)
    CR->>CR: 提取强席位阻塞项 strong_objections 与 strong_unparsed
    CR->>CR: 提取第三方核验异议 ordinary_objections
    CR->>CR: 按 canonicalOriginKey (vendor:family) 票源去重，核算赞成数 (>= 2)
    CR-->>E: 输出 verdict.json (判定 complete, collected_only, passable, required_delivery_met)
    E-->>W: 返回归档原件：退出码 0（完整完成或意见收集完成）/ 4（研讨不完整）
    end
```

---

## 4. 核心控制机制与规约核验要点

### 4.1 三档引文定位与交付格式规约 ([worker.py:3526-3530](../discuss/worker.py#L3526-L3530))
1. **防盲席行号目录**：为防止严谨模型因“内联送审文件不带行号”拒绝编造行号而触发 `blind` 盲席（0 引用），宿主在制作送审包时，必须使用 `grep -n '^#'` 从送审稿提取章节标题起始行号索引写入 `r{n}-brief.md`。
2. **三档定位精度**：
   - **第一档（完整副本）**：送审为完整副本时，按实际送审文件行号精确引用；
   - **第二档（连续节选）**：送审为章节节选时，按材料标注的原稿起始行换算到原稿行号，并引用原稿路径；
   - **第三档（章节精度）**：只能定位到章节时，引用章节起始行索引中真实的章节标题行，并明确注明“章节级精度”，严禁虚构精确行号。
3. **交付格式**：
   - 有异议时：每条异议必须使用无序列表 `- ` 开头并紧接完整 `路径:行号`（禁止 `1.`、`1)` 等数字列表，禁止仅包含“异议/问题”的小节标题）；省略“已核验通过”清单；全文以单独一行的 `VERDICT: REVISE|BLOCK` 结尾且位于最后一个非空行；
   - 无异议时：简述一项实际核验结果并附真实 `路径:行号`，末行写 `VERDICT: APPROVE`（避免裸 `APPROVE` 被判未核验）。

### 4.2 两级表决与异议消解机制 ([worker.py:6442, 6574](../discuss/worker.py#L6442))
1. **强席位否决权 (`votingPolicy: strong`)**：原生 Claude 核验席与 Codex 质疑席表决为 `REVISE`、`REJECT`、`BLOCK` 时，直接计入 `strong_objections`，导致本轮 `passable=false`。阻塞项必须由后续修订阶段逐条闭环。
2. **第三方普通异议 (`votingPolicy: ordinary_required`)**：已准入的第三方模型核验席异议被提取为 64 位 SHA-256 绑定的 `ordinary_objections`，自动录入私有异议账本 `objections.json`。定稿阶段宿主须逐项提供 `objection_dispositions`（`FIX` 或 `REBUTTAL`），并在终审中由 Codex 逐项对账核销。

### 4.3 送审基准快照机制 ([worker.py:5982, 6539](../discuss/worker.py#L5982))
- 第 2 轮复审（`r2`）启动前，调度器自动将初稿复制至私有目录 `snapshots/` 生成内容寻址的 `base.md` 并不再修改；
- 终审阶段，调度器生成 `base.md → 终稿` 的统一差异 `diff.patch`，由 Codex 复核全部演变，杜绝终稿偏离初审承诺。

### 4.4 兼容路由席位的受控回环与代理核验 ([worker.py:4013-4272](../discuss/worker.py#L4013-L4272))
- 兼容席位统一经本机回环接口 `POST /_council/dispatch` 发起派发，调度器分配临时令牌、隔离 UID 并在代理账本中记录序列号；
- 研讨结束后，`council-run.sh` 经 `POST /_council/verify` 请求调度器核验。调度器严格核验代理账本（入账请求数、模型身份证明）与产物 SHA-256 绑定后，再内部调用 `council-result.py` 产出受信判定。

### 4.5 意见收集早停与降级容忍 ([council-run.sh:331-357](https://github.com/zxq1002/AI-Discussion-Group/blob/main/scripts/council-run.sh#L331-L357))
- **`--collect` 意见收集**：当投票席位赞成数不足法定人数时，插件在独立意见阶段早停（不跑耗时的互评与综合），`council-run.sh` 捕获后退出 0 并标记 `collected_only=true`；
- **非强席位降级容忍 (P1–P3)**：顾问席（`advisor`）或第二主持（`secondary-chair`）因单席异常导致产物缺失时，只要主主持及两强席位产物齐全，系统宽容采纳并将缺席席位记录在 `degraded_seats` 中，不导致整轮任务失败。

---

## 5. 版本演变与更新历史

| 版本号 | 更新日期 | 更新概要与审查记录 |
|---|---|---|
| **v1.0.0** | 2026-11-17 | **首发终态版本**：完整梳理议题讨论全生命周期宏观阶段流转与微观单轮五席协同执行时序。全面修正 7 项代码对齐细节：<br/>1. 规范类名为 `CouncilDispatch`（[worker.py:4013](../discuss/worker.py#L4013)）；<br/>2. 修正顾问席策略枚举为 `ordinary_optional`（[worker.py:3100](../discuss/worker.py#L3100)）；<br/>3. 校准微观流程中席位计划先于额度预检执行的顺序（`council-run.sh:147`）；<br/>4. 补全受控回环路径 `POST /_council/dispatch` 与 `POST /_council/verify`；<br/>5. 明确兼容路由席位在独立作答、交叉互评、主持综合三阶段均统一走回环派发；<br/>6. 在微观时序图中增补 `--collect` 模式下法定人数不足时的独立意见早停分支；<br/>7. 细化宏观时序图中 `r1` 轮次仅在存在兼容席位时调用 `check_review()` 的分支逻辑。 |
