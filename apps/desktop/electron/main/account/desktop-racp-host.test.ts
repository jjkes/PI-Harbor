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

function route(host: ReturnType<typeof createDesktopRacpHost>, remote = peer) {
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
