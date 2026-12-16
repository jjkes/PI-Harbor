import {
  type LinkFrame,
  type P2pCandidate,
  SIGNING_CONTEXTS,
} from "@pi-harbor/shared/relay";
import { describe, expect, it, vi } from "vitest";
import { testDevice } from "../../test/account-harness.js";
import { encodeBase64Url } from "../protocol/encoding.js";
import { verifyContent } from "../protocol/signing.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { createNodeSigningPort } from "../node.js";
import {
  DeviceLink,
  type DeviceLinkOptions,
  type DeviceLinkState,
  LINK_BACKOFF_INITIAL_MS,
  LINK_BACKOFF_MAX_MS,
  LINK_BACKOFF_RESET_AFTER_MS,
  LINK_HANDSHAKE_TIMEOUT_MS,
  LINK_PING_INTERVAL_MS,
  LINK_SILENCE_LIMIT_MS,
  LINK_SUBPROTOCOL,
  type LinkRouteEvent,
  linkUrl,
} from "./link.js";
import type { P2pAssistPort } from "./link.js";
import { type FakeSocket, FakeSockets, VirtualClock } from "../../test/link-harness.js";

const SEED = 91;
const TESTS_ORIGIN = "https://relay.test";
const SERVER_TIME = "2026-12-01T08:00:00.000Z";

interface Rig {
  readonly link: DeviceLink;
  readonly clock: VirtualClock;
  readonly sockets: FakeSockets;
  readonly device: ReturnType<typeof testDevice>;
  readonly pulls: { count: number };
  readonly blocked: { count: number };
  readonly logs: string[];
  readonly states: DeviceLinkState[];
  readonly routes: LinkRouteEvent[];
  readonly routeFrames: LinkFrame[];
  readonly pairing: { pairingId: string; event: string }[];
  readonly framesAtPull: string[][];
  readonly presence: Map<string, { online: boolean; sharing: boolean; signedOut: boolean }>;
  readonly assist: P2pAssistPort & {
    routeOpened: ReturnType<typeof vi.fn>;
    routeClosed: ReturnType<typeof vi.fn>;
    frame: ReturnType<typeof vi.fn>;
  };
}

/** A link wired to a virtual clock and a hand-driven socket. */
function createRig(overrides: Partial<DeviceLinkOptions> = {}): Rig {
  const clock = new VirtualClock();
  const sockets = new FakeSockets();
  const device = testDevice(SEED, "Test Desktop");
  const pulls = { count: 0 };
  const blocked = { count: 0 };
  const logs: string[] = [];
  const states: DeviceLinkState[] = [];
  const routes: LinkRouteEvent[] = [];
  const routeFrames: LinkFrame[] = [];
  const pairing: { pairingId: string; event: string }[] = [];
  const framesAtPull: string[][] = [];
  const presence = new Map<string, { online: boolean; sharing: boolean; signedOut: boolean }>();
  const assist = {
    routeOpened: vi.fn(),
    routeClosed: vi.fn(),
    frame: vi.fn(),
  };
  const link = new DeviceLink({
    relayOrigin: TESTS_ORIGIN,
    deviceId: device.descriptor.deviceId,
    signSeed: device.seed,
    signing: createNodeSigningPort(),
    accessToken: () => "pra_test",
    sockets: sockets.factory,
    timers: clock,
    pullLedger: async () => {
      pulls.count += 1;
      framesAtPull.push(sockets.count === 0 ? [] : sockets.latest.types());
    },
    random: () => 0.5,
    log: (message) => logs.push(message),
    onStateChange: (state) => states.push(state),
    onRoute: (event) => routes.push(event),
    onRouteFrame: (frame) => routeFrames.push(frame),
    onPairingEvent: (event) => pairing.push(event),
    onPresenceChanged: (table) => {
      presence.clear();
      for (const [deviceId, value] of table) presence.set(deviceId, { ...value });
    },
    onBlocked: () => {
      blocked.count += 1;
    },
    assist,
    ...overrides,
  });
  return { link, clock, sockets, device, pulls, blocked, logs, states, routes, routeFrames, pairing, framesAtPull, presence, assist };
}

