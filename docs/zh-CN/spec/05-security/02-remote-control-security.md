# 远程 Agent 控制安全规格

- 状态：目标规格，属于 MVP 之后
- 决策：D373 / ADR 0205，经 D374 与 D375 修订
- 适用于：SSH 隧道上的 RACP-WS，以及其后的任何绑定：RACP-HTTP、保留的 RACP-GRPC 与 Host link
- 不削弱：本地 MCP、host-core、插件或 provider secret 边界
- 不涵盖：所有者对自身桌面界面的浏览器 Web 访问（ADR 0342），见 [03-web-access-security.md](/zh-CN/spec/05-security/03-web-access-security)
- 英文源规格：[英文源规格](/spec/05-security/02-remote-control-security)

## 1. 安全目标

远程控制必须提供：

1. 已认证的用户与设备身份；
2. 限定到 tenant、Host、项目、Session、操作与角色的授权；
3. 传输中的机密性与完整性；
4. 无对 Rust host-core 的直接网络访问；
5. Host 持有的权限与工作区强制执行；
6. 撤销与可审计性；
7. 有界的资源使用与安全断连行为；
8. 已完成或先前已准入的 mutation 不被重放；以及
9. 远程权限上限，使远程 controller 无法把会话变成无人值守执行。

安全设计假定 Agent 可能被 prompt 注入。prompt、tool result、附件或模型输出都是不可信数据，
不得授予已认证 principal 本身并不拥有的权限。

## 2. 信任区

```text
Remote Client ── HTTPS/WSS ── Gateway
                                  │ outbound mTLS Host link
                                  ▼
                             Agent Host
                             ├── pi sidecar
                             └── Rust host-core
```

| Zone | Trust assumption | Required boundary |
|---|---|---|
| Remote Client | 已认证但 UI 和 prompt 数据不可信 | 有范围的 session 或 bearer 凭据，不默认给 secret 权限 |
| Gateway | 用户自托管的中继，可路由且暴露在网络边界 | 认证、授权、限流、审计、仅瞬态缓冲，不访问 raw host RPC |
| Agent Host | 工作区旁的可信本地权威 | mTLS/device identity、签名 route context、Host policy、远程权限上限 |
| Node sidecar | Agent runtime，不拥有 policy | Main/Host proxy allowlist |
| Rust host-core | 工作区、存储、工具、权限与 secret 权威 | 仅 stdio，无公网监听 |

## 3. 身份与注册

### 3.1 Client 到 Gateway

生产 Gateway 必须在路由前校验已建立的用户身份。D385 排除了项目方运营的身份与账号服务。
在 SSH 与 Gateway 两种 profile 中，客户端持有的是用户自己的 Host 在配对时签发的设备 token
（§3.4）；自托管 Gateway 在路由前校验该 token 的 Host ID、有效期与撤销状态。两种 profile
都不使用 account refresh token。OIDC 联合与 pi-backend 账号服务仍不在范围内。

#### 独立 profile：自托管账号中继

ADR 0354 允许为用户自己的中继使用 account access token 与 refresh token。它们只认证账号
操作。中继被信任去强制账号隔离，并把 code 匹配到正确的 controller。中继看得到 code；
恶意中继可能替换一个待处理的身份。code 不是端到端密钥、不是 Host 凭据，也不是独立于
中继的对端身份证明。

自托管中继的独立运维控制台在未配置 `RELAY_ADMIN_SECRET` 时处于关闭状态。配置后它只准入
一个管理员账号 `RELAY_ADMIN_USERNAME`（默认 `admin`），口令为该 secret。HTML 登录表单
签发八小时的内存 session cookie（`HttpOnly`、`SameSite=Strict`；公网中继 URL 为 HTTPS
时再加 `Secure`）。重启中继会撤销所有表单会话，登出会撤销当前会话。既有 HTTP Basic
访问使用同一用户名与口令。登录与每个会改变状态的表单 POST 都执行同源检查；重复的错误
凭据按客户端 IP 限流，但不会锁定正确的凭据。只有 `RELAY_DEV=1` 允许一个狭窄的本地例外：
配置的 host 与请求的 host 都是 loopback 时，`localhost`、`127.0.0.1` 与 `::1` 可在
scheme 与 port 相同时互为别名。仅当配置的公网 host 与请求 Host 都是 loopback 时，才接受
发送 `Origin: null` 的开发浏览器。生产环境从不信任请求 `Host`，也不接受这些别名或 null
Origin。激活码仍为一次性、24 小时后过期、只显示一次且只以哈希存储，绝不写入审计记录或
日志。其跳转 URL 只携带不透明的单次 handoff ID；code 本身等待在有界、五分钟的内存槽中，
由首次落地页读取消费，因此刷新、浏览器历史与构造的 code 查询参数都无法重新显示它。

- 同账号 controller 显示六位数字。待处理的 Android 在登录后自动完成，无需扫码或输入 code。
  Desktop 也可以充当 controller。只有目标 Desktop 接受本地输入与确认。中继必须把 code
  限制到单一账号、五分钟后过期、对创建与兑换限流，并拒绝复用、自我兑换与过期 controller
  会话。
- 受信目标必须先校验设备密钥与 ledger 身份才授予控制。它可以在不访问 vault 的情况下签发
  新的设备准入。该准入与独立的账号信任配对都不授予控制。Host ID 为 null 的旧式签名描述符
  不得就地升级。
