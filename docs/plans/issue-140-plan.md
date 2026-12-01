# Issue #140 实施方案：双语对照报告的篇幅计数与报告再审议输入预处理

> 版本 v1.48.1 · 更新日期 2026-12-01 · 状态：待实施

Relates to #140

---

## 1. 问题与目标

### 1.1 问题分析

站点已通过 [src/lib/markdown.js](../../src/lib/markdown.js) 渲染成对的 `en`/`zh` 双语对照围栏，并通过 [src/lib/report-format-check.js](../../src/lib/report-format-check.js) 在发布回执中统计配对数量，但篇幅计数器与报告再审议（`report_review`）链路存在以下缺口：

1. **篇幅计数漏计**：`src/lib/report-length.js` 的 `countReportBodyWords` 使用 `markdown-it` 解析正文时仅累计 `inline` 与 `html_block` token，所有 `en`/`zh` 围栏一律按 `fence` 计为 `0` 字。发起报告再审议时，以双语围栏为主体的报告会因围栏外正文不足 `1000` 字被拒，或 `report_body_max_words` 默认值被压低。
2. **讨论组上下文浪费与译文锚定**：`discuss/worker.py` 在 `report_review` 中将完整双语原稿直接写入 `input/report.md`，既让原稿在 `COUNCIL_CONTEXT_BYTES`（32 KiB）预算下更易被截断压缩、增加无效 token 消耗，也使各席位容易受既有中文译文表述锚定，且提示词未告知终稿应输出纯中文、不再保留双语围栏。

### 1.2 终态目标

1. **统一单一真源配对口径**：抽离共享模块 `src/lib/bilingual-fences.js`，以站点 `markdown-it` 块级解析作为唯一真源判定合法双语对照配对，统一服务于发布格式检查、篇幅计数与再审议预处理。
2. **篇幅计数对齐中文阅读体量**：`countReportBodyWords` 对有效配对中的 `zh` 围栏正文按常规 Markdown 递归计字；配对中的 `en` 围栏、未配对 `en`/`zh`、普通代码块与 Mermaid 仍计 `0` 字。
3. **讨论组入组留英文、终稿出中文**：
   - `report_review` 领取任务（`POST /internal/worker/claim`）时由站点执行双语预处理并随只读响应下发结果；
   - 仅剥离安全可展开配对的 `zh` 围栏并展开 `en` 原文正文（完整保留围栏外中文导语、摘要、分析段落与合法 Front Matter）；存在语法歧义或 `en` 内容为空时保守保留原配对；
   - `discuss/worker.py` 据此写入 `input/report.md`，按「非双语 / 已剥离 / 保守保留」三态注入准确提示词，终稿统一输出无 `en`/`zh` 双语围栏的纯中文研判报告；
   - `GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 不变，Codex 终审继续以完整未剥离原稿作为 `original.md`；非双语报告行为零变更。

---

## 2. 范围与非目标

### 2.1 变更文件清单

| 模块 / 文件 | 改动内容 | 对应职责 |
|---|---|---|
| `src/lib/bilingual-fences.js`（新增） | 导出 `splitFrontMatterRaw`、`findBilingualPairs`、`analyzeFencePairs`、`preprocessBilingualForReview` | 站点侧基于 `markdown-it` 的单一真源解析、配对识别、格式统计与再审议预处理 |
| `src/lib/report-format-check.js`（修改） | `analyzeFencePairs` 委托 `src/lib/bilingual-fences.js` 实现 | 与渲染器/`report-length` 对齐反引号、闭合与容器边界判定，保持原返回契约 |
| `src/lib/report-length.js`（修改） | 调整 `countReportBodyWords`，抽取 `collectBodyParts` 递归统计配对 `zh` 正文 | 有效配对内仅计 `zh` 字数，`en` 与未配对围栏计 `0` 字 |
| `src/routes/topics.js`（修改） | 在 `POST /internal/worker/claim` 返回体中对 `report_review` 附加 `topic.review.bilingual` | 只读下发预处理结果；`GET /internal/worker/topics/:id` 与持久化状态不变 |
| `discuss/worker.py`（修改） | 新增 `resolve_bilingual_review`；接入 `ensure_workdir`、`build_prompt`、`Worker.review_materials` | Fail-Safe 消费站点下发字段、落盘、三态提示词拼接与终审原稿兜底 |
| `test/bilingual-fences.test.js`（新增） | 覆盖配对判定、空白间隔、CRLF/Front Matter 保真、安全展开与保守回退 | 保障核心模块边界精确无回归 |
| `test/report-length.test.js`（更新） | 新增双语配对计字、排除章节嵌套、Type-7 HTML 块等单测 | 验证篇幅计数口径与边界一致性 |
| `test/report-publish-guards.test.js`（更新） | 保留既有断言，补充跨行引用定义/未闭合围栏/波浪号围栏等契约测试 | 验证发布格式检查兼容升级 |
| `test/report-review.test.js`（更新） | 验证 `claim` 附带 `review.bilingual` 且 `GET /internal/worker/topics/:id` 与 `source_snapshot` 不变 | 验证站点路由只读附加与测试快照零破坏 |
| `discuss/test_worker.py`（更新） | 覆盖 `resolve_bilingual_review` 合法/缺失/非法输入、`ensure_workdir`、`build_prompt` 三分支与 `review_materials` | 验证执行器薄消费逻辑与 Fail-Safe 降级 |

### 2.2 非目标

- 不修改 `src/lib/markdown.js` 渲染规则，不递增 `RENDER_VERSION`，不对历史已发布报告触发重渲染。
- 不修改 SQLite 表结构、`source_snapshot` 持久化内容与报告发布流程。
- 不修改站点纯中文成文规则 `SITE_REPORT_RULES`、局部文审 `editorial_markers` 或 Codex 终审脚本。
- 不在 `discuss/worker.py` 中维护第二套 CommonMark 或 YAML Front Matter 解析器。

---

## 3. 现状与约束

1. **站点单一真源约束**：站点与测试环境已固化 `markdown-it`、`markdown-it-footnote`、`sanitize-html` 与 `src/lib/front-matter.js`（`parseFrontMatter`），且站点已存在由执行器调用的 `POST /internal/worker/topics/:id/report-length` 委托模式。将双语识别与安全展开收口在 Node.js，可彻底避免 Python 与 JS 对 CommonMark（多行链接引用定义、Type 1–7 HTML 块、嵌套引用/列表容器、Setext 标题、反引号长度匹配等）的解析漂移。
2. **既有接口契约约束**：
   - `test/report-review.test.js` 对 `GET /internal/worker/topics/:id` 的返回体断言 `assert.deepEqual(info.json().topic.review, snapshot)`，因此新增只读字段 `bilingual` 仅附加于 `POST /internal/worker/claim` 响应体的 `topic.review` 浅拷贝中，`GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 均保持原样。
   - `Worker.review_materials` 在生成 `materials["original"]` 时须优先读取 `self.topic["review"]["markdown"]`，避免讨论组输入剥离 `zh` 后影响 Codex 终审对照原稿检查版本递增与内容修订。
