import { type ClientTransportFactory, RacpClient } from "@pi-harbor/racp/client";
import type {
  RacpApprovalRequest,
  RacpCursor,
  RacpEventEnvelope,
  RacpEventKind,
  RacpInputRequest,
  RacpInputResponse,
  RacpModelListResult,
  RacpPermissionMode,
  RacpPolicy,
  RacpProjectSummary,
  RacpServerCapabilities,
  RacpSession,
  RacpSessionMode,
  RacpSessionSnapshot,
  RacpSessionTeam,
  RacpTurn,
} from "@pi-harbor/shared";
import { type PhoneDecision, approvalPermissionMode, phoneDecisions } from "../conversation/approvals";
import {
  type HostManagement,
  parseBranches,
  parseProbe,
  parseProjects,
  parseSession,
  parseSessionTeam,
  parseWorkspace,
  parseWorkspaceList,
} from "./host-management";

/*
 * One Host, seen from the phone (android app design §3.2, §5).
 *
 * The transport is injected as a `ClientTransportFactory` — that is the shape the
 * consumer-connector produces (sharing design §3.12), and the same `RacpClient`
 * Desktop's remote backend uses. The same reader works with in-memory endpoints.
 *
 * The facade is deliberately small and mirrors the calls Desktop's remote backend
 * already makes, so a parameter shape here cannot silently disagree with the Host.
 * Adding a call means adding it in both places or not at all.
 */

/** What the phone shows for one Host; `reconnecting` reads as `connecting`. */
export type HostLinkState = "offline" | "connecting" | "connected" | "error";

export type CreateSessionInput = {
  readonly projectId: string;
  readonly mode: RacpSessionMode;
  /** Never above the Host's `remoteMaxPermissionMode` (§5.2). */
  readonly permissionMode: RacpPolicy["remoteMaxPermissionMode"];
  readonly title?: string;
};

export type Unsubscribe = () => void;

export type Subscription = {
  readonly subscriptionId: string;
  readonly ack: (sequence: number) => Promise<void>;
  readonly unsubscribe: () => Promise<void>;
};

export type StartTurnInput = {
  readonly sessionId: string;
  readonly text: string;
  /** `queue` when the session is busy (§5.3), `reject_if_busy` for the first send. */
  readonly admission: "reject_if_busy" | "queue";
  readonly idempotencyKey: string;
  readonly messageId: string;
};

export type ModelSelectionInput = {
  readonly providerId: string;
  readonly modelId: string;
  readonly thinkingLevel?: string;
};

/** This object is valid for exactly one verified handshake. */
export type RelayControls = {
  readonly turnQueue: boolean;
  startTurn(input: StartTurnInput): Promise<RacpTurn>;
  stopTurn?: (sessionId: string, turnId: string) => Promise<void>;
  /** Promote one queued turn; needs a negotiated queue (§5.3, §6.3). */
  prioritizeTurn?: (sessionId: string, turnId: string) => Promise<RacpTurn>;
  resumeQueue?: (sessionId: string) => Promise<void>;
  respondApproval?: (request: RacpApprovalRequest, decision: PhoneDecision, signal: AbortSignal) => Promise<boolean>;
  respondInput?: (request: RacpInputRequest, answers: RacpInputResponse["answers"], signal: AbortSignal) => Promise<boolean>;
  /** True only when the Host and this client negotiated remote model selection. */
  readonly relayModels: boolean;
  listModels?: () => Promise<RacpModelListResult>;
  configureModel?: (sessionId: string, input: ModelSelectionInput) => Promise<RacpSession>;
  /** True only when the Host and this client negotiated permission selection. */
  readonly relayPermissionMode: boolean;
  configurePermission?: (sessionId: string, permissionMode: RacpPermissionMode) => Promise<RacpSession>;
  /** True only when team mode is negotiated alongside relay management. */
  readonly relayTeam: boolean;
  getTeam?: (sessionId: string) => Promise<RacpSessionTeam>;
  configureTeam?: (sessionId: string, input: { expectedRevision: number; enabled: boolean }) => Promise<RacpSessionTeam>;
};

