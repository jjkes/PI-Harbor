import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type LedgerEntry, SIGNING_CONTEXTS, type WrapObject } from "@pi-harbor/shared/relay";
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
  timePlus,
} from "../test/ledger-fixtures.js";
import { decodeBase64Url, encodeBase64Url } from "./protocol/encoding.js";
import { recoveryRecipientId } from "./protocol/ids.js";
import { applyRecord, foldLedger, RECOVERY_PENDING_MS, type TrustState } from "./protocol/ledger-fold.js";
import { nodeCrypto } from "./protocol/node-crypto.js";
import { signContent, verifyContent } from "./protocol/signing.js";
import {
  signWrapObject,
  verifyWrapObject,
  type WrapDraft,
  type WrapRecipient,
  type WrapSigner,
  type WrapVerification,
  wrapContentOf,
  wrapCtHash,
  wrapRecipients,
} from "./vault-keys.js";

/*
 * T-RC-19 (detailed design §3.14): a wrap object is refused when its signer is
 * not trusted or has no vault access, or when `vaultId` or `generation` do not
 * match the chain. The sealing itself lives in host-core (§6.7); the byte
 * layout relay-client hashes and the signed content are pinned here.
 */

const VAULT_ID = "vault-1";
const PAIRING_ID = "AAAAAAAAAAA";

/*
 * The seal vector host-core has to produce for `enc = 00..1f` and
 * `ct = 80..af` (a 32-byte key plus the 16-byte GCM tag). `ctHash` is the
 * unpadded base64url of `SHA-256(enc || ct)`; the hex digest was computed with
 * `node:crypto`, independently of the provider passed to the module.
 */
const SEALED = {
  enc: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  ct: "gIGCg4SFhoeIiYqLjI2Oj5CRkpOUlZaXmJmam5ydnp-goaKjpKWmp6ipqqusra6v",
  ctHash: "d5VJ5Daqv1VvQP4HEJYIbyCENkpMzTL5mrfDOxqAzws",
  ctHashHex: "779549e436aabf556f40fe071096086f2084364a4ccd32f99ab7c33b1a80cf0b",
} as const;

function foldOk(result: ReturnType<typeof foldLedger>): TrustState {
  if (!result.ok) throw new Error(`fixture ledger failed at ${result.seq}: ${result.reason}`);
  return result.state;
}

function apply(state: TrustState, entry: LedgerEntry, at = BASE_TIME): TrustState {
  const result = applyRecord(state, record(entry, at), { crypto: nodeCrypto });
  if (!result.ok) throw new Error(`fixture ledger failed at ${result.seq}: ${result.reason}`);
  return result.state;
}

interface Fleet {
  readonly state: TrustState;
  /** Wrote the genesis and vault.set entries; holds vault access. */
  readonly owner: TestIdentity;
  /** Paired device that holds vault access. */
  readonly peer: TestIdentity;
  /** Paired device without vault access. */
  readonly viewer: TestIdentity;
  /** Paired device without a wrapping key, so it cannot hold vault access. */
  readonly phone: TestIdentity;
  readonly recoveryKey: TestRecovery;
}

function phoneIdentity(seed: number): TestIdentity {
  const device = identity(seed, "Phone");
  return { ...device, descriptor: { ...device.descriptor, hostId: null, wrapPub: null } };
}

