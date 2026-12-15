import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { register, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IPC } from "@pi-harbor/shared";

// Real controller, policy file, grant control and AgentHost. Only replace Electron and service I/O.
const factory = `data:text/javascript,${encodeURIComponent(`
  export let service;
  export function install(value) { service = value; }
  export function createDesktopAccountService(options) { service.options = options; return service; }
`)}`;
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge, ACCOUNT_DEVICE_DELIVERY } = await import("../electron/main/agent-host-bridge.ts");

// Main's Electron composition root cannot be imported in this Node test. Guard
// its two handoffs alongside the real account/AgentHost exercise below.
test("startup forwards the registered delivery port and the account's live policy and grants", async () => {
  const main = (path) => readFile(new URL(`../electron/main/${path}`, import.meta.url), "utf8");
  const [index, startup] = await Promise.all([main("index.ts"), main("bootstrap/startup.ts")]);
  const registration = index.slice(index.indexOf("function registerIpc()"), index.indexOf("function buildIpcHandlers("));
  assert.match(registration, /policy: account\.policy/);
  assert.match(registration, /authorizeDelivery: account\.authorizeDelivery/);
  assert.match(registration, /relayScopeForPrincipal: account\.relayScopeForPrincipal/);
  assert.match(registration, /invoke: invokeIpc,\s*deliverPrompt,/);
  assert.match(startup, /createAgentHostBridge\(\{\s*\.\.\.invokeIpc,/);
  assert.match(startup, /createMcpControlController\(\{\s*invoke: invokeIpc\.invoke,/);
});

test("one desktop lifetime shares grants, withdrawal and the live account ceiling with AgentHost", async (t) => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "desktop-turn-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./host-identity") return { shortCircuit: true, url: factory };
      if (specifier === "electron") return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`
        export const app = { getPath: () => ${JSON.stringify(dir)} };
        export const safeStorage = { isEncryptionAvailable: () => true };
      `)}` };
      if (specifier === "./relay-config.generated") return {
        shortCircuit: true, url: "data:text/javascript,export const RELAY_CONFIG={relayOrigin:'https://relay.example.test',displayName:null}",
      };
      return next(specifier, context);
    },
  });
  const { createDesktopAccount } = await import("../electron/main/account/lifecycle.ts");
  const { install } = await import(factory);
  hooks.deregister();
  const subject = "relay:account:phone";
  const snapshot = {
    state: "trusted", accountId: "account", genesisHash: "chain", deviceId: "desktop",
    sharingEnabled: true, relayReachable: true, relayHostReady: true, authorizedControllerIds: ["phone"],
    head: { headHash: "head", seq: 1 },
    trust: {
      account: "account", genesisHash: "chain", headHash: "head", headSeq: 1, recovery: {},
      devices: new Map(["desktop", "phone"].map(id => [id, { descriptor: { label: id } }])),
    },
  };
  let notify;
  const service = {
    getSnapshot: () => snapshot, pairing: { snapshot: () => null }, connectionPaths: { snapshot: () => new Map() },
    onChange(fn) { notify = () => fn(snapshot); return () => {}; },
    async start() { notify(); }, async dispose() {},
    async signOut() { snapshot.state = "signedOut"; notify(); },
  };
  install(service);
  const host = { async call(method, { id }) {
    if (method === "session.queueList") return { entries: [] };
    assert.equal(method, "session.get");
    return { session: { id, permissionMode: "auto", messages: [] } };
  } };
  let bridge;
  const logs = [];
  const account = createDesktopAccount({
    logger: { app: (...args) => logs.push(args) }, getHost: () => host, getBridge: () => bridge, sendToRenderer() {},
  });
  t.after(() => account.dispose());
  const prompts = [];
  bridge = createAgentHostBridge({
    channels: IPC.invoke, getHost: () => host, log() {},
    policy: account.policy, authorizeDelivery: account.authorizeDelivery,
    relayScopeForPrincipal: account.relayScopeForPrincipal,
    invoke: async () => assert.fail("prompt cannot route through IPC"),
    async deliverPrompt(request, source) {
      prompts.push([request.permissionMode, source]);
      return { accepted: true, turnId: `turn-${prompts.length}` };
    },
  });
  await bridge.agentHost.start();
  let relayScope;
  const decision = () => account.authorizeDelivery({ principalSubject: subject, relayScope });
  assert.equal(account.relayScopeForPrincipal(subject), undefined);
  assert.equal(decision(), "defer");
  await account.start();
  assert.equal(decision(), "defer", "a restored legacy row has no trusted scope");
  relayScope = account.relayScopeForPrincipal(subject);
  assert.match(relayScope, /^[a-f0-9]{64}$/);
  assert.equal(decision(), "deliver");
  assert.equal(bridge.agentHost.policy.remoteMaxPermissionMode, "ask");
  await account.setSharingPolicy({ ceiling: "accept-edits" });
  assert.equal(bridge.agentHost.policy.remoteMaxPermissionMode, "accept-edits");
  await bridge.agentHost.startTurn({ subject, roles: ["controller"] }, {
    sessionId: "remote", input: { text: "work" }, context: { requestId: "r" },
  });
  await bridge.startPrompt({ sessionId: "desktop", content: "local" });
  assert.deepEqual(prompts, [["accept-edits", ACCOUNT_DEVICE_DELIVERY], [undefined, undefined]]);
  assert.ok(!JSON.stringify(logs).includes(relayScope));
  assert.equal(account.authorizeDelivery({ principalSubject: "ssh-owner" }), "deliver");
  const live = bridge;
  bridge = null;
  await assert.rejects(service.options.onWithdrawal(subject), /withdrawal failed/);
  assert.equal(decision(), "defer");
  assert.equal(logs.at(-1)[3].event, "account.relayTurnCleanupFailed");
  assert.ok(!JSON.stringify(logs).includes(subject));
  bridge = live;
  await service.options.onWithdrawal(subject);
  await account.signOut();
  assert.equal(decision(), "defer");
  assert.equal(bridge.agentHost.policy.remoteMaxPermissionMode, "ask");
});

test("queue admission fails before startup and after an invalid Host snapshot", async () => {
  const host = { async call(method, params) {
    if (method === "session.get") return { session: { id: params.id, permissionMode: "ask", messages: [] } };
    assert.equal(method, "session.queueList");
    assert.deepEqual(params, {});
    return {};
  } };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke, getHost: () => host, log() {},
    invoke: async () => assert.fail("unexpected IPC"),
    deliverPrompt: async () => assert.fail("unrestored work must not be delivered"),
  });
  const push = () => bridge.queue.push({ sessionId: "s", content: "pending" });
  await assert.rejects(push(), { errorCode: "AGENT_UNAVAILABLE" });
  await assert.rejects(bridge.agentHost.start(), { code: "AGENT_UNAVAILABLE", retriable: true });
  await assert.rejects(push(), { errorCode: "AGENT_UNAVAILABLE" });
  assert.deepEqual(bridge.agentHost.queueEntries("s"), []);
});
