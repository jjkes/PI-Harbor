/*
 * base64 for the Keystore bridge (android app design §3.4).
 *
 * Hermes has no `Buffer` and no `atob`/`btoa`, and the native side speaks base64,
 * so this is the one place the app converts. It is deliberately small and
 * standard: 24-bit groups, `=` padding, `null` for malformed input.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const LOOKUP = new Map<string, number>([...ALPHABET].map((character, index) => [character, index]));

export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] as number;
    const second = index + 1 < bytes.length ? (bytes[index + 1] as number) : null;
    const third = index + 2 < bytes.length ? (bytes[index + 2] as number) : null;
    out += ALPHABET[first >> 2];
    out += ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    out += second === null ? "=" : ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    out += third === null ? "=" : ALPHABET[third & 0x3f];
  }
  return out;
}

/** Decode base64; `null` when the input is not canonical base64. */
export function fromBase64(text: string): Uint8Array | null {
  const trimmed = text.replace(/=+$/, "");
  if (trimmed.length % 4 === 1) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of trimmed) {
    const value = LOOKUP.get(character);
    if (value === undefined) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}
