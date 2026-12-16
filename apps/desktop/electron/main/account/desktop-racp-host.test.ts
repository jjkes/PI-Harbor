import assert from "node:assert/strict";
import { test } from "node:test";
import { RacpClient } from "@pi-harbor/racp";
import type { RelayPeer } from "@pi-harbor/relay-client/account";
import type { ServerConnectionTransport as RelayTransportConnection } from "@pi-harbor/racp";
import { IPC, type RacpSession } from "@pi-harbor/shared";
import { createAgentHostBridge, type AgentHostBridge } from "../agent-host-bridge.ts";
import { createDesktopRacpHost } from "./desktop-racp-host.ts";

const peer: RelayPeer = { accountId: "account", deviceId: "phone", hostId: "host_desktop", routeId: "route" };
const log = () => {};

function desktop() {
  const calls: string[] = [];
  const sessions = [{ id: "local", title: "Local work" }, { id: "native-pi:x" }, { id: "remote:other:x" }];
  const bridge = createAgentHostBridge({
    log,
    channels: IPC.invoke,
    invoke: async () => assert.fail("must not enter the renderer IPC router"),
    deliverPrompt: async () => assert.fail("a relay viewer must never deliver a prompt"),
    getHost: () => ({
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push(method);
        if (method === "session.list") return { sessions } as T;
        if (method === "session.get") return { session: sessions.find(({ id }) => id === params?.id) } as T;
        throw new Error(`unexpected host call: ${method}`);
      },
    }),
  });
  return { bridge, calls };
}

function route(
  host: ReturnType<typeof createDesktopRacpHost>,
  remote = peer,
  options: { readonly relayManage?: boolean } = {},
) {
  let receive: ((frame: string, length: number) => void) | undefined;
  let deliver: ((frame: string) => void) | undefined;
  let serverClosed: (() => void) | undefined;
  let clientClosed: ((info: { code: number; reason: string }) => void) | undefined;
  const closes: number[] = [];
  function close(code = 1000, reason = "") {
    if (closes.length) return;
    closes.push(code);
    serverClosed?.();
    clientClosed?.({ code, reason });
  }
  const transport: RelayTransportConnection = {
    send: (frame) => deliver?.(frame),
    onMessage: (handler) => { receive = handler; },
    onClose: (handler) => { serverClosed = handler; },
    close,
  };
  host.accept(remote, transport);
  const client = new RacpClient({
    client: { name: "phone", version: "1" },
    relayControl: true,
    relayDecisions: true,
    ...(options.relayManage === true ? { relayManage: true } : {}),
    reconnect: { enabled: false },
    transport: async () => ({
      send: (frame) => receive?.(frame, Buffer.byteLength(frame)),
      onMessage: (handler) => { deliver = handler; },
      onClose: (handler) => { clientClosed = handler; },
      onError: () => {},
      close,
    }),
  });
  return { client, closes };
}

test("a relay viewer lists only local Host sessions and cannot control the desktop or read workspace files", async (t) => {
  const { bridge, calls } = desktop();
  const host = createDesktopRacpHost(() => bridge, log);
  t.after(() => host.dispose());
  const { client } = route(host);
  const init = await client.connect();
  assert.equal(init.server.hostId, peer.hostId);
  assert.deepEqual(init.principal, { subject: "relay:account:phone", roles: ["viewer"] });
  assert.equal(init.capabilities.terminal, false);
  assert.equal(init.capabilities.relayTeam, false);
  const { sessions } = await client.request<{ sessions: RacpSession[] }>("session/list");
  assert.deepEqual(sessions.map(({ id, title }) => [id, title]), [["local", "Local work"]]);
  await assert.rejects(client.request("session/get", { sessionId: "remote:other:x" }));
  await assert.rejects(client.request("turn/start", { sessionId: "local", input: { text: "run" }, context: { requestId: "r" } }), { code: "FORBIDDEN" });
  await assert.rejects(client.request("workspace/read", { sessionId: "local", path: "notes" }), { code: "FORBIDDEN" });
  await assert.rejects(client.request("project/list"), { code: "FORBIDDEN" });
  await assert.rejects(client.request("model/list", {}), { code: "FORBIDDEN" });
  assert.ok(calls.every((method) => method === "session.list"));
});

