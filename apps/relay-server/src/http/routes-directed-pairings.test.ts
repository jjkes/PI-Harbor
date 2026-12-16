import type { DirectedRequest, DirectedResult, TokenResponse } from "@pi-harbor/shared/relay";
import { expect, it } from "vitest";
import { createAccount, issueSetupCode } from "../admin/actions.js";
import {
  createTestDevice,
  errorOf,
  login,
  loginDevice,
  openChain,
  parse,
  startTestRelay,
  takeChallenge,
  TEST_PASSWORD,
  type TestDevice,
  type TestRelay,
} from "./test-harness.js";

/*
 * Directed pairing and strict reset over real HTTP (account and devices design
 * 2026-12-15, D04-D07, D09, D12). Every assertion below is on a response the
 * relay actually wrote.
 */

const now = () => Date.parse("2026-01-01T00:00:00.000Z");

interface Account {
  readonly credentials: { readonly email: string; readonly password: string };
  readonly accountId: string;
  readonly host: TestDevice;
  readonly hostToken: string;
  readonly controller: TestDevice;
  readonly controllerToken: string;
  readonly stranger: TestDevice;
  readonly strangerToken: string;
}

async function signIn(
  relay: TestRelay,
  device: TestDevice,
  credentials: { email: string; password: string },
  setupCode?: string,
): Promise<TokenResponse> {
  const response = await login(relay, credentials, device, setupCode === undefined ? {} : { setupCode });
  if (response.status !== 200) throw new Error(`login failed: ${response.status} ${response.text}`);
  return parse<TokenResponse>(response);
}

/** A trusted Host with a Host ID, a pending controller and a second pending device. */
async function account(relay: TestRelay): Promise<Account> {
  const credentials = { email: `directed-${relay.dataDir.length}-${Math.random().toString(36).slice(2)}@example.com`, password: TEST_PASSWORD };
  const { code: setupCode } = await createAccount({ db: relay.db, now }, credentials.email);
  if (!setupCode) throw new Error("expected an activation code");
  const host = createTestDevice({ label: "Work Mac", platform: "desktop", hostId: "host_primary" });
  const hostTokens = await signIn(relay, host, credentials, setupCode);
  await openChain(relay, host, hostTokens);
  const controller = createTestDevice({ label: "Pixel 9", platform: "android", hostId: null });
  const controllerTokens = await signIn(relay, controller, credentials);
  const stranger = createTestDevice({ label: "Tablet", platform: "android", hostId: null });
  const strangerTokens = await signIn(relay, stranger, credentials);
  return {
    credentials,
    accountId: hostTokens.account.accountId,
    host,
    hostToken: hostTokens.accessToken,
    controller,
    controllerToken: controllerTokens.accessToken,
    stranger,
    strangerToken: strangerTokens.accessToken,
  };
}

function inbox(relay: TestRelay, token: string): Promise<{ status: number; text: string }> {
  return relay.request("/v1/directed-pairings", { method: "GET", token });
}

it("advertises the new operations on their own endpoint", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  const response = await relay.request("/v1/account/capabilities", { method: "GET" });
  expect(response.status).toBe(200);
  expect(parse<{ directedPairing: boolean; passwordReset: boolean }>(response)).toEqual({
    directedPairing: true,
    passwordReset: true,
  });
});

