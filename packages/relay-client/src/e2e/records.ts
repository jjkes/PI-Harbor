import { LINK_DATA_HEADER_BYTES, LINK_NOISE_MAX_BYTES, LINK_ROUTE_CREDIT_BYTES } from "@pi-harbor/shared/relay";
import { Type } from "typebox";
import * as Value from "typebox/value";
import type { LinkTimerPort, TimerHandle } from "../account/link.js";

const TAG_BYTES = 16;
const FRAGMENT_BYTES = LINK_NOISE_MAX_BYTES - TAG_BYTES - 1;
const RECORD_OVERHEAD = LINK_DATA_HEADER_BYTES + TAG_BYTES + 1;
const MESSAGE_LIMIT = 1024 * 1024;
const BUFFER_LIMIT = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const CREDIT_BATCH = 64 * 1024;
const CREDIT_DELAY_MS = 50;
const MORE = 0x01;
const LAST = 0x02;
const CONTROL = 0x10;
const INVALID = "E2E_RECORD_INVALID";
const OVER_CREDIT = "ROUTE_CREDIT_EXCEEDED";
const encoder = new TextEncoder();

const withdrawalId = Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" });
const strict = { additionalProperties: false };
const withdrawalControl = Type.Union([
  Type.Object({
    type: Type.Literal("bye"),
    withdrawalId,
    reason: Type.Union([Type.Literal("signed_out"), Type.Literal("sharing_disabled")]),
  }, strict),
  Type.Object({ type: Type.Literal("bye.ack"), withdrawalId }, strict),
]);
export type WithdrawalControl = Type.Static<typeof withdrawalControl>;

interface RecordChannelOptions {
  cipher: {
    seal(plain: Uint8Array): Uint8Array;
    open(ciphertext: Uint8Array): Uint8Array;
  };
  timers: LinkTimerPort;
  sendData: (sealed: Uint8Array) => boolean;
  sendCredit: (bytes: number) => boolean;
  onMessage: (text: string) => void;
  onControl?: (record: WithdrawalControl) => void;
  controlOnly?: boolean;
  onError: (code: string) => void;
  onDrain?: () => void;
}

export function decode(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    if (decoder.fatal && decoder.ignoreBOM) return decoder.decode(bytes);
  }
  // Hermes may lack a fatal TextDecoder. URI decoding also rejects malformed UTF-8.
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 4096)));
  }
  return decodeURIComponent(chunks.join("").replace(/[%\x80-\xff]/g, (c) => `%${c.charCodeAt(0).toString(16)}`));
}

/** One established route. The link owns the outer header, but both windows count it. */
export class RecordChannel {
  private closed = false;
  private sending = false;
  private readonly queue: Uint8Array[] = [];
  private head = 0;
  private outstanding = 0;
  private available = LINK_ROUTE_CREDIT_BYTES;
  private granted = LINK_ROUTE_CREDIT_BYTES;
  private pendingCredit = 0;
  private timer: TimerHandle = null;
  private partial = new Uint8Array(0);
  private used = 0;

  constructor(private readonly options: RecordChannelOptions) {}

  /** Includes queued records and bytes in flight until credited (§4.10). */
  bufferedBytes(): number {
    return this.outstanding;
  }

  send(text: string): void {
    if (this.closed) return;
    if (this.options.controlOnly) return this.fail(INVALID);
    // TextEncoder would silently replace an unpaired UTF-16 surrogate.
    if (text.length > MESSAGE_LIMIT || /[\ud800-\udfff]/u.test(text)) return this.fail(INVALID);
    this.enqueue(encoder.encode(text), LAST);
  }

  sendControl(record: WithdrawalControl): void {
    if (this.closed) return;
    if (!this.options.onControl || !Value.Check(withdrawalControl, record)) return this.fail(INVALID);
    this.enqueue(encoder.encode(JSON.stringify(record)), CONTROL);
  }

  private enqueue(bytes: Uint8Array, finalType: typeof LAST | typeof CONTROL): void {
    if (bytes.length > (finalType === CONTROL ? FRAGMENT_BYTES : MESSAGE_LIMIT)) return this.fail(INVALID);
    const count = Math.max(1, Math.ceil(bytes.length / FRAGMENT_BYTES));
    const total = bytes.length + count * RECORD_OVERHEAD;
    if (this.outstanding + total > BUFFER_LIMIT) return this.fail("CLIENT_TOO_SLOW");
    try {
      for (let index = 0; index < count; index++) {
        const offset = index * FRAGMENT_BYTES;
        const fragment = bytes.subarray(offset, offset + FRAGMENT_BYTES);
        const plain = new Uint8Array(1 + fragment.length);
        plain[0] = index === count - 1 ? finalType : MORE;
        plain.set(fragment, 1);
        const sealed = this.options.cipher.seal(plain);
        if (sealed.length !== plain.length + TAG_BYTES) return this.fail(INVALID);
        this.queue.push(sealed);
      }
    } catch {
      return this.fail(INVALID);
    }
    this.outstanding += total;
    this.flush();
  }

