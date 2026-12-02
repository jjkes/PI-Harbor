/*
 * Recovery keys (detailed design §3.9): a 32-byte secret shown as 52 upper-case
 * Crockford characters, and the two derivations that hang off it.
 *
 * The key itself only ever exists in the window that shows it and in the memory
 * of Main while `completeGenesis` is running. Everything here is pure: no store,
 * no network, no randomness of its own — the caller supplies both the key and the
 * crypto provider, so a test can pin every byte.
 */
import type { CryptoProvider } from "./crypto.js";

const UTF8 = new TextEncoder();

/** R is 256 random bits. */
export const RECOVERY_KEY_BYTES = 32;
/** 52 characters carry 260 bits, so the leading four are always zero. */
export const RECOVERY_CODE_CHARACTERS = 52;
/** Appendix D: `recovery-` plus twelve Crockford characters of the key hash. */
export const RECOVERY_RECIPIENT_CHARACTERS = 12;
/** HKDF salt for every derivation a recovery key feeds. */
export const RECOVERY_HKDF_SALT = "pi-relay.recovery.v1";
/** The 32-byte Ed25519 seed that signs `device.add` and `recovery.set`. */
export const RECOVERY_SIGN_SEED_BYTES = 32;
/** The input host-core turns into the X25519 wrapping key pair (RFC 9180 §7.1.3). */
export const RECOVERY_WRAP_IKM_BYTES = 32;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_KEY = 1n << 256n;

/** Encode R as 52 upper-case Crockford characters, grouped in fours. */
export function encodeRecoveryKey(key: Uint8Array): string {
  assertKey(key);
  let value = readBigEndian(key);
  let code = "";
  for (let index = 0; index < RECOVERY_CODE_CHARACTERS; index++) {
    code = CROCKFORD[Number(value & 31n)] + code;
    value >>= 5n;
  }
  return group(code);
}

/**
 * Decode what the user typed. Case, whitespace and hyphens are ignored; I/L
 * become 1 and O becomes 0; `U` and every other non-Crockford character are
 * rejected. A code that carries more than 256 bits is rejected too, so exactly
 * one byte string maps to each accepted input.
 */
export function decodeRecoveryKey(input: string): Uint8Array | null {
  const normalized = normalize(input);
  if (normalized === null) return null;
  let value = 0n;
  for (const character of normalized) {
    const digit = CROCKFORD.indexOf(character);
    if (digit < 0) return null;
    value = (value << 5n) | BigInt(digit);
  }
  if (value >= MAX_KEY) return null;
  const key = new Uint8Array(RECOVERY_KEY_BYTES);
  for (let index = key.length - 1; index >= 0; index--) {
    key[index] = Number(value & 255n);
    value >>= 8n;
  }
  return key;
}

/**
 * The Ed25519 seed: `HKDF-Expand(HKDF-Extract("pi-relay.recovery.v1", R), "sign", 32)`.
 * `CryptoProvider.hkdfSha256` is the full two-step HKDF, so one call is enough.
 */
export function deriveRecoverySignSeed(key: Uint8Array, crypto: CryptoProvider): Uint8Array {
  assertKey(key);
  return crypto.hkdfSha256(key, UTF8.encode(RECOVERY_HKDF_SALT), UTF8.encode("sign"), RECOVERY_SIGN_SEED_BYTES);
}

/**
 * The input keying material for the wrapping key pair. host-core runs RFC 9180
 * §7.1.3 `DeriveKeyPair` over it, because the X25519 clamp must not happen twice
 * (detailed design §3.9); relay-client only needs the same bytes.
 */
export function deriveRecoveryWrapIkm(key: Uint8Array, crypto: CryptoProvider): Uint8Array {
  assertKey(key);
  return crypto.hkdfSha256(key, UTF8.encode(RECOVERY_HKDF_SALT), UTF8.encode("wrap"), RECOVERY_WRAP_IKM_BYTES);
}

/** The recovery public signing key, derived from the seed above. */
export function recoverySignPub(key: Uint8Array, crypto: CryptoProvider): Uint8Array {
  return crypto.ed25519PublicKey(deriveRecoverySignSeed(key, crypto));
}

/**
 * The recipient id a wrap object is addressed to: `recovery-` plus the first
 * twelve lower-case Crockford characters of `SHA-256(wrapPub)` (§3.9). The relay
 * never computes this; both ends do, and it is the only name the vault API sees.
 */
export function recoveryRecipient(wrapPub: Uint8Array, crypto: CryptoProvider): string {
  const digest = crypto.sha256(wrapPub);
  return `recovery-${base32Crockford(digest).slice(0, RECOVERY_RECIPIENT_CHARACTERS)}`;
}

/** Group a code in fours, the form the UI shows. */
function group(code: string): string {
  return code.match(/.{4}/g)?.join("-") ?? code;
}

function normalize(input: string): string | null {
  const normalized = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (normalized.length !== RECOVERY_CODE_CHARACTERS) return null;
  return normalized;
}

/** Crockford base32 with the canonical alphabet, no padding. */
function base32Crockford(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out.toLowerCase();
}

function readBigEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function assertKey(key: Uint8Array): void {
  if (key.length !== RECOVERY_KEY_BYTES) {
    throw new Error(`a recovery key is ${RECOVERY_KEY_BYTES} bytes, not ${key.length}`);
  }
}
