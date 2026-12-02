const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const LOOKUP = new Int16Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index += 1) LOOKUP[ALPHABET.charCodeAt(index)] = index;
const BASE64URL_CHARS = /^[A-Za-z0-9_-]*$/;

/**
 * Unpadded base64url, the encoding of every binary field the relay carries
 * (design appendix D). `Buffer` would do the same, but the relay's own
 * spelling of the alphabet is what the vectors pin down.
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const hasB = index + 1 < bytes.length;
    const hasC = index + 2 < bytes.length;
    const b = hasB ? bytes[index + 1]! : 0;
    const c = hasC ? bytes[index + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += ALPHABET[(triple >> 18) & 63];
    out += ALPHABET[(triple >> 12) & 63];
    if (hasB) out += ALPHABET[(triple >> 6) & 63];
    if (hasC) out += ALPHABET[triple & 63];
  }
  return out;
}

/**
 * Decode unpadded base64url, accepting only the canonical spelling: no
 * padding, no non-zero trailing bits, and exactly `bytes` bytes when that is
 * given. Returns `null` for anything else. Ledger hashes cover these strings,
 * so one value must have exactly one accepted spelling.
 */
export function decodeBase64Url(text: string, bytes?: number): Uint8Array | null {
  if (!BASE64URL_CHARS.test(text) || text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((text.length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const value = code < 128 ? LOOKUP[code]! : -1;
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset] = (buffer >> bits) & 0xff;
      offset += 1;
      buffer &= (1 << bits) - 1;
    }
  }
  // Leftover bits are the padding bits of the final character; a canonical
  // spelling has them all zero. Re-encoding is a final cross-check.
  if (buffer !== 0) return null;
  if (bytes !== undefined && out.length !== bytes) return null;
  return encodeBase64Url(out) === text ? out : null;
}