function nonce(): string {
  return encodeBase64Url(nodeCrypto.randomBytes(32));
}

/** Open the socket and complete the handshake up to `ready`. */
function reachReady(rig: Rig, value = nonce()): FakeSocket {
  const socket = rig.sockets.latest;
  socket.open();
  socket.receive({ type: "link.challenge", nonce: value });
  socket.receive({ type: "link.ready", serverTime: SERVER_TIME });
  return socket;
}

describe("DeviceLink handshake", () => {
  it("opens the subprotocol, hello, auth and ready in order", () => {
    const rig = createRig();
    rig.link.start();
    expect(rig.link.state()).toBe("connecting");
    expect(rig.sockets.count).toBe(1);

    const socket = rig.sockets.latest;
    expect(socket.url).toBe("wss://relay.test/v1/link");
    expect(socket.protocols).toEqual([LINK_SUBPROTOCOL]);

    socket.open();
    expect(rig.link.state()).toBe("authenticating");
    const hello = socket.framesOf("link.hello")[0];
    expect(hello).toEqual({
      type: "link.hello",
      accessToken: "pra_test",
      deviceId: rig.device.descriptor.deviceId,
    });

    const challenge = nonce();
    socket.receive({ type: "link.challenge", nonce: challenge });
    const auth = socket.framesOf("link.auth")[0];
    expect(auth).toBeDefined();
    expect(
      verifyContent(
        nodeCrypto,
        SIGNING_CONTEXTS.link,
        { relayOrigin: TESTS_ORIGIN, deviceId: rig.device.descriptor.deviceId, nonce: challenge },
        rig.device.signPub,
        auth?.sig ?? "",
      ),
    ).toBe(true);

    socket.receive({ type: "link.ready", serverTime: SERVER_TIME });
    expect(rig.link.state()).toBe("ready");
    expect(socket.framesOf("presence.set")[0]).toEqual({
      type: "presence.set",
      sharing: false,
      signedOut: false,
    });
    expect(rig.pulls.count).toBe(1);
    // Presence is published before the ledger is pulled.
    expect(rig.framesAtPull[0]).toContain("presence.set");
    const types = socket.types();
    expect(types.indexOf("presence.set")).toBeGreaterThan(types.indexOf("link.auth"));
  });

  it("drops the connection when the nonce is not 32 bytes and never signs it", () => {
    const rig = createRig();
    rig.link.start();
    const socket = rig.sockets.latest;
    socket.open();

    socket.receive({ type: "link.challenge", nonce: encodeBase64Url(nodeCrypto.randomBytes(31)) });

    expect(socket.closed).not.toBeNull();
    expect(socket.framesOf("link.auth")).toHaveLength(0);
    expect(rig.link.state()).toBe("backoff");
    // The shared schema already rejects a non-canonical 32-byte value, so the
    // connection is dropped before any signature exists.
    expect(rig.logs.length).toBeGreaterThan(0);
    expect(socket.closed?.code).toBe(1002);
  });

  it("closes on a malformed frame and on a frame only a client sends", () => {
    const malformed = createRig();
    malformed.link.start();
    const first = reachReady(malformed);
    first.receiveRaw("{not json");
    expect(first.closed).not.toBeNull();

    const clientOnly = createRig();
    clientOnly.link.start();
    const second = reachReady(clientOnly);
    second.receive({ type: "presence.set", sharing: true });
    expect(second.closed).not.toBeNull();
    expect(second.closed?.code).toBe(1002);
  });

  it("publishes presence, pulls on ledger.updated and forwards acks", () => {
    const acked: { deviceId: string; seq: number }[] = [];
    const rig = createRig({ onLedgerAcked: (ack) => acked.push(ack) });
    rig.link.start();
    const socket = reachReady(rig);
    expect(rig.pulls.count).toBe(1);

    socket.receive({ type: "presence.changed", deviceId: rig.device.descriptor.deviceId, online: true, sharing: true });
    expect(rig.presence.get(rig.device.descriptor.deviceId)).toEqual({
      online: true,
      sharing: true,
      signedOut: false,
    });

    socket.receive({ type: "ledger.updated", seq: 3, headHash: encodeBase64Url(nodeCrypto.randomBytes(32)) });
    expect(rig.pulls.count).toBe(2);

    socket.receive({ type: "ledger.acked", deviceId: rig.device.descriptor.deviceId, seq: 3 });
    expect(acked).toEqual([{ deviceId: rig.device.descriptor.deviceId, seq: 3 }]);
  });
});

