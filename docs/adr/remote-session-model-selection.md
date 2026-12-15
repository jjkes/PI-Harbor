# ADR remote-session-model-selection: Display-safe model catalog and idle model selection over RACP

- Status: Accepted
- Date: 2026-12-16
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

The Android conversation screen should offer the same model selector a reader
has on Desktop, but the phone is an account controller: it never holds provider
configuration, credentials or endpoints. RACP's remote-host profile already
exposes `session/configure` for controllers, but account devices are limited to
the read-only allowlist plus explicitly negotiated relay capabilities, and the
Protocol deliberately doesn't send provider configuration across RACP. An older
Host also omits any per-session model fields from its session view, so a new
client must degrade to a read-only conversation.

## Decision

1. **Advertise an optional `relayModels` capability.** A client opts in only
   with `relayControl`; the Host advertises it only when it implements both the
   catalog and the configuration port. Account devices receive it only through
   the existing control consent check; omitting it on either peer leaves the
   phone read-only.
2. **Add two narrow RACP operations.** `model/list` (controller, read-only)
   returns a bounded, display-safe catalog of configured providers: provider
   id and name, model id, optional alias, reasoning flag, default thinking
   level, enabled thinking ladder and effective `contextWindow` tokens.
   `session/configureModel` (controller, mutation) accepts only
   `{ sessionId, providerId, modelId, thinkingLevel? }`, validates the model and
   level against the catalog, requires an idle session and rejects unknown
   fields such as `mode` or `permissionMode`. Both are advertised under the
   remote-host profile and enabled for account-device relay controllers through
   `relayModels`.
3. **Report the selected model on the session view.** `RacpSession` gains
   optional `providerId`, `modelId` and `thinkingLevel` fields. `session.changed`
   already carries the updated summary, so changing the model on one device
   updates other attached clients without polling.
4. **Host adapters validate and project.** `host-runtime` owns the bounded
   projection from `providers.list` into the wire catalog so neither `pi-host`
   nor Desktop-as-Host can leak endpoints, headers or credentials. Both adapters
   change only the model/thinking of an idle session through host-core's
   `session.configure`; active turns and plan/approval gates return a conflict.

## Consequences

- Android presents model and thinking-strength selection inside the shared
  half-screen conversation settings menu (model, thinking and permission mode),
  with a second-level model panel that picks a provider channel first, lists
  only that provider's models, then the thinking ladder, and folds back to the
  menu on outside tap or back. It also includes a circular context-usage ring
  computed from `contextWindow` and the newest assistant message `usage`. An
  older Host or a viewer keeps a read-only conversation (the menu shows the
  reported model/thinking fields when present).
- Credentials, provider endpoints, custom headers and secret flags never cross
  RACP; the wire catalog is bounded (providers, per-provider models and total
  models) and rejects malformed rows.
- Model selection stays idle-only. A running turn is never reconfigured under
  the reader, and switching never widens permission mode or changes the
  session's mode.
- A client that predates the capability ignores the new optional fields; a Host
  that predates it yields the existing read-only fallback.

## Alternatives

- **Reuse `session/configure` for account devices.** Rejected: it also carries
  mode and permission-mode changes, so a phone could bypass the narrow relay
  control boundary.
- **Send full `ProviderPublic` objects.** Rejected: they include base URLs,
  custom headers and credential state that the phone must never hold.
- **Fake a local picker from observed message model ids.** Rejected: a picker
  must reflect what the Host can actually run and must validate the thinking
  level before mutating the session.

## Validation

- `packages/racp/src/account-control.test.ts` covers `relayModels` negotiation,
  consent withdrawal, catalog projection and idle model changes for account
  devices.
- `packages/host-runtime/src/model-catalog.test.ts` covers the bounded,
  display-safe projection and session field mapping; `apps/pi-host/src/host-operations.test.ts`
  and `apps/desktop/electron/main/account/desktop-racp-host.test.ts` cover the
  Host adapters.
- `apps/mobile/src/features/conversation/models.test.ts` and
  `apps/mobile/src/screens/ConversationScreen.test.tsx` cover the phone's
  controller, capability gating and model picker path.
