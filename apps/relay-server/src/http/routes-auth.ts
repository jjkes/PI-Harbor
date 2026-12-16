import { createHash, randomBytes } from "node:crypto";
import {
  type DeviceDescriptor,
  type LoginDevice,
  LoginRequestSchema,
  PasswordRequestSchema,
  PasswordResetRequestSchema,
  RELAY_PROTOCOL,
  RefreshRequestSchema,
  RegisterRequestSchema,
  type RelayDeviceState,
  SIGNING_CONTEXTS,
  type TokenResponse,
} from "@pi-harbor/shared/relay";
import { recordAudit } from "../audit/events.js";
import { hashPassword, verifyPassword, verifyUnknownPassword } from "../auth/password.js";
import {
  type IssuedTokens,
  issueTokenFamily,
  revokeDeviceSessions,
  revokeOtherDeviceSessions,
  rotateRefreshToken,
} from "../auth/tokens.js";
import { verifySignature } from "../auth/verify.js";
import { encodeBase64Url, decodeBase64Url } from "../base64url.js";
import { LIMITS } from "../config.js";
import type { Queryable } from "../db/relay-db.js";
import { deviceIdFromSignPub } from "../device-id.js";
import type { RelayHandler, RelayRequest, RelayResponse, RelayServices } from "./context.js";
import { isoTimestamp, ledgerHead, requireDevice, wireRelayState } from "./context.js";
import { authRequired, forbidden, notFound, RelayHttpError, setupCodeRequired } from "./errors.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

/**
 * One message for "no such account" and for "wrong password" (detailed design
 * §2.5 step 7, summary §7.7): the client shows one sentence and a probe cannot
 * tell the two cases apart.
 */
const CREDENTIALS_INCORRECT = "the email or the password is not correct";

const SUSPENDED = 503;

type AccountStatus = "active" | "disabled";
type SetupCodePurpose = "activate" | "reset";

interface AccountRow {
  readonly id: string;
  readonly email: string;
  readonly password_hash: string | null;
  readonly status: AccountStatus;
  readonly genesis_device_id: string | null;
}

interface DeviceRow {
  readonly device_id: string;
  readonly sign_pub: string;
  readonly noise_pub: string;
  readonly wrap_pub: string;
  readonly relay_state: RelayDeviceState;
}

/** One exported table of routes; the server concatenates them into one router. */
export const AUTH_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "GET", path: "/v1/info", value: info },
  { method: "GET", path: "/v1/health", value: health },
  { method: "POST", path: "/v1/auth/challenge", value: challenge },
  { method: "POST", path: "/v1/auth/register", value: register },
  { method: "POST", path: "/v1/auth/login", value: login },
  { method: "POST", path: "/v1/auth/refresh", value: refresh },
  { method: "POST", path: "/v1/auth/logout", value: logout },
  { method: "POST", path: "/v1/auth/password", value: password },
  { method: "POST", path: "/v1/auth/password/reset", value: resetPassword },
];