describe("DeviceLink heartbeat", () => {
  it("pings every 30 s and reconnects after 90 s of silence", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);

    rig.clock.advance(LINK_PING_INTERVAL_MS);
    expect(socket.framesOf("link.ping")).toHaveLength(1);
    rig.clock.advance(LINK_PING_INTERVAL_MS);
    expect(socket.framesOf("link.ping")).toHaveLength(2);
    expect(rig.link.state()).toBe("ready");

    rig.clock.advance(LINK_PING_INTERVAL_MS);
    expect(socket.closed?.code).toBe(1001);
    expect(rig.link.state()).toBe("backoff");
    expect(rig.clock.pendingDelay()).not.toBeNull();
  });

  it("counts any inbound frame as traffic", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);

    for (let elapsed = 0; elapsed < LINK_SILENCE_LIMIT_MS; elapsed += LINK_PING_INTERVAL_MS) {
      rig.clock.advance(LINK_PING_INTERVAL_MS);
      socket.receive({ type: "link.pong" });
    }

    expect(socket.closed).toBeNull();
    expect(rig.link.state()).toBe("ready");
  });
});

describe("DeviceLink backoff", () => {
  it("doubles from 1 s to 60 s and stays inside the ±20 % jitter", () => {
    const rig = createRig();
    rig.link.start();
    const delays: number[] = [];

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const socket = rig.sockets.latest;
      socket.open();
      socket.drop(1006);
      expect(rig.link.state()).toBe("backoff");
      const delay = rig.clock.pendingDelay();
      expect(delay).not.toBeNull();
      const base = Math.min(LINK_BACKOFF_INITIAL_MS * 2 ** attempt, LINK_BACKOFF_MAX_MS);
      expect(delay as number).toBeGreaterThanOrEqual(Math.round(base * 0.8));
      expect(delay as number).toBeLessThanOrEqual(Math.round(base * 1.2));
      delays.push(delay as number);
      rig.clock.advance(delay as number);
    }

    // `random` returns 0.5, so the jitter factor is exactly 1.
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  });

  it("keeps the jitter inside ±20 % at both extremes", () => {
    const low = createRig({ random: () => 0 });
    low.link.start();
    low.sockets.latest.open();
    low.sockets.latest.drop(1006);
    expect(low.clock.pendingDelay()).toBe(800);

    const high = createRig({ random: () => 1 });
    high.link.start();
    high.sockets.latest.open();
    high.sockets.latest.drop(1006);
    expect(high.clock.pendingDelay()).toBe(1_200);
  });

  it("resets the progression after a minute of readiness", () => {
    const rig = createRig();
    rig.link.start();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      rig.sockets.latest.open();
      rig.sockets.latest.drop(1006);
      rig.clock.advance(rig.clock.pendingDelay() as number);
    }
    expect(rig.link.state()).toBe("connecting");

    const socket = reachReady(rig);
    for (let step = 0; step < 2; step += 1) {
      rig.clock.advance(LINK_PING_INTERVAL_MS);
      socket.receive({ type: "link.pong" });
    }
    rig.clock.advance(LINK_BACKOFF_RESET_AFTER_MS - 2 * LINK_PING_INTERVAL_MS);
    socket.drop(1006);
    expect(rig.link.state()).toBe("backoff");
    expect(rig.clock.pendingDelay()).toBe(1_000);
  });
});

