import type { LedgerEntry, LedgerRecord, SigningContent, SigningContext } from "@pi-harbor/shared/relay";
import type { CryptoProvider } from "./crypto.js";
import { verifyStrict } from "./ed25519-strict.js";
import {
  applyRecord,
  entryHash,
  type FoldOptions,
  type FoldResult,
  foldLedger,
  type TrustState,
} from "./ledger-fold.js";
import { signContent, verifyContent } from "./signing.js";

/** `FoldOptions` without the port, which the core already holds (detailed design §3.3). */
export type FoldOptionsInput = Omit<FoldOptions, "crypto">;

/**
 * The protocol core bound to one platform's crypto (detailed design §3.3).
 *
 * Node and the mobile app each build one from their own `CryptoProvider`, so
 * every caller passes a provider exactly once instead of at each hash and each
 * signature. Nothing here reads a clock, a file, or a network socket.
 */
export interface ProtocolCore {
  readonly crypto: CryptoProvider;
  /** `SHA-256(JCS(entry))`, base64url. */
  entryHash(entry: LedgerEntry): string;
  foldLedger(records: readonly LedgerRecord[], opts?: FoldOptionsInput): FoldResult;
  applyRecord(state: TrustState | null, record: LedgerRecord, opts?: FoldOptionsInput): FoldResult;
  signContent<C extends SigningContext>(seed: Uint8Array, context: C, content: SigningContent<C>): string;
  verifyContent(context: SigningContext, content: unknown, pub: Uint8Array, sig: string): boolean;
  verifyStrict(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean;
}

export function createProtocolCore(crypto: CryptoProvider): ProtocolCore {
  const withCrypto = (opts: FoldOptionsInput = {}): FoldOptions => ({ ...opts, crypto });
  return {
    crypto,
    entryHash: (entry) => entryHash(entry, crypto),
    foldLedger: (records, opts) => foldLedger(records, withCrypto(opts)),
    applyRecord: (state, record, opts) => applyRecord(state, record, withCrypto(opts)),
    signContent: (seed, context, content) => signContent(crypto, seed, context, content),
    verifyContent: (context, content, pub, sig) => verifyContent(crypto, context, content, pub, sig),
    verifyStrict: (pub, msg, sig) => verifyStrict(pub, msg, sig, crypto),
  };
}
