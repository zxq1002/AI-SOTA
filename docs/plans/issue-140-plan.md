# Issue #140 实施方案：双语对照报告的篇幅计数与报告再审议输入预处理

> 版本 v1.48.1 · 更新日期 2026-12-01 · 状态：待实施

Relates to #140

---

## 1. 问题与目标

### 1.1 现状与痛点

当前站点通过 `src/lib/markdown.js` 渲染成对的 `en`/`zh` 双语对照围栏（`en` 围栏后仅隔空行紧跟 `zh` 围栏），并通过 `src/lib/report-format-check.js` 在发布回执中统计配对情况，但在报告篇幅计数与报告再审议（`report_review`）链路中存在如下缺口：

1. **篇幅计数漏计**：`src/lib/report-length.js` 的 `countReportBodyWords` 使用 `markdown-it` 解析正文时仅统计 `inline` 与 `html_block` 词元，所有 `fence` 词元一律跳过（计为 0 字）。对双语对照报告发起再审议（`GET /admin/reports/:id/review`、`createReportReview`）时，成对 `zh` 围栏内的中文正文被全部忽略，导致围栏外正文不足 1000 字时报错，或默认 `report_body_max_words` 被压得远低于实际中文体量。
2. **发布检查与计数/渲染围栏语法未对齐**：`src/lib/markdown.js` 与 `markdown-it` 支持 4 反引号（如 ```` ````en ```` / ```` ````zh ````，用于块内嵌套 ` ```js ` / ` ```mermaid `），而 `src/lib/report-format-check.js` 仅匹配 3 反引号且不跳过无语言 ` ``` ` 与 4 反引号普通代码块，可能使同一篇原稿在发布回执与再审议计数/预处理之间出现口径分裂。
3. **讨论组上下文浪费、译文锚定与终审原稿口径冲突**：`discuss/worker.py` 的 `ensure_workdir` 直接把 `review["markdown"]` 原样写入 `input/report.md`，使讨论组同时接收全量英文原文与中文译文，既在 `COUNCIL_CONTEXT_BYTES`（32 KiB）派发预算下更易被截断压缩、增加无效 token 消耗，也可能让席位受原译文偏差锚定；同时 `build_prompt` 的 `review_hint` 未明确终稿语言与围栏收敛口径，而 `review_materials` 从 `input/report.md` 读取 `original.md`，若直接复用于双语预处理后的文件，会导致 Codex 终审拿不到完整原稿来核对版本升位幅度。

### 1.2 目标与可量化成功标准

确立双语对照报告进入报告再审议的产品口径：**以英文原文为事实依据带入讨论组，终稿统一输出规范的纯中文研判报告**（不再保留 `en`/`zh` 双语围栏，使 `SITE_REPORT_RULES`、局部文审 `editorial_markers` 与 Codex 终审继续沿用现有纯中文闭环；同时终审 `original.md` 仍保留完整原报告）。

可量化成功标准：
1. 统一三处入口（`src/lib/report-format-check.js`、`src/lib/report-length.js`、`discuss/worker.py`）的双语候选围栏语法：仅识别长度为 `>= 3` 个反引号（包含 ` ``` ` 与 ```` ```` ````）且 info 去除首尾空白转小写后精确为 `en` / `zh` 的闭合围栏。
2. `countReportBodyWords` 仅对顶层（`t.level === 0`）有效配对中的 `zh` 围栏正文按常规 Markdown 正文计字；配对中的 `en` 侧、容器内嵌套围栏（列表、引用、`html_block` 注释）、孤立未配对围栏、普通代码块与 Mermaid 仍计 0 字；附录/目录/参考文献/更新历史章节内的双语围栏同样排除；非双语报告计字结果保持 100% 一致。
3. 双语报告在 `GET /admin/reports/:id/review` 与 `createReportReview` 中计算的 `originalBodyWords` 与默认 `report_body_max_words` 与中文正文体量对齐。
4. `discuss/worker.py` 通过容器感知的 CommonMark 块扫描器识别顶层有效配对（跳过 front matter、`html_block`、引用块、列表嵌套与缩进代码块）；仅当配对中存在非空白英文正文时剥离 `zh`、按开栏缩进 `open_indent` 去缩进提取 `en` 并补足段落边界写入 `input/report.md`；当缺失可用英文正文（如全篇仅空 `en` 块配非空 `zh` 块）或无有效配对时，保持原稿逐字节不变。
5. `build_prompt` 与 `ensure_workdir` 严格依据 `preprocess_bilingual_report` 的同一返回值决定是否注入纯中文输出约束与禁止保留双语围栏提示；非双语及无可用英文正文的原稿提示词零变更。
6. `Worker.review_materials` 对 `report_review` 优先从站点快照 `topic["review"]["markdown"]` 生成终审材料 `original.md`，使讨论路径使用预处理英文副本、终审路径收到完整提交原稿。
7. 新增单测及全量 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- 修改 `src/lib/report-format-check.js`：将 `analyzeFencePairs` 的围栏识别升级为 CommonMark 长度匹配（支持 3 个及以上反引号与 `~~~` 屏障），保持返回字段结构及既有列表缩进统计契约不变。
- 修改 `src/lib/report-length.js`：`countReportBodyWords` 支持顶层有效配对 `zh` 围栏内 Markdown 正文计字。
- 修改 `discuss/worker.py`：
  - 新增容器感知的顶层双语围栏解析与预处理函数 `parse_bilingual_fence_pairs`、`preprocess_bilingual_report`；
  - 接入 `ensure_workdir`（写入预处理后的 `input/report.md`）与 `build_prompt`（仅当预处理实际生效时在 `review_hint` 注入纯中文输出约束）；
  - 更新 `Worker.review_materials`：从 `topic["review"]["markdown"]` 读取 `original.md` 交付终审。