describe("DeviceLink terminal states", () => {
  it("stops reconnecting once the relay says DEVICE_BLOCKED", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);

    socket.receive({ type: "error", code: "DEVICE_BLOCKED", message: "this device was removed" });

    expect(rig.link.state()).toBe("blocked");
    expect(rig.blocked.count).toBe(1);
    expect(socket.closed).not.toBeNull();
    expect(rig.clock.pendingCount()).toBe(0);

    rig.clock.advance(10 * LINK_BACKOFF_MAX_MS);
    expect(rig.sockets.count).toBe(1);
    rig.link.start();
    expect(rig.sockets.count).toBe(1);
    expect(rig.link.state()).toBe("blocked");
  });

  it("closes and backs off on any other relay error", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);

    socket.receive({ type: "error", code: "RELAY_BAD_REQUEST", message: "nope" });

    expect(socket.closed).not.toBeNull();
    expect(rig.link.state()).toBe("backoff");
    expect(rig.blocked.count).toBe(0);
  });

  it("forgets routes and presence when it stops", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    socket.receive({
      type: "presence.changed",
      deviceId: rig.device.descriptor.deviceId,
      online: true,
      sharing: true,
    });
    expect(rig.presence.size).toBe(1);

    rig.link.stop();

    expect(rig.link.state()).toBe("idle");
    expect(rig.link.presence().size).toBe(0);
    expect(rig.presence.size).toBe(0);
    expect(rig.link.routes()).toHaveLength(0);
    expect(rig.clock.pendingCount()).toBe(0);
  });
});

