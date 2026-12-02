import type { LedgerEntry, TokenResponse } from "@pi-harbor/shared/relay";
import { afterEach, describe, expect, it } from "vitest";
import { encodeBase64Url } from "../base64url.js";
import { errorOf, openChain, parse, registerAccount, startTestRelay, type TestRelay } from "../http/test-harness.js";
import { entryHashOf } from "../http/routes-ledger.js";
import { createTestDevice, signContent, signEntry } from "../http/test-harness.js";
import { SIGNING_CONTEXTS } from "@pi-harbor/shared/relay";

/*
 * The vault object store (detailed design §2.9). The relay never reads an object:
 * these tests pin who may write, how conditional writes behave, where the quotas
 * bite, and that a wrapped key has to carry the wrapper's signature.
 */

const relays: TestRelay[] = [];
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
});

async function start(env: NodeJS.ProcessEnv = {}): Promise<TestRelay> {
  const relay = await startTestRelay({ openSignup: true, env });
  relays.push(relay);
  return relay;
}

/** A vault id the §2.9 pattern accepts. */
const VAULT = "vault-aaaaaaaaaaaaaaaa";
const OTHER_VAULT = "vault-bbbbbbbbbbbbbbbb";

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function ownerWithVault(env: NodeJS.ProcessEnv = {}, host = false) {
  const relay = await start(env);
  // A Host may write `vault.set`; a plain device may not (fold: signer_not_allowed).
  const device = createTestDevice(host ? { hostId: "host_vault_test" } : {});
  const { credentials, tokens } = await registerAccount(relay, device);
  await openChain(relay, device, tokens);
  return { relay, device, credentials, tokens };
}

function putObject(
  relay: TestRelay,
  token: string,
  vaultId: string,
  path: string,
  body: Uint8Array,
  headers: Record<string, string>,
) {
  return relay.request(`/v1/vaults/${vaultId}/objects/${path}`, {
    method: "PUT",
    token,
    rawBody: Buffer.from(body),
    contentType: "application/octet-stream",
    headers,
  });
}

