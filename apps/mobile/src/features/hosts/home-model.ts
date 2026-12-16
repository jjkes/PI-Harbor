import type {
  RacpPermissionMode,
  RacpPolicy,
  RacpProjectSummary,
  RacpSession,
  RacpSessionMode,
  RacpSessionStatus,
} from "@pi-harbor/shared";

import type { HostProjectInventory, HostSessions } from "./connections";

/*
 * A-04, A-05 and A-06 as pure data (android app design §5.1, §5.2, §7.1).
 *
 * The connection layer knows about sockets; the screens know about components; this
 * file knows what the user is meant to see: what is waiting for them, which
 * sessions are recent, how one Host's projects/workspaces/sessions nest, and
 * which permission level the Host's policy allows a new session to ask for.
 */

/** One session, with the Host it lives on; A-04 mixes Hosts in one list. */
export type SessionRow = {
  readonly hostDeviceId: string;
  readonly hostLabel: string;
  readonly session: RacpSession;
};

export type HomeHost = {
  readonly deviceId: string;
  readonly label: string;
  readonly online: boolean;
  readonly sessionCount: number;
  /** Copy key when this Host could not be listed (§5.1). */
  readonly failureKey: string | null;
};

export type HomeModel = {
  /** Sessions whose Host is waiting for this phone: A-04's first block (§5.1). */
  readonly attention: readonly SessionRow[];
  /** Everything else, newest first. */
  readonly recent: readonly SessionRow[];
  readonly hosts: readonly HomeHost[];
  /** False when the account has no Host to show yet: A-04's empty state. */
  readonly hasHosts: boolean;
};

/** How many recent sessions A-04 lists; the rest are one Host tap away. */
const RECENT_LIMIT = 8;