export type HostLink = {
  readonly deviceId: string;
  readonly hostId: string;
  readonly state: HostLinkState;
  /** From `connection/initialize`; `null` until the handshake succeeds. */
  readonly policy: RacpPolicy | null;
  /** From `connection/initialize`; `null` until the handshake succeeds. A-12 reads `eventKindFilter`. */
  readonly capabilities: RacpServerCapabilities | null;
  /** The principal's roles from `connection/initialize`; empty until connected. */
  readonly roles: readonly string[];
  listSessions(): Promise<readonly RacpSession[]>;
  listProjects(): Promise<readonly RacpProjectSummary[]>;
  createSession(input: CreateSessionInput): Promise<RacpSession>;
  /** A-07's seed: the session, its active turn and everything already said (§5.2). */
  attach(sessionId: string): Promise<RacpSessionSnapshot>;
  /** `events/subscribe` for one session; A-07 renders what `onEvent` delivers. */
  subscribe(sessionId: string, after?: RacpCursor): Promise<Subscription>;
  /**
   * `events/subscribe` with `scope: "host"` and only the named kinds (§6.3).
   * Only Hosts advertising `eventKindFilter` honor it, so callers check
   * `capabilities` first.
   */
  subscribeHost?(kinds: readonly RacpEventKind[]): Promise<Subscription>;
  onStateChange(handler: (state: HostLinkState) => void): Unsubscribe;
  readonly controls: RelayControls | null;
  /** Project/session/workspace management, only when `relayManage` was negotiated. */
  readonly management: HostManagement | null;
  /**
   * Every envelope for the subscribed sessions: item deltas, turn boundaries,
   * `approval.requested`/`approval.resolved`, `input.requested`/`input.resolved`.
   * The phone learns about requests here rather than through the server-request
   * channel, which answers the local renderer synchronously (§5.5).
   */
  onEvent(handler: (envelope: RacpEventEnvelope) => void): Unsubscribe;
  close(): Promise<void>;
};

