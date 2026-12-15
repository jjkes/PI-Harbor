/**
 * Account vault sync orchestration (detailed design §5.4, §6.8, §6.9, §6.11,
 * §7.2). Runs under `node --test` against the real `vault-sync`,
 * `dismissed-alerts` and `mapping` modules with a fake host-core and a fake
 * vault-crypto port, so the assertions cover the RPC order and the rendered
 * `AccountState` without Electron or a host-core binary.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { INITIAL_VAULT_GENERATION, createVaultSync, planVaultCreation } = await import(
  "../electron/main/account/vault-sync.ts"
);
const { createDismissedAlertsStore } = await import(
  "../electron/main/account/dismissed-alerts.ts"
);
const { toAccountState } = await import("../electron/main/account/mapping.ts");

const RELAY = { relayOrigin: "https://relay.example.com", displayName: "Home relay" };

function fakeVaultCrypto() {
  const calls = [];
  return {
    calls,
    vault: {
      async createVaultKey(input) {
        calls.push(["createVaultKey", input]);
        return { vaultId: "vault-1" };
      },
      async createWrapKey(input) {
        calls.push(["createWrapKey", input]);
        return "self-wrap-pub";
      },
      async wrapVaultKey(input) {
        calls.push(["wrapVaultKey", input]);
        return {
          wraps: input.recipients.map((recipient) => ({
            recipient: recipient.recipient,
            enc: "ZW5j",
            ct: "Y3Q",
            ctHash: "aGFzaA",
          })),
        };
      },
      async configure(input) {
        calls.push(["configure", input]);
      },
      async clear(input) {
        calls.push(["clear", input]);
      },
      async resolveRollback(input) {
        calls.push(["resolveRollback", input]);
      },
      async setCredentials(input) {
        calls.push(["setCredentials", input]);
        return { epoch: 1 };
      },
    },
  };
}

function hostRig(initialState) {
  let state = initialState;
  const hostCalls = [];
  const callHost = async (method, params) => {
    hostCalls.push([method, params]);
    if (method === "configSync.getState") return state;
    if (method === "configSync.pause") {
      state = { ...state, paused: params.paused === true };
      return {};
    }
    throw new Error(`unexpected host call ${method}`);
  };
  return { hostCalls, callHost, setState: (next) => (state = next) };
}

function rig(initialState) {
  const { calls, vault } = fakeVaultCrypto();
  const host = hostRig(initialState);
  const logs = [];
  const sync = createVaultSync({
    relayOrigin: RELAY.relayOrigin,
    vaultCrypto: vault,
    callHost: host.callHost,
    log: (entry) => logs.push(entry),
  });
  return { calls, logs, sync, hostCalls: host.hostCalls, setState: host.setState };
}

function device(deviceId, { vaultAccess = true, wrapPub = `${deviceId}-pub` } = {}) {
  return { descriptor: { deviceId, wrapPub }, vaultAccess };
}

function trustedSnapshot({ accountId = "acct-1", deviceId: self = "self", devices = [] } = {}) {
  return {
    state: "trusted",
    accountId,
    deviceId: self,
    trust: { devices: new Map(devices.map((entry) => [entry.descriptor.deviceId, entry])) },
  };
}

test("disabling vault sync pauses the active backend and refreshes the view", async () => {
  const { calls, hostCalls, sync } = rig({
    configured: true,
    paused: false,
    backend: "account",
    account: { vaultId: "vault-a", generation: 1 },
  });
  await sync.setEnabled(false, trustedSnapshot());
  assert.deepEqual(hostCalls[0], ["configSync.pause", { paused: true }]);
  assert.equal(hostCalls[1][0], "configSync.getState");
  assert.deepEqual(calls, []);
  assert.equal(sync.view().paused, true);
});

test("enabling an existing paused account vault only unpauses it", async () => {
  const { calls, hostCalls, sync } = rig({
    configured: true,
    paused: true,
    backend: "account",
    account: { vaultId: "vault-a", generation: 2 },
  });
  await sync.setEnabled(true, trustedSnapshot());
  assert.deepEqual(hostCalls[0], ["configSync.getState", undefined]);
  assert.deepEqual(hostCalls[1], ["configSync.pause", { paused: false }]);
  assert.deepEqual(calls, [], "no vault key work when the namespace already exists");
  assert.equal(sync.view().paused, false);
});

test("enabling while S3 is active switches to the account backend with the stored vault", async () => {
  const shared = rig({
    configured: true,
    paused: false,
    backend: "s3",
    account: { vaultId: "vault-a", generation: 3 },
  });
  await shared.sync.setEnabled(true, trustedSnapshot({ accountId: "acct-1", deviceId: "self" }));
  const configure = shared.calls.find(([name]) => name === "configure");
  assert.deepEqual(configure, [
    "configure",
    {
      relayOrigin: RELAY.relayOrigin,
      accountId: "acct-1",
      deviceId: "self",
      vaultId: "vault-a",
      generation: 3,
      mode: "join",
    },
  ]);
  assert.equal(shared.hostCalls.some(([method]) => method === "configSync.pause"), false);
});

test("first enable creates the vault key, wraps it for every vault recipient and configures create", async () => {
  const shared = rig({ configured: false, paused: false, backend: null });
  const snapshot = trustedSnapshot({
    devices: [
      device("self"),
      device("peer-b", { wrapPub: "peer-b-pub" }),
      device("peer-a", { wrapPub: "peer-a-pub" }),
      device("phone-c", { vaultAccess: false }),
      device("phone-d", { wrapPub: null }),
    ],
  });
  await assert.rejects(shared.sync.setEnabled(true, snapshot), (error) => {
    assert.equal(error.errorCode, "CONFIG_SYNC_UNSUPPORTED");
    return true;
  });
  assert.deepEqual(shared.calls.map(([name]) => name), [
    "createVaultKey",
    "createWrapKey",
    "wrapVaultKey",
    "configure",
  ]);
  assert.deepEqual(shared.calls[1][1], { accountId: "acct-1", deviceId: "self" });
  assert.deepEqual(shared.calls[2][1], {
    accountId: "acct-1",
    vaultId: "vault-1",
    generation: INITIAL_VAULT_GENERATION,
    recipients: [
      { recipient: "self", wrapPub: "self-wrap-pub" },
      { recipient: "peer-a", wrapPub: "peer-a-pub" },
      { recipient: "peer-b", wrapPub: "peer-b-pub" },
    ],
  });
  assert.deepEqual(shared.calls[3][1], {
    relayOrigin: RELAY.relayOrigin,
    accountId: "acct-1",
    deviceId: "self",
    vaultId: "vault-1",
    generation: INITIAL_VAULT_GENERATION,
    mode: "create",
  });
  const pending = shared.logs.find((entry) => entry.event === "account.vaultSyncWrapPending");
  assert.ok(pending, "the unsigned wrap and first vault.set gap is logged");
  assert.equal(pending.level, "warn");
  assert.equal(pending.data.wraps, 3);
});

test("enabling without a trusted account is refused before any vault call", async () => {
  const shared = rig({ configured: false, paused: false, backend: null });
  await assert.rejects(
    shared.sync.setEnabled(true, { state: "signedOut", accountId: null, deviceId: null, trust: null }),
    (error) => error.errorCode === "CONFLICT",
  );
  await assert.rejects(
    shared.sync.setEnabled(true, trustedSnapshot({ accountId: null, deviceId: null })),
    (error) => error.errorCode === "CONFLICT",
  );
  assert.deepEqual(shared.calls, []);
});

test("planVaultCreation keeps only vault recipients and adds the recovery target last", () => {
  const snapshot = trustedSnapshot({
    devices: [device("self"), device("peer-a", { wrapPub: "pa" }), device("phone", { vaultAccess: false })],
  });
  const plan = planVaultCreation({
    snapshot,
    selfWrapPub: "self-pub",
    recovery: { recipient: "recovery-k3m9x2pq7tvd", wrapPub: "recovery-pub" },
  });
  assert.deepEqual(plan.recipients, [
    { recipient: "self", wrapPub: "self-pub" },
    { recipient: "peer-a", wrapPub: "pa" },
    { recipient: "recovery-k3m9x2pq7tvd", wrapPub: "recovery-pub" },
  ]);
  assert.throws(() => planVaultCreation({ snapshot: null, selfWrapPub: "x" }), {
    errorCode: "CONFLICT",
  });
  assert.throws(() => planVaultCreation({ snapshot, selfWrapPub: "" }), { errorCode: "INTERNAL" });
});

test("resolveVaultRollback forwards the choice and refreshes the view", async () => {
  const shared = rig({
    configured: true,
    paused: false,
    backend: "account",
    account: {
      vaultId: "vault-a",
      generation: 1,
      rollback: { localRevision: "r1", remoteRevision: "r2", detectedAt: "2026-12-01T09:00:00.000Z" },
    },
  });
  await shared.sync.refresh();
  assert.ok(shared.sync.view().account.rollback);
  shared.setState({
    configured: true,
    paused: false,
    backend: "account",
    account: { vaultId: "vault-a", generation: 1 },
  });
  await shared.sync.resolveRollback("local");
  assert.deepEqual(shared.calls, [["resolveRollback", { choice: "local" }]]);
  assert.equal(shared.sync.view().account.rollback, undefined);
  const state = toAccountState({
    snapshot: null,
    relay: RELAY,
    reachable: null,
    secretProtection: "os",
    vaultSync: shared.sync.view(),
  });
  assert.equal(state.vaultSync.rollback, false);
  assert.equal(state.vaultSync.enabled, true);
  assert.equal(state.vaultSync.backend, "account");
});

test("credentials are pushed in unix seconds, re-pushed after a host restart and never logged", async () => {
  const shared = rig({
    configured: true,
    paused: false,
    backend: "account",
    account: { vaultId: "vault-a", generation: 1 },
  });
  const expiresAt = "2026-12-01T10:00:00.000Z";
  await shared.sync.credentialsChanged(
    { token: "TOKEN-MUST-STAY-SECRET", expiresAt },
    { accountId: "acct-1", deviceId: "self" },
  );
  const expected = {
    relayOrigin: RELAY.relayOrigin,
    accountId: "acct-1",
    deviceId: "self",
    accessToken: "TOKEN-MUST-STAY-SECRET",
    expiresAt: Math.floor(Date.parse(expiresAt) / 1000),
  };
  assert.deepEqual(shared.calls, [["setCredentials", expected]]);
  await shared.sync.repushCredentials();
  assert.deepEqual(shared.calls, [
    ["setCredentials", expected],
    ["setCredentials", expected],
  ]);
  assert.ok(!JSON.stringify(shared.logs).includes("TOKEN-MUST-STAY-SECRET"), "logs must not carry the token");
  assert.ok(!JSON.stringify(shared.sync.view() ?? {}).includes("TOKEN-MUST-STAY-SECRET"));
});

test("a token without a usable expiry is reported and not pushed", async () => {
  const shared = rig({ configured: false, paused: false, backend: null });
  await shared.sync.credentialsChanged(
    { token: "token", expiresAt: "not-a-date" },
    { accountId: "acct-1", deviceId: "self" },
  );
  assert.deepEqual(shared.calls, []);
  assert.ok(shared.logs.some((entry) => entry.event === "account.vaultCredentialsInvalid"));
});

test("sign-out and removal clear the account vault state with their own scope", async () => {
  const signingOut = rig({
    configured: true,
    paused: true,
    backend: "account",
    account: { vaultId: "vault-a", generation: 1 },
  });
  await signingOut.sync.credentialsChanged(
    { token: "token", expiresAt: "2026-12-01T10:00:00.000Z" },
    { accountId: "acct-1", deviceId: "self" },
  );
  signingOut.calls.length = 0;
  await signingOut.sync.signedOut();
  assert.deepEqual(signingOut.calls, [["clear", { scope: "signOut" }]]);
  // Nothing is re-pushed after sign-out.
  await signingOut.sync.repushCredentials();
  assert.equal(signingOut.calls.length, 1);

  const removed = rig({
    configured: true,
    paused: false,
    backend: "account",
    account: { vaultId: "vault-a", generation: 1 },
  });
  await removed.sync.deviceRemoved();
  assert.deepEqual(removed.calls, [["clear", { scope: "removed" }]]);
});

test("a clear failure is logged without failing the caller", async () => {
  const { vault, calls } = fakeVaultCrypto();
  vault.clear = async (input) => {
    calls.push(["clear", input]);
    throw new Error("host-core is not available");
  };
  const logs = [];
  const sync = createVaultSync({
    relayOrigin: RELAY.relayOrigin,
    vaultCrypto: vault,
    callHost: hostRig({ configured: false }).callHost,
    log: (entry) => logs.push(entry),
  });
  await sync.signedOut();
  assert.ok(logs.some((entry) => entry.event === "account.vaultClearFailed" && entry.level === "error"));
  assert.equal(calls[0][0], "clear");
});

test("dismissed alerts are written atomically and filter the mapped notices", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "account-alerts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "dismissed-alerts.v1.json");
  const store = createDismissedAlertsStore({ file });
  await store.load();
  assert.deepEqual([...store.ids()], []);
  await store.add("recovery_pending");
  await store.add("recovery_join:k3m9x2pq7tvd");
  await store.add("recovery_pending");
  assert.deepEqual([...store.ids()].sort(), ["recovery_join:k3m9x2pq7tvd", "recovery_pending"]);
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(written, {
    version: 1,
    alerts: ["recovery_pending", "recovery_join:k3m9x2pq7tvd"],
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }

  // A fresh store reads the file back, and the mapping hides exactly those ids.
  const reloaded = createDismissedAlertsStore({ file });
  await reloaded.load();
  const self = {
    descriptor: {
      deviceId: "k3m9x2pq7tvd",
      label: "MacBook",
      platform: "darwin",
      createdAt: "2026-11-30T10:00:00.000Z",
      hostId: null,
    },
    vaultAccess: true,
    via: "recovery",
    lastSignedSeq: 0,
  };
  const snapshot = {
    state: "recoveryReview",
    disabledReason: null,
    email: "owner@example.com",
    deviceId: "k3m9x2pq7tvd",
    deviceLabel: "MacBook",
    platform: "darwin",
    secretProtection: "os",
    trust: {
      devices: new Map([[self.descriptor.deviceId, self]]),
      recovery: { pending: { relayAppendedAt: "2026-12-01T00:00:00.000Z" } },
    },
  };
  const before = toAccountState({ snapshot, relay: RELAY, reachable: null, secretProtection: "os" });
  assert.equal(before.alerts.length, 2);
  const after = toAccountState({
    snapshot,
    relay: RELAY,
    reachable: null,
    secretProtection: "os",
    dismissedAlerts: reloaded.ids(),
  });
  assert.deepEqual(after.alerts, []);
});

test("an unreadable dismissed-alerts file is reported and treated as nothing dismissed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "account-alerts-bad-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "dismissed-alerts.v1.json");
  const messages = [];
  await writeFile(file, "{not json");
  const store = createDismissedAlertsStore({ file, log: (message) => messages.push(message) });
  await store.load();
  assert.deepEqual([...store.ids()], []);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes("unreadable"));
});
