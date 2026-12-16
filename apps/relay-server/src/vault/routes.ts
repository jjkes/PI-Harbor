/*
 * The vault object store (detailed design §2.9): encrypted objects and wrapped
 * vault keys, plus the whole-vault delete and the isolated-vault sweep.
 *
 * The relay stores ciphertext and cannot read it. It does enforce who may write:
 * the caller has to be an `active` device whose folded trust state holds vault
 * access, and a wrapped key has to carry the wrapper's own signature. Nothing
 * here inspects a plaintext, and nothing here leaks a body into a message.
 */
import { createHash } from "node:crypto";
import { type VaultProbe, SIGNING_CONTEXTS, type WrapContent, WrapObjectSchema } from "@pi-harbor/shared/relay";
import { recordAudit } from "../audit/events.js";
import type { AuthContext } from "../auth/tokens.js";
import { verifySignature } from "../auth/verify.js";
import { encodeBase64Url } from "../base64url.js";
import type { JcsValue } from "../canonical.js";
import { LIMITS, type RelayConfig } from "../config.js";
import type { Queryable, RelayDb } from "../db/relay-db.js";
import { deviceSignPubOf } from "../ledger/device-sign-pub.js";
import type { RelayHandler, RelayRequest, RelayResponse, RelayServices } from "../http/context.js";
import { requireDevice } from "../http/context.js";
import { badRequest, forbidden, notFound, rateLimited, RelayHttpError } from "../http/errors.js";
import type { RouteDefinition } from "../http/router.js";
import { validate } from "../http/validate.js";

export const VAULT_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "GET", path: "/v1/vault/probe", value: probe },
  { method: "GET", path: "/v1/vaults/{vaultId}/objects/{path*}", value: getObject },
  { method: "PUT", path: "/v1/vaults/{vaultId}/objects/{path*}", value: putObject },
  { method: "DELETE", path: "/v1/vaults/{vaultId}/objects/{path*}", value: deleteObject },
  { method: "GET", path: "/v1/vaults/{vaultId}/keys/{recipient}", value: getWrap },
  { method: "PUT", path: "/v1/vaults/{vaultId}/keys/{recipient}", value: putWrap },
  { method: "DELETE", path: "/v1/vaults/{vaultId}", value: deleteVault },
];

/** §2.9: an explicit id, and a relative path that cannot escape the vault. */
const VAULT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const OBJECT_PATH = /^[A-Za-z0-9._/-]{1,512}$/;
const MINUTE_MS = 60 * 1000;
const GC_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

function jcs(value: object): JcsValue {
  return value as JcsValue;
}

function etagOf(body: Uint8Array): string {
  return `"${encodeBase64Url(new Uint8Array(createHash("sha256").update(body).digest()))}"`;
}

/**
 * The caller, once the folded chain says this device holds the vault key.
 * Everything under `/v1/vaults` starts here (§2.9).
 */
async function requireVaultAccess(services: RelayServices, request: RelayRequest): Promise<AuthContext> {
  const auth = await requireDevice(services, request, "active");
  const state = await services.trust.state(auth.accountId);
  if (state === null || state.devices.get(auth.deviceId)?.vaultAccess !== true) {
    throw forbidden("RELAY_FORBIDDEN", "this device has no vault access");
  }
  return auth;
}

function requireVaultId(request: RelayRequest): string {
  const vaultId = request.params.vaultId ?? "";
  if (!VAULT_ID.test(vaultId)) throw badRequest("vaultId is 16 to 64 url-safe characters");
  return vaultId;
}

function requireObjectPath(request: RelayRequest): string {
  const path = request.params.path ?? "";
  if (!OBJECT_PATH.test(path) || path.startsWith("/") || path.split("/").includes("..")) {
    throw badRequest("the object path is invalid");
  }
  return path;
}

async function usedBytes(db: Queryable, accountId: string): Promise<number> {
  const objects = (
    await db.query("SELECT COALESCE(SUM(size), 0) AS total FROM vault_objects WHERE account_id = $1", [accountId])
  ).rows[0];
  const wraps = (
    await db.query("SELECT COALESCE(SUM(LENGTH(wrapped_json)), 0) AS total FROM vault_keys WHERE account_id = $1", [
      accountId,
    ])
  ).rows[0];
  return Number(objects?.total ?? 0) + Number(wraps?.total ?? 0);
}

/** §2.9: at most 120 vault writes a minute per account. */
function checkWriteRate(services: RelayServices, accountId: string): void {
  const now = services.now();
  const recent = services.vaultWrites.get(accountId) ?? [];
  const kept = recent.filter((at) => now - at < MINUTE_MS);
  if (kept.length >= LIMITS.vaultWritesPerAccountPerMinute) {
    const oldest = kept[0] ?? now;
    throw rateLimited(
      "RELAY_RATE_LIMITED",
      `an account writes at most ${LIMITS.vaultWritesPerAccountPerMinute} vault entries a minute`,
      Math.max(1, oldest + MINUTE_MS - now),
    );
  }
  kept.push(now);
  services.vaultWrites.set(accountId, kept);
}

