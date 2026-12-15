type PendingRetry = {
  turnId: string;
  delayMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** A wake-up never owns a prompt: it can only ask admission to inspect the live queue. */
export class BusyDeliveryRetries {
  private readonly pending = new Map<string, PendingRetry>();
  private disposed = false;

  constructor(private readonly wake: (sessionId: string) => void) {}

  schedule(sessionId: string, turnId: string): void {
    if (this.disposed) return;
    const previous = this.pending.get(sessionId);
    this.clear(sessionId);
    const retry: PendingRetry = {
      turnId,
      delayMs: previous?.turnId === turnId ? Math.min(previous.delayMs * 2, 30_000) : 2_000,
    };
    this.pending.set(sessionId, retry);
    retry.timer = setTimeout(() => {
      if (this.pending.get(sessionId) !== retry) return;
      retry.timer = undefined;
      this.wake(sessionId);
    }, retry.delayMs);
    retry.timer.unref?.();
  }

  /** A real idle signal bypasses the delay, not the growing retry budget. */
  release(sessionId: string): void {
    const retry = this.pending.get(sessionId);
    if (!retry) return;
    clearTimeout(retry.timer);
    retry.timer = undefined;
  }

  waiting(sessionId: string): boolean {
    return this.pending.get(sessionId)?.timer !== undefined;
  }

  headChanged(sessionId: string, headId?: string): boolean {
    const retry = this.pending.get(sessionId);
    if (!retry || retry.turnId === headId) return false;
    this.clear(sessionId);
    return true;
  }

  rescheduleIfBusy(sessionId: string): void {
    const retry = this.pending.get(sessionId);
    if (retry && !retry.timer) this.schedule(sessionId, retry.turnId);
  }

  clear(sessionId: string): void {
    this.release(sessionId);
    this.pending.delete(sessionId);
  }

  dispose(): void {
    this.disposed = true;
    for (const sessionId of this.pending.keys()) this.clear(sessionId);
  }
}