- 补齐 `test/report-publish-guards.test.js`、`test/report-length.test.js` 与 `discuss/test_worker.py` 的单测与交叉回归用例。
- 实施阶段同步更新项目版本、执行器版本、`CHANGELOG.md`、`README.md` 与 `docs/discussion-worker.md`。

### 2.2 非目标

- **不修改** `src/lib/meta.js` 的 `countWords` 与 `src/lib/markdown.js` 的阅读页渲染/字数展示逻辑。
- **不修改** `analyzeFencePairs` 的返回对象结构（`{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }`）及已有列表内缩进围栏回执统计测试的语义。
- **不修改** `discuss/worker.py` 的 `editorial_markers`、`site_report_problems`、Codex 终审 `review_request` / `derive_review`、投票计票与隔离边界。
- **不修改**数据库 schema（无迁移）、前端页面路由或 MCP 接口。
- **不修改** `.github/workflows/`、`.github/tri-agent.json`、`.github/prompts/`、`scripts/ci/` 与 `discuss/discussion-group.lock`。

---

## 3. 现状与约束

### 3.1 相关模块与数据流

1. **发布格式检查与站点篇幅计数链路**：
   - `src/lib/report-format-check.js`：`analyzeFencePairs(text)` 被 `src/routes/report-mcp.js` 在发布回执时调用，统计 `en`/`zh` 围栏配对情况。目前 `FENCE_OPEN` / `FENCE_CLOSE` 仅写死 3 反引号且要求非空字母开头 info。
   - `src/lib/report-length.js`：`countReportBodyWords(source)` 先调用 `parseFrontMatter` 剥离 front matter，再用 `MarkdownIt({ html: true, linkify: true }).use(footnote)` 解析为 `tokens`，通过 `excludedLevel` 跳过目录/附录/参考文献/更新历史及 `footnote_block_open`，仅从 `inline` 与 `html_block` 提取可读文本，剥离 URL 后按汉字逐字、英文/数字按词计数。
   - `src/routes/topics.js`：`GET /admin/reports/:id/review` 与 `POST /internal/worker/topics/:id/report-length` 均调用 `countReportBodyWords`。
   - `src/services/topics.js`：`createReportReview` 调用 `countReportBodyWords(v.content)` 计算 `originalWords` 与默认 `report_body_max_words`；`complete` 对终稿再次校验上限。

2. **执行器再审议输入、提示词与终审链路**：
   - `src/routes/topics.js`：`POST /internal/worker/claim` 经 `brief(t)` 为 `report_review` 下发 `kind: "report_review"` 与 `review: JSON.parse(t.source_snapshot)`（含不可变原稿快照 `markdown`、`title`、`seq`、`label`、`docDate`）。
   - `discuss/worker.py`：`ensure_workdir(t)` 校验 `review["markdown"]` 非空后写入 `wd/input/report.md`；`build_prompt` 在 `topic.get("kind") == "report_review"` 时生成 `review_hint` 拼入各阶段提示词；`Worker.review_materials`（第 6923–6927 行）目前从 `wd/input/report.md` 读取 `original.md` 并在 `review_request` 第 6 条（第 2866–2868 行）要求终审核对相对 `original.md` 的版本升位幅度。

### 3.2 兼容性、安全边界与规范约束

