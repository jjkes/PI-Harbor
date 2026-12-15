import type { LedgerEntry } from "@pi-harbor/shared/relay";
import { describe, expect, it, vi } from "vitest";
import { initiateNoise } from "../e2e/noise.js";
import { canonicalJson } from "../protocol/jcs.js";
import {
  entryHash,
  type LedgerRecord,
} from "../protocol/index.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { createNodeSigningPort } from "../node.js";
import {
  BASE_TIME,
  FakeClock,
  FakeRelay,
  foreignEntry,
  genesisFor,
  identityFromDevice,
  TEST_ACCOUNT,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  testDevice,
} from "../../test/account-harness.js";
import { cryptoSecretProtector, emptyAccountDocument, memoryAccountStore } from "./store.js";
import { toStoredIdentity } from "./identity.js";
import { DefaultAccountService } from "./service.js";
import { FakeSockets, VirtualClock } from "../../test/link-harness.js";
import { encodeBase64Url } from "../protocol/encoding.js";

/*
 * The service's ownership of the device link (detailed design §3.10, §3.13):
 * it starts once tokens exist, feeds presence into the snapshot, reports a
 * blocked device as `removed`, and lets go of the socket on sign-out.
 */

const SELF_SEED = 91;
const OTHER_SEED = 101;

interface Rig {
  service: DefaultAccountService;
  relay: FakeRelay;
  clock: FakeClock;
  timers: VirtualClock;
  sockets: FakeSockets;
  self: ReturnType<typeof testDevice>;
  other: ReturnType<typeof testDevice>;
}

function chainAddingSelf(self: ReturnType<typeof testDevice>, other: ReturnType<typeof testDevice>): LedgerEntry[] {
  const genesis = genesisFor(other);
  const add = foreignEntry(other.seed, {
    account: TEST_ACCOUNT,
    seq: 1,
    prev: entryHash(genesis, nodeCrypto),
    at: BASE_TIME,
    signer: other.descriptor.deviceId,
    kind: "device.add",
    body: { device: self.descriptor, vaultAccess: false, via: "pairing", pairingId: "AAECAwQFBgc" },
  });
  return [genesis, add];
}

function records(entries: LedgerEntry[]): LedgerRecord[] {
  return entries.map((entry) => ({ entry, relayAppendedAt: BASE_TIME }));
}

