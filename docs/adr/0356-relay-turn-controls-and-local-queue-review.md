# ADR 0356: Negotiate relay turn controls and keep queue review local

- Status: Accepted for implementation
- Amends: [ADR 0354](0354-account-relay-control-consent.md) and
  [ADR 0355](0355-scoped-queue-delivery-claims.md)

## Context

A grant lets a device read local sessions. Granting it the full RACP
controller role would also expose operations unrelated to sending text or
stopping a turn. Separately, neither a reconnect nor a queue resume proves
whether the runtime accepted a claimed prompt before a crash.

## Decision

Keep the Noise IK and one-way grant checks. Only a trusted Host callback
with a verified scope, current sharing and a ready policy can enable controls
that the client explicitly declares. Negotiate `relayText` and `relayStop`
independently. A capable principal has `controller` and `viewer` roles, no
ceiling exemption and only the [account allowlist](../spec/03-runtime/19-remote-agent-control-protocol.md#11-account-relay-session-reader).
Legacy peers remain viewers. Never retry or replay a mutation automatically.

Keep v33 claims and scope private. Let the local operator check the transcript
and confirm dismissal of an unresolved claim or an unbound legacy relay row.
Never dismiss a delivery in flight. Dismissal removes only the reviewed row;
it does not resend input, stop running work or release a restart hold.

## Consequences

The operator can remove a blocker without guessing that delivery failed.
Dismissing input the runtime never accepted can lose it, so the second
confirmation is essential. Resume remains a separate action. RC-14 still
withholds an ACK for an unresolved withdrawal. No schema change is needed.
See [local IPC](../spec/03-runtime/01-ipc-protocol.md) and
[E2E-221a](../spec/06-delivery/04-e2e-test-plan.md#e2e-221a-account-relay-and-android-session-reader).