describe("DeviceLink routes", () => {
  const ROUTE_ID = "AAAAAAAAAAAAAAAAAAAAAA";
  const HS1 = encodeBase64Url(nodeCrypto.randomBytes(96));

  it("does not reopen a route closed synchronously by the handshake consumer", () => {
    const rig = createRig({
      onRouteFrame(frame) {
        if (frame.type === "route.accept") rig.link.closeRoute(frame.routeId, "PEER_UNTRUSTED");
      },
    });
    rig.link.start();
    const socket = reachReady(rig);
    rig.link.openRoute({ routeId: ROUTE_ID, to: rig.device.descriptor.deviceId, hs1: HS1 });
    socket.receive({ type: "route.accept", routeId: ROUTE_ID, hs2: HS1 });
    expect(rig.link.routes()).toEqual([]);
    expect(rig.routes.map((event) => event.type)).toEqual(["closed"]);
    expect(rig.assist.routeOpened).not.toHaveBeenCalled();
  });

  it("shares 32 slots across both directions, including pending routes", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const to = rig.device.descriptor.deviceId;
    const input = { routeId: ROUTE_ID, to, hs1: HS1 };
    expect(rig.link.openRoute(input)).toBe(true);
    expect(rig.link.openRoute(input)).toBe(false);
    const incoming = (index: number) => ({
      type: "route.incoming", routeId: encodeBase64Url(new Uint8Array(16).fill(index)), from: to, hs1: HS1,
    });
    for (let i = 1; i <= 32; i += 1) socket.receive(incoming(i));
    expect(rig.link.routes()).toHaveLength(32);
    expect(rig.routeFrames).toHaveLength(31);
    expect(socket.framesOf("route.reject")).toEqual([
      { type: "route.reject", routeId: incoming(32).routeId, code: "ROUTE_LIMIT" },
    ]);
    const next = { ...input, routeId: incoming(33).routeId };
    expect(rig.link.openRoute(next)).toBe(false);
    rig.link.closeRoute(ROUTE_ID, "PEER_OFFLINE");
    expect(rig.link.openRoute(next)).toBe(true);
  });

  it("limits outbound opens to 30 per rolling minute across reconnects", () => {
    const rig = createRig();
    rig.link.start();
    const input = { routeId: ROUTE_ID, to: rig.device.descriptor.deviceId, hs1: HS1 };
    expect(rig.link.openRoute(input)).toBe(false);
    const socket = reachReady(rig);
    for (let i = 0; i < 30; i += 1) {
      expect(rig.link.openRoute({ ...input, routeId: encodeBase64Url(new Uint8Array(16).fill(i)) })).toBe(true);
    }
    socket.drop();
    rig.clock.advance(1_000);
    const next = reachReady(rig);
    rig.clock.advance(58_999);
    expect(rig.link.openRoute(input)).toBe(false);
    expect(next.framesOf("route.open")).toEqual([]);
    rig.clock.advance(1);
    expect(rig.link.openRoute(input)).toBe(true);
  });

  it("tracks an outbound route until the relay accepts it", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);

    expect(rig.link.openRoute({ routeId: ROUTE_ID, to: rig.device.descriptor.deviceId, hs1: HS1 })).toBe(true);
    expect(socket.framesOf("route.open")[0]).toEqual({
      type: "route.open",
      routeId: ROUTE_ID,
      to: rig.device.descriptor.deviceId,
      hs1: HS1,
      purpose: "racp",
    });
    expect(rig.link.routes()[0]?.state).toBe("opening");
    expect(rig.routes).toHaveLength(0);

    socket.receive({ type: "route.accept", routeId: ROUTE_ID, hs2: HS1 });
    expect(rig.link.routes()[0]?.state).toBe("open");
    expect(rig.routes[0]?.type).toBe("opened");
    expect(rig.assist.routeOpened).toHaveBeenCalledTimes(1);

    socket.receive({ type: "route.close", routeId: ROUTE_ID, code: "PEER_OFFLINE" });
    expect(rig.link.routes()).toHaveLength(0);
    expect(rig.routes[1]?.type).toBe("closed");
    expect(rig.assist.routeClosed).toHaveBeenCalledTimes(1);
  });

  it("accepts an inbound route only when the payload is ready", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const peer = testDevice(101, "Other device");

    socket.receive({
      type: "route.incoming",
      routeId: ROUTE_ID,
      from: peer.descriptor.deviceId,
      hs1: HS1,
      purpose: "racp",
    });
    expect(rig.link.routes()[0]).toMatchObject({ peerDeviceId: peer.descriptor.deviceId, direction: "inbound" });
    expect(rig.assist.routeOpened).not.toHaveBeenCalled();

    expect(rig.link.acceptRoute(ROUTE_ID, HS1)).toBe(true);
    expect(socket.framesOf("route.accept")).toHaveLength(1);
    expect(rig.assist.routeOpened).toHaveBeenCalledTimes(1);
  });

  it("closes the link on a repeated routeId and forwards p2p frames to the assist port", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const peer = testDevice(101, "Other device");
    const incoming = {
      type: "route.incoming",
      routeId: ROUTE_ID,
      from: peer.descriptor.deviceId,
      hs1: HS1,
      purpose: "racp",
    };
    socket.receive(incoming);
    socket.receive(incoming);
    expect(socket.closed).not.toBeNull();

    const second = createRig();
    second.link.start();
    const socket2 = reachReady(second);
    socket2.receive({ type: "route.incoming", ...incoming, routeId: ROUTE_ID });
    const candidates: P2pCandidate[] = [
      { kind: "tcp", host: "127.0.0.1", port: 4000, expiresAt: "2026-12-01T09:00:00.000Z" },
    ];
    socket2.receive({ type: "p2p.offer", routeId: ROUTE_ID, candidates });
    expect(second.assist.frame).toHaveBeenCalledWith({ type: "p2p.offer", routeId: ROUTE_ID, candidates });
  });
});

