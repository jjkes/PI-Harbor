import { randomBytes } from "node:crypto";
import { revokeDeviceSessions } from "../auth/tokens.js";
import { encodeBase64Url } from "../base64url.js";
import type { RelayDb } from "../db/relay-db.js";
import type { TransactionMode } from "../db/sqlite.js";
import { hashSetupCode } from "../http/routes-auth.js";

/**
 * Every state change the admin surface performs, one function per POST action
 * (admin design: all state changes live here, pages only read). Each action
 * writes its own `audit_events` row inside the same transaction as the change,
 * so an operator action and its record cannot disagree. No action ever returns,
 * stores, logs or audits a password, a token, a code plaintext or key material.
 */

const HOUR_MS = 60 * 60 * 1000;

/** An issued code is valid for a day; the operator hands it to the user out of band. */
export const SETUP_CODE_TTL_MS = 24 * HOUR_MS;

/**
 * Crockford base32 — no `I`, `L`, `O` or `U` — so a code read out loud or
 * copied by hand cannot be mistyped into another valid code. 32 characters is
 * 160 bits; the display form groups them 4 at a time.
 */
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 32;
const CODE_GROUP = 4;
const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/;

export type SetupCodePurpose = "activate" | "reset";
export type AuditOutcome = "ok" | "refused";

/** What an action needs: the database and the clock, both injected. */
export interface ActionContext {
  readonly db: RelayDb;
  readonly now: () => number;
  /**
   * The transaction mode every action opens. The admin pages leave it at
   * `immediate`; `pi-relay-admin` asks for `exclusive` when no service holds the
   * database (detailed design §2.10).
   */
  readonly mode?: TransactionMode;
}

/** One transaction at the mode the caller asked for. */
function transact<T>(context: ActionContext, fn: () => T): T {
  return context.db.tx(context.mode ?? "immediate", fn);
}

export interface ActionResult {
  /** One line for the page the browser lands on. */
  readonly flash: string;
  /** `false` when nothing changed, so the page shows the warning style. */
  readonly ok: boolean;
  /**
   * A freshly issued code, in its display form. Returned once to the redirect;
   * the database holds only `sha256(code)`, exactly as `POST /v1/auth/login`
   * expects it (`hashSetupCode`), so the relay's own login path accepts it.
   */
  readonly code?: string;
}

/** A random code in the display form the operator copies: `XXXX-XXXX-...`. */
export function generateSetupCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let code = "";
  for (let index = 0; index < CODE_LENGTH; index += 1) {
    if (index > 0 && index % CODE_GROUP === 0) code += "-";
    // 256 is a multiple of 32, so masking the low five bits is unbiased.
    code += CROCKFORD_ALPHABET.charAt(bytes[index] & 31);
  }
  return code;
}

/** Whether `value` is one of this relay's codes, in its display form. */
export function isSetupCode(value: string): boolean {
  return CODE_PATTERN.test(value);
}

/** `disabled` also ends every live session of the account. */
export function disableAccount(context: ActionContext, accountId: string): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  if (account.status === "disabled") return { ok: false, flash: "账号已处于停用状态，无需变更" };
  const revoked = transact(context, () => {
    const connection = context.db.connection;
    connection.prepare("UPDATE accounts SET status = 'disabled' WHERE id = ?").run(accountId);
    const result = connection
      .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL")
      .run(context.now(), accountId);
    writeAudit(context, { accountId, kind: "admin.disable", outcome: "ok" });
    return Number(result.changes);
  });
  return { ok: true, flash: `已停用 ${account.email}，并结束了 ${revoked} 个会话` };
}

export function enableAccount(context: ActionContext, accountId: string): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  if (account.status === "active") return { ok: false, flash: "账号已处于启用状态，无需变更" };
  transact(context, () => {
    context.db.connection.prepare("UPDATE accounts SET status = 'active' WHERE id = ?").run(accountId);
    writeAudit(context, { accountId, kind: "admin.enable", outcome: "ok" });
  });
  return { ok: true, flash: `已启用 ${account.email}` };
}

/**
 * Issue an `activate` or a `reset` code. The plaintext exists only in the
 * return value and in the redirect that shows it once; `setup_codes` receives
 * `hashSetupCode(code)` and the audit row records the event without the value.
 */
