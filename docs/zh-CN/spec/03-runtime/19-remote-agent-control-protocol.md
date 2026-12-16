# 19. 远程 Agent 控制协议

- 协议：`PI Remote Agent Control Protocol`（`RACP`）
- 版本：`1.0`
- 状态：目标规格，属于 MVP 之后
- 决策：D373 / ADR 0205，经 D374 与 D375 修订
- 传输绑定：`RACP-WS`（规范性 v1 绑定；首个部署经 SSH 隧道）、`RACP-HTTP`（浏览器 profile，不排期）、`RACP-GRPC`（保留）
- 英文源规格：[英文源规格](/spec/03-runtime/19-remote-agent-control-protocol)

英文页面是规范源。本页保留协议字段、方法名、错误码和代码结构，便于
中文读者检索；实现必须以英文规范中的完整定义为准。

本文档对远程控制契约具有规范性：它只定义一次操作模型，再把它映射到各传输绑定，
不改变既有的 Electron IPC、sidecar JSON-RPC、Rust host-core RPC 或本地 MCP 协议。
关键词 **MUST**、**MUST NOT**、**REQUIRED**、**SHOULD**、**SHOULD NOT**、**MAY**
按对未来实现的要求解释。

## 1. 边界

RACP 控制正在运行的 Agent Host。它不是：

- Electron IPC 的公开版本；
- `host.proxy` 的公开版本；
- host-core 网络协议；
- provider 或模型 API 代理；
- 任意命令/shell API；
- 本地 MCP 控制面；
- 已撤回的子代理 A2A/Peer 协议。

Agent Host 仍负责认证上下文、授权、工作区选择、工具策略、权限决定、持久化和
provider 凭据。RACP 服务端 MUST 让请求经由这些既有权威处理，而不是在 Gateway
或客户端中重新实现它们。

RACP v1 是桌面本地能力的严格子集。§6.2 的远端 Host profile 是 v1.1 新增内容，
让桌面本身成为另一台机器上 `pi-host` 的 Remote Client（D375）；仍然推迟的操作
列在 §6.3，使任何绑定都不会以别的名义发明它们。

## 1.1 账号中继会话读取器

自托管账号中继使用端到端 Noise IK 通道，配合经 ledger 验证的设备 key 和目标 Desktop
上的单向授权（[ADR 0354](../../../adr/0354-account-relay-control-consent.md)）。Android
只发起出站路由。关闭共享或撤销访问会关闭该路由及其订阅。SSH profile 不变。

在 Android 上，登录显示固定的中继、字段级校验和本地化的账号或网络错误。控制码仅供
展示。关闭控制时，Sessions 标签页只链接到 Settings，不会顺带启用共享。其余情况下
先显示请求，再显示最近会话和计算机。区分离线、失败和空列表。打开一台计算机时按状态
分组显示会话，并显示模式和权限级别。读取器把消息、思考和工具分开。只显示已知的
翻译后错误，或引导用户前往该计算机，绝不显示原始远程诊断信息。只有协商成功的
controller 才能看到多行输入框（composer）。从 Settings 或账号入口登出时需要确认，
可用时在确认中指明账号。取消确认则保持连接不变。只有在本地登出成功后，才确认返回
登录页。

在 Desktop 上，`signedOut` 总是映射为 `AccountState.email = null`，即使本地账号文档
仍记得某个 email。登出响应、状态更新以及重启后的首次读取都必须让 Settings 回到
登录页，且不清除已保存的设备身份。

在作为 controller 的 Desktop 上，**Settings > Remote Hosts > Sessions** 会在普通配对
Host 之外，为一个已连接的账号 Host 打开会话列表。该目录 MUST 从经 ledger 验证的
账号 ledger 中其它具有非空 Host ID 的设备派生 `relay-<deviceId>` 条目，绝不能只凭
在线信息（presence）派生。它 MUST NOT 把这些 key 持久化到已配对 Host 注册表，也
MUST NOT 接受针对这些 key 的已配对 Host 添加/移除操作。受信任的 controller 只有在
中继可达、两端都已启用共享且目标在线时才能拨号。在每次连接（包括重连）时，controller
MUST 先把初始化返回的 `server.hostId` 与 ledger 比对，然后才能请求、发布或路由任何会话。

账号 profile MUST NOT 暴露下面允许清单之外的任何项目、工作区访问、provider 传输、
终端或控制能力，也 MUST NOT 把会话、历史或事件转发给其他客户端。共享、信任或单向
授权的丢失 MUST 终止活动访问。登出、切换账号或关闭时，controller MUST 摘除旧路由、
丢弃缓存的会话摘要并关闭订阅。迟到的传输或回复 MUST NOT 恢复访问，即使设备 ID 被
重用。重连需要当前授权；已撤销的授权不可复用。

`account-device` 起始角色是 `viewer`。除初始化和 `connection/ping` 外，它可以调用
`session/list`、`session/attach`、`scope: "session"` 的 `events/subscribe`、`events/ack`
和 `events/unsubscribe`。只列出可见的、本地已存在的会话，排除 `native-pi:` 和
`remote:` 的 ID。在 attach、subscribe 以及每次 mutation 时都重新检查可见性和本地性。
通用角色表不会扩大这一允许清单。

依据 [ADR 0356](../../../adr/0356-relay-turn-controls-and-local-queue-review.md)，在初始化
时独立协商可选的 `relayText` 和 `relayStop`。每项都需要显式的客户端声明，以及经
Host 回调确认该操作对已验证 scope、当前授权、共享状态和 ready 策略被授权。使用时
重新检查授权。启用该能力的连接拥有 `controller` 和 `viewer` 角色，但不因此获得上限
豁免。能力缺失或为 false 即禁用该操作；任一端未 opt-in 时，旧版客户端保持只读。
仅有角色或通用队列能力都不足以启用它。

[ADR 0357](../../../adr/0357-account-relay-decisions.md) 增加了两个独立的决定能力。一个
`RacpClient` 必须同时 opt-in `relayControl: true` 与 `relayDecisions: true` 才能具备决定
访问。只有协商成功的 controller 且通过单独的肯定性 Host 检查（`localApprovalOnly: false`），
才能获得 `approver` 以及所请求的 `relayApprovals` 和/或 `relayInputs`。
[ADR remote-session-approvals](../../../adr/remote-session-approvals.md) 将 `localApprovalOnly`
默认设为 `false`；显式配置为仅本地审批的策略仍会拒绝 `approver`。仅有 `approver`，或仅拥有
通用的 `approvals`、`inputRequests` 或 `serverRequests` 能力，都不授权这些操作。

依据 [ADR remote-session-model-selection](../../../adr/remote-session-model-selection.md)，controller 可读取仅用于展示的模型目录并修改空闲会话的模型。双方都需 opt-in 可选的 `relayModels` 能力（客户端随 relay control 声明；Host 仅在实现模型目录与配置端口时公布）。模型元数据绝不包含凭据、端点、请求头或 secret 标记；修改模型绝不携带 mode 或权限变更。

依据 [ADR remote-session-permission-selection](../../../adr/remote-session-permission-selection.md)，controller 可在不超过 Host 上限的前提下修改会话权限模式。双方都需 opt-in 可选的 `relayPermissionMode` 能力（客户端随 relay control 声明；Host 仅在实现该窄端口时公布）。Host 对高于 `policy.remoteMaxPermissionMode` 的模式返回 `FORBIDDEN`。工具审批响应绝不携带 `permissionMode`；plan/goal 审批仅可携带待处理 `allowedPermissionModes` 中且不超过上限的模式。

| Operation | Account-relay requirements |
|---|---|
| `turn/start` | 仅需 `relayText`、`sessionId`、非空的 `idempotencyKey` 和非空的 `input.text`，可选 `input.messageId`。不允许 `sessionMessageId` 或附件。默认 `reject_if_busy`；`admission: "queue"` 还需 `turnQueue`。 |
| `turn/stop` | 需要 `relayStop` 和与当前活动回合精确匹配的 `{ sessionId, turnId }`。绝不把过期的 stop 重定向到其后继回合。 |
| `queue/resume` | 需要 `relayText` 和 `queueResume`，携带 `{ sessionId }`。只释放重启挂起（§5.2）。 |
| `approval/respond` | 需要 `approver`、`relayApprovals` 与 `{ sessionId, turnId, approvalId, decision, context: { requestId } }`；仅 plan/goal 的 `approve` 可额外携带从待处理 `allowedPermissionModes` 中选择且在上限内的 `permissionMode`。 |
| `input/respond` | 需要 `approver`、`relayInputs`，且恰好为 `{ sessionId, turnId, inputId, answers, context: { requestId } }`。 |
| `model/list` | 需要 `relayModels` 与 `{}`。只返回有界、仅展示用的 provider/model 元数据：provider id 与名称、model id 与别名、推理标记、默认思考等级、启用思考阶梯与有效 `contextWindow`。绝不返回凭据、端点、请求头或 secret 标记。 |
| `session/configureModel` | 需要 `relayModels`、可见本地会话与空闲会话；恰好为 `{ sessionId, providerId, modelId, thinkingLevel? }`。按 Host 目录校验模型与思考等级；拒绝额外字段如 `mode` 或 `permissionMode`。 |
| `session/configurePermission` | 需要 `relayPermissionMode` 与可见本地会话；恰好为 `{ sessionId, permissionMode }`，且不超过 `policy.remoteMaxPermissionMode`。运行中允许切换，但当前回合保持准入时固定的上限，新模式只影响后续准入。拒绝额外字段如 `mode`、`providerId` 或 `modelId`；Host 再次校验上限，超限返回 `FORBIDDEN`。 |
依据 [ADR relay-session-management](../../../adr/relay-session-management.md)，controller 可列出项目与项目工作区、创建项目工作区或项目下会话，并归档本地会话。双方都需 opt-in 可选的 `relayManage` 能力（客户端随 relay control 声明；Host 仅在操作同时提供会话归档与项目工作区时公布）。账号设备需要当前可信控制同意，且 Host 在每次管理 mutation 时重新检查。

