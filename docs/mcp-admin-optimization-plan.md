# MCP 服务后台管理与菜单优化方案

> 版本 v1.45.0 · 更新日期 2026-11-26 · 返回 [README](../README.md)

> 方案稿 v1.4 · 2026-11-23
> 范围：后台 MCP 服务管理（科技资讯简报 / 报告发布），含管理页面 URL 重构
> 约束：不改变外部 MCP 服务地址、OAuth 授权/令牌/注册等对外访问路径
> 交付：B1 菜单内容优化与 B2 后台管理 URL 重构**同一版本 v1.44.0 实现**；旧管理 URL 不保留
> 状态：待评审，本稿不含代码改动

---

## 1. 背景

后台目前已有两个 MCP 服务：

- **科技资讯简报 MCP**：`/mcp/briefings`
- **报告发布 MCP**：`/mcp/reports`

两者共享同一套 OAuth 客户端注册表与回调信任，但授权、令牌、授权码、scope、授权确认页和发布策略按资源隔离。

当前后台把共享客户端管理放在「科技资讯」下的「OAuth 授权管理」页面，且客户端卡片的授权统计只查询简报授权表；报告侧只有一个独立的「报告发布 OAuth 授权」页。由此产生以下问题：

1. 一级导航没有 MCP 入口，报告接入方找不到客户端管理；
2. 同一个共享客户端页在不同页面被称为「OAuth 授权管理」「简报 OAuth 管理」，职责不清；
3. 只接报告的客户端会显示“有效授权：无（客户端无法调用）”，与实际能力矛盾；
4. 停用/删除客户端会同时影响两个服务，但页面没有标注；
5. 注册窗口与回调信任是全局的，却看起来像简报专属；
6. 报告服务只有一个固定名称，没有体现“服务统一、分类由 tools 区分”的模型。

---

## 2. 目标与非目标

### 2.1 目标

1. 新增一级入口「MCP 服务」，按服务组织管理页面；
2. 简报与报告作为两个 MCP 服务，各自有清晰的概览、授权、客户端与专属设置；
3. 客户端保留**一个共享中心**，同时展示两类授权，避免误停/误删；
4. 报告服务明确为**统一服务**，报告类型通过不同 tools 区分，本期只展示已开放的「报告解读」；
5. 菜单层级、页面标题、按钮文案统一，管理员不需要理解内部表结构也能操作；
6. **同一版本**完成后台管理 URL 重构；旧管理 URL 不保留，但外部 MCP 与 OAuth 访问路径不变。

### 2.2 非目标

- 不改变 `/mcp/briefings`、`/mcp/reports`、`/briefings-api/v1/briefings` 及 `.well-known` 元数据地址；
- 不改变 `/oauth/authorize`、`/oauth/token`、`/oauth/register`、`/oauth/revoke`；
- 不改变客户端回调、注册窗口、PKCE、令牌前缀、scope、授权确认流程；
- 不新增报告分类、不新增 tools、不改工具注册表；
- 不做后台动态分类管理（分类仍为代码配置，“有规约才有发布通道”）；
- 不引入数据库迁移；
- 不改讨论执行器（worker 1.12.1 不变）。

---

## 3. 命名与术语

### 3.1 统一命名

| 概念 | 统一名称 | 说明 |
|---|---|---|
| 一级菜单 | **MCP 服务** | 两个服务的总入口 |
| 服务 A | **科技资讯简报 MCP** | 地址 `/mcp/briefings` |
| 服务 B | **报告发布 MCP** | 地址 `/mcp/reports`，统一服务，不按分类拆地址 |
| 报告分类 | **报告解读**（`interpretation`） | 本期唯一开放的发布分类 |
| 工具 | `get_interpretation_format_spec`、`publish_interpretation_report`、`get_report_status` | 分类工具 + 通用状态工具 |
| 共享客户端页 | **MCP 客户端与回调** | 客户端注册表、注册窗口、受信回调、启停/删除 |
| 资源授权页 | **授权管理** | 按服务区分：简报授权 / 报告授权 |
| 全局操作 | **停用（影响两个服务）**、**删除（影响两个服务）** | 必须显式标注影响范围 |

### 3.2 报告服务的命名原则

- **不再使用**「报告解读发布 MCP」作为服务名，避免把本期唯一分类固化成服务名；
- 服务统一叫「报告发布 MCP」，页面内展示：

```
已开放分类：报告解读（interpretation）
工具：get_interpretation_format_spec / publish_interpretation_report / get_report_status
后续分类按工具注册表增加，MCP 地址与 OAuth 授权不变
```

- 管理页面**只展示工具注册表中已登记的分类**，不列出数据库中的全部报告类型，避免管理员误以为其他分类也可经 MCP 发布；
- 分类与工具的对应关系来自 `REPORT_MCP_TOOL_REGISTRY` / `REPORT_MCP_TOOLS` 代码配置，后台只读展示，本期不提供开关。

---

## 4. 现状与目标信息架构

### 4.1 现状

```
后台顶部导航
  报告 / 上传 / 关联分组 / 报告类型 / 待审核 / 议题 / 科技资讯 / 脱敏规则 / ...

科技资讯
  ├─ 简报列表
  ├─ 补录 Markdown
  ├─ 简报来源与推送设置
  └─ OAuth 授权管理（共享客户端 + 简报授权）
       └─ 报告发布 OAuth 授权（报告授权，独立页面）
```

### 4.2 目标

```
后台顶部导航
  报告 / 上传 / 关联分组 / 报告类型 / 待审核 / 议题 / 科技资讯 / MCP 服务 / 脱敏规则 / ...

MCP 服务（/admin/mcp）
  ├─ 科技资讯简报 MCP
  │   ├─ 概览
  │   ├─ 授权管理
  │   ├─ 接入客户端
  │   └─ 来源与推送
  ├─ 报告发布 MCP
  │   ├─ 概览
  │   ├─ 授权管理
  │   ├─ 接入客户端
  │   └─ 发布设置
  └─ MCP 客户端与回调（共享）
      ├─ 注册窗口
      ├─ 受信客户端回调
      └─ 全部客户端
```

顶部导航新增「MCP 服务」；折叠菜单中将其放在「接入与集成」分组，与「科技资讯」相邻。  
`NAV_GROUPS` 改为显式分组，不再使用数组切片，避免后续增删菜单时错位。

简报「来源与推送」页属于后台管理面，随 B2 迁移到 `/admin/mcp/briefings/sources`；外部智能体仍使用 `/mcp/briefings` 与 `/briefings-api/v1/briefings`。迁移不改变固定令牌、系列数据或接收行为。

---

## 5. 页面设计

### 5.1 `/admin/mcp` 总览

页面顶部说明：

> 两个 MCP 服务共用客户端注册与回调信任；授权、令牌与权限按服务隔离。  
> 停用或删除客户端会同时影响两个服务。

