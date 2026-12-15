import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-harbor/shared");
const { createBackendRouter, makeRemoteSessionId } = await import("../electron/main/remote/backend-router.ts");
const { createRemoteHostConnection } = await import("../electron/main/remote/remote-host-connection.ts");
const { createRemoteBackend } = await import("../electron/main/remote/remote-backend.ts");
const { relayPendingDecisions: pending, relayRespondApproval: approve, relayRespondInput: answer } = IPC.invoke;
const hostKey = "relay-peer";
const sessionId = makeRemoteSessionId(hostKey, "one");
const turnId = "current";
const approval = { sessionId, turnId, approvalId: "permission", decision: "allow-once" };
const input = { sessionId, turnId, inputId: "ask", answers: [["A", "B"], null, ["custom"]] };
const denied = { errorCode: "CAPABILITY_UNAVAILABLE" };

async function fixture(t) {
  for (const channel of [pending, approve, answer, IPC.event.relayDecisionsChanged]) assert.equal(typeof channel, "string");
  const calls = [];
  const emitted = [];
  const router = createBackendRouter();
  const handshake = {
    principal: { roles: ["viewer", "approver"] },
    capabilities: { relayApprovals: true, relayInputs: true, approvals: true },
  };
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const session = { id: "one", title: "Peer", status: "waiting_permission", activeTurnId: turnId };
  const base = { sessionId: "one", turnId, expiresAt, privateField: "not forwarded" };
  const tool = { ...base, id: "permission", kind: "tool", summary: "Patch?", revision: 1, allowedDecisions: ["allow-once", "allow-session", "deny"] };
  const ask = { ...base, id: "ask", questions: [
    { id: "q1", question: "Which?", options: ["A", "B"], multiSelect: true, privateField: "not forwarded" },
    { id: "q2", question: "Skip?", options: [], multiSelect: false },
    { id: "q3", question: "Other?", options: [], multiSelect: false },
  ] };
  const snapshot = { session, pendingApprovals: [tool], pendingInputs: [ask], cursor: { epoch: "a", sequence: 0 } };
  let stateChanged;
  let receive;
  const client = {
    relayHandshake: () => handshake,
    subscribeState(fn) { stateChanged = fn; return () => {}; },
    subscribe(fn) { receive = fn; return () => {}; },
    async request(method, params) {
      calls.push([method, params]);
      if (method === "session/list") return { sessions: [session] };
      if (method === "session/attach") return { session, snapshot };
      if (method === "events/subscribe") return { subscriptionId: "sub", starting: params.after };
      if (method === "events/unsubscribe" || method === "events/ack") return {};
      if (method === "approval/respond") return { approvalId: params.approvalId, status: "resolved", decision: params.decision, revision: 2, alreadyResolved: false };
      if (method === "input/respond") return { inputId: params.inputId, status: "resolved" };
      assert.fail(`unexpected method: ${method}`);
    },
  };
  const connection = createRemoteHostConnection({ hostKey, client, router, emit: (...args) => emitted.push(args),
    newRequestId: () => "fresh-id", confirmTerminalOpen: async () => false });
  t.after(() => connection.close());
  await connection.open();
  calls.length = 0;
  const invoke = async (channel, req = { sessionId }) => (await router.route(channel, [req])).value;
  const writes = () => calls.filter(([method]) => method.endsWith("/respond"));
  return { router, client, invoke, calls, writes, handshake, snapshot, tool, ask, emitted, receive, disconnect: () => stateChanged("disconnected") };
}

test("relay viewer sees scoped, filtered pending decisions; generic roles or capabilities never authorize a response", async t => {
  const { invoke, handshake, calls, snapshot, tool, ask } = await fixture(t);
  handshake.principal.roles = ["viewer", "controller", "owner"];
  snapshot.pendingApprovals.push({ ...tool, id: "foreign", sessionId: "other" }, { ...tool, id: "old", turnId: "previous" });
  snapshot.pendingInputs.push({ ...ask, id: "expired", expiresAt: "2000-01-01T00:00:00Z" }, { ...ask, id: "wrong", sessionId: "other" });
  const read = await invoke(pending);
  assert.equal(read.sessionId, sessionId);
  assert.equal(read.canApprove || read.canAnswer, false);
  assert.deepEqual(read.approvals.map(row => row.id), [tool.id]);
  assert.deepEqual(read.inputs.map(row => row.id), [ask.id]);
  assert.doesNotMatch(JSON.stringify(read), /privateField|allow-session/);
  assert.deepEqual(calls, [["session/attach", { sessionId: "one", includeSnapshot: true }]]);
  await assert.rejects(invoke(approve, approval), denied);
  await assert.rejects(invoke(answer, input), denied);
  handshake.principal.roles = ["approver"];
  for (const flag of [undefined, false, "true"]) {
    handshake.capabilities.relayInputs = true;
    handshake.capabilities.relayApprovals = flag;
    assert.equal((await invoke(pending)).canAnswer, true);
    await assert.rejects(invoke(approve, approval), denied);
    handshake.capabilities.relayApprovals = true;
    handshake.capabilities.relayInputs = flag;
    assert.equal((await invoke(pending)).canApprove, true);
    await assert.rejects(invoke(answer, input), denied);
  }
});