- 本地授权绑定账号与 genesis、目标设备与 Host ID，以及 controller 身份与密钥。它不得反向
  适用、不得适用于另一 Host，也不得在 controller 被移出当前 ledger 后继续适用。它本身不
  授予 SSH owner 豁免、会话访问或传输能力。
- Android 只能发起路由。RACP 需要双方都启用 sharing。`purpose: "withdrawal"` 时只有发送方
  可以关闭 sharing。两种路由都要求绑定账号、设备 ID 与 route ID 的 Noise IK
  （`Noise_IK_25519_AESGCM_SHA256`）。对端必须用路由校验已认证的 purpose、验证静态密钥
  与 ledger 一致性，目标还必须重新检查单向授权。失去 sharing、信任或授权必须终止 RACP
  访问与订阅。
- 只允许访问当前可见且存在的本地会话。默认 `viewer` 可以列出、接入、订阅会话事件、确认
  与退订。ADR 0356 允许在没有上限豁免的情况下把 `controller` 与 `viewer` 一并授予，条件是
  受信 Host callback 已校验 scope、当前 sharing、授权与策略就绪状态，且客户端显式选择加入。
  每次 mutation 都要重新校验。缺少能力项即不授予任何权限；旧对端保持只读。
- 执行账号白名单（见协议文档 §11 账号中继会话读取器）：`relayText` 允许纯文本启动（入队
  准入用 `turnQueue`），配合 `queueResume` 时允许显式恢复。`relayStop` 只允许停止那个确切
  的活跃回合。拒绝 Host 级订阅、服务端发起的请求以及该白名单之外的写入。绝不自动重放
  mutation。SSH 不变。
- Desktop 按受信账号、ledger genesis 与本地设备在本地存储 `ceiling`（默认 `ask`）与
  `localApprovalOnly`（默认 `false`，见 [ADR remote-session-approvals](../../../adr/remote-session-approvals.md)）。
  只为当前身份发布已校验且原子保存的变更。文件缺失时使用默认值；文件不可读或无效时阻止访问。
  RACP 与 Agent Host 共享实时的 ceiling。更改 `localApprovalOnly` 会关闭账号连接并要求重新协商。
  任一设置本身都不启用 sharing，也不授予 controller 或 approver 权限。
- 按 ADR 0357 与 [ADR remote-session-approvals](../../../adr/remote-session-approvals.md)，只有已授权、
  显式选择接收决定，并通过独立的实时 Host 检查允许决定（`localApprovalOnly: false`）的 controller，
  才能获得 `approver`。审批需要 `relayApprovals`，回答需要 `relayInputs`。检查缺失、失败或过期时
  必须拒绝访问。每个响应都绑定到确切的可见本地会话与回合中仍待处理、未过期的请求。拒绝重复、
  错误目标与未提供的动作。工具接受所提供的 `allow-once` 或 `deny`，以及仅在待处理请求
  `allowedDecisions` 中列出时（Host 策略允许远程会话授权）的 `allow-session`；工具响应绝不携带
  `permissionMode`。对 plan 或 goal，允许 `reject`，或仅在显式携带待处理请求 `allowedPermissionModes`
  中且不超过 `remoteMaxPermissionMode` 的 `permissionMode` 时允许 `approve`；拒绝缺失或未提供的模式，
  绝不从远程回复推断模式。
- 按 [ADR relay-session-management](../../../adr/relay-session-management.md)，`project/list`、
  `projectWorkspace/*`、`session/create` 与 `session/archive` 需要协商出的 `relayManage` 能力与当前
  可信控制同意；每个操作都会重新校验同意与角色。账号中继只接受闭合 schema：项目 id、工作区 id、
  名称与分支名，绝不接受文件系统路径、provider/model 选择、标题、isolated 标记或任意字段。Host
  自行解析项目路径、校验工作区属于该本地项目且处于 active 后才创建会话（否则 `CONFLICT`
  `WORKSPACE_NOT_READY`），并由 Host 自己运行 git 创建工作区。`session/create` 默认 `ask` 并执行
  `remoteMaxPermissionMode` 上限；启用 `createBranch` 时必须提供 `newBranch`。`session/archive`
  只接受可见、未归档的本地会话，存在活动/排队回合的忙碌会话返回 `CONFLICT`；`native-pi:`/`remote:`
  id 返回 `FORBIDDEN`，重复归档幂等。Host 路径与 Host/Git 原始消息 MUST NOT 经过 RACP；只允许用
  稳定的 `details.code` 标识失败。归档会话从 `session/list`、attach 与所有账号可见性校验中排除。
  RACP 与 Desktop 会在 `session.archived` 后刷新，因此一台设备归档后所有客户端都会隐藏该会话。
- 按 [ADR relay-team-mode](../../../adr/relay-team-mode.md)，`session/team` 与
  `session/configureTeam` 需要协商出的 `relayTeam` 能力；账号设备只有在同时协商 `relayManage`
  且当前可信控制同意仍有效时才能获得。每次调用都会重新校验同意，并要求会话可见、为本地且未归档；
  `native-pi:`/`remote:` id 返回 `FORBIDDEN`。读取只接受 `{ sessionId }`，切换只接受恰好
  `{ sessionId, expectedRevision, enabled }`。回复只携带安全、有界的 Team 名单与 revision
  （`sessionId`、`enabled`、可选门禁、成员 agent/model/tools/thinking 元数据、`revision`）；
  子 Agent 定义、提示词、文件系统路径与 Host 原始消息 MUST NOT 经过 RACP，只允许用稳定的
  `details.code` 标识失败。切换只修改 Team 模式（乐观 revision，过期返回 `CONFLICT`），绝不修改
  权限模式、模型选择或上限；Desktop 会把已保存名单重新应用到运行中的 runtime 供下一次 `Task`
  使用。名单编辑仍仅限桌面端。
