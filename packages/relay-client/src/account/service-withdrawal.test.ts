import { describe, expect, it, vi } from "vitest";
import {
  BASE_TIME, FakeClock, FakeRelay, foreignEntry, genesisFor, identityFromDevice,
  TEST_ACCOUNT, TEST_EMAIL, TEST_ORIGIN, TEST_PASSWORD, testDevice,
} from "../../test/account-harness.js";
import { FakeSockets, flush, VirtualClock, type FakeSocket } from "../../test/link-harness.js";
import { initiateNoise, respondNoise, type NoiseCipher } from "../e2e/noise.js";
import { createNodeSigningPort } from "../node.js";
import { decodeBase64Url, encodeBase64Url } from "../protocol/encoding.js";
import { entryHash } from "../protocol/index.js";
import { canonicalJson } from "../protocol/jcs.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { toStoredIdentity } from "./identity.js";
import { DefaultAccountService } from "./service.js";
import { cryptoSecretProtector, emptyAccountDocument, memoryAccountStore } from "./store.js";

const self = testDevice(91, "Desktop");
const other = testDevice(101, "Other");
const local = self.descriptor.deviceId;
const peer = other.descriptor.deviceId;
const genesis = genesisFor(other);
const genesisHash = entryHash(genesis, nodeCrypto);
const add = foreignEntry(other.seed, {
  account: TEST_ACCOUNT, seq: 1, prev: genesisHash, at: BASE_TIME, signer: peer,
  kind: "device.add", body: { device: self.descriptor, vaultAccess: false, via: "pairing", pairingId: "AAECAwQFBgc" },
});
const login = { email: TEST_EMAIL, password: TEST_PASSWORD };
const online = { type: "presence.changed", deviceId: peer, online: true, sharing: true };
const bye = { type: "bye", reason: "sharing_disabled", withdrawalId: "test-1" };
const utf8 = new TextEncoder();
const text = new TextDecoder();
const binaries = (socket: FakeSocket) => socket.sent.filter((data): data is Uint8Array => typeof data !== "string");

function ready(sockets: FakeSockets) {
  const socket = sockets.latest;
  socket.open();
  socket.receive({ type: "link.challenge", nonce: encodeBase64Url(nodeCrypto.randomBytes(32)) });
  socket.receive({ type: "link.ready", serverTime: BASE_TIME });
  return socket;
}

async function rig(onWithdrawal?: (subject: string) => Promise<void>) {
  const clock = new FakeClock();
  const timers = new VirtualClock();
  const relay = new FakeRelay(clock);
  relay.records = [genesis, add].map((entry) => ({ entry, relayAppendedAt: BASE_TIME }));
  const sockets = new FakeSockets();
  const accepted = vi.fn();
  const store = memoryAccountStore({
    ...emptyAccountDocument(TEST_ORIGIN, BASE_TIME), identity: toStoredIdentity(identityFromDevice(self)),
    controlGrants: [{
      accountId: TEST_ACCOUNT, genesisHash, localDeviceId: local, hostId: "host_test", deviceId: peer,
      signPub: other.descriptor.signPub, noisePub: other.descriptor.noisePub,
    }],
  });
  const service = new DefaultAccountService({
    relayOrigin: TEST_ORIGIN, store, crypto: nodeCrypto, signing: createNodeSigningPort(),
    protector: cryptoSecretProtector(nodeCrypto, new Uint8Array(32)), platform: "test", hostId: self.descriptor.hostId,
    fetch: relay.fetch, now: clock.now, sockets: sockets.factory, timers, random: () => 0.5,
    acceptRelay: accepted, ...(onWithdrawal ? { onWithdrawal } : {}),
  });
  await service.signIn(login);
  const socket = ready(sockets);
  await service.setSharing(true);
  await vi.waitFor(() => expect(service.getSnapshot().relayHostReady).toBe(true));
  return { service, timers, sockets, socket, accepted, store, relay };
}

type Rig = Awaited<ReturnType<typeof rig>>;
function prologue(routeId: string, inbound: boolean) {
  return utf8.encode(canonicalJson({ protocol: "pi-relay.e2e.v1", account: TEST_ACCOUNT, routeId,
    initiator: inbound ? peer : local, responder: inbound ? local : peer }));
}

function wire(socket: FakeSocket, routeId: string, cipher: NoiseCipher) {
  return {
    send(body: object, type = 0x10) {
      const sealed = cipher.seal(Uint8Array.of(type, ...utf8.encode(JSON.stringify(body))));
      socket.receiveRaw(Uint8Array.of(1, 1, ...decodeBase64Url(routeId)!, ...sealed));
    },
    read() {
      const plain = cipher.open(binaries(socket).at(-1)!.subarray(18));
      expect(plain[0]).toBe(0x10);
      return JSON.parse(text.decode(plain.subarray(1)));
    },
  };
}

