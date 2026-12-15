import { RACP_EVENT_NOTIFICATION, RacpError, type RacpCursor, type RacpEventEnvelope } from "@pi-harbor/shared";

import { isNotification, type JsonRpcMessage } from "./jsonrpc.js";

/** Over this much unaccepted backlog a connection starts shedding frames (§4.10). */
export const RACP_SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;

/** The backlog level a transport's `onDrain` reports as recovered (§4.10). */
export const RACP_SEND_LOW_WATER_BYTES = 1024 * 1024;

/**
 * WebSocket "try again later". The connection was closed because its send
 * backlog overflowed, not because the credential or protocol is wrong: a
 * client reconnects and resumes from its durable cursor.
 */
export const RACP_CLOSE_CLIENT_TOO_SLOW = 1013;

/**
 * The optional backlog signal a transport may expose (design §4.10).
 * `bufferedBytes` counts bytes handed to the transport the peer has not
 * accepted yet; `onDrain` fires once that backlog falls below the low-water
 * mark. Transports without it (direct WebSocket, SSH) are never measured.
 */
export type BackpressureTransport = {
  bufferedBytes?(): number;
  onDrain?(handler: () => void): void;
};

/**
 * What a pending server→client frame is worth when the backlog is full:
 * ephemeral events are replaceable and dropped; durable events, responses and
 * server requests cannot be lost, so the connection is closed instead.
 */
export type SendPriority = "ephemeral" | "durable" | "critical";

export type SendPolicyClose = {
  code: number;
  reason: "CLIENT_TOO_SLOW";
  error: RacpError;
  /** Durable cursor of the last event the transport accepted; the resume point. */
  lastSafeCursor?: RacpCursor;
  /** Ephemeral events shed on this connection before it was closed. */
  droppedEphemeralEvents: number;
};

export type SendDecision =
  | { action: "send" }
  | { action: "drop"; droppedEphemeralEvents: number }
  | { action: "close"; close: SendPolicyClose };

/**
 * The event-log split (`AgentHost`'s `EventHub.deliver`): durable events are
 * the ones carrying a `sequence`; an ephemeral event only carries
 * `afterSequence`. Responses, server requests and every other notification are
 * critical.
 */
export function framePriority(message: JsonRpcMessage): SendPriority {
  if (!isNotification(message) || message.method !== RACP_EVENT_NOTIFICATION) return "critical";
  const envelope = message.params as RacpEventEnvelope | undefined;
  return typeof envelope?.sequence === "number" ? "durable" : "ephemeral";
}

/** UTF-8 byte length of one encoded frame, without allocating a Buffer. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Per-connection send gate for the backlog signal (design §4.10). Before a
 * frame reaches the transport, `review` compares `bufferedBytes() + frame`
 * against the high-water mark: over it, ephemeral events are dropped and
 * counted while anything else closes the connection with `CLIENT_TOO_SLOW`
 * and the last safe durable cursor. A transport without `bufferedBytes`
 * always sends, so direct and SSH connections behave as before.
 */
export class SendPolicy {
  private cursor: RacpCursor | undefined;
  private droppedEphemeral = 0;
  private congested = false;

  constructor(private readonly transport: BackpressureTransport) {
    transport.onDrain?.(() => this.drain());
  }

  /** Durable cursor of the last event the transport accepted: where to resume. */
  get lastSafeCursor(): RacpCursor | undefined {
    return this.cursor;
  }

  /** Ephemeral events dropped so far because the backlog was over the high mark. */
  get dropped(): number {
    return this.droppedEphemeral;
  }

  /** True between an over-high decision and the transport's low-water drain. */
  get isCongested(): boolean {
    return this.congested;
  }

  /** Decide one server→client frame; `frame` is the encoded JSON-RPC text. */
  review(message: JsonRpcMessage, frame: string): SendDecision {
    const buffered = this.bufferedBytes();
    if (buffered === undefined) return this.accept(message);
    if (buffered + utf8ByteLength(frame) <= RACP_SEND_HIGH_WATER_BYTES) {
      if (buffered < RACP_SEND_LOW_WATER_BYTES) this.congested = false;
      return this.accept(message);
    }
    this.congested = true;
    if (framePriority(message) === "ephemeral") {
      this.droppedEphemeral += 1;
      return { action: "drop", droppedEphemeralEvents: this.droppedEphemeral };
    }
    return { action: "close", close: this.closeDecision() };
  }

  private drain(): void {
    this.congested = false;
  }

  private accept(message: JsonRpcMessage): SendDecision {
    if (isNotification(message) && message.method === RACP_EVENT_NOTIFICATION) {
      const envelope = message.params as RacpEventEnvelope | undefined;
      if (typeof envelope?.sequence === "number") {
        this.cursor = { epoch: envelope.epoch, sequence: envelope.sequence };
      }
    }
    return { action: "send" };
  }

  private closeDecision(): SendPolicyClose {
    const lastSafeCursor = this.cursor;
    return {
      code: RACP_CLOSE_CLIENT_TOO_SLOW,
      reason: "CLIENT_TOO_SLOW",
      error: new RacpError("CLIENT_TOO_SLOW", "the connection send backlog exceeded the high-water mark", {
        ...(lastSafeCursor ? { details: { lastSafeCursor } } : {}),
      }),
      droppedEphemeralEvents: this.droppedEphemeral,
      ...(lastSafeCursor ? { lastSafeCursor } : {}),
    };
  }

  private bufferedBytes(): number | undefined {
    let bytes: number | undefined;
    try {
      bytes = this.transport.bufferedBytes?.();
    } catch {
      // An unreadable measurement is no measurement: fall back to direct sends.
      bytes = undefined;
    }
    return typeof bytes === "number" && Number.isFinite(bytes) ? bytes : undefined;
  }
}
