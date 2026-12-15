import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import("../electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC } = await import("@pi-harbor/shared");
const { RuntimePortError } = await import("@pi-harbor/agent-host");

// Exercise the internal delivery port independently of RACP authorization.
const accountDevice = { subject: "relay:account:phone", roles: ["controller"] };
const input = (text) => ({ sessionId: "s", input: { text }, context: { requestId: "r" } });

const trustedScope = "a".repeat(64);
async function fixture({
  authorizeDelivery,
  relayScopeForPrincipal = subject => authorizeDelivery && subject === accountDevice.subject ? trustedScope : undefined,
  beginError, mode = "ask", deliveryMode = mode, restored = [], activeTurns = new Map(),
  resolveOrigin, failOrigin = false,
} = {}) {
  const origins = [];
  const pushes = [];
  const settlements = [];
  const changes = [];
  const handlers = new Map();
  const begins = [];
  const messages = [];
  const prompts = [];
  let commandLookups = 0;
  const viewing = [];
  const cuts = [];
  const aborts = [];
  const stops = [];
  let currentMode = mode;
  const host = {
    async call(method, params) {
      switch (method) {
        case "settings.get": return {};
        case "session.get": {
          const permissionMode = currentMode;
          currentMode = deliveryMode;
          return { session: { id: "s", permissionMode, messages: [] } };
        }
        case "session.queueList": return { entries: restored };
        case "session.queuePush":
          pushes.push(params);
          return { entry: { ...params, position: pushes.length, createdAt: "2026-09-18T10:00:00.000Z" } };
        case "session.queueClaim": return { deliveryToken: "private-claim" };
        case "session.queueSettle": settlements.push(params); return { settled: true };
        case "session.truncateFrom":
          cuts.push(params);
          return { revision: { rootUserId: "root", revisionCount: 2, activeRevision: 1 } };
        case "session.queueRemove": return { removed: true };
        case "session.beginTurn":
          begins.push(params);
          if (beginError) throw beginError;
          return { turnId: "turn" };
        case "session.appendMessage": messages.push(params.message); return {};
        case "session.setTurnOrigin":
          if (failOrigin) throw new Error("host rejected the origin");
          origins.push(params);
          return { ok: true };
        default: assert.fail(`Unexpected host call: ${method}`);
      }
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    invoke: (channel, args) => {
      assert.notEqual(channel, IPC.invoke.agentPrompt, "runtime delivery must not re-enter admission");
      return handlers.get(channel)(...args);
    },
    deliverPrompt: (...args) => deliverPrompt(...args),
    authorizeDelivery,
    relayScopeForPrincipal,
    resolveOrigin,
    onQueueChange: event => changes.push(event),
    log() {},
  });
  const deliverPrompt = registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      clearProjectInstructionRoot() {}, clearVendorAuthBindings() {},
      setProjectInstructionRoot() {},
      async call(method, params) {
        if (method === "agent.steeringContext") return { supportsVision: false };
        if (method === "agent.abort") { aborts.push(params); return { aborted: true }; }
        if (method === "agent.stop") { stops.push(params); return { requested: true }; }
        if (method === "agent.disposeSession") return {};
        prompts.push(params);
        return { accepted: true, turnId: "turn" };
      },
    }),
    getAgentHostBridge: () => bridge,
    logger: { app() {} },
    recordTurnStart() {}, emitAgentEvent() {}, setNotificationViewingSessionId(id) { viewing.push(id); },
    agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {}, lockAbortReason() {},
    async finishTurn() {}, persistenceOutbox: { async flush() {} },
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    isTurnDispatchable: () => true,
    activeTurns, activeTurnUsages: new Map(), completionNoticeTurns: new Set(),
    acquireSessionOperation: async () => () => {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "s", provider: { modelConfig: { input: ["text"] } } },
    }),
    optionalWorkspaceRoot: async () => null,
    composerCommandService: { async buildComposerCommands() { commandLookups++; return []; } },
    loadComposerTemplatesCached: async () => [],
  });
  await bridge.agentHost.start();
  return {
    bridge, agentHost: bridge.agentHost, handlers, begins, origins, messages, prompts, viewing, cuts, aborts, stops, pushes, settlements, changes,
    commandLookups: () => commandLookups,
  };
}