export function issueSetupCode(
  context: ActionContext,
  accountId: string,
  purpose: SetupCodePurpose,
): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const code = generateSetupCode();
  const expiresAt = context.now() + SETUP_CODE_TTL_MS;
  transact(context, () => {
    context.db.connection
      .prepare(
        "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)",
      )
      .run(hashSetupCode(code), accountId, purpose, expiresAt);
    writeAudit(context, { accountId, kind: "admin.issue_code", outcome: "ok" });
  });
  const label = purpose === "activate" ? "开通码" : "重置码";
  return { ok: true, flash: `已为 ${account.email} 签发${label}，24 小时内有效`, code };
}

/**
 * Remove a device row that never became trusted, together with the sessions
 * that row opened. An `active` or `blocked` device is refused: removing a
 * trusted device is a `device.remove` ledger entry, not an administrative
 * delete, so the admin surface refuses to forge one.
 */
export function clearPendingDevice(
  context: ActionContext,
  accountId: string,
  deviceId: string,
): ActionResult {
  const row = context.db.connection
    .prepare("SELECT relay_state FROM devices WHERE account_id = ? AND device_id = ?")
    .get(accountId, deviceId);
  if (row === undefined) return { ok: false, flash: "这个设备已经不存在" };
  const state = String(row.relay_state);
  if (state !== "pending") {
    transact(context, () => {
      writeAudit(context, { accountId, deviceId, kind: "admin.clear_pending_device", outcome: "refused" });
    });
    return {
      ok: false,
      flash: `设备当前为 ${state}，只有待配对设备可以清除；受信任的设备必须通过账本移除`,
    };
  }
  const removed = transact(context, () => {
    const connection = context.db.connection;
    connection.prepare("DELETE FROM auth_sessions WHERE account_id = ? AND device_id = ?").run(accountId, deviceId);
    const result = connection.prepare("DELETE FROM devices WHERE account_id = ? AND device_id = ?").run(accountId, deviceId);
    writeAudit(context, { accountId, deviceId, kind: "admin.clear_pending_device", outcome: "ok" });
    return Number(result.changes);
  });
  if (removed === 0) return { ok: false, flash: "这个设备已经不存在" };
  return { ok: true, flash: `已清除待配对设备 ${deviceId}` };
}

/** End every live session of the account; the password and the devices stay. */
export function revokeSessions(context: ActionContext, accountId: string): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const revoked = transact(context, () => {
    const result = context.db.connection
      .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL")
      .run(context.now(), accountId);
    const changes = Number(result.changes);
    if (changes > 0) writeAudit(context, { accountId, kind: "admin.revoke_sessions", outcome: "ok" });
    return changes;
  });
  return revoked === 0
    ? { ok: false, flash: `${account.email} 没有活跃会话` }
    : { ok: true, flash: `已结束 ${account.email} 的 ${revoked} 个会话` };
}

interface AccountRow {
  readonly id: string;
  readonly email: string;
  readonly status: "active" | "disabled";
}

function selectAccount(context: ActionContext, accountId: string): AccountRow | null {
  const row = context.db.connection
    .prepare("SELECT id, email, status FROM accounts WHERE id = ?")
    .get(accountId);
  if (row === undefined) return null;
  return { id: String(row.id), email: String(row.email), status: String(row.status) === "disabled" ? "disabled" : "active" };
}

/**
 * One row per attempt: the kind names the operator action, never the value of
 * anything it carried. `device_id` is the device an action targeted, not the
 * caller's (the admin surface has no device).
 */
