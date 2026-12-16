# ADR relay-team-mode: Team mode and subagent call graph over RACP

- Status: Accepted
- Date: 2026-12-16
- Related: [03-runtime/19-remote-agent-control-protocol](../spec/03-runtime/19-remote-agent-control-protocol.md) ·
  [05-security/02-remote-control-security](../spec/05-security/02-remote-control-security.md) ·
  [ADR relay-session-management](relay-session-management.md) ·
  [ADR 0338](0338-team-mode.md) ·
  [android app detailed design](../superpowers/specs/2026-12-01-account-relay-android-app-detailed-design.zh-CN.md)

## Context

Desktop already has per-session Team mode (ADR 0338 / 0339): a Host-owned
roster, review/QA gates, a revision counter and launch-time delegation
composition that lets the main agent delegate one extra level. Subagents are
inline delegates behind `Task`, with nested rows tagged by `parentToolCallId`
and `agentName`; the transcript draws the root-and-branch topology, the work
panel shows each delegate's transcript, and `TaskWait`/`TaskList`/`TaskStop`
settle the task's state. The Android app currently renders nested tool calls
but has no Team switch and no session-wide call graph.

DSH Go, the product reference for this adaptation, exposes a Team panel with a
mode switch and a subagent lineage sheet built from separate child sessions.
PI-Harbor's delegates are not separate conversations; they share the parent
session and the Host already emits the lineage metadata on RACP events and
snapshot items. Copying a second subagent conversation model would duplicate
state and lose PI-Harbor's existing Task/lifecycle semantics.

## Decision

1. **Add narrow Team operations to RACP, under a subset capability.**
   `session/team` returns the Host-owned Team configuration; `session/configureTeam`
   switches `enabled` under `expectedRevision`. Both are `controller` operations
   on the `remote-host` profile with closed schemas:
   - `session/team`: `{ sessionId }` → `{ team }`, where `team` carries only
     `sessionId`, `enabled`, optional `reviewGate`/`qaGate`, the bounded member
     roster (`agent`, optional `enabled`, model pin, tools, thinking level) and
     `revision`. Definitions, prompts, filesystem paths and raw Host fields never
     cross RACP.
   - `session/configureTeam`: `{ sessionId, expectedRevision, enabled }` →
     `{ team }`. A stale revision returns `CONFLICT` with
     `details.code: "TEAM_REVISION_STALE"`. The phone cannot edit members,
     models or tools over relay; that stays on Desktop's Team surface.
   - A Host advertises the optional `relayTeam` capability when it implements
     both operations. On an account-device connection `relayTeam` is negotiated
     only together with the existing `relayManage` capability
     (`relayControl` opt-in + current trusted control consent), and every call
     still requires a visible, non-archived local session. Native
     (`native-pi:`) and remote (`remote:`) ids are refused.
2. **Keep Team writes Host-authoritative and live.** Desktop's relay adapter
   reads the Host config first. When enabling an untouched session
   (`revision === 0`, no members) it seeds the enabled user and builtin
   subagent definitions, matching Desktop's first-enable behavior; disabling
   preserves the roster. After `session.team.set`, the adapter calls the same
   `pushDelegationLaunch` path used by Desktop's Team settings so an already
   running runtime adopts the new roster and gates before its next `Task`.
   Team changes do not alter permission mode, model selection or mode, and do
   not widen any permission ceiling; permissions inside delegates remain bound
   by the existing host-core checks.
3. **Android shows Team mode in the left-swipe conversation menu.** The menu
   gains an Agents section with a Team-mode row and a read-only Team panel: a
   switch toggling `enabled` under the Host revision, members with role/model/
   thinking/tool metadata, and the two quality gates. The panel degrades to a
   retry notice when the Host does not offer `relayTeam` (the row is hidden) or
   when a load/toggle fails. A conflict re-reads the Host revision before the
   next toggle.
4. **Android's Agent call graph preserves PI-Harbor's topology.** The graph is
   derived from the existing transcript model instead of adding subagent
   session reads: `Task`/`subagent` calls become nodes; `resume` calls merge
   into one node; nested `Task` rows sit under the delegate that started them;
   nested tool rows and subagent messages attach by `parentToolCallId`/`agentName`;
   `TaskWait`/`TaskList`/`TaskStop` snapshots settle node status; a delegate whose
   Task row fell outside the loaded history window still gets a named
   placeholder node. The drawer's second-level graph panel shows a coordinator
   root, status/count summary, each delegate's agent name, task description,
   model/thinking level, status, child agents and collapsible tool activity.
   Subagent transcript messages are labelled with their agent name and Team
   mode allows deeper nested calls to render at their own depth.
5. **Keep the wire contract additive and bounded.** The new schema additions
   are optional on older peers; a client without `relayManage`/`relayTeam`
   keeps the previous read-only conversation surface. The Android client
   validates every Team response before rendering and never displays raw Host
   messages or workspace paths.

## Consequences

- Android can view a session's Team roster, switch Team mode and inspect the
  complete root → delegate → nested delegate tree without creating a second
  conversation model or duplicating subagent state.
- Account relay viewers and older Hosts remain unchanged; only a controller
  with the existing trusted consent and negotiated `relayManage`/`relayTeam`
  may switch Team mode. Team writes are tracked like other relay management
  writes and refresh the Desktop renderer.
- `session/team` and `session/configureTeam` add a small, closed-schema surface;
  `relayTeam` is a capability subset rather than a new independent grant.
- Roster edits, member overrides, stopping a delegate and separate subagent
  conversations remain Desktop-only; this ADR does not claim parity there.
- Tests cover capability negotiation/withdrawal, closed schemas, archive/native
  refusal, stale revisions, seed/preserve behavior, live-runtime push, safe
  roster stripping, graph lineage (nested calls, resume, orphan activity) and
  the drawer UI path.
