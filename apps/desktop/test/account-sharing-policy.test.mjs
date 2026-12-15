import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IPC } from "@pi-harbor/shared";
import { registerAccountIpc } from "../electron/main/ipc/account-ipc.ts";

// Keep the real IPC, controller, mapping and file store. Replace the network and Electron only.
const factory = `data:text/javascript,${encodeURIComponent(`
  export let service;
  export function install(value) { service = value; }
  export function createDesktopAccountService(options) { service.options = options; return service; }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export const safeStorage={isEncryptionAvailable:()=>true}" };
    }
    if (specifier === "./host-identity") return { shortCircuit: true, url: factory };
    if (specifier === "./mapping") return next("./mapping.ts", context);
    return next(specifier, context);
  },
});
const { createAccountController } = await import("../electron/main/account/controller.ts");
const { install } = await import(factory);
hooks.deregister();

const defaults = { ceiling: "ask", localApprovalOnly: true };
const changed = { ceiling: "auto", localApprovalOnly: false };
function policy({ sharing: { ceiling, localApprovalOnly } }) { return { ceiling, localApprovalOnly }; }

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "desktop-policy-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const events = [];
  const onWithdrawal = t.mock.fn(async () => {});
  const host = { accept: t.mock.fn(), dispose: t.mock.fn() };
  const transport = { close: t.mock.fn() };
  const snapshot = { state: "trusted", relayHostReady: true, sharingEnabled: false };
  function scope(accountId = "account", genesisHash = "chain", deviceId = "desktop") {
    const devices = new Map([[deviceId, { descriptor: { label: "Desktop" } }]]);
    Object.assign(snapshot, { accountId, genesisHash, deviceId, trust: { account: accountId, genesisHash, devices, recovery: {} } });
  }
  scope();
  let notify;
  const service = {
    getSnapshot: () => snapshot,
    connectionPaths: { snapshot: () => new Map() },
    pairing: { snapshot: () => null },
    onChange(listener) { notify = () => listener(snapshot); return () => {}; },
    async start() { notify(); service.options.acceptRelay({}, transport); },
    async signOut() { snapshot.state = "signedOut"; notify(); },
    async signIn(input) { snapshot.state = "trusted"; scope(...input); notify(); },
    async dispose() {},
  };
  install(service);
  function create() {
    const controller = createAccountController({
      dataDir, relay: { relayOrigin: "https://example.invalid", displayName: null }, platform: "darwin",
      onChange() {}, onWithdrawal,
      onSharingPolicy: (value) => events.push(value),
      syncRelayTurns: (value) => events.push(value?.accountId ?? null),
      relayHost: { available: () => true, create: () => host },
    });
    t.after(() => controller.dispose());
    const handlers = new Map();
    registerAccountIpc({ controller, registrar: {
      handleWithEvent: (channel, handle) => handlers.set(channel, handle), assertMainWindowSender() {},
    } });
    return { controller, patch: (value) => handlers.get(IPC.invoke.accountSetSharingPolicy)({}, value) };
  }
  return { ...create(), create, snapshot, events, host, service, transport, onWithdrawal, dataDir, notify: () => notify() };
}

test("policy precedes grants, persists independent patches and releases a live host only on approval changes", async (t) => {
  const { controller, patch, create, events, host, service, transport, onWithdrawal } = await fixture(t);
  await controller.start();
  assert.equal(service.options.onWithdrawal, onWithdrawal);
  assert.equal(transport.close.mock.callCount(), 1);
  assert.equal(host.accept.mock.callCount(), 0);
  assert.ok(events.indexOf("account") > events.findIndex((event) => event?.ceiling === "ask"));
  assert.deepEqual(policy(controller.getState()), defaults);
  service.options.acceptRelay({}, transport);
  assert.equal(host.accept.mock.callCount(), 1);
  const [first, second] = await Promise.all([patch({ ceiling: "auto" }), patch({ localApprovalOnly: false })]);
  assert.deepEqual(policy(first), { ...defaults, ceiling: "auto" });
  assert.deepEqual(policy(second), changed);
  assert.equal(second.sharing.enabled, false);
  assert.equal(host.dispose.mock.callCount(), 1);
  await controller.dispose();
  events.length = 0;
  const restart = create();
  await restart.controller.start();
  assert.deepEqual(policy(restart.controller.getState()), changed);
  assert.deepEqual(events.filter(Boolean).slice(0, 2), [changed, "account"]);
});

test("account, genesis and device isolate consent, including a stale patch across logout", async (t) => {
  const { controller, patch, events } = await fixture(t);
  await controller.start();
  await patch(changed);
  const stale = patch({ ceiling: "ask" });
  await controller.signOut();
  await assert.rejects(stale, { errorCode: "CONFLICT" });
  assert.deepEqual(events.slice(-2), [defaults, null]);
  await assert.rejects(patch(changed), { errorCode: "CONFLICT" });
  for (const scope of [["other"], ["account", "other"], ["account", "chain", "other"]]) {
    assert.deepEqual(policy(await controller.signIn(scope)), defaults);
  }
  assert.deepEqual(policy(await controller.signIn([])), changed);
});

test("invalid local policy cannot reopen the host or publish account grants", async (t) => {
  const { dataDir, controller, patch, create, events, service, host, transport } = await fixture(t);
  await controller.start();
  await patch(changed);
  await controller.dispose();
  const dir = join(dataDir, "account");
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  assert.notEqual(files[0], "state.v1.json");
  await writeFile(join(dir, files[0]), JSON.stringify({ ...changed, ceiling: "invalid" }));
  events.length = 0;
  const restart = create();
  await restart.controller.start();
  assert.deepEqual(policy(restart.controller.getState()), defaults);
  service.options.acceptRelay({}, transport);
  assert.equal(host.accept.mock.callCount(), 0);
  assert.equal(events.includes("account"), false);
});
