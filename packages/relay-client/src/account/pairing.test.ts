import { type DeviceDescriptor, type PairingStatus } from "@pi-harbor/shared/relay";
import { beforeEach, describe, expect, it } from "vitest";
import { encodeBase64Url } from "../protocol/encoding.js";
import { fingerprintOf } from "../protocol/ids.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { createDeviceIdentity, descriptorOf, fromStoredIdentity, toStoredIdentity } from "./identity.js";
import { PairingController, type PairingTransport } from "./pairing.js";

const START = Date.parse("2026-12-01T00:00:00.000Z");
const TTL_MS = 5 * 60 * 1000;

/** An account id is 16 base64url bytes (`AccountIdSchema`); both devices share it. */
const ACCOUNT = encodeBase64Url(new Uint8Array(16).fill(7));

function descriptor(deviceId: string, label: string): DeviceDescriptor {
  return {
    deviceId,
    label,
    platform: "desktop",
    signPub: encodeBase64Url(nodeCrypto.randomBytes(32)),
    noisePub: encodeBase64Url(nodeCrypto.randomBytes(32)),
    wrapPub: encodeBase64Url(nodeCrypto.randomBytes(32)),
    hostId: null,
    createdAt: new Date(START).toISOString(),
  };
}

/**
 * An in-memory relay mailbox holding exactly what §2.7 stores: the id, the two
 * messages and the state. It cannot check a MAC, which is the point.
 */
class FakeRelay implements PairingTransport {
  readonly mailboxes = new Map<
    string,
    {
      state: "created" | "joined" | "accepted" | "closed" | "expired";
      expiresAt: string;
      join?: { descriptor: DeviceDescriptor; mac1: string };
      accept?: { genesisHash: string; headHash: string; mac2: string };
    }
  >();
  readonly closed: string[] = [];
  now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async createPairing({ pairingId }: { pairingId: string }): Promise<PairingStatus> {
    if (this.mailboxes.has(pairingId)) throw expiredError();
    const expiresAt = new Date(this.now() + TTL_MS).toISOString();
    this.mailboxes.set(pairingId, { state: "created", expiresAt });
    return this.status(pairingId);
  }

  async joinPairing(
    pairingId: string,
    join: { descriptor: DeviceDescriptor; mac1: string },
  ): Promise<PairingStatus> {
    const mailbox = this.mailboxes.get(pairingId);
    if (mailbox === undefined || mailbox.state !== "created") throw expiredError();
    mailbox.join = join;
    mailbox.state = "joined";
    return this.status(pairingId);
  }

  async acceptPairing(
    pairingId: string,
    accept: { genesisHash: string; headHash: string; mac2: string },
  ): Promise<PairingStatus> {
    const mailbox = this.mailboxes.get(pairingId);
    if (mailbox === undefined || mailbox.state !== "joined") throw expiredError();
    mailbox.accept = accept;
    mailbox.state = "accepted";
    return this.status(pairingId);
  }

  async pairingStatus(pairingId: string): Promise<PairingStatus> {
    if (!this.mailboxes.has(pairingId)) throw expiredError();
    return this.status(pairingId);
  }

  async closePairing(pairingId: string): Promise<PairingStatus> {
    const mailbox = this.mailboxes.get(pairingId);
    if (mailbox === undefined) throw expiredError();
    mailbox.state = "closed";
    this.closed.push(pairingId);
    return this.status(pairingId);
  }

  status(pairingId: string): PairingStatus {
    const mailbox = this.mailboxes.get(pairingId);
    if (mailbox === undefined) throw expiredError();
    return {
      pairingId,
      state: mailbox.state,
      expiresAt: mailbox.expiresAt,
      ...(mailbox.join === undefined ? {} : { join: mailbox.join }),
      ...(mailbox.accept === undefined ? {} : { accept: mailbox.accept }),
    };
  }
}

function expiredError(): Error {
  const error = new Error("this pairing mailbox is not open");
  error.name = "RelayError";
  return error;
}