async function incoming({ socket, service }: Rig, purpose: "withdrawal" | "racp", inner = purpose) {
  const routeId = encodeBase64Url(nodeCrypto.randomBytes(16));
  const body = { v: 1, purpose: inner, client: { version: "1" }, ledger: service.getSnapshot().head };
  const noise = initiateNoise(nodeCrypto, other.seed, nodeCrypto.x25519PublicKey(self.seed), prologue(routeId, true),
    utf8.encode(JSON.stringify(body)));
  socket.receive({ type: "route.incoming", routeId, purpose, from: peer, hs1: encodeBase64Url(noise.hs1) });
  await flush();
  const accept = socket.framesOf("route.accept").find((item) => item.routeId === routeId);
  if (purpose !== inner) {
    expect(accept).toBeUndefined();
    expect(socket.framesOf("route.reject").at(-1)?.routeId).toBe(routeId);
    return;
  }
  expect(accept).toBeDefined();
  const { cipher, payload } = noise.finish(decodeBase64Url(accept!.hs2)!);
  expect(JSON.parse(text.decode(payload)).purpose).toBe(purpose);
  return wire(socket, routeId, cipher);
}

async function answer(socket: FakeSocket, purpose: "racp" | "withdrawal") {
  const open = socket.framesOf("route.open").at(-1)!;
  expect(open).toMatchObject({ to: peer, purpose });
  const noise = respondNoise(nodeCrypto, other.seed, prologue(open.routeId, false), decodeBase64Url(open.hs1)!);
  expect(JSON.parse(text.decode(noise.payload)).purpose).toBe(purpose);
  const { hs2, cipher } = noise.finish(noise.payload);
  socket.receive({ type: "route.accept", routeId: open.routeId, hs2: encodeBase64Url(hs2) });
  await flush();
  return wire(socket, open.routeId, cipher);
}

