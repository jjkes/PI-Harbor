# Headless Host and experimental remote SSH MVP

`pi-host` coordinates the RACP server, Agent Host, Node Agent runtime, and Rust
host-core. Only Rust owns SQLite and provider persistence. RACP binds loopback;
SSH supplies the network boundary. No internal host-core RPC is exposed.

## Try the desktop workflow

Use a Desktop and Host bundle built from the same candidate.

1. Open **Settings → Remote Hosts (Experimental)**. Developer mode is not required.
2. Add an SSH host using your existing SSH key/configuration, or password where
   supported. Remote download is preferred; only a classified download failure
   permits one bounded, locally verified upload. New bundles include Node 22+
   and do not require remote Node or outbound release access.
3. Return to Chat home and open **Create project**. Choose the connected Host,
   open the directory-selection dialog, and choose or enter the remote directory.
   Name the project locally, exactly as for a local project.
4. Use the ordinary project switcher, sidebar and archive. New chats are local
   sessions bound to the remote workspace. Select any configured local model;
   its credentials, model requests, project metadata and transcript stay locally.
5. Send a message, approve tools locally, and inspect Files / Review. Read, Glob,
   Grep, Write, Edit and Bash execute on the paired Host through the owner-only
   workspace service. A disconnected Host produces an error and never falls back
   to local filesystem execution. Reconnect never replays a mutation.

The local Agent and regular Composer are shared with local chats. Host-side model
configuration, project registration and session creation are not prerequisites.
Legacy remote-Agent histories still use their original backend. Trusted-extension
model providers remain local; an extension workspace `pi.exec` needs a remote
adapter and currently fails explicitly, while a local model helper can specify
its local cwd. There is no interactive terminal UI (ADR 0108); local Agent Bash
commands still run against the remote workspace. This is not full R2 acceptance.

**Release prerequisite:** automatic SSH install uses published release assets.
Building this branch does not update an existing release. Publish a matching
platform Host bundle before distributing the automatic-install path. For local
candidate testing, use the isolated acceptance commands below; do not point an
old Host at a candidate Desktop and assume workspace tool/file services are available.

## Build and validate a candidate

From the repository root, with the existing host toolchain/dependencies:

```sh
pnpm build:js
pnpm --filter @pi-harbor/agent-runtime bundle
cargo build -p host-core --locked
node apps/pi-host/scripts/bundle.mjs --host-core "$PWD/target/debug/pi-harbor-host-core" --out "$PWD/apps/pi-host/dist-bundle/candidate"
PI_HOST_E2E_BUNDLE="$PWD/apps/pi-host/dist-bundle/candidate" node scripts/e2e-remote-mvp.mjs
node scripts/e2e-remote-mvp-ui.mjs
PI_HOST_CORE_BINARY="$PWD/target/debug/pi-harbor-host-core" node scripts/e2e-local-agent-remote-tools.mjs
```

Set `--out <directory>` to place the Host bundle elsewhere, and use the actual
Cargo target path when sharing a host cache. The bundle must contain the complete
runtime manifest/chunks/assets, not only `sidecar.js`. Native files must match the
target platform. macOS requires an executable node-pty spawn helper; Linux does
not require that macOS-only helper.

In linked worktrees where the pnpm launcher rejects linked dependency state,
run the installed TypeScript compiler for the affected packages, the runtime
bundle script and Desktop's installed `electron-vite build` directly. Do not
install a second dependency environment just to execute these tests.

- `e2e-remote-mvp.mjs` starts a packaged Host, real Rust and Agent processes,
  Desktop main routing and a loopback-only mock model in temporary directories.
  It covers import/reimport, pairing, create/chat, approval across reconnect,
  exactly-once execution, transcript/files/diff, path containment and removal.
- `e2e-remote-mvp-ui.mjs` uses real React/Chromium components, the built stylesheet,
  a mocked IPC boundary and an isolated profile. It does not launch the user's app.
- Neither result is a real Linux SSH/Desktop release acceptance result. E2E-231
  remains the separate gate for release download, SSH/password login and recovery
  on another machine. Tests require no production credentials or paid model calls.

## Local-Agent workspace service

The Host advertises additive `workspaceTools` / `workspaceFiles` capabilities.
Only authenticated owners can use workspace/toolShell, workspace/toolExecute,
workspace/toolAbort and workspace/files. The pure Rust runner enforces existing
path containment and shell identity, with no Host provider, project or session
creation. Active calls are owned by their originating connection and cancelled
when it closes. Arguments/results are bounded to 1 MiB; operations are not
replayed. Install a matching Host bundle before using this new workflow.

