import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentPromptAttachment,
  AgentStatus,
  AskToolRequest,
  PlanningStateEvent,
  RacpApprovalRequest,
  RacpApprovalResponse,
  RacpApprovalResult,
  RacpCursor,
  RacpInputRequest,
  RacpInputResponse,
  RacpItemSummary,
  RacpItemType,
  RacpLimits,
  RacpOperation,
  RacpPermissionMode,
  RacpPlanningState,
  RacpPolicy,
  RacpRequestContext,
  RacpRole,
  RacpSession,
  RacpSessionSnapshot,
  RacpSessionStatus,
  RacpTurn,
  RacpTurnAdmission,
  RacpTurnOrigin,
  UiMessage,
  VoiceOrigin,
} from "@pi-harbor/shared";
import {
  RACP_ACTIVE_TURN_STATUSES,
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  RELAY_SUBJECT_PREFIX,
  applyMessageUpdate,
  askToolOptionLabel,
  deltaStreamPayloadFits,
  effectiveRemotePermissionMode,
  racpKindForAgentEvent,
  parseAccountDeviceSubject,
  rolesAllowOperation,
} from "@pi-harbor/shared";

import { ApprovalBroker, type ApprovalPort } from "./approvals.js";
import { BusyDeliveryRetries } from "./busy-delivery-retries.js";
import { racpError } from "./errors.js";
import { EventHub, type SubscribeParams, type SubscribeResult, type SubscriptionSink } from "./event-log.js";
import {
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedTurnRecord,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
} from "./ports.js";
import { abortPrincipalTurn, allowsImplicitResume, controlPrincipalSessions, type TurnEndReason } from "./principal-control.js";
import { TurnQueue, type QueueDelivery } from "./turn-queue.js";

export type { TurnEndReason } from "./principal-control.js";

