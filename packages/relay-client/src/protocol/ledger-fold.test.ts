import { describe, expect, it } from "vitest";
import type { LedgerRecord } from "@pi-harbor/shared/relay";
import {
  ACCOUNT,
  asDevice,
  asRecovery,
  BASE_TIME,
  genesis,
  identity,
  nextEntry,
  record,
  recovery,
  timePlus,
} from "../../test/ledger-fixtures.js";
import {
  applyRecord as applyRecordWithCrypto,
  entryHash as entryHashWithCrypto,
  type FoldOptions,
  type FoldResult,
  foldLedger as foldLedgerWithCrypto,
  RECOVERY_PENDING_MS,
  recoveryAt,
  type TrustState,
} from "./ledger-fold.js";
import { nodeCrypto } from "./node-crypto.js";

/*
 * The core now takes the platform's crypto port explicitly (detailed design
 * §3.3). These wrappers keep the cases below about ledger rules rather than
 * about passing `nodeCrypto` at every call.
 */
const foldLedger = (records: readonly LedgerRecord[], opts: Omit<FoldOptions, "crypto"> = {}): FoldResult =>
  foldLedgerWithCrypto(records, { ...opts, crypto: nodeCrypto });
const applyRecord = (
  state: TrustState | null,
  next: LedgerRecord,
  opts: Omit<FoldOptions, "crypto"> = {},
): FoldResult => applyRecordWithCrypto(state, next, { ...opts, crypto: nodeCrypto });
const entryHash = (entry: Parameters<typeof entryHashWithCrypto>[0]): string => entryHashWithCrypto(entry, nodeCrypto);

const PAIRING_ID = "AAAAAAAAAAA";

function ok(result: FoldResult): TrustState {
  if (!result.ok) throw new Error(`expected a valid ledger, got ${result.code}/${result.reason} at ${result.seq}`);
  return result.state;
}

function reason(result: FoldResult): string {
  if (result.ok) throw new Error("expected the record to be rejected");
  return result.reason;
}

function addDevice(state: TrustState, owner: ReturnType<typeof identity>, device: ReturnType<typeof identity>, vaultAccess = false) {
  return nextEntry(state, asDevice(owner), "device.add", {
    device: device.descriptor,
    vaultAccess,
    via: "pairing",
    pairingId: PAIRING_ID,
  });
}