it("authorizes exactly one pair, once, and never through the legacy code path", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { host, hostToken, controller, controllerToken, strangerToken } = await account(relay);

  const created = await relay.request("/v1/directed-pairings", {
    token: hostToken,
    body: { peerDeviceId: controller.deviceId, role: "host" },
  });
  expect(created.status).toBe(201);
  const invitation = parse<DirectedResult>(created);
  expect(invitation.request).toMatchObject({
    hostDeviceId: host.deviceId,
    controllerDeviceId: controller.deviceId,
    initiator: "host",
    phase: "waiting",
  });
  expect(invitation.code).toBeUndefined();
  expect(Date.parse(invitation.request.expiresAt)).toBe(now() + 5 * 60_000);

  // A second start for the same pair is the same request, never a new code.
  const again = await relay.request("/v1/directed-pairings", {
    token: hostToken,
    body: { peerDeviceId: controller.deviceId, role: "host" },
  });
  expect(parse<DirectedResult>(again).request.id).toBe(invitation.request.id);

  // The inbox belongs to the two sides, and no row carries digits.
  expect(parse<{ requests: DirectedRequest[] }>(await inbox(relay, hostToken)).requests.map((row) => row.id)).toEqual([
    invitation.request.id,
  ]);
  expect(
    parse<{ requests: DirectedRequest[] }>(await inbox(relay, controllerToken)).requests.map((row) => row.id),
  ).toEqual([invitation.request.id]);
  expect(parse<{ requests: DirectedRequest[] }>(await inbox(relay, strangerToken)).requests).toEqual([]);
  expect((await inbox(relay, hostToken)).text).not.toContain("code");

  const accepted = await relay.request(`/v1/directed-pairings/${invitation.request.id}/respond`, {
    token: controllerToken,
    body: { action: "accept" },
  });
  expect(accepted.status).toBe(200);
  const ready = parse<DirectedResult>(accepted);
  expect(ready.request.phase).toBe("ready");
  expect(ready.code).toMatch(/^\d{6}$/);
  const code = ready.code ?? "";

  // The Host never sees the digits, and the old unbound path cannot redeem them.
  const hostRows = parse<{ requests: DirectedRequest[] }>(await inbox(relay, hostToken));
  expect(hostRows.requests[0]).not.toHaveProperty("code");
  const legacy = await relay.request("/v1/control-codes/redeem", { token: hostToken, body: { code } });
  expect(legacy.status).toBe(404);

  // A pending device may not confirm anything.
  const pending = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: controllerToken,
    body: { code },
  });
  expect(pending.status).toBe(403);
  expect(errorOf(pending).code).toBe("DEVICE_PENDING");

  const wrong = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: hostToken,
    body: { code: code === "000000" ? "111111" : "000000" },
  });
  expect(wrong.status).toBe(404);

  const authorized = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: hostToken,
    body: { code },
  });
  expect(authorized.status).toBe(200);
  expect(parse<{ device: { deviceId: string; hostId: string | null } }>(authorized).device).toMatchObject({
    deviceId: controller.deviceId,
    hostId: null,
  });

  // One-time: the same code cannot authorize a second time.
  const replay = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: hostToken,
    body: { code },
  });
  expect(replay.status).toBe(404);

  const reported = await relay.request(`/v1/directed-pairings/${invitation.request.id}/result`, {
    token: hostToken,
    body: { outcome: "granted" },
  });
  expect(reported.status).toBe(200);
  expect(parse<DirectedResult>(reported).request.phase).toBe("granted");
});

it("never authorizes after a decline, a cancel, an expiry or a changed side", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { host, hostToken, controller, controllerToken } = await account(relay);

  // The controller asks first and holds a code at once.
  const asked = await relay.request("/v1/directed-pairings", {
    token: controllerToken,
    body: { peerDeviceId: host.deviceId, role: "controller" },
  });
  expect(asked.status).toBe(201);
  const first = parse<DirectedResult>(asked);
  expect(first.request.phase).toBe("ready");
  expect(first.code).toMatch(/^\d{6}$/);
  const firstCode = first.code ?? "";

  // The same pair again is the same request, never a second code.
  const again = await relay.request("/v1/directed-pairings", {
    token: controllerToken,
    body: { peerDeviceId: host.deviceId, role: "controller" },
  });
  expect(parse<DirectedResult>(again).request.id).toBe(first.request.id);
  expect(parse<DirectedResult>(again).code).toBe(firstCode);

  const canceled = await relay.request(`/v1/directed-pairings/${first.request.id}/respond`, {
    token: controllerToken,
    body: { action: "cancel" },
  });
  expect(parse<DirectedResult>(canceled).request.phase).toBe("canceled");
  const afterCancel = await relay.request(`/v1/directed-pairings/${first.request.id}/authorize`, {
    token: hostToken,
    body: { code: firstCode },
  });
  expect(afterCancel.status).toBe(404);

  // A Host invitation that the controller declines never produces a code.
  const invited = parse<DirectedResult>(
    await relay.request("/v1/directed-pairings", {
      token: hostToken,
      body: { peerDeviceId: controller.deviceId, role: "host" },
    }),
  );
  const declined = await relay.request(`/v1/directed-pairings/${invited.request.id}/respond`, {
    token: controllerToken,
    body: { action: "decline" },
  });
  expect(parse<DirectedResult>(declined).request.phase).toBe("declined");
  expect(parse<DirectedResult>(declined).code).toBeUndefined();
  const afterDecline = await relay.request(`/v1/directed-pairings/${invited.request.id}/authorize`, {
    token: hostToken,
    body: { code: firstCode },
  });
  expect(afterDecline.status).toBe(404);

  // The deadline is the relay's, five minutes from creation.
  const late = parse<DirectedResult>(
    await relay.request("/v1/directed-pairings", {
      token: controllerToken,
      body: { peerDeviceId: host.deviceId, role: "controller" },
    }),
  );
  const lateCode = late.code ?? "";
  relay.advance(5 * 60_000 + 1);
  const afterExpiry = await relay.request(`/v1/directed-pairings/${late.request.id}/authorize`, {
    token: hostToken,
    body: { code: lateCode },
  });
  expect(afterExpiry.status).toBe(404);
  const rows = parse<{ requests: DirectedRequest[] }>(await inbox(relay, hostToken));
  expect(rows.requests.find((row) => row.id === late.request.id)?.phase).toBe("expired");
});

