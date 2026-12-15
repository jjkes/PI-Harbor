import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { IPC } = await import("@pi-harbor/shared");
const { createBackendRouter, makeRemoteApprovalRequestId, makeRemoteSessionId } = await import(
  "../electron/main/remote/backend-router.ts"
);
const { createRemoteHostConnection } = await import(
  "../electron/main/remote/remote-host-connection.ts"
);

const HOST_KEY = "hostA";

/** A minimal RacpClient/subscribe double. Records requests and lets tests
 * push envelopes back to whichever listener attached last. */
function fakeClient({ sessions = [], requestFailures = {} } = {}) {
  const calls = [];
  let listener = null;
  return {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      if (requestFailures[method]) throw requestFailures[method];
      if (method === "session/list") return { sessions };
      if (method === "events/subscribe") return { subscriptionId: `sub-${params.sessionId ?? "host"}`, starting: { epoch: "epoch-1", sequence: 1 }, replayComplete: true };
      if (method === "session/attach") return { snapshot: {
        session: makeSession(params.sessionId), items: [], hasMoreHistory: false,
        pendingApprovals: [], pendingInputs: [], cursor: { epoch: "epoch-1", sequence: 0 },
        revision: 1, generatedAt: "2026-09-18T10:00:00.000Z",
      } };
      return { ok: true };
    },
    subscribe: (fn) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
    // Test-only escape hatch used to inject envelopes as if from the host.
    push(envelope) {
      if (!listener) throw new Error("no listener attached");
      listener(envelope);
    },
    hasListener: () => listener !== null,
  };
}

function makeSession(id, overrides = {}) {
  return {
    id,
    title: id,
    mode: "chat",
    status: "idle",
    planningState: "inactive",
    permissionMode: "default",
    queuedTurnIds: [],
    revision: 1,
    createdAt: "2026-09-18T10:00:00.000Z",
    updatedAt: "2026-09-18T10:00:00.000Z",
    ...overrides,
  };
}

function makeEnvelope(overrides = {}) {
  return {
    eventId: "e1",
    scope: "session",
    epoch: "epoch-1",
    revision: 1,
    kind: "item.started",
    occurredAt: "2026-09-18T10:00:00.000Z",
    payload: {},
    ...overrides,
  };
}

function setup({ sessions = [], requestFailures = {}, ...options } = {}) {
  const events = [];
  const router = createBackendRouter();
  const client = fakeClient({ sessions, requestFailures });
  const conn = createRemoteHostConnection({
    hostKey: HOST_KEY,
    client,
    router,
    emit: (channel, payload) => events.push({ channel, payload }),
    newRequestId: () => "req-const",
    ...options,
  });
  return { conn, router, client, events };
}

test("open subscribes host scope, lists sessions, and registers a backend per session", async () => {
  const { conn, router, client } = setup({ sessions: [makeSession("s1"), makeSession("s2")] });
  await conn.open();
  const methods = client.calls.map((entry) => entry.method);
  // Host-scope subscribe fires BEFORE list; the create-race window is closed.
  assert.deepEqual(methods.slice(0, 2), ["events/subscribe", "session/list"]);
  assert.deepEqual(client.calls[0].params, { scope: "host" });
  const perSessionSubscribeParams = client.calls
    .filter((entry) => entry.method === "events/subscribe" && entry.params.scope === "session")
    .map((entry) => entry.params.sessionId)
    .sort();
  assert.deepEqual(perSessionSubscribeParams, ["s1", "s2"]);
  // The router now resolves both session ids to the remote backend.
  const backend = router.resolveBackend(IPC.invoke.sessionGet, [
    { id: makeRemoteSessionId(HOST_KEY, "s1") },
  ]);
  assert.ok(backend, "router must have a backend for s1");
  assert.ok(
    router.resolveBackend(IPC.invoke.sessionGet, [{ id: makeRemoteSessionId(HOST_KEY, "s2") }]),
  );
});

