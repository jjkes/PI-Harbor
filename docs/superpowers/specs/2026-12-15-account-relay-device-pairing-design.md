# Account and devices: Desktop menu, Android access, pairing and recovery

**Status:** Design proposal for review, 2026-12-15. No implementation or protocol change is implied by this document.

**Product rule:** Opening the app needs neither an account nor a paired computer. Signing in lets a person find their devices. Pairing lets one specific device request access to one specific computer. That computer decides whether to allow it.

Example: On a new phone, choose dark mode and a language, then sign in. The phone lists **Work Mac** and **Home PC** before it can read either computer's sessions. From Work Mac, invite the phone. After confirmation, Work Mac can share its sessions with the phone. Home PC remains visible and inaccessible. Signing out clears the account view and leaves dark mode and language intact.

## 1. What changes

| Today | Proposed behavior |
| --- | --- |
| Desktop puts pairing, control codes, recovery, sync and password changes under nested Advanced sections once trusted. | Put **Pair device** beside the device list and **Recover account** beside sign-in. Separate Devices, Sharing and Security inside one account destination. |
| Android replaces all navigation with an account gate until `trusted`. A pending phone automatically generates a code. | Always mount navigation. Show account requirements inside each destination. Issue a code only in an explicit pairing flow. |
| A controller can show a code, including on Desktop. The receiving computer must already know someone wants to connect. | Either end can start from a named device. A computer can invite a signed-in phone that has never joined the trust chain. |
| Login, password reset, account trust, Host permission and vault access are easy to confuse. | Give each operation a distinct action and outcome. No single global `paired` flag. |

Scope is the account entry in the Desktop sidebar and Settings, the Android controller app, and the self-hosted account relay. Leave the native application menu, local project workflow, SSH Remote Hosts, provider logins and unrelated Settings destinations alone. Android remains a controller, never a Host or a vault recipient.

## 2. Desktop menu and device list

### Quick access

Use a compact account button in the sidebar footer, adjacent to Settings. The button shows a person icon when signed out and an initial when signed in. A small count means **actionable requests**, not online devices. Collapsing the sidebar leaves the icon, accessible name and tooltip. Do not put an email address in the collapsed rail.

```text
Signed out                         Signed in on Work Mac
+---------------------------+      +----------------------------------+
| Account                   |      | Alex · Work Mac      This device |
| Sign in                   |      | Devices                        1 |
| Recover account           |      | Pair device…                     |
|---------------------------|      | Remote sharing               Off |
| Settings                  |      | Security and recovery            |
+---------------------------+      |----------------------------------|
                                   | Sign out…                        |
                                   +----------------------------------+
```

Menu items navigate, never authorize or toggle sharing. **Remote sharing** opens its policy page, and **Sign out** opens the existing confirmation. A pending Desktop sees **Finish setup** rather than an invitation it cannot send. Review or blocked states promote their next safe action. If no relay is configured, show its status and a link to Settings, not a broken form or editable server address.

### Settings

Keep the existing `account` destination in the System group, relabel it **Account & devices**, and retain the full-window Settings shell. Search terms for pairing, codes, recovery, password, sharing and vault select the right subview and focus the target. Opening a result must not generate a code. The footer menu, Settings rail and remote-sharing shortcuts all open this same page.

```text
System                 Account & devices                     [ + Pair device ]
  Account & devices    Work Mac · This computer · Trusted                  [⋯]
  Cloud sync
  Remote Hosts         Devices (3)      Sharing      Security
                       ------------------------------------------------------
                       Requests (1)
                       Pixel 9           Wants access to Work Mac      [Review]

                       My devices
                       Work Mac          This computer · Sharing off    [Details]
                       Pixel 9           Android · Not yet trusted      [View request]
                       Home PC           Windows · Status unknown       [Pair…]
```

Without a request, Pixel 9 offers **Invite**. While a request is live, replace **Invite** or **Pair** for that direction with **View request**. Count each device once, including this device. Keep requests above the list; do not reorder the list on every presence update.

| Subview | Contents and actions |
| --- | --- |
| **Devices** (default) | This device first, then joined devices and pending sign-ins. Show platform, label, trust and directional access. Details show a short fingerprint and the last verified status. The overflow menu separates clearing a pending sign-in from removing a trusted device. Never offer self-removal. |
| **Sharing** | Sharing switch and effective status, who may access this computer, policy ceiling, local-only approvals, pending withdrawals. Turning sharing off pauses access; it does not remove the device. Revoking one controller's grant is distinct from removing it from the account. |
| **Security** | Change password, recovery key status and replacement, recovery review, vault sync status and its existing configuration link. Put destructive actions behind named confirmations. Do not duplicate the Cloud sync backend editor. |