function fleet(options: { vault?: boolean; recoveryKey?: boolean } = {}): Fleet {
  const owner = identity(1, "Owner");
  const peer = identity(2, "Peer");
  const viewer = identity(3, "Viewer");
  const phone = phoneIdentity(4);
  const recoveryKey = recovery(70);
  let state = foldOk(
    foldLedger([record(genesis(owner, options.recoveryKey === false ? undefined : recoveryKey))], { crypto: nodeCrypto }),
  );
  state = apply(
    state,
    nextEntry(state, asDevice(owner), "device.add", {
      device: peer.descriptor,
      vaultAccess: true,
      via: "pairing",
      pairingId: PAIRING_ID,
    }),
  );
  state = apply(
    state,
    nextEntry(state, asDevice(owner), "device.add", {
      device: viewer.descriptor,
      vaultAccess: false,
      via: "pairing",
      pairingId: PAIRING_ID,
    }),
  );
  state = apply(
    state,
    nextEntry(state, asDevice(owner), "device.add", {
      device: phone.descriptor,
      vaultAccess: false,
      via: "pairing",
      pairingId: PAIRING_ID,
    }),
  );
  if (options.vault !== false) {
    state = apply(state, nextEntry(state, asDevice(owner), "vault.set", { vaultId: VAULT_ID, generation: 1 }));
  }
  return { state, owner, peer, viewer, phone, recoveryKey };
}

function draft(recipient: string, overrides: Partial<WrapDraft> = {}): WrapDraft {
  return {
    account: ACCOUNT,
    vaultId: VAULT_ID,
    generation: 1,
    recipient,
    enc: SEALED.enc,
    ct: SEALED.ct,
    ...overrides,
  };
}

function signerOf(device: TestIdentity): WrapSigner {
  return { deviceId: device.deviceId, signSeed: device.seed };
}

function sign(device: TestIdentity, recipient: string, overrides: Partial<WrapDraft> = {}): WrapObject {
  return signWrapObject(nodeCrypto, signerOf(device), draft(recipient, overrides));
}

function verify(wrap: unknown, state: TrustState, recipient: string, wrapper?: string): WrapVerification {
  return verifyWrapObject(wrap, state, { crypto: nodeCrypto, recipient, ...(wrapper === undefined ? {} : { wrapper }) });
}

function accepted(result: WrapVerification): WrapObject {
  if (!result.ok) throw new Error(`expected the wrap to verify, got ${result.reason}`);
  return result.wrap;
}

function rejectedReason(result: WrapVerification): string {
  if (result.ok) throw new Error("expected the wrap to be rejected");
  expect(result.code).toBe("VAULT_KEY_UNTRUSTED");
  return result.reason;
}

function wrapPubOf(device: TestIdentity): string {
  if (device.descriptor.wrapPub === null) throw new Error("fixture device has no wrapping key");
  return device.descriptor.wrapPub;
}

function recoveryRecipientOf(key: TestRecovery): string {
  const wrapPub = decodeBase64Url(key.descriptor.wrapPub, 32);
  if (wrapPub === null) throw new Error("fixture recovery key has no wrapping key");
  return recoveryRecipientId(wrapPub, nodeCrypto);
}

function recoveryEntries(state: TrustState, at: string): WrapRecipient[] {
  return wrapRecipients(state, at, nodeCrypto).filter((entry) => entry.recipient.startsWith("recovery-"));
}

