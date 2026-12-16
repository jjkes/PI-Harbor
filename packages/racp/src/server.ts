import { randomUUID } from "node:crypto";

import { AgentHost, RacpError, type Principal } from "@pi-harbor/agent-host";
import {
  RACP_DEFAULT_LIMITS,
  RACP_EVENT_NOTIFICATION,
  RACP_INITIALIZED_NOTIFICATION,
  RACP_OPERATIONS,
  RACP_PROTOCOL_VERSION,
  RACP_SUBSCRIPTION_CLOSED_NOTIFICATION,
  RacpInitializeParamsSchema,
  parseAccountDeviceSubject,
  protocolVersionsCompatible,
  rolesAllowOperation,
  type RacpEventEnvelope,
  type RacpInitializeResult,
  type RacpLimits,
  type RacpOperation,
  type RacpPolicy,
  type RacpServerCapabilities,
} from "@pi-harbor/shared";
import * as Value from "typebox/value";

import type { ConnectionAuth, RacpAuthenticator } from "./auth.js";
import { ConnectionRegistry } from "./connection-registry.js";
import type { RacpHostOperations } from "./host-operations.js";
import { TerminalOwnership } from "./terminal-ownership.js";
import {
  encodeFrame,
  errorObjectFrom,
  isNotification,
  isRequest,
  isResponse,
  parseFrame,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./jsonrpc.js";
import { createOperations, type OperationContext, type OperationHandler } from "./operations.js";
import { createPolicyStore, type RacpPolicyStore } from "./policy-store.js";
import { SendPolicy } from "./send-policy.js";

/** One accepted transport connection, as the server drives it. */
export interface ServerConnectionTransport {
  send(frame: string): void;
  close(code: number, reason: string): void;
  onMessage(handler: (frame: string, byteLength: number) => void): void;
  onClose(handler: () => void): void;
  /** Bytes handed to the transport the peer has not accepted yet (§4.10).
   * Absent on direct and SSH connections, which are never measured. */
  bufferedBytes?(): number;
  /** Called once the send backlog falls below the low-water mark (§4.10). */
  onDrain?(handler: () => void): void;
}

export type RacpServerOptions = {
  agentHost: AgentHost;
  operations: RacpHostOperations;
  /** Account routes are authenticated before accept() and need no token store. */
  authenticator?: RacpAuthenticator;
  /** Local, live consent for this authenticated account-device subject. */
  authorizeRelayControl?: (subject: string) => boolean;
  /** Additional live consent for responding to pending approvals and inputs. */
  authorizeRelayDecisions?: (subject: string) => boolean;
  /** Stable Host identity (D448). */
  hostId: string;
  serverName?: string;
  serverVersion: string;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy> | RacpPolicyStore;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /** Deadline for `connection/initialize` after the socket opened (spec §12). */
  initializeTimeoutMs?: number;
};

// Viewer also grants workspace reads on direct connections. Account routes do not.
const ACCOUNT_READER_OPERATIONS = new Set<RacpOperation>([
  "connection/ping", "session/list", "session/attach", "session/findMessage", "events/subscribe", "events/ack", "events/unsubscribe",
]);

/** Operations a negotiated `relayManage` controller may call beyond text turns. */
const RELAY_MANAGE_OPERATIONS = new Set<RacpOperation>([
  "project/list", "session/create", "session/archive",
  "projectWorkspace/list", "projectWorkspace/probe", "projectWorkspace/branches", "projectWorkspace/create",
]);

/** Team-mode operations only for a controller that negotiated `relayTeam` (a `relayManage` subset). */
const RELAY_TEAM_OPERATIONS = new Set<RacpOperation>([
  "session/team", "session/configureTeam",
]);

type Subscription = { id: string; sessionId?: string };

type ServerRequestWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: RacpError) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Per-connection state; the server keeps one per accepted socket. */
export class RacpConnection {
  readonly id = `conn_${randomUUID()}`;
  principal: Principal;
  initialized = false;
  accountCapabilities?: RacpServerCapabilities;
  readonly subscriptions = new Map<string, Subscription>();
  readonly terminals = new Set<string>();
  /** Backlog gate applied to every frame this connection sends (§4.10). */
  readonly sendPolicy: SendPolicy;
  private readonly pendingServerRequests = new Map<string, ServerRequestWaiter>();
  private readonly afterResponse: Array<() => void> = [];
  private serverRequestCounter = 0;
  private closed = false;

