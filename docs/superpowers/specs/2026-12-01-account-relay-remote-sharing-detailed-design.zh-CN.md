# 账号中继与远程会话共享：详细设计

> **Control authorization update ([ADR 0354](../../adr/0354-account-relay-control-consent.md)).**
> This supersedes the Android scan or code-entry steps (A-02/A-03) and any
> assumption that account trust grants mutual control. After same-account sign-in,
> pending Android automatically displays six digits. A Desktop controller can
> also display a code. Enter it and confirm locally on the target Desktop only.
> Consent is one-way and Host-specific. Existing account-trust pairing remains
> separate. The self-hosted relay matches the code; it is not an end-to-end key.
> The remote session channel described below remains a design target.

- 状态：草案，第 1 版，2026-12-01。尚未实现，本文不包含代码改动。
- 上游：[概要设计](2026-12-01-account-relay-remote-sharing-design.zh-CN.md)（第 2 版）。本文只补实现所需的细节；目标、取舍和安全论证以概要设计为准，这里不重复。
- 原型：`docs/design/account-relay-remote-sharing.html`，界面编号见 §0.4。
- 多端：[安卓 App 与多端一致性详细设计](2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)（下称“多端文档”），原型 `docs/design/account-relay-android-app.html`。
- 依据：分支 `feature/远程托管功能` 在 2026-12-01 的代码（提交 `9bda2bdf5`）。`路径:行号` 的写法与概要设计相同。
- 语言：与概要设计相同，先以中文提交，之后补英文原文。
- 概要设计 §1.4 第 4、5 条已确认：远程 turn 默认权限上限为 `ask`；远程设备默认可以审批（`localApprovalOnly: false`，计划/目标批准需显式权限模式，见 ADR remote-session-approvals），本机可勾选“只允许本机审批”收紧。

## 0. 阅读说明

### 0.1 章节与范围

| 章 | 内容 | 主要代码位置 | 编号前缀 |
|---|---|---|---|
| §1 | 总体结构：包与依赖、进程归属、关键流程索引 | — | — |
| §2 | 中继服务端 | `apps/relay-server`；`packages/shared/src/relay/` 的 `http.ts`、`link.ts` | RS |
| §3 | relay-client 与协议核心 | `packages/relay-client`；`packages/shared/src/relay/` 的其余文件 | RC |
| §4 | Host 侧协议与 Agent Host，含概要设计 §12 的前置修复 | `packages/racp`、`packages/agent-host`、`packages/host-runtime`、`packages/agent-runtime`；`crates/host-core` 的会话与权限 | HP |
| §5 | Desktop Main 装配 | `apps/desktop/electron/main/account/`、`apps/desktop/electron/main/remote/relay-host-source.ts`、`apps/desktop/electron/main/ipc/agent-ipc.ts` | DM |
| §6 | host-core 账号保险库 | `crates/host-core/src/config_sync/` | HC |
| §7 | 渲染进程与界面 | `apps/desktop/src`；`packages/shared` 的账号 IPC 类型；`packages/i18n` | UI |
| §8 | 测试设计汇总与追溯 | — | — |
| §9 | 实施任务与阶段计划 | — | — |
| §10 | 与概要设计的差异与待确认 | — | — |

### 0.2 写法约定

- 引用概要设计写“概要设计 §8.5”；引用本文写“§3.4”。
- 代码位置写 `路径:行号`，指向上面“依据”里的代码；新文件只写路径。
- 命名、协议格式、限额数值、错误码沿用概要设计（§15，附录 A、B、D）。本文新增的或与概要设计不同的，在所在章的“差异与待确认”里列出，§10 汇总。
- §2 至 §7 每章先给文件划分和行数预算，再给类型与函数签名、持久格式、算法、状态机、错误处理与清理路径，最后三节固定为“测试设计”“实施任务”“差异与待确认”。
- 测试编号 `T-<前缀>-NN`，任务编号 `<前缀>-NN`，阶段沿用概要设计 §16 的 P0 至 P6，另加 P7（安卓 App，见多端文档）。三设备场景沿用 `E2E-RELAY-NNN`。
- 时序图和状态机用 mermaid；目录树和帧布局用 `text`。
- 新 TS/TSX 模块约 500 行以内，新 Rust 模块约 700 行以内；热点文件（仓库 `AGENTS.md` §7）只加注册或挂载的一两行。

### 0.3 跨章接口归属

跨章的接口只在一处定义，别处只写名字和章号。

| 接口 | 定义 | 使用 |
|---|---|---|
| 中继 HTTP API、设备长连接帧的 schema（`packages/shared/src/relay/http.ts`、`link.ts`） | §2 | §3、§6 |
| 中继侧的路由转发与信用窗口执行 | §2 | §3 |
| 信任链条目、设备描述、配对、包装对象、端到端记录、签名内容的 schema（`packages/shared/src/relay/` 其余文件） | §3 | §2、§4、§6 |
| 协议核心 `@pi-harbor/relay-client/protocol`：附录 D 的编码、严格验签、信任链折叠校验，不做 I/O | §3 | §2 直接复用，不另写一份 |
| `AccountService`、`SecretBox`、`VaultCryptoPort`、host-connector、consumer-connector | §3 | §5 |
| 使用方侧的信用记账；`bye` 与 `bye.ack` 记录 | §3 | §4 |
| `account-device` 认证结果、账号设备主体、按主体关闭连接、`queue/resume`、积压信号、turn 事件的 `reason` 与 `origin`、`session.beginTurn` 的上限参数、共享策略对象 | §4 | §3、§5、§7 |
| `account-ipc` 的 Main 侧实现、账号状态文件、生命周期事件 | §5 | — |
| host-core 私有 RPC `configSync.account.*` | §6 | §5 实现 `VaultCryptoPort` |
| 轮换状态机：编排位置、步骤、本地轮换日志、崩溃收尾 | §6 | §3 提供签名与追加原语，§5 装配 |
| 账号 IPC 契约：通道、请求与返回类型、脱敏的 `AccountState`、`accountChanged`、preload | §7 | §5 实现 |
| 错误码到界面文案的映射 | §7 | — |
| 打包时的中继配置、`CryptoProvider` 与 `WebSocketFactory`、`@pi-harbor/racp/client`、`events/subscribe` 的 `kinds` | 多端文档 | §2、§3、§4、§5、§7 |

### 0.4 原型界面编号

原型是一个静态 HTML 文件，左侧按编号列出界面，每个界面附说明和可切换的状态。§7 按编号给出每个界面的组件、状态与 IPC 调用。

| 编号 | 界面 | 概要设计 |
|---|---|---|
| P-01 | 账号与远程共享总览（已信任、已开启共享） | §11.5 |
| P-02 | 登录；首台设备用开通码开通 | §7.1、§8.4 |
| P-03 | 首台设备引导设置恢复密钥（可跳过） | §8.4、§8.6 |
| P-04 | 新设备“等待配对”，显示本机指纹 | §8.5 |
| P-05 | 已信任设备“添加设备”：配对码与倒计时 | §8.5 |
| P-06 | 配对确认弹窗：核对指纹、“允许同步 API 密钥” | §8.5、§10.5 |
| P-07 | 远程共享开关的确认、五种连接状态、子设置 | §9.1、§11.5 |
| P-08 | 我的设备列表、清除待配对设备 | §8.5、§11.5 |
| P-09 | 移除设备确认与各 Host 的回执状态 | §8.7、§10.6 |
| P-10 | 生成与更换恢复密钥、72 小时等待期提示 | §8.2、§8.6 |
| P-11 | 用恢复密钥加入后的设备复核 | §8.6 |
| P-12 | 同步 API 密钥 | §10.5、§11.5 |
| P-13 | 云同步页（概要设计称“配置同步页”）的后端选择 | §10.2、§10.7、§11.5 |
| P-14 | Remote Hosts 页里的中继 Host | §11.5 |
| P-15 | 侧边栏的远程设备分组、离线状态 | §11.4、§11.5 |
| P-16 | 来源设备标注、远程 turn 的审批 | §9.5、§9.7、§11.3 |
| P-17 | Host 重启后的暂扣队列与“继续执行” | §9.9 |
| P-18 | 撤回同意与未送达的撤回 | §9.8 |
| P-19 | 安全告警 | §8.1、§8.3、§8.6、§8.7 |
| P-20 | 退出登录、切换账号 | §9.8、§11.6 |
| P-21 | 管理员重置信任后的旧设备 | §8.8 |
| A-01 至 A-14 | 安卓 App 的界面，见 `docs/design/account-relay-android-app.html` | 多端文档 §0.4 |

## 1. 总体结构

本章只给全局视图。每个组件的细节在所在的章，这里不重复。

### 1.1 包与依赖

新增和改动的位置：

```text
packages/shared/src/relay/   TypeBox 契约：http.ts、link.ts（§2）；其余文件（§3）
packages/relay-client/       新包 @pi-harbor/relay-client，纯 Node（§3）
  ./protocol 子路径          附录 D 的编码、严格验签、信任链折叠校验；不做 I/O
apps/relay-server/           新应用 @pi-harbor/relay-server（§2）
packages/racp                account-device 认证、按主体关闭连接、queue/resume、积压信号（§4）
packages/agent-host          主体类型、按主体取消与中止、暂扣规则、AGENT_BUSY 处理（§4）
packages/host-runtime        RuntimeService.beginTurn 的上限参数（§4）
packages/agent-runtime       sidecar 不再丢弃上限覆盖值（§4）
crates/host-core             session.beginTurn 上限与工具准入（§4）；config_sync 账号后端（§6）
apps/desktop/electron/main   account/ 目录、relay-host-source、本机立即发送改走 Agent Host（§5）
apps/desktop/src             账号与远程共享设置页及相关界面（§7）
packages/i18n                新增文案（§7）
apps/pi-host                 account 子命令，P6（§5 只列清单）
```

依赖方向：

```text
apps/relay-server        ──► @pi-harbor/relay-client/protocol ──► @pi-harbor/shared
apps/desktop（Main）     ──► @pi-harbor/relay-client ──► @pi-harbor/racp、@pi-harbor/shared
apps/desktop（Main）     ──► @pi-harbor/agent-host、@pi-harbor/racp（desktop-racp-host）
apps/desktop（Renderer） ──► @pi-harbor/shared（账号 IPC 类型）
apps/pi-host（P6）       ──► @pi-harbor/relay-client
Main、pi-host ── 私有 RPC ──► host-core（configSync.account.*、session.beginTurn）
```

- relay-server 的 `package.json` 不声明 `@pi-harbor/racp`、`@pi-harbor/agent-host`，因为中继不解析 RACP（概要设计 §9.4）。它只从 `@pi-harbor/relay-client/protocol` 导入，不导入包的根入口。
- relay-client 不依赖 Electron。`safeStorage` 只出现在 Main 的 `SecretBox` 实现里（§5）。
- Renderer 不依赖 relay-client，只用 `packages/shared` 里的账号 IPC 类型（§7）。
- `packages/shared` 只放 schema 和类型，不放密码学实现。

### 1.2 进程归属与数据位置

| 数据 | 所在进程 | 存放 | 定义 |
|---|---|---|---|
| 设备签名私钥、Noise 私钥 | Desktop Main（relay-client 使用） | `safeStorage` 加密的单独文件，按账号分开 | §3（`SecretBox`）、§5 |
| 中继 access token、refresh token | Main；access token 另经私有 RPC 推给 host-core | Main 同上；host-core 只放内存 | §5、§6 |
| 信任链副本、固定的创世哈希、本机签名记录、未送达的撤回 | Main（relay-client） | 账号状态文件，不写进 `remote-hosts.json` | §3、§5 |
| vault key、包装私钥、轮换日志 | host-core | host-core 密钥存储；轮换日志位置见 §6 | §6 |
| 会话、`turn_queue` | host-core | Desktop 自己的 SQLite | §4 |
| 账号、令牌哈希、设备目录、信任链、回执、配对信箱、保险库密文对象、审计 | relay-server | 中继自己的 PostgreSQL（ADR 0358） | §2 |
| 脱敏的 `AccountState` | Renderer | 只在内存里，不落盘 | §7 |

### 1.3 运行时组件

```text
Host 侧（设备 A）
  Main
    AccountService（relay-client）── 设备长连接 ──► pi-relay
    host-connector ── 握手成功 ──► RacpServer.accept()（desktop-racp-host，§5）
      RacpServer ──► AgentHost（与 bridge 同一个实例）──► host-core session.beginTurn（带上限）
    VaultCryptoPort ──► host-core configSync.account.*
  host-core
    RelayTransport ── HTTPS ──► pi-relay 对象存储

使用方侧（设备 B）
  Main
    AccountService ── presence ──► relay-host-source ──► 远程主机目录（hostKey = relay-<deviceId>）
    远程 backend ──► RACP 客户端 ──► consumer-connector 提供的 ClientTransportFactory
  Renderer
    侧边栏远程分组、远程会话（沿用现有远程会话界面）
```

同一台设备可以同时是 Host 和使用方，两侧的组件同时存在。

### 1.4 关键流程索引

| 流程 | 起点 | 经过的组件 | 详细设计 | 原型 |
|---|---|---|---|---|
| 首台设备开通 | 账号页用开通码登录 | AccountService → 中继登录与创世追加 → 恢复密钥 | §2、§3 | P-02、P-03 |
| 添加设备 | 已信任设备上“添加设备” | 配对（两端）→ 配对信箱 → 信任链追加 → 包装 vault key | §2、§3、§6 | P-04 至 P-06 |
| 用恢复密钥加入 | 新设备上“使用恢复密钥” | 恢复 → 信任链追加 → 设备复核 → 解包 → 轮换 | §3、§6 | P-11 |
| 移除设备 | 设备列表“移除” | 信任链追加 → 中继封禁 → 各 Host 断开、取消、中止 → 回执 → 轮换 | §2、§3、§4、§6 | P-09 |
| 开启共享与发现 | 远程共享开关 | AccountService → 长连接 presence → relay-host-source | §3、§5 | P-07、P-14、P-15 |
| 远程打开会话 | 侧边栏远程分组 | consumer-connector → `route.open` → host-connector → RacpServer → desktop-host-operations | §2、§3、§4、§5 | P-15 |
| 远程发起 turn 与审批 | 远程会话的输入框 | RACP → Agent Host 接纳 → host-core 工具准入（取最严的上限） | §4、§5 | P-16 |
| Host 重启后继续队列 | “继续执行队列” | `queue/resume` → Agent Host | §4、§7 | P-17 |
| 撤回同意 | 关闭共享、退出登录、切换账号 | `bye` 与 `bye.ack`、撤回专用路由、presence 兜底 | §2、§3、§4、§5 | P-18、P-20 |
| API 密钥同步与轮换 | “同步 API 密钥”开关 | host-core coordinator → RelayTransport → 中继对象存储；`vault.set` | §2、§3、§6 | P-12、P-13 |
| 安全告警 | 信任链校验、握手时的新鲜度比较 | 信任链校验 → AccountService 状态 → 界面 | §3、§7 | P-19、P-21 |

### 1.5 跨章时序：远程打开会话并发起 turn

```mermaid
sequenceDiagram
  participant BR as B Renderer
  participant BM as B Main
  participant R as pi-relay
  participant AM as A Main
  participant AH as A RacpServer 与 AgentHost
  participant AC as A host-core
  BR->>BM: 打开远程会话（hostKey relay-A）
  BM->>R: route.open（routeId、to A、hs1）
  R->>AM: route.incoming（routeId、from B、hs1）
  Note over AM: 已拉取过信任链。检查共享开关与连接数，校验 hs1 与信任链新鲜度
  AM->>R: route.accept（routeId、hs2）
  R->>BM: 转发 hs2
  AM->>AH: accept（account-device 主体，端到端传输）
  Note over BM,AH: 之后的 RACP 帧都在 Noise 通道里，中继只按 routeId 转发密文
  BM->>AH: connection/initialize、session/attach
  BR->>BM: 发送消息
  BM->>AH: turn/start
  AH->>AH: 接纳（与本机发送共用一个接纳点）
  AH->>AC: session.beginTurn（上限 ask）
  AC-->>AH: 工具调用等待审批
  AH-->>BM: 审批事件（带 origin）
  BM-->>BR: 审批卡片
```

其余流程的时序在上表“详细设计”一列所指的章里。

## 2. 中继服务端

本章是概要设计 §6、§7 以及 §8 中继一侧的实现。按 §0.3，本章定义中继 HTTP API 与设备长连接帧的 schema（`packages/shared/src/relay/http.ts`、`link.ts`），以及中继侧的路由转发和信用窗口执行。信任链条目的结构、签名和签名者检查直接调用 §3.4 的协议核心，不另写一份。中继不运行 Agent，不解密任何内容（概要设计 §6.7）。

### 2.1 工程结构与依赖

| 文件（`apps/relay-server/`） | 内容 | 预算 |
|---|---|---|
| `src/index.ts` | 装配：配置、数据库与迁移、各服务、HTTP、长连接、管理套接字、清扫任务、优雅退出 | 150 |
| `src/config.ts` | 环境变量的 TypeBox 校验；`LIMITS` 常量（概要设计 §15） | 160 |
| `src/http/server.ts` | Fastify 实例、错误体、状态码映射、请求体上限、日志脱敏 | 220 |
| `src/http/routes-auth.ts` | `/v1/info`、`/v1/health`、`/v1/auth/*` | 260 |
| `src/http/routes-devices.ts`、`routes-ledger.ts`、`routes-pairings.ts`、`routes-vault.ts` | 只做协议转换，调用对应服务 | 各 ≤220 |
| `src/auth/accounts.ts` | 登录、开通、注册、改口令 | 340 |
| `src/auth/password.ts` | scrypt 与并发信号量 | 120 |
| `src/auth/tokens.ts` | 签发、轮换、重放检测、吊销、校验 | 240 |
| `src/auth/limiter.ts` | （账号, IP）退避、IP 封禁、未鉴权接口限速、挑战值 | 220 |
| `src/devices/directory.ts` | 设备行、待配对上限与过期、清除、在线状态表 | 260 |
| `src/ledger/store.ts` | 追加、分页、回执、信任状态缓存 | 340 |
| `src/pairing/mailbox.ts` | 信箱状态机与清扫 | 240 |
| `src/link/hub.ts` | 长连接握手、心跳、控制帧分发、在线状态推送 | 380 |
| `src/link/routes.ts` | `route.*`、数据帧转发、信用窗口、级联关闭 | 360 |
| `src/vault/store.ts` | 对象条件读写、包装对象、配额、整库删除、孤立回收 | 360 |
| `src/audit/audit.ts` | 写入与保留期清理 | 120 |
| `src/admin/socket.ts`、`src/admin/cli.ts` | 管理套接字与 CLI | 各 ≤260 |
| `src/db/postgres.ts`、`migrations.ts`、`relay-db.ts` | 连接池与事务/advisory lock、迁移 | 各 ≤300 |
| `Dockerfile`、`deploy/compose.yaml`、`deploy/Caddyfile` | §2.11 | — |

- Node 版本与仓库一致：根 `package.json` 的 `engines` 是 `node >=22.19.0`、`pnpm >=10`。
- 依赖：`ws`（仓库已用 8.21.1，同版本）、`typebox`（`packages/shared` 已依赖 `^1.3.13`）、`fastify`（v5，新增）。测试用仓库 packages 已在用的 vitest。不用 `@fastify/rate-limit`：登录限流要按（账号, IP）计，统一在 `auth/limiter.ts` 实现。WebSocket 直接用 `ws` 挂在 Fastify 底层 server 的 `upgrade` 事件上。
- 数据库用外部 PostgreSQL，驱动是 `pg`（连接池）。驱动只出现在 `db/`，仓储接口不暴露驱动类型；`RelayDb.tx` 在每条连接上 `BEGIN` 后取同一条事务级 advisory lock，保持原来单写者的串行化语义。所有查询都是异步的，仓储和路由返回 Promise。
- 依赖方向：只依赖 `@pi-harbor/shared` 和 `@pi-harbor/relay-client/protocol`（§1.1）。不声明 `@pi-harbor/racp`、`@pi-harbor/agent-host`，pnpm 的严格解析会挡住误引入。
- 单进程。数据库调用是异步的（`pg` 连接池），`scrypt` 放在 libuv 线程池里异步执行。

### 2.2 配置

| 变量 | 默认 | 校验与含义 |
|---|---|---|
| `RELAY_PUBLIC_URL` | 必填 | `https://` URL；主机是回环地址或 `RELAY_DEV=1` 时允许 `http://`。它的 origin 就是附录 D 签名内容里的 `relayOrigin` |
| `RELAY_DATABASE_URL` | 无，必填 | PostgreSQL 连接（`postgres://` 或 `postgresql://`，可带 host/database/options）；错误信息不回显值 |
| `RELAY_DATA_DIR` | `/data` | 可写目录，放 `admin.sock` |
| `RELAY_LISTEN` | `127.0.0.1:8787` | `host:port`。非回环地址需要 `RELAY_DEV=1`，否则拒绝启动（概要设计 §6.6） |
| `RELAY_TRUST_PROXY` | `0` | `1` 时按 `X-Forwarded-For` 取客户端 IP |
| `RELAY_OPEN_SIGNUP` | `0` | `1` 时开放 `POST /v1/auth/register` |
| `RELAY_AUDIT_RETENTION_DAYS` | `30` | 1 至 365 |
| `RELAY_VAULT_MAX_OBJECT_BYTES` | `1048576` | 1 KiB 至 16 MiB |
| `RELAY_VAULT_MAX_ACCOUNT_BYTES` | `67108864` | 不小于单对象上限 |
| `RELAY_DEV` | `0` | 新增。开发模式：放开监听地址和 `http://` 限制 |
| `RELAY_LOG_LEVEL` | `info` | 新增。任何级别都不输出被脱敏的字段 |
| `RELAY_ADMIN_USERNAME` | `admin` | 新增。唯一管理员账号，1 至 64 个 `[A-Za-z0-9._@-]` 字符；表单登录与 HTTP Basic 共用 |
| `RELAY_ADMIN_SECRET` | 未设置 | 新增。设置后开启自托管管理界面（§2.10），作管理员密码；未设置或为空时整条管理路径落到普通 404 |
| `RELAY_ADMIN_PATH` | `/admin` | 新增。管理界面的路径前缀，不能是 `/v1`，也不能以 `/v1/` 开头 |

配置在启动时一次性校验，失败就打印原因并以非零码退出。概要设计 §15 的其余限额写成 `config.ts` 里的 `LIMITS` 常量，不开放成环境变量，P6 压测后再决定哪些要开放。

### 2.3 数据模型与迁移

在概要设计 §6.5 的基础上加了几列（标“新增”），用于创世保护、刷新重放检测、限频统计和在线状态兜底：

```sql
CREATE TABLE schema_version (version INTEGER NOT NULL);
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                 -- base64url，16 字节
  email TEXT NOT NULL UNIQUE,          -- 去空白、转小写后的值
  password_hash TEXT,                  -- scrypt$N$r$p$salt$hash；开通前为 NULL
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  genesis_device_id TEXT,              -- 新增：创世前唯一能追加 genesis 的设备
  created_at INTEGER NOT NULL);
CREATE TABLE setup_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('activate','reset')),
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE devices (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  sign_pub TEXT NOT NULL, noise_pub TEXT NOT NULL, wrap_pub TEXT NOT NULL,
  label TEXT NOT NULL, platform TEXT NOT NULL,
  client_version TEXT,                 -- 新增
  relay_state TEXT NOT NULL CHECK (relay_state IN ('pending','active','blocked')),
  sharing INTEGER NOT NULL DEFAULT 0,  -- 新增：最后一次上报的共享状态
  signed_out INTEGER NOT NULL DEFAULT 0, -- 新增：最后一次上报的登出状态
  created_at INTEGER NOT NULL, last_seen_at INTEGER,
  PRIMARY KEY (account_id, device_id));
CREATE TABLE auth_sessions (           -- 每行一个 refresh token，同一令牌族共用 family_id
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL,
  family_id TEXT NOT NULL, refresh_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,                  -- 新增：已被轮换；再用即为重放
  revoked_at INTEGER,
  FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE);
CREATE INDEX auth_sessions_family ON auth_sessions(family_id);
CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL);
CREATE TABLE ledger_entries (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, entry_hash TEXT NOT NULL,
  kind TEXT NOT NULL, signer TEXT NOT NULL,   -- 新增：限频统计用
  body_json TEXT NOT NULL,                    -- 完整条目，含 sig 与 cosig
  relay_appended_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, seq), UNIQUE (account_id, entry_hash));
CREATE INDEX ledger_signer_time ON ledger_entries(account_id, signer, relay_appended_at);
CREATE TABLE ledger_acks (
  account_id TEXT NOT NULL, device_id TEXT NOT NULL,
  seq INTEGER NOT NULL, head_hash TEXT NOT NULL, sig TEXT NOT NULL, received_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id));
CREATE TABLE pairings (
  pairing_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  creator_device_id TEXT NOT NULL,
  joiner_device_id TEXT,               -- 新增
  state TEXT NOT NULL CHECK (state IN ('created','joined','accepted','closed','expired')),
  join_json TEXT, accept_json TEXT, expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL);        -- 新增
CREATE TABLE vault_objects (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  vault_id TEXT NOT NULL, path TEXT NOT NULL, etag TEXT NOT NULL,
  size INTEGER NOT NULL, body BLOB NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, vault_id, path));
CREATE TABLE vault_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  vault_id TEXT NOT NULL, recipient TEXT NOT NULL,
  wrapper_device_id TEXT NOT NULL, wrapped_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, vault_id, recipient));
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT, device_id TEXT, kind TEXT NOT NULL, peer_device_id TEXT, route_id TEXT,
  bytes_up INTEGER, bytes_down INTEGER, outcome TEXT, detail TEXT, created_at INTEGER NOT NULL);
CREATE INDEX audit_time ON audit_events(created_at);
```

- `audit_events.detail` 是模式版本 2 加的列：`ledger.append` 用它记 seq 与条目种类（§2.10），不存任何请求里的值。
- 时间在库里存整数毫秒，接口里用 ISO 8601。所有查询都带令牌里的 `account_id`，账号之间互相读不到（概要设计 §7.1）。
- 连接参数：`pg` 连接池（默认上限 10 条连接）；每条写事务在 `BEGIN` 后取同一条 `pg_advisory_xact_lock`，事务结束自动释放，保持单写者串行化。
- 迁移：`migrations.ts` 里是按版本编号的 PostgreSQL DDL 列表。启动时在一个事务里执行未应用的版本，并把 `schema_version` 更新为最新版本。库的版本高于代码的版本时拒绝启动，防止旧版本中继写坏新库。数据库备份由运维用 `pg_dump`/`pg_basebackup` 完成，中继不再做迁移前备份。
- 仓储接口只暴露异步方法和领域类型，不暴露驱动：

```ts
interface RelayDb {
  tx<T>(mode: "deferred" | "immediate", fn: () => T): T;
  accounts: AccountRepo; setupCodes: SetupCodeRepo; devices: DeviceRepo; sessions: SessionRepo;
  ledger: LedgerRepo; pairings: PairingRepo; vault: VaultRepo; audit: AuditRepo;
}
interface LedgerRepo {
  head(accountId: string): { seq: number; entryHash: string } | null;
  list(accountId: string, afterSeq: number, limit: number): LedgerRow[];
  insert(row: LedgerRow): void;
  count(accountId: string): number;
  countRateLimited(accountId: string, signer: string, sinceMs: number): number; // 不计 device.remove 与恢复密钥签名的条目
  clear(accountId: string): void;
}
```

### 2.4 HTTP API

约定沿用概要设计 §6.3：前缀 `/v1`，JSON，错误体 `{ code, message }`，令牌只放在 `Authorization: Bearer` 头里。请求 schema 都是严格的（不允许多余字段）；响应按 schema 序列化，只输出声明过的字段。请求体上限 64 KiB，保险库对象接口按 `RELAY_VAULT_MAX_OBJECT_BYTES` 另算。

`packages/shared/src/relay/http.ts` 导出这些 TypeBox schema：`RelayErrorBody`、`InfoResponse`、`ChallengeResponse`、`LoginRequest`、`RegisterRequest`、`TokenResponse`、`RefreshRequest`、`PasswordRequest`、`DeviceListResponse`、`DeviceSelfPatch`、`LedgerPage`、`LedgerAppendRequest`、`LedgerAppendResponse`、`AckRequest`、`AckList`、`PairingCreateRequest`、`PairingJoinRequest`、`PairingAcceptRequest`、`PairingStatus`、`VaultProbe`。条目、设备描述、配对载荷、包装对象的 schema 引用 §3.3 的定义。

状态码与错误码：

| 状态码 | 错误码 |
|---|---|
| 400 | `RELAY_BAD_REQUEST`（新增）：schema 不符、多余字段、路径非法、公钥与已有设备行不一致 |
| 401 | `RELAY_AUTH_REQUIRED`：没带令牌、令牌失效、口令或证明不对；`RELAY_SETUP_CODE_REQUIRED` |
| 403 | `RELAY_ACCOUNT_DISABLED`、`DEVICE_PENDING`、`DEVICE_BLOCKED`、`DEVICE_LIMIT`、`LEDGER_INVALID`、`LEDGER_FULL`、`VAULT_KEY_UNTRUSTED`；其余权限不足用 `RELAY_FORBIDDEN`（新增） |
| 404 | `RELAY_NOT_FOUND`（新增）；配对信箱不存在、过期或已用过用 `PAIRING_EXPIRED` |
| 409 | `LEDGER_CONFLICT`（带当前 head）；删除链上当前 vault 用 `VAULT_ROTATION_PENDING` |
| 412 | 条件写不满足，错误码 `RELAY_PRECONDITION_FAILED`（新增）；客户端按状态码处理 |
| 413、507 | `VAULT_QUOTA_EXCEEDED`（单对象、账号总量） |
| 429 | `RELAY_RATE_LIMITED`、`LEDGER_RATE_LIMITED`，带 `Retry-After` |
| 500 | `RELAY_INTERNAL`（新增），只返回 requestId，细节只进日志 |

“已信任设备”指中继视角下 `relay_state = active`。`pending` 设备调用要求已信任的接口时返回 403 `DEVICE_PENDING`。

| 接口 | 鉴权 | 要点 |
|---|---|---|
| `GET /v1/info` | 无 | `{ protocol: "pi-relay.v1", origin, openSignup }` |
| `GET /v1/health` | 无 | 数据库可读返回 200，否则 503 |
| `POST /v1/auth/challenge` | 无 | 32 字节随机值，内存保存 60 秒，只用一次 |
| `POST /v1/auth/register` | 无 | 新增，只在 `RELAY_OPEN_SIGNUP=1` 时开放。`{ email, password, device }`，返回同 login（§2.5） |
| `POST /v1/auth/login` | 无 | §2.5 |
| `POST /v1/auth/refresh` | refresh token | 轮换；重放吊销整个令牌族（§2.5） |
| `POST /v1/auth/logout` | access token | 吊销本设备的令牌族 |
| `POST /v1/auth/password` | 已信任设备 | `{ oldPassword, newPassword }`；吊销其他设备的令牌族 |
| `GET /v1/devices` | access token | 已信任设备看到全部；待配对设备只看到自己（概要设计 §8.5） |
| `PATCH /v1/devices/self` | access token | `{ platform?, clientVersion? }`。设备名以信任链里的 `device.update` 为准 |
| `DELETE /v1/devices/{deviceId}` | 已信任设备 | 新增。只能清除 `pending` 设备：吊销令牌、删除设备行、推送 `presence.changed` |
| `GET /v1/ledger?after=<seq>` | access token | 每页最多 200 条，返回 `{ records: [{ entry, relayAppendedAt }], head, more }` |
| `POST /v1/ledger` | access token | §2.6 |
| `POST`、`GET /v1/ledger/acks` | 已信任设备 | §2.6 |
| `POST /v1/pairings` 等 | 见 §2.7 | §2.7 |
| `GET /v1/vault/probe`、`/v1/vaults/…` | 见 §2.9 | §2.9 |
| `GET /v1/link` | 首帧里的 access token | §2.8 |