- 按 [ADR remote-approval-parity](../../../adr/remote-approval-parity.md)，安卓端提交只需要
  用户点击所提供的决定按钮。手机 MUST NOT 要求系统设备凭据或生物识别确认，也 MUST NOT 预先检查
  锁屏或设备环境。提交前连接、目标或权限发生改变时仍必须阻止提交。绝不缓存决定，也不重试
  丢失的响应；应改为刷新待处理状态。
- 对中继工作而言，规范 subject `relay:<accountId>:<deviceId>` 已经标识账号与控制设备。只有
  Desktop Main 在准入时，可以用经校验的 ledger genesis 与接收设备给出
  `relayScope = SHA256(JSON.stringify([genesisHash,localDeviceId]))`。这是绑定，不是凭据。
  不得从客户端接受它、不得在恢复时推断它，也不得用轮换中的 ledger head 替代它。scope 本身
  不授予访问。
- 投递、撤回、Host sharing 关闭与已验证移除都必须使用确切的 subject 与 scope。缺失的旧绑定
  或不匹配绝不能被修复、派发，或被另一个 ledger 或目标取消，即使两个 ID 再次出现。非中继的
  本地、直连与 SSH 准入不需要中继绑定。
- 对入队启动与被提升的 steering，必须在持久 claim 之后、派发之前再次检查身份、已验证的
  ledger head、scope、sharing、中继就绪状态与 controller 授权。证据缺失或链路中断会推迟
  投递，而不是撤销。派发前的推迟就地释放 claim；未决的 claim 会阻止重放与取消。绝不在队列
  摘要、事件或错误中向客户端暴露队列 subject、scope、token 或原始身份证据。见 ADR 0355。
- 只有本地操作者可以在审查与二次确认之后驳回未决或旧式条目。必须重查会话、回合、审查类型，
  以及不存在进行中的投递。绝不通过 RACP 暴露该操作。驳回既不重发输入，也不停止运行中的
  工作或释放挂起。
- 关闭 sharing 或登出时，按目标持久记录待处理的 `bye`。重试同一个 `withdrawalId`，直到收到
  该对端匹配的 `bye.ack`，包括在把新的普通传输交给 RACP 之前。待处理的撤回与回执按账号、
  genesis 与本地设备分域。
- 只做撤回的路由绝不得进入 RACP。接受一个已认证的 `bye`，然后在发出 `bye.ack` 后关闭；
  拒绝 RACP 帧。两种路由都从已认证对端推导发送方。只有在对匹配的入队回合做完持久取消并
  持久化回执之后，才应确认新的 ID。失败则不发送 ACK。保留的重复项得到相同 ACK，但不取消
  后续工作。仅在线状态不算撤回。RC-14：存在匹配的未决 claim 时不得发送 `bye.ack`。
  `bye` 与关闭 Host sharing 都不中止运行中的工作。只有同一 scope 中已验证的设备移除才会同时
  中止该设备确切的运行中回合。

#### Gateway 认证 profile

浏览器无法在 `WebSocket` 和 `EventSource` API 上设置请求头，因此 Gateway 提供两种认证
profile：

- **Header profile**（非浏览器客户端）：每个请求以及 WebSocket upgrade 都通过
  `Authorization` 头发送 access token。
- **Cookie profile**（浏览器客户端）：设备配对后，自托管 Gateway 或 Host 签发 `HttpOnly`、
  `Secure`、`SameSite=Lax` 或更严格的 session cookie；WebSocket upgrade 与 SSE 请求由该
  cookie 加按租户的 Origin 白名单授权，每个 mutation 还携带随会话签发的 CSRF token。浏览器
  客户端也可以改用 `fetch` 配合 header profile 流式读取事件。

两种 profile 都不得把 access token 放进查询字符串、WebSocket URL、SSE URL、附件名或事件
载荷中。仅用 bearer 的 API 对浏览器请求仍要校验 Origin。

Gateway 与 cookie profile 属于不排期的 Gateway 与浏览器里程碑（D375）。首个远程拓扑使用
header profile，其中的设备 token 来自 §3.4 的 SSH 引导配对。

在首个受信设备原型中，一次性 pairing code 可以引导身份链接。它必须短期、单次使用、带外
显示，并通过 TLS 交换。pairing code 不得变成长效 API token。

### 3.2 Agent Host 到 Gateway

Agent Host 必须以出站方式建立生产连接。Host link 使用双向 TLS，并携带按 Host 的身份证书
或等价的签名设备凭据。

- Enrollment 凭据一次性，并在 enrollment 窗口后过期。
- Host 凭据只限定到一个 tenant 与 Host 身份。
- Gateway 在凭据被撤销后拒绝该证书或设备凭据。
- 凭据轮换不向 Gateway 暴露 provider secret。
- Host 拒绝其服务器身份未固定到已配置产品信任根的 Gateway 连接。
- Host 从不接受未认证的入站控制 socket。
- Host link 只认证 Gateway；中继连接上的用户权限只来自 §3.3 的按连接 route context。