for (const text of ["/mcp:docs inspect", "/skill:review please"]) {
  test(`account-device delivery pins even a matching mode and keeps ${text} literal`, async () => {
    const f = await fixture({ authorizeDelivery: () => "deliver" });
    await f.agentHost.startTurn(accountDevice, input(text));
    assert.equal(f.begins[0].permissionCeiling, "ask");
    assert.equal(f.messages[0].content, text);
    assert.equal(f.messages[0].command, undefined);
    assert.equal(f.prompts[0].content, text);
    assert.equal(f.prompts[0].mcpServerIds, undefined);
    assert.equal(f.commandLookups(), 0);
  });
}

test("account-device port clamps both ceilings against the current session without widening", async () => {
  for (const [mode, effectivePermissionMode, permissionCeiling, expected] of [
    ["ask", "auto", "accept-edits", "ask"],
    ["auto", "auto", "accept-edits", "accept-edits"],
    ["auto", "ask", "auto", "ask"],
    ["auto", "accept-edits", undefined, "accept-edits"],
  ]) {
    const f = await fixture({ mode });
    await f.agentHost.runtime.prompt({
      principal: accountDevice, sessionId: "s", content: "hi", effectivePermissionMode, permissionCeiling,
    });
    assert.equal(f.begins[0].permissionCeiling, expected);
    assert.equal(f.prompts[0].permissionMode, expected);
  }
});

test("a session tightened while acquiring the operation lock clamps both the durable turn and sidecar", async () => {
  const f = await fixture({ mode: "auto", deliveryMode: "ask" });
  await f.agentHost.runtime.prompt({
    principal: accountDevice, sessionId: "s", content: "hi", effectivePermissionMode: "auto",
  });
  assert.equal(f.begins[0].permissionCeiling, "ask");
  assert.equal(f.prompts[0].permissionMode, "ask");
});

test("account-device steering also keeps local MCP text literal", async () => {
  const f = await fixture();
  const content = "/mcp:docs inspect";
  const result = await f.agentHost.runtime.steer({ principal: accountDevice, sessionId: "s", turnId: "turn", content });
  assert.equal(result.accepted, true);
  assert.equal(f.prompts[0].content, content);
  assert.equal(f.commandLookups(), 0);
});

test("renderer-provided origin fields and IPC arguments cannot impersonate Main delivery", async () => {
  const f = await fixture();
  const forged = { principal: accountDevice, accountDevice: true, remote: true, permissionCeiling: "auto" };
  await assert.rejects(f.handlers.get(IPC.invoke.agentPrompt)({
    sessionId: "s", content: "/mcp:docs inspect", ...forged,
  }, forged), { errorCode: "COMPOSER_MCP_UNAVAILABLE" });
  assert.equal(f.begins.length, 0);
  await f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "local", ...forged }, "account-device");
  assert.equal(f.begins[0].permissionCeiling, undefined);
});

test("busy is identified by stable error codes only, retaining the original RPC error", async () => {
  for (const props of [{ errorCode: "AGENT_BUSY" }, { code: -32000, data: { errorCode: "AGENT_BUSY" } }]) {
    const beginError = Object.freeze(Object.assign(new Error("busy"), props));
    const f = await fixture({ beginError });
    await assert.rejects(f.agentHost.startTurn(DESKTOP_PRINCIPAL, input("hi")), (error) =>
      error.code === "AGENT_BUSY" && error.cause === beginError && error.message === beginError.message);
  }
  // Every Main error code reaches the port as `code`, with the original RPC
  // error preserved as the cause; Agent Host never reads `errorCode` itself.
  const beginError = Object.assign(new Error("AGENT_BUSY"), { errorCode: "OTHER" });
  const f = await fixture({ beginError });
  await assert.rejects(f.agentHost.startTurn(DESKTOP_PRINCIPAL, input("hi")), (error) =>
    error instanceof RuntimePortError && error.code === "OTHER"
      && error.cause === beginError && error.message === beginError.message);
});

