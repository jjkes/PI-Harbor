import type { LinkFrame, P2pCandidate } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { testDevice } from "../../test/account-harness.js";
import type { LinkRoute } from "./link.js";
import {
  ConnectionPathSelector,
  type ConnectionPathSelectorOptions,
  type DirectChannel,
  P2P_ANSWER_TIMEOUT_MS,
  P2P_DIAL_DEADLINE_MS,
  type P2pDialer,
  type P2pFailureReason,
} from "./path.js";
import { flush, VirtualClock } from "../../test/link-harness.js";

const ROUTE_ID = "AAAAAAAAAAAAAAAAAAAAAA";
const PEER = testDevice(101, "Other device").descriptor.deviceId;
const HOUR_LATER = "2026-12-01T09:00:00.000Z";

const CANDIDATE: P2pCandidate = { kind: "tcp", host: "10.0.0.5", port: 4242, expiresAt: HOUR_LATER };
const OTHER_CANDIDATE: P2pCandidate = { kind: "tcp", host: "10.0.0.6", port: 4243, expiresAt: HOUR_LATER };

/** A direct channel the test can close from the far side. */
class FakeChannel implements DirectChannel {
  readonly sent: Uint8Array[] = [];
  closed = false;
  private readonly closeHandlers: (() => void)[] = [];

  send(bytes: Uint8Array): void {
    this.sent.push(bytes);
  }

  onMessage(): () => void {
    return () => undefined;
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.push(handler);
    return () => {
      const index = this.closeHandlers.indexOf(handler);
      if (index >= 0) this.closeHandlers.splice(index, 1);
    };
  }

  close(): void {
    this.closed = true;
  }

  /** The peer dropped the direct path. */
  drop(): void {
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler();
  }
}

/** The dialer: what we advertise, and what one dial produces. */
class FakeDialer implements P2pDialer {
  candidatesValue: P2pCandidate[] = [];
  readonly dialled: P2pCandidate[] = [];
  behaviour: (candidate: P2pCandidate) => Promise<DirectChannel | null> = async () => null;

  candidates(): readonly P2pCandidate[] {
    return this.candidatesValue;
  }

  dial(candidate: P2pCandidate, options: { signal: AbortSignal }): Promise<DirectChannel | null> {
    this.dialled.push(candidate);
    // A dialer that ignores its signal is a real case, so the deadline is not
    // delegated to the implementation.
    void options;
    return this.behaviour(candidate);
  }
}

interface Rig {
  readonly selector: ConnectionPathSelector;
  readonly clock: VirtualClock;
  readonly dialer: FakeDialer;
  readonly sent: LinkFrame[];
  readonly failures: { routeId: string; deviceId: string; reason: P2pFailureReason }[];
  readonly direct: { routeId: string; deviceId: string; channel: DirectChannel }[];
}

function createRig(overrides: Partial<ConnectionPathSelectorOptions> = {}): Rig {
  const clock = new VirtualClock();
  const dialer = new FakeDialer();
  const sent: LinkFrame[] = [];
  const failures: { routeId: string; deviceId: string; reason: P2pFailureReason }[] = [];
  const direct: { routeId: string; deviceId: string; channel: DirectChannel }[] = [];
  const selector = new ConnectionPathSelector({
    send: (frame) => {
      sent.push(frame);
      return true;
    },
    dialer,
    timers: clock,
    onDirect: (route, channel) => direct.push({ ...route, channel }),
    onFailed: (failure) => failures.push(failure),
    ...overrides,
  });
  return { selector, clock, dialer, sent, failures, direct };
}

function outboundRoute(overrides: Partial<LinkRoute> = {}): LinkRoute {
  return {
    routeId: ROUTE_ID,
    peerDeviceId: PEER,
    direction: "outbound",
    purpose: "racp",
    state: "open",
    ...overrides,
  };
}

function framesOf<T extends LinkFrame["type"]>(sent: LinkFrame[], type: T): Extract<LinkFrame, { type: T }>[] {
  return sent.filter((frame): frame is Extract<LinkFrame, { type: T }> => frame.type === type);
}

