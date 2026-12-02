import WebSocket from "ws";
import { LINK_SUBPROTOCOL, type LinkFrame, type TokenResponse } from "@pi-harbor/shared/relay";
import { type TestDevice, type TestRelay, linkAuth } from "../http/test-harness.js";

/*
 * A device long connection for the tests (detailed design §2.8): the handshake a
 * client performs, the frames it queues, and the close it sees. It is a test
 * helper — no production module imports it — and the admin tests use it to watch
 * a command close a live connection.
 */

/** Long enough for a deterministic local round trip, short enough to fail fast. */
export const LINK_EVENT_TIMEOUT_MS = 4000;

export interface Event {
  readonly binary: boolean;
  readonly text: string;
  readonly bytes: Buffer;
}

export class TestLink {
  private readonly queue: Event[] = [];
  private readonly waiters: { match: (event: Event) => boolean; resolve: (event: Event) => void }[] = [];
  closed: { code: number; reason: string } | null = null;
  private readonly closedWaiters: ((value: { code: number; reason: string }) => void)[] = [];

  constructor(
    readonly socket: WebSocket,
    private readonly device: TestDevice,
    private readonly origin: string,
  ) {
    socket.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.push({ binary: isBinary, bytes, text: isBinary ? "" : bytes.toString("utf8") });
    });
    socket.on("close", (code: number, reason: Buffer) => {
      this.closed = { code, reason: reason.toString("utf8") };
      for (const waiter of this.closedWaiters) waiter(this.closed);
      this.closedWaiters.length = 0;
    });
  }

  private push(event: Event): void {
    const index = this.waiters.findIndex((waiter) => waiter.match(event));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      waiter?.resolve(event);
      return;
    }
    this.queue.push(event);
  }

  next(match: (event: Event) => boolean = () => true): Promise<Event> {
    const index = this.queue.findIndex(match);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0] as Event);
    return withTimeout(
      new Promise<Event>((resolve) => {
        this.waiters.push({ match, resolve });
      }),
      "a link frame",
    );
  }

  async nextFrame(type: LinkFrame["type"]): Promise<LinkFrame> {
    const event = await this.next((candidate) => !candidate.binary && JSON.parse(candidate.text).type === type);
    return JSON.parse(event.text) as LinkFrame;
  }

  send(frame: LinkFrame): void {
    // A connection that the relay already closed must not throw in a teardown.
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }

  sendData(routeId: string, noise: Buffer): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    const header = Buffer.alloc(18);
    header[0] = 1;
    header[1] = 1;
    Buffer.from(routeId, "base64url").copy(header, 2, 0, 16);
    this.socket.send(Buffer.concat([header, noise]));
  }

  waitClosed(): Promise<{ code: number; reason: string }> {
    if (this.closed !== null) return Promise.resolve(this.closed);
    return withTimeout(
      new Promise<{ code: number; reason: string }>((resolve) => this.closedWaiters.push(resolve)),
      "the link to close",
    );
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close();
    }
  }
}

export function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), LINK_EVENT_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function linkUrl(relay: TestRelay): string {
  return `${relay.url.replace(/^http/, "ws")}/v1/link`;
}

export function socketFor(relay: TestRelay): Promise<WebSocket> {
  const socket = new WebSocket(linkUrl(relay), [LINK_SUBPROTOCOL]);
  return withTimeout(
    new Promise<WebSocket>((resolve, reject) => {
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) => {
        reject(new Error(`the upgrade was refused with ${response.statusCode}`));
      });
    }),
    "the websocket to open",
  );
}

/** A fully authenticated link, the way the client builds one. */
export async function connect(relay: TestRelay, device: TestDevice, tokens: TokenResponse): Promise<TestLink> {
  const socket = await socketFor(relay);
  const link = new TestLink(socket, device, relay.origin);
  link.send({ type: "link.hello", accessToken: tokens.accessToken, deviceId: device.deviceId });
  const challenge = await link.nextFrame("link.challenge");
  if (challenge.type !== "link.challenge") throw new Error("no challenge");
  link.send({ type: "link.auth", ...linkAuth(device, relay.origin, challenge.nonce) });
  await link.nextFrame("link.ready");
  return link;
}
