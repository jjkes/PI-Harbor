import { join } from "node:path";
import { DefaultAccountService, memoryAccountStore, RelayError } from "@pi-harbor/relay-client/account";
import { createNodeSigningPort, fileSecretProtector, nodeCrypto } from "@pi-harbor/relay-client/node";
import { expect, it } from "vitest";
import { createAccount } from "../admin/actions.js";
import { startTestRelay, TEST_PASSWORD, type TestRelay } from "./test-harness.js";

const now = () => Date.parse("2026-01-01T00:00:00.000Z");

async function device(
  relay: TestRelay,
  hostId: string | null,
  store = memoryAccountStore(),
  clock: () => number = now,
) {
  return new DefaultAccountService({
    relayOrigin: relay.origin,
    // Sign the configured origin, but send every request to the isolated listener.
    fetch: (input, init) => fetch(`${relay.url}${input.slice(relay.origin.length)}`, init),
    now: clock,
    store,
    protector: await fileSecretProtector(join(relay.dataDir, `${hostId ?? "phone"}.key`)),
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: hostId === null ? "android" : "desktop",
    identityMode: hostId === null ? "controlOnly" : "full",
    hostId,
    recoveryWrap: {
      async wrapPubOf(key) {
        return Buffer.from(nodeCrypto.x25519PublicKey(key)).toString("base64url");
      },
    },
  });
}

it("grants phone control only on the redeeming desktop until the phone is removed", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const credentials = { email: "control@example.com", password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("Expected an activation code");

  const desktopStore = memoryAccountStore();
  let desktop = await device(relay, "host_primary", desktopStore);
  onTestFinished(() => desktop.dispose());
  await desktop.signIn({ ...credentials, setupCode });
  expect(desktop.getSnapshot().state).toBe("genesisPending");
  const { recoveryKey } = desktop.recovery.create();
  await desktop.completeGenesis({ includeRecovery: true });
  expect(desktop.getSnapshot().state).toBe("trusted");

  const phone = await device(relay, null);
  onTestFinished(() => phone.dispose());
  await phone.signIn(credentials);
  const { deviceId, state } = phone.getSnapshot();
  if (!deviceId) throw new Error("Expected a signed-in phone");
  expect(state).toBe("pendingPairing");
  const { code, expiresAt } = await phone.createControlCode();
  expect(code).toMatch(/^\d{6}$/);
  expect(Date.parse(expiresAt)).toBeGreaterThan(now());
  expect(desktop.canControlThisHost(deviceId)).toBe(false);

  await desktop.authorizeControlCode(code);
  await phone.refreshControlAuthorization();
  expect(phone.getSnapshot().state).toBe("trusted");
  expect(phone.getSnapshot().trust?.devices.get(deviceId)).toMatchObject({
    descriptor: { hostId: null, wrapPub: null },
    vaultAccess: false,
  });
  expect(desktop.canControlThisHost(deviceId)).toBe(true);
  await expect(desktop.authorizeControlCode(code)).rejects.toBeInstanceOf(RelayError);

  // A second trusted host sees the same phone on the ledger, but did not redeem its code.
  const other = await device(relay, "host_other");
  onTestFinished(() => other.dispose());
  await other.signIn(credentials);
  await other.recovery.use(recoveryKey);
  await other.recovery.confirmReview({ recoveryKey, remove: [] });
  expect(other.getSnapshot().state).toBe("trusted");
  expect(other.getSnapshot().trust?.devices.has(deviceId)).toBe(true);
  expect(other.canControlThisHost(deviceId)).toBe(false);

  await desktop.dispose();
  desktop = await device(relay, "host_primary", desktopStore);
  await desktop.start();
  expect(desktop.getSnapshot().state).toBe("trusted");
  expect(desktop.canControlThisHost(deviceId)).toBe(true);
  await desktop.removeDevice(deviceId);
  expect(desktop.getSnapshot().trust?.devices.has(deviceId)).toBe(false);
  expect(desktop.canControlThisHost(deviceId)).toBe(false);
}, 60_000);

it("keeps a paired phone able to create control codes when its clock differs from the relay's", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const credentials = { email: "skew@example.com", password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("Expected an activation code");

  const desktop = await device(relay, "host_primary");
  onTestFinished(() => desktop.dispose());
  await desktop.signIn({ ...credentials, setupCode });
  expect(desktop.getSnapshot().state).toBe("genesisPending");
  desktop.recovery.create();
  await desktop.completeGenesis({ includeRecovery: true });
  expect(desktop.getSnapshot().state).toBe("trusted");

  // The phone's own clock runs a minute ahead of the relay: its identity's
  // createdAt differs from the relay row time that admission copies into the
  // ledger descriptor. After admission the phone must still be able to create
  // a control code against its own descriptor.
  const phone = await device(relay, null, memoryAccountStore(), () => now() + 60_000);
  onTestFinished(() => phone.dispose());
  await phone.signIn(credentials);
  expect(phone.getSnapshot().state).toBe("pendingPairing");

  const first = await phone.createControlCode();
  await desktop.authorizeControlCode(first.code);
  await phone.refreshControlAuthorization();
  expect(phone.getSnapshot().state).toBe("trusted");

  const second = await phone.createControlCode();
  expect(second.code).toMatch(/^\d{6}$/);
}, 60_000);
