# `@pi-harbor/mobile` — Pi Harbor on Android

Android is a controller only. It never runs an agent, becomes a Host or stores
the vault or API keys. See [ADR 0354](../../docs/adr/0354-account-relay-control-consent.md)
for the distinction between account trust and permission to control a Host.

## Status

Android signs in, displays a control code and opens outbound RACP connections
to authorized Desktops over the account relay. Compatible Hosts can permit
text, stop, explicit queue resume and independently negotiated replies to pending
requests in existing sessions. When a Desktop Host negotiates `relayManage`, the
phone can also list local projects and their git workspaces, create a project
workspace or a session in one, and archive a local session. When it also
negotiates the `relayTeam` subset, the left-swipe conversation menu can read the
Host-owned Team roster and switch Team mode (roster edits stay on Desktop); the
same menu opens a root-and-branch Agent call graph built from the existing
inline Task/lifecycle transcript. Older Hosts and viewers remain read-only and
hide those actions. Attachments are not available.
The background notification shell
(MC-13) is implemented and unit-tested in Node; its foreground service, boot
restart and real notifications still need device verification (T-MC-18).

## Layout

```text
index.js                    React Native entry; installs the randomness polyfill first
metro.config.cjs            workspace resolution + the allowed-package guard (§3.1)
src/app/                    navigation shell, theme tokens, i18n, shared UI atoms, in-app banners, relay config
src/platform/               the ports Hermes fills: crypto, keystore, sealed documents, WebSocket
src/screens/                account sheets, Devices, Home, Host sessions, task view, new session/workspace, conversation, notifications (A-12), settings
src/features/conversation/  focused reader, transcript reducer, prompt models, Team state and the Agent call graph
src/features/notifications/ decision model, dedupe ledger, service state machine, bell list, banner model, A-12 model and hook
src/features/account/       account session, screen model, settings document, controller hook
src/features/hosts/         per-Host links, management ports, connection registry, A-04/A-05/A-06 models and workspace form logic
src/generated/              relay-config.ts, written by the build, not committed
android/                    Gradle project, manifest, and the Kotlin bridges
```

## Account flow (MC-10)

`useAccount` builds one `DefaultAccountService` per app run and hands the screens a
pure `AccountView` (§4, §7.1). The shell is always mounted; the gate only decides
which account requirement a destination has to explain:

- **A-01** sign in with the same account as the computer. The app never displays
  the relay origin or alias. Field errors identify invalid input, the eye
  toggles password visibility and submission hides the password again. Editing
  either field clears the last sign-in error. Network failures have a separate
  prompt from incorrect credentials.
- **Sign out** from Settings or the account gate. Check the account in the
  confirmation sheet. Cancel or Android Back leaves the account connected;
  confirmation disconnects the phone and returns to sign-in on success.
- **Sessions** shows attention items before recent sessions, with status,
  computer and update time. Use the refresh icon to update the list. If remote
  control is off, open Settings from the empty state. A failed listing offers a
  retry and does not imply that the computer has no sessions. The conversation
  separates messages, thinking and tool output; only negotiated controllers see
  the multiline composer. Unknown errors direct the user to the computer.
- **Appearance** in Settings follows Android by default and supports a saved
  light or dark override. **Language** follows the phone unless a shipped catalog
  is pinned; the choice lives in the sealed settings document. **Settings > Notifications** (A-12) shows the background
  connection switch and status, the permission checklist, the reminder switches
  and whether each computer supports background notifications (see below).

Mobile icons use `lucide-react-native` 1.31.0 and `react-native-svg` 15.16.2.
Rebuild the native APK after updating these dependencies. The brand image is
scaled from `apps/desktop/build/logo_dark.png`. Screen tests in
`src/screens/MobileScreens.test.tsx` use `react-test-renderer` 19.2.8 with the
native drawing, navigation and OS dialog boundaries replaced; they cover the
screens, the conversation's “关注” bell and the in-app banners.

- **Settings > Devices** (pairing design 2026-12-15 §3, §5): the only bottom tabs
  are Sessions (initial) and Settings. Devices lists the account's
  verified ledger projection plus this phone — it is not the list of
  connectable computers — and owns the directed request inbox, the code
  display and the explicit **Use a control code** fallback. A phone never
  issues a code on its own: no account state, no resume and no tab switch
  mints one.
