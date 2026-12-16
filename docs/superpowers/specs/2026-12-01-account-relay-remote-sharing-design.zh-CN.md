# 账号中继与远程会话共享设计

> **Control authorization update ([ADR 0354](../../adr/0354-account-relay-control-consent.md)).**
> This supersedes the Android scan or code-entry steps (A-02/A-03) and any
> assumption that account trust grants mutual control. After same-account sign-in,
> pending Android automatically displays six digits. A Desktop controller can
> also display a code. Enter it and confirm locally on the target Desktop only.
> Consent is one-way and Host-specific. Existing account-trust pairing remains
> separate. The self-hosted relay matches the code; it is not an end-to-end key.
> The remote session channel described below remains a design target.

- 状态：提案，第 2 版，2026-12-01。§1.4 的第 1 至 3 条已由维护者确认，第 4、5 条待确认。尚未实现，本文不包含任何代码改动。
- 范围：可自托管的账号中继服务 `pi-relay`；客户端的远程共享开关；同一账号下的设备互相远程使用会话；API 密钥同步。
- 依据：2026-12-01 的 `main` 代码。文中 `路径:行号` 指向当时的仓库文件；同一处后面单独写的 `:行号` 沿用前面最近的文件。
- 语言：按仓库惯例，规范类文档以英文原文为准。本文先以中文提交；之后补英文原文 `2026-12-01-account-relay-remote-sharing-design.md`，届时本文改为其中文版。

**与旧稿的关系。** 本文取代一份未入库的英文初稿。旧稿评审指出的问题在本文中的处理：

- 中继是唯一信任根，与 Vault 的端到端加密承诺矛盾 → 设备信任链加端到端通道，中继不是信任根（§5.1、§8、§9.4）。
- 与 ADR 0205 D385、隐私政策冲突 → 中继由用户自己运营（已确认），逐条写明要修订的已有决定（§3）。
- 中继要解析内层 RACP → 中继只做连接级检查，慢客户端处理移到 Host（§9.4、§9.11）。
- 排队暂扣按整个会话生效 → 撤回同意时取消条目，放行只走显式操作（§9.8、§9.9）。
- 配置同步传输的进程归属不清 → 传输留在 Rust host-core，Main 只负责令牌和设备密钥（§10.2）。
- 账号模块放在 Electron Main，与 headless Host 冲突 → 放进共享包 `packages/relay-client`（§11.1）。

**第 2 版的改动。** 第 1 版交给两位审查员独立审查：一位核对代码引用与可行性，一位审查安全协议与章节一致性。本版据此修订：

- 安全：所有签名按用途加前缀（附录 D）；配对时两端核对设备指纹（§8.5）；用恢复密钥加入后必须先复核设备列表（§8.6）；更换恢复密钥、撤销保险库权限都触发轮换（§8.6、§10.6）；被盗设备无法阻止自己被移除（§8.2、§8.7）；移除设备有回执，中继扣留信任链更新时用户能看到（§8.7）；`bye` 有确认（§9.8）；保险库加回滚检查（§10.2）；轮换先写好新库再发布（§10.6）。
- 与代码对齐：本机立即发送也经 Agent Host 接纳，符合 ADR 0205 D374 第 6 条（§9.7）；远程不能用 `session/create` 抬高权限模式（§12 第 3 条）；配置同步引擎要改的地方单独列出（§10.2）；队列放行、幂等、慢客户端的现状按代码改正（§2.2）；改正了 15 处行号或说法。

## 0. 一页结论

1. 新增一个中转服务 `pi-relay`，由用户自己部署和运营，负责账号登录、设备目录、配对信箱、连接转发和密文存储。它不运行 Agent，不保存会话内容。
2. 会话始终在拥有它的设备上执行。别的设备只是远程查看和操作；模型调用、工具执行、文件都留在原设备上。
3. 中继不是信任根。一台设备是不是“我的设备”，由已信任设备签名的设备信任链决定，每台设备在本地校验，不看中继的数据库。设备之间用设备密钥做 Noise 端到端握手，中继只转发密文。中继被攻破，后果是拒绝服务、元数据泄露、信任链更新被拖延；它不能伪造设备、在设备上执行命令、读到会话内容或 API 密钥。
4. 登录不等于信任。账号口令只能让设备连上中继。首台设备登录即可信；之后的设备要在一台已信任设备上确认一次配对码并核对设备指纹，或者用恢复密钥加入，才能远程控制、拿到同步的 API 密钥。
5. API 密钥同步复用 host-core 现有的配置同步引擎（加密、三路合并、冲突处理），存储从 S3 换成中继的对象存储，vault key 按设备包装。引擎要改几处：无口令的 vault 头部、独立的配置命名空间、回滚检查（§10.2）。
6. 尽量复用现有部件：RACP 协议、Agent Host、Desktop 远程客户端。Desktop 新增一个不监听端口的 RACP Host；本机立即发送改为也经 Agent Host 接纳，符合 ADR 0205 D374 第 6 条。
7. 发布前要先修 Host 侧的现有缺陷，见 §12。其中远程 turn 的权限上限没有在工具准入处生效、吊销设备不会断开已建立的连接这两条与账号方案无关，可以先单独修复发布。
8. §1.4 的第 1 至 3 条已由维护者确认：中继由用户自己运营；会话在拥有它的设备上执行；新设备要在已信任设备上确认配对码并核对指纹，或者用恢复密钥加入，才算已信任。第 4、5 条（远程 turn 的默认权限上限、远程审批）仍是本文默认值，待确认。

## 1. 需求与理解

### 1.1 原始需求

> 给我创建一个服务端程序，这个程序相当于一个中转服务，登录账号才能使用，在客户端设置里有个按钮，能开启远程共享模式，只要登录账号开启这个共享模式的所有客户端都能共享其他客户端的会话，能远程使用任意一端的会话，会话都在远程跑，登录后，api密钥可以同步使用。

### 1.2 逐句对照

| 原话 | 本文的理解 | 落在 |
|---|---|---|
| 服务端程序，相当于中转服务 | 独立应用 `apps/relay-server`，负责账号、设备目录、配对信箱、连接转发、密文存储；不运行 Agent，不存会话 | §6 |
| 登录账号才能使用 | 除健康检查外，中继的接口都要登录；账号默认由管理员邀请开通 | §7 |
| 客户端设置里有个按钮，开启远程共享 | 设置里新增“账号与远程共享”页，远程共享开关默认关闭 | §9.1、§11.5 |
| 登录且开启共享的客户端都能共享其他客户端的会话 | 同一账号下已信任、已开启共享的设备互相可见，对称共享。新设备要先配对一次才算已信任（§1.4 第 3 条） | §8、§9.1、§9.2 |
| 能远程使用任意一端的会话 | 列出、查看、订阅、发消息、排队、停止、回答提问、审批工具调用；删除会话、远程终端等少数操作只能在本机做 | §9.5、§9.6 |
| 会话都在远程跑 | 会话在拥有它的设备上执行；“远程使用”是远程操作那台设备 | §1.3 |
| 登录后 API 密钥可以同步使用 | 账号保险库端到端加密同步 provider 配置和 API 密钥；首台设备登录后即可用，之后的设备在配对后自动同步 | §10 |

### 1.3 “会话都在远程跑”的两种理解

- **理解 A（已确认）**：会话在拥有它的设备上执行。设备 B 使用设备 A 的会话时，B 只发指令、收事件；模型调用、工具执行、文件读写都发生在 A，A 的密钥和文件不离开 A。这与仓库现有的 remote-Agent 模式一致。
- **理解 B（不采用）**：会话在服务端执行。服务端要持有模型密钥、执行工具，等于做一个云端 Agent。这与项目“本地执行、密钥不出本机”的边界和 ADR 0205 冲突，也超出中转服务的范围。需要的话应另起设计。

### 1.4 关键决定

第 1 至 5 条已确认（2026-12-01；第 5 条默认远程审批见 ADR remote-session-approvals）。

| # | 问题 | 决定 | 另一个选项与代价 |
|---|---|---|---|
| 1 | 中继由谁运营 | 用户自托管：一个 Docker 镜像，部署在自己的服务器上；一个中继可以容纳多个互相隔离的账号 | 项目方托管一个公共中继：要推翻 ADR 0205 D385，重写隐私政策，承担运营、合规和滥用处理。不采用 |
| 2 | “会话在远程跑”的含义 | 理解 A，见 §1.3 | 理解 B：另起设计 |
| 3 | 新设备登录后能否直接远程控制、拿到同步的密钥 | 首台设备登录即可信。之后的设备要在一台已信任设备上确认一次配对码并核对设备指纹（或输入恢复密钥），确认后才能远程控制，并自动同步 API 密钥 | 只凭账号口令就放行：更省事，但口令一旦泄露，攻击者就能在所有开了共享的设备上执行命令；如果再用口令派生 vault key，中继数据库泄露后还能离线猜口令解开保险库 |
| 4 | 远程发起的 turn 默认权限上限 | `ask`：写文件、执行命令都要审批。本机可以放宽到 `accept-edits` 或 `auto` | 默认 `auto`：更顺手，但远程设备被盗时损失更大 |
| 5 | 远程设备能否审批工具调用 | 能，且默认允许；本机可以勾选“只允许本机审批”限制为本机。代价是远程设备可以批准自己发起的 turn 里的工具调用（§9.5） | 默认只允许本机审批：更安全，但远程使用时每次审批都要回到本机（已改为显式开启） |

其余较小的待定问题见 §19。

## 2. 现状调查

### 2.1 可以直接复用的能力

| 能力 | 证据 | 在本设计中的用法 |
|---|---|---|
| RACP 服务端可以接任意传输 | `RacpServer.accept(auth, transport)`（`packages/racp/src/server.ts:208`）只依赖一个四个方法的传输接口（`:41`）。认证结果只有 `device`、`pairing` 两种（`packages/racp/src/auth.ts:127`） | 新增 `account-device` 认证结果；端到端通道包装成传输，握手成功后交给 `accept()` |
| RACP 客户端可以替换传输 | `ClientTransport`（`packages/racp/src/client.ts:26`）由一个无参数的工厂创建（`:35`）。断线重连要调用方显式开启（`:57`），Desktop 已经开启（`apps/desktop/electron/main/bootstrap/remote-hosts.ts:188`） | 使用方侧用中继端到端传输替换 WebSocket，重连逻辑不用改 |
| Agent Host 是会话权威 | 排队记录带发起方、有效权限模式和幂等键（`packages/agent-host/src/ports.ts:79`），持久化在 `turn_queue` 表（`crates/host-core/src/db/schema.rs:151`）。运行中 turn 的发起方字段是可选的，只在同一进程内接纳时赋值（`packages/agent-host/src/agent-host.ts:144`） | 远程发起的工作可以按设备取消；要补投递时回填和批量取消（§12 第 5 条） |
| 一个会话只有一个运行中 turn | host-core 的 `begin_turn` 遇到运行中 turn 返回 `AGENT_BUSY`（`crates/host-core/src/sessions.rs:3933`） | 作为兜底；接纳统一由 Agent Host 做（§9.7） |
| Desktop 已有远程会话客户端 | 远程会话 id 是 `remote:<hostKey>:<hostSessionId>`，`hostKey` 不能含冒号（`packages/shared/src/remote-session-id.ts:18`）；`RemoteHostTransport` 目前是 `"direct" \| "ssh"`（`packages/shared/src/types/remote-host.ts:24`） | 中继发现的 Host 接入同一套远程 backend，新增 `"relay"` |
| Desktop 内嵌 Agent Host 是既定方向 | 架构规范的第一阶段就由 Electron Main 承载 Agent Host（`docs/spec/02-architecture/05-remote-agent-control.md:120`） | Desktop 作为 Host 时复用同一个 Agent Host 实例 |
| 角色与远程权限上限已有定义 | 操作与角色的对应表（`packages/shared/src/racp.ts:629`）；默认策略的上限为 `ask`（`:573`）；上限计算见 `:886` | 远程设备拿 viewer、controller、approver，不拿 owner |
| 持久事件的慢订阅方已有处理 | 订阅方不确认持久事件时，Host 以 `CLIENT_TOO_SLOW` 关闭订阅（`packages/agent-host/src/event-log.ts:143`、`:250`） | 中继看不到事件类型，其余慢客户端处理在 Host 侧补齐（§9.11） |
| 配置同步引擎的传输接口很窄 | `S3Transport` 只有 `get`、`put_if_none`、`put_if_match`、`delete`、`probe`（`crates/host-core/src/config_sync/transport.rs:252`），由 `configured_transport` 选出（`crates/host-core/src/config_sync/connection.rs:143`）；远端对象都在 `vault/{vault_id}/` 前缀下（`crates/host-core/src/config_sync/engine_remote.rs:9`） | 抽出 trait，新增中继传输；加密、合并、冲突处理复用。引擎本身也要改几处（§10.2） |
| API 密钥默认不导出 | provider 的密钥只在 `include_secrets` 为真时写进快照（`crates/host-core/src/config_sync/domains_capture.rs:667`）；`credentials` 类别默认不勾选（`crates/host-core/src/config_sync/domains.rs:331`） | 对应“同步 API 密钥”开关。两个开关怎么对应，P5 实现前核实 |
| 本地凭据的加密存储 | 远程主机注册表用 `safeStorage` 加密保存 token（`packages/shared/src/types/remote-host.ts:83`） | Desktop 的设备私钥、中继令牌照此存放 |
| 中继分帧已有约定 | 规范的 Host link 中继配置（`docs/spec/03-runtime/19-remote-agent-control-protocol.md:1174`）规定中继不得改写、重排消息（`:1207`） | 复用多路复用和按逻辑连接隔离的规则；授权来源和可见性不同（§9.4） |

### 2.2 必须补的缺口

1. **Desktop 还不是 RACP Host。** 全仓库只有 pi-host 创建 `RacpServer`（`apps/pi-host/src/app.ts:257`）。Desktop 只内嵌了 Agent Host，本机主体是已配对的 owner（`apps/desktop/electron/main/agent-host-bridge.ts:68`）。要让别的设备使用 Desktop 的会话，需要给 Desktop 组装一个 `RacpServer`，并实现完整的 `RacpHostOperations`（`packages/racp/src/host-operations.ts:89`）。见 §11.3。
2. **本机立即发送绕过 Agent Host。** 渲染进程的立即发送经 `agentPrompt` IPC 直接调用 host-core 的 `session.beginTurn`（`apps/desktop/electron/main/ipc/agent-ipc.ts:340`）；只有排队发送经过 Agent Host。远程 turn 刚接纳、本机又立即发送时，后到的一方收到 `AGENT_BUSY`。Agent Host 的投递失败分支读的是 `error.code`，而 Main 抛错用的是 `errorCode` 字段，所以 `AGENT_BUSY` 识别不出来，条目被标成失败。ADR 0205 D374 第 6 条（`docs/adr/0205-remote-agent-control-boundary.md:151`）本来就要求本机也共用 Host 队列。见 §9.7、§12 第 8 条。
3. **远程权限上限没有端到端生效。** 有两条路径：
   - Desktop：bridge 把算出的有效模式作为覆盖值传给 `agentPrompt`（`apps/desktop/electron/main/agent-host-bridge.ts:136`），Main 直接调用 host-core 的 `session.beginTurn`，不带上限；sidecar 收到覆盖值后直接丢弃（`packages/agent-runtime/src/sidecar.ts:578`），工具审批仍按会话保存的模式判断。
   - pi-host：`RuntimeService.beginTurn` 根本不接收上限参数（`packages/host-runtime/src/runtime-service.ts:525`）。

   不修的话，`auto` 会话里上限为 `ask` 的远程 turn 会自动写文件、执行命令。另外，bridge 构造 Agent Host 时没有传入策略（`apps/desktop/electron/main/agent-host-bridge.ts:266`），`RacpServer` 又另有一份策略选项（`packages/racp/src/server.ts:57`），会出现两处策略来源。见 §12 第 1 条、第 10 条。
4. **设备 token 主体默认豁免上限。** 设备 token 认证出的主体都标记为已配对（`packages/racp/src/auth.ts:164`），默认策略对已配对设备不套上限（`packages/shared/src/racp.ts:573`、`:886`）。新的账号设备主体必须标为未配对。见 §9.5。
5. **吊销不会断开已建立的连接。** `revokedAt` 只在认证时检查（`packages/racp/src/auth.ts:156`）；`RacpServer` 没有按主体关闭连接的接口。见 §12 第 2 条。
6. **远程可以抬高会话的持久权限模式。** `session/create` 和 `session/configure` 的参数都带权限模式（`packages/racp/src/operations.ts:87`、`:95`），两者都是 controller 操作（`packages/shared/src/racp.ts:636`）。远程以 `auto` 新建或配置会话后，本机之后在这个会话里发的 turn 会无人值守地执行。见 §12 第 3 条。
7. **队列暂扣按整个会话生效，放行入口太多。** Host 重启后恢复的队列整体暂扣（`packages/agent-host/src/turn-queue.ts:50`）。不带角色的 attach 取最高角色（`packages/agent-host/src/agent-host.ts:419`），角色排序是 owner、controller、approver、viewer（`:1523`），所以账号设备的 attach 会按 controller 放行（`:423`）。“提前”、“重排”之后也会无条件放行（`:761`）。Desktop 远程客户端订阅会话时会自动 attach（`apps/desktop/electron/main/remote/remote-host-connection.ts:134`），这并不代表有人在场。见 §9.9。
8. **幂等只在 Host 进程内有效。** 幂等表在内存里，最多 2000 条（`packages/agent-host/src/agent-host.ts:169`）。Host 重启后，只有仍在队列里、带幂等键的条目受部分唯一索引保护（`crates/host-core/src/db/schema.rs:168`）。见 §9.10。
9. **配置同步不是“只换传输”。** `VaultHeader` 的口令派生参数是必填的（`crates/host-core/src/config_sync/crypto.rs:35`），解锁靠口令派生密钥（`:93`）；vault key 存在 `secret:config-sync:{vault_id}:vault-key`（`crates/host-core/src/config_sync/engine.rs:379`）；连接配置只有一份；传输错误码里没有鉴权失败；设置页只认 S3（`apps/desktop/src/components/settings/ConfigSyncPage.tsx:409`）。另外，远端头部只做结构校验（`crates/host-core/src/config_sync/engine_remote.rs:103`），协调器只在远端头部缺失时拒绝（`crates/host-core/src/config_sync/coordinator.rs:101`），恶意中继可以回滚到旧版本。见 §10.2。
10. **字节积压没有信号。** 传输接口的 `send` 没有返回值（`packages/racp/src/server.ts:41`），临时事件也不计入确认窗口。端到端传输在信用窗口用完后无处施加背压。见 §9.11、§12 第 9 条。
11. **远程会话的能力不完整。** Desktop 远程 backend 拒绝修改模型、思考档位和快速模式（`apps/desktop/electron/main/remote/remote-backend.ts:332`），拒绝附件（`:172`）、team 模式的计划交接（`:210`）和计划审批里的 `targetModel`（`:415`），不支持插话。这影响“远程使用任意一端会话”的完整度，列入 P6（§16）。