describe("Host control admission on the device link", () => {
  const routeId = "AAAAAAAAAAAAAAAAAAAAAA";
  const hs1 = encodeBase64Url(nodeCrypto.randomBytes(96));

  function request(rig: Rig, secret = rig.other.seed, head = rig.service.getSnapshot().head) {
    const utf8 = new TextEncoder();
    const from = rig.other.descriptor.deviceId;
    const prologue = canonicalJson({ protocol: "pi-relay.e2e.v1", account: TEST_ACCOUNT,
      initiator: from, responder: rig.self.descriptor.deviceId, routeId });
    const body = JSON.stringify({ v: 1, purpose: "racp", ledger: head, client: { version: "1" } });
    const noise = initiateNoise(nodeCrypto, secret, nodeCrypto.x25519PublicKey(rig.self.seed),
      utf8.encode(prologue), utf8.encode(body));
    return { type: "route.incoming", routeId, from, hs1: encodeBase64Url(noise.hs1), purpose: "racp" };
  }

  async function ready(granted: boolean, sharing: () => boolean) {
    const rig = createRig({ granted, sharing });
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    reachReady(rig);
    const incoming = { type: "route.incoming", routeId, from: rig.other.descriptor.deviceId, hs1 };
    return { service: rig.service, socket: rig.sockets.latest, incoming, rig };
  }

  it("publishes controller consent on trust and changes without admitting inbound control", async () => {
    let sharing = true;
    const rig = createRig({ granted: true, phone: true, sharing: () => sharing });
    const { service, relay, self, other, sockets } = rig;
    relay.records = records([genesisFor(other)]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    reachReady(rig);
    const socket = sockets.latest;
    const advertised = () => socket.framesOf("presence.set").at(-1)?.sharing;
    expect(service.getSnapshot()).toMatchObject({ state: "pendingPairing", sharingEnabled: false });
    expect(advertised()).toBe(false);
    relay.records = records(chainAddingSelf(self, other));
    await service.refreshControlAuthorization();
    expect(service.getSnapshot()).toMatchObject({ state: "trusted", sharingEnabled: true });
    expect(advertised()).toBe(true);
    expect(service.canControlThisHost(other.descriptor.deviceId)).toBe(false);
    await expect(service.setSharing(true)).rejects.toThrow();
    socket.receive({ type: "route.incoming", routeId, from: other.descriptor.deviceId, hs1 });
    expect(socket.framesOf("route.reject")).toEqual([{ type: "route.reject", routeId, code: "PEER_UNTRUSTED" }]);
    sharing = false;
    service.refreshSharing();
    expect(advertised()).toBe(false);
    sharing = true;
    service.refreshSharing();
    expect(advertised()).toBe(true);
    expect(sockets.count).toBe(1);
    socket.receive({ type: "error", code: "DEVICE_BLOCKED", message: "removed" });
    expect(service.getSnapshot().sharingEnabled).toBe(false);
    await service.signOut();
    expect(service.getSnapshot().sharingEnabled).toBe(false);
  });

  it("rejects a trusted peer without local consent and never accepts withdrawal as RACP", async () => {
    const { service, socket, incoming } = await ready(false, () => true);
    expect(service.trust()?.devices.has(incoming.from)).toBe(true);
    socket.receive(incoming);
    expect(socket.framesOf("route.reject")).toEqual([{ type: "route.reject", routeId, code: "PEER_UNTRUSTED" }]);
    socket.receive({ ...incoming, purpose: "withdrawal" });
    await vi.waitFor(() => expect(socket.framesOf("route.reject")).toHaveLength(2));
    expect(socket.framesOf("route.accept")).toHaveLength(0);
    expect(socket.closed).toBeNull();
    await service.signOut();
  });

  it("checks live sharing, waits for local authentication and rejects a removed controller", async () => {
    let sharing = false;
    const { service, socket, incoming, rig } = await ready(true, () => sharing);
    expect(service.canControlThisHost(incoming.from)).toBe(true);
    socket.receive(incoming);
    expect(socket.framesOf("route.reject")[0]?.code).toBe("PEER_NOT_SHARING");
    sharing = true;
    await vi.waitFor(() => expect(service.getSnapshot().relayHostReady).toBe(true));
    socket.receive(request(rig));
    socket.receive({ type: "route.accept", routeId, hs2: hs1 });
    expect(socket.framesOf("route.reject")).toHaveLength(1);
    expect(socket.framesOf("route.accept")).toHaveLength(0);
    expect(service.connectionPaths.snapshot().size).toBe(0);
    await vi.waitFor(() => expect(socket.framesOf("route.accept")).toHaveLength(1));
    expect(service.connectionPaths.snapshot().size).toBe(1);
    await service.removeDevice(incoming.from);
    expect(socket.framesOf("route.close")[0]).toMatchObject({ routeId, code: "PEER_UNTRUSTED" });
    expect(service.connectionPaths.snapshot().size).toBe(0);
    socket.receive(incoming);
    expect(socket.framesOf("route.reject")[1]?.code).toBe("PEER_UNTRUSTED");
    expect(socket.closed).toBeNull();
    await service.signOut();
  });

  it("requires a fresh ledger and authenticates the granted device instead of trusting from", async () => {
    const { rig, service, socket } = await ready(true, () => true);
    expect(service.getSnapshot().relayHostReady).toBe(false);
    socket.receive(request(rig));
    await vi.waitFor(() => expect(socket.framesOf("route.reject")[0]?.code).toBe("PEER_NOT_SHARING"));
    await vi.waitFor(() => expect(service.getSnapshot().relayHostReady).toBe(true));
    socket.receive(request(rig, testDevice(170, "Unrelated").seed));
    await vi.waitFor(() => expect(socket.framesOf("route.reject")[1]?.code).toBe("PEER_UNTRUSTED"));
    socket.receive(request(rig, rig.other.seed, { seq: 2, headHash: encodeBase64Url(new Uint8Array(32)) }));
    await vi.waitFor(() => expect(socket.framesOf("route.reject")[2]?.code).toBe("LEDGER_STALE"));
    socket.receive(request(rig, rig.other.seed, { seq: 0, headHash: encodeBase64Url(new Uint8Array(32)) }));
    await vi.waitFor(() => expect(service.getSnapshot().disabledReason).toBe("ledger_fork"));
    expect(socket.framesOf("route.accept")).toHaveLength(0);
    await service.dispose();
  });

  it("refuses non-host, offline and non-sharing peers without opening a route", async () => {
    const { service, socket, incoming } = await ready(true, () => true);
    const dial = service.transportFactory(incoming.from);
    await expect(service.transportFactory("unknown")()).rejects.toMatchObject({ code: "PEER_UNTRUSTED" });
    await expect(dial()).rejects.toMatchObject({ code: "PEER_OFFLINE" });
    socket.receive({ type: "presence.changed", deviceId: incoming.from, online: true, sharing: false });
    await expect(dial()).rejects.toMatchObject({ code: "PEER_NOT_SHARING" });
    expect(socket.framesOf("route.open")).toHaveLength(0);
    await service.signOut();
    await expect(dial()).rejects.toMatchObject({ code: "PEER_OFFLINE" });
  });

  it("drops a pending handshake on sign-out", async () => {
    const { service, socket, incoming } = await ready(true, () => true);
    socket.receive(incoming);
    expect(socket.framesOf("route.reject")).toHaveLength(0);
    await service.signOut();
    expect(socket.closed).not.toBeNull();
    expect(service.canControlThisHost(incoming.from)).toBe(false);
    expect(service.connectionPaths.snapshot().size).toBe(0);
  });
  it("requires a trusted Host and never enables sharing just because a grant exists", async () => {
    const rig = createRig({ granted: true });
    const { service, relay, self, other, sockets, timers } = rig;
    await expect(service.setSharing(true)).rejects.toThrow();
    relay.records = records([genesisFor(other)]);
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    await expect(service.setSharing(true)).rejects.toThrow();
    relay.records = records(chainAddingSelf(self, other));
    await service.refreshControlAuthorization();
    reachReady(rig);
    expect(service.canControlThisHost(other.descriptor.deviceId)).toBe(true);
    expect(service.getSnapshot().sharingEnabled).toBe(false);
    await service.setSharing(true);
    expect(sockets.latest.framesOf("presence.set").at(-1)?.sharing).toBe(true);
    expect(service.getSnapshot().devicePresence?.get(self.descriptor.deviceId)?.sharing).toBe(true);
    sockets.latest.drop();
    expect(service.getSnapshot()).toMatchObject({ sharingEnabled: true, relayReachable: false });
    timers.advance(1_000);
    reachReady(rig);
    const socket = sockets.latest;
    expect(socket.framesOf("presence.set").at(-1)?.sharing).toBe(true);
    socket.receive({ type: "route.incoming", routeId, from: other.descriptor.deviceId, hs1 });
    expect(socket.framesOf("route.reject")).toHaveLength(0);
    await service.setSharing(false);
    expect(socket.framesOf("route.reject")).toEqual([{ type: "route.reject", routeId, code: "PEER_NOT_SHARING" }]);
    expect(socket.framesOf("presence.set").at(-1)?.sharing).toBe(false);
    expect(service.canControlThisHost(other.descriptor.deviceId)).toBe(true);
    await service.setSharing(true);
    await service.signOut();
    await service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(service.getSnapshot().sharingEnabled).toBe(false);
    await service.dispose();
  });

  it("does not turn sharing into a grant and stops on loss of trust", async () => {
    const rig = createRig();
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    reachReady(rig);
    await rig.service.setSharing(true);
    const socket = rig.sockets.latest;
    socket.receive({ type: "route.incoming", routeId, from: rig.other.descriptor.deviceId, hs1 });
    expect(socket.framesOf("route.reject")[0]?.code).toBe("PEER_UNTRUSTED");
    socket.receive({ type: "error", code: "DEVICE_BLOCKED", message: "removed by another device" });
    expect(rig.service.getSnapshot().sharingEnabled).toBe(false);
    await expect(rig.service.setSharing(true)).rejects.toThrow();
    await rig.service.dispose();
  });
});

function createRig(options: { granted: boolean; phone?: boolean; sharing?: () => boolean } = { granted: false }): Rig {
  const clock = new FakeClock();
  const timers = new VirtualClock();
  const relay = new FakeRelay(clock);
  const sockets = new FakeSockets();
  const device = testDevice(SELF_SEED, options.phone ? "Test Phone" : "Test Desktop");
  const identity = identityFromDevice(device);
  const self = options.phone
    ? { ...device, descriptor: { ...device.descriptor, hostId: null, wrapPub: null } }
    : device;
  const other = testDevice(OTHER_SEED, "Other device");
  const { deviceId, signPub, noisePub } = other.descriptor;
  const store = memoryAccountStore({
    ...emptyAccountDocument(TEST_ORIGIN, BASE_TIME),
    identity: toStoredIdentity(options.phone ? { ...identity, hostId: null, wrapPub: null, wrapSecret: null } : identity),
    controlGrants: options.granted ? [{
      accountId: TEST_ACCOUNT, genesisHash: entryHash(genesisFor(other), nodeCrypto),
      localDeviceId: self.descriptor.deviceId, hostId: "host_test", deviceId, signPub, noisePub,
    }] : [],
  });
  const service = new DefaultAccountService({
    acceptRelay: () => {},
    ...(options.sharing ? { sharing: options.sharing } : {}),
    relayOrigin: TEST_ORIGIN,
    store,
    protector: cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index)),
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: "test",
    identityMode: options.phone ? "controlOnly" : "full",
    hostId: self.descriptor.hostId,
    deviceLabel: self.descriptor.label,
    fetch: relay.fetch,
    now: clock.now,
    sockets: sockets.factory,
    timers,
    random: () => 0.5,
  });
  return { service, relay, clock, timers, sockets, self, other };
}

