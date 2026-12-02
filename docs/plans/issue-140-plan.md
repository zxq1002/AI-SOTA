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
   - `discuss/worker.py` 先执行既有快照完整性 fail-closed 校验，**将讨论输入与提示状态固定到调度器私有 `STATE_DIR`**（并锁定跨版本升级的在途旧任务与站点回退/降级时的在途剥离任务），再写入 `input/report.md` 并按固定后的「非双语 / 已剥离 / 保守保留」三态注入提示词，保证断点续做与跨版本重领后 `input/report.md:<行号>` 引用绝不漂移，终稿统一输出无 `en`/`zh` 双语围栏的纯中文研判报告；
   - `GET /internal/worker/topics/:id` 与数据库 `source_snapshot` 不变，Codex 终审继续以完整未剥离原稿作为 `original.md`；非双语报告行为零变更。

---

## 2. 范围与非目标

### 2.1 变更文件清单

| 模块 / 文件 | 改动内容 | 对应职责 |
|---|---|---|
| `src/lib/bilingual-fences.js`（新增） | 导出 `splitFrontMatterRaw`、`findBilingualPairs`、`analyzeFencePairs`、`preprocessBilingualForReview` | 站点侧基于 `markdown-it` 的单一真源解析、Front Matter 与解析器异常 Fail-Safe、精确 3 反引号单语言词配对、有界再审议预处理 |
| `src/lib/report-format-check.js`（修改） | `analyzeFencePairs` 委托 `src/lib/bilingual-fences.js` 实现 | 统一采用 Issue #140 与既有 `report-format-check` 的严格 3 反引号单语言词口径（不改 `src/lib/markdown.js` 渲染器），解析异常时 Fail-Safe 不阻塞草稿回执 |
| `src/lib/report-length.js`（修改） | `countReportBodyWords` 共用 `splitFrontMatterRaw` 与 `findBilingualPairs`，抽取 `collectBodyParts` 递归统计配对 `zh` 正文 | 有效配对内仅计 `zh` 字数，`en` 与未配对围栏计 `0` 字，保留既有排除章节与脚注跳过语义 |
| `src/routes/topics.js`（修改） | 在 `POST /internal/worker/claim` 返回体中对 `report_review` 附加 `topic.review.bilingual`（`try/catch` Fail-Safe 兜底） | 只读下发预处理结果；解析异常或超限时安全退回完整原稿，不阻塞已提交租约的 `claim` 响应；`GET /internal/worker/topics/:id` 与持久化状态不变 |
| `discuss/worker.py`（修改） | 新增 `resolve_bilingual_review`、`safe_file_exists`、`STATE_DIR` 讨论输入与提示状态固定（`report-review-inputs.json` + 内容寻址快照，随议题生命周期持久保留）；接入 `ensure_workdir`（保留 fail-closed 校验与跨版本/回滚锁定）、`build_prompt`（优先读固定提示状态并同步传递 Council Task 核验约束）、`Worker.review_materials`；递增 `VERSION` 至 `1.13.0` | Fail-Safe 消费站点下发字段、落盘与 `STATE_DIR` 持久固定、跨版本/回滚/取消重排续做行号防漂移、三态提示词拼接与席位任务传播、终审原稿兜底与执行器版本同步 |
| `docs/discussion-worker.md`、`package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`（同步） | 升级项目功能版本 minor 位（至 `1.49.0`）与发布记录；更新执行器文档再审议输入、终审原稿及版本日期；核对 `discuss/discussion-group.lock` | 满足合并前自检对版本、`CHANGELOG.md`、文档时效性与讨论组锁定一致性要求 |
| `test/bilingual-fences.test.js`（新增） | 覆盖 Front Matter、精确 3 反引号单语言词配对、引用式链接/图片/脚注双向反绑防护、前置超限早退（`> 4 MiB` 零解析）、完整联合复验、解析抛错 Fail-Safe 与压测 | 保障核心模块边界精确、引用/图片绑定不漂移、异常零崩溃与事件循环响应性 |
| `test/report-length.test.js`（更新） | 新增双语配对计字、排除章节嵌套、多行/非法 Front Matter 与 Type-7 HTML 块等单测 | 验证篇幅计数口径与边界一致性 |
| `test/report-publish-guards.test.js`（更新） | 保留既有断言，补充跨行引用定义/未闭合/波浪号/4 反引号/`en title` 差异固定、非法头部与解析异常 Fail-Safe 测试 | 验证发布格式检查兼容升级、严格口径差异固定及零 500 回归 |
| `test/report-review.test.js`（更新） | 验证 `claim` 附带 `review.bilingual`（含抛错解析器 Fail-Safe 回退）且 `GET /internal/worker/topics/:id` 与 `source_snapshot` 不变 | 验证站点路由只读附加、Fail-Safe 降级与测试快照零破坏 |
| `discuss/test_worker.py`（更新） | 保留/扩展 `test_report_review_missing_snapshot_fails_closed`，并覆盖 `resolve_bilingual_review`、`ensure_workdir`、部分/全量保留注入 Council Task 等 `build_prompt` 分支与 `review_materials` | 验证 fail-closed 守卫、Council Task 约束透传与 Fail-Safe 降级 |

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
   - 老执行器自动忽略多余 JSON 字段；新执行器对缺失或非法 `review.bilingual` Fail-Safe 回退为 `(review["markdown"], False, False)`；且 `report_review` 任务一经启动即在 `STATE_DIR` 固定讨论输入与提示状态，避免跨版本升级、站点回退或预处理降级在重领续做时覆盖 `input/report.md` 导致既有行号引用错位。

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
  H --> I["worker.py ensure_workdir<br/>先 fail-closed 校验并按 STATE_DIR 固定输入与提示状态"]
  I -->|"首次固定 stripped=true 或已固定剥离态"| J["input/report.md 写固定预处理稿<br/>prompt 声明已留 en 删 zh 须出纯中文"]
  I -->|"首次固定 detected=true, stripped=false"| K["input/report.md 写固定完整原稿<br/>prompt 声明保留全文并须出纯中文"]
  I -->|"首次固定 detected=false / 降级 / 旧任务锁定"| L["input/report.md 写固定原稿<br/>沿用原版 review_hint"]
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

