import { describe, expect, it } from "vitest";
import {
  ed25519PrivateKeyFromRaw,
  ed25519PublicKeyFromRaw,
  rawPrivateKey,
  rawPublicKey,
  x25519PrivateKeyFromRaw,
  x25519PublicKeyFromRaw,
} from "./node-keys.js";

describe("raw key DER conversion", () => {
  it("round-trips Ed25519 private and public keys", () => {
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
    const privateKey = ed25519PrivateKeyFromRaw(seed);
    const publicKey = ed25519PublicKeyFromRaw(rawPublicKey(privateKey));
    expect(rawPrivateKey(privateKey)).toEqual(seed);
    expect(rawPublicKey(publicKey)).toEqual(rawPublicKey(privateKey));
    expect(rawPublicKey(privateKey)).toHaveLength(32);
  });

  it("round-trips X25519 private and public keys", () => {
    const secret = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
    const privateKey = x25519PrivateKeyFromRaw(secret);
    const publicKey = x25519PublicKeyFromRaw(rawPublicKey(privateKey));
    expect(rawPrivateKey(privateKey)).toEqual(secret);
    expect(rawPublicKey(publicKey)).toEqual(rawPublicKey(privateKey));
  });

  it("rejects wrong lengths and non-private keys where required", () => {
    expect(() => ed25519PrivateKeyFromRaw(new Uint8Array(31))).toThrow(RangeError);
    expect(() => x25519PublicKeyFromRaw(new Uint8Array(31))).toThrow(RangeError);
    expect(() => rawPrivateKey(ed25519PublicKeyFromRaw(new Uint8Array(32)))).toThrow(TypeError);
  });
});
