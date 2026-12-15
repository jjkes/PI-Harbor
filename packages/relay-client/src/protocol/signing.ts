import {
  type LedgerEntry,
  SIGNING_CONTENT_SCHEMAS,
  type SigningContent,
  type SigningContext,
  type UnsignedLedgerEntry,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { CryptoProvider } from "./crypto.js";
import { verifyStrict } from "./ed25519-strict.js";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { canonicalJson, type JcsValue } from "./jcs.js";

const SIGNATURE_BYTES = 64;

function contentSchemaOf(context: string) {
  return Object.hasOwn(SIGNING_CONTENT_SCHEMAS, context)
    ? SIGNING_CONTENT_SCHEMAS[context as SigningContext]
    : undefined;
}

const UTF8 = new TextEncoder();

/** `context || 0x00 || JCS(content)`; the zero byte is the array's initial value. */
function framed(context: string, content: unknown): Uint8Array {
  const head = UTF8.encode(context);
  const body = UTF8.encode(canonicalJson(content as JcsValue));
  const bytes = new Uint8Array(head.length + 1 + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length + 1);
  return bytes;
}

/**
 * The bytes a signature covers, `context || 0x00 || JCS(content)` (appendix
 * D). It throws unless `content` is exactly the structure `context` signs, so
 * a signer never signs anything else: not bytes the relay chose, not another
 * purpose's content, not a relay challenge of the wrong length.
 */
export function signingBytes<C extends SigningContext>(context: C, content: SigningContent<C>): Uint8Array {
  const schema = contentSchemaOf(context);
  if (schema === undefined) throw new TypeError("unknown signing context");
  if (!Value.Check(schema, content)) throw new TypeError(`content is not the structure ${context} signs`);
  return framed(context, content);
}

/**
 * Sign `content` for `context` with a raw Ed25519 seed. The signature is
 * base64url. The seed and the provider both come from the caller, so this
 * module never touches a platform key store (detailed design §3.3).
 */
export function signContent<C extends SigningContext>(
  crypto: CryptoProvider,
  seed: Uint8Array,
  context: C,
  content: SigningContent<C>,
): string {
  return encodeBase64Url(crypto.ed25519Sign(seed, signingBytes(context, content)));
}

/**
 * Check a base64url signature over `content` for `context` with a raw
 * Ed25519 public key. Content that is not the context's structure cannot
 * carry a valid signature, so it is `false` rather than an exception.
 */
export function verifyContent(
  crypto: CryptoProvider,
  context: SigningContext,
  content: unknown,
  pub: Uint8Array,
  sig: string,
): boolean {
  const schema = contentSchemaOf(context);
  if (schema === undefined || !Value.Check(schema, content)) return false;
  const signature = decodeBase64Url(sig, SIGNATURE_BYTES);
  if (signature === null) return false;
  let bytes: Uint8Array;
  try {
    bytes = framed(context, content);
  } catch (error) {
    // A string with a lone surrogate passes the schema but has no canonical form.
    if (error instanceof TypeError) return false;
    throw error;
  }
  return verifyStrict(pub, bytes, signature, crypto);
}

/** What `sig` and `cosig` cover: the entry without them (appendix D). */
export function unsignedEntry(entry: LedgerEntry): UnsignedLedgerEntry {
  const { sig: _sig, cosig: _cosig, ...unsigned } = entry;
  return unsigned;
}