test("open is idempotent — a second call does not re-subscribe or re-register", async () => {
  const { conn, client } = setup({ sessions: [makeSession("s1")] });
  await conn.open();
  const first = client.calls.length;
  await conn.open();
  assert.equal(client.calls.length, first);
});

test("a session.created event registers a fresh backend and refreshes the sidebar", async () => {
  const { conn, router, client, events } = setup({ sessions: [] });
  await conn.open();
  const newRemoteId = makeRemoteSessionId(HOST_KEY, "s-new");
  client.push(
    makeEnvelope({
      scope: "host",
      kind: "session.created",
      payload: { session: { id: "s-new", title: "new" } },
    }),
  );
  assert.ok(
    router.resolveBackend(IPC.invoke.sessionGet, [{ id: newRemoteId }]),
    "s-new must have a registered backend after session.created",
  );
  const sidebarNotice = events.find(
    (event) => event.channel === IPC.event.sessionsChanged && event.payload.reason === "remote.session.created",
  );
  assert.ok(sidebarNotice, "session.created must emit a sessionsChanged notice for the sidebar");
  assert.equal(sidebarNotice.payload.selectSessionId, undefined);
});

test("a session.archived event unregisters the backend and lets the id fall through", async () => {
  const s1 = makeSession("s1");
  const { conn, router, client } = setup({ sessions: [s1] });
  await conn.open();
  const remoteId = makeRemoteSessionId(HOST_KEY, "s1");
  assert.ok(router.resolveBackend(IPC.invoke.sessionGet, [{ id: remoteId }]));
  client.push(
    makeEnvelope({
      scope: "host",
      kind: "session.archived",
      payload: { session: { id: "s1" } },
    }),
  );
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id: remoteId }]), null);
});

test("a confirmed remote session delete drops the row and refreshes the sidebar", async () => {
  const { conn, router, client, events } = setup({
    sessions: [makeSession("s1"), makeSession("s2")],
  });
  await conn.open();
  const remoteId = makeRemoteSessionId(HOST_KEY, "s1");
  assert.ok(router.resolveBackend(IPC.invoke.sessionGet, [{ id: remoteId }]));
  const outcome = await router.route(IPC.invoke.sessionDelete, [remoteId]);
  assert.deepEqual(outcome, { remote: true, value: { ok: true } });
  assert.ok(
    client.calls.some(
      (entry) => entry.method === "session/delete" && entry.params.sessionId === "s1",
    ),
    "the host must receive the delete",
  );
  // The deleted session stops being routable, and its event stream is released.
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id: remoteId }]), null);
  const notice = events.find(
    (event) =>
      event.channel === IPC.event.sessionsChanged &&
      event.payload.reason === "remote.session.deleted",
  );
  assert.ok(notice, "a confirmed delete must refresh the renderer's session list");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    client.calls.some(
      (entry) => entry.method === "events/unsubscribe" && entry.params.subscriptionId === "sub-s1",
    ),
    "the deleted session's subscription must be released",
  );
});

test("close detaches the listener and unregisters every session", async () => {
  const { conn, router, client } = setup({ sessions: [makeSession("s1"), makeSession("s2")] });
  await conn.open();
  await conn.close();
  assert.equal(client.hasListener(), false);
  assert.equal(
    router.resolveBackend(IPC.invoke.sessionGet, [{ id: makeRemoteSessionId(HOST_KEY, "s1") }]),
    null,
  );
});

test("close is idempotent and safe to call before open", async () => {
  const { conn } = setup();
  await conn.close();
  await conn.open();
  await conn.close();
  await conn.close();
});

test("session/list failure rejects open and detaches its listeners", async () => {
  const { conn, router, client } = setup({
    sessions: [makeSession("s1")],
    requestFailures: { "session/list": new Error("no route to host") },
  });
  await assert.rejects(conn.open(), /no route to host/);
  assert.equal(
    router.resolveBackend(IPC.invoke.sessionGet, [{ id: makeRemoteSessionId(HOST_KEY, "s1") }]),
    null,
  );
  assert.equal(client.hasListener(), false);
});

