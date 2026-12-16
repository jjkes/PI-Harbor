/** Shared public types grouped by the owning application domain. */
import type { RemoteWorkspace } from "./workspace.js";
import type { Mode } from "./common.js";
import type { SessionThinkingLevel, ThinkingLevel } from "./models.js";
import type { PermissionMode } from "./permissions.js";
import type { UiMessage } from "./messages.js";
import type { PlanHistoryEntry, PlanningState } from "./plans.js";
import type { SessionWorktreeSummary } from "./worktree.js";
import {
  NATIVE_PI_SESSION_PREFIX,
  parseRemoteSessionId,
} from "../remote-session-id.js";

/**
 * Which authority owns a session's transcript.
 *
 * - `desktop`: this desktop's own host-core (the default; older hosts omit the
 *   field and it is normalized to `desktop`).
 * - `pi-native`: an imported Pi CLI session, read-mostly.
 * - `remote`: a session that lives on a paired remote `pi-host` and is driven
 *   over RACP-WS. The renderer treats it exactly like a `desktop` session apart
 *   from a display badge; the local/remote split is resolved in Electron main.
 */
export type SessionSource = "desktop" | "pi-native" | "remote";

export type SessionCapabilities = {
  canPrompt: boolean;
  canStop: boolean;
  canRefresh: boolean;
  /** Absent preserves the existing local behavior. */
  canConfigureModel?: boolean;
  canAttach?: boolean;
  canSteer?: boolean;
  canQueue?: boolean;
  canResumeQueue?: boolean;
  canEditMessages?: boolean;
  canUseLocalTools?: boolean;
  canUseTerminal?: boolean;
  canReadWorkspace?: boolean;
};

export type SessionSummary = {
  remoteWorkspace?: RemoteWorkspace;
  id: string;
  /** Transcript authority. Omitted by older hosts and normalized to `desktop`. */
  source?: SessionSource;
  /** Display-only remote identity; never a local project path. */
  remoteHostKey?: string;
  remoteHostLabel?: string;
  remoteProjectId?: string;
  remoteWorkspaceLabel?: string;
  /** Native sessions expose only safe actions in the first continuation slice. */
  capabilities?: SessionCapabilities;
  /** Stable machine-readable reason why a native session cannot be continued. */
  readOnlyReason?: string;
  title: string;
  /** Number of messages in the current canonical transcript. */
  messageCount: number;
  projectPath?: string;
  modelId?: string;
  providerId?: string;
  mode: Mode;
  thinkingLevel: SessionThinkingLevel;
  /** Per-session permission mode; `inherit` follows the global default (D115). */
  permissionMode: PermissionMode;
  /**
   * Session `/fast` switch (ADR 0334). Requests use the priority tier only
   * when the selected model also allows it. Older hosts and remote sessions
   * omit it, meaning off.
   */
  fastMode?: boolean;
  /** Effective capability for this session's exact provider/model pair. */
  supportsReasoning?: boolean;
  /** Effective image-input capability for this session's exact model. */
  supportsVision?: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
  /**
   * True when this session is the transcript owned by a scheduled-task run.
   * The automation owns it: the SessionList and global session search hide it,
   * and the Scheduled page is its entry point (`todos`-style automation output).
   * Older hosts omit it, so `undefined` means an ordinary conversation.
   */
  scheduledRun?: boolean;
  /**
   * Present only for an isolated session (ADR 0329): its tools run in its own
   * git worktree. Older hosts and ordinary sessions omit it.
   */
  worktree?: SessionWorktreeSummary;
  /**
   * Present only for a session bound to a project workspace
   * (`.pi/worktree/<name>`): its tools run in that workspace instead of the
   * project root. Mutually exclusive with `worktree`. Host-core derives the
   * root from this binding; the id is never a path.
   */
  workspaceId?: string;
  /** Host-authoritative archive flag; archived sessions are hidden by default. */
  archived?: boolean;
  updatedAt: string;
  createdAt: string;
};