describe("foldLedger", () => {
  it("folds a valid chain and tracks devices, vault and last signatures", () => {
    const a = identity(1, "A");
    const b = identity(2, "B");
    const first = genesis(a);
    let current = ok(foldLedger([record(first)]));
    const second = addDevice(current, a, b);
    current = ok(applyRecord(current, record(second)));
    const third = nextEntry(current, asDevice(b), "device.update", {
      deviceId: b.deviceId,
      label: "B renamed",
    });
    current = ok(applyRecord(current, record(third)));
    const fourth = nextEntry(current, asDevice(a), "vault.set", { vaultId: "vault-1", generation: 1 });
    current = ok(applyRecord(current, record(fourth)));
    const fifth = nextEntry(current, asDevice(a), "device.remove", {
      deviceId: b.deviceId,
      reason: "lost",
    });
    const records = [record(first), record(second), record(third), record(fourth), record(fifth)];
    const state = ok(foldLedger(records, { pinnedGenesisHash: entryHash(first) }));
    expect(state.account).toBe(ACCOUNT);
    expect(state.headSeq).toBe(4);
    expect(state.headHash).toBe(entryHash(fifth));
    expect(state.devices.has(a.deviceId)).toBe(true);
    expect(state.devices.has(b.deviceId)).toBe(false);
    expect(state.everSeen.has(b.deviceId)).toBe(true);
    expect(state.vault).toEqual({ vaultId: "vault-1", generation: 1, setBy: a.deviceId, seq: 3 });
    expect(state.devices.get(a.deviceId)?.lastSignedSeq).toBe(4);
    expect(state.devices.get(a.deviceId)?.descriptor.label).toBe("A");
  });

  it("rejects a forged signature, a sequence gap, a bad previous hash and another account", () => {
    const a = identity(3);
    const b = identity(4);
    const first = genesis(a);
    const forged = {
      ...first,
      body: { ...first.body, device: { ...first.body.device, label: "forged" } },
    };
    expect(reason(applyRecord(null, record({ ...first, prev: entryHash(first) })))).toBe("genesis_required");
    expect(reason(applyRecord(null, record(forged)))).toBe("invalid_signature");
    const state = ok(foldLedger([record(first)]));
    const next = addDevice(state, a, b);
    expect(reason(applyRecord(state, record({ ...next, seq: next.seq + 1 })))).toBe("sequence_mismatch");
    expect(reason(applyRecord(state, record({ ...next, prev: entryHash(next) })))).toBe("previous_hash_mismatch");
    expect(reason(applyRecord(state, record({ ...next, account: "OTk5OTk5OTk5OTk5OTk5OQ" })))).toBe("account_mismatch");
  });

  it("rejects unknown signers, removed signers and re-adding a removed identity", () => {
    const a = identity(5);
    const b = identity(6);
    const outsider = identity(7);
    const first = genesis(a);
    const afterFirst = ok(foldLedger([record(first)]));
    const add = addDevice(afterFirst, a, b);
    const afterAdd = ok(applyRecord(afterFirst, record(add)));
    const remove = nextEntry(afterAdd, asDevice(a), "device.remove", { deviceId: b.deviceId, reason: "lost" });
    const afterRemove = ok(applyRecord(afterAdd, record(remove)));

    const outsiderWrite = nextEntry(afterFirst, asDevice(outsider), "device.update", {
      deviceId: a.deviceId,
      label: "not allowed",
    });
    expect(reason(applyRecord(afterFirst, record(outsiderWrite)))).toBe("unknown_signer");
    const removedWrite = nextEntry(afterRemove, asDevice(b), "device.update", { deviceId: b.deviceId, label: "ghost" });
    expect(reason(applyRecord(afterRemove, record(removedWrite)))).toBe("unknown_signer");
    const readd = addDevice(afterRemove, a, b);
    expect(reason(applyRecord(afterRemove, record(readd)))).toBe("device_already_seen");
  });

  it("rejects a different genesis when a hash is pinned", () => {
    const first = genesis(identity(8));
    const other = genesis(identity(9));
    expect(reason(foldLedger([record(first)], { pinnedGenesisHash: entryHash(other) }))).toBe("genesis_mismatch");
    expect(ok(foldLedger([record(first)], { pinnedGenesisHash: entryHash(first) })).genesisHash).toBe(entryHash(first));
  });

  it("rejects two different entries at the same sequence", () => {
    const a = identity(10);
    const first = genesis(a);
    const state = ok(foldLedger([record(first)]));
    const left = nextEntry(state, asDevice(a), "device.update", { deviceId: a.deviceId, label: "left" });
    const right = nextEntry(state, asDevice(a), "device.update", { deviceId: a.deviceId, label: "right" });
    expect(entryHash(left)).not.toBe(entryHash(right));
    expect(reason(foldLedger([record(first), record(left), record(right)]))).toBe("sequence_mismatch");
  });

  it("rejects malformed records, invalid timestamps and oversized entries", () => {
    const a = identity(11);
    const first = genesis(a);
    const withExtra = { ...record(first), unexpected: true } as unknown as LedgerRecord;
    expect(reason(applyRecord(null, withExtra))).toBe("invalid_record");

    const state = ok(foldLedger([record(first)]));
    const update = nextEntry(state, asDevice(a), "device.update", { deviceId: a.deviceId, label: "ok" });
    expect(reason(applyRecord(state, record(update, "2026-02-30T00:00:00.000Z")))).toBe("invalid_timestamp");
    const huge = nextEntry(state, asDevice(a), "device.remove", { deviceId: a.deviceId, reason: "x".repeat(9000) });
    expect(reason(applyRecord(state, record(huge)))).toBe("entry_too_large");
  });

  it("does not mutate the previous state when applying a record", () => {
    const a = identity(12);
    const b = identity(13);
    const before = ok(foldLedger([record(genesis(a))]));
    const after = ok(applyRecord(before, record(addDevice(before, a, b))));
    expect(before.headSeq).toBe(0);
    expect(before.devices.size).toBe(1);
    expect(after.devices.size).toBe(2);
  });
});

