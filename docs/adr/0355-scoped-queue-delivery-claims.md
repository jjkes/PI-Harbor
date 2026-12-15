# ADR 0355: Bind relay admissions to a Host and claim queued input before delivery

- Status: Accepted for implementation
- Amends: [ADR 0213](0213-persist-host-owned-turn-queue.md) and
  [ADR 0265](0265-turn-queue-priority-block-and-row-actions.md)
- Related: [ADR 0354](0354-account-relay-control-consent.md), HP-08, HP-09, RC-14

## Context

A restored relay subject identifies an account and a controller, but not the
ledger or the receiving device. Reusing those IDs after a ledger reset or a
Host change could authorize delivery or withdrawal of another Host's work.

Deleting the head before sending loses it on a crash. Keeping it until the
runtime accepts, with only an in-memory reservation, can replay accepted
steering input after a failed delete and restart. SQLite cannot commit the
runtime's acceptance in the same transaction as the queue update.

## Decision

Keep admission and execution in Agent Host and persistence in Rust host-core.
Desktop Main alone binds a relay admission to the verified ledger genesis and
local device. The binding supplements the canonical subject. Both must match
for delivery and for relay-initiated cancellation. Do not infer a binding for
old rows from whoever is signed in at restart. [ADR 0356](0356-relay-turn-controls-and-local-queue-review.md)
adds negotiated turn controls and local review without relaxing this binding.

Use the same durable claim for ordinary queued starts and promoted steering.
Before dispatch, claim the actual head in SQLite, then recheck authorization.
Delete only on confirmed acceptance. Clear the claim in place only on known
non-acceptance, including a deferral before dispatch. A restart hold controls
when draining may resume; releasing that hold never clears a claim.

## Consequences

Schema v33 adds two nullable fields without rewriting queued input. A claim
whose outcome is unknown keeps its place, capacity slot and idempotency key.
It remains inspectable but blocks delivery behind it, even across restart.
This trades availability for avoiding silent loss or duplicate execution.
There is no automatic timeout, client override or exactly-once guarantee.
A runtime receipt protocol could resolve more cases but would require a
separate durable agreement with the runtime. A retry timer cannot prove that
an earlier attempt failed.

See the [storage migration](../spec/03-runtime/04-data-storage.md),
[private Host RPCs](../spec/03-runtime/06-host-rpc-protocol.md),
[relay authorization](../spec/05-security/02-remote-control-security.md)
and [E2E-221a](../spec/06-delivery/04-e2e-test-plan.md#e2e-221a-account-relay-and-android-session-reader).