describe("ConnectionPathSelector", () => {
  it("reports the relay the moment the route opens, then p2p once a candidate dials", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.routeOpened(outboundRoute());
    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.offer")[0]).toEqual({
      type: "p2p.offer",
      routeId: ROUTE_ID,
      candidates: [CANDIDATE],
    });

    const channel = new FakeChannel();
    rig.dialer.behaviour = async () => channel;
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("p2p");
    expect(framesOf(rig.sent, "p2p.connected")).toHaveLength(1);
    expect(rig.direct).toHaveLength(1);
    expect(rig.direct[0]?.channel).toBe(channel);
    expect(rig.failures).toHaveLength(0);
  });

  it("stays on the relay when every candidate fails to dial", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    rig.dialer.behaviour = async () => null;

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.failed")[0]).toEqual({
      type: "p2p.failed",
      routeId: ROUTE_ID,
      reason: "dial_failed",
    });
    expect(rig.direct).toHaveLength(0);
  });

  it("stays on the relay when the peer answers with no candidates", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [] });
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("no_candidates");
    expect(rig.dialer.dialled).toHaveLength(0);
  });

  it("stays on the relay when nothing answers within the answer timeout", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.routeOpened(outboundRoute());
    expect(rig.clock.pendingDelay()).toBe(P2P_ANSWER_TIMEOUT_MS);
    rig.clock.advance(P2P_ANSWER_TIMEOUT_MS);
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("no_answer");
  });

  it("does not offer anything when this device has no listener", async () => {
    const rig = createRig();

    rig.selector.routeOpened(outboundRoute());
    await flush();

    expect(framesOf(rig.sent, "p2p.offer")).toHaveLength(0);
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("no_candidates");
    expect(rig.selector.pathFor(PEER)).toBe("relay");
  });

  it("gives up at the dial deadline even when a dial never settles", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    rig.dialer.behaviour = () => new Promise<DirectChannel | null>(() => undefined);

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();
    expect(rig.dialer.dialled).toHaveLength(1);

    rig.clock.advance(P2P_DIAL_DEADLINE_MS);
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("dial_failed");
  });

  it("dials the answered candidates in order and skips an expired one", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    const expired: P2pCandidate = { ...CANDIDATE, host: "10.0.0.9", expiresAt: "2026-11-30T00:00:00.000Z" };
    rig.dialer.behaviour = async (candidate) => (candidate.host === OTHER_CANDIDATE.host ? new FakeChannel() : null);

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [expired, CANDIDATE, OTHER_CANDIDATE] });
    await flush();

    expect(rig.dialer.dialled).toEqual([CANDIDATE, OTHER_CANDIDATE]);
    expect(rig.selector.pathFor(PEER)).toBe("p2p");
  });

  it("offers exactly what the dialer advertises at that moment", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.routeOpened(outboundRoute());
    expect(framesOf(rig.sent, "p2p.offer")[0]?.candidates).toEqual([CANDIDATE]);

    rig.dialer.candidatesValue = [OTHER_CANDIDATE];
    rig.selector.frame({ type: "p2p.offer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    expect(framesOf(rig.sent, "p2p.answer")[0]).toEqual({
      type: "p2p.answer",
      routeId: ROUTE_ID,
      candidates: [OTHER_CANDIDATE],
    });

    rig.dialer.candidatesValue = [];
    rig.selector.frame({ type: "p2p.offer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    expect(framesOf(rig.sent, "p2p.answer")[1]).toEqual({
      type: "p2p.answer",
      routeId: ROUTE_ID,
      candidates: [],
    });
  });

  it("never reports a path for a device whose route closed", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    const channel = new FakeChannel();
    rig.dialer.behaviour = async () => channel;

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();
    expect(rig.selector.pathFor(PEER)).toBe("p2p");

    rig.selector.routeClosed(outboundRoute());
    expect(rig.selector.pathFor(PEER)).toBeUndefined();
    expect(rig.selector.snapshot().size).toBe(0);
  });

  it("downgrades to the relay when the direct channel drops", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    const channel = new FakeChannel();
    rig.dialer.behaviour = async () => channel;

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();
    expect(rig.selector.pathFor(PEER)).toBe("p2p");

    channel.drop();
    expect(rig.selector.pathFor(PEER)).toBe("relay");
  });

  it("treats the peer's p2p.connected as a direct path and answers an inbound offer", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.routeOpened(outboundRoute({ direction: "inbound" }));
    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.offer")).toHaveLength(0);

    rig.selector.frame({ type: "p2p.offer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    expect(framesOf(rig.sent, "p2p.answer")[0]?.candidates).toEqual([CANDIDATE]);

    rig.selector.frame({ type: "p2p.connected", routeId: ROUTE_ID });
    expect(rig.selector.pathFor(PEER)).toBe("p2p");
  });

  it("tells subscribers about each change and forgets everything on reset", () => {
    const rig = createRig();
    const seen: (string | undefined)[] = [];
    rig.selector.subscribe((paths) => seen.push(paths.get(PEER)));

    rig.selector.routeOpened(outboundRoute());
    expect(seen).toEqual(["relay"]);

    rig.selector.reset();
    expect(seen).toEqual(["relay", undefined]);
    expect(rig.selector.snapshot().size).toBe(0);
  });

  it("ignores an offer for a route it does not know", () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];

    rig.selector.frame({ type: "p2p.offer", routeId: ROUTE_ID, candidates: [CANDIDATE] });

    expect(rig.sent).toHaveLength(0);
  });

  it("stops dialling once the peer reports p2p.failed", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    let settle: ((channel: DirectChannel | null) => void) | null = null;
    rig.dialer.behaviour = () =>
      new Promise<DirectChannel | null>((resolve) => {
        settle = resolve;
      });

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();

    rig.selector.frame({ type: "p2p.failed", routeId: ROUTE_ID, reason: "dial_failed" });
    const channel = new FakeChannel();
    settle?.(channel);
    await flush();

    expect(channel.closed).toBe(true);
    expect(rig.direct).toHaveLength(0);
    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.connected")).toHaveLength(0);
  });

  it("closes a channel that arrives after the dial deadline", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    let settle: ((channel: DirectChannel | null) => void) | null = null;
    rig.dialer.behaviour = () =>
      new Promise<DirectChannel | null>((resolve) => {
        settle = resolve;
      });

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();

    rig.clock.advance(P2P_DIAL_DEADLINE_MS);
    await flush();
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("dial_failed");

    const late = new FakeChannel();
    settle?.(late);
    await flush();

    // Nobody owns it: it must not leak a socket.
    expect(late.closed).toBe(true);
    expect(rig.direct).toHaveLength(0);
  });

  it("reports a dialer that throws synchronously as a failed candidate", async () => {
    const rig = createRig();
    rig.dialer.candidatesValue = [CANDIDATE];
    rig.dialer.behaviour = () => {
      throw new Error("cannot parse the candidate");
    };

    rig.selector.routeOpened(outboundRoute());
    rig.selector.frame({ type: "p2p.answer", routeId: ROUTE_ID, candidates: [CANDIDATE] });
    await flush();

    expect(rig.selector.pathFor(PEER)).toBe("relay");
    expect(framesOf(rig.sent, "p2p.failed")[0]?.reason).toBe("dial_failed");
  });
});