test("relay approval and positional input use exactly the active Host target and a fresh request context", async t => {
  const { invoke, writes, tool, snapshot } = await fixture(t);
  const read = await invoke(pending);
  assert.equal(read.canApprove && read.canAnswer, true);
  assert.deepEqual(read.approvals[0].allowedDecisions, ["allow-once", "deny"]);
  for (const [kind, decision] of [["tool", "allow-once"], ["tool", "deny"], ["plan", "reject"], ["goal", "reject"]]) {
    const approvalId = `${kind}-${decision}`;
    const contract = kind === "tool" ? {} : { allowedPermissionModes: ["ask"], allowedDecisions: ["approve", "reject"] };
    snapshot.pendingApprovals = [{ ...tool, kind, id: approvalId, allowedDecisions: [decision], ...contract }];
    if (kind !== "tool") {
      assert.deepEqual((await invoke(pending)).approvals[0].allowedDecisions, ["reject"]);
      await assert.rejects(invoke(approve, { ...approval, approvalId, decision: "approve" }), denied);
    }
    assert.deepEqual(await invoke(approve, { ...approval, approvalId, decision }), { ok: true });
    assert.deepEqual(writes().at(-1), ["approval/respond", { sessionId: "one", turnId, approvalId, decision, context: { requestId: "fresh-id" } }]);
  }
  assert.deepEqual(await invoke(answer, input), { ok: true });
  assert.deepEqual(writes().at(-1), ["input/respond", { sessionId: "one", turnId, inputId: "ask", answers: input.answers, context: { requestId: "fresh-id" } }]);
});

test("stale or ambiguous targets, undeclared decisions, mode escalation and malformed answers never write", async t => {
  const { invoke, writes, snapshot, tool, ask } = await fixture(t);
  for (const patch of [{ decision: "allow-session" }, { decision: "approve" }, { permissionMode: "default" },
    { context: {} }, { turnId: "old" }, { approvalId: "other" }]) await assert.rejects(invoke(approve, { ...approval, ...patch }));
  for (const answers of [[], [null, null], [["C"], null, null], [["A", "A"], null, null], [[], null, null],
    [null, ["A", "B"], null], [null, null, [5]], [null, null, [" "]]]) {
    await assert.rejects(invoke(answer, { ...input, answers }));
  }
  for (const patch of [{ sessionId: "other" }, { expiresAt: "invalid" }, { turnId: "stale" }, { expiresAt: "2001-01-01T00:00:00Z" }]) {
    snapshot.pendingApprovals = [{ ...tool, ...patch }];
    snapshot.pendingInputs = [{ ...ask, ...patch }];
    await assert.rejects(invoke(approve, approval));
    await assert.rejects(invoke(answer, input));
  }
  snapshot.pendingApprovals = [tool, tool];
  snapshot.pendingInputs = [ask, ask];
  await assert.rejects(invoke(approve, approval));
  await assert.rejects(invoke(answer, input));
  snapshot.pendingApprovals = [{ ...tool, allowedDecisions: ["deny"] }];
  await assert.rejects(invoke(approve, approval));
  assert.deepEqual(writes(), []);
});

test("relay-only IPC never falls through to local, paired, nested or offline targets", async t => {
  const { invoke, router, client, calls, disconnect } = await fixture(t);
  for (const key of ["direct", "ssh-one"]) {
    const backend = createRemoteBackend({ hostKey: key, client, confirmTerminalOpen: async () => false });
    router.registerBackend(makeRemoteSessionId(key, "one"), backend);
    for (const channel of [pending, approve, answer]) assert.equal(backend.handles(channel), false);
  }
  for (const channel of [pending, approve, answer]) {
    for (const bad of ["one", "native-pi:one", "remote:direct:one", "remote:ssh-one:one", "remote:relay-peer:remote:other:one", "remote:relay-peer:native-pi:one"]) {
      await assert.rejects(invoke(channel, { sessionId: bad }));
    }
    await assert.rejects(invoke(channel, { id: sessionId }));
  }
  for (const channel of [IPC.invoke.askToolResolve, IPC.invoke.toolResolvePermission, IPC.invoke.plansResolve]) await assert.rejects(invoke(channel), denied);
  disconnect();
  await assert.rejects(invoke(answer, input), { errorCode: "AGENT_UNAVAILABLE" });
  assert.deepEqual(calls, []);
});

test("relay decision events only invalidate a watched session without leaking the peer payload", async t => {
  const { emitted, receive, disconnect } = await fixture(t);
  const signal = { scope: "session", sessionId: "one", subscriptionId: "sub", payload: { privateField: "not forwarded" } };
  let sequence = 0;
  for (const kind of ["approval.requested", "approval.resolved", "input.requested", "input.resolved"]) {
    receive({ ...signal, kind, epoch: "a", sequence: ++sequence });
  }
  receive({ ...signal, kind: "input.requested", sessionId: "other", epoch: "a", sequence: ++sequence });
  assert.deepEqual(emitted, Array(4).fill([IPC.event.relayDecisionsChanged, { hostKey, sessionId }]));
  disconnect();
  receive({ ...signal, kind: "approval.requested", epoch: "a", sequence: ++sequence });
  assert.equal(emitted.filter(([channel]) => channel === IPC.event.relayDecisionsChanged).length, 4);
});

test("no late writes after disconnect or loss of permission during revalidation, no duplicate submissions", async t => {
  const { invoke, writes, handshake, disconnect } = await fixture(t);
  const stale = invoke(approve, approval);
  handshake.capabilities.relayApprovals = false;
  await assert.rejects(stale);
  assert.deepEqual(writes(), []);
  const first = invoke(answer, input);
  const duplicate = invoke(answer, input);
  await Promise.all([first, assert.rejects(duplicate)]);
  assert.equal(writes().length, 1);
  handshake.capabilities.relayApprovals = true;
  const late = invoke(approve, approval);
  disconnect();
  await assert.rejects(late);
  assert.equal(writes().length, 1);
});
