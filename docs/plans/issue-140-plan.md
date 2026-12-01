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
   - `report_review` 领取任务（`POST /internal/worker/claim`）时由站点执行有界双语预处理并随只读响应下发结果；
   - 仅剥离安全可展开配对的 `zh` 围栏并展开 `en` 原文正文（完整保留围栏外中文导语、摘要、分析段落与合法 Front Matter）；存在语法歧义、会引入/覆盖外部链接引用或脚注定义、`en` 内容为空或触及有界重解析预算时，保守保留相应或剩余配对；
   - `discuss/worker.py` 先执行既有快照完整性 fail-closed 校验，再写入 `input/report.md`，按「非双语 / 已剥离 / 保守保留」三态注入准确提示词，终稿统一输出无 `en`/`zh` 双语围栏的纯中文研判报告；
   - `GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 不变，Codex 终审继续以完整未剥离原稿作为 `original.md`；非双语报告行为零变更。

---

## 2. 范围与非目标

### 2.1 变更文件清单

| 模块 / 文件 | 改动内容 | 对应职责 |
|---|---|---|
| `src/lib/bilingual-fences.js`（新增） | 导出 `splitFrontMatterRaw`、`findBilingualPairs`、`analyzeFencePairs`、`preprocessBilingualForReview` | 站点侧基于 `markdown-it` 的单一真源解析、Front Matter 异常安全切分、配对识别、格式统计与有界再审议预处理 |
| `src/lib/report-format-check.js`（修改） | `analyzeFencePairs` 委托 `src/lib/bilingual-fences.js` 实现 | 统一采用 Issue #140 严格反引号配对口径（不改 `src/lib/markdown.js` 渲染器），保持原返回契约且容错非法头部 |
| `src/lib/report-length.js`（修改） | `countReportBodyWords` 共用 `splitFrontMatterRaw` 与 `findBilingualPairs`，抽取 `collectBodyParts` 递归统计配对 `zh` 正文 | 有效配对内仅计 `zh` 字数，`en` 与未配对围栏计 `0` 字，保留既有排除章节与脚注跳过语义 |
| `src/routes/topics.js`（修改） | 在 `POST /internal/worker/claim` 返回体中对 `report_review` 附加 `topic.review.bilingual` | 只读下发预处理结果；`GET /internal/worker/topics/:id` 与持久化状态不变 |
| `discuss/worker.py`（修改） | 新增 `resolve_bilingual_review`；接入 `ensure_workdir`（保留 fail-closed 校验）、`build_prompt`、`Worker.review_materials`；同步递增 `VERSION` 至 `1.13.0` | Fail-Safe 消费站点下发字段、落盘、三态提示词拼接、终审原稿兜底与执行器版本同步 |
| `docs/discussion-worker.md`、`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（同步） | 升级项目版本（`1.48.1 -> 1.49.0`）与发布记录；更新执行器文档再审议输入、终审原稿及版本日期；核对 `discuss/discussion-group.lock` | 满足合并前自检对版本、`CHANGELOG.md`、文档时效性与讨论组锁定一致性要求 |
| `test/bilingual-fences.test.js`（新增） | 覆盖 Front Matter、配对判定、外部引用/脚注反绑防护、前置预算扣减（含 `> 4 MiB` 超限）、保守回退与压测 | 保障核心模块边界精确、引用绑定不漂移与事件循环响应性 |
| `test/report-length.test.js`（更新） | 新增双语配对计字、排除章节嵌套、多行/非法 Front Matter 与 Type-7 HTML 块等单测 | 验证篇幅计数口径与边界一致性 |
| `test/report-publish-guards.test.js`（更新） | 保留既有断言，补充跨行引用定义/未闭合围栏/波浪号围栏与渲染器差异/非法头部容错等契约测试 | 验证发布格式检查严格口径及已知差异固定 |
| `test/report-review.test.js`（更新） | 验证 `claim` 附带 `review.bilingual` 且 `GET /internal/worker/topics/:id` 与 `source_snapshot` 不变 | 验证站点路由只读附加与测试快照零破坏 |
| `discuss/test_worker.py`（更新） | 保留/扩展 `test_report_review_missing_snapshot_fails_closed`，并覆盖 `resolve_bilingual_review`、`ensure_workdir`、部分剥离等 `build_prompt` 三分支与 `review_materials` | 验证 fail-closed 守卫、部分/全量/保留三态提示词与 Fail-Safe 降级 |

### 2.2 非目标

