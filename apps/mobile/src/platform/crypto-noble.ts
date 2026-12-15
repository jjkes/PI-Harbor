import { gcm } from "@noble/ciphers/aes.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import type { CryptoProvider } from "@pi-harbor/relay-client/protocol";

/*
 * The Hermes implementation of the relay protocol's crypto port (android app
 * design §3.3). It is the same interface Desktop fills with `node:crypto`; the
 * strict Ed25519 checks that distinguish the two are in the shared core
 * (`verifyStrict`), not here, so this file stays a thin primitive wrapper.
 */

const SEED_BYTES = 32;
const HALF_SIGNATURE_BYTES = 32;
const ORDER = ed25519.Point.CURVE().n;

function toBigIntLE(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index] as number);
  return value;
}

/**
 * The RFC 8032 cofactorless verification equation, `[S]B == R + [k]A`, with
 * `k = SHA-512(R || A || M) mod L`.
 *
 * noble checks the cofactored equation (`[h][S]B == [h](R + [k]A)`), which
 * accepts signatures whose `R` or `A` carries a torsion component; Node's
 * OpenSSL — and therefore Desktop, the relay and the trusted ledger — uses the
 * cofactorless one. The published edge-case vectors (`speccheck case 3` in,
 * `case 4` out) differ exactly here, so the app checks the equation itself
 * instead of inheriting a library default (T-MC-09).
 */
function satisfiesCofactorlessEquation(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const rBytes = signature.subarray(0, HALF_SIGNATURE_BYTES);
  const s = toBigIntLE(signature.subarray(HALF_SIGNATURE_BYTES));
  if (s >= ORDER) return false;
  const challenge = new Uint8Array(HALF_SIGNATURE_BYTES * 2 + message.length);
  challenge.set(rBytes, 0);
  challenge.set(publicKey, HALF_SIGNATURE_BYTES);
  challenge.set(message, HALF_SIGNATURE_BYTES * 2);
  const k = toBigIntLE(sha512(challenge)) % ORDER;
  const a = ed25519.Point.fromBytes(publicKey);
  const r = ed25519.Point.fromBytes(rBytes);
  return r.add(a.multiplyUnsafe(k)).subtract(ed25519.Point.BASE.multiplyUnsafe(s)).is0();
}

/**
 * Randomness needs a `crypto.getRandomValues` polyfill on Hermes
 * (`react-native-get-random-values`, installed by the app entry). Reading it
 * lazily keeps this module importable under Node for the cross-provider
 * vectors, where the global already exists.
 */
function random(n: number): Uint8Array {
  return randomBytes(n);
}

export const nobleCrypto: CryptoProvider = {
  randomBytes(n) {
    return random(n);
  },

  sha256(data) {
    return sha256(data);
  },

  hmacSha256(key, data) {
    return hmac(sha256, key, data);
  },

  /**
   * One HKDF-SHA-256 call, extract then expand, as `node:crypto`'s `hkdfSync`
   * does. An empty salt means "not provided", which RFC 5869 defines as
   * HashLen zero bytes; noble takes `undefined` for exactly that.
   */
  hkdfSha256(ikm, salt, info, length) {
    return hkdf(sha256, ikm, salt.length === 0 ? undefined : salt, info, length);
  },

  ed25519GenerateSeed() {
    return random(SEED_BYTES);
  },

  ed25519PublicKey(seed) {
    return ed25519.getPublicKey(seed);
  },

  ed25519Sign(seed, message) {
    return ed25519.sign(message, seed);
  },

  /**
   * Native Ed25519 verification only: `false` for anything the library cannot
   * check, never an exception. The canonical-encoding and small-order rules
   * live in the shared core's `verifyStrict`.
   *
   * noble's own check runs the cofactored equation, so the cofactorless one is
   * checked on top of it to reach the verdict Node reaches (see
   * `satisfiesCofactorlessEquation`).
   */
  ed25519Verify(publicKey, message, signature) {
    try {
      if (!ed25519.verify(signature, message, publicKey)) return false;
      return satisfiesCofactorlessEquation(publicKey, message, signature);
    } catch {
      return false;
    }
  },

  x25519PublicKey(privateKey) {
    return x25519.getPublicKey(privateKey);
  },

  x25519(privateKey, publicKey) {
    return x25519.getSharedSecret(privateKey, publicKey);
  },

  /** Returns `ciphertext || 16-byte tag`, as the port requires. */
  aes256GcmSeal(key, nonce, aad, plaintext) {
    return gcm(key, nonce, aad).encrypt(plaintext);
  },

  aes256GcmOpen(key, nonce, aad, sealed) {
    try {
      return gcm(key, nonce, aad).decrypt(sealed);
    } catch {
      // Authentication failure is `null`, not an exception (port contract).
      return null;
    }
  },
};