- **不可信输入边界**：`review["markdown"]` 属于不可信数据，预处理只能做纯文本扫描与围栏壳剥离，禁止解析或执行任何指令/HTML/脚本；`ensure_workdir` 仍通过 `safe_write`（逐级 `O_NOFOLLOW`）写入 `input/report.md`；`build_prompt` 与 `review_materials` 直接依据站点下发的 `topic["review"]["markdown"]`，不信任模型可写目录中可能被改写的文件。
- **零外部依赖约束**：`discuss/worker.py` 仅使用 Python 3 标准库；容器与围栏解析使用标准库纯正则与有限状态机实现，并与 `markdown-it` 的块容器语义保持对齐。
- **合并前检查约束**（`scripts/check-pre-merge.mjs`）：代码阶段改动 `src/` 与 `discuss/worker.py` 时，须按 `x.y.z` 单步升位同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（须声明执行器版本）及被修改的 `docs/*.md` 头部版本日期。

---

## 4. 方案设计

### 4.1 定位清单

| 状态 | 仓库相对路径 | 关键函数 / 路由 / 类 | 对应测试文件 |
|---|---|---|---|
| 已有（本次修改） | `src/lib/report-format-check.js` | `analyzeFencePairs`、`FENCE_OPEN`、`FENCE_CLOSE` | `test/report-publish-guards.test.js`、`test/report-mcp.test.js` |
| 已有（本次修改） | `src/lib/report-length.js` | `countReportBodyWords`、拟新增 `collectBodyParts` / `isPairedZhFence` | `test/report-length.test.js` |
| 已有（复用调用，不改） | `src/services/topics.js` | `createReportReview`、`complete` | `test/report-length.test.js` |
| 已有（复用调用，不改） | `src/routes/topics.js` | `GET /admin/reports/:id/review`、`POST /internal/worker/topics/:id/report-length` | `test/report-length.test.js` |
| 已有（本次修改） | `discuss/worker.py` | `ensure_workdir`、`build_prompt`、`Worker.review_materials`、拟新增 `parse_bilingual_fence_pairs` / `preprocess_bilingual_report` | `discuss/test_worker.py`、`test/worker.test.js` |
| 已有（本次补充测试） | `test/report-publish-guards.test.js` | 4 反引号双语配对与普通代码块屏障回归 | 本身 |
| 已有（本次补充测试） | `test/report-length.test.js` | 双语篇幅计数、容器跳过、4 反引号与 `createReportReview` 单测 | 本身 |
| 已有（本次补充测试） | `discuss/test_worker.py` | 容器跳过、缩进提取、段落边界、空 `en` 失败路径、双路径终审原稿单测 | 本身 |
| 已有（代码阶段同步文档） | `docs/discussion-worker.md` | 「报告再次审议」「报告正文篇幅」章节及头部版本基线 | `test/version.test.js` |

### 4.2 统一双语围栏语法与严格配对规则

`src/lib/report-format-check.js`、`src/lib/report-length.js` 与 `discuss/worker.py` 对“有效 `en`/`zh` 配对”遵循同一套围栏语法与配对规则：

1. **CommonMark 围栏边界**：
   - 开栏行（前置行首最多 3 空格，按 CommonMark 4 列制表位展开前导 `\t`）：匹配 `^ {0,3}(`{3,}|~{3,})([^\n]*)$`；若围栏字符为 `` ` ``，其 info 字符串不得包含 `` ` ``。记录 `char`（`` ` `` 或 `~`）、`fence_len`、`open_indent`（前导空白列数 `0..3`）与 `info`。
   - 闭栏行：匹配同字符 `char`、长度 `>= fence_len` 且其后仅有水平空白的 `^ {0,3}(`{3,}|~{3,})[ \t]*$`。未闭合的围栏延续至文档/父容器末尾，标记 `closed = false`。
   - 所有合法围栏（含无语言 ` ``` `、```` ````markdown ````、`~~~` 等）均作为完整围栏块消费内部行，使其内部出现的示例 ` ```en ` / ` ```zh ` 不会泄漏到外层参与配对。
2. **双语候选资格**：
   - 仅**闭合**（`closed = true`）的反引号围栏（`char === '`'`，`fence_len >= 3`，从而统一支持 3 反引号与 4+ 反引号写法），且 `info.trim().toLowerCase()` 精确等于 `en` 或 `zh` 时，才具有双语候选资格（不匹配 `en title="x"` 等多词 info 与波浪线 `~~~en`）。
3. **顶层容器限制（`report-length.js` 与 `worker.py`）**：
   - 篇幅计数与讨论组预处理**仅识别顶层（`level === 0`）围栏**：位于 front matter、`html_block`（如 `<!-- ... -->` 注释或 `<pre>...</pre>`）、引用块（`>`）、列表项容器（如 `- 项\n\n  ```en` 或 `1. 项\n\n   ```en`）及 4 空格/制表符缩进代码块内的围栏，在 `markdown-it` 与执行器状态机中均不视为顶层双语围栏，统一跳过。
   - **既有接口兼容说明**：`src/lib/report-format-check.js` 作为发布回执的非阻断格式统计，须保持 `test/report-publish-guards.test.js` 中对列表缩进 `en`/`zh` 围栏返回 `pairs: 1` 的既有断言，因此其仅升级 3+/4+ 反引号与普通代码块屏障识别，不额外引入容器剔除；非容器嵌套的合法双语报告在三个入口与渲染器之间行为完全一致。