interface Device {
  readonly controller: PairingController;
  readonly descriptor: DeviceDescriptor;
}

describe("pairing controller", () => {
  let clock: number;
  let relay: FakeRelay;
  let admitted: Array<{ descriptor: DeviceDescriptor; pairingId: string; vaultAccess: boolean }>;
  let confirmResult: boolean;
  let confirmedWith: Array<{ genesisHash: string; headHash: string; deviceId: string }>;

  beforeEach(() => {
    clock = START;
    relay = new FakeRelay(() => clock);
    admitted = [];
    confirmResult = true;
    confirmedWith = [];
  });

  function device(_ignoredAccount: string, rawDeviceId: string, label: string, identity?: DeviceDescriptor): Device {
    // Every device in these tests is on the same account: the MAC binds it.
    const account = ACCOUNT;
    // A device id is 26 Crockford characters (§3.4); the readable ids in the
    // tests are padded so the shared schema accepts them.
    const deviceId = rawDeviceId.padEnd(26, "0");
    const own = identity ?? descriptor(deviceId, label);
    const controller = new PairingController({
      client: relay,
      crypto: nodeCrypto,
      now: () => clock,
      accountId: () => account,
      selfDeviceId: () => deviceId,
      selfDescriptor: () => own,
      admitDevice: async (input) => {
        admitted.push(input);
        return { genesisHash: genesisOf(1), headHash: genesisOf(2) };
      },
      confirmChain: async (input) => {
        confirmedWith.push(input);
        return confirmResult;
      },
      onChange: () => undefined,
    });
    return { controller, descriptor: own };
  }

  function genesisOf(fill: number): string {
    return encodeBase64Url(new Uint8Array(32).fill(fill));
  }

  async function paired(identity?: DeviceDescriptor): Promise<{ creator: Device; joiner: Device }> {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    const joiner = device("acc-1", identity?.deviceId ?? "p0qr8stv9wx", "phone", identity);
    const { code } = await creator.controller.create();
    await joiner.controller.join(code);
    const snapshot = await creator.controller.sync();
    expect(snapshot?.state).toBe("confirming");
    return { creator, joiner };
  }

  it("mints a code whose mailbox the other device derives and joins", async () => {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    const joiner = device("acc-1", "p0qr8stv9wx", "phone");

    const { pairingId, code, expiresAt } = await creator.controller.create();
    expect(code.replace(/-/g, "")).toHaveLength(20);
    expect(expiresAt).toBe(new Date(START + TTL_MS).toISOString());
    expect(creator.controller.getSnapshot()).toMatchObject({ role: "creator", state: "created" });

    await joiner.controller.join(code);
    expect(relay.status(pairingId).state).toBe("joined");
    expect(joiner.controller.getSnapshot()).toMatchObject({ role: "joiner", state: "waitingAccept" });

    const snapshot = await creator.controller.sync();
    expect(snapshot?.state).toBe("confirming");
    expect(snapshot?.join?.descriptor.deviceId).toBe(joiner.descriptor.deviceId);
    expect(snapshot?.join?.fingerprint).toBe(fingerprintOf(joiner.descriptor.deviceId));
  });

  it("burns the mailbox when mac1 does not prove the code", async () => {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    const joiner = device("acc-1", "p0qr8stv9wx", "phone");
    const { pairingId, code } = await creator.controller.create();
    await joiner.controller.join(code);

    const mailbox = relay.mailboxes.get(pairingId);
    if (mailbox?.join === undefined) throw new Error("the fake mailbox lost the join");
    mailbox.join = { ...mailbox.join, mac1: encodeBase64Url(nodeCrypto.randomBytes(32)) };

    await expect(creator.controller.sync()).rejects.toMatchObject({ code: "PAIRING_MAC_INVALID" });
    expect(creator.controller.getSnapshot()?.state).toBe("cancelled");
    expect(relay.closed).toContain(pairingId);
  });

  it("refuses a vault grant before admission and lets a control-only device retry without it (T-MC-12)", async () => {
    const identity = createDeviceIdentity({
      crypto: nodeCrypto,
      identityMode: "controlOnly",
      platform: "desktop",
      hostId: "host_1",
      label: "Controller",
      now: () => clock,
    });
    const stored = toStoredIdentity(identity);
    expect(stored).toMatchObject({ hostId: null, wrapPub: null, wrapSecret: null });
    const restored = fromStoredIdentity(stored);
    expect(restored).toEqual(identity);
    const { creator, joiner } = await paired(descriptorOf(restored));
    expect(creator.controller.getSnapshot()?.join?.descriptor).toMatchObject({ hostId: null, wrapPub: null });
    await expect(creator.controller.accept({ grantVault: true })).rejects.toMatchObject({
      code: "RELAY_BAD_REQUEST",
      marker: "invalid_request",
    });
    expect(admitted).toHaveLength(0);
    expect(creator.controller.getSnapshot()?.state).toBe("confirming");
    await creator.controller.accept({ grantVault: false });
    expect(admitted).toMatchObject([{ vaultAccess: false }]);
    expect((await joiner.controller.sync())?.state).toBe("accepted");
  });

  it("accepts only after the creator admits the device, and the joiner verifies mac2", async () => {
    const { creator, joiner } = await paired();

    await creator.controller.accept({ grantVault: true });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ vaultAccess: true });
    expect(admitted[0]?.descriptor.deviceId).toBe(joiner.descriptor.deviceId);
    expect(creator.controller.getSnapshot()?.state).toBe("accepted");

    const snapshot = await joiner.controller.sync();
    expect(snapshot?.state).toBe("accepted");
    expect(confirmedWith).toHaveLength(1);
    expect(confirmedWith[0]).toMatchObject({ deviceId: joiner.descriptor.deviceId });
  });

  it("rejects a mac2 the creator did not sign over this head", async () => {
    const { creator, joiner } = await paired();
    await creator.controller.accept({ grantVault: false });

    for (const mailbox of relay.mailboxes.values()) {
      if (mailbox.accept !== undefined) mailbox.accept = { ...mailbox.accept, headHash: genesisOf(9) };
    }
    await expect(joiner.controller.sync()).rejects.toMatchObject({ code: "PAIRING_MAC_INVALID" });
    expect(joiner.controller.getSnapshot()?.state).toBe("cancelled");
  });

  it("refuses a chain that does not hold this device at that head", async () => {
    const { creator, joiner } = await paired();
    await creator.controller.accept({ grantVault: false });
    confirmResult = false;

    await expect(joiner.controller.sync()).rejects.toMatchObject({ code: "LEDGER_INVALID" });
    expect(joiner.controller.getSnapshot()?.state).toBe("cancelled");
  });

  it("expires the mailbox after five minutes without asking the relay", async () => {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    await creator.controller.create();
    clock = START + TTL_MS + 1;
    expect(creator.controller.getSnapshot()?.state).toBe("expired");
  });

  it("closes the mailbox on a fingerprint mismatch and names the reason", async () => {
    const { creator } = await paired();
    await expect(creator.controller.cancel({ reason: "fingerprint_mismatch" })).rejects.toMatchObject({
      code: "PAIRING_FINGERPRINT_MISMATCH",
    });
    expect(creator.controller.getSnapshot()?.state).toBe("cancelled");
  });

  it("takes a closed event from the link as a cancellation", async () => {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    const { pairingId } = await creator.controller.create();
    await creator.controller.handleEvent({ pairingId, event: "closed" });
    expect(creator.controller.getSnapshot()?.state).toBe("cancelled");
  });

  it("forgets the mailbox and its key on dispose", async () => {
    const creator = device("acc-1", "k3m9x2pq7tv", "desktop");
    await creator.controller.create();
    creator.controller.dispose();
    expect(creator.controller.getSnapshot()).toBeNull();
  });
});
