import type { AgentHost, Principal } from "@pi-harbor/agent-host";
import { RacpError } from "@pi-harbor/shared";
import {
  isSessionThinkingLevel,
  RacpPermissionModeSchema,
  RacpSessionConfigureModelParamsSchema,
  RacpSessionConfigurePermissionParamsSchema,
  RacpSessionConfigureTeamParamsSchema,
  RacpSessionTeamParamsSchema,
  RACP_ACTIVE_TURN_STATUSES,
  RACP_CLOSE_REVOKED,
  RACP_EVENT_KINDS,
  RACP_MAX_TERMINAL_INPUT_BYTES,
  RacpEventKindSchema,
  RacpApprovalResponseSchema,
  allowedDecisionsAreCoherent,
  WorkspaceToolExecuteSchema, WorkspaceToolAbortSchema, WorkspaceFilesRequestSchema,
  WorkspacePluginFilesRequestSchema,
  RacpCursorSchema,
  RacpInputResponseSchema,
  RacpQueueResumeParamsSchema,
  RacpFindMessageParamsSchema,
  RacpRequestContextSchema,
  RacpProjectWorkspaceBranchesParamsSchema,
  RacpProjectWorkspaceCreateParamsSchema,
  RacpProjectWorkspaceProjectParamsSchema,
  TerminalOpenParamsSchema,
  TerminalInputParamsSchema,
  TerminalResizeParamsSchema,
  TerminalInterruptParamsSchema,
  TerminalCloseParamsSchema,
  type RacpCursor,
  type RacpLimits,
  type RacpOperation,
  type RacpPolicy,
  type RacpServerCapabilities,
  type RacpEventEnvelope,
  type RacpEventKind,
} from "@pi-harbor/shared";
import Type from "typebox";
import * as Value from "typebox/value";

import type { RacpAuthenticator } from "./auth.js";
import { assertModeWithinCeiling, defaultCreateMode } from "./ceiling-guard.js";
import type { RacpHostOperations } from "./host-operations.js";
import type { RacpConnection } from "./server.js";
import { TerminalOwnership } from "./terminal-ownership.js";

export type OperationContext = {
  connection: RacpConnection;
  principal: Principal;
  agentHost: AgentHost;
  operations: RacpHostOperations;
  authenticator?: RacpAuthenticator;
  limits: RacpLimits;
  capabilities: RacpServerCapabilities;
  requireRelayControl: () => void;
  isRelayDecisionAuthorized: () => boolean;
  policy: Readonly<RacpPolicy>;
  traceId: string;
  now: () => number;
  deliverEvent: (envelope: RacpEventEnvelope) => void;
  closeSubscription: (subscriptionId: string, error: RacpError, lastSafeCursor: RacpCursor) => void;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  terminalOwnership: TerminalOwnership;
  getConnection: (connectionId: string) => RacpConnection | undefined;
  /** Close connections of `subject` after the response to the current request is written. */
  closeConnectionsFor: (subject: string, code: number, reason: string) => void;
};

export type OperationHandler = (context: OperationContext, params: Record<string, unknown>) => Promise<unknown>;


/**
 * The notification kinds an account device may request on a host-scope
 * subscription (android app design §6.3): approvals, inputs, turn boundaries
 * and session state changes, never the bulk item or delta kinds.
 */
export const ACCOUNT_HOST_EVENT_KINDS = [
  "approval.requested",
  "approval.resolved",
  "input.requested",
  "input.resolved",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
  "turn.canceled",
  "session.changed",
] as const satisfies readonly RacpEventKind[];