- 不修改 `src/lib/markdown.js` 渲染规则，不递增 `RENDER_VERSION`，不对历史已发布报告触发重渲染。
- 不修改 SQLite 表结构、`source_snapshot` 持久化内容与报告发布流程。
- 不修改站点纯中文成文规则 `SITE_REPORT_RULES`、局部文审 `editorial_markers` 或 Codex 终审脚本。
- 不在 `discuss/worker.py` 中维护第二套 CommonMark 或 YAML Front Matter 解析器；不修改外部讨论组主干协议，保留 `discuss/discussion-group.lock` 当前锁定提交。

---

## 3. 现状与约束

1. **站点单一真源约束**：站点与测试环境已固化 `markdown-it`、`markdown-it-footnote`、`sanitize-html` 与 `src/lib/front-matter.js`（`parseFrontMatter`），且站点已存在由执行器调用的 `POST /internal/worker/topics/:id/report-length` 委托模式。将双语识别与安全展开收口在 Node.js，可彻底避免 Python 与 JS 对 CommonMark（多行链接引用定义、Type 1–7 HTML 块、嵌套引用/列表容器、Setext 标题、反引号长度匹配等）及 YAML/JSON Front Matter 的解析漂移。
2. **既有接口与校验契约约束**：
   - `parseFrontMatter(raw)` 实际仅返回 `{ data, content }` 两字段，会剥离开头可选单个 `\uFEFF` BOM 与合法 YAML/JSON 头部，其 `content` 恒为原始字符串的精确未改写后缀；当遇到非法 YAML/JSON 或不支持语言（如 `---js`）时抛出异常，三处入口须统一捕获并回退按完整原文处理。
   - `test/report-review.test.js` 对 `GET /internal/worker/topics/:id` 的返回体断言 `assert.deepEqual(info.json().topic.review, snapshot)`，因此新增只读字段 `bilingual` 仅附加于 `POST /internal/worker/claim` 响应体的 `topic.review` 浅拷贝中，`GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 均保持原样。
   - `discuss/worker.py` 的 `ensure_workdir` 必须先执行既有的 `review` 字典与非空 `markdown` fail-closed 校验并抛出 `ValueError("报告再审议缺少原报告快照")`，通过后再选择预处理稿写入 `input/report.md`。
   - `Worker.review_materials` 在生成 `materials["original"]` 时须优先读取 `self.topic["review"]["markdown"]`，确保 Codex 终审始终以未剥离的完整原稿作为 `original.md`。
3. **事件循环耗时与滚动升级约束**：
   - 预处理在 `topics.claim()` 提交租约后同步执行，必须将全文重解析总工作量严格限制在固定常数级上界内（Stage 1 线性本地预筛 + Stage 2 单次整批重解析 + Stage 3 有界二分回退），防止数万对短围栏触发 $O(N^2)$ 阻塞事件循环或超过执行器 `30s` HTTP 超时；
   - 老执行器自动忽略多余 JSON 字段；新执行器对缺失或非法 `review.bilingual` Fail-Safe 回退为 `(review["markdown"], False, False)`。

---

## 4. 方案设计

```mermaid
flowchart LR
  A["report_review 原稿<br/>(topic.source_snapshot)"] --> B["POST /internal/worker/claim<br/>src/routes/topics.js"]
  B --> C["preprocessBilingualForReview<br/>src/lib/bilingual-fences.js"]
  C --> D["Stage 1: 线性局部预筛<br/>记录独立 en 链接与脚注绑定"]
  D --> E{"Stage 2: tryFullParse 前置扣减<br/>块结构 + env/切片绑定 + EOF 哨兵"}
  E -->|"全部通过"| F["展开候选 en, 剥离 paired zh"]
  E -->|"冲突或预算不足"| G["Stage 3: 固定预算二分回退<br/>(每次 tryFullParse 先检后扣, 超限直接保留)"]
  F --> H["review.bilingual<br/>{markdown, detected, stripped, ...}"]
  G --> H
  H --> I["worker.py ensure_workdir<br/>先 fail-closed 校验再 resolve_bilingual_review"]
  I -->|"stripped=true"| J["input/report.md 写预处理稿<br/>prompt 声明已留 en 删 zh 须出纯中文"]
  I -->|"detected=true, stripped=false"| K["input/report.md 写完整原稿<br/>prompt 声明保留全文并须出纯中文"]
  I -->|"detected=false / 降级"| L["input/report.md 写原稿<br/>沿用原版 review_hint"]
  A --> M["Worker.review_materials<br/>materials.original"]