### 2.5 账号、令牌与限流

`POST /v1/auth/login { email, password, setupCode?, device: { descriptor, proof: { challenge, sig } } }` 的处理顺序：

1. 限流（见下文）。在任何哈希计算之前判断。
2. 取出并删除挑战值。不存在或已过期返回 401 `RELAY_AUTH_REQUIRED`。
3. 校验描述：schema 与长度；`descriptor.deviceId` 等于 `deviceIdFromSignPub(descriptor.signPub)`（§3.4）。
4. 按附录 D 验证 `proof.sig`：用途 `pi-relay.login.v1`，内容 `{ relayOrigin, deviceId, challenge }`，`relayOrigin` 取 `RELAY_PUBLIC_URL` 的 origin，用 §3.4 的严格验签。
5. 按规范化邮箱查账号。账号不存在时，用固定参数对一个假哈希做一次 scrypt，再返回 401，响应时间与口令错误相同（概要设计 §7.3）。
6. 账号 `disabled` 返回 403 `RELAY_ACCOUNT_DISABLED`。
7. 口令：
   - 还没开通（`password_hash` 为空）：必须带有效的 `activate` 码，否则 401 `RELAY_SETUP_CODE_REQUIRED`。设置口令，把 `genesis_device_id` 设为这台设备。开通码在创世条目写入时才标为已用（§2.6）。
   - 带 `reset` 码：校验后改口令，开通码立即标为已用，吊销其他设备的令牌族；不动设备和信任链（概要设计 §7.1）。
   - 账号已开通但还没有创世条目、又带了有效的 `activate` 码：把 `genesis_device_id` 改为这台设备。
   - 其他情况用 scrypt 比对；失败计入限流，返回 401 `RELAY_AUTH_REQUIRED`。邮箱不存在和口令错误返回同一个错误码，客户端只显示“邮箱或口令不正确”（§7.7）。
8. 设备：已有设备行且为 `blocked` 时返回 403 `DEVICE_BLOCKED`；已有设备行但公钥不同时返回 400；没有就新建 `pending` 行，超过 16 台设备或 4 台待配对设备时返回 403 `DEVICE_LIMIT`。
9. 签发新的令牌族，返回 `TokenResponse { accessToken, refreshToken, accessExpiresAt, account: { accountId, setupPending }, device: { relayState }, ledgerHead }`。

开通的抢先保护：账号还没有创世条目时，中继只接受 `genesis_device_id` 这台设备追加 `genesis`。登录后、创世前崩溃，开通码仍然有效，口令已经设好，同一台设备再次登录照常进入 `genesisPending`（§3.13）。开放注册时，`register` 新建账号、设置口令，并把 `genesis_device_id` 设为注册的设备，之后同样只有它能创世。这样不用把注册和创世放进同一个请求，效果与概要设计 §7.1 相同。

令牌：

- access token 为 `pra_` 加 32 字节随机数的 base64url，15 分钟有效；refresh token 为 `prr_` 加 32 字节随机数，30 天有效。库里只存 SHA-256。前缀便于泄露扫描。
- 刷新：在一个事务里把旧 refresh 标为 `rotated_at`，写入同一 `family_id` 的新 refresh 和新 access。用已经 `rotated_at` 的 refresh 刷新视为重放：吊销整个令牌族，关闭这台设备的长连接，返回 401。
- 校验 access token：哈希命中、未过期、所属会话行未吊销、设备不是 `blocked`、账号不是 `disabled`。每次请求都查库，吊销立即生效（概要设计 §7.2）。

口令哈希：`crypto.scrypt`，`N = 2^15`、`r = 8`、`p = 3`、`keylen = 32`，盐 16 字节，`maxmem` 设为 64 MiB（这组参数单次约用 32 MiB，正好等于 Node 的默认上限）。参数与哈希一起保存，以后可以在登录成功时按新参数重算。全局最多 4 个并发；排队超过 5 秒返回 429 `RELAY_RATE_LIMITED`。

限流（`auth/limiter.ts`，状态在内存里，最多 10 万项，按 LRU 淘汰；中继重启后清零）：

- 登录失败按（账号, IP）计数：前 5 次不限；之后下一次允许的时间为 1 秒 × 2^(失败次数 − 5)，最长 15 分钟；成功后清零。不单独锁账号（概要设计 §7.3）。
- 同一 IP 10 分钟内失败 30 次，封禁 15 分钟。IPv6 按 /64 归组。
- 未鉴权接口（challenge、login、register、refresh）每 IP 每分钟 60 次（新增）。
- 只有 `RELAY_TRUST_PROXY=1` 时才从 `X-Forwarded-For` 取客户端 IP。IP 只在内存里用于限流，不写入审计。

### 2.6 信任链与回执

`POST /v1/ledger { entry, expectedHead }`（`expectedHead` 是 headHash，创世时为 `null`，必须等于 `entry.prev`）。整个处理在一个 `BEGIN IMMEDIATE` 事务里：

1. 提交设备：`active` 可以追加；`pending` 只能追加 `genesis`（账号还没有创世条目，且自己是 `genesis_device_id`），或者 `signer: "recovery"` 的 `device.add`（用恢复密钥加入，概要设计 §8.6）。其他情况返回 403 `DEVICE_PENDING`。
2. `signer` 是设备时，必须是提交者本人。`signer: "recovery"` 时，本账号任何已登录设备都可以提交。
3. `expectedHead` 与当前 head 不同，返回 409 `LEDGER_CONFLICT`，带当前 head。
4. 条目 JCS 编码不超过 8 KiB。条目数达到 1000 时，只接受 `device.remove`、恢复密钥签名的条目和 `vault.set`，否则返回 403 `LEDGER_FULL`。
5. 同一签名设备过去一小时内的条目（不计 `device.remove` 和恢复密钥签名的条目）达到 20 条时，返回 429 `LEDGER_RATE_LIMITED`。
6. 用缓存的信任状态调用 §3.4 的 `applyRecord`，传入 `relayAppendedAt = now`，不传本机固定的创世哈希和本机签名记录（这两项只有设备自己有）。不通过返回 403 `LEDGER_INVALID`，带原因。
7. 写入 `ledger_entries`，更新中继派生的设备状态：
   - `genesis`、`device.add`：设备置为 `active`；`via: "recovery"` 加入的设备还没有设备行时，按描述新建。`genesis` 写入时，开通码标为已用，清空 `genesis_device_id`。
   - `device.update`：同步设备名和平台。
   - `device.remove`：设备置为 `blocked`，吊销它的全部令牌族。
8. 提交事务后：更新缓存；向本账号所有长连接推送 `ledger.updated { seq, headHash }`；关闭被移除设备的长连接和路由（§2.8）。返回 `{ seq, headHash }`。

- 信任状态缓存：按账号放在内存里，第一次用到时折叠全部条目建立（最多 1000 条）；`reset-trust` 和 `delete-account` 时清除。
- 回执：`POST /v1/ledger/acks { seq, headHash, sig }`。按附录 D 验签（用途 `pi-relay.ack.v1`，内容 `{ account, deviceId, seq, headHash }`）；`headHash` 必须等于第 `seq` 条的 `entryHash`；只在 `seq` 大于已存的回执时覆盖；推送 `ledger.acked { deviceId, seq }`。`GET /v1/ledger/acks` 返回每台设备最新的一条，带签名原文，客户端自己验签（§3.7）。
- 待配对设备 24 小时内没有出现在信任链上，清扫任务（每小时一次）吊销它的令牌、删除设备行（概要设计 §6.5）。

### 2.7 配对信箱

```mermaid
stateDiagram-v2
  [*] --> created: POST /v1/pairings
  created --> joined: join（同账号的待配对设备）
  joined --> accepted: accept（创建者；链上已有 device.add）
  created --> closed: DELETE
  joined --> closed: DELETE（含 mac1 校验失败）
  created --> expired: 5 分钟
  joined --> expired: 5 分钟
  accepted --> [*]
  closed --> [*]
  expired --> [*]
```

| 接口 | 规则 |
|---|---|
| `POST /v1/pairings { pairingId }` | 调用方已信任。`pairingId` 是 11 个字符的 base64url（8 字节）。每账号同时最多 2 个 `created` 或 `joined` 的信箱，超出返回 429 `RELAY_RATE_LIMITED`；`pairingId` 已存在返回 409 `PAIRING_EXPIRED` |
| `POST /v1/pairings/{id}/join { descriptor, mac1 }` | 调用方是同账号的 `pending` 设备；信箱为 `created` 且未过期，否则返回 404 `PAIRING_EXPIRED`（账号不符也是 404，不泄露存在）。`descriptor` 必须与调用方的设备行一致。置 `joined`，向创建者推送 `pairing.event { pairingId, event: "joined" }` |
| `POST /v1/pairings/{id}/accept { genesisHash, headHash, mac2 }` | 调用方是创建者；信箱为 `joined` 且未过期。链上必须已有加入设备的 `device.add`，`headHash` 必须是链上某条条目的哈希，否则返回 409 `LEDGER_CONFLICT`。置 `accepted`，向加入者推送 `accepted` |
| `GET /v1/pairings/{id}` | 只有创建者和加入者能查：`{ state, expiresAt, join?, accept? }` |
| `DELETE /v1/pairings/{id}` | 创建者；置 `closed`，向加入者推送 `closed` |

- 中继没有配对码，验不了 `mac1`、`mac2`。创建者发现 `mac1` 不对时调用 `DELETE`，并在本机报 `PAIRING_MAC_INVALID`（§3.8）。
- 清扫：每 30 秒把过期的信箱置为 `expired` 并推送 `closed`；24 小时后删除信箱行。

### 2.8 设备长连接与路由

`packages/shared/src/relay/link.ts` 导出 `LinkFrame`（TypeBox 联合类型，即附录 A 的定义，`route.open` 和 `route.incoming` 增加可选的 `purpose: "racp" | "withdrawal"`，缺省为 `racp`），以及数据帧常量：子协议名 `pi-relay.link.v1`、版本 1、`kind = 1`、头 18 字节、Noise 消息最多 65535 字节。

握手与连接管理（`link/hub.ts`）：

- `GET /v1/link` 升级时只接受子协议 `pi-relay.link.v1`。JSON 帧最大 64 KiB；二进制帧最大 18 + 65535 字节。
- 升级后 10 秒内必须收到 `link.hello { accessToken, deviceId }`。令牌有效、属于这台设备、设备不是 `blocked` 时，回 `link.challenge { nonce }`（32 字节）；10 秒内收到 `link.auth { sig }`，按附录 D 验签（用途 `pi-relay.link.v1`，内容 `{ relayOrigin, deviceId, nonce }`），通过后回 `link.ready { serverTime }`。`pending` 设备也可以建长连接，用于配对事件。
- 失败时先发 `error { code, message }`（附录 A），再关闭连接。
- 同一设备只保留一条长连接：新连接 ready 后，旧连接以 1000 关闭。旧连接属于已经失效的进程实例，客户端照常退避即可。
- 心跳：每 30 秒发 WebSocket ping，90 秒收不到 pong 就断开（概要设计 §6.4）。`LinkFrame` 另加应用层 `link.ping {}`、`link.pong {}`；客户端每 30 秒发 `link.ping`，中继立即回 `link.pong`，收到 `link.ping` 也算这条连接有数据（多端文档 §6.2）。
- 某条长连接的发送缓冲超过 8 MiB（32 条路由各 256 KiB）时直接断开，因为正常情况下信用窗口不会让它涨到这么大。

在线状态：

- 内存里按账号维护 `{ online, sharing, signedOut }`。`sharing` 和 `signedOut` 同时写进设备行，所以设备离线、中继重启之后，别的设备仍能拿到它最后上报的状态，用于撤回的兜底（概要设计 §9.8）。
- 收到 `presence.set` 或长连接上下线时，向同账号其他 ready 的长连接推送 `presence.changed`。设备 ready 时，先收到同账号全部设备的当前状态。

`route.open` 的连接级检查（概要设计 §6.4、§9.1）：

| 检查 | 不通过时 |
|---|---|
| 帧合法：`routeId` 16 字节，`to` 是 deviceId，`hs1` 不超过 4 KiB | 发 `error` 并断开长连接 |
| 两端同账号、都是 `active` | `route.reject { code: "PEER_UNTRUSTED" }` |
| 目标在线 | `PEER_OFFLINE` |
| 发起方已开启共享（`purpose: "withdrawal"` 时不查）；目标已开启共享 | `PEER_NOT_SHARING` |
| 两端的并发路由都少于 32；发起方每分钟 `route.open` 少于 30 次 | `ROUTE_LIMIT` |
| `routeId` 与现有路由不重复 | `E2E_REPLAY` |

转发与信用窗口（`link/routes.ts`）：

- 检查通过后，路由进入 `opening`，向目标发 `route.incoming { routeId, from, hs1, purpose }`。目标 15 秒内没有回 `route.accept` 或 `route.reject`，就向发起方发 `route.reject { code: "PEER_OFFLINE" }` 并丢弃路由。
- `route.accept { routeId, hs2 }` 让路由进入 `open` 并转给发起方；`route.reject` 转给发起方后丢弃路由。
- 数据帧只在 `open` 的路由上、只从它的两端接收，原样转给另一端，不改写、不重排（规范 `docs/spec/03-runtime/19-remote-agent-control-protocol.md:1207`）。未知 routeId 的帧丢弃并计数；发送方不是该路由的一端时，断开发送方的长连接。
- 信用：每条路由每个方向有一个额度，初始 256 KiB。每转发一帧，额度减去整帧的字节数（18 字节头加 Noise 消息，与 §3.11 的计法相同）；帧长超过额度时，向两端发 `route.close { code: "ROUTE_CREDIT_EXCEEDED" }`。接收方的 `route.credit { bytes }` 增加反方向的额度，中继校验后把该帧转给对端，供对端的记录层恢复发送窗口；额度不能超过 256 KiB，超过同样关闭路由。所以中继为每条路由缓冲的数据不超过窗口（概要设计 §9.11）。
- 关闭：一端发 `route.close` 时转给另一端，删除路由。长连接断开时，它的全部路由向对端发 `route.close { code: "PEER_OFFLINE" }`。设备被移除或封禁时，关闭它的长连接，它的全部路由以 `DEVICE_BLOCKED` 关闭。
- 撤回路由（`purpose: "withdrawal"`）另有上限：同一对设备同时只能有一条，第二条返回 `ROUTE_LIMIT`；任一方向累计转发超过 16 KiB 时以 `ROUTE_CREDIT_EXCEEDED` 关闭；30 秒没有数据帧时以 `ROUTE_LIMIT` 关闭。握手之外，正常的撤回只有一帧 `bye` 和一帧 `bye.ack`，远低于上限。这种路由不查发起方的共享开关，上限防止它被当成普通通道用。
- 每条路由关闭时写一条审计：对端、routeId、上下行字节数、结果（§2.10）。

### 2.9 保险库对象存储

- 鉴权：对象接口要求调用方是 `active`，且在中继缓存的信任状态里有保险库权限（概要设计 §6.3）。没有权限返回 403 `RELAY_FORBIDDEN`。
- 标识：`vaultId` 匹配 `^[A-Za-z0-9_-]{16,64}$`；`path` 匹配 `^[A-Za-z0-9._/-]{1,512}$`，不能以 `/` 开头，不能含 `..` 段（概要设计 §10.3）。
- ETag 是带引号的 base64url(SHA-256(body))。`GET` 返回正文和 `ETag`，不存在返回 404。
- `PUT` 带 `If-None-Match: *`：不存在则写入，返回 201；存在返回 412。带 `If-Match`：ETag 相同则覆盖，返回 200；不同返回 412。两个头都不带返回 400，中继不提供无条件写。`DELETE` 一律返回 204。
- 配额：单对象超过 `RELAY_VAULT_MAX_OBJECT_BYTES` 返回 413；账号对象与包装的总量超过 `RELAY_VAULT_MAX_ACCOUNT_BYTES` 返回 507；写入每账号每分钟 120 次，超出返回 429。总量用带索引的 `SUM(size)` 计算，数据量不大，不另建计数表。
- `GET /v1/vault/probe` 返回 `{ conditionalWrites: true, maxObjectBytes, maxAccountBytes, usedBytes }`。
- 包装对象：`PUT /v1/vaults/{vaultId}/keys/{recipient}` 的正文是 §3.3 的包装对象。中继检查：`wrapper` 是调用方、调用方有保险库权限、正文里的 `vaultId` 和 `recipient` 与路径一致、签名按附录 D（用途 `pi-relay.wrap.v1`）用调用方公钥验证通过，不通过返回 403 `VAULT_KEY_UNTRUSTED`。`generation` 是否与链上一致由接收方校验（§3.12）。`GET` 对任何已信任设备开放。
- 整库删除：`DELETE /v1/vaults/{vaultId}` 在一个事务里删除该 vault 的全部对象和包装。`vaultId` 是链上最新 `vault.set` 引用的 vault 时，返回 409 `VAULT_ROTATION_PENDING`。
- 孤立回收：每天一次。既不是链上最新、也不是上一个 `vault.set` 引用的 vault，且 30 天没有写入，就整库删除，写审计 `vault.gc`。这一条处理轮换失败后没人清理的暂存 vault（§6.15 第 8 条）。

### 2.10 审计、日志与管理入口

- 审计类别：`auth.login`、`auth.login_failed`、`auth.refresh_replay`、`auth.logout`、`auth.password`、`device.pending`、`device.cleared`、`device.blocked`、`ledger.append`（只记 seq 和种类）、`pairing.*`、`link.open`、`link.close`、`route.*`（对端、routeId、字节数、结果）、`vault.delete`、`vault.gc`、`admin.*`。不记 IP、口令、令牌、开通码、请求正文。每六小时按 `RELAY_AUDIT_RETENTION_DAYS` 删除过期记录。
- 日志用一行一条的结构化 JSON（`audit/log.ts`），只含元数据：时间、级别、事件、requestId、方法、路径、状态码、耗时。脱敏字段（按字段名不分大小写，任意深度）：`authorization`、`cookie`、`password`、`oldPassword`、`newPassword`、`setupCode`、`accessToken`、`refreshToken`、`body`、`wrapper`。长连接的 `link.hello` 不进日志，请求正文和保险库正文从不传入。
- 管理 CLI：`pi-relay-admin <命令>` 连接 `RELAY_DATA_DIR/admin.sock`（Unix 套接字，权限 0600），由运行中的服务执行命令，这样缓存、长连接和路由能同步更新。服务没有运行时，CLI 才用 `RELAY_DATABASE_URL` 直接连数据库执行；事务级 advisory lock 让它与运行中的服务串行。命令见概要设计 §6.6：
  - `create-account <email>`：建账号，标准输出打印一次开通码（格式同配对码，§3.8；库里只存哈希），24 小时有效。
  - `issue-setup-code <email>`：发 `reset` 码。
  - `disable-account`、`delete-account`：停用或删除账号，关闭它的全部长连接。
  - `reset-trust <email>`：在一个事务里删除该账号的信任链条目、回执、配对信箱、保险库对象与包装，设备全部置为 `pending`，令牌保留，发新的 `activate` 码（旧的开通码、重置码一并作废）；然后关闭账号的全部长连接。旧设备重连后拉到空链或新的创世条目，进入 `genesis_changed`（§3.13、P-21），不会被直接登出。
  - `block-device <deviceId>`：设备置为 `blocked`，吊销令牌，关闭长连接和路由。不改信任链，设备之间是否互信仍看各自的链。
  - （原 SQLite 在线 `backup` 命令已随 ADR 0358 移除；备份由 `pg_dump` 等外部工具完成。）
- 管理界面：设置 `RELAY_ADMIN_SECRET` 时，中继在 `RELAY_ADMIN_PATH` 下提供一组自托管 HTML 页面（`admin/surface.ts` 路由与查询、`admin/pages.ts` 模板）。`RELAY_ADMIN_USERNAME` 指定唯一管理员账号（默认 `admin`），该 secret 是管理员密码。未设置或为空时整条路径落到普通 404，部署漏配不会意外暴露。
  - 登录：管理员在 `/admin/login` 提交账号和密码；成功后用 303 返回管理首页并签发随机会话 Cookie。Cookie 带 `HttpOnly`、`SameSite=Strict` 和管理路径 `Path`，公开地址为 HTTPS 时还带 `Secure`，有效期 8 小时。服务端只保存令牌摘要，最多保留 128 个内存会话，重启即全部失效；`POST /logout` 吊销当前会话并清除 Cookie。既有 HTTP Basic 客户端继续可用，但必须使用同一组账号和密码。表单或 Basic 凭据连续输错都按 IP 退避，超限返回 429 与 `Retry-After`，正确凭据不被错误尝试锁死。
  - 页面：概览（协议版本、运行时长、监听与公开地址、数据库（PostgreSQL）、计数、最近 10 条审计）、账号列表（按邮箱片段搜索，最多 200 个，含新建账号表单）、账号详情（状态、创世设备、账本头 `seq` 与前 12 位 head hash、活跃会话数、设备表）、审计（按类型筛选，最近 200 条）、删除确认页。
  - 动作与 CLI 一一对应：新建账号并显示一次激活码、手动生成激活码或签发重置码、停用或启用、结束全部会话、重置信任链、删除账号、封禁设备、清除待配对设备。它们调用 `admin/actions.ts` 里的同一批函数，动作自己写 `audit_events` 行，所以两条入口的结果不会分叉。
  - 动作提交后按 `AdminSync` 通知运行中的中继：`reset-trust`、`delete-account` 清该账号的信任缓存并以 1001 关闭它的长连接；`disable-account`、`block-device` 走策略路径（1008，携带 `RELAY_ACCOUNT_DISABLED` 或 `DEVICE_BLOCKED`）。管理套接字与管理界面共用同一份钩子。
  - 管理 POST（包括登录、退出和状态变更）不按 `Origin`/`Referer` 做跨站拒绝，也不要求与 `RELAY_PUBLIC_URL` 同源：反向代理改写主机或公开地址配置不一致时仍可操作。访问控制只由会话 Cookie 或 Basic 凭据把关。表单请求体上限 8 KiB。
  - 页面是无框架、无前端脚本的手写 HTML，每个动态值都转义；响应带 `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'` 的 CSP，以及 `x-frame-options: DENY`、`referrer-policy: no-referrer`、`cache-control: no-store`。
  - 新签发的代码只出现在动作 303 跳转后的那一次渲染里，库里只有哈希，既不进审计也不进日志。跳转 URL 只携带随机的一次性交接 ID；代码明文只在服务端内存中最多等待 5 分钟（最多 32 个），落地页读取时立即删除，刷新、回退或伪造 `code` 查询参数都不能再次显示。删除账号必须把该账号的邮箱再输一遍，不一致只回到确认页，不删除任何行。
  - 页面不展示口令哈希、令牌、包装密钥和账本正文，与 §2.3 的“中继不保存明文”一致。

### 2.11 部署与运维

- `Dockerfile`：多阶段构建。构建阶段用 `pnpm deploy` 导出 `@pi-harbor/relay-server` 及其工作区依赖；运行阶段用与仓库 Node 主版本一致的 slim 镜像、非 root 用户、`/data` 卷。`HEALTHCHECK` 用 node 脚本请求 `/v1/health`（slim 镜像里没有 curl）。
- `deploy/compose.yaml`：服务 `relay` 与 `caddy`。`caddy` 设 `network_mode: "service:relay"`，与中继共用网络命名空间，用 `127.0.0.1:8787` 访问中继，所以中继仍只监听回环地址；80、443 端口发布在 `relay` 上。`RELAY_TRUST_PROXY=1`。
- `deploy/Caddyfile`：`{$RELAY_PUBLIC_HOST} { reverse_proxy 127.0.0.1:8787 }`，自动申请证书；Caddy 默认转发 WebSocket 升级。只在内网暴露（Tailscale、WireGuard）时可以不用 Caddy，配 `RELAY_DEV=0` 并让反向代理终止 TLS。
- 优雅退出（`SIGTERM`）：停止接受新请求和升级；全部长连接以 1001 关闭，路由不重放（概要设计 §13）；等进行中的请求最多 10 秒；停止清扫任务；执行 WAL checkpoint 后关闭数据库。
- 备份与恢复：PostgreSQL 由运维工具备份（`pg_dump` / `pg_basebackup`）与恢复；中继不再提供 SQLite 在线备份命令，也没有 `/data` 数据库文件。

### 2.12 测试设计

| 编号 | 层 | 场景与断言 | 依据 |
|---|---|---|---|
| T-RS-01 | 单元 | 配置校验：缺 `RELAY_PUBLIC_URL`、非回环监听没有 `RELAY_DEV`、`http://` 公网地址都拒绝启动 | §2.2 |
| T-RS-02 | 集成 | 迁移：空库建表；库版本高于代码时拒绝启动；失败迁移整体回滚 | §2.3 |
| T-RS-03 | 契约 | `http.ts`、`link.ts` 的 schema 拒绝多余字段；响应不输出未声明字段 | §2.4 |
| T-RS-04 | 单元 | 刷新轮换；重放已轮换的 refresh 吊销整个令牌族并断开长连接；登出只吊销本设备 | §2.5，概要设计 §17.1 |
| T-RS-05 | 单元 | 登录证明绑定 `relayOrigin`、`deviceId`、挑战值；挑战值只用一次、60 秒过期；邮箱不存在时仍执行一次 scrypt，错误码与口令错误相同 | §2.5 |
| T-RS-06 | 单元 | 限流（受控时钟）：（账号, IP）退避从 1 秒翻倍到 15 分钟；IP 封禁；IPv6 按 /64 归组；不单独锁账号 | §2.5 |
| T-RS-07 | 集成 | 开通：只有 `genesis_device_id` 能追加 `genesis`；`genesis` 写入后开通码失效；`reset` 码只改口令 | §2.5、§2.6 |
| T-RS-08 | 集成 | 追加：`expectedHead` 不符返回 409；条目上限后仍接受 `device.remove` 和 `vault.set`；频率上限不计移除与恢复密钥签名的条目；`applyRecord` 拒绝的条目返回 `LEDGER_INVALID` | §2.6 |
| T-RS-09 | 集成 | `device.remove` 后设备为 `blocked`、令牌吊销、长连接和路由关闭；回执验签与覆盖规则 | §2.6、§2.8 |
| T-RS-10 | 集成 | 配对信箱：状态机全部转移；5 分钟过期；单次使用；每账号 2 个上限；账号不符返回 404 | §2.7 |
| T-RS-11 | 集成 | 长连接：缺 `link.hello`、签名不对、非 `pi-relay.link.v1` 子协议都被拒绝；新连接挤掉旧连接；90 秒无 pong 断开 | §2.8 |
| T-RS-12 | 集成 | `route.open` 的每一种拒绝码；`purpose: "withdrawal"` 不查发起方的共享开关；撤回路由超过 16 KiB 或空闲 30 秒即关闭，同一对设备的第二条撤回路由返回 `ROUTE_LIMIT`；目标 15 秒不答复按 `PEER_OFFLINE` 拒绝 | §2.8 |
| T-RS-13 | 集成 | 数据帧原样转发；帧长超过额度、`route.credit` 让额度超过窗口都会关闭路由；长连接断开时级联关闭路由 | §2.8，概要设计 §17.1 |
| T-RS-14 | 契约 | 保险库对象的条件读写，与 `S3Transport` 共用一组用例（§6.13 的 T-HC-02 同一套） | §2.9，概要设计 §17.1 |
| T-RS-15 | 集成 | 配额 413、507、429；包装对象验签；删除链上当前 vault 返回 409；孤立回收只删超过 30 天的未引用 vault | §2.9 |
| T-RS-16 | 集成 | 审计和日志里没有口令、令牌、开通码、IP 和保险库正文（概要设计 §17.3 E2E-RELAY-014 的中继部分） | §2.10 |
| T-RS-17 | 集成 | 管理套接字执行 `reset-trust` 后缓存清空、长连接关闭、设备变为 `pending`；服务不在时 CLI 直接开库 | §2.10 |
| T-RS-18 | 集成 | `SIGTERM`：长连接以 1001 关闭，进行中的请求完成，数据库正常关闭 | §2.11 |
| T-RS-19 | 集成 | 管理界面：无凭据显示登录页，只有配置的管理员账密能登录；会话 Cookie 的 HttpOnly/SameSite/Secure、8 小时过期和退出均生效，连续错误按 IP 限流且正确账密不被锁死；登录后新建账号及手动签发的激活码能激活首台设备（库里只有哈希）；页面执行 `reset-trust`、`block-device` 时与 CLI 一样关闭长连接（1001 / 1008 `DEVICE_BLOCKED`）；删除账号要求回输邮箱，不一致不删任何行；带任意 `Origin`/`Referer` 的管理 `POST` 不被拒绝；未设置 `RELAY_ADMIN_SECRET` 时整条路径 404 | §2.10 |

### 2.13 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| RS-01 | 工程骨架、`config.ts`、`db/`（PostgreSQL 连接池、迁移、仓储） | P1 | — | T-RS-01、02 |
| RS-02 | `packages/shared/src/relay/http.ts`、`link.ts` | P1 | RC-01 | T-RS-03 |
| RS-03 | `auth/`：登录、开通、注册、令牌、scrypt、限流 | P1 | RS-01、RS-02、RC-02 | T-RS-04 至 07 |
| RS-04 | `devices/`：设备目录、待配对上限与过期、清除 | P1 | RS-03 | T-RS-10 的设备部分 |
| RS-05 | `ledger/`：追加、分页、回执、信任状态缓存 | P1 | RS-03、RC-03 | T-RS-08、09 |
| RS-06 | `pairing/`：信箱 | P1 | RS-04 | T-RS-10 |
| RS-07 | `link/hub.ts`：握手、心跳、在线状态 | P1 | RS-03 | T-RS-11 |
| RS-08 | `link/routes.ts`：路由、转发、信用窗口；`purpose: "withdrawal"` | P1；`purpose` 在 P4 | RS-07 | T-RS-12、13 |
| RS-09 | `vault/`：对象、包装、配额、整库删除、孤立回收 | P1 | RS-05 | T-RS-14、15 |
| RS-10 | `audit/` 与日志脱敏 | P1 | RS-01 | T-RS-16 |
| RS-11 | `admin/`：套接字、CLI 与管理界面 | P1 | RS-05、RS-07 | T-RS-17、19 |
| RS-12 | Dockerfile、compose、Caddyfile、优雅退出、部署文档 | P1 | RS-01 至 RS-11 | T-RS-18；按文档部署一次 |

### 2.14 差异与待确认

