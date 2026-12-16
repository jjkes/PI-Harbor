# ADR remote-session-approvals: Approve tool and contract requests from Android

- Status: Accepted; amended by [remote-approval-parity](remote-approval-parity.md)
  (Desktop-parity options, no Android device credential, remote session grants)
- Date: 2026-12-16
- Amends: [0357-account-relay-decisions](0357-account-relay-decisions.md) ·
  [remote-session-permission-selection](remote-session-permission-selection.md)
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

The Android conversation screen must offer affirmative buttons for both tool
approvals and plan/goal approvals. Previously `localApprovalOnly` defaulted to
true, so an account device did not receive the `approver` role unless the Host
operator changed Desktop settings, and even an approver could only reject a
plan or goal because contract approval requires an explicit permission mode that
relay responses were forbidden from carrying.

## Decision

1. **Default `localApprovalOnly` to false.** An authorized controller with a
   current Host grant, sharing, ready policy, `relayControl` and
   `relayDecisions` opt-in can negotiate `approver`. The Desktop setting stays
   as an explicit per-account restriction: turning it on closes account
   connections and forces renegotiation without `approver`.
2. **Keep tool approvals narrow.** Tools accept only `allow-once` or `deny`,
   never `allow-session`, and tool responses never carry a `permissionMode`.
3. **Allow plan/goal `approve` only with an explicit mode.** The relay
   `approval/respond` request may include `permissionMode` for contract
   approvals. The Host requires a mode present in the pending request's
   `allowedPermissionModes` and within `policy.remoteMaxPermissionMode`
   (`FORBIDDEN` above the ceiling); a missing or unoffered mode is
   `INVALID_ARGUMENT`. Rejections and tool responses carry no mode. The Host
   never infers a permission mode from a remote reply. Android approves with
   the least-privileged offered mode (`ask` when offered) and still requires
   fresh system device confirmation for every submission.
4. **Keep every existing decision guard.** Live Host consent, exact visible
   session/turn/item, expiry, duplicate handling and single settlement continue
   to apply at every layer.

## Consequences

- Android permission cards show "allow once" / "deny" for tools and
  "approve" / "reject" for plans and goals whenever the Host grants the
  `approver` role; an explicit local-only policy still yields a read-only card.
- A phone can approve a plan/goal only by choosing an allowed mode; the Host
  validates the ceiling on every approval, so `ask` remains the safe default
  and no caller can widen permissions silently.
- Desktop's remote relay cards keep their reject-only contract path until they
  add an explicit permission-mode chooser; the protocol accepts approve only
  with that mode.

## Alternatives

- **Keep `localApprovalOnly: true` by default.** Rejected: the Android
  permission prompt would stay read-only unless the user found the Desktop
  policy toggle first.
- **Infer `ask` on the Host when mode is missing.** Rejected: a remote reply
  must never select a mode implicitly; explicit selection keeps the security
  boundary auditable.
- **Allow `permissionMode` on tool approvals.** Rejected: tools have no
  contract mode and `allow-session` stays unavailable to account devices.

## Validation

- `packages/racp/src/account-control.test.ts` covers contract approve with an
  offered mode, missing/above-ceiling modes and rejections without a mode.
- `packages/agent-host/src/agent-host.test.ts` covers bound relay approval
  gating and contract resolution with an explicit mode.
- `apps/mobile/src/features/conversation/approvals.test.ts` and
  `apps/mobile/src/screens/ConversationScreen.test.tsx` cover both approval
  card buttons and the explicit `permissionMode` sent on approve.
- `apps/desktop/electron/main/account/mapping.test.ts` and
  `apps/desktop/test/account-sharing-policy.test.mjs` cover the new default
  policy and explicit local-only opt-in.
