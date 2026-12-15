import { racpError } from "./errors.js";
import type { QueueReorderDirection, QueueStore, QueuedTurnRecord } from "./ports.js";

/**
 * Delivery order: promoted entries first in click order (ascending `priority`),
 * then the remaining entries in arrival order. Equal entries keep their
 * current index, so the mirror never reshuffles what it cannot order.
 */
function orderQueue(records: QueuedTurnRecord[]): QueuedTurnRecord[] {
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => {
      const left = a.record.priority;
      const right = b.record.priority;
      if (left === undefined && right === undefined) return a.index - b.index;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left - right || a.index - b.index;
    })
    .map((entry) => entry.record);
}

/** The next place in a session's priority block: promoted entries append. */
function nextPriority(records: QueuedTurnRecord[]): number {
  return records.reduce((highest, record) => Math.max(highest, record.priority ?? 0), 0) + 1;
}

/** Index of the adjacent neighbour that a reorder may swap with, or `-1`. */
function adjacentIndex(
  records: QueuedTurnRecord[],
  index: number,
  direction: QueueReorderDirection,
): number {
  const step = direction === "up" ? -1 : 1;
  for (let candidate = index + step; candidate >= 0 && candidate < records.length; candidate += step) {
    if (records[candidate]?.priority === undefined) return candidate;
  }
  return -1;
}

/** Only the attempt that claimed the row holds a settlement capability. */
export type QueueDelivery = {
  durable: boolean;
  settle(outcome: "complete" | "release"): Promise<void>;
};

/**
 * The Host-owned per-session turn queue (spec §7.3, D375). Records are kept
 * in the injected store and mirrored in memory in delivery order: promoted
 * entries first in click order, then the rest in arrival order. A queue that
 * was restored from the store starts held: release resumes only after a
 * controller attaches, so a reboot never starts work unattended.
 */
export class TurnQueue {
  private readonly bySession = new Map<string, QueuedTurnRecord[]>();
  private readonly held = new Set<string>();

  constructor(
    private readonly store: QueueStore,
    private readonly maxPerSession: number,
  ) {
    if (Boolean(store.claim) !== Boolean(store.settle)) {
      throw new Error("Queue storage must implement both claim and settle");
    }
  }

  /** Load persisted records and hold every session that has any. */
  async restore(): Promise<number> {
    const records = await this.store.listAll();
    this.bySession.clear();
    this.held.clear();
    for (const record of records) {
      const queue = this.bySession.get(record.sessionId) ?? [];
      queue.push(record);
      this.bySession.set(record.sessionId, queue);
      this.held.add(record.sessionId);
    }
    // A store that only preserves arrival order still restores the priority
    // block first.
    for (const sessionId of this.bySession.keys()) {
      const queue = this.bySession.get(sessionId) ?? [];
      this.bySession.set(sessionId, orderQueue(queue));
    }
    return records.length;
  }

  isHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** A controller attached: the restored queue may drain again. */
  resume(sessionId: string): void {
    this.held.delete(sessionId);
  }

  /** Restored sessions can have a durable queue before the Host opens them. */
  sessionIds(): Iterable<string> {
    return this.bySession.keys();
  }