| Operation | Account-relay requirements |
|---|---|
| `project/list` | 需要 `relayManage` 与 `{}`。只返回仅展示用的本地 `ProjectSummary`；账号中继不开放项目注册与浏览。 |
| `projectWorkspace/list` | 需要 `relayManage`，且恰好为 `{ projectId }`。返回安全的工作区视图（`id`、`name`、`relativePath`、`branch`、`status`、可选 `setupStatus`、时间戳）；绝不包含项目绝对路径。 |
| `projectWorkspace/probe` | 需要 `relayManage`，且恰好为 `{ projectId }`。返回 `{ available: true, remotes, defaultRemote }` 或 `{ available: false, errorCode }`；绝不返回 Host 原始消息或路径。 |
| `projectWorkspace/branches` | 需要 `relayManage` 与 `{ projectId, remote?, refresh? }`。只返回 remote、remotes、branches、默认/上次分支、抓取元数据与可选 `warning.errorCode`。 |
| `projectWorkspace/create` | 需要 `relayManage` 与 `{ projectId, name, sourceBranch, remote?, createBranch?, newBranch? }`。Host 解析项目路径、确认其为本地项目并运行 git；`createBranch: true` 需要 `newBranch`；回复为安全的工作区视图。 |
| `session/create` | 需要 `relayManage`，且恰好为 `{ projectId, workspaceId?, mode?, permissionMode? }`。拒绝 `title`、`providerId`、`modelId`、`thinkingLevel`、`isolated` 等额外字段。Host 校验项目是本地项目；给出工作区时校验其属于该项目且处于 active（否则 `CONFLICT` `WORKSPACE_NOT_READY`）。`permissionMode` 默认 `ask`，并按 `policy.remoteMaxPermissionMode` 校验（超限 `FORBIDDEN`）。允许发布 `session.created`。 |
| `session/archive` | 需要 `relayManage`，且会话可见、为本地会话且尚未归档。拒绝 `native-pi:`/`remote:` id（`FORBIDDEN`）以及存在活动/排队回合的忙碌会话（`CONFLICT`）；这些情况都不会自动重试。重复归档幂等；成功发布 `session.archived`。 |

依据 [ADR relay-team-mode](../../../adr/relay-team-mode.md)，controller 可读取会话的 Team
名单并切换 Team 模式。Host 仅在同时实现这两个操作时公布可选能力 `relayTeam`；账号设备只有在
同时协商 `relayManage`（客户端 opt-in 与当前可信控制同意）时才会获得 `relayTeam`。Team 操作
绝不通过中继编辑名单，也绝不修改权限模式、模型选择或远程上限。

| Operation | Account-relay requirements |
|---|---|
| `session/team` | 需要 `relayTeam`，且恰好为 `{ sessionId }`。要求会话可见、为本地会话且尚未归档（否则 `FORBIDDEN`）。返回 `{ team }`，仅含 `sessionId`、`enabled`、可选 `reviewGate`/`qaGate`、有界 `members`（`agent`、可选 `enabled`、模型 pin、工具、思考等级）与 `revision`；绝不返回定义、提示词、路径或 Host 原始字段。 |
| `session/configureTeam` | 需要 `relayTeam`，且恰好为 `{ sessionId, expectedRevision, enabled }`。要求会话可见、为本地会话且尚未归档。只在乐观并发控制下切换模式；过期 revision 返回 `CONFLICT` 并携带 `details.code: "TEAM_REVISION_STALE"`。对尚未配置过的会话首次开启时，Host 可写入已启用的用户/内置子 Agent 定义；关闭时保留名单。Desktop Host 会在下一次 `Task` 前把已保存变化推送到运行中的 runtime；权限模式与模型保持不变。 |

使用来自会话快照或会话事件的待处理条目，绝不使用服务端发起的请求。要求 ID 非空，
且存在未过期、与会话、回合和条目 ID 匹配的待处理条目。在解决时重新检查同意状态和该
条目。拒绝过期、重复和竞争性响应，且不得有第二次分发。`context.requestId` 标识本次
提交，而不是该条目。

对于工具，只接受待处理请求提供的决定：`allow-once`、`deny`，或 Host 策略允许远程会话
授权且 `allowedDecisions` 中列出时的 `allow-session`（否则不提供并拒绝）。拒绝工具响应中所有
调用方提供的 `permissionMode` 字段。对于 Plan 和 Goal，接受不带模式的 `reject`，或仅当显式
`permissionMode` 存在于待处理请求的 `allowedPermissionModes` 且位于
`policy.remoteMaxPermissionMode` 之内时接受 `approve`（超过上限返回 `FORBIDDEN`，缺失或
未提供返回 `INVALID_ARGUMENT`）。绝不推断权限模式。对于提问，按顺序逐个问题校验单个答案：
`null` 表示跳过，或符合选项和选择上限的非空列表。

以 `FORBIDDEN` 拒绝 Host 范围订阅以及该协商允许列表之外的其它所有写入，包括配置、
steering、中断、队列编辑、项目注册/浏览和未协商的决定方法。客户端 MUST NOT 自动重试或重放
mutation，即使带幂等 key 也不行。新的用户操作前先刷新状态。

链路中断只会推迟投递，并不等于撤回。在原 ledger 与目标设备范围内，经过认证的 `bye`
只取消发送者尚未被认领的工作。禁用 Host 共享会取消该范围内已知 controller 的此类
工作。两者都不会停止正在运行的回合。同一 ledger 上的已验证移除还会按 `sessionId` 和
`turnId` 中止该设备确切的运行中回合。未绑定的旧版中继条目或来自其他范围的条目，不能
仅凭账号 ID 与 controller ID 匹配就被投递或撤回。参见[撤回规则](../05-security/02-remote-control-security.md)。

## 2. 术语

| Term | Meaning |
|---|---|
| Host | 拥有会话并执行回合的逻辑 Agent Host |
| Client | 控制 Host 的 UI、CLI、原生应用或服务 |
| Gateway | Client 与 Host 之间可选的认证路由层 |
| Session | 持久化的会话及工作区/项目绑定 |
| Turn | 一次已准入 prompt 及其完整模型/工具生命周期；等于本地 `agent/prompt` 返回的 `turnId`，不是一个本地 `turn_start`/`turn_end` 模型轮次 |
| Item | 回合内的持久单位：消息、工具调用或压缩检查点 |
| Event | 会话或 Host 的有序状态/进度通知 |
| Durable event | 获得序号并保留用于回放的事件 |
| Ephemeral event | 实时投递、不编号、不回放的进度事件 |
| Epoch | Host 为会话的一段连续序列流生成的标识 |
| Cursor | 会话持久事件流中的 `{ epoch, sequence }` 位置 |
| Principal | 认证后的用户、设备、服务或 Gateway 身份 |
| Binding | RACP 操作的传输编码 |
| Host link | Gateway 到 Host 的出站连接，用于中继逻辑客户端连接 |

## 3. 版本与初始化

每个远程连接 MUST 以 `connection/initialize` 开始。在初始化响应和客户端发送的
`notifications/initialized` 通知之前，其他任何请求、通知或服务端请求都无效。

客户端发送：

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "method": "connection/initialize",
  "params": {
    "protocolVersion": "1.0",
    "client": {
      "name": "pi-desktop-web",
      "version": "0.1.0"
    },
    "bindings": ["RACP-WS", "RACP-HTTP"],
    "capabilities": {
      "eventReplay": true,
      "approvals": true,
      "inputRequests": true,
      "attachments": true,
      "turnQueue": true,
      "queueResume": true,
      "hostEvents": true,
      "history": true,
      "toolRelay": true,
      "terminal": true
    },
    "maxReceiveBytes": 1048576
  }
}
```

Host 返回：

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "result": {
    "protocolVersion": "1.0",
    "server": {
      "name": "pi-desktop-agent-host",
      "version": "0.1.0"
    },
    "connectionId": "conn_01J...",
    "principal": {
      "subject": "user_123",
      "roles": ["viewer", "controller"]
    },
    "capabilities": {
      "eventReplay": true,
      "eventKindFilter": true,
      "snapshot": true,
      "approvals": true,
      "inputRequests": true,
      "attachments": true,
      "serverRequests": true,
      "turnQueue": true,
      "queueResume": true,
      "hostEvents": true,
      "history": true,
      "remoteHostProfile": true,
      "toolRelay": true,
      "terminal": true,
      "notifications": false,
      "bindings": ["RACP-WS"]
    },
    "limits": {
      "maxFrameBytes": 1048576,
      "maxPromptBytes": 262144,
      "maxAttachmentBytes": 52428800,
      "maxSubscriptionsPerConnection": 8,
      "maxQueuedTurnsPerSession": 8,
      "replayWindowEvents": 10000
    },
    "policy": {
      "remoteMaxPermissionMode": "ask",
      "applyCeilingToPairedDevices": false,
      "approvalLifetimeMs": 1800000
    }
  }
}
```

Host MUST 以 `PROTOCOL_MISMATCH` 拒绝不支持的主版本。当客户端能忽略未知字段，且
Host 不要求客户端未公布的能力时，次版本的新增内容兼容。

`policy` 只提供信息：它告知客户端其发起回合适用的权限上限（§7.3），以及审批在多长
时间内仍可回答（§12）。客户端无法通过 RACP 修改这两个值。

## 4. 消息信封

### 4.1 JSON-RPC profiles

`RACP-WS` 使用 JSON-RPC 2.0 消息。每个 WebSocket 文本帧包含一条完整 UTF-8
JSON-RPC 消息。客户端连接上的二进制帧会被拒绝。不支持 JSON-RPC 批量请求。

`RACP-HTTP` 把每个操作映射为一个 HTTP 请求，使用等价的 JSON 操作体，不要求 JSON-RPC
信封；响应就是 JSON 领域对象。请求上下文放在操作体中，并在可用时对应
`X-Request-Id`、`Idempotency-Key` 和 `If-Match-Revision` 请求头。事件流使用
`text/event-stream`；每个 SSE `data` 字段是一个 `EventEnvelope` JSON 对象，而不是
JSON-RPC 通知。

