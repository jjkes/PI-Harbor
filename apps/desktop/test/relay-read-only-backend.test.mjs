import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-harbor/shared");
const { createBackendRouter, makeRemoteSessionId } = await import("../electron/main/remote/backend-router.ts");
const { createRemoteBackend } = await import("../electron/main/remote/remote-backend.ts");
const { createRemoteHostConnection } = await import("../electron/main/remote/remote-host-connection.ts");
const { createRemoteSessionCatalog } = await import("../electron/main/remote/remote-session-catalog.ts");
const { snapshotToSessionDetail } = await import("../electron/main/remote/remote-transcript.ts");

const hostKey = "relay-deviceA";
const session = { id: "one", title: "Shared", status: "running", activeTurnId: "turn", planningState: "inactive" };
const id = makeRemoteSessionId(hostKey, session.id);
const snapshot = {
  session, items: [{ id: "m", content: { text: "saved" } }],
  activeItems: [{ id: "m", content: { text: "live" } }], queuedTurns: [], hasMoreHistory: true,
};
const unavailable = { errorCode: "CAPABILITY_UNAVAILABLE" };

function fixture(key = hostKey) {
  const calls = [];
  const sessions = [session];
  const client = {
    capabilities: () => ({ terminal: true }),
    subscribe: () => () => {},
    async request(method, params) {
      calls.push([method, params]);
      if (method === "session/list") return { sessions };
      if (method === "session/attach") {
        const selected = sessions.find(row => row.id === params.sessionId);
        assert.ok(selected);
        return { session: selected, snapshot: { ...snapshot, session: selected, cursor: { epoch: "epoch", sequence: 0 } } };
      }
      if (method === "events/subscribe") return { subscriptionId: params.sessionId, starting: params.after };
      if (method === "events/unsubscribe") return {};
      assert.fail(`unexpected request: ${method}`);
    },
  };
  const backend = createRemoteBackend({ hostKey: key, client, confirmTerminalOpen: async () => assert.fail("terminal confirmation") });
  const router = createBackendRouter();
  const host = {
    hostKey: key, label: "Desktop", client,
    connection: createRemoteHostConnection({ hostKey: key, client, router, emit() {}, maxSessionSubscriptions: 1, confirmTerminalOpen: async () => false }),
  };
  const catalog = createRemoteSessionCatalog({ getHost: () => host });
  return { calls, sessions, backend, router, catalog, host };
}

function assertViewer(row, connected = true) {
  assert.equal(row.source, "remote");
  assert.equal(row.remoteHostKey, hostKey);
  assert.deepEqual(row.capabilities, {
    canPrompt: false, canStop: false, canRefresh: connected, canConfigureModel: false, canAttach: false,
    canQueue: false, canResumeQueue: false,
    canSteer: false, canEditMessages: false, canUseLocalTools: false, canUseTerminal: false, canReadWorkspace: false,
  });
}

test("relay catalog refresh binds newly visible local sessions and never restores write capabilities", async () => {
  const { sessions, host, router } = fixture();
  let online = true;
  const catalog = createRemoteSessionCatalog({ getHost: () => online ? host : undefined });
  await host.connection.open();
  sessions.splice(0, 1, { id: "remote:nested:two" }, { id: "native-pi:import" });
  assert.deepEqual(await catalog.sessions(hostKey), []);
  sessions.push(session);
  const rows = await catalog.sessions(hostKey);
  assert.deepEqual(rows.map(row => row.id), ["remote:relay-deviceA:one"]);
  assertViewer(rows[0]);
  assertViewer(catalog.summaries()[0]);
  const { value } = await router.route(IPC.invoke.sessionGet, [{ id }]);
  assertViewer(value.session);
  assert.deepEqual(value.session.messages, [{ text: "live" }]);
  assert.equal(value.session.hasMoreBefore, false);
  assertViewer(snapshotToSessionDetail(id, snapshot, true));
  online = false;
  assertViewer(catalog.summaries()[0], false);
  assert.equal(catalog.summaries()[0].readOnlyReason, "REMOTE_HOST_DISCONNECTED");
  await host.connection.close();
});

