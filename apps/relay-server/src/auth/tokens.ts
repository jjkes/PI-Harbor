import { createHash, randomBytes } from "node:crypto";
import type { RelayDeviceState } from "@pi-harbor/shared/relay";
import { recordAudit } from "../audit/events.js";
import { encodeBase64Url } from "../base64url.js";
import { LIMITS } from "../config.js";
import type { Queryable, RelayDb } from "../db/relay-db.js";
import { authRequired, forbidden } from "../http/errors.js";

/** `pra_` and `prr_` make a leaked token recognisable to a secret scanner (detailed design §2.5). */
export const ACCESS_TOKEN_PREFIX = "pra_";
export const REFRESH_TOKEN_PREFIX = "prr_";
const TOKEN_BYTES = 32;
const ID_BYTES = 16;

export interface IssuedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number;
  readonly sessionId: string;
  readonly familyId: string;
}

export interface IssuedFamily extends IssuedTokens {
  readonly accountId: string;
  readonly deviceId: string;
}

/** What an authenticated request proved about its caller. */
export interface AuthContext {
  readonly accountId: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly relayState: RelayDeviceState;
}

export type AccessTokenFailure = "invalid" | "device_blocked" | "account_disabled";

export type AccessTokenResult =
  | { readonly ok: true; readonly auth: AuthContext }
  | { readonly ok: false; readonly reason: AccessTokenFailure };

/** The database holds only this: a SHA-256 hex digest, never the token (detailed design §2.5). */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function newOpaqueToken(prefix: string): string {
  return `${prefix}${encodeBase64Url(randomBytes(TOKEN_BYTES))}`;
}

function newId(): string {
  return encodeBase64Url(randomBytes(ID_BYTES));
}

interface SessionRow {
  readonly id: string;
  readonly account_id: string;
  readonly device_id: string;
  readonly family_id: string;
  readonly expires_at: number;
  readonly rotated_at: number | null;
  readonly revoked_at: number | null;
  readonly relay_state: string;
  readonly account_status: string;
}

const SESSION_SELECT = `
SELECT s.id, s.account_id, s.device_id, s.family_id, s.expires_at, s.rotated_at, s.revoked_at,
       d.relay_state, a.status AS account_status
FROM auth_sessions s
JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id
JOIN accounts a ON a.id = s.account_id`;

function toSessionRow(row: Record<string, unknown>): SessionRow {
  return {
    id: String(row.id),
    account_id: String(row.account_id),
    device_id: String(row.device_id),
    family_id: String(row.family_id),
    expires_at: Number(row.expires_at),
    rotated_at: row.rotated_at === null || row.rotated_at === undefined ? null : Number(row.rotated_at),
    revoked_at: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    relay_state: String(row.relay_state),
    account_status: String(row.account_status),
  };
}

/**
 * A new token family for one login (detailed design §2.5). The refresh token
 * is the family's first row; every rotation adds another row to the family, so
 * revoking the family revokes every device session it ever produced.
 */
export async function issueTokenFamily(
  db: RelayDb,
  input: { accountId: string; deviceId: string; now: number },
): Promise<IssuedTokens> {
  const accessToken = newOpaqueToken(ACCESS_TOKEN_PREFIX);
  const refreshToken = newOpaqueToken(REFRESH_TOKEN_PREFIX);
  const sessionId = newId();
  const familyId = newId();
  const accessExpiresAt = input.now + LIMITS.accessTokenTtlMs;
  const refreshExpiresAt = input.now + LIMITS.refreshTokenTtlMs;
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO auth_sessions (id, account_id, device_id, family_id, refresh_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionId, input.accountId, input.deviceId, familyId, tokenHash(refreshToken), refreshExpiresAt],
    );
    await q.query("INSERT INTO access_tokens (token_hash, session_id, expires_at) VALUES ($1, $2, $3)", [
      tokenHash(accessToken),
      sessionId,
      accessExpiresAt,
    ]);
  });
  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt, sessionId, familyId };
}

/**
 * Rotate a refresh token (detailed design §2.5): the presented row is marked
 * `rotated_at`, a fresh row joins the same family, and a second presentation of
 * the old token revokes the family instead of issuing tokens.
 */