```

### 4.1 共享解析与严格配对规约（`src/lib/bilingual-fences.js`）

#### 1) 解析器实例与统一 Front Matter 切分

- 模块内置默认解析器：`new MarkdownIt({ html: true, linkify: true }).use(footnote)`（与 `src/lib/report-length.js` 及 `src/lib/markdown.js` 块级文法一致）。`findBilingualPairs(bodyNorm, md = defaultMd)` 允许调用方传入自有 `MarkdownIt` 实例。
- **三个入口共用统一 `splitFrontMatterRaw(source)`**：基于 `src/lib/front-matter.js` 的 `parseFrontMatter` 真实签名 `{ data, content }`，通过原串与 `content` 的长度差定位原始前缀与后缀边界，并捕获解析异常：

```js
export function splitFrontMatterRaw(source) {
  const raw = String(source ?? '');
  try {
    const { content } = parseFrontMatter(raw);
    const prefixLen = raw.length - content.length;
    return { prefix: raw.slice(0, prefixLen), body: content };
  } catch {
    // 非法 YAML/JSON 或不支持语言（如 ---js）时按完整原文作为正文处理，不抛异常
    return { prefix: '', body: raw };
  }
}
```

- 特性验证：存在开头的合法 YAML（含多行块标量 `|`/`>` 中出现的 ` ```en `/` ```zh `）或 JSON Front Matter（可带前导 `\uFEFF` BOM）时，`prefix` 精确包含 BOM + 分隔符与头部原文及原换行符（`\r\n`/`\r`/`\n`），`body` 逐字符保留原始正文与混合换行；无合法头部、未闭合 `---` 或解析抛错时，`prefix === ''` 且 `body === raw`。

#### 2) 围栏与严格配对判定

给定经 `\r\n? -> \n` 规范化且末尾保证含 `\n` 的正文 `padded`（行数组 `lines = padded.split('\n')`）以及 `env = {}; tokens = md.parse(padded, env)`：

1. **合法反引号围栏识别**：`isBacktickFence(t)` 要求 `t?.type === 'fence' && typeof t.markup === 'string' && t.markup.length >= 3 && t.markup[0] === '`'`。波浪号围栏（`~~~`）与 4 空格缩进代码块不参与配对。语言标识 `fenceLang(t) = (t.info || '').trim().split(/\s+/)[0].toLowerCase()`。
2. **精确闭合判定**：`isClosedFence(t, lines)` 要求 `Boolean(t?.map)`，设 `contentLines = t.content === '' ? 0 : t.content.split('\n').length - 1`，当且仅当 `(t.map[1] - t.map[0]) === contentLines + 2 && t.map[1] <= lines.length` 为已闭合（准确排除 EOF 未闭合及外层引用块/列表提前退栈截断的未闭合围栏）。
3. **相邻配对规则**：按序扫描 `tokens`，当相邻 `tokens[i]` 与 `tokens[i + 1]` 满足：`isBacktickFence(en) && isBacktickFence(zh)`、`fenceLang(en) === 'en' && fenceLang(zh) === 'zh'`、`en.level === zh.level`、`isClosedFence(en, lines) && isClosedFence(zh, lines)`，且区间 `[en.map[1], zh.map[0])` 每一原始行均匹配容器空白行 `/^[ \t>]*$/`（接受 `""`、`>`、`>  >`、`    >  >`；拒绝 `U+00A0`、正文、链接引用定义 `[ref]: /url` 与脚注定义 `[^a]: ...`）时，构成一对 `{ enIdx: i, zhIdx: i + 1, en, zh }` 并消费 `zh`（`i += 2`）。

> 边界说明：发布回执（`report-format-check.js`）、篇幅计数（`report-length.js`）与再审议预处理（`preprocessBilingualForReview`）三处统一采用 Issue #140 指定的严格反引号配对口径（含 `markdown-it` 块级词法过滤、多行引用定义与 Type-7 HTML 块识别）；既有页面渲染器 `src/lib/markdown.js` 保持不改（其 `md.renderer.rules.fence` 仅检查相邻 `fence` token 的语言标识，未限定反引号或闭合检查，对 `~~~en`/`~~~zh` 及未闭合围栏存在已知差异）。

### 4.2 发布格式检查（`src/lib/report-format-check.js`）

`analyzeFencePairs(text)` 委托 `src/lib/bilingual-fences.js` 采用严格反引号口径统计（不改动 `src/lib/markdown.js` 渲染行为），保持原返回字段 `{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }` 不变：

1. 调用 `splitFrontMatterRaw(text).body` 剥离合法 Front Matter（非法头部不抛异常）；
2. 对规范化后的正文运行 `findBilingualPairs`，统计全部反引号 `en` 围栏总数 `en_fences` 与 `zh` 围栏总数 `zh_fences`（未闭合围栏计入总数与 `unpaired`，不进入 `pairs`）；
3. `pairs = result.pairs.length`，`unpaired = en_fences + zh_fences - pairs * 2`，`strictly_alternating = pairs > 0 && pairs * 2 === en_fences + zh_fences`。

### 4.3 篇幅计数改造（`src/lib/report-length.js`）

`countReportBodyWords(markdown)` 沿用现有标题跳过、`METADATA` 跳过、`## 附录`/`## 更新历史` 排除章节过滤、`footnote_block_open` 停计与 `Han + Latin` 词数计算，新增双语 `zh` 递归计字：

