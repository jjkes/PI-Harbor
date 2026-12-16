import { type LedgerEntry, type LedgerHead, SIGNING_CONTEXTS, type TokenResponse } from "@pi-harbor/shared/relay";
import { createPrivateKey, createPublicKey, hkdfSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { encodeBase64Url } from "../base64url.js";
import type { JcsValue } from "../canonical.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTestDevice,
  errorOf,
  login,
  parse,
  registerAccount,
  signContent,
  signEntry,
  startTestRelay,
  type TestDevice,
  type TestRelay,
  type TestResponse,
} from "./test-harness.js";
import { entryHashOf } from "./routes-ledger.js";

const relays: TestRelay[] = [];

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

const AT = "2026-01-01T00:00:00.000Z";

async function start(): Promise<TestRelay> {
  const relay = await startTestRelay({ openSignup: true });
  relays.push(relay);
  return relay;
}

interface AppendBody {
  readonly seq: number;
  readonly entryHash: string;
  readonly head: LedgerHead;
  readonly relayAppendedAt: string;
}

function genesisEntry(device: TestDevice, accountId: string): LedgerEntry {
  return signEntry(device, {
    v: 1,
    account: accountId,
    seq: 0,
    prev: null,
    at: AT,
    kind: "genesis",
    signer: device.deviceId,
    body: { device: device.descriptor, vaultAccess: true },
  });
}

function updateEntry(device: TestDevice, accountId: string, seq: number, prev: string, label: string): Record<string, unknown> {
  return {
    v: 1,
    account: accountId,
    seq,
    prev,
    at: AT,
    kind: "device.update",
    signer: device.deviceId,
    body: { deviceId: device.deviceId, label },
  };
}

async function append(relay: TestRelay, token: string, entry: LedgerEntry | Record<string, unknown>, expectedHead: string | null): Promise<TestResponse> {
  return relay.request("/v1/ledger", { token, body: { entry, expectedHead } });
}

/** The genesis entry, which is what makes a device `active`. */
async function openChain(relay: TestRelay, device: TestDevice, tokens: TokenResponse): Promise<AppendBody> {
  const response = await append(relay, tokens.accessToken, genesisEntry(device, tokens.account.accountId), null);
  if (response.status !== 200) throw new Error(`genesis failed: ${response.status} ${response.text}`);
  return parse<AppendBody>(response);
}

