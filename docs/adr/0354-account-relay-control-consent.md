# ADR 0354: Local consent for account-relay control

- Status: Accepted for implementation
- Amends: [ADR 0205](0205-remote-agent-control-boundary.md), D385 items 1–3,
  only for the self-hosted account relay

## Context

A Host-issued SSH credential proves access to a particular machine. Signing
in to an account does not. A phone or a second Desktop needs a way to request
control without giving every device on the account access to every Host.

## Decision

Allow clients to connect to the user's configured, self-hosted account relay
and hold its account access and refresh tokens. These authenticate account
operations, not RACP sessions. No project-operated identity or relay service
is introduced. SSH pairing and the Gateway profile remain unchanged.

The controller displays a single-use six-digit code. Android shows it
automatically while pending after same-account sign-in, without scanning or
entering a code. A Desktop can also request a code. The user types it and
confirms on the target Desktop. That Host checks the device identity, signs
any necessary ledger admission without vault access, and records a local,
one-way grant. Existing account-trust pairing remains separate. Neither
ledger membership nor an existing signed identity implies consent. Preserve
legacy descriptors, including a null Host ID; never silently promote them.

## Consequences

Entering the code at the target keeps consent local without requiring a
camera. Unlike high-entropy pairing, this relies on the relay to authenticate
accounts and match the code to the intended device. A dishonest relay could
substitute a pending identity. The digits are neither an end-to-end key nor
independent proof of the peer. Expiry, single use and rate limits bound
online guessing, not relay compromise.

Each Host needs separate consent. Android initiates outbound Noise IK routes
only. Both peers check device keys against the signed ledger; the target also
requires sharing and a grant for that controller. Loss of trust or consent
closes the route. The original viewer profile admits only list, attach,
session events, acknowledgment and unsubscribe for existing local sessions.
[ADR 0356](0356-relay-turn-controls-and-local-queue-review.md) adds negotiated
turn controls without granting session creation or general write access. See the
[security specification](../spec/05-security/02-remote-control-security.md).