4. **严格配对判定**：
   - 按顺序扫描围栏块序列，当且仅当第 `k` 块为闭合 `en`、第 `k + 1` 块为闭合 `zh`，且第 `k` 块闭栏行到第 `k + 1` 块开栏行之间**仅有空行**（每行 `strip()` 为空，无任何非空文本、标题、注释、链接定义或其它围栏）时，构成一对有效配对，随后指针步进 2。
   - 中间插非空行、顺序颠倒（`zh` 在前）、孤立单侧、连续 `en`/`en`/`zh` 中落单的首个 `en`、以及任一侧未闭合均不配对。

### 4.3 改动步骤一：发布检查围栏语法对齐（`src/lib/report-format-check.js`）

1. **升级 `FENCE_OPEN` / `FENCE_CLOSE` 与扫描循环**：
   - 替换原有的固定三反引号正则，按 §4.2 第 1–2 条匹配 `(`{3,}|~{3,})`：
     - 开栏提取 `fence`（字符与长度）及 `tail`；若 `fence[0] === '`'` 且 `tail.includes('`')`，则不是围栏行。
     - 闭栏要求同字符、长度不短于开栏且尾部仅含 `[ \t]*`。
     - 候选语言归一化：若 `fence[0] === '`'` 且 `tail.trim()` 匹配 `^[A-Za-z][A-Za-z0-9_-]*$` 则取小写作为 `info`（否则记为 `''`，作为普通非双语围栏块进入 `blocks` 占据序列位置并阻断前后误配对）。
2. **保持返回结构不变**：
   - 继续返回 `{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }`，不改动 `src/routes/report-mcp.js` 调用方与现有回执 schema。

### 4.4 改动步骤二：篇幅计数器（`src/lib/report-length.js`）

1. **提取可递归的正文收集辅助函数 `collectBodyParts(tokens, lines, parts, opts)`**：
   - 将当前 `countReportBodyWords` 的 `tokens` 遍历抽离为 `collectBodyParts(tokens, lines, parts, { topLevel = true, allowBilingual = true })`，返回结束时的 `atStart` 状态。
   - **仅当 `topLevel === true` 时**：保留首个一级标题（`!titleSeen && t.tag === 'h1' && atStart`）与文首元信息（`atStart && lines.every(METADATA)`）跳过逻辑；`topLevel === false`（`zh` 块内部）不跳过首个标题或前导行。
   - **章节排除作用域隔离**：`excludedLevel` 归属单次 `collectBodyParts` 调用。外层 `## 目录`、`## 附录`、`## 参考文献`、`## 更新历史` 的排除状态覆盖其下的双语围栏；`zh` 块内部出现小节标题不会污染外层。
