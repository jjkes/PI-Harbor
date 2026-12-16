# ADR remote-approval-parity: Desktop-parity approval options and direct Android submission

- Status: Accepted
- Date: 2026-12-16
- Amends: [remote-session-approvals](remote-session-approvals.md)
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

The Android app offered fewer decisions than Desktop's own approval card. A
tool request showed only "allow once" / "deny", a plan or goal approval always
picked the least-privileged offered mode, and every response required a fresh
OS device-credential or biometric prompt. A phone without a secure lock screen
could not approve or answer at all, and the Host refused `allow-session` from
account devices even when the operator wanted the same choice Desktop offers
locally. Production Hosts never enabled `allowRemoteSessionGrants`, so
`allowedDecisions` omitted `allow-session` for every remote approver.

## Decision

1. **Android offers Desktop's approval vocabulary.** Tool approvals offer
   `allow-once`, `allow-session`, and `deny`, limited to the Host's
   `allowedDecisions`. Plan and goal approvals list one `approve` button per
   offered permission mode (`ask`, `accept-edits`, `auto`, in that order) plus
   `reject`. Android disables modes above the negotiated ceiling. The Host
   checks the explicit selection against the pending request and live ceiling.
2. **Desktop offers per-tool session grants.** The Desktop bridge opts into
   `allowRemoteSessionGrants`. The headless Host and the Agent Host default
   are unchanged. Android omits the option when an older or more restrictive
   Host does not offer it. A grant covers that tool for this conversation;
   it does not raise the session's permission mode. The Host still enforces
   the approver role, live consent, target, expiry and single settlement.
3. **No OS device credential on Android.** The decision button itself is the
   user's confirmation. `DecisionAuthModule`, the `verifyDecision` bridge, the
   `DEVICE_AUTH_UNAVAILABLE` notice and the `USE_BIOMETRIC` permission are
   removed; the authenticated, consented control connection (and its current
   route check) remains the only authority for submitting a decision. The
   phone does not inspect the lock-screen or biometric state before sending.

## Consequences

- A phone that is signed in, trusted, and currently connected with `approver`
  and the matching decision capability can approve or answer with one tap,
  whether or not the device has a screen lock.
- Someone holding an unlocked, signed-in phone can resolve pending requests
  without an extra OS prompt; removing the device on the computer still ends
  the trusted connection and its tokens.
- Desktop local and remote cards keep their own filters; Desktop's remote relay
  card still offers only `allow-once`/`deny` and `reject`.
- The `mobile.chat.deviceAuthUnavailable` copy is gone from every catalog.

## Alternatives

- **Prompt only on phones with a secure lock.** Rejected: the same action
  would behave differently depending on the phone's lock settings.
- **Keep `allow-session` hidden from account devices.** Rejected: the phone
  would still show fewer options than Desktop's own permission card.
- **Gate remote session grants behind a new per-account setting.** Deferred:
  `localApprovalOnly` already gates who may approve; an extra toggle is a
  separate product decision.

## Validation

- `apps/mobile/src/features/conversation/approvals.test.ts` covers the tool and
  contract choice lists and the Host's limits.
- `apps/mobile/src/screens/ConversationScreen.test.tsx` sends an immediate
  `allow-session` and per-mode `approve` without any device-verification bridge.
- `packages/agent-host/src/agent-host.test.ts` and
  `packages/racp/src/account-control.test.ts` cover the policy gate and the
  offered `allow-session` from an account device.
- `apps/relay-server/src/http/relay-reader-flow.test.ts` covers all three tool
  decisions through the Desktop bridge, duplicate replies and withdrawal.