## 3. 与已有决定的关系

ADR 0205 是远程控制的边界决定。本设计改动其中几条，需要一份新 ADR 逐条写明。按变更清单（`docs/spec/06-delivery/05-change-checklist.md:109`），架构边界变化要写 ADR，冻结决定受影响要升基线。

| 已有决定 | 内容 | 本设计 |
|---|---|---|
| D385（`docs/adr/0205-remote-agent-control-boundary.md:249`） | 远程控制必须“用户本地化”：路径上不能有项目方运营的身份、账号或中继；Gateway 只能自托管，用 Host 签发的设备凭证准入；Host 只连用户自己的服务 | 修订，不推翻。中继由用户自己运营（已确认，§1.4 第 1 条），项目方不运营任何服务；Host 侧授权只来自用户自己设备签名的信任链。字面上有三处偏离：客户端多了中继账号凭证；准入凭证来自设备信任链，而不是 Host 单方签发；Host 多了一个出站目标，即用户自己的中继 |
| D373 第 5 条（`:43`） | 认证、用户授权、路由、限流、吊销、审计放在单独的 Gateway | 修订。中继只做账号认证、连接路由、连接级限流和元数据审计；用户授权和吊销来自信任链，由 Host 执行；会话级审计在 Host |
| D374 第 6 条（`:151`） | 所有客户端（包括本机）共用 Host 队列 | 照办。本机立即发送改为经 Agent Host 接纳（§9.7），这是开放中继控制的前提 |
| D375 第 1 条（`:191`） | 第一种远程拓扑：Desktop 作为远程客户端连 pi-host | 扩展。Desktop 也可以作为 Host 被同账号的设备控制，这是安全边界的变化 |
| D375 第 7 条（`:227`） | 恢复的排队条目暂扣，controller attach 后放行 | 修订。账号设备的 attach、提前、重排不再放行，放行只走显式的 `queue/resume`（§9.9） |
| 基线冻结决定 12（`docs/spec/00-baseline.md:141`） | SQLite 由 Rust host-core 独占 | 写明这条只管 Desktop 和 pi-host 进程。中继是单独部署的服务端，用自己的 PostgreSQL（ADR 0358），与 Desktop 的数据库无关。基线升版本 |

其他：

- 隐私政策写明“无需账号”（`docs/privacy-policy.md:16`）、“没有遥测”（`:22`）。自托管时，这两条对项目方仍然成立。但第 2 节列出了所有会离开本机的数据，并以“Nothing else.”结尾（`:39`），要把用户自己的中继加进这份清单（§14.3）。
- 现有 direct/SSH 配对完全不变。`racp-hostlink.v1` 保持原样，仍未排期；本设计新增的是 `pi-relay.e2e.v1`（§9.4）。
- 实现默认值的变化要记入 `docs/spec/08-meta/decisions-log.md`，并同步 `docs/zh-CN/spec/` 下的中文镜像（§20）。

## 4. 目标与非目标

### 4.1 目标

- 可自托管的单实例中继，Docker 一键部署。
- 登录、设备信任、共享开关、跨设备发现。
- 远程查看、订阅、控制、回答提问、审批，断线后续接。
- 中继被攻破不等于能在用户设备上执行命令；中继看不到会话内容和 API 密钥。
- API 密钥在已信任设备之间端到端加密同步。
- direct/SSH 的现有行为不变；会话和对话界面不感知传输方式（设置页按传输方式显示不同的操作，§11.5）。

### 4.2 非目标（v1）

- 在服务端运行 Agent 或工具。
- 集中存储会话、合并会话数据库。
- 代理模型调用，或随 turn 传递 API 密钥。
- 跨账号共享、团队邀请。
- 远程终端、上传附件、插话、远程改模型（列入 P6）。
- 多实例、多区域中继。
- 项目方托管的公共中继。
- 离线排队变更：Host 离线时，变更直接失败。

## 5. 总体方案

### 5.1 三层信任

| 层 | 由谁签发、谁校验 | 回答什么问题 | 中继能否伪造 |
|---|---|---|---|
| 账号登录 | 中继签发，中继校验 | 这台设备能不能使用中继的目录、信箱、路由和对象存储 | 能。伪造的结果只是让某台设备用上中继自己的资源 |
| 设备信任链 | 已信任设备签名，每台设备在本地校验 | 这是不是我的设备，能不能拿保险库密钥 | 不能 |
| 端到端通道 | 双方用设备密钥做 Noise 握手 | 连接另一端是谁，内容会不会被看到或篡改 | 不能 |

Host 只依据后两层授权。中继签发的令牌不能让任何设备获得会话权限。

### 5.2 架构图

```text
 Device A (Host, owns sessions)       Device B (remote user)
+------------------------------+     +------------------------------+
| Renderer                     |     | Renderer                     |
|   | preload IPC              |     |   | preload IPC              |
| Electron Main                |     | Electron Main                |
|   relay-client               |     |   relay-client               |
|   host-connector             |     |   consumer-connector         |
|   RacpServer + Agent Host    |     |   RACP client (remote)       |
| host-core (SQLite, secrets,  |     | host-core                    |
|   config sync)               |     |                              |
+--------------+---------------+     +--------------+---------------+
               |  WSS, outbound only                |
               v                                    v
           +---------------------------------------------+
           | pi-relay (self-hosted)                      |
           |   accounts and tokens, device directory     |
           |   ledger store, pairing mailbox             |
           |   route forwarding (ciphertext only)        |
           |   vault object store (ciphertext only)      |
           +---------------------------------------------+

 A <== Noise end-to-end channel, carrying standard RACP ==> B
       (the relay forwards by routeId and sees ciphertext only)
```

- A 是 Host，拥有会话；B 是使用方。同一台设备可以同时是 Host 和使用方。
- 两端都只向外连接中继（WSS），本机不开放任何入站端口。
- A 和 B 之间是 Noise 端到端通道，通道里跑标准 RACP；中继只按 routeId 转发密文。

### 5.3 组件职责

| 组件 | 负责 | 不负责 |
|---|---|---|
| `pi-relay` | 账号与令牌、限流、设备目录与在线状态、信任链条目的存储与推送、配对信箱、路由转发与流控、保险库密文对象、审计元数据 | 解密任何内容、会话级授权、执行任何东西 |
| `packages/relay-client`（新） | 账号 HTTP 客户端、签名私钥与 Noise 私钥的使用（签名格式见附录 D）、信任链校验、配对、恢复密钥、设备长连接、端到端通道、Host 侧与使用方侧连接器、包装对象的签名与验签 | 会话逻辑、HPKE 包装与解包（在 host-core 里） |
| Electron Main | 装配 relay-client、用 `safeStorage` 保存签名私钥、Noise 私钥和中继令牌、IPC、Desktop 的 `RacpServer` 与 `RacpHostOperations`、生命周期 | 账号业务逻辑本身（在 relay-client 里）、vault key 与包装私钥（在 host-core 里） |
| Agent Host + `RacpServer` | 会话级授权、角色、上限、排队与接纳（含本机立即发送）、审批、事件序号、慢客户端处理 | 网络、账号 |
| host-core | SQLite、provider 与密钥存储、工具准入（含 turn 上限）、配置同步引擎与账号保险库后端、vault key 与包装私钥的保存、HPKE 包装与解包 | 中继账号与 refresh token、监听入站连接 |
| Renderer | 设置页、远程会话界面 | 任何令牌、私钥、vault key |

### 5.4 主流程

1. **首台设备**：用开通码登录，生成设备密钥，写入信任链的创世条目，引导生成恢复密钥（§8.4）。
2. **新设备**：登录后处于“待配对”。在已信任设备上生成配对码，在新设备上输入；两端核对设备指纹，已信任设备确认后追加 `device.add`，并为新设备包装 vault key（§8.5）。
3. **开启共享**：设备向中继上报共享状态，其他设备看到它在线且已共享（§9.1、§9.2）。
4. **远程使用**：B 选择 A 的会话，经中继向 A 发起路由；双方做 Noise 握手并对照信任链；通道里跑 `connection/initialize`、`session/list`、`session/attach`、`turn/start` 等标准 RACP（§9.3）。
5. **API 密钥同步**：host-core 的配置同步引擎通过中继对象存储上传、下载密文，各设备在本地解密，写入自己的 provider 与密钥存储（§10）。

## 6. 中继服务端（pi-relay）

### 6.1 技术选型

| 项 | 选择 | 理由 |
|---|---|---|
| 运行时 | Node.js + TypeScript，新 workspace `apps/relay-server`，Node 版本与仓库一致 | 与仓库同栈，可以直接共用协议契约 |
| HTTP | Fastify | 自带 schema 校验与限流插件 |
| WebSocket | `ws` | 仓库已在用 |
| 协议契约 | TypeBox，放在 `packages/shared` | 服务端和客户端共用一份 schema |
| 存储 | 外部 PostgreSQL（`RELAY_DATABASE_URL`），加一层仓储接口 | 运维需要共享数据库，旧 SQLite 数据不迁移（ADR 0358）；写事务用一条 advisory lock 串行化。这是中继进程自己的库，与 Desktop 的 host-core 数据库无关；基线冻结决定 12 的适用范围见 §3 |
| 口令哈希 | Node 内置 `scrypt`，参数和并发都有上限 | 不引入原生依赖 |
| 密码学 | Node `crypto` | 中继只需要验签和哈希，不持有任何解密能力 |
| 部署 | Docker 镜像 + docker compose，附 Caddy 自动 TLS 示例 | 自托管最常见的形态 |

### 6.2 模块划分

```text
apps/relay-server/src/
  index.ts          # 装配入口
  config.ts         # 环境变量校验
  http/             # Fastify 路由，只做协议转换
  auth/             # 账号、scrypt、令牌、限流
  devices/          # 设备目录、在线状态
  ledger/           # 信任链存储、结构与签名校验、按类型的签名者检查、CAS 追加、回执
  pairing/          # 配对信箱
  link/             # 设备长连接、路由转发、信用窗口
  vault/            # 按 vaultId 分区的密文对象存储
  audit/            # 元数据审计、保留期清理
  admin/            # 管理 CLI 与管理界面
  db/               # PostgreSQL 连接池、事务、迁移
```

每个模块控制在约 500 行以内。

### 6.3 HTTP API（v1）

统一前缀 `/v1`，JSON，错误体为 `{ code, message }`。令牌只放在 `Authorization: Bearer` 头里，不放在 URL 里。

| 方法与路径 | 鉴权 | 作用 |
|---|---|---|
| `GET /v1/info` | 无 | 协议版本、是否开放注册 |
| `GET /v1/health` | 无 | 健康检查 |
| `POST /v1/auth/challenge` | 无 | 取 32 字节一次性挑战值 |
| `POST /v1/auth/login` | 无 | `{ email, password, setupCode?, device: { descriptor, proof } }` → access token、refresh token、本机设备状态、信任链 head。`proof` 按附录 D 签名，绑定中继地址、`deviceId` 和挑战值 |
| `POST /v1/auth/refresh` | refresh token | 轮换 refresh token，签发新的 access token |
| `POST /v1/auth/logout` | access token | 吊销本设备的令牌族 |
| `POST /v1/auth/password` | 已信任设备 | 修改口令，吊销其他设备的令牌族 |
| `GET /v1/devices` | access token | 中继视角的设备列表；待配对设备只对已信任设备可见 |
| `PATCH /v1/devices/self` | access token | 上报平台、客户端版本 |
| `GET /v1/ledger?after=<seq>` | access token | 拉取信任链条目 |
| `POST /v1/ledger` | access token | `{ entry, expectedHead }` 追加条目；head 不符返回 409；按设备限频（§15） |
| `POST /v1/ledger/acks` | 已信任设备 | 提交本机已应用的 `(seq, headHash)` 回执，带签名（附录 D） |
| `GET /v1/ledger/acks` | 已信任设备 | 各设备最近一次回执（§8.7） |
| `POST /v1/pairings` | 已信任设备 | 创建配对信箱 `{ pairingId }` |
| `POST /v1/pairings/{pairingId}/join` | 待配对设备 | 提交 `{ descriptor, mac1 }` |
| `POST /v1/pairings/{pairingId}/accept` | 已信任设备 | 提交 `{ genesisHash, headHash, mac2 }` |
| `GET /v1/pairings/{pairingId}` | 双方 | 查询状态；事件也经长连接推送 |
| `DELETE /v1/pairings/{pairingId}` | 创建者 | 取消 |
| `GET /v1/vault/probe` | 有保险库权限的设备 | 能力探测与配额 |
| `GET`、`PUT`、`DELETE /v1/vaults/{vaultId}/o/{path}` | 有保险库权限的设备 | 密文对象的条件读写（§10.3） |
| `GET`、`PUT /v1/vaults/{vaultId}/keys/{recipient}` | 已信任设备（写入需有保险库权限） | 包装后的 vault key（§10.4） |
| `DELETE /v1/vaults/{vaultId}` | 有保险库权限的设备 | 删除一个已被取代的 vault 的全部对象和包装（§10.6） |
| `GET /v1/link` | access token | 升级为设备长连接（§6.4） |

`deviceId` 由设备签名公钥派生（§8.1）。登录时中继重新计算并核对，所以一台设备不能冒用别的 `deviceId`。

### 6.4 设备长连接 `pi-relay.link.v1`

每台已登录设备保持一条到中继的 WSS 长连接，用于在线状态、信任链推送、配对事件和路由。

握手：

1. 设备发送 `link.hello { accessToken, deviceId }`。令牌放在首帧里，不放在 URL 里。
2. 中继回复 `link.challenge { nonce }`。
3. 设备按附录 D 的格式签名（用途 `pi-relay.link.v1`，内容含 `nonce` 和 `deviceId`），发送 `link.auth { sig }`。
4. 中继回复 `link.ready { serverTime }`。

只偷到令牌、没有设备私钥的人连不上长连接。同一设备只保留一条长连接，新连接会挤掉旧连接。WebSocket ping/pong 每 30 秒一次，90 秒收不到即视为断开。

**控制帧**（JSON 文本帧，完整定义见附录 A）：在线状态（`presence.set`、`presence.changed`）、信任链更新与回执（`ledger.updated`、`ledger.acked`）、配对事件（`pairing.event`）、路由（`route.open`、`route.incoming`、`route.accept`、`route.reject`、`route.credit`、`route.close`）。

**数据帧**（二进制）：

```text
byte 0      version = 1
byte 1      kind = 1（路由数据）
bytes 2-17  routeId（16 字节）
bytes 18-   Noise 传输消息（不超过 65535 字节）
```

中继只按 routeId 转发，不解析负载。`route.open` 时中继只做连接级检查：两端同账号、都未被封禁、在中继视角下都是已信任设备、目标在线、两端都上报已开启共享、没有超过路由数和频率限制。会话级的判断全部交给 Host。

### 6.5 数据模型

```text
accounts(id, email, password_hash, status, created_at)
setup_codes(code_hash, account_id, purpose, expires_at, used_at)
devices(account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform,
        relay_state, created_at, last_seen_at)
auth_sessions(id, account_id, device_id, family_id, refresh_hash,
              expires_at, revoked_at)
access_tokens(token_hash, session_id, expires_at)
ledger_entries(account_id, seq, entry_hash, body_json, relay_appended_at)
ledger_acks(account_id, device_id, seq, head_hash, sig, received_at)
pairings(pairing_id, account_id, creator_device_id, state, join_json,
         accept_json, expires_at)
vault_objects(account_id, vault_id, path, etag, size, body, updated_at)
vault_keys(account_id, vault_id, recipient, wrapper_device_id, wrapped_json,
           updated_at)
audit_events(id, account_id, device_id, kind, peer_device_id, route_id,
             bytes_up, bytes_down, outcome, created_at)
```