- **Directed pairing**: the phone is always the controller, and the relay's
  own phase decides what a row offers — a Host's invitation is accepted or
  declined while it waits, an invitation this phone already accepted can only
  be declined (so it can leave and pair again, also after the background hid
  the code), a request this phone started can be cancelled, and a redeemed
  `confirming` row shows no code and no button until the Host reports. The
  phone can ask one named computer for access after confirming the direction.
  An empty inbox is still re-read at a slow rate in the foreground, so a new
  invitation is found without a pull; a live request polls faster and a failed
  fetch backs off within a cap. At the relay deadline the row, its code and its
  buttons go at once and exactly one last read is issued, so a grant the Host
  reported just before the deadline is not lost. The code is hidden and every
  local timer stops in the background, on an unsupported relay and on an
  identity change; returning refreshes the request instead of minting a
  replacement.
- **Check connection** (after a grant): re-reads the relay's record and this
  phone's trust, then re-aligns the Host list and really reconnects and
  re-reads every session list — including a Host whose row never changed. It
  needs this phone's trust and sharing on both sides, opens no session, changes
  no switch and reports no success of its own.
- **Waiting for authorization**: sign in to the same account as the target
  Desktop, then pair from either end. Do not scan a QR code. On the Desktop you
  want to control, enter all six digits, including any leading zeros, and
  confirm locally. The code is single-use and expires after five minutes.
- Approval applies only to this controller and this Desktop. For another Host,
  generate a fresh code and confirm there. The separate account-trust pairing
  flow does not grant control, and authorization does not open a session.
- **A-13** the account section: identity, fingerprint, the trust chain's devices
  (read-only), the "allow controlling remote sessions" switch with its one-time
  confirmation, sign-out and the appearance choice. Removing a device and changing
  the password stay on the computer (§4.4).
- **A-14** the states that are not a session list: account not created yet, phone
  removed, ledger blocked, recovery review pending, unusable build.

The account document and the phone's settings live in Keystore-sealed slots
(`KeystoreModule.putDocument`/`getDocument`), so the app's data directory only ever
holds ciphertext (§3.4). A slot that cannot be opened is a signed-out app, not a
crash on launch.

## Sessions (MC-11)

`features/hosts` turns the account's Host list into per-Host `RacpClient`
connections: `host-link.ts` is the facade over `@pi-harbor/racp/client`,
`connections.ts` owns one link per Host (and closes it when the Host leaves the
list), `home-model.ts` is the pure A-04/A-05/A-06 model, and `use-hosts.ts` is the
React binding. A-04 is the default sessions screen: attention items first, then
only the recent sessions (never every conversation, compact desktop-proportioned
rows with small status tags) and the computer list. Its top-left task control
opens the all-Host task view, whose top-left control returns to sessions. A-05
and the task view share a collapsible project → workspace → session tree; each
group shows its recent batch of 10 with a "load more" action, and sessions
without a project sit in a trailing temporary group. When the Host negotiated
`relayManage`, `connections.ts` loads active projects/workspaces through
`host-management.ts`; project headers offer new session/new workspace, active
workspace headers offer new session, and each session row offers archive after
confirmation. `NewWorkspaceScreen` probes the project, loads remotes/branches,
and calls `projectWorkspace/create` without ever supplying a Host path. Errors
use the Host's `details.code` mapped to existing localized copy; no path or raw
Host message is displayed. Archived sessions are filtered from the view.

`features/hosts/relay-link.ts` uses the account service's Noise IK channel.
Both devices must enable sharing. The Desktop checks the phone's key against
the current ledger and requires a local grant for that phone and Host. Only
the Desktop's own sessions are listed, excluding `native-pi:` and `remote:`
sessions. Disabling sharing or revoking access closes the route. A-04 shows
an unreachable Host rather than an empty session list on connection failure.

## Conversation (MC-12)

Select a session from Home or the Host list to open A-07. With a connected
link, `features/conversation/reader.ts` attaches, renders the snapshot and
subscribes from its cursor. It applies replay and live events for that session,
acknowledges durable events and releases the subscription on blur. Retry starts
from a fresh snapshot. The screen renders Markdown answers (user messages as
right-aligned bubbles, assistant replies plain), one collapsed process row for
each turn's consecutive thinking and tool calls, and image attachments as
bounded previews. The bounded Markdown reader covers ATX/setext headings,
fenced and indented code, nested ordered/unordered/task lists, block quotes,
horizontal rules, GFM tables (horizontally scrollable), emphasis/strong/strike,
inline code, inline/reference links, angle and bare-URL autolinks and bounded
`data:image` images. HTML is never interpreted, unsafe links stay literal text
and every link opens only after the confirmation sheet. A process starts
folded even while it runs; opening it
reveals thinking rows (their text still starts hidden) and a separate
collapsible tool-call group containing the tool rows, arguments, output,
bounded inline images and read-only diff. Tool calls are never flattened into
the transcript. Persisted tool messages in an attach snapshot are rebuilt into
the same tool cards from their `toolName`, `toolArgs` and `toolResult` (a
JSON-encoded result envelope is unwrapped to its text blocks), so history never
shows raw result JSON as a plain row.