1. **双语外层严格原始行判定（完整保留现有 `report-format-check.js` 开栏、闭栏与空行口径）**：
   - 定义三条与现有 [src/lib/report-format-check.js](../../src/lib/report-format-check.js) 对齐的原始行正则：
     - `RAW_BILINGUAL_OPEN = /^ {0,3}```[ \t]*(en|zh)[ \t]*$/i`
     - `RAW_BILINGUAL_CLOSE = /^ {0,3}```[ \t]*$/`
     - `RAW_BLANK_LINE = /^[ \t]*$/`
   - `isStrictBilingualFence(t, lines)` 要求 `t?.type === 'fence' && Boolean(t.map) && t.markup === '```'` 且原始开栏行 `lines[t.map[0]]` 匹配 `RAW_BILINGUAL_OPEN`（仅允许 `0–3` 个前导 ASCII 空格 + 精确 3 反引号 + 单一语言词 `en`/`zh`：自动排除引用块 `> \`\`\`en `、列表首行标记 `- \`\`\`en `、`>= 4` 空格缩进列表项 `    \`\`\`en `、4+ 反引号 ```` ````en ````、波浪号 `~~~en` 及 ` ```en title `；保留既有 2 空格列表缩进 `- 项\n\n  \`\`\`en`）；语言取 `fenceLang(t) = t.info.trim().toLowerCase()`。
2. **通用 CommonMark 闭合判定 `isClosedFence(t, lines)` 与双语外层闭合 `isStrictBilingualClosed(t, lines)` 分离**：
   - **通用 `isClosedFence(t, lines)`**（用于 Stage 1 英文块内嵌围栏、`verifyBatch` 替换切片内嵌围栏，以及作为外层闭合前提）：要求 `t?.type === 'fence' && Boolean(t.map) && typeof t.markup === 'string' && t.markup.length >= 3 && (t.markup[0] === '`' || t.markup[0] === '~')`，设 `contentLines = t.content === '' ? 0 : t.content.split('\n').length - 1`，满足 `(t.map[1] - t.map[0]) === contentLines + 2 && t.map[1] <= lines.length`，且闭栏行 `lines[t.map[1] - 1]` 匹配同字符闭合围栏 `new RegExp('^[ \\t>]*' + ch + '{' + t.markup.length + ',}[ \\t]*$')`（同时支持反引号与 `~~~mermaid` 等任意 `>= 3` 长度 CommonMark 合法围栏，准确排除 EOF 未闭合及外层容器退栈截断的未闭合围栏）。
   - **双语外层 `isStrictBilingualClosed(t, lines)`**：要求 `isStrictBilingualFence(t, lines) && isClosedFence(t, lines) && RAW_BILINGUAL_CLOSE.test(lines[t.map[1] - 1])`（排除 EOF 未闭合、带 `>` 闭栏、`>= 4` 空格缩进闭栏及 4+ 反引号闭栏）。
3. **相邻配对规则**：按序扫描 `tokens`，当相邻 `tokens[i]`（`en`）与 `tokens[i + 1]`（`zh`）满足：`isStrictBilingualClosed(en, lines) && isStrictBilingualClosed(zh, lines)`、`fenceLang(en) === 'en' && fenceLang(zh) === 'zh'`、`en.level === zh.level`，且区间 `[en.map[1], zh.map[0])` 每一原始行均匹配纯 ASCII 空白行 `RAW_BLANK_LINE`（`/^[ \t]*$/`，拒绝 `>`、`>  >`、`U+00A0`、正文、链接引用定义 `[ref]: /url` 与脚注定义 `[^a]: ...`）时，构成一对 `{ enIdx: i, zhIdx: i + 1, en, zh }` 并消费 `zh`（`i += 2`）。

> 边界说明：发布回执（`report-format-check.js`）、篇幅计数（`report-length.js`）与再审议预处理（`preprocessBilingualForReview`）三处统一保留现有 `report-format-check.js` 的精确 3 反引号单语言词原始行开闭栏与纯空行口径，并用 `markdown-it` token 过滤位于外层普通代码块、Type-7 HTML 块等非双语上下文中的误识别；因此引用块内配对（`> \`\`\`en ... > \`\`\`zh`）、列表首行标记开栏（`- \`\`\`en`）及 `>= 4` 空格缩进列表内配对同样不计入配对，既有页面渲染器 `src/lib/markdown.js` 保持不改（其 `md.renderer.rules.fence` 仅检查相邻 `fence` token 首词语言，对 `~~~en`/`~~~zh`、` ````en ````、` ```en title `、引用块/`>= 4` 空格缩进列表及未闭合围栏存在已知差异）。

### 4.2 发布格式检查（`src/lib/report-format-check.js`）

`analyzeFencePairs(text, opts)` 委托 `src/lib/bilingual-fences.js` 采用严格 3 反引号单语言词口径统计（不改动 `src/lib/markdown.js` 渲染行为），保持原返回字段 `{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }` 不变：

1. 使用 `try/catch` 包裹整段解析与统计逻辑：一旦 `markdown-it` 解析或内部处理抛出任何异常，记录告警日志并 Fail-Safe 返回保守零统计 `{ en_fences: 0, zh_fences: 0, pairs: 0, unpaired: 0, strictly_alternating: false }`，保证非阻断发布回执（含已创建草稿后的 `format_check`）绝不演变为 500；
2. 正常路径下调用 `splitFrontMatterRaw(text).body` 剥离合法 Front Matter（非法头部不抛异常）；
3. 对规范化后的正文运行 `findBilingualPairs`，按 `isStrictBilingualFence(t, lines)` 统计全部合法 3 反引号单语言词 `en` 围栏总数 `en_fences` 与 `zh` 围栏总数 `zh_fences`（未严格闭合的双语开栏仍计入 `en_fences`/`zh_fences` 与 `unpaired`，不进入 `pairs`；引用块 `> \`\`\`en `、`>= 4` 空格缩进列表及 `- \`\`\`en ` 不满足 `RAW_BILINGUAL_OPEN`，均不计入）；
4. `pairs = result.pairs.length`，`unpaired = en_fences + zh_fences - pairs * 2`，`strictly_alternating = pairs > 0 && pairs * 2 === en_fences + zh_fences`。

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

