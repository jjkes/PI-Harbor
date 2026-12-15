import type { DeviceLink, LinkTimerPort } from "../account/link.js";
import type { NoiseCipher } from "./noise.js";
import { RecordChannel, type WithdrawalControl } from "./records.js";

export interface RelayPeer {
  readonly accountId: string;
  readonly deviceId: string;
  readonly hostId: string;
  readonly routeId: string;
}

/** Structural intersection of the RACP client and server transports; no Node imports. */
export interface RelayTransportConnection {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (frame: string, byteLength: number) => void): void;
  onClose(handler: (info: { code: number; reason: string }) => void): void;
  onError(handler: (error: Error) => void): void;
  bufferedBytes(): number;
  onDrain(handler: () => void): void;
}

export type RelayHostAccept = (peer: RelayPeer, transport: RelayTransportConnection) => void;

const utf8 = new TextEncoder();

export class RouteTransport implements RelayTransportConnection {
  readonly records: RecordChannel;
  private closed: { code: number; reason: string } | null = null;
  private message?: (frame: string, byteLength: number) => void;
  private disconnected?: (info: { code: number; reason: string }) => void;
  private error?: (error: Error) => void;
  private drain?: () => void;

  constructor(
    cipher: NoiseCipher,
    timers: LinkTimerPort,
    private readonly link: DeviceLink,
    private readonly routeId: string,
    options: { onControl?: (record: WithdrawalControl) => void; controlOnly?: boolean } = {},
  ) {
    this.records = new RecordChannel({
      ...options,
      cipher,
      timers,
      sendData: (bytes) => link.sendData(routeId, bytes),
      sendCredit: (bytes) => link.sendCredit(routeId, bytes),
      onMessage: (frame) => {
        if (!this.message) return this.close(1002);
        this.message(frame, utf8.encode(frame).length);
      },
      onError: (code) => {
        try {
          this.error?.(new Error(code));
        } finally {
          link.closeRoute(routeId, code);
        }
      },
      onDrain: () => this.drain?.(),
    });
  }

  send(text: string): void {
    if (this.closed) throw new Error("route is closed");
    this.records.send(text);
  }

  close(code = 1000): void {
    // RACP error text can contain private session information. Only fixed codes
    // belong on the relay-visible control channel.
    if (!this.closed) this.link.closeRoute(this.routeId, code === 1000 ? "CLOSED" : "RACP_CLOSED");
  }

  ended(reason: string): void {
    if (this.closed) return;
    this.records.dispose();
    this.closed = { code: reason === "CLOSED" ? 1000 : 1006, reason };
    this.disconnected?.(this.closed);
  }

  onMessage(handler: (frame: string, byteLength: number) => void): void {
    this.message = handler;
  }

  onClose(handler: (info: { code: number; reason: string }) => void): void {
    if (this.closed) handler(this.closed);
    else this.disconnected = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.error = handler;
  }

  onDrain(handler: () => void): void {
    this.drain = handler;
  }

  bufferedBytes(): number {
    return this.records.bufferedBytes();
  }
}
