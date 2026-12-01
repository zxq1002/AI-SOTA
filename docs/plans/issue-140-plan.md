# Issue #140 实施方案：双语对照报告的篇幅计数与报告再审议输入预处理

> 版本 v1.48.1 · 更新日期 2026-12-01 · 状态：待实施

Relates to #140

---

## 1. 问题与目标

### 1.1 现状与痛点

当前站点通过 `src/lib/markdown.js` 与 `src/lib/report-format-check.js` 支持成对的 ` ```en ` / ` ```zh ` 双语对照围栏（`en` 围栏后仅隔空行紧跟 `zh` 围栏），但在报告篇幅计数与报告再审议（`report_review`）链路中存在两处缺口：

1. **篇幅计数漏计**：`src/lib/report-length.js` 的 `countReportBodyWords` 使用 `markdown-it` 解析正文时仅收集顶层非排除区间的 `inline` 与 `html_block` 词元，所有 `fence` 词元一律跳过（计为 0 字）。对双语对照报告发起再审议（`GET /admin/reports/:id/review`、`createReportReview`）时，成对 `zh` 围栏内的中文正文被全部忽略，导致围栏外正文不足 1000 字时触发“原报告正文超出可选范围”报错，或默认 `report_body_max_words` 被压得远低于实际中文体量。
2. **讨论组上下文浪费与译文锚定**：`discuss/worker.py` 的 `ensure_workdir` 直接把 `review["markdown"]` 原样写入 `input/report.md`，使讨论组同时接收全量英文原文与中文译文。这不仅在 `COUNCIL_CONTEXT_BYTES`（32 KiB）派发预算下更容易触发截断压缩、增加无效 token 消耗，还可能使席位受原译文偏差锚定；同时 `build_prompt` 的 `review_hint` 未明确告知讨论组终稿应输出纯中文报告且不应保留双语围栏。

### 1.2 目标与可量化成功标准

确立双语对照报告进入报告再审议的产品口径：**以英文原文为事实依据带入讨论组，终稿统一输出规范的纯中文研判报告**（不再保留 `en`/`zh` 双语围栏，保持 `SITE_REPORT_RULES`、局部文审 `editorial_markers` 与 Codex 终审的纯中文闭环不变）。

可量化成功标准：
1. `countReportBodyWords` 对有效配对（`en` 后仅隔空行紧跟 `zh`，且双方均为闭合围栏）中的 `zh` 围栏正文按常规 Markdown 正文计字；配对中的 `en` 侧、孤立未配对 `en`/`zh` 围栏、普通代码块与 Mermaid 仍计 0 字；附录/目录/参考文献/更新历史章节内的双语围栏同样排除；非双语报告计字结果保持 100% 一致。
2. 双语报告在 `GET /admin/reports/:id/review` 与 `createReportReview` 中计算的 `originalBodyWords` 与默认 `report_body_max_words` 与中文正文体量对齐。
3. `discuss/worker.py` 在 `report_review` 准备 `input/report.md` 时，按同一严格配对规则仅剥离有效配对中的 `zh` 围栏、展开配对 `en` 围栏外壳并保留 `en` 正文与全部围栏外中文内容；未配对围栏、普通代码块与非双语报告保持逐字节原样。
4. 检测到原稿含有效双语配对时，`build_prompt` 在 `review_hint` 中注入纯中文输出约束（不保留 ` ```en ` / ` ```zh ` 围栏）；非双语报告的提示词与行为零变更。
5. 新增单测全部通过，现有 `npm test`（含 Python unittest 与端到端测试）及 `npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- 修改 `src/lib/report-length.js`：`countReportBodyWords` 支持有效配对 `zh` 围栏内 Markdown 正文计字。
- 修改 `discuss/worker.py`：新增双语对照围栏检测与预处理函数，接入 `ensure_workdir`（写入 `input/report.md`）与 `build_prompt`（`review_hint` 注入纯中文输出约束）。
- 补齐 `test/report-length.test.js`（含 `createReportReview` 集成断言）与 `discuss/test_worker.py` 单测。
- 实施阶段同步更新项目版本、执行器版本、`CHANGELOG.md`、`README.md` 与 `docs/discussion-worker.md`。

### 2.2 非目标

- **不修改** `src/lib/meta.js` 的 `countWords` 与 `src/lib/markdown.js` 的阅读页渲染/字数展示逻辑（阅读页历史统计口径保持原样）。
- **不修改** `src/lib/report-format-check.js` 的对外接口结构与 `analyzeFencePairs` 返回契约（本次仅在其严格配对口径上保持对齐）。
- **不修改** `discuss/worker.py` 的 `editorial_markers`、`site_report_problems`、Codex 终审 `review_request` / `derive_review`、投票计票与隔离边界。
- **不修改**数据库 schema（无迁移）、前端页面路由或 MCP 接口。
- **不修改** `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 与 `discuss/discussion-group.lock`。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