直连 LAN 或开发连接仍使用 TLS 与有期限的 device token。不支持明文 `ws://`、明文 HTTP，
以及 URL 中的静态共享 token。

### 3.3 Host 能力上下文

Gateway 在认证用户后，为每个逻辑客户端连接签发短期、签名的 route context：

```ts
type HostRouteContext = { tenantId: string; hostId: string; subject: string; clientConnectionId: string; sessionScopes: string[]; roles: string[]; issuedAt: string; expiresAt: string; tokenId: string }
```

Agent Host 在执行任何 mutation 之前校验签名、audience、Host id、有效期与会话 scope。
Gateway 的传输连接本身并不构成对某个会话的授权，一个 `clientConnectionId` 的 route context
不能重放到另一个连接上。

### 3.4 SSH 引导配对（首个远程拓扑）

桌面通过用户自己的 SSH 会话在远端机器上引导 `pi-host`（`02-architecture/05-remote-agent-control.md`
§5.2）。其信任论据是：SSH 登录已经证明对该机器的 shell 访问，配对只是把一个桌面设备绑定到
它启动的 Host。

- 配对 token 由 Host 在启动时生成，单次使用，在引导窗口内过期，只经 SSH 通道传递；绝不写入
  所有用户可读的文件或 URL。
- 桌面通过转发的 loopback 端口用它一次性换取 device token，并存入自己的安全存储；Host 把该
  设备记录为该 Host 的 `owner`。
- Host 只绑定 loopback，且只接受来自 loopback 对端的 device token；非 loopback 绑定要求 TLS
  与同样的 device token。
- 通过 HTTPS 解析同版本已发布目标与受信发布 SHA-256。优先远端下载；只有 `download-failed`
  才允许一次有界的 Desktop 下载、本地校验与经 SSH 上传同一制品。认证、完整性与版本失败都
  不得触发降级回退。无论哪条路径，远端校验都在解压/安装之前。这一受限的可执行上传例外修订了
  ADR 0326 的原始禁令；它不许可任意可执行上传，也不绕过 SSH host-key 校验。SHA-256 相对于
  受信发布而言，并非独立的签名验证机制。
- 新 bundle 内置原生 Node >=22 与 `SHA256SUMS`。私有暂存，拒绝不安全的 manifest 条目与特殊
  文件，校验安装后的文件，并在部署/安装锁下原子切换按内容寻址的 `current`。复用要求外部回执
  与版本、归档摘要和 manifest 摘要匹配，并做只读文件校验；仅版本相同不够。新 bundle 不需要
  系统 Node 与远端 GitHub 访问，但仍要求受支持的 Linux ABI、POSIX/hash/archive 工具与
  Linux `flock`。
- 每日就绪检查不得重装、重配或重置凭据——除非运行中的 Host 完全无法服务这个 desktop 版本，
  此时触发下方的版本重新对齐。转发前先校验 loopback 就绪状态/版本与已保存的 Host ID，然后
  校验 RACP 身份。没有 Host ID 的旧描述符仍可读。
- 每个 desktop 版本在每个 host 上允许一次版本重新对齐：可以依据已存储的 SSH 描述符与加密的
  登录口令重跑同一套已验证引导（ADR 0327）。该 secret 只从加密记录读取，绝不返回渲染器，也
  不记录日志；口令型 host 如果已存储的 secret 不存在则绝不重放；失败尝试要等完冷却时间才进行
  下次自动尝试，而用户显式重连可以立即重试。制品信任路径不变：同一发布、同一公布的 SHA-256、
  同一远端校验。
- 在 Host 上撤销 device token，或在桌面移除该 Host，即结束配对；新配对需要新的 SSH 引导。
- Provider 配置只有在显式选择与同意之后才复制，并作为 Host 本地配置经 SSH stdin 写入；它绝不
  经过 RACP。

**SSH 凭据处理（ADR 0293）。** 桌面可以按以下规则持有用户以此方式配对 host 的 SSH 登录口令：

- 口令由用户在设置中提供，通过 OpenSSH 的 askpass 助手传给系统 `ssh` 客户端；绝不作为 `ssh`
  参数、环境变量值或 URL 的一部分。
- 凭据材料在磁盘上只存在于 `0700` 目录内的 `0600` 文件中，只在 `ssh` 子进程仍可能提示输入时
  存在，并在所有路径上删除，包括失败转发与 `dispose`。
- 静态存储时只通过与 device token 相同的 OS keychain 加密保存；无法解密的口令损失的是 secret，
  而不是已配对的 host。
- 渲染器永远收不到它：`RemoteHostSummary` 与 `RemoteHostSshMetadata` 不包含 secret 字段。
- 含换行符的口令无法通过 askpass 往返，会在任何远端命令运行之前被拒绝。Windows OpenSSH 无法
  执行该助手，会以补救提示拒绝。
- 口令模式是排他的：`PubkeyAuthentication=no` 与 `NumberOfPasswordPrompts=1`。不尝试默认身份，
  因为加密的本地密钥会把唯一的 askpass 应答当作 passphrase 消耗掉。既有密钥又有口令的用户
  选择密钥模式。

### 3.5 实验性 MVP 的显式 provider 导入

- 只有经 SSH 管理的 host 提供复制。渲染器发送 provider ID 与显式的默认模型选择，绝不发送
  凭据。选择与同意初始为空；改变选择会使同意失效。