1. 调用 `splitFrontMatterRaw(markdown).body` 统一剥离合法 Front Matter（非法头部安全退回全原文，同时复用同源解析边界）；
2. 顶层调用 `findBilingualPairs(bodyNorm, parser)`（传入 `report-length.js` 自有的 `parser`）得到配对索引集合 `pairedEnIdx` 与 `pairedZhIdx`；
3. 抽取内部遍历 `collectBodyParts(tokens, { allowBilingualPairs, atStart, pairedEnIdx, pairedZhIdx })`：
   - 外层 `excludedLevel !== null` 时，整段（含其中双语配对 `zh`）一并跳过；
   - `t.type === 'footnote_block_open'` 沿用 `break` 退出当前层统计；
   - 遇到 `t.type === 'fence'` 且未被外层排除：
     - `allowBilingualPairs && pairedEnIdx.has(idx)`：跳过 `en`（不改变 `atStart`）；
     - `allowBilingualPairs && pairedZhIdx.has(idx)`：对 `t.content` 调用 `parser.parse(t.content, {})` 并以 `{ allowBilingualPairs: false, atStart: false }` 递归调用 `collectBodyParts`（块内局部 `excludedLevel` 不泄露至外层；块内普通代码块/Mermaid 计 `0` 字；若产出非空正文则外层 `atStart = false`）；
     - 其余 `fence`（未配对 `en`/`zh`、嵌套双语、普通代码块、Mermaid）计 `0` 字；
   - 顶层 `inline` 与 `html_block` 保持原逻辑：`html_block` 继续通过 `sanitizeHtml(t.content, { allowedTags: [], allowedAttributes: {} })` 提取可见文本计字。

### 4.4 讨论组输入预处理与有界安全展开校验（`preprocessBilingualForReview`）

导出函数 `preprocessBilingualForReview(source)` 返回：

```js
{
  markdown,       // 预处理后的文本；当 stripped === false 时逐字节严格等于 source
  detected,       // boolean: pairs > 0
  stripped,       // boolean: strippedPairs > 0
  pairs,          // number: 合法严格双语配对总数
  strippedPairs,  // number: 成功展开 en 并剥离 zh 的配对数
  preservedPairs, // number: 保守保留的配对数
}
```

满足不变量：`detected === (pairs > 0)`、`stripped === (strippedPairs > 0)`、`strippedPairs + preservedPairs === pairs`。

#### 三阶段有界批量验证算法（替代逐对全量重解析，防止 $O(N^2)$ 阻塞）

1. **物理行拆分**：`const { prefix, body } = splitFrontMatterRaw(source)`；将 `body` 拆为物理行记录数组 `{ text, eol }`（保留 `\r\n` / `\r` / `\n` / EOF 状态），执行一次 `findBilingualPairs(bodyNorm)` 得到 `origTokens`、`origEnv` 与 `pairs`。若 `pairs.length === 0`，直接返回 `{ markdown: source, detected: false, ... }`。
2. **Stage 1：线性局部预筛与独立绑定基线（$O(\sum |en|)$）**：
   对每对的 `en.content` 单独执行一次轻量 `md.parse(enPadded, enEnv)`（只解析围栏自身内容，不重解析外部正文），满足下列任一情况即直接剔除（保守保留）：
   - `en.content.trim() === ''`（空英文内容）；
   - `enEnv.references` 非空或 `enEnv.footnotes?.refs` 非空（防止英文内 `[ref]: /english` 或 `[^a]: ...` 泄漏或覆盖围栏外同名引用/脚注定义）；
   - `en` 内部出现未闭合 `fence`（`!isClosedFence`）或延伸至末尾的未闭合 CommonMark Type 1–5 `html_block`（`<pre|script|style|textarea>`、`<!--`、`<?`、`<!A`、`<![CDATA[`）。
   对通过初筛的配对，提取其独立 `enTokens` 中全部 `inline.children` 的有序链接与脚注绑定签名序列 `localBindings`（按出现顺序记录 `link_open` 的 `href`/`title` 与 `footnote_ref` 的内部/外部目标标识；例如未配对定义的 `[Evidence][ref]` 仅产生普通文本而不是 `link_open`）。若 `candidates` 为空，直接返回原 `source`（`detected: true, stripped: false`）。