1. **站点篇幅计数与再审议发起链路**：
   - `src/lib/report-length.js`：`countReportBodyWords(source)` 先调用 `parseFrontMatter` 剥离 front matter，再用 `MarkdownIt({ html: true, linkify: true }).use(footnote)` 解析为 `tokens`，通过 `excludedLevel` 跳过目录/附录/参考文献/更新历史及 `footnote_block_open`，仅从 `inline` 与 `html_block` 提取可读文本，剥离 URL 后按汉字逐字、英文/数字按词计数。
   - `src/routes/topics.js`：`GET /admin/reports/:id/review` 调用 `countReportBodyWords(version?.content)` 计算并展示 `originalBodyWords`；`POST /internal/worker/topics/:id/report-length` 调用 `countReportBodyWords(markdown)` 供执行器检查定稿字数。
   - `src/services/topics.js`：`createReportReview` 调用 `countReportBodyWords(v.content)` 计算 `originalWords`，未传 `reportBodyMaxWords` 时以它作为 `report_body_max_words` 默认值；`complete` 接口对终稿再次调用 `countReportBodyWords(md)` 校验上限。
   - `src/views/admin-topics.js`：`reportReviewPage` 与 `topicAdminPage` 分别展示原稿与终稿的 `countReportBodyWords` 结果。

2. **执行器再审议输入与提示词链路**：
   - `src/routes/topics.js`：`POST /internal/worker/claim` 经 `brief(t)` 为 `report_review` 任务下发 `kind: "report_review"` 与 `review: JSON.parse(t.source_snapshot)`（含 `markdown`、`title`、`seq`、`label`、`docDate`）。
   - `discuss/worker.py`：`ensure_workdir(t)` 校验 `review["markdown"]` 非空后写入 `wd/input/report.md`；`build_prompt` 在 `topic.get("kind") == "report_review"` 时生成 `review_hint` 拼入所有阶段提示词；`review_materials` 在终审时读取 `wd/input/report.md` 作为可选材料 `original.md`。

### 3.2 兼容性、安全边界与规范约束

- **不可信输入边界**：`review["markdown"]` 属于不可信数据，预处理只能做纯文本行级扫描与围栏壳剥离，禁止解析或执行任何指令/HTML/脚本；`ensure_workdir` 仍通过 `safe_write`（逐级 `O_NOFOLLOW`）写入，保留符号链接/硬链接防御；`build_prompt` 基于站点下发的可信快照字段 `topic["review"]["markdown"]` 判断是否注入提示，不依赖模型可写目录中的文件状态。
- **零外部依赖约束**：`discuss/worker.py` 仅使用 Python 3 标准库；围栏解析需用标准库纯正则与状态机实现，并与 `markdown-it` / `report-format-check.js` 的严格配对规则一致。
- **合并前检查约束**（`scripts/check-pre-merge.mjs`）：代码阶段改动 `src/` 与 `discuss/worker.py` 时，须按 `x.y.z` 单步升位同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（须声明执行器版本）及被修改的 `docs/*.md` 头部版本日期。

---

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 类 | 对应测试文件 |
|---|---|---|---|
| 已有（参考基准） | `src/lib/report-format-check.js` | `analyzeFencePairs`、`FENCE_OPEN`、`FENCE_CLOSE` | `test/report-mcp.test.js` |
| 已有（本次修改） | `src/lib/report-length.js` | `countReportBodyWords`、拟新增 `collectBodyParts` / `isPairedZhFence` | `test/report-length.test.js` |
| 已有（复用调用，不改） | `src/services/topics.js` | `createReportReview`、`complete` | `test/report-length.test.js` |
| 已有（复用调用，不改） | `src/routes/topics.js` | `GET /admin/reports/:id/review`、`POST /internal/worker/topics/:id/report-length` | `test/report-length.test.js` |
| 已有（本次修改） | `discuss/worker.py` | `ensure_workdir`、`build_prompt`、拟新增 `parse_bilingual_fence_pairs` / `preprocess_bilingual_report` | `discuss/test_worker.py`、`test/worker.test.js` |
| 已有（本次补充测试） | `test/report-length.test.js` | 篇幅计数与 `createReportReview` 双语原稿单测 | 本身 |
| 已有（本次补充测试） | `discuss/test_worker.py` | 预处理与 `build_prompt` 注入单测 | 本身 |
| 已有（代码阶段同步文档） | `docs/discussion-worker.md` | 「报告再次审议」「报告正文篇幅」章节及头部版本基线 | `test/version.test.js` |