  constructor(
    readonly auth: ConnectionAuth,
    readonly transport: ServerConnectionTransport,
    private readonly server: RacpServer,
  ) {
    this.sendPolicy = new SendPolicy(transport);
    if (auth.kind === "account-device") {
      this.principal = { kind: "account-device", subject: auth.principal.subject, roles: ["viewer"], pairedDevice: false, connectionId: this.id };
      this.auth = { ...auth, principal: this.principal };
    } else {
      this.principal = { ...auth.principal, connectionId: this.id };
    }
  }

  send(message: JsonRpcMessage): void {
    if (this.closed) return;
    let frame: string;
    try {
      frame = encodeFrame(message);
    } catch (error) {
      this.server.log("warn", "racp send failed", { connectionId: this.id, error: String(error) });
      return;
    }
    // Every server→client frame passes the backlog gate before the transport (§4.10).
    const decision = this.sendPolicy.review(message, frame);
    if (decision.action === "drop") return;
    if (decision.action === "close") {
      const { close } = decision;
      this.server.log("warn", "racp connection closed: client too slow", {
        connectionId: this.id,
        errorCode: close.error.code,
        droppedEphemeralEvents: close.droppedEphemeralEvents,
        ...(close.lastSafeCursor ? { lastSafeCursor: close.lastSafeCursor } : {}),
      });
      this.close(close.code, close.reason);
      return;
    }
    try {
      this.transport.send(frame);
    } catch (error) {
      this.server.log("warn", "racp send failed", { connectionId: this.id, error: String(error) });
    }
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** A server-initiated request (spec §4.3); resolves with the client's result. */
  request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.auth.kind === "account-device") {
      return Promise.reject(new RacpError("FORBIDDEN", "account devices cannot handle server requests"));
    }
    this.serverRequestCounter += 1;
    const id = `srv_${this.serverRequestCounter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingServerRequests.delete(id);
        reject(new RacpError("TOOL_FAILED", `client did not answer ${method} in time`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingServerRequests.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  handleResponse(id: JsonRpcId, result: unknown, error: JsonRpcErrorObject | undefined): void {
    const waiter = this.pendingServerRequests.get(String(id));
    if (!waiter) return;
    this.pendingServerRequests.delete(String(id));
    clearTimeout(waiter.timer);
    if (error) waiter.reject(new RacpError(error.data?.code ?? "TOOL_FAILED", error.message));
    else waiter.resolve(result);
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.afterResponse.length = 0;
    for (const waiter of this.pendingServerRequests.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new RacpError("AGENT_UNAVAILABLE", "connection closed"));
    }
    this.pendingServerRequests.clear();
    try {
      this.transport.close(code, reason);
    } catch {
      // Already gone.
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Run `callback` once the response to the current request has been written. */
  onAfterResponse(callback: () => void): void {
    if (this.closed) return;
    this.afterResponse.push(callback);
  }

  runAfterResponse(): void {
    for (const callback of this.afterResponse.splice(0)) {
      try {
        callback();
      } catch (error) {
        this.server.log("warn", "racp after-response callback failed", { connectionId: this.id, error: String(error) });
      }
    }
  }
}

/**
 * The `RACP-WS` server core: connection admission, initialization, request
 * dispatch with role checks from the operation catalog, event fan-out from
 * the Agent Host hub, and connection teardown that releases every
 * subscription and terminal the connection held. Transport framing is
 * injected so the same core runs over `ws` in `pi-host` and over an
 * in-memory pair in tests.
 */
export class RacpServer {
  readonly limits: RacpLimits;
  private readonly policyStore?: RacpPolicyStore;
  readonly capabilities: RacpServerCapabilities;
  private readonly connections = new Map<string, RacpConnection>();
  private readonly connectionRegistry = new ConnectionRegistry();
  private readonly terminalOwnership = new TerminalOwnership();
  private readonly handlers: Map<RacpOperation, OperationHandler>;
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: RacpServerOptions) {
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    if (options.policy) {
      this.policyStore = "get" in options.policy ? options.policy : createPolicyStore(options.policy);
    }
    this.now = options.now ?? (() => Date.now());
    this.capabilities = {
      eventReplay: true,
      eventKindFilter: true,
      snapshot: true,
      approvals: true,
      inputRequests: true,
      attachments: false,
      serverRequests: true,
      turnQueue: true,
      queueResume: true,
      hostEvents: true,
      history: true,
      remoteHostProfile: true,
      toolRelay: false,
      terminal: Boolean(options.operations.terminal),
      relayModels: Boolean(options.operations.models && options.operations.sessions.configureModel),
      relayPermissionMode: Boolean(options.operations.sessions.configurePermission),
      relayManage: Boolean(options.operations.sessions.archive && options.operations.projectWorkspaces),
      relayTeam: Boolean(options.operations.sessionTeam),
      workspaceTools: Boolean(options.operations.workspaceTools),
      workspaceFiles: Boolean(options.operations.workspaceFiles),
      workspacePluginFiles: Boolean(options.operations.workspacePluginFiles),
      notifications: false,
      bindings: ["RACP-WS"],
    };
    this.handlers = createOperations();
  }

  get policy(): Readonly<RacpPolicy> {
    return this.policyStore?.get() ?? this.options.agentHost.policy;
  }

  get log(): RacpServerOptions["log"] {
    return this.options.log;
  }

  connectionCount(): number {
    return this.connections.size;
  }
  getConnection(connectionId: string): RacpConnection | undefined {
    return this.connections.get(connectionId);
  }

  /**
   * Admit one authenticated transport. Returns the connection, or `null`
   * when the Host is at its client limit (the transport is closed with
   * `RATE_LIMITED`).
   */
  accept(auth: ConnectionAuth, transport: ServerConnectionTransport): RacpConnection | null {
    if (this.closed) {
      transport.close(1001, "server closing");
      return null;
    }
    if (this.connections.size >= this.limits.maxConnectedClients) {
      this.options.log("warn", "racp connection refused: client limit", { limit: this.limits.maxConnectedClients });
      transport.close(1013, "RATE_LIMITED");
      return null;
    }
    const connection = new RacpConnection(auth, transport, this);
    this.connections.set(connection.id, connection);
    this.connectionRegistry.add(auth.principal.subject, connection.id);
    const initializeTimer = setTimeout(() => {
      if (!connection.initialized) {
        this.options.log("warn", "racp connection closed: initialize deadline", { connectionId: connection.id });
        connection.close(1002, "PROTOCOL_MISMATCH");
      }
    }, this.options.initializeTimeoutMs ?? 10_000);
    initializeTimer.unref?.();
    transport.onMessage((frame, byteLength) => {
      if (byteLength > this.limits.maxFrameBytes) {
        connection.send({
          jsonrpc: "2.0",
          id: 0,
          error: errorObjectFrom(new RacpError("PAYLOAD_TOO_LARGE", "frame exceeds maxFrameBytes"), this.traceId()),
        });
        return;
      }
      void this.handleFrame(connection, frame);
    });
    transport.onClose(() => {
      clearTimeout(initializeTimer);
      this.release(connection);
    });
    this.options.log("info", "racp connection accepted", {
      connectionId: connection.id,
      subject: auth.principal.subject,
      kind: auth.kind,
    });
    return connection;
  }

  /** Stop accepting and close every connection; running turns are untouched. */
  close(): void {
    this.closed = true;
    for (const connection of [...this.connections.values()]) {
      this.release(connection, 1001, "server closing");
    }
  }

  /**
   * Close every connection authenticated as `subject` (spec §4.6). Subscriptions,
   * server requests and terminal/workspace ownership are released before the
   * transport closes, so nothing keeps fanning out to a dead socket. Returns how
   * many connections this call closed; a connection that already vanished from
   * the map only leaves the index.
   */
  closeConnectionsFor(subject: string, code: number, reason: string): number {
    let closed = 0;
    for (const connectionId of this.connectionRegistry.idsFor(subject)) {
      const connection = this.connections.get(connectionId);
      if (!connection) {
        this.connectionRegistry.remove(subject, connectionId);
        continue;
      }
      this.release(connection, code, reason);
      closed += 1;
    }
    return closed;
  }

  /** Number of connections currently indexed for `subject`; diagnostics and tests. */
  connectionCountFor(subject: string): number {
    return this.connectionRegistry.idsFor(subject).length;
  }

  private traceId(): string {
    return `trace_${randomUUID()}`;
  }

  private release(connection: RacpConnection, code = 1000, reason = "closed"): void {
    if (!this.connections.delete(connection.id)) return;
    this.connectionRegistry.remove(connection.principal.subject, connection.id);
    for (const subscription of connection.subscriptions.values()) {
      this.options.agentHost.unsubscribe(subscription.id, subscription.sessionId);
    }
    connection.subscriptions.clear();
    this.terminalOwnership.detachByConnection(connection.id);
    for (const terminalId of connection.terminals) {
      this.options.operations.terminal?.detach(terminalId);
    }
    connection.terminals.clear();
    void this.options.operations.workspaceTools?.disconnect(connection.id).catch(() => {
      this.options.log("warn", "workspace tool disconnect cleanup failed", { connectionId: connection.id });
    });
    connection.close(code, reason);
    this.options.log("info", "racp connection released", { connectionId: connection.id });
  }

  private async handleFrame(connection: RacpConnection, frame: string): Promise<void> {
    const message = parseFrame(frame);
    if (!message) {
      connection.send({
        jsonrpc: "2.0",
        id: 0,
        error: errorObjectFrom(new RacpError("INVALID_ARGUMENT", "frame is not a JSON-RPC 2.0 message"), this.traceId()),
      });
      return;
    }
    if (isResponse(message)) {
      connection.handleResponse(message.id, message.result, message.error);
      return;
    }
    if (!isRequest(message)) {
      if (connection.auth.kind !== "account-device" && isNotification(message) && message.method === RACP_INITIALIZED_NOTIFICATION) {
        connection.initialized = true;
      }
      return;
    }
    const traceId = this.traceId();
    try {
      const result = await this.dispatch(connection, message.method, message.params, traceId);
      connection.send({ jsonrpc: "2.0", id: message.id, result });
      connection.runAfterResponse();
    } catch (error) {
      if (!(error instanceof RacpError)) {
        this.options.log("error", "racp operation failed", { method: message.method, traceId, error: String(error) });
      }
      connection.send({ jsonrpc: "2.0", id: message.id, error: errorObjectFrom(error, traceId) });
    }
  }

  private async dispatch(connection: RacpConnection, method: string, params: unknown, traceId: string): Promise<unknown> {
    if (method === "connection/initialize") {
      if (connection.initialized) throw new RacpError("CONFLICT", "the connection is already initialized");
      return this.initialize(connection, params);
    }
    if (!connection.initialized) {
      throw new RacpError("PROTOCOL_MISMATCH", "connection/initialize must complete first");
    }
    if (!(method in RACP_OPERATIONS)) throw new RacpError("METHOD_NOT_FOUND", `unknown operation ${method}`);
    const operation = method as RacpOperation;
    const isRelayDecisionAuthorized = () => {
      const caps = connection.accountCapabilities;
      const negotiated = (operation === "approval/respond" && caps?.relayApprovals === true)
        || (operation === "input/respond" && caps?.relayInputs === true);
      return negotiated && this.relayAuthorized(connection) && this.hasDecisionConsent(connection);
    };
    if (connection.auth.kind === "account-device" && !ACCOUNT_READER_OPERATIONS.has(operation)) {
      const caps = connection.accountCapabilities;
      const offered = (operation === "turn/start" && caps?.relayText) || (operation === "turn/stop" && caps?.relayStop)
        || (operation === "turn/prioritize" && caps?.turnQueue) || (operation === "queue/resume" && caps?.queueResume)
        || ((operation === "model/list" || operation === "session/configureModel") && caps?.relayModels === true)
        || (operation === "session/configurePermission" && caps?.relayPermissionMode === true)
        || (caps?.relayTeam === true && RELAY_TEAM_OPERATIONS.has(operation))
        || (caps?.relayManage === true && RELAY_MANAGE_OPERATIONS.has(operation));
      if (!(offered ? this.relayAuthorized(connection) : isRelayDecisionAuthorized())) {
        throw new RacpError("FORBIDDEN", "account operation not authorized");
      }
    }
    const handler = this.handlers.get(operation);
    if (!handler) throw new RacpError("METHOD_NOT_FOUND", `unknown operation ${method}`);
    if (!rolesAllowOperation(connection.principal.roles, operation)) {
      throw new RacpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
    const context: OperationContext = {
      connection,
      principal: connection.principal,
      agentHost: this.options.agentHost,
      operations: this.options.operations,
      authenticator: this.options.authenticator,
      limits: this.limits,
      capabilities: connection.accountCapabilities ?? this.capabilities,
      isRelayDecisionAuthorized,
      requireRelayControl: () => {
        if (!this.relayAuthorized(connection)) throw new RacpError("FORBIDDEN", "relay control no longer authorized");
      },
      policy: this.policy,
      traceId,
      now: this.now,
      deliverEvent: (envelope) => this.deliverEvent(connection, envelope),
      closeSubscription: (subscriptionId, error, lastSafeCursor) => {
        connection.subscriptions.delete(subscriptionId);
        connection.notify(RACP_SUBSCRIPTION_CLOSED_NOTIFICATION, {
          subscriptionId,
          error: error.toRemoteError(this.traceId()),
          lastSafeCursor,
        });
      },
      log: this.options.log,
      terminalOwnership: this.terminalOwnership,
      getConnection: (connectionId) => this.getConnection(connectionId),
      closeConnectionsFor: (subject, code, reason) => {
        connection.onAfterResponse(() => {
          this.closeConnectionsFor(subject, code, reason);
        });
      },
    };
    return handler(context, (params ?? {}) as Record<string, unknown>);
  }

  private deliverEvent(connection: RacpConnection, envelope: RacpEventEnvelope): void {
    connection.notify(RACP_EVENT_NOTIFICATION, envelope);
  }

  private relayAuthorized(connection: RacpConnection): boolean {
    const { auth, principal } = connection;
    if (auth.kind !== "account-device" || connection.isClosed) return false;
    const peer = parseAccountDeviceSubject(principal.subject);
    if (!peer || peer.accountId !== auth.accountId || peer.deviceId !== auth.deviceId) return false;
    try {
      return this.options.authorizeRelayControl?.(principal.subject) === true && !connection.isClosed;
    } catch {
      this.options.log("warn", "relay authorization failed", { connectionId: connection.id });
      return false;
    }
  }

  private hasDecisionConsent(connection: RacpConnection): boolean {
    try {
      return this.options.authorizeRelayDecisions?.(connection.principal.subject) === true
        && !connection.isClosed && this.connections.get(connection.id) === connection;
    } catch {
      this.options.log("warn", "relay decision authorization failed", { connectionId: connection.id });
      return false;
    }
  }

  private initialize(connection: RacpConnection, params: unknown): RacpInitializeResult {
    if (!Value.Check(RacpInitializeParamsSchema, params)) {
      throw new RacpError("INVALID_ARGUMENT", "invalid connection/initialize params");
    }
    if (!protocolVersionsCompatible(RACP_PROTOCOL_VERSION, params.protocolVersion)) {
      throw new RacpError("PROTOCOL_MISMATCH", `protocol ${params.protocolVersion} is not compatible with ${RACP_PROTOCOL_VERSION}`);
    }
    if (!params.bindings.includes("RACP-WS")) {
      throw new RacpError("PROTOCOL_MISMATCH", "client does not offer the RACP-WS binding");
    }
    if (connection.auth.kind === "account-device") {
      const offer = params.capabilities;
      const control = (offer.relayText === true || offer.relayStop === true) && this.relayAuthorized(connection);
      const relayText = control && offer.relayText === true;
      const relayModels = control && offer.relayModels === true && this.capabilities.relayModels === true;
      const relayPermissionMode = control && offer.relayPermissionMode === true && this.capabilities.relayPermissionMode === true;
      const relayManage = control && offer.relayManage === true && this.capabilities.relayManage === true;
      const relayTeam = relayManage && this.capabilities.relayTeam === true;
      const decisions = control && (offer.relayApprovals === true || offer.relayInputs === true) && this.hasDecisionConsent(connection);
      if (control) connection.principal.roles = decisions ? ["controller", "approver", "viewer"] : ["controller", "viewer"];
      connection.accountCapabilities = {
        ...this.capabilities,
        relayText, relayStop: control && offer.relayStop === true,
        relayModels,
        relayPermissionMode,
        relayManage,
        relayTeam,
        relayApprovals: decisions && offer.relayApprovals === true,
        relayInputs: decisions && offer.relayInputs === true,
        turnQueue: relayText && offer.turnQueue === true && this.capabilities.turnQueue,
        queueResume: relayText && offer.queueResume === true && this.capabilities.queueResume === true,
        approvals: false, inputRequests: false, serverRequests: false,
        hostEvents: false, history: false, remoteHostProfile: false, terminal: false,
        workspaceTools: false, workspaceFiles: false, workspacePluginFiles: false,
      };
    }
    connection.initialized = true;
    return {
      protocolVersion: RACP_PROTOCOL_VERSION,
      server: { name: this.options.serverName ?? "pi-host", version: this.options.serverVersion, hostId: this.options.hostId },
      connectionId: connection.id,
      principal: { subject: connection.principal.subject, roles: [...connection.principal.roles] },
      capabilities: connection.accountCapabilities ?? this.capabilities,
      limits: this.limits,
      policy: this.policy,
    };
  }
}