1. **前置入口长度守卫与 Fail-Safe 异常包裹**：
   - 定义入口最大预处理字节/字符硬上限 `MAX_PREPROCESS_CHARS = 4 * 1024 * 1024`（支持单测通过可选参数覆盖）；
   - 函数入口第一时间判断 `if (rawSource.length > maxPreprocessChars)`：在**任何物理拆行（`splitPhysicalLines`）、初次全文解析（`findBilingualPairs`）、局部解析（Stage 1）以及候选重解析之前**立即早退，直接返回 `{ markdown: rawSource, detected: false, stripped: false, pairs: 0, strippedPairs: 0, preservedPairs: 0 }`，保障 15 MiB 等超大上传报告在 `claim` 路径 $O(1)$ 跳过、零同步解析开销；
   - 整个预处理主体由 `try/catch` 包裹：一旦 `markdown-it` 解析或内部处理抛出任何异常，记录告警日志并 Fail-Safe 返回 `{ markdown: rawSource, detected: false, stripped: false, pairs: 0, strippedPairs: 0, preservedPairs: 0 }`。
2. **物理行拆分**：`const { prefix, body } = splitFrontMatterRaw(rawSource)`；将 `body` 拆为物理行记录数组 `{ text, eol }`（保留 `\r\n` / `\r` / `\n` / EOF 状态），执行一次 `findBilingualPairs(bodyNorm)` 得到 `origTokens`、`origEnv` 与 `pairs`。若 `pairs.length === 0`，直接返回 `{ markdown: rawSource, detected: false, ... }`。
3. **Stage 1：线性局部预筛与独立绑定基线（$O(\sum |en|)$）**：
   对每对的 `en.content` 单独执行一次轻量 `md.parse(enPadded, enEnv)`（只解析围栏自身内容，不重解析外部正文），满足下列任一情况即直接剔除（保守保留）：
   - `en.content.trim() === ''`（空英文内容）；
   - `enEnv.references` 非空或 `enEnv.footnotes?.refs` 非空（防止英文内 `[ref]: /english` 或 `[^a]: ...` 泄漏或覆盖围栏外同名引用/脚注定义）；
   - `en` 内部出现未闭合 `fence`（使用**通用 CommonMark 闭合判定** `!isClosedFence(t, enLines)`，支持反引号与 `~~~mermaid` 等波浪号围栏，不套用外层 3 反引号严格限制）或延伸至末尾的未闭合 CommonMark Type 1–5 `html_block`（`<pre|script|style|textarea>`、`<!--`、`<?`、`<!A`、`<![CDATA[`）。
   对通过初筛的配对，提取其独立 `enTokens` 中全部 `inline.children` 的有序参考绑定签名序列 `localBindings`（同时涵盖三类受 `env.references`/`env.footnotes` 影响的 token：**`link_open`（`href`/`title`）、`image`（`src`/`title`/`content`/alt）与 `footnote_ref`（内部/外部目标标识）**；未配对定义的 `[Evidence][ref]` 或 `![Evidence][ref]` 在独立解析时均不产生外链/外图绑定）。若 `candidates` 为空，直接返回原 `rawSource`（`detected: true, stripped: false`）。
4. **缩进前缀与候选构建（`buildReplacementLines`）**：
   - 因配对的 `en` 开栏行严格匹配 `RAW_BILINGUAL_OPEN`（`/^ {0,3}```[ \t]*en[ \t]*$/i`），其首个 `` ` `` 前的前缀 `indent = openLine.slice(0, openLine.indexOf('`'))` 仅可能为 `0–3` 个 ASCII 空格（不含 `>` 或 `- ` 等列表标记）：非空展开行前置 `indent`，空行输出 `''`；
   - 在 `padMode === 'auto'` 时，若 `enStart > 0 && !RAW_BLANK_LINE.test(prevLine)` 则前置空行 `''`，若 `zhEnd < bodyLines.length && !RAW_BLANK_LINE.test(nextLine)` 则后置空行 `''`；在 `padMode === 'none'` 时不额外插入前后空行。
5. **统一预算前置解析器与批次 5 重安全校验（`tryFullParse` + `verifyBatch`）**：
   - **前置预算守卫 `tryFullParse(str, md, budget)`**：所有全文重解析入口（Stage 2 首次批量校验、Stage 3 二分拆解、EOF 哨兵校验以及 Stage 3 最终联合校验）在调用 `md.parse(str, env)` **之前**，均必须先检查 `budget.parses >= 1 && budget.chars >= str.length`；若任一不满足则**立即中止且不执行解析**（返回 `{ ok: false, budgetExceeded: true }`），满足后才扣减 `budget.parses -= 1; budget.chars -= str.length` 并解析 `str`。
   - **`verifyBatch` 5 重校验**：通过 `tryFullParse(candStr, md, budget)` 解析拼接后的候选全文并核对：
     1. **引用与脚注环境不变（`envRefsEqual(origEnv, candEnv)`）**：`candEnv.references` 的全部 key、`href`、`title` 与 `origEnv.references` 完全一致，`candEnv.footnotes?.refs` 的 key 集合与 `origEnv.footnotes?.refs` 完全一致；
     2. **未改动区间结构不变**：步进核对每个未改动段的 `(type, tag, level)` 一致、替换前紧邻已结束 token 不延伸进替换内容首行、替换后继 token 的 `map[0]` 精确偏移 `delta`；
     3. **替换区内闭合与容器一致**：每个替换区间的 token 切片非空、首 token `level === en.level`、全区 `level >= en.level` 且 `map[1] <= candEnd`、无未闭合 `fence`（使用通用 `isClosedFence`，兼容内嵌 `~~~mermaid` 等波浪号围栏）与 Type 1–5 `html_block`；
     4. **替换区链接、图片与脚注实际绑定不变**：提取候选全文各替换切片 `inside` 内全部 `inline.children` 的 `link_open`（`href`/`title`）、`image`（`src`/`title`/`content`）与 `footnote_ref` 绑定序列，要求与 Stage 1 记录的 `localBindings` 完全一致；若 `en` 原先未绑定的 `[Evidence][ref]`、`![Evidence][ref]` 或 `[^note]` 展开后新绑定到了围栏外分析段落中的定义，立即判校验失败并保守保留该对；
     5. **EOF 哨兵校验**：若最后一个被替换配对的 `zhEnd === bodyLines.length`，通过同一个 `tryFullParse(sentinelStr, md, budget)`（同样在解析前核对并扣减预算）解析文末附加 `\n\nSENTINEL_PARAGRAPH\n` 的候选全文，验证末尾段落仍为 `level === 0` 且内容为 `SENTINEL_PARAGRAPH`（若哨兵步预算不足同样按 `budgetExceeded` 处理）。
