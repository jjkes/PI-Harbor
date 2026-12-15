import type { LedgerEntry, RelayDevice } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import {
  createAccountHarness,
  foreignEntry,
  genesisFor,
  TEST_ACCOUNT,
  TEST_EMAIL,
  TEST_PASSWORD,
  testDevice,
} from "../../test/account-harness.js";
import { AccountStateError, isRelayError, type RelayError } from "./errors.js";
import type { AccountSnapshot } from "./service.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { entryHash } from "../protocol/index.js";

const SELF_SEED = 91;

function harness() {
  const device = testDevice(SELF_SEED, "Test Desktop");
  return { device, ...createAccountHarness({ identity: device }) };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

function chainOf(entries: LedgerEntry[], at = "2026-12-01T08:00:00.000Z") {
  return entries.map((entry) => ({ entry, relayAppendedAt: at }));
}

/**
 * A chain this device is on but never signed: genesis by `other`, then a
 * `device.add` for `self`. `ownSigned` is empty for `self`, which is exactly
 * what a freshly paired device sees.
 */
function chainAddingSelf(self: ReturnType<typeof testDevice>, other: ReturnType<typeof testDevice>): LedgerEntry[] {
  const genesis = genesisFor(other);
  const add = foreignEntry(other.seed, {
    account: TEST_ACCOUNT,
    seq: 1,
    prev: entryHash(genesis, nodeCrypto),
    at: "2026-12-01T08:00:00.000Z",
    signer: other.descriptor.deviceId,
    kind: "device.add",
    body: { device: self.descriptor, vaultAccess: false, via: "pairing", pairingId: "AAECAwQFBgc" },
  });
  return [genesis, add];
}

describe("AccountService sign-in decisions", () => {
  it("enters genesisPending on an empty chain", async () => {
    const { service } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    expect(service.getSnapshot().state).toBe("genesisPending");
    expect(service.getSnapshot().genesisHash).toBeNull();
    expect(service.getSnapshot().deviceId).not.toBeNull();
  });

  it("enters pendingPairing when this device is not on the chain", async () => {
    const { service, relay } = harness();
    const other = testDevice(101, "Other device");
    relay.records = chainOf([genesisFor(other)]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("pendingPairing");
  });

  it("enters trusted when this device is on the chain", async () => {
    const { service, relay, device } = harness();
    relay.records = chainOf(chainAddingSelf(device, testDevice(101, "Other device")));
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    const snapshot = service.getSnapshot();
    expect(snapshot.state).toBe("trusted");
    expect(snapshot.genesisHash).toBe(entryHash(relay.records[0]!.entry, nodeCrypto));
    expect(snapshot.head).toEqual({ seq: 1, headHash: entryHash(relay.records[1]!.entry, nodeCrypto) });
    expect(snapshot.deviceId).toBe(device.descriptor.deviceId);
    expect(snapshot.hosts).toHaveLength(1);
    expect(snapshot.hosts[0]?.hostId).toBe("host_test");
    expect(snapshot.hosts[0]?.online).toBe(false);
  });

  it("enters removed when the chain removed this device", async () => {
    const { service, relay, device } = harness();
    const other = testDevice(101, "Other device");
    const chain = chainAddingSelf(device, other);
    const remove = foreignEntry(other.seed, {
      account: TEST_ACCOUNT,
      seq: 2,
      prev: entryHash(chain[1] as LedgerEntry, nodeCrypto),
      at: "2026-12-01T08:00:00.000Z",
      signer: other.descriptor.deviceId,
      kind: "device.remove",
      body: { deviceId: device.descriptor.deviceId, reason: "test" },
    });
    relay.records = chainOf([...chain, remove]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("removed");
  });

  it("enters disabled with genesis_changed when the pinned genesis moved", async () => {
    const { service, relay } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    await service.completeGenesis({ includeRecovery: false });
    expect(service.getSnapshot().state).toBe("trusted");

    const rebuilt = testDevice(111, "Rebuilt account");
    relay.records = chainOf([genesisFor(rebuilt)]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    const snapshot = service.getSnapshot();
    expect(snapshot.state).toBe("disabled");
    expect(snapshot.disabledReason).toBe("genesis_changed");
  });

  it("enters disabled with ledger_fork when a known seq was rewritten", async () => {
    const { service, relay, device } = harness();
    const other = testDevice(101, "Other device");
    const chain = chainAddingSelf(device, other);
    relay.records = chainOf(chain);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("trusted");

    // Another valid entry takes seq 1: the history this device folded is gone.
    const rewritten = foreignEntry(other.seed, {
      account: TEST_ACCOUNT,
      seq: 1,
      prev: entryHash(chain[0] as LedgerEntry, nodeCrypto),
      at: "2026-12-01T08:00:00.000Z",
      signer: other.descriptor.deviceId,
      kind: "device.update",
      body: { deviceId: other.descriptor.deviceId, platform: "linux" },
    });
    relay.records = chainOf([chain[0] as LedgerEntry, rewritten]);

    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("disabled");
    expect(service.getSnapshot().disabledReason).toBe("ledger_fork");
  });
});

describe("AccountService genesis", () => {
  it("appends the genesis entry, pins it and becomes trusted", async () => {
    const { service, relay, store, snapshots } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    await service.completeGenesis({ includeRecovery: false });

    expect(relay.records).toHaveLength(1);
    const genesis = relay.records[0]!.entry;
    expect(genesis.kind).toBe("genesis");
    expect(genesis.seq).toBe(0);
    expect(genesis.prev).toBeNull();

    const persisted = store.peek();
    expect(persisted?.genesisHash).toBe(entryHash(genesis, nodeCrypto));
    expect(persisted?.records).toHaveLength(1);

    const latest = snapshots[snapshots.length - 1] as AccountSnapshot;
    expect(latest.state).toBe("trusted");
    expect(latest.genesisHash).toBe(entryHash(genesis, nodeCrypto));
    expect(persisted?.genesisHash).toBe(latest.genesisHash);
  });

  it("refuses to write genesis twice", async () => {
    const { service } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    await service.completeGenesis({ includeRecovery: false });
    const error = await failureOf(service.completeGenesis({ includeRecovery: false }));
    expect(error).toBeInstanceOf(AccountStateError);
  });

  it("needs a recovery key before a recovery genesis", async () => {
    const { service } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    const error = await failureOf(service.completeGenesis({ includeRecovery: true }));
    expect(isRelayError(error)).toBe(true);
    // No key was minted, so there is nothing to commit (§3.9, P-03).
    expect((error as RelayError).code).toBe("RECOVERY_KEY_INVALID");
  });
});

describe("AccountService devices", () => {
  async function trusted() {
    const rig = harness();
    rig.relay.records = chainOf(chainAddingSelf(rig.device, testDevice(101, "Other device")));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    return rig;
  }

  it("renames this device through the ledger and serialises concurrent writes", async () => {
    const { service, relay } = await trusted();
    await Promise.all([service.setDeviceLabel("First name"), service.setDeviceLabel("Second name")]);

    expect(relay.records).toHaveLength(4);
    expect(relay.records[2]!.entry.seq).toBe(2);
    expect(relay.records[3]!.entry.seq).toBe(3);
    expect(relay.records[2]!.entry.kind).toBe("device.update");
    expect(service.getSnapshot().state).toBe("trusted");
    expect(service.getSnapshot().deviceLabel).toBe("Second name");
    const self = service.trust()?.devices.get(service.getSnapshot().deviceId ?? "");
    expect(self?.descriptor.label).toBe("Second name");
  });

  it("marks the account removed when this device removes itself", async () => {
    const { service, relay, device } = await trusted();
    await service.removeDevice(device.descriptor.deviceId);
    expect(service.getSnapshot().state).toBe("removed");
    expect(relay.records).toHaveLength(3);
    expect(relay.records[2]!.entry.kind).toBe("device.remove");
  });

  it("clears a pending device through the relay", async () => {
    const { service, relay } = await trusted();
    await service.clearPendingDevice(testDevice(131, "Pending").descriptor.deviceId);
    expect(relay.requests.some((request) => request.method === "DELETE")).toBe(true);
  });

  it("reports a malformed login response as RELAY_BAD_REQUEST", async () => {
    const { service, relay } = harness();
    relay.malformedLogin = true;
    const error = await failureOf(service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD }));
    expect(isRelayError(error)).toBe(true);
    expect((error as RelayError).code).toBe("RELAY_BAD_REQUEST");
    expect((error as RelayError).marker).toBe("invalid_response");
    expect(service.getSnapshot().state).toBe("signedOut");
  });
});

describe("AccountService sign-out", () => {
  it("revokes the family, clears the tokens and keeps the device identity", async () => {
    const { service, relay, store } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    await service.completeGenesis({ includeRecovery: false });

    await service.signOut();

    expect(relay.logoutCalls).toBe(1);
    expect(service.getSnapshot().state).toBe("signedOut");
    expect(store.peek()?.tokens).toBeNull();
    expect(store.peek()?.identity).not.toBeNull();
    expect(store.peek()?.records).toHaveLength(1);
  });

  it("drops the local chain after a genesis change (P-21)", async () => {
    const { service, relay, device, store } = harness();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate-code" });
    await service.completeGenesis({ includeRecovery: false });

    relay.records = chainOf([genesisFor(testDevice(141, "Rebuilt"))]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("disabled");

    await service.signOut();
    expect(store.peek()?.genesisHash).toBeNull();
    expect(store.peek()?.records).toHaveLength(0);
    expect(store.peek()?.identity).not.toBeNull();
    expect(device.descriptor.deviceId).toBe(store.peek()?.identity?.deviceId);
  });

  it("starts signed out when nothing is stored", async () => {
    const { service } = createAccountHarness();
    await service.start();
    expect(service.getSnapshot().state).toBe("signedOut");
    expect(service.getSnapshot().deviceId).toBeNull();
  });

  it("refuses to be used after dispose", async () => {
    const { service } = harness();
    await service.dispose();
    await expect(service.start()).rejects.toBeInstanceOf(AccountStateError);
  });
});

describe("AccountService pending devices and withdrawals", () => {
  async function trusted() {
    const rig = harness();
    rig.relay.records = chainOf(chainAddingSelf(rig.device, testDevice(101, "Other device")));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    return rig;
  }

  function pendingRow(device: ReturnType<typeof testDevice>, lastSeenAt: string | null): RelayDevice {
    return {
      ...device.descriptor,
      relayState: "pending" as unknown as RelayDevice["relayState"],
      sharing: false,
      createdAt: "2026-12-01T08:05:00.000Z",
      lastSeenAt,
      clientVersion: null,
    };
  }

  it("lists relay-reported pending rows and drops a cleared one", async () => {
    const { service, relay } = await trusted();
    const pending = testDevice(131, "Pending phone");
    const unseen = testDevice(132, "Never seen");
    relay.devices.set(pending.descriptor.deviceId, pendingRow(pending, "2026-12-01T08:10:00.000Z"));
    relay.devices.set(unseen.descriptor.deviceId, pendingRow(unseen, null));

    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    const pendingRows = [...service.getSnapshot().pendingDevices].sort((left, right) =>
      left.deviceId.localeCompare(right.deviceId));
    expect(pendingRows).toEqual([
      {
        deviceId: pending.descriptor.deviceId,
        label: "Pending phone",
        platform: "test",
        createdAt: "2026-12-01T08:05:00.000Z",
        lastSeenAt: "2026-12-01T08:10:00.000Z",
      },
      {
        deviceId: unseen.descriptor.deviceId,
        label: "Never seen",
        platform: "test",
        createdAt: "2026-12-01T08:05:00.000Z",
        lastSeenAt: null,
      },
    ].sort((left, right) => left.deviceId.localeCompare(right.deviceId)));

    await service.clearPendingDevice(pending.descriptor.deviceId);
    expect(service.getSnapshot().pendingDevices.map((row) => row.deviceId)).toEqual([
      unseen.descriptor.deviceId,
    ]);
  });

  it("keeps the last pending rows when the relay list cannot be read", async () => {
    const { service, relay } = await trusted();
    const pending = testDevice(131, "Pending phone");
    relay.devices.set(pending.descriptor.deviceId, pendingRow(pending, null));
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().pendingDevices).toHaveLength(1);

    // A row that breaks the response schema makes the read fail; the chain
    // refresh must still succeed and the last known row must stay.
    relay.devices.set(pending.descriptor.deviceId, {
      ...pendingRow(pending, null),
      label: "x".repeat(65),
    });
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().state).toBe("trusted");
    expect(service.getSnapshot().pendingDevices.map((row) => row.deviceId)).toEqual([
      pending.descriptor.deviceId,
    ]);
  });

  it("reports an undelivered withdrawal after sharing is switched off", async () => {
    const { service, clock } = await trusted();
    const peer = testDevice(101, "Other device").descriptor.deviceId;
    await service.setSharing(true);
    expect(service.getSnapshot().withdrawals).toEqual([]);

    await service.setSharing(false);
    expect(service.getSnapshot().withdrawals).toMatchObject([
      {
        targetDeviceId: peer,
        reason: "sharing_disabled",
        createdAt: clock.iso(),
        attempts: 0,
      },
    ]);

    // Signing out keeps the withdrawal for P-20: the target has not acked it.
    await service.signOut();
    expect(service.getSnapshot().state).toBe("signedOut");
    expect(service.getSnapshot().withdrawals.map((item) => item.targetDeviceId)).toEqual([peer]);
  });
});