### 4.2 双语围栏严格配对规则（两端统一口径）

`src/lib/report-length.js` 与 `discuss/worker.py` 对“有效 `en`/`zh` 配对”遵循同一套严格规则：
1. **围栏识别（CommonMark 围栏边界）**：开栏行匹配 `^ {0,3}(`{3,}|~{3,})(.*)$`（反引号围栏的 info 字符串不得含 `` ` ``）；闭栏行匹配同字符、长度不短于开栏且其后只有空白的 `^ {0,3}(`{3,}|~{3,})[ \t]*$`。未闭合的围栏延续至文末，标记为 `closed = false`。由此保证普通代码块（含无语言 ` ``` ` 块与 4 反引号 ```` ````markdown ```` 示例块）内部的 ` ```en ` / ` ```zh ` 不会被误识别为顶层围栏。
2. **双语候选资格**：仅顶层（非引用块/列表嵌套内）且 `closed = true` 的反引号围栏（`fenceChar === '`'`），其 info 去除首尾空白转小写后精确等于 `en` 或 `zh` 时，才参与双语配对。
3. **严格配对判定**：按文档出现顺序扫描围栏块序列，当且仅当第 `k` 块为闭合 `en` 围栏、第 `k + 1` 块为闭合 `zh` 围栏，且第 `k` 块闭栏行到第 `k + 1` 块开栏行之间**仅有空行**（每行 `trim()` 为空，无任何非空文本、链接定义、注释或其它围栏）时，构成一对有效配对，随后指针步进 2（跳过已配对的 `zh`，防止后续紧跟的第二个 `zh` 再次配对）。
4. **失效与降级场景**：以下情况均不配对——`en` 与 `zh` 之间存在任意非空行；顺序颠倒（`zh` 在前 `en` 在后）；孤立 `en` 或孤立 `zh`；连续 `en`/`en`/`zh` 中首个落单的 `en`；任一侧未闭合。

### 4.3 改动步骤一：篇幅计数器（`src/lib/report-length.js`）

1. **提取可递归的正文收集辅助函数 `collectBodyParts(tokens, lines, parts, opts)`**：
   - 将当前 `countReportBodyWords` 中的 `tokens` 遍历抽离为 `collectBodyParts(tokens, lines, parts, { topLevel = true, allowBilingual = true })`，返回结束时的 `atStart` 状态。
   - **仅当 `topLevel === true` 时**：保留首个一级标题（`!titleSeen && t.tag === 'h1' && atStart`）与文首元信息（`atStart && lines.every(METADATA)`）跳过逻辑；当 `topLevel === false`（即解析 `zh` 围栏内部正文）时，不跳过首个一级标题与前导行，避免把对照块内的译文首行或标题误当作文档总标题/元信息剔除。
   - **章节排除作用域隔离**：`excludedLevel` 局部变量归属单次 `collectBodyParts` 调用，使文档外层的 `## 目录`、`## 附录`、`## 参考文献`、`## 更新历史` 排除逻辑自然覆盖其下的双语围栏；同时 `zh` 块内部若出现小节标题，不会污染外层文档的 `excludedLevel`。
