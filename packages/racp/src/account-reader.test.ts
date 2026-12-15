import { RACP_OPERATIONS, type RacpEventEnvelope, type RacpEventKind } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import { RacpClient, RacpServer, type ConnectionAuth } from "./index.js";
import { ACCOUNT_HOST_EVENT_KINDS } from "./operations.js";
import { buildHost, fakeOperations, MemoryLink, summary } from "./test-harness.js";

function setup() {
  const { host, sessions, foundMessages } = buildHost();
  const operations = fakeOperations(sessions);
  const server = new RacpServer({
    agentHost: host, operations, hostId: "desktop", serverVersion: "1", log: () => undefined,
  });
  const events: RacpEventEnvelope[] = [];
  async function connect(auth: ConnectionAuth = {
    kind: "account-device", accountId: "account", deviceId: "phone", routeId: "route",
    principal: { subject: "relay:account:phone", roles: ["owner"], pairedDevice: true, approverOverride: true },
  }) {
    const link = new MemoryLink();
    const connection = server.accept(auth, link.serverSide());
    if (!connection) throw new Error("connection refused");
    const client = new RacpClient({
      transport: async () => link.clientSide(), client: { name: "reader", version: "1" },
      onEvent: (event) => events.push(event),
    });
    await client.connect();
    return { client, connection };
  }
  return { host, sessions, operations, server, events, connect, foundMessages };
}

