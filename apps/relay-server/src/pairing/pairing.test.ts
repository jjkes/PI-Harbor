import { type PairingStatus, PairingStatusSchema } from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Credentials,
  createTestDevice,
  errorOf,
  login,
  parse,
  registerAccount,
  startTestRelay,
  type TestDevice,
  type TestRelay,
} from "../http/test-harness.js";
import { createPairingMailbox } from "./mailbox.js";

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

async function start(): Promise<TestRelay> {
  const relay = await startTestRelay({ openSignup: true });
  relays.push(relay);
  return relay;
}

/** The relay's injected clock start (http/test-harness.ts `TEST_CREATED_AT`). */
const TEST_CLOCK = Date.parse("2026-01-01T00:00:00.000Z");

/** 32 base64url bytes; the relay never reads these, only the clients can. */
function bytes(fill: number): string {
  return Buffer.alloc(32, fill).toString("base64url");
}

function pairingId(fill: number): string {
  return Buffer.alloc(8, fill).toString("base64url");
}

interface Account {
  readonly token: string;
  readonly credentials: Credentials;
  readonly device: TestDevice;
}

/**
 * The trusted device of a fresh account: registered, then marked `active` the
 * way a `device.add` entry would leave it. Registration alone leaves it
 * `pending`, and only an active device may open or accept a mailbox.
 */
async function trustedAccount(relay: TestRelay, label: string, platform: string): Promise<Account> {
  const device = createTestDevice({ label, platform });
  const { tokens, credentials } = await registerAccount(relay, device);
  await relay.db.query("UPDATE devices SET relay_state = 'active' WHERE device_id = $1", [device.deviceId]);
  return { token: tokens.accessToken, credentials, device };
}

/** A second device of the same account that has logged in but is not trusted. */
async function pendingToken(relay: TestRelay, account: Account, label: string): Promise<TestDevice & { token: string }> {
  const device = createTestDevice({ label, platform: "android" });
  const tokens = parse<{ accessToken: string }>(await login(relay, account.credentials, device));
  return { ...device, token: tokens.accessToken };
}

/** One `device.add` entry, enough for `accept` to see the joiner on the chain. */
async function admitOnLedger(
  relay: TestRelay,
  accountId: string,
  seq: number,
  headHash: string,
  deviceId: string,
): Promise<void> {
  await relay.db.query(
    `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
     VALUES ($1, $2, $3, 'device.add', $4, $5, $6)`,
    [accountId, seq, headHash, "signer", JSON.stringify({ body: { device: { deviceId } } }), Date.now()],
  );
}

async function accountIdOf(relay: TestRelay, deviceId: string): Promise<string> {
  const row = (
    await relay.db.query("SELECT account_id FROM devices WHERE device_id = $1", [deviceId])
  ).rows[0] as { account_id: string } | undefined;
  if (row === undefined) throw new Error(`no device row for ${deviceId}`);
  return row.account_id;
}

async function openMailbox(relay: TestRelay, token: string, id: string): Promise<void> {
  const opened = await relay.request("/v1/pairings", { method: "POST", token, body: { pairingId: id } });
  expect(opened.status).toBe(201);
}

