import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { IPC } from "@pi-harbor/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

// Keep the actual IPC handlers, replacing Electron and the network exchange.
const exchangeModule = `data:text/javascript,${encodeURIComponent(`
  export const exchanges = [];
  export async function exchangePairingToken(input) {
    exchanges.push(input);
    return "test-device-token";
  }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export const app = {};" };
    }
    if (specifier === "../remote/racp-remote-host-client" && context.parentURL?.endsWith("/remote-host-ipc.ts")) {
      return { shortCircuit: true, url: exchangeModule };
    }
    return next(specifier, context);
  },
});
const { registerRemoteHostIpc } = await import("../electron/main/ipc/remote-host-ipc.ts");
hooks.deregister();
const { exchanges } = await import(exchangeModule);

function harness() {
  const handlers = new Map();
  const calls = [];
  const boot = {
    async addHost({ hostKey }) { calls.push(["add", hostKey]); return { hostKey }; },
    async removeHost(hostKey) { calls.push(["remove", hostKey]); },
    async bootstrapHost({ hostKey }) { calls.push(["bootstrap", hostKey]); },
  };
  registerRemoteHostIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getRemoteHostsBoot: () => boot,
    clientInfo: { name: "test", version: "1" },
  });
  const invoke = async (channel, request, router) => {
    const handler = handlers.get(channel);
    assert.equal(typeof handler, "function", `missing renderer handler: ${channel}`);
    if (router) {
      const outcome = await router.route(channel, [request]);
      if (outcome !== ROUTE_LOCAL) return outcome.value;
    }
    return handler(request);
  };
  return { calls, invoke };
}

const { createBackendRouter, ROUTE_LOCAL } = await import("../electron/main/remote/backend-router.ts");
const relaySession = "remote:relay-peer:one";
const decisions = [
  [IPC.invoke.relayPendingDecisions, { sessionId: relaySession }],
  [IPC.invoke.relayRespondApproval, { sessionId: relaySession, turnId: "turn", approvalId: "tool", decision: "deny" }],
  [IPC.invoke.relayRespondInput, { sessionId: relaySession, turnId: "turn", inputId: "ask", answers: [["yes"]] }],
];

test("registered relay decisions reject local fallback even before the router starts", async () => {
  const { invoke } = harness();
  for (const [channel, request] of decisions) {
    await assert.rejects(invoke(channel, request), { errorCode: "CAPABILITY_UNAVAILABLE" });
  }
});

test("only a connected relay can serve the registered decision channels", async () => {
  const { invoke } = harness();
  const router = createBackendRouter();
  const received = [];
  const backend = {
    handles: () => true,
    async invoke(channel, [request]) {
      received.push([channel, request]);
      return { ok: true };
    },
  };
  for (const id of [relaySession, "remote:direct:one", "remote:ssh:one"]) router.registerBackend(id, backend);
  for (const [channel, request] of decisions) {
    for (const sessionId of ["one", "native-pi:one", "remote:direct:one", "remote:ssh:one"]) {
      await assert.rejects(invoke(channel, { ...request, sessionId }, router), { errorCode: "CAPABILITY_UNAVAILABLE" });
    }
    assert.deepEqual(await invoke(channel, request, router), { ok: true });
  }
  router.unregisterBackend(relaySession);
  for (const [channel, request] of decisions) {
    await assert.rejects(invoke(channel, request, router), { errorCode: "AGENT_UNAVAILABLE" });
  }
  assert.deepEqual(received, decisions);
});

const pair = { url: "ws://localhost", pairingToken: "ppt1.test", label: "Office" };

test("direct pairing rejects explicit and synthesized relay keys before token exchange", async () => {
  const { calls, invoke } = harness();
  for (const input of [{ hostKey: " relay-device " }, { url: "ws://relay" }]) {
    await assert.rejects(invoke(IPC.invoke.remoteHostPair, { ...pair, ...input }), { errorCode: "FORBIDDEN" });
  }
  assert.deepEqual(exchanges, []);
  assert.deepEqual(calls, []);
});

test("ordinary SSH bootstrap and removal reject relay keys before dispatch", async () => {
  const { calls, invoke } = harness();
  const hostKey = " relay-device ";
  await assert.rejects(invoke(IPC.invoke.remoteHostBootstrap, { host: "box", hostKey }), { errorCode: "FORBIDDEN" });
  await assert.rejects(invoke(IPC.invoke.remoteHostRemove, { hostKey }), { errorCode: "FORBIDDEN" });
  assert.deepEqual(calls, []);
});

test("ordinary hosts can still be paired and removed", async () => {
  const { calls, invoke } = harness();
  const { host } = await invoke(IPC.invoke.remoteHostPair, pair);
  assert.equal(host.hostKey, "localhost-office");
  assert.deepEqual(await invoke(IPC.invoke.remoteHostRemove, { hostKey: host.hostKey }), { ok: true });
  assert.deepEqual(calls, [["add", host.hostKey], ["remove", host.hostKey]]);
});