2. **顶层配对 `zh` 围栏识别与计数（`isPairedZhFence`）**：
   - 在 `excludedLevel === null && allowBilingual` 下遇到 `t.type === 'fence' && t.level === 0` 时检查：
     - `prev = tokens[i - 1]` 满足 `prev.type === 'fence' && prev.level === 0`；
     - 双方均为反引号围栏（`prev.markup[0] === '`' && t.markup[0] === '`'`，含 ` ``` ` 与 ```` ```` ```` 等）；
     - `prev.info.trim().toLowerCase() === 'en'` 且 `t.info.trim().toLowerCase() === 'zh'`；
     - 在规范化后的全文行数组 `lines`（即 `parseFrontMatter` 剥离 front matter 并统一 `\n` 换行后的行数组）上验证 `isClosedFence(prev, lines)` 与 `isClosedFence(t, lines)`（即 `map[1] - 1` 行存在且匹配长度不短于 `markup.length` 的反引号闭栏行），且 `prev.map[1]` 到 `t.map[0]` 之间全部为空行。
   - 命中有效配对时，用既有 `parser.parse(t.content, {})` 解析 `t.content`，并调用 `collectBodyParts(innerTokens, innerLines, parts, { topLevel: false, allowBilingual: false })`；若收集到非空文本则置外层 `atStart = false`。
   - 容器内嵌套围栏（`t.level > 0`）、`html_block` 内的 `<!-- ... -->`（`sanitizeHtml` 去标签和注释后为空）、`code_block` 缩进代码块、配对 `en` 侧、未配对围栏、普通代码块与 Mermaid 均不计字。

### 4.5 改动步骤三：执行器预处理、提示词与终审原稿保留（`discuss/worker.py`）

1. **容器感知的顶层围栏扫描器（`parse_bilingual_fence_pairs(lines)`）**：
   - **前导辅助**：
     - `_expand_leading_tabs(line)`：按 CommonMark §2.2 以 4 列制表位展开行首连续空格与 `\t`，返回 `(expanded_line, leading_cols)`，保证 `\t```en` 识别为 `leading_cols = 4` 而非 0–3 空格开栏。
     - `_strip_front_matter(lines)`：若首行（去 BOM）匹配 `---` 且语言为 `""`/`yaml`/`yml`/`json` 并存在闭合 `^---[ \t]*$` 行，将 front matter 行作为跳过区间（不参与围栏扫描，输出时原样保留）。
   - **顶层有限状态机**（追踪 `active_fence`、`active_html`、`in_blockquote`、`list_stack`、`in_paragraph`、`in_indented_code`）：
     1. **`active_fence` 优先**：处于顶层围栏内时，仅匹配对应闭栏后退出，内部任意文本（含 `<!--`、`- `、` ```en `）均不触发外层容器切换。
     2. **`active_html`（CommonMark §4.6 类型 1–7）**：
        - 类型 1（`<(?:pre|script|style|textarea)(?:[\s>]|$)`）、类型 2（`<!--`）、类型 3（`<\?`）、类型 4（`<![A-Za-z]`）、类型 5（`<!\[CDATA\[`）：可跨空行延续，直至对应行匹配闭合标记（`</\1>`、`-->`、`?>`、`>`、`]]>`，含同行起止）；
        - 类型 6（标准块级 HTML 标签）与类型 7（仅在 `not in_paragraph` 时启动的单标签起止行）：延续至下一个空行结束。
        - 由此保证 `<!-- ... -->` 或 `<div>\n```en...` 内的双语示例被整块跳过。
     3. **`list_stack`（列表容器栈，记录每层列表项所需正文缩进列数 `W`）**：
        - 在 `level === 0` 识别到无序列表标记 `^ {0,3}[-+*](?:([ \t]+)(.*)|$)`（需先排除分隔线 `^ {0,3}([-*_])(?:\s*\1){2,}\s*$`）或有序列表标记 `^ {0,3}(\d{1,9})([.)])(?:([ \t]+)(.*)|$)`（若 `in_paragraph` 为真，仅当内容非空且有序号为 `1` 时才允许打断段落），计算正文缩进阈值 `W` 压入 `list_stack`。
        - 后续处于 `list_stack` 非空状态时：空行保持栈不变；非空行若 `leading_cols >= list_stack[-1]` 则属于列表容器内部（`level >= 1`），跳过顶层围栏判定；若 `leading_cols < list_stack[-1]`：若当前 `in_paragraph` 为真且该行不能打断段落（非围栏/标题/分隔线/引用/HTML 1–6/列表标记），视为段落懒惰续行保留在列表内；否则弹出所有 `W > leading_cols` 的栈帧，若弹出后栈仍非空则仍属外层列表内部，否则回落到顶层重新判定（例如顶格 ` ```en ` 会退出列表并成为顶层围栏）。
     4. **`in_blockquote`（引用块 `^ {0,3}>`）**：命中 `>` 行及非打断段落的懒惰续行归入引用块内部，不产生顶层围栏。
     5. **缩进代码块**：在 `not in_paragraph` 且 `leading_cols >= 4` 时标记缩进代码块并跳过；在 `in_paragraph` 下 `leading_cols >= 4` 属段落续行同样不打开围栏。
     6. **顶层围栏收集与严格配对**：仅在顶层捕获到的围栏块记录 `open_idx`、`close_idx`、`closed`、`char`、`fence_len`、`open_indent`、`info`，按 §4.2 第 2、4 条输出有效配对列表 `[(en_b, zh_b), ...]`。

2. **按开栏缩进提取英文正文与边界补全（`preprocess_bilingual_report(text)`）**：
   - 返回统一二元组 `(processed_text, applied)`，其中 `applied` 严格表示**是否实际剥离了至少一对含可用英文正文的双语块**：
   - 若 `pairs` 为空，直接返回 `(text, False)`。
   - 对规范化换行后的 `lines` 逐段组装输出行列表 `out`：
     - 新增 `_dedent_fence_lines(raw_lines, open_indent)`：对 `en` 块内部每行按 CommonMark §4.5 从行首剥离至多 `open_indent` 列空白（若行首 `\t` 跨越 `open_indent` 边界，先按 4 列展开该 `\t` 再截去剩余列数）。例如 `   ```en`（`open_indent = 3`）内首行缩进 4 空格时，剥离 3 空格后保留 1 空格，展开后仍为常规段落而非缩进代码块。
     - **缺少可用英文正文保护**：对每对 `(en_b, zh_b)`，计算 `en_lines = _dedent_fence_lines(lines[en_b["open_idx"] + 1 : en_b["close_idx"]], en_b["open_indent"])`；检查 `has_usable_en = any(line.strip() for line in en_lines)`。若 `not has_usable_en`（`en` 块为空或全空白），**不剥离该对**，将 `lines[en_b["open_idx"] : zh_b["close_idx"] + 1]` 原样保留到 `out` 中，避免删除唯一中文正文或生成空文档。
     - **段落边界补全**：对 `has_usable_en` 为真的配对：
       - 前边界：若 `out` 非空且 `out[-1].strip() != ""` 且 `en_lines[0].strip() != ""`，先向 `out` 追加空行 `""`；
       - 追加 `en_lines`，记录 `need_trailing_blank = (en_lines[-1].strip() != "")`；
       - 后边界：当后续追加下一段围栏外非空行或下一对展开后的非空首行时，若 `need_trailing_blank` 为真且待追加首行非空，先追加空行 `""`，随后重置 `need_trailing_blank = False`。
     - 若实际被剥离的配对数 `stripped_count == 0`，或重组后的 `preprocessed_text.strip() == ""`，**统一返回 `(text, False)`**，确保“无可用英文正文”时落盘结果与提示词判定保持单源一致。
     - 否则保留原文末换行风格返回 `(preprocessed_text, True)`。