function updatedAt(session: RacpSession): number {
  const parsed = Date.parse(session.updatedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function newestFirst(left: SessionRow, right: SessionRow): number {
  return updatedAt(right.session) - updatedAt(left.session);
}

/** Only `waiting_permission` is a real "needs you" signal in `session/list` (§5.1). */
function needsReply(status: RacpSessionStatus): boolean {
  return status === "waiting_permission";
}

export function homeModel(hosts: readonly HostSessions[], limit: number = RECENT_LIMIT): HomeModel {
  const rows: SessionRow[] = [];
  for (const host of hosts) {
    for (const session of host.sessions) {
      if (session.archived === true) continue;
      rows.push({ hostDeviceId: host.target.deviceId, hostLabel: host.target.label, session });
    }
  }

  const attention = rows.filter((row) => needsReply(row.session.status)).sort(newestFirst);
  const recent = rows
    .filter((row) => !needsReply(row.session.status))
    .sort(newestFirst)
    .slice(0, limit);

  return {
    attention,
    recent,
    hosts: hosts.map((host) => ({
      deviceId: host.target.deviceId,
      label: host.target.label,
      online: host.target.online && host.state !== "error",
      sessionCount: host.sessions.filter((session) => session.archived !== true).length,
      failureKey: host.failureKey,
    })),
    hasHosts: hosts.length > 0,
  };
}

/** How many sessions a project or workspace group shows before "load more". */
export const DEFAULT_VISIBLE_PROJECT_SESSIONS = 10;

export type WorkspaceSessionNode = {
  readonly key: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly branch: string | null;
  readonly status: "creating" | "active" | "missing" | null;
  readonly sessions: readonly RacpSession[];
};

export type ProjectSessionNode = {
  readonly key: string;
  readonly projectId: string | null;
  /** Project/workspace folder label from the Host, or null for standalone chats. */
  readonly label: string | null;
  readonly sessions: readonly RacpSession[];
  readonly workspaces: readonly WorkspaceSessionNode[];
};

function workspaceLabelOf(session: RacpSession): string | null {
  const value = typeof session.workspaceLabel === "string" ? session.workspaceLabel.trim() : "";
  return value || null;
}

function projectIdOf(session: RacpSession): string | null {
  const value = typeof session.projectId === "string" ? session.projectId.trim() : "";
  return value || null;
}

function workspaceIdOf(session: RacpSession): string | null {
  const value = typeof session.workspaceId === "string" ? session.workspaceId.trim() : "";
  return value || null;
}

type MutableWorkspace = {
  key: string;
  workspaceId: string | null;
  name: string;
  branch: string | null;
  status: "creating" | "active" | "missing" | null;
  sessions: RacpSession[];
  order: number;
  latest: number;
};

type MutableProject = {
  key: string;
  projectId: string | null;
  label: string | null;
  sessions: RacpSession[];
  workspaces: Map<string, MutableWorkspace>;
  order: number;
  latest: number;
};

/**
 * A-05: one Host's sessions grouped like the desktop tree:
 * project folder → optional project workspaces → sessions.
 *
 * `inventory` (when the Host negotiated `relayManage`) supplies empty projects
 * and workspace nodes so a project can offer "new session"/"new workspace"
 * before it has any session. Older Hosts fall back to grouping session labels.
 */
export function taskProjectNodes(
  sessions: readonly RacpSession[],
  inventory?: readonly HostProjectInventory[],
): readonly ProjectSessionNode[] {
  const projects = new Map<string, MutableProject>();
  let projectOrder = 0;

  function ensureProject(key: string, projectId: string | null, label: string | null): MutableProject {
    const existing = projects.get(key);
    if (existing) {
      if (existing.label === null && label !== null) existing.label = label;
      return existing;
    }
    const created: MutableProject = {
      key,
      projectId,
      label,
      sessions: [],
      workspaces: new Map(),
      order: projectOrder,
      latest: 0,
    };
    projectOrder += 1;
    projects.set(key, created);
    return created;
  }

  function ensureWorkspace(
    project: MutableProject,
    key: string,
    workspaceId: string | null,
    name: string,
    branch: string | null,
    status: "creating" | "active" | "missing" | null,
    updated: number,
  ): MutableWorkspace {
    const existing = project.workspaces.get(key);
    if (existing) {
      if (branch === null && existing.branch === null) existing.branch = null;
      return existing;
    }
    const created: MutableWorkspace = {
      key,
      workspaceId,
      name,
      branch,
      status,
      sessions: [],
      order: project.workspaces.size,
      latest: updated,
    };
    project.workspaces.set(key, created);
    return created;
  }

  for (const entry of inventory ?? []) {
    const project = ensureProject(`project:${entry.project.id}`, entry.project.id, entry.project.label);
    for (const workspace of entry.workspaces) {
      const updated = Date.parse(workspace.updatedAt);
      ensureWorkspace(
        project,
        `workspace:${entry.project.id}:${workspace.id}`,
        workspace.id,
        workspace.name,
        workspace.branch,
        workspace.status,
        Number.isNaN(updated) ? 0 : updated,
      );
    }
  }

  const activeSessions = sessions.filter((session) => session.archived !== true);
  for (const session of [...activeSessions].sort((left, right) => updatedAt(right) - updatedAt(left))) {
    const projectId = projectIdOf(session);
    const workspaceId = workspaceIdOf(session);
    const workspaceName = typeof session.workspaceName === "string" && session.workspaceName.trim()
      ? session.workspaceName.trim()
      : workspaceLabelOf(session) ?? workspaceId;
    const projectKey = projectId !== null ? `project:${projectId}` : null;
    const label = workspaceLabelOf(session);
    const fallbackKey = label !== null ? `workspace:${label}` : "standalone";
    const project = projectKey !== null
      ? ensureProject(projectKey, projectId, label ?? projectId)
      : ensureProject(fallbackKey, null, label);
    const updated = updatedAt(session);
    project.latest = Math.max(project.latest, updated);

    if (workspaceId !== null && projectId !== null) {
      const workspaceKey = `workspace:${projectId}:${workspaceId}`;
      const workspace = ensureWorkspace(
        project,
        workspaceKey,
        workspaceId,
        workspaceName ?? workspaceId,
        null,
        "active",
        updated,
      );
      workspace.latest = Math.max(workspace.latest, updated);
      workspace.sessions.push(session);
    } else if (workspaceId !== null) {
      const workspaceKey = `workspace:${workspaceId}`;
      const workspace = ensureWorkspace(project, workspaceKey, workspaceId, workspaceName ?? workspaceId, null, "active", updated);
      workspace.latest = Math.max(workspace.latest, updated);
      workspace.sessions.push(session);
    } else {
      project.sessions.push(session);
    }
  }

  const sortSessions = (rows: readonly RacpSession[]) =>
    [...rows].sort((left, right) => updatedAt(right) - updatedAt(left));

  return [...projects.values()]
    .sort((left, right) => {
      if (left.key === "standalone") return 1;
      if (right.key === "standalone") return -1;
      return right.latest - left.latest || left.order - right.order || left.key.localeCompare(right.key);
    })
    .map((project) => ({
      key: project.key,
      projectId: project.projectId,
      label: project.label,
      sessions: sortSessions(project.sessions),
      workspaces: [...project.workspaces.values()]
        .sort((left, right) => right.latest - left.latest || left.order - right.order || left.name.localeCompare(right.name))
        .map((workspace) => ({
          key: workspace.key,
          workspaceId: workspace.workspaceId,
          name: workspace.name,
          branch: workspace.branch,
          status: workspace.status,
          sessions: sortSessions(workspace.sessions),
        })),
    }));
}

/** The recent batch of one project/workspace group; `expanded` reveals the rest. */
export function visibleProjectSessions(
  group: { readonly sessions: readonly RacpSession[] },
  expanded: boolean,
  limit: number = DEFAULT_VISIBLE_PROJECT_SESSIONS,
): { readonly visible: readonly RacpSession[]; readonly hidden: number } {
  if (expanded) return { visible: group.sessions, hidden: 0 };
  const visible = group.sessions.slice(0, limit);
  return { visible, hidden: group.sessions.length - visible.length };
}

export const SESSION_MODE_LABEL_KEYS: Readonly<Record<RacpSessionMode, string>> = {
  agent: "mobile.sessions.modeAgent",
  plan: "mobile.sessions.modePlan",
  goal: "mobile.sessions.modeGoal",
};

export const PERMISSION_LABEL_KEYS: Readonly<Record<RacpPermissionMode, string>> = {
  ask: "mobile.sessions.permissionAsk",
  "accept-edits": "mobile.sessions.permissionAcceptEdits",
  auto: "mobile.sessions.permissionAuto",
};

/**
 * A-06's permission level. The phone never offers a choice above the Host's ceiling
 * (§5.2), and the Host clamps anyway, so the honest thing to show is the ceiling
 * itself rather than options that would be silently downgraded.
 */
export function permissionForNewSession(policy: RacpPolicy | null): RacpPermissionMode {
  return policy?.remoteMaxPermissionMode ?? "ask";
}

export function permissionLabelKey(mode: RacpPermissionMode): string {
  return PERMISSION_LABEL_KEYS[mode];
}

/** A-06's project list; archived projects are not offered for a new session. */
export function projectOptions(projects: readonly RacpProjectSummary[]): readonly RacpProjectSummary[] {
  return projects.filter((project) => !project.archived);
}