3. **容器前缀与候选构建（`buildReplacementLines` / `extractContainerPrefix`）**：
   - 取 `en` 开栏行首个 `` ` `` 前的前缀 `raw`；若匹配列表项标记 `/^(.*?)([-+*]|\d{1,9}[.)])([ \t]+)$/`，首行保留 `raw`、续行缩进等长空格且 `hasListMarker = true`；否则 `firstLinePrefix = contPrefix = raw`、`hasListMarker = false`。续行空行输出 `contPrefix.trimEnd()`。
   - 在 `padMode === 'auto'` 时，若 `!hasListMarker && enStart > 0 && !isContainerBlankLine(prevLine)` 则前置容器空行 `contPrefix.trimEnd()`，若 `zhEnd < bodyLines.length && !isContainerBlankLine(nextLine)` 则后置容器空行；在 `padMode === 'none'` 时不额外插入前后空行。
4. **统一预算前置解析器与批次 5 重安全校验（`tryFullParse` + `verifyBatch`）**：
   - **前置预算守卫 `tryFullParse(str, md, budget)`**：所有全文重解析入口（Stage 2 首次批量校验、Stage 3 二分拆解、EOF 哨兵校验以及 Stage 3 最终联合复验）在调用 `md.parse(str, env)` **之前**，均必须先检查 `budget.parses >= 1 && budget.chars >= str.length`；若任一不满足则**立即中止且不执行解析**（返回 `{ ok: false, budgetExceeded: true }`），满足后才扣减 `budget.parses -= 1; budget.chars -= str.length` 并解析 `str`。因此 `> 4 MiB` 的报告（如标准双语正文 + 超大附录）在首次候选解析之前即安全停机，零阻塞事件循环。
   - **`verifyBatch` 5 重校验**：通过 `tryFullParse(candStr, md, budget)` 解析拼接后的候选全文并核对：
     1. **引用与脚注环境不变（`envRefsEqual(origEnv, candEnv)`）**：`candEnv.references` 的全部 key、`href`、`title` 与 `origEnv.references` 完全一致，`candEnv.footnotes?.refs` 的 key 集合与 `origEnv.footnotes?.refs` 完全一致；
     2. **未改动区间结构不变**：步进核对每个未改动段的 `(type, tag, level)` 一致、替换前紧邻已结束 token 不延伸进替换内容首行、替换后继 token 的 `map[0]` 精确偏移 `delta`；
     3. **替换区内闭合与容器一致**：每个替换区间的 token 切片非空、首 token `level === en.level`、全区 `level >= en.level` 且 `map[1] <= candEnd`、无未闭合 `fence` 与 Type 1–5 `html_block`；
     4. **替换区链接与脚注实际绑定不变**：提取候选全文各替换切片 `inside` 内全部 `inline.children` 的 `link_open`（`href`/`title`）与 `footnote_ref` 绑定序列，要求与 Stage 1 记录的 `localBindings` 完全一致；若 `en` 原先未绑定的 `[Evidence][ref]` 或 `[^note]` 展开后新绑定到了围栏外分析段落中的定义，立即判校验失败并保守保留该对；
     5. **EOF 哨兵校验**：若最后一个被替换配对的 `zhEnd === bodyLines.length`，通过同一个 `tryFullParse(sentinelStr, md, budget)`（同样在解析前核对并扣减预算）解析文末附加 `\n\nSENTINEL_PARAGRAPH\n` 的候选全文，验证末尾段落仍为 `level === 0` 且内容为 `SENTINEL_PARAGRAPH`（若哨兵步预算不足同样按 `budgetExceeded` 处理）。
5. **Stage 2 & Stage 3：快速通过 + 有界二分回退**：
   - **硬预算常量**：`MAX_FULL_REPARSES = 16`、`MAX_TOTAL_REPARSE_CHARS = 4 * 1024 * 1024`（`4 MiB` 每次/累计重解析字符总上限）。
   - **Stage 2（快速路径）**：先用 `padMode = 'auto'` 对全体 `candidates` 批量运行 `verifyBatch`（常规及数万对短围栏报告 `<= 4 MiB` 时 `1`–`2` 次 `tryFullParse` 一次通过；`> 4 MiB` 报告首次检查即触发 `budgetExceeded` 回退）；若仅有 `1` 对候选且非因预算超限失败，再尝试 `padMode = 'none'`。
   - **Stage 3（有界二分回退）**：若整批非因预算超限失败且 `candidates.length > 1`，在 `budget` 剩余额度内二分排查，收集通过的 `(pairIndex, padMode)`；收集结束后若非空，再经 `tryFullParse` 执行 `1` 次联合复验确认无跨对交互冲突。
   - **预算耗尽或超限兜底**：停止拆解并回退为整篇保守保留原 `source`（或仅采用已通过联合 `tryFullParse` 复验的安全子集，预算不足以完成联合复验时一律整篇回退原 `source`，返回 `detected: true, stripped: false, strippedPairs: 0, preservedPairs: pairs.length`），由执行器据此保留完整原稿并统一注入纯中文终稿约束。
6. **精确写回**：仅对最终确认集合中的 `[enStart, zhEnd)` 用展开行重建（沿用该配对原始换行风格与末尾 `zhEnd - 1` 的换行结尾），其余行及 `prefix` 逐字符保持原样，返回 `{ markdown: prefix + rebuiltBody, ... }`。

### 4.5 站点下发与执行器消费（`src/routes/topics.js`、`discuss/worker.py`）

1. **`src/routes/topics.js`**：
   - 仅在 `POST /internal/worker/claim` 处理器中，当 `res.topic.kind === 'report_review'` 且 `briefTopic.review && typeof briefTopic.review.markdown === 'string'` 时，生成浅拷贝并附加：
     ```js
     briefTopic.review = {
       ...briefTopic.review,
       bilingual: preprocessBilingualForReview(briefTopic.review.markdown),
     };
     ```
   - `GET /internal/worker/topics/:id`、数据库 `topics.source_snapshot` 与 `brief()` 函数均保持原样。
2. **`discuss/worker.py`**：
   - 新增纯函数 `resolve_bilingual_review(review)`：
     - 校验 `bi = review.get("bilingual")` 是否为 `dict`、`bi.get("markdown")` 是否为非空 `str`、`type(bi.get("detected")) is bool`、`type(bi.get("stripped")) is bool`，且 `not bi["stripped"] or bi["detected"]`；
     - 合法时：若 `bi["stripped"]` 为真返回 `(bi["markdown"], True, True)`；否则返回 `(review["markdown"], bi["detected"], False)`；
     - 缺失或任一校验失败时 Fail-Safe 返回 `(review["markdown"], False, False)`（当输入 `review` 非 `dict` 或缺有效 `markdown` 时返回 `("", False, False)`）。
   - **`ensure_workdir(t)`（严格保留缺失快照 fail-closed 校验）**：
     ```python
     if t.get("kind") == "report_review":
         review = t.get("review")
         if not isinstance(review, dict) or not isinstance(review.get("markdown"), str) or not review["markdown"].strip():
             raise ValueError("报告再审议缺少原报告快照")
         discussion_md, _, _ = resolve_bilingual_review(review)
         safe_write(wd, "input", "report.md", data=discussion_md)
     ```
     确保 `review` 为 `None`、非 `dict` 或 `markdown` 为空/纯空白（即便混入伪造 `bilingual` 字段）仍按现有契约立即抛出 `ValueError("报告再审议缺少原报告快照")`，绝不以空文件继续讨论。
   - **`build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：当 `topic.get("kind") == "report_review"` 时复用 `resolve_bilingual_review(topic.get("review"))` 返回的 `(has_bilingual, stripped)` 驱动三分支（其中所有 `has_bilingual == True` 的分支均明确强制以英文原文为事实与数据核验依据，终稿统一输出无 ` ```en ` / ` ```zh ` 双语围栏的规范纯中文研判报告）：
     - **非双语（`not has_bilingual`）**：`review_hint` 与现状一字不差；
     - **已剥离 / 部分剥离（`has_bilingual and stripped`）**：将首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 替换为 `"提交时的原报告经双语预处理后的讨论输入见 {rel}/input/report.md（已剥离可安全展开的成对 \`\`\`zh 译文围栏，保留英文原文正文与围栏外中文内容；若存在因结构或引用校验保守保留的配对，文中可能仍残留少量原双语围栏）。"`，并明确说明无论是否存在残留译文均须以英文原文为事实与数据核验依据，终稿统一输出规范纯中文研判报告且不要保留 ` ```en ` / ` ```zh ` 双语对照围栏；
     - **检测到双语但全量保守保留（`has_bilingual and not stripped`）**：保持首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 不变（不虚报已剥离），附加说明已完整保留双语内容、请以英文原文为事实依据并输出纯中文终稿、不要保留双语围栏。
   - **`Worker.review_materials(self, wd, result)`**：对 `report_review` 优先取 `(self.topic.get("review") or {}).get("markdown")`（仅当非空 `str`）写入 `materials["original"]`，缺失时回退 `safe_read(wd, "input", "report.md")`。