describe("DeviceLink binary data", () => {
  const id = Uint8Array.from({ length: 16 }, (_, i) => 255 - i);
  const routeId = encodeBase64Url(id);
  const sealed = Uint8Array.of(4, 0, 255);
  const wire = Uint8Array.of(1, 1, ...id, ...sealed);
  const hs = encodeBase64Url(id);

  it("sends a v1 frame and delivers ws Buffer views and native ArrayBuffers only on an open route", () => {
    const onData = vi.fn();
    const rig = createRig({ onData });
    rig.link.start();
    const socket = reachReady(rig);
    const input = { routeId, to: rig.device.descriptor.deviceId, hs1: hs };
    expect(rig.link.openRoute({ ...input, routeId: "B".repeat(22) })).toBe(false);
    expect(rig.link.openRoute(input)).toBe(true);
    expect(rig.link.sendData(routeId, sealed)).toBe(false);
    socket.receiveRaw(wire);
    expect(onData).not.toHaveBeenCalled();
    socket.receive({ type: "route.accept", routeId, hs2: hs });
    expect(rig.link.sendData(routeId, new Uint8Array())).toBe(false);
    expect(rig.link.sendData(routeId, new Uint8Array(65_536))).toBe(false);
    expect(rig.link.sendData(routeId, new Uint8Array(65_535))).toBe(true);
    expect(rig.link.sendData(routeId, sealed)).toBe(true);
    expect(socket.sent.at(-1)).toEqual(wire);
    const view = Buffer.from([0, ...wire, 0]).subarray(1, -1);
    socket.receiveRaw(view);
    Reflect.apply(socket.receiveRaw, socket, [wire.buffer]);
    expect(onData.mock.calls).toEqual([[routeId, sealed], [routeId, sealed]]);
    rig.link.closeRoute(routeId, "PEER_OFFLINE");
    socket.receiveRaw(wire);
    expect(onData).toHaveBeenCalledTimes(2);
    expect(rig.link.sendData(routeId, sealed)).toBe(false);
    expect(rig.link.state()).toBe("ready");
  });

  it.each([
    ["short", wire.slice(0, 17)], ["empty", wire.slice(0, 18)],
    ["version", Uint8Array.of(2, ...wire.slice(1))], ["kind", Uint8Array.of(1, 2, ...wire.slice(2))],
    ["oversized", new Uint8Array(18 + 65_536)],
  ] as const)("drops a %s frame and cleans up the route", (_, bytes) => {
    const onData = vi.fn();
    const rig = createRig({ onData });
    rig.link.start();
    const socket = reachReady(rig);
    socket.receive({ type: "route.incoming", routeId, from: rig.device.descriptor.deviceId, hs1: hs });
    expect(rig.link.acceptRoute(routeId, hs)).toBe(true);
    socket.receiveRaw(bytes);
    expect(onData).not.toHaveBeenCalled();
    expect(rig.link.state()).toBe("backoff");
    expect(rig.link.routes()).toEqual([]);
    expect(rig.assist.routeClosed).toHaveBeenCalledTimes(1);
  });

  it("rejects data before link.ready", () => {
    const rig = createRig();
    rig.link.start();
    rig.sockets.latest.open();
    rig.sockets.latest.receiveRaw(wire);
    expect(rig.link.state()).toBe("backoff");
  });

  it("contains transport and consumer errors without logging payloads", () => {
    const rig = createRig({ onData: () => { throw new Error("private bytes"); } });
    rig.link.start();
    const socket = reachReady(rig);
    socket.receive({ type: "route.incoming", routeId, from: rig.device.descriptor.deviceId, hs1: hs });
    expect(rig.link.acceptRoute(routeId, hs)).toBe(true);
    vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("private bytes"); });
    expect(rig.link.sendData(routeId, sealed)).toBe(false);
    socket.receiveRaw(wire);
    expect(rig.link.routes()).toEqual([]);
    expect(socket.framesOf("route.close")).toHaveLength(1);
    expect(rig.logs.join(" ")).not.toContain("private bytes");
    expect(rig.link.state()).toBe("ready");
  });
});

