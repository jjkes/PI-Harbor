import { AgentHost } from "@pi-harbor/agent-host";
import { RACP_OPERATIONS, RacpError, type RacpInitializeParams, type RacpTurn } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import { RacpClient, RacpServer } from "./index.js";
import { fakeOperations, FakeRuntime, MemoryLink, summary } from "./test-harness.js";

const start = { sessionId: "s1", input: { text: "hello", messageId: "msg" }, context: { requestId: "req", idempotencyKey: "key" } };
const forbidden = { code: "FORBIDDEN" };

async function connect(options: {
  authorize?: (subject: string) => boolean;
  subject?: string;
  relayControl?: boolean;
  relayDecisions?: boolean;
  relayManage?: boolean;
  authorizeDecisions?: (subject: string) => boolean;
  now?: () => number;
  offer?: RacpInitializeParams["capabilities"];
  policy?: Partial<import("@pi-harbor/shared").RacpPolicy>;
  supportManagement?: boolean;
  supportTeam?: boolean;
  allowRemoteSessionGrants?: boolean;
} = {}) {
  const runtime = new FakeRuntime();
  const sessions = new Map(["s1", "s2", "native-pi:x", "remote:x"].map(id => [id, summary(id)]));
  const workspaces = [{
    id: "ws1", name: "feature", relativePath: ".pi/worktree/feature", branch: "feature",
    status: "active" as const, createdAt: "2026-09-18T00:00:00.000Z", updatedAt: "2026-09-18T00:00:00.000Z",
  }];
  const baseOperations = fakeOperations(sessions);
  if (options.supportTeam === false) delete baseOperations.sessionTeam;
  const operations = {
    ...baseOperations,
    ...(options.supportManagement === false ? {} : { projectWorkspaces: {
      async list(projectId: string) {
        if (projectId !== "proj") throw new RacpError("NOT_FOUND", "project");
        return workspaces;
      },
      async probe(projectId: string) {
        if (projectId !== "proj") throw new RacpError("NOT_FOUND", "project");
        return { available: true as const, remotes: ["origin"], defaultRemote: "origin" };
      },
      async branches(projectId: string, branchOptions: { remote?: string; refresh?: boolean }) {
        if (projectId !== "proj") throw new RacpError("NOT_FOUND", "project");
        return {
          remote: branchOptions.remote ?? "origin", remotes: ["origin"], branches: ["main", "feature"],
          defaultBranch: "main", lastUsedBranch: "main", fetched: branchOptions.refresh === true,
          lastFetchedAt: null, warning: null,
        };
      },
      async create(projectId: string, input: { name: string; sourceBranch: string; newBranch?: string }) {
        if (projectId !== "proj") throw new RacpError("NOT_FOUND", "project");
        const ws = {
          id: "ws-new", name: input.name, relativePath: `.pi/worktree/${input.name}`,
          branch: input.newBranch ?? input.sourceBranch, status: "active" as const,
          createdAt: "2026-09-18T00:00:00.000Z", updatedAt: "2026-09-18T00:00:00.000Z",
        };
        workspaces.push(ws);
        return ws;
      },
    } }),
  };
  const decisions: unknown[] = [];
  const agentHost = new AgentHost({
    runtime,
    sessions: { get: async id => sessions.get(id) ?? null, history: async () => ({ items: [], hasMore: false }) },
    approvals: {
      async resolveTool(requestId, decision) { decisions.push({ requestId, decision }); },
      async resolveContract(input) { decisions.push(input); },
      async listPendingTools() { return []; },
    },
    relayScopeForPrincipal: () => "ledger-and-host",
    allowRemoteSessionGrants: options.allowRemoteSessionGrants === true,
  });
  const server = new RacpServer({
    agentHost, operations, hostId: "desktop", serverVersion: "1", log: () => undefined,
    authorizeRelayControl: options.authorize,
    authorizeRelayDecisions: options.authorizeDecisions, now: options.now,
    policy: options.policy,
  });
  const link = new MemoryLink();
  const connection = server.accept({
    kind: "account-device", accountId: "account", deviceId: "phone", routeId: "route",
    principal: { subject: options.subject ?? "relay:account:phone", roles: ["owner"], pairedDevice: true, approverOverride: true },
  }, link.serverSide());
  if (!connection) throw new Error("connection refused");
  const transport = link.clientSide();
  const client = new RacpClient({
    transport: async () => ({ ...transport, send(frame) {
      const message = JSON.parse(frame);
      if (message.method === "connection/initialize" && options.offer) message.params.capabilities = options.offer;
      transport.send(JSON.stringify(message));
    } }),
    client: { name: "controller", version: "1" }, relayControl: options.relayControl,
    relayDecisions: options.relayDecisions, relayManage: options.relayManage,
  });
  await client.connect();
  return { client, connection, operations, runtime, agentHost, decisions, sessions, workspaces, offer: JSON.parse(link.toServer[0]!).params.capabilities };
}

const control = { relayControl: true, authorize: (subject: string) => subject === "relay:account:phone" };