describe("vault objects", () => {
  it("answers the probe with the caps and the bytes in use", async () => {
    const { relay, tokens } = await ownerWithVault();

    const probe = await relay.request("/v1/vault/probe", { token: tokens.accessToken });

    expect(probe.status).toBe(200);
    const body = parse<{ conditionalWrites: boolean; maxObjectBytes: number; maxAccountBytes: number; usedBytes: number }>(probe);
    expect(body.conditionalWrites).toBe(true);
    expect(body.usedBytes).toBe(0);
    expect(body.maxAccountBytes).toBeGreaterThanOrEqual(body.maxObjectBytes);
  });

  it("creates with If-None-Match, refuses a second create, and serves the bytes back", async () => {
    const { relay, tokens } = await ownerWithVault();
    const body = bytesOf("ciphertext-1");

    const created = await putObject(relay, tokens.accessToken, VAULT, "keys/providers/openai", body, {
      "if-none-match": "*",
    });
    expect(created.status).toBe(201);
    const etag = created.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);

    const again = await putObject(relay, tokens.accessToken, VAULT, "keys/providers/openai", bytesOf("other"), {
      "if-none-match": "*",
    });
    expect(again.status).toBe(412);
    expect(errorOf(again).code).toBe("RELAY_PRECONDITION_FAILED");

    const fetched = await relay.request(`/v1/vaults/${VAULT}/objects/keys/providers/openai`, {
      token: tokens.accessToken,
    });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("etag")).toBe(etag);
    expect(Buffer.from(fetched.text, "utf8").toString()).toBe("ciphertext-1");
  });

  it("overwrites only with the ETag it holds, and refuses an unconditional write", async () => {
    const { relay, tokens } = await ownerWithVault();
    const created = await putObject(relay, tokens.accessToken, VAULT, "a", bytesOf("one"), {
      "if-none-match": "*",
    });
    const etag = created.headers.get("etag") ?? "";

    expect((await putObject(relay, tokens.accessToken, VAULT, "a", bytesOf("two"), {})).status).toBe(400);
    expect(
      (await putObject(relay, tokens.accessToken, VAULT, "a", bytesOf("two"), { "if-match": '"AAAA"' })).status,
    ).toBe(412);
    const replaced = await putObject(relay, tokens.accessToken, VAULT, "a", bytesOf("two"), {
      "if-match": etag,
    });
    expect(replaced.status).toBe(200);
    expect(replaced.headers.get("etag")).not.toBe(etag);
  });

  it("refuses an object over the per-object cap and an account over its quota", async () => {
    const { relay, tokens } = await ownerWithVault({
      RELAY_VAULT_MAX_OBJECT_BYTES: "1024",
      RELAY_VAULT_MAX_ACCOUNT_BYTES: "1500",
    });

    const tooBig = await putObject(relay, tokens.accessToken, VAULT, "big", new Uint8Array(1025), {
      "if-none-match": "*",
    });
    expect(tooBig.status).toBe(413);
    expect(errorOf(tooBig).code).toBe("VAULT_QUOTA_EXCEEDED");

    expect(
      (await putObject(relay, tokens.accessToken, VAULT, "first", new Uint8Array(1000), { "if-none-match": "*" }))
        .status,
    ).toBe(201);
    const overAccount = await putObject(relay, tokens.accessToken, VAULT, "second", new Uint8Array(600), {
      "if-none-match": "*",
    });
    expect(overAccount.status).toBe(507);
    expect(errorOf(overAccount).code).toBe("VAULT_QUOTA_EXCEEDED");
  });

  it("deletes an object and answers 404 for one that is not there", async () => {
    const { relay, tokens } = await ownerWithVault();
    await putObject(relay, tokens.accessToken, VAULT, "a", bytesOf("one"), { "if-none-match": "*" });

    const removed = await relay.request(`/v1/vaults/${VAULT}/objects/a`, {
      method: "DELETE",
      token: tokens.accessToken,
    });
    expect(removed.status).toBe(204);

    const missing = await relay.request(`/v1/vaults/${VAULT}/objects/a`, { token: tokens.accessToken });
    expect(missing.status).toBe(404);
  });

  it("refuses a path outside the allowlist", async () => {
    const { relay, tokens } = await ownerWithVault();

    // A literal `..` never reaches the relay: the URL parser normalises it. The
    // allowlist is what stops everything else, so that is what this pins.
    const escaped = await putObject(relay, tokens.accessToken, VAULT, "a/%20/b", bytesOf("one"), {
      "if-none-match": "*",
    });

    expect(escaped.status).toBe(400);
  });
});

describe("vault wrapped keys", () => {
  function wrapFor(
    device: ReturnType<typeof createTestDevice>,
    accountId: string,
    vaultId: string,
    recipient: string,
    generation = 1,
  ): Record<string, unknown> {
    const unsigned = {
      v: 1,
      account: accountId,
      vaultId,
      generation,
      recipient,
      enc: encodeBase64Url(new Uint8Array(32).fill(7)),
      ct: encodeBase64Url(new Uint8Array(48).fill(9)),
      ctHash: encodeBase64Url(new Uint8Array(32).fill(11)),
      wrapper: device.deviceId,
    };
    return {
      ...unsigned,
      sig: signEntrySignature(device, unsigned),
    };
  }

  function signEntrySignature(device: ReturnType<typeof createTestDevice>, unsigned: object): string {
    return signContent(device.privateKey, SIGNING_CONTEXTS.wrap, unsigned as never);
  }

  it("accepts a wrapped key signed by the wrapper and serves it back", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const recipient = device.deviceId;
    const wrap = wrapFor(device, tokens.account.accountId, VAULT, recipient);

    const put = await relay.request(`/v1/vaults/${VAULT}/keys/${recipient}`, {
      method: "PUT",
      token: tokens.accessToken,
      body: wrap,
    });
    expect(put.status).toBe(204);

    const got = await relay.request(`/v1/vaults/${VAULT}/keys/${recipient}`, { token: tokens.accessToken });
    expect(got.status).toBe(200);
    expect(parse<{ recipient: string }>(got).recipient).toBe(recipient);
  });

  it("refuses a wrapped key another device signed", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const impostor = createTestDevice();
    const wrap = wrapFor(device, tokens.account.accountId, VAULT, device.deviceId);
    const tampered = { ...wrap, sig: signEntry(impostor, wrap as never).sig };

    const put = await relay.request(`/v1/vaults/${VAULT}/keys/${device.deviceId}`, {
      method: "PUT",
      token: tokens.accessToken,
      body: tampered,
    });

    expect(put.status).toBe(403);
    expect(errorOf(put).code).toBe("VAULT_KEY_UNTRUSTED");
  });
});

