# 24. Computer Use

- 状态：P0 已实现（契约、策略、fixture、Electron 控制器客户端与工具），**macOS 后端**也已实现：TCC 探测、窗口枚举、有界辅助功能遍历、CGEvent 输入与窗口截图。Windows 与 Linux 尚无后端，这些构建返回 `COMPUTER_DISABLED`。
- 决策：[ADR 0352](../../../adr/0352-computer-use-native-desktop-control.md)
- 设计：[computer-use 设计](../../../superpowers/specs/2026-11-30-computer-use-design.zh-CN.md)
- 英文源规格：[英文源规格](/spec/03-runtime/24-computer-use)

英文页面是规范源。本页保留协议字段、错误码与代码结构，便于中文读者查阅；实现必须以英文规范中的完整定义为准。

## 1. 工具

`Computer` 是内建、仅 Agent 模式可用、高风险的工具。Plan 和 Goal 在权限卡之前就拒绝它（`03-tools-and-permissions.md`）。

```text
Computer({ actions[1..4], surface?, displayIndex?, windowId?, observation? })
```

封闭动作词表：`screenshot`、`move`、`click`、`drag`、`scroll`、`type`、`keypress`、`wait`、`press_element`、`set_value`、`focus_element`、`select_row`、`list_windows`、`focus_window`、`launch_app`。没有 shell、AppleScript 或任意调用逃逸口。一个批次按顺序执行，并以一次观察结果作答。

参数校验在 main 中、接触控制器之前完成：空批次、超过四个动作、未知的 `type` 或已取消的回合都会被拒绝并返回 `COMPUTER_ACTION_BLOCKED`。

## 2. 进程模型

```text
pi sidecar → main → host-core tools.execute (authorization, high risk)
                        ↓
                  ComputerController (NDJSON, serialized)
                        ↓
                  pi-harbor-computer-use   ← one process per app run
                        ↓
                  platform backend (not implemented)
```

- `crates/computer-use` 拥有协议（版本 1）、坐标映射器、辅助功能快照边界、动作策略，以及 `Backend` trait。
- 该辅助进程不持有数据库，也没有网络。它由 main 启动，像其他 sidecar 一样被监督；崩溃或调用超时会替换它，并让进行中的调用以 `COMPUTER_CONTROLLER_UNAVAILABLE` 失败。
- 调用串行化：同一时刻线路上只有一个请求，因为同一时刻只能有一组合成事件在飞行中。
- 二进制解析顺序：`<resources>/computer-use/pi-harbor-computer-use`、`target/release`、`target/debug`（开发）。启动时缺少二进制不算错误；工具会报告 `COMPUTER_DISABLED`。
- macOS：`PI_HARBOR_COMPUTER_USE_BACKEND=fixture` 强制使用 fixture 桌面；否则运行 macOS 后端。不使用任何 Apple crate——框架以手工声明（`extern "C"`），每个 unsafe 调用都包裹在安全类型中。

## 3. 观察与坐标

模型在一个声明的网格（`spaceId`、`gridWidth`、`gridHeight`、`scale`、`displayCount`）中行动。辅助进程把网格坐标映射为物理点，减去显示原点，并拒绝越出网格的坐标而不是钳制它们。不再匹配当前观察的 snapshot id 会以 `COMPUTER_STALE_OBSERVATION` 失败。

辅助功能树在源头就有界：1200 个节点、深度 12、24 000 个字符、列表容器超过 40 行即折叠、丢弃仅负责布局的节点、安全字段渲染时不带值。元素 id（`eN`）只在产生它的那次观察中有效。

## 4. 策略归属

- **host-core** 决定该工具是否允许运行：模式、风险、权限卡、会话授权。
- **Rust 控制器** 决定单个动作可以触碰什么：敏感应用、安全字段、确认类别（提交、购买、删除、安装、认证、对外发送），以及整页复制注入的启发式判定。放在一处意味着 Electron 表面不会偏离原生表面。

## 5. macOS 授权

| 探测 | 为 false 时的效果 |
|---|---|
| `AXIsProcessTrusted()` | `accessibility` 与 `syntheticInput` 为 false；观察、执行与输入动作返回 `COMPUTER_PERMISSION_DENIED`，并附要打开的面板 |
| `CGPreflightScreenCaptureAccess()` | `capture`/`perWindowCapture` 为 false；观察不带图像，`screenshot` 按动作失败 |
| `IsSecureEventInputEnabled()` | `type`/`keypress` 返回 `COMPUTER_SECURE_INPUT_MODE` |
| 没有窗口服务器会话 | `COMPUTER_SURFACE_UNSUPPORTED` |

TCC 把授权归属于**负责的应用**，而不是裸的辅助二进制：当 PI-Desktop 启动该辅助进程时，授权属于 PI-Desktop（对于未签名的 ad-hoc 辅助进程更是如此）。用真实身份签名的辅助进程可以单独列出。屏幕捕获授权只会被新进程拾取；辅助功能探测则在每次观察时重新运行。

## 6. 能力门控

| 情况 | 结果 |
|---|---|
| 构建中没有辅助进程 | `COMPUTER_DISABLED` |
| 辅助进程报告 `platform: "fixture"`，而构建未选择启用 | `COMPUTER_DISABLED` |
| 设置了 `PI_DESKTOP_COMPUTER_USE_FIXTURE=1` 且存在 fixture 辅助进程 | 运行确定性的 fixture 桌面（仅测试与 E2E） |

任何打包构建都不能把假桌面呈现为用户的桌面。

## 7. 审计

每个到达控制器的批次都会通过 host-core 的 `audit.append` 留下一条记录（kind `agent.computer`）：surface、`perform`、结果、错误码，以及批次中的动作数。坐标、输入文本和元素 id 不进入载荷。写入是尽力而为。

## 8. 错误

`COMPUTER_DISABLED`、`COMPUTER_PERMISSION_DENIED`、`COMPUTER_APP_NOT_GRANTED`、`COMPUTER_SENSITIVE_APP`、`COMPUTER_TARGET_ELEVATED`、`COMPUTER_SURFACE_UNSUPPORTED`、`COMPUTER_STALE_OBSERVATION`、`COMPUTER_COORDINATE_OUT_OF_RANGE`、`COMPUTER_ELEMENT_NOT_FOUND`、`COMPUTER_SECURE_FIELD`、`COMPUTER_SUSPECTED_INJECTION`、`COMPUTER_CONFIRMATION_REQUIRED`、`COMPUTER_HANDOFF`、`COMPUTER_STEP_BUDGET_EXCEEDED`、`COMPUTER_CONTROLLER_UNAVAILABLE`、`COMPUTER_SESSION_LOCKED`、`COMPUTER_SECURE_INPUT_MODE`，以及 main 中参数校验用的 `COMPUTER_ACTION_BLOCKED`。每个错误都带一句人类可读的说明，并在控制器知道时附带一个模型可据以行动的提示。