6. **Stage 2 & Stage 3：快速通过 + 有界二分回退**：
   - **硬预算常量**：`MAX_FULL_REPARSES = 16`、`MAX_TOTAL_REPARSE_CHARS = 4 * 1024 * 1024`（`4 MiB` 累计重解析字符总上限）。
   - **Stage 2（快速路径）**：先用 `padMode = 'auto'` 对全体 `candidates` 批量运行完整 `verifyBatch`；若仅有 `1` 对候选且非因预算超限失败，再尝试 `padMode = 'none'`。
   - **Stage 3（有界二分回退）**：若整批非因预算超限失败且 `candidates.length > 1`，在 `budget` 剩余额度内二分排查，收集各自已单独通过完整 `verifyBatch` 的子集，并在合并全部通过子集后**必须再次执行完整的 `verifyBatch`（含 5 重校验与适用时的 EOF 哨兵校验）**，防止跨对合并干扰（例如相邻 `1. Alpha` 与 `7. Beta` 合并为同一有序列表导致序号改变）。
   - **联合失败或预算耗尽兜底**：若联合 `verifyBatch` 未通过或预算不足，**绝不采用未经完整 `verifyBatch` 验证的合并结果**，而是仅回退采用此前已单独通过完整 `verifyBatch` 的最优安全子集（若无已验证安全子集则整篇回退保守保留原 `rawSource`，返回 `detected: true, stripped: false, strippedPairs: 0, preservedPairs: pairs.length`）。
7. **精确写回**：仅对最终通过完整校验集合中的 `[enStart, zhEnd)` 用展开行重建（沿用该配对原始换行风格与末尾 `zhEnd - 1` 的换行结尾），其余行及 `prefix` 逐字符保持原样，返回 `{ markdown: prefix + rebuiltBody, ... }`。

### 4.5 站点下发与执行器消费（`src/routes/topics.js`、`discuss/worker.py`）

1. **`src/routes/topics.js`**：
   - 仅在 `POST /internal/worker/claim` 处理器中，当 `res.topic.kind === 'report_review'` 且 `briefTopic.review && typeof briefTopic.review.markdown === 'string'` 时，生成浅拷贝并由 `try/catch` 保护附加：
     ```js
     let bilingual;
     try {
       bilingual = preprocessBilingualForReview(briefTopic.review.markdown);
     } catch {
       bilingual = { markdown: briefTopic.review.markdown, detected: false, stripped: false, pairs: 0, strippedPairs: 0, preservedPairs: 0 };
     }
     briefTopic.review = { ...briefTopic.review, bilingual };
     ```
     确保任何异常均不影响已提交租约的 `claim` 返回。
   - `GET /internal/worker/topics/:id`、数据库 `topics.source_snapshot` 与 `brief()` 函数均保持原样。