3. **滚动升级与容错约束**：
   - 老执行器读取新站点响应时自动忽略未识别的 `topic.review.bilingual` 字段；
   - 新执行器连接老站点或遭遇结构异常数据时，通过 `resolve_bilingual_review` 的 Fail-Safe 校验回退为 `(review["markdown"], False, False)`，按既有完整原稿路径安全执行。

---

## 4. 方案设计

```mermaid
flowchart LR
  A["report_review 原稿<br/>(topic.source_snapshot)"] --> B["POST /internal/worker/claim<br/>src/routes/topics.js"]
  B --> C["preprocessBilingualForReview<br/>src/lib/bilingual-fences.js"]
  C --> D["markdown-it + footnote + parseFrontMatter"]
  D --> E{"安全展开校验<br/>verifySafeReplace"}
  E -->|"通过且 en 非空"| F["剥离 paired zh<br/>保留容器前缀展开 en"]
  E -->|"任一不通过或 en 空"| G["保守保留原配对"]
  F --> H["review.bilingual<br/>{markdown, detected, stripped, ...}"]
  G --> H
  H --> I["worker.py<br/>resolve_bilingual_review"]
  I -->|"stripped=true"| J["input/report.md 写入预处理稿<br/>prompt 声明已留 en 删 zh 须出纯中文"]
  I -->|"detected=true, stripped=false"| K["input/report.md 写入完整原稿<br/>prompt 声明保留全文并须出纯中文"]
  I -->|"detected=false / 降级"| L["input/report.md 写入原稿<br/>沿用原版 review_hint"]
  A --> M["Worker.review_materials<br/>materials.original"]
```