/** Open the link and take it to `ready`. */
function reachReady(rig: Rig): void {
  const socket = rig.sockets.latest;
  socket.open();
  socket.receive({ type: "link.challenge", nonce: encodeBase64Url(nodeCrypto.randomBytes(32)) });
  socket.receive({ type: "link.ready", serverTime: BASE_TIME });
}

describe("AccountService owns the device link", () => {
  it("starts the link after sign-in and stops it on sign-out", async () => {
    const rig = createRig();
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));

    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });

    expect(rig.sockets.count).toBe(1);
    expect(rig.sockets.latest.url).toBe("wss://relay.test/v1/link");
    expect(rig.service.getSnapshot().state).toBe("trusted");
    expect(rig.service.connectionPaths.snapshot().size).toBe(0);

    const socket = rig.sockets.latest;
    await rig.service.signOut();

    expect(socket.closed).not.toBeNull();
    expect(rig.service.getSnapshot().state).toBe("signedOut");
    expect(rig.service.connectionPaths.snapshot().size).toBe(0);
  });

  it("reports presence through the snapshot hosts", async () => {
    const rig = createRig();
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(rig.service.getSnapshot().hosts).toHaveLength(1);
    expect(rig.service.getSnapshot().hosts[0]?.online).toBe(false);

    reachReady(rig);
    rig.sockets.latest.receive({
      type: "presence.changed",
      deviceId: rig.other.descriptor.deviceId,
      online: true,
      sharing: true,
    });

    expect(rig.service.getSnapshot().hosts[0]?.online).toBe(true);
  });

  it("publishes only trusted live device hints and clears them on disconnect and sign-out", async () => {
    const rig = createRig();
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    const { deviceId } = rig.other.descriptor;
    const updates: ReturnType<DefaultAccountService["getSnapshot"]>[] = [];
    rig.service.onChange((snapshot) => updates.push(snapshot));
    expect(rig.service.getSnapshot().relayReachable).toBeNull();
    reachReady(rig);
    const socket = rig.sockets.latest;
    const presence = { type: "presence.changed", deviceId, online: true, sharing: true };
    socket.receive({ ...presence, deviceId: testDevice(117, "Unknown").descriptor.deviceId });
    expect(rig.service.getSnapshot().devicePresence?.size).toBe(1);
    socket.receive(presence);
    const ready = updates.at(-1);
    expect(ready?.relayReachable).toBe(true);
    expect(ready?.devicePresence?.get(rig.self.descriptor.deviceId)).toEqual({ online: true, sharing: false });
    expect(ready?.devicePresence?.get(deviceId)).toEqual({ online: true, sharing: true });
    socket.receive({ ...presence, signedOut: true });
    expect(rig.service.getSnapshot().devicePresence?.has(deviceId)).toBe(false);
    socket.receive(presence);
    socket.drop();
    expect(updates.at(-1)?.relayReachable).toBe(false);
    expect(updates.at(-1)?.devicePresence?.size).toBe(0);
    expect(ready?.devicePresence?.get(deviceId)?.sharing).toBe(true);

    rig.timers.advance(1_000);
    reachReady(rig);
    expect(rig.service.getSnapshot().devicePresence?.has(deviceId)).toBe(false);
    rig.sockets.latest.receive(presence);
    await rig.service.signOut();
    expect(rig.service.getSnapshot().devicePresence?.size).toBe(0);
    expect(rig.service.getSnapshot().relayReachable).toBeNull();
  });

  it("becomes removed when the relay blocks this device, and never reconnects", async () => {
    const rig = createRig();
    rig.relay.records = records(chainAddingSelf(rig.self, rig.other));
    await rig.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    reachReady(rig);

    rig.sockets.latest.receive({ type: "error", code: "DEVICE_BLOCKED", message: "removed by another device" });

    expect(rig.service.getSnapshot().state).toBe("removed");
    rig.timers.advance(10 * 60_000);
    expect(rig.sockets.count).toBe(1);
  });
});