async function probe(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const body: VaultProbe = {
    conditionalWrites: true,
    maxObjectBytes: services.config.vaultMaxObjectBytes,
    maxAccountBytes: services.config.vaultMaxAccountBytes,
    usedBytes: await usedBytes(services.db, auth.accountId),
  };
  return { status: 200, body };
}

async function getObject(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const path = requireObjectPath(request);
  const row = (
    await services.db.query("SELECT body, etag FROM vault_objects WHERE account_id = $1 AND vault_id = $2 AND path = $3", [
      auth.accountId,
      vaultId,
      path,
    ])
  ).rows[0];
  if (row === undefined) throw notFound("there is no object at that path");
  return {
    status: 200,
    body: new Uint8Array(row.body as Uint8Array),
    headers: { etag: String(row.etag) },
  };
}

async function putObject(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const path = requireObjectPath(request);
  const body = request.body;
  if (!(body instanceof Uint8Array)) throw badRequest("a vault object is uploaded as octet-stream bytes");
  const config: RelayConfig = services.config;
  if (body.byteLength > config.vaultMaxObjectBytes) {
    throw new RelayHttpError({
      status: 413,
      code: "VAULT_QUOTA_EXCEEDED",
      message: `an object is at most ${config.vaultMaxObjectBytes} bytes`,
    });
  }
  const ifNoneMatch = headerValue(request, "if-none-match");
  const ifMatch = headerValue(request, "if-match");
  if (ifNoneMatch === null && ifMatch === null) {
    throw badRequest("a vault write needs If-None-Match or If-Match");
  }

  const existing = (
    await services.db.query("SELECT etag, size FROM vault_objects WHERE account_id = $1 AND vault_id = $2 AND path = $3", [
      auth.accountId,
      vaultId,
      path,
    ])
  ).rows[0];
  const etag = etagOf(body);
  if (ifNoneMatch !== null) {
    if (ifNoneMatch !== "*") throw badRequest('If-None-Match takes only "*"');
    if (existing !== undefined) throw preconditionFailed("the object already exists");
  } else if (existing === undefined || String(existing.etag) !== ifMatch) {
    throw preconditionFailed("the object changed since that ETag");
  }

  const replacing = existing === undefined ? 0 : Number(existing.size);
  const total = (await usedBytes(services.db, auth.accountId)) - replacing + body.byteLength;
  if (total > config.vaultMaxAccountBytes) {
    throw new RelayHttpError({
      status: 507,
      code: "VAULT_QUOTA_EXCEEDED",
      message: `this account holds at most ${config.vaultMaxAccountBytes} bytes`,
    });
  }
  checkWriteRate(services, auth.accountId);
  await services.db.query(
    `INSERT INTO vault_objects (account_id, vault_id, path, etag, size, body, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (account_id, vault_id, path) DO UPDATE SET
       etag = EXCLUDED.etag, size = EXCLUDED.size, body = EXCLUDED.body, updated_at = EXCLUDED.updated_at`,
    [auth.accountId, vaultId, path, etag, body.byteLength, Buffer.from(body), services.now()],
  );
  return {
    status: existing === undefined ? 201 : 200,
    body: { etag },
    headers: { etag },
  };
}

async function deleteObject(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const path = requireObjectPath(request);
  const removed = await services.db.query(
    "DELETE FROM vault_objects WHERE account_id = $1 AND vault_id = $2 AND path = $3",
    [auth.accountId, vaultId, path],
  );
  if ((removed.rowCount ?? 0) > 0) {
    // The path is request data; the row records that an object went, not which.
    await recordAudit(services.db, services.now(), {
      kind: "vault.delete",
      outcome: "ok",
      accountId: auth.accountId,
      deviceId: auth.deviceId,
      detail: "object",
    });
  }
  return { status: 204 };
}

async function getWrap(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const recipient = requireRecipient(request);
  const row = (
    await services.db.query(
      "SELECT wrapped_json FROM vault_keys WHERE account_id = $1 AND vault_id = $2 AND recipient = $3",
      [auth.accountId, vaultId, recipient],
    )
  ).rows[0];
  if (row === undefined) throw notFound("there is no wrapped key for that recipient");
  return { status: 200, body: JSON.parse(String(row.wrapped_json)) };
}