test("a relay viewer reads live sessions without host subscriptions, interactions or writes", async () => {
  const { conn, client, events, router } = setup({
    hostKey: "relay-hostA", sessions: [makeSession("s1")],
    confirmTerminalOpen: async () => assert.fail("a viewer must not prompt to open a terminal"),
  });
  client.capabilities = () => ({ terminal: true });
  const remoteId = makeRemoteSessionId(conn.hostKey, "s1");
  await conn.open();
  assert.deepEqual(client.calls.map(({ method }) => method), ["session/list", "session/attach", "events/subscribe"]);
  assert.deepEqual(client.calls[2].params, {
    scope: "session", sessionId: "s1", after: { epoch: "epoch-1", sequence: 0 },
  });
  const result = await router.route(IPC.invoke.sessionGet, [{ id: remoteId }]);
  assert.equal(result.value.session.id, remoteId);
  const before = client.calls.length;
  for (const [channel, input] of [
    [IPC.invoke.sessionDelete, remoteId],
    [IPC.invoke.agentPrompt, { sessionId: remoteId, content: "hello" }],
    [IPC.invoke.terminalOpen, { sessionId: remoteId }],
    [IPC.invoke.askToolResolve, { sessionId: remoteId, requestId: makeRemoteApprovalRequestId(remoteId, "q"), answers: [] }],
  ]) {
    await assert.rejects(router.route(channel, [input]), { errorCode: "CAPABILITY_UNAVAILABLE" });
  }
  assert.equal(client.calls.length, before);
  client.push(makeEnvelope({ scope: "host", kind: "session.created", payload: { session: makeSession("foreign") } }));
  client.push(makeEnvelope({ kind: "approval.requested", sessionId: "s1", sequence: 1, payload: { id: "a", kind: "tool" } }));
  client.push(makeEnvelope({ kind: "input.requested", sessionId: "s1", sequence: 2, payload: { id: "q", questions: [] } }));
  client.push(makeEnvelope({ kind: "terminal.output", sessionId: "s1", payload: { terminalId: "term", data: "output" } }));
  client.push(makeEnvelope({ kind: "item.started", sessionId: "s1", sequence: 3, payload: { event: { type: "message_start" } } }));
  client.push(makeEnvelope({ kind: "item.delta", sessionId: "s1", eventId: "nested", payload: { event: { type: "asktool_request" } } }));
  for (const [index, kind] of ["turn.queued", "queue.held", "queue.resumed"].entries()) {
    client.push(makeEnvelope({ kind, sessionId: "s1", sequence: index + 4,
      payload: { event: { type: "message_start", review: "legacy", privateField: "not for the renderer" } },
    }));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.map(({ channel }) => channel), [IPC.event.relayDecisionsChanged, IPC.event.relayDecisionsChanged, IPC.event.agentMessage]);
  for (const event of events.slice(0, 2)) assert.deepEqual(event.payload, { hostKey: conn.hostKey, sessionId: remoteId });
  assert.equal(events[2].payload.sessionId, remoteId);
  assert.equal(client.calls.some(({ method }) => method === "queue/resume"), false);
  assert.deepEqual(client.calls.at(-1), { method: "events/ack", params: { subscriptionId: "sub-s1", sequence: 6 } });
  await conn.close();
  assert.deepEqual(client.calls.at(-1), { method: "events/unsubscribe", params: { subscriptionId: "sub-s1" } });
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [remoteId]), null);
  assert.equal(client.hasListener(), false);
});