2. **`discuss/worker.py`**：
   - 新增纯函数 `resolve_bilingual_review(review)`：
     - 校验 `bi = review.get("bilingual")` 是否为 `dict`、`bi.get("markdown")` 是否为非空 `str`、`type(bi.get("detected")) is bool`、`type(bi.get("stripped")) is bool`，且 `not bi["stripped"] or bi["detected"]`；
     - 合法时：若 `bi["stripped"]` 为真返回 `(bi["markdown"], True, True)`；否则返回 `(review["markdown"], bi["detected"], False)`；
     - 缺失或任一校验失败时 Fail-Safe 返回 `(review["markdown"], False, False)`（当输入 `review` 非 `dict` 或缺有效 `markdown` 时返回 `("", False, False)`）。
   - **调度器私有讨论输入与提示状态固定（`STATE_DIR`，模型进程不可写）**：
     沿用既有 `save_report_snapshot` / `freeze_locked_clauses` / `_invalid_path` 的私有持久化模式，新增内容寻址快照与状态索引，避免已开始的任务在升级重领、站点回退或预处理降级时被覆盖导致 `input/report.md:<行号>` 引用错位：
     - 索引文件 `STATE_DIR / "report-review-inputs.json"`（按 `_topic_key(t)` 即 `f"{t['id']}:{t['publicId']}"` 索引，经 `_write_private_json` 原子写入）与内容寻址只读正文 `STATE_DIR / "report-review-inputs" / f"{sha256}.md"`（原子临时文件 + `os.replace`）；
     - 每条固定记录结构：`{ "topic": _topic_key(t), "sha256": str, "detected": bool, "stripped": bool, "source": "preprocessed" | "preserved" | "original" | "legacy_original" | "recovered_stripped", "pinned_at": str }`；
     - **`load_pinned_review_input(topic)`**：当 `topic` 非 `dict` 或缺少 `id`/`publicId`（如仅传入 `{ "kind": "report_review", "review": ... }` 的轻量单测桩）或索引中无该议题记录时返回 `None`；若索引 JSON 损坏、记录缺字段或类型不合法（`sha256` 非 64 位小写 hex、`detected`/`stripped` 非 `bool`、`stripped and not detected`、`topic != _topic_key(topic)`），Fail-Closed 抛出 `RuntimeError`；
     - **`pin_review_input(topic, text, detected, stripped, source)`**：计算 `sha256 = sha256(text.encode("utf-8"))`，写入内容寻址 blob 并原子更新索引；
     - **生命周期持久保留策略（不在 `/complete` 或 `cancel` 删除）**：因 `src/services/topics.js` 允许尚未更新目标报告的已完成或已取消 `report_review` 议题重新排队（执行器会继续复用既有工作目录及已完成阶段），固定记录与内容寻址快照随该 `topic_id` 生命周期在 `STATE_DIR` 持久保留，**`/complete` 与 `cancel` 后均不删除**，确保在 `>= 1.13.0` 执行器下「完成 → 取消 → 站点回退或预处理降级 → 重新排队重领」时 `input/report.md` 逐字节与提示状态均与原讨论一致；若在回滚至 `<= 1.12.2` 旧执行器期间确需对同一报告重新审议，直接按第 6 节规程按旧议题状态处理（已取消则直接新建，未取消则先取消再新建，严禁重排旧 `topic_id`）；
     - **`safe_file_exists(wd, *parts)`**：复用既有 `_open_dirs(wd, dirs)` 与 `os.open(_check_names([name])[0], os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, dir_fd=dfd)` 打开文件描述符，并经 `os.fstat(fd)` 校验 `stat.S_ISREG(st.st_mode) and st.st_nlink == 1`（**不读取文件内容**，不受 `safe_read` 的 `limit` 文件大小上限约束）；仅当目录或目标文件缺失（`FileNotFoundError`）时返回 `False`，遇到符号链接、非普通文件或多重硬链接时按 Fail-Closed 上抛 `OSError` / `UnsafePath`；
     - **`has_report_review_progress(wd)`**：通过 `any(safe_file_exists(wd, "sota", "stages", f"{key}.json") for key, _, _ in STAGES) or bool(safe_subdirs(wd, "runs")) or safe_file_exists(wd, "sota", "research.md")` 判定讨论是否已产生阶段产物（新任务缺失全部文件时安全返回 `False`；旧任务即便仅写出任意大小的 `sota/research.md` 尚未生成 `r1.json` 也能准确返回 `True`；任何符号链接篡改均 Fail-Closed 上抛）。
   - **`ensure_workdir(t)`（先 fail-closed 校验快照，再执行跨版本/回滚固定并始终走 `safe_write` 落盘）**：
     1. 先执行缺失快照 fail-closed 校验：若 `review` 为 `None`、非 `dict` 或 `review.get("markdown")` 为空/纯空白（即便混入伪造 `bilingual` 字段），仍按现有契约立即抛出 `ValueError("报告再审议缺少原报告快照")`；
     2. 计算当前下发状态 `live_md, live_detected, live_stripped = resolve_bilingual_review(review)` 与 `live_source = "preprocessed" if live_stripped else ("preserved" if live_detected else "original")`；
     3. 查询 `pinned = load_pinned_review_input(t)`，按三分支决定写入内容与固定状态：
        - **分支 A（`pinned` 已存在——已固定任务续做）**：读取 `STATE_DIR / "report-review-inputs" / f"{pinned['sha256']}.md"` 并校验 `sha256` 严格匹配（blob 缺失或摘要不一致则 Fail-Closed 抛出 `RuntimeError`）；**忽略本次 `claim` 携带或缺失的 `review.bilingual`**，无条件调用 `safe_write(wd, "input", "report.md", data=pinned_md)`（既锁定已固定的原稿或剥离稿行号、抵御站点回退或预处理降级导致的反向错位，又保留对模型篡改 `input/report.md` 的自动恢复与 `O_NOFOLLOW` 符号链接拒绝）；
        - **分支 B（`pinned` 不存在，但既有工作目录已产生阶段产物 `has_report_review_progress(wd)`——跨版本旧任务首次升级重领保护）**：经 `safe_read(wd, "input", "report.md")` 读取既有讨论输入（`FileNotFoundError` 视作 `None`，若为符号链接触发 `OSError` 则直接上抛 Fail-Closed）：
          - 若 `existing_md == review["markdown"]`：确认为旧版（`<= 1.12.2`）基于完整原稿启动并已产出首轮结果的在途任务，调用 `pin_review_input(t, review["markdown"], False, False, "legacy_original")` 将其永久锁定为原稿及原版提示状态，并调用 `safe_write(wd, "input", "report.md", data=review["markdown"])`，**严禁以剥离稿覆盖**，保障既有 `input/report.md:<行号>` 引用与原版提示口径完全不漂移；
          - 若 `live_stripped and existing_md == live_md`：调用 `pin_review_input(t, live_md, True, True, "recovered_stripped")` 并 `safe_write`；
          - 否则（已产生阶段产物却无固定记录且既有 `input/report.md` 缺失或与当前原稿、剥离稿均不匹配）：Fail-Closed 抛出 `RuntimeError`，拒绝静默覆盖；
        - **分支 C（`pinned` 不存在且尚未产生阶段产物——全新任务或首阶段尚未启动前重领）**：调用 `pin_review_input(t, live_md, live_detected, live_stripped, live_source)`（若 `t` 含 `id`/`publicId`），再调用 `safe_write(wd, "input", "report.md", data=live_md)`。
   - **`build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：当 `topic.get("kind") == "report_review"` 时，**优先读取 `pinned = load_pinned_review_input(topic)`**；若存在固定记录则严格使用 `(has_bilingual=pinned["detected"], stripped=pinned["stripped"])` 驱动三分支（确保在途续做全流程的提示口径与 `input/report.md` 绑定一致，不随升级、站点回退或预处理降级漂移）；仅在无固定记录时（如无状态轻量化单测桩）回退调用 `resolve_bilingual_review(topic.get("review"))`。**沿用现有篇幅要求向隔离席位传递的方式**，在所有 `has_bilingual == True` 的分支（全量剥离、部分剥离、全量保守保留）中，除约束宿主外，均在 `review_hint` 明确要求宿主**将英文事实核验与纯中文终稿约束写入任务书与正式 Council Task 传递给各隔离席位**（即便内联材料因保守保留仍带有 ` ```zh ` 译文围栏，各席位也须以英文原文为事实与推理依据，终稿统一输出无双语围栏的规范纯中文报告）：
     - **非双语 / 旧版固定原稿（`not has_bilingual`）**：`review_hint` 与现状一字不差（`"提交时的原报告全文快照见 {rel}/input/report.md。"` 等原始提示保持完全一致）；
     - **已剥离 / 部分剥离（`has_bilingual and stripped`）**：将首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 替换为 `"提交时的原报告经双语预处理后的讨论输入见 {rel}/input/report.md（已剥离可安全展开的成对 \`\`\`zh 译文围栏，保留英文原文正文与围栏外中文内容；若存在因结构或引用校验保守保留的配对，文中可能仍残留少量原双语围栏）。"`，明确要求宿主自身及在派发 Council Task 时通知各隔离席位以英文原文为事实与数据核验依据，终稿统一输出无 ` ```en ` / ` ```zh ` 双语围栏的规范纯中文研判报告；
     - **检测到双语但全量保守保留（`has_bilingual and not stripped`）**：保持首句 `"提交时的原报告全文快照见 {rel}/input/report.md。"` 不变（不虚报已剥离），明确要求宿主在任务书及派发 Council Task 时告知各隔离席位：输入因保守保留仍含原双语围栏，须以保留的英文原文为事实与推理依据、终稿统一输出无 ` ```en ` / ` ```zh ` 双语围栏的规范纯中文研判报告。
   - **`Worker.review_materials(self, wd, result)`**：对 `report_review` 优先取 `(self.topic.get("review") or {}).get("markdown")`（仅当非空 `str`）写入 `materials["original"]`，缺失时回退 `safe_read(wd, "input", "report.md")`。

