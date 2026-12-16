# 账号中继：安卓 App 与多端一致性 详细设计

> **Control authorization update ([ADR 0354](../../adr/0354-account-relay-control-consent.md)).**
> This supersedes the Android scan or code-entry steps (A-02/A-03) and any
> assumption that account trust grants mutual control. After same-account sign-in,
> pending Android automatically displays six digits. A Desktop controller can
> also display a code. Enter it and confirm locally on the target Desktop only.
> Consent is one-way and Host-specific. Existing account-trust pairing remains
> separate. The self-hosted relay matches the code; it is not an end-to-end key.
> The remote session channel described below remains a design target.

| 项 | 内容 |
|---|---|
| 状态 | 草案，待评审 |
| 日期 | 2026-12-01 |
| 上游 | [概要设计](2026-12-01-account-relay-remote-sharing-design.zh-CN.md)；[账号中继详细设计](2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md)（下称“主文档”） |
| 原型 | `docs/design/account-relay-android-app.html`；`docs/design/account-relay-remote-sharing.html` |
| 范围 | 打包时固定的中继地址（Desktop 与安卓）；电脑连远程 Host 与本机一致；安卓 App（React Native） |

## 0. 范围与约定

### 0.1 需求来源与已确认的决定

本文落实 2026-12-01 新增的四条需求：

1. 先做安卓 App。App 能对话，但只操控远端 Host 的会话；能切换对话；能看运行过程、思考、工具调用，体验与直接用电脑一样。
2. 需要回复的消息和完成的任务，在 App 上通知用户。
3. 电脑连远程 Host 时与本机运行没有区别，对话实时同步。
4. 中继地址在打包时固定，写进构建配置，用户不能修改。

| 问题 | 决定 |
|---|---|
| “中继地址固定”的范围 | 安卓 App 和 Desktop 都固定 |
| App 技术栈 | React Native + TypeScript，复用协议核心、信任链校验和 `RacpClient` |
| 通知通道 | 前台服务保持中继长连接，不接 FCM，不接厂商推送 |

v1 不做：iOS；手机作 Host；手机保存保险库或 API 密钥；在手机上开通账号、用恢复密钥加入、管理设备、改口令；附件上传；终端；工作区文件浏览和编辑（改动只读查看）。这些是对“和电脑一样”的边界，需在 §11 逐项确认。

概要设计没有移动端内容，所以本文的 App 部分都是新增，汇总在 §11。

### 0.2 约定

- “本文 §x”指本文，“主文档 §x”指账号中继详细设计，“概要设计 §x”指概要设计。
- 任务编号 `MC-xx`，用例编号 `T-MC-xx`；App 界面编号 `A-xx`，Desktop 界面沿用 `P-xx`。
- `apps/mobile` 是新的工作区包，遵守根 `AGENTS.md`：可见文案走 i18n，TS 模块约 500 行以内，不改热点文件，测试按 §9 的层级选。

### 0.3 接口归属

| 接口 | 定义 | 使用 |
|---|---|---|
| 构建期中继配置 `config/relay.json`、`scripts/relay-config.mjs` | 本文 §1 | Desktop 构建、App 构建 |
| `CryptoProvider`、`WebSocketFactory` 端口 | 本文 §3.3 | relay-client 核心；Node 实现（Desktop、relay-server）；App 实现 |
| `@pi-harbor/racp/client` 入口、平台无关的 `RacpError` | 本文 §3.3 | Desktop、App |
| 设备描述的 `hostId`、`wrapPub` 必有但可为 `null`，`platform` 沿用概要设计已有字段 | 本文 §4.1（主文档 §3.3 引用） | relay-client、relay-server |
| `events/subscribe` 的 `kinds` 与能力位 `eventKindFilter`；沿用 initialize 结果已有的 `policy.remoteMaxPermissionMode` | 主文档 §4（本文 §6.3 提出需求） | Host、App |
| App 界面、前台服务、通知 | 本文 §5 至 §7 | — |

主文档已同步的内容：去掉 `setRelayUrl`，改了 `AccountState.relay` 的形状，协议核心改走 `CryptoProvider`，设备描述允许 `hostId`、`wrapPub` 为 `null`，阶段计划加了 P7，并补上应用层心跳。剩余需要在主文档实施任务中核对的点见 §11。

### 0.4 界面编号

| 编号 | 界面 |
|---|---|
| A-01 | 登录（中继地址只读） |
| A-02 | 加入账号：扫码或输入配对码 |
| A-03 | 核对指纹，等待电脑确认 |
| A-04 | 首页：需要处理的事项、设备、最近会话 |
| A-05 | 某台 Host 的会话列表 |
| A-06 | 新建会话 |
| A-07 | 对话：流式回答、思考、工具调用、排队 |
| A-08 | 工具调用详情 |
| A-09 | 审批 |
| A-10 | 回答 Agent 的提问 |
| A-11 | 系统通知与锁屏 |
| A-12 | 通知与后台连接设置 |
| A-13 | 账号与设置 |
| A-14 | 连接状态：断线、Host 离线、本机被移除 |

Desktop 原型的改动：P-01、P-02 的服务器地址改为只读并注明“打包时固定”；P-05 加配对二维码；P-06 加“手机加入”状态，不显示“允许同步 API 密钥”；P-08 加手机设备行；P-16 加“来自 Pixel 8”和实时同步标注。

## 1. 打包时固定中继地址

### 1.1 规则

- Desktop 和 App 只从构建期配置读中继地址。没有设置项、没有 IPC、没有深链接参数、没有 Intent 参数，运行时也不读环境变量。
- 一个安装包对应一个中继。换中继要重新打包。
- 配置为空时，本机功能照常；账号与远程共享的入口显示“这个安装包没有配置中继”，账号调用返回 `RELAY_NOT_CONFIGURED`。

### 1.2 配置文件

```jsonc
// config/relay.json（入库）
{
  "relayOrigin": null,          // 例："https://relay.example.com"
  "displayName": null           // 可选，界面显示的别名，例："家里的中继"
}
```

- 构建时可以用环境变量 `PI_RELAY_ORIGIN`、`PI_RELAY_DISPLAY_NAME` 覆盖文件里的值，给 CI 和自建者用。覆盖只在构建时生效。
- 仓库里的默认值保持 `null`。官方发布包要不要内置地址，待确认（§11）。

`scripts/relay-config.mjs` 是唯一的解析与校验入口，Desktop 和 App 的构建都调用它：

- `relayOrigin` 必须能被 `new URL()` 解析，且 `url.origin === relayOrigin`：没有路径、查询、片段、用户信息和结尾的 `/`，主机名小写。
- 协议必须是 `https:`。只有开发构建允许 `http://localhost:<port>`、`http://127.0.0.1:<port>`；模拟器用 `adb reverse` 让手机访问宿主机的 localhost，两端共用同一个 origin，不把 `10.0.2.2` 作为签名地址。开发构建由构建脚本的显式参数判定，运行时不能切换。
- 不合格时构建失败，错误信息写明哪一条不满足。
- `displayName` 最长 32 个字符，不能有控制字符。

### 1.3 注入