Model, thinking-strength and permission selection live in a half-screen
settings menu opened by swiping left on the conversation or by the header
settings button. The menu shows the current model as one row; opening it
switches to a second-level model panel modelled on DSH Go's model sheet: pick
a provider channel first, only that provider's models are listed below, then
the current model's thinking ladder. Tapping outside the panel, Back, or a
right swipe folds the panel back to the menu (the next dismissal closes the
menu), and the header is inset for the system status bar so close stays
reachable. Model selection follows the negotiated `relayModels` capability:
the menu loads `model/list` for the pinned connection. Changes use
`session/configureModel` and only touch an idle session's model and thinking
level. An older Host or a viewer keeps the conversation read-only (the menu
shows the current model/thinking level when the Host reports them).

Permission selection follows `relayPermissionMode`: the menu always lists all
three modes (`ask`, `accept-edits`, `auto`), disables those above
`policy.remoteMaxPermissionMode`, and notes the ceiling; changes use
`session/configurePermission`. Permission mode can be changed while a turn is
active; the active turn keeps its pinned ceiling and the new mode applies to
later admissions, while the Host re-validates the ceiling.

The menu's Agents section keeps the system's inline-subagent character. When
`relayTeam` is negotiated with `relayManage`, the Team row opens a second-level
panel that reads `session/team` and shows the Host's roster and review/QA gates
read-only, with a switch that calls only `session/configureTeam` under the
Host's optimistic revision; a conflict re-reads the revision before the next
tap. A Host that first enables an untouched session seeds its enabled subagent
definitions, and turning Team off preserves the roster. The Agent call graph
row opens another subagent panel:

- `Task`/`subagent` calls become delegate nodes; a `resume` call merges into the
  same node; nested Task rows sit under the delegate that started them.
- Nested tool rows and subagent messages attach by `parentToolCallId` and
  `agentName`; `TaskWait`/`TaskList`/`TaskStop` snapshots settle statuses; a
  missing Task row in the loaded history window becomes a named placeholder.
- The panel keeps Desktop's root → branches reading: a main-agent root, status
  summary and each delegate's role, task description, model/thinking level,
  status, child agents and expandable tool activity.
- Subagent transcript messages carry their `agentName`, and Team-mode nested
  tool rows render at their own depth. The graph is derived from the existing
  transcript, never from a second subagent conversation store.

Context usage is
derived from the `contextWindow` in
`model/list` and the newest assistant message `usage`, shown as an unlabeled
circular progress ring beside the input that opens a breakdown sheet. The stop
control shares the send button's position while a turn runs and the draft is
empty. Attachments and tool images only render from bounded `data:image/...`
data already present in the message/event; the phone never reads workspace files.
Pending approvals and questions are docked above the composer instead of the
transcript header so they stay visible while scrolling.

The title bar carries the per-session “关注” bell (§6.1, A-07): it is off by
default, turns on with one tap and is stored on the phone, so a turn that ends
in that session notifies even when another device started it. It is drawn only
when the Host is known; see the notifications section for the stored list.

The two rules the design makes explicit live in the model, not in a screen: a
`message_update` without `stream: "delta"` **replaces** the row instead of
appending (§5.4, otherwise a re-delivered answer doubles), and an approval
card offers only the decisions the Host lists, using Desktop's vocabulary:
`allow-once`/`allow-session`/`deny` for tools and one `approve` per offered
permission mode plus `reject` for plans or goals (§5.5).

After each handshake the app checks the pinned Host ID, `controller` role and
`relayText` capability. Only then does A-07 offer plain text. Sends use fresh
message and idempotency IDs. A busy session requires `turnQueue`; stopping
requires `relayStop` and targets only the displayed active turn in this session.
The queue status includes held work. Use Resume only when `queueResume` is
available. Releasing a hold does not guarantee delivery (see [ADR 0355](../../docs/adr/0355-scoped-queue-delivery-claims.md)).

