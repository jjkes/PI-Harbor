# Remote Agent Control Security Specification

- Status: Target specification; post-MVP
- Decision: D373 / ADR 0205, amended by D374 and D375
- Applies to: RACP-WS over the SSH tunnel and any later binding: RACP-HTTP,
  the reserved RACP-GRPC, and the Host link
- Does not weaken: local MCP, host-core, plugin, or provider-secret boundaries
- Does not cover: browser web access to the owner's own desktop interface
  (ADR 0342), specified in [03-web-access-security.md](03-web-access-security.md)

## 1. Security goals

Remote control MUST provide:

1. authenticated user and device identity;
2. authorization scoped to tenant, Host, project, Session, operation, and role;
3. confidentiality and integrity in transit;
4. no direct network access to Rust host-core;
5. host-owned permission and workspace enforcement;
6. revocation and auditability;
7. bounded resource use and safe disconnect behavior;
8. no replay of a completed or previously admitted mutation; and
9. a remote permission ceiling, so a remote controller cannot turn a session
   into unattended execution.

The security design assumes that an Agent can be prompt-injected. A prompt,
tool result, attachment, or model output is untrusted data and MUST NOT grant
an authority that the authenticated principal does not already have.

## 2. Trust zones

```text
┌──────────────────────┐       HTTPS/WSS        ┌─────────────────────┐
│ Remote Client        │ ──────────────────────▶ │ Remote Gateway      │
│ browser/native/CLI   │                         │ identity + routing  │
└──────────────────────┘                         └──────────┬──────────┘
                                                           │ outbound mTLS
                                                           │ Host link
                                                           ▼
                                               ┌─────────────────────────┐
                                               │ Agent Host               │
                                               │ session + policy owner   │
                                               ├──────────┬──────────────┤
                                               │ pi       │ Rust host    │
                                               │ sidecar  │ core         │
                                               └──────────┴──────────────┘
```

| Zone | Trust assumption | Required boundary |
|---|---|---|
| Remote Client | Authenticated but UI and prompt data are untrusted | Scoped session or bearer credential; no secret authority by default |
| Gateway | User-hosted relay, routable and exposed | Authn, authz, rate limits, audit, transient buffers only, no raw host RPC |
| Agent Host | Trusted local authority beside the workspace | mTLS/device identity, signed route context, host policy, remote permission ceiling |
| Node sidecar | Agent runtime, not policy owner | Main/Host proxy allowlist |
| Rust host-core | Workspace, storage, tool, permission, and secret authority | stdio only; no public listener |

## 3. Identity and enrollment

### 3.1 Client to Gateway

The production Gateway MUST validate an established identity before routing.
D385 excludes project-operated identity and account services. In the SSH and
Gateway profiles, the client holds a device token issued by the user's own
Host at pairing (§3.4). A self-hosted Gateway validates that token's Host ID,
expiry and revocation state before routing. Neither profile uses account
refresh tokens. OIDC federation and the pi-backend account service remain
out of scope.

#### Separate profile: self-hosted account relay

[ADR 0354](../../adr/0354-account-relay-control-consent.md) permits account
access and refresh tokens for the user's own relay. They authenticate account
operations only. The relay is trusted to enforce account isolation and match a
code to the correct controller. It sees the code; a malicious relay could
substitute a pending identity. The code is not an end-to-end key, a Host
credential or proof of peer identity independent of the relay.

The self-hosted relay's separate operator console is disabled unless
`RELAY_ADMIN_SECRET` is configured. It admits exactly one administrator account,
`RELAY_ADMIN_USERNAME` (default `admin`), with that secret as its password. The
HTML login form issues an eight-hour, in-memory session cookie with `HttpOnly`
and `SameSite=Strict`, plus `Secure` when the public relay URL uses HTTPS.
Restarting the relay revokes every form session and logout revokes the current
one. Existing HTTP Basic access uses the same user name and password. Login and
every state-changing form POST enforce the same-origin check; repeated bad
credentials are throttled by client IP without locking out a correct credential.
Only `RELAY_DEV=1` permits a narrow local exception: when both configured and
supplied hosts are loopback, `localhost`, `127.0.0.1` and `::1` may alias one
another only with the same scheme and port. A development browser that sends
`Origin: null` is accepted only when the configured public host and request Host
are both loopback. Production never trusts request `Host` or accepts these
aliases or a null Origin.
Activation codes remain one-time, expire after 24 hours, are displayed only once
and are stored only as hashes, never in audit records or logs. Their redirect
URLs carry only an opaque single-use handoff ID; the code itself waits in a
bounded, five-minute in-memory slot and is consumed by the first landing-page
read, so reloads, browser history and crafted code query parameters cannot
redisplay it.

- A controller displays six digits only inside an explicit pairing flow that
  the user starts. Sign-in, a pending account state, opening the account page,
  a Settings search result and a background refresh MUST NOT create or refresh
  a code. Android shows the code without scanning or code entry; Desktop can
  also act as controller. Only the target Desktop accepts local entry and
  confirmation. The relay MUST restrict codes to one account, expire them
  after five minutes, rate-limit creation and redemption, and reject reuse,
  self-redemption and stale controller sessions.
