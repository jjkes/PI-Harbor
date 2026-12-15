import { describe, expect, it } from "vitest";
import type { LedgerRecord, WrapObject } from "@pi-harbor/shared/relay";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { entryHash } from "../protocol/ledger-fold.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { decodeRecoveryKey } from "../protocol/recovery-codes.js";
import { signWrapObject, verifyWrapObject } from "../vault-keys.js";
import {
  BASE_TIME,
  createAccountHarness,
  FakeClock,
  FakeRelay,
  foreignEntry,
  TEST_ACCOUNT,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  testDevice,
  type TestDevice,
} from "../../test/account-harness.js";
import type {
  ReconcileOutcome,
  ReconcileRotationResult,
  SealedWrap,
  VaultHostPort,
} from "./vault-rotator.js";

/*
 * The AccountService vault flows (detailed design §3.9, §6.10 step 6, §6.8):
 * joining the chain's vault after login, creating the first vault when the user
 * turns sync on, unpacking the recovery wrap at the end of the review, and the
 * recovery recipient host-core returns. Every host action is a recorded fake
 * and the relay is the in-memory harness, so nothing leaves the process.
 */

const VAULT_ID = "vault-fixture-0001";
const PAIRING_ID = "AAAAAAAAAAA";
const SEALED_ENC = encodeBase64Url(Uint8Array.from({ length: 32 }, (_, index) => index));
const SEALED_CT = encodeBase64Url(Uint8Array.from({ length: 48 }, (_, index) => 0x80 + index));

class RecordingHost implements VaultHostPort {
  calls: { method: string; input: unknown }[] = [];
  vaultId = "vault-service-0001";
  stagedVaultId = "vault-staged-service";
  reconcileOutcome: ReconcileOutcome = "none";

  async markRotationPending(input: { vaultId: string }): Promise<void> {
    this.calls.push({ method: "markRotationPending", input });
  }
  async stageRotation(input: { accountId: string; oldVaultId: string; newGeneration: number }): Promise<{ stagedVaultId: string }> {
    this.calls.push({ method: "stageRotation", input });
    return { stagedVaultId: this.stagedVaultId };
  }
  async reconcileRotation(input: { chainVaultId: string; chainGeneration: number }): Promise<ReconcileRotationResult> {
    this.calls.push({ method: "reconcileRotation", input });
    return { outcome: this.reconcileOutcome };
  }
  async wrapVaultKey(input: {
    accountId: string;
    vaultId: string;
    generation: number;
    recipients: readonly { recipient: string; wrapPub: string }[];
  }): Promise<{ wraps: readonly SealedWrap[] }> {
    this.calls.push({ method: "wrapVaultKey", input });
    return {
      wraps: input.recipients.map((recipient) => ({
        recipient: recipient.recipient,
        enc: SEALED_ENC,
        ct: SEALED_CT,
      })),
    };
  }
  async unwrapVaultKey(input: {
    accountId: string;
    vaultId: string;
    generation: number;
    recipient: string;
    enc: string;
    ct: string;
    recoveryKey?: string;
  }): Promise<void> {
    this.calls.push({ method: "unwrapVaultKey", input });
  }
  async createVaultKey(input: { accountId: string }): Promise<{ vaultId: string }> {
    this.calls.push({ method: "createVaultKey", input });
    return { vaultId: this.vaultId };
  }
  async configure(input: {
    relayOrigin: string;
    accountId: string;
    deviceId: string;
    vaultId: string;
    generation: number;
    mode: "create" | "join";
  }): Promise<void> {
    this.calls.push({ method: "configure", input });
  }
  async clear(input: { scope: string; vaultId?: string }): Promise<void> {
    this.calls.push({ method: "clear", input });
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }
  call<T = unknown>(method: string): T {
    const match = this.calls.find((call) => call.method === method);
    if (match === undefined) throw new Error(`no ${method} call`);
    return match.input as T;
  }
}