**Pair device** opens a picker populated from this account. Choosing a phone offers **Allow this phone to access Work Mac**. Choosing another Host also offers **Access Home PC from Work Mac**. Spell out the direction before sending. A pending Desktop can request access to an eligible Host or join through **Trust this computer only**. Only an eligible trusted Host can invite a controller. An empty picker offers **Sign in on the other device** and **Refresh**. Keep **Use a control code** and the separate **Trust this computer only** path visible without Advanced.

On narrow windows, stack the actions below the device name and wrap the subview labels. Keep the device name, permission direction and primary action visible before secondary metadata. Keyboard navigation, focus return, Escape and outside dismissal follow existing menu and dialog rules. Dismissing a confirmation never approves it.

## 3. Android starts in the app

Keep two bottom tabs: **Sessions · Settings**. Start on Sessions even when signed out. Open **Devices** and **Notifications** from Settings. The Sessions pairing shortcut opens the same Devices page with Settings underneath it. A background state change updates the current tab in place, except that losing access closes a protected detail screen immediately.

```text
Devices                                   Devices                 [Refresh]
Not signed in                             This phone · Pixel 9
                                          Signed in · Not yet trusted
[ Sign in ]  Recover account
                                          My computers
                                          Work Mac       [Pair]
                                          Home PC        [Pair]
                                          Other devices
                                          Tablet         Android

Sessions  Settings                         (same tabs in both states)
```

| State | Devices and account | Sessions and notifications |
| --- | --- | --- |
| Starting, signed out | Local device label, sign-in and recovery. No previous email or peer list. | Inline sign-in action. No background connection. |
| `genesisPending` | First setup must finish on Desktop. Show Refresh and Sign out. | No session requests. |
| `pendingPairing` | Self plus the account's joined devices. Allow selecting a computer, responding to an invitation, or doing nothing. | **Choose a computer** opens Devices. No session previews, remote events or background service. |
| `trusted`, no usable connection | Show devices even with sharing off. Offer the relevant action: pair another computer, enable local sharing, or check status. | Distinguish sharing off, access needed, offline and load failure from an empty session list. |
| `trusted`, connection authorized | Show each computer's own status. Another computer can still need pairing. | Only authorized connections contribute sessions and notifications. Respect negotiated capabilities and notification preferences. |
| `recoveryReview`, `removed`, `disabled` | Explain the next step, with review on Desktop where required. Suppress ordinary discovery and pairing. | Close links and protected views, dismiss stale banners, stop background work. |
| Relay unavailable or secure storage unusable | Local preferences and diagnostics remain accessible. Show retry or the build limitation. Do not erase a stored identity on startup failure. | No connection until identity and access can be verified. |

**Settings is always available.** Language, appearance, notification presentation preferences and app version are local. Never display the relay address or alias, including in sign-in or failure messages. Save preferences independently of login through the existing sealed settings store. If secure storage is unavailable, allow in-memory changes with a visible **Not saved** notice, never a plaintext fallback. Remote control, background connection activation and session-specific follows have separate eligibility checks. Do not prompt for notification permission on first launch.

**Devices is not a list of connections.** On sign-in, use the current account's verified ledger projection for joined devices. Add self from the local identity if not yet on the ledger, deduplicated by device ID. Show name, platform and device role; show the short fingerprint in details. Exclude removed devices. Do not expose keys, vault contents, project names, paths, session counts or other pending sign-ins to an untrusted phone. A trusted Desktop can additionally see pending sign-ins for invitation and cleanup.

Use **Status unknown** without fresh presence, not **Offline** or **Sharing off**. An incomplete fetch is not an empty account. On a transient refresh failure, retain only a previously verified list for the same active account, mark it stale and disable actions until revalidated. On sign-out, account change, removal or a broken chain, discard the view immediately. Do not open a session transport just to populate the list.

## 4. Sign-in and account recovery

### One form, two layouts

```text
[brand]  Sign in                                      [close]
         Use the same account on your devices.

Email
[ name@example.com                                      ]
Password
[ ••••••••                                  Show password ]

[                       Sign in                          ]
Recover account                       Activate account¹
Relay: relay.example.com · Managed by this build
```