- A directed request is a short-lived, account-scoped rendezvous record, not a
  permission. It MUST name the initiator, the exact directed pair (controller
  device, Host device and Host ID), the account and ledger genesis, the phase
  and a deadline of at most five minutes, and only its two participants may
  read it. Its rows MUST NOT contain digits. Code creation and redemption MUST
  bind to that exact request and pair: a valid code issued for another pair or
  another controller MUST NOT authorize this one. Enforce one request per
  directed pair, one live code per controller, leading zeros, and one-time
  redemption checked atomically with expiry, cancellation and participant
  sessions. Declined, canceled and expired requests grant nothing, and a phone
  is never a target Host.
- Only a request that is still waiting or still holds a live code may be
  answered: the side that started it may cancel it and MUST NOT decline it, the
  invited side may decline it — including the Host a controller asked first,
  whose ready request may still be refused — and only the invited controller of
  a Host invitation may accept, and only while it waits. Once the Host redeems
  the code the request is confirming: neither side may accept, decline or cancel
  it, the code MUST NOT be redeemed again, and only the Host may report the
  completion or query the state. The report window is separate from the code's
  own five-minute life, runs for at least 60 seconds from redemption and never
  reopens redemption; while a request is confirming, the deadline it reports is
  that report deadline. A request whose report window closes without a report
  MUST NOT be reported as granted or as canceled: it expires, and the relay
  touches no grant.
- The device directory MUST stay inside the verified same-account ledger
  projection. A signed-in pending device reads only its own account's joined
  devices plus itself, deduplicated by device ID and excluding removed devices,
  and may name only an eligible joined Host; only a trusted, eligible Host may
  target a pending controller. Reject self, removed, blocked, wrong-account,
  changed-key and null-Host targets. The relay MUST NOT broaden the device
  listing, and clients MUST NOT expose keys, vault contents, project names,
  paths, session counts or another device's pending sign-in to an untrusted
  device.
- The unbound six-digit control code remains an explicit manual fallback for
  older clients and relays, entered on the target computer. A directed request
  MUST NOT silently downgrade to an unbound code. Stored grants, legacy
  descriptors and null Host IDs remain readable and are never promoted in
  place.
- The trusted target MUST verify device keys and ledger identity before
  granting control, and MUST revalidate the ledger, the selected identity and
  its own local Host at confirmation and before committing the grant. It may
  sign a new device admission without vault access and MUST NOT change existing
  vault rights. If admission succeeds and the local grant write fails, it MUST
  report the partial state and require a fresh confirmation instead of undoing
  independently valid ledger membership or inferring authorization. Neither
  that admission nor separate account-trust pairing grants control.
  A legacy signed descriptor with a null Host ID MUST NOT be upgraded in place.
- The local grant binds the account and genesis, target device and Host ID,
  and controller identity and keys. It MUST NOT apply in reverse, on another
  Host or after the controller is removed from the current ledger. It confers
  no SSH owner exemption, session access or transport by itself.
- Android MUST initiate routes only. For RACP both peers MUST enable sharing.
  For `purpose: "withdrawal"` only the sender may have sharing off. Both
  routes require Noise IK (`Noise_IK_25519_AESGCM_SHA256`) bound to account,
  device IDs and route ID. Peers MUST check the authenticated purpose against
  the route, verify static keys and ledger consistency, and the target MUST
  recheck the one-way grant. Loss of sharing, trust or authorization MUST end
  RACP access and subscriptions.
- Only allow access to currently visible, existing local sessions. The
  default `viewer` can list, attach, subscribe to session events, acknowledge
  and unsubscribe. [ADR 0356](../../adr/0356-relay-turn-controls-and-local-queue-review.md)
  permits `controller` plus `viewer` without a ceiling exemption only when a
  trusted Host callback verifies scope, current sharing, grant and policy
  readiness and the client explicitly opts in. Recheck on every mutation.
  Missing capabilities grant nothing; old peers remain read-only.