1. 存储驱动选 `node:sqlite`，不引入原生依赖；驱动只出现在 `db/`。RS-01 先在仓库锁定的 Node 版本上确认稳定性级别，必要时换 `better-sqlite3`。
2. 数据模型新增列：`accounts.genesis_device_id`，`devices.client_version`、`sharing`、`signed_out`，`auth_sessions.rotated_at`，`ledger_entries.kind`、`signer`，`pairings.joiner_device_id`、`created_at`（§2.3）。
3. 开放注册：不在一个请求里同时完成注册和创世，改为注册时把账号绑定到这台设备，只有它能追加 `genesis`。防抢先创世的效果与概要设计 §7.1 相同。
4. 新增接口 `POST /v1/auth/register` 和 `DELETE /v1/devices/{deviceId}`。后者对应概要设计 §8.5 的“清除待配对设备”，§6.3 的接口表没有列。
5. 新增错误码 `RELAY_BAD_REQUEST`、`RELAY_FORBIDDEN`、`RELAY_NOT_FOUND`、`RELAY_PRECONDITION_FAILED`、`RELAY_INTERNAL`，§7.7 的映射表已补上；附录 B 要同步。
6. `route.open`、`route.incoming` 增加可选的 `purpose`（§3.11、§10.1 第 3 条）。
7. 管理 CLI 经管理套接字由运行中的服务执行；概要设计 §6.6 只列了命令。
8. compose 里 Caddy 与中继共用网络命名空间，中继保持只监听回环地址；概要设计 §6.6 没写网络拓扑。
9. 新增的起始值：未鉴权接口每 IP 每分钟 60 次；挑战值 60 秒；目标 15 秒不答复 `route.open` 按 `PEER_OFFLINE` 拒绝；孤立 vault 30 天回收；`pairingId` 已存在返回 `PAIRING_EXPIRED`。
10. `reset-trust` 把设备置为 `pending` 并保留令牌，让旧设备能发现创世变化（P-21），而不是被直接登出。概要设计 §8.8 没有说明设备和令牌怎么处理。
11. 限流状态和挑战值只在内存里，中继重启后清零。
12. 登录失败统一返回 `RELAY_AUTH_REQUIRED`，界面在登录场景显示“邮箱或口令不正确”（§7.7），附录 B 没有单独的“口令错误”码。
13. 新增自托管的 Web 管理界面（§2.2 的 `RELAY_ADMIN_USERNAME`、`RELAY_ADMIN_SECRET`、`RELAY_ADMIN_PATH`，§2.10）：管理员账密表单登录与内存会话、手动生成激活码，其余动作与 CLI 相同；页面不展示口令哈希、令牌、包装密钥和账本正文。概要设计 §6.6 只写了管理 CLI，也没有这三个环境变量。

## 3. relay-client 与协议核心

本章是 `packages/relay-client` 与 `packages/shared/src/relay/`（`http.ts`、`link.ts` 除外）的设计。按 §0.3，本章定义：信任链条目、设备描述、配对、包装对象、端到端记录与签名内容的 schema；协议核心 `@pi-harbor/relay-client/protocol`；`AccountService`、`SecretBox`、`VaultCryptoPort`、`AccountStorePort`；host-connector 与 consumer-connector；使用方侧的信用记账；`bye` 与 `bye.ack`；撤回专用路由的客户端一侧。用到别章的接口只写名字：§2 的 HTTP 与长连接帧，§4 的 `account-device` 认证结果、`closeConnectionsFor`、按主体取消与中止、积压信号，§6 的私有 RPC。

### 3.1 包结构与依赖

- 包名 `@pi-harbor/relay-client`，`type: module`，`exports` 有 `"."`、`"./protocol"`、`"./node"` 三个入口。`.` 与 `./protocol` 不依赖 Node 和 Electron，平台相关的部分经 `CryptoProvider`、`WebSocketFactory` 注入（多端文档 §3.3）；`./node` 提供 Node 实现，依赖 `ws`（版本跟随仓库现有的 `8.21.1`）。另依赖 `@pi-harbor/shared`、`@pi-harbor/racp`（只有连接器用）。Desktop 与 relay-server 只用 Node 实现，`@noble/*` 只给安卓 App。
- `./protocol` 只做纯计算：不做 I/O，不读时钟（时间由调用方传入），不导入 `@pi-harbor/racp`。relay-server 只依赖这个子路径（§1.1、§2）。

| 文件 | 内容 | 预算 |
|---|---|---|
| `src/protocol/jcs.ts` | 受限的 RFC 8785 规范化（§3.2） | 80 |
| `src/protocol/ed25519-strict.ts` | 严格验签的前置检查（§3.2） | 160 |
| `src/protocol/signing.ts` | 附录 D 的签名内容、用途前缀、原始密钥与 `KeyObject` 互转 | 200 |
| `src/protocol/ids.ts` | Crockford base32、`deviceId`、指纹、恢复接收者标识 | 100 |
| `src/protocol/ledger-fold.ts` | 信任链折叠校验与 `TrustState`（§3.4） | 420 |
| `src/protocol/pairing-codes.ts` | 配对码编解码、HKDF 派生、`mac1`、`mac2` | 160 |
| `src/account-client.ts` | §2 HTTP API 的客户端、令牌与单飞刷新 | 340 |
| `src/identity.ts` | 设备密钥生成与经 `SecretBox` 保存 | 200 |
| `src/ledger.ts` | 拉取、追加、回执、本机签名记录、新鲜度比较、移除回执 | 380 |
| `src/pairing.ts` | T 侧与 N 侧状态机 | 320 |
| `src/recovery.ts` | 生成、加入、复核、更换 | 320 |
| `src/link.ts` | 设备长连接、重连 | 380 |
| `src/e2e/noise.ts` | `Noise_IK_25519_AESGCM_SHA256` | 380 |
| `src/e2e/records.ts` | 记录层、分片重组、控制记录 | 260 |
| `src/e2e/channel.ts` | 路由生命周期、信用窗口、对外的传输接口 | 320 |
| `src/host-connector.ts` | 入站准入，交给 `RacpServer.accept()`；处理 `bye` | 340 |
| `src/consumer-connector.ts` | `ClientTransportFactory` | 240 |
| `src/withdrawals.ts` | 未送达的撤回与撤回专用路由 | 200 |
| `src/vault-keys.ts` | 包装对象的签名、校验、接收者计算 | 200 |
| `src/vault-rotator.ts` | 轮换编排，设计见 §6.10 | 300 |
| `src/account-service.ts` | 门面与状态机（§3.13） | 480 |
| `src/ports.ts`、`src/self-test.ts` | 端口接口；密码学自检 | 120、140 |

概要设计 §11.1 的文件树把签名、信任链、配对都写成一个文件。这里把其中的纯计算部分移到 `src/protocol/`，供 relay-server 复用；另加 `withdrawals.ts`、`e2e/channel.ts`、`ports.ts`、`self-test.ts`。

### 3.2 密码学实现

- 协议核心经 `CryptoProvider` 端口调用密码学原语，不直接用某个运行时的实现（多端文档 §3.3）。`./node` 的实现用 Node 内置 `crypto`：Ed25519（`sign`、`verify`）、X25519（`diffieHellman`）、`hkdfSync`、SHA-256、HMAC、AES-256-GCM，Electron Main 与 Node ≥ 22.19 都有。安卓 App 的实现用 `@noble/*`。下面的 DER 前缀、原生验签和 `hkdfSync` 都属于 Node 实现。两种实现的结果要一致，所以严格验签的前置检查另加素数阶子群检查（多端文档 §3.3）。
- 原始 32 字节密钥与 `KeyObject` 互转用固定的 DER 前缀。PKCS#8：Ed25519 为 `302e020100300506032b657004220420`，X25519 为 `302e020100300506032b656e04220420`。SPKI：Ed25519 为 `302a300506032b6570032100`，X25519 为 `302a300506032b656e032100`。
- 自检（`self-test.ts`）：`AccountService.start()` 先跑已知答案测试，包括 RFC 8032 §7.1 的第 1 组、RFC 7748 §5.2、RFC 5869 第 1 组、一组 AES-256-GCM、一组 Noise IK 向量。任一失败，`start()` 以 `INTERNAL` 失败，账号功能不可用，原因写进日志。
- `verifyStrict(pub, msg, sig)` 先做前置检查，再调用原生 `crypto.verify`。原生实现对非规范编码和小阶点的处理没有保证，所以不依赖它：
  1. 公钥 32 字节，签名 64 字节；
  2. `S < L`（小端比较）；
  3. `A`（公钥）与 `R`（签名前半）的 y 坐标规范，即去掉符号位后 `y < p`，并拒绝 `x = 0` 而符号位为 1 的编码；
  4. `A` 与 `R` 不在 8 个小阶点的规范编码表里；
  5. 原生验签。
  测试用 RFC 8032 的向量，以及 Chalkias 等人 2020 年整理的 Ed25519 边界用例；每个用例的期望结果按上面的规则给出。
- JCS：自己实现一个受限的规范化，只支持签名内容里会出现的类型，即对象、数组、字符串、布尔、`null` 和安全整数。遇到浮点数或超出安全范围的整数直接抛错。对象键按 UTF-16 码元排序，字符串用 `JSON.stringify` 输出。跨语言向量放在 `packages/relay-client/test/vectors/`，host-core 的 `info` 编码器（§6.7）读同一份文件。
- Noise：按 Noise 规范第 34 版实现 `CipherState`、`SymmetricState`、`HandshakeState`。nonce 为 4 字节零加 64 位大端计数器；HKDF 按 Noise §4.3 用 HMAC-SHA256；DH 结果全零或原生实现报错，都算握手失败（`E2E_HANDSHAKE_FAILED`）。临时密钥可以注入，用于跑 cacophony 的 `Noise_IK_25519_AESGCM_SHA256` 向量。
- 配对的 HKDF：`hkdfSync("sha256", S, "pi-relay.pairing.v1", info, len)` 等价于附录 D 的“先 Extract 再 Expand”。

### 3.3 共享 schema（`packages/shared/src/relay/`）

| 文件 | schema |
|---|---|
| `ledger.ts` | `DeviceDescriptor`（`hostId`、`wrapPub` 可以为 `null`，`platform` 沿用概要设计的必填字段，多端文档 §4.1）、`RecoveryDescriptor`、`LedgerEntry`（按 `kind` 区分的联合，`body` 各自定义），`LedgerRecord = { entry, relayAppendedAt }`，`LedgerAck` |
| `pairing.ts` | `PairingJoin { descriptor, mac1 }`、`PairingAccept { genesisHash, headHash, mac2 }` |
| `wrap.ts` | `WrapObject { v: 1, account, vaultId, generation, recipient, enc, ct, ctHash, wrapper, sig }` |
| `e2e.ts` | `HandshakePayload { v: 1, purpose: "racp" \| "withdrawal", ledger: { seq, headHash }, client: { version }, vault?: { vaultId, revisionId } }`；控制记录 `bye { reason, withdrawalId }`、`bye.ack { withdrawalId }` |
| `signing.ts` | 附录 D 各用途的内容结构，以及 `SIGNING_CONTEXTS` 常量 |

- 带签名的结构一律 `additionalProperties: false`，`v` 固定为 1。以后要改结构就升版本号，不加可选字段。设备描述的 `hostId`、`wrapPub` 定为必有字段、值可以为 `null`（手机没有 Host 和 host-core，多端文档 §4.1），在格式冻结前定稿，不升版本。
- 二进制字段一律 base64url。条目最大 8 KiB（§15）；`label` 最长 64 个字符，`platform` 最长 32 个字符。
- `deviceId` 匹配 `^[0-9a-hjkmnp-tv-z]{26}$`：`sha256(signPub)` 的小写 Crockford base32，取前 26 个字符，不补位，高位在前。指纹是前 12 个字符，4 个一组，用 `-` 连接。

### 3.4 协议核心 `@pi-harbor/relay-client/protocol`

```ts
export function canonicalJson(value: JcsValue): string;
export function signingBytes(context: SigningContext, payload: JcsValue): Uint8Array; // context || 0x00 || JCS
export function verifyStrict(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean;
export function deviceIdFromSignPub(signPub: Uint8Array): string;
export function fingerprintOf(deviceId: string): string;
export function recoveryRecipientId(wrapPub: Uint8Array): string;     // "recovery-" + 12 个字符
export function entryHash(entry: LedgerEntry): string;
export function foldLedger(records: readonly LedgerRecord[], opts: FoldOptions): FoldResult;
export function applyRecord(state: TrustState, record: LedgerRecord, opts: FoldOptions): FoldResult;
export function recoveryAt(state: TrustState, at: string): RecoveryDescriptor | null; // 按时间判断生效的恢复密钥

interface FoldOptions { pinnedGenesisHash?: string; selfDeviceId?: string; ownSigned?: ReadonlySet<string> }
type FoldResult =
  | { ok: true; state: TrustState }
  | { ok: false; code: "LEDGER_INVALID" | "LEDGER_UNSIGNED_SELF"; seq: number; reason: string };

interface TrustState {
  account: string; genesisHash: string; headSeq: number; headHash: string;
  devices: ReadonlyMap<string, { descriptor: DeviceDescriptor; vaultAccess: boolean;
                                 via: "genesis" | "pairing" | "recovery"; addedSeq: number; lastSignedSeq: number }>;
  everSeen: ReadonlySet<string>;      // 出现过的 deviceId，移除后不能再加入
  recovery: { active?: RecoveryDescriptor;
              pending?: { descriptor: RecoveryDescriptor; signer: string; seq: number; relayAppendedAt: string } };
  vault?: { vaultId: string; generation: number; setBy: string; seq: number };
}
```

`applyRecord` 逐条执行概要设计 §8.3 的规则，任何一条不过就返回失败，不修复：

1. `seq` 等于上一条加 1，`prev` 等于上一条的 `entryHash`；`account` 与创世条目一致；条目不超过 8 KiB。
2. `seq = 0` 必须是 `genesis`，`signer` 等于 `body.device.deviceId`，且 `deviceIdFromSignPub(signPub)` 与之相符。给了 `pinnedGenesisHash` 时必须相等，否则 `reason: "genesis_mismatch"`。带 `recovery` 时，`cosig.recoveryNew` 用用途 `pi-relay.ledger.cosign.v1` 验签。
3. 其余条目：`signer` 在这一条之前是已信任设备，或者是 `"recovery"`，且 `recoveryAt(state, relayAppendedAt)` 不为空。签名用 `verifyStrict` 验证。
4. 按种类检查签名者的权限（概要设计 §8.2 的表）。`device.add` 的 `deviceId` 不在 `everSeen` 里，且与 `signPub` 相符；授予保险库权限时签名者自己要有权限。`device.update` 改名只能由设备本人签；改保险库权限要有权限的设备或恢复密钥；不能改公钥和 `hostId`。`vault.set` 的 `generation` 严格递增。
5. `recovery.set`：有生效的恢复密钥时要带 `cosig.recoveryOld`，立即生效；没有时写进 `pending`，`relayAppendedAt + 72h` 起生效。后面再来一条 `recovery.set`，或者 `pending.signer` 被移除，`pending` 就作废。
6. 给了 `selfDeviceId` 和 `ownSigned` 时，`signer = selfDeviceId` 的条目必须在 `ownSigned` 里，否则返回 `LEDGER_UNSIGNED_SELF`。

- relay-server 追加时调用 `applyRecord`，不传 `pinnedGenesisHash` 和 `ownSigned`（§2）。
- `relayAppendedAt` 由中继给出，可以谎报（概要设计 §8.9），这一点不在折叠里处理。

### 3.5 身份与端口

```ts
export interface SecretBox {                       // §5 用 safeStorage 实现
  read(name: string): Promise<Uint8Array | null>;
  write(name: string, data: Uint8Array): Promise<void>;  // 原子写
  remove(name: string): Promise<void>;
  readonly protection: "os" | "fallback";          // 如实上报（§7.2 secretProtection）
}
export interface AccountStorePort {                // §5 的账号状态文件
  load(): Promise<AccountStoreData | null>;
  update(fn: (prev: AccountStoreData) => AccountStoreData): Promise<void>; // 串行、原子
}
export interface VaultCryptoPort { /* 方法与 §6.8 的 configSync.account.* 一一对应，参数与返回以 §6.8 为准 */ }
export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): () => void }
```

- `identity.ts` 在登录前生成 Ed25519 签名密钥对和 X25519 Noise 密钥对，以原始 32 字节存进 `SecretBox`，名字为 `identity.v1`。登录证明要用签名私钥，所以 `deviceId` 在登录前就已确定。包装公钥 `wrapPub` 在第一次构造设备描述时，经 `VaultCryptoPort.createWrapKey` 取得（§6.7）。
- `refresh-token.v1` 存在 `SecretBox` 里；access token 只在内存里。
- 本机签名记录 `ownSigned` 存在 `AccountStorePort` 里。写在 `POST /v1/ledger` **之前**，这样追加成功后即使崩溃，也不会把自己签的条目误判成泄露。
- 私钥字节用完就清零；渲染进程只拿到 §7.2 的脱敏字段。

### 3.6 账号客户端与令牌

- `account-client.ts` 为 §2 的每个端点提供一个方法，请求和响应都用 §2 的 TypeBox schema 校验，中继返回不合法的结构就按错误处理。中继地址来自构建配置，校验规则见多端文档 §1.2。单次请求超时 15 秒。
- 登录：`POST /v1/auth/challenge` 取得 32 字节挑战值，不是 32 字节就拒签；再按附录 D 的 `pi-relay.login.v1` 签名，调用 `POST /v1/auth/login`。
- 刷新：access token 剩 60 秒到期时，或者收到 401 时，做一次单飞刷新，并发请求共用同一个刷新。刷新成功后触发 `onAccessToken`，Main 推给 host-core（§5、§6.6）。刷新失败（令牌族被吊销）就进入 `signedOut`，保留设备身份，提示“登录已失效”。
- 错误体 `{ code, message }` 转成 `RelayError(code)`，原样交给上层；界面文案按 §7.7 映射。

### 3.7 信任链客户端 `ledger.ts`

- 本地副本存在 `AccountStorePort` 里，包括记录、固定的创世哈希和 `ownSigned`。启动时先折叠本地副本，再拉取。
- `pull()`：`GET /v1/ledger?after=<headSeq>`，逐条 `applyRecord`。返回的条目里，同一 `seq` 与本地哈希不同时返回 `LEDGER_FORK`。
- `append(build)`：按当前 head 构造条目，签名，写入 `ownSigned`，再带 `expectedHead` 调用 `POST /v1/ledger`。返回 409 时先拉取，再用新 head 重新构造，最多重试 3 次。`LEDGER_RATE_LIMITED`、`LEDGER_FULL` 交给上层。
- `compareHead(peer)` 用于端到端握手：

| 情况 | 结果 |
|---|---|
| `peer.seq < local.seq` | 对方落后，由对方自己补拉；本机照常 |
| 序号相同、哈希不同；或本机有 `peer.seq` 这一条但哈希不同 | `LEDGER_FORK`：停用账号功能，断开全部路由（概要设计 §13） |
| `peer.seq > local.seq`，拉取后仍然落后 | `LEDGER_STALE`：只断开这条路由并提示（概要设计 §8.3） |

- 回执：应用了新 head 之后，按 `pi-relay.ack.v1` 签名 `{ account, deviceId, seq, headHash }`，在 2 秒防抖后调用 `POST /v1/ledger/acks`，只发最新的一条。
- 移除回执（概要设计 §8.7 第 4 步）：本机在 `seq = S` 追加 `device.remove` 后，`removalStatus(S)` 列出其余每台已信任设备。某台设备的最新回执满足三个条件才算“已确认”：`seq ≥ S`；签名能用它的 `signPub` 验过；`headHash` 与本地链在该 `seq` 的哈希一致。否则为“未确认”。收到 `ledger.acked` 时重新计算。

### 3.8 配对 `pairing.ts`

- 配对码：100 位随机数 S，按 13 字节大端存放，高 4 位为 0；显示为 20 个大写 Crockford 字符，4 个一组。输入时转大写，去掉空格和 `-`，`I`、`L` 换成 `1`，`O` 换成 `0`，出现 `U` 就拒绝，长度必须是 20。
- `pairingId`、K、`mac1`、`mac2` 按附录 D 计算。每个账号同时最多 2 个信箱（§15）。

```mermaid
sequenceDiagram
  participant T as 已信任设备 T
  participant R as pi-relay
  participant N as 新设备 N
  T->>T: 生成 S，派生 pairingId 与 K
  T->>R: POST /v1/pairings
  N->>N: 输入配对码，派生 pairingId 与 K
  N->>R: POST /v1/pairings/{id}/join（descriptor、mac1）
  R-->>T: pairing.event joined
  T->>R: GET /v1/pairings/{id}
  T->>T: 校验 mac1，显示设备名与指纹，等用户确认
  T->>R: POST /v1/ledger（device.add）
  T->>R: PUT /v1/vaults/{vaultId}/keys/{N}（授予权限且保险库已开启）
  T->>R: POST /v1/pairings/{id}/accept（genesisHash、headHash、mac2）
  R-->>N: pairing.event accepted
  N->>R: GET /v1/pairings/{id}，GET /v1/ledger
  N->>N: 校验 mac2，固定 genesisHash，折叠整条链，确认自己的 device.add 与 head
```

| 一侧 | 状态 | 失败 |
|---|---|---|
| T | `created → joined → confirming → accepted`，或 `cancelled`、`expired` | `mac1` 不对：作废信箱，返回 `PAIRING_MAC_INVALID` 并报警；用户选“指纹不一致”：删除信箱，返回 `PAIRING_FINGERPRINT_MISMATCH` |
| N | `pendingPairing → joining → waitingAccept → trusted` | `join` 返回 404：`PAIRING_EXPIRED`（码错或过期）；`mac2` 不对或链不含自己：回到 `pendingPairing`，不信任这条链 |

- T 授予的保险库权限等于“允许同步 API 密钥”且本机有权限；本机没有权限时不能授予（P-06）。

### 3.9 恢复密钥 `recovery.ts`

- 生成：32 字节随机数，显示为 52 个大写 Crockford 字符，4 个一组。只在 `recovery.create` 的返回值里出现一次（§7.2）。
- 派生（附录 D 没有给出，本文补充，host-core 用同一套，§6.7）：
  - `prk = HKDF-Extract(salt = "pi-relay.recovery.v1", R)`；
  - 签名私钥种子 `HKDF-Expand(prk, "sign", 32)`，在 relay-client 里派生；
  - 包装私钥：`ikm = HKDF-Expand(prk, "wrap", 32)`，再用 RFC 9180 §7.1.3 的 `DeriveKeyPair`（DHKEM(X25519, HKDF-SHA256)）得到 X25519 密钥对；不自行做 clamp，只在 host-core 里派生（`recoveryWrapPub`）。
  - 接收者标识 `recovery-` 加 `sha256(wrapPub)` 的小写 Crockford base32 前 12 个字符。
- 创世：开通码登录后进入 `genesisPending`。用户在 P-03 生成恢复密钥时，密钥只留在 Main 内存里；`completeGenesis({ includeRecovery })` 构造 `genesis`，需要时带上恢复描述和 `cosig.recoveryNew`，以 `expectedHead = null` 追加，随后清零密钥。在这之前崩溃，重启后仍是 `genesisPending`，要重新生成恢复密钥。
- 用恢复密钥加入（R）：已登录且处于 `pendingPairing`。派生签名密钥；拉取整条链，这时没有固定的创世哈希；找到写入这把恢复公钥、带有效联署的条目，确认在 head 处仍然生效；固定创世哈希；用恢复签名私钥签 `device.add { via: "recovery", vaultAccess: true }` 并追加。之后进入 `recoveryReview`。
- 复核闸门：`recoveryReview` 期间 host-connector 拒绝全部入站路由，`setSharing(true)` 返回 `RECOVERY_REVIEW_REQUIRED`，不调用 `unwrapVaultKey`，不向保险库上传。
- `confirmReview({ remove, recoveryKey? })`：复核状态持久化为“复核未完成”。重启后 `start()` 仍进入 `recoveryReview`，不能直接按“本机在链上”进入 `trusted`；界面要求重新输入恢复密钥，校验不符返回 `RECOVERY_KEY_INVALID`，不写任何条目。确认后再追加 `device.remove`，解开恢复密钥那一份包装并调用 `markRotationPending`，清除密钥与待复核标记，才进入 `trusted`。若链上还没有 `vault.set`，跳过解包和标记，复核与移除仍可完成。
- 更换：`recovery.replace({ currentRecoveryKey? })` 生成新密钥，追加 `recovery.set`，由本机签名、新密钥联署。`currentRecoveryKey` 与生效的密钥一致时加 `cosig.recoveryOld`，立即生效；否则进入 72 小时等待期。新密钥生效后触发轮换（§6.10）。

### 3.10 设备长连接 `link.ts`

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> connecting: start
  connecting --> authenticating: WebSocket 已打开
  connecting --> backoff: 连接失败
  connecting --> idle: stop
  authenticating --> ready: link.ready
  authenticating --> idle: stop
  authenticating --> backoff: 失败或断开
  ready --> backoff: 断开或 90 秒无数据
  backoff --> connecting: 计时到
  authenticating --> blocked: DEVICE_BLOCKED
  ready --> blocked: DEVICE_BLOCKED
  ready --> idle: stop
  backoff --> idle: stop
```

- 握手按 §2：`link.hello { accessToken, deviceId }` → `link.challenge { nonce }`，不是 32 字节就断开 → `link.auth { sig }`，内容为 `pi-relay.link.v1` 的 `{ relayOrigin, deviceId, nonce }` → `link.ready`。
- 退避从 1 秒起，每次翻倍，最长 60 秒，抖动 ±20%；`ready` 保持 60 秒后清零。计时器全部经注入的 `Clock`。
- 心跳：客户端每 30 秒发应用层 `link.ping`，中继回 `link.pong`，收到算作有数据。React Native 的 WebSocket 不向 JS 暴露协议层 ping，所以 90 秒无数据的规则按应用层心跳判断（多端文档 §6.2）。连接经注入的 `WebSocketFactory` 建立：Node 用 `ws`，App 用 React Native 自带的 WebSocket（多端文档 §3.3）。
- 到达 `ready` 后，先 `presence.set`，再 `ledger.pull()`。拉取完成之前，host-connector 不处理 `route.incoming`，这就是 §4.11 的“信任链就绪”（概要设计 §8.7）。
- 入站帧的分派：`presence.changed` 更新在线表，只作提示；`ledger.updated` 触发 `pull()`；`ledger.acked` 触发重算移除回执；`pairing.event` 交给 `pairing.ts`；`route.*` 交给 `e2e/channel.ts`；`error` 记日志并关闭。
- `blocked` 是终态：停止重连，交给 `AccountService`，进入 `removed`。

### 3.11 端到端通道 `e2e/`

- 路由：`routeId` 为 16 字节随机数。本机自己先限住每设备 32 条路由、每分钟 30 次 `route.open`，免得撞上 `ROUTE_LIMIT`。
- 握手：`prologue` 按附录 D 构造。发起方用信任链里对方的 `noisePub` 作为对端静态公钥；`hs1`、`hs2` 的载荷是 `HandshakePayload`，只放非秘密信息（概要设计 §9.4）。
- 应答方处理 `route.incoming`：
  1. 同一 `routeId` 第二次出现 `hs1`，直接关闭（`E2E_REPLAY`）。
  2. 处理 `hs1` 后得到对方的静态公钥，在 `TrustState.devices` 里按 `noisePub` 找设备；找不到就 `route.reject { code: "PEER_UNTRUSTED" }`。中继给的 `from` 只用来记日志。
  3. 用载荷里的 `ledger` 做 `compareHead`（§3.7）。
  4. 检查闸门：信任链已就绪；不在 `recoveryReview`；`purpose = "racp"` 时本机共享已开启。不通过就 `route.reject`。
  5. 回 `route.accept { hs2 }`，载荷带本机的 `ledger` 和 `vault`。双方把 `vault` 交给 `VaultCryptoPort.observePeerHead`（§6.9）。
- 记录层（明文 = 1 字节类型 + 内容）：Noise 消息最长 65535 字节，减去 16 字节标签和 1 字节类型，每片内容最多 65518 字节。
  - `0x01` 分片（未完）、`0x02` 分片（最后一片）：RACP 帧；每条路由的重组缓冲最多 1 MiB，超出就关闭（`E2E_RECORD_INVALID`）。
  - `0x10` 控制记录：`bye`、`bye.ack`，在 RACP 之前处理，RACP 看不到。
  - 解密失败或类型未知，都关闭（`E2E_RECORD_INVALID`）；不做重新协商密钥，计数器用尽时关闭。
- 信用窗口：记账单位是外层数据帧的字节数（18 字节头加 Noise 消息），与 §2 的中继一侧相同。
  - 发送方：`credit` 初始 256 KiB，每发一帧扣掉帧长；不够时放进发送缓冲（上限 4 MiB）。`bufferedBytes()`、`onDrain()` 对外提供给 §4.10。
  - 接收方：记下自己发出的额度 `granted`（初始 256 KiB）和已收字节数。每帧解密并放进重组缓冲后归还额度；累计 64 KiB 或满 50 毫秒发一次 `route.credit`。已收超过 `granted` 就关闭路由，不看中继的说法。
- 对外的传输：Host 一侧实现 `ServerConnectionTransport`（`packages/racp/src/server.ts:41-46`），加上 §4.10 的可选方法；使用方一侧实现 RACP 的 `ClientTransport`（`packages/racp/src/client.ts:26`，概要设计核实）。`close(code, reason)` 发 `route.close`，收到 `route.close` 时触发 `onClose`。

### 3.12 连接器与撤回

**host-connector**：

- 握手成功、`purpose = "racp"`：按 §4.3 构造账号设备主体，调用 `server.accept({ kind: "account-device", principal, accountId, deviceId, routeId }, transport)`（`server.ts:208`）。每个 Host 的连接上限由 `RacpServer` 执行。
- 收到 `bye { reason, withdrawalId }`（任意路由）：`await agentHost.cancelQueuedByPrincipal(subject, "consent_withdrawn")`，删除落盘后回 `bye.ack { withdrawalId }`（§4.11）。重复的 `bye` 照样回 `bye.ack`。
- `purpose = "withdrawal"`：不调用 `accept()`，只接受一条 `bye`，回 `bye.ack` 后关闭；收到别的记录或 10 秒内没有 `bye`，就关闭。
- `revokeDevice(deviceId)` 由 §5 在信任链出现 `device.remove` 时调用：关闭这条主体的全部连接（§4.6），再按主体取消并中止，原因为 `device_removed`（§4.11）。
- `presence.changed` 显示对方 `sharing: false` 或 `signedOut: true` 时，按 `consent_withdrawn` 取消它的排队条目，不回执（概要设计 §9.8 的兜底）。

**consumer-connector**：

```ts
export interface ConsumerConnector {
  transportFactory(targetDeviceId: string): ClientTransportFactory; // 无参工厂，交给 §5 的 relay-host-source
  dispose(): void;
}
```

- 工厂被调用时，目标不是已信任、在线、已开启共享的设备，就立即以 `PEER_UNTRUSTED`、`PEER_OFFLINE` 或 `PEER_NOT_SHARING` 失败，不发 `route.open`（概要设计 §11.4）。
- 对这台 Host 有未送达的撤回时，握手后先发 `bye`，等到 `bye.ack`（最多 10 秒）再把传输交给 RACP。

**`withdrawals.ts`**：

- 记录 `{ withdrawalId, targetDeviceId, reason: "signed_out" | "sharing_disabled", createdAt, attempts }`，存在 `AccountStorePort` 里，按账号分开。
- 关闭共享或退出登录时：有路由的 Host，直接在路由上发 `bye`；其余已信任设备都记一条。
- 送达：目标上线时，开一条 `purpose: "withdrawal"` 的路由（§10.1 第 3 条），发 `bye`，收到 `bye.ack` 后删除记录。失败按长连接的退避重试。
- 退出登录之后没有长连接，也就发不出去。这时靠 `presence.changed { signedOut: true }` 兜底，下次登录后再重发。

### 3.13 `AccountService`

```mermaid
stateDiagram-v2
  [*] --> signedOut
  signedOut --> genesisPending: signIn，开通码且链为空
  signedOut --> pendingPairing: signIn，本机不在链上
  signedOut --> trusted: signIn，本机在链上且复核已完成
  signedOut --> recoveryReview: signIn，恢复加入的复核未完成
  signedOut --> removed: signIn，本机已被移除
  signedOut --> disabled: signIn，创世哈希变化或校验失败
  genesisPending --> trusted: completeGenesis
  genesisPending --> signedOut: signOut 或刷新令牌被拒
  pendingPairing --> trusted: 配对成功
  pendingPairing --> recoveryReview: recovery.use
  pendingPairing --> signedOut: signOut、设备被清除或刷新令牌被拒
  recoveryReview --> trusted: confirmReview 且重新输入恢复密钥
  recoveryReview --> signedOut: signOut 或刷新令牌被拒
  recoveryReview --> disabled: 校验失败或分叉
  recoveryReview --> removed: 本机被移除
  trusted --> disabled: 校验失败、分叉、本机未签的条目、创世变化
  trusted --> removed: 链上移除本机，或 DEVICE_BLOCKED
  trusted --> signedOut: signOut 或刷新令牌被拒
  disabled --> signedOut: signOut
  removed --> signedOut: signOut