test("queue admission rejects new relay turns without a trusted scope or with a malformed subject", async () => {
  for (const [subject, options] of [
    [accountDevice.subject, {}],
    ["relay:malformed", { relayScopeForPrincipal: () => trustedScope, authorizeDelivery: () => "deliver" }],
  ]) {
    const denied = await fixture(options);
    await assert.rejects(denied.agentHost.enqueueTurn({ ...accountDevice, subject }, input("wait")),
      { code: "FORBIDDEN" }, subject);
    assert.equal(denied.pushes.length, 0);
    assert.equal(denied.agentHost.queueEntries("s").length, 0);
    assert.equal(denied.begins.length, 0);
    assert.equal(denied.messages.length, 0);
    assert.equal(denied.prompts.length, 0);
  }
});

test("queue delivery pins the authorized relay ceiling without affecting desktop, direct or SSH turns", async () => {
  const allowed = await fixture({ authorizeDelivery: record =>
    record.principalSubject === accountDevice.subject && record.relayScope === trustedScope ? "deliver" : "defer" });
  await allowed.agentHost.enqueueTurn(accountDevice, input("approved"));
  assert.equal(allowed.pushes[0].relayScope, trustedScope);
  assert.equal(allowed.begins[0].permissionCeiling, "ask");
  assert.deepEqual(allowed.prompts.map(p => p.content), ["approved"]);
  for (const principal of [DESKTOP_PRINCIPAL, { ...DESKTOP_PRINCIPAL, subject: "direct-owner" },
    { ...DESKTOP_PRINCIPAL, subject: "ssh-owner" }]) {
    const f = await fixture();
    await f.agentHost.enqueueTurn(principal, input("local"));
    assert.equal(f.pushes[0].relayScope, undefined);
    assert.equal(f.begins[0].permissionCeiling, undefined);
    assert.deepEqual(f.prompts.map(p => p.content), ["local"]);
  }
});

test("renderer starts exactly one desktop turn, keeps voice and message identity, and refuses a second send", async () => {
  const f = await fixture();
  const send = f.handlers.get(IPC.invoke.agentPrompt);
  const voiceOrigin = { callId: "call", operationId: "work" };
  const messageId = "1100ac06-59da-4fe8-98e9-1aaf77543981";
  const result = await send({ sessionId: "s", content: "now", messageId, voiceOrigin, viewingSessionId: "s" });
  assert.deepEqual(result, { accepted: true, turnId: "turn" });
  assert.equal(f.agentHost.getTurn(result.turnId).admission, "reject_if_busy");
  assert.equal(f.messages[0].id, messageId);
  assert.deepEqual(f.messages[0].voiceOrigin, voiceOrigin);
  assert.equal(f.prompts[0].userMessageId, messageId);
  await assert.rejects(send({ sessionId: "s", content: "busy" }), { errorCode: "AGENT_BUSY" });
  assert.equal(f.agentHost.queueEntries("s").length, 0);
  assert.equal(f.begins.length, 1);
  assert.equal(f.prompts.length, 1);
});

test("a racing queued delivery cannot be bypassed by an immediate renderer prompt", async () => {
  const f = await fixture({ authorizeDelivery: () => "deliver" });
  const queued = f.agentHost.enqueueTurn(accountDevice, input("queued"));
  const renderer = f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "immediate" });
  await Promise.all([queued, assert.rejects(renderer, { errorCode: "AGENT_BUSY" })]);
  assert.equal(f.pushes[0].relayScope, trustedScope);
  assert.deepEqual(f.settlements, [{ id: f.pushes[0].id, deliveryToken: "private-claim", outcome: "complete" }]);
  assert.doesNotMatch(JSON.stringify([f.changes, f.begins, f.prompts]), /relayScope|deliveryToken|private-claim/);
  assert.deepEqual(f.prompts.map(p => p.content), ["queued"]);
  assert.equal(f.agentHost.queueEntries("s").length, 0);
  assert.equal(f.begins.length, 1);
});

test("the host ignores caller-supplied relay scope and delivery token", async () => {
  const forged = { relayScope: "b".repeat(64), deliveryToken: "untrusted" };
  const f = await fixture({ authorizeDelivery: () => "defer" });
  await f.agentHost.enqueueTurn({ ...accountDevice, ...forged }, { ...input("queued"), ...forged });
  assert.equal(f.pushes[0].relayScope, trustedScope);
  assert.equal(f.pushes[0].deliveryToken, undefined);
  assert.doesNotMatch(JSON.stringify(f.changes), /relayScope|deliveryToken/);
});