`features/conversation/controls.ts` keeps an unsuccessful draft for manual
retry within the focused visit. Leaving or disconnecting invalidates the
controls. Reconnecting never resends a message or releases a hold.
`features/conversation/models.ts` owns the handshake-bound model catalog and
selection state; `tool-display.ts`, `rows.ts`, `markdown.ts` (block parser) and
`markdown-inline.ts` (inline scanner) keep the row presentation pure and tested
without React Native.

### Approval and question cards (A-09 / A-10)

`features/conversation/prompts.ts` reads `pendingApprovals` and `pendingInputs`
from the snapshot and folds replay and live requested/resolved events for this
session. Cards show the Host summary in full, plus the tool, risk, question and
workspace label when provided. RACP does not currently supply separate full tool
arguments or a working directory in the approval request. Review those on the
computer if the summary is insufficient.

The phone stays `controlOnly`. Declaring `relayDecisions` grants nothing by
itself. The current pinned control connection must also have `approver` and
the matching `relayApprovals` or `relayInputs` capability; otherwise the card
is read-only. The phone shows only the decisions offered by the Host:

- Tools: `allow-once`, `allow-session`, or `deny`. Update the Desktop Host
  as well as the phone to get `allow-session`. It covers the same tool in
  this chat only and does not change the session's permission mode.
- Plans and goals: `reject` or one `approve` button per offered mode (`ask`,
  `accept-edits`, `auto`). Modes above the negotiated ceiling are disabled
  with a Host limit caption. The Host checks the selected mode against its
  current policy at submission.
- Questions: answers follow the original order, with `null` for skipped questions.

A tap on the button is the confirmation. The phone does not show a system
device-credential or biometric prompt, does not inspect the lock screen or
device environment, and has no native decision-auth bridge. The authenticated,
consented control link remains the only authority. Expiry, replacement,
resolution, leaving the conversation or losing the connection still prevents a
pending action from sending. There is no automatic retry.

## Notifications and background connection (MC-13)

The notification policy is pure TypeScript in `features/notifications/` and
tested in Node (T-MC-14, T-MC-16); the Android shell under
`android/.../notifications/` is the device-only half.

- `model.ts` is the §6.1 table: an approval alerts an approver (or, when this
  phone is not the approver, only the phone that started the turn: “approve on
  MacBook-Work”), a question always asks for a reply, and a turn end alerts
  only when the turn's `origin` is this phone or the session's bell is on.
  A-12's “only turns I start on this phone” switch scopes approvals. While the
  app is in the foreground watching that conversation nothing is posted; on
  another screen it becomes an in-app banner. A Host without the
  `eventKindFilter` capability gets no background notifications (§6.3).
  `events.ts` turns envelope payloads into these requests and holds
  `BACKGROUND_EVENT_KINDS` (the ten kinds §6.3 asks for).
  Ids are `<approval|input|turn>:<hostId>:<approvalId|inputId|turnId>` (§6.4),
  every notification offers “查看” only (never allow/deny, §6.5), and with
  “锁屏显示内容” off (the default) the posted copy is a count only.
- `dedupe.ts` is the §6.4 ledger: at most 500 ids for 7 days, kept in the
  sealed `notified` slot so a restart does not alert twice; a repeat id is an
  update without a new alert.
- `center.ts` owns the ledger, the active notifications and revocation:
  `approval.resolved`/`input.resolved` cancel the reply, opening the session
  cancels its finished-turn notification, and `rebuildFromSnapshot` rebuilds
  only pending approvals and inputs — missed completion events are never
  backfilled (§6.4). A banner the user closed stays closed when the same event
  is replayed, and `clear()` drops every active notification when the account
  on this phone changes.
- `followed.ts` is the phone's per-session “关注” bell (§6.1): the sealed
  settings document stores the followed sessions as `hostId:sessionId` keys,
  `center.ts` reads them through its `followed` resolver, and a turn end in a
  followed session notifies even when another device started the turn. The bell
  itself is the switch in A-07's title bar; it is off until the user turns it
  on, applies immediately and survives a restart. A document written before the
  bell existed keeps its other settings and follows nothing.
