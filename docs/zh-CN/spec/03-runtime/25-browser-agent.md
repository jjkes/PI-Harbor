# 25. 浏览器 Agent

- 状态：内建工具、交互动作、日志管线、标签页、分区、下载、开发服务器发现与来源策略核心均已实现。来源设置、审批模式与元素选取器仍未完成。
- 决策：[ADR 0353](../../../adr/0353-builtin-agent-browser-control.md)
- 设计：[browser-control 设计](../../../superpowers/specs/2026-11-30-browser-control-design.zh-CN.md)
- 英文源规格：[英文源规格](/spec/03-runtime/25-browser-agent)

英文页面是规范源。本页保留动作名、错误码与代码结构，便于中文读者查阅；实现必须以英文规范中的完整定义为准。

## 1. 工具与授权

`Browser` 是由 Electron main 提供服务、执行前经由 host-core 授权的内建工具——与 `GenerateImages` 走同一座桥（`agent-sidecar.ts` 的 `hostGated`）。它是中风险；`evaluate` 与 `cdp` 声明为高风险。Plan 和 Goal 只在运行时转发了被调用的只读动作时才放行（`packages/shared/src/browser-agent.ts` 中的 `BROWSER_PLAN_SAFE_ACTIONS`）；列表为空或缺失即拒绝。

面向模型的名称和最初的八个动作名保持不变。随应用打包的 `pi.browser` 插件只贡献外壳，不注册工具；`pi.browser.*` 仍是同一 host 之上的公开插件 API。

## 2. 动作

| 动作 | 状态 | 备注 |
|---|---|---|
| `navigate` | 已实现 | http(s) URL 或工作区相对的 HTML 路径 |
| `back` / `forward` / `reload` | 已实现 | 仅历史记录项；按 URL 导航仍由 host 决定 |
| `snapshot` | 已实现 | `eN` uid，在下次快照前有效 |
| `screenshot` | 已实现 | 视口或整页；图像块加 scratch 路径 |
| `click` / `fill` | 已实现 | 按 uid，在可见中心点发起可信输入 |
| `hover` | 已实现 | 在元素中心发出 `mouseMoved` |
| `scroll` | 已实现 | 在 uid 或视口中心滚轮；报告结果偏移量 |
| `press_key` | 已实现 | 规范按键组合 token（`"CTRL+ENTER"` 或 `["CTRL","C"]`） |
| `select_option` / `set_checked` | 已实现 | 报告控件最终状态 |
| `wait_for` | 已实现 | `load`、`selector`、`text`、`url`；上限 15 秒 |
| `console` | 已实现 | 对 console 日志文件分页 |
| `network` | 已实现 | 对 network 日志文件分页 |
| `dev_servers` | 已实现 | 回环探测加会话输出解析 |
| `tabs` | 已实现 | `list`、`new`、`select`、`close`；id 限定在所属会话内 |
| `evaluate` | 已实现 | 白名单内的 `Runtime.evaluate`，结果上限 64 KiB |
| `cdp` | 已实现 | 默认拒绝的 CDP 白名单 v2 |
| `styles` | 已实现 | 计算属性映射；按需附带命中的规则选择器 |
| `pick` | 已实现 | 装配页内浮层；用户点击后解析出选择器、角色、名称、文本、盒模型与计算样式；超时或 Escape 返回 `null` |

## 3. 观察

快照是压平为 `eN` 句柄的辅助功能树，句柄映射到后端节点 id。同一标签页中的下一次快照会使 uid 失效；失效 uid 返回 `BROWSER_STALE_UID` 并附带一份新快照。截图是 JPEG 且有界（视口 1280x800，整页 1280x2048），只对视模型以图像块返回，且始终带 scratch 路径。

## 4. 日志

```text
<session scratch>/browser/console.log     # seq \t timestamp \t level \t text
<session scratch>/browser/console.log.1   # one rotated generation
<session scratch>/browser/network.jsonl   # one request/response pair per line
```