两张服务卡：

```
科技资讯简报 MCP                              [已启用]
连接地址   https://aisota.win/mcp/briefings
权限       briefings:submit · briefings:read-own
OAuth      客户端 3 · 现存授权 7 · 待兑换 0 · 最近令牌 11-20 10:00
固定令牌   2 个（有效 2） · 最近使用 11-20 09:30
来源/策略  2 个来源 · 按系列策略（全局未暂停）
[进入服务] [授权管理] [来源与推送] [接入客户端]

报告发布 MCP                                  [已启用]
连接地址   https://aisota.win/mcp/reports
权限       reports:publish · reports:read
已开放分类 报告解读（interpretation）
OAuth      客户端 0 · 现存授权 0 · 待兑换 0 · 最近令牌 —
自动上架   已开启
[进入服务] [授权管理] [发布设置] [接入客户端]
```

共享区：

```
共享能力
注册窗口   已关闭              [开启 15 分钟]
受信回调   3 条                [管理]
客户端     4 个（简报 3 · 报告 0） [全部客户端]
```

计数口径：

- **现存授权记录**：该资源当前数据库中仍存在的授权行，含已吊销/已过期；删除客户端后随记录清理；
- **待兑换**：已批准、尚无访问令牌，且未消费的授权码仍在有效期内；授权码过期后不再显示为待兑换；
- **最近令牌**：该资源最近一次成功取得令牌的时间；待兑换时为空；
- **客户端**：全部共享客户端数；括号内为“有该服务授权记录的客户端数”；
- **首版不展示“当前可调用 / 可刷新”**：授权有效期与访问令牌、刷新令牌有效期相互独立，展示“可调用”容易误报；需要时按访问令牌/刷新令牌状态单独计算并加回归，见 §7.5.5；
- 「来源」只属于简报服务；固定令牌只属于简报服务；自动上架只属于报告服务；三者不与 OAuth 状态合并成一个“可用”指标。

### 5.2 科技资讯简报 MCP

标签：`概览 | 授权管理 | 接入客户端 | 来源与推送`

| 标签 | 内容 |
|---|---|
| 概览 | 地址、scope、协议版本、接入说明、快捷入口 |
| 授权管理 | 简报授权记录、按客户端归属、吊销 |
| 接入客户端 | 共享客户端中**有简报授权/令牌记录**的客户端视图；只读，空状态给出“查看全部共享客户端”入口 |
| 来源与推送 | 迁移到 `/admin/mcp/briefings/sources`；管理来源、系列、固定令牌与推送方式 |

科技资讯内容页（简报列表、补录、单篇详情）只保留内容管理标签，不再显示「简报来源与推送设置」「OAuth 授权管理」；相关管理统一从一级「MCP 服务」进入。

### 5.3 报告发布 MCP

标签：`概览 | 授权管理 | 接入客户端 | 发布设置`

| 标签 | 内容 |
|---|---|
| 概览 | 地址、scope、已开放分类与 tools、接入说明；分类只来自工具注册表 |
| 授权管理 | 报告授权记录、按客户端归属、吊销 |
| 接入客户端 | 共享客户端中**有报告授权/令牌记录**的客户端视图；只读，空状态给出“查看全部共享客户端”入口 |
| 发布设置 | 「MCP 发布自动上架」开关，说明直发/待审分支 |

报告概览中的分类区示例：

```
已开放分类

报告解读（interpretation）                         已开放
  规约工具   get_interpretation_format_spec
  发布工具   publish_interpretation_report
  状态工具   get_report_status（通用）
  发布权限   reports:publish
  读取权限   reports:read
```

说明文字：

> 报告类型通过不同 tools 区分，MCP 服务地址与 OAuth 授权保持不变。  
> 未登记工具的分类不会出现在这里，也不能经 MCP 发布。

### 5.3.1 「接入客户端」标签是什么

它不是第二套客户端注册表，而是**共享客户端注册表按服务过滤后的只读视图**，回答三个问题：

1. 哪些客户端实际接入过这个 MCP 服务；
2. 每个客户端在本服务和其他服务各有几条授权；
3. 要查看/吊销授权时，应该跳到哪个页面。

内容示例：

```
本服务接入客户端（3）

客户端              状态     本服务授权                 另一服务   最近令牌        备注
Claude bsc_-qgN…    启用     现存 2 · 待兑换 0           简报 3     11-20 10:00     —
NewBot bsc_9x…      启用     现存 1 · 待兑换 1           简报 0     —               授权码有效
Muse bsc_bizH…      已停用   现存 1 · 待兑换 0           简报 2     10-18 09:12     —
```

| 列 | 含义 |
|---|---|
| 客户端 | 名称与共享客户端 ID |
| 状态 | 启用 / 已停用（停用影响两个服务） |
| 本服务授权 | **现存授权记录**（含已吊销、已过期）/ 其中待兑换数（以授权码仍有效为准） |
| 另一服务授权 | 只读参考，帮助判断停用/删除的连带影响 |
| 最近令牌 | 本服务最近一次成功取得令牌的时间；待兑换时为空 |
| 备注 | 待兑换、授权码已过期等需要人工关注的状态；首版不展示“可调用” |
| 操作 | 「查看本服务授权」「打开共享客户端」 |

功能边界：

- **只读**：不在此页提供停用、删除、改回调。全局操作只在「MCP 客户端与回调」页做，避免同一个危险按钮出现在两个服务页；
- 只列**有本服务授权或令牌记录**的客户端（含已失效）；只在注册窗口注册、从未授权的客户端只在共享页出现，避免服务页出现大量“空白客户端”；
- 空状态说明：“尚无客户端接入本服务。可到共享客户端页开启注册窗口，再在客户端发起连接。”
- 从「查看本服务授权」跳到该服务的授权管理页，并按客户端过滤；
- 从「打开共享客户端」跳到共享页对应客户端锚点，进行停用/删除等全局操作。

这样既满足“每个服务都能看到自己的客户端”，又不会复制共享注册表和危险操作。

### 5.4 MCP 客户端与回调（共享）

区块顺序：

1. **注册窗口**：状态、到期时间、开启/关闭、清理未授权客户端；
2. **受信客户端回调**：待确认回调、手工配置、TOTP 确认；
3. **全部客户端**：共享客户端列表，每张卡片同时展示两类授权。

客户端卡片：

```
Claude  bsc_-qgN...
状态：启用

简报授权   现存 3 · 待兑换 0
报告授权   现存 0 · 待兑换 0
最近令牌   简报 2026-11-20 10:00 · 报告 —
回调地址   https://...

[查看简报授权] [查看报告授权]
[停用（同时影响简报与报告）] [删除（同时影响简报与报告）]
```

规则：