- 没有任何一张表保存明文提示词、工具数据、API 密钥或保险库内容。`vault_objects.body` 和 `vault_keys.wrapped_json` 都是密文。
- `setup_codes.purpose` 是 `activate`（首次开通）或 `reset`（重置口令）。
- `devices.relay_state` 是中继从信任链推导出的视图：登录过但不在信任链上为 `pending`；`device.add` 校验通过后为 `active`；`device.remove` 或管理员封禁后为 `blocked`。它只用于中继自己的准入判断；设备之间是否互信，只看各自在本地校验过的信任链。
- 待配对设备 24 小时内没有完成配对就过期，令牌被吊销。每个账号最多 4 台待配对设备；已信任设备能在设备列表里看到并清除它们（§8.5）。

### 6.6 部署与运维

- `docker compose up` 启动 `pi-relay` 和 Caddy，Caddy 为 `RELAY_PUBLIC_URL` 自动申请证书。
- 环境变量：`RELAY_PUBLIC_URL`、`RELAY_DATABASE_URL`（PostgreSQL 连接，必填）、`RELAY_DATA_DIR`（`admin.sock` 所在目录）、`RELAY_LISTEN`（默认 `127.0.0.1:8787`）、`RELAY_TRUST_PROXY`、`RELAY_OPEN_SIGNUP`（默认 `0`）、`RELAY_AUDIT_RETENTION_DAYS`（默认 30）、`RELAY_VAULT_MAX_OBJECT_BYTES`、`RELAY_VAULT_MAX_ACCOUNT_BYTES`、`RELAY_ADMIN_USERNAME`（默认 `admin`）、`RELAY_ADMIN_SECRET`（管理员密码，未设置即不提供管理界面）、`RELAY_ADMIN_PATH`（默认 `/admin`）。
- 默认只监听本机，由反向代理终止 TLS。监听非本机地址又没有配置 TLS 时拒绝启动，除非显式打开开发模式。客户端只接受 `https://` 的中继地址（本机开发除外）。中继也可以只暴露在 Tailscale、WireGuard 这类内网里。
- 管理 CLI：`create-account <email>`（输出开通码）、`issue-setup-code <email>`（重置口令用）、`disable-account`、`delete-account`、`reset-trust <email>`（§8.8）、`block-device <deviceId>`。数据库备份由运维工具（`pg_dump`）完成。
- 管理界面：设置 `RELAY_ADMIN_SECRET` 后，同一批管理动作也可以在一个自托管的 HTML 界面上完成（详细设计 §2.10）。管理员在 `/admin/login` 用 `RELAY_ADMIN_USERNAME` 和该密码登录，浏览器获得 8 小时的内存会话 Cookie，可退出登录；既有 HTTP Basic 客户端沿用同一组账密。界面支持建账号并显示一次激活码、手动签发激活码或重置码、停用或启用、结束会话、重置信任链、删除账号、封禁设备。界面与 CLI 共用实现，动作同样清信任缓存并关闭长连接；未设置密码时整条路径按 404 处理。
- 日志是结构化 JSON，只含元数据。`/v1/health` 供容器探针使用。

### 6.7 中继能看到什么

| 能看到 | 看不到 |
|---|---|
| 账号邮箱、口令哈希（登录请求里的口令只在内存中短暂出现） | 会话内容、提示词、模型输出、工具参数与结果 |
| 设备公钥、设备名、平台、在线时段 | API 密钥明文、保险库明文 |
| 谁在什么时候连谁、持续多久、传了多少字节 | 配对码、恢复密钥 |
| 信任链条目与回执（公开的签名数据） | |
| 保险库对象的 vaultId、路径、大小、修改时间 | |

恶意或被攻破的中继**能**：拒绝服务；收集上面这些元数据；拖延或扣留信任链更新，用户能从回执看到（§8.7）；谎报在线状态，最多导致排队条目被取消（§9.8）；拿出旧版本的保险库对象，会被回滚检查发现（§10.2）。**不能**：伪造设备、往会话里注入指令、拿到 API 密钥、在配对时调包公钥。

## 7. 账号与登录

### 7.1 账号开通

- 默认关闭自助注册。管理员用 `create-account` 创建账号，CLI 输出一次性开通码，24 小时有效。
- 首次登录必须带开通码并设置口令。此时账号还没有信任链，中继只允许这台设备追加创世条目；创世条目写入后开通码作废。这样可以防止别人抢先登录、成为创世设备。
- 忘记口令：管理员用 `issue-setup-code` 重新发码。用这个码登录只重置口令，不改变设备信任和保险库。
- 开放注册（`RELAY_OPEN_SIGNUP=1`）时，注册和创世条目在同一个请求里原子完成。
- 一个中继可以容纳多个账号，账号之间完全隔离，互相看不到设备。

### 7.2 令牌

- 不透明的随机令牌，数据库只存 SHA-256 哈希。不用 JWT：单实例中继查库即可，吊销立即生效。
- access token 15 分钟；refresh token 30 天，每次刷新都轮换。重放已经用过的 refresh token 会吊销整个令牌族。
- 令牌绑定 `deviceId`。建立长连接还要用设备私钥签挑战（§6.4），所以只偷到令牌的人连不上长连接。
- 登出：吊销本设备的令牌族。设备仍在信任链上；要彻底移除，用“移除设备”（§8.7）。
- 修改口令：只能在已信任设备上操作，会吊销其他设备的令牌族。设备信任和保险库不受影响，因为 vault key 不由口令派生。

### 7.3 限流

- 登录失败按（账号, IP）计数：5 次之后指数退避，从 1 秒起翻倍，最长 15 分钟。不按账号单独锁定，否则知道邮箱的人就能把用户锁在外面。
- 同一 IP 10 分钟内失败 30 次，封禁 15 分钟。IPv6 按 /64 归组。
- `scrypt` 全局最多 4 个并发；邮箱不存在时也做一次假哈希，避免靠响应时间枚举账号。
- 请求体上限 64 KiB，保险库对象接口除外（§10.3）。


## 8. 设备信任链

### 8.1 设备身份与密钥

- 每台设备登录某个账号时生成三对密钥。设备身份按“安装 × 账号”绑定，换账号就是另一台设备。三对密钥分开，一把密钥只用于一种协议：
  - 签名密钥（Ed25519）：签信任链条目、登录证明、长连接挑战、包装对象和回执。
  - Noise 静态密钥（X25519）：端到端握手（§9.4）。
  - 包装密钥（X25519）：接收包装后的 vault key（§10.4）。
- `deviceId = base32(sha256(signPub))`，取前 26 个字符，小写，不含冒号。中继和设备都重新计算并核对。
- 设备指纹：`deviceId` 的前 12 个字符，4 个一组显示，例如 `k3m9-x2pq-7tvd`。配对确认弹窗和设备列表都显示指纹（§8.5）。
- 作为 Host 的设备有一个不变的 `hostId`：pi-host 沿用现有的 `hostId`；Desktop 在生成设备身份时随机生成。
- 存放：
  - 签名私钥、Noise 私钥：Desktop 用 Electron `safeStorage` 加密，存在单独的文件里，不写进 `remote-hosts.json`。`safeStorage` 不可用时沿用现有处理，并在界面上如实说明，不假装是系统钥匙串保护。pi-host 存进 host-core 的密钥存储。
  - 包装私钥：在 host-core 里生成和保存，与 vault key 放在同一处；HPKE 解包也在 host-core 里做（§10.4）。
  - 渲染进程只拿到 `deviceId`、指纹、设备名和信任状态。
- 签名按用途分离：所有签名都按附录 D 的格式，带固定的用途前缀。中继给的字节只作为定长字段放进签名内容，绝不直接签。Ed25519 用严格校验，拒绝非规范编码和小阶点，因为条目哈希覆盖签名。
- 每台设备在本地记下自己签过的条目哈希。链上出现以本机名义签名、本机却没有签过的条目，说明本机签名私钥可能已泄露：停用账号功能并报警。

### 8.2 信任链条目 `pi-relay.ledger.v1`

每个账号一条只追加、按哈希串联的链：

```ts
type LedgerEntry = {
  v: 1
  account: string        // accountId
  seq: number            // 从 0 连续递增
  prev: string | null    // 上一条的 entryHash；创世条目为 null
  at: string             // 签名者自报的时间（ISO 8601），只用于显示
  kind: "genesis" | "device.add" | "device.remove" | "device.update"
      | "vault.set" | "recovery.set"
  body: object           // 见下表
  signer: string         // deviceId，或 "recovery"
  sig: string            // 附录 D：用途 pi-relay.ledger.v1，内容为去掉 sig、cosig 后的 JCS
  cosig?: { recoveryNew?: string; recoveryOld?: string }
}
// entryHash = sha256(JCS(entry))，含 sig 与 cosig

type DeviceDescriptor = {
  deviceId: string
  label: string
  platform: string
  signPub: string        // Ed25519
  noisePub: string       // X25519，端到端握手
  wrapPub: string        // X25519，接收包装后的 vault key
  hostId?: string        // 作为 Host 时设置，不变
  createdAt: string
}

type RecoveryDescriptor = { signPub: string; wrapPub: string }
```

| kind | body | 允许的签名者 |
|---|---|---|
| `genesis` | `{ device: DeviceDescriptor, vaultAccess: true, recovery?: RecoveryDescriptor }` | 只能是 `seq = 0`，由 `device` 自己签；带 `recovery` 时要有 `cosig.recoveryNew` |
| `device.add` | `{ device: DeviceDescriptor, vaultAccess: boolean, via: "pairing" \| "recovery", pairingId? }` | `via: "pairing"`：已信任设备，授予保险库权限时签名者自己要有保险库权限。`via: "recovery"`：当前生效的恢复密钥。`deviceId` 从未在链上出现过 |
| `device.remove` | `{ deviceId, reason }` | 任一已信任设备（包括被移除者自己），或当前生效的恢复密钥 |
| `device.update` | `{ deviceId, label?, platform?, vaultAccess? }` | 改设备名、平台：只能是该设备自己。改保险库权限：有保险库权限的设备，或当前生效的恢复密钥。`hostId` 和公钥不能改 |
| `vault.set` | `{ vaultId, generation }` | 有保险库权限的设备；`generation` 严格递增 |
| `recovery.set` | `{ recovery: RecoveryDescriptor }` | 已信任设备签名，新恢复密钥联署（`cosig.recoveryNew`）；何时生效见下文 |

`recovery.set` 何时生效：

- 已有生效的恢复密钥时，要旧恢复密钥也联署（`cosig.recoveryOld`），追加后立即生效。
- 没有旧恢复密钥（从未设置，或者用户说旧密钥丢了）时，进入 72 小时等待期，从中继记录的追加时间算起，每台设备按本机时钟判断。等待期内所有设备醒目提示。签名设备在等待期内被移除，或者后面又追加了别的 `recovery.set`，这一条就作废。
- 创世条目里设置的恢复密钥立即生效。

条目数量：

- 每个账号最多 1000 条。达到上限后，只接受 `device.remove`、恢复密钥签名的条目和 `vault.set`。更长期的检查点机制列入 P6。
- 每台设备每小时最多追加 20 条；`device.remove` 和恢复密钥签名的条目不计入。被盗设备因此没法用改名之类的条目塞满上限，挡住对它的移除。

### 8.3 本地校验规则

每台设备在本地校验整条链。任何一条不通过，就停用账号功能、断开所有路由，提示“信任链校验失败”，不自动修复：

1. 创世条目的 `entryHash` 等于本机固定的创世哈希（配对或恢复时得到）。
2. `seq` 连续，`prev` 等于上一条的 `entryHash`，`account` 一致。
3. 签名者在签这一条之前处于已信任状态，或者是当前生效的恢复密钥；签名按附录 D 严格校验通过。
4. 签名者有权签这一类条目（§8.2 的表）：`vault.set` 和授予保险库权限要求签名者有保险库权限；改设备名只能是设备自己；恢复密钥按“何时生效”判断。
5. `device.add` 的 `deviceId` 与 `signPub` 对得上，且从未在链上出现过：被移除的设备身份不能复用。
6. 联署符合 §8.2。
7. 链上没有以本机名义签名、本机却没有签过的条目（§8.1）。

中继在追加时做同样的结构、签名和签名者检查，用 `expectedHead` 做 CAS，保证同一个 `seq` 只有一条，并执行条目数量和频率的限制。中继的检查只用来挡掉垃圾数据，不能代替每台设备自己的校验。

**新鲜度**：端到端握手时双方交换 `(seq, headHash)`。落后的一方从中继补拉并校验。补拉不到对方声称的 head，说明中继在扣留条目；同一个 `seq` 哈希不同，说明链被分叉。两种情况都断开路由并报警。

### 8.4 首台设备（创世）

1. 用开通码登录（§7.1）。
2. 生成三对设备密钥，写入 `genesis` 条目（`vaultAccess: true`），固定本机的创世哈希。
3. 引导生成恢复密钥（§8.6）。可以跳过，但界面要说明两点：不设恢复密钥，丢失所有设备后保险库内容无法找回；以后再设，要经过 72 小时等待期（§8.2）。创世时设置的恢复密钥写进 `genesis`，由新恢复密钥联署，立即生效。

### 8.5 添加设备：配对码

已信任设备记为 T，新设备记为 N。

1. N 登录后处于“待配对”。界面显示自己的指纹，提示在一台已登录的设备上选择“添加设备”。
2. T 上选择“添加设备”：生成 100 位随机数 S，显示为 20 个 Crockford base32 字符，4 个一组；用 HKDF 从 S 派生 `pairingId`（64 位）和 MAC 密钥 K（附录 D）；用 `pairingId` 在中继创建信箱，有效期 5 分钟。
3. N 输入配对码，派生出同样的 `pairingId` 和 K，提交 `join { descriptor, mac1 }`。`mac1` 的输入按附录 D 用 JCS 编码，绑定账号、`pairingId` 和 N 的完整设备描述。
4. T 校验 `mac1`，弹窗确认：“添加设备 ‘MacBook-Work（macOS）’？指纹 k3m9-x2pq-7tvd，请与新设备上显示的指纹核对。”弹窗里有一个默认勾选的“允许同步 API 密钥”，即授予保险库权限（§10.5）。
5. 用户确认后，T 追加 `device.add`。授予了保险库权限、且保险库已开启时，T 为 N 包装 vault key（§10.4）。
6. T 回复 `accept { genesisHash, headHash, mac2 }`。`mac2` 绑定账号、`pairingId`、N 的 `deviceId`、`genesisHash` 和 `headHash`。
7. N 校验 `mac2`，固定 `genesisHash`，从中继拉取整条链并按 §8.3 校验，确认链上有自己的 `device.add`、且 head 一致，状态变为已信任。

**为什么中继调不了包**：中继只看到 `pairingId`、两个 MAC 和公钥，拿不到 S，也就拿不到 K。S 有 100 位随机性，5 分钟过期，只用一次，中继在线和离线都猜不出 K。所以它既不能换掉 N 的公钥，也不能伪造 `mac2` 让 N 接受一条假链。

**信箱只用一次**：接受一次 `join` 后关闭，5 分钟后过期。用户输错配对码时，派生出的 `pairingId` 对不上任何信箱，中继直接返回不存在，错误的 `join` 不会送到 T。能把错误的 `mac1` 送到 T 的，只有知道 `pairingId`、不知道 K 的一方，所以 `mac1` 校验失败时 T 直接作废信箱并报警，用户重新生成配对码即可。

**为什么还要核对指纹**：偷看到配对码、又知道账号口令的人，可以抢先用自己的设备提交 `join`，并起一个和 N 一样的设备名。设备名是自报的，指纹来自签名公钥，冒充者没法让自己的指纹与 N 一致。所以 T 的确认弹窗和 N 的等待界面都显示指纹，用户核对一致才确认；不一致就取消，重新生成配对码。设备列表也显示每台设备的指纹和加入时间。另外，待配对设备只对已信任设备可见（§6.3），已信任设备可以清除不认识的待配对设备。

普通的 6 位数字码只有约 20 位随机性，中继可以离线猜中，所以短码必须配合 PAKE（例如 CPace），列入 P6（§16）。

### 8.6 恢复密钥

- 恢复密钥是 32 字节随机数，生成时显示一次（base32，分组），设备和中继都不保存。用 HKDF 派生出恢复签名密钥对和恢复包装密钥对（附录 D）。
- 在信任链里，恢复密钥相当于一台“虚拟设备”：公钥写在 `genesis` 或 `recovery.set` 里，并由恢复私钥联署（§8.2）。中继没有恢复私钥，伪造不出一条带着真恢复公钥的链。
- 保险库开启后，vault key 也为当前恢复密钥包装一份，接收方标识为 `recovery-` 加恢复包装公钥的指纹（§10.4）。
- 用恢复密钥添加设备（新设备记为 R）：
  1. R 登录，输入恢复密钥，派生密钥对。
  2. R 从中继拉取信任链，找到写入这把恢复公钥、带有效联署的条目，从那里校验到 head，确认这把恢复密钥仍然生效；固定创世哈希。
  3. R 用恢复签名私钥签一条 `device.add`（`via: "recovery"`，`vaultAccess: true`），追加成功后成为已信任设备。所有设备醒目提示“有设备通过恢复密钥加入”。
  4. **复核**：R 列出链上所有已信任设备，显示设备名、平台、指纹、最近一次签名时间和信任链最后变更时间，由用户逐一确认，或移除不认识的设备。确认之前，R 不接受入站路由，不开放共享，不向保险库上传。
  5. 确认后，R 解开恢复密钥的那份包装，取得 vault key，随即触发轮换（§10.6），并建议更换恢复密钥。
