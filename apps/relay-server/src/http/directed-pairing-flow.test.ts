import { join } from "node:path";
import { DefaultAccountService, memoryAccountStore, RelayError } from "@pi-harbor/relay-client/account";
import { createNodeSigningPort, fileSecretProtector, nodeCrypto } from "@pi-harbor/relay-client/node";
import { expect, it } from "vitest";
import { createAccount, issueSetupCode } from "../admin/actions.js";
import { startTestRelay, TEST_PASSWORD, type TestRelay } from "./test-harness.js";

/*
 * Directed pairing and strict reset through the real account client against a
 * real relay (account and devices design 2026-12-15, D04-D07, D09). Two
 * `DefaultAccountService` instances stand in for a Host computer and a phone.
 */

const now = () => Date.parse("2026-01-01T00:00:00.000Z");

async function device(relay: TestRelay, hostId: string | null, store = memoryAccountStore()) {
  return new DefaultAccountService({
    relayOrigin: relay.origin,
    // Sign the configured origin, but send every request to the isolated listener.
    fetch: (input, init) => fetch(`${relay.url}${input.slice(relay.origin.length)}`, init),
    now,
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

it("grants access only after the Host redeems the controller's code and saves its own grant", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const credentials = { email: "directed@example.com", password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("Expected an activation code");

  const desktop = await device(relay, "host_primary");
  onTestFinished(() => desktop.dispose());
  await desktop.signIn({ ...credentials, setupCode });
  expect(desktop.getSnapshot().state).toBe("genesisPending");
  await desktop.completeGenesis({ includeRecovery: false });
  expect(desktop.getSnapshot().state).toBe("trusted");

  const phone = await device(relay, null);
  onTestFinished(() => phone.dispose());
  await phone.signIn(credentials);
  const { deviceId, state } = phone.getSnapshot();
  if (!deviceId) throw new Error("Expected a signed-in phone");
  expect(state).toBe("pendingPairing");
  expect(await phone.accountCapabilities()).toEqual({ directedPairing: true, passwordReset: true });

  // The Host invites; nothing is authorized and no code exists yet.
  const invitation = await desktop.startDirectedPairing({ peerDeviceId: deviceId, role: "host" });
  expect(invitation.request.phase).toBe("waiting");
  expect(invitation.code).toBeUndefined();
  expect((await phone.listDirectedRequests()).map((row) => row.id)).toEqual([invitation.request.id]);
  expect(desktop.canControlThisHost(deviceId)).toBe(false);

  // The controller accepts and is the only side that sees the digits.
  const ready = await phone.respondDirectedPairing({ id: invitation.request.id, action: "accept" });
  expect(ready.request.phase).toBe("ready");
  const code = ready.code ?? "";
  expect(code).toMatch(/^\d{6}$/);
  expect((await desktop.listDirectedRequests())[0]).not.toHaveProperty("code");

  await desktop.authorizeDirectedPairing({ id: invitation.request.id, code });
  expect(desktop.canControlThisHost(deviceId)).toBe(true);
  const granted = (await desktop.listDirectedRequests()).find((row) => row.id === invitation.request.id);
  expect(granted?.phase).toBe("granted");

  await phone.refreshControlAuthorization();
  expect(phone.getSnapshot().state).toBe("trusted");
  expect(phone.getSnapshot().trust?.devices.get(deviceId)).toMatchObject({ vaultAccess: false });

  // The code is spent: a second confirmation cannot win.
  await expect(desktop.authorizeDirectedPairing({ id: invitation.request.id, code })).rejects.toBeInstanceOf(RelayError);

  // Revoking one controller's grant is not removing the device from the account.
  await desktop.revokeController(deviceId);
  expect(desktop.canControlThisHost(deviceId)).toBe(false);
  expect(desktop.getSnapshot().trust?.devices.has(deviceId)).toBe(true);

  // A declined invitation authorizes nothing.
  const second = await desktop.startDirectedPairing({ peerDeviceId: deviceId, role: "host" });
  const declined = await phone.respondDirectedPairing({ id: second.request.id, action: "decline" });
  expect(declined.request.phase).toBe("declined");
  await expect(desktop.authorizeDirectedPairing({ id: second.request.id, code })).rejects.toBeInstanceOf(RelayError);

  // A strict reset ends every other session and does not sign the phone in.
  const accountId = desktop.getSnapshot().accountId;
  if (!accountId) throw new Error("Expected an account");
  const { code: resetCode } = await issueSetupCode({ db: relay.db, now }, accountId, "reset");
  if (!resetCode) throw new Error("Expected a reset code");
  const newPassword = "another horse battery";
  await phone.resetPassword({ email: credentials.email, resetCode, newPassword });
  expect(phone.getSnapshot().state).toBe("trusted");
  await expect(desktop.listDirectedRequests()).rejects.toThrow();
  await desktop.signIn({ email: credentials.email, password: newPassword });
  expect(desktop.getSnapshot().state).toBe("trusted");
}, 60_000);

it("lets a controller without a Host ID ask first, shows both sides the fresh terminal state, and revokes one way", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const credentials = { email: "directed-controller@example.com", password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("Expected an activation code");

  const desktop = await device(relay, "host_primary");
  onTestFinished(() => desktop.dispose());
  await desktop.signIn({ ...credentials, setupCode });
  await desktop.completeGenesis({ includeRecovery: false });
  const desktopId = desktop.getSnapshot().deviceId;
  if (!desktopId) throw new Error("Expected a signed-in desktop");

  const phone = await device(relay, null);
  onTestFinished(() => phone.dispose());
  await phone.signIn(credentials);
  const phoneId = phone.getSnapshot().deviceId;
  if (!phoneId) throw new Error("Expected a signed-in phone");
  expect(phone.getSnapshot().state).toBe("pendingPairing");

  // The controller asks first and holds the digits at once; a second start for
  // the same live pair is the same request and never a replacement code.
  const asked = await phone.startDirectedPairing({ peerDeviceId: desktopId, role: "controller" });
  expect(asked.request).toMatchObject({
    initiator: "controller", phase: "ready", hostDeviceId: desktopId, controllerDeviceId: phoneId,
  });
  const code = asked.code ?? "";
  expect(code).toMatch(/^\d{6}$/);
  const again = await phone.startDirectedPairing({ peerDeviceId: desktopId, role: "controller" });
  expect(again.request.id).toBe(asked.request.id);
  expect(again.code).toBe(code);

  // The Host never sees the digits, and nothing is authorized before it confirms.
  const hostRows = await desktop.listDirectedRequests();
  expect(hostRows).toMatchObject([{ id: asked.request.id, phase: "ready" }]);
  expect(JSON.stringify(hostRows)).not.toContain(code);
  expect(desktop.canControlThisHost(phoneId)).toBe(false);

  await desktop.authorizeDirectedPairing({ id: asked.request.id, code });
  expect(desktop.canControlThisHost(phoneId)).toBe(true);

  // The inbox answers the controller with the fresh terminal state, never a code.
  const own = (await phone.listDirectedRequests()).find((row) => row.id === asked.request.id);
  expect(own?.phase).toBe("granted");
  expect(own).not.toHaveProperty("code");
  await phone.refreshControlAuthorization();
  expect(phone.getSnapshot().state).toBe("trusted");
  expect(phone.getSnapshot().trust?.devices.get(phoneId)).toMatchObject({ vaultAccess: false });

  // The code is spent, and the relay answers with its own code rather than a
  // generic failure: a second confirmation can never win.
  await expect(desktop.authorizeDirectedPairing({ id: asked.request.id, code }))
    .rejects.toMatchObject({ code: "PAIRING_EXPIRED" });

  // Revocation is one way: the Host drops its own grant, the device stays on
  // the ledger, and the controller has nothing to revoke on the Host.
  await desktop.revokeController(phoneId);
  expect(desktop.canControlThisHost(phoneId)).toBe(false);
  expect(desktop.getSnapshot().trust?.devices.has(phoneId)).toBe(true);
  await expect(phone.revokeController(desktopId)).rejects.toThrow();

  // A declined invitation authorizes nothing, and says so with the relay's code.
  const second = await desktop.startDirectedPairing({ peerDeviceId: phoneId, role: "host" });
  const declined = await phone.respondDirectedPairing({ id: second.request.id, action: "decline" });
  expect(declined.request.phase).toBe("declined");
  expect(declined.code).toBeUndefined();
  await expect(desktop.authorizeDirectedPairing({ id: second.request.id, code }))
    .rejects.toMatchObject({ code: "PAIRING_EXPIRED" });
}, 60_000);
