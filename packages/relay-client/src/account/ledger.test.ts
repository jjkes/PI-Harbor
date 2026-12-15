import { DeviceDescriptorSchema, type LedgerEntry, SIGNING_CONTEXTS } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import {
  FakeClock,
  FakeRelay,
  foreignEntry,
  genesisFor,
  identityFromDevice,
  signatureValid,
  TEST_ACCOUNT,
  TEST_ORIGIN,
  testDevice,
} from "../../test/account-harness.js";
import { RelayAccountClient } from "./client.js";
import { isRelayError, type RelayError } from "./errors.js";
import { LedgerClient, recoveryCosigner, signLedgerEntry } from "./ledger.js";
import { createNodeSigningPort } from "../node.js";
import { entryHash, signingBytes, unsignedEntry } from "../protocol/index.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { deriveRecoverySignSeed, recoverySignPub } from "../protocol/recovery-codes.js";
import { AccountDocuments, emptyAccountDocument, memoryAccountStore } from "./store.js";
import { RelayTransport } from "./transport.js";

const ACCESS = "pra_ledger";

interface LedgerRig {
  clock: FakeClock;
  relay: FakeRelay;
  documents: AccountDocuments;
  ledger: LedgerClient;
  device: ReturnType<typeof testDevice>;
}

async function ledgerRig(seedByte = 51): Promise<LedgerRig> {
  const clock = new FakeClock();
  const relay = new FakeRelay(clock);
  relay.grantAccess(ACCESS);
  const store = memoryAccountStore();
  const documents = new AccountDocuments(store, { relayOrigin: TEST_ORIGIN, now: clock.now });
  await documents.update((document) => ({ ...document, accountId: TEST_ACCOUNT }));
  const client = new RelayAccountClient(
    new RelayTransport({ relayOrigin: TEST_ORIGIN, fetch: relay.fetch, accessToken: () => ACCESS }),
  );
  const device = testDevice(seedByte, "Ledger device");
  const ledger = new LedgerClient({
    client,
    identity: identityFromDevice(device),
    signing: createNodeSigningPort(),
    crypto: nodeCrypto,
    storage: {
      read: () => {
        const document = documents.current() ?? emptyAccountDocument(TEST_ORIGIN, clock.iso());
        return { records: [...document.records], genesisHash: document.genesisHash, ownSigned: [...document.ownSigned] };
      },
      async write(next) {
        await documents.update((document) => ({
          ...document,
          records: next.records,
          genesisHash: next.genesisHash,
          ownSigned: next.ownSigned,
          head: next.records.length === 0 ? null : document.head,
        }));
      },
    },
    accountId: () => documents.current()?.accountId ?? null,
    now: clock.now,
  });
  return { clock, relay, documents, ledger, device };
}