test("a host busy error survives both runtime and renderer adapters", async () => {
  const beginError = Object.assign(new Error("busy"), { code: -32000, data: { errorCode: "AGENT_BUSY" } });
  const f = await fixture({ beginError });
  await assert.rejects(f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "retry" }), {
    errorCode: "AGENT_BUSY",
  });
  assert.equal(f.messages.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("only the admitted renderer prompt applies its edit and notification snapshot", async () => {
  const f = await fixture();
  const send = f.handlers.get(IPC.invoke.agentPrompt);
  const first = send({ sessionId: "s", content: "edit", truncateFromMessageId: "old", viewingSessionId: "s" });
  const second = send({ sessionId: "s", content: "late", truncateBefore: 0, viewingSessionId: null });
  await Promise.all([first, assert.rejects(second, { errorCode: "AGENT_BUSY" })]);
  assert.deepEqual(f.cuts, [{ sessionId: "s", fromMessageId: "old" }]);
  assert.deepEqual(f.viewing, ["s"]);
  assert.equal(f.messages[0].revisionRootId, "root");
  assert.equal(f.messages[0].revisionCount, 2);
});

test("an immediate abort waits for desktop admission and targets the admitted turn", async () => {
  const f = await fixture();
  const send = f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "start" });
  const stop = f.handlers.get(IPC.invoke.agentAbort)({ sessionId: "s" });
  await Promise.all([send, stop]);
  assert.deepEqual(f.aborts, [{ sessionId: "s", turnId: "turn" }]);
});

test("desktop admission does not normalize invalid collaboration input into a user prompt", async () => {
  const f = await fixture();
  const send = f.handlers.get(IPC.invoke.agentPrompt);
  for (const fields of [{ sessionMessageId: "" }, { sessionMessageId: "row", messageId: "" },
    { sessionMessageId: "row", attachments: [] }]) {
    await assert.rejects(send({ sessionId: "s", content: "ignored", ...fields }), { errorCode: "INVALID_ARGUMENT" });
  }
  assert.equal(f.begins.length, 0);
});

test("local queue IPC surfaces held and review state without exposing private delivery fields", async () => {
  const row = { sessionId: "s", principal: accountDevice.subject, inputHash: "hash", content: "pending",
    permissionMode: "ask", createdAt: "2026-09-18T10:00:00.000Z" };
  const f = await fixture({ restored: [
    { ...row, id: "claimed", position: 1, relayScope: trustedScope, deliveryToken: "private-claim" },
    { ...row, id: "old", position: 2 },
  ] });
  const list = () => f.handlers.get(IPC.invoke.agentQueueList)({ sessionId: "s" });
  const initial = await list();
  assert.equal(initial.queueHeld, true);
  assert.deepEqual(initial.entries.map(entry => entry.review), ["unresolved", "legacy"]);
  const resume = f.handlers.get(IPC.invoke.agentQueueResume);
  assert.deepEqual(await resume({ sessionId: "s" }), { released: true, queued: 2 });
  assert.equal((await list()).queueHeld, false);
  assert.equal(f.prompts.length, 0);
  const dismiss = f.handlers.get(IPC.invoke.agentQueueDismissReviewed);
  await assert.rejects(dismiss({ sessionId: "s", turnId: "claimed", kind: "legacy" }));
  for (const [turnId, kind] of [["claimed", "unresolved"], ["old", "legacy"]]) {
    assert.deepEqual(await dismiss({ sessionId: "s", turnId, kind }), { ok: true });
  }
  assert.deepEqual((await list()).entries, []);
  assert.doesNotMatch(JSON.stringify([initial, f.changes]), /relayScope|deliveryToken|private-claim|relay:account/);
});