¹ Activation is a separate Desktop task, not a permanent third login field. On Android provide **Not now** to return to Devices. Keep recovery reachable without a failed password attempt.

Desktop uses a single-column form up to 400 px wide in the account pane or the same form in a focused dialog from the footer. Android uses a scrollable sheet with safe-area and keyboard insets, 20 dp side gutters and at least 48 dp tap targets. Use a compact brand mark, one heading, persistent labels, quiet borders and one filled primary action. Use the existing theme tokens, visible focus and light/dark variants. No nested cards or decorative backgrounds. Support enlarged text, screen readers, autofill, paste and keyboard submission.

Validate on submit, focus the first error, keep the email, mask the password and prevent duplicate submissions. Clear stale errors on edit. Distinguish connectivity and rate limits from a generic credential failure. Never disclose whether an email exists. Back or close returns to the originating surface and clears secrets. All labels, errors, tooltips and accessible names use the shipped locale catalogs.

### Recover account

The entry opens a choice, not a single field that accepts several kinds of code.

| User's problem | Flow | Result |
| --- | --- | --- |
| **I forgot my password** | On either platform: email, one-time reset code from the self-hosted relay administrator, new password and confirmation. Explain that other devices will need to sign in again. Without a code, show how to contact the administrator; do not claim an email was sent. | On verified reset, return to sign-in with the email filled. Refresh account state after login. A new device still needs trust and a Host grant. |
| **I replaced a device** | If another trusted computer is available, sign in and pair from either end. Offer **Trust this computer only** for Desktop when no remote access is wanted. | No password reset or vault recovery required. |
| **I lost all trusted computers** | On Desktop, sign in first, then use the current recovery key from `pendingPairing`. Review all devices, explicitly select removals, re-enter the key and confirm. Resume the review after restart. Android explains the Desktop steps and offers Refresh, without collecting the key. | Resume ordinary access only after review. Never issue a new Host grant or turn on sharing as a side effect. |
| **I have neither a trusted computer nor the key** | Explain administrator-assisted trust reset as a last resort, including potential loss of access to the old encrypted vault. | No automatic reset, silent deletion or promise of restoring encrypted data. |

A reset code is not an activation code, control code, trust pairing code or recovery key. The existing login accepts an optional `setupCode` and can also succeed as ordinary login. **Login success alone is not proof of reset.** Propose an explicit reset operation that requires a valid, unexpired `reset` code and the existing device proof, consumes the code once with the password change, and revokes other device sessions. Use the existing password policy and throttling. On timeout, offer sign-in to check the result, not automatic replay. Never log, persist in drafts or include secrets in notifications or navigation parameters.

## 5. Pairing from either end

**Controller** means the phone or Desktop requesting access. **Host** means the computer whose sessions would be accessible. The initiator may be either one. A request, a signed-in device, a trusted device and an authorized controller are different things.

### Host starts: Work Mac invites Pixel 9

1. On Work Mac, open **Devices → Pixel 9 → Invite**. Review **Allow Pixel 9 to access Work Mac** and send. No need for the phone to have generated a code.
2. Pixel 9 sees an in-app request naming Work Mac, direction, short fingerprint and expiry. **Decline** ends it. **Accept and show code** displays six digits on the phone. Android never needs a camera or a code-entry field.
3. Work Mac shows the selected phone and a single six-digit input. Enter the phone's code and choose **Allow Pixel 9**. Match the request and device identity before any trust or grant write. A valid code belonging to another phone must not authorize it.
4. The Host admits the controller if needed, without vault access, then saves the one-way grant locally. Work Mac shows **Pixel 9 can access this computer** only after the save. Pixel 9 refreshes trust and shows **Check connection** or the missing sharing prerequisite. No automatic session open.

### Controller starts: Pixel 9 requests Work Mac

1. On the phone choose **Devices → Work Mac → Pair**. Confirm the direction. Show the code and send the request to Work Mac. It can appear in the footer count and Devices without interrupting a chat.
2. On Work Mac choose **Review**, verify the phone, enter the code and confirm locally. Finish through the same Host operation as above. Decline, cancel or expiry grants nothing.
3. A Desktop controlling another Desktop follows this same path. Reverse access requires a second request and confirmation on the other Host. A phone is never a target Host.

### Request lifetime and compatibility