describe("ledger signer permissions", () => {
  it("requires vault access to grant vault access or set a vault", () => {
    const a = identity(20);
    const b = identity(21);
    const c = identity(22);
    let state = ok(foldLedger([record(genesis(a))]));
    state = ok(applyRecord(state, record(addDevice(state, a, b, false))));
    const forbiddenGrant = nextEntry(state, asDevice(b), "device.add", {
      device: c.descriptor,
      vaultAccess: true,
      via: "pairing",
    });
    expect(reason(applyRecord(state, record(forbiddenGrant)))).toBe("vault_access_required");
    const forbiddenVault = nextEntry(state, asDevice(b), "vault.set", { vaultId: "v", generation: 1 });
    expect(reason(applyRecord(state, record(forbiddenVault)))).toBe("vault_access_required");
    const allowed = nextEntry(state, asDevice(a), "device.update", { deviceId: b.deviceId, vaultAccess: true });
    state = ok(applyRecord(state, record(allowed)));
    const grant = nextEntry(state, asDevice(b), "device.add", { device: c.descriptor, vaultAccess: true, via: "pairing" });
    state = ok(applyRecord(state, record(grant)));
    expect(state.devices.get(c.deviceId)?.vaultAccess).toBe(true);
  });

  it("allows only the device itself to change its label or platform", () => {
    const a = identity(23);
    const b = identity(24);
    let state = ok(foldLedger([record(genesis(a))]));
    state = ok(applyRecord(state, record(addDevice(state, a, b))));
    const byOther = nextEntry(state, asDevice(a), "device.update", { deviceId: b.deviceId, label: "wrong" });
    expect(reason(applyRecord(state, record(byOther)))).toBe("signer_not_allowed");
    const bySelf = nextEntry(state, asDevice(b), "device.update", { deviceId: b.deviceId, platform: "macOS" });
    state = ok(applyRecord(state, record(bySelf)));
    expect(state.devices.get(b.deviceId)?.descriptor.platform).toBe("macOS");
  });

  it("requires increasing vault generations and rejects a recovery signer for vault.set", () => {
    const a = identity(25);
    const r = recovery(90);
    let state = ok(foldLedger([record(genesis(a, r))]));
    const first = nextEntry(state, asDevice(a), "vault.set", { vaultId: "v", generation: 2 });
    state = ok(applyRecord(state, record(first)));
    const same = nextEntry(state, asDevice(a), "vault.set", { vaultId: "v", generation: 2 });
    expect(reason(applyRecord(state, record(same)))).toBe("generation_not_increasing");
    const byRecovery = nextEntry(state, asRecovery(r), "vault.set", { vaultId: "v", generation: 3 });
    expect(reason(applyRecord(state, record(byRecovery)))).toBe("vault_access_required");
  });

  it("rejects removing an unknown device and mismatched add via/signer combinations", () => {
    const a = identity(26);
    const b = identity(27);
    const r = recovery(91);
    const state = ok(foldLedger([record(genesis(a, r))]));
    const unknown = nextEntry(state, asDevice(a), "device.remove", { deviceId: b.deviceId, reason: "unknown" });
    expect(reason(applyRecord(state, record(unknown)))).toBe("unknown_device");
    const recoveryViaPairing = nextEntry(state, asRecovery(r), "device.add", {
      device: b.descriptor,
      vaultAccess: true,
      via: "pairing",
    });
    expect(reason(applyRecord(state, record(recoveryViaPairing)))).toBe("signer_not_allowed");
    const deviceViaRecovery = nextEntry(state, asDevice(a), "device.add", {
      device: b.descriptor,
      vaultAccess: true,
      via: "recovery",
    });
    expect(reason(applyRecord(state, record(deviceViaRecovery)))).toBe("signer_not_allowed");
  });
});