it("refuses a pending Host, a peer outside the account and a pairing with itself", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { host, hostToken, controller, controllerToken, stranger } = await account(relay);

  const self = await relay.request("/v1/directed-pairings", {
    token: hostToken,
    body: { peerDeviceId: host.deviceId, role: "host" },
  });
  expect(self.status).toBe(400);

  const pendingHost = await relay.request("/v1/directed-pairings", {
    token: controllerToken,
    body: { peerDeviceId: stranger.deviceId, role: "host" },
  });
  expect(pendingHost.status).toBe(403);
  expect(errorOf(pendingHost).code).toBe("RELAY_FORBIDDEN");

  const otherAccount = createTestDevice({ label: "Elsewhere", platform: "android", hostId: null });
  const unknown = await relay.request("/v1/directed-pairings", {
    token: hostToken,
    body: { peerDeviceId: otherAccount.deviceId, role: "host" },
  });
  expect(unknown.status).toBe(403);
});

it("resets a password only with an unused reset code and never signs in", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { credentials, accountId, host, hostToken, controllerToken } = await account(relay);
  const context = { db: relay.db, now };
  const resetCode = (await issueSetupCode(context, accountId, "reset")).code;
  const activationCode = (await issueSetupCode(context, accountId, "activate")).code;
  if (!resetCode || !activationCode) throw new Error("expected codes");

  const fresh = createTestDevice({ label: "New phone", platform: "android", hostId: null });
  const newPassword = "another horse battery";
  const attempt = async (email: string, code: string): Promise<{ status: number; text: string }> => {
    const challenge = await takeChallenge(relay);
    return relay.request("/v1/auth/password/reset", {
      body: { email, resetCode: code, newPassword, device: loginDevice(fresh, relay.origin, challenge) },
    });
  };

  // An activation code is not a reset code, and the answer never says which.
  const wrongPurpose = await attempt(credentials.email, activationCode);
  expect(wrongPurpose.status).toBe(401);
  const unknownAccount = await attempt("nobody@example.com", resetCode);
  expect(unknownAccount.status).toBe(401);
  expect(errorOf(unknownAccount).message).toBe(errorOf(wrongPurpose).message);

  const accepted = await attempt(credentials.email, resetCode);
  expect(accepted.status).toBe(204);
  // A reset is not a sign-in: no token of any kind comes back.
  expect(accepted.text).toBe("");

  // Every other device has to authenticate again.
  expect((await relay.request("/v1/devices", { method: "GET", token: hostToken })).status).toBe(401);
  expect((await relay.request("/v1/devices", { method: "GET", token: controllerToken })).status).toBe(401);

  // The code is spent, and the new password is the one that works.
  expect((await attempt(credentials.email, resetCode)).status).toBe(401);
  expect((await login(relay, { email: credentials.email, password: newPassword }, host)).status).toBe(200);
  expect((await login(relay, credentials, host)).status).toBe(401);
}, 60_000);

