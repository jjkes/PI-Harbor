# @pi-harbor/relay-client

The client side of the account relay: device identity, ledger, pairing,
recovery and the device link (detailed design §3).

Design: [summary design](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.zh-CN.md)
and [detailed design §3](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md).

## Status

The account client supports pairing mailboxes, recovery keys, the device link
and connection-path selection. `transportFactory(targetDeviceId)` opens an
end-to-end Noise IK channel for RACP. Android initiates outbound routes only.
Desktop accepts a route through `acceptRelay` only with sharing enabled, a
verified ledger identity and a matching one-way grant. Disabling sharing or
revoking access closes the route.

The [account RACP profile](../../docs/spec/03-runtime/19-remote-agent-control-protocol.md#11-account-relay-session-reader)
starts read-only: list and attach to visible local sessions, subscribe to
session events, acknowledge and unsubscribe. Controls require both an
explicit client declaration and a trusted Host callback checking scope,
grant, sharing and policy readiness. Older peers remain read-only.

- `relayText`: send nonblank text with an idempotency key and optional
  `messageId`, never attachments or `sessionMessageId`. Queued admission
  also requires `turnQueue`; explicit resume requires `queueResume`.
- `relayStop`: stop only the exact active `(sessionId, turnId)`.

Decisions are local by default (`localApprovalOnly: true`). To request
decision access, set both `relayControl: true` and `relayDecisions: true`
on `RacpClient`. Check for `approver` and the negotiated capability for
each response. The Host must separately allow decisions at use time.

- `relayApprovals`: `approval/respond` for a pending approval. Tools allow
  only `allow-once` or `deny`. Plans and goals permit only `reject` against
  a matching pending Host proposal. Approval requires local permission selection.
- `relayInputs`: `input/respond` with positional answers to a pending question.

Bind responses to the original session, turn and item. Never send
`permissionMode` or `allow-session`. Android must obtain system device
confirmation before each submission and send nothing if confirmation fails.
Never automatically retry a mutation, even on reconnect. No other writes,
server requests or Host-wide subscriptions are allowed. See
[ADR 0357](../../docs/adr/0357-account-relay-decisions.md). The remote
ceiling applies. SSH is unchanged. Vault key distribution is not implemented yet.

Desktop persists a Host ID with each new identity. Existing signed descriptors
keep their original ID, including `null`. Android joins as a controller, not a
Host. Pairing cannot grant vault access to a device without a wrapping key.

## One-way control grants

On the same relay account, a **directed pairing request** binds exactly one
controller and one Host. The **controller** starts it with
`startDirectedPairing({ peerDeviceId, role: "controller" })` and holds the six
digits at once, or accepts a Host's invitation with
`respondDirectedPairing({ id, action: "accept" })`. Nothing is issued
automatically: a pending Android gets no code until it takes part in a request,
and a second start for the same live pair answers with the same request and
never mints a replacement code. On the **target Desktop**, confirm locally to
call `authorizeDirectedPairing({ id, code })`. Keep the code as a string,
including leading zeros. It expires after five minutes and can be redeemed
only once.

The target must be a trusted Host. It checks the controller's identity and,
if necessary, signs a `device.add` with `vaultAccess: false`. The controller
can call `refreshControlAuthorization()` to refresh ledger membership. That
membership is not permission to control any Host. Only the confirming Desktop
stores the grant; `canControlThisHost(deviceId)` checks it against the current
account, ledger, Host and device keys. Another Host or the reverse direction
requires separate consent. A legacy null Host ID remains ineligible.

The existing `pairing` mailbox establishes account trust separately. Its
high-entropy pairing code and the six-digit control code are not interchangeable.
The self-hosted relay sees the digits and is trusted to match the request;
they are not an end-to-end key. See [ADR 0354](../../docs/adr/0354-account-relay-control-consent.md).

## Consent withdrawal (RC-14)

When a controller disables sharing or signs out, `AccountService` persists
a `bye` per target. It tries an existing channel and retries with the same
`withdrawalId` after reconnect, even with sender sharing off. A dedicated
`withdrawal` route never carries RACP. A pending `bye` must be acknowledged
before `transportFactory` returns a new ordinary transport for that peer.

The Host's `onWithdrawal` callback matches both the authenticated sender
(account and controller) and the original ledger genesis and target device.
It cancels matching waiting work, never running turns. Desktop Main binds
that scope at admission. Legacy relay entries without a binding and entries
from other scopes are neither adopted nor withdrawn. The receiver sends
`bye.ack` only after durable cancellation and receipt storage. A retained
duplicate gets the same ACK without canceling new work. Disconnection alone
is not withdrawal. See the
[relay security rules](../../docs/spec/05-security/02-remote-control-security.md#separate-profile-self-hosted-account-relay).

A claimed input cannot be canceled or acknowledged as canceled. If runtime
acceptance is uncertain, the Host keeps the claim across restart and blocks
replay, even after an authorized queue resume. Neither the binding nor the
delivery token is part of the client protocol. Only the local operator can
review and confirm removal of an unresolved or legacy row, never one in
flight. Removal does not resend it, stop a turn or release a restart hold.
See [ADR 0355](../../docs/adr/0355-scoped-queue-delivery-claims.md) and
[ADR 0356](../../docs/adr/0356-relay-turn-controls-and-local-queue-review.md).

## `@pi-harbor/relay-client` and `./account`

The account client: one method per relay endpoint, token management with
single-flight refresh, the local ledger client, the device link, the
connection-path selector, and the `AccountService` state machine of detailed
design §3.13. Platform-neutral: `fetch`, the `CryptoProvider`, the
`SigningPort`, the `AccountStorePort`, the `WebSocketFactory`, the timers and
the P2P dialer are injected.

- `RelayTransport`: 15 s timeout, bearer injection, strict response checks
  against `@pi-harbor/shared/relay`; a malformed body becomes
  `RELAY_BAD_REQUEST` with the `invalid_response` marker.
- `RelayAccountClient`: `info`, `challenge`, `register`, `login`, `refresh`,
  `logout`, `changePassword`, `devices`, `patchSelf`, `deleteDevice`,
  `ledger`, `append`, `postAck`, `acks`.
- `TokenManager`: refreshes 60 s before expiry or after a 401, single-flight,
  persists the rotated refresh token, and reports a revoked family.
- `LedgerClient`: folds the local copy, pulls by sequence, appends with
  `expectedHead` and three conflict retries, detects `LEDGER_FORK`.
- `AccountService`: `start`, `dispose`, `getSnapshot`, `onChange`,
  `onAccessToken`, `signIn`, `completeGenesis`, `signOut`, `changePassword`,
  `setDeviceLabel`, `removeDevice`, `clearPendingDevice`, and the `pairing`,
  `recovery` and `connectionPaths` ports. `completeGenesis` includes the pending
  recovery key's public recipient only when `includeRecovery` is true. The
  service owns one `DeviceLink`: it starts once tokens exist and stops on
  sign-out and dispose. Live presence hints for trusted devices are cleared
  on disconnect or sign-out.
- `DeviceLink` (`link.ts`): the `pi-relay.link.v1` state machine
  `idle → connecting → authenticating → ready → backoff`, with `blocked` as a
  terminal state. Handshake, 30 s heartbeat with a 90 s silence limit, 1 s
  doubling to 60 s backoff with ±20 % jitter, `presence.set` then a ledger pull
  on `ready`, the route table, and `DEVICE_BLOCKED` reported to the service as
  `removed`. Every socket, timer and signature goes through an injected port.
- `ConnectionPathSelector` (`path.ts`) and `ConnectionPathPort`: the relay is
  used only to assist. A device is `"relay"` as soon as a route is open,
  `"p2p"` once a direct channel is usable, and absent when no route exists. The
  outbound side sends `p2p.offer`, waits 2 s for `p2p.answer`, dials the
  answered candidates under one 3 s deadline, and sends `p2p.failed` when it
  stays on the relayed route. The listener, the sockets and the record layer
  live behind the `P2pDialer` and `DirectChannel` ports.

## `@pi-harbor/relay-client/node`

The Node implementation of the ports (detailed design §3.1): Node's crypto,
`createNodeSigningPort()`, `fileAccountStore(path)` (0600, atomic rename),
`fileSecretProtector(keyPath)` (reports `"fallback"`; Main should pass Electron
`safeStorage` instead) and `createWebSocketFactory(WebSocketImpl)`, which turns
`ws` (or the React Native global) into the `WebSocketFactory` the link needs
without adding a dependency to this package.

## `@pi-harbor/relay-client/protocol`

Pure computation that the relay server reuses instead of keeping its own
copy. It does no I/O, reads no clock (callers pass times in), and does not
import RACP.

- `canonicalJson`: restricted RFC 8785 canonical JSON. Floats, unsafe
  integers, lone surrogates and non-JSON values throw.
- `verifyStrict`: Ed25519 verification that rejects a non-canonical `S`,
  non-canonical `A` and `R`, and small-order points before the native check.
- `signingBytes`, `signContent`, `verifyContent`: appendix D signing content.
  Each purpose signs exactly one structure.
- `deviceIdFromSignPub`, `fingerprintOf`, `recoveryRecipientId`: identifiers.
- `foldLedger`, `applyRecord`, `recoveryAt`, `entryHash`: the ledger fold and
  `TrustState`.
- `encodePairingCode`, `decodePairingCode`, `derivePairingKeys`,
  `computeJoinMac`, `computeAcceptMac`: pairing codes and their MACs.

The schemas these functions check live in `@pi-harbor/shared/relay`.

## Test vectors

`test/vectors/` holds plain JSON so other implementations can read the same
files; host-core's encoder is meant to use them (detailed design §6.7). Each
file names its sources. The expected values were computed independently of
this package: Python's standard library for canonical JSON, identifiers,
HKDF and HMAC, and BigInt curve arithmetic for the Ed25519 edge cases.

## Tests

```bash
pnpm --filter @pi-harbor/shared build
pnpm --filter @pi-harbor/relay-client test
```