describe("account-device session reader", () => {
  it("limits an overprivileged principal to viewer and delivers only the requested session events", async () => {
    const { host, sessions, connect, events } = setup();
    sessions.set("native-pi:local", summary("native-pi:local"));
    sessions.set("remote:other", summary("remote:other"));
    const { client, connection } = await connect();
    try {
      expect(connection.principal).toMatchObject({ roles: ["viewer"], pairedDevice: false, connectionId: connection.id });
      expect(connection.principal.approverOverride).toBeUndefined();
      expect(client.initialized?.principal).toEqual({ subject: "relay:account:phone", roles: ["viewer"] });
      expect(client.initialized?.capabilities).toMatchObject({
        eventKindFilter: true, hostEvents: false, serverRequests: false, history: false, remoteHostProfile: false,
        queueResume: false,
      });
      await expect(client.request("connection/ping")).resolves.toMatchObject({ ok: true });
      await expect(client.resumeQueue("s1")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      await expect(client.request("queue/resume", { sessionId: "s1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(client.request("session/list")).resolves.toMatchObject({ sessions: [{ id: "s1" }] });
      await expect(client.request("session/attach", { sessionId: "s1" })).resolves.toMatchObject({ role: "viewer" });
      const { subscriptionId } = await client.request<{ subscriptionId: string }>("events/subscribe", {
        scope: "session", sessionId: "s1", kinds: ["session.changed"],
      });
      host.publishSessionChange("session.changed", summary("other"));
      host.publishSessionChange("session.changed", summary("s1"));
      await expect(client.request("events/ack", { subscriptionId, sequence: 1 })).resolves.toEqual({ ok: true });
      expect(events).toMatchObject([{ scope: "session", sessionId: "s1", kind: "session.changed" }]);
      await expect(client.request("events/unsubscribe", { subscriptionId })).resolves.toEqual({ removed: true });
      expect(host.hub.subscriptionCount()).toBe(0);
    } finally { await client.close(); }
  });

  it("lets an account reader filter a host-scope notification stream and hides non-local sessions", async () => {
    const { host, sessions, connect, events } = setup();
    sessions.set("native-pi:x", summary("native-pi:x"));
    sessions.set("remote:x", summary("remote:x"));
    const { client } = await connect();
    try {
      // §6.3: the background host subscription names the notification kinds it needs.
      const { subscriptionId } = await client.request<{ subscriptionId: string }>("events/subscribe", {
        scope: "host", kinds: [...ACCOUNT_HOST_EVENT_KINDS],
      });
      const sessionEvent = (sessionId: string, kind: string) =>
        host.hub.publish({ scope: "session", sessionId, revision: 1, kind: kind as RacpEventKind, payload: {} });
      sessionEvent("s1", "approval.requested");
      sessionEvent("s1", "turn.completed");
      sessionEvent("s1", "item.started");
      sessionEvent("s1", "item.delta");
      sessionEvent("native-pi:x", "approval.requested");
      host.hub.publish({ scope: "host", sessionId: "remote:x", revision: 1, kind: "session.changed", payload: {} });
      host.publishSessionChange("session.changed", summary("s1"));
      host.publishSessionChange("session.changed", summary("native-pi:x"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(events.map((event) => [event.scope, event.sessionId, event.kind])).toEqual([
        ["session", "s1", "approval.requested"],
        ["session", "s1", "turn.completed"],
        ["session", "s1", "session.changed"],
        ["host", "s1", "session.changed"],
      ]);
      await expect(client.request("events/ack", { subscriptionId, sequence: 1 })).resolves.toEqual({ ok: true });
      await expect(client.request("events/unsubscribe", { subscriptionId })).resolves.toEqual({ removed: true });
      expect(host.hub.subscriptionCount()).toBe(0);
    } finally { await client.close(); }
  });

  it("refuses host-scope subscriptions without notification kinds or with bulk kinds", async () => {
    const { host, connect, events } = setup();
    const { client } = await connect();
    try {
      for (const params of [
        { scope: "host" },
        { scope: "host", sessionId: "s1", kinds: ["approval.requested"] },
        { scope: "host", kinds: ["item.delta"] },
        { scope: "host", kinds: ["session.changed", "item.started"] },
        { scope: "host", kinds: ["turn.queued"] },
      ]) {
        await expect(client.request("events/subscribe", params), JSON.stringify(params)).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      expect(host.hub.subscriptionCount()).toBe(0);
      expect(events).toEqual([]);
    } finally { await client.close(); }
  });

  it("denies every other catalog operation, privileged attachment and server-initiated questions", async () => {
    const { client, connection } = await setup().connect();
    try {
      const allowed = new Set([
        "connection/initialize", "connection/ping", "session/list", "session/attach", "session/findMessage",
        "events/subscribe", "events/ack", "events/unsubscribe",
      ]);
      for (const method of Object.keys(RACP_OPERATIONS)) {
        if (!allowed.has(method)) await expect(client.request(method, {}), method).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      for (const role of ["controller", "approver", "owner"]) {
        await expect(client.request("session/attach", { sessionId: "s1", role })).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      await expect(connection.request("input/request", {}, 100)).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally { await client.close(); }
  });

  it("rechecks current visibility on attach and subscribe, independent of the host session store", async () => {
    const { host, sessions, operations, connect } = setup();
    sessions.set("native-pi:x", summary("native-pi:x"));
    sessions.set("remote:x", summary("remote:x"));
    const { client } = await connect();
    try {
      await client.request("session/attach", { sessionId: "s1" });
      operations.sessions.list = async () => [...sessions.values()].filter(({ id }) => id !== "s1");
      for (const sessionId of ["s1", "native-pi:x", "remote:x", "absent"]) {
        await expect(client.request("session/attach", { sessionId })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(client.request("events/subscribe", { scope: "session", sessionId })).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      for (const params of [{ scope: "host" }, { scope: "host", sessionId: "s1" }, { scope: "session" }]) {
        await expect(client.request("events/subscribe", params)).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      expect(host.hub.subscriptionCount()).toBe(0);
    } finally { await client.close(); }
  });

  it("refuses a pairing exchange without a device authenticator", async () => {
    const { client } = await setup().connect({ kind: "pairing", tokenHash: "test", principal: { subject: "pair", roles: [] } });
    try {
      await expect(client.request("connection/pair", {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally { await client.close(); }
  });
  it("answers session/findMessage only for a visible session and never discloses other sessions", async () => {
    const { connect, foundMessages } = setup();
    const { client } = await connect();
    try {
      foundMessages.set("s1:row-1", "turn_1");
      foundMessages.set("s2:row-1", "turn_other");
      await expect(client.request("session/findMessage", { sessionId: "s1", userMessageId: "row-1" }))
        .resolves.toEqual({ found: true, turnId: "turn_1" });
      await expect(client.request("session/findMessage", { sessionId: "s1", userMessageId: "row-missing" }))
        .resolves.toEqual({ found: false });
      await expect(client.request("session/findMessage", { sessionId: "s1", userMessageId: "" }))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(client.request("session/findMessage", { sessionId: "s1", userMessageId: "row-1", extra: true }))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const sessionId of ["s2", "native-pi:x", "remote:x", "absent"]) {
        await expect(client.request("session/findMessage", { sessionId, userMessageId: "row-1" }))
          .rejects.toMatchObject({ code: "FORBIDDEN" });
      }
    } finally { await client.close(); }
  });

});
