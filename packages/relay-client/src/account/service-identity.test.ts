import { describe, expect, it, vi } from "vitest";
import { createAccountHarness, TEST_EMAIL, TEST_ORIGIN, TEST_PASSWORD, testDevice } from "../../test/account-harness.js";
import { createNodeSigningPort } from "../node.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { DefaultAccountService } from "./service.js";
import { cryptoSecretProtector, memoryAccountStore, type MemoryAccountStore } from "./store.js";

function controller(store: MemoryAccountStore) {
  const fetch = vi.fn(async () => {
    throw new Error("unexpected network request");
  });
  const service = new DefaultAccountService({
    relayOrigin: TEST_ORIGIN,
    store,
    protector: cryptoSecretProtector(nodeCrypto, new Uint8Array(32)),
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: "android",
    identityMode: "controlOnly",
    fetch,
  });
  return { service, fetch };
}

const credentials = { email: TEST_EMAIL, password: TEST_PASSWORD };

describe("controller account compatibility", () => {
  it.each([null, "host_test"])("preserves a wrapping identity and signed history (hostId: %s)", async (hostId) => {
    const device = testDevice(91, "Old device");
    const original = createAccountHarness({ identity: { ...device, descriptor: { ...device.descriptor, hostId } } });
    await original.service.signIn({ ...credentials, setupCode: "activate-code" });
    await original.service.completeGenesis({ includeRecovery: false });
    await original.service.dispose();
    const { store } = original;
    const before = structuredClone(store.peek());
    expect(before?.identity?.hostId).toBe(hostId);
    expect(before?.identity?.wrapSecret).toBeTruthy();
    expect(before?.records).toHaveLength(1);
    const write = vi.spyOn(store, "write");
    const { service, fetch } = controller(store);
    await expect(service.start()).rejects.toMatchObject({ code: "RELAY_BAD_REQUEST" });
    await expect(service.start()).rejects.toMatchObject({ code: "RELAY_BAD_REQUEST" });
    await expect(service.signIn(credentials)).rejects.toMatchObject({ code: "RELAY_BAD_REQUEST" });
    await service.dispose();
    expect(fetch).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(store.peek()).toEqual(before);
  });

  it("does not treat a rejected document as an empty store on retry", async () => {
    const { store } = createAccountHarness({ identity: testDevice(92, "Other relay") });
    const existing = store.peek();
    if (!existing) throw new Error("expected an existing document");
    await store.write({ ...existing, relayOrigin: "https://another.example.com" });
    const write = vi.spyOn(store, "write");
    const { service, fetch } = controller(store);
    await expect(service.start()).rejects.toMatchObject({ code: "RELAY_ORIGIN_MISMATCH" });
    await expect(service.signIn(credentials)).rejects.toMatchObject({ code: "RELAY_ORIGIN_MISMATCH" });
    expect(write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("persists and reloads a new controller without either wrapping key", async () => {
    const store = memoryAccountStore();
    const { service } = controller(store);
    await service.start();
    await expect(service.signIn(credentials)).rejects.toThrow();
    const stored = store.peek()?.identity;
    expect(stored).toMatchObject({ hostId: null, wrapPub: null, wrapSecret: null });
    await service.dispose();
    const next = controller(store);
    await next.service.start();
    expect(next.service.getSnapshot().deviceId).toBe(stored?.deviceId);
    await next.service.dispose();
  });
});