- 两类授权计数分别来自两个 OAuth 资源实例，按 `client_id` 合并展示；
- 「现存授权记录」「待兑换」「最近令牌」分开；删除会清理记录，不使用“历史累计”；
- 「待兑换」以授权码仍有效为准；授权码过期后不再显示为待兑换；
- 「最近令牌」取两类中较新的时间，并标注来源；待兑换时为空；
- 首版不展示“当前可调用 / 可刷新”；需要时按访问令牌/刷新令牌状态单独计算（见 §7.5.5）；
- 停用/删除只在此页提供，服务页不重复放置破坏性操作；
- 删除沿用现有“输入确认 + 二次确认”机制，文案明确删除会吊销两侧授权；
- 已停用的客户端仍显示两类现存记录与状态，便于判断影响范围。

### 5.5 授权管理（两个服务页）

- 保留现有授权卡片、状态说明与吊销按钮；
- 卡片增加「客户端 ID」链接，跳转到共享客户端页并定位到该客户端；
- 支持 `?client=<client_id>` 按客户端筛选：显示当前筛选对象与「清除筛选」链接；吊销后回到同一筛选结果；
- 报告授权页的返回按钮改为「返回 MCP 服务」；
- 简报授权页与报告授权页顶部使用同一套 MCP 标签栏，明确当前所在服务。

---

## 6. 数据与权限口径

### 6.1 共享

- `briefing_oauth_clients`：两个服务共用的客户端注册表；
- 注册窗口、受信回调、客户端启停/删除：全局；
- OAuth 核心：PKCE、令牌轮换、重放检测、维护任务。

### 6.2 按资源隔离

| 项目 | 简报 | 报告 |
|---|---|---|
| 授权 | `briefing_oauth_grants` | `report_oauth_grants` |
| 授权码 | `briefing_oauth_codes` | `report_oauth_codes` |
| 令牌 | `briefing_oauth_tokens` | `report_oauth_tokens` |
| scope | `briefings:*` | `reports:*` |
| 授权确认页 | `/admin/oauth/consent/:id` | `/admin/report-oauth/consent/:id` |
| 自动上架 | 系列策略 | 站点开关 |

### 6.3 计数合并

总览与共享客户端页需要同时读取两个资源实例：

- `briefingOAuth.listConnections()`：简报客户端、简报授权、简报令牌；
- `reportOauth.listConnections()`：报告授权、报告令牌（客户端表共享）。

按 `client_id` 合并：

- `briefing_existing_grants` / `report_existing_grants`：该侧现存 grant 行数（含已吊销、已过期）；
- `briefing_awaiting_exchange` / `report_awaiting_exchange`：已批准、尚无访问令牌，且未消费的授权码仍在有效期内；
- `briefing_last_token_at` / `report_last_token_at`：该侧最近令牌时间，待兑换为空；
- `last_token_at = max(两者)`；
- `disabled_at` 直接取共享客户端状态。

注意：

- `listConnections()` 的 `active_grants` 是授权有效期口径，既不能当作“当前可调用”，也会把“离线授权但授权码已过期、从未兑换”的记录计入；首版不展示该指标，只用「现存授权记录 + 待兑换 + 最近令牌」；
- 「现存授权记录」不能叫“历史累计”，因为删除客户端会清理记录；
- 若后续需要“可调用 / 可刷新”，必须分别按访问令牌与刷新令牌状态计算，并补 §7.5.5 的两个边界回归。

建议将合并逻辑放在独立的小模块（如 `src/lib/mcp-admin.js`），便于单元测试，避免视图层做数据拼装。

---

## 7. 实施：菜单与内容优化（B1，与 B2 同一版本）

### 7.1 范围

- 新增「MCP 服务」一级入口与总览页；
- 两个服务页加统一标签栏（概览 / 授权管理 / 接入客户端 / 专属设置）；
- 共享客户端页改名、聚合两类授权计数、增加跳转与影响范围提示；
- 报告授权页改名与导航归属调整；
- B1 与 B2 **同一版本 v1.44.0 交付**；管理 URL 重构见第 8 节；
- 不改外部路径、不做数据库迁移。

### 7.2 改动清单

| 文件 | 改动 |
|---|---|
| `src/views/admin.js` | 顶部导航新增「MCP 服务」；`NAV_GROUPS` 改为显式分组 |
| `src/app.js` | 简报/报告 OAuth 通知链接改为新地址；全局 `onSend` 对 `/admin/mcp` 设置 `Referrer-Policy: same-origin`；500 脱敏与简报表单错误分支覆盖新路径；向 OAuth 管理路由注入 `db.tx` |
| `src/views/mcp.js`（新增） | MCP 总览、服务标签栏、接入客户端视图、共享客户端摘要组件 |
| `src/lib/mcp-admin.js`（新增） | 合并两个资源实例的客户端/授权/令牌统计 |
| `src/routes/mcp-admin.js`（新增） | `/admin/mcp/*` 管理页面与管理 POST |
| `src/routes/briefings.js` | 简报来源与推送页及表单路由迁移到 `/admin/mcp/briefings/sources*`；内容页保留 |
| `src/routes/briefing-oauth.js` | 保留 `/admin/*/consent/:id`；移除旧管理页面路由；简报/报告同意页与管理页的 `nav` 统一改为 `mcp`；共享客户端启停用外层事务；删除审计按 §7.5.4 口径 |
| `src/views/briefing-oauth.js` | 客户端卡片增加简报/报告授权计数、最近令牌、跳转链接、全局影响提示；同意页空状态链接改为 `/admin/mcp/briefings/sources` |
| `src/views/report-oauth.js` | 标题改为「报告发布 MCP · 授权管理」；加 MCP 标签；返回按钮改为「返回 MCP 服务」 |
| `src/views/briefings.js` | 来源与推送页改用 MCP 标签；内容页移除旧 MCP 管理标签，避免两套入口 |
| `test/mcp-admin.test.js`（新增） | 总览计数、接入客户端过滤、共享客户端合并计数、现存/待兑换/最近令牌显示、全局操作提示、导航高亮、空状态、旧管理 URL 下线与路由交界、最终响应头、来源表单错误、重启语义、共享停用事务/删除审计 |
| `README.md`、`docs/usage.md`、`docs/tech-briefings.md`、`docs/briefing-format.md` | 后台入口与命名同步 |
| `CHANGELOG.md`、`package.json`、`package-lock.json` | 1.43.1 → 1.44.0 |

### 7.3 隐藏依赖与安全细节（实现前必改）

以下 4 类问题不在页面视图内，但会在 URL 下线后直接造成死链、日志泄露或测试遗漏，必须与迁移同批处理。

#### 7.3.1 `src/app.js`：通知链接与 500 日志脱敏