/** Owner (genesis device, vault access) plus `joiner` on the chain, and optionally a vault. */
function chainWith(
  joiner: TestDevice,
  options: { vaultAccess?: boolean; vault?: boolean } = {},
): { owner: TestDevice; records: LedgerRecord[] } {
  const owner = testDevice(1, "Owner");
  const records: LedgerRecord[] = [];
  const genesisEntry = foreignEntry(owner.seed, {
    account: TEST_ACCOUNT,
    seq: 0,
    prev: null,
    at: BASE_TIME,
    signer: owner.descriptor.deviceId,
    kind: "genesis",
    body: { device: owner.descriptor, vaultAccess: true },
  });
  records.push({ entry: genesisEntry, relayAppendedAt: BASE_TIME });
  const addEntry = foreignEntry(owner.seed, {
    account: TEST_ACCOUNT,
    seq: 1,
    prev: entryHash(genesisEntry, nodeCrypto),
    at: BASE_TIME,
    signer: owner.descriptor.deviceId,
    kind: "device.add",
    body: {
      device: joiner.descriptor,
      vaultAccess: options.vaultAccess ?? true,
      via: "pairing",
      pairingId: PAIRING_ID,
    },
  });
  records.push({ entry: addEntry, relayAppendedAt: BASE_TIME });
  if (options.vault ?? true) {
    const setEntry = foreignEntry(owner.seed, {
      account: TEST_ACCOUNT,
      seq: 2,
      prev: entryHash(addEntry, nodeCrypto),
      at: BASE_TIME,
      signer: owner.descriptor.deviceId,
      kind: "vault.set",
      body: { vaultId: VAULT_ID, generation: 1 },
    });
    records.push({ entry: setEntry, relayAppendedAt: BASE_TIME });
  }
  return { owner, records };
}

function wrapFor(
  owner: TestDevice,
  recipient: string,
  vaultId = VAULT_ID,
  generation = 1,
): WrapObject {
  return signWrapObject(
    nodeCrypto,
    { deviceId: owner.descriptor.deviceId, signSeed: owner.seed },
    { account: TEST_ACCOUNT, vaultId, generation, recipient, enc: SEALED_ENC, ct: SEALED_CT },
  );
}

function relayWith(records: LedgerRecord[]): FakeRelay {
  const relay = new FakeRelay(new FakeClock());
  relay.records = records;
  return relay;
}

describe("AccountService vault join (detailed design §6.10 step 6)", () => {
  it("joins after login: fetches its own wrap, verifies it, unwraps it and configures mode join", async () => {
    const joiner = testDevice(301, "Laptop");
    const { owner, records } = chainWith(joiner);
    const relay = relayWith(records);
    const wrap = wrapFor(owner, joiner.descriptor.deviceId);
    relay.wraps.set(`${VAULT_ID}/${joiner.descriptor.deviceId}`, wrap);
    const host = new RecordingHost();
    const harness = createAccountHarness({ identity: joiner, relay, vaultHost: host });

    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(harness.service.vaultError()).toBeNull();
    expect(host.methods()).toEqual(["reconcileRotation", "unwrapVaultKey", "configure"]);
    expect(host.call("unwrapVaultKey")).toEqual({
      accountId: TEST_ACCOUNT,
      vaultId: VAULT_ID,
      generation: 1,
      recipient: joiner.descriptor.deviceId,
      enc: SEALED_ENC,
      ct: SEALED_CT,
    });
    expect(host.call("configure")).toEqual({
      relayOrigin: TEST_ORIGIN,
      accountId: TEST_ACCOUNT,
      deviceId: joiner.descriptor.deviceId,
      vaultId: VAULT_ID,
      generation: 1,
      mode: "join",
    });
  });

  it("skips a device without vault access, and never asks the relay for a wrap", async () => {
    const joiner = testDevice(302, "Viewer");
    const { records } = chainWith(joiner, { vaultAccess: false });
    const relay = relayWith(records);
    const host = new RecordingHost();
    const harness = createAccountHarness({ identity: joiner, relay, vaultHost: host });

    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(host.methods()).toEqual(["reconcileRotation"]);
    expect(relay.requests.filter((request) => request.path.includes("/v1/vaults/"))).toEqual([]);
    expect(harness.service.vaultError()).toBeNull();
  });

  it("does nothing when the chain has no vault.set", async () => {
    const joiner = testDevice(303, "Laptop");
    const { records } = chainWith(joiner, { vault: false });
    const relay = relayWith(records);
    const host = new RecordingHost();
    const harness = createAccountHarness({ identity: joiner, relay, vaultHost: host });

    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(host.calls).toEqual([]);
    expect(relay.requests.filter((request) => request.path.includes("/v1/vaults/"))).toEqual([]);
  });

  it("reports a wrap that does not verify instead of configuring the vault", async () => {
    const joiner = testDevice(304, "Laptop");
    const { owner, records } = chainWith(joiner);
    const relay = relayWith(records);
    relay.wraps.set(`${VAULT_ID}/${joiner.descriptor.deviceId}`, wrapFor(owner, joiner.descriptor.deviceId, VAULT_ID, 2));
    const host = new RecordingHost();
    const harness = createAccountHarness({ identity: joiner, relay, vaultHost: host });

    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(host.methods()).not.toContain("unwrapVaultKey");
    expect(host.methods()).not.toContain("configure");
    expect(harness.service.vaultError()).toContain("generation_mismatch");
  });
});

