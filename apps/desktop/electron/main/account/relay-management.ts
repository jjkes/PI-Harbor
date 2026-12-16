/**
 * Account-relay management ports: project inventory, project workspace
 * (git worktree) lifecycle, and Host-authoritative session create/archive.
 *
 * Only project ids, workspace ids and safe display fields cross to a phone;
 * host-core keeps every absolute path. Each operation re-resolves its project
 * on the Host and never accepts a caller-supplied path.
 */
import { basename } from "node:path";
import type { AgentHost, Principal, SessionSummary } from "@pi-harbor/agent-host";
import type {
  RacpProjectCatalog,
  RacpProjectWorkspaceCatalog,
  RacpProjectWorkspaceCreateInput,
  RacpSessionTeamCatalog,
  SessionCreateInput,
} from "@pi-harbor/racp";
import {
  fallbackBuiltinDefinitions,
  NATIVE_PI_SESSION_PREFIX,
  normalizeSubagentName,
  REMOTE_SESSION_PREFIX,
  RacpError,
  type RacpProjectSummary,
  type RacpProjectWorkspace,
  type RacpSessionTeam,
  type RacpSessionTeamMember,
} from "@pi-harbor/shared";
import { toSessionSummary, type HostRpc, type HostSessionRecord } from "@pi-harbor/host-runtime";

const REMOTE_PROJECT_PREFIX = "remote-project:";

type ProjectRow = { id: number; path: string; name?: string };

function requireHost(getHost: () => HostRpc | null): HostRpc {
  const host = getHost();
  if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
  return host;
}

function errorCodeOf(error: unknown): string | undefined {
  const value = error as { data?: { errorCode?: unknown }; errorCode?: unknown } | null;
  const raw = value?.data?.errorCode ?? value?.errorCode;
  return typeof raw === "string" && raw ? raw : undefined;
}

function mapHostError(error: unknown): never {
  const code = errorCodeOf(error);
  const details = code ? { code } : undefined;
  // Host-core messages can contain absolute project paths. The phone localizes
  // by the stable error code; never forward the raw Host message over relay.
  if (code === "NOT_FOUND" || code === "SESSION_NOT_FOUND" || code === "WORKSPACE_NOT_FOUND") {
    throw new RacpError("NOT_FOUND", "the requested resource is unavailable", details ? { details } : undefined);
  }
  if (
    code === "CONFLICT" || code === "WORKSPACE_HAS_RUNNING_SESSIONS" ||
    code === "WORKSPACE_NOT_READY" || code === "WORKSPACE_NAME_EXISTS" ||
    code === "WORKSPACE_PATH_EXISTS" || code === "WORKSPACE_BRANCH_EXISTS" ||
    code === "WORKSPACE_BRANCH_IN_USE" || code === "WORKSPACE_MISSING" ||
    code === "TEAM_REVISION_STALE" || code === "TEAM_NOT_ELIGIBLE"
  ) {
    throw new RacpError("CONFLICT", "the Host refused the operation because of its current state", details ? { details } : undefined);
  }
  if (
    code === "INVALID_PARAMS" || code === "INVALID_ARGUMENT" ||
    code === "WORKSPACE_NAME_INVALID" || code === "WORKSPACE_BRANCH_INVALID" ||
    code === "WORKSPACE_SOURCE_NOT_FOUND" || code === "WORKSPACE_NO_REMOTE" ||
    code === "WORKSPACE_FETCH_FAILED" || code === "WORKSPACE_REMOTE_UNSUPPORTED" ||
    code === "WORKSPACE_ISOLATED_CONFLICT" || code === "WORKSPACE_REPAIR_FAILED" ||
    code === "TEAM_ROSTER_INVALID" ||
    (code?.startsWith("WORKTREE_") ?? false)
  ) {
    throw new RacpError("INVALID_ARGUMENT", "the Host rejected the request", details ? { details } : undefined);
  }
  if (code === "HOST_UNAVAILABLE") {
    throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
  }
  throw new RacpError("INTERNAL", "host operation failed", details ? { details } : undefined);
}

function isLocalProject(row: ProjectRow): boolean {
  return typeof row.path === "string" && row.path.trim().length > 0 && !row.path.startsWith(REMOTE_PROJECT_PREFIX);
}

async function localProjects(host: HostRpc): Promise<ProjectRow[]> {
  const result = await host.call<{ projects?: ProjectRow[] }>("projects.list", {}).catch(mapHostError);
  return (result.projects ?? []).filter(isLocalProject);
}

async function resolveProject(host: HostRpc, projectId: string): Promise<ProjectRow> {
  const id = projectId.trim();
  if (!id) throw new RacpError("INVALID_ARGUMENT", "projectId is required");
  const row = (await localProjects(host)).find((project) => String(project.id) === id);
  if (!row) throw new RacpError("NOT_FOUND", `project ${id} is unknown`);
  return row;
}