  credit(bytes: number): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || this.available + bytes > LINK_ROUTE_CREDIT_BYTES) {
      return this.fail(OVER_CREDIT);
    }
    const wasHigh = this.outstanding >= LOW_WATER;
    this.available += bytes;
    this.outstanding -= bytes;
    this.flush();
    if (!this.closed && wasHigh && this.outstanding < LOW_WATER) this.options.onDrain?.();
  }

  private flush(): void {
    // A synchronous link can return credit inside sendData. Debit before dispatch.
    if (this.sending) return;
    this.sending = true;
    try {
      while (!this.closed && this.head < this.queue.length) {
        const sealed = this.queue[this.head]!;
        const wireBytes = sealed.length + LINK_DATA_HEADER_BYTES;
        if (wireBytes > this.available) break;
        this.available -= wireBytes;
        this.head++;
        if (!this.options.sendData(sealed)) return this.fail("ROUTE_CLOSED");
      }
    } catch {
      this.fail("ROUTE_CLOSED");
    } finally {
      this.sending = false;
      if (this.head > 0) this.queue.splice(0, this.head);
      this.head = 0;
    }
  }

  receive(sealed: Uint8Array): void {
    if (this.closed) return;
    if (sealed.length <= TAG_BYTES || sealed.length > LINK_NOISE_MAX_BYTES) return this.fail(INVALID);
    const wireBytes = LINK_DATA_HEADER_BYTES + sealed.length;
    if (wireBytes > this.granted) return this.fail(OVER_CREDIT);
    this.granted -= wireBytes;
    let message: string | undefined;
    try {
      const plain = this.options.cipher.open(sealed);
      if (plain.length !== sealed.length - TAG_BYTES) return this.fail(INVALID);
      const type = plain[0];
      const body = plain.subarray(1);
      if (type === CONTROL) {
        if (this.used !== 0 || !this.options.onControl) return this.fail(INVALID);
        const record: unknown = JSON.parse(decode(body));
        if (!Value.Check(withdrawalControl, record)) return this.fail(INVALID);
        this.options.onControl(record);
      } else {
        if (this.options.controlOnly || (type !== MORE && type !== LAST)) return this.fail(INVALID);
        message = this.fragment(type, body);
      }
    } catch {
      return this.fail(INVALID);
    }
    if (message !== undefined) this.options.onMessage(message);
    if (this.closed) return;
    // Credit each accepted fragment, not just LAST: a message can exceed a window.
    this.pendingCredit += wireBytes;
    if (this.pendingCredit >= CREDIT_BATCH) this.returnCredit();
    else if (this.timer === null) {
      this.timer = this.options.timers.setTimeout(() => this.returnCredit(), CREDIT_DELAY_MS);
    }
  }

  private fragment(type: typeof MORE | typeof LAST, body: Uint8Array): string | undefined {
    const size = this.used + body.length;
    if (size > MESSAGE_LIMIT || (type === MORE && body.length === 0)) throw new Error(INVALID);
    if (type === LAST && this.used === 0) return decode(body);
    // Geometric growth bounds memory even for a long run of tiny fragments.
    if (this.partial.length < size) {
      const next = new Uint8Array(Math.min(MESSAGE_LIMIT, Math.max(size, this.partial.length * 2)));
      next.set(this.partial);
      this.partial = next;
    }
    this.partial.set(body, this.used);
    this.used = size;
    if (type === MORE) return undefined;
    const message = decode(this.partial.subarray(0, size));
    this.partial = new Uint8Array(0);
    this.used = 0;
    return message;
  }

  private returnCredit(): void {
    if (this.closed || !this.pendingCredit) return;
    this.clearTimer();
    const bytes = this.pendingCredit;
    this.pendingCredit = 0;
    this.granted += bytes;
    try {
      if (!this.options.sendCredit(bytes)) this.fail("ROUTE_CLOSED");
    } catch {
      this.fail("ROUTE_CLOSED");
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) this.options.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private fail(code: string): void {
    if (this.closed) return;
    this.dispose();
    this.options.onError(code);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.queue.length = 0;
    this.head = 0;
    this.outstanding = 0;
    this.pendingCredit = 0;
    this.partial = new Uint8Array(0);
    this.used = 0;
  }
}
