# ADR remote-session-permission-selection: Narrow permission selection over RACP

- Status: Accepted
- Date: 2026-12-16
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

The Android conversation screen needs a permission-mode selector alongside its
model and thinking controls. RACP's remote-host profile already exposes
`session/configure` for controllers, but account devices are limited to a
read-only allowlist plus explicitly negotiated relay capabilities, and the
security model requires the Host to enforce `remoteMaxPermissionMode` on every
remote permission change. Reusing `session/configure` for account devices would
also expose mode, model and thinking changes through one broad operation.

## Decision

1. **Advertise an optional `relayPermissionMode` capability.** A client opts in
   only with `relayControl`; the Host advertises it only when it implements the
   narrow permission port. Account devices receive it only through the existing
   live control consent check; omitting it on either peer leaves the permission
   selector read-only.
2. **Add one narrow RACP operation.** `session/configurePermission` (controller,
   mutation) accepts only `{ sessionId, permissionMode }`. For account devices it
   requires a visible local session and current relay control consent, and the
   Host validates the requested mode against `policy.remoteMaxPermissionMode`
   before calling the Host port. A mode above the ceiling returns `FORBIDDEN`
   with `PERMISSION_MODE_ABOVE_CEILING`; extra fields such as `mode`,
   `providerId` or `modelId` are rejected by the closed schema.
3. **Keep permission changes narrow and safe during a turn.** The Host adapters
   change only the permission mode and publish `session.changed`; plan-gated
   changes still return `CONFLICT`. A running turn keeps the effective ceiling
   pinned at admission, so the new session mode applies to later admissions or
   the next turn and can never widen the active turn retrospectively. Model and
   thinking changes stay idle-only. The operation never changes the session
  mode, model or thinking level. Tool approvals keep their local decision path:
  `approval/respond` still rejects caller-selected `permissionMode` for tools.
  Plan/goal approval requires an explicit offered mode within the Host ceiling
  under [remote-session-approvals](remote-session-approvals.md).
4. **Reuse existing usage evidence for the context readout.** `model/list`
   gains the effective `contextWindow` in tokens (still display-safe, bounded).
   The phone computes context occupancy from the newest assistant message
   `usage` already present in the snapshot and `item.completed` frames, falling
   back to 128k when no catalog window is available. No new usage operation or
   extra content fetch is introduced.

## Consequences

- Android manages model, thinking and permission selection in one half-screen
  settings menu opened by a left swipe or the header settings button; the
  permission choices are limited to the Host ceiling and remain usable while a
  turn runs. Context usage is a circular progress ring beside the composer with
  a breakdown sheet.
- An older Host or viewer remains read-only: the permission menu shows all
  three modes with those above the Host ceiling disabled; model/thinking/context
  controls degrade as before.
- The trust boundary is unchanged: the Host re-checks consent and ceiling on
  every write, and a phone can never select a mode above the Host policy.
- Persisted session permission modes continue to use the existing host-core
  configuration path; no schema migration is required.

## Alternatives

- **Expose `session/configure` to account devices.** Rejected: it carries mode,
  model and thinking changes in one operation and would widen the relay control
  surface. A closed `session/configurePermission` keeps the boundary explicit.
- **Let the phone clamp without Host enforcement.** Rejected: the Host is the
  authority for `remoteMaxPermissionMode`; a client-side clamp alone would
  trust the controller.
- **Add a dedicated context-usage RACP operation.** Rejected: messages already
  carry provider-reported `usage`, and the catalog already carries model
  metadata; only `contextWindow` needed to be added.

## Validation

- `packages/racp/src/account-control.test.ts` covers `relayPermissionMode`
  negotiation, consent withdrawal, ceiling rejection and schema validation.
- `apps/pi-host/src/host-operations.test.ts` and
  `apps/desktop/electron/main/account/desktop-racp-host.test.ts` cover the Host
  adapters, idle-only model changes, active-turn permission changes and ceiling
  enforcement.
- `apps/mobile/src/features/conversation/permissions.test.ts` and
  `usage.test.ts` cover phone-side gating, ceiling filtering, usage parsing and
  context calculation; `apps/mobile/src/screens/ConversationScreen.test.tsx`
  covers the swipe-opened settings menu, permission/thinking/model changes,
  nested collapsible tool calls, stop-in-send-slot and the context ring.
