import { randomBytes } from "node:crypto";
import { recordAudit } from "../audit/events.js";
import { revokeDeviceSessions } from "../auth/tokens.js";
import { encodeBase64Url } from "../base64url.js";
import type { Queryable, RelayDb } from "../db/relay-db.js";
import { hashSetupCode } from "../http/routes-auth.js";

/**
 * Every state change the admin surface performs, one function per POST action
 * (admin design: all state changes live here, pages only read). Each action
 * writes its own `audit_events` row inside the same transaction as the change.
 * Passwords, tokens and key material are never returned or persisted here. A
 * freshly issued code is returned to its caller once, but never stored,
 * logged or audited in plaintext.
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
}

/** One transaction around every action; the database layer serialises them. */
function transact<T>(context: ActionContext, fn: (q: Queryable) => Promise<T>): Promise<T> {
  return context.db.tx((q) => fn(q));
}

export interface ActionResult {
  /** One line for the page the browser lands on. */
  readonly flash: string;
  /** `false` when nothing changed, so the page shows the warning style. */
  readonly ok: boolean;
  /**
   * A freshly issued code, in its display form. Returned to the caller for its
   * one-time presentation; the database holds only `sha256(code)`, exactly as
   * `POST /v1/auth/login` expects (`hashSetupCode`).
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
export async function disableAccount(context: ActionContext, accountId: string): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  if (account.status === "disabled") return { ok: false, flash: "账号已处于停用状态，无需变更" };
  const revoked = await transact(context, async (q) => {
    await q.query("UPDATE accounts SET status = 'disabled' WHERE id = $1", [accountId]);
    const result = await q.query(
      "UPDATE auth_sessions SET revoked_at = $1 WHERE account_id = $2 AND revoked_at IS NULL",
      [context.now(), accountId],
    );
    await writeAudit(q, context.now(), { accountId, kind: "admin.disable", outcome: "ok" });
    return result.rowCount ?? 0;
  });
  return { ok: true, flash: `已停用 ${account.email}，并结束了 ${revoked} 个会话` };
}

export async function enableAccount(context: ActionContext, accountId: string): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  if (account.status === "active") return { ok: false, flash: "账号已处于启用状态，无需变更" };
  await transact(context, async (q) => {
    await q.query("UPDATE accounts SET status = 'active' WHERE id = $1", [accountId]);
    await writeAudit(q, context.now(), { accountId, kind: "admin.enable", outcome: "ok" });
  });
  return { ok: true, flash: `已启用 ${account.email}` };
}

/**
 * Issue an `activate` or a `reset` code. The plaintext exists only in the
 * return value and the admin surface's one-shot in-memory handoff;
 * `setup_codes` receives `hashSetupCode(code)` and the audit omits the value.
 */
export async function issueSetupCode(
  context: ActionContext,
  accountId: string,
  purpose: SetupCodePurpose,
): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const code = generateSetupCode();
  const expiresAt = context.now() + SETUP_CODE_TTL_MS;
  await transact(context, async (q) => {
    await q.query(
      "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES ($1, $2, $3, $4, NULL)",
      [hashSetupCode(code), accountId, purpose, expiresAt],
    );
    await writeAudit(q, context.now(), { accountId, kind: "admin.issue_code", outcome: "ok" });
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
export async function clearPendingDevice(
  context: ActionContext,
  accountId: string,
  deviceId: string,
): Promise<ActionResult> {
  const row = (
    await context.db.query("SELECT relay_state FROM devices WHERE account_id = $1 AND device_id = $2", [
      accountId,
      deviceId,
    ])
  ).rows[0];
  if (row === undefined) return { ok: false, flash: "这个设备已经不存在" };
  const state = String(row.relay_state);
  if (state !== "pending") {
    await transact(context, async (q) => {
      await writeAudit(q, context.now(), { accountId, deviceId, kind: "admin.clear_pending_device", outcome: "refused" });
    });
    return {
      ok: false,
      flash: `设备当前为 ${state}，只有待配对设备可以清除；受信任的设备必须通过账本移除`,
    };
  }
  const removed = await transact(context, async (q) => {
    await q.query("DELETE FROM auth_sessions WHERE account_id = $1 AND device_id = $2", [accountId, deviceId]);
    const result = await q.query("DELETE FROM devices WHERE account_id = $1 AND device_id = $2", [
      accountId,
      deviceId,
    ]);
    await writeAudit(q, context.now(), { accountId, deviceId, kind: "admin.clear_pending_device", outcome: "ok" });
    return result.rowCount ?? 0;
  });
  if (removed === 0) return { ok: false, flash: "这个设备已经不存在" };
  return { ok: true, flash: `已清除待配对设备 ${deviceId}` };
}

/** End every live session of the account; the password and the devices stay. */
export async function revokeSessions(context: ActionContext, accountId: string): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const revoked = await transact(context, async (q) => {
    const result = await q.query(
      "UPDATE auth_sessions SET revoked_at = $1 WHERE account_id = $2 AND revoked_at IS NULL",
      [context.now(), accountId],
    );
    const changes = result.rowCount ?? 0;
    if (changes > 0) await writeAudit(q, context.now(), { accountId, kind: "admin.revoke_sessions", outcome: "ok" });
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

async function selectAccount(q: Queryable, accountId: string): Promise<AccountRow | null> {
  const row = (await q.query("SELECT id, email, status FROM accounts WHERE id = $1", [accountId])).rows[0];
  if (row === undefined) return null;
  return { id: String(row.id), email: String(row.email), status: String(row.status) === "disabled" ? "disabled" : "active" };
}

/**
 * One row per attempt: the kind names the operator action, never the value of
 * anything it carried. `device_id` is the device an action targeted, not the
 * caller's (the admin surface has no device).
 */
async function writeAudit(
  q: Queryable,
  at: number,
  input: { accountId: string; deviceId?: string; kind: string; outcome: AuditOutcome },
): Promise<void> {
  await recordAudit(q, at, {
    kind: input.kind,
    outcome: input.outcome,
    accountId: input.accountId,
    deviceId: input.deviceId ?? null,
  });
}

/** Normalised the way `POST /v1/auth/login` normalises it. */
function normalizedEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The account an operator named, or `null` when this relay has no such account. */
export async function accountByEmail(context: ActionContext, email: string): Promise<AccountRow | null> {
  const row = (
    await context.db.query("SELECT id, email, status FROM accounts WHERE email = $1", [normalizedEmail(email)])
  ).rows[0];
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
export async function createAccount(context: ActionContext, email: string): Promise<ActionResult> {
  const normalized = normalizedEmail(email);
  const at = normalized.indexOf("@");
  if (at <= 0 || at === normalized.length - 1) return { ok: false, flash: `${email} 不是有效的邮箱地址` };
  if ((await accountByEmail(context, normalized)) !== null) return { ok: false, flash: `${normalized} 已经存在` };
  const accountId = encodeBase64Url(randomBytes(16));
  const code = generateSetupCode();
  await transact(context, async (q) => {
    await q.query(
      `INSERT INTO accounts (id, email, password_hash, status, genesis_device_id, created_at)
       VALUES ($1, $2, NULL, 'active', NULL, $3)`,
      [accountId, normalized, context.now()],
    );
    await q.query(
      "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES ($1, $2, 'activate', $3, NULL)",
      [hashSetupCode(code), accountId, context.now() + SETUP_CODE_TTL_MS],
    );
    await writeAudit(q, context.now(), { accountId, kind: "admin.create_account", outcome: "ok" });
  });
  return { ok: true, flash: `已创建 ${normalized}；开通码 24 小时内有效，只显示这一次`, code };
}

/**
 * Delete the account and everything that hangs off it. Every child table but
 * `ledger_acks` holds the account as a foreign key with `ON DELETE CASCADE`, and
 * the receipts are keyed by device, so they are deleted explicitly.
 */
export async function deleteAccount(context: ActionContext, accountId: string): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  await transact(context, async (q) => {
    // `audit_events` has no foreign key either, so the record of the deletion survives it.
    await writeAudit(q, context.now(), { accountId, kind: "admin.delete", outcome: "ok" });
    await q.query("DELETE FROM ledger_acks WHERE account_id = $1", [accountId]);
    await q.query("DELETE FROM accounts WHERE id = $1", [accountId]);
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
export async function resetTrust(context: ActionContext, accountId: string): Promise<ActionResult> {
  const account = await selectAccount(context.db, accountId);
  if (account === null) return { ok: false, flash: "没有这个账号" };
  const code = generateSetupCode();
  const at = context.now();
  await transact(context, async (q) => {
    for (const table of ["ledger_entries", "ledger_acks", "pairings", "vault_objects", "vault_keys"] as const) {
      await q.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
    }
    await q.query("UPDATE devices SET relay_state = 'pending', sharing = 0, signed_out = 0 WHERE account_id = $1", [
      accountId,
    ]);
    await q.query("DELETE FROM setup_codes WHERE account_id = $1", [accountId]);
    await q.query(
      "INSERT INTO setup_codes (code_hash, account_id, purpose, expires_at, used_at) VALUES ($1, $2, 'activate', $3, NULL)",
      [hashSetupCode(code), accountId, at + SETUP_CODE_TTL_MS],
    );
    await writeAudit(q, at, { accountId, kind: "admin.reset_trust", outcome: "ok" });
  });
  return {
    ok: true,
    flash: `已重置 ${account.email} 的信任链，设备全部回到待配对；新开通码 24 小时内有效，只显示这一次`,
    code,
  };
}

/** Every device row that carries this id: a device id is derived from its signing key. */
export async function devicesOf(
  context: ActionContext,
  deviceId: string,
): Promise<{ accountId: string; deviceId: string }[]> {
  const rows = (
    await context.db.query("SELECT account_id, device_id FROM devices WHERE device_id = $1", [deviceId])
  ).rows;
  return rows.map((row) => ({ accountId: String(row.account_id), deviceId: String(row.device_id) }));
}

/**
 * Block one device: no further login, and its tokens stop working. The chain is
 * untouched — whether the other devices still trust it is each chain's own
 * business (§2.10). The caller closes the device's link and routes.
 */
export async function blockDevice(
  context: ActionContext,
  target: { accountId: string; deviceId: string },
): Promise<ActionResult> {
  await transact(context, async (q) => {
    await q.query("UPDATE devices SET relay_state = 'blocked', sharing = 0 WHERE account_id = $1 AND device_id = $2", [
      target.accountId,
      target.deviceId,
    ]);
    await revokeDeviceSessions(q, { accountId: target.accountId, deviceId: target.deviceId, now: context.now() });
    await writeAudit(q, context.now(), {
      accountId: target.accountId,
      deviceId: target.deviceId,
      kind: "admin.block_device",
      outcome: "ok",
    });
  });
  return { ok: true, flash: `已封禁设备 ${target.deviceId}` };
}
