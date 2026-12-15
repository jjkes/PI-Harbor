import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-harbor/shared");
const { harness, MemoryLink, OWNER_TOKEN } = await import("@pi-harbor/racp/test-harness");
const { createRemoteHostsBoot } = await import("../electron/main/bootstrap/remote-hosts.ts");
const { createBackendRouter, makeRemoteSessionId } = await import("../electron/main/remote/backend-router.ts");
const { createRacpRemoteHostClient } = await import("../electron/main/remote/racp-remote-host-client.ts");

const clientInfo = { name: "desktop-reader", version: "0.15.0" };
const key = "relay-peer";
const id = makeRemoteSessionId(key, "s1");
const paired = { hostKey: "paired", label: "Paired", url: "wss://paired.invalid", deviceToken: OWNER_TOKEN };
const unavailable = { errorCode: "AGENT_UNAVAILABLE" };

async function fixture(t) {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "boot-relay-"));
  const router = createBackendRouter();
  const ordinary = await harness({ operations: {
    workspaceTools: { shell: async () => ({ id: "bash" }), execute: async () => ({ ok: true, content: "" }),
      abort: async () => {}, disconnect: async () => {} },
    workspaceFiles: { read: async () => ({ content: "" }) },
  } });
  const peer = await harness();
  const warnings = [];
  const boot = createRemoteHostsBoot({
    dataDir, router, clientInfo, emit() {}, confirmTerminalOpen: async () => false,
    log(level, message, data) { if (level === "warn") warnings.push({ message, data }); },
    encryption: {
      isAvailable: () => true,
      encryptString: value => Buffer.from(value),
      decryptString: bytes => bytes.toString("utf8"),
    },
    buildAdapter: record => createRacpRemoteHostClient({
      clientInfo,
      transport: async () => {
        const auth = await ordinary.authenticator.authenticate({
          authorization: `Bearer ${record.deviceToken}`, urlHasToken: false, connectionId: "paired",
        });
        const link = new MemoryLink();
        assert.ok(ordinary.server.accept(auth, link.serverSide()));
        return link.clientSide();
      },
    }),
  });
  t.after(async () => {
    try { await boot.closeAll(); }
    finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  const host = { deviceId: "peer", hostId: "host_test", label: "Other Desktop", online: true };
  const presence = { online: true, sharing: true };
  const snapshot = {
    state: "trusted", accountId: "account", deviceId: "local", genesisHash: "genesis",
    sharingEnabled: true, relayReachable: true, hosts: [host], devicePresence: new Map([["peer", presence]]),
  };
  const links = [];
  const account = {
    getSnapshot: () => snapshot,
    transportFactory: deviceId => async () => {
      assert.equal(deviceId, "peer");
      const link = new MemoryLink();
      links.push(link);
      assert.ok(peer.server.accept({
        kind: "account-device", accountId: snapshot.accountId, deviceId: "local", routeId: "route",
        principal: { subject: "relay:account:local", roles: ["viewer"], pairedDevice: false },
      }, link.serverSide()));
      return link.clientSide();
    },
  };
  return { boot, router, account, snapshot, presence, host, links, warnings };
}

test("paired and account hosts coexist; only a reachable, sharing ledger peer can open a reader", async t => {
  const { boot, router, account, snapshot, presence, host, links, warnings } = await fixture(t);
  await boot.registry.upsert(paired);
  assert.equal(await boot.open(), 1, JSON.stringify(warnings));
  const pairedId = makeRemoteSessionId(paired.hostKey, "s1");
  const backend = sessionId => router.resolveBackend(IPC.invoke.sessionGet, [{ id: sessionId }]);
  assert.ok(backend(pairedId));
  snapshot.devicePresence.set("unknown", { online: true, sharing: true });
  snapshot.sharingEnabled = false;
  boot.syncRelayHosts(account);
  assert.deepEqual((await boot.list()).map(row => row.hostKey), [paired.hostKey]);
  snapshot.sharingEnabled = true;
  for (const [source, field] of [[host, "online"], [presence, "online"], [presence, "sharing"], [snapshot, "relayReachable"]]) {
    source[field] = false;
    boot.syncRelayHosts(account);
    const hosts = await boot.list();
    assert.deepEqual(hosts.map(row => row.hostKey), [paired.hostKey, key]);
    assert.equal(hosts[1].transport, "relay");
    assert.equal(hosts[1].status, "disconnected");
    await assert.rejects(boot.reconnectHost(key), unavailable);
    assert.equal(links.length, 0);
    source[field] = true;
  }
  boot.syncRelayHosts(account);
  // Join the automatic connection before it completes.
  assert.equal((await boot.reconnectHost(key)).status, "connected");
  assert.equal(links.length, 1);
  assert.deepEqual(boot.sessionSummaries().map(row => row.id).sort(), [pairedId, id].sort());
  const [row] = await boot.sessions(key);
  assert.equal(row.id, id);
  assert.equal(row.capabilities.canPrompt, false);
  const { value } = await router.route(IPC.invoke.sessionGet, [{ id }]);
  assert.equal(value.session.id, id);
  assert.equal(value.session.capabilities.canUseTerminal, false);

  // A reader is not a second path into the paired registry or a forwarding hop.
  await assert.rejects(boot.addHost({ ...paired, hostKey: key }), { errorCode: "FORBIDDEN" });
  await assert.rejects(boot.removeHost(key), { errorCode: "FORBIDDEN" });
  assert.deepEqual((await boot.registry.list()).map(record => record.hostKey), [paired.hostKey]);
  assert.ok(backend(id));
  assert.deepEqual((await boot.listSessions()).map(session => session.id), [pairedId]);
  await assert.rejects(boot.readHistory(id, 10), { errorCode: "LIVE_WORK_SESSION_UNAVAILABLE" });
  assert.equal(boot.subscribeSession(id, () => {}), null);
  await assert.rejects(boot.createSession({ hostKey: key, projectId: "proj" }), { errorCode: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(boot.workspaceFiles(key, { path: "/" }), { errorCode: "FORBIDDEN" });
  await assert.rejects(boot.syncProviders({ hostKey: key }), unavailable);
  const requests = links[0].toServer.map(frame => JSON.parse(frame));
  const offer = requests.find(({ method }) => method === "connection/initialize").params.capabilities;
  assert.equal(offer.relayText, true);
  assert.equal(offer.relayStop, true);
  for (const channel of [IPC.invoke.agentPrompt, IPC.invoke.agentStop, IPC.invoke.agentQueuePush,
    IPC.invoke.agentQueueList, IPC.invoke.agentQueueResume]) {
    await assert.rejects(router.route(channel, [{ sessionId: id }]), { errorCode: "CAPABILITY_UNAVAILABLE" });
  }
  assert.ok(requests.some(({ method }) => method === "session/attach"));
  for (const { method, params } of requests) {
    assert.ok(["connection/initialize", "notifications/initialized", "connection/ping", "session/list", "session/attach", "events/subscribe",
      "events/ack", "events/unsubscribe"].includes(method), method);
    if (method === "events/subscribe") assert.equal(params.scope, "session");
  }

  presence.sharing = false;
  boot.syncRelayHosts(account);
  assert.equal(backend(id), null);
  assert.equal(links[0].isOpen, false);
  assert.deepEqual(boot.sessionSummaries().map(session => session.id), [pairedId]);
  boot.syncRelayHosts(null);
  assert.deepEqual((await boot.list()).map(row => row.hostKey), [paired.hostKey]);
  assert.ok(backend(pairedId));
});

test("a relay peer with the wrong Host ID publishes no sessions or routes", async t => {
  const { boot, router, account, host, links } = await fixture(t);
  host.hostId = "different-ledger-host";
  boot.syncRelayHosts(account);
  await assert.rejects(boot.reconnectHost(key), unavailable);
  assert.equal((await boot.list())[0].status, "action-required");
  assert.equal(links[0].isOpen, false);
  assert.deepEqual(links[0].toServer.map(frame => JSON.parse(frame).method), [
    "connection/initialize", "notifications/initialized",
  ]);
  await assert.rejects(boot.sessions(key), unavailable);
  assert.deepEqual(boot.sessionSummaries(), []);
  assert.equal(router.resolveBackend(IPC.invoke.sessionGet, [{ id }]), null);
  assert.deepEqual(await boot.registry.list(), []);
});

for (const reason of ["account switch", "shutdown"]) {
  test(`a transport arriving after ${reason} cannot resurrect the relay route`, async t => {
    const { boot, router, account, snapshot, links } = await fixture(t);
    const dialing = Promise.withResolvers();
    const transport = Promise.withResolvers();
    const connectPeer = account.transportFactory;
    account.transportFactory = () => () => {
      dialing.resolve();
      return transport.promise;
    };
    boot.syncRelayHosts(account);
    const rejected = assert.rejects(boot.reconnectHost(key), unavailable);
    await dialing.promise;
    const backend = () => router.resolveBackend(IPC.invoke.sessionGet, [{ id }]);
    let current = null;
    if (reason === "account switch") {
      // Reuse the same service, device key and presence. Only the account changed.
      snapshot.accountId = "another-account";
      account.transportFactory = connectPeer;
      boot.syncRelayHosts(account);
      assert.equal((await boot.reconnectHost(key)).status, "connected");
      current = backend();
      assert.ok(current);
    } else {
      await boot.closeAll();
    }
    const late = new MemoryLink();
    transport.resolve(late.clientSide());
    await rejected;
    assert.equal(late.isOpen, false);
    assert.deepEqual(late.toServer, []);
    assert.equal(backend(), current);
    assert.deepEqual(boot.sessionSummaries().map(session => session.id), current ? [id] : []);
    assert.deepEqual((await boot.list()).map(row => row.status), current ? ["connected"] : []);
    if (current) assert.equal(links[0].isOpen, true);
  });
}