async function putWrap(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const recipient = requireRecipient(request);
  const wrap = validate(WrapObjectSchema, request.body, "the wrapped vault key");
  if (wrap.wrapper !== auth.deviceId) throw forbidden("VAULT_KEY_UNTRUSTED", "a device wraps only its own keys");
  if (wrap.vaultId !== vaultId || wrap.recipient !== recipient) {
    throw forbidden("VAULT_KEY_UNTRUSTED", "the wrapped key belongs to another vault or recipient");
  }
  // Appendix D: `sig` covers the wrap content `{ account, vaultId, generation,
  // recipient, enc, ctHash }`, not the whole object: `v`, `ct` and `wrapper`
  // stay out of the signed bytes.
  const content: WrapContent = {
    account: wrap.account,
    vaultId: wrap.vaultId,
    generation: wrap.generation,
    recipient: wrap.recipient,
    enc: wrap.enc,
    ctHash: wrap.ctHash,
  };
  const signPub = await deviceSignPubOf(services.db, auth.accountId, auth.deviceId);
  if (!verifySignature(SIGNING_CONTEXTS.wrap, signPub, jcs(content), wrap.sig)) {
    throw forbidden("VAULT_KEY_UNTRUSTED", "the wrapped key is not signed by this device");
  }
  checkWriteRate(services, auth.accountId);
  await services.db.query(
    `INSERT INTO vault_keys (account_id, vault_id, recipient, wrapper_device_id, wrapped_json, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id, vault_id, recipient) DO UPDATE SET
       wrapper_device_id = EXCLUDED.wrapper_device_id, wrapped_json = EXCLUDED.wrapped_json,
       updated_at = EXCLUDED.updated_at`,
    [auth.accountId, vaultId, recipient, auth.deviceId, JSON.stringify(wrap), services.now()],
  );
  return { status: 204 };
}

function requireRecipient(request: RelayRequest): string {
  const recipient = request.params.recipient ?? "";
  // A recipient is a device id or `recovery-` plus twelve Crockford characters.
  if (!/^(?:[0-9a-hjkmnp-tv-z]{26}|recovery-[0-9a-hjkmnp-tv-z]{12})$/.test(recipient)) {
    throw badRequest("the recipient is neither a device id nor a recovery id");
  }
  return recipient;
}

/**
 * `DELETE /v1/vaults/{vaultId}` (§2.9). The vault the chain currently points at
 * cannot be dropped: that is a rotation in progress, not garbage.
 */
async function deleteVault(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireVaultAccess(services, request);
  const vaultId = requireVaultId(request);
  const state = await services.trust.state(auth.accountId);
  if (state?.vault?.vaultId === vaultId) {
    throw new RelayHttpError({
      status: 409,
      code: "VAULT_ROTATION_PENDING",
      message: "this vault is the one the chain currently points at",
    });
  }
  await deleteVaultRows(services.db, auth.accountId, vaultId);
  await recordAudit(services.db, services.now(), {
    kind: "vault.delete",
    outcome: "ok",
    accountId: auth.accountId,
    deviceId: auth.deviceId,
    detail: "vault",
  });
  return { status: 204 };
}

async function deleteVaultRows(db: RelayDb, accountId: string, vaultId: string): Promise<void> {
  await db.tx(async (q) => {
    await q.query("DELETE FROM vault_objects WHERE account_id = $1 AND vault_id = $2", [accountId, vaultId]);
    await q.query("DELETE FROM vault_keys WHERE account_id = $1 AND vault_id = $2", [accountId, vaultId]);
  });
}

/**
 * Isolated-vault sweep (§2.9): a vault the chain does not point at (neither the
 * newest `vault.set` nor the one before it) and nobody wrote to for thirty days
 * is deleted, with a `vault.gc` audit row. This is how a half-finished rotation
 * stops costing quota forever.
 */
export async function sweepIsolatedVaults(services: RelayServices, now = services.now()): Promise<number> {
  const accounts = (await services.db.query("SELECT id FROM accounts")).rows;
  let removed = 0;
  for (const account of accounts) {
    const accountId = String(account.id);
    const keep = new Set<string>();
    const rows = (
      await services.db.query(
        "SELECT body_json FROM ledger_entries WHERE account_id = $1 AND kind = 'vault.set' ORDER BY seq DESC LIMIT 2",
        [accountId],
      )
    ).rows;
    for (const row of rows) {
      const body = JSON.parse(String(row.body_json)).body;
      if (typeof body?.vaultId === "string") keep.add(body.vaultId);
    }
    const candidates = (
      await services.db.query(
        `SELECT vault_id, MAX(updated_at) AS last FROM (
           SELECT vault_id, updated_at FROM vault_objects WHERE account_id = $1
           UNION ALL
           SELECT vault_id, updated_at FROM vault_keys WHERE account_id = $2
         ) AS combined GROUP BY vault_id`,
        [accountId, accountId],
      )
    ).rows;
    for (const candidate of candidates) {
      const vaultId = String(candidate.vault_id);
      if (keep.has(vaultId)) continue;
      if (Number(candidate.last) > now - GC_IDLE_MS) continue;
      await deleteVaultRows(services.db, accountId, vaultId);
      await recordAudit(services.db, now, { kind: "vault.gc", outcome: "ok", accountId, detail: "vault" });
      removed += 1;
    }
  }
  return removed;
}

function headerValue(request: RelayRequest, name: string): string | null {
  const raw = request.headers[name];
  if (raw === undefined) return null;
  const value = Array.isArray(raw) ? raw.join(",") : raw;
  return value.length === 0 ? null : value;
}

function preconditionFailed(message: string): RelayHttpError {
  return new RelayHttpError({ status: 412, code: "RELAY_PRECONDITION_FAILED", message });
}