async function failureOf(promise: Promise<unknown>): Promise<RelayError> {
  try {
    await promise;
  } catch (error) {
    if (isRelayError(error)) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe("LedgerClient", () => {
  it("appends a signed genesis entry and pins its hash", async () => {
    const { ledger, relay, documents, device } = await ledgerRig();
    await ledger.load();
    const result = await ledger.append(ledger.buildGenesis(device.descriptor));

    expect(result.seq).toBe(0);
    expect(result.entry.prev).toBeNull();
    expect(result.entry.signer).toBe(device.descriptor.deviceId);
    expect(entryHash(result.entry, nodeCrypto)).toBe(result.entryHash);
    expect(signatureValid(device.signPub, signingBytes(SIGNING_CONTEXTS.ledger, unsignedEntry(result.entry)), result.entry.sig)).toBe(true);

    expect(ledger.genesisHashPinned()).toBe(result.entryHash);
    expect(ledger.state()?.headSeq).toBe(0);
    expect(ledger.state()?.devices.get(device.descriptor.deviceId)?.vaultAccess).toBe(true);
    expect(relay.records).toHaveLength(1);
    expect(documents.current()?.genesisHash).toBe(result.entryHash);
    expect(documents.current()?.records).toHaveLength(1);
  });

  it("re-pulls and rebuilds after LEDGER_CONFLICT, then succeeds", async () => {
    const { ledger, relay, device } = await ledgerRig();
    await ledger.load();
    await ledger.append(ledger.buildGenesis(device.descriptor));

    // A second device joins, and another writer wins the race for seq 2.
    const other = testDevice(61, "Other device");
    await ledger.append(ledger.buildDeviceAdd(other.descriptor, { vaultAccess: false, via: "pairing", pairingId: "AAECAwQFBgc" }));

    relay.pendingConflicts = 1;
    relay.onBeforeConflict = () => {
      const head = relay.head();
      if (head === null) throw new Error("the test needs a head");
      relay.inject(
        foreignEntry(other.seed, {
          account: TEST_ACCOUNT,
          seq: head.seq + 1,
          prev: head.headHash,
          at: "2026-12-01T08:00:00.000Z",
          signer: other.descriptor.deviceId,
          kind: "device.update",
          body: { deviceId: other.descriptor.deviceId, label: "Other renamed" },
        }),
      );
    };

    const result = await ledger.append(ledger.buildSelfLabel("Renamed desktop"));

    expect(result.seq).toBe(3);
    expect(relay.records).toHaveLength(4);
    expect(ledger.state()?.headSeq).toBe(3);
    expect(ledger.state()?.devices.get(other.descriptor.deviceId)?.descriptor.label).toBe("Other renamed");
    expect(ledger.state()?.devices.get(device.descriptor.deviceId)?.descriptor.label).toBe("Renamed desktop");
  });

  it("gives up after three conflict retries", async () => {
    const { ledger, relay, device } = await ledgerRig();
    await ledger.load();
    await ledger.append(ledger.buildGenesis(device.descriptor));
    relay.pendingConflicts = 10;

    const error = await failureOf(ledger.append(ledger.buildSelfLabel("Never lands")));
    expect(error.code).toBe("LEDGER_CONFLICT");
    // One attempt plus three retries.
    expect(relay.appendCalls).toBe(5);
  });

  it("reports LEDGER_FORK when a known seq hashes differently", async () => {
    const { ledger, relay, device } = await ledgerRig();
    await ledger.load();
    await ledger.append(ledger.buildGenesis(device.descriptor));
    const other = testDevice(71, "Fork device");
    await ledger.append(ledger.buildDeviceAdd(other.descriptor, { vaultAccess: false, via: "pairing", pairingId: "AAECAwQFBgc" }));

    // Replace seq 1 with a different, still valid entry.
    const replacement = foreignEntry(device.seed, {
      account: TEST_ACCOUNT,
      seq: 1,
      prev: entryHash(relay.records[0]!.entry, nodeCrypto),
      at: "2026-12-01T08:00:00.000Z",
      signer: device.descriptor.deviceId,
      kind: "device.update",
      body: { deviceId: device.descriptor.deviceId, platform: "linux" },
    });
    relay.records = [relay.records[0]!, { entry: replacement, relayAppendedAt: "2026-12-01T08:00:00.000Z" }];

    const error = await failureOf(ledger.pull());
    expect(error.code).toBe("LEDGER_FORK");
  });

  it("reports a changed genesis as a genesis mismatch", async () => {
    const { ledger, relay, device } = await ledgerRig();
    await ledger.load();
    await ledger.append(ledger.buildGenesis(device.descriptor));

    const rebuilt = testDevice(81, "Rebuilt account");
    relay.records = [{ entry: genesisFor(rebuilt), relayAppendedAt: "2026-12-01T09:00:00.000Z" }];

    const error = await failureOf(ledger.pull());
    expect(error.code).toBe("LEDGER_INVALID");
    expect(error.reason).toBe("genesis_mismatch");
  });

  it("refuses an entry body the schema does not allow", async () => {
    const { ledger, device } = await ledgerRig();
    await ledger.load();
    await ledger.append(ledger.buildGenesis(device.descriptor));
    expect(() => ledger.buildEntry(() => ({ kind: "device.update", body: { label: "no deviceId" } }))).toThrow(
      "does not match pi-relay.ledger.v1",
    );
  });

  it("signs only structures the ledger context covers", async () => {
    const { device } = await ledgerRig();
    expect(DeviceDescriptorSchema).toBeDefined();
    const entry: LedgerEntry = signLedgerEntry(identityFromDevice(device), createNodeSigningPort(), {
      v: 1,
      account: TEST_ACCOUNT,
      seq: 0,
      prev: null,
      at: "2026-12-01T08:00:00.000Z",
      kind: "genesis",
      body: { device: device.descriptor, vaultAccess: true },
      signer: device.descriptor.deviceId,
    });
    expect(
      signatureValid(
        device.signPub,
        signingBytes(SIGNING_CONTEXTS.ledger, unsignedEntry(entry)),
        entry.sig,
      ),
    ).toBe(true);
  });
});

describe("recovery co-signatures (§3.9)", () => {
  const signer = createNodeSigningPort();
  /** A recovery key derived from a seed byte, so a failure is reproducible. */
  const key = (seed: number) => Uint8Array.from({ length: 32 }, (_, index) => (seed + index * 5) & 255);
  const descriptor = (recoveryKey: Uint8Array, wrapSeed: number) => ({
    signPub: encodeBase64Url(recoverySignPub(recoveryKey, nodeCrypto)),
    wrapPub: encodeBase64Url(nodeCrypto.x25519PublicKey(new Uint8Array(32).fill(wrapSeed))),
  });
  const cosignedBy = (recoveryKey: Uint8Array) =>
    recoveryCosigner(signer, deriveRecoverySignSeed(recoveryKey, nodeCrypto));

  it("admits a genesis entry that carries a recovery key", async () => {
    const rig = await ledgerRig(61);
    const recoveryKey = key(3);
    const recovery = descriptor(recoveryKey, 7);

    const appended = await rig.ledger.append(
      rig.ledger.buildGenesis(undefined, {
        recovery,
        cosign: { recoveryNew: cosignedBy(recoveryKey) },
      }),
    );

    const publicKey = decodeBase64Url(recovery.signPub, 32);
    expect(publicKey).not.toBeNull();
    const cosignature = appended.entry.cosig?.recoveryNew;
    expect(cosignature).toBeDefined();
    // The co-signature covers the same content as `sig`, under the cosign context.
    expect(
      signatureValid(
        publicKey ?? new Uint8Array(),
        signingBytes(SIGNING_CONTEXTS.ledgerCosign, unsignedEntry(appended.entry)),
        cosignature ?? "",
      ),
    ).toBe(true);
    expect(rig.ledger.state()?.recovery.active).toEqual(recovery);
  });

  it("refuses a genesis entry whose recovery key did not co-sign", async () => {
    const rig = await ledgerRig(62);
    const recovery = descriptor(key(4), 8);

    const failure = await rig.ledger.append(rig.ledger.buildGenesis(undefined, { recovery })).catch((error) => error);

    expect(isRelayError(failure) && failure.code).toBe("LEDGER_INVALID");
  });

  it("applies a replacement at once when the old key also co-signs", async () => {
    const rig = await ledgerRig(63);
    const firstKey = key(5);
    const first = descriptor(firstKey, 9);
    await rig.ledger.append(
      rig.ledger.buildGenesis(undefined, { recovery: first, cosign: { recoveryNew: cosignedBy(firstKey) } }),
    );

    const nextKey = key(6);
    const next = descriptor(nextKey, 10);
    const appended = await rig.ledger.append(
      rig.ledger.buildRecoverySet(next, {
        recoveryNew: cosignedBy(nextKey),
        recoveryOld: cosignedBy(firstKey),
      }),
    );

    expect(appended.entry.kind).toBe("recovery.set");
    expect(appended.entry.cosig?.recoveryOld).toBeDefined();
    // Both signatures present means no waiting period: the new key is in force now.
    expect(rig.ledger.state()?.recovery.active).toEqual(next);
    expect(rig.ledger.state()?.recovery.pending).toBeUndefined();
  });
  it("lets the recovery key sign a device.add for a new device", async () => {
    const rig = await ledgerRig(64);
    const recoveryKey = key(7);
    await rig.ledger.append(
      rig.ledger.buildGenesis(undefined, {
        recovery: descriptor(recoveryKey, 11),
        cosign: { recoveryNew: cosignedBy(recoveryKey) },
      }),
    );
    const newcomer = testDevice(97, "Recovered laptop");

    const appended = await rig.ledger.append(
      rig.ledger.buildDeviceAdd(newcomer.descriptor, { vaultAccess: true, via: "recovery" }),
      { id: "recovery", seed: deriveRecoverySignSeed(recoveryKey, nodeCrypto) },
    );

    expect(appended.entry.signer).toBe("recovery");
    expect(appended.entry.kind).toBe("device.add");
    expect(rig.ledger.state()?.devices.get(newcomer.descriptor.deviceId)?.vaultAccess).toBe(true);
  });

  it("refuses a recovery-signed entry signed with the wrong key", async () => {
    const rig = await ledgerRig(65);
    const recoveryKey = key(8);
    await rig.ledger.append(
      rig.ledger.buildGenesis(undefined, {
        recovery: descriptor(recoveryKey, 12),
        cosign: { recoveryNew: cosignedBy(recoveryKey) },
      }),
    );
    const newcomer = testDevice(98, "Recovered laptop");

    const failure = await failureOf(
      rig.ledger.append(rig.ledger.buildDeviceAdd(newcomer.descriptor, { vaultAccess: true, via: "recovery" }), {
        id: "recovery",
        seed: deriveRecoverySignSeed(key(9), nodeCrypto),
      }),
    );

    expect(failure.code).toBe("LEDGER_INVALID");
  });
});