1. **简报 OAuth 通知链接**
   - 位置：`src/app.js` 中 `createBriefingOAuth({ notify })` 的 `content`。
   - 现状：硬编码 `${origin}/admin/oauth`。
   - 改为：`${origin}/admin/mcp/briefings/authorizations`。
   - 文案同步为“请在后台「MCP 服务 → 科技资讯简报 MCP → 授权管理」检查并重新授权”。

2. **报告 OAuth 通知链接**
   - 位置：`src/app.js` 中 `createReportOAuth({ notify })` 的 `content`。
   - 现状：硬编码 `${origin}/admin/report-oauth`。
   - 改为：`${origin}/admin/mcp/reports/authorizations`。
   - 文案同步为“请在后台「MCP 服务 → 报告发布 MCP → 授权管理」检查并重新授权”。

3. **500 错误脱敏日志分支**
   - 位置：`app.setErrorHandler`。
   - 现状：通过 `req.url.startsWith('/admin/oauth/')` 把 OAuth 相关 500 统一记为固定文案，避免原始 `err`（可能含表单、凭据片段）进入日志。
   - 迁移后条件必须覆盖：
     - `/admin/mcp` 与 `/admin/mcp/` 下的所有管理页；
     - `/admin/report-oauth/`（保留报告同意页）；
     - `/admin/oauth/`（保留简报同意页）；
     - 现有 `/admin/briefings` 内容页与机器路径逻辑不变。
   - 建议抽成 `isSanitizedAdminPath(url)`，避免多处 `startsWith` 漏配；新增测试确认 `/admin/mcp/...` 的 500 不把原始错误写入日志。

#### 7.3.2 `src/views/briefing-oauth.js`：同意页空状态死链

- 位置：`briefingOAuthConsentBody` 中“尚无可授权的 MCP 系列”提示。
- 现状：链接指向 `/admin/briefings/connections`。
- 改为：`/admin/mcp/briefings/sources`。
- 同时全局搜索以下旧路径，确保没有遗漏：
  - `/admin/oauth`、`/admin/report-oauth`
  - `/admin/briefings/connections`
  - `/admin/briefings/feeds`、`/channels`、`/tokens`
  - 通知邮件、页面空状态、帮助文案、`docs/` 中的后台路径说明。

#### 7.3.3 路由迁移的安全参数与命名

迁移到 `src/routes/mcp-admin.js` 时，**原样保留**现有安全约束：

| 路由 | 必须保留 |
|---|---|
| `GET /admin/mcp/*` 管理页 | `Cache-Control: no-store`、`Referrer-Policy: same-origin` |
| `POST /admin/mcp/clients/callbacks` | `bodyLimit: 131072`、TOTP 校验、CSRF |
| `POST /admin/mcp/clients/callbacks/candidates` | `bodyLimit: 16384`、TOTP 校验（信任时）、CSRF |
| `POST /admin/mcp/clients/:id/delete` | 必须携带 `confirm=delete` 二次确认；删除共享客户端行，外键级联两侧授权；只记一次 `client.delete`（见 §7.5.4） |
| `POST /admin/mcp/clients/:id/enable\|disable` | `eachInstance` 扇出到两个资源实例，外层 `db.tx` 保证两侧同时提交/回滚 |
| `POST /admin/mcp/briefings/authorizations/:id/revoke` | 仅吊销简报侧授权 |
| `POST /admin/mcp/reports/authorizations/:id/revoke` | 仅吊销报告侧授权 |
| `POST /admin/mcp/reports/settings` | 保留自动上架开关语义与确认文案 |
| `POST /admin/mcp/briefings/sources/*` | 保留 `bodyLimit`、字段校验、系列/来源归属校验 |
| 授权确认 `GET/POST /admin/oauth/consent/:id`、`/admin/report-oauth/consent/:id` | `bodyLimit: 16384`、`CONSENT_CONFIG`、TOTP 校验；地址不变 |

新增管理 POST 路由命名：

```
POST /admin/mcp/clients/registration
POST /admin/mcp/clients/callbacks
POST /admin/mcp/clients/callbacks/candidates
POST /admin/mcp/clients/:id/enable
POST /admin/mcp/clients/:id/disable
POST /admin/mcp/clients/:id/delete
POST /admin/mcp/briefings/authorizations/:id/revoke
POST /admin/mcp/reports/authorizations/:id/revoke
POST /admin/mcp/reports/settings
POST /admin/mcp/briefings/sources/feeds
POST /admin/mcp/briefings/sources/feeds/:id
POST /admin/mcp/briefings/sources/channels/:id
POST /admin/mcp/briefings/sources/tokens
POST /admin/mcp/briefings/sources/tokens/:id/revoke
```

授权页按客户端筛选：

- 查询参数：`?client=<client_id>`；
- 服务端按 `client_id` 精确过滤授权记录，非法/未知值按空结果处理，不回显未转义内容；
- 页面显示“正在筛选客户端：<name>（<id>）”与「清除筛选」链接；
- 从共享客户端卡片的「查看简报授权」「查看报告授权」直接带该参数跳转；
- 吊销后跳回带同一 `client` 参数的页面，保持上下文。

#### 7.3.4 既有测试更新范围

经核对，直接 inject 旧后台管理 URL 的用例实际分布如下（与初步清单略有出入）：

| 测试文件 | 需调整内容 |
|---|---|
| `test/briefing-oauth.test.js` | 管理页 `/admin/oauth`、回调/注册/客户端启停、授权吊销改为新地址；同意页断言保持 `/admin/oauth/consent/*` 不变 |
| `test/briefing-oauth-neutral.test.js` | `/admin/oauth`、`/admin/oauth/callbacks`、`/admin/oauth/callbacks/candidates` 改为新地址 |
| `test/report-oauth.test.js` | `/admin/report-oauth`、报告授权吊销、共享客户端停用改为新地址；`consentPath` 与同意页断言保持不变 |
| `test/briefing-module.test.js` | `/admin/briefings/connections` 与 feeds/channels 表单改为 `/admin/mcp/briefings/sources/*` |
| `test/briefing-views.test.js` | 同上，并同步来源页渲染断言 |

补充说明：

- `test/briefing-oauth-standards.test.js` 仅渲染 `briefingOAuthConnectionsBody`，未直接 inject 旧管理 URL；若实现时新增 URL 断言需同步；
- `test/briefings.test.js`、`test/briefing-sources.test.js` 为服务层用例，不直接依赖后台 URL，预计不需要改；
- 外部 `/oauth/*`、`/mcp/*`、`/briefings-api/*`、`/.well-known/*` 与 `/admin/*/consent/:id` 的断言保持不动；
- 新增 `test/mcp-admin.test.js` 集中断言：列明的旧管理规范路径与原请求方法在登录态下返回 404，尾斜杠与 `/admin/briefings/:id` 交界按 §7.5.7 断言，新地址可完成对应操作，通知链接为新地址，500 脱敏分支覆盖新前缀；匿名请求的 302 登录跳转不作为旧 URL 契约。