export type SessionDetail = SessionSummary & {
  messages: UiMessage[];
  /** Authoritative metadata scoped to the submitted contracts in this page. */
  planHistory?: PlanHistoryEntry[];
  /** Owning Task for a nested search target; context only, outside page cursors. */
  navigationParent?: UiMessage;
  /** Zero-based offset of the first message returned by a bounded history read. */
  messageStart?: number;
  /** Exclusive physical end of a bounded read; not the deduplicated length. */
  messageEnd?: number;
  hasMoreAfter?: boolean;
  /** True when older messages must be requested with another bounded read. */
  hasMoreBefore?: boolean;
  /** The checkpoint that governs the next model request, i.e. the last of
   * `compactions`. Restored by the runtime on load. */
  compaction?: ContextCompactionRecord;
  /** Every durable checkpoint, oldest first: the transcript shows one row per
   * compaction, the way Codex emits one `ContextCompaction` turn item each. */
  compactions?: ContextCompactionRecord[];
};

/**
 * @deprecated Not surfaced in settings and not persisted through to the
 * runtime. Retained as the runtime's construction-time override, which the
 * tests use to build a compaction-disabled session.
 */
export type ContextCompactionSettings = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
};

export type ContextCompactionRecord = {
  id: string;
  summary: string;
  firstKeptMessageId?: string;
  throughMessageId: string;
  tokensBefore: number;
  usage?: unknown;
  retainedTail?: unknown[];
  details?: unknown;
  providerId?: string;
  modelId?: string;
  createdAt: string;
};

/** What the context inspector shows about the installed checkpoint. */
export type ContextCompactionStatus = {
  /** How many checkpoints this session has installed, oldest counted as 1. */
  generation: number;
  /** Estimated tokens the summary itself occupies in the model context. */
  summaryTokens: number;
  /**
   * Estimated tokens of the whole next request right after this checkpoint
   * was installed. The composer shows it until a newer request reports
   * provider usage (#2015). Absent on checkpoints written before it existed.
   */
  contextTokens?: number;
};

/**
 * One compaction, as the transcript renders it — Codex emits a
 * `ContextCompaction` turn item per compaction and this is its equivalent.
 *
 * Both the durable record and the live `compaction_end` event carry a mark
 * rather than the record itself: a record holds the whole summary and retained
 * tail, which is far too much payload for a stream event.
 */
export type ContextCompactionMark = ContextCompactionStatus & {
  id: string;
  /** Last message the checkpoint covers; the row renders right after it. */
  throughMessageId: string;
  /** False when the window rolled over without asking for a summary. */
  summarized: boolean;
  /**
   * Present when summary generation failed and the checkpoint carries only a
   * recovery notice plus a retained tail; the row must not present that
   * notice as a summary.
   */
  fallback?: ContextCompactionFallback;
};

export type ContextCompactionReason = "manual" | "threshold" | "overflow";
export type ContextCompactionFallback = "retained_tail";

export type MessageRevisionSummary = {
  revisionIndex: number;
  isActive: boolean;
  createdAt: string;
  messageCount: number;
};

export type AgentStatus = {
  sessionId: string;
  isRunning: boolean;
  currentTurnId?: string;
  modelId?: string;
  pendingToolConfirmations: number;
  planningState?: PlanningState;
  pendingPlanId?: string;
  activity?: AgentActivity;
};

/** Bounded provider diagnostics shown while the runtime waits before retrying. */
export type AgentActivityError = {
  code: string;
  message: string;
  providerStatus?: number;
  /** Transport errno behind a NETWORK_ERROR, e.g. ENOTFOUND or ECONNRESET. */
  networkCode?: string;
};

/** Coarse child-agent action shown while the parent waits on delegates. */
export type AgentActivityAgentPhase = "waiting-model" | "thinking" | "tool";

export type AgentActivityAgent = {
  name: string;
  lastPhase?: AgentActivityAgentPhase;
  lastToolName?: string;
};