- Desktop：electron-vite（`apps/desktop/package.json:18`）构建 Main 时，把校验后的结果作为编译期常量注入。`apps/desktop/electron/main/account/relay-config.ts` 在启动时再校验一次；不合格按“未配置”处理，并记日志。渲染进程只从 `AccountState.relay` 读到它，没有任何能改它的通道。
- App：构建前脚本生成 `apps/mobile/src/generated/relay-config.ts`（不入库），由 Metro 打进包里。release 变体的 Network Security Config 禁止明文流量；debug 变体只放行 §1.2 允许的开发地址。
- 地址不是秘密。固定它是为了防止用户被引导连到别的中继；改过的安装包签名不同，也拿不到别人的账号口令。

### 1.4 运行时

- `AccountService` 在构造时从 `AccountServiceOptions.relayOrigin` 拿到地址，没有 `setRelayUrl`。主文档原有的 `setRelayUrl` 方法和 `account.setRelayUrl` 通道一并删除；它们还没有发布，没有兼容负担。
- `AccountState.relay` 改为 `{ configured: boolean; origin: string | null; displayName: string | null; reachable: boolean | null }`。
- 未配置时，账号调用直接返回 `RELAY_NOT_CONFIGURED`，不发网络请求。
- `accountKey` 的算法不变（主文档 §5.3）。换中继重新打包后，旧账号的目录还在磁盘上，新包看不到它；v1 不自动清理，待确认（§11）。

### 1.5 与中继部署的一致性

中继的 `RELAY_PUBLIC_URL`（主文档 §2.2）必须与客户端的 `relayOrigin` 完全相同，因为登录证明和长连接认证都签了 `relayOrigin`（主文档 §2.5、§2.8）。客户端启动时读 `GET /v1/info`（主文档 §2.4）返回的 `origin`；不相等时返回 `RELAY_ORIGIN_MISMATCH`，界面显示“中继地址配置不一致，请联系打包者”，不当成口令错误。

## 2. 远程会话与本机一致

### 2.1 “一致”的含义

同一个会话，在 Host 本机、在另一台 Desktop（经中继、direct 或 SSH）、在手机上看，内容、顺序和可做的操作相同；任何一端的变化都实时出现在其他端。这里的 Host 可以是另一台 Desktop，也可以是服务器上的 headless pi-host：经中继连 pi-host 依赖主文档 P6（§5.10），不属于 P7 的 App 验收范围，direct 和 SSH 沿用现有路径。

### 2.2 现状与缺口

- Desktop 已有远程后端：`apps/desktop/electron/main/remote/remote-history.ts` 分页读历史（每页默认 100 条，有游标，`:21-27`），`remote-subscriptions.ts` 订阅会话事件。经中继的 Host 复用这套后端，只换传输（主文档 §5.7）。
- RACP 的事件种类够用（`packages/shared/src/racp.ts` 的 `RACP_EVENT_KINDS`）：`turn.*`、`item.started`、`item.delta`、`item.completed`、`tool.progress`、`approval.requested`、`approval.resolved`、`input.requested`、`input.resolved`、`resync.required`。会话快照带 `pendingApprovals`、`pendingInputs`（`:485-486`），重新附加时能补齐未处理的审批和提问。

要补的地方：

1. 来源标注：主文档 P-16 原定 v1 不持久化，重载后历史里看不到来源。这与“和本机没区别”不符，改为 Host 随 turn 持久化 `origin`，`session/history` 返回它（MC-06，主文档 HP-12）。Desktop Host 的会话在 host-core 的 SQLite 里，要迁移、升 schema 版本并补测试；pi-host 的存储另行核对。
2. 映射完整性：逐项核对远程映射是否覆盖本机渲染的每一种条目，包括思考增量、嵌套工具调用（`parentToolCallId`）、`tool.progress`、失败与中断。缺的补上，并用 T-MC-05 固定。
3. 别的设备发起的 turn：Host 把用户消息的 `item.started` 和后续事件发给所有附加在这个会话上的连接，包括 Host 本机窗口（T-MC-06）。
4. 断线续接：按游标续接，不重复、不丢；游标过期时收到 `resync.required`，重拉历史，按条目 id 去重（T-MC-07）。

### 2.3 能力对照

| 能力 | Desktop 本机 | Desktop 连远程 Host | App |
|---|---|---|---|
| 流式回答 | 有 | 相同 | 相同 |
| 思考 | 可展开 | 相同 | 默认折叠，可展开；配置在左滑半屏菜单 |
| 思考强度 | 有 | 相同（只改空闲会话的思考等级） | 相同（`relayModels`；左滑半屏菜单中统一选择） |
| 模型选择 | 有 | 相同（读 Host 模型目录并切换空闲会话模型） | 相同（`relayModels`；左滑半屏菜单中统一选择） |
| 权限模式 | 有 | 相同（不超过远程上限） | 相同（`relayPermissionMode`；左滑半屏菜单，上限内选择，运行中也可切换） |
| Team 模式 | 有 | 相同（Host 提供 Team 配置时） | 相同（`relayTeam`，随 `relayManage`；左滑菜单读取成员/门禁并切换开关，名单只读） |
| 上下文用量 | 有 | 相同（目录带 `contextWindow`，按最新消息 `usage` 计算） | 相同（输入框旁圆形进度条，点开底部弹层） |
| 工具调用卡片：参数、进度、结果 | 有 | 相同 | 嵌套在可折叠的工具调用分组内，展开看参数、输出、图片与 diff |
| 子 Agent 的嵌套调用 | 有 | 相同 | 按 `parentToolCallId` 缩进并在转录中标记 `agentName`；左滑菜单的 Agent 调用图展示根 Agent → 子 Agent → 嵌套子 Agent 的委派树、状态、模型/思考等级与工具活动 |
| 工具审批 | 允许一次、允许本次对话、拒绝 | 允许一次、拒绝（远端卡片只展示这两项） | 与桌面端本机一致：允许一次、允许本次对话、拒绝（取 Host 的 `allowedDecisions`，ADR remote-approval-parity） |
| 计划、目标审批 | 有 | 相同 | 相同 |
| 回答 Agent 的提问 | 有 | 相同 | 相同 |
| 发送、停止、插话、排队 | 有 | 相同 | 相同 |
| 排队置顶 | 有 | 远程后端目前没有调用，MC-06 补齐 | 同左 |
| 新建会话 | 有 | 模式不能超过远程上限 | 同左 |
| 附件 | 有 | Host 当前未声明该能力，v1 不提供 | v1 不提供 |
| 终端 | 有 | 沿用远程主机现有规则 | 不提供 |
| 本机 `/mcp:` 展开 | 有 | 远程文本不展开（概要设计 §12 第 11 条） | 同左 |
| 文件改动 | 可看可操作 | 只读 diff | 只读 diff |
| 来源设备标注 | — | 显示，重载后仍在 | 显示 |
| Host 离线 | — | 会话只读，标“离线” | 同左 |

### 2.4 实时同步与多端并发

- 每个打开的会话一条 `scope: "session"` 订阅，带游标；收到 `CLIENT_TOO_SLOW` 时按游标重连（主文档 §4.10）。
- 顺序以 Host 为准，客户端不重排。乐观显示的用户消息带客户端生成的 RACP `messageId`（Host 内部对应 `userMessageId`），收到 Host 的 `item.started` 后合并成一条。
- 多端同时打开同一会话时，审批或提问在一端处理后，Host 发 `approval.resolved` 或 `input.resolved`，其他端收起卡片并显示“已在其他设备上处理”。晚到的回复按现有 Agent Host 规则返回原结果并带 `alreadyResolved: true`，不是重复执行；记录已不存在时才报 `NOT_FOUND`。处理设备的名称需要 Host 另发字段，v1 不显示（§11）。