### 7.4 验收标准

- 后台顶部出现「MCP 服务」，总览可看到两个服务与共享能力；
- 只接报告的客户端在共享客户端页显示报告现存授权数与待兑换，不再出现“无法调用”；
- 服务页的「接入客户端」只显示该服务相关客户端，空状态有共享页入口；
- 停用/删除按钮明确标注影响两个服务；
- 两个服务页可一键切换，授权页顶部高亮「MCP 服务」；
- 旧管理 URL（`/admin/oauth`、`/admin/report-oauth`、`/admin/briefings/connections` 及其管理子路径）不再提供；授权确认页与外部路径不变；
- 外部 `/mcp/*`、`/briefings-api/*`、`/.well-known/*`、`/oauth/*` 行为零变化。

### 7.5 契约补充（v1.3 / v1.4 审查）

本节依据本地 `dab3ffd` 源码与临时数据库复现结果整理，覆盖响应头、表单错误、授权重启、共享客户端删除、计数口径与 HTTP 凭据边界。

#### 7.5.1 `Referrer-Policy` 在全局钩子中收口

- 现状：路由层 `headers()` 设置 `same-origin`，但 `app.addHook('onSend')` 随后按 `req.url` 统一覆盖；`/admin/oauth` 管理页实际返回 `strict-origin-when-cross-origin`，只有带 `briefingOAuthConsent` 配置的同意页返回 `same-origin`。
- 调整：在全局 `onSend` 中识别 `/admin/mcp` 及其子路径（先去掉查询串），设置 `Referrer-Policy: same-origin`；保留 `oauthConsent` 优先分支（same-origin 且 CSP 去掉 `form-action`）和 `/oauth/` 的 `no-referrer` 行为。
- 验收：用完整应用断言最终响应头，覆盖：
  - `/admin/mcp`、`/admin/mcp?x=1`；
  - `/admin/mcp/reports`、`/admin/mcp/clients` 等子页；
  - 表单 POST 的成功/失败响应；
  - `/admin/mcp/...` 的 404/500 错误响应；
  - 两类同意页仍为 `same-origin` 且 CSP 行为不变。
- 不得只依赖路由层 `headers()`；最终响应头以全局钩子为准。

#### 7.5.2 来源管理的表单错误分支

- 现状：`app.setErrorHandler` 用 `req.url.startsWith('/admin/briefings')` 决定表单校验失败返回 HTML 400/409「简报操作未完成」；其他后台 POST 走通用分支，改为 303 跳转。
- 调整：抽出 `isBriefingAdminPath(url)`，同时覆盖 `/admin/briefings` 与 `/admin/mcp/briefings/sources`（含子路径）；新来源管理页的非法输入仍返回 400/409 HTML，固定令牌成功签发仍返回 200 且令牌仅在本次响应显示一次。
- 判断顺序保持在通用后台 POST 分支之前，确保新来源路径优先命中简报错误分支。
- 验收：
  - 缺少推送协议等非法输入返回 `400`，不是 `303`；
  - 系列/来源冲突返回 `409`；
  - 固定令牌签发响应包含明文令牌，后续页面不再显示；
  - 既有 `test/briefing-views.test.js` 的 400/令牌断言只改 URL，不改成预期跳转。

#### 7.5.3 同意页地址兼容与重启语义分开

- 现状：待确认请求 `pending` 与注册窗口 `registrationUntil` 保存在进程内；重建服务实例后未批准请求返回 `410`，注册窗口关闭；已批准且授权码仍在有效期内的未兑换授权仍可兑换。
- 调整：验收拆成两项：
  1. **同一进程内**：同意页路径保持不变，新旧代码路径的授权流程一致；
  2. **版本切换/进程重启**：未批准请求失效，客户端需重新发起；注册窗口按需重开；已批准且授权码仍在有效期内的未兑换授权仍可兑换。
- 文档不得再笼统承诺“进行中的授权不受影响”；应写明“同意页地址不变，但进程内待批准请求不跨重启”。

#### 7.5.4 共享停用/删除的事务与审计口径

- **停用**：当前 `eachInstance` 依次调用两个实例，`setClientEnabled` 各自开启事务；第二侧失败时第一侧已提交。
  - 调整：由 `app.js` 向 `registerBriefingOAuthAdmin` 注入 `db.tx`，在路由层用同一个 SQLite 外层事务包裹两次调用（`db.tx` 支持嵌套，内层自动复用外层事务）；第二侧失败时两侧一起回滚。
  - 验收：模拟第二侧抛错，两侧 `disabled_at`、授权吊销与审计均回滚。
- **删除**：共享客户端行删除会通过外键级联清理两侧授权；第二次 `deleteClient()` 已无行可删，因此不会产生报告侧逐授权吊销审计。
  - 本期口径：删除以共享客户端为审计主体，记一次 `client.delete`；两侧授权随级联删除，验收明确验证两侧记录清理与旧凭据失效，不承诺报告侧逐授权审计。
  - 删除后两个实例的 pending 是否立即清理不影响安全：`requestForSession` 会先校验客户端仍存在，已删除客户端无法再批准；若需立即释放内存，可加无审计 `dropPending(clientId)`，非本期必需。不要依赖第二次 `deleteClient()` 产生审计。
  - 若后续要求两侧逐授权审计，必须在删除共享客户端前逐侧记录（不能依赖第二次 `deleteClient()`），作为单独变更评审。
- **回滚**：镜像回滚只恢复路由与代码；管理员已执行的停用/删除是数据变更，不会随镜像回滚恢复。

#### 7.5.5 授权记录、待兑换与最近令牌（首版不展示可调用）

- 现状：
  - `listConnections()` 的 `active_grants` 按**授权有效期**判断，不是访问令牌有效期；
  - 客户端兑换后，访问令牌过期但离线授权仍有效、仍可刷新；
  - 已批准但从未兑换的离线授权，即使授权码已过期、无法兑换，仍可能计入 `active_grants`；
  - `last_token_at` 在兑换前为空。
- 首版调整：
  - 直接按 `client_id` 合并两个资源实例的 `clients` 与 `grants`；
  - 客户端行展示：**现存授权记录**（该侧全部 grant 行，含已吊销/已过期）、**待兑换**、**最近令牌**、**状态**；
  - **去掉「当前可调用 / 可刷新」列**，不展示未经验证的“可调用”结论；
  - 「待兑换」以未消费的授权码仍在有效期内为准；授权码过期后不再显示为待兑换；
  - “历史累计”改为“现存授权记录”（删除会清理记录，不存在永久历史）；
  - 服务卡分开显示：OAuth 状态（客户端数/现存授权/待兑换/最近令牌）、固定令牌接入（简报）、自动上架（报告），不合并成一个“可用”指标。