### 4.1 共享解析与严格配对规约（`src/lib/bilingual-fences.js`）

#### 1) 解析器实例与 Front Matter 切分

- 模块内置默认解析器：`new MarkdownIt({ html: true, linkify: true }).use(footnote)`（与 `src/lib/report-length.js` 及 `src/lib/markdown.js` 块级文法一致）。`findBilingualPairs(bodyNorm, md = defaultMd)` 允许调用方传入自有 `MarkdownIt` 实例（确保 `countReportBodyWords` 使用其自身的 `parser`）。
- 导出 `splitFrontMatterRaw(source)`：
  - 调用 `parseFrontMatter(String(source || ''))`；
  - 若 `hasFrontMatter === false`（包括无 Front Matter、未闭合分隔符或非法 YAML），返回 `{ prefix: '', body: source, hasFrontMatter: false }`；
  - 若 `hasFrontMatter === true`，先通过将原串 `\r\n?` 规范化为 `\n` 后减去 `fm.body.length` 得到规范化前缀行数 `fmLineCount`，再在原始 `source` 中按实际 `\r\n` / `\r` / `\n` 扫描 `fmLineCount` 个换行返回 `{ prefix: source.slice(0, pos), body: source.slice(pos), hasFrontMatter: true }`，保证 Front Matter 字节及原始换行零失真。

#### 2) 围栏与严格配对判定

给定经 `\r\n? -> \n` 规范化且末尾保证含 `\n` 的正文 `padded`（及行数组 `lines = padded.split('\n')`）和 `tokens = md.parse(padded, {})`：

1. **合法反引号围栏识别**：`isBacktickFence(t)` 要求 `t?.type === 'fence' && typeof t.markup === 'string' && t.markup.length >= 3 && t.markup[0] === '`'`。波浪号围栏（`~~~`）与 4 空格缩进代码块不参与配对。语言标识 `fenceLang(t) = (t.info || '').trim().split(/\s+/)[0].toLowerCase()`（与 `src/lib/markdown.js` 渲染器一致）。
2. **精确闭合判定**：`isClosedFence(t, lines)` 要求 `Boolean(t?.map)`，设 `contentLines = t.content === '' ? 0 : t.content.split('\n').length - 1`，当且仅当 `(t.map[1] - t.map[0]) === contentLines + 2 && t.map[1] <= lines.length` 为已闭合。该判定由 `markdown-it` 行映射直接保证：未闭合至 EOF 或因外层引用块/列表提前退栈截断的围栏 `end - start` 严格等于 `contentLines + 1`，自动判为未闭合。
3. **相邻配对规则**：按序扫描 `tokens`（`i` 从 `0` 到 `tokens.length - 2`），当同时满足以下条件时，`tokens[i]` 与 `tokens[i + 1]` 组成一对 `{ enIdx: i, zhIdx: i + 1, en, zh }` 并跳过 `zh`（`i++`）：
   - `isBacktickFence(en) && isBacktickFence(zh)`；
   - `fenceLang(en) === 'en' && fenceLang(zh) === 'zh'`；
   - `en.level === zh.level`（同容器层级）；
   - `isClosedFence(en, lines) && isClosedFence(zh, lines)`；
   - **容器空白间隔**：对所有原始行号 `ln ∈ [en.map[1], zh.map[0])`，`isContainerBlankLine(lines[ln])`（即 `/^[ \t>]*$/`）均为真。由此：
     - 普通空行 `""`、引用空行 `>`、`>  >`、`    >  >` 均允许；
     - `U+00A0`、正文行、链接引用定义 `[ref]: /url`、脚注定义 `[^a]: ...` 均因不匹配 `/^[ \t>]*$/` 被拒绝。

> 说明：因配对判定完全由 `markdown-it` 产出 token 与源码行范围决定，多行链接引用定义（如 4 行 `[一\n二\n三\n四]: /ref`）引发的 Type-7 HTML 块、外层 4 反引号代码块内嵌示例、嵌套引用/列表容器内双语块均与页面渲染器 100% 同源一致，无手工模拟遗漏风险。

### 4.2 发布格式检查对齐（`src/lib/report-format-check.js`）

导出接口 `analyzeFencePairs(text)` 保持返回结构 `{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }` 不变，内部委托 `src/lib/bilingual-fences.js` 实现：