---

## 5. 测试与验收

### 5.1 单元测试矩阵

| 测试文件 | 核心验收用例 | 预期结果 |
|---|---|---|
| `test/bilingual-fences.test.js` | 合法多行 YAML 标量头部（内含 ` ```en `/` ```zh `）、UTF-8 BOM、混合 `\r\n`/`\n`、非法 YAML/JSON 及不支持语言（`---js`） | `splitFrontMatterRaw` 与 `preprocessBilingualForReview` 全部正确切分并零异常放行，未触及行及换行逐字节保留 |
| `test/bilingual-fences.test.js` | 标准配对、相邻无空行、嵌套引用 `>  >` 空行、列表首行 `- \`\`\`en `、文末 `- Fact` 结尾 | 准确配对并安全展开 `en`、剥离 `zh`，引用/列表容器前缀保持连续不断开 |
| `test/bilingual-fences.test.js` | **引用与脚注冲突双向防护**：1) `en` 内含 `[ref]: /english` 劫持外部；2) `en` 内仅写 `[Evidence][ref]`（内部无定义）反绑围栏外 `[ref]: https://example.com/analysis`；3) `en` 内独立脚注定义/引用与外部互动 | Stage 1、`envRefsEqual` 与切片 `localBindings` 比较均成功拦截并保守保留（`stripped: false`），外部链接指向与原有语义不变 |
| `test/bilingual-fences.test.js` | 4 行引用定义 + `<custom>` Type-7 HTML 块、波浪号 `~~~`、外层 4 反引号代码块、`U+00A0`/引用定义/脚注定义隔断、未闭合围栏 | `findBilingualPairs` 判 `pairs: 0` 或不配对，原文逐字节保留 |
| `test/bilingual-fences.test.js` | **有界批量压测与预算前置守卫**：1) 10,000–20,000 对短标准配对（`<= 4 MiB`）；2) 5,000 对上下文冲突对抗配对；3) `> 4 MiB` 双语报告（标准双语正文+超大附录）；4) EOF 哨兵预算触顶 | `<= 4 MiB` 标准批量一次通过；对抗与 `> 4 MiB` 报告均在前置 `tryFullParse` 预算拦截下安全回退（`detected: true, stripped: false`），不阻塞事件循环 |
| `test/report-length.test.js` | 纯中文、标准双语（只计 `zh`）、双语+围栏外中文、隔断失效、波浪号 `~~~en`/`~~~zh` 不计字、排除章节内双语、合法多行 YAML + 非法 Front Matter、4 行引用定义 + `<custom>` Type-7 HTML 块 | 口径与 `findBilingualPairs` 一致；Type-7 HTML 块 `pairs: 0`，继续沿用 `report-length.js` 既有 `html_block` + `sanitizeHtml` 可见文本计字 |
| `test/report-publish-guards.test.js` | 既有全量测试 + 非法 YAML/JSON/`---js` 头部不抛异常 + 未闭合/波浪号 `~~~en`/`~~~zh`（固定其与 `markdown.js` 渲染器之间的既有严格口径差异）/4 行引用定义 + Type-7 块 | 既有契约全通，严格口径及已知差异由回归测试固定（不修改 `markdown.js`） |
| `test/report-review.test.js` | 双语原稿提交后 `claim` 返回 `topic.review.bilingual`，`GET /internal/worker/topics/:id` 与 `source_snapshot` 不含 `bilingual`；含非法 Front Matter 的历史再审议在 `claim` 不抛错 | `claim` 含只读 `bilingual` 且不异常中断；`GET /internal/worker/topics/:id` 通过既有 `assert.deepEqual(..., snapshot)` |
| `discuss/test_worker.py` | 保留/扩展 `test_report_review_missing_snapshot_fails_closed`（`review` 为 `None`/非 `dict`/空串及伪造 `bilingual` 均抛 `ValueError`）；覆盖 `resolve_bilingual_review` 合法/缺失/损坏降级、**部分剥离（`stripped=True` 且含未剥离原对）**/全量剥离/全量保留三态 `build_prompt` 与 `review_materials` 原稿兜底 | `ensure_workdir` 对损坏快照严格 fail-closed；部分剥离场景在 `input/report.md` 保留残留配对且 `build_prompt` 同时提示残留可能与英文核验、纯中文终稿要求；`original.md` 来自完整原稿 |

