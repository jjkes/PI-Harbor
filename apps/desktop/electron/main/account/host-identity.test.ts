import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryAccountStore, type MemoryAccountStore } from "@pi-harbor/relay-client/account";
import { createNodeSigningPort, nodeCrypto } from "@pi-harbor/relay-client/node";
import { HostIdSchema } from "@pi-harbor/shared/relay";
import { Check } from "typebox/value";
import { createDesktopAccountService } from "./host-identity.ts";

const login = { email: "owner@example.org", password: "test-only" };

function desktop(store: MemoryAccountStore, randomBytes = nodeCrypto.randomBytes) {
  let contacted = false;
  const service = createDesktopAccountService({
    relayOrigin: "https://relay.example.org",
    store,
    platform: "darwin",
    signing: createNodeSigningPort(),
    crypto: { ...nodeCrypto, randomBytes },
    protector: {
      protection: "os",
      async protect() { throw new Error("unexpected token"); },
      async unprotect() { throw new Error("unexpected token"); },
    },
    async fetch() {
      // Stop at challenge: the identity must already be durable before login.
      contacted = true;
      throw new Error("offline");
    },
  });
  return { service, contacted: () => contacted };
}

async function offlineLogin(store: MemoryAccountStore): Promise<void> {
  const { service, contacted } = desktop(store);
  try {
    await service.start();
    await assert.rejects(service.signIn(login));
    assert.equal(contacted(), true);
  } finally {
    await service.dispose();
  }
}

test("a new Desktop persists its Host ID before login and reuses it after restart", async () => {
  const store = memoryAccountStore();
  await offlineLogin(store);
  const identity = store.peek()?.identity;
  assert.ok(identity?.hostId);
  assert.ok(Check(HostIdSchema, identity.hostId));
  assert.match(identity.hostId, /^host_[A-Za-z0-9_-]{16}$/);
  await offlineLogin(store);
  assert.equal(store.peek()?.identity?.hostId, identity.hostId);
  assert.equal(store.peek()?.identity?.deviceId, identity.deviceId);
});

test("a legacy Desktop is not silently promoted to a Host", async () => {
  const store = memoryAccountStore();
  await offlineLogin(store);
  const document = store.peek();
  assert.ok(document?.identity);
  const legacy = memoryAccountStore({ ...document, identity: { ...document.identity, hostId: null } });
  await offlineLogin(legacy);
  assert.equal(legacy.peek()?.identity?.hostId, null);
  assert.equal(legacy.peek()?.identity?.deviceId, document.identity.deviceId);
});

test("failed Host ID generation cannot persist a non-Host or contact the relay", async () => {
  const store = memoryAccountStore();
  const { service, contacted } = desktop(store, () => { throw new Error("entropy unavailable"); });
  try {
    await service.start();
    await assert.rejects(service.signIn(login), { errorCode: "INTERNAL" });
    assert.equal(store.peek(), null);
    assert.equal(contacted(), false);
  } finally {
    await service.dispose();
  }
});