describe("AccountService vault creation (detailed design §10.4)", () => {
  it("creates the first vault when the user enables vault sync", async () => {
    const owner = testDevice(311, "Owner");
    const host = new RecordingHost();
    host.vaultId = "vault-service-0001";
    const harness = createAccountHarness({ identity: owner, vaultHost: host });
    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    await harness.service.completeGenesis({ includeRecovery: false });
    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(harness.relay.records.at(-1)?.entry.kind).toBe("genesis");

    await harness.service.enableVaultSync();

    const deviceId = owner.descriptor.deviceId;
    expect(host.methods()).toEqual(["createVaultKey", "wrapVaultKey", "configure"]);
    expect(host.call("createVaultKey")).toEqual({ accountId: TEST_ACCOUNT });
    expect(host.call<{ vaultId: string; generation: number; recipients: { recipient: string }[] }>("wrapVaultKey")).toMatchObject({
      vaultId: "vault-service-0001",
      generation: 1,
      recipients: [{ recipient: deviceId }],
    });
    expect(host.call("configure")).toEqual({
      relayOrigin: TEST_ORIGIN,
      accountId: TEST_ACCOUNT,
      deviceId,
      vaultId: "vault-service-0001",
      generation: 1,
      mode: "create",
    });
    const set = harness.relay.records.at(-1)?.entry;
    expect(set?.kind).toBe("vault.set");
    if (set?.kind !== "vault.set") throw new Error("the relay holds no vault.set entry");
    expect(set.body).toEqual({ vaultId: "vault-service-0001", generation: 1 });
    expect(harness.service.getSnapshot().trust?.vault).toMatchObject({
      vaultId: "vault-service-0001",
      generation: 1,
    });

    const wrap = harness.relay.wraps.get(`vault-service-0001/${deviceId}`);
    if (wrap === undefined) throw new Error("the relay holds no wrap for the creating device");
    expect(wrap.generation).toBe(1);
    expect(wrap.wrapper).toBe(deviceId);
    const trust = harness.service.getSnapshot().trust;
    if (trust === null) throw new Error("no folded trust state");
    expect(verifyWrapObject(wrap, trust, { crypto: nodeCrypto, recipient: deviceId }).ok).toBe(true);
    expect(harness.service.vaultError()).toBeNull();

    // Enabling again is a no-op: this device already created and joined the vault.
    await harness.service.enableVaultSync();
    expect(host.calls).toHaveLength(3);
  });

  it("refuses to create a vault without host-core", async () => {
    const owner = testDevice(312, "Owner");
    const harness = createAccountHarness({ identity: owner });
    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    await harness.service.completeGenesis({ includeRecovery: false });

    await expect(harness.service.enableVaultSync()).rejects.toMatchObject({ code: "RELAY_CLIENT_UNSUPPORTED" });
  });
});