- `banners.ts` decides which in-app banners are drawn: foreground only, never
  for the conversation on screen, at most `MAX_VISIBLE_BANNERS` (the newest, in
  the center's order), and where a tap goes. `app/NotificationBanners.tsx`
  renders them above the navigator with “查看/关闭” only (§6.5): a tap dismisses
  the banner and opens the session through the Sessions stack when its Host is
  still listed, and the close button calls `center.dismiss`. `approval.resolved`
  / `input.resolved` / opening the session remove the banner through the
  center's existing revocation. A banner shows the notification's real copy:
  the count-only rule of “锁屏显示内容” is about the lock screen (§6.5), not
  about a page the user is looking at.
- `service.ts` is the `remoteMessaging` foreground service state machine
  (§6.2): it may run only when signed in, trusted, A-12's background switch is
  on and notifications are allowed; any one missing stops it.
- `view-model.ts` is A-12: the background switch and status, the permission
  checklist (account, switch, notifications, battery optimization), the
  approval-scope and lock-screen switches, and per-Host support with “this
  computer's version does not support background notifications” for Hosts
  without `eventKindFilter`.
- `use-notifications.ts` glues the model to the app: settings come from the
  account controller (`setNotificationPreferences`, `setFollowedSession`), Host
  capabilities and roles from each `HostLink`, envelopes from connected links'
  `onEvent`, and permission/service state from `platform/notifications-native.ts`
  (`NotificationBridge`, degrading to “not available” without the native module).
  It hands the center its `followed` resolver, re-reads `center.banners()` on
  every change of the active set and exposes `dismiss`. `ConversationScreen`
  reports the session it shows so watching suppresses notifications.
- Notification preferences live in the sealed settings document under
  `notifications` (`keepConnected`, `approvalScope`, `showOnLockScreen`) and
  the bell under `followedSessions`; documents written by older builds read
  back with defaults and follow nothing. Settings writes are serialized and
  rebased on the last saved document, so a bell tap and an A-12 switch cannot
  overwrite each other.

Not yet wired or verified:

- Device behaviour (foreground service survives task swipe/process death, boot
  restart, Android 15 boot-broadcast limits, real notifications on the lock
  screen) is T-MC-18 and needs an emulator or phone.
- The host-level `events/subscribe` with `scope: "host"` and `kinds` (§6.3) is
  issued by the phone: `subscribeHost` in `src/features/hosts/host-link.ts`
  requests exactly `BACKGROUND_EVENT_KINDS`, and `openBackgroundStream` in
  `use-notifications.ts` opens one stream per connected Host that declares
  `eventKindFilter`, acknowledging the durable host sequences. Only the device
  half of that path is unverified (T-MC-18).
- Tapping a *system* notification opens the app without navigating to the
  session or its card: there is no deep link (§8). The in-app banner navigates
  to the session but not to the specific approval or question card, so §6.5's
  “定位到那张卡片” is still open for both.
- A banner's session title comes from the Host list captured when the event
  listener was attached, so a rename can leave a banner on the older title
  until that Host reconnects.
- No Headless JS task is registered: a boot restart shows the persistent
  “reconnecting” notification from the native side, but the JS runtime is not
  started by the boot broadcast.

The `mobile.notifications.*` keys ship in all nine catalogs
(`packages/i18n/src/locales/<locale>/index.ts`), including the bell's
`follow` and the banner's `bannerView` / `bannerDismiss`.

## Native Android project

`android/` is the React Native 0.87 template, adjusted for this repository:

- **SDK levels**: `compileSdk`/`targetSdk` 36, `buildTools` 36.0.0, `minSdk` 26
  (`startForegroundService`, §3.1). React Native's template ships canary API 37;
  the numbers are pinned in `android/build.gradle` so a template bump cannot
  silently change what the APK targets.
- **pnpm resolution**: `settings.gradle` and `app/build.gradle` resolve
  `@react-native/gradle-plugin` and `@react-native/codegen` through candidate
  paths instead of React Native's flat-`node_modules` assumption, because the
  workspace hoists both to the repository root. A missing install fails with a
  message that says to run `pnpm install`.
- **Keystore bridge**: `KeystoreModule` (AES-256-GCM, StrongBox when the device
  has it) backs `src/platform/keystore-native.ts`; `isAvailable` performs a real
  seal/open round trip, so a device without a usable keystore refuses to sign in
  instead of falling back (§3.4, T-MC-17).
- **Notification shell**: the manifest declares the `remoteMessaging` foreground
  service (`RemoteMessagingService`, not exported, `stopWithTask=false`,
  `START_STICKY`) and a non-exported `BOOT_COMPLETED` receiver
  (`BootCompletedReceiver`) that restarts the service only when A-12's
  keep-connected flag is on; both are reached with explicit Intents only, and
  every `PendingIntent` uses `FLAG_IMMUTABLE` (§8). `NotificationChannels` owns
  the three channels (`pi-harbor-reply` high, `pi-harbor-done` default,
  `pi-harbor-service` low) and posting/cancelling by id;
  `NotificationBridgeModule` (registered by `NotificationPackage`) backs
  `src/platform/notifications-native.ts`. The shell has not been built or run
  on a device here: Gradle was not invoked and T-MC-18 stays unverified.
- **Cleartext**: `res/xml/network_security_config.xml` forbids it; the debug
  variant (`src/debug/res/xml/`) allows `localhost` and `127.0.0.1` only, which
  is what `adb reverse` needs (§1.2, §1.3).
- **Backup**: `allowBackup="false"`, `fullBackupContent="false"` and
  `data_extraction_rules.xml` excluding every domain, for cloud backup and
  device transfer alike (§3.4).

### Build

```bash
# Debug APK (needs JDK 17 and an Android SDK with platform 36 + build-tools 36)
cd apps/mobile/android
JAVA_HOME=/path/to/jdk17 ANDROID_HOME=$HOME/Library/Android/sdk \
  ./gradlew assembleDebug            # app/build/outputs/apk/debug/app-debug.apk
```

`android/local.properties` (gitignored) holds this machine's `sdk.dir`.

### Release signing

The release variant stays unsigned unless a distribution key is supplied from
outside the repository. Provide it through the `PI_HARBOR_ANDROID_KEYSTORE`,
`PI_HARBOR_ANDROID_KEYSTORE_PASSWORD`, `PI_HARBOR_ANDROID_KEY_ALIAS` and
`PI_HARBOR_ANDROID_KEY_PASSWORD` environment variables, or through an ignored
`apps/mobile/android/keystore.properties` with `storeFile`, `storePassword`,
`keyAlias` and `keyPassword`.

```bash
# Once: create the distribution key and keep it (plus its passwords) backed up.
keytool -genkeypair -keystore ~/keys/pi-harbor-release.jks -alias pi-harbor \
  -keyalg RSA -keysize 4096 -validity 10000

# Every release: bump versionCode in app/build.gradle, then build.
cd apps/mobile/android
JAVA_HOME=/path/to/jdk17 ANDROID_HOME=$HOME/Library/Android/sdk \
  PI_HARBOR_ANDROID_KEYSTORE=$HOME/keys/pi-harbor-release.jks \
  PI_HARBOR_ANDROID_KEY_ALIAS=pi-harbor \
  ./gradlew assembleRelease          # signed app/build/outputs/apk/release/app-release.apk
```

The Gradle build aligns and signs (v2/v3) the APK itself, so no manual
`zipalign`/`apksigner` step is needed. Check the certificate with
`$ANDROID_HOME/build-tools/36.0.0/apksigner verify --print-certs app/build/outputs/apk/release/app-release.apk`.
Losing the key means installed copies can never be updated by a new build;
a differently signed APK needs the old one uninstalled first. If the app is
published on Google Play, use Play App Signing with this key as the upload key.

If Maven Central trickles on your network, pass a local mirror init script with
`-I`. It is not committed: the project keeps only the official repositories.

### Run

```bash
pnpm --filter @pi-harbor/mobile build   # select the relay before starting Metro
pnpm --filter @pi-harbor/mobile start   # Metro on 8081
cd apps/mobile && pnpm android          # build + install on a connected device
adb reverse tcp:8081 tcp:8081           # Metro
adb reverse tcp:18787 tcp:18787         # the development relay
```

The built origin must exactly match the relay's `RELAY_PUBLIC_URL` and the
`origin` returned by `GET /v1/info`. For a local development relay, use
`adb reverse` with the configured port. Port forwarding alone cannot correct
a different scheme, hostname or port in a signed login proof. Set
`PI_RELAY_ORIGIN` at build time if the development default does not match.
Typechecking and tests leave the selected configuration untouched.

Approving or answering a pending request submits directly from the card's
button; there is no system device-credential or biometric step, so a device or
emulator without a secure lock screen can submit decisions.

On an emulator, React Native's packager check targets `10.0.2.2` (the emulator's
alias for the host loopback), which is why the debug network-security config
allows that one address too; the release config still allows no cleartext. The
app also derives React Native's dev support from the package's own debuggable
flag instead of the `react-android` artifact's `ReactBuildConfig`, so a debug APK
always loads from Metro.