改变状态的请求 MUST 携带应用级的 `idempotencyKey`，并在一次重试的生命周期内保持
稳定。JSON-RPC `id` 标识传输请求，它不是幂等 key。

### 4.2 公共请求字段

```ts
type RequestContext = {
  requestId: string
  idempotencyKey?: string
  expectedRevision?: number
  traceparent?: string
}
```

绑定把 `RequestContext` 映射到 JSON-RPC 的 `params.context` 对象、HTTP 请求头或传输
元数据。Gateway MUST 保留上下文值，并且在重试请求时 MUST NOT 替换幂等 key。

### 4.3 服务端通知与请求

WebSocket 绑定 MAY 发送服务端通知和服务端发起的请求。服务端请求有自己的 JSON-RPC id，
并且 MUST 在同一逻辑客户端连接上收到响应（§11.4 说明 Gateway 如何中继该连接）。

HTTP/SSE 绑定无法要求客户端回答服务端发起的 JSON-RPC 请求。它把审批和输入请求表示
为事件，并要求客户端调用对应的 `approval/respond` 或 `input/respond` HTTP 端点。

## 5. 规范资源

下列形状定义语义模型。它们以 `packages/shared` 中的 typebox schema 编写（冻结决策 28）；
JSON Schema fixture 以及未来的 Protobuf 文件都从该来源生成（§14）。每个绑定 MUST
保持字段含义和状态转移。

### 5.1 Session

```ts
type Session = {
  id: string
  title: string
  projectId?: string
  workspaceLabel?: string
  /** 绑定到项目工作区时的绑定 id。 */
  workspaceId?: string
  /** 所绑定工作区的展示名称。 */
  workspaceName?: string
  /** Host 权威归档标记；归档会话不出现在 session/list 中。 */
  archived?: boolean
  mode: "agent" | "plan" | "goal"
  status: "idle" | "running" | "waiting_permission" | "aborted" | "error"
  planningState: "inactive" | "planning" | "awaiting_approval"
  permissionMode: "ask" | "accept-edits" | "auto"
  activeTurnId?: string
  queuedTurnIds: string[]
  /** Host 会话模型选择；旧 Host 省略。 */
  providerId?: string
  modelId?: string
  thinkingLevel?: string
  revision: number
  createdAt: string
  updatedAt: string
}
```

`status` 和 `planningState` 镜像本地会话状态机（`10-session-state-machine.md` §0–§1）：
`planningState` 是 Plan/Goal 投影，`awaiting_approval` 表示存在待处理的契约审批，即使
没有回合在运行。除非主体拥有显式的路径披露 scope，绝对工作区路径 MUST NOT 被包含。
`workspaceLabel` 仅用于展示；`workspaceId`/`workspaceName` 在不暴露路径的情况下标识并展示
项目工作区绑定。`archived: true` 表示会话已在 Host 上归档（Host 持久化 schema v35 引入），
`session/list` 与账号可见性校验都会将其排除。

### 5.2 Turn

```ts
type Turn = {
  id: string
  sessionId: string
  status:
    | "queued"
    | "running"
    | "waiting_approval"
    | "waiting_input"
    | "completed"
    | "interrupted"
    | "failed"
    | "canceled"
  admission: "reject_if_busy" | "queue"
  queuePosition?: number
  effectivePermissionMode: "ask" | "accept-edits" | "auto"
  idempotencyKey?: string
  startedAt?: string
  endedAt?: string
  error?: RemoteError
}
```

每个会话至多一个回合处于 `running`、`waiting_approval` 或 `waiting_input`。至多
`maxQueuedTurnsPerSession` 个回合处于 `queued`；Host 按点击顺序排空被提升的条目，再按
位置顺序排空剩余队列。只有符合条件的提升输入才能并入活动回合（§7.4）。排队回合及其
幂等 key 由 Rust host-core 持久化（D375）。重启时 Host 按序恢复每个非空队列并保持
其挂起（hold）。可选的快照字段 `queueHeld` 以及持久会话事件 `queue.held` 和
`queue.resumed`（载荷 `{ queueHeld, queued }`）暴露该状态。恢复授权时只对未挂起的
队列重试延迟投递。account-device 的 attach、prioritize 和 reorder 绝不释放挂起。
直接连接和 SSH 的 controller、owner 仍在 controller/owner attach 或成功移动队列时
保留隐式释放。

当 Host 公布 `queueResume: true` 时，controller 或 owner 可以调用
`queue/resume { sessionId }`（v1 mutation）。它返回 `{ released: boolean, queued: number }`，
其中 `queued` 是异步投递前的队列深度。在没有挂起时重复调用返回 `released: false`。
释放不会绕过授权。若能力缺失或为 false，客户端 MUST NOT 提供恢复操作。挂起独立于
投递认领（delivery claim）。已恢复的队列仍可能被未解决的队首条目阻塞，仍可检查，
并且仍计入队列深度和上限。客户端不会收到 claim token、relay binding 或私有队列
主体，包括在快照、事件和错误中。

在排队启动被确认之前收到的运行时事件属于正在启动的那个已认领回合。它们不得改变
下一个等待条目的状态，也不得阻止该条目被取消。`canceled` 是从未开始的排队回合的
终止状态；`interrupted` 是已被停止或中止的已开始回合的终止状态。终止回合不可变。

`effectivePermissionMode` 是 Host 在 §7.3 的远程权限上限之后实际应用到该回合的模式。
它绝不改变持久的 `Session.permissionMode`。

### 5.3 事件信封

```ts
type EventEnvelope = {
  eventId: string
  scope: "session" | "host"
  sessionId?: string
  turnId?: string
  epoch: string
  sequence?: number
  afterSequence?: number
  revision: number
  kind: EventKind
  occurredAt: string
  parentToolCallId?: string
  agentName?: string
  payload: unknown
}

type EventKind =
  | "session.created"
  | "session.changed"
  | "session.archived"
  | "host.changed"
  | "queue.held"
  | "queue.resumed"
  | "turn.queued"
  | "turn.started"
  | "turn.completed"
  | "turn.interrupted"
  | "turn.failed"
  | "turn.canceled"
  | "turn.activity"
  | "item.started"
  | "item.delta"
  | "item.completed"
  | "tool.progress"
  | "terminal.changed"
  | "terminal.output"
  | "approval.requested"
  | "approval.resolved"
  | "input.requested"
  | "input.resolved"
  | "resync.required"
```

持久事件携带 `sequence`。瞬态事件（`turn.activity`、`item.delta`、`tool.progress`、
`terminal.output`）改为携带 `afterSequence`：即它们跟随的最后一条持久事件的序号。
瞬态事件从不保留、从不回放，也不计入回放窗口；快照的 `activeItems` 携带它们累积的
内容（§5.4）。客户端只对 `sequence` 做间隙检测。

`sequence` 由 Host 分配，新 epoch 从 `1` 开始，在该 epoch 内严格递增，绝不从
`occurredAt` 推导。每当 Host 无法证明连续性（例如 Host 进程重启）就开始新的 `epoch`；
因此 `(epoch, sequence)` 对同一会话绝不重用。Gateway MUST 原样转发两者。

在子代理内部发出的每个事件都设置 `parentToolCallId` 和 `agentName`，与本地
`AgentEventEnvelope`（ADR 0062）完全一致，使远程 transcript 能以与桌面相同的方式嵌套
delegate 行。

回合范围的 kind 在 `payload.event` 中原样携带共享的归一化 `AgentEvent`，条目类 kind
另带 `payload.itemType`，使远程客户端可以复用桌面 transcript reducer 而不必实现第二套。
映射固定如下：

| Local `AgentEvent.type` | RACP `kind` | Durable | Notes |
|---|---|---|---|
| `agent_start` | `turn.started` | yes | 排队准入时先有 `turn.queued` |
| `agent_end` | `turn.completed` 或 `turn.interrupted` | yes | Host 记录该回合为已中止或已停止时为 `interrupted` |
| `error`（终止性） | `turn.failed` | yes | 携带归一化 `AppError` |
| `turn_start`、`turn_end`、`status` | `turn.activity` | no | 模型轮次与活动阶段，如 `waiting-model`、`compacting`、`waiting-subagents` |
| `message_start` | `item.started` | yes | `itemType: "message"` |
| `message_update` | `item.delta` | no | `stream: "delta"` 加 `deltaText`/`deltaThinking`；内容在 `item.completed` 中完整（D412） |
| `message_end` | `item.completed` | yes | 完整 `UiMessage` |
| `tool_start` | `item.started` | yes | `itemType: "tool"` |
| `tool_update` | `tool.progress` | no | 部分结果在 `item.completed` 中完整 |
| `tool_draft` | `item.delta` | no | `itemType: "tool"`；仅用于展示的参数预览，最终参数由 `tool_start` 给出 |
| `tool_end` | `item.completed` | yes | 完整结果，含 `isError` 与 usage |
| `compaction_start`、`compaction_end` | `item.started`、`item.completed` | yes | `itemType: "compaction"`；压缩会在本地新增一行 transcript（D203） |
| `planning_state`、host `plans.changed` | `session.changed` | yes | 规划投影与契约审批状态 |
| `tool_permission_request` | `approval.requested` | yes | `kind: "tool"` |
| 带 `pending` 提案的 host `plans.changed` | `approval.requested` | yes | `kind: "plan"` 或 `"goal"`；解决时发出 `approval.resolved` 加 `session.changed` |
| `asktool_request` | `input.requested` | yes | 与本地 asktool 卡片相同的问题 |

因此 `turn.completed` 对应本地 `agent_end`，绝不映射到只关闭一个模型轮次的本地
`turn_end`（`01-ipc-protocol.md` §6）。

`terminal.changed`（持久）记录终端的打开、关闭或退出。`terminal.output`（瞬态）携带
pty 字节；它只能从终端的有界回放环恢复（§6.2），绝不来自事件日志。

若事件载荷会超过 `maxFrameBytes`，则发出带 `payload.truncated: true` 和有界预览的
事件；完整条目可按 `itemId` 通过 `session/history` 取回。绝不为了满足帧上限而丢弃事件。

### 5.4 快照