2. **配对 `zh` 围栏识别与计数（`isPairedZhFence`）**：
   - 在外层循环（`excludedLevel === null && allowBilingual`）遇到 `t.type === 'fence'` 且 `t.level === 0` 时，检查是否为有效配对的 `zh` 围栏：
     - `prev = tokens[i - 1]` 同样是 `fence` 且 `prev.level === 0`；
     - `prev.markup[0] === '`'` 且 `t.markup[0] === '`'`；
     - `prev.info.trim().toLowerCase() === 'en'` 且 `t.info.trim().toLowerCase() === 'zh'`；
     - 借助规范化后的全文行数组 `lines` 校验 `isClosedFence(prev, lines)` 与 `isClosedFence(t, lines)`（即 `t.map` 末行存在且匹配对应闭栏语法），并校验 `prev.map[1]` 到 `t.map[0]` 之间全部为空行（防止中间夹杂链接引用定义 `[ref]: ...` 等不生成 token 的非空行）。
   - 命中有效配对时，使用既有 `parser.parse(t.content, {})` 解析 `zh` 围栏正文，并调用 `collectBodyParts(innerTokens, innerLines, parts, { topLevel: false, allowBilingual: false })`；若收集到非空文本则令外层 `atStart = false`。
   - 配对的 `en` 围栏、未配对的 `en`/`zh` 围栏、普通代码块与 Mermaid（含 `zh` 围栏内部嵌套的 ` ```js ` / ` ```mermaid `）均不是 `inline` 或 `html_block` 词元，天然不计字。
3. **自动联动再审议默认上限**：
   - `src/services/topics.js` 的 `createReportReview` 与 `src/routes/topics.js` 的 `GET /admin/reports/:id/review` 均直接调用 `countReportBodyWords(v.content)`，无需改动调用方即可使双语原稿的 `originalBodyWords` 与默认 `report_body_max_words` 自动对齐中文正文体量。

### 4.4 改动步骤二：报告再审议预处理与提示词（`discuss/worker.py`）

1. **新增围栏解析与预处理函数**：
   - `parse_bilingual_fence_pairs(lines)`：按 §4.2 规则扫描 `lines`，返回所有有效配对 `[(en_block, zh_block), ...]`。每个 block 记录 `open_idx`、`close_idx`、`closed`、`char`、`info`。
   - `preprocess_bilingual_report(text)`：
     - 校验 `text` 为字符串；对 `text.replace("\r\n", "\n").split("\n")` 调用 `parse_bilingual_fence_pairs`。
     - **零行为变更快路径**：若 `pairs` 为空（包括纯中文报告、仅含普通代码块/Mermaid、或仅有孤立/未闭合/被非空行隔断的 `en`/`zh` 围栏），直接原样返回 `(text, False)`。
     - 若 `pairs` 非空：构建待删除行集合 `drop_indices`：对每一对 `(en_b, zh_b)`，标记删除 `en_b["open_idx"]`（` ```en ` 开栏行）、`en_b["close_idx"]`（` ``` ` 闭栏行），以及 `range(en_b["close_idx"] + 1, zh_b["close_idx"] + 1)`（即 `en` 与 `zh` 之间的空行及整个 `zh` 围栏块）；保留 `en_b` 内部正文行及所有围栏外行。用 `"\n".join(...)` 重组文本后返回 `(preprocessed_text, True)`。
2. **接入 `ensure_workdir(t)`**：
   - 在 `t.get("kind") == "report_review"` 分支校验 `review["markdown"]` 非空后，调用 `report_md, _ = preprocess_bilingual_report(review["markdown"])`，将 `report_md` 写入 `safe_write(wd, "input", "report.md", data=report_md)`。
   - 失败路径保护：若预处理后意外为空白（极端场景：原稿仅有空 `en`/`zh` 围栏且围栏外全空），回退写入原始 `review["markdown"]`（不让合法快照因异常格式变成空文件导致后续报错）。
