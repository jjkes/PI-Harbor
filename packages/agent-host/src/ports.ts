import type {
  AgentPromptAttachment,
  AskToolResolution,
  VoiceOrigin,
  RacpItemSummary,
  RacpPermissionMode,
  RacpPlanningState,
  RacpRole,
  SessionThinkingLevel,
} from "@pi-harbor/shared";

/** Who is calling. The local desktop uses an `owner` principal with `pairedDevice`. */
export type Principal = {
  kind?: "account-device";
  subject: string;
  roles: RacpRole[];
  /** The SSH-paired desktop device, exempt from the remote ceiling by default. */
  pairedDevice?: boolean;
  /** Set when Host policy lets approvers use the session's own mode. */
  approverOverride?: boolean;
  connectionId?: string;
};

export interface Clock {
  now(): number;
}

export interface IdSource {
  next(prefix: string): string;
}

/** Rust host-core over the existing stdio JSON-RPC, as seen from the module. */
export interface HostRpcPort {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export type TurnStartRequest = {
  sessionId: string;
  content: string;
  sessionMessageId?: string;
  /** Client-chosen id for the durable user row (D288); the runtime mints one otherwise. */
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  effectivePermissionMode: RacpPermissionMode;
  /**
   * Mode to pin on the durable turn when the input originates remotely.
   * Remote admission always sets it, even when it equals the session mode, so
   * widening the session mid-turn cannot widen the turn. Local callers omit
   * it and keep the session-follows behavior.
   */
  permissionCeiling?: RacpPermissionMode;
  idempotencyKey?: string;
  principal: Principal;
};

/**
 * One more user message for a turn that is already running (`send now` keeps
 * promoted messages adjacent, ADR 0265).
 */
export type TurnSteerRequest = {
  sessionId: string;
  /** The runtime id of the running turn that must receive the input. */
  turnId: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  principal: Principal;
};

/**
 * A failure the runtime adapter behind {@link RuntimePort} reports (design
 * §4.9). Agent Host reads only `code`; each adapter maps its own transport
 * field onto it (Electron Main's `errorCode`, a sidecar RPC code).
 */
export class RuntimePortError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RuntimePortError";
    this.code = code;
  }
}

/**
 * The pi runtime as the module drives it. Electron Main adapts its prompt,
 * stop, abort, and asktool paths to this port; nothing here knows about IPC. */
export interface RuntimePort {
  /** Inject one more user message into a running turn. Optional: a runtime that
   * cannot steer delivers a promoted block as consecutive turns instead. */
  steer?(request: TurnSteerRequest): Promise<{ accepted: boolean }>;
  prompt(request: TurnStartRequest): Promise<{ turnId: string }>;
  stop(sessionId: string, turnId?: string): Promise<{ requested: boolean }>;
  abort(sessionId: string, turnId?: string): Promise<void>;
  respondInput(resolution: AskToolResolution): Promise<void>;
  /** Runtime-side busy state the event stream cannot see, e.g. a manual
   * compaction; a busy session queues instead of starting. */
  isBusy?(sessionId: string): boolean;
}

export type QueuedTurnRecord = {
  id: string;
  sessionId: string;
  principalSubject: string;
  /** Private authorization epoch, derived by Desktop Main, never supplied by the caller. */
  relayScope?: string;
  /** Private durable reservation. A restored token is evidence of uncertain delivery. */
  deliveryToken?: string;
  content: string;
  sessionMessageId?: string;
  /** Client-chosen id for the durable user row (D288). */
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  effectivePermissionMode: RacpPermissionMode;
  /** Pinned durable-turn ceiling; restored entries keep the persisted mode. */
  permissionCeiling?: RacpPermissionMode;
  /**
   * The principal was exempt from the remote ceiling at admission. Delivery
   * re-applies the current non-exempt ceiling to queued entries; an exempt
   * entry keeps its admission mode. Restored entries default to non-exempt,
   * which fails closed if policy tightened while the Host was down.
   */
  permissionCeilingExempt?: boolean;
  idempotencyKey?: string;
  /** Stable hash of the input, so a reused key with different input is a conflict. */
  inputHash: string;
  /** Set only for promoted entries; the delivery order puts them first, in
   * ascending priority (click order), then the rest in arrival order. */
  priority?: number;
  createdAt: number;
};

