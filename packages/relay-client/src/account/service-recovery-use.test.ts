import { describe, expect, it } from "vitest";
import {
  createAccountHarness,
  type FakeRelay,
  TEST_EMAIL,
  TEST_PASSWORD,
  testDevice,
} from "../../test/account-harness.js";
import { encodeRecoveryKey } from "../protocol/recovery-codes.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { createNodeSigningPort } from "../node.js";
import { cryptoSecretProtector } from "./store.js";
import { AccountStateError, isRelayError } from "./errors.js";
import { DefaultAccountService } from "./service.js";

/*
 * Joining with the recovery key (detailed design §3.9, P-11). The device that
 * holds R appends its own `device.add` signed by that key, and then stops at the
 * review gate: being on the chain is not the same as the user having agreed to
 * what the chain now says.
 */

/** A port that derives a deterministic, shape-valid wrapPub from the key (§3.9). */
function fakeWrapPort() {
  return {
    async wrapPubOf(recoveryKey: Uint8Array): Promise<string> {
      return Buffer.from(nodeCrypto.x25519PublicKey(recoveryKey)).toString("base64url");
    },
  };
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

/** The device that opened the account, holding the recovery key it minted. */
async function ownerWithRecoveryKey(seed: number) {
  const harness = createAccountHarness({
    identity: testDevice(seed, "Genesis device"),
    recoveryWrap: fakeWrapPort(),
  });
  await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
  const { recoveryKey } = harness.service.recovery.create();
  await harness.service.completeGenesis({ includeRecovery: true });
  expect(harness.service.getSnapshot().state).toBe("trusted");
  return { ...harness, recoveryKey };
}

/** A signed-in device of the same account that the chain does not list yet. */
async function pendingDevice(seed: number, relay: FakeRelay) {
  const harness = createAccountHarness({ identity: testDevice(seed, "Replacement laptop"), relay });
  await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD });
  expect(harness.service.getSnapshot().state).toBe("pendingPairing");
  return harness;
}

describe("AccountService recovery use", () => {
  it("joins with the recovery key and stops at the review gate", async () => {
    const owner = await ownerWithRecoveryKey(91);
    const joiner = await pendingDevice(92, owner.relay);

    await joiner.service.recovery.use(owner.recoveryKey);

    expect(joiner.service.getSnapshot().state).toBe("recoveryReview");
    const added = owner.relay.records.at(-1)?.entry;
    expect(added?.kind).toBe("device.add");
    expect(added?.signer).toBe("recovery");
    if (added?.kind !== "device.add") throw new Error("the relay holds no device.add entry");
    expect(added.body.via).toBe("recovery");
    expect(added.body.vaultAccess).toBe(true);
    expect(added.body.device.deviceId).toBe(joiner.service.getSnapshot().deviceId);
    // The flag is persisted: a restart must not read "on the chain" as consent.
    expect(joiner.store.peek()?.reviewPending).toBe(true);
  });

  it("stays in the review after a restart", async () => {
    const owner = await ownerWithRecoveryKey(93);
    const joiner = await pendingDevice(94, owner.relay);
    await joiner.service.recovery.use(owner.recoveryKey);
    joiner.service.dispose();

    const restarted = new DefaultAccountService({
      relayOrigin: joiner.store.peek()?.relayOrigin ?? "",
      store: joiner.store,
      protector: cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index)),
      crypto: nodeCrypto,
      signing: createNodeSigningPort(),
      platform: "test",
      hostId: "host_test",
      deviceLabel: "Test Desktop",
      fetch: owner.relay.fetch,
      now: joiner.clock.now,
    });
    await restarted.start();

    expect(restarted.getSnapshot().state).toBe("recoveryReview");
    restarted.dispose();
  });

  it("refuses a key the chain does not have in force", async () => {
    const owner = await ownerWithRecoveryKey(95);
    const joiner = await pendingDevice(96, owner.relay);
    const entriesBefore = owner.relay.records.length;

    const failure = await failureOf(
      joiner.service.recovery.use(encodeRecoveryKey(nodeCrypto.randomBytes(32))),
    );

    expect(isRelayError(failure) && failure.code).toBe("RECOVERY_KEY_INVALID");
    // Nothing was appended and the device is still waiting for a way in.
    expect(owner.relay.records).toHaveLength(entriesBefore);
    expect(joiner.service.getSnapshot().state).toBe("pendingPairing");
  });

  it("refuses a code that is not a recovery key at all", async () => {
    const owner = await ownerWithRecoveryKey(97);
    const joiner = await pendingDevice(98, owner.relay);

    const failure = await failureOf(joiner.service.recovery.use("not-a-recovery-key"));

    expect(isRelayError(failure) && failure.code).toBe("RECOVERY_KEY_INVALID");
    expect(joiner.service.getSnapshot().state).toBe("pendingPairing");
  });

  it("is only available to a device that is waiting to be admitted", async () => {
    const owner = await ownerWithRecoveryKey(99);

    await expect(owner.service.recovery.use(owner.recoveryKey)).rejects.toBeInstanceOf(AccountStateError);
  });
});