describe("T-RC-19: vault key wrap objects", () => {
  it("signs and verifies a wrap under pi-relay.wrap.v1", () => {
    const f = fleet();
    const wrap = sign(f.owner, f.peer.deviceId);
    expect(wrap).toMatchObject({
      v: 1,
      account: ACCOUNT,
      vaultId: VAULT_ID,
      generation: 1,
      recipient: f.peer.deviceId,
      enc: SEALED.enc,
      ct: SEALED.ct,
      ctHash: SEALED.ctHash,
      wrapper: f.owner.deviceId,
    });
    const content = wrapContentOf(wrap);
    expect(Object.keys(content).sort()).toEqual(["account", "ctHash", "enc", "generation", "recipient", "vaultId"]);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.wrap, content, f.owner.signPub, wrap.sig)).toBe(true);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.ledger, content, f.owner.signPub, wrap.sig)).toBe(false);
    expect(accepted(verify(wrap, f.state, f.peer.deviceId))).toEqual(wrap);
  });

  it("addresses a wrap to the recovery recipient id", () => {
    const f = fleet();
    const recipient = recoveryRecipientOf(f.recoveryKey);
    expect(recipient).toMatch(/^recovery-[0-9a-hjkmnp-tv-z]{12}$/);
    const wrap = sign(f.owner, recipient);
    expect(accepted(verify(wrap, f.state, recipient)).recipient).toBe(recipient);
  });

  it("hashes the sealed bytes the way host-core will (ctHash layout vector; HPKE sealing is not in host-core yet)", () => {
    const enc = Uint8Array.from({ length: 32 }, (_, index) => index);
    const ct = Uint8Array.from({ length: 48 }, (_, index) => 0x80 + index);
    expect(Buffer.from(enc).toString("hex")).toBe("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    expect(
      Buffer.from(ct).toString("hex"),
    ).toBe("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeaf");
    const digest = createHash("sha256")
      .update(Buffer.concat([Buffer.from(enc), Buffer.from(ct)]))
      .digest();
    expect(digest.toString("hex")).toBe(SEALED.ctHashHex);
    expect(encodeBase64Url(enc)).toBe(SEALED.enc);
    expect(encodeBase64Url(ct)).toBe(SEALED.ct);
    expect(wrapCtHash(enc, ct, nodeCrypto)).toBe(SEALED.ctHash);
    // enc comes first: the reversed concatenation is a different hash.
    expect(wrapCtHash(ct, enc, nodeCrypto)).not.toBe(SEALED.ctHash);
  });

  it("signs the sealed result host-core returns and refuses a disagreeing ctHash", () => {
    const f = fleet();
    // `configSync.account.wrapVaultKey` returns `{ recipient, enc, ct, ctHash }` (§6.8).
    const sealedResult = { recipient: f.peer.deviceId, enc: SEALED.enc, ct: SEALED.ct, ctHash: SEALED.ctHash };
    const wrap = signWrapObject(nodeCrypto, signerOf(f.owner), {
      account: ACCOUNT,
      vaultId: VAULT_ID,
      generation: 1,
      ...sealedResult,
    });
    expect(wrap.ctHash).toBe(SEALED.ctHash);
    expect(accepted(verify(wrap, f.state, f.peer.deviceId)).ct).toBe(SEALED.ct);

    expect(() =>
      signWrapObject(nodeCrypto, signerOf(f.owner), {
        account: ACCOUNT,
        vaultId: VAULT_ID,
        generation: 1,
        ...sealedResult,
        ctHash: encodeBase64Url(new Uint8Array(32)),
      }),
    ).toThrow(RangeError);
  });

  it("refuses to sign input that is not a wrap the schema accepts", () => {
    const f = fleet();
    expect(() =>
      signWrapObject(nodeCrypto, signerOf(f.owner), draft(f.peer.deviceId, { enc: encodeBase64Url(new Uint8Array(31)) })),
    ).toThrow(TypeError);
    expect(() => signWrapObject(nodeCrypto, signerOf(f.owner), draft(f.peer.deviceId, { ct: "" }))).toThrow(TypeError);
    expect(() => signWrapObject(nodeCrypto, signerOf(f.owner), draft("not-a-recipient"))).toThrow(TypeError);
    expect(() =>
      signWrapObject(nodeCrypto, { deviceId: "not a device id", signSeed: f.owner.seed }, draft(f.peer.deviceId)),
    ).toThrow(TypeError);
  });

  it("rejects a signer that is not a trusted device, including one removed after signing (§3.16 item 9)", () => {
    const f = fleet();
    const outsider = identity(90, "Outsider");
    expect(rejectedReason(verify(sign(outsider, f.peer.deviceId), f.state, f.peer.deviceId))).toBe("unknown_wrapper");

    const before = sign(f.peer, f.owner.deviceId);
    expect(verify(before, f.state, f.owner.deviceId).ok).toBe(true);
    const afterRemoval = apply(
      f.state,
      nextEntry(f.state, asDevice(f.owner), "device.remove", { deviceId: f.peer.deviceId, reason: "lost" }),
    );
    expect(rejectedReason(verify(before, afterRemoval, f.owner.deviceId))).toBe("unknown_wrapper");
  });

  it("rejects a signer without vault access, and one whose vault access was revoked after signing", () => {
    const f = fleet();
    expect(rejectedReason(verify(sign(f.viewer, f.peer.deviceId), f.state, f.peer.deviceId))).toBe(
      "vault_access_required",
    );
    expect(rejectedReason(verify(sign(f.phone, f.peer.deviceId), f.state, f.peer.deviceId))).toBe(
      "vault_access_required",
    );

    const peerWrap = sign(f.peer, f.owner.deviceId);
    expect(verify(peerWrap, f.state, f.owner.deviceId).ok).toBe(true);
    const revoked = apply(
      f.state,
      nextEntry(f.state, asDevice(f.owner), "device.update", { deviceId: f.peer.deviceId, vaultAccess: false }),
    );
    expect(rejectedReason(verify(peerWrap, revoked, f.owner.deviceId))).toBe("vault_access_required");
  });

  it("rejects a wrap whose wrapper is not the device that signed it", () => {
    const f = fleet();
    const honest = sign(f.owner, f.peer.deviceId);
    // Another trusted device named as `wrapper`, with the original signature.
    expect(rejectedReason(verify({ ...honest, wrapper: f.peer.deviceId }, f.state, f.peer.deviceId))).toBe(
      "invalid_signature",
    );
    // Signed with another device's seed while still claiming the owner as wrapper.
    const signedByPeer = signWrapObject(nodeCrypto, signerOf(f.peer), draft(f.peer.deviceId));
    expect(rejectedReason(verify({ ...signedByPeer, wrapper: f.owner.deviceId }, f.state, f.peer.deviceId))).toBe(
      "invalid_signature",
    );
    // When the caller knows which device must have wrapped it, a different wrapper is refused outright.
    expect(rejectedReason(verify(honest, f.state, f.peer.deviceId, f.peer.deviceId))).toBe("wrapper_mismatch");
  });

  it("rejects a wrapper whose key does not derive to the claimed device id", () => {
    const f = fleet();
    // A state record carrying another device's public key: fold rejects such
    // chains; the wrap verifier refuses the mismatch on its own as well.
    const devices = new Map(f.state.devices);
    const owner = devices.get(f.owner.deviceId);
    if (owner === undefined) throw new Error("fixture");
    devices.set(f.owner.deviceId, { ...owner, descriptor: { ...owner.descriptor, signPub: f.peer.signPubText } });
    const inconsistent: TrustState = { ...f.state, devices };
    const signedByPeerKey = signWrapObject(nodeCrypto, signerOf(f.peer), draft(f.peer.deviceId));
    expect(rejectedReason(verify({ ...signedByPeerKey, wrapper: f.owner.deviceId }, inconsistent, f.peer.deviceId))).toBe(
      "wrapper_mismatch",
    );
  });

  it("rejects a wrap for another account, vault id or generation", () => {
    const f = fleet();
    const otherAccount = "OTk5OTk5OTk5OTk5OTk5OQ";
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId, { account: otherAccount }), f.state, f.peer.deviceId))).toBe(
      "account_mismatch",
    );
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId, { vaultId: "vault-2" }), f.state, f.peer.deviceId))).toBe(
      "vault_id_mismatch",
    );
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId, { generation: 2 }), f.state, f.peer.deviceId))).toBe(
      "generation_mismatch",
    );
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId, { generation: 0 }), f.state, f.peer.deviceId))).toBe(
      "generation_mismatch",
    );

    const noVault = fleet({ vault: false });
    expect(rejectedReason(verify(sign(noVault.owner, noVault.peer.deviceId), noVault.state, noVault.peer.deviceId))).toBe(
      "no_vault",
    );

    // Once the chain points at a newer vault.set, older wraps are refused.
    const nextGeneration = apply(
      f.state,
      nextEntry(f.state, asDevice(f.owner), "vault.set", { vaultId: VAULT_ID, generation: 2 }),
    );
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId), nextGeneration, f.peer.deviceId))).toBe(
      "generation_mismatch",
    );
    const rotated = apply(f.state, nextEntry(f.state, asDevice(f.owner), "vault.set", { vaultId: "vault-2", generation: 2 }));
    expect(rejectedReason(verify(sign(f.owner, f.peer.deviceId), rotated, f.peer.deviceId))).toBe("vault_id_mismatch");
    expect(verify(sign(f.owner, f.peer.deviceId, { vaultId: "vault-2", generation: 2 }), rotated, f.peer.deviceId).ok).toBe(
      true,
    );
  });

  it("rejects a wrap for another recipient and a bad ctHash", () => {
    const f = fleet();
    const wrap = sign(f.owner, f.peer.deviceId);
    expect(rejectedReason(verify(wrap, f.state, f.owner.deviceId))).toBe("wrong_recipient");

    // A trusted signer that signs a ctHash which is not SHA-256(enc || ct).
    const wrongHash = encodeBase64Url(new Uint8Array(32).fill(7));
    const content = { ...wrapContentOf(wrap), ctHash: wrongHash };
    const sig = signContent(nodeCrypto, f.owner.seed, SIGNING_CONTEXTS.wrap, content);
    expect(rejectedReason(verify({ ...wrap, ctHash: wrongHash, sig }, f.state, f.peer.deviceId))).toBe(
      "ct_hash_mismatch",
    );

    // The sealed bytes changed after signing: they no longer hash to ctHash.
    const tamperedCt = encodeBase64Url(Uint8Array.from({ length: 48 }, (_, index) => 0x80 + index + 1));
    expect(rejectedReason(verify({ ...wrap, ct: tamperedCt }, f.state, f.peer.deviceId))).toBe("ct_hash_mismatch");
  });

  it("rejects a tampered signature and anything that is not a wrap object", () => {
    const f = fleet();
    const wrap = sign(f.owner, f.peer.deviceId);
    const signature = decodeBase64Url(wrap.sig, 64);
    if (signature === null) throw new Error("fixture");
    const flipped = signature.slice();
    flipped[0] = flipped[0]! ^ 0x01;
    expect(rejectedReason(verify({ ...wrap, sig: encodeBase64Url(flipped) }, f.state, f.peer.deviceId))).toBe(
      "invalid_signature",
    );

    expect(rejectedReason(verify({ ...wrap, v: 2 }, f.state, f.peer.deviceId))).toBe("invalid_wrap");
    expect(rejectedReason(verify({ ...wrap, extra: true }, f.state, f.peer.deviceId))).toBe("invalid_wrap");
    expect(rejectedReason(verify({ ...wrap, ct: "" }, f.state, f.peer.deviceId))).toBe("invalid_wrap");
    expect(rejectedReason(verify(null, f.state, f.peer.deviceId))).toBe("invalid_wrap");
    expect(rejectedReason(verify("wrap", f.state, f.peer.deviceId))).toBe("invalid_wrap");
  });

  it("computes recipients as the vault-access devices plus the recovery key in force", () => {
    const f = fleet();
    const expectedDevices: WrapRecipient[] = [
      { recipient: f.owner.deviceId, wrapPub: wrapPubOf(f.owner) },
      { recipient: f.peer.deviceId, wrapPub: wrapPubOf(f.peer) },
    ].sort((left, right) => (left.recipient < right.recipient ? -1 : 1));
    expect(wrapRecipients(f.state, BASE_TIME, nodeCrypto)).toEqual([
      ...expectedDevices,
      { recipient: recoveryRecipientOf(f.recoveryKey), wrapPub: f.recoveryKey.descriptor.wrapPub },
    ]);
    const recipients = wrapRecipients(f.state, BASE_TIME, nodeCrypto);
    const ids = recipients.map((entry) => entry.recipient);
    expect(ids).not.toContain(f.viewer.deviceId);
    expect(ids).not.toContain(f.phone.deviceId);
    expect(ids.at(-1)).toMatch(/^recovery-[0-9a-hjkmnp-tv-z]{12}$/);
  });

  it("follows the recovery key in force, including the 72-hour wait", () => {
    const owner = identity(11, "Owner");
    const pending = recovery(71);
    let state = foldOk(foldLedger([record(genesis(owner))], { crypto: nodeCrypto }));
    state = apply(
      state,
      nextEntry(state, asDevice(owner), "recovery.set", { recovery: pending.descriptor }, { cosignNew: pending }),
    );
    expect(recoveryEntries(state, BASE_TIME)).toEqual([]);
    expect(recoveryEntries(state, timePlus(RECOVERY_PENDING_MS - 1))).toEqual([]);
    expect(recoveryEntries(state, timePlus(RECOVERY_PENDING_MS))).toEqual([
      { recipient: recoveryRecipientOf(pending), wrapPub: pending.descriptor.wrapPub },
    ]);

    // An active key is replaced at once when the old key co-signs; the old recipient drops out.
    const active = recovery(72);
    const replacement = recovery(73);
    let withActive = foldOk(foldLedger([record(genesis(owner, active))], { crypto: nodeCrypto }));
    expect(recoveryEntries(withActive, BASE_TIME)).toEqual([
      { recipient: recoveryRecipientOf(active), wrapPub: active.descriptor.wrapPub },
    ]);
    withActive = apply(
      withActive,
      nextEntry(
        withActive,
        asDevice(owner),
        "recovery.set",
        { recovery: replacement.descriptor },
        { cosignNew: replacement, cosignOld: active },
      ),
    );
    expect(recoveryEntries(withActive, BASE_TIME)).toEqual([
      { recipient: recoveryRecipientOf(replacement), wrapPub: replacement.descriptor.wrapPub },
    ]);
  });

  it("drops removed devices and revoked vault access from the recipients", () => {
    const f = fleet();
    expect(wrapRecipients(f.state, BASE_TIME, nodeCrypto).map((entry) => entry.recipient)).toContain(f.peer.deviceId);
    const removed = apply(
      f.state,
      nextEntry(f.state, asDevice(f.owner), "device.remove", { deviceId: f.peer.deviceId, reason: "lost" }),
    );
    expect(wrapRecipients(removed, BASE_TIME, nodeCrypto).map((entry) => entry.recipient)).not.toContain(f.peer.deviceId);
    const revoked = apply(
      f.state,
      nextEntry(f.state, asDevice(f.owner), "device.update", { deviceId: f.peer.deviceId, vaultAccess: false }),
    );
    expect(wrapRecipients(revoked, BASE_TIME, nodeCrypto).map((entry) => entry.recipient)).not.toContain(f.peer.deviceId);
  });

  it("skips a vault-access device without a wrap key, which the fold forbids", () => {
    const f = fleet();
    const devices = new Map(f.state.devices);
    const phone = devices.get(f.phone.deviceId);
    if (phone === undefined) throw new Error("fixture");
    devices.set(f.phone.deviceId, { ...phone, vaultAccess: true });
    const state: TrustState = { ...f.state, devices };
    expect(wrapRecipients(state, BASE_TIME, nodeCrypto).map((entry) => entry.recipient)).not.toContain(f.phone.deviceId);

    // The same grant through the ledger is refused: no vault access without a wrapping key.
    const grant = nextEntry(f.state, asDevice(f.owner), "device.update", {
      deviceId: f.phone.deviceId,
      vaultAccess: true,
    });
    const result = applyRecord(f.state, record(grant), { crypto: nodeCrypto });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_record");
  });
});
