# ADR 0354: Local consent for account-relay control

- Status: Accepted for implementation; amended 2026-12-15 (explicit six-digit
  code, directed invitation, same-account directory boundary)
- Amends: [ADR 0205](0205-remote-agent-control-boundary.md), D385 items 1–3,
  only for the self-hosted account relay
- Amendment source:
  [account and devices design](../superpowers/specs/2026-12-15-account-relay-device-pairing-design.md)

## Context

A Host-issued SSH credential proves access to a particular machine. Signing
in to an account does not. A phone or a second Desktop needs a way to request
control without giving every device on the account access to every Host.

The first accepted decision let a pending controller mint a six-digit code
automatically after same-account sign-in. That made the code a side effect of
account state rather than an explicit act of intent, and it left the receiving
computer unable to tell which device was asking.

## Decision

Allow clients to connect to the user's configured, self-hosted account relay
and hold its account access and refresh tokens. These authenticate account
operations, not RACP sessions. No project-operated identity or relay service
is introduced. SSH pairing and the Gateway profile remain unchanged.

### Explicit six-digit code

The controller displays a single-use six-digit code only inside an explicit
pairing flow that the user starts. Sign-in, a pending account state, opening
the account page, a Settings search result and a background refresh MUST NOT
create, mint or refresh a code. The code stays display-only on the controller:
no camera and no code-entry field on Android. The user types it and confirms
on the target Desktop. That Host checks the device identity, signs any
necessary ledger admission without vault access, and records a local, one-way
grant. Existing account-trust pairing remains separate. Neither ledger
membership nor an existing signed identity implies consent. Preserve legacy
descriptors, including a null Host ID; never silently promote them.

### Directed invitation

Either end may start. A trusted, eligible Host may invite a named signed-in
controller that has never joined the trust chain; a pending controller may
request access to a named eligible Host. The request is a short-lived,
account-scoped rendezvous record, not a permission. It names the initiator,
the exact directed pair (controller device, Host device and Host ID), the
account and ledger genesis, the phase, and a relay deadline of at most five
minutes. Only its two participants may read it, and its rows carry no digits.

Code creation and redemption bind to that exact request and pair: a valid
code issued for another pair or another controller MUST NOT authorize this
one. One request per directed pair, one live code per controller, leading
zeros preserved, and one-time redemption checked atomically with expiry,
cancellation and participant sessions. Concurrent starts for the same pair
return the same request; starting a code for a different Host requires
canceling the previous attempt first. Declined, canceled and expired requests
grant nothing. A phone is never a target Host.

The Host stays authoritative. It revalidates the ledger, the selected
identity and its own local Host at confirmation and before committing the
grant, and it never infers authorization from trust or from a relay reply. A
relay result is a hint, not a credential.

### Same-account directory authorization boundary

A signed-in pending device reads only the verified ledger projection of joined
devices for its own account, plus itself, deduplicated by device ID and
excluding removed devices. It may name only an eligible joined Host from that
projection; only a trusted, eligible Host may target a pending controller.
Reject self, removed, blocked, wrong-account, changed-key and null-Host
targets. The directory MUST NOT become a raw device listing, and it MUST NOT
expose keys, vault contents, project names, paths, session counts or another
device's pending sign-in to an untrusted device. Trust-only account pairing
stays outside this boundary and grants no remote access.

### Compatibility with older clients

The unbound six-digit control code remains available as an explicit **Use a
control code** fallback for older clients and relays without directed pairing;
the user enters it on the target computer. A directed request MUST NOT
silently downgrade to an unbound code. Existing stored grants, legacy
descriptors and null Host IDs stay readable and unchanged. A peer without
directed-pairing support is offered the manual path. A relay without strict
password reset keeps existing setup behavior, and the client shows
administrator or upgrade guidance instead of claiming a successful reset.

## Consequences

Entering the code at the target keeps consent local without requiring a
camera. Unlike high-entropy pairing, this relies on the relay to authenticate
accounts and match the code to the intended device. A dishonest relay could
substitute a pending identity. The digits are neither an end-to-end key nor
independent proof of the peer. Expiry, single use and rate limits bound
online guessing, not relay compromise.

Explicit issuance removes the automatic side effect: a device that only signs
in no longer publishes a redeemable code, so a stale pending state cannot be
redeemed by whoever reaches the target first. Directed binding makes the pair
part of what the relay must match, which raises relay-side protocol work but
keeps the user's decision on the Host.

Each Host needs separate consent. Android initiates outbound Noise IK routes
only. Both peers check device keys against the signed ledger; the target also
requires sharing and a grant for that controller. Loss of trust or consent
closes the route. The original viewer profile admits only list, attach,
session events, acknowledgment and unsubscribe for existing local sessions.
[ADR 0356](0356-relay-turn-controls-and-local-queue-review.md) adds negotiated
turn controls without granting session creation or general write access. See the
[security specification](../spec/05-security/02-remote-control-security.md).

## Design versus measured behavior

This amendment records approved design intent only. It is not evidence of
shipped behavior: no implementation, relay operation, client wiring or test
result was executed or verified while writing it. The Desktop renderer and
Main wiring of the account pairing and password-reset actions belongs to a
separate workstream, and the relay-side directed request inbox, strict reset
operation and directory projection remain proposed protocol work. The
[account and devices design](../superpowers/specs/2026-12-15-account-relay-device-pairing-design.md)
lists proposed checks, not results.
