import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Replace Electron and the network-backed service only. Exercise the real controller and mapping.
const fakeFactory = `data:text/javascript,${encodeURIComponent(`
  export let service;
  export function install(value) { service = value; }
  export function createDesktopAccountService() { return service; }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export const safeStorage={isEncryptionAvailable:()=>true}" };
    }
    if (specifier === "./host-identity") return { shortCircuit: true, url: fakeFactory };
    if (specifier === "./mapping") return next("./mapping.ts", context);
    return next(specifier, context);
  },
});
const { createAccountController } = await import("../electron/main/account/controller.ts");
const { install } = await import(fakeFactory);
hooks.deregister();

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const pushes = [];
  const snapshot = { accountId: "one", deviceId: "desktop", state: "pendingPairing", trust: null };
  let notify;
  const service = {
    getSnapshot: () => snapshot,
    connectionPaths: { snapshot: () => new Map() },
    pairing: { snapshot: () => null },
    onChange(listener) { notify = () => listener(snapshot); return () => {}; },
    async start() {},
    async dispose() {},
    async signOut() { snapshot.state = "signedOut"; notify(); },
    async createControlCode() { return { code: "012345", expiresAt: new Date(9_000).toISOString() }; },
    async authorizeControlCode(code) {
      assert.equal(code, "012345");
      snapshot.authorizedControllerIds = ["phone"];
      notify();
    },
    refreshControlAuthorization: t.mock.fn(async () => {}),
  };
  install(service);
  const relayAccounts = [];
  const controller = createAccountController({
    dataDir: "/unused", relay: { relayOrigin: "https://example.invalid", displayName: null },
    platform: "darwin", onChange: (state) => pushes.push(state),
    syncRelayHosts: (account) => relayAccounts.push(account?.getSnapshot().accountId ?? null),
  });
  t.after(() => controller.dispose());
  return { controller, service, snapshot, pushes, relayAccounts, notify: () => notify() };
}

test("relay hosts follow startup and each snapshot before the renderer push", async (t) => {
  const { controller, snapshot, pushes, relayAccounts, notify } = fixture(t);
  snapshot.state = "trusted";
  await controller.start();
  assert.deepEqual(relayAccounts, ["one"]);
  snapshot.sharingEnabled = false;
  notify();
  snapshot.sharingEnabled = true;
  notify();
  assert.deepEqual(relayAccounts, ["one", "one", "one"]);
  assert.equal(pushes.length, 0);
  t.mock.timers.tick(50);
  assert.equal(pushes.length, 1);
  const disposal = controller.dispose();
  notify();
  await disposal;
  assert.deepEqual(relayAccounts, ["one", "one", "one", null]);
});

test("switch and sign-out detach immediately and suppress old relay snapshots", async (t) => {
  const { controller, service, snapshot, relayAccounts, notify } = fixture(t);
  snapshot.state = "trusted";
  await controller.start();
  const login = Promise.withResolvers();
  service.signIn = async () => {
    await login.promise;
    snapshot.accountId = "two";
    notify();
  };
  const switching = controller.signIn({ email: "two@example.test", password: "test" });
  notify();
  assert.deepEqual(relayAccounts, ["one", null]);
  login.resolve();
  await switching;
  assert.deepEqual(relayAccounts, ["one", null, "two"]);
  const signingOut = controller.signOut();
  notify();
  assert.deepEqual(relayAccounts, ["one", null, "two", null]);
  await signingOut;
  notify();
  assert.equal(relayAccounts.at(-1), null);
});

test("a superseded login cannot reopen relay hosts after sign-out", async (t) => {
  const { controller, service, snapshot, relayAccounts, notify } = fixture(t);
  const started = Promise.withResolvers();
  const login = Promise.withResolvers();
  service.signIn = async () => {
    started.resolve();
    await login.promise;
    snapshot.state = "trusted";
    notify();
  };
  const switching = controller.signIn({ email: "two@example.test", password: "test" });
  await started.promise;
  await controller.signOut();
  login.resolve();
  await switching;
  assert.deepEqual(relayAccounts, [null, null]);
});

test("a pending controller refreshes until trusted and never pushes its code", async (t) => {
  const { controller, service, snapshot, pushes, notify } = fixture(t);
  const { code } = await controller.createControlCode();
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(service.refreshControlAuthorization.mock.callCount(), 1);
  snapshot.state = "trusted";
  notify();
  const state = await controller.authorizeControlCode({ code });
  assert.deepEqual(state.authorizedControllerIds, ["phone"]);
  state.authorizedControllerIds.length = 0;
  t.mock.timers.tick(4_000);
  assert.deepEqual(pushes.at(-1).authorizedControllerIds, ["phone"]);
  assert.equal(JSON.stringify(pushes).includes(code), false);
  assert.equal(service.refreshControlAuthorization.mock.callCount(), 1);
});

for (const reason of ["dispose", "signOut", "expiry", "switch"]) {
  test(`control polling stops on ${reason}`, async (t) => {
    const { controller, service, snapshot } = fixture(t);
    await controller.createControlCode();
    if (reason === "switch") snapshot.accountId = "two";
    else if (reason === "expiry") t.mock.timers.setTime(10_000);
    else await controller[reason]();
    t.mock.timers.tick(3_000);
    assert.equal(service.refreshControlAuthorization.mock.callCount(), 0);
  });
}

test("a delayed code cannot cross sign-out", async (t) => {
  const { controller, service } = fixture(t);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  service.createControlCode = () => { started.resolve(); return delayed.promise; };
  const request = controller.createControlCode();
  await started.promise;
  await controller.signOut();
  delayed.resolve({ code: "012345", expiresAt: new Date(9_000).toISOString() });
  await assert.rejects(request, { errorCode: "CONFLICT" });
});