- 为什么要复核：用恢复密钥加入时，没有一台诚实设备替 R 背书链的新鲜度。和被盗设备串通的中继，可以给 R 一条截在“移除被盗设备”之前的旧链，让 R 把被盗设备当成已信任设备。复核把这件事交给用户：列表里出现已经丢失的设备，就在这一步移除。用户没认出来时，这个风险仍然存在（§8.9）。
- 更换恢复密钥：在已信任设备上生成新恢复密钥，追加 `recovery.set`，按 §8.2 的规则生效。新恢复密钥生效后触发轮换（§10.6），旧恢复密钥那份包装随旧 vault 一起作废。

### 8.7 移除设备与吊销传播

在任一已信任设备上（或用恢复密钥）移除设备 X：

1. 追加 `device.remove`。本机立即断开与 X 的所有端到端连接，不等中继。
2. 中继把 X 标为 `blocked`，吊销 X 的令牌，关闭 X 的长连接和路由。
3. 其他设备收到 `ledger.updated`，校验后断开与 X 的连接。作为 Host 的设备取消 X 排队中的条目，中止 X 发起、正在运行的 turn；已完成的工具效果不回滚。
4. 每台设备应用新的 head 后，向中继提交签名回执（`POST /v1/ledger/acks`）。发起移除的设备列出每台 Host 的状态：已确认，或未确认。未确认的 Host 可能还信任 X，用户可以到那台机器上关闭共享。中继可以扣留回执，但伪造不了，所以“未确认”只表示没有证据，不会把没收到的说成收到了。
5. X 有保险库权限时，触发轮换（§10.6）。X 之前下载过的 API 密钥明文收不回来，界面提示用户到模型服务商处轮换密钥。

另外：

- 作为 Host 的设备启动或重连后，先从中继拉取信任链，再接受入站路由、投递远程排队条目；发起方已不在信任链上的条目直接取消。
- 链上出现 `device.remove`、`via: "recovery"` 的 `device.add` 或 `recovery.set` 时，所有设备醒目提示。

被盗设备想阻止自己被移除，可以做两件事，都不奏效：

- 用大量条目塞满链：每台设备每小时最多 20 条，而 `device.remove` 和恢复密钥签名的条目不受数量和频率限制（§8.2）。
- 先移除用户的其他设备，再换掉恢复密钥：有旧恢复密钥时，换恢复密钥要旧密钥联署，被盗设备做不到；没有旧恢复密钥时要等 72 小时，用户在等待期内从任何一台剩下的设备移除它，这条 `recovery.set` 就作废。用户手里的恢复密钥始终可以签 `device.remove`，把被盗设备移出去。

只有用户既没有恢复密钥、其他设备又都已被移除时，才需要管理员重置（§8.8）。

### 8.8 管理员重置

用户丢失所有已信任设备、又没有恢复密钥时，管理员执行 `reset-trust <email>`：清空该账号的信任链和保险库对象，发一个新的开通码。用户重新创世；旧保险库的内容丢失，API 密钥要重新录入（在服务商处仍然有效）。

仍然在线的旧设备会发现创世哈希变了。它们停用账号功能，要求用户手动确认后重新配对，不会自动信任新链。中继或管理员即使作恶，也不能借此悄悄接管旧设备。

### 8.9 已知局限

- **中继扣留更新没有时间上限。** 中继可以一直不把 `device.remove` 推给某台 Host，也可以一直不在它和持有新 head 的设备之间建路由；被移除的设备报出的旧 head 又和它一致。这时那台 Host 会继续信任被移除的设备。缓解：发起移除的设备列出未确认的 Host（§8.7），用户可以到那台机器上关闭共享；Host 每次启动或重连都先拉取信任链。只有中继作恶、而且被移除的设备落在别人手里时，这才构成风险。
- **用恢复密钥加入时依赖用户复核。** 见 §8.6。用户没认出列表里已丢失的设备，旧链攻击就能成功。
- **72 小时等待期按中继记录的追加时间计算。** 中继和被盗设备串通时，可以谎报追加时间、扣留提示，缩短用户的反应时间。
- **首台设备的安全依赖开通码保密。** 开通码只能由管理员交给用户，24 小时有效，只能用一次。
- **能签名就能代表这台设备。** 设备签名私钥一旦泄露，攻击者可以代表这台设备追加条目，直到它被移除。§8.1 的“本机没签过”检查只能在本机在线时发现。

## 9. 远程共享

### 9.1 共享开关

- 每台设备有一个“远程共享”开关，默认关闭。只有已登录、已信任的设备才能打开。
- 语义是对称的：打开后，本机的会话可以被同账号下其他已开启共享的设备查看和使用；本机也能使用它们的会话。
- 打开时弹出确认：“开启后，同账号下其他已开启共享的设备可以查看本机的会话和项目文件，向会话发消息，批准执行命令和修改文件（包括它们自己发起的操作），并使用本机配置的模型密钥。”
- 关闭时立即拒绝新路由，关闭已有的端到端连接。排队中、运行中的远程工作按 §9.8 处理。
- 谁来执行开关：
  - Host 自己的开关由 Host 在本地执行，这是最可靠的一层。
  - 使用方的开关由使用方自己执行，中继在 `route.open` 时再核对一次双方上报的状态。
  - 开关表达的是产品层面的同意。真正的安全边界是设备信任链和端到端认证。
- 设备长连接不受开关影响：只要已登录就保持，用于配对和信任链推送。

### 9.2 发现

- 中继推送账号内设备的在线状态和共享状态（`presence.changed`）。
- 客户端只把“本地信任链上已信任、在线、已开启共享”的设备列为可用的 Host。中继列表里有、本地信任链里没有的设备一律忽略。这一步过滤在 relay-client 里做（§11.4）。
- 设备名和指纹来自信任链里签过名的设备描述，中继改不了。
- 会话列表不经中继：连上 Host 之后，在端到端通道里调用 RACP 的 `session/list`。

### 9.3 建立远程连接

B 要使用 A 的会话：

1. B 生成 16 字节随机 `routeId`，发送 `route.open { routeId, to: A, hs1 }`。`hs1` 是 Noise 握手的第一条消息，用信任链里 A 的 `noisePub`。
2. 中继做连接级检查（§6.4），通过后向 A 发送 `route.incoming { routeId, from: B, hs1 }`。
3. A 启动或重连后要先拉取过信任链（§8.7），才处理入站路由。A 检查自己的共享开关和连接数，然后处理 `hs1`：从握手里得到 B 的 Noise 静态公钥，确认它属于本地信任链上的已信任设备，并比较双方的 `(seq, headHash)`（§8.3）。A 不信中继给的 `from`，只认握手认证过的公钥。通过则回 `route.accept { routeId, hs2 }`，否则回 `route.reject { routeId, code }`。
4. B 处理 `hs2`，握手完成。IK 模式下 B 一开始就用信任链里 A 的公钥加密，握手成功本身就证明对端是 A。
5. 双方把通道包装成 RACP 传输：A 侧交给 `RacpServer.accept()`，B 侧交给 RACP 客户端。之后的 `connection/initialize`、`session/list`、`session/attach`、`turn/start` 与直连完全一样。

### 9.4 端到端通道 `pi-relay.e2e.v1`

- 协议：`Noise_IK_25519_AESGCM_SHA256`，静态密钥是设备的 Noise 密钥（§8.1）。
  - 选 IK，是因为 B 已经从信任链知道 A 的静态公钥，一次往返就能完成双向认证。
  - 选 AES-GCM，是因为 Electron Main 和 Node 都有内置实现。
- 实现基于 Node `crypto` 或经过审计的 `@noble/*`，必须通过 Noise 官方测试向量，并在 Electron Main 和 Node 两种运行时分别验证。不自创密码学构造。
- prologue 按附录 D 用 JCS 编码，绑定协议名、账号、双方 `deviceId` 和 `routeId`。中继改动其中任何一项，或者把握手挪到别的路由、别的设备对上，握手都会失败。
- A 对每个 `routeId` 只处理一次 `hs1`；同一个 `routeId` 再来一个 `hs1`，直接关闭。中继重放 `hs1` 完成不了握手，这条规则只是不让它占用路由名额。
- 握手载荷只放非秘密信息：信任链的 `(seq, headHash)`、客户端版本、保险库 head 摘要（`vaultId` 和最新的 `revisionId`，用于发现保险库分叉，§10.2）。IK 第一条消息没有完整的前向保密，所以不放秘密。
- IK 的已知性质：A 的 Noise 静态私钥泄露后，攻击者可以向 A 冒充任何设备。这等同于 A 本身已被攻破，本设计不另做防护。
- 记录层：每条明文前加 1 字节类型。
  - `0x01` 分片（未完）、`0x02` 分片（最后一片）：承载 RACP 帧。RACP 帧最大 1 MiB，Noise 单条消息最大 65535 字节，所以要分片；重组超过 1 MiB 就关闭路由。
  - `0x10` 控制记录，JSON：`bye { reason, withdrawalId }` 和 `bye.ack { withdrawalId }`（§9.8）。
  - 未知类型直接关闭路由。
- 不做会话恢复：每次连接都重新握手。

与规范里的 `racp-hostlink.v1`（`docs/spec/03-runtime/19-remote-agent-control-protocol.md:1174`）对比：

| 对比项 | `racp-hostlink.v1` | `pi-relay.e2e.v1` |
|---|---|---|
| 授权依据 | Gateway 签发的 route context | 端到端认证的设备身份，加上本地校验的信任链 |
| 中继看到的内容 | RACP 明文 | 只有密文和长度 |
| 慢客户端丢事件 | Gateway（`docs/spec/03-runtime/19-remote-agent-control-protocol.md:1207`） | Host（§9.11） |
| 连接方向 | Host 外连 Gateway，客户端正常绑定 Gateway | Host 和使用方都用同一种设备长连接外连中继 |

差异是本质性的，所以用新名字，不改 `racp-hostlink.v1`。

### 9.5 Host 上的远程主体

握手成功后，Host 为对端构造主体：

```ts
{
  kind: "account-device",
  subject: `relay:${accountId}:${deviceId}`,   // 跨重连稳定
  roles: ["viewer", "controller", "approver"], // 没有 owner
  pairedDevice: false,
  connectionId,
}
```

- 现有设备令牌认证出的主体默认 `pairedDevice: true`（`packages/racp/src/auth.ts:164`），默认策略对已配对设备不套上限（`packages/shared/src/racp.ts:573`、`:886`）。账号设备主体必须是 `false`，也不带 `approverOverride`。否则 `effectiveRemotePermissionMode` 会直接返回会话模式。
- 上限默认 `ask`。本机可以放宽到 `accept-edits` 或 `auto`，放宽时给出警告。实际生效的是会话模式与上限中更严的一个。
- 策略只有一份：Agent Host 和 `RacpServer` 共用同一个策略对象，构造时注入，本机修改设置后在运行时更新（§12 第 10 条）。现在两边各有一份，Desktop 构造 Agent Host 时也没有传入策略。
- `allow-session` 对未配对主体默认拒绝，保持不变。
- 本机勾选“只允许本机审批”时，远程主体不带 `approver` 角色；默认不勾选（`localApprovalOnly: false`，见 ADR remote-session-approvals），经本机授权的同账号设备可以审批工具与计划/目标。`input/respond` 是 controller 操作，回答提问不受影响。
- **上限 `ask` 能保证什么**：每次写文件、执行命令都有人点了批准，但不保证点批准的人在本机。`approval/respond` 检查角色、请求和上限（远程可审批工具与带显式权限模式的计划/目标），不检查批准者是不是 turn 的发起者，远程设备可以批准自己发起的 turn。所以对付被盗的已信任设备，`ask` 不够，要靠“只允许本机审批”或移除设备（§8.7）。

### 9.6 远程设备能做什么

| 操作 | 远程设备 | 说明 |
|---|---|---|
| 列出、查看会话，读历史，订阅事件 | 能 | viewer；只列未归档的本地会话 |
| 列出本地项目与项目工作区清单 | 能（需 `relayManage`） | controller + 当前控制同意；仅返回展示安全字段，不含路径（ADR relay-session-management） |
| 新建会话、发消息、排队、停止、打断、取消、回答提问 | 能 | controller；账号中继的 `session/create` 需 `relayManage`，只收 `{ projectId, workspaceId?, mode?, permissionMode? }`，Host 校验项目/工作区归属且 `permissionMode` 不能高于上限（§12 第 3 条） |
| 提前、调整排队顺序 | 能 | controller；不放行 Host 重启后暂扣的队列（§9.9） |
| 审批工具调用 | 能，受上限约束 | approver；可以批准自己发起的 turn（§9.5）；本机可以关闭 |
| 对空闲会话改名、fork、压缩、配置 | 能 | 不能把持久权限模式改到上限以上（§12 第 3 条） |
| 读工作区文件列表、内容、diff | 能 | viewer（`packages/shared/src/racp.ts:662`） |
| 归档本地会话、探测/创建项目工作区 | 能（需 `relayManage`） | controller + 当前控制同意；Host 解析路径并运行 git，拒绝忙碌/原生/远端会话，归档后多端隐藏（ADR relay-session-management） |
| 读取 Team 名单、切换 Team 模式 | 能（需 `relayTeam`，随 `relayManage`） | controller + 当前控制同意；只读安全名单并只切换 `enabled`，不改名单/权限/模型；Host 校验可见本地非归档会话与 revision（ADR relay-team-mode） |
| 删除会话、吊销设备、浏览任意目录、注册项目、执行工作区工具 | 不能 | owner 专属（`packages/shared/src/racp.ts:654`、`:660`、`:665`、`:679`、`:681`） |
| 远程终端 | v1 不能 | `terminal/*` 是 controller 操作（`packages/shared/src/racp.ts:670`），但 Desktop 作为 Host 不提供终端成员（§11.3） |
| 上传附件、插话、改模型或思考档位、Plan 审批里的 `targetModel` | v1 不能 | Desktop 远程 backend 的现有限制（§2.2），列入 P6 |
| 读取、导出或替换 API 密钥 | 永远不能 | RACP 没有这类方法 |
| 让本机展开 `/mcp:` 之类的本地指令 | 不做 | 账号设备发来的文本按原文处理（§11.3） |

### 9.7 并发与审批

- 同一会话同一时间只有一个运行中的 turn。
- Agent Host 是唯一的接纳点：远程 turn 和本机 turn 都由它接纳。本机立即发送也改走 `agentHost.startTurn(DESKTOP_PRINCIPAL, …)`，与现在的排队发送一样，这也是 ADR 0205 D374 第 6 条的要求。现状见 §2.2。
- host-core 在 `begin_turn` 里拒绝第二个运行中的 turn（`crates/host-core/src/sessions.rs:3933`）。这条只作兜底：投递时仍撞上 `AGENT_BUSY`，条目持久地放回队首，会话空闲后重新投递，不标成失败。现在的失败分支读的是 `code`，而 Main 抛出的错误用 `errorCode`，识别不出 `AGENT_BUSY`，要一并修正（§12 第 8 条）。
- 审批先到先得：后到的设备看到已记录的结果。本机和所有远程设备看到同一张审批卡片。
- 远程发起的 turn 在本机界面正常显示，并标注来源设备（§11.3）。

### 9.8 断开与撤回同意

| 情况 | 该远程设备排队中的条目 | 它发起、正在运行的 turn |
|---|---|---|
| 网络断开、中继重启、使用方退出应用 | 保留，继续执行 | 继续 |
| 使用方关闭共享、登出、切换账号 | 取消 | 继续；本机可以随时停止 |
| Host 关闭共享 | 取消 | 继续；本机可以随时停止 |
| 设备被移除 | 取消 | 中止 |

“断网”和“撤回同意”靠端到端的控制记录区分：

- 使用方撤回同意时，在每条路由上发送 `bye { reason, withdrawalId }`。Host 取消该主体的排队条目，回 `bye.ack { withdrawalId }`。
- 使用方按 Host 持久保存“未送达的撤回”。之后任何一次连上这台 Host，先重发 `bye`，收到 `bye.ack` 才清除。界面显示“撤回尚未送达”。
- 兜底：Host 收到中继推送的 `presence.changed`，对方是 `sharing: false` 或 `signedOut: true` 时，也取消该主体的排队条目。中继可以伪造这类推送，最坏只是让条目被取消，等同于拒绝服务；中继扣留推送时，`bye` 的重发最终仍会送达。
- 只是断网，既没有 `bye` 也没有上述推送，就按断网处理，不取消。
- 退出应用不算撤回同意：已排队的远程消息会继续在 Host 上执行。退出时如果还有排队中的远程消息，界面说明这一点，并提供“先取消再退出”。
- 离线时关闭共享，中继看不到。Host 要等使用方下次上线、送达 `bye` 后才取消。界面如实说明。
- 设备移除只看信任链，不依赖 `bye`（§8.7）。
- 撤回同意时直接取消排队条目，不做“暂扣待复核”（理由见 §18）。Agent Host 新增按主体批量取消，事件带原因（§12 第 5 条）；界面明确提示哪些远程消息因撤回同意而没有执行。
- Host 关闭共享时，确认弹窗说明将取消多少条排队中的远程消息、有多少个远程 turn 仍在运行。

### 9.9 Host 重启后的暂扣队列

现状：

- Host 重启后，恢复的队列按整个会话暂扣，等有人以 controller 或 owner 身份 attach 才放行（`packages/agent-host/src/agent-host.ts:423`）。
- attach 不带 role 时取主体的最高角色（`:419`），排序是 owner > controller > approver > viewer（`:1523`）。账号设备主体的最高角色是 controller，所以它一 attach 就会放行。
- `afterQueueMove` 在提前、调整顺序之后无条件放行（`:761`）。
- Desktop 远程客户端订阅会话时会自动 attach，不带 role（`apps/desktop/electron/main/remote/remote-host-connection.ts:134`；另有 `apps/desktop/electron/main/remote/remote-backend.ts:256`、`:359`）。这不代表有人在场。

