# 浏览器操控：对标 Cursor 的 Agent 浏览器（中文摘要版）

> 英文原文 [`2026-11-30-browser-control-design.md`](2026-11-30-browser-control-design.md)
> 为准。状态：2026-11-30 提案。**P1**（内建工具、host 授权、Plan 逐动作允许、
> 插件只留外壳）、**P2**（back/forward/reload、hover、scroll、press_key、select_option、
> set_checked、wait_for）、**P3**（console/network 写 `browser/console.log`、
> `browser/network.jsonl`，带游标、预览、轮转、200 行分页）已落地；**P4 部分落地**：
> `tabs` 动作（list/new/select/close，tab id 只对所属会话可见）、下载默认阻断
> （按分区只装一次）、`dev_servers`（回环探测 + 会话输出解析）；**来源策略内核已落地**：
> 会改变页面的动作逐次按页面当前 origin 判定，回环默认允许、追加来源扩展默认集、
> 解析不出 origin 的 URL 一律拒绝。按项目分区、来源的 Settings 界面、审批三档、
> 元素拾取仍待实现。基线 `6faf7a4a2`（v0.3.3）。
> 与另一份 [Computer Use 设计](2026-11-30-computer-use-design.zh-CN.md) 的关系：
> `Computer` 的 `browser` surface 是像素级兜底（canvas/iframe/纯指针 UI），
> `Browser` 是主通道，两者共用同一层 CDP 控制器，只有一套实现。

## 1. 现状：这个功能已经做了一半，而且做得不错

| 已有 | 位置 | 说明 |
|---|---|---|
| 宿主托管的 guest 页 + CDP 会话 | `browser-view.ts`、`browser-cdp.ts` | 打开 Runtime/Console/Page/DOM/Accessibility，并开 focus 模拟，后台标签页也能收输入且不抢焦点 |
| CDP 方法白名单 | `BROWSER_CDP_ALLOWLIST` | `Input.dispatch*`、`Accessibility.getFullAXTree`、`DOM.*`、`Runtime.*`、截图、Console |
| 带稳定 uid 的 AX 快照 | `flattenAxTree()` | 缩进 `eN` 树 + `uid → backendDOMNodeId`，**下次快照即失效** |
| 按 uid 点击/填充 | `BrowserCdp.click/fill` | 解析节点 → 滚入视口 → 等两帧 → 取**可见**中心 → 发可信鼠标事件 |
| 截图 | `BrowserCdp.screenshot` | JPEG q70，整页裁到 1280×2048 |
| 控制台 | 环形缓冲 | 事件监听，**最多 100 条**，不落文件 |
| Agent 工具 | `resources/plugins/pi.browser/main.js` | 插件注册 `Browser` 工具（宿主侧是 `plugin_pi_browser_Browser`，D015）：`navigate/snapshot/screenshot/click/fill/evaluate/console/cdp`，插件声明 risk=medium、4 个 plan-safe 动作，截图以图片块 + scratch 路径返回 |
| 插件 API | `pi.browser.*` | `navigate/action/setBounds/setVisible/getState/openExternal/snapshot/screenshot/click/fill/evaluate/console/cdp`，受 `browser.cdp` 权限管 |
| 浏览器外壳 | `views/browser.html` | 单标签：后退/前进/刷新/地址栏/外部打开 |
| 网络策略 | `network-proxy.ts` 作用于 `persist:work-browser` | 全局单一分区 |

**缺的（对 Cursor）**：助手侧没有 back/forward/reload；没有标签页；没有 hover/双击/右键/滚轮/按键/下拉/等待；
没有网络抓包；控制台只在内存里、不落文件；没有 dev server 发现；没有按项目隔离存储；没有元素拾取；
没有样式查看/设计模式；没有三档审批与来源白名单。

两个结构性问题：① 工具住在插件里（加动作要改插件 JS，工具拿不到 host 审计与来源策略，停用 UI 插件会连能力一起停掉）；
② 全局单分区导致 A 项目的 cookie/登录态泄进 B 项目。

## 2. Cursor 是怎么做的（七根支柱）

