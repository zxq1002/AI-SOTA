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
1. 统一三处入口（`src/lib/report-format-check.js`、`src/lib/report-length.js`、`discuss/worker.py`）的双语候选围栏语法、空行判定与有效 front matter 边界：仅识别长度为 `>= 3` 个反引号（包含 ` ``` ` 与 ```` ```` ````）且 info 去除首尾 ASCII 空白后转小写精确为 `en` / `zh` 的闭合围栏；配对间隔仅允许只含 ASCII 空格（` `）与制表符（`\t`）的空行，行切分统一按 `\r\n` / `\r` / `\n` 规范化；front matter 解析失败时三端均回退为按正文扫描。执行器不再自行判断 YAML 是否有效：站点在领取时下发 `parseFrontMatter` 实际剥离的精确前缀 `review.frontMatter`（含 BOM；解析失败为空串，无 front matter 时为空串或仅 BOM），worker 按该前缀切分正文；旧快照缺失该字段或前缀与原文不匹配时，回退到与站点同口径的严格检测。
2. `countReportBodyWords` 对**任意容器内**的有效配对（同一列表项/引用块内相邻且闭合的 `en`/`zh`，以及顶层配对）中的 `zh` 围栏正文按常规 Markdown 正文计字；配对中的 `en` 侧、代码围栏/`html_block`/缩进代码块内部的围栏、孤立未配对围栏、普通代码块与 Mermaid 仍计 0 字；附录/目录/参考文献/更新历史章节内的双语围栏同样排除；非双语报告计字结果保持 100% 一致。
3. 双语报告在 `GET /admin/reports/:id/review` 与 `createReportReview` 中计算的 `originalBodyWords` 与默认 `report_body_max_words` 与中文正文体量对齐。
4. `discuss/worker.py` 通过容器感知的 CommonMark 块扫描器识别**任意容器内**的有效配对（按站点下发的 `review.frontMatter` 前缀跳过头部元信息，并跳过代码围栏、`html_block` 与缩进代码块内部的围栏；同一列表项/引用块内相邻且闭合的 `en`/`zh` 计入有效配对）；仅当配对中存在非空白英文正文，且**按实际待写文本**（含前后边界空行）推进后，后续原文行的块分类与容器路径相对原稿不发生改变、也不会把后续正文吞入围栏代码块、类型 1–5 HTML 或缩进代码块时，才剥离 `zh`、按开栏缩进 `open_indent` 去缩进提取 `en` 并保留所在列表/引用缩进写入 `input/report.md`；不满足安全展开条件或缺失可用英文正文时保留该对原样，全篇无实际剥离时保持原稿逐字节不变。
5. `preprocess_bilingual_report` 在同一次检测中独立返回 `(processed_text, has_bilingual_pairs, stripped)`：`build_prompt` 只要 `has_bilingual_pairs` 为真即要求终稿统一输出纯中文、不保留双语围栏；仅当 `stripped` 为真时才替换 `input/report.md` 的「原报告全文快照」表述并说明已保留英文原文供核验；非双语原稿提示词零变更。
6. `Worker.review_materials` 对 `report_review` 优先从站点快照 `topic["review"]["markdown"]` 生成终审材料 `original.md`，使讨论路径使用预处理输入、终审路径收到完整提交原稿。
7. 新增单测及全量 `npm test`、`npm run check:sensitive`、`npm run check:pre-merge` 全部通过。

---

## 2. 范围与非目标

### 2.1 本次范围

- 修改 `src/lib/report-format-check.js`：将 `analyzeFencePairs` 升级为基于 `MarkdownIt` 与 `parseFrontMatter`（失败回退正文）的容器感知围栏配对统计，统一支持 3+/4+ 反引号、`~~~` 屏障随父容器结束与 ASCII 空行判定，同时保持返回字段结构及既有闭合列表内配对断言不变。
- 修改 `src/lib/report-length.js`：`countReportBodyWords` 支持任意容器内有效配对的 `zh` 围栏正文计字，并统一 ASCII 空行判定。
- 修改 `src/lib/front-matter.js`：新增 `frontMatterPrefix(input)`，返回 `parseFrontMatter` 实际剥离的精确前缀（含 BOM；解析失败为空串，无 front matter 时为空串或仅 BOM），作为三端共享的正文边界来源。
- 修改 `src/routes/topics.js`：`POST /internal/worker/claim` 处理器在 `brief(t)` 结果上仅对 `report_review` 附加只读字段 `review.frontMatter`；`GET /internal/worker/topics/:id` 继续返回原始 `review`（不新增字段），`test/report-review.test.js` 的 `topic.review` deepEqual 不需要修改；不写入 `source_snapshot`，无数据库迁移。
- 修改 `discuss/worker.py`：
  - 新增容器感知的双语围栏解析与预处理函数 `parse_bilingual_fence_pairs`、`preprocess_bilingual_report`（按 `review.frontMatter` 切分正文，缺失时回退严格 `_front_matter_end`；含拼接上下文展开安全性检查）；
  - 接入 `ensure_workdir`（写入预处理后的 `input/report.md`）与 `build_prompt`（基于同一次检测的 `has_bilingual_pairs` 与 `stripped` 分别控制纯中文终稿约束及 `input/report.md` 英文原文核验说明）；
  - 更新 `Worker.review_materials`：从 `topic["review"]["markdown"]` 读取 `original.md` 交付终审。
- 补齐 `test/front-matter.test.js`、`test/topics.test.js`、`test/report-publish-guards.test.js`、`test/report-length.test.js` 与 `discuss/test_worker.py` 的单测与交叉回归用例。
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
   - `src/routes/topics.js`：`POST /internal/worker/claim` 经 `brief(t)` 为 `report_review` 下发 `kind: "report_review"` 与 `review: JSON.parse(t.source_snapshot)`（含不可变原稿快照 `markdown`、`title`、`seq`、`label`、`docDate`）。本次仅在 **claim 处理器**中额外计算 `review.frontMatter = frontMatterPrefix(review.markdown)`，即站点 `parseFrontMatter` 实际剥离的精确前缀（含 BOM；解析失败为空串，无 front matter 时为空串或仅 BOM），使 worker 与站点共享同一正文起点；`GET /internal/worker/topics/:id` 的 `brief(t)` 响应保持原样，避免改变既有读取契约。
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
| 已有（本次修改） | `src/lib/report-format-check.js` | `analyzeFencePairs`、拟复用 `MarkdownIt` 与 `parseFrontMatter` | `test/report-publish-guards.test.js`、`test/report-mcp.test.js` |
| 已有（本次修改） | `src/lib/report-length.js` | `countReportBodyWords`、拟新增 `collectBodyParts` / `isPairedZhFence` | `test/report-length.test.js` |
| 已有（本次修改） | `src/lib/front-matter.js` | 拟新增 `frontMatterPrefix`（返回站点实际剥离的精确前缀） | `test/front-matter.test.js` |
| 已有（复用调用，不改） | `src/services/topics.js` | `createReportReview`、`complete` | `test/report-length.test.js` |
| 已有（本次修改） | `src/routes/topics.js` | `GET /admin/reports/:id/review`、`POST /internal/worker/topics/:id/report-length`、claim 的 `review.frontMatter`（GET 不变） | `test/report-length.test.js`、`test/topics.test.js` |
| 已有（本次修改） | `discuss/worker.py` | `ensure_workdir`、`build_prompt`、`Worker.review_materials`、拟新增 `parse_bilingual_fence_pairs` / `preprocess_bilingual_report` | `discuss/test_worker.py`、`test/worker.test.js` |
| 已有（本次补充测试） | `test/front-matter.test.js` | `frontMatterPrefix` 对 BOM、孤立 CR、重复键、非法 JSON 与无 front matter 的边界 | 本身 |
| 已有（本次补充测试） | `test/report-publish-guards.test.js` | 4 反引号、容器结束屏障、`U+00A0` 间隔、孤立 CR 与重复键/非法 JSON front matter 回归 | 本身 |
| 已有（本次补充测试） | `test/report-length.test.js` | 双语计字、容器排除与列表/引用配对、`U+00A0` 间隔、孤立 CR 与重复键/非法 JSON front matter、`createReportReview` 单测 | 本身 |
| 已有（本次补充测试） | `discuss/test_worker.py` | 容器排除与列表/引用配对、`review.frontMatter` 边界、后缀比较展开安全、空 `en` 提示拆分与双路径终审原稿单测 | 本身 |
| 已有（代码阶段同步文档） | `docs/discussion-worker.md` | 「报告再次审议」「报告正文篇幅」章节及头部版本基线 | `test/version.test.js` |

### 4.2 统一双语围栏语法、空行判定与严格配对规则

`src/lib/report-format-check.js`、`src/lib/report-length.js` 与 `discuss/worker.py` 对“有效 `en`/`zh` 配对”遵循同一套围栏语法、换行/空行判定与配对规则：

1. **行规范化与 ASCII 空行判定**：
   - 三端均按 CommonMark 规范先将 `\r\n` 与孤立 `\r` 统一为 `\n` 后再按 `\n` 切分（Python 侧显式使用 `.replace("\r\n", "\n").replace("\r", "\n").split("\n")`，不使用会误切 `\v`、`\f`、`\u2028` 等字符的 `splitlines()`）。该规范化只作用于**正文的 Markdown 块扫描**；front matter 边界由站点 `parseFrontMatter` 在**原始文本**上确定（§4.5.1），不先做换行归一化，避免把孤立 `\r` 分行错误提升为有效 front matter。
   - 空行严格与 Markdown 块解析一致：**仅允许空串或只含 ASCII 空格（` `）与制表符（`\t`）的行**（JS 用 `/^[ \t]*$/`，Python 用 `re.fullmatch(r"[ \t]*", line) is not None`）。禁止使用 `String.prototype.trim()` 或 `str.strip()` 判定空行，从而避免将不换行空格 `U+00A0`、全角空格 `U+3000` 等非 ASCII 空白误判为空行。
2. **CommonMark 围栏边界与容器终止**：
   - 开栏行（当前容器正文缩进阈值之上最多 3 空格，按 CommonMark 4 列制表位展开前导 `\t`）：匹配 `^ {0,3}(`{3,}|~{3,})([^\n]*)$`；若围栏字符为 `` ` ``，其 info 字符串不得包含 `` ` ``。记录 `char`（`` ` `` 或 `~`）、`fence_len`、`open_indent`（前导空白列数 `0..3`）与 `info`。
   - 闭栏行：匹配同字符 `char`、长度 `>= fence_len` 且其后仅有 `[ \t]*` 的 `^ {0,3}(`{3,}|~{3,})[ \t]*$`。未闭合的围栏在到达文档末尾或**退出所属父容器**（如列表项因退回外层缩进结束、或引用块结束）时立即终止，并标记 `closed = false`。
   - 所有合法围栏（含无语言 ` ``` `、```` ````markdown ````、`~~~` 等）均在其所属容器内作为完整围栏块消费内部行，使块内示例 ` ```en ` / ` ```zh ` 不泄漏到外层参与配对，同时容器内的未闭合屏障（如列表内缩进 `  ~~~`）在退回顶层时随之终止，不吞掉后续顶层配对。
3. **双语候选资格**：
   - 仅**闭合**（`closed = true`）的反引号围栏（`char === '`'`，`fence_len >= 3`，统一支持 3 反引号与 4+ 反引号写法），且去除首尾 ASCII 空白（`[ \t]*`）并转小写后精确等于 `en` 或 `zh` 时，才具有双语候选资格（不匹配 `en title="x"` 等多词 info、含 `U+00A0` 尾缀的 info 与波浪线 `~~~en`）。
4. **容器范围与有效配对（`report-length.js` 与 `worker.py`）**：
   - 篇幅计数与讨论组预处理识别**同一容器内相邻且闭合的 `en`/`zh` 围栏**：顶层、列表项内、引用块内均可；要求两者处于同一容器帧（`markdown-it` 中 `level` 相同且词元直接邻接），间隔仅 ASCII 空行。列表项内示例 `- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` ` 与顶层配对一样计入 `zh` 字并参与预处理，展开时保留列表内容缩进（`open_indent` 相对当前容器计算，内容行保留容器缩进，不把英文拉出列表）。
   - **排除范围**：有效 front matter、`html_block`（`<!-- ... -->`、`<pre>...</pre>` 等类型 1–7）、普通代码围栏（无语言/`markdown` 等）内部、缩进代码块（4 空格/制表符）、未闭合围栏与无语言围栏不作为配对来源；引用链接定义（`[ref]: ...`）按 CommonMark 在块起始处消费，避免其后的类型 7 HTML 行被误判为段落。
   - **既有接口兼容说明**：`src/lib/report-format-check.js` 作为发布回执的非阻断格式统计，须保持 `test/report-publish-guards.test.js` 中对**同一闭合列表项内**缩进 `en`/`zh` 围栏返回 `pairs: 1` 的既有断言（与 `src/lib/markdown.js` 渲染器在词元流中邻接配对的口径一致）；本次把该口径同步到计字与预处理，不再保留“发布回执算一对、计字/执行器跳过”的有意差异。
5. **严格配对判定**：
   - 按顺序扫描同一容器层级内邻接的块序列，当且仅当第 `k` 块为闭合 `en`、第 `k + 1` 块为闭合 `zh`（无中间段落、引用链接定义 `[ref]: ...`、非空行或其它块），且第 `k` 块闭栏行到第 `k + 1` 块开栏行之间**仅有 ASCII 空行**（引用块内先剥离 `>` 前缀，列表内按容器缩进归一后再以 `/^[ \t]*$/` 判定）时，构成一对有效配对，随后指针步进 2。
   - 中间插非空行（含仅含 `U+00A0` 的行）、顺序颠倒（`zh` 在前）、孤立单侧、连续 `en`/`en`/`zh` 中落单的首个 `en`、跨容器边界以及任一侧未闭合均不配对。

### 4.3 改动步骤一：发布检查围栏语法与容器对齐（`src/lib/report-format-check.js`）

1. **复用 `MarkdownIt` 与 `parseFrontMatter` 替代无容器感知的逐行正则**：
   - 引入 `MarkdownIt({ html: true, linkify: true })`（与 `src/lib/markdown.js`、`src/lib/report-length.js` 一致）及 `parseFrontMatter`（`try { body = parseFrontMatter(body).content; } catch {}`，使合法 front matter 被剥离、非法 front matter 与站点一致按正文处理）。
   - 将 `body` 统一 `\r\n?` → `\n`，切分 `lines = normalized.split('\n')`，并以确保结尾含 `\n` 的 `src = normalized.endsWith('\n') ? normalized : normalized + '\n'` 调用 `md.parse(src, {})` 获取 `tokens`。该预处理抽取为共享 helper `parseBodyTokens(body, parser)`，**由调用方传入自己的 MarkdownIt 实例**：`report-format-check.js` 传其 `md`，`report-length.js` 传已注册 `footnote` 的 `parser`，保持现有脚注用例（`正文[^a]` + `[^a]: ...` 仍计 2 字）；`countReportBodyWords` 不得直接 `parser.parse(body)`，否则末尾无换行的未闭合围栏会被 map 公式误判为闭合。
   - 对每个 `t.type === 'fence'` 词元计算：
     - `closed`：因 `src` 末行必含 `\n`，`markdown-it` 对每行内容均在 `t.content` 保留一个 `\n`，故闭合围栏精确满足 `Array.isArray(t.map) && t.map[1] - t.map[0] === contentLines + 2`（其中 `contentLines = t.content ? t.content.split('\n').length - 1 : 0`），而到达 EOF 或因父容器结束而自动终止的围栏满足 `t.map[1] - t.map[0] === contentLines + 1`（`closed = false`）。
     - `lang`：当 `t.markup[0] === '`'` 时取 `t.info.replace(/^[ \t]+|[ \t]+$/g, '').toLowerCase()`；若为 `'en'` 或 `'zh'` 则计入对应 `en_fences` / `zh_fences`（无论是否闭合，延续原语义）。
   - 配对判断：遍历 `tokens`（与 `src/lib/markdown.js` 渲染器一致），当 `tokens[k]` 与 `tokens[k + 1]` **在词元流中直接邻接**、同为 `type === 'fence'` 且 `tokens[k].level === tokens[k + 1].level`、均为闭合的反引号围栏（`lang` 依次为 `'en'` 与 `'zh'`），并且逐行验证 `lines[x]`（`tokens[k].map[1] <= x < tokens[k + 1].map[0]`）在移除任意层引用块前缀 `^[ \t]*(?:>[ \t]?)+` 后满足 `/^[ \t]*$/`（可拦截被 `markdown-it` 的 `strip_references` 移除的 `[ref]: ...` 定义行以及 `U+00A0` 间隔）时，计为 1 对并 `k += 2`。闭栏统一由词元 map 公式判定（§4.4），不以原始行缩进为准。
   - 效果：
     - 同一闭合列表项内的 `- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` ` 在 `tokens` 中仍相邻且均闭合，继续返回 `pairs: 1`；
     - 列表项内两空格缩进未闭合的 `  ~~~` 在退回顶格 ` ```en ` 时随列表容器自动终止（`closed: false`），后续顶层 ` ```en ` / ` ```zh ` 正常识别为 `pairs: 1`；
     - `en`/`zh` 之间插 `U+00A0` 行、普通代码块屏障（```` ````markdown ```` 与无语言 ` ``` `）、4 反引号嵌套均与计数器和执行器完全一致。
2. **保持返回结构不变**：
   - 继续返回 `{ en_fences, zh_fences, pairs, unpaired, strictly_alternating }`，不改动 `src/routes/report-mcp.js` 调用方与现有回执 schema。

### 4.4 改动步骤二：篇幅计数器（`src/lib/report-length.js`）

1. **提取可递归的正文收集辅助函数 `collectBodyParts(tokens, lines, parts, opts)`**：
   - 将当前 `countReportBodyWords` 的 `tokens` 遍历抽离为 `collectBodyParts(tokens, lines, parts, { topLevel = true, allowBilingual = true })`，返回结束时的 `atStart` 状态。
   - **仅当 `topLevel === true` 时**：保留首个一级标题（`!titleSeen && t.tag === 'h1' && atStart`）与文首元信息（`atStart && lines.every(METADATA)`）跳过逻辑；`topLevel === false`（`zh` 块内部）不跳过首个标题或前导行。
   - **共享解析预处理**：`countReportBodyWords` 在调用 `parser.parse` 前必须使用与 `analyzeFencePairs` 相同的 `parseBodyTokens(body, parser)`（统一换行并确保末尾 `\n`，并传入各自注册了所需插件的实例）；否则 `zh` 未闭合且末行无换行时，`t.content` 无换行、map 跨两行，`contentLines + 2` 会误判为闭合。
   - **章节排除作用域隔离**：`excludedLevel` 归属单次 `collectBodyParts` 调用。外层 `## 目录`、`## 附录`、`## 参考文献`、`## 更新历史` 的排除状态覆盖其下的双语围栏；`zh` 块内部出现小节标题不会污染外层。
2. **同容器配对 `zh` 围栏识别与计数（`isPairedZhFence`）**：
   - 在 `excludedLevel === null && allowBilingual` 下遇到 `t.type === 'fence'` 时检查：
     - `prev = tokens[i - 1]` 满足 `prev.type === 'fence' && prev.level === t.level`（同一容器层级且词元直接邻接，顶层、列表项内、引用块内均适用）；
     - 双方均为反引号围栏（`prev.markup[0] === '`' && t.markup[0] === '`'`，含 ` ``` ` 与 ```` ```` ```` 等）；
     - 去除首尾 ASCII 空白 `[ \t]*` 并转小写后，`prev` 为 `'en'` 且 `t` 为 `'zh'`；
     - `isClosedFence(t)` 统一使用 §4.3 的词元 map 公式：`contentLines = t.content ? t.content.split('\n').length - 1 : 0`，闭合当且仅当 `t.map[1] - t.map[0] === contentLines + 2`；该判定提取为两处 JS 共用的 helper（由 `src/lib/report-format-check.js` 导出或等价共享模块），`report-length.js` 直接复用，不再各写一套。由于不看原始行缩进，引用块 `>` 与 4+ 空格缩进的列表续行也能正确判定。间隔行先移除 `^[ \t]*(?:>[ \t]?)+`，再要求剩余部分匹配 `/^[ \t]*$/`；`[ref]: ...` 定义行与 `U+00A0` 仍被拒绝。
   - 命中有效配对时，用既有 `parser.parse(t.content, {})` 解析 `t.content`，并调用 `collectBodyParts(innerTokens, innerLines, parts, { topLevel: false, allowBilingual: false })`；若收集到非空文本则置外层 `atStart = false`。
   - `html_block` **保留既有可见文字计字**（继续用 `sanitizeHtml` 提取），仅不把 HTML 块内部的围栏作为双语配对来源；`code_block` 缩进代码块、配对 `en` 侧、未配对围栏、普通代码块与 Mermaid 不计字；列表/引用容器内的有效配对按 `zh` 正文计字。

### 4.5 改动步骤三：执行器预处理、提示词与终审原稿保留（`discuss/worker.py`）

1. **正文边界由站点下发与容器感知扫描器（`frontMatterPrefix`、`review.frontMatter`、`parse_bilingual_fence_pairs`）**：
   - **站点侧精确前缀 `frontMatterPrefix(input)`（`src/lib/front-matter.js`）**：调用 `parseFrontMatter(input)`；成功时返回 `input.slice(0, input.length - content.length)`，即站点实际从正文中剥离的精确前缀（`parseFrontMatter` 已处理 BOM，因此返回的 `prefix` 在存在 BOM 时包含 BOM）；解析失败时返回 `''`（与站点“解析失败保留原文”的回退一致）；无 front matter 时返回被站点移除的 BOM 前缀（通常为空串）。`src/routes/topics.js` 的 **claim 处理器**在 `brief(t)` 结果上附加 `review.frontMatter = frontMatterPrefix(review.markdown)`；GET `/internal/worker/topics/:id` 不附加，不写入 `source_snapshot`，无数据库迁移。
   - **Worker 切分 `_split_site_front_matter(text, front_matter)`**：仅当 `isinstance(front_matter, str)` 且 `text.startswith(front_matter)` 时返回 `(front_matter, text[len(front_matter):])`；否则回退 `_front_matter_end(text)`（旧快照或字段异常）。由于前缀由站点 `parseFrontMatter` 一次性决定，孤立 CR、重复 `title`、`---js`、BOM、孤立 `---` 水平线等边界不再由 Python 复刻 YAML 语义，三端天然一致。
   - **旧快照回退 `_front_matter_end(text)`（raw-text 语义，不先规范化换行）**：
     - 去掉 BOM 后要求首行以 `---` 开头且第 4 个字符不是 `-`；用 `\r?\n|$` 定位首行行尾，`lang` 仅接受空、`yaml`、`yml`、`json`（其余返回 `('', text)`，与站点抛错后按正文处理一致）。
     - 用 `\r?\n---[ \t]*(?:\r?\n|$)` 在首行之后查找闭栏；找不到时返回 `('', text)`（例如仅用孤立 `\r` 分行的头部不会被视为有效 front matter，与站点 `CLOSE_RE` 一致）。
     - `json` 使用严格 `json.loads`（拒绝 `NaN`/`Infinity`/注释/尾随逗号）；`yaml` 使用纯标准库保守校验：空块或仅 `#` 注释可通过；拒绝前导制表符、未闭合引号/流式括号、非 `|`/`>` 块标量下的保留指示符，以及**同一映射层重复键**（对齐 `js-yaml` 对 `duplicated mapping key` 的拒绝）。
     - 校验通过时返回 `(prefix, content)`，`prefix` 为原文中与 `content` 对应的精确前缀；否则 `('', text)`。回退路径只服务旧快照与直接调用测试，新领取一律使用站点下发的 `frontMatter`。
   - **行规范化与前导辅助**：
     - `_split_md_lines(text)`：先 `.replace("\r\n", "\n").replace("\r", "\n")`，再 `.split("\n")`（避免 Python `splitlines()` 误切 `\v`/`\f`/`\u2028` 等字符）。
     - `_is_blank_line(line)`：`re.fullmatch(r"[ \t]*", line) is not None`（仅认 ASCII 空格与制表符）。
     - `_expand_leading_tabs(line)`：按 CommonMark §2.2 以 4 列制表位展开行首连续空格与 `\t`，返回 `(expanded_line, leading_cols)`，保证 `\t```en` 识别为 `leading_cols = 4` 而非 0–3 空格开栏。
   - **容器感知块状态机（基于容器帧栈 `frames`）**：
     - 每个容器帧维护 `(kind, indent, active_fence, active_html, in_paragraph, in_indented_code)`，栈底固定为顶层根帧 `("root", 0, ...)`；进入引用块 `>` 或列表项（计算正文缩进阈值 `W`）时压入子容器帧，退出容器时自动连带终止该容器内未闭合的 `active_fence` 与 `active_html`（类型 6–7 遇 `_is_blank_line` 终止，类型 1–5 仅在闭合标签/结束标记或容器销毁时终止）：
       1. **`active_fence` 优先**：当前帧处于围栏内时，仅检查当前帧容器缩进下的闭栏行（`leading_cols - frame_indent <= 3` 且同字符、长度 `>= fence_len`、尾部仅 `[ \t]*`）后退出；内部任意文本（含 `<!--`、`- `、` ```en `）不触发容器切换。
       2. **`active_html`（CommonMark §4.6 类型 1–7）**：
          - 类型 1（`<(?:pre|script|style|textarea)(?:[\s>]|$)`）、类型 2（`<!--`）、类型 3（`<\?`）、类型 4（`<![A-Za-z]`）、类型 5（`<!\[CDATA\[`）：可跨空行延续，直至匹配对应闭合标记（`</\1>`、`-->`、`?>`、`>`、`]]>`，含同行起止）；
          - 类型 6（标准块级 HTML 标签）与类型 7（仅在 `not in_paragraph` 时启动的单标签起止行）：延续至下一个 `_is_blank_line` 结束。
       3. **容器回退与懒惰续行**：处于子容器帧时，若当前行不满足该容器续行条件（如非引用行且非可懒惰续行段落，或 `leading_cols < frame.indent` 且不能懒惰续行段落），逐层弹出退出的子容器帧（随之终止其中未闭合的 `active_fence`/`active_html`），再在外层帧重新判定该行。
       4. **缩进代码块**：在 `not in_paragraph` 且相对当前容器 `leading_cols - frame_indent >= 4` 时标记缩进代码块并跳过；在 `in_paragraph` 下 `>= 4` 属段落续行同样不打开围栏。围栏开栏可中断段落（CommonMark），因此 `in_paragraph` 不阻止 fence 启动；它只影响缩进代码块与类型 7 HTML 的启动。
       5. **引用链接定义**：在 `not in_paragraph` 且无 `active_fence`/`active_html` 时，若行匹配 `^ {0,3}\[(?:\\.|[^\]\\\n])+\]:`（支持 `\]` 等转义标签）且 destination/title 符合 CommonMark 定义语法（支持同行或下一行标题、尖括号 destination），消费定义行（可多行）并保持在块起始状态：仅含定义的行不开启段落，后续非定义行才开启段落。若行以 `^ {0,3}\[` 开头但本行尚无 `]:`，在最多 3 行内继续拼接标签行（允许标签内换行，不含空行），出现 `]:` 后按同一规则解析并消费；**仅当命中上述定义起始形状（含跨行后得到的 `]:`）但无法完整解析 destination/title 时**，才把当前容器标记为 `uncertain`，在该容器内禁用配对直到下一个空行或容器边界；普通链接 `[原文](https://example.com)` 不以 `]:` 结尾，不进入该回退，也不禁用配对。这保证 `[ref]: ...`、`[a\]]: ...` 与跨行标签后的类型 7 HTML 行仍在 `not in_paragraph` 下启动 HTML 块。
       6. **任意容器帧的围栏收集与严格配对**：每个容器帧维护最近一个已闭合的兄弟块；在任意帧（根、列表项、引用块）捕获并闭合的围栏块记录 `open_idx`、`close_idx`、`closed`、`char`、`fence_len`、`open_indent`（相对当前帧内容缩进）、`info`，并把 `zh` 与**同一帧内紧邻的已闭合 `en`**（间隔行先剥离当前容器引用前缀 `>` 与容器缩进后全部满足 `_is_blank_line`）配对，输出有效配对列表 `[(en_b, zh_b, frame_id), ...]`。引用块帧在围栏开闭与空行判定前先剥离当前层 `>` 前缀，列表帧按 `frame.indent` 归一；围栏内部的示例、HTML 块内部、缩进代码块、未闭合围栏不进入配对；退出容器时随容器销毁其未闭合状态。

2. **拼接上下文中的展开安全性检查、英文去缩进提取与边界补全（`preprocess_bilingual_report(text, front_matter=None)`）**：
   - 先按 §4.5.1 切出 `(prefix, body)`；仅对 `body` 做扫描与重组，输出时原样保留 `prefix`。`has_bilingual_pairs` 仅由 `body` 中的有效配对决定。
   - 返回统一具名三元组 `BilingualPreprocessResult(text, has_bilingual_pairs, stripped)`（支持按 `(report_md, has_bilingual_pairs, stripped)` 解包）：
     - `has_bilingual_pairs = bool(pairs)`：反映是否检测到至少一对严格有效配对（**与是否实际剥离解耦**）。
     - `stripped`：反映**是否实际剥离了至少一对安全可展开且含非空白英文正文的双语块**。
   - 若 `pairs` 为空，直接返回 `BilingualPreprocessResult(text, False, False)`。
   - **容器状态随输出推进**：对 `body` 规范化换行并切分 `lines` 后，维护已确定输出的正文行 `out` 与 `state_out`（对 `out` 运行同一块状态机得到的容器帧栈、`active_fence`、`active_html`、段落与缩进代码状态，包含尚未结束的列表/引用容器）。每对（含列表/引用容器内的配对）的安全检查从 `state_out` 的克隆出发，而不是从顶层根状态出发。
   - **原稿状态基线与实际待写文本**：预先按行扫描 `lines[:i]` 一次，得到每个行位点的 `orig_state[i]`（同一块状态机）；每对使用 `orig_state[zh_b["close_idx"] + 1]` 作为原稿基线，使用 `state_out` 的克隆作为候选基线。按最终写入规则生成 `candidate_block`：前边界空行（`out` 非空、`out[-1]` 非空、`en_lines[0]` 非空时补 `_container_blank(state_out.frames)`）→ `_dedent_fence_lines(en_lines, open_indent)`（保留当前帧容器缩进）→ 后边界空行（`en_lines[-1]` 非空且紧随的原文行非空时补 `_container_blank(state_after_en.frames)`，其中 `state_after_en` 是克隆 `state_out` 并推进 `en_lines` 后的状态）。这样 `> ```en` 自身开启引用块时，后边界是 `>` 而不是裸空行，引用块不会被切断。`_container_blank` 返回仅含当前容器前缀的空行（顶层为 `""`，引用块为 `>`，列表内为对应缩进或 `    > ` 等组合前缀），**不得在引用块内插入裸空行**；由此 `> 导语`、英文、`> 分析` 展开后仍在同一引用块。若 `en` 或 `zh` 开栏行在反引号前含列表标记（`- `、`+ `、`* `、`1. ` 等），替换会删除创建容器的标记；候选文本必须保留该标记并重新缩进内容，无法保证时直接 `not safe_unwrap`。引用块前缀 `>` 可随 `en_lines` 原样保留。安全检查与最终写入必须使用同一个 `candidate_block`，不得只在检查时补空行。
   - **`safe_unwrap` 判定（逐行后缀比较）**：
     - `has_usable_en = any(not _is_content_blank(line, pair_frame) for line in en_lines)`：`pair_frame` 是该对捕获围栏时的容器帧（包含开栏行自身创建的引用块/列表项，不能只看 `state_out`）；`_is_content_blank` 先剥离该帧的容器前缀（引用块 `>`、列表缩进）与围栏内容缩进，再按 ASCII 空白判定；引用块内仅有 `>` 的行不算英文正文，避免把唯一中文译文删除。
     - 候选侧从 `state_out` 克隆并按 `candidate_block` 推进；原稿侧从 `orig_state[zh_b["close_idx"] + 1]` 出发；随后对 `lines[zh_b["close_idx"] + 1:]` 的每一行同时推进两份状态；
     - 对每个非 ASCII 空行比较块分类（段落/标题/列表项/围栏/HTML/缩进代码）与容器路径；出现差异即 `not safe_unwrap`；
     - 若两份状态在某个非空行前完全一致（帧栈、`active_fence`/`active_html`、`in_paragraph`、缩进代码一致），后续行必然一致，可提前判定安全；
     - 扫描到文末时，比较两侧的**安全性状态**：`active_fence`、类型 1–5 `active_html`、缩进代码与容器帧栈必须一致，且候选不得新引入未闭合块；`in_paragraph` 允许因普通段落自然结束而不同（例如原稿以闭合围栏收尾、末尾无换行，候选以英文段落收尾）。类型 6–7 HTML 已在空行处终止，不计入差异。
     - `witness`（紧随的首个非空行）只作为快速拒绝路径，不能替代后缀比较与末尾状态比较；扫描遇到 `uncertain` 容器时保守保留该对。
   - **不可安全展开或无可用英文正文**：将 `lines[en_b["open_idx"] : zh_b["close_idx"] + 1]` 原样追加到 `out`，并把这段原文喂给 `state_out`，不剥离该对（外层 `en`/`zh` 围栏继续把内部未闭合块限定在英文块内，后续正文不会被吞）。
   - **安全展开**：把 `candidate_block` 原样追加到 `out` 并喂给 `state_out`（包含前后边界空行）；同时记录替换区间 `[en_open_start, zh_close_end)` 与按该区间原始 EOL 风格渲染的 `candidate_text`，`stripped_count += 1`。`state_out` 因而保留未结束的列表/引用容器，供下一对安全检查使用。
   - **只替换配对区间，保留区间外字节**：不重新拼接规范化行；维护 `body` 原始字符串与每行起止偏移（保留 `\r\n`/`\n`），按替换区间从后往前应用 `candidate_text`，区间外内容逐字节原样保留。这样 CRLF 原稿中未配对围栏、普通代码块和普通段落不会被改成 LF。`candidate_text` 的行分隔使用该区间起始行原有的 EOL（无 EOL 时用 `\n`），插入的边界空行同此风格。
   - 若 `stripped_count == 0` 或替换后正文为空，返回原稿 `text` 逐字节不变；否则返回 `prefix + 替换后的 body`，保留原文末换行风格。
   - **关键回归样例**：
     - **列表上下文未闭合围栏**：`- 前文\n```en\n    ```js\n    sample\n```\n```zh\n译文\n```\n  后续中文分析`。单独扫描英文片段时 4 空格在顶层是缩进代码块；但 `out` 中列表项未结束，展开后 4 空格相对列表正文只有 2 空格，会打开未闭合 `js` 围栏并吞掉 `  后续中文分析`。后缀比较在该行发现分类变化，判定不安全并保留该对。
     - **块段合并**：`En` 紧贴 `zh` 闭栏、后面紧跟 `  第一段`；若检查时不写入后边界空行，检查时是两段、落盘后却合并为一段。按实际 `candidate_block` 写入后边界空行，后缀比较确认 `  第一段` 仍是独立段落。
     - **后续块吞并**：英文以 `- Fact` 结尾，`zh` 后依次是 `  第一段`、空行、`    ```js`、`  后续分析`；首个非空行只是列表内段落，但后缀比较在 `js` 围栏处发现 `  后续分析` 由正文变为代码，判定不安全并保留该对。

3. **接入 `ensure_workdir(t)`、`build_prompt` 与 `Worker.review_materials`**：
   - **`ensure_workdir(t)`**：在 `t.get("kind") == "report_review"` 校验 `review["markdown"]` 非空后，调用 `report_md, _, _ = preprocess_bilingual_report(review["markdown"], review.get("frontMatter"))`，通过 `safe_write(wd, "input", "report.md", data=report_md)` 落盘。
   - **`build_prompt(wd, stage, topic=None, feedback=None, exa_research=False)`**：在 `if topic and topic.get("kind") == "report_review":` 分支中，对 `raw_review_md = (topic.get("review") or {}).get("markdown")` 与 `front_matter = (topic.get("review") or {}).get("frontMatter")` 执行一次检测：`_, has_bilingual_pairs, stripped = preprocess_bilingual_report(raw_review_md, front_matter)`（非字符串时均为 `False`），并**分别决定**两处提示：
     - **当 `stripped` 为 `True`（`input/report.md` 实际剥离了译文）**：
       1. 替换 `review_hint` 首句中把 `{rel}/input/report.md` 称为「提交时的原报告全文快照」的表述，改为：
          > 「本任务是已有报告的再次审议，管理员审议要求见 {rel}/input/topic.md，预处理后的讨论输入见 {rel}/input/report.md（已剥离可核验英文对照段的原中文译文，保留英文原文与围栏外中文内容；提交时的完整原报告仍由调度器保存并在独立终审时提供）。」
       2. 在 `review_hint` 末尾补充英文原文核验与纯中文终稿双约束：
          > 「原报告为中英对照格式，讨论输入已保留英文原文供事实核验，请直接基于英文原文与已有分析开展核验和研判；各轮工作稿与终稿须统一输出规范的纯中文报告，不要保留 ```` ```en ```` / ```` ```zh ```` 双语围栏。」
     - **当 `has_bilingual_pairs` 为 `True` 且 `stripped` 为 `False`（检测到有效双语配对，但因仅有空 `en` 或未闭合块回退而保留完整原稿）**：
       1. 保持首句「提交时的原报告全文快照见 {rel}/input/report.md。」不变（与磁盘实际内容一致）；
       2. 不注入「已剥离译文、保留英文原文可供核验」的表述，但**仍**在 `review_hint` 末尾注入纯中文终稿约束：
          > 「原报告包含中英对照双语围栏；各轮工作稿与终稿须统一输出规范的纯中文报告，不要保留 ```` ```en ```` / ```` ```zh ```` 双语围栏。」
     - **当 `has_bilingual_pairs` 为 `False`**：提示词保持零变更。
   - **`Worker.review_materials(self, wd, result)`**：在 `if (self.topic or {}).get("kind") == "report_review":` 分支中，优先读取不可信快照原稿 `orig = ((self.topic or {}).get("review") or {}).get("markdown")`；当 `isinstance(orig, str) and orig.strip()` 时设 `materials["original"] = orig`，仅当其缺失时才回退读取 `safe_read(wd, "input", "report.md")`。由此保证：
     - 讨论组宿主与隔离席位按实际预处理结果读取 `wd/input/report.md`；
     - Codex 终审通过 `original.md` 收到站点下发的完整原报告（含原有 `en`/`zh` 双语段落），可准确核对 `review_request` 第 6 条的版本升位幅度。

### 4.6 接口、契约与失败路径

- **内部接口契约**：仅 `POST /internal/worker/claim` 的 `review` 新增向后兼容的只读字段 `frontMatter: string`（站点 `parseFrontMatter` 实际剥离的精确前缀，含 BOM；解析失败为空串，无 front matter 时为空串或仅 BOM），`GET /internal/worker/topics/:id` 保持原响应不变（`test/report-review.test.js` 的 deepEqual 不受影响）；不写入 `source_snapshot`，无数据库迁移。旧 worker 忽略该字段，新 worker 在字段缺失或与 `markdown` 前缀不匹配时回退 `_front_matter_end`。`POST /internal/worker/topics/:id/report-length`、`POST /internal/worker/topics/:id/complete` 及 `analyzeFencePairs` 的请求/响应字段无破坏性变更。
- **失败路径**：
  - `report_review` 缺少 `review["markdown"]` 或为空白：沿用 `ensure_workdir` 既有行为抛出 `ValueError("报告再审议缺少原报告快照")`。
  - **孤立 CR 分行的 front matter**：站点 `parseFrontMatter` 的 `CLOSE_RE` 只认 `\r?\n`，该头部不会被视为有效 front matter，按正文返回（`frontMatter = ''`）；`countReportBodyWords` 与 `analyzeFencePairs` 将其中的 `en`/`zh` 按正文处理。worker 收到空前缀后从第 0 行扫描，剥离配对 `zh` 并注入纯中文终稿约束，三端结果一致。
  - **重复 `title` 键**：`js-yaml` 抛出 `duplicated mapping key`，`frontMatterPrefix` 捕获后返回 `''`；计字与发布回执按正文处理，worker 同样从第 0 行扫描并剥离 `zh`，不再出现“站点按正文、执行器按 YAML 跳过”的分裂。
  - 原稿仅含空 `en` 块与有正文的 `zh` 块：
    - `countReportBodyWords` 仍统计 `zh` 正文字数；若管理员显式选择 1000～20000 合法上限发起再审议，`preprocess_bilingual_report` 返回 `(原稿, True, False)`，`ensure_workdir` 将完整原稿写入 `input/report.md`，`build_prompt` 保留「原报告全文快照」表述且不注入「英文原文可供核验」，同时仍注入「终稿须输出纯中文、不要保留双语围栏」要求。
  - **列表/引用容器内的有效配对**：`- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` `、`1. 项...` 与 `> ` 引用块内的 `en`/`zh` 计入 `zh` 字并参与预处理；展开时保留容器缩进，不把英文拉出列表/引用。发布回执、计字与 worker 三端一致。
  - **引用链接定义 + 类型 7 HTML**：`[ref]: https://example.com\n<custom>\n...en/zh...`（无空行）、转义标签 `[a\]]: ...` 或跨行标签 `[来源\n一]: ...` 由站点/worker 按 HTML 块处理，`analyzeFencePairs` 返回 0 对、计字 0、worker 返回 `(原稿, False, False)` 且不注入双语提示；状态机在块起始处消费引用定义（支持 `\]` 转义与最多 3 行的跨行标签），仅对“`]:` 形状但 destination/title 解析失败”的疑似定义进入 `uncertain`；普通链接 `[原文](https://example.com)` 不触发该回退，后续闭合 `en`/`zh` 仍正常配对。
  - **配对自身开启引用块**：原稿以 `> ```en ...` 开头时，`state_out` 仍在根层；后边界必须用推进英文后的 `state_after_en.frames` 生成 `>`，否则裸空行会切断引用块。断言展开后导语、英文、分析仍在同一引用块。
  - **容器前缀下的空英文**：引用块内 `en` 只有 `>` 行时，剥离容器前缀后为空白，`has_usable_en=False`；保留该对与原中文译文，仍注入纯中文终稿提示。
  - **CRLF 区间外逐字节保留**：只替换配对区间，区间外（含普通代码块、未配对围栏与普通段落）保持原 CRLF；`candidate_text` 使用区间起始行的 EOL，插入的边界空行同风格。
  - **开栏行自带列表标记**：`- ```en` 同时创建列表项，替换开栏行会删除 `- ` 标记；候选文本无法保证保留容器标记时直接保留该对（`has_bilingual_pairs=True, stripped=False`），仍注入纯中文终稿约束。
  - **无后续正文的新引入未闭合块**：`en` 末尾开启未闭合 ```js 或 `<!--` 且 zh 后仅有空行时，文末比较安全状态；候选 `active_fence`/`active_html`/缩进代码/容器帧与原稿不等即保留该对，不把未闭合块写入 `input/report.md`。若只是正常段落结束（如闭合围栏收尾、无末尾换行），`in_paragraph` 差异不触发保留。
  - **拼接上下文中存在未闭合块**：`en` 片段单独看可能只是缩进代码块，但与 `out` 中未结束的列表/引用拼接后会打开未闭合围栏或类型 1–5 HTML；安全检查按实际 `candidate_block`（含前后边界空行）与 `orig_state` 对后续行做逐行后缀比较：
    - 若该对不安全：`preprocess_bilingual_report` 保留该对原样并写入 `input/report.md`（返回 `(原稿, True, False)`），后续中文分析不被吞入代码块，且 `build_prompt` 仍要求纯中文终稿；
    - 若另有可安全展开的有效对：不安全对保留原样，其余有效对剥离 `zh` 并展开 `en`（`stripped=True`），后续中文分析与其它配对均按原文正文正常解析。
    - 典型样例一：`- 前文\n```en\n    ```js\n    sample\n```\n```zh\n译文\n```\n  后续中文分析` 判定为不安全并保留；即使 `js` 围栏在 `en` 内闭合，只要后续中文仍缩进 2 空格，展开后它相对列表正文仍是列表续行，而原稿顶层围栏已结束列表，容器路径改变，同样保留；只有后续中文顶格（0 缩进）时才可安全展开。
    - 典型样例二：英文以 `- Fact` 结尾，`zh` 后依次为 `  第一段`、空行、`    ```js`、`  后续分析`；首个非空行看似安全，但后缀比较在 `js` 围栏处发现 `  后续分析` 由正文变为代码，判定不安全并保留该对。
    - 后边界：`En` 紧贴 `zh` 闭栏后接中文时，写入必须补后边界空行；检查使用同一 `candidate_block`，避免检查时两段、落盘后合并成一段。
  - 原稿以 `---json` 开头但内部为非法 JSON 且后接 `---`：站点 `parseFrontMatter` 抛出异常并按正文处理（计入 `zh`），`frontMatterPrefix` 返回 `''`；worker 从第 0 行按正文扫描，剥离配对 `zh` 且注入纯中文输出约束。
  - 若宿主机升级前已有进行中的双语再审议任务，恢复领取时 claim 处理器仍会按当前 `parseFrontMatter` 重新计算 `frontMatter` 并随 claim 下发；`ensure_workdir` 据此更新 `input/report.md`，同时 `review_materials` 始终从 `topic["review"]["markdown"]` 提供完整 `original.md`。

---

## 5. 测试与验收

### 5.1 对应 Issue 与设计约束的自动化测试

1. **`test/report-publish-guards.test.js`（发布检查对齐）**：
   - 新增 4 反引号双语对照原稿（含块内嵌套 ` ```js ` 与 ` ```mermaid `）断言：`analyzeFencePairs` 返回 `pairs: 1, unpaired: 0, strictly_alternating: true`。
   - 新增普通代码块屏障用例：```` ````markdown ```` 示例块与无语言 ` ``` ` 块内部的 ` ```en ` / ` ```zh ` 返回 `pairs: 0`。
   - **容器结束屏障回归**：保留既有闭合列表内配对（`- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` `）返回 `pairs: 1`，并断言同一原稿在 `countReportBodyWords` 中计入 `zh`、在 worker 中剥离 `zh` 且保留列表缩进；新增列表项内两空格缩进未闭合 `  ~~~` 写入示例后直接退回顶格开启有效 ` ```en ` / ` ```zh ` 对的用例，断言 `analyzeFencePairs` 返回 `pairs: 1`（屏障随列表容器结束，不吞噬后续顶层配对）。
   - **三端共用 `U+00A0` 间隔回归**：`en` 闭栏与 `zh` 开栏之间存在只含不换行空格 `U+00A0` 的行，断言 `analyzeFencePairs` 返回 `pairs: 0, unpaired: 2`。
   - **front matter 边界对齐（与 `parseFrontMatter` 共用样例）**：孤立 CR 分行且以 `---` 包住 `notes: |`（其后留一空行）与两空格缩进 `en`/`zh` 的头部（站点按正文处理）断言 `pairs: 1`；同一头部加入重复 `title` 键（`js-yaml` 拒绝）断言同样按正文识别 `pairs: 1`；有效 YAML front matter 内的 `en`/`zh` 示例断言 `pairs: 0`。
   - **连续 `en`/`en`/`zh`（三块均闭合）**：首个 `en` 落单，第二个 `en` 与 `zh` 成对，断言 `pairs: 1`（与 `markdown.js` 的邻接渲染一致）。
   - **引用块与深层列表闭栏**：`> ```en\n> a\n> ```\n>\n> ```zh\n> 甲\n> ``` ` 与 `10. 项\n\n     ```en\n     a\n     ```\n\n     ```zh\n     甲\n     ``` ` 均返回 `pairs: 1`；闭栏由词元 map 判定，间隔行移除 `>` 前缀后判定为 ASCII 空行。
   - **引用定义转义标签**：`[a\]]: https://example.com\n<custom>\n...en/zh...`（无空行）断言 `pairs: 0`（定义被消费，示例归入类型 7 HTML 块）。
   - **跨行引用定义标签**：`[来源\n一]: /ref\n<custom>\n...en/zh...`（无空行）断言 `pairs: 0`；标签可跨行、不可含空行。
   - **无末尾换行的闭栏判定**：` ```en\nEnglish\n```\n```zh\n中文 `（`zh` 未闭合且末行无换行）断言 `pairs: 0`；` ```en\nEnglish\n```\n```zh\n中文\n``` `（闭合且末行无换行）断言 `pairs: 1`，两处 JS 共用 `parseBodyTokens` 补 LF。
   - **列表内嵌引用**：`10. 项\n\n    > ```en\n    > English\n    > ```\n    >\n    > ```zh\n    > 中文\n    > ``` ` 断言 `pairs: 1`（间隔行按容器前缀归一后为空行）。
   - **普通链接紧邻双语对**：`[原文](https://example.com)\n```en\nEnglish\n```\n```zh\n中文\n``` ` 断言 `pairs: 1`，普通链接不以 `]:` 结尾，不触发 `uncertain`。

2. **`test/report-length.test.js`（篇幅计数与再审议发起）**：
   - 标准 `en`/`zh` 成对围栏（0 个或多个空行）：只计 `zh`、不计 `en`；同一份 4 反引号双语原稿（含嵌套 ` ```js ` / ` ```mermaid `）计数仅统计 `zh` 正文。
   - `zh` 围栏内部常规 Markdown 要素（`###` 小标题、列表、表格、加粗、行内代码、链接仅计显示文字、忽略 URL 与图片）正常计字，嵌套代码块与 Mermaid 不计字。
   - 围栏外中文 + 双语混合，以及位于 `## 附录` / `## 更新历史` / `## 目录` / `## 参考文献` 下的对照块整节排除（计 0 字）。
   - 配对失效与真正排除的容器（与 Python 侧共用等价样例）：中间插非空行（含 `[ref]: ...` 与**三端共用只含 `U+00A0` 的隔断行**）、顺序颠倒、孤立 `en`/`zh`、未闭合围栏、`<!-- ... -->` HTML 注释内双语示例、引用块/列表项内的普通代码围栏或缩进代码块内部示例、普通 ```` ````markdown ```` 块内示例均不按双语配对计字（`zh` 译文计 0 字）。
   - **列表/引用容器内的有效配对**：`- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` ` 与 `1. 项\n\n   ```en\n   a\n   ```\n\n   ```zh\n   甲\n   ``` ` 中的 `zh` 正常计字，与发布回执、渲染器一致；展开时保留列表/引用缩进。
   - **引用块与深层列表闭栏**：`> ```en ... > ```zh ...` 与 `10. 项\n\n     ```en ...` 的 `zh` 正常计字；`isClosedFence` 只依赖词元 map，不受 `>` 前缀或 4+ 空格续行影响。
   - **HTML 可见文字计字**：`<div>中文正文</div>` 等 `html_block` 仍按既有 `sanitizeHtml` 计可见文字（4 字），仅其内部围栏不参与双语配对；纯中文报告计字结果与现状一致。
   - **无末尾换行与列表内嵌引用**：` ```zh ` 未闭合且末行无换行时计 0 字；闭合时正常计 `zh`；`10. 项\n\n    > ```en ...` 的 `zh` 正常计字（共享 `parseBodyTokens` 与容器归一）。
   - **普通链接紧邻双语对**：`[原文](https://example.com)` 后直接接闭合 `en`/`zh`，`zh` 正常计字，不因 `[` 开头被禁用。
   - **共享解析器脚注回归**：`正文[^a]\n\n[^a]: 脚注参考资料` 仍计 2 字；`report-length` 传注册 footnote 的 parser，`report-format-check` 传其 md，`parseBodyTokens` 只做换行/补 LF，不替换调用方实例。
   - **连续 `en`/`en`/`zh`（三块均闭合）**：首个 `en` 落单，第二个 `en` 与 `zh` 成对，`zh` 计字；若首个 `en` 未闭合导致后续被吞，归入“未闭合围栏”用例（计 0 字）。
   - **front matter 边界对齐（与 `parseFrontMatter` 共用样例）**：孤立 CR 头部与重复 `title` 头部均按正文解析并计入 `zh` 字数；有效 YAML front matter 内的示例计 0 字，确保与 `analyzeFencePairs`、worker 三端一致。
   - **非法 JSON front matter 回归（与 Python 侧共用样例）**：原稿以 `---json` 开头、下方含非法 JSON 与顶层 `en`/`zh` 对、末尾有独占一行的 `---`，断言 `countReportBodyWords` 按正文解析并计入 `zh` 字数。
   - `createReportReview` 与 `GET /admin/reports/:id/review` 集成测试：围栏外 200 字 + 配对 `zh` 1200 字不再报不足 1000 字错误，默认 `report_body_max_words` 等于 1400。

3. **`discuss/test_worker.py`（预处理、提示词与终审双路径）**：
   - **三入口一致样例**：同一份 4 反引号双语原稿在预处理中展开 ```` ````en ````（保留已闭合的内部 ` ```js ` / ` ```mermaid `）并剥离 ```` ````zh ````，返回 `has_bilingual_pairs=True, stripped=True`；`build_prompt` 替换「原报告全文快照」表述并同时注入英文原文核验与纯中文终稿输出提示。
   - **三端共用 `U+00A0` 间隔回归**：同一份在 `en` 闭栏与 `zh` 开栏之间夹入仅含 `U+00A0` 行的原稿，`preprocess_bilingual_report` 返回 `(原稿, False, False)`（原样保留），`build_prompt` 不注入双语/纯中文提示。
   - **容器排除与列表/引用有效配对**：`<!-- ... -->` HTML 注释内双语示例、4 空格与 `\t` 缩进代码块、有效 YAML/JSON front matter 内示例、```` ````markdown ```` 示例块内 ` ```en ` / ` ```zh ` 保持原样返回 `(text, False, False)` 且 `build_prompt` 不注入双语提示；`- 项\n\n  ```en\n  a\n  ```\n\n  ```zh\n  甲\n  ``` `、`1. 项...`、`10. 项...` 与 `> ```en\n> a\n> ```\n>\n> ```zh\n> 甲\n> ``` ` 引用块内的有效配对返回 `stripped=True`，展开后保留列表/引用前缀与缩进；列表内缩进未闭合 `  ~~~` 后退回顶格开启有效 `en`/`zh` 对的用例仍正常剥离 `zh`。
   - **开栏行自带列表标记**：`- ```en\n  En\n  ```\n\n  ```zh\n  译\n  ``` ` 的 `en` 开栏行同时创建列表项，替换会删除 `- ` 标记；断言保留该对（无法保留容器标记时不展开），`has_bilingual_pairs=True, stripped=False`，并仍要求纯中文终稿。
   - **引用定义转义标签**：`[a\]]: https://example.com\n<custom>\n...en/zh...`（无空行）保持原样返回 `(原稿, False, False)`，不注入双语提示；疑似定义无法解析时进入 `uncertain`，同样不展开。
   - **连续 `en`/`en`/`zh`（三块均闭合）**：首个 `en` 落单保留，第二个 `en` 与 `zh` 成对，`preprocess_bilingual_report` 剥离 `zh` 并保留第二个 `en`（`stripped=True`），与发布回执/计字一致。
   - **非法 JSON front matter 回归（与站点共用样例）**：以 `---json` 开头、含非法 JSON 与顶层 `en`/`zh` 对、末尾独占一行 `---` 的原稿，`frontMatterPrefix` 返回 `''`（站点 `parseFrontMatter` 抛错），`_front_matter_end` 回退同样得到空前缀；`preprocess_bilingual_report` 按正文剥离 `zh` 并展开 `en`（`has_bilingual_pairs=True, stripped=True`），`build_prompt` 注入纯中文输出约束。
   - **`review.frontMatter` 前缀路径**：`ensure_workdir` 与 `build_prompt` 使用 claim 下发的 `review.frontMatter` 切分正文；对有效 YAML/JSON front matter，断言 `input/report.md` 保留前缀且不把头部内的示例当作双语对；缺失字段时回退 `_front_matter_end` 并得到相同结果。
   - **展开边界未闭合块保护（拼接上下文）**：
     - **blocker 样例**：`- 前文\n```en\n    ```js\n    sample\n```\n```zh\n译文\n```\n  后续中文分析`。单独扫描英文片段时 4 空格是顶层缩进代码块，但 `out` 中列表项尚未结束，展开后 4 空格相对列表正文只有 2 空格，会打开未闭合 `js` 围栏并吞掉后续中文。断言 `preprocess_bilingual_report` 返回 `(原稿, True, False)`，该对保留原样，`  后续中文分析` 仍按正文解析；`build_prompt` 仍要求纯中文终稿。
     - **安全对照一（闭合但仍改变容器）**：同一结构但在 `en` 内把 ` ```js ` 闭合（`    ```js\n    sample\n    ``` `），后续 `  后续中文分析` 仍缩进 2 空格；展开后它相对列表正文是列表续行，而原稿顶层围栏已结束列表，容器路径改变，断言保留该对。
     - **安全对照二（顶格后续正文）**：同一结构但后续中文顶格（`后续中文分析`，0 缩进），展开后列表结束、中文在顶层，与原稿容器路径一致，断言可安全展开（`stripped=True`）。
     - **安全对照三**：去掉 `- 前文` 列表前缀后，`    ```js ` 在顶层是缩进代码块，展开后下一行 `  后续中文分析` 仍是段落，断言可安全展开，证明判定依赖 `state_out` 的容器上下文。
     - **后边界空行与段落合并**：`En` 紧贴 `zh` 闭栏后接 `  第一段`，断言实际写入补后边界空行，`  第一段` 与英文分属不同段落，不被合并；检查与落盘使用同一份 `candidate_block`。
     - **后续块吞并**：英文以 `- Fact` 结尾，`zh` 后依次为 `  第一段`、空行、`    ```js`、`  后续分析`；首个非空行只是列表内段落，但后缀比较在 `js` 围栏处发现 `  后续分析` 由正文变为代码，断言保留该对且后续中文仍按正文解析。
     - **无后续正文**：4 反引号 `en` 末尾开启未闭合 3 反引号 ` ```js ` 或未闭合 `<!--`，且后续仅有空行时，后缀扫描结束后候选的 `active_fence`/`active_html`/缩进代码/容器帧与原稿安全状态不等，断言返回 `(原稿, True, False)`，保持原稿不变并仍要求纯中文终稿。
     - **末尾无换行的正常展开**：原稿以已闭合 `en`/`zh` 收尾且末尾无换行；展开后候选以英文段落收尾，`in_paragraph` 差异按“允许普通段落自然结束”放行，断言 `stripped=True`。
     - **列表内嵌引用**：`10. 项\n\n    > ```en\n    > English\n    > ```\n    >\n    > ```zh\n    > 中文\n    > ``` ` 返回 `stripped=True`，输出保留 `    > ` 容器前缀，后续内容仍在该列表项引用块内。
     - **同一引用块内的导语/英文/分析**：`> 导语\n> ```en\n> English\n> ```\n> ```zh\n> 中文\n> ```\n> 分析` 展开后仍为同一引用块，边界空行使用 `>` 而非裸空行，导语、英文、分析均保留 `>` 前缀。
     - **普通链接紧邻双语对**：`[原文](https://example.com)\n```en\nEnglish\n```\n```zh\n中文\n``` ` 返回 `stripped=True`，普通链接不以 `]:` 结尾，不触发 `uncertain`。
     - **跨行引用定义标签**：`[来源\n一]: /ref\n<custom>\n...en/zh...` 返回 `(原稿, False, False)`，不注入双语提示；站点侧 `pairs: 0` 与 worker 一致。
     - **配对自身开启引用块**：原稿以 `> ```en\n> English\n> ```\n> ```zh\n> 中文\n> ```\n> 分析` 开头，展开后后边界使用 `>`（由推进英文后的 `state_after_en` 生成），断言 `stripped=True` 且 `> 分析` 仍在同一引用块。
     - **容器前缀下的空英文判定**：`> ```en\n>\n> ```\n> ```zh\n> 中文\n> ``` ` 的 `en_lines` 仅有 `>`，剥离容器前缀后为空白；断言 `has_bilingual_pairs=True, stripped=False`，保留中文译文并仍注入纯中文终稿提示。
     - **CRLF 区间外逐字节保留**：CRLF 原稿含一对可展开围栏和一个普通代码块；展开后断言普通代码块与配对区间外的文本仍为 CRLF，仅配对区间被替换。
   - **缩进提取与段落边界**：
     - `   ```en`（`open_indent = 3`）首行缩进 4 空格（`    Indented line`）：提取后变为 1 空格普通段落（`" Indented line"`），不退化为 4 空格缩进代码块；
     - 紧贴围栏外前后段落（`前文\n```en\nEn\n```\n```zh\n中\n```\n后文`）以及连续紧邻多对双语块：自动补足空行边界，不把英文与相邻中文或上下两段英文合并成一段。
   - **缺失可用英文正文与提示词解耦**：
     - 原稿仅含空/纯空白 `en` 块与有正文的 `zh` 块时，`preprocess_bilingual_report` 返回 `(原稿, True, False)`，`ensure_workdir` 将含 `zh` 的原稿原样写入 `input/report.md`；`build_prompt` 保留「提交时的原报告全文快照见 …/input/report.md」表述、不注入「已剥离译文、保留英文原文可供核验」，但**仍注入**「终稿须输出规范的纯中文报告，不要保留 ```` ```en ```` / ```` ```zh ```` 双语围栏」；
     - 混合场景（一对有效英文 + 一对空 `en`）只剥离前者并保留后者内容，返回 `has_bilingual_pairs=True, stripped=True`，`build_prompt` 替换「原报告全文快照」表述并注入双约束。
   - **终审 `original.md` 与讨论输入双路径分离**：构造双语 `report_review` 任务执行 `ensure_workdir` 与 `Worker.review_materials`（及 `run_review` 写出目录），断言 `wd/input/report.md` 为剥离配对 `zh` 的英文预处理副本，而 `materials["original"]` 与 `sota/final-review/1/original.md` 与站点下发的 `topic["review"]["markdown"]`（含完整 `en`/`zh` 双语围栏）逐字节一致；非双语 `report_review` 两条路径均保持原稿一致。
   - **纯中文终稿兼容回归**：验证双语再审议产出的纯中文终稿经 `editorial_markers`、`site_report_problems` 与 `derive_review` 校验正常通过。

4. **`test/front-matter.test.js` 与 `test/topics.test.js`（正文边界契约）**：
   - `frontMatterPrefix`：有效 YAML/JSON（含 BOM）返回含 BOM 的精确前缀，且 `markdown.slice(prefix.length) === parseFrontMatter(markdown).content`；孤立 CR、重复 `title`、`---js`、非法 JSON、孤立 `---` 水平线均返回 `''`。
   - worker claim：创建 `report_review` 任务后，claim 响应中的 `review.frontMatter` 与 `frontMatterPrefix(snapshot.markdown)` 逐字符一致；`GET /internal/worker/topics/:id` 仍返回原始 `review`，`test/report-review.test.js` 的 deepEqual 保持不变；有效 YAML、孤立 CR、重复键三类样例均覆盖；旧快照无该字段时 worker 回退并保持三端一致。
   - 三端交叉：同一份含孤立 CR 或重复键头部的原稿，`analyzeFencePairs` 的 `pairs`、`countReportBodyWords` 的 `zh` 字数与 `preprocess_bilingual_report` 的 `stripped` 同时为真；有效 YAML 头部三端同时跳过。
   - **引用链接定义 + 类型 7 HTML**：`[ref]: https://example.com\n<custom>\n...en/zh...`（无空行）在 `analyzeFencePairs` 返回 `pairs: 0`、`countReportBodyWords` 对 `zh` 计 0、`preprocess_bilingual_report` 返回 `(原稿, False, False)` 且不注入双语提示，三端一致。
   - **引用块/深层列表与转义定义**：`> ```en ...`、`10. 项...` 三端同时配对并计入/剥离；`[a\]]: ...` 三端同时 0 对/0 字/不注入提示。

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
2. **列表/引用容器内的配对口径已统一**：`analyzeFencePairs`、`countReportBodyWords` 与 `worker.py` 均把同一列表项/引用块内相邻且闭合的 `en`/`zh` 视为有效配对，展开时保留容器缩进；规范文档仍建议对照对置于顶层，但不再存在“回执算一对、计字/执行器跳过”的差异。
3. **`zh` 围栏内标题被误当附录**：受限于 `collectBodyParts` 内部作用域，`zh` 块内出现 `### 附录` 仅排除该块内该标题之后的内容，不影响外层其余段落。
4. **终审 `original.md` 与 `input/report.md` 的一致性**：`Worker.review_materials` 直接读取 `topic["review"]["markdown"]`，因此即使讨论目录中 `input/report.md` 被预处理或修改，终审 `original.md` 始终反映管理员提交再审议时的不可变原稿快照。
5. **YAML front matter 校验边界**：新领取由站点 `parseFrontMatter` 计算并下发 `review.frontMatter` 精确前缀，worker 不再复刻 YAML，因此孤立 CR、重复键、`---js` 等差异不会影响正文起点；`_front_matter_end` 仅作为旧快照回退，并已对重复键、前导制表符等已知差异做保守对齐。即使回退误判，最坏情况是某对双语块未被剥离而原样进入讨论组（安全降级），不会丢失正文或误删普通内容。

### 6.2 回滚边界

- 本次无数据库 schema 迁移、无持久化数据格式变更、无新依赖。
- 若上线后发现计数、格式检查或预处理边界问题，回退 `src/lib/report-format-check.js`、`src/lib/report-length.js` 与 `discuss/worker.py` 的相关提交即可无损恢复，已上架历史报告与进行中任务数据不受影响。

### 6.3 需人工确认的假设

1. **版本升位档位**：本方案建议代码阶段将站点版本由 `v1.48.1` 升至 `v1.49.0`（若按缺陷修复定性也可升至 `v1.48.2`），`discuss/worker.py` `VERSION` 由 `1.12.2` 同步升至 `1.13.0`（或 `1.12.3`），并在 `CHANGELOG.md` 声明对应执行器版本。
2. **4 反引号双语围栏语法对齐方式**：本方案选择同步升级 `src/lib/report-format-check.js` 以在发布检查、篇幅计数与执行器三端统一支持 3+/4+ 反引号双语围栏；若维护者更倾向仅允许 3 反引号，则代码阶段可改为在 `report-length.js` 与 `worker.py` 中限定 `fence_len === 3` 并跳过 4 反引号块。

---

## 7. 实施顺序

代码阶段可按以下可独立验证的小步顺序推进：

1. **步骤 1（正文边界契约、发布检查对齐与篇幅计数器）**：修改 `src/lib/front-matter.js` 新增 `frontMatterPrefix`，在 claim 处理器中下发 `review.frontMatter`（GET 不变）；补全 `test/front-matter.test.js` 与 `test/topics.test.js`（含有效 YAML/BOM、孤立 CR、重复键、非法 JSON 与 claim 字段一致性），`test/report-review.test.js` 保持原断言。随后修改 `src/lib/report-format-check.js` 与 `src/lib/report-length.js`；补全 `test/report-publish-guards.test.js` 与 `test/report-length.test.js`（含 4 反引号、列表内配对、孤立 CR/重复键与 `createReportReview` 用例），运行 `node --test test/front-matter.test.js test/topics.test.js test/report-review.test.js test/report-publish-guards.test.js test/report-length.test.js` 验证。
2. **步骤 2（执行器预处理、提示词与终审原稿保留）**：修改 `discuss/worker.py` 新增 `_split_site_front_matter`、容器感知的 `parse_bilingual_fence_pairs` 与 `preprocess_bilingual_report`，按 `review.frontMatter` 切分正文；支持列表/引用容器内配对与引用链接定义消费；落盘使用与检查一致的 `candidate_block`（含前后边界空行），以 `orig_state` 为基线对后续行做逐行后缀比较；接入 `ensure_workdir`、`build_prompt` 与 `Worker.review_materials`；在 `discuss/test_worker.py` 补全全部单元测试（含列表配对、blocker 列表拼接、后续块吞并、后边界空行与引用定义样例）并运行 `python3 -m unittest discuss/test_worker.py discuss/test_final_review.py` 与 `node --test test/worker.test.js` 验证。
3. **步骤 3（文档、版本同步与门禁校验）**：更新 `docs/discussion-worker.md` 补充双语报告再审议预处理、终审 `original.md` 口径与计字说明；同步更新 `package.json`、`package-lock.json`、`README.md`、`CHANGELOG.md`、`discuss/worker.py` `VERSION` 及 `docs/discussion-worker.md` 头部版本日期；执行全量 `npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge` 全部通过。
