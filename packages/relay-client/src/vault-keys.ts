/*
 * Vault key wrap objects (overview design §10.4, detailed design §3.3, §6.7,
 * §3.16 item 9): host-core seals a vault key with HPKE and returns
 * `{ recipient, enc, ct, ctHash }`; this module builds the signed `WrapObject`,
 * verifies one against the current trust state, and computes the recipients a
 * vault key has to be wrapped for. Sealing and opening stay in host-core.
 *
 * Pure computation: no I/O, no clock reads, no Node modules (detailed design §3.1).
 */
import {
  DEVICE_ID_PATTERN,
  SIGNING_CONTEXTS,
  type WrapContent,
  type WrapObject,
  WrapObjectSchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { CryptoProvider } from "./protocol/crypto.js";
import { decodeBase64Url, encodeBase64Url } from "./protocol/encoding.js";
import { deviceIdFromSignPub, recoveryRecipientId } from "./protocol/ids.js";
import { recoveryAt, type TrustState } from "./protocol/ledger-fold.js";
import { signContent, verifyContent } from "./protocol/signing.js";

const DEVICE_ID = new RegExp(DEVICE_ID_PATTERN);
const PUBLIC_KEY_BYTES = 32;

/** The fields the signer supplies: one sealed key from host-core plus the vault coordinates. */
export interface WrapDraft {
  readonly account: string;
  readonly vaultId: string;
  readonly generation: number;
  /** A device id, or the recovery recipient id. */
  readonly recipient: string;
  /** HPKE encapsulated key, base64url (X25519: 32 bytes, RFC 9180). */
  readonly enc: string;
  /** HPKE ciphertext with its 16-byte tag, base64url. */
  readonly ct: string;
  /** `SHA-256(enc || ct)` when host-core also returned it; it must match the recomputed value. */
  readonly ctHash?: string;
}

/** The device that wraps and signs: its `deviceId` becomes `wrapper`, its seed signs the content. */
export interface WrapSigner {
  readonly deviceId: string;
  readonly signSeed: Uint8Array;
}

/** One recipient a vault key is wrapped for: a device, or the recovery key. */
export interface WrapRecipient {
  readonly recipient: string;
  /** The recipient's X25519 wrapping public key, base64url. */
  readonly wrapPub: string;
}

/** Why a wrap object is refused. */
export type WrapRejectionReason =
  | "invalid_wrap"
  | "unknown_wrapper"
  | "vault_access_required"
  | "wrapper_mismatch"
  | "account_mismatch"
  | "no_vault"
  | "vault_id_mismatch"
  | "generation_mismatch"
  | "wrong_recipient"
  | "ct_hash_mismatch"
  | "invalid_signature";

/** A wrap object is either accepted, or refused as `VAULT_KEY_UNTRUSTED` (overview appendix B). */
export type WrapVerification =
  | { readonly ok: true; readonly wrap: WrapObject }
  | { readonly ok: false; readonly code: "VAULT_KEY_UNTRUSTED"; readonly reason: WrapRejectionReason };

export interface WrapVerifyOptions {
  readonly crypto: CryptoProvider;
  /** The recipient the caller asked for: a device id, or the recovery recipient id. */
  readonly recipient: string;
  /** The device that must have wrapped it, when known: the relay requires the wrapper to be the caller (§2.9). */
  readonly wrapper?: string;
}

/** `ctHash = SHA-256(enc || ct)`, base64url (appendix D, detailed design §6.7). */
export function wrapCtHash(enc: Uint8Array, ct: Uint8Array, crypto: CryptoProvider): string {
  const joined = new Uint8Array(enc.length + ct.length);
  joined.set(enc, 0);
  joined.set(ct, enc.length);
  return encodeBase64Url(crypto.sha256(joined));
}

/** The content `sig` covers (appendix D): the wrap object without `v`, `ct`, `wrapper` and `sig`. */
export function wrapContentOf(wrap: Pick<WrapObject, "account" | "vaultId" | "generation" | "recipient" | "enc" | "ctHash">): WrapContent {
  return {
    account: wrap.account,
    vaultId: wrap.vaultId,
    generation: wrap.generation,
    recipient: wrap.recipient,
    enc: wrap.enc,
    ctHash: wrap.ctHash,
  };
}

/**
 * Build and sign a `WrapObject` (detailed design §6.7). `ctHash` is derived from
 * `enc` and `ct`; a host-supplied `ctHash` that disagrees is refused, so a sealing
 * bug is never signed into a wrap. The content is exactly `pi-relay.wrap.v1`.
 */
export function signWrapObject(crypto: CryptoProvider, signer: WrapSigner, draft: WrapDraft): WrapObject {
  if (!DEVICE_ID.test(signer.deviceId)) throw new TypeError("the signer's deviceId is not a deviceId");
  const ctHash = encodedCtHash(draft.enc, draft.ct, crypto);
  if (draft.ctHash !== undefined && draft.ctHash !== ctHash) {
    throw new RangeError("ctHash is not SHA-256(enc || ct)");
  }
  const content: WrapContent = {
    account: draft.account,
    vaultId: draft.vaultId,
    generation: draft.generation,
    recipient: draft.recipient,
    enc: draft.enc,
    ctHash,
  };
  const sig = signContent(crypto, signer.signSeed, SIGNING_CONTEXTS.wrap, content);
  const wrap: WrapObject = {
    v: 1,
    account: content.account,
    vaultId: content.vaultId,
    generation: content.generation,
    recipient: content.recipient,
    enc: content.enc,
    ct: draft.ct,
    ctHash: content.ctHash,
    wrapper: signer.deviceId,
    sig,
  };
  if (!Value.Check(WrapObjectSchema, wrap)) throw new TypeError("the wrap object does not match pi-relay.wrap.v1");
  return wrap;
}

/**
 * Check a wrap object against the current trust state (overview design §10.4,
 * detailed design §3.16 item 9): the wrapper is a trusted device that still holds
 * vault access, the wrap belongs to the chain's latest `vault.set`, is addressed
 * to `options.recipient`, carries `ctHash = SHA-256(enc || ct)`, and verifies
 * under the wrapper's key with the strict Ed25519 checks `verifyContent` applies.
 */
export function verifyWrapObject(wrap: unknown, state: TrustState, options: WrapVerifyOptions): WrapVerification {
  const { crypto } = options;
  if (!Value.Check(WrapObjectSchema, wrap)) return rejected("invalid_wrap");
  const signer = state.devices.get(wrap.wrapper);
  if (signer === undefined) return rejected("unknown_wrapper");
  if (!signer.vaultAccess) return rejected("vault_access_required");
  if (options.wrapper !== undefined && wrap.wrapper !== options.wrapper) return rejected("wrapper_mismatch");
  const publicKey = decodeBase64Url(signer.descriptor.signPub, PUBLIC_KEY_BYTES);
  if (publicKey === null) return rejected("invalid_signature");
  // `wrapper` has to be the device the signing key belongs to, not just a name
  // the object claims: a wrap's signer is its wrapper device.
  if (deviceIdFromSignPub(publicKey, crypto) !== wrap.wrapper) return rejected("wrapper_mismatch");
  if (wrap.account !== state.account) return rejected("account_mismatch");
  const vault = state.vault;
  if (vault === undefined) return rejected("no_vault");
  if (wrap.vaultId !== vault.vaultId) return rejected("vault_id_mismatch");
  if (wrap.generation !== vault.generation) return rejected("generation_mismatch");
  if (wrap.recipient !== options.recipient) return rejected("wrong_recipient");
  if (encodedCtHash(wrap.enc, wrap.ct, crypto) !== wrap.ctHash) return rejected("ct_hash_mismatch");
  if (!verifyContent(crypto, SIGNING_CONTEXTS.wrap, wrapContentOf(wrap), publicKey, wrap.sig)) {
    return rejected("invalid_signature");
  }
  return { ok: true, wrap };
}

/**
 * The recipients a vault key is wrapped for (overview design §10.4, detailed
 * design §6.10 step 3): every trusted device that holds vault access, plus the
 * recovery key in force at `at` (`recoveryAt`, §3.4). A device whose `wrapPub`
 * is null cannot receive a wrap and is skipped; the fold already refuses to
 * grant it vault access. Devices come in `deviceId` order, recovery last.
 */
export function wrapRecipients(state: TrustState, at: string, crypto: CryptoProvider): WrapRecipient[] {
  const recipients: WrapRecipient[] = [];
  for (const device of state.devices.values()) {
    const wrapPub = device.descriptor.wrapPub;
    if (!device.vaultAccess || wrapPub === null) continue;
    recipients.push({ recipient: device.descriptor.deviceId, wrapPub });
  }
  recipients.sort((left, right) => (left.recipient < right.recipient ? -1 : left.recipient > right.recipient ? 1 : 0));
  const recovery = recoveryAt(state, at);
  if (recovery !== null) {
    const wrapKey = decodeBase64Url(recovery.wrapPub, PUBLIC_KEY_BYTES);
    if (wrapKey === null) throw new RangeError("the recovery descriptor's wrapPub is not 32 bytes");
    recipients.push({ recipient: recoveryRecipientId(wrapKey, crypto), wrapPub: recovery.wrapPub });
  }
  return recipients;
}

/** Decode the sealed fields and hash them; a non-canonical encoding is refused, not hashed. */
function encodedCtHash(enc: string, ct: string, crypto: CryptoProvider): string {
  const encBytes = decodeBase64Url(enc, PUBLIC_KEY_BYTES);
  const ctBytes = decodeBase64Url(ct);
  if (encBytes === null) throw new TypeError("enc is not a canonical 32-byte base64url string");
  if (ctBytes === null || ctBytes.length === 0) throw new TypeError("ct is not canonical base64url");
  return wrapCtHash(encBytes, ctBytes, crypto);
}

function rejected(reason: WrapRejectionReason): WrapVerification {
  return { ok: false, code: "VAULT_KEY_UNTRUSTED", reason };
}