改动：

- 账号设备主体的 attach、提前、调整顺序都不再放行暂扣的队列。规则按主体类型写进代码，不依赖默认角色的排序。
- 放行要显式动作：新增 controller 级的 `queue/resume`，作为新的能力位协商；界面上是“继续执行队列”。
- 为什么一定要有 `queue/resume`：没有它，Host 重启后，远程用户发的新消息只会排在暂扣条目后面，一直不执行。
- 本机：Desktop 的 bridge 不调用 attach，审查时也没找到本机放行暂扣队列的调用。P0 要先查清本机现在靠什么放行（§19），保持现有本机行为，并补上同样的“继续执行队列”入口和测试。

### 9.10 断线重连与幂等

- B 与中继、A 与中继任一侧断开，或者中继重启，端到端连接都会关闭，A 上运行中的 turn 不受影响。
- B 重连后重新握手、重新 attach，从游标重放事件；游标失效或 A 换了 epoch 时取快照，不编造中间事件。
- 断开时未完成的请求以 `HOST_DISCONNECTED` 失败（`packages/racp/src/client.ts:72`），不自动重放。
- 远程 `turn/start` 一律带幂等键，由使用方生成。同一个 epoch 内用同一个幂等键重试，A 返回原来的接纳结果；前提是原 turn 的记录还在内存里。
  - 幂等表只在内存里，最多 2000 条（`packages/agent-host/src/agent-host.ts:169`）。每个会话在内存里最多保留 200 个 turn，按插入顺序淘汰。
  - A 重启后，只有还在队列里、带幂等键的条目受部分唯一索引保护（`crates/host-core/src/db/schema.rs:168`，`WHERE idempotency_key IS NOT NULL`）。
- 所以 epoch 变化后，客户端不自动重试变更。它先按客户端自选的 `userMessageId`（`packages/agent-host/src/ports.ts:86`）查历史，确认消息是否已在 A 上，再让用户决定。
  - 现有的按幂等键查 turn 只查内存，而且只适用于语音来源的 turn，不能拿来查历史。P4 要确认 `session/history` 是否带 `userMessageId`；不带就新增一个只读查询。
  - 持久化幂等键列入 P6（§16）。

### 9.11 流控与慢客户端

- 每条路由每个方向有一个字节信用窗口，初始 256 KiB，按外层数据帧的字节数计。
- 接收方把一帧解密、放进这条路由的重组缓冲（上限 1 MiB）之后就归还信用，不等整个 RACP 帧处理完。所以大于窗口的 RACP 帧也不会卡死。
- 发送方不能超过窗口。接收方在本地记下自己发出的信用，收到的数据超过就关闭路由，不依赖中继；中继发现超窗口也关闭这条路由。中继伪造 `route.credit`，最多导致路由被关闭。
- `route.credit` 是外层控制帧，中继看得到额度数字，看不到内容。中继为每条路由缓冲的数据因此有上界。
- 慢客户端由 Host 处理：
  - 已有机制：订阅方不确认持久事件时，Host 以 `CLIENT_TOO_SLOW` 关闭订阅（`packages/agent-host/src/event-log.ts:143`）。
  - 缺的是临时事件和字节积压：传输的 `send` 没有返回值（`packages/racp/src/server.ts:41`），临时事件也不计入确认窗口。
  - 改动：端到端传输给每条路由设发送缓冲上限（4 MiB），信用用完且缓冲满时，向 `RacpServer` 发出积压信号；`RacpServer` 先丢临时事件，持久事件放不下就以 `CLIENT_TOO_SLOW` 关闭连接（§12 第 9 条）。
  - 这件事在规范里原本由 Gateway 做；端到端加密后中继看不到事件类型，只能挪到 Host。

### 9.12 共享范围

- 只共享未删除且未归档的本地会话；Host 归档标记为权威状态，归档后从 `session/list` 与所有账号设备隐藏（ADR relay-session-management）。
- 导入的原生 Pi 会话（`native-pi:` 命名空间）不共享。
- 本机正在远程使用的、别的设备上的会话不再转发，不做多跳。
- “本地 Agent + 远程工作区”模式的会话照常暴露，工具仍按现有方式由本机执行。P3 要验证这条路径。
- 远程设备用 `session/create` 新建的会话归属 A，在 A 上执行。
- 以后可以加“此项目不共享”选项；v1 不做。

## 10. API 密钥同步

### 10.1 两种“用密钥”

- **远程使用别人的会话**：模型调用发生在 Host 上，用 Host 自己的密钥。使用方拿不到、也不需要这个密钥。不需要同步。
- **自己的多台设备共用模型配置**：通过账号保险库同步 provider 配置和 API 密钥。各设备在本地解密，写入自己的 provider 与密钥存储。需求里“登录后 API 密钥可以同步使用”指的是这一种。

### 10.2 复用配置同步引擎

host-core 现有的配置同步引擎保留不动的部分：加密、三路合并、冲突处理、墓碑、激活确认、恢复日志、本地变更防抖（`crates/host-core/src/config_sync/coordinator.rs:328`）。调度仍在 host-core 的 coordinator 里；Main 只提供中继凭证，不另建一套调度。host-core 只发出站请求（S3 同步现在就这样做），不监听入站连接。

要改的地方：

1. **传输抽象**：抽出传输接口，方法与现在的 `S3Transport` 一一对应（`get`、`put_if_none`、`put_if_match`、`delete`、`probe`，`crates/host-core/src/config_sync/transport.rs:252`）。`S3Transport` 原样实现它，新增 `RelayTransport`（§10.3）。`configured_transport`（`crates/host-core/src/config_sync/connection.rs:143`）按后端类型选择实现。分派方式（泛型、枚举或 trait 对象）按 host-core 现有的异步写法定，方法签名不变。
2. **vault 头部新版本**：现在的 `VaultHeader.kdf` 是必填字段（`crates/host-core/src/config_sync/crypto.rs:35`），解锁靠口令派生（`:93`），没有无口令的头部。新版本增加“密钥来源”字段：口令（S3，保持原样）或设备包装（账号）。设备包装时没有 kdf。
3. **无口令的建库与加入**：账号后端的 vault key 由 host-core 生成，或从设备包装里解开（§10.4），不从口令派生。
4. **独立的配置命名空间**：现在的连接配置只有一份，给 S3 用。账号后端的配置放在单独的命名空间里，旧版本应用读不到，也就不受影响；S3 的配置保持原样。
5. **IPC 状态**：配置同步的状态类型增加后端判别字段。
6. **错误码**：现在的传输错误用字符串码表示，没有鉴权失败这一类。新增 `CONFIG_SYNC_AUTH_REQUIRED`：中继返回 401 时，coordinator 暂停这个后端，等 Main 推送新令牌后恢复。其他状态码的映射见 §10.3。
7. **回滚检查**：现在读远端 head 只做结构校验（`crates/host-core/src/config_sync/engine_remote.rs:103`），coordinator 只在 head 缺失时拒绝（`crates/host-core/src/config_sync/coordinator.rs:101`），不检查远端历史是否包含本机上次见过的版本。中继可以把保险库退回到某个旧版本（它伪造不了密文，但可以回放旧的）。账号模式下：
   - 远端 head 的历史必须包含本机的 `last_revision_id`，否则暂停同步并提示用户。
   - 远端历史只保留 30 个版本（`crates/host-core/src/config_sync/engine.rs:73`）。本机离线太久时，同样会看不到自己的上一个版本，引擎分不清是回滚还是离线太久，两种情况都提示，由用户选择以远端为准，或以本机为准重新上传。
   - 端到端握手里交换保险库 head 摘要（§9.4）。两台设备看到的 head 互不包含时，提示保险库可能分叉。
8. **兼容性**：按 AGENTS.md §10 补持久格式的兼容性分析和测试，覆盖旧应用读已有数据、新应用读旧数据、新应用写新数据，以及轮换中途重启（§10.6）。

### 10.3 中继对象存储 API

`RelayTransport` 按 vaultId 构造，把引擎的相对路径映射到 `/v1/vaults/{vaultId}/o/{path}`。中继不解析路径的含义。引擎的远端对象路径本身也带 vault_id，所以新旧 vault 的对象不会混在一起。

| 传输方法 | 中继 API | 语义 |
|---|---|---|
| `get` | `GET /v1/vaults/{vaultId}/o/{path}` | 200 返回正文和 ETag；404 表示不存在 |
| `put_if_none` | `PUT …` 带 `If-None-Match: *` | 201 表示成功；412 表示已存在，返回 false |
| `put_if_match` | `PUT …` 带 `If-Match: <etag>` | 200 表示成功；412 表示条件不满足，返回 false |
| `delete` | `DELETE …` | 204；对象不存在也返回 204 |
| `probe` | `GET /v1/vault/probe` | 返回条件写支持情况与配额 |

- ETag 是带引号的强哈希。
- 路径只允许 `A-Za-z0-9._/-`，禁止 `..`，最长 512 字符。
- 体量：单对象默认 1 MiB，单账号默认 64 MiB，可配置。v1 只同步 provider 配置和密钥，数据很小。
- 状态码映射：401 → `CONFIG_SYNC_AUTH_REQUIRED`（新增）；412 → 条件写返回 false；413、507 → 现有的超限错误；429 → 现有的限流错误；5xx → 现有的服务端错误；连接失败和超时 → 现有的网络、超时错误。
- 删除整个 vault：`DELETE /v1/vaults/{vaultId}` 删除该 vault 的全部对象和包装。传输接口没有列举操作，所以由中继按前缀删除。只用于清理已被取代的 vault（§10.6）。
- 鉴权：Main 刷新 access token 后，经私有 host RPC `configSync.account.setCredentials` 推给 host-core。host-core 只在内存里持有 access token，不持有 refresh token。host-core 重启后由 Main 重新推送（§11.6）。

### 10.4 vault key 按设备包装

- 第一台开启同步的已信任设备：host-core 生成 `vaultId` 和 32 字节的 vault key（`configSync.account.createVaultKey`），relay-client 追加 `vault.set { vaultId, generation: 1 }`。
- 为每台有保险库权限的已信任设备，以及当前生效的恢复密钥，各包装一份：
  - host-core 用 HPKE（RFC 9180：DHKEM(X25519, HKDF-SHA256)、HKDF-SHA256、AES-256-GCM）向接收者的 `wrapPub` 加密（`configSync.account.wrapVaultKey`）。`info` 按附录 D 编码，包含账号、`vaultId`、`generation` 和接收者。
  - 接收者是 `deviceId`，或者 `recovery-<恢复包装公钥的指纹>`。
  - relay-client 按附录 D 对包装对象签名（用途 `pi-relay.wrap.v1`），存到 `/v1/vaults/{vaultId}/keys/{recipient}`。
- 接收方必须校验：签名者在签名时是有保险库权限的已信任设备；`vaultId`、`generation` 与链上最新的 `vault.set` 一致。否则中继可以用接收者的公钥包装一把它自己知道的 key，诱导设备用它加密配置。
- 解包：relay-client 校验签名后调用 `configSync.account.unwrapVaultKey`。host-core 用本机的 `wrapPriv` 解开，把 vault key 存到现有位置（`secret:config-sync:{vault_id}:vault-key`，`crates/host-core/src/config_sync/engine.rs:379`）。用恢复密钥解包时，host-core 临时拿到恢复密钥，派生出恢复包装私钥，用完清零。
- vault key 不离开 host-core：Main 只经手包装后的对象和签名，从来拿不到 vault key 本身。
- 为什么放在 host-core：vault key 和 provider API 密钥本来就在 host-core 的密钥存储里，保护级别相同；`wrapPriv` 放在同一处，不增加暴露面。HPKE 也因此只用 Rust 实现一份，用 RFC 9180 的测试向量验证。pi-host 走同一条路径。

### 10.5 同步范围与默认值

- v1 只同步模型服务（provider）配置和 API 密钥，也就是 provider 相关的域加上 `credentials` 类别。现有引擎默认不勾选 `credentials`（`crates/host-core/src/config_sync/domains.rs:331`），“同步 API 密钥”开关对应勾选它。实施前要确认 provider API 密钥的导出确实受这个开关控制（§2.1）。
- 其他域在 P6 逐个验证后再开放。
- 不同步：厂商 OAuth 令牌和 cookie、插件提供的 provider、S3 凭证、设备密钥、vault key、机器密钥，沿用现有排除规则。
- 账号页的“同步 API 密钥”开关：
  - 本机已经在用 S3 同步时，开关禁用，说明原因，并链接到配置同步页。不会悄悄把后端从 S3 换成账号保险库。
  - 配对时的“允许同步 API 密钥”只在信任链上授予保险库权限，不切换新设备的后端。新设备没有配置任何后端时，自动开始账号保险库同步；已经配置了别的后端时，只提示。
- 首次同步时本机已有 provider 配置，走现有的三路合并；冲突在配置同步页处理（页面已有批准、拒绝、恢复）。

### 10.6 移除设备后的轮换

触发条件：链上在最新的 `vault.set` 之后出现以下任一条目，就进入“待轮换”：

- 移除了一台有保险库权限的设备；
- `device.update` 撤销了某台设备的保险库权限；
- 新的恢复密钥生效（§8.6）。

待轮换期间，所有设备停止向旧 vault 上传，仍可读取。

步骤（任何一台在线、有保险库权限的设备都可以执行，由 CAS 决定谁成功）：

1. 从旧 vault 最后拉取、合并一次。
2. host-core 生成新的 `vaultId` 和 vault key，写本地轮换日志，切到新 vault，用合并后的内容建 head。这时新 vault 还没有被链引用，只是暂存。
3. 按将要 CAS 的那个 head 计算接收者：剩余的有保险库权限的设备，加上当前生效的恢复密钥。为每个接收者包装并上传。
4. 以 `expectedHead` 追加 `vault.set { vaultId: 新, generation: 旧 + 1 }`。CAS 失败说明别的设备已经轮换，或者链变了：删除自己的暂存 vault，回到链上最新的 vault，清除日志。
5. 其他设备看到新的 `vault.set`：校验签名者有保险库权限，找到给自己的包装，解开，把 host-core 切过去。新 vault 的 head 已经存在，本机未同步的改动走正常的加入与合并；本机有未处理的待导入时，先提示处理再切换。

崩溃恢复：启动时发现轮换日志，就对照链上最新的 `vault.set`。不是暂存的那个，就删除暂存 vault、回到链上的 vault；是暂存的那个，就清除日志。所以 CAS 之前崩溃只会留下孤立的暂存对象；CAS 之后崩溃，其他设备照常切换。

清理：所有有保险库权限的设备都回执了不小于该 `vault.set` 的 `seq`（§8.7），或者过了 30 天，就用 `DELETE /v1/vaults/{旧 vaultId}` 删除旧 vault；各设备切换后删除旧 vault 的本地 secret。

为什么换新的 `vaultId`，不在原 vault 里升密钥版本：引擎按 vault_id 派生对象密钥和认证数据（`crates/host-core/src/config_sync/crypto.rs:107`），远端路径也带 vault_id。换新 vaultId 不用改这部分引擎逻辑，也不会和旧对象撞路径。

被移除的设备此前下载过的明文收不回。界面提示用户到模型服务商处轮换真正的 API 密钥。

### 10.7 与 S3 同步的关系

- 一台设备同一时间只用一种后端。账号后端的配置在单独的命名空间里（§10.2）。
- 切到账号保险库时暂停 S3 同步，不删除 S3 的本地状态和远端对象；切回 S3 时，原来的数据仍在。
- 不做自动迁移。切换时以本机当前的配置为初始内容；加入一个已有的账号保险库时，走三路合并。

## 11. 客户端改动

### 11.1 代码组织

```text
packages/shared/src/relay/          # TypeBox：中继 HTTP、长连接帧、信任链条目、配对、包装对象、端到端记录、签名内容（附录 D）
packages/relay-client/src/          # 纯 Node，Electron Main 与 pi-host 共用
  account-client.ts                 # 登录、刷新、登出、改口令
  identity.ts                       # 签名密钥、Noise 密钥、deviceId、指纹；SecretBox 适配接口
  signing.ts                        # 附录 D 的签名内容与严格验签
  ledger.ts                         # 拉取、校验、追加、回执；本机签名记录
  pairing.ts                        # 配对码、mac1/mac2、指纹核对
  recovery.ts                       # 恢复密钥、联署、加入后的设备复核
  link.ts                           # 设备长连接、重连
  e2e/noise.ts                      # Noise IK
  e2e/records.ts                    # 记录层、bye 与 bye.ack、信用窗口
  host-connector.ts                 # 握手成功后交给 RacpServer.accept()
  consumer-connector.ts             # 给 RACP 客户端提供 ClientTransportFactory
  vault-keys.ts                     # 包装对象的签名与校验；密封、解封交给 host-core
apps/relay-server/                  # §6
```

现有包的改动：