describe("recovery keys", () => {
  it("requires a valid new-key co-signature in genesis and activates it immediately", () => {
    const a = identity(30);
    const r = recovery(92);
    const valid = genesis(a, r);
    const state = ok(foldLedger([record(valid)]));
    expect(state.recovery.active).toEqual(r.descriptor);
    const b = identity(31);
    const add = nextEntry(state, asRecovery(r), "device.add", { device: b.descriptor, vaultAccess: true, via: "recovery" });
    expect(ok(applyRecord(state, record(add))).devices.has(b.deviceId)).toBe(true);

    const missing = genesis(a, { seed: r.seed, descriptor: r.descriptor });
    const withoutCosig = { ...missing, cosig: undefined };
    expect(reason(applyRecord(null, record(withoutCosig)))).toBe("missing_recovery_new_cosignature");
    const wrong = genesis(a, recovery(93));
    const wrongCosig = { ...wrong, cosig: { recoveryNew: valid.cosig?.recoveryNew ?? "" } };
    expect(reason(applyRecord(null, record(wrongCosig)))).toBe("invalid_recovery_new_cosignature");
  });

  it("enforces the 72-hour waiting period when there is no active key", () => {
    const a = identity(32);
    const b = identity(33);
    const r = recovery(94);
    let state = ok(foldLedger([record(genesis(a))]));
    const set = nextEntry(state, asDevice(a), "recovery.set", { recovery: r.descriptor }, { cosignNew: r });
    state = ok(applyRecord(state, record(set, BASE_TIME)));
    expect(state.recovery.pending?.descriptor).toEqual(r.descriptor);
    expect(recoveryAt(state, BASE_TIME)).toBeNull();
    expect(recoveryAt(state, timePlus(RECOVERY_PENDING_MS - 1))).toBeNull();
    expect(recoveryAt(state, timePlus(RECOVERY_PENDING_MS))).toEqual(r.descriptor);

    const add = nextEntry(state, asRecovery(r), "device.add", { device: b.descriptor, vaultAccess: true, via: "recovery" });
    expect(reason(applyRecord(state, record(add, timePlus(RECOVERY_PENDING_MS - 1))))).toBe("recovery_not_active");
    state = ok(applyRecord(state, record(add, timePlus(RECOVERY_PENDING_MS))));
    expect(state.devices.get(b.deviceId)?.via).toBe("recovery");
  });

  it("cancels a pending key when its signer is removed or a later set supersedes it", () => {
    const a = identity(34);
    const b = identity(35);
    const firstRecovery = recovery(95);
    const secondRecovery = recovery(96);
    let state = ok(foldLedger([record(genesis(a))]));
    const firstSet = nextEntry(state, asDevice(a), "recovery.set", { recovery: firstRecovery.descriptor }, { cosignNew: firstRecovery });
    state = ok(applyRecord(state, record(firstSet, BASE_TIME)));
    const secondSet = nextEntry(state, asDevice(a), "recovery.set", { recovery: secondRecovery.descriptor }, { cosignNew: secondRecovery });
    state = ok(applyRecord(state, record(secondSet, timePlus(1000))));
    expect(state.recovery.pending?.descriptor).toEqual(secondRecovery.descriptor);
    const oldKeyAdd = nextEntry(state, asRecovery(firstRecovery), "device.add", {
      device: b.descriptor,
      vaultAccess: true,
      via: "recovery",
    });
    expect(reason(applyRecord(state, record(oldKeyAdd, timePlus(RECOVERY_PENDING_MS))))).toBe("recovery_not_active");

    const removeSigner = nextEntry(state, asDevice(a), "device.remove", { deviceId: a.deviceId, reason: "replace" });
    state = ok(applyRecord(state, record(removeSigner, timePlus(2000))));
    expect(state.recovery.pending).toBeUndefined();
    expect(recoveryAt(state, timePlus(RECOVERY_PENDING_MS + 2000))).toBeNull();
  });

  it("requires the old key co-signature for immediate replacement and rejects the old key afterwards", () => {
    const a = identity(36);
    const b = identity(37);
    const oldRecovery = recovery(97);
    const newRecovery = recovery(98);
    let state = ok(foldLedger([record(genesis(a, oldRecovery))]));
    const missingOld = nextEntry(state, asDevice(a), "recovery.set", { recovery: newRecovery.descriptor }, { cosignNew: newRecovery });
    expect(reason(applyRecord(state, record(missingOld)))).toBe("missing_recovery_old_cosignature");
    const wrongOld = nextEntry(state, asDevice(a), "recovery.set", { recovery: newRecovery.descriptor }, { cosignNew: newRecovery, cosignOld: recovery(99) });
    expect(reason(applyRecord(state, record(wrongOld)))).toBe("invalid_recovery_old_cosignature");
    const valid = nextEntry(state, asDevice(a), "recovery.set", { recovery: newRecovery.descriptor }, { cosignNew: newRecovery, cosignOld: oldRecovery });
    state = ok(applyRecord(state, record(valid)));
    expect(state.recovery.active).toEqual(newRecovery.descriptor);
    const oldAdd = nextEntry(state, asRecovery(oldRecovery), "device.add", { device: b.descriptor, vaultAccess: true, via: "recovery" });
    expect(reason(applyRecord(state, record(oldAdd)))).toBe("invalid_signature");
    const newAdd = nextEntry(state, asRecovery(newRecovery), "device.add", { device: b.descriptor, vaultAccess: true, via: "recovery" });
    expect(ok(applyRecord(state, record(newAdd))).devices.has(b.deviceId)).toBe(true);
  });

  it("does not allow the recovery key to sign recovery.set", () => {
    const a = identity(38);
    const oldRecovery = recovery(100);
    const newRecovery = recovery(101);
    const state = ok(foldLedger([record(genesis(a, oldRecovery))]));
    const entry = nextEntry(state, asRecovery(oldRecovery), "recovery.set", { recovery: newRecovery.descriptor }, { cosignNew: newRecovery });
    expect(reason(applyRecord(state, record(entry)))).toBe("signer_not_allowed");
  });

  it("rejects a genesis device that cannot receive a vault key", () => {
    const a = identity(50);
    const phone = {
      ...a,
      descriptor: { ...a.descriptor, hostId: null, wrapPub: null },
    };
    expect(reason(foldLedger([record(genesis(phone))]))).toBe("invalid_record");
  });

  it("rejects vault access for a device without a wrap key", () => {
    const a = identity(51);
    const b = identity(52);
    const state = ok(foldLedger([record(genesis(a))]));
    const phone = { ...b.descriptor, hostId: null, wrapPub: null };
    const entry = nextEntry(state, asDevice(a), "device.add", {
      device: phone,
      vaultAccess: true,
      via: "pairing",
      pairingId: PAIRING_ID,
    });
    expect(reason(applyRecord(state, record(entry)))).toBe("invalid_record");
  });

  it("restricts a null-capability device to entries about itself", () => {
    const a = identity(53);
    const b = identity(54);
    const c = identity(55);
    let state = ok(foldLedger([record(genesis(a))]));
    const phone = { ...b.descriptor, hostId: null, wrapPub: null };
    const addPhone = nextEntry(state, asDevice(a), "device.add", {
      device: phone,
      vaultAccess: false,
      via: "pairing",
      pairingId: PAIRING_ID,
    });
    state = ok(applyRecord(state, record(addPhone)));

    const addOther = nextEntry(state, asDevice(b), "device.add", {
      device: c.descriptor,
      vaultAccess: false,
      via: "pairing",
      pairingId: PAIRING_ID,
    });
    expect(reason(applyRecord(state, record(addOther)))).toBe("signer_not_allowed");

    const removeOwner = nextEntry(state, asDevice(b), "device.remove", {
      deviceId: a.deviceId,
      reason: "hostile",
    });
    expect(reason(applyRecord(state, record(removeOwner)))).toBe("signer_not_allowed");

    const selfUpdate = nextEntry(state, asDevice(b), "device.update", {
      deviceId: b.deviceId,
      label: "Phone",
    });
    expect(ok(applyRecord(state, record(selfUpdate))).devices.get(b.deviceId)?.descriptor.label).toBe(
      "Phone",
    );
  });
});

describe("own signature records", () => {
  it("rejects a self-signed entry absent from ownSigned", () => {
    const a = identity(40);
    const b = identity(41);
    const first = genesis(a);
    const ownGenesis = entryHash(first);
    expect(foldLedger([record(first)], { selfDeviceId: a.deviceId, ownSigned: new Set() })).toMatchObject({
      ok: false,
      code: "LEDGER_UNSIGNED_SELF",
      seq: 0,
    });
    const state = ok(foldLedger([record(first)], { selfDeviceId: a.deviceId, ownSigned: new Set([ownGenesis]) }));
    const add = addDevice(state, a, b);
    const result = applyRecord(state, record(add), { selfDeviceId: a.deviceId, ownSigned: new Set([ownGenesis]) });
    expect(result).toMatchObject({ ok: false, code: "LEDGER_UNSIGNED_SELF", seq: 1 });
    expect(ok(applyRecord(state, record(add), { selfDeviceId: a.deviceId, ownSigned: new Set([ownGenesis, entryHash(add)]) })).headSeq).toBe(1);
    expect(ok(applyRecord(state, record(add), { selfDeviceId: b.deviceId, ownSigned: new Set() })).headSeq).toBe(1);
  });
});
