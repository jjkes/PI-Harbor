import type { ConnectionPath, LinkFrame, P2pCandidate } from "@pi-harbor/shared/relay";
import type {
  LinkP2pFrame,
  LinkRoute,
  LinkTimerPort,
  P2pAssistPort,
  TimerHandle,
} from "./link.js";

/*
 * The connection-path selector (detailed design §2.8 and the assisted
 * connection in `packages/shared/src/relay/link.ts`).
 *
 * The relay is only an assistant. A route always opens over the relay first,
 * so a device is reachable the moment it is online; then the two ends try a
 * direct socket, and the route keeps using the relay when that fails. The map
 * this module publishes is therefore derived, never guessed: a device has an
 * entry exactly while a route to it is open, `"relay"` until a direct channel
 * is usable, and `"p2p"` only after the channel really exists.
 */

/** How long the peer has to answer `p2p.offer`. */
export const P2P_ANSWER_TIMEOUT_MS = 2_000;
/** Overall deadline for dialling every answered candidate. */
export const P2P_DIAL_DEADLINE_MS = 3_000;
/** `p2p.offer` / `p2p.answer` carry at most this many candidates. */
export const P2P_MAX_CANDIDATES = 8;

/** Why a direct attempt gave up; the route stays on the relay. */
export const P2P_FAILURE_REASONS = ["no_candidates", "no_answer", "dial_failed", "send_failed"] as const;
export type P2pFailureReason = (typeof P2P_FAILURE_REASONS)[number];

/**
 * A direct socket to a peer. Bytes are the record layer's, not this module's:
 * the selector only decides who owns the channel.
 */
export interface DirectChannel {
  send(bytes: Uint8Array): void;
  onMessage(handler: (bytes: Uint8Array) => void): () => void;
  onClose(handler: () => void): () => void;
  close(): void;
}

/**
 * The direct-path dialer (assisted-connection design). Implemented outside the
 * protocol core because it owns a listener and a socket; `candidates()` is what
 * this device can be reached at right now, and is empty with no listener.
 */
export interface P2pDialer {
  candidates(): readonly P2pCandidate[];
  dial(candidate: P2pCandidate, options: { signal: AbortSignal }): Promise<DirectChannel | null>;
  /**
   * Optional: the listener the dialer owns hands an accepted channel here. The
   * record layer attributes it to a device; this module cannot, so it only
   * forwards it.
   */
  accept?(handler: (channel: DirectChannel) => void): () => void;
}

/**
 * How Desktop main reads the routes that exist right now. `snapshot()` is the
 * whole map; `pathFor` is the single lookup a device row needs. Neither invents
 * an entry for a device this process has no route to.
 */
export interface ConnectionPathPort {
  pathFor(deviceId: string): ConnectionPath | undefined;
  subscribe(listener: (paths: ReadonlyMap<string, ConnectionPath>) => void): () => void;
  snapshot(): ReadonlyMap<string, ConnectionPath>;
}

export interface ConnectionPathSelectorOptions {
  /** Writes a frame to the relay link; false when it did not leave. */
  send: (frame: LinkFrame) => boolean;
  /** Absent means the relay is the only path. */
  dialer?: P2pDialer;
  timers: LinkTimerPort;
  answerTimeoutMs?: number;
  dialDeadlineMs?: number;
  /**
   * A direct channel for an outbound route is ready. Required for any direct
   * path to be attempted: a channel with no owner would leak, so without this
   * hook the selector stays on the relay.
   */
  onDirect?: (route: { routeId: string; deviceId: string }, channel: DirectChannel) => void;
  /** An inbound direct channel arrived; the record layer attributes it. */
  onInboundChannel?: (channel: DirectChannel) => void;
  onFailed?: (failure: { routeId: string; deviceId: string; reason: P2pFailureReason }) => void;
  log?: (message: string) => void;
}

interface RouteEntry {
  route: LinkRoute;
  /** A direct channel to this peer exists, or the peer told us it has one. */
  direct: boolean;
}