- 验收（首版）：
  - 批准未兑换 → 现存 1、待兑换 1、最近令牌空；
  - 兑换后 → 待兑换 0、最近令牌有值；
  - 时钟推进 61 分钟后，离线授权仍显示为现存记录，但页面不声称“可调用”；
  - 从未兑换且授权码已过期的离线授权 → 现存记录保留，但待兑换为 0。
- 若后续恢复“可调用 / 可刷新”列：
  - 必须分别按当前访问令牌与刷新令牌状态判断；
  - 必须补齐上述 61 分钟与过期授权码两例回归；
  - 作为单独变更评审，不混入本次后台迁移。

#### 7.5.6 外部回归清单补齐

- 简报 HTTP 状态查询 `GET /briefings-api/v1/briefings/:feedId/:briefDate/status`：
  - 只接受具有 `briefings:read-own` 和对应系列权限的**固定令牌**；
  - 拒绝简报 OAuth 访问令牌（`bsa_`/`bsr_`）与报告 OAuth 访问令牌（`rsa_`/`rsr_`），返回 `401 invalid_token`；
  - 简报 OAuth 的 scope 与系列校验在 `/mcp/briefings` 验证，不在 HTTP 路由放宽凭据准入。
- 报告规约工具 `get_interpretation_format_spec` 的 `spec_version` 随站点版本升级：
  - 外部回归比较路径、权限、字段与行为；
  - 允许 `spec_version` 正常演进，不写死具体版本号；
  - `digest`、`spec_markdown`、`machine_rules` 的结构保持不变。

#### 7.5.7 旧地址验收范围限定

- “全部 404，无重定向”限定为**列明的规范路径 + 原请求方法**；不要承诺任意尾斜杠变体。
- 全站尾斜杠规则保持现状：`GET/HEAD` 的 `/admin/briefings/connections/` 可能先 301 规范化，再落到 404。
- 必须测试 `/admin/briefings/connections` 下线后与保留的 `/admin/briefings/:id` 路由交界：
  - 旧 `connections` 路径不得被 `:id` 路由渲染成 200；
  - 若由 `:id` 路由返回 404，可接受，但断言状态与页面语义；
  - 404 断言使用登录态；匿名请求命中现有 `/:id` 路由时会先进入登录检查，返回 302 属于鉴权门槛，不作为旧 URL 契约；
  - 不为后台迁移修改全站尾斜杠规则。

---

## 8. 后台管理 URL 重构（B2，与 B1 同一版本）

### 8.1 范围

- 与 B1 **同一版本 v1.44.0** 交付；
- 仅调整后台管理页面地址；**旧管理 URL 不保留、不做 302/307/308 兼容**（全站 GET/HEAD 尾斜杠规范化除外，见 §7.5.7）；
- 简报「来源与推送」页一并迁移到 `/admin/mcp/briefings/sources`；该页仅为后台管理面，外部智能体仍使用 `/mcp/briefings` 与 `/briefings-api/v1/briefings`，迁移不改变固定令牌、系列数据或接收行为；
- 不改变外部 MCP 服务、OAuth 访问路径、授权确认流程、令牌/scope/客户端回调；
- 部署后旧后台书签需改用新地址（已确认接受）。

核查结果：`/admin/briefings/connections` 仅在后台视图、页内链接与测试中引用，没有外部智能体、邮件或 API 指向该地址；外部接入只使用 `/mcp/briefings` 与 `/briefings-api/v1/briefings`。因此迁移仅影响后台书签与内部链接，不影响固定令牌、系列数据或外部调用。

### 8.2 新管理 URL

| 新地址 | 用途 |
|---|---|
| `/admin/mcp` | MCP 服务总览 |
| `/admin/mcp/briefings` | 科技资讯简报 MCP 概览 |
| `/admin/mcp/briefings/authorizations` | 简报授权管理 |
| `/admin/mcp/briefings/clients` | 简报接入客户端 |
| `/admin/mcp/reports` | 报告发布 MCP 概览 |
| `/admin/mcp/reports/authorizations` | 报告授权管理 |
| `/admin/mcp/reports/clients` | 报告接入客户端 |
| `/admin/mcp/reports/settings` | 报告发布设置（自动上架） |
| `/admin/mcp/clients` | 共享客户端、注册窗口、受信回调 |
| `/admin/mcp/briefings/sources` | 简报来源与推送（含来源、系列、固定令牌） |
| `/admin/oauth/consent/:id` | 简报授权确认（**保持不变**） |
| `/admin/report-oauth/consent/:id` | 报告授权确认（**保持不变**） |

旧管理地址直接下线，不再注册路由：

```
/admin/oauth
/admin/oauth/registration
/admin/oauth/callbacks
/admin/oauth/callbacks/candidates
/admin/oauth/clients/:id/enable|disable|delete
/admin/oauth/grants/:id/revoke
/admin/report-oauth
/admin/report-oauth/auto-publish
/admin/report-oauth/grants/:id/revoke
/admin/briefings/connections
/admin/briefings/feeds
/admin/briefings/feeds/:id
/admin/briefings/channels/:id
/admin/briefings/tokens
/admin/briefings/tokens/:id/revoke
```

说明：

- `/admin/briefings`、`/admin/briefings/new`、`/admin/briefings/auto-publish`、`/admin/briefings/:id/*` 仍属科技资讯内容管理，保留；
- 简报来源与推送页的表单 POST 一并迁到 `/admin/mcp/briefings/sources/*`，旧地址不再注册；
- 固定令牌、系列 ID、来源数据与外部接收行为均不变。

新管理 POST 路由：

| 路由 | 用途 |
|---|---|
| `POST /admin/mcp/clients/registration` | 开启/关闭注册窗口、清理未授权客户端 |
| `POST /admin/mcp/clients/callbacks` | 保存受信回调（`bodyLimit: 131072`，TOTP） |
| `POST /admin/mcp/clients/callbacks/candidates` | 信任/忽略待确认回调（`bodyLimit: 16384`，TOTP） |
| `POST /admin/mcp/clients/:id/enable` | 恢复客户端（两个服务） |
| `POST /admin/mcp/clients/:id/disable` | 停用并吊销两个服务授权 |
| `POST /admin/mcp/clients/:id/delete` | 删除客户端（`confirm=delete`，两个服务） |
| `POST /admin/mcp/briefings/authorizations/:id/revoke` | 吊销简报授权 |
| `POST /admin/mcp/reports/authorizations/:id/revoke` | 吊销报告授权 |
| `POST /admin/mcp/reports/settings` | 切换报告 MCP 自动上架 |
| `POST /admin/mcp/briefings/sources/feeds`、`/feeds/:id`、`/channels/:id`、`/tokens`、`/tokens/:id/revoke` | 来源、系列与固定令牌管理 |