export async function rotateRefreshToken(db: RelayDb, input: { refreshToken: string; now: number }): Promise<IssuedFamily> {
  const issued = await db.tx(async (q): Promise<IssuedFamily | null> => {
    const found = (await q.query(`${SESSION_SELECT} WHERE s.refresh_hash = $1`, [tokenHash(input.refreshToken)])).rows[0];
    if (found === undefined) throw authRequired("the refresh token is not valid");
    const session = toSessionRow(found);
    if (session.revoked_at !== null) throw authRequired("the refresh token is not valid");
    if (session.rotated_at !== null) {
      // A rotated token presented again means two parties hold it: drop the family.
      // The revocation must survive, so the failure is raised after the commit
      // rather than rolling the family back to life.
      await revokeFamily(q, session.family_id, input.now);
      // The family is gone because the token was replayed: that is worth a row.
      await recordAudit(q, input.now, {
        kind: "auth.refresh_replay",
        outcome: "refused",
        accountId: session.account_id,
        deviceId: session.device_id,
      });
      return null;
    }
    if (session.expires_at <= input.now) throw authRequired("the refresh token has expired");
    if (session.account_status === "disabled") throw forbidden("RELAY_ACCOUNT_DISABLED", "this account is disabled");
    if (session.relay_state === "blocked") throw forbidden("DEVICE_BLOCKED", "this device was removed from the account");

    const accessToken = newOpaqueToken(ACCESS_TOKEN_PREFIX);
    const refreshToken = newOpaqueToken(REFRESH_TOKEN_PREFIX);
    const sessionId = newId();
    const accessExpiresAt = input.now + LIMITS.accessTokenTtlMs;
    const refreshExpiresAt = input.now + LIMITS.refreshTokenTtlMs;
    await q.query("UPDATE auth_sessions SET rotated_at = $1 WHERE id = $2", [input.now, session.id]);
    await q.query(
      `INSERT INTO auth_sessions (id, account_id, device_id, family_id, refresh_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionId, session.account_id, session.device_id, session.family_id, tokenHash(refreshToken), refreshExpiresAt],
    );
    await q.query("INSERT INTO access_tokens (token_hash, session_id, expires_at) VALUES ($1, $2, $3)", [
      tokenHash(accessToken),
      sessionId,
      accessExpiresAt,
    ]);
    return {
      accessToken,
      refreshToken,
      accessExpiresAt,
      refreshExpiresAt,
      sessionId,
      familyId: session.family_id,
      accountId: session.account_id,
      deviceId: session.device_id,
    };
  });
  if (issued === null) throw authRequired("the refresh token was already used, so the whole token family was revoked");
  return issued;
}

/**
 * Every request re-reads the token (detailed design §2.5), so a revocation is
 * effective at once: the hash must hit, the token must be unexpired, the
 * session must be live, the device must not be `blocked` and the account must
 * not be `disabled`.
 */
export async function verifyAccessToken(db: Queryable, token: string, now: number): Promise<AccessTokenResult> {
  const row = (
    await db.query(
      `SELECT a.session_id, a.expires_at AS token_expires_at, s.account_id, s.device_id, s.family_id,
              s.expires_at AS session_expires_at, s.revoked_at, d.relay_state, acct.status AS account_status
       FROM access_tokens a
       JOIN auth_sessions s ON s.id = a.session_id
       JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id
       JOIN accounts acct ON acct.id = s.account_id
       WHERE a.token_hash = $1`,
      [tokenHash(token)],
    )
  ).rows[0];
  if (row === undefined) return { ok: false, reason: "invalid" };
  if (Number(row.token_expires_at) <= now) return { ok: false, reason: "invalid" };
  if (row.revoked_at !== null && row.revoked_at !== undefined) return { ok: false, reason: "invalid" };
  if (Number(row.session_expires_at) <= now) return { ok: false, reason: "invalid" };
  if (String(row.account_status) === "disabled") return { ok: false, reason: "account_disabled" };
  if (String(row.relay_state) === "blocked") return { ok: false, reason: "device_blocked" };
  const relayState = String(row.relay_state);
  if (relayState !== "active" && relayState !== "pending" && relayState !== "blocked") {
    throw new Error(`the relay database holds an unknown device state: ${relayState}`);
  }
  return {
    ok: true,
    auth: {
      accountId: String(row.account_id),
      deviceId: String(row.device_id),
      sessionId: String(row.session_id),
      familyId: String(row.family_id),
      relayState,
    },
  };
}

/** One session ends here; the rest of the family keeps working. */
export async function revokeSession(db: Queryable, sessionId: string, now: number): Promise<void> {
  await db.query("UPDATE auth_sessions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, sessionId]);
}

/** Refresh replay: every session in the family stops working. */
export async function revokeFamily(db: Queryable, familyId: string, now: number): Promise<void> {
  await db.query("UPDATE auth_sessions SET revoked_at = $1 WHERE family_id = $2 AND revoked_at IS NULL", [
    now,
    familyId,
  ]);
}

/** Logout from one device: every family that device ever opened. */
export async function revokeDeviceSessions(
  db: Queryable,
  input: { accountId: string; deviceId: string; now: number },
): Promise<void> {
  await db.query(
    "UPDATE auth_sessions SET revoked_at = $1 WHERE account_id = $2 AND device_id = $3 AND revoked_at IS NULL",
    [input.now, input.accountId, input.deviceId],
  );
}

/** Changing the password or a reset code ends every other device's sessions. */
export async function revokeOtherDeviceSessions(
  db: Queryable,
  input: { accountId: string; deviceId: string; now: number },
): Promise<void> {
  await db.query(
    "UPDATE auth_sessions SET revoked_at = $1 WHERE account_id = $2 AND device_id <> $3 AND revoked_at IS NULL",
    [input.now, input.accountId, input.deviceId],
  );
}
