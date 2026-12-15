import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-harbor/shared");
const { createBackendRouter, makeRemoteSessionId } = await import("../electron/main/remote/backend-router.ts");
const { createRemoteHostConnection } = await import("../electron/main/remote/remote-host-connection.ts");
const { createRemoteSessionCatalog } = await import("../electron/main/remote/remote-session-catalog.ts");

const hostKey = "relay-peer";
const sessionId = makeRemoteSessionId(hostKey, "one");
const session = { id: "one", title: "Peer", status: "running", activeTurnId: "running" };
const denied = { errorCode: "CAPABILITY_UNAVAILABLE" };
const { agentPrompt, agentStop, agentQueuePush, agentQueueList, agentQueueResume, sessionGet } = IPC.invoke;

async function fixture(t) {
  const calls = [];
  const router = createBackendRouter();
  const handshake = {
    principal: { roles: ["viewer", "controller"] },
    capabilities: { relayText: true, relayStop: true, turnQueue: true, queueResume: true, terminal: true },
  };
  let stateChanged;
  const client = {
    relayHandshake: () => handshake,
    subscribeState(fn) { stateChanged = fn; return () => {}; },
    subscribe: () => () => {},
    async request(method, params) {
      calls.push([method, params]);
      if (method === "session/list") return { sessions: [session] };
      if (method === "session/attach") return { session, snapshot: {
        session, items: [], queuedTurns: [{ id: "next", queuePosition: 1 }], queueHeld: true,
        cursor: { epoch: "a", sequence: 0 },
      } };
      if (method === "events/subscribe") return { subscriptionId: "sub", starting: params.after };
      if (method === "events/unsubscribe" || method === "turn/stop") return {};
      if (method === "turn/start") return { accepted: true, turn: { id: "next", queuePosition: 1 } };
      if (method === "queue/resume") return { released: true, queued: 1, privateField: "not forwarded" };
      assert.fail(`unexpected request ${method}`);
    },
  };
  const connection = createRemoteHostConnection({ hostKey, client, router, emit() {}, confirmTerminalOpen: async () => false });
  t.after(() => connection.close());
  const host = { hostKey, client, connection, label: "Desktop" };
  let online = true;
  const catalog = createRemoteSessionCatalog({ getHost: () => online ? host : undefined });
  await connection.open();
  await catalog.sessions(hostKey);
  calls.length = 0;
  const invoke = async (channel, input = { sessionId }) => (await router.route(channel, [input])).value;
  return { router, calls, invoke, handshake, catalog, disconnect() { online = false; stateChanged("disconnected"); } };
}

test("relay controller opens a session, sends text, queues, lists a held queue, explicitly resumes and stops the named turn", async t => {
  assert.equal(typeof agentQueueResume, "string");
  const { catalog, invoke, calls } = await fixture(t);
  const detail = (await invoke(sessionGet, { id: sessionId })).session;
  for (const row of [detail, ...catalog.summaries()]) {
    assert.equal("activeTurnId" in row, false);
    const caps = row.capabilities;
    assert.equal(caps.canPrompt && caps.canStop && caps.canQueue && caps.canResumeQueue, true);
    assert.equal(caps.canUseTerminal || caps.canReadWorkspace || caps.canAttach, false);
  }
  const prompt = { sessionId, content: " hello ", messageId: "m1" };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await invoke(agentPrompt, prompt), { accepted: true, turnId: "next" });
    const [method, params] = calls.at(-1);
    assert.equal(method, "turn/start");
    assert.equal(params.sessionId, "one");
    assert.equal(params.admission, "reject_if_busy");
    assert.deepEqual(params.input, { text: " hello ", messageId: "m1" });
    assert.equal(params.idempotencyKey, "m1");
    assert.equal(params.context.idempotencyKey, params.idempotencyKey);
  }
  const pushed = await invoke(agentQueuePush, { sessionId, content: "later", userMessageId: "m2", idempotencyKey: "retry" });
  assert.equal(pushed.id, "next");
  assert.equal(pushed.sessionId, sessionId);
  assert.equal(calls.at(-1)[1].admission, "queue");
  assert.equal(calls.at(-1)[1].idempotencyKey, "retry");
  assert.deepEqual(calls.at(-1)[1].input, { text: "later", messageId: "m2" });
  const list = await invoke(agentQueueList);
  assert.equal(list.queueHeld, true);
  assert.equal(list.entries[0].sessionId, sessionId);
  assert.equal(calls.some(([method]) => method === "queue/resume"), false);
  assert.deepEqual(await invoke(agentQueueResume), { released: true, queued: 1 });
  assert.deepEqual(calls.at(-1), ["queue/resume", { sessionId: "one" }]);
  const { status } = await invoke(IPC.invoke.agentGetStatus);
  assert.equal(status.currentTurnId, "running");
  assert.deepEqual(await invoke(agentStop, { sessionId, turnId: status.currentTurnId }), { requested: true });
  assert.deepEqual(calls.at(-1), ["turn/stop", { sessionId: "one", turnId: "running" }]);
});