it("closes a redeemed request to both sides and still takes the Host's report after the code deadline", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { hostToken, controller, controllerToken } = await account(relay);

  const invitation = parse<DirectedResult>(
    await relay.request("/v1/directed-pairings", {
      token: hostToken,
      body: { peerDeviceId: controller.deviceId, role: "host" },
    }),
  );
  const accepted = await relay.request(`/v1/directed-pairings/${invitation.request.id}/respond`, {
    token: controllerToken,
    body: { action: "accept" },
  });
  const code = parse<DirectedResult>(accepted).code ?? "";

  // Redeemed one second before the five-minute code deadline: the code's own
  // lifetime is untouched by anything that follows.
  relay.advance(4 * 60_000 + 59_000);
  const authorized = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: hostToken,
    body: { code },
  });
  expect(authorized.status).toBe(200);

  // The Host has written its own grant: neither side may take the request back,
  // and nothing may turn it into a different phase.
  for (const [token, action] of [
    [hostToken, "cancel"],
    [controllerToken, "decline"],
    [controllerToken, "cancel"],
    [controllerToken, "accept"],
  ] as const) {
    const withdrawn = await relay.request(`/v1/directed-pairings/${invitation.request.id}/respond`, {
      token,
      body: { action },
    });
    expect(withdrawn.status).toBe(404);
    expect(errorOf(withdrawn).code).toBe("PAIRING_EXPIRED");
  }
  const rows = parse<{ requests: DirectedRequest[] }>(await inbox(relay, controllerToken));
  expect(rows.requests.find((row) => row.id === invitation.request.id)?.phase).toBe("confirming");

  // Past the original deadline and inside the report window, the Host reports.
  relay.advance(2_000);
  const reported = await relay.request(`/v1/directed-pairings/${invitation.request.id}/result`, {
    token: hostToken,
    body: { outcome: "granted" },
  });
  expect(reported.status).toBe(200);
  expect(parse<DirectedResult>(reported).request.phase).toBe("granted");

  // The code is spent for good and the outcome is reported once.
  const replay = await relay.request(`/v1/directed-pairings/${invitation.request.id}/authorize`, {
    token: hostToken,
    body: { code },
  });
  expect(replay.status).toBe(404);
  const second = await relay.request(`/v1/directed-pairings/${invitation.request.id}/result`, {
    token: hostToken,
    body: { outcome: "failed" },
  });
  expect(second.status).toBe(404);
});

it("lets the invited side refuse a ready request and expires an unreported redemption without inventing an outcome", async ({ onTestFinished }) => {
  const relay = await startTestRelay();
  onTestFinished(() => relay.close());
  relay.setNow(now());
  const { host, hostToken, controller, controllerToken } = await account(relay);

  // The controller asks first; the invited Host may refuse the ready request.
  const asked = parse<DirectedResult>(
    await relay.request("/v1/directed-pairings", {
      token: controllerToken,
      body: { peerDeviceId: host.deviceId, role: "controller" },
    }),
  );
  expect(asked.request.phase).toBe("ready");
  const askedCode = asked.code ?? "";
  const refused = await relay.request(`/v1/directed-pairings/${asked.request.id}/respond`, {
    token: hostToken,
    body: { action: "decline" },
  });
  expect(refused.status).toBe(200);
  expect(parse<DirectedResult>(refused).request.phase).toBe("declined");
  expect(parse<DirectedResult>(refused).code).toBeUndefined();
  const afterRefusal = await relay.request(`/v1/directed-pairings/${asked.request.id}/authorize`, {
    token: hostToken,
    body: { code: askedCode },
  });
  expect(afterRefusal.status).toBe(404);

  // A redemption that is never reported is neither a grant nor a cancellation.
  const invited = parse<DirectedResult>(
    await relay.request("/v1/directed-pairings", {
      token: hostToken,
      body: { peerDeviceId: controller.deviceId, role: "host" },
    }),
  );
  const ready = parse<DirectedResult>(
    await relay.request(`/v1/directed-pairings/${invited.request.id}/respond`, {
      token: controllerToken,
      body: { action: "accept" },
    }),
  );
  const code = ready.code ?? "";
  const authorized = await relay.request(`/v1/directed-pairings/${invited.request.id}/authorize`, {
    token: hostToken,
    body: { code },
  });
  expect(authorized.status).toBe(200);

  relay.advance(60_000 + 1);
  const rows = parse<{ requests: DirectedRequest[] }>(await inbox(relay, controllerToken));
  expect(rows.requests.find((row) => row.id === invited.request.id)?.phase).toBe("expired");
  const late = await relay.request(`/v1/directed-pairings/${invited.request.id}/result`, {
    token: hostToken,
    body: { outcome: "granted" },
  });
  expect(late.status).toBe(404);

  // Once its retention has passed the record is collected and the pair is free.
  // Access tokens outlive this: the record's own deadline plus its retention is
  // six minutes from creation.
  relay.advance(5 * 60_000);
  const fresh = await relay.request("/v1/directed-pairings", {
    token: hostToken,
    body: { peerDeviceId: controller.deviceId, role: "host" },
  });
  expect(fresh.status).toBe(201);
  expect(parse<DirectedResult>(fresh).request.id).not.toBe(invited.request.id);
  const after = parse<{ requests: DirectedRequest[] }>(await inbox(relay, hostToken));
  expect(after.requests.map((row) => row.id)).not.toContain(invited.request.id);
}, 60_000);