describe("pairing mailbox", () => {
  it("opens a mailbox that lives five minutes and refuses a reused id", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(1);

    const created = await relay.request("/v1/pairings", { method: "POST", token: account.token, body: { pairingId: id } });
    expect(created.status).toBe(201);
    const status = parse<PairingStatus>(created);
    expect(Value.Check(PairingStatusSchema, status)).toBe(true);
    expect(status).toMatchObject({ pairingId: id, state: "created" });
    // The relay's clock starts at the harness's fixed instant, not at `Date.now`.
    expect(Date.parse(status.expiresAt) - TEST_CLOCK).toBe(5 * 60 * 1000);

    const again = await relay.request("/v1/pairings", { method: "POST", token: account.token, body: { pairingId: id } });
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe("PAIRING_EXPIRED");
  });

  it("caps an account at two live mailboxes", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    await openMailbox(relay, account.token, pairingId(2));
    await openMailbox(relay, account.token, pairingId(3));

    const third = await relay.request("/v1/pairings", {
      method: "POST",
      token: account.token,
      body: { pairingId: pairingId(4) },
    });
    expect(third.status).toBe(429);
    expect(errorOf(third).code).toBe("RELAY_RATE_LIMITED");
  });

  it("lets a pending device join with its own descriptor, and shows it to the creator", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(5);
    await openMailbox(relay, account.token, id);

    const phone = await pendingToken(relay, account, "phone");
    const join = await relay.request(`/v1/pairings/${id}/join`, {
      method: "POST",
      token: phone.token,
      body: { descriptor: phone.descriptor, mac1: bytes(6) },
    });
    expect(join.status).toBe(200);
    expect(parse<PairingStatus>(join)).toMatchObject({ state: "joined" });

    const read = await relay.request(`/v1/pairings/${id}`, { token: account.token });
    expect(read.status).toBe(200);
    const view = parse<PairingStatus>(read);
    expect(view.state).toBe("joined");
    expect(view.join?.descriptor.deviceId).toBe(phone.deviceId);
  });

  it("refuses a descriptor that is not the calling device", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(7);
    await openMailbox(relay, account.token, id);

    const phone = await pendingToken(relay, account, "phone");
    const other = createTestDevice({ label: "tablet", platform: "android" });
    const join = await relay.request(`/v1/pairings/${id}/join`, {
      method: "POST",
      token: phone.token,
      body: { descriptor: other.descriptor, mac1: bytes(8) },
    });
    expect(join.status).toBe(400);
    expect(errorOf(join).code).toBe("RELAY_BAD_REQUEST");
  });

  it("accepts only once the ledger admits the joining device", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(9);
    await openMailbox(relay, account.token, id);

    const phone = await pendingToken(relay, account, "phone");
    await relay.request(`/v1/pairings/${id}/join`, {
      method: "POST",
      token: phone.token,
      body: { descriptor: phone.descriptor, mac1: bytes(10) },
    });

    const headHash = bytes(11);
    const accept = { genesisHash: bytes(12), headHash, mac2: bytes(13) };
    const tooEarly = await relay.request(`/v1/pairings/${id}/accept`, {
      method: "POST",
      token: account.token,
      body: accept,
    });
    expect(tooEarly.status).toBe(409);
    expect(errorOf(tooEarly).code).toBe("LEDGER_CONFLICT");

    await admitOnLedger(relay, await accountIdOf(relay, account.device.deviceId), 1, headHash, phone.deviceId);
    const accepted = await relay.request(`/v1/pairings/${id}/accept`, {
      method: "POST",
      token: account.token,
      body: accept,
    });
    expect(accepted.status).toBe(200);
    expect(parse<PairingStatus>(accepted)).toMatchObject({ state: "accepted" });
  });

  it("hides a mailbox from a third device of the same account", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(14);
    await openMailbox(relay, account.token, id);

    const laptop = await pendingToken(relay, account, "laptop");
    const read = await relay.request(`/v1/pairings/${id}`, { token: laptop.token });
    expect(read.status).toBe(404);
    expect(errorOf(read).code).toBe("PAIRING_EXPIRED");
  });

  it("closes on the creator's delete and refuses the joiner's", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(15);
    await openMailbox(relay, account.token, id);

    const phone = await pendingToken(relay, account, "phone");
    await relay.request(`/v1/pairings/${id}/join`, {
      method: "POST",
      token: phone.token,
      body: { descriptor: phone.descriptor, mac1: bytes(16) },
    });

    const byJoiner = await relay.request(`/v1/pairings/${id}`, { method: "DELETE", token: phone.token });
    // A pending device cannot reach a creator-only endpoint at all.
    expect(byJoiner.status).toBe(403);
    expect(errorOf(byJoiner).code).toBe("DEVICE_PENDING");

    const byCreator = await relay.request(`/v1/pairings/${id}`, { method: "DELETE", token: account.token });
    expect(byCreator.status).toBe(200);
    expect(parse<PairingStatus>(byCreator)).toMatchObject({ state: "closed" });
  });

  it("expires a mailbox after five minutes and tells the creator", async () => {
    const relay = await start();
    const account = await trustedAccount(relay, "desktop", "desktop");
    const id = pairingId(17);
    await openMailbox(relay, account.token, id);

    const events: Array<{ deviceId: string; event: string }> = [];
    let clock = TEST_CLOCK;
    const mailbox = createPairingMailbox({
      db: relay.db,
      now: () => clock,
      notify: (_accountId, deviceId, frame) => {
        if (frame.type === "pairing.event") events.push({ deviceId, event: frame.event });
        return true;
      },
    });

    expect(await mailbox.sweep()).toBe(0);
    clock += 5 * 60 * 1000 + 1;
    expect(await mailbox.sweep()).toBe(1);
    expect(events).toEqual([{ deviceId: account.device.deviceId, event: "closed" }]);
    expect(await mailbox.sweep()).toBe(0);
    const status = await mailbox.read(
      {
        accountId: await accountIdOf(relay, account.device.deviceId),
        deviceId: account.device.deviceId,
        sessionId: "session",
        familyId: "family",
        relayState: "active",
      },
      id,
    );
    expect(status.state).toBe("expired");
  });
});