| 位置 | 改动 |
|---|---|
| `packages/racp` | `ConnectionAuth` 增加 `account-device`；`RacpServer` 增加按主体关闭连接；`authenticator` 改成接口；`ServerConnectionTransport` 增加积压信号；新增 `queue/resume`；`session/create`、`session/configure` 的上限检查放在操作层 |
| `packages/agent-host` | `Principal.kind`；按主体批量取消与中止；投递时回填 `principalSubject`；事件带原因字段；账号设备的 attach、prioritize、reorder 不放行暂扣；投递撞上 `AGENT_BUSY` 放回队首；失败分支的错误字段与 Main 统一 |
| `packages/shared` | `RemoteHostTransport` 增加 `"relay"`；账号 IPC 类型；配置同步状态增加后端判别；turn 事件增加 `reason`、`origin` |
| `crates/host-core` | §10.2 的引擎改动；私有 RPC（§11.2）；`session.beginTurn` 增加上限参数；工具准入取最严的一个 |
| `apps/desktop/electron/main` | 只做装配：`safeStorage` 适配、账号 IPC、Desktop RACP Host、`desktop-host-operations`、中继 Host 接入远程目录、本机立即发送改走 Agent Host、远程文本不做本机展开 |
| `apps/desktop/src` | 账号与远程共享设置页；配置同步页的后端选择；Remote Hosts 页按 transport 分支，中继 Host 拆成单独组件；来源设备标注的小组件 |
| `apps/pi-host` | `account` 子命令（§11.7） |

- 账号逻辑放在 relay-client，不放在 Electron Main：headless 的 pi-host 没有 Main，也要能登录和共享；这也符合“Main 保持薄编排层”的规则。
- 新 TS 模块按仓库约定控制在约 500 行以内。热点文件 `apps/desktop/electron/main/index.ts`、`apps/desktop/src/stores/app-store.ts`、`apps/desktop/src/components/ChatTranscript.tsx` 只加注册或挂载的一两行，不放新逻辑。
- `desktop-host-operations` 要实现完整的会话与项目 catalog（§11.3），预计 400 行左右。

### 11.2 契约

- 中继协议用 TypeBox 定义在 `packages/shared`（它已依赖 `typebox`），服务端和客户端都在边界处校验，不另写手工 schema。
- Desktop IPC 沿用现有做法（TS 类型加 Main 侧校验），新增一组 `account` 调用，通道名按现有命名惯例：
  - `getState`、`signIn`、`signOut`、`setDeviceLabel`、`setRelayUrl`
  - `pairing.create`、`pairing.join`、`pairing.accept`（带指纹核对结果和是否授予保险库权限）、`pairing.cancel`
  - `recovery.create`、`recovery.use`、`recovery.confirmReview`、`recovery.replace`
  - `removeDevice`、`setSharing`、`setSharingPolicy`（上限、只允许本机审批）、`setVaultSync`
  - 事件 `accountChanged`
- 返回渲染进程的状态全部脱敏，不含令牌、私钥、vault key。状态里包含：设备列表与指纹、移除后的回执状态（§8.7）、未送达的撤回（§9.8）、待生效的恢复密钥和醒目提醒（§8.2、§8.6）。配对码只在生成它的设备上显示；恢复密钥只在生成时显示一次。
- RACP 增量（线上协议版本不变）：
  - `ConnectionAuth` 的 `account-device` 是服务端内部类型，不上线。
  - `queue/resume` 作为新的能力位协商。
  - `RemoteHostTransport`（`packages/shared/src/types/remote-host.ts:24`）增加 `"relay"`；旧记录没有 transport 时按 direct 处理（`:76`）。`url` 是必填字段（`:71`），中继 Host 填 `pi-relay://<deviceId>`，只用于显示。
  - turn 事件增加可选的 `reason`（取消、中止的原因）和 `origin`（来源设备 `{ deviceId, label }`）。这是共享契约的增量，配契约测试（§17.1）。
- host-core 新增私有 RPC，只对本机 Main 或 pi-host 开放：
  - `configSync.account.configure`：选择账号后端，设置中继地址和 vaultId。
  - `configSync.account.setCredentials`：推送 access token，只存内存。
  - `configSync.account.createWrapKey`：生成本机的包装密钥对，私钥留在 host-core，返回公钥。
  - `configSync.account.createVaultKey`、`configSync.account.wrapVaultKey`、`configSync.account.unwrapVaultKey`：见 §10.4。
  - `configSync.account.clear`：登出、本机被移除、轮换完成时，清除账号后端的配置、令牌和对应的 vault key。

### 11.3 Desktop 作为 Host

- 现状：只有 pi-host 创建 `RacpServer`。新增 `desktop-racp-host`，复用 `createAgentHostBridge`（`apps/desktop/electron/main/agent-host-bridge.ts:81`）创建的同一个 Agent Host。AgentHost 和 `RacpServer` 共用同一份策略对象（§12 第 10 条）。
- 新增 `desktop-host-operations`，实现完整的 `RacpHostOperations`（`packages/racp/src/host-operations.ts:89`）：
  - 会话 catalog 的方法都是必填（`:36`）：create、configure、fork、rename、deriveTitle、delete、compact，经现有 IPC 或 host RPC 实现。delete 是 owner 操作，远程本来调不到。
  - 项目 catalog（`:50`）：list 照常；register、browse 返回拒绝，它们是 owner 操作。
  - 工作区只读：list、read、diff。
  - 不提供 terminal 和文件、工具类成员，这些方法因此不可用。
  - pi-host 的 operations 依赖 pi-host 自己的 runtime，不能直接复用。
- 附件：`attachment/*` 是 controller 操作，但 Desktop 作为 Host 没有上传暂存区。Desktop 不声明附件能力，RACP 操作层拒绝这些调用。
- 不监听任何端口。唯一入口是握手成功后，host-connector 调用 `accept()`。
- `authenticator` 改成接口后（§12 第 7 条），Desktop 传入一个不支持 direct 配对的实现。
- 本机立即发送改走 Agent Host（§9.7、§12 第 8 条），本机和远程的 turn 由同一个接纳点排序。
- 远程发来的文本不做本机展开（§9.6、§12 第 11 条）：bridge 标明远程来源，Main 的处理器据此跳过 `/mcp:` 这类展开。
- 来源设备标注：turn 事件带 `origin`，本机界面在 turn 上显示来源设备名。v1 不持久化，重新加载后的历史不显示来源；持久化列入 P6。
- 导入的原生 Pi 会话（`native-pi:` 命名空间）不共享。

### 11.4 Desktop 作为使用方

- 信任链过滤在 relay-client 里做：只把已信任、在线、开启共享的设备交给上层。`relay-host-source` 只做适配，为每台这样的设备生成一个 Host，`hostKey = "relay-" + deviceId`。deviceId 不含冒号，满足远程会话 id 的要求（`packages/shared/src/remote-session-id.ts:18`）。
- 复用现有的远程 backend，只把 WebSocket 换成 consumer-connector 提供的 `ClientTransportFactory`，在远程主机的装配处注入（`apps/desktop/electron/main/bootstrap/remote-hosts.ts:169`）。
- 现有装配开启了重连，最多 10 次（`apps/desktop/electron/main/bootstrap/remote-hosts.ts:188`）。工厂没有参数，也不能取消；目标离线时它立即失败，不发 `route.open`，不浪费频率额度（§15），但重连次数会很快耗尽。所以 relay-host-source 在对方重新上线时主动重建连接，不依赖客户端的重连次数。
- 中继 Host 的登记与 direct/SSH 分开保存，合并展示，不迁移已有的配对记录。
- 设备离线时，对应 Host 显示离线，变更返回 `AGENT_UNAVAILABLE`；重新上线后自动重连，不隐式放行暂扣队列（§9.9）。
- 现有远程会话的能力限制（§2.2）照旧，P6 补齐。

### 11.5 设置界面

新增“账号与远程共享”设置页：

1. **中继服务器**：地址、连接状态。
2. **账号**：未登录时是邮箱、口令（首台设备还要开通码）；已登录时显示邮箱、可修改的设备名、退出登录。
3. **本机信任状态**：已信任，或“等待配对”。等待时显示本机指纹，提示在一台已登录的设备上选择“添加设备”生成配对码，或者用恢复密钥。用恢复密钥加入后进入设备复核（§8.6）。
4. **远程共享**：开关（未信任时禁用），打开时弹出 §9.1 的确认文案；状态为关闭、连接中、在线、重连中、离线。子设置：远程 turn 的权限上限（默认 `ask`，放宽时警告）、只允许本机审批。有未送达的撤回时显示提示（§9.8）。
5. **我的设备**：每台设备的名称、平台、指纹、加入时间、在线与共享状态、保险库权限。操作：添加设备（配对码，确认框里比对指纹）、移除设备（之后显示各 Host 的回执状态）、清除待配对设备、生成或更换恢复密钥。待生效的恢复密钥变更、经恢复密钥加入的设备，在这里醒目提示（§8.2）。
6. **同步 API 密钥**：开关、上次同步时间、冲突提示，“查看详情”跳到配置同步页。本机在用 S3 时开关禁用（§10.5）。

其他界面：

- **配置同步页**：现在只认 S3（`apps/desktop/src/components/settings/ConfigSyncPage.tsx:409`）。新增后端选择（S3、账号保险库；未登录或未信任时禁用账号保险库），复用现有的范围、进度、错误展示，以及批准、拒绝、恢复。
- **Remote Hosts 页**：现在按 transport 选择文案（`apps/desktop/src/components/settings/RemoteHostsPage.tsx:339`）。中继 Host 拆成单独的组件展示，标“账号”。配对和移除的处理器拒绝中继的 hostKey，这两件事统一在账号页做。
- **侧边栏与会话**：沿用远程分组，显示设备名和在线状态。本机会话里远程发起的 turn 标注来源设备，用一个单独的小组件，不在 `ChatTranscript.tsx` 里加逻辑。
- 复用现有组件（`apps/desktop/src/features/settings/primitives.tsx`、`apps/desktop/src/components/ui.tsx`）。所有可见文案走 i18n，并接入设置搜索。
- 账号和保险库的流程放在 service 与 hook 里，不进中央 store。

### 11.6 Electron Main 的装配与生命周期

新文件放在 `apps/desktop/electron/main/account/`：

- `account-bootstrap.ts`：用 `safeStorage` 实现 relay-client 的 `SecretBox`，保存签名私钥、Noise 私钥和中继令牌。账号状态单独存一个文件，不写进 `remote-hosts.json`；设备身份按账号分开保存。vault key 和包装私钥不在这里，在 host-core（§10.4）。
- `account-ipc.ts`：薄的 IPC 层，只做校验和转发。
- `desktop-racp-host.ts`、`desktop-host-operations.ts`：§11.3。

中继 Host 的接入放在 `apps/desktop/electron/main/remote/relay-host-source.ts`。

| 事件 | 处理 |
|---|---|
| 退出登录 | 向所有 Host 发 `bye { reason: "signed_out" }`，记下未确认的撤回；上报 `signedOut`；关闭路由和长连接；吊销本设备的令牌族；调用 `configSync.account.clear`。设备仍在信任链上 |
| 关闭共享 | 发 `bye { reason: "sharing_disabled" }`；上报共享已关闭；拒绝新路由；长连接保留 |
| 切换账号 | 对旧账号按退出登录处理；设备身份按账号分开保存，切回来时仍可用 |
| 本机被移除 | 关闭全部连接；清除该账号的设备身份、令牌和 vault key（`configSync.account.clear`）。被移除的身份不能复用，重新加入要生成新身份并重新配对 |
| host-core 重启 | Main 重新推送 access token（`configSync.account.setCredentials`）。账号后端的配置和 vault key 持久保存在 host-core，不用重推 |
| 渲染进程重载 | 不影响 Main 的连接；渲染进程重新订阅状态 |
| 应用退出 | 直接断开，不发 `bye`。Host 按断网处理，已排队的远程消息照常执行（§9.8） |
| 轮换完成 | 删除旧 vault 的本地 secret；满足清理条件后删除远端旧 vault（§10.6） |

### 11.7 headless pi-host（P6）

- 命令：`pi-host account login`、`account join <配对码>`、`account recover`、`account sharing on|off`、`account status`。
- 签名私钥和 Noise 私钥经 relay-client 的 `SecretBox` 适配，存进 host-core 的密钥存储；vault key 和包装私钥本来就在 host-core。读取方式要符合 `docs/spec/03-runtime/14-secrets-storage.md` 的约束，P6 细化。
- 配对码在一台已信任的 Desktop 上生成，在命令行里输入；指纹在命令行里显示，与 Desktop 确认框里的指纹比对。
- pi-host 已有 `RacpServer`（`apps/pi-host/src/app.ts:257`），但用的是具体的 `DeviceTokenAuthenticator`。完成 §12 第 7 条后，host-connector 才能接上。

## 12. Host 侧前置修复（阻塞发布）

1. **权限上限端到端生效。**
   - Desktop：bridge 算出覆盖值（`apps/desktop/electron/main/agent-host-bridge.ts:136`）交给 `agentPrompt`；Main 直接调用 host-core 的 `session.beginTurn`（`apps/desktop/electron/main/ipc/agent-ipc.ts:340`），不带上限；sidecar 收到覆盖值后直接丢弃（`packages/agent-runtime/src/sidecar.ts:578`）。
   - pi-host：`RuntimeService.beginTurn` 不接收上限（`packages/host-runtime/src/runtime-service.ts:525`）。
   - 修法：`session.beginTurn` 增加可选的上限参数，两条路径都传。host-core 在工具准入处（`crates/host-core/src/permissions.rs`）取会话或全局模式、turn 上限、子 Agent 范围、工具访问配置中最严的一个。插话、Plan/Goal 续跑、队列恢复都继承原 turn 的上限，不能抬高。
   - 默认策略下已配对设备豁免上限，所以现在不暴露；启用 `applyCeilingToPairedDevices`，或者出现未配对主体（账号设备主体上线后）时就会暴露。sidecar 的注释自己写着这是待完成的部分。
2. **吊销断开已建立的连接。** `RacpServer` 增加按主体关闭连接、释放订阅的接口；现有 direct 配对的吊销（`session/revoke`）也改为调用它。现状：吊销只改凭据状态，`revokedAt` 只在认证时检查（`packages/racp/src/auth.ts:156`）。
3. **持久权限模式不能被抬高。** 账号设备主体不能通过 `session/create`、`session/configure`、Plan/Goal 目标模式或审批回复，把会话的持久权限模式设到上限以上；直接返回 `FORBIDDEN`，不悄悄降级。`session/create` 和 `session/configure` 的线上 schema 都带 `permissionMode`（`packages/racp/src/operations.ts:87`、`:95`），而 `configure` 的 catalog 方法不带主体（`packages/racp/src/host-operations.ts:39`），所以检查放在 RACP 操作层。远程新建会话不带 `permissionMode` 时，默认值也不能高于上限。
4. **新的主体类型。** `Principal`（`packages/agent-host/src/ports.ts:11`）增加可选的 `kind`，新增 `account-device`：不享受已配对设备的上限豁免，不带 `approverOverride`。重启后恢复的排队条目不需要恢复 `kind`：上限在接纳时已经算好并持久化在 `permission_mode`；暂扣能否放行取决于调用方的主体，不取决于条目的主体。
5. **按主体取消和中止。** Agent Host 新增按 `principalSubject` 批量取消排队条目、中止运行中 turn 的方法；现有的取消接口一次只处理一条。投递时从排队记录回填运行中 turn 的 `principalSubject`，现在投递新建的记录不回填。取消、中止事件带原因字段（§11.2）。
6. **队列放行。** 账号设备的 attach（`packages/agent-host/src/agent-host.ts:423`）、prioritize 和 reorder（经 `afterQueueMove`，`:766`）都不放行暂扣；新增 controller 级的 `queue/resume`（§9.9）。实施前先查清本机现在靠什么放行（§9.9）。
7. **认证器可注入。** `RacpServer` 的 `authenticator` 从具体类改成接口（`packages/racp/src/server.ts:51`）：现在只按类型导入，具体类又有私有成员，别的对象无法按结构替代它。`ConnectionAuth`（`packages/racp/src/auth.ts:127`）增加 `account-device`。
8. **单一接纳点。** 本机立即发送改走 `agentHost.startTurn`（ADR 0205 D374 第 6 条）。投递撞上 `AGENT_BUSY` 时，把条目放回持久化队列的队首，空闲后再投递。统一错误字段：Main 抛出的是 `errorCode`（`apps/desktop/electron/main/ipc/agent-ipc.ts:604`），Agent Host 的失败分支读的是 `code`，所以现在识别不出 `AGENT_BUSY`，会把条目标成失败。这一条在排队投递与立即发送并发时可能已经是现有缺陷，先写复现测试。
9. **积压信号。** `ServerConnectionTransport`（`packages/racp/src/server.ts:41`）增加积压信号；Host 每条路由的发送缓冲有上限；超过阈值时丢临时事件，持久事件放不下时以 `CLIENT_TOO_SLOW` 关闭连接（§9.11）。现有的持久事件确认窗口（`packages/agent-host/src/event-log.ts:143`）保留。
10. **策略单一来源。** bridge 构造 Agent Host 时没有传策略（`apps/desktop/electron/main/agent-host-bridge.ts:266`），`RacpServer` 另有一份（`packages/racp/src/server.ts:57`、`:168`）。改成两者共用同一份策略对象，构造时注入；本机设置修改后在运行时更新。
11. **远程文本不做本机展开。** 远程来源的 turn 文本不经过 `/mcp:` 这类本机展开（`apps/desktop/electron/main/ipc/agent-ipc.ts:243`）：bridge 标明来源，Main 的处理器据此跳过。

第 1、2、8 条不依赖账号方案：第 1 条在启用 `applyCeilingToPairedDevices` 时就会暴露；第 2 条关系到现有 direct 配对的吊销是否生效；第 8 条可能已经影响本机的排队发送。三条都可以先单独修、单独发布。按仓库规定，先写在旧代码上失败的回归测试，再修。

## 13. 失败与生命周期语义