describe("account-device control", () => {
  it("requires explicit opt-in, matching authenticated IDs and current Host consent", async () => {
    for (const options of [
      { authorize: control.authorize }, { ...control, relayControl: false }, { relayControl: true },
      { ...control, authorize: () => false },
      { ...control, authorize: () => { throw new Error("grant unavailable"); } },
      ...["relay:other:phone", "relay:account:other", "relay:account:phone:extra"].map(subject => ({
        subject, relayControl: true, authorize: () => true,
      })),
    ]) {
      const { client, offer } = await connect(options);
      try {
        if (!options.relayControl) {
          expect(offer).not.toHaveProperty("relayText");
          expect(offer).not.toHaveProperty("relayStop");
        }
        expect(client.initialized?.principal.roles).toEqual(["viewer"]);
        expect(client.initialized?.capabilities).toMatchObject({ turnQueue: false, queueResume: false });
        await expect(client.request("turn/start", start)).rejects.toMatchObject(forbidden);
      } finally { await client.close(); }
    }
  });

  it("starts once, queues text and stops only the active turn of the visible session", async () => {
    const { client, connection, runtime, agentHost, offer } = await connect(control);
    try {
      expect(offer).toMatchObject({ relayText: true, relayStop: true });
      expect(connection.principal).toMatchObject({ kind: "account-device", roles: ["controller", "viewer"], pairedDevice: false });
      expect(connection.principal.approverOverride).toBeUndefined();
      expect(client.initialized?.capabilities).toMatchObject({
        relayText: true, relayStop: true, turnQueue: true, queueResume: true, serverRequests: false, approvals: false,
      });
      await expect(client.request("session/attach", { sessionId: "s1" })).resolves.toMatchObject({ role: "viewer" });
      const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
      await expect(client.request("turn/start", start)).resolves.toMatchObject({ turn: { id: turn.id } });
      expect(runtime.prompts).toMatchObject([{ content: "hello", userMessageId: "msg", effectivePermissionMode: "ask" }]);
      const queued = await client.request<{ turn: RacpTurn }>("turn/start", {
        sessionId: "s1", context: { requestId: "r2" }, idempotencyKey: "q", admission: "queue", input: { text: "next" },
      });
      await expect(client.resumeQueue("s1")).resolves.toEqual({ released: false, queued: 1 });
      await expect(client.request("turn/stop", { turnId: turn.id })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const params of [{ sessionId: "s2", turnId: turn.id }, { sessionId: "s1", turnId: queued.turn.id }]) {
        await expect(client.request("turn/stop", params)).rejects.toMatchObject(forbidden);
      }
      expect(agentHost.getTurn(queued.turn.id).status).toBe("queued");
      await client.request("turn/stop", { sessionId: "s1", turnId: turn.id });
      expect(runtime.stops).toEqual(["s1"]);
    } finally { await client.close(); }
  });

  it("negotiates text, stop and queue capabilities separately", async () => {
    for (const offer of [{ relayText: true }, { relayStop: true, turnQueue: true }, { turnQueue: true, queueResume: true }]) {
      const { client } = await connect({ ...control, offer });
      try {
        expect(client.initialized?.capabilities).toMatchObject({ turnQueue: false, queueResume: false });
        await expect(client.request("turn/start", { ...start, admission: "queue" })).rejects.toMatchObject(forbidden);
        await expect(client.request("queue/resume", { sessionId: "s1" })).rejects.toMatchObject(forbidden);
        if (offer.relayText) await expect(client.request("turn/start", start)).resolves.toMatchObject({ accepted: true });
        else await expect(client.request("turn/start", start)).rejects.toMatchObject(forbidden);
        if (!offer.relayStop) await expect(client.request("turn/stop", {})).rejects.toMatchObject(forbidden);
      } finally { await client.close(); }
    }
  });

  it("rejects privileged input and all other writes and reverse requests", async () => {
    const { client, connection, runtime } = await connect(control);
    try {
      for (const extra of [
        { idempotencyKey: "conflict" }, { context: { requestId: "req", idempotencyKey: "  " } },
        { context: { requestId: "req" } }, { permissionMode: "auto" }, { input: { text: "  " } },
        { input: { text: "x", attachments: [] } }, { input: { text: "x", sessionMessageId: "row" } },
        { input: { text: "x", voiceOrigin: {} } }, { context: { ...start.context, principal: "owner" } },
      ]) await expect(client.request("turn/start", { ...start, ...extra })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const allowed = new Set(["connection/initialize", "connection/ping", "session/list", "session/attach", "session/findMessage",
        "events/subscribe", "events/ack", "events/unsubscribe", "turn/start", "turn/stop", "turn/prioritize", "queue/resume",
        "model/list", "session/configureModel", "session/configurePermission"]);
      for (const method of Object.keys(RACP_OPERATIONS)) {
        if (!allowed.has(method)) await expect(client.request(method, {}), method).rejects.toMatchObject(forbidden);
      }
      await expect(connection.request("input/request", {}, 100)).rejects.toMatchObject(forbidden);
      expect(runtime.prompts).toEqual([]);
    } finally { await client.close(); }
  });

  it("prioritizes only a queued turn of a visible session, gated by the negotiated queue", async () => {
    const { client, runtime, agentHost } = await connect(control);
    try {
      const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
      const queued = await client.request<{ turn: RacpTurn }>("turn/start", {
        sessionId: "s1", context: { requestId: "r2" }, idempotencyKey: "q2", admission: "queue", input: { text: "next" },
      });
      for (const params of [{}, { sessionId: "s1" }, { sessionId: "s1", turnId: queued.turn.id, extra: true }]) {
        await expect(client.request("turn/prioritize", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      for (const params of [{ sessionId: "s2", turnId: queued.turn.id }, { sessionId: "s1", turnId: turn.id },
        { sessionId: "native-pi:x", turnId: queued.turn.id }, { sessionId: "remote:x", turnId: queued.turn.id }]) {
        await expect(client.request("turn/prioritize", params)).rejects.toMatchObject(forbidden);
      }
      await expect(client.request("turn/prioritize", { sessionId: "s1", turnId: queued.turn.id }))
        .resolves.toMatchObject({ turn: { id: queued.turn.id, sessionId: "s1", status: "queued" } });
      expect(agentHost.getTurn(queued.turn.id).status).toBe("queued");
      expect(runtime.prompts).toHaveLength(1);
    } finally { await client.close(); }
    const withoutQueue = await connect({ ...control, offer: { relayText: true, relayStop: true } });
    try {
      expect(withoutQueue.client.initialized?.capabilities.turnQueue).toBe(false);
      await expect(withoutQueue.client.request("turn/prioritize", { sessionId: "s1", turnId: "turn_1" }))
        .rejects.toMatchObject(forbidden);
    } finally { await withoutQueue.client.close(); }
  });

  it("does not dispatch after the connection closes during the catalog lookup", async () => {
    const { client, connection, operations, runtime } = await connect(control);
    operations.sessions.list = async () => {
      connection.close(1000, "closed");
      return [summary("s1")];
    };
    await expect(client.request("turn/start", start)).rejects.toMatchObject({ code: "HOST_DISCONNECTED" });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runtime.prompts).toEqual([]);
  });

  it("rechecks visibility and live grants after the session lookup for each write", async () => {
    let granted = true;
    const { client, operations, runtime } = await connect({ ...control, authorize: () => granted });
    try {
      const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
      async function deny(sessionId: string) {
        await expect(client.request("turn/start", { ...start, sessionId })).rejects.toMatchObject(forbidden);
        await expect(client.request("turn/stop", { turnId: turn.id, sessionId })).rejects.toMatchObject(forbidden);
        await expect(client.resumeQueue(sessionId)).rejects.toMatchObject(forbidden);
      }
      for (const session of ["native-pi:x", "remote:x"]) await deny(session);
      operations.sessions.list = async () => [];
      await deny("s1");
      operations.sessions.list = async () => { granted = false; return [summary("s1")]; };
      await deny("s1");
      expect(runtime.prompts).toHaveLength(1);
      expect(runtime.stops).toEqual([]);
    } finally { await client.close(); }
  });
});

const decisionsEnabled = { ...control, relayDecisions: true, authorizeDecisions: control.authorize };

async function pending(client: RacpClient, host: AgentHost) {
  const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
  const envelope = { sessionId: "s1", turnId: "rt_1", ts: Date.now() };
  host.ingest({ ...envelope, event: { type: "agent_start" } });
  host.ingest({ ...envelope, event: { type: "tool_permission_request", request: {
    requestId: "tool", sessionId: "s1", toolCallId: "call", toolName: "Read", argsPreview: "file", risk: "low", reason: "read",
  } } });
  host.ingest({ ...envelope, event: { type: "asktool_request", request: {
    requestId: "ask", sessionId: "s1", toolCallId: "call2", questions: [{ question: "Which?", options: ["a", "b"] }],
  } } });
  const target = { sessionId: "s1", turnId: turn.id, context: { requestId: "r" } };
  return { target, approval: { ...target, approvalId: "tool", decision: "allow-once" }, input: { ...target, inputId: "ask", answers: [["a"]] } };
}

describe("account-device decisions", () => {
  it("requires both local grants, verified control and a specific client offer", async () => {
    for (const options of [
      { ...control, authorizeDecisions: control.authorize }, { ...control, relayDecisions: true },
      { ...decisionsEnabled, relayControl: false }, { ...decisionsEnabled, authorize: () => false },
      { ...decisionsEnabled, authorizeDecisions: () => false }, { ...decisionsEnabled, subject: "relay:other:phone" },
      { ...decisionsEnabled, authorizeDecisions: () => { throw new Error("unavailable"); } },
    ]) {
      const { client, offer } = await connect(options);
      try {
        if (!("relayDecisions" in options)) {
          expect(offer).not.toHaveProperty("relayApprovals");
          expect(offer).not.toHaveProperty("relayInputs");
        }
        expect(client.initialized?.principal.roles).not.toContain("approver");
        for (const method of ["approval/respond", "input/respond"]) await expect(client.request(method, {})).rejects.toMatchObject(forbidden);
      } finally { await client.close(); }
    }
  });

  it.each([true, false])("gates each decision method independently (approval: %s)", async approvals => {
    const offer = { relayText: true, relayApprovals: approvals, relayInputs: !approvals };
    const { client, connection } = await connect({ ...decisionsEnabled, offer });
    try {
      expect(client.initialized?.capabilities).toMatchObject({ ...offer, approvals: false, inputRequests: false, serverRequests: false });
      expect(connection.principal.roles).toContain("approver");
      await expect(client.request(approvals ? "input/respond" : "approval/respond", {})).rejects.toMatchObject(forbidden);
      await expect(client.request(approvals ? "approval/respond" : "input/respond", {})).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(connection.request("input/request", {}, 100)).rejects.toMatchObject(forbidden);
      await expect(client.request("session/configure", {})).rejects.toMatchObject(forbidden);
    } finally { await client.close(); }
  });

  it("settles only the offered, visible, current tool and input requests once", async () => {
    const { client, agentHost, runtime, decisions, offer } = await connect(decisionsEnabled);
    try {
      expect(offer).toMatchObject({ relayApprovals: true, relayInputs: true });
      const { approval, input } = await pending(client, agentHost);
      for (const [method, params] of [["approval/respond", approval], ["input/respond", input]] as const) {
        for (const extra of [{ permissionMode: "ask" }, { role: "owner" }, { turnId: undefined }, { sessionId: undefined },
          { context: { requestId: "r", expectedRevision: 1 } }, { context: { requestId: " " } }]) {
          await expect(client.request(method, { ...params, ...extra })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        }
        for (const extra of [{ sessionId: "s2" }, { sessionId: "remote:x" }, { sessionId: "native-pi:x" }, { turnId: "other" }]) {
          await expect(client.request(method, { ...params, ...extra })).rejects.toMatchObject(forbidden);
        }
      }
      for (const decision of ["allow-session", "approve"]) await expect(client.request("approval/respond", { ...approval, decision })).rejects.toThrow();
      await expect(client.request("approval/respond", approval)).resolves.toMatchObject({ status: "resolved" });
      await expect(client.request("input/respond", input)).resolves.toMatchObject({ status: "resolved" });
      await expect(client.request("approval/respond", approval)).rejects.toMatchObject(forbidden);
      await expect(client.request("input/respond", input)).rejects.toMatchObject(forbidden);
      expect(decisions).toEqual([{ requestId: "tool", decision: "allow-once" }]);
      expect(runtime.inputs).toEqual([{ requestId: "ask", sessionId: "s1", answers: [["a"]] }]);
    } finally { await client.close(); }
  });

  it("accepts an offered allow-session from an account device when Host policy allows session grants", async () => {
    const { client, agentHost, decisions } = await connect({ ...decisionsEnabled, allowRemoteSessionGrants: true });
    try {
      const { approval } = await pending(client, agentHost);
      await expect(client.request("approval/respond", { ...approval, permissionMode: "ask" }))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(client.request("approval/respond", { ...approval, decision: "allow-session" }))
        .resolves.toMatchObject({ status: "resolved", decision: "allow-session" });
      expect(decisions).toEqual([{ requestId: "tool", decision: "allow-session" }]);
    } finally { await client.close(); }
  });

  it("rejects expired, hidden or revoked decisions even across a catalog await", async () => {
    let granted = true;
    let now = Date.now();
    const { client, agentHost, operations, runtime, decisions } = await connect({ ...decisionsEnabled, authorizeDecisions: () => granted, now: () => now });
    try {
      const { approval, input } = await pending(client, agentHost);
      for (const [method, params] of [["approval/respond", approval], ["input/respond", input]] as const) {
        granted = true;
        operations.sessions.list = async () => [];
        await expect(client.request(method, params)).rejects.toMatchObject(forbidden);
        operations.sessions.list = async () => [summary("s1")];
        now = Date.now() + 86_400_000;
        await expect(client.request(method, params)).rejects.toThrow();
        now = Date.now();
        operations.sessions.list = async () => { granted = false; return [summary("s1")]; };
        await expect(client.request(method, params)).rejects.toMatchObject(forbidden);
      }
      expect(runtime.inputs).toEqual([]);
      expect(decisions).toEqual([]);
    } finally { await client.close(); }
  });
});

it.each(["plan", "goal"] as const)("allows %s approval only with an offered permission mode within the ceiling", async kind => {
  const { client, agentHost, decisions } = await connect(decisionsEnabled);
  try {
    const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
    const envelope = { sessionId: "s1", turnId: "rt_1", ts: Date.now() };
    agentHost.ingest({ ...envelope, event: { type: "agent_start" } });
    agentHost.ingest({ ...envelope, event: { type: "planning_state", state: "awaiting_approval", kind, proposalId: "p", version: 1 } });
    const target = { sessionId: "s1", turnId: turn.id, approvalId: "p", context: { requestId: "r" } };
    await expect(client.request("approval/respond", { ...target, decision: "approve" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(client.request("approval/respond", { ...target, decision: "approve", permissionMode: "auto" }))
      .rejects.toMatchObject(forbidden);
    await expect(client.request("approval/respond", { ...target, decision: "approve", permissionMode: "ask" }))
      .resolves.toMatchObject({ status: "resolved", decision: "approve", permissionMode: "ask" });
    expect(decisions).toMatchObject([{ proposalId: "p", action: "approve", permissionMode: "ask" }]);
  } finally { await client.close(); }
});

it.each(["plan", "goal"] as const)("allows %s rejection without a permission mode", async kind => {
  const { client, agentHost, decisions } = await connect(decisionsEnabled);
  try {
    const { turn } = await client.request<{ turn: RacpTurn }>("turn/start", start);
    const envelope = { sessionId: "s1", turnId: "rt_1", ts: Date.now() };
    agentHost.ingest({ ...envelope, event: { type: "agent_start" } });
    agentHost.ingest({ ...envelope, event: { type: "planning_state", state: "awaiting_approval", kind, proposalId: "p", version: 1 } });
    const target = { sessionId: "s1", turnId: turn.id, approvalId: "p", context: { requestId: "r" } };
    await expect(client.request("approval/respond", { ...target, decision: "reject" })).resolves.toMatchObject({ status: "resolved" });
    expect(decisions).toMatchObject([{ proposalId: "p", action: "reject" }]);
    expect(decisions[0]).not.toHaveProperty("permissionMode");
  } finally { await client.close(); }
});

describe("account-device reconnect idempotency (T-HP-18)", () => {
  it("returns the original admission when the same device retries its key on a new connection in the same epoch", async () => {
    const runtime = new FakeRuntime();
    const sessions = new Map([["s1", summary("s1")]]);
    const agentHost = new AgentHost({
      runtime,
      sessions: { get: async id => sessions.get(id) ?? null, history: async () => ({ items: [], hasMore: false }) },
      approvals: { async resolveTool() {}, async resolveContract() {}, async listPendingTools() { return []; } },
      relayScopeForPrincipal: () => "ledger-and-host",
    });
    const server = new RacpServer({
      agentHost, operations: fakeOperations(sessions), hostId: "desktop", serverVersion: "1", log: () => undefined,
      authorizeRelayControl: (subject) => subject === "relay:account:phone",
    });
    async function connectDevice() {
      const link = new MemoryLink();
      const connection = server.accept({
        kind: "account-device", accountId: "account", deviceId: "phone", routeId: "route",
        principal: { subject: "relay:account:phone", roles: ["owner"], pairedDevice: true, approverOverride: true },
      }, link.serverSide());
      if (!connection) throw new Error("connection refused");
      const client = new RacpClient({
        transport: async () => link.clientSide(), client: { name: "controller", version: "1" }, relayControl: true,
      });
      await client.connect();
      return { client, link };
    }
    const first = await connectDevice();
    const started = await first.client.request<{ accepted: boolean; turn: RacpTurn }>("turn/start", start);
    expect(started.turn.status).toBe("running");
    expect(runtime.prompts).toHaveLength(1);
    // The socket drops; the same account device reconnects within the same epoch.
    first.link.drop();
    await new Promise<void>(resolve => setImmediate(resolve));
    const second = await connectDevice();
    try {
      const retried = await second.client.request<{ accepted: boolean; turn: RacpTurn }>("turn/start", start);
      expect(retried.accepted).toBe(true);
      expect(retried.turn.id).toBe(started.turn.id);
      expect(runtime.prompts).toHaveLength(1);
      // The key still binds to its input: a changed input is a conflict, not a new turn.
      await expect(second.client.request("turn/start", { ...start, input: { text: "other", messageId: "msg" } }))
        .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      expect(runtime.prompts).toHaveLength(1);
    } finally { await second.client.close(); await first.client.close(); }
  });
});

describe("account-device model selection", () => {
  it("negotiates relayModels only with control consent and returns a display-safe catalog", async () => {
    const { client, offer } = await connect(control);
    try {
      expect(offer).toMatchObject({ relayModels: true });
      expect(client.initialized?.capabilities).toMatchObject({ relayModels: true });
      const catalog = await client.request<{ providers: unknown[] }>("model/list", {});
      expect(catalog.providers).toHaveLength(1);
      expect(catalog.providers[0]).toMatchObject({ id: "p1", name: "Provider One" });
      expect((catalog.providers[0] as { models: unknown[] }).models[0]).toEqual({
        modelId: "m1", label: "Model One", reasoning: true, defaultThinkingLevel: "medium",
        thinkingLevels: ["off", "low", "medium", "high"],
      });
      expect(JSON.stringify(catalog)).not.toMatch(/apiKey|baseUrl|headers|secret|token/i);
    } finally { await client.close(); }
    const withoutOffer = await connect({ ...control, offer: { relayText: true, relayStop: true } });
    try {
      expect(withoutOffer.client.initialized?.capabilities.relayModels).toBe(false);
      await expect(withoutOffer.client.request("model/list", {})).rejects.toMatchObject(forbidden);
      await expect(withoutOffer.client.request("session/configureModel", {
        sessionId: "s1", providerId: "p1", modelId: "m1",
      })).rejects.toMatchObject(forbidden);
    } finally { await withoutOffer.client.close(); }
    const withoutConsent = await connect({ relayControl: true, authorize: () => false });
    try {
      expect(withoutConsent.offer.relayModels).toBe(true);
      expect(withoutConsent.client.initialized?.capabilities.relayModels).toBe(false);
      await expect(withoutConsent.client.request("model/list", {})).rejects.toMatchObject(forbidden);
    } finally { await withoutConsent.client.close(); }
  });

  it("changes only the model and thinking level of a visible session", async () => {
    const { client, operations } = await connect(control);
    try {
      const changed = await client.request<{ session: Record<string, unknown> }>("session/configureModel", {
        sessionId: "s1", providerId: "p1", modelId: "m1", thinkingLevel: "high",
      });
      expect(changed.session).toMatchObject({ id: "s1", providerId: "p1", modelId: "m1", thinkingLevel: "high" });
      expect((await operations.sessions.list()).find((session) => session.id === "s1"))
        .toMatchObject({ providerId: "p1", modelId: "m1", thinkingLevel: "high" });
      for (const params of [
        { sessionId: "s1", providerId: "p1", modelId: "missing" },
        { sessionId: "s1", providerId: "missing", modelId: "m1" },
        { sessionId: "s1", providerId: "p1", modelId: "m2", thinkingLevel: "high" },
        { sessionId: "s1", providerId: "p1", modelId: "m1", thinkingLevel: "bogus" },
        { sessionId: "s1", providerId: "p1", modelId: "m1", mode: "plan" },
        { sessionId: "s1", providerId: "p1", modelId: "m1", permissionMode: "auto" },
        {},
      ]) await expect(client.request("session/configureModel", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const sessionId of ["native-pi:x", "remote:x"]) {
        await expect(client.request("session/configureModel", { sessionId, providerId: "p1", modelId: "m1" }))
          .rejects.toMatchObject(forbidden);
      }
      await expect(client.request("model/list", { extra: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally { await client.close(); }
  });

  it("fails closed when consent is withdrawn while the connection stays open", async () => {
    let granted = true;
    const { client } = await connect({ ...control, authorize: () => granted });
    try {
      await expect(client.request("model/list", {})).resolves.toBeDefined();
      granted = false;
      await expect(client.request("model/list", {})).rejects.toMatchObject(forbidden);
      await expect(client.request("session/configureModel", { sessionId: "s1", providerId: "p1", modelId: "m1" }))
        .rejects.toMatchObject(forbidden);
    } finally { await client.close(); }
  });
});

describe("account-device permission selection", () => {
  it("negotiates relayPermissionMode only with control consent and enforces the Host ceiling", async () => {
    const policy = { remoteMaxPermissionMode: "accept-edits" as const };
    const { client, offer } = await connect({ ...control, policy });
    try {
      expect(offer).toMatchObject({ relayPermissionMode: true });
      expect(client.initialized?.capabilities).toMatchObject({ relayPermissionMode: true });
      const changed = await client.request<{ session: Record<string, unknown> }>("session/configurePermission", {
        sessionId: "s1", permissionMode: "accept-edits",
      });
      expect(changed.session.permissionMode).toBe("accept-edits");
      await expect(client.request("session/configurePermission", {
        sessionId: "s1", permissionMode: "auto",
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
      for (const params of [
        { sessionId: "s1", permissionMode: "ask", mode: "plan" },
        { sessionId: "s1", permissionMode: "ask", modelId: "m1" },
        { sessionId: "s1", permissionMode: "bogus" },
        {},
      ]) await expect(client.request("session/configurePermission", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const sessionId of ["native-pi:x", "remote:x"]) {
        await expect(client.request("session/configurePermission", { sessionId, permissionMode: "ask" }))
          .rejects.toMatchObject(forbidden);
      }
    } finally { await client.close(); }
    const withoutOffer = await connect({ ...control, offer: { relayText: true, relayStop: true }, policy });
    try {
      expect(withoutOffer.client.initialized?.capabilities.relayPermissionMode).toBe(false);
      await expect(withoutOffer.client.request("session/configurePermission", {
        sessionId: "s1", permissionMode: "ask",
      })).rejects.toMatchObject(forbidden);
    } finally { await withoutOffer.client.close(); }
    const withoutConsent = await connect({ relayControl: true, authorize: () => false, policy });
    try {
      expect(withoutConsent.offer.relayPermissionMode).toBe(true);
      expect(withoutConsent.client.initialized?.capabilities.relayPermissionMode).toBe(false);
      await expect(withoutConsent.client.request("session/configurePermission", {
        sessionId: "s1", permissionMode: "ask",
      })).rejects.toMatchObject(forbidden);
    } finally { await withoutConsent.client.close(); }
  });

  it("fails closed when control consent is withdrawn while the connection stays open", async () => {
    let granted = true;
    const { client } = await connect({
      relayControl: true, authorize: (subject) => granted && subject === "relay:account:phone",
      policy: { remoteMaxPermissionMode: "auto" },
    });
    try {
      await expect(client.request("session/configurePermission", { sessionId: "s1", permissionMode: "ask" }))
        .resolves.toBeDefined();
      granted = false;
      await expect(client.request("session/configurePermission", { sessionId: "s1", permissionMode: "ask" }))
        .rejects.toMatchObject(forbidden);
    } finally { await client.close(); }
  });
});

describe("account-device management", () => {
  const manage = { ...control, relayManage: true };

  it("negotiates relayManage only with explicit opt-in, live consent and Host support", async () => {
    const { client, offer } = await connect({ ...manage, policy: { remoteMaxPermissionMode: "accept-edits" } });
    try {
      expect(offer).toMatchObject({ relayManage: true });
      expect(client.initialized?.capabilities).toMatchObject({ relayManage: true, relayTeam: true });
    } finally { await client.close(); }
    const withoutOffer = await connect({
      ...manage, offer: { relayText: true, relayStop: true }, policy: { remoteMaxPermissionMode: "accept-edits" },
    });
    try {
      expect(withoutOffer.client.initialized?.capabilities.relayManage).toBe(false);
      expect(withoutOffer.client.initialized?.capabilities.relayTeam).toBe(false);
      await expect(withoutOffer.client.request("project/list", {})).rejects.toMatchObject(forbidden);
      await expect(withoutOffer.client.request("session/create", { projectId: "proj" })).rejects.toMatchObject(forbidden);
      await expect(withoutOffer.client.request("session/team", { sessionId: "s1" })).rejects.toMatchObject(forbidden);
    } finally { await withoutOffer.client.close(); }
    const withoutConsent = await connect({
      relayControl: true, relayManage: true, authorize: () => false,
      policy: { remoteMaxPermissionMode: "accept-edits" },
    });
    try {
      expect(withoutConsent.offer.relayManage).toBe(true);
      expect(withoutConsent.client.initialized?.capabilities.relayManage).toBe(false);
      await expect(withoutConsent.client.request("project/list", {})).rejects.toMatchObject(forbidden);
    } finally { await withoutConsent.client.close(); }
    const withoutSupport = await connect({
      ...manage, policy: { remoteMaxPermissionMode: "accept-edits" }, supportManagement: false,
    });
    try {
      expect(withoutSupport.client.initialized?.capabilities.relayManage).toBe(false);
      expect(withoutSupport.client.initialized?.capabilities.relayTeam).toBe(false);
      await expect(withoutSupport.client.request("project/list", {})).rejects.toMatchObject(forbidden);
      await expect(withoutSupport.client.request("session/create", { projectId: "proj" })).rejects.toMatchObject(forbidden);
    } finally { await withoutSupport.client.close(); }
    const withoutTeam = await connect({
      ...manage, policy: { remoteMaxPermissionMode: "accept-edits" }, supportTeam: false,
    });
    try {
      expect(withoutTeam.client.initialized?.capabilities.relayManage).toBe(true);
      expect(withoutTeam.client.initialized?.capabilities.relayTeam).toBe(false);
      await expect(withoutTeam.client.request("session/team", { sessionId: "s1" })).rejects.toMatchObject(forbidden);
    } finally { await withoutTeam.client.close(); }
  });

  it("reads and toggles Team mode within relayManage, rejects stale revisions and hidden sessions", async () => {
    const { client } = await connect({ ...manage });
    try {
      await expect(client.request("session/team", { sessionId: "s1" })).resolves.toEqual({
        team: { sessionId: "s1", enabled: false, revision: 0, members: [{ agent: "explorer", enabled: true }] },
      });
      const toggled = await client.request<{ team: Record<string, unknown> }>("session/configureTeam", {
        sessionId: "s1", expectedRevision: 0, enabled: true,
      });
      expect(toggled.team).toMatchObject({ sessionId: "s1", enabled: true, revision: 1 });
      await expect(client.request("session/configureTeam", {
        sessionId: "s1", expectedRevision: 0, enabled: false,
      })).rejects.toMatchObject({ code: "CONFLICT" });
      for (const params of [
        { sessionId: "s1", expectedRevision: 1, enabled: false, members: [] },
        { sessionId: "s1", expectedRevision: -1, enabled: false },
        { sessionId: "", expectedRevision: 1, enabled: false },
        { sessionId: "s1", expectedRevision: 1, enabled: true, extra: true },
      ]) await expect(client.request("session/configureTeam", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const id of ["native-pi:x", "remote:x", "missing"]) {
        await expect(client.request("session/team", { sessionId: id })).rejects.toMatchObject(forbidden);
      }
      await expect(client.request("session/team", { sessionId: "s1" })).resolves.toMatchObject({ team: { enabled: true } });
      await client.request("session/archive", { sessionId: "s1" });
      await expect(client.request("session/team", { sessionId: "s1" })).rejects.toMatchObject(forbidden);
      await expect(client.request("session/configureTeam", {
        sessionId: "s1", expectedRevision: 1, enabled: false,
      })).rejects.toMatchObject(forbidden);
    } finally { await client.close(); }
  });

  it("creates a session inside a project or workspace within the ceiling and rejects invalid payloads", async () => {
    const { client, operations, sessions, workspaces } = await connect({
      ...manage, policy: { remoteMaxPermissionMode: "accept-edits" },
    });
    const created: unknown[] = [];
    const originalCreate = operations.sessions.create.bind(operations.sessions);
    operations.sessions.create = async (input) => {
      created.push(input);
      return originalCreate(input);
    };
    try {
      await expect(client.request("project/list", {})).resolves.toEqual({
        projects: [{ id: "proj", label: "proj", archived: false }],
      });
      const plain = await client.request<{ session: Record<string, unknown> }>("session/create", {
        projectId: "proj", mode: "plan", permissionMode: "ask",
      });
      expect(plain.session).toMatchObject({ mode: "plan", permissionMode: "ask", projectId: "proj" });
      const inWorkspace = await client.request<{ session: Record<string, unknown> }>("session/create", {
        projectId: "proj", workspaceId: "ws1", permissionMode: "accept-edits",
      });
      expect(inWorkspace.session).toMatchObject({ workspaceId: "ws1", permissionMode: "accept-edits" });
      expect(created).toEqual([
        { projectId: "proj", mode: "plan", permissionMode: "ask" },
        { projectId: "proj", workspaceId: "ws1", permissionMode: "accept-edits" },
      ]);
      await expect(client.request("session/create", {
        projectId: "proj", permissionMode: "auto",
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
      for (const params of [
        {}, { projectId: "proj", providerId: "p" }, { projectId: "proj", title: "x" },
        { projectId: "proj", mode: "bogus" }, { projectId: "proj", workspaceId: "" },
      ]) await expect(client.request("session/create", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(created).toHaveLength(2);
      // Archiving hides the session from every list and rejects further decisions.
      await expect(client.request("session/archive", { sessionId: "s1" })).resolves.toMatchObject({
        session: { id: "s1", archived: true },
      });
      const listed = await client.request<{ sessions: Array<{ id: string }> }>("session/list", {});
      expect(listed.sessions.map(({ id }) => id)).not.toContain("s1");
      await expect(client.request("session/archive", { sessionId: "s1" })).rejects.toMatchObject(forbidden);
      await expect(client.request("session/archive", { sessionId: "native-pi:x" })).rejects.toMatchObject(forbidden);
      await expect(client.request("session/archive", {})).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(workspaces.map(({ id }) => id)).toEqual(["ws1"]);
      expect(sessions.get("s1")?.archived).toBe(true);
    } finally { await client.close(); }
  });

  it("exposes project workspace list, probe, branches and create with strict shapes", async () => {
    const { client, workspaces } = await connect({ ...manage });
    try {
      await expect(client.request("projectWorkspace/list", { projectId: "proj" })).resolves.toMatchObject({
        workspaces: [{ id: "ws1", name: "feature", status: "active" }],
      });
      await expect(client.request("projectWorkspace/probe", { projectId: "proj" })).resolves.toEqual({
        available: true, remotes: ["origin"], defaultRemote: "origin",
      });
      await expect(client.request("projectWorkspace/branches", {
        projectId: "proj", remote: "origin", refresh: true,
      })).resolves.toMatchObject({ remote: "origin", fetched: true, defaultBranch: "main" });
      const created = await client.request<{ workspace: Record<string, unknown> }>("projectWorkspace/create", {
        projectId: "proj", name: "next", sourceBranch: "main", createBranch: true, newBranch: "next-branch",
      });
      expect(created.workspace).toMatchObject({
        name: "next", relativePath: ".pi/worktree/next", branch: "next-branch", status: "active",
      });
      expect(workspaces.map(({ id }) => id)).toEqual(["ws1", "ws-new"]);
      for (const [method, params] of [
        ["projectWorkspace/list", {}],
        ["projectWorkspace/list", { projectId: "proj", projectPath: "/tmp" }],
        ["projectWorkspace/probe", { projectId: "" }],
        ["projectWorkspace/branches", { projectId: "proj", extra: true }],
        ["projectWorkspace/create", { projectId: "proj", name: "x", sourceBranch: "main", createBranch: true }],
        ["projectWorkspace/create", { projectId: "proj", name: "x", sourceBranch: "main", projectPath: "/tmp" }],
      ] as const) await expect(client.request(method, params), method).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(client.request("projectWorkspace/list", { projectId: "other" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally { await client.close(); }
  });

  it("revokes management immediately when control consent is withdrawn", async () => {
    let granted = true;
    const { client } = await connect({ ...manage, authorize: (subject) => granted && subject === "relay:account:phone" });
    try {
      await expect(client.request("project/list", {})).resolves.toBeDefined();
      granted = false;
      for (const [method, params] of [
        ["project/list", {}],
        ["session/create", { projectId: "proj" }],
        ["session/archive", { sessionId: "s1" }],
        ["projectWorkspace/list", { projectId: "proj" }],
      ] as const) await expect(client.request(method, params), method).rejects.toMatchObject(forbidden);
    } finally { await client.close(); }
  });
});