describe("ledger endpoints", () => {
  it("appends the genesis entry, admits its device, and serves the page", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const appended = await openChain(relay, device, tokens);

    expect(appended.seq).toBe(0);
    expect(appended.entryHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(appended.head).toEqual({ seq: 0, headHash: appended.entryHash });
    expect(appended.relayAppendedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const page = await relay.request("/v1/ledger", { token: tokens.accessToken });
    expect(page.status).toBe(200);
    const body = parse<{ records: { entry: LedgerEntry; relayAppendedAt: string }[]; head: LedgerHead; more: boolean }>(page);
    expect(body.more).toBe(false);
    expect(body.records).toHaveLength(1);
    expect(body.records[0]?.entry.kind).toBe("genesis");
    expect(body.records[0]?.relayAppendedAt).toBe(appended.relayAppendedAt);
    expect(body.head).toEqual({ seq: 0, headHash: appended.entryHash });

    const devices = parse<{ devices: { relayState: string }[] }>(await relay.request("/v1/devices", { token: tokens.accessToken }));
    expect(devices.devices[0]?.relayState).toBe("active");

    // `after` is inclusive: the first sequence the client still wants.
    const repeat = await relay.request(`/v1/ledger?after=${appended.seq}`, { token: tokens.accessToken });
    expect(parse<{ records: unknown[] }>(repeat).records).toHaveLength(1);

    // One past the head is an empty page, and it says so.
    const second = await relay.request(`/v1/ledger?after=${appended.seq + 1}`, { token: tokens.accessToken });
    expect(parse<{ records: unknown[]; more: boolean }>(second).records).toHaveLength(0);
    expect(parse<{ more: boolean }>(second).more).toBe(false);

    const malformed = await relay.request("/v1/ledger?after=abc", { token: tokens.accessToken });
    expect(malformed.status).toBe(400);
  });

  it("refuses an append whose expectedHead is stale and names the current head", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const opened = await openChain(relay, device, tokens);

    const stale = await append(
      relay,
      tokens.accessToken,
      signEntry(device, updateEntry(device, tokens.account.accountId, 1, opened.entryHash, "renamed")),
      null,
    );
    expect(stale.status).toBe(409);
    const body = errorOf(stale);
    expect(body.code).toBe("LEDGER_CONFLICT");
    expect(body.message).toContain(opened.entryHash);

    const missing = await append(
      relay,
      tokens.accessToken,
      signEntry(device, updateEntry(device, tokens.account.accountId, 1, opened.entryHash, "renamed")),
      "A".repeat(43),
    );
    expect(missing.status).toBe(409);
  });

  it("accepts genesis only from the account's genesis device, and only into an empty chain", async () => {
    const relay = await start();
    const desktop = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, desktop);
    const phone = createTestDevice();
    const phoneTokens = parse<TokenResponse>(await login(relay, credentials, phone));

    const byOtherDevice = await append(relay, phoneTokens.accessToken, genesisEntry(phone, tokens.account.accountId), null);
    expect(byOtherDevice.status).toBe(403);
    expect(errorOf(byOtherDevice).code).toBe("LEDGER_INVALID");

    const opened = await openChain(relay, desktop, tokens);
    const second = await append(relay, tokens.accessToken, genesisEntry(desktop, tokens.account.accountId), null);
    expect(second.status).toBe(409);

    // A device that is not trusted yet may not append anything else.
    const pendingUpdate = await append(
      relay,
      phoneTokens.accessToken,
      signEntry(phone, updateEntry(phone, tokens.account.accountId, 1, opened.entryHash, "phone")),
      opened.entryHash,
    );
    expect(pendingUpdate.status).toBe(403);
    expect(errorOf(pendingUpdate).code).toBe("DEVICE_PENDING");
  });

  it("refuses an entry with a wrong signature, a wrong seq, or a wrong prev", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const opened = await openChain(relay, device, tokens);
    const accountId = tokens.account.accountId;
    const impostor = createTestDevice();

    const wrongSignature = {
      ...updateEntry(device, accountId, 1, opened.entryHash, "renamed"),
      sig: signContent(impostor.privateKey, SIGNING_CONTEXTS.ledger, updateEntry(device, accountId, 1, opened.entryHash, "renamed")),
    };
    const badSig = await append(relay, tokens.accessToken, wrongSignature, opened.entryHash);
    expect(badSig.status).toBe(403);
    expect(errorOf(badSig).code).toBe("LEDGER_INVALID");

    const wrongSeq = await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, accountId, 5, opened.entryHash, "renamed")), opened.entryHash);
    expect(wrongSeq.status).toBe(403);
    expect(errorOf(wrongSeq).code).toBe("LEDGER_INVALID");

    const wrongPrev = await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, accountId, 1, "A".repeat(43), "renamed")), opened.entryHash);
    expect(wrongPrev.status).toBe(403);
    expect(errorOf(wrongPrev).code).toBe("LEDGER_INVALID");
  });

  it("accepts a signed acknowledgement, checks its hash, and keeps the higher seq", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const opened = await openChain(relay, device, tokens);
    const ack = (seq: number, headHash: string, key = device.privateKey) => ({
      seq,
      headHash,
      sig: signContent(key, SIGNING_CONTEXTS.ack, { account: tokens.account.accountId, deviceId: device.deviceId, seq, headHash }),
    });

    const wrongHash = await relay.request("/v1/ledger/acks", {
      body: ack(0, "A".repeat(43)),
      token: tokens.accessToken,
    });
    expect(wrongHash.status).toBe(403);
    expect(errorOf(wrongHash).code).toBe("LEDGER_INVALID");

    const impostor = createTestDevice();
    const badSig = await relay.request("/v1/ledger/acks", {
      body: ack(0, opened.entryHash, impostor.privateKey),
      token: tokens.accessToken,
    });
    expect(badSig.status).toBe(403);

    const accepted = await relay.request("/v1/ledger/acks", { body: ack(0, opened.entryHash), token: tokens.accessToken });
    expect(accepted.status).toBe(204);
    const listed = parse<{ acks: { deviceId: string; seq: number; headHash: string }[] }>(
      await relay.request("/v1/ledger/acks", { token: tokens.accessToken }),
    );
    expect(listed.acks).toHaveLength(1);
    expect(listed.acks[0]).toMatchObject({ deviceId: device.deviceId, seq: 0, headHash: opened.entryHash });

    // A later acknowledgement replaces it; an older one does not go back.
    const second = parse<AppendBody>(
      await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, tokens.account.accountId, 1, opened.entryHash, "renamed")), opened.entryHash),
    );
    expect((await relay.request("/v1/ledger/acks", { body: ack(1, second.entryHash), token: tokens.accessToken })).status).toBe(204);
    expect((await relay.request("/v1/ledger/acks", { body: ack(0, opened.entryHash), token: tokens.accessToken })).status).toBe(204);
    const afterRegress = parse<{ acks: { seq: number }[] }>(await relay.request("/v1/ledger/acks", { token: tokens.accessToken }));
    expect(afterRegress.acks[0]?.seq).toBe(1);
  });

  it("counts appends per device per hour", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, device);
    const opened = await openChain(relay, device, tokens);
    const accountId = tokens.account.accountId;
    let head = opened.entryHash;
    // The genesis entry is the first of the hour, so nineteen more fit.
    for (let seq = 1; seq <= 19; seq += 1) {
      const response = await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, accountId, seq, head, `name-${seq}`)), head);
      expect(response.status).toBe(200);
      head = parse<AppendBody>(response).entryHash;
    }
    const refused = await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, accountId, 20, head, "one-too-many")), head);
    expect(refused.status).toBe(429);
    expect(errorOf(refused).code).toBe("LEDGER_RATE_LIMITED");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    relay.advance(60 * 60 * 1000 + 1);
    // The access token expired with the hour, so the client logs in again first.
    const later = parse<{ accessToken: string }>(await login(relay, credentials, device));
    const allowed = await append(relay, later.accessToken, signEntry(device, updateEntry(device, accountId, 20, head, "much-later")), head);
    expect(allowed.status).toBe(200);
  });
});

