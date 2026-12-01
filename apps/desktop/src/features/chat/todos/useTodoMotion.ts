import { useEffect, useMemo, useRef } from "react";
import type { SessionTodoSnapshot } from "@pi-harbor/shared";
import { useAppStore } from "../../../stores/app-store";
import {
  NO_TODO_MARKS,
  advanceTodoTransitions,
  type TodoMarks,
  type TodoTransitionState,
} from "./todo-transitions";

/**
 * True while the session's checklist can be advancing: an agent turn is
 * running in it. Plan and Goal turns cannot write the checklist (host-core
 * rejects the call), so a step left in progress does not spin during them;
 * approving a plan switches the session to Agent, so its execution does.
 */
export function useTodoLive(sessionId: string): boolean {
  return useAppStore(
    (state) =>
      state.runningSessions[sessionId] === true &&
      state.sessions.find((session) => session.id === sessionId)?.mode === "agent",
  );
}

/**
 * Entrance marks for the snapshot being rendered (see `todo-transitions`).
 *
 * The marks are derived during render against the last committed render, so
 * the first paint of a new revision already carries its entrance class; an
 * effect would paint the new state once without it and animate a frame late.
 * Nothing is stored during render: the committed state moves only after a
 * render commits, so a render React repeats or discards derives the same marks
 * and each update renders once. A commit without a snapshot clears it too, so
 * coming back from a session with no checklist starts from a baseline rather
 * than replaying marks the user already saw.
 */
export function useTodoTransitions(
  sessionId: string,
  snapshot: Pick<SessionTodoSnapshot, "revision" | "todos"> | undefined,
  listVisible: boolean,
): TodoMarks {
  const committed = useRef<TodoTransitionState | undefined>(undefined);
  const next = useMemo(
    () => (snapshot ? advanceTodoTransitions(committed.current, sessionId, snapshot, listVisible) : undefined),
    [sessionId, snapshot, listVisible],
  );
  useEffect(() => {
    committed.current = next;
  }, [next]);
  return next?.marks ?? NO_TODO_MARKS;
}
