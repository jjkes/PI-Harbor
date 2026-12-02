import { randomBytes } from "node:crypto";
import { DeviceListResponseSchema, TokenResponseSchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeBase64Url } from "../base64url.js";
import { hashSetupCode } from "./routes-auth.js";
import {
  createTestDevice,
  errorOf,
  login,
  loginDevice,
  parse,
  registerAccount,
  startTestRelay,
  TEST_PASSWORD,
  type TestRelay,
  takeChallenge,
} from "./test-harness.js";

/*
 * The password paths run scrypt, fixed at N=2^15, r=8, p=3 (detailed design
 * §2.5): over a second per evaluation on a slow machine, and a login test does
 * several. The assertions are what these cases prove, not the time budget.
 */
vi.setConfig({ testTimeout: 60_000 });

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

async function start(options: { openSignup?: boolean } = { openSignup: true }): Promise<TestRelay> {
  const relay = await startTestRelay(options);
  relays.push(relay);
  return relay;
}

describe("account endpoints", () => {
  it("registers an account whose device starts pending", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);

    expect(Value.Check(TokenResponseSchema, tokens)).toBe(true);
    expect(tokens.accessToken.startsWith("pra_")).toBe(true);
    expect(tokens.refreshToken.startsWith("prr_")).toBe(true);
    expect(tokens.account.setupPending).toBe(true);
    expect(tokens.device.relayState).toBe("pending");
    expect(tokens.ledgerHead).toBeNull();

    const devices = await relay.request("/v1/devices", { token: tokens.accessToken });
    expect(devices.status).toBe(200);
    const body = parse<unknown>(devices);
    expect(Value.Check(DeviceListResponseSchema, body)).toBe(true);
    expect(parse<{ devices: unknown[] }>(devices).devices).toHaveLength(1);
  });

  it("closes registration unless open signup is enabled", async () => {
    const relay = await start({ openSignup: false });
    const challenge = await takeChallenge(relay);
    const device = createTestDevice();
    const response = await relay.request("/v1/auth/register", {
      body: { email: "a@example.com", password: TEST_PASSWORD, device: loginDevice(device, relay.origin, challenge) },
    });
    expect(response.status).toBe(404);
    expect(errorOf(response).code).toBe("RELAY_NOT_FOUND");
  });

  it("accepts a challenge once", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials } = await registerAccount(relay, device);
    const challenge = await takeChallenge(relay);

    const first = await login(relay, credentials, device, { challenge });
    expect(first.status).toBe(200);
    const replay = await login(relay, credentials, device, { challenge });
    expect(replay.status).toBe(401);
    expect(errorOf(replay).code).toBe("RELAY_AUTH_REQUIRED");
  });

  it("refuses a challenge older than 60 seconds", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials } = await registerAccount(relay, device);
    const challenge = await takeChallenge(relay);
    relay.advance(61_000);
    const response = await login(relay, credentials, device, { challenge });
    expect(response.status).toBe(401);
    expect(errorOf(response).code).toBe("RELAY_AUTH_REQUIRED");
  });

  it("returns one indistinguishable failure for a wrong password and an unknown email", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials } = await registerAccount(relay, device);
    const otherDevice = createTestDevice();

    const wrongPassword = await login(relay, { ...credentials, password: "definitely not it" }, otherDevice);
    const unknownEmail = await login(relay, { email: "nobody@example.com", password: TEST_PASSWORD }, otherDevice);

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(errorOf(wrongPassword)).toEqual(errorOf(unknownEmail));
  });

  it("rejects a login proof that another key signed, a wrong challenge, and a mismatched deviceId", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials } = await registerAccount(relay, device);
    const impostor = createTestDevice();

    // A proof over the right content, signed by a key that is not the descriptor's.
    const challenge = await takeChallenge(relay);
    const signedByOtherKey = await relay.request("/v1/auth/login", {
      body: {
        email: credentials.email,
        password: credentials.password,
        device: { descriptor: device.descriptor, proof: { challenge, sig: loginDevice(impostor, relay.origin, challenge).proof.sig } },
      },
    });
    expect(signedByOtherKey.status).toBe(401);
    expect(errorOf(signedByOtherKey).code).toBe("RELAY_AUTH_REQUIRED");

    // A proof over a challenge the relay never issued.
    const unissued = encodeBase64Url(randomBytes(32));
    const wrongChallenge = await relay.request("/v1/auth/login", {
      body: {
        email: credentials.email,
        password: credentials.password,
        device: { descriptor: device.descriptor, proof: { challenge: unissued, sig: loginDevice(device, relay.origin, unissued).proof.sig } },
      },
    });
    expect(wrongChallenge.status).toBe(401);

    // A descriptor whose deviceId is not the one its signing key derives.
    const mismatchChallenge = await takeChallenge(relay);
    const mismatched = await relay.request("/v1/auth/login", {
      body: {
        email: credentials.email,
        password: credentials.password,
        device: {
          descriptor: { ...device.descriptor, deviceId: impostor.deviceId },
          proof: { challenge: mismatchChallenge, sig: loginDevice(device, relay.origin, mismatchChallenge).proof.sig },
        },
      },
    });
    expect(mismatched.status).toBe(400);
    expect(errorOf(mismatched).code).toBe("RELAY_BAD_REQUEST");
  });

  it("rotates a refresh token and revokes the family when the old one is replayed", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);

    const rotated = await relay.request("/v1/auth/refresh", { body: { refreshToken: tokens.refreshToken } });
    expect(rotated.status).toBe(200);
    const second = parse<{ accessToken: string; refreshToken: string }>(rotated);
    expect(second.refreshToken).not.toBe(tokens.refreshToken);
    expect(Value.Check(TokenResponseSchema, parse<unknown>(rotated))).toBe(true);

    // The replay is what a stolen token looks like: the family dies with it.
    const replay = await relay.request("/v1/auth/refresh", { body: { refreshToken: tokens.refreshToken } });
    expect(replay.status).toBe(401);
    expect(errorOf(replay).code).toBe("RELAY_AUTH_REQUIRED");

    const afterReplay = await relay.request("/v1/auth/refresh", { body: { refreshToken: second.refreshToken } });
    expect(afterReplay.status).toBe(401);
    const revokedToken = await relay.request("/v1/devices", { token: second.accessToken });
    expect(revokedToken.status).toBe(401);
  });

  it("backs off after five failed logins and counts only from the sixth", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials } = await registerAccount(relay, device);
    const wrong = { ...credentials, password: "not the password" };

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await login(relay, wrong, device);
      expect(response.status).toBe(401);
    }
    // Six failures mean a one-second wait, and even the right password waits.
    const blocked = await login(relay, credentials, device);
    expect(blocked.status).toBe(429);
    expect(errorOf(blocked).code).toBe("RELAY_RATE_LIMITED");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    relay.advance(1_000);
    const allowed = await login(relay, credentials, device);
    expect(allowed.status).toBe(200);
  });

  it("requires an activation code while the account has no password", async () => {
    const relay = await start();
    const device = createTestDevice();
    const accountId = encodeBase64Url(randomBytes(16));
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const connection = relay.db.connection;
    connection
      .prepare("INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at) VALUES (?, ?, NULL, 'active', NULL, ?)")
      .run(accountId, "inactive@example.com", now);
    connection
      .prepare("INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES (?, ?, 'activate', ?, NULL)")
      .run(hashSetupCode("ACTIVATE-1234"), accountId, now + 86_400_000);
    const credentials = { email: "inactive@example.com", password: TEST_PASSWORD };

    const withoutCode = await login(relay, credentials, device);
    expect(withoutCode.status).toBe(401);
    expect(errorOf(withoutCode).code).toBe("RELAY_SETUP_CODE_REQUIRED");

    const withCode = await login(relay, credentials, device, { setupCode: "ACTIVATE-1234" });
    expect(withCode.status).toBe(200);
    const body = parse<{ account: { setupPending: boolean }; device: { relayState: string } }>(withCode);
    expect(body.account.setupPending).toBe(true);
    expect(body.device.relayState).toBe("pending");

    // The code set the password; a second login needs only that.
    const withPassword = await login(relay, credentials, device);
    expect(withPassword.status).toBe(200);
  });

  it("changes the password and ends another device's sessions", async () => {
    const relay = await start();
    const first = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, first);
    relay.db.connection.prepare("UPDATE devices SET relay_state = 'active'").run();
    const second = createTestDevice();
    const secondTokens = parse<{ accessToken: string }>(await login(relay, credentials, second));

    const changed = await relay.request("/v1/auth/password", {
      token: tokens.accessToken,
      body: { oldPassword: credentials.password, newPassword: "an even better password" },
    });
    expect(changed.status).toBe(204);

    const otherDevice = await relay.request("/v1/devices", { token: secondTokens.accessToken });
    expect(otherDevice.status).toBe(401);
    const ownDevice = await relay.request("/v1/devices", { token: tokens.accessToken });
    expect(ownDevice.status).toBe(200);
  });

  it("logs out this device without touching the account", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const loggedOut = await relay.request("/v1/auth/logout", { token: tokens.accessToken, body: {} });
    expect(loggedOut.status).toBe(204);
    const after = await relay.request("/v1/devices", { token: tokens.accessToken });
    expect(after.status).toBe(401);
    const refresh = await relay.request("/v1/auth/refresh", { body: { refreshToken: tokens.refreshToken } });
    expect(refresh.status).toBe(401);
  });
});