test("generic controller queue flags never authorize relay queue operations without relay text", async t => {
  const { handshake, invoke, catalog, calls } = await fixture(t);
  for (const relayText of [undefined, false, "true"]) {
    if (relayText === undefined) delete handshake.capabilities.relayText;
    else handshake.capabilities.relayText = relayText;
    const detail = (await invoke(sessionGet, { id: sessionId })).session;
    for (const row of [detail, ...catalog.summaries()]) {
      assert.equal(row.capabilities.canQueue, false);
      assert.equal(row.capabilities.canResumeQueue, false);
      assert.equal(row.capabilities.canStop, true);
    }
    calls.length = 0;
    await assert.rejects(invoke(agentQueuePush, { sessionId, content: "later" }), denied);
    await assert.rejects(invoke(agentQueueList), denied);
    await assert.rejects(invoke(agentQueueResume), denied);
    assert.deepEqual(calls, []);
  }
});

test("controller role and each live capability are mandatory; disconnect drops all routes", async t => {
  const { handshake, invoke, catalog, calls, disconnect } = await fixture(t);
  const checks = [["relayText", agentPrompt, "canPrompt"], ["relayStop", agentStop, "canStop"],
    ["turnQueue", agentQueuePush, "canQueue"], ["turnQueue", agentQueueList, "canQueue"], ["queueResume", agentQueueResume, "canResumeQueue"]];
  for (const [flag, channel, capability] of checks) {
    handshake.capabilities[flag] = "true";
    assert.equal(catalog.summaries()[0].capabilities[capability], false);
    await assert.rejects(invoke(channel), denied);
    handshake.capabilities[flag] = true;
  }
  for (const role of ["viewer", "owner"]) {
    handshake.principal.roles = [role];
    for (const [, channel] of checks) await assert.rejects(invoke(channel), denied);
  }
  handshake.principal.roles = ["controller"];
  disconnect();
  for (const [, channel, capability] of checks) {
    assert.equal(catalog.summaries()[0].capabilities[capability], false);
    await assert.rejects(invoke(channel), { errorCode: "AGENT_UNAVAILABLE" });
  }
  assert.deepEqual(calls, []);
});

test("relay controllers cannot send non-text, infer a stop, hop hosts or answer interactions", async t => {
  const { invoke, router, calls } = await fixture(t);
  const backend = router.resolveBackend(sessionGet, [sessionId]);
  for (const channel of [agentPrompt, agentQueuePush]) {
    for (const input of [{ content: "  " }, { content: 1 }, { sessionMessageId: "id" }, { attachments: [{}] }, { attachments: [] }]) {
      await assert.rejects(invoke(channel, { sessionId, content: "test", ...input }));
    }
    for (const bad of ["remote:relay-other:one", `remote:${hostKey}:remote:x:y`, `remote:${hostKey}:native-pi:z`, "local"]) {
      await assert.rejects(backend.invoke(channel, [{ sessionId: bad, id: sessionId, content: "test" }]), denied);
    }
  }
  for (const turnId of ["", "  ", undefined, 1]) await assert.rejects(invoke(agentStop, { sessionId, turnId }));
  for (const channel of [IPC.invoke.agentAbort, IPC.invoke.agentQueueRemove, IPC.invoke.toolResolvePermission,
    IPC.invoke.askToolResolve, IPC.invoke.plansResolve, IPC.invoke.sessionConfigure, IPC.invoke.terminalOpen]) {
    await assert.rejects(invoke(channel), denied);
  }
  assert.deepEqual(calls, []);
});