## 3. App 架构

### 3.1 技术栈与工程

- React Native 新架构（Hermes）+ TypeScript；v1 只出安卓包。React Native 的版本在 MC-08 锁定。
- 工程在 `apps/mobile`，是 pnpm 工作区成员。Metro 按 monorepo 配置，只解析 `@pi-harbor/shared`、`@pi-harbor/racp/client`、`@pi-harbor/relay-client`、`@pi-harbor/i18n`，其余工作区包不进 App。
- Android：JDK 17；`minSdkVersion` 26（`startForegroundService` 从 API 26 起可用）；`targetSdkVersion` 跟实施时的最新稳定版，不低于 34。
- 原生代码只在几个小的 Kotlin 模块里：`RelayForegroundService`、`NotificationsModule`、`KeystoreModule`、`BatteryOptimizationModule`。其余都在 TypeScript。
- 第三方依赖：`@noble/curves`、`@noble/hashes`、`@noble/ciphers`、`react-native-get-random-values`、导航与相机扫码库。每个依赖在 MC-08 写明用途并锁版本。

```text
apps/mobile/
  android/                    Gradle 工程与 Kotlin 模块
  src/
    app/                      导航、主题、i18n 初始化
    screens/                  A-01 至 A-14
    features/
      account/                登录、加入、退出
      hosts/                  HostConnections：每台 Host 一个 RacpClient
      conversation/           事件 reducer、渲染模型、发送
      notifications/          通知判断、去重、通道
    platform/                 CryptoProvider、WebSocketFactory、SecretStore、存储
    generated/relay-config.ts 构建时生成，不入库
```

### 3.2 结构

```mermaid
flowchart TB
  UI["界面 A-01 至 A-14"] --> VM["渲染模型与状态"]
  VM --> HC["HostConnections<br/>每台 Host 一个 RacpClient"]
  VM --> NC["NotificationCenter"]
  FGS["Kotlin 前台服务"] -.保持进程.-> HC
  HC --> AS["relay-client<br/>AccountService、consumer-connector"]
  NC --> HC
  AS --> CORE["协议核心"]
  CORE --> CP["CryptoProvider（noble）"]
  AS --> WS["WebSocketFactory"]
  AS --> SS["SecretStore（Keystore）"]
  WS --> R["中继"]
```