1. 使用 `parseFrontMatter` 剥离合法 Front Matter，仅对正文调用 `findBilingualPairs`；
2. 统计正文中全部反引号 `en` 围栏总数 `en_fences` 与 `zh` 围栏总数 `zh_fences`（未闭合围栏计入总次数并计入 `unpaired`，不进入 `pairs`）；
3. `pairs = result.pairs.length`，`unpaired = en_fences + zh_fences - pairs * 2`，`strictly_alternating = pairs > 0 && pairs * 2 === en_fences + zh_fences`。

### 4.3 篇幅计数改造（`src/lib/report-length.js`）

`countReportBodyWords(markdown)` 沿用现有标题跳过、`METADATA` 跳过、`## 附录`/`## 更新历史` 排除章节过滤及 `Han + Latin` 词数计算，新增双语 `zh` 递归计字逻辑：

1. 经 `parseFrontMatter(markdown)` 取正文并规范化换行；仅顶层调用 `findBilingualPairs(bodyNorm, parser)` 得到 `pairedEnIdx`（`Set<number>`）与 `enToZhIdx`（`Map<number, number>`，方便在遇到成对位置时精确跳过 `en` 并计入 `zh`）。
2. 抽取内部辅助函数 `collectBodyParts(tokens, { allowBilingualPairs, atStart, pairedEnIdx, pairedZhIdx })`：
   - 保持现有 `excludedLevel` 逻辑：当外层处于排除章节（`excludedLevel !== null`）时，整段内的任何 token（包括双语配对 `zh`）一并跳过；
   - 遇到 `t.type === 'fence'` 且当前未被外层排除：
     - 若 `allowBilingualPairs && pairedEnIdx.has(idx)`：跳过 `en`（不改变 `atStart`）；
     - 若 `allowBilingualPairs && pairedZhIdx.has(idx)`：对 `t.content` 调用 `parser.parse(t.content, {})` 递归运行 `collectBodyParts(innerTokens, { allowBilingualPairs: false, atStart: false })`（块内 `excludedLevel` 为局部变量，仅作用于块内自身小节，不泄露到外层；块内普通代码块与 Mermaid 仍计 `0` 字；若递归收集到非空文本，将外层 `atStart` 置为 `false`）；
     - 其他所有 `fence`（未配对 `en`/`zh`、嵌套双语、普通代码块、Mermaid）：计 `0` 字；
   - 保持顶层 `inline` 与 `html_block` 处理不变：`html_block` 继续通过 `sanitizeHtml(t.content, { allowedTags: [], allowedAttributes: {} })` 提取可见文本并计字（避免与既有多行引用定义 + Type-7 HTML 块的行为冲突）。

### 4.4 讨论组输入预处理与安全展开校验（`preprocessBilingualForReview`）

导出函数 `preprocessBilingualForReview(source)` 返回：

```js
{
  markdown,       // 预处理后的文本；当 stripped === false 时逐字节严格等于 source
  detected,       // boolean: pairs > 0
  stripped,       // boolean: strippedPairs > 0
  pairs,          // number: 合法严格双语配对总数
  strippedPairs,  // number: 成功展开 en 并剥离 zh 的配对数
  preservedPairs, // number: 因 en 为空或结构安全校验未通过而保守保留的配对数
}
```

满足不变量：`detected === (pairs > 0)`、`stripped === (strippedPairs > 0)`、`strippedPairs + preservedPairs === pairs`。

#### 处理流程与保真细节

1. **原始行拆分**：由 `splitFrontMatterRaw(source)` 分离 `prefix` 与 `body`；将 `body` 按正则拆分为物理行记录 `{ text, eol }`（保留 `\r\n` / `\r` / `\n` / 末行无换行状态）。仅 `strippedPairs > 0` 时从行记录重建 `body`，未触及行保持原换行与字符不变；`strippedPairs === 0` 直接返回原 `source`。
2. **逆序逐对校验与替换**：按 `pairs` 从后向前逐对处理。每当某对通过安全校验并被替换为展开行（新增行的 `eol` 采用被替换区块主换行风格）后，立即基于最新工作文本重新运行 `findBilingualPairs` 获取最新 `origTokens` 与行号（前序配对位于替换区上方，其行号未受下游替换影响；同时已展开的后置配对结构可真实参与前置配对的上下文重解析校验）。
3. **空英文保护**：若 `en.content.trim() === ''`，直接判定不可安全展开（`preservedPairs++`），保留原双语配对，避免生成空行导致原本独立的 `en`/`zh` 意图丢失。
4. **容器前缀重建（`extractContainerPrefix`）**：
   - 取 `en` 开栏行中首个 `` ` `` 之前的原始前缀 `raw`；
   - 若 `raw` 结尾匹配列表项标记 `/^(.*?)([-+*]|\d{1,9}[.)])([ \t]+)$/`（如 `- ```en `）：
     - `firstLinePrefix = raw`（首行沿用列表标记开启当前列表项）；
     - `contPrefix = match[1] + ' '.repeat(match[2].length + match[3].length)`（后续行按标记+空白宽度缩进对齐）；
     - `hasListMarker = true`；
   - 否则 `firstLinePrefix = contPrefix = raw`，`hasListMarker = false`。
   - 展开行构建：将 `en.content` 末尾单个 `\n` 剥除后逐行映射，首行加 `firstLinePrefix`，后续非空行加 `contPrefix`，后续空行输出 `contPrefix.trimEnd()`（保留引用块 `>` 符号、清理纯空格缩进行尾空白）。