test("local queue IPC rejects native, remote and malformed recovery requests before Host access", async () => {
  const { handlers } = await fixture();
  for (const channel of [IPC.invoke.agentQueueResume, IPC.invoke.agentQueueDismissReviewed]) {
    const invoke = handlers.get(channel);
    for (const sessionId of ["remote:peer:s", "remote:", "native-pi:s", "", null]) {
      await assert.rejects(invoke({ sessionId, turnId: "id", kind: "legacy" }), /remote|native|invalid/i);
    }
  }
  await assert.rejects(handlers.get(IPC.invoke.agentQueueDismissReviewed)({ sessionId: "s", turnId: "id", kind: "other" }),
    { errorCode: "INVALID_ARGUMENT" });
});

test("a stale Host abort cannot interrupt a replacement turn while waiting for Main's operation lock", async () => {
  const activeTurns = new Map([["s", "old"]]);
  const f = await fixture({ activeTurns });
  const abort = f.agentHost.runtime.abort("s", "old");
  activeTurns.set("s", "new");
  await abort;
  assert.deepEqual(f.aborts, []);
  f.bridge.ingest({ sessionId: "s", turnId: "new", ts: 1, event: { type: "agent_start" } });
  f.bridge.ingest({ sessionId: "s", turnId: "new", ts: 2, event: { type: "agent_end", messageIds: [] } });
  assert.equal(f.agentHost.getTurn("new").status, "completed");
  assert.deepEqual(await f.agentHost.runtime.stop("s", "old"), { requested: false });
  assert.equal(f.prompts.length, 0);
});

test("relay stop forwards only the matching active turn through Main to the sidecar", async () => {
  const f = await fixture({ authorizeDelivery: () => "deliver" });
  await f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "local" });
  await f.agentHost.stopTurn(accountDevice, "turn");
  assert.deepEqual(f.stops, [{ sessionId: "s", turnId: "turn" }]);
  assert.deepEqual(f.aborts, []);
});

test("relay stop targets the runtime alias of a dequeued turn and rejects a stale Main target", async () => {
  const activeTurns = new Map();
  const f = await fixture({ authorizeDelivery: () => "deliver", activeTurns });
  const { turn } = await f.agentHost.enqueueTurn(accountDevice, input("queued"));
  assert.equal(turn.status, "running");
  assert.notEqual(turn.id, "turn");
  assert.equal((await f.agentHost.stopTurn(accountDevice, turn.id)).id, turn.id);
  assert.deepEqual(f.stops, [{ sessionId: "s", turnId: "turn" }]);
  activeTurns.set("s", "replacement");
  await assert.rejects(f.agentHost.stopTurn(accountDevice, turn.id), { code: "CONFLICT" });
  assert.equal(f.stops.length, 1);
  assert.deepEqual(f.aborts, []);
});

test("a missing runtime stop target never falls back to the active session", async () => {
  const f = await fixture();
  await f.handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "local" });
  assert.deepEqual(await f.agentHost.runtime.stop("s"), { requested: false });
  assert.deepEqual(f.stops, []);
});

test("a remote turn persists its signed-ledger origin while local turns never do (HP-12)", async () => {
  const origin = { deviceId: "phone", label: "Pixel 8" };
  const f = await fixture({
    authorizeDelivery: () => "deliver",
    resolveOrigin: subject => (subject === accountDevice.subject ? origin : undefined),
  });
  const remote = await f.agentHost.startTurn(accountDevice, input("from the phone"));
  assert.deepEqual(remote.turn.origin, origin);
  assert.deepEqual(f.origins, [{ turnId: "turn", origin }]);
  f.bridge.endTurn("s", "turn", "completed");
  const local = await f.agentHost.startTurn(DESKTOP_PRINCIPAL, { sessionId: "s", input: { text: "local" }, context: { requestId: "r2" } });
  assert.equal(local.turn.origin, undefined);
  assert.equal(f.origins.length, 1);
});

test("an origin that cannot be persisted never fails an admitted remote turn", async () => {
  const f = await fixture({
    authorizeDelivery: () => "deliver",
    resolveOrigin: subject => (subject === accountDevice.subject ? { deviceId: "phone", label: "Pixel 8" } : undefined),
    failOrigin: true,
  });
  const remote = await f.agentHost.startTurn(accountDevice, input("from the phone"));
  assert.equal(remote.accepted, true);
  assert.deepEqual(remote.turn.origin, { deviceId: "phone", label: "Pixel 8" });
  assert.equal(f.prompts.length, 1);
});
