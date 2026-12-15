import { describe, expect, it } from "vitest";
import type { LedgerRecord, WrapObject } from "@pi-harbor/shared/relay";
import { encodeBase64Url, decodeBase64Url } from "../protocol/encoding.js";
import { entryHash, foldLedger, RECOVERY_PENDING_MS, type TrustState } from "../protocol/ledger-fold.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { recoveryRecipientId } from "../protocol/ids.js";
import { signWrapObject, verifyWrapObject, wrapCtHash } from "../vault-keys.js";
import { isRelayError, RelayError } from "./errors.js";
import type { AppendResult } from "./ledger.js";
import {
  ACCOUNT,
  asDevice,
  BASE_TIME,
  genesis,
  identity,
  nextEntry,
  record,
  recovery,
  type TestIdentity,
  type TestRecovery,
} from "../../test/ledger-fixtures.js";
import {
  type ReconcileOutcome,
  type ReconcileRotationResult,
  type RotationTrigger,
  rotationTriggers,
  type SealedWrap,
  type VaultChainPort,
  type VaultChainSnapshot,
  type VaultHostPort,
  type VaultRelayPort,
  VaultRotator,
} from "./vault-rotator.js";

/*
 * HC-09 (detailed design §6.10, T-HC-12, T-HC-13): the rotation state machine
 * driven through fake host-core, relay vault and chain ports. The signatures,
 * folds and wrap contents are real; only the I/O is faked, so two devices can
 * race for the same CAS and a crash can stop the flow between any two steps.
 */

const PAIRING_ID = "AAAAAAAAAAA";
const VAULT_ID = "vault-genesis-0001";
const ORIGIN = "https://relay.test";
const SEALED_ENC = encodeBase64Url(Uint8Array.from({ length: 32 }, (_, index) => index));
const SEALED_CT = encodeBase64Url(Uint8Array.from({ length: 48 }, (_, index) => 0x80 + index));
const SEALED_CT_HASH = wrapCtHash(
  decodeBase64Url(SEALED_ENC, 32) ?? new Uint8Array(32),
  decodeBase64Url(SEALED_CT) ?? new Uint8Array(48),
  nodeCrypto,
);

function foldOrThrow(records: readonly LedgerRecord[]): TrustState {
  const result = foldLedger(records, { crypto: nodeCrypto });
  if (!result.ok) throw new Error(`fixture ledger failed at ${result.seq}: ${result.reason}`);
  return result.state;
}

function recoveryRecipientOf(key: TestRecovery): string {
  const wrapPub = decodeBase64Url(key.descriptor.wrapPub, 32);
  if (wrapPub === null) throw new Error("fixture recovery key has no wrapPub");
  return recoveryRecipientId(wrapPub, nodeCrypto);
}

interface Fleet {
  records: LedgerRecord[];
  state: TrustState;
  owner: TestIdentity;
  peer: TestIdentity;
  viewer: TestIdentity;
  recoveryKey: TestRecovery;
}

/** Owner and peer hold vault access, viewer does not; the vault is the chain's first. */
function fleet(): Fleet {
  const owner = identity(1, "Owner");
  const peer = identity(2, "Peer");
  const viewer = identity(3, "Viewer");
  const recoveryKey = recovery(70);
  const records: LedgerRecord[] = [record(genesis(owner, recoveryKey))];
  let state = foldOrThrow(records);
  const add = (device: TestIdentity, vaultAccess: boolean): void => {
    const entry = nextEntry(state, asDevice(owner), "device.add", {
      device: device.descriptor,
      vaultAccess,
      via: "pairing",
      pairingId: PAIRING_ID,
    });
    records.push(record(entry));
    state = foldOrThrow(records);
  };
  add(peer, true);
  add(viewer, false);
  const set = nextEntry(state, asDevice(owner), "vault.set", { vaultId: VAULT_ID, generation: 1 });
  records.push(record(set));
  state = foldOrThrow(records);
  return { records, state, owner, peer, viewer, recoveryKey };
}