授权页按客户端筛选：

- `GET /admin/mcp/briefings/authorizations?client=<client_id>`
- `GET /admin/mcp/reports/authorizations?client=<client_id>`
- 服务端精确匹配 `client_id`，非法/未知值按空结果处理；页面显示当前筛选对象与「清除筛选」链接；
- 从共享客户端卡片的「查看简报授权」「查看报告授权」带参数跳转；吊销后回到同一筛选结果。

所有管理 POST 的安全约束（bodyLimit、TOTP、CSRF、no-store、Referrer-Policy、`eachInstance` 扇出）见 §7.3.3，迁移时不得删减。

### 8.3 必须保持不变的外部路径

以下路径不得改动，并纳入回归测试：

```
/mcp/briefings
/mcp/reports
/briefings-api/v1/briefings
/briefings-api/v1/briefings/:feedId/:briefDate/status
/.well-known/oauth-protected-resource/mcp/briefings
/.well-known/oauth-protected-resource/mcp/reports
/.well-known/oauth-authorization-server
/oauth/authorize
/oauth/token
/oauth/register
/oauth/revoke
```

同时保持不变：

- `WWW-Authenticate` 中的 `resource_metadata` 地址；
- 客户端回调信任、注册窗口、PKCE、TOTP 授权确认；
- 令牌前缀、scope、resource 参数与 RFC 8707 隔离；
- 服务端生成的授权确认 URL（继续使用现有 `/admin/*/consent/:id`）；
- 简报 HTTP 状态查询：只接受具有 `briefings:read-own` 和对应系列权限的固定令牌；简报与报告两类 OAuth 访问令牌均返回 `401 invalid_token`；简报 OAuth 的 scope/系列校验在 `/mcp/briefings` 验证；
- 报告规约工具：路径、权限、字段与行为不变，`spec_version` 允许随站点版本演进。

### 8.4 实现注意

- 所有后台导航、页内链接、表单 action 一次性切换到新地址；
- 管理页统一保留 `Cache-Control: no-store`、`Referrer-Policy: same-origin`；
- `callbacks` 的 `bodyLimit: 131072`、`callbacks/candidates` 与授权确认的 `bodyLimit: 16384`、TOTP/CSRF 校验原样保留；
- 旧管理路由移除后，登录态下返回 404；匿名请求可能先 302 到登录页；授权确认页子路径单独注册，不受影响；
- 新路由中静态段（`registration`、`callbacks`、`sources`、`authorizations`、`clients`）先于 `:id` 参数路由注册，避免被吞掉；
- 授权确认页是 OAuth 流程的一部分，保持现地址与页面行为不变；进程内待批准请求在重启后仍需重新发起（见 §7.5.3）；
- 管理 POST 不再保留旧路径别名；测试覆盖旧地址下线；
- 不新增权限、不改 CSRF/TOTP 校验，不做数据库迁移。

### 8.5 验收标准

- 新地址可完成注册窗口、回调配置、客户端启停/删除、授权吊销、自动上架切换；
- 列明的旧管理规范路径与原请求方法在登录态下返回 404，无重定向；尾斜杠变体可先 301 规范化再 404；`/admin/briefings/connections` 与保留的 `/:id` 路由交界需单独断言，不能返回 200；匿名请求可能先 302 到登录页，不作为旧 URL 契约；
- 同意页地址不变；同一进程内授权流程一致；版本切换/重启后未批准请求需重新发起，注册窗口按需重开，已批准且授权码仍在有效期内的授权仍可兑换；
- 外部 MCP、OAuth 与简报 HTTP 路径的契约测试全部通过，包含 `/briefings-api/v1/briefings/:feedId/:briefDate/status` 与报告规约工具的字段/行为回归；
- 所有计数/状态与 B1 设计一致；`spec_version` 允许随站点版本演进。

---

## 9. 文案规范

| 场景 | 使用 | 避免 |
|---|---|---|
| 一级菜单 | MCP 服务 | OAuth 管理、MCP 授权 |
| 简报服务 | 科技资讯简报 MCP | 简报 OAuth |
| 报告服务 | 报告发布 MCP | 报告解读发布 MCP、报告 OAuth |
| 分类 | 报告解读（本期已开放） | 报告解读服务 |
| 共享客户端 | MCP 客户端与回调 | 简报 OAuth 管理、OAuth 授权管理 |
| 服务内客户端视图 | 接入客户端 | 客户端（易被理解为共享客户端管理） |
| 服务授权 | 授权管理 | 授权记录（作为页面标题时） |
| 全局操作 | 停用（影响两个服务） / 删除（影响两个服务） | 停用客户端 / 删除客户端（未注明影响） |

页面中固定保留一句说明：

> 客户端注册表与回调信任由两个 MCP 服务共用；授权、令牌与权限按服务隔离。

---

## 10. 测试计划

### 10.1 菜单、内容与权限

新增 `test/mcp-admin.test.js`：

1. 总览渲染两个服务、地址、scope、授权计数与快捷入口；
2. 共享客户端页合并简报/报告现存授权计数与待兑换，最近令牌取较新值；
3. 只有报告授权的客户端显示报告现存授权数与待兑换，且不出现“无法调用”；
4. 停用/删除按钮包含“影响两个服务”提示；
5. 服务页「接入客户端」只显示该服务相关客户端，空状态有共享页入口；
6. 报告服务概览只展示工具注册表中的「报告解读」，不展示未登记分类；
7. 导航高亮：MCP 总览、服务页、授权页、接入客户端页均高亮「MCP 服务」；
8. 首版计数：批准未兑换 → 现存 1、待兑换 1、最近令牌空；兑换后 → 待兑换 0、最近令牌有值；时钟推进 61 分钟后离线授权仍为现存记录但页面不声称“可调用”；从未兑换且授权码已过期的离线授权 → 现存记录保留、待兑换 0；
9. 页面不展示「当前可调用 / 可刷新」列，只用「现存授权记录」「待兑换」「最近令牌」「状态」；
10. 服务卡分别展示 OAuth 状态（客户端数/现存授权/待兑换/最近令牌）、简报固定令牌、报告自动上架，不合并为单一“可用”指标；
11. `Referrer-Policy`：完整应用下 `/admin/mcp`、带查询参数、子页、表单响应、错误响应最终均为 `same-origin`；两类同意页仍为 `same-origin` 且 CSP 行为不变；
12. 来源管理表单错误：缺少推送协议返回 400、冲突返回 409、固定令牌仅签发响应显示一次，不因迁移变成 303。

### 10.2 管理 URL 下线与新地址