export type AgentHostOptions = {
  runtime: RuntimePort;
  sessions: SessionPort;
  approvals: ApprovalPort;
  queueStore?: QueueStore;
  /** Main-private grant binding. Never read a scope from request parameters. */
  relayScopeForPrincipal?: (subject: string) => string | undefined;
  /**
   * Resolve the device that started a turn (detailed design §4.12). Called
   * whenever a turn view or turn event is produced; never cached and never
   * read from a `Principal`. Main supplies it from the signed account ledger.
   */
  resolveOrigin?: (principalSubject: string) => RacpTurnOrigin | undefined;
  /** Recheck trust before queue delivery, including promoted steering input. */
  authorizeDelivery?: (record: QueuedTurnRecord) => "deliver" | "defer" | "cancel";
  clock?: Clock;
  ids?: IdSource;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy> | { get(): Readonly<RacpPolicy> };
  /** Lifetime for approvals raised while no remote subscriber is attached. */
  localApprovalLifetimeMs?: number;
  /** Whether Host policy lets remote approvers grant `allow-session`. */
  allowRemoteSessionGrants?: boolean;
  /** Bound on the transcript page in a snapshot. */
  snapshotItems?: number;
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = {
  turn: RacpTurn;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
};

export type StartTurnParams = {
  sessionId: string;
  idempotencyKey?: string;
  /** Main-private identity captured when authorizing a Live work scope. */
  expectedWorkspaceIdentity?: string | null;
  admission?: RacpTurnAdmission;
  input: {
    text: string;
    attachments?: AgentPromptAttachment[];
    sessionMessageId?: string;
    /** Client-chosen id for the durable user row (D288). */
    userMessageId?: string;
    voiceOrigin?: VoiceOrigin;
  };
  context: RacpRequestContext;
};

export type StartTurnResult = { accepted: true; turn: RacpTurn; cursor: RacpCursor };

export type AgentWorkSnapshot = {
  sessionId: string;
  mode: "agent" | "plan" | "goal";
  state: "idle" | "running" | "waiting-permission" | "waiting-input" | "finalizing";
  activeTurnId?: string;
  activeTurnStatus?: RacpTurn["status"];
  queue: Array<{ queueEntryId: string; position: number }>;
  revision: number;
};

export type AttachParams = {
  sessionId: string;
  role?: RacpRole;
  after?: RacpCursor;
  includeSnapshot?: boolean;
};

export type AttachResult = {
  session: RacpSession;
  role: RacpRole;
  replayComplete: boolean;
  resyncReason?: "epoch" | "evicted" | "ahead";
  snapshot?: RacpSessionSnapshot;
};

type TurnRecord = RacpTurn & {
  /** A queued input consumed by another turn cannot be canceled retroactively. */
  deliveredIntoTurnId?: string;
  /** Only this input is reserved while runtime delivery is in flight. */
  deliveryPending?: boolean;
  /** The runtime's own turn id when it differs from the RACP id (queued turns). */
  runtimeTurnId?: string;
  principalSubject?: string;
  relayScope?: string;
  abortReason?: TurnEndReason;
};

type DecisionBinding = { sessionId: string; turnId: string; isAuthorized: () => boolean };

function validateRelayAnswers(request: RacpInputRequest, answers: RacpInputResponse["answers"]): void {
  if (!request.questions.length) throw racpError("INVALID_ARGUMENT", "missing questions");
  for (const [index, question] of request.questions.entries()) {
    const values = answers[index];
    if (values === null) continue; // Explicit skip, never an empty selection.
    const options = new Set(question.options);
    if (!Array.isArray(values) || !values.length || (!question.multiSelect && values.length !== 1) ||
        new Set(values).size !== values.length || values.some(value => typeof value !== "string" ||
          !value.trim() || (options.size > 0 && !options.has(value)))) {
      throw racpError("INVALID_ARGUMENT", "invalid answer for the requested question");
    }
  }
}

type SessionState = {
  id: string;
  revision: number;
  status: RacpSessionStatus;
  planningState: RacpPlanningState;
  permissionMode: RacpPermissionMode;
  activeTurnId?: string;
  turns: Map<string, TurnRecord>;
  activeItems: Map<string, RacpItemSummary>;
  pendingInputs: Map<string, { request: RacpInputRequest; original: AskToolRequest }>;
  /** True while at least one remote subscriber is attached. */
  remoteSubscribers: number;
};

type IdempotencyEntry = {
  turnId: string;
  inputHash: string;
  sessionId: string;
  relayScope?: string;
  userMessageId?: string;
  voiceOrigin?: { callId: string; operationId: string };
};

function admissionKey(sessionId: string, subject: string, key: string): string {
  return JSON.stringify([sessionId, subject, key]);
}

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;

/** Durable turn lifecycle events: their payload carries the turn's origin (§4.12). */
const TURN_EVENT_KINDS: ReadonlySet<string> = new Set([
  "turn.queued",
  "turn.started",
  "turn.completed",
  "turn.interrupted",
  "turn.failed",
  "turn.canceled",
]);

/**
 * The headless Agent Host module (rollout R1, D374/D375). It owns session
 * and turn admission, the per-session turn queue, the approval broker, the
 * in-memory event log with epochs, and the snapshot builder, and it has no
 * Electron dependency. Desktop IPC, the local MCP control plane, RACP, and
 * the messaging integration are callers of this one object.
 */
export class AgentHost {
  readonly hub: EventHub;
  readonly queue: TurnQueue;
  readonly approvals: ApprovalBroker;
  readonly limits: RacpLimits;
  private readonly policySource: { get(): Readonly<RacpPolicy> };

  get policy(): RacpPolicy {
    return this.policySource.get();
  }

  private readonly runtime: RuntimePort;
  private readonly sessions: SessionPort;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  private readonly localApprovalLifetimeMs: number;
  private readonly allowRemoteSessionGrants: boolean;
  private readonly snapshotItems: number;
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  private readonly authorizeDelivery?: AgentHostOptions["authorizeDelivery"];
  private readonly relayScopeForPrincipal?: AgentHostOptions["relayScopeForPrincipal"];
  private readonly resolveOrigin?: AgentHostOptions["resolveOrigin"];
  private readonly states = new Map<string, SessionState>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  /** The dequeued turn whose runtime prompt acknowledgement is still pending. */
  private readonly startingQueuedTurns = new Map<string, TurnRecord>();
  /** A live claim is not reviewable until delivery or settlement has actually failed. */
  private readonly unresolved = new WeakSet<QueuedTurnRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private readonly draining = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly drainPending = new Set<string>();
  private readonly deferredQueues = new Set<string>();
  private disposed = false;
  private startup?: Promise<void>;
  private queueState: "initial" | "failed" | "ready";
  private readonly busyRetries = new BusyDeliveryRetries((sessionId) => { void this.drain(sessionId); });
  private readonly admissions = new Map<string, Promise<void>>();

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    if (options.policy && "get" in options.policy) {
      this.policySource = options.policy;
    } else {
      const policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
      this.policySource = { get: () => policy };
    }
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.onQueueChange = options.onQueueChange;
    this.authorizeDelivery = options.authorizeDelivery;
    this.relayScopeForPrincipal = options.relayScopeForPrincipal;
    this.resolveOrigin = options.resolveOrigin;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    // In-memory hosts can operate without a startup phase. An external store
    // must prove it is empty (or restore its records) before we trust the mirror.
    this.queueState = !options.queueStore || options.queueStore instanceof MemoryQueueStore ? "ready" : "initial";
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  async start(): Promise<void> {
    if (this.disposed) throw racpError("AGENT_UNAVAILABLE", "the agent host is disposed", { retriable: true });
    if (this.startup) return this.startup;
    if (this.queueState === "ready") this.queueState = "initial";
    this.startup = this.queue.restore().then(() => {
      if (this.disposed) return;
      for (const sessionId of this.queue.sessionIds()) {
        const state = this.state(sessionId);
        for (const record of this.queue.list(sessionId)) {
          this.ensureTurn(state, record.id);
          if (record.deliveryToken) this.unresolved.add(record);
          if (record.idempotencyKey) {
            this.rememberIdempotency(admissionKey(sessionId, record.principalSubject, record.idempotencyKey), {
              sessionId, turnId: record.id, inputHash: record.inputHash, relayScope: record.relayScope,
              userMessageId: record.userMessageId, voiceOrigin: record.voiceOrigin,
            });
          }
        }
        this.emit(state, "queue.held", { queueHeld: true, queued: this.queue.size(sessionId) }, {});
      }
      this.queueState = "ready";
    }).catch((error) => {
      this.queueState = "failed";
      this.startup = undefined;
      throw error;
    });
    return this.startup;
  }

  // Desktop starts once asynchronously. Only a failed attempt may be retried
  // on demand; concurrent retries share start() without releasing any holds.
  private async retryQueueRestore(): Promise<void> {
    try {
      await this.start();
    } catch (cause) {
      const error = racpError("AGENT_UNAVAILABLE", "the turn queue could not be restored", { retriable: true });
      error.cause = cause;
      throw error;
    }
  }

  private requireQueueReady(): void {
    if (this.disposed || this.queueState !== "ready") {
      throw racpError("AGENT_UNAVAILABLE", "the turn queue is not ready", { retriable: true });
    }
  }

  /** Stop queue delivery, including retries already waiting for admission. */
  dispose(): void {
    this.disposed = true;
    this.deferredQueues.clear();
    this.busyRetries.dispose();
  }

  // -------------------------------------------------------------------------
  // Ingest from the runtime / Electron Main
  // -------------------------------------------------------------------------

  /**
   * Feed one normalized runtime event. `interrupted` says the Host recorded
   * the turn as aborted or stopped, so `agent_end` becomes `turn.interrupted`.
   */
  ingest(envelope: AgentEventEnvelope, meta: { interrupted?: boolean } = {}): void {
    const state = this.state(envelope.sessionId);
    const event = envelope.event;
    const turnId = envelope.turnId ? this.resolveTurnId(state, envelope.turnId) : state.activeTurnId;
    const mapping = racpKindForAgentEvent(event.type, { interrupted: meta.interrupted });
    const meta2 = {
      turnId,
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };

    switch (event.type) {
      case "agent_start": {
        const turn = this.ensureTurn(state, turnId ?? envelope.turnId ?? this.ids.next("turn"));
        turn.status = "running";
        turn.startedAt = turn.startedAt ?? new Date(envelope.ts).toISOString();
        state.activeTurnId = turn.id;
        state.status = "running";
        this.emit(state, mapping.kind, { event }, { ...meta2, turnId: turn.id });
        return;
      }
      case "agent_end":
      case "error": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (event.type === "error" && (!turn || !isActive(turn.status))) {
          // A non-terminal provider error is diagnostic only.
          this.emit(state, "turn.activity", { event }, meta2);
          return;
        }
        this.closeTurn(state, turn, {
          status: event.type === "error" ? "failed" : meta.interrupted ? "interrupted" : "completed",
          endedAt: new Date(envelope.ts).toISOString(),
          ...(event.type === "error"
            ? {
                error: {
                  code: event.error.code,
                  message: event.error.message,
                  retriable: event.error.retriable ?? false,
                  traceId: event.error.traceId ?? "",
                },
              }
            : {}),
          kind: mapping.kind,
          payload: { event },
          meta: meta2,
        });
        return;
      }
      case "message_start":
      case "tool_start":
      case "compaction_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        return;
      }
      case "message_update":
      case "tool_update": {
        const itemId = event.type === "message_update" ? event.message.id : event.toolCallId;
        const item = state.activeItems.get(itemId);
        if (item) {
          item.content =
            event.type === "message_update"
              ? applyMessageUpdate(item.content as UiMessage | undefined, event)
              : { ...(item.content as object), partialResult: event.partialResult };
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId, event }, meta2);
        return;
      }
      case "tool_draft": {
        // A display-only preview of a call still streaming its arguments. It
        // opens no item: the tool's `item.started` is the later `tool_start`.
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: event.toolCallId, event }, meta2);
        return;
      }
      case "user_message_persisted": {
        const optimistic = state.activeItems.get(event.optimisticMessageId);
        if (!optimistic || optimistic.turnId !== turnId ||
            (optimistic.content as UiMessage)?.role !== "user" || event.message.role !== "user") return;
        state.activeItems.delete(event.optimisticMessageId);
        this.emit(state, mapping.kind, { itemType: "message", itemId: event.message.id, event }, meta2);
        return;
      }
      case "message_end":
      case "tool_end":
      case "compaction_end": {
        const item = this.itemFromEvent(event, envelope, turnId, "completed", mapping.itemType!);
        state.activeItems.delete(item.id);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        // A manual compaction occupies the runtime without a turn; let the
        // queue run once it ends.
        if (event.type === "compaction_end") this.kick(state.id);
        return;
      }
      case "tool_permission_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_approval";
        state.status = "waiting_permission";
        const approval = this.approvals.fromToolPermission(event.request, {
          turnId: turn?.id ?? turnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
          allowSession: this.allowRemoteSessionGrants,
        });
        this.emit(state, "approval.requested", approval, meta2);
        return;
      }
      case "asktool_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_input";
        const request = this.inputFromAsktool(event.request, state, turn?.id ?? turnId ?? "", envelope);
        state.pendingInputs.set(request.id, { request, original: event.request });
        this.emit(state, "input.requested", request, meta2);
        return;
      }
      case "planning_state": {
        const planning: PlanningStateEvent = { ...event, sessionId: state.id };
        state.planningState = planning.state;
        const approval = this.approvals.fromPlanningState(planning, {
          turnId: turnId ?? state.activeTurnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
        });
        this.emit(state, "session.changed", { event: planning }, meta2);
        if (approval) this.emit(state, "approval.requested", approval, meta2);
        this.emitHostSessionChanged(state);
        if (planning.state !== "awaiting_approval") this.kick(state.id);
        return;
      }
      case "status": {
        this.applyStatus(state, event.status);
        this.emit(state, "turn.activity", { event }, meta2);
        if (!event.status.isRunning && this.busyRetries.waiting(state.id)) this.kick(state.id);
        return;
      }
      case "usage":
      case "turn_start":
      case "turn_end":
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled agent event ${String((exhaustive as { type?: string }).type)}`);
      }
    }
  }

  /** The local desktop settled an approval through its own card. */
  settleApprovalExternally(
    approvalId: string,
    outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: RacpPermissionMode; status?: RacpApprovalResult["status"] },
  ): RacpApprovalResult | null {
    const request = this.approvals.get(approvalId);
    if (!request) return null;
    const state = this.state(request.sessionId);
    const result = this.approvals.settle(approvalId, {
      status: outcome.status ?? "resolved",
      decision: outcome.decision,
      permissionMode: outcome.permissionMode,
      revision: state.revision + 1,
    });
    this.afterApproval(state, request.turnId);
    this.emit(state, "approval.resolved", result, { turnId: request.turnId });
    return result;
  }

  /** Announce a session the local user created, renamed, or archived. */
  publishSessionChange(kind: "session.created" | "session.changed" | "session.archived", summary: SessionSummary): void {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    if (summary.planningState) state.planningState = summary.planningState;
    if (kind !== "session.created") this.emit(state, "session.changed", { session: summary }, {});
    this.hub.publish({ scope: "host", sessionId: summary.id, revision: state.revision, kind, payload: { session: summary } });
  }

  // -------------------------------------------------------------------------
  // RACP operations
  // -------------------------------------------------------------------------

  async attach(principal: Principal, params: AttachParams): Promise<AttachResult> {
    this.requireRole(principal, "session/attach");
    const summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    if (!principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if ((role === "controller" || role === "owner") && allowsImplicitResume(principal)) {
      this.releaseQueue(state);
      void this.drain(state.id);
    }
    const decision = this.hub.stream(state.id).replay(params.after);
    const replayComplete = decision.status !== "resync";
    const result: AttachResult = {
      session: this.toRacpSession(summary, state),
      role,
      replayComplete,
      ...(decision.status === "resync" ? { resyncReason: decision.reason } : {}),
    };
    if (params.includeSnapshot !== false) result.snapshot = await this.snapshot(state.id, summary);
    return result;
  }

  /** Report the depth at release, before asynchronous delivery starts. */
  async resumeQueue(principal: Principal, sessionId: string): Promise<{ released: boolean; queued: number }> {
    this.requireRole(principal, "queue/resume");
    const scope = this.admissionScope(principal);
    const summary = await this.requireSession(sessionId);
    if (scope !== this.admissionScope(principal)) {
      throw racpError("FORBIDDEN", "relay authorization changed during queue resume");
    }
    const state = this.state(summary.id);
    const queued = this.queue.size(state.id);
    const released = this.releaseQueue(state);
    if (released) void this.drain(state.id);
    return { released, queued };
  }

  private releaseQueue(state: SessionState): boolean {
    if (!this.queue.isHeld(state.id)) return false;
    this.queue.resume(state.id);
    this.emit(state, "queue.resumed", { queueHeld: false, queued: this.queue.size(state.id) }, {});
    return true;
  }

  subscribe(principal: Principal, params: SubscribeParams, sink: SubscriptionSink): SubscribeResult {
    this.requireRole(principal, "events/subscribe");
    if (params.scope === "session") {
      const state = this.state(requireSessionId(params.sessionId));
      state.remoteSubscribers += 1;
      const wrapped: SubscriptionSink = {
        deliver: (envelope) => sink.deliver(envelope),
        close: (error, cursor) => {
          state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
          sink.close(error, cursor);
        },
      };
      return this.hub.subscribe(params, wrapped);
    }
    return this.hub.subscribe(params, sink);
  }

  unsubscribe(subscriptionId: string, sessionId?: string): boolean {
    const removed = this.hub.unsubscribe(subscriptionId);
    if (removed && sessionId) {
      const state = this.state(sessionId);
      state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
    }
    return removed;
  }

  ack(subscriptionId: string, sequence: number): void {
    this.hub.ack(subscriptionId, sequence);
  }

  async startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    const scope = this.admissionScope(principal);
    return this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params, scope));
  }

  /** Append to the shared Host queue even when no turn is currently running. */
  async enqueueTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    const scope = this.admissionScope(principal);
    const result = await this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params, scope, true));
    await this.drain(params.sessionId, true);
    return {
      ...result,
      turn: this.getTurn(result.turn.id),
      cursor: this.hub.stream(params.sessionId).cursor(),
    };
  }

  private admissionScope(principal: Principal): string | undefined {
    if (principal.kind !== "account-device" && !principal.subject.startsWith(RELAY_SUBJECT_PREFIX)) return undefined;
    const scope = parseAccountDeviceSubject(principal.subject) && this.relayScopeForPrincipal?.(principal.subject);
    if (!scope?.trim()) throw racpError("FORBIDDEN", "current relay authorization is required");
    return scope;
  }

  private async startTurnAdmitted(
    principal: Principal,
    params: StartTurnParams,
    relayScope: string | undefined,
    forceQueue = false,
  ): Promise<StartTurnResult> {
    const admission: RacpTurnAdmission = forceQueue ? "queue" : params.admission ?? "reject_if_busy";
    if (admission === "queue" && this.queueState === "failed") await this.retryQueueRestore();
    const summary = await this.requireSession(params.sessionId);
    if (relayScope !== this.admissionScope(principal)) {
      throw racpError("FORBIDDEN", "relay authorization changed during admission");
    }
    if (
      params.expectedWorkspaceIdentity !== undefined &&
      summary.workspaceIdentity !== params.expectedWorkspaceIdentity
    ) {
      throw racpError("WORKSPACE_CHANGED", "the session workspace changed after this work scope was authorized");
    }
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const inputHash = hashInput(params.input);
    const idempotencyKey = params.idempotencyKey ?? params.context.idempotencyKey;
    if (idempotencyKey) {
      // SQLite keeps the identity of held and uncertain entries across restarts,
      // independently of the bounded cache of completed live admissions.
      const queued = this.queue.list(state.id).find(record =>
        record.principalSubject === principal.subject && record.idempotencyKey === idempotencyKey);
      const remembered = queued
        ? { ...queued, turnId: queued.id }
        : this.idempotency.get(admissionKey(state.id, principal.subject, idempotencyKey));
      if (remembered) {
        if (remembered.inputHash !== inputHash || remembered.relayScope !== relayScope) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = queued ? this.ensureTurn(state, queued.id) : state.turns.get(remembered.turnId);
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    const policy = this.policy;
    const effectivePermissionMode = effectiveRemotePermissionMode({
      sessionMode: summary.permissionMode,
      policy,
      pairedDevice: principal.pairedDevice ?? false,
      approverOverride: principal.approverOverride ?? false,
    });
    const permissionCeilingExempt =
      (principal.pairedDevice === true && !policy.applyCeilingToPairedDevices) ||
      principal.approverOverride === true;
    if (admission === "queue") this.requireQueueReady();
    const busy = this.isBusy(state);
    let turn: TurnRecord;
    if (busy || forceQueue) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const record: QueuedTurnRecord = {
        id: this.ids.next("turn"),
        sessionId: state.id,
        principalSubject: principal.subject,
        ...(relayScope ? { relayScope } : {}),
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        permissionCeilingExempt,
        permissionCeiling: effectivePermissionMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        createdAt: this.clock.now(),
      };
      const position = await this.queue.push(record);
      turn = this.ensureTurn(state, record.id);
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      turn.relayScope = relayScope;
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
    } else {
      const started = await this.runtime.prompt({
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        permissionCeiling: effectivePermissionMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        principal,
      });
      turn = this.ensureTurn(state, started.turnId);
      turn.admission = admission;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      turn.relayScope = relayScope;
      if (!isTerminal(turn.status)) {
        if (!isActive(turn.status)) turn.status = "running";
        state.activeTurnId = turn.id;
        state.status = "running";
      }
    }
    if (idempotencyKey) this.rememberIdempotency(admissionKey(state.id, principal.subject, idempotencyKey), {
      relayScope,
      turnId: turn.id,
      inputHash,
      sessionId: state.id,
      ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
      ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
    });
    return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
  }

  getTurn(turnId: string): RacpTurn {
    const state = this.stateForTurn(turnId);
    return this.toRacpTurn(state, state.turns.get(turnId)!);
  }

  /** Read-only, session-scoped reconciliation for an already issued request key. */
  lookupTurnByIdempotency(
    principal: Principal,
    request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: { callId: string; operationId: string };
    },
  ): RacpTurn | undefined {
    this.requireRole(principal, "turn/get");
    const { sessionId, idempotencyKey, userMessageId, voiceOrigin } = request;
    if (!sessionId.trim() || !idempotencyKey.trim() || !userMessageId.trim()) return undefined;
    const remembered = this.idempotency.get(admissionKey(sessionId, principal.subject, idempotencyKey));
    const rememberedMatches = remembered?.sessionId === sessionId &&
      remembered.userMessageId === userMessageId &&
      remembered.voiceOrigin?.callId === voiceOrigin.callId &&
      remembered.voiceOrigin.operationId === voiceOrigin.operationId;
    const queued = this.queue.list(sessionId).find((record) =>
      record.principalSubject === principal.subject &&
      record.idempotencyKey === idempotencyKey &&
      record.userMessageId === userMessageId &&
      record.voiceOrigin?.callId === voiceOrigin.callId &&
      record.voiceOrigin.operationId === voiceOrigin.operationId,
    );
    const turnId = rememberedMatches ? remembered.turnId : queued?.id;
    if (!turnId) return undefined;
    const state = this.states.get(sessionId);
    const turn = state?.turns.get(turnId);
    if (state && turn?.sessionId === sessionId) return this.toRacpTurn(state, turn);
    if (queued?.id === turnId) {
      return {
        id: queued.id,
        sessionId: queued.sessionId,
        status: "queued",
        admission: "queue",
        effectivePermissionMode: queued.effectivePermissionMode,
        ...(queued.idempotencyKey ? { idempotencyKey: queued.idempotencyKey } : {}),
      };
    }
    return undefined;
  }

  /** Capture the current Host-owned turn identity synchronously at ingress. */
  observeWorkTarget(sessionId: string): { activeTurnId: string | null } {
    const state = this.states.get(sessionId);
    const active = state?.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return { activeTurnId: active && isActive(active.status) ? active.id : null };
  }

  /** Read live work state without loading transcript history or message text. */
  async workSnapshot(sessionId: string): Promise<AgentWorkSnapshot> {
    const summary = await this.requireSession(sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const active = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    const queue = this.queue.list(state.id).map((record, index) => ({ queueEntryId: record.id, position: index + 1 }));
    const pendingApprovals = this.approvals.list(sessionId).length > 0;
    const pendingInputs = state.pendingInputs.size > 0;
    const activeStatus = active?.status;
    const workState: AgentWorkSnapshot["state"] = pendingApprovals || activeStatus === "waiting_approval"
      ? "waiting-permission"
      : pendingInputs || activeStatus === "waiting_input"
        ? "waiting-input"
        : activeStatus !== undefined && isActive(activeStatus)
          ? "running"
          : "idle";
    return {
      sessionId: state.id,
      mode: summary.mode,
      state: workState,
      ...(active ? { activeTurnId: active.id, activeTurnStatus: active.status } : {}),
      queue,
      revision: state.revision,
    };
  }

  async stopTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/stop");
    const scope = this.admissionScope(principal);
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    // Relay stop must never cancel queued work or silently target a replacement turn.
    if (scope && (state.activeTurnId !== turnId || !isActive(turn.status))) {
      throw racpError("CONFLICT", "the requested turn is not active");
    }
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) {
      const result = await this.runtime.stop(state.id, turn.runtimeTurnId ?? turn.id);
      if (scope && !result.requested) throw racpError("CONFLICT", "the runtime declined the requested stop");
    }
    return this.toRacpTurn(state, turn);
  }

  async interruptTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/interrupt");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) await this.runtime.abort(state.id, turn.runtimeTurnId ?? turn.id);
    return this.toRacpTurn(state, turn);
  }

  async cancelTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/cancel");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        if (turn.status === "canceled" && !turn.deliveryPending && !turn.deliveredIntoTurnId) return this.toRacpTurn(state, turn);
        throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
      }
      return this.cancelQueued(state, turn);
    });
  }

  /** Host-only revocation. Never acknowledge a withdrawal before durable removal. */
  async cancelQueuedByPrincipal(subject: string, reason: TurnEndReason, relayScope?: string): Promise<number> {
    if (this.queueState === "failed") await this.retryQueueRestore();
    this.requireQueueReady();
    if (!subject || (subject.startsWith(RELAY_SUBJECT_PREFIX) && !relayScope)) return 0;
    return controlPrincipalSessions(this.queue.sessionIds(), this.admissions.keys(), (sessionId) =>
      this.withAdmission(sessionId, async () => {
        let canceled = 0;
        let unresolvedWithdrawal = false;
        for (const record of this.queue.list(sessionId)) {
          if (record.principalSubject !== subject || record.relayScope !== relayScope) continue;
          const state = this.state(sessionId);
          const turn = this.ensureTurn(state, record.id);
          // In-flight steering must reject withdrawal; an orphaned reservation
          // is neither pending work nor a successful cancellation.
          if (record.deliveryToken !== undefined && !turn.deliveryPending) {
            // A successful relay withdrawal authorizes a durable receipt and
            // an ACK. Cancel other matching work but withhold that receipt.
            if (relayScope && reason === "consent_withdrawn") unresolvedWithdrawal = true;
            continue;
          }
          if (turn.deliveredIntoTurnId || turn.status !== "queued") {
            // Accepted input is no longer cancelable, but must not replay after restart.
            await this.queue.remove(sessionId, record.id);
            this.renumberQueue(state);
            this.notifyQueue(sessionId);
            continue;
          }
          await this.cancelQueued(state, turn, reason);
          canceled++;
        }
        if (canceled && this.queue.size(sessionId)) this.kick(sessionId);
        if (unresolvedWithdrawal) throw racpError("CONFLICT", "a queued delivery is unresolved");
        return canceled;
      }),
    );
  }

  /** Only removal from the trust ledger interrupts work already in progress. */
  async abortRunningByPrincipal(subject: string, reason: TurnEndReason, relayScope?: string): Promise<number> {
    if (subject.startsWith(RELAY_SUBJECT_PREFIX) && !relayScope) return 0;
    return controlPrincipalSessions(this.states.keys(), this.admissions.keys(), (sessionId) =>
      this.withAdmission(sessionId, async () => {
        const state = this.states.get(sessionId);
        const turn = state?.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
        if (!turn || !isActive(turn.status) || turn.relayScope !== relayScope) return 0;
        return abortPrincipalTurn(this.runtime, turn, subject, reason);
      }),
    );
  }

  /** Remove a collaboration delivery from both the live and durable queue. */
  async cancelSessionMessage(principal: Principal, sessionId: string, messageId: string): Promise<boolean> {
    this.requireRole(principal, "turn/cancel");
    return this.withAdmission(sessionId, async () => {
      const record = this.queue.list(sessionId).find((entry) => entry.sessionMessageId === messageId);
      if (!record) return false;
      const state = this.state(sessionId);
      await this.cancelQueued(state, this.ensureTurn(state, record.id));
      return true;
    });
  }

  /** Promote queued input and deliver it into the active turn when possible. */
  async prioritizeTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const runtimeTurnId = await this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be prioritized");
      }
      if (!(await this.queue.promote(state.id, turn.id))) {
        throw racpError("CONFLICT", "the turn is already prioritized");
      }
      this.afterQueueMove(state, turn.id, principal);
      return this.activeRuntimeTurnId(state);
    });
    // Runtime delivery stays outside admission so slow steering cannot block
    // cancellation or admission of other inputs.
    if (runtimeTurnId) await this.deliverPromotedBlock(state, runtimeTurnId, principal);
    return this.toRacpTurn(state, this.ensureTurn(state, turnId));
  }

  private activeRuntimeTurnId(state: SessionState): string | undefined {
    const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return turn && isActive(turn.status) ? turn.runtimeTurnId ?? turn.id : undefined;
  }

  /**
   * Swap a queued turn with its adjacent plain-queue neighbour. A promoted
   * entry, an entry already at that edge, or a missing entry is a no-op
   * (`moved: false`). Reordering uses the same controller permission as
   * prioritizing: RACP has no separate reorder operation.
   */
  async reorderTurn(
    principal: Principal,
    turnId: string,
    direction: QueueReorderDirection,
  ): Promise<{ moved: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be reordered");
      }
      if (!(await this.queue.reorder(state.id, turn.id, direction))) return { moved: false };
      this.afterQueueMove(state, turn.id, principal);
      return { moved: true };
    });
  }

  /** Publish one queue move and let an idle session drain the new head. */
  private afterQueueMove(state: SessionState, turnId: string, principal: Principal): void {
    this.renumberQueue(state);
    const turn = state.turns.get(turnId);
    if (turn) this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId });
    this.notifyQueue(state.id);
    if (allowsImplicitResume(principal)) this.releaseQueue(state);
    void this.drain(state.id);
  }

  private readonly deciding = new WeakSet<RacpApprovalRequest | RacpInputRequest>();

  /** A relay request is bound to one live route, grant scope and active turn. */
  private decisionGuard(principal: Principal, binding: DecisionBinding | undefined, request?: RacpApprovalRequest | RacpInputRequest) {
    const scope = this.admissionScope(principal);
    if (!scope) return undefined;
    if (!binding || !principal.roles.includes("approver") || !request || !request.id.trim() ||
        !request.sessionId.trim() || !request.turnId.trim() || binding.sessionId !== request.sessionId ||
        binding.turnId !== request.turnId || typeof binding.isAuthorized !== "function") {
      throw racpError("FORBIDDEN", "a bound relay decision is required");
    }
    const state = this.states.get(request.sessionId);
    const turn = state?.turns.get(request.turnId);
    const check = () => {
      if (this.disposed || binding.isAuthorized() !== true || scope !== this.admissionScope(principal)) {
        throw racpError("FORBIDDEN", "relay decision authorization changed");
      }
      if (!state || !turn || state.activeTurnId !== request.turnId || !isActive(turn.status) || turn.abortReason) {
        throw racpError("CONFLICT", "the decision no longer targets the active turn");
      }
      if (!(Date.parse(request.expiresAt) > this.clock.now())) {
        throw racpError("APPROVAL_EXPIRED", "the request is no longer executable");
      }
    };
    check();
    return check;
  }

  async respondApproval(principal: Principal, response: RacpApprovalResponse, binding?: DecisionBinding): Promise<RacpApprovalResult> {
    this.requireRole(principal, "approval/respond");
    const request = this.approvals.get(response.approvalId);
    const check = this.decisionGuard(principal, binding, request);
    // A bound relay approval never invents a permission mode: tools answer with
    // an offered decision (allow-session only when Host policy allows session
    // grants), contracts require an explicit offered mode (validated by the
    // broker), and rejections never carry a mode.
    if (check) {
      if (request?.kind === "tool") {
        const sessionGrant = response.decision === "allow-session" &&
          (this.allowRemoteSessionGrants || principal.pairedDevice === true);
        if ("permissionMode" in response ||
            (response.decision !== "allow-once" && response.decision !== "deny" && !sessionGrant)) {
          throw racpError("FORBIDDEN", "decision unavailable for relay devices");
        }
      } else if (response.decision === "reject") {
        if (response.permissionMode !== undefined) {
          throw racpError("FORBIDDEN", "decision unavailable for relay devices");
        }
      } else if (response.decision !== "approve") {
        throw racpError("FORBIDDEN", "decision unavailable for relay devices");
      }
    }
    const remembered = this.approvals.result(response.approvalId);
    if (!request && !remembered) throw racpError("NOT_FOUND", `approval ${response.approvalId} is not open`);
    const state = this.state((request ?? { sessionId: this.sessionOfResult(response.approvalId) }).sessionId);
    if (response.decision === "allow-session" && !this.allowRemoteSessionGrants && !principal.pairedDevice) {
      throw racpError("FORBIDDEN", "remote session grants are not allowed by Host policy");
    }
    if (request && this.deciding.has(request)) throw racpError("CONFLICT", "approval is being resolved");
    if (request) this.deciding.add(request);
    let result: RacpApprovalResult;
    try {
      result = await this.approvals.resolve(response, principal, state.revision + 1, check && (() => {
        check();
        if (!request || this.approvals.get(request.id) !== request || state.planningState !== "awaiting_approval") {
          throw racpError("APPROVAL_STALE", "the proposal is no longer open");
        }
        return state.turns.get(request.turnId)?.runtimeTurnId ?? request.turnId;
      }));
    } finally {
      if (request) this.deciding.delete(request);
    }
    if (!result.alreadyResolved) {
      this.afterApproval(state, request?.turnId);
      this.emit(state, "approval.resolved", result, { turnId: request?.turnId });
    }
    // A completed side effect stays settled, but a revoked route cannot claim success.
    check?.();
    return result;
  }

  async respondInput(principal: Principal, response: RacpInputResponse, binding?: DecisionBinding): Promise<{ inputId: string; status: "resolved" }> {
    this.requireRole(principal, "input/respond");
    let found: { state: SessionState; entry: { request: RacpInputRequest; original: AskToolRequest } } | undefined;
    for (const state of this.states.values()) {
      const entry = state.pendingInputs.get(response.inputId);
      if (entry && found) throw racpError("CONFLICT", "ambiguous input request");
      if (entry) found = { state, entry };
    }
    const check = this.decisionGuard(principal, binding, found?.entry.request);
    if (!found) throw racpError("NOT_FOUND", `input request ${response.inputId} is not open`);
    const { state, entry } = found;
    if (entry.original.sessionId !== state.id || entry.original.requestId !== response.inputId || this.deciding.has(entry.request)) {
      throw racpError("CONFLICT", "input request changed or is being answered");
    }
    if (!Array.isArray(response.answers) || response.answers.length !== entry.request.questions.length) {
      throw racpError("INVALID_ARGUMENT", "answers must match the number of questions");
    }
    if (check) validateRelayAnswers(entry.request, response.answers);
    this.deciding.add(entry.request);
    try {
      await this.runtime.respondInput({
        requestId: entry.original.requestId,
        sessionId: entry.original.sessionId,
        answers: response.answers,
      });
    } finally {
      this.deciding.delete(entry.request);
    }
    if (state.pendingInputs.get(response.inputId) !== entry) throw racpError("CONFLICT", "input request closed");
    state.pendingInputs.delete(response.inputId);
    const turn = state.turns.get(entry.request.turnId);
    if (turn && turn.status === "waiting_input") turn.status = "running";
    this.emit(state, "input.resolved", { inputId: response.inputId, status: "resolved", by: principal.subject }, { turnId: entry.request.turnId });
    check?.();
    return { inputId: response.inputId, status: "resolved" };
  }

  async history(
    principal: Principal,
    params: { sessionId: string; beforeItemId?: string; limit?: number },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean; revision: number }> {
    this.requireRole(principal, "session/history");
    const state = this.state(params.sessionId);
    const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
    const page = await this.sessions.history(params.sessionId, {
      limit,
      ...(params.beforeItemId ? { beforeItemId: params.beforeItemId } : {}),
    });
    return { ...page, revision: state.revision };
  }

  /**
   * Read-only lookup of one durable user message by its client-chosen id
   * (detailed design §4.14, HP-13). A queued entry answers its admission turn;
   * otherwise the Host's persisted messages are searched for the row and the
   * turn that holds it. Nothing else about the session is disclosed.
   */
  async findMessage(
    principal: Principal,
    params: { sessionId: string; userMessageId: string },
  ): Promise<{ found: boolean; turnId?: string }> {
    this.requireRole(principal, "session/findMessage");
    const sessionId = params.sessionId.trim();
    const userMessageId = params.userMessageId.trim();
    if (!sessionId || !userMessageId) {
      throw racpError("INVALID_ARGUMENT", "sessionId and userMessageId are required");
    }
    const queued = this.queue.list(sessionId).find((record) => record.userMessageId === userMessageId);
    if (queued) return { found: true, turnId: queued.id };
    const found = await this.sessions.findMessage?.(sessionId, userMessageId);
    if (!found?.found) return { found: false };
    return { found: true, ...(found.turnId ? { turnId: found.turnId } : {}) };
  }

  /** The origin of a turn's principal, resolved live; never inferred, never stored on a Principal. */
  private turnOrigin(subject: string | undefined): RacpTurnOrigin | undefined {
    if (!subject || !this.resolveOrigin) return undefined;
    try {
      const origin = this.resolveOrigin(subject);
      if (!origin || typeof origin.deviceId !== "string" || !origin.deviceId ||
          typeof origin.label !== "string") return undefined;
      return { deviceId: origin.deviceId, label: origin.label };
    } catch {
      // Display metadata must never fail an event or expose account details.
      return undefined;
    }
  }

  /** Attach the origin to a durable turn event's payload; other events stay as they are. */
  private turnEventPayload(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    turnId: string | undefined,
  ): unknown {
    if (!TURN_EVENT_KINDS.has(kind) || !turnId) return payload;
    const origin = this.turnOrigin(state.turns.get(turnId)?.principalSubject);
    if (!origin || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
    return { ...(payload as Record<string, unknown>), origin };
  }

  async snapshot(sessionId: string, summary?: SessionSummary): Promise<RacpSessionSnapshot> {
    const resolved = summary ?? (await this.requireSession(sessionId));
    const state = this.state(sessionId);
    const page = await this.sessions.history(sessionId, { limit: this.snapshotItems });
    const activeTurn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return {
      session: this.toRacpSession(resolved, state),
      ...(activeTurn ? { activeTurn: this.toRacpTurn(state, activeTurn) } : {}),
      queueHeld: this.queue.isHeld(sessionId),
      queuedTurns: this.queue.list(sessionId).map((record) => this.toRacpTurn(state, this.ensureTurn(state, record.id))),
      items: page.items,
      activeItems: [...state.activeItems.values()],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInputs: [...state.pendingInputs.values()].map((entry) => entry.request),
      hasMoreHistory: page.hasMore,
      cursor: this.hub.stream(sessionId).cursor(),
      revision: state.revision,
      generatedAt: new Date(this.clock.now()).toISOString(),
    };
  }

  pendingApprovals(sessionId?: string): RacpApprovalRequest[] {
    return this.approvals.list(sessionId);
  }

  /**
   * Open interactive inputs of one session, oldest first: the same entries a
   * late-attaching client reads as `snapshot().pendingInputs`, without a
   * history read. The paired original request carries the runtime request id
   * and tool call the answer has to be resolved against.
   */
  pendingInputRequests(sessionId: string): Array<{ input: RacpInputRequest; original: AskToolRequest }> {
    return [...this.state(sessionId).pendingInputs.values()].map((entry) => ({
      input: entry.request,
      original: entry.original,
    }));
  }

  /** The RACP view of a session the caller already fetched: its durable summary plus live state. */
  describeSession(summary: SessionSummary): RacpSession {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    return this.toRacpSession(summary, state);
  }

  queuedTurns(sessionId: string): RacpTurn[] {
    return this.queueEntries(sessionId).map((entry) => entry.turn);
  }

  /** Desktop-only annotation; never include private queue provenance in the wire view. */
  queueReview(sessionId: string, turnId: string): "unresolved" | "legacy" | undefined {
    const record = this.queue.list(sessionId).find(row => row.id === turnId);
    if (!record || this.disposed || this.queueState !== "ready") return undefined;
    if (record.deliveryToken !== undefined) return this.unresolved.has(record) ? "unresolved" : undefined;
    return !record.relayScope && parseAccountDeviceSubject(record.principalSubject) ? "legacy" : undefined;
  }

  /** Retire a locally reviewed row without retrying delivery or releasing a restart hold. */
  async dismissReviewedTurn(
    principal: Principal, sessionId: string, turnId: string, kind: "unresolved" | "legacy",
  ): Promise<void> {
    if (principal.subject !== "desktop" || principal.kind !== undefined || principal.connectionId !== undefined ||
        principal.pairedDevice !== true || !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", "queue review requires the local desktop owner");
    }
    this.requireQueueReady();
    // Reject an in-flight request now, even if its attempt fails while waiting for admission.
    const record = this.queue.list(sessionId).find(row => row.id === turnId);
    if (!record || !kind || this.queueReview(sessionId, turnId) !== kind) {
      throw racpError("CONFLICT", "the queue review is no longer current");
    }
    await this.withAdmission(sessionId, async () => {
      const summary = await this.requireSession(sessionId);
      this.requireQueueReady();
      if (summary.id !== sessionId || this.queue.find(turnId) !== record || this.queueReview(sessionId, turnId) !== kind) {
        throw racpError("CONFLICT", "the queue review is no longer current");
      }
      const state = this.state(sessionId);
      const turn = this.ensureTurn(state, turnId);
      try {
        if (kind === "unresolved") await this.queue.completeReviewed(record);
        else if (!await this.queue.remove(sessionId, turnId)) throw racpError("CONFLICT", "the queue entry changed");
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "CONFLICT") {
          throw racpError("CONFLICT", "the queue review could not be confirmed", { retriable: true });
        }
        throw racpError("AGENT_UNAVAILABLE", "the queue review could not be saved", { retriable: true });
      }
      if (turn.status === "queued" && kind === "legacy") {
        this.finishCancellation(state, turn);
      } else {
        // A receipt may have arrived before the failed settlement. Never rewrite it.
        if (turn.status === "queued") {
          turn.status = "failed";
          turn.queuePosition = undefined;
          turn.endedAt = new Date(this.clock.now()).toISOString();
          turn.error = { code: "INTERNAL", message: "Queued delivery outcome unknown", retriable: false, traceId: "" };
          this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId });
        }
        this.renumberQueue(state);
        this.notifyQueue(sessionId);
      }
      this.kick(sessionId);
    });
  }

  private markUnresolved(sessionId: string, turnId: string): void {
    const record = this.queue.peek(sessionId);
    if (record?.id !== turnId || !record.deliveryToken) return;
    this.unresolved.add(record);
    this.notifyQueue(sessionId);
  }

  /** Queued turns with their prompts, in delivery order. */
  queueEntries(sessionId: string): QueueEntryView[] {
    const state = this.state(sessionId);
    return this.queue.list(sessionId).map((record) => ({
      turn: this.toRacpTurn(state, this.ensureTurn(state, record.id)),
      content: record.content,
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
      ...(record.attachments ? { attachments: record.attachments } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
    }));
  }

  /**
   * Close one turn because its owner (Electron Main / the runtime) settled it.
   *
   * `ingest` only sees terminal *events*, and a real abort does not always
   * produce one that is allowed to land: Main drops a terminal event for a turn
   * it no longer owns (`isStaleTerminalEvent`), and the runtime need not emit one
   * at all. The Host would then keep the turn active and never release the queue
   * it holds, so the settlement itself closes the turn here. Idempotent: a turn
   * that is already terminal only retries the drain.
   */
  endTurn(
    sessionId: string,
    turnId: string,
    status: TurnRecord["status"],
    options: { error?: NonNullable<TurnRecord["error"]> } = {},
  ): void {
    const state = this.state(sessionId);
    const turn = state.turns.get(this.resolveTurnId(state, turnId));
    if (turn && isActive(turn.status)) {
      this.closeTurn(state, turn, {
        status,
        endedAt: new Date(this.clock.now()).toISOString(),
        ...(options.error ? { error: options.error } : {}),
        kind: turnEventKindForStatus(status),
        payload: {},
        meta: { turnId: turn.id },
      });
      return;
    }
    this.kick(state.id);
  }

  /** Let the queue of an idle session run, e.g. after the runtime became free. */
  kick(sessionId: string): void {
    this.busyRetries.release(sessionId);
    void this.drain(sessionId);
  }

  /** A trust update is not a controller action or a runtime idle signal. */
  kickDeferredQueues(): void {
    if (this.disposed) return;
    for (const sessionId of this.deferredQueues) {
      this.deferredQueues.delete(sessionId);
      if (!this.queue.isHeld(sessionId)) void this.drain(sessionId);
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply one terminal turn state, release everything that turn held, publish
   * it, and let the queue run. Both entry points — a terminal runtime event and
   * a settlement reported by the turn's owner — funnel through here.
   */
  private closeTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    outcome: {
      status: TurnRecord["status"];
      endedAt: string;
      error?: NonNullable<TurnRecord["error"]>;
      kind: Parameters<EventHub["publish"]>[0]["kind"];
      payload: Record<string, unknown>;
      meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string };
    },
  ): void {
    if (turn) {
      turn.status = outcome.status;
      turn.endedAt = outcome.endedAt;
      if (outcome.error) turn.error = outcome.error;
    }
    if (turn === undefined || state.activeTurnId === turn.id) {
      state.activeTurnId = undefined;
    }
    state.activeItems.clear();
    state.status = "idle";
    for (const closed of this.approvals.cancelForSession(state.id, state.revision + 1)) {
      this.emit(state, "approval.resolved", closed, outcome.meta);
    }
    for (const [inputId] of state.pendingInputs) {
      state.pendingInputs.delete(inputId);
      this.emit(state, "input.resolved", { inputId, status: "canceled" }, outcome.meta);
    }
    const payload = turn?.abortReason ? { ...outcome.payload, reason: turn.abortReason } : outcome.payload;
    this.emit(state, outcome.kind, payload, outcome.meta);
    this.emitSessionChanged(state);
    this.kick(state.id);
  }

  private notifyQueue(sessionId: string): void {
    const head = this.queue.peek(sessionId);
    if (!head) this.deferredQueues.delete(sessionId);
    if (this.busyRetries.headChanged(sessionId, head?.id) && head) void this.drain(sessionId);
    if (!this.onQueueChange) return;
    try {
      this.onQueueChange(sessionId, this.queueEntries(sessionId));
    } catch {
      // A listener failure must not affect the queue.
    }
  }

  private deliveryDecision(state: SessionState, record: QueuedTurnRecord): "deliver" | "defer" | "cancel" {
    const relay = record.principalSubject.startsWith(RELAY_SUBJECT_PREFIX);
    if (!relay && !this.authorizeDelivery) return "deliver";
    this.deferredQueues.delete(state.id);
    try {
      if (relay && (!record.relayScope || !this.authorizeDelivery || !parseAccountDeviceSubject(record.principalSubject))) {
        this.deferredQueues.add(state.id);
        return "defer";
      }
      // Main can confirm removal even when the grant no longer exists. A
      // positive delivery decision always requires the current scoped grant.
      const decision = this.authorizeDelivery?.(record);
      if (relay && decision === "deliver" && this.relayScopeForPrincipal?.(record.principalSubject) !== record.relayScope) {
        this.deferredQueues.add(state.id);
        return "defer";
      }
      if (decision === "deliver" || decision === "cancel") return decision;
      if (decision === "defer") {
        this.deferredQueues.add(state.id);
        return decision;
      }
    } catch {
      // A failed trust lookup must not execute the input or expose account details.
    }
    this.deferredQueues.add(state.id);
    this.reportQueueError(state, record.id, "Queued input authorization failed");
    return "defer";
  }

  private deliveryCeiling(record: QueuedTurnRecord): RacpPermissionMode {
    return record.permissionCeilingExempt
      ? record.effectivePermissionMode
      : effectiveRemotePermissionMode({
          sessionMode: record.effectivePermissionMode,
          policy: this.policy,
          pairedDevice: false,
          approverOverride: false,
        });
  }

  private async settleDelivery(
    state: SessionState, id: string, reservation: QueueDelivery, outcome: "release" | "complete",
  ): Promise<boolean> {
    try {
      await reservation.settle(outcome);
      return true;
    } catch {
      if (reservation.durable) this.markUnresolved(state.id, id);
      this.reportQueueError(state, id, "Queued delivery could not be settled");
      return false;
    }
  }

  private async drainAdmitted(sessionId: string): Promise<void> {
      while (!this.disposed) {
        const state = this.state(sessionId);
        if (this.busyRetries.waiting(sessionId)) return;
        const head = this.queue.peek(sessionId);
        if (!head || head.deliveryToken !== undefined || this.queue.isHeld(sessionId)) {
          this.busyRetries.clear(sessionId);
          return;
        }
        if (this.isOccupied(state)) {
          this.busyRetries.rescheduleIfBusy(sessionId);
          return;
        }
        const turn = this.ensureTurn(state, head.id);
        if (turn.deliveryPending) return;
        if (turn.deliveredIntoTurnId || turn.status !== "queued") {
          if (!(await this.removeDeliveredInput(state, turn.id))) return;
          continue;
        }
        const decision = this.deliveryDecision(state, head);
        if (decision === "defer") return;
        if (decision === "cancel") {
          await this.cancelQueued(state, turn, "device_removed");
          continue;
        }
        const reservation = await this.queue.claim(head, "prompt");
        if (!reservation) {
          this.reportQueueError(state, head.id, "Queued input could not be reserved");
          return;
        }
        const record = head;
        // Trust, occupancy and disposal can change during the durable claim.
        const confirmed = this.deliveryDecision(state, record);
        if (confirmed === "defer" || this.disposed || this.isOccupied(state)) {
          await this.settleDelivery(state, record.id, reservation, "release");
          return;
        }
        if (confirmed === "cancel") {
          if (!await this.settleDelivery(state, record.id, reservation, "complete")) return;
          this.finishCancellation(state, turn, "device_removed");
          continue;
        }
        turn.principalSubject = record.principalSubject;
        turn.relayScope = record.relayScope;
        turn.admission = "queue";
        turn.idempotencyKey = record.idempotencyKey;
        this.startingQueuedTurns.set(sessionId, turn);
        try {
          // Re-apply the current policy at delivery: a ceiling tightened while
          // this entry waited must narrow it, and a widened policy must never
          // widen an entry that was admitted under a stricter one.
          const permissionCeiling = this.deliveryCeiling(record);
          turn.effectivePermissionMode = permissionCeiling;
          const started = await this.runtime.prompt({
            sessionId,
            content: record.content,
            ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
            ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
            ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            effectivePermissionMode: permissionCeiling,
            permissionCeiling,
            ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          if (!started.turnId?.trim()) throw new Error("Missing runtime acknowledgement");
          turn.runtimeTurnId = started.turnId;
          this.runtimeAliases.set(started.turnId, turn.id);
          if (!isTerminal(turn.status)) {
            if (!isActive(turn.status)) turn.status = "running";
            turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
            state.activeTurnId = turn.id;
            state.status = "running";
          }
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code === "AGENT_BUSY" && turn.status === "queued") {
            this.startingQueuedTurns.delete(sessionId);
            if (turn.runtimeTurnId) {
              this.runtimeAliases.delete(turn.runtimeTurnId);
              turn.runtimeTurnId = undefined;
            }
            const released = await this.settleDelivery(state, record.id, reservation, "release");
            if (!released && reservation.durable) return;
            this.busyRetries.schedule(sessionId, record.id);
            return;
          }
          if (reservation.durable) {
            // A transport failure, including a late busy after a start event,
            // does not prove non-acceptance. Keep the durable marker in place.
            this.busyRetries.clear(sessionId);
            this.markUnresolved(sessionId, record.id);
            this.reportQueueError(state, record.id, "Queued input delivery is uncertain");
            return;
          }
          // A late busy reply cannot undo an early start or settlement event.
          if (code !== "AGENT_BUSY") {
            turn.status = "failed";
            turn.endedAt = new Date(this.clock.now()).toISOString();
            turn.error = {
              code: code ?? "INTERNAL",
              message: error instanceof Error ? error.message : String(error),
              retriable: false,
              traceId: "",
            };
            this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
          }
        } finally {
          this.startingQueuedTurns.delete(sessionId);
        }
        this.busyRetries.clear(sessionId);
        if (reservation.durable && !await this.settleDelivery(state, record.id, reservation, "complete")) return;
        turn.queuePosition = undefined;
        this.renumberQueue(state);
        this.notifyQueue(sessionId);
        if (isTerminal(turn.status)) continue;
        // The rest of the promoted block joins the accepted turn (ADR 0265).
        if (turn.runtimeTurnId) {
          void this.deliverPromotedBlock(state, turn.runtimeTurnId).catch(() => {
            this.reportQueueError(state, this.queue.peek(sessionId)?.id, "Promoted input delivery failed");
          });
        }
        return;
      }
  }

  private async drain(sessionId: string, propagateFailure = false): Promise<void> {
    if (this.draining.has(sessionId)) {
      // The pass already running may have decided to stop before this request
      // arrived — the session was still busy, or the queue had not been written
      // yet. Dropping the request here is what strands a queue, so remember it
      // and let the running pass take another look before it finishes.
      this.drainPending.add(sessionId);
      return;
    }
    this.draining.add(sessionId);
    try {
      do {
        this.drainPending.delete(sessionId);
        await this.withAdmission(sessionId, () => this.drainAdmitted(sessionId));
      } while (this.drainPending.has(sessionId));
    } catch (error) {
      if (propagateFailure) throw error;
      this.reportQueueError(this.state(sessionId), this.queue.peek(sessionId)?.id, "Queued input delivery failed");
    } finally {
      this.draining.delete(sessionId);
    }
  }

  /**
   * Deliver promoted input into the active runtime turn (ADR 0265).
   * Runtime refusals are retried within a bounded budget; undelivered input
   * remains queued for its own turn at the next boundary.
   */
  private async deliverPromotedBlock(state: SessionState, runtimeTurnId: string, principal?: Principal): Promise<void> {
    const steer = this.runtime.steer?.bind(this.runtime);
    if (!steer) return;
    for (let attempt = 0; attempt < PROMOTED_DELIVERY_ATTEMPTS; attempt += 1) {
      const reservation = await this.withAdmission(state.id, async () => {
        if (this.disposed || this.queue.isHeld(state.id)) return undefined;
        const record = this.queue.peek(state.id);
        if (!record || record.priority === undefined || record.deliveryToken !== undefined) return undefined;
        if (this.activeRuntimeTurnId(state) !== runtimeTurnId) return undefined;
        const active = state.turns.get(state.activeTurnId!);
        const externalDesktopTurn = active?.principalSubject === undefined && active?.runtimeTurnId === undefined;
        // Immediate delivery accepts only the paired caller's own input.
        if (principal && (!principal.pairedDevice || record.principalSubject !== principal.subject)) return undefined;
        // Desktop turns require a caller because they have no module admission ceiling.
        if (externalDesktopTurn && !principal) return undefined;
        // Steering preserves grants: Desktop turns use the session mode;
        // module-admitted turns use their principal-specific ceiling.
        const activePermissionMode = externalDesktopTurn
          ? state.permissionMode
          : active?.effectivePermissionMode;
        if (activePermissionMode !== this.deliveryCeiling(record)) return undefined;
        const turn = this.ensureTurn(state, record.id);
        if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") return undefined;
        const decision = this.deliveryDecision(state, record);
        if (decision === "defer") return undefined;
        if (decision === "cancel") {
          await this.cancelQueued(state, turn, "device_removed");
          return undefined;
        }
        const claim = await this.queue.claim(record, "steer");
        if (!claim) {
          this.reportQueueError(state, record.id, "Promoted input could not be reserved");
          return undefined;
        }
        const confirmed = this.deliveryDecision(state, record);
        const currentMode = externalDesktopTurn ? state.permissionMode : active?.effectivePermissionMode;
        if (confirmed === "defer" || this.disposed || this.activeRuntimeTurnId(state) !== runtimeTurnId ||
            currentMode !== this.deliveryCeiling(record)) {
          await this.settleDelivery(state, record.id, claim, "release");
          return undefined;
        }
        if (confirmed === "cancel") {
          if (await this.settleDelivery(state, record.id, claim, "complete")) this.finishCancellation(state, turn, "device_removed");
          return undefined;
        }
        turn.deliveryPending = true;
        // Check trust and invoke the adapter without yielding. The acknowledgement
        // (including a synchronous adapter failure) settles outside admission.
        const delivery = (async () => steer({
          sessionId: state.id,
          turnId: runtimeTurnId,
          content: record.content,
          ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
          ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
          ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
          ...(record.attachments ? { attachments: record.attachments } : {}),
          principal: { subject: record.principalSubject, roles: ["controller"] },
        }))();
        return { head: record, claim, delivery };
      });
      if (!reservation) return;
      const { head, claim, delivery } = reservation;
      let accepted: boolean | undefined;
      try {
        const result = await delivery;
        if (typeof result?.accepted === "boolean") accepted = result.accepted;
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "AGENT_BUSY") accepted = false;
      }
      if (accepted === undefined) {
        this.reportQueueError(state, head.id, "Promoted input delivery is uncertain");
      }
      const cleaned = await this.withAdmission(state.id, async () => {
        const turn = this.ensureTurn(state, head.id);
        turn.deliveryPending = false;
        if (accepted === undefined) {
          if (claim.durable) this.markUnresolved(state.id, head.id);
          return false;
        }
        if (!accepted) return this.settleDelivery(state, head.id, claim, "release");
        // Never report an unresolved durable receipt as canceled. Legacy
        // adapters still need the in-memory acceptance fence before removal.
        if (!claim.durable) this.markDeliveredIntoAnotherTurn(state, head.id, runtimeTurnId);
        if (!await this.settleDelivery(state, head.id, claim, "complete")) return false;
        if (claim.durable) this.markDeliveredIntoAnotherTurn(state, head.id, runtimeTurnId);
        this.renumberQueue(state);
        this.notifyQueue(state.id);
        return true;
      });
      // Completion may have tried to drain while this input was reserved.
      void this.drain(state.id);
      if (!cleaned || accepted === undefined) return;
      if (!accepted) await delay(PROMOTED_DELIVERY_RETRY_MS);
    }
  }

  /** Keep accepted inputs out of execution even when durable cleanup fails. */
  private async removeDeliveredInput(state: SessionState, turnId: string): Promise<boolean> {
    try {
      await this.queue.remove(state.id, turnId);
      this.renumberQueue(state);
      this.notifyQueue(state.id);
      return true;
    } catch {
      this.reportQueueError(state, turnId, "Delivered input could not be removed from the durable queue");
      return false;
    }
  }

  private reportQueueError(state: SessionState, turnId: string | undefined, message: string): void {
    this.emit(state, "turn.activity", {
      event: { type: "error", error: { code: "INTERNAL", message, retriable: true, traceId: "" } },
    }, { turnId });
  }

  /**
   * An injected entry never runs its own turn: its input was delivered into the
   * turn that was already running, and the transcript rows come from that turn's
   * steering messages. Its RACP turn is canceled so no client is left believing a
   * queued turn is still waiting.
   */
  private markDeliveredIntoAnotherTurn(state: SessionState, turnId: string, runtimeTurnId: string): void {
    const turn = state.turns.get(turnId);
    // A delivered entry is queued, not active: it never occupied the session, so
    // the check is "not already terminal" rather than `isActive`.
    if (!turn || isTerminal(turn.status)) return;
    turn.deliveredIntoTurnId = runtimeTurnId;
    turn.status = "canceled";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
  }

  /** Keep busy checks and queue writes atomic across concurrent senders. */
  private async withAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.admissions.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.admissions.get(sessionId) === settled) this.admissions.delete(sessionId);
    }
  }

  private async cancelQueued(state: SessionState, turn: TurnRecord, reason?: TurnEndReason): Promise<RacpTurn> {
    if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
      throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
    }
    const removed = await this.queue.remove(state.id, turn.id);
    if (!removed) throw racpError("CONFLICT", "the queued input is no longer available");
    this.finishCancellation(state, turn, reason);
    return this.toRacpTurn(state, turn);
  }

  private finishCancellation(state: SessionState, turn: TurnRecord, reason?: TurnEndReason): void {
    turn.status = "canceled";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.canceled", {
      turn: this.toRacpTurn(state, turn), ...(reason ? { reason } : {}),
    }, { turnId: turn.id });
    this.renumberQueue(state);
    this.notifyQueue(state.id);
  }

  private renumberQueue(state: SessionState): void {
    this.queue.list(state.id).forEach((record, index) => {
      const turn = state.turns.get(record.id);
      if (turn) turn.queuePosition = index + 1;
    });
  }

  private afterApproval(state: SessionState, turnId: string | undefined): void {
    const turn = turnId ? state.turns.get(turnId) : undefined;
    if (turn && turn.status === "waiting_approval" && this.approvals.list(state.id).length === 0) {
      turn.status = "running";
    }
    if (state.status === "waiting_permission" && this.approvals.list(state.id).length === 0) {
      state.status = state.activeTurnId ? "running" : "idle";
    }
  }

  private async syncPendingApprovals(state: SessionState): Promise<void> {
    await this.approvals.syncPendingTools(state.id, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      lifetimeMs: this.approvalLifetime(state),
      allowSession: this.allowRemoteSessionGrants,
    });
  }

  private approvalLifetime(state: SessionState): number {
    return state.remoteSubscribers > 0 ? this.policy.approvalLifetimeMs : this.localApprovalLifetimeMs;
  }

  private applyStatus(state: SessionState, status: AgentStatus): void {
    if (status.isRunning) {
      state.status = status.pendingToolConfirmations > 0 ? "waiting_permission" : "running";
    } else if (state.status === "running" || state.status === "waiting_permission") {
      state.status = "idle";
    }
    if (status.planningState) state.planningState = status.planningState;
  }

  private emit(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string },
  ): void {
    const durable = racpDurable(kind);
    if (durable) state.revision += 1;
    const turnPayload = this.turnEventPayload(state, kind, payload, meta.turnId);
    this.hub.publish({
      scope: "session",
      sessionId: state.id,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      revision: state.revision,
      kind,
      ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
      ...(meta.nestedParentToolCallId ? { nestedParentToolCallId: meta.nestedParentToolCallId } : {}),
      ...(meta.agentName ? { agentName: meta.agentName } : {}),
      payload: this.boundPayload(turnPayload),
    });
  }

  private emitSessionChanged(state: SessionState): void {
    this.emit(state, "session.changed", { sessionId: state.id, status: state.status, planningState: state.planningState }, {});
    this.emitHostSessionChanged(state);
  }

  private emitHostSessionChanged(state: SessionState): void {
    this.hub.publish({
      scope: "host",
      sessionId: state.id,
      revision: state.revision,
      kind: "session.changed",
      payload: { sessionId: state.id, status: state.status, planningState: state.planningState },
    });
  }

  private boundPayload(payload: unknown): unknown {
    if (deltaStreamPayloadFits(payload, this.limits.maxFrameBytes)) return payload;
    const encoded = JSON.stringify(payload);
    if (encoded === undefined || encoded.length <= this.limits.maxFrameBytes) return payload;
    const record = (payload ?? {}) as { event?: { type?: string }; itemId?: string; itemType?: string };
    return {
      truncated: true,
      ...(record.itemType ? { itemType: record.itemType } : {}),
      ...(record.itemId ? { itemId: record.itemId } : {}),
      event: record.event ? { type: record.event.type } : undefined,
      preview: encoded.slice(0, 2_000),
    };
  }

  private itemFromEvent(
    event: AgentEvent,
    envelope: AgentEventEnvelope,
    turnId: string | undefined,
    status: "streaming" | "completed",
    itemType: RacpItemType,
  ): RacpItemSummary {
    let id: string;
    let content: unknown;
    switch (event.type) {
      case "message_start":
      case "message_end":
        id = event.message.id;
        content = event.message;
        break;
      case "tool_start":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
        break;
      case "tool_end":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, result: event.result, isError: event.isError ?? false };
        break;
      case "compaction_start":
        id = `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason };
        break;
      case "compaction_end":
        id = event.mark?.id ?? `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, ok: event.ok, mark: event.mark };
        break;
      default:
        id = this.ids.next("item");
        content = event;
    }
    return {
      id,
      turnId: turnId ?? "",
      itemType,
      status,
      createdAt: new Date(envelope.ts).toISOString(),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      content,
    };
  }

  private inputFromAsktool(
    request: AskToolRequest,
    state: SessionState,
    turnId: string,
    envelope: AgentEventEnvelope,
  ): RacpInputRequest {
    return {
      id: request.requestId,
      sessionId: state.id,
      turnId,
      expiresAt: new Date(this.clock.now() + this.approvalLifetime(state)).toISOString(),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      questions: request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        // RACP v1 keeps answer choices as labels; the desktop-only description
        // remains local to the inline asktool card.
        options: question.options.map(askToolOptionLabel),
        multiSelect: question.multiSelect ?? false,
      })),
    };
  }

  private toRacpSession(summary: SessionSummary, state: SessionState): RacpSession {
    return {
      id: summary.id,
      title: summary.title,
      ...(summary.projectId ? { projectId: summary.projectId } : {}),
      ...(summary.workspaceLabel ? { workspaceLabel: summary.workspaceLabel } : {}),
      ...(summary.workspaceId ? { workspaceId: summary.workspaceId } : {}),
      ...(summary.workspaceName ? { workspaceName: summary.workspaceName } : {}),
      ...(summary.archived ? { archived: true } : {}),
      mode: summary.mode,
      status: state.status,
      planningState: state.planningState,
      permissionMode: summary.permissionMode,
      ...(summary.providerId ? { providerId: summary.providerId } : {}),
      ...(summary.modelId ? { modelId: summary.modelId } : {}),
      ...(summary.thinkingLevel ? { thinkingLevel: summary.thinkingLevel } : {}),
      ...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}),
      queuedTurnIds: this.queue.list(summary.id).map((record) => record.id),
      revision: state.revision,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  private toRacpTurn(state: SessionState, turn: TurnRecord): RacpTurn {
    const position = turn.status === "queued" ? this.queue.position(state.id, turn.id) : undefined;
    const origin = this.turnOrigin(turn.principalSubject);
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      admission: turn.admission,
      ...(position ? { queuePosition: position } : {}),
      effectivePermissionMode: turn.effectivePermissionMode,
      ...(turn.idempotencyKey ? { idempotencyKey: turn.idempotencyKey } : {}),
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      ...(origin ? { origin } : {}),
    };
  }

  private ensureTurn(state: SessionState, turnId: string): TurnRecord {
    let turn = state.turns.get(turnId);
    if (!turn) {
      const queued = this.queue.list(state.id).find(record => record.id === turnId);
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: queued ? "queue" : "reject_if_busy",
        effectivePermissionMode: queued?.effectivePermissionMode ?? state.permissionMode,
        idempotencyKey: queued?.idempotencyKey,
        principalSubject: queued?.principalSubject,
        relayScope: queued?.relayScope,
      };
      state.turns.set(turnId, turn);
      this.turnIndex.set(turnId, state.id);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value;
        if (oldest === undefined || oldest === state.activeTurnId) break;
        state.turns.delete(oldest);
        this.turnIndex.delete(oldest);
      }
    }
    return turn;
  }

  private resolveTurnId(state: SessionState, runtimeTurnId: string): string {
    const alias = this.runtimeAliases.get(runtimeTurnId);
    if (alias) return alias;
    // prompt() can emit events before acknowledging its runtime id. Bind
    // those events to this attempt, not to a later queue head.
    const starting = this.startingQueuedTurns.get(state.id);
    if (starting && !starting.runtimeTurnId && !state.turns.has(runtimeTurnId)) {
      starting.runtimeTurnId = runtimeTurnId;
      this.runtimeAliases.set(runtimeTurnId, starting.id);
      return starting.id;
    }
    return runtimeTurnId;
  }

  private stateForTurn(turnId: string): SessionState {
    const sessionId = this.turnIndex.get(turnId);
    if (!sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown`);
    return this.state(sessionId);
  }

  private sessionOfResult(approvalId: string): string {
    for (const state of this.states.values()) {
      if (this.approvals.result(approvalId) && state.turns.size >= 0) return state.id;
    }
    throw racpError("NOT_FOUND", `approval ${approvalId} is unknown`);
  }

  private isBusy(state: SessionState): boolean {
    return this.isOccupied(state) || this.queue.size(state.id) > 0;
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return (
      this.hasActiveTurn(state) ||
      state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false)
    );
  }

  private hasActiveTurn(state: SessionState): boolean {
    const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return Boolean(turn && isActive(turn.status));
  }

  private rememberIdempotency(key: string, entry: IdempotencyEntry): void {
    this.idempotency.set(key, entry);
    while (this.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest === undefined) break;
      this.idempotency.delete(oldest);
    }
  }

  private requireRole(principal: Principal, operation: RacpOperation): void {
    if (!rolesAllowOperation(principal.roles, operation)) {
      throw racpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionSummary> {
    const summary = await this.sessions.get(sessionId);
    if (!summary) throw racpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return summary;
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        id: sessionId,
        revision: 0,
        status: "idle",
        planningState: "inactive",
        permissionMode: "ask",
        turns: new Map(),
        activeItems: new Map(),
        pendingInputs: new Map(),
        remoteSubscribers: 0,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }
}

function isActive(status: RacpTurn["status"]): boolean {
  return RACP_ACTIVE_TURN_STATUSES.includes(status);
}

/** A turn that can no longer change: canceled or settled by its own run. */
function isTerminal(status: TurnRecord["status"]): boolean {
  return !isActive(status) && status !== "queued";
}

/** The RACP event kind that publishes one terminal turn state. */
function turnEventKindForStatus(
  status: RacpTurn["status"],
): Parameters<EventHub["publish"]>[0]["kind"] {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    case "canceled":
      return "turn.canceled";
    default:
      throw new Error(`turn status ${status} is not terminal`);
  }
}

