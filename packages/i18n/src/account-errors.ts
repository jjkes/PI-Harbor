/**
 * The copy key for every relay error code (main design §7.7).
 *
 * Both clients render the same failure with the same words: Desktop's account
 * settings and the phone's sign-in/pairing screens. The table therefore lives
 * next to the catalog instead of in either app, so a new code cannot be mapped in
 * one client and forgotten in the other.
 *
 * The values are keys under `settings.account.errors.*`; the catalog owns the
 * sentences, this file only owns the routing.
 */

/** What an unmapped or missing code shows: one sentence, no code in the copy. */
export const ACCOUNT_ERROR_FALLBACK_KEY = "settings.account.errors.generic";

/**
 * One entry per relay code that reaches a client. Codes the relay can return but
 * a client surface cannot yet act on are folded into the fallback on purpose: a
 * sentence the user cannot do anything about is worse than "something failed".
 */
export const RELAY_ERROR_KEYS: Readonly<Record<string, string>> = {
  RELAY_BAD_REQUEST: ACCOUNT_ERROR_FALLBACK_KEY,
  RELAY_AUTH_REQUIRED: "settings.account.errors.auth",
  RELAY_SETUP_CODE_REQUIRED: "settings.account.errors.setupCode",
  RELAY_ACCOUNT_DISABLED: "settings.account.errors.disabled",
  RELAY_FORBIDDEN: "settings.account.errors.auth",
  RELAY_NOT_FOUND: ACCOUNT_ERROR_FALLBACK_KEY,
  RELAY_INTERNAL: ACCOUNT_ERROR_FALLBACK_KEY,
  RELAY_RATE_LIMITED: "settings.account.errors.rateLimited",
  RELAY_PRECONDITION_FAILED: ACCOUNT_ERROR_FALLBACK_KEY,
  RELAY_NOT_CONFIGURED: "settings.account.errors.unavailable",
  RELAY_ORIGIN_MISMATCH: "settings.account.errors.unavailable",
  DEVICE_PENDING: "settings.account.errors.devicePending",
  DEVICE_BLOCKED: "settings.account.errors.deviceBlocked",
  DEVICE_LIMIT: "settings.account.errors.deviceLimit",
  LEDGER_INVALID: "settings.account.errors.trust",
  LEDGER_FULL: "settings.account.errors.trust",
  LEDGER_CONFLICT: "settings.account.errors.trust",
  LEDGER_RATE_LIMITED: "settings.account.errors.rateLimited",
  LEDGER_FORK: "settings.account.errors.trust",
  PAIRING_EXPIRED: "settings.account.errors.pairingExpired",
  VAULT_KEY_UNTRUSTED: "settings.account.errors.vault",
  VAULT_QUOTA_EXCEEDED: "settings.account.errors.vault",
  VAULT_ROTATION_PENDING: "settings.account.errors.vault",
  // The account vault's own sync failures (detailed design §7.7): the copy
  // lives with the vault sync section that the user is looking at.
  CONFIG_SYNC_AUTH_REQUIRED: "settings.account.vaultSync.authRequired",
  CONFIG_SYNC_ROLLBACK_SUSPECTED: "settings.account.vaultSync.rollback",
  RECOVERY_KEY_INVALID: "settings.account.errors.recoveryKey",
};

/** True when `code` is a relay code this table knows. */
export function isRelayErrorKey(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(RELAY_ERROR_KEYS, code);
}

/**
 * The copy key for one code. A client adds its own local codes (network, IPC,
 * platform) around this call; anything unmapped stays generic.
 */
export function accountErrorKey(code: string | null | undefined): string {
  if (!code) return ACCOUNT_ERROR_FALLBACK_KEY;
  return RELAY_ERROR_KEYS[code] ?? ACCOUNT_ERROR_FALLBACK_KEY;
}