export type HostLinkOptions = {
  readonly deviceId: string;
  readonly hostId: string;
  readonly transport: ClientTransportFactory;
  /** Reported to the Host in `connection/initialize` (spec §3). */
  readonly client: { readonly name: string; readonly version: string };
  readonly onChange?: (link: HostLink) => void;
  readonly log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/**
 * `RacpClientState` narrowed to what the phone distinguishes (§5.1): a reconnect
 * in progress is still "connecting" to the user, and an unknown value is offline.
 */
function mapState(state: string): HostLinkState {
  switch (state) {
    case "connected":
      return "connected";
    case "connecting":
    case "reconnecting":
      return "connecting";
    case "error":
      return "error";
    default:
      return "offline";
  }
}

/**
 * The per-request context the Host echoes back (spec §4.13). Hermes has no
 * `crypto.randomUUID`, and the value only has to be unique within one connection.
 */
function requestContext(idempotencyKey?: string): { requestId: string; idempotencyKey?: string } {
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return idempotencyKey === undefined ? { requestId } : { requestId, idempotencyKey };
}

/**
 * Builds the link. `connect` is not called here: the owner decides when to spend
 * a connection (§5.1: "进入首页或需要后台通知时才建立"), and a link that connects
 * itself would do it once per render.
 */
export function createHostLink(options: HostLinkOptions): HostLink & { connect(): Promise<void> } {
  let current: HostLinkState = "offline";
  let policy: RacpPolicy | null = null;
  let negotiated: RacpServerCapabilities | null = null;
  let roles: readonly string[] = [];
  let controls: RelayControls | null = null;
  const eventHandlers = new Set<(envelope: RacpEventEnvelope) => void>();
  const stateHandlers = new Set<(state: HostLinkState) => void>();

  function setState(state: HostLinkState) {
    current = state;
    if (state !== "connected") controls = null;
    for (const handler of [...stateHandlers]) handler(state);
    options.onChange?.(link);
  }

  const client: RacpClient = new RacpClient({
    transport: options.transport,
    relayControl: true,
    relayDecisions: true,
    relayManage: true,
    client: { name: options.client.name, version: options.client.version },
    // A subscriber is answered through `approval/respond` and `input/respond`,
    // which is what the Host offers a remote device (§5.5); the synchronous
    // server-request channel is for a renderer inside the Host process.
    onServerRequest: async (method) => {
      throw new Error(`the phone cannot answer ${method} synchronously`);
    },
    onEvent: (envelope) => {
      if (current !== "connected") return;
      for (const handler of [...eventHandlers]) {
        try {
          handler(envelope);
        } catch {
          // One broken listener must not stop the others from seeing the event.
        }
      }
    },
    onStateChange: (state) => {
      // RacpClient reconnects internally; pin every handshake before publishing it.
      if (state === "connected") {
        const result = client.initialized;
        if (!options.hostId?.trim() || result?.server?.hostId !== options.hostId) {
          void client.close();
          return;
        }
        policy = result.policy;
        negotiated = result.capabilities ?? null;
        const granted = result.principal?.roles;
        roles = Array.isArray(granted) ? [...granted] : [];
        const caps = result.capabilities;
        controls = roles.includes("controller") && caps?.relayText === true
          ? authorizedControls(caps, roles.includes("approver"))
          : null;
      } else {
        policy = null;
        negotiated = null;
        roles = [];
      }
      setState(mapState(state));
    },
    ...(options.log === undefined ? {} : { log: options.log }),
    reconnect: { enabled: true },
  });

  function authorizedControls(caps: RacpServerCapabilities, approver: boolean): RelayControls {
    const turnQueue = caps.turnQueue === true;
    function assertCurrent(sessionId: string) {
      if (current !== "connected" || controls !== grant || !sessionId.trim()) {
        throw new Error("Relay control unavailable");
      }
    }
    const grant: RelayControls = {
      turnQueue,
      relayModels: caps.relayModels === true,
      relayPermissionMode: caps.relayPermissionMode === true,
      relayTeam: caps.relayTeam === true && caps.relayManage === true,
      async startTurn({ sessionId, admission, text, messageId, idempotencyKey }) {
        assertCurrent(sessionId);
        if (!text.trim() || !messageId.trim() || !idempotencyKey.trim() ||
            (admission !== "reject_if_busy" && !(admission === "queue" && turnQueue))) {
          throw new Error("Invalid text admission");
        }
        const result = await client.request<{ accepted: boolean; turn: RacpTurn }>("turn/start", {
          sessionId, admission, idempotencyKey, input: { text, messageId }, context: requestContext(idempotencyKey),
        });
        if (result?.accepted !== true || result.turn?.sessionId !== sessionId || !result.turn.id?.trim()) {
          throw new Error("Invalid turn admission");
        }
        return result.turn;
      },
    };
    if (caps.relayStop === true) grant.stopTurn = async (sessionId, turnId) => {
      assertCurrent(sessionId);
      if (!turnId.trim()) throw new Error("Missing active turn");
      await client.request("turn/stop", { sessionId, turnId });
    };
    if (caps.turnQueue === true) grant.prioritizeTurn = async (sessionId, turnId) => {
      assertCurrent(sessionId);
      if (!turnId.trim()) throw new Error("Missing queued turn");
      const result = await client.request<{ turn: RacpTurn }>("turn/prioritize", { sessionId, turnId });
      if (result?.turn?.id !== turnId || result.turn.sessionId !== sessionId) throw new Error("Invalid prioritized turn");
      return result.turn;
    };
    if (caps.queueResume === true) grant.resumeQueue = async (sessionId) => {
      assertCurrent(sessionId);
      await client.resumeQueue(sessionId);
    };
    if (caps.relayModels === true) {
      grant.listModels = async () => {
        assertCurrent("models");
        const result = await client.request<{ providers?: unknown }>("model/list", {});
        if (!result || !Array.isArray(result.providers)) throw new Error("Invalid model catalog");
        return { providers: result.providers as RacpModelListResult["providers"] };
      };
      grant.configureModel = async (sessionId, input) => {
        assertCurrent(sessionId);
        const providerId = input.providerId.trim();
        const modelId = input.modelId.trim();
        const thinkingLevel = input.thinkingLevel?.trim();
        if (!providerId || !modelId || (input.thinkingLevel !== undefined && !thinkingLevel)) {
          throw new Error("Invalid model selection");
        }
        const result = await client.request<{ session?: RacpSession }>("session/configureModel", {
          sessionId,
          providerId,
          modelId,
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        });
        if (result?.session?.id !== sessionId || typeof result.session.title !== "string") {
          throw new Error("Invalid model selection");
        }
        return result.session;
      };
    }
    if (caps.relayPermissionMode === true) {
      grant.configurePermission = async (sessionId, permissionMode) => {
        assertCurrent(sessionId);
        if (permissionMode !== "ask" && permissionMode !== "accept-edits" && permissionMode !== "auto") {
          throw new Error("Invalid permission selection");
        }
        const result = await client.request<{ session?: RacpSession }>("session/configurePermission", {
          sessionId,
          permissionMode,
        });
        if (result?.session?.id !== sessionId || typeof result.session.title !== "string") {
          throw new Error("Invalid permission selection");
        }
        return result.session;
      };
    }
    if (grant.relayTeam) {
      grant.getTeam = async (sessionId) => {
        assertCurrent(sessionId);
        const result = await client.request<{ team?: unknown }>("session/team", { sessionId });
        const team = parseSessionTeam(result?.team);
        if (team.sessionId !== sessionId) throw new Error("Invalid team configuration");
        return team;
      };
      grant.configureTeam = async (sessionId, input) => {
        assertCurrent(sessionId);
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
          throw new Error("Invalid team configuration");
        }
        const result = await client.request<{ team?: unknown }>("session/configureTeam", {
          sessionId,
          expectedRevision: input.expectedRevision,
          enabled: input.enabled,
        });
        const team = parseSessionTeam(result?.team);
        if (team.sessionId !== sessionId) throw new Error("Invalid team configuration");
        return team;
      };
    }
    function check(request: RacpApprovalRequest | RacpInputRequest, signal: AbortSignal) {
      assertCurrent(request.sessionId);
      if (signal.aborted || !request.id.trim() || !request.turnId.trim() || !(Date.parse(request.expiresAt) > Date.now())) {
        throw new Error("Decision unavailable");
      }
    }

    // Never offer an unverified send, even to another consumer of the link.
    async function confirm(request: RacpApprovalRequest | RacpInputRequest, signal: AbortSignal) {
      check(request, signal);
      const { verifyDecision } = await import("../../platform/decision-auth-native");
      check(request, signal);
      if (!await verifyDecision(signal)) throw new Error("Device verification failed");
    }

    if (approver && caps.relayApprovals === true) grant.respondApproval = async (request, decision, signal) => {
      if (!phoneDecisions(request).includes(decision)) throw new Error("Decision not offered");
      await confirm(request, signal);
      check(request, signal);
      if (!phoneDecisions(request).includes(decision)) throw new Error("Decision withdrawn");
      const permissionMode = decision === "approve" ? approvalPermissionMode(request) : null;
      if (decision === "approve" && permissionMode === null) throw new Error("Approval mode unavailable");
      const { id: approvalId, sessionId, turnId } = request;
      const result = await client.request<{ approvalId: string; status: string; alreadyResolved: boolean }>("approval/respond", {
        sessionId, turnId, approvalId, decision,
        ...(permissionMode === null ? {} : { permissionMode }),
        context: requestContext(),
      });
      if (result?.approvalId !== approvalId || !["resolved", "expired", "canceled"].includes(result.status)) {
        throw new Error("Invalid approval response");
      }
      return result.alreadyResolved === true || result.status !== "resolved";
    };
    if (approver && caps.relayInputs === true) grant.respondInput = async (request, answers, signal) => {
      if (answers.length !== request.questions.length) throw new Error("Incomplete response");
      await confirm(request, signal);
      check(request, signal);
      const { id: inputId, sessionId, turnId } = request;
      const result = await client.request<{ inputId: string; status: string }>("input/respond", {
        sessionId, turnId, inputId, answers, context: requestContext(),
      });
      if (result?.inputId !== inputId || result.status !== "resolved") throw new Error("Invalid input response");
      return false;
    };
    return Object.freeze(grant);
  }

  function manageRequest<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (current !== "connected" || negotiated?.relayManage !== true || !roles.includes("controller")) {
      return Promise.reject(new Error("Relay management unavailable"));
    }
    return client.request<T>(method, params);
  }

  const managementApi: HostManagement = {
    async listProjects() {
      const result = await manageRequest<{ projects?: unknown }>("project/list", {});
      return parseProjects(result?.projects);
    },
    async createSession(input) {
      const projectId = input.projectId.trim();
      const workspaceId = input.workspaceId?.trim();
      if (!projectId || (input.mode !== "agent" && input.mode !== "plan" && input.mode !== "goal") ||
          (input.permissionMode !== "ask" && input.permissionMode !== "accept-edits" && input.permissionMode !== "auto")) {
        throw new Error("Invalid session request");
      }
      const result = await manageRequest<{ session?: unknown }>("session/create", {
        projectId,
        mode: input.mode,
        permissionMode: input.permissionMode,
        ...(workspaceId ? { workspaceId } : {}),
      });
      return parseSession(result?.session);
    },
    async archiveSession(sessionId) {
      if (!sessionId.trim()) throw new Error("Invalid session request");
      const result = await manageRequest<{ session?: unknown }>("session/archive", { sessionId });
      const session = parseSession(result?.session);
      if (session.id !== sessionId) throw new Error("Invalid session response");
      return session;
    },
    async listProjectWorkspaces(projectId) {
      const result = await manageRequest<{ workspaces?: unknown }>("projectWorkspace/list", { projectId });
      return parseWorkspaceList(result?.workspaces);
    },
    async probeProjectWorkspace(projectId) {
      return parseProbe(await manageRequest<unknown>("projectWorkspace/probe", { projectId }));
    },
    async listProjectWorkspaceBranches(projectId, options = {}) {
      return parseBranches(await manageRequest<unknown>("projectWorkspace/branches", {
        projectId,
        ...(options.remote === undefined ? {} : { remote: options.remote }),
        ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
      }));
    },
    async createProjectWorkspace(input) {
      const name = input.name.trim();
      const sourceBranch = input.sourceBranch.trim();
      const newBranch = input.newBranch?.trim();
      if (!input.projectId.trim() || !name || !sourceBranch ||
          (input.createBranch === true && !newBranch)) {
        throw new Error("Invalid workspace request");
      }
      const result = await manageRequest<{ workspace?: unknown }>("projectWorkspace/create", {
        projectId: input.projectId,
        name,
        sourceBranch,
        ...(input.remote?.trim() ? { remote: input.remote.trim() } : {}),
        ...(input.createBranch === undefined ? {} : { createBranch: input.createBranch }),
        ...(newBranch ? { newBranch } : {}),
      });
      return parseWorkspace(result?.workspace);
    },
  };

  const link: HostLink & { connect(): Promise<void> } = {
    deviceId: options.deviceId,
    hostId: options.hostId,
    get state() {
      return current;
    },
    get policy() {
      return policy;
    },
    get capabilities() {
      return negotiated;
    },
    get roles() {
      return roles;
    },

    async connect() {
      await client.connect();
      if (current !== "connected") throw new Error("Host identity not verified");
    },

    async listSessions() {
      const response = await client.request<{ sessions: RacpSession[] }>("session/list");
      return response.sessions;
    },

    async listProjects() {
      const response = await client.request<{ projects: RacpProjectSummary[] }>("project/list");
      return response.projects;
    },

    async createSession(input) {
      const response = await client.request<{ session: RacpSession }>("session/create", {
        projectId: input.projectId,
        mode: input.mode,
        permissionMode: input.permissionMode,
        ...(input.title === undefined || input.title.length === 0 ? {} : { title: input.title }),
      });
      return response.session;
    },

    async attach(sessionId) {
      const response = await client.request<{ snapshot?: RacpSessionSnapshot }>("session/attach", {
        sessionId,
        includeSnapshot: true,
      });
      if (response.snapshot === undefined) throw new Error("the Host returned no session snapshot");
      return response.snapshot;
    },

    async subscribe(sessionId, after) {
      const handshake = client.initialized;
      const { subscriptionId, replayComplete } = await client.request<{ subscriptionId: string; replayComplete: boolean }>(
        "events/subscribe",
        { scope: "session", sessionId, ...(after === undefined ? {} : { after }) },
      );
      if (!subscriptionId) throw new Error("the Host returned no subscription id");
      const unsubscribe = async () => {
        if (current !== "connected" || client.initialized !== handshake) return;
        await client.request("events/unsubscribe", { subscriptionId });
      };
      if (replayComplete === false) {
        await unsubscribe();
        throw new Error("the Host could not replay the session");
      }
      return {
        subscriptionId,
        unsubscribe,
        ack: async (sequence) => {
          if (current !== "connected" || client.initialized !== handshake) return;
          await client.request("events/ack", { subscriptionId, sequence });
        },
      };
    },

    async subscribeHost(kinds) {
      const handshake = client.initialized;
      if (handshake?.capabilities?.eventKindFilter !== true) {
        throw new Error("the Host does not filter event kinds");
      }
      if (kinds.length === 0) throw new Error("a host subscription needs at least one kind");
      const { subscriptionId } = await client.request<{ subscriptionId: string }>("events/subscribe", {
        scope: "host",
        kinds: [...kinds],
      });
      if (!subscriptionId) throw new Error("the Host returned no subscription id");
      return {
        subscriptionId,
        unsubscribe: async () => {
          if (current !== "connected" || client.initialized !== handshake) return;
          await client.request("events/unsubscribe", { subscriptionId });
        },
        ack: async (sequence) => {
          if (current !== "connected" || client.initialized !== handshake) return;
          await client.request("events/ack", { subscriptionId, sequence });
        },
      };
    },

    onStateChange(handler) {
      stateHandlers.add(handler);
      return () => {
        stateHandlers.delete(handler);
      };
    },

    get management() {
      return current === "connected" && negotiated?.relayManage === true && roles.includes("controller")
        ? managementApi
        : null;
    },

    get controls() {
      return controls;
    },

    onEvent(handler) {
      eventHandlers.add(handler);
      return () => {
        eventHandlers.delete(handler);
      };
    },

    async close() {
      eventHandlers.clear();
      setState("offline");
      stateHandlers.clear();
      await client.close();
      current = "offline";
    },
  };

  return link;
}