test("a live local grant enables relay queue control and is checked again after withdrawal", async (t) => {
  let granted = true;
  const bridge = createAgentHostBridge({
    log, channels: IPC.invoke,
    relayScopeForPrincipal: subject => granted && subject === "relay:account:phone" ? "a".repeat(64) : undefined,
    invoke: async () => assert.fail("must not enter renderer IPC"),
    deliverPrompt: async () => assert.fail("no prompt was submitted"),
    getHost: () => ({
      async call<T>(method: string): Promise<T> {
        if (method === "session.queueList") return { entries: [] } as T;
        if (method === "session.list") return { sessions: [{ id: "local", permissionMode: "ask" }] } as T;
        if (method === "session.get") return { session: { id: "local", permissionMode: "ask" } } as T;
        throw new Error(`unexpected host call: ${method}`);
      },
    }),
  });
  await bridge.agentHost.start();
  const host = createDesktopRacpHost(() => bridge, log);
  t.after(() => host.dispose());
  const { client } = route(host);
  const init = await client.connect();
  assert.equal(init.capabilities.queueResume, true);
  assert.equal(init.principal.roles.includes("approver"), false);
  const optedIn = createDesktopRacpHost(() => bridge, log, () => true);
  t.after(() => optedIn.dispose());
  const phone = route(optedIn);
  const approved = await phone.client.connect();
  assert.equal(approved.principal.roles.includes("approver"), true);
  assert.equal(approved.capabilities.relayApprovals, true);
  assert.equal(approved.capabilities.relayInputs, true);
  optedIn.dispose();
  assert.deepEqual(phone.closes, [1001]);
  assert.deepEqual(await client.request("queue/resume", { sessionId: "local" }), { released: false, queued: 0 });
  granted = false;
  await assert.rejects(client.request("queue/resume", { sessionId: "local" }), { code: "FORBIDDEN" });
});

test("an authorized controller reads a display-safe model catalog and switches an idle session's model", async (t) => {
  let session: Record<string, unknown> = {
    id: "local", title: "Local", mode: "agent", permissionMode: "ask",
    providerId: "p1", modelId: "m1", thinkingLevel: "off",
  };
  let busy = false;
  const configureCalls: unknown[] = [];
  const bridge = createAgentHostBridge({
    log, channels: IPC.invoke,
    relayScopeForPrincipal: subject => subject === "relay:account:phone" ? "a".repeat(64) : undefined,
    isSessionBusy: () => busy,
    policy: { get: () => ({ remoteMaxPermissionMode: "accept-edits", applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000 }) },
    invoke: async () => assert.fail("must not enter renderer IPC"),
    deliverPrompt: async () => assert.fail("no prompt was submitted"),
    getHost: () => ({
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "session.queueList") return { entries: [] } as T;
        if (method === "session.list") return { sessions: [session] } as T;
        if (method === "session.get") return { session } as T;
        if (method === "providers.list") return { providers: [{
          id: "p1", name: "Provider One", enabled: true, baseUrl: "https://private.example", hasSecret: true,
          models: [
            { id: "m1", alias: "One", thinkingLevels: ["off", "high"], defaultThinkingLevel: "high", contextWindow: 1_000_000 },
            { id: "m2", thinkingLevels: ["off", "low"], contextWindow: 0 },
          ],
        }] } as T;
        if (method === "session.configure") {
          configureCalls.push(params);
          session = { ...session, providerId: params?.providerId, modelId: params?.modelId, thinkingLevel: params?.thinkingLevel, ...(params?.permissionMode ? { permissionMode: params.permissionMode } : {}) };
          return { session } as T;
        }
        throw new Error(`unexpected host call: ${method}`);
      },
    }),
  });
  await bridge.agentHost.start();
  const host = createDesktopRacpHost(() => bridge, log);
  t.after(() => host.dispose());
  const { client } = route(host);
  const init = await client.connect();
  assert.equal(init.capabilities.relayModels, true);
  assert.equal(init.capabilities.relayPermissionMode, true);
  const catalog = await client.request<{ providers: unknown[] }>("model/list", {});
  assert.deepEqual(catalog.providers, [{
    id: "p1", name: "Provider One",
    models: [
      { modelId: "m1", label: "One", reasoning: true, defaultThinkingLevel: "high", thinkingLevels: ["off", "high"], contextWindow: 1_000_000 },
      { modelId: "m2", reasoning: true, thinkingLevels: ["off", "low"] },
    ],
  }]);
  assert.ok(!JSON.stringify(catalog).includes("private.example"));
  const changed = await client.request<{ session: RacpSession }>("session/configureModel", {
    sessionId: "local", providerId: "p1", modelId: "m2", thinkingLevel: "low",
  });
  assert.equal(changed.session.modelId, "m2");
  assert.equal(changed.session.thinkingLevel, "low");
  assert.deepEqual(configureCalls, [{ id: "local", mode: "agent", providerId: "p1", modelId: "m2", thinkingLevel: "low" }]);
  await assert.rejects(client.request("session/configureModel", {
    sessionId: "local", providerId: "p1", modelId: "missing",
  }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(client.request("session/configureModel", {
    sessionId: "local", providerId: "p1", modelId: "m1", permissionMode: "auto",
  }), { code: "INVALID_ARGUMENT" });
  busy = true;
  await assert.rejects(client.request("session/configureModel", {
    sessionId: "local", providerId: "p1", modelId: "m2", thinkingLevel: "low",
  }), { code: "CONFLICT" });
  const permission = await client.request<{ session: RacpSession }>("session/configurePermission", {
    sessionId: "local", permissionMode: "accept-edits",
  });
  assert.equal(permission.session.permissionMode, "accept-edits");
  assert.deepEqual(configureCalls.at(-1), { id: "local", mode: "agent", permissionMode: "accept-edits" });
  await assert.rejects(client.request("session/configurePermission", {
    sessionId: "local", permissionMode: "auto",
  }), { code: "FORBIDDEN" });
  await assert.rejects(client.request("session/configurePermission", {
    sessionId: "local", permissionMode: "ask", mode: "plan",
  }), { code: "INVALID_ARGUMENT" });
});