describe("vault deletion and collection", () => {
  /** Put a `vault.set` at seq 1 by hand, then drop the cached trust state. */
  function setCurrentVault(relay: TestRelay, device: ReturnType<typeof createTestDevice>, tokens: TokenResponse): void {
    const opened = relay.db.connection
      .prepare("SELECT entry_hash FROM ledger_entries WHERE account_id = ? ORDER BY seq DESC LIMIT 1")
      .get(tokens.account.accountId);
    const entry: LedgerEntry = signEntry(device, {
      v: 1,
      account: tokens.account.accountId,
      seq: 1,
      prev: String(opened?.entry_hash),
      at: "2026-12-01T08:00:00.000Z",
      kind: "vault.set",
      signer: device.deviceId,
      body: { vaultId: VAULT, generation: 1 },
    });
    relay.db.connection
      .prepare(
        `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tokens.account.accountId,
        1,
        entryHashOf(entry),
        entry.kind,
        entry.signer,
        JSON.stringify(entry),
        Date.parse("2026-12-01T08:00:00.000Z"),
      );
    relay.trust.invalidate(tokens.account.accountId);
  }

  it("refuses to delete the vault the chain points at", async () => {
    const { relay, device, tokens } = await ownerWithVault({}, true);
    setCurrentVault(relay, device, tokens);

    const refused = await relay.request(`/v1/vaults/${VAULT}`, { method: "DELETE", token: tokens.accessToken });

    expect(refused.status).toBe(409);
    expect(errorOf(refused).code).toBe("VAULT_ROTATION_PENDING");
  });

  it("deletes another vault with its objects and wrapped keys", async () => {
    const { relay, tokens } = await ownerWithVault();
    await putObject(relay, tokens.accessToken, OTHER_VAULT, "a", bytesOf("one"), { "if-none-match": "*" });

    const removed = await relay.request(`/v1/vaults/${OTHER_VAULT}`, {
      method: "DELETE",
      token: tokens.accessToken,
    });

    expect(removed.status).toBe(204);
    const left = relay.db.connection
      .prepare("SELECT COUNT(*) AS total FROM vault_objects WHERE vault_id = ?")
      .get(OTHER_VAULT);
    expect(Number(left?.total)).toBe(0);
  });

  it("collects a vault nobody wrote to for thirty days and audits it", async () => {
    const { relay, tokens } = await ownerWithVault();
    await putObject(relay, tokens.accessToken, OTHER_VAULT, "a", bytesOf("one"), { "if-none-match": "*" });
    // Age the only row so it is isolated: no `vault.set` points at it, and the
    // last write is older than the thirty-day window.
    relay.db.connection
      .prepare("UPDATE vault_objects SET updated_at = ? WHERE vault_id = ?")
      .run(Date.parse("2025-01-01T00:00:00.000Z"), OTHER_VAULT);

    const rows = relay.db.connection.prepare("SELECT COUNT(*) AS total FROM vault_objects").get();
    expect(Number(rows?.total)).toBe(1);
    const removed = relay.server.sweepVaults();

    expect(removed).toBe(1);
    const left = relay.db.connection
      .prepare("SELECT COUNT(*) AS total FROM vault_objects WHERE vault_id = ?")
      .get(OTHER_VAULT);
    expect(Number(left?.total)).toBe(0);
    const audit = relay.db.connection
      .prepare("SELECT COUNT(*) AS total FROM audit_events WHERE kind = 'vault.gc'")
      .get();
    expect(Number(audit?.total)).toBe(1);
  });
});

void bytesOf;
