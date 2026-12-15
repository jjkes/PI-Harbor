/*
 * The phone's record of what it already notified (android app design §6.4).
 *
 * “The notification id is `<kind>:<hostId>:<approvalId | inputId | turnId>`.
 * The same id only updates, never pops again. The phone keeps at most 500
 * notified ids for 7 days, so a restart does not alert twice.”
 *
 * The ledger is a pure value owner: no timers, no storage. Callers pass `now`
 * (milliseconds since the epoch) so the 500-entry and 7-day boundaries can be
 * tested with a fixed clock, and `serialize`/`parse` move it across restarts
 * through the sealed document slot.
 */

/** §6.4: at most this many remembered ids. */
export const NOTIFIED_LIMIT = 500;

/** §6.4: an id is remembered for 7 days after it was notified. */
export const NOTIFIED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The stored shape; `v` lets a later build migrate the document. */
const LEDGER_VERSION = 1;

export type NotifiedOutcome = "new" | "update";

export type NotifiedEntry = {
  readonly id: string;
  readonly at: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class NotificationLedger {
  /** Insertion order is oldest-first for equal timestamps; `at` is the true age. */
  private readonly entries = new Map<string, number>();
  private readonly limit: number;
  private readonly retentionMs: number;

  constructor(
    initial: readonly NotifiedEntry[] = [],
    options: { readonly limit?: number; readonly retentionMs?: number } = {},
  ) {
    this.limit = options.limit ?? NOTIFIED_LIMIT;
    this.retentionMs = options.retentionMs ?? NOTIFIED_RETENTION_MS;
    for (const entry of initial) this.remember(entry.id, entry.at);
    while (this.entries.size > this.limit) this.evictOldest();
  }

  /** Drops ids whose notification is 7 days old (or older). */
  prune(now: number): void {
    for (const [id, at] of [...this.entries]) {
      if (now - at >= this.retentionMs) this.entries.delete(id);
    }
  }

  /** True when `id` was notified inside the retention window. */
  has(id: string, now: number): boolean {
    const at = this.entries.get(id);
    return at !== undefined && now - at < this.retentionMs;
  }

  /**
   * Records a delivery attempt. `new` means this id has not been notified in
   * the window — the notification may alert. `update` means the same id came
   * back (a repeated `approval.requested`, a re-delivered turn end): it is
   * updated in place and never pops again, and its original time is kept so a
   * stream of repeats cannot extend the 7-day window indefinitely.
   */
  admit(id: string, now: number): NotifiedOutcome {
    this.prune(now);
    if (this.entries.has(id)) return "update";
    this.entries.set(id, now);
    while (this.entries.size > this.limit) this.evictOldest();
    return "new";
  }

  /** Forget one id, e.g. a request that was resolved before it was shown. */
  forget(id: string): void {
    this.entries.delete(id);
  }

  /** The remembered ids still inside the window, oldest first. */
  list(now: number): readonly NotifiedEntry[] {
    this.prune(now);
    return [...this.entries].map(([id, at]) => ({ id, at })).sort((left, right) => left.at - right.at);
  }

  get size(): number {
    return this.entries.size;
  }

  serialize(): string {
    return JSON.stringify({
      v: LEDGER_VERSION,
      entries: [...this.entries].map(([id, at]) => ({ id, at })),
    });
  }

  /**
   * Reads a stored ledger. Anything unreadable or from another version is an
   * empty ledger: a fresh install may notify once more, which is the safe
   * direction, rather than silently swallowing notifications.
   */
  static parse(raw: string | null): NotificationLedger {
    if (raw === null) return new NotificationLedger();
    let document: unknown;
    try {
      document = JSON.parse(raw);
    } catch {
      return new NotificationLedger();
    }
    if (!isRecord(document) || document.v !== LEDGER_VERSION || !Array.isArray(document.entries)) {
      return new NotificationLedger();
    }
    const entries: NotifiedEntry[] = [];
    for (const value of document.entries) {
      if (!isRecord(value)) continue;
      const { id, at } = value;
      if (typeof id !== "string" || id.length === 0) continue;
      if (typeof at !== "number" || !Number.isFinite(at) || at < 0) continue;
      entries.push({ id, at });
    }
    return new NotificationLedger(entries);
  }

  private remember(id: string, at: number): void {
    // A duplicate id in a stored document keeps its earliest notification time.
    if (!this.entries.has(id)) this.entries.set(id, at);
  }

  private evictOldest(): void {
    let oldestId: string | null = null;
    let oldestAt = Infinity;
    for (const [id, at] of this.entries) {
      if (at < oldestAt) {
        oldestAt = at;
        oldestId = id;
      }
    }
    if (oldestId !== null) this.entries.delete(oldestId);
  }
}
