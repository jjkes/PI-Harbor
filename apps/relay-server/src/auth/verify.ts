import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { SIGNING_CONTEXTS, type SigningContext } from "@pi-harbor/shared/relay";
import { decodeBase64Url } from "../base64url.js";
import { canonicalJsonBytes, type JcsValue } from "../canonical.js";

/** Field prime of Curve25519. */
const P = 2n ** 255n - 19n;
/** Order of the prime-order subgroup. */
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const Y_MASK = (1n << 255n) - 1n;
const SIGN_BIT = 0x80;

const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
/** `S` is the second half of the signature; `R` is the first. */
const R_BYTES = SIGNATURE_BYTES / 2;

/**
 * The DER prefix that turns a raw Ed25519 public key into an SPKI structure
 * (detailed design §3.2). No ASN.1 parsing is involved: the 32 key bytes are
 * appended to the prefix.
 */
const SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

/**
 * Canonical encodings of the eight small-order points (the 8-torsion
 * subgroup). A point with `x = 0` has no second encoding, because its sign bit
 * must be clear.
 */
const SMALL_ORDER: ReadonlySet<string> = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
]);

/** The context strings `SIGNING_CONTEXTS` defines, as a membership test. */
const CONTEXTS: ReadonlySet<string> = new Set(Object.values(SIGNING_CONTEXTS));

const UTF8 = new TextEncoder();

/**
 * Signature bytes for `context || 0x00 || JCS(content)` (appendix D). The
 * separator comes from the zero-initialized array. A context that is not one
 * of `SIGNING_CONTEXTS` throws, so the relay can never verify bytes framed for
 * a purpose it does not know.
 */
export function signingBytes(context: SigningContext, content: JcsValue): Uint8Array {
  if (!CONTEXTS.has(context)) throw new TypeError("unknown signing context");
  const head = UTF8.encode(context);
  const body = canonicalJsonBytes(content);
  const bytes = new Uint8Array(head.length + 1 + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length + 1);
  return bytes;
}

/**
 * Ed25519 verification that does not depend on the native implementation's
 * handling of edge cases (detailed design §3.2). An entry hash covers the
 * signature, so a second accepted encoding of one signature would be a second
 * entry. Before the native check it requires:
 *
 * 1. a 32-byte public key and a 64-byte signature;
 * 2. `S < L`;
 * 3. canonical `A` and `R`: `y < p`, and no set sign bit when `x = 0`;
 * 4. neither `A` nor `R` among the eight small-order points;
 * 5. native `verify`, whose failures are a `false` rather than an exception.
 */
export function verifyStrict(pub: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (pub.length !== PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  const r = signature.subarray(0, R_BYTES);
  if (littleEndian(signature.subarray(R_BYTES)) >= L) return false;
  if (!isCanonicalEncoding(pub) || !isCanonicalEncoding(r)) return false;
  if (SMALL_ORDER.has(toHex(pub)) || SMALL_ORDER.has(toHex(r))) return false;
  try {
    return verify(null, message, publicKeyObject(pub), signature);
  } catch {
    // A canonical encoding that is not a curve point has no valid signature.
    return false;
  }
}

/**
 * Verify a base64url signature over `content` for `context` with a base64url
 * Ed25519 public key. Any malformed input — a non-canonical base64url spelling,
 * a wrong length, a bad signature, content that has no canonical form — is
 * `false`, never an exception: the caller decides `401`/`403`, not an unhandled
 * throw.
 */
export function verifySignature(
  context: SigningContext,
  publicKeyBase64Url: string,
  content: JcsValue,
  signatureBase64Url: string,
): boolean {
  // The fields arrive as untrusted JSON: a missing or non-string value is
  // malformed input like any other, not a reason to throw.
  if (typeof publicKeyBase64Url !== "string" || typeof signatureBase64Url !== "string") return false;
  const pub = decodeBase64Url(publicKeyBase64Url, PUBLIC_KEY_BYTES);
  if (pub === null) return false;
  const signature = decodeBase64Url(signatureBase64Url, SIGNATURE_BYTES);
  if (signature === null) return false;
  let message: Uint8Array;
  try {
    message = signingBytes(context, content);
  } catch (error) {
    // A lone surrogate or a float passes the shape of `content` but has no
    // canonical form. Anything else would be a defect, not malformed input.
    if (error instanceof TypeError) return false;
    throw error;
  }
  return verifyStrict(pub, message, signature);
}

/** Wrap the raw key in the fixed SPKI prefix, the Node-specific key import (§3.2). */
function publicKeyObject(pub: Uint8Array): KeyObject {
  const der = Buffer.alloc(SPKI_PREFIX.length + pub.length);
  der.set(SPKI_PREFIX, 0);
  der.set(pub, SPKI_PREFIX.length);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** `y < p`, and the sign bit clear when `x = 0`, i.e. when `y = ±1`. */
function isCanonicalEncoding(encoding: Uint8Array): boolean {
  const y = littleEndian(encoding) & Y_MASK;
  if (y >= P) return false;
  const signBitSet = (encoding[encoding.length - 1]! & SIGN_BIT) !== 0;
  return !(signBitSet && (y === 1n || y === P - 1n));
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index]!);
  return value;
}

function toHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}