A prepared AVD from the Homebrew SDK (`/opt/homebrew/share/android-commandlinetools`):

```bash
emulator -avd piharbor -no-boot-anim -no-snapshot
```

## Build-time relay address

The address is fixed when the package is built and has no runtime channel (§1):
no setting, no deep link, no Intent extra, no environment variable.

```bash
# Development: defaults to http://127.0.0.1:18787 when no origin is configured.
pnpm --filter @pi-harbor/mobile build

# Release: unconfigured by default; an explicit origin must use HTTPS.
PI_RELAY_ORIGIN=https://relay.example.com pnpm --filter @pi-harbor/mobile build:release
```

`scripts/relay-config.mjs` is the only parser and validator; `src/generated/relay-config.ts`
is its output. At runtime `src/platform/relay-config.ts` re-checks the value and
treats a missing or invalid origin as "not configured".

## Locked dependencies (MC-08)

Every dependency is pinned to an exact version so a rebuild of the same commit
produces the same bundle.

| Package | Version | Purpose |
| --- | --- | --- |
| `react` | 19.2.8 | Matches the workspace's React so pnpm keeps one copy. |
| `react-native` | 0.87.1 | Last minor whose React peer (`^19.2.3`) the workspace already satisfies; upgrading it must not silently upgrade Desktop's React. |
| `@react-native/metro-config`, `@react-native/babel-preset` | 0.87.1 | Must match the React Native version. |
| `@react-navigation/native`, `native-stack`, `bottom-tabs` | 7.5.3, 7.21.2, 7.22.1 | §7.2 navigation: two bottom tabs with stack pages. |
| `react-native-screens`, `react-native-safe-area-context` | 4.31.0, 5.11.1 | Required peers of the navigator. |
| `@noble/curves` | 2.5.0 | Ed25519 and X25519 for the crypto port (§3.3). |
| `@noble/hashes` | 2.5.0 | SHA-256/512, HMAC and HKDF for the crypto port. |
| `@noble/ciphers` | 2.4.0 | AES-256-GCM for the vault transport. |
| `react-native-get-random-values` | 2.1.0 | `crypto.getRandomValues` on Hermes; without it noble cannot produce random bytes. |
| `@types/react`, `@types/node`, `typescript`, `vitest` | dev only | Typecheck and the Node-side tests. |

