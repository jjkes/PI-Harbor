import type { DeviceDescriptor, TokenResponse } from "@pi-harbor/shared/relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTestDevice,
  errorOf,
  login,
  openChain,
  parse,
  registerAccount,
  startTestRelay,
  type TestRelay,
} from "./test-harness.js";

const CODE = "001234";
const CREATE = "/v1/control-codes";
const REDEEM = `${CREATE}/redeem`;
let relay: TestRelay;

beforeEach(async () => {
  relay = await startTestRelay({ openSignup: true });
});

afterEach(async () => {
  await relay.close();
});

async function account(platform = "darwin") {
  const desktop = createTestDevice({ platform, hostId: "test-host" });
  const { tokens, credentials } = await registerAccount(relay, desktop);
  await openChain(relay, desktop, tokens);
  const mobile = createTestDevice({ platform: "android" });
  const device = { ...mobile.descriptor, wrapPub: null };
  const response = await login(relay, credentials, { ...mobile, descriptor: device });
  expect(response.status).toBe(200);
  const phone = parse<TokenResponse>(response).accessToken;
  return { desktop, device, phone, host: tokens.accessToken, accountId: tokens.account.accountId };
}

function create(token: string, device: DeviceDescriptor, code = CODE) {
  return relay.request(CREATE, { token, body: { code, device } });
}

function redeem(token: string, code = CODE) {
  return relay.request(REDEEM, { token, body: { code } });
}

describe("control codes over HTTP", () => {
  it("returns the pending phone once to a desktop without admitting it or changing the ledger", async () => {
    const { accountId, phone, device, host } = await account();
    const created = await create(phone, device);
    expect(created.status).toBe(201);
    expect(parse(created)).toEqual({ expiresAt: "2026-01-01T00:05:00.000Z" });
    expect((await redeem(phone)).status).toBe(403);
    const responses = await Promise.all([redeem(host), redeem(host)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404]);
    for (const response of responses) {
      if (response.status === 200) expect(parse(response)).toEqual({ device });
      else expect(errorOf(response).code).toBe("PAIRING_EXPIRED");
    }
    expect((await redeem(host)).status).toBe(404);
    expect((await redeem(phone)).status).toBe(403);
    expect((await relay.trust.state(accountId))?.headSeq).toBe(0);
  });

  it("rejects cross-account lookups without consuming the original and allows separate namespaces", async () => {
    const first = await account();
    const second = await account();
    expect((await create(first.phone, first.device)).status).toBe(201);
    const foreign = await redeem(second.host);
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe((await redeem(second.host, "987654")).text);
    expect((await create(second.phone, second.device)).status).toBe(201);
    expect(parse(await redeem(second.host))).toEqual({ device: second.device });
    expect(parse(await redeem(first.host))).toEqual({ device: first.device });
  });

  it("replaces the previous code, refuses account collisions and self-redemption, and expires at five minutes", async () => {
    const { phone, device, host, desktop } = await account();
    expect((await create(phone, device)).status).toBe(201);
    expect((await create(host, desktop.descriptor)).status).toBe(409);
    expect((await create(phone, device, "000000")).status).toBe(201);
    const replaced = await redeem(host);
    expect(replaced.status).toBe(404);
    expect((await create(host, desktop.descriptor)).status).toBe(201);
    expect((await redeem(host)).text).toBe(replaced.text);
    relay.advance(5 * 60_000);
    const expired = await redeem(host, "000000");
    expect(expired.status).toBe(404);
    expect(expired.text).toBe(replaced.text);
    expect((await create(phone, device, "000000")).status).toBe(201);
  });

  it("requires exactly six ASCII digits and the authenticated descriptor", async () => {
    const { phone, device, host, desktop } = await account();
    for (const code of [123456, "12345", "1234567", "12 345", "\uff11\uff12\uff13\uff14\uff15\uff16"]) {
      expect((await relay.request(CREATE, { token: phone, body: { code, device } })).status).toBe(400);
      expect((await relay.request(REDEEM, { token: host, body: { code } })).status).toBe(400);
    }
    expect((await create(phone, desktop.descriptor)).status).toBe(400);
    expect((await create(phone, { ...device, signPub: desktop.signPub })).status).toBe(400);
    expect((await create(phone, { ...device, noisePub: desktop.descriptor.noisePub })).status).toBe(400);
    expect((await create(phone, { ...device, hostId: "pretend-host" })).status).toBe(400);
    expect((await redeem(host)).status).toBe(404);
  });

  it("limits account attempts, sends Retry-After and preserves the code through backoff", async () => {
    const { phone, device, host } = await account();
    expect((await create(phone, device)).status).toBe(201);
    for (let i = 0; i < 5; i++) expect((await redeem(host, "333333")).status).toBe(404);
    const limited = await redeem(host);
    expect(limited.status).toBe(429);
    expect(errorOf(limited).code).toBe("RELAY_RATE_LIMITED");
    expect(limited.headers.get("retry-after")).toBe("60");
    relay.advance(60_000);
    expect((await redeem(host)).status).toBe(200);
  });

  it("refuses the original session after logout", async () => {
    const { phone, device, host } = await account();
    expect((await create(phone, device)).status).toBe(201);
    const logout = await relay.request("/v1/auth/logout", { method: "POST", token: phone });
    expect(logout.status).toBeLessThan(300);
    expect((await redeem(host)).status).toBe(404);
    expect((await create(phone, device)).status).toBe(401);
  });

  it("rechecks signed-out and blocked state at redemption", async () => {
    const { phone, device, host, accountId } = await account();
    expect((await create(phone, device)).status).toBe(201);
    const setState = (signedOut: number, relayState: string) =>
      relay.db.query(
        "UPDATE devices SET signed_out = $1, relay_state = $2 WHERE account_id = $3 AND device_id = $4",
        [signedOut, relayState, accountId, device.deviceId],
      );
    await setState(1, "pending");
    expect((await redeem(host)).status).toBe(404);
    await setState(0, "pending");
    expect((await create(phone, device)).status).toBe(201);
    await setState(0, "blocked");
    expect((await redeem(host)).status).toBe(404);
  });

  it("does not let an active non-desktop redeem", async () => {
    const { phone, device, host } = await account("android");
    expect((await create(phone, device)).status).toBe(201);
    expect((await redeem(host)).status).toBe(404);
  });
});