| 情况 | 行为 |
|---|---|
| 使用方断网 | 路由关闭；Host 上它的排队条目和运行中 turn 照常；重连后按游标续接 |
| Host 断网 | 全部路由关闭，本机 turn 照常；长连接按有上限的指数退避重连；重连后先拉信任链（§8.7） |
| 中继重启 | 全部断开；不重放任何变更；双方重连、重新握手、重新 attach |
| Host 重启 | 新 epoch；恢复的队列暂扣，只有 `queue/resume` 或本机放行（§9.9）；使用方拿快照，不自动重试变更（§9.10） |
| host-core 重启 | Main 重新推送 access token；账号后端的配置和 vault key 持久保存，不用重推 |
| 使用方关闭共享、登出、切换账号 | 发 `bye`，Host 取消它的排队条目并回 `bye.ack`；运行中的照常，本机可以停止；`bye` 丢失时靠重发和在线状态兜底（§9.8） |
| 应用退出 | 按断网处理，已排队的远程消息照常执行 |
| Host 关闭共享 | 拒绝新路由，关闭现有路由，取消远程排队条目；运行中的照常 |
| 设备被移除（在线） | 立即断开；取消排队条目，中止它发起的运行中 turn，不回滚、不重放；有保险库权限则轮换 |
| 设备被移除（离线） | 中继拒绝它登录；各 Host 收到信任链更新后取消、中止；移除方显示各 Host 的回执状态（§8.7） |
| 慢客户端 | 信用窗口限速；Host 侧缓冲超限时丢临时事件，丢不了就以 `CLIENT_TOO_SLOW` 关闭 |
| 变更结果不确定 | 同一 epoch 内用同一个幂等键重试；跨 epoch 先查历史（§9.10） |
| 审批竞争 | 先到先得，后到者看到已记录的结果 |
| Host 离线时发起变更 | 返回 `AGENT_UNAVAILABLE`，不在中继上排队 |
| 投递撞上 `AGENT_BUSY` | 条目放回队首，空闲后再投递 |
| 轮换中途崩溃 | 按本地轮换日志收尾：未发布就删除暂存 vault，已发布就照常切换（§10.6） |
| 保险库疑似回滚 | 远端 head 的历史不包含本机最后的修订：暂停同步，提示用户（§10.2） |
| 用恢复密钥加入后尚未复核 | 不接受入站路由，不开启共享，不向保险库上传（§8.6） |
| 信任链达到条目上限 | 只接受 `device.remove`、恢复密钥签名的条目和 `vault.set`（§8.2） |
| 链上出现本机没签过的“本机条目” | 签名私钥可能泄露：停用账号功能并报警（§8.1） |
| 信任链校验失败或分叉 | 停用账号功能，断开全部路由，提示用户；不自动修复 |

## 14. 安全与隐私

### 14.1 威胁模型

| 攻击者 | 能做到 | 做不到 | 靠什么挡住 |
|---|---|---|---|
| 网络窃听者 | 无 | 看到任何内容 | TLS 加端到端加密 |
| 拿到中继数据库的人 | 看到邮箱、口令哈希、设备公钥与名称、元数据、信任链、保险库密文 | 看会话，解开保险库 | 会话不经中继存储；vault key 不由口令派生，只以包装形式存在 |
| 恶意或被攻破的中继 | 拒绝服务；拿元数据；拖延信任链推送（移除后的回执会显示出来）；谎报在线状态造成误取消；回放旧版本保险库 | 伪造设备，读写会话，拿到 API 密钥，配对时调包公钥，让设备签出别的用途的内容 | 信任链签名与按用途分离（§8.1）、Noise、配对 MAC 与指纹核对、包装签名、回滚检查（§10.2） |
| 偷到账号口令的人 | 以待配对设备登录 | 远程控制，读保险库，改口令，看到别的待配对设备 | 新设备要已信任设备确认（核对指纹）或恢复密钥；改口令只能在已信任设备上做；待配对设备只对已信任设备可见 |
| 偷看到配对码、又有口令的人 | 抢先提交 `join` | 骗过核对指纹的用户 | 确认框和新设备上显示的指纹必须一致（§8.5） |
| 偷到一台已信任设备的人 | 控制它能用的所有 Host；拿到它已下载的保险库明文；批准它自己发起的工具调用；移除其他设备；尝试设置自己的恢复密钥 | 被移除后拿到新数据；靠灌条目阻止自己被移除；立即替换已有的恢复密钥 | 在其他设备上或用恢复密钥移除它；轮换保险库；到服务商处轮换 API 密钥；条目频率上限，替换恢复密钥要联署或等 72 小时（§8.2）；只允许本机审批（§9.5） |
| 被攻破的 Host | 读它自己的数据；向使用方发恶意内容 | 拿到使用方的会话和密钥 | 使用方把远程内容当数据，不当指令；v1 没有反向工具中继 |
| 拿到恢复密钥的人（尤其与恶意中继合谋） | 加一台设备（中继可以自己登录一个待配对会话，不需要口令）；用旧恢复密钥联署，替换恢复密钥 | 悄无声息地做这些 | 恢复密钥离线保管；经恢复密钥加入、更换恢复密钥都在所有设备上醒目提醒；发现后移除那台设备、更换恢复密钥。恢复密钥等同账号的根权限，最坏要走管理员重置（§8.8） |

### 14.2 安全要求

- 公网端点只用 TLS 1.2 及以上；URL 里不放凭证。
- 中继没有执行代码、读取密钥、访问 host-core RPC 或 Electron IPC 的接口。
- 每种签名有固定的用途前缀（附录 D）；中继给的字节只作为定长字段放进签名内容；Ed25519 严格校验。
- 每台设备的签名密钥、Noise 密钥、包装密钥分开（§8.1）。
- 日志和审计不含令牌、口令、配对码、恢复密钥、提示词、工具数据、密文；只记元数据，默认保留 30 天。
- 帧、请求体、路由数、订阅数、配对次数、信任链追加频率都有上限；WebSocket 压缩关闭。
- 信用窗口由接收方自己执行，不信中继报的额度（§9.11）。
- 远程内容和工具结果一律当数据，不当指令；远程文本不做本机展开（§9.6）。
- 权限上限在 host-core 的工具准入处强制执行，不只在 RACP 接纳时检查。
- 令牌、签名私钥、Noise 私钥只在 Main（或 pi-host）里；包装私钥和 vault key 只在 host-core 里；渲染进程拿不到任何一样。
- 只用经过审计的标准密码学构造，并通过官方测试向量（Noise、RFC 9180）；不自创算法。

### 14.3 隐私

- 项目方不收集任何数据。
- 自托管中继在用户自己的服务器上保存：账号邮箱、口令哈希、设备公钥、设备名与指纹、信任链与回执、连接元数据、保险库密文、审计元数据。
- 隐私政策第 2 节列出了所有会离开本机的数据，并以“Nothing else.”结尾（`docs/privacy-policy.md:39`）。要把“用户自己配置的中继”加进这个清单：保险库同步会把 API 密钥的密文和设备信息发到中继。
- 管理 CLI 提供 `delete-account`，彻底删除一个账号的数据。

## 15. 初始限额

| 资源 | 起始值 |
|---|---|
| 每账号设备 | 16 |
| 每账号待配对设备 | 4，24 小时过期（§6.5） |
| 每设备并发路由 | 32 |
| 每个 Host 的远程连接 | 16，与 RACP 现有上限一致（`docs/spec/03-runtime/19-remote-agent-control-protocol.md:1231`） |
| 外层数据帧 | 18 字节头，加不超过 65535 字节的 Noise 消息（§6.4） |
| 重组后的 RACP 帧 | 1 MiB（§9.4） |
| 信用窗口 | 每路由每方向 256 KiB（§9.11） |
| Host 每路由发送缓冲 | 4 MiB（§9.11） |
| 心跳 | 30 秒，90 秒超时（§6.4） |
| `route.open` | 每设备每分钟 30 次 |
| 配对信箱 | 5 分钟、单次使用（§8.5）；每账号同时 2 个 |
| 信任链条目 | 每账号 1000 条，`device.remove`、恢复密钥签名的条目和 `vault.set` 不受限；每条 8 KiB（§8.2） |
| 信任链追加频率 | 每设备每小时 20 条，移除和恢复密钥签名的条目不计（§8.2） |
| 恢复密钥替换的等待期 | 72 小时（§8.2） |
| 信任链回执 | 每设备只保留最新一条 |
| 保险库对象 | 单对象 1 MiB，单账号 64 MiB（§10.3） |
| 保险库写入 | 每账号每分钟 120 次 |
| access token / refresh token | 15 分钟 / 30 天，轮换（§7.2） |
| 登录失败 | （账号, IP）5 次后指数退避，最长 15 分钟；每 IP 10 分钟 30 次封 15 分钟（§7.3） |
| `scrypt` 并发 | 4（§7.3） |
| HTTP 请求体 | 64 KiB，保险库对象接口除外（§7.3） |
| 审计保留 | 30 天（§6.6） |
| 幂等表 | 现有：进程内 2000 条，每会话保留 200 个 turn（`packages/agent-host/src/agent-host.ts:169`、`:170`） |
| 旧 vault 清理 | 全部有保险库权限的设备回执，或满 30 天（§10.6） |

这些是起始值，不代表测过的容量。P6 压测后调整。

## 16. 分阶段交付

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 Host 前置修复 | §12 的 11 条；新 ADR 与规范草案（§20） | 真实 Rust/sidecar 路径上，`auto` 会话里上限为 `ask` 的远程 turn 写文件要等审批；吊销后已建立的连接立即断开；本机立即发送与排队投递并发时不丢消息；远程以 `auto` 新建会话被拒；现有 direct/SSH 测试全绿 |
| P1 协议与中继 | `packages/shared` 的中继契约与签名内容（附录 D）；relay-server 的账号、开通码、令牌、限流、设备目录、信任链存储（结构、签名、按种类的签名者、频率与条目上限、CAS）、回执、配对信箱、长连接、按 vaultId 分区的保险库对象、审计、管理 CLI 与管理界面、Docker | 契约测试；签名按用途分离的测试；对象存储与 `S3Transport` 的条件读写用例一致；限流用例 |
| P2 设备信任 | relay-client 的身份与指纹、信任链校验与本机签名记录、配对、恢复与设备复核、恢复密钥的替换规则、移除与回执、长连接；Desktop 账号页的登录、设备、配对、恢复 | 两台设备配对成功；E2E-RELAY-012 的配对与信任链部分；E2E-RELAY-015、016、018 |
| P3 只读共享 | 端到端通道（含 `bye`、重放拒绝）；Desktop RACP Host 与 `desktop-host-operations`；connectors；共享开关；发现；会话列表、详情、attach、历史与事件重放 | E2E-RELAY-001 至 003；E2E-RELAY-012 的数据帧篡改与扣留检测部分；“本地 Agent + 远程工作区”路径的验证 |
| P4 远程控制 | turn 的开始、排队、停止、打断、取消、提前；回答提问；审批；空闲会话的配置、fork、改名、压缩；工作区只读；撤回同意（`bye`、`bye.ack`、在线状态兜底）；`queue/resume`；来源设备标注；远程文本不做本机展开 | E2E-RELAY-004 至 011、E2E-RELAY-017 |
| P5 API 密钥同步 | §10.2 的引擎改动（头部新版本、无口令建库与加入、独立命名空间、后端判别、错误码、回滚检查）；`RelayTransport`；host-core 的包装密钥与 HPKE；`vault.set` 与轮换（含崩溃收尾）；同步开关；配置同步页的后端选择 | 现有 S3 同步测试与 `pnpm test:e2e:config-sync` 全绿；持久格式的兼容性测试；E2E-RELAY-013、014、019、020 |
| P6 加固与补齐 | 压测、soak、故障注入、泄露检查；pi-host CLI；远程插话、附件、改模型；PAKE 短配对码；持久化幂等键；来源设备标注持久化；“此项目不共享”；更多配置同步类别；调整限额 | 各项单独验收 |

依赖：P0、P1、P2 可以并行，P3 要等这三者完成；P4 在 P3 之后；P5 只依赖 P2，可以与 P3、P4 并行。§12 第 1、2、8 条不依赖账号方案，可以先单独发布。

## 17. 测试计划

### 17.1 单元与契约

- **信任链**：伪造签名、seq 跳号、prev 不符、已移除设备签名、未知 signer、创世 hash 不符、同 seq 分叉；按种类的签名者规则（没有保险库权限的 `vault.set`、改别的设备的名字、genesis 不在 seq 0）；达到条目上限和频率上限时仍能追加 `device.remove`；链上出现本机没签过的本机条目时报警。
- **签名按用途分离**：一种用途的签名冒充另一种用途被拒；登录挑战长度不对时拒签；Ed25519 非规范编码被拒。
- **配对**：MAC 正确、错误、过期；重放到别的 pairingId；描述被替换；指纹不一致时不能确认。
- **恢复**：联署校验；伪造链被拒；真恢复公钥但没有联署被拒；替换后旧恢复密钥失效；没有旧联署时等待 72 小时，期间签名设备被移除则作废；复核完成前不接受入站路由、不上传保险库。
- **Noise**：官方测试向量，在 Electron Main 和 Node 两种运行时分别跑；prologue 不一致时握手失败；同一 routeId 的第二个 `hs1` 被拒。
- **记录层**：分片与重组上限；篡改后关闭；`bye` 与 `bye.ack`；未确认的撤回在下一次路由上重发。
- **信用窗口**：大于窗口的 RACP 帧不会死锁；中继伪造额度时接收方关闭路由。
- **包装对象**：签名者不可信、没有保险库权限、vaultId 或 generation 不符时被拒；HPKE 通过 RFC 9180 测试向量；host-core 的密封与 relay-client 的签名、校验互通。
- **令牌**：刷新轮换；重放旧 refresh token 吊销整个令牌族；登出。
- **限流**：（账号, IP）退避，不硬锁账号；邮箱不存在时也做哈希。
- **对象存储**：与 `S3Transport` 共用一组条件读写用例；按 vaultId 删除。
- **配置同步引擎**：新版本头部与旧头部的读写兼容；账号后端的配置在独立命名空间，旧版本应用读不到；回滚检查；`CONFIG_SYNC_AUTH_REQUIRED` 的暂停与恢复；轮换崩溃后的收尾。
- **主体与上限**：账号设备主体不豁免，默认 `ask`；owner 专属操作被拒；`allow-session` 被拒；`session/create`、`session/configure` 不能把持久模式设到上限以上；attach、prioritize、reorder 不放行暂扣，`queue/resume` 放行；投递撞上 `AGENT_BUSY` 放回队首；按主体批量取消与中止只影响该主体。
- **契约测试**：`account` IPC、host-core 的私有 RPC、`queue/resume`、turn 事件的 `reason` 与 `origin`。
- **§12 第 1、2、8 条**：先写在旧代码上失败的回归测试，再修。

### 17.2 集成

- 中继加 PostgreSQL（每个测试上下文独立 schema）加两个 relay-client：登录、配对、在线状态、路由、信用窗口、断线、回执。
- 中继加两个真实 Host（Agent Host、`RacpServer`、假模型）：远程 turn、审批、重连、撤回同意。

### 17.3 三设备场景（E2E-RELAY-*）

一个中继，三台真实 Host A、B、C 在同一账号，D 在另一个账号。

1. **E2E-RELAY-001**：A、B 开启共享，C 不开：A 对 C 不可见；D 看不到 A、B、C。
2. **E2E-RELAY-002**：B 列出 A 的会话并 attach，快照与 A 本机一致。
3. **E2E-RELAY-003**：A、B、C 都开启后同时观看同一会话，事件顺序一致。
4. **E2E-RELAY-004**：B 在 A 上发起 turn：只写 A 的工作区，只调 A 的 provider；B 看到有序事件；A 本机界面显示这个 turn 和来源设备。
5. **E2E-RELAY-005**：A 和 B 同时回答同一个审批：只执行一次，另一方收到 `alreadyResolved`。
6. **E2E-RELAY-006**：B 在 turn 中途断网，用同一个幂等键重试：不产生第二个 turn。
7. **E2E-RELAY-007**：A 重启：使用方按 epoch 拿快照；队列暂扣；B 的 attach、prioritize 都不放行，只有 `queue/resume` 放行。
8. **E2E-RELAY-008**：B 有一个运行中的 turn 和两条排队消息时关闭共享：排队的取消，运行中的继续。只断网时两者都不受影响；B 直接退出应用时，排队的照常执行。
9. **E2E-RELAY-009**：移除 B：B 的路由立即断开，排队条目取消，运行中的 turn 中止，已完成的工具效果不回滚、不重放；移除方看到各 Host 的回执。
10. **E2E-RELAY-010**：A 的会话持久模式为 `auto`，B 的 turn 上限为 `ask`：写文件要等审批，拿不到 `allow-session`；B 以 `auto` 新建会话、把会话改成 `auto`，都被拒。
11. **E2E-RELAY-011**：A 本机立即发送与 B 的 turn 几乎同时到达，两种先后顺序都测：只有一个运行中 turn，另一条进入队列，不丢失。
12. **E2E-RELAY-012**：恶意中继模拟器：篡改数据帧，路由关闭；配对时调包公钥，配对失败；伪造信任链被拒；扣留 `device.remove`，移除方显示该 Host 未回执，持有新 head 的设备与它握手时发现陈旧。
13. **E2E-RELAY-013**：开启 API 密钥同步：B 配对后拿到 provider 配置和密钥；移除有保险库权限的 C 后轮换，C 拿不到之后的版本。
14. **E2E-RELAY-014**：检查中继数据库和日志：找不到夹具里的 API 密钥、提示词、工具参数。
15. **E2E-RELAY-015**：所有已信任设备都丢失，用恢复密钥在新设备 R 上加入：R 复核设备列表、移除不认识的设备、完成轮换；复核前 R 不接受入站路由。
16. **E2E-RELAY-016**：管理员重置信任：仍在线的旧设备发现创世 hash 变化，停用账号功能，不自动信任新链。
17. **E2E-RELAY-017**：中继丢掉 `bye`：B 在下一次路由上重发；在线状态显示 B 已关闭共享时，A 也取消 B 的排队条目。
18. **E2E-RELAY-018**：被盗设备 S：灌信任链条目被限频；S 移除其他设备后，用户用恢复密钥移除 S；S 在没有旧联署时设置的恢复密钥，在等待期内随 S 被移除而作废。
19. **E2E-RELAY-019**：轮换在发布 `vault.set` 之前、之后各崩溃一次：重启后都能收尾，不会卡住。
20. **E2E-RELAY-020**：中继回放旧版本的保险库 head：设备暂停同步并提示回滚，不覆盖本机。