## Tests

```bash
pnpm --filter @pi-harbor/mobile test
```

| Test | Covers |
| --- | --- |
| `src/platform/crypto-noble.test.ts` | T-MC-09: the noble port and the Node port agree on the RFC 8032, RFC 7748, RFC 5869 and AES-GCM vectors, including the non-canonical and small-order cases. |
| `src/platform/relay-config.test.ts` | T-MC-04: generation preserves a configured HTTPS origin; the runtime guard rejects a tampered origin. |
| `src/platform/bundle-dependencies.test.ts` | T-MC-10: no Node builtin, `ws`, Electron or server-side module, and only the four allowed workspace packages. |
| `src/platform/websocket.test.ts` | T-MC-09 (transport): handler assignment reaches the platform socket, frames arrive as `string \| Uint8Array`, a `Uint8Array` is sent as a standalone copy. |
| `src/platform/account-store.test.ts` | T-MC-17 (storage): the account document round-trips through one sealed slot, and an unreadable slot is a signed-out device. |
| `src/features/account/account-view-model.test.ts` | MC-10 screen model: every account state maps to one gate, A-13 lists this phone first, the sharing switch needs a trusted device. |
| `src/features/account/settings.test.ts` | The phone's settings document: defaults on a fresh install, field-level repair of a damaged slot, no content in the diagnostic. |
| `src/features/account/use-account.test.ts` | Preserves the account slot on startup failure, ignores unconfirmed sharing and notifies the existing account service only after a successful switch save. |
| `src/features/account/account-session.test.ts` | The mobile rules applied before the account client exists: no relay and no Keystore both refuse cleanly, and the phone is never a Host. |
| `src/features/hosts/home-model.test.ts` | A-04/A-05 ordering and recent-session limits; project/workspace nesting, archived filtering and the A-06 permission ceiling. |
| `src/features/hosts/connections.test.ts` | One link per Host, closed when the Host leaves the list; a failed connect or listing stays visible; `relayManage` inventory loading and partial workspace failure. |
| `src/features/hosts/relay-link.test.ts` | `relayManage` negotiation and safe project/workspace/session management routing; `relayTeam` negotiation rides on `relayManage` and validates Team responses; missing negotiation leaves management unexposed. |
| `src/features/hosts/workspace-form.test.ts` | Workspace error-code mapping, branch preference, and name/branch validation. |
| `src/screens/SessionManagement.test.tsx` | Default/task view toggle, compact session rows/archive action, project tree actions, session/workspace creation forms and probe/error states. |
| `src/app/SessionsNavigator.test.tsx` | The app opens on sessions and the top-left control switches to task view and back. |
| `src/features/conversation/reader.test.ts` | Snapshot, replay, live updates, session isolation, disconnect, retry and cleanup on exit. |
| `src/features/conversation/transcript.test.ts` | T-MC-05 (phone half): deltas append, a snapshot frame replaces, thinking stays its own row, tool output is capped at 4 KiB, nesting comes from the envelope, persisted tool rows rebuild tool cards and unwrap JSON result envelopes. |
| `src/features/conversation/markdown.test.ts` | Block and inline Markdown: headings, code, nested/ordered/task lists, blockquotes, GFM tables, emphasis/strikethrough, reference links, bare-URL/angle autolinks and unsafe-link rejection. |
| `src/screens/conversation/MarkdownBody.test.tsx` | Markdown renderer: table cells and inline spans, clickable link roles, ordered/nested/task list markers and checkbox state. |
| `src/features/conversation/agent-graph.test.ts` | T-MC-23: root/delegate tree, nested Team calls, lifecycle settlement, resume merging, history-window placeholder nodes, failed Task results and tool attribution. |
| `src/features/conversation/team.test.ts` | Team state: capability opt-in, load-once, revisioned toggle, conflict re-read, failed read retry and late-grant rejection. |
| `src/features/conversation/approvals.test.ts` | A-09/A-10: Desktop's tool and per-mode contract choices limited to the Host's lists, a read-only card without the approver role, answers by position. |
| `src/features/notifications/model.test.ts` | T-MC-14: the §6.1 decision table — kinds, approver role, local-initiated or followed turn, foreground watching vs banner vs system, ids, resolved revoke, view-only approval shortcut, generic lock-screen copy, §6.3 background kinds and `eventKindFilter`, the envelope adapter and the snapshot rebuild (T-MC-16). |
| `src/features/notifications/dedupe.test.ts` | T-MC-16: the §6.4 ledger — 500-id cap with oldest eviction, 7-day expiry at the exact boundary, restart round trip, corrupt or foreign documents read as empty. |
| `src/features/notifications/center.test.ts` | T-MC-14 + T-MC-16 end to end through `memoryNotifications`: post/update/revoke, banner in the foreground, opened session revokes only finished turns, generic copy counts, restart does not re-alert, snapshot rebuild never backfills completions. |
| `src/features/notifications/followed.test.ts` | §6.1 bell list: the `hostId:sessionId` key, a missing or damaged field reading as empty, toggling without duplicates. |
| `src/features/notifications/banners.test.ts` | §6.1/§6.5 banner model: foreground only, never the watched session, the `MAX_VISIBLE_BANNERS` cap in the center's order, and where a tap goes without a deep link. |
| `src/features/notifications/service.test.ts` | §6.2 foreground service: the four start conditions, the state machine, persistent notification copy and pause action. |
| `src/features/notifications/view-model.test.ts` | A-12 screen model: background status, the permission checklist and its actions, reminder switches, per-Host `eventKindFilter` support. |
| `src/platform/notifications-native.test.ts` | The `NotificationBridge` binding: degrades to “not available” without the native module, normalizes permission, forwards post/cancel/service calls, asks POST_NOTIFICATIONS on Android 13+. |

Device-only checks (T-MC-18: foreground service, process death, boot restart,
battery settings) need an Android emulator or a real phone and are not run here.

`src/screens/ConversationScreen.test.tsx` exercises the rendered screen through
the real reader and relay link with an in-memory RACP peer. For T-MC-21 on a
device, check that a phone with no screen lock can approve or answer with one
tap, resolve the same request on the computer while the card is open, and leave
or reconnect before tapping. Only a current action may send once.

## App version and local preferences

`app.json` carries the `version` shown in Settings. When a build changes relay,
the original account stays sealed. The new relay uses its own sealed slots,
starting with sharing off and no followed sessions. Appearance, language and
the notification presentation
preferences are local: they survive a sign-out, an account change and a failed
startup. When the sealed settings slot cannot be opened at all, those
preferences change in memory only and Settings says they were not saved; a
single failed write keeps its own error. An account change drops the previous
account's followed sessions and sharing consent, so nothing of the old identity
stays on the phone.