5. **隔离空行候选策略**：设 `blankLine = contPrefix.trimEnd() || ''`；根据前驱/后继行是否非容器空行设置 `needPre = !hasListMarker && enStart > 0 && !isContainerBlankLine(prevLine)`、`needPost = zhEnd < lines.length && !isContainerBlankLine(nextLine)`。先尝试 `{ pre: needPre, post: needPost }`；若 `needPre || needPost` 且首候选校验未通过，再回退尝试 `{ pre: false, post: false }`。
6. **基于真实 `markdown-it` 的 4 重安全校验（`verifySafeReplace`）**：
   构造候选文本 `candStr` 并执行 `candTokens = md.parse(candStr, {})`，设替换行数为 `inserted.length`，行偏移 `delta = inserted.length - (zhEnd - enStart)`、`candContentStart = enStart + (pre ? 1 : 0)`、`candAfterStart = zhEnd + delta`：
   - **前置结构不变**：`candTokens.slice(0, enIdx)` 与 `origTokens.slice(0, enIdx)` 长度相同，逐个匹配 `(type, tag, level)` 与 `map[0]`，且所有原 `a.map[1] <= enStart` 的 token 满足 `b.map[1] <= candContentStart`（拦截前置段落被 Setext 线合并、前置列表意外吞并展开正文等情形）；
   - **后置结构不变**：`candTokens` 尾部 `origAfter.length` 个 token 与 `origTokens.slice(zhIdx + 1)` 逐个匹配 `(type, tag, level)`，且所有原 `a.map[0] >= zhEnd` 的 token 满足 `b.map[0] === a.map[0] + delta`（拦截展开末尾列表/缩进吞并后续中文分析）；
   - **替换区内结构闭合**：替换切片 `candTokens.slice(enIdx, suffixStart)` 非空、首 token `level === en.level`、所有 token `level >= en.level` 且 `map[1] <= candAfterStart`、不包含未闭合 `fence`（`!isClosedFence`）或延伸至 EOF 的未闭合 CommonMark Type 1–5 `html_block`（`<pre|script|style|textarea>`、`<!--`、`<?`、`<!A`、`<![CDATA[`）；
   - **EOF 哨兵校验**：当 `zhEnd === workingLines.length` 时，在候选文末附加 `\n\nSENTINEL_PARAGRAPH\n` 重解析，验证末尾段落 token 仍位于顶层 `level === 0` 且内容为 `SENTINEL_PARAGRAPH`（防止末尾未闭合块或缩进列表吞并下游续写）。

> 四项校验任一未满足即拒绝当前尝试；所有候选均未通过则保守保留原配对（`preservedPairs++`），保证展开结果结构零污染。

### 4.5 站点下发与执行器消费（`src/routes/topics.js`、`discuss/worker.py`）

1. **`src/routes/topics.js`**：
   - 在 `POST /internal/worker/claim` 路由返回构造前，仅当 `res.topic.kind === 'report_review'` 且 `briefTopic.review && typeof briefTopic.review.markdown === 'string'` 时，生成浅拷贝：
     ```js
     briefTopic.review = {
       ...briefTopic.review,
       bilingual: preprocessBilingualForReview(briefTopic.review.markdown),
     };
     ```
   - `GET /internal/worker/topics/:id`、数据库 `topics.source_snapshot` 与 `brief()` 函数均不修改。
