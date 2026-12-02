import type { LinkFrame } from "@pi-harbor/shared/relay";
import type { WebSocketFactory, WebSocketLike } from "../src/protocol/crypto.js";
import type { LinkTimerPort, TimerHandle } from "../src/account/link.js";

/*
 * Deterministic doubles for the device link and the connection-path selector:
 * a virtual clock the tests step by hand, and a WebSocket whose open, close and
 * inbound frames are explicit. Nothing here sleeps, so a 30 s heartbeat and a
 * 90 s silence cost no time at all.
 */

interface ScheduledTimer {
  at: number;
  callback: () => void;
}

/** How many timers one `advance` may run before the test is clearly wrong. */
const MAX_TIMER_DRAIN = 10_000;

/** A `LinkTimerPort` over a virtual clock. */
export class VirtualClock implements LinkTimerPort {
  private time: number;
  private nextHandle = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(startIso = "2026-12-01T08:00:00.000Z") {
    this.time = Date.parse(startIso);
  }

  now = (): number => this.time;

  setTimeout(callback: () => void, milliseconds: number): TimerHandle {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.timers.set(handle, { at: this.time + Math.max(0, milliseconds), callback });
    return handle;
  }

  clearTimeout(handle: TimerHandle): void {
    if (typeof handle === "number") this.timers.delete(handle);
  }

  /** Milliseconds until the earliest pending timer, or `null` when idle. */
  pendingDelay(): number | null {
    const earliest = this.earliest();
    return earliest === null ? null : Math.max(0, earliest.at - this.time);
  }

  pendingCount(): number {
    return this.timers.size;
  }

  /** Step the clock, running every timer that falls due on the way. */
  advance(milliseconds: number): void {
    const target = this.time + milliseconds;
    for (let runs = 0; ; runs += 1) {
      if (runs > MAX_TIMER_DRAIN) throw new Error("the virtual clock is looping on one deadline");
      const due = this.earliest();
      if (due === null || due.at > target) break;
      this.time = Math.max(this.time, due.at);
      this.timers.delete(due.handle);
      const timer = due.timer;
      if (timer !== undefined) timer.callback();
    }
    this.time = target;
  }

  private earliest(): { handle: number; at: number; timer: ScheduledTimer | undefined } | null {
    let best: { handle: number; at: number; timer: ScheduledTimer | undefined } | null = null;
    for (const [handle, timer] of this.timers) {
      if (best === null || timer.at < best.at || (timer.at === best.at && handle < best.handle)) {
        best = { handle, at: timer.at, timer };
      }
    }
    return best;
  }
}

/** One recorded frame. */
export type SentFrame = LinkFrame;

/** A WebSocket the test drives by hand. */
export class FakeSocket implements WebSocketLike {
  readonly sent: (string | Uint8Array)[] = [];
  closed: { code: number; reason: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols: readonly string[],
  ) {}

  send(data: string | Uint8Array): void {
    if (this.closed !== null) throw new Error("the socket is closed");
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed !== null) return;
    this.closed = { code, reason };
    this.onclose?.({ code, reason });
  }

  /** The relay accepted the upgrade. */
  open(): void {
    this.onopen?.();
  }

  /** Deliver one frame from the relay. */
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** Deliver bytes the relay would never send as a JSON frame. */
  receiveRaw(data: string | Uint8Array): void {
    this.onmessage?.({ data });
  }

  /** The relay dropped the connection. */
  drop(code = 1006, reason = "lost"): void {
    this.closed = { code, reason };
    this.onclose?.({ code, reason });
  }

  frames(): SentFrame[] {
    return this.sent
      .filter((data): data is string => typeof data === "string")
      .map((data) => JSON.parse(data) as SentFrame);
  }

  types(): string[] {
    return this.frames().map((frame) => frame.type);
  }

  framesOf<T extends SentFrame["type"]>(type: T): Extract<SentFrame, { type: T }>[] {
    return this.frames().filter((frame): frame is Extract<SentFrame, { type: T }> => frame.type === type);
  }

  forget(): void {
    this.sent.length = 0;
  }
}

/** Every socket the link opened, oldest first. */
export class FakeSockets {
  readonly sockets: FakeSocket[] = [];

  readonly factory: WebSocketFactory = (url, protocols) => {
    const socket = new FakeSocket(url, protocols);
    this.sockets.push(socket);
    return socket;
  };

  get latest(): FakeSocket {
    const socket = this.sockets[this.sockets.length - 1];
    if (socket === undefined) throw new Error("the link has not opened a socket yet");
    return socket;
  }

  get count(): number {
    return this.sockets.length;
  }
}

/** Let every pending promise continuation run. */
export async function flush(): Promise<void> {
  for (let step = 0; step < 16; step += 1) await Promise.resolve();
}
