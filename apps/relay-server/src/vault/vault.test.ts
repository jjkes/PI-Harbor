import type { LedgerEntry, TokenResponse, WrapObject } from "@pi-harbor/shared/relay";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCrypto } from "@pi-harbor/relay-client/node";
import { signWrapObject } from "@pi-harbor/relay-client/vault-keys";
import { encodeBase64Url } from "../base64url.js";
import { errorOf, openChain, parse, registerAccount, startTestRelay, type TestRelay } from "../http/test-harness.js";
import { entryHashOf } from "../http/routes-ledger.js";
import { createTestDevice, signContent, signEntry, signWrap, wrapSigningContent } from "../http/test-harness.js";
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
  /** The sealed key fields; the relay checks the signature and never opens `ct`. */
  const ENC = encodeBase64Url(new Uint8Array(32).fill(7));
  const CT = encodeBase64Url(new Uint8Array(48).fill(9));
  const CT_HASH = encodeBase64Url(new Uint8Array(32).fill(11));

  function unsignedFor(
    device: ReturnType<typeof createTestDevice>,
    accountId: string,
    vaultId: string,
    recipient: string,
    generation = 1,
  ): Omit<WrapObject, "sig"> {
    return {
      v: 1,
      account: accountId,
      vaultId,
      generation,
      recipient,
      enc: ENC,
      ct: CT,
      ctHash: CT_HASH,
      wrapper: device.deviceId,
    };
  }

  function putWrap(relay: TestRelay, token: string, vaultId: string, recipient: string, body: unknown) {
    return relay.request(`/v1/vaults/${vaultId}/keys/${recipient}`, { method: "PUT", token, body });
  }

  it("accepts a wrapped key signed over the appendix D content and serves it back", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const recipient = device.deviceId;
    const wrap = signWrap(device, unsignedFor(device, tokens.account.accountId, VAULT, recipient));

    const put = await putWrap(relay, tokens.accessToken, VAULT, recipient, wrap);
    expect(put.status).toBe(204);

    const got = await relay.request(`/v1/vaults/${VAULT}/keys/${recipient}`, { token: tokens.accessToken });
    expect(got.status).toBe(200);
    expect(parse<WrapObject>(got)).toEqual(wrap);
  });

  it("accepts a wrap object that relay-client's signWrapObject produced", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const recipient = device.deviceId;
    // The client signs `pi-relay.wrap.v1` over `{ account, vaultId, generation,
    // recipient, enc, ctHash }` (appendix D); the relay has to agree byte for byte.
    const wrap = signWrapObject(
      nodeCrypto,
      { deviceId: device.deviceId, signSeed: device.signSeed },
      { account: tokens.account.accountId, vaultId: VAULT, generation: 1, recipient, enc: ENC, ct: CT },
    );

    const put = await putWrap(relay, tokens.accessToken, VAULT, recipient, wrap);
    expect(put.status).toBe(204);

    const got = await relay.request(`/v1/vaults/${VAULT}/keys/${recipient}`, { token: tokens.accessToken });
    expect(got.status).toBe(200);
    expect(parse<WrapObject>(got)).toEqual(wrap);
  });

  it("refuses a wrapped key another device signed", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const impostor = createTestDevice();
    const wrap = signWrap(device, unsignedFor(device, tokens.account.accountId, VAULT, device.deviceId));
    const forged = { ...wrap, sig: signContent(impostor.privateKey, SIGNING_CONTEXTS.wrap, wrapSigningContent(wrap)) };

    const put = await putWrap(relay, tokens.accessToken, VAULT, device.deviceId, forged);

    expect(put.status).toBe(403);
    expect(errorOf(put).code).toBe("VAULT_KEY_UNTRUSTED");
  });

  it("refuses the nine-field content and any tampered signed field", async () => {
    const { relay, device, tokens } = await ownerWithVault();
    const recipient = device.deviceId;
    const unsigned = unsignedFor(device, tokens.account.accountId, VAULT, recipient);

    // Signing everything but `sig` (`v`, `ct` and `wrapper` included) is not the
    // content appendix D names, so it must not verify.
    const nineFields = {
      ...unsigned,
      sig: signContent(device.privateKey, SIGNING_CONTEXTS.wrap, unsigned as never),
    };
    const legacy = await putWrap(relay, tokens.accessToken, VAULT, recipient, nineFields);
    expect(legacy.status).toBe(403);
    expect(errorOf(legacy).code).toBe("VAULT_KEY_UNTRUSTED");

    const signed = signWrap(device, unsigned);
    const tampered: Array<[string, Partial<WrapObject>]> = [
      ["generation", { generation: 2 }],
      ["account", { account: encodeBase64Url(new Uint8Array(16).fill(3)) }],
      ["enc", { enc: encodeBase64Url(new Uint8Array(32).fill(13)) }],
      ["ctHash", { ctHash: encodeBase64Url(new Uint8Array(32).fill(12)) }],
    ];
    for (const [field, change] of tampered) {
      const put = await putWrap(relay, tokens.accessToken, VAULT, recipient, { ...signed, ...change });
      expect(put.status, field).toBe(403);
      expect(errorOf(put).code, field).toBe("VAULT_KEY_UNTRUSTED");
    }

    // Nothing a refused write carried was stored.
    const got = await relay.request(`/v1/vaults/${VAULT}/keys/${recipient}`, { token: tokens.accessToken });
    expect(got.status).toBe(404);
  });
});

