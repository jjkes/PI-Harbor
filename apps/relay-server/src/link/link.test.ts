import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import type { TokenResponse } from "@pi-harbor/shared/relay";
import {
  createTestDevice,
  login,
  openChain,
  registerAccount,
  startTestRelay,
  type TestDevice,
  type TestRelay,
} from "../http/test-harness.js";
import { TestLink, connect, socketFor } from "./test-link.js";

/*
 * `GET /v1/link` (detailed design §2.8): one authenticated long connection per
 * device, presence, and route forwarding with a credit window. The relay is the
 * transport, never a party to the end-to-end channel, so the payloads here are
 * opaque bytes and the tests assert forwarding, not content.
 */

const AT = "2026-01-01T00:00:00.000Z";
/** The next `presence.changed` that says this device is online and sharing. */
async function waitSharing(link: TestLink, deviceId: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const frame = await link.nextFrame("presence.changed");
    if (frame.type === "presence.changed" && frame.deviceId === deviceId && frame.sharing && frame.online) return;
  }
  throw new Error(`never saw ${deviceId} come online as sharing`);
}

/** Both ends report sharing, and each has seen the other: routes need both facts. */
async function share(alpha: TestLink, beta: TestLink, alphaId: string, betaId: string): Promise<void> {
  alpha.send({ type: "presence.set", sharing: true });
  beta.send({ type: "presence.set", sharing: true });
  await waitSharing(alpha, betaId);
  await waitSharing(beta, alphaId);
}

