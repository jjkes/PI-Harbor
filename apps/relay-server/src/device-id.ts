import { createHash } from "node:crypto";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const GROUP_BITS = 5;
const MASK = (1 << GROUP_BITS) - 1;
const DEVICE_ID_CHARS = 26;
const PUBLIC_KEY_BYTES = 32;

/**
 * Lowercase Crockford base32 (0123456789abcdefghjkmnpqrstvwxyz), high bits
 * first, zero padded at the end, no padding characters (detailed design §3.3).
 */
export function crockfordBase32(bytes: Uint8Array): string {
  let text = "";
  // Bits not yet written out, kept right-aligned in `buffer`.
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= GROUP_BITS) {
      bits -= GROUP_BITS;
      text += CROCKFORD[(buffer >>> bits) & MASK];
    }
    // Drop the bits already written so `buffer` cannot grow with the input.
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) text += CROCKFORD[(buffer << (GROUP_BITS - bits)) & MASK];
  return text;
}

/**
 * `deviceId`: the first 26 characters of `crockfordBase32(sha256(signPub))`
 * (detailed design §3.3): high bits first, no padding, so the value is a
 * stable name for the device's Ed25519 signing key.
 */
export function deviceIdFromSignPub(signPub: Uint8Array): string {
  if (signPub.length !== PUBLIC_KEY_BYTES) throw new RangeError("an Ed25519 public key is 32 bytes");
  return crockfordBase32(createHash("sha256").update(signPub).digest()).slice(0, DEVICE_ID_CHARS);
}
