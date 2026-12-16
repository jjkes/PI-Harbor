import { AsyncLocalStorage } from "node:async_hooks";
import {
  AgentHost,
  RacpError,
  RuntimePortError,
  type ApprovalPort,
  type Principal,
  type QueueEntryView,
  type QueuedTurnRecord,
  type RuntimePort,
  type SubscriptionSink,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "@pi-harbor/agent-host";
import {
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
  listHostModelCatalog,
  toSessionSummary,
  type HostSessionRecord,
} from "@pi-harbor/host-runtime";
import { createRelayManagement } from "./account/relay-management.ts";
import type {
  AgentEventEnvelope,
  AgentPromptRequest,
  AgentQueueChangedEvent,
  AgentQueueDismissReviewedRequest,
  AgentQueuePushRequest,
  AskToolResolution,
  PendingInteractiveRequests,
  QueuedTurnSummary,
  RacpApprovalResult,
  RacpEventEnvelope,
  RacpPermissionMode,
  RacpPolicy,
  RacpTurnOrigin,
} from "@pi-harbor/shared";
import { ErrorCodes, IPC, RELAY_SUBJECT_PREFIX, isGlobalPermissionMode, parseAccountDeviceSubject } from "@pi-harbor/shared";

// Internal invocations preserve object identity. Renderer IPC cannot clone a Symbol.
export const ACCOUNT_DEVICE_DELIVERY = Symbol("account-device-delivery");

type IpcInvoke = (channel: string, args: readonly unknown[]) => Promise<unknown>;
export type DeliverPrompt = (
  request: AgentPromptRequest,
  source?: typeof ACCOUNT_DEVICE_DELIVERY,
) => Promise<{ accepted: boolean; turnId: string }>;

/**
 * Rank the three permission modes on a permissive scale so a "narrower"
 * per-turn ceiling can be recognised. `ask` (0) is most restrictive; `auto`
 * (2) is most permissive. A ceiling that lowers rank narrows; one that
 * raises rank widens (an escalation the runtime must refuse).
 */
const PERMISSION_MODE_RANK: Record<RacpPermissionMode, number> = {
  ask: 0,
  "accept-edits": 1,
  auto: 2,
};

function isWidening(session: RacpPermissionMode, effective: RacpPermissionMode): boolean {
  return PERMISSION_MODE_RANK[effective] > PERMISSION_MODE_RANK[session];
}

/** Recheck the session at each delivery boundary; never loosen an earlier cap. */
export function accountDeviceCeiling(
  session: unknown,
  effective: RacpPermissionMode | undefined,
  ceiling = effective,
): RacpPermissionMode {
  if (!isGlobalPermissionMode(session) || !isGlobalPermissionMode(effective) || !isGlobalPermissionMode(ceiling)) return "ask";
  const cap = isWidening(effective, ceiling) ? effective : ceiling;
  return isWidening(session, cap) ? session : cap;
}

type HostLike = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

/** Interactive cards one read may restore; a session never has many open. */
const MAX_PENDING_INTERACTIVE = 8;

export type AgentHostBridgeOptions = {
  invoke: IpcInvoke;
  deliverPrompt: DeliverPrompt;
  policy?: { get(): Readonly<RacpPolicy> };
  channels: typeof IPC.invoke;
  getHost: () => HostLike | null;
  /** Runtime-side busy state the event stream cannot see (active turn map,
   * manual compaction). */
  isSessionBusy?: (sessionId: string) => boolean;
  authorizeDelivery?: (record: QueuedTurnRecord) => "deliver" | "defer" | "cancel";
  relayScopeForPrincipal?: (subject: string) => string | undefined;
  /** Signed-ledger device that started a turn (detailed design §4.12); absent without an account. */
  resolveOrigin?: (subject: string) => RacpTurnOrigin | undefined;
  /** Renderer fan-out for queue changes (`agent/event/queueChanged`). */
  onQueueChange?: (event: AgentQueueChangedEvent) => void;
  /** Renderer refresh hint after a relay controller creates, archives or changes Team. */
  onRelaySessionChange?: (change: { readonly kind: "created" | "archived" | "team"; readonly sessionId: string }) => void;
  /** Push a stored Team change into a live runtime before its next Task. */
  pushDelegationLaunch?: (sessionId: string) => Promise<void>;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/** The local desktop: the SSH-paired owner device of its own Host. */
export const DESKTOP_PRINCIPAL: Principal = {
  subject: "desktop",
  roles: ["owner"],
  pairedDevice: true,
};

/**
 * Prompt delivery goes directly to Main's private port: invoking the public
 * prompt handler here would re-enter admission while holding its session lock.
 * Other operations reuse the existing registered IPC handlers.
 */
export function createAgentHostBridge(options: AgentHostBridgeOptions) {
  const abortingTurns = new Map<string, string>();
  // Only the exact object passed to Main's private dispatcher may bypass the
  // public card handler. A concurrent renderer click has a different object.
  const hostDecisions = new WeakSet<object>();
  const answered = new Set<string>();
  const askKey = (resolution: AskToolResolution) => JSON.stringify([resolution.sessionId, resolution.requestId]);
  // Edit and notification metadata belong to this immediate send only, not
  // the shared turn contract or a queued send racing it in the same session.
  const immediate = new AsyncLocalStorage<{ request?: AgentPromptRequest }>();

  async function invokeDecision(channel: string, resolution: object): Promise<void> {
    hostDecisions.add(resolution);
    try {
      const result = await options.invoke(channel, [resolution]);
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
        throw new RacpError("CONFLICT", "the decision was not acknowledged");
      }
    } finally {
      hostDecisions.delete(resolution);
    }
  }

  const requireHost = (): HostLike => {
    const host = options.getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
    return host;
  };

  const runtime: RuntimePort = {
    async prompt(request: TurnStartRequest) {
      const context = request.principal === DESKTOP_PRINCIPAL ? immediate.getStore() : undefined;
      const local = context?.request?.sessionId === request.sessionId ? context.request : undefined;
      if (context && local) delete context.request;
      try {
        const summary = await sessions.get(request.sessionId);
        const accountDevice = parseAccountDeviceSubject(request.principal.subject) !== null;
        // Direct/SSH callers keep the existing refusal on widening. Account
        // delivery instead clamps to any stricter session mode seen after admission.
        if (
          !accountDevice &&
          summary &&
          summary.permissionMode !== request.effectivePermissionMode &&
          isWidening(summary.permissionMode, request.effectivePermissionMode)
        ) {
          throw new RacpError(
            "FORBIDDEN",
            "the local runtime cannot widen the per-turn permission ceiling",
            {
              details: {
                sessionPermissionMode: summary.permissionMode,
                effectivePermissionMode: request.effectivePermissionMode,
              },
            },
          );
        }
        const permissionModeOverride = accountDevice
          ? accountDeviceCeiling(summary?.permissionMode, request.effectivePermissionMode, request.permissionCeiling)
          : summary && summary.permissionMode !== request.effectivePermissionMode
            ? request.effectivePermissionMode
            : undefined;
        const result = await options.deliverPrompt(
          {
            sessionId: request.sessionId,
            content: request.content,
            ...(local ? {
              viewingSessionId: local.viewingSessionId,
              // Preserve explicitly empty fields for the ledger's validation;
              // the shared turn port normalizes falsy optional inputs away.
              sessionMessageId: local.sessionMessageId,
              messageId: local.messageId,
              attachments: local.attachments,
              truncateBefore: local.truncateBefore,
              truncateFromMessageId: local.truncateFromMessageId,
            } : {}),
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { messageId: request.userMessageId } : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
            ...(permissionModeOverride ? { permissionMode: permissionModeOverride } : {}),
          },
          accountDevice ? ACCOUNT_DEVICE_DELIVERY : undefined,
        );
        const origin = options.resolveOrigin?.(request.principal.subject);
        if (origin) {
          // Persist with the turn so history keeps showing the origin after a
          // reload or Host restart. A failed write never fails the prompt.
          try {
            await requireHost().call("session.setTurnOrigin", { turnId: result.turnId, origin });
          } catch (error) {
            options.log("warn", "turn origin could not be persisted", {
              sessionId: request.sessionId,
              turnId: result.turnId,
              error: errorMessage(error),
            });
          }
        }
        return { turnId: result.turnId };
      } catch (error) {
        const code = runtimeErrorCode(error);
        if (code === ErrorCodes.AGENT_BUSY) {
          // The original JSON-RPC code can be numeric. Preserve it on the cause
          // and leave the queued collaboration message pending for a retry.
          const message = error instanceof Error ? error.message : "Session is busy";
          throw new RuntimePortError(code, message, { cause: error });
        }
        if (!local && request.sessionMessageId) {
          try {
            await requireHost().call("session.collaboration.fail", {
              messageId: request.sessionMessageId,
              error: errorMessage(error),
            });
          } catch (persistenceError) {
            options.log("warn", "collaboration dispatch failure persistence failed", {
              sessionId: request.sessionId,
              messageId: request.sessionMessageId,
              error: String(persistenceError),
            });
          }
        }
        // Main reports failures as `errorCode` (optionally under `data`); the
        // port contract is `RuntimePortError.code`, and Agent Host reads only it.
        throw code ? new RuntimePortError(code, errorMessage(error), { cause: error }) : error;
      }
    },
    /**
     * Deliver one more user message into a running turn (`send now` keeps the
     * promoted messages adjacent). This is the same channel the Composer's
     * Alt+Enter uses, so admission, attachments, and persistence are unchanged.
     */
    async steer(request: TurnSteerRequest) {
      try {
        const result = (await options.invoke(options.channels.agentSteer, [
          {
            sessionId: request.sessionId,
            expectedTurnId: request.turnId,
            content: request.content,
            ...((request.userMessageId ?? request.sessionMessageId)
              ? { messageId: request.userMessageId ?? request.sessionMessageId }
              : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
          },
          ...(parseAccountDeviceSubject(request.principal.subject) ? [ACCOUNT_DEVICE_DELIVERY] : []),
        ])) as { accepted?: boolean } | undefined;
        return { accepted: result?.accepted !== false };
      } catch (error) {
        options.log("warn", "agent host steer failed", {
          sessionId: request.sessionId,
          turnId: request.turnId,
          error: String(error),
        });
        return { accepted: false };
      }
    },
    async stop(sessionId: string, turnId?: string) {
      if (!turnId?.trim()) return { requested: false };
      const result = (await options.invoke(options.channels.agentStop, [{ sessionId, turnId }])) as
        | { requested?: boolean }
        | undefined;
      return { requested: result?.requested === true };
    },
    async abort(sessionId: string, turnId?: string) {
      if (!turnId) throw new RacpError("TURN_NOT_FOUND", "abort requires a turn target");
      // Main marks the turn only after acquiring the operation lock and matching its ID.
      await options.invoke(options.channels.agentAbort, [{ sessionId, turnId }]);
    },
    async respondInput(resolution: AskToolResolution) {
      const key = askKey(resolution);
      if (answered.has(key)) throw new RacpError("CONFLICT", "the question was already answered");
      answered.add(key);
      try {
        await invokeDecision(options.channels.askToolResolve, resolution);
      } catch (error) {
        answered.delete(key);
        throw error;
      }
      if (answered.size > 1000) {
        const oldest = answered.values().next().value;
        if (oldest !== undefined) answered.delete(oldest);
      }
    },
    isBusy(sessionId: string) {
      return options.isSessionBusy?.(sessionId) ?? false;
    },
  };

  const approvals: ApprovalPort = {
    async resolveTool(requestId, decision) {
      await invokeDecision(options.channels.toolResolvePermission, { requestId, decision });
    },
    async resolveContract(input) {
      // The plans.resolve handler needs the submitting turn and tool call,
      // which only the host's pending proposal row carries.
      const host = requireHost();
      const pending = await host.call<{ plans?: Array<import("@pi-harbor/shared").PlanProposal> }>(
        "plans.pending",
        { sessionId: input.sessionId },
      );
      const proposal = (pending.plans ?? []).find((candidate) => candidate.id === input.proposalId);
      if (!proposal) throw new RacpError("NOT_FOUND", `proposal ${input.proposalId} is not pending`);
      if (input.requireRelayTurn && (input.requireRelayTurn() !== proposal.turnId ||
          input.sessionId !== proposal.sessionId || !proposal.toolCallId?.trim() ||
          !Number.isSafeInteger(proposal.version) || proposal.version <= 0 ||
          (input.version !== undefined && input.version !== proposal.version))) {
        throw new RacpError("APPROVAL_STALE", "the proposal target changed");
      }
      const version = input.requireRelayTurn ? proposal.version : input.version;
      await invokeDecision(options.channels.plansResolve, {
        proposalId: input.proposalId,
        sessionId: input.sessionId,
        turnId: proposal.turnId ?? "",
        toolCallId: proposal.toolCallId ?? "",
        action: input.action,
        ...(version !== undefined ? { version } : {}),
        ...(input.permissionMode ? { targetPermissionMode: input.permissionMode } : {}),
      });
    },
    listPendingTools: (sessionId) => listPendingToolRequests(options.getHost, sessionId),
  };

  // Session reads and the persisted turn queue (schema v15, ADR 0213) go
  // straight to host-core; the same ports serve the headless Host.
  const sessions = createHostSessionPort(options.getHost);
  const queueStore = createHostQueueStore(options.getHost);

  const agentHost = new AgentHost({
    runtime,
    policy: options.policy,
    sessions,
    approvals,
    queueStore,
    // Authorized approvers get Desktop's full decision vocabulary, including a
    // by-tool session grant; role, live consent and ceiling guards still apply.
    allowRemoteSessionGrants: true,
    // Even a malformed restored relay identity must never fall through as local.
    relayScopeForPrincipal: options.relayScopeForPrincipal,
    authorizeDelivery: options.authorizeDelivery ?? ((record) =>
      record.principalSubject.startsWith(RELAY_SUBJECT_PREFIX) ? "defer" : "deliver"),
    resolveOrigin: options.resolveOrigin,
    onQueueChange: (sessionId, entries) => {
      options.onQueueChange?.({ sessionId, entries: entries.map(summarizeQueueEntry) });
    },
  });

  function summarizeQueueEntry(entry: QueueEntryView): QueuedTurnSummary {
    const review = agentHost.queueReview(entry.turn.sessionId, entry.turn.id);
    return { ...toQueueSummary(entry), ...(review ? { review } : {}) };
  }

  /** The desktop's queue operations, all under the owner principal. */
  const queue = {
    async push(request: AgentQueuePushRequest): Promise<QueuedTurnSummary> {
      const result = await forIpc(() =>
        agentHost.startTurn(DESKTOP_PRINCIPAL, {
          sessionId: request.sessionId,
          admission: "queue",
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          input: {
            text: request.content,
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
          },
          context: { requestId: `desktop-queue-${Date.now().toString(36)}` },
        }),
      );
      const entry = agentHost.queueEntries(request.sessionId).find((candidate) => candidate.turn.id === result.turn.id);
      return entry
        ? summarizeQueueEntry(entry)
        : {
            id: result.turn.id,
            sessionId: request.sessionId,
            content: request.content,
            ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
            ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
            position: 0,
            createdAt: new Date().toISOString(),
          };
    },
    list(sessionId: string): QueuedTurnSummary[] {
      return agentHost.queueEntries(sessionId).map(summarizeQueueEntry);
    },
    isHeld(sessionId: string): boolean {
      return agentHost.queue.isHeld(sessionId);
    },
    async resume(sessionId: string) {
      return forIpc(() => agentHost.resumeQueue(DESKTOP_PRINCIPAL, sessionId));
    },
    async dismissReviewed({ sessionId, turnId, kind }: AgentQueueDismissReviewedRequest): Promise<void> {
      await forIpc(() => agentHost.dismissReviewedTurn(DESKTOP_PRINCIPAL, sessionId, turnId, kind));
    },
    async remove(turnId: string): Promise<void> {
      const turn = agentHost.getTurn(turnId);
      const entry = agentHost.queueEntries(turn.sessionId).find((candidate) => candidate.turn.id === turnId);
      if (entry?.sessionMessageId) {
        await requireHost().call("session.collaboration.cancel", {
          sessionId: turn.sessionId,
          messageId: entry.sessionMessageId,
        });
      }
      await forIpc(() => agentHost.cancelTurn(DESKTOP_PRINCIPAL, turnId));
    },
    async cancelSessionMessage(sessionId: string, messageId: string): Promise<boolean> {
      return forIpc(() => agentHost.cancelSessionMessage(DESKTOP_PRINCIPAL, sessionId, messageId));
    },
    async prioritize(turnId: string): Promise<void> {
      await forIpc(() => agentHost.prioritizeTurn(DESKTOP_PRINCIPAL, turnId));
    },
    async reorder(
      turnId: string,
      direction: "up" | "down",
    ): Promise<{ moved: boolean }> {
      return forIpc(() => agentHost.reorderTurn(DESKTOP_PRINCIPAL, turnId, direction));
    },
  };

  async function configureSession(sessionId: string, changes: Record<string, unknown>, idleOnly: boolean) {
    const current = await sessions.get(sessionId);
    if (!current) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
    if (idleOnly && (options.isSessionBusy?.(sessionId) || agentHost.describeSession(current).activeTurnId)) {
      throw new RacpError("CONFLICT", "the session has an active turn");
    }
    try {
      await requireHost().call("session.configure", { id: sessionId, mode: current.mode, ...changes });
    } catch (error) {
      const code = runtimeErrorCode(error);
      const message = errorMessage(error);
      if (code === "NOT_FOUND" || code === "SESSION_NOT_FOUND") throw new RacpError("NOT_FOUND", message);
      if (code === "CONFLICT" || (code !== undefined && code.startsWith("PLAN_"))) throw new RacpError("CONFLICT", message);
      if (code === "INVALID_PARAMS" || code === "INVALID_ARGUMENT") throw new RacpError("INVALID_ARGUMENT", message);
      if (code === "HOST_UNAVAILABLE") throw new RacpError("AGENT_UNAVAILABLE", message, { retriable: true });
      throw new RacpError("INTERNAL", message);
    }
    const updated = await sessions.get(sessionId);
    if (!updated) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return updated;
  }

  const relayManagement = createRelayManagement({
    getHost: options.getHost,
    agentHost,
    ...(options.isSessionBusy ? { isSessionBusy: options.isSessionBusy } : {}),
    ...(options.pushDelegationLaunch ? { pushDelegationLaunch: options.pushDelegationLaunch } : {}),
    ...(options.onRelaySessionChange ? { onSessionChange: options.onRelaySessionChange } : {}),
  });

  return {
    agentHost,
    relayManagement,
    authorizeRelayControl(subject: string): boolean {
      return Boolean(options.relayScopeForPrincipal?.(subject));
    },
    async startPrompt(request: AgentPromptRequest) {
      const result = await forIpc(() => immediate.run({ request }, () =>
        agentHost.startTurn(DESKTOP_PRINCIPAL, {
          sessionId: request.sessionId,
          admission: "reject_if_busy",
          input: {
            text: request.content,
            sessionMessageId: request.sessionMessageId,
            userMessageId: request.messageId,
            voiceOrigin: request.voiceOrigin,
            attachments: request.attachments,
          },
          context: { requestId: `desktop-prompt-${Date.now().toString(36)}` },
        }),
      ));
      return { accepted: result.accepted, turnId: result.turn.id };
    },
    sessions: {
      ...sessions,
      // The renderer's session list also includes native and remote backends.
      async list() {
        const result = await requireHost().call<{ sessions: HostSessionRecord[] }>("session.list");
        return result.sessions.map(toSessionSummary);
      },
      /** RACP relay model selection: change only the model/thinking of an idle session. */
      async configureModel(sessionId: string, input: { providerId: string; modelId: string; thinkingLevel?: string }) {
        return configureSession(sessionId, {
          providerId: input.providerId,
          modelId: input.modelId,
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
        }, true);
      },
      /**
       * RACP relay permission selection: change only the permission mode. The
       * Host ceiling is rechecked by RACP; a running turn persists the new mode
       * for its next admission while its pinned ceiling stays in force.
       */
      async configurePermission(sessionId: string, input: { permissionMode: string }) {
        return configureSession(sessionId, { permissionMode: input.permissionMode }, false);
      },
    },
    observeWorkTarget(sessionId: string): string | null {
      return agentHost.observeWorkTarget(sessionId).activeTurnId;
    },
    /**
     * Every interactive request this session is waiting on: the ask questions
     * this sidecar generation still holds plus Host-owned permission requests.
     * A renderer that reloaded reads this instead of keeping a card that no
     * longer exists; both lists are bounded.
     */
    async pendingInteractiveRequests(sessionId: string): Promise<PendingInteractiveRequests> {
      const asks = agentHost.pendingInputRequests(sessionId)
        .slice(0, MAX_PENDING_INTERACTIVE)
        .map((entry) => entry.original);
      const pending = await listPendingToolRequests(options.getHost, sessionId);
      return {
        asks,
        permissions: pending.slice(0, MAX_PENDING_INTERACTIVE).map(
          ({ createdAt: _createdAt, expiresAt: _expiresAt, ...request }) => request,
        ),
      };
    },
    /**
     * The single open ask of a session, or `null` when none or several are
     * open: an answer that cannot be attributed to exactly one question must
     * fail closed rather than guess.
     */
    openAsk(sessionId: string) {
      const open = agentHost.pendingInputRequests(sessionId);
      if (open.length !== 1) return null;
      const [entry] = open;
      return {
        inputId: entry.input.id,
        turnId: entry.input.turnId,
        requestId: entry.original.requestId,
        toolCallId: entry.original.toolCallId,
        questions: entry.original.questions,
      };
    },
    /** Resolve one open ask through the Host-owned input path. */
    async resolveOpenAsk(input: { sessionId: string; inputId: string; answers: Array<string[] | null> }) {
      return forIpc(() => agentHost.respondInput(DESKTOP_PRINCIPAL, {
        inputId: input.inputId,
        answers: input.answers,
        context: { requestId: `live-voice:${input.sessionId}` },
      }));
    },
    isHostDecision(resolution: object): boolean {
      return hostDecisions.has(resolution);
    },
    /** Unknown asks retain the sidecar fallback. Known, answered asks must never fall through. */
    async resolveAskByRequestId(resolution: AskToolResolution): Promise<{ ok: boolean } | null> {
      const sessionId = String(resolution?.sessionId ?? "").trim();
      const requestId = String(resolution?.requestId ?? "").trim();
      if (!sessionId || !requestId) return null;
      if (answered.has(askKey(resolution))) throw new RacpError("CONFLICT", "the question was already answered");
      const entry = agentHost.pendingInputRequests(sessionId)
        .find((candidate) => candidate.original.requestId === requestId);
      if (!entry) return null;
      await forIpc(() => agentHost.respondInput(DESKTOP_PRINCIPAL, {
        inputId: entry.input.id,
        answers: resolution.answers,
        context: { requestId },
      }));
      return { ok: true };
    },
    lookupWorkAdmission(request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: import("@pi-harbor/shared").VoiceOrigin;
    }) {
      return agentHost.lookupTurnByIdempotency(DESKTOP_PRINCIPAL, request);
    },
    queue,
    async steerWorkSession(input: { sessionId: string; expectedTurnId: string; content: string; userMessageId: string; voiceOrigin: import("@pi-harbor/shared").VoiceOrigin }): Promise<boolean> {
      const result = await options.invoke(options.channels.agentSteer, [{
        sessionId: input.sessionId,
        expectedTurnId: input.expectedTurnId,
        content: input.content,
        messageId: input.userMessageId,
        voiceOrigin: input.voiceOrigin,
      }]) as { accepted?: boolean } | undefined;
      return result?.accepted === true;
    },
    async stopWorkSession(input: { sessionId: string; expectedTurnId: string; urgency: "graceful" | "immediate" }): Promise<{ status: "requested" | "stale-target" | "already-terminal" }> {
      const channel = input.urgency === "graceful" ? options.channels.agentStop : options.channels.agentAbort;
      const result = await options.invoke(channel, [{ sessionId: input.sessionId, turnId: input.expectedTurnId }]) as { requested?: boolean; aborted?: boolean; ok?: boolean } | undefined;
      const accepted = input.urgency === "graceful" ? result?.requested === true : result?.aborted === true || result?.ok === true;
      return accepted ? { status: "requested" } : { status: "stale-target" };
    },
    /** A ledger stores the actual durable turn, which can differ from a queue ID. */
    async interruptSessionMessage(sessionId: string, turnId: string): Promise<boolean> {
      const result = await options.invoke(options.channels.agentAbort, [{ sessionId, turnId }]) as { aborted?: boolean } | undefined;
      return result?.aborted !== false;
    },
    /** Feed one normalized runtime event; `agent_end` after an abort is `turn.interrupted`. */
    ingest(envelope: AgentEventEnvelope): void {
      const aborting = !!envelope.turnId && abortingTurns.get(envelope.sessionId) === envelope.turnId;
      const interrupted = envelope.event.type === "agent_end" && aborting;
      if (aborting && (interrupted || envelope.event.type === "error")) abortingTurns.delete(envelope.sessionId);
      try {
        agentHost.ingest(envelope, { interrupted });
      } catch (error) {
        options.log("warn", "agent host ingest failed", {
          sessionId: envelope.sessionId,
          type: envelope.event.type,
          error: String(error),
        });
      }
    },
    /** The desktop card or an IPC caller settled an approval outside the module. */
    settleApproval(
      approvalId: string,
      outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: string },
    ): void {
      const permissionMode = isGlobalPermissionMode(outcome.permissionMode)
        ? (outcome.permissionMode as RacpPermissionMode)
        : undefined;
      try {
        agentHost.settleApprovalExternally(approvalId, {
          ...(outcome.decision ? { decision: outcome.decision } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        });
      } catch (error) {
        options.log("warn", "agent host settle failed", { approvalId, error: String(error) });
      }
    },
    /**
     * The runtime settled one turn. Main is authoritative here: a real abort can
     * lose its terminal event (`isStaleTerminalEvent` drops a terminal event for
     * a turn main no longer owns, and the runtime need not emit one), and a turn
     * left active in the Host would hold the queue forever.
     */
    endTurn(
      sessionId: string,
      turnId: string,
      status: "completed" | "failed" | "interrupted" | "canceled",
      error?: { code: string; message: string; retriable: boolean; traceId: string },
    ): void {
      if (abortingTurns.get(sessionId) === turnId) abortingTurns.delete(sessionId);
      try {
        agentHost.endTurn(sessionId, turnId, status, error ? { error } : {});
      } catch (error_) {
        options.log("warn", "agent host end turn failed", {
          sessionId,
          turnId,
          status,
          error: String(error_),
        });
      }
    },
    onSessionEvent(sessionId: string, listener: (event: RacpEventEnvelope) => void): () => void {
      let subscriptionId: string | null = null;
      const sink: SubscriptionSink = {
        deliver(envelope) {
          try {
            listener(envelope);
          } catch (error) {
            options.log("warn", "agent host session event listener failed", {
              sessionId,
              eventKind: envelope.kind,
              error: String(error),
            });
          } finally {
            if (subscriptionId && envelope.sequence !== undefined) {
              agentHost.ack(subscriptionId, envelope.sequence);
            }
          }
        },
        close(error) {
          options.log("warn", "agent host session event subscription closed", {
            sessionId,
            errorCode: error.code,
          });
        },
      };
      const subscription = agentHost.subscribe(DESKTOP_PRINCIPAL, {
        scope: "session",
        sessionId,
      }, sink);
      subscriptionId = subscription.subscriptionId;
      return () => {
        if (subscriptionId) agentHost.unsubscribe(subscriptionId, sessionId);
        subscriptionId = null;
      };
    },
    markAborting(sessionId: string, turnId: string): void {
      abortingTurns.set(sessionId, turnId);
    },
    async listModels() {
      return listHostModelCatalog(requireHost());
    },
  };
}

export type AgentHostBridge = ReturnType<typeof createAgentHostBridge>;

/**
 * Main reports failures as `errorCode`, either on the error or under `data`
 * (its JSON-RPC envelope). The runtime port speaks `RuntimePortError.code`.
 */
function runtimeErrorCode(error: unknown): string | undefined {
  const rpc = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
  const code = rpc?.data?.errorCode ?? rpc?.errorCode;
  return typeof code === "string" && code ? code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Surface a module error through the IPC error contract (`errorCode`). */
async function forIpc<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RacpError) {
      throw Object.assign(new Error(error.message), {
        errorCode: error.code,
        details: error.details,
      });
    }
    // The port contract is `code`; the renderer's IPC contract is `errorCode`.
    if (error instanceof RuntimePortError) {
      throw Object.assign(new Error(error.message, { cause: error }), { errorCode: error.code });
    }
    throw error;
  }
}

function toQueueSummary(entry: QueueEntryView): QueuedTurnSummary {
  return {
    id: entry.turn.id,
    sessionId: entry.turn.sessionId,
    content: entry.content,
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.voiceOrigin ? { voiceOrigin: entry.voiceOrigin } : {}),
    ...(entry.attachments ? { attachments: entry.attachments } : {}),
    position: entry.turn.queuePosition ?? 0,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    createdAt: entry.turn.startedAt ?? new Date().toISOString(),
  };
}
