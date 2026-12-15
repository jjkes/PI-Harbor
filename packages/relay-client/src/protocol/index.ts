// `@pi-harbor/relay-client/protocol`: the pure protocol core (detailed design
// §3.4). No I/O, no clock reads (callers pass times in), no RACP, and no
// `node:crypto` — every primitive comes from the `CryptoProvider` the caller
// injects, so the same code runs on Node and on Hermes. The relay server
// imports only this entry point.
export { canonicalJson, type JcsValue } from "./jcs.js";
export { decodeBase64Url, encodeBase64Url } from "./encoding.js";
export type { CryptoProvider, WebSocketFactory, WebSocketLike } from "./crypto.js";
export { createProtocolCore, type FoldOptionsInput, type ProtocolCore } from "./core.js";
export { verifyStrict } from "./ed25519-strict.js";
export { signContent, signingBytes, unsignedEntry, verifyContent } from "./signing.js";
export { crockfordBase32, deviceIdFromSignPub, fingerprintOf, recoveryRecipientId } from "./ids.js";
export {
  applyRecord,
  entryHash,
  type FoldFailureReason,
  type FoldOptions,
  type FoldResult,
  foldLedger,
  type PendingRecovery,
  parseTimestamp,
  RECOVERY_PENDING_MS,
  recoveryAt,
  type TrustedDevice,
  type TrustState,
} from "./ledger-fold.js";
export {
  computeAcceptMac,
  computeJoinMac,
  decodePairingCode,
  derivePairingKeys,
  encodePairingCode,
  PAIRING_SECRET_BYTES,
  type PairingKeys,
  verifyAcceptMac,
  verifyJoinMac,
} from "./pairing-codes.js";
export {
  decodeRecoveryKey,
  deriveRecoverySignSeed,
  encodeRecoveryKey,
  RECOVERY_CODE_CHARACTERS,
  RECOVERY_HKDF_SALT,
  RECOVERY_KEY_BYTES,
  RECOVERY_RECIPIENT_CHARACTERS,
  RECOVERY_SIGN_SEED_BYTES,
  recoveryRecipient,
  recoverySignPub,
} from "./recovery-codes.js";