describe("ledger capacity", () => {
  it("refuses an ordinary entry at 1000 entries but still accepts one that shrinks the chain", async () => {
    const relay = await start();
    const device = createTestDevice();
    const { tokens } = await registerAccount(relay, device);
    const opened = await openChain(relay, device, tokens);
    const accountId = tokens.account.accountId;
    // Fill the chain to the cap with rows the fold accepts: each one is a real
    // `device.update` signed by its own device, because the relay now folds what
    // it stores (§2.6 step 6) and a fabricated row would not fold.
    const insert = (values: readonly unknown[]) =>
      relay.db.query(
        "INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        values,
      );
    let head = opened.entryHash;
    for (let seq = 1; seq <= 999; seq += 1) {
      const entry = signEntry(device, updateEntry(device, accountId, seq, head, `fill-${seq}`));
      const hash = entryHashOf(entry);
      // Older than an hour, so the append rate (step 5) is not what answers; the
      // capacity rule (step 4) is.
      await insert([
        accountId,
        seq,
        hash,
        entry.kind,
        entry.signer,
        JSON.stringify(entry),
        Date.parse(AT) - 2 * 60 * 60 * 1000,
      ]);
      head = hash;
    }
    // The rows went in behind the server's back, so its cache still believes the
    // head is the genesis entry; drop it the way `reset-trust` would.
    relay.trust.invalidate(accountId);

    const refused = await append(relay, tokens.accessToken, signEntry(device, updateEntry(device, accountId, 1000, head, "one-too-many")), head);
    expect(refused.status).toBe(403);
    expect(errorOf(refused).code).toBe("LEDGER_FULL");

    const removal = signEntry(device, {
      v: 1,
      account: accountId,
      seq: 1000,
      prev: head,
      at: AT,
      kind: "device.remove",
      signer: device.deviceId,
      body: { deviceId: device.deviceId, reason: "no longer used" },
    });
    const accepted = await append(relay, tokens.accessToken, removal, head);
    expect(accepted.status).toBe(200);
    expect(parse<AppendBody>(accepted).seq).toBe(1000);
  });
});