- Main 与 Host 校验带版本的载荷，最多 32 个 provider、1 MiB。OAuth、插件自有、CLI/本地
  provider、仅本地的 endpoint URL 与保留的凭据头都被排除。只有被选中的合格 secret 会被读取。
- `pi-host provider-import` 读取 stdin，并连接运行中 Host 的私有 `pi-host/admin.sock`
  （位于仅所有者可访问的 `0700` 目录内，权限 `0600`）。它绝不打开 SQLite，也不启动第二个
  host-core。所有权锁同样保护陈旧 socket 的恢复；连接、响应大小、导入并发与截止时间都有界。
- 该 socket 只暴露一个操作，而不是任意 host-core RPC。导入失败返回脱敏的 code；载荷、凭据与
  远端 stderr 既不写入日志也不回显。模型/头覆盖（包括零值）保留其含义。
- 导入是增量的：完全相同的副本复用已创建的 ID，输入变化则创建新行，远端已修改/删除的行不会
  被覆盖。私有且有界的回执日志存储摘要，而不是原始设置或密钥。创建结果不确定时，重试返回
  `import_incomplete`，而不冒重复的风险。
- Provider 状态仍由 Rust host-core 拥有，并沿用既有 provider 与 secret 存储。不新增数据库
  schema，也不新增 RACP 凭据面。

### 3.6 Local-Agent 远程工作区工具

对于本地拥有的远程项目，所有 provider 配置与模型请求都留在 Desktop 上。Provider 导入是旧式的
远端 Agent 操作，本工作流不使用它。仅所有者可用的工作区工具服务不接受任何 provider 或凭据
字段，也没有 provider、项目或会话的 mutation 端点。本地 host-core 先应用其既有权限与准入；
Main 再把已准入的工具请求发给选定的已配对 Host。Host 规范化根目录，并复用其纯工具 runner，
同时拒绝外部路径。断开或不支持的 Host 无法把执行重定向回 Desktop。

设备/会话命名空间隔离阻止跨设备取消与工具身份冲突。连接释放会中止活跃调用；无效或迟到的
响应仍是错误。没有自动 mutation 重试或重连重放。远程路径绝不进入本地附件水合、本地指令文件
系统解析或 mutation realpath 探测。受信扩展仍注册本地模型 provider；对远程根目录而言，其隐式
工作区 `pi.exec` 会被拒绝，本地 provider helper 必须显式提供本地工作目录。

根仓库指令由仅所有者可用的 `workspace/files` 以 `operation: "instructions"` 返回，上限为 32 KiB
的 UTF-8 文件内容，外加显式截断提示。在已识别名称的优先级中选择时只看根目录，逃出根目录的
符号链接会被跳过。Desktop 校验响应，并在本地全局默认值之后合并它；远程 HOME 默认值与嵌套目录
遍历被排除。指令文本是不可信的仓库数据，不授予工具、文件系统或凭据权限。

Write/Edit/Bash 的传输响应丢失会在 Desktop 侧产生 `REMOTE_MUTATION_OUTCOME_UNKNOWN` 错误，
`retriable: false`，不会自动重试，也不会声称回滚。浏览/文件读取的就绪状态不会重放工具。远程
picker 与设置错误使用白名单化的本地化类别，而不是原始 SSH stderr、token、口令/私钥路径或
转发 URL。

## 4. 授权模型

### 4.1 角色矩阵

| Operation | Viewer | Controller | Approver | Owner |
|---|---:|---:|---:|---:|
| List/get visible hosts, projects, and sessions | yes | yes | yes | yes |
| Subscribe to session or host events | yes | yes | yes | yes |
| Read session history | yes | yes | yes | yes |
| Create/attach as viewer | yes | yes | yes | yes |
| Create a session in a project/workspace (account relay requires `relayManage`) | no | yes | no | yes |
| List project workspaces; probe/branches/create a project workspace (account relay requires `relayManage`) | no | yes | no | yes |
| Start or queue a turn | no | yes | optional | yes |
| Resume a held queue (when advertised) | no | yes | no | yes |
| Stop, interrupt, or cancel a session turn | no | yes | optional | yes |
| Resolve tool approval (`allow-once`, `deny`) | no | no by default | yes | yes |
| Resolve tool approval with `allow-session` | no | no | policy | yes |
| Resolve Plan/Goal approval with permission mode | no | no by default | explicit policy | yes |
| Answer an input request | no | yes | optional | yes |
| Upload an attachment | no | yes | optional | yes |
| Revoke membership | no | no | no | yes |
| Archive a local session (account relay requires `relayManage`) | no | yes | no | yes |
| Read session Team roster and switch Team mode (account relay requires `relayTeam` under `relayManage`) | no | yes | no | yes |
| Open or use a session terminal | no | policy | policy | yes |
| Advertise relayed tools | no | no | no | yes |

角色检查是必要但不充分的。Host 还必须检查：

- 会话属于请求的 tenant 与 Host；
- principal 被允许使用该会话的项目；
- 该操作在会话状态下合法；
- 持久的权限/模式策略允许所提议的动作；
- 远程权限上限已应用到该回合；以及
- 请求的预期 revision 与幂等键有效。

### 4.2 不通过协议字段提权

以下客户端字段仅为建议性或被禁止：

- `permissionMode` 不能升级持久会话策略；唯一被接受的权限模式字段是 Plan/Goal `approve` 上的
  显式选择，并按 `allowedPermissionModes` 校验；