- 每台在线 Host 一个 `RacpClient`，传输由 consumer-connector 提供，与 Desktop 经中继连 Host 是同一条路径。
- 前台服务只负责让进程活着和显示常驻通知，本身不会自动创建 JS 运行时。服务启动名为 `relayConnection` 的 Headless JS 任务（`timeout: 0`、`allowedInForeground: true`），由它持有连接、订阅和通知判断；有前台 Activity 时复用同一个 React 实例，没有 Activity 时也能运行（[Headless JS](https://reactnative.dev/docs/headless-js-android)）。
- `HostConnections` 是进程内单例，只有它持有中继长连接，避免前台页面和后台任务各建一条、互相挤掉（主文档 §2.8）。服务被系统杀掉或开机重启时重新启动这个任务；网络断开、退避和看门狗都在 JS 里执行。

### 3.3 复用与平台端口

- `@pi-harbor/shared`：类型和 schema 直接用，不依赖 Node。
- `@pi-harbor/racp`：`RacpClient` 已经通过 `ClientTransportFactory` 注入传输（`packages/racp/src/client.ts:35`、`:77`）。但 `client.ts:1` 和 `jsonrpc.ts:1` 都从 `@pi-harbor/agent-host` 导入 `RacpError`，而 `agent-host` 的入口会带出服务端代码。改法：新增 `exports["./client"]`，只导出客户端、类型和错误；`RacpError` 移到 `@pi-harbor/shared`，`client.ts`、`jsonrpc.ts` 改为从 shared 导入，`agent-host` 再导出同一个类，现有 `instanceof` 不变（T-MC-11）。
- `@pi-harbor/relay-client`：主文档 §3.2 原定只用 Node 内置 `crypto`。改为核心经 `CryptoProvider` 调用，不直接导入 `node:crypto`、`ws`，不用 `Buffer`：

```ts
export interface CryptoProvider {
  randomBytes(n: number): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  ed25519GenerateSeed(): Uint8Array;
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  x25519PublicKey(privateKey: Uint8Array): Uint8Array;
  x25519(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array;
  aes256GcmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  aes256GcmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}
export interface WebSocketLike {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
}
export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;
```

- 接口是同步的，因为 Node 内置实现和 noble 都是同步的，Noise 状态机不用改成异步。核心工厂为 `createProtocolCore(crypto: CryptoProvider)`，Node、App 各自注入实现；`AccountService` 构造时同时接收 `relayOrigin` 与工厂产物。
- Node 实现放在 `@pi-harbor/relay-client/node`，给 Desktop 和 relay-server 用；App 的实现放在 `apps/mobile/src/platform`，relay-client 不依赖 React Native。
- 两种实现跑同一组向量：RFC 8032、RFC 7748、RFC 5869、AES-GCM、Noise IK、JCS，以及非规范签名、小阶点和混合阶点（T-MC-09）。核心前置检查除长度、规范编码和小阶点外，还做素数阶子群检查，固定两种实现的验签结果，不能只依赖库默认行为。
- noble 在 Hermes 上比 Node 内置实现慢。MC-09 在真机上量启动时折叠信任链和路由握手的耗时；以 1000 条信任链折叠不超过 2 秒、单次握手不超过 300 ms 为初始目标，超过再换基于 JSI 的实现，接口不变。

### 3.4 本机存储

- 设备签名私钥、Noise 私钥和 refresh token 用 Android Keystore 里的 AES-256-GCM 密钥加密后存放，设备支持时用 StrongBox。access token 只在内存里。
- Keystore 不可用时拒绝登录，不像 Desktop 那样退到较弱的保护（主文档 §5.3），因为手机更容易丢。
- `android:allowBackup="false"`，数据提取规则排除全部文件，身份不进云备份，也不随换机迁移。
- 对话正文只在内存里。落盘的只有设置、通知去重记录和订阅游标，不含正文。

## 4. 设备身份与加入

### 4.1 手机的设备描述

手机不是 Host，没有 `hostId`；没有 host-core，生成不了包装密钥，也就没有 `wrapPub`。主文档 §3.3 的设备描述把这两个字段定为必有但可为 `null`，不新增可选字段；`platform` 沿用概要设计已有的必填字符串，取 `"android"` 时只用于界面显示，不参与授权。

- 折叠规则：`vaultAccess` 为真而 `wrapPub` 为 `null` 时记 `LEDGER_INVALID`；轮换只给有 `wrapPub` 的设备包装。`device.update` 也不能把 `wrapPub` 为 `null` 的设备改成有保险库权限。
- 没有 `hostId`、`wrapPub` 的设备只能签与自己有关的条目，不能签 `device.add` 等其他设备的管理条目；这限制被攻破的手机继续拉设备入账号。
- 这些字段在信任链格式冻结前定稿（MC-05 排在 P1 至 P2），格式未冻结，不升版本。

### 4.2 登录

A-01 只读显示中继地址（或 `displayName`）。邮箱和口令登录，登录证明用设备私钥签名（主文档 §3.6）。账号还没有信任链时，提示“请先在电脑上开通账号”，因为创世要创建保险库、为恢复密钥生成包装公钥，都要 host-core。

### 4.3 扫码加入

```mermaid
sequenceDiagram
  participant D as 电脑（已信任）
  participant R as 中继
  participant M as 手机
  D->>R: 创建配对信箱
  D->>D: 显示配对码与二维码
  M->>M: 扫码，核对 origin
  M->>R: 加入（mac1）
  R-->>D: 有设备加入
  Note over D,M: 两端显示指纹，用户核对
  D->>R: 追加 device.add（vaultAccess = false），接受（mac2）
  R-->>M: 接受
  M->>M: 校验 mac2，折叠信任链，进入 trusted
```

- 二维码内容是 `pi-relay:pair?v=1&o=<URL 编码的 origin>&c=<配对码>`，与手输配对码等价，过期和单次使用的规则不变（主文档 §3.8）。
- 手机先比较 `o` 和内置的 `relayOrigin`，不同就拒绝，提示“二维码属于另一个中继”。App 不注册系统深链接，只在自己的扫码器里识别这种格式，别的应用不能借它触发配对。
- 电脑在 P-06 发现对方的 `wrapPub` 为 `null` 时，不显示“允许同步 API 密钥”，改为“手机不保存 API 密钥，只能操控远程会话”。relay-client 对这种设备拒绝 `grantVault: true`（T-MC-12）。

### 4.4 手机上能做的账号操作

v1 的账号操作只有登录、加入、查看本机指纹、退出登录。开通账号、恢复密钥、保险库同步要 host-core，只在电脑上做；移除设备和改口令放在电脑上，因为手机更容易丢。是否放开后两项，待确认（§11）。

手机另有“允许操控远程会话”开关（A-13）：加入成功后默认打开，首次打开弹一次确认，说明可以向已共享的电脑发消息、审批和查看过程。打开时按主文档 §3.10 上报 `presence.set { sharing: true }`，中继对 `purpose: "racp"` 的发起方检查才能通过；关闭时先向各 Host 发 `bye`，再上报 `sharing: false`。这个开关不是 Host 共享开关，手机不会接受入站会话。

### 4.5 退出、被移除、丢失

- 退出登录：按主文档 §5.9 的顺序，去掉 Host 一侧的步骤；向有排队条目的 Host 发 `bye`，没送达就记为未送达的撤回。
- 本机被移除：删除这个账号的设备身份和状态，下次登录按新设备加入（A-14）。
- 手机丢失：在电脑上移除它（P-09）。中继吊销它的令牌，各 Host 按主体关闭它的连接（主文档 §4.6）。

## 5. 会话与对话

### 5.1 Host 与会话列表

- Host 列表来自 `AccountService` 的 `hosts`：已信任、有 `hostId`、不是本机。在线且开了共享的可以连；离线的显示名字和“离线”。
- 每台可连的 Host 一个 `RacpClient`，进入首页或需要后台通知时才建立。
- A-04 默认是会话页：先列各 Host 上未处理的审批和提问，再按更新时间列最近的会话（只显示最近一批，不平铺所有对话），最后列电脑（Host）。数据来自各 Host 的 `session/list`；Host 已经去掉 `native-pi:`、`remote:` 会话（主文档 §5.6）。左上角的 `ListTree` 按钮切换到任务视图；任务视图左上角的会话按钮切回会话页。
- 会话行采用与桌面端一致的比例：7px 状态点、14px 标题、10px 状态标签、11px 次要信息，触摸高度保持 48dp；已归档会话不显示。
- A-05 与任务视图共用项目树：按“项目 → 项目工作区 → 会话”嵌套，项目和其下工作区均可折叠，项目级会话直接挂在项目下，没有项目的会话归入末尾的“临时对话”分组；每个项目/工作区默认只显示最近 10 条会话，其余通过“加载更多”展开。
- 协商 `relayManage` 后，`project/list` 与 `projectWorkspace/list` 提供空项目和空工作区节点；每个项目标题提供“新建会话”“新建工作区”动作，active 工作区标题提供“在该工作区新建会话”，每条会话提供归档按钮。旧 Host 或非 controller 仍按标签分组浏览，但不显示管理动作。

### 5.2 切换与新建

- 切换会话：`session/attach`，`session/history` 分页（每页 100 条，与 Desktop 相同），再 `events/subscribe`（`scope: "session"`，带游标）。
- 离开会话后订阅保留 30 秒，便于马上切回。内存里只留最近 3 个会话的条目，不落盘。
- 新建会话（A-06）：协商 `relayManage` 后，从项目或工作区入口进入时已预选 `projectId`/`workspaceId`，否则用 `project/list` 选活跃项目；再选模式。权限模式不超过 Host 上限，上限直接读 `connection/initialize` 已有的 `policy.remoteMaxPermissionMode`（§6.3），不新增字段；创建只发送 `{ projectId, workspaceId?, mode, permissionMode }`，Host 校验项目/工作区归属与 active 状态并把权限夹到上限，显式越权返回 `FORBIDDEN`（主文档 §4.5）。
- 新建工作区（A-15）：从项目标题进入，先用 `projectWorkspace/probe` 检查本地 git 条件，再读取 `projectWorkspace/branches` 选择 remote 和源分支（可选勾选“创建新分支”并填写分支名；分支列表可刷新）。提交 `projectWorkspace/create` 只发送项目 id、工作区名、remote、源分支及可选新分支；Host 解析路径、校验并运行 git，手机只展示安全的工作区字段或按 `WORKSPACE_*`/`WORKTREE_*` 错误码显示本地化文案。
- 归档：每条会话行的归档按钮先弹确认框，确认后调用 `session/archive` 并刷新该 Host；成功后会话从 `session/list`、项目树与会话页隐藏，Desktop 侧也会因 Host 归档标记和 `session.archived` 刷新而隐藏。归档运行中/排队中会话返回 `CONFLICT`，失败时提示重试且保留原会话。

### 5.3 发送与控制

- `turn/start` 带 `idempotencyKey`，断线重试时得到原来的接纳结果（主文档 §4.14）；带客户端生成的 RACP `messageId`，用于乐观显示，Host 内部再映射为 `userMessageId`。
- 会话忙时排队，显示“排队中”，可以置顶或取消；运行中的 turn 可以停止或插话。`turn/stop`、`turn/interrupt`、`turn/cancel` 复用 Desktop 远程后端现有调用；`turn/prioritize` 目前只有本机路径，加入 MC-06 的远程补齐范围。
- 附件 v1 不提供：Host 当前声明的附件能力为 false，远程后端也没有 `attachment/*` 调用。以后开放时再补 Host 能力和上传流程。
- 模型选择：协商 `relayModels` 后读取 `model/list`（只含 provider 名、模型 id/别名、思考等级与有效 `contextWindow`，不含密钥、端点或请求头），用 `session/configureModel` 只改空闲会话的模型与思考等级；手机端把模型、思考强度与权限模式统一放到从屏幕左滑或标题栏按钮打开的半屏菜单中管理。模型与思考强度在菜单内的二级面板中级联选择：先选 provider（渠道），下方只列该渠道的模型，再选思考强度；点面板外、返回或右滑先把面板收回菜单。半屏菜单按系统安全区留白，关闭按钮位于状态栏/挖孔下方且可点击。未协商时只读显示当前模型或不显示。
- 权限执行选择：协商 `relayPermissionMode` 后，菜单始终列出三种权限模式（每次都问/接受改动/自动），超过 Host 上限的模式置灰并在菜单注明上限，上限内用 `session/configurePermission` 修改权限模式；运行中也允许切换，但当前 turn 在接纳时固定的上限保持不变，新模式只影响后续接纳或下一轮。Host 再次校验上限并在越权时返回 `FORBIDDEN`。未协商时只读显示当前权限模式（同样列出三种，均不可选）。
- Team 模式与子 Agent：左滑半屏菜单增加“智能体”分区。协商 `relayTeam`（必须随 `relayManage` 一起协商；未协商时隐藏 Team 行）后，`session/team` 读取 Host 权威名单，二级 Team 面板展示只读的成员（角色、模型/思考等级、工具数量、启用状态）与评审/QA 质量门禁，并提供开关用 `session/configureTeam` 只切换 `enabled`。手机不编辑成员、模型、工具或门禁，不改权限模式或模型；过期 revision 返回冲突时重新读取，失败时提示重试。Host 首次开启未配置过的会话时写入已启用的用户/内置定义，关闭保留名单。
- Agent 调用图：保留本系统“子 Agent 内联嵌套在会话中”的特色，不引入独立子 Agent 会话。调用图完全由现有 RACP 转录条目推导：`Task`/`subagent` 调用作为节点（`resume` 合并同一节点），按 `parentToolCallId` 挂接嵌套子 Agent 与嵌套工具行，按 `agentName` 归属子 Agent 消息，并用 `TaskWait`/`TaskList`/`TaskStop` 结果收敛状态；历史窗口缺少 Task 行时仍为嵌套工具/消息建立命名占位节点。左滑菜单的二级 Agent 调用图面板展示主 Agent 根节点、委派数量与状态汇总、每个子 Agent 的名称/任务描述/模型与思考等级/状态/子 Agent 数量，并支持逐节点展开任务说明与工具活动。子 Agent 消息在转录中带 agentName 标签；Team 模式允许更深层嵌套工具按层级缩进。
- 上下文用量：用 `model/list` 的 `contextWindow` 与最新助手消息的 `usage` 计算占用；输入框旁只显示无文字的圆形进度条，点开底部弹层查看已用/剩余、窗口大小及输入、输出、缓存读取、缓存写入、推理等明细；尚无用量时显示空状态。

### 5.4 渲染

| 条目 | App 的显示 |
|---|---|
| 正文 | Markdown：ATX/setext 标题、粗体/斜体/粗斜体/删除线、行内代码、围栏与缩进代码块（横向滚动）、引用（可嵌套块）、水平分隔线、有序/无序/任务列表（可嵌套）、GFM 表格（列对齐，横向滚动）、行内/引用链接、尖括号与裸 URL/邮箱自动链接、有界 `data:image` 图片；HTML 不解析，不安全链接保留为文本，链接点开前确认并用系统浏览器打开；用户消息右对齐软气泡，助手回答不套气泡 |
| 思考 | 默认折叠（内容隐藏），只在过程行显示“思考”；作为一轮过程的一部分，过程结束后整组默认收起；点开才显示推理全文 |
| 工具调用 | 收在过程内单独的“工具调用”折叠分组中，不在对话页平铺；展开分组后单行卡片显示动作图标、本地化动词、参数摘要、状态/改动行数，点开显示参数、输出、图片和 diff（代码井） |
| 嵌套调用 | 按 `parentToolCallId` 缩进，整组默认折叠；子 Agent 正文带 `agentName` 标签，Team 更深层按深度缩进 |
| Agent 调用图 | 左滑半屏菜单的二级面板：主 Agent 根节点 + 状态汇总 + 可展开的子 Agent 树（角色、任务、模型/思考等级、状态、工具活动） |
| Team 模式 | 左滑半屏菜单的二级面板：开关 + 只读成员与质量门禁；不提供成员/模型/工具编辑 |
| `tool.progress` | 卡片里的进度行 |
| 改文件的工具 | 行内显示路径与 `+N −M`，展开看只读 diff |
| 图片 | 工具结果中的内联图片（有界 data URL）显示缩略图，点开全屏查看；用户附件图片有数据时同样显示，否则显示文件/图片引用卡片 |
| 文件 | 用户消息附件显示名称与路径卡片；工具调用摘要显示文件路径；不支持的工作区文件读取仍不提供 |
| 失败、中断 | 失败卡片，文案按错误码映射（主文档 §7.7） |
| 模型 | 左滑半屏菜单的二级面板级联选择：先选 provider，下方只列该 provider 的模型（仅模型名）；点面板外或返回收回菜单 |
| 思考强度 | 模型选择面板中选择该模型启用的思考等级 |
| 权限模式 | 左滑半屏菜单始终列出三种模式，超过 Host 上限的置灰并注明上限；运行中也可切换 |
| 上下文用量 | 输入框旁无文字的圆形进度条，点开底部弹层查看 token 明细；颜色随剩余容量预警 |

- 卡片里的输出超过 4 KiB 截断并标记；工具详情直接在当前行展开，不再要求单独的 A-08 页面。
- 会话快照中的持久化工具消息（`role: "tool"`）按 `toolName`/`toolArgs`/`toolResult` 还原成工具卡片，结果只显示提取出的正文；字符串形式的 `{content:[...]}` 工具结果同样拆出 text 块，不把原始结果 JSON 当系统消息显示。
- 一轮过程（连续思考与工具调用）合并成一个可折叠摘要行，默认收起（运行中也一样），点开后先看到思考行和单独的“工具调用”折叠分组；工具调用不直接平铺到页面；停止按钮位于发送按钮同一位置，运行且输入框为空时显示。
- `item.delta` 合并后渲染，最多每 50 ms 一次；用户不在底部时不自动滚动，显示“有新内容”。
- reducer 写在 App 里。它和 Desktop 的远程映射用同一组录制的事件流做契约测试（T-MC-05）；是否抽成共用包，待确认（§11）。

### 5.5 审批与提问
- 审批选项与桌面端一致。工具审批按 Host 的 `allowedDecisions` 显示“允许一次”“允许本次对话”“拒绝”；计划和目标审批显示“拒绝”以及 Host 允许的每个权限模式各一个批准按钮（“批准（每次询问）”“批准（自动接受编辑）”“批准（全自动）”，对应 `allowedPermissionModes`）。按钮是 Host 提供项与 App 支持项的交集。批准计划/目标时手机显式提交所按按钮对应的权限模式，Host 仍校验上限。
- 卡片显示工具名、完整参数和工作目录，不截断参数。
- 本机没有 approver 角色时（Host 显式勾选“只允许本机审批”，或连接未协商审批能力），卡片只读：“需要在 MacBook-Work 上审批”。Host 默认允许经授权的同账号设备审批。
- 点击审批或提交回答即完成确认：不发起系统设备凭据/生物识别确认，也不检查锁屏或设备环境；只要手机已登录、受信任且当前连接具备 `approver` 与对应能力即可提交，发送前仍校验请求所属会话、请求未过期以及当前连接仍有效。没有安全锁屏的手机同样可以审批和回答。
- 别的设备处理后收到 `approval.resolved`，卡片收起，显示“已在其他设备上处理”。处理设备名需要 Host 增加 `resolvedBy` 字段，v1 不显示。
- `input.requested` 显示问题，有选项就给选项，没有就给文本框；提交走 `input/respond`，收到 `input.resolved` 后收起。

## 6. 通知与后台连接

### 6.1 什么时候通知

| 事件 | 条件 | 通知 | 何时撤销 |
|---|---|---|---|
| `approval.requested` | 本机是审批者 | 需要回复：“请求运行 Bash：pnpm test” | `approval.resolved` |
| `approval.requested` | 本机不是审批者，turn 由本机发起 | 需要回复：“需要在 MacBook-Work 上审批” | `approval.resolved` |
| `input.requested` | 总是 | 需要回复：Agent 的问题 | `input.resolved` |
| `turn.completed`、`turn.failed`、`turn.interrupted`、`turn.canceled` | turn 由本机发起，或会话被关注 | 任务完成：“已完成”“失败”或“已中断/已取消” | 用户打开这个会话 |

- “由本机发起”看 turn 的 `origin` 是不是本机的 `deviceId`（主文档 §4.12）。“关注”是对话页标题栏的铃铛，存在本机。
- 审批通知默认覆盖账号下全部会话；A-12 可以改成“只通知我在手机上发起的”。
- App 在前台、正看着这个会话时不发系统通知；在看别的页面时显示应用内横幅。

### 6.2 前台服务

- 服务类型 `remoteMessaging`，声明 `FOREGROUND_SERVICE` 和 `FOREGROUND_SERVICE_REMOTE_MESSAGING`。Android 14 起前台服务必须声明类型和对应权限（[类型说明](https://developer.android.com/develop/background-work/services/fgs/service-types)）。不用 `dataSync`：Android 15 起它每 24 小时最多运行 6 小时（[超时说明](https://developer.android.com/develop/background-work/services/fgs/timeout)），保持不了常驻连接。
- 启动条件：已登录、本机已信任、A-12 的“后台保持连接”打开、已授予通知权限（Android 13 起要运行时申请 `POST_NOTIFICATIONS`）。任一条件不满足就停止服务。
- 常驻通知在低重要性通道里，显示“已连接 2 台设备”或“正在重连”，带“暂停后台连接”。
- 服务返回 `START_STICKY`，被系统杀掉后重建并重连。开机后由 `RECEIVE_BOOT_COMPLETED` 在开关打开时重启服务。Android 15 起开机广播不能启动部分类型的前台服务，`remoteMessaging` 是否受限在 MC-13 里实测确认。
- Doze 和厂商省电会断网。A-12 引导用户把 App 加入电池优化白名单，并说明常见厂商的自启动设置。`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` 受应用商店政策限制，分发方式待确认（§11）。
- 长连接的心跳与重连：客户端每 30 秒发应用层 `link.ping`，中继回 `link.pong`；90 秒没有应用层数据就断开，退避 1 秒起翻倍、最长 60 秒、抖动 ±20%；网络切换时立即重连。React Native 不向 JS 暴露 WebSocket 协议层 ping，所以不能照搬 Desktop 的 pong 判断（主文档 §2.8、§3.10）。

```mermaid
stateDiagram-v2
  [*] --> off
  off --> starting: 条件全部满足
  starting --> connected: 长连接 ready，订阅建立
  connected --> reconnecting: 断开或网络切换
  reconnecting --> connected: 重连成功，按游标续接
  connected --> off: 暂停、退出登录、权限被收回
  reconnecting --> off: 暂停、退出登录、权限被收回
```

### 6.3 后台订阅

- 每台可连的 Host 一条 `scope: "host"` 订阅，只要这些种类：`approval.requested`、`approval.resolved`、`input.requested`、`input.resolved`、`turn.started`、`turn.completed`、`turn.failed`、`turn.interrupted`、`turn.canceled`、`session.changed`。不要 `item.delta` 这类大流量事件。
- 为此 `events/subscribe` 加可选的 `kinds`，Host 用能力位 `eventKindFilter` 声明支持。不支持的 Host 不做后台通知，A-12 在这台设备旁注明“这台设备的版本不支持后台通知”。
- 远程上限直接读 `connection/initialize` 已有的 `policy.remoteMaxPermissionMode`，供 A-06 置灰；不新增 `permissionCeiling` 字段。`kinds` 与能力位属于主文档 §4（MC-07）。
- App 进入后台 30 秒后关掉 `scope: "session"` 的订阅，只留 host 级。路由数受中继的每设备上限约束（主文档 §2.8）。

### 6.4 去重与补发

- 通知 id 为 `<种类>:<hostId>:<approvalId | inputId | turnId>`。同一个 id 只更新，不重复弹出。
- 已通知的 id 在本机最多留 500 条、7 天，重启后不重复提醒。
- 重连后按游标续接。游标失效时，用会话快照里的 `pendingApprovals`、`pendingInputs` 重建“需要回复”；错过的完成事件不补发。完成通知的范围和补发策略见 §11。
- 通知文案由手机用解密后的事件在本机生成。中继看不到内容。

### 6.5 通道、锁屏与交互

| 通道 | 重要性 | 用途 |
|---|---|---|
| 需要回复 | 高，有声音和横幅 | 审批、提问 |
| 任务完成 | 默认 | turn 完成或失败 |
| 后台连接 | 低，常驻 | 前台服务 |

- 锁屏默认只显示数量和通用文案，例如“有 2 条需要回复”，正文不写命令、问题或会话内容；不依赖系统“隐藏敏感内容”开关。A-12 的“锁屏显示内容”默认关闭，打开后才显示正文。
- 点通知进对应会话，并定位到那张卡片。v1 不在通知上放“允许”按钮，审批必须看过完整参数；是否加“拒绝”快捷操作，待确认（§11）。
- 用户可以在系统设置里单独关掉每个通道。

## 7. 界面

### 7.1 清单

| 编号 | 内容 | 数据 | 操作 |
|---|---|---|---|
| A-01 | 品牌、只读的中继地址、邮箱、口令 | `relay`、登录错误 | 登录 |
| A-02 | 扫码与输入配对码两个标签 | 相机权限、二维码解析结果 | 加入、取消 |
| A-03 | 本机指纹，等待电脑确认 | `pairing.incoming` | 取消 |
| A-04 | 默认会话页：需要处理的事项、最近会话（紧凑行/小标签）、电脑；左上角切换到任务视图 | 各 Host 的待处理项和会话、`relayManage` 能力 | 进入会话、回复、进入电脑、切换任务视图、归档 |
| A-05 | 一台 Host 或任务视图的全 Host 项目树，按“项目 → 工作区 → 会话”分组可折叠，默认只显示最近 10 条并可加载更多 | `session/list`、`project/list`、`projectWorkspace/list`、`relayManage` | 进入会话、项目新建会话/新建工作区、工作区新建会话、归档 |
| A-06 | 项目（可预选）、模式、权限上限提示 | `project/list`、`session/create`、initialize 的 `policy.remoteMaxPermissionMode` | 开始 |
| A-15 | 新建项目工作区：名称、remote、源分支选择/刷新、可选创建新分支 | `projectWorkspace/probe`、`projectWorkspace/branches`、`projectWorkspace/create` | 创建、切换分支、刷新 |
| A-07 | 对话流、可折叠执行过程、嵌套折叠的工具调用、子 Agent 归属标签、图片/文件、左滑半屏配置菜单（模型二级面板级联选 provider→模型→思考强度，点外/返回收回菜单；权限模式三种常显，超上限置灰；“智能体”分区：Agent 调用图与 Team 模式面板）、输入框旁无文字上下文圆环、排队、输入框（发送/停止同位） | 会话事件、`model/list`、`session/configureModel`、`session/configurePermission`、`session/team`、`session/configureTeam` | 发送、停止、插话、置顶、关注、左滑打开配置菜单、切换模型/思考等级/权限模式、查看 Agent 调用图、切换 Team 模式、查看上下文用量 |
| A-08 | 参数、输出、改动（工具行内展开；大输出给“查看全部”） | 工具条目 | 复制、查看全部 |
| A-09 | 工具、计划、目标三种审批卡片；工具：允许一次/允许本次对话/拒绝，计划/目标：各允许权限模式的批准/拒绝 | `pendingApprovals` | 允许一次、允许本次对话、按权限模式批准、拒绝 |
| A-10 | 问题、选项或文本框 | `pendingInputs` | 提交 |
| A-11 | 锁屏与通知栏的样子 | 通知 | 查看、暂停后台连接 |
| A-12 | 后台连接开关、权限检查清单、提醒开关、各设备是否支持 | 服务状态、权限 | 开关、去系统设置 |
| A-13 | 账号、中继地址（只读，注明打包时固定）、本机指纹、设备列表（只读）、“允许操控远程会话”开关、外观 | `AccountState`、本机共享设置 | 退出登录、开关 |
| A-14 | 断线重连、Host 离线、本机被移除 | 连接状态 | 重试、重新登录 |

### 7.2 导航、文案与无障碍

- 底部三个页签：会话、通知、设置。对话、会话列表、任务视图、新建会话和新建工作区是栈页面；工具详情是底部弹层。
- 文案走 `@pi-harbor/i18n`，错误码文案与 Desktop 共用（主文档 §7.7）；新 key 覆盖 9 种语言。
- 可点元素都有无障碍标签；点击区域不小于 48 dp；字号放大到 200% 时主要操作不被截断；深色模式跟随系统，可在 A-13 改。界面语言默认跟随系统，也可在 A-13 固定为任一已发布语言，选择随手机的加密设置文档保存。
- 视觉沿用 Desktop 的品牌色与语义色（`apps/desktop/src/styles/tokens.css`），按手机重新定字号和间距。

## 8. 安全与隐私

| 风险 | 措施 |
|---|---|
| 手机丢失 | 身份与 refresh token 在 Keystore 保护下；应用锁默认开启；审批由已登录且当前受信任的设备直接提交（不要求系统凭据）；在电脑上移除后令牌失效。被攻破的手机仍可能在自己被移除前签管理条目，折叠规则限制无 `wrapPub` 设备只能签与自己有关的条目（§4.1） |
| 截屏、最近任务缩略图泄露配对码 | A-02、A-03 设 `FLAG_SECURE` |
| 备份带走身份 | 关闭备份与换机迁移（§3.4） |
| 锁屏泄露内容 | 默认只显示数量和通用文案，不依赖系统开关（§6.5） |
| 恶意二维码或深链接 | 不注册系统深链接；扫码后核对 origin（§4.3） |
| 对话里的恶意链接 | 打开前确认，用系统浏览器 |
| 明文流量 | release 禁止；debug 只放行开发地址 |
| 保险库 | 手机没有 `wrapPub`，链上不可能有保险库权限（§4.1） |

手机是账号设备主体，权限与其他账号设备相同：远程上限默认 `ask`，没有“本会话一直允许”（主文档 §4.3）。

## 9. 测试设计

| 编号 | 层级 | 断言 | 依据 |
|---|---|---|---|
| T-MC-01 | 单元 | 配置校验：接受规范的 https origin；拒绝路径、查询、片段、用户信息、结尾 `/`、大写主机名；release 拒绝 http；环境变量覆盖文件 | §1.2 |
| T-MC-02 | 契约 | Desktop 构建注入的值与脚本输出相同；没有任何渲染进程通道能改中继地址 | §1.3 |
| T-MC-03 | 单元 | 未配置时账号调用返回 `RELAY_NOT_CONFIGURED`，不发请求；`/v1/info` 的 `origin` 不同时返回 `RELAY_ORIGIN_MISMATCH` | §1.4、§1.5 |
| T-MC-04 | 单元 | App 生成的配置与脚本输出相同 | §1.3 |
| T-MC-05 | 契约 | 同一段录制的 RACP 事件流，Desktop 远程映射与 App reducer 得到相同的条目序列：正文、思考、工具、嵌套、进度、失败 | §2.2、§5.4 |
| T-MC-06 | 集成 | 中继 + Host + 两个使用方：一端发起的 turn 实时出现在另一端和 Host 本机窗口；一端审批后另一端的卡片收起 | §2.4 |
| T-MC-07 | 集成 | 断线续接不重复、不丢；游标过期时重拉历史并按条目 id 去重 | §2.2 |
| T-MC-08 | 集成 | turn 的 `origin` 持久化；重载后 `session/history` 带回，界面显示来源 | §2.2 |
| T-MC-09 | 契约 | Node 与 noble 两种 `CryptoProvider` 跑同一组向量，结果相同；非规范签名与小阶点两边都拒绝 | §3.3 |
| T-MC-10 | 契约 | App 的打包依赖图里没有 `node:*`、`ws`、`electron`、`@pi-harbor/agent-host` 的服务端模块 | §3.1、§3.3 |
| T-MC-11 | 单元 | `RacpError` 移到 shared 后，`agent-host` 导出的是同一个类，`instanceof` 两边都成立 | §3.3 |
| T-MC-12 | 单元 | `vaultAccess` 为真而 `wrapPub` 为 `null` 记 `LEDGER_INVALID`；对这种设备 `grantVault: true` 被拒；`device.update` 也不能授予；轮换跳过它们 | §4.1、§4.3 |
| T-MC-13 | 单元 | 二维码解析：版本不对、缺字段、origin 与内置值不同都拒绝 | §4.3 |
| T-MC-14 | 单元 | 通知判断表：种类、是否审批者、是否本机发起、是否关注、前台是否正在看、去重、resolved 撤销 | §6.1 |
| T-MC-15 | 集成（假 Host） | host 级订阅按 `kinds` 过滤；不支持 `eventKindFilter` 的 Host 不做后台通知并在 A-12 注明 | §6.3 |
| T-MC-16 | 单元 | 重连后用快照重建“需要回复”；500 条、7 天的去重边界；错过的完成事件不补发 | §6.4 |
| T-MC-17 | 单元 | Keystore 不可用时拒绝登录；清单关闭备份，数据提取规则排除全部文件 | §3.4 |
| T-MC-18 | 设备（模拟器与真机） | 前台服务类型为 `remoteMessaging`；划掉 App、系统杀进程、开机后都能重建 Headless JS 并收到通知；后台断网重连；拒绝通知权限时 A-12 提示 | §3.2、§6.2 |
| T-MC-19 | E2E | 手机扫码加入，电脑核对指纹；手机打开共享后在远程会话里看到流式回答、思考和工具调用；处理审批；锁屏时收到通用文案通知，点开定位到卡片 | §4.3、§5、§6 |
| T-MC-20 | 集成 | 手机“允许操控远程会话”开关：打开后 `route.open` 可发起；关闭后发送 `bye`、上报 `sharing: false`，再发起被 `PEER_NOT_SHARING` 拒绝；不会接受入站会话 | §4.4 |
| T-MC-21 | 交互 | 审批按钮与桌面端一致：工具显示允许一次/允许本次对话/拒绝，计划和目标显示各允许权限模式的批准与拒绝；批准计划/目标带所按按钮的显式权限模式；Host 显式只允许本机审批时只读；点击即提交，不要求设备凭据或锁屏检查；处理后卡片收起 | §5.5 |
| T-MC-22 | 集成/交互 | 默认进入会话页并可左上角切换任务视图；项目树按项目→工作区→会话嵌套且默认只显示 10 条；项目可新建会话/工作区，工作区可新建会话；归档写 Host 后多端隐藏；未协商 `relayManage` 时隐藏管理动作 | §5.1、§5.2 |
| T-MC-23 | 集成/交互 | 左滑菜单读取 Team 名单并只切换 Team 模式（协商 `relayTeam`，revision 冲突重读，未协商隐藏）；Agent 调用图展示根 Agent、嵌套/恢复/缺失历史的子 Agent 与工具活动；子 Agent 消息带 agentName，Team 深层嵌套工具按深度缩进；不编辑名单或权限 | §5.3、§5.4、§7.1 |

T-MC-19 以 Draft 状态写进 `docs/spec/06-delivery/04-e2e-test-plan.md`。

## 10. 实施任务

| 任务 | 内容 | 阶段 | 依赖 | 验收 |
|---|---|---|---|---|
| MC-01 | `config/relay.json`、`scripts/relay-config.mjs`、校验 | P1 | — | T-MC-01 |
| MC-02 | Desktop 注入、`relay-config.ts`；去掉 `setRelayUrl`；`AccountState.relay`；`RELAY_NOT_CONFIGURED`、`RELAY_ORIGIN_MISMATCH` | P2 | MC-01、RC-11、DM-02 | T-MC-02、03 |
| MC-03 | relay-client 核心改走 `CryptoProvider`、`WebSocketFactory`，去掉 `Buffer`；Node 实现进 `./node` | P1 | RC-02 | T-MC-09 |
| MC-04 | `@pi-harbor/racp/client` 入口；`RacpError` 移到 shared | P1 | — | T-MC-10、11 |
| MC-05 | 设备描述的 `hostId`、`wrapPub` 可为 `null` 与折叠规则；`grantVault` 检查 | P1 至 P2 | RC-03、RC-08 | T-MC-12 |
| MC-06 | 远程映射逐项核对；`origin` 持久化与历史返回；多端同步、续接去重、远程置顶 | P4 | HP-12、UI-07 | T-MC-05、06、07、08 |
| MC-07 | `events/subscribe` 的 `kinds` 与能力位；读取现有 `policy.remoteMaxPermissionMode` | P4 | HP-05、HP-08 | T-MC-15 |
| MC-08 | App 骨架：Metro、导航、主题、i18n、生成配置、依赖锁版本 | P7，可提前 | MC-01、MC-04 | T-MC-04、10 |
| MC-09 | App 平台端口：noble `CryptoProvider`、`WebSocketFactory`、Keystore 存储；真机测耗时 | P7 | MC-03、MC-08 | T-MC-09、17 |
| MC-10 | 账号流程：登录、扫码与配对码加入、指纹、共享开关、退出、被移除 | P7 | MC-05、MC-09 | T-MC-13、20 |
| MC-11 | Host 与会话：列表、切换、新建、发送、排队 | P7 | MC-07、MC-10、RC-13（consumer-connector，经中继的路由） | T-MC-19 |
| MC-12 | 对话渲染、工具卡片、diff、审批与提问 | P7 | MC-11 | T-MC-05、21 |
| MC-13 | 前台服务与 Headless JS、通知、去重、A-12 | P7 | MC-07、MC-11 | T-MC-14、15、16、18 |
| MC-14 | Desktop：配对二维码、手机加入状态、设备列表的手机行、只读地址 | P2 | MC-02、MC-05、UI-04 | T-MC-12、T-UI-02 |
| MC-15 | E2E 与发布说明（怎样配置中继地址并打包） | P7 | MC-12、MC-13、MC-14 | T-MC-19 |

P7 依赖 P2、P3、P4；App 连接服务器上的 pi-host 还依赖 P6，不纳入 P7 验收。MC-01、MC-03、MC-04 排在 P1，MC-02、MC-05、MC-14 排在 P2，因为端口和设备描述的格式要早定；MC-06、MC-07 排在 P4。MC-08 可以用假中继提前开工。

## 11. 差异与待确认

1. 新增安卓 App，概要设计没有移动端内容。（新增）
2. 中继地址打包时固定、不能修改，Desktop 与 App 相同；概要设计 §7 和主文档原本允许在设置里填。（修改，已确认）
3. 协议核心改走 `CryptoProvider` 与 `WebSocketFactory`，不再只用 Node 内置 `crypto`；Node 一侧的行为不变。（修改）
4. 设备描述的 `hostId`、`wrapPub` 为必有但可 `null`；`platform` 沿用概要设计已有字段；折叠规则限制无 `wrapPub` 设备只能签与自己有关的条目。（修改）
5. 来源标注改为持久化，主文档 P-16 原定 v1 不持久化；涉及 host-core SQLite 迁移和 RACP 历史返回。（修改）
6. 新增客户端错误码 `RELAY_NOT_CONFIGURED`、`RELAY_ORIGIN_MISMATCH`；新增 RACP `events/subscribe.kinds` 与能力位 `eventKindFilter`；沿用已有的 `policy.remoteMaxPermissionMode`，不新增 `permissionCeiling`。确认后同步概要设计附录 A、B。（新增）
7. 官方发布包要不要内置中继地址；未配置时入口显示说明，已按此写，是否还要隐藏入口待确认。（待确认）
8. 换中继重新打包后，旧账号目录怎样清理。（待确认）
9. 通知范围：v1 只对本机发起或关注的 turn 通知完成/失败/中断/取消，审批默认覆盖全部会话；断线期间错过的完成事件不补发。（待确认）
10. v1 不提供附件上传、终端、文件编辑和“本会话一直允许”；这些是对“和电脑一样”的边界。（待确认）
11. 改口令、移除设备要不要放到手机上；当前只允许在电脑上操作。（待确认）
12. 对话 reducer 要不要抽成 Desktop 和 App 共用的包。（待确认）
13. 手机共享开关的默认值：加入后默认打开并首次确认；是否改成默认关闭。（待确认）
14. 审批通知上的快捷操作：v1 只有“查看”，不直接批准；是否加“拒绝”。（待确认）
15. Android 15 起能否从开机广播启动 `remoteMessaging` 前台服务；Headless JS 在后台的计时器和noble耗时需真机核实。（实施时核实）
16. 分发方式：自建渠道发 APK，还是上架应用商店。上架要复核电池优化白名单和前台服务类型的政策。（待确认）
17. v1 不做证书固定，只靠系统 CA 和 TLS。（待确认）
18. 处理审批的设备名需要新增 `resolvedBy` 字段，v1 只显示“已在其他设备上处理”；是否补字段。（待确认）
19. Desktop P-05 的配对二维码默认遮住、点击才显示，并在屏幕共享时打开内容保护；是否纳入 v1。（待确认）
20. 通知点击使用显式 Intent 与 `FLAG_IMMUTABLE`，Activity 忽略外部跳转参数；换机后 Keystore 密钥丢失时按新设备处理。（新增）