function writeAudit(
  context: ActionContext,
  input: { accountId: string; deviceId?: string; kind: string; outcome: AuditOutcome },
): void {
  context.db.connection
    .prepare(
      "INSERT INTO audit_events (account_id, device_id, kind, outcome, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(input.accountId, input.deviceId ?? null, input.kind, input.outcome, context.now());
}

/** Normalised the way `POST /v1/auth/login` normalises it. */
function normalizedEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The account an operator named, or `null` when this relay has no such account. */
export function accountByEmail(context: ActionContext, email: string): AccountRow | null {
  const row = context.db.connection
    .prepare("SELECT id, email, status FROM accounts WHERE email = ?")
    .get(normalizedEmail(email));
  if (row === undefined) return null;
  const status = String(row.status) === "disabled" ? "disabled" : "active";
  return { id: String(row.id), email: String(row.email), status };
}

/**
 * Create an account with no password and no device (detailed design §2.10). The
 * operator hands the printed activation code to the user; the first device to log
 * in with it sets the password and becomes the account's genesis device, so an
 * operator never has to know or choose a password.
 */
export function createAccount(context: ActionContext, email: string): ActionResult {
  const normalized = normalizedEmail(email);
  const at = normalized.indexOf("@");
  if (at <= 0 || at === normalized.length - 1) return { ok: false, flash: `${email} 不是有效的邮箱地址` };
  if (accountByEmail(context, normalized) !== null) return { ok: false, flash: `${normalized} 已经存在` };
  const accountId = encodeBase64Url(randomBytes(16));
  const code = generateSetupCode();
  transact(context, () => {
    const connection = context.db.connection;
    connection
      .prepare(
        `INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at)
         VALUES (?, ?, NULL, 'active', NULL, ?)`,
      )
      .run(accountId, normalized, context.now());
    connection
      .prepare(
        "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES (?, ?, 'activate', ?, NULL)",
      )
      .run(hashSetupCode(code), accountId, context.now() + SETUP_CODE_TTL_MS);
    writeAudit(context, { accountId, kind: "admin.create_account", outcome: "ok" });
  });
  return { ok: true, flash: `已创建 ${normalized}；开通码 24 小时内有效，只显示这一次`, code };
}

/**
 * Delete the account and everything that hangs off it. Every child table but
 * `ledger_acks` holds the account as a foreign key with `ON DELETE CASCADE`, and
 * the receipts are keyed by device, so they are deleted explicitly.
 */
export function deleteAccount(context: ActionContext, accountId: string): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  transact(context, () => {
    const connection = context.db.connection;
    // `audit_events` has no foreign key either, so the record of the deletion survives it.
    writeAudit(context, { accountId, kind: "admin.delete", outcome: "ok" });
    connection.prepare("DELETE FROM ledger_acks WHERE account_id = ?").run(accountId);
    connection.prepare("DELETE FROM accounts WHERE id = ?").run(accountId);
  });
  return { ok: true, flash: `已删除 ${account.email} 及其设备、信任链、配对信箱与保险库` };
}

/**
 * Forget everything this relay derived from the account's chain (detailed design
 * §2.10): the entries, their receipts, the pairing mailboxes and the vault rows go
 * in one transaction; every device becomes `pending` again; the sessions stay, so a
 * device is not signed out but finds an empty chain and enters `genesis_changed`
 * (§3.13, P-21). Older activation and reset codes are dropped together with the
 * trust they belonged to, and a fresh activation code is issued.
 */
export function resetTrust(context: ActionContext, accountId: string): ActionResult {
  const account = selectAccount(context, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const code = generateSetupCode();
  const at = context.now();
  transact(context, () => {
    const connection = context.db.connection;
    for (const table of ["ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"] as const) {
      connection.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(accountId);
    }
    connection
      .prepare("UPDATE devices SET relay_state = 'pending', sharing = 0, signed_out = 0 WHERE account_id = ?")
      .run(accountId);
    connection.prepare("DELETE FROM setup_codes WHERE account_id = ?").run(accountId);
    connection
      .prepare(
        "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES (?, ?, 'activate', ?, NULL)",
      )
      .run(hashSetupCode(code), accountId, at + SETUP_CODE_TTL_MS);
    writeAudit(context, { accountId, kind: "admin.reset_trust", outcome: "ok" });
  });
  return {
    ok: true,
    flash: `已重置 ${account.email} 的信任链，设备全部回到待配对；新开通码 24 小时内有效，只显示这一次`,
    code,
  };
}

/** Every device row that carries this id: a device id is derived from its signing key. */
export function devicesOf(context: ActionContext, deviceId: string): { accountId: string; deviceId: string }[] {
  return context.db.connection
    .prepare("SELECT account_id, device_id FROM devices WHERE device_id = ?")
    .all(deviceId)
    .map((row) => ({ accountId: String(row.account_id), deviceId: String(row.device_id) }));
}

/**
 * Block one device: no further login, and its tokens stop working. The chain is
 * untouched — whether the other devices still trust it is each chain's own
 * business (§2.10). The caller closes the device's link and routes.
 */
export function blockDevice(context: ActionContext, target: { accountId: string; deviceId: string }): ActionResult {
  transact(context, () => {
    context.db.connection
      .prepare("UPDATE devices SET relay_state = 'blocked', sharing = 0 WHERE account_id = ? AND device_id = ?")
      .run(target.accountId, target.deviceId);
    revokeDeviceSessions(context.db, { accountId: target.accountId, deviceId: target.deviceId, now: context.now() });
    writeAudit(context, {
      accountId: target.accountId,
      deviceId: target.deviceId,
      kind: "admin.block_device",
      outcome: "ok",
    });
  });
  return { ok: true, flash: `已封禁设备 ${target.deviceId}` };
}