interface PendingAttempt {
  route: LinkRoute;
  phase: "offered" | "dialing";
  timer: TimerHandle | null;
  abort: AbortController | null;
}

/**
 * Chooses how each device is reached right now.
 *
 * It observes the link's route lifecycle and the `p2p.*` frames, so it never
 * needs to ask: the relayed route is the floor, and a direct channel only
 * raises a device to `"p2p"` once it is attributable to that device.
 */
export class ConnectionPathSelector implements ConnectionPathPort, P2pAssistPort {
  private readonly options: ConnectionPathSelectorOptions;
  private readonly timers: LinkTimerPort;
  private readonly routes = new Map<string, RouteEntry>();
  private readonly attempts = new Map<string, PendingAttempt>();
  private readonly listeners = new Set<(paths: ReadonlyMap<string, ConnectionPath>) => void>();
  private paths: ReadonlyMap<string, ConnectionPath> = new Map();
  private detachAccept: (() => void) | null = null;
  private disposed = false;

  constructor(options: ConnectionPathSelectorOptions) {
    this.options = options;
    this.timers = options.timers;
    const dialer = options.dialer;
    if (dialer?.accept !== undefined && options.onInboundChannel !== undefined) {
      this.detachAccept = dialer.accept((channel) => options.onInboundChannel?.(channel));
    }
  }

  pathFor(deviceId: string): ConnectionPath | undefined {
    return this.paths.get(deviceId);
  }

  snapshot(): ReadonlyMap<string, ConnectionPath> {
    return this.paths;
  }

