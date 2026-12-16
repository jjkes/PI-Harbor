import type { Principal, SessionSummary } from "@pi-harbor/agent-host";
import type {
  FsEntry,
  FsReadResult,
  RacpModelListResult,
  RacpProjectSummary,
  RacpProjectWorkspace,
  RacpProjectWorkspaceBranches,
  RacpProjectWorkspaceProbe,
  RacpSessionTeam,
  WorkspaceDiff,
  WorkspaceToolExecute, WorkspaceToolAbort, WorkspaceToolResult, CommandShellOption, WorkspaceFilesRequest,
  WorkspacePluginFilesRequest, WorkspacePluginFilesResult,

} from "@pi-harbor/shared";
/**
 * Everything the RACP server delegates to the Host besides the Agent Host
 * module: session catalog mutations, projects, workspace reads, terminals.
 * `pi-host` implements these on host-core and its filesystem; a test hands
 * the server fakes. The server itself never touches host-core RPC, a
 * filesystem, or a pty, so the boundary of security §7 holds by construction.
 */
export type SessionCreateInput = {
  title?: string;
  projectId?: string;
  workspaceId?: string;
  mode?: "agent" | "plan" | "goal";
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

export type SessionConfigureInput = {
  mode?: "agent" | "plan" | "goal";
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  permissionMode?: "ask" | "accept-edits" | "auto";
};

/** A narrow idle model/thinking change; never carries mode or permission changes. */
export type SessionConfigureModelInput = {
  providerId: string;
  modelId: string;
  thinkingLevel?: string;
};

/** A narrow permission-mode change; never carries mode, model or thinking changes. */
export type SessionConfigurePermissionInput = {
  permissionMode: "ask" | "accept-edits" | "auto";
};

export interface RacpSessionCatalog {
  list(): Promise<SessionSummary[]>;
  create(input: SessionCreateInput, principal: Principal): Promise<SessionSummary>;
  /** Archive an idle session; Hosts without archival omit it. */
  archive?(sessionId: string): Promise<SessionSummary>;
  configure(sessionId: string, input: SessionConfigureInput): Promise<SessionSummary>;
  /** Idle model/thinking change; Hosts that offer `model/list` also implement this. */
  configureModel?(sessionId: string, input: SessionConfigureModelInput): Promise<SessionSummary>;
  /** Idle permission-mode change within the Host ceiling. */
  configurePermission?(sessionId: string, input: SessionConfigurePermissionInput): Promise<SessionSummary>;
  fork(sessionId: string, input: { title?: string; throughMessageId?: string }): Promise<SessionSummary>;
  rename(sessionId: string, title: string): Promise<void>;
  /** Apply the Host's first-prompt fallback title; false when it was refused. */
  deriveTitle(sessionId: string, title: string): Promise<boolean>;
  delete(sessionId: string): Promise<void>;
  compact(sessionId: string): Promise<{ accepted: boolean }>;
}

export type ProjectBrowseEntry = { name: string; path: string };

export interface RacpProjectCatalog {
  list(): Promise<RacpProjectSummary[]>;
  /** Canonicalize and validate a Host directory, register it, return its id. */
  register(path: string): Promise<RacpProjectSummary & { path: string }>;
  /** Directories under `path` (or the user's home when omitted), bounded. */
  browse(path?: string): Promise<{ path: string; parent?: string; entries: ProjectBrowseEntry[] }>;
}

export type RacpProjectWorkspaceCreateInput = {
  name: string;
  remote?: string;
  sourceBranch: string;
  createBranch?: boolean;
  newBranch?: string;
};

/** Project workspace management over RACP; `projectId` resolves on the Host. */
export interface RacpProjectWorkspaceCatalog {
  list(projectId: string): Promise<RacpProjectWorkspace[]>;
  probe(projectId: string): Promise<RacpProjectWorkspaceProbe>;
  branches(projectId: string, options: { remote?: string; refresh?: boolean }): Promise<RacpProjectWorkspaceBranches>;
  create(projectId: string, input: RacpProjectWorkspaceCreateInput): Promise<RacpProjectWorkspace>;
}

export interface RacpWorkspaceAccess {
  list(sessionId: string, path: string): Promise<{ entries: FsEntry[] }>;
  read(sessionId: string, path: string): Promise<FsReadResult>;
  diff(sessionId: string): Promise<WorkspaceDiff>;
}

export type TerminalOpenResult = {
  terminalId: string;
  /** Bounded replay ring, base64 (spec §6.2). */
  replay: string;
  cols: number;
  rows: number;
};

export interface RacpTerminalAccess {
  open(
    sessionId: string,
    options: { cols: number; rows: number },
    sink: (terminalId: string) => { output: (data: string) => void; exit: (code: number | null) => void },
  ): Promise<TerminalOpenResult>;
  input(terminalId: string, data: string): Promise<void>;
  resize(terminalId: string, cols: number, rows: number): Promise<void>;
  interrupt(terminalId: string): Promise<void>;
  close(terminalId: string): Promise<void>;
  /** Re-attach a subscriber after a reconnect; returns the replay ring. */
  attach(terminalId: string, sink: { output: (data: string) => void; exit: (code: number | null) => void }): Promise<TerminalOpenResult | null>;
  detach(terminalId: string): void;
  /** Close every open terminal owned by a session, e.g. on session delete. */
  closeAllForSession(sessionId: string): Promise<void>;
}

export type RacpSessionTeamUpdateInput = {
  expectedRevision: number;
  enabled: boolean;
};

/** Host-owned Team configuration for one local session (ADR 0338). */
export interface RacpSessionTeamCatalog {
  get(sessionId: string): Promise<RacpSessionTeam>;
  configure(sessionId: string, input: RacpSessionTeamUpdateInput): Promise<RacpSessionTeam>;
}

export type RacpHostOperations = {
  sessions: RacpSessionCatalog;
  projects: RacpProjectCatalog;
  workspace: RacpWorkspaceAccess;
  /** Project workspace management offered to an authorized controller. */
  projectWorkspaces?: RacpProjectWorkspaceCatalog;
  /** Session Team-mode read/toggle offered to an authorized controller. */
  sessionTeam?: RacpSessionTeamCatalog;
  /** Display-safe provider/model catalog for controller pickers. */
  models?: { list(): Promise<RacpModelListResult> };
  terminal?: RacpTerminalAccess;
  workspaceFiles?: { read(input: WorkspaceFilesRequest): Promise<unknown> };
  workspacePluginFiles?: { read(input: WorkspacePluginFilesRequest): Promise<WorkspacePluginFilesResult> };
  workspaceTools?: {
    execute(input: WorkspaceToolExecute, owner: { deviceId: string; connectionId: string }): Promise<WorkspaceToolResult>;
    abort(input: WorkspaceToolAbort, owner: { deviceId: string; connectionId: string }): Promise<void>;
    shell(): Promise<CommandShellOption>;
    disconnect(connectionId: string): Promise<void>;
  };
  /** Owner-only: revoke a paired device (spec `session/revoke`). */
  revokeDevice?: (deviceId: string) => Promise<boolean>;
};
