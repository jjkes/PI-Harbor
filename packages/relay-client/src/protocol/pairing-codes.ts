import type { CryptoProvider } from "./crypto.js";
import {
  type DeviceDescriptor,
  PairingAcceptMacContentSchema,
  PairingJoinMacContentSchema,
} from "@pi-harbor/shared/relay";
import type * as Type from "typebox";
import * as Value from "typebox/value";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { canonicalJson, type JcsValue } from "./jcs.js";

const UTF8 = new TextEncoder();

/** S is 100 bits stored in 13 big-endian bytes; its high four bits are zero. */
export const PAIRING_SECRET_BYTES = 13;
const PAIRING_CODE_CHARACTERS = 20;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const HKDF_SALT = "pi-relay.pairing.v1";
const MAX_SECRET = 1n << 100n;

export interface PairingKeys {
  readonly pairingId: string;
  /** K, the 32-byte HMAC key. */
  readonly macKey: Uint8Array;
}

/** Encode S as 20 upper-case Crockford characters, grouped in fours. */
export function encodePairingCode(secret: Uint8Array): string {
  assertSecret(secret);
  let value = readBigEndian(secret);
  let code = "";
  for (let index = 0; index < PAIRING_CODE_CHARACTERS; index++) {
    code = CROCKFORD[Number(value & 31n)] + code;
    value >>= 5n;
  }
  return code.match(/.{4}/g)?.join("-") ?? code;
}

/**
 * Decode user input. Case, whitespace and hyphens are ignored; I/L become 1
 * and O becomes 0. U and every other non-Crockford character are rejected.
 */
export function decodePairingCode(input: string): Uint8Array | null {
  const normalized = input.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (normalized.length !== PAIRING_CODE_CHARACTERS || normalized.includes("U")) return null;
  let value = 0n;
  for (const character of normalized) {
    const digit = CROCKFORD.indexOf(character);
    if (digit < 0) return null;
    value = (value << 5n) | BigInt(digit);
  }
  if (value >= MAX_SECRET) return null;
  const secret = new Uint8Array(PAIRING_SECRET_BYTES);
  for (let index = secret.length - 1; index >= 0; index--) {
    secret[index] = Number(value & 255n);
    value >>= 8n;
  }
  return secret;
}

/** `pairingId = base64url(HKDF-Expand(prk, "id", 8))`; K uses info "mac". */
export function derivePairingKeys(secret: Uint8Array, crypto: CryptoProvider): PairingKeys {
  assertSecret(secret);
  const salt = UTF8.encode(HKDF_SALT);
  const id = crypto.hkdfSha256(secret, salt, UTF8.encode("id"), 8);
  const macKey = crypto.hkdfSha256(secret, salt, UTF8.encode("mac"), 32);
  return { pairingId: encodeBase64Url(id), macKey };
}

/** `HMAC-SHA256(K, JCS({ purpose: "join", account, pairingId, descriptor }))`. */
export function computeJoinMac(
  macKey: Uint8Array,
  content: { purpose: "join"; account: string; pairingId: string; descriptor: DeviceDescriptor },
  crypto: CryptoProvider,
): string {
  return computeMac(macKey, PairingJoinMacContentSchema, content, crypto);
}

/** `HMAC-SHA256(K, JCS({ purpose: "accept", account, pairingId, newDeviceId, genesisHash, headHash }))`. */
export function computeAcceptMac(
  macKey: Uint8Array,
  content: {
    purpose: "accept";
    account: string;
    pairingId: string;
    newDeviceId: string;
    genesisHash: string;
    headHash: string;
  },
  crypto: CryptoProvider,
): string {
  return computeMac(macKey, PairingAcceptMacContentSchema, content, crypto);
}

export function verifyJoinMac(
  macKey: Uint8Array,
  content: { purpose: "join"; account: string; pairingId: string; descriptor: DeviceDescriptor },
  mac: string,
  crypto: CryptoProvider,
): boolean {
  return verifyMac(macKey, PairingJoinMacContentSchema, content, mac, crypto);
}

export function verifyAcceptMac(
  macKey: Uint8Array,
  content: {
    purpose: "accept";
    account: string;
    pairingId: string;
    newDeviceId: string;
    genesisHash: string;
    headHash: string;
  },
  mac: string,
  crypto: CryptoProvider,
): boolean {
  return verifyMac(macKey, PairingAcceptMacContentSchema, content, mac, crypto);
}

function computeMac(
  macKey: Uint8Array,
  schema: Type.TSchema,
  content: unknown,
  crypto: CryptoProvider,
): string {
  assertMacKey(macKey);
  if (!Value.Check(schema, content)) throw new TypeError("invalid pairing MAC content");
  return encodeBase64Url(
    crypto.hmacSha256(macKey, UTF8.encode(canonicalJson(content as JcsValue))),
  );
}

function verifyMac(
  macKey: Uint8Array,
  schema: Type.TSchema,
  content: unknown,
  mac: string,
  crypto: CryptoProvider,
): boolean {
  assertMacKey(macKey);
  if (!Value.Check(schema, content)) return false;
  const received = decodeBase64Url(mac, 32);
  if (!received) return false;
  const expected = crypto.hmacSha256(macKey, UTF8.encode(canonicalJson(content as JcsValue)));
  return sameBytes(expected, received);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}

function assertSecret(secret: Uint8Array): void {
  if (secret.length !== PAIRING_SECRET_BYTES || (secret[0] & 0xf0) !== 0) {
    throw new RangeError("a pairing secret is 13 big-endian bytes with its high four bits clear");
  }
}

function assertMacKey(macKey: Uint8Array): void {
  if (macKey.length !== 32) throw new RangeError("the pairing MAC key is 32 bytes");
}

function readBigEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}