/** An immediate recovery key replacement: the old key co-signs, so it is in force at once. */
function recoveryReplacement(f: Fleet, seed = 72): { records: LedgerRecord[]; nextRecovery: TestRecovery } {
  const nextRecovery = recovery(seed);
  const entry = nextEntry(
    f.state,
    asDevice(f.owner),
    "recovery.set",
    { recovery: nextRecovery.descriptor },
    { cosignNew: nextRecovery, cosignOld: f.recoveryKey },
  );
  return { records: [...f.records, record(entry)], nextRecovery };
}

class FakeHost implements VaultHostPort {
  calls: { method: string; input: unknown }[] = [];
  stagedVaultId = "vault-stage-0001";
  reconcileOutcome: ReconcileOutcome = "committed";
  reconcileStagedVaultId: string | undefined;
  createdVaultId = "vault-created-0001";
  stageGate: Promise<void> | null = null;

  async markRotationPending(input: { vaultId: string }): Promise<void> {
    this.calls.push({ method: "markRotationPending", input });
  }
  async stageRotation(input: { accountId: string; oldVaultId: string; newGeneration: number }): Promise<{ stagedVaultId: string }> {
    this.calls.push({ method: "stageRotation", input });
    if (this.stageGate !== null) await this.stageGate;
    return { stagedVaultId: this.stagedVaultId };
  }
  async reconcileRotation(input: { chainVaultId: string; chainGeneration: number }): Promise<ReconcileRotationResult> {
    this.calls.push({ method: "reconcileRotation", input });
    return this.reconcileStagedVaultId === undefined
      ? { outcome: this.reconcileOutcome }
      : { outcome: this.reconcileOutcome, stagedVaultId: this.reconcileStagedVaultId };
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
        ctHash: SEALED_CT_HASH,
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
    return { vaultId: this.createdVaultId };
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
  call<T = unknown>(method: string, index = 0): T {
    const matches = this.calls.filter((call) => call.method === method);
    const match = matches[index];
    if (match === undefined) throw new Error(`no ${method} call at index ${index}`);
    return match.input as T;
  }
}

class FakeRelay implements VaultRelayPort {
  wraps = new Map<string, WrapObject>();
  deleted: string[] = [];

  async putWrap(vaultId: string, recipient: string, wrap: WrapObject): Promise<void> {
    this.wraps.set(`${vaultId}/${recipient}`, wrap);
  }
  async getWrap(vaultId: string, recipient: string): Promise<WrapObject | null> {
    return this.wraps.get(`${vaultId}/${recipient}`) ?? null;
  }
  async deleteVault(vaultId: string): Promise<void> {
    this.deleted.push(vaultId);
  }
  wrapFor(vaultId: string, recipient: string): WrapObject {
    const wrap = this.wraps.get(`${vaultId}/${recipient}`);
    if (wrap === undefined) throw new Error(`no wrap for ${recipient} in ${vaultId}`);
    return wrap;
  }
}

class FakeChain implements VaultChainPort {
  appended: { vaultId: string; generation: number; expectedHead: string }[] = [];
  failOnce = false;
  onConflict: ((chain: FakeChain) => void) | null = null;

  constructor(
    public records: LedgerRecord[],
    private readonly signer: TestIdentity,
  ) {}

