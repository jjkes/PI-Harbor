import { ControlCodeCreateRequestSchema, ControlCodeRedeemRequestSchema, type DeviceDescriptor } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { describe, expect, it } from "vitest";
import { FakeClock, FakeRelay, TEST_EMAIL, TEST_ORIGIN, TEST_PASSWORD } from "../../test/account-harness.js";
import { createNodeSigningPort } from "../node.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { mintControlCode } from "./control-code.js";
import { DefaultAccountService } from "./service.js";
import { cryptoSecretProtector, memoryAccountStore } from "./store.js";
import type { FetchLike } from "./transport.js";

const login = { email: TEST_EMAIL, password: TEST_PASSWORD };

function setup() {
  const clock = new FakeClock();
  const relay = new FakeRelay(clock);
  const codes = new Map<string, DeviceDescriptor>();
  const fetch: FetchLike = async (input, init) => {
    const path = new URL(input).pathname;
    if (!path.startsWith("/v1/control-codes")) return relay.fetch(input, init);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).has("authorization")).toBe(true);
    const body: unknown = JSON.parse(String(init?.body));
    if (path === "/v1/control-codes" && Value.Check(ControlCodeCreateRequestSchema, body)) {
      codes.set(body.code, body.device);
      return Response.json({ expiresAt: clock.iso(300_000) });
    }
    if (path === "/v1/control-codes/redeem" && Value.Check(ControlCodeRedeemRequestSchema, body)) {
      const device = codes.get(body.code);
      codes.delete(body.code);
      if (device) return Response.json({ device });
    }
    return Response.json({ code: "PAIRING_EXPIRED", message: "expired" }, { status: 404 });
  };
  function client(hostId: string | null, store = memoryAccountStore()) {
    const service = new DefaultAccountService({
      relayOrigin: TEST_ORIGIN, store, fetch, now: clock.now, hostId,
      crypto: nodeCrypto, signing: createNodeSigningPort(),
      protector: cryptoSecretProtector(nodeCrypto, new Uint8Array(32)),
      identityMode: hostId ? "full" : "controlOnly", platform: hostId ? "desktop" : "android",
    });
    return { service, store };
  }
  return { relay, client, codes };
}

describe("directed Host control", () => {
  it("rejects biased samples and keeps leading zeros", () => {
    const bytes = [255, 250, 0, 10, 20, 101, 102, 249];
    expect(mintControlCode({ ...nodeCrypto, randomBytes: (n) => Uint8Array.from(bytes.splice(0, n)) })).toBe("000129");
  });

  it("admits Android without a vault, persists only local consent and rejects removed peers", async () => {
    const { client, relay } = setup();
    const { service: host, store } = client("host_a");
    const { service: phone } = client(null);
    const { service: other } = client("host_b");
    await expect(phone.createControlCode()).rejects.toMatchObject({ state: "signedOut" });
    await host.signIn(login);
    await host.completeGenesis({ includeRecovery: false });
    await phone.signIn(login);
    expect(phone.getSnapshot().state).toBe("pendingPairing");
    const { code } = await phone.createControlCode();
    const id = phone.getSnapshot().deviceId ?? "";
    expect(code).toMatch(/^[0-9]{6}$/);
    await host.authorizeControlCode(code);
    expect(relay.records[1]?.entry).toMatchObject({
      kind: "device.add", body: { vaultAccess: false, via: "pairing", pairingId: expect.stringMatching(/^.{11}$/) },
    });
    await phone.refreshControlAuthorization();
    expect(phone.getSnapshot().state).toBe("trusted");
    await expect(phone.authorizeControlCode(code)).rejects.toMatchObject({ state: "trusted" });
    expect(host.canControlThisHost(id)).toBe(true);
    expect(store.peek()?.controlGrants?.[0]).not.toHaveProperty("code");
    await host.dispose();
    const resumed = client("host_a", store).service;
    await resumed.start();
    expect(resumed.getSnapshot().authorizedControllerIds).toEqual([id]);
    await other.signIn(login);
    await resumed.authorizeControlCode((await other.createControlCode()).code);
    await other.refreshControlAuthorization();
    expect(other.canControlThisHost(id)).toBe(false);
    await other.authorizeControlCode((await resumed.createControlCode()).code);
    expect(other.canControlThisHost(resumed.getSnapshot().deviceId ?? "")).toBe(true);
    expect(relay.records).toHaveLength(3);
    const stale = await phone.createControlCode();
    await resumed.removeDevice(id);
    expect(resumed.canControlThisHost(id)).toBe(false);
    await expect(resumed.authorizeControlCode(stale.code)).rejects.toThrow();
    expect(relay.records).toHaveLength(4);
    await phone.refreshControlAuthorization();
    expect(phone.getSnapshot().state).toBe("removed");
  });

  it("rejects self, invalid input and substituted keys before signing", async () => {
    const { client, codes, relay } = setup();
    const host = client("host_a").service;
    const phone = client(null).service;
    await host.signIn(login);
    await host.completeGenesis({ includeRecovery: false });
    await phone.signIn(login);
    await expect(host.authorizeControlCode("12345 ")).rejects.toMatchObject({ marker: "invalid_request" });
    await expect(host.authorizeControlCode((await host.createControlCode()).code)).rejects.toThrow();
    const { code } = await phone.createControlCode();
    const device = codes.get(code);
    if (!device) throw new Error("missing descriptor");
    codes.set(code, { ...device, noisePub: device.signPub });
    await expect(host.authorizeControlCode(code)).rejects.toThrow();
    expect(host.getSnapshot().authorizedControllerIds).toEqual([]);
    expect(relay.records).toHaveLength(1);
  });
});
