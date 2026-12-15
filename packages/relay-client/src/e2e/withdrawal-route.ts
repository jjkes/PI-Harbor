import type { DeviceLink, LinkTimerPort, TimerHandle } from "../account/link.js";
import type { Withdrawal, Withdrawals } from "../account/withdrawals.js";
import type { WithdrawalControl } from "./records.js";
import type { RouteTransport } from "./transport.js";

const DEADLINE = 10_000;

interface RouteOptions {
  link: DeviceLink;
  timers: LinkTimerPort;
  withdrawals: Withdrawals;
  onWithdrawal: ((subject: string) => Promise<void>) | undefined;
}

/** One authenticated route. A receipt can only settle a bye sent on this route. */
export class WithdrawalRoute {
  private timer: TimerHandle = null;
  private waiting?: { id: string; finish: (ok: boolean) => void };
  private received = false;
  private closed = false;

  constructor(
    private readonly options: RouteOptions,
    private readonly routeId: string,
    readonly peer: string,
    private readonly subject: string | null,
    private readonly dedicated: boolean,
    readonly transport: RouteTransport,
  ) {
    if (dedicated && subject) this.deadline();
  }

  private deadline(): void {
    this.timer = this.options.timers.setTimeout(() => this.close("PEER_OFFLINE"), DEADLINE);
  }

  private clearDeadline(): void {
    if (this.timer !== null) this.options.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  close(code = "CLOSED"): void {
    if (!this.closed) this.options.link.closeRoute(this.routeId, code);
  }

  ended(reason: string): void {
    this.closed = true;
    this.clearDeadline();
    this.waiting?.finish(false);
    this.transport.ended(reason);
  }

  async deliver(item: Withdrawal): Promise<boolean> {
    const { withdrawals } = this.options;
    if (this.closed || this.waiting || this.subject || this.peer !== item.targetDeviceId) return false;
    const { withdrawalId, reason } = item;
    // Dedicated retries are counted before opening the route, including rejected handshakes.
    if (!this.dedicated && !await withdrawals.attempt(this.peer, withdrawalId)) return !this.closed;
    if (this.closed || this.waiting) return false;
    return new Promise<boolean>((finish) => {
      this.waiting = { id: withdrawalId, finish };
      this.deadline();
      this.transport.records.sendControl({ type: "bye", reason, withdrawalId });
    });
  }

  control(record: WithdrawalControl): void {
    const { withdrawals, onWithdrawal } = this.options;
    const { withdrawalId } = record;
    if (record.type === "bye.ack") {
      const waiting = this.waiting;
      if (!waiting || waiting.id !== withdrawalId) return this.close("E2E_RECORD_INVALID");
      delete this.waiting;
      this.clearDeadline();
      // A dedicated responder closes immediately after its ACK. Persist even
      // if the close arrives before the local document write has completed.
      void withdrawals.ack(this.peer, withdrawalId).then(() => waiting.finish(true), () => waiting.finish(false));
      return;
    }
    if (!this.subject || (this.dedicated && this.received)) return this.close("E2E_RECORD_INVALID");
    this.received = true;
    this.clearDeadline();
    void withdrawals.receive(this.subject, withdrawalId, onWithdrawal).then(() => {
      if (this.closed) return;
      this.transport.records.sendControl({ type: "bye.ack", withdrawalId });
      if (this.dedicated) this.close();
    }, () => this.close("E2E_RECORD_INVALID"));
  }
}
