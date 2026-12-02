import { describe, expect, it } from "vitest";

import { nodeCrypto } from "./node-crypto.js";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(seed: number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, index) => (seed + index) & 255);
}

describe("node crypto provider", () => {
  it("matches the published SHA-256 and HMAC vectors", () => {
    expect(hex(nodeCrypto.sha256(new TextEncoder().encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(hex(nodeCrypto.hmacSha256(new Uint8Array(20).fill(0x0b), new TextEncoder().encode("Hi There")))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
  });

  it("matches RFC 5869 HKDF test case 1", () => {
    const ikm = new Uint8Array(22).fill(0x0b);
    const salt = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c]);
    const info = Uint8Array.from([0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9]);
    expect(hex(nodeCrypto.hkdfSha256(ikm, salt, info, 42))).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });

  it("signs and verifies Ed25519, rejecting a modified message", () => {
    const seed = bytes(7);
    const publicKey = nodeCrypto.ed25519PublicKey(seed);
    const message = new TextEncoder().encode("relay");
    const signature = nodeCrypto.ed25519Sign(seed, message);
    expect(signature).toHaveLength(64);
    expect(nodeCrypto.ed25519Verify(publicKey, message, signature)).toBe(true);
    expect(nodeCrypto.ed25519Verify(publicKey, new TextEncoder().encode("relays"), signature)).toBe(false);
  });

  it("derives the same X25519 shared secret from both sides", () => {
    const a = bytes(1);
    const b = bytes(65);
    const sharedA = nodeCrypto.x25519(a, nodeCrypto.x25519PublicKey(b));
    const sharedB = nodeCrypto.x25519(b, nodeCrypto.x25519PublicKey(a));
    expect(hex(sharedA)).toBe(hex(sharedB));
    expect(sharedA).toHaveLength(32);
  });

  it("round-trips AES-256-GCM and rejects tampering", () => {
    const key = new Uint8Array(32).fill(3);
    const nonce = new Uint8Array(12).fill(4);
    const aad = new TextEncoder().encode("header");
    const plaintext = new TextEncoder().encode("secret");
    const sealed = nodeCrypto.aes256GcmSeal(key, nonce, aad, plaintext);
    expect(new TextDecoder().decode(nodeCrypto.aes256GcmOpen(key, nonce, aad, sealed)!)).toBe("secret");
    sealed[0] ^= 1;
    expect(nodeCrypto.aes256GcmOpen(key, nonce, aad, sealed)).toBeNull();
  });
});