describe("linkUrl", () => {
  it("opens the device link when the platform exposes a read-only URL protocol", () => {
    // React Native's URL has a protocol getter but no setter.
    class ReadOnlyURL extends URL {
      override get protocol() { return super.protocol; }
    }
    const rig = createRig({ relayOrigin: "https://relay.test:8443" });
    vi.stubGlobal("URL", ReadOnlyURL);
    try {
      rig.link.start();
      expect(rig.sockets.count).toBe(1);
      expect(reachReady(rig).url).toBe("wss://relay.test:8443/v1/link");
      expect(rig.link.state()).toBe("ready");
    } finally {
      vi.unstubAllGlobals();
      rig.link.stop();
    }
  });
  it("maps the relay origin to the upgrade endpoint", () => {
    expect(linkUrl("https://relay.example")).toBe("wss://relay.example/v1/link");
    expect(linkUrl("http://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787/v1/link");
  });
});

describe("DeviceLink handshake guards", () => {
  it("drops a relay that upgrades the socket and then says nothing", () => {
    const rig = createRig();
    rig.link.start();
    const socket = rig.sockets.latest;
    socket.open();
    expect(rig.link.state()).toBe("authenticating");

    rig.clock.advance(LINK_HANDSHAKE_TIMEOUT_MS);

    expect(socket.closed).not.toBeNull();
    expect(rig.link.state()).toBe("backoff");
    expect(rig.clock.pendingDelay()).not.toBeNull();
  });

  it("refuses link.ready when no signature went out", () => {
    const rig = createRig();
    rig.link.start();
    const socket = rig.sockets.latest;
    socket.open();

    socket.receive({ type: "link.ready", serverTime: SERVER_TIME });

    expect(socket.closed?.code).toBe(1002);
    expect(rig.link.state()).not.toBe("ready");
  });

  it("never answers a link.pong", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const before = socket.sent.length;

    socket.receive({ type: "link.pong" });
    socket.receive({ type: "link.pong" });

    expect(socket.sent.length).toBe(before);
  });

  it("forwards route frames to the end-to-end hook", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const ROUTE_ID = encodeBase64Url(new Uint8Array(16).fill(1));
    const hs = encodeBase64Url(nodeCrypto.randomBytes(96));
    socket.receive({ type: "route.incoming", routeId: ROUTE_ID, from: rig.device.descriptor.deviceId, hs1: hs });
    socket.receive({ type: "route.credit", routeId: ROUTE_ID, bytes: 1024 });

    expect(rig.routeFrames.map((frame) => frame.type)).toEqual(["route.incoming", "route.credit"]);
  });

  it("reports pairing events and blocks on a route-level DEVICE_BLOCKED", () => {
    const rig = createRig();
    rig.link.start();
    const socket = reachReady(rig);
    const ROUTE_ID = encodeBase64Url(new Uint8Array(16).fill(2));
    socket.receive({ type: "pairing.event", pairingId: "AAECAwQFBgc", event: "joined" });
    expect(rig.pairing).toEqual([{ pairingId: "AAECAwQFBgc", event: "joined" }]);

    socket.receive({ type: "route.incoming", routeId: ROUTE_ID, from: rig.device.descriptor.deviceId, hs1: encodeBase64Url(nodeCrypto.randomBytes(96)) });
    socket.receive({ type: "route.close", routeId: ROUTE_ID, code: "DEVICE_BLOCKED" });

    expect(rig.link.state()).toBe("blocked");
    expect(rig.blocked.count).toBe(1);
    expect(rig.clock.pendingCount()).toBe(0);
  });
});

