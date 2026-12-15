import { describe, expect, it } from "vitest";

import { createWebSocketFactory, type WebSocketCtorLike } from "./websocket";

/*
 * T-MC-09's transport half (android app design §3.3, §6.2). The relay client only
 * assigns handlers and sends frames, so what must hold is: assignment reaches the
 * platform socket, inbound frames are normalised to `string | Uint8Array`, a
 * `Uint8Array` is sent as a standalone copy, and the platform's reserved close
 * codes are not forwarded.
 */

type RawHandler = ((event: unknown) => void) | null;

class FakeSocket {
  binaryType: string | undefined;
  readonly sent: (string | ArrayBuffer)[] = [];
  closed: { code: number | undefined; reason: string | undefined } | null = null;
  onopen: RawHandler = null;
  onmessage: RawHandler = null;
  onerror: RawHandler = null;
  onclose: RawHandler = null;

  constructor(
    readonly url: string,
    readonly protocols: readonly string[] | undefined,
  ) {}

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
}

type RawSocket = {
  opened(...args: unknown[]): void;
  messaged(data: unknown): void;
  closedWith(event: unknown): void;
  errored(event: unknown): void;
  readonly sent: (string | ArrayBuffer)[];
  readonly closeCall: { code: number | undefined; reason: string | undefined } | null;
};

const LINK_URL = "wss://relay.example.com/v1/link";
const LINK_PROTOCOL = "pi-relay-link";

/*
 * A factory plus the platform socket it created, exposed through helpers that
 * fire the platform's own handlers the way React Native would.
 */
function port(): (url?: string) => {
  link: {
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    onopen: ((event: never) => void) | null;
    onmessage: ((event: never) => void) | null;
    onerror: ((event: never) => void) | null;
    onclose: ((event: never) => void) | null;
  };
  raw: RawSocket;
} {
  const created: FakeSocket[] = [];
  class Ctor extends FakeSocket {
    constructor(url: string, protocols?: readonly string[]) {
      super(url, protocols);
      created.push(this);
    }
  }
  const factory = createWebSocketFactory(Ctor as unknown as WebSocketCtorLike);

  return (url = LINK_URL) => {
    const link = factory(url, [LINK_PROTOCOL]);
    const raw = created[created.length - 1];
    if (raw === undefined) throw new Error("the factory did not construct a socket");
    return {
      link,
      raw: {
        opened: (...args) => raw.onopen?.(args[0]),
        messaged: (data) => raw.onmessage?.({ data }),
        closedWith: (event) => raw.onclose?.(event),
        errored: (event) => raw.onerror?.(event),
        get sent() {
          return raw.sent;
        },
        get closeCall() {
          return raw.closed;
        },
      },
    };
  };
}

describe("the Hermes WebSocket port", () => {
  it("opens the platform socket with the URL and subprotocol, and asks for ArrayBuffer frames", () => {
    const created: FakeSocket[] = [];
    class Ctor extends FakeSocket {
      constructor(url: string, protocols?: readonly string[]) {
        super(url, protocols);
        created.push(this);
      }
    }
    createWebSocketFactory(Ctor as unknown as WebSocketCtorLike)(LINK_URL, [LINK_PROTOCOL]);
    const socket = created[0];
    expect(socket?.url).toBe(LINK_URL);
    expect(socket?.protocols).toEqual([LINK_PROTOCOL]);
    // Set before any handler is attached, so a first binary frame is already an
    // ArrayBuffer when the client reads it.
    expect(socket?.binaryType).toBe("arraybuffer");
  });

  it("forwards an assigned handler to the platform socket, which is how the link ever opens", () => {
    const create = port();
    const { link, raw } = create();
    const seen: string[] = [];

    link.onopen = () => seen.push("open");
    link.onclose = (event: { code: number }) => seen.push(`close:${event.code}`);
    link.onerror = () => seen.push("error");

    raw.opened();
    raw.errored({ message: "boom" });
    raw.closedWith({ code: 1000, reason: "bye" });

    expect(seen).toEqual(["open", "error", "close:1000"]);
  });

  it("reports a close the platform left without a code as 1006", () => {
    const { link, raw } = port()();
    const codes: number[] = [];
    link.onclose = (event: { code: number; reason: string }) => codes.push(event.code);
    raw.closedWith({});
    expect(codes).toEqual([1006]);
  });

  it("normalises a text frame to a string and a binary frame to a Uint8Array", () => {
    const { link, raw } = port()();
    const frames: (string | Uint8Array)[] = [];
    link.onmessage = (event: { data: string | Uint8Array }) => frames.push(event.data);

    raw.messaged('{"t":"link.pong"}');
    raw.messaged(new Uint8Array([1, 2, 3]).buffer);
    const view = new Uint8Array([4, 5]);
    raw.messaged(view);

    expect(frames).toEqual(['{"t":"link.pong"}', new Uint8Array([1, 2, 3]), view]);
    // A Uint8Array frame is passed through as the same object, not copied.
    expect(frames[2]).toBe(view);
  });

  it("drops a frame it cannot parse instead of handing the client an unknown shape", () => {
    const { link, raw } = port()();
    const frames: unknown[] = [];
    link.onmessage = (event: { data: string | Uint8Array }) => frames.push(event.data);

    raw.messaged(null);
    raw.messaged({ kind: "blob" });
    raw.messaged(undefined);

    expect(frames).toEqual([]);
  });

  it("sends a standalone copy of a Uint8Array view", () => {
    const { link, raw } = port()();
    const backing = new Uint8Array([9, 1, 2, 3, 9]);

    link.send("opaque");
    link.send(backing.subarray(1, 4));

    expect(raw.sent[0]).toBe("opaque");
    const binary = raw.sent[1];
    expect(binary).toBeInstanceOf(ArrayBuffer);
    // The whole 5-byte backing store must not travel: only the slice.
    expect(new Uint8Array(binary as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("does not forward a close code the platform reserves for itself", () => {
    const reserved = port()();
    reserved.link.close(1006, "gone");
    expect(reserved.raw.closeCall).toEqual({ code: undefined, reason: "gone" });

    const ordinary = port()();
    ordinary.link.close(1000, "bye");
    expect(ordinary.raw.closeCall).toEqual({ code: 1000, reason: "bye" });
  });
});