const ACCOUNT_HOST_EVENT_KIND_SET: ReadonlySet<string> = new Set(ACCOUNT_HOST_EVENT_KINDS);
const SessionIdParams = Type.Object({ sessionId: Type.String({ minLength: 1 }) });
const TurnIdParams = Type.Object({ turnId: Type.String({ minLength: 1 }) });
const AttachParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  role: Type.Optional(Type.Union([Type.Literal("viewer"), Type.Literal("controller"), Type.Literal("approver"), Type.Literal("owner")])),
  after: Type.Optional(RacpCursorSchema),
  includeSnapshot: Type.Optional(Type.Boolean()),
});
const SubscribeParams = Type.Object({
  scope: Type.Union([Type.Literal("session"), Type.Literal("host")]),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  after: Type.Optional(RacpCursorSchema),
  kinds: Type.Optional(Type.Array(RacpEventKindSchema, { minItems: 1, maxItems: RACP_EVENT_KINDS.length, uniqueItems: true })),
});
const TurnStartParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  admission: Type.Optional(Type.Union([Type.Literal("reject_if_busy"), Type.Literal("queue")])),
  input: Type.Object({
    text: Type.String(),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    sessionMessageId: Type.Optional(Type.String()),
    /** Client-chosen id for the durable user row (D288). */
    messageId: Type.Optional(Type.String()),
  }),
  context: RacpRequestContextSchema,
});
const RelayTurnStartParams = Type.Object({
  sessionId: TurnStartParams.properties.sessionId,
  idempotencyKey: TurnStartParams.properties.idempotencyKey,
  admission: TurnStartParams.properties.admission,
  input: Type.Object({
    text: Type.String({ pattern: "\\S" }),
    messageId: Type.Optional(Type.String({ pattern: "\\S" })),
  }, { additionalProperties: false }),
  context: Type.Object(RacpRequestContextSchema.properties, { additionalProperties: false }),
}, { additionalProperties: false });
const decisionId = Type.String({ pattern: "\\S" });
const relayTarget = {
  sessionId: decisionId,
  turnId: decisionId,
  context: Type.Object({ requestId: decisionId }, { additionalProperties: false }),
};
const RelayApprovalParams = Type.Object({
  ...relayTarget,
  approvalId: decisionId,
  decision: Type.Union([Type.Literal("allow-once"), Type.Literal("allow-session"), Type.Literal("deny"), Type.Literal("approve"), Type.Literal("reject")]),
  permissionMode: Type.Optional(RacpPermissionModeSchema),
}, { additionalProperties: false });
const RelayInputParams = Type.Object({
  ...relayTarget,
  inputId: decisionId,
  answers: RacpInputResponseSchema.properties.answers,
}, { additionalProperties: false });
const RelayTurnStopParams = Type.Object({
  ...SessionIdParams.properties, ...TurnIdParams.properties,
}, { additionalProperties: false });
const HistoryParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  beforeItemId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
});
const SessionCreateParams = Type.Object({
  title: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.String()),
  mode: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("plan"), Type.Literal("goal")])),
  providerId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  permissionMode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")])),
});
/** Relay management may only create a plain session inside a Host project/workspace. */
const RelaySessionCreateParams = Type.Object({
  projectId: Type.String({ minLength: 1 }),
  workspaceId: Type.Optional(Type.String({ minLength: 1 })),
  mode: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("plan"), Type.Literal("goal")])),
  permissionMode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")])),
}, { additionalProperties: false });
const SessionConfigureParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  mode: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("plan"), Type.Literal("goal")])),
  providerId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  permissionMode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")])),
});
const WorkspacePathParams = Type.Object({ sessionId: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()) });
const TerminalOpenParams = TerminalOpenParamsSchema;
const TerminalInputParams = TerminalInputParamsSchema;
const TerminalResizeParams = TerminalResizeParamsSchema;
const TerminalInterruptParams = TerminalInterruptParamsSchema;
const TerminalCloseParams = TerminalCloseParamsSchema;
const PairParams = Type.Object({ deviceLabel: Type.Optional(Type.String()) });

function check<T extends Type.TSchema>(schema: T, params: unknown): Type.Static<T> {
  if (!Value.Check(schema, params)) {
    const first = Value.Errors(schema, params)[Symbol.iterator]().next().value as { path?: string; message?: string } | undefined;
    throw new RacpError("INVALID_ARGUMENT", `invalid params${first?.path ? ` at ${first.path}` : ""}: ${first?.message ?? "schema mismatch"}`);
  }
  return params;
}

function isLocalSession(id: string): boolean {
  return !id.startsWith("native-pi:") && !id.startsWith("remote:");
}

// A session can still exist in Agent Host after it leaves the shared catalog.
async function requireVisibleAccountSession(context: OperationContext, sessionId: string) {
  const session = isLocalSession(sessionId)
    && (await context.operations.sessions.list()).find(({ id, archived }) => id === sessionId && archived !== true);
  if (!session) throw new RacpError("FORBIDDEN", "session unavailable to account devices");
  return session;
}

/** Account management operations require the explicitly negotiated capability and live consent. */
function requireRelayManage(context: OperationContext) {
  if (context.connection.auth.kind !== "account-device") return;
  if (context.capabilities.relayManage !== true) {
    throw new RacpError("FORBIDDEN", "relay management was not negotiated");
  }
  context.requireRelayControl();
}

function requireSessionTeam(context: OperationContext) {
  const team = context.operations.sessionTeam;
  if (!team || context.capabilities.relayTeam !== true) {
    throw new RacpError("CAPABILITY_UNAVAILABLE", "team configuration is not offered by this Host");
  }
  if (context.connection.auth.kind === "account-device") {
    requireRelayManage(context);
    if (context.capabilities.relayTeam !== true) {
      throw new RacpError("FORBIDDEN", "relay team configuration was not negotiated");
    }
  }
  return team;
}

