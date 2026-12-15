import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { nobleCrypto } from "./crypto-noble";

/*
 * T-MC-09 (android app design §3.3, §9): both platform implementations run the
 * same vectors and reach the same verdict, including the cases where the
 * shared core has to reject a non-canonical signature or a small-order point.
 *
 * The Node provider is imported here on purpose. It is the reference the app is
 * checked against, and this file is a test: `bundle-dependencies.test.ts`
 * refuses it anywhere in the shipped graph.
 */
const { nodeCrypto } = await import("@pi-harbor/relay-client/node");
const { createProtocolCore, derivePairingKeys, deviceIdFromSignPub, fingerprintOf, recoveryRecipientId } =
  await import("@pi-harbor/relay-client/protocol");

const vectorsRoot = new URL("../../../../packages/relay-client/test/vectors/", import.meta.url);

function vectors<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, vectorsRoot), "utf8")) as T;
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

function fromHex(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "hex"));
}

type EdVectors = {
  readonly rfc8032: readonly { name: string; publicKey: string; message: string; signature: string }[];
  readonly cases: readonly {
    name: string;
    publicKey: string;
    message: string;
    signature: string;
    expected: boolean;
    rule: string;
  }[];
};

type IdVectors = {
  readonly signPubHex: string;
  readonly deviceId: string;
  readonly fingerprint: string;
  readonly wrapPubHex: string;
  readonly recoveryRecipientId: string;
};

type PairingVectors = { readonly secretHex: string; readonly macKeyHex: string };

describe("noble crypto port", () => {
  it("signs byte-for-byte like the Node provider (Ed25519 is deterministic)", () => {
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const message = new TextEncoder().encode("pi-relay.cross-provider.v1");
    expect(hex(nobleCrypto.ed25519Sign(seed, message))).toBe(hex(nodeCrypto.ed25519Sign(seed, message)));
    expect(hex(nobleCrypto.ed25519PublicKey(seed))).toBe(hex(nodeCrypto.ed25519PublicKey(seed)));
  });

  it("agrees with the Node provider on every RFC 8032 and edge-case vector", () => {
    const data = vectors<EdVectors>("ed25519.json");
    const nobleCore = createProtocolCore(nobleCrypto);
    const nodeCore = createProtocolCore(nodeCrypto);

    for (const vector of data.rfc8032) {
      const pub = fromHex(vector.publicKey);
      const message = fromHex(vector.message);
      const signature = fromHex(vector.signature);
      expect({ name: vector.name, verdict: nobleCore.verifyStrict(pub, message, signature) }).toEqual({
        name: vector.name,
        verdict: true,
      });
      expect({ name: vector.name, verdict: nodeCore.verifyStrict(pub, message, signature) }).toEqual({
        name: vector.name,
        verdict: true,
      });
    }

    for (const vector of data.cases) {
      const pub = fromHex(vector.publicKey);
      const message = fromHex(vector.message);
      const signature = fromHex(vector.signature);
      const nobleVerdict = nobleCore.verifyStrict(pub, message, signature);
      const nodeVerdict = nodeCore.verifyStrict(pub, message, signature);
      expect({ case: vector.name, verdict: nobleVerdict }).toEqual({ case: vector.name, verdict: vector.expected });
      expect({ case: vector.name, verdict: nodeVerdict }).toEqual({ case: vector.name, verdict: vector.expected });
    }
  });

  it("derives the same device ids, fingerprints and recovery recipients", () => {
    const data = vectors<IdVectors>("ids.json");
    const signPub = fromHex(data.signPubHex);
    const wrapPub = fromHex(data.wrapPubHex);
    for (const provider of [nobleCrypto, nodeCrypto]) {
      expect(deviceIdFromSignPub(signPub, provider)).toBe(data.deviceId);
      expect(fingerprintOf(data.deviceId)).toBe(data.fingerprint);
      expect(recoveryRecipientId(wrapPub, provider)).toBe(data.recoveryRecipientId);
    }
  });

  it("derives the same pairing key as the HMAC/HKDF vector", () => {
    const data = vectors<PairingVectors>("pairing.json");
    const secret = fromHex(data.secretHex);
    expect(hex(derivePairingKeys(secret, nobleCrypto).macKey)).toBe(data.macKeyHex);
    expect(hex(derivePairingKeys(secret, nodeCrypto).macKey)).toBe(data.macKeyHex);
  });

  it("seals and opens AES-256-GCM identically, and reports a bad tag as null", () => {
    const key = Uint8Array.from({ length: 32 }, (_, index) => index);
    const nonce = Uint8Array.from({ length: 12 }, (_, index) => index + 100);
    const aad = new TextEncoder().encode("pi-relay.vault.v1");
    const plaintext = new TextEncoder().encode("vault material");

    const nobleSealed = nobleCrypto.aes256GcmSeal(key, nonce, aad, plaintext);
    expect(hex(nobleSealed)).toBe(hex(nodeCrypto.aes256GcmSeal(key, nonce, aad, plaintext)));
    expect(new TextDecoder().decode(nobleCrypto.aes256GcmOpen(key, nonce, aad, nobleSealed) ?? new Uint8Array())).toBe(
      "vault material",
    );

    const tampered = new Uint8Array(nobleSealed);
    tampered[tampered.length - 1] ^= 0xff;
    expect(nobleCrypto.aes256GcmOpen(key, nonce, aad, tampered)).toBeNull();
    expect(nodeCrypto.aes256GcmOpen(key, nonce, aad, tampered)).toBeNull();
  });

  it("agrees on X25519 shared secrets and on HKDF with an empty salt", () => {
    const alice = Uint8Array.from({ length: 32 }, (_, index) => index + 7);
    const bob = Uint8Array.from({ length: 32 }, (_, index) => 200 - index);

    const alicePub = nobleCrypto.x25519PublicKey(alice);
    expect(hex(alicePub)).toBe(hex(nodeCrypto.x25519PublicKey(alice)));

    const nobleShared = nobleCrypto.x25519(alice, nobleCrypto.x25519PublicKey(bob));
    const nodeShared = nodeCrypto.x25519(alice, nodeCrypto.x25519PublicKey(bob));
    expect(hex(nobleShared)).toBe(hex(nodeShared));

    const info = new TextEncoder().encode("pi-relay.hkdf.v1");
    const emptySalt = new Uint8Array(0);
    expect(hex(nobleCrypto.hkdfSha256(nobleShared, emptySalt, info, 32))).toBe(
      hex(nodeCrypto.hkdfSha256(nodeShared, emptySalt, info, 32)),
    );
  });
});