```ts
type ItemSummary = {
  id: string
  turnId: string
  itemType: "message" | "tool" | "compaction"
  status: "streaming" | "completed"
  sequence?: number
  createdAt: string
  parentToolCallId?: string
  agentName?: string
  content: unknown
}

type SessionSnapshot = {
  session: Session
  activeTurn?: Turn
  queuedTurns: Turn[]
  queueHeld?: boolean
  items: ItemSummary[]
  activeItems: ItemSummary[]
  pendingApprovals: ApprovalRequest[]
  pendingInputs: InputRequest[]
  hasMoreHistory: boolean
  cursor: { epoch: string; sequence: number }
  revision: number
  generatedAt: string
}
```

`items` 是最新的已完成条目有界页；更早的页来自 `session/history`。`activeItems` 是
进行中的消息和工具条目及其目前累积的内容，这也是瞬态 delta 无需回放的原因；Host 用
与本地 inflight 检查点（D299）相同的 in-flight 状态构建它们。`pendingApprovals` 和
`pendingInputs` 让晚接入的客户端能渲染其订阅之前提出的未决请求。快照只有与它的
`cursor` 和 `revision` 一起时才有效。

### 5.5 审批与输入请求

审批决定是本地词汇的超集，绝不简化本地词汇。工具审批提供本地 `ToolPermissionResolution`
的决定；Plan 或 Goal 审批提供本地 `plans.resolve` 动作，以及桌面所要求的显式权限模式
选择（`10-session-state-machine.md` §3.13）。

```ts
type ToolApprovalDecision = "allow-once" | "allow-session" | "deny"
type ContractApprovalDecision = "approve" | "reject"

type ApprovalRequest = {
  id: string
  sessionId: string
  turnId: string
  kind: "tool" | "plan" | "goal"
  summary: string
  expiresAt: string
  revision: number
  toolName?: string
  risk?: "low" | "medium" | "high"
  agentName?: string
  parentToolCallId?: string
  title?: string
  question?: string
  artifact?: { relativePath: string; sha256: string; sizeBytes: number }
  allowedDecisions: ToolApprovalDecision[] | ContractApprovalDecision[]
  allowedPermissionModes?: Array<"ask" | "accept-edits" | "auto">
}

type ApprovalResponse = {
  approvalId: string
  decision: ToolApprovalDecision | ContractApprovalDecision
  permissionMode?: "ask" | "accept-edits" | "auto"
  context: RequestContext
}

type InputRequest = {
  id: string
  sessionId: string
  turnId: string
  expiresAt: string
  agentName?: string
  parentToolCallId?: string
  questions: Array<{
    id: string
    question: string
    options: string[]
    multiSelect: boolean
  }>
}

type InputResponse = {
  inputId: string
  answers: Array<string[] | null>
  context: RequestContext
}
```

规则：

1. `allow-session` 在会话剩余时间内按名称授予该工具（冻结决策 18）。只有当 Host
   策略允许来自远程主体的会话级授权时，Host 才会向远程审批者提供该决定；否则
   `allowedDecisions` 会省略它。
2. Plan 或 Goal 审批是会话级转换，不是回合内等待。`turnId` 标识提交它的回合，该请求
   的生命周期超出该回合；待处理期间 `Session.planningState` 为 `awaiting_approval`，
   Host 重启会中断它且不回放。`approve` 需要来自 `allowedPermissionModes` 的
   `permissionMode`；桌面默认值为 `ask`。
3. `InputResponse` 中答案为 `null` 表示该问题被跳过；当用户拒绝该提示时整个数组可以是
   `null` 条目，这就是本地 `AskToolResolution` 契约。
4. 审批摘要 MUST 可以安全展示。绝不包含原始 provider 凭据、secret 值或无界工具结果。
5. 过期把旧版本地 Host 的 `PERMISSION_TIMEOUT` 和 `PLAN_APPROVAL_TIMEOUT` 映射为
   `APPROVAL_EXPIRED`；过期后工具绝不执行。当前本地权限提示不会过期。

### 5.6 附件

```ts
type Attachment = {
  id: string
  sessionId: string
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  status: "pending" | "ready" | "expired" | "rejected"
  expiresAt: string
}
```

远程回合引用附件 id。它们 MUST NOT 发送本地绝对路径，也 MUST NOT 让远程客户端的路径
对 Host 工具可见。

### 5.7 Host 与项目摘要

```ts
type HostSummary = {
  id: string
  label: string
  status: "online" | "offline"
  lastSeenAt: string
  protocolVersion: string
}

type ProjectSummary = {
  id: string
  label: string
  archived: boolean
}

type ProjectWorkspace = {
  id: string
  name: string
  relativePath: string
  branch: string
  status: "creating" | "active" | "missing"
  setupStatus?: "none" | "running" | "ok" | "failed"
  createdAt: string
  updatedAt: string
}

type ProjectWorkspaceBranches = {
  remote: string
  remotes: string[]
  branches: string[]
  defaultBranch: string | null
  lastUsedBranch: string | null
  fetched: boolean
  lastFetchedAt: number | null
  warning: { errorCode: string; message?: string } | null
}
```

`HostSummary` 只存在于 Gateway 之后，因为只有那里一个主体才会有多个 Host。除非主体
拥有路径披露 scope，`ProjectSummary` 与 `ProjectWorkspace` 绝不包含绝对路径；账号中继
回复会剥离 Host 路径与 Host 原始消息。

## 6. 操作目录

### 6.1 v1 操作

所有操作名都是小写的单数资源路径。每个绑定都映射到同一份目录。

| Operation | Role | Behavior |
|---|---|---|
| `connection/initialize` | authenticated | 协商协议、能力、限制和策略 |
| `connection/ping` | authenticated | 返回连接健康状态和服务器时间 |
| `host/list` | authenticated | 列出主体可见的 Host；仅 Gateway 部署 |
| `project/list` | viewer | 列出主体可在其下创建会话的项目 |
| `session/list` | viewer | 列出主体可见的会话 |
| `session/get` | viewer | 返回元数据和当前状态 |
| `session/create` | controller | 在已授权的项目 id 下创建会话 |
| `session/attach` | viewer | 建立会话角色并返回快照 |
| `session/history` | viewer | 从某个 item id 向前分页更早的已完成条目 |
| `events/subscribe` | viewer | 从游标订阅会话流或 Host 流 |
| `events/unsubscribe` | viewer | 移除订阅 |
| `events/ack` | viewer | 确认已应用的最高持久序号 |
| `turn/start` | controller | 立即准入回合或进入 Host 队列；返回 `turnId` |
| `turn/get` | viewer | 返回当前回合状态 |
| `turn/stop` | controller | 在当前助手/工具边界后结束回合；幂等 |
| `turn/interrupt` | controller | 立即中止回合；对排队回合等同取消；幂等 |
| `turn/cancel` | controller | 移除尚未开始的排队回合；幂等 |
| `turn/prioritize` | controller | 把排队回合移到其会话队列的头部；幂等 |
| `queue/resume` | controller | 在公布 `queueResume` 时释放被挂起的会话队列（§5.2） |
| `approval/respond` | approver | 解决一个活动审批请求 |
| `input/respond` | controller | 解决一个活动输入请求 |
| `attachment/create` | controller | 预留一个有界附件槽位 |
| `attachment/complete` | controller | 校验已上传附件的 hash 和大小 |
| `tools/advertise` | owner | 为会话公布在客户端执行的工具；替换该连接此前的集合；断开即清除 |
| `session/revoke` | owner | 撤销客户端或会话成员资格 |
| `session/archive` | controller | 归档空闲本地会话（账号中继需要 `relayManage`；远端 Host profile） |

服务端 MUST 以 `METHOD_NOT_FOUND` 拒绝未知操作。客户端 MUST 使用能力发现，而不是
假定可选操作存在。

### 6.2 远端 Host profile（v1.1，rollout R2 必需）

当桌面作为另一台机器上 `pi-host` 的 Remote Client 时，renderer 期望拥有它在本地的
那些会话控制。这些操作从 v1.1 起属于契约，并通过 `remoteHostProfile` 能力公布。每个
操作都保留其本地规则：配置和 fork 仅限空闲，删除仅限 owner，每次工作区读取都按
会话的持久根解析，并遵守 Host 的忽略规则和 `PATH_OUTSIDE_WORKSPACE` 边界。终端运行在
Host 机器上，以会话根为工作目录，并通过 `terminal.output` 流式输出。

| Operation | Role | Behavior |
|---|---|---|
| `session/configure` | controller | 空闲时修改模式、provider/模型、思考等级或权限模式；规则同 `pi-desktop/session/configure` |
| `model/list` | controller | 返回仅展示用的已配置模型目录供 controller 选择；由 `relayModels` 公布；不含凭据、端点或请求头 |
| `session/configureModel` | controller | 只修改空闲会话的 provider、model 和/或 thinking level，按 Host 目录校验；由 `relayModels` 公布；绝不修改模式或权限模式 |
| `session/configurePermission` | controller | 只修改 Host 上限内的权限模式（运行中允许为后续准入切换，当前回合固定上限不变）；由 `relayPermissionMode` 公布；绝不修改模式、模型或思考等级 |
| `session/team` | controller | 读取可见本地会话的 Host 权威 Team 名单与模式；由 `relayTeam`（账号中继上是 `relayManage` 子集）公布；只返回安全名单字段 |
| `session/configureTeam` | controller | 在 `expectedRevision` 下只切换 Team 模式；由 `relayTeam` 公布；过期 revision 返回 `CONFLICT`；绝不编辑名单、权限模式或模型 |
| `projectWorkspace/list` | controller | 列出项目的项目工作区；账号中继需要 `relayManage`；只返回安全字段 |
| `projectWorkspace/probe` | controller | 探测本地项目能否承载项目工作区；账号中继需要 `relayManage`；拒绝时只返回错误码 |
| `projectWorkspace/branches` | controller | 返回本地项目的 remote 与源分支，可选抓取；账号中继需要 `relayManage` |
| `projectWorkspace/create` | controller | 在 Host 上创建命名 git worktree；账号中继需要 `relayManage`；客户端只发送 id/名称 |
| `session/fork` | controller | 将空闲会话（可选经由消息 id）fork 为新的空闲会话 |
| `session/rename` | controller | 重命名会话 |
| `session/deriveTitle` | controller | 对仍未命名的会话应用 Host 确定性的首条提示标题；返回 `{ updated }`，绝不覆盖重命名 |
| `session/delete` | owner | 删除会话及其在 Host 上的 transcript |
| `session/compact` | controller | 对活动会话执行手动上下文检查点 |
| `workspace/list` | viewer | 有界列出会话根下的条目，遵守 Host 忽略规则 |
| `workspace/read` | viewer | 读取会话根下的一个有界文件；图片以 data URL 返回 |
| `workspace/diff` | viewer | 返回会话根的工作树 diff |
| `terminal/open` | controller | 在 Host 上以会话根为 cwd 打开 pty；返回终端 id 和有界回放环；受策略限制（安全规格 §4.1） |
| `terminal/input` | controller | 向已打开的终端写入字节 |
| `terminal/resize` | controller | 调整已打开终端的尺寸 |
| `terminal/close` | controller | 关闭终端；幂等 |
| `terminal/interrupt` | controller | 向已打开的终端发送中断信号（SIGINT / Ctrl+C） |
| `connection/pair` | authenticated | 用升级请求上携带的一次性配对令牌换取设备凭证（安全规格 §3.4）；仅在配对连接上有效（D448） |

