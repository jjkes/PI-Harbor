import type { CryptoProvider } from "./crypto.js";
import { DEVICE_ID_PATTERN } from "@pi-harbor/shared/relay";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const DEVICE_ID = new RegExp(DEVICE_ID_PATTERN);
const DEVICE_ID_CHARS = 26;
const FINGERPRINT_CHARS = 12;
const RECOVERY_ID_CHARS = 12;

/**
 * Lowercase Crockford base32, high bits first. The last group is padded with
 * zero bits and there are no padding characters (detailed design §3.3).
 */
export function crockfordBase32(bytes: Uint8Array): string {
  let text = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += CROCKFORD[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) text += CROCKFORD[(buffer << (5 - bits)) & 31];
  return text;
}

/** `deviceId`: the first 26 characters of base32(sha256(signPub)) (design §8.1). */
export function deviceIdFromSignPub(signPub: Uint8Array, crypto: CryptoProvider): string {
  if (signPub.length !== 32) throw new RangeError("an Ed25519 public key is 32 bytes");
  return crockfordBase32(crypto.sha256(signPub)).slice(0, DEVICE_ID_CHARS);
}

/** The first 12 characters of a `deviceId` in groups of four, e.g. `k3m9-x2pq-7tvd`. */
export function fingerprintOf(deviceId: string): string {
  if (!DEVICE_ID.test(deviceId)) throw new TypeError("not a deviceId");
  const head = deviceId.slice(0, FINGERPRINT_CHARS);
  return `${head.slice(0, 4)}-${head.slice(4, 8)}-${head.slice(8, 12)}`;
}

/** Wrap recipient of the recovery key: `recovery-` + 12 characters of base32(sha256(wrapPub)). */
export function recoveryRecipientId(wrapPub: Uint8Array, crypto: CryptoProvider): string {
  if (wrapPub.length !== 32) throw new RangeError("an X25519 public key is 32 bytes");
  return `recovery-${crockfordBase32(crypto.sha256(wrapPub)).slice(0, RECOVERY_ID_CHARS)}`;
}