## Legacy remote-Agent provider import operational behavior

The UI sends only IDs to Main. Main sends a version-1 payload over SSH stdin to
`node "$HOME/.pi-harbor/pi-host/current/pi-host.js" provider-import`. The CLI
forwards only this operation to the running Host's `pi-host/admin.sock`; it never
starts a second database writer. Custom data directories use `--data-dir`.

Data directories must be owned by the current user and mode 0700; the socket is
0600. Do not relax these permissions to work around `ADMIN_UNAVAILABLE`.

Copies are additive. Identical payloads reuse imported IDs; changed configurations
create a new row. Remotely changed/deleted rows are skipped. The returned summary
contains imported IDs, safe skip reasons and whether the default was set, never
credentials. `import_incomplete` means an earlier creation result was uncertain;
inspect the running Host and its provider inventory before retrying. Do not delete
the receipt journal to force another import. Removing a Desktop pairing closes
local connections but does not delete remote sessions, files or provider data.

See [remote architecture](../../docs/spec/02-architecture/05-remote-agent-control.md),
[security](../../docs/spec/05-security/02-remote-control-security.md), and
[rollout](../../docs/spec/06-delivery/07-remote-control-rollout.md).


## Account CLI (`pi-host account ...`)

Headless account management for the account relay (detailed design §5.10, P6). The
commands are thin orchestration over `@pi-harbor/relay-client`'s `AccountService`:
sign-in proof, pairing MACs, ledger fold, sharing consent, withdrawal and token
revocation all stay in relay-client. The CLI never prints a token, a secret, a
vault key, a recovery key, a password, a setup code or a pairing code.

```text
pi-host [--data-dir <dir>] account <command> [options]
pi-host account --help

  login <email> [--setup-code <code>] [--password-stdin] [--label <name>]
  logout
  status [--wait-ms <n>]
  pair --code <code> [--wait-ms <n>]
  share on|off
  devices [--wait-ms <n>]
```

Global options: `--data-dir <dir>` (default `$PI_HARBOR_DATA_DIR` or
`~/.pi-harbor`), `--relay <origin>` (required; default `$PI_HOST_RELAY_ORIGIN`),
`--host-core <path>` (default `$PI_HOST_CORE_BIN`, `$PI_HARBOR_HOST_BIN`, or the
bundled/workspace binary). The relay origin is not baked into pi-host: it must be
an `http(s)` origin with no path or trailing slash.

### Commands

- `login <email>` signs in with the relay-client device identity (created on
  first use, with the host id from `<dataDir>/pi-host/identity.json`). The
  password comes from `--password-stdin`, `$PI_HOST_ACCOUNT_PASSWORD`, or a hidden
  terminal prompt, in that order. On a brand-new account `signIn` ends in
  `genesisPending`; the CLI then calls `completeGenesis({ includeRecovery: false })`
  so the device becomes `trusted`. A headless first login therefore writes a
  genesis entry without a recovery key — recovery keys and recovery review are a
  Desktop feature (limitation). When the account already exists the result is
  `pendingPairing`, and `nextStep` names the `pair` command.
- `logout` runs the §5.9 order: `AccountService.signOut()` (withdraw from every
  Host, report `signedOut`, stop the device link, revoke this device's token
  family, clear local tokens) and then host-core
  `configSync.account.clear { scope: "signOut" }` (the account namespace, vault
  keys and in-memory credentials; the wrapping key stays because the device is
  still on the chain). If the host-core clear fails the account is signed out and
  the command exits non-zero with `LOGOUT_INCOMPLETE` and the host error in
  `details.hostError`. pi-host has no RACP Host in these one-shot commands, so
  there is nothing to dispose besides the service and host-core.
- `status` prints the account state, e-mail, trust summary (genesis hash, head
  sequence, device count, recovery/vault flags), sharing flag, relay
  reachability, `secretProtection`, device counts and an allowlisted
  `configSync.getState` summary (`configured`, `enabled`, `paused`, `locked`,
  `status`, `backend`, and the public `account` fields: `vaultId`, `generation`,
  `authRequired`, `credentialsExpiring`, rotation/rollback/fork flags). A failed
  `configSync.getState` becomes `configSync: { ok: false, error }` and does not
  fail the account summary.
