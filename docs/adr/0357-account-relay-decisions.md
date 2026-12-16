# ADR 0357: Require separate consent for account-relay decisions

- Status: Accepted for implementation; amended by
  [remote-session-approvals](remote-session-approvals.md) (default
  `localApprovalOnly: false`, plan/goal approval with an explicit mode) and
  [remote-approval-parity](remote-approval-parity.md). The latter supersedes
  the two-choice tool limit and the Android confirmation step below: an
  authorized approver may also grant `allow-session` when offered, and a tap
  submits an approval or answer without an OS prompt.
- Amends: [ADR 0356](0356-relay-turn-controls-and-local-queue-review.md)

## Context

Sending a prompt and authorizing a tool are different acts. A one-way
control grant does not establish that the Host operator wants a controller
to answer pending requests. Local cards and other devices can also settle a
request while a controller is reviewing it.

## Decision

Keep `localApprovalOnly` as an explicit per-account restriction, defaulting to
`false` so an authorized controller can negotiate `approver` (see
[remote-session-approvals](remote-session-approvals.md)). Only a controller
with a current Host grant, explicit decision opt-in and a separate affirmative
Host policy check may negotiate `relayApprovals` or `relayInputs` and gain
`approver`. Do not enable generic server requests. The controller reads
pending items from session state and explicitly responds to one item. Recheck
authority, session, turn, request and expiry at resolution. Never replay a
response.

Allow only `allow-once` and `deny` for tools; tool responses never carry a
permission mode. A plan or goal permits `reject`, or `approve` only with an
explicit `permissionMode` offered by the pending request and within the Host
ceiling. Android requires fresh system device confirmation before every
submission. If confirmation fails or the target changes, send nothing.

## Consequences

Legacy clients keep their existing access. A control-only connection cannot
answer questions or approve tools. A lost reply requires a state refresh,
not another submission. These checks add a confirmation step on Android;
they do not make device confirmation a substitute for Host authorization.
No new relay service endpoint, stored grant or database migration is needed.

See the [account RACP profile](../spec/03-runtime/19-remote-agent-control-protocol.md#11-account-relay-session-reader),
[security rules](../spec/05-security/02-remote-control-security.md#separate-profile-self-hosted-account-relay)
and [E2E-221a](../spec/06-delivery/04-e2e-test-plan.md#e2e-221a-account-relay-and-android-session-reader).