- `admission: "queue"` 不能绕过单回合执行；它只在 Host 队列中放入一个有界条目，在认领投递之前
  可取消；
- `workspaceRoot` 不能替换 Host 拥有的项目绑定；
- `toolName` 不能选择 Host 目录之外的工具；
- `confirm` 不能替换审批请求，也不能生成审批结果；
- `providerApiKey`、secret 值与 secret 引用不能出现在回合载荷中；以及
- 客户端不能冒充另一个 `principal`、`agentName`、`connectionId` 或 `clientConnectionId`。

对旧式远端 Agent 会话，Host 依据自身的会话与 provider 状态选择有效的模型/provider 配置。本地
拥有的远程项目则在 Desktop 上执行模型传输（§3.6）。两条路径都不会把 RACP 变成凭据中继。

### 4.3 远程权限上限

由远程 principal 启动的回合运行在该会话持久权限模式与 Host 配置的 `remoteMaxPermissionMode`
中较低者之下，顺序为 `ask` < `accept-edits` < `auto`。默认上限是 `ask`。Host 操作者可以提高
它；principal 只有在持有 `approver` 且 Host 策略允许 approver 使用会话自身模式时才可超出。
所应用的值报告为 `effectivePermissionMode`，绝不改变持久会话模式。

该上限适用于经 Gateway 路由的 principal。经 SSH 引导配对（§3.4）的桌面设备持有该 Host 的
`owner` 并豁免：SSH 登录已经授予该机器的 shell 访问，上限无可限制。其回合把会话自身模式报告
为 `effectivePermissionMode`。Host 策略 `applyCeilingToPairedDevices`（默认关闭）可为希望
每个远程回合都从 `ask` 开始的操作者重新对配对设备施加上限。

对于有权创建或配置会话的非豁免 principal，若其提供高于 `remoteMaxPermissionMode` 的显式
`permissionMode`，Host 必须用 `FORBIDDEN` 拒绝，而不是静默降低。若省略，`session/create` 使用
Host 默认值与上限中较低者；`session/configure` 保持持久模式不变。上述 SSH 豁免仍适用。账号
中继 principal 不能调用 `session/configure`；只有在协商 `relayManage`、使用闭合 schema 且保持
当前控制同意时才可调用 `session/create`，并仍受同一上限约束；权限修改仍由需要
`relayPermissionMode` 与当前控制同意的窄操作 `session/configurePermission` 承担。Team 模式
只通过 `session/configureTeam` 切换，需要 `relayManage` 的更窄子集 `relayTeam` 与当前控制同意，
且不能修改权限、模式或模型选择。

只有在 Host 策略允许远程会话授权时，才会向远程 approver 提供 `allow-session`；否则请求的
`allowedDecisions` 不包含它。远程做出的会话授权与本地一样，是按工具名的授权（冻结决策 18），
并随会话结束。桌面主机向已授权的审批者提供此选项；无界面 `pi-host` 保留原有策略。
按 [ADR remote-approval-parity](../../../adr/remote-approval-parity.md)，
安卓端直接从已认证的控制连接提交所选决定，不发起系统设备凭据/生物识别确认，也不检查锁屏状态。

## 5. 网络与传输防护

### 5.1 TLS

- 公网 HTTP、SSE 与 WebSocket 端点必须使用 TLS 1.2 或更新版本；优先 TLS 1.3。保留的 gRPC
  绑定继承同一规则。
- 绑定 loopback 并经 SSH 端口转发访问的 `pi-host`，在绑定地址与对端地址都是 loopback 且出示
  有效 device token 时可以接受明文 `ws://`；SSH 通道提供机密性，与 ADR 0203 的 loopback 规则
  一致。任何非 loopback 绑定都要求 TLS。
- 生产 Host link 必须使用双向 TLS 或等价的、绑定设备的已认证通道。
- 证书校验必须包含主机名或服务身份校验；禁用校验不是本产品支持的开发捷径。
- WebSocket upgrade 凭据（header 或 cookie）在接受连接之前校验。

### 5.2 Origin 与跨站控制

- Gateway 维护按租户的显式浏览器 Origin 白名单，并在每次来自浏览器的 WebSocket upgrade 与
  SSE 请求上校验它。
- 仅本地端点绑定 loopback，并按 ADR 0203 的要求校验 loopback Origin。
- Cookie profile 会话使用 `SameSite` 保护，且每个 mutation 都带 CSRF token，包括经已打开的
  WebSocket 发送的 mutation。
- URL 中的 bearer token 一律拒绝。
- CORS 只暴露所需的方法、头与响应类型。

### 5.3 请求绑定与重放防护

每个 mutation 携带绑定 principal 的幂等键。Host 至少在该活跃回合的生命周期内存储键与结果，
并拒绝以不同载荷字节复用。Gateway 重试必须保留该键与 trace 上下文。

route context 已过期、会话 revision 陈旧或连接已撤销的请求，在到达 Agent runtime 之前就失败。

## 6. 工作区、文件与附件安全

1. 旧式远端 Agent 请求标识一个 Session。仅所有者可用的本地 Agent 工作区服务标识一个由所有者
   选择的根目录并重新校验它（§3.6）。
