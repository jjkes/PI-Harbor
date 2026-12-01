import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionTodo, TodoStatus } from "@pi-harbor/shared";
import { Button } from "./ui";
import { IconCheck, IconChevronDown, IconChevronUp } from "./icons";
import { useSessionTodosRecovery } from "../features/chat/todos/useSessionTodosRecovery";
import { useTodoLive, useTodoTransitions } from "../features/chat/todos/useTodoMotion";
import { formatTimestamp } from "../lib/format-timestamp";
import { useAppStore } from "../stores/app-store";

/**
 * Todo rendering for the composer.
 *
 * Two shapes share the same rows and progress copy:
 *   `TodoDock`  — the standalone dock, kept for callers and tests that mount it
 *                 alone; it owns its disclosure and recovers the snapshot.
 *   `TodoPanel` — the panel form, used inside the shared container, where the
 *                 container owns the disclosure and the tab choice.
 *
 * Keeping the summary in `todoProgress` means the collapsed header and the list
 * can never disagree about progress.
 *
 * Motion follows the run, not the dock (ADR 0355): the working step spins only
 * while the session's agent turn runs, in its row while the list is on screen
 * and in the header otherwise, so at most one spinner shows at a time. A step
 * left in progress after its turn keeps a still bullet labelled as not running.
 */

export type TodoProgress = {
  /** Short label for the collapsed header, e.g. "2/4 done". */
  label: string;
  /** Glyph that carries the same state as the label. */
  symbol: string;
  /** First in-progress row, shown beside the label while collapsed. */
  current: SessionTodo | undefined;
};

export function todoProgress(
  todos: readonly SessionTodo[],
  t: (key: string, options?: Record<string, unknown>) => string,
): TodoProgress {
  const completed = todos.filter((todo) => todo.status === "completed").length;
  const cancelled = todos.filter((todo) => todo.status === "cancelled").length;
  const denominator = todos.length - cancelled;
  const current = todos.find((todo) => todo.status === "in_progress");
  const allCancelled = todos.length > 0 && cancelled === todos.length;
  const finished = todos.every(
    (todo) => todo.status === "completed" || todo.status === "cancelled",
  );
  return {
    label: allCancelled
      ? t("chat.todo.status.cancelled")
      : finished
        ? t("chat.todo.completed", { completed, total: denominator })
        : t("chat.todo.progress", { completed, total: denominator }),
    symbol: allCancelled ? "\u2298" : finished ? "\u2713" : "\u25d0",
    current,
  };
}