function requireTerminal(context: OperationContext) {
  const terminal = context.operations.terminal;
  if (!terminal || !context.capabilities.terminal) {
    throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer terminals");
  }
  return terminal;
}
function makeTerminalSink(
  context: OperationContext,
  sessionId: string,
  terminalId: string,
): { output: (data: string) => void; exit: (code: number | null) => void } {
  return {
    output: (data) => context.deliverEvent(terminalEvent(context, sessionId, "terminal.output", { terminalId, data })),
    exit: (code) => {
      context.terminalOwnership.release(terminalId);
      context.connection.terminals.delete(terminalId);
      context.deliverEvent(terminalEvent(context, sessionId, "terminal.changed", { terminalId, state: "exited", code }));
    },
  };
}

function requireTerminalOwner(context: OperationContext, terminalId: string, sessionId: string) {
  const owner = context.terminalOwnership.get(terminalId);
  if (!owner || owner.connectionId !== context.connection.id) {
    throw new RacpError("FORBIDDEN", `terminal ${terminalId} is not owned by this connection`);
  }
  if (owner.sessionId !== sessionId) {
    throw new RacpError("FORBIDDEN", `terminal ${terminalId} does not belong to session ${sessionId}`);
  }
}

function unavailable(capability: string): OperationHandler {
  return async () => {
    throw new RacpError("CAPABILITY_UNAVAILABLE", `${capability} is not offered by this Host`);
  };
}

