import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  sign as nodeSign,
  timingSafeEqual,
  verify as nodeVerify,
} from "node:crypto";

import type { CryptoProvider } from "./crypto.js";
import { ed25519PrivateKeyFromRaw, ed25519PublicKeyFromRaw, rawPublicKey, x25519PrivateKeyFromRaw, x25519PublicKeyFromRaw } from "./node-keys.js";

const AES_TAG_BYTES = 16;

function bytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
}

/**
 * Node implementation of the platform port. Desktop and relay-server use it;
 * the mobile app supplies the noble equivalent.
 */
export const nodeCrypto: CryptoProvider = {
  randomBytes(n) {
    return new Uint8Array(nodeRandomBytes(n));
  },

  sha256(data) {
    return new Uint8Array(createHash("sha256").update(data).digest());
  },

  hmacSha256(key, data) {
    return new Uint8Array(createHmac("sha256", key).update(data).digest());
  },

  hkdfSha256(ikm, salt, info, length) {
    return bytes(hkdfSync("sha256", ikm, salt, info, length));
  },

  ed25519GenerateSeed() {
    return new Uint8Array(nodeRandomBytes(32));
  },

  ed25519PublicKey(seed) {
    return rawPublicKey(createPublicKey(ed25519PrivateKeyFromRaw(seed)));
  },

  ed25519Sign(seed, message) {
    return new Uint8Array(nodeSign(null, message, ed25519PrivateKeyFromRaw(seed)));
  },

  ed25519Verify(publicKey, message, signature) {
    // The native check only. `verifyStrict` in the protocol core adds the
    // canonical-encoding and small-order checks on top of it, so both platform
    // implementations reach the same verdict (T-MC-09).
    try {
      return nodeVerify(null, message, ed25519PublicKeyFromRaw(publicKey), signature);
    } catch {
      // A canonical encoding that is not a curve point has no valid signature.
      return false;
    }
  },

  x25519PublicKey(privateKey) {
    return rawPublicKey(createPublicKey(x25519PrivateKeyFromRaw(privateKey)));
  },

  x25519(privateKey, publicKey) {
    return new Uint8Array(
      diffieHellman({
        privateKey: x25519PrivateKeyFromRaw(privateKey),
        publicKey: x25519PublicKeyFromRaw(publicKey),
      }),
    );
  },

  aes256GcmSeal(key, nonce, aad, plaintext) {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const sealed = new Uint8Array(ciphertext.length + AES_TAG_BYTES);
    sealed.set(ciphertext, 0);
    sealed.set(tag, ciphertext.length);
    return sealed;
  },

  aes256GcmOpen(key, nonce, aad, sealed) {
    if (sealed.length < AES_TAG_BYTES) return null;
    const ciphertext = sealed.subarray(0, sealed.length - AES_TAG_BYTES);
    const tag = sealed.subarray(sealed.length - AES_TAG_BYTES);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
    } catch {
      return null;
    }
  },
};

/** Constant-time comparison helper for callers that verify MACs. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