test("a relay viewer can open newly listed sessions and reconnects only to live session streams", async () => {
  const sessions = [makeSession("first")];
  const { conn, client, router } = setup({ hostKey: "relay-hostA", sessions, maxSessionSubscriptions: 1 });
  let state, reconnect;
  client.subscribeState = fn => { state = fn; return () => { state = undefined; }; };
  client.subscribeReconnect = fn => { reconnect = fn; return () => { reconnect = undefined; }; };
  const resolve = id => router.resolveBackend(IPC.invoke.sessionGet, [makeRemoteSessionId(conn.hostKey, id)]);
  await conn.open();
  sessions.push(makeSession("added"));
  await conn.ensureSession("added");
  assert.ok(resolve("added"));
  assert.deepEqual(client.calls.find(call => call.method === "events/unsubscribe")?.params, { subscriptionId: "sub-first" });
  state("disconnected");
  assert.equal(resolve("added"), null);
  assert.equal(resolve("first"), null);
  await assert.rejects(conn.ensureSession("added"), { errorCode: "HOST_DISCONNECTED" });
  sessions.shift();
  const before = client.calls.length;
  await reconnect();
  state("connected");
  assert.ok(resolve("added"));
  assert.equal(resolve("first"), null);
  assert.deepEqual(client.calls.slice(before).map(({ method }) => method), ["session/list", "session/attach", "events/subscribe"]);
  assert.ok(client.calls.filter(call => call.method === "events/subscribe").every(call => call.params.scope === "session"));
  await conn.close();
  assert.equal(state, undefined);
  assert.equal(reconnect, undefined);
  assert.equal(resolve("added"), null);
});

test("relay queue changes invalidate only a current authorized session without forwarding peer data", async () => {
  const sessions = [makeSession("one")];
  const { conn, client, events } = setup({ hostKey: "relay-hostA", sessions });
  let canQueue = true;
  client.relayHandshake = () => ({ principal: { roles: ["controller"] }, capabilities: { relayText: true, turnQueue: canQueue } });
  await conn.open();
  const payload = { sessionId: "foreign", hostKey: "other", event: { type: "message_start", privateField: "secret" } };
  const push = (kind, sequence, options = {}) => client.push(makeEnvelope({
    eventId: `q${sequence}`, kind, sequence, sessionId: "one", payload, ...options,
  }));
  push("turn.queued", 1, { scope: "host" });
  push("queue.held", 1, { sessionId: "foreign" });
  const notice = { channel: IPC.event.agentQueueChanged, payload: {
    reason: "remote.queue.changed", hostKey: conn.hostKey, sessionId: makeRemoteSessionId(conn.hostKey, "one"),
  } };
  for (const [index, kind] of ["turn.queued", "queue.held", "queue.resumed", "turn.canceled"].entries()) {
    push(kind, index + 1);
    assert.deepEqual(events.splice(0), [notice], kind);
  }
  canQueue = false;
  push("turn.canceled", 5);
  push("turn.queued", 6);
  canQueue = true;
  sessions.length = 0;
  await conn.refreshRelaySessions();
  push("queue.resumed", 7);
  await conn.close();
  assert.equal(client.hasListener(), false);
  assert.deepEqual(events, []);
  assert.equal(client.calls.some(({ method }) => method === "queue/resume"), false);
});

test("relay connections reject nested sessions and only signal session-scoped directory changes", async () => {
  const nested = ["native-pi:foreign", "remote:peer:other"];
  const { conn, router, client, events } = setup({
    hostKey: "relay-hostA", sessions: [makeSession("local"), ...nested.map(id => makeSession(id))],
  });
  await conn.open();
  for (const id of nested) {
    await assert.rejects(conn.ensureSession(id), { errorCode: "CAPABILITY_UNAVAILABLE" });
    assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [makeRemoteSessionId(conn.hostKey, id)]), null);
  }
  assert.deepEqual(client.calls.filter(call => call.method === "session/attach").map(call => call.params.sessionId), ["local"]);
  const payload = { event: { state: "awaiting_approval", proposalId: "untrusted" } };
  client.push(makeEnvelope({ kind: "session.changed", scope: "host", payload }));
  client.push(makeEnvelope({ kind: "session.changed", sessionId: "foreign", payload }));
  client.push(makeEnvelope({ kind: "session.changed", sessionId: "local", sequence: 1, payload }));
  assert.deepEqual(events, [{ channel: IPC.event.sessionsChanged, payload: { reason: "remote.session.changed", hostKey: conn.hostKey } }]);
  await conn.close();
});