test("a relayManage controller creates sessions/workspaces and archives sessions without leaking Host paths", async (t) => {
  let archived = false;
  let busy = false;
  let createdPermissionMode = "ask";
  let teamEnabled = false;
  let teamRevision = 0;
  let pushedTeams = 0;
  const hostCalls: { readonly method: string; readonly params?: Record<string, unknown> }[] = [];
  const relayChanges: { readonly kind: "created" | "archived" | "team"; readonly sessionId: string }[] = [];
  const teamConfig = () => ({
    sessionId: "local", enabled: teamEnabled,
    members: [{ agent: "explorer" }], revision: teamRevision,
  });
  const sessionRecord = {
    id: "local", title: "Local", projectId: 1, projectPath: "/repo/alpha", archived: false,
    mode: "agent", permissionMode: "ask", planningState: "inactive",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const workspace = {
    id: "w1", projectPath: "/repo/alpha", name: "feature", relativePath: ".pi/worktree/feature",
    branch: "feature/x", sourceRemote: "origin", sourceBranch: "main", createdBranch: true,
    status: "active", setupStatus: "ok",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const bridge = createAgentHostBridge({
    log, channels: IPC.invoke,
    relayScopeForPrincipal: subject => subject === "relay:account:phone" ? "a".repeat(64) : undefined,
    isSessionBusy: () => busy,
    pushDelegationLaunch: async () => { pushedTeams += 1; },
    onRelaySessionChange: (change) => relayChanges.push(change),
    policy: { get: () => ({ remoteMaxPermissionMode: "ask", applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000 }) },
    invoke: async () => assert.fail("must not enter renderer IPC"),
    deliverPrompt: async () => assert.fail("no prompt was submitted"),
    getHost: () => ({
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        hostCalls.push({ method, ...(params === undefined ? {} : { params }) });
        if (method === "session.queueList") return { entries: [] } as T;
        if (method === "session.list") return { sessions: [{ ...sessionRecord, archived }] } as T;
        if (method === "session.get") {
          if (params?.id === "local") return { session: { ...sessionRecord, archived } } as T;
          if (params?.id === "created") {
            return { session: {
              ...sessionRecord, id: "created", title: "", workspaceId: "w1", workspaceName: "feature",
              mode: "plan", permissionMode: createdPermissionMode,
            } } as T;
          }
          return { session: null } as T;
        }
        if (method === "projects.list") {
          return { projects: [{ id: 1, path: "/repo/alpha", name: "Alpha" }] } as T;
        }
        if (method === "projectWorkspace.list") return { workspaces: [workspace] } as T;
        if (method === "projectWorkspace.probe") {
          return { available: true, remotes: ["origin"], defaultRemote: "origin" } as T;
        }
        if (method === "projectWorkspace.branches") {
          return {
            remote: "origin", remotes: ["origin"], branches: ["main", "feature/x"], defaultBranch: "main",
            lastUsedBranch: null, fetched: false, lastFetchedAt: null, warning: null,
          } as T;
        }
        if (method === "projectWorkspace.create") {
          return { workspace: { ...workspace, id: "w-new", name: params?.name } } as T;
        }
        if (method === "session.create") {
          return { session: { ...sessionRecord, id: "created" } } as T;
        }
        if (method === "session.configure") {
          createdPermissionMode = String(params?.permissionMode ?? "inherit");
          return { ok: true } as T;
        }
        if (method === "session.archive") {
          archived = true;
          return { session: { ...sessionRecord, archived: true } } as T;
        }
        if (method === "agents.list") return { subagents: [] } as T;
        if (method === "agents.disabledBuiltins") return { disabled: [] } as T;
        if (method === "session.team.get") return teamConfig() as T;
        if (method === "session.team.set") {
          if (params?.expectedRevision !== teamRevision) {
            throw Object.assign(new Error("stale at /repo/alpha"), { data: { errorCode: "TEAM_REVISION_STALE" } });
          }
          teamEnabled = params?.enabled === true;
          teamRevision += 1;
          return teamConfig() as T;
        }
        throw new Error(`unexpected host call: ${method}`);
      },
    }),
  });
  await bridge.agentHost.start();
  const host = createDesktopRacpHost(() => bridge, log);
  t.after(() => host.dispose());
  const { client } = route(host, peer, { relayManage: true });
  const init = await client.connect();
  assert.equal(init.capabilities.relayManage, true);
  assert.equal(init.capabilities.relayTeam, true);
  assert.equal(init.principal.roles.includes("controller"), true);

  const { projects } = await client.request<{ projects: { id: string; label: string; archived: boolean }[] }>("project/list");
  assert.deepEqual(projects, [{ id: "1", label: "Alpha", archived: false }]);
  const { workspaces } = await client.request<{ workspaces: Record<string, unknown>[] }>(
    "projectWorkspace/list", { projectId: "1" },
  );
  assert.equal(workspaces[0]?.id, "w1");
  assert.equal("projectPath" in (workspaces[0] ?? {}), false);
  assert.equal(JSON.stringify(workspaces).includes("/repo/alpha"), false);
  const { workspace: createdWorkspace } = await client.request<{ workspace: Record<string, unknown> }>(
    "projectWorkspace/create", { projectId: "1", name: "new-work", sourceBranch: "main", createBranch: true, newBranch: "feature/new" },
  );
  assert.equal(createdWorkspace.id, "w-new");
  assert.equal(JSON.stringify(createdWorkspace).includes("/repo/alpha"), false);

  const created = await client.request<{ session: RacpSession }>("session/create", {
    projectId: "1", workspaceId: "w1", mode: "plan",
  });
  assert.equal(created.session.id, "created");
  assert.equal(created.session.workspaceId, "w1");
  assert.equal(created.session.workspaceName, "feature");
  assert.equal(created.session.permissionMode, "ask");
  assert.deepEqual(hostCalls.find((call) => call.method === "session.create")?.params, {
    projectPath: "/repo/alpha", workspaceId: "w1", mode: "plan",
  });
  assert.deepEqual(hostCalls.find((call) => call.method === "session.configure")?.params, {
    id: "created", mode: "agent", permissionMode: "ask",
  });
  await assert.rejects(client.request("session/create", { projectId: "1", title: "not allowed" }), {
    code: "INVALID_ARGUMENT",
  });

  const team = await client.request<{ team: { enabled: boolean; revision: number; members: { agent: string }[] } }>(
    "session/team", { sessionId: "local" },
  );
  assert.equal(team.team.enabled, false);
  assert.equal(team.team.revision, 0);
  assert.equal(team.team.members[0]?.agent, "explorer");
  const switched = await client.request<{ team: { enabled: boolean; revision: number } }>(
    "session/configureTeam", { sessionId: "local", expectedRevision: 0, enabled: true },
  );
  assert.equal(switched.team.enabled, true);
  assert.equal(switched.team.revision, 1);
  assert.equal(pushedTeams, 1);
  await assert.rejects(
    client.request("session/configureTeam", { sessionId: "local", expectedRevision: 0, enabled: false }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "CONFLICT");
      assert.deepEqual(
        (error as { details?: { details?: unknown } }).details?.details,
        { code: "TEAM_REVISION_STALE" },
      );
      assert.equal(String((error as { message?: string }).message).includes("/repo/alpha"), false);
      return true;
    },
  );
  await assert.rejects(client.request("session/configureTeam", { sessionId: "local", expectedRevision: 1, enabled: true, members: [] }), {
    code: "INVALID_ARGUMENT",
  });

  busy = true;
  await assert.rejects(client.request("session/archive", { sessionId: "local" }), { code: "CONFLICT" });
  busy = false;
  const archivedResult = await client.request<{ session: RacpSession }>("session/archive", { sessionId: "local" });
  assert.equal(archivedResult.session.archived, true);
  const after = await client.request<{ sessions: RacpSession[] }>("session/list");
  assert.equal(after.sessions.some((entry) => entry.id === "local"), false);
  await assert.rejects(client.request("session/attach", { sessionId: "local" }), { code: "FORBIDDEN" });
  await assert.rejects(client.request("session/team", { sessionId: "local" }), { code: "FORBIDDEN" });
  assert.deepEqual(relayChanges, [
    { kind: "created", sessionId: "created" },
    { kind: "team", sessionId: "local" },
    { kind: "archived", sessionId: "local" },
  ]);

  const plain = route(host);
  const plainInit = await plain.client.connect();
  assert.equal(plainInit.capabilities.relayManage, false);
  assert.equal(plainInit.capabilities.relayTeam, false);
  await assert.rejects(plain.client.request("project/list"), { code: "FORBIDDEN" });
  await assert.rejects(plain.client.request("session/archive", { sessionId: "other" }), { code: "FORBIDDEN" });
  await assert.rejects(plain.client.request("session/team", { sessionId: "local" }), { code: "FORBIDDEN" });
});