3. **接入 `build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：
   - 在 `if topic and topic.get("kind") == "report_review":` 分支中，读取 `raw_review_md = (topic.get("review") or {}).get("markdown")`，若为字符串则调用 `_, has_bilingual = preprocess_bilingual_report(raw_review_md)`（否则 `has_bilingual = False`）。
   - 当 `has_bilingual` 为 `True` 时，在 `review_hint` 末尾补充一段简短约束（确保覆盖全阶段主持、Council Task 编排与定稿）：
     > 「原报告为中英对照格式，输入快照已剥离原中文译文并保留英文原文供事实核验（同时保留了原稿中的中文导语、摘要与分析段落）。讨论组请直接基于英文原文与已有分析开展核验和研判；各轮工作稿与终稿须统一输出规范的纯中文报告，不要保留 ```` ```en ```` / ```` ```zh ```` 双语围栏。」
   - 确认不影响其它分支：`editorial_markers`、`site_report_problems`、Codex 终审 `review_request` / `derive_review` 均保持原样；`review_materials` 继续读取 `input/report.md` 作为 `original.md` 交付终审。

### 4.5 接口、契约与失败路径

- **内部接口契约**：`POST /internal/worker/claim` 响应体、`POST /internal/worker/topics/:id/report-length` 请求/响应体、`POST /internal/worker/topics/:id/complete` 均无字段变更。
- **失败路径**：
  - `report_review` 缺少 `review["markdown"]` 或为空白：沿用 `ensure_workdir` 既有行为抛出 `ValueError("报告再审议缺少原报告快照")`。
  - 双语原稿的中文正文合计仍低于 1000 字或超过 20000 字：`createReportReview` 沿用既有行为抛出 `UserError` 提示管理员显式选择 1000～20000 字的合法上限，不会自动截断或放行非法值。
  - 若宿主机升级前已有进行中（`discussing`）的双语再审议任务，恢复领取时 `ensure_workdir` 会从不可变快照重写 `input/report.md`，对后续阶段生效且不会破坏 `sota/` 中已完成阶段产物。

---

## 5. 测试与验收

### 5.1 对应 Issue 验收标准的自动化测试

1. **`test/report-length.test.js` 新增单测与集成测试**：
   - 标准 `en`/`zh` 成对围栏（中间允许 0 个或多个空行）：只计 `zh` 侧文字，不计 `en` 侧文字。
   - `zh` 围栏内部包含常规 Markdown 要素（`###` 小标题、列表、表格、加粗、行内代码、Markdown 链接仅计显示文字、忽略 URL 与图片），以及嵌套普通代码块 / Mermaid（均不计字）。
   - 围栏外中文（导语/深度解读）+ 双语对照混合，以及位于 `## 附录` / `## 更新历史` / `## 目录` / `## 参考文献` 下的 `en`/`zh` 对照块（整节排除，计 0 字）。
   - 配对失效场景：中间插入非空行（正文、引用、`[ref]: ...` 链接定义）、顺序颠倒（`zh` 在前 `en` 在后）、孤立 `en` 或 `zh`、连续 `en`+`en`+`zh`（仅后一对计入 `zh`）、`zh` 围栏未闭合。
   - 代码块内包含示例 ` ```en ` / ` ```zh `（如 ```` ````markdown ```` 或无语言 ` ``` ` 块内）与普通代码块 / Mermaid 均不计字。
   - `createReportReview` 与 `GET /admin/reports/:id/review` 集成用例：双语报告围栏外仅 200 字、配对 `zh` 内含 1200 字时，不再报不足 1000 字错误，且默认 `report_body_max_words` 等于 1400。

2. **`discuss/test_worker.py` 新增单测**：
   - `preprocess_bilingual_report` 覆盖：标准多对 `en`/`zh`（剥离配对 `zh` 围栏、展开 `en` 围栏壳、完整保留围栏外中文导语/摘要/分析及对间空行）；`en`+`en`+`zh`（首个孤立 `en` 保留原围栏，后一对展开 `en` 并剥离 `zh`）。
   - 失效与普通内容保持原样：未配对 `en`/`zh`、`zh` 在前 `en` 在后、中间插非空行、未闭合围栏、普通代码块（含 ```` ````markdown ```` 内示例 ` ```en ` / ` ```zh `）与 Mermaid 均保持原样。
   - 非双语报告快路径：`preprocess_bilingual_report` 返回 `(原串, False)`，逐字符不变（含 `\r\n` 场景）。
   - `ensure_workdir` 覆盖：`report_review` 写入 `input/report.md` 时，双语原稿落盘为预处理后内容，非双语原稿逐字节不变。
   - `build_prompt` 覆盖：双语 `report_review` 在各阶段提示的 `review_hint` 中均注入纯中文输出约束与禁止保留 ` ```en ` / ` ```zh ` 围栏提示；非双语 `report_review`（含仅含未配对围栏或普通代码块的原稿）与普通议题均不注入该提示。
   - 纯中文终稿兼容性回归：验证双语再审议产出的纯中文终稿经 `editorial_markers`、`site_report_problems` 与 `derive_review` 校验正常通过。

### 5.2 全量校验与手工核验步骤

代码阶段完成后执行：
1. 运行 `npm test`（覆盖全部 `test/*.test.js`、Python `discuss/test_*.py` 与端到端测试）。
2. 运行 `npm run check:sensitive` 确认无敏感信息命中。
3. 运行 `npm run check:pre-merge` 确认版本号、执行器版本、`CHANGELOG.md`、`README.md` 与文档基线全部通过。
4. （手工核验）在本地开发服务 `npm run dev` 导入一篇典型双语报告（围栏外约 300 字、配对 `zh` 约 2500 字），打开 `/admin/reports/:id/review` 核对页面展示的原报告字数与默认上限输入框约为 2800 字，提交后再查库/执行器工作目录确认 `input/report.md` 已保留英文原文与围栏外中文并移除配对 `zh` 围栏。

---

## 6. 风险与回滚

### 6.1 失败模式与边界

1. **4 反引号双语围栏兼容性**：若作者为在 `zh` 内嵌套完整 ` ```js ` 示例而写成 ```` ````en ```` / ```` ````zh ````，本方案的 CommonMark 围栏机与 `markdown-it` 均可正确配对处理；但现有的 `src/lib/report-format-check.js` 仅匹配 3 反引号且不跳过无语言 ` ``` ` 块。若需两边严格一致，代码阶段可顺带对齐 `report-format-check.js` 或维持其仅统计 3 反引号的现状（本方案建议不扩改 `report-format-check.js` 以控制变更面）。
2. **`zh` 围栏内标题被误当附录**：若 `zh` 围栏内出现 `### 附录` 标题，受限于 `collectBodyParts` 内部作用域，仅会排除该 `zh` 块内该标题之后的内容，不会影响外层其余段落或后续对照块。
3. **非规范多信息词围栏**：形如 ` ```en title="foo" ` 的写法不被本方案识别为双语围栏（与 `report-format-check.js` 一致，仅识别精确 `en`/`zh`）。
4. **Codex 终审中的 `original.md`**：终审读取预处理后的 `input/report.md` 作为 `original.md`，其中保留了原文首行版本、围栏外中文和英文事实原文。若维护者希望 Codex 终审额外看到原 `zh` 译文，则需另存未预处理副本；但按 Issue“以英文原文为事实依据、纯中文终稿无需改动 Codex 终审”的口径，复用 `input/report.md` 更契合且不增加 token 浪费。

### 6.2 回滚边界

- 本次无数据库 schema 迁移、无持久化数据格式变更、无新依赖。
- 若上线后发现计数或预处理边界问题，只需回退 `src/lib/report-length.js` 与 `discuss/worker.py` 的相关提交（或回滚站点容器镜像与执行器文件）即可无损恢复，已上架历史报告与进行中任务数据不受影响。

### 6.3 需人工确认的假设

1. **版本升位档位**：本方案建议代码阶段将站点版本由 `v1.48.1` 升至 `v1.49.0`（或若按缺陷修复定性也可升至 `v1.48.2`），`discuss/worker.py` `VERSION` 由 `1.12.2` 同步升至 `1.13.0`（或 `1.12.3`），并在 `CHANGELOG.md` 声明对应执行器版本。
2. **终审 `original.md` 口径**：确认终审复用预处理后的 `input/report.md`（仅含英文原文与围栏外中文）即可，无需保留原始 `zh` 译文副本。

---

## 7. 实施顺序

代码阶段可按以下可独立验证的小步顺序推进：

1. **步骤 1（站点篇幅计数器与单测）**：修改 `src/lib/report-length.js` 实现有效配对 `zh` 围栏内 Markdown 正文计字；在 `test/report-length.test.js` 补全计字与 `createReportReview` 用例并运行 `node --test test/report-length.test.js` 验证。
2. **步骤 2（执行器预处理、提示词与单测）**：修改 `discuss/worker.py` 新增 `parse_bilingual_fence_pairs` 与 `preprocess_bilingual_report`，接入 `ensure_workdir` 与 `build_prompt`；在 `discuss/test_worker.py` 补全单元测试并运行 `python3 -m unittest discuss/test_worker.py` 与 `node --test test/worker.test.js` 验证。
3. **步骤 3（文档与版本同步及门禁校验）**：更新 `docs/discussion-worker.md` 补充双语报告再审议预处理与计字口径说明；按选定升位档位同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`discuss/worker.py` `VERSION` 及 `docs/discussion-worker.md` 头部版本日期；执行全量 `npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge` 全部通过。
