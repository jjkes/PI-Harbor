import type {
  RacpPermissionMode,
  RacpPolicy,
  RacpProjectSummary,
  RacpSession,
  RacpSessionMode,
  RacpSessionStatus,
} from "@pi-harbor/shared";

import type { HostSessions } from "./connections";

/*
 * A-04, A-05 and A-06 as pure data (android app design §5.1, §5.2, §7.1).
 *
 * The connection layer knows about sockets; the screens know about components; this
 * file knows what the user is meant to see: what is waiting for them, which
 * sessions are recent, how one Host's sessions group, and which permission level
 * the Host's policy allows a new session to ask for.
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
      sessionCount: host.sessions.length,
      failureKey: host.failureKey,
    })),
    hasHosts: hosts.length > 0,
  };
}

export const SESSION_GROUP_ORDER = ["running", "waiting", "idle", "ended"] as const;
export type SessionGroupKey = (typeof SESSION_GROUP_ORDER)[number];

export type SessionGroup = {
  readonly key: SessionGroupKey;
  readonly labelKey: string;
  readonly sessions: readonly RacpSession[];
};

const GROUP_LABEL_KEYS: Record<SessionGroupKey, string> = {
  running: "mobile.sessions.running",
  waiting: "mobile.sessions.waiting",
  idle: "mobile.sessions.idle",
  ended: "mobile.sessions.ended",
};

function groupOf(status: RacpSessionStatus): SessionGroupKey {
  switch (status) {
    case "running":
      return "running";
    case "waiting_permission":
      return "waiting";
    case "idle":
      return "idle";
    case "aborted":
    case "error":
      return "ended";
  }
}

/**
 * A-05: one Host's sessions grouped by status, newest first inside each group.
 * Empty groups are dropped so a Host with only idle sessions does not render three
 * headings and one row.
 */
export function sessionGroups(sessions: readonly RacpSession[]): readonly SessionGroup[] {
  const buckets = new Map<SessionGroupKey, RacpSession[]>();
  for (const session of sessions) {
    const key = groupOf(session.status);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [session]);
    else bucket.push(session);
  }
  return SESSION_GROUP_ORDER.flatMap((key) => {
    const bucket = buckets.get(key);
    if (bucket === undefined) return [];
    return [
      {
        key,
        labelKey: GROUP_LABEL_KEYS[key],
        sessions: [...bucket].sort((left, right) => updatedAt(right) - updatedAt(left)),
      },
    ];
  });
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