#### 6.2.1 终端所有权与反压

`terminalId` 是不透明标识符，不是授权令牌。服务端为每个打开的终端维护一条所有权
记录，把它绑定到打开时所归属的会话，以及打开或最后重新附着它的连接。
`terminal/input`、`terminal/resize`、`terminal/interrupt` 和 `terminal/close` MUST 携带
所属的 `sessionId`；当终端归别的连接所有或属于别的会话时，服务端 MUST 以 `FORBIDDEN`
拒绝该请求。

只有终端已归调用连接所有，或原属连接已被释放时，才允许通过 `terminal/open` 携带
已有 `terminalId` 重新附着。成功的重新附着会把所有权转移给新连接；被释放的连接
MUST NOT 再拆离新的接收端。

Host 为晚加入的订阅者维护有界回放环，并为当前附着的接收端维护独立的有界实时队列。
若接收端反复无法接收输出，Host 在三次失败后将其拆离，使缓慢的 renderer 无法拖垮
PTY。实时队列溢出时，Host 为该终端递增聚合的 `droppedCount`，并发出带速率限制的
警告可观察事件，其中包含 `terminalId`、`sessionId` 和该计数，但绝不包含被丢弃的内容
或输入字节。回放环和实时队列的大小通过 `terminalReplayRingBytes` 和 `maxLiveQueue`
公布，并由 Host 强制执行。Host 还会拒绝任何解码载荷超过 `maxTerminalInputBytes`
（64 KiB）的 `terminal/input` 请求，返回 `PAYLOAD_TOO_LARGE`；该上限在 `limits` 中
公布，使客户端能在编码前自行约束。

| `project/register` | owner | 将 Host 上的目录注册为项目：Host 规范化并校验路径，返回项目 id（D448） |
| `project/browse` | owner | 有界列出 Host 某路径下的目录，供远程文件夹选择器使用（D448） |

### 6.2.1 Local-Agent 工作区服务

新的 Desktop 远程项目把 Agent、transcript、项目元数据、模型选择和 provider 传输都
保留在本地。以下新增的、仅限 owner 的操作服务于它们的远程工具工作区，而不在 Host 上
创建项目或会话。上面的旧版 remote-Agent 操作保持不变。

- `workspace/toolShell` 接受 `{}`，返回 `{ shell: CommandShellOption }`。Desktop 把这个
  生效的 Host shell 提供给本地 Agent。Bash 执行会校验相同的 shell id 和 dialect，包括
  spawn 之前的二次检查。
- `workspace/toolExecute` 接受 `{ path, sessionId, turnId, toolCallId, toolName, args,
  timeoutMs?, expectedCommandShellId?, expectedCommandShellDialect? }`。只接受 Read、
  Glob、Grep、Write、Edit 和 Bash；多余的顶层字段以及 provider/凭据输入会被拒绝。
  `path` 是 owner 选定的绝对工作区根，由 Host 独立规范化。本地权限和工具准入先于
  此 RPC。Host 复用现有的有界 runner 和 containment 规则，但禁用外部路径。它返回
  常规的 `{ ok, content, isError?, errorCode?, toolCallId?, ...runnerMetadata }` 结果。
- `workspace/toolAbort` 接受 `{ sessionId, toolCallId }`，只取消调用设备的活动操作。
  关闭发起连接会取消其未完成的调用。Host 重启会使迟到结果失效。
