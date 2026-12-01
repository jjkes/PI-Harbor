# ADR 0354: A failing Team member retries, falls back to the coordinator's model, and hands back its progress

- Status: Accepted
- Date: 2026-12-01
- Deciders: PI-Desktop maintainers
- Related: ADR 0062, ADR 0089, ADR 0279, ADR 0299, ADR 0329, ADR 0338,
  ADR 0344, ADR subagent-model-fallback
- Amends: ADR 0338 §5 (a card pin's model chain), ADR 0329 (settlement of a
  failed Team run's worktree), ADR subagent-model-fallback (the exhausted chain
  of a Team delegate)

## Context

A Team member runs on the model locked on its card (ADR 0338 §5). When that
model's provider kept failing after the bounded provider retries, the
coordinator lost the member's work in three places:

- The failure report carried only the error. For a thrown or stream failure the
  delegate's last output was dropped, so the coordinator read "failed after N
  turn(s)" with no record of what the member had done.
- A card pin clears the definition's `fallbackModels`, so a locked member had no
  model to switch to: an authorization, quota, or bad-request failure ended the
  run.
- A failed writing member's worktree was kept unmerged for a resume (ADR 0329).
  In an isolated session the coordinator's workspace never saw the files the
  member had already finished.

The coordinator then redid the work or dropped it.

## Decision

Sections 1, 2, and 4 apply to every delegation a Team session starts, at either
depth, including the review gates and plan-debate seats the runtime starts
itself. Section 3 applies to every delegation.

### 1. A failure that may clear is retried on the same model

When a Team delegate's provider failure is a retriable rate limit or transient
transport or gateway failure, and the provider retry budget is spent, the run
retries the same model up to 2 more times, after a 10 s pause and then a 30 s
pause. Each attempt continues the same child Agent with the failed assistant
suffix removed, so completed tool calls are never replayed, and it starts with a
fresh provider retry budget, as a model switch does. Each attempt adds an error
row to the child transcript and a line to the report, which keeps a bounded
number of such lines. A successful response resets the count.

Authorization, quota, bad requests, missing models, context overflow, a
provider error that names a status below 500 (a 409 or a redirect, for
example), local request failures, host and tool failures, unexpected thrown
errors, and runs that end without a report are not retried this way. Stop and
`TaskStop` end the pause at once. Under the session's infinite provider retry
policy a transient failure never spends its budget, so this step never starts.

### 2. A Team delegate's model chain ends on the coordinator's model

For a Team delegation at either depth, the runtime appends the coordinator's
current session model to the delegate's fallback chain, after the definition's
own fallbacks, unless it is already the primary or already listed. A card pin
still clears the definition's fallbacks, so a locked member can switch only to
the coordinator's model, and only after its own model keeps failing. The switch
is the existing fallback controller's: history is kept, the failed model and its
error are recorded in the report and in `modelFailures`, and the lifecycle and
resume chain follow the model that is running. A locked choice is therefore
replaced visibly, never silently.

Ordinary delegations keep their configured chain, and exhausting it still fails
without inheriting the parent's model (ADR subagent-model-fallback).

### 3. A failed or stopped report carries the run's recorded progress

Every delegation, Team or not, adds to a `failed` or `aborted` report a section
the runtime builds from the run's own tool executions: tool-call counts by
outcome, the files a `Write` or `Edit` call completed on, the most recent
commands with their outcomes, a tally of the other tools, and the delegate's
last message when the report body does not already show it. A failed report
adds an instruction to continue the remaining work instead of repeating it and,
for a root delegation, the `Task(resume: …)` call. The section is capped at
4,000 characters and the report body is shortened to make room, so the report
keeps its existing bound; a body that no longer fits is saved whole to session
scratch. A run with no tool call and no message adds nothing.

No model writes the record. Every model in the chain has just failed, and the
record must not claim work that did not happen. The one model-written part, the
delegate's last message, is quoted under a label that marks it as unchecked
model text that may be cut off. Recorded paths and commands are clipped and
their credentials masked before they are stored, because the coordinator's
model may run on a different provider than the member's.