describe("T-RC-17: authenticated consent withdrawal", () => {
  it("waits for durable cancellation and deduplicates a retry across route types", async () => {
    let release!: () => void;
    const cancel = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const r = await rig(cancel);
    const first = (await incoming(r, "racp"))!;
    first.send(bye);
    await flush();
    expect(cancel).toHaveBeenCalledWith(`relay:${TEST_ACCOUNT}:${peer}`);
    expect(binaries(r.socket)).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(binaries(r.socket)).toHaveLength(1));
    expect(first.read()).toEqual({ type: "bye.ack", withdrawalId: bye.withdrawalId });
    const second = (await incoming(r, "withdrawal"))!;
    second.send(bye);
    await vi.waitFor(() => expect(binaries(r.socket)).toHaveLength(2));
    expect(second.read()).toEqual({ type: "bye.ack", withdrawalId: bye.withdrawalId });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(r.accepted).toHaveBeenCalledTimes(1);
    await r.service.dispose();
  });

  for (const purpose of ["racp", "withdrawal"] as const) {
    it.each(["missing", "failed", "write failed"])(`does not acknowledge a %s cancellation on ${purpose}`, async (mode) => {
      const cancel = vi.fn(async () => {});
      if (mode === "failed") cancel.mockRejectedValueOnce(new Error("not cancelled"));
      const r = await rig(mode === "missing" ? undefined : cancel);
      const route = (await incoming(r, purpose))!;
      if (mode === "write failed") vi.spyOn(r.store, "write").mockRejectedValueOnce(new Error("not persisted"));
      route.send(bye);
      await vi.waitFor(() => expect(r.socket.framesOf("route.close")).toHaveLength(1));
      expect(binaries(r.socket)).toHaveLength(0);
      if (mode !== "missing") {
        const retry = (await incoming(r, purpose))!;
        retry.send(bye);
        await vi.waitFor(() => expect(binaries(r.socket)).toHaveLength(1));
        expect(retry.read()).toEqual({ type: "bye.ack", withdrawalId: bye.withdrawalId });
        expect(cancel).toHaveBeenCalledTimes(2);
      }
      await r.service.dispose();
    });
  }

  it("binds the Noise purpose, rejects RACP on dedicated routes and expires silent senders", async () => {
    const cancel = vi.fn(async () => {});
    const r = await rig(cancel);
    await incoming(r, "withdrawal", "racp");
    await incoming(r, "racp", "withdrawal");
    (await incoming(r, "withdrawal"))!.send({ method: "initialize" }, 2);
    expect(r.socket.framesOf("route.close")).toHaveLength(1);
    await incoming(r, "withdrawal");
    expect(r.service.connectionPaths.snapshot().size).toBe(0);
    r.timers.advance(10_000);
    expect(r.socket.framesOf("route.close")).toHaveLength(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(r.accepted).not.toHaveBeenCalled();
    await r.service.dispose();
  });

  it("never infers consent withdrawal from controller sharing or disconnection", async () => {
    const cancel = vi.fn(async () => {});
    const r = await rig(cancel);
    r.socket.receive(online);
    r.socket.receive({ ...online, sharing: false });
    r.socket.receive({ ...online, online: false });
    r.socket.drop();
    await flush();
    expect(cancel).not.toHaveBeenCalled();
    await r.service.dispose();
  });

  it("backs off on a rejected handshake and retains the same bye after a mismatched ACK", async () => {
    const { socket, service, timers } = await rig();
    await service.setSharing(false);
    socket.receive(online);
    await flush();
    const opens = () => socket.framesOf("route.open");
    for (const delay of [1000, 2000]) {
      const count = opens().length;
      socket.receive({ type: "route.reject", routeId: opens().at(-1)!.routeId, code: "PEER_OFFLINE" });
      await flush();
      timers.advance(delay - 1);
      await flush();
      expect(opens()).toHaveLength(count);
      timers.advance(1);
      await flush();
      expect(opens()).toHaveLength(count + 1);
    }
    const first = await answer(socket, "withdrawal");
    const sent = first.read();
    first.send({ type: "bye.ack", withdrawalId: "wrong" });
    await flush();
    timers.advance(3999);
    await flush();
    expect(opens()).toHaveLength(3);
    timers.advance(1);
    await flush();
    const next = await answer(socket, "withdrawal");
    expect(next.read()).toEqual(sent);
    await service.dispose();
    expect(timers.pendingCount()).toBe(0);
  });

  it("replays a timed-out bye before returning the next ordinary transport", async () => {
    const { service, timers, socket } = await rig();
    socket.receive(online);
    const dial = service.transportFactory(peer);
    const first = dial();
    const host = await answer(socket, "racp");
    await first;
    const disabling = service.setSharing(false);
    await vi.waitFor(() => expect(binaries(socket)).toHaveLength(1));
    const sent = host.read();
    expect(sent).toMatchObject({ type: "bye", reason: "sharing_disabled" });
    timers.advance(10_000);
    await disabling;
    await service.setSharing(true);
    const connected = vi.fn();
    const again = dial().then(connected);
    const retry = await answer(socket, "racp");
    await vi.waitFor(() => expect(binaries(socket)).toHaveLength(2));
    expect(retry.read()).toEqual(sent);
    expect(connected).not.toHaveBeenCalled();
    retry.send({ type: "bye.ack", withdrawalId: sent.withdrawalId });
    await again;
    expect(connected).toHaveBeenCalledOnce();
    await service.dispose();
    expect(timers.pendingCount()).toBe(0);
  });

  it("keeps a signed-out bye scoped to the previous account and invalidates its retained factory", async () => {
    const { service, socket, relay, sockets, timers } = await rig();
    const dial = service.transportFactory(peer);
    relay.accountId = encodeBase64Url(new Uint8Array(16).fill(2));
    await service.signIn({ ...login, email: "other@example.test" });
    expect(socket.framesOf("presence.set").at(-1)).toMatchObject({ signedOut: true, sharing: false });
    await expect(dial()).rejects.toMatchObject({ code: "PEER_OFFLINE" });
    expect(service.getSnapshot().relayHostReady).toBe(false);
    relay.accountId = TEST_ACCOUNT;
    await service.signIn(login);
    const original = ready(sockets);
    original.receive(online);
    await vi.waitFor(() => expect(original.framesOf("route.open")).toHaveLength(1));
    const retry = await answer(original, "withdrawal");
    expect(retry.read()).toMatchObject({ type: "bye", reason: "signed_out" });
    await service.dispose();
    expect(timers.pendingCount()).toBe(0);
  });

  it("retries after reconnect with sharing off, then signs out and redelivers after login", async () => {
    const { service, socket, timers, sockets } = await rig();
    await service.setSharing(false);
    socket.drop();
    timers.advance(1000);
    const next = ready(sockets);
    next.receive(online);
    await vi.waitFor(() => expect(next.framesOf("route.open")).toHaveLength(1));
    const host = await answer(next, "withdrawal");
    await vi.waitFor(() => expect(binaries(next)).toHaveLength(1));
    const sent = host.read();
    expect(sent.reason).toBe("sharing_disabled");
    host.send({ type: "bye.ack", withdrawalId: sent.withdrawalId });
    await vi.waitFor(() => expect(next.framesOf("route.close")).toHaveLength(1));
    expect(service.connectionPaths.snapshot().size).toBe(0);
    await service.signOut();
    expect(next.framesOf("presence.set").at(-1)).toMatchObject({ signedOut: true, sharing: false });
    await service.signIn(login);
    const after = ready(sockets);
    after.receive(online);
    await vi.waitFor(() => expect(after.framesOf("route.open")).toHaveLength(1));
    const signedOut = await answer(after, "withdrawal");
    await vi.waitFor(() => expect(binaries(after)).toHaveLength(1));
    expect(signedOut.read()).toMatchObject({ type: "bye", reason: "signed_out" });
    await service.dispose();
    expect(timers.pendingCount()).toBe(0);
  });
});