- `workspace/files` 接受 `{ path, operation, ref?, mimeType? }`，operation 为
  list/read/index/resolve/image/diff/instructions。它只用现有 helper 读取规范工作区
  边界，且不创建持久 Host 会话。既有操作及其载荷保持不变；这是一个新增操作，不是
  协议主版本变更。对于 `instructions`，Desktop 发送 `{ path, operation: "instructions" }`，
  Host 返回 `{ entries: [{ source, content }] }` 或 `{ entries: [] }`。仅根目录的选择
  按 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`、`.claude/CLAUDE.md` 的顺序取
  第一个可读、非空且被包含的文件。逃出根目录的文件 symlink 会被跳过。至多返回一个
  条目；`source` 是那个被识别的相对名，不是远程 HOME 或绝对路径。文件内容上限为
  32 KiB UTF-8 且不拆分字符，并带显式截断提示。Desktop 校验被识别的来源、至多一个
  条目，以及包含提示在内至多 33,280 UTF-8 字节，然后把本地全局默认内容合并到远程
  根指令之前。此操作不支持嵌套遍历，也不支持远程全局默认内容。
- `workspace/pluginFiles` 是独立的、仅限 owner 的只读操作，由可选能力
  `workspacePluginFiles` 广播。它只接受
  `{ path, operation: "list" | "preview", ref, scope: string[] }`；不接受 Host key、
  写入载荷或外部绝对 `ref`。Host 在交付前校验其浏览根或该 Host 上已注册的精确规范
  项目根、受保护数据、规范包含关系、凭据拒绝列表，以及请求的和规范化的 scope。结果
  是封闭的 `kind` 联合：`list` 带根相对条目，或 `text`/`image`/`binary`/`tooLarge`
  带真实 size 和 `mtimeMs`。文本和图片沿用既有 512 KiB / 5 MiB 预览上限。Desktop 从
  已准入的项目绑定派生远程根，并在绑定或连接生命周期变化后拒绝迟到结果。该操作不
  扩大 `workspace/files`，也不授予远程写入权限。

`workspaceTools` 和 `workspaceFiles` 是可选公布的能力；旧版 Host 会以
CAPABILITY_UNAVAILABLE/METHOD_NOT_FOUND 失败，而不是回退到 Desktop 文件系统。重连时
不会自动重放工具。Host 按配对设备和本地会话为执行划分命名空间，并发工具上限为 32，
保留有界 4096 项 key 的回放栅栏，并把参数/结果限制在 1 MiB。这些服务绝不携带模型
请求、模型设置、provider 请求头、API key 或 OAuth token。

若 Write/Edit/Bash 因 HOST_DISCONNECTED、TIMEOUT、AGENT_UNAVAILABLE 或
REMOTE_CONNECTION_FAILED 丢失回复，Desktop 中继会报告
`REMOTE_MUTATION_OUTCOME_UNKNOWN`（`retriable: false`）。它无法证明该 mutation 是否
执行；显式重试前先检查远程状态。这是 Desktop 的执行错误映射，不是新的线上方法，
也不构成 exactly-once 保证。Read/Glob/Grep 保持常规的失败映射。

### 6.3 推迟的操作

桌面在本地提供这些操作。RACP 尚未暴露它们；名称被保留，以便较晚的次版本在同一份
目录下新增，任何绑定都不发明替代操作。

| Reserved operation | Local equivalent | Why deferred |
|---|---|---|
| 逐回合模型或思考等级覆盖 | composer 的下一回合配置 | `session/configure` 覆盖空闲情形；逐回合覆盖需要单独的策略评审 |
| provider、secret 和 vendor 账号管理 | settings 与 secrets IPC | 明确超出范围；远端 Host 的 provider 经 SSH 引导通道配置 |

## 7. 核心操作形状

### 7.1 `session/attach`

请求：

```json
{
  "sessionId": "ses_01J...",
  "role": "controller",
  "after": { "epoch": "ep_7f", "sequence": 314 },
  "includeSnapshot": true,
  "context": {
    "requestId": "req_attach_1"
  }
}
```

响应：

```json
{
  "session": { "id": "ses_01J...", "status": "idle", "revision": 22 },
  "role": "controller",
  "replayComplete": true,
  "snapshot": {
    "cursor": { "epoch": "ep_7f", "sequence": 314 },
    "revision": 22,
    "items": [],
    "activeItems": [],
    "queuedTurns": [],
    "pendingApprovals": [],
    "pendingInputs": [],
    "hasMoreHistory": true
  }
}
```

若 `after` 指向 Host 已不再提供的 epoch，或早于保留窗口的序号，则响应 MUST 把
`replayComplete` 设为 `false` 并包含当前快照。客户端 MUST NOT 把该结果呈现为连续回放。

### 7.2 `events/subscribe`

请求：

```json
{
  "scope": "session",
  "sessionId": "ses_01J...",
  "after": { "epoch": "ep_7f", "sequence": 314 },
  "kinds": ["turn.started", "item.completed"],
  "includeSnapshot": false,
  "context": { "requestId": "req_events_1" }
}
```

响应：

```json
{
  "subscriptionId": "sub_01J...",
  "scope": "session",
  "sessionId": "ses_01J...",
  "starting": { "epoch": "ep_7f", "sequence": 315 },
  "replayComplete": true
}
```

`scope: "host"` 省略 `sessionId`，订阅主体可见的每个会话的 `session.created`、
`session.changed`、`session.archived` 和 `host.changed`，并拥有自己的 epoch 和序列流。
没有 host 订阅时，客户端永远不会得知本地用户创建的会话。

只有在 Host 于初始化时公布 `capabilities.eventKindFilter: true`，客户端才可以提供
`kinds`。对旧版 Host，或希望接收所有原本可见的 kind 时，省略该字段。它 MUST 是
互不相同的 `RacpEventKind` 值组成的非空数组。无效过滤条件返回 `INVALID_ARGUMENT`，
且不建立订阅。该过滤只缩小本订阅的回放和实时投递（包括实时瞬态事件），既不改变
授权，也不会把会话事件加到 Host 流中。

`after` 和 `starting` 使用原流的 epoch 和序号。过滤不会重新编号事件，也不会改变回放
保留。完整回放后，`starting.sequence` 是流头之后的一位，即使最后一些事件被过滤掉
也是如此。匹配事件之间的间隙不意味着投递丢失。

随后 WebSocket 服务端发送 `session/event` 通知。HTTP 服务端返回 SSE 流，其 `id` 为
`"<epoch>:<sequence>"`，`data` 为 `EventEnvelope`。客户端 MUST 在重连时把 SSE 的
`Last-Event-ID` 当作 `after`。

### 7.3 `turn/start`

请求：

```json
{
  "sessionId": "ses_01J...",
  "idempotencyKey": "turn-client-7f9c",
  "admission": "queue",
  "input": {
    "text": "Inspect the failing test and propose a fix.",
    "attachments": []
  },
  "context": {
    "requestId": "req_turn_1",
    "expectedRevision": 22
  }
}
```

响应：

```json
{
  "accepted": true,
  "turn": {
    "id": "turn_01J...",
    "sessionId": "ses_01J...",
    "status": "queued",
    "admission": "queue",
    "queuePosition": 1,
    "effectivePermissionMode": "ask",
    "idempotencyKey": "turn-client-7f9c"
  },
  "cursor": { "epoch": "ep_7f", "sequence": 315 }
}
```

响应是准入结果，不是最终的模型响应。使用同一主体和同一幂等 key 重复同一请求会返回
同一个回合。用相同 key 发送不同输入会返回 `IDEMPOTENCY_CONFLICT`。

`admission` 默认为 `reject_if_busy`：当有回合处于活动状态时返回 `AGENT_BUSY`，与直接
本地 prompt 完全一致。`queue` 把回合放入 Host 拥有的每会话队列；Host 在活动回合的
终止事件之后按序释放排队回合，并立即发出 `turn.queued`。队列位于 Host，因此每个
客户端（包括本地桌面）看到同一批待处理 prompt；客户端侧队列不属于契约。队列已满时
返回 `AGENT_BUSY`，并带 `details.queueFull: true`。

Desktop 本地的立即发送使用 Agent Host 准入的 `reject_if_busy`（DM-07）。Main 对已准入
的 prompt 调用 `deliverPrompt`，不再重新进入 renderer IPC。忙时的立即发送不会被静默
排队。

对于持久化的排队投递（HP-09，[ADR 0355](../../../adr/0355-scoped-queue-delivery-claims.md)），
Agent Host MUST 在启动回合或 steering 被提升的输入之前先认领持久化的队首条目。
认领后，在调用 runtime 之前重新检查授权和当前投递条件。认领失败则不允许任何分发。
[私有 Host RPC](06-host-rpc-protocol.md)的结算规则如下：

- 确认接受时，`complete` 删除该行。它确认的是输入，而不是运行中回合的完成。
- 明确未接受时（启动前的 `AGENT_BUSY`、`steer` 返回 `false`，或分发前的延迟），
  `release` 就地恢复其资格，保留 ID、优先级、位置、来源和幂等 key。
- 不明确的 runtime 异常、崩溃或结算失败会把未解决的认领留在持久化隔离区（quarantine）。
  绝不根据超时或错误文本推断拒绝。不得重放、取消、提升、重排或跳过该行，即使重启或
  恢复后也不行。只有[本地复核](01-ipc-protocol.md)能在没有在途投递后将其撤销。这不
  是 exactly-once 投递。

RACP 与 Agent Host 共享实时策略。初始化报告的是某一时刻的快照；已有连接上的后续
请求使用当前策略。在排队投递时，Host 对非豁免工作重新施加当前上限。收紧上限会收窄
权限；放宽上限不能把模式提升到已准入之上的模式。任何策略更新都不会把账号 viewer
提升为更高角色。

Host 施加远程权限上限：远程主体发起的回合运行在 `Session.permissionMode` 与 Host 的
`remoteMaxPermissionMode`（默认 `ask`，顺序为 `ask` < `accept-edits` < `auto`）中较低者
之下，除非该主体同时持有 `approver` 且 Host 策略允许 approver 使用会话自身模式。
结果以 `effectivePermissionMode` 报告所应用的值；持久会话模式绝不被上限改变。经 SSH
引导配对的桌面设备持有 `owner`，默认豁免该上限；Host 策略 `applyCeilingToPairedDevices`
可重新施加它（`05-security/02-remote-control-security.md` §4.3）。

### 7.4 `turn/stop`、`turn/interrupt` 和 `turn/cancel`

请求：

```json
{
  "turnId": "turn_01J...",
  "reason": "user_requested",
  "context": {
    "requestId": "req_interrupt_1",
    "idempotencyKey": "interrupt-turn_01J..."
  }
}
```

这三个操作共用该形状，各自返回当前回合状态。

- `turn/stop` 是本地优雅停止：Host 完成当前助手响应和工具批次，然后在下一个边界把
  回合以 `completed` 结束，并释放下一个排队回合。它不会取消进行中的 provider 流或
  正在运行的工具。
- `turn/interrupt` 是本地中止：Host 停止流、取消可中断的工具，并把回合以 `interrupted`
  结束。已完成的写入绝不回滚。对排队回合，它等同于 `turn/cancel`。
- `turn/cancel` 移除一个尚未被认领的等待回合，并把它标记为 `canceled`；它无法取消
  已被认领的输入或已开始的回合。
- `turn/prioritize` 把一个符合条件的等待回合追加到优先区块，并发出带新位置的
  `turn.queued`。它不请求停止。符合条件的输入可在活动回合的授权下通过 steering 投递；
  否则会等到回合边界。提升不能越过已认领的条目。

终止事件之后到达的迟到调用是成功的空操作。这三个操作都不会回退已持久化的 transcript。

### 7.5 `approval/respond` 和 `input/respond`

`approval/respond` 携带 `ApprovalResponse`；`input/respond` 携带 `InputResponse`（§5.5）。
两者都要求 `context.idempotencyKey` 和 `context.expectedRevision`。Host 在一次操作中校验
请求 id、会话、回合、主体角色、过期时间、允许的决定、权限模式选择以及当前 revision，
并返回结果状态：

```json
{
  "approvalId": "approval_01J...",
  "status": "resolved",
  "decision": "allow-session",
  "alreadyResolved": false,
  "revision": 23
}
```

对已解决请求的第二次有效响应返回已存储的结果，并带 `alreadyResolved: true`；它绝不
重新执行或反转原先的决定。

### 7.6 `session/history`

请求：

```json
{
  "sessionId": "ses_01J...",
  "beforeItemId": "item_01J...",
  "limit": 100,
  "context": { "requestId": "req_history_1" }
}
```

响应为 `{ items: ItemSummary[], hasMore: boolean, revision: number }`，按从旧到新排序。
`limit` 上限为 200。省略 `beforeItemId` 时返回快照 `items` 之前的一页。当截断的事件
指向某个条目时，同一操作返回该单个完整条目。

### 7.7 `host/list` 和 `project/list`

`host/list` 返回 `HostSummary[]`，且只存在于 Gateway 之后；直连 Host 会返回
`METHOD_NOT_FOUND`。`project/list` 返回主体可在其下创建会话的项目的 `ProjectSummary[]`，
因此 `session/create` 永远不需要路径。账号中继只列出本地项目且需要 `relayManage`，不开放
项目注册与浏览。项目工作区管理使用 `projectWorkspace/*`（远端 Host profile）并同样需要
`relayManage`，所有路径解析和 git 操作都在 Host 上完成。会话 Team 配置使用 `session/team` 与
`session/configureTeam`，需要与 `relayManage` 一同协商的更窄子集 `relayTeam`。

## 8. 事件回放与背压

Host MUST 保留足够多的持久事件以覆盖配置的回放窗口。初始目标是：

- 每个会话 10,000 条持久事件或 24 小时，以先到者为准；
- 瞬态事件从不保留；
- 每个主体每个会话八个订阅；
- 每个 Agent Host 十六个已连接客户端；
- 编码后的事件/帧最大 1 MiB；以及
- 每连接一个带发送上限的队列。

由于 delta 和活动阶段都是瞬态的，长时间流式回合不会自行耗尽回放窗口；窗口只被条目
和生命周期边界消耗。

日志放在哪里属于所有权决定，而不是绑定细节。在首个实现中，持久事件日志保存在 Agent
Host 进程内存中，因此 Host 重启会开启新 epoch，每个重连客户端都从快照重新同步。
Rust host-core 独占 SQLite（冻结决策 12）；把日志移入 host-core 需要单独的 ADR 和
schema 决策，本规格并不隐含这一点。

超过上限后，Host MAY 驱逐旧的持久事件。驱逐和 epoch 变化 MUST 使游标无效并引发
`resync.required`，绝不静默丢失。

WebSocket 客户端 SHOULD 发送带 `subscriptionId` 和已应用的最高持久 `sequence` 的
`events/ack`。只有已投递的持久事件才计入该订阅的未确认上限。ACK 会清除截至所提供
序号的事件；间隙、重复 ACK 和更旧的 ACK 不会增加未确认事件。Host MAY 释放传输缓冲，
但 MUST NOT 仅因客户端确认了某个事件就删除持久会话状态。

当客户端慢到无法跟上发送队列时，Host MAY 先丢弃瞬态事件。若持久事件将要丢失，Host
MUST 以 `CLIENT_TOO_SLOW` 关闭该订阅或连接，并附上最后一个安全入队的游标。客户端用
该游标重连。

## 9. 服务端发起的审批与输入

### 9.1 WebSocket

Host 发送：

```json
{
  "jsonrpc": "2.0",
  "id": "server-request-42",
  "method": "approval/request",
  "params": {
    "approval": {
      "id": "approval_01J...",
      "sessionId": "ses_01J...",
      "turnId": "turn_01J...",
      "kind": "tool",
      "summary": "Run the selected shell command",
      "toolName": "Bash",
      "risk": "medium",
      "expiresAt": "2026-09-09T12:00:00.000Z",
      "revision": 22,
      "allowedDecisions": ["allow-once", "allow-session", "deny"]
    }
  }
}
```

客户端用同一个 JSON-RPC id 回复 `ApprovalResponse`。之后 Host 向每个订阅者（包括本地
桌面 renderer）发出 `approval.resolved`，使已打开的确认卡片无论显示在哪里都会关闭。

### 9.2 HTTP/SSE

Host 发出 `approval.requested` SSE 事件。客户端调用：

```text
POST /v1/approvals/{approvalId}:respond
```

并携带 `ApprovalResponse`。关闭 SSE 流不会批准、拒绝或取消该审批。

### 9.3 解决规则

只有 Host 可以把审批或输入请求推进到终止状态。第一个有效决定胜出，无论它来自服务端
请求的响应、`approval/respond` 调用，还是本地桌面卡片；之后的有效响应返回已存储的
结果并带 `alreadyResolved: true`。过期、过期的会话 revision、未知请求 id、超出
`allowedDecisions` 的决定，或契约审批缺少 `permissionMode`，都会按失败关闭处理。

待处理请求是 Host 状态，不是连接状态。host-core 已拥有待处理权限表及其计时器；Agent
Host 通过 `permissions.pending` 读取暴露该表，使晚接入的客户端在快照中收到未决请求，
并让每个客户端看到同一解决结果。

### 9.4 中继的工具执行

以 `owner` 配对的桌面 MAY 公布在其上执行的工具（`tools/advertise`）：即用户配置的 MCP
服务器，以及不需要会话工作区的插件工具。在公布连接存活期间，Host 把它们作为中继
工具并入该会话的目录。Agent 调用其中之一时，Host 先运行正常的权限流程，然后在公布
连接上发送服务端请求：

```json
{
  "jsonrpc": "2.0",
  "id": "server-request-77",
  "method": "tool/execute",
  "params": {
    "executionId": "exec_01J...",
    "sessionId": "ses_01J...",
    "turnId": "turn_01J...",
    "toolCallId": "call_01J...",
    "toolName": "mcp_corp_search",
    "args": { "query": "release notes" }
  }
}
```

客户端在本地按自己的插件权限和确认规则执行工具，并以受 `maxFrameBytes` 限制的
`{ result, isError }` 或一个错误作为响应。规则：

1. 中继工具绝不在 Host 上运行，也绝不接收 Host secret；Host 只传递 Agent 的参数，
   而这些参数是不可信的。
2. Host 侧的权限决定（包括会话级授权）先于中继请求；客户端不会重新询问 Host。
3. 请求截止时间就是工具自身的超时。若公布连接已断开或不作答，该工具以 `TOOL_FAILED`
   失败而回合继续；不会在其它连接上重试。
4. 清单要求工作区或文件系统访问的插件工具不会被 `tools/advertise` 接受，因为它们在
   会话根位于 Host 时却会操作桌面文件系统。
5. 中继结果与其它结果一样都是条目，并在两侧都留有审计。

## 10. 附件

较小的文本和图片输入可以在编码后的请求仍低于 `maxPromptBytes` 时直接嵌入
`turn/start`。较大的输入使用以下流程：

1. `attachment/create` 返回不透明的附件 id 和一个上传目标。
2. 客户端通过已认证的 HTTPS 请求上传字节。
3. `attachment/complete` 提交大小和 SHA-256。
4. Host 校验字节，把它们存入会话范围的临时区或附件存储，并标记附件为 `ready`。
5. `turn/start` 只引用已就绪的附件 id。

上传目标 MUST 是单一用途、有大小上限、短时有效，并且限定到一个主体和一个会话。绝不
接受远程路径、`file://` URL 或任意 URL 作为上传的替代。

位于 Gateway 之后时 Host 没有入站端口，因此上传目标由 Gateway 提供，字节以有界分块
经 Host link 传输（§11.4）。Gateway 只保留它们直到 `attachment/complete` 成功或上传
过期；它除大小外不做其他校验，也绝不进一步检查或持久化；hash 和 MIME 校验由 Host
执行。

## 11. 传输映射

### 11.1 WebSocket JSON-RPC（`RACP-WS`，规范性 v1 绑定）

- 端点：`wss://<authority>/v1/racp/ws`，或在 Gateway 之后为
  `wss://<gateway>/v1/hosts/{hostId}/racp/ws`
- 子协议：`pi-racp.v1.jsonrpc`
- 每个文本帧一条 UTF-8 JSON-RPC 消息
- 启用全双工服务端请求
- Ping/pong 心跳目标：30 秒

认证发生在 HTTP 升级请求上，绝不在 URL 查询串中。浏览器无法在 `WebSocket` API 上
设置请求头，因此该绑定定义两个认证 profile：

- **非浏览器客户端**在升级请求上发送 `Authorization: Bearer <access token>`。
- **浏览器客户端**依赖 cookie 支撑的 Gateway 会话（`HttpOnly`、`Secure`、
  `SameSite=Lax` 或更严格）加上升级时检查的按租户 Origin 允许列表，以及在
  `connection/initialize` 之后通过套接字发送的每个 mutation 上的 CSRF token。

两种 profile 都拒绝 URL 中的 token。

首个部署（rollout R2）：`pi-host` 在远端机器上只绑定 loopback，桌面经 SSH 端口转发
用 header profile 和 SSH 引导配对得到的设备 token 访问它。只有绑定地址和对端地址都是
loopback 时，该端口才接受明文 `ws://`；SSH 通道提供机密性
（`05-security/02-remote-control-security.md` §5.1）。cookie profile 随未排期的浏览器
里程碑交付。

### 11.2 HTTP/JSON + SSE（`RACP-HTTP`，浏览器 profile）

| Operation family | HTTP mapping |
|---|---|
| Capabilities | `GET /v1/capabilities` |
| List hosts (Gateway only) | `GET /v1/hosts` |
| List projects | `GET /v1/projects` |
| List sessions | `GET /v1/sessions` |
| Create session | `POST /v1/sessions` |
| Get/attach session | `GET /v1/sessions/{sessionId}` / `POST ...:attach` |
| Session history | `GET /v1/sessions/{sessionId}/history` |
| Start turn | `POST /v1/sessions/{sessionId}/turns` |
| Get turn | `GET /v1/turns/{turnId}` |
| Stop / interrupt / cancel turn | `POST /v1/turns/{turnId}:stop` / `:interrupt` / `:cancel` |
| Prioritize turn | `POST /v1/turns/{turnId}:prioritize` |
| Session event stream | `GET /v1/sessions/{sessionId}/events` |
| Host event stream | `GET /v1/events` |
| Resolve approval | `POST /v1/approvals/{approvalId}:respond` |
| Resolve input | `POST /v1/inputs/{inputId}:respond` |

事件端点 MUST 支持 `"<epoch>:<sequence>"` 形式的 `Last-Event-ID`。命令返回 JSON，绝不
要求调用方为回合执行保持请求打开。

同样适用两个认证 profile。浏览器 `EventSource` 无法设置请求头，因此它使用 cookie
会话和 Origin 允许列表；浏览器客户端 MAY 改用带请求头认证的 `fetch` 消费该流，此时
它自行发送 `Last-Event-ID` 请求头并实现自己的重连。

任何浏览器客户端发布前必须先交付 `RACP-HTTP`。浏览器里程碑未排期（D375）；映射被
保留以免契约漂移，并在排期时与 `RACP-WS` 一起加入一致性 fixture。

### 11.3 gRPC（`RACP-GRPC`，保留）

gRPC 不属于 v1 一致性面。它保留给未来的类型化服务绑定，以备原生服务客户端或 Gateway
实现在语义模型稳定后需要它。若被采用：

- `.proto` 文件从 §5 的 typebox 来源生成，绝不手写，并保留字段含义、枚举和状态转移；
- `SubscribeEvents` 是服务端流，而不是长时间运行的 `StartTurn` 调用；
- 认证、主体、幂等、游标和错误语义映射到 metadata 与 status，且不改变其含义；以及
- 该绑定在发布前加入同一份一致性 fixture。

保留而不强制要求 gRPC，使 v1 保持一个交互式绑定和一个浏览器 profile；Host link
（§11.4）使用 `RACP-WS` 分帧。

### 11.4 Host link 中继 profile

Host link 属于未排期的 Gateway 里程碑（D375）。在此说明以免契约漂移；SSH 隧道拓扑
不使用它。

Host link 是 Agent Host 到 Gateway 的出站连接。它不是第三种客户端绑定：它把多个
逻辑客户端连接多路复用到一条已认证的 WebSocket 上，使上面每条 RACP 规则都按逻辑
连接生效。

```ts
type HostLinkFrame =
  | { link: "racp-hostlink.v1"; type: "client.open"; clientConnectionId: string; routeContext: string }
  | { link: "racp-hostlink.v1"; type: "client.message"; clientConnectionId: string; message: unknown }
  | { link: "racp-hostlink.v1"; type: "client.close"; clientConnectionId: string; reason: string }
  | { link: "racp-hostlink.v1"; type: "host.message"; clientConnectionId: string; message: unknown }
  | { link: "racp-hostlink.v1"; type: "host.close"; clientConnectionId: string; code: string }
  | { link: "racp-hostlink.v1"; type: "attachment.chunk"; uploadId: string; offset: number; last: boolean }
  | { link: "racp-hostlink.v1"; type: "link.ping" | "link.pong" }
```

规则：

1. `client.open` 携带该客户端已签名的 `HostRouteContext`。Host 仅凭该上下文为逻辑
   连接上的每个操作授权；链路自身的 mTLS 身份认证的是 Gateway，不是任何用户。
2. 每个逻辑连接有自己的 `connection/initialize`、订阅、服务端请求 id 空间和发送队列。
   服务端发起的请求按 `clientConnectionId` 寻址；Gateway 在匹配的客户端连接上中继它，
   并在同一逻辑连接上中继响应，从而满足 §4.3。
3. Gateway MUST NOT 对 `message` 内部做重新编号、重排、合并或重新生成 key。它可以为
   慢客户端丢弃瞬态事件；但 MUST 以 `CLIENT_TOO_SLOW` 关闭该逻辑连接，而不是丢弃
   持久事件。
4. 每个 `attachment.chunk` 帧后面跟随一个至多 256 KiB 的二进制 WebSocket 帧；这是链路
   上唯一允许的二进制载荷。
5. 链路丢失会以可恢复的游标关闭所有逻辑连接。Host 以有界指数退避重连；本地回合在
   此期间继续运行。

## 12. 限制与期限

初始目标限制为：

| Limit | Target |
|---|---:|
| JSON 请求或事件帧 | 1 MiB |
| Prompt 载荷 | 256 KiB |
| 附件 | 50 MiB |
| Host link 附件分块 | 256 KiB |
| 持久会话事件回放 | 10,000 条事件或 24 小时 |
| 瞬态事件 | 不保留 |
| 每会话排队回合 | 8 |
| 每连接并发订阅 | 8 |
| 每个 Agent Host 的已连接客户端 | 16 |
| `connection/initialize` 期限 | 10 秒 |
| 读取/元数据操作期限 | 15 秒 |
| `turn/start` 准入期限 | 5 秒 |
| 审批寿命，本地默认 | 无自动截止时间；必须明确决定或取消 |
| 审批寿命，远程策略 | 有远程订阅者接入时默认 30 分钟；Host 可配置、有界，以 `approvalLifetimeMs` 公布 |
| 心跳间隔 | 30 秒 |
| 终端输出回放环 | 每终端 128 KiB |
| 终端实时队列 | 每终端 256 个分块 |
| 终端输入 | 每个 `terminal/input` 请求解码后 64 KiB |
| 每会话打开的终端 | 2 |

Host MAY 公布更严格的限制。它 MUST 返回结构化的限制错误，而不是静默截断命令。

审批寿命是 Host 策略。本地桌面权限请求没有自动截止时间，会一直待处理直到明确决定、
取消或关闭。有远程订阅者接入时，远程审批记录默认寿命为 30 分钟（D375），因为远程
审批者很少守在键盘前；Host 运维者可在上限内缩短或延长它，断线绝不会延长它。

## 13. 错误

每个失败的操作返回 JSON-RPC 错误或 HTTP 状态，并带如下语义载荷：

```ts
type RemoteError = {
  code: string
  message: string
  retriable: boolean
  traceId: string
  details?: unknown
}
```

初始 RACP 错误码：

| Code | Retriable | Meaning |
|---|---:|---|
| `UNAUTHORIZED` | no | 凭据缺失、过期或无效 |
| `FORBIDDEN` | no | 主体缺少该操作或会话范围 |
| `PROTOCOL_MISMATCH` | no | 不支持的主版本或所需能力 |
| `INVALID_ARGUMENT` | no | 请求结构或字段值无效 |
| `NOT_FOUND` | no | Host、项目、会话、回合、审批、输入或附件不存在 |
| `AGENT_UNAVAILABLE` | yes | Host 或 runtime 离线 |
| `AGENT_BUSY` | no | 会话无法在所请求的准入模式下接受该回合，或队列已满 |
| `CONFLICT` | yes | 期望的 revision 已过期，或回合已不在所需状态 |
| `IDEMPOTENCY_CONFLICT` | no | 同一 key 被用于不同的输入 |
| `CURSOR_EXPIRED` | no | epoch 已变化，或回放窗口不再包含该游标 |
| `CLIENT_TOO_SLOW` | yes | 超出有界事件队列 |
| `APPROVAL_EXPIRED` | no | 审批已不可执行；由 `PERMISSION_TIMEOUT` 和 `PLAN_APPROVAL_TIMEOUT` 映射 |
| `APPROVAL_STALE` | no | 审批响应针对旧 revision |
| `PAYLOAD_TOO_LARGE` | no | 请求、事件或附件超过限制 |
| `RATE_LIMITED` | yes | 主体、会话或 Host 配额超限 |
| `PAIRING_FAILED` | no | 配对令牌未知或已被兑换 |
| `PAIRING_TOKEN_EXPIRED` | no | 配对令牌的引导窗口已过 |
| `CAPABILITY_UNAVAILABLE` | no | Host 未公布该操作所需的能力 |
| `REMOTE_PATH_NOT_FOUND` | no | Host 侧路径不存在 |
| `REMOTE_PATH_FORBIDDEN` | no | Host 侧路径超出主体可达范围 |
| `INTERNAL` | maybe | 带 trace id 的意外失败 |

实现 MUST 先把这些错误码映射到共享的 `AppError` 词汇，再加入生产代码。同一错误码在
所有绑定下 MUST 表示同一含义。

## 14. 兼容性与一致性

1. 新字段只能追加。既有字段名和枚举含义绝不重用。
2. 客户端忽略未知响应字段，并为诊断保留未知事件 kind。
3. 服务端在客户端使用可选能力之前先公布它们。
4. 服务端绝不把终止状态的回合、审批或输入请求改回活动状态。
5. `packages/shared` 中的 typebox schema 是契约的唯一来源。JSON Schema fixture、文档
   表格以及任何 Protobuf 文件都由它们生成；手工维护的第二份契约是缺陷。
6. 一份绑定一致性套件在每个已交付绑定上运行相同的命令/事件轨迹。`RACP-WS` 是参考
   绑定；`RACP-HTTP` 在浏览器客户端发布前加入；保留的绑定在发布前加入。
7. 一致性覆盖重复 mutation、游标回放、epoch 变化、游标过期、排队回合顺序、审批决定
   （包括 `allow-session` 和权限模式选择）、审批过期、慢客户端、授权、远程权限上限、
   中继工具执行、终端流式输出、重启后的队列恢复、附件 hash 以及 Host 重启恢复。
8. 客户端把新的协议主版本视为不兼容，除非选择了显式的兼容适配器。

## 14a. RACP-WS 绑定实现说明（D448）

`packages/racp` 是 `RACP-WS` 绑定的参考实现。除上述规则外，它还固定了以下线上细节：

- `connection/initialize` 的响应带 `server.hostId`，即 Host 首次启动时铸造的稳定身份；
  客户端以它索引 Host 记录，绝不使用主机名、地址或路径。
- 客户端在初始化结果之后发送 `notifications/initialized`；Host 会关闭在 §12 期限内
  未完成初始化的连接。
- JSON-RPC 错误把 `RemoteError` 放在 `error.data` 下；数字 `error.code` 对
  `METHOD_NOT_FOUND` 为 `-32601`，对 `INVALID_ARGUMENT` 为 `-32602`，其余为 `-32000`。
- 当 Host 关闭一个订阅（`CLIENT_TOO_SLOW`）时，它发送 `events/closed` 通知，包含订阅
  id、`RemoteError` 以及最后一个安全投递的游标；连接保持打开。
- 终端事件是连接本地的，绝不进入会话的持久日志；它们的 `epoch` 是会话的，而
  `terminal.changed` 携带当前序号且不分配新序号。
- 设备 token 以 `pdt1.` 为前缀，配对令牌以 `ppt1.` 为前缀；两者都在升级请求上以
  `Authorization: Bearer` 呈现，在 Host 上以哈希（SHA-256）存储，且绝不从 URL 接受。
- 重连绝不重发在途请求：被断开连接上的待处理调用以 `HOST_DISCONNECTED` 失败，调用方
  重试时提交同一幂等 key。

## 15. 修订历史

D374（2026-09-10）在实现前修订了 D373 草案：

- 审批和输入决定成为本地 `allow-once` / `allow-session` / `deny`、`approve` / `reject`
  加权限模式、以及 asktool 回答契约的超集；
- 游标加入 `epoch`；delta 和活动阶段变为瞬态并离开回放窗口；首个日志放在 Host 内存；
- 信封加入 `parentToolCallId` / `agentName` 并携带共享 `AgentEvent`；新增本地到 RACP
  的映射表以及 `turn.completed` = `agent_end` 规则；
- 新增 `host/list`、`project/list`、`session/history`、host 范围订阅、`turn/stop`、
  `turn/cancel`、Host 拥有的回合队列和推迟操作列表；`turn/interrupt` 成为立即中止；
- `RACP-WS` 成为 v1 唯一规范绑定，`RACP-HTTP` 作为浏览器 profile，`RACP-GRPC` 保留；
  typebox 成为唯一 IDL；
- 定义了浏览器认证 profile、Host link 中继 profile、远程权限上限和远程审批寿命策略；
- `replayComplete`、单一 `revision`、`ItemSummary` 以及 `APPROVAL_EXPIRED` 映射取代了
  草案中不一致的名称。

D375（2026-09-10）重新安排了部署顺序并扩展了目录：

- 远端 Host profile（§6.2），包含 `session/configure`、`session/fork`、`session/rename`、
  `session/delete`、`session/compact`、`workspace/list`、`workspace/read` 和
  `workspace/diff`，以 `remoteHostProfile` 公布；
- `RACP-WS` 的 SSH 隧道部署，含 loopback 规则以及 SSH 配对 owner 设备的上限豁免；
- `RACP-HTTP`、cookie profile 和 Host link 被标记为属于未排期的里程碑；
- `terminal/open`、`terminal/input`、`terminal/resize`、`terminal/interrupt`、
  `terminal/close`、`terminal.changed` / `terminal.output` 两种 kind、`tools/advertise`、
  `tool/execute` 服务端请求（§9.4）以及用于桌面“立即发送”的 `turn/prioritize`，同在
  该里程碑；以及
- host-core 持久化的排队回合及重启后的挂起、远程订阅者 30 分钟默认审批寿命，以及
  `applyCeilingToPairedDevices` 策略。

完整状态机、示例和验收条款见英文源规格。
