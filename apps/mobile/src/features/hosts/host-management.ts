import type {
  RacpPermissionMode,
  RacpProjectSummary,
  RacpProjectWorkspace,
  RacpProjectWorkspaceBranches,
  RacpProjectWorkspaceProbe,
  RacpSession,
  RacpSessionMode,
  RacpSessionTeam,
  RacpSessionTeamMember,
} from "@pi-harbor/shared";

/*
 * Controller management exposed by a Host that negotiated `relayManage`
 * (android app design §5.1/§5.2, ADR relay-session-management).
 *
 * The phone sends ids and names only; the Host resolves project paths,
 * validates the permission ceiling and owns every git worktree.
 */

export type CreateWorkspaceInput = {
  readonly projectId: string;
  readonly name: string;
  readonly remote?: string;
  readonly sourceBranch: string;
  readonly createBranch?: boolean;
  readonly newBranch?: string;
};

export type ManageCreateSessionInput = {
  readonly projectId: string;
  readonly workspaceId?: string;
  readonly mode: RacpSessionMode;
  readonly permissionMode: RacpPermissionMode;
};

export type HostManagement = {
  listProjects(): Promise<readonly RacpProjectSummary[]>;
  createSession(input: ManageCreateSessionInput): Promise<RacpSession>;
  archiveSession(sessionId: string): Promise<RacpSession>;
  listProjectWorkspaces(projectId: string): Promise<readonly RacpProjectWorkspace[]>;
  probeProjectWorkspace(projectId: string): Promise<RacpProjectWorkspaceProbe>;
  listProjectWorkspaceBranches(
    projectId: string,
    options?: { readonly remote?: string; readonly refresh?: boolean },
  ): Promise<RacpProjectWorkspaceBranches>;
  createProjectWorkspace(input: CreateWorkspaceInput): Promise<RacpProjectWorkspace>;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function parseProjects(value: unknown): RacpProjectSummary[] {
  if (!Array.isArray(value)) throw new Error("Invalid project catalog");
  return value.map((entry) => {
    const row = record(entry);
    if (!row || typeof row.id !== "string" || !row.id.trim() || typeof row.label !== "string") {
      throw new Error("Invalid project catalog");
    }
    return { id: row.id, label: row.label, archived: row.archived === true };
  });
}

export function parseWorkspace(value: unknown): RacpProjectWorkspace {
  const row = record(value);
  if (
    !row || typeof row.id !== "string" || !row.id.trim() || typeof row.name !== "string" ||
    typeof row.relativePath !== "string" || typeof row.branch !== "string" ||
    (row.status !== "creating" && row.status !== "active" && row.status !== "missing") ||
    typeof row.createdAt !== "string" || typeof row.updatedAt !== "string"
  ) throw new Error("Invalid project workspace");
  const setupStatus = row.setupStatus === "none" || row.setupStatus === "running" ||
    row.setupStatus === "ok" || row.setupStatus === "failed" ? row.setupStatus : undefined;
  return {
    id: row.id,
    name: row.name,
    relativePath: row.relativePath,
    branch: row.branch,
    status: row.status,
    ...(setupStatus === undefined ? {} : { setupStatus }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function parseWorkspaceList(value: unknown): RacpProjectWorkspace[] {
  if (!Array.isArray(value)) throw new Error("Invalid project workspace list");
  return value.map(parseWorkspace);
}

export function parseProbe(value: unknown): RacpProjectWorkspaceProbe {
  const row = record(value);
  if (!row) throw new Error("Invalid project workspace probe");
  if (row.available === true) {
    return {
      available: true,
      remotes: strings(row.remotes),
      defaultRemote: typeof row.defaultRemote === "string" ? row.defaultRemote : null,
    };
  }
  if (row.available === false) {
    return {
      available: false,
      errorCode: typeof row.errorCode === "string" && row.errorCode ? row.errorCode : "WORKSPACE_UNAVAILABLE",
    };
  }
  throw new Error("Invalid project workspace probe");
}

export function parseBranches(value: unknown): RacpProjectWorkspaceBranches {
  const row = record(value);
  if (!row || typeof row.remote !== "string") throw new Error("Invalid project workspace branches");
  const warning = record(row.warning);
  const warningCode = warning && typeof warning.errorCode === "string" ? warning.errorCode : null;
  return {
    remote: row.remote,
    remotes: strings(row.remotes),
    branches: strings(row.branches),
    defaultBranch: typeof row.defaultBranch === "string" ? row.defaultBranch : null,
    lastUsedBranch: typeof row.lastUsedBranch === "string" ? row.lastUsedBranch : null,
    fetched: row.fetched === true,
    lastFetchedAt: typeof row.lastFetchedAt === "number" && Number.isFinite(row.lastFetchedAt)
      ? Math.trunc(row.lastFetchedAt)
      : null,
    warning: warningCode ? { errorCode: warningCode } : null,
  };
}

export function parseSession(value: unknown): RacpSession {
  const row = record(value);
  if (!row || typeof row.id !== "string" || !row.id.trim() || typeof row.title !== "string") {
    throw new Error("Invalid session response");
  }
  return value as RacpSession;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseTeamMember(value: unknown): RacpSessionTeamMember {
  const row = record(value);
  if (!row || typeof row.agent !== "string" || !row.agent.trim()) {
    throw new Error("Invalid team configuration");
  }
  const enabled = optionalBoolean(row.enabled);
  const model = record(row.model);
  const modelPin = model && typeof model.providerId === "string" && model.providerId.trim() &&
    typeof model.modelId === "string" && model.modelId.trim()
    ? { providerId: model.providerId, modelId: model.modelId }
    : undefined;
  const tools = Array.isArray(row.tools)
    ? row.tools.filter((tool): tool is string => typeof tool === "string" && tool.length > 0).slice(0, 64)
    : undefined;
  const thinkingLevel = typeof row.thinkingLevel === "string" && row.thinkingLevel.trim()
    ? row.thinkingLevel
    : undefined;
  return {
    agent: row.agent,
    ...(enabled === undefined ? {} : { enabled }),
    ...(modelPin === undefined ? {} : { model: modelPin }),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}

export function parseSessionTeam(value: unknown): RacpSessionTeam {
  const row = record(value);
  if (
    !row || typeof row.sessionId !== "string" || !row.sessionId.trim() ||
    typeof row.enabled !== "boolean" ||
    typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
    !Array.isArray(row.members) || row.members.length > 200
  ) {
    throw new Error("Invalid team configuration");
  }
  const reviewGate = optionalBoolean(row.reviewGate);
  const qaGate = optionalBoolean(row.qaGate);
  return {
    sessionId: row.sessionId,
    enabled: row.enabled,
    ...(reviewGate === undefined ? {} : { reviewGate }),
    ...(qaGate === undefined ? {} : { qaGate }),
    members: row.members.map(parseTeamMember),
    revision: row.revision,
  };
}