### 5.2 验证命令

1. Node.js 单元测试全量回归：`npm test`（`node --test test/*.test.js`）
2. Python 执行器单测与契约测试：`python3 -m unittest discover -s discuss -p 'test_*.py'`（含 `discuss/test_worker.py` 与 `discuss/test_discussion_compat.py`）
3. 合并前与规范自检：`npm run check:sensitive`、`npm run check:pre-merge`、`node scripts/ci/check-design-docs.mjs docs/plans/issue-140-plan.md`
4. CI 与 `tri-agent-gate`：全量绿色通过，纯中文终稿按现有规约通过 `editorial_markers` 与 Codex 终审。

---

## 6. 风险与回滚

| 风险 | 应对策略 |
|---|---|
| 前后端滚动升级期间站点与执行器版本不一致 | 新增字段仅放在 `POST /internal/worker/claim` 响应体的 `topic.review.bilingual`：老执行器自动忽略多余 JSON 字段；新执行器校验失败或缺失字段时 Fail-Safe 回退 `review["markdown"]`。 |
| 极端多围栏或超大文档（如 `> 4 MiB`）导致 `claim` 阻塞事件循环或触发 `30s` 请求超时 | 采用 3 阶段有界验证与统一前置 `tryFullParse` 预算守卫：每次全文解析（含首次批量、EOF 哨兵与联合复验）均**先检查并扣减** `MAX_FULL_REPARSES = 16` 次及 `4 MiB` 完整输入长度预算，超限直接零重解析回退原稿并仍输出纯中文终稿提示。 |
| 复杂 Markdown 结构或跨块引用/脚注双向绑定变化 | 强制比对 `origEnv`/`candEnv` 的 `references` 与 `footnotes.refs`，以及 `en` 独立解析基线 `localBindings` 与候选切片实际绑定的 `link_open`/`footnote_ref` 一致性，加上块结构与 EOF 哨兵校验；部分剥离时提示词同步告知可能存在保守保留配对且须以英文原文为准，`Worker.review_materials` 始终以未剥离完整原稿作为终审基准。 |
| 回归或回滚 | 无数据库结构迁移、无历史数据改写与无 `RENDER_VERSION` 变更，可直接回退提交 PR 恢复原行为。 |

