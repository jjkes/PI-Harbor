import { nodeCrypto } from "@pi-harbor/relay-client/node";
import { applyRecord, type TrustState } from "@pi-harbor/relay-client/protocol";
import { type LedgerEntry, LedgerEntrySchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { RelayDb } from "../db/relay-db.js";
import { forbidden, RelayHttpError } from "../http/errors.js";

/**
 * The relay's folded view of one account's trust chain (detailed design §2.6
 * step 6).
 *
 * The chain stays the record of truth; this cache exists so an append can be
 * checked against the same rules the clients use — including which recovery key
 * is in force — without the relay inventing a second, weaker reading of its own
 * data. It is built by folding the stored entries the first time an account
 * needs it, and dropped when an account's trust is reset or the account is
 * deleted.
 */
export interface TrustCache {
  /**
   * Fold one entry the relay is about to store. Throws `LEDGER_INVALID` when the
   * chain would not accept it; the returned state is yours until `commit`.
   */
  next(accountId: string, entry: LedgerEntry, relayAppendedAt: number): Promise<TrustState>;
  /**
   * The state as it now stands, folded from what is stored. Vault access and the
   * vault id in force come from here (§2.9).
   */
  state(accountId: string): Promise<TrustState | null>;
  /** Keep the state folded from an entry that has just been written. */
  commit(accountId: string, state: TrustState): void;
  /** Forget what is cached for an account (`reset-trust`, `delete-account`). */
  invalidate(accountId: string): void;
}

export function createTrustCache(db: RelayDb): TrustCache {
  const cached = new Map<string, TrustState | null>();
  const loaded = new Set<string>();

  /** The state after every stored entry, folded once per account per process. */
  async function load(accountId: string): Promise<TrustState | null> {
    if (loaded.has(accountId)) return cached.get(accountId) ?? null;
    const rows = (
      await db.query("SELECT body_json, relay_appended_at FROM ledger_entries WHERE account_id = $1 ORDER BY seq", [
        accountId,
      ])
    ).rows;
    let state: TrustState | null = null;
    for (const row of rows) {
      const result = applyRecord(
        state,
        {
          entry: parseStoredEntry(row.body_json),
          relayAppendedAt: isoTimestamp(Number(row.relay_appended_at)),
        },
        { crypto: nodeCrypto },
      );
      if (!result.ok) {
        // A stored chain that no longer folds means the relay's own rows are
        // broken; refusing loudly beats serving a state nobody can verify.
        throw new RelayHttpError({
          status: 500,
          code: "RELAY_INTERNAL",
          message: `the stored ledger no longer folds at seq ${result.seq}: ${result.reason}`,
        });
      }
      state = result.state;
    }
    cached.set(accountId, state);
    loaded.add(accountId);
    return state;
  }

  return {
    state: (accountId) => load(accountId),
    async next(accountId, entry, relayAppendedAt) {
      const result = applyRecord(
        await load(accountId),
        { entry, relayAppendedAt: isoTimestamp(relayAppendedAt) },
        { crypto: nodeCrypto },
      );
      if (!result.ok) {
        throw forbidden("LEDGER_INVALID", `the ledger refuses seq ${result.seq}: ${result.reason}`);
      }
      return result.state;
    },
    commit(accountId, state) {
      cached.set(accountId, state);
      loaded.add(accountId);
    },
    invalidate(accountId) {
      cached.delete(accountId);
      loaded.delete(accountId);
    },
  };
}

function parseStoredEntry(bodyJson: unknown): LedgerEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(bodyJson));
  } catch (error) {
    throw new RelayHttpError({
      status: 500,
      code: "RELAY_INTERNAL",
      message: "a stored ledger entry is not JSON",
      cause: error,
    });
  }
  if (!Value.Check(LedgerEntrySchema, parsed)) {
    throw new RelayHttpError({
      status: 500,
      code: "RELAY_INTERNAL",
      message: "the relay database holds a ledger entry that is not a pi-relay.v1 entry",
    });
  }
  return parsed;
}

function isoTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}
