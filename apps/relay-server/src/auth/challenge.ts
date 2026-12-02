import { randomBytes } from "node:crypto";
import { encodeBase64Url } from "../base64url.js";
import { LIMITS } from "../config.js";

/** A login challenge is 32 random bytes, spelled as canonical base64url (design appendix D). */
const CHALLENGE_BYTES = 32;
/** Bound on held challenges; the oldest is evicted past this. */
const DEFAULT_MAX_ENTRIES = 100_000;

export interface ChallengeStore {
  /** A fresh 32-byte base64url challenge, remembered until `ttlMs` after issue. */
  issue(): { readonly challenge: string; readonly expiresAt: number };
  /** True only if it was issued here, has not expired and has not been consumed. Always removes it. */
  consume(challenge: string): boolean;
  /** For tests: how many challenges are held. */
  readonly size: number;
}

export interface ChallengeStoreOptions {
  readonly now: () => number;
  /** Default LIMITS.challengeTtlMs (60 s). */
  readonly ttlMs?: number;
  /** Default 100_000; at the cap the oldest entry is evicted. */
  readonly maxEntries?: number;
}

/**
 * The login challenges the relay has handed out (detailed design §2.5 step 2).
 * Memory only: a restart invalidates every pending login, which is the safe
 * direction. Each challenge is single use, so a replayed `proof` cannot match
 * a value that is no longer held.
 */
export function createChallengeStore(options: ChallengeStoreOptions): ChallengeStore {
  const ttlMs = options.ttlMs ?? LIMITS.challengeTtlMs;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  /** Insertion order is issue order, so the first key is always the oldest. */
  const held = new Map<string, number>();

  return {
    issue() {
      // 256 random bits; a collision would only cost a repeated issue.
      const challenge = encodeBase64Url(randomBytes(CHALLENGE_BYTES));
      const expiresAt = options.now() + ttlMs;
      held.set(challenge, expiresAt);
      while (held.size > maxEntries) {
        const oldest = held.keys().next();
        if (oldest.done === true) break;
        held.delete(oldest.value);
      }
      return { challenge, expiresAt };
    },

    consume(challenge) {
      const expiresAt = held.get(challenge);
      if (expiresAt === undefined) return false;
      held.delete(challenge);
      // `expiresAt` itself is already expired; the TTL covers [issue, issue + ttlMs).
      return options.now() < expiresAt;
    },

    get size() {
      return held.size;
    },
  };
}