```

```ts
export interface AccountService {
  start(): Promise<void>;                 // 自检；读存储；已登录则刷新令牌、连长连接、拉取信任链
  dispose(): Promise<void>;               // 关闭长连接、路由、计时器
  getSnapshot(): AccountSnapshot;
  onChange(fn: (s: AccountSnapshot) => void): () => void;
  onAccessToken(fn: (t: { token: string; expiresAt: string }) => void): () => void;
  // 没有 setRelayUrl：中继地址在构造时经 AccountServiceOptions.relayOrigin 传入，来自构建配置（多端文档 §1.4）
  signIn(p: { email: string; password: string; setupCode?: string }): Promise<void>;
  completeGenesis(p: { includeRecovery: boolean }): Promise<void>;
  signOut(): Promise<void>;
  changePassword(p: { current: string; next: string }): Promise<void>;
  setDeviceLabel(label: string): Promise<void>;
  pairing: { create(): Promise<{ pairingId: string; code: string; expiresAt: string }>;
             join(code: string): Promise<void>;
             accept(p: { pairingId: string; grantVault: boolean }): Promise<void>;
             cancel(p: { pairingId: string; reason: "user" | "fingerprint_mismatch" }): Promise<void> };
  recovery: { create(): Promise<{ recoveryKey: string }>; use(recoveryKey: string): Promise<void>;
              confirmReview(p: { remove: string[]; recoveryKey?: string }): Promise<void>;
              replace(p: { currentRecoveryKey?: string }): Promise<{ recoveryKey: string; effectiveAt?: string }> };
  removeDevice(deviceId: string): Promise<void>;
  clearPendingDevice(deviceId: string): Promise<void>;
  setSharing(enabled: boolean): Promise<void>;     // relay-client 一侧：presence.set、撤回；Host 一侧由 §5 编排
  setSharingPolicy(p: { ceiling?: PermissionCeiling; localApprovalOnly?: boolean }): Promise<void>;   // 只改传入的字段
  readonly hostConnector: HostConnector;
  readonly consumerConnector: ConsumerConnector;
}
type AccountSnapshot = { state: AccountState; internal: AccountInternal };   // state 是脱敏后的部分字段，Main 合成 §7.2 的完整 AccountState
interface AccountInternal { accountId?: string; deviceId?: string; genesisHash?: string;
                            head?: { seq: number; headHash: string }; trust?: TrustState; hosts: HostCandidate[] }
