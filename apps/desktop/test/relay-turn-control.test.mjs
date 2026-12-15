import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { createRelayTurnControl } from "../electron/main/account/relay-turn-control.ts";

// Keep the real account controller, epoch checks and renderer mapping. Replace Electron and the account service.
const factory = `data:text/javascript,${encodeURIComponent(`
  let service;
  export function install(value) { service = value; }
  export function createDesktopAccountService() { return service; }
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

function trusted(accountId = "one", genesisHash = "genesis", deviceId = "desktop") {
  const devices = new Map([deviceId, "phone", "tablet", "ungranted"].map(id => [id, { descriptor: { label: id } }]));
  const head = { seq: 3, headHash: "tip" };
  return {
    state: "trusted", accountId, genesisHash, deviceId, head,
    trust: { account: accountId, genesisHash, devices, recovery: {}, everSeen: new Set(devices.keys()), headSeq: head.seq, headHash: head.headHash },
    sharingEnabled: true, authorizedControllerIds: ["phone", "tablet"], relayHostReady: true, relayReachable: true,
  };
}

async function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const snapshot = trusted();
  let notify;
  const service = {
    getSnapshot: () => snapshot,
    connectionPaths: { snapshot: () => new Map() },
    pairing: { snapshot: () => null },
    onChange(listener) { notify = () => listener(snapshot); return () => {}; },
    async start() {},
    async dispose() {},
    async signOut() { snapshot.state = "signedOut"; notify(); },
    async setSharing(enabled) { snapshot.sharingEnabled = enabled; notify(); },
    async removeDevice(id) {
      snapshot.trust.devices.delete(id);
      snapshot.authorizedControllerIds = snapshot.authorizedControllerIds.filter(item => item !== id);
      notify();
    },
  };
  install(service);
  const calls = [];
  const failures = [];
  const host = {
    async cancelQueuedByPrincipal(...args) { calls.push(["cancel", ...args]); return 1; },
    async abortRunningByPrincipal(...args) { calls.push(["abort", ...args]); return 1; },
  };
  const controller = createAccountController({
    dataDir: "/unused", relay: { relayOrigin: "https://example.invalid", displayName: null },
    platform: "darwin", onChange() {},
    syncRelayTurns: createRelayTurnControl({ getAgentHost: () => host, onFailure: (...args) => failures.push(args) }),
  });
  t.after(() => controller.dispose());
  await controller.start();
  return { controller, snapshot, service, notify, calls, host, failures };
}

const scopeFor = (genesis = "genesis", local = "desktop") =>
  createHash("sha256").update(JSON.stringify([genesis, local])).digest("hex");
const scope = scopeFor();
const disabled = account => [
  ["cancel", `relay:${account}:phone`, "host_sharing_disabled", scope],
  ["cancel", `relay:${account}:tablet`, "host_sharing_disabled", scope],
];
const removed = [
  ["cancel", "relay:one:phone", "device_removed", scope],
  ["abort", "relay:one:phone", "device_removed", scope],
];

test("sharing off and on before a renderer push cancels only queued turns, once per controller", async t => {
  const { controller, calls, notify } = await fixture(t);
  await controller.setSharing(false);
  notify();
  await controller.setSharing(true);
  assert.deepEqual(calls, disabled("one"));
});

test("same-chain removal stops only the removed controller, even after sharing was disabled", async t => {
  const { controller, calls, notify } = await fixture(t);
  await controller.setSharing(false);
  await controller.removeDevice("phone");
  notify();
  assert.deepEqual(calls, [...disabled("one"), ...removed]);
});

test("disconnect, grant refresh without removal, and shutdown are not ledger removals", async t => {
  const { controller, snapshot, calls, notify } = await fixture(t);
  Object.assign(snapshot, { relayReachable: false, relayHostReady: false, devicePresence: new Map() });
  notify();
  snapshot.authorizedControllerIds = [];
  notify();
  Object.assign(snapshot, trusted());
  notify();
  await controller.dispose();
  snapshot.state = "signedOut";
  notify();
  assert.deepEqual(calls, []);
});

test("account switch and sign-out invalidate immediately and ignore old events", async t => {
  const { controller, service, calls, snapshot, notify } = await fixture(t);
  const login = Promise.withResolvers();
  service.signIn = async () => { await login.promise; Object.assign(snapshot, trusted("two")); notify(); };
  const switching = controller.signIn({ email: "two@example.test", password: "test" });
  notify();
  assert.deepEqual(calls, disabled("one"));
  login.resolve();
  await switching;
  const signingOut = controller.signOut();
  notify();
  assert.deepEqual(calls, [...disabled("one"), ...disabled("two")]);
  await signingOut;
  assert.equal(calls.length, 4);
});

for (const next of [trusted("one", "other"), trusted("one", "genesis", "other")]) {
  test(`changing scope to ${next.genesisHash}/${next.deviceId} isolates the old queue without aborting`, async t => {
    const { snapshot, calls, notify } = await fixture(t);
    Object.assign(snapshot, next, { authorizedControllerIds: [] });
    snapshot.trust.devices.delete("phone");
    notify();
    assert.deepEqual(calls, disabled("one"));
  });
}

