import { verify } from "node:crypto";
import { ed25519PublicKeyFromRaw } from "./keys.js";

const P = 2n ** 255n - 19n;
/** Order of the prime-order subgroup. */
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const Y_MASK = (1n << 255n) - 1n;

/**
 * Canonical encodings of the eight small-order points (the 8-torsion
 * subgroup). The two points with x = 0 have no second canonical encoding,
 * because their sign bit must be clear.
 */
const SMALL_ORDER = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
]);

/**
 * Ed25519 verification that does not rely on the native implementation's
 * handling of edge cases (detailed design §3.2). The entry hash covers the
 * signature, so a second valid encoding of a signature would be a second
 * entry. Before the native check it requires:
 *
 * 1. a 32-byte key and a 64-byte signature;
 * 2. `S < L`;
 * 3. canonical `A` and `R`: `y < p`, and no set sign bit when `x = 0`;
 * 4. neither `A` nor `R` among the small-order points.
 */
export function verifyStrict(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (pub.length !== 32 || sig.length !== 64) return false;
  const r = sig.subarray(0, 32);
  if (littleEndian(sig.subarray(32)) >= L) return false;
  if (!isCanonicalPoint(pub) || !isCanonicalPoint(r)) return false;
  if (SMALL_ORDER.has(toHex(pub)) || SMALL_ORDER.has(toHex(r))) return false;
  try {
    return verify(null, msg, ed25519PublicKeyFromRaw(pub), sig);
  } catch {
    // A key that is canonical but not a curve point has no valid signature.
    return false;
  }
}

function isCanonicalPoint(encoding: Uint8Array): boolean {
  const y = littleEndian(encoding) & Y_MASK;
  if (y >= P) return false;
  const signBit = (encoding[31] & 0x80) !== 0;
  // x is zero exactly when y = ±1, and a zero x has no negative.
  return !(signBit && (y === 1n || y === P - 1n));
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index]);
  return value;
}

function toHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}