function projectSummary(row: ProjectRow): RacpProjectSummary {
  const label = typeof row.name === "string" ? row.name.trim() : "";
  return { id: String(row.id), label: label || basename(row.path), archived: false };
}

function malformedWorkspace(): never {
  throw new RacpError("INTERNAL", "host returned an invalid project workspace");
}

type RawWorkspace = Record<string, unknown>;

function toWorkspace(value: unknown): RacpProjectWorkspace {
  if (!value || typeof value !== "object" || Array.isArray(value)) malformedWorkspace();
  const row = value as RawWorkspace;
  const id = row.id;
  const name = row.name;
  const relativePath = row.relativePath;
  const branch = row.branch;
  const status = row.status;
  const createdAt = row.createdAt;
  const updatedAt = row.updatedAt;
  if (
    typeof id !== "string" || !id.trim() || typeof name !== "string" ||
    typeof relativePath !== "string" || typeof branch !== "string" ||
    (status !== "creating" && status !== "active" && status !== "missing") ||
    typeof createdAt !== "string" || typeof updatedAt !== "string"
  ) malformedWorkspace();
  const setupStatus = row.setupStatus;
  const safeSetupStatus = setupStatus === "none" || setupStatus === "running" ||
    setupStatus === "ok" || setupStatus === "failed" ? setupStatus : undefined;
  return {
    id,
    name,
    relativePath,
    branch,
    status,
    ...(safeSetupStatus === undefined ? {} : { setupStatus: safeSetupStatus }),
    createdAt,
    updatedAt,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

async function rawWorkspaces(host: HostRpc, projectPath: string): Promise<RawWorkspace[]> {
  const result = await host.call<{ workspaces?: unknown }>("projectWorkspace.list", { projectPath }).catch(mapHostError);
  if (!Array.isArray(result.workspaces)) return [];
  return result.workspaces.filter((entry): entry is RawWorkspace =>
    Boolean(entry) && typeof entry === "object" && !Array.isArray(entry));
}

function toTeamMember(value: unknown): RacpSessionTeamMember | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.agent !== "string" || !row.agent.trim()) return null;
  const member: RacpSessionTeamMember = { agent: row.agent };
  if (row.enabled === false) member.enabled = false;
  const model = row.model;
  if (model && typeof model === "object" && !Array.isArray(model)) {
    const pin = model as Record<string, unknown>;
    if (typeof pin.providerId === "string" && pin.providerId.trim() &&
        typeof pin.modelId === "string" && pin.modelId.trim()) {
      member.model = { providerId: pin.providerId, modelId: pin.modelId };
    }
  }
  if (Array.isArray(row.tools)) {
    const tools = row.tools.filter((tool): tool is string => typeof tool === "string" && tool.length > 0).slice(0, 64);
    if (tools.length > 0) member.tools = tools;
  }
  if (typeof row.thinkingLevel === "string" && row.thinkingLevel.trim()) {
    member.thinkingLevel = row.thinkingLevel;
  }
  return member;
}

function toSessionTeam(value: unknown): RacpSessionTeam {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RacpError("INTERNAL", "host returned an invalid team configuration");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.sessionId !== "string" || !row.sessionId.trim() ||
    typeof row.enabled !== "boolean" ||
    typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
    !Array.isArray(row.members)
  ) {
    throw new RacpError("INTERNAL", "host returned an invalid team configuration");
  }
  const members = row.members.slice(0, 200).map(toTeamMember);
  if (members.some((member) => member === null)) {
    throw new RacpError("INTERNAL", "host returned an invalid team configuration");
  }
  return {
    sessionId: row.sessionId,
    enabled: row.enabled,
    ...(row.reviewGate === true ? { reviewGate: true } : {}),
    ...(row.qaGate === true ? { qaGate: true } : {}),
    members: members as RacpSessionTeamMember[],
    revision: row.revision,
  };
}

async function seedTeamMembers(host: HostRpc): Promise<RacpSessionTeamMember[]> {
  const [ownedResult, disabledResult] = await Promise.all([
    host.call<{ subagents?: Array<{ id?: unknown; enabled?: unknown }> }>("agents.list", {}).catch(mapHostError),
    host.call<{ disabled?: unknown }>("agents.disabledBuiltins", {}).catch(() => ({ disabled: [] })),
  ]);
  const disabled = new Set(
    Array.isArray(disabledResult.disabled)
      ? disabledResult.disabled.filter((name): name is string => typeof name === "string")
      : [],
  );
  const names: string[] = [];
  for (const row of ownedResult.subagents ?? []) {
    if (typeof row.id === "string" && row.enabled !== false) names.push(row.id);
  }
  for (const definition of fallbackBuiltinDefinitions()) {
    if (!disabled.has(definition.name)) names.push(definition.name);
  }
  const seen = new Set<string>();
  const members: RacpSessionTeamMember[] = [];
  for (const name of names) {
    const agent = normalizeSubagentName(name);
    if (!agent || seen.has(agent)) continue;
    seen.add(agent);
    members.push({ agent });
  }
  return members;
}