test("reentrant and failing cleanup neither blocks other controllers nor exposes error details", async t => {
  const { host, snapshot, calls, failures, notify } = await fixture(t);
  const cancel = host.cancelQueuedByPrincipal;
  host.cancelQueuedByPrincipal = (subject, ...args) => {
    notify();
    if (subject.endsWith(":phone")) throw new Error("private");
    return cancel(subject, ...args);
  };
  host.abortRunningByPrincipal = async () => { throw new Error("private"); };
  snapshot.trust.devices.delete("phone");
  snapshot.authorizedControllerIds = ["tablet"];
  snapshot.sharingEnabled = false;
  notify();
  await Promise.resolve();
  assert.deepEqual(calls, [disabled("one")[1]]);
  assert.deepEqual(failures, [["cancelQueuedByPrincipal", "device_removed"], ["abortRunningByPrincipal", "device_removed"]]);
});

function deliveryFixture() {
  const failures = [];
  const calls = [];
  const host = {
    kickDeferredQueues() { calls.push(["kick"]); },
    async cancelQueuedByPrincipal(...args) { calls.push(["cancel", ...args]); return 0; },
    async abortRunningByPrincipal(...args) { calls.push(["abort", ...args]); return 0; },
  };
  const sync = createRelayTurnControl({ getAgentHost: () => host, onFailure: (...args) => failures.push(args) });
  const decide = (principalSubject = "relay:one:phone", relayScope = scope) => sync.authorizeDelivery({ principalSubject, relayScope });
  return { sync, decide, host, calls, failures };
}

test("only canonical, directed, ready relay grants can deliver; only a proven removal cancels", () => {
  const { sync, decide } = deliveryFixture();
  assert.equal(decide(), "defer");
  assert.equal(decide("local"), "deliver");
  for (const change of [
    { state: "pendingPairing" }, { accountId: "other" }, { genesisHash: "other" }, { deviceId: "other" },
    { head: null }, { head: { seq: 3, headHash: "different" } }, { trust: null }, { authorizedControllerIds: [] },
    { sharingEnabled: false }, { relayHostReady: false }, { relayReachable: null }, { relayReachable: false },
  ]) {
    const check = deliveryFixture();
    check.sync({ ...trusted(), ...change });
    assert.equal(check.decide(), "defer", Object.keys(change)[0]);
    assert.equal(check.sync.relayScopeForPrincipal("relay:one:phone"), undefined);
  }
  const snapshot = trusted();
  sync(snapshot);
  assert.equal(decide(), "deliver");
  assert.equal(sync.relayScopeForPrincipal("relay:one:phone"), scope);
  assert.equal(sync.relayScopeForPrincipal("local"), undefined);
  for (const subject of ["relay:", "relay:other:phone", "relay:one:phone:x", "relay:one:phone ",
    "relay:one:desktop", "relay:one:ungranted", "relay:one:unknown"]) {
    assert.equal(decide(subject), "defer", subject);
    assert.equal(sync.relayScopeForPrincipal(subject), undefined);
  }
  snapshot.trust.devices.delete("phone");
  assert.equal(decide(), "deliver", "do not retain mutable maps from the producer");
  const restored = deliveryFixture();
  restored.sync(snapshot);
  assert.equal(restored.decide(), "cancel");
  assert.equal(restored.decide("relay:one:unknown"), "defer");
});

test("an unscoped or foreign relay row never inherits the current grant or removal", () => {
  const { sync } = deliveryFixture();
  const subject = "relay:one:phone";
  const snapshot = trusted();
  for (const removed of [false, true]) {
    if (removed) snapshot.trust.devices.delete("phone");
    sync(snapshot);
    for (const relayScope of [undefined, "", scopeFor("other"), scopeFor("genesis", "other")]) {
      assert.equal(sync.authorizeDelivery({ principalSubject: subject, relayScope }), "defer");
    }
    assert.equal(sync.authorizeDelivery({ principalSubject: subject, relayScope: scope }), removed ? "cancel" : "deliver");
  }
});

test("a pending cleanup cannot block or wake the same subject on another chain", async () => {
  const { sync, host, calls, decide } = deliveryFixture();
  const old = Promise.withResolvers();
  const subject = "relay:one:phone";
  const nextScope = scopeFor("next");
  sync(trusted());
  calls.length = 0;
  host.cancelQueuedByPrincipal = (...args) => { calls.push(args); return old.promise; };
  sync(trusted("one", "next"));
  assert.deepEqual(calls, [...disabled("one").map(call => call.slice(1)), ["kick"]]);
  assert.equal(decide(), "defer");
  assert.equal(decide(subject, nextScope), "deliver");
  assert.equal(sync.relayScopeForPrincipal(subject), nextScope);
  calls.length = 0;
  host.cancelQueuedByPrincipal = async (...args) => { calls.push(args); return 1; };
  await sync.onWithdrawal(subject);
  old.resolve(1);
  await old.promise;
  assert.deepEqual(calls, [[subject, "consent_withdrawn", nextScope], ["kick"]]);
});