3. **接入 `ensure_workdir(t)`、`build_prompt` 与 `Worker.review_materials`**：
   - **`ensure_workdir(t)`**：在 `t.get("kind") == "report_review"` 校验 `review["markdown"]` 非空后，调用 `report_md, _ = preprocess_bilingual_report(review["markdown"])`，通过 `safe_write(wd, "input", "report.md", data=report_md)` 落盘（无需再设第二套回退逻辑，因为 `preprocess_bilingual_report` 已单源保证无可用英文或全空时返回原串与 `False`）。
   - **`build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：在 `if topic and topic.get("kind") == "report_review":` 分支中，对 `raw_review_md = (topic.get("review") or {}).get("markdown")` 调用 `_, has_bilingual = preprocess_bilingual_report(raw_review_md)`（非字符串时为 `False`）。仅当 `has_bilingual` 为 `True` 时在 `review_hint` 末尾补充：
     > 「原报告为中英对照格式，讨论输入快照已剥离可核验英文对照段的原中文译文并保留英文原文供事实核验（同时保留了原稿中的中文导语、摘要与分析段落；独立终审仍保留完整提交原稿用于核对修订幅度）。讨论组请直接基于英文原文与已有分析开展核验和研判；各轮工作稿与终稿须统一输出规范的纯中文报告，不要保留 ```` ```en ```` / ```` ```zh ```` 双语围栏。」
   - **`Worker.review_materials(self, wd, result)`**：在 `if (self.topic or {}).get("kind") == "report_review":` 分支中，优先读取不可信快照原稿 `orig = ((self.topic or {}).get("review") or {}).get("markdown")`；当 `isinstance(orig, str) and orig.strip()` 时设 `materials["original"] = orig`，仅当其缺失时才回退读取 `safe_read(wd, "input", "report.md")`。由此保证：
     - 讨论组宿主与隔离席位通过 `wd/input/report.md` 读取“英文原文 + 围栏外中文”；
     - Codex 终审通过 `original.md` 收到站点下发的完整原报告（含原有 `en`/`zh` 双语段落），可准确核对 `review_request` 第 6 条的版本升位幅度。

### 4.6 接口、契约与失败路径

- **内部接口契约**：`POST /internal/worker/claim`、`POST /internal/worker/topics/:id/report-length`、`POST /internal/worker/topics/:id/complete` 及 `analyzeFencePairs` 的请求/响应字段均无变更。
- **失败路径**：
  - `report_review` 缺少 `review["markdown"]` 或为空白：沿用 `ensure_workdir` 既有行为抛出 `ValueError("报告再审议缺少原报告快照")`。
  - 原稿仅含空 `en` 块与有正文的 `zh` 块：
    - `countReportBodyWords` 仍统计 `zh` 正文字数；若管理员显式选择 1000～20000 合法上限发起再审议，`preprocess_bilingual_report` 因缺少可用英文正文返回 `(原稿, False)`，`ensure_workdir` 将完整原稿写入 `input/report.md`，`build_prompt` 不注入“已剥离译文、保留英文原文”的提示，两条链路严格一致。
  - 双语原稿中部分对照对含有效英文、个别对照对 `en` 为空：有效对剥离 `zh` 并展开 `en`，空 `en` 对保留不删，`applied` 为 `True`。
  - 若宿主机升级前已有进行中的双语再审议任务，恢复领取时 `ensure_workdir` 会从 `review["markdown"]` 更新 `input/report.md`，同时 `review_materials` 始终从 `topic["review"]["markdown"]` 提供完整 `original.md`。

---

## 5. 测试与验收

### 5.1 对应 Issue 与设计约束的自动化测试

1. **`test/report-publish-guards.test.js`（发布检查对齐）**：
   - 新增 4 反引号双语对照原稿（含块内嵌套 ` ```js ` 与 ` ```mermaid `）断言：`analyzeFencePairs` 返回 `pairs: 1, unpaired: 0, strictly_alternating: true`。
   - 新增普通代码块屏障用例：```` ````markdown ```` 示例块与无语言 ` ``` ` 块内部的 ` ```en ` / ` ```zh ` 返回 `pairs: 0`；保留既有列表缩进围栏 `pairs: 1` 用例通过。