  subscribe(listener: (paths: ReadonlyMap<string, ConnectionPath>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The route is usable: announce the relay, then try to do better. */
  routeOpened(route: LinkRoute): void {
    if (this.disposed) return;
    const previous = this.routes.get(route.routeId);
    this.routes.set(route.routeId, { route, direct: previous?.direct ?? false });
    if (previous !== undefined && previous.route.peerDeviceId !== route.peerDeviceId) {
      // The replaced entry belonged to another device; its path must be re-derived.
      this.recompute(previous.route.peerDeviceId);
    }
    this.recompute(route.peerDeviceId);
    if (route.direction !== "outbound") return;
    if (this.options.dialer === undefined || this.options.onDirect === undefined) return;
    this.offer(route);
  }

  /** The route is gone: the device is not reachable through it any more. */
  routeClosed(route: LinkRoute): void {
    if (!this.routes.delete(route.routeId)) return;
    this.cancelAttempt(route.routeId);
    this.recompute(route.peerDeviceId);
  }

  frame(frame: LinkP2pFrame): void {
    if (this.disposed) return;
    switch (frame.type) {
      case "p2p.offer":
        this.onOffer(frame.routeId);
        return;
      case "p2p.answer":
        this.onAnswer(frame.routeId, frame.candidates);
        return;
      case "p2p.connected":
        this.onPeerDirect(frame.routeId);
        return;
      case "p2p.failed":
        // The peer could not reach us directly; the relayed route is unchanged.
        this.cancelAttempt(frame.routeId);
        return;
    }
  }

  /** Forget every route and path. The service calls this on sign-out. */
  reset(): void {
    for (const routeId of [...this.attempts.keys()]) this.cancelAttempt(routeId);
    this.routes.clear();
    if (this.paths.size === 0) return;
    this.paths = new Map();
    this.emit();
  }

  dispose(): void {
    this.reset();
    this.disposed = true;
    this.detachAccept?.();
    this.detachAccept = null;
    this.listeners.clear();
  }

  /** What this device is reachable at right now; empty when it has no listener. */
  private candidates(): P2pCandidate[] {
    const dialer = this.options.dialer;
    if (dialer === undefined) return [];
    // `p2p.offer` carries at most eight; a longer list would fail the relay's
    // own schema, so truncate here instead of losing the whole frame.
    const offered = dialer.candidates();
    if (offered.length > P2P_MAX_CANDIDATES) {
      this.log(`dropping candidates beyond the first ${P2P_MAX_CANDIDATES}`);
    }
    return offered.slice(0, P2P_MAX_CANDIDATES);
  }

  /** Offer the peer a direct path, then wait a bounded time for its answer. */
  private offer(route: LinkRoute): void {
    if (this.attempts.has(route.routeId)) return;
    const candidates = this.candidates();
    if (candidates.length === 0) {
      // Nothing to offer: say so instead of leaving the peer waiting.
      this.fail(route, "no_candidates");
      return;
    }
    const attempt: PendingAttempt = { route, phase: "offered", timer: null, abort: null };
    this.attempts.set(route.routeId, attempt);
    if (!this.options.send({ type: "p2p.offer", routeId: route.routeId, candidates })) {
      this.fail(route, "send_failed");
      return;
    }
    attempt.timer = this.timers.setTimeout(() => {
      attempt.timer = null;
      this.fail(route, "no_answer");
    }, this.options.answerTimeoutMs ?? P2P_ANSWER_TIMEOUT_MS);
  }

  private onOffer(routeId: string): void {
    if (!this.routes.has(routeId)) {
      this.log("ignoring p2p.offer for a route that is not open");
      return;
    }
    // Answer unconditionally: an empty list tells the peer not to wait, and the
    // dialer is the only authority on what we are reachable at.
    const candidates = this.candidates();
    if (!this.options.send({ type: "p2p.answer", routeId, candidates })) {
      // Nothing else can be done: the peer reports `no_answer` on its own timer.
      this.log("cannot answer p2p.offer: the relay link refused the frame");
    }
  }

  private onAnswer(routeId: string, candidates: readonly P2pCandidate[]): void {
    const attempt = this.attempts.get(routeId);
    if (attempt === undefined || attempt.phase !== "offered") {
      this.log("ignoring p2p.answer for a route that is not waiting for one");
      return;
    }
    this.clearAttemptTimer(attempt);
    attempt.phase = "dialing";
    void this.dial(attempt, candidates);
  }

  private onPeerDirect(routeId: string): void {
    const entry = this.routes.get(routeId);
    if (entry === undefined) {
      this.log("ignoring p2p.connected for a route that is not open");
      return;
    }
    entry.direct = true;
    this.cancelAttempt(routeId);
    this.recompute(entry.route.peerDeviceId);
  }

  /** Dial the answered candidates in order, under one overall deadline. */
  private async dial(attempt: PendingAttempt, candidates: readonly P2pCandidate[]): Promise<void> {
    const dialer = this.options.dialer;
    if (dialer === undefined) {
      // Unreachable: only `offer` starts a dial and it requires a dialer. Drop
      // the attempt anyway so a stale entry cannot block a later offer.
      this.attempts.delete(attempt.route.routeId);
      return;
    }
    if (candidates.length === 0) {
      this.fail(attempt.route, "no_candidates");
      return;
    }
    const abort = new AbortController();
    attempt.abort = abort;
    attempt.timer = this.timers.setTimeout(
      () => abort.abort(),
      this.options.dialDeadlineMs ?? P2P_DIAL_DEADLINE_MS,
    );
    try {
      for (const candidate of candidates) {
        if (!this.isLive(attempt) || abort.signal.aborted) break;
        if (this.expired(candidate)) continue;
        const channel = await this.raceDial(dialer, candidate, abort.signal);
        if (!this.isLive(attempt)) {
          // The route closed while we were dialling; the socket has no owner.
          channel?.close();
          return;
        }
        if (channel !== null) {
          this.succeed(attempt, channel);
          return;
        }
      }
      if (!this.isLive(attempt)) return;
      this.fail(attempt.route, "dial_failed");
    } finally {
      this.clearAttemptTimer(attempt);
      attempt.abort = null;
    }
  }

  /**
   * One dial, bounded by the deadline. The race matters because a dialer that
   * ignores its `AbortSignal` must not stretch the overall deadline.
   */
  private raceDial(dialer: P2pDialer, candidate: P2pCandidate, signal: AbortSignal): Promise<DirectChannel | null> {
    // A dialer that throws before returning a promise is a failed candidate,
    // not a failed attempt.
    const dialled = Promise.resolve()
      .then(() => dialer.dial(candidate, { signal }))
      .catch((error: unknown) => {
        this.log(`dialling ${candidate.host}:${candidate.port} failed: ${messageOf(error)}`);
        return null;
      });
    if (signal.aborted) {
      // The deadline is already gone; a channel that still arrives has no owner.
      void dialled.then((channel) => channel?.close());
      return Promise.resolve(null);
    }
    return new Promise<DirectChannel | null>((resolve) => {
      let settled = false;
      const finish = (channel: DirectChannel | null): void => {
        if (settled) {
          // The deadline won the race; nobody will ever read this socket.
          channel?.close();
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(channel);
      };
      const onAbort = (): void => finish(null);
      signal.addEventListener("abort", onAbort, { once: true });
      void dialled.then((channel) => finish(channel));
    });
  }

  private succeed(attempt: PendingAttempt, channel: DirectChannel): void {
    const routeId = attempt.route.routeId;
    const entry = this.routes.get(routeId);
    this.attempts.delete(routeId);
    this.clearAttemptTimer(attempt);
    if (entry === undefined) {
      channel.close();
      return;
    }
    if (!this.options.send({ type: "p2p.connected", routeId })) {
      // The peer would keep relaying while we claim a direct path: refuse it.
      channel.close();
      this.fail(attempt.route, "send_failed");
      return;
    }
    entry.direct = true;
    const deviceId = entry.route.peerDeviceId;
    this.recompute(deviceId);
    // Follow the channel's lifetime so a dropped direct path downgrades the
    // device back to the relayed route instead of reporting a stale `"p2p"`.
    channel.onClose(() => {
      const live = this.routes.get(routeId);
      if (live === undefined) return;
      live.direct = false;
      this.recompute(deviceId);
    });
    this.options.onDirect?.({ routeId, deviceId }, channel);
  }

  /** Give up on the direct path; the relayed route keeps working. */
  private fail(route: LinkRoute, reason: P2pFailureReason): void {
    this.attempts.delete(route.routeId);
    this.options.send({ type: "p2p.failed", routeId: route.routeId, reason });
    this.options.onFailed?.({ routeId: route.routeId, deviceId: route.peerDeviceId, reason });
    this.recompute(route.peerDeviceId);
  }

  private cancelAttempt(routeId: string): void {
    const attempt = this.attempts.get(routeId);
    if (attempt === undefined) return;
    this.attempts.delete(routeId);
    this.clearAttemptTimer(attempt);
    // Abort a dial in flight; a channel that arrives afterwards is closed by
    // `dial`, because the attempt is no longer live.
    attempt.abort?.abort();
    attempt.abort = null;
  }

  private isLive(attempt: PendingAttempt): boolean {
    return !this.disposed && this.attempts.get(attempt.route.routeId) === attempt;
  }

  private clearAttemptTimer(attempt: PendingAttempt): void {
    if (attempt.timer === null) return;
    this.timers.clearTimeout(attempt.timer);
    attempt.timer = null;
  }

  /** A candidate the peer already declared expired is not dialled. */
  private expired(candidate: P2pCandidate): boolean {
    const expiresAt = Date.parse(candidate.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt <= this.timers.now();
  }

  /**
   * Re-derive one device's path from its open routes. An open route means the
   * relay works; only an attributable direct channel means `"p2p"`; no route
   * means no entry at all.
   */
  private recompute(deviceId: string): void {
    let next: ConnectionPath | undefined;
    for (const entry of this.routes.values()) {
      if (entry.route.peerDeviceId !== deviceId) continue;
      if (entry.direct) {
        next = "p2p";
        break;
      }
      next = "relay";
    }
    if (this.paths.get(deviceId) === next) return;
    const updated = new Map(this.paths);
    if (next === undefined) updated.delete(deviceId);
    else updated.set(deviceId, next);
    this.paths = updated;
    this.emit();
  }

  private emit(): void {
    const paths = this.paths;
    for (const listener of [...this.listeners]) listener(paths);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}