```

- signIn 的结果：链为空且带开通码，进入 `genesisPending`；本机不在链上，进入 `pendingPairing`；本机在链上，进入 `trusted`；本机已被移除，进入 `removed`；固定的创世哈希对不上，进入 `disabled`，原因为 `genesis_changed`（P-21）。本机不自动信任新链；用户在 P-21 退出登录时，才丢弃固定的创世哈希、信任链副本和本机签名记录，下次登录按上面的规则重新判定，通常进入 `pendingPairing`，要重新配对（概要设计 §8.8）。
- `hosts` 列出已信任、有 `hostId`、不是本机的设备，带在线和共享标志。能不能连由 consumer-connector 判断；离线设备照样列出，供 §5 显示为离线分组。
- 并发：所有改状态的操作经同一个异步队列串行执行；先落盘再发 `onChange`。
- 清理：`dispose()` 关闭长连接和全部路由，取消计时器，清零内存里的密钥。退出登录之后对象仍可复用，再次 `signIn` 即可。
- `snapshot.state` 是脱敏后的部分字段；`vaultSync`、Host 侧队列计数等由 Main 的 `account-ipc.ts` 合成完整 `AccountState`（§5.4）。`internal` 不出 Main。

### 3.14 测试设计

| 编号 | 层 | 场景与断言 | 依据 |
|---|---|---|---|
| T-RC-01 | 契约 | JCS 向量；一种用途的签名冒充另一种用途被拒；挑战值不是 32 字节时拒签 | §3.2、附录 D |
| T-RC-02 | 单元 | `verifyStrict`：RFC 8032 向量通过；非规范的 S、A、R 与小阶点被拒；在 Node 与 Electron Main 中各跑一遍 | §3.2 |
| T-RC-03 | 单元 | cacophony 的 Noise IK 向量在两种运行时通过；prologue 不一致时握手失败；自检失败时 `start()` 失败 | §3.2 |
| T-RC-04 | 单元 | 折叠：伪造签名、跳号、`prev` 不符、已移除设备签名、未知签名者、创世不符、同 `seq` 分叉、移除后再加入、各种类的签名者规则 | §3.4 |
| T-RC-05 | 单元 | 恢复密钥：有旧联署立即生效；没有则等 72 小时，签名者被移除或被后来者取代时作废；生效前用它签的条目被拒 | §3.4、§3.9 |
| T-RC-06 | 单元 | 本机未签的本机条目返回 `LEDGER_UNSIGNED_SELF`；先写 `ownSigned` 再追加，模拟在两步之间崩溃 | §3.5、§3.7 |
| T-RC-07 | 单元 | `compareHead` 区分落后、扣留、分叉 | §3.7 |
| T-RC-08 | 集成（假中继） | 追加遇到 409 时拉取、重建、最多重试 3 次；回执防抖；移除回执只认签名有效且 `seq ≥ S` 的回执 | §3.7 |
| T-RC-09 | 单元 | 配对码编解码与输入归一化；HKDF、`mac1`、`mac2` 向量 | §3.8 |
| T-RC-10 | 集成 | 配对全流程；`mac1` 错误作废信箱；指纹不一致取消；伪造 `mac2` 或链中没有本机时 N 不信任 | §3.8 |
| T-RC-11 | 集成 | 恢复加入后的闸门（拒绝入站、不能开共享、不上传）；复核时移除；解包后标记待轮换；重启后仍停在复核，重新输入密钥，错误返回 `RECOVERY_KEY_INVALID` | §3.9 |
| T-RC-12 | 契约 | 恢复派生向量与接收者标识，与 host-core 共用一份（§6.7） | §3.9 |
| T-RC-13 | 集成 | 长连接握手、单连接互挤、退避（受控时钟）、`ready` 后先拉取再处理入站路由 | §3.10 |
| T-RC-14 | 单元 | 记录层：65518 字节分片、1 MiB 重组上限、篡改与未知类型即关闭；同一 `routeId` 第二个 `hs1` 被拒 | §3.11 |
| T-RC-15 | 单元 | 信用：发送不超过窗口；大于窗口的 RACP 帧不死锁；中继伪造 `route.credit` 时接收方关闭路由 | §3.11 |
| T-RC-16 | 集成 | host-connector：不认识的 Noise 公钥被拒；共享关闭或在复核中时拒绝；构造的主体符合 §4.3；`accept()` 只调用一次 | §3.12 |
| T-RC-17 | 集成 | `bye`：取消落盘后才回 `bye.ack`；未送达的撤回在下一条路由上先于 RACP 重发；撤回专用路由只收 `bye` | §3.12 |
| T-RC-18 | 单元 | consumer 工厂在目标离线、未共享、不可信时立即失败，不发 `route.open` | §3.12 |
| T-RC-19 | 单元 | 包装对象：签名者不可信、无保险库权限、`vaultId` 或 `generation` 不符时被拒；与 host-core 的密封结果互通 | §3.12、§6.7 |
| T-RC-20 | 单元 | `AccountService` 在各种 signIn 结果下的状态；`internal` 不出现在 `state` 里 | §3.13 |

### 3.15 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| RC-01 | `packages/shared/src/relay/` 的 schema（§3.3） | P1 | — | T-RC-01 |
| RC-02 | 协议核心：JCS、`verifyStrict`、签名内容、标识 | P1 | RC-01 | T-RC-01、02 |
| RC-03 | `ledger-fold.ts` 与 `TrustState`（relay-server 依赖它） | P1 | RC-02 | T-RC-04 至 06 |
| RC-04 | `pairing-codes.ts` | P1 | RC-02 | T-RC-09 |
| RC-05 | `account-client.ts`、令牌与单飞刷新 | P2 | RC-01；§2 | T-RC-08 |
| RC-06 | `identity.ts`、端口接口、自检 | P2 | RC-02 | T-RC-03 |
| RC-07 | `ledger.ts`：拉取、追加、回执、新鲜度、移除回执 | P2 | RC-03、05 | T-RC-07、08 |
| RC-08 | `pairing.ts` | P2 | RC-04、07 | T-RC-10 |
| RC-09 | `recovery.ts` | P2 | RC-07；§6.8 的 `recoveryWrapPub` | T-RC-05、11、12 |
| RC-10 | `link.ts` | P2 | RC-05 | T-RC-13 |
| RC-11 | `AccountService` 骨架（P2），P3 至 P5 逐步接入 | P2 | RC-05 至 10 | T-RC-20 |
| RC-12 | `e2e/noise.ts`、`records.ts`、`channel.ts` | P3 | RC-06、10 | T-RC-03、14、15 |
| RC-13 | host-connector、consumer-connector | P3 | RC-12；§4 的 HP-05、07 | T-RC-16、18 |
| RC-14 | `bye`、`bye.ack`、`withdrawals.ts`、撤回专用路由 | P4 | RC-13；§2 的 `purpose` | T-RC-17 |
| RC-15 | `vault-keys.ts` | P5 | RC-07；§6.7 | T-RC-19 |

### 3.16 差异与待确认

1. `deviceId` 的编码定为小写 Crockford base32。概要设计 §8.1 只写了 base32，而示例指纹 `k3m9-…` 含有 `9`，RFC 4648 的 base32 不可能出现这个字符。
2. 配对随机数 S 的字节形式定为 13 字节大端、高 4 位为 0；附录 D 没有写。
3. 恢复密钥的派生标签、RFC 9180 `DeriveKeyPair` 和恢复接收者标识由本文补充（附录 D 没有给出），host-core 用同一套（§6.7）。恢复密钥会经过渲染进程和 Main 内存，包装私钥仍只在 host-core；重启后复核要重新输入恢复密钥。
4. 文件树细化了概要设计 §11.1：纯计算部分放进 `src/protocol/`，另加四个文件（§3.1）。
5. 严格验签由本文的前置检查保证，不依赖原生实现的行为；另加启动自检。
6. 撤回专用路由（§10.1 第 3 条）：`purpose` 以握手载荷里的为准，`route.open` 与 `route.incoming` 里的只给中继用，两者不一致就拒绝。需要 §2 在这两种帧里加上 `purpose`。
7. 清除待配对设备需要中继提供 `DELETE /v1/devices/{deviceId}`，概要设计 §6.3 的表里没有，由 §2 补充。
8. 长连接的退避参数（1 秒起、最长 60 秒、抖动 ±20%）是本文给的数。
9. 校验包装对象时，签名者按**当前**信任状态判断，比概要设计 §10.4 的“签名时”更严。签名者后来被移除时，这份包装失效，等轮换后的新包装。
10. 分叉停用整个账号、扣留只断开一条路由，按概要设计 §13 处理；§8.3 把两者都写成“断开路由并报警”，两处不一致。
11. 自检失败时 `start()` 以 `INTERNAL` 失败。要不要给 §7.2 的 `disabledReason` 加一个专门的值，待确认。

## 4. Host 侧协议与 Agent Host

本章覆盖概要设计 §12 前置修复中属于 `packages/racp`、`packages/agent-host`、`packages/host-runtime`、`packages/agent-runtime` 与 host-core 会话、权限的部分，以及概要设计 §9.5 至 §9.11 在 Host 侧的实现。Desktop Main 一侧的改动（§12 第 1 条的 Desktop 路径、第 8 条的 `agent-ipc`、第 10 条的注入、第 11 条）在 §5。按 §0.3，本章定义 `account-device` 认证结果、账号设备主体、按主体关闭连接、`queue/resume`、积压信号、turn 事件的 `reason` 与 `origin`、`session.beginTurn` 的上限参数和共享策略对象。

行号一部分由本轮核实，一部分沿用概要设计，后者标“概要设计核实”。

### 4.1 现状

| 位置 | 现状 |
|---|---|
| `packages/racp/src/auth.ts:127-129` | `ConnectionAuth` 只有 `device` 与 `pairing` 两种 |
| `auth.ts:154-167` | 设备令牌认证出的主体固定 `pairedDevice: true`；`revokedAt` 只在认证时检查（`:156`） |
| `auth.ts:143-149`、`packages/racp/src/server.ts:51` | `DeviceTokenAuthenticator` 是具体类，`RacpServerOptions.authenticator` 的类型就是这个类 |
| `server.ts:41-46` | `ServerConnectionTransport.send` 返回 `void`，没有积压信息 |
| `server.ts:160`、`:196`、`:199` | 连接按 connectionId 存放，只能按 id 取，不能按主体找 |
| `server.ts:168` | 策略是默认值加 `options.policy` 的一份拷贝；Agent Host 另有一份（概要设计 §12 第 10 条） |
| `server.ts:170-188` | 能力位写死在构造函数里，`attachments: false`、`turnQueue: true` 等 |
| `packages/shared/src/racp.ts:573-577`、`:886-894` | 默认上限 `ask`，`applyCeilingToPairedDevices: false`；已配对或带 `approverOverride` 的主体直接拿会话模式 |
| `racp.ts:629-669` | 操作与角色表，没有 `queue/*` 操作 |
| `packages/racp/src/operations.ts:87`、`:95` | `session/create`、`session/configure` 的 `permissionMode` 可选，取值 `ask`、`accept-edits`、`auto` |
| `packages/agent-host/src/ports.ts:79-97` | `QueuedTurnRecord` 有 `principalSubject`、`effectivePermissionMode`、`idempotencyKey`，没有单独的发起方字段 |
| `packages/agent-host/src/agent-host.ts:685`、`:1172` | `cancelTurn` 一次取消一条，排队中的走私有 `cancelQueued` |
| `agent-host.ts:199`、`:503`、`:1452-1456` | 幂等表在内存里，键是“主体 + 幂等键”，有条数上限 |
| `agent-host.ts:419`、`:423`、`:1523`（概要设计核实）；`:761` | attach 不带角色时取最高角色并放行暂扣；`afterQueueMove`（`:761`，在 `:722`、`:755` 调用）移动后放行 |
| `packages/agent-host/src/turn-queue.ts:49-50`、`:57-67` | 暂扣按会话：`held` 是会话 id 的集合；`restore()` 把有条目的会话全部暂扣 |
| `packages/agent-host/src/event-log.ts:139-151` | 按订阅方计未确认的持久事件数，超限以 `CLIENT_TOO_SLOW` 关闭并给续接游标；先丢临时事件 |
| `packages/host-runtime/src/runtime-service.ts:525` | `beginTurn(sessionId, providerId, modelId, sessionMessageId?)`，没有上限参数 |
| `packages/agent-runtime/src/sidecar.ts:578`（概要设计核实） | 收到上限覆盖值后丢弃 |
| `crates/host-core/src/permissions.rs:81`、`:164-203` | `evaluate_auto_with_permission_mode*` 接收调用方解析好的模式字符串，自己不读会话状态 |
| `crates/host-core/src/sessions.rs:3933`（概要设计核实） | `begin_turn` 遇到运行中 turn 返回 `AGENT_BUSY` |

### 4.2 文件与行数预算

| 文件 | 改动 | 预算 |
|---|---|---|
| `packages/racp/src/auth.ts` | `RacpAuthenticator` 接口；`ConnectionAuth` 增加 `account-device` | +40 |
| `packages/racp/src/connection-registry.ts`（新） | 按主体索引连接、按主体关闭（§4.6） | 120 |
| `packages/racp/src/ceiling-guard.ts`（新） | 持久模式守卫（§4.5） | 80 |
| `packages/racp/src/send-policy.ts`（新） | 积压时的发送策略（§4.10） | 150 |
| `packages/racp/src/policy-store.ts`（新） | 共享策略对象（§4.13） | 80 |
| `packages/racp/src/server.ts`、`operations.ts` | 接入上面四个模块；`queue/resume` 处理器；能力位 `queueResume` | +100 |
| `packages/shared/src/racp.ts` | `queue/resume` 的 schema 与角色；`isCeilingExempt`；账号设备 subject 解析；turn 事件的 `reason`、`origin` | +70 |
| `packages/agent-host/src/principal-control.ts`（新） | 按主体取消与中止、放行规则、投递授权 | 200 |
| `packages/agent-host/src/agent-host.ts`、`ports.ts`、`turn-queue.ts` | 薄委托方法；`Principal.kind`；`RuntimePortError`；`requeueFront` | +90 |
| `packages/host-runtime/src/runtime-service.ts`、`packages/agent-runtime/src/sidecar.ts` | 传递上限 | +30 |
| `crates/host-core/src/permissions.rs` | `PermissionMode` 枚举、`strictest`、统一解析 | +80 |
| `crates/host-core/src/sessions.rs` 与 `session.beginTurn` 参数 | 上限参数，存在活动 turn 上 | +40 |

`agent-host.ts` 已超过 1500 行，新逻辑放进 `principal-control.ts`，`agent-host.ts` 只加委托。

### 4.3 认证结果与账号设备主体

```ts
// packages/racp/src/auth.ts
export interface RacpAuthenticator {
  authenticate(input: AuthenticateInput): Promise<ConnectionAuth | null>;
}

export type ConnectionAuth =
  | { kind: "device"; principal: Principal; device: DeviceRecord }
  | { kind: "pairing"; principal: Principal; tokenHash: string }
  | { kind: "account-device"; principal: Principal; accountId: string; deviceId: string; routeId: string };
```

- `DeviceTokenAuthenticator` 声明 `implements RacpAuthenticator`，行为不变；`RacpServerOptions.authenticator` 改为接口类型。Desktop 传入一个总是返回 `null` 的实现（§5）。
- `account-device` 不经 `authenticate()`：host-connector（§3）握手成功后自己构造，直接调用 `accept()`。它是服务端内部类型，不上线。
- `Principal`（`packages/agent-host/src/ports.ts`）增加可选的 `kind?: "account-device"`；不带 `kind` 的主体语义不变。

host-connector 构造的主体：

```ts
{
  kind: "account-device",
  subject: `relay:${accountId}:${deviceId}`,          // 跨重连稳定
  roles: localApprovalOnly ? ["viewer", "controller"] : ["viewer", "controller", "approver"],
  pairedDevice: false,                                 // 不享受已配对设备的豁免
  connectionId,
}                                                      // 不带 approverOverride
```

- `packages/shared/src/racp.ts` 新增 `RELAY_SUBJECT_PREFIX` 与 `parseAccountDeviceSubject(subject)`。重启后恢复的排队记录只有 `principalSubject`，靠它判断来源；别处不手写前缀判断。
- 新增 `isCeilingExempt(input)`，与 `effectiveRemotePermissionMode`（`racp.ts:886-894`）共用同一条豁免规则，§4.5 的守卫用它。
- 不另写按主体类型的操作表：账号设备主体没有 owner 角色，owner 操作由现有角色表（`racp.ts:629-669`）拒绝；附件能力为 `false`（`server.ts:170-188`）；终端由 Desktop 不提供成员（§5）。概要设计 §9.6 的能力表因此成立。

### 4.4 权限上限端到端

```text
接纳  Agent Host：effectivePermissionMode = effectiveRemotePermissionMode(...)，存进 QueuedTurnRecord
投递  ceiling = 远程来源 ? strictest(record.effectivePermissionMode, 当前上限) : 不传
      Desktop：bridge → Main agentPrompt（§5）→ host-core session.beginTurn { …, permissionCeiling }
      pi-host：RuntimeService.beginTurn(…, { permissionCeiling })
运行  host-core 把 ceiling 存在活动 turn 上，工具准入时取最严
```

- 投递时再取一次更严：条目排队后本机收紧了上限，已排队的远程条目也按新上限执行。放宽上限不影响已排队的条目。本机主体不传 ceiling，行为不变。
- `RuntimeService.beginTurn(sessionId, providerId, modelId, sessionMessageId?, options?: { permissionCeiling?: RacpPermissionMode })`（`runtime-service.ts:525`）。sidecar 不再丢弃覆盖值，原样转给 `session.beginTurn`（`sidecar.ts:578`）。
- host-core：

```rust
// crates/host-core/src/permissions.rs
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum PermissionMode { Ask, AcceptEdits, Auto }   // 声明顺序即宽松程度
impl PermissionMode {
    pub(crate) fn parse(s: &str) -> Option<Self>;
    pub(crate) fn as_str(self) -> &'static str;
}
pub(crate) fn strictest(modes: impl IntoIterator<Item = PermissionMode>) -> PermissionMode; // 空集合返回 Ask
```

  - `session.beginTurn` 参数增加 `permission_ceiling: Option<String>`；取值不在三者之内返回参数错误，不按默认放行。
  - `evaluate_auto_with_permission_mode*`（`permissions.rs:164-203`）接收调用方解析好的模式。新增唯一的解析函数 `resolve_effective_mode(session_id, turn_id)`，返回会话或全局模式、turn 上限、子 Agent 范围、工具访问配置中最严的一个，所有调用点改用它。HP-02 先列全调用点。
  - 未知的模式字符串按 `Ask` 处理。
- 继承：插话沿用运行中 turn 的上限；Plan、Goal 续跑新建的 turn 带父 turn 的上限；队列恢复用记录里的 `effectivePermissionMode`。任何一步都不能把上限抬高。
- 活动 turn 的上限只放在内存里。如果 host-core 有重启后驱动续跑的持久 turn 记录，就给它加可空列 `permission_ceiling` 并写迁移；HP-02 核实后决定。

### 4.5 持久权限模式守卫

```ts
// packages/racp/src/ceiling-guard.ts
export function assertModeWithinCeiling(
  principal: Principal, requested: RacpPermissionMode | undefined, policy: RacpPolicy,
): void; // 超出上限抛 FORBIDDEN，data: { reason: "PERMISSION_MODE_ABOVE_CEILING", ceiling }
export function clampDefaultMode(
  principal: Principal, hostDefault: RacpPermissionMode, policy: RacpPolicy,
): RacpPermissionMode;
```

- 不豁免的主体（`isCeilingExempt` 为假）通过 `session/create`、`session/configure`、Plan/Goal 的目标模式、会改持久模式的审批回复，请求的模式高于上限时一律 `FORBIDDEN`，不悄悄降级。
- `session/create` 不带 `permissionMode` 时，操作层显式传 `clampDefaultMode(...)` 给 catalog。
- 守卫放在 RACP 操作层，因为 catalog 的 `configure` 不带主体（`packages/racp/src/host-operations.ts:39`）。

### 4.6 按主体关闭连接

```ts
// RacpServer
closeConnectionsFor(
  subject: string, code: number,
  reason: "REVOKED" | "DEVICE_REMOVED" | "SHARING_DISABLED" | "POLICY_CHANGED",
): number; // 返回关闭的连接数
```

- `connection-registry.ts` 维护 `subject → Set<connectionId>`，在 `accept()`（`server.ts:208`）和连接关闭时更新。
- 关闭顺序：释放订阅和待答的服务端请求，从注册表移除，再 `transport.close(code, reason)`。
- 调用方：`session/revoke` 在 `revokeDevice`（`auth.ts:60-63`）成功后调用；host-connector 在信任链移除设备、本机关闭共享、修改“只允许本机审批”后调用（§3、§5）。
- 关闭码沿用现有约定。`POLICY_CHANGED` 要让客户端自动重连，HP-04 核对 `packages/racp/src/client.ts` 的重连判定后定码。

### 4.7 按主体取消与中止

```ts
// packages/agent-host/src/principal-control.ts，由 AgentHost 委托
cancelQueuedByPrincipal(subject: string, reason: TurnEndReason): Promise<number>;  // 返回取消条数
abortRunningByPrincipal(subject: string, reason: TurnEndReason): Promise<number>;
type TurnEndReason = "consent_withdrawn" | "device_removed" | "host_sharing_disabled";
```

- 取消：逐个会话，在该会话的队列锁内筛出 `principalSubject === subject` 的记录，逐条走现有的 `cancelQueued`（`agent-host.ts:1172`），从 `turn_queue` 删除后发 `turn.canceled { reason }`。
- 中止：投递时把记录的 `principalSubject` 回填到运行中 turn（现在只在进程内接纳时赋值，`agent-host.ts:144`，概要设计核实），再调用 `RuntimePort.abort(sessionId, turnId)`（`ports.ts:66-77`），结束事件带 `reason`。已完成的工具效果不回滚。
- 并发：投递从队列取出记录与取消用同一把队列锁；投递在调用 `prompt` 之前再确认记录还在。取消一旦持久化，被取消的条目不会再发出去。
- 投递授权：`AgentHost` 构造参数增加

```ts
authorizeDelivery?: (record: QueuedTurnRecord) => "deliver" | "defer" | "cancel";
```

  Desktop 与 pi-host 用账号状态实现（§3、§5）：本次启动还没拉到信任链时，远程来源的记录返回 `defer`；来源设备已不在信任链上返回 `cancel`（`reason: "device_removed"`）。即使本机在信任链就绪前放行了暂扣，也不会执行已移除设备的消息。不传时一律 `deliver`，现有行为不变。

### 4.8 暂扣与 `queue/resume`

放行规则集中在 `principal-control.ts`：

| 动作 | 账号设备主体 | 其他主体 |
|---|---|---|
| attach（`agent-host.ts:423`） | 不放行 | 不变 |
| prioritize、reorder（`afterQueueMove`，`agent-host.ts:761`） | 不放行 | 不变 |
| `queue/resume` | controller 放行 | controller、owner 放行 |
| 本机“继续执行队列” | — | 放行 |

- 规则按主体类型写，不依赖角色排序（`agent-host.ts:1523`）。
- `AgentHost.resumeQueue(principal, sessionId): Promise<{ released: boolean; queued: number }>`；会话没有暂扣时返回 `released: false`，不报错。
- RACP 新增 `queue/resume { sessionId } → { released, queued }`：controller、mutation、profile `v1`，加入角色表（`racp.ts:629-669`）；服务端能力位增加 `queueResume: true`（`server.ts:170-188`）。客户端只在对方声明该能力时显示“继续执行队列”（P-17）。
- 暂扣状态要让所有客户端看到：会话快照增加 `queueHeld`，变化时发事件。HP-08 先查 `RacpEventKindSchema`（`racp.ts:282`）有没有可复用的队列事件，没有就新增 `queue.held`、`queue.resumed`。
- 本机现在靠什么放行（概要设计 §9.9、§19）：HP-08 第一步查清，并写测试固定现有行为，再接入 `resumeQueue(DESKTOP_PRINCIPAL, …)`。

### 4.9 单一接纳点与 `AGENT_BUSY`

- 错误形状：`ports.ts` 定义 `class RuntimePortError extends Error { code: string }`。Desktop 的端口适配层把 Main 抛出的 `errorCode`（`apps/desktop/electron/main/ipc/agent-ipc.ts:604`）转成 `code`（§5），Agent Host 只读 `code`。
- 投递撞上 `AGENT_BUSY`：`turnQueue.requeueFront(record)` 把条目放回该会话队首并持久化，记录 id 与幂等键不变，不标失败。会话下一次 turn 结束时重新投递；另设退避计时器兜底（受控时钟，2 秒起翻倍，最长 30 秒），防止漏掉空闲信号。部分唯一索引（`crates/host-core/src/db/schema.rs:168`）保证不会多出一条。
- 立即发送不新增参数：`StartTurnParams.admission` 已有 `"queue"` 与 `"reject_if_busy"`，默认 `reject_if_busy`（`packages/agent-host/src/agent-host.ts:98`、`:524`、`:528`）。本机立即发送改走 `startTurn(DESKTOP_PRINCIPAL, { admission: "reject_if_busy", … })`（§5）：会话空闲时立即投递；忙时返回 `AGENT_BUSY`，不入队，保持现在的本机交互。排队发送照旧用 `"queue"`（`apps/desktop/electron/main/agent-host-bridge.ts:280-292`）。接纳按会话串行（`agent-host.ts:1161-1168`），本机与远程不会同时把 turn 交给 host-core。

### 4.10 积压信号

```ts
export type ServerConnectionTransport = {
  send(frame: string): void;
  close(code: number, reason: string): void;
  onMessage(handler: (frame: string, byteLength: number) => void): void;
  onClose(handler: () => void): void;
  bufferedBytes?(): number;                // 新增，可选：已交给传输、对端还没收下的字节数
  onDrain?(handler: () => void): void;     // 新增，可选：降到低水位以下时回调
};
```

`send-policy.ts` 在每次发送前判断，`high = 4 MiB`（概要设计 §9.11），`low = 1 MiB`：

| 待发帧 | `bufferedBytes() + 帧长 > high` 时 |
|---|---|
| 临时事件（沿用 `event-log.ts` 的持久与临时划分） | 丢弃并计数 |
| 持久事件、响应、服务端请求 | 以 `CLIENT_TOO_SLOW` 关闭连接，客户端按游标续接（`event-log.ts:139-146`） |

- 传输不提供 `bufferedBytes` 时不做判断，direct/SSH 的行为不变。端到端传输按每条路由的发送缓冲实现它（§3）。
- 现有的持久事件确认窗口（`event-log.ts:151`）保留，两者互不替代。

### 4.11 撤回同意、设备移除与启动顺序

| 触发（来源） | Host 动作 | 回复 |
|---|---|---|
| `bye { reason, withdrawalId }`，普通路由或撤回专用路由（§3） | `cancelQueuedByPrincipal(subject, "consent_withdrawn")` | 删除持久化完成后回 `bye.ack { withdrawalId }` |
| `presence.changed` 为 `sharing: false` 或 `signedOut: true`（§2） | 同上 | 无 |
| 本机关闭共享 | 对所有账号设备主体取消（`"host_sharing_disabled"`），再 `closeConnectionsFor` | 无 |
| 信任链出现 `device.remove`（§3） | `closeConnectionsFor(…, "DEVICE_REMOVED")`，取消并中止（`"device_removed"`） | 无 |
| 启动或重连 | 先拉信任链（§3）；就绪前远程来源的记录 `defer`，就绪后已移除设备的记录 `cancel`（§4.7） | 无 |

- `bye.ack` 在取消持久化之后才发。使用方按 `(主体, withdrawalId)` 去重并持久化最近 64 条；迟到的重复 `bye` 不再次取消，直接回同一个 `bye.ack`。收到 `bye.ack` 后使用方删除未送达记录；10 秒超时保留记录，下一条路由先重发，重开共享后的新 turn 不受旧 `bye` 影响。
- 运行中的 turn 只在设备被移除时中止；撤回同意时照常运行，本机可以停止（概要设计 §9.8）。

### 4.12 turn 事件的 `reason` 与 `origin`

- turn 事件的载荷增加两个可选字段：`reason?: TurnEndReason`（取消、中止时）和 `origin?: { deviceId: string; label: string }`（远程发起的 turn）。`reason` 用 snake_case，与 `bye` 的 `reason` 一致。
- `origin` 不放进 `Principal`。`AgentHost` 构造参数增加 `resolveOrigin?: (principalSubject: string) => { deviceId: string; label: string } | undefined`，发事件时调用；设备名取自信任链里签名的设备描述（§3）。重启后恢复的条目也能标注。来源随 turn 持久化，`session/history` 也带回 `origin`，重载后仍显示（多端文档 §2.2；概要设计 §11.3 原定 v1 不持久化）。Desktop Host 的会话在 host-core 的 SQLite 里，新增字段要走迁移、升 schema 版本并补测试（仓库 `AGENTS.md` §10）。
- 兼容：旧客户端的 schema 如果不允许额外字段，就会拒收带新字段的事件。HP-12 先核实 turn 事件 schema 是否允许额外字段；不允许时用能力位协商，对方没声明就不发这两个字段。配契约测试 T-HP-16。

### 4.13 共享策略对象

```ts
// packages/racp/src/policy-store.ts
export interface RacpPolicyStore {
  get(): Readonly<RacpPolicy>;
  update(patch: Partial<RacpPolicy>): void;
  subscribe(listener: (next: Readonly<RacpPolicy>, prev: Readonly<RacpPolicy>) => void): () => void;
}
export function createPolicyStore(initial?: Partial<RacpPolicy>): RacpPolicyStore;
```

- `RacpServerOptions.policy` 接受 `Partial<RacpPolicy> | RacpPolicyStore`；传普通对象时包装成 store，现有调用方不用改。Agent Host 的策略参数同样接受 store。两边每次判断都调用 `get()`，不缓存。
- Desktop 用同一个 store 构造两者（§5）。修改上限只影响之后接纳与投递的 turn（§4.4）。
- “只允许本机审批”不放进 `RacpPolicy`，它属于账号共享策略（§3）。改动后 host-connector 对所有账号设备主体调用 `closeConnectionsFor(…, "POLICY_CHANGED")`，使用方重连后拿到新角色。

### 4.14 断线重连与幂等

- 幂等表的键是“主体 + 幂等键”（`agent-host.ts:503`）。账号设备主体的 subject 跨重连不变，同一 epoch 内重连后重试会命中原来的接纳结果，不用改。
- 跨 epoch 不自动重试（概要设计 §9.10）。HP-13 确认 `session/history` 是否带 `userMessageId`；不带就新增只读操作 `session/findMessage { sessionId, userMessageId } → { found, turnId? }`，viewer 角色。
- 持久化幂等键列入 P6。

### 4.15 测试设计

| 编号 | 层 | 场景与断言 | 依据 |
|---|---|---|---|
| T-HP-01 | 集成 | 回归：`auto` 会话里上限为 `ask` 的远程 turn 写文件要等审批，走真实 Rust 与 sidecar 路径；旧代码上失败 | 概要设计 §12 第 1 条 |
| T-HP-02 | 单元 | `strictest` 四个来源取最严；空集合与未知字符串得 `Ask` | §4.4 |
| T-HP-03 | 集成 | 插话、Plan/Goal 续跑、队列恢复都继承上限，不能抬高 | §4.4 |
| T-HP-04 | 单元 | 账号设备主体不豁免、默认 `ask`；按未配对主体处理，`allow-session` 被拒；`applyCeilingToPairedDevices` 对现有已配对设备的结果不变 | §4.3、概要设计 §17.1 |
| T-HP-05 | 单元 | `session/create`、`session/configure` 超上限返回 `FORBIDDEN`；不带 `permissionMode` 时默认值夹到上限 | §4.5 |
| T-HP-06 | 集成 | 回归：`session/revoke` 后已建立的连接立即关闭、订阅释放；旧代码上失败 | 概要设计 §12 第 2 条 |
| T-HP-07 | 单元 | `closeConnectionsFor` 只关该主体的连接；与 `accept` 并发时不留悬挂项 | §4.6 |
| T-HP-08 | 单元 | 按主体取消只取消该主体，事件带 `reason`；持久化之后才回 `bye.ack`，中途崩溃后重发 `bye` 得到同样结果 | §4.7、§4.11 |
| T-HP-09 | 单元 | 投递与取消并发（显式同步点）：取消持久化后，该条目不再发出 `prompt` | §4.7 |
| T-HP-10 | 单元 | 投递回填 `principalSubject`；移除设备中止它运行中的 turn | §4.7 |
| T-HP-11 | 单元 | 账号设备的 attach、prioritize、reorder 不放行暂扣；`queue/resume` 放行；direct 设备的 attach 行为不变 | §4.8 |
| T-HP-12 | 集成 | 回归：投递撞上 `AGENT_BUSY` 时放回队首、不标失败，空闲后投递，不多出 turn；旧代码上失败 | 概要设计 §12 第 8 条 |
| T-HP-13 | 单元 | `admission: "reject_if_busy"` 在忙时返回 `AGENT_BUSY` 不入队；Main 的 `errorCode` 经适配层变成 `code` | §4.9 |
| T-HP-14 | 单元 | 超过高水位丢临时事件；持久事件放不下以 `CLIENT_TOO_SLOW` 关闭、游标可续接；没有 `bufferedBytes` 的传输行为不变 | §4.10 |
| T-HP-15 | 单元 | 信任链未就绪时远程来源的记录 `defer`，就绪后已移除设备的记录被取消 | §4.7、§4.11 |
| T-HP-16 | 契约 | turn 事件带与不带 `reason`、`origin`，新旧 schema 互读；`queue/resume` 的请求/响应、`queueResume` 能力位和 `queueHeld` 快照 | §4.8、§4.12 |
| T-HP-17 | 单元 | 改上限后新接纳的 turn 用新值；收紧对已排队的远程条目在投递时生效；改“只允许本机审批”后账号设备连接重连并拿到新角色 | §4.4、§4.13 |
| T-HP-18 | 单元 | 同一 epoch 内用同一幂等键重连重试，返回原接纳结果 | §4.14 |

### 4.16 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| HP-01 | 先写 T-HP-01、06、12，确认在旧代码上失败 | P0 | — | T-HP-01、06、12 在旧代码上失败，且原因正确 |
| HP-02 | host-core：`PermissionMode`、`strictest`、`resolve_effective_mode`、`session.beginTurn` 上限参数；列全调用点；核实是否要持久列与迁移 | P0 | HP-01 | T-HP-01 至 03 |
| HP-03 | sidecar 与 `RuntimeService.beginTurn` 传递上限 | P0 | HP-02 | T-HP-01、03 |
| HP-04 | `connection-registry.ts`、`closeConnectionsFor`；接入 `session/revoke`；定关闭码 | P0 | HP-01 | T-HP-06、07 |
| HP-05 | `RacpAuthenticator`、`account-device`、`Principal.kind`、`isCeilingExempt`、subject 解析 | P0 | — | 类型检查，T-HP-04 |
| HP-06 | `ceiling-guard.ts` 接入操作层 | P0 | HP-05 | T-HP-05 |
| HP-07 | `principal-control.ts`：按主体取消与中止、投递回填、`authorizeDelivery` | P0 | HP-05 | T-HP-08 至 10、15 |
| HP-08 | 放行规则、`resumeQueue`、`queue/resume` 与能力位、`queueHeld`；先查清本机现有的放行路径 | P0 | HP-05 | T-HP-11 |
| HP-09 | `RuntimePortError`、`requeueFront`；本机立即发送沿用 `reject_if_busy` | P0 | HP-01 | T-HP-12、13 |
| HP-10 | 积压信号与 `send-policy.ts` | P0 | — | T-HP-14 |
| HP-11 | `policy-store.ts`，RacpServer 与 Agent Host 共用 | P0 | — | T-HP-17 |
| HP-12 | turn 事件 `reason`（P0）；`origin` 与 `resolveOrigin`（P4）；核实 schema 是否允许额外字段 | P0、P4 | HP-07 | T-HP-16 |
| HP-13 | 确认 `session/history` 是否带 `userMessageId`，必要时新增 `session/findMessage` | P4 | — | T-HP-18 与新查询的测试 |
| HP-14 | 新 ADR 与规范草案（概要设计 §3、§20） | P0 | — | 评审通过 |

### 4.17 差异与待确认

1. 新增：投递时对远程来源的条目再取一次更严，本机收紧上限对已排队的条目也生效（§4.4）。
2. 新增：`authorizeDelivery`。信任链本次启动还没拉到时，远程来源的条目不投递（§4.7）。概要设计只要求“先拉信任链再投递”，没有覆盖本机放行暂扣的情况。
3. 细化，待确认：本机立即发送沿用现有的 `admission: "reject_if_busy"`，会话忙时仍返回 `AGENT_BUSY`、不入队，保持现有交互（§4.9）。概要设计只写了“改走 Agent Host”。
4. 新增：修改“只允许本机审批”后关闭账号设备的连接，让它们以新角色重连（§4.13）。
5. 细化：`origin` 经 `resolveOrigin` 注入，不改 `Principal`；`reason` 用 snake_case（§4.12）。
6. 新增：暂扣状态进入会话快照并发事件，可能新增 `queue.held`、`queue.resumed`（§4.8），属于共享契约增量。
7. 待确认：turn 事件 schema 是否允许额外字段，决定 `reason`、`origin` 要不要走能力位（§4.12）。
8. 代码位置：概要设计 §2.2 引用的 `agent-host.ts:169` 是上限常量 `MAX_IDEMPOTENCY_ENTRIES = 2000`，幂等表本身在 `:199`，淘汰在 `:1453` 附近。两处都对，概要设计不用改。

## 5. Desktop Main 装配

本章是 Desktop Main 一侧的装配：账号目录、Desktop 作为 Host、Desktop 作为使用方、本机立即发送改走 Agent Host，以及生命周期。Main 只做装配和转换，业务规则留在 relay-client 和 Agent Host（仓库 `AGENTS.md` §4、§7）。本章实现别章定义的接口：§3 的 `AccountService`、`SecretBox`、`VaultCryptoPort`、host-connector、consumer-connector；§4 的共享策略对象、`account-device` 主体与 `queue/resume`；§6 的私有 RPC；§7 的账号 IPC 契约。

### 5.1 现状

| 位置 | 现状 |
|---|---|
| `apps/desktop/electron/main/agent-host-bridge.ts:68-72` | `DESKTOP_PRINCIPAL` 为 `{ subject: "desktop", roles: ["owner"], pairedDevice: true }` |
| `agent-host-bridge.ts:75-81` | `createAgentHostBridge(options)` 经 `invokeIpc` 调用已注册的 IPC 处理器；注释说明刻意不走渲染进程和 `host.proxy` |
| `agent-host-bridge.ts:98-125` | 没有 host 时抛 `AGENT_UNAVAILABLE`；请求的有效模式会放宽会话模式时抛 `FORBIDDEN`；更严的覆盖值还没有按 turn 生效（`:117-119` 的注释） |
| `agent-host-bridge.ts:136`（概要设计核实） | 有效模式与会话模式不同时，作为 `permissionMode` 覆盖值交给 `agentPrompt` |
| `agent-host-bridge.ts:263-274` | `sessions`、`queueStore` 直连 host-core；`new AgentHost({ runtime, sessions, approvals, queueStore, onQueueChange })`，没有传策略 |
| `agent-host-bridge.ts:280-292` | 排队发送调用 `agentHost.startTurn(DESKTOP_PRINCIPAL, { admission: "queue", … })` |
| `apps/desktop/electron/main/ipc/agent-ipc.ts:340-352` | 立即发送直接 `host.call("session.beginTurn", { sessionId, providerId, modelId, sessionMessageId? })`，不带上限 |
| `agent-ipc.ts:243`（概要设计核实） | `/mcp:` 一类的本机展开 |
| `agent-ipc.ts:599-605` | 处理器直接用 TS 类型接收参数，没有运行时校验；Main 抛错写成 `Object.assign(new Error(…), { errorCode })` |
| `apps/desktop/electron/main/ipc/register.ts:228-268` | `handle`、`handleWithEvent` 注册处理器；`invokeFromRenderer` 对未注册的通道返回 `UNSUPPORTED`，先经 backend router 再走本地处理器；`assertMainWindowSender` 校验发送方。渲染进程只能调用已注册的通道 |
| `apps/desktop/electron/main/ipc/agent-import-ipc.ts:139`、`:188`；`config-sync-ipc.ts:34-48`；`background-tasks-ipc.ts:39-47` | Main 调 host-core 时方法名写死在调用处（如 `hostCall("skills.import", …)`、`callHost("backgroundTasks.list")`），没有找到按调用方给的方法名透传的通道 |
| `apps/desktop/electron/main/bootstrap/remote-hosts.ts:123-148` | `createRemoteHostsBoot`；`createRemoteHostRegistry({ dataDir, encryption, log })`（`:125`）；状态变化经 `options.emit(IPC.event.sessionsChanged, …)`（`:148`） |
| `remote-hosts.ts:168-190` | `createRacpRemoteHostClient({ transport: async () => …, reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 10 }, … })` |
| `apps/desktop/electron/main/remote/remote-host-registry.ts`、`bootstrap/startup.ts` | 仓库里用 `safeStorage` 的两处 |
| `apps/desktop/electron/main/bootstrap/shutdown.ts:60`、`:97` | 最后一个窗口关闭与 `before-quit` 的资源清理 |
| `apps/desktop/electron/main/index.ts:1124-1146` | `registerShutdownHandlers({ … })`，各 dispose 以字段传入 |
| `apps/desktop/electron/main/bootstrap/window.ts:618` | Main 向渲染进程推送用 `webContents.send(IPC.event.*, payload)` |

### 5.2 文件划分与行数预算

| 新文件（`apps/desktop/electron/main/` 下） | 内容 | 预算 |
|---|---|---|
| `account/account-bootstrap.ts` | 装配 `AccountService`、`SecretBox`、`VaultCryptoPort`、账号状态存储、策略对象；挂 dispose | 260 |
| `account/secret-box.ts` | `safeStorage` 实现的 `SecretBox` | 120 |
| `account/account-store.ts` | 账号状态文件的原子读写、按账号分目录 | 200 |
| `account/vault-crypto-port.ts` | `VaultCryptoPort` 到 §6.8 私有 RPC 的逐个映射 | 140 |
| `account/account-ipc.ts` | §7 的账号通道：校验、转发、`accountChanged` 推送 | 300 |
| `account/account-lifecycle.ts` | §5.9 的事件与步骤顺序 | 260 |
| `account/desktop-racp-host.ts` | `RacpServer` 装配、不支持 direct 配对的认证器 | 220 |
| `account/desktop-host-operations.ts` | `RacpHostOperations`（§5.6） | 420 |
| `remote/relay-host-source.ts` | 中继 Host 接入远程主机目录（§5.7） | 260 |

| 改动的文件 | 改动 | 净增 |
|---|---|---|
| `agent-host-bridge.ts` | 接收策略对象、`authorizeDelivery`、`resolveOrigin`；端口适配层把 `errorCode` 转成 `code`；`runtime.prompt` 改调 `deliverPrompt` | ≤+50 |
| `ipc/agent-ipc.ts` | 拆出 `deliverPrompt`；渲染进程的立即发送改走 Agent Host；带 `permission_ceiling`；远程来源跳过本机展开 | ≤+60 |
| `bootstrap/remote-hosts.ts` | 接入 relay-host-source 的 Host 与传输工厂 | ≤+30 |
| `bootstrap/shutdown.ts` | `before-quit` 时询问排队中的远程消息 | ≤+20 |
| `index.ts` | 账号装配一行，dispose 一行 | +2 |
| `packages/shared/src/protocol.ts` | 账号通道常量（§7 定义） | — |

`index.ts` 是热点文件，只加两行。

### 5.3 账号装配与持久化

`SecretBox`（§3 定义）用 `safeStorage.encryptString`、`decryptString` 实现，密文写进单独的文件，不写 `remote-hosts.json`：

```text
{userData}/account/{accountKey}/
  identity.bin    设备身份：签名私钥、Noise 私钥（SecretBox 加密）
  secrets.bin     refresh token（SecretBox 加密）
  state.json      账号状态（不含任何秘密）
```

- `accountKey = sha256(relayOrigin + "\n" + 小写邮箱)` 的前 16 个十六进制字符。设备身份在登录前就要用（登录证明要签名，概要设计附录 D），那时还不知道 accountId，所以按中继地址加邮箱分开存，满足“设备身份按账号分开保存”（概要设计 §11.6）。v1 不支持改邮箱。
- 写入先写临时文件再 `rename`，权限 0600；同一账号的写入串行。
- `safeStorage` 不可用时沿用 `remote-host-registry.ts` 的现有处理（经 `encryption` 注入，`remote-hosts.ts:125`），状态里给出 `secretProtection: "os" | "fallback"`，界面如实说明（概要设计 §8.1）。
- `state.json`：`relayOrigin`、`email`、`deviceId`、`accountId`、固定的 `genesisHash`、信任链副本与本机签过的条目哈希（格式由 §3 定义）、未送达的撤回（§3 定义）、见过的中继 Host（§5.7）、共享设置（开关、上限、只允许本机审批）、已读的提醒、同步 API 密钥开关。
- access token 只在内存里；每次刷新后经 `VaultCryptoPort` 推给 `configSync.account.setCredentials`（§6.6）。
- `vault-crypto-port.ts` 把 `VaultCryptoPort` 的每个方法写死映射到 §6.8 的一个私有 RPC，不接受调用方传入方法名。

### 5.4 账号 IPC 的 Main 侧

- 通道与类型由 §7 定义，常量放在 `packages/shared/src/protocol.ts`。`account-ipc.ts` 用 `handleWithEvent` 注册；会改状态的通道先调 `assertMainWindowSender`（`register.ts:262-268`）。
- 每个请求在 Main 侧按 §7 的 TypeBox schema 校验，不通过就返回 `INVALID_PARAMS`，不往下调用。现有处理器多数没有运行时校验（`agent-ipc.ts:599-600`），账号通道是例外，因为它们改的是信任链和共享状态。
- 处理器只调用 `AccountService` 和 `account-lifecycle` 的方法。没有任何账号通道按调用方给的名字转发到 host-core；测试断言 `configSync.account.*` 与 `secrets.*` 不经任何渲染进程通道可达（§6.8）。
- 通道与 `AccountService`（§3.13）的对应：处理器拆开对象参数，调用对应的方法，字段名两边一致，例如 `pairingJoin { code }` 调 `pairing.join(code)`。`signOut`、`setSharing`、`setSharingPolicy`、`removeDevice` 还要处理 Host 和 host-core，由 `account-lifecycle` 编排（§5.5、§5.9）。`AccountService` 里没有的三个通道也由 `account-lifecycle` 处理：`setVaultSync` 打开时，本机还没有账号命名空间就按概要设计 §10 首次开启或加入（用 §6.8 的私有 RPC），已有就取消暂停，活动后端是 S3 时先按 §6.5 切换；关闭时暂停账号后端（§6.11）。`resolveVaultRollback` 调 `configSync.account.resolveRollback`（§6.9）。`dismissAlert` 只改 `state.json` 里已读的提醒（§5.3）。
- `accountChanged`：订阅 `AccountService` 的快照事件，脱敏成 §7 的 `AccountState`，50 ms 合并一次，用 `webContents.send` 推送（写法同 `window.ts:618`）。渲染进程重载后调 `getState` 拿全量，不重放事件。
- 配对码和恢复密钥只出现在生成它的那次调用的返回值里，不进 `accountChanged`，不写日志。
- 错误：协议错误码原样透传给渲染进程，文案映射在 §7.7；未预期的错误去掉令牌后记日志，返回现有的内部错误码。口令、开通码、用户输入的配对码和恢复密钥同样不写日志；`INVALID_PARAMS` 不回显原值（概要设计 §14.2）。

### 5.5 Desktop 作为 Host：`desktop-racp-host`

```ts
createDesktopRacpHost(options: {
  agentHost: AgentHost;          // agent-host-bridge 创建的同一个实例
  policyStore: RacpPolicyStore;  // §4.13，由 account-bootstrap 创建
  operations: RacpHostOperations;// §5.6
  hostId: string;                // 设备身份里的 hostId（概要设计 §8.1）
  account: AccountService;
}): { server: RacpServer; dispose(): Promise<void> }
```

- 策略对象：`account-bootstrap` 按共享设置创建 `policyStore`，同时交给 `createAgentHostBridge`（新增可选参数，在 `agent-host-bridge.ts:266` 传给 `AgentHost`）和 `RacpServer`。本机改上限时只调 `policyStore.update`。
- 认证器：实现 §4 的 `RacpAuthenticator`，`authenticate()` 一律返回 `null`。Desktop 不监听端口，唯一入口是 host-connector 握手成功后调用 `server.accept()`（§3）。
- `authorizeDelivery`、`resolveOrigin`（§4）由 `AccountService` 的信任状态提供：本次启动后信任链还没拉取成功时返回 `defer`；发起设备已被移除时返回 `cancel`。
- 按主体关闭：信任链出现 `device.remove`、本机关闭共享、改“只允许本机审批”时，`account-lifecycle` 调 `server.closeConnectionsFor(subject, code)`（§4）。
- 首次打开共享时创建；关闭共享时保留实例，由 host-connector 拒绝新路由；退出登录、切换账号、退出应用时 `dispose`。

### 5.6 `desktop-host-operations`

| 成员（`packages/racp/src/host-operations.ts:89`，概要设计核实） | 实现 |
|---|---|
| 会话 catalog（`:36`）：create、configure、fork、rename、deriveTitle、compact | 经 `invokeIpc` 调现有处理器，写法同 `agent-host-bridge.ts:75-81` |
| 会话 catalog：delete | `FORBIDDEN`（owner 操作，账号设备主体没有 owner 角色） |
| 项目 catalog（`:50`）：list | 现有处理器 |
| 项目 catalog：register、browse | `FORBIDDEN` |
| 工作区：list、read、diff | 现有处理器，只读 |
| terminal、文件、工具类成员 | 不提供 |
| 附件 | 不声明能力（`packages/racp/src/server.ts:170-188` 已是 `attachments: false`） |

- 会话列表去掉 `native-pi:` 命名空间的会话，也去掉 `remote:` 前缀的会话（不做多跳）；按 id 访问这些会话按不存在处理（概要设计 §9.12）。
- `session/configure` 的上限检查在 RACP 操作层（§4），这里不重复。
- 每个方法对应的现有通道名在 DM-05 实施时逐个核对，本文不预设。
- `relayManage` 管理端口（ADR relay-session-management）：只有客户端显式声明且 Host 协商出 `relayManage`、当前控制同意仍有效时才暴露 `project/list`、`projectWorkspace/list|probe|branches|create`、账号中继 `session/create` 与 `session/archive`。Desktop 侧的新增适配器 `relay-management.ts` 解析本地项目与工作区、校验工作区归属和 active 状态、拒绝忙碌/原生/远端会话归档，并只向手机返回安全工作区字段和稳定错误码（`details.code`）；Host 路径与原始 Host 消息不出 Host。归档写入 host-core schema v35 的 `sessions.archived`，`session/archived` 后 Desktop 立即刷新隐藏。
- `relayTeam` 子能力（ADR relay-team-mode）：Host 仅在同时实现 `session/team` 与 `session/configureTeam` 时公布，账号设备只有在协商 `relayManage` 且控制同意有效时才获得。两个操作均为 controller、`remote-host` profile、闭合 schema；只要求可见、未归档的本地会话，只返回安全 Team 名单并只切换 `enabled`，过期 revision 返回 `CONFLICT`。Desktop 适配器首次开启未配置会话时写入已启用的用户/内置子 Agent 定义，关闭保留名单，并在写入后把名单推送到运行中的 runtime 供下一次 `Task` 使用；不改变权限模式、模型或远程上限。

### 5.7 Desktop 作为使用方：`relay-host-source`

- 输入：`AccountService` 给出的“本地信任链上已信任、在线、开启共享”的设备，过滤在 §3 做。
- 每台设备生成一个 Host：`hostKey = "relay-" + deviceId`，`url = "pi-relay://" + deviceId`（只用于显示），`transport: "relay"`；名称与指纹取自信任链。`deviceId` 不含冒号，远程会话 id `remote:relay-{deviceId}:{hostSessionId}` 合法。
- 传输：`createRacpRemoteHostClient` 的 `transport` 工厂（`remote-hosts.ts:168-170`）换成 consumer-connector 的 `ClientTransportFactory`（§3）。目标离线时工厂立即失败，不发 `route.open`；现有重连最多 10 次（`remote-hosts.ts:188`）很快耗尽，所以收到对方上线的 `presence.changed` 后由 relay-host-source 重建客户端，不依赖重连次数。
- 登记：见过的中继 Host 存在 `state.json`，不写 `remote-hosts.json`，与 direct、SSH 合并展示（概要设计 §11.4“分开保存”）。重启后离线的设备仍显示为离线分组。
- 远程主机的配对、移除处理器遇到 `relay-` 前缀的 hostKey 返回 `FORBIDDEN`；这两件事在账号页做。
- 离线：显示离线，变更返回 `AGENT_UNAVAILABLE`；重新上线后重连，不调用 `queue/resume`（概要设计 §9.9）。

### 5.8 本机立即发送与远程文本

- `agent-ipc.ts` 拆出内部函数 `deliverPrompt(request)`，即现在 `agentPrompt` 处理器里调用 host-core 的部分（`:340-352`），并增加 `permission_ceiling` 参数（§4.4）。
- 渲染进程的立即发送改为 `agentHost.startTurn(DESKTOP_PRINCIPAL, { admission: "reject_if_busy", … })`（§4.9）。bridge 的 `runtime.prompt` 改调 `deliverPrompt`，不再经 `agentPrompt` 通道，否则会绕回 Agent Host。
- 本机交互不变：空闲时立即开始，忙时返回 `AGENT_BUSY`。变化在于本机和远程由同一个接纳点按会话串行。
- 端口适配层把 Main 的 `errorCode`（`agent-ipc.ts:604`）转成 `RuntimePortError.code`（§4.9）。
- 远程来源：bridge 在请求上标明来源（主体是账号设备主体时）；`deliverPrompt` 遇到远程来源时跳过 `/mcp:` 一类的本机展开（`agent-ipc.ts:243`），文本按原文交给 host-core。

### 5.9 生命周期

| 事件 | Main 的处理顺序 |
|---|---|
| 应用启动 | 读 `state.json`；有账号就启动 `AccountService`（长连接、拉信任链）；access token 推给 host-core；信任链拉取成功前 `authorizeDelivery` 返回 `defer`；共享开着时创建 Desktop RACP Host |
| 登录 | `AccountService.signIn`；成功后同上 |
| 退出登录 | ① 向每台 Host 发 `bye { reason: "signed_out" }`，记下未确认的撤回 ② 上报 `signedOut` ③ 关闭路由与长连接，`dispose` Desktop RACP Host ④ 从远程目录去掉中继 Host ⑤ 吊销本设备的令牌族 ⑥ `configSync.account.clear { scope: "signOut" }`（§6.8）。设备仍在信任链上。从 P-21（`genesis_changed`）退出时，另外丢弃为旧链固定的创世哈希、信任链副本和本机签名记录（§3.13） |
| 切换账号 | 退出登录，再登录另一个账号；两个账号的身份与状态分开存 |
| 改中继地址 | 不支持：中继地址在打包时固定，换中继要换安装包（多端文档 §1） |
| 关闭共享 | ① 作为使用方：向每台 Host 发 `bye { reason: "sharing_disabled" }`，记下未确认的撤回，关闭出站路由 ② 作为 Host：拒绝新路由，取消账号设备主体的排队条目（§4），关闭入站连接，运行中的 turn 照常 ③ 上报共享已关闭 |
| 改上限、“只允许本机审批” | `policyStore.update`；后者另外关闭账号设备的连接，让对端按新角色重连 |
| 信任链出现 `device.remove` | 关闭与该设备的连接，取消、中止它的工作（§4）；从远程目录去掉它 |
| 本机被移除 | 停用账号功能，关闭全部连接；`configSync.account.clear { scope: "removed" }`；删除该账号的 `identity.bin`、`secrets.bin` 和状态文件，撤销令牌。被移除的身份不能复用，重新登录生成新身份并重新配对（概要设计 §11.6） |
| 信任链校验失败或分叉 | 停用账号功能，断开所有路由，不自动修复（概要设计 §13） |
| host-core 重启 | 重新推送 access token；账号后端配置与 vault key 已持久保存，不重推 |
| 应用退出 | 不算撤回同意，不发 `bye`。`before-quit`（`shutdown.ts:97`）时，如果本机在别的 Host 上还有排队中的远程消息，复用现有的生命周期弹窗事件提供“先取消再退出”（P-18）；然后关闭路由与长连接 |
| 渲染进程重载、窗口关闭 | 不影响账号；重载后 `getState` |

所有资源由 `account-bootstrap` 拥有，`dispose` 经 `registerShutdownHandlers`（`index.ts:1124`）挂上。

### 5.10 headless pi-host（P6）

只列清单：`pi-host account login | logout | status | pair --code | share on|off | devices`；`SecretBox` 用 host-core 的密钥存储实现；共用 relay-client 与 §4 的改动。详细设计在 P6 另写。

### 5.11 测试设计

桌面端测试沿用 `apps/desktop/test/*.test.mjs` 与 `node --test`（`apps/desktop/package.json:23`），例如 `boot-remote-hosts.test.mjs`、`config-sync-ipc.test.mjs`。

| 编号 | 层级 | 场景与断言 | 对应 |
|---|---|---|---|
| T-DM-01 | 单元 | `SecretBox` 往返；写入原子，中途失败不留半个文件；文件权限 0600 | §5.3 |
| T-DM-02 | 单元 | `state.json` 不含令牌、私钥；不同账号分开存 | §5.3 |
| T-DM-03 | 单元 | 账号通道参数不合 schema 返回 `INVALID_PARAMS`；改状态的通道拒绝非主窗口发送方 | §5.4 |
| T-DM-04 | 契约 | 没有渲染进程通道能到达 `configSync.account.*`、`secrets.*`；`accountChanged` 不含令牌、私钥、配对码、恢复密钥 | §5.4 |
| T-DM-05 | 单元 | AgentHost 与 RacpServer 拿到同一个策略对象，`update` 后两边同时生效 | §5.5 |
| T-DM-06 | 单元 | owner 操作返回 `FORBIDDEN`；`native-pi:`、`remote:` 会话不出现在列表里 | §5.6 |
| T-DM-07 | 单元 | hostKey 与 url 格式；对方上线后重建客户端；配对、移除处理器拒绝 `relay-` | §5.7 |
| T-DM-08 | 集成 | 立即发送经 Agent Host：空闲时开始，忙时 `AGENT_BUSY`；与排队投递并发时不丢消息、不多出 turn | §5.8、概要设计 §12 第 8 条 |
| T-DM-09 | 集成 | 远程 turn 的 `permission_ceiling` 到达 host-core；远程文本不做 `/mcp:` 展开 | §5.8 |
| T-DM-10 | 单元 | 退出登录的步骤顺序；`bye` 没送达时记下未送达的撤回 | §5.9 |
| T-DM-11 | 单元 | 关闭共享取消账号设备主体的排队条目，运行中的 turn 不中止 | §5.9 |
| T-DM-12 | 单元 | host-core 重启后重新推送 access token | §5.9 |
| T-DM-13 | 单元 | 退出应用时有排队中的远程消息就询问；不发 `bye` | §5.9 |
| T-DM-14 | 回归 | 现有 `boot-remote-hosts.test.mjs`、`config-sync-ipc.test.mjs` 与 direct、SSH 的远程测试不改即通过 | §5.7 |

### 5.12 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| DM-01 | `secret-box.ts`、`account-store.ts`、`account-bootstrap.ts` | P2 | §3 | T-DM-01、02 |
| DM-02 | `account-ipc.ts` 与通道常量 | P2 | UI-01 | T-DM-03、04 |
| DM-03 | `vault-crypto-port.ts`：`createWrapKey`、`recoveryWrapPub`（P2），其余方法（P5） | P2、P5 | HC-06 | T-DM-04 |
| DM-04 | 共享策略对象接入 bridge 与 `RacpServer` | P0 | HP-11 | T-DM-05 |
| DM-05 | `desktop-racp-host.ts`、`desktop-host-operations.ts` | P3 | HP-04、HP-05、§3 | T-DM-06 |
| DM-06 | `relay-host-source.ts`，接入 `remote-hosts.ts` | P3 | §3 | T-DM-07、14 |
| DM-07 | 拆出 `deliverPrompt`；立即发送改走 Agent Host；错误字段适配 | P0 | HP-09 | T-DM-08 |
| DM-08 | `permission_ceiling` 透传；远程文本不展开 | P0（上限）、P4（文本） | HP-02 | T-DM-09 |
| DM-09 | `account-lifecycle.ts`；`shutdown.ts` 的退出询问；本机 `agentResumeQueue` 的 Main 转发 | P2 至 P4 | DM-01、DM-02、HP-07 | T-DM-03、10 至 13 |
| DM-10 | 未送达撤回的持久化 | P4 | §3 | T-DM-10 |

### 5.13 差异与待确认

1. 设备身份与账号状态按 `sha256(relayOrigin + "\n" + 小写邮箱)` 分开存，因为登录前就要用设备私钥签名；v1 不支持改邮箱。（新增）
2. 见过的中继 Host 存在 `state.json`，重启后离线设备仍显示。（细化概要设计 §11.4）
3. 拆出 `deliverPrompt`，避免 bridge 的 `runtime.prompt` 经 `agentPrompt` 绕回 Agent Host。（新增）
4. 账号通道在 Main 侧做运行时 schema 校验，改状态的通道要求主窗口发送方；现有处理器多数没有运行时校验。（新增）
5. Desktop RACP Host 在首次开启共享时才创建。（细化）
6. host-core 重启的检测点、`desktop-host-operations` 各方法对应的现有通道名，实施前核对。（待确认）
7. 退出应用的询问复用现有的生命周期弹窗事件。（细化）

## 6. host-core 账号保险库

本章是概要设计 §10 在 host-core 一侧的实现，内容包括传输与持久格式、包装密钥与 HPKE、私有 RPC `configSync.account.*`、回滚检查和轮换状态机。按 §0.3，私有 RPC 和轮换状态机由本章定义。本章用到、但由别章定义的接口只写名字：§2 保险库对象存储接口，§3 包装对象签名与 `vault.set` 追加原语，§5 Desktop Main 装配。

下文的 `config_sync/…`、`rpc/…`、`state.rs`、`secrets.rs`、`db/…` 都指 `crates/host-core/src/` 下的文件。host-core 没有自己的 `AGENTS.md`：根 `AGENTS.md` 路由表指向的那个文件不存在，所以本章按根 `AGENTS.md` 执行。

### 6.1 现状与改动范围

| 位置 | 现状 |
|---|---|
| `config_sync/mod.rs:1-11` | 只声明 `crypto`、`domains`、`engine`、`merge`、`transport` 五个模块，导出 `S3Config`、`S3Transport`、`remote_error_is_offline`（`:11`） |
| `config_sync/engine.rs:26-59` | `baseline`、`conflicts`、`connection`、`apply`、`coordinator`、`handlers`、`engine_history`、`progress`、`engine_remote` 挂在 `engine` 下（另有只在测试里用的 `engine_s3_tests`），通过 `use super::*` 共用私有函数 |
| `config_sync/engine.rs:66-73` | `CONFIG_NS = "configSyncS3"`，`CONFIG_KEY = "config"`，`FORMAT = "pi-harbor-config-sync-s3"`，`MAX_RETRIES = 3`，`MAX_RETAINED_REVISIONS = 30` |
| `config_sync/engine.rs:87-137` | `StoredConfig` 用 `#[serde(flatten)]` 展开 `S3Connection`（`:92-93`）。字段有 `include_secrets`（`:99`）、`paused`（`:103`）、`vault_id` 与 `vault_header: VaultHeader`（`:104-105`）、`last_revision_id`（`:111`）、`last_error_code`（`:115`），以及退避用的 `retry_count`、`next_retry_at`（`:121-123`） |
| `config_sync/engine.rs:139-146`、`:223-261` | `RemoteHead { format, version, revision_id, history }`。`PublicState` 只有 S3 字段，没有区分后端的字段 |
| `config_sync/engine.rs:599-644`、`:774-789` | 状态串里没有鉴权专用的值，`last_error` 非空就是 `error`（`:633-634`）。`mark_error` 按消息归类：以 `CONFIG_SYNC_AUTH`、`CONFIG_SYNC_PERMISSION`、`CONFIG_SYNC_CRYPTO` 开头，或含 `401 Unauthorized`、`403 Forbidden`、`authentication` 的，都记为 `AUTH_REQUIRED`（`:782-789`） |
| `config_sync/connection.rs:72-74`、`:143-145` | S3 凭据存在 `secret:config-sync:s3:{state_id}:connection`。`configured_transport` 只会返回 `S3Transport` |
| `config_sync/handlers.rs:81-90`、`:115-118`、`:382-401` | S3 的 `configure` 先要求条件写探测通过，再读远端 `header`。vault key 以 `secret_ref_for_vault(vault_id)` 为键存进 SecretStore。`disconnect` 删除凭据、vault key、`base.bin`、`pending.bin` 和 kv 记录 |
| `config_sync/coordinator.rs:25-48` | `sync_once` 从头到尾持有 `config_sync_lock`。`paused` 时直接返回；没有 vault key 时报 `CONFIG_SYNC_LOCKED` |
| `config_sync/coordinator.rs:96-105` | 读到远端 head 后，只有 head 缺失、本机又有 `last_revision_id` 时才拒绝（`CONFIG_SYNC_REMOTE`），不检查 `history` |
| `config_sync/coordinator.rs:324`、`:328-329`；`rpc/mod.rs:379-384` | 调度入口是 `sync_if_enabled`，每 30 秒一次。本地去抖 30 秒，远端轮询 300 秒。`last_error_code` 为 `LOCKED`、`AUTH_REQUIRED`、`UNSUPPORTED_SERVER` 时跳过 |
| `config_sync/engine_remote.rs:8-10`、`:20-33`、`:238-239`、`:344-345` | 远端对象都在 `vault/{vault_id}/` 下。`validate_remote_id` 接受字母、数字和 `-_:.`，最长 128。`upload_snapshot`、`publish_head` 等函数直接接收 `&S3Transport` |
| `config_sync/transport.rs:14`、`:271-312`、`:375-415` | 对象上限 64 MiB。条件写遇到 412 或 409 都返回 `Ok(false)`；删除遇到 404 算成功。只接受强 ETag。网络错误分为 `CONFIG_SYNC_TIMEOUT` 和 `CONFIG_SYNC_NETWORK`；服务端错误名只回显白名单里的 |
| `config_sync/crypto.rs:12`、`:33-46`、`:107-120`、`:284-291` | `FORMAT_VERSION = 2`；`VaultHeader.kdf` 必填；`VaultKey` 派生了 `Debug`。认证数据包含 `FORMAT_VERSION` 和 `vault_id`，对象密钥按用途和 `vault_id` 派生，所以新头部不能借用这个版本号。`object_id` 依赖 vault key |
| `rpc/config_sync_rpc.rs:14-35`；`rpc/mod.rs:694-712` | 有 13 个 `configSync.*` 方法，未知方法报 `CONFIG_SYNC_INVALID`。`config_sync_rpc_err` 把冒号前的字符串作为 `errorCode`，未列出的错误码映射为数字码 1000 |
| `rpc/mod.rs:2181-2194`、`:2747-2793` | `app.handshake` 只校验协议版本。`secrets.set`、`secrets.delete`、`secrets.has`、`secrets.getForRuntime` 接受任意 `secretRef` |

要改的地方：

- 头部：现在只支持口令派生（`crypto.rs:33-43`）。新增不带口令参数的 v3 头部（§6.5）。
- 配置：现在只有一个 S3 命名空间（`engine.rs:66-67`）。账号后端使用独立的命名空间，两种后端互斥（§6.5）。
- 传输：引擎绑定在 `S3Transport` 上。抽出 `ObjectStore`，新增 `RelayTransport`（§6.3、§6.4）。
- 鉴权：概要设计 §2.2 第 9 条说“传输错误码里没有鉴权失败”，这与代码不符。S3 已经使用 `CONFIG_SYNC_AUTH` 前缀（如 `connection.rs:83`），`mark_error` 把它归为 `AUTH_REQUIRED`，调度随之跳过。真正缺的是令牌更新后自动恢复（§6.6）。
- 回滚：现在只检查 head 是否缺失（`coordinator.rs:101-105`）。补上历史包含检查和分叉检测（§6.9）。
- 密钥边界：`secrets.getForRuntime` 按任意 ref 返回明文（`rpc/mod.rs:2782-2793`），所以能调用 host-core 的进程都能读出 vault key。这与概要设计 §10.4 的“vault key 不离开 host-core”相悖。改法是加保留前缀（§6.8）。

### 6.2 文件划分与行数预算

| 新文件 | 内容 | 预算 |
|---|---|---|
| `config_sync/object_store.rs` | `ObjectStore` trait、`ConfigTransport`、S3 委托实现（§6.3） | 120 |
| `config_sync/relay_transport.rs` | `RelayTransport`、路径与状态码映射、`AccountCredentialSlot`（§6.4、§6.6） | 380 |
| `config_sync/wrap.rs` | HPKE 密封与解封、包装密钥、恢复包装密钥派生、`info` 编码（§6.7） | 300 |
| `config_sync/backend.rs`* | `BackendKind`、`SyncConnection`、`AccountConnection`、`AccountSyncState`、活动后端判定、账号后端的类别策略（§6.5、§6.11） | 260 |
| `config_sync/account.rs`* | `configSync.account.*` 的分发与处理（§6.8） | 520 |
| `config_sync/rotation.rs`* | `RotationRecord`、暂存、`reconcile`、本地切换与重新加密、清扫、上传闸门（§6.10） | 560 |
| `config_sync/rollback.rs`* | 回滚与分叉检测、`resolveRollback`、`observePeerHead`（§6.9） | 220 |
| `config_sync/relay_transport_tests.rs`、`account_tests.rs`、`rotation_tests.rs` | 假中继（`TcpListener`，写法同 `transport_tests.rs:196`）、共用的条件读写用例、私有 RPC 契约、轮换崩溃矩阵 | 各 ≤650 |
| `packages/relay-client/src/vault-rotator.ts` | 轮换编排（§6.10），只调用 §3 的原语和 `VaultCryptoPort` | 300 |

| 改动的文件 | 改动 | 净增 |
|---|---|---|
| `config_sync/mod.rs` | 声明 `object_store`、`relay_transport`、`wrap` | +4 |
| `config_sync/engine.rs` | 挂载四个子模块；`StoredConfig.connection` 与 `vault_header` 换类型，新增 `account` 字段；`load_config`、`save_config`、`status`、`mark_error`、`PublicState` 按后端分支 | ≤+60 |
| `config_sync/crypto.rs` | 新增 `DeviceWrapHeader`、`StoredVaultHeader`，以及 `HEADER_VERSION_DEVICE_WRAP = 3` | +50 |
| `config_sync/connection.rs`、`handlers.rs` | `configured_transport` 改为返回 `ConfigTransport`；S3 专用函数经 `as_s3()` 取连接；账号后端生效时，S3 的 `configure` 报 `CONFIG_SYNC_CONFLICT` | +40 |
| `config_sync/engine_remote.rs`、`coordinator.rs` | 参数改为 `&impl ObjectStore`；加回滚检查、上传闸门和账号后端的调度条件 | +45 |
| `config_sync/transport.rs` | 抽出 `origin_allowed`、`http_client` 供两种传输共用，S3 的错误文案不变 | ±10 |
| `rpc/config_sync_rpc.rs` | 把 `configSync.account.` 前缀转给 `account::handle` | +2 |
| `rpc/mod.rs` | `secrets.*` 四个分支加保留前缀检查；`stageRotation` 豁免单请求预算；补新错误码的数字码 | +12 |
| `secrets.rs`、`state.rs`、`crates/host-core/Cargo.toml` | `is_reserved_ref`；`AppState.config_sync_credentials`；新增 `hpke`、`zeroize` 依赖 | +25 |

- `engine.rs` 已有 1505 行，超过仓库 `AGENTS.md` §7 对 Rust 模块“约 1000 行”的提示。所以新逻辑都放进新文件，`engine.rs` 只加挂载和小分支。`rpc/mod.rs` 有 11784 行，同样只加检查行。
- 带 `*` 的文件沿用 `connection.rs` 的挂法（`#[path]` 加 `use super::*`，见 `engine.rs:30-32`），可以直接使用 `load_config`、`persist_encrypted`（调用处见 `engine.rs:838`）等私有函数，不必放宽可见性。
- 上表中的 Rust 文件由 HC 任务实施。`vault-rotator.ts` 放在 relay-client 包里，因为签名私钥在 Main 一侧；它的设计以 §6.10 为准，也由 HC 任务实施，不改 §3 的其他文件。

### 6.3 传输抽象 `ObjectStore`

新文件 `config_sync/object_store.rs`。trait 的方法与 `S3Transport` 现有的 `get`、`put_if_none`（`transport.rs:285`）、`put_if_match`（`:291`）、`delete`（`:304`）、`probe`（`:316`）一一对应。错误类型仍是 `anyhow::Error`，消息以“错误码加冒号”开头，由 `config_sync_rpc_err` 解析（`rpc/mod.rs:694-712`）。

```rust
// config_sync/object_store.rs
pub(crate) trait ObjectStore: Send + Sync {
    fn get(&self, relative: &str)
        -> impl Future<Output = Result<Option<(Vec<u8>, Option<String>)>>> + Send;
    fn put_if_none(&self, relative: &str, body: Vec<u8>) -> impl Future<Output = Result<bool>> + Send;
    fn put_if_match(&self, relative: &str, etag: &str, body: Vec<u8>)
        -> impl Future<Output = Result<bool>> + Send;
    fn delete(&self, relative: &str) -> impl Future<Output = Result<()>> + Send;
    fn probe(&self) -> impl Future<Output = Result<ProbeResult>> + Send;
}

pub(crate) enum ConfigTransport { S3(S3Transport), Relay(RelayTransport) }
// impl ObjectStore for S3Transport：五个方法显式委托给固有方法，如 S3Transport::get(self, relative)
// impl ObjectStore for RelayTransport：见 §6.4
// impl ObjectStore for ConfigTransport：按变体 match 转发
```

- S3 实现只做委托，不改请求、签名和状态码映射。`transport_tests.rs`、`engine_s3_tests.rs` 不做任何改动就能通过，以此证明行为不变（T-HC-01）。
- 引擎函数（如 `engine_remote.rs:238-239`、`:344-345`）的参数改为 `&impl ObjectStore`。`coordinator.rs:96-99` 改为拿 `ConfigTransport`。S3 的 `configure` 仍然直接使用 `transport_with_credentials`（`handlers.rs:80`）。
- 为什么用 trait 加 enum，不只用 enum：同一组条件读写用例可以写成泛型，对 S3 夹具和假中继各跑一遍（概要设计 §17.1“对象存储”）。RPITIT 加 `Send` 约束需要 Rust 1.75 以上，仓库已经在用 1.82 才有的 `Option::is_none_or`（`connection.rs:57`）。
- 不改成错误枚举：字符串前缀贯穿 `mark_error`、`remote_error_is_offline`、`config_sync_rpc_err` 和现有测试，全部替换超出本章范围。这一项列为后续重构建议。

| 新增错误码（附录 B） | 产生处 | 记录与调度 |
|---|---|---|
| `CONFIG_SYNC_AUTH_REQUIRED` | 中继返回 401，或没有与当前配置匹配的令牌 | `mark_error` 记为 `TOKEN_REJECTED`。这个判断必须放在 `engine.rs:782` 的 `CONFIG_SYNC_AUTH` 前缀分支之前，否则会被归为 `AUTH_REQUIRED` 并进入跳过表。调度按 epoch 判断（§6.6） |
| `CONFIG_SYNC_ROLLBACK_SUSPECTED` | 检测到回滚或分叉（§6.9） | 记为 `ROLLBACK_SUSPECTED`。`account.rollback` 非空时，`sync_once` 一开始就返回，直到调用 `resolveRollback` |
| `VAULT_ROTATION_PENDING` | 已有一份不同的暂存时再次暂存；轮换待执行期间调用 `restore` | 上传闸门本身不报这个错（§6.10） |
| `VAULT_KEY_UNTRUSTED` | 解封得到的 key 与本机已存的不同 | 拒绝覆盖，不改配置 |
| `VAULT_QUOTA_EXCEEDED` | 中继返回 413 或 507 | 归为 `error`，沿用现有退避（`coordinator.rs:345`） |

另外新增 `remote_error_requires_auth`，与 `remote_error_is_offline` 并列。`config_sync_rpc_err`（`rpc/mod.rs:701-710`）补上数字码：`CONFIG_SYNC_AUTH_REQUIRED` 为 1001，`CONFIG_SYNC_ROLLBACK_SUSPECTED` 和 `VAULT_ROTATION_PENDING` 为 1008，`VAULT_KEY_UNTRUSTED` 为 1003。字符串形式的 `errorCode` 原样透传。

### 6.4 `RelayTransport`

新文件 `config_sync/relay_transport.rs`，实现 §6.3 的 `ObjectStore`。中继一侧的保险库对象接口由 §2 定义，这里只写 host-core 一侧。

```rust
pub(crate) struct RelayTransport {
    origin: Url,                       // 与 S3 端点一样经过 origin_allowed
    vault_id: String,
    slot: Arc<AccountCredentialSlot>,  // §6.6
    max_object_bytes: u64,             // configure 时由 probe 得到
    client: reqwest::Client,           // transport.rs 抽出的 http_client
}
impl RelayTransport {
    pub(crate) fn new(origin: Url, vault_id: String,
                      slot: Arc<AccountCredentialSlot>, max_object_bytes: u64) -> Result<Self>;
}
```

| 方法 | 请求 | 结果 |
|---|---|---|
| `get` | `GET /v1/vaults/{vaultId}/o/{relative}` | 200 → `Some((body, etag))`；404 → `None` |
| `put_if_none` | `PUT …`，`If-None-Match: *` | 201 → `true`；412 → `false` |
| `put_if_match` | `PUT …`，`If-Match: <etag>` | 200 → `true`；412 → `false` |
| `delete` | `DELETE …` | 204 → `Ok(())`；对象不存在也是 204 |
| `probe` | `GET /v1/vault/probe` | 条件写支持、`maxObjectBytes`、账号配额与已用量 |

- `relative` 原样接在 `/o/` 后面。引擎的远端路径本身带 vault_id（概要设计 §10.3），新旧 vault 不会撞路径。发送前按概要设计 §10.3 校验：只允许 `A-Za-z0-9._/-`，不含 `..`，不超过 512 字符。不合法就报错，不发请求。
- 每个请求带 `Authorization: Bearer <access token>`，令牌取自凭据槽。槽为空，或令牌所属的账号、设备与当前配置不符，直接返回 `CONFIG_SYNC_AUTH_REQUIRED`，不发请求。
- 正文超过 `max_object_bytes` 时在本地返回 `VAULT_QUOTA_EXCEEDED`，不上传。
- 状态码：401 → `CONFIG_SYNC_AUTH_REQUIRED`，同时在凭据槽记下被拒的代次（§6.6）；403 → 普通错误，消息里只带中继错误码（如 `DEVICE_BLOCKED`），不用 `CONFIG_SYNC_PERMISSION` 前缀；412 → `false`；413、507 → `VAULT_QUOTA_EXCEEDED`；429、5xx、连接失败和超时沿用 `S3Transport` 现有的错误码与文案，`remote_error_is_offline` 的离线判断照常生效；其他状态码按 `S3Transport` 对意外状态码的现有处理。错误消息不带中继返回的 `message`，401、403 的消息也不带 HTTP 状态文本，否则会被 `mark_error` 的字符串匹配（`engine.rs:785-787`）归为 `AUTH_REQUIRED`。
- ETag 当作不透明字符串，原样交回 `put_if_match`。
- 包装对象（`/v1/vaults/{vaultId}/keys/{recipient}`）和整库删除（`DELETE /v1/vaults/{vaultId}`）不经过 `RelayTransport`。前者由 relay-client 签名后上传（概要设计 §10.4），后者由 `vault-rotator.ts` 在清理时调用（§6.10）。host-core 只读写 `/o/` 下的对象。

### 6.5 头部、命名空间与活动后端

头部（`config_sync/crypto.rs`）：

```rust
pub(crate) const HEADER_VERSION_DEVICE_WRAP: u32 = 3;

#[derive(Serialize, Deserialize)]
pub(crate) struct DeviceWrapHeader {
    format: String,        // 沿用 FORMAT（engine.rs:66-73），远端格式校验不用分支
    version: u32,          // 3
    vault_id: String,
    key_source: String,    // "device-wrap"
    generation: u64,       // 与链上 vault.set 一致
    created_at: String,
}

pub(crate) enum StoredVaultHeader {
    Passphrase(VaultHeader),      // 现有头部，版本与字段不变，kdf 仍必填（crypto.rs:35）
    DeviceWrap(DeviceWrapHeader),
}
```

- 反序列化先读 `version`：现有版本走 `Passphrase`，3 走 `DeviceWrap`，其他版本拒绝。对象加密，以及按 vault_id 派生的对象密钥和认证数据（`crypto.rs:107`）都不变，账号后端只换 vault key 的来源。
- 旧版本应用读不到 v3 头部：它只读 S3 命名空间，账号后端的远端对象也只在中继上。

命名空间（`config_sync/backend.rs`）：

| 数据 | S3（不变） | 账号后端（新） |
|---|---|---|
| 连接配置 | kv `configSyncS3/config`（`engine.rs:66-73`） | kv `configSyncAccount/config`：`AccountConnection { relayOrigin, accountId, deviceId, vaultId, generation, header, maxObjectBytes }`，加上 `AccountSyncState { rollback?, fork? }` |
| 活动后端 | 没有记录就是 S3，与现在一致 | kv `configSyncBackend/active = { kind: "account", s3PausedBySwitch }` |
| 凭据 | `secret:config-sync:s3:{state_id}:connection`（`connection.rs:72-74`） | access token 只在内存里（§6.6） |
| vault key | `secret_ref_for_vault(vault_id)`（`handlers.rs:115-118`） | 同一个函数；vaultId 由 host-core 随机生成，不会与 S3 冲突 |
| 包装私钥 | — | `secret:config-sync:account:{accountId}:{deviceId}:wrap-key` |
| 本地缓存 | 现有的 `base.bin`、`pending.bin` | 同类文件放在按 vaultId 分开的目录里 |
| 轮换记录 | — | kv `configSyncAccount/rotation`（§6.10） |

- `StoredConfig` 在内存里仍是一个结构，`connection: SyncConnection`（`S3(S3Connection) | Account(AccountConnection)`），按后端写到不同的命名空间。S3 的序列化保持逐字节兼容，仍用 `#[serde(flatten)]` 展开 `S3Connection`（`engine.rs:92-93`）。
- 切到账号后端（`configSync.account.configure`）按这个顺序写：先写账号命名空间，再写 `configSyncBackend/active`。S3 原本没有暂停时，把 S3 配置的 `paused`（`engine.rs:103`）置真，并记 `s3PausedBySwitch: true`。中途崩溃时，要么还是 S3，要么切换已经完整。S3 的本地状态和远端对象都不删（概要设计 §10.7）。
- 切回 S3：删除 `configSyncBackend/active`；`s3PausedBySwitch` 为真时把 S3 的 `paused` 改回假。账号命名空间保留，再切回账号保险库时不用重新加入。
- 账号后端生效时，S3 的 `configure` 返回 `CONFIG_SYNC_CONFLICT`（§6.2），提示先在云同步页切换后端。
- 降级到旧应用：它看到的 S3 配置是暂停的，不会同步；账号命名空间和中继上的对象它都不碰。

### 6.6 凭据槽与代次

```rust
// state.rs：AppState.config_sync_credentials: Arc<AccountCredentialSlot>
pub(crate) struct AccountCredentialSlot { inner: Mutex<Option<SlotEntry>> }
struct SlotEntry {
    relay_origin: String,
    account_id: String,
    device_id: String,
    access_token: Zeroizing<String>,  // Debug 输出脱敏
    expires_at: i64,
    epoch: u64,                       // host-core 每收到一次推送加一
    rejected_epoch: Option<u64>,      // 中继返回 401 时记下
}
```

- `setCredentials` 只在内存里替换整条记录，代次加一。`relayOrigin`、`accountId`、`deviceId` 与账号配置不符时拒绝推送，槽不变。推来的令牌与刚被拒的那个相同时，新的一代直接记为被拒。
- 调度：槽为空，或 `rejected_epoch == Some(epoch)` 时，coordinator 跳过账号后端，状态显示 `TOKEN_REJECTED`。Main 推来新令牌后，coordinator 立即排一次同步，不等 30 秒的定时检查。S3 后端不受影响。
- 账号后端没有口令可以重新输入，所以 `mark_error` 对它不把 `CONFIG_SYNC_CRYPTO`（解开包装或解密对象失败）记为 `AUTH_REQUIRED`（`engine.rs:784`），而是记为普通错误，按现有退避重试，界面显示出错（P-12）。记为 `AUTH_REQUIRED` 会进跳过表（`coordinator.rs:340`），界面还会提示重新登录，而重新登录解决不了解密失败。`authRequired` 只由凭据槽决定。S3 后端照旧。
- 令牌不落盘。host-core 重启后槽为空，由 Main 按 §5 的生命周期重新推送（概要设计 §13）；账号配置和 vault key 已持久保存，不用重推。
- `expires_at` 只用来提醒 Main：距过期不到 60 秒时，状态里带 `credentialsExpiring: true`，Main 据此刷新再推送。host-core 自己不刷新，也不持有 refresh token（概要设计 §10.3）。

### 6.7 包装与 HPKE（`wrap.rs`）

- 依赖：`hpke` crate，RFC 9180 base 模式，套件为 DHKEM(X25519, HKDF-SHA256)、HKDF-SHA256、AES-256-GCM（概要设计 §10.4）。`Cargo.toml` 现在没有 X25519、HKDF 或 HPKE 的依赖；现有的 `ring` 只支持临时 X25519 私钥，存不了静态的包装私钥。新增 `hpke` 与 `zeroize`，版本在实施时锁定。
- 包装密钥：`createWrapKey` 用 `OsRng` 生成 X25519 密钥对，私钥存到 `secret:config-sync:account:{accountId}:{deviceId}:wrap-key`，返回公钥（base64url）。已经存在就返回现有公钥。链上设备描述里的 `wrapPub` 不能改（概要设计 §8.2），重新生成会让本机再也解不开新的包装。
- 恢复包装密钥：按 §3.9 的派生规则（附录 D 没有给出）从恢复密钥得到 X25519 密钥对。恢复密钥只经本机 RPC 传入，用完立即清零，不落盘。HPKE 和这一步都只在 Rust 里实现一份；relay-client 只派生恢复签名密钥（§3.9）。
- `info` 与 AAD 按附录 D 编码，`info` 是 `{ purpose: "pi-relay.wrap.v1", account, vaultId, generation, recipient }` 的 JCS。字段只有字符串和整数，host-core 用固定结构的规范化编码器生成，不引入通用 JCS 库；与 relay-client 的编码结果用同一组字节向量互测（T-HC-07）。
- 密封：每个接收者做一次 single-shot seal，明文是 32 字节的 vault key。返回 `{ recipient, enc, ct, ctHash }`，`ctHash = SHA-256(enc || ct)`，进入 relay-client 签名的包装对象（附录 D `pi-relay.wrap.v1`）。
- 解封：relay-client 先校验包装对象的签名、`vaultId` 和 `generation`（概要设计 §10.4），再调 `unwrapVaultKey`。host-core 用本机包装私钥（或恢复包装私钥）解开，检查长度为 32。本机已有这个 vaultId 的 key 且内容不同时返回 `VAULT_KEY_UNTRUSTED`，不覆盖；否则写入 `secret_ref_for_vault(vaultId)`。任何响应都不含 key。
- 内存：vault key、包装私钥和恢复派生的结果都放在 `Zeroizing` 里。实施时核实 `VaultKey` 的 `Debug` 不输出内容；如果是派生出来的，改成手写的脱敏实现。

### 6.8 私有 RPC `configSync.account.*`（`account.rs`）

`rpc/config_sync_rpc.rs` 把 `configSync.account.` 前缀转给 `account::handle`（§6.2）。host-core 现在不区分 RPC 调用方（§6.1），所以“只对本机 Main 开放”靠两点保证：Main 不向渲染进程开放任何能转发这些方法、或者能传任意 `secrets.*` ref 的通道（§5）；host-core 的 `secrets.*` 拒绝 `secret:config-sync:` 前缀的 ref（`is_reserved_ref`）。

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `configure` | `{ relayOrigin, accountId, deviceId, vaultId, generation, mode: "create" \| "join" }` | `{}` | 切换活动后端（§6.5）。先 `probe`，要求支持条件写，记下 `maxObjectBytes`。`create` 写新 head；`join` 走现有的加入与三路合并。本机没有 vault key 时报现有的未解锁错误 |
| `setCredentials` | `{ relayOrigin, accountId, deviceId, accessToken, expiresAt }` | `{ epoch }` | 只存内存（§6.6） |
| `createWrapKey` | `{ accountId, deviceId }` | `{ wrapPub }` | 幂等（§6.7） |
| `recoveryWrapPub` | `{ recoveryKey }` | `{ wrapPub, recipient }` | 新增。`recipient` 是 `recovery-` 加恢复包装公钥的指纹；relay-client 用它写 `RecoveryDescriptor` |
| `createVaultKey` | `{ accountId }` | `{ vaultId }` | 首次开启同步时用；key 只进 SecretStore |
| `wrapVaultKey` | `{ accountId, vaultId, generation, recipients: [{ recipient, wrapPub }] }` | `{ wraps: [{ recipient, enc, ct, ctHash }] }` | 接收者数受设备数上限约束（概要设计 §15） |
| `unwrapVaultKey` | `{ accountId, vaultId, generation, recipient, enc, ct, recoveryKey? }` | `{}` | 带 `recoveryKey` 时用恢复包装私钥（§6.7） |
| `markRotationPending` | `{ vaultId }` | `{}` | 新增。关闭这个 vault 的上传闸门（§6.10） |
| `stageRotation` | `{ accountId, oldVaultId, newGeneration }` | `{ stagedVaultId }` | 新增（§6.10）。不受单请求预算限制 |
| `reconcileRotation` | `{ chainVaultId, chainGeneration }` | `{ outcome: "committed" \| "aborted" \| "none" }` | 新增（§6.10） |
| `resolveRollback` | `{ choice: "remote" \| "local" }` | `{}` | 新增（§6.9） |
| `observePeerHead` | `{ peerDeviceId, vaultId, revisionId }` | `{}` | 新增（§6.9） |
| `clear` | `{ scope: "signOut" \| "removed" \| "superseded", vaultId? }` | `{}` | 见下表 |

`clear` 的三种范围（概要设计 §11.2 只写了“清除账号后端的配置、令牌和对应的 vault key”）：

| scope | 删除 | 保留 |
|---|---|---|
| `signOut` | 账号命名空间、活动后端记录（S3 按 §6.5 恢复）、令牌、这个账号所有 vault 的 key 与本地缓存 | 包装私钥。设备仍在链上，`wrapPub` 不能改，下次登录还要用它解开包装 |
| `removed` | 上面全部，加上包装私钥 | — |
| `superseded` | 只删旧 vaultId 的 key 与本地缓存 | 其他全部 |

三种范围都不删已经写进本机 provider 配置和密钥存储的内容，与 S3 的 `disconnect`（`handlers.rs:382-401`）一致。这一点待确认（§6.15）。

现有 `configSync.getState` 返回的 `PublicState` 增加 `backend: "s3" | "account" | null` 和 `account?: { vaultId, generation, authRequired, credentialsExpiring, rotation?, rollback?, fork? }`（概要设计 §10.2 第 5 条）。共享类型在 §7 定义。

### 6.9 回滚与分叉（`rollback.rs`）

- 检查点：账号后端每次读到远端 head（`engine_remote.rs:103` 的结构校验之后）都检查一次。本机的 `last_revision_id`（`engine.rs:111`）为空，也就是首次加入时，跳过。
- 判定：`head.revision_id` 等于 `last`，或者 `head.history` 含 `last`，就是正常的。否则记 `account.rollback = { localRevision, remoteRevision, detectedAt }`，返回 `CONFIG_SYNC_ROLLBACK_SUSPECTED`。远端只保留 30 个版本（`MAX_RETAINED_REVISIONS`），本机离线太久也会落到这里。两种情况分不清，统一提示（概要设计 §10.2 第 7 条）。
- 暂停：`account.rollback` 非空时，`sync_once` 一开始就返回（§6.3）。本地改动照常记入待上传，不丢。
- `resolveRollback`：
  - `remote`：以远端 head 为新基线，清掉 `rollback`；本机还没上传的改动按现有的三路合并排到远端 head 之上。
  - `local`：以远端当前 head 为父版本、本机状态为内容生成新修订，用 `put_if_match` 写入，成功后清掉 `rollback`。其他设备的 history 会包含这次修订，不会再触发判定。
- 分叉：端到端握手时双方交换保险库 head 摘要（概要设计 §9.4），Main 据此调 `observePeerHead`。在同一个 vaultId 下，对方的 `revisionId` 既不是本机已知的 head，也不在最近一次读到的远端 history 里，就先重读一次远端 head；还是没有，就记 `account.fork = { peerDeviceId, peerRevision }` 并提示（P-12）。分叉只提示，不暂停同步；之后远端 head 包含了对方的修订，就自动清除。

### 6.10 轮换

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Pending: 链上出现触发条目
    Pending --> Staging: 本机有保险库权限且在线
    Staging --> Staged: 记录写入，暂存 head 建好
    Staged --> Committed: vault.set CAS 成功
    Staged --> Aborted: CAS 失败
    Staging --> Recovering: 崩溃后重启
    Staged --> Recovering: 崩溃后重启
    Recovering --> Committed: 链上最新 vault 等于暂存
    Recovering --> Aborted: 链上最新 vault 不是暂存
    Committed --> Idle: 清除记录
    Aborted --> Idle: 回到链上的 vault，删除暂存
```

| 步 | `vault-rotator.ts`（relay-client） | host-core |
|---|---|---|
| 0 | 在链上最新 `vault.set` 之后发现触发条目（概要设计 §10.6）；每台有保险库权限的设备都调 `markRotationPending` | 关闭旧 vault 的上传闸门：`sync_once` 照常拉取、合并，跳过上传，不报错 |
| 1 | 本机有保险库权限且在线时开始：调 `syncNow` | 从旧 vault 最后拉取、合并一次 |
| 2 | 调 `stageRotation` | 生成新 vaultId 和 key；写轮换记录 `{ oldVaultId, oldGeneration, stagedVaultId, stagedGeneration, phase: "staged" }`；本机切到暂存 vault，用合并后的内容 `put_if_none` 建 head |
| 3 | 按将要 CAS 的那个 head 计算接收者：剩下的有保险库权限的设备，加上生效的恢复密钥。调 `wrapVaultKey`，再签名并上传包装（§3） | 密封 |
| 4 | 以 `expectedHead` 追加 `vault.set { vaultId: 暂存, generation: 旧 + 1 }`（§3） | — |
| 5a | CAS 成功：调 `reconcileRotation(暂存)` | 清除轮换记录，返回 `committed` |
| 5b | CAS 失败：调 `reconcileRotation(链上最新)`，再调中继的 `DELETE /v1/vaults/{暂存}` | 删除暂存的 key 与缓存，回到链上最新的 vault（是别的设备刚发布的新 vault 时，按第 6 步加入），清除记录，返回 `aborted` |
| 6 | 其他设备看到新的 `vault.set`：核对签名者有保险库权限，取给自己的包装并验签，调 `unwrapVaultKey`。host-core 有未处理的待导入时，先提示用户处理（概要设计 §10.6），再调 `configure(join)` | 解包、切换；本机没同步的改动走正常的加入与合并 |
| 7 | 所有有保险库权限的设备都回执了不小于该 `vault.set` 的 seq，或者已过 30 天：调中继的 `DELETE /v1/vaults/{旧}`。各设备切换后调 `clear(superseded, 旧)` | 删除旧 vault 的 key 与缓存 |

- 崩溃收尾：host-core 启动时发现轮换记录，就在状态里报 `rotation: { stagedVaultId, phase }`，上传闸门保持关闭。Main 拉取信任链之后调 `reconcileRotation(链上最新)`：等于暂存，结果是 `committed`；不等于，结果是 `aborted`，vault-rotator 同时删除中继上的暂存 vault。所以 CAS 之前崩溃只会留下孤立的暂存对象；CAS 之后崩溃，其他设备照常切换（概要设计 §10.6）。
- 不丢改动：切到暂存 vault 之后的本地改动记入暂存 vault 的待上传。中止时，这些改动按三路合并重新排到链上最新的 vault，不丢弃。
- 两台设备同时轮换：都能完成暂存，但只有一个 CAS 成功。失败的一方按 5b 中止，再按第 6 步加入胜者的 vault。
- 轮换待执行期间调用 `restore` 返回 `VAULT_ROTATION_PENDING`；已经有一份不同的暂存时再调 `stageRotation`，也返回它（§6.3）。
- 轮换记录存在 kv `configSyncAccount/rotation`，与 `StoredConfig` 一样加密持久化（`persist_encrypted`），不新增 SQLite 表，不需要 schema 迁移。

### 6.11 同步范围与类别

- 账号后端的类别固定为 provider 相关的域加 `credentials`，`include_secrets`（`engine.rs:99`）为真。其他域到 P6 再逐个开放（概要设计 §10.5）。类别策略写在 `backend.rs`，账号后端不读 S3 页面上的类别选择。
- “同步 API 密钥”开关（§7）关闭时，账号后端进入 `paused`，不清除；打开时恢复。暂停与恢复沿用现有的 `configSync.pause { paused }`（`rpc/config_sync_rpc.rs:19-24`），改为作用于活动后端，只有 S3 时行为不变。v1 没有“只同步配置、不同步密钥”这种组合。
- 排除项沿用现有规则：厂商 OAuth 令牌与 cookie、插件提供的 provider、S3 凭证、设备密钥、vault key、机器密钥（概要设计 §10.5）。
- 实施前核实：provider API 密钥写入快照只受 `include_secrets` 控制（`domains_capture.rs:667`），`credentials` 默认不勾选（`domains.rs:331`）。两者对不上时，以“账号后端的快照只含 provider 域及其密钥”这条测试为准（T-HC-16）。

### 6.12 兼容矩阵

| 情况 | 结果 |
|---|---|
| 旧应用读已有的 S3 数据 | 不变 |
| 新应用读已有的 S3 数据 | 不变；`ObjectStore` 只做委托，现有测试不改（T-HC-01） |
| 新应用写新的账号数据 | 账号命名空间、v3 头部、按 vaultId 分开的缓存 |
| 降级到旧应用，账号数据还在 | 旧应用只看到暂停的 S3 配置，不同步，也不碰账号命名空间和中继对象。旧应用没有保留前缀检查 |
| 切换后端时崩溃 | §6.5 的写入顺序保证要么还是 S3，要么切换完整 |
| 轮换中途崩溃 | 按 §6.10 收尾 |
| host-core 重启 | 槽为空，等 Main 重推；配置和 vault key 已持久保存 |
| 已经解包、`configure` 没完成 | 下次登录重做，两步都幂等 |

### 6.13 测试设计

| 编号 | 层级 | 场景与断言 | 对应 |
|---|---|---|---|
| T-HC-01 | 回归 | 抽出 `ObjectStore` 后，`transport_tests.rs`、`engine_s3_tests.rs` 不改一行全部通过 | §6.3 |
| T-HC-02 | 契约 | 同一组条件读写用例对 S3 夹具和假中继各跑一遍：get 的 404 与带 ETag 的 200、put_if_none 的 201 与 412、put_if_match 的 200 与 412、delete 幂等、probe | §6.3、§6.4 |
| T-HC-03 | 单元 | 状态码映射；非法路径（`..`、超长、非法字符）不发请求；超过 `maxObjectBytes` 在本地报 `VAULT_QUOTA_EXCEEDED` | §6.4 |
| T-HC-04 | 单元 | `mark_error` 把 `CONFIG_SYNC_AUTH_REQUIRED` 记为 `TOKEN_REJECTED`，不进跳过表；账号后端的 `CONFIG_SYNC_CRYPTO` 记为普通错误，不记 `AUTH_REQUIRED`；数字码正确 | §6.3、§6.6 |
| T-HC-05 | 集成 | 401 之后同一代令牌不再发请求；推来新令牌后立即同步；host-core 重启后槽为空 | §6.6 |
| T-HC-06 | 单元 | 现有口令头部的样本照常读写；v3 头部往返；未知版本被拒；S3 配置的序列化逐字节不变 | §6.5 |
| T-HC-07 | 单元 | HPKE 通过 RFC 9180 Appendix A 中 KEM 0x0020、KDF 0x0001、AEAD 0x0002 的官方向量，含 `DeriveKeyPair`；`info` 的字节与 relay-client 的 JCS 结果一致 | §6.7 |
| T-HC-08 | 契约 | 每个 `configSync.account.*` 的参数校验与错误；响应和日志里都没有 vault key、包装私钥、令牌；`secrets.*` 拒绝保留前缀 | §6.8 |
| T-HC-09 | 单元 | 解开的 key 与本机已有的不同，报 `VAULT_KEY_UNTRUSTED`，不覆盖；`createWrapKey` 幂等 | §6.7 |
| T-HC-10 | 集成 | 远端 history 不含 `last_revision_id` 时暂停并报 `CONFIG_SYNC_ROLLBACK_SUSPECTED`，本地改动不丢；`resolveRollback` 两条路径；首次加入不判定 | §6.9 |
| T-HC-11 | 单元 | `observePeerHead` 发现分叉时只提示、不暂停；远端 head 追上后自动清除 | §6.9 |
| T-HC-12 | 集成 | 轮换崩溃矩阵：写记录后、建好暂存 head 后、上传包装后、CAS 成功但还没 reconcile 时各崩溃一次，重启后的结果符合 §6.10 | §6.10 |
| T-HC-13 | 集成 | 两台设备同时轮换：一个 CAS 成功，另一个中止后加入胜者，双方的本地改动都在 | §6.10 |
| T-HC-14 | 集成 | 切到账号后端时暂停 S3，不删 S3 的本地与远端数据；切回后恢复；账号后端生效时 S3 的 `configure` 报 `CONFIG_SYNC_CONFLICT` | §6.5 |
| T-HC-15 | 集成 | `clear` 三种范围各自删除和保留的内容；本机的 provider 配置和密钥都保留 | §6.8 |
| T-HC-16 | 单元 | 账号后端的快照只含 provider 域及其密钥，排除项都不在 | §6.11 |
| T-HC-17 | E2E | `pnpm test:e2e:config-sync` 照常通过；E2E-RELAY-013、014、019、020（概要设计 §16 P5 的验收） | §8.2 |

### 6.14 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| HC-01 | 抽出 `ObjectStore`、`ConfigTransport`，S3 只做委托 | P5 | — | T-HC-01 |
| HC-02 | `RelayTransport`、状态码映射、假中继测试服务 | P5 | HC-01；§2 的保险库对象接口 | T-HC-02、03 |
| HC-03 | 凭据槽、按代次调度、`mark_error` 的判断顺序、数字码 | P5 | HC-02 | T-HC-04、05 |
| HC-04 | v3 头部、账号命名空间、活动后端与 S3 暂停 | P5 | HC-01 | T-HC-06、14 |
| HC-05 | `wrap.rs`：包装密钥生成与恢复包装派生（P2）；HPKE 密封与解开、`info` 编码（P5）；新增 `hpke`、`zeroize` | P2、P5 | — | T-HC-07、09 |
| HC-06 | `account.rs` 私有 RPC：`createWrapKey`、`recoveryWrapPub` 与 `secrets.*` 的保留前缀（P2），其余方法（P5）；与 §5 一起确认 Main 不转发 | P2、P5 | P2 部分：HC-05、HC-12；P5 部分：HC-03、HC-04 | T-HC-08、15 |
| HC-07 | `rollback.rs` | P5 | HC-04 | T-HC-10、11 |
| HC-08 | `rotation.rs`：记录、暂存、`reconcileRotation`、上传闸门 | P5 | HC-06 | T-HC-12、13 |
| HC-09 | `vault-rotator.ts` 编排 | P5 | HC-08；§3 的签名与追加原语 | T-HC-12、13 |
| HC-10 | 账号后端的类别策略；核实 `include_secrets` 与 `credentials` | P5 | HC-04 | T-HC-16 |
| HC-11 | `PublicState` 的后端判别字段与共享类型 | P5 | HC-04；§7 | T-HC-14 |
| HC-12 | 加保留前缀之前，先查 config_sync 以外有没有读取 `secret:config-sync:` 的地方；核实 `VaultKey` 的 `Debug` | P2 | — | T-HC-08 |

### 6.15 差异与待确认

1. 新增私有 RPC：`recoveryWrapPub`、`markRotationPending`、`stageRotation`、`reconcileRotation`、`resolveRollback`、`observePeerHead`。概要设计 §11.2 只列了七个，轮换、回滚和恢复包装需要这些入口。
2. `clear` 分三种范围，登出时保留包装私钥。已写进本机 provider 存储的配置和 API 密钥在任何范围都不删，与 S3 的 `disconnect` 一致。**待确认**：本机被移除时是否应清除这些密钥。
3. 鉴权错误：`CONFIG_SYNC_AUTH` 前缀已经存在（`engine.rs:782`），概要设计 §2.2 第 9 条说“没有鉴权失败这一类”，不准确。新码要排在它前面判断。
4. 413、507：概要设计 §10.3 写的是“现有的超限错误”，附录 B 则定义了 `VAULT_QUOTA_EXCEEDED`。本章按附录 B。
5. 密钥边界：`secrets.getForRuntime` 对任意 ref 都返回明文，host-core 也不区分 RPC 调用方（§6.1）。本章加了保留前缀，并要求 Main 不转发。这是现有的暴露面，**待确认**是否先于账号功能单独修复。
6. 恢复包装密钥由 host-core 派生，恢复密钥经本机 RPC 传入、只在内存里。概要设计 §8.6 没有写这一步在哪个进程做。
7. 轮换记录存在加密的 kv 里，不新增 SQLite 表。
8. 本机丢了轮换记录时，孤立的暂存 vault 没人清理。由中继回收：既不是链上最新、也不是上一个 `vault.set` 引用、30 天没有写入的 vault 整库删除（§2.9，T-RS-15）。
9. 分叉只提示、不暂停；疑似回滚才暂停（概要设计 §10.2 第 7 条只写了提示）。
10. `vault-rotator.ts` 放在 relay-client 包里，由 HC 任务实施（§6.2），与 §0.3“§3 提供原语、§5 装配”一致。

## 7. 渲染进程与界面

本章覆盖渲染进程和账号 IPC 契约。按 §0.3，账号 IPC 契约（通道、请求与返回类型、脱敏的 `AccountState`、`accountChanged`、preload 暴露）和错误码到界面文案的映射由本章定义，Main 侧实现在 §5。界面编号对应原型 `docs/design/account-relay-remote-sharing.html`。账号与保险库的流程放在 service 和 hook 里，不进 `apps/desktop/src/stores/app-store.ts`（热点）。

### 7.1 现状

| 位置 | 现状 |
|---|---|
| `packages/shared/src/protocol.ts:68-69`、`:524`、`:604` | 通道表 `IPC.invoke`、`IPC.event` 与白名单 `IPC_WHITELIST`；新通道要同时加进白名单 |
| `protocol.ts:234-246`、`:292-314` | 通道名格式 `pi-harbor/configSync/<action>`、`pi-harbor/remoteHost/<action>` |
| `apps/desktop/src/lib/api.ts:972-989`、`:2270-2280` | 渲染进程经 `window.piDesktop` 调用：`invoke<T>(IPC.invoke.x, input)`；事件用 `window.piDesktop.on(…)`，返回取消订阅函数，只做类型断言 |
| `apps/desktop/electron/main/ipc/config-sync-ipc.ts:22-48` | 每个通道用写死的方法名调 `callHost("configSync.getState")` 等，`input: unknown` 不经校验交给 host-core；除 `configSyncTest`、`configSyncListHistory` 外，结果都经 `configSyncChanged` 推送（`:27-29`） |
| `apps/desktop/src/lib/settings-search.ts:8-21`、`:36-57` | `SettingsTabId`；`SettingsNavEntry { id, labelKey, titleKey, group, keywordKeys, developerOnly?, … }`；`SETTINGS_NAV` |
| `settings-search.ts:293-312` | `sync`、`remoteHosts` 都在 `system` 组 |
| `apps/desktop/src/features/settings/SettingsPage.tsx:247-248`、`:664-666`、`:152` | 图标映射；按 tab 渲染页面；注释说明关闭开发者模式后云同步、远程主机页不可用，页面回退 |
| `apps/desktop/src/components/settings/ConfigSyncPage.tsx:403-419`、`:409` | 页面内部状态；`connectionReady` 只认 S3 字段 |
| `ConfigSyncPage.tsx:181`、`:202` | 订阅 `api.onConfigSyncChanged`、`onConfigSyncProgress` |
| `apps/desktop/src/components/settings/RemoteHostsPage.tsx:41-44`、`:339-340` | 连接状态文案；按 transport 选文案，目前只区分 ssh |
| `packages/shared/src/types/remote-host.ts:24`、`:66` | `RemoteHostTransport = "direct" \| "ssh"`；连接状态 `connected \| connecting \| reconnecting \| disconnected \| action-required` |
| `apps/desktop/src/components/Sidebar.tsx:1056`、`:2232` | 远程会话用 `remoteHostLabel` 拼标签、显示来源 |
| `apps/desktop/src/features/settings/primitives.tsx:28-98` | `SettingsRow`、`SettingsCard` |
| `packages/i18n/src/locales/*/index.ts` | 9 种语言：de、en、es、fr、ko、pt-BR、tr、zh-CN、zh-TW；没有找到回退规则的位置 |
| `apps/desktop/package.json:23`、`apps/desktop/test/settings-remote-hosts.test.mjs:8-20` | `node --test test/*.test.mjs`；设置页测试读源码文本做契约断言，没有 jsdom 或 React Testing Library |

### 7.2 账号 IPC 契约

- 类型放在新文件 `packages/shared/src/types/account.ts`；通道常量加进 `IPC.invoke`、`IPC.event` 和 `IPC_WHITELIST`。通道名 `pi-harbor/account/<action>`。
- 每个请求类型都有对应的 TypeBox schema，供 Main 侧校验（§5.4）。
- `api.ts` 按现有的扁平写法新增 `accountGetState()`、`accountSignIn(req)` 等，以及 `onAccountChanged(listener)`（写法同 `api.ts:2275-2280`）。

| action | 请求 | 返回 | 说明 |
|---|---|---|---|
| `getState` | — | `AccountState` | 渲染进程重载后拿全量 |
| `signIn` | `{ email, password, setupCode? }` | `AccountState` | 带开通码、账号还没有信任链时进入 `genesisPending` |
| `completeGenesis` | `{ includeRecovery }` | `AccountState` | 写创世条目；`includeRecovery` 时带上 `recoveryCreate` 生成的那把 |
| `signOut` | — | `AccountState` | 顺序见 §5.9 |
| `changePassword` | `{ current, next }` | `void` | 只能在已信任设备上（概要设计 §7.2） |
| `setDeviceLabel` | `{ label }` | `AccountState` | 1 至 64 个字符；追加 `device.update` |
| `pairingCreate` | — | `{ pairingId, code, expiresAt }` | 配对码只在这次返回值里 |
| `pairingJoin` | `{ code }` | `AccountState` | 忽略大小写与分隔符 |
| `pairingAccept` | `{ pairingId, grantVault }` | `AccountState` | 用户核对指纹一致后调用 |
| `pairingCancel` | `{ pairingId, reason: "user" \| "fingerprint_mismatch" }` | `AccountState` | 指纹不一致也走这里 |
| `recoveryCreate` | — | `{ recoveryKey }` | 只显示一次；创世前调用时只留在 Main 内存，等 `completeGenesis` |
| `recoveryUse` | `{ recoveryKey }` | `AccountState` | 进入 `recoveryReview` |
| `recoveryConfirmReview` | `{ remove: string[], recoveryKey?: string }` | `AccountState` | 复核未完成时重启仍停在复核；需要重新输入恢复密钥，错误返回 `RECOVERY_KEY_INVALID` |
| `recoveryReplace` | `{ currentRecoveryKey? }` | `{ recoveryKey, effectiveAt? }` | 不带旧密钥时进入 72 小时等待期 |
| `removeDevice` | `{ deviceId }` | `AccountState` | |
| `clearPendingDevice` | `{ deviceId }` | `AccountState` | |
| `setSharing` | `{ enabled }` | `AccountState` | |
| `setSharingPolicy` | `{ ceiling?, localApprovalOnly? }` | `AccountState` | |
| `setVaultSync` | `{ enabled }` | `AccountState` | 云同步页选“账号保险库”也用它 |
| `resolveVaultRollback` | `{ choice: "remote" \| "local" }` | `AccountState` | Main 调 `configSync.account.resolveRollback`（§6.8、§6.9） |
| `dismissAlert` | `{ alertId }` | `AccountState` | 只在本机记为已读 |
| 事件 `accountChanged` | — | `AccountState` | 见 §5.4 |

```ts
// packages/shared/src/types/account.ts
export type AccountTrust = "signedOut" | "genesisPending" | "pendingPairing"
  | "trusted" | "recoveryReview" | "disabled" | "removed";
export type AccountDisabledReason =
  | "ledger_invalid" | "ledger_fork" | "unsigned_self" | "genesis_changed";
export type SharingStatus = "off" | "connecting" | "online" | "reconnecting" | "offline";
export type PermissionCeiling = "ask" | "accept-edits" | "auto";

export interface AccountDeviceView {
  deviceId: string; fingerprint: string;        // 4 个一组，如 k3m9-x2pq-7tvd
  label: string; platform: string; joinedAt: string;
  via: "genesis" | "pairing" | "recovery";
  isSelf: boolean; online: boolean; sharing: boolean; vaultAccess: boolean;
  lastSignedAt?: string;                        // P-11 复核用
}

export interface AccountState {
  relay: { configured: boolean; origin: string | null; displayName: string | null; reachable: boolean | null };   // 打包时固定，多端文档 §1.4
  email: string | null;
  trust: AccountTrust;
  disabledReason?: AccountDisabledReason;
  self?: { deviceId: string; fingerprint: string; label: string; platform: string };
  secretProtection: "os" | "fallback";
  devices: AccountDeviceView[];
  pendingDevices: { deviceId: string; fingerprint: string; label: string;
                    platform: string; seenAt: string }[];
  pairing: {
    outgoing?: { pairingId: string; expiresAt: string; state: "open" | "expired" | "invalidated" };
    incoming?: { pairingId: string; label: string; platform: string; fingerprint: string };
  };
  sharing: { enabled: boolean; status: SharingStatus; ceiling: PermissionCeiling;
             localApprovalOnly: boolean; availableHosts: number;
             inboundQueued: number; inboundRunning: number };   // P-18 的确认文案
  removals: { deviceId: string; label: string; at: string;
              hosts: { deviceId: string; label: string; acked: boolean }[] }[];
  undeliveredWithdrawals: { hostDeviceId: string; label: string; since: string }[];
  recovery: { state: "unset" | "active" | "pending"; effectiveAt?: string; initiatedBy?: string; reviewNeedsKey?: boolean };
  vaultSync: { enabled: boolean; backend: "account" | "s3" | null; lastSyncedAt?: string;
               conflicts: number; rollback: boolean; fork: boolean;
               rotationPending: boolean; authRequired: boolean };
  alerts: { id: string; at: string; deviceLabel?: string;
            kind: "recovery_join" | "device_removed" | "recovery_pending" | "ledger_stale" }[];
}
```

- `AccountState` 不含令牌、私钥、vault key、配对码、恢复密钥。`fingerprint` 是 `deviceId` 的前 12 个字符，4 个一组（概要设计 §8.1）。
- 从 `AccountService` 快照（§3）到 `AccountState` 的映射在 §5 的 `account-ipc.ts` 里做。
- 本机会话的“继续执行队列”不属于账号通道：新增 `IPC.invoke.agentResumeQueue { sessionId }`，Main 调 `AgentHost.resumeQueue`（§4.8）。远程会话经远程 backend 发 `queue/resume`。

### 7.3 前端结构

| 新文件 | 内容 | 预算 |
|---|---|---|
| `apps/desktop/src/features/account/account-client.ts` | 包装 `api.account*` 调用；错误码到 i18n key 的映射（§7.7） | 160 |
| `features/account/useAccountState.ts` | 首次 `getState`，再订阅 `onAccountChanged`；用 `useSyncExternalStore` | 80 |
| `features/account/account-view-model.ts` | 纯函数：共享状态行、设备行、提醒级别、按钮是否可用 | 260 |
| `apps/desktop/src/components/settings/account/AccountSettingsPage.tsx` | 页面骨架，六节按概要设计 §11.5 的顺序 | 200 |
| `account/RelaySection.tsx`、`SignInSection.tsx`、`TrustSection.tsx` | P-02、P-04、P-20、P-21 | 各 ≤220 |
| `account/SharingSection.tsx` | P-07、P-18 | 260 |
| `account/DevicesSection.tsx` | P-08、P-09 | 280 |
| `account/PairingDialogs.tsx`、`RecoveryDialogs.tsx` | P-05、P-06；P-03、P-10、P-11 | 各 ≤300 |
| `account/VaultSyncSection.tsx`、`AccountAlerts.tsx` | P-12；P-19 | 各 ≤200 |
| `components/settings/ConfigSyncBackendSelect.tsx` | P-13 | 160 |
| `components/settings/RemoteHostsRelaySection.tsx` | P-14 | 160 |
| `components/TurnOriginBadge.tsx`、`QueueResumeBanner.tsx` | P-16、P-17 | 各 ≤120 |

| 改动的文件 | 改动 |
|---|---|
| `settings-search.ts` | `SettingsTabId` 加 `"account"`；`SETTINGS_NAV` 在 `sync`（`:293`）前加一条，`group: "system"`，带 `keywordKeys` |
| `SettingsPage.tsx` | 图标映射（`:247-248`）与渲染分支（`:664` 附近）各加一行 |
| `ConfigSyncPage.tsx` | 挂 `ConfigSyncBackendSelect`；`connectionReady`（`:409`）只在 S3 后端时检查 S3 字段 |
| `RemoteHostsPage.tsx` | transport 文案（`:339-340`）加 `relay`；挂 `RemoteHostsRelaySection`；中继 Host 不显示配对、移除 |
| `Sidebar.tsx` | 中继 Host 与 direct、SSH 一样用 `remoteHostLabel`（`:1056`）；离线时加标记 |
| `ChatTranscript.tsx`、`Composer.tsx` | 热点文件，各最多加一行挂载 |
| `apps/desktop/src/lib/api.ts` | 账号调用与 `onAccountChanged` |
| `packages/shared/src/types/remote-host.ts:24` | `RemoteHostTransport` 加 `"relay"`（概要设计 §11.2） |

### 7.4 各界面

| 编号 | 组件 | 状态来源 | 调用 | 要点 |
|---|---|---|---|---|
| P-01 | `AccountSettingsPage` | `AccountState` | — | 常显账号（含本机信任状态）、远程共享和我的设备；信任尚未建立时把等待中的步骤保持展开；已信任设备的其余设置收进唯一一个“高级设置”折叠。分区只渲染行，卡片或折叠由页面决定 |
| P-02 | `SignInSection` | `relay`、`trust` | `signIn` | 中继地址只读，注明打包时固定（多端文档 §1）；错误不区分邮箱不存在与口令错误；退避倒计时取自错误详情 |
| P-03 | `RecoveryDialogs` | `trust: "genesisPending"` | `recoveryCreate`、`completeGenesis` | 勾选“已保存”后“完成”才可用；跳过要二次确认，并说明两个后果 |
| P-04 | `TrustSection` | `trust: "pendingPairing"`、`self.fingerprint` | `pairingJoin` | 等待时显示本机指纹；`PAIRING_*` 错误留在本节 |
| P-05 | `PairingDialogs` | `pairing.outgoing` | `pairingCreate`、`pairingCancel` | 倒计时按 `expiresAt`；关闭弹窗即取消；重载后配对码不再显示；另有供手机扫描的二维码，点击后才显示，弹窗打开期间禁止截屏（多端文档 §4.3） |
| P-06 | `PairingDialogs` | `pairing.incoming` | `pairingAccept`、`pairingCancel` | “允许同步 API 密钥”默认勾选；本机没有保险库权限时禁用；加入的是手机（`wrapPub` 为 `null`）时不显示，`grantVault` 固定为 false（多端文档 §4.3） |
| P-07 | `SharingSection` | `sharing` | `setSharing`、`setSharingPolicy` | 五种状态；未信任时禁用；开关行只显示状态徽标、共享设备数与入站计数（详情不再重复状态文字）；权限上限与只允许本机审批收在“权限与审批”折叠里，说明放进问号提示；放宽上限时警告；关闭“只允许本机审批”只显示对应确认文案 |
| P-08 | `DevicesSection` | `devices`、`pendingDevices`、`alerts` | `clearPendingDevice`、`dismissAlert` | 本机那一行没有“移除”；手机那一行标“只能操控远程会话”，没有 Host 和保险库权限（多端文档 §4.1）；待配对设备只在存在时显示 |
| P-09 | `DevicesSection` | `removals` | `removeDevice` | 移除有保险库权限的设备时，确认文案说明会轮换，并提示到服务商处轮换真正的密钥 |
| P-10 | `RecoveryDialogs` | `recovery` | `recoveryCreate`、`recoveryReplace` | 新密钥只显示一次；没有旧密钥时提示 72 小时 |
| P-11 | `RecoveryDialogs` | `trust: "recoveryReview"`、`devices`、`reviewNeedsKey` | `recoveryUse`、`recoveryConfirmReview` | 每一行确认或移除后，“完成加入”才可用；重启后要求重新输入恢复密钥 |
| P-12 | `VaultSyncSection` | `vaultSync` | `setVaultSync`、`resolveVaultRollback` | `backend === "s3"` 时禁用并链接到云同步页 |
| P-13 | `ConfigSyncBackendSelect` | 云同步状态的后端判别字段（§6） | `setVaultSync` | 切换前确认；未登录或未信任时“账号保险库”禁用 |
| P-14 | `RemoteHostsRelaySection` | `transport: "relay"` 的远程主机 | — | 标“账号”；按钮跳到账号页 |
| P-15 | `Sidebar` | 远程会话 | — | 设备名与在线状态；离线时变更返回 `AGENT_UNAVAILABLE` |
| P-16 | `TurnOriginBadge` | turn 事件的 `origin`（§4） | 审批照旧 | 来源随 turn 持久化，重载后仍显示（多端文档 §2.2）；手机发来的显示“来自 Pixel 8”这类设备名 |
| P-17 | `QueueResumeBanner` | 会话快照的 `queueHeld`（§4） | `queue/resume`、`agentResumeQueue` | 对端没有该能力位时不显示按钮 |
| P-18 | `SharingSection` | `sharing.inboundQueued`、`inboundRunning`、`undeliveredWithdrawals` | `setSharing` | 退出应用的询问由 Main 发起（§5.9） |
| P-19 | `AccountAlerts` | `disabledReason`、`alerts` | `dismissAlert`、`signOut` | 停用账号功能的三种用 `role="alert"`，其余用 `role="status"` |
| P-20 | `SignInSection` | `undeliveredWithdrawals` | `signOut` | 切换账号就是退出后再登录 |
| P-21 | `TrustSection` | `disabledReason: "genesis_changed"` | `signOut` | 提示重新配对；中继上的旧保险库不再使用，本机已有的 provider 配置和密钥保留（§6.8）；退出时丢弃为旧链固定的状态（§3.13） |

账号页的分层：

- 常显：账号（已登录时含邮箱、退出登录和本机状态徽标/指纹）、远程共享、我的设备；安全告警仍只在有内容时出现在最前。
- 信任尚未建立的设备，把当前等待的步骤直接展开：`pendingPairing` 显示配对码加入、恢复密钥加入和控制码，`genesisPending`、`recoveryReview` 显示恢复密钥流程。
- 已信任设备把添加设备（配对）、恢复密钥、远程控制授权、保险库同步和修改密码收进一个“高级设置”折叠；折叠内各区块再以子折叠列出，默认收起。共享卡片的权限设置使用单独的“权限与审批”折叠。
- 各区段组件只渲染行（`SettingsRow`），由页面决定用 `SettingsCard`（常显或等待中的步骤）还是 `SettingsDisclosure`（高级设置）承载；`accountSections(state)` 是判断区块归属的唯一来源。

### 7.5 文案与 i18n

- 命名空间 `settings.account.*`；导航 `settings.nav.account`；标题 `settings.account.title`；错误 `settings.account.errors.<驼峰的错误码>`；远程主机页新增 `settings.remoteHosts.transportRelay`。
- 9 种语言都要有全部 key。中文、英文先写，其余语言按仓库现有流程翻译。没有找到回退规则，所以用测试断言每个 key 在 9 种语言里都存在，不依赖回退。
- 设置搜索的 `keywordKeys` 覆盖账号、中继、远程共享、配对、恢复密钥、设备、API 密钥。
- `title`、`aria-*`、占位文字也走 i18n。原型里的中文文案是 zh-CN 的初稿。

### 7.6 交互与无障碍

- 开关用 `role="switch"` 与 `aria-checked`，状态文字用 `aria-describedby` 关联。
- 弹窗复用现有的对话框组件与 `.dialog` 样式（`apps/desktop/src/styles/ui-kit.css:248`）：打开时焦点进入，关闭后回到触发按钮；`Esc` 只关闭弹窗，不执行确认动作。
- 指纹、配对码、恢复密钥用等宽字体分组显示；状态徽标沿用 `ui-kit.css:200-224` 的 `.badge-*`。
- 不新增快捷键：本功能用不到，仓库里也没有找到快捷键注册表（仓库 `AGENTS.md` §8 要求快捷键进注册表）。

### 7.7 错误码与界面文案

| 代码 | 文案要点 | 位置 | 用户能做的 |
|---|---|---|---|
| `RELAY_AUTH_REQUIRED` | 登录时“邮箱或口令不正确”；其他时候“登录已失效” | P-02 | 重新登录 |
| `RELAY_RATE_LIMITED` | 尝试次数过多，显示剩余等待时间 | P-02 | 等待 |
| `RELAY_SETUP_CODE_REQUIRED` | 首次登录需要开通码 | P-02 | 填开通码 |
| `RELAY_ACCOUNT_DISABLED` | 账号已被管理员停用 | P-02 | 联系管理员 |
| `RELAY_BAD_REQUEST` | 请求无效，通常是两端版本不一致 | 触发操作的位置 | 更新应用后重试 |
| `RELAY_FORBIDDEN` | 本机没有这项操作的权限 | 触发操作的位置 | — |
| `RELAY_NOT_FOUND` | 要操作的对象不存在，可能已被删除 | 触发操作的位置 | 刷新后重试 |
| `RELAY_PRECONDITION_FAILED` | 不显示给用户：只有保险库的条件写会收到，host-core 按条件写失败处理（§6.4）；映射表给它一条通用的“操作没有完成” | — | 重试 |
| `RELAY_INTERNAL` | 中继内部错误 | 触发操作的位置 | 稍后重试 |
| `RELAY_NOT_CONFIGURED` | 这个安装包没有配置中继，账号与远程共享不可用 | P-01、P-02 | 换用配置了中继地址的安装包 |
| `RELAY_ORIGIN_MISMATCH` | 中继报告的地址与安装包内置的不一致 | P-02 | 联系部署中继的人 |
| `DEVICE_PENDING` | 本机还没有加入账号 | P-04 | 用配对码或恢复密钥加入 |
| `DEVICE_BLOCKED` | 本机已被移除或封禁 | P-02、P-19 | 在别的设备上处理 |
| `DEVICE_LIMIT` | 设备数达到上限 | P-04、P-05 | 移除不用的设备 |
| `LEDGER_INVALID`、`LEDGER_FORK`、`LEDGER_UNSIGNED_SELF` | 账号功能已停用 | P-19 | 查看技术详情、退出登录 |
| `LEDGER_STALE` | 中继可能在扣留更新 | P-19 | 重新拉取 |
| `LEDGER_CONFLICT`、`LEDGER_RATE_LIMITED`、`LEDGER_FULL` | 操作没有完成；`LEDGER_FULL` 说明现在只能移除设备 | 触发操作的弹窗 | 重试 |
| `RECOVERY_PENDING` | 恢复密钥的更换还在等待期 | P-10 | 等待，或移除发起的设备 |
| `RECOVERY_REVIEW_REQUIRED` | 先完成设备复核 | P-11 | 复核 |
| `RECOVERY_KEY_INVALID` | 恢复密钥不正确，或不再有效 | P-04、P-11 | 检查输入，或改用配对码加入 |
| `PAIRING_EXPIRED` | 配对码已过期或已用过 | P-04、P-05 | 重新生成 |
| `PAIRING_MAC_INVALID` | 配对码已作废，可能有人冒充新设备 | P-05 | 重新生成 |
| `PAIRING_FINGERPRINT_MISMATCH` | 已取消配对 | P-04、P-06 | 重新生成 |
| `PEER_OFFLINE`、`AGENT_UNAVAILABLE` | 对方离线 | P-15 | 等对方上线 |
| `PEER_NOT_SHARING`、`PEER_UNTRUSTED` | 对方未开启共享，或不在信任链上 | P-15 | — |
| `ROUTE_LIMIT`、`ROUTE_CREDIT_EXCEEDED`、`E2E_*` | 连接失败 | P-15 | 重试 |
| `VAULT_KEY_UNTRUSTED` | 保险库密钥来源不可信，已停止同步 | P-12 | 查看详情 |
| `VAULT_QUOTA_EXCEEDED` | 保险库容量已满 | P-12 | — |
| `VAULT_ROTATION_PENDING` | 正在更换保险库密钥 | P-12 | 等待 |
| `CONFIG_SYNC_AUTH_REQUIRED` | 同步暂停，等待重新登录 | P-12 | 自动恢复 |
| `CONFIG_SYNC_ROLLBACK_SUSPECTED` | 保险库可能被退回到旧版本 | P-12 | 以远端为准，或以本机为准重新上传 |
| `AGENT_BUSY`、`CLIENT_TOO_SLOW`、`HOST_DISCONNECTED`、`FORBIDDEN` | 沿用现有文案 | 会话 | — |

映射表放在 `account-client.ts`。测试断言 shared 里定义的每个账号错误码都有映射，所以附录 B 以后再加代码时会失败提醒。

### 7.8 测试设计

| 编号 | 层级 | 场景与断言 | 对应 |
|---|---|---|---|
| T-UI-01 | 契约 | 每个账号通道都在 `IPC_WHITELIST`；请求 schema 拒绝多余字段 | §7.2 |
| T-UI-02 | 单元 | `account-view-model`：共享的五种状态；未信任时禁用共享开关；`backend === "s3"` 时禁用同步开关；复核全部确认后才能完成 | §7.4 |
| T-UI-03 | 单元 | 错误码映射覆盖全部账号错误码；`RELAY_AUTH_REQUIRED` 在登录与其他场景文案不同 | §7.7 |
| T-UI-04 | 契约 | 9 种语言都有全部新 key；组件源码里没有写死的可见文案（写法同 `settings-remote-hosts.test.mjs`） | §7.5 |
| T-UI-05 | 契约 | `SETTINGS_NAV` 有 `account`，在 `sync` 之前，`group: "system"`；`SettingsPage.tsx` 有渲染分支 | §7.3 |
| T-UI-06 | 契约 | `AccountState` 不含配对码、恢复密钥和令牌类字段 | §7.2 |
| T-UI-07 | 用户路径 | 登录 → 输入配对码加入 → 开启共享 → 看到对方 Host；写法参照 `config-sync-user-path.test.mjs` | §7.4 |
| T-UI-08 | 回归 | 现有 `config-sync-*.test.mjs` 与远程主机页 direct、SSH 的测试不改即通过 | §7.3 |

### 7.9 实施任务

| 编号 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| UI-01 | `types/account.ts`、通道常量与白名单、TypeBox schema；`RemoteHostTransport` 加 `relay` | P2 | — | T-UI-01、06 |
| UI-02 | `api.ts` 账号调用、`account-client.ts`、`useAccountState.ts` | P2 | UI-01 | T-UI-03 |
| UI-03 | 设置页注册、`AccountSettingsPage` 骨架、i18n 命名空间 | P2 | UI-02 | T-UI-04、05 |
| UI-04 | P-02 至 P-06、P-08、P-11、P-21 | P2 | UI-03、DM-02 | T-UI-02、07 |
| UI-05 | P-09、P-10 | P2 | UI-04 | T-UI-02 |
| UI-06 | P-07、P-14、P-15、P-18 | P3 | UI-04、DM-06 | T-UI-02、08 |
| UI-07 | P-16、P-17，含本机的 `agentResumeQueue` | P4 | HP-08、HP-12、DM-09 | T-UI-02 |
| UI-08 | P-12、P-13 | P5 | HC-11 | T-UI-02、08 |
| UI-09 | P-19、P-20 | P2 至 P4 | UI-04 | T-UI-02 |
| UI-10 | 其余 7 种语言的翻译 | P5 | UI-03 | T-UI-04 |

### 7.10 差异与待确认

1. 新增通道 `completeGenesis`、`changePassword`、`clearPendingDevice`、`resolveVaultRollback`、`dismissAlert`，以及本机的 `agentResumeQueue`；概要设计 §11.2 没有列。（新增）
2. 新页放在“系统”组、“云同步”之前；概要设计说的“配置同步页”就是现有的“云同步”页。（细化）
3. 云同步、远程主机两页在关闭开发者模式后不可用（`SettingsPage.tsx:152`），新页是否也只在开发者模式下显示。（待确认）
4. 配对码只在 `pairingCreate` 的返回值里；渲染进程重载后不再显示，只能取消后重新生成。（新增）
5. 设备列表不提供“移除本机”，要在另一台已信任设备上移除；是否单独提供入口。（待确认）
6. 勾选“只允许本机审批”时，开启共享的确认文案去掉“批准执行命令和修改文件”。与概要设计 §9.1 的固定文案不同。（待确认）
7. P-16 在会话标题栏同时显示会话模式与远程上限，是原型的建议。（待确认）
8. 侧边栏有没有按 Host 分组的组件没有核实；没有时 v1 沿用每个会话的 `remoteHostLabel`，P-15 的分组作为建议。（待确认）
9. 桌面端测试没有 DOM 交互工具（没有 jsdom 或 React Testing Library）。v1 把逻辑放进 view-model 做单元测试，另加源码契约与用户路径测试；是否为对话框焦点、键盘交互引入 DOM 测试依赖。（待确认）
10. 离线中继 Host 的会话列表沿用现有远程主机断线时的行为，实施时核实。（待确认）
11. 没有找到 i18n 回退规则，所以要求 9 种语言都有全部 key。（细化）

## 8. 测试设计汇总与追溯

各章的“测试设计”列出单元、契约、集成层的用例。本章汇总三设备场景、各章用例编号和要重跑的现有测试。原则沿用仓库 `AGENTS.md` §12：只在真实的外部边界 mock；涉及时间、随机数、并发的用例用受控时钟和显式同步点；概要设计 §12 第 1、2、8 条先写在旧代码上失败的回归测试，再修。

### 8.1 测试位置与命令

| 位置 | 覆盖 | 章 |
|---|---|---|
| `packages/relay-client` | 协议核心、信任链、配对、恢复、长连接、Noise 与记录层、连接器、`AccountService` | §3 |
| `apps/relay-server` | 配置、仓储与迁移、HTTP、令牌与限流、长连接与路由、信箱、对象存储、审计 | §2 |
| `packages/shared` | 中继 schema、账号 IPC 类型、turn 事件 `reason` 与 `origin` 的契约测试 | §2、§3、§4、§7 |
| `packages/racp`、`packages/agent-host`、`packages/host-runtime`、`packages/agent-runtime` | 账号设备主体与上限、暂扣与 `queue/resume`、撤回、积压 | §4 |
| `crates/host-core` | 上限与工具准入；账号保险库、传输、轮换 | §4、§6 |
| `apps/desktop` | Main 装配与生命周期；设置页与交互 | §5、§7 |

两个新包都提供 `test` 脚本，纳入 `pnpm -r --if-present test`。按改动面选用仓库 `AGENTS.md` §12 的命令：`pnpm build:js`、`pnpm --filter @pi-harbor/desktop typecheck`、`pnpm lint`、`pnpm -r --if-present test`、`cargo fmt --check`、`cargo test -p host-core --locked`、`cargo clippy -p host-core --all-targets`。界面改动用组件与交互测试覆盖，不默认运行 `verify:ui:*`。

### 8.2 三设备场景

环境沿用概要设计 §17.3：一个中继，A、B、C 在同一账号，D 在另一个账号。

| 场景 | 内容 | 章 | 原型 | 阶段 |
|---|---|---|---|---|
| E2E-RELAY-001 | 未开共享的设备、别的账号都不可见 | §2、§3、§5 | P-07、P-15 | P3 |
| E2E-RELAY-002 | 列出会话并 attach，快照与 Host 本机一致 | §3、§4、§5 | P-15 | P3 |
| E2E-RELAY-003 | 三台同时观看同一会话，事件顺序一致 | §3、§4 | P-15 | P3 |
| E2E-RELAY-004 | 远程发起 turn：只用 Host 的工作区和 provider；Host 界面显示来源设备 | §4、§5、§7 | P-16 | P4 |
| E2E-RELAY-005 | 两台同时回答同一个审批：只执行一次，另一方收到 `alreadyResolved` | §4、§7 | P-16 | P4 |
| E2E-RELAY-006 | 断网后用同一个幂等键重试，不产生第二个 turn | §3、§4 | — | P4 |
| E2E-RELAY-007 | Host 重启：队列暂扣；attach、prioritize 不放行，只有 `queue/resume` 放行 | §4、§7 | P-17 | P4 |
| E2E-RELAY-008 | 关闭共享：排队的取消，运行中的继续；只断网、退出应用都不取消 | §3、§4、§5 | P-18 | P4 |
| E2E-RELAY-009 | 移除设备：路由断开，排队取消，运行中止，移除方看到回执 | §2、§3、§4 | P-09 | P4 |
| E2E-RELAY-010 | `auto` 会话里上限为 `ask` 的远程 turn 写文件要审批；远程不能用 `auto` 新建或配置会话 | §4 | P-16 | P4 |
| E2E-RELAY-011 | 本机立即发送与远程 turn 并发，两种先后都测：本机忙时立即发送返回 `AGENT_BUSY` 不入队，远程消息排队，不丢失、不多出 turn | §4、§5 | — | P4 |
| E2E-RELAY-012 | 恶意中继模拟器：篡改数据帧、配对时调包公钥、伪造信任链、扣留 `device.remove`；预期分别是拒绝/断开、指纹核对失败、停用账号功能、检测到扣留且不自动信任 | §2、§3 | P-19 | P2、P3 |
| E2E-RELAY-013 | API 密钥同步；移除有保险库权限的设备后轮换，它拿不到之后的版本 | §3、§6 | P-09、P-12 | P5 |
| E2E-RELAY-014 | 中继数据库和日志里找不到夹具中的 API 密钥、提示词、工具参数 | §2、§6 | — | P5 |
| E2E-RELAY-015 | 用恢复密钥加入：复核、移除不认识的设备、轮换；复核前不接受入站路由 | §3、§6 | P-11 | P2 |
| E2E-RELAY-016 | 管理员重置信任：仍在线的旧设备停用账号功能，不自动信任新链 | §2、§3 | P-21 | P2 |
| E2E-RELAY-017 | 中继丢掉 `bye`：下一次路由上重发；presence 显示已关闭共享时 Host 也取消 | §2、§3、§4 | P-18 | P4 |
| E2E-RELAY-018 | 被盗设备：追加限频；用恢复密钥移除它；它设的恢复密钥在等待期内作废 | §2、§3 | P-10、P-19 | P2 |
| E2E-RELAY-019 | 轮换在发布 `vault.set` 之前、之后各崩溃一次，重启后都能收尾 | §6 | P-12 | P5 |
| E2E-RELAY-020 | 中继回放旧的保险库 head：暂停同步并提示回滚，不覆盖本机 | §2、§6 | P-12 | P5 |
| E2E-RELAY-021（新增，待确认） | B 关闭共享时 A 离线；A 上线后 B 经撤回专用路由送达 `bye`，A 取消 B 的排队条目并回 `bye.ack`；这条路由上出现 RACP 帧时关闭 | §2、§3、§4 | P-18 | P4 |

新场景以 Draft 状态写进 `docs/spec/06-delivery/04-e2e-test-plan.md`，自动化之后再更新状态（概要设计 §17.3）。每次任务候选 E2E 都记录被测提交、基线和环境（仓库 `AGENTS.md` §16.1）。

### 8.3 各章用例编号

各章“测试设计”写明每条用例的层级、断言和依据，下表只做索引。

| 章 | 用例 | 条数 | 位置 |
|---|---|---|---|
| §2 中继服务端 | T-RS-01 至 T-RS-18 | 18 | §2.12 |
| §3 relay-client 与协议核心 | T-RC-01 至 T-RC-20 | 20 | §3.14 |
| §4 Host 侧协议与 Agent Host | T-HP-01 至 T-HP-18 | 18 | §4.15 |
| §5 Desktop Main 装配 | T-DM-01 至 T-DM-14 | 14 | §5.11 |
| §6 host-core 账号保险库 | T-HC-01 至 T-HC-17 | 17 | §6.13 |
| §7 渲染进程与界面 | T-UI-01 至 T-UI-08 | 8 | §7.8 |
| 合计 | | 95 | |

### 8.4 需要重跑的现有测试

概要设计 §17.4 列出的：

- `packages/racp`、`packages/agent-host`、`apps/pi-host` 的测试。
- `pnpm test:e2e:remote-mvp`、`pnpm test:e2e:remote-mvp-ui`、`pnpm test:e2e:config-sync`。
- `cargo test -p host-core --locked`。

本文另外要求：本机立即发送改走 Agent Host（§5）之后，重跑 Desktop 现有的发送、排队、停止相关测试，确认本机行为不变。

## 9. 实施任务与阶段计划

### 9.1 阶段与依赖

各阶段的内容和验收以概要设计 §16 为准。

```mermaid
flowchart LR
  P0[P0 Host 前置修复] --> P3[P3 只读共享]
  P1[P1 协议与中继] --> P3
  P2[P2 设备信任] --> P3
  P3 --> P4[P4 远程控制]
  P1 --> P5[P5 API 密钥同步]
  P2 --> P5
  P4 --> P7[P7 安卓 App]
```

- P0、P1、P2 可以并行；P3 要等这三者完成；P4 在 P3 之后；P5 依赖 P1 的保险库对象接口（RS-09）和 P2，可以与 P3、P4 并行；P7 在 P4 之后（多端文档 §10）。P6 的各项单独排期、单独验收。
- 与概要设计 §16 的差异：设备描述里的 `wrapPub` 上链后不能改（§6.7），恢复描述要用 `recoveryWrapPub`（§3.9），所以 host-core 的 `createWrapKey`、`recoveryWrapPub`、`secrets.*` 的保留前缀，以及 Main 的 `VaultCryptoPort` 里这两个方法随 P2 交付（HC-05、HC-06、DM-03 的 P2 部分与 HC-12）。HPKE 密封与解开、vault key、轮换和传输留在 P5。P2 时链上还没有 `vault.set`，复核跳过解包和标记待轮换（§3.9）；E2E-RELAY-015 的复核与移除在 P2 验收，轮换在 P5 验收。
- 概要设计 §12 第 1、2、8 条不依赖账号方案，可以先单独发布：远程 turn 的上限在工具准入处生效、吊销后断开已建立的连接、本机立即发送改走 Agent Host。
- P0 还要写新 ADR：修订 ADR 0205 的 D373 第 5 条、D375 第 7 条和 D385，扩展 D375 第 1 条，照办 D374 第 6 条；写明基线冻结决定 12 的适用范围并升基线版本（概要设计 §3、§20）。

### 9.2 按阶段的任务

各阶段的任务如下。跨阶段的任务在每个阶段都列出，所以各行条数相加是 83，去重后共 73 个任务。P6 没有拆任务，单独排期。依赖和验收见各章的“实施任务”。多端文档的 `MC-xx` 任务不计入下表，按多端文档 §10 标注的阶段排入，其中 P7 是安卓 App。

| 阶段 | 任务 | 条数 |
|---|---|---|
| P0 | HP-01、HP-02、HP-03、HP-04、HP-05、HP-06、HP-07、HP-08、HP-09、HP-10、HP-11、HP-12、HP-14、DM-04、DM-07、DM-08 | 16 |
| P1 | RS-01、RS-02、RS-03、RS-04、RS-05、RS-06、RS-07、RS-08、RS-09、RS-10、RS-11、RS-12、RC-01、RC-02、RC-03、RC-04 | 16 |
| P2 | RC-05、RC-06、RC-07、RC-08、RC-09、RC-10、RC-11、DM-01、DM-02、DM-03、DM-09、HC-05、HC-06、HC-12、UI-01、UI-02、UI-03、UI-04、UI-05、UI-09 | 20 |
| P3 | RC-12、RC-13、DM-05、DM-06、DM-09、UI-06、UI-09 | 7 |
| P4 | RS-08、RC-14、HP-12、HP-13、DM-08、DM-09、DM-10、UI-07、UI-09 | 9 |
| P5 | RC-15、DM-03、HC-01、HC-02、HC-03、HC-04、HC-05、HC-06、HC-07、HC-08、HC-09、HC-10、HC-11、UI-08、UI-10 | 15 |

### 9.3 交付方式

- 每个阶段作为单独的请求交付时，按仓库 `AGENTS.md` §5 的顺序：实现、针对性检查、审查差异、提交、对齐最新 `origin/main`、任务候选 E2E、PR。
- 热点文件只加注册或挂载的一两行（§0.2）。
- 每个阶段结束时同步 E2E 计划（§8.2）和受影响的规范（§10.3）。

## 10. 与概要设计的差异与待确认

### 10.1 需要确认的决定

下面的决定需要维护者确认，包括概要设计留下的待定项，以及本文改动了用户可见行为、安全边界或概要设计写法的地方。其余条目见 §10.2。

1. 概要设计 §1.4 第 4 条：远程 turn 的默认权限上限为 `ask`。本文按此设计，做成可配置项。
2. 概要设计 §1.4 第 5 条：远程设备可以审批，包括自己发起的 turn 里的工具调用；本机可以勾选“只允许本机审批”。
3. 撤回专用路由（新增）：`route.open` 增加可选的 `purpose: "withdrawal"`。中继对这种路由不检查发起方的共享开关，其余检查照旧，另加条数、流量和空闲上限（§2.8）；Host 在这种路由上只接受 `bye`，回 `bye.ack` 后关闭。理由：概要设计 §9.8 的“之后连上这台 Host 时先重发 `bye`”，在使用方一直关着共享时没有机会发生，界面会一直显示“撤回尚未送达”。见 §2、§3、§4 与 E2E-RELAY-021。
4. 退出登录或本机被移除时，`configSync.account.clear` 按三种范围清除（§6.8）。任何范围都不删已经写进本机 provider 配置和密钥存储的内容，与 S3 的 `disconnect` 一致。待确认：本机被移除时是否也删除这些密钥（§6.15 第 2 条）。
5. 中继地址在打包时固定（第 18 条），所以没有“登录状态下修改中继地址”的情况。新增 `account.changePassword` IPC：概要设计 §7.2 有修改口令，§11.2 的调用列表里没有。
6. 设置页位置：新页面“账号与远程共享”放在设置的“系统”分组、“云同步”之前。概要设计里的“配置同步页”就是现有的“云同步”页。
7. 新增界面 P-21（管理员重置信任后的旧设备，概要设计 §8.8），概要设计 §11.5 的界面清单里没有。用户在 P-21 退出登录时，本机丢弃为旧链固定的创世哈希、信任链副本和本机签名记录，下次登录按新链重新判定，通常要重新配对（§3.13）。
8. 设备列表不提供“移除本机”，要移除本机就在另一台已信任设备上操作。是否另设入口，待确认。
9. 勾选“只允许本机审批”时，开启共享的确认文案去掉“批准执行命令和修改文件”一句，因为这时远程设备不带 approver 角色。
10. P-16 在会话标题栏同时显示会话的权限模式和远程上限。这是原型的建议，是否采用待确认（§7.10 第 7 条）。
11. 离线的中继 Host 的会话列表：沿用现有远程主机断线时的行为，实施时核实（§7.10 第 10 条）。
12. 新页面是否和“云同步”“远程主机”两页一样，只在开发者模式下可用（`SettingsPage.tsx:152`，§7.10 第 3 条）。
13. 现有的 `secrets.getForRuntime` 对任意 ref 返回明文，能调用 host-core 的进程都能读出 vault key（§6.1）。本文用保留前缀堵上（§6.8），随 P2 交付，因为包装私钥从 P2 起写进 SecretStore（§9.1）。这是现有的暴露面，建议先于账号功能单独修复，提前到 P0（§6.15 第 5 条）。
14. 是否为对话框焦点和键盘交互引入 jsdom 与 React Testing Library。v1 不引入：逻辑放进 view-model 做单元测试，另加源码契约测试（§7.8，§7.10 第 9 条）。
15. 开放注册不在一个请求里同时完成注册和创世，改为注册时把账号绑定到这台设备，只有它能追加 `genesis`（§2.14 第 3 条）。防抢先创世的效果与概要设计 §7.1 相同，流程不同。
16. 信任链分叉：概要设计 §13 要求停用账号功能，§8.3 写的是丢弃路由。本文按 §13，`LEDGER_FORK` 停用账号功能；信任链落后（`LEDGER_STALE`）时只丢弃那条路由（§3.7）。
17. 本机立即发送改走 Agent Host 后沿用 `admission: "reject_if_busy"`：会话忙时仍返回 `AGENT_BUSY`、不入队，本机交互不变（§4.9，§4.17 第 3 条）。概要设计只写了“改走 Agent Host”。
18. 中继地址在打包时固定，Desktop 和安卓 App 都不能在运行时修改（2026-12-01 与用户确认）。去掉 `setRelayUrl` 方法与通道，`AccountState.relay` 改为 `{ configured, origin, displayName, reachable }`（多端文档 §1）。概要设计 §7、§11.5 写的是由用户填写中继地址。
19. 新增安卓 App（React Native + TypeScript）：只操控远端 Host 的会话，通知经前台服务保持的长连接送达，新增阶段 P7（多端文档 §3、§6、§10）。概要设计没有移动端。
20. 协议核心改为经 `CryptoProvider` 端口调用密码学原语：Node 实现放进 `./node`，安卓 App 用 `@noble/*`；严格验签的前置检查另加素数阶子群检查，保证两种实现结果一致（多端文档 §3.3）。这一条改了 §3.2 原来的“只用 Node 内置 crypto”。
21. 远程 turn 的来源标注改为持久化，重载后仍显示（多端文档 §2.2）。这一条改了 §4.12 与 P-16 原来的“v1 不持久化”。
22. 阶段调整：`createWrapKey`、`recoveryWrapPub`、`secrets.*` 的保留前缀和 `VaultCryptoPort` 的这两个方法从 P5 提前到 P2（§9.1）。概要设计 §16 写的是 P5 只依赖 P2。

### 10.2 各章差异

各章“差异与待确认”逐条列出与概要设计的差异，下表是索引。需要维护者拍板的条目已经收进 §10.1；其余待确认的条目是实现细节，实施对应任务时核实。

| 章 | 条数 | 位置 | 写明“待确认”的条目 |
|---|---|---|---|
| §2 中继服务端 | 12 | §2.14 | — |
| §3 relay-client 与协议核心 | 11 | §3.16 | 11 |
| §4 Host 侧协议与 Agent Host | 8 | §4.17 | 3、7 |
| §5 Desktop Main 装配 | 7 | §5.13 | 6 |
| §6 host-core 账号保险库 | 10 | §6.15 | 2、5 |
| §7 渲染进程与界面 | 11 | §7.10 | 3、5、6、7、8、9、10 |

### 10.3 确认后要同步的文档

- 概要设计，确认后逐条改：
  - §9.4、§9.8 与附录 A：撤回专用路由，`route.open` 与 `route.incoming` 的 `purpose` 字段（§10.1 第 3 条）。
  - 附录 B：`RELAY_BAD_REQUEST`、`RELAY_FORBIDDEN`、`RELAY_NOT_FOUND`、`RELAY_PRECONDITION_FAILED`、`RELAY_INTERNAL` 已补入；保险库的 `VAULT_QUOTA_EXCEEDED`、`VAULT_KEY_UNTRUSTED`、`VAULT_ROTATION_PENDING` 原本就在表里（§2.14 第 5 条）。
  - §6.3 与 §7.1：`POST /v1/auth/register`、`DELETE /v1/devices/{deviceId}`，以及开放注册的流程（§2.14 第 3、4 条，§10.1 第 15 条）。
  - §8.1 与附录 D：`deviceId` 和指纹的 Crockford base32 编码，恢复密钥的派生（§3.9）。
  - §2.2 第 9 条：`CONFIG_SYNC_AUTH` 前缀已经存在，缺的是令牌更新后自动恢复（§6.15 第 3 条）。
  - §8.3 与 §13：信任链分叉统一按 §13 处理（§10.1 第 16 条）。
  - §11.2：`changePassword` 等新通道和新的私有 RPC（§7.10 第 1 条、§6.15 第 1 条）。
  - §11.5：页面位置与 P-21（§10.1 第 6、7 条）。
  - §6.6 与环境变量清单：自托管管理界面及其 `RELAY_ADMIN_USERNAME`、`RELAY_ADMIN_SECRET`、`RELAY_ADMIN_PATH` 已补入（§2.14 第 13 条）。
  - 多端（[多端文档](2026-12-01-account-relay-android-app-detailed-design.zh-CN.md) §11）：中继地址打包时固定；新增安卓 App 与阶段 P7；设备描述的 `hostId`、`wrapPub` 可以为 `null`；长连接加应用层心跳；附录 B 新增 `RELAY_NOT_CONFIGURED`、`RELAY_ORIGIN_MISMATCH`。
  - §10.1、§10.2 里其他被确认的条目。
- 概要设计 §20 列出的规范、ADR、隐私政策和中文镜像。
- 本文的英文原文，与概要设计的英文原文一起补。