function routeId(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * A second device on the same account. It logs in (which creates a `pending`
 * row) and then a `device.add` entry admits it, so the relay reports it
 * `active` the way a paired device really is.
 */
async function secondDevice(
  relay: TestRelay,
  credentials: { email: string; password: string },
): Promise<{ device: TestDevice; tokens: TokenResponse }> {
  const device = createTestDevice({ label: "Second Mac" });
  const response = await login(relay, credentials, device);
  if (response.status !== 200) throw new Error(`login failed: ${response.status} ${response.text}`);
  relay.db.connection
    .prepare("UPDATE devices SET relay_state = 'active' WHERE device_id = ?")
    .run(device.deviceId);
  return { device, tokens: JSON.parse(response.text) as TokenResponse };
}

describe("GET /v1/link", () => {
  it("authenticates a device and reports it ready", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      const link = await connect(relay, device, tokens);
      expect(link.socket.readyState).toBe(WebSocket.OPEN);
      link.close();
    } finally {
      await relay.close();
    }
  });

  it("refuses a signature from a device that does not hold the key", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      const socket = await socketFor(relay);
      const link = new TestLink(socket, device, relay.origin);
      link.send({ type: "link.hello", accessToken: tokens.accessToken, deviceId: device.deviceId });
      await link.nextFrame("link.challenge");
      link.send({ type: "link.auth", sig: "A".repeat(86) });
      const error = await link.nextFrame("error");
      expect(error.type).toBe("error");
      const closed = await link.waitClosed();
      expect(closed.code).toBeGreaterThanOrEqual(1000);
    } finally {
      await relay.close();
    }
  });

  it("keeps one connection per device and evicts the older one", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      const first = await connect(relay, device, tokens);
      const second = await connect(relay, device, tokens);
      const closed = await first.waitClosed();
      expect(closed.code).toBe(1000);
      expect(second.socket.readyState).toBe(WebSocket.OPEN);
      second.close();
    } finally {
      await relay.close();
    }
  });

  it("forwards presence to the account's other devices", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      const beta = await connect(relay, other.device, other.tokens);

      alpha.send({ type: "presence.set", sharing: true });
      const changed = await beta.nextFrame("presence.changed");
      expect(changed.type).toBe("presence.changed");
      if (changed.type === "presence.changed") {
        expect(changed.online).toBe(true);
      }
      await waitSharing(beta, first.deviceId);
      alpha.close();
      beta.close();
    } finally {
      await relay.close();
    }
  });

  it("opens a route and forwards opaque bytes both ways", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      const beta = await connect(relay, other.device, other.tokens);
      await share(alpha, beta, first.deviceId, other.device.deviceId);

      const id = routeId();
      const hs1 = randomBytes(64).toString("base64url");
      alpha.send({ type: "route.open", routeId: id, to: other.device.deviceId, hs1 });
      const incoming = await beta.nextFrame("route.incoming");
      expect(incoming.type).toBe("route.incoming");
      if (incoming.type === "route.incoming") {
        expect(incoming.routeId).toBe(id);
        expect(incoming.hs1).toBe(hs1);
        expect(incoming.from).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
      }

      const hs2 = randomBytes(64).toString("base64url");
      beta.send({ type: "route.accept", routeId: id, hs2 });
      const accepted = await alpha.nextFrame("route.accept");
      expect(accepted.type).toBe("route.accept");

      const payload = randomBytes(64);
      alpha.sendData(id, payload);
      const forwarded = await beta.next((event) => event.binary);
      expect(forwarded.bytes.subarray(18).equals(payload)).toBe(true);

      alpha.close();
      beta.close();
    } finally {
      await relay.close();
    }
  });

  it("forwards route.credit to the peer", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      const beta = await connect(relay, other.device, other.tokens);
      await share(alpha, beta, first.deviceId, other.device.deviceId);

      const id = routeId();
      alpha.send({ type: "route.open", routeId: id, to: other.device.deviceId, hs1: randomBytes(64).toString("base64url") });
      const incoming = await beta.nextFrame("route.incoming");
      expect(incoming.type).toBe("route.incoming");
      beta.send({ type: "route.accept", routeId: id, hs2: randomBytes(64).toString("base64url") });
      await alpha.nextFrame("route.accept");

      const wireBytes = 64 + 18;
      alpha.sendData(id, randomBytes(64));
      await beta.next((event) => event.binary);
      beta.send({ type: "route.credit", routeId: id, bytes: wireBytes });
      const credit = await alpha.nextFrame("route.credit");
      expect(credit.type).toBe("route.credit");
      if (credit.type === "route.credit") {
        expect(credit.routeId).toBe(id);
        expect(credit.bytes).toBe(wireBytes);
      }

      alpha.close();
      beta.close();
    } finally {
      await relay.close();
    }
  });

  it("rejects a route to a device that is not connected", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      alpha.send({ type: "presence.set", sharing: true });

      const id = routeId();
      alpha.send({
        type: "route.open",
        routeId: id,
        to: other.device.deviceId,
        hs1: randomBytes(64).toString("base64url"),
      });
      const rejected = await alpha.nextFrame("route.reject");
      expect(rejected.type).toBe("route.reject");
      if (rejected.type === "route.reject") expect(rejected.code).toBe("PEER_OFFLINE");
      alpha.close();
    } finally {
      await relay.close();
    }
  });

  it("relays p2p candidates to the peer and stops forwarding once they are direct", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      const beta = await connect(relay, other.device, other.tokens);
      await share(alpha, beta, first.deviceId, other.device.deviceId);

      const id = routeId();
      alpha.send({
        type: "route.open",
        routeId: id,
        to: other.device.deviceId,
        hs1: randomBytes(64).toString("base64url"),
      });
      await beta.nextFrame("route.incoming");
      beta.send({ type: "route.accept", routeId: id, hs2: randomBytes(64).toString("base64url") });
      await alpha.nextFrame("route.accept");

      const candidates = [{ kind: "tcp" as const, host: "192.0.2.10", port: 51000, expiresAt: AT }];
      alpha.send({ type: "p2p.offer", routeId: id, candidates });
      const offer = await beta.nextFrame("p2p.offer");
      expect(offer.type).toBe("p2p.offer");

      // The peer confirms the direct path: the relay stops carrying payloads.
      beta.send({ type: "p2p.connected", routeId: id });
      alpha.sendData(id, randomBytes(32));
      const unexpected = await Promise.race([
        beta.next((event) => event.binary).then(() => "forwarded" as const),
        new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 300)),
      ]);
      expect(unexpected).toBe("quiet");

      alpha.close();
      beta.close();
    } finally {
      await relay.close();
    }
  });

  it("closes a connection that sends an oversized frame", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const device = createTestDevice();
      const { tokens } = await registerAccount(relay, device);
      const link = await connect(relay, device, tokens);
      link.socket.send("x".repeat(70 * 1024));
      const closed = await link.waitClosed();
      expect(closed.code).toBe(1009);
    } finally {
      await relay.close();
    }
  });

  it("writes one audit row when a route closes", async () => {
    const relay = await startTestRelay({ openSignup: true });
    try {
      const first = createTestDevice();
      const { credentials, tokens } = await registerAccount(relay, first);
      await openChain(relay, first, tokens);
      const other = await secondDevice(relay, credentials);

      const alpha = await connect(relay, first, tokens);
      const beta = await connect(relay, other.device, other.tokens);
      await share(alpha, beta, first.deviceId, other.device.deviceId);

      const id = routeId();
      alpha.send({
        type: "route.open",
        routeId: id,
        to: other.device.deviceId,
        hs1: randomBytes(64).toString("base64url"),
      });
      await beta.nextFrame("route.incoming");
      beta.send({ type: "route.accept", routeId: id, hs2: randomBytes(64).toString("base64url") });
      await alpha.nextFrame("route.accept");

      alpha.send({ type: "route.close", routeId: id, code: "BYE" });
      await beta.nextFrame("route.close");
      await new Promise((resolve) => setTimeout(resolve, 100));

      const row = relay.db.connection
        .prepare("SELECT kind, outcome, route_id FROM audit_events WHERE route_id = ?")
        .get(id);
      expect(row).toBeDefined();
      expect(String(row?.route_id)).toBe(id);
      alpha.close();
      beta.close();
    } finally {
      await relay.close();
    }
  });
});
