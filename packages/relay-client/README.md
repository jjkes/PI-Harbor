# @pi-harbor/relay-client

The client side of the account relay: device identity, ledger, pairing,
recovery, the device link, and the end-to-end channel (detailed design §3).

Design: [summary design](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.zh-CN.md)
and [detailed design §3](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md).

## Status

The protocol core (RC-01 to RC-04), the account client (RC-05) and the device
long connection with the connection-path selector (RC-06) exist. Pairing
mailboxes, recovery keys, the end-to-end channel, connectors and vault keys are
not implemented yet (detailed design §3.8, §3.9, §3.11, §3.12).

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
  `setDeviceLabel`, `removeDevice`, `clearPendingDevice`, and the
  `connectionPaths` port. It owns one `DeviceLink`: the link starts once tokens
  exist, stops on sign-out and dispose, and its presence, route and path
  updates are pushed through `onChange`.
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