/** `setup_codes` holds only this digest, never the code itself. */
export function hashSetupCode(code: string): string {
  return createHash("sha256").update(code.trim(), "utf8").digest("hex");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function newAccountId(): string {
  return encodeBase64Url(randomBytes(16));
}

/** Nothing is trusted before the schema says it is well formed (detailed design §2.4). */
function info(_request: RelayRequest, services: RelayServices): RelayResponse {
  return {
    status: 200,
    body: { protocol: RELAY_PROTOCOL, origin: services.config.publicOrigin, openSignup: services.config.openSignup },
  };
}

async function health(_request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  try {
    await services.db.query("SELECT 1");
  } catch (error) {
    throw new RelayHttpError({
      status: SUSPENDED,
      code: "RELAY_INTERNAL",
      message: "the relay database is not readable",
      cause: error,
    });
  }
  return { status: 200, body: { status: "ok" } };
}

function challenge(request: RelayRequest, services: RelayServices): RelayResponse {
  limitUnauthenticated(services, request);
  const issued = services.challenges.issue();
  return { status: 200, body: { challenge: issued.challenge, expiresAt: isoTimestamp(issued.expiresAt) } };
}

async function register(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  if (!services.config.openSignup) throw notFound("registration is closed on this relay");
  limitUnauthenticated(services, request);
  const body = validate(RegisterRequestSchema, request.body, "the registration request");
  const email = normalizeEmail(body.email);
  const key = { account: email, ip: request.clientIp };
  services.limiter.checkLogin(key);
  const descriptor = verifyDeviceProof(services, body.device);
  if ((await findAccountByEmail(services.db, email)) !== null) {
    // A generic refusal: registration must not confirm that an email is known.
    throw badRequestOf("this email cannot be registered");
  }
  const passwordHash = await hashPassword(body.password);
  const accountId = newAccountId();
  const now = services.now();
  await services.db.tx(async (q) => {
    await q.query(
      `INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at)
       VALUES ($1, $2, $3, 'active', $4, $5)`,
      [accountId, email, passwordHash, descriptor.deviceId, now],
    );
    await insertDevice(q, accountId, descriptor, now);
    await recordAudit(q, now, {
      kind: "device.pending",
      outcome: "ok",
      accountId,
      deviceId: descriptor.deviceId,
    });
  });
  const tokens = await issueTokenFamily(services.db, { accountId, deviceId: descriptor.deviceId, now });
  return { status: 200, body: await tokenResponseBody(services.db, accountId, descriptor.deviceId, tokens) };
}

/**
 * `POST /v1/auth/login` in the order of detailed design §2.5: rate limit before
 * any hashing, then the challenge, then the descriptor, then the proof, then
 * the account, the password, the device row, and finally the tokens.
 */
async function login(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const body = validate(LoginRequestSchema, request.body, "the login request");
  const email = normalizeEmail(body.email);
  const key = { account: email, ip: request.clientIp };
  services.limiter.checkLogin(key);
  const descriptor = verifyDeviceProof(services, body.device);
  const now = services.now();
  const account = await findAccountByEmail(services.db, email);
  if (account === null) {
    // One scrypt evaluation against a fixed dummy hash, so the timing matches.
    await verifyUnknownPassword(body.password);
    services.limiter.recordLoginFailure(key);
    // No account row exists, so the attempt is filed without one (§2.10).
    await recordAudit(services.db, now, { kind: "auth.login_failed", outcome: "refused" });
    throw authRequired(CREDENTIALS_INCORRECT);
  }
  if (account.status === "disabled") {
    throw forbidden("RELAY_ACCOUNT_DISABLED", "this account is disabled");
  }
  const setupCode = body.setupCode === undefined ? null : await findSetupCode(services.db, account.id, body.setupCode, now);
  try {
    await applyPassword(services, account, descriptor, body.password, setupCode, now);
  } catch (error) {
    // Only a wrong password is a failed attempt; a missing activation code is not.
    if (error instanceof RelayHttpError && error.code === "RELAY_AUTH_REQUIRED") {
      services.limiter.recordLoginFailure(key);
      await recordAudit(services.db, now, {
        kind: "auth.login_failed",
        outcome: "refused",
        accountId: account.id,
        deviceId: descriptor.deviceId,
      });
    }
    throw error;
  }

  const existing = await findDevice(services.db, account.id, descriptor.deviceId);
  if (existing === null) {
    const totals = await countDevices(services.db, account.id);
    if (totals.total >= LIMITS.devicesPerAccount || totals.pending >= LIMITS.pendingDevicesPerAccount) {
      throw forbidden("DEVICE_LIMIT", "this account cannot add another device");
    }
    await insertDevice(services.db, account.id, descriptor, now);
    await recordAudit(services.db, now, {
      kind: "device.pending",
      outcome: "ok",
      accountId: account.id,
      deviceId: descriptor.deviceId,
    });
  } else if (existing.relay_state === "blocked") {
    throw forbidden("DEVICE_BLOCKED", "this device was removed from the account");
  }

  await recordAudit(services.db, now, {
    kind: "auth.login",
    outcome: "ok",
    accountId: account.id,
    deviceId: descriptor.deviceId,
  });
  services.limiter.recordLoginSuccess(key);
  const tokens = await issueTokenFamily(services.db, { accountId: account.id, deviceId: descriptor.deviceId, now });

  return { status: 200, body: await tokenResponseBody(services.db, account.id, descriptor.deviceId, tokens) };
}

async function refresh(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  limitUnauthenticated(services, request);
  const body = validate(RefreshRequestSchema, request.body, "the refresh request");
  const rotated = await rotateRefreshToken(services.db, { refreshToken: body.refreshToken, now: services.now() });
  return { status: 200, body: await tokenResponseBody(services.db, rotated.accountId, rotated.deviceId, rotated) };
}

async function logout(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  await revokeDeviceSessions(services.db, { accountId: auth.accountId, deviceId: auth.deviceId, now: services.now() });
  await recordAudit(services.db, services.now(), {
    kind: "auth.logout",
    outcome: "ok",
    accountId: auth.accountId,
    deviceId: auth.deviceId,
  });
  return { status: 204 };
}

async function password(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const body = validate(PasswordRequestSchema, request.body, "the password request");
  const account = await findAccountById(services.db, auth.accountId);
  if (account === null) throw authRequired("the access token is not valid");
  if (account.password_hash === null) {
    throw setupCodeRequired("this account has no password yet; an activation code is required");
  }
  if (!(await verifyPassword(body.oldPassword, account.password_hash))) {
    throw authRequired("the current password is not correct");
  }
  await hashPassword(body.newPassword);
  const now = services.now();
  await services.db.tx(async (q) => {
    // A password change ends every other device's sessions (detailed design §2.4).
    await revokeOtherDeviceSessions(q, { accountId: account.id, deviceId: auth.deviceId, now });
    await recordAudit(q, now, {
      kind: "auth.password",
      outcome: "ok",
      accountId: account.id,
      deviceId: auth.deviceId,
    });
  });
  return { status: 204 };
}

/**
 * One answer for an unknown account, an expired, used or wrong-purpose code:
 * a reset must not confirm that an email exists (design §4).
 */
const RESET_CODE_INVALID = "the reset code is not valid";

/**
 * `POST /v1/auth/password/reset` (account and devices design 2026-12-15 §4):
 * a reset code, a new password and the same device proof a login carries. It
 * never issues tokens — a reset is not a sign-in — it accepts nothing but an
 * unexpired, unused `reset` code, it consumes that code once together with the
 * password change, and it ends every other device's sessions. It writes no
 * trust entry and no grant.
 */
async function resetPassword(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const body = validate(PasswordResetRequestSchema, request.body, "the password reset request");
  const email = normalizeEmail(body.email);
  const key = { account: email, ip: request.clientIp };
  limitUnauthenticated(services, request);
  services.limiter.checkLogin(key);
  const descriptor = verifyDeviceProof(services, body.device);
  const now = services.now();
  const account = await findAccountByEmail(services.db, email);
  const resetCode = account === null ? null : await findSetupCode(services.db, account.id, body.resetCode, now);
  if (account === null || account.status === "disabled" || resetCode === null || resetCode.purpose !== "reset") {
    // One scrypt evaluation either way, so the timing matches a real reset.
    await hashPassword(body.newPassword);
    services.limiter.recordLoginFailure(key);
    await recordAudit(services.db, now, {
      kind: "auth.reset_failed",
      outcome: "refused",
      ...(account === null ? {} : { accountId: account.id, deviceId: descriptor.deviceId }),
    });
    throw authRequired(RESET_CODE_INVALID);
  }
  const passwordHash = await hashPassword(body.newPassword);
  await services.db.tx(async (q) => {
    // The code goes first: a second reset with the same code finds it used.
    const consumed = await q.query("UPDATE setup_codes SET used_at = $1 WHERE code_hash = $2 AND used_at IS NULL", [
      now,
      resetCode.codeHash,
    ]);
    if ((consumed.rowCount ?? 0) !== 1) throw authRequired(RESET_CODE_INVALID);
    await q.query("UPDATE accounts SET password_hash = $1 WHERE id = $2", [passwordHash, account.id]);
    await revokeOtherDeviceSessions(q, { accountId: account.id, deviceId: descriptor.deviceId, now });
    await recordAudit(q, now, {
      kind: "auth.password_reset",
      outcome: "ok",
      accountId: account.id,
      deviceId: descriptor.deviceId,
    });
  });
  return { status: 204 };
}

/**
 * The password half of login (detailed design §2.5 step 7). Returns the
 * account's genesis device afterwards: an activation code on an activated
 * account that has not written its genesis entry re-points it at this device.
 */
async function applyPassword(
  services: RelayServices,
  account: AccountRow,
  descriptor: DeviceDescriptor,
  password: string,
  setupCode: SetupCodeRow | null,
  now: number,
): Promise<string | null> {
  if (setupCode !== null && setupCode.purpose === "reset") {
    // The reset code replaces the forgotten password; other devices lose access.
    const passwordHash = await hashPassword(password);
    await services.db.tx(async (q) => {
      await q.query("UPDATE accounts SET password_hash = $1 WHERE id = $2", [passwordHash, account.id]);
      await q.query("UPDATE setup_codes SET used_at = $1 WHERE code_hash = $2", [now, setupCode.codeHash]);
      await revokeOtherDeviceSessions(q, { accountId: account.id, deviceId: descriptor.deviceId, now });
    });
    return account.genesis_device_id;
  }
  if (account.password_hash === null) {
    if (setupCode === null || setupCode.purpose !== "activate") {
      throw setupCodeRequired("this account is not activated yet; an activation code is required");
    }
    // The code is marked used only when the genesis entry is written (§2.6).
    const passwordHash = await hashPassword(password);
    await services.db.tx(async (q) => {
      await q.query("UPDATE accounts SET password_hash = $1, genesis_device_id = $2 WHERE id = $3", [
        passwordHash,
        descriptor.deviceId,
        account.id,
      ]);
    });
    return descriptor.deviceId;
  }
  if (!(await verifyPassword(password, account.password_hash))) {
    throw authRequired(CREDENTIALS_INCORRECT);
  }
  if (
    setupCode !== null &&
    setupCode.purpose === "activate" &&
    (await ledgerHead(services.db, account.id)) === null
  ) {
    await services.db.query("UPDATE accounts SET genesis_device_id = $1 WHERE id = $2", [descriptor.deviceId, account.id]);
    return descriptor.deviceId;
  }
  return account.genesis_device_id;
}

/**
 * Steps 2–4 of detailed design §2.5: consume the single-use challenge, require
 * that the descriptor's `deviceId` is the one its signing key has, then verify
 * the proof over `{ relayOrigin, deviceId, challenge }`.
 */
function verifyDeviceProof(services: RelayServices, device: LoginDevice): DeviceDescriptor {
  const descriptor = device.descriptor;
  if (!services.challenges.consume(device.proof.challenge)) {
    throw authRequired("the challenge is unknown, already used, or expired");
  }
  const signPub = decodeBase64Url(descriptor.signPub, 32);
  if (signPub === null) throw badRequestOf("descriptor.signPub is not 32 canonical base64url bytes");
  if (deviceIdFromSignPub(signPub) !== descriptor.deviceId) {
    throw badRequestOf("descriptor.deviceId does not match descriptor.signPub");
  }
  const verified = verifySignature(
    SIGNING_CONTEXTS.login,
    descriptor.signPub,
    { relayOrigin: services.config.publicOrigin, deviceId: descriptor.deviceId, challenge: device.proof.challenge },
    device.proof.sig,
  );
  if (!verified) throw authRequired("the login proof is not valid");
  return descriptor;
}

function badRequestOf(message: string): RelayHttpError {
  return new RelayHttpError({ status: 400, code: "RELAY_BAD_REQUEST", message });
}
/** 60 requests a minute per client address for every endpoint anyone may call (detailed design §2.5). */
function limitUnauthenticated(services: RelayServices, request: RelayRequest): void {
  services.limiter.checkUnauthenticated(request.clientIp);
}

interface SetupCodeRow {
  readonly codeHash: string;
  readonly purpose: SetupCodePurpose;
}

async function findSetupCode(
  db: Queryable,
  accountId: string,
  code: string,
  now: number,
): Promise<SetupCodeRow | null> {
  const row = (
    await db.query("SELECT code_hash, purpose, expires_at, used_at FROM setup_codes WHERE code_hash = $1 AND account_id = $2", [
      hashSetupCode(code),
      accountId,
    ])
  ).rows[0];
  if (row === undefined) return null;
  if (row.used_at !== null && row.used_at !== undefined) return null;
  if (Number(row.expires_at) <= now) return null;
  const purpose = String(row.purpose);
  if (purpose !== "activate" && purpose !== "reset") return null;
  return { codeHash: String(row.code_hash), purpose };
}

async function findAccountByEmail(db: Queryable, email: string): Promise<AccountRow | null> {
  const row = (
    await db.query("SELECT id, email, password_hash, status, genesis_device_id FROM accounts WHERE email = $1", [
      email,
    ])
  ).rows[0];
  return row === undefined ? null : toAccountRow(row);
}

async function findAccountById(db: Queryable, accountId: string): Promise<AccountRow | null> {
  const row = (
    await db.query("SELECT id, email, password_hash, status, genesis_device_id FROM accounts WHERE id = $1", [
      accountId,
    ])
  ).rows[0];
  return row === undefined ? null : toAccountRow(row);
}

function toAccountRow(row: Record<string, unknown>): AccountRow {
  const status = String(row.status);
  if (status !== "active" && status !== "disabled") {
    throw new Error(`the relay database holds an unknown account status: ${status}`);
  }
  return {
    id: String(row.id),
    email: String(row.email),
    password_hash: row.password_hash === null || row.password_hash === undefined ? null : String(row.password_hash),
    status,
    genesis_device_id:
      row.genesis_device_id === null || row.genesis_device_id === undefined ? null : String(row.genesis_device_id),
  };
}

async function findDevice(db: Queryable, accountId: string, deviceId: string): Promise<DeviceRow | null> {
  const row = (
    await db.query(
      "SELECT device_id, sign_pub, noise_pub, wrap_pub, relay_state FROM devices WHERE account_id = $1 AND device_id = $2",
      [accountId, deviceId],
    )
  ).rows[0];
  if (row === undefined) return null;
  const state = String(row.relay_state);
  if (state !== "pending" && state !== "active" && state !== "blocked") {
    throw new Error(`the relay database holds an unknown device state: ${state}`);
  }
  return {
    device_id: String(row.device_id),
    sign_pub: String(row.sign_pub),
    noise_pub: String(row.noise_pub),
    wrap_pub: String(row.wrap_pub),
    relay_state: state,
  };
}

async function countDevices(db: Queryable, accountId: string): Promise<{ total: number; pending: number }> {
  const row = (
    await db.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN relay_state = 'pending' THEN 1 ELSE 0 END), 0) AS pending
       FROM devices WHERE account_id = $1`,
      [accountId],
    )
  ).rows[0];
  return { total: Number(row?.total ?? 0), pending: Number(row?.pending ?? 0) };
}

/** A new device row starts `pending`; only the trust chain makes it `active` (detailed design §2.5). */
async function insertDevice(db: Queryable, accountId: string, descriptor: DeviceDescriptor, now: number): Promise<void> {
  await db.query(
    `INSERT INTO devices (account_id, device_id, sign_pub, noise_pub, wrap_pub, label, platform, client_version,
                          relay_state, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'pending', $8)`,
    [
      accountId,
      descriptor.deviceId,
      descriptor.signPub,
      descriptor.noisePub,
      // The column is NOT NULL; the empty string is the row's spelling of "no wrap key".
      descriptor.wrapPub ?? "",
      descriptor.label,
      descriptor.platform,
      now,
    ],
  );
}

/** The body every successful login, registration and refresh returns (detailed design §2.5 step 9). */
export async function tokenResponseBody(
  db: Queryable,
  accountId: string,
  deviceId: string,
  tokens: IssuedTokens,
): Promise<TokenResponse> {
  const account = await findAccountById(db, accountId);
  const device = await findDevice(db, accountId, deviceId);
  if (account === null || device === null) {
    throw new Error("the relay issued tokens for an account or device row that does not exist");
  }
  const head = await ledgerHead(db, accountId);
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    accessExpiresAt: isoTimestamp(tokens.accessExpiresAt),
    refreshExpiresAt: isoTimestamp(tokens.refreshExpiresAt),
    account: { accountId, setupPending: account.password_hash !== null && head === null },
    device: { relayState: wireRelayState(device.relay_state) },
    ledgerHead: head,
  };
}