- console 消息在捕获时追加，经过转义以保证一条消息只占一行，并按序列编号；序列从保留的行数续接。
- network 条目由 `Network.*` 事件折叠为 method、URL、status、mime、size、duration、failure class。从不请求 body。
- `Network.enable` 仅在安装了 sink 时才发出；分离时会丢弃进行中的请求。
- 一页返回路径、总行数、预览（console 优先错误/警告；network 优先失败与慢请求）和游标。详细阅读是模型 `Read`/`Grep` 的工作。

## 5. 标签页、存储与下载

- 标签页 id 是能力：`listTabs` 只返回给所属会话，`select`/`close` 会校验归属。
- 分区：项目会话用 `persist:browser-<sha256(projectPath)[0..16]>`；没有项目的会话用 `ephemeral:browser-<uuid>`。遗留的 `persist:work-browser` 分区留在磁盘上，不再使用。
- 对每个会话分区，下载被拒绝一次（取消 `will-download`）。

## 6. 来源策略

页面变更类动作按动作针对页面当前来源判定，而不只在导航时判定，因为链接点击、重定向和 `window.location` 都会移动页面：

- 默认规则：`http://localhost:*`、`http://127.0.0.1:*`；
- 设置中的会话规则扩展默认规则；
- `about:blank`、空 URL 和工作区的 `file:` 页面没有远程来源，予以允许；
- 任何其他不能产出可用来源的 URL（userinfo 技巧、`data:`、畸形输入）都被拒绝；
- 只读动作永不受门控。

被拒绝的动作返回 `BROWSER_ORIGIN_NOT_ALLOWED`，并附当前来源与原因。

## 7. 审计

每个到达页面的尝试都会通过 host-core 既有的 `audit.append` 留下一条记录（kind `agent.browser`）：surface、动作、结果、错误码，以及被针对的来源。输入文本、坐标与截图从不进入载荷，因此审计日志不会变成用户操作的副本。参数校验失败永不触达页面，也不写任何记录。写入是尽力而为：审计失败不得让动作失败。

## 8. 错误

`BROWSER_NO_PAGE`、`BROWSER_TAB_NOT_OWNED`、`BROWSER_STALE_UID`、`BROWSER_UID_NOT_FOUND`、`BROWSER_SECURE_FIELD`、`BROWSER_ORIGIN_NOT_ALLOWED`、`BROWSER_ACTION_BLOCKED`、`BROWSER_ACTION_FAILED`、`BROWSER_APPROVAL_REQUIRED`、`BROWSER_SUSPECTED_INJECTION`、`BROWSER_SUBMIT_REQUIRES_CONFIRMATION`、`BROWSER_DOWNLOAD_BLOCKED`、`BROWSER_EVALUATE_DENIED`、`BROWSER_CDP_METHOD_NOT_ALLOWED`、`BROWSER_WAIT_TIMEOUT`、`BROWSER_LOG_ROTATED`、`BROWSER_PARTITION_UNAVAILABLE`、`BROWSER_DEV_SERVER_UNKNOWN`（见 `packages/shared/src/browser-agent.ts` 的 `BROWSER_ERROR_CODES`）。

## 9. 审批模式

`AppSettings.browserApproval` 选择页面变更类动作如何被准入：

| 值 | 行为 |
|---|---|
| 缺省 / `auto` | 当前行为：由来源策略决定，没有额外卡片 |
| `manual` | 每个变更类动作（共享契约归为高于 `low` 的任何动作）都标记为 `requiresConfirmation`，因此即便在 Auto 下 host-core 仍保留权限卡；对 `Browser` 的会话授权是常设答复 |
| `allowlist` | 保留：在出现按来源的会话授权前按 `auto` 处理 |

模式由 main 在启动时解析并随 sidecar 参数传递；运行时按调用附带它，由 host-core 决定。省略该标志的旧运行时会回退到 `auto`，它绝不会放宽来源策略已经允许的范围。

## 10. 未完成事项

上述审批模式与来源的设置界面、请求体捕获，以及让被选取元素能在下一条提示中被引用的 Composer `@element` token。页面侧选取本身已交付；浏览器工具栏开关纯属呈现层。