- `pair --code <code>` is the **joining** side of the pairing mailbox design §3.8
  (`AccountService.pairing.join`, the code shown by a trusted device). It is only
  valid in `pendingPairing`. The command joins the mailbox and then waits until
  the chain admits this device (`trusted`, default `--wait-ms 120000`; `0`
  returns right after joining). While waiting it re-runs `start()` (which pulls
  the ledger) and the device link advances the same state from `pairing.event`
  (including the joiner's `mac2` verification). A timeout exits non-zero with
  `PAIR_NOT_ACCEPTED`. The six-digit one-way **control code** (ADR 0354,
  `authorizeControlCode`) is a different mechanism and is not handled here.
- `share on|off` calls `AccountService.setSharing(enabled)`: the consent is
  persisted in the account document and announced on the device link as
  `presence.set` when connected. Requires a trusted device.
- `devices` lists the trusted devices from the folded trust chain: `deviceId`,
  `self`, `fingerprint` (`xxxx-xxxx-xxxx`), `label`, `platform`, `hostId`,
  `vaultAccess`, `via`, `addedSeq`, `lastSignedSeq`, `online`, `sharing`, plus
  relay-reported `pending` rows (unsigned: device id, fingerprint, label,
  platform, timestamps). `online`/`sharing` are `null` when the device link has
  not reported presence yet.

### Output and errors

stdout carries exactly one line, `PI_HOST_ACCOUNT {json}`, and only on success.
Failures write one structured JSON line to stderr
(`{ ts, level: "error", channel: "pi-host-account", message, data: { command,
code, message, ... } }`) and exit with code 1. Error codes: `INVALID_ARGUMENT`,
`PASSWORD_REQUIRED`, `CANCELLED`, `RELAY_ORIGIN_REQUIRED`, `HOST_CORE_NOT_FOUND`,
`HOST_UNAVAILABLE`, `ACCOUNT_STATE`, `PAIR_NOT_ACCEPTED`, `LOGOUT_INCOMPLETE`,
relay-client codes (`RelayError.code`, e.g. `RELAY_AUTH_REQUIRED`,
`RELAY_CLIENT_UNREACHABLE`, `PAIRING_EXPIRED`), or `INTERNAL`. The password,
setup code and pairing code are scrubbed from the whole stderr line if a relay
or host-core message echoed them.

### Data and the `SecretBox`

```text
{dataDir}/pi-host/account/state.v1.json   relay-client account document (0600, atomic rename):
                                          device identity, protected token blob, ledger copy,
                                          pinned genesis hash, sharing consent, withdrawals
{dataDir}/pi-host/identity.json           pi-host host id (also the device's hostId)
{dataDir}/secrets/                        host-core SecretStore (machine key + encrypted entries)
```

The design's `SecretBox` is relay-client's `SecretProtector` port here. Its
32-byte AES-256-GCM key lives in host-core's `secrets.*` store under the ref
`secret:pi-host:account:protector-key.v1` (`secrets.getForRuntime` /
`secrets.set`), and relay-client's token blob is sealed with that key
(`nonce || ciphertext || tag`, secret name as AAD) before it reaches the account
document. host-core's store is its file-backed machine-key store
(`<dataDir>/secrets/.machine-key`, no OS keychain), so it works headless; the
snapshot reports `secretProtection: "fallback"` truthfully. Limitations: the key
protects only against a copied account document — anyone who can read the whole
data directory can read the machine key too; the document and key are per data
directory (moving the file alone does not move the session).

The device link is wired with `ws` (the `sockets` option), which is what makes
`online`/`sharing` presence and pairing events work; without reachability those
fields are `null`. `--wait-ms` bounds how long `status`/`devices` wait for the
link to report readiness (default 1500 ms) and how long `pair` waits for
acceptance (default 120000 ms).

Each command starts host-core for its host-core RPCs and disposes it (and the
account service) before exiting. It does not start the agent sidecar, does not
open a RACP port and does not take the admin socket.

Tests: `apps/pi-host/src/account-cli.test.ts` drives the command runner with
injected fakes (parsing, every subcommand, exit codes, redaction, disposal order)
and round-trips the host-core-backed protector including relay-client's
`sealTokens`/`openTokens` contract.

## Candidate notes (unreleased)

- Experimental Remote Hosts is available without developer mode. New projects use
  a local Agent and local models with remote workspace tools and files. Legacy
  remote-Agent sessions preserve their explicit provider-import behavior.
- Complete runtime packaging and bounded reconnect recovery avoid missing chunks,
  duplicate turns, stale approval cards and remote-to-local routing fallback.
- Remote project bindings are additive local project metadata. Existing local
  sessions and provider configuration are preserved. Full R2 and publication are
  not implied.
- An SSH bootstrap already downloading/installing has no mid-step cancellation
  interface yet. Closing prevents late registration and releases a returned forward,
  but does not undo or immediately interrupt an already-started remote installation.