describe("AccountService recovery review", () => {
  it("finishes the review and removes the devices the user dropped", async () => {
    const owner = await ownerWithRecoveryKey(101);
    const joiner = await pendingDevice(102, owner.relay);
    await joiner.service.recovery.use(owner.recoveryKey);
    const ownerDeviceId = owner.service.getSnapshot().deviceId;

    await joiner.service.recovery.confirmReview({ remove: [ownerDeviceId], recoveryKey: owner.recoveryKey });

    expect(joiner.service.getSnapshot().state).toBe("trusted");
    expect(joiner.store.peek()?.reviewPending).toBe(false);
    const removed = owner.relay.records.at(-1)?.entry;
    expect(removed?.kind).toBe("device.remove");
    if (removed?.kind !== "device.remove") throw new Error("the relay holds no device.remove entry");
    expect(removed.body.deviceId).toBe(ownerDeviceId);
    // The old device is gone from the chain the joining device now trusts.
    expect(joiner.service.getSnapshot().trust?.devices.has(ownerDeviceId)).toBe(false);
  });

  it("keeps every device when the user drops none", async () => {
    const owner = await ownerWithRecoveryKey(103);
    const joiner = await pendingDevice(104, owner.relay);
    await joiner.service.recovery.use(owner.recoveryKey);
    const entriesBefore = owner.relay.records.length;

    await joiner.service.recovery.confirmReview({ remove: [], recoveryKey: owner.recoveryKey });

    expect(joiner.service.getSnapshot().state).toBe("trusted");
    expect(owner.relay.records).toHaveLength(entriesBefore);
  });

  it("writes nothing when the key typed at the review is wrong", async () => {
    const owner = await ownerWithRecoveryKey(105);
    const joiner = await pendingDevice(106, owner.relay);
    await joiner.service.recovery.use(owner.recoveryKey);
    const entriesBefore = owner.relay.records.length;

    const failure = await failureOf(
      joiner.service.recovery.confirmReview({
        remove: [owner.service.getSnapshot().deviceId ?? ""],
        recoveryKey: encodeRecoveryKey(nodeCrypto.randomBytes(32)),
      }),
    );

    expect(isRelayError(failure) && failure.code).toBe("RECOVERY_KEY_INVALID");
    expect(owner.relay.records).toHaveLength(entriesBefore);
    expect(joiner.service.getSnapshot().state).toBe("recoveryReview");
    expect(joiner.store.peek()?.reviewPending).toBe(true);
  });

  it("refuses to remove the device that is finishing the review", async () => {
    const owner = await ownerWithRecoveryKey(107);
    const joiner = await pendingDevice(108, owner.relay);
    await joiner.service.recovery.use(owner.recoveryKey);

    const failure = await failureOf(
      joiner.service.recovery.confirmReview({
        remove: [joiner.service.getSnapshot().deviceId ?? ""],
        recoveryKey: owner.recoveryKey,
      }),
    );

    expect(isRelayError(failure) && failure.code).toBe("RELAY_BAD_REQUEST");
    expect(joiner.service.getSnapshot().state).toBe("recoveryReview");
  });
});

describe("AccountService recovery replace", () => {
  it("takes effect at once when the key in force co-signs", async () => {
    const owner = await ownerWithRecoveryKey(111);
    const before = owner.service.getSnapshot().trust?.recovery.active;

    const replacement = await owner.service.recovery.replace({ currentRecoveryKey: owner.recoveryKey });

    expect(replacement.effectiveAt).toBeNull();
    expect(replacement.recoveryKey).not.toBe(owner.recoveryKey);
    const trust = owner.service.getSnapshot().trust;
    expect(trust?.recovery.pending).toBeUndefined();
    expect(trust?.recovery.active).toBeDefined();
    expect(trust?.recovery.active).not.toEqual(before);
    const entry = owner.relay.records.at(-1)?.entry;
    expect(entry?.kind).toBe("recovery.set");
    expect(entry?.cosig?.recoveryNew).toBeDefined();
    expect(entry?.cosig?.recoveryOld).toBeDefined();
  });

  it("waits 72 hours when the chain has no key in force yet", async () => {
    // A genesis without a recovery key leaves nothing to co-sign, so the first
    // replacement waits (§3.4 rule 5, §3.9).
    const harness = createAccountHarness({
      identity: testDevice(112, "Genesis device"),
      recoveryWrap: fakeWrapPort(),
    });
    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    await harness.service.completeGenesis({ includeRecovery: false });

    const replacement = await harness.service.recovery.replace();

    expect(replacement.effectiveAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const trust = harness.service.getSnapshot().trust;
    expect(trust?.recovery.active).toBeUndefined();
    expect(trust?.recovery.pending?.signer).toBe(harness.service.getSnapshot().deviceId);
    const entry = harness.relay.records.at(-1)?.entry;
    expect(entry?.kind).toBe("recovery.set");
    expect(entry?.cosig?.recoveryOld).toBeUndefined();
  });

  it("refuses to replace the key in force without that key", async () => {
    const owner = await ownerWithRecoveryKey(113);
    const before = owner.service.getSnapshot().trust?.recovery.active;
    const entriesBefore = owner.relay.records.length;

    const failure = await failureOf(
      owner.service.recovery.replace({ currentRecoveryKey: encodeRecoveryKey(nodeCrypto.randomBytes(32)) }),
    );

    expect(isRelayError(failure) && failure.code).toBe("RECOVERY_KEY_INVALID");
    // Nothing was written and the old key is still the one in force.
    expect(owner.relay.records).toHaveLength(entriesBefore);
    expect(owner.service.getSnapshot().trust?.recovery.active).toEqual(before);
  });

  it("is only available to a trusted device", async () => {
    const harness = createAccountHarness({
      identity: testDevice(114, "Genesis device"),
      recoveryWrap: fakeWrapPort(),
    });
    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });

    await expect(harness.service.recovery.replace()).rejects.toBeInstanceOf(AccountStateError);
  });
});
