import Type from "typebox";

/*
 * Field formats shared by the relay schemas (detailed design §3.3). Binary
 * values are unpadded base64url, and each pattern accepts only the canonical
 * spelling of a value: entry hashes cover these strings, so one value must
 * have exactly one spelling.
 */

const DIGIT = "[A-Za-z0-9_-]";
/** The last digit of a 1-byte tail carries 2 bits; its low 4 bits are zero. */
const TAIL_ONE = "[AQgw]";
/** The last digit of a 2-byte tail carries 4 bits; its low 2 bits are zero. */
const TAIL_TWO = "[AEIMQUYcgkosw048]";

/** Regex source for the canonical base64url text of exactly `bytes` bytes. */
function base64UrlPattern(bytes: number): string {
  const tail = bytes % 3;
  const body = `${DIGIT}{${Math.floor(bytes / 3) * 4}}`;
  const end = tail === 1 ? `${DIGIT}${TAIL_ONE}` : tail === 2 ? `${DIGIT}{2}${TAIL_TWO}` : "";
  return `^${body}${end}$`;
}

/** 32 bytes: Ed25519 and X25519 public keys, SHA-256 hashes, MACs, relay challenges. */
export const Bytes32Schema = Type.String({ pattern: base64UrlPattern(32) });
/** An Ed25519 signature, 64 bytes. */
export const SignatureSchema = Type.String({ pattern: base64UrlPattern(64) });
/** Non-empty binary of any length, canonical base64url. */
export const BytesSchema = Type.String({
  minLength: 2,
  pattern: `^(?:${DIGIT}{4})*(?:${DIGIT}${TAIL_ONE}|${DIGIT}{2}${TAIL_TWO})?$`,
});
/** `accountId`, 16 bytes (detailed design §2.3). */
export const AccountIdSchema = Type.String({ pattern: base64UrlPattern(16) });
/** `pairingId`, the 8 bytes HKDF derives from the pairing code (appendix D). */
export const PairingIdSchema = Type.String({ pattern: base64UrlPattern(8) });

/** `deviceId`: the first 26 lower-case Crockford base32 characters of `sha256(signPub)`. */
export const DEVICE_ID_PATTERN = "^[0-9a-hjkmnp-tv-z]{26}$";
export const DeviceIdSchema = Type.String({ pattern: DEVICE_ID_PATTERN });
/** Who signed a ledger entry: a device, or the recovery key. */
export const SignerSchema = Type.Union([DeviceIdSchema, Type.Literal("recovery")]);
/** The wrap recipient of the recovery key: `recovery-` and 12 Crockford characters. */
export const RecoveryRecipientSchema = Type.String({ pattern: "^recovery-[0-9a-hjkmnp-tv-z]{12}$" });
/** The rule of host-core's `validate_vault_id`. */
export const VaultIdSchema = Type.String({ pattern: "^(?!.*\\.\\.)[A-Za-z0-9_-]{1,128}$" });
/** A Host's stable id. pi-host keeps its existing `host_…` id. */
export const HostIdSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" });
/** ISO 8601 in the form `Date.prototype.toISOString()` writes. */
export const TimestampSchema = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
/** A relay origin as `URL.origin` writes it. Signatures bind it (appendix D). */
export const RelayOriginSchema = Type.String({
  pattern: "^https?://(?:[a-z0-9.-]+|\\[[0-9a-f:.]+\\])(?::\\d{1,5})?$",
});
/** Canonical JSON encodes safe integers only. */
export const NonNegativeIntegerSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** Largest ledger entry, as UTF-8 canonical JSON (design §15). */
export const LEDGER_ENTRY_MAX_BYTES = 8 * 1024;
export const DEVICE_LABEL_MAX_LENGTH = 64;
export const DEVICE_PLATFORM_MAX_LENGTH = 32;