---

## 7. 实施顺序

1. **站点共享核心**：新增 `src/lib/bilingual-fences.js`（`splitFrontMatterRaw`、`findBilingualPairs`、`analyzeFencePairs`、`preprocessBilingualForReview` 3 阶段有界校验与 `env` 引用守卫）及专项单测 `test/bilingual-fences.test.js`。
2. **格式检查与篇幅计数接入**：重构 `src/lib/report-format-check.js` 与 `src/lib/report-length.js` 复用 `src/lib/bilingual-fences.js`，补齐 `test/report-publish-guards.test.js` 与 `test/report-length.test.js`。
3. **站点接口接入**：更新 `src/routes/topics.js` 的 `POST /internal/worker/claim` 只读附加 `topic.review.bilingual`（`GET /internal/worker/topics/:id` 不变），补充 `test/report-review.test.js`。
4. **执行器薄消费接入**：更新 `discuss/worker.py`（保留 `ensure_workdir` fail-closed 校验、新增 `resolve_bilingual_review`、更新 `build_prompt` 三分支与 `Worker.review_materials` 原稿兜底），补充 `discuss/test_worker.py`。
5. **版本、发布记录、文档与锁定交付同步**：
   - 按语义化版本规则递增项目功能版本 `1.48.1 -> 1.49.0`（同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`）；
   - 同步递增 `discuss/worker.py` 顶部 `VERSION`（`1.12.2 -> 1.13.0`）；
   - 更新 `docs/discussion-worker.md` 头部版本/日期及「报告再次审议」章节（说明双语原稿经站点预处理留英文原文入组、终稿输出纯中文、Codex 终审仍以未剥离原稿作为 `original.md`）；
   - 核对 `discuss/discussion-group.lock`（`5b228194e990cb848513e4eb55d771062977d825`）与 `discuss/test_discussion_compat.py` 契约样本一致，运行全套单测与 `npm run check:pre-merge` / `npm run check:sensitive` 验证通过。

---

## 8. 方案收敛说明（替代前序 Python 解析器路线）

- **演进记录**：前序版本（至 `486f88f`）尝试在 `discuss/worker.py` 内以纯 Python 标准库重建 CommonMark 0.31.2 块级状态机与安全性重解析逻辑。在多轮双审中暴露出块级多行链接引用定义、Type-7 HTML 块、多层引用块空行 `>  >`、前置列表容器退栈基准及文末列表项判定等持续漂移；而 `99ca629` 将核心迁回 Node.js 单一真源后，进一步通过真实签名校准、引用定义守卫、有界批量校验与保留执行器 fail-closed 守卫完成了全链路闭合。
- **收敛结论**：本版方案以站点 `src/lib/bilingual-fences.js`（直接复用 `markdown-it` 与 `parseFrontMatter`）作为唯一真源，通过 `claim` 只读字段 `topic.review.bilingual` 交付给 `discuss/worker.py` 薄消费，在不新增 Python 第三方依赖、不改动数据库持久化、严格有界保护事件循环且完整覆盖 Issue #140 全部验收指标与合并交付物规范的前提下完成设计收敛。
