import { describe, expect, it } from "vitest";
import { createAccountHarness, TEST_EMAIL, TEST_PASSWORD, testDevice } from "../../test/account-harness.js";
import { AccountStateError, isRelayError } from "./errors.js";
import {
  decodeRecoveryKey,
  RECOVERY_CODE_CHARACTERS,
  recoveryRecipient,
} from "../protocol/recovery-codes.js";
import { decodeBase64Url } from "../protocol/encoding.js";
import { nodeCrypto } from "../protocol/node-crypto.js";

/*
 * The recovery key as the service holds it (detailed design §3.9): minted once,
 * shown once, committed with the genesis entry, and gone either way.
 *
 * The wrapping public key comes from host-core in production; here a port stands
 * in for it, so the test pins what the service does with that answer rather than
 * the derivation itself (which `wrap.rs` owns).
 */

/** A port that derives a deterministic, shape-valid wrapPub from the key. */
function fakeWrapPort(seen: Uint8Array[] = []) {
  return {
    async wrapPubOf(recoveryKey: Uint8Array): Promise<string> {
      seen.push(Uint8Array.from(recoveryKey));
      const wrapPub = nodeCrypto.x25519PublicKey(recoveryKey);
      return Buffer.from(wrapPub).toString("base64url");
    },
  };
}

async function genesisPending(seed: number, extra: Parameters<typeof createAccountHarness>[0] = {}) {
  const harness = createAccountHarness({ identity: testDevice(seed, "Genesis device"), ...extra });
  await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
  expect(harness.service.getSnapshot().state).toBe("genesisPending");
  return harness;
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("AccountService recovery key", () => {
  it("commits a genesis entry that carries the recovery key", async () => {
    const seen: Uint8Array[] = [];
    const harness = await genesisPending(81, { recoveryWrap: fakeWrapPort(seen) });

    const created = harness.service.recovery.create();
    expect(created.recoveryKey.replace(/-/g, "")).toHaveLength(RECOVERY_CODE_CHARACTERS);
    expect(harness.service.recovery.pending()).toBe(true);

    await harness.service.completeGenesis({ includeRecovery: true });

    expect(harness.service.getSnapshot().state).toBe("trusted");
    expect(harness.service.recovery.pending()).toBe(false);
    const genesis = harness.relay.records[0]?.entry;
    expect(genesis?.kind).toBe("genesis");
    if (genesis?.kind !== "genesis") throw new Error("no genesis entry");
    expect(genesis.body.recovery).toBeDefined();
    expect(genesis.cosig?.recoveryNew).toBeDefined();

    // The descriptor's recipient is what the vault API will address (§3.9).
    const wrapPub = decodeBase64Url(genesis.body.recovery?.wrapPub ?? "", 32);
    expect(wrapPub).not.toBeNull();
    expect(recoveryRecipient(wrapPub ?? new Uint8Array(), nodeCrypto)).toMatch(/^recovery-[0-9a-z]{12}$/);

    // The folded chain now reports the recovery key as active.
    expect(harness.service.getSnapshot().trust?.recovery.active).toEqual(genesis.body.recovery);
    // The port saw exactly the key that was created.
    const createdBytes = decodeRecoveryKey(created.recoveryKey);
    expect(createdBytes).not.toBeNull();
    expect(seen).toHaveLength(1);
    expect(Array.from(seen[0] ?? [])).toEqual(Array.from(createdBytes ?? []));
  });

  it("refuses to commit a recovery key it never minted", async () => {
    const harness = await genesisPending(82, { recoveryWrap: fakeWrapPort() });

    const failure = await failureOf(harness.service.completeGenesis({ includeRecovery: true }));

    expect(isRelayError(failure) && failure.code).toBe("RECOVERY_KEY_INVALID");
    // Nothing was written, so the account is still waiting for its genesis entry.
    expect(harness.service.getSnapshot().state).toBe("genesisPending");
  });

  it("refuses a recovery genesis when no port can derive the wrapping key", async () => {
    const harness = await genesisPending(83);
    harness.service.recovery.create();

    const failure = await failureOf(harness.service.completeGenesis({ includeRecovery: true }));

    expect(isRelayError(failure) && failure.code).toBe("RELAY_CLIENT_UNSUPPORTED");
    expect(harness.relay.records).toHaveLength(0);
    // The key is consumed even on failure: the user generates a new one.
    expect(harness.service.recovery.pending()).toBe(false);
  });

  it("only mints a key while the account is waiting for its genesis entry", async () => {
    const harness = createAccountHarness({ identity: testDevice(84, "Signed-out device") });
    expect(() => harness.service.recovery.create()).toThrow(AccountStateError);

    await harness.service.signIn({ email: TEST_EMAIL, password: TEST_PASSWORD, setupCode: "activate" });
    harness.service.recovery.create();
    harness.service.recovery.discard();
    expect(harness.service.recovery.pending()).toBe(false);
  });

  it("mints a different key every time it is asked", async () => {
    const harness = await genesisPending(85, { recoveryWrap: fakeWrapPort() });
    const first = harness.service.recovery.create().recoveryKey;
    const second = harness.service.recovery.create().recoveryKey;
    expect(second).not.toBe(first);
    expect(harness.service.recovery.pending()).toBe(true);
  });
});