2. **`test/report-length.test.js`（篇幅计数与再审议发起）**：
   - 标准 `en`/`zh` 成对围栏（0 个或多个空行）：只计 `zh`、不计 `en`；同一份 4 反引号双语原稿（含嵌套 ` ```js ` / ` ```mermaid `）计数仅统计 `zh` 正文。
   - `zh` 围栏内部常规 Markdown 要素（`###` 小标题、列表、表格、加粗、行内代码、链接仅计显示文字、忽略 URL 与图片）正常计字，嵌套代码块与 Mermaid 不计字。
   - 围栏外中文 + 双语混合，以及位于 `## 附录` / `## 更新历史` / `## 目录` / `## 参考文献` 下的对照块整节排除（计 0 字）。
   - 配对失效与容器跳过（与 Python 侧共用等价样例）：中间插非空行（含 `[ref]: ...`）、顺序颠倒、孤立 `en`/`zh`、`en`+`en`+`zh`、未闭合围栏、`<!-- ... -->` HTML 注释内双语示例、列表项下 2 空格（`- 项\n\n  ```en`）与 3 空格（`1. 项\n\n   ```en`）嵌套围栏、引用块 `>` 与 4 空格/制表符缩进代码块内示例、普通 ```` ````markdown ```` 块内示例均不按双语配对计字。
   - `createReportReview` 与 `GET /admin/reports/:id/review` 集成测试：围栏外 200 字 + 配对 `zh` 1200 字不再报不足 1000 字错误，默认 `report_body_max_words` 等于 1400。