test("the first relay directory refresh reconciles the open list without rotating a watched session", async () => {
  const { sessions, host, catalog, router, calls } = fixture();
  await host.connection.open();
  const added = makeRemoteSessionId(hostKey, "added");
  sessions.push({ ...session, id: "added" });
  await catalog.sessions(hostKey);
  assert.ok(router.resolveBackend(IPC.invoke.sessionGet, [added]));
  await catalog.sessions(hostKey);
  assert.deepEqual(calls.filter(([method]) => method === "session/attach" || method.startsWith("events/"))
    .map(([method, params]) => [method, params.sessionId]), [["session/attach", "one"], ["events/subscribe", "one"]]);
  sessions.shift();
  await catalog.sessions(hostKey);
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [id]), null);
  assert.deepEqual(calls.at(-1), ["events/unsubscribe", { subscriptionId: "one" }]);
  await router.route(IPC.invoke.sessionGet, [added]);
  await catalog.sessions(hostKey);
  assert.deepEqual(calls.filter(([method]) => method === "events/subscribe").map(([, params]) => params.sessionId), ["one", "added"]);
  await host.connection.close();
});

test("relay viewers read status through attach but cannot list the queue", async () => {
  const { backend, calls } = fixture();
  const { status } = await backend.invoke(IPC.invoke.agentGetStatus, [{ sessionId: id }]);
  assert.equal(status.currentTurnId, "turn");
  await assert.rejects(backend.invoke(IPC.invoke.agentQueueList, [id]), unavailable);
  await assert.rejects(backend.invoke(IPC.invoke.agentQueueResume, [{ sessionId: id }]), unavailable);
  const { session: detail } = await backend.invoke(IPC.invoke.sessionGet, [{ id }]);
  assertViewer(detail);
  assert.equal(detail.hasMoreBefore, false);
  await assert.rejects(backend.invoke(IPC.invoke.sessionGet, [{ id, messageBefore: 10 }]), unavailable);
  assert.deepEqual(calls, Array(2).fill(["session/attach", { sessionId: "one", includeSnapshot: true }]));
});

test("relay backend and catalog deny writes, workspace reads, global calls and multi-hop locally", async () => {
  const { backend, catalog, calls } = fixture();
  for (const channel of [IPC.invoke.agentPrompt, IPC.invoke.agentStop, IPC.invoke.agentQueuePush,
    IPC.invoke.sessionDelete, IPC.invoke.sessionConfigure, IPC.invoke.terminalOpen, IPC.invoke.terminalInput,
    IPC.invoke.fsRead, IPC.invoke.fsList, IPC.invoke.workspaceDiff, IPC.invoke.toolResolvePermission, "unknown"]) {
    assert.equal(backend.handles(channel), false);
    await assert.rejects(backend.invoke(channel, [{ sessionId: id }]), unavailable);
  }
  for (const badId of ["remote:relay-other:one", `remote:${hostKey}:remote:x:two`, `remote:${hostKey}:native-pi:x`]) {
    for (const channel of [IPC.invoke.sessionGet, IPC.invoke.agentGetStatus, IPC.invoke.agentQueueList]) {
      await assert.rejects(backend.invoke(channel, [badId]), unavailable);
    }
  }
  await assert.rejects(catalog.projects(hostKey), unavailable);
  await assert.rejects(catalog.browseProjects(hostKey), unavailable);
  await assert.rejects(catalog.registerProject(hostKey, "/project"), unavailable);
  await assert.rejects(catalog.createSession({ hostKey, projectId: "project" }), unavailable);
  assert.deepEqual(calls, []);
});

test("direct and SSH hosts retain interactive capabilities", async () => {
  for (const key of ["direct", "ssh-one"]) {
    const { catalog, backend } = fixture(key);
    await catalog.sessions(key);
    const [row] = catalog.summaries();
    assert.equal(row.capabilities.canPrompt, true);
    assert.equal(row.capabilities.canStop, true);
    assert.equal(row.capabilities.canUseTerminal, true);
    assert.equal(row.capabilities.canReadWorkspace, true);
    assert.equal(backend.handles(IPC.invoke.agentPrompt), true);
  }
});