function racpDurable(kind: Parameters<EventHub["publish"]>[0]["kind"]): boolean {
  return kind !== "turn.activity" && kind !== "item.delta" && kind !== "tool.progress" && kind !== "terminal.output";
}

function highestRole(roles: RacpRole[]): RacpRole {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("controller")) return "controller";
  if (roles.includes("approver")) return "approver";
  return "viewer";
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw racpError("INVALID_ARGUMENT", "sessionId is required");
  return sessionId;
}

/** Small stable hash so a reused idempotency key with other input is detected. */
export function hashInput(input: StartTurnParams["input"]): string {
  const encoded = JSON.stringify({
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.sessionMessageId ? { sessionMessageId: input.sessionMessageId } : {}),
  });
  let hash = 5381;
  for (let index = 0; index < encoded.length; index += 1) {
    hash = ((hash << 5) + hash + encoded.charCodeAt(index)) | 0;
  }
  return `${encoded.length}:${(hash >>> 0).toString(16)}`;
}

export type { UiMessage };

/** Bounded attempts to fold a promoted entry into the turn that just started. */
const PROMOTED_DELIVERY_ATTEMPTS = 8;
/** Gap between those attempts: the runtime accepts input once its run is live. */
const PROMOTED_DELIVERY_RETRY_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
