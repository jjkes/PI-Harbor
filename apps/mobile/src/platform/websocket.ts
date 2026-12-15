import type { WebSocketFactory, WebSocketLike } from "@pi-harbor/relay-client/protocol";

/*
 * The device link's transport on Hermes (android app design §3.3, §6.2).
 *
 * The relay client asks for a `WebSocketFactory` and assigns four handlers plus
 * `send`/`close`; nothing else of the platform's WebSocket is used. React Native
 * provides the global `WebSocket`, so this port is the only place the app touches
 * it — the protocol core stays free of `ws`, `node:*` and any browser global.
 *
 * Two platform differences matter and are handled here:
 *
 * 1. React Native hands binary frames over as a `Blob` unless `binaryType` is
 *    set, and the client's frame reader wants a `Uint8Array`. The port sets
 *    `binaryType = "arraybuffer"` before the handlers are attached, so no frame
 *    can slip through in the wrong shape.
 * 2. React Native does not expose protocol-level ping/pong, so the link's
 *    liveness check is the application-level `link.ping` the relay answers
 *    (main design §2.8). This port adds no keepalive of its own: a second
 *    heartbeat is how one socket ends up closing the other.
 */

/** The close event as React Native delivers it; `code` may be absent. */
type RawCloseEvent = { readonly code?: number; readonly reason?: string };

/** The message event before normalisation: text, binary, or unreadable. */
type RawMessageEvent = { readonly data?: unknown };

type RawWebSocketLike = {
  binaryType?: string;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: RawMessageEvent) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: RawCloseEvent) => void) | null;
};

/**
 * The minimal shape this port needs from a WebSocket constructor. Structurally
 * satisfied by React Native's global, and small enough that a test can hand in
 * a fake without imitating the whole class.
 */
export type WebSocketCtorLike = new (url: string, protocols?: readonly string[]) => RawWebSocketLike;

/** The close code for "transport gone", used when the platform omits one. */
const ABNORMAL_CLOSURE = 1006;

/** Codes React Native refuses to let a client send; both originate in the platform. */
const RESERVED_CLOSE_CODES = new Set([1005, 1006]);

/**
 * Copy a `Uint8Array` view into a standalone `ArrayBuffer`: React Native would
 * otherwise send the whole backing store, which can be shared with other data.
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Normalise one inbound frame to what `WebSocketLike.onmessage` promises: a
 * string for a text frame, a `Uint8Array` for a binary one. Anything else (a
 * `Blob` from a socket whose `binaryType` was reset, a `null` keepalive) is
 * dropped instead of being forwarded as a frame the client cannot parse.
 */
function normalizeFrame(data: unknown): string | Uint8Array | null {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
}

/**
 * The adapter itself. It exists as a class because the relay client assigns
 * `socket.onopen = …` on the value this factory returns: a plain object literal
 * would store those handlers on the wrapper and the real socket would never see
 * them, so nothing would ever open. Each accessor installs a forwarding handler
 * on the platform socket and reads it back, which keeps assignment symmetric.
 */
class HermesSocket implements WebSocketLike {
  private readonly socket: RawWebSocketLike;

  constructor(socket: RawWebSocketLike) {
    this.socket = socket;
    // Set before the first handler can be attached, so an inbound binary frame
    // is already an ArrayBuffer before `normalizeFrame` sees it.
    socket.binaryType = "arraybuffer";
  }

  send(data: string | Uint8Array): void {
    this.socket.send(typeof data === "string" ? data : toArrayBuffer(data));
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code === undefined || RESERVED_CLOSE_CODES.has(code) ? undefined : code, reason);
  }

  get onopen(): ((event: never) => void) | null {
    return this.openHandler;
  }

  set onopen(handler: ((event: never) => void) | null) {
    this.openHandler = handler;
    this.socket.onopen = handler === null ? null : (event) => handler(event as never);
  }

  get onmessage(): ((event: never) => void) | null {
    return this.messageHandler;
  }

  set onmessage(handler: ((event: never) => void) | null) {
    this.messageHandler = handler;
    this.socket.onmessage =
      handler === null
        ? null
        : (event) => {
            const frame = normalizeFrame(event?.data);
            // A frame the client cannot parse is not a message: dropping it
            // leaves the link's own timeout to report the stall.
            // The client's handler reads `event.data`, so wrap the frame.
            if (frame !== null) handler({ data: frame } as never);
          };
  }

  get onerror(): ((event: never) => void) | null {
    return this.errorHandler;
  }

  set onerror(handler: ((event: never) => void) | null) {
    this.errorHandler = handler;
    this.socket.onerror = handler === null ? null : (event) => handler(event as never);
  }

  get onclose(): ((event: never) => void) | null {
    return this.closeHandler;
  }

  set onclose(handler: ((event: never) => void) | null) {
    this.closeHandler = handler;
    this.socket.onclose =
      handler === null
        ? null
        : (event) =>
            handler({
              code: event?.code ?? ABNORMAL_CLOSURE,
              reason: event?.reason ?? "",
            } as never);
  }

  private openHandler: ((event: never) => void) | null = null;
  private messageHandler: ((event: never) => void) | null = null;
  private errorHandler: ((event: never) => void) | null = null;
  private closeHandler: ((event: never) => void) | null = null;
}

/**
 * Wrap one platform constructor. Kept separate from the global lookup so the
 * tests exercise the same code the app runs, with a fake constructor.
 */
export function createWebSocketFactory(open: WebSocketCtorLike): WebSocketFactory {
  return (url, protocols) => new HermesSocket(new open(url, protocols));
}

/**
 * The factory the account service is given. The constructor is resolved on each
 * call so a test (or a Metro-only session) can start before the global exists,
 * and so a missing global is a clear error at connect time instead of a crash
 * while the bundle loads.
 */
export function hermesWebSocketFactory(): WebSocketFactory {
  return (url, protocols) => {
    const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
    if (typeof ctor !== "function") {
      throw new Error("this runtime has no global WebSocket");
    }
    return createWebSocketFactory(ctor as WebSocketCtorLike)(url, protocols);
  };
}
