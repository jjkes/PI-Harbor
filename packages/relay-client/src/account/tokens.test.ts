import type { TokenResponse } from "@pi-harbor/shared/relay";
import { SIGNING_CONTEXTS } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { FakeClock, FakeRelay, TEST_EMAIL, TEST_ORIGIN, TEST_PASSWORD, testDevice } from "../../test/account-harness.js";
import { RelayAccountClient } from "./client.js";
import { RelayError } from "./errors.js";
import { createNodeSigningPort } from "../node.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { AccountDocuments, cryptoSecretProtector, memoryAccountStore, openTokens, sealTokens } from "./store.js";
import { TokenManager } from "./tokens.js";
import { RelayTransport } from "./transport.js";

interface Rig {
  clock: FakeClock;
  relay: FakeRelay;
  documents: AccountDocuments;
  tokens: TokenManager;
  client: RelayAccountClient;
  signedOut: string[];
  emitted: string[];
  login: () => Promise<TokenResponse>;
}

function rig(): Rig {
  const clock = new FakeClock();
  const relay = new FakeRelay(clock);
  const documents = new AccountDocuments(memoryAccountStore(), { relayOrigin: TEST_ORIGIN, now: clock.now });
  const protector = cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
  const signedOut: string[] = [];
  const emitted: string[] = [];
  let tokens: TokenManager;
  const transport = new RelayTransport({
    relayOrigin: TEST_ORIGIN,
    fetch: relay.fetch,
    accessToken: () => tokens.currentAccessToken(),
    onUnauthorized: () => tokens.refreshAfterUnauthorized(),
  });
  const client = new RelayAccountClient(transport);
  tokens = new TokenManager({
    documents,
    protector,
    refreshWith: (refreshToken) => client.refresh(refreshToken),
    now: clock.now,
    onAccessToken: (event) => emitted.push(event.token),
    onSignedOut: (reason) => signedOut.push(reason),
  });
  const login = async (): Promise<TokenResponse> => {
    const device = testDevice(41, "Token device");
    const challenge = await client.challenge();
    const proof = {
      challenge: challenge.challenge,
      sig: createNodeSigningPort().sign(device.seed, SIGNING_CONTEXTS.login, {
        relayOrigin: TEST_ORIGIN,
        deviceId: device.descriptor.deviceId,
        challenge: challenge.challenge,
      }),
    };
    const response = await client.login({
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
      device: { descriptor: device.descriptor, proof },
    });
    await tokens.adopt(response);
    return response;
  };
  return { clock, relay, documents, tokens, client, signedOut, emitted, login };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("TokenManager", () => {
  it("shares one refresh between two concurrent 401s", async () => {
    const { relay, client, tokens, login } = rig();
    await login();
    relay.expireAccess();
    relay.pauseRefresh();

    const first = client.devices();
    const second = client.devices();
    // Let both requests reach their 401 before the single refresh is released.
    await new Promise((resolve) => setTimeout(resolve, 20));
    relay.resumeRefresh();

    const [a, b] = await Promise.all([first, second]);
    expect(a.devices).toHaveLength(1);
    expect(b.devices).toHaveLength(1);
    expect(relay.refreshCalls).toBe(1);
    expect(tokens.currentAccessToken()).not.toBeNull();
  });

  it("refreshes before the access token expires, rotating the refresh token", async () => {
    const { relay, tokens, documents, clock, login, emitted } = rig();
    const first = await login();
    const before = documents.current()?.tokens;
    expect(before).not.toBeNull();

    clock.advance(15 * 60_000 - 30_000);
    const fresh = await tokens.ensureFresh();

    expect(relay.refreshCalls).toBe(1);
    expect(fresh).not.toBe(first.accessToken);
    expect(documents.current()?.tokens).not.toEqual(before);
    expect(emitted).toEqual([first.accessToken, fresh]);
  });

  it("does not refresh a token that is still fresh", async () => {
    const { relay, tokens, login } = rig();
    const first = await login();
    expect(await tokens.ensureFresh()).toBe(first.accessToken);
    expect(relay.refreshCalls).toBe(0);
  });

  it("signs out when the refresh token was replayed", async () => {
    const { relay, tokens, documents, client, signedOut, login } = rig();
    await login();
    relay.forceReplay();
    relay.expireAccess();

    const error = await failureOf(client.devices());
    expect(error).toBeInstanceOf(RelayError);
    expect((error as RelayError).code).toBe("RELAY_AUTH_REQUIRED");
    expect(relay.refreshCalls).toBe(1);
    expect(signedOut).toEqual(["revoked"]);
    expect(tokens.currentAccessToken()).toBeNull();
    expect(tokens.isRevoked()).toBe(true);
    expect(documents.current()?.tokens).toBeNull();
    expect(await failureOf(tokens.ensureFresh())).toBeInstanceOf(RelayError);
  });

  it("reads the sealed tokens back after a restart", async () => {
    const { documents, login, relay, clock } = rig();
    const first = await login();
    const restarted = new TokenManager({
      documents,
      protector: cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index + 1)),
      refreshWith: (refreshToken) => Promise.reject(new Error(`unexpected refresh of ${refreshToken}`)),
      now: clock.now,
    });
    await restarted.hydrate();
    expect(restarted.currentAccessToken()).toBe(first.accessToken);
    expect(restarted.accessExpiresAt()).toBe(first.accessExpiresAt);
    expect(relay.loginCalls).toBe(1);
  });

  it("reads the sealed tokens on a runtime without TextDecoder (Hermes)", async () => {
    const protector = cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
    const tokens = {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      accessExpiresAt: "2026-12-15T03:00:00.000Z",
      refreshExpiresAt: "2026-12-22T03:00:00.000Z",
    };
    const blob = await sealTokens(protector, tokens);
    const original = globalThis.TextDecoder;
    // Hermes has no TextDecoder; the phone must still open its own tokens.
    Reflect.set(globalThis, "TextDecoder", undefined);
    try {
      await expect(openTokens(protector, blob)).resolves.toEqual(tokens);
    } finally {
      Reflect.set(globalThis, "TextDecoder", original);
    }
  });
});
