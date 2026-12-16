# ADR relay-session-management: Project workspaces, session creation and Host-authoritative archival over account relay

- Status: Accepted
- Date: 2026-12-16
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

The Android app mirrors Desktop's project → workspace → session hierarchy so a
phone can browse recent work without flattening every conversation. It also
needs the project actions Desktop offers: create a session under a project (or
one of its project workspaces), create a project workspace (a named git
worktree under `<project>/.pi/worktree/<name>`), and archive a session so it
disappears from every client.

An `account-device` connection is not an unrestricted controller. Its RACP
allowlist only grants a read-only session reader plus globally negotiated
`relayControl` features, and it never holds host paths or provider
configuration. Project workspace creation runs git on the Host, and archive
must be authoritative Host state rather than a renderer-local preference.
Extending relay management therefore changes a security boundary and requires
explicit capability negotiation, narrow operations and an ADR.

## Decision

1. **Add an optional `relayManage` capability.** A client offers it only with
   `relayControl: true`; the Host advertises it only when its operations expose
   both session archival and project workspaces. For an account device the
   negotiated value also requires the existing trusted control consent
   (`authorizeRelayControl` + current sharing/grant), and every operation
   rechecks that consent. A Host or client without the capability stays on the
   previous read/control surface; account devices remain `viewer` without
   control and cannot call management operations.
2. **Add narrow management operations with closed schemas.** All are
   `controller` operations under the `remote-host` profile:
   - `project/list` lists display-safe `ProjectSummary` rows only. Account
     devices need `relayManage`; registration and browsing remain unavailable
     over account relay.
   - `projectWorkspace/list`, `projectWorkspace/probe` and
     `projectWorkspace/branches` accept only `{ projectId }` plus optional
     `remote`/`refresh`, and return safe workspace metadata (`id`, `name`,
     `relativePath`, `branch`, `status`, optional `setupStatus`, timestamps),
     remotes/branches, or a probe result. Absolute Host paths and raw Git/Host
     messages never cross RACP.
   - `projectWorkspace/create` accepts only `{ projectId, name, sourceBranch,
     remote?, createBranch?, newBranch? }`. The Host resolves the project path,
     validates the project is local and runs git itself; the reply is the safe
     workspace view. The client never supplies a filesystem path.
   - `session/create` for an account device accepts exactly `{ projectId,
     workspaceId?, mode?, permissionMode? }`. Extra fields such as `title`,
     `providerId`, `modelId`, `thinkingLevel` or `isolated` are rejected. The
     Host resolves the project and verifies the workspace belongs to it and is
     active before creating the session; `permissionMode` defaults to `ask` and
     is still checked against `policy.remoteMaxPermissionMode`
     (`FORBIDDEN` above it). Creation publishes `session.created`.
   - `session/archive` is promoted from `owner` to `controller` for local
     sessions on the remote-host profile. Account devices need `relayManage`
     and a visible, non-archived local session. Native and remote sessions are
     refused; the Host adapter also refuses a session with an active turn,
     queued turns or runtime busy state (`CONFLICT`). Repeating the archive is
     idempotent. Success publishes `session.archived`.
3. **Make archival Host-authoritative in Rust host-core.** Schema v35 adds
   `sessions.archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))`,
   with an idempotent migration that backs up the v34 database. The new
   `session.archive` host RPC returns `{ session }` (or `SESSION_NOT_FOUND`).
   Session summaries expose `archived`, `projectId` and `workspaceName`; forks
   copy the project/workspace bindings but start unarchived. RACP `session/list`
   and the account visibility check exclude archived sessions, and the
   `session.archived` hub event tells subscribed clients and the Desktop
   renderer to refresh.
4. **Keep Host paths and raw failures on the Host.** Desktop's relay
   management adapter resolves every project id to its local project record,
   forwards `projectPath`/`workspaceId` only inside the Electron main ↔
   host-core RPC, validates workspace ownership/status before session creation,
   and maps Host error codes to stable RACP errors while preserving only
   `details.code` for phone-side localization. Raw Host messages, which may
   contain absolute paths, are not forwarded.
5. **Android uses the negotiated capability for its tree and actions.** The
   app opens on the sessions view (compact desktop-proportioned rows: small
   status tags, 14px title, 11px meta, 48dp touch height; attention first,
   recent batch, Hosts). A top-left `ListTree` control switches to an all-Host
   task view and the same control area returns to sessions. The tree groups
   project → workspace → session, is collapsible, shows the latest 10 sessions
   per group with “load more”, and exposes new session/new workspace on project
   headers and new session on active workspaces when management is available.
   Session rows expose archive; the phone maps `WORKSPACE_*`/`WORKTREE_*` codes
   to existing localized copy. Workspace creation probes the project, picks a
   remote/branch (optionally creating a branch), and calls
   `projectWorkspace/create`.

## Consequences

- Android gains the Desktop-like hierarchy, project actions and archival while
  the phone only sends ids and names; it never learns host paths, provider
  configuration or raw Host errors.
- Older Hosts or viewers without `relayManage` remain browsable but hide create
  and archive affordances (`mobile.manage.unavailable`); archived sessions on a
  supporting Host disappear from `session/list`, attach and history for every
  account device.
- Desktop hides Host-archived sessions in its sidebar/archive view without
  changing its renderer-local archive preference, and refreshes immediately
  after relay creation/archival.
- Database upgrade from v34 to v35 is additive with a pre-migration backup;
  downgrade compatibility follows the existing schema-version refusal rule.
- The security tests cover negotiation withdrawal, role checks, closed schemas,
  workspace ownership/status, busy/native/remote archive refusal, path
  stripping and error-code preservation; Host-core tests cover v34→v35
  migration, fresh/future schemas, idempotent archival and filtering.
