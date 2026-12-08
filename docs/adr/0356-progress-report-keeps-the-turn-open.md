# ADR 0356: A progress report keeps the turn open

- Status: Accepted
- Date: 2026-12-02
- Deciders: PI-Desktop maintainers
- Related: ADR 0239, ADR 0355, `03-runtime/02-agent-runtime.md` §5e/§5e.1,
  E2E-146a, `progress-turn.test.ts`, `runtime.test.ts`
- Amends: the approved-execution-only scope of the progress-only recovery
  (`03-runtime/02-agent-runtime.md` §5e.1, issue #43)

## Context

A turn ends when the model settles an assistant message that requests no tool.
That is the whole completion rule: the runtime cannot tell a finished task from
a model that narrated its next step and stopped, so the model's own turn shape
is the only signal.

Models routinely emit that narration as a finished message — "Staged the config.
Next I am writing the handler." — and emit the tool call for that work in a
message that never comes. The user then sees a milestone report that reads as an
answer, and has to type "continue" to resume work they already asked for.

`PROGRESS_TURN_NUDGE` (#43) already handled the shape, but only for an approved
Plan or Goal execution: the gate required `autonomousExecution`, which
`promptTurn` sets to `false` for every ordinary Agent prompt. The recovery that
exists precisely to stop "progress report = end of turn" therefore never ran in
the mode where most sessions actually work. Its nudge text also named the
approved plan, so it could not be reused as-is.

The check that remains authoritative is the shape of the message, not who
started the turn: forward-looking visible text, no tool call, no error, no
abort. A normal completion report ("Implemented the approved plan") carries no
forward-looking action signal and stays terminal either way.

## Decision

1. **Every Agent turn arms the recovery.** The `autonomousExecution` condition
   leaves the gate and the session mode takes its place: an ordinary Agent
   prompt and an approved Plan/Goal execution (which switches the session to
   Agent) take the same path, while a Plan or Goal negotiation turn stays
   terminal — there the honest answer is the contract itself. The remaining
   conditions are unchanged: the response succeeded, it was not aborted, it was
   not a silent turn, it requests no tool, no silent-turn recovery already ran
   in this run, and the **closing statement** of the visible text names the
   agent's own pending action.

   Only the closing sentence decides, and only these shapes count as an
   announcement: a first-person future or progressive ("I am writing the
   remaining note"), an action gerund that opens the clause ("Updating the
   store."), or a Chinese self-announcement ("接下来我把判定改成尾句判断。").
   A bare "next", "接下来", "will" or "正在" inside an answer is an ordinary
   word, and a closing question, a completion claim ("implemented", "已提交",
   "跑通"), or a hand-off to the user ("you can …", "你可以 …", "需要你确认")
   ends the turn on purpose and is never nudged.

2. **Bounded per stall, re-armed by work.** `PROGRESS_TURN_NUDGE_LIMIT` (3)
   consecutive continuations are allowed. Any settled response that carries a
   tool call resets the count. Narration separated by real work therefore gets
   its own budget, while a model that only narrates cannot loop: the fourth
   consecutive progress-only message ends the run with its text visible.

3. **The nudge is mode-neutral.** It says the message reported progress without
   a tool call, that the run would have stopped mid-task, and that the agent
   must continue with the tools it described. It asks for the final report only
   once the work is complete and verified. `rerunProgressOnlyTurn` still strips
   the trailing assistant message before `continue()`, reuses the bubble, and
   keeps the single terminal lifecycle.

4. **The Agent mode prompt states the same contract.** A progress report is
   reported beside the tool calls it describes; the turn ends when the work is
   complete and verified, or when the agent genuinely needs the user's decision
   or authorization. The runtime rule and the prompt rule now say the same
   thing, so a model that reads the prompt is not left choosing between
   "report" and "continue".

5. **No protocol, storage, or IPC change.** `PROTOCOL_VERSION`, `SCHEMA_VERSION`,
   the sidecar protocol, IPC methods, settings, and the renderer's message
   shapes are untouched. The recovery was already invisible, and it stays
   invisible: no new event, no new row, no new UI state.

## Alternatives rejected

- **Keep it approved-execution-only.** The mode distinction does not describe
  the failure. A delegated task, a bug fix, or a review in Agent mode stops the
  same way, and the user pays the same "continue" tax.
- **One nudge per run.** A long turn that stalls twice would still end itself.
  The per-stall counter keeps the loop bound without capping genuine work.
- **Unbounded continuation.** A model that keeps narrating and never calls a
  tool would burn requests forever; the counter is what makes the recovery
  safe to arm everywhere.
- **Judging the whole message.** Any answer that mentions a next step in passing
  ("接下来你可以自行验证") then reads as a stall, so the recovery would fire
  under a finished answer and the model would think again after replying. Only
  the closing statement decides, and a closing question, completion claim, or
  hand-off is terminal.
- **A prompt rule alone.** It is the cheapest half and it ships here, but a
  prompt cannot make a settled message request a tool. The runtime nudge is the
  part that changes the outcome.
- **Refusing to end a turn whose checklist has open items.** The checklist is
  evidence about the report, not proof that more work is available: a blocked
  step and a finished-but-unticked step look identical there. ADR 0355's hidden
  reminder already covers keeping the list current mid-run.
- **Continuing after an output-token truncation in the same change.** That is a
  different failure with its own marker (`SUBAGENT_OUTPUT_TRUNCATED` for a
  delegate); it needs its own decision about the visible truncation contract.

## Consequences

- A stall now costs up to three extra provider requests in that stall episode.
  The visible transcript is unchanged apart from the work that finally happens,
  because the continuation reuses the bubble and the suppressed lifecycle.
- The nudge text changed, so the first request after upgrading misses the
  prompt cache once. The Agent prompt changed too, for the same reason.
- A model that stops mid-task with a forward-looking sentence and no tool call
  can no longer end the run in Agent mode. A genuinely finished task still ends
  on a report without forward-looking intent, which is the heuristic the
  approved-execution path has used since #43.
- `progressTurnRerunAttempted` becomes `progressTurnNudges`; the recovery state
  reset clears it, and a tool-calling response re-arms it.
- Users who want a turn to end at a milestone still have Stop. Nothing about
  Stop, `TaskStop`, or the delegation lifetime changes.
