import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Silent checklist progress reminder (ADR 0355).
 *
 * The session checklist moves only when the agent calls TodoWrite. When a run
 * goes several tool batches, or a few minutes and at least two batches,
 * without a committed write while the list still has open items, the next
 * provider request carries one hidden system note asking the agent to bring
 * the list up to date and continue. The note never interrupts a tool and never
 * appears in the conversation. It counts toward the run's limit only once the
 * request that carried it succeeds; the next request then revokes it. A failed
 * response that the runtime retries leaves the reminder due, so the retry
 * carries it again. An abort, or a failure that is not retried, ends the run,
 * and the next run opens a fresh window.
 *
 * Every function here is a pure state transition; the caller owns the clock.
 */

/** Tool batches without a committed write before the agent is reminded. */
export const REMINDER_BATCHES = 8;
/** Time without a committed write before a slow run is reminded. */
export const REMINDER_INTERVAL_MS = 3 * 60_000;
/** A time-based reminder still needs this many batches in its window. */
export const REMINDER_MIN_BATCHES = 2;
/**
 * Delivered reminders in one run that brought no write before the tracker
 * stops. A reminder is delivered once the request that carried it succeeds.
 */
export const REMINDER_MAX_IGNORED = 2;

export type TodoReminderStatus = "pending" | "in_progress" | "completed" | "cancelled";

export type TodoReminderItem = {
  content: string;
  status: TodoReminderStatus;
};

export type TodoReminderState = {
  /**
   * The arguments of the last TodoWrite the host accepted. The host may trim,
   * truncate, or demote items and warns the model when it does. Undefined
   * until this runtime sees one.
   */
  checklist?: readonly TodoReminderItem[];
  lastWriteAt?: number;
  /** Tool batches since the last committed write; the note counts from here. */
  batchesSinceWrite: number;
  /** The reminder window opens at a run start, a write, or a delivered reminder. */
  anchorAt: number;
  batchesSinceAnchor: number;
  /** Delivered reminders in this run that were not followed by a write. */
  ignored: number;
  /**
   * When the request that carries a reminder was built. It stays set until
   * that request succeeds (`confirmTodoReminder`) or the next request drops it.
   */
  claimedAt?: number;
  /** Set by a committed write; the next batch clears it instead of counting. */
  wroteThisBatch: boolean;
};

export function createTodoReminderState(now: number): TodoReminderState {
  return { batchesSinceWrite: 0, anchorAt: now, batchesSinceAnchor: 0, ignored: 0, wroteThisBatch: false };
}

/** A new user-visible run keeps the list and opens a fresh reminder window. */
export function startTodoReminderRun(state: TodoReminderState, now: number): TodoReminderState {
  return { ...withoutClaim(state), anchorAt: now, batchesSinceAnchor: 0, ignored: 0, wroteThisBatch: false };
}

/** A TodoWrite the host committed: it opens a new window, resets the run's count, and drops any unconfirmed claim. */
export function recordTodoWrite(
  state: TodoReminderState,
  todos: readonly TodoReminderItem[],
  now: number,
): TodoReminderState {
  return {
    ...withoutClaim(state),
    checklist: todos.map(({ content, status }) => ({ content, status })),
    lastWriteAt: now,
    batchesSinceWrite: 0,
    anchorAt: now,
    batchesSinceAnchor: 0,
    ignored: 0,
    wroteThisBatch: true,
  };
}

/**
 * Any failed TodoWrite. A call stopped midway may still have committed, so the
 * tracker forgets the list rather than replay one that may be stale; it stays
 * silent until the next committed write.
 */
export function clearTodoChecklist(state: TodoReminderState): TodoReminderState {
  if (state.checklist === undefined && state.lastWriteAt === undefined) return state;
  const { checklist: _checklist, lastWriteAt: _lastWriteAt, ...rest } = state;
  return rest;
}

/** The TodoWrite arguments as checklist items, or nothing when they do not match the tool schema. */
export function todoReminderItems(args: unknown): TodoReminderItem[] | undefined {
  if (!isRecord(args) || !Array.isArray(args.todos)) return undefined;
  const items: TodoReminderItem[] = [];
  for (const todo of args.todos) {
    if (!isRecord(todo) || typeof todo.content !== "string" || !isTodoStatus(todo.status)) return undefined;
    items.push({ content: todo.content, status: todo.status });
  }
  return items;
}

/**
 * One finished tool call: a committed TodoWrite records its list, a failed one
 * forgets it, and every other tool leaves the state as it is.
 */
export function observeTodoToolCall(
  state: TodoReminderState,
  call: { name: string; args: unknown; failed: boolean },
  now: number,
): TodoReminderState {
  if (call.name !== "TodoWrite") return state;
  const todos = call.failed ? undefined : todoReminderItems(call.args);
  return todos ? recordTodoWrite(state, todos, now) : clearTodoChecklist(state);
}

/** A finished tool batch, seen before the next model request. */
export function observeTodoBatch(state: TodoReminderState, toolResultCount: number): TodoReminderState {
  if (toolResultCount <= 0) return state;
  if (state.wroteThisBatch) return { ...state, wroteThisBatch: false };
  return {
    ...state,
    batchesSinceWrite: state.batchesSinceWrite + 1,
    batchesSinceAnchor: state.batchesSinceAnchor + 1,
  };
}