/** Hover copy naming when the checklist last changed; none before a first write. */
export function todoUpdatedTitle(
  updatedAt: number,
  locale: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | undefined {
  if (updatedAt <= 0) return undefined;
  const time = formatTimestamp(updatedAt, locale);
  return time ? t("chat.todo.updatedAt", { time }) : undefined;
}

/** Class of the header's current-step line, shared by both shapes. */
export function todoCurrentClass(base: string, live: boolean, entering: boolean): string {
  return `${base}${live ? " is-live" : ""}${entering ? " is-entering" : ""}`;
}

/** The working step's spinner. Reduced motion turns it into a still dot. */
export function TodoSpinner() {
  return <span className="todo-spinner" aria-hidden />;
}

function statusSymbol(status: TodoStatus): string {
  switch (status) {
    case "in_progress":
      return "\u2022";
    case "cancelled":
      return "\u2212";
    default:
      return "";
  }
}

/** The todo list as a container panel: rows only, no disclosure of its own. */
export function TodoPanel({
  todos,
  listId,
  interactive,
  live,
  entering,
  labelledBy,
}: {
  todos: readonly SessionTodo[];
  listId: string;
  /** False while the container is collapsed: the list is mounted but inert. */
  interactive: boolean;
  /** The session's agent turn is running (see `useTodoLive`). */
  live: boolean;
  /** Row indexes that play their entrance (see `useTodoTransitions`). */
  entering?: ReadonlySet<number>;
  labelledBy?: string;
}) {
  // The current step is the first one in progress, as in the header. The host
  // demotes any other, and the row spinner keeps to the same rule regardless.
  const currentIndex = todos.findIndex((todo) => todo.status === "in_progress");
  return (
    <div
      id={listId}
      className="dock-panel"
      role="tabpanel"
      aria-labelledby={labelledBy}
      hidden={!interactive}
    >
      {/* The list scrolls inside its own box rather than truncating (#1319), and
          a keyboard user can reach that scrollport only while it is on screen. */}
      <div className="todo-dock-list" role="list" tabIndex={interactive ? 0 : -1}>
        {todos.map((todo, index) => (
          <TodoRow
            key={`${index}:${todo.content}`}
            todo={todo}
            running={live}
            spinning={live && interactive && index === currentIndex}
            entering={entering?.has(index) ?? false}
          />
        ))}
      </div>
    </div>
  );
}

/** Standalone todo dock: recovers its snapshot and owns its disclosure. */
export function TodoDock({ sessionId }: { sessionId: string }) {
  const { t, i18n } = useTranslation();
  const snapshot = useAppStore((state) => state.sessionTodos[sessionId]);
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const live = useTodoLive(sessionId);
  const marks = useTodoTransitions(sessionId, snapshot, expanded);

  useEffect(() => {
    setExpanded(false);
  }, [sessionId]);

  useSessionTodosRecovery(sessionId);
  if (!snapshot || snapshot.todos.length === 0) return null;

  const progress = todoProgress(snapshot.todos, t);
  const currentIndex = snapshot.todos.findIndex((todo) => todo.status === "in_progress");
  // One spinner at a time: the header carries it only while the list is closed.
  const headerSpins = live && !expanded && progress.current !== undefined;
  return (
    <div className={`todo-dock${expanded ? " is-expanded" : ""}`}>
      <div className="todo-dock-header">
        <span className="todo-dock-header-symbol" aria-hidden>
          {headerSpins ? <TodoSpinner /> : progress.symbol}
        </span>
        <div className="todo-dock-header-copy">
          <span
            className="todo-dock-header-text"
            title={todoUpdatedTitle(snapshot.updatedAt, i18n.language, t)}
          >
            {progress.label}
          </span>
          {progress.current ? (
            <span
              key={progress.current.content}
              className={todoCurrentClass("todo-dock-header-current", live, marks.current)}
              title={progress.current.content}
            >
              {progress.current.content}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          className="todo-dock-toggle"
          aria-label={expanded ? t("chat.todo.collapse") : t("chat.todo.expand")}
          title={expanded ? t("chat.todo.collapse") : t("chat.todo.expand")}
          aria-controls={contentId}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <IconChevronDown size={18} /> : <IconChevronUp size={18} />}
        </Button>
      </div>
      <div id={contentId} className="todo-dock-content" aria-hidden={!expanded}>
        <div className="todo-dock-clip">
          {/* The expanded dock lists every row (#1319): the list scrolls
              inside its own box instead of truncating to a static "N more"
              line, and a keyboard user can reach that scrollport only while
              the disclosure is open. */}
          <div
            className="todo-dock-list"
            role="list"
            tabIndex={expanded ? 0 : -1}
          >
            {snapshot.todos.map((todo, index) => (
              <TodoRow
                key={`${index}:${todo.content}`}
                todo={todo}
                running={live}
                spinning={live && expanded && index === currentIndex}
                entering={marks.rows.has(index)}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/* Only the current step (the first in progress) spins, and only while its turn
   runs and its row is on screen: the list stays mounted behind the disclosure,
   and while it is closed the header carries the spinner, so the same step never
   spins twice. A step left in progress after its turn keeps a still bullet
   labelled as not running. */
function TodoRow({
  todo,
  running,
  spinning,
  entering,
}: {
  todo: SessionTodo;
  /** The session's agent turn is running. */
  running: boolean;
  /** The row carries the turn's one spinner (see the parent's current step). */
  spinning: boolean;
  /** The row's status just changed in front of the user. */
  entering: boolean;
}) {
  const { t } = useTranslation();
  const working = todo.status === "in_progress";
  const label =
    working && !running ? t("chat.todo.inProgressIdle") : t(`chat.todo.status.${todo.status}`);
  const runState = working ? (running ? " is-live" : " is-idle") : "";
  return (
    <div
      className={`todo-dock-row todo-dock-row-${todo.status}${runState}${entering ? " is-entering" : ""}`}
      role="listitem"
    >
      <span className="todo-dock-row-symbol" role="img" aria-label={label} title={label}>
        {todo.status === "completed" ? (
          <IconCheck size={13} aria-hidden />
        ) : spinning ? (
          <TodoSpinner />
        ) : (
          statusSymbol(todo.status)
        )}
      </span>
      <span className="todo-dock-row-content" title={todo.content}>
        {todo.content}
      </span>
    </div>
  );
}