---

## 5. 测试与验收

### 5.1 单元测试矩阵

| 测试文件 | 核心验收用例 | 预期结果 |
|---|---|---|
| `test/bilingual-fences.test.js` | 合法多行 YAML 标量头部（内含 ` ```en `/` ```zh `）、UTF-8 BOM、混合 `\r\n`/`\n`、非法 YAML/JSON 及不支持语言（`---js`） | `splitFrontMatterRaw` 与 `preprocessBilingualForReview` 全部正确切分并零异常放行，未触及行及换行逐字节保留 |
| `test/bilingual-fences.test.js` | 标准配对、相邻无空行、`0–3` 空格缩进列表内配对（如 `- 项\n\n  \`\`\`en`）、文末 `- Fact` 结尾，以及标准 3 反引号 `en`/`zh` 配对内嵌闭合 `~~~mermaid ... ~~~` 图表 | 准确配对并安全展开 `en`、剥离 `zh`，2 空格列表缩进保持连续；英文侧 `~~~mermaid ... ~~~` 原样保留且对应 `zh` 译文被剥离 |
| `test/bilingual-fences.test.js` | **引用式链接/图片与脚注双向防护**：1) `en` 内含 `[ref]: /english` 劫持外部；2) `en` 内仅写 `[Evidence][ref]` 或引用式图片 `![Evidence][ref]`（内部无定义）反绑围栏外 `[ref]: https://example.com/...`；3) `en` 内独立脚注定义/引用与外部互动 | Stage 1、`envRefsEqual` 与切片 `localBindings`（含 `link_open`、`image`、`footnote_ref`）拦截并保守保留（`stripped: false`），外部引用/图片语义不漂移 |
| `test/bilingual-fences.test.js` | 4 行引用定义 + `<custom>` Type-7 HTML 块、引用块内配对（`> \`\`\`en ... > \`\`\`zh`）、`>= 4` 空格缩进列表配对（如 `10. 项\n\n    \`\`\`en ...`）、列表首行带标记开栏（`- \`\`\`en`/`- \`\`\`zh`）、4 反引号闭栏（`\`\`\`en ... \`\`\`\``）、4 反引号开栏 ```` ````en ````/```` ````zh ````、` ```en title `/` ```zh title `、波浪号 `~~~en`/`~~~zh`、外层 4 反引号代码块、`U+00A0`/引用定义/脚注定义隔断、未闭合围栏 | 全部判 `pairs: 0`（其中引用块、`>= 4` 空格缩进列表及双侧 `- \`\`\`en`/`- \`\`\`zh` 的 `en_fences`/`zh_fences` 均为 `0`，单侧合法开栏但未严格闭合的仅计入 `unpaired`），`preprocessBilingualForReview` 对原文逐字节保留（`stripped: false`） |
| `test/bilingual-fences.test.js` | **入口超限前置早退、完整联合复验与异常 Fail-Safe**：1) `> 4 MiB` 双语报告（含大附录或大 `zh` 译文，注入计数 `md`）；2) 相邻有序列表对 `1. Alpha` / `7. Beta`；3) 10,000–20,000 对短标准对；4) 5,000 对冲突对；5) 注入抛错解析器 | 超限输入 `initialParses === 0` / `localParses === 0` / `candidateParses === 0` 且原样回退（`detected: false, stripped: false`）；相邻列表被联合完整 `verifyBatch` 拦截并仅采用单个已验证安全子集；抛错解析器安全返回且不抛出 |
| `test/report-length.test.js` | 纯中文、标准双语（只计 `zh`）、标准 3 反引号 `en`/`zh` 配对内嵌 `~~~mermaid ... ~~~`、双语+围栏外中文、隔断失效、引用块内配对/`>= 4` 空格缩进列表配对/波浪号/4 反引号/`en title` 不计字、排除章节内双语、合法多行 YAML + 非法 Front Matter、4 行引用定义 + `<custom>` Type-7 HTML 块 | 口径与 `findBilingualPairs` 一致；`zh` 侧 `~~~mermaid` 计 `0` 字，仅计 `zh` 常规正文；引用块与 `>= 4` 空格列表均 `pairs: 0` 且不误计 `zh` 字数；Type-7 HTML 块 `pairs: 0`，继续沿用 `report-length.js` 既有 `html_block` + `sanitizeHtml` 可见文本计字 |
| `test/report-publish-guards.test.js` | 既有全量测试（含 2 空格列表缩进 `- 项\n\n  \`\`\`en` 维持 `pairs: 1`）+ 引用块 `> \`\`\`en ... > \`\`\`zh` / `>= 4` 空格缩进列表 `10. 项\n\n    \`\`\`en ...` / 列表首行 `- \`\`\`en` 回归（`pairs: 0`）+ 非法 YAML/JSON/`---js` + 抛出异常解析器 Fail-Safe + 未闭合/波浪号/4 反引号/` ```en title `（固定与 `markdown.js` 渲染器差异）+ 外层代码块/4 行引用定义 + Type-7 块 | 既有契约全通，保留既有开闭栏及空行口径（仅通过 `markdown-it` 排除代码块/HTML 误识别），严格口径及已知差异由测试固定；解析异常返回保守零统计不产生 500 |
| `test/report-review.test.js` | 双语原稿提交后 `claim` 返回 `topic.review.bilingual`，`GET /internal/worker/topics/:id` 与 `source_snapshot` 不含 `bilingual`；非法 Front Matter 与注入异常在 `claim` 不抛错；**回滚双路径新建校验**：1) 已采用剥离稿的未写回完成态/失败态 `report_review` 经 `cancel` 置为 `cancelled`（清理待审草稿）后，调用 `createReportReview` 对同一原报告新建全新 `id`/`public_id` 的再审议且无旧 `resumeGuidance`；2) 回滚前已处于 `cancelled` 状态的剥离稿 `report_review`（此时再调 `cancel` 会返回 `409`），跳过 `cancel` 并直接调用 `createReportReview` 仍可新建全新 `id`/`public_id` 的再审议且无旧 `resumeGuidance` | `claim` 含只读 `bilingual` 且不异常中断；`GET /internal/worker/topics/:id` 通过既有 `assert.deepEqual(..., snapshot)`；未取消先 `cancel` 与已 `cancelled` 跳过 `cancel` 两条路径均成功创建独立新议题并立即可排队 |
| `discuss/test_worker.py` | 保留并扩展 `test_report_review_snapshot_is_written_and_reused_after_restart`（防篡改从 `STATE_DIR` 恢复、符号链接拒绝 `OSError`）与 `test_report_review_missing_snapshot_fails_closed`；覆盖 `resolve_bilingual_review` 降级、部分剥离/全量剥离/全量保守保留三态 `build_prompt`（均验证要求将英文事实核验与纯中文终稿约束写入 Council Task）、`Worker.review_materials` 原稿兜底，以及**生命周期与跨版本重领回归**：1) 全新任务首次领取（无 `research.md`、`runs/` 与阶段文件，`safe_file_exists` 返回 `False` 并走分支 C 固定与落盘）；2) `r1` 完成后或**仅写出正常大小（远超 `1` 字节）`sota/research.md` 尚未生成 `r1.json`** 的 `<= 1.12.2` 旧版在途任务跨版本携带 `stripped=True` 重领（分支 B 锁定原稿与原版提示），以及 `sota/research.md` 为符号链接时 fail-closed 抛 `OSError`；3) 已采用剥离稿的任务在**「`/complete` 完成 → 取消 → 站点回退（无 `bilingual`）或预处理降级（`stripped=False`）→ 重新排队重领」**后固定记录仍保留、`input/report.md` 逐字节与提示状态严格一致；4) 执行器先升再升站点；5) `STATE_DIR` blob 缺失/摘要不符及无固定记录且已有产物目录内容不匹配 fail-closed；**6) 回滚旧执行器场景下按状态新建 `report_review`（含回滚前已 `cancelled` 与回滚中取消两类旧剥离态议题）的 `run_topic` 路径验收**：在私有 `STATE_DIR` 预置回滚前已 `cancelled` 的旧剥离态议题（含 `report-review-inputs.json` `stripped=True`、`STATE_DIR/final-council` 待全员复审记录、`STATE_DIR/final-review` 与 `report-snapshots` 私有终稿，以及旧工作目录 `r1`–`r4` 已完成阶段产物），再由同一原报告直接新建全新 `id`/`publicId` 的 `report_review` 议题经实际 `Worker.run_topic` 路径执行至首次阶段调用前检查，验证新议题分配独立工作目录并写入完整原稿 `input/report.md`、`load_final_council` 返回 `None`、`stage_done(new_wd, "r1")` 为 `False`（强制从 `r1` 启动且绝不恢复旧议题的任何私有终稿、终审意见或剥离态固定记录） | `ensure_workdir` 缺失快照严格 `ValueError`；全新首领与仅有研究记录重领零误报；完成/取消/回退/降级重领后 `input/report.md` 与 `build_prompt` 提示状态均严格锁定不发生行号偏移；回滚前已取消与回滚中取消两类场景通过新建 `report_review` 走 `run_topic` 从 `r1` 全新执行、与旧 `final-council` / 终稿 / 终审意见零交叉；`STATE_DIR` 损坏或符号链接严格 fail-closed；`original.md` 始终来自完整原稿 |

### 5.2 验证命令

1. Node.js 单元测试全量回归：`npm test`（`node --test test/*.test.js`）
2. Python 执行器单测与契约测试：`python3 -m unittest discover -s discuss -p 'test_*.py'`（含 `discuss/test_worker.py` 与 `discuss/test_discussion_compat.py`）
3. 合并前与规范自检：`npm run check:sensitive`、`npm run check:pre-merge`、`node scripts/ci/check-design-docs.mjs docs/plans/issue-140-plan.md`
4. CI 与 `tri-agent-gate`：全量绿色通过，纯中文终稿按现有规约通过 `editorial_markers` 与 Codex 终审。

---

## 6. 风险与回滚

| 风险 | 应对策略 |
|---|---|
| 前后端滚动升级、站点回退或预处理降级 | 新增字段仅放在 `POST /internal/worker/claim` 响应体的 `topic.review.bilingual`：老执行器自动忽略多余 JSON 字段；新执行器校验失败或缺失字段时 Fail-Safe 回退 `review["markdown"]`。且任务一经启动即在 `STATE_DIR` 固定 `input/report.md` 与提示状态，并识别无固定记录的旧版在途任务，保证无论「执行器先升 / 站点先升 / 站点回退 / 预处理降级」续做时行号引用与提示口径均保持锁定。 |
| 极端多围栏或超大文档（如 `> 4 MiB`）导致 `claim` 阻塞事件循环或触发 `30s` 请求超时 | 入口率先按 `MAX_PREPROCESS_CHARS = 4 MiB` 早退，超大报告在拆行及初次解析前 $O(1)$ 回退原稿（零解析开销）；同时采用 3 阶段有界验证与前置 `tryFullParse` 预算守卫，超限时整篇或按已验证子集回退；所有解析入口均带 `try/catch` Fail-Safe 兜底，不阻塞租约或返回 500。 |
| 复杂 Markdown 结构、跨块引用/图片/脚注变化或跨对合并干扰 | 强制比对 `origEnv`/`candEnv` 与 `localBindings`（含 `link_open`、`image`、`footnote_ref`）及完整联合 `verifyBatch`（含 EOF 哨兵），未通过完整校验绝不采用合并结果；所有检测到双语的状态均将英文事实核验约束写入 Council Task 传递给隔离席位，`Worker.review_materials` 始终以未剥离完整原稿作为终审基准。 |
| 回归或回滚 | 无数据库结构迁移、无历史数据改写与无 `RENDER_VERSION` 变更：**回滚站点（执行器保持 `>= 1.13.0`）**时，所有在途及已完成待发布的可重排剥离态任务继续受 `STATE_DIR` 固定记录保护。**若将执行器本身回滚至 `<= 1.12.2`**（该旧版忽略 `STATE_DIR` 固定记录，无条件用完整原稿覆写 `input/report.md`、跳过已完成阶段，且重领旧 `topic_id` 时仍会从 `STATE_DIR/final-council`、`STATE_DIR/final-review`、`report-snapshots` 与 `resumeGuidance` 恢复旧终稿及终审意见），执行以下按状态穷举、无例外零污染规程：1) 回滚前排空在途剥离态任务，并依据 `STATE_DIR / "report-review-inputs.json"` 中 `stripped === true` 记录核出所有曾用剥离稿的旧 `topic_id` 清单（覆盖 `queued` / `discussing` / `failed` / `completed` / `cancelled`）；2) 旧执行器运行期间**严禁对清单中任何旧 `topic_id` 执行 `requeue`（不提供重排旧 `topic_id` 的例外路径）**；3) 旧执行器运行期间若确需对相关报告重新审议，**按旧议题当前状态分支处理**——**① 已处于 `cancelled`（回滚前已取消）**：不调 `cancel`（避免重复取消返回 `409`），直接从原报告调用 `createReportReview`（`src/services/topics.js:223`）新建再审议；**② 处于 `queued` / `discussing` / `failed` 或尚未写回原报告的 `completed`（`report_id` 为空）**：先调用 `cancel`（`src/services/topics.js:465`，置为 `cancelled` 并自动清理关联待审草稿），再从原报告调用 `createReportReview` 新建再审议；**③ 已写回原报告的 `completed`（`report_id` 非空）**：为不可重排终态，后续如需再审议直接针对新版本报告调用 `createReportReview`。上述新建议题拥有全新 `id`、`public_id` 与独立工作目录，天然与旧议题全部 `STATE_DIR` 私有状态及 `resumeGuidance` 完全隔离，保证以完整原稿从 `r1` 干净重启且对旧议题零污染。 |

---

## 7. 实施顺序

1. **站点共享核心**：新增 `src/lib/bilingual-fences.js`（`splitFrontMatterRaw`、`findBilingualPairs`、`analyzeFencePairs`、`preprocessBilingualForReview` 3 阶段有界校验与 `env` 引用守卫）及专项单测 `test/bilingual-fences.test.js`。
2. **格式检查与篇幅计数接入**：重构 `src/lib/report-format-check.js` 与 `src/lib/report-length.js` 复用 `src/lib/bilingual-fences.js`，补齐 `test/report-publish-guards.test.js` 与 `test/report-length.test.js`。
3. **站点接口接入**：更新 `src/routes/topics.js` 的 `POST /internal/worker/claim` 只读附加 `topic.review.bilingual`（`GET /internal/worker/topics/:id` 不变），补充 `test/report-review.test.js`。
4. **执行器薄消费与输入固定接入**：更新 `discuss/worker.py`（保留 `ensure_workdir` fail-closed 校验、新增 `resolve_bilingual_review`、`safe_file_exists` 与 `STATE_DIR` 私有输入/提示状态持久固定 `report-review-inputs.json`，并在完成/取消重排期间持续保留、更新 `build_prompt` 优先读取固定状态与三分支、保留 `Worker.review_materials` 原稿兜底），补充 `discuss/test_worker.py` 全新首领、仅 `research.md` 重领、完成取消回退重领与 fail-closed 回归测试。
5. **版本、发布记录、文档与锁定交付同步**：
   - 按语义化版本规则递增项目功能版本 minor 位（至 `1.49.0`，同步 `package.json`、`package-lock.json`、`README.md` 与 `CHANGELOG.md`）；
   - 同步递增 `discuss/worker.py` 顶部 `VERSION`（`1.12.2 -> 1.13.0`）；
   - 更新 `docs/discussion-worker.md` 头部版本/日期及「报告再次审议」章节（说明双语原稿经站点预处理留英文原文入组、终稿输出纯中文、Codex 终审仍以未剥离原稿作为 `original.md`）；
   - 核对 `discuss/discussion-group.lock`（`5b228194e990cb848513e4eb55d771062977d825`）与 `discuss/test_discussion_compat.py` 契约样本一致，运行全套单测与 `npm run check:pre-merge` / `npm run check:sensitive` 验证通过。

---

## 8. 方案收敛说明（替代前序 Python 解析器路线）

- **演进记录**：前序版本（至 `486f88f`）尝试在 `discuss/worker.py` 内以纯 Python 标准库重建 CommonMark 0.31.2 块级状态机与安全性重解析逻辑。在多轮双审中暴露出块级多行链接引用定义、Type-7 HTML 块、多层引用块空行 `>  >`、前置列表容器退栈基准及文末列表项判定等持续漂移；而 `99ca629` 将核心迁回 Node.js 单一真源后，进一步通过真实签名校准、引用定义守卫、有界批量校验与保留执行器 fail-closed 守卫完成了全链路闭合。
- **收敛结论**：本版方案以站点 `src/lib/bilingual-fences.js`（直接复用 `markdown-it` 与 `parseFrontMatter`）作为唯一真源，通过 `claim` 只读字段 `topic.review.bilingual` 交付给 `discuss/worker.py` 薄消费，在不新增 Python 第三方依赖、不改动数据库持久化、严格有界保护事件循环且完整覆盖 Issue #140 全部验收指标与合并交付物规范的前提下完成设计收敛。
