# Issue #123 代码阶段验收记录：后台报告与设置菜单层级

> 版本 v1.45.2 · 更新日期 2026-11-30 · Relates to #123

本记录对应方案 [`issue-123-plan.md`](issue-123-plan.md) §5 的代码阶段验收。CI 在隔离环境执行 `npm test`、`npm run check:sensitive` 与 `npm run check:pre-merge`；本记录补充导航结构、交互与视口契约的核对结果。

## 1. 自动化回归

| 验证点 | 测试位置 |
| --- | --- |
| 桌面顶栏与窄屏菜单均为 7 个一级入口，集合一致、无旧链接 | `test/views.test.js`、`test/app.test.js` |
| 报告二级菜单 7 项及顺序，待审核角标在顶栏、窄屏与二级标签一致 | `test/views.test.js`、`test/app.test.js` |
| 关联分组、分组编辑、报告类型、全量脱敏复查、更新历史识别、版本对比、再次提交审议页直接访问的高亮与角标 | `test/views.test.js`、`test/app.test.js` |
| 版本对比路由在存在待审稿时仍透传 `draftCount`，三个角标计数一致 | `test/app.test.js`（`/admin/reports/:id/diff?from=2&to=4`） |
| 设置二级菜单 2 项、发布令牌唯一入口、`.settings-toc` 不重复 | `test/views.test.js`、`test/app.test.js` |
| 复查页正文 `mask`、正文 `block`、仅元数据、仅 `warn` 无元数据、`warn` 且有元数据五类卡片按 ID 定位，按钮与条件式确认文案逐卡核对 | `test/views.test.js` |
| 复查二次确认交互：首次点击进入确认态并阻止提交，第二次点击放行，4 秒后复原 | `test/views.test.js`（`node:vm` 加载 `public/js/admin.js`） |
| 仅元数据命中不生成新版本、GET 与 POST 间规则变化时按最新规则重扫并生成新版本 | `test/app.test.js`（独立内存实例） |
| `/admin/tokens` 创建、API 鉴权、吊销及未登录跳转 | `test/app.test.js` |

## 2. 视口契约核对

| 视口 | 核对内容 | 结论依据 |
| --- | --- | --- |
| 1280px | 桌面顶栏 7 项单排展示，不出现报告子入口 | `.admin-nav` 为横向 flex，一级入口仅 7 项；服务端 HTML 断言见 `test/views.test.js` |
| 860px | 桌面顶栏与报告二级 7 项保持可用；二级标签 `flex-wrap: wrap` 自动换行 | `public/css/admin.css` 的 `.briefing-admin-tabs` 规则及样式回归测试 |
| 720px | `max-width: 720px` 断点隐藏 `.admin-nav`，显示 `<details class="admin-menu">` | 样式回归测试断言断点切换规则 |
| 375px | 报告二级标签流式换行；复查确认按钮进入 `armed` 态后 `max-width: 100%`、`white-space: normal`、`line-height: 1.35`，文案折行且不横向溢出 | `.rescan-confirm.armed` 规则、按钮按 ID 定位断言及二次确认行为测试 |
| 375px 交互 | 第一次点击显示条件式确认文案且不提交；第二次点击不再拦截并交由表单提交；提交结果由既有 flash 提示 | `node:vm` 行为测试与 `test/app.test.js` 的 flash 断言 |

## 3. 隔离浏览器实测

2026-11-30，维护者用代码修订提交 `f7ad401ecd3e0c82f5bacf8b9b594c41590766b6` 启动本机回环地址上的临时实例，使用独立内存数据库、临时账号和每个视口各自的合成报告。以下为 Chrome 实测，补充 Builder 的静态检查。

| 视口宽度 | 菜单与高亮 | 复查确认 |
| --- | --- | --- |
| 1280px | 7 个一级入口，报告 7 个二级入口，设置 2 个二级入口 | 确认文案 1 行，正常提交 |
| 860px | 桌面导航与二级高亮正常 | 确认文案 1 行，正常提交 |
| 720px | 显示折叠菜单，当前一级与二级入口正确 | 确认文案 1 行，正常提交 |
| 375px | 折叠菜单与二级导航均可用，页面无横向溢出 | 确认文案折成 2 行。第一次点击进入确认态，第二次点击返回 303，页面显示「标题、摘要或标签已脱敏」 |

各视口分别直接访问报告与设置子页，并刷新全量脱敏复查和发布令牌页核对高亮。发布令牌只从「设置」二级菜单进入，也可用原 URL 访问。测试使用的报告、规则和会话随临时实例关闭清除。