### 4. A failed Team run's worktree is merged back

In an isolated session a failed Team run settles its worktree with
`merge: true`, the path a completed run takes: host-core commits the pending
changes and merges them into the session worktree, and a conflict still stays in
the delegate's worktree. The report note says that the run failed, that its
changes were merged, and that they need review. A stopped run, including one
interrupted by a parent failure or one that settles as failed after a Stop,
still keeps its changes unmerged. Ordinary delegations keep ADR 0329's behavior.

### 5. The coordinator is told what to expect

The coordinator's Team guidance states that a writing member's worktree is also
merged back when it fails, unless the merge conflicts or the member was stopped,
and that a failed member's work continues from the progress in its report
instead of starting over. The Team `Task` description states that a member whose
model keeps failing is retried when the failure may clear and then switched to
another model, ending with the session's main model. Each rule stays on one
surface (ADR 0344).

## Consequences

- No contract changes. `SubagentRunResult`, lifecycle details, `modelFailures`,
  `worktree.delegate.settle`, IPC, and persisted data keep their shape; only the
  report text and which runs merge change.
- A Team run can take longer to fail: each model in its chain gets up to three
  provider retry budgets and 40 s of pauses.
- A Team member can finish on the coordinator's model, which may cost more than
  the model locked on its card.
- A member that switches to the coordinator's model sends its working history,
  including file contents it read, to the coordinator's provider. That matters
  to a user who locks a member to a local model to keep data on the machine,
  although the coordinator reads the same workspace.
- Review gates and plan-debate seats in a Team session recover the same way, so
  a seat can finish on the coordinator's model.
- A failed Team run can put partial changes into the session worktree. That
  worktree is the request's own branch, and the user still decides whether to
  merge it into the project.
- Resuming a failed Team run whose changes were merged creates a fresh delegate
  worktree from the session worktree, which already holds them, as resuming a
  completed run does.
- Failed and stopped reports are longer, within the existing report bound.

## Alternatives considered

- **Let the coordinator drive retries from the failure report.** Rejected: it
  depends on the coordinator acting on a hint, and losing the work when it does
  not is the failure this ADR removes.
- **Have a model summarize the failed run.** Rejected: every model in the chain
  has just failed, and a summary can claim steps that never ran.
- **A per-member fallback list on the Team card.** Deferred: it needs a shared
  type, host persistence, and Settings UI, and the coordinator's model already
  gives every member a recovery target.
- **Keep a failed Team worktree unmerged.** Rejected: in an isolated session the
  coordinator cannot see or build on the member's finished files.

## Implementation and validation

- `packages/agent-runtime/src/subagent-recovery.ts`: which failures are retried,
  the pauses, the report line, and the coordinator fallback.
- `packages/agent-runtime/src/subagent-progress.ts`: the progress record.
- `packages/agent-runtime/src/subagent.ts`: same-model attempts, the report
  preamble, and the progress section.
- `packages/agent-runtime/src/runtime.ts`: Team wiring and the failed-run merge
  in `finishDelegation`.
- `packages/agent-runtime/src/team-prompts.ts`: coordinator guidance and the Team
  `Task` sentence.
- `packages/agent-runtime/src/tool-path-args.ts`: the path argument aliases,
  shared by `normalizeToolParams` and the progress record.
- `subagent-recovery.test.ts` covers the policy and, over a local HTTP
  transport, same-model success, a fresh budget per model, an immediate switch
  for a failure that would repeat or names a status below 500, unchanged
  non-Team behavior, Stop during the pause, the progress in a failed report, and
  a failed body saved to scratch before it is cut. `subagent-progress.test.ts`
  covers the record, path aliases, credential masking, and the cap.
  `runtime.test.ts` covers the Team wiring and the settlement of failed,
  stopped, and failed-after-Stop Team worktrees. `team-prompts.test.ts` covers
  the coordinator text.