- 列明的旧管理规范路径（`/admin/oauth`、`/admin/report-oauth`、`/admin/briefings/connections` 及其管理子路径）登录态下与原请求方法返回 404，无重定向；匿名请求可能先进入登录检查返回 302，不作为旧 URL 契约；
- 尾斜杠变体允许按全站规则先 301 规范化再 404；单独测试 `/admin/briefings/connections` 与保留 `/admin/briefings/:id` 的交界，登录态下不得返回 200；
- 新地址可完成注册窗口、回调、客户端启停/删除、授权吊销、自动上架切换、来源/系列/固定令牌管理；
- 共享停用：模拟第二侧失败时两侧 `disabled_at`、授权吊销与审计一起回滚；删除：两侧授权/令牌记录清理、旧凭据失效，审计按 §7.5.4 口径（共享 `client.delete`，不声称报告侧逐授权审计）；
- 授权确认页 `/admin/oauth/consent/:id`、`/admin/report-oauth/consent/:id` 保持可用；
- 同一进程内新旧代码路径的同意页流程一致；重启后未批准请求返回 410，注册窗口关闭，已批准且仍在有效期内的授权码仍可兑换（按 §7.5.3 分开断言，不笼统写“进行中的授权不受影响”）；
- 内部链接与表单 action 全部指向新地址；
- 简报固定令牌仍可用于 `/mcp/briefings` 与 `/briefings-api/v1/briefings`；`GET /briefings-api/v1/briefings/:feedId/:briefDate/status` 只接受固定令牌（`briefings:read-own` + 系列权限），简报与报告两类 OAuth 访问令牌均返回 `401 invalid_token`；
- 外部 `/mcp/*`、`/briefings-api/*`、`/.well-known/*`、`/oauth/*` 契约回归；报告规约工具比较路径、权限、字段与行为，允许 `spec_version` 随版本演进；
- 简报/报告 OAuth 通知正文中的后台链接为新地址（用假 pusher/mailer 断言）；
- `/admin/mcp/...` 与 `/admin/report-oauth/consent/...` 的 500 走脱敏日志分支，不记录原始错误；
- 更新 `test/briefing-oauth.test.js`、`test/briefing-oauth-neutral.test.js`、`test/report-oauth.test.js`、`test/briefing-module.test.js`、`test/briefing-views.test.js` 中的管理页 URL；`test/mcp-admin.test.js` 集中断言旧管理 URL 404 与路由交界。

### 10.3 手工验收

- 管理员登录 → MCP 服务 → 两个服务卡信息正确；
- 只接报告的客户端在共享页可见报告授权；
- 从客户端卡片跳转到对应授权页并筛出该客户端；
- 停用客户端后两个服务的授权都显示吊销原因；
- 外部 Agent 重新连接、授权、发布报告解读全流程不受影响。

---

## 11. 风险与回滚

| 风险 | 影响 | 处理 |
|---|---|---|
| 共享客户端语义被误解 | 误以为两套客户端 | 总览与客户端页固定说明；全局操作标注影响范围 |
| 误停/误删 | 两个服务同时失效 | 二次确认 + 明确文案；授权页仍可单独吊销 |
| 仅注册未授权的客户端 | 服务页列表为空 | 共享页显示全部客户端；服务页空状态给入口 |
| 计数口径误导 | 把授权有效期当成“可调用” | 首版只展示现存授权/待兑换/最近令牌，不展示可调用/可刷新；合并逻辑独立模块 |
| 简报 HTTP 状态查询放宽凭据 | OAuth 令牌被误用于 HTTP 接口 | 只接受固定令牌；两类 OAuth 均断言 401 invalid_token |
| OAuth 告警通知链接仍指旧地址 | 管理员收到 404 无法处理 | `src/app.js` 两处通知同步改新地址，并加假 pusher/mailer 断言 |
| 500 脱敏分支漏掉新前缀 | 原始表单/凭据片段进入日志 | 扩展 `/admin/mcp`、`/admin/report-oauth/`，抽公共判断并加日志测试 |
| 迁移时漏掉 bodyLimit/TOTP/安全头 | 安全回归 | §7.3.3 清单逐项核对；测试覆盖回调与授权确认 |
| `Referrer-Policy` 被全局钩子覆盖 | 管理页 Referer 策略不符合预期 | 在 `onSend` 识别 `/admin/mcp`，完整应用断言最终响应头 |
| 来源管理错误落入通用 303 分支 | 表单校验失败变成跳转，固定令牌展示丢失 | `isBriefingAdminPath` 覆盖新路径，保持 400/409/200 语义 |
| 重启后承诺“进行中授权不受影响” | 用户误解，实际 pending 410 | 文档拆分为同一进程与重启两种验收 |
| 停用两侧非原子 / 删除审计口径不清 | 部分吊销或审计缺失 | 外层事务 + 明确删除审计契约（§7.5.4） |
| 旧管理 URL 下线 | 旧书签/脚本失效 | 已确认接受；文档与页面内链接全部更新 |
| 旧路由误伤同意页 | 授权流程中断 | 同意页子路径单独注册；旧管理路由精确移除并加回归测试 |
| 外部路径被误改 | Agent 接入中断 | 将外部路径列入不可变清单与契约测试 |

回滚：

- 无数据库迁移，回滚即恢复上一镜像与路由；
- 回滚后旧管理地址随旧镜像恢复，新地址不再可用；
- 管理员在部署期间执行的停用/删除是数据变更，不会随镜像回滚恢复；
- 授权确认页地址不变；未批准请求仍受进程重启影响，需重新发起。

---

## 12. 交付

| 项目 | 内容 |
|---|---|
| 版本 | **v1.44.0**（B1 + B2 同一版本） |
| 交付方式 | 一个 PR（可含多个提交）或同版本连续合并，不单独发 B2 |
| 数据库 | 无迁移 |
| 执行器 | 1.12.1 不变 |
| 外部契约 | `/mcp/*`、`/briefings-api/*`、`/.well-known/*`、`/oauth/*` 不变 |
| 旧管理 URL | 不保留，直接下线 |

---

## 13. 已确认

1. B1 与 B2 同一版本实现；
2. 旧管理 URL 不保留，不需要重定向兼容；
3. 服务命名「报告发布 MCP」；
4. 报告服务统一，分类由 tools 区分，本期只开放报告解读；
5. 服务页「接入客户端」保持只读，停用/删除只在共享客户端页；
6. 简报「来源与推送」页迁移到 `/admin/mcp/briefings/sources`；该页仅后台管理面，不影响外部 `/mcp/briefings` 与 `/briefings-api/v1/briefings`；
7. 评审 v1.3 的契约纳入实现：全局 `Referrer-Policy`、来源表单 400/409 分支、重启语义拆分、共享停用事务与删除审计口径、现存授权/待兑换/最近令牌口径、外部回归清单、旧地址验收范围；
8. 评审 v1.4 的两项收紧：简报 HTTP 状态查询只接受固定令牌；首版不展示“当前可调用 / 可刷新”，待兑换以授权码仍有效为准。