- New requests are short-lived rendezvous records, not permissions. Use one request per directed pair and one live code per controller. Concurrent starts for the same pair return the same request. Starting a code for a different Host requires canceling the previous attempt first.
- States: **Waiting for peer → Code ready → Confirming on Host → Granted**. A controller-initiated request can start at **Code ready**. Declined, canceled and expired are terminal before redemption. A consuming Host owns completion after redemption; losing the reply means **Check status**, not a retry or assumed authorization.
- Use the relay deadline, at most five minutes from creation, even if the phone accepts late. Preserve leading zeros, one-time use and existing rate limits. Hide codes when backgrounded and stop local timers. Returning refreshes the request, never silently mints a replacement. Leaving the tab keeps a non-secret pending row. Explicit cancellation invalidates an unconsumed directed code.
- Show pending requests on foreground refresh, manual refresh and while a request is open. A foreground-only inbox can use bounded polling with backoff; stop on background, sign-out or disposal. No push dependency, remote session or Android foreground service is required to receive a request. An offline peer can respond only before expiry.
- Keep the existing unbound six-digit path as an explicit **Use a control code** fallback for older clients. Explain that it is entered on the target computer. Never silently downgrade a directed request to an unbound code. The high-entropy account-trust mailbox remains separate and does not grant remote access.

## 6. Implementation boundaries

| Owner | Proposed change |
| --- | --- |
| Android | Replace the root `ready` conditional with a persistent shell and per-action checks. Separate the device directory from `useHosts` connection candidates. Give the pairing screen ownership of code display, refresh and cleanup. |
| Desktop renderer | Reuse the account snapshot, settings search, dialog primitives and sign-out confirmation. Route menu actions into one account page. Render only safe device summaries and request states. |
| Desktop Main and preload | Expose typed request actions and sanitized results via the existing account boundary. Keep ledger, key comparison, code consumption and grant persistence out of the renderer. |
| Shared contracts and relay client | Define strict, capability-checked request and reset schemas. Share one ordered Host authorization operation across both initiators. Keep legacy calls and stored grants readable. |
| Self-hosted relay | Add a short-lived account-scoped request inbox and strict reset operation. Reuse existing device authentication, code lifetime, attempt limits and audit conventions. Do not broaden `GET /v1/devices` or change RACP permissions. |

**Proposed request contract, not an existing API.** Advertise directed pairing and strict password reset independently. Provide create, list-own, respond, cancel, redeem and report-result operations. Derive account and caller from authentication, not form data. Scope a request to an opaque ID, relay, account, chain genesis, Host device and Host ID, controller device, identity bindings, initiator, phase and deadline. Only its participants can read it. A pending controller can name only an eligible joined Host; only a trusted, eligible Host can target a pending controller. Reject self, removed, blocked, wrong-account, changed-key and null-Host targets. A request is not a general messaging channel.

Bind code creation and redemption to that exact request and pair. Never include digits in inbox rows. Atomically check expiry, participant sessions, cancellation and one-time redemption. A relay restart may expire pending requests; it must not remove existing grants. If a peer lacks support, offer the explicit manual path. Without strict reset support, retain existing Desktop setup behavior and show administrator or upgrade guidance instead of claiming a successful reset.

**The Host remains authoritative.** Revalidate the ledger, selected identity and local Host at confirmation and before committing. Admit a new controller with `vaultAccess: false`; never change existing vault rights. If admission succeeds but saving the grant fails, show **Device joined, access not granted** and require fresh confirmation. Do not undo independently valid membership. A relay result is a hint, not a credential. Existing controllers without request history can check a known Host through the normal authorized connection path; a failed check must not be labeled a revocation without evidence.

Both sharing switches, valid trust, the exact local grant and an authenticated connection remain required for session access. A successful pairing does not enable approvals, send a message or change policy. Retain local-only approvals by default and separate negotiation for text, stop and decisions. Revocation closes affected routes. Persist no global pairing flag. Scope in-flight UI work to the current relay, account, device, chain and request; ignore late results after a switch. Preserve established withdrawal behavior on sharing-off and sign-out.

## 7. Acceptance scenarios for implementation