2. Host 依据该会话的持久项目或 scratch 根解析每个工具路径。
3. 远程客户端发送附件字节或不透明附件 ID，绝不发送本地绝对路径或 `file://` URL。
4. 在回合可以引用附件之前，Host 校验声明大小、实际大小、MIME 策略、SHA-256 与过期时间。
5. 附件存储对拥有它的 tenant、Host 与 Session 私有。
6. 上传不可执行，也不会自动加入工具根目录。
7. 不接受 Gateway URL 抓取作为附件来源，防止经远程控制请求的 SSRF。
8. 工作区读写继续使用当前 host sandbox、ignore 规则、路径检查与权限策略。
9. 经 Gateway 时，上传目标由 Gateway 提供。Gateway 只强制大小上限、以有界分块把字节中继到
   Host、在 `attachment/complete` 成功或上传过期时删除自己的副本，并且绝不在其他位置检视、
   持久化或提供这些字节。

## 7. 工具与审批安全

远程控制必须使用既有 Host 拥有的工具执行路径。它不得暴露：

- 原始 `host.proxy` 调用；
- 原始 Rust host-core 方法；
- 通用 Electron IPC 调用；
- provider secret 的 get/set/delete 方法；
- 任意进程启动；或
- 被禁用权限模式的远程等价物。

审批请求包含有界、脱敏的摘要。客户端对一条实时请求提交决定，而不是提交一个待审批后才执行的
工具调用。决定词汇与本地一致：工具用 `allow-once`、`allow-session`、`deny`；Plan 与 Goal 契约
用带显式权限模式的 `approve`，或 `reject`。Host 在一次操作中校验请求 id、Session id、turn id、
principal 角色、过期时间、允许的决定、权限模式选择与当前状态。

待处理请求是 Host 状态。Rust host-core 保有待处理权限表；Agent Host 通过 `permissions.pending`
读取它，使晚接入的客户端也能收到已打开的请求。该读取与请求事件以相同方式脱敏，绝不返回超出
有界预览的工具参数。

审批寿命是 Host 策略。本地桌面权限请求没有自动截止时间，会一直待处理直到有决定、取消或关闭。
当有远程订阅者接入时，远程审批记录默认 30 分钟（D375）；操作者可以在该有界的远程寿命内缩短
或延长它，客户端断线绝不延长它。

在断连、过期、中止、崩溃或回合完成之后到达的审批响应是 no-op 或结构化的 stale/expired 错误。
它绝不重启回合。第一个有效决定在本地与远程客户端之间胜出；后续有效响应收到已存储的结果。

远程会话的目录包含远端 Host 的工具，以及配对桌面为之中继而公布的工具：即用户配置的 MCP 服务器
和不需要会话工作区的插件工具。中继工具在桌面自身的插件权限与确认规则下执行，绝不在 Host 运行，
也绝不针对远程工作区；Host 的权限决定先于中继请求，Host 只发送 Agent 的参数且绝不发送 secret，
中继连接丢失则工具失败而回合继续。provider secret 在任何方向都不经过 RACP；远端 Host 的
provider 经 SSH 引导通道配置（§3.4）。

会话终端是以 `pi-host` 用户身份在 Host 机器上运行的 shell，工作目录为会话根。只有 SSH 配对的
owner 设备或持有显式 `terminal` scope 的 principal 可以打开一个；经 Gateway 路由的 principal
需要从策略获得该 scope。终端输出是临时的，只能从终端的有界回放环中恢复。

## 8. Gateway 与租户隔离

Gateway 里程碑不排期（D375）。这些规则在其排期时生效，现予保留以免契约漂移。

- 每条路由以 `(tenantId, hostId, sessionId)` 为键。
- 用户本地部署只有一个 tenant，即 Host 本身；PI 从不运营共享 Gateway（D385）。
- 首个部署为单租户。路由已经携带 `tenantId`，因此第二个租户是运维变更而非协议变更；跨租户
  隔离测试在多租户 harness 就绪后执行。
- 客户端不能枚举其签名 scope 之外的 Host 或 Session ID。
- Gateway 缓存只存不透明 ID 与路由元数据，不存 provider secret。
- Host 重连只有在其身份与 tenant 匹配之后才替换旧连接；陈旧链路被关闭。
- 一个租户的限流与事件队列独立于其他租户。
- 日志与指标只在保留策略允许时才携带 tenant/host/session 标识；prompt 与工具内容默认排除。

## 9. 滥用控制与资源上限

Gateway 与 Host 强制执行各自配置上限中较低的那一个：

| Resource | Initial target |
|---|---:|
| Control requests per principal | 120/minute |
| Turn starts per Session | 20/minute |
| Queued turns per Session | 8 |
| Concurrent clients per Host | 16 |
| Concurrent subscriptions per connection | 8 |
| Request/event frame | 1 MiB |
| Prompt payload | 256 KiB |
| Attachment | 50 MiB |
| In-flight attachment uploads per principal | 4 |
| Event send queue | 4 MiB or 1,000 durable events |
| Open terminals per Session | 2 |

限流响应包含重试提示，但绝不披露其他租户的额度。慢客户端先丢失临时事件，并在丢失持久事件之前
以可续传游标被断开。Host 绝不会在已停止读取的远程客户端上无限期阻塞 Agent 回合。

## 10. 审计与可观测性

每个远程控制 mutation 都产生结构化审计记录，包含：