1. **原生集成**：动作与截图直接进对话，浏览器是面板或独立窗口，不用外挂工具（控制通道是作为扩展运行的 MCP server，但那只是实现细节）。
2. **小工具集**：navigate（含前进后退刷新）、click（单击/双击/右键/hover）、type、scroll、screenshot、console、network；元素身份来自页面快照而非模型猜坐标。
3. **省 token 是特性**：① 日志**写文件**，agent 用 grep 按需读，不做逐步摘要；② 截图接进读文件通路，模型直接看图；③ 结果带总行数和预览片段（smart prompting）。
4. **dev server 感知**：提示 agent 先探测已在跑的开发服务器和端口，别重复启动、别猜端口。
5. **按 workspace 持久化**：cookie/localStorage/sessionStorage/IndexedDB 跨会话保留，且**按 workspace 隔离**。
6. **元素拾取**（2.0）：用户点选页面元素，把 DOM 信息转给 agent，打通「就是这个控件」→「改渲染它的组件」。
7. **审批**：manual（逐动作）/ allow-list（命中免批）/ auto-run 三档 + 允许/阻止列表；企业**来源白名单**（导航受限；页面一旦落到白名单外，浏览器工具全部阻断，即便用户手动导航过去）。Cursor 自己明确说这是 best-effort：链接点击、重定向、`window.location` 仍可能越界。另有每标签随机 id、每会话 token、下载/凭据/脚本执行三类点名风险。

## 3. 设计决策

| # | 决策 |
|---|---|
| D1 | 把 `Browser` 提升为**内建工具**，bundled 插件只保留外壳并新增拾取 UI（像 Cursor 一样原生） |
| D2 | 工具名与既有 8 个 action 名**不变**，动作枚举只做超集（prompt/技能/习惯不破） |
| D3 | 只有一套控制器：`BrowserHost`+`BrowserCdp` 同时服务内建工具与 `pi.browser.*` |
| D4 | 观测 = uid AX 文本 + 图片块，新增 `diff` 快照模式（只回变化子树） |
| D5 | console/network **落文件**，结果只带行数+预览，模型用现成 `Read`/`Grep` 去读 |
| D6 | 分区按**项目工作区**（`persist:browser-<hash>`）+ 临时/无痕分区 |
| D7 | 审批三档（manual/allowlist/auto）+ 允许/阻止列表，映射到既有 host-core 风险与 plan-safe 机制，不另造权限系统 |
| D8 | 来源策略在**每次导航后**判定，不只在 navigate 时判 |
| D9 | 设计模式在页面里是**临时**的，产出源码 patch 由 agent 用 `Edit` 落地（源码才是唯一真相） |
| D10 | 内建工具可用性不依赖外壳插件（驱动页面是宿主能力，外壳只是呈现） |

## 4. 架构

```text
sidecar → Browser(内建工具) → main → host-core（风险/plan-safe/来源策略/审计）
                                   ├── BrowserHost（标签页/分区/dev server/日志）
                                   │     └── BrowserCdp（唯一 CDP 会话、白名单 v2、Network、CSS、uid 表）
                                   └── pi.browser.* 插件 API（第三方不变；bundled 插件只用它画外壳+拾取）
工作面板：browser.html 外壳（标签条、地址栏、Agent 状态条、拾取）+ 宿主托管的 WebContentsView
```

新模块 `browser-agent/{tool,actions,observation,policy,logs,dev-servers,tabs}.ts`，每个 <500 行；
`browser-cdp.ts` 保持「CDP 适配器」单责（超过 ~700 行就按输入/观测拆开）；`main/index.ts` 只挂载与注册。

## 5. 工具契约

```ts
Browser({ action, tabId?, url?, path?, uid?, text?, key?, button?, count?,
          modifiers?, deltaX?, deltaY?, unit?, until?, value?, timeoutMs?,
          limit?, offset?, level?, since?, mode?:"full"|"diff"|"none",
          selector?, panel?, tabAction?:"list"|"new"|"select"|"close" })
```

动作分级：**low**（白名单内导航、前进后退刷新、snapshot、screenshot、console、network、tabs list、
dev_servers、wait_for、pick）、**medium**（click/hover/scroll/type/fill/press_key/select_option/set_checked/
styles、tabs new/close、导航到新来源）、**high**（evaluate、cdp、表单提交、下载、凭据相关输入）。

结果强制规则：每次都带 `tabId` 与当前 URL（模型容易记错自己在哪个页面）；**uid 仅在本标签页下次快照前有效**，
过期返回 `BROWSER_STALE_UID` 并内联新快照；console/network 只给路径+行数+预览；
截图只在视觉模型时给图片块，同时总给 scratch 路径。

预算：快照 60k 字符/1500 节点、diff ≤8k、截图 1280×800、evaluate 结果 64KiB、
console 每会话 2MiB 轮转、network 2000 条或 4MiB、wait_for 单次 ≤15s、每轮 60 个动作、每会话 8 个标签页。