  snapshot(): VaultChainSnapshot {
    const state = foldOrThrow(this.records);
    const last = this.records[this.records.length - 1];
    return { state, headAppendedAt: last?.relayAppendedAt ?? null, records: [...this.records] };
  }
  async refresh(): Promise<VaultChainSnapshot> {
    return this.snapshot();
  }
  async appendVaultSet(input: { expectedHead: string; vaultId: string; generation: number }): Promise<AppendResult> {
    const snapshot = this.snapshot();
    if (this.failOnce) {
      this.failOnce = false;
      this.onConflict?.(this);
      throw new RelayError({ code: "LEDGER_CONFLICT", message: "the head moved", httpStatus: 409 });
    }
    if (snapshot.state.headHash !== input.expectedHead) {
      throw new RelayError({ code: "LEDGER_CONFLICT", message: "the head moved", httpStatus: 409 });
    }
    const entry = nextEntry(snapshot.state, asDevice(this.signer), "vault.set", {
      vaultId: input.vaultId,
      generation: input.generation,
    });
    this.records.push(record(entry));
    const next = this.snapshot().state;
    this.appended.push(input);
    return {
      entry,
      entryHash: entryHash(entry, nodeCrypto),
      seq: entry.seq,
      head: { seq: next.headSeq, headHash: next.headHash },
    };
  }
}

function rotatorFor(
  device: TestIdentity,
  options: {
    host: FakeHost;
    relay: FakeRelay;
    chain: FakeChain;
    now?: () => number;
  },
): VaultRotator {
  return new VaultRotator({
    crypto: nodeCrypto,
    host: options.host,
    relay: options.relay,
    chain: options.chain,
    now: options.now ?? (() => Date.parse(BASE_TIME)),
    actor: () => ({
      relayOrigin: ORIGIN,
      accountId: ACCOUNT,
      deviceId: device.deviceId,
      signSeed: device.seed,
    }),
  });
}

function triggersOf(rotator: VaultRotator, chain: FakeChain): RotationTrigger[] {
  return rotator.needsRotation(chain.snapshot());
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("VaultRotator rotation triggers (overview §10.6)", () => {
  it("finds no trigger on a fresh vault", () => {
    const f = fleet();
    const chain = new FakeChain([...f.records], f.owner);
    const rotator = rotatorFor(f.owner, { host: new FakeHost(), relay: new FakeRelay(), chain });
    expect(triggersOf(rotator, chain)).toEqual([]);
  });

  it("triggers on removing a device that held vault access, not on removing one without it", () => {
    const f = fleet();
    const viewerRemoved = nextEntry(f.state, asDevice(f.owner), "device.remove", {
      deviceId: f.viewer.deviceId,
      reason: "gone",
    });
    const withoutViewer = [...f.records, record(viewerRemoved)];
    const state1 = foldOrThrow(withoutViewer);
    const peerRemoved = nextEntry(state1, asDevice(f.owner), "device.remove", {
      deviceId: f.peer.deviceId,
      reason: "lost",
    });
    const records = [...withoutViewer, record(peerRemoved)];
    const state = foldOrThrow(records);
    expect(rotationTriggers({ records, state, crypto: nodeCrypto, now: BASE_TIME })).toEqual([
      { seq: peerRemoved.seq, kind: "device_removed", deviceId: f.peer.deviceId },
    ]);
  });

  it("triggers on a device.update that revokes vault access", () => {
    const f = fleet();
    const revoke = nextEntry(f.state, asDevice(f.owner), "device.update", {
      deviceId: f.peer.deviceId,
      vaultAccess: false,
    });
    const records = [...f.records, record(revoke)];
    const state = foldOrThrow(records);
    expect(rotationTriggers({ records, state, crypto: nodeCrypto, now: BASE_TIME })).toEqual([
      { seq: revoke.seq, kind: "vault_access_revoked", deviceId: f.peer.deviceId },
    ]);
    // A label-only update leaves the vault key alone.
    const rename = nextEntry(f.state, asDevice(f.viewer), "device.update", { deviceId: f.viewer.deviceId, label: "Renamed" });
    const renamed = [...f.records, record(rename)];
    expect(
      rotationTriggers({ records: renamed, state: foldOrThrow(renamed), crypto: nodeCrypto, now: BASE_TIME }),
    ).toEqual([]);
  });

  it("triggers when a replacement recovery key takes effect at once", () => {
    const f = fleet();
    const { records } = recoveryReplacement(f);
    const state = foldOrThrow(records);
    expect(rotationTriggers({ records, state, crypto: nodeCrypto, now: BASE_TIME })).toEqual([
      { seq: f.records.length, kind: "recovery_key_changed" },
    ]);
  });

  it("waits out the 72-hour recovery wait before treating the new key as a trigger", () => {
    const owner = identity(11, "Owner");
    const pending = recovery(71);
    const records: LedgerRecord[] = [record(genesis(owner))];
    let state = foldOrThrow(records);
    records.push(record(nextEntry(state, asDevice(owner), "vault.set", { vaultId: VAULT_ID, generation: 1 })));
    state = foldOrThrow(records);
    records.push(
      record(nextEntry(state, asDevice(owner), "recovery.set", { recovery: pending.descriptor }, { cosignNew: pending })),
    );
    state = foldOrThrow(records);
    expect(state.recovery.pending?.signer).toBe(owner.deviceId);
    const base = Date.parse(BASE_TIME);
    expect(
      rotationTriggers({ records, state, crypto: nodeCrypto, now: new Date(base + RECOVERY_PENDING_MS - 1).toISOString() }),
    ).toEqual([]);
    expect(
      rotationTriggers({ records, state, crypto: nodeCrypto, now: new Date(base + RECOVERY_PENDING_MS).toISOString() }),
    ).toEqual([{ seq: 2, kind: "recovery_key_changed" }]);
  });
});

describe("VaultRotator rotation (detailed design §6.10)", () => {
  it("runs steps 0–5a: mark pending, stage, wrap every recipient, CAS, reconcile and clear", async () => {
    const f = fleet();
    const remove = nextEntry(f.state, asDevice(f.owner), "device.remove", {
      deviceId: f.peer.deviceId,
      reason: "lost",
    });
    const records = [...f.records, record(remove)];
    const chain = new FakeChain(records, f.owner);
    const host = new FakeHost();
    host.stagedVaultId = "vault-stage-0001";
    const relay = new FakeRelay();
    const rotator = rotatorFor(f.owner, { host, relay, chain });

    expect(triggersOf(rotator, chain)).toEqual([
      { seq: remove.seq, kind: "device_removed", deviceId: f.peer.deviceId },
    ]);

    const result = await rotator.rotate();

    expect(result).toMatchObject({
      status: "committed",
      oldVaultId: VAULT_ID,
      vaultId: "vault-stage-0001",
      generation: 2,
      seq: remove.seq + 1,
    });
    expect(host.methods()).toEqual(["markRotationPending", "stageRotation", "wrapVaultKey", "reconcileRotation", "clear"]);
    expect(host.call("markRotationPending")).toEqual({ vaultId: VAULT_ID });
    expect(host.call("stageRotation")).toEqual({
      accountId: ACCOUNT,
      oldVaultId: VAULT_ID,
      newGeneration: 2,
    });
    expect(host.call("reconcileRotation")).toEqual({ chainVaultId: "vault-stage-0001", chainGeneration: 2 });
    expect(host.call("clear")).toEqual({ scope: "superseded", vaultId: VAULT_ID });

    // Recipients: the one device that keeps vault access plus the recovery key in force.
    const wrapCall = host.call<{ vaultId: string; generation: number; recipients: { recipient: string }[] }>("wrapVaultKey");
    expect(wrapCall.vaultId).toBe("vault-stage-0001");
    expect(wrapCall.generation).toBe(2);
    expect(wrapCall.recipients.map((entry) => entry.recipient)).toEqual([
      f.owner.deviceId,
      recoveryRecipientOf(f.recoveryKey),
    ]);

    // Every recipient's wrap was signed by this device, uploaded, and verifies against the new chain.
    const after = chain.snapshot().state;
    expect(after.vault).toMatchObject({ vaultId: "vault-stage-0001", generation: 2, setBy: f.owner.deviceId });
    expect(relay.wraps.size).toBe(2);
    for (const recipient of [f.owner.deviceId, recoveryRecipientOf(f.recoveryKey)]) {
      const wrap = relay.wrapFor("vault-stage-0001", recipient);
      expect(wrap).toMatchObject({
        account: ACCOUNT,
        vaultId: "vault-stage-0001",
        generation: 2,
        recipient,
        wrapper: f.owner.deviceId,
        enc: SEALED_ENC,
        ct: SEALED_CT,
        ctHash: SEALED_CT_HASH,
      });
      const verified = verifyWrapObject(wrap, after, { crypto: nodeCrypto, recipient });
      expect(verified.ok).toBe(true);
    }
    expect(relay.deleted).toEqual([]);
  });

  it("skips a device without vault access and a chain with nothing to rotate", async () => {
    const f = fleet();
    const chain = new FakeChain([...f.records], f.owner);
    const host = new FakeHost();
    const relay = new FakeRelay();
    const viewer = rotatorFor(f.viewer, { host, relay, chain });
    expect(await viewer.rotate()).toMatchObject({ status: "skipped", reason: "no_vault_access" });
    expect(host.calls).toEqual([]);

    const owner = rotatorFor(f.owner, { host, relay, chain });
    expect(await owner.rotate()).toEqual({ status: "not_needed", triggers: [] });
    expect(host.calls).toEqual([]);
  });

  it("aborts on a lost CAS: reconciles, deletes the staged vault and joins the winner", async () => {
    const f = fleet();
    const { records: withTrigger } = recoveryReplacement(f);
    const triggerState = foldOrThrow(withTrigger);
    const winnerVault = "vault-winner-0002";
    const winnerSet = nextEntry(triggerState, asDevice(f.peer), "vault.set", {
      vaultId: winnerVault,
      generation: 2,
    });
    const winnerRecords = [...withTrigger, record(winnerSet)];

    const relay = new FakeRelay();
    const winnerWrap = signWrapObject(
      nodeCrypto,
      { deviceId: f.peer.deviceId, signSeed: f.peer.seed },
      {
        account: ACCOUNT,
        vaultId: winnerVault,
        generation: 2,
        recipient: f.owner.deviceId,
        enc: SEALED_ENC,
        ct: SEALED_CT,
      },
    );
    relay.wraps.set(`${winnerVault}/${f.owner.deviceId}`, winnerWrap);

    const chain = new FakeChain([...withTrigger], f.owner);
    chain.failOnce = true;
    chain.onConflict = (current) => {
      current.records = [...winnerRecords];
    };
    const host = new FakeHost();
    host.stagedVaultId = "vault-stage-0001";
    host.reconcileOutcome = "aborted";
    const rotator = rotatorFor(f.owner, { host, relay, chain });

    const result = await rotator.rotate();

    expect(result).toMatchObject({
      status: "aborted",
      oldVaultId: VAULT_ID,
      stagedVaultId: "vault-stage-0001",
      vaultId: winnerVault,
      generation: 2,
      join: { status: "joined", vaultId: winnerVault, generation: 2 },
    });
    // The staged copy is gone; the winner's vault is untouched.
    expect(relay.deleted).toEqual(["vault-stage-0001"]);
    expect(relay.wrapFor(winnerVault, f.owner.deviceId)).toEqual(winnerWrap);
    // host-core was told the chain's latest, then this device joined the winner.
    expect(host.call("reconcileRotation")).toEqual({ chainVaultId: winnerVault, chainGeneration: 2 });
    expect(host.call("unwrapVaultKey")).toEqual({
      accountId: ACCOUNT,
      vaultId: winnerVault,
      generation: 2,
      recipient: f.owner.deviceId,
      enc: SEALED_ENC,
      ct: SEALED_CT,
    });
    expect(host.methods().slice(-3)).toEqual(["unwrapVaultKey", "configure", "clear"]);
    expect(host.call("configure")).toEqual({
      relayOrigin: ORIGIN,
      accountId: ACCOUNT,
      deviceId: f.owner.deviceId,
      vaultId: winnerVault,
      generation: 2,
      mode: "join",
    });
    expect(host.call("clear")).toEqual({ scope: "superseded", vaultId: VAULT_ID });
  });

  it("refuses a winner's wrap that does not verify", async () => {
    const f = fleet();
    const { records: withTrigger } = recoveryReplacement(f);
    const triggerState = foldOrThrow(withTrigger);
    const winnerVault = "vault-winner-0003";
    const winnerSet = nextEntry(triggerState, asDevice(f.peer), "vault.set", {
      vaultId: winnerVault,
      generation: 2,
    });
    const relay = new FakeRelay();
    const chain = new FakeChain([...withTrigger], f.owner);
    chain.failOnce = true;
    chain.onConflict = (current) => {
      current.records = [...withTrigger, record(winnerSet)];
    };
    // A wrap addressed to the owner, but for another vault: the recipient check fails.
    relay.wraps.set(
      `${winnerVault}/${f.owner.deviceId}`,
      signWrapObject(
        nodeCrypto,
        { deviceId: f.peer.deviceId, signSeed: f.peer.seed },
        { account: ACCOUNT, vaultId: "vault-other-0002", generation: 2, recipient: f.owner.deviceId, enc: SEALED_ENC, ct: SEALED_CT },
      ),
    );
    const host = new FakeHost();
    host.reconcileOutcome = "aborted";

    const failure = await rotatorFor(f.owner, { host, relay, chain }).rotate().then(
      () => null,
      (error: unknown) => error,
    );

    expect(isRelayError(failure) && failure.code).toBe("VAULT_KEY_UNTRUSTED");
    expect(isRelayError(failure) && failure.reason).toBe("vault_id_mismatch");
    expect(relay.deleted).toEqual(["vault-stage-0001"]);
    expect(host.methods()).not.toContain("configure");
  });
});

describe("VaultRotator crash recovery (detailed design §6.10)", () => {
  it("reports committed when the chain already points at the staged vault", async () => {
    const f = fleet();
    const chain = new FakeChain([...f.records], f.owner);
    const host = new FakeHost();
    host.reconcileOutcome = "committed";
    const relay = new FakeRelay();
    const rotator = rotatorFor(f.owner, { host, relay, chain });

    const result = await rotator.recover();

    expect(result).toEqual({ status: "committed", vaultId: VAULT_ID, generation: 1 });
    expect(relay.deleted).toEqual([]);
    expect(host.methods()).toEqual(["reconcileRotation"]);
  });

  it("aborted: deletes the staged vault the host named, joins the chain vault, and clears nothing", async () => {
    const f = fleet();
    const chain = new FakeChain([...f.records], f.owner);
    const host = new FakeHost();
    host.reconcileOutcome = "aborted";
    host.reconcileStagedVaultId = "vault-stage-crash";
    const relay = new FakeRelay();
    relay.wraps.set(
      `${VAULT_ID}/${f.owner.deviceId}`,
      signWrapObject(
        nodeCrypto,
        { deviceId: f.peer.deviceId, signSeed: f.peer.seed },
        { account: ACCOUNT, vaultId: VAULT_ID, generation: 1, recipient: f.owner.deviceId, enc: SEALED_ENC, ct: SEALED_CT },
      ),
    );
    const rotator = rotatorFor(f.owner, { host, relay, chain });

    const result = await rotator.recover();

    expect(result).toMatchObject({
      status: "aborted",
      stagedVaultId: "vault-stage-crash",
      vaultId: VAULT_ID,
      generation: 1,
      join: { status: "joined", vaultId: VAULT_ID, generation: 1 },
    });
    expect(relay.deleted).toEqual(["vault-stage-crash"]);
    expect(host.call("reconcileRotation")).toEqual({ chainVaultId: VAULT_ID, chainGeneration: 1 });
    expect(host.call("unwrapVaultKey")).toMatchObject({ vaultId: VAULT_ID, generation: 1, recipient: f.owner.deviceId });
    expect(host.call("configure")).toMatchObject({ vaultId: VAULT_ID, generation: 1, mode: "join" });
  });

  it("reports none when host-core had no rotation record, and does not join", async () => {
    const f = fleet();
    const chain = new FakeChain([...f.records], f.owner);
    const host = new FakeHost();
    host.reconcileOutcome = "none";
    const relay = new FakeRelay();
    const rotator = rotatorFor(f.owner, { host, relay, chain });

    expect(await rotator.recover()).toEqual({ status: "none" });
    expect(host.methods()).toEqual(["reconcileRotation"]);
    expect(relay.deleted).toEqual([]);
  });
});

describe("VaultRotator join (detailed design §6.10 step 6)", () => {
  const chainWith = (f: Fleet): FakeChain => new FakeChain([...f.records], f.owner);

  it("unwraps the wrap addressed to this device and switches host-core with mode join", async () => {
    const f = fleet();
    const relay = new FakeRelay();
    const wrap = signWrapObject(
      nodeCrypto,
      { deviceId: f.owner.deviceId, signSeed: f.owner.seed },
      {
        account: ACCOUNT,
        vaultId: VAULT_ID,
        generation: 1,
        recipient: f.peer.deviceId,
        enc: SEALED_ENC,
        ct: SEALED_CT,
      },
    );
    relay.wraps.set(`${VAULT_ID}/${f.peer.deviceId}`, wrap);
    const host = new FakeHost();
    const rotator = rotatorFor(f.peer, { host, relay, chain: chainWith(f) });

    expect(await rotator.join()).toEqual({ status: "joined", vaultId: VAULT_ID, generation: 1 });
    expect(host.methods()).toEqual(["unwrapVaultKey", "configure"]);
    expect(host.call("unwrapVaultKey")).toEqual({
      accountId: ACCOUNT,
      vaultId: VAULT_ID,
      generation: 1,
      recipient: f.peer.deviceId,
      enc: SEALED_ENC,
      ct: SEALED_CT,
    });
    expect(host.call("configure")).toEqual({
      relayOrigin: ORIGIN,
      accountId: ACCOUNT,
      deviceId: f.peer.deviceId,
      vaultId: VAULT_ID,
      generation: 1,
      mode: "join",
    });
  });

  it("skips a device without vault access and a relay with no wrap for this device", async () => {
    const f = fleet();
    const host = new FakeHost();
    const relay = new FakeRelay();
    const chain = chainWith(f);
    expect(await rotatorFor(f.viewer, { host, relay, chain }).join()).toEqual({
      status: "skipped",
      reason: "no_vault_access",
    });
    expect(await rotatorFor(f.owner, { host, relay, chain }).join()).toEqual({ status: "skipped", reason: "no_wrap" });
    expect(host.calls).toEqual([]);
  });

  it("refuses a wrap signed by a device without vault access", async () => {
    const f = fleet();
    const relay = new FakeRelay();
    relay.wraps.set(
      `${VAULT_ID}/${f.peer.deviceId}`,
      signWrapObject(
        nodeCrypto,
        { deviceId: f.viewer.deviceId, signSeed: f.viewer.seed },
        { account: ACCOUNT, vaultId: VAULT_ID, generation: 1, recipient: f.peer.deviceId, enc: SEALED_ENC, ct: SEALED_CT },
      ),
    );
    const host = new FakeHost();
    const failure = await rotatorFor(f.peer, { host, relay, chain: chainWith(f) }).join().then(
      () => null,
      (error: unknown) => error,
    );
    expect(isRelayError(failure) && failure.code).toBe("VAULT_KEY_UNTRUSTED");
    expect(isRelayError(failure) && failure.reason).toBe("vault_access_required");
    expect(host.calls).toEqual([]);
  });
});

describe("VaultRotator creation and concurrent rotation (T-HC-13)", () => {
  it("creates the first vault: key, wraps for every recipient, vault.set generation 1, mode create", async () => {
    const owner = identity(21, "Owner");
    const peer = identity(22, "Peer");
    const records: LedgerRecord[] = [record(genesis(owner))];
    let state = foldOrThrow(records);
    records.push(
      record(
        nextEntry(state, asDevice(owner), "device.add", {
          device: peer.descriptor,
          vaultAccess: true,
          via: "pairing",
          pairingId: PAIRING_ID,
        }),
      ),
    );
    state = foldOrThrow(records);
    expect(state.vault).toBeUndefined();
    const chain = new FakeChain(records, owner);
    const host = new FakeHost();
    host.createdVaultId = "vault-created-0001";
    const relay = new FakeRelay();
    const rotator = rotatorFor(owner, { host, relay, chain });

    const result = await rotator.create();

    expect(result).toEqual({ status: "created", vaultId: "vault-created-0001", generation: 1, seq: 2 });
    expect(host.methods()).toEqual(["createVaultKey", "wrapVaultKey", "configure"]);
    expect(host.call("createVaultKey")).toEqual({ accountId: ACCOUNT });
    const createWrapCall = host.call<{ vaultId: string; generation: number; recipients: { recipient: string }[] }>("wrapVaultKey");
    expect(createWrapCall.vaultId).toBe("vault-created-0001");
    expect(createWrapCall.generation).toBe(1);
    expect(createWrapCall.recipients.map((entry) => entry.recipient).sort()).toEqual(
      [owner.deviceId, peer.deviceId].sort(),
    );
    expect(host.call("configure")).toEqual({
      relayOrigin: ORIGIN,
      accountId: ACCOUNT,
      deviceId: owner.deviceId,
      vaultId: "vault-created-0001",
      generation: 1,
      mode: "create",
    });
    expect(chain.snapshot().state.vault).toMatchObject({ vaultId: "vault-created-0001", generation: 1 });
    const after = chain.snapshot().state;
    for (const recipient of [owner.deviceId, peer.deviceId]) {
      const wrap = relay.wrapFor("vault-created-0001", recipient);
      expect(wrap.generation).toBe(1);
      expect(verifyWrapObject(wrap, after, { crypto: nodeCrypto, recipient }).ok).toBe(true);
    }
  });

  it("two devices rotate at once: only one CAS wins, the loser deletes its vault and joins the winner", async () => {
    const f = fleet();
    const { records: withTrigger } = recoveryReplacement(f);
    // Both devices fold the same chain entries and share the relay's wrap store.
    const sharedRecords = [...withTrigger];
    const chainA = new FakeChain(sharedRecords, f.owner);
    const chainB = new FakeChain(sharedRecords, f.peer);
    const relay = new FakeRelay();
    let releaseStage: () => void = () => undefined;
    const stageGate = new Promise<void>((resolve) => {
      releaseStage = resolve;
    });
    const hostA = new FakeHost();
    hostA.stagedVaultId = "vault-stage-aaaa";
    hostA.reconcileOutcome = "committed";
    const hostB = new FakeHost();
    hostB.stagedVaultId = "vault-stage-bbbb";
    hostB.reconcileOutcome = "aborted";
    hostB.stageGate = stageGate;
    const rotatorA = rotatorFor(f.owner, { host: hostA, relay, chain: chainA });
    const rotatorB = rotatorFor(f.peer, { host: hostB, relay, chain: chainB });

    // B folds the pre-rotation chain and stages; it pauses there while A finishes.
    const rotatingB = rotatorB.rotate();
    await waitFor(() => hostB.calls.some((call) => call.method === "stageRotation"), "B to stage");

    const resultA = await rotatorA.rotate();
    expect(resultA).toMatchObject({ status: "committed", vaultId: "vault-stage-aaaa", generation: 2 });

    releaseStage();
    const resultB = await rotatingB;

    expect(resultA).toMatchObject({ status: "committed" });
    expect(resultB).toMatchObject({
      status: "aborted",
      oldVaultId: VAULT_ID,
      stagedVaultId: "vault-stage-bbbb",
      vaultId: "vault-stage-aaaa",
      generation: 2,
      join: { status: "joined", vaultId: "vault-stage-aaaa", generation: 2 },
    });
    // Only one vault.set was appended, by the winner.
    const vaultSets = sharedRecords.filter((entry) => entry.entry.kind === "vault.set");
    expect(vaultSets).toHaveLength(2);
    expect(vaultSets[1]?.entry.kind === "vault.set" && vaultSets[1].entry.body).toEqual({
      vaultId: "vault-stage-aaaa",
      generation: 2,
    });
    expect(chainA.snapshot().state.vault).toMatchObject({ vaultId: "vault-stage-aaaa", generation: 2, setBy: f.owner.deviceId });
    // The loser removed its staged vault and joined the winner's.
    expect(relay.deleted).toEqual(["vault-stage-bbbb"]);
    expect(hostB.call("reconcileRotation")).toEqual({ chainVaultId: "vault-stage-aaaa", chainGeneration: 2 });
    expect(hostB.call("configure")).toEqual({
      relayOrigin: ORIGIN,
      accountId: ACCOUNT,
      deviceId: f.peer.deviceId,
      vaultId: "vault-stage-aaaa",
      generation: 2,
      mode: "join",
    });
    expect(hostB.call("clear")).toEqual({ scope: "superseded", vaultId: VAULT_ID });
    // The winner's own wraps cover both devices and the recovery key in force.
    for (const recipient of [f.owner.deviceId, f.peer.deviceId, recoveryRecipientOf(recovery(72))]) {
      expect(relay.wraps.has(`vault-stage-aaaa/${recipient}`)).toBe(true);
    }
    expect(hostA.methods()).not.toContain("configure");
  });
});