- Enforce the [account allowlist](../03-runtime/19-remote-agent-control-protocol.md#11-account-relay-session-reader):
  `relayText` permits plain text starts (`turnQueue` for queued admission)
  and, with `queueResume`, explicit resume. `relayStop` permits stopping only
  the exact active turn. Deny Host-wide subscriptions, server-initiated
  requests and writes outside this allowlist. Never automatically replay
  a mutation. SSH is unchanged.
- Desktop stores `ceiling` (default `ask`) and `localApprovalOnly` (default
  `false`, see [ADR remote-session-approvals](../../adr/remote-session-approvals.md))
  locally per trusted account, ledger genesis and local device. Only publish
  validated, atomically saved changes for the current identity. A missing file
  uses defaults; an unreadable or invalid file blocks access. RACP and Agent
  Host share the live ceiling. Changing `localApprovalOnly` closes account
  connections and requires fresh negotiation. Neither setting alone enables
  sharing or grants controller or approver rights.
- Under [ADR 0357](../../adr/0357-account-relay-decisions.md) and
  [ADR remote-session-approvals](../../adr/remote-session-approvals.md), only
  an authorized controller with explicit decision opt-in and a live Host check
  permitting decisions (`localApprovalOnly: false`) may gain `approver`.
  Require `relayApprovals` for approvals and `relayInputs` for answers.
  Missing, failed or stale checks MUST deny access. Bind each response to a
  still-pending, unexpired request in the exact visible local session and turn.
  Reject duplicates, wrong targets and unoffered actions. For tools accept an
  offered `allow-once` or `deny`, and `allow-session` only when the pending
  request lists it (Host policy allows remote session grants); tool responses
  never carry a `permissionMode`. For a plan or goal, permit `reject`, or
  `approve` only with an explicit `permissionMode` present in the pending
  request's `allowedPermissionModes` and not above `remoteMaxPermissionMode`;
  reject missing or unoffered modes and never infer a mode from a remote reply.
- Under [ADR remote-session-model-selection](../../adr/remote-session-model-selection.md),
  `model/list` and `session/configureModel` require the negotiated `relayModels`
  capability, current trusted control consent and (for writes) a visible local
  idle session. The catalog is display-safe: provider/model ids, aliases,
  thinking ladders and the effective `contextWindow` only, never credentials,
  endpoints, headers or secret flags. The phone derives context occupancy from
  the newest assistant message `usage` already present in snapshots and
  `item.completed` events; no new data fetch is added. Reject unknown models or
  thinking levels and any extra field such as `mode` or `permissionMode`; a
  model change never widens permissions or mode.
- Under [ADR remote-session-permission-selection](../../adr/remote-session-permission-selection.md),
  `session/configurePermission` requires the negotiated `relayPermissionMode`
  capability, current trusted control consent and a visible local session.
  Accept only `{ sessionId, permissionMode }`; the Host MUST reject a mode above
  `remoteMaxPermissionMode` with `FORBIDDEN` and never accept extra fields such
  as `mode`, `providerId` or `modelId`. The change updates only the durable
  session mode; a running turn keeps the ceiling pinned at admission, so the
  new mode applies to later admissions or the next turn; tool approvals stay
  local-only without a mode, and contract approvals require an explicit mode
  under [ADR remote-session-approvals](../../adr/remote-session-approvals.md).
- Under [ADR relay-session-management](../../adr/relay-session-management.md),
  `project/list`, `projectWorkspace/*`, `session/create` and `session/archive`
  require the negotiated `relayManage` capability and current trusted control
  consent; each operation rechecks consent and the role check. Accept only the
  closed account-relay schemas: project id, workspace id, name and branch names
  — never a filesystem path, provider/model choice, title, isolated flag or
  arbitrary field. The Host resolves project paths, verifies the workspace
  belongs to that local project and is active before creating a session
  (`CONFLICT` `WORKSPACE_NOT_READY` otherwise), and runs git itself for
  workspace creation. `session/create` defaults to `ask` and enforces
  `remoteMaxPermissionMode`; workspace creation requires `newBranch` when
  `createBranch` is true. `session/archive` accepts only visible, non-archived
  local sessions and refuses busy sessions with an active/queued turn
  (`CONFLICT`); `native-pi:`/`remote:` ids are refused (`FORBIDDEN`), and repeat
  archive is idempotent. Host paths and raw Host/Git messages MUST NOT cross
  RACP; only a stable `details.code` may identify a failure. Archived sessions
  are excluded from `session/list`, attach and every account visibility check.
  RACP and Desktop refresh on `session.archived`, so one device archives and
  every client hides the session.
- Under [ADR relay-team-mode](../../adr/relay-team-mode.md), `session/team` and
  `session/configureTeam` require the negotiated `relayTeam` capability, which
  is offered only with `relayManage` and current trusted control consent for
  account devices. Every call rechecks consent and requires a visible local,
  non-archived session; `native-pi:`/`remote:` ids are refused. Accept only
  `{ sessionId }` for reads and exactly `{ sessionId, expectedRevision, enabled }`
  for switches. The reply carries only the bounded Team roster and revision
  (`sessionId`, `enabled`, optional gates, member agent/model/tools/thinking
  metadata, `revision`); definitions, prompts, filesystem paths and raw Host
  messages MUST NOT cross RACP, and only a stable `details.code` may identify
  a failure. A switch changes only Team mode (optimistic revision, stale
  returns `CONFLICT`), never permission mode, model selection or the ceiling;
  Desktop re-applies the stored roster to a live runtime for the next `Task`.
  Roster editing stays Desktop-only.
- Under [ADR remote-approval-parity](../../adr/remote-approval-parity.md), an
  Android submission needs only the user's tap on the offered decision button.
  The phone MUST NOT require a system device credential or biometric prompt and
  MUST NOT pre-check the lock-screen or device environment. A change in
  connection, target or authority before submission MUST still prevent it.
  Never cache a decision or retry a lost response. Refresh pending state instead.
- For relay work the canonical subject `relay:<accountId>:<deviceId>` already
  identifies the account and controlling device. Only Desktop Main at admission
  may supply `relayScope = SHA256(JSON.stringify([genesisHash,localDeviceId]))`
  from the verified ledger genesis and receiving device. This is a binding,
  not a credential. Do not accept it from a client, infer it on restore or
  substitute the rotating ledger head. Scope alone grants no access.
- Require the exact subject and scope for delivery, withdrawal, Host sharing
  shutdown and verified removal. Missing legacy bindings or mismatches MUST
  NOT be repaired, dispatched or canceled by a different ledger or target,
  even when both IDs recur. Non-relay local, direct and SSH admissions do not
  require a relay binding.
- For queued starts and promoted steering, check identity, verified ledger
  head, scope, sharing, relay readiness and controller grant again after the
  durable claim and before dispatch. Missing evidence or link loss defers
  delivery; it is not revocation. A pre-dispatch deferral releases the claim
  in place. An unresolved claim blocks replay and cancellation. Never expose
  queue subjects, scope, tokens or raw identity evidence to clients in queue
  summaries, events or errors. See [ADR 0355](../../adr/0355-scoped-queue-delivery-claims.md).
- Only the local operator may dismiss an unresolved or legacy entry after
  review and a second confirmation. Recheck the session, turn, review kind
  and absence of in-flight delivery. Never expose that operation over RACP.
  Dismissal neither resends input nor stops running work or releases a hold.
- On sharing disable or sign-out, persist a pending `bye` per target. Retry
  the same `withdrawalId` until a matching `bye.ack` from that peer, including
  before handing a new ordinary transport to RACP. Pending withdrawals and
  receipts are scoped by account, genesis and local device.
- A withdrawal-only route MUST never reach RACP. Accept one authenticated
  `bye`, then close after `bye.ack`; reject RACP frames. For either route,
  derive the sender from the authenticated peer. Acknowledge a new ID only
  after durable cancellation of matching queued turns and persistence
  of the receipt. Failure means no ACK. A retained duplicate gets the same
  ACK without canceling later work. Presence alone is not a withdrawal.
  RC-14: a matching unresolved claim MUST NOT receive `bye.ack`. Neither
  `bye` nor disabling Host sharing aborts running work. Only verified device
  removal in the same scope also aborts that device's exact running turns.

#### Gateway authentication profiles

Because a browser cannot set request headers on the `WebSocket` and
`EventSource` APIs, the Gateway offers two authentication profiles:

- **Header profile** for non-browser clients: the access token is sent in the
  `Authorization` header of every request and of the WebSocket upgrade.
- **Cookie profile** for browser clients: after device pairing the self-hosted Gateway or the Host issues an
  `HttpOnly`, `Secure`, `SameSite=Lax` or stricter session cookie; the
  WebSocket upgrade and the SSE request are authorized by that cookie plus the
  per-tenant Origin allowlist, and every mutation carries a CSRF token issued
  with the session. A browser client MAY instead stream events through `fetch`
  with the header profile.

In both profiles access tokens MUST NOT be placed in query strings, WebSocket
URLs, SSE URLs, attachment names, or event payloads. Bearer-only APIs still
validate Origin for browser requests.

The Gateway and the cookie profile belong to the unscheduled Gateway and
browser milestones (D375). The first remote topology uses the header profile
with a device token obtained through the SSH bootstrap pairing in §3.4.

For the first trusted-device prototype, a one-time pairing code MAY bootstrap
the identity link. It MUST be short-lived, single-use, displayed out of band,
and exchanged over TLS. A pairing code MUST NOT become a long-lived API token.

### 3.2 Agent Host to Gateway

The Agent Host MUST open the production connection outbound. The Host link
uses mutual TLS with a per-host identity certificate or an equivalent signed
device credential.

- Enrollment credentials are one-time and expire after the enrollment window.
- Host credentials are scoped to one tenant and Host identity.
- The Gateway rejects a certificate or device credential after revocation.
- Credentials rotate without exposing provider secrets to the Gateway.
- The Host rejects a Gateway connection whose server identity is not pinned to
  the configured product trust roots.
- The Host never accepts an unauthenticated inbound control socket.
- The Host link authenticates the Gateway only. User authority on a relayed
  connection comes solely from the per-connection route context in §3.3.

Direct LAN or development connections still use TLS and an expiring device
token. Plain `ws://`, plain HTTP, and static shared tokens in URLs are not
supported.

### 3.3 Host capability context

After the Gateway authenticates a user, it issues a short-lived signed route
context for each logical client connection:

```ts
type HostRouteContext = {
  tenantId: string
  hostId: string
  subject: string
  clientConnectionId: string
  sessionScopes: string[]
  roles: string[]
  issuedAt: string
  expiresAt: string
  tokenId: string
}
```

The Agent Host verifies the signature, audience, Host id, expiry, and session
scope before executing any mutation. The Gateway's transport connection is not
itself authorization for a session, and a route context for one
`clientConnectionId` cannot be replayed on another.

### 3.4 SSH bootstrap pairing (first remote topology)

The desktop bootstraps a `pi-host` on a remote machine over the user's own
SSH session (`02-architecture/05-remote-agent-control.md` §5.2). The trust
argument is that an SSH login already proves shell access to that machine;
pairing only binds a desktop device to the Host it started.

- The pairing token is generated by the Host at start, is single-use, expires
  within the bootstrap window, and travels only over the SSH channel; it is
  never written to a world-readable file or a URL.
- The desktop exchanges it once, over the forwarded loopback port, for a
  device token that it stores in its secure storage; the Host records the
  device as `owner` of that Host.
- The Host binds loopback only and accepts a device token only from a
  loopback peer; a non-loopback bind requires TLS and the same device token.
- Resolve the same-version published target and trusted release SHA-256 over
  HTTPS. Prefer remote download; only `download-failed` permits one bounded
  Desktop download, local verification and SSH upload of the same artifact.
  Authentication, integrity and version failures MUST NOT authorize fallback.
  Remote verification precedes extraction/install on either path. This limited
  executable-upload exception amends the original prohibition under
  [ADR 0326](../../adr/0326-verified-ssh-host-installation.md); it does not permit
  arbitrary executable uploads or bypass SSH host-key checks. SHA-256 is relative
  to the trusted release, not an independent signature-verification scheme.
- New bundles include native Node >=22 and `SHA256SUMS`. Stage privately, reject
  unsafe manifest entries and special files, verify installed files, and switch
  content-addressed `current` atomically under deployment/install locks. Reuse
  requires an external receipt matching version, archive digest and manifest
  digest plus read-only file verification; version equality alone is insufficient.
  System Node and remote GitHub access are not required for new bundles, but
  supported Linux ABI, POSIX/hash/archive tools and Linux `flock` still are.
- Daily readiness MUST NOT reinstall, re-pair or reset credentials — unless the
  running Host cannot serve this desktop release at all, which triggers the
  version realignment below. Validate loopback readiness/version and saved Host
  ID before forwarding, then validate the RACP identity. A legacy descriptor
  without Host ID remains readable.
- One version realignment per desktop release per host MAY re-run that same
  verified bootstrap from the stored SSH descriptor and the encrypted login
  password ([ADR 0327](../../adr/0327-remote-host-version-realignment.md)). The
  secret is read only from the encrypted record, is never returned to the
  renderer and never logged, a password host whose stored secret is gone is never
  replayed, a failed attempt waits out a cooldown before the next automatic try,
  and an explicit user reconnect may retry immediately. The artifact trust path
  is unchanged: same release, same published SHA-256, same remote verification.
- Revoking the device token on the Host, or removing the Host from the
  desktop, ends the pairing; a new pairing needs a new SSH bootstrap.
- Provider configuration is copied only after explicit selection and consent,
  over SSH stdin as Host-local configuration; it never crosses RACP.

**SSH credential handling (ADR 0293).** The desktop MAY hold the SSH login
password for a host the user paired that way, under these rules:

- The password is supplied by the user in Settings, is passed to the system
  `ssh` client through OpenSSH's askpass helper, and is never an `ssh`
  argument, an environment variable value, or part of a URL.
- Credential material exists on disk only inside a `0700` directory as a `0600`
  file, only while an `ssh` child can still prompt for it, and is removed on
  every path including a failed forward and `dispose`.
- It is persisted at rest only through the same OS-keychain encryption the
  device token uses, and a password that cannot be decrypted costs the secret
  rather than the paired host.
- The renderer never receives it: `RemoteHostSummary` and
  `RemoteHostSshMetadata` carry no secret field.
- A password containing a line break cannot survive the askpass round trip and
  is rejected before any remote command runs. Windows OpenSSH cannot execute
  the helper and is refused with a remedy instead.
- Password mode is exclusive: `PubkeyAuthentication=no` and
  `NumberOfPasswordPrompts=1`. Default identities are not tried, because an
  encrypted local key would consume the single askpass answer as a passphrase.
  A user with both a key and a password picks key mode.

### 3.5 Explicit provider import for the experimental MVP

- Only SSH-managed hosts offer copy. The renderer sends provider IDs and an
  explicit default-model choice, never credentials. Selection and consent start
  empty; changing selection invalidates consent.
- Main and Host validate the versioned payload, at most 32 providers and 1 MiB.
  OAuth, plugin-owned, CLI/local providers, local-only endpoint URLs, and reserved
  credential headers are excluded. Only selected eligible secrets are read.
- `pi-host provider-import` reads stdin and connects to the running Host's private
  `pi-host/admin.sock` (0600 inside owner-only 0700 directories). It never opens
  SQLite or starts a second host-core. An ownership lock also guards stale-socket
  recovery; connections, response sizes, import concurrency, and deadlines are bounded.
- The socket exposes one operation, not arbitrary host-core RPC. Import failures
  return sanitized codes; payloads, credentials and remote stderr are not logged or
  echoed. Model/header overrides, including zero values, retain their meaning.
- Import is additive: identical copies reuse the created ID, changed input creates
  a new row, and remotely modified/deleted rows are not overwritten. A private
  bounded receipt journal stores digests, not raw settings or keys. Uncertain
  creation returns `import_incomplete` on retry instead of risking a duplicate.
- Provider state remains owned by Rust host-core and uses existing provider and
  secret storage. No database schema or RACP credential surface is added.

### 3.6 Local-Agent remote workspace tools

For locally owned remote projects, all provider configuration and model requests
remain on Desktop. Provider import is a legacy remote-Agent operation and is not
used by this project workflow. The owner-only workspace tool service accepts no
provider or credential fields and has no provider, project or session mutation
endpoint. Local host-core first applies its existing permissions and admission;
Main then sends the admitted tool request to the selected paired Host. The Host
canonicalizes the root and reuses its pure tool runner with external paths denied.
A disconnected or unsupported Host cannot redirect execution onto Desktop.

Device/session namespace isolation prevents cross-device cancellation and tool
identity collisions. Connection disposal aborts active calls; invalid or late
responses remain errors. There is no automatic mutation retry or reconnect replay.
Remote paths never reach local attachment hydration, local instruction filesystem
resolution or mutation realpath probes. Trusted extensions still register local
model providers. Their implicit workspace `pi.exec` is rejected for a remote root;
local provider helpers must explicitly supply a local working directory.

Root repository instructions are returned by owner-only `workspace/files`
`operation: "instructions"`, bounded to 32 KiB of UTF-8 file content plus an
explicit truncation notice. Selection is root-only in recognized-name precedence,
and a symlink escaping the root is skipped. Desktop validates the response and
merges it after local global defaults; remote HOME defaults and nested directory
traversal are excluded. Instruction text is untrusted repository data, not a grant
of tool, filesystem or credential authority.

Loss of a Write/Edit/Bash transport reply yields the Desktop-side
`REMOTE_MUTATION_OUTCOME_UNKNOWN` error with `retriable: false`, not an automatic
retry or a rollback claim. Readiness for browse/files does not replay tools.
Remote picker and Settings errors use allowlisted localized categories rather
than raw SSH stderr, tokens, password/private-key paths or forwarded URLs.

## 4. Authorization model

### 4.1 Role matrix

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

Role checks are necessary but not sufficient. The Host MUST additionally check:

- the Session belongs to the requested tenant and Host;
- the principal is allowed to use the Session's project;
- the operation is legal in the Session state;
- the durable permission/mode policy allows the proposed action;
- the remote permission ceiling has been applied to the turn; and
- the request's expected revision and idempotency key are valid.

### 4.2 No privilege escalation through protocol fields

The following client fields are advisory only or forbidden:

- `permissionMode` cannot upgrade a durable Session policy; the only accepted
  permission-mode field is the explicit selection on a Plan/Goal `approve`,
  and it is validated against `allowedPermissionModes`;
- `admission: "queue"` cannot bypass single-turn execution; it only places a
  bounded entry in the Host queue, cancelable until claimed for delivery;
- `workspaceRoot` cannot replace a Host-owned project binding;
- `toolName` cannot select a tool outside the Host catalog;
- `confirm` cannot replace an approval request or create an approval result;
- `providerApiKey`, secret values, and secret references cannot be supplied in
  a turn payload; and
- a client cannot claim another `principal`, `agentName`, `connectionId`, or
  `clientConnectionId`.

For legacy remote-Agent sessions, the Host chooses the effective model/provider
configuration from its own session and provider state. Locally owned remote
projects instead execute their model transport on Desktop (§3.6). Neither path
turns RACP into a credential relay.

### 4.3 Remote permission ceiling

A turn started by a remote principal runs under the lower of the Session's
durable permission mode and the Host's configured `remoteMaxPermissionMode`,
ordered `ask` < `accept-edits` < `auto`. The default ceiling is `ask`. The
Host operator may raise it; a principal may exceed it only when the principal
holds `approver` and Host policy allows approvers to use the session's own
mode. The applied value is reported as `effectivePermissionMode` and never
changes the durable session mode.

The ceiling applies to Gateway-routed principals. A desktop device paired
through the SSH bootstrap (§3.4) holds `owner` on that Host and is exempt:
an SSH login already grants shell access to the machine, so a ceiling would
withhold nothing. Its turns report the session's own mode as
`effectivePermissionMode`. The Host policy `applyCeilingToPairedDevices`
(default off) re-applies the ceiling to paired devices for an operator who
wants every remote turn to start at `ask`.

For a non-exempt principal authorized to create or configure a Session, the
Host MUST reject an explicit `permissionMode` above `remoteMaxPermissionMode`
with `FORBIDDEN` rather than silently lowering it. If omitted, `session/create`
uses the lower of the Host default and the ceiling; `session/configure` leaves
the durable mode unchanged. The SSH exemption above still applies. Account
relay principals cannot call `session/configure`. They may call `session/create`
only with negotiated `relayManage`, the closed schema and current control
consent, still bounded by the same ceiling; permission changes remain on the
narrow `session/configurePermission` operation requiring `relayPermissionMode`
plus current control consent. Team mode is switched only through
`session/configureTeam`, which requires the narrower `relayTeam` subset of
`relayManage` plus current control consent and cannot change permissions, mode
or model selection.

`allow-session` is offered to a remote approver only when Host policy allows
remote session grants; otherwise the request's `allowedDecisions` omit it. A
session grant made remotely is the same by-tool-name grant as a local one
(frozen decision 18) and ends with the Session. The Desktop Host enables this
policy for authorized approvers; the headless Host keeps its existing policy.
Under
[ADR remote-approval-parity](../../adr/remote-approval-parity.md), the Android
app submits the chosen decision directly from the authenticated control link
with no OS device-credential or biometric prompt and no lock-screen check.

## 5. Network and transport protections

### 5.1 TLS

- Public HTTP, SSE, and WebSocket endpoints MUST use TLS 1.2 or newer; TLS
  1.3 is preferred. A reserved gRPC binding inherits the same rule.
- A `pi-host` bound to loopback and reached through an SSH port forward MAY
  accept plain `ws://` when both the bind address and the peer address are
  loopback and a valid device token is presented; the SSH channel provides
  confidentiality, matching the loopback rule of ADR 0203. Any non-loopback
  bind requires TLS.
- The production Host link MUST use mutual TLS or an equivalent device-bound
  authenticated channel.
- Certificate validation MUST include hostname or service identity validation;
  disabling verification is not a development shortcut supported by the
  product.
- WebSocket upgrade credentials, header or cookie, are validated before
  accepting the connection.

### 5.2 Origin and cross-site controls

- The Gateway maintains an explicit browser Origin allowlist per tenant and
  checks it on every WebSocket upgrade and SSE request from a browser.
- Local-only endpoints bind loopback and validate loopback Origin as required
  by ADR 0203.
- Cookie-profile sessions use `SameSite` protection and a CSRF token on every
  mutation, including mutations sent over an already-open WebSocket.
- A bearer token in a URL is always rejected.
- CORS exposes only the required methods, headers, and response types.

### 5.3 Request binding and replay protection

Every mutation carries a principal-bound idempotency key. The Host stores the
key and result for at least the active turn lifetime and rejects reuse with
different payload bytes. A Gateway retry MUST preserve the key and trace
context.

Requests with an expired route context, stale session revision, or revoked
connection fail before they reach the Agent runtime.

## 6. Workspace, file, and attachment security

1. Legacy remote-Agent requests identify a Session. The owner-only local-Agent
   workspace service identifies an owner-selected root and revalidates it (§3.6).
2. The Host resolves every tool path against that Session's durable project or
   scratch root.
3. Remote clients send attachment bytes or opaque attachment ids, never local
   absolute paths or `file://` URLs.
4. The Host validates declared size, actual size, MIME policy, SHA-256, and
   expiration before a turn can reference an attachment.
5. Attachment storage is private to the owning tenant, Host, and Session.
6. Uploads are not executable and are not automatically added to a tool root.
7. Gateway URL fetches are not accepted as an attachment source, preventing
   SSRF through a remote-control request.
8. Workspace reads and writes continue to use the current host sandbox,
   ignore rules, path checks, and permission policy.
9. Behind a Gateway the upload target is served by the Gateway. The Gateway
   enforces only the size bound, relays the bytes to the Host in bounded
   chunks, deletes its copy when `attachment/complete` succeeds or the upload
   expires, and never inspects, persists, or serves those bytes elsewhere.

## 7. Tool and approval security

Remote control MUST use the existing host-owned tool execution path. It MUST
NOT expose:

- raw `host.proxy` calls;
- raw Rust host-core methods;
- generic Electron IPC invocation;
- provider secret get/set/delete methods;
- arbitrary process spawning; or
- a remote equivalent of a disabled permission mode.

Approval requests contain a bounded, redacted summary. The client submits a
decision for a live request; it does not submit a tool invocation to be
executed after approval. The decision vocabulary is the local one:
`allow-once`, `allow-session`, and `deny` for tools; `approve` with an
explicit permission mode, or `reject`, for Plan and Goal contracts. The Host
verifies request id, Session id, turn id, principal role, expiry, allowed
decision, permission-mode selection, and current state in one operation.

Pending requests are Host state. Rust host-core keeps the pending permission
table; the Agent Host reads it through `permissions.pending`
so a late-attaching client receives open requests. That read is redacted the
same way as the request event and never returns tool arguments beyond the
bounded preview.

Approval lifetime is Host policy. Local desktop permission requests have no
automatic deadline and remain pending until a decision, cancellation, or
shutdown. While a remote subscriber is attached, the remote approval record
defaults to 30 minutes (D375); the operator may shorten or lengthen that
bounded remote lifetime, and a client disconnect never extends it.

An approval response that arrives after disconnect, expiry, abort, crash, or
turn completion is a no-op or a structured stale/expired error. It never
restarts the turn. The first valid decision wins across local and remote
clients; later valid responses receive the stored result.

A remote session's catalog contains the remote Host's tools plus the tools
the paired desktop advertised for relay: its user-configured MCP servers and
plugin tools that do not require the session workspace. A relayed tool
executes on the desktop under the desktop's own plugin permissions and
confirmation rules, never on the Host and never against the remote workspace;
the Host's permission decision precedes the relay request, the Host sends only
the Agent's arguments and never a secret, and a lost relay connection fails
the tool without interrupting the turn. Provider secrets never cross RACP in
either direction; the remote Host's providers are configured over the SSH
bootstrap channel (§3.4).

A session terminal is a shell on the Host machine running as the `pi-host`
user with the session root as its working directory. Only the SSH-paired
owner device or a principal holding the explicit `terminal` scope may open
one; Gateway-routed principals need that scope from policy. Terminal output
is ephemeral and recoverable only from the terminal's bounded replay ring.

## 8. Gateway and tenant isolation

The Gateway milestone is unscheduled (D375). These rules bind when it is
scheduled and are retained so the contract does not drift.

- Every route is keyed by `(tenantId, hostId, sessionId)`.
- A user-local deployment has exactly one tenant, the Host itself; PI never
  operates a shared Gateway (D385).
- The first deployment is single-tenant. Routes already carry `tenantId` so a
  second tenant is an operational change, not a protocol change; cross-tenant
  isolation tests run once a multi-tenant harness exists.
- A client cannot enumerate Host or Session ids outside its signed scope.
- Gateway caches contain opaque ids and routing metadata, not provider secrets.
- A Host reconnect replaces the old connection only after identity and tenant
  match; stale links are closed.
- A tenant's rate limits and event queues are independent of other tenants.
- Logs and metrics carry tenant/host/session identifiers only where the
  retention policy permits; prompt and tool content is excluded by default.

## 9. Abuse controls and resource bounds

The Gateway and Host enforce the lower of their configured limits:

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

Rate-limit responses include a retry hint but never disclose another tenant's
quota. Slow clients lose ephemeral events first and are disconnected with a
resumable cursor before a durable event is lost. The Host never blocks the
Agent turn indefinitely on a remote client that stopped reading.

## 10. Audit and observability

Every remote control mutation produces a structured audit record containing:

- `traceId`, `connectionId`, `clientConnectionId`, `principal`, `tenantId`,
  `hostId`;
- Session and turn ids;
- operation and outcome, including the admission mode and
  `effectivePermissionMode` of a started turn;
- authorization decision and role;
- idempotency key hash, not the raw key;
- event epoch and sequence range, when applicable; and
- error code, or approval decision with the selected permission mode.

Audit records MUST NOT contain provider credentials, raw prompt text, raw tool
arguments, raw tool output, attachment bytes, or approval secrets by default.
The runtime logger may record bounded redacted summaries under the existing
redaction policy.

Metrics SHOULD cover connection count, reconnects, authentication failures,
authorization failures, event lag, replay/resync counts, epoch changes, queue
depth, turn admission latency, approval latency, queue drops, and Host
availability.

Trace propagation uses W3C `traceparent` where the selected transport supports
it. A Gateway MUST preserve the trace id across the Host link.

## 11. Revocation and incident response

The Gateway MUST be able to revoke:

- a user session;
- a Host device;
- a client connection;
- a Session membership; and
- a pending attachment or upload target.

Revocation closes active connections, prevents new mutations, cancels queued
turns still cancelable in the revoked scope, and leaves the Agent Host's local turn
policy unchanged. A running turn is interrupted only when the revoked scope or
incident policy explicitly requires it; revocation must not silently replay or
roll back a completed turn.

Provider credential rotation remains an Agent Host operation. Remote clients
cannot use the control protocol to export, test, or replace a secret unless a
separate, explicitly specified credential-management capability is added.

## 12. Security acceptance gates

1. Plain HTTP and `ws://` are rejected outside an explicitly isolated local
   test harness.
2. Rust host-core has no public listener and cannot be addressed by a remote
   client.
3. A viewer cannot start a turn or resolve an approval.
4. A controller cannot select an unauthorized Session, workspace, tool, model,
   permission mode, or provider secret.
5. A prompt-injected tool result cannot change the authenticated principal or
   role.
6. Duplicate mutation keys cannot create duplicate turns or approvals.
7. An expired/revoked credential cannot resume a connection or upload bytes.
8. Cross-tenant Host, Session, event, attachment, and audit access is denied
   once a multi-tenant harness exists.
9. Event replay never crosses a Session or principal scope.
10. Gateway and Host logs contain no provider secrets or unredacted tool data.
11. Slow clients cannot exhaust Host memory or stall an Agent turn.
12. Host crash, Gateway reconnect, and client reconnect do not replay an
    already-admitted execution.
13. A remote-initiated turn never reports an `effectivePermissionMode` above
    the configured ceiling, and `allow-session` is absent unless policy
    allows it.
14. Browser WebSocket and SSE connections succeed only on the cookie profile
    with Origin and CSRF checks, or on the header profile through `fetch`;
    URL tokens fail in both. Applies when the browser milestone is scheduled.
15. A relayed server-initiated approval request is answered exactly once, and
    the answer reaches only the Host that raised it. Applies when the Gateway
    milestone is scheduled.
16. A `pi-host` bound to loopback accepts only loopback peers with a valid
    device token; a non-loopback bind without TLS fails to start.
17. A pairing token is single-use, arrives only over the SSH channel, and
    cannot be exchanged twice or from a non-loopback peer.
18. A remote session exposes only the remote Host's tool catalog; desktop
    plugin tools and desktop MCP servers never execute against a remote
    workspace, and provider secrets never cross RACP.
19. A relayed tool never executes on the Host and never receives a Host
    secret; the Host's approval precedes the relay request; a lost relay
    connection fails the tool without interrupting the turn.
20. A session terminal opens only for the SSH-paired owner or a principal
    with the `terminal` scope, with its working directory inside the session
    root.
    root.
21. An SSH login password is supplied only by the user, reaches `ssh` only
    through the askpass helper, is stored only encrypted, and never appears in
    a process argument list, the renderer, or a log line.
## 13. Amendment history

D374 (2026-09-10) added the browser cookie/header authentication profiles,
the two accepted identity sources, the remote permission ceiling, the local
decision vocabulary, the remote approval lifetime policy, the Host link and
Gateway attachment relay rules, the single-tenant-first clause, and gates
13–15.

D375 (2026-09-10) added the SSH bootstrap pairing (§3.4), the loopback rule
for `pi-host` behind an SSH port forward, the ceiling exemption for
SSH-paired owner devices, the remote tool-catalog and provider-configuration
rules, gates 16–18, and marked the Gateway and cookie-profile clauses as
belonging to unscheduled milestones.

The D375 design-gate answers, recorded the same day, fixed the identity
source to the PI account service, the GitHub Releases download for
`pi-host`, the relay and terminal rules with gates 19–20, the 30-minute
remote approval lifetime, and the `applyCeilingToPairedDevices` policy.

D385 (2026-09-10) withdrew the first-party identity source: remote control
is user-local by construction, every credential is issued by the user's own
Host, and any Gateway is self-hosted and admits clients with those device
credentials.

D454 (2026-09-19) added SSH password authentication for the bootstrap (§3.4,
ADR 0293): the credential-handling rules above and gate 21. It relaxes
`BatchMode=yes` for a password target only, with `NumberOfPasswordPrompts=1`
and `PubkeyAuthentication=no`, and keeps a key or agent as the default path.
