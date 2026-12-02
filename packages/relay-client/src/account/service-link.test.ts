import type { LedgerEntry } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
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
  TEST_ACCOUNT,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  testDevice,
} from "../../test/account-harness.js";
import { cryptoSecretProtector, emptyAccountDocument, memoryAccountStore } from "./store.js";
import { type DeviceIdentity, toStoredIdentity } from "./identity.js";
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
    prev: entryHash(genesis),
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

function createRig(): Rig {
  const clock = new FakeClock();
  const timers = new VirtualClock();
  const relay = new FakeRelay(clock);
  const sockets = new FakeSockets();
  const self = testDevice(SELF_SEED, "Test Desktop");
  const other = testDevice(OTHER_SEED, "Other device");
  const store = memoryAccountStore({
    ...emptyAccountDocument(TEST_ORIGIN, BASE_TIME),
    identity: toStoredIdentity({ ...identityOf(self) }),
  });
  const service = new DefaultAccountService({
    relayOrigin: TEST_ORIGIN,
    store,
    protector: cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index)),
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: "test",
    hostId: "host_test",
    deviceLabel: "Test Desktop",
    fetch: relay.fetch,
    now: clock.now,
    sockets: sockets.factory,
    timers,
    random: () => 0.5,
  });
  return { service, relay, clock, timers, sockets, self, other };
}

function identityOf(device: ReturnType<typeof testDevice>): DeviceIdentity {
  return {
    deviceId: device.descriptor.deviceId,
    signSeed: device.seed,
    signPub: device.signPub,
    noiseSecret: device.seed,
    noisePub: device.signPub,
    wrapSecret: device.seed,
    wrapPub: device.signPub,
    hostId: device.descriptor.hostId,
    platform: device.descriptor.platform,
    label: device.descriptor.label,
    createdAt: device.descriptor.createdAt,
  };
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
