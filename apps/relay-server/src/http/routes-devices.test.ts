import { type RelayDevice, RelayDeviceSchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { createTestDevice, errorOf, login, parse, registerAccount, startTestRelay, type TestRelay } from "./test-harness.js";

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

async function start(): Promise<TestRelay> {
  const relay = await startTestRelay({ openSignup: true });
  relays.push(relay);
  return relay;
}

interface ListBody {
  readonly devices: readonly RelayDevice[];
}

describe("device endpoints", () => {
  it("shows an active device the whole account and a pending device only itself", async () => {
    const relay = await start();
    const desktop = createTestDevice({ label: "desktop", platform: "desktop" });
    const { credentials, tokens } = await registerAccount(relay, desktop);
    // The trust chain admits a device; this test is about visibility, not folding.
    relay.db.connection.prepare("UPDATE devices SET relay_state = 'active'").run();

    const phone = createTestDevice({ label: "phone", platform: "android" });
    const phoneTokens = parse<{ accessToken: string }>(await login(relay, credentials, phone));

    const asDesktop = await relay.request("/v1/devices", { token: tokens.accessToken });
    expect(asDesktop.status).toBe(200);
    const desktopView = parse<ListBody>(asDesktop);
    expect(desktopView.devices).toHaveLength(2);
    for (const device of desktopView.devices) expect(Value.Check(RelayDeviceSchema, device)).toBe(true);
    expect(desktopView.devices.find((device) => device.deviceId === phone.deviceId)?.relayState).toBe("pending");

    const asPhone = await relay.request("/v1/devices", { token: phoneTokens.accessToken });
    const phoneView = parse<ListBody>(asPhone);
    expect(phoneView.devices).toHaveLength(1);
    expect(phoneView.devices[0]?.deviceId).toBe(phone.deviceId);
  });

  it("records the platform and client version a device reports", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const patched = await relay.request("/v1/devices/self", {
      method: "PATCH",
      token: tokens.accessToken,
      body: { platform: "android", clientVersion: "0.3.3" },
    });
    expect(patched.status).toBe(200);
    const body = parse<RelayDevice>(patched);
    expect(Value.Check(RelayDeviceSchema, body)).toBe(true);
    expect(body.platform).toBe("android");
    expect(body.clientVersion).toBe("0.3.3");
    expect(body.relayState).toBe("pending");
  });

  it("lets an active device clear a pending one, and nothing else", async () => {
    const relay = await start();
    const desktop = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, desktop);
    relay.db.connection.prepare("UPDATE devices SET relay_state = 'active'").run();
    const phone = createTestDevice();
    const phoneTokens = parse<{ accessToken: string }>(await login(relay, credentials, phone));

    const byPending = await relay.request(`/v1/devices/${desktop.deviceId}`, {
      method: "DELETE",
      token: phoneTokens.accessToken,
    });
    expect(byPending.status).toBe(403);
    expect(errorOf(byPending).code).toBe("DEVICE_PENDING");

    const removed = await relay.request(`/v1/devices/${phone.deviceId}`, {
      method: "DELETE",
      token: tokens.accessToken,
    });
    expect(removed.status).toBe(204);
    expect(parse<ListBody>(await relay.request("/v1/devices", { token: tokens.accessToken })).devices).toHaveLength(1);
    // The cleared device's tokens die with its row.
    expect((await relay.request("/v1/devices", { token: phoneTokens.accessToken })).status).toBe(401);

    const again = await relay.request(`/v1/devices/${phone.deviceId}`, { method: "DELETE", token: tokens.accessToken });
    expect(again.status).toBe(404);
    expect(errorOf(again).code).toBe("RELAY_NOT_FOUND");

    const active = await relay.request(`/v1/devices/${desktop.deviceId}`, { method: "DELETE", token: tokens.accessToken });
    expect(active.status).toBe(403);
    expect(errorOf(active).code).toBe("RELAY_FORBIDDEN");
  });
});