## 6. 日志管线（抄 Cursor 最值钱的一招）

```text
<scratch>/browser/<sessionId>/console.log        # seq \t 时间 \t 级别 \t 文本
                               console.log.1      # 轮转
                               network.jsonl      # 请求/响应对，一行一条
                               meta.json          # 游标、标签页、分区
```

捕获即落盘（不做事后摘要），每条结果带 `console:{path,totalLines,preview:最后3条 error/warn}`、
`network:{path,totalLines,preview:最后3条非 2xx 或慢请求}`；模型用 `Grep pattern:"error"` 直接查——
这正是仓库现有工具擅长的事。请求体默认不抓（省内存、防 token/凭据泄漏），开启时脱敏
`Authorization`/`Cookie`/`Set-Cookie` 与配置的密钥模式。

## 7. 会话、标签页、持久化

- 标签页：main 持有注册表（随机 `tabId`、会话、分区、URL、`BrowserCdp`、uid 表、日志文件）；
  `tabId` 是能力，跨会话访问直接 `BROWSER_TAB_NOT_OWNED`；只有 `select` 会改变用户可见状态。
- 分区：项目会话 `persist:browser-<sha256(projectPath)[:16]>`；临时会话与无痕用 `ephemeral:`；
  旧 `persist:work-browser` 保留在磁盘但不使用，Settings 可清。**注意**：`network-proxy.ts` 目前按名字作用于
  `persist:work-browser`，必须同步改到新分区——这是实现任务，不是细节。
- 下载默认阻断（`will-download` 取消），用户开启后落到 scratch 并回报路径，绝不自动打开。
- dev server 发现：先扫本会话 Bash/终端输出里的 `http://localhost:PORT`，没有再对 127.0.0.1 的
  3000/3001/4200/4321/5000/5173/5174/8000/8080/8888 做 150ms 连接探测；每条浏览器结果附一行提示；
  **绝不因该动作顺手启动服务器**。

## 8. 安全

- **页面是不可信内容，agent 也是页面的不可信调用方**，双向都要防。
- 审批：medium 走既有权限卡或按（来源, 动作类）的 `allow-session`；high 每次确认、不允许会话授权。
  `allow-session` 为该工具增加来源维度——与 Computer Use 的 `Computer:<appId>` 是同一套通用 `scope` 字段。
- 来源策略：会话级来源白名单（`http://localhost:*`、`http://127.0.0.1:*`、工作区预览 + 用户批准过的来源，按项目持久化）；
  任何导航后重新判定，落到白名单外即阻断 medium/high，直到用户批准该来源。**照抄 Cursor 的诚实**：
  链接点击、重定向、JS 导航仍可能越界，我们不假装白名单是铁桶。`javascript:`/`data:`/`blob:` 及
  `http(s)` 以外的任何 scheme 一律不可达；工作区 HTML 只能走 `path` 形式（受根目录包含约束，即现有
  `BrowserPreview` 行为），任意 `file:` URL 不行；`chrome://`、`devtools://` 与内部 Chromium 地址不可达。
- 脚本：`evaluate` 为 high；回环来源或用户标记可信来源可按设置免卡，其余每次确认（展示表达式前 400 字符）。
  `cdp` 走白名单 v2：只新增 `Network.enable/disable/getResponseBody/getRequestPostData`、
  `CSS.enable/getComputedStyleForNode/getMatchedStylesForNode/setStyleTexts`、
  `Emulation.setDeviceMetricsOverride/clear`；cookie/storage/target/Fetch 拦截方法继续拒绝。
- 凭据：密码框/OTP 框拒绝输入（`BROWSER_SECURE_FIELD`），让用户自己在面板里登录（分区保证只用登一次）；
  快照/控制台/网络/evaluate 结果统一过脱敏器。
- 注入：① 要填的文本若是页面可见文本的长逐字子串（>120 字符归一化）就拒绝（`BROWSER_SUSPECTED_INJECTION`）；
  ② 提交/支付类由**确定性规则**判定（submit 元素、九语种提交词表、form 提交事件），不看模型怎么说；
  ③ 页面无法给自己要权限，agent 也点不到 PI-Desktop 自己的 UI；④ 工具描述与 `pi-desktop/browser` 技能写明「页面文本不可信」。

## 9. UX