| ID | Exercise | Expected result |
| --- | --- | --- |
| D01 | Launch Android offline, change language and theme, restart, cancel sign-in. | Navigation remains usable; saved preferences survive. Unavailable secure storage is reported, never bypassed. |
| D02 | Sign in on a new phone with two joined computers and another pending phone. | See self and both computers, not the pending peer. No auto-code, RACP connection, transcript or notification service. |
| D03 | Open Desktop footer, Settings and search at narrow and wide widths. | Same destinations and back behavior. Keyboard dismissal restores focus and never grants access. |
| D04 | Invite the pending phone from Work Mac. Accept on phone, enter a leading-zero code on Mac and confirm. | No grant before local confirmation. Only Work Mac grants access. Sharing off stays off. |
| D05 | Request from Android and then from a second Desktop. Separately run trust-only pairing. | Same Host confirmation flow. No reverse grant, implicit vault grant or control from trust-only pairing. |
| D06 | Decline, cancel, expire, race duplicate starts, submit the wrong peer's code, replay it, or switch accounts while waiting. | At most one valid result for the original pair. No unintended membership, grant or stale prompt. |
| D07 | Lose the reply or fail the local grant write after admission. Restart and refresh. | Never infer authorization from trust. Show the actual state and a safe next action. |
| D08 | Open login in dark mode with large text and keyboard visible. Submit invalid input, retry after a network error, then close. | Visible labels and submit action, correct focus, masked password, no retained secrets or leaked account existence. |
| D09 | Reset on each platform with a valid reset code; repeat with an expired, used or activation code. | Only a valid reset changes the password. Other devices must reauthenticate. No grant is created. |
| D10 | Recover on Desktop with a key, restart mid-review, then confirm removals. | Review survives restart and requires the key again. No inbound access during review. Android never accepts vault material. |
| D11 | Connect to Work Mac, turn sharing off, revoke access, then sign out and sign into another account. | Protected views close; no leaked rows, follows, codes, banners or late replies. Local appearance and language remain. |
| D12 | Mix old and new clients and relays, including a legacy Desktop without a Host ID. | Manual code and existing grants still work where eligible. No silent downgrade, Host promotion or false reset success. |

Test the access matrix and timers with controlled clocks, the real shell and menu through component interactions, and the directed protocol with two isolated Desktops, an Android controller and a disposable relay. Update the existing account-layout and automatic-code expectations, plus E2E-221a, before shipping. These are proposed checks, not results.

## 8. Evidence and decision points

- [Android shell](../../../apps/mobile/src/app/App.tsx), [account view](../../../apps/mobile/src/features/account/account-view-model.ts), [automatic code lifecycle](../../../apps/mobile/src/features/account/control-codes.ts) and [local settings](../../../apps/mobile/src/features/account/settings.ts) explain why changing the waiting screen alone is insufficient.
- [Desktop account page](../../../apps/desktop/src/components/settings/account/AccountSettingsPage.tsx), [settings directory](../../../apps/desktop/src/lib/settings-search.ts) and [account mapping](../../../apps/desktop/electron/main/account/mapping.ts) define today's entry points and device projection.
- [Device listing](../../../apps/relay-server/src/http/routes-devices.ts) restricts a pending caller to itself. [Ledger reads](../../../apps/relay-server/src/http/routes-ledger.ts) and the [account service](../../../packages/relay-client/src/account/service.ts) already support the signed-in device's verified view of joined peers. Use that projection, not a broader raw directory.
- [Control-code mailbox](../../../apps/relay-server/src/pairing/control-codes.ts) and [login/reset handling](../../../apps/relay-server/src/http/routes-auth.ts) explain why targeted invitations and strict reset results require protocol work rather than new labels alone.
- The [earlier Android design](2026-12-01-account-relay-android-app-detailed-design.zh-CN.md) describes QR enrollment. Current [Android behavior](../../../apps/mobile/README.md) and [ADR 0354](../../adr/0354-account-relay-control-consent.md) use automatic digits instead. This proposal replaces automatic issuance with explicit intent, not QR scanning. The [earlier Desktop design](2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md) describes the nested Advanced layout.

**Review before implementation:** approve disclosure of joined device names and platforms to a signed-in pending device, explicit rather than automatic code issuance, and the new directed invitation and strict reset contracts. Record the change to ADR 0354 and synchronize the [Settings spec](../../spec/04-ux/06-settings-ia.md), [security rules](../../spec/05-security/02-remote-control-security.md), [IPC contract](../../spec/03-runtime/01-ipc-protocol.md) and [E2E plan](../../spec/06-delivery/04-e2e-test-plan.md) alongside implementation. Preserve [ADR 0356](../../adr/0356-relay-turn-controls-and-local-queue-review.md) and [ADR 0357](../../adr/0357-account-relay-decisions.md).