/** The operation catalog bound to the Agent Host module and the Host operations. */
export function createOperations(): Map<RacpOperation, OperationHandler> {
  const handlers = new Map<RacpOperation, OperationHandler>();

  handlers.set("connection/initialize", async () => {
    throw new RacpError("CONFLICT", "the connection is already initialized");
  });
  handlers.set("connection/ping", async (context) => ({ ok: true, serverTime: new Date(context.now()).toISOString() }));
  handlers.set("connection/pair", async (context, params) => {
    const input = check(PairParams, params);
    if (context.connection.auth.kind !== "pairing") {
      throw new RacpError("FORBIDDEN", "connection/pair needs a pairing token on the upgrade request");
    }
    if (!context.authenticator?.pair) throw new RacpError("FORBIDDEN", "device pairing is disabled");
    const paired = await context.authenticator.pair(
      context.connection.auth.tokenHash,
      input.deviceLabel?.trim() || "desktop",
      ["owner"],
    ).catch((error: unknown) => {
      const code = (error as { errorCode?: string })?.errorCode;
      if (code === "PAIRING_FAILED" || code === "PAIRING_TOKEN_EXPIRED") {
        throw new RacpError(code, error instanceof Error ? error.message : String(error));
      }
      throw error;
    });
    context.log("info", "device paired", { deviceId: paired.deviceId, connectionId: context.connection.id });
    // The pairing connection stays unprivileged: the client reconnects with the device token.
    return { deviceId: paired.deviceId, deviceToken: paired.token, roles: ["owner"] };
  });
  handlers.set("host/list", async () => {
    throw new RacpError("METHOD_NOT_FOUND", "host/list exists only behind a Gateway");
  });

  const requireWorkspaceTools = (context: OperationContext) => {
    if (!context.operations.workspaceTools || !context.capabilities.workspaceTools) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer workspace tools");
    }
    return context.operations.workspaceTools;
  };
  const toolOwner = (context: OperationContext) => ({
    deviceId: context.principal.subject, connectionId: context.connection.id,
  });
  handlers.set("workspace/files", async (context, params) => {
    if (!context.operations.workspaceFiles || !context.capabilities.workspaceFiles) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer workspace files");
    }
    return context.operations.workspaceFiles.read(check(WorkspaceFilesRequestSchema, params));
  });
  handlers.set("workspace/pluginFiles", async (context, params) => {
    if (!context.operations.workspacePluginFiles || !context.capabilities.workspacePluginFiles) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer plugin workspace reads");
    }
    return context.operations.workspacePluginFiles.read(check(WorkspacePluginFilesRequestSchema, params));
  });
  handlers.set("workspace/toolExecute", async (context, params) =>
    requireWorkspaceTools(context).execute(check(WorkspaceToolExecuteSchema, params), toolOwner(context)));
  handlers.set("workspace/toolAbort", async (context, params) => {
    await requireWorkspaceTools(context).abort(check(WorkspaceToolAbortSchema, params), toolOwner(context));
    return { ok: true };
  });
  handlers.set("workspace/toolShell", async (context, params) => {
    check(Type.Object({}, { additionalProperties: false }), params);
    return { shell: await requireWorkspaceTools(context).shell() };
  });

  handlers.set("project/list", async (context) => {
    requireRelayManage(context);
    return { projects: await context.operations.projects.list() };
  });
  handlers.set("project/register", async (context, params) => {
    const input = check(Type.Object({ path: Type.String({ minLength: 1 }) }), params);
    const project = await context.operations.projects.register(input.path);
    return { project };
  });
  handlers.set("project/browse", async (context, params) => {
    const input = check(Type.Object({ path: Type.Optional(Type.String()) }), params);
    return context.operations.projects.browse(input.path);
  });

  handlers.set("session/list", async (context) => {
    const sessions = await context.operations.sessions.list();
    const visible = sessions.filter(({ id, archived }) =>
      archived !== true && (context.connection.auth.kind !== "account-device" || isLocalSession(id)));
    return { sessions: visible.map((summary) => context.agentHost.describeSession(summary)) };
  });
  handlers.set("session/get", async (context, params) => {
    const input = check(SessionIdParams, params);
    const summary = (await context.operations.sessions.list()).find((candidate) => candidate.id === input.sessionId);
    if (!summary) throw new RacpError("NOT_FOUND", `session ${input.sessionId} is unknown`);
    return { session: context.agentHost.describeSession(summary) };
  });
  function requireProjectWorkspaceCatalog(context: OperationContext) {
    const catalog = context.operations.projectWorkspaces;
    if (!catalog) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "project workspaces are not offered by this Host");
    }
    if (context.connection.auth.kind === "account-device") {
      requireRelayManage(context);
    }
    return catalog;
  }
  handlers.set("session/create", async (context, params) => {
    if (context.connection.auth.kind === "account-device") {
      requireRelayManage(context);
      const input = check(RelaySessionCreateParams, params);
      const { principal, policy } = context;
      const permissionMode = input.permissionMode ?? "ask";
      assertModeWithinCeiling(principal, permissionMode, policy);
      const summary = await context.operations.sessions.create({ ...input, permissionMode }, principal);
      context.agentHost.publishSessionChange("session.created", summary);
      return { session: context.agentHost.describeSession(summary) };
    }
    const input = check(SessionCreateParams, params);
    const { principal, policy } = context;
    assertModeWithinCeiling(principal, input.permissionMode, policy);
    const permissionMode = input.permissionMode ?? defaultCreateMode(principal, policy);
    const summary = await context.operations.sessions.create(permissionMode ? { ...input, permissionMode } : input, principal);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("projectWorkspace/list", async (context, params) => {
    const catalog = requireProjectWorkspaceCatalog(context);
    const { projectId } = check(RacpProjectWorkspaceProjectParamsSchema, params);
    return { workspaces: await catalog.list(projectId) };
  });
  handlers.set("projectWorkspace/probe", async (context, params) => {
    const catalog = requireProjectWorkspaceCatalog(context);
    const { projectId } = check(RacpProjectWorkspaceProjectParamsSchema, params);
    return catalog.probe(projectId);
  });
  handlers.set("projectWorkspace/branches", async (context, params) => {
    const catalog = requireProjectWorkspaceCatalog(context);
    const { projectId, remote, refresh } = check(RacpProjectWorkspaceBranchesParamsSchema, params);
    return catalog.branches(projectId, {
      ...(remote === undefined ? {} : { remote }),
      ...(refresh === undefined ? {} : { refresh }),
    });
  });
  handlers.set("projectWorkspace/create", async (context, params) => {
    const catalog = requireProjectWorkspaceCatalog(context);
    const input = check(RacpProjectWorkspaceCreateParamsSchema, params);
    if (input.createBranch === true && !input.newBranch) {
      throw new RacpError("INVALID_ARGUMENT", "newBranch is required when createBranch is set");
    }
    const workspace = await catalog.create(input.projectId, {
      name: input.name,
      sourceBranch: input.sourceBranch,
      ...(input.remote === undefined ? {} : { remote: input.remote }),
      ...(input.createBranch === undefined ? {} : { createBranch: input.createBranch }),
      ...(input.newBranch === undefined ? {} : { newBranch: input.newBranch }),
    });
    return { workspace };
  });
  handlers.set("session/attach", async (context, params) => {
    const input = check(AttachParams, params);
    if (context.connection.auth.kind === "account-device") {
      if (input.role && input.role !== "viewer") throw new RacpError("FORBIDDEN", "account attachment requires viewer");
      await requireVisibleAccountSession(context, input.sessionId);
    }
    return context.agentHost.attach(context.principal, {
      sessionId: input.sessionId,
      role: context.connection.auth.kind === "account-device" ? "viewer" : input.role,
      ...(input.after ? { after: input.after } : {}),
      ...(input.includeSnapshot !== undefined ? { includeSnapshot: input.includeSnapshot } : {}),
    });
  });
  handlers.set("session/history", async (context, params) => {
    const input = check(HistoryParams, params);
    return context.agentHost.history(context.principal, input);
  });

  handlers.set("session/findMessage", async (context, params) => {
    const input = check(RacpFindMessageParamsSchema, params);
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, input.sessionId);
    }
    return context.agentHost.findMessage(context.principal, input);
  });

  handlers.set("events/subscribe", async (context, params) => {
    const input = check(SubscribeParams, params);
    const accountReader = context.connection.auth.kind === "account-device";
    if (accountReader) {
      if (input.scope === "session") {
        if (!input.sessionId) throw new RacpError("FORBIDDEN", "account readers can only subscribe to a session");
        await requireVisibleAccountSession(context, input.sessionId);
      } else if (input.sessionId || !input.kinds || input.kinds.some((kind) => !ACCOUNT_HOST_EVENT_KIND_SET.has(kind))) {
        // §6.3: the background host subscription names the notification kinds it
        // needs; an account reader may ask for those and nothing else.
        throw new RacpError("FORBIDDEN", "account readers can only subscribe to notification kinds");
      }
      if (context.connection.isClosed) throw new RacpError("AGENT_UNAVAILABLE", "connection closed");
    }
    if (context.connection.subscriptions.size >= context.limits.maxSubscriptionsPerConnection) {
      throw new RacpError("RATE_LIMITED", "subscription limit reached for this connection", {
        details: { limit: context.limits.maxSubscriptionsPerConnection },
      });
    }
    const result = context.agentHost.subscribe(
      context.principal,
      {
        scope: input.scope,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.after ? { after: input.after } : {}),
        ...(input.kinds ? { kinds: input.kinds } : {}),
      },
      {
        deliver: (envelope) => {
          // A host-scope notification stream spans every session; never reveal
          // one an account reader cannot list (§5.1).
          if (accountReader && envelope.sessionId !== undefined && !isLocalSession(envelope.sessionId)) return;
          context.deliverEvent(envelope);
        },
        close: (error, lastSafeCursor) => context.closeSubscription(result.subscriptionId, error, lastSafeCursor),
      },
    );
    context.connection.subscriptions.set(result.subscriptionId, {
      id: result.subscriptionId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    return result;
  });
  handlers.set("events/unsubscribe", async (context, params) => {
    const input = check(Type.Object({ subscriptionId: Type.String({ minLength: 1 }) }), params);
    const subscription = context.connection.subscriptions.get(input.subscriptionId);
    if (!subscription) return { removed: false };
    context.connection.subscriptions.delete(input.subscriptionId);
    return { removed: context.agentHost.unsubscribe(subscription.id, subscription.sessionId) };
  });
  handlers.set("events/ack", async (context, params) => {
    const input = check(Type.Object({ subscriptionId: Type.String({ minLength: 1 }), sequence: Type.Integer({ minimum: 0 }) }), params);
    if (context.connection.subscriptions.has(input.subscriptionId)) {
      context.agentHost.ack(input.subscriptionId, input.sequence);
    }
    return { ok: true };
  });

  handlers.set("turn/start", async (context, params) => {
    const relay = context.connection.auth.kind === "account-device";
    const input: Type.Static<typeof TurnStartParams> = relay ? check(RelayTurnStartParams, params) : check(TurnStartParams, params);
    if (Buffer.byteLength(input.input.text, "utf8") > context.limits.maxPromptBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "prompt exceeds maxPromptBytes");
    }
    if (input.input.attachments?.length) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "attachments are not offered by this Host");
    }
    if (relay) {
      const key = input.idempotencyKey ?? input.context.idempotencyKey;
      if (!key?.trim() || (input.context.idempotencyKey !== undefined && input.context.idempotencyKey !== key)) {
        throw new RacpError("INVALID_ARGUMENT", "relay text requires an unambiguous idempotency key");
      }
      if (input.admission === "queue" && !context.capabilities.turnQueue) {
        throw new RacpError("FORBIDDEN", "turn queue was not negotiated");
      }
      await requireVisibleAccountSession(context, input.sessionId);
      context.requireRelayControl();
    }
    return context.agentHost.startTurn(context.principal, {
      sessionId: input.sessionId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.admission ? { admission: input.admission } : {}),
      input: {
        text: input.input.text,
        ...(input.input.sessionMessageId ? { sessionMessageId: input.input.sessionMessageId } : {}),
        ...(input.input.messageId ? { userMessageId: input.input.messageId } : {}),
      },
      context: input.context,
    });
  });
  handlers.set("turn/get", async (context, params) => ({ turn: context.agentHost.getTurn(check(TurnIdParams, params).turnId) }));
  handlers.set("turn/stop", async (context, params) => {
    const { turnId } = check(TurnIdParams, params);
    if (context.connection.auth.kind === "account-device") {
      const { sessionId } = check(RelayTurnStopParams, params);
      const session = await requireVisibleAccountSession(context, sessionId);
      context.requireRelayControl();
      if (context.agentHost.describeSession(session).activeTurnId !== turnId) {
        throw new RacpError("FORBIDDEN", "not the current session turn");
      }
      const turn = context.agentHost.getTurn(turnId);
      if (turn.sessionId !== sessionId || !RACP_ACTIVE_TURN_STATUSES.includes(turn.status)) {
        throw new RacpError("FORBIDDEN", "not the current session turn");
      }
    }
    return { turn: await context.agentHost.stopTurn(context.principal, turnId) };
  });
  handlers.set("turn/interrupt", async (context, params) => ({
    turn: await context.agentHost.interruptTurn(context.principal, check(TurnIdParams, params).turnId),
  }));
  handlers.set("turn/cancel", async (context, params) => ({
    turn: await context.agentHost.cancelTurn(context.principal, check(TurnIdParams, params).turnId),
  }));
  handlers.set("turn/prioritize", async (context, params) => {
    if (context.connection.auth.kind === "account-device") {
      const { sessionId, turnId } = check(RelayTurnStopParams, params);
      if (!context.capabilities.turnQueue) throw new RacpError("FORBIDDEN", "turn queue was not negotiated");
      await requireVisibleAccountSession(context, sessionId);
      context.requireRelayControl();
      const turn = context.agentHost.getTurn(turnId);
      if (turn.sessionId !== sessionId || turn.status !== "queued") {
        throw new RacpError("FORBIDDEN", "not a queued turn of this session");
      }
    }
    return { turn: await context.agentHost.prioritizeTurn(context.principal, check(TurnIdParams, params).turnId) };
  });

  handlers.set("queue/resume", async (context, params) => {
    const { sessionId } = check(RacpQueueResumeParamsSchema, params);
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, sessionId);
      context.requireRelayControl();
    }
    return context.agentHost.resumeQueue(context.principal, sessionId);
  });

  function relayGuard(context: OperationContext, sessionId: string, turnId: string, request?: {
    sessionId: string; turnId: string; expiresAt: string;
  }) {
    const isAuthorized = context.isRelayDecisionAuthorized;
    if (!isAuthorized() || !request || request.sessionId !== sessionId || request.turnId !== turnId
      || !(Date.parse(request.expiresAt) > context.now())) {
      throw new RacpError("FORBIDDEN", "decision unavailable for this session and turn");
    }
    return { sessionId, turnId, isAuthorized };
  }

  async function respondRelayInput(context: OperationContext, params: Record<string, unknown>) {
    const { sessionId, turnId, ...response } = check(RelayInputParams, params);
    await requireVisibleAccountSession(context, sessionId);
    const request = context.agentHost.pendingInputRequests(sessionId).find(({ input }) => input.id === response.inputId)?.input;
    const guard = relayGuard(context, sessionId, turnId, request);
    return context.agentHost.respondInput(context.principal, response, guard);
  }

  handlers.set("approval/respond", async (context, params) => {
    if (context.connection.auth.kind === "account-device") {
      const { sessionId, turnId, ...response } = check(RelayApprovalParams, params);
      await requireVisibleAccountSession(context, sessionId);
      const request = context.agentHost.pendingApprovals(sessionId).find(candidate => candidate.id === response.approvalId);
      const guard = relayGuard(context, sessionId, turnId, request);
      if (!request || !allowedDecisionsAreCoherent(request) || !request.allowedDecisions.includes(response.decision)) {
        throw new RacpError("FORBIDDEN", "decision not offered by the pending request");
      }
      if (request.kind === "tool") {
        if (response.permissionMode !== undefined) {
          throw new RacpError("INVALID_ARGUMENT", "tool approvals cannot carry a permission mode");
        }
      } else if (response.decision === "approve") {
        const modes = request.allowedPermissionModes ?? [];
        if (!response.permissionMode || !modes.includes(response.permissionMode)) {
          throw new RacpError("INVALID_ARGUMENT", "a contract approval requires an offered permissionMode");
        }
        assertModeWithinCeiling(context.principal, response.permissionMode, context.policy);
      } else if (response.permissionMode !== undefined) {
        throw new RacpError("INVALID_ARGUMENT", "a rejection cannot carry a permission mode");
      }
      return context.agentHost.respondApproval(context.principal, response, guard);
    }
    const input = check(RacpApprovalResponseSchema, params);
    if (input.decision === "approve") {
      assertModeWithinCeiling(context.principal, input.permissionMode, context.policy);
    }
    return context.agentHost.respondApproval(context.principal, input);
  });
  handlers.set("input/respond", async (context, params) =>
    context.connection.auth.kind === "account-device"
      ? respondRelayInput(context, params)
      : context.agentHost.respondInput(context.principal, check(RacpInputResponseSchema, params)),
  );

  handlers.set("attachment/create", unavailable("attachments"));
  handlers.set("attachment/complete", unavailable("attachments"));
  handlers.set("tools/advertise", unavailable("tool relay"));

  handlers.set("session/revoke", async (context, params) => {
    const input = check(Type.Object({ deviceId: Type.String({ minLength: 1 }) }), params);
    const revoke = context.operations.revokeDevice;
    if (!revoke) throw new RacpError("CAPABILITY_UNAVAILABLE", "device revocation is not offered by this Host");
    const revoked = await revoke(input.deviceId);
    // Drop live credentials only after the caller has its answer: a device may
    // revoke itself, and it still needs to observe the successful response.
    if (revoked) context.closeConnectionsFor(input.deviceId, RACP_CLOSE_REVOKED, "REVOKED");
    return { revoked };
  });
  handlers.set("session/archive", async (context, params) => {
    const archive = context.operations.sessions.archive;
    if (!archive) throw new RacpError("CAPABILITY_UNAVAILABLE", "session archival is not offered by this Host");
    const { sessionId } = check(SessionIdParams, params);
    if (!isLocalSession(sessionId)) {
      throw new RacpError("FORBIDDEN", "only local Host sessions can be archived");
    }
    if (context.connection.auth.kind === "account-device") {
      requireRelayManage(context);
      await requireVisibleAccountSession(context, sessionId);
    }
    const summary = await archive(sessionId);
    context.agentHost.publishSessionChange("session.archived", summary);
    return { session: context.agentHost.describeSession(summary) };
  });

  handlers.set("model/list", async (context, params) => {
    if (!context.operations.models || context.capabilities.relayModels !== true) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "model configuration is not offered by this Host");
    }
    check(Type.Object({}, { additionalProperties: false }), params);
    if (context.connection.auth.kind === "account-device") context.requireRelayControl();
    return context.operations.models.list();
  });
  handlers.set("session/configureModel", async (context, params) => {
    const configureModel = context.operations.sessions.configureModel;
    if (!context.operations.models || !configureModel || context.capabilities.relayModels !== true) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "model configuration is not offered by this Host");
    }
    const { sessionId, providerId, modelId, thinkingLevel } = check(RacpSessionConfigureModelParamsSchema, params);
    if (thinkingLevel !== undefined && !isSessionThinkingLevel(thinkingLevel)) {
      throw new RacpError("INVALID_ARGUMENT", "thinkingLevel is not a session thinking level");
    }
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, sessionId);
      context.requireRelayControl();
    }
    const catalog = await context.operations.models.list();
    const option = catalog.providers
      .find((provider) => provider.id === providerId)?.models
      .find((model) => model.modelId === modelId);
    if (!option) throw new RacpError("INVALID_ARGUMENT", "model is not configured on this Host");
    if (thinkingLevel !== undefined && thinkingLevel !== "omit" && !option.thinkingLevels.includes(thinkingLevel)) {
      throw new RacpError("INVALID_ARGUMENT", "thinkingLevel is not enabled for this model");
    }
    const summary = await configureModel.call(context.operations.sessions, sessionId, {
      providerId,
      modelId,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    });
    context.agentHost.publishSessionChange("session.changed", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/configurePermission", async (context, params) => {
    const configurePermission = context.operations.sessions.configurePermission;
    if (!configurePermission || context.capabilities.relayPermissionMode !== true) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "permission selection is not offered by this Host");
    }
    const { sessionId, permissionMode } = check(RacpSessionConfigurePermissionParamsSchema, params);
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, sessionId);
      context.requireRelayControl();
    }
    assertModeWithinCeiling(context.principal, permissionMode, context.policy);
    const summary = await configurePermission.call(context.operations.sessions, sessionId, { permissionMode });
    context.agentHost.publishSessionChange("session.changed", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/team", async (context, params) => {
    const { sessionId } = check(RacpSessionTeamParamsSchema, params);
    const catalog = requireSessionTeam(context);
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, sessionId);
    }
    return { team: await catalog.get(sessionId) };
  });
  handlers.set("session/configureTeam", async (context, params) => {
    const { sessionId, expectedRevision, enabled } = check(RacpSessionConfigureTeamParamsSchema, params);
    const catalog = requireSessionTeam(context);
    if (context.connection.auth.kind === "account-device") {
      await requireVisibleAccountSession(context, sessionId);
    }
    const team = await catalog.configure(sessionId, { expectedRevision, enabled });
    return { team };
  });
  handlers.set("session/configure", async (context, params) => {
    const { sessionId, ...input } = check(SessionConfigureParams, params);
    assertModeWithinCeiling(context.principal, input.permissionMode, context.policy);
    const summary = await context.operations.sessions.configure(sessionId, input);
    context.agentHost.publishSessionChange("session.changed", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/fork", async (context, params) => {
    const input = check(Type.Object({ sessionId: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()), throughMessageId: Type.Optional(Type.String()) }), params);
    const summary = await context.operations.sessions.fork(input.sessionId, input);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/rename", async (context, params) => {
    const input = check(Type.Object({ sessionId: Type.String({ minLength: 1 }), title: Type.String({ minLength: 1 }) }), params);
    await context.operations.sessions.rename(input.sessionId, input.title);
    const summary = (await context.operations.sessions.list()).find((candidate) => candidate.id === input.sessionId);
    if (summary) context.agentHost.publishSessionChange("session.changed", summary);
    return { ok: true };
  });
  handlers.set("session/deriveTitle", async (context, params) => {
    const input = check(Type.Object({ sessionId: Type.String({ minLength: 1 }), title: Type.String({ minLength: 1 }) }), params);
    // The Host owns title eligibility: it refuses a session the user renamed,
    // and the derived text stays replaceable by the title plugin.
    const updated = await context.operations.sessions.deriveTitle(input.sessionId, input.title);
    if (updated) {
      const summary = (await context.operations.sessions.list()).find((candidate) => candidate.id === input.sessionId);
      if (summary) context.agentHost.publishSessionChange("session.changed", summary);
    }
    return { updated };
  });
  handlers.set("session/delete", async (context, params) => {
    const input = check(SessionIdParams, params);
    await context.operations.sessions.delete(input.sessionId);
    return { ok: true };
  });
  handlers.set("session/compact", async (context, params) => {
    const input = check(SessionIdParams, params);
    return context.operations.sessions.compact(input.sessionId);
  });

  handlers.set("workspace/list", async (context, params) => {
    const input = check(WorkspacePathParams, params);
    return context.operations.workspace.list(input.sessionId, input.path ?? "");
  });
  handlers.set("workspace/read", async (context, params) => {
    const input = check(WorkspacePathParams, params);
    if (!input.path) throw new RacpError("INVALID_ARGUMENT", "path is required");
    return context.operations.workspace.read(input.sessionId, input.path);
  });
  handlers.set("workspace/diff", async (context, params) => {
    const input = check(SessionIdParams, params);
    return context.operations.workspace.diff(input.sessionId);
  });

  handlers.set("terminal/open", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalOpenParams, params);
    if (input.terminalId) {
      const owner = context.terminalOwnership.get(input.terminalId);
      if (owner) {
        if (owner.sessionId !== input.sessionId) {
          throw new RacpError("FORBIDDEN", `terminal ${input.terminalId} does not belong to session ${input.sessionId}`);
        }
        if (owner.connectionId && owner.connectionId !== context.connection.id) {
          const oldConnection = context.getConnection(owner.connectionId);
          if (oldConnection && !oldConnection.isClosed) {
            throw new RacpError("FORBIDDEN", `terminal ${input.terminalId} is attached to another connection`);
          }
          oldConnection?.terminals.delete(input.terminalId);
        }
      }
      const sink = makeTerminalSink(context, input.sessionId, input.terminalId);
      const attached = await terminal.attach(input.terminalId, sink);
      if (!attached) throw new RacpError("NOT_FOUND", `terminal ${input.terminalId} is not open`);
      context.terminalOwnership.release(input.terminalId);
      context.terminalOwnership.claim(input.terminalId, input.sessionId, context.connection.id);
      context.connection.terminals.add(input.terminalId);
      context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.changed", { terminalId: attached.terminalId, state: "opened" }));
      return attached;
    }
    const size = { cols: input.cols ?? 80, rows: input.rows ?? 24 };
    const opened = await terminal.open(input.sessionId, size, (terminalId) => makeTerminalSink(context, input.sessionId, terminalId));
    context.terminalOwnership.claim(opened.terminalId, input.sessionId, context.connection.id);
    context.connection.terminals.add(opened.terminalId);
    context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.changed", { terminalId: opened.terminalId, state: "opened" }));
    return opened;
  });
  handlers.set("terminal/input", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalInputParams, params);
    requireTerminalOwner(context, input.terminalId, input.sessionId);
    if (Buffer.byteLength(input.data, "base64") > context.limits.maxTerminalInputBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", `terminal input exceeds ${context.limits.maxTerminalInputBytes} bytes`);
    }
    await terminal.input(input.terminalId, input.data);
    return { ok: true };
  });
  handlers.set("terminal/resize", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalResizeParams, params);
    requireTerminalOwner(context, input.terminalId, input.sessionId);
    await terminal.resize(input.terminalId, input.cols, input.rows);
    return { ok: true };
  });
  handlers.set("terminal/interrupt", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalInterruptParams, params);
    requireTerminalOwner(context, input.terminalId, input.sessionId);
    await terminal.interrupt(input.terminalId);
    return { ok: true };
  });
  handlers.set("terminal/close", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalCloseParams, params);
    requireTerminalOwner(context, input.terminalId, input.sessionId);
    context.terminalOwnership.release(input.terminalId);
    context.connection.terminals.delete(input.terminalId);
    await terminal.close(input.terminalId);
    return { ok: true };
  });

  return handlers;
}

/** Terminal events are connection-local: they never enter the replay log (spec §5.3). */
function terminalEvent(
  context: OperationContext,
  sessionId: string,
  kind: "terminal.output" | "terminal.changed",
  payload: Record<string, unknown>,
): RacpEventEnvelope {
  const cursor = context.agentHost.hub.stream(sessionId).cursor();
  return {
    eventId: `term_${context.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    scope: "session",
    sessionId,
    epoch: cursor.epoch,
    ...(kind === "terminal.output" ? { afterSequence: cursor.sequence } : { sequence: cursor.sequence }),
    revision: 0,
    kind,
    occurredAt: new Date(context.now()).toISOString(),
    payload,
  };
}
