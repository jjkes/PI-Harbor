import {
  LINK_DATA_HEADER_BYTES,
  LINK_DATA_KIND,
  LINK_FRAME_VERSION,
  LINK_NOISE_MAX_BYTES,
  type LinkAuthContent,
  type LinkFrame,
  LinkFrameSchema,
  LINK_SUBPROTOCOL,
  SIGNING_CONTEXTS,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import type { WebSocketFactory, WebSocketLike } from "../protocol/crypto.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import type { SigningPort } from "./ports.js";

/** The subprotocol this link speaks, re-exported so callers need one import. */
export { LINK_SUBPROTOCOL };
/*
 * The device long connection `pi-relay.link.v1` (detailed design §3.10).
 *
 * One socket per device, authenticated with an appendix D signature over the
 * relay's nonce, kept alive by an application-level heartbeat, and reconnected
 * with jittered exponential backoff. Every timer and every socket goes through
 * an injected port, so the state machine is driven deterministically by tests
 * and runs unchanged on Node and on the React Native client.
 *
 * What this module deliberately does not do: the record layer, the route
 * handshake payloads, connectors and withdrawals. It tracks routes and hands
 * control frames and sealed data to the end-to-end channel.
 */

/** The relay's upgrade endpoint (detailed design §2.8). */
export const LINK_PATH = "/v1/link";
/** Application-level heartbeat period. */
export const LINK_PING_INTERVAL_MS = 30_000;
/** Silence after which the connection is considered dead, heartbeat included. */
export const LINK_SILENCE_LIMIT_MS = 90_000;
/**
 * How long the relay has to finish the handshake (it applies the same 10 s
 * rule to each step, detailed design §2.8). Without this the link would sit in
 * `authenticating` forever on a relay that accepts the upgrade and says nothing.
 */
export const LINK_HANDSHAKE_TIMEOUT_MS = 10_000;
export const LINK_BACKOFF_INITIAL_MS = 1_000;
export const LINK_BACKOFF_MAX_MS = 60_000;
/** ±20 % jitter around the doubling delay. */
export const LINK_BACKOFF_JITTER = 0.2;
/** A connection that stayed ready this long resets the backoff progression. */
export const LINK_BACKOFF_RESET_AFTER_MS = 60_000;
const MAX_ROUTES = 32;
const MAX_OPENS_PER_MINUTE = 30;
const ROUTE_ID_BYTES = LINK_DATA_HEADER_BYTES - 2;

/** `null` when no timer is scheduled. Opaque: only the port interprets it. */
export type TimerHandle = unknown;

/**
 * The link's clock and timers. Tests implement this over a virtual clock so a
 * handshake, a 30 s heartbeat and a 90 s silence all run without sleeping.
 */
export interface LinkTimerPort {
  now(): number;
  setTimeout(callback: () => void, milliseconds: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** The platform timers. No `node:*` import: the same code serves Hermes. */
export function systemTimers(): LinkTimerPort {
  return {
    now: () => Date.now(),
    setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
    clearTimeout: (handle) => {
      if (handle === null || handle === undefined) return;
      // `TimerHandle` is opaque on purpose. On every supported runtime it is
      // exactly the value the platform's own `setTimeout` returned, so passing
      // it back through the matching `clearTimeout` is the intended use.
      globalThis.clearTimeout(handle as number);
    },
  };
}

/** The five states of §3.10 plus the terminal `blocked`. */
export const DEVICE_LINK_STATES = ["idle", "connecting", "authenticating", "ready", "backoff", "blocked"] as const;
export type DeviceLinkState = (typeof DEVICE_LINK_STATES)[number];

/** What the relay last told other devices about one of them. Advisory only. */
export interface DevicePresence {
  readonly online: boolean;
  readonly sharing: boolean;
  readonly signedOut: boolean;
}

/** Which end of a route this device is. */
export type LinkRouteDirection = "outbound" | "inbound";
export type LinkRouteState = "opening" | "open";
export type LinkRoutePurpose = "racp" | "withdrawal";

/** A route the relay accepted, as far as this end knows it. */
export interface LinkRoute {
  readonly routeId: string;
  /** The other device, from `route.open.to` or `route.incoming.from`. */
  readonly peerDeviceId: string;
  readonly direction: LinkRouteDirection;
  readonly purpose: LinkRoutePurpose;
  readonly state: LinkRouteState;
}

/**
 * Route lifecycle. The relayed route exists before any direct path does, so
 * `opened` is what makes a device reachable, and `closed` is what makes it
 * unreachable again.
 */
export type LinkRouteEvent =
  | { readonly type: "opened"; readonly route: LinkRoute }
  | { readonly type: "closed"; readonly route: LinkRoute; readonly code: string };

/** The `route.*` frames, handed to the end-to-end channel (detailed design §3.11). */
export type LinkRouteFrame = Extract<
  LinkFrame,
  {
    type:
      | "route.open"
      | "route.incoming"
      | "route.accept"
      | "route.reject"
      | "route.credit"
      | "route.close";
  }
>;

/** The assisted-connection frames, handed to the connection-path selector. */
export type LinkP2pFrame = Extract<
  LinkFrame,
  { type: "p2p.offer" | "p2p.answer" | "p2p.connected" | "p2p.failed" }
>;

/**
 * What the link asks of the connection-path selector: the route is usable, so
 * a direct path may be attempted; the route is gone, so nothing may claim one;
 * a peer's `p2p.*` frame arrived. `path.ts` implements this.
 */
export interface P2pAssistPort {
  routeOpened(route: LinkRoute): void;
  routeClosed(route: LinkRoute): void;
  frame(frame: LinkP2pFrame): void;
}

export interface DeviceLinkOptions {
  /** Relay origin from build configuration; the signature binds it. */
  relayOrigin: string;
  /** This device's id; the signature binds it. */
  deviceId: string;
  /** This device's Ed25519 seed, used for `link.auth` only. */
  signSeed: Uint8Array;
  signing: SigningPort;
  /**
   * The access token to present in `link.hello`. Read at every connect attempt,
   * so a rotated token is picked up by the next reconnect.
   */
  accessToken: () => string | null;
  sockets: WebSocketFactory;
  timers: LinkTimerPort;
  /** Pull whatever the ledger missed (`ledger.updated` and the first `ready`). */
  pullLedger: () => Promise<void>;
  /** What this device reports through `presence.set`. */
  presence?: () => { sharing: boolean; signedOut?: boolean };
  /** The assisted-connection frames; absent means no direct path is attempted. */
  assist?: P2pAssistPort;
  onPresenceChanged?: (presence: ReadonlyMap<string, DevicePresence>) => void;
  onLedgerAcked?: (ack: { deviceId: string; seq: number }) => void;
  onPairingEvent?: (event: { pairingId: string; event: "joined" | "accepted" | "closed" }) => void;
  /** Host admission only. A null result still requires the end-to-end handshake. */
  inboundControlRefusal?: (deviceId: string) => "PEER_UNTRUSTED" | "PEER_NOT_SHARING" | null;
  /** The end-to-end channel consumes route frames here. */
  onRouteFrame?: (frame: LinkRouteFrame) => void;
  /** One sealed Noise message, excluding the relay header. */
  onData?: (routeId: string, sealed: Uint8Array) => void;
  onRoute?: (event: LinkRouteEvent) => void;
  /** `DEVICE_BLOCKED`: terminal, stop reconnecting, the account is `removed`. */
  onBlocked?: () => void;
  onStateChange?: (state: DeviceLinkState) => void;
  /** Diagnostics: socket errors, malformed frames, failed pulls. Never secrets. */
  log?: (message: string) => void;
  /** Jitter source, 0..1. Injected so backoff delays are reproducible. */
  random?: () => number;
}

const HANDSHAKE_FRAMES: ReadonlySet<string> = new Set(["link.hello", "link.challenge", "link.auth", "link.ready"]);
/** Frames a relay may send; anything else from the relay is a protocol error. */
const INBOUND_FRAMES: ReadonlySet<string> = new Set([
  "link.challenge",
  "link.ping",
  "link.pong",
  "link.ready",
  "presence.changed",
  "ledger.updated",
  "ledger.acked",
  "pairing.event",
  "route.incoming",
  "route.accept",
  "route.reject",
  "route.credit",
  "route.close",
  "p2p.offer",
  "p2p.answer",
  "p2p.connected",
  "p2p.failed",
  "error",
]);
/** Frames that only make sense once the link is ready. */
const READY_FRAMES: ReadonlySet<string> = new Set([
  "presence.changed",
  "ledger.updated",
  "ledger.acked",
  "pairing.event",
  "route.incoming",
  "route.accept",
  "route.reject",
  "route.credit",
  "route.close",
  "p2p.offer",
  "p2p.answer",
  "p2p.connected",
  "p2p.failed",
]);

const NOT_A_LINK_FRAME = "a frame is not pi-relay.link.v1";
const NOT_JSON = "a frame is not JSON";

/**
 * The device link state machine (detailed design §3.10).
 *
 * `start` connects, `stop` disconnects; reconnection is this object's own
 * business. `send` writes a frame when a socket exists, so the channel and the
 * path selector never touch the socket themselves.
 */
export class DeviceLink {
  private readonly options: DeviceLinkOptions;
  private readonly timers: LinkTimerPort;
  private readonly random: () => number;
  private stateValue: DeviceLinkState = "idle";
  private socket: WebSocketLike | null = null;
  private attempt = 0;
  private backoffTimer: TimerHandle | null = null;
  private pingTimer: TimerHandle | null = null;
  private handshakeTimer: TimerHandle | null = null;
  private readySince: number | null = null;
  private lastTraffic = 0;
  /** `link.auth` really left this socket; `link.ready` before it is a lie. */
  private sentAuth = false;
  private blocked = false;
  private readonly presenceTable = new Map<string, DevicePresence>();
  private readonly routeTable = new Map<string, LinkRoute>();
  /** The relay limits opens per device, not per socket. */
  private recentOpens: number[] = [];

  constructor(options: DeviceLinkOptions) {
    this.options = options;
    this.timers = options.timers;
    this.random = options.random ?? (() => Math.random());
  }

  state(): DeviceLinkState {
    return this.stateValue;
  }

  /** What the relay reported about the other devices; empty while offline. */
  presence(): ReadonlyMap<string, DevicePresence> {
    return this.presenceTable;
  }

  /** The routes the relay accepted, in the order they opened. */
  routes(): readonly LinkRoute[] {
    return [...this.routeTable.values()];
  }

  /** Connect. Safe to call twice; does nothing unless `idle`. */
  start(): void {
    if (this.blocked || this.stateValue !== "idle") return;
    this.connect();
  }

  /** Disconnect and forget the routes and presence. The terminal state sticks. */
  stop(): void {
    this.clearTimers();
    this.closeSocket(1000, "stopped");
    this.resetRoutes("stopped");
    this.clearPresence();
    // A stopped link is a fresh start: no stale readiness and no old backoff.
    this.readySince = null;
    this.attempt = 0;
    this.sentAuth = false;
    if (this.blocked) return;
    this.setState("idle");
  }

  /**
   * Write one frame. False when there is no socket or the frame is not a
   * `pi-relay.link.v1` frame; the caller then knows the message did not leave.
   */
  send(frame: LinkFrame): boolean {
    const socket = this.socket;
    if (socket === null) return false;
    if (!Value.Check(LinkFrameSchema, frame)) {
      this.log("refusing to send a frame that is not pi-relay.link.v1");
      return false;
    }
    if (frame.type === "route.open") return this.openRoute(frame);
    return this.sendJson(socket, frame);
  }

  private sendJson(socket: WebSocketLike, frame: LinkFrame): boolean {
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.log(`sending a ${frame.type} frame failed: ${messageOf(error)}`);
      return false;
    }
  }

  /** Send one sealed message; the record layer owns encryption and credit. */
  sendData(routeId: string, sealed: Uint8Array): boolean {
    const socket = this.socket;
    if (socket === null || this.stateValue !== "ready" || this.routeTable.get(routeId)?.state !== "open") return false;
    if (!(sealed instanceof Uint8Array) || sealed.byteLength === 0 || sealed.byteLength > LINK_NOISE_MAX_BYTES) return false;
    const id = decodeBase64Url(routeId, ROUTE_ID_BYTES);
    if (id === null) return false;
    const frame = new Uint8Array(LINK_DATA_HEADER_BYTES + sealed.byteLength);
    frame[0] = LINK_FRAME_VERSION;
    frame[1] = LINK_DATA_KIND;
    frame.set(id, 2);
    frame.set(sealed, LINK_DATA_HEADER_BYTES);
    try {
      socket.send(frame);
      return true;
    } catch {
      this.log("sending a relay data frame failed");
      return false;
    }
  }

  /**
   * Open a route to `to`. The caller supplies `routeId` and `hs1`, because the
   * handshake belongs to the end-to-end channel (§3.11).
   */
  openRoute(input: {
    routeId: string;
    to: string;
    hs1: string;
    purpose?: LinkRoutePurpose;
  }): boolean {
    const socket = this.socket;
    if (socket === null || this.stateValue !== "ready" || this.routeTable.size >= MAX_ROUTES) return false;
    if (this.routeTable.has(input.routeId)) return false;
    const purpose = input.purpose ?? "racp";
    const frame = { type: "route.open", routeId: input.routeId, to: input.to, hs1: input.hs1, purpose } as const;
    if (!Value.Check(LinkFrameSchema, frame) || decodeBase64Url(input.routeId, ROUTE_ID_BYTES) === null) return false;
    const now = this.timers.now();
    this.recentOpens = this.recentOpens.filter((at) => now - at < 60_000);
    if (this.recentOpens.length >= MAX_OPENS_PER_MINUTE || !this.sendJson(socket, frame)) return false;
    this.recentOpens.push(now);
    if (this.socket !== socket) return false;
    this.routeTable.set(input.routeId, {
      routeId: input.routeId,
      peerDeviceId: input.to,
      direction: "outbound",
      purpose,
      state: "opening",
    });
    return true;
  }

  /** Recheck pending and established control routes after account or ledger changes. */
  revalidateInboundControl(): void {
    for (const route of this.routeTable.values()) {
      const code = this.controlRefusal(route);
      if (code === null) continue;
      if (route.state === "opening") this.rejectRoute(route.routeId, code);
      else this.closeRoute(route.routeId, code);
    }
  }

  private controlRefusal(route: LinkRoute): string | null {
    if (route.direction !== "inbound" || route.purpose !== "racp") return null;
    return this.options.inboundControlRefusal?.(route.peerDeviceId) ?? null;
  }

  /** Answer a `route.incoming` once the handshake payload is ready. */
  acceptRoute(routeId: string, hs2: string): boolean {
    const route = this.routeTable.get(routeId);
    if (route?.direction !== "inbound" || route.state !== "opening") return false;
    const code = this.controlRefusal(route);
    if (code !== null) {
      this.rejectRoute(routeId, code);
      return false;
    }
    if (!this.send({ type: "route.accept", routeId, hs2 })) return false;
    this.openRouteLocally(route);
    return true;
  }

  rejectRoute(routeId: string, code: string): boolean {
    const route = this.routeTable.get(routeId);
    if (route === undefined) return false;
    const sent = this.send({ type: "route.reject", routeId, code });
    this.closeRouteLocally(route, code);
    return sent;
  }

  closeRoute(routeId: string, code: string): boolean {
    const route = this.routeTable.get(routeId);
    if (route === undefined) return false;
    const sent = this.send({ type: "route.close", routeId, code });
    this.closeRouteLocally(route, code);
    return sent;
  }

  /** Give the peer more relay credit; only meaningful on an open route. */
  sendCredit(routeId: string, bytes: number): boolean {
    if (!this.routeTable.has(routeId)) return false;
    return this.send({ type: "route.credit", routeId, bytes });
  }

  private connect(): void {
    if (this.blocked || this.socket !== null) return;
    const accessToken = this.options.accessToken();
    if (accessToken === null) {
      // Signed out between two attempts: keep the progression, retry when a
      // token exists again (the service stops the link on sign-out).
      this.scheduleReconnect();
      return;
    }
    this.setState("connecting");
    let socket: WebSocketLike;
    try {
      socket = this.options.sockets(linkUrl(this.options.relayOrigin), [LINK_SUBPROTOCOL]);
    } catch (error) {
      this.log(`cannot open the relay link: ${messageOf(error)}`);
      this.onDisconnected();
      return;
    }
    this.socket = socket;
    // Every handler re-checks `socket === this.socket`: events from a replaced
    // socket must never move the state machine.
    socket.onopen = () => {
      if (socket !== this.socket) return;
      this.onOpen();
    };
    socket.onmessage = (event: { data: string | Uint8Array | ArrayBuffer }) => {
      if (socket !== this.socket) return;
      this.onMessage(event.data);
    };
    socket.onerror = (event: unknown) => {
      if (socket !== this.socket) return;
      this.log(`the relay link reported an error: ${messageOf(event)}`);
    };
    socket.onclose = (event: { code: number; reason: string }) => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.clearTimers();
      this.log(`the relay link closed: ${event.code} ${event.reason}`.trim());
      this.onDisconnected();
    };
  }

  private onOpen(): void {
    this.setState("authenticating");
    this.lastTraffic = this.timers.now();
    this.sentAuth = false;
    this.armHandshakeTimeout();
    const accessToken = this.options.accessToken();
    if (accessToken === null) {
      this.dropConnection(1000, "signed out");
      return;
    }
    if (!this.send({ type: "link.hello", accessToken, deviceId: this.options.deviceId })) {
      // A hello that never left would wait for a challenge that cannot come.
      this.dropConnection(1008, "cannot send link.hello");
    }
  }

  private onMessage(data: string | Uint8Array | ArrayBuffer): void {
    this.lastTraffic = this.timers.now();
    if (typeof data !== "string") {
      this.onDataFrame(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.dropConnection(1002, NOT_JSON);
      return;
    }
    if (!Value.Check(LinkFrameSchema, parsed)) {
      this.dropConnection(1002, NOT_A_LINK_FRAME);
      return;
    }
    this.dispatch(parsed);
  }

  private onDataFrame(frame: Uint8Array): void {
    if (
      this.stateValue !== "ready" || !(frame instanceof Uint8Array) ||
      frame.byteLength <= LINK_DATA_HEADER_BYTES || frame.byteLength > LINK_DATA_HEADER_BYTES + LINK_NOISE_MAX_BYTES ||
      frame[0] !== LINK_FRAME_VERSION || frame[1] !== LINK_DATA_KIND
    ) {
      this.dropConnection(1002, "invalid relay data frame");
      return;
    }
    const routeId = encodeBase64Url(frame.subarray(2, LINK_DATA_HEADER_BYTES));
    const route = this.routeTable.get(routeId);
    if (route?.state !== "open") return;
    try {
      // A ws Buffer may share its backing store with unrelated messages.
      this.options.onData?.(routeId, new Uint8Array(frame.subarray(LINK_DATA_HEADER_BYTES)));
    } catch {
      this.log("the relay data consumer failed");
      if (this.routeTable.get(routeId) === route) this.closeRoute(routeId, "RELAY_BAD_REQUEST");
    }
  }

  private dispatch(frame: LinkFrame): void {
    if (HANDSHAKE_FRAMES.has(frame.type) && frame.type !== "link.challenge" && frame.type !== "link.ready") {
      // link.hello and link.auth are ours to send, never the relay's.
      this.dropConnection(1002, `${frame.type} is not an inbound frame`);
      return;
    }
    if (!INBOUND_FRAMES.has(frame.type)) {
      this.dropConnection(1002, `${frame.type} is not an inbound frame`);
      return;
    }
    if (READY_FRAMES.has(frame.type) && this.stateValue !== "ready") {
      this.dropConnection(1002, `${frame.type} before link.ready`);
      return;
    }
    switch (frame.type) {
      case "link.challenge":
        this.onChallenge(frame.nonce);
        return;
      case "link.ready":
        this.onReady();
        return;
      case "link.ping":
      case "link.pong":
        // Traffic only; nothing to answer. `link.ping` is the relay's own clock
        // check and needs no reply from us.
        return;
      case "presence.changed":
        this.onPresenceChanged(frame);
        return;
      case "ledger.updated":
        void this.pull();
        return;
      case "ledger.acked":
        this.options.onLedgerAcked?.({ deviceId: frame.deviceId, seq: frame.seq });
        return;
      case "pairing.event":
        this.options.onPairingEvent?.({ pairingId: frame.pairingId, event: frame.event });
        return;
      case "route.incoming":
        this.onRouteIncoming(frame);
        return;
      case "route.accept":
        this.onRouteAccepted(frame.routeId, frame.hs2, frame);
        return;
      case "route.reject":
        this.onRouteEnded(frame.routeId, frame.code, frame);
        return;
      case "route.close":
        this.onRouteEnded(frame.routeId, frame.code, frame);
        return;
      case "route.credit":
        this.forwardRouteFrame(frame);
        return;
      case "p2p.offer":
      case "p2p.answer":
      case "p2p.connected":
      case "p2p.failed":
        this.options.assist?.frame(frame);
        return;
      case "error":
        this.log(`the relay rejected the link: ${frame.code} ${frame.message}`);
        if (frame.code === "DEVICE_BLOCKED") {
          this.block();
          return;
        }
        this.dropConnection(1008, "relay error");
        return;
      default:
        return;
    }
  }

  private onChallenge(nonce: string): void {
    if (this.stateValue !== "authenticating") {
      this.dropConnection(1002, "link.challenge outside the handshake");
      return;
    }
    // The shared schema already pins the canonical 32-byte spelling; the check
    // stays because signing a nonce of another length must be impossible even
    // if the schema is ever loosened.
    if (decodeBase64Url(nonce, 32) === null) {
      this.dropConnection(1002, "the relay's link nonce is not 32 bytes");
      return;
    }
    const content: LinkAuthContent = {
      relayOrigin: this.options.relayOrigin,
      deviceId: this.options.deviceId,
      nonce,
    };
    let sig: string;
    try {
      sig = this.options.signing.sign(this.options.signSeed, SIGNING_CONTEXTS.link, content);
    } catch (error) {
      this.log(`cannot sign the link challenge: ${messageOf(error)}`);
      this.dropConnection(1008, "cannot sign the challenge");
      return;
    }
    if (!this.send({ type: "link.auth", sig })) {
      this.dropConnection(1008, "cannot send link.auth");
      return;
    }
    this.sentAuth = true;
  }

  private onReady(): void {
    if (this.stateValue !== "authenticating") {
      this.dropConnection(1002, "link.ready outside the handshake");
      return;
    }
    if (!this.sentAuth) {
      // No signature went out, so the relay cannot have verified this device.
      this.dropConnection(1002, "link.ready before link.auth");
      return;
    }
    this.clearHandshakeTimer();
    this.readySince = this.timers.now();
    this.lastTraffic = this.readySince;
    this.setState("ready");
    this.schedulePing();
    const presence = this.options.presence?.() ?? { sharing: false };
    const signedOut = presence.signedOut ?? false;
    // Presence first, then the ledger (§3.10): the relay fans presence out to
    // the other devices, and our own view of the chain catches up behind it.
    // The flag is always stated: the relay keeps the last reported value when
    // a frame omits it, so a fresh sign-in must clear a previous sign-out or
    // the relay keeps treating this device as signed out.
    this.send({
      type: "presence.set",
      sharing: presence.sharing,
      signedOut,
    });
    void this.pull();
  }

  private onPresenceChanged(frame: Extract<LinkFrame, { type: "presence.changed" }>): void {
    this.presenceTable.set(frame.deviceId, {
      online: frame.online,
      sharing: frame.sharing,
      signedOut: frame.signedOut ?? false,
    });
    this.options.onPresenceChanged?.(this.presenceTable);
  }

  private onRouteIncoming(frame: Extract<LinkFrame, { type: "route.incoming" }>): void {
    if (decodeBase64Url(frame.routeId, ROUTE_ID_BYTES) === null) {
      this.dropConnection(1002, "invalid incoming routeId");
      return;
    }
    if (this.routeTable.has(frame.routeId)) {
      // Same routeId twice is a replay (§3.11 step 1).
      this.dropConnection(1002, "route.incoming repeated a routeId");
      return;
    }
    if (this.routeTable.size >= MAX_ROUTES) {
      this.send({ type: "route.reject", routeId: frame.routeId, code: "ROUTE_LIMIT" });
      return;
    }
    const route: LinkRoute = {
      routeId: frame.routeId,
      peerDeviceId: frame.from,
      direction: "inbound",
      purpose: frame.purpose ?? "racp",
      state: "opening",
    };
    const code = this.controlRefusal(route);
    if (code !== null) {
      this.send({ type: "route.reject", routeId: route.routeId, code });
      return;
    }
    this.routeTable.set(frame.routeId, route);
    this.forwardRouteFrame(frame);
  }

  private onRouteAccepted(
    routeId: string,
    _hs2: string,
    frame: Extract<LinkFrame, { type: "route.accept" }>,
  ): void {
    const route = this.routeTable.get(routeId);
    // Only the local handshake responder can accept an inbound route.
    if (route?.direction === "inbound") return;
    // The channel sees the frame even when the link already dropped the route:
    // a close it never saw would leave its transcript half-open.
    this.forwardRouteFrame(frame);
    if (route === undefined) return;
    if (route.state === "open") return;
    this.openRouteLocally(route);
  }

  private onRouteEnded(
    routeId: string,
    code: string,
    frame: Extract<LinkFrame, { type: "route.reject" | "route.close" }>,
  ): void {
    const route = this.routeTable.get(routeId);
    this.forwardRouteFrame(frame);
    if (route === undefined) return;
    this.closeRouteLocally(route, code);
    if (code === "DEVICE_BLOCKED") {
      // The relay closed the route because this device is no longer trusted;
      // treating it as a route-local failure would keep retrying forever.
      this.block();
    }
  }

  private openRouteLocally(route: LinkRoute): void {
    // A synchronous handshake callback may already have closed or replaced it.
    if (this.routeTable.get(route.routeId) !== route) return;
    const opened: LinkRoute = { ...route, state: "open" };
    this.routeTable.set(opened.routeId, opened);
    this.options.onRoute?.({ type: "opened", route: opened });
    if (opened.purpose === "racp" && this.routeTable.get(opened.routeId) === opened) {
      this.options.assist?.routeOpened(opened);
    }
  }

  private closeRouteLocally(route: LinkRoute, code: string): void {
    if (this.routeTable.get(route.routeId) !== route) return;
    this.routeTable.delete(route.routeId);
    this.options.onRoute?.({ type: "closed", route, code });
    if (route.purpose === "racp") this.options.assist?.routeClosed(route);
  }

  private forwardRouteFrame(frame: LinkRouteFrame): void {
    this.options.onRouteFrame?.(frame);
  }

  private schedulePing(): void {
    this.clearPingTimer();
    this.pingTimer = this.timers.setTimeout(() => {
      this.pingTimer = null;
      this.onPing();
    }, LINK_PING_INTERVAL_MS);
  }

  /**
   * The heartbeat tick. A connection that has heard nothing for 90 s is dead:
   * React Native's WebSocket hides protocol-level pings, so silence is judged
   * on the application frames only.
   */
  private onPing(): void {
    if (this.stateValue !== "ready") return;
    if (this.timers.now() - this.lastTraffic >= LINK_SILENCE_LIMIT_MS) {
      this.log("the relay link has been silent for 90 s; reconnecting");
      this.dropConnection(1001, "silence");
      return;
    }
    this.send({ type: "link.ping" });
    this.schedulePing();
  }

  /**
   * The socket died. The routes it carried died with it, so nothing may keep
   * claiming a path, and the next attempt waits for the backoff delay.
   */
  private onDisconnected(): void {
    this.resetRoutes("PEER_OFFLINE");
    this.clearPresence();
    this.sentAuth = false;
    if (this.blocked) return;
    const readySince = this.readySince;
    this.readySince = null;
    if (readySince !== null && this.timers.now() - readySince >= LINK_BACKOFF_RESET_AFTER_MS) {
      this.attempt = 0;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.blocked) return;
    if (this.backoffTimer !== null) this.timers.clearTimeout(this.backoffTimer);
    const delay = this.nextBackoffDelay();
    this.attempt += 1;
    this.setState("backoff");
    this.backoffTimer = this.timers.setTimeout(() => {
      this.backoffTimer = null;
      this.connect();
    }, delay);
  }

  /** 1 s doubling to 60 s, ±20 % jitter (detailed design §3.10). */
  nextBackoffDelay(attempt = this.attempt): number {
    const exponential = Math.min(LINK_BACKOFF_INITIAL_MS * 2 ** attempt, LINK_BACKOFF_MAX_MS);
    const jitter = 1 + (this.random() * 2 - 1) * LINK_BACKOFF_JITTER;
    return Math.max(0, Math.round(exponential * jitter));
  }

  /** The device was removed or blocked: no reconnect, ever (terminal). */
  private block(): void {
    if (this.blocked) return;
    this.blocked = true;
    this.clearTimers();
    this.closeSocket(1000, "device blocked");
    this.resetRoutes("DEVICE_BLOCKED");
    this.clearPresence();
    this.setState("blocked");
    this.options.onBlocked?.();
  }

  private dropConnection(code: number, reason: string): void {
    this.log(`dropping the relay link: ${reason}`);
    const socket = this.socket;
    this.socket = null;
    this.clearTimers();
    if (socket !== null) {
      try {
        socket.close(code, reason);
      } catch (error) {
        this.log(`closing the relay link failed: ${messageOf(error)}`);
      }
    }
    this.onDisconnected();
  }

  private closeSocket(code: number, reason: string): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    try {
      socket.close(code, reason);
    } catch (error) {
      this.log(`closing the relay link failed: ${messageOf(error)}`);
    }
  }

  private async pull(): Promise<void> {
    try {
      await this.options.pullLedger();
    } catch (error) {
      // A failed pull is retried by the next `ledger.updated` or reconnect; it
      // must not tear down a working link.
      this.log(`pulling the ledger over the link failed: ${messageOf(error)}`);
    }
  }

  private resetRoutes(code: string): void {
    for (const route of [...this.routeTable.values()]) {
      this.closeRouteLocally(route, code);
    }
  }

  private clearPresence(): void {
    if (this.presenceTable.size === 0) return;
    this.presenceTable.clear();
    this.options.onPresenceChanged?.(this.presenceTable);
  }

  private clearTimers(): void {
    this.clearPingTimer();
    this.clearHandshakeTimer();
    if (this.backoffTimer !== null) {
      this.timers.clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer === null) return;
    this.timers.clearTimeout(this.pingTimer);
    this.pingTimer = null;
  }

  /**
   * The relay gets 10 s to finish the handshake. Without this the link would
   * wait forever on a relay that upgrades the socket and then says nothing.
   */
  private armHandshakeTimeout(): void {
    this.clearHandshakeTimer();
    this.handshakeTimer = this.timers.setTimeout(() => {
      this.handshakeTimer = null;
      if (this.stateValue !== "authenticating") return;
      this.dropConnection(1008, "the relay did not finish the handshake in time");
    }, LINK_HANDSHAKE_TIMEOUT_MS);
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer === null) return;
    this.timers.clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
  }
  private setState(state: DeviceLinkState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    this.options.onStateChange?.(state);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

/** `https://relay.example` → `wss://relay.example/v1/link` (detailed design §2.8). */
export function linkUrl(relayOrigin: string): string {
  // React Native exposes URL.protocol as read-only. Resolve the path first,
  // then change only the scheme, preserving the validated authority and port.
  return new URL(LINK_PATH, relayOrigin).toString().replace(/^http(s?):/, "ws$1:");
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}