/**
 * The reminder decision for one provider request: the note to attach, if
 * any, and the tracker state after it. A claim still pending here belongs to
 * an earlier request that did not succeed, so it is dropped uncounted and the
 * reminder stays due. Nothing is claimed while the switch is off, outside
 * Agent mode (only an Agent turn can write the checklist), or right after the
 * user's own input.
 */
export function decideTodoReminder(
  state: TodoReminderState,
  request: { enabled: boolean; agentMode: boolean; messages: readonly AgentMessage[]; now: number },
): { state: TodoReminderState; note?: string } {
  const settled = withoutClaim(state);
  if (!request.enabled || !request.agentMode || latestInputIsUser(request.messages)) return { state: settled };
  const claim = claimTodoReminder(settled, request.now);
  return claim ? { state: claim.state, note: claim.text } : { state: settled };
}

/**
 * Claim the reminder for the request about to be sent, or nothing; the
 * per-request gates are `decideTodoReminder`'s. The claim is not counted yet:
 * `confirmTodoReminder` counts it once that request succeeds.
 */
export function claimTodoReminder(
  state: TodoReminderState,
  now: number,
): { state: TodoReminderState; text: string } | undefined {
  if (!hasOpenItems(state.checklist) || state.ignored >= REMINDER_MAX_IGNORED || !reminderDue(state, now)) {
    return undefined;
  }
  return { state: { ...state, claimedAt: now }, text: renderTodoReminder(state, now) };
}

/**
 * The request that carried the reminder succeeded, so the reminder counts
 * toward the run's limit and a new window opens from when it was claimed.
 * Without a pending claim the state is unchanged. A failed or aborted request
 * is never confirmed: a retry drops its claim and carries the reminder again,
 * and a new run drops it along with the old window.
 */
export function confirmTodoReminder(state: TodoReminderState): TodoReminderState {
  if (state.claimedAt === undefined) return state;
  return {
    ...withoutClaim(state),
    anchorAt: state.claimedAt,
    batchesSinceAnchor: 0,
    ignored: state.ignored + 1,
  };
}

function withoutClaim(state: TodoReminderState): TodoReminderState {
  if (state.claimedAt === undefined) return state;
  const { claimedAt: _claimedAt, ...rest } = state;
  return rest;
}

/** The model-facing note. It lists every item, because TodoWrite replaces the whole list. */
export function renderTodoReminder(state: TodoReminderState, now: number): string {
  const minutes = Math.max(1, Math.round((now - (state.lastWriteAt ?? now)) / 60_000));
  const checklist = (state.checklist ?? []).map((item) => `- [${item.status}] ${noteItemText(item.content)}`);
  return [
    "<todo_progress_reminder>",
    `The session checklist has not been updated for ${state.batchesSinceWrite} tool steps (about ${minutes} min). The user watches it live.`,
    "Current checklist (each item's text is a JSON string):",
    ...checklist,
    "If it is stale, call TodoWrite now with the complete updated list: mark finished items completed and the step you are on in_progress. If your work is done, resolve every item before your final answer. You may send TodoWrite in the same response as your next tool call.",
    "If the list is already accurate, or this request is unrelated to it, leave it unchanged and do not call TodoWrite.",
    "The user's instructions always take precedence over this note.",
    "This is an internal bookkeeping note: do not mention it, do not write a status message, do not stop, and do not redo finished work.",
    "</todo_progress_reminder>",
  ].join("\n");
}

/**
 * Host-core stores at most this many characters of an item (`todos.rs`), so
 * the note never quotes more than the host could have kept.
 */
const NOTE_ITEM_MAX_CHARS = 500;

/**
 * One item's text, quoted for the note. Item text is model-written and may echo
 * file or web content, so it goes in as a JSON string with `<`, `>` and the
 * Unicode line breaks JSON leaves raw (U+0085, U+2028, U+2029) escaped: no item
 * can close the note's tag or start a line of its own inside a system section.
 */
function noteItemText(content: string): string {
  const bounded = Array.from(content.trim()).slice(0, NOTE_ITEM_MAX_CHARS).join("");
  return JSON.stringify(bounded).replace(
    /[<>\u0085\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** True when the newest non-system message is the user's own input. */
export function latestInputIsUser(messages: readonly AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const role = messages[index]?.role;
    if (role === "system") continue;
    return role === "user";
  }
  return false;
}

function hasOpenItems(checklist: readonly TodoReminderItem[] | undefined): boolean {
  return checklist?.some((item) => item.status === "pending" || item.status === "in_progress") === true;
}

function reminderDue(state: TodoReminderState, now: number): boolean {
  if (state.batchesSinceAnchor >= REMINDER_BATCHES) return true;
  return now - state.anchorAt >= REMINDER_INTERVAL_MS && state.batchesSinceAnchor >= REMINDER_MIN_BATCHES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTodoStatus(value: unknown): value is TodoReminderStatus {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "cancelled";
}