  list(sessionId: string): QueuedTurnRecord[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  size(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0;
  }

  peek(sessionId: string): QueuedTurnRecord | undefined {
    return this.bySession.get(sessionId)?.[0];
  }

  position(sessionId: string, id: string): number | undefined {
    const index = (this.bySession.get(sessionId) ?? []).findIndex((record) => record.id === id);
    return index === -1 ? undefined : index + 1;
  }

  find(id: string): QueuedTurnRecord | undefined {
    for (const queue of this.bySession.values()) {
      const record = queue.find((candidate) => candidate.id === id);
      if (record) return record;
    }
    return undefined;
  }

  async push(record: QueuedTurnRecord): Promise<number> {
    if (record.deliveryToken !== undefined || this.find(record.id)) {
      throw racpError("CONFLICT", "a delivery reservation cannot be inserted or replaced");
    }
    const queue = this.bySession.get(record.sessionId) ?? [];
    if (queue.length >= this.maxPerSession) {
      throw racpError("AGENT_BUSY", "the session queue is full", {
        details: { queueFull: true, maxQueuedTurnsPerSession: this.maxPerSession },
      });
    }
    await this.store.push(record);
    // A plain entry always lands after the priority block.
    queue.push(record);
    this.bySession.set(record.sessionId, queue);
    return queue.length;
  }

  async remove(sessionId: string, id: string): Promise<QueuedTurnRecord | undefined> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return undefined;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1) return undefined;
    if (queue[index]?.deliveryToken !== undefined) {
      throw racpError("CONFLICT", "the queued input has already been reserved");
    }
    const removed = await this.store.remove(id);
    if (!removed && this.store.claim) throw racpError("CONFLICT", "the durable queue has changed");
    const [record] = queue.splice(index, 1);
    if (queue.length === 0) this.bySession.delete(sessionId);
    return record;
  }

  /** Keep durable reservations in place, including their capacity and idempotency keys. */
  async claim(record: QueuedTurnRecord, path: "prompt" | "steer"): Promise<QueueDelivery | undefined> {
    const { sessionId, id } = record;
    if (this.peek(sessionId) !== record || record.deliveryToken !== undefined) return undefined;
    if (!this.store.claim) {
      // Legacy prompt adapters remove before dispatch; steering reserves only in memory.
      if (path === "prompt" && !await this.shift(sessionId)) return undefined;
      return {
        durable: false,
        settle: async (outcome) => {
          if (path === "prompt" && outcome === "release") await this.requeueFront(record);
          if (path === "steer" && outcome === "complete") await this.remove(sessionId, id);
        },
      };
    }

    const token = await this.store.claim(sessionId, id);
    if (!token) return undefined;
    record.deliveryToken = token;
    return this.reservation(record, token);
  }

  /** Only a restored or abandoned attempt can be completed by local review. */
  async completeReviewed(record: QueuedTurnRecord): Promise<void> {
    if (!record.deliveryToken || this.peek(record.sessionId) !== record) {
      throw racpError("CONFLICT", "the reserved queue head changed");
    }
    await this.reservation(record, record.deliveryToken).settle("complete");
  }

  private reservation(record: QueuedTurnRecord, token: string): QueueDelivery {
    const { sessionId, id } = record;
    return {
      durable: true,
      settle: async (outcome) => {
        if (record.deliveryToken !== token || !await this.store.settle?.(id, token, outcome)) {
          throw racpError("CONFLICT", "the durable delivery reservation could not be settled");
        }
        if (outcome === "release") {
          delete record.deliveryToken;
        } else {
          const queue = this.bySession.get(sessionId);
          if (queue?.[0] !== record) throw racpError("CONFLICT", "the reserved queue head changed");
          queue.shift();
          if (!queue.length) this.bySession.delete(sessionId);
        }
      },
    };
  }

  /** Legacy storage only. Durable stores must not use delete-and-reinsert delivery. */
  async shift(sessionId: string): Promise<QueuedTurnRecord | undefined> {
    if (this.store.claim) throw racpError("CONFLICT", "durable delivery requires a reservation");
    const head = this.peek(sessionId);
    if (!head) return undefined;
    return this.remove(sessionId, head.id);
  }

  /** Return an unaccepted head after a busy reply or a change during dequeue. */
  async requeueFront(record: QueuedTurnRecord): Promise<void> {
    if (this.store.claim || record.deliveryToken !== undefined) {
      throw racpError("CONFLICT", "durable delivery requires token settlement");
    }
    const queue = this.bySession.get(record.sessionId) ?? [];
    // Restore the live head first: a store outage must leave it cancelable
    // and available to the next serialized delivery attempt.
    queue.unshift(record);
    this.bySession.set(record.sessionId, queue);
    if (this.store.requeueFront) await this.store.requeueFront(record);
    // Legacy stores can only offer their normal insertion order on restart.
    else await this.store.push(record);
  }

  /**
   * Promote one entry to the end of its session's priority block ("send now").
   * `false` when the entry is not queued or already promoted: promotion is
   * one-way, so the mirror never moves a promoted entry again.
   */
  async promote(sessionId: string, id: string): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const record = queue.find((candidate) => candidate.id === id);
    if (!record || record.priority !== undefined || record.deliveryToken !== undefined) return false;
    // Never move a later input ahead of a reserved plain head.
    if (queue[0]?.deliveryToken !== undefined && queue[0].priority === undefined) return false;
    if (this.store.prioritize) await this.store.prioritize(id);
    record.priority = nextPriority(queue);
    this.bySession.set(sessionId, orderQueue(queue));
    return true;
  }

  /**
   * Swap one plain-queue entry with its adjacent non-prioritized neighbour.
   * `false` when the entry is missing, promoted, or already at that edge; a
   * promoted entry is never used as a neighbour.
   */
  async reorder(sessionId: string, id: string, direction: QueueReorderDirection): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1 || queue[index]?.priority !== undefined || queue[index]?.deliveryToken !== undefined) return false;
    const neighbourIndex = adjacentIndex(queue, index, direction);
    if (neighbourIndex === -1 || queue[neighbourIndex]?.deliveryToken !== undefined) return false;
    if (this.store.reorder && !(await this.store.reorder(id, direction))) return false;
    const current = queue[index];
    const neighbour = queue[neighbourIndex];
    if (!current || !neighbour) return false;
    queue[neighbourIndex] = current;
    queue[index] = neighbour;
    return true;
  }
}