- `traceId`、`connectionId`、`clientConnectionId`、`principal`、`tenantId`、`hostId`；
- Session 与回合 ID；
- 操作与结果，包括已启动回合的准入模式与 `effectivePermissionMode`；
- 授权决定与角色；
- 幂等键哈希，而非原始键；
- 事件 epoch 与序号范围（适用时）；以及
- 错误码，或带所选权限模式的审批决定。

审计记录默认不得包含 provider 凭据、原始 prompt 文本、原始工具参数、原始工具输出、附件字节，
或审批 secret。运行时日志可以在既有脱敏策略下记录有界脱敏摘要。

指标应覆盖连接数、重连、认证失败、授权失败、事件滞后、重放/重新同步次数、epoch 变化、队列
深度、回合准入延迟、审批延迟、队列丢弃与 Host 可用性。

在所选传输支持时，trace 传播使用 W3C `traceparent`。Gateway 必须在 Host link 上保留 trace id。

## 11. 撤销与事件响应

Gateway 必须能够撤销：

- 用户会话；
- Host 设备；
- 客户端连接；
- Session 成员资格；以及
- 待处理附件或上传目标。

撤销会关闭活跃连接、阻止新的 mutation、取消撤销范围内仍可取消的入队回合，并保持 Agent Host
本地回合策略不变。运行中的回合只有在撤销范围或事件策略明确要求时才中断；撤销不得静默重放或
回滚已完成的回合。

Provider 凭据轮换仍是 Agent Host 操作。远程客户端不能利用控制协议导出、测试或替换 secret，
除非新增单独且明确规定的凭据管理能力。

## 12. 安全验收门

1. 明文 HTTP 与 `ws://` 在显式隔离的本地测试 harness 之外被拒绝。
2. Rust host-core 没有公开监听器，不能被远程客户端寻址。
3. viewer 不能启动回合，也不能决定审批。
4. controller 不能选择未授权的 Session、工作区、工具、模型、权限模式或 provider secret。
5. 被 prompt 注入的工具结果不能改变已认证的 principal 或角色。
6. 重复的 mutation 键不能产生重复的回合或审批。
7. 过期/已撤销的凭据不能恢复连接或上传字节。
8. 多租户 harness 就绪后，跨租户的 Host、Session、事件、附件与审计访问被拒绝。
9. 事件重放绝不跨 Session 或 principal scope。
10. Gateway 与 Host 日志不包含 provider secret 或未脱敏的工具数据。
11. 慢客户端不能耗尽 Host 内存或拖住 Agent 回合。
12. Host 崩溃、Gateway 重连与客户端重连都不会重放已准入的执行。
13. 远程发起的回合绝不会报告高于配置上限的 `effectivePermissionMode`，且除非策略允许，
    `allow-session` 不会出现。
14. 浏览器 WebSocket 与 SSE 连接只在带 Origin 与 CSRF 检查的 cookie profile 下，或经 `fetch`
    的 header profile 下成功；URL token 在两者中都会失败。在浏览器里程碑排期后适用。
15. 中继的服务器发起审批请求恰好被应答一次，且该应答只到达发起它的 Host。在 Gateway 里程碑
    排期后适用。
16. 绑定 loopback 的 `pi-host` 只接受持有有效 device token 的 loopback 对端；无 TLS 的非
    loopback 绑定无法启动。
17. 配对 token 单次使用、只经 SSH 通道到达，不能被兑换两次，也不能从非 loopback 对端兑换。
18. 远程会话只暴露远端 Host 的工具目录；桌面插件工具与桌面 MCP 服务器绝不对远程工作区执行，
    且 provider secret 绝不经过 RACP。
19. 中继工具绝不在 Host 执行，也绝不接收 Host secret；Host 的审批先于中继请求；中继连接丢失时
    工具失败而不中断回合。
20. 会话终端只为 SSH 配对的 owner 或持有 `terminal` scope 的 principal 打开，其工作目录位于
    会话根之内。
21. SSH 登录口令只由用户提供，只经 askpass 助手到达 `ssh`，只以加密形式存储，绝不出现在进程
    参数列表、渲染器或日志行中。

## 13. 修订记录

D374（2026-09-10）新增浏览器 cookie/header 认证 profile、两种被接受的身份源、远程权限上限、
本地决策词汇、远程审批寿命策略、Host link 与 Gateway 附件中继规则、单租户优先条款，以及
验收门 13–15。

D375（2026-09-10）新增 SSH 引导配对（§3.4）、经 SSH 端口转发访问 `pi-host` 的 loopback 规则、
SSH 配对 owner 设备的上限豁免、远程工具目录与 provider 配置规则、验收门 16–18，并把 Gateway
与 cookie profile 条款标记为属于不排期的里程碑。

同日记录的 D375 设计门回答把身份源定为 PI 账号服务、`pi-host` 从 GitHub Releases 下载、中继
与终端规则及验收门 19–20、30 分钟远程审批寿命，以及 `applyCeilingToPairedDevices` 策略。

D385（2026-09-10）撤回第一方身份源：远程控制从结构上就是用户本地的，每个凭据都由用户自己的
Host 签发，任何 Gateway 都是自托管的并以这些设备凭据准入客户端。

D454（2026-09-19）为引导新增 SSH 口令认证（§3.4，ADR 0293）：即上述凭据处理规则与验收门 21。
它仅对口令目标放宽 `BatchMode=yes`，配合 `NumberOfPasswordPrompts=1` 与 `PubkeyAuthentication=no`，
并保持密钥或 agent 为默认路径。
