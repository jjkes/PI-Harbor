# ADR 0355: Checklist motion follows the run, and a stale checklist gets one hidden reminder

- Status: Accepted
- Date: 2026-12-01
- Deciders: PI-Desktop maintainers
- Related: ADR 0312, ADR 0175, ADR 0198, ADR 0350, chronological-system-transcript
- Amends: ADR 0312 (the running step's light sweep as the TodoDock's only motion)

## Context

The session checklist (ADR 0312) already reaches the renderer the moment the
host commits a `TodoWrite`: host-core emits a full `todos.changed` snapshot
after the transaction, Electron Main forwards it unchanged, and the renderer
keeps snapshots per session behind a revision gate. Users still read the list
as stale, for three reasons:

1. The list moves only when the model calls `TodoWrite`, and neither the Agent
   prompt nor the tool description asked for an update as each step starts or
   is verified. Models batched their updates or ticked everything off at the
   end.
2. The running step's light sweep followed the dock's own state, not the
   session's run. A step left `in_progress` after a stop, an error, or a
   finished turn kept sweeping, so "working" and "stopped here" looked alike.
   Its 2.6s loop also broke the design system's 1s ceiling for loops.
3. A state change had no feedback: a tick or a new current step appeared
   without a cue, and nothing said when the list last changed.

## Decision

### 1. Motion follows the run

The working step shows a spinner only while the session runs an Agent turn:
`runningSessions[sessionId]` is true and the session's persisted mode is
`agent`. Plan and Goal turns cannot write the checklist and never spin it; an
approved plan switches the session to Agent, so plan execution spins. One
spinner shows at a time: in the in-progress row while the checklist panel is on
screen, and in the header's symbol slot otherwise. A step left in progress
after its turn drops to secondary ink beside a still bullet whose accessible
name is "In progress (not running)". The light sweep is removed.

A newer revision plays one 200ms entrance per change in front of the user: a
completed glyph scales in, an in-progress glyph fades in, and a new current
step fades in on the header line. Rows pair by content, not by index, and marks
are dropped when the list leaves the screen, so hiding and showing the list
never replays them. Hovering the header's progress shows the last update time.
Reduced motion replaces the spinner with a still 6px dot and drops the
entrances. No `aria-live` announcement is added.

### 2. Prompts ask for updates at each step

The Agent mode prompt and the `TodoWrite` description ask the model to mark a
step `in_progress` when it starts and `completed` as soon as it is verified, in
the same response as its next tool call. `TodoWrite` joins the parallel
execution specs because it changes only the session's own checklist through
the host. A batch with two or more `TodoWrite` calls runs sequentially, so the
last write lands last. File tools keep their host file-batch ordering; a mixed
batch registers only its file calls.

### 3. A stale checklist gets one hidden reminder

The runtime remembers the arguments of the last `TodoWrite` the host
accepted. It records them in `afterToolCall`, reusing the runtime's own tool
outcome so a recorded host failure is not lost, and any failed `TodoWrite`
makes it forget the list. It
counts tool batches in `prepareNextTurn`; a batch that wrote the list does not
count. When the list still has `pending` or `in_progress` items and the run has
gone 8 tool batches, or 3 minutes and at least 2 batches, without a committed
write, the `transformContext` wrapper attaches one `todo_progress` system
section to the next provider request. The note lists the whole checklist,
each item quoted as a JSON string with angle brackets escaped and capped at
the host's 500 characters, so model-written item text cannot close the note.
It asks the agent to update the list with `TodoWrite` if it is stale
(alongside its next tool call), and to continue. It asks for no status
message. It is never attached
when the newest non-system message is the user's, outside Agent mode, or after
two delivered reminders in the run brought no write. A reminder is delivered
only when the provider request that carried it succeeds: the main agent's
`message_end` handler confirms it unless the response was aborted or failed, a
context overflow included. The next request drops a claim that was never
confirmed, without counting it, and carries the note again while the reminder
is still due. A setup retry inside `streamFn` reuses the converted request and
its note, so that claim is confirmed once the request succeeds; a recovery
continuation after a failed response (a provider retry or overflow recovery)
builds a new request, which attaches the note again. An abort, or a failure
the runtime does not retry, ends the run; the next run drops the claim and
opens a fresh window.

The note follows the chronological system transcript: `convertToLlm` records it
as a hidden model system row, and later requests rebuild their context from
those rows. A later request that does not carry the note again, and whose
folded system state still holds the section, appends `{ todo_progress: null }`,
so each attached note is in force for exactly one request. A compaction
checkpoint drops the section together with the
context budget reminder, and a BTW side question revokes it in its own
snapshot. The renderer never shows either row.

### 4. The reminder has a default-on switch

`todoProgressReminderEnabled` is an optional application setting; only an
explicit `false` turns the reminder off. Host-core, Electron Main and the
renderer validate it as a boolean. Config sync carries it with the other run
defaults. Both launch paths pass it to the sidecar, and a reused runtime gets
it through a setter, so switching it never rebuilds the runtime or loses its
prompt cache. The switch sits in Settings, Defaults, next to "Retry until
success".

## Alternatives rejected

- Queueing the reminder as a steer or follow-up message: it becomes a visible
  user message.
- A timer that injects the reminder at a deadline: no request point exists
  while a tool runs, and interrupting the tool breaks the run.
- Appending the reminder to a tool result: it disguises an instruction as tool
  output and can read as prompt injection.
- Asking for a visible status line: it adds transcript noise, and progress
  narration has already stopped autonomous runs early (`PROGRESS_TURN_NUDGE`,
  #43).
- Not persisting reminder-only system messages: it contradicts the
  chronological system transcript, which persists every system delta.
- An end-of-run continuation only to close the list: it adds a model request
  after the final answer.

## Consequences

- Each attached note adds one system section; in positional history the note
  and its revocation stay until compaction.
- The first request after upgrading misses the prompt cache once, because the
  Agent prompt and the `TodoWrite` description changed.
- An older app that reads a transcript whose last reminder was not yet revoked
  does not know `todo_progress`; the next request on a current app revokes it.
- The tracker lives in memory: a rebuilt runtime stays silent until its next
  committed write.
- An old checklist can spin in an unrelated new Agent run, because the gate
  reads the run, not whether the list belongs to it.
- Only a reminder whose request succeeded counts against the run's limit, so a
  provider that keeps failing does not silence it: each recovery continuation
  carries the note again while it is due. Each resend persists one more hidden
  session row with the whole checklist. Each row gets a later timestamp, so
  rows are never merged and a rebuilt context restores all of them until
  compaction. A setup retry adds none. The default retry budget bounds the
  rows one failure streak adds. With "Retry until success"
  (`infiniteProviderRetry`) on, a provider that keeps failing mid-stream adds
  one row per attempt, with no limit.
- The note quotes the model's `TodoWrite` arguments, not the list after the
  host trimmed, truncated or demoted it; when they differ, the host has
  already warned the model.