describe("AccountService recovery recipient (detailed design §3.9, §6.8)", () => {
  it("uses host-core's recovery recipient for the recovery wrap and its unpack at the review", async () => {
    // Deliberately not the recipient relay-client would derive from wrapPub: the
    // test proves the host's answer is the one used to address the recovery wrap.
    const HOST_RECIPIENT = "recovery-000000000000";
    const recoveryWrapPort = {
      async wrapPubOf(recoveryKey: Uint8Array): Promise<{ wrapPub: string; recipient: string }> {
        return {
          wrapPub: encodeBase64Url(nodeCrypto.x25519PublicKey(recoveryKey)),
          recipient: HOST_RECIPIENT,
        };
      },
    };
    const ownerDevice = testDevice(321, "Owner");
    const ownerHost = new RecordingHost();
    ownerHost.vaultId = "vault-recovery-0001";
    const owner = createAccountHarness({
      identity: ownerDevice,
      recoveryWrap: recoveryWrapPort,
      vaultHost: ownerHost,
    });
    await owner.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    const { recoveryKey } = owner.service.recovery.create();
    await owner.service.completeGenesis({ includeRecovery: true });
    await owner.service.enableVaultSync();
    const vaultId = ownerHost.vaultId;
    expect(owner.service.getSnapshot().trust?.vault?.vaultId).toBe(vaultId);

    // The recovery wrap sits under the host-returned recipient, signed by the owner.
    owner.relay.wraps.set(
      `${vaultId}/${HOST_RECIPIENT}`,
      signWrapObject(
        nodeCrypto,
        { deviceId: ownerDevice.descriptor.deviceId, signSeed: ownerDevice.seed },
        { account: TEST_ACCOUNT, vaultId, generation: 1, recipient: HOST_RECIPIENT, enc: SEALED_ENC, ct: SEALED_CT },
      ),
    );

    const joinerDevice = testDevice(322, "New laptop");
    const joinerHost = new RecordingHost();
    const joiner = createAccountHarness({
      identity: joinerDevice,
      relay: owner.relay,
      recoveryWrap: recoveryWrapPort,
      vaultHost: joinerHost,
    });
    await joiner.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(joiner.service.getSnapshot().state).toBe("pendingPairing");
    await joiner.service.recovery.use(recoveryKey);
    expect(joiner.service.getSnapshot().state).toBe("recoveryReview");

    await joiner.service.recovery.confirmReview({ remove: [], recoveryKey });

    expect(joiner.service.getSnapshot().state).toBe("trusted");
    expect(joiner.service.vaultError()).toBeNull();
    // The wrap was fetched under the recipient host-core answered.
    expect(
      joiner.relay.requests.some(
        (request) => request.method === "GET" && request.path === `/v1/vaults/${vaultId}/keys/${HOST_RECIPIENT}`,
      ),
    ).toBe(true);
    const recoveryBytes = decodeRecoveryKey(recoveryKey);
    if (recoveryBytes === null) throw new Error("fixture recovery key did not decode");
    expect(joinerHost.call("unwrapVaultKey")).toEqual({
      accountId: TEST_ACCOUNT,
      vaultId,
      generation: 1,
      recipient: HOST_RECIPIENT,
      enc: SEALED_ENC,
      ct: SEALED_CT,
      recoveryKey: encodeBase64Url(recoveryBytes),
    });
    expect(joinerHost.call("markRotationPending")).toEqual({ vaultId });
    // §3.9: the unwrapped key is not followed by a mode-join configure before rotation.
    expect(joinerHost.methods()).not.toContain("configure");
  });

  it("falls back to a locally derived recipient when host-core answers only wrapPub", async () => {
    const legacyPort = {
      async wrapPubOf(recoveryKey: Uint8Array): Promise<string> {
        return encodeBase64Url(nodeCrypto.x25519PublicKey(recoveryKey));
      },
    };
    const owner = createAccountHarness({
      identity: testDevice(331, "Owner"),
      recoveryWrap: legacyPort,
    });
    await owner.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    owner.service.recovery.create();

    await owner.service.completeGenesis({ includeRecovery: true });

    const genesis = owner.relay.records[0]?.entry;
    if (genesis?.kind !== "genesis") throw new Error("no genesis entry");
    const wrapPub = genesis.body.recovery?.wrapPub;
    if (wrapPub === undefined) throw new Error("the genesis entry carries no recovery descriptor");
    const wrapPubBytes = decodeBase64Url(wrapPub, 32);
    if (wrapPubBytes === null) throw new Error("the descriptor wrapPub is not 32 bytes");
    expect(wrapPubBytes).toHaveLength(32);
    expect(genesis.body.recovery).toEqual({
      signPub: genesis.body.recovery?.signPub,
      wrapPub,
    });
  });
});