test("only newly actionable snapshots wake deferred queues, not presence or repeated updates", () => {
  const { sync, calls, decide } = deliveryFixture();
  sync({ ...trusted(), relayReachable: false });
  assert.deepEqual(calls, []);
  sync(trusted());
  sync({ ...trusted(), devicePresence: new Map(), authorizedControllerIds: ["tablet", "phone"] });
  sync({ ...trusted(), relayHostReady: false });
  assert.equal(decide(), "defer");
  sync(trusted());
  sync({ ...trusted(), authorizedControllerIds: [] });
  sync(trusted());
  assert.deepEqual(calls, [["kick"], ["kick"], ["kick"]]);
});

test("withdrawal waits for durable cancellation, isolates the principal and rejects conflicts", async () => {
  const { sync, host, calls, decide } = deliveryFixture();
  sync(trusted());
  calls.length = 0;
  for (const subject of ["local", "relay:other:phone", "relay:one:phone:x", "relay:one:desktop", "relay:one:unknown"]) {
    await assert.rejects(sync.onWithdrawal(subject));
  }
  const gate = Promise.withResolvers();
  host.cancelQueuedByPrincipal = (...args) => { calls.push(args); return gate.promise; };
  let ack = false;
  const withdrawal = sync.onWithdrawal("relay:one:phone").then(() => { ack = true; });
  await assert.rejects(sync.onWithdrawal("relay:one:phone"));
  assert.equal(ack, false);
  assert.equal(decide(), "defer");
  assert.equal(decide("relay:one:tablet"), "deliver");
  assert.equal(sync.relayScopeForPrincipal("relay:one:phone"), undefined);
  assert.deepEqual(calls, [["relay:one:phone", "consent_withdrawn", scope]]);
  gate.resolve(0);
  await withdrawal;
  assert.equal(ack, true);
});

test("failed withdrawal and sharing cleanup remain fenced across reopening until durable retry", async () => {
  const { sync, host, failures, decide } = deliveryFixture();
  sync(trusted());
  const cancel = host.cancelQueuedByPrincipal;
  host.cancelQueuedByPrincipal = async () => { throw new Error("private details"); };
  await assert.rejects(sync.onWithdrawal("relay:one:phone"), error => !error.message.includes("private"));
  sync(trusted());
  assert.equal(decide(), "defer");
  sync({ ...trusted(), sharingEnabled: false });
  sync(trusted());
  await Promise.resolve();
  assert.equal(decide(), "defer");
  assert.deepEqual(failures, [["cancelQueuedByPrincipal", "consent_withdrawn"],
    ["cancelQueuedByPrincipal", "host_sharing_disabled"], ["cancelQueuedByPrincipal", "host_sharing_disabled"]]);
  host.cancelQueuedByPrincipal = cancel;
  await sync.onWithdrawal("relay:one:phone");
  assert.equal(decide(), "deliver");
  assert.equal(decide("relay:one:tablet"), "defer");
});

test("reentrant reopening and stale cancellation success cannot lift a newer failure", async () => {
  const { sync, host, decide } = deliveryFixture();
  sync(trusted());
  const old = Promise.withResolvers();
  const decisions = [];
  host.cancelQueuedByPrincipal = subject => {
    if (subject.endsWith(":phone")) {
      sync(trusted());
      decisions.push(decide(), decide("relay:one:tablet"));
    }
    return old.promise;
  };
  sync({ ...trusted(), sharingEnabled: false });
  assert.deepEqual(decisions, ["defer", "defer"]);
  host.cancelQueuedByPrincipal = async () => { throw new Error("private"); };
  sync({ ...trusted(), sharingEnabled: false });
  sync(trusted());
  await Promise.resolve();
  old.resolve(1);
  await old.promise;
  assert.equal(decide(), "defer");
});

test("reopening sharing wakes the queue only after the matching cleanup succeeds", async () => {
  const { sync, host, decide, calls } = deliveryFixture();
  const snapshot = { ...trusted(), authorizedControllerIds: ["phone"] };
  const gate = Promise.withResolvers();
  host.cancelQueuedByPrincipal = () => gate.promise;
  sync(snapshot);
  calls.length = 0;
  sync({ ...snapshot, sharingEnabled: false });
  sync(snapshot);
  assert.equal(decide(), "defer");
  assert.deepEqual(calls, []);
  gate.resolve(1);
  await gate.promise;
  assert.equal(decide(), "deliver");
  assert.deepEqual(calls, [["kick"]]);
});

test("a superseded withdrawal cannot acknowledge success after switching accounts", async () => {
  const { sync, host, decide } = deliveryFixture();
  const gate = Promise.withResolvers();
  const cancel = host.cancelQueuedByPrincipal;
  host.cancelQueuedByPrincipal = (...args) => args[1] === "consent_withdrawn" ? gate.promise : cancel(...args);
  sync(trusted());
  const pending = sync.onWithdrawal("relay:one:phone");
  sync(trusted("two"));
  gate.resolve(1);
  await assert.rejects(pending);
  assert.equal(decide(), "defer");
  assert.equal(decide("relay:two:phone"), "deliver");
});