async function fetchSummary(host: HostRpc, sessionId: string): Promise<SessionSummary> {
  const result = await host.call<{ session?: HostSessionRecord | null }>("session.get", {
    id: sessionId,
    messageLimit: 1,
  }).catch(mapHostError);
  if (!result.session) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
  return toSessionSummary(result.session);
}

export function createRelayManagement(deps: {
  getHost: () => HostRpc | null;
  agentHost: AgentHost;
  isSessionBusy?: (sessionId: string) => boolean;
  /** Push a stored Team change into a live runtime before the next `Task`. */
  pushDelegationLaunch?: (sessionId: string) => Promise<void>;
  /** Local Main refresh hint; lets Desktop hide archived sessions and refresh Team state. */
  onSessionChange?: (change: { readonly kind: "created" | "archived" | "team"; readonly sessionId: string }) => void;
}) {
  const { getHost, agentHost } = deps;

  const projects: RacpProjectCatalog = {
    async list() {
      return (await localProjects(requireHost(getHost))).map(projectSummary);
    },
    async register() {
      throw new RacpError("FORBIDDEN", "project registration is not available over relay");
    },
    async browse() {
      throw new RacpError("FORBIDDEN", "project browsing is not available over relay");
    },
  };

  const projectWorkspaces: RacpProjectWorkspaceCatalog = {
    async list(projectId) {
      const host = requireHost(getHost);
      const project = await resolveProject(host, projectId);
      return (await rawWorkspaces(host, project.path)).map(toWorkspace);
    },
    async probe(projectId) {
      const host = requireHost(getHost);
      const project = await resolveProject(host, projectId);
      const result = await host.call<Record<string, unknown>>("projectWorkspace.probe", {
        projectPath: project.path,
      }).catch(mapHostError);
      if (result.available === true) {
        const remotes = stringArray(result.remotes);
        const defaultRemote = typeof result.defaultRemote === "string" ? result.defaultRemote : null;
        return { available: true, remotes, defaultRemote };
      }
      const errorCode = typeof result.errorCode === "string" && result.errorCode
        ? result.errorCode
        : "WORKSPACE_UNAVAILABLE";
      return { available: false, errorCode };
    },
    async branches(projectId, options) {
      const host = requireHost(getHost);
      const project = await resolveProject(host, projectId);
      const result = await host.call<Record<string, unknown>>("projectWorkspace.branches", {
        projectPath: project.path,
        ...(options.remote === undefined ? {} : { remote: options.remote }),
        ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
      }).catch(mapHostError);
      const rawWarning = result.warning && typeof result.warning === "object" && !Array.isArray(result.warning)
        ? result.warning as Record<string, unknown>
        : null;
      const warningCode = rawWarning && typeof rawWarning.errorCode === "string" ? rawWarning.errorCode : null;
      return {
        remote: typeof result.remote === "string" ? result.remote : "",
        remotes: stringArray(result.remotes),
        branches: stringArray(result.branches),
        defaultBranch: stringOrNull(result.defaultBranch),
        lastUsedBranch: stringOrNull(result.lastUsedBranch),
        fetched: result.fetched === true,
        lastFetchedAt: typeof result.lastFetchedAt === "number" && Number.isFinite(result.lastFetchedAt)
          ? Math.trunc(result.lastFetchedAt)
          : null,
        warning: warningCode ? { errorCode: warningCode } : null,
      };
    },
    async create(projectId, input: RacpProjectWorkspaceCreateInput) {
      const host = requireHost(getHost);
      const project = await resolveProject(host, projectId);
      const name = input.name.trim();
      const sourceBranch = input.sourceBranch.trim();
      if (!name || !sourceBranch) throw new RacpError("INVALID_ARGUMENT", "workspace name and sourceBranch are required");
      const newBranch = input.newBranch?.trim();
      if (input.createBranch === true && !newBranch) {
        throw new RacpError("INVALID_ARGUMENT", "newBranch is required when createBranch is set");
      }
      const result = await host.call<{ workspace?: unknown }>("projectWorkspace.create", {
        projectPath: project.path,
        name,
        sourceBranch,
        ...(input.remote?.trim() ? { remote: input.remote.trim() } : {}),
        ...(input.createBranch === undefined ? {} : { createBranch: input.createBranch }),
        ...(newBranch ? { newBranch } : {}),
      }).catch(mapHostError);
      if (!result.workspace) throw new RacpError("INTERNAL", "projectWorkspace.create returned no workspace");
      return toWorkspace(result.workspace);
    },
  };

  const sessions = {
    async create(input: SessionCreateInput, _principal: Principal): Promise<SessionSummary> {
      const host = requireHost(getHost);
      if (!input.projectId?.trim()) throw new RacpError("INVALID_ARGUMENT", "projectId is required");
      const project = await resolveProject(host, input.projectId);
      const workspaceId = input.workspaceId?.trim();
      if (workspaceId) {
        const workspace = (await rawWorkspaces(host, project.path)).find((row) => row.id === workspaceId);
        if (!workspace) throw new RacpError("NOT_FOUND", "the selected project workspace does not exist");
        if (workspace.status !== "active") {
          throw new RacpError("CONFLICT", "the selected project workspace is not active", {
            details: { code: "WORKSPACE_NOT_READY" },
          });
        }
      }
      const result = await host.call<{ session?: HostSessionRecord }>("session.create", {
        projectPath: project.path,
        ...(workspaceId ? { workspaceId } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      }).catch(mapHostError);
      if (!result.session?.id) throw new RacpError("INTERNAL", "session.create returned no session");
      if (input.permissionMode) {
        // host-core's session.create does not apply a direct permission mode;
        // adapters set it explicitly as part of the same creation request.
        await host.call("session.configure", {
          id: result.session.id,
          mode: result.session.mode ?? input.mode ?? "agent",
          permissionMode: input.permissionMode,
        }).catch(mapHostError);
      }
      const summary = await fetchSummary(host, result.session.id);
      deps.onSessionChange?.({ kind: "created", sessionId: summary.id });
      return summary;
    },
    async archive(sessionId: string): Promise<SessionSummary> {
      const host = requireHost(getHost);
      const id = sessionId.trim();
      if (!id) throw new RacpError("INVALID_ARGUMENT", "sessionId is required");
      if (id.startsWith(NATIVE_PI_SESSION_PREFIX) || id.startsWith(REMOTE_SESSION_PREFIX)) {
        throw new RacpError("FORBIDDEN", "only local Host sessions can be archived");
      }
      const before = await fetchSummary(host, id);
      const view = agentHost.describeSession(before);
      if (view.activeTurnId || view.queuedTurnIds.length > 0 || deps.isSessionBusy?.(id) === true) {
        throw new RacpError("CONFLICT", "the session is running; stop it before archiving");
      }
      await host.call("session.archive", { id }).catch(mapHostError);
      const summary = { ...(await fetchSummary(host, id)), archived: true };
      deps.onSessionChange?.({ kind: "archived", sessionId: id });
      return summary;
    },
  };

  const sessionTeam: RacpSessionTeamCatalog = {
    async get(sessionId) {
      const host = requireHost(getHost);
      const id = sessionId.trim();
      if (!id) throw new RacpError("INVALID_ARGUMENT", "sessionId is required");
      if (id.startsWith(NATIVE_PI_SESSION_PREFIX) || id.startsWith(REMOTE_SESSION_PREFIX)) {
        throw new RacpError("FORBIDDEN", "only local Host sessions have team configuration");
      }
      const result = await host.call("session.team.get", { sessionId: id }).catch(mapHostError);
      const team = toSessionTeam(result);
      if (team.sessionId !== id) throw new RacpError("INTERNAL", "host returned a mismatched team configuration");
      return team;
    },
    async configure(sessionId, input) {
      const host = requireHost(getHost);
      const id = sessionId.trim();
      if (!id) throw new RacpError("INVALID_ARGUMENT", "sessionId is required");
      if (id.startsWith(NATIVE_PI_SESSION_PREFIX) || id.startsWith(REMOTE_SESSION_PREFIX)) {
        throw new RacpError("FORBIDDEN", "only local Host sessions have team configuration");
      }
      const current = toSessionTeam(
        await host.call("session.team.get", { sessionId: id }).catch(mapHostError),
      );
      if (current.sessionId !== id) throw new RacpError("INTERNAL", "host returned a mismatched team configuration");
      let members: RacpSessionTeamMember[] | undefined;
      if (input.enabled && !current.enabled && current.revision === 0 && current.members.length === 0) {
        const seeded = await seedTeamMembers(host);
        if (seeded.length > 0) members = seeded;
      }
      const result = await host.call("session.team.set", {
        sessionId: id,
        expectedRevision: input.expectedRevision,
        enabled: input.enabled,
        ...(members === undefined ? {} : { members }),
      }).catch(mapHostError);
      const team = toSessionTeam(result);
      await deps.pushDelegationLaunch?.(id).catch(() => undefined);
      deps.onSessionChange?.({ kind: "team", sessionId: id });
      return team;
    },
  };

  return { projects, projectWorkspaces, sessions, sessionTeam };
}

export type RelayManagement = ReturnType<typeof createRelayManagement>;
