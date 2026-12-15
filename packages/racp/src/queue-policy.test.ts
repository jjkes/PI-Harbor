import { RACP_DEFAULT_POLICY } from "@pi-harbor/shared";
import { describe, expect, it, vi } from "vitest";

import { createPolicyStore, RacpClient, RacpServer, type RacpServerOptions } from "./index.js";
import { buildHost, credentialStore, fakeOperations, harness, MemoryLink, OWNER_TOKEN, VIEWER_TOKEN } from "./test-harness.js";

describe("queue/resume", () => {
  it("negotiates resume, checks roles and validates the command before asking the Host", async () => {
    const { connect } = await harness();
    const { client } = await connect(OWNER_TOKEN);
    const viewer = await connect(VIEWER_TOKEN);
    try {
      expect(client.initialized?.capabilities.queueResume).toBe(true);
      await expect(viewer.client.request("queue/resume", { sessionId: "s1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(client.request("queue/resume", { sessionId: "" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(client.request("queue/resume", { sessionId: "s1", force: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(client.resumeQueue("s1")).resolves.toEqual({ released: false, queued: 0 });
    } finally {
      await client.close();
      await viewer.client.close();
    }
  });
});

function setup(policy?: RacpServerOptions["policy"]) {
  const { host, sessions } = buildHost();
  const server = new RacpServer({
    agentHost: host, operations: fakeOperations(sessions), policy, hostId: "host", serverVersion: "1", log: () => undefined,
  });
  async function connect() {
    const { authenticator } = await credentialStore();
    const auth = await authenticator.authenticate({ authorization: `Bearer ${OWNER_TOKEN}`, urlHasToken: false, connectionId: "pending" });
    const link = new MemoryLink();
    if (!auth || !server.accept(auth, link.serverSide())) throw new Error("connection refused");
    const client = new RacpClient({ transport: async () => link.clientSide(), client: { name: "test", version: "1" } });
    await client.connect();
    return client;
  }
  return { host, server, connect };
}

describe("RACP policy", () => {
  it("reads the Host policy by default and supports a legacy partial override", () => {
    const { host, server } = setup();
    expect(server.policy).toBe(host.policy);
    expect(setup({ approvalLifetimeMs: 100 }).server.policy).toEqual({ ...RACP_DEFAULT_POLICY, approvalLifetimeMs: 100 });
  });

  it("publishes immutable changes and rejects invalid updates without notifying", () => {
    const store = createPolicyStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const previous = store.get();
    expect(previous).toEqual(RACP_DEFAULT_POLICY);
    expect(Object.isFrozen(previous)).toBe(true);
    store.update({ approvalLifetimeMs: 100 });
    expect(listener).toHaveBeenCalledWith({ ...previous, approvalLifetimeMs: 100 }, previous);
    expect(() => store.update({ approvalLifetimeMs: 0 })).toThrow();
    expect(store.get().approvalLifetimeMs).toBe(100);
    unsubscribe();
    store.update({ approvalLifetimeMs: 200 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("updates the ceiling for an existing connection and subsequent handshakes", async () => {
    const policy = createPolicyStore({ applyCeilingToPairedDevices: true, remoteMaxPermissionMode: "auto" });
    const { connect } = setup(policy);
    const client = await connect();
    try {
      expect(client.initialized?.policy).toEqual(policy.get());
      await client.request("session/configure", { sessionId: "s1", permissionMode: "auto" });
      policy.update({ remoteMaxPermissionMode: "ask" });
      await expect(client.request("session/configure", { sessionId: "s1", permissionMode: "auto" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      const next = await connect();
      try { expect(next.initialized?.policy).toEqual(policy.get()); } finally { await next.close(); }
    } finally { await client.close(); }
  });
});