/** The runtime phase that explains a quiet interval in an active turn. */
export type AgentActivity =
  | { phase: "starting"; since: number }
  | { phase: "waiting-model"; since: number }
  | { phase: "preparing"; since: number }
  | {
      phase: "compacting";
      since: number;
      reason: ContextCompactionReason;
    }
  | { phase: "recovering"; since: number }
  | {
      phase: "retrying";
      since: number;
      attempt: number;
      /** The retry budget is unbounded for this active turn. */
      infinite?: boolean;
      retryDelayMs?: number;
      error?: AgentActivityError;
    }
  | {
      phase: "waiting-subagents";
      since: number;
      subagentCount: number;
      /** Running targets, in wait order, with the latest coarse child action. */
      agents?: AgentActivityAgent[];
    };

/** Host-owned global search, grouped and paginated by session. */
export type SessionMessageMatch = {
  messageId: string;
  role: "user" | "assistant";
  createdAt: string;
  snippet: string;
};

export type SessionSearchHit = {
  session: SessionSummary;
  projectName?: string | null;
  metadataMatch: boolean;
  messageCount: number;
  matches: SessionMessageMatch[];
};

export type SessionSearchPage = {
  hits: SessionSearchHit[];
  nextOffset: number | null;
};

export type SessionSearchContext = {
  /** Read-only canonical text projection; no mutation or model-facing fields. */
  messages: Pick<UiMessage, "id" | "role" | "content" | "createdAt" | "toolName">[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  previousMatchId: string | null;
  nextMatchId: string | null;
};

export type SessionSearchContextRequest = {
  sessionId: string;
  messageId: string;
  query: string;
  direction?: "around" | "before" | "after";
};

/**
 * Provider-side constrained sampling a tool declares, as pi-ai's
 * `Tool.constrainedSampling`: strict JSON Schema sampling, grammar variants
 * keyed by grammar format, or `false` when the tool opts out.
 */
export type SessionContextToolSampling =
  | false
  | { type: "json_schema"; strict: "prefer" | "require" }
  | { type: "grammar"; variants: Partial<Record<string, string>> };

/** One tool declaration the model currently sees, as the provider receives it. */
export type SessionContextTool = {
  name: string;
  description: string;
  /** JSON Schema of the tool arguments. */
  parameters: Record<string, unknown>;
  /** Absent when the tool declares no constrained sampling. */
  constrainedSampling?: SessionContextToolSampling;
};

/**
 * The model-facing context of a session: the system prompt and tool
 * declarations its next request starts from, replayed from the persisted
 * system rows. Message bodies and compaction summaries are not included.
 */
export type SessionContextSnapshot =
  | {
      status: "ready";
      sessionId: string;
      systemPrompt: string;
      tools: SessionContextTool[];
      /** ISO time of the newest system row the snapshot replays. */
      updatedAt: string;
    }
  /** No system state is recorded yet: a fresh session, or one whose record predates it. */
  | { status: "empty"; sessionId: string }
  /**
   * Desktop records no model context for this session: a remote session's
   * lives on its host, and a native Pi CLI session has its own runtime.
   */
  | { status: "unavailable"; sessionId: string; reason: "remote" | "native" };

/**
 * The snapshot for a session whose model context this machine does not
 * record, or null for a local Desktop session. A remote session's context
 * lives on its paired host, which serves no context channel, and the backend
 * router keeps every `remote:` call remote, even while that host is offline.
 * A native Pi CLI session runs its own runtime. The renderer answers these
 * sessions without IPC, and Main applies the same rule to each call it serves.
 *
 * This is also the renderer's fast path, so it declines every id Main would
 * reject: the IPC handler requires a non-empty id of at most 256 characters,
 * and the backend router requires a complete `remote:` id. A declined id falls
 * through to the IPC call, which reports the established error instead.
 */
export function unavailableSessionContext(sessionId: unknown): SessionContextSnapshot | null {
  if (typeof sessionId !== "string") return null;
  const id = sessionId.trim();
  if (!id || id.length > 256) return null;
  if (parseRemoteSessionId(id)) return { status: "unavailable", sessionId: id, reason: "remote" };
  if (id.startsWith(NATIVE_PI_SESSION_PREFIX)) {
    return { status: "unavailable", sessionId: id, reason: "native" };
  }
  return null;
}