/** Direction of one queue reorder step. */
export type QueueReorderDirection = "up" | "down";

/** Durable queue storage. The first implementation is in memory; host-core
 * persists the same records under its own ADR (D375). */
export interface QueueStore {
  listAll(): Promise<QueuedTurnRecord[]>;
  push(record: QueuedTurnRecord): Promise<void>;
  /** Durable stores implement this pair. Only a fresh claim permits dispatch. */
  claim?(sessionId: string, id: string): Promise<string | null>;
  settle?(id: string, deliveryToken: string, outcome: "complete" | "release"): Promise<boolean>;
  /** Legacy stores only: restore a removed head with its original priority and metadata. */
  requeueFront?(record: QueuedTurnRecord): Promise<void>;
  remove(id: string): Promise<boolean>;
  /** Promote one entry to the end of its session's priority block ("send now"). */
  prioritize?(id: string): Promise<void>;
  /** Swap one entry with its adjacent non-prioritized neighbour; `false` when
   * nothing moved. */
  reorder?(id: string, direction: QueueReorderDirection): Promise<boolean>;
}

export type SessionSummary = {
  id: string;
  title: string;
  projectId?: string;
  workspaceLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  /** Host-authoritative archive flag; archived sessions stay out of session lists. */
  archived?: boolean;
  /** Private session-root identity used only for final local admission checks. */
  workspaceIdentity?: string | null;
  mode: "agent" | "plan" | "goal";
  permissionMode: RacpPermissionMode;
  /** Host session model configuration, when the adapter exposes it. */
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  planningState?: RacpPlanningState;
  createdAt: string;
  updatedAt: string;
};

/** Session metadata and transcript pages, adapted from host `session.get`. */
export interface SessionPort {
  get(sessionId: string): Promise<SessionSummary | null>;
  history(
    sessionId: string,
    options: { limit: number; beforeItemId?: string },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean }>;
  /**
   * Find one durable user message by its client-chosen id (detailed design
   * §4.14). Optional: an adapter without a persisted message index omits it.
   */
  findMessage?(
    sessionId: string,
    userMessageId: string,
  ): Promise<{ found: boolean; turnId?: string }>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

export class RandomIds implements IdSource {
  next(prefix: string): string {
    const random = Math.random().toString(36).slice(2, 12);
    return `${prefix}_${Date.now().toString(36)}${random}`;
  }
}

export class MemoryQueueStore implements QueueStore {
  private readonly records: QueuedTurnRecord[] = [];

  /** Delivery order: promoted entries first in click order, then explicit queue order. */
  async listAll(): Promise<QueuedTurnRecord[]> {
    const promoted = this.records
      .filter((record): record is QueuedTurnRecord & { priority: number } => record.priority !== undefined)
      .sort((a, b) => a.priority - b.priority);
    const rest = this.records.filter((record) => record.priority === undefined);
    return [...promoted, ...rest];
  }

  async push(record: QueuedTurnRecord): Promise<void> {
    this.deleteRecord(record.id);
    // Seed by arrival time, preserving ties and any explicit moves already made.
    const next = this.records.findIndex((entry) => entry.createdAt > record.createdAt);
    this.records.splice(next < 0 ? this.records.length : next, 0, record);
  }

  async requeueFront(record: QueuedTurnRecord): Promise<void> {
    this.deleteRecord(record.id);
    this.records.unshift(record);
  }

  async reorder(id: string, direction: QueueReorderDirection): Promise<boolean> {
    const index = this.records.findIndex((entry) => entry.id === id);
    const current = this.records[index];
    if (!current || current.priority !== undefined) return false;
    const step = direction === "up" ? -1 : 1;
    for (let i = index + step; i >= 0 && i < this.records.length; i += step) {
      const other = this.records[i];
      if (other?.sessionId !== current.sessionId || other.priority !== undefined) continue;
      this.records[index] = other;
      this.records[i] = current;
      return true;
    }
    return false;
  }

  async remove(id: string): Promise<boolean> {
    return this.deleteRecord(id);
  }

  private deleteRecord(id: string): boolean {
    const index = this.records.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.records.splice(index, 1);
    return true;
  }
}