2. **`discuss/worker.py`**：
   - 新增纯函数 `resolve_bilingual_review(review)`：
     - 输入为 `review`（`dict` 或 `None`），若不存在合法 `markdown` 字符串返回 `("", False, False)`；
     - 校验 `bi = review.get("bilingual")` 是否为 `dict`、`bi.get("markdown")` 是否为非空 `str`、`type(bi.get("detected")) is bool`、`type(bi.get("stripped")) is bool`，且 `not bi["stripped"] or bi["detected"]`；
     - 校验通过时：若 `bi["stripped"]` 为真返回 `(bi["markdown"], True, True)`；否则返回 `(review["markdown"], bi["detected"], False)`；
     - 任一校验失败（如老版本站点未下发 `bilingual` 或字段损坏）Fail-Safe 返回 `(review["markdown"], False, False)`。
   - **`ensure_workdir(t)`**：调用 `discussion_md, _, _ = resolve_bilingual_review(review)`，将 `discussion_md` 写入 `input/report.md`。
   - **`build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：当 `topic.get("kind") == "report_review"` 时调用 `_, has_bilingual, stripped = resolve_bilingual_review(topic.get("review"))` 驱动三分支提示词：
     - **非双语（`not has_bilingual`）**：`review_hint` 与现有一字不差；
     - **已剥离双语（`has_bilingual and stripped`）**：将首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 替换为 `"提交时的原报告经双语预处理后的讨论输入见 {rel}/input/report.md（已剥离成对的 \`\`\`zh 译文围栏，保留英文原文正文与围栏外中文内容）。"`，并附加约束：「请以保留的英文原文为事实与数据核验依据，终稿须统一输出规范的纯中文研判报告，不要保留 ` ```en ` / ` ```zh ` 双语对照围栏。」；
     - **检测到双语但保守保留（`has_bilingual and not stripped`）**：保持首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 不变（不虚报已剥离），附加约束：「原报告包含双语对照围栏，因结构安全保护已在输入中完整保留双语内容；请以英文原文为事实与数据核验依据，终稿须统一输出规范的纯中文研判报告，不要保留 ` ```en ` / ` ```zh ` 双语对照围栏。」
   - **`Worker.review_materials(self, wd, result)`**：对 `report_review` 优先取 `(self.topic.get("review") or {}).get("markdown")`（仅当为非空字符串时）写入 `materials["original"]`，缺失时回退 `safe_read(wd, "input", "report.md")`。

---

## 5. 测试与验收

### 5.1 单元测试矩阵

| 测试文件 | 核心验收用例 | 预期结果 |
|---|---|---|
| `test/bilingual-fences.test.js` | 标准 `en`/`zh` 配对、相邻无空行、嵌套引用 `>  >` 空行、列表首行 `- \`\`\`en `、文末 `- Fact` 结尾 | 全部准确识别配对并安全展开 `en`、剥离 `zh`，保留容器前缀与围栏外中文 |
| `test/bilingual-fences.test.js` | 4 行链接引用定义 `[一\n二\n三\n四]: /ref` + `<custom>` Type-7 HTML 块、波浪号 `~~~`、外层 4 反引号代码块、`U+00A0` 间隔、脚注定义/引用定义间隔、未闭合围栏 | `findBilingualPairs` 全部判 `pairs: 0`（或仅计未配对），原文逐字节保留 |
| `test/bilingual-fences.test.js` | `en` 含未闭合子代码块/HTML 注释、展开后列表缩进吞并后文、空 `en` 围栏、前置列表后接顶层 4 反引号双语块 | 前三者保守保留（`preservedPairs >= 1`），后者隔离空行后安全展开（`stripped: true`）；混合 `\r\n`/`\n` 与 Front Matter 原样保留 |
| `test/report-length.test.js` | 纯中文、标准双语（仅计 `zh` 不计 `en`）、双语+围栏外中文混合、非空行/引用定义隔断不计、普通代码块/Mermaid 计 `0`、排除章节（`## 附录`/`## 更新历史`）内双语计 `0`、Type-7 HTML 块（4 行引用定义 + `<custom>`） | 符合对应字数预期；Type-7 HTML 块 `pairs: 0`，继续沿用 `report-length.js` 既有 `html_block` + `sanitizeHtml` 可见文本计字，不按双语配对计字 |
| `test/report-publish-guards.test.js` | 既有全部测试 + 未闭合 `en`/`zh` 仅计 `unpaired`、波浪号围栏不计、多行引用定义 + Type-7 HTML 块不误判 | 既有契约全通，边界用例一致 |
| `test/report-review.test.js` | 双语原稿提交后 `claim` 返回 `topic.review.bilingual`（`detected: true, stripped: true`），而 `GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 不含 `bilingual` | `claim` 含只读 `bilingual`，`GET /internal/worker/topics/:id` 通过原 `assert.deepEqual(..., snapshot)` |
| `discuss/test_worker.py` | `resolve_bilingual_review` 正常/缺失/损坏字段 Fail-Safe、`ensure_workdir` 落盘、`build_prompt`（非双语 / 已剥离 / 保守保留三分支）与 `Worker.review_materials` 原稿兜底 | `build_prompt` 精准输出对应提示，`original.md` 始终来自完整原稿 |

### 5.2 验证命令

1. Node.js 单元测试全量回归：`npm test`（`node --test test/*.test.js`）
2. Python 执行器单测：`python3 -m unittest discover -s discuss -p 'test_*.py'`
3. 敏感信息检查：`npm run check:sensitive`
4. 合并前与 Design PR 校验：`node scripts/ci/check-design-docs.mjs docs/plans/issue-140-plan.md` 与 `npm run check:pre-merge`
5. CI 与 `tri-agent-gate`：全量绿色通过，且纯中文终稿按现有规约通过 `editorial_markers` 与 Codex 终审。

---

## 6. 风险与回滚

| 风险 | 应对策略 |
|---|---|
| 前后端滚动升级期间站点与执行器版本不一致 | 新增字段仅放在 `POST /internal/worker/claim` 响应体的 `topic.review.bilingual`：老执行器自动忽略多余 JSON 字段；新执行器校验失败时 Fail-Safe 回退 `review["markdown"]`。 |
| 复杂 Markdown 边界被展开后破坏文档层次 | `verifySafeReplace` 直接使用与页面同源的 `markdown-it` 实测重解析并施加 4 重守卫，任何可疑结构变化或 EOF 吞并均保守保留原围栏；`Worker.review_materials` 始终传完整原稿供终审复核。 |
| 回归或回滚 | 本次变更不涉及数据库结构迁移、历史数据改写与 `RENDER_VERSION` 变更，若出现非预期问题可直接回退提交 PR 恢复原行为。 |

---

## 7. 实施顺序

1. 新增共享模块 `src/lib/bilingual-fences.js` 与专项单测 `test/bilingual-fences.test.js`。
2. 重构 `src/lib/report-format-check.js` 与 `src/lib/report-length.js` 接入共享模块，补齐 `test/report-publish-guards.test.js` 与 `test/report-length.test.js`。
3. 更新 `src/routes/topics.js` 的 `POST /internal/worker/claim` 只读附加 `topic.review.bilingual`，补充 `test/report-review.test.js`。
4. 更新 `discuss/worker.py`（`resolve_bilingual_review`、`ensure_workdir`、`build_prompt`、`Worker.review_materials`）并补充 `discuss/test_worker.py`。
5. 运行 Node.js、Python 测试套件与全量敏感信息/合并前检查并提交验收。

---

## 8. 方案收敛说明（替代前序 Python 解析器路线）

- **演进记录**：前序版本（至 `486f88f`）尝试在 `discuss/worker.py` 内以纯 Python 标准库重建 CommonMark 0.31.2 块级状态机与安全性重解析逻辑。在 8 轮双审实践中，虽通过由 `claim` 下发 `review.frontMatter` 清除了 YAML 解析差异，但块级 Markdown 仍持续出现多行链接引用定义导致 Type-7 HTML 块判定不一致、多层引用块空行 `>  >` 正则偏差、前置列表容器退栈基准偏差及文末列表项判定偏差等 JS/Python 双实现漂移问题。
- **收敛结论**：遵循同源真源原则与审核中「由站点下发确认范围」的建议，本版方案不再在 `discuss/worker.py` 重写 Markdown 解析器，而是统一将双语检测与再审议预处理收口在站点 `src/lib/bilingual-fences.js`（直接复用 `markdown-it`），通过 `claim` 只读响应字段 `topic.review.bilingual` 交付给 `discuss/worker.py` 薄消费，在不新增 Python 第三方依赖、不改动数据库持久化、且完整覆盖 Issue #140 全部验收指标的前提下彻底消除双实现分歧。
