import { useEffect, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { SessionTodo } from "@pi-harbor/shared";
import type { BackgroundTaskOutput, BackgroundTaskSummary } from "../lib/api";
import { Button } from "./ui";
import { IconChevronDown, IconChevronUp } from "./icons";
import { TodoPanel, TodoSpinner, todoCurrentClass, todoProgress, todoUpdatedTitle } from "./TodoDock";
import { useAppStore } from "../stores/app-store";
import { useBackgroundTasks } from "../features/chat/background-tasks/useBackgroundTasks";
import { useDockView } from "../features/chat/background-tasks/useDockView";
import { useSessionTodosRecovery } from "../features/chat/todos/useSessionTodosRecovery";
import { useTodoLive, useTodoTransitions } from "../features/chat/todos/useTodoMotion";
import { SubagentDockPanel } from "../features/chat/subagent-dock/SubagentDockPanel";
import { useSessionDelegations } from "../features/chat/subagent-dock/useSessionDelegations";
import { useRetiredRounds } from "../features/chat/subagent-dock/retired-rounds-store";
import { GoalDockRow } from "../features/chat/goal-dock/GoalDockRow";
import { dockGoalFor } from "../features/chat/goal-dock/dock-goal";
import { selectTeamSession, useTeamStore } from "../features/team/team-store";
import { TeamRosterPicker } from "../features/team/TeamRosterPicker";
import { liveSessionDelegations, retiredDelegationIds } from "../lib/subagent-rounds";
import { subagentWorkPanelTab } from "../lib/work-panel-tabs";

/**
 * The composer's shared container: the session's current Goal, its todo list,
 * its background tasks, and its subagents.
 *
 * Layout: one container, one header. The header carries the progress summary, a
 * live count, the tab list and the chevron; collapsing hides only the panels, so
 * the tabs stay reachable while collapsed. A single tab whose side is empty is
 * not rendered, and a container with nothing to show renders nothing at all.
 * The Subagent page is the exception to "empty side, no tab": while Team is on
 * it is offered before the first delegate exists. A session without local
 * tools (a remote one) has no checklist or background tasks, so only that page
 * can show there.
 *
 * A Goal being executed sits above the header and outside the disclosure, so a
 * collapsed container still names the goal the work serves; a Goal alone is
 * one status line with nothing to expand.
 *
 * The container owns the disclosure and the tab choice; the panels only render
 * their content. Filtering and removal live in `useBackgroundTasks`, the
 * session's delegates in `useSessionDelegations`, and the tab, the collapse and
 * the badges in `useDockView`, so this file stays presentational.
 */
export function TaskDock({
  sessionId,
  localTools = true,
}: {
  sessionId: string;
  /** False for a session that cannot use local tools: no checklist, no background tasks. */
  localTools?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const snapshot = useAppStore((state) => state.sessionTodos[sessionId]);
  const checkpoint = useAppStore((state) => state.planCheckpoints[sessionId]);
  const session = useAppStore((state) => state.sessions.find((item) => item.id === sessionId));
  const panelId = useId();

  // The container now owns the todo read, so it recovers the snapshot the same
  // way the standalone dock did.
  useSessionTodosRecovery(sessionId, localTools);

  const todos = (localTools ? snapshot?.todos : undefined) ?? [];
  const hasTodo = todos.length > 0;

  const progress = useMemo(
    () => (hasTodo ? todoProgress(todos, t) : null),
    [hasTodo, todos, t],
  );

  // Pending approvals stay on the approval bar and settled runs on the
  // transcript card, so only an executing Goal reaches the dock.
  const goal = useMemo(() => dockGoalFor(checkpoint), [checkpoint]);

  const {
    tasks,
    sessionTasks,
    registryTasks,
    expandedId,
    output,
    toggleOutput,
    stop,
    remove,
    error,
    stoppingIds,
  } = useBackgroundTasks(sessionId, localTools);
  // Every delegate of the session, drawn as one graph on the subagents tab.
  const delegations = useSessionDelegations(sessionId);
  // Rounds the user put away are out of the live view: their nodes leave the
  // graph, their tabs close, and the transcript keeps its own folded line.
  const retiredRounds = useRetiredRounds(sessionId);
  const liveDelegations = useMemo(
    () => liveSessionDelegations(delegations, retiredRounds),
    [delegations, retiredRounds],
  );
  // A folded round's panels close with it. The ids are read from the full
  // reading, not the live one, because the retired nodes are exactly the ones
  // the live view no longer holds.
  const closeWorkPanelTab = useAppStore((state) => state.closeWorkPanelTab);
  const isActiveSession = useAppStore((state) => state.activeSessionId === sessionId);
  const retiredIds = useMemo(
    () => retiredDelegationIds(delegations, retiredRounds).join(" "),
    [delegations, retiredRounds],
  );
  useEffect(() => {
    if (!isActiveSession || !retiredIds) return;
    for (const id of retiredIds.split(" ")) {
      closeWorkPanelTab(subagentWorkPanelTab(id).id);
    }
  }, [closeWorkPanelTab, isActiveSession, retiredIds]);
  // Team on keeps the Subagent page offered before the first delegate exists.
  const teamEnabled = useTeamStore(
    (state) => selectTeamSession(sessionId)(state).config?.enabled === true,
  );
  // The container owns the todo read, so it hands the view state every side:
  // one tab rule then decides both the visible panel and whether new work
  // needs a badge.
  const {
    activeTab,
    openTasksTab,
    openTodoTab,
    openSubagentsTab,
    collapsed,
    setCollapsed,
    badge,
    badgeText,
    subagentBadge,
    subagentBadgeText,
  } = useDockView(sessionId, {
    todos,
    registryTasks,
    sessionTasks,
    visibleTasks: tasks,
    subagents: liveDelegations.nodes,
    teamEnabled,
  });
  // The checklist is on screen only while the container is open on its tab:
  // the working step spins in its row then and in the header otherwise, so
  // one spinner shows at a time (ADR 0352).
  const todoListVisible = hasTodo && !collapsed && activeTab === "todo";
  const todoLive = useTodoLive(sessionId);
  const todoMarks = useTodoTransitions(sessionId, localTools ? snapshot : undefined, todoListVisible);

  // The task side is the rows its panel lists, so registry history, a row past
  // its post-exit grace window and a removed row keep no tab, header count or
  // container of their own.
  const hasTasks = tasks.length > 0;
  const hasSubagents = liveDelegations.items.length > 0;
  // Team on offers the Subagent page even while nothing has been delegated.
  const hasSubagentSide = hasSubagents || teamEnabled;
  const running = tasks.filter((task) => task.state === "running").length;
  const runningSubagents = liveDelegations.summary.running;
  const showTabs = [hasTodo, hasTasks, hasSubagentSide].filter(Boolean).length > 1;

  if (!hasTodo && !hasTasks && !hasSubagentSide && !error) {
    return goal ? (
      <div className="dock">
        <GoalDockRow sessionId={sessionId} goal={goal} />
      </div>
    ) : null;
  }

  // The tab rule only lands on a side with content, so a remembered tab that
  // lost its content falls back to another side.
  const tab = activeTab;

  // Without a checklist, the header describes the side on screen.
  const subagentHeader = !progress && tab === "subagents";
  const subagentCount = t("chat.subagentCount", { count: liveDelegations.summary.total });
  // Team on names the page, and drops the count while nothing is delegated.
  const subagentHeaderText = teamEnabled
    ? liveDelegations.summary.total > 0
      ? `${t("team.title")} · ${subagentCount}`
      : t("team.title")
    : subagentCount;
  const headerText = progress
    ? progress.label
    : subagentHeader
      ? subagentHeaderText
      : t("backgroundTasks.headerCount", { count: tasks.length });
  const liveCount = subagentHeader ? runningSubagents : running;
  const headerSpins = todoLive && !todoListVisible && progress?.current !== undefined;
  // Hovering the checklist progress names when the checklist last changed.
  const updatedTitle =
    progress && snapshot ? todoUpdatedTitle(snapshot.updatedAt, i18n.language, t) : undefined;

  return (
    <div className={`dock${collapsed ? "" : " is-expanded"}`}>
      {goal ? <GoalDockRow sessionId={sessionId} goal={goal} /> : null}
      <div className="dock-header">
        <button
          type="button"
          className="dock-header-main"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          aria-label={
            collapsed
              ? t("taskDock.expand", { label: headerText })
              : t("taskDock.collapse", { label: headerText })
          }
          onClick={() => setCollapsed(!collapsed)}
        >
          <span className="dock-header-symbol" aria-hidden>
            {headerSpins ? <TodoSpinner /> : progress ? progress.symbol : "\u25d0"}
          </span>
          <span className="dock-header-copy">
            <span className="dock-header-text" title={updatedTitle}>
              {headerText}
            </span>
            {progress?.current ? (
              <span
                key={progress.current.content}
                className={todoCurrentClass("dock-header-current", todoLive, todoMarks.current)}
                title={progress.current.content}
              >
                {progress.current.content}
              </span>
            ) : null}
          </span>
          {liveCount > 0 ? (
            <span className="dock-live">
              <span className="dock-live-dot" aria-hidden />
              <span className="dock-live-label">
                {t("taskDock.runningCount", { count: liveCount })}
              </span>
            </span>
          ) : null}
        </button>

        {showTabs ? (
          <div className="dock-tablist is-inline" role="tablist" aria-label={t("taskDock.title")}>
            {hasTodo ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-todo-tab`}
                aria-controls={`${panelId}-todo`}
                aria-selected={tab === "todo"}
                tabIndex={tab === "todo" ? 0 : -1}
                className={`dock-tab${tab === "todo" ? " is-active" : ""}`}
                onClick={openTodoTab}
              >
                {t("taskDock.tabTodo")}
              </button>
            ) : null}
            {hasTasks ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-tasks-tab`}
                aria-controls={`${panelId}-tasks`}
                aria-selected={tab === "tasks"}
                tabIndex={tab === "tasks" ? 0 : -1}
                className={`dock-tab${tab === "tasks" ? " is-active" : ""}`}
                onClick={openTasksTab}
              >
                {t("taskDock.tabTasks")}
                {badge > 0 ? (
                  <span
                    className="dock-tab-badge"
                    aria-label={t("taskDock.newTasks", { count: badge })}
                  >
                    {badgeText}
                  </span>
                ) : null}
              </button>
            ) : null}
            {hasSubagentSide ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-subagents-tab`}
                aria-controls={`${panelId}-subagents`}
                aria-selected={tab === "subagents"}
                tabIndex={tab === "subagents" ? 0 : -1}
                className={`dock-tab${tab === "subagents" ? " is-active" : ""}`}
                onClick={openSubagentsTab}
              >
                {t("taskDock.tabSubagents")}
                {/* Running work outranks the badge: a live count already says
                    there is something to look at. The number stays short so
                    the inline tab list never wraps. */}
                {runningSubagents > 0 ? (
                  <span
                    className="dock-live"
                    aria-label={t("taskDock.runningCount", { count: runningSubagents })}
                  >
                    <span className="dock-live-dot" aria-hidden />
                    {runningSubagents}
                  </span>
                ) : subagentBadge > 0 ? (
                  <span
                    className="dock-tab-badge"
                    aria-label={t("taskDock.newSubagents", { count: subagentBadge })}
                  >
                    {subagentBadgeText}
                  </span>
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          className="dock-toggle"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          aria-label={
            collapsed
              ? t("taskDock.expand", { label: headerText })
              : t("taskDock.collapse", { label: headerText })
          }
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <IconChevronUp size={18} /> : <IconChevronDown size={18} />}
        </Button>
      </div>

      <div id={panelId} className="dock-content" aria-hidden={collapsed}>
        <div className="dock-clip">
          {error ? (
            <p className="background-task-error" role="alert">
              {t(`backgroundTasks.${error === "remove" ? "removeFailed" : `${error}Failed`}`)}
            </p>
          ) : null}
          {hasTodo ? (
            <TodoPanel
              todos={todos}
              listId={`${panelId}-todo`}
              interactive={todoListVisible}
              live={todoLive}
              entering={todoMarks.rows}
            />
          ) : null}
          {hasTasks ? (
            <TaskPanel
              listId={`${panelId}-tasks`}
              hidden={tab !== "tasks"}
              tasks={tasks}
              expandedId={expandedId}
              output={output}
              stoppingIds={stoppingIds}
              onToggleOutput={toggleOutput}
              onStop={(id) => void stop(id)}
              onRemove={remove}
            />
          ) : null}
          {hasSubagentSide ? (
            <SubagentDockPanel
              listId={`${panelId}-subagents`}
              sessionId={sessionId}
              delegations={liveDelegations}
              interactive={!collapsed && tab === "subagents"}
              team={teamEnabled}
              members={teamEnabled && session ? (
                <TeamRosterPicker key={session.id} session={session} delegations={liveDelegations} />
              ) : undefined}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Task rows. `Output` and `Stop`/`Remove` sit outside the row body so the
 * clickable band never swallows a control, and the whole row stays one line:
 * a long command ellipsizes with its full text in `title`.
 */
function TaskPanel({
  listId,
  hidden,
  tasks,
  expandedId,
  output,
  stoppingIds,
  onToggleOutput,
  onStop,
  onRemove,
}: {
  listId: string;
  /** True while another tab's panel is the one on screen. */
  hidden: boolean;
  tasks: readonly BackgroundTaskSummary[];
  expandedId: string | null;
  output: BackgroundTaskOutput | null;
  stoppingIds: ReadonlySet<string>;
  onToggleOutput: (id: string) => void;
  onStop: (id: string) => void;
  onRemove: (id: string) => boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={listId}
      className="dock-panel"
      role="tabpanel"
      aria-labelledby={`${listId}-tab`}
      hidden={hidden}
    >
      <div className="task-list">
        {tasks.map((task) => {
          const running = task.state === "running";
          const stopping = stoppingIds.has(task.id);
          const expanded = expandedId === task.id;
          const meta = [
            t(`backgroundTasks.${task.state}`),
            running ? formatElapsed(task.elapsedMs) : null,
            task.exitCode !== undefined ? String(task.exitCode) : null,
          ].filter(Boolean).join(" \u00b7 ");
          return (
            <div
              key={task.id}
              className="task-row"
              data-state={task.state}
              data-expanded={expanded ? "true" : undefined}
            >
              <div className="task-band">
                <div
                  className="task-main"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => onToggleOutput(task.id)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onToggleOutput(task.id);
                    }
                  }}
                >
                  <span className="task-state" aria-hidden />
                  <span className="task-command" title={task.command}>{task.command}</span>
                  <span className="task-meta">{meta}</span>
                </div>
                {running ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="task-action is-stop"
                    onClick={() => onStop(task.id)}
                    disabled={stopping}
                  >
                    {stopping ? t("backgroundTasks.stopping") : t("backgroundTasks.stop")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="task-action"
                    onClick={() => onRemove(task.id)}
                  >
                    {t("backgroundTasks.dismiss")}
                  </Button>
                )}
              </div>
              {expanded ? (
                <pre className="task-output">{formatOutput(output, task.id)}</pre>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** Characters shown when a finished task produced no output at all. */
const NO_OUTPUT = "\u2014";

function formatOutput(output: BackgroundTaskOutput | null, id: string): string {
  if (!output || output.id !== id) return "";
  const tail = (text: string, limit: number) =>
    text.length > limit ? `\u2026${text.slice(-limit)}` : text;
  return [tail(output.stdout, 8000), tail(output.stderr, 4000)]
    .filter((part) => part.length > 0)
    .join("\n---\n")
    .trim() || NO_OUTPUT;
}

export type { SessionTodo };
