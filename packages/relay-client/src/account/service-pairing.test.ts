import { describe, expect, it } from "vitest";
import {
  BASE_TIME,
  createAccountHarness,
  type FakeRelay,
  TEST_EMAIL,
  TEST_PASSWORD,
  testDevice,
} from "../../test/account-harness.js";
import { FakeSockets, flush } from "../../test/link-harness.js";
import { encodeBase64Url } from "../protocol/encoding.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { AccountStateError, isRelayError } from "./errors.js";

/*
 * Pairing as the service exposes it (detailed design §3.8, §3.13): the code is
 * minted on one device, the other joins with it, and the mailbox carries the two
 * MACs that prove both sides knew that code. The link is where the relay's
 * `pairing.event` frames arrive, so its socket is driven by hand here.
 */

/** Take the device link to `ready`, so it dispatches inbound frames. */
function reachReady(sockets: FakeSockets): void {
  const socket = sockets.latest;
  socket.open();
  socket.receive({ type: "link.challenge", nonce: encodeBase64Url(nodeCrypto.randomBytes(32)) });
  socket.receive({ type: "link.ready", serverTime: BASE_TIME });
}

/** Let the continuations a `pairing.event` frame started run to completion. */
async function settled(check: () => boolean): Promise<void> {
  for (let step = 0; step < 200; step += 1) {
    if (check()) return;
    await flush();
  }
  throw new Error("the pairing state never settled");
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

/** A creator whose chain already holds this device, so it is `trusted`. */
async function trustedCreator(seedByte: number, label: string) {
  const sockets = new FakeSockets();
  const harness = createAccountHarness({
    identity: testDevice(seedByte, label),
    sockets: sockets.factory,
  });
  await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
  await harness.service.completeGenesis({ includeRecovery: false });
  expect(harness.service.getSnapshot().state).toBe("trusted");
  return { ...harness, sockets };
}

/** A device signed in to the same account but absent from the chain. */
async function pendingJoiner(seedByte: number, label: string, relay?: FakeRelay) {
  const sockets = new FakeSockets();
  const harness = createAccountHarness({
    identity: testDevice(seedByte, label),
    ...(relay === undefined ? {} : { relay }),
    sockets: sockets.factory,
  });
  await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
  expect(harness.service.getSnapshot().state).toBe("pendingPairing");
  return { ...harness, sockets, device: testDevice(seedByte, label) };
}

describe("AccountService pairing", () => {
  it("admits a new device end to end", async () => {
    const creator = await trustedCreator(11, "Creator Desktop");
    reachReady(creator.sockets);
    const joiner = await pendingJoiner(21, "Pixel 8", creator.relay);
    reachReady(joiner.sockets);

    // P-05: the code is minted once and never enters a snapshot.
    const opened = await creator.service.pairing.create();
    expect(opened.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
    expect(creator.service.pairing.snapshot()).toMatchObject({
      role: "creator",
      pairingId: opened.pairingId,
      state: "created",
    });

    // P-04: the new device proves it knows the code.
    await joiner.service.pairing.join(opened.code);
    expect(joiner.service.pairing.snapshot()).toMatchObject({ role: "joiner", state: "waitingAccept" });
    expect(creator.relay.pairings.get(opened.pairingId)?.join?.mac1).toBeDefined();

    // The relay tells the creator, which then verifies `mac1` and shows a fingerprint.
    creator.sockets.latest.receive({
      type: "pairing.event",
      pairingId: opened.pairingId,
      event: "joined",
    });
    await settled(() => creator.service.pairing.snapshot()?.state === "confirming");
    const incoming = creator.service.pairing.snapshot()?.join;
    expect(incoming?.descriptor.deviceId).toBe(joiner.device.descriptor.deviceId);
    expect(incoming?.fingerprint).toMatch(/^[0-9a-z]{4}(-[0-9a-z]{4}){2}$/);

    // P-06: the fingerprints match, so the creator appends `device.add` and `mac2`.
    await creator.service.pairing.accept({ pairingId: opened.pairingId, grantVault: false });
    expect(creator.service.pairing.snapshot()?.state).toBe("accepted");
    const appended = creator.relay.records[1]?.entry;
    expect(appended?.kind).toBe("device.add");
    expect(appended?.seq).toBe(1);

    // The joiner verifies `mac2` against its own chain and becomes trusted.
    joiner.sockets.latest.receive({
      type: "pairing.event",
      pairingId: opened.pairingId,
      event: "accepted",
    });
    await settled(() => joiner.service.getSnapshot().state === "trusted");
    expect(joiner.service.pairing.snapshot()?.state).toBe("accepted");
    expect(joiner.service.getSnapshot().head?.seq).toBe(1);

    await creator.service.dispose();
    await joiner.service.dispose();
  });

  it("only opens a mailbox from a device the chain holds", async () => {
    // An account with no genesis entry: nothing is trusted yet, so pairing is not
    // open either (§3.8, the creator is always a trusted device).
    const empty = createAccountHarness({ identity: testDevice(31, "New device") });
    await empty.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
    expect(empty.service.getSnapshot().state).toBe("genesisPending");

    const error = await failureOf(empty.service.pairing.create());
    expect(error).toBeInstanceOf(AccountStateError);

    await empty.service.dispose();
  });

  it("answers PAIRING_EXPIRED for a mailbox this device does not hold", async () => {
    const creator = await trustedCreator(41, "Creator Desktop");
    const opened = await creator.service.pairing.create();

    const error = await failureOf(
      creator.service.pairing.accept({ pairingId: `${opened.pairingId}x`, grantVault: false }),
    );
    expect(isRelayError(error) && error.code).toBe("PAIRING_EXPIRED");
    // The mailbox itself is untouched: the caller named a different one.
    expect(creator.service.pairing.snapshot()?.state).toBe("created");

    await creator.service.dispose();
  });

  it("closes the mailbox and names the failure on a fingerprint mismatch", async () => {
    const creator = await trustedCreator(51, "Creator Desktop");
    reachReady(creator.sockets);
    const joiner = await pendingJoiner(61, "Pixel 8", creator.relay);
    const opened = await creator.service.pairing.create();
    await joiner.service.pairing.join(opened.code);
    creator.sockets.latest.receive({
      type: "pairing.event",
      pairingId: opened.pairingId,
      event: "joined",
    });
    await settled(() => creator.service.pairing.snapshot()?.state === "confirming");

    const error = await failureOf(
      creator.service.pairing.cancel({ pairingId: opened.pairingId, reason: "fingerprint_mismatch" }),
    );
    expect(isRelayError(error) && error.code).toBe("PAIRING_FINGERPRINT_MISMATCH");
    expect(creator.service.pairing.snapshot()?.state).toBe("cancelled");
    expect(creator.relay.pairings.get(opened.pairingId)?.state).toBe("closed");
    // Nothing was admitted, so the chain still has only the genesis entry.
    expect(creator.relay.records).toHaveLength(1);

    await creator.service.dispose();
    await joiner.service.dispose();
  });

  it("reports an unreadable code the same way as an expired mailbox", async () => {
    const creator = await trustedCreator(71, "Creator Desktop");
    const joiner = await pendingJoiner(72, "Pixel 8", creator.relay);
    const error = await failureOf(joiner.service.pairing.join("UUUU-UUUU-UUUU-UUUU-UUUU"));
    expect(isRelayError(error) && error.code).toBe("PAIRING_EXPIRED");
    expect(joiner.service.pairing.snapshot()).toBeNull();
    await creator.service.dispose();
    await joiner.service.dispose();
  });
});