test("concurrent routes share the desktop hub; replacing the bridge and disposing release its subscriptions", async (t) => {
  let bridge: AgentHostBridge | null = null;
  const host = createDesktopRacpHost(() => bridge, log);
  t.after(() => host.dispose());
  assert.deepEqual(route(host).closes, [1013]);
  const first = desktop();
  bridge = first.bridge;
  const phone = route(host);
  await phone.client.connect();
  await phone.client.request("events/subscribe", { scope: "session", sessionId: "local" });
  const tablet = route(host, { ...peer, deviceId: "tablet", routeId: "second" });
  await tablet.client.connect();
  assert.deepEqual(phone.closes, []);
  assert.equal(first.bridge.agentHost.hub.subscriptionCount(), 1);
  bridge = desktop().bridge;
  const next = route(host);
  await next.client.connect();
  assert.deepEqual(phone.closes, [1001]);
  assert.deepEqual(tablet.closes, [1001]);
  assert.equal(first.bridge.agentHost.hub.subscriptionCount(), 0);
  await next.client.request("events/subscribe", { scope: "session", sessionId: "local" });
  assert.equal(bridge.agentHost.hub.subscriptionCount(), 1);
  host.dispose();
  host.dispose();
  assert.deepEqual(next.closes, [1001]);
  assert.equal(bridge.agentHost.hub.subscriptionCount(), 0);
  assert.deepEqual(route(host).closes, [1001]);
});