describe("vault deletion and collection", () => {
  /** Put a `vault.set` at seq 1 by hand, then drop the cached trust state. */
  async function setCurrentVault(
    relay: TestRelay,
    device: ReturnType<typeof createTestDevice>,
    tokens: TokenResponse,
  ): Promise<void> {
    const opened = (
      await relay.db.query("SELECT entry_hash FROM ledger_entries WHERE account_id = $1 ORDER BY seq DESC LIMIT 1", [
        tokens.account.accountId,
      ])
    ).rows[0];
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
    await relay.db.query(
      `INSERT INTO ledger_entries (account_id, seq, entry_hash, kind, signer, body_json, relay_appended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        tokens.account.accountId,
        1,
        entryHashOf(entry),
        entry.kind,
        entry.signer,
        JSON.stringify(entry),
        Date.parse("2026-12-01T08:00:00.000Z"),
      ],
    );
    relay.trust.invalidate(tokens.account.accountId);
  }

  it("refuses to delete the vault the chain points at", async () => {
    const { relay, device, tokens } = await ownerWithVault({}, true);
    await setCurrentVault(relay, device, tokens);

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
    const left = (
      await relay.db.query("SELECT COUNT(*) AS total FROM vault_objects WHERE vault_id = $1", [OTHER_VAULT])
    ).rows[0];
    expect(Number(left?.total)).toBe(0);
  });

  it("collects a vault nobody wrote to for thirty days and audits it", async () => {
    const { relay, tokens } = await ownerWithVault();
    await putObject(relay, tokens.accessToken, OTHER_VAULT, "a", bytesOf("one"), { "if-none-match": "*" });
    // Age the only row so it is isolated: no `vault.set` points at it, and the
    // last write is older than the thirty-day window.
    await relay.db.query("UPDATE vault_objects SET updated_at = $1 WHERE vault_id = $2", [
      Date.parse("2025-01-01T00:00:00.000Z"),
      OTHER_VAULT,
    ]);

    const rows = (await relay.db.query("SELECT COUNT(*) AS total FROM vault_objects")).rows[0];
    expect(Number(rows?.total)).toBe(1);
    const removed = await relay.server.sweepVaults();

    expect(removed).toBe(1);
    const left = (
      await relay.db.query("SELECT COUNT(*) AS total FROM vault_objects WHERE vault_id = $1", [OTHER_VAULT])
    ).rows[0];
    expect(Number(left?.total)).toBe(0);
    const audit = (await relay.db.query("SELECT COUNT(*) AS total FROM audit_events WHERE kind = 'vault.gc'")).rows[0];
    expect(Number(audit?.total)).toBe(1);
  });
});

void bytesOf;