新场景以 Draft 状态写进 `docs/spec/06-delivery/04-e2e-test-plan.md`，自动化之后再更新状态。

### 17.4 需要重跑的现有测试

- `packages/racp`、`packages/agent-host`、`apps/pi-host` 的测试。
- `pnpm test:e2e:remote-mvp`、`pnpm test:e2e:remote-mvp-ui`、`pnpm test:e2e:config-sync`。
- `cargo test -p host-core --locked`。

## 18. 备选方案

| 方案 | 结论 | 理由 |
|---|---|---|
| 中继签发路由凭证、TLS 在中继终止（旧稿） | 否决 | 中继成为唯一信任根，被攻破就能在所有开了共享的设备上执行命令 |
| 复用 `racp-hostlink.v1` | 否决 | 授权来自 Gateway 签发的 route context，Gateway 看得到明文（§9.4） |
| 用登录口令派生 vault key、只凭口令放行 | 否决（§1.4 第 3 条已确认） | 中继数据库泄露后可以离线猜口令；口令一旦泄露，攻击者就能远程控制所有开了共享的设备 |
| 中继同步会话数据库 | 否决 | 两个真相源，排序、删除、崩溃恢复和隐私都会出问题 |
| 中继代理模型调用、随 turn 发送 API 密钥 | 否决 | 中继变成凭证与计费中心 |
| 扩展本机 Web Access | 否决 | 它让登录的浏览器以 owner 身份操作这台安装（`docs/adr/0342-browser-web-access.md`），没有账号设备、RACP 角色和上限语义 |
| 用隧道暴露 host-core 或 Electron IPC | 否决 | 绕过 RACP 契约，形成任意本地权限接口 |
| 本机立即发送继续绕过 Agent Host，只在 Main 把 `AGENT_BUSY` 改成入队 | 只作兜底 | 违反 ADR 0205 D374 第 6 条，仍然有两个接纳点（§9.7） |
| 6 位数字配对码 | 暂不采用 | 没有 PAKE 时中继可以离线猜中；先用 20 字符高熵码，PAKE 短码列入 P6 |
| 只靠配对码、不核对指纹 | 否决 | 偷看到配对码又有口令的人可以抢先加入（§8.5） |
| 一对 X25519 密钥同时用于 Noise 和 HPKE | 否决 | 不同协议的密钥分开（§8.1） |
| 恢复密钥随时可以替换，不要联署 | 否决 | 被盗设备可以借此长期占住账号（§8.2） |
| 撤回同意时“暂扣待复核”排队条目 | v1 不做 | 需要新的持久状态、放行规则、复核界面和迁移；直接取消已经满足“不在无人时执行” |
| 轮换时先发布 `vault.set`，再上传包装和内容 | 否决 | 中途崩溃会让保险库卡住（§10.6） |
| 共享开关拆成“允许被控制”和“使用别人” | 以后可加 | 当前需求是对称共享；拆开能缩小只用、不被用的设备的暴露面 |
| 项目方托管公共中继 | 否决（§1.4 第 1 条已确认：中继由用户自己运营） | 要推翻 D385、重写隐私政策、承担合规与运营 |
| SQLite | 原方案，已替换 | 改为外部 PostgreSQL（ADR 0358）；旧数据不迁移 |
| 多实例中继 | 以后再说 | 需要共享的路由目录与 pub/sub；单实例的路由语义容易测 |

## 19. 待定问题

§1.4 之外还没定的问题：

| 问题 | 本文默认 |
|---|---|
| 首台设备是否强制生成恢复密钥 | 强烈建议，可以跳过；跳过后再补设要等 72 小时（§8.4） |
| 恢复密钥替换的等待期 | 72 小时（§8.2） |
| 设备指纹长度 | 12 个字符（§8.1） |
| 设备名对中继是否可见 | 明文可见；自托管场景可以接受，以后可以加密 |
| pi-host 是否进 v1 | 不进，P6 |
| 中继的 PostgreSQL 驱动 | `pg`（连接池 + `Queryable`），写事务共用一条 advisory lock |
| 远程 turn 上限最高能放宽到哪档 | 允许 `auto`，放宽时警告 |
| 是否默认开放注册 | 否 |
| “同步 API 密钥”开关放在哪 | 账号页放开关，配置同步页显示详情；两处是同一个状态 |
| 来源设备标注是否持久化 | v1 不持久化，P6 |
| 本机现在靠什么放行暂扣队列 | P0 先查清并补测试（§9.9） |
| `session/history` 是否带 `userMessageId` | P4 确认；不带就新增只读查询（§9.10） |
| provider 密钥的导出是否受 credentials 类别控制 | P5 开工前确认（§10.5） |

## 20. 需要同步更新的文档

- 新 ADR：自托管账号中继与设备信任链。逐条写明修订 ADR 0205 的 D373 第 5 条、D375 第 1 条、D375 第 7 条和 D385，并说明本方案遵守 D374 第 6 条（§3）。
- `docs/spec/00-baseline.md`：冻结决定 12 写明只管 Desktop 与 pi-host 进程；远程控制拓扑；升基线版本。
- `docs/spec/08-meta/decisions-log.md`：记录新的默认值（远程上限 `ask`、恢复密钥等待期、初始限额等）。
- `docs/spec/02-architecture/05-remote-agent-control.md`：账号中继拓扑、组件职责、Desktop 作为 Host。
- `docs/spec/03-runtime/19-remote-agent-control-protocol.md`：新增 `pi-relay.e2e.v1`，写明与 `racp-hostlink.v1` 的差异；新增 `queue/resume`；turn 事件的 `reason` 与 `origin`。
- `docs/spec/05-security/02-remote-control-security.md`：账号设备主体、威胁模型。
- `docs/spec/03-runtime/22-config-sync.md`：账号保险库后端、头部新版本、回滚检查、轮换。
- `docs/spec/03-runtime/14-secrets-storage.md`：签名私钥、Noise 私钥、包装私钥、vault key 各存在哪里。
- `docs/spec/06-delivery/04-e2e-test-plan.md`：E2E-RELAY-001 至 020。
- `docs/spec/04-ux/06-settings-ia.md`：账号与远程共享设置页；配置同步页的后端选择。
- `docs/privacy-policy.md`：第 2 节的清单加上用户自己配置的中继；顺带补上现有的 S3 配置同步，审查时发现它也没列。
- `docs/zh-CN/spec/` 下对应的中文镜像。
- 本文的英文原文 `docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.md`，以英文版为准。

## 附录 A：长连接控制帧

```ts
// WebSocket 子协议名：pi-relay.link.v1。文本帧是 JSON，用 type 区分种类。
type LinkFrame =
  | { type: "link.hello"; accessToken: string; deviceId: string }
  | { type: "link.challenge"; nonce: string }          // 32 字节
  | { type: "link.auth"; sig: string }                 // 签名内容见附录 D
  | { type: "link.ready"; serverTime: string }
  | { type: "presence.set"; sharing: boolean; signedOut?: boolean }
  | { type: "presence.changed"; deviceId: string; online: boolean; sharing: boolean; signedOut?: boolean }
  | { type: "ledger.updated"; seq: number; headHash: string }
  | { type: "ledger.acked"; deviceId: string; seq: number }
  | { type: "pairing.event"; pairingId: string; event: "joined" | "accepted" | "closed" }
  | { type: "route.open"; routeId: string; to: string; hs1: string }
  | { type: "route.incoming"; routeId: string; from: string; hs1: string }
  | { type: "route.accept"; routeId: string; hs2: string }
  | { type: "route.reject"; routeId: string; code: string }
  | { type: "route.credit"; routeId: string; bytes: number }
  | { type: "route.close"; routeId: string; code: string }
  | { type: "error"; code: string; message: string };
```

- `nonce`、`sig`、`hs1`、`hs2` 在 JSON 里是 base64url。`routeId` 在 JSON 里是 base64url，在数据帧里是原始 16 字节。`serverTime` 是 ISO 8601。
- `presence.changed` 只推给同账号的设备；对方是否可信，由各设备按本地信任链判断。
- `route.incoming` 的 `from` 是中继的说法，Host 只认握手认证过的公钥（§9.3）。
- `route.credit` 由接收方发出；接收方自己执行窗口，不信中继报的额度（§9.11）。
- `error` 帧在关闭连接之前发送。
- 数据帧格式见 §6.4。`bye`、`bye.ack` 是端到端记录（§9.4），不是长连接帧。

## 附录 B：新增错误码

| 代码 | 含义 |
|---|---|
| `RELAY_AUTH_REQUIRED` | 未登录或令牌失效 |
| `RELAY_RATE_LIMITED` | 触发限流 |
| `RELAY_SETUP_CODE_REQUIRED` | 首次登录需要开通码 |
| `RELAY_ACCOUNT_DISABLED` | 账号被停用 |
| `RELAY_BAD_REQUEST` | schema 不符、多余字段、路径非法、设备公钥与已有行不一致（400）；长连接里也是坏帧的错误码 |
| `RELAY_FORBIDDEN` | 权限不足（403），除 `RELAY_ACCOUNT_DISABLED`、`DEVICE_PENDING`、`DEVICE_BLOCKED` 等专门码以外 |
| `RELAY_NOT_FOUND` | 没有这个路由、账号或资源（404）；配对信箱另有 `PAIRING_EXPIRED` |
| `RELAY_PRECONDITION_FAILED` | 条件写不满足（412，保险库对象的 `If-Match`、`If-None-Match`），客户端按状态码处理 |
| `RELAY_INTERNAL` | 中继内部错误（500），只返回 requestId，细节只进日志 |
| `DEVICE_PENDING` | 设备尚未配对 |
| `DEVICE_BLOCKED` | 设备已被移除或被管理员封禁 |
| `DEVICE_LIMIT` | 超过设备数或待配对设备数上限 |
| `LEDGER_CONFLICT` | 追加时 head 不符（409） |
| `LEDGER_INVALID` | 条目结构、签名或签名者权限不合法 |
| `LEDGER_RATE_LIMITED` | 超过信任链追加频率 |
| `LEDGER_FULL` | 达到条目上限，只接受移除、恢复密钥签名的条目和 `vault.set` |
| `LEDGER_FORK` | 同 seq 不同 hash |
| `LEDGER_STALE` | 补拉不到对方声称的 head |
| `LEDGER_UNSIGNED_SELF` | 链上出现本机没签过的本机条目 |
| `RECOVERY_PENDING` | 恢复密钥替换还在等待期 |
| `RECOVERY_REVIEW_REQUIRED` | 用恢复密钥加入后还没复核设备列表 |
| `PAIRING_EXPIRED` | 配对信箱过期或已用过 |
| `PAIRING_MAC_INVALID` | `mac1` 或 `mac2` 校验失败，信箱作废 |
| `PAIRING_FINGERPRINT_MISMATCH` | 用户核对指纹不一致，取消配对 |
| `PEER_OFFLINE` | 目标设备不在线 |
| `PEER_NOT_SHARING` | 目标设备未开启共享 |
| `PEER_UNTRUSTED` | 对端不在本地信任链上 |
| `ROUTE_LIMIT` | 超过路由数或 `route.open` 频率 |
| `ROUTE_CREDIT_EXCEEDED` | 超过信用窗口 |
| `E2E_HANDSHAKE_FAILED` | Noise 握手失败 |
| `E2E_RECORD_INVALID` | 端到端记录解密失败、类型未知或重组超限 |
| `E2E_REPLAY` | 同一 routeId 收到第二个 `hs1` |
| `VAULT_KEY_UNTRUSTED` | 包装对象的签名者不可信，或 vaultId、generation 不符 |
| `VAULT_QUOTA_EXCEEDED` | 保险库对象或账号容量超限（413、507） |
| `VAULT_ROTATION_PENDING` | 轮换待执行，暂停向旧 vault 上传 |
| `CONFIG_SYNC_AUTH_REQUIRED` | 中继令牌失效，等 Main 重新推送 |
| `CONFIG_SYNC_ROLLBACK_SUSPECTED` | 远端 head 的历史不包含本机最后的修订 |

现有 RACP 错误码（`AGENT_BUSY`、`AGENT_UNAVAILABLE`、`CLIENT_TOO_SLOW`、`FORBIDDEN`、`HOST_DISCONNECTED` 等）保持原义。

## 附录 C：术语

| 术语 | 含义 |
|---|---|
| 中继（pi-relay） | 本设计新增的自托管服务端程序 |
| Host | 拥有并执行会话的设备 |
| 使用方 | 远程使用别的设备的会话的设备 |
| 设备信任链 | 由已信任设备签名、各设备在本地校验的只追加记录 |
| 已信任设备 | 在本地校验通过的信任链上、没有被移除的设备 |
| 设备指纹 | `deviceId` 的前 12 个字符，配对时供用户核对 |
| 配对码 | 已信任设备生成的一次性高熵码，用来加入新设备 |
| 恢复密钥 | 离线保管的随机数；没有已信任设备时用来加设备，权限等同账号的根 |
| 信任链回执 | 设备应用某个 head 后提交的签名确认 |
| 路由 | 两台设备经中继建立的一条逻辑连接，由 `routeId` 标识 |
| 端到端通道 | 路由上的 Noise 加密通道，里面跑 RACP |
| 账号设备主体 | Host 为远程设备构造的 RACP 主体，`kind: "account-device"` |
| 权限上限 | 远程发起的 turn 能达到的最高权限模式 |
| 账号保险库 | 以中继对象存储为后端的配置同步 |
| vault key | 加密保险库内容的密钥；按设备包装，明文只在 host-core 里 |
| 包装密钥 | 每台设备用来经 HPKE 解开 vault key 的 X25519 密钥对，私钥在 host-core 里 |
| 撤回同意 | 使用方关闭共享、登出、切换账号，或 Host 关闭共享 |
| 未送达的撤回 | 使用方已经撤回、还没收到 Host 的 `bye.ack` 的记录 |

## 附录 D：签名与 MAC 的内容格式

所有 Ed25519 签名的内容都是 `context || 0x00 || JCS(payload)`，JCS 指 RFC 8785。

| 用途 | context | payload | 签名者 |
|---|---|---|---|
| 登录证明 | `pi-relay.login.v1` | `{ relayOrigin, deviceId, challenge }`，`challenge` 为 32 字节，base64url | 设备签名私钥 |
| 长连接认证 | `pi-relay.link.v1` | `{ relayOrigin, deviceId, nonce }` | 设备签名私钥 |
| 信任链条目 | `pi-relay.ledger.v1` | 条目去掉 `sig` 与 `cosig` | `signer` |
| 联署 | `pi-relay.ledger.cosign.v1` | 同上 | 新恢复密钥，或旧恢复密钥 |
| 包装对象 | `pi-relay.wrap.v1` | `{ account, vaultId, generation, recipient, enc, ctHash }` | 包装者设备 |
| 信任链回执 | `pi-relay.ack.v1` | `{ account, deviceId, seq, headHash }` | 提交回执的设备 |

- `entryHash = SHA-256(JCS(含 sig 与 cosig 的完整条目))`。
- 签名方只对上表的结构签名，别的一律拒签；中继给的挑战值不是 32 字节时拒签。`relayOrigin` 让一个中继拿到的签名不能拿到另一个中继上用。
- Ed25519 严格校验：拒绝非规范的 S、非规范的点编码和小阶点。

配对：

- `prk = HKDF-Extract(salt = "pi-relay.pairing.v1", S)`，`S` 是配对码对应的 100 位随机数。
- `pairingId = base64url(HKDF-Expand(prk, "id", 8))`；`K = HKDF-Expand(prk, "mac", 32)`。
- `mac1 = HMAC-SHA256(K, JCS({ purpose: "join", account, pairingId, descriptor }))`。
- `mac2 = HMAC-SHA256(K, JCS({ purpose: "accept", account, pairingId, newDeviceId, genesisHash, headHash }))`。

Noise：

- `prologue = JCS({ protocol: "pi-relay.e2e.v1", account, initiator, responder, routeId })`。
- 静态密钥用设备的 `noisePub`；握手载荷只放非秘密信息（§9.4）。

HPKE：

- base 模式，X25519、HKDF-SHA256、AES-256-GCM（RFC 9180）。
- `info = JCS({ purpose: "pi-relay.wrap.v1", account, vaultId, generation, recipient })`。
- `recipient` 是 `deviceId`；恢复密钥用 `"recovery-"` 加恢复包装公钥的指纹。
- `ctHash = SHA-256(enc || ct)`。

