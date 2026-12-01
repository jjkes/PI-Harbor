import type { SessionTodo, SessionTodoSnapshot, TodoStatus } from "@pi-harbor/shared";

/**
 * One-shot entrance marks for the session checklist (ADR 0352).
 *
 * A row plays its entrance once, when a newer snapshot revision moves it into
 * `completed` or `in_progress`; the header's current step plays once when a
 * newer revision names a different step. Marks come only from committed
 * snapshots, so nothing animates for a TodoWrite call that has not executed.
 *
 * Row marks apply only while the list is on screen and are dropped as soon as
 * it leaves, so hiding and showing the list never replays an entrance. The
 * header is always on screen, so its mark depends on revisions alone.
 */

export type TodoMarks = {
  /** Row indexes of the rendered snapshot that play their entrance. */
  rows: ReadonlySet<number>;
  /** The header's current step plays its entrance. */
  current: boolean;
};

export type TodoTransitionState = {
  sessionId: string;
  revision: number;
  todos: readonly SessionTodo[];
  marks: TodoMarks;
};

export const NO_TODO_MARKS: TodoMarks = { rows: new Set<number>(), current: false };

const ENTERING_STATUSES: ReadonlySet<TodoStatus> = new Set<TodoStatus>(["completed", "in_progress"]);

/**
 * Indexes in `next` whose status changed into `completed` or `in_progress`.
 *
 * Rows pair by content, not position: a row inserted or removed in the middle
 * would otherwise shift every later pairing. Rows with equal content pair in
 * order of appearance, and a rewritten row is new, so it plays nothing.
 */
export function changedTodoStatuses(
  previous: readonly SessionTodo[],
  next: readonly SessionTodo[],
): Set<number> {
  const earlier = new Map<string, TodoStatus[]>();
  for (const todo of previous) {
    const queue = earlier.get(todo.content);
    if (queue) queue.push(todo.status);
    else earlier.set(todo.content, [todo.status]);
  }
  const changed = new Set<number>();
  next.forEach((todo, index) => {
    const status = earlier.get(todo.content)?.shift();
    if (status !== undefined && status !== todo.status && ENTERING_STATUSES.has(todo.status)) {
      changed.add(index);
    }
  });
  return changed;
}

function currentStep(todos: readonly SessionTodo[]): string | undefined {
  return todos.find((todo) => todo.status === "in_progress")?.content;
}

/**
 * Move the marks to the snapshot being rendered.
 *
 * Returns `state` itself when nothing changes, so a caller may store the
 * result during render: the second pass over the same input settles.
 */
export function advanceTodoTransitions(
  state: TodoTransitionState | undefined,
  sessionId: string,
  snapshot: Pick<SessionTodoSnapshot, "revision" | "todos">,
  listVisible: boolean,
): TodoTransitionState {
  if (!state || state.sessionId !== sessionId || snapshot.revision < state.revision) {
    // A first sight, a session switch or an older revision is a baseline:
    // nothing changed in front of the user, so nothing plays.
    return { sessionId, revision: snapshot.revision, todos: snapshot.todos, marks: NO_TODO_MARKS };
  }
  if (snapshot.revision > state.revision) {
    const current = currentStep(snapshot.todos);
    return {
      sessionId,
      revision: snapshot.revision,
      todos: snapshot.todos,
      marks: {
        rows: listVisible ? changedTodoStatuses(state.todos, snapshot.todos) : NO_TODO_MARKS.rows,
        current: current !== undefined && current !== currentStep(state.todos),
      },
    };
  }
  // Same revision: the marks stay until the next one, except that a list
  // leaving the screen drops its row marks, so showing it again plays nothing.
  if (!listVisible && state.marks.rows.size > 0) {
    return { ...state, marks: { rows: NO_TODO_MARKS.rows, current: state.marks.current } };
  }
  return state;
}