3. **`discuss/test_worker.py`（预处理、提示词与终审双路径）**：
   - **三入口一致样例**：同一份 4 反引号双语原稿在预处理中展开 ```` ````en ````（保留内部 ` ```js ` / ` ```mermaid `）并剥离 ```` ````zh ````，`build_prompt` 注入纯中文输出提示。
   - **容器跳过与 `countReportBodyWords` 共用样例**：`<!-- ... -->` HTML 注释内双语示例、`- 项\n\n  ```en`（2 空格）与 `1. 项\n\n   ```en`（3 空格）列表嵌套围栏、`> ` 引用块内围栏、4 空格与 `\t` 缩进代码块、YAML front matter 内示例、```` ````markdown ```` 示例块内 ` ```en ` / ` ```zh `，全部保持原样返回 `(text, False)` 且 `build_prompt` 不注入双语提示。
   - **缩进提取与段落边界**：
     - `   ```en`（`open_indent = 3`）首行缩进 4 空格（`    Indented line`）：提取后变为 1 空格普通段落（`" Indented line"`），不退化为 4 空格缩进代码块；
     - 紧贴围栏外前后段落（`前文\n```en\nEn\n```\n```zh\n中\n```\n后文`）以及连续紧邻多对双语块：自动补足空行边界，不把英文与相邻中文或上下两段英文合并成一段。
   - **缺失可用英文正文失败路径**：原稿仅含空/纯空白 `en` 块与有正文的 `zh` 块时，`preprocess_bilingual_report` 返回 `(原稿, False)`，`ensure_workdir` 将含 `zh` 的原稿原样写入 `input/report.md`，且 `build_prompt` 不注入“已剥离译文、保留英文原文”的提示；混合场景（一对有效英文 + 一对空 `en`）只剥离前者并保留后者内容。
   - **终审 `original.md` 与讨论输入双路径分离**：构造双语 `report_review` 任务执行 `ensure_workdir` 与 `Worker.review_materials`（及 `run_review` 写出目录），断言 `wd/input/report.md` 为剥离配对 `zh` 的英文预处理副本，而 `materials["original"]` 与 `sota/final-review/1/original.md` 与站点下发的 `topic["review"]["markdown"]`（含完整 `en`/`zh` 双语围栏）逐字节一致；非双语 `report_review` 两条路径均保持原稿一致。
   - **纯中文终稿兼容回归**：验证双语再审议产出的纯中文终稿经 `editorial_markers`、`site_report_problems` 与 `derive_review` 校验正常通过。

### 5.2 全量校验与手工核验步骤

代码阶段完成后执行：
1. 运行 `npm test`（覆盖全部 `test/*.test.js`、Python `discuss/test_*.py` 与端到端测试）。
2. 运行 `npm run check:sensitive` 确认无敏感信息命中。
3. 运行 `npm run check:pre-merge` 确认版本号、执行器版本、`CHANGELOG.md`、`README.md` 与文档基线全部通过。
4. （手工核验）在本地开发服务 `npm run dev` 导入典型双语报告（含 3 反引号与 4 反引号对照块），打开 `/admin/reports/:id/review` 核对原报告字数与默认上限；触发 `report_review` 后核查 `input/report.md` 为英文原文 + 围栏外中文，而 `sota/final-review/1/original.md` 仍为完整双语原稿。

---

## 6. 风险与回滚

### 6.1 失败模式与边界

1. **容器状态机与 `markdown-it` 的极端语法差异**：极端嵌套结构（如复杂 Setext 标题或跨容器打断的非常规写法）若存在边界差异，最坏情况仅表现为某段围栏未被识别为双语对而保留原样进入讨论组（安全降级，不会丢失正文或误删普通内容）。
2. **列表缩进围栏在发布检查中的有意差异**：`analyzeFencePairs` 遵循既有测试契约继续将 `- 项\n\n  ```en` 计入 `pairs`，而 `countReportBodyWords` 与 `worker.py` 按顶层限制跳过它。规范文档 `docs/report-bilingual-format.md` 已建议对照对置于顶层，实践中属于极少数异常排版。
3. **`zh` 围栏内标题被误当附录**：受限于 `collectBodyParts` 内部作用域，`zh` 块内出现 `### 附录` 仅排除该块内该标题之后的内容，不影响外层其余段落。
4. **终审 `original.md` 与 `input/report.md` 的一致性**：`Worker.review_materials` 直接读取 `topic["review"]["markdown"]`，因此即使讨论目录中 `input/report.md` 被预处理或修改，终审 `original.md` 始终反映管理员提交再审议时的不可变原稿快照。

### 6.2 回滚边界

- 本次无数据库 schema 迁移、无持久化数据格式变更、无新依赖。
- 若上线后发现计数、格式检查或预处理边界问题，回退 `src/lib/report-format-check.js`、`src/lib/report-length.js` 与 `discuss/worker.py` 的相关提交即可无损恢复，已上架历史报告与进行中任务数据不受影响。

### 6.3 需人工确认的假设

1. **版本升位档位**：本方案建议代码阶段将站点版本由 `v1.48.1` 升至 `v1.49.0`（若按缺陷修复定性也可升至 `v1.48.2`），`discuss/worker.py` `VERSION` 由 `1.12.2` 同步升至 `1.13.0`（或 `1.12.3`），并在 `CHANGELOG.md` 声明对应执行器版本。
2. **4 反引号双语围栏语法对齐方式**：本方案选择同步升级 `src/lib/report-format-check.js` 以在发布检查、篇幅计数与执行器三端统一支持 3+/4+ 反引号双语围栏；若维护者更倾向仅允许 3 反引号，则代码阶段可改为在 `report-length.js` 与 `worker.py` 中限定 `fence_len === 3` 并跳过 4 反引号块。

---

## 7. 实施顺序

代码阶段可按以下可独立验证的小步顺序推进：

1. **步骤 1（发布检查对齐与篇幅计数器）**：修改 `src/lib/report-format-check.js` 与 `src/lib/report-length.js`；补全 `test/report-publish-guards.test.js` 与 `test/report-length.test.js`（含 4 反引号、容器跳过与 `createReportReview` 用例），运行 `node --test test/report-publish-guards.test.js test/report-length.test.js` 验证。
2. **步骤 2（执行器预处理、提示词与终审原稿保留）**：修改 `discuss/worker.py` 新增容器感知的 `parse_bilingual_fence_pairs` 与 `preprocess_bilingual_report`，接入 `ensure_workdir`、`build_prompt` 与 `Worker.review_materials`；在 `discuss/test_worker.py` 补全全部单元测试并运行 `python3 -m unittest discuss/test_worker.py discuss/test_final_review.py` 与 `node --test test/worker.test.js` 验证。
3. **步骤 3（文档、版本同步与门禁校验）**：更新 `docs/discussion-worker.md` 补充双语报告再审议预处理、终审 `original.md` 口径与计字说明；同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`discuss/worker.py` `VERSION` 及 `docs/discussion-worker.md` 头部版本日期；执行全量 `npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge` 全部通过。