/* ---- recovery-signed entries (detailed design §2.6, §3.9) ---- */

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * The signing half of the recovery key. Derived here with node's own HKDF so the
 * relay's test does not depend on relay-client's provider plumbing; the salt and
 * info strings are the ones §3.9 fixes.
 */
function recoverySigner(key: Uint8Array): { signPub: string; privateKey: KeyObject } {
  const seed = new Uint8Array(
    hkdfSync("sha256", key, Buffer.from("pi-relay.recovery.v1"), Buffer.from("sign"), 32),
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { signPub: encodeBase64Url(new Uint8Array(spki.subarray(spki.length - 32))), privateKey };
}

/** A genesis entry that carries the recovery key, co-signed by it (§3.9). */
function recoveryGenesis(
  device: TestDevice,
  accountId: string,
  recovery: { signPub: string; wrapPub: string },
  recoveryKey: KeyObject,
): LedgerEntry {
  const unsigned = {
    v: 1,
    account: accountId,
    seq: 0,
    prev: null,
    at: AT,
    kind: "genesis",
    signer: device.deviceId,
    body: { device: device.descriptor, vaultAccess: true, recovery },
  } as unknown as JcsValue;
  return {
    ...(unsigned as unknown as Record<string, unknown>),
    sig: signContent(device.privateKey, SIGNING_CONTEXTS.ledger, unsigned),
    cosig: { recoveryNew: signContent(recoveryKey, SIGNING_CONTEXTS.ledgerCosign, unsigned) },
  } as unknown as LedgerEntry;
}

/** `device.add { via: "recovery" }` signed by the recovery key. */
function recoveryAdd(
  accountId: string,
  seq: number,
  prev: string,
  added: TestDevice,
  recoveryKey: KeyObject,
): LedgerEntry {
  const unsigned = {
    v: 1,
    account: accountId,
    seq,
    prev,
    at: AT,
    kind: "device.add",
    signer: "recovery",
    body: { device: added.descriptor, vaultAccess: true, via: "recovery" },
  } as unknown as JcsValue;
  return {
    ...(unsigned as unknown as Record<string, unknown>),
    sig: signContent(recoveryKey, SIGNING_CONTEXTS.ledger, unsigned),
  } as unknown as LedgerEntry;
}

describe("recovery-signed entries", () => {
  it("lets a pending device add itself with the recovery key", async () => {
    const relay = await start();
    const owner = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, owner);
    const accountId = tokens.account.accountId;
    const recovery = recoverySigner(new Uint8Array(randomBytes(32)));
    const opened = await append(
      relay,
      tokens.accessToken,
      recoveryGenesis(owner, accountId, { signPub: recovery.signPub, wrapPub: encodeBase64Url(new Uint8Array(randomBytes(32))) }, recovery.privateKey),
      null,
    );
    expect(opened.status).toBe(200);
    const genesis = parse<AppendBody>(opened);

    // A phone signs in and is `pending`; with R it adds itself (§2.6 step 1).
    const phone = createTestDevice();
    const phoneTokens = parse<TokenResponse>(await login(relay, credentials, phone));
    const added = await append(
      relay,
      phoneTokens.accessToken,
      recoveryAdd(accountId, 1, genesis.entryHash, phone, recovery.privateKey),
      genesis.entryHash,
    );
    expect(added.status).toBe(200);

    const devices = parse<{ devices: { deviceId: string; relayState: string }[] }>(
      await relay.request("/v1/devices", { token: phoneTokens.accessToken }),
    );
    expect(devices.devices.find((device) => device.deviceId === phone.deviceId)?.relayState).toBe("active");
  });

  it("refuses a recovery-signed entry whose signature is not the key in force", async () => {
    const relay = await start();
    const owner = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, owner);
    const accountId = tokens.account.accountId;
    const recovery = recoverySigner(new Uint8Array(randomBytes(32)));
    const impostor = recoverySigner(new Uint8Array(randomBytes(32)));
    const opened = parse<AppendBody>(
      await append(
        relay,
        tokens.accessToken,
        recoveryGenesis(owner, accountId, { signPub: recovery.signPub, wrapPub: encodeBase64Url(new Uint8Array(randomBytes(32))) }, recovery.privateKey),
        null,
      ),
    );

    const phone = createTestDevice();
    const phoneTokens = parse<TokenResponse>(await login(relay, credentials, phone));
    const refused = await append(
      relay,
      phoneTokens.accessToken,
      recoveryAdd(accountId, 1, opened.entryHash, phone, impostor.privateKey),
      opened.entryHash,
    );

    expect(refused.status).toBe(403);
    expect(errorOf(refused).code).toBe("LEDGER_INVALID");
    expect(errorOf(refused).message).toContain("invalid_signature");
  });

  it("lets a pending device add only itself, not someone else", async () => {
    const relay = await start();
    const owner = createTestDevice();
    const { credentials, tokens } = await registerAccount(relay, owner);
    const accountId = tokens.account.accountId;
    const recovery = recoverySigner(new Uint8Array(randomBytes(32)));
    const opened = parse<AppendBody>(
      await append(
        relay,
        tokens.accessToken,
        recoveryGenesis(owner, accountId, { signPub: recovery.signPub, wrapPub: encodeBase64Url(new Uint8Array(randomBytes(32))) }, recovery.privateKey),
        null,
      ),
    );

    const phone = createTestDevice();
    const stranger = createTestDevice();
    const phoneTokens = parse<TokenResponse>(await login(relay, credentials, phone));
    const refused = await append(
      relay,
      phoneTokens.accessToken,
      recoveryAdd(accountId, 1, opened.entryHash, stranger, recovery.privateKey),
      opened.entryHash,
    );

    expect(refused.status).toBe(403);
    expect(errorOf(refused).code).toBe("DEVICE_PENDING");
  });

  it("folds what it stores: a plain device may not add another device", async () => {
    const relay = await start();
    const owner = createTestDevice();
    const { tokens } = await registerAccount(relay, owner);
    const opened = parse<AppendBody>(await append(relay, tokens.accessToken, genesisEntry(owner, tokens.account.accountId), null));
    const other = createTestDevice();
    const unsigned = {
      v: 1,
      account: tokens.account.accountId,
      seq: 1,
      prev: opened.entryHash,
      at: AT,
      kind: "device.add",
      signer: owner.deviceId,
      body: { device: other.descriptor, vaultAccess: true, via: "pairing" },
    } as unknown as JcsValue;
    const entry = {
      ...(unsigned as unknown as Record<string, unknown>),
      sig: signContent(owner.privateKey, SIGNING_CONTEXTS.ledger, unsigned),
    } as unknown as LedgerEntry;

    const refused = await append(relay, tokens.accessToken, entry, opened.entryHash);

    expect(refused.status).toBe(403);
    expect(errorOf(refused).code).toBe("LEDGER_INVALID");
    // The device is not a Host: only a Host or the recovery key may add devices.
    expect(errorOf(refused).message).toContain("signer_not_allowed");
  });
});