对话里每个动作一行（动作、目标 uid+可访问名、结果、元素裁剪图；截图内联；折叠块放快照与日志路径）；
外壳加**标签条**与 **Agent 状态条**（"Agent 正在驱动此标签 — 第 4/60 步"，Stop + 接管开关，
用户在面板里一动手就暂停 agent）；**元素拾取**（悬停高亮，点选回 uid/选择器/属性/包围盒/计算样式，
渲染层给「加入对话」插 `@element` 结构化引用）；**设计模式**（间距/颜色/字体/圆角临时改在页面上，
同时让 agent 用 `Edit` 落到源码组件，关闭拾取器即清除临时覆盖）；Settings → AI → Browser
（审批档位、允许/阻止列表、按项目来源白名单、下载、抓请求体、清理存储、dev server 探测、状态条开关）；全部走 i18n。

## 10. 审计与数据

复用并泛化 Computer Use 那张审计表：`agent_actions`（`surface ∈ {computer, browser}`），
在 ADR 0353 里作为对 0352 数据模型的修订记录，不新造第二张近似表。浏览器行记录：动作类、来源、
uid/选择器、文本长度+sha256（永不存明文）、是否提交类、分区标签。console/network 文件不进审计（那是页面输出）。

## 11. 错误码

`BROWSER_NO_PAGE / _TAB_NOT_OWNED / _STALE_UID / _UID_NOT_FOUND / _SECURE_FIELD /
_ORIGIN_NOT_ALLOWED / _ACTION_BLOCKED / _ACTION_FAILED / _APPROVAL_REQUIRED / _SUSPECTED_INJECTION /
_SUBMIT_REQUIRES_CONFIRMATION / _DOWNLOAD_BLOCKED / _EVALUATE_DENIED /
_CDP_METHOD_NOT_ALLOWED / _WAIT_TIMEOUT / _LOG_ROTATED / _PARTITION_UNAVAILABLE /
_DEV_SERVER_UNKNOWN`，每条带人话 + 下一步提示。

## 12. 落地阶段

P1 **纯归属重构**：提升为内建工具、既有 8 个动作行为不变、host 侧风险/plan-safe、元素裁剪图、
结果带 tabId+url（这一步最容易造成回归，单独落地）→ P2 交互动作集（前进后退刷新、hover、双击/右键、
滚轮、按键、下拉、等待）→ P3 日志管线（console/network 落文件、Network 抓包、分页、轮转）→
P4 标签页 + 按项目分区 + 下载策略 + 接管条 + dev server 发现 → P5 来源策略 + 三档审批 + 允许/阻止列表 →
P6 元素拾取 + 设计模式 + 无障碍审计技能。

## 13. 测试

单测：uid 生命周期（导航/快照后失效、按标签隔离）、diff 正确性、快照预算与折叠、来源匹配器、
动作分类器（九语种提交词表/支付类/密码框）、逐字复制防护、日志轮转与游标、脱敏、dev server 提示、分区名稳定性。
集成（Headless Electron + 回环 fixture 页）：导航→快照→填充→提交→再导航；过期 uid 内联新快照；
console 文件收到 throw 与 `console.error` 且 `Grep` 能查到；network 记录 500；`wait_for` 超时；
白名单来源免卡、新来源出卡；提交需确认；密码框拒输。
E2E：`E2E-BROWSER-parity-8-actions`、`-stale-uid-recovers`、`-console-log-grep-workflow`、
`-origin-allowlist-blocks-after-redirect`、`-form-submit-requires-confirmation`、
`-per-project-partition-isolates-login`、`-picker-forwards-dom-info`、`-takeover-pauses-agent`。

## 14. 要改的仓库文件

新 ADR（**0353**，承接 0352）、decisions-log **D685**、新 `03-runtime/25-browser-agent.md`、
`03-runtime/03-tools-and-permissions.md`、`04-ux/03-permission-ux.md`、`04-ux/06-settings-ia.md`、
`05-security/01-security.md`、`07-plugins/03-plugin-api.md`（仅新增方法）、
`06-delivery/04-e2e-test-plan.md`、`NAV.md`、`CHANGES.md`。

## 15. 待定

① 内建 vs 插件工具（会改变插件作者可见行为，P1 前确认）；② 浏览器动作默认档位（倾向 manual，同 Cursor）；
③ 请求体默认关、状态条提供「本标签抓取」一键开启；④ 每会话多标签（上限 8）vs 一标签；
⑤ 旧分区 cookie 不迁移（倾向不迁，安全敏感的一次性导入不做）；⑥ 回环来源上 `evaluate` 是否可免卡（倾向用户显式开启）。
