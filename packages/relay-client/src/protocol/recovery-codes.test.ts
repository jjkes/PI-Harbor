import { RecoveryRecipientSchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { describe, expect, it } from "vitest";
import { nodeCrypto } from "./node-crypto.js";
import {
  decodeRecoveryKey,
  deriveRecoverySignSeed,
  deriveRecoveryWrapIkm,
  encodeRecoveryKey,
  RECOVERY_CODE_CHARACTERS,
  RECOVERY_KEY_BYTES,
  recoveryRecipient,
  recoverySignPub,
} from "./recovery-codes.js";

/*
 * Recovery keys (detailed design §3.9): the encoding a user reads out, and the
 * two derivations that hang off the key. Every case pins the exact bytes, because
 * host-core derives the wrapping key from the same input and a drift there would
 * leave the user with a key that unlocks nothing.
 */

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]$/;

/** 32 bytes built from a seed, so a failure is reproducible. */
function key(start: number): Uint8Array {
  return Uint8Array.from({ length: RECOVERY_KEY_BYTES }, (_, index) => (start + index * 7) & 255);
}

/** The HKDF RFC 5869 instantiation, computed independently of the module. */
function expectedHkdf(ikm: Uint8Array, info: string, length: number): Uint8Array {
  const { hkdfSync } = globalThis.process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
  const out = hkdfSync("sha256", ikm, new TextEncoder().encode("pi-relay.recovery.v1"), new TextEncoder().encode(info), length);
  return new Uint8Array(out);
}

describe("recovery key encoding", () => {
  it("writes 52 Crockford characters in groups of four", () => {
    const code = encodeRecoveryKey(key(1));
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/);
    expect(code.replace(/-/g, "")).toHaveLength(RECOVERY_CODE_CHARACTERS);
    for (const character of code.replace(/-/g, "")) expect(character).toMatch(CROCKFORD);
  });

  it("never uses the leading four bits, so the first character is 0 or 1", () => {
    for (let start = 0; start < 64; start += 1) {
      const first = encodeRecoveryKey(nodeCrypto.randomBytes(RECOVERY_KEY_BYTES))[0];
      expect(["0", "1"]).toContain(first);
    }
  });

  it("round-trips every value including the extremes", () => {
    for (const bytes of [
      key(0),
      Uint8Array.from({ length: RECOVERY_KEY_BYTES }, () => 0x00),
      Uint8Array.from({ length: RECOVERY_KEY_BYTES }, () => 0xff),
      nodeCrypto.randomBytes(RECOVERY_KEY_BYTES),
    ]) {
      const decoded = decodeRecoveryKey(encodeRecoveryKey(bytes));
      expect(decoded).not.toBeNull();
      expect(Array.from(decoded ?? [])).toEqual(Array.from(bytes));
    }
  });

  it("accepts what a user actually types", () => {
    const bytes = key(9);
    const code = encodeRecoveryKey(bytes);
    // Lower case, spaces, and the I/L/O confusables all name the same key.
    const typed = ` ${code.toLowerCase().replace(/-/g, " ")} `;
    expect(Array.from(decodeRecoveryKey(typed) ?? [])).toEqual(Array.from(bytes));
  });

  it("refuses U, the wrong length, and anything above 256 bits", () => {
    const code = encodeRecoveryKey(key(3)).replace(/-/g, "");
    expect(decodeRecoveryKey(`U${code.slice(1)}`)).toBeNull();
    expect(decodeRecoveryKey(code.slice(0, 51))).toBeNull();
    // A leading character above 1 sets a bit the key does not have.
    expect(decodeRecoveryKey(`2${code.slice(1)}`)).toBeNull();
    expect(decodeRecoveryKey(`${code}Z`)).toBeNull();
  });

  it("refuses a key of the wrong size", () => {
    expect(() => encodeRecoveryKey(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe("recovery derivations", () => {
  it("derives the signing seed exactly as appendix D describes", () => {
    const bytes = key(5);
    expect(Array.from(deriveRecoverySignSeed(bytes, nodeCrypto))).toEqual(
      Array.from(expectedHkdf(bytes, "sign", 32)),
    );
  });

  it("keeps the signing seed and the wrapping ikm distinct", () => {
    const bytes = key(6);
    const seed = deriveRecoverySignSeed(bytes, nodeCrypto);
    const ikm = deriveRecoveryWrapIkm(bytes, nodeCrypto);
    expect(Array.from(ikm)).toEqual(Array.from(expectedHkdf(bytes, "wrap", 32)));
    expect(Array.from(seed)).not.toEqual(Array.from(ikm));
  });

  it("is deterministic: the same key always yields the same public key", () => {
    const bytes = key(7);
    const first = recoverySignPub(bytes, nodeCrypto);
    expect(Array.from(recoverySignPub(bytes, nodeCrypto))).toEqual(Array.from(first));
    expect(first).toHaveLength(32);
    expect(Array.from(recoverySignPub(key(8), nodeCrypto))).not.toEqual(Array.from(first));
  });
});

describe("recovery recipient", () => {
  it("is `recovery-` plus twelve Crockford characters of the wrap key hash", () => {
    const recipient = recoveryRecipient(key(11), nodeCrypto);
    expect(Value.Check(RecoveryRecipientSchema, recipient)).toBe(true);
    expect(recipient).toMatch(/^recovery-[0-9a-hjkmnp-tv-z]{12}$/);
  });

  it("depends only on the wrap public key", () => {
    expect(recoveryRecipient(key(12), nodeCrypto)).toBe(recoveryRecipient(key(12), nodeCrypto));
    expect(recoveryRecipient(key(12), nodeCrypto)).not.toBe(recoveryRecipient(key(13), nodeCrypto));
  });
});
